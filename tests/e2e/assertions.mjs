// Общие проверки сценариев. Токены сравниваем как булевы: значения в вывод не попадают.
//
// Состояние solved здесь не ждём нигде: оно требует завершённой навигации, а та уничтожает документ
// (SPEC §7.5). Без навигации (204, fetch, чужой фрейм) итог — injected, с навигацией проход
// подтверждает фон: page_passed в снимке очереди.
import { ATTR_ON, DOM_ATTR, STATE, TIMING, WIDGET_DEFAULT_FIELD as FIELD } from '../../src/shared/constants.js';
import {
  answerFromService, eventually, expect, QUIET_MS, taskIdOf, waitForState,
} from './helpers.mjs';
import { eventProblems, placeOf } from './journal.mjs';
import { taskProblems } from './ledger.mjs';
import { ABSENT, readWidget, UNEXPECTED } from './safe.mjs';
import { syntheticToken } from './secrets.mjs';

export { FIELD };

export const SELECTOR = {
  FORM: '#fixture-form',
  RESULT: '#fixture-result',
  RESULT_PAGE: 'body[data-submitted="1"]',
  WIDGET_FRAME: '#widget-frame',
  SINK_FRAME: '#sink',
};

// anticaptcha:solved ушедшей формы ждёт навигации NAV_WAIT_MS (SPEC §7.5) и только потом приходит.
const EVENT_TIMEOUT_MS = TIMING.NAV_WAIT_MS + 15_000;
// Сколько молчать после события: всё, что расширение откладывает «до конца ожидания навигации»,
// включая ошибочную вторую отправку, обязано успеть случиться. Допущение: действие, отложенное ещё
// дальше, окно не увидит — отсутствие события доказуемо только до конца наблюдения.
export const SILENCE_MS = TIMING.NAV_WAIT_MS + QUIET_MS;
// Сервис подтверждает, что задача решена и токен у неё есть. Дальше настоящий токен не идёт: браузер
// вместо него получил значение стенда, его и сверяем.
export async function tokenOf(taskId) {
  await answerFromService(taskId, 'token');
  return syntheticToken(taskId);
}

/** Ровно эти задачи, по одному принятому POST на каждую. taskIds сценарий берёт у виджетов. */
export function expectTasks({ service }, taskIds) {
  expect(taskProblems(service, taskIds), 'расхождения в учёте задач').toEqual([]);
}

// Провайдер добавляет своё поле с тем же именем рядом с полем фикстуры: пустые
// дубликаты допустимы, чужое значение — нет.
export function expectOnlyToken(values, token, where) {
  const filled = values.filter(Boolean);
  expect(filled.length, `${where}: есть заполненное поле`).toBeGreaterThan(0);
  expect(filled.every(value => value === token), `${where}: только токен своей задачи`).toBe(true);
}

/** Счётчик, который ведёт страница фикстуры: data-<name>-count. Не число — null. */
export async function markCount(scope, name) {
  const text = await scope.locator(SELECTOR.RESULT).evaluate((node, key) => node.getAttribute(key), `data-${name}-count`);
  if (text === null) return 0;
  return /^\d{1,6}$/.test(text) ? Number(text) : null;
}

/** Поле заполнено токеном своей задачи, колбэк страницы вызван с ним ровно один раз. */
export async function expectInjected(scope, widget, { fieldName, suffix = '', calls = 1 }) {
  const taskId = await taskIdOf(widget);
  const token = await tokenOf(taskId);
  const fields = await widget.locator(`[name="${fieldName}"]`).evaluateAll((nodes, want) => {
    const filled = nodes.filter(({ value }) => value);
    return { filled: filled.length, foreign: filled.filter(({ value }) => value !== want).length };
  }, token);
  expect(fields.filled, `${fieldName}: есть заполненное поле`).toBeGreaterThan(0);
  expect(fields.foreign, `${fieldName}: полей с чужим значением`).toBe(0);

  await eventually(() => markCount(scope, `callback${suffix}`), 'число вызовов колбэка страницы').toBe(calls);
  // Полный токен фикстура держит в свойстве узла, а не в атрибуте.
  const same = await scope.locator(SELECTOR.RESULT)
    .evaluate((node, [key, want]) => node[key] === want, [`fixtureToken${suffix}`, token]);
  expect(same, 'колбэк получил токен своей задачи целиком').toBe(true);
  return { widget, taskId, token };
}

