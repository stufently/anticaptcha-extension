import { expectInjectedAndSubmitted } from './assertions.mjs';
import { LIVE, SKIP_REASON, test } from './helpers.mjs';
import { expectPagePassed } from './navigation.mjs';

test.skip(!LIVE, SKIP_REASON);

test('hcaptcha: токен сервиса, колбэк из атрибута, один сабмит', async ({ open }) => {
  await expectInjectedAndSubmitted(await open('hcaptcha.html'), 'hcaptcha');
});

test('hcaptcha: колбэк-замыкание из hcaptcha.render()', async ({ open }) => {
  await expectInjectedAndSubmitted(await open('hcaptcha-render.html'), 'hcaptcha');
});

test('hcaptcha: форма увела на новую страницу — page_passed', async ({ open }) => {
  await expectPagePassed(await open('hcaptcha.html', {}, { navigate: true, hold: true }), 'hcaptcha');
});
