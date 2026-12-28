import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { BRIDGE, STATE, TASK_TYPES as T, TIMING } from '../../src/shared/constants.js';
import { createBridgeClient } from '../../src/content/bridge-client.js';
import { detectWidgets, widgetUid } from '../../src/content/detectors.js';
import { createRegistry, INJECT_ERROR } from '../../src/page/registry.js';
import { CMD_ENABLE_V3, CMD_RESET, startBridge } from '../../src/page/page-bridge.js';

const ORIGIN = 'https://shop.example.com';
const KEY = '1x00000000000000000000AA';
const V3_KEY = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';
const TOKEN = 'fixture-token-0123456789';
const FIELD = { [T.TURNSTILE]: 'cf-turnstile-response', [T.HCAPTCHA]: 'h-captcha-response', [T.RECAPTCHA_V2]: 'g-recaptcha-response' };
const settle = () => new Promise(resolve => { setImmediate(resolve); });

function page(t, body = '', { before = () => {}, install = true } = {}) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`, { url: `${ORIGIN}/form?secret=1` });
  t.after(() => dom.window.close());
  const win = dom.window;
  const seen = [];
  const logs = [];
  before(win);
  const registry = createRegistry({ win, doc: win.document, onSeen: w => seen.push(w), log: (...args) => logs.push(args) });
  if (install) registry.install();
  return { win, doc: win.document, registry, seen, logs, $: id => win.document.getElementById(id) };
}

// Ведёт себя как провайдер: поле создаёт сам, id с суффиксом, id виджета — по порядку.
function provider(doc, type, { firstId = 0 } = {}) {
  const calls = { render: [], reset: [] };
  let next = firstId;
  return {
    calls,
    render(container, params) {
      const el = typeof container === 'string' ? doc.querySelector(container) ?? doc.getElementById(container) : container;
      calls.render.push({ self: this, container, params });
      const field = doc.createElement(type === T.TURNSTILE ? 'input' : 'textarea');
      field.name = FIELD[type];
      field.id = `${FIELD[type]}-${next}`;
      el.append(field);
      return type === T.RECAPTCHA_V2 ? next++ : `w${next++}`;
    },
    reset(...args) { calls.reset.push(args); },
  };
}

// Провайдер приходит так же, как через api.js: глобал присвоен, скрипт провайдера
// загружен. Свой глобал мост в window не создаёт: для загрузчика Cloudflare
// `'turnstile' in window` означает «уже загружено», и он отказывается ставить объект.
function apiLoad(win, name, obj) {
  const src = {
    grecaptcha: 'https://www.google.com/recaptcha/api.js',
    hcaptcha: 'https://js.hcaptcha.com/1/api.js',
    turnstile: 'https://challenges.cloudflare.com/turnstile/v0/api.js',
  }[name];
  const el = win.document.createElement('script');
  el.src = src;
  win.document.head.append(el);
  win[name] = obj;
  el.dispatchEvent(new win.Event('load'));
  return obj;
}

function fakeClock(win) {
  let now = 0;
  const timers = [];
  win.setTimeout = (fn, delay = 0) => timers.push({ fn, at: now + delay });
  return async function advance(ms) {
    assert.ok(ms >= 0, 'время не идёт назад');
    const until = now + ms;
    for (;;) {
      const due = timers.filter(timer => timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      now = due.at;
      due.fn();
      await settle();
    }
    now = until;
    await settle();
  };
}

for (const [name, type] of [['grecaptcha', T.RECAPTCHA_V2], ['hcaptcha', T.HCAPTCHA], ['turnstile', T.TURNSTILE]]) {
  test(`${name}: два render → два uid, токен попадает в свой контейнер`, t => {
    const { win, doc, registry, seen, $ } = page(t, '<div id="a"></div><div id="b"></div>');
    apiLoad(win, name, provider(doc, type));
    const got = [];
    for (const id of ['a', 'b']) {
      win[name].render($(id), { sitekey: KEY, callback(token) { got.push([id, token, this]); } });
    }
    assert.deepEqual(seen.map(w => [w.type, w.siteKey, w.hasCallback]), [[type, KEY, true], [type, KEY, true]]);
    const [a, b] = seen.map(w => w.uid);
    assert.notEqual(a, b);
    assert.deepEqual([a, b], ['a', 'b'].map(id => widgetUid(type, KEY, $(id))), 'uid совпадает с detectors.js');
    assert.ok(registry.seen(a) && registry.seen(b));

    assert.deepEqual(registry.inject(b, 'token-b'), { ok: true, state: STATE.INJECTED, error: null });
    assert.equal($('b').firstChild.value, 'token-b');
    assert.equal($('a').firstChild.value, '');
    registry.inject(a, 'token-a');
    assert.equal($('a').firstChild.value, 'token-a');
    assert.equal($('b').firstChild.value, 'token-b');
    assert.deepEqual(got, [['b', 'token-b', $('b')], ['a', 'token-a', $('a')]]);
  });
}

test('обёртка сохраняет this, аргументы, результат и исключение провайдера', t => {
  const { win, doc, registry, seen, $ } = page(t, '<div id="a"></div>');
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE, { firstId: 7 }));
  const params = { sitekey: KEY };
  assert.equal(win.turnstile.render('#a', params), 'w7');
  const [call] = win.turnstile.calls.render;
  assert.equal(call.self, win.turnstile);
  assert.equal(call.container, '#a');
  assert.equal(call.params, params);
  assert.equal(win.turnstile.render, win.turnstile.render);
  assert.equal(registry.describe(seen[0].uid).container, $('a'));

  const boom = new Error('boom');
  apiLoad(win, 'hcaptcha', { render() { throw boom; } });
  assert.throws(() => win.hcaptcha.render($('a'), { sitekey: KEY }), error => error === boom);
  assert.equal(seen.length, 1);
});

// Регрессия на живой e2e: Cloudflare присваивает глобал внутри исполнения api.js, а onload
// страницы вызывает render() следующим тиком (у api.js это setTimeout(0)), поэтому перехват
// обязан стоять ДО присваивания — событие load у скрипта на это опаздывает.
test('api.js в разметке: перехват готов до присваивания глобала и до первого render', async t => {
  const { win, doc, seen, $ } = page(t, `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&amp;onload=cb"></script><div id="a"></div>`);
  // Глобалы без api.js мост не создаёт: страница не должна принять заглушку за провайдер.
  assert.equal(win.hcaptcha, undefined);
  assert.equal(win.grecaptcha, undefined);
  // Заглушка — Element без методов: проверку загрузчика `'turnstile' in window &&
  // !I(xt,Element)` она проходит как «API ещё нет», и api.js штатно присваивает объект.
  assert.ok(win.turnstile instanceof win.Element);
  assert.equal(win.turnstile.render, undefined);
  win.turnstile = provider(doc, T.TURNSTILE);
  await new Promise(resolve => win.setTimeout(resolve, 0));
  win.turnstile.render($('a'), { sitekey: KEY });
  assert.equal(seen.length, 1);
  assert.deepEqual({ type: seen[0].type, siteKey: seen[0].siteKey }, { type: T.TURNSTILE, siteKey: KEY });
});

