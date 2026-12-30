// Firefox: установка пакета, атрибуты DOM-контракта и image_text с ответом 204 на отправку формы.
// Это не сценарий 2 из SPEC §14: Turnstile, callback, page_passed и popup здесь не проверяются, а реестр
// POST задач не ведётся (CONTRACT §8), поэтому лишнюю оплаченную задачу ветка не заметит.
// Без сервиса пропускается только последний тест: нет браузера или канала — это падение, а не skip.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ATTR_ON, BAKED_PATH, DOM_ATTR, PAGE_STATUS, STATE, TASK_TYPES } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { SILENCE_MS } from './assertions.mjs';
import { assertLoopback, launchFirefox, packageSnapshot, serveFirefoxFixtures, snapshotPackage } from './firefox.mjs';
import { describeAttributes, fixtureUrl } from './firefox-parse.mjs';
import {
  answerFromService, eventually, expect, FIXTURE_HOST, LIVE, makeBakedExtension, SKIP_REASON, SOLVE_TIMEOUT_MS,
  test as base,
} from './helpers.mjs';
import { parseTaskId } from './ledger.mjs';
import { openRunDir, ROOT } from './paths.mjs';
import { ABSENT } from './safe.mjs';

const FIXTURE = 'image-text.html';
const FIELD = 'input[name="code"]';
const FINAL = 'конечное';
const ATTACHED = 'Firefox: расширение воткнулось в страницу';
const ATTACH_TIMEOUT_MS = 15_000;

const test = base.extend({
  /** openFirefox({ baked }) → браузер с копией dist/firefox. baked: false — конфиг пуст, в сеть не ходим. */
  openFirefox: async ({}, use, testInfo) => { // eslint-disable-line no-empty-pattern
    const run = openRunDir();
    const dir = join(run.dir, testInfo.testId);
    let server;
    let browser;
    try {
      await use(async ({ baked }) => {
        await assertLoopback(FIXTURE_HOST);
        const clean = packageSnapshot(run.dir);
        const extensionDir = join(dir, 'extension');
        if (baked) await makeBakedExtension(clean, extensionDir);
        else {
          await snapshotPackage(extensionDir, clean);
          await mkdir(dirname(join(extensionDir, BAKED_PATH)), { recursive: true });
          await writeFile(join(extensionDir, BAKED_PATH), '{}');
        }
        await mkdir(testInfo.outputDir, { recursive: true });
        server = await serveFirefoxFixtures();
        browser = await launchFirefox({ extensionDir, dir, logFile: testInfo.outputPath('web-ext.log') });
        const openFixture = async page => {
          await browser.open(fixtureUrl(FIXTURE_HOST, server.port, page));
          // Без этого шага отсутствие content script выглядело бы как долгое ожидание исхода.
          await eventually(async () => (await browser.readAttributes()).page[DOM_ATTR.ROOT],
            ATTACHED, ATTACH_TIMEOUT_MS).toBe(ATTR_ON);
        };
        return { ...browser, extensionDir, openFixture, submits: server.submits };
      });
    } finally {
      try {
        await browser?.close();
      } finally {
        server?.stop();
        await rm(dir, { recursive: true, force: true }); // в копии расширения лежит ключ
      }
    }
  },
});

const packageVersion = async () => JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version;

/** В атрибутах здесь только слова контракта (firefox-parse.mjs). */
const print = (moment, seen) => {
  for (const line of describeAttributes(seen)) console.log(`  ${moment}: ${line}`);
};

/** Ждёт исхода. Форма уходит позже, поэтому её отметки в этом снимке может ещё не быть. */
async function waitForOutcome(browser, timeout) {
  const outcomes = new Set([STATE.INJECTED, STATE.FAILED]);
  let seen;
  await eventually(async () => {
    seen = await browser.readAttributes();
    const state = seen.widget?.[DOM_ATTR.STATE] ?? ABSENT;
    return outcomes.has(state) ? FINAL : state;
  }, 'Firefox: виджет дошёл до конечного состояния', timeout).toBe(FINAL);
  print('исход', seen);
  return seen;
}

