// Каталог прогона. Копия расширения с baked-ключом, профили и отчёты живут ВНЕ рабочего дерева
// (docs/CONTRACT.md §8). Это проверяется, а не предполагается: путь канонизируется, и каталог,
// который на деле лежит внутри checkout, отвергается до первой записи.
//
// Playwright очищает outputDir ДО globalSetup. Поэтому каталог резервирует уже загрузка конфига:
// занятое имя — ошибка раньше, чем Playwright узнает путь. При импорте модуля ничего не происходит.
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findLeaks, secretsFrom } from './secrets.mjs';

export const ROOT = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const RUN_ID = /^[\w-]{8,64}$/;
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const OWNER_FILE = '.owner';
const LEASE_ENV = 'ANTICAPTCHA_E2E_LEASE'; // ставит только владелец каталога, для своих воркеров
const EXIT_SIGNALS = { SIGHUP: 129, SIGTERM: 143 };
const SIGINT_CODE = 130;
const SIGINT_REPEAT_MS = 1_000; // терминал и npx присылают один Ctrl+C дважды
const SIGINT_DEADLINE_MS = 30_000; // дольше teardown не ждём: он завис
// Сюда стенд писал раньше; остальное — каталоги отчётов Playwright по умолчанию.
const FORBIDDEN = ['tests/e2e/.tmp', 'test-results', 'playwright-report', 'blob-report'];

// lstat, а не exists: висячий симлинк — тоже след.
const present = path => Boolean(lstatSync(path, { throwIfNoEntry: false }));

// realpath не работает с несуществующим путём: разворачиваем ближайшего живого предка.
function canonical(path) {
  const parent = dirname(path);
  if (existsSync(path) || parent === path) return realpathSync(path);
  return join(canonical(parent), relative(parent, path));
}

export function inside(root, path) {
  const way = relative(root, path);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/**
 * Каталог, в котором прогон заведёт свой. Важно, куда путь ведёт на деле: симлинк и «..» допустимы,
 * если итог вне дерева. Относительный путь и путь внутрь дерева — ошибка.
 */
export function resolveBase(raw, root = ROOT) {
  if (!isAbsolute(raw)) throw new Error('ANTICAPTCHA_E2E_TMP: нужен абсолютный путь');
  const base = canonical(resolve(raw));
  if (inside(root, base)) {
    throw new Error('Временный каталог e2e лежит внутри рабочего дерева: задайте ANTICAPTCHA_E2E_TMP вне его');
  }
  return base;
}

const layout = dir => ({ dir, dist: join(dir, 'dist-chrome'), results: join(dir, 'results'), report: join(dir, 'report') });

/** Следы стенда в рабочем дереве: там мог бы лежать ключ. */
export function assertTreeClean(root = ROOT) {
  const found = FORBIDDEN.filter(path => present(join(root, path)));
  if (found.length) {
    throw new Error(`Следы e2e в рабочем дереве: ${found.join(', ')}. Там может быть ключ — проверьте и удалите`);
  }
}

// Последнее, что делает владелец. Playwright пишет .last-run.json уже после teardown, поэтому проверять
// отчёты раньше выхода процесса нельзя.
function finish({ dir, results, report }) {
  const problems = [];
  // Текст чужой ошибки не печатаем: у fs в нём путь, у URL — разбираемый адрес.
  const attempt = (label, action) => {
    try { action(); } catch (error) { problems.push(`${label} (${error.code ?? error.name})`); }
  };
  attempt('отчёты не проверены', () => {
    const secrets = secretsFrom(process.env);
    const found = [results, report].flatMap(path => findLeaks(path, secrets));
    const kinds = [...new Set(found)].map(kind => `${kind} — ${found.filter(item => item === kind).length}`);
    if (kinds.length) problems.push(`отчёты не чисты: ${kinds.join(', ')}`);
  });
  attempt('каталог прогона не удалён', () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  try { assertTreeClean(); } catch (error) { problems.push(error.message); } // в нём только имена из FORBIDDEN
  if (!problems.length) return;
  for (const problem of problems) console.error(`e2e: ${problem}`);
  process.exitCode ||= 1;
}

// Первый Ctrl+C Playwright завершает сам, с teardown, и снимает свой обработчик. Второй убил бы
// процесс без события exit, то есть без уборки. Зависший teardown обрывает срок.
function handleSignals(deadlineMs) {
  for (const [signal, code] of Object.entries(EXIT_SIGNALS)) process.once(signal, () => process.exit(code));
  let interruptedAt = null;
  process.on('SIGINT', () => {
    const now = Date.now();
    if (interruptedAt === null) {
      interruptedAt = now;
      // Кроме нас сигнал никто не ждёт: раннер ещё не начал или уже закончил.
      if (process.listenerCount('SIGINT') === 1) process.exit(SIGINT_CODE);
      setTimeout(() => process.exit(SIGINT_CODE), deadlineMs).unref();
    } else if (now - interruptedAt > SIGINT_REPEAT_MS) process.exit(SIGINT_CODE);
  });
}

function reserve(base, runId, deadlineMs) {
  if (!RUN_ID.test(runId)) throw new Error('ANTICAPTCHA_E2E_RUN: недопустимое имя прогона');
  const run = layout(join(base, `anticaptcha-e2e-${runId}`));
  mkdirSync(base, { recursive: true });
  try {
    mkdirSync(run.dir, { mode: PRIVATE_DIR }); // не recursive: занятое имя — чужой прогон
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Каталог прогона с таким ANTICAPTCHA_E2E_RUN уже есть: он чужой, не трогаем', { cause: error });
  }
  process.once('exit', () => finish(run));
  handleSignals(deadlineMs);
  const token = randomUUID();
  writeFileSync(join(run.dir, OWNER_FILE), token, { mode: PRIVATE_FILE, flag: 'wx' });
  process.env[LEASE_ENV] = JSON.stringify({ pid: process.pid, dir: run.dir, token });
  return run;
}

// Воркер — прямой потомок владельца. Переменная, доставшаяся от прошлого или чужого прогона, не
// подойдёт ни по процессу, ни по метке в каталоге.
function attach(lease) {
  let known;
  try {
    const { pid, dir, token } = JSON.parse(lease);
    known = [process.pid, process.ppid].includes(pid) && readFileSync(join(dir, OWNER_FILE), 'utf8') === token
      ? layout(dir) : null;
  } catch {
    known = null;
  }
  if (!known) throw new Error(`${LEASE_ENV} досталась от другого прогона: уберите её из окружения`);
  return known;
}

/** Главный процесс заводит каталог и отвечает за уборку, его воркеры только узнают путь. */
export function openRunDir({ env = process.env, deadlineMs = SIGINT_DEADLINE_MS } = {}) {
  if (env[LEASE_ENV]) return attach(env[LEASE_ENV]);
  return reserve(resolveBase(env.ANTICAPTCHA_E2E_TMP || tmpdir()),
    env.ANTICAPTCHA_E2E_RUN || `${process.pid}-${randomUUID()}`, deadlineMs);
}
