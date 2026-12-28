import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { API_STATUS, createApiClient } from '../../src/background/api-client.js';
import { createQueue } from '../../src/background/queue.js';
import { createTaskStore } from '../../src/background/task-store.js';
import { LIMITS, MSG, PROTOCOL_VERSION, STATE as S, STORAGE_KEYS, TASK_TYPES, TIMING } from '../../src/shared/constants.js';
import { DEFAULTS, resolveConfig } from '../../src/shared/config.js';
import { logEvent } from '../../src/shared/log.js';
import { REASON } from '../../src/shared/reasons.js';

const request = { tabId: 1, frameId: 2, widgetUid: 'demo', generation: 'doc-a', type: TASK_TYPES.HCAPTCHA,
  siteKey: 'example', href: 'https://example.com/login?private=42#fragment' };
const token = 'long-private-response';
const pending = { status: API_STATUS.PENDING, task_id: 7 };
const solved = { status: S.SOLVED, task_id: 7, result: { token } };

function memory() {
  const data = {};
  return { data, get: async () => structuredClone(data),
    set: async value => Object.assign(data, structuredClone(value)),
    remove: async key => { delete data[key]; } };
}

function setup(t, replies = [], options = {}, session = memory()) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const calls = [], sent = [], local = memory(), tab = { reply: () => ({ ok: true }) };
  const config = { api_base_url: 'https://anticaptcha.example.com', api_key: 'private-key', ...options };
  const getConfig = () => config;
  const log = entry => logEvent(entry, local);
  const apiClient = createApiClient({ getConfig, log, fetchImpl: (url, opts) => {
    calls.push({ time: Date.now(), url, method: opts.method, body: opts.body,
      authorization: opts.headers.Authorization });
    const reply = replies.shift() ?? pending;
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'number') return new Response(null, { status: reply });
    if (typeof reply === 'function') return reply();
    return Response.json(reply);
  } });
  const store = createTaskStore(session);
  // Таймеры умирают вместе с воркером: иначе прежняя очередь убирала бы хранилище за новую.
  let current;
  const spawn = deps => {
    const worker = current = {};
    const timers = { clearTimeout: id => clearTimeout(id),
      setTimeout: (fn, ms) => setTimeout(() => { if (current === worker) fn(); }, ms) };
    return createQueue({ apiClient, getConfig, timers, ...deps });
  };
  const queue = spawn({ store, log, sendToTab: (...args) => {
    sent.push(args);
    return args[1].type === MSG.TOKEN_DELIVER ? tab.reply() : undefined;
  } });
  async function advance(ms) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  // Воркер уснул и проснулся: новая очередь на том же storage.session, прочитать его она ещё не успела.
  const wake = () => {
    const next = spawn({ store: createTaskStore(session), sendToTab: () => {} });
    next.start().catch(() => {}); // так же поступает index.js
    return next;
  };
  return { queue, calls, sent, tab, advance, session, local, store, wake, config, first: () => queue.snapshot().tasks[0] };
}
const posts = calls => calls.filter(call => call.method === 'POST').length;

test('duplicate enqueue, serial POST, frame delivery and log_ring redaction', async t => {
  const { queue, calls, sent, advance, session, local, first } = setup(t, [pending, solved], { send_full_url: true });
  const seen = [];
  queue.onToken(task => seen.push(task));
  await Promise.all([queue.enqueue(request), queue.enqueue(request), queue.enqueue({ ...request, tabId: 2 })]);
  await advance(0);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].body).input_data,
    { site_key: request.siteKey, page_url: request.href, render_mode: DEFAULTS.render_mode });
  assert.equal((await queue.enqueue(request)).task.taskId, 7);
  assert.equal(queue.snapshot().tasks.length, 2);
  await advance(1500);
  assert.equal(first().state, S.TOKEN_READY);
  const toTab = sent.filter(([tabId]) => tabId === request.tabId);
  assert.deepEqual(toTab.filter(([, m]) => m.type === MSG.TOKEN_DELIVER),
    [[1, { v: PROTOCOL_VERSION, type: MSG.TOKEN_DELIVER,
      payload: { widgetUid: request.widgetUid, generation: 'doc-a', taskId: 7, token, type: request.type } }, { frameId: 2 }]]);
  assert.ok(toTab.every(([, m]) => m.payload.generation === 'doc-a'), 'поколение несёт каждое сообщение');
  assert.deepEqual(toTab.filter(([, m]) => m.type === MSG.TASK_UPDATE).map(([, m]) => m.payload.state),
    [S.QUEUED, S.SUBMITTED, S.POLLING, S.TOKEN_READY]);
  assert.equal(seen.length, 1);
  assert.ok(local.data[STORAGE_KEYS.LOG_RING].length);
  for (const target of [local.data[STORAGE_KEYS.LOG_RING], session.data, queue.snapshot(), seen]) {
    for (const value of ['private-key', token, '?private', '#fragment']) {
      assert.ok(!JSON.stringify(target).includes(value));
    }
  }
  await advance(0);
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'POST']);
});

const timedOut = Object.assign(new Error('aborted'), { name: 'AbortError' });
// 200 дошёл, а тело оборвалось: сервис запрос уже принял.
const cutBody = () => new Response(new ReadableStream({ start: body => body.error(new TypeError('cut')) }));
const backoff = [1500, 3000, 6000];
// Ключа идемпотентности нет: повторный POST после любого ответа или таймаута мог бы оплатить вторую задачу.
for (const [method, name, reply, delays, state, reason] of [
  ['POST', '401', 401, [], S.FAILED, REASON.UNAUTHORIZED], ['POST', '418', 418, [], S.FAILED, REASON.REQUEST_FAILED],
  ['POST', '429', 429, [10000], S.FAILED, REASON.QUOTA],
  ['POST', 'обрыв до ответа', new TypeError(), backoff, S.FAILED, REASON.NO_ANSWER],
  ['POST', 'таймаут', timedOut, [], S.UNKNOWN, REASON.INTERRUPTED], ['POST', '503', 503, [], S.UNKNOWN, REASON.INTERRUPTED],
  ['POST', '200 с оборванным телом', cutBody, [], S.UNKNOWN, REASON.INTERRUPTED],
  ['POST', '200 с битым JSON', () => new Response('{'), [], S.FAILED, REASON.BAD_RESPONSE],
  ['GET', '503', 503, backoff, S.FAILED, REASON.NO_ANSWER], ['GET', 'обрыв до ответа', new TypeError(), backoff, S.FAILED, REASON.NO_ANSWER],
  ['GET', 'таймаут', timedOut, backoff, S.FAILED, REASON.NO_ANSWER], ['GET', '200 с оборванным телом', cutBody, backoff, S.FAILED, REASON.NO_ANSWER],
]) {
  test(`повторы ${method}: ${name}`, async t => {
    const { queue, calls, advance, first } = setup(t, [...(method === 'GET' ? [pending] : []), ...Array(5).fill(reply)]);
    const sent = () => calls.filter(call => call.method === method).length;
    await queue.enqueue(request);
    await advance(0);
    if (method === 'GET') await advance(TIMING.POLL_BASE_MS);
    for (const [i, delay] of delays.entries()) {
      await advance(delay - 1);
      assert.equal(sent(), i + 1);
      await advance(1);
    }
    await advance(60000);
    assert.deepEqual([sent(), posts(calls), first().state, first().error],
      [delays.length + 1, method === 'POST' ? delays.length + 1 : 1, state, reason]);
  });
}

