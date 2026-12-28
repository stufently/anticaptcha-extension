// Стенд: браузер с расширением, фикстуры под публичным именем, учёт запросов к сервису.
import { cp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, expect as playwrightExpect, test as base } from 'playwright/test';
import { validateConfig } from '../../src/shared/config.js';
import { BAKED_PATH, DOM_ATTR, STATE } from '../../src/shared/constants.js';
import { openPopup } from './background.mjs';
import { watchCaptures } from './captures.mjs';
import { watchEvents } from './journal.mjs';
import { openRunDir } from './paths.mjs';
import { guardExpect, readWidget } from './safe.mjs';
import { scrubErrors, secretsFrom } from './secrets.mjs';
import { serveFixtures } from './serve.mjs';
import { createServiceReader } from './service.mjs';
import { watchImages, watchService, watchSubmits } from './watch.mjs';

/** Узлы и страницы в проверки не передаём: их разметка попала бы в отчёт (safe.mjs). */
export const expect = guardExpect(playwrightExpect);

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
export const SOLVE_TIMEOUT_MS = 200_000;
// Шаг, который от сервиса не зависит: колбэк, статус страницы, ответ сервера фикстур.
export const STEP_TIMEOUT_MS = 15_000;
// Доказать, что чего-то НЕ случилось, можно только окном тишины: оно заведомо больше
// submit_delay_ms (400) и debounce сканера (250). Для отправленной формы окно длиннее: SILENCE_MS.
export const QUIET_MS = 3_000;

const INSTALLED = `html[${DOM_ATTR.ROOT}="1"]`;
const FINAL = 'конечное';

/** Ждёт признака. Срок назван всегда: без него expect.poll молча берёт 5 с, а не таймаут теста. */
export const eventually = (read, message, timeout = STEP_TIMEOUT_MS) => expect.poll(read, { message, timeout });

export async function makeBakedExtension(dist, dir, overrides = {}) {
  const config = { api_base_url: SERVICE_URL, api_key: API_KEY, ...overrides };
  const { errors } = validateConfig(config);
  const unknown = Object.keys(overrides).filter(key => !Object.hasOwn(validateConfig().value, key));
  if (errors.length || unknown.length) {
    throw new Error(`Некорректные ключи baked config: ${[...errors, ...unknown].join(', ')}`);
  }
  await cp(dist, dir, { recursive: true });
  // wx: файл создаём мы, иначе права достались бы от чужого.
  await writeFile(join(dir, BAKED_PATH), JSON.stringify(config), { mode: 0o600, flag: 'wx' });
  return dir;
}

export async function openWithExtension({ extensionDir, profileDir, ...options }) {
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chromium',
    headless: true,
    chromiumSandbox: false, // Playwright сам добавит --no-sandbox
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      `--host-resolver-rules=MAP ${FIXTURE_HOST} 127.0.0.1:${options.port}`,
    ],
  });
  try {
    return await equip(context, options);
  } catch (error) {
    await context.close(); // стенда ещё нет, закрыть браузер больше некому
    throw error;
  }
}

async function equip(context, { port, navigate, hold, captures, withhold }) {
  const service = await watchService(context, { serviceUrl: SERVICE_URL, taskPath: TASK_PATH, withhold });
  const images = watchImages(context, { host: FIXTURE_HOST });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  // Только по заказу: счётчик не даёт фону уснуть, а остальным сценариям его сон полезен.
  const readCaptures = captures ? await watchCaptures(worker) : null;
  const page = context.pages()[0] ?? await context.newPage();
  const { submits, gates } = await watchSubmits(page, { host: FIXTURE_HOST, port, navigate, hold });
  const journal = await watchEvents(page);
  let popup;
  const background = () => (popup ??= openPopup(context, new URL(worker.url()).host, readCaptures));
  const close = async () => {
    for (const { open } of Object.values(gates)) open(); // тест мог упасть раньше, чем открыл их
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
  };
  return { context, page, service, submits, gates, images, journal, background, close };
}

