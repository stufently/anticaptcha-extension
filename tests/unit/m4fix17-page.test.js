// Наблюдение за страницей: журнал событий, место виджета и навигация по шагам. Браузера нет: функции
// стенда, которые исполняются на странице, работают в JSDOM, остальное — подставные объекты Playwright.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { detectWidgets } from '../../src/content/detectors.js';
import { createEntry } from '../../src/content/entry.js';
import { createPageState } from '../../src/content/page-state.js';
import { relayEvents } from '../../src/page/event-relay.js';
import { DOM_ATTR, STATE, TIMING } from '../../src/shared/constants.js';
import { domPathKey, widgetUid } from '../../src/shared/uid.js';
import { createFixtureServer } from '../../tools/fixture-server.mjs';
import { eventProblems, placeOf, watchEvents } from '../e2e/journal.mjs';
import { walkNavigation } from '../e2e/navigation.mjs';
import { HOLD_PATH, watchSubmits } from '../e2e/watch.mjs';

const SITE_KEY = '1x00000000000000000000AA';
const PAGE = `<body><p></p><form id="fixture-form"><div ${DOM_ATTR.WIDGET}="turnstile"></div>
<div ${DOM_ATTR.WIDGET}="turnstile"></div></form></body>`;

async function observed(html = PAGE) {
  const { window } = new JSDOM(html,{ runScripts: 'outside-only' });
  const journal = await watchEvents({
    exposeBinding: async (name, deliver) => { window[name] = text => { deliver({}, text); }; },
    addInitScript: async (script, arg) => { window.eval(`(${script})`)(arg); },
  });
  const widgets = [...window.document.querySelectorAll(`[${DOM_ATTR.WIDGET}]`)];
  const uidOf = node => widgetUid('turnstile', SITE_KEY, node);
  const locator = node => ({ evaluate: async (fn, arg) => fn(node, arg) });
  const fire = (name, detail) => window.dispatchEvent(new window.CustomEvent(`anticaptcha:${name}`, { detail }));
  const solved = (taskId, node, extra) =>
    fire('solved', { taskId, type: 'turnstile', widgetUid: uidOf(node), submitted: false, ...extra });
  return { window, journal, widgets, locator, fire, solved };
}

test('место виджета стенд считает так же, как расширение в widgetUid', async () => {
  const { widgets, locator } = await observed();
  for (const node of widgets) assert.deepEqual(await placeOf(locator(node)), { type: 'turnstile', path: domPathKey(node) });
});

test('журнал событий лежит вне страницы и сверяется целиком', async t => {
  for (const [name, act, expected] of [
    ['по одному на задачу', () => {}, []],
    ['второе событие той же задачи', ({ solved, widgets }) => solved(1, widgets[0]), ['событий solved задачи 1: 2, ждали 1']],
    ['submitted: true', ({ journal, solved, widgets }) => { journal.shift(); solved(1, widgets[0], { submitted: true }); },
      ['submitted в solved задачи 1 — не false']],
    ['submitted не передан', ({ journal, solved, widgets }) => { journal.shift(); solved(1, widgets[0], { submitted: undefined }); },
      ['submitted в solved задачи 1 — не false']],
    ['чужой виджет', ({ journal, solved, widgets }) => { journal.shift(); solved(1, widgets[1]); },
      ['solved задачи 1: чужой тип или виджет']],
    ['чужой тип', ({ journal, solved, widgets }) => { journal.shift(); solved(1, widgets[0], { type: 'hcaptcha' }); },
      ['solved задачи 1: чужой тип или виджет']],
    ['события нет', ({ journal }) => { journal.shift(); }, ['событий solved задачи 1: 0, ждали 1']],
    ['третья задача', ({ solved, widgets }) => solved(3, widgets[0]), ['событий solved о других задачах: 1']],
    ['без номера', ({ fire }) => fire('solved'), ['событий solved о других задачах: 1']],
    ['отказ', ({ fire }) => fire('failed', { taskId: 1 }), ['событий failed: 1']],
  ]) {
    await t.test(name, async () => {
      const page = await observed();
      const { journal, widgets, locator, solved, window } = page;
      assert.deepEqual(Object.keys(window).filter(key => key.startsWith('stand')), [], 'имени доставки на странице нет');
      const expectation = [];
      for (const [index, node] of widgets.entries()) {
        solved(index + 1, node);
        expectation.push({ taskId: index + 1, place: await placeOf(locator(node)) });
      }
      act(page);
      assert.deepEqual(eventProblems(journal, expectation), expected);
    });
  }
  // Необязательное событие: его может не быть, но пришедшее обязано быть верным и одним.
  const optional = [{ taskId: 1, place: null, mayMiss: true }];
  const event = { name: 'solved', taskId: 1, type: 'turnstile', uid: 'x', submitted: false };
  for (const [journal, problems] of [[[], 0], [[event], 0], [[event, event], 1], [[{ ...event, submitted: true }], 1]]) {
    assert.equal(eventProblems(journal, optional).length, problems);
  }
});