const picture = { tabId: 1, widgetUid: 'image_text:code:0-0', generation: 'doc-a', type: TASK_TYPES.IMAGE_TEXT, inputData: { image: 'QUJD' },
  href: 'https://example.com/login?try=1', place: 'code|body>form>img|0' };
const read = { status: S.SOLVED, task_id: 7, result: { text: 'AB12' } };
const report = (queue, ref, ...rest) => queue.report({ ...ref, taskId: 7 }, ...rest);

// Ответ вписан, форма ушла, во фрейме загрузился новый документ.
async function pass(queue, ref) {
  await leave(queue, ref);
  await queue.completeFrame({ tabId: ref.tabId, frameId: ref.frameId });
}

// То же без завершённой загрузки: новый документ уже спрашивает, onCompleted ещё впереди.
async function leave(queue, ref) {
  await report(queue, ref, S.INJECTED);
  await queue.depart({ ...ref, taskId: 7 });
  await queue.abandonFrame({ tabId: ref.tabId, frameId: ref.frameId, at: Date.now() });
}

// Живой случай: HTTP 200 и solved с пустым текстом показывали как «Ошибка запроса к сервису».
test('HTTP 200 без решения и с чужой формой ответа — разные причины', async t => {
  const answer = fields => ({ status: S.SOLVED, task_id: 7, ...fields });
  for (const [name, ref, reply, reason] of [
    ['сервис отказал', picture, { status: S.FAILED, task_id: 7, error: 'OCR' }, /не смог решить/],
    ['пустой текст', picture, answer({ result: { text: '' } }), /не смог решить/],
    ['пробелы', picture, answer({ result: { text: ' ' } }), /не смог решить/],
    ['текста нет', picture, answer({ result: {} }), /не смог решить/],
    ['результата нет', picture, answer({}), /не смог решить/],
    ['текст не строка', picture, answer({ result: { text: 42 } }), /не смог решить/],
    ['пустой токен', request, answer({ result: { token: '' } }), /не смог решить/],
    ['битый JSON', picture, () => new Response('{'), /некорректный ответ/],
    ['чужой номер', picture, { ...read, task_id: 9 }, /некорректный ответ/],
    ['неизвестный статус', picture, { status: 'done', task_id: 7 }, /некорректный ответ/],
  ]) {
    await t.test(name, async t => {
      const { queue, calls, sent, advance, first } = setup(t, [pending, reply]);
      await queue.enqueue(ref);
      await advance(0);
      await advance(TIMING.POLL_BASE_MS);
      await advance(60_000);
      assert.equal(first().state, S.FAILED);
      assert.match(first().error, reason);
      assert.deepEqual(calls.map(call => call.method), ['POST', 'GET'], 'опрос прекращён');
      assert.equal(sent.some(([, message]) => message.type === MSG.TOKEN_DELIVER), false);
      const last = sent.at(-1)[1];
      assert.deepEqual([last.type, last.payload.state, last.payload.error], [MSG.TASK_UPDATE, S.FAILED, first().error]);
    });
  }
});

test('поздний отчёт прежней задачи текущую не трогает', async t => {
  const second = { ...pending, task_id: 8 };
  const { queue, advance, first, sent } = setup(t, [pending, read, second, second]);
  await queue.enqueue(picture);
  await advance(0);
  await advance(TIMING.POLL_BASE_MS);
  await report(queue, picture, S.INJECTED);
  await queue.enqueue({ ...picture, manual: true }); // OCR ошибся, пользователь нажал «Решить сейчас»
  const announced = sent.length;
  assert.equal(await report(queue, picture, S.FAILED, 'поздний'), null, 'у новой задачи номера ещё нет');
  await advance(0);
  for (const [name, ref] of [
    ['прежний номер', { taskId: 7 }], ['без номера', {}],
    ['чужое поколение', { taskId: 8, generation: 'doc-b' }], ['без поколения', { taskId: 8, generation: undefined }],
  ]) {
    assert.equal(await queue.report({ ...picture, ...ref }, S.FAILED, 'поздний'), null, name);
    assert.equal(await queue.depart({ ...picture, ...ref }), null, name);
    assert.deepEqual([first().taskId, first().state, first().error], [8, S.POLLING, null], name);
  }
  assert.deepEqual(sent.slice(announced).map(([, message]) => message.payload.state), [S.SUBMITTED, S.POLLING]);
  assert.equal((await queue.report({ ...picture, taskId: 8 }, S.FAILED, 'свой')).error, 'свой');
});

test('недопустимый отчёт: ни состояние, ни причина, ни хранилище не меняются', async t => {
  const { queue, advance, first, session } = setup(t, [pending, solved]);
  let writes = 0;
  const { set } = session;
  session.set = value => { writes += 1; return set(value); };
  const refused = async (state, name) => {
    const [before, saved] = [first(), writes];
    assert.equal(await report(queue, request, state, 'чужая причина'), null, name);
    await advance(0);
    assert.deepEqual([first(), writes], [before, saved], name);
  };
  await queue.enqueue(request);
  await advance(0);
  await refused(S.INJECTED_WITH_ERROR, 'ответа ещё нет');
  await advance(TIMING.POLL_BASE_MS);
  assert.equal((await report(queue, request, S.INJECTED)).state, S.INJECTED);
  await refused(S.INJECTED_WITH_ERROR, 'ответ уже вписан');
});

