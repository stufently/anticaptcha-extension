import assert from 'node:assert/strict';
import test from 'node:test';
import { MSG, PROTOCOL_VERSION, STORAGE_KEYS, TASK_TYPES } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';

test('background configuration boundaries', async t => {
  let receive;
  const runtime = {
    id: 'test',
    getURL: path => 'chrome-extension://test/' + path,
    onMessage: { addListener(fn) { receive = fn; } },
  };
  const secret = crypto.randomUUID();
  const config = { api_key: secret, api_base_url: 'https://example.invalid' };
  const local = { get: async () => ({ [STORAGE_KEYS.CONFIG]: config }) };
  const previous = globalThis.chrome;
  t.after(() => {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  });
  const toTab = [];
  const tabs = {
    get: async id => { if (id === 4) return { id, url: 'https://page.example/login' }; if (id === 5) return { id }; throw new Error('No tab'); },
    sendMessage: async (...args) => { toTab.push(args); },
  };
  globalThis.chrome = { runtime, storage: { local }, tabs };
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const { registerHandlers } = await import('../../src/background/messages.js');
  const images = { loaded: [], enqueued: [], known: null, result: { ok: true, image: 'QUJD' } };
  const reports = [];
  const owner = { task: {}, restored: false };
  registerHandlers({
    queue: {
      start: async () => { owner.restored = true; },
      snapshot: () => ({ tasks: owner.restored ? [{ taskId: 7 }] : [] }),
      admit: () => ({ refused: null, signal: new AbortController().signal }),
      release: () => {},
      peek: async () => images.known,
      enqueue: async request => { images.enqueued.push(request); return { ok: true, task: {} }; },
      report: async (...args) => { reports.push(args); return owner.task; },
      depart: async () => owner.task,
    },
    apiClient: { health: async () => ({ ok: true }) },
    loadImage: async (...args) => { images.loaded.push(args); return images.result; },
  });
  const popup = { id: runtime.id, url: runtime.getURL('popup.html') };
  const options = { id: runtime.id, url: runtime.getURL('options.html') };
  const envelope = type => ({ v: PROTOCOL_VERSION, type, payload: {} });
  // get-state отдаёт снимок очереди, а настройки лежат в его config; get-config
  // плоский. Публичную часть и проверяем на отсутствие ключа.
  const publicPart = response => response.config ?? response;
  await t.test('reject foreign sender and unauthorized settings access', () => {
    assert.equal(receive(envelope(MSG.GET_STATE), { ...popup, id: 'other' }, assert.fail), false);
    assert.equal(receive(envelope(MSG.SET_CONFIG), popup, assert.fail), false);
    assert.equal(receive(envelope(MSG.GET_CONFIG), popup, assert.fail), false);
  });
  await t.test('image_text: картинку берём после всех гейтов, задачу — после картинки', async () => {
    const sender = { id: runtime.id, url: 'https://page.example/', frameId: 0, tab: { id: 4, url: 'https://page.example/' } };
    const image = { kind: 'url', url: 'https://page.example/c.png' };
    const detect = () => new Promise(resolve => {
      // origin и href в тексте сообщения — чужие: фон обязан взять адрес у браузера.
      receive({ ...envelope(MSG.WIDGET_DETECTED), payload: { type: TASK_TYPES.IMAGE_TEXT, widgetUid: 'u',
        generation: 'doc-a', origin: 'https://evil.example', href: 'https://evil.example/', image } }, sender, resolve);
    });
    for (const gate of [{ enabled: false }, { auto_solve: false }, { host_blocklist: ['page.example'] }, { api_key: '' }]) {
      const saved = { ...config };
      Object.assign(config, gate);
      assert.equal((await detect()).ok, false, JSON.stringify(gate));
      for (const key of Object.keys(gate)) delete config[key];
      Object.assign(config, saved);
    }
    images.known = { ok: true, task: { taskId: 1 } };
    assert.deepEqual(await detect(), images.known);
    assert.deepEqual([images.loaded, images.enqueued], [[], []], 'ни fetch, ни задачи');
    images.known = null;
    images.result = { ok: false, error: 'нет картинки', needsCapture: true };
    assert.deepEqual(await detect(), images.result);
    assert.deepEqual(images.enqueued, [], 'без байтов задача не создаётся');
    images.result = { ok: true, image: 'QUJD' };
    assert.equal((await detect()).ok, true);
    const [source, { signal, ...tab }] = images.loaded.at(-1);
    assert.deepEqual([source, tab],
      [image, { id: 4, frameId: 0, widgetUid: 'u', generation: 'doc-a', origin: 'https://page.example' }]);
    assert.ok(signal instanceof AbortSignal, 'загрузку можно оборвать');
    assert.deepEqual(images.enqueued.map(request => [request.inputData, request.generation]), [[{ image: 'QUJD' }, 'doc-a']]);
  });
  // Белый список — про автоматику: хост вкладки кнопку не ограничивает. Чёрный список запрещает и её.
  await t.test('«Решить сейчас»: вкладку останавливает чёрный список, а не белый', async () => {
    const solve = tabId => new Promise(resolve => {
      receive({ ...envelope(MSG.SOLVE_REQUEST), payload: { tabId } }, popup, resolve);
    });
    for (const [name, host_allowlist, tabId, ok, error, host_blocklist = []] of [
      ['хост в белом списке', ['page.example'], 4, true], ['хоста в белом списке нет', ['other.example'], 4, true],
      ['хост в чёрном списке', [], 4, false, REASON.HOST_EXCLUDED, ['page.example']],
      ['списки пусты', [], 4, true], ['вкладка закрыта', ['page.example'], 6, false, REASON.TAB_CLOSED],
      ['служебная страница', ['page.example'], 5, false, REASON.NO_CONTENT], ['вкладка не названа', [], undefined, false, REASON.TAB_MISSING],
    ]) {
      toTab.length = 0;
      Object.assign(config, { host_allowlist, host_blocklist });
      const reply = await solve(tabId);
      assert.deepEqual([reply.ok, reply.error], [ok, error], name);
      assert.deepEqual(toTab.map(([id, { type }]) => [id, type]), ok ? [[4, MSG.SOLVE_REQUEST]] : [], name);
    }
    delete config.host_allowlist;
    delete config.host_blocklist;
  });
  // Content на solve-request не отвечает, поэтому ok здесь — только факт доставки, а не начало решения.
  await t.test('«Решить сейчас»: ok — сообщение доставлено, получателя нет — отказ', async t => {
    for (const [name, deliver, expected] of [
      ['доставлено без ответа', async () => undefined, { ok: true }],
      ['получателя нет', async () => { throw new Error('no receiver'); }, { ok: false, error: REASON.NO_CONTENT }],
    ]) {
      const { mock } = t.mock.method(tabs, 'sendMessage', deliver);
      const reply = await new Promise(resolve => {
        receive({ ...envelope(MSG.SOLVE_REQUEST), payload: { tabId: 4 } }, popup, resolve);
      });
      assert.deepEqual([reply, mock.callCount()], [expected, 1], name);
      mock.restore();
    }
  });
  await t.test('причина из content проходит в очередь, только если она из словаря', async () => {
    const sender = { id: runtime.id, url: 'https://page.example/', frameId: 0, tab: { id: 4, url: 'https://page.example/' } };
    for (const [error, stored] of [['callback failed: TK.private', 'bridge_error'], ['callback_threw', 'callback_threw'],
      [REASON.IMAGE_TYPED, REASON.IMAGE_TYPED], [null, null]]) {
      await new Promise(resolve => {
        receive({ ...envelope(MSG.INJECT_RESULT),
          payload: { widgetUid: 'u', generation: 'doc-a', taskId: 7, state: 'failed', error } }, sender, resolve);
      });
      assert.deepEqual(reports.at(-1), [{ tabId: 4, frameId: 0, widgetUid: 'u', generation: 'doc-a', taskId: 7 }, 'failed', stored]);
    }
  });
  await t.test('отчёт и уход формы: ответ — задача очереди или отказ, если её нет', async () => {
    const sender = { id: runtime.id, url: 'https://page.example/', frameId: 0, tab: { id: 4, url: 'https://page.example/' } };
    for (const type of [MSG.INJECT_RESULT, MSG.SUBMITTED]) {
      for (const [task, reply] of [[{ taskId: 7 }, { ok: true, task: { taskId: 7 } }], [null, { ok: false, error: REASON.NO_TASK }]]) {
        owner.task = task;
        assert.deepEqual(await new Promise(resolve => { receive(envelope(type), sender, resolve); }), reply, type);
      }
    }
  });
  await t.test('popup сразу после пробуждения воркера видит восстановленные задачи', async () => {
    owner.restored = false;
    const { snapshot } = await new Promise(resolve => { receive(envelope(MSG.GET_STATE), popup, resolve); });
    assert.deepEqual(snapshot.tasks, [{ taskId: 7 }]);
  });
  // Настоящая очередь: отказ по билету обязан сработать на каждом ожидании, а не только у заглушки.
  await t.test('вкладку закрыли посреди приёма картинки: отказ, ни лишней загрузки, ни платного запроса', async t => {
    const { createQueue } = await import('../../src/background/queue.js');
    const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(setImmediate); };
    const { get } = local;
    t.after(() => { local.get = get; });
    for (const [stage, peeks, loads, posts] of [
      ['настройки роутера', 0, 0, 0], ['настройки peek', 1, 0, 0], ['загрузка', 1, 1, 0], ['настройки enqueue', 1, 1, 0],
      ['не закрывали', 1, 1, 1],
    ]) {
      const seen = { peeks: 0, loads: 0, posts: 0 };
      let resume;
      const pass = async name => { if (name === stage) await new Promise(resolve => { resume = resolve; }); };
      local.get = async () => { await pass('настройки роутера'); return get(); };
      let step = 'настройки peek';
      const queue = createQueue({ store: { load: async () => null, save: async () => {} }, sendToTab() {},
        getConfig: async () => { await pass(step); return {}; },
        apiClient: { createTask: async () => { seen.posts += 1; return { ok: true, taskId: 7, status: 'failed' }; } } });
      registerHandlers({
        queue: { ...queue, peek: request => { seen.peeks += 1; return queue.peek(request); } },
        loadImage: async (source, { signal }) => {
          seen.loads += 1;
          await pass('загрузка');
          step = 'настройки enqueue';
          // Так выглядит обрыв настоящей загрузки: обычный отказ с просьбой о снимке.
          return signal.aborted ? { ok: false, error: REASON.IMAGE_FETCH, needsCapture: true } : { ok: true, image: 'QUJD' };
        },
      });
      const reply = new Promise(resolve => {
        receive({ ...envelope(MSG.WIDGET_DETECTED), payload: { type: TASK_TYPES.IMAGE_TEXT, widgetUid: 'u', generation: 'doc-a' } },
          { id: runtime.id, url: 'https://page.example/', frameId: 0, tab: { id: 4, url: 'https://page.example/' } }, resolve);
      });
      await settle();
      if (resume) {
        await queue.abandonTab(4);
        resume();
      }
      const { ok, error } = await reply;
      await new Promise(resolve => setTimeout(resolve, 5)); // POST ушёл бы следующим же таймером
      assert.deepEqual([ok, error], posts ? [true, undefined] : [false, REASON.TAB_CLOSED], stage);
      assert.deepEqual(seen, { peeks, loads, posts }, stage);
    }
  });
  for (const [type, sender] of [[MSG.GET_STATE, popup], [MSG.GET_CONFIG, options]]) {
    await t.test(type + ' omits credentials', async () => {
      const read = () => new Promise(resolve => {
        assert.equal(receive(envelope(type), sender, resolve), true);
      });
      config.api_base_url = 'https://example.invalid';
      const response = await read();
      assert.equal(publicPart(response).hasKey, true);
      assert.equal(publicPart(response).api_base_url, config.api_base_url);
      assert.equal(JSON.stringify(response).includes(secret), false);
      for (const suffix of [secret, secret.replace('-', '%2D'), '%ZZ']) {
        config.api_base_url = 'https://example.invalid/' + suffix;
        const hidden = await read();
        assert.equal(publicPart(hidden).api_base_url, '');
        assert.equal(JSON.stringify(hidden).includes(secret), false);
      }
    });
  }
});