test('Firefox: dist/firefox ставится как временный аддон', async ({ openFirefox }) => {
  const { installed, extensionDir } = await openFirefox({ baked: false });
  expect(installed === extensionDir, 'web-ext установил именно копию dist/firefox').toBe(true);
});

test('Firefox: content script ставит атрибуты DOM-контракта, фон отвечает', async ({ openFirefox }) => {
  const browser = await openFirefox({ baked: false });
  await browser.openFixture(FIXTURE);
  // Без адреса и ключа отказывает фон: причина в DOM доказывает и обратный путь до страницы.
  expect(await waitForOutcome(browser)).toEqual({
    page: { [DOM_ATTR.ROOT]: ATTR_ON, [DOM_ATTR.VERSION]: await packageVersion(), [DOM_ATTR.STATUS]: PAGE_STATUS.FAILED },
    widget: { [DOM_ATTR.WIDGET]: TASK_TYPES.IMAGE_TEXT, [DOM_ATTR.STATE]: STATE.FAILED,
      [DOM_ATTR.ERROR]: REASON.CONFIG, [DOM_ATTR.TASK]: ABSENT },
    form: { [DOM_ATTR.SUBMITTED]: ABSENT },
  });
  expect(browser.submits.length, 'форма не отправлена').toBe(0);
});

test('Firefox: image_text решён живым сервисом, ответ в поле, один сабмит', async ({ openFirefox }) => {
  test.skip(!LIVE, SKIP_REASON);
  const browser = await openFirefox({ baked: true });
  await browser.openFixture(FIXTURE);
  const solved = await waitForOutcome(browser, SOLVE_TIMEOUT_MS);
  expect(solved.widget[DOM_ATTR.STATE], `причина: ${solved.widget[DOM_ATTR.ERROR]}`).toBe(STATE.INJECTED);
  const taskId = parseTaskId(solved.widget[DOM_ATTR.TASK]);
  expect(taskId !== null, `${DOM_ATTR.TASK} — номер задачи`).toBe(true);
  expect(solved.widget, 'решённый виджет').toEqual({ [DOM_ATTR.WIDGET]: TASK_TYPES.IMAGE_TEXT,
    [DOM_ATTR.STATE]: STATE.INJECTED, [DOM_ATTR.ERROR]: ABSENT, [DOM_ATTR.TASK]: String(taskId) });

  const text = await answerFromService(taskId, 'text');
  // Сравнение внутри браузера: наружу — только длина и совпадение.
  const { length, same } = await browser.evaluate(`(({ value }, want) => ({ length: value.length, same: value === want }))(
    document.querySelector(${JSON.stringify(FIELD)}), ${JSON.stringify(text)})`);
  expect(same, `поле (${length} зн.) = result.text задачи ${taskId} (${text.length} зн.)`).toBe(true);

  await eventually(() => browser.submits.length, 'форма отправлена').toBeGreaterThan(0);
  const sent = browser.submits[0].getAll('code');
  expect(sent.length === 1 && sent[0] === text, 'в теле сабмита ответ сервиса').toBe(true);

  // Повторная отправка могла просто не успеть: счёт и DOM сверяем после окна тишины.
  await new Promise(resolve => { setTimeout(resolve, SILENCE_MS); });
  expect(browser.submits.length, 'число отправок формы').toBe(1);
  const settled = await browser.readAttributes();
  print('после окна тишины', settled);
  expect(settled.page, 'атрибуты страницы').toEqual({ [DOM_ATTR.ROOT]: ATTR_ON,
    [DOM_ATTR.VERSION]: await packageVersion(), [DOM_ATTR.STATUS]: PAGE_STATUS.SOLVED });
  expect(settled.widget, 'виджет остался с ответом той же задачи').toEqual(solved.widget);
  expect(settled.form[DOM_ATTR.SUBMITTED], 'форму отправило расширение').toBe(ATTR_ON);
});