// MV3 гасит воркер в любой момент, и будит его как раз сообщение content'а.
test('воркер проснулся от сообщения: факт не теряется, второго платного решения нет', async t => {
  for (const asleep of ['не спал', 'перед report', 'перед depart']) {
    await t.test(asleep, async t => {
      const { queue: before, advance, calls, wake } = setup(t, [pending, solved, { ...pending, task_id: 8 }]);
      await before.enqueue(request);
      await advance(0);
      await advance(TIMING.POLL_BASE_MS);
      let queue = asleep === 'перед report' ? wake() : before;
      const injected = await report(queue, request, S.INJECTED);
      if (asleep === 'перед depart') queue = wake();
      const left = await queue.depart({ ...request, taskId: 7 });
      await advance(1);
      await queue.abandonFrame({ tabId: 1, frameId: 2, at: Date.now() });
      const back = await queue.enqueue({ ...request, generation: 'doc-b' });
      await advance(0);
      assert.deepEqual({ injected: injected?.state, left: left?.state, again: back.ok, posts: posts(calls) },
        { injected: S.INJECTED, left: S.INJECTED, again: false, posts: 1 });
    });
  }
});

test('приём отменяется, пока качается картинка: закрыли вкладку или сменился документ', async t => {
  const at = () => Date.now();
  for (const [name, event, reason] of [
    ['вкладку закрыли', queue => queue.abandonTab(1), /закрыта/],
    ['закрыли другую вкладку', queue => queue.abandonTab(9), null],
    ['новый документ во фрейме', queue => queue.abandonFrame({ tabId: 1, frameId: 2, at: at() }), /сменилась/],
    ['новый документ во всей вкладке', queue => queue.abandonFrame({ tabId: 1, frameId: 0, at: at() }), /сменилась/],
    ['новый документ в соседнем фрейме', queue => queue.abandonFrame({ tabId: 1, frameId: 5, at: at() }), null],
    ['документ сменился ещё до запроса', queue => queue.abandonFrame({ tabId: 1, frameId: 2, at: at() - 50 }), null],
  ]) {
    await t.test(name, async t => {
      const { queue, advance, calls } = setup(t);
      const ref = { ...picture, frameId: 2, receivedAt: at() };
      const ticket = queue.admit(ref);
      await advance(1);
      await event(queue);
      assert.equal(ticket.signal.aborted, reason !== null, 'загрузку обрывает сигнал');
      const reply = await queue.enqueue(ref, ticket);
      await advance(0);
      assert.deepEqual([reply.ok, posts(calls)], reason ? [false, 0] : [true, 1]);
      if (reason) assert.match(reply.error, reason);
    });
  }
});

test('задачу другого поколения новый документ не получает', async t => {
  const { queue, calls, advance } = setup(t, [pending, pending, { ...pending, task_id: 8 }]);
  await queue.enqueue(request);
  await advance(0);
  const other = { ...request, generation: 'doc-b' };
  assert.equal(await queue.peek(other), null);
  assert.equal((await queue.enqueue(other)).task.taskId, null);
  assert.equal(queue.snapshot().tasks.length, 1, 'прежняя снята');
  await advance(0);
  assert.equal(calls.filter(call => call.method === 'POST').length, 2);
});

test('page_passed: форма ушла, а навигация именно этого фрейма завершилась в срок', async t => {
  const at = () => Date.now();
  const depart = ({ queue }) => queue.depart({ ...request, taskId: 7 });
  const commit = ({ queue }, frameId = request.frameId) => queue.abandonFrame({ tabId: 1, frameId, at: at() });
  const complete = ({ queue }, frameId = request.frameId) => queue.completeFrame({ tabId: 1, frameId });
  for (const [name, steps, state] of [
    ['ушла и загрузилась', [depart, commit, complete], S.PAGE_PASSED],
    ['content заявил сам', [({ queue }) => report(queue, request, S.PAGE_PASSED)], S.INJECTED],
    ['форма не уходила', [complete], S.INJECTED],
    ['ушёл пользователь, а не форма', [commit, complete], undefined],
    ['сервер ответил 204: документ прежний', [depart, complete], S.INJECTED],
    ['загрузился соседний фрейм', [depart, ctx => commit(ctx, 5), ctx => complete(ctx, 5)], S.INJECTED],
    ['ушла вся вкладка вместе с фреймом', [depart, ctx => commit(ctx, 0), ctx => complete(ctx, 0)], undefined],
    ['загрузка не уложилась в окно', [depart, commit, ({ advance }) => advance(TIMING.NAV_WAIT_MS + 1), complete], S.INJECTED],
    ['отправка была давно', [depart, ({ advance }) => advance(TIMING.NAV_WAIT_MS + 1), commit, complete], S.INJECTED],
    // Задача жива ради защиты от цикла, но проход от отправки формы не позже срока.
    ['загрузилась позже срока от отправки', [depart, ({ advance }) => advance(10_000), commit,
      ({ advance }) => advance(TIMING.NAV_WAIT_MS - 10_000 + 1), complete], S.INJECTED],
    // onCompleted здесь принадлежит уже следующему документу: первый догрузиться не успел.
    ['второй переход до конца первого', [depart, commit, commit, complete], S.INJECTED],
    ['то же, воркер перезапустился', [depart, commit, commit, ctx => { ctx.queue = ctx.wake(); }, complete], S.INJECTED],
    ['второй переход после конца первого', [depart, commit, complete, commit], S.PAGE_PASSED],
  ]) {
    await t.test(name, async t => {
      const ctx = setup(t, [pending, solved]);
      await ctx.queue.enqueue(request);
      await ctx.advance(0);
      await ctx.advance(TIMING.POLL_BASE_MS);
      await report(ctx.queue, request, S.INJECTED);
      for (const step of steps) await step(ctx);
      assert.equal(ctx.queue.snapshot().tasks[0]?.state, state);
    });
  }
});

