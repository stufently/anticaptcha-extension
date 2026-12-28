/* global document, expireFixtureToken -- код внутри evaluate выполняется в браузере */
// SPEC §7.5: «форма ушла» и «капча пройдена» — разные события. Сервер в первых двух сценариях отвечает
// настоящей страницей (navigate: true), поэтому отсутствие прохода — решение расширения, а не
// следствие ответа 204.
import { DOM_ATTR, STATE, TIMING } from '../../src/shared/constants.js';
import {
  expectInjected, expectOnlyToken, expectPresent, expectSentByExtension, expectSettled, expectSubmitted, expectTasks,
  FIELD, markCount, SELECTOR,
} from './assertions.mjs';
import { eventually, expect, LIVE, SKIP_REASON, taskIdOf, test, waitForState } from './helpers.mjs';
import { readWidget } from './safe.mjs';

test.skip(!LIVE, SKIP_REASON);

const TYPE = 'turnstile';
const SLACK_MS = 10_000;
// Опрос поля, сброс виджета и POST второй задачи, который сервис вправе один раз отбить по квоте.
const NEW_TASK_TIMEOUT_MS = TIMING.EXPIRY_POLL_MS + TIMING.BRIDGE_ACK_MS + 2 * TIMING.REQUEST_TIMEOUT_MS
  + TIMING.RETRY_429_MS + SLACK_MS;
const NEW_TASK = 'новая задача';
const WAITING = 'ждём';

const solve = async (page, calls = 1) => {
  const widget = await waitForState(page, { type: TYPE, state: 'injected' });
  return expectInjected(page, widget, { fieldName: FIELD[TYPE], calls });
};

test('страница сама шлёт форму в скрытый iframe: page_passed нет', async ({ open }) => {
  const stand = await open('submit-frame-target.html', {}, { navigate: true });
  const { page } = stand;
  const solved = await solve(page);
  const submit = await expectSubmitted(stand);
  expectOnlyToken(submit.fields.getAll(FIELD[TYPE]), solved.token, 'тело сабмита');
  // Контроль: навигация действительно была и завершилась — но не в том фрейме.
  await expectPresent(page.frameLocator(SELECTOR.SINK_FRAME).locator(SELECTOR.RESULT_PAGE), 'ответ пришёл в iframe');
  await expectSettled(stand, { solved: [solved], submits: 1, sent: false });
});

test('страница отменяет submit и шлёт fetch: injected, повтора нет', async ({ open }) => {
  const stand = await open('submit-ajax.html', {}, { navigate: true });
  const { page } = stand;
  const solved = await solve(page);
  const submit = await expectSubmitted(stand);
  expectOnlyToken(submit.fields.getAll(FIELD[TYPE]), solved.token, 'тело запроса страницы');
  await eventually(() => markCount(page, 'ajax'), 'страница получила ответов').toBe(1);
  // Перерисовка после ответа — обычный повод отправить форму ещё раз.
  await page.evaluate(() => { document.body.append(document.createElement('p')); });
  await expectSettled(stand, { solved: [solved], submits: 1, sent: true });
});

test('токен истёк после отправки: новое решение есть, второй отправки нет', async ({ open }) => {
  // Здесь 204: документ обязан остаться, иначе истекать нечему.
  const stand = await open('token-expired.html');
  const { page, service } = stand;
  const first = await solve(page);
  const submit = await expectSubmitted(stand);
  expectOnlyToken(submit.fields.getAll(FIELD[TYPE]), first.token, 'тело сабмита');
  await expectSentByExtension(page, true);
  expectTasks(stand, [first.taskId]); // вторая задача до истечения — ошибка, а не ожидаемый повтор

  // Отметку снимаем, как сняла бы перерисовка: помнить отправку обязан узел формы, а не атрибут.
  const watched = await page.evaluate(([selector, mark]) => {
    document.querySelector(selector).removeAttribute(mark);
    return expireFixtureToken();
  }, [SELECTOR.FORM, DOM_ATTR.SUBMITTED]);
  expect(watched, 'стенд видит вызовы turnstile.reset()').toBe(true);

  // Номер второй задачи называет виджет. Из учёта его брать нельзя: учёт сошёлся бы сам с собой и при
  // третьей оплаченной задаче.
  let secondId = null;
  await eventually(async () => {
    const { state, cause, taskId } = await readWidget(first.widget);
    if (state === STATE.FAILED) return `отказ: ${cause}`;
    if (taskId === null || taskId === first.taskId) return WAITING;
    secondId = taskId;
    return NEW_TASK;
  }, 'после истечения виджет получил вторую задачу', NEW_TASK_TIMEOUT_MS).toBe(NEW_TASK);
  expectTasks(stand, [first.taskId, secondId]);
  // Причина второй задачи — истечение: виджет сброшен один раз, и сброс был раньше любого её запроса.
  expect(await markCount(page, 'reset'), 'вызовов turnstile.reset()').toBe(1);
  const resetAt = await page.locator(SELECTOR.RESULT).evaluate(node => Number(node.fixtureResetAt));
  const { attempts, accepted } = service;
  const later = attempts.slice(attempts.indexOf(accepted[0]) + 1).map(({ startedAt }) => startedAt);
  expect(Math.min(...later) - resetAt, 'мс от сброса до POST второй задачи').toBeGreaterThanOrEqual(0);

  const second = await solve(page, 2);
  expect(await taskIdOf(second.widget), 'в поле ответ второй задачи').toBe(secondId);
  expect(second.token === first.token, 'токен новый').toBe(false);
  // sent: false — отметку никто не вернул, значит и попытки отправить не было. Номера сверяются ещё
  // раз после окна тишины: третья задача к этому времени была бы видна. solved первой задачи приходит
  // через NAV_WAIT_MS после отправки, а при медленном сервисе это бывает и до истечения.
  await expectSettled(stand, { solved: [second], replaced: [first.taskId], submits: 1, sent: false });
});
