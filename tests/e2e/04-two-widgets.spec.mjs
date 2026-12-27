import { expectInjected, expectOnlyToken, expectSubmittedOnce } from './assertions.mjs';
import { expect, LIVE, SKIP_REASON, test, waitForState } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

test('два виджета: две задачи, у каждого поля свой токен, один сабмит', async ({ open }) => {
  const stand = await open('two-widgets.html');
  const { page, service } = stand;
  const solved = [];
  for (const [index, letter] of ['a', 'b'].entries()) {
    const widget = await waitForState(page, { type: 'turnstile', index, state: 'solved' });
    const fieldName = `cf-turnstile-response-${letter}`;
    solved.push({ fieldName, ...await expectInjected(page, widget, { fieldName, suffix: `-${letter}` }) });
  }
  const ids = solved.map(({ taskId }) => taskId);
  expect(new Set(ids).size, 'номера задач различаются').toBe(2);
  expect([...service.taskIds].sort(), 'ровно две задачи').toEqual([...ids].sort());

  // Сабмит до решения второго виджета отправил бы форму с пустым полем.
  const submit = await expectSubmittedOnce(stand);
  for (const { fieldName, token } of solved) {
    expectOnlyToken(submit.fields.getAll(fieldName), token, `тело сабмита, ${fieldName}`);
  }
});
