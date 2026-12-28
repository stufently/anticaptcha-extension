// Отказанная задача не должна вернуться из снимка чужой записи: после сна воркера она ушла бы в платный POST.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createQueue } from '../../src/background/queue.js';
import { createTaskStore } from '../../src/background/task-store.js';
import { TASK_TYPES } from '../../src/shared/constants.js';

const request = (siteKey, tabId) => ({ tabId, widgetUid: 'demo', generation: 'doc', type: TASK_TYPES.HCAPTCHA,
  siteKey, href: 'https://example.com/login' });

// storage.session, где исход каждой записи задан заранее, а первая ждёт open().
function area(outcomes) {
  const data = {};
  let open, writes = 0;
  const gate = new Promise(resolve => { open = resolve; });
  return { open, writes: () => writes, get: async () => structuredClone(data),
    set: async value => {
      const outcome = outcomes[writes++] ?? 'ok';
      const copy = structuredClone(value);
      await gate;
      if (outcome === 'fail') throw new Error('storage');
      Object.assign(data, copy);
    } };
}

// Воркер с ручным временем: таймеры сами не срабатывают, иначе запись перед POST скрыла бы гонку.
function worker(session) {
  const timers = new Map(), posts = [];
  let id = 0;
  const queue = createQueue({ store: createTaskStore(session), getConfig: async () => ({}), sendToTab() {},
    timers: { now: () => 1000, clearTimeout: key => timers.delete(key),
      setTimeout: fn => { timers.set(++id, fn); return id; } },
    apiClient: { createTask: async (type, input) => {
      posts.push(input.site_key);
      return { ok: false, httpStatus: 401, error: { kind: 'unauthorized' } };
    } } });
  const drain = async count => {
    for (let i = 0; i < count; i++) {
      const [key, fn] = [...timers][0] ?? [];
      if (!fn) return;
      timers.delete(key);
      fn();
      await setImmediate();
    }
  };
  return { queue, posts, drain };
}

for (const [name, outcomes, accepted] of [
  ['A отказано, B записана следом: A не возвращается', { a: 'fail', b: 'ok' }, ['b']],
  ['A записана, пока B ждёт своей записи, B отказано: B не возвращается', { first: 'ok', a: 'ok', b: 'fail' }, ['first', 'a']],
  ['обе записаны: снимок B не теряет A', { a: 'ok', b: 'ok' }, ['a', 'b']],
]) {
  test(`гонка снимков: ${name}`, async () => {
    const session = area(Object.values(outcomes));
    const before = worker(session);
    const results = Object.keys(outcomes).map((key, index) => before.queue.enqueue(request(key, index + 1)));
    await setImmediate();
    assert.equal(session.writes(), 1, 'остальные записи стоят в очереди за первой');
    session.open();
    const settled = await Promise.allSettled(results);
    assert.deepEqual(settled.map(result => result.status),
      Object.values(outcomes).map(outcome => (outcome === 'ok' ? 'fulfilled' : 'rejected')));
    assert.equal(session.writes(), settled.length);

    const after = worker(session);
    await after.queue.start();
    const restored = after.queue.snapshot().tasks.map(task => task.tabId);
    await after.drain(10);
    assert.deepEqual(after.posts, accepted, 'POST только за принятые задачи');
    assert.deepEqual(restored, accepted.map(key => Object.keys(outcomes).indexOf(key) + 1));
  });
}
