import { LIMITS, MSG, MS_PER_SECOND, PROTOCOL_VERSION, STATE as S, TASK_TYPES, TIMING } from '../shared/constants.js';
import { DEFAULTS } from '../shared/config.js';
import { normalizePageUrl } from '../shared/url.js';
import { isTerminal, nextState } from './state-machine.js';

const working = new Set([S.QUEUED, S.SUBMITTED, S.POLLING]);
const transient = new Set(['network', 'timeout', 'server']);
const messages = {
  unauthorized: 'Проверьте ключ API в настройках.',
  forbidden: 'Доступ запрещён. Проверьте права ключа.',
  config: 'Укажите адрес сервиса и ключ API.',
  quota: 'Исчерпана квота активных задач.',
  too_large: 'Слишком большой запрос.',
  not_found: 'Сервис не нашёл задачу.',
  task_failed: 'Сервис не смог решить задачу.',
};

function view(task) {
  const { taskId, tabId, frameId, widgetUid, type, state, attempts, error,
    createdAt, deadlineAt, hasToken } = task;
  return { taskId, tabId, frameId, widgetUid, type, state, attempts, error,
    createdAt, deadlineAt, hasToken };
}

function input(request, config) {
  const data = request.inputData ?? {};
  if (request.type === TASK_TYPES.IMAGE_TEXT) {
    return data.image ? { image: data.image } : null;
  }
  const site_key = request.siteKey ?? data.site_key;
  const page_url = normalizePageUrl(request.href ?? data.page_url, config.send_full_url);
  if (!page_url || typeof site_key !== 'string' || !/^[\w-]{1,100}$/.test(site_key)) return null;
  if (config.api_key && decodeURIComponent(page_url).includes(config.api_key)) return null;
  const result = { site_key, page_url, render_mode: config.render_mode ?? DEFAULTS.render_mode };
  const action = request.action ?? data.action;
  if (request.type === TASK_TYPES.RECAPTCHA_V3 && typeof action === 'string' && action) result.action = action;
  return result;
}

