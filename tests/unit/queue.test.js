import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { API_STATUS, createApiClient } from '../../src/background/api-client.js';
import { createQueue } from '../../src/background/queue.js';
import { createTaskStore } from '../../src/background/task-store.js';
import { LIMITS, MSG, PROTOCOL_VERSION, STATE as S, STORAGE_KEYS, TASK_TYPES, TIMING } from '../../src/shared/constants.js';
import { DEFAULTS } from '../../src/shared/config.js';
import { logEvent } from '../../src/shared/log.js';

const request = { tabId: 1, frameId: 2, widgetUid: 'demo', type: TASK_TYPES.HCAPTCHA,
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
  const calls = [], sent = [], local = memory();
  const config = { api_base_url: 'https://anticaptcha.example.com', api_key: 'private-key', ...options };
  const getConfig = () => config;
  const log = entry => logEvent(entry, local);
  const apiClient = createApiClient({ getConfig, log, fetchImpl: (url, opts) => {
    calls.push({ time: Date.now(), url, method: opts.method, body: opts.body });
    const reply = replies.shift() ?? pending;
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'number') return new Response(null, { status: reply });
    if (typeof reply === 'function') return reply();
    return Response.json(reply);
  } });
  const store = createTaskStore(session);
  const queue = createQueue({ apiClient, store, getConfig, log, sendToTab: (...args) => sent.push(args) });
  async function advance(ms) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  return { queue, calls, sent, advance, session, local, store, first: () => queue.snapshot().tasks[0] };
}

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
      payload: { widgetUid: request.widgetUid, taskId: 7, token, type: request.type } }, { frameId: 2 }]]);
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

for (const [status, delays, reason] of [
  [401, [], /ключ/], [429, [10000], /квот/], [503, [1500, 3000, 6000], /запрос/],
  [new TypeError(), [1500, 3000, 6000], /запрос/],
]) {
  test('retry policy ' + status, async t => {
    const { queue, calls, advance, first } = setup(t, Array(5).fill(status));
    await queue.enqueue(request);
    await advance(0);
    for (const [i, delay] of delays.entries()) {
      await advance(delay - 1);
      assert.equal(calls.length, i + 1);
      await advance(1);
    }
    await advance(60000);
    assert.equal(calls.length, delays.length + 1);
    assert.equal(first().state, S.FAILED);
    assert.match(first().error, reason);
  });
}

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
  const { queue, calls, advance } = setup(t, [], { max_wait_s: 2 });
  await queue.enqueue(request);
  await queue.enqueue({ ...request, tabId: 3 });
  await advance(0);
  await advance(1500);
  await advance(500);
  assert.deepEqual(queue.snapshot().tasks.map(t => t.state), [S.FAILED, S.FAILED]);
  assert.equal(calls.length, 2);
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
  await store.save({ tasks: [{ ...request, taskId: 7, token, state: S.POLLING,
    inputData: { site_key: request.siteKey, page_url: request.href }, attempts: 1,
    createdAt: 500, pollStarted: 600, nextAt: 2100, deadlineAt: 50000, retries: 0 }] });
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

test('expired task after widget reset respects configured attempt budget', async t => {
  const { queue, advance, first, calls } = setup(t, [pending, solved,
    { ...pending, task_id: 8 }, { ...solved, task_id: 8 }], { max_attempts: 2 });
  await queue.enqueue(request);
  await advance(0);
  await advance(1500);
  assert.ok((await queue.enqueue({ ...request, expiredTaskId: 7 })).ok);
  await advance(0);
  await advance(1500);
  assert.equal(first().attempts, 2);
  assert.equal((await queue.enqueue({ ...request, expiredTaskId: 7 })).ok, false);
  assert.equal(first().state, S.TOKEN_READY);
  assert.equal((await queue.enqueue({ ...request, expiredTaskId: 8 })).ok, false);
  assert.equal(first().state, S.FAILED);
  assert.equal(calls.length, 4);
});

test('poll retries stay GET and restart never replays an uncertain POST', async t => {
  const { queue, advance, calls, store, first } = setup(t, [pending, 429, 429]);
  await store.save({ tasks: [{ ...request, state: S.QUEUED, posting: true }] });
  await queue.start();
  assert.equal(first().state, S.UNKNOWN);
  await queue.enqueue(request);
  await advance(0);
  await advance(1500);
  await advance(10000);
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'GET']);
  assert.match(first().error, /квот/);
});
