// SPEC §14.2 №4: recaptcha_v2 на живом сервисе. Проверяется строго: стенд заменяет токен в ответе
// сервиса значением, привязанным к номеру задачи, поэтому страница выдумать его не могла. Демо-ключ Google сервис решает (проверено вне стенда), а колбэк
// страницы вызывает перехватчик расширения, не провайдер.
import { expectInjectedAndSubmitted } from './assertions.mjs';
import { LIVE, SKIP_REASON, test } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

test('recaptcha_v2: токен сервиса, колбэк data-callback, один сабмит', async ({ open }) => {
  await expectInjectedAndSubmitted(await open('recaptcha-v2.html'), 'recaptcha_v2');
});
