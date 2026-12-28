import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { relayEvents } from '../../src/page/event-relay.js';

const KEY = '1x00000000000000000000AA';
const V3_KEY = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';
const TOKEN = 'fixture-token-0123456789';
const widget = (key, id) => `<div id="${id}" class="cf-turnstile" data-sitekey="${key}"><input name="cf-turnstile-response"></div>`;
const ACCEPTED = { ok: true, task: { taskId: null, state: 'queued' } };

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

const pause = (ms = 0) => new Promise(resolve => { setTimeout(resolve, ms); });
const settle = async (rounds = 20) => { for (let i = 0; i < rounds; i += 1) await pause(); };

const windows = [];
const realSetInterval = globalThis.setInterval;
test.after(() => {
  globalThis.setInterval = realSetInterval;
  windows.forEach(win => win.close());
});

/** detected(n) — ответ фона на n-й widget-detected; inject — ответ моста на запись токена. */
async function load(body, { detected = () => ACCEPTED, inject = { ok: true } } = {}) {
  const { window: win } = new JSDOM(`<body>${body}</body>`,
    { url: 'https://page.example/form', virtualConsole: new VirtualConsole() });
  windows.push(win);
  win.requestAnimationFrame = fn => setTimeout(fn, 0); // jsdom кадров не рисует
  relayEvents(win);
  const events = [];
  for (const name of ['status', 'failed']) {
    win.addEventListener(`anticaptcha:${name}`, ({ detail }) => events.push([name, detail.widgetUid, detail.state ?? detail.error]));
  }
  const bridge = data => win.dispatchEvent(new win.MessageEvent('message',
    { source: win, origin: win.location.origin, data: { source: 'anticaptcha-evt', ...data } }));
  win.addEventListener('message', ({ data }) => {
    if (data?.source !== 'anticaptcha-cmd' || data.op === undefined) return;
    const { action, uid = null, op } = data;
    bridge({ event: 'result', action, uid, op, ...(action === 'inject' ? inject : { ok: true }) });
  });
  const timers = [];
  globalThis.setInterval = fn => { timers.push(fn); return -1; };
  for (const name of ['window', 'document', 'location']) globalThis[name] = win[name];
  const sent = [];
  const listeners = [];
  const detections = () => sent.filter(({ type }) => type === 'widget-detected').map(({ payload }) => payload);
  active = {
    listeners,
    sendMessage: async message => {
      sent.push(message);
      if (message.type === 'get-config') return { ok: true, auto_submit: false };
      return message.type === 'widget-detected' ? detected(detections().length) : { ok: true };
    },
  };
  await import(`../../src/content/content.js?m4fix8=${windows.length}`);
  await settle();
  const deliver = async (type, payload = {}) => {
    const generation = detections()[0]?.generation;
    for (const listener of listeners) listener({ v: 1, type, payload: { generation, ...payload } }, {}, () => {});
    await settle();
  };
  const $ = id => win.document.getElementById(id);
  return {
    win, $, events, detections, deliver, bridge,
    runTimers: async () => { timers.forEach(fn => fn()); await settle(); },
    solve: async (widgetUid, taskId) => {
      await deliver('task-update', { widgetUid, taskId, state: 'submitted' });
      await deliver('token-deliver', { widgetUid, taskId, type: 'turnstile', token: TOKEN });
    },
    view: id => [$(id).getAttribute('data-anticaptcha-state'), $(id).getAttribute('data-anticaptcha-error'),
      win.document.documentElement.getAttribute('data-anticaptcha-status')],
  };
}

const SILENCE = [
  ['канал закрыт', () => { throw new Error('Could not establish connection'); }],
  ['пустой ответ', () => undefined],
  ['отказ без причины', () => ({ ok: false })],
];

