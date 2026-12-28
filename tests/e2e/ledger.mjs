// Учёт запросов расширения к сервису. Попытка записывается ДО отправки, поэтому лишний POST виден, чем
// бы он ни кончился. Исходов у POST задачи три:
//  — принят: сервис вернул номер, задача оплачена;
//  — отбит до приёма: 429 без номера либо соединение не открылось. Задачи нет, и SPEC §7.2 разрешает
//    повтор. Его число и пауза проверяются, а за отбитой попыткой обязана идти принятая;
//  — неизвестен: 5xx, обрыв, ответ без номера. Задача могла быть заведена, по журналу HTTP этого не
//    узнать, поэтому прогон падает с этой причиной. Само расширение после 5xx POST тоже не повторяет.
export const CALL = { CREATE: 'create', READ: 'read', HEALTH: 'health', OTHER: 'other' };
export const OUTCOME = {
  PENDING: 'ответа ещё нет', OK: 'принят', QUOTA: 'отбит по квоте', UNSENT: 'соединение не открылось',
  NETWORK: 'обрыв, создана ли задача — неизвестно', SERVER: 'сбой сервиса, создана ли задача — неизвестно',
  REDIRECT: 'редирект', HTTP: 'HTTP-ошибка', BAD_JSON: 'ответ не JSON', BAD_ID: 'в ответе нет номера задачи',
  FOREIGN: 'ответ о другой задаче',
};

const HEALTH_PATH = '/health';
const TASK_ID = /^[1-9]\d{0,15}$/;
const HTTP = { REDIRECT: 300, ERROR: 400, QUOTA: 429, SERVER: 500 };
// Числа из SPEC §7.2, а не TIMING расширения: ошибка в его константе должна быть видна.
const RETRY = {
  [OUTCOME.QUOTA]: { limit: 1, pauseMs: () => 10_000 },
  [OUTCOME.UNSENT]: { limit: 3, pauseMs: nth => 1_500 * 2 ** nth },
};
const CLOCK_SLACK_MS = 100; // часы стенда и таймеры браузера округляют по-разному
// До этих ошибок тело запроса не отправлялось. Остальные (ECONNRESET, таймаут) этого не обещают.
const NOT_CONNECTED = /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/;

export const isTaskId = value => Number.isSafeInteger(value) && value > 0;
/** Строка из DOM или адреса → номер задачи либо null. */
export const parseTaskId = text => {
  const id = TASK_ID.test(text ?? '') ? Number(text) : null;
  return isTaskId(id) ? id : null;
};

function classify(method, path, taskPath) {
  if (method === 'POST' && path === taskPath) return { kind: CALL.CREATE };
  const id = path.startsWith(`${taskPath}/`) ? parseTaskId(path.slice(taskPath.length + 1)) : null;
  if (method === 'GET' && id) return { kind: CALL.READ, requestedId: id };
  if (method === 'GET' && path === HEALTH_PATH) return { kind: CALL.HEALTH };
  return { kind: CALL.OTHER };
}

export function createLedger({ serviceUrl, taskPath }) {
  const base = new URL(serviceUrl).pathname.replace(/\/$/, '');
  const calls = [];
  return {
    calls,
    /** Все POST задачи, чем бы они ни кончились. */
    get attempts() { return calls.filter(({ kind }) => kind === CALL.CREATE); },
    /** POST, получившие номер задачи. */
    get accepted() { return this.attempts.filter(({ outcome }) => outcome === OUTCOME.OK); },
    /** Номера задач, которые сервис подтвердил. */
    get created() { return this.accepted.map(({ taskId }) => taskId); },
    // Сам путь не храним: ошибочный запрос мог унести в нём что угодно, а записи видны в сообщениях.
    open({ method, url, ...extra }) {
      const { pathname } = new URL(url);
      const path = pathname.startsWith(base) ? pathname.slice(base.length) : null;
      const call = { ...classify(method, path ?? '', taskPath), status: null, taskId: null,
        outcome: OUTCOME.PENDING, startedAt: Date.now(), settledAt: null, ...extra };
      calls.push(call);
      return call;
    },
  };
}

