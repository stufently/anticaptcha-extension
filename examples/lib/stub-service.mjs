// Заглушка сервиса для проверки ветки solve без живого инстанса:
//   node examples/lib/stub-service.mjs <команда примера> --mode solve
// Слушает loopback и принимает ровно одну последовательность: верное создание задачи, затем один
// её опрос (формы ответов — docs/API.md). Любой другой запрос получает отказ и роняет прогон.
import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { TOKEN_ENV } from './run-env.mjs';
import { problemsOf, readBody } from './stub-request.mjs';

const KEY = `ac_${'0'.repeat(32)}`;
const TASK_PATH = '/api/v1/task';
// Случайный номер: клиент может узнать его только из ответа на POST.
const TASK_ID = randomInt(2, 2 ** 31);
// Новый на каждый прогон: пример сверяет с ним поле, и токен от другого прогона не подойдёт.
const TOKEN = `stub-${randomUUID()}`;
const EXPECTED = [
  { request: `POST ${TASK_PATH}`, reply: { task_id: TASK_ID, status: 'pending' } },
  {
    request: `GET ${TASK_PATH}/${TASK_ID}`,
    reply: { task_id: TASK_ID, status: 'solved', type: 'turnstile', result: { token: TOKEN } },
  },
];
const HTTP = { OK: 200, UNAUTHORIZED: 401, CONFLICT: 409, TOO_LARGE: 413, UNPROCESSABLE: 422 };
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM'];
// Чужой путь не печатаем: в нём может быть что угодно.
const KNOWN_REQUEST = /^(?:GET|POST) \/api\/v1\/task(?:\/\d{1,16})?$/;

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Использование: node examples/lib/stub-service.mjs <команда> [аргументы]');
  process.exit(2);
}

const seen = [];

async function judge(entry, index, req, request) {
  const body = await readBody(req);
  if (req.headers.authorization !== `Bearer ${KEY}`) return HTTP.UNAUTHORIZED;
  // Номер запроса — его место в последовательности. После первого нарушения места уже не
  // совпадают, поэтому токен не выдаётся, даже если дальше придут правильные запросы.
  const inOrder = seen.slice(0, index).every(({ status }) => status === HTTP.OK);
  if (EXPECTED[index]?.request !== request || !inOrder) return HTTP.CONFLICT;
  if (req.method !== 'POST') return HTTP.OK;
  if (body === null) return HTTP.TOO_LARGE;
  const problems = problemsOf(body);
  if (!problems.length) return HTTP.OK;
  entry.problems = problems;
  return HTTP.UNPROCESSABLE;
}

const server = createServer(async (req, res) => {
  // Без query-строки: её не логируем (docs/SPEC.md §11).
  const request = `${req.method} ${req.url.split('?', 1)[0]}`;
  const entry = { request: KNOWN_REQUEST.test(request) ? request : '(другой запрос)', status: null };
  // Место занимаем до чтения тела: иначе короткий GET обогнал бы POST.
  const index = seen.push(entry) - 1;
  try {
    entry.status = await judge(entry, index, req, request);
    res.writeHead(entry.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(entry.status === HTTP.OK ? EXPECTED[index].reply : { detail: 'unexpected request' }));
  } catch {
    res.destroy(); // клиент оборвал запрос: status остаётся null, и прогон не засчитан
  }
});
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));

function finish(code) {
  const expected = EXPECTED.map(({ request }) => request);
  const matched = seen.length === expected.length
    && seen.every(({ request, status }, index) => request === expected[index] && status === HTTP.OK);
  console.log(JSON.stringify({ stub: matched ? 'ok' : 'failed', expected, seen }));
  if (!matched) console.error('Заглушка: запросы не совпали с ожидаемыми');
  process.exit(code || (matched ? 0 : 1));
}

// Адрес и ключ пользователя, если они были, уже изъяты из окружения модулем run-env.mjs.
const child = spawn(command, args, {
  stdio: 'inherit',
  env: {
    ...process.env,
    ANTICAPTCHA_URL: `http://127.0.0.1:${server.address().port}`,
    ANTICAPTCHA_KEY: KEY,
    [TOKEN_ENV]: TOKEN,
  },
});
// Пример сам убирает временные файлы, для этого сигнал должен до него дойти.
for (const signal of FORWARDED_SIGNALS) process.on(signal, () => child.kill(signal));
child.once('error', error => {
  console.error(`Команда не запустилась: ${error.code}`);
  finish(1);
});
child.once('close', code => finish(code ?? 1));