// Стартовый pull content (BRIDGE.PROBE) полагается на это: подтверждённый виджет обязан
// объявляться повторно, иначе событие, ушедшее до подписки изолированного мира, потеряно.
test('replay объявляет подтверждённые виджеты заново', t => {
  const { win, doc, registry, seen, $ } = page(t, '<div id="a"></div>');
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  win.turnstile.render($('a'), { sitekey: KEY });
  const [first] = seen;
  assert.equal(seen.length, 1);
  seen.length = 0;
  registry.replay();
  assert.deepEqual(seen, [first]);
  seen.length = 0;
  registry.replay(first.uid);
  assert.deepEqual(seen, [first]);
});

test('неудачный render (undefined) не подтверждает виджет', t => {
  const { win, registry, seen, $ } = page(t, '<div id="a"></div>');
  apiLoad(win, 'turnstile', { render: () => undefined });
  win.turnstile.render($('a'), { sitekey: KEY });
  assert.deepEqual(seen, []);
  assert.equal(registry.seen(widgetUid(T.TURNSTILE, KEY, $('a'))), false);
});

test('провайдер до install, после него и достроенный по частям', t => {
  const early = page(t, '<div id="a"></div>', { before: win => { win.turnstile = provider(win.document, T.TURNSTILE); } });
  early.win.turnstile.render(early.$('a'), { sitekey: KEY });
  assert.equal(early.seen.length, 1);

  const { win, doc, seen, $ } = page(t, '<div id="a"></div><div id="b"></div>');
  assert.equal(win.grecaptcha, undefined);
  apiLoad(win, 'grecaptcha', { ready() {} }); // заглушка api.js: методы приходят позже
  Object.assign(win.grecaptcha, { render: provider(doc, T.RECAPTCHA_V2).render });
  win.grecaptcha.enterprise = {};
  win.grecaptcha.enterprise.render = provider(doc, T.RECAPTCHA_V2).render;
  win.grecaptcha.render('a', { sitekey: KEY });
  win.grecaptcha.enterprise.render('b', { sitekey: KEY });
  assert.deepEqual(seen.map(w => w.uid), ['a', 'b'].map(id => widgetUid(T.RECAPTCHA_V2, KEY, $(id))));

  apiLoad(win, 'hcaptcha', provider(doc, T.HCAPTCHA));
  apiLoad(win, 'hcaptcha', provider(doc, T.HCAPTCHA)); // повторная загрузка скрипта
  win.hcaptcha.render($('a'), { sitekey: KEY });
  assert.equal(seen.length, 3);
});

