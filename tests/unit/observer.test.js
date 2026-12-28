import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { startScan } from '../../src/content/observer.js';

const DEBOUNCE_MS = 20;
const settle = () => sleep(DEBOUNCE_MS * 5);
const widget = (key) => `<div class="cf-turnstile" data-sitekey="${key}"></div>`;

function scan(t, body) {
  const doc = new JSDOM(`<body>${body}</body>`).window.document;
  const calls = [];
  const scanner = startScan(doc, (profiles) => calls.push(profiles.map((p) => p.siteKey)), { debounceMs: DEBOUNCE_MS });
  t.after(() => scanner.stop());
  return { doc, calls, scanner };
}

test('the first scan is synchronous and silent on an empty page', (t) => {
  assert.deepEqual(scan(t, widget('one')).calls, [['one']]);
  assert.deepEqual(scan(t, '<p></p>').calls, []);
});

test('mutations that keep the same widgets are silent', async (t) => {
  const { doc, calls, scanner } = scan(t, widget('one'));
  doc.body.append(doc.createElement('p'));
  await settle();
  doc.body.innerHTML = widget('one');
  await settle();
  scanner.rescan();
  assert.deepEqual(calls, [['one']]);
  assert.equal(scanner.profiles[0].container, doc.querySelector('.cf-turnstile'));
});

test('a burst that adds a widget is reported exactly once, after the debounce', async (t) => {
  const { doc, calls } = scan(t, widget('one'));
  doc.body.insertAdjacentHTML('beforeend', widget('two'));
  await Promise.resolve();
  doc.body.append(doc.createElement('p'));
  await Promise.resolve();
  assert.equal(calls.length, 1);
  await settle();
  assert.deepEqual(calls, [['one'], ['one', 'two']]);
});

test('site key and src attribute changes are observed', async (t) => {
  const { doc, calls } = scan(t, `${widget('one')}<div><iframe></iframe></div>`);
  doc.querySelector('.cf-turnstile').setAttribute('data-sitekey', 'two');
  await settle();
  doc.querySelector('iframe').setAttribute('src', 'https://hcaptcha.com/1/frame?sitekey=three');
  await settle();
  assert.deepEqual(calls, [['one'], ['two'], ['two', 'three']]);
});

test('removing the last widget is reported as an empty set', async (t) => {
  const { doc, calls } = scan(t, widget('one'));
  doc.body.replaceChildren();
  await settle();
  assert.deepEqual(calls, [['one'], []]);
});

test('continuous mutations do not starve the scan', async (t) => {
  const { doc, calls } = scan(t, '');
  doc.body.insertAdjacentHTML('beforeend', widget('one'));
  const ticker = setInterval(() => doc.body.append(doc.createElement('p')), DEBOUNCE_MS / 4);
  t.after(() => clearInterval(ticker));
  await settle();
  assert.deepEqual(calls, [['one']]);
});

test('rescan is immediate and cancels the pending scan', async (t) => {
  const { doc, calls, scanner } = scan(t, '');
  doc.body.innerHTML = widget('one');
  await Promise.resolve();
  assert.deepEqual(scanner.rescan().map((p) => p.siteKey), ['one']);
  await settle();
  assert.deepEqual(calls, [['one']]);
});

test('stop cancels a pending scan and ignores later mutations', async (t) => {
  const { doc, calls, scanner } = scan(t, '');
  doc.body.innerHTML = widget('one');
  await Promise.resolve();
  scanner.stop();
  await settle();
  doc.body.insertAdjacentHTML('beforeend', widget('two'));
  await settle();
  scanner.rescan();
  assert.deepEqual(calls, []);
});

test('a re-render with the same widgets hands over the new elements', async (t) => {
  const doc = new JSDOM(`<body>${widget('one')}</body>`).window.document;
  const refreshed = [];
  let detected = 0;
  const scanner = startScan(doc, () => { detected += 1; }, {
    debounceMs: DEBOUNCE_MS, onRefreshed: (profiles) => refreshed.push(profiles.map((p) => p.container)),
  });
  t.after(() => scanner.stop());
  assert.deepEqual(refreshed, []);
  doc.body.innerHTML = widget('one');
  await settle();
  assert.deepEqual([detected, refreshed.length], [1, 1]);
  assert.equal(refreshed[0][0], doc.querySelector('.cf-turnstile'));
});
