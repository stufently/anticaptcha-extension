import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { TIMING } from '../../src/shared/constants.js';
import { relayEvents } from '../../src/page/event-relay.js';

const KEYS = ['1x00000000000000000000AA', '1x00000000000000000000BB'];
const TOKEN = 'fixture-token-0123456789';
const widget = key => `<div class="cf-turnstile" data-sitekey="${key}"><input name="cf-turnstile-response"></div>`;
const FORM = `<form>${KEYS.map(widget).join('')}<button type="submit">go</button></form>`;
const ROUNDS = 5; // больше, чем разрешено отправок: лишний повтор обязан проявиться

// browser-shim читает globalThis.chrome один раз, поэтому заглушка делегирует активному контексту.
const local = {};
let active = null;
globalThis.chrome = {
  storage: { local: { get: async () => local, set: async data => Object.assign(local, data) } },
  runtime: {
    id: 'ext',
    getManifest: () => ({ version: '0.1.0' }),
    sendMessage: message => active.sendMessage(message),
    onMessage: { addListener: listener => active.listeners.push(listener) },
  },
};

const settle = async (rounds = 20) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => { setTimeout(resolve, 0); });
};

const windows = [];
const realSetInterval = globalThis.setInterval;
test.after(() => {
  globalThis.setInterval = realSetInterval;
  windows.forEach(win => win.close());
});

/** Форма с двумя решёнными виджетами; departed — ответ фона на submitted. */
async function solvedForm(departed) {
  const { window: win } = new JSDOM(`<body>${FORM}</body>`,
    { url: 'https://page.example.com/form', virtualConsole: new VirtualConsole() });
  windows.push(win);
  win.requestAnimationFrame = fn => setTimeout(fn, 0);
  relayEvents(win);
  // Паузу перед повтором гоняем руками: так видно и то, что её не заводили.
  let retries = [];
  const realTimer = win.setTimeout;
  win.setTimeout = (fn, delay) => (delay === TIMING.SUBMITTED_RETRY_MS
    ? retries.push(fn) : realTimer.call(win, fn, delay));
  win.addEventListener('message', ({ data }) => {
    if (data?.source !== 'anticaptcha-cmd' || data.op === undefined) return;
    const { action, uid = null, op } = data;
    win.dispatchEvent(new win.MessageEvent('message', { source: win, origin: win.location.origin,
      data: { source: 'anticaptcha-evt', event: 'result', action, uid, op, ok: true } }));
  });
  globalThis.setInterval = () => -1;
  for (const name of ['window', 'document', 'location']) globalThis[name] = win[name];
  const sent = [];
  const of = type => sent.filter(message => message.type === type).map(({ payload }) => payload);
  active = {
    listeners: [],
    sendMessage: async message => {
      sent.push(message);
      if (message.type === 'get-config') return { ok: true, auto_submit: false };
      if (message.type === 'widget-detected') return { ok: true, task: { taskId: null, state: 'queued' } };
      return message.type === 'submitted' ? departed() : { ok: true };
    },
  };
  const { listeners } = active;
  await import(`../../src/content/content.js?m4fix13=${windows.length}`);
  await settle();
  const form = win.document.querySelector('form');
  let submits = 0;
  form.requestSubmit = () => { submits += 1; };
  form.submit = () => { submits += 1; };
  const uids = of('widget-detected').map(({ widgetUid }) => widgetUid);
  assert.equal(uids.length, KEYS.length);
  for (const [index, widgetUid] of uids.entries()) {
    const { generation } = of('widget-detected')[0];
    const task = { generation, widgetUid, taskId: index + 1 };
    for (const [type, extra] of [['task-update', { state: 'submitted' }], ['token-deliver', { type: 'turnstile', token: TOKEN }]]) {
      for (const listener of listeners) listener({ v: 1, type, payload: { ...task, ...extra } }, {}, () => {});
      await settle();
    }
  }
  return {
    leave: async () => {
      form.dispatchEvent(new win.Event('anticaptcha-form-submit', { bubbles: true }));
      await settle();
    },
    comeBack: () => win.dispatchEvent(Object.assign(new win.Event('pageshow'), { persisted: true })),
    waitRetry: async () => {
      const due = retries;
      retries = [];
      due.forEach(fn => fn());
      await settle();
    },
    pending: () => retries.length,
    departures: () => uids.map(uid => of('submitted').filter(({ widgetUid }) => widgetUid === uid)),
    counts: () => ({ tasks: of('widget-detected').length, submits }),
  };
}

const refuse = () => ({ ok: false, error: 'internal' });

test('фон не принял уход формы: каждый виджет повторяет сообщение ровно один раз', async () => {
  for (const [name, departed] of [
    ['ok: false', refuse],
    ['канал закрыт', () => { throw new Error('Could not establish connection'); }],
    ['пустой ответ', () => undefined],
  ]) {
    const ctx = await solvedForm(departed);
    await ctx.leave();
    assert.deepEqual(ctx.departures().map(list => list.length), [1, 1], `${name}: повтор только после паузы`);
    for (let i = 0; i < ROUNDS; i += 1) await ctx.waitRetry();
    const departures = ctx.departures();
    assert.deepEqual(departures.map(list => list.length), [2, 2], name);
    for (const [first, second] of departures) assert.deepEqual(second, first, `${name}: сообщение то же самое`);
    assert.deepEqual(ctx.counts(), { tasks: KEYS.length, submits: 0 }, `${name}: ни новой задачи, ни отправки формы`);
  }
});

test('фон принял уход формы с первого раза: повтора нет', async () => {
  const ctx = await solvedForm(() => ({ ok: true }));
  await ctx.leave();
  assert.equal(ctx.pending(), 0);
  assert.deepEqual(ctx.departures().map(list => list.length), [1, 1]);
});

test('возврат из bfcache: отложенный повтор отменён, а всего сообщений не больше двух', async () => {
  const ctx = await solvedForm(refuse);
  await ctx.leave();
  ctx.comeBack();
  await ctx.waitRetry();
  assert.deepEqual(ctx.departures().map(list => list.length), [1, 1], 'форма снова на экране, о её уходе не говорим');
  for (let i = 0; i < ROUNDS; i += 1) {
    await ctx.leave();
    await ctx.waitRetry();
    ctx.comeBack();
  }
  assert.deepEqual(ctx.departures().map(list => list.length), [2, 2]);
});
