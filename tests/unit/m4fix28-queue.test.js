// Гонки с записью в storage.session: пока она идёт, задачу снимает запрос другого документа или от неё
// отказывается страница. Успеха о снятой задаче и платного POST за брошенную быть не должно.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createQueue } from '../../src/background/queue.js';
import { createTaskStore } from '../../src/background/task-store.js';
import { STATE as S, STORAGE_KEYS, TASK_TYPES } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { createLedger, settleCall } from '../e2e/ledger.mjs';

const SERVICE = { serviceUrl: 'https://anticaptcha.example.com', taskPath: '/api/v1/task' };
const TASK_URL = SERVICE.serviceUrl + SERVICE.taskPath;
const widget = { tabId: 1, frameId: 2, widgetUid: 'demo', generation: 'doc-a', type: TASK_TYPES.HCAPTCHA,
  siteKey: 'example', href: 'https://example.com/login' };
const picture = { tabId: 1, frameId: 2, widgetUid: 'image_text:code:0-0', generation: 'doc-a', type: TASK_TYPES.IMAGE_TEXT,
  inputData: { image: 'QUJD' }, href: 'https://example.com/login', place: 'code|body>form>img|0' };

/** Воркер с виртуальным временем. gate() держит следующие записи до open(). input — чья задача оплачена. */
function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const data = {};
  const ledger = createLedger(SERVICE);
  let held = null;
  const session = { get: async () => structuredClone(data), set: async value => {
    const copy = structuredClone(value);
    await held;
    Object.assign(data, copy);
  } };
  const apiClient = {
    createTask: async (_type, input) => {
      const taskId = ledger.attempts.length + 1;
      settleCall(ledger.open({ method: 'POST', url: TASK_URL, input }), { status: 200, reply: { task_id: taskId } });
      return { ok: true, status: 'pending', taskId };
    },
    getTask: async () => ({ ok: true, status: 'pending' }),
  };
  const spawn = () => createQueue({ apiClient, store: createTaskStore(session), getConfig: async () => ({}),
    sendToTab: async () => ({ ok: true }) });
  const settle = async () => { for (let i = 0; i < 5; i += 1) await setImmediate(); };
  return { queue: spawn(), ledger, settle,
    saved: () => data[STORAGE_KEYS.TASKS].tasks,
    run: async () => { t.mock.timers.tick(0); await settle(); },
    wake: async () => { const queue = spawn(); await queue.start(); return queue; },
    gate() {
      let open;
      held = new Promise(resolve => { open = resolve; });
      return { open: () => { held = null; open(); } };
    },
  };
}

test('задачу снял запрос другого документа, пока шла её запись: успеха о ней нет ни у кого', async t => {
  const changed = { ok: false, error: REASON.TASK_CHANGED };
  for (const [ask, request, other] of [
    ['enqueue', widget, { siteKey: 'other' }],
    ['peek', picture, { inputData: { image: 'REVG' } }],
  ]) {
    await t.test(`второй вопрос — ${ask}`, async t => {
      const { queue, ledger, gate, settle, run } = setup(t);
      const write = gate();
      const first = queue.enqueue(request);
      await settle();
      const second = queue[ask](request);
      await settle();
      const next = queue.enqueue({ ...request, ...other, generation: 'doc-b' });
      await settle();
      write.open();
      assert.deepEqual(await first, changed, 'первый вопрос');
      assert.deepEqual(await second, changed, 'второй вопрос');
      assert.equal((await next).ok, true, 'место занял новый документ');
      assert.equal(ledger.attempts.length, 0, 'до таймера оплаты нет');
      await run();
      const [{ input }, ...rest] = ledger.attempts;
      assert.equal(rest.length, 0);
      assert.ok(input.site_key === 'other' || input.image === 'REVG', 'оплачена задача нового документа, а не снятая');
    });
  }
});

test('страница отказалась от задачи, пока шла запись перед POST: запроса нет, запись честная', async t => {
  const { queue, ledger, gate, settle, run, saved, wake } = setup(t);
  await queue.enqueue(widget);
  const write = gate();
  await run();
  const refused = queue.report({ ...widget, taskId: null }, S.FAILED, REASON.IMAGE_CHANGED);
  await settle();
  write.open();
  assert.equal((await refused)?.state, S.FAILED);
  await settle();
  await run();
  assert.equal(ledger.attempts.length, 0, 'за брошенную задачу не платим');
  const facts = ({ state, error, posting }) => [state, error, posting];
  assert.deepEqual(saved().map(facts), [[S.FAILED, REASON.IMAGE_CHANGED, false]]);
  assert.deepEqual((await wake()).snapshot().tasks.map(({ state, error }) => [state, error]), [[S.FAILED, REASON.IMAGE_CHANGED]]);
});
