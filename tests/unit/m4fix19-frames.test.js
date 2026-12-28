// Настоящие роутер, очередь и хранилище: списки хостов действуют и на виджет во вложенном фрейме.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { MSG, PROTOCOL_VERSION, STATE, STORAGE_KEYS, TASK_TYPES, TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';

const PAGE = 'https://parent.example/login';
const FORM = 'https://form.example/embed?private=42';

const area = data => ({
  get: async () => structuredClone(data),
  set: async value => { Object.assign(data, structuredClone(value)); },
});

// browser-shim берёт chrome один раз при импорте, поэтому заглушка общая, а настройки у каждого случая свои.
let receive, config;
globalThis.chrome = {
  runtime: { id: 'ext', getURL: path => `chrome-extension://ext/${path}`, onMessage: { addListener: fn => { receive = fn; } } },
  storage: { local: { get: async () => ({ [STORAGE_KEYS.CONFIG]: config }) } },
};
const { registerHandlers } = await import('../../src/background/messages.js');
const { createQueue } = await import('../../src/background/queue.js');
const { createTaskStore } = await import('../../src/background/task-store.js');

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  config = { api_key: 'k', api_base_url: 'https://anticaptcha.example.com' };
  const session = {}, calls = [];
  const apiClient = {
    createTask: async (type, inputData) => { calls.push(['POST', inputData.page_url]); return { ok: true, taskId: 7, status: 'pending' }; },
    getTask: async () => { calls.push(['GET']); return { ok: true, status: 'pending' }; },
  };
  let current;
  // Таймеры прежнего воркера умирают вместе с ним.
  const spawn = () => {
    const worker = current = {};
    const timers = { clearTimeout: id => clearTimeout(id),
      setTimeout: (fn, ms) => setTimeout(() => { if (current === worker) fn(); }, ms) };
    const queue = createQueue({ apiClient, store: createTaskStore(area(session)), getConfig: async () => config, sendToTab() {}, timers });
    registerHandlers({ queue, loadImage: async () => ({ ok: true, image: 'QUJD' }) });
    return queue;
  };
  const detect = (url, { frameId = 3, type = TASK_TYPES.HCAPTCHA } = {}) => new Promise(resolve => {
    receive({ v: PROTOCOL_VERSION, type: MSG.WIDGET_DETECTED,
      payload: { type, widgetUid: 'u', generation: 'doc-a', siteKey: 'example', href: url } },
    { id: 'ext', url, frameId, tab: { id: 4, url: PAGE } }, resolve);
  });
  const advance = async ms => { t.mock.timers.tick(ms); await setImmediate(); await setImmediate(); };
  return { calls, session, spawn, detect, advance };
}

test('приём: хост вложенного фрейма сверяется со списками', async t => {
  for (const [name, lists, url, options, error] of [
    ['фрейм в белом списке, вкладка — нет', { host_allowlist: ['form.example'] }, FORM, {}, null],
    ['вкладка в белом списке, фрейм — нет', { host_allowlist: ['parent.example'] }, FORM, {}, REASON.HOST_EXCLUDED],
    ['картинка, фрейм вне белого списка', { host_allowlist: ['parent.example'] }, FORM, { type: TASK_TYPES.IMAGE_TEXT }, REASON.HOST_EXCLUDED],
    ['фрейм в чёрном списке', { host_blocklist: ['form.example'] }, FORM, {}, REASON.HOST_EXCLUDED],
    // Кнопка в popup вносит в чёрный список хост вкладки.
    ['вкладка в чёрном списке', { host_blocklist: ['parent.example'] }, FORM, {}, REASON.HOST_EXCLUDED],
    ['списки пусты', {}, FORM, {}, null],
    ['about:blank', {}, 'about:blank', {}, REASON.HOST_EXCLUDED],
    ['data:', {}, 'data:text/html,x', { type: TASK_TYPES.IMAGE_TEXT }, REASON.HOST_EXCLUDED],
    ['битый адрес', {}, 'https://', {}, REASON.HOST_EXCLUDED],
    ['верхний фрейм, фрейм формы в чёрном списке', { host_blocklist: ['form.example'] }, PAGE, { frameId: 0 }, null],
  ]) {
    await t.test(name, async t => {
      const { calls, spawn, detect, advance } = setup(t);
      const queue = spawn();
      Object.assign(config, lists);
      const reply = await detect(url, options);
      await advance(0);
      assert.deepEqual([reply.ok, reply.error, calls.length], error ? [false, error, 0] : [true, undefined, 1]);
      assert.equal(queue.snapshot().tasks.length, error ? 0 : 1);
    });
  }
});

test('списки сменились, пока задача фрейма ждала: в сеть она больше не ходит', async t => {
  for (const [name, patch, error] of [
    ['фрейм выпал из белого списка', { host_allowlist: ['parent.example'] }, REASON.HOST_EXCLUDED],
    ['фрейм внесли в чёрный список', { host_blocklist: ['form.example'] }, REASON.HOST_EXCLUDED],
    ['вкладку выключили кнопкой в popup', { host_blocklist: ['parent.example'] }, REASON.HOST_EXCLUDED],
    ['в белом списке остался только фрейм', { host_allowlist: ['form.example'] }, null],
  ]) {
    for (const [stage, asleep, paid] of [
      ['POST ещё не ушёл', false, false], ['POST ещё не ушёл, воркер перезапустился', true, false],
      ['задача у сервиса, воркер перезапустился', true, true],
    ]) {
      await t.test(`${name}, ${stage}`, async t => {
        const { calls, session, spawn, detect, advance } = setup(t);
        let queue = spawn();
        assert.equal((await detect(FORM)).ok, true);
        if (paid) await advance(0);
        if (asleep) {
          queue = spawn();
          await queue.start();
        }
        const before = calls.length;
        Object.assign(config, patch);
        await advance(paid ? TIMING.POLL_BASE_MS : 0);
        const [task] = queue.snapshot().tasks;
        assert.deepEqual([calls.length - before, task.state, task.error],
          error ? [0, STATE.FAILED, error] : [1, STATE.POLLING, null]);
        // Хост нужен только для решения о запросе: адрес страницы в задаче прежний.
        assert.ok(calls.every(([method, url]) => method === 'GET' || url === 'https://form.example/embed'));
        assert.ok(!JSON.stringify(session).includes('private=42'), 'query не сохранён');
      });
    }
  }
});
