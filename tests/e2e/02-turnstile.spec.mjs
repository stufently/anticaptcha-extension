import { expectInjectedAndSubmitted } from './assertions.mjs';
import { LIVE, SKIP_REASON, test } from './helpers.mjs';
import { expectPagePassed } from './navigation.mjs';

test.skip(!LIVE, SKIP_REASON);

test('turnstile: токен сервиса, колбэк из атрибута, один сабмит', async ({ open }) => {
  await expectInjectedAndSubmitted(await open('turnstile.html'), 'turnstile');
});

test('turnstile: колбэк-замыкание из turnstile.render()', async ({ open }) => {
  await expectInjectedAndSubmitted(await open('turnstile-render.html'), 'turnstile');
});

test('turnstile: форма увела на новую страницу — page_passed', async ({ open }) => {
  await expectPagePassed(await open('turnstile.html', {}, { navigate: true, hold: true }), 'turnstile');
});
