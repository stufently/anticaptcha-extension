import { expectSolvedAndSubmitted } from './assertions.mjs';
import { LIVE, SKIP_REASON, test } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

test('turnstile: токен сервиса, колбэк из атрибута, один сабмит', async ({ open }) => {
  await expectSolvedAndSubmitted(await open('turnstile.html'), 'turnstile');
});

test('turnstile: колбэк-замыкание из turnstile.render()', async ({ open }) => {
  await expectSolvedAndSubmitted(await open('turnstile-render.html'), 'turnstile');
});