// Чем журнал кормит само расширение: детектор, page-state и event-relay — из src/. Ошибка здесь
// означала бы ложный отказ во всех живых сценариях.
test('настоящие события расширения сходятся с ожиданием на каждой фикстуре живого прогона', async t => {
  for (const [fixture, widgets] of [
    ['turnstile', 1], ['hcaptcha', 1], ['recaptcha-v2', 1], ['two-widgets', 2], ['payment-form', 1], ['frame-widget', 1],
    ['submit-frame-target', 1], ['submit-ajax', 1], ['token-expired', 1], ['image-text', 1], ['image-text-png', 1],
    ['image-text-svg', 1], ['image-text-once', 1], ['image-text-huge', 1], ['image-text-outside', 1], ['image-text-payment', 1],
  ]) {
    await t.test(fixture, async () => {
      const { window, journal, locator } = await observed(readFileSync(new URL(`../../fixtures/${fixture}.html`, import.meta.url), 'utf8'));
      relayEvents(window);
      const entries = detectWidgets(window.document).map(profile => createEntry(profile));
      assert.equal(entries.length, widgets);
      const page = createPageState({ win: window, version: '1', entries: () => entries });
      const expected = [];
      for (const [index, entry] of entries.entries()) {
        // Форма ушла: до срока события нет, а при уходе документа оно честное — submitted: false.
        Object.assign(entry, { taskId: index + 1, state: STATE.INJECTED, left: true });
        page.publish(entry, { changed: true });
        page.solved(entry);
        assert.equal(journal.filter(({ name }) => name !== 'status').length, index);
        page.solved(entry, { final: true });
        page.solved(entry, { final: true });
        const place = await placeOf(locator(window.document.querySelector(`[${DOM_ATTR.TASK}="${index + 1}"]`)));
        expected.push({ taskId: index + 1, place });
      }
      assert.deepEqual(eventProblems(journal, expected), []);
      // Истечение — не отказ: события failed при смене задачи быть не должно.
      Object.assign(entries[0], { state: STATE.EXPIRED });
      page.publish(entries[0], { changed: true });
      assert.deepEqual(eventProblems(journal, expected), []);
    });
  }
});

async function submitter(t, options) {
  const server = createFixtureServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const routes = [];
  const frame = {};
  const page = { mainFrame: () => frame, route: async (match, handler) => { routes.push({ match, handler }); } };
  const watched = await watchSubmits(page, { host: 'example.com', port: server.address().port, ...options });
  const answers = [];
  const go = path => routes.find(({ match }) => match(new URL(`http://example.com${path}`))).handler({
    request: () => ({ frame: () => frame, postData: () => 'code=AB12' }),
    fetch: ({ url }) => fetch(url, { method: 'POST' }),
    fulfill: async answer => { answers.push(answer); }, abort: async () => { answers.push('обрыв'); },
  });
  return { ...watched, answers, go };
}

test('отправка формы: без навигации ответ 204, с удержанием — по шагам', async t => {
  const plain = await submitter(t, {});
  await plain.go('/submitted');
  assert.deepEqual(plain.answers, [{ status: 204 }]);
  assert.deepEqual([plain.submits.length, plain.submits[0].accepted, plain.submits[0].fields.get('code')], [1, true, 'AB12']);

  const { submits, gates, answers, go } = await submitter(t, { navigate: true, hold: true });
  const sent = go('/submitted');
  while (!submits[0]?.accepted) await sleep(5);
  await turn();
  assert.deepEqual(answers, [], 'сервер форму принял, а ответа браузеру ещё нет');
  gates.commit.open();
  await sent;
  assert.match(answers[0].body, /data-submitted="1"[\s\S]*<img src="\/stand-hold"/);
  const loading = go(HOLD_PATH);
  await turn();
  assert.equal(answers.length, 1, 'загрузка не закончена');
  gates.complete.open();
  await loading;
  assert.deepEqual(answers[1], { status: 204 });
});

/** Расширение, которое объявляет проход в свой момент. seen — что видят фон и popup. */
function navigation({ at = Date.now(), pass, popup = pass }) {
  let phase = 'sent';
  const order = ['sent', 'committed', 'completed'];
  const reached = moment => order.includes(moment) && order.indexOf(phase) >= order.indexOf(moment);
  const open = next => ({ open: () => { phase = next; } });
  const stand = { submits: [{ at }], gates: { commit: open('committed'), complete: open('completed') },
    page: { waitForTimeout: async () => {} } };
  const background = { stateOf: async () => (reached(pass) ? 'page_passed' : 'injected'), shows: async () => reached(popup) };
  const scope = { locator: () => ({ count: async () => (reached('committed') ? 1 : 0) }) };
  return () => walkNavigation(stand, background, { taskId: 1, type: 'turnstile', scope, passMs: 300 });
}

test('page_passed засчитан, только если появился после конца загрузки', async t => {
  await navigation({ pass: 'completed' })();
  for (const [name, options, expected] of [
    ['сразу после отправки', { pass: 'sent' }, /состояние задачи 1 в фоне/],
    ['при смене документа', { pass: 'committed' }, /прохода ещё нет/],
    ['popup раньше времени', { pass: 'completed', popup: 'committed' }, /popup объявил проход до конца загрузки/],
    ['прохода нет', {}, /состояние задачи 1 в фоне/],
    ['popup о проходе молчит', { pass: 'completed', popup: 'никогда' }, /popup показал проход/],
    ['стенд сам передержал навигацию', { pass: 'completed', at: Date.now() - TIMING.NAV_WAIT_MS }, /Сбой стенда: навигацию держали/],
  ]) await t.test(name, () => assert.rejects(navigation(options)(), expected));
});
