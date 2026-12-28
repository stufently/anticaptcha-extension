// Настоящий index.js, у которого не читается storage.session: очередь не восстановить.
import assert from 'node:assert/strict';
import test from 'node:test';
import { STORAGE_KEYS } from '../../src/shared/constants.js';

const event = () => ({ addListener() {} });

test('сбой восстановления очереди: консоль слушается log_level, кольцо пишется всегда', async t => {
  const data = {};
  let broken = true;
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: path => `chrome-extension://ext/${path}`, onMessage: event() },
    storage: {
      local: { get: async () => structuredClone(data), set: async value => { Object.assign(data, value); } },
      session: { get: async () => { if (broken) throw new Error('private'); return {}; }, set: async () => {} },
      onChanged: event(),
    },
    tabs: { onRemoved: event() },
    webNavigation: { onCommitted: event(), onCompleted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event() },
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const lines = [];
  for (const method of ['error', 'info']) t.mock.method(console, method, (...args) => { lines.push([method, args]); });
  for (const [level, fails, name, printed] of [
    ['silent', true, 'restore_failed', []], ['error', true, 'restore_failed', ['error']],
    ['error', false, 'ready', []], ['info', false, 'ready', ['info']],
  ]) {
    lines.length = 0;
    broken = fails;
    data[STORAGE_KEYS.CONFIG] = { log_level: level };
    delete data[STORAGE_KEYS.LOG_RING];
    await import(`../../src/background/index.js?${level}-${fails}`);
    for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
    assert.deepEqual(lines.map(([method]) => method), printed, `${level}, ${name}`);
    assert.deepEqual(data[STORAGE_KEYS.LOG_RING]?.map(entry => entry.event), [name], `${level}, ${name}`);
    assert.doesNotMatch(JSON.stringify(lines), /private/);
  }
});
