import assert from 'node:assert/strict';
import test from 'node:test';
import { MSG, PROTOCOL_VERSION, STATE, STORAGE_KEYS, TASK_TYPES } from '../../src/shared/constants.js';

const PAGE = 'https://page.example/login';
const PNG_10 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAK', 'base64'); // заголовок PNG 10×10
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(setImmediate); };
const until = async check => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise(r => setTimeout(r, 5)); };

function event() {
  const fns = [];
  return { addListener: fn => fns.push(fn), emit: (...args) => fns.map(fn => fn(...args)) };
}

// Все события webNavigation в Chrome и Firefox (MDN browser-compat-data), своим списком: сверка с
// константой кода пропустила бы опечатку в ней самой.
const WEB_NAVIGATION = ['onBeforeNavigate', 'onCommitted', 'onCompleted', 'onCreatedNavigationTarget',
  'onDOMContentLoaded', 'onErrorOccurred', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated', 'onTabReplaced'];

// Строгая заглушка: обращение к несуществующему событию падает, а не тонет в ?.
const strictNavigation = () => new Proxy(Object.fromEntries(WEB_NAVIGATION.map(name => [name, event()])), {
  get(target, name) {
    if (!Object.hasOwn(target, name)) throw new TypeError(`webNavigation.${String(name)} не существует`);
    return target[name];
  },
});

// Настоящий index.js поверх подставного browser API: проверяется именно подписка и её порядок.
test('смена документа отбирает задачу у прежней страницы', async t => {
  const area = data => ({ get: async () => structuredClone(data), set: async value => { Object.assign(data, structuredClone(value)); } });
  const events = { message: event(), removed: event() };
  const navigation = strictNavigation();
  const toTab = [];
  const config = { api_key: 'k', api_base_url: 'https://anticaptcha.example.com' };
  const posts = [];
  let picture;
  let solution = null;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) === `${PAGE}/c.png`) {
      return new Promise((resolve, reject) => {
        picture = { resolve, signal: options.signal };
        options.signal.addEventListener('abort', () => reject(options.signal.reason));
      });
    }
    if (options?.method !== 'POST') return Response.json({ status: 'pending' });
    posts.push(JSON.parse(options.body).type);
    return Response.json({ task_id: posts.length, status: 'pending', ...solution });
  });
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: path => `chrome-extension://ext/${path}`, onMessage: events.message },
    storage: { local: area({ [STORAGE_KEYS.CONFIG]: config }), session: area({}), onChanged: event() },
    tabs: { onRemoved: events.removed, sendMessage: async (...args) => { toTab.push(args); return { ok: true }; }, get: async () => ({}) },
    webNavigation: navigation,
  };
  // Окно после ухода формы длится 15 с: ждать его незачем, а процесс таймер держал бы.
  const { setTimeout: start } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = start(fn, ms, ...args);
    return ms > 1000 ? timer.unref() : timer;
  });
  await import('../../src/background/index.js');
  t.after(() => events.removed.emit(4)); // иначе таймер опроса держит процесс и после падения
  await settle();
  // Документ прежний, разметка могла смениться: просим content пересканировать этот фрейм.
  for (const name of ['onHistoryStateUpdated', 'onReferenceFragmentUpdated']) {
    toTab.length = 0;
    navigation[name].emit({ tabId: 9, frameId: 3 });
    assert.deepEqual(toTab, [[9, { v: PROTOCOL_VERSION, type: MSG.RESYNC, payload: {} }, { frameId: 3 }]], name);
  }
  const sender = { id: 'ext', url: PAGE, frameId: 0, tab: { id: 4, url: PAGE } };
  const detect = payload => new Promise(resolve => {
    events.message.emit({ v: PROTOCOL_VERSION, type: MSG.WIDGET_DETECTED, payload: { href: PAGE, ...payload } }, sender, resolve);
  });
  const commit = async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
    navigation.onCommitted.emit({ tabId: 4, frameId: 0, timeStamp: Date.now() });
    await new Promise(resolve => setTimeout(resolve, 5));
  };
  const widget = { type: TASK_TYPES.TURNSTILE, widgetUid: 'turnstile:key:0-0', siteKey: 'key' };
  await detect(widget);
  await until(() => posts.length === 1);
  await settle();
  assert.equal((await detect(widget)).task.taskId, 1, 'тот же документ получает свою задачу');
  await commit();
  assert.equal((await detect(widget)).task.taskId, null, 'страница B с тем же uid — новая задача');
  await until(() => posts.length === 2);
  assert.equal(posts.length, 2);

  globalThis.createImageBitmap = async () => ({ width: 10, height: 10, close() {} });
  globalThis.OffscreenCanvas = class {
    getContext() { return { fillRect() {}, drawImage() {} }; }
    async convertToBlob() { return new Blob(['jpeg']); }
  };
  t.after(() => { delete globalThis.createImageBitmap; delete globalThis.OffscreenCanvas; });
  // Картинка ещё качается, а страницы уже нет: загрузку обрываем, кредит не тратим.
  for (const [name, leave, reason] of [
    ['во фрейме новый документ', commit, /сменилась/],
    ['вкладку закрыли', () => { events.removed.emit(4); }, /закрыта/],
  ]) {
    picture = null;
    const before = posts.length;
    const late = detect({ type: TASK_TYPES.IMAGE_TEXT, widgetUid: 'image_text:code:0-0', image: { kind: 'url', url: `${PAGE}/c.png` } });
    await until(() => picture);
    await leave();
    const { aborted } = picture.signal;
    picture.resolve(new Response(PNG_10));
    const { ok, error } = await late;
    await new Promise(resolve => setTimeout(resolve, 20)); // POST ушёл бы следующим же таймером
    assert.deepEqual({ ok, aborted, posts: posts.length - before }, { ok: false, aborted: true, posts: 0 }, name);
    assert.match(error, reason, name);
  }

  // Ответ вписан. Проход доказывает только цепочка: форма ушла → фрейм сменил документ → тот загрузился.
  solution = { status: 'solved', result: { token: 'TK' } };
  const send = (type, payload, from = sender) => new Promise(resolve => {
    events.message.emit({ v: PROTOCOL_VERSION, type, payload }, from, resolve);
  });
  const act = {
    ушла: ref => send(MSG.SUBMITTED, ref),
    сменился: commit,
    загрузился: () => { navigation.onCompleted.emit({ tabId: 4, frameId: 0, timeStamp: Date.now() }); },
  };
  for (const [steps, states] of [
    [['ушла', 'сменился', 'загрузился'], [STATE.PAGE_PASSED]],
    [['ушла', 'загрузился'], [STATE.INJECTED]], // ответ 204: документ прежний
    [['сменился', 'загрузился'], []], // ушёл пользователь, а не форма
    [['ушла', 'сменился', 'сменился', 'загрузился'], [STATE.INJECTED]], // загрузился уже другой документ
  ]) {
    events.removed.emit(4);
    toTab.length = 0;
    const generation = steps.join();
    await detect({ ...widget, generation });
    await until(() => toTab.some(([, { type }]) => type === MSG.TOKEN_DELIVER));
    await settle();
    const ref = { widgetUid: widget.widgetUid, generation, taskId: posts.length };
    assert.equal((await send(MSG.INJECT_RESULT, { ...ref, state: STATE.INJECTED })).ok, true);
    for (const step of steps) await act[step](ref);
    await settle();
    const { snapshot } = await send(MSG.GET_STATE, {}, { id: 'ext', url: 'chrome-extension://ext/popup.html' });
    assert.deepEqual(snapshot.tasks.map(task => task.state), states, generation);
  }
});