test('фон не ответил на постановку: виджет failed с причиной, сам задачу не повторяет', async () => {
  for (const [name, silence] of SILENCE) {
    const ctx = await load(widget(KEY, 'a'), { detected: n => (n === 1 ? silence() : ACCEPTED) });
    assert.deepEqual(ctx.view('a'), ['failed', REASON.IMAGE_NO_REPLY, 'failed'], name);
    await ctx.runTimers();
    await ctx.deliver('resync');
    assert.equal(ctx.detections().length, 1, `${name}: ни ping, ни resync второй запрос не шлют`);
    await ctx.deliver('solve-request');
    assert.deepEqual([ctx.detections().length, ctx.detections()[1].manual, ctx.view('a')[0]], [2, true, 'queued'],
      `${name}: кнопка в popup работает`);
  }
});

test('ответ фона потерян, а задача заведена: её результат применяется, второй задачи нет', async () => {
  const early = async ctx => {
    ctx.release();
    await settle();
    await ctx.solve(ctx.detections()[0].widgetUid, 7);
  };
  const late = async ctx => {
    await ctx.deliver('task-update', { widgetUid: ctx.detections()[0].widgetUid, taskId: 7, state: 'submitted' });
    ctx.release();
    await settle();
    await ctx.deliver('token-deliver', { widgetUid: ctx.detections()[0].widgetUid, taskId: 7, type: 'turnstile', token: TOKEN });
  };
  for (const [name, play] of [['номер пришёл после обрыва', early], ['номер пришёл до обрыва', late]]) {
    let release;
    const ctx = await load(widget(KEY, 'a'), { detected: () => new Promise(resolve => { release = resolve; }) });
    await play({ ...ctx, release: () => release(undefined) });
    assert.equal(ctx.$('a').querySelector('input').value, TOKEN, name);
    assert.deepEqual([ctx.view('a'), ctx.detections().length], [['injected', null, 'solved'], 1], name);
  }
});

test('фон не ответил на повтор после истечения: failed, а не вечный expired', async () => {
  const ctx = await load(widget(KEY, 'a'), { detected: n => (n === 1 ? ACCEPTED : undefined) });
  await ctx.solve(ctx.detections()[0].widgetUid, 7);
  ctx.$('a').querySelector('input').value = '';
  await ctx.runTimers();
  assert.equal(ctx.detections()[1].expiredTaskId, 7);
  assert.deepEqual(ctx.view('a'), ['failed', REASON.IMAGE_NO_REPLY, 'failed']);
  await ctx.runTimers();
  assert.equal(ctx.detections().length, 2);
});

test('recaptcha_v3: отказ до постановки, запроса к фону нет', async () => {
  const ctx = await load(`<script id="s" src="https://www.google.com/recaptcha/api.js?render=${V3_KEY}"></script>`);
  const seen = { event: 'widget-seen', uid: `recaptcha_v3:${V3_KEY.slice(0, 8)}:`, type: 'recaptcha_v3', siteKey: V3_KEY };
  ctx.bridge(seen);
  await settle();
  assert.deepEqual(ctx.view('s'), ['failed', REASON.TYPE_DISABLED, 'failed']);
  ctx.bridge(seen);
  await ctx.deliver('solve-request');
  await ctx.deliver('resync');
  assert.deepEqual(ctx.detections(), []);
});

// Мост отказал, но токен в поле: наружу это injected. Поле стёрли — состояние записи прежнее, а
// видимое уже другое; обновление вызывает соседний виджет, который убрали со страницы.
test('атрибут, статус документа и события сходятся после смены поля', async () => {
  const ctx = await load(widget(KEY, 'a') + widget('2x00000000000000000000BB', 'b'),
    { inject: { ok: false, error: 'container_not_found' } });
  const [first, second] = ctx.detections().map(({ widgetUid }) => widgetUid);
  await ctx.solve(first, 7);
  await ctx.deliver('task-update', { widgetUid: second, taskId: null, state: 'failed', error: REASON.INTERNAL });
  assert.equal(ctx.view('a')[0], 'injected');
  ctx.events.length = 0;
  ctx.$('a').querySelector('input').value = '';
  ctx.$('b').remove();
  await pause(TIMING.SCAN_DEBOUNCE_MS + 50);
  assert.deepEqual(ctx.view('a'), ['failed', 'container_not_found', 'failed']);
  assert.deepEqual(ctx.events, [['status', first, 'failed'], ['failed', first, 'container_not_found']]);
});
