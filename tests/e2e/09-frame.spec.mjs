import { expectInjectedAndSubmitted, SELECTOR } from './assertions.mjs';
import { expect, LIVE, SKIP_REASON, test } from './helpers.mjs';
import { expectPagePassed } from './navigation.mjs';

test.skip(!LIVE, SKIP_REASON);

for (const [name, navigate, check] of [
  ['токен и сабмит внутри фрейма', false, expectInjectedAndSubmitted],
  ['навигация самого фрейма — page_passed', true, expectPagePassed],
]) {
  test(`виджет в same-origin iframe: ${name}`, async ({ open }) => {
    const stand = await open('frame-host.html', {}, { navigate, hold: navigate });
    const submit = await check(stand, 'turnstile', stand.page.frameLocator(SELECTOR.WIDGET_FRAME));
    expect(submit.topFrame, 'форма верхней страницы не отправлена').toBe(false);
    expect(await stand.page.locator('body[data-fixture="frame-host"]').count(), 'верхняя страница на месте').toBe(1);
  });
}