// Content спрашивает на document_idle, то есть и до, и после onCompleted: итог обязан совпасть.
test('капча вернулась неразрешённой: прежняя задача — failed, а не page_passed', async t => {
  const complete = queue => queue.completeFrame({ tabId: 1, frameId: 2 });
  for (const [name, steps, state] of [
    ['спросили до onCompleted', ['peek', complete], S.FAILED],
    ['спросили после onCompleted', [complete, 'peek'], S.FAILED],
    ['поставили в очередь до onCompleted', ['enqueue', complete], S.FAILED],
    ['на странице другая капча', [complete, 'other'], S.PAGE_PASSED],
  ]) {
    await t.test(name, async t => {
      const { queue, advance, first, wake } = setup(t, [pending, solved]);
      await queue.enqueue(request);
      await advance(0);
      await advance(TIMING.POLL_BASE_MS);
      await leave(queue, request);
      await advance(1);
      const next = { ...request, generation: 'doc-b' };
      const ask = { peek: () => queue.peek(next), enqueue: () => queue.enqueue(next),
        other: () => queue.peek({ ...next, widgetUid: 'other', siteKey: 'another' }) };
      for (const step of steps) await (ask[step]?.() ?? step(queue));
      assert.equal(first().state, state);
      if (state !== S.FAILED) return;
      assert.match(first().error, /осталась неразрешённой/);
      assert.match((await queue.peek(next)).error, /повторно не решаем/, 'повторный вопрос в том же окне');
      const restored = wake();
      await restored.start();
      assert.equal(restored.snapshot().tasks[0].state, S.FAILED, 'итог записан в хранилище');
    });
  }
});

test('задача ушедшей формы убирается по концу окна, а не раньше и не никогда', async t => {
  for (const [name, asleep] of [['воркер не спал', false], ['воркер перезапустился', true]]) {
    await t.test(name, async t => {
      const ctx = setup(t, [pending, solved]);
      let { queue } = ctx;
      await queue.enqueue(request);
      await ctx.advance(0);
      await ctx.advance(TIMING.POLL_BASE_MS);
      await leave(queue, request);
      await ctx.advance(5000);
      await queue.completeFrame({ tabId: 1, frameId: 2 }); // окно теперь считается отсюда
      if (asleep) {
        queue = ctx.wake();
        await queue.start();
      }
      await ctx.advance(TIMING.NAV_WAIT_MS - 1);
      assert.equal(queue.snapshot().tasks.length, 1);
      await ctx.advance(1);
      assert.deepEqual([queue.snapshot().tasks, ctx.session.data[STORAGE_KEYS.TASKS].tasks], [[], []]);
    });
  }
});

// Новый документ спрашивает раньше, чем браузер сообщит onCompleted.
test('виджет вернулся с той же страницей: не решаем до истечения окна', async t => {
  const { queue, advance } = setup(t, [pending, solved]);
  await queue.enqueue(request);
  await advance(0);
  await advance(TIMING.POLL_BASE_MS);
  await leave(queue, request);
  await advance(1);
  const next = { ...request, generation: 'doc-b', receivedAt: Date.now() };
  assert.match((await queue.enqueue(next)).error, /повторно не решаем/);
  assert.equal((await queue.enqueue({ ...next, siteKey: 'another' })).ok, true, 'другой ключ — другая капча');
  await queue.completeFrame({ tabId: 1, frameId: 2 });
  await advance(TIMING.NAV_WAIT_MS);
  assert.equal((await queue.enqueue({ ...next, widgetUid: 'later', receivedAt: Date.now() })).ok, true);
});

// Медленный сервер: сколько он отвечает и сколько грузится страница, защита от цикла не считает.
test('капча вернулась после долгого ответа сервера: новой платной задачи нет', async t => {
  const long = 4 * TIMING.NAV_WAIT_MS;
  const commit = ({ queue }) => queue.abandonFrame({ tabId: 1, frameId: 2, at: Date.now() });
  const wait = ({ advance }) => advance(long);
  const sleep = ctx => { ctx.queue = ctx.wake(); };
  for (const [name, steps] of [
    ['сервер долго отвечал', [wait, commit]],
    ['страница долго грузилась', [commit, wait]],
    ['воркер уснул, пока сервер отвечал', [sleep, wait, commit]],
    ['воркер уснул, пока страница грузилась', [commit, sleep, wait]],
    ['событие о смене документа потерялось', [wait]],
  ]) {
    await t.test(name, async t => {
      const ctx = setup(t, [pending, solved, { ...pending, task_id: 8 }]);
      await ctx.queue.enqueue(request);
      await ctx.advance(0);
      await ctx.advance(TIMING.POLL_BASE_MS);
      await report(ctx.queue, request, S.INJECTED);
      await ctx.queue.depart({ ...request, taskId: 7 });
      for (const step of steps) await step(ctx);
      const next = { ...request, generation: 'doc-b' };
      const back = await ctx.queue.enqueue(next);
      await ctx.advance(0);
      assert.deepEqual([back, posts(ctx.calls)], [{ ok: false, error: REASON.SAME_CAPTCHA }, 1]);
      await ctx.queue.completeFrame({ tabId: 1, frameId: 2 });
      assert.equal(ctx.queue.snapshot().tasks[0].state, S.FAILED, 'проходом это не считается');
      assert.equal((await ctx.queue.enqueue({ ...next, manual: true })).ok, true, 'кнопка в popup работает всегда');
    });
  }
});

test('image_text: тело запроса, текст во вкладку, картинки нет ни в хранилище, ни в логе', async t => {
  const { queue, calls, sent, advance, session, local } = setup(t, [pending, read]);
  assert.equal((await queue.enqueue({ ...picture, inputData: {} })).ok, false, 'без байтов задачи нет');
  await queue.enqueue(picture);
  assert.ok(!JSON.stringify([session.data, local.data, queue.snapshot()]).includes('QUJD'));
  await advance(0);
  assert.deepEqual(JSON.parse(calls[0].body), { type: 'image_text', input_data: { image: 'QUJD' } });
  await advance(TIMING.POLL_BASE_MS);
  const delivered = sent.map(([, message]) => message).filter(message => message.type === MSG.TOKEN_DELIVER);
  assert.deepEqual(delivered.map(message => message.payload.text), ['AB12']);
  assert.ok(!JSON.stringify([session.data, local.data]).includes('QUJD'));
  assert.ok(!JSON.stringify([session.data, local.data]).includes('AB12'));
});

test('image_text: peek отвечает без картинки, ручной повтор после ответа разрешён', async t => {
  const { queue, advance } = setup(t, [pending, read]);
  assert.equal(await queue.peek(picture), null, 'задачи ещё нет — нужны байты');
  await queue.enqueue(picture);
  assert.equal((await queue.peek({ ...picture, manual: true })).ok, true, 'задача в работе — вторую не заводим');
  await advance(0);
  await advance(TIMING.POLL_BASE_MS);
  await report(queue, picture, S.INJECTED);
  assert.equal((await queue.peek(picture)).ok, true);
  assert.equal(await queue.peek({ ...picture, manual: true }), null);
});

