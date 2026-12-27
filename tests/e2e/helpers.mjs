// Стенд: браузер с расширением, фикстуры под публичным именем, учёт запросов к сервису.
import { spawn } from 'node:child_process';
import { cp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test as base } from 'playwright/test';
import { validateConfig } from '../../src/shared/config.js';
import { BAKED_PATH } from '../../src/shared/constants.js';
import { watchService, watchSubmits } from './watch.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const TMP = join(ROOT, 'tests/e2e/.tmp');
export const DIST_SNAPSHOT = join(TMP, 'dist-chrome');

// Сервис отвергает неразрешимые имена (docs/API.md), поэтому captcha-fixture.invalid
// не годится. На настоящий example.com запросы не уходят: браузер подменяет адрес
// правилом host-resolver-rules, а воркер сервиса в render_mode=widget страницу не грузит.
export const FIXTURE_HOST = 'example.com';
export const FAKE_KEY = `ac_${'0'.repeat(32)}`;

const { ANTICAPTCHA_E2E, ANTICAPTCHA_URL, ANTICAPTCHA_KEY } = process.env;
export const LIVE = ANTICAPTCHA_E2E === '1' && Boolean(ANTICAPTCHA_URL && ANTICAPTCHA_KEY);
export const SKIP_REASON = 'нужны ANTICAPTCHA_E2E=1, ANTICAPTCHA_URL и ANTICAPTCHA_KEY';
const SERVICE_URL = (LIVE ? ANTICAPTCHA_URL : 'https://anticaptcha.example.com').replace(/\/+$/, '');
const API_KEY = LIVE ? ANTICAPTCHA_KEY : FAKE_KEY;
const TASK_PATH = '/api/v1/task';

const INSTALL_TIMEOUT_MS = 15_000;
const DETECT_TIMEOUT_MS = 15_000;
const SOLVE_TIMEOUT_MS = 200_000;
const SERVER_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
// Доказать, что чего-то НЕ случилось, можно только окном тишины: оно заведомо больше
// submit_delay_ms (400) и debounce сканера (250).
export const QUIET_MS = 3_000;

export async function makeBakedExtension(dir, overrides = {}) {
  const config = { api_base_url: SERVICE_URL, api_key: API_KEY, ...overrides };
  const { errors } = validateConfig(config);
  const unknown = Object.keys(overrides).filter(key => !Object.hasOwn(validateConfig().value, key));
  if (errors.length || unknown.length) {
    throw new Error(`Некорректные ключи baked config: ${[...errors, ...unknown].join(', ')}`);
  }
  await cp(DIST_SNAPSHOT, dir, { recursive: true });
  const file = join(dir, BAKED_PATH);
  await rm(file, { force: true });
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  return dir;
}

export async function serveFixtures(port = 0) {
  const child = spawn(process.execPath, [join(ROOT, 'tools/fixture-server.mjs'), String(port)],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const stop = () => { child.kill(); };
  try {
    // При порте 0 его выбирает ядро: сервер печатает адрес, когда уже слушает.
    const actual = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Сервер фикстур не ответил вовремя')), SERVER_TIMEOUT_MS);
      createInterface({ input: child.stdout }).on('line', line => {
        const match = /:(\d+)\/$/.exec(line);
        if (!match) return;
        clearTimeout(timer);
        resolve(Number(match[1]));
      });
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Сервер фикстур завершился с кодом ${code}`));
      });
    });
    const response = await fetch(`http://127.0.0.1:${actual}/no-captcha.html`);
    if (!response.ok) throw new Error(`Сервер фикстур ответил ${response.status}`);
    return { port: actual, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

export async function openWithExtension({ extensionDir, profileDir, port }) {
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chromium',
    headless: true,
    chromiumSandbox: false, // Playwright сам добавит --no-sandbox
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      `--host-resolver-rules=MAP ${FIXTURE_HOST} 127.0.0.1:${port}`,
    ],
  });
  const service = await watchService(context, { serviceUrl: SERVICE_URL, taskPath: TASK_PATH });
  const page = context.pages()[0] ?? await context.newPage();
  const submits = await watchSubmits(page, { host: FIXTURE_HOST, port });
  const close = async () => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
  };
  return { context, page, service, submits, close };
}

/** Токен задачи напрямую от сервиса, мимо браузера и расширения. */
export async function expectTokenFromService(taskId) {
  let status;
  let body;
  try {
    const response = await fetch(`${SERVICE_URL}${TASK_PATH}/${taskId}`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    status = response.status;
    body = await response.json();
  } catch {
    // Исходная ошибка fetch несёт адрес сервиса, наружу её не отдаём.
    throw new Error(`Сервис не отдал задачу ${taskId} (HTTP ${status ?? 'нет ответа'})`);
  }
  expect(status, `HTTP-код задачи ${taskId}`).toBe(200);
  expect(body.status, `статус задачи ${taskId}`).toBe('solved');
  expect(typeof body.result?.token === 'string' && body.result.token.length > 0,
    `у задачи ${taskId} есть токен`).toBe(true);
  return body.result.token;
}

export const widgetOf = (scope, type, index = 0) =>
  scope.locator(`[data-anticaptcha-widget="${type}"]`).nth(index);

/** scope — page или frameLocator. Сначала короткое ожидание детекции, потом длинное — решения. */
export async function waitForState(scope, { type, index = 0, state }) {
  const wanted = [state].flat();
  const widget = widgetOf(scope, type, index);
  await expect(widget, `расширение пометило виджет ${type} №${index}`)
    .toBeAttached({ timeout: DETECT_TIMEOUT_MS });
  await expect(widget, `виджет ${type} №${index} дошёл до конечного состояния`)
    .toHaveAttribute('data-anticaptcha-state', new RegExp(`^(${[...wanted, 'failed'].join('|')})$`),
      { timeout: SOLVE_TIMEOUT_MS });
  const actual = await widget.getAttribute('data-anticaptcha-state');
  const error = await widget.getAttribute('data-anticaptcha-error');
  expect(wanted, `состояние «${actual}», причина: ${error ?? 'не указана'}`).toContain(actual);
  return widget;
}

export async function taskIdOf(widget) {
  const id = await widget.getAttribute('data-anticaptcha-task');
  expect(id, 'data-anticaptcha-task — номер задачи').toMatch(/^\d+$/);
  return Number(id);
}

export const test = base.extend({
  // eslint-disable-next-line no-empty-pattern -- Playwright требует деструктуризацию
  fixtureServer: [async ({}, use) => {
    const server = await serveFixtures();
    await use(server);
    server.stop();
  }, { scope: 'worker' }],

  /** open('turnstile.html', { auto_submit: false }) → стенд с открытой страницей. */
  open: async ({ fixtureServer }, use, testInfo) => {
    const dir = join(TMP, testInfo.testId);
    let stand;
    try {
      await use(async (fixture, overrides) => {
        const extensionDir = await makeBakedExtension(join(dir, 'extension'), overrides);
        stand = await openWithExtension({
          extensionDir, profileDir: join(dir, 'profile'), port: fixtureServer.port,
        });
        await stand.page.goto(`http://${FIXTURE_HOST}/${fixture}`, { waitUntil: 'domcontentloaded' });
        await expect(stand.page.locator('html[data-anticaptcha="1"]'), 'расширение загружено')
          .toBeAttached({ timeout: INSTALL_TIMEOUT_MS });
        return stand;
      });
    } finally {
      await stand?.close();
      // В копии расширения лежит ключ.
      await rm(dir, { recursive: true, force: true });
      if (stand) console.log(`  задач создано: ${stand.service.taskIds.length}`);
    }
  },
});

export { expect };
