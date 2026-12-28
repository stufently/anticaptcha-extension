// События о записи в поле глазами скрипта страницы. Content живёт в изолированном мире, мост — в MAIN:
// если мост не видит событий content, он пошлёт свои, и обработчик страницы сработает дважды
// (CONTRACT §2.6). Ожидание — по FIELD_EVENTS и registry.js: на одно поле один input и один change.
//
// Одного Turnstile мало. Не доходи события content до MAIN-мира вовсе, страница увидела бы только
// события моста, то есть ту же единицу. Поэтому первый сценарий — текстовая капча: мост в ней не
// участвует. Стенд запускает Chromium; о Firefox эти сценарии ничего не говорят.
import { FIELD_EVENTS } from '../../src/shared/constants.js';
import { expectHeld, expectInjected, FIELD, markCount } from './assertions.mjs';
import { expect, LIVE, SKIP_REASON, taskIdOf, test, waitForState } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

const HOLD_FORM = { auto_submit: false };

async function expectOneEventEach(page) {
  for (const type of FIELD_EVENTS) expect(await markCount(page, type), `событий ${type} на поле`).toBe(1);
}

test('события content видны скрипту страницы, по одному на поле', async ({ open }) => {
  const stand = await open('image-text-events.html', HOLD_FORM);
  const widget = await waitForState(stand.page, { type: 'image_text', state: 'injected' });
  await expectHeld(stand, { widget, taskId: await taskIdOf(widget) });
  await expectOneEventEach(stand.page);
});

test('мост событий content не повторяет', async ({ open }) => {
  const stand = await open('field-events.html', HOLD_FORM);
  const widget = await waitForState(stand.page, { type: 'turnstile', state: 'injected' });
  await expectHeld(stand, await expectInjected(stand.page, widget, { fieldName: FIELD.turnstile }));
  await expectOneEventEach(stand.page);
});
