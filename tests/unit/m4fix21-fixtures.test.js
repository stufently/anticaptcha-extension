// Фикстуры и проверки сценариев 13–15 без браузера: скрипты страниц настоящие, провайдер и запись
// ответа подставные. Здесь доказано, что стенд увидит нарушение; как ведёт себя браузер — нет.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM, VirtualConsole } from 'jsdom';
import { detectImageCaptcha } from '../../src/content/detectors.js';
import { FIELD_EVENTS, STATE } from '../../src/shared/constants.js';
import { markCount } from '../e2e/assertions.mjs';
import { NO_TASK } from '../e2e/background.mjs';
import { formProblems, readFormFacts } from '../e2e/form-facts.mjs';
import { createLedger, settleCall } from '../e2e/ledger.mjs';
import { expectPassKept } from '../e2e/navigation.mjs';

const TOKEN = 'fixture-token-0123456789';
const FIELD = 'cf-turnstile-response';

/** Страница с её скриптами. posts — отправки: { prevented, body }, где body — данные на момент submit. */
function open(name) {
  const html = readFileSync(new URL(`../../fixtures/${name}.html`, import.meta.url), 'utf8');
  const posts = [];
  const fetched = [];
  const { window } = new JSDOM(html, {
    runScripts: 'dangerously', url: `http://example.com/${name}.html`, virtualConsole: new VirtualConsole(),
    beforeParse(win) {
      win.fetch = async (_url, { body }) => { fetched.push(new Map(body)); return { ok: true }; };
      // Раньше обработчиков страницы: они вправе форму сбросить.
      win.addEventListener('submit', event => {
        const post = { body: new Map(new win.FormData(event.target)), prevented: null };
        posts.push(post);
        queueMicrotask(() => { post.prevented = event.defaultPrevented; });
      }, true);
    },
  });
  const { document } = window;
  let callback = () => {};
  if (window.onTurnstileLoad) {
    window.turnstile = { render(container, options) {
      ({ callback } = options);
      container.append(Object.assign(document.createElement('input'), { type: 'hidden', name: FIELD }));
    } };
    window.onTurnstileLoad();
  }
  const field = document.querySelector(`[name="${FIELD}"], [name="code"]`);
  const say = () => { for (const type of FIELD_EVENTS) field.dispatchEvent(new window.Event(type, { bubbles: true })); };
  const scope = { locator: selector => ({ evaluate: async (fn, arg) => fn(document.querySelector(selector), arg) }) };
  return { window, document, field, posts, fetched, scope, say,
    /** Как расширение: значение, события, затем колбэк провайдера. */
    fill(value = TOKEN) { field.value = value; say(); callback(value); },
    result: scope.locator('#fixture-result') };
}

test('состав формы: страница собирает факты, стенд сверяет их и тело POST', async t => {
  const { fill, document, posts, result } = open('formdata');
  assert.deepEqual(formProblems(await readFormFacts(result), []), ['страница не собрала FormData']);
  fill();
  document.getElementById('fixture-form').requestSubmit();
  const facts = await readFormFacts(result);
  const names = [...posts[0].body.keys()];
  assert.deepEqual(formProblems(facts, names), []);
  assert.ok(!JSON.stringify(facts).includes(TOKEN), 'значений в фактах нет');

  const without = name => names.filter(item => item !== name);
  for (const [name, change, body, expected] of [
    ['токена в форме нет', { names: without(FIELD), token: false }, without(FIELD),
      [`FormData: нет ${FIELD}`, `тело POST: нет ${FIELD}`, 'FormData: токен не тот, что получил колбэк']],
    ['чужой токен', { token: false }, names, ['FormData: токен не тот, что получил колбэк']],
    ['hidden не попал', { names: without('probe_hidden') }, names, ['FormData: нет probe_hidden']],
    ['readonly не ушёл', {}, without('probe_readonly'), ['тело POST: нет probe_readonly']],
    ['поле в legend не ушло', {}, without('probe_in_legend'), ['тело POST: нет probe_in_legend']],
    ['disabled попал', { names: [...names, 'probe_disabled'] }, names, ['FormData: лишнее probe_disabled']],
    ['поле из fieldset ушло', {}, [...names, 'probe_in_fieldset'], ['тело POST: лишнее probe_in_fieldset']],
    ['legend сочли полем', { names: [...names, 'probe_legend'] }, names, ['FormData: лишнее probe_legend']],
    ['незнакомое имя только считаем', {}, [...names, TOKEN], ['тело POST: незнакомых полей 1']],
    [':disabled и отправка разошлись', { disagree: 1 }, names, ['участие поля в отправке расходится с :disabled']],
  ]) await t.test(name, () => assert.deepEqual(formProblems({ ...facts, ...change }, body), expected));
});

