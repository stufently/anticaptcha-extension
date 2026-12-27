// Общие проверки сценариев. Токены сравниваем как булевы: значения в вывод не попадают.
import { expect, expectTokenFromService, QUIET_MS, taskIdOf, waitForState } from './helpers.mjs';
import { markToken } from './watch.mjs';

export const FIELD = {
  turnstile: 'cf-turnstile-response',
  hcaptcha: 'h-captcha-response',
};

// Провайдер добавляет своё поле с тем же именем рядом с полем фикстуры: пустые
// дубликаты допустимы, чужое значение — нет.
export function expectOnlyToken(values, token, where) {
  const filled = values.filter(Boolean);
  expect(filled.length, `${where}: есть заполненное поле`).toBeGreaterThan(0);
  expect(filled.every(value => value === token), `${where}: только токен своей задачи`).toBe(true);
}

/** Поле заполнено токеном своей задачи, колбэк страницы вызван с ним ровно один раз. */
export async function expectInjected(scope, widget, { fieldName, suffix = '' }) {
  const taskId = await taskIdOf(widget);
  const token = markToken(taskId, await expectTokenFromService(taskId));
  const values = await widget.locator(`[name="${fieldName}"]`)
    .evaluateAll(fields => fields.map(field => field.value));
  expectOnlyToken(values, token, `поле ${fieldName}`);

  const result = scope.locator('#fixture-result');
  await expect(result, 'колбэк страницы вызван').toHaveAttribute(`data-callback${suffix}`, '1');
  await expect(result, 'колбэк вызван один раз').toHaveAttribute(`data-callback${suffix}-count`, '1');
  const seen = await result.getAttribute(`data-token${suffix}`);
  expect(seen === `${token.slice(0, 8)}…`, 'колбэк получил токен своей задачи').toBe(true);
  return { taskId, token };
}

/** Форма ушла ровно один раз, и сервер её принял. */
export async function expectSubmittedOnce({ page, submits }) {
  await expect.poll(() => submits.length, { message: 'форма отправлена' }).toBeGreaterThan(0);
  await page.waitForTimeout(QUIET_MS);
  expect(submits.length, 'число отправок').toBe(1);
  expect(submits[0].accepted, 'сервер ответил data-submitted="1"').toBe(true);
  return submits[0];
}

/** Полный цикл одного виджета: задача → токен → колбэк → сабмит. */
export async function expectSolvedAndSubmitted(stand, type, scope = stand.page) {
  const widget = await waitForState(scope, { type, state: 'solved' });
  const { taskId, token } = await expectInjected(scope, widget, { fieldName: FIELD[type] });
  const submit = await expectSubmittedOnce(stand);
  expectOnlyToken(submit.fields.getAll(FIELD[type]), token, 'тело сабмита');
  expect(stand.service.taskIds, 'ровно одна задача').toEqual([taskId]);
  return submit;
}

/** Поле заполнено и колбэк вызван, но форма осталась на месте. */
export async function expectFilledNotSubmitted({ page, service, submits }) {
  const widget = await waitForState(page, { type: 'turnstile', state: ['injected', 'solved'] });
  const { taskId } = await expectInjected(page, widget, { fieldName: FIELD.turnstile });
  await page.waitForTimeout(QUIET_MS);
  expect(submits.length, 'форма не отправлена').toBe(0);
  expect(service.taskIds, 'ровно одна задача').toEqual([taskId]);
}
