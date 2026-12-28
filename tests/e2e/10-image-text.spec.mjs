import { HTTP_STATUS, STATE } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import {
  expectHeld, expectSentByExtension, expectSettled, expectSubmitted, expectTasks, SILENCE_MS,
} from './assertions.mjs';
import {
  answerFromService, expect, fetchTask, LIVE, QUIET_MS, SKIP_REASON, taskIdOf, test, waitForState,
} from './helpers.mjs';
import { describeCall } from './ledger.mjs';
import { PICTURE, rasterProblems } from './raster.mjs';
import { readWidget } from './safe.mjs';
import { contradictsRefusal } from './service.mjs';

test.skip(!LIVE, SKIP_REASON);

const TYPE = 'image_text';
// Лимиты сервиса из docs/API.md, а не LIMITS расширения: ошибка в константе должна быть видна.
const BODY_LIMIT = 5 * 1024 * 1024;
const SIDE_LIMIT = 4096;
const PIXEL_LIMIT = 4_000_000;
const ORIGINAL = { width: 200, height: 70 }; // файл картинки
const SHOWN = { width: 300, height: 105 }; // SVG на странице, то есть на снимке вкладки
const SHRUNK = { width: 2000, height: 2000 }; // PNG 5000×5000, ужатый до PIXEL_LIMIT
const ROUNDING_PX = 2; // только для снимка: кроп округляет дробные координаты наружу
// На всех рисунках четыре знака. Регистр не проверяем: на блочных буквах сервис его путает.
const ANSWER = /^[A-Z0-9]{4}$/i;
const SELECTOR = { CODE: 'input[name="code"]', IMAGE: 'img[alt="captcha"]' };
const COUNT_CAPTURES = { captures: true };
const MAX_CAPTURES = 3; // снимков на одну картинку, SPEC §9

const describe = call => (call
  ? `POST задачи: ${describeCall(call)}, тело ${call.bodyBytes} Б, растр ${call.image?.width}×${call.image?.height}`
  : 'POST задачи не было');

/** Принят ровно один POST (отбитые до него судит expectTasks), картинка в лимитах и нужного размера. */
function expectSentOnce(service, size, tolerance = 0) {
  const [call, ...extra] = service.accepted;
  const seen = describe(call ?? service.attempts.at(-1));
  expect(call !== undefined && extra.length === 0, `${seen}; принят ровно один POST, лишних: ${extra.length}`).toBe(true);
  expect(call.status, seen).toBe(HTTP_STATUS.OK);
  expect(call.bodyBytes, `${seen}; лимит тела`).toBeLessThanOrEqual(BODY_LIMIT);
  expect(call.image, `${seen}; в теле JPEG`).not.toBeNull();
  const { width, height } = call.image;
  expect(Math.max(width, height), `${seen}; лимит стороны`).toBeLessThanOrEqual(SIDE_LIMIT);
  expect(width * height, `${seen}; лимит пикселей`).toBeLessThanOrEqual(PIXEL_LIMIT);
  for (const side of ['width', 'height']) {
    expect(Math.abs(call.image[side] - size[side]), `${seen}; ждали ${size.width}×${size.height}`)
      .toBeLessThanOrEqual(tolerance);
  }
}

/** Сравнение внутри браузера: наружу — только длина и совпадение. */
const compareCode = (page, text) => page.locator(SELECTOR.CODE)
  .evaluate((field, want) => ({ length: field.value.length, same: field.value === want }), text);

/** В поле ровно то, что сервис ответил на эту задачу. */
async function expectServiceText(page, taskId) {
  const text = await answerFromService(taskId, 'text');
  const { length, same } = await compareCode(page, text);
  expect(same, `поле (${length} зн.) = result.text задачи ${taskId} (${text.length} зн.)`).toBe(true);
  return text;
}

async function expectTextSubmitted(stand, solved, text) {
  const submit = await expectSubmitted(stand);
  const sent = submit.fields.getAll('code');
  expect(sent.length === 1 && sent[0] === text, 'в теле сабмита ответ сервиса').toBe(true);
  await expectSettled(stand, { solved: [solved], submits: 1, sent: true });
}

/**
 * Откуда взялись байты. Три наблюдения: что скачал фон именно с адреса этой картинки, получал ли он
 * снимки вкладки и что нарисовано на ушедшем JPEG (raster.mjs). Последнее и связывает снимок с
 * отправкой: оттенок бумаги есть только на странице. Чего так не узнать: какой из нескольких снимков
 * ушёл. Вызывать последней: всё читается через popup.
 */
async function expectPath({ page, images, background, service }, { downloads, captured, picture }) {
  const pathname = await page.locator(SELECTOR.IMAGE).evaluate(({ src }) => {
    const { protocol, pathname: path } = new URL(src);
    return protocol === 'http:' ? path : null;
  });
  const seen = images(pathname);
  expect(seen.background, 'HTTP-коды картинки, запрошенной фоном').toEqual(downloads);
  // Контроль для 404: саму картинку страница получила, значит код относится ко второму запросу.
  expect(seen.page, 'HTTP-коды картинки, запрошенной страницей').toEqual(pathname ? [HTTP_STATUS.OK] : []);
  expect(seen.others, 'запросов других картинок').toBe(0);
  const popup = await background();
  const { attempts, taken } = await popup.captures();
  if (captured) expect(taken, `получено снимков вкладки, попыток: ${attempts}`).toBeGreaterThan(0);
  else expect(attempts, 'фон вкладку не снимал').toBe(0);
  const colors = await popup.sample(service.rasterOf(service.accepted[0]), picture.cells);
  expect(rasterProblems(colors, picture), 'расхождения отправленной картинки с фикстурой').toEqual([]);
}

