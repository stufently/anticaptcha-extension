// Настоящие роутер и очередь: вкладка закрывается на каждом этапе приёма картинки по очереди.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MSG, PROTOCOL_VERSION, STATE, TASK_TYPES } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';

const PAGE = 'https://page.example/login';
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(setImmediate); };

test('peek ответил успехом, когда вкладки уже нет: страница получает отказ', async t => {
  let receive;
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: path => `chrome-extension://ext/${path}`, onMessage: { addListener: fn => { receive = fn; } } },
    storage: { local: { get: async () => ({}) } },
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ api_key: 'k', api_base_url: 'https://anticaptcha.example.com' }));
  const { registerHandlers } = await import('../../src/background/messages.js');
  const { createQueue } = await import('../../src/background/queue.js');
  const queue = createQueue({ store: { load: async () => null, save: async () => {} }, getConfig: async () => ({}), sendToTab() {} });
  let answer;
  const peek = () => new Promise(resolve => { answer = resolve; });
  registerHandlers({ queue: { ...queue, peek }, loadImage: assert.fail });
  for (const [name, leave, reply] of [
    ['вкладку закрыли', () => queue.abandonTab(4), { ok: false, error: REASON.TAB_CLOSED }],
    ['сменился документ', () => queue.abandonFrame({ tabId: 4, frameId: 0, at: Date.now() }), { ok: false, error: REASON.PAGE_CHANGED }],
    ['закрыли другую вкладку', () => queue.abandonTab(5), { ok: true, task: { taskId: 7, state: STATE.INJECTED } }],
  ]) {
    const result = new Promise(resolve => {
      receive({ v: PROTOCOL_VERSION, type: MSG.WIDGET_DETECTED,
        payload: { type: TASK_TYPES.IMAGE_TEXT, widgetUid: 'u', generation: 'doc-a', href: PAGE } },
      { id: 'ext', url: PAGE, frameId: 0, tab: { id: 4, url: PAGE } }, resolve);
    });
    await settle();
    await leave();
    answer({ ok: true, task: { taskId: 7, state: STATE.INJECTED } });
    assert.deepEqual(await result, reply, name);
  }
});
