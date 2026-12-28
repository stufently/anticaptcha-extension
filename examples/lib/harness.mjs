// Общая обвязка Node-примеров: копия сборки с конфигом, фикстура, ожидание по DOM-контракту.
// Всё, что относится к конкретному фреймворку, лежит в самом примере.
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { calledOnce, PROBE_KEY, startCanary } from './canary.mjs';
import { FIXTURE, FIXTURE_HOST } from './fixture.mjs';
import { startFixtures, withTimeout, withWorkspace } from './process.mjs';
import { describe, ExampleError } from './redact.mjs';
import { printReport } from './report.mjs';
import { DIST, expectedToken, service } from './run-env.mjs';
import { runtimeInfo, versionNumber } from './runtime-info.mjs';

export { FIXTURE, FIXTURE_HOST };
const BAKED_PATH = 'config/ac-extension.config.json';
// Фикстура отдаётся по http, а Chromium сам переводит её на https и показывает заглушку.
// Playwright отключает это по умолчанию, остальным нужен флаг. Сайтам на https он не нужен.
export const ALLOW_HTTP = '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable';
// Запуск браузера вместе с первой навигацией.
export const OPEN_TIMEOUT_MS = 60_000;

const LOAD_TIMEOUT_MS = 15_000;
const SOLVE_TIMEOUT_MS = 200_000; // больше max_wait_s расширения (180 с)
const EVALUATE_TIMEOUT_MS = 10_000;
const POLL_MS = 250;
// Что второго запроса не будет, доказывает только окно тишины после отказа.
const QUIET_MS = 3_000;
// Вердикты contract.js, которые доходят до отчёта как есть; остальные означают failed.
const FINAL = ['ok', 'unsupported-fixture'];

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
export const RECORD_EVENTS = await read('./record-events.js');
const CONTRACT = await read('./contract.js');

/** Копия <DIST>/<target> с заданным конфигом: исходный, в котором бывает настоящий ключ, не остаётся. */
export async function copyExtension(target, directory, config) {
  const source = join(DIST, target);
  // Файл с возможным ключом не копируем вовсе, поэтому лишней копии нет ни на миг.
  await cp(source, directory, { recursive: true, filter: path => path !== join(source, BAKED_PATH) })
    .catch(error => { throw new ExampleError(`Не скопирована сборка ${target} (${error.code}): нужен npm run build`); });
  await writeFile(join(directory, BAKED_PATH), JSON.stringify(config), { mode: 0o600, flag: 'wx' });
  return JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
}

function serviceConfig(mode, canaryUrl) {
  if (mode === 'load-check') return { api_base_url: canaryUrl, api_key: PROBE_KEY };
  const [url, key] = [service.url.trim(), service.key.trim()];
  if (!url || !key) throw new ExampleError('Режим solve: задайте ANTICAPTCHA_URL и ANTICAPTCHA_KEY в окружении');
  // Без авто-сабмита страница не уходит с формы: виджет в injected и статус solved доживают до проверки.
  return { api_base_url: url, api_key: key, auto_submit: false };
}

async function waitForVerdict(readPage, limit) {
  const deadline = Date.now() + limit;
  for (;;) {
    const last = await readPage();
    // Срок сверяем после чтения: ответ, пришедший позже, уже не успех.
    if (Date.now() >= deadline) return { ...last, verdict: 'failed', exception: `Нет вердикта за ${limit} мс` };
    if (last.verdict !== 'pending') return last;
    await sleep(POLL_MS);
  }
}

async function check(report, open, { target, packages }, { directory, defer, inspectEnvironment }) {
  const { mode } = report;
  const canary = await startCanary(defer);
  const extensionDir = join(directory, 'extension');
  const { version } = await copyExtension(target, extensionDir, serviceConfig(mode, canary.url));
  try {
    report.runtime = runtimeInfo(packages);
    const port = await startFixtures(defer);
    const { evaluate, browser } = await withTimeout(open({
      extensionDir,
      profileDir: join(directory, 'profile'),
      port,
      pageUrl: `http://${FIXTURE_HOST}/${FIXTURE}`,
      onClose: step => defer('Закрытие браузера', step),
    }), OPEN_TIMEOUT_MS, 'Запуск браузера');
    report.runtime.browser = versionNumber(browser);
    report.environment = inspectEnvironment();
    if (report.environment.clean === false) throw new ExampleError('Адрес, ключ или токен попали в окружение процессов');

    const expression = `(${CONTRACT.trim()})(${JSON.stringify(mode)}, ${JSON.stringify(expectedToken)})`;
    const readPage = async () => JSON.parse(await withTimeout(evaluate(expression), EVALUATE_TIMEOUT_MS, 'Чтение страницы'));
    Object.assign(report, await waitForVerdict(readPage, mode === 'solve' ? SOLVE_TIMEOUT_MS : LOAD_TIMEOUT_MS));
    if (mode === 'load-check') {
      if (report.verdict === 'ok') {
        await sleep(QUIET_MS);
        Object.assign(report, await readPage()); // за время тишины страница могла измениться
      }
      report.serviceCalls = canary.calls;
      if (report.verdict === 'ok' && !calledOnce(canary.calls)) report.verdict = 'failed';
    }
    if (report.version !== version && report.verdict === 'ok') report.verdict = 'failed';
  } finally {
    // Ключ удаляем первым: закрытие браузера ниже может занять весь свой лимит.
    await rm(join(extensionDir, BAKED_PATH), { force: true });
  }
}

/**
 * open({ extensionDir, profileDir, port, pageUrl, onClose }) запускает браузер, сразу отдаёт его
 * закрытие в onClose, открывает pageUrl и возвращает { evaluate(expression), browser: версия }.
 * packages — { имя: import.meta.resolve(имя) }.
 */
export async function runExample(name, open, { target = 'chrome', packages = {} } = {}) {
  const report = { example: name, verdict: 'failed' };
  try {
    const { values: { mode } } = parseArgs({ options: { mode: { type: 'string', default: 'load-check' } } });
    if (!['load-check', 'solve'].includes(mode)) throw new ExampleError('--mode: load-check или solve');
    report.mode = mode;
    await withWorkspace(report, workspace => check(report, open, { target, packages }, workspace));
  } catch (error) {
    report.verdict = 'failed';
    report.exception = describe(error);
  }
  if (!FINAL.includes(report.verdict) || report.cleanup?.problems.length) report.verdict = 'failed';
  printReport(report);
  // Не exitCode: зависший браузер держал бы цикл событий открытым.
  process.exit(report.verdict === 'ok' ? 0 : 1);
}