test('hCaptcha в window.grecaptcha остаётся hCaptcha', t => {
  const { win, doc, seen } = page(t, '<div id="a"></div>');
  const shared = provider(doc, T.HCAPTCHA);
  apiLoad(win, 'grecaptcha', shared);
  apiLoad(win, 'hcaptcha', shared);
  win.grecaptcha.render('a', { sitekey: KEY });
  assert.equal(seen[0].type, T.HCAPTCHA);
});

test('контейнер вне документа объявляется после вставки', async t => {
  const { win, doc, registry, seen } = page(t);
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  const el = doc.createElement('div');
  win.turnstile.render(el, { sitekey: KEY });
  assert.deepEqual(seen, []);
  doc.body.append(el);
  await settle();
  assert.deepEqual(seen.map(w => w.uid), [widgetUid(T.TURNSTILE, KEY, el)]);
  assert.ok(registry.seen(seen[0].uid));
});

test('uid, названный content, переживает сдвиг разметки', t => {
  const { win, doc, registry, seen, $ } = page(t, '<div id="a"></div><div id="b"></div>');
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  for (const id of ['a', 'b']) win.turnstile.render($(id), { sitekey: KEY });
  const [a, b] = seen.map(w => w.uid);
  doc.body.prepend(doc.createElement('header'));
  registry.inject(b, 'token-b');
  registry.inject(a, 'token-a');
  assert.equal($('a').firstChild.value, 'token-a');
  assert.equal($('b').firstChild.value, 'token-b');
});

test('имя колбэка из атрибута резолвится в момент inject, вызов ровно один', async t => {
  const body = `<div id="a" class="cf-turnstile" data-sitekey="${KEY}" data-callback="onToken">
    <input type="hidden" name="cf-turnstile-response"></div>`;
  const { win, doc, registry, seen, $ } = page(t, body);
  const [{ uid }] = detectWidgets(doc);
  assert.equal(registry.seen(uid), false, 'атрибут — ещё не факт render');
  const calls = [];
  win.onToken = token => calls.push(['old', token]);
  win.onToken = token => calls.push(['new', token]);
  const first = registry.inject(uid, TOKEN);
  assert.deepEqual(registry.inject(uid, TOKEN), first);
  assert.deepEqual(calls, [['new', TOKEN]]);

  $('a').setAttribute('data-callback', 'onLater');
  win.onLater = token => calls.push(['later', token]);
  await settle();
  registry.inject(uid, 'second-token');
  assert.deepEqual(calls.at(-1), ['later', 'second-token']);
  assert.equal(calls.length, 2);
  assert.deepEqual(seen, []);
});

test('MutationObserver помнит атрибут, который страница потом убрала', async t => {
  const { win, doc, registry } = page(t);
  const calls = [];
  win.onToken = token => calls.push(token);
  const el = doc.createElement('div');
  el.className = 'h-captcha';
  el.dataset.sitekey = KEY;
  el.innerHTML = '<textarea name="h-captcha-response"></textarea>';
  doc.body.append(el);
  await settle();
  el.dataset.callback = 'onToken';
  await settle();
  el.removeAttribute('data-callback');
  await settle();
  assert.ok(registry.inject(widgetUid(T.HCAPTCHA, KEY, el), TOKEN).ok);
  assert.deepEqual(calls, [TOKEN]);
});

test('onload= скрипта попадает в реестр, но токен в него не идёт', t => {
  const { win, doc, registry, seen, $ } = page(t, '<div id="a"></div>'
    + '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&amp;onload=onApi"></script>');
  let loads = 0;
  win.onApi = () => { loads += 1; };
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  win.turnstile.render($('a'), { sitekey: KEY });
  assert.equal(registry.describe(seen[0].uid).handlers.onload, win.onApi);
  registry.inject(seen[0].uid, TOKEN);
  assert.equal(loads, 0);
});

test('исключение и неизвестное имя колбэка сохраняют injected и токен', t => {
  const { win, doc, registry, seen, logs, $ } = page(t, '<div id="a"></div><div id="b"></div>');
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  win.turnstile.render($('a'), { sitekey: KEY, callback(token) { throw { name: token }; } });
  win.turnstile.render($('b'), { sitekey: KEY, callback: 'noSuchFunction' });
  const threw = registry.inject(seen[0].uid, TOKEN);
  assert.deepEqual(threw, { ok: true, state: STATE.INJECTED, error: INJECT_ERROR.CALLBACK_THREW });
  assert.equal($('a').firstChild.value, TOKEN);
  assert.deepEqual(registry.inject(seen[1].uid, TOKEN),
    { ok: true, state: STATE.INJECTED, error: INJECT_ERROR.CALLBACK_MISSING });
  assert.equal($('b').firstChild.value, TOKEN);
  assert.equal(logs.length, 1);
  assert.equal(JSON.stringify([threw, logs]).includes(TOKEN), false);
});