test('состав формы: чужое значение в поле страница замечает сама', async () => {
  const { fill, field, document, result } = open('formdata');
  fill();
  field.value = 'другое';
  document.getElementById('fixture-form').requestSubmit();
  assert.equal((await readFormFacts(result)).token, false);
});

test('счётчик событий: повтор на том же поле виден, второе поле и пустое значение — не повтор', async t => {
  for (const name of ['field-events', 'image-text-events']) {
    await t.test(name, async () => {
      const counts = ({ scope }) => Promise.all(FIELD_EVENTS.map(type => markCount(scope, type)));
      const page = open(name);
      assert.deepEqual(await counts(page), [0, 0], 'событий не было');
      page.fill();
      assert.deepEqual(await counts(page), [1, 1]);
      const twin = page.field.cloneNode();
      page.field.after(twin);
      twin.value = TOKEN;
      for (const type of FIELD_EVENTS) twin.dispatchEvent(new page.window.Event(type, { bubbles: true }));
      assert.deepEqual(await counts(page), [1, 1], 'другое поле с тем же именем');
      page.field.value = '';
      page.say();
      assert.deepEqual(await counts(page), [1, 1], 'очистка');
      page.field.value = TOKEN;
      page.say();
      assert.deepEqual(await counts(page), [2, 2], 'повтор');
    });
  }
});

test('отправка из change: ответ уходит с формой, поле сразу пустое, повтор события даёт вторую отправку', async t => {
  for (const [name, ajax, emptied] of [
    ['submit-on-change', false, true], ['image-text-submit-on-change', false, true],
    // reset() скрытому полю значение не возвращает: у Turnstile токен остаётся.
    ['submit-on-change-ajax', true, false], ['image-text-submit-on-change-ajax', true, true],
  ]) {
    await t.test(name, async () => {
      const { fill, field, posts, fetched, scope } = open(name);
      fill();
      await new Promise(resolve => { setImmediate(resolve); });
      assert.deepEqual(posts.map(({ body, prevented }) => [body.get(field.name), prevented]), [[TOKEN, ajax]]);
      assert.equal(field.value, emptied ? '' : TOKEN);
      assert.deepEqual(fetched.map(body => body.get(field.name)), ajax ? [TOKEN] : []);
      assert.equal(await markCount(scope, 'ajax'), ajax ? 1 : 0);
      fill();
      assert.equal(posts.length, 2);
    });
  }
});

test('поле другой формы: детектор его находит, а с формой картинки оно не уходит', () => {
  const { document, field, fill, posts } = open('image-text-other-form');
  const [profile, ...extra] = detectImageCaptcha(document);
  assert.deepEqual([profile.field === field, extra.length], [true, 0]);
  fill('AB12');
  for (const id of ['fixture-form', 'other']) document.getElementById(id).requestSubmit();
  assert.deepEqual(posts.map(({ body }) => [...body]), [[['probe_hidden', '1']], [['code', 'AB12']]]);
});

test('после прохода стенд видит вторую отправку, вторую задачу, отказ и отзыв прохода', async t => {
  const run = act => {
    const url = 'https://anticaptcha.example.com/api/v1/task';
    const service = createLedger({ serviceUrl: 'https://anticaptcha.example.com', taskPath: '/api/v1/task' });
    const post = id => settleCall(service.open({ method: 'POST', url }), { status: 200, reply: { task_id: id } });
    post(1);
    const world = { post, submits: [{}], journal: [], state: STATE.PAGE_PASSED };
    const page = { waitForTimeout: async () => act(world) };
    return expectPassKept({ page, service, submits: world.submits, journal: world.journal },
      { stateOf: async () => world.state }, 1);
  };
  await run(() => {});
  await run(world => { world.state = NO_TASK; }); // фон убрал задачу по сроку
  for (const [name, act, message] of [
    ['вторая отправка', ({ submits }) => submits.push({}), /число отправок формы/],
    ['вторая задача', ({ post }) => post(2), /расхождения в учёте задач/],
    ['отказ', ({ journal }) => journal.push({ name: 'failed', taskId: 1 }), /событий failed: 1/],
    ['проход отозван', world => { world.state = STATE.FAILED; }, /проход не отозван/],
  ]) await t.test(name, () => assert.rejects(run(act), message));
});