function outcomeOf(call, status, reply) {
  const id = reply?.task_id;
  if (status >= HTTP.SERVER) return OUTCOME.SERVER;
  // 429 с номером задачи противоречит сам себе: повтор он не оправдывает.
  if (status === HTTP.QUOTA && id === undefined) return OUTCOME.QUOTA;
  if (status >= HTTP.ERROR || status < 200) return OUTCOME.HTTP;
  if (status >= HTTP.REDIRECT) return OUTCOME.REDIRECT;
  if (reply === undefined) return OUTCOME.BAD_JSON;
  if (call.kind === CALL.CREATE && !isTaskId(id)) return OUTCOME.BAD_ID;
  return call.kind === CALL.READ && id !== call.requestedId ? OUTCOME.FOREIGN : OUTCOME.OK;
}

/** reply — разобранное тело или undefined, если это не JSON. */
export function settleCall(call, { status, reply }) {
  Object.assign(call, { status, settledAt: Date.now(), outcome: outcomeOf(call, status, reply) });
  if (isTaskId(reply?.task_id)) call.taskId = reply.task_id;
}

/** Ответа нет вовсе. Текст ошибки не храним: в нём адрес сервиса. */
export function failCall(call, error) {
  const unsent = NOT_CONNECTED.test(`${error?.code} ${error?.message}`);
  Object.assign(call, { settledAt: Date.now(), outcome: unsent ? OUTCOME.UNSENT : OUTCOME.NETWORK });
}

export const describeCall = ({ outcome, status }) =>
  (status >= HTTP.REDIRECT ? `${outcome} (HTTP ${status})` : outcome);

/** Отбитые попытки, за которыми пришла принятая: { justified — эти вызовы, problems — нарушения правил }. */
function judgeRetries(attempts) {
  const justified = new Set();
  const problems = [];
  let chain = [];
  attempts.forEach((call, index) => {
    const previous = chain.at(-1);
    if (previous) {
      const { limit, pauseMs } = RETRY[previous.outcome];
      const nth = chain.filter(({ outcome }) => outcome === previous.outcome).length;
      if (nth > limit) problems.push(`POST №${index + 1}: повторов после «${previous.outcome}» больше ${limit}`);
      if (call.startedAt - previous.settledAt < pauseMs(nth - 1) - CLOCK_SLACK_MS) {
        problems.push(`POST №${index + 1}: повтор раньше паузы после «${previous.outcome}»`);
      }
    }
    if (RETRY[call.outcome]) {
      chain.push(call);
      return;
    }
    if (call.outcome === OUTCOME.OK) for (const refused of chain) justified.add(refused);
    chain = [];
  });
  return { justified, problems };
}

const sorted = ids => [...ids].sort((a, b) => a - b).join();

/**
 * Расхождения с ожиданием «созданы ровно эти задачи, по одному принятому POST на каждую». Пусто — всё
 * сошлось. expected сценарий берёт у виджетов, а не из этого же журнала.
 */
export function taskProblems(ledger, expected) {
  const { calls, attempts, created } = ledger;
  const { justified, problems } = judgeRetries(attempts);
  const found = [];
  const counted = attempts.length - justified.size;
  if (counted !== expected.length) found.push(`POST задачи: ${counted}, ждали ${expected.length}`);
  attempts.forEach((call, index) => {
    if (call.outcome !== OUTCOME.OK && !justified.has(call)) found.push(`POST №${index + 1}: ${describeCall(call)}`);
  });
  found.push(...problems);
  if (new Set(expected).size !== expected.length) found.push('виджеты ссылаются на одну задачу');
  if (new Set(created).size !== created.length) found.push('сервис дважды вернул один номер задачи');
  if (sorted(created) !== sorted(expected)) found.push('номера созданных задач не те, что у виджетов');
  const count = (text, matches) => {
    const { length } = calls.filter(matches);
    if (length) found.push(`${text}: ${length}`);
  };
  count('опрошено чужих задач', ({ kind, requestedId }) => kind === CALL.READ && !created.includes(requestedId));
  count('ответов о другой задаче', ({ outcome }) => outcome === OUTCOME.FOREIGN);
  count('редиректов при опросе', ({ kind, outcome }) => kind !== CALL.CREATE && outcome === OUTCOME.REDIRECT);
  count('посторонних запросов к сервису', ({ kind }) => kind === CALL.OTHER || kind === CALL.HEALTH);
  return found;
}
