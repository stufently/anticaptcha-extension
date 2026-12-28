// Форма ушла, ответа ещё нет: чтение DOM из такого документа виснет. Стенд обязан увидеть injected
// по событию страницы. События строят настоящие page-state и event-relay, браузера нет.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { detectWidgets } from '../../src/content/detectors.js';
import { createEntry } from '../../src/content/entry.js';
import { createPageState } from '../../src/content/page-state.js';
import { relayEvents } from '../../src/page/event-relay.js';
import { STATE } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import * as journalModule from '../e2e/journal.mjs';
import { createLedger, settleCall } from '../e2e/ledger.mjs';
import * as navigation from '../e2e/navigation.mjs';

const TYPE = 'image_text';
const ANSWER_MS = 3_000; // заведомо меньше срока решения: зависшее чтение иначе ждали бы 200 с
const REACHED = new Error('дошли до навигации');

const soon = promise => Promise.race([promise, sleep(ANSWER_MS, null, { ref: false }).then(() => { throw new Error('стенд завис'); })]);

/** Документ, из которого стенд ничего не прочитает: доступны только события. */
async function frozen() {
  const html = readFileSync(new URL('../../fixtures/image-text-submit-on-change.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html, { runScripts: 'outside-only' });
  const journal = await journalModule.watchEvents({
    exposeBinding: async (name, deliver) => { window[name] = text => { deliver({}, text); }; },
    addInitScript: async (script, arg) => { window.eval(`(${script})`)(arg); },
  });
  relayEvents(window);
  const [entry] = detectWidgets(window.document).map(profile => createEntry(profile));
  const state = createPageState({ win: window, version: '1', entries: () => [entry] });
  const reach = (next, error = null) => {
    Object.assign(entry, { taskId: 1, state: next, error });
    state.publish(entry, { changed: true });
  };
  return { stand: { journal }, reach };
}

test('замороженный документ: injected и номер задачи видны по событию, отказ — сразу и с причиной', async t => {
  const passed = [STATE.QUEUED, STATE.POLLING, STATE.TOKEN_READY];
  for (const [name, last, expected] of [
    ['вписан', [STATE.INJECTED], 1],
    ['отказ', [STATE.FAILED, REASON.NOT_DELIVERED], new RegExp(`failed.*${REASON.NOT_DELIVERED}`)],
    ['вписан с причиной', [STATE.INJECTED, REASON.NOT_DELIVERED], new RegExp(REASON.NOT_DELIVERED)],
  ]) {
    await t.test(name, async () => {
      const { stand, reach } = await frozen();
      for (const state of passed) reach(state);
      const seen = navigation.injectedTaskOf(stand, TYPE);
      reach(...last);
      if (expected instanceof RegExp) await assert.rejects(soon(seen), expected);
      else assert.equal(await soon(seen), expected);
    });
  }
});

test('журнал: чужие слова в state и причине наружу не выходят, сверку solved и failed status не меняет', async () => {
  const { window } = new JSDOM('<body></body>', { runScripts: 'outside-only' });
  const journal = await journalModule.watchEvents({
    exposeBinding: async (name, deliver) => { window[name] = text => { deliver({}, text); }; },
    addInitScript: async (script, arg) => { window.eval(`(${script})`)(arg); },
  });
  const secret = 'секрет страницы';
  window.dispatchEvent(new window.CustomEvent('anticaptcha:status', { detail: { taskId: 1, type: TYPE, state: secret, error: secret } }));
  assert.equal(journal.length, 1);
  assert.ok(!JSON.stringify(journal).includes(secret));
  assert.deepEqual(journalModule.eventProblems(journal, []), []);
});

// Чтение начато до отправки и повисло вместе с документом: отправку стенд всё равно обязан заметить.
test('токен виджета: зависшее чтение не мешает увидеть отправку', async () => {
  const url = 'https://anticaptcha.example.com/api/v1/task';
  const service = createLedger({ serviceUrl: 'https://anticaptcha.example.com', taskPath: '/api/v1/task' });
  settleCall(service.open({ method: 'POST', url }), { status: 200, reply: { task_id: 1 } });
  const submits = [];
  const scope = { locator: () => ({ nth: () => ({ evaluateAll: () => {
    submits.push({ at: Date.now() });
    return new Promise(() => {});
  } }) }) };
  const stand = { page: scope, submits, service, background: async () => { throw REACHED; } };
  await assert.rejects(Promise.race([navigation.expectPagePassed(stand, 'turnstile'),
    sleep(10_000, null, { ref: false }).then(() => { throw new Error('стенд завис'); })]), REACHED);
});