test('колбэк не задан — injected без диагностики', t => {
  const { win, doc, registry, seen, logs, $ } = page(t, '<div id="a"></div>');
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  win.turnstile.render($('a'), { sitekey: KEY });
  assert.deepEqual(registry.inject(seen[0].uid, TOKEN), { ok: true, state: STATE.INJECTED, error: null });
  assert.equal($('a').firstChild.value, TOKEN);
  assert.deepEqual(logs, []);
});

test('поле ищется по префиксу name, не по id; пишутся textarea и input', t => {
  const { doc, registry } = page(t, `
    <input id="cf-turnstile-response" name="other">
    <div class="cf-turnstile" data-sitekey="${KEY}">
      <input id="cf-turnstile-response-trap" name="comment">
      <input id="x" name="cf-turnstile-response-${KEY}">
      <textarea name="cf-turnstile-response"></textarea>
    </div>
    <div class="cf-turnstile" data-sitekey="${KEY}" data-response-field-name="my-token"><input name="my-token"></div>`);
  const [first, second] = detectWidgets(doc);
  registry.inject(first.uid, TOKEN);
  const values = () => [...doc.querySelectorAll('input,textarea')].map(el => el.value);
  assert.deepEqual(values(), ['', '', TOKEN, TOKEN, '']);
  registry.inject(second.uid, 'custom');
  assert.deepEqual(values(), ['', '', TOKEN, TOKEN, 'custom']);
});

test('input и change всплывают по одному разу, поле к этому моменту заполнено', t => {
  const { win, doc, registry, seen, $ } = page(t, '<form id="f"><div id="a"></div></form>');
  const events = [];
  for (const type of ['input', 'change']) {
    $('f').addEventListener(type, e => events.push([e.type, e.bubbles, e.target.value]));
  }
  apiLoad(win, 'hcaptcha', provider(doc, T.HCAPTCHA));
  win.hcaptcha.render('a', { sitekey: KEY, callback: () => events.push(['callback']) });
  registry.inject(seen[0].uid, TOKEN);
  assert.deepEqual(events, [['input', true, TOKEN], ['change', true, TOKEN], ['callback']]);
});

test('виджет вне реестра: путь из uid, однозначный containerPath, иначе отказ', t => {
  const { doc, registry } = page(t, `<p></p><section><div data-sitekey="${KEY}">
    <input name="cf-turnstile-response"></div></section><div data-sitekey="other-key"></div>`);
  const el = doc.querySelector('section>div');
  const field = el.firstElementChild;
  assert.ok(registry.inject(widgetUid(T.TURNSTILE, KEY, el), 'by-uid').ok);
  assert.equal(field.value, 'by-uid');

  const foreign = widgetUid(T.TURNSTILE, KEY, doc.body.lastElementChild);
  assert.equal(registry.inject(foreign, TOKEN).error, INJECT_ERROR.NO_CONTAINER);
  assert.ok(registry.inject(foreign, 'by-path', { containerPath: 'body>section>div' }).ok);
  assert.equal(field.value, 'by-path');

  doc.querySelector('section').append(doc.createElement('div'));
  const lost = `${T.TURNSTILE}:1x000000:9-9`;
  const ambiguous = registry.inject(lost, TOKEN, { containerPath: 'body>section>div' });
  assert.deepEqual(ambiguous, { ok: false, state: STATE.FAILED, error: INJECT_ERROR.NO_CONTAINER });
  assert.equal(registry.inject(widgetUid(T.TURNSTILE, KEY, doc.querySelector('p')), TOKEN).error, INJECT_ERROR.NO_FIELD);
  assert.equal(registry.inject(lost, '').error, INJECT_ERROR.BAD_TOKEN);
});

test('фикстура two-widgets: оба implicit-виджета получают свой токен', async t => {
  const html = await readFile(new URL('../../fixtures/two-widgets.html', import.meta.url), 'utf8');
  const { win, doc, registry } = page(t, new JSDOM(html).window.document.body.innerHTML);
  const calls = [];
  win.onFixtureTokenA = token => calls.push(['a', token]);
  win.onFixtureTokenB = token => calls.push(['b', token]);
  const [a, b] = detectWidgets(doc);
  registry.inject(b.uid, 'token-b');
  registry.inject(a.uid, 'token-a');
  assert.deepEqual(calls, [['b', 'token-b'], ['a', 'token-a']]);
  for (const id of ['a', 'b']) assert.equal(doc.querySelector(`[name="cf-turnstile-response-${id}"]`).value, `token-${id}`);
});

