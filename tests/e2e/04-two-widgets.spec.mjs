import { expectInjected, expectOnlyToken, expectSettled, expectSubmitted, expectTasks } from './assertions.mjs';
import { expect, LIVE, SKIP_REASON, test, waitForState } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

test('два виджета: две задачи, у каждого поля свой токен, один сабмит', async ({ open }) => {
  const stand = await open('two-widgets.html');
  const { page } = stand;
  const solved = [];
  for (const [index, letter] of ['a', 'b'].entries()) {
    const widget = await waitForState(page, { type: 'turnstile', index, state: 'injected' });
    const fieldName = `cf-turnstile-response-${letter}`;
    solved.push({ fieldName, ...await expectInjected(page, widget, { fieldName, suffix: `-${letter}` }) });
  }
  const taskIds = solved.map(({ taskId }) => taskId);
  expect(new Set(taskIds).size, 'номера задач различаются').toBe(2);
  expectTasks(stand, taskIds);

  // Сабмит до решения второго виджета отправил бы форму с пустым полем.
  const submit = await expectSubmitted(stand);
  for (const { fieldName, token } of solved) {
    expectOnlyToken(submit.fields.getAll(fieldName), token, `тело сабмита, ${fieldName}`);
  }
  await expectSettled(stand, { solved, submits: 1, sent: true });
});
