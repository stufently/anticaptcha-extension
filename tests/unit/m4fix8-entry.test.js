import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { detectWidgets } from '../../src/content/detectors.js';
import { createEntry, returned, writeToken } from '../../src/content/entry.js';

const KEY = '1x00000000000000000000AA';
const TOKEN = 'fixture-token-0123456789';
const FIELD = '<textarea name="g-recaptcha-response"></textarea>';

test('возврат капчи виден и по полю вне контейнера', () => {
  for (const [name, change, expected] of [
    ['значение прежнее', () => {}, false],
    ['поле очищено', field => { field.value = ''; }, true],
    ['в поле другое значение', field => { field.value = 'other'; }, true],
    ['провайдер заменил поле пустым узлом', field => { field.outerHTML = FIELD; }, true],
    ['поле убрали, нового нет', field => field.remove(), false],
  ]) {
    const { document } = new JSDOM(
      `<form><div class="g-recaptcha" data-sitekey="${KEY}"></div>${FIELD}</form>`).window;
    const entry = createEntry(detectWidgets(document)[0]);
    entry.token = TOKEN;
    writeToken(entry);
    const field = document.querySelector('textarea');
    assert.equal(field.value, TOKEN, 'токен записан в поле вне контейнера');
    change(field);
    assert.equal(returned(entry), expected, name);
  }
});

// Токен ушёл только колбэку: пустое поле, появившееся позже, истечением не считается.
test('поле вне контейнера, куда мы не писали, возвратом не считается', () => {
  const { document } = new JSDOM(`<form><div class="g-recaptcha" data-sitekey="${KEY}"></div></form>`).window;
  const entry = createEntry(detectWidgets(document)[0]);
  entry.token = TOKEN;
  writeToken(entry);
  document.querySelector('form').insertAdjacentHTML('beforeend', FIELD);
  assert.equal(returned(entry), false);
});
