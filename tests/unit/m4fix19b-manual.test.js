// «Решить сейчас» целиком: popup → вкладка → приём от фрейма → запрос к сервису. Роутер и очередь настоящие.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { MSG, PROTOCOL_VERSION, STORAGE_KEYS, TASK_TYPES } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';

const TAB = { id: 4, url: 'https://parent.example/login' };
const FORM = 'https://form.example/embed';

// browser-shim берёт chrome один раз при импорте, поэтому заглушка общая, а настройки у каждого случая свои.
let receive, config, onTabMessage;
globalThis.chrome = {
  runtime: { id: 'ext', getURL: path => `chrome-extension://ext/${path}`, onMessage: { addListener: fn => { receive = fn; } } },
  storage: { local: { get: async () => ({ [STORAGE_KEYS.CONFIG]: config }) } },
  tabs: { get: async () => TAB, sendMessage: async (...args) => onTabMessage(...args) },
};
const { registerHandlers } = await import('../../src/background/messages.js');
const { createQueue } = await import('../../src/background/queue.js');

const send = (type, payload, sender) => new Promise(resolve => {
  receive({ v: PROTOCOL_VERSION, type, payload }, { id: 'ext', ...sender }, resolve);
});

test('кнопка в popup: капча во фрейме с другого домена', async t => {
  for (const [name, lists, admission] of [
    ['в белом списке только домен фрейма', { host_allowlist: ['form.example'] }, { ok: true, error: undefined }],
    ['в белом списке ни вкладки, ни фрейма', { host_allowlist: ['other.example'] }, { ok: true, error: undefined }],
    ['домен фрейма в чёрном списке', { host_blocklist: ['form.example'] }, { ok: false, error: REASON.HOST_EXCLUDED }],
    ['домен фрейма в чёрном списке, белый список — другой домен',
      { host_allowlist: ['other.example'], host_blocklist: ['form.example'] }, { ok: false, error: REASON.HOST_EXCLUDED }],
  ]) {
    await t.test(name, async t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
      t.mock.method(globalThis, 'fetch', async () => Response.json({}));
      config = { api_key: 'k', api_base_url: 'https://anticaptcha.example.com', auto_solve: false, ...lists };
      const posts = [], admissions = [];
      const queue = createQueue({ store: { load: async () => null, save: async () => {} }, sendToTab() {},
        getConfig: async () => config,
        apiClient: { createTask: async (type, { page_url }) => { posts.push(page_url); return { ok: true, taskId: 7, status: 'pending' }; } } });
      registerHandlers({ queue });
      // Content фрейма на solve-request отвечает своим widget-detected с пометкой manual.
      onTabMessage = async (id, { type }) => {
        assert.deepEqual([id, type], [TAB.id, MSG.SOLVE_REQUEST]);
        admissions.push(await send(MSG.WIDGET_DETECTED, { type: TASK_TYPES.HCAPTCHA, widgetUid: 'u', generation: 'doc-a',
          siteKey: 'example', href: FORM, manual: true }, { url: FORM, frameId: 3, tab: TAB }));
      };
      const reply = await send(MSG.SOLVE_REQUEST, { tabId: TAB.id }, { url: 'chrome-extension://ext/popup.html' });
      t.mock.timers.tick(0);
      await setImmediate();
      await setImmediate();
      assert.deepEqual(reply, { ok: true }, 'кнопка дошла до вкладки');
      assert.deepEqual(admissions.map(({ ok, error }) => ({ ok, error })), [admission]);
      assert.deepEqual([queue.snapshot().tasks.length, posts], admission.ok ? [1, [FORM]] : [0, []]);
    });
  }
});
