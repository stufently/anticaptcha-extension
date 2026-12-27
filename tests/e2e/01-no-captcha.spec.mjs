/* global document, DOMParser -- код внутри evaluate выполняется в браузере */
import { readFile } from 'node:fs/promises';
import { expect, QUIET_MS, test } from './helpers.mjs';

test('страница без капчи: расширение ничего не делает', async ({ open }) => {
  const { context, page, service, submits } = await open('no-captcha.html');
  await page.waitForTimeout(QUIET_MS);

  await expect(page.locator('html')).not.toHaveAttribute('data-anticaptcha-status');
  await expect(page.locator('[data-anticaptcha-widget], [data-anticaptcha-submitted]')).toHaveCount(0);
  const source = await readFile('fixtures/no-captcha.html', 'utf8');
  const untouched = await page.evaluate(html => {
    const original = new DOMParser().parseFromString(html, 'text/html').querySelector('form');
    const form = document.querySelector('form');
    return form.outerHTML === original.outerHTML && [...form.elements].every(field => !field.value);
  }, source);
  expect(untouched, 'форма не изменена').toBe(true);
  expect(submits.length, 'форма не отправлена').toBe(0);
  expect(service.calls, 'запросов к сервису нет').toEqual([]);

  // Контроль: запрос из фона расширения учёт видит, значит ноль выше — не слепота стенда.
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await worker.evaluate(async path => {
    const { api_base_url } = await (await fetch(path)).json();
    await fetch(`${api_base_url}/health`).catch(() => {});
  }, '/config/ac-extension.config.json');
  expect(service.calls.map(({ method, path }) => `${method} ${path.split('/').pop()}`))
    .toEqual(['GET health']);
});
