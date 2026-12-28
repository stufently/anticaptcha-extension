/* global document, DOMParser -- код внутри evaluate выполняется в браузере */
import { readFile } from 'node:fs/promises';
import { DOM_ATTR } from '../../src/shared/constants.js';
import { expect, QUIET_MS, test } from './helpers.mjs';
import { CALL } from './ledger.mjs';

test('страница без капчи: расширение ничего не делает', async ({ open }) => {
  const { context, page, service, submits } = await open('no-captcha.html');
  await page.waitForTimeout(QUIET_MS);

  const traces = [`html[${DOM_ATTR.STATUS}]`, `[${DOM_ATTR.WIDGET}]`, `[${DOM_ATTR.SUBMITTED}]`].join(', ');
  expect(await page.locator(traces).count(), 'отметок расширения на странице').toBe(0);
  const source = await readFile('fixtures/no-captcha.html', 'utf8');
  const untouched = await page.evaluate(html => {
    const original = new DOMParser().parseFromString(html, 'text/html').querySelector('form');
    const form = document.querySelector('form');
    return form.outerHTML === original.outerHTML && [...form.elements].every(field => !field.value);
  }, source);
  expect(untouched, 'форма не изменена').toBe(true);
  expect(submits.length, 'форма не отправлена').toBe(0);
  expect(service.calls.length, 'запросов к сервису нет').toBe(0);

  // Контроль: запрос из фона расширения учёт видит, значит ноль выше — не слепота стенда.
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await worker.evaluate(async path => {
    const { api_base_url } = await (await fetch(path)).json();
    await fetch(`${api_base_url}/health`).catch(() => {});
  }, '/config/ac-extension.config.json');
  expect(service.calls.map(({ kind }) => kind)).toEqual([CALL.HEALTH]);
});