test('reset зовёт провайдера с id виджета и разрешает повторную инъекцию', t => {
  const { win, doc, registry, seen, $ } = page(t, '<div id="a"></div><div id="b"></div>');
  apiLoad(win, 'grecaptcha', provider(doc, T.RECAPTCHA_V2));
  const calls = [];
  for (const id of ['a', 'b']) win.grecaptcha.render(id, { sitekey: KEY, callback: token => calls.push([id, token]) });
  for (const { uid } of seen) registry.inject(uid, TOKEN);
  assert.ok(registry.reset(seen[0].uid).ok);
  assert.deepEqual(win.grecaptcha.calls.reset, [[0]], 'id 0 — не «нет id»');
  assert.equal($('a').firstChild.value, '');
  assert.equal($('b').firstChild.value, TOKEN);
  registry.inject(seen[0].uid, TOKEN);
  assert.deepEqual(calls.map(([id]) => id), ['a', 'b', 'a']);
});

test('reset implicit-виджета без id: один на странице — можно, два — отказ', t => {
  const widget = `<div class="g-recaptcha" data-sitekey="${KEY}"><textarea name="g-recaptcha-response"></textarea></div>`;
  for (const count of [1, 2]) {
    const { win, doc, registry } = page(t, widget.repeat(count));
    apiLoad(win, 'grecaptcha', provider(doc, T.RECAPTCHA_V2));
    const result = registry.reset(detectWidgets(doc).at(-1).uid);
    assert.equal(result.error, count === 1 ? null : INJECT_ERROR.NO_WIDGET_ID);
    assert.deepEqual(win.grecaptcha.calls.reset, count === 1 ? [[]] : []);
  }
});

// content после widget_id_unknown решает капчу заново: второй токен обязан дойти до поля и колбэка.
test('два неявных виджета: после отказа reset поле пусто, а новый токен принимается', t => {
  const widget = `<div class="g-recaptcha" data-sitekey="${KEY}" data-callback="onToken"><textarea name="g-recaptcha-response"></textarea></div>`;
  const { win, doc, registry } = page(t, widget.repeat(2));
  apiLoad(win, 'grecaptcha', provider(doc, T.RECAPTCHA_V2));
  const calls = [];
  win.onToken = token => calls.push(token);
  const [first, second] = detectWidgets(doc);
  const values = () => [...doc.querySelectorAll('textarea')].map(field => field.value);
  registry.inject(first.uid, 'neighbour');
  registry.inject(second.uid, 'old');
  assert.equal(registry.reset(second.uid).error, INJECT_ERROR.NO_WIDGET_ID);
  assert.deepEqual(values(), ['neighbour', ''], 'сосед не сброшен');
  assert.ok(registry.inject(second.uid, 'new').ok);
  assert.deepEqual([values(), calls], [['neighbour', 'new'], ['neighbour', 'old', 'new']]);
});

function v3Page(t, { enabled = true } = {}) {
  let advance;
  const ctx = page(t, '', { before: win => { advance = fakeClock(win); } });
  const native = [];
  apiLoad(ctx.win, 'grecaptcha', {
    execute: (...args) => new Promise((resolve, reject) => { native.push({ args, resolve, reject }); }),
  });
  if (enabled) ctx.registry.enableV3();
  const execute = (action = 'login') => ctx.win.grecaptcha.execute(V3_KEY, { action });
  return { ...ctx, native, advance, execute, uid: `${T.RECAPTCHA_V3}:6LeIxAcT:` };
}

const isPending = async promise => {
  const mark = Symbol('pending');
  await settle();
  return await Promise.race([promise, Promise.resolve(mark)]) === mark;
};

test('v3 выключен: чистый проброс, но факт execute подтверждён', async t => {
  const { native, execute, registry, seen, uid } = v3Page(t, { enabled: false });
  assert.equal(registry.seen(uid), false);
  const [one, two] = [execute(), execute()];
  assert.notEqual(one, two);
  assert.equal(native.length, 2);
  native[0].resolve('native');
  assert.equal(await one, 'native');
  assert.ok(registry.seen(uid));
  assert.deepEqual(seen, [{ uid, type: T.RECAPTCHA_V3, siteKey: V3_KEY, action: 'login', hasCallback: false }]);
});