/** Отметка на форме отвечает только на вопрос «отправляло ли её расширение» (таблица SPEC §7.5). */
export async function expectSentByExtension(scope, sent) {
  const mark = await scope.locator(SELECTOR.FORM).evaluate((form, name) => form.getAttribute(name), DOM_ATTR.SUBMITTED);
  const seen = mark === null || mark === ATTR_ON ? mark === ATTR_ON : UNEXPECTED;
  expect(seen, 'форму отправило расширение').toBe(sent);
}

/** Форма ушла, и сервер её принял. Что она не уйдёт ещё раз, доказывает только expectSettled(). */
export async function expectSubmitted({ submits }) {
  await eventually(() => submits.length, 'форма отправлена').toBeGreaterThan(0);
  await eventually(() => submits[0].accepted, 'сервер ответил страницей результата').toBe(true);
  return submits[0];
}

/**
 * Сценарий без навигации закончен. Сначала событие anticaptcha:solved (у ушедшей формы оно приходит
 * только через NAV_WAIT_MS), затем окно тишины, и лишь после него — счётчики: раньше повторная
 * отправка или вторая задача могли просто не успеть. Проверяем дважды, чтобы ошибка, видная сразу,
 * не ждала конца окна. Фон спрашиваем последним: popup делает вкладку со страницей неактивной.
 * replaced — задачи, которые в виджете сменила следующая: их solved мог успеть прийти до смены.
 */
export async function expectSettled(stand, { scope = stand.page, solved, replaced = [], submits, sent }) {
  const { journal, page } = stand;
  const verify = async () => {
    expect(stand.submits.length, 'число отправок формы').toBe(submits);
    expectTasks(stand, [...replaced, ...solved.map(({ taskId }) => taskId)]);
    await expectSentByExtension(scope, sent);
    const reported = replaced.map(taskId => ({ taskId, place: null, mayMiss: true }));
    for (const { widget, taskId } of solved) {
      const { state, cause, taskId: shown } = await readWidget(widget);
      expect({ state, cause, taskId: shown }, 'виджет остался с ответом')
        .toEqual({ state: STATE.INJECTED, cause: ABSENT, taskId });
      reported.push({ taskId, place: await placeOf(widget) });
    }
    expect(eventProblems(journal, reported), 'расхождения в событиях страницы').toEqual([]);
  };
  for (const { taskId } of solved) {
    await eventually(() => journal.some(event => event.name === 'solved' && event.taskId === taskId),
      `пришло anticaptcha:solved задачи ${taskId}`, EVENT_TIMEOUT_MS).toBe(true);
  }
  await verify();
  await page.waitForTimeout(SILENCE_MS);
  await verify();
  const background = await stand.background();
  for (const { taskId } of solved) {
    expect(await background.stateOf(taskId), `состояние задачи ${taskId} в фоне`).toBe(STATE.INJECTED);
  }
}

/** Цикл без ухода документа (ответ 204): задача → токен → колбэк → один сабмит, но не проход. */
export async function expectInjectedAndSubmitted(stand, type, scope = stand.page) {
  const widget = await waitForState(scope, { type, state: STATE.INJECTED });
  const solved = await expectInjected(scope, widget, { fieldName: FIELD[type] });
  const submit = await expectSubmitted(stand);
  expectOnlyToken(submit.fields.getAll(FIELD[type]), solved.token, 'тело сабмита');
  await expectSettled(stand, { scope, solved: [solved], submits: 1, sent: true });
  return submit;
}

/** Узел есть в документе. Пока фрейм меняет документ, чтение падает: это «ещё нет». */
export const expectPresent = (locator, message) =>
  eventually(() => locator.count().catch(() => 0), message, TIMING.NAV_WAIT_MS).toBe(1);

/** Расширение форму не тронуло: ни запроса, ни отметки, и в событии честное submitted: false. */
export const expectHeld = (stand, solved) => expectSettled(stand, { solved: [solved], submits: 0, sent: false });

/** Поле заполнено и колбэк вызван, но форма осталась на месте. */
export async function expectFilledNotSubmitted(stand) {
  const widget = await waitForState(stand.page, { type: 'turnstile', state: STATE.INJECTED });
  await expectHeld(stand, await expectInjected(stand.page, widget, { fieldName: FIELD.turnstile }));
}
