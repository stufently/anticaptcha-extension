// Проверки самого e2e-стенда: видит ли он лишний POST и повторную отправку. Браузера и сети нет:
// события подставные, время в окне тишины виртуальное, а код — тот же, что в живом прогоне.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createRegistry } from '../../src/page/registry.js';
import { TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { widgetUid } from '../../src/shared/uid.js';
import { expectSettled, SILENCE_MS } from '../e2e/assertions.mjs';
import { CALL, createLedger, settleCall, taskProblems } from '../e2e/ledger.mjs';
import { createServiceReader, contradictsRefusal } from '../e2e/service.mjs';
import { watchImages, watchService } from '../e2e/watch.mjs';

const SERVICE = { serviceUrl: 'https://anticaptcha.example.com/base/', taskPath: '/api/v1/task' };
const TASK_URL = 'https://anticaptcha.example.com/base/api/v1/task';
const json = (status, body) => async () => ({ status: () => status, json: async () => body });
const accepted = id => json(200, { task_id: id, status: 'pending' });

async function service() {
  let handler;
  const ledger = await watchService({ route: async (_match, fn) => { handler = fn; } }, SERVICE);
  const fetches = [];
  const send = (method, url, reply) => handler({
    request: () => ({ method: () => method, url: () => url, postDataBuffer: () => null }),
    fetch: options => { fetches.push(options); return reply(); },
    fulfill: async () => {}, abort: async () => {},
  });
  return { ledger, fetches, post: reply => send('POST', TASK_URL, reply), get: (path, reply) => send('GET', TASK_URL + path, reply) };
}

test('лишний POST виден, чем бы он ни кончился', async t => {
  for (const [name, reply, expected] of [
    ['обрыв сети', async () => { throw new Error('сеть'); }, 'POST №2: обрыв, создана ли задача — неизвестно'],
    ['429', json(429, { detail: 'quota' }), 'POST №2: отбит по квоте (HTTP 429)'],
    ['500', json(500, {}), 'POST №2: сбой сервиса, создана ли задача — неизвестно (HTTP 500)'],
    ['401', json(401, {}), 'POST №2: HTTP-ошибка (HTTP 401)'],
    ['битый JSON', async () => ({ status: () => 200, json: async () => { throw new SyntaxError('x'); } }), 'POST №2: ответ не JSON'],
    ['нет номера', json(200, { status: 'pending' }), 'POST №2: в ответе нет номера задачи'],
    ['редирект', json(302, {}), 'POST №2: редирект (HTTP 302)'],
    ['тот же номер', accepted(1), 'сервис дважды вернул один номер задачи'],
    ['ещё одна задача', accepted(2), 'номера созданных задач не те, что у виджетов'],
  ]) {
    await t.test(name, async () => {
      const { ledger, post } = await service();
      await post(accepted(1));
      assert.deepEqual(taskProblems(ledger, [1]), [], 'до лишнего запроса всё сходится');
      await post(reply);
      const problems = taskProblems(ledger, [1]);
      assert.ok(problems.includes('POST задачи: 2, ждали 1'), problems.join('; '));
      assert.ok(problems.includes(expected), problems.join('; '));
    });
  }
});

test('опрос: чужая задача, ответ не о той и редирект; сам стенд по редиректам не ходит', async () => {
  const { ledger, fetches, post, get } = await service();
  await post(accepted(7));
  await get('/7', json(200, { task_id: 7, status: 'pending' }));
  assert.deepEqual(taskProblems(ledger, [7]), []);
  await get('/8', json(200, { task_id: 8, status: 'pending' }));
  await get('/7', json(200, { task_id: 9, status: 'solved', result: { token: 'x' } }));
  await get('/7', json(302, {}));
  await get('/7/extra', json(200, {}));
  assert.deepEqual(taskProblems(ledger, [7]), ['опрошено чужих задач: 1', 'ответов о другой задаче: 1',
    'редиректов при опросе: 1', 'посторонних запросов к сервису: 1']);
  assert.ok(fetches.every(({ maxRedirects }) => maxRedirects === 0));
});

/** Стенд после отправки формы: одна решённая задача, событие уже пришло. events — [мс окна, действие]. */
function settledStand(events = []) {
  const ledger = createLedger(SERVICE);
  const post = reply => settleCall(ledger.open({ method: 'POST', url: TASK_URL }), { status: 200, reply });
  post({ task_id: 1 });
  const world = { state: 'injected', cause: null, background: 'injected', mark: '1', now: 0 };
  const event = { name: 'solved', taskId: 1, type: 'turnstile', uid: 'turnstile:1x000000:0-0', submitted: false };
  const journal = [event];
  const submits = [{}];
  const page = {
    locator: () => ({ evaluate: async () => world.mark }),
    waitForTimeout: async ms => {
      for (const [at, act] of events) if (at > world.now && at <= world.now + ms) act({ world, submits, post, ledger, journal, event });
      world.now += ms;
    },
  };
  const stand = { page, submits, service: ledger, journal,
    background: async () => ({ stateOf: async () => world.background }) };
  const widget = { evaluateAll: async () => [world.state, world.cause, '1'],
    evaluate: async () => ({ type: 'turnstile', path: '0-0' }) };
  return () => expectSettled(stand, { solved: [{ widget, taskId: 1 }], submits: 1, sent: true });
}

test('после события окно тишины не короче ожидания навигации, и всё проверяется после него', async t => {
  assert.ok(SILENCE_MS >= TIMING.NAV_WAIT_MS);
  await settledStand()();
  for (const [name, at, act, message] of [
    ['повторная отправка через 5 с', 5_000, ({ submits }) => submits.push({}), /число отправок формы/],
    ['повторная отправка на исходе NAV_WAIT_MS', TIMING.NAV_WAIT_MS, ({ submits }) => submits.push({}), /число отправок формы/],
    ['вторая задача', 10_000, ({ post }) => post({ task_id: 2 }), /расхождения в учёте задач/],
    ['лишний POST без ответа', 10_000, ({ ledger }) => ledger.open({ method: 'POST', url: TASK_URL }), /расхождения в учёте задач/],
    ['виджет ушёл в отказ', 10_000, ({ world }) => { world.state = 'failed'; }, /виджет остался с ответом/],
    ['отметка снята', 10_000, ({ world }) => { world.mark = null; }, /форму отправило расширение/],
    ['у виджета появилась причина ошибки', 10_000, ({ world }) => { world.cause = REASON.QUOTA; }, /виджет остался с ответом/],
    ['второе событие', 10_000, ({ journal, event }) => journal.push({ ...event, submitted: true }), /событий solved задачи 1: 2/],
    ['failed той же задачи', 10_000, ({ journal, event }) => journal.push({ ...event, name: 'failed' }), /событий failed: 1/],
    ['фон объявил проход', 10_000, ({ world }) => { world.background = 'page_passed'; }, /в фоне/],
  ]) await t.test(name, () => assert.rejects(settledStand([[at, act]]), message));
});

test('контрольное чтение: только своя задача, без редиректов', async () => {
  const options = [];
  const reader = body => createServiceReader({ url: 'https://anticaptcha.example.com', key: 'k', taskPath: '/t',
    fetchImpl: async (_url, init) => { options.push(init); return new Response(JSON.stringify(body)); } });
  assert.equal(await reader({ task_id: 1, status: 'solved', result: { text: 'AB12' } }).answer(1, 'text'), 'AB12');
  await assert.rejects(reader({ task_id: 2, status: 'solved', result: { text: 'AB12' } }).answer(1, 'text'), /не о задаче 1/);
  await assert.rejects(reader({ task_id: 1, status: 'solved', result: { text: 12 } }).answer(1, 'text'), /нет text/);
  assert.ok(options.every(({ redirect }) => redirect === 'error'));
});

test('отказ расширения правдив, только если текста у сервиса нет', () => {
  for (const [reply, honest] of [
    [{ status: 'failed' }, true], [{ status: 'failed', result: null }, true],
    [{ status: 'solved', result: { text: ' ' } }, true], [{ status: 'solved', result: { text: 12 } }, true],
    [{ status: 'failed', result: { text: 'AB12' } }, false], [{ status: 'solved', result: { text: 'AB12' } }, false],
    [{ status: 'processing' }, false],
  ]) assert.equal(contradictsRefusal(reply) === null, honest, JSON.stringify(reply));
});

test('код картинки привязан к её адресу и к тому, кто её просил', () => {
  let listener;
  const images = watchImages({ on: (_name, fn) => { listener = fn; } }, { host: 'example.com' });
  const respond = (url, status, worker) => listener({ url: () => url, status: () => status,
    request: () => ({ serviceWorker: () => worker }) });
  respond('http://example.com/a.png', 200, null);
  respond('http://example.com/b.png', 404, {});
  respond('http://cdn.example.net/a.png', 404, {});
  assert.deepEqual(images('/a.png'), { page: [200], background: [], others: 1 });
  assert.deepEqual(images('/b.png'), { page: [], background: [404], others: 1 });
});

test('фикстура истечения видит настоящий reset() моста и честно говорит, если не видит', () => {
  const html = readFileSync(new URL('../../fixtures/token-expired.html', import.meta.url), 'utf8');
  const open = turnstile => {
    const { window } = new JSDOM(html, { runScripts: 'dangerously', url: 'http://example.com/token-expired.html' });
    window.turnstile = turnstile;
    return window;
  };
  let resets = 0;
  const win = open({ render: () => 'w', reset: () => { resets += 1; } });
  const registry = createRegistry({ win, doc: win.document });
  registry.install();
  const container = win.document.querySelector('.cf-turnstile');
  const uid = widgetUid('turnstile', container.dataset.sitekey, container);
  assert.equal(registry.inject(uid, 'token').ok, true);
  assert.equal(win.expireFixtureToken(), true);
  const result = win.document.getElementById('fixture-result');
  assert.equal(result.getAttribute('data-reset-count'), null, 'само истечение сбросом не считается');
  assert.equal(registry.reset(uid).ok, true);
  assert.deepEqual([result.getAttribute('data-reset-count'), resets], ['1', 1]);
  assert.ok(result.fixtureResetAt <= Date.now());
  assert.equal(open(Object.freeze({ reset() {} })).expireFixtureToken(), false);
  assert.equal(open(undefined).expireFixtureToken(), false);
});

test('запрос вне известных путей не хранит свой адрес', () => {
  const ledger = createLedger(SERVICE);
  const call = ledger.open({ method: 'GET', url: 'https://anticaptcha.example.com/base/secret-path?key=1' });
  assert.equal(call.kind, CALL.OTHER);
  assert.doesNotMatch(JSON.stringify(ledger.calls), /secret-path|key=/);
});