const reader = createServiceReader({ url: SERVICE_URL, key: API_KEY, taskPath: TASK_PATH });
/** Задача напрямую от сервиса, мимо браузера и расширения. */
export const { fetchTask, answer: answerFromService } = reader;

export const widgetOf = (scope, type, index = 0) =>
  scope.locator(`[${DOM_ATTR.WIDGET}="${type}"]`).nth(index);

/** scope — page или frameLocator. Сначала короткое ожидание детекции, потом длинное — решения. */
export async function waitForState(scope, { type, index = 0, state }) {
  const wanted = [state].flat();
  const final = new Set([...wanted, STATE.FAILED]);
  const widget = widgetOf(scope, type, index);
  // Фрейма с виджетом может ещё не быть: чтение тогда падает, а ждать всё равно надо.
  await eventually(async () => (await readWidget(widget).catch(() => null))?.present ?? false,
    `расширение пометило виджет ${type} №${index}`, DETECT_TIMEOUT_MS).toBe(true);
  let seen;
  await eventually(async () => (final.has((seen = await readWidget(widget)).state) ? FINAL : seen.state),
    `виджет ${type} №${index} дошёл до конечного состояния`, SOLVE_TIMEOUT_MS).toBe(FINAL);
  expect(wanted, `состояние: ${seen.state}, причина: ${seen.cause}`).toContain(seen.state);
  return widget;
}

export async function taskIdOf(widget) {
  const { taskId } = await readWidget(widget);
  expect(taskId !== null, `${DOM_ATTR.TASK} — номер задачи`).toBe(true);
  return taskId;
}

export const test = base.extend({
  // Заводится раньше open, значит и снимается позже: видит ошибки теста и закрытия браузера.
  // error-context.md Playwright пишет ещё позже, уже из очищенного текста.
  cleanErrors: [async ({}, use, testInfo) => { // eslint-disable-line no-empty-pattern
    await use();
    scrubErrors(testInfo.errors, LIVE ? secretsFrom(process.env) : []);
  }, { auto: true }],

  // eslint-disable-next-line no-empty-pattern -- Playwright требует деструктуризацию
  fixtureServer: [async ({}, use) => {
    const server = await serveFixtures();
    await use(server);
    server.stop();
  }, { scope: 'worker' }],

  /**
   * open('turnstile.html', { auto_submit: false }) → стенд с открытой страницей.
   * navigate: true — отправка формы уводит на страницу результата, иначе ответ 204.
   * hold: true (вместе с navigate) — ответ и конец загрузки ждут stand.gates.
   * captures: true — считать снимки вкладки.
   * withhold: true — не отдавать расширению готовое решение до stand.service.release().
   */
  open: async ({ fixtureServer }, use, testInfo) => {
    const run = openRunDir();
    const dir = join(run.dir, testInfo.testId);
    let stand;
    try {
      await use(async (fixture, overrides, options = {}) => {
        const extensionDir = await makeBakedExtension(run.dist, join(dir, 'extension'), overrides);
        stand = await openWithExtension({
          extensionDir, profileDir: join(dir, 'profile'), port: fixtureServer.port, ...options,
        });
        await stand.page.goto(`http://${FIXTURE_HOST}/${fixture}`, { waitUntil: 'domcontentloaded' });
        await eventually(() => stand.page.locator(INSTALLED).count(), 'расширение загружено', INSTALL_TIMEOUT_MS).toBe(1);
        return stand;
      });
    } finally {
      try {
        await stand?.close();
      } finally {
        // В копии расширения лежит ключ: каталог снимается даже если закрытие упало.
        await rm(dir, { recursive: true, force: true });
      }
      // Разница — отбитые попытки: зелёный прогон с повторами виден по этой строке.
      if (stand) console.log(`  POST задачи: ${stand.service.attempts.length}, принято: ${stand.service.accepted.length}`);
    }
  },
});
