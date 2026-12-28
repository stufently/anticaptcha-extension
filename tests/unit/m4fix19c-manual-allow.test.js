// Белый список ограничивает автоматику. Признак ручной задачи живёт в самой задаче: переживает сон воркера,
// но следующей задаче того же виджета не достаётся. Роутер, очередь и хранилище настоящие.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { MSG, PROTOCOL_VERSION, STATE, STORAGE_KEYS, TASK_TYPES, TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';

const TAB = { id: 4, url: 'https://parent.example/login' };
const FORM = 'https://form.example/embed';
const ELSEWHERE = { host_allowlist: ['other.example'] }; // ни вкладки, ни фрейма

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
  const session = {}, calls = [], service = { answer: { status: 'pending' } };
  const apiClient = {
    createTask: async () => { calls.push('POST'); return { ok: true, taskId: 7, status: 'pending' }; },
    getTask: async () => { calls.push('GET'); return { ok: true, ...service.answer }; },
  };
  let current;
  // Таймеры прежнего воркера умирают вместе с ним.
  const spawn = () => {
    const worker = current = {};
    const timers = { clearTimeout: id => clearTimeout(id),
      setTimeout: (fn, ms) => setTimeout(() => { if (current === worker) fn(); }, ms) };
    const queue = createQueue({ apiClient, store: createTaskStore(area(session)), getConfig: async () => config,
      sendToTab: async () => ({ ok: true }), timers });
    registerHandlers({ queue });
    return queue;
  };
  const send = (type, payload) => new Promise(resolve => {
    receive({ v: PROTOCOL_VERSION, type, payload: { widgetUid: 'u', generation: 'doc-a', ...payload } },
      { id: 'ext', url: FORM, frameId: 3, tab: TAB }, resolve);
  });
  const detect = extra => send(MSG.WIDGET_DETECTED, { type: TASK_TYPES.HCAPTCHA, siteKey: 'example', href: FORM, ...extra });
  const advance = async ms => { t.mock.timers.tick(ms); await setImmediate(); await setImmediate(); };
  return { calls, service, spawn, send, detect, advance };
}

test('ручная задача после сна воркера: белый список ей не помеха, остальные запреты действуют', async t => {
  for (const [name, patch, error] of [
    ['белый список сменили на другой домен', ELSEWHERE, null],
    ['фрейм внесли в чёрный список', { host_blocklist: ['form.example'] }, REASON.HOST_EXCLUDED],
    ['вкладку внесли в чёрный список', { host_blocklist: ['parent.example'] }, REASON.HOST_EXCLUDED],
    ['тип выключили', { types: { [TASK_TYPES.HCAPTCHA]: false } }, REASON.TYPE_DISABLED],
    ['расширение выключили', { enabled: false }, REASON.DISABLED],
  ]) {
    for (const paid of [false, true]) {
      await t.test(`${name}, ${paid ? 'задача у сервиса' : 'POST ещё не ушёл'}`, async t => {
        const { calls, spawn, detect, advance } = setup(t);
        spawn();
        assert.equal((await detect({ manual: true })).ok, true);
        if (paid) await advance(0);
        const queue = spawn();
        await queue.start();
        const before = calls.length;
        Object.assign(config, patch);
        await advance(paid ? TIMING.POLL_BASE_MS : 0);
        const [task] = queue.snapshot().tasks;
        assert.deepEqual([calls.slice(before), task.state, task.error],
          error ? [[], STATE.FAILED, error] : [[paid ? 'GET' : 'POST'], STATE.POLLING, null]);
      });
    }
  }
});

test('ручное нажатие не открывает хост автоматике', async t => {
  await t.test('автоматический запрос того же виджета — отказ, ручная задача цела', async t => {
    const { calls, spawn, detect, advance } = setup(t);
    const queue = spawn();
    Object.assign(config, ELSEWHERE);
    assert.equal((await detect({ manual: true })).ok, true);
    await advance(0);
    const { ok, error } = await detect();
    assert.deepEqual([ok, error], [false, REASON.HOST_EXCLUDED]);
    assert.deepEqual([calls, queue.snapshot().tasks.map(({ state }) => state)], [['POST'], [STATE.POLLING]]);
  });
  // Список сужают уже после приёма повтора: унаследованный признак пропустил бы платный запрос.
  await t.test('повтор после истечения токена признак не наследует', async t => {
    const { calls, service, spawn, send, detect, advance } = setup(t);
    const queue = spawn();
    assert.equal((await detect({ manual: true })).ok, true);
    await advance(0);
    service.answer = { status: 'solved', token: 'example-token' };
    await advance(TIMING.POLL_BASE_MS);
    assert.equal((await send(MSG.INJECT_RESULT, { taskId: 7, state: STATE.INJECTED })).ok, true);
    assert.equal((await detect({ expiredTaskId: 7 })).ok, true);
    Object.assign(config, ELSEWHERE);
    await advance(0);
    const [{ state, error, attempts }] = queue.snapshot().tasks;
    assert.deepEqual([calls, state, error, attempts], [['POST', 'GET'], STATE.FAILED, REASON.HOST_EXCLUDED, 2]);
  });
});
