import test from 'node:test';
import assert from 'node:assert/strict';
import { localImageHost } from '../../src/shared/url.js';

// Хост берём из URL, как фон: фильтр видит адрес уже нормализованным.
test('localImageHost: устаревший IPv4-compatible IPv6 — тоже локальный адрес', () => {
  for (const [host, local] of [
    ['[::7f00:1]', true], // ::127.0.0.1
    ['[::127.0.0.1]', true],
    ['[::a]', true],
    ['[::]', true],
    ['[::1]', true],
    ['[::ffff:7f00:1]', true],
    ['[::ffff:8000:1]', false], // ::ffff:128.0.0.1, публичный
    ['[2001:db8::1]', false],
    ['example.com', false],
  ]) {
    assert.equal(localImageHost(new URL(`http://${host}/`).hostname), local, host);
  }
});
