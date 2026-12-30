// Стенд читает настоящий popup: страница и её скрипт — из src/, подставлен только ответ фона.
import { useLocale } from './i18n-stub.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { STATE } from '../../src/shared/constants.js';
import { NO_TASK, openPopup } from '../e2e/background.mjs';

const TASKS = [
  { taskId: 7, tabId: 4, type: 'turnstile', state: STATE.PAGE_PASSED, attempts: 1 },
  { taskId: 8, tabId: 4, type: 'hcaptcha', state: STATE.INJECTED, attempts: 1 },
];

test('стенд видит в popup именно ту задачу и именно тот исход', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  useLocale('en');
  const { window } = new JSDOM(readFileSync(new URL('../../src/popup/popup.html', import.meta.url), 'utf8'));
  // checkVisibility в jsdom нет: скрытие стилями задаёт сам тест.
  const hidden = new Set();
  window.Element.prototype.checkVisibility = function checkVisibility() { return !hidden.has(this); };
  Object.assign(globalThis, { window, document: window.document });
  const reply = { ok: true, config: { api_base_url: 'https://anticaptcha.example.com', hasKey: true }, snapshot: { tasks: TASKS } };
  Object.assign(globalThis.chrome, { tabs: { query: async () => [] },
    runtime: { getManifest: () => ({ name: 'x', version: '1' }), sendMessage: async () => reply } });
  await import('../../src/popup/index.js');
  t.after(() => window.dispatchEvent(new window.Event('pagehide')));
  for (let step = 0; step < 5; step += 1) await turn();

  const page = { goto: async () => {}, evaluate: async (fn, arg) => fn(arg) };
  const popup = await openPopup({ newPage: async () => page }, 'id');
  for (const [taskId, type, state, shown] of [
    [7, 'turnstile', STATE.PAGE_PASSED, true], [8, 'hcaptcha', STATE.INJECTED, true],
    [7, 'turnstile', STATE.INJECTED, false], [7, 'hcaptcha', STATE.PAGE_PASSED, false], [9, 'turnstile', STATE.PAGE_PASSED, false],
  ]) assert.equal(await popup.shows(taskId, type, state), shown, `${taskId} ${type} ${state}`);
  assert.deepEqual([await popup.stateOf(7), await popup.stateOf(9)], [STATE.PAGE_PASSED, NO_TASK]);
  for (const row of window.document.querySelectorAll('li')) hidden.add(row);
  assert.equal(await popup.shows(7, 'turnstile', STATE.PAGE_PASSED), false, 'строка скрыта стилями');
  assert.throws(() => popup.captures(), /счётчик снимков не заказан/);
});