test('v3: повторный execute той же пары — тот же Promise', async t => {
  const { native, execute, registry, seen, win } = v3Page(t);
  const first = execute();
  assert.equal(execute(), first);
  assert.notEqual(execute('signup'), first);
  assert.equal(native.length, 2);
  assert.deepEqual(seen.map(w => w.action), ['login', 'signup']);
  win.grecaptcha.execute(0); // v2 invisible
  assert.equal(native.length, 3);
  assert.equal(seen.length, 2);
  assert.equal(registry.inject(seen[0].uid, TOKEN).error, INJECT_ERROR.AMBIGUOUS);
  assert.ok(registry.inject(seen[0].uid, TOKEN, { action: 'login' }).ok);
});

test('v3: оригинал успел за grace — отдаём его, даже если наш токен пришёл раньше', async t => {
  const { native, execute, registry, advance } = v3Page(t);
  const promise = execute();
  await advance(TIMING.V3_GRACE_MS - 2);
  assert.ok(registry.resolveV3(V3_KEY, 'login', 'ours').ok);
  assert.ok(await isPending(promise));
  await advance(1);
  native[0].resolve('native');
  assert.equal(await promise, 'native');
  const next = execute();
  assert.notEqual(next, promise, 'одноразовый токен не отдаём второй раз');
  assert.equal(native.length, 2);
});

test('v3: оригинал опоздал — ждём наш токен', async t => {
  const { native, execute, registry, advance } = v3Page(t);
  const promise = execute();
  await advance(TIMING.V3_GRACE_MS + 1);
  native[0].resolve('late');
  assert.ok(await isPending(promise));
  registry.resolveV3(V3_KEY, 'login', 'ours');
  assert.equal(await promise, 'ours');
  assert.equal(registry.resolveV3(V3_KEY, 'login', 'again').error, INJECT_ERROR.NO_PENDING);
});

test('v3: наш токен пришёл в grace, оригинал молчит или упал', async t => {
  const silent = v3Page(t);
  const promise = silent.execute();
  silent.registry.resolveV3(V3_KEY, 'login', 'ours');
  await silent.advance(TIMING.V3_GRACE_MS);
  assert.equal(await promise, 'ours');

  const broken = v3Page(t);
  const other = broken.execute();
  broken.native[0].reject(new Error('native'));
  await settle();
  broken.registry.resolveV3(V3_KEY, 'login', 'ours');
  assert.equal(await other, 'ours');
});

test('v3: сервис не решил или молчит — страница получает исход оригинала', async t => {
  const failed = v3Page(t);
  const rejected = failed.execute();
  failed.native[0].reject(new Error('native'));
  assert.equal(failed.registry.inject(failed.uid, '').error, INJECT_ERROR.RELEASED);
  await assert.rejects(rejected, /native/);

  const silent = v3Page(t);
  const promise = silent.execute();
  await silent.advance(TIMING.V3_GRACE_MS + 1);
  silent.native[0].resolve('late');
  await settle(); // отсчёт запаса начинается с прихода токена
  await silent.advance(60_000);
  assert.ok(await isPending(promise));
  await silent.advance(30_000); // запасной токен ещё не протух
  assert.equal(await promise, 'late');
});

test('hasOpenDialog: true только пока диалог открыт, ответ confirm не меняется', async t => {
  const during = [];
  let ctx;
  const answers = [true, false];
  ctx = page(t, '', { before: win => {
    win.confirm = text => { during.push([text, ctx.registry.probe().hasOpenDialog]); return answers.shift(); };
    win.alert = () => { throw new Error('dialog'); };
  } });
  const open = () => ctx.registry.probe().hasOpenDialog;
  assert.equal(open(), false);
  assert.equal(ctx.win.confirm('q'), true);
  assert.equal(ctx.win.confirm('q'), false);
  assert.deepEqual(during, [['q', true], ['q', true]]);
  assert.throws(() => ctx.win.alert(), /dialog/);
  assert.equal(open(), false);

  let answer;
  ctx.win.confirm = () => new Promise(resolve => { answer = resolve; }); // модалка страницы
  const result = ctx.win.confirm();
  assert.equal(open(), true);
  answer('yes');
  assert.equal(await result, 'yes');
  assert.equal(open(), false);
});

// jsdom.postMessage не выставляет source и origin, поэтому событие собираем сами.
function bridgePage(t, body) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { url: `${ORIGIN}/` });
  t.after(() => dom.window.close());
  const win = dom.window;
  const sent = [];
  win.postMessage = (data, target) => sent.push({ data: structuredClone(data), target });
  const registry = startBridge(win);
  const post = (data, { source = win, origin = ORIGIN } = {}) => {
    sent.length = 0;
    win.dispatchEvent(new win.MessageEvent('message', { data, source, origin }));
    return sent.map(message => message.data);
  };
  const command = (action, extra) => ({ source: BRIDGE.SRC_CMD, action, ...extra });
  return { win, doc: win.document, registry, sent, post, command };
}

