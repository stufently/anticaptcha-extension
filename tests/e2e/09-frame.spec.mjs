import { expectSolvedAndSubmitted } from './assertions.mjs';
import { expect, LIVE, SKIP_REASON, test } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

test('виджет в same-origin iframe: токен и сабмит внутри фрейма', async ({ open }) => {
  const stand = await open('frame-host.html');
  const frame = stand.page.frameLocator('#widget-frame');
  const submit = await expectSolvedAndSubmitted(stand, 'turnstile', frame);
  expect(submit.topFrame, 'форма верхней страницы не отправлена').toBe(false);
  await expect(stand.page.locator('body')).toHaveAttribute('data-fixture', 'frame-host');
});
