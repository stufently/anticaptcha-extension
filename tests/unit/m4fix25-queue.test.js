// Деньги и отказ хранилища: неподтверждённая задача, окно ушедшей формы после повтора, запас до дедлайна.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createQueue } from '../../src/background/queue.js';
import { createTaskStore } from '../../src/background/task-store.js';
import { STATE as S, STORAGE_KEYS, TASK_TYPES, TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';

const FIRST_ID = 7;
const MAX_WAIT_S = 30;
const widget = { tabId: 1, frameId: 2, widgetUid: 'demo', generation: 'doc-a', type: TASK_TYPES.HCAPTCHA,
  siteKey: 'example', href: 'https://example.com/login' };
const picture = { tabId: 1, frameId: 2, widgetUid: 'image_text:code:0-0', generation: 'doc-a', type: TASK_TYPES.IMAGE_TEXT,
  inputData: { image: 'QUJD' }, href: 'https://example.com/login', place: 'code|body>form>img|0' };
const frame = { tabId: 1, frameId: 2 };

/** Воркер с виртуальным временем. gate() держит следующие записи до open() или fail(). */
function setup(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const data = {}, posts = [];
  let held = null;
  const session = { get: async () => structuredClone(data), set: async value => {
    const copy = structuredClone(value);
    await held;
    Object.assign(data, copy);
  } };
  const apiClient = {
    createTask: async () => {
      posts.push(Date.now());
      return { ok: true, status: 'pending', taskId: FIRST_ID + posts.length - 1 };
    },
    getTask: async () => ({ ok: true, status: S.SOLVED, token: 'token' }),
  };
  let current;
  const spawn = () => {
    const worker = current = {}; // таймеры умирают вместе с воркером
    return createQueue({ apiClient, store: createTaskStore(session), getConfig: async () => ({ max_wait_s: MAX_WAIT_S, ...options }),
      sendToTab: async () => ({ ok: true }),
      timers: { clearTimeout: id => clearTimeout(id),
        setTimeout: (fn, ms) => setTimeout(() => { if (current === worker) fn(); }, ms) } });
  };
  const ctx = { queue: spawn(), posts, data,
    settle: async () => { for (let i = 0; i < 5; i += 1) await setImmediate(); },
    advance: async ms => { t.mock.timers.tick(ms); await ctx.settle(); },
    gate() {
      let open, fail;
      held = new Promise((resolve, reject) => { open = resolve; fail = () => reject(new Error('storage')); });
      held.catch(() => {});
      const end = act => () => { held = null; act(); };
      return { open: end(open), fail: end(fail) };
    },
    wake: async () => { ctx.queue = spawn(); await ctx.queue.start(); },
    tasks: () => ctx.queue.snapshot().tasks.map(({ taskId, state, error }) => [taskId, state, error]),
    solve: async taskId => {
      await ctx.advance(0);
      await ctx.advance(TIMING.POLL_BASE_MS);
      assert.equal((await ctx.queue.report({ ...widget, taskId }, S.INJECTED))?.state, S.INJECTED);
    },
    depart: () => ctx.queue.depart({ ...widget, taskId: FIRST_ID }),
    expire: (taskId = FIRST_ID) => ctx.queue.enqueue({ ...widget, expiredTaskId: taskId, receivedAt: Date.now() }),
    commit: () => ctx.queue.abandonFrame({ ...frame, at: Date.now() }),
    complete: () => ctx.queue.completeFrame(frame),
    returned: extra => ctx.queue.enqueue({ ...widget, generation: 'doc-b', receivedAt: Date.now(), ...extra }),
  };
  return ctx;
}

test('повторный вопрос о ещё не записанной задаче получает тот же итог, что и первый', async t => {
  for (const [ask, request] of [['enqueue', widget], ['peek', picture]]) {
    for (const outcome of ['fail', 'open']) {
      await t.test(`${ask}, запись ${outcome === 'fail' ? 'отказала' : 'удалась'}`, async t => {
        const { queue, gate, settle, advance, posts, tasks } = setup(t);
        const write = gate();
        const first = queue.enqueue(request);
        await settle();
        let early = false;
        const second = queue[ask](request).finally(() => { early = true; });
        const results = Promise.allSettled([first, second]);
        await settle();
        assert.equal(early, false, 'пока запись не закончена, ответа нет');
        write[outcome]();
        const [one, two] = await results;
        await advance(0);
        if (outcome === 'fail') {
          assert.deepEqual([one.status, two.status, tasks(), posts.length], ['rejected', 'rejected', [], 0]);
        } else {
          assert.deepEqual([one.value.ok, two.value.ok, posts.length], [true, true, 1]);
        }
      });
    }
  }
});

test('страница ушла, пока повторный вопрос ждал записи: успеха нет', async t => {
  const { queue, gate, settle, commit } = setup(t);
  const write = gate();
  const asked = [queue.enqueue(widget)];
  await settle();
  asked.push(queue.enqueue(widget));
  await settle();
  const left = commit();
  write.open();
  await left;
  assert.deepEqual(await Promise.all(asked), Array(2).fill({ ok: false, error: REASON.PAGE_CHANGED }));
});

// Форма ушла, сервер думает, а токен тем временем истёк: виджет решают заново в том же документе.
test('повтор после истечения не снимает защиту: вернувшуюся капчу не решаем', async t => {
  const nothing = () => {};
  for (const [name, between, posted] of [
    ['повтор ещё не отправлен', nothing, 1],
    ['повтор у сервиса', ({ advance }) => advance(0), 2],
    ['повтор вписан', ({ solve }) => solve(FIRST_ID + 1), 2],
    ['воркер уснул после повтора', async ({ wake, solve }) => { await wake(); await solve(FIRST_ID + 1); }, 2],
    ['сервер отвечал дольше окна', async ({ solve, advance }) => { await solve(FIRST_ID + 1); await advance(2 * TIMING.NAV_WAIT_MS); }, 2],
  ]) {
    await t.test(name, async t => {
      const ctx = setup(t);
      await ctx.queue.enqueue(widget);
      await ctx.solve(FIRST_ID);
      await ctx.depart();
      assert.equal((await ctx.expire()).ok, true);
      await between(ctx);
      await ctx.commit();
      await ctx.advance(1);
      assert.deepEqual(await ctx.returned(), { ok: false, error: REASON.SAME_CAPTCHA });
      await ctx.complete();
      await ctx.advance(TIMING.NAV_WAIT_MS - 1);
      assert.deepEqual([ctx.tasks(), ctx.posts.length], [[[FIRST_ID, S.FAILED, REASON.STILL_UNSOLVED]], posted],
        'повтор ушедшего документа снят и не оплачен');
      await ctx.advance(1);
      assert.deepEqual([ctx.tasks(), ctx.data[STORAGE_KEYS.TASKS].tasks], [[], []], 'по концу окна запись убрана');
      assert.equal((await ctx.returned()).ok, true);
    });
  }
});

test('об уходе формы фон не узнал, воркер перезапустился: окно от ответа переживает повтор', async t => {
  for (const [name, wait, ok, again] of [
    ['внутри окна', TIMING.NAV_WAIT_MS - 1, false], ['после окна', TIMING.NAV_WAIT_MS, true],
    ['после окна, воркер уснул ещё раз', TIMING.NAV_WAIT_MS, true, true],
  ]) {
    await t.test(name, async t => {
      const ctx = setup(t);
      await ctx.queue.enqueue(widget);
      await ctx.solve(FIRST_ID);
      await ctx.wake();
      assert.equal((await ctx.expire()).ok, true);
      if (again) await ctx.wake();
      await ctx.advance(wait);
      assert.equal(ctx.tasks().some(([taskId]) => taskId === FIRST_ID), !ok, 'след живёт до конца окна');
      assert.equal((await ctx.returned()).ok, ok);
    });
  }
});

test('проход достаётся попытке, чей ответ ушёл с формой, а не повтору', async t => {
  const ctx = setup(t);
  await ctx.queue.enqueue(widget);
  await ctx.solve(FIRST_ID);
  await ctx.depart();
  await ctx.expire();
  await ctx.solve(FIRST_ID + 1);
  await ctx.commit();
  await ctx.complete();
  assert.deepEqual(ctx.tasks(), [[FIRST_ID, S.PAGE_PASSED, null]]);
});

test('в том же документе после ухода формы повторы ограничивает только max_attempts', async t => {
  const ctx = setup(t, { max_attempts: 3 });
  await ctx.queue.enqueue(widget);
  await ctx.solve(FIRST_ID);
  await ctx.depart();
  for (const taskId of [FIRST_ID, FIRST_ID + 1]) {
    assert.equal((await ctx.expire(taskId)).ok, true);
    assert.equal((await ctx.expire(taskId)).error, REASON.TASK_CHANGED, 'событие прежней задачи');
    await ctx.solve(taskId + 1);
  }
  assert.deepEqual([await ctx.expire(FIRST_ID + 2), ctx.posts.length], [{ ok: false, error: REASON.ATTEMPTS }, 3]);
});

test('«Решить сейчас» в новом документе снимает и след прежней попытки: дальше токен вправе истечь', async t => {
  const ctx = setup(t);
  await ctx.queue.enqueue(widget);
  await ctx.solve(FIRST_ID);
  await ctx.depart();
  await ctx.expire();
  await ctx.commit();
  await ctx.advance(1);
  assert.equal((await ctx.returned({ manual: true })).ok, true);
  await ctx.advance(0);
  await ctx.advance(TIMING.POLL_BASE_MS);
  const [[taskId]] = ctx.tasks();
  await ctx.queue.report({ ...widget, generation: 'doc-b', taskId }, S.INJECTED);
  assert.equal((await ctx.returned({ expiredTaskId: taskId })).ok, true);
});

test('запись снимка съела запас до дедлайна: POST не уходит, и после сна воркера причина та же', async t => {
  for (const [name, left, sent, state, error] of [
    ['ровно запас', TIMING.POST_MIN_LEFT_MS, 1, S.POLLING, null],
    ['на 1 мс меньше', TIMING.POST_MIN_LEFT_MS - 1, 0, S.FAILED, REASON.TIMEOUT],
  ]) {
    await t.test(name, async t => {
      const ctx = setup(t);
      await ctx.queue.enqueue(widget);
      const write = ctx.gate();
      await ctx.advance(0);
      await ctx.advance(MAX_WAIT_S * 1000 - left);
      assert.equal(ctx.posts.length, 0, 'POST ждёт записи');
      write.open();
      await ctx.settle();
      const last = () => ctx.queue.snapshot().tasks.map(task => [task.state, task.error]);
      assert.deepEqual([ctx.posts.length, last()], [sent, [[state, error]]]);
      if (!sent) assert.equal(ctx.data[STORAGE_KEYS.TASKS].tasks[0].posting, false, 'запроса не было');
      await ctx.wake();
      assert.deepEqual(last(), [[state, error]]);
    });
  }
});
