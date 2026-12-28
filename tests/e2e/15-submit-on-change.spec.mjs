// Страница отправляет форму сама, прямо из обработчика change, и тут же чистит её. Ответ уехал с
// формой, поэтому пустое поле — не отказ: после failed фон не узнал бы вернувшуюся капчу и платил бы
// за каждую загрузку. Проверку пустого поля проходит только текстовая капча (content.js, fillText):
// токен виджета в поле возвращает мост, и для Turnstile сценарий доказывает лишь одну отправку.
import {
  expectInjected, expectOnlyToken, expectSettled, expectSubmitted, FIELD, markCount,
} from './assertions.mjs';
import { answerFromService, eventually, expect, LIVE, SKIP_REASON, taskIdOf, test, waitForState } from './helpers.mjs';
import { expectPagePassed, expectPassKept, injectedTaskOf, walkNavigation } from './navigation.mjs';

test.skip(!LIVE, SKIP_REASON);

const IMAGE = 'image_text';
const CODE = 'code';

/** Ответ сервиса в теле — один, целиком и от этой задачи. */
async function expectTextSent({ fields }, taskId) {
  const text = await answerFromService(taskId, 'text');
  const sent = fields.getAll(CODE);
  expect(sent.length === 1 && sent[0] === text, 'в теле сабмита ответ сервиса').toBe(true);
}

test('turnstile: requestSubmit() из change и очистка поля — page_passed, отправка одна', async ({ open }) => {
  await expectPagePassed(await open('submit-on-change.html', {}, { navigate: true, hold: true }), 'turnstile');
});

test('image_text: requestSubmit() из change и очистка поля — не отказ, а page_passed', async ({ open }) => {
  const stand = await open('image-text-submit-on-change.html', {}, { navigate: true, hold: true });
  const { page } = stand;
  // Форма уже ушла, а ответ держит стенд: снаружи DOM такого документа не читается. Исход берём из
  // события страницы и атрибутов, снятых в тот же момент. failed здесь — тот самый ложный отказ.
  const taskId = await injectedTaskOf(stand, IMAGE);
  const submit = await expectSubmitted(stand);
  const background = await stand.background();
  await walkNavigation(stand, background, { taskId, type: IMAGE, scope: page });
  await expectTextSent(submit, taskId); // после навигации: её срок ограничен, а сервис отвечает не сразу
  await expectPassKept(stand, background, taskId);
});

// Сервер отвечает настоящей страницей (navigate: true): прохода нет по решению расширения, а не из-за
// ответа 204. Состояние — injected и submitted: false, как в SPEC §7.5: данные забрала страница.
test('turnstile: submit отменён, форма сброшена — прохода нет, отправка одна', async ({ open }) => {
  const stand = await open('submit-on-change-ajax.html', {}, { navigate: true });
  const { page } = stand;
  const widget = await waitForState(page, { type: 'turnstile', state: 'injected' });
  const solved = await expectInjected(page, widget, { fieldName: FIELD.turnstile });
  const submit = await expectSubmitted(stand);
  expectOnlyToken(submit.fields.getAll(FIELD.turnstile), solved.token, 'тело запроса страницы');
  await eventually(() => markCount(page, 'ajax'), 'страница получила ответов').toBe(1);
  await expectSettled(stand, { solved: [solved], submits: 1, sent: false });
});

test('image_text: submit отменён, поле сброшено — прохода нет, но и отказа тоже', async ({ open }) => {
  const stand = await open('image-text-submit-on-change-ajax.html', {}, { navigate: true });
  const { page } = stand;
  const widget = await waitForState(page, { type: IMAGE, state: 'injected' });
  const taskId = await taskIdOf(widget);
  await expectTextSent(await expectSubmitted(stand), taskId);
  await eventually(() => markCount(page, 'ajax'), 'страница получила ответов').toBe(1);
  const empty = await page.locator(`input[name="${CODE}"]`).evaluate(field => field.value === '');
  expect(empty, 'reset() очистил поле').toBe(true);
  await expectSettled(stand, { solved: [{ widget, taskId }], submits: 1, sent: false });
});
