// Учёт запросов на настоящем перехватчике: токен сервиса не выходит наружу, повторы судятся по правилам
// SPEC §7.2, третью задачу видно. Токены синтетические, но длинные, как у провайдеров.
import assert from 'node:assert/strict';
import test from 'node:test';
import { expectOnlyToken, expectTasks } from '../e2e/assertions.mjs';
import { taskProblems } from '../e2e/ledger.mjs';
import { CANARY, scrub, syntheticToken } from '../e2e/secrets.mjs';
import { watchService } from '../e2e/watch.mjs';

const SERVICE = { serviceUrl: 'https://anticaptcha.example.com/base/', taskPath: '/api/v1/task' };
const TASK_URL = 'https://anticaptcha.example.com/base/api/v1/task';
const REAL = `0.${'Synthetic-Provider_Token'.repeat(30)}.${'f'.repeat(64)}`;
const reply = (status, body) => async () => ({ status: () => status, json: async () => body });
const created = id => reply(200, { task_id: id, status: 'pending' });
const broken = code => async () => { throw Object.assign(new Error(`${code} 192.0.2.1`), { code }); };

async function stand(options = {}) {
  let match;
  let handler;
  const ledger = await watchService({ route: async (...args) => { [match, handler] = args; } }, { ...SERVICE, ...options });
  /** Что получил браузер на запрос. */
  const send = async (method, path, answer) => {
    const sent = [];
    await handler({
      request: () => ({ method: () => method, url: () => TASK_URL + path, postDataBuffer: () => null }),
      fetch: answer, fulfill: async body => { sent.push(body); }, abort: async () => { sent.push('обрыв'); },
    });
    assert.equal(sent.length, 1);
    return sent[0];
  };
  return { ledger, match, post: answer => send('POST', '', answer), get: (id, body) => send('GET', `/${id}`, reply(200, body)) };
}

test('токен сервиса до браузера не доходит, значение стенда привязано к задаче', async () => {
  const { ledger, match, post, get } = await stand();
  assert.deepEqual([match(new URL(TASK_URL)), match(new URL('https://example.com/api/v1/task'))], [true, false]);
  await post(created(7));
  const solved = await get(7, { task_id: 7, status: 'solved', result: { token: REAL, raw: REAL } });
  assert.deepEqual(solved, { status: 200, json: { task_id: 7, status: 'solved', result: { token: syntheticToken(7) } } });
  assert.ok(!JSON.stringify([solved, ledger.calls]).includes(REAL.slice(0, 24)));
  assert.notEqual(syntheticToken(7), syntheticToken(8));
  for (const id of [1, 7, 10_000]) assert.ok(!syntheticToken(id).slice(0, 8).includes(CANARY.slice(0, 3)), 'разрешённый префикс чист');
});

test('ответ без токена идёт как есть: пустой токен не становится решением', async () => {
  const { get } = await stand();
  for (const result of [{ token: '' }, { token: '  ' }, { token: null }, { text: 'AB12' }, null]) {
    const sent = await get(7, { task_id: 7, status: 'solved', result });
    assert.deepEqual(Object.keys(sent), ['response'], JSON.stringify(result));
  }
});

test('готовое решение придержано до release(), промежуточные ответы — нет', async () => {
  const { ledger, get } = await stand({ withhold: true });
  assert.deepEqual(Object.keys(await get(7, { task_id: 7, status: 'pending' })), ['response']);
  const final = { task_id: 7, status: 'solved', result: { token: REAL } };
  assert.deepEqual((await get(7, final)).json, { task_id: 7, status: 'processing' });
  ledger.release();
  assert.equal((await get(7, final)).json.result.token, syntheticToken(7));
});

test('сообщения проверок и чистка строк не показывают ни своего токена, ни чужого', () => {
  assert.throws(() => expectOnlyToken([REAL], syntheticToken(7), 'тело'), ({ message }) =>
    /только токен своей задачи/.test(message) && ![REAL, CANARY].some(text => message.includes(text)));
  // Рядом с маркером скрыта вся строка, соседние остаются читаемыми.
  assert.equal(scrub(`до\nполе ${syntheticToken(7)}:хвост токена\nпосле`, []), 'до\n***\nпосле');
});

test('повтор POST оправдан только отбитой попыткой, паузой из SPEC и принятым ответом', async t => {
  const quota = reply(429, { detail: 'quota' });
  const refused = broken('ECONNREFUSED');
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  // Шаги: [мс после прошлого ответа, ответ].
  for (const [name, steps, expected] of [
    ['429, пауза, принят', [[0, quota], [10_000, created(1)]], null],
    ['429 и сразу повтор', [[0, quota], [5_000, created(1)]], /POST №2: повтор раньше паузы/],
    ['429 дважды', [[0, quota], [10_000, quota], [10_000, created(1)]], /POST №3: повторов после «отбит по квоте» больше 1/],
    ['соединение не открылось трижды', [[0, refused], [1_500, refused], [3_000, refused], [6_000, created(1)]], null],
    ['паузы не растут', [[0, refused], [1_500, refused], [1_500, created(1)]], /POST №3: повтор раньше паузы/],
    ['соединение не открылось четырежды',
      [[0, refused], [1_500, refused], [3_000, refused], [6_000, refused], [12_000, created(1)]], /больше 3/],
    ['429 без продолжения', [[0, created(1)], [0, quota]], /POST задачи: 2, ждали 1/],
    ['500, потом принят', [[0, reply(500, {})], [10_000, created(1)]], /POST №1: сбой сервиса, создана ли задача — неизвестно/],
    ['обрыв, потом принят', [[0, broken('ECONNRESET')], [10_000, created(1)]], /POST №1: обрыв, создана ли задача — неизвестно/],
    ['429 с номером задачи', [[0, reply(429, { task_id: 5 })], [10_000, created(1)]], /POST №1: HTTP-ошибка/],
  ]) {
    await t.test(name, async () => {
      const { ledger, post } = await stand();
      for (const [pause, answer] of steps) {
        t.mock.timers.tick(pause);
        await post(answer);
      }
      const problems = taskProblems(ledger, [1]).join('; ');
      if (expected) assert.match(problems, expected);
      else assert.equal(problems, '');
      assert.ok(!JSON.stringify(ledger.calls).includes('192.0.2.1'), 'текст ошибки не хранится');
    });
  }
});

test('третья задача видна: номера называет виджет, а не журнал', async () => {
  const { ledger, post } = await stand();
  for (const id of [1, 2]) await post(created(id));
  expectTasks({ service: ledger }, [1, 2]);
  await post(created(3));
  for (const shown of [[1, 2], [1, 3]]) {
    assert.throws(() => expectTasks({ service: ledger }, shown), /POST задачи: 3, ждали 2/);
  }
});
