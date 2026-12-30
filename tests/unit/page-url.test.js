import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePageUrl } from '../../src/shared/url.js';

test('strip query and hash unless explicitly enabled', () => {
  const page = 'https://example.com:8443/path';
  const href = page + '?backurl=private#fragment';
  assert.equal(normalizePageUrl(href), page);
  assert.equal(normalizePageUrl(href, true), href);
  assert.equal(normalizePageUrl(href, 'false'), page);
  for (const bad of [null, '', 'broken', 'file:///path', 'https://u:p@example.com']) {
    assert.equal(normalizePageUrl(bad, true), null);
  }
});

test('адрес с ключом API не отправляем: ни открытым, ни закодированным', () => {
  const key = 'ac_' + '0a'.repeat(16); // синтетический
  const site = 'https://example.com';
  for (const [name, href, full, expected] of [
    ['в пути', `${site}/${key}/login`, false, null],
    ['в пути заглавными', `${site}/${key.toUpperCase()}`, false, null],
    ['в пути закодирован', `${site}/%61c%5f${key.slice(3)}`, false, null],
    ['в query', `${site}/login?key=${key}`, true, null],
    ['в hash', `${site}/login#${key}`, true, null],
    ['в query закодирован', `${site}/login?key=ac%5F${key.slice(3)}`, true, null],
    ['кодировка битая, проверить нечем', `${site}/%zz`, false, null],
    ['query не уходит', `${site}/login?key=${key}`, false, `${site}/login`],
    ['строка короче ключа', `${site}/${key.slice(0, -1)}`, false, `${site}/${key.slice(0, -1)}`],
  ]) {
    assert.equal(normalizePageUrl(href, full), expected, name);
  }
});