const RASTER = { downloads: [], captured: false, picture: PICTURE.DATA_URI };
const DOWNLOAD = { downloads: [200], captured: false, picture: PICTURE.FILE };

for (const [fixture, name, size, path] of [
  ['image-text.html', 'SVG из data-URI (другой текст) — растр рисует страница', ORIGINAL, RASTER],
  ['image-text-png.html', 'PNG по http — байты скачал фон', ORIGINAL, DOWNLOAD],
  ['image-text-svg.html', 'SVG по http — ушёл снимок вкладки', SHOWN,
    { downloads: [200], captured: true, picture: PICTURE.SHOT_SVG }],
  ['image-text-once.html', 'второй запрос картинки даёт 404 — ушёл снимок вкладки', ORIGINAL,
    { downloads: [404], captured: true, picture: PICTURE.SHOT_ONCE }],
]) {
  test(`image_text: ${name}; ответ сервиса в поле, один сабмит`, async ({ open }) => {
    const stand = await open(fixture, {}, COUNT_CAPTURES);
    const { page, service } = stand;
    const widget = await waitForState(page, { type: TYPE, state: 'injected' });
    const taskId = await taskIdOf(widget);
    expectSentOnce(service, size, path.captured ? ROUNDING_PX : 0);
    expectTasks(stand, [taskId]);
    const text = await expectServiceText(page, taskId);
    expect(ANSWER.test(text), `ответ похож на текст с картинки (${text.length} зн.)`).toBe(true);
    await expectTextSubmitted(stand, { widget, taskId }, text);
    await expectPath(stand, path);
  });
}

// Прочтёт ли сервис именно эту картинку, от расширения не зависит. Зависит другое: в задачу ушёл
// растр в лимитах, а исход назван верно.
test('image_text: PNG 5000×5000 — ушёл уменьшенным, исход назван верно', async ({ open }) => {
  const stand = await open('image-text-huge.html', {}, COUNT_CAPTURES);
  const { page, service, submits } = stand;
  const widget = await waitForState(page, { type: TYPE, state: ['injected', 'failed'] });
  const { state, cause } = await readWidget(widget);
  const seen = `${describe(service.accepted[0] ?? service.attempts.at(-1))}; причина: ${cause}`;
  expectSentOnce(service, SHRUNK);
  expect(service.created.length, `${seen}; ровно одна задача`).toBe(1);
  const [taskId] = service.created;

  if (state === STATE.INJECTED) {
    expect(await taskIdOf(widget), 'виджет ссылается на созданную задачу').toBe(taskId);
    await expectTextSubmitted(stand, { widget, taskId }, await expectServiceText(page, taskId));
  } else {
    expect(cause, seen).toBe(REASON.TASK_FAILED);
    // Отказ правдив: у сервиса действительно нет ответа на эту задачу.
    expect(contradictsRefusal(await fetchTask(taskId)), `${seen}; ответ сервиса против отказа`).toBeNull();
    await page.waitForTimeout(SILENCE_MS);
    expect((await compareCode(page, '')).length, 'знаков в поле').toBe(0);
    expect(submits.length, 'форма не отправлена').toBe(0);
    await expectSentByExtension(page, false);
    expectTasks(stand, [taskId]);
    expect(await (await stand.background()).stateOf(taskId), 'состояние задачи в фоне').toBe(STATE.FAILED);
  }
  await expectPath(stand, { ...DOWNLOAD, picture: PICTURE.HUGE });
});

test('image_text: не скачать и не снять — отказ с подсказкой, запроса к сервису нет', async ({ open }) => {
  const { page, service, submits, images, background } = await open('image-text-once-below.html', {}, COUNT_CAPTURES);
  const widget = await waitForState(page, { type: TYPE, state: 'failed' });
  await page.waitForTimeout(QUIET_MS);
  const { state, cause } = await readWidget(widget);
  expect({ state, cause }).toEqual({ state: STATE.FAILED, cause: REASON.IMAGE_HIDDEN });
  const pathname = await page.locator(SELECTOR.IMAGE).evaluate(({ src }) => new URL(src).pathname);
  expect(images(pathname).background, 'фон пробовал скачать и получил 404').toEqual([404]);
  expect(service.calls.length, 'запросов к сервису нет').toBe(0);
  expect((await compareCode(page, '')).length, 'знаков в поле').toBe(0);
  expect(submits.length, 'форма не отправлена').toBe(0);
  // Ноля здесь не требуем: что картинка за краем окна, расширение узнаёт, вырезая её из готового
  // снимка (cropArea после shoot). Запрещено другое — отправить такой снимок или снимать без конца.
  const { attempts } = await (await background()).captures();
  expect(attempts, 'снимков вкладки до отказа').toBeLessThanOrEqual(MAX_CAPTURES);
});

for (const [name, fixture, overrides] of [
  ['auto_submit=false', 'image-text-png.html', { auto_submit: false }],
  ['картинка вне формы', 'image-text-outside.html', {}],
  ['поле карты привязано атрибутом form', 'image-text-payment.html', {}],
]) {
  test(`image_text: ${name} — поле заполнено, форма на месте`, async ({ open }) => {
    const stand = await open(fixture, overrides);
    const widget = await waitForState(stand.page, { type: TYPE, state: 'injected' });
    const taskId = await taskIdOf(widget);
    await expectServiceText(stand.page, taskId);
    await expectHeld(stand, { widget, taskId });
  });
}