test('image_text: выключенный тип отсекается до загрузки картинки', async t => {
  const { queue } = setup(t, [], { types: { image_text: false } });
  assert.equal((await queue.peek(picture)).ok, false);
});

test('image_text: страница вернулась с той же капчей — по кругу не решаем', async t => {
  const { queue, advance } = setup(t, [pending, read]);
  await queue.enqueue(picture);
  await advance(0);
  await advance(TIMING.POLL_BASE_MS);
  await pass(queue, picture);
  await advance(1);
  // Текст ошибки сдвинул разметку, а в адресе новый query.
  const moved = { ...picture, widgetUid: 'image_text:code:1-0', href: 'https://example.com/login?try=2' };
  for (const request of [picture, moved]) assert.match((await queue.peek(request)).error, /повторно не решаем/);
  for (const [name, other] of [
    ['другое поле', { widgetUid: 'image_text:answer:0-0', place: 'answer|body>form>img|0' }],
    ['такая же форма ниже', { widgetUid: 'image_text:code:1-0', place: 'code|body>form>img|1' }],
    ['другая страница', { href: 'https://example.com/register' }],
  ]) assert.equal(await queue.peek({ ...picture, ...other }), null, name);
  assert.equal(await queue.peek({ ...picture, manual: true }), null, 'кнопка в popup работает всегда');
  await advance(TIMING.NAV_WAIT_MS);
  assert.equal(await queue.peek(picture), null);
});

test('polling backoff, then 404 stops polling', async t => {
  const delays = [1500, 1500, 1500, 1500, 1500, 1500, 1500, 3000, 4500, 5000, 5000];
  const { queue, calls, advance, first } = setup(t, [...delays.map(() => pending), 404]);
  await queue.enqueue(request);
  await advance(0);
  assert.equal(JSON.parse(calls[0].body).input_data.page_url, 'https://example.com/login');
  for (const [i, delay] of delays.entries()) {
    await advance(delay - 1);
    assert.equal(calls.length, i + 1);
    await advance(1);
  }
  await advance(60000);
  assert.equal(first().state, S.UNKNOWN);
  assert.equal(calls.length, delays.length + 1);
});

test('deadline applies to queued and running tasks', async t => {
  const { queue, calls, advance } = setup(t, [], { max_wait_s: 30 });
  await queue.enqueue(request);
  await queue.enqueue({ ...request, tabId: 3 });
  await advance(0);
  await advance(1500);
  await advance(28_500);
  assert.deepEqual(queue.snapshot().tasks.map(t => t.state), [S.FAILED, S.FAILED]);
  assert.equal(calls.length, 2);
});

// Отмены у сервиса нет: за задачу, ответа на которую уже не дождёмся, платить незачем.
test('до дедлайна осталось мало: POST не уходит, причина — время вышло', async t => {
  for (const [name, left, sent, state, error] of [
    ['запаса хватает', TIMING.POST_MIN_LEFT_MS, 2, S.POLLING, null],
    ['запаса уже нет', TIMING.POST_MIN_LEFT_MS - 1, 1, S.FAILED, REASON.TIMEOUT],
  ]) {
    await t.test(name, async t => {
      const { queue, calls, advance } = setup(t, [], { max_wait_s: 30 });
      await queue.enqueue(request);
      await advance(0);
      await advance(1);
      await queue.enqueue({ ...request, tabId: 3 });
      await advance(30_000 - left); // вторая задача ждёт первую, её дедлайн — на 1 мс позже начала
      await queue.abandonTab(1);
      await advance(0);
      const [task] = queue.snapshot().tasks;
      assert.deepEqual([posts(calls), task.state, task.error], [sent, state, error]);
    });
  }
  // Запас бережёт от новой оплаты. За задачу с номером уже заплачено: её опрашиваем до самого дедлайна.
  await t.test('задача уже у сервиса: опрос продолжается, ответ не теряется', async t => {
    const readyAt = 1000 + 30_000 - TIMING.POST_MIN_LEFT_MS + 1;
    const { queue, calls, advance, first } = setup(t,
      Array(40).fill(() => Response.json(Date.now() >= readyAt ? solved : pending)), { max_wait_s: 30 });
    await queue.enqueue(request);
    await advance(0);
    for (let passed = 0; passed < 29_500; passed += 500) await advance(500);
    assert.deepEqual([first().state, first().error, posts(calls)], [S.TOKEN_READY, null, 1]);
    assert.ok(calls.at(-1).method === 'GET' && calls.at(-1).time >= readyAt, 'GET ушёл внутри запаса');
  });
});

// Воркер может умереть посреди POST: новый узнаёт о нём только из снимка, записанного до запроса.
test('POST уходит только после удачной записи снимка', async t => {
  for (const [name, broken, sent, state, error] of [
    ['запись отказала', true, [], S.FAILED, REASON.PROCESSING],
    ['запись удалась', false, [true], S.POLLING, null],
  ]) {
    await t.test(name, async t => {
      const marks = [];
      const { queue, session, calls, advance, first } = setup(t, [() => {
        marks.push(session.data[STORAGE_KEYS.TASKS].tasks[0].posting);
        return Response.json(pending);
      }]);
      await queue.enqueue(request);
      const { set } = session;
      if (broken) session.set = async () => { throw new Error('storage'); };
      await advance(0);
      session.set = set;
      await advance(1);
      assert.deepEqual([marks, posts(calls), first().state, first().error], [sent, sent.length, state, error]);
    });
  }
});