// Юниты content'а мост подменяют: разойдись форма ответа, каждая отправка ждала бы таймаута, а
// открытый диалог страницы её бы не останавливал.
test('ответы моста понимает клиент content: диалог, отказ reset, успех inject', async t => {
  const { win, doc, sent, post } = bridgePage(t, '<div id="a"></div>');
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  win.turnstile.render('#a', { sitekey: KEY, callback() {} });
  const uid = widgetUid(T.TURNSTILE, KEY, doc.getElementById('a'));
  const client = createBridgeClient(win);
  const ask = (...args) => {
    const answer = client.ask(...args);
    for (const data of post(sent.at(-1).data)) if (data.event === BRIDGE.EVT_RESULT) client.settle(data);
    return answer;
  };
  const ok = { ok: true, error: null, timeout: false, hasOpenDialog: false };
  assert.deepEqual(await ask(BRIDGE.PROBE), ok);
  assert.deepEqual(await ask(BRIDGE.INJECT, { uid, token: TOKEN }), ok);
  assert.deepEqual(await ask(BRIDGE.RESET, { uid }), ok);
  const unknown = await ask(BRIDGE.RESET, { uid: `${T.TURNSTILE}:1x000000:5` });
  assert.deepEqual([unknown.ok, unknown.timeout], [false, false]);
});

test('успех операции — только ok: true, неполный ответ ничего не закрывает', async t => {
  const { win } = page(t, '', { install: false });
  let op = null;
  win.postMessage = data => { op = data.op; };
  const client = createBridgeClient(win);
  const reply = async fields => {
    const answer = client.ask(BRIDGE.RESET, { uid: 'u' });
    for (const partial of [{}, { event: 'result' }, { op }, { action: BRIDGE.RESET, uid: 'u' }]) client.settle(partial);
    client.settle({ action: BRIDGE.RESET, uid: 'u', op, ...fields });
    const { ok, error, timeout } = await answer;
    return [ok, error, timeout];
  };
  for (const ok of [undefined, null, false, 0, 1, 'false', 'true']) {
    assert.deepEqual(await reply({ ok, error: 'callback_threw' }), [false, 'callback_threw', false], String(ok));
    assert.deepEqual(await reply({ ok }), [false, 'bridge_error', false], `${ok} без причины`);
  }
  assert.deepEqual(await reply({ ok: true, error: null }), [true, null, false]);
  assert.deepEqual(await reply({ ok: true, error: 'callback_threw' }), [true, 'callback_threw', false]);
});

test('мост: команды и события протокола', async t => {
  const { win, doc, sent, post, command } = bridgePage(t, '<div id="a"></div>');
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  win.turnstile.render('#a', { sitekey: KEY, callback() {} });
  const uid = widgetUid(T.TURNSTILE, KEY, doc.getElementById('a'));
  const widgetSeen = {
    source: BRIDGE.SRC_EVT, event: BRIDGE.EVT_WIDGET_SEEN, uid, type: T.TURNSTILE, siteKey: KEY, hasCallback: true,
  };
  const result = (action, extra) => ({ source: BRIDGE.SRC_EVT, event: BRIDGE.EVT_RESULT, action, uid, ...extra });
  assert.deepEqual(sent, [{ data: widgetSeen, target: ORIGIN }]);

  assert.deepEqual(post(command(BRIDGE.REGISTER, { uid })), [widgetSeen]);
  assert.deepEqual(post(command(BRIDGE.REGISTER, { uid: `${T.TURNSTILE}:1x000000:5` })), []);
  assert.deepEqual(post(command(BRIDGE.PROBE)), [widgetSeen,
    { ...result(BRIDGE.PROBE, { ok: true, probe: { hasOpenDialog: false, seen: [uid] } }), uid: null }]);
  assert.deepEqual(post(command(BRIDGE.INJECT, { uid, token: TOKEN })),
    [result(BRIDGE.INJECT, { ok: true, state: STATE.INJECTED, error: null })]);
  assert.equal(doc.querySelector('input').value, TOKEN);
  assert.deepEqual(post(command(CMD_RESET, { uid })), [result(CMD_RESET, { ok: true, state: STATE.IDLE, error: null })]);
  assert.equal(doc.querySelector('input').value, '');

  // Номер операции возвращается как есть: по нему content отличает ответы друг от друга.
  assert.deepEqual([BRIDGE.INJECT, CMD_RESET].map((action, op) => post(command(action, { uid, op, token: TOKEN }))[0])
    .map(({ action, op }) => [action, op]), [[BRIDGE.INJECT, 0], [CMD_RESET, 1]]);

  apiLoad(win, 'grecaptcha', { execute: () => new Promise(() => {}) });
  post(command(CMD_ENABLE_V3));
  const promise = win.grecaptcha.execute(V3_KEY, { action: 'login' });
  assert.equal(win.grecaptcha.execute(V3_KEY, { action: 'login' }), promise);
  // У тега скрипта в <body> detectors.js даёт uid с путём — он всё равно находит пару.
  const [v3] = post(command(BRIDGE.REGISTER, { uid: `${T.RECAPTCHA_V3}:6LeIxAcT:3` }));
  assert.deepEqual([v3.event, v3.siteKey, v3.action], [BRIDGE.EVT_WIDGET_SEEN, V3_KEY, 'login']);
});

