import { expectSolvedAndSubmitted } from './assertions.mjs';
import { LIVE, SKIP_REASON, test } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

test('hcaptcha: токен сервиса, колбэк из атрибута, один сабмит', async ({ open }) => {
  await expectSolvedAndSubmitted(await open('hcaptcha.html'), 'hcaptcha');
});

test('hcaptcha: колбэк-замыкание из hcaptcha.render()', async ({ open }) => {
  await expectSolvedAndSubmitted(await open('hcaptcha-render.html'), 'hcaptcha');
});