// Настройки проверяли только при приёме: выключенное расширение продолжало платить за очередь.
test('выключили, пока задача ждала: в сеть она больше не ходит', async t => {
  const top = { ...request, frameId: 0 };
  for (const [name, ref, patch, reason] of [
    ['расширение', top, { enabled: false }, REASON.DISABLED],
    ['тип', top, { types: { [request.type]: false } }, REASON.TYPE_DISABLED],
    ['хост в чёрном списке', top, { host_blocklist: ['example.com'] }, REASON.HOST_EXCLUDED],
    ['картинка, хост вне белого списка', { ...picture, frameId: 0 }, { host_allowlist: ['other.example'] }, REASON.HOST_EXCLUDED],
    ['чужой хост', top, { host_blocklist: ['other.example'] }, null],
    ['вложенный фрейм вне белого списка', request, { host_allowlist: ['parent.example'] }, REASON.HOST_EXCLUDED],
  ]) {
    for (const paid of [false, true]) {
      await t.test(`${name}, ${paid ? 'задача у сервиса, воркер перезапустился' : 'POST ещё не ушёл'}`, async t => {
        const ctx = setup(t);
        const { calls, advance, config } = ctx;
        let { queue } = ctx;
        await queue.enqueue(ref);
        if (paid) {
          await advance(0);
          queue = ctx.wake();
          await queue.start();
        }
        const before = calls.length;
        Object.assign(config, patch);
        await advance(paid ? TIMING.POLL_BASE_MS : 0);
        await advance(0);
        const [task] = queue.snapshot().tasks;
        assert.deepEqual([calls.length - before, task.state, task.error],
          reason ? [0, S.FAILED, reason] : [1, S.POLLING, null]);
      });
    }
  }
});

test('storage.session один раз отказал: очередь жива, за ушедшую страницу не платим', async t => {
  const fail = async () => { throw new Error('storage'); };
  const leave = {
    вкладка: queue => queue.abandonTab(1),
    фрейм: queue => queue.abandonFrame({ tabId: 1, frameId: 2, at: Date.now() }),
  };
  for (const operation of ['get', 'set']) {
    for (const [name, act] of Object.entries(leave)) {
      await t.test(`${operation} при старте, ушла ${name}`, async t => {
        const { queue: before, session, calls, advance, wake } = setup(t);
        await before.enqueue(request); // POST ещё не ушёл
        const healthy = session[operation];
        session[operation] = fail;
        const queue = wake();
        await setImmediate();
        await assert.rejects(act(queue), /storage/); // отказ виден, а событие браузера не повторится
        session[operation] = healthy;
        assert.equal((await queue.enqueue({ ...request, tabId: 5, generation: 'doc-b' })).ok, true, 'очередь принимает');
        await advance(0);
        await advance(0);
        assert.deepEqual([queue.snapshot().tasks.map(task => task.tabId), posts(calls)], [[5], 1]);
        await act(queue);
      });
    }
  }
  await t.test('set при постановке: странице отказали — платного запроса нет', async t => {
    const { queue, session, calls, advance } = setup(t);
    const { set } = session;
    session.set = fail;
    await assert.rejects(queue.enqueue(request), /storage/);
    session.set = set;
    await advance(0);
    await advance(60_000);
    assert.deepEqual([posts(calls), queue.snapshot().tasks], [0, []]);
  });
});

test('перезапуск до POST: урезанный адрес вместо разрешённого полного не уходит', async t => {
  for (const [name, href, options, sent, state, error] of [
    ['полный адрес с query', request.href, { send_full_url: true }, [], S.FAILED, REASON.RESTARTED],
    ['полный адрес без query', 'https://example.com/login', { send_full_url: true }, ['https://example.com/login'], S.POLLING, null],
    ['адрес и так без query', request.href, {}, ['https://example.com/login'], S.POLLING, null],
  ]) {
    await t.test(name, async t => {
      const { queue: before, session, calls, advance, wake, local } = setup(t, [], options);
      await before.enqueue({ ...request, href });
      const queue = wake();
      await queue.start();
      await advance(0);
      const [task] = queue.snapshot().tasks;
      assert.deepEqual([calls.map(call => JSON.parse(call.body).input_data.page_url), task.state, task.error], [sent, state, error]);
      assert.ok(!JSON.stringify([session.data, local.data]).includes('private=42'), 'query нигде не сохранён');
    });
  }
});

test('abandon ignores late result and cancels future polls', async t => {
  let finish;
  const { queue, calls, sent, advance, store } = setup(t, [pending, () => new Promise(r => { finish = r; })]);
  await queue.enqueue(request);
  await advance(0);
  await advance(TIMING.POLL_BASE_MS);
  await queue.abandonTab(request.tabId);
  const announced = sent.length;
  finish(Response.json(solved));
  await advance(60000);
  assert.equal(calls.length, 2);
  assert.equal(sent.length, announced, 'после отказа вкладке больше ничего не уходит');
  assert.equal(sent.filter(([, m]) => m.type === MSG.TOKEN_DELIVER).length, 0);
  assert.deepEqual(queue.snapshot().tasks, []);
  assert.deepEqual((await store.load()).tasks, []);
});

test('active limit is local and duplicates remain reusable', async t => {
  const { queue, calls } = setup(t);
  for (let tabId = 0; tabId < LIMITS.MAX_ACTIVE_TASKS; tabId++) {
    assert.ok((await queue.enqueue({ ...request, tabId })).ok);
  }
  assert.ok((await queue.enqueue(request)).ok);
  assert.equal((await queue.enqueue({ ...request, tabId: 100 })).ok, false);
  assert.equal(calls.length, 0);
});

test('session restore resumes GET, retains indexes and strips secrets', async t => {
  const session = memory();
  const { queue, calls, advance, store, first } = setup(t, [solved], {}, session);
  await store.save(() => ({ tasks: [{ ...request, host: 'example.com', taskId: 7, token, state: S.POLLING,
    inputData: { site_key: request.siteKey, page_url: request.href }, attempts: 1,
    createdAt: 500, pollStarted: 600, nextAt: 2100, deadlineAt: 50000, retries: 0 }] }));
  const saved = await store.load();
  assert.ok(saved.tasks[0].hasToken);
  assert.deepEqual(saved.byTab[1], [0]);
  assert.deepEqual(saved.byId[7], { tabId: 1, frameId: 2, widgetUid: request.widgetUid });
  assert.ok(!JSON.stringify(session.data).includes(token));
  assert.ok(!JSON.stringify(session.data).includes('?private'));
  await queue.start();
  await advance(1099);
  assert.equal(calls.length, 0);
  await advance(1);
  assert.deepEqual(calls.map(c => c.method), ['GET']);
  assert.equal(first().state, S.TOKEN_READY);
  await store.clear();
  assert.equal(await store.load(), null);
});

test('closing a tab while config loads prevents admission', async () => {
  let resume;
  const store = createTaskStore(memory());
  const queue = createQueue({ store, getConfig: () => new Promise(resolve => { resume = resolve; }) });
  const result = queue.enqueue(request);
  await setImmediate();
  await queue.abandonTab(request.tabId);
  resume({});
  assert.equal((await result).ok, false);
  assert.deepEqual(queue.snapshot().tasks, []);
});