test('мост: чужой source/origin, solve и битые команды не меняют ничего', t => {
  const { win, doc, sent, post, command } = bridgePage(t, '<div id="a"></div>');
  let calls = 0;
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  win.turnstile.render('#a', { sitekey: KEY, callback() { calls += 1; } });
  const { uid } = sent[0].data;
  const inject = command(BRIDGE.INJECT, { uid, token: TOKEN });
  const field = doc.querySelector('input');
  const ignored = [
    [inject, { source: null }],
    [inject, { origin: 'https://evil.example.com' }],
    [{ ...inject, source: 'other' }],
    [{ ...inject, source: BRIDGE.SRC_EVT }],
    [command(BRIDGE.SOLVE, { sitekey: KEY, uid, token: TOKEN })],
    [command('constructor', { uid })],
    [command(BRIDGE.INJECT, { token: TOKEN })],
    [null],
    ['text'],
  ];
  for (const args of ignored) {
    assert.deepEqual(post(...args), []);
    assert.equal(field.value, '');
  }
  assert.equal(calls, 0);
  assert.equal(post(inject)[0].ok, true, 'позитивный контроль: та же команда со своим source/origin проходит');
  assert.equal(field.value, TOKEN);
  assert.equal(calls, 1);
});

test('события SPEC §10: мост создаёт detail сам и только из полей словаря', t => {
  const { win } = bridgePage(t, '');
  const got = [];
  for (const name of ['status', 'solved', 'failed', 'other']) {
    win.addEventListener(`anticaptcha:${name}`, event => got.push([name, { ...event.detail }]));
  }
  const announce = detail => win.dispatchEvent(new win.CustomEvent(BRIDGE.ANNOUNCE, { detail }));
  const base = { type: T.TURNSTILE, siteKey: KEY, taskId: 7, widgetUid: 'u' };
  const full = { ...base, state: 'failed', error: 'причина', submitted: true, token: TOKEN };
  for (const name of ['status', 'solved', 'failed']) announce(JSON.stringify({ name: `anticaptcha:${name}`, detail: full }));
  assert.deepEqual(got, [
    ['status', { ...base, state: 'failed', error: 'причина' }],
    ['solved', { ...base, submitted: true }],
    ['failed', { ...base, error: 'причина' }],
  ]);
  got.length = 0;
  // Страница тоже может прислать такое событие: падать и создавать чужие имена нельзя.
  for (const detail of [undefined, 'не json', 'null', '{"name":"anticaptcha:solved"}', { name: 'x' },
    JSON.stringify({ name: 'anticaptcha:other', detail: base }), JSON.stringify({ name: 'constructor', detail: base })]) {
    announce(detail);
  }
  assert.deepEqual(got, []);
});

test('form.submit() страницы: событие уходит до самой отправки, вызов проходит насквозь', t => {
  const calls = [];
  const { win, doc } = page(t, '<form id="f"></form>', { before: win => {
    win.HTMLFormElement.prototype.submit = function submit(...args) { calls.push([this.id, args.length]); };
  } });
  win.addEventListener(BRIDGE.FORM_SUBMIT, event => calls.push(event.target.id));
  doc.getElementById('f').submit();
  assert.deepEqual(calls, ['f', ['f', 0]]);
});

test('страница подменила window.Event: сигнал отправки и колбэк не теряются', t => {
  const calls = [];
  const { win, doc, registry, seen, $ } = page(t, '<form id="f"><div id="a"></div></form>', { before: view => {
    view.HTMLFormElement.prototype.submit = () => calls.push('submit');
  } });
  apiLoad(win, 'turnstile', provider(doc, T.TURNSTILE));
  win.turnstile.render($('a'), { sitekey: KEY, callback: token => calls.push(token) });
  win.addEventListener(BRIDGE.FORM_SUBMIT, () => calls.push('signal'));
  $('f').addEventListener('input', () => calls.push('input'));
  win.Event = function Event() { throw new TypeError('подмена'); };
  $('f').submit();
  assert.deepEqual(calls.splice(0), ['signal', 'submit']);
  assert.deepEqual(registry.inject(seen[0].uid, TOKEN), { ok: true, state: STATE.INJECTED, error: null });
  assert.deepEqual(calls, ['input', TOKEN]);
});
