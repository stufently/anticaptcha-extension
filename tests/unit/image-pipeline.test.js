// Настоящие фон (index.js: роутер, загрузчик, очередь, клиент API) и content.js в одном процессе.
// Подставные только браузер и HTTP — форма ответов сервиса здесь та же, что в docs/API.md.
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createApiClient } from '../../src/background/api-client.js';
import { createImageLoader } from '../../src/background/image-loader.js';
import { createQueue } from '../../src/background/queue.js';
import { relayEvents } from '../../src/page/event-relay.js';
import { IMAGE_SOURCE, STORAGE_KEYS, TASK_TYPES, TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';

const API = 'https://anticaptcha.example.com';
const PAGE = 'https://page.example/login';
const TAB = 4;
const PNG_10 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAK', 'base64'); // заголовок PNG 10×10
const flush = async () => { for (let i = 0; i < 30; i += 1) await new Promise(setImmediate); };
const area = data => ({
  get: async () => structuredClone(data), set: async value => { Object.assign(data, structuredClone(value)); },
});

function emitter() {
  const fns = [];
  return { fns, addListener: fn => fns.push(fn) };
}

// Канал сообщений как в браузере: ответ приходит через sendResponse, молчание — undefined.
const ask = (listener, message, sender) => new Promise(resolve => {
  if (listener(structuredClone(message), sender, resolve) !== true) resolve(undefined);
});

test('картинка → задача → опрос: отказ сервиса и ответ доходят до страницы', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const http = [];
  const toPage = [];
  const replies = [];
  let pageListener;
  const listeners = emitter();
  const navigation = { onCommitted: emitter(), onCompleted: emitter(), onHistoryStateUpdated: emitter(), onReferenceFragmentUpdated: emitter() };
  globalThis.chrome = {
    runtime: {
      id: 'ext', getURL: path => `chrome-extension://ext/${path}`, getManifest: () => ({ version: '0.1.0' }),
      onMessage: listeners,
      sendMessage: message => ask(background, message, { id: 'ext', url: PAGE, frameId: 0, tab: { id: TAB, url: PAGE } }),
    },
    storage: { local: area({ [STORAGE_KEYS.CONFIG]: { api_key: 'k', api_base_url: API } }), session: area({}), onChanged: emitter() },
    tabs: {
      onRemoved: emitter(), get: async () => ({ id: TAB, active: true, windowId: 1, url: PAGE }),
      sendMessage: (tabId, message) => { toPage.push(message); return ask(pageListener, message, { id: 'ext' }); },
    },
    webNavigation: navigation,
  };
  t.mock.method(globalThis, 'fetch', async (url, { method = 'GET' } = {}) => {
    if (String(url).startsWith('chrome-extension:')) return Response.json({}); // baked-конфиг
    if (!String(url).startsWith(API)) return new Response(PNG_10);
    http.push(`${method} ${String(url).slice(API.length)}`);
    return Response.json(replies.shift());
  });
  globalThis.createImageBitmap = async () => ({ width: 200, height: 70, close() {} });
  globalThis.OffscreenCanvas = class {
    getContext() { return { fillRect() {}, drawImage() {} }; }
    async convertToBlob() { return new Blob(['jpeg']); }
  };
  await import('../../src/background/index.js');
  const [background] = listeners.fns;

  async function open(name, answers, waits = [0, 0, TIMING.POLL_BASE_MS, 60_000]) {
    http.length = 0;
    toPage.length = 0;
    replies.push(...answers);
    const { window: win } = new JSDOM('<form><img src="/captcha.php"><input name="code"><button type="submit">go</button></form>',
      { url: PAGE, virtualConsole: new VirtualConsole() });
    for (const key of ['window', 'document', 'Event', 'CustomEvent', 'HTMLFormElement', 'MutationObserver']) {
      globalThis[key] = key === 'window' ? win : win[key];
    }
    win.requestAnimationFrame = fn => setTimeout(fn, 0); // jsdom кадров не рисует
    relayEvents(win); // события страницы создаёт мост
    const events = [];
    for (const type of ['status', 'solved', 'failed']) {
      win.addEventListener(`anticaptcha:${type}`, ({ detail }) => events.push({ ...detail, event: type }));
    }
    await import(`../../src/content/content.js?${name}`);
    pageListener = listeners.fns.at(-1);
    for (const wait of waits) {
      await flush();
      t.mock.timers.tick(wait);
    }
    await flush();
    t.after(() => win.close());
    return { win, events, image: win.document.querySelector('img'), field: win.document.querySelector('input'),
      states: events.filter(({ event }) => event === 'status').map(event => event.state) };
  }

  const refused = await open('failed', [
    { task_id: 7, status: 'pending' }, { task_id: 7, status: 'failed', error: 'OCR failed' }]);
  assert.deepEqual(http, ['POST /api/v1/task', 'GET /api/v1/task/7'], 'ни повторного POST, ни опроса после отказа');
  assert.deepEqual(toPage.map(({ type, payload }) => [type, payload.state, payload.taskId]), [
    ['task-update', 'queued', null], ['task-update', 'submitted', 7],
    ['task-update', 'polling', 7], ['task-update', 'failed', 7]], 'token-deliver нет, номер — число');
  assert.deepEqual(refused.states, ['detected', 'queued', 'submitted', 'polling', 'failed']);
  const failed = refused.events.filter(({ event }) => event === 'failed');
  assert.deepEqual(failed.map(event => event.taskId), [7]);
  assert.ok(failed[0].error);
  assert.equal(refused.image.getAttribute('data-anticaptcha-state'), 'failed');
  assert.equal(refused.image.getAttribute('data-anticaptcha-error'), failed[0].error);
  assert.equal(refused.win.document.documentElement.getAttribute('data-anticaptcha-status'), 'failed');
  assert.equal(refused.field.value, '');

  assert.match(refused.image.getAttribute('data-anticaptcha-error'), /не смог решить/);

  const navigate = async (...names) => {
    for (const name of names) for (const fn of navigation[name].fns) fn({ tabId: TAB, frameId: 0, timeStamp: Date.now() });
    await flush();
    t.mock.timers.tick(1);
    await flush();
  };
  // Сервис «решил», а текста не дал: для пользователя это тот же отказ, а не ошибка запроса.
  await navigate('onCommitted');
  const empty = await open('empty', [
    { task_id: 9, status: 'pending' }, { task_id: 9, status: 'solved', result: { text: '' } }]);
  assert.deepEqual(http, ['POST /api/v1/task', 'GET /api/v1/task/9']);
  assert.equal(toPage.some(({ type }) => type === 'token-deliver'), false);
  assert.match(empty.image.getAttribute('data-anticaptcha-error'), /не смог решить/);
  assert.equal(empty.field.value, '');

  // Новый документ в той же вкладке.
  await navigate('onCommitted');
  // После ответа: кадр, submit_delay_ms, вопрос мосту (его здесь нет) — и форма уходит.
  const solved = await open('solved', [
    { task_id: 8, status: 'pending' }, { task_id: 8, status: 'solved', result: { text: 'AB12' } }],
  [0, 0, TIMING.POLL_BASE_MS, 1, 1000, TIMING.BRIDGE_ACK_MS]);
  assert.equal(solved.image.getAttribute('data-anticaptcha-state'), 'injected', 'форма ушла, навигации ещё нет');
  await navigate('onCommitted', 'onCompleted');
  const delivered = toPage.filter(({ type }) => type === 'token-deliver').map(({ payload }) => payload);
  assert.deepEqual(delivered.map(({ taskId, text }) => [taskId, text]), [[8, 'AB12']], 'целое число сервиса');
  assert.equal(solved.field.value, 'AB12');
  assert.deepEqual(solved.events.filter(({ event }) => event === 'solved').map(event => [event.taskId, event.submitted]), [[8, true]]);
});