test('повтор после истечения: из injected, со сверкой id и лимитом попыток', async t => {
  const { queue, advance, first, calls } = setup(t, [pending, solved,
    { ...pending, task_id: 8 }, { ...solved, task_id: 8 }], { max_attempts: 2 });
  await queue.enqueue(request);
  await advance(0);
  await advance(1500);
  await report(queue, request, S.INJECTED); // так отвечает content после каждой удачной инъекции
  assert.equal(first().state, S.INJECTED);
  assert.ok((await queue.enqueue({ ...request, expiredTaskId: 7 })).ok);
  assert.equal((await queue.enqueue({ ...request, expiredTaskId: 7 })).ok, false, 'у новой задачи токена ещё нет');
  await advance(0);
  await advance(1500);
  await queue.report({ ...request, taskId: 8 }, S.INJECTED);
  assert.equal(first().attempts, 2);
  assert.equal((await queue.enqueue({ ...request, expiredTaskId: 7 })).ok, false);
  assert.equal(first().state, S.INJECTED);
  assert.match((await queue.enqueue({ ...request, expiredTaskId: 8 })).error, /лимит попыток/);
  assert.equal(first().state, S.FAILED);
  assert.equal(calls.length, 4);
});

test('poll retries stay GET and restart never replays an uncertain POST', async t => {
  const { queue, advance, calls, store, first } = setup(t, [pending, 429, 429]);
  await store.save(() => ({ tasks: [{ ...request, state: S.QUEUED, posting: true }] }));
  await queue.start();
  assert.equal(first().state, S.UNKNOWN);
  await queue.enqueue(request);
  await advance(0);
  await advance(1500);
  await advance(10000);
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'GET']);
  assert.match(first().error, /квот/);
});

test('вкладка не приняла результат — failed, а не вечный token_ready', async t => {
  for (const [name, reply, state] of [
    ['отказ', () => ({ ok: false }), S.FAILED], ['нет ответа', () => undefined, S.FAILED],
    ['бросок', () => Promise.reject(new Error('no receiver')), S.FAILED], ['принято', () => ({ ok: true }), S.TOKEN_READY],
  ]) {
    await t.test(name, async t => {
      const { queue, advance, first, tab } = setup(t, [pending, solved]);
      tab.reply = reply;
      const seen = [];
      queue.onToken(task => seen.push(task));
      await queue.enqueue(request);
      await advance(0);
      await advance(TIMING.POLL_BASE_MS);
      assert.equal(first().state, state);
      assert.equal(seen.length, state === S.TOKEN_READY ? 1 : 0);
      if (state === S.FAILED) assert.match(first().error, /передать результат/);
    });
  }
});

test('навигация фрейма: задачи прежнего документа не поллятся и не отдаются новому', async t => {
  for (const [name, frameId, left] of [['тот же фрейм', 2, [0]], ['верхний фрейм', 0, []], ['соседний фрейм', 5, [0, 2]]]) {
    await t.test(name, async t => {
      const { queue, calls, sent, advance } = setup(t, [pending]);
      await queue.enqueue(request);
      await queue.enqueue({ ...request, frameId: 0 });
      await advance(0);
      await advance(1);
      const before = sent.length;
      await queue.abandonFrame({ tabId: 1, frameId, at: Date.now() });
      assert.deepEqual(queue.snapshot().tasks.map(task => task.frameId).sort(), left);
      assert.equal(sent.length, before, 'новому документу чужое состояние не шлём');
      if (left.includes(2)) return;
      await advance(60_000);
      assert.equal(calls.filter(call => call.method === 'GET' && call.url.endsWith('/7')).length, 0, 'не поллим');
      assert.equal(await queue.peek(request), null, 'peek задачу A не отдаёт');
      assert.equal((await queue.enqueue(request)).task.taskId, null, 'новому документу — новая задача');
    });
  }
});

test('навигация не трогает задачу нового документа и отбивает запоздалый запрос старого', async t => {
  const { queue, advance } = setup(t);
  await advance(100);
  await queue.enqueue(request);
  await queue.abandonFrame({ tabId: 1, frameId: 0, at: Date.now() - 50 });
  assert.equal(queue.snapshot().tasks.length, 1, 'задача заведена уже после навигации');
  const late = { ...picture, frameId: 2, receivedAt: Date.now() - 60 };
  assert.match((await queue.peek(late)).error, /сменилась/);
  assert.match((await queue.enqueue(late)).error, /сменилась/);
  assert.equal((await queue.enqueue({ ...late, receivedAt: Date.now() })).ok, true);
});

test('защита от цикла переживает навигацию и перезапуск service worker', async t => {
  const { queue, advance, wake } = setup(t, [pending, read]);
  await queue.enqueue(picture);
  await advance(0);
  await advance(TIMING.POLL_BASE_MS);
  await pass(queue, picture);
  await advance(10);
  const restarted = wake();
  assert.match((await restarted.enqueue(picture)).error, /повторно не решаем/);
  await advance(TIMING.NAV_WAIT_MS);
  assert.equal(await restarted.peek(picture), null);
});

test('страница отказалась от ответа, пока шёл опрос: результат не доставляем', async t => {
  let finish;
  const { queue, sent, advance, first, calls } = setup(t, [pending, () => new Promise(resolve => { finish = resolve; })]);
  await queue.enqueue(picture);
  await advance(0);
  await advance(TIMING.POLL_BASE_MS);
  await report(queue, picture, S.FAILED, 'картинка обновилась');
  finish(Response.json(read));
  await advance(60_000);
  assert.equal(sent.some(([, message]) => message.type === MSG.TOKEN_DELIVER), false);
  assert.deepEqual([first().state, first().error, calls.length], [S.FAILED, 'картинка обновилась', 2]);
});

// Часы стоят: метки времени старого и нового документа равны, различает их только порядок событий.
test('документ сменился в ту же миллисекунду: старый запрос отменён, новый принят', async t => {
  for (const [name, frameId] of [['сам фрейм', 2], ['вся вкладка', 0]]) {
    await t.test(name, async t => {
      const { queue, calls, advance } = setup(t);
      const at = Date.now();
      const old = { ...picture, frameId: 2, receivedAt: at };
      const ticket = queue.admit(old);
      await queue.abandonFrame({ tabId: 1, frameId, at });
      const fresh = { ...old, generation: 'doc-b' };
      const next = queue.admit(fresh);
      assert.deepEqual([ticket.signal.aborted, next.signal.aborted], [true, false]);
      assert.deepEqual(await queue.enqueue(old, ticket), { ok: false, error: REASON.PAGE_CHANGED });
      await advance(0);
      assert.equal(posts(calls), 0, 'ушедший документ не платит');
      assert.equal((await queue.enqueue(fresh, next)).ok, true);
      await advance(0);
      assert.equal(posts(calls), 1);
    });
  }
});

