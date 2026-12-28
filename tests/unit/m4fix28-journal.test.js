// Снимок атрибутов виджета в журнале стенда: что в него попадает и что стенд по нему доказывает.
// Событие без DOM-маркера (SPEC §10) — провал сценария, а не успех.
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createPageState } from '../../src/content/page-state.js';
import { relayEvents } from '../../src/page/event-relay.js';
import { DOM_ATTR, STATE } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { containerOfUid, widgetUid } from '../../src/shared/uid.js';
import { eventProblems, watchEvents } from '../e2e/journal.mjs';
import { injectedTaskOf } from '../e2e/navigation.mjs';
import { ABSENT, UNEXPECTED } from '../e2e/safe.mjs';

const TYPE = 'image_text';
const SECRET = 'секрет страницы';
const PAGE = '<body><p></p><form><span></span><div><img></div></form></body>';
const INJECTED = { type: TYPE, state: STATE.INJECTED, cause: ABSENT, taskId: 1 };

async function observed() {
  const { window } = new JSDOM(PAGE, { runScripts: 'outside-only' });
  const journal = await watchEvents({
    exposeBinding: async (name, deliver) => { window[name] = text => { deliver({}, text); }; },
    addInitScript: async (script, arg) => { window.eval(`(${script})`)(arg); },
  });
  const node = window.document.querySelector('img');
  const uid = widgetUid(TYPE, 'code', node);
  const mark = attributes => {
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(DOM_ATTR[name], value);
  };
  const fire = (name, detail) => window.dispatchEvent(new window.CustomEvent(`anticaptcha:${name}`,
    { detail: { taskId: 1, type: TYPE, widgetUid: uid, ...detail } }));
  return { window, journal, node, uid, mark, fire };
}

test('снимок: атрибуты узла из widgetUid, нет атрибута — не то же, что чужое слово или нет узла', async t => {
  const none = { type: ABSENT, state: ABSENT, cause: ABSENT, taskId: ABSENT };
  const strange = { type: UNEXPECTED, state: UNEXPECTED, cause: UNEXPECTED, taskId: UNEXPECTED };
  for (const [name, marks, detail, expected] of [
    ['вписан', { WIDGET: TYPE, STATE: STATE.INJECTED, TASK: '1' }, {}, INJECTED],
    ['отказ с причиной', { WIDGET: TYPE, STATE: STATE.FAILED, ERROR: REASON.TIMEOUT }, {},
      { type: TYPE, state: STATE.FAILED, cause: REASON.TIMEOUT, taskId: ABSENT }],
    ['атрибутов нет', {}, {}, none],
    ['чужие слова', { WIDGET: SECRET, STATE: SECRET, ERROR: SECRET, TASK: SECRET }, {}, strange],
    ['пустые значения', { WIDGET: '', STATE: '', ERROR: '', TASK: '' }, {}, strange],
    ['пути нет', {}, { widgetUid: undefined }, null],
    ['путь в никуда', {}, { widgetUid: `${TYPE}:code:7-7-7` }, null],
  ]) {
    await t.test(name, async () => {
      const { journal, node, uid, mark, fire, window } = await observed();
      assert.equal(containerOfUid(uid, window.document.body), node);
      mark(marks);
      fire('status', { state: STATE.INJECTED, ...detail });
      assert.deepEqual(journal.map(({ dom }) => dom), [expected]);
      assert.ok(!JSON.stringify(journal).includes(SECRET));
    });
  }
});

test('сверка solved и failed от снимка не зависит', async () => {
  const { journal, mark, fire } = await observed();
  const solved = [{ taskId: 1, place: null }];
  fire('solved', { submitted: false });
  assert.deepEqual(eventProblems(journal, solved), []);
  mark({ STATE: SECRET, TASK: '2' });
  fire('failed', { error: REASON.TIMEOUT });
  assert.deepEqual(eventProblems(journal, solved), ['событий failed: 1']);
});

test('injected засчитан, только если его подтвердили и событие, и атрибуты', async t => {
  const right = { WIDGET: TYPE, STATE: STATE.INJECTED, TASK: '1' };
  for (const [name, marks, detail, expected] of [
    ['оба следа', right, {}, null],
    ['маркера нет', {}, {}, /атрибуты виджета/],
    ['номер другой', { ...right, TASK: '2' }, {}, /атрибуты виджета/],
    ['состояние прежнее', { ...right, STATE: STATE.POLLING }, {}, /атрибуты виджета/],
    ['в атрибуте причина', { ...right, ERROR: REASON.TIMEOUT }, {}, /атрибуты виджета/],
    ['узла нет', right, { widgetUid: `${TYPE}:code:7` }, /узел виджета/],
  ]) {
    await t.test(name, async () => {
      const { journal, mark, fire } = await observed();
      mark(marks);
      fire('status', { state: STATE.INJECTED, ...detail });
      const seen = injectedTaskOf({ journal }, TYPE);
      if (expected) await assert.rejects(seen, expected);
      else assert.equal(await seen, 1);
    });
  }
});

// Настоящий page-state: событие он шлёт и тогда, когда писать атрибуты уже некуда.
test('контейнер убран из документа: событие есть, маркера нет — это не успех', async () => {
  const { window, journal, node, uid } = await observed();
  relayEvents(window);
  const entry = { uid, taskId: 1, state: STATE.INJECTED, error: null, emitted: {}, profile: { type: TYPE, container: node } };
  const page = createPageState({ win: window, version: '1', entries: () => [entry] });
  node.remove();
  page.publish(entry, { changed: true });
  assert.deepEqual(journal.map(({ state, dom }) => [state, dom]), [[STATE.INJECTED, null]]);
  await assert.rejects(injectedTaskOf({ journal }, TYPE), /узел виджета/);
});
