import test from 'node:test';
import assert from 'node:assert/strict';
import { API_STATUS, createApiClient } from '../../src/background/api-client.js';
import { STATE, TASK_TYPES as T } from '../../src/shared/constants.js';

const base = 'https://anticaptcha.example.com';
const getConfig = () => ({ api_base_url: base + '/', api_key: 'fixture-secret' });
const client = fetchImpl => createApiClient({ fetchImpl, getConfig });
const pending = { status: API_STATUS.PENDING, task_id: 8 };

test('HTTP contract, result type, unauthenticated health and failed response', async () => {
  for (const type of [T.IMAGE_TEXT, T.HCAPTCHA]) {
    const calls = [];
    const replies = [pending, { status: STATE.SOLVED, result: { text: 'OCR', token: 'answer', extra: 1 } },
      { status: API_STATUS.HEALTHY }, { status: STATE.FAILED, error: 'private' }];
    const api = client((url, opts) => {
      calls.push({ url, ...opts });
      return Response.json(replies.shift());
    });
    const data = type === T.IMAGE_TEXT ? { image: 'AA==' } : { site_key: 'demo' };
    const created = await api.createTask(type, data);
    assert.equal(created.taskId, 8);
    const result = await api.getTask(8);
    assert.equal(result.token, type === T.IMAGE_TEXT ? null : 'answer');
    assert.equal(result.text, type === T.IMAGE_TEXT ? 'OCR' : null);
    assert.ok((await api.health()).ok);
    assert.equal((await api.getTask(8)).error.kind, 'task_failed');
    assert.deepEqual(calls.slice(0, 3).map(c => [c.method, c.url]), [
      ['POST', base + '/api/v1/task'], ['GET', base + '/api/v1/task/8'], ['GET', base + '/health'],
    ]);
    assert.deepEqual(JSON.parse(calls[0].body), { type, input_data: data });
    assert.equal(calls[0].headers['Content-Type'], 'application/json');
    assert.equal(calls[1].headers.Authorization, 'Bearer ' + getConfig().api_key);
    assert.equal(calls[2].headers.Authorization, undefined);
  }
});

test('HTTP errors stay distinct and never retry in the client', async () => {
  let calls = 0;
  const kinds = new Set();
  for (const status of [401, 403, 404, 429, 413, 503]) {
    const api = client(() => { calls++; return new Response('bad', { status }); });
    const result = await api.getTask(2);
    assert.equal(result.httpStatus, status);
    kinds.add(result.error.kind);
  }
  assert.equal(kinds.size, 6);
  assert.equal(calls, 6);
});

test('solved без решения — отказ сервиса, а не ошибка протокола', async () => {
  for (const [type, field] of [[T.IMAGE_TEXT, 'text'], [T.HCAPTCHA, 'token']]) {
    for (const [value, kind] of [['', 'empty_solution'], [' \n', 'empty_solution'], [42, 'empty_solution'], ['AB12', undefined]]) {
      const api = client(() => Response.json({ status: STATE.SOLVED, task_id: 8, result: { [field]: value } }));
      const result = await api.getTask(8, type);
      assert.deepEqual([result.ok, result.error?.kind], [!kind, kind], `${field}: ${JSON.stringify(value)}`);
    }
  }
});

test('bad JSON, network and actual timeout are separate', async t => {
  assert.equal((await client(() => new Response('{')).health()).error.kind, 'invalid_json');
  assert.equal((await client(() => { throw new TypeError(); }).health()).error.kind, 'network');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = client((url, { signal }) => new Promise((resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason))));
  const pendingRequest = api.health();
  await Promise.resolve();
  t.mock.timers.tick(60000);
  assert.equal((await pendingRequest).error.kind, 'timeout');
});

test('invalid config and unsupported types cannot reach fetch', async () => {
  let calls = 0;
  const api = createApiClient({ fetchImpl: () => { calls++; }, getConfig: () => ({}) });
  assert.equal((await api.health()).error.kind, 'config');
  assert.equal((await api.createTask('other', {})).error.kind, 'unsupported');
  assert.equal(calls, 0);
});