export function createQueue({ apiClient, store, getConfig, sendToTab, log, timers = globalThis }) {
  const now = () => timers.now ? timers.now() : Date.now();
  const tasks = new Set();
  const byTab = new Map();
  const admitting = new Set();
  const listeners = new Set();
  const stateListeners = new Set();
  let ready, timer, active;

  function add(task) {
    tasks.add(task);
    if (!byTab.has(task.tabId)) byTab.set(task.tabId, new Set());
    byTab.get(task.tabId).add(task);
  }

  function remove(task) {
    if (active === task) active = null;
    tasks.delete(task);
    byTab.get(task.tabId).delete(task);
    if (!byTab.get(task.tabId).size) byTab.delete(task.tabId);
    if (!isTerminal(task.state)) change(task, S.ABANDONED);
  }

  function change(task, state, error = null) {
    const previous = task.state;
    task.state = nextState(previous, state);
    task.error = error;
    if (task.state === previous) return;
    const entry = { event: task.state, taskId: task.taskId };
    Promise.resolve().then(() => log?.(entry)).catch(() => {});
    announce(task);
  }

  // DOM-маркеры (§10) обновляются только по TASK_UPDATE: молчаливая смена состояния
  // оставила бы страницу с индикатором «polling» после неудачи.
  function announce(task) {
    const message = { v: PROTOCOL_VERSION, type: MSG.TASK_UPDATE,
      payload: { widgetUid: task.widgetUid, taskId: task.taskId, state: task.state, error: task.error } };
    try {
      Promise.resolve(sendToTab(task.tabId, message, { frameId: task.frameId })).catch(() => {});
    } catch {
      // Вкладка могла закрыться между переходом и доставкой.
    }
    for (const fn of stateListeners) Promise.resolve().then(() => fn(view(task))).catch(() => {});
  }

  const save = () => store.save({ tasks: [...tasks] });
  const snapshot = () => ({ tasks: Array.from(tasks, view) });

  function start() {
    return ready ??= (async () => {
      const stored = await store.load();
      for (const task of stored?.tasks ?? []) {
        if (task.state === S.ABANDONED) continue;
        if (task.posting) {
          task.posting = false;
          change(task, S.UNKNOWN, 'Отправка прервана, результат неизвестен.');
        } else if (task.state === S.QUEUED && !task.inputData?.page_url) {
          change(task, S.FAILED, 'Повторите запрос после перезапуска.');
        }
        add(task);
      }
      schedule();
      if (stored) await save();
    })();
  }

  async function enqueue(request) {
    const { tabId, frameId = 0, widgetUid, type } = request;
    const ticket = { tabId };
    admitting.add(ticket);
    let config;
    try {
      await start();
      config = await getConfig();
      if (!admitting.has(ticket)) return { ok: false, error: 'Вкладка закрыта.' };
    } finally {
      admitting.delete(ticket);
    }
    if (!Number.isInteger(tabId) || !Number.isInteger(frameId) || typeof widgetUid !== 'string' || !widgetUid ||
        !Object.hasOwn(DEFAULTS.types, type) || config.enabled === false ||
        !(config.types?.[type] ?? DEFAULTS.types[type])) {
      return { ok: false, error: 'Тип выключен или запрос некорректен.' };
    }
    const inputData = input(request, config);
    if (!inputData) return { ok: false, error: 'Проверьте данные виджета и адрес страницы.' };
    const previous = [...(byTab.get(tabId) ?? [])].find(t =>
      t.frameId === frameId && t.widgetUid === widgetUid);
    const same = previous && previous.type === type && previous.inputData?.site_key === inputData.site_key;
    const expired = request.expiredTaskId != null;
    let attempts = 1;
    if (expired) {
      // Только после reset() в content. Запоздалое событие старой задачи игнорируем.
      if (!same || previous.taskId !== request.expiredTaskId || previous.state !== S.TOKEN_READY) {
        return { ok: false, error: 'Задача уже изменилась.' };
      }
      attempts = previous.attempts + 1;
    } else if (same && !isTerminal(previous.state)) {
      return { ok: true, task: view(previous) };
    }
    if ([...tasks].filter(t => t !== previous && working.has(t.state)).length >= LIMITS.MAX_ACTIVE_TASKS) {
      return { ok: false, error: `Лимит активных задач — ${LIMITS.MAX_ACTIVE_TASKS}.` };
    }
    if (expired) {
      change(previous, S.EXPIRED);
      const event = { to: S.QUEUED, attempts: previous.attempts,
        max_attempts: config.max_attempts ?? DEFAULTS.max_attempts };
      if (nextState(previous.state, event) !== S.QUEUED) {
        change(previous, S.FAILED, 'Исчерпан лимит попыток.');
        await save();
        return { ok: false, error: previous.error };
      }
      tasks.delete(previous);
      byTab.get(tabId).delete(previous);
    } else if (previous) remove(previous);
    const createdAt = now();
    const task = { tabId, frameId, widgetUid, type, inputData, taskId: null,
      state: expired ? S.QUEUED : S.DETECTED, attempts, hasToken: false, createdAt, nextAt: createdAt,
      deadlineAt: createdAt + (config.max_wait_s ?? DEFAULTS.max_wait_s) * MS_PER_SECOND,
      retries: 0, quotaRetry: false, posting: false };
    if (!expired) change(task, S.QUEUED);
    add(task);
    schedule();
    await save();
    return { ok: true, task: view(task) };
  }

  async function abandonTab(tabId) {
    for (const ticket of admitting) if (ticket.tabId === tabId) admitting.delete(ticket);
    await start();
    for (const task of byTab.get(tabId) ?? []) remove(task);
    schedule();
    await save();
  }

  // Один таймер для ближайшего запроса либо дедлайна, включая зависший HTTP.
  function schedule() {
    timers.clearTimeout(timer);
    const pending = [...tasks].filter(t => working.has(t.state));
    if (!pending.length) return;
    const wake = Math.min(active ? Infinity : pending[0].nextAt, ...pending.map(t => t.deadlineAt));
    timer = timers.setTimeout(tick, Math.max(0, wake - now()));
  }

  function tick() {
    let expired = false;
    for (const task of tasks) {
      if (working.has(task.state) && now() >= task.deadlineAt) {
        if (active === task) active = null;
        task.posting = false;
        change(task, S.FAILED, 'Время ожидания истекло.');
        expired = true;
      }
    }
    if (expired) save().catch(() => {});
    const task = [...tasks].find(t => working.has(t.state));
    if (!active && task && task.nextAt <= now()) {
      active = task;
      run(task).catch(() => {
        if (active === task) {
          task.posting = false;
          change(task, S.FAILED, 'Ошибка обработки задачи.');
        }
      }).finally(() => {
        if (active === task) {
          active = null;
          schedule();
          save().catch(() => {});
        }
      });
    }
    schedule();
  }

  function retry(task, result) {
    const code = result.httpStatus;
    const kind = result.error?.kind;
    if (code === 404 || kind === 'not_found') {
      change(task, S.UNKNOWN, messages.not_found);
    } else if (code === 429 || kind === 'quota') {
      if (task.quotaRetry) change(task, S.FAILED, messages.quota);
      else {
        task.quotaRetry = true;
        task.nextAt = now() + TIMING.RETRY_429_MS;
      }
    } else if ((code >= 500 || transient.has(kind)) && task.retries < TIMING.NETWORK_RETRIES) {
      task.nextAt = now() + TIMING.POLL_BASE_MS * TIMING.RETRY_FACTOR ** task.retries++;
    } else {
      change(task, S.FAILED, code === 401 ? messages.unauthorized :
        messages[kind] ?? 'Ошибка запроса к сервису.');
    }
  }

  async function run(task) {
    const create = task.taskId == null;
    if (create) {
      task.posting = true;
      await save();
      if (active !== task || now() >= task.deadlineAt) return;
    }
    const result = create ? await apiClient.createTask(task.type, task.inputData)
      : await apiClient.getTask(task.taskId, task.type);
    if (active !== task || now() >= task.deadlineAt) return;
    task.posting = false;
    if (!result.ok || result.status === S.FAILED) return retry(task, result);
    task.retries = 0;
    if (create) {
      task.taskId = result.taskId;
      task.pollStarted = now();
      change(task, S.SUBMITTED);
      change(task, S.POLLING);
    }
    if (result.status === S.SOLVED) {
      const payload = { taskId: task.taskId, widgetUid: task.widgetUid, type: task.type };
      if (task.type === TASK_TYPES.IMAGE_TEXT) payload.text = result.text;
      else payload.token = result.token;
      change(task, S.TOKEN_READY);
      task.hasToken = payload.token != null || payload.text != null;
      // Не удерживаем очередь, пока content отвечает на сообщение.
      const delivery = sendToTab(task.tabId, { v: PROTOCOL_VERSION, type: MSG.TOKEN_DELIVER, payload },
        { frameId: task.frameId });
      Promise.resolve(delivery).then(() => {
        if (!tasks.has(task)) return;
        for (const fn of listeners) Promise.resolve().then(() => fn(view(task))).catch(() => {});
      }, () => {
        if (!tasks.has(task)) return;
        change(task, S.FAILED, 'Не удалось передать результат во вкладку.');
        save().catch(() => {});
      });
      return;
    }
    if (now() - task.pollStarted < TIMING.POLL_FAST_UNTIL_MS) task.interval = TIMING.POLL_BASE_MS;
    else task.interval = Math.min(TIMING.POLL_MAX_MS,
      Math.max(TIMING.POLL_SLOW_MS, task.interval * TIMING.POLL_BACKOFF));
    task.nextAt = now() + task.interval;
  }

  function onToken(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function onState(fn) {
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
  }

  // Отчёт content'а о том, что произошло с токеном на странице. Переход проверяет
  // машина состояний: сообщение из мёртвой или уже решённой задачи игнорируется.
  function report(ref, state, error = null) {
    const { tabId, frameId = 0, widgetUid } = ref ?? {};
    const task = [...(byTab.get(tabId) ?? [])].find(item => item.frameId === frameId && item.widgetUid === widgetUid);
    if (!task || isTerminal(task.state)) return null;
    change(task, state, error);
    save().catch(() => {});
    return view(task);
  }

  return { start, enqueue, snapshot, abandonTab, onToken, onState, report };
}
