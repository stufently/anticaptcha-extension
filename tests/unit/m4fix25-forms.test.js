// Страница шлёт форму из change, отменяет переход и перерисовывает её: ответ на эту капчу уже оплачен.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { relayEvents } from '../../src/page/event-relay.js';

const FORM = `<form method="post" action="/submitted"><img id="box" alt="captcha" src="/captcha.php?sid=1">
  <input id="field" type="text" name="code"><button type="submit">go</button></form>`;
const TASK_ID = 7;

const local = {};
let active = null;
// browser-shim читает globalThis.chrome один раз, поэтому заглушка делегирует активному контексту.
globalThis.chrome = {
  storage: { local: { get: async () => local, set: async data => Object.assign(local, data) } },
  runtime: {
    id: 'ext', getManifest: () => ({ version: '0.1.0' }), sendMessage: message => active.sendMessage(message),
    onMessage: { addListener: listener => active.listeners.push(listener) },
  },
};

const pause = (ms = 0) => new Promise(resolve => { setTimeout(resolve, ms); });
const settle = async () => { for (let i = 0; i < 20; i += 1) await pause(); };
const windows = [];
const realSetInterval = globalThis.setInterval;
test.after(() => {
  globalThis.setInterval = realSetInterval;
  windows.forEach(win => win.close());
});

async function load(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { window: win } = new JSDOM(`<body>${FORM}</body>`, { url: 'https://page.example/form', virtualConsole: new VirtualConsole() });
  windows.push(win);
  win.requestAnimationFrame = fn => setTimeout(fn, 0); // jsdom кадров не рисует
  relayEvents(win);
  globalThis.setInterval = () => -1;
  for (const name of ['window', 'document', 'location']) globalThis[name] = win[name];
  const requests = [], sent = [], listeners = [];
  active = { listeners, sendMessage: async message => {
    if (message.type === 'get-config') return { ok: true, auto_submit: false };
    if (message.type !== 'widget-detected') return { ok: true };
    requests.push(message.payload);
    return { ok: true, task: { taskId: null, state: 'queued' } };
  } };
  // Обработчики страницы: отправка прямо из change, данные уходят через AJAX.
  win.document.addEventListener('change', ({ target }) => { if (target.value) target.form.requestSubmit(); });
  win.document.addEventListener('submit', event => {
    event.preventDefault();
    sent.push(new win.FormData(event.target).get('code'));
  });
  await import(`../../src/content/content.js?m4fix25=${windows.length}`);
  await settle();
  const $ = id => win.document.getElementById(id);
  const deliver = async (type, payload) => {
    const [{ widgetUid, generation, type: task }] = requests;
    for (const listener of listeners) {
      listener({ v: 1, type, payload: { widgetUid, generation, type: task, taskId: TASK_ID, ...payload } }, {}, () => {});
    }
    await settle();
  };
  return { win, $, requests, sent, deliver,
    /** Ответ сервера «код неверный»: новая форма, и текст ошибки сдвинул её путь в DOM. */
    redraw: async () => {
      const form = win.document.querySelector('form');
      const copy = form.cloneNode(true);
      copy.querySelector('#field').value = '';
      form.replaceWith(win.document.createElement('p'), copy);
      await pause(TIMING.SCAN_DEBOUNCE_MS + 50);
      await settle();
    },
    view: () => ['state', 'error'].map(name => $('box').getAttribute(`data-anticaptcha-${name}`)) };
}

test('ответ ушёл из change: перерисованную капчу внутри окна второй раз не решаем', async t => {
  for (const [name, wait, requests, view] of [
    ['внутри окна', TIMING.NAV_WAIT_MS - 1, 1, ['failed', REASON.SAME_CAPTCHA]],
    ['после окна', TIMING.NAV_WAIT_MS, 2, ['queued', null]],
  ]) {
    await t.test(name, async st => {
      const ctx = await load(st);
      await ctx.deliver('task-update', { state: 'submitted' });
      await ctx.deliver('token-deliver', { text: 'AB12' });
      assert.deepEqual(ctx.sent, ['AB12'], 'форма ушла с ответом сервиса');
      st.mock.timers.tick(wait);
      await ctx.redraw();
      assert.deepEqual([ctx.requests.length, ctx.view()], [requests, view]);
    });
  }
});

// Ответ ещё не вписан: форма ушла с текстом человека, и новая капча решается как обычно.
test('человек отправил свой текст до ответа сервиса: окно не ставится', async t => {
  const ctx = await load(t);
  await ctx.deliver('task-update', { state: 'submitted' });
  ctx.$('field').value = 'моё';
  ctx.$('field').dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
  assert.deepEqual(ctx.sent, ['моё']);
  await ctx.redraw();
  assert.equal(ctx.requests.length, 2);
});