// Снимок → очередь → POST. Журнал общий: важен порядок вызовов, а не только их число.
test('снимок вкладки: активность сверяем вплотную к кадру, чужая вкладка до сервиса не доходит', async () => {
  const shot = `data:image/png;base64,${PNG_10.toString('base64')}`;
  const place = { rect: { x: 0, y: 0, width: 10, height: 10 }, dpr: 1, covered: false };
  const whole = ['вкладка', 'вкладка', 'кадр', 'вкладка', 'место', 'вкладка', 'POST'];
  for (const [name, { active = [], during = () => {} }, ops] of [
    ['вкладка на месте', {}, whole],
    ['ушли до кадра', { active: [true, false] }, ['вкладка', 'вкладка']],
    // Обе сверки видят вкладку на месте: переключение туда и обратно заметно только по событию.
    ['ушли и вернулись во время кадра', { during: switched => { switched(9); switched(TAB); } },
      ['вкладка', 'вкладка', 'кадр', 'вкладка', 'место']],
  ]) {
    const seen = [];
    const activated = new Set();
    const states = [...active];
    const tabs = {
      onActivated: { addListener: fn => activated.add(fn), removeListener: fn => activated.delete(fn) },
      get: async () => { seen.push('вкладка'); return { id: TAB, active: states.shift() ?? true, windowId: 1, url: PAGE }; },
      captureVisibleTab: async () => {
        seen.push('кадр');
        during(tabId => activated.forEach(fn => fn({ tabId, windowId: 1 })));
        return shot;
      },
      sendMessage: async () => { seen.push('место'); return { ok: true, ...place }; },
    };
    const getConfig = async () => ({ api_key: 'k', api_base_url: API });
    const load = createImageLoader({ tabs, getConfig, decode: async () => ({ width: 10, height: 10, close() {} }),
      encode: async () => new Blob(['jpeg']) });
    const queue = createQueue({ getConfig, sendToTab() {}, store: { load: async () => null, save: async () => {} },
      apiClient: createApiClient({ getConfig, fetchImpl: async () => { seen.push('POST'); return Response.json({ task_id: 7, status: 'failed' }); } }) });
    const ref = { tabId: TAB, frameId: 0, widgetUid: 'u', generation: 'doc-a', type: TASK_TYPES.IMAGE_TEXT, href: PAGE };
    const image = await load({ kind: IMAGE_SOURCE.CAPTURE, ...place }, { id: TAB, frameId: 0, widgetUid: 'u' });
    if (image.ok) await queue.enqueue({ ...ref, inputData: { image: image.image } });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(seen, ops, name);
    assert.equal(image.error, ops === whole ? undefined : REASON.CAPTURE_TAB, name);
    assert.equal(activated.size, 0, `${name}: подписка снята`);
  }
});
