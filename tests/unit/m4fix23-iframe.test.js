// Форма ушла во фрейм (target): документ с капчей остался, а поле ответа страница очистила.
// Сколько раз опрос истечения обратится после этого к фону (SPEC §5.3, §7.5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { relayEvents } from '../../src/page/event-relay.js';

const KEY = '1x00000000000000000000AA';
const inFrame = body => `<form method="post" action="/submitted" target="sink">${body}<button type="submit">go</button></form>
  <iframe name="sink" hidden></iframe>`;
const WIDGET = inFrame(`<div id="box" class="cf-turnstile" data-sitekey="${KEY}"><input id="field" name="cf-turnstile-response"></div>`);
const TEXT = inFrame('<img id="box" alt="captcha" src="/captcha.php?sid=1"><input id="field" type="text" name="code">');
const FIRST_ID = 7;
const INSIDE_MS = TIMING.NAV_WAIT_MS - 1;
const EXTRA_ROUNDS = 5; // заведомо больше любого проверяемого max_attempts

// browser-shim читает globalThis.chrome один раз, поэтому заглушка делегирует активному контексту.
const local = {};
let active = null;
globalThis.chrome = {
  storage: { local: { get: async () => local, set: async data => Object.assign(local, data) } },
  runtime: {
    id: 'ext', getManifest: () => ({ version: '0.1.0' }), sendMessage: message => active.sendMessage(message),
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

/**
 * Фон — заглушка с лимитом: повтором считает только запрос с номером истёкшей задачи, а запрос без
 * номера принимает как новую капчу. Потеряет content номер — счёт posts станет неограниченным.
 */
function background(maxAttempts) {
  const requests = [];
  let posts = 0;
  let attempts = 0;
  const last = () => FIRST_ID + posts - 1;
  return {
    requests, last, posts: () => posts,
    detected(payload) {
      requests.push(payload);
      attempts = payload.expiredTaskId === null ? 1 : attempts + 1;
      if (attempts > maxAttempts) return { ok: false, error: REASON.ATTEMPTS };
      posts += 1;
      return { ok: true, task: { taskId: null, state: 'queued' } };
    },
  };
}

async function load(t, body, { maxAttempts = 2 } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { window: win } = new JSDOM(`<body>${body}</body>`,
    { url: 'https://page.example/form', virtualConsole: new VirtualConsole() }); // «навигация не реализована»
  windows.push(win);
  win.requestAnimationFrame = fn => setTimeout(fn, 0); // jsdom кадров не рисует
  relayEvents(win);
  const resets = [];
  win.addEventListener('message', ({ data }) => {
    if (data?.source !== 'anticaptcha-cmd' || data.op === undefined) return;
    const { action, uid = null, op } = data;
    if (action === 'reset') resets.push(uid);
    win.dispatchEvent(new win.MessageEvent('message', { source: win, origin: win.location.origin,
      data: { source: 'anticaptcha-evt', event: 'result', action, uid, op, ok: true } }));
  });
  const polls = [];
  globalThis.setInterval = (fn, delay) => {
    if (delay === TIMING.EXPIRY_POLL_MS) polls.push(fn);
    return -1;
  };
  for (const name of ['window', 'document', 'location']) globalThis[name] = win[name];
  const service = background(maxAttempts);
  const sent = [];
  const listeners = [];
  active = { listeners, sendMessage: async message => {
    sent.push(message);
    if (message.type === 'get-config') return { ok: true, auto_submit: false };
    return message.type === 'widget-detected' ? service.detected(message.payload) : { ok: true };
  } };
  await import(`../../src/content/content.js?m4fix23=${windows.length}`);
  await settle();
  const $ = id => win.document.getElementById(id);
  const deliver = async (type, payload) => {
    const [{ widgetUid, generation, type: task }] = service.requests;
    for (const listener of listeners) {
      listener({ v: 1, type, payload: { widgetUid, generation, type: task, ...payload } }, {}, () => {});
    }
    await settle();
  };
  const view = () => ['state', 'error'].map(name => $('box').getAttribute(`data-anticaptcha-${name}`));
  return {
    win, $, service, resets, view,
    solve: async () => {
      const taskId = service.last();
      await deliver('task-update', { taskId, state: 'submitted' });
      await deliver('token-deliver', { taskId, token: `token-${taskId}`, text: `text-${taskId}` });
      assert.deepEqual([$('field').value !== '', view()], [true, ['injected', null]], 'ответ вписан');
    },
    leave: async () => {
      win.document.querySelector('form').requestSubmit();
      await settle();
      assert.equal(sent.filter(({ type }) => type === 'submitted').length, 1, 'форма ушла');
    },
    expire: async () => {
      $('field').value = '';
      assert.ok(polls.length > 0, 'опрос истечения запущен');
      polls.forEach(fn => fn());
      await settle();
    },
    // Страница после отправки ставит на место формы новую, с пустым полем.
    redraw: () => {
      const form = win.document.querySelector('form');
      const copy = form.cloneNode(true);
      copy.querySelector('#field').value = '';
      form.replaceWith(copy);
    },
    rescan: async () => {
      win.document.body.append(win.document.createElement('p'));
      await pause(TIMING.SCAN_DEBOUNCE_MS + 50);
      await settle();
    },
    reports: () => sent.filter(({ type }) => type === 'inject-result').map(({ payload }) => [payload.state, payload.error]),
  };
}

// Токена у текстовой капчи нет, и пустое поле истечением не считается ни до, ни после срока.
test('image_text: очищенное поле после ухода формы повторного запроса не даёт', async t => {
  for (const [name, wait] of [['внутри окна', INSIDE_MS], ['после окна', TIMING.NAV_WAIT_MS]]) {
    await t.test(name, async st => {
      const ctx = await load(st, TEXT);
      await ctx.solve();
      await ctx.leave();
      st.mock.timers.tick(wait);
      await ctx.expire();
      await ctx.rescan();
      assert.deepEqual([ctx.service.requests.length, ctx.resets, ctx.view()], [1, [], ['injected', null]]);
    });
  }
});

test('виджет в перерисованной форме: внутри окна отказ без запроса и сброса, после — один повтор', async t => {
  for (const [name, wait, expected] of [
    ['внутри окна', INSIDE_MS, { requests: [null], resets: 0, view: ['failed', REASON.SAME_CAPTCHA],
      reports: [['injected', null], ['failed', REASON.SAME_CAPTCHA]] }],
    ['после окна', TIMING.NAV_WAIT_MS, { requests: [null, FIRST_ID], resets: 1, view: ['queued', null],
      reports: [['injected', null]] }],
  ]) {
    await t.test(name, async st => {
      const ctx = await load(st, WIDGET);
      await ctx.solve();
      await ctx.leave();
      st.mock.timers.tick(wait);
      ctx.redraw();
      await ctx.rescan();
      await ctx.expire();
      assert.deepEqual({ requests: ctx.service.requests.map(({ expiredTaskId }) => expiredTaskId),
        resets: ctx.resets.length, view: ctx.view(), reports: ctx.reports() }, expected);
    });
  }
});

// Узел формы прежний: SPEC §7.5 разрешает решать заново и внутри окна, сдерживает только max_attempts.
test('виджет в той же форме: повторы несут номер истёкшей задачи и кончаются на отказе фона', async t => {
  for (const wait of [INSIDE_MS, TIMING.NAV_WAIT_MS]) {
    for (const maxAttempts of [1, 2]) {
      await t.test(`через ${wait} мс, max_attempts = ${maxAttempts}`, async st => {
        const ctx = await load(st, WIDGET, { maxAttempts });
        await ctx.solve();
        await ctx.leave();
        st.mock.timers.tick(wait);
        for (let round = 0; round < EXTRA_ROUNDS; round += 1) {
          await ctx.expire();
          if (ctx.view()[0] === 'queued') await ctx.solve();
        }
        await ctx.rescan();
        const ids = Array.from({ length: maxAttempts }, (_, index) => FIRST_ID + index);
        assert.deepEqual([ctx.service.posts(), ctx.service.requests.map(({ expiredTaskId }) => expiredTaskId), ctx.view()],
          [maxAttempts, [null, ...ids], ['failed', REASON.ATTEMPTS]]);
      });
    }
  }
});
