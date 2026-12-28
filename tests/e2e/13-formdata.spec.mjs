// Состав отправленной формы в настоящем браузере: jsdom о нём судить не может. Расширение решает,
// участвует ли поле в отправке, по :disabled; страница сверяет это с FormData, стенд — с телом POST.
import {
  expectInjected, expectOnlyToken, expectSentByExtension, expectSettled, expectSubmitted, FIELD, SELECTOR,
} from './assertions.mjs';
import { formProblems, readFormFacts } from './form-facts.mjs';
import {
  answerFromService, expect, LIVE, QUIET_MS, SKIP_REASON, taskIdOf, test, waitForState,
} from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

const TYPE = 'turnstile';
const CODE = 'code';
const BUTTON = `${SELECTOR.FORM} button[type="submit"]`;

/** Расширение форму не отправило, хотя время на это было. Дальше кнопку нажимает человек. */
async function pressButton({ page, submits }) {
  await page.waitForTimeout(QUIET_MS);
  expect(submits.length, 'до клика форма не отправлена').toBe(0);
  await expectSentByExtension(page, false);
  await page.locator(BUTTON).click();
}

for (const [name, overrides, byExtension] of [
  ['отправило расширение', {}, true],
  ['auto_submit=false, кнопку нажал человек', { auto_submit: false }, false],
]) {
  test(`состав формы: ${name}`, async ({ open }) => {
    const stand = await open('formdata.html', overrides);
    const { page } = stand;
    const widget = await waitForState(page, { type: TYPE, state: 'injected' });
    const solved = await expectInjected(page, widget, { fieldName: FIELD[TYPE] });
    if (!byExtension) await pressButton(stand);
    const { fields } = await expectSubmitted(stand);
    expectOnlyToken(fields.getAll(FIELD[TYPE]), solved.token, 'тело сабмита');
    const facts = await readFormFacts(page.locator(SELECTOR.RESULT));
    expect(formProblems(facts, [...fields.keys()]), 'расхождения в составе формы').toEqual([]);
    await expectSettled(stand, { solved: [solved], submits: 1, sent: byExtension });
  });
}

test('поле отдано другой форме: заполнено, но с формой картинки ответ не уходит', async ({ open }) => {
  const stand = await open('image-text-other-form.html');
  const { page } = stand;
  const widget = await waitForState(page, { type: 'image_text', state: 'injected' });
  const taskId = await taskIdOf(widget);
  const text = await answerFromService(taskId, 'text');
  const filled = await page.locator(`input[name="${CODE}"]`).evaluate((field, want) => field.value === want, text);
  expect(filled, 'в поле ответ своей задачи').toBe(true);
  await pressButton(stand);
  const { fields } = await expectSubmitted(stand);
  expect(fields.has('probe_hidden'), 'ушла форма картинки').toBe(true);
  expect(fields.has(CODE), 'поле другой формы в теле').toBe(false);
  await expectSettled(stand, { solved: [{ widget, taskId }], submits: 1, sent: false });
});