test('событие о смене документа опоздало: задача запроса, полученного до неё, снимается', async t => {
  const { queue, advance } = setup(t);
  const receivedAt = Date.now();
  await advance(3);
  await queue.enqueue({ ...request, receivedAt });
  await queue.abandonFrame({ tabId: 1, frameId: 2, at: receivedAt + 1 });
  assert.deepEqual(queue.snapshot().tasks, []);
});

test('страница ушла, пока задача записывается: успеха нет, задачи тоже', async t => {
  for (const [name, leaving, error] of [
    ['вкладку закрыли', queue => queue.abandonTab(1), REASON.TAB_CLOSED],
    ['во фрейме новый документ', queue => queue.abandonFrame({ tabId: 1, frameId: 2, at: Date.now() }), REASON.PAGE_CHANGED],
  ]) {
    await t.test(name, async t => {
      const { queue, session, calls, advance } = setup(t);
      const { set } = session;
      let resume;
      session.set = async value => { await new Promise(resolve => { resume = resolve; }); return set(value); };
      const reply = queue.enqueue(request);
      await setImmediate();
      session.set = set;
      const left = leaving(queue);
      resume();
      await left;
      assert.deepEqual(await reply, { ok: false, error });
      await advance(0);
      assert.deepEqual([queue.snapshot().tasks, posts(calls)], [[], 0]);
    });
  }
});

// Хранилище отказало, а воркер потом умер: новый видит только то, что успело записаться.
test('запись не удалась: вызывающий видит отказ, новый воркер второй раз не платит', async t => {
  const steps = {
    report: queue => report(queue, request, S.INJECTED),
    depart: queue => queue.depart({ ...request, taskId: 7 }),
    commit: queue => queue.abandonFrame({ tabId: 1, frameId: 2, at: Date.now() }),
  };
  for (const [name, lost, asleep] of [
    ['потерян уход формы', ['depart'], 'commit'], ['потеряны отчёт и уход', ['report', 'depart'], 'commit'],
    ['потеряна смена документа', ['commit'], null],
  ]) {
    await t.test(name, async t => {
      const { queue: before, session, calls, advance, wake } = setup(t, [pending, solved, { ...pending, task_id: 8 }]);
      const { set } = session;
      await before.enqueue(request);
      await advance(0);
      await advance(TIMING.POLL_BASE_MS);
      let queue = before;
      for (const [step, act] of Object.entries(steps)) {
        if (step === asleep) queue = wake();
        await advance(1);
        if (lost.includes(step)) {
          session.set = async () => { throw new Error('storage'); };
          await assert.rejects(act(queue), /storage/, step);
          session.set = set;
        } else await act(queue);
      }
      if (!asleep) queue = wake();
      const back = await queue.enqueue({ ...request, generation: 'doc-b' });
      await queue.completeFrame({ tabId: 1, frameId: 2 });
      await advance(0);
      assert.deepEqual([back, posts(calls)], [{ ok: false, error: REASON.SAME_CAPTCHA }, 1]);
      await advance(TIMING.NAV_WAIT_MS);
      assert.deepEqual([queue.snapshot().tasks, session.data[STORAGE_KEYS.TASKS].tasks], [[], []],
        'и потом задача убирается из памяти и хранилища');
    });
  }
});

test('воркер перезапустился, а форма не уходила: догадка не даёт page_passed и живёт недолго', async t => {
  for (const [name, wait, states, ok] of [
    ['сразу после ответа', 1, [S.INJECTED], false],
    ['ответ давно на странице', TIMING.NAV_WAIT_MS, [], true],
  ]) {
    await t.test(name, async t => {
      const { queue: before, advance, wake } = setup(t, [pending, solved, { ...pending, task_id: 8 }]);
      await before.enqueue(request);
      await advance(0);
      await advance(TIMING.POLL_BASE_MS);
      await report(before, request, S.INJECTED);
      await advance(wait);
      const queue = wake();
      await queue.abandonFrame({ tabId: 1, frameId: 2, at: Date.now() });
      await queue.completeFrame({ tabId: 1, frameId: 2 });
      assert.deepEqual(queue.snapshot().tasks.map(task => task.state), states);
      assert.equal((await queue.enqueue({ ...request, generation: 'doc-b' })).ok, ok);
    });
  }
});

test('вернувшаяся капча: неудачная запись итога видна спросившему', async t => {
  for (const ask of ['peek', 'enqueue']) {
    await t.test(ask, async t => {
      const { queue, session, advance } = setup(t, [pending, solved]);
      await queue.enqueue(request);
      await advance(0);
      await advance(TIMING.POLL_BASE_MS);
      await leave(queue, request);
      const { set } = session;
      session.set = async () => { throw new Error('storage'); };
      const next = { ...request, generation: 'doc-b' };
      await assert.rejects(queue[ask](next), /storage/);
      session.set = set;
      assert.deepEqual(await queue[ask](next), { ok: false, error: REASON.SAME_CAPTCHA });
      assert.equal(session.data[STORAGE_KEYS.TASKS].tasks[0].state, S.FAILED, 'следующий вопрос дописал итог');
    });
  }
});

// Пробелы вокруг ключа в файле сборки не должны прятать его от проверки адреса.
test('ключ с пробелами из файла сборки: адрес страницы с ключом в сервис не уходит', async t => {
  const api_key = crypto.randomUUID();
  const config = resolveConfig(undefined, { api_base_url: 'https://anticaptcha.example.com', api_key: ` ${api_key}\n` });
  const { queue, calls, advance } = setup(t, [pending], config);
  assert.deepEqual(await queue.enqueue({ ...request, href: `https://example.com/${api_key}` }),
    { ok: false, error: REASON.BAD_WIDGET });
  assert.equal((await queue.enqueue(request)).ok, true);
  await advance(0);
  assert.equal(calls[0].authorization, `Bearer ${api_key}`);
});
