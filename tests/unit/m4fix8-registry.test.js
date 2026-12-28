import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { widgetUid } from '../../src/content/detectors.js';
import { createRegistry } from '../../src/page/registry.js';

const KEY = '1x00000000000000000000AA';
const OTHER = 'unknown';
// Короткий токен из одних букв и цифр: проверку «похоже на идентификатор» он бы прошёл.
const TOKEN = 'TK0123456789abcdef';

const THROWN = [
  ['обычная ошибка', new TypeError(TOKEN), 'TypeError'],
  ['токен в name', { name: TOKEN }, OTHER],
  ['URL в name', { name: `https://page.example/?t=${TOKEN}` }, OTHER],
  ['name — объект', { name: { toString: () => TOKEN } }, OTHER],
  ['name бросает при чтении', { get name() { throw new Error(TOKEN); } }, OTHER],
  ['строка', TOKEN, OTHER],
  ['число', 42, OTHER],
  ['null', null, OTHER],
];

function open(t, body, prepare) {
  const { window: win } = new JSDOM(`<body>${body}</body>`, { url: 'https://page.example/' });
  t.after(() => win.close());
  prepare(win);
  const logs = [];
  const registry = createRegistry({ win, doc: win.document, log: (...args) => logs.push(args) });
  registry.install();
  return { win, registry, logs };
}

test('reset провайдера бросил: в лог идёт только имя из списка', t => {
  for (const [name, thrown, expected] of THROWN) {
    const { win, registry, logs } = open(t, `<div class="cf-turnstile" data-sitekey="${KEY}"></div>`, view => {
      view.turnstile = { render: () => 'w0', reset() { throw thrown; } };
    });
    const uid = widgetUid('turnstile', KEY, win.document.querySelector('div'));
    assert.equal(registry.reset(uid).error, 'reset_threw', name);
    assert.deepEqual(logs, [['reset_threw', { name: expected }]], name);
  }
});

test('страница бросила внутри перехвата: установка продолжается, в логе только имя из списка', t => {
  for (const [name, thrown, expected] of THROWN) {
    const { logs } = open(t, '', view => {
      Object.defineProperty(view, 'turnstile', { configurable: true, get() { throw thrown; } });
    });
    assert.ok(logs.length > 0, name);
    for (const entry of logs) assert.deepEqual(entry, ['hook_failed', { name: expected }], name);
  }
});

test('колбэк бросил: в логе только код', t => {
  for (const [name, thrown] of THROWN) {
    const { win, registry, logs } = open(t, `<div class="cf-turnstile" data-sitekey="${KEY}" data-callback="done"></div>`,
      view => { view.done = () => { throw thrown; }; });
    registry.inject(widgetUid('turnstile', KEY, win.document.querySelector('div')), TOKEN);
    assert.deepEqual(logs, [['callback_threw']], name);
  }
});
