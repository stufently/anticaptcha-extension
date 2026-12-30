import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { startBridge } from '../../src/page/page-bridge.js'; // до появления globalThis.window: сам он тогда не стартует

const KEY = '1x00000000000000000000AA';
const TOKEN = 'fixture-token-0123456789';
const GO = '<button type="submit">go</button>';
const FIELD = '<input id="field" name="cf-turnstile-response">';
const WIDGET = `<form><fieldset><div id="box" class="cf-turnstile" data-sitekey="${KEY}">${FIELD}</div></fieldset>${GO}</form>`;
const CODE = '<input id="field" type="text" name="code">';
const PICTURE = '<img id="box" alt="captcha" src="/captcha.php?sid=1">';
const TEXT = `<form>${PICTURE}<fieldset>${CODE}</fieldset>${GO}</form>`;
const DELAY_MS = 60; // ни с одним сроком из TIMING не совпадает
const LONG_TIMER_MS = 1000;
const FILL_ONLY = { auto_submit: false, submit_delay_ms: 0 };
const queued = (taskId = null, state = 'queued') => ({ ok: true, task: { taskId, state } });

// browser-shim читает globalThis.chrome один раз, поэтому заглушка делегирует активному контексту.
const local = {};
let active = null;
globalThis.chrome = {
  storage: { local: { get: async () => local, set: async data => Object.assign(local, data) } },
  runtime: {
    id: 'ext', getManifest: () => ({ version: '0.1.0' }), sendMessage: message => active.sendMessage(message),
    onMessage: { addListener: listener => active.listeners.push(listener) },
  },
};

const realSetTimeout = globalThis.setTimeout;
const pause = (ms = 0) => new Promise(resolve => { realSetTimeout(resolve, ms); });
const settle = async (rounds = 20) => { for (let i = 0; i < rounds; i += 1) await pause(); };
// Отсчёт submit_delay_ms в content.js запускаем руками: с настоящими часами на занятой машине он истекал
// раньше, чем тест успевал вмешаться.
const delayed = [];
globalThis.setTimeout = (fn, ms, ...args) => (ms === DELAY_MS ? delayed.push(fn) : realSetTimeout(fn, ms, ...args));
const submitDelay = async () => { delayed.splice(0).forEach(fn => fn()); await settle(); };
const windows = [];
const realSetInterval = globalThis.setInterval;
test.after(() => {
  globalThis.setInterval = realSetInterval;
  globalThis.setTimeout = realSetTimeout;
  windows.forEach(win => win.close());
});

/**
 * Оба мира настоящие: мост из page-bridge.js и content.js в одном окне. detected(n) — n-й ответ фона,
 * mute — команда, которую мост не услышит, departed — ответ фона на submitted.
 */
async function load(body, {
  config = { auto_submit: true, submit_delay_ms: DELAY_MS }, detected = () => queued(), mute = null,
  departed = { ok: true },
} = {}) {
  delayed.length = 0; // сроки прежних страниц
  const { window: win } = new JSDOM(`<body>${body}</body>`,
    { url: 'https://example.com/form', virtualConsole: new VirtualConsole() });
  windows.push(win);
  win.requestAnimationFrame = fn => setTimeout(fn, 0); // jsdom кадров не рисует
  win.document.elementFromPoint = () => null; // и вёрстки не считает
  // jsdom не ставит source и origin у postMessage, а оба мира их проверяют.
  win.postMessage = data => {
    if (mute && data.source === 'anticaptcha-cmd' && data.action === mute) return;
    setTimeout(() => win.dispatchEvent(
      new win.MessageEvent('message', { data, source: win, origin: win.location.origin })), 0);
  };
  const long = [];
  const shortTimer = win.setTimeout;
  const byHand = delay => delay >= LONG_TIMER_MS || delay === TIMING.SUBMITTED_RETRY_MS;
  win.setTimeout = (fn, delay) => (byHand(delay) ? long.push({ fn, delay }) : shortTimer.call(win, fn, delay));
  const attempts = [];
  const { requestSubmit } = win.HTMLFormElement.prototype;
  win.HTMLFormElement.prototype.requestSubmit = function send(...args) {
    attempts.push(this);
    return requestSubmit.apply(this, args);
  };
  startBridge(win);
  const events = [];
  for (const name of ['solved', 'failed']) {
    win.addEventListener(`anticaptcha:${name}`, ({ detail }) => events.push([name, detail.taskId, detail.error ?? detail.submitted]));
  }
  globalThis.setInterval = () => -1;
  for (const name of ['window', 'document', 'location']) globalThis[name] = win[name];
  const sent = [];
  const listeners = [];
  const asks = () => sent.filter(({ type }) => type === 'widget-detected').map(({ payload }) => payload);
  active = { listeners, sendMessage: async message => {
    sent.push(message);
    if (message.type === 'get-config') return { ok: true, ...config };
    if (message.type === 'submitted') return departed;
    return message.type === 'widget-detected' ? detected(asks().length, win) : { ok: true };
  } };
  await import(`../../src/content/content.js?m4fix16=${windows.length}`);
  await settle();
  const $ = id => win.document.getElementById(id);
  const deliver = async (type, payload = {}) => {
    const [{ widgetUid, generation, type: task } = {}] = asks();
    const message = { v: 1, type, payload: { widgetUid, generation, type: task, ...payload } };
    for (const listener of listeners) listener(message, {}, () => {});
    await settle();
  };
  const update = (state, taskId, error) => deliver('task-update', { state, taskId, error });
  return {
    win, $, events, attempts, asks, update, deliver,
    manual: () => deliver('solve-request'),
    solve: async (taskId, answer) => {
      await update('submitted', taskId);
      await deliver('token-deliver', { taskId, ...answer });
    },
    runLong: ms => long.splice(0).filter(({ delay }) => delay === ms).forEach(({ fn }) => fn()),
    reports: () => sent.filter(({ type }) => type === 'inject-result').map(({ payload }) => payload.state),
    departures: () => sent.filter(({ type }) => type === 'submitted').map(({ payload }) => payload.taskId),
    view: () => $('box') && ['state', 'error'].map(name => $('box').getAttribute(`data-anticaptcha-${name}`)),
  };
}

test('image_text: без доступного поля ответа платный запрос не уходит', async () => {
  const REFUSED = { ok: false, error: REASON.TASK_LIMIT };
  const NO_FIELD = ['failed', REASON.IMAGE_NO_FIELD];
  const measurable = win => {
    Object.defineProperty(win.document.getElementById('box'), 'naturalWidth', { value: 200 });
    win.document.getElementById('box').getBoundingClientRect = () => ({ x: 1, y: 2, width: 200, height: 70 });
  };
  const retry = change => async ctx => { await change(ctx); await ctx.manual(); };
  const first = n => (n === 1 ? REFUSED : queued());
  for (const [name, body, detected, play, asked, view] of [
    ['поле удалили', TEXT, first, retry(ctx => ctx.$('field').remove()), 1, NO_FIELD],
    ['поле удалили, сканер это уже видел', TEXT, first, retry(async ctx => {
      ctx.$('field').remove();
      await pause(TIMING.SCAN_DEBOUNCE_MS + 50);
    }), 1, NO_FIELD],
    ['поле выключено через fieldset', TEXT, first,
      retry(ctx => { ctx.win.document.querySelector('fieldset').disabled = true; }), 1, NO_FIELD],
    ['поле пропало, пока грузилась картинка', TEXT.replace(/ src="[^"]+"/, ''), () => queued(), async ctx => {
      ctx.$('field').remove();
      ctx.$('box').src = '/captcha.php?sid=1';
      ctx.$('box').dispatchEvent(new ctx.win.Event('load'));
      await settle();
    }, 0, NO_FIELD],
    ['поле пропало перед повтором со снимком', TEXT, (n, win) => {
      measurable(win);
      win.document.getElementById('field')?.remove();
      return n === 1 ? { ok: false, error: 'нет', needsCapture: true } : queued();
    }, () => {}, 1, NO_FIELD],
    ['поля нет — загрузки картинки не ждём', TEXT, first, retry(ctx => {
      ctx.$('box').removeAttribute('src');
      ctx.$('field').remove();
    }), 1, NO_FIELD],
    ['картинку убрали, поле осталось', TEXT, first, retry(ctx => ctx.$('box').remove()), 1, null],
    ['поле заменили, сканер ещё не видел', TEXT, first,
      retry(ctx => ctx.$('field').replaceWith(ctx.$('field').cloneNode())), 2, ['queued', null]],
  ]) {
    const ctx = await load(body, { detected });
    await play(ctx);
    assert.deepEqual([ctx.asks().length, ctx.view()], [asked, view], name);
  }
});

test('image_text: поле включили вместе с fieldset — капча находится сама', async () => {
  const ctx = await load(TEXT.replace('<fieldset>', '<fieldset disabled>'));
  assert.equal(ctx.asks().length, 0);
  ctx.win.document.querySelector('fieldset').disabled = false;
  await pause(TIMING.SCAN_DEBOUNCE_MS + 50);
  assert.deepEqual([ctx.asks().length, ctx.view()], [1, ['queued', null]]);
});

test('запись токена: change на каждом поле ровно один раз на оба мира', async () => {
  const H_FIELDS = '<textarea id="field" name="h-captcha-response"></textarea><textarea id="compat" name="g-recaptcha-response"></textarea>';
  for (const [name, body, onChange, own, form] of [
    ['обычное поле', WIDGET, () => {}, { field: 1 }, 1],
    ['обработчик забрал токен и очистил поле', WIDGET, event => { event.target.value = ''; }, { field: 1 }, 1],
    // Поле совместимости content не знает: о нём сообщает мост, потому что пишет его сам.
    ['второе поле пишет только мост', `<form><div id="box" class="h-captcha" data-sitekey="${KEY}">${H_FIELDS}</div></form>`,
      () => {}, { field: 1, compat: 1 }, 2],
  ]) {
    const ctx = await load(body, { config: FILL_ONLY });
    const calls = {};
    let onForm = 0;
    for (const id of Object.keys(own)) {
      calls[id] = 0;
      ctx.$(id).addEventListener('change', event => { calls[id] += 1; onChange(event); });
    }
    ctx.win.document.querySelector('form').addEventListener('change', () => { onForm += 1; });
    await ctx.solve(7, { token: TOKEN });
    assert.deepEqual([calls, onForm, ctx.view()], [own, form, ['injected', null]], name);
    for (const id of Object.keys(own)) assert.equal(ctx.$(id).value, TOKEN, `${name}: ${id}`);
  }
});

test('поле, которое браузер не отправит, авто-сабмит останавливает', async () => {
  for (const [kind, body, answer] of [['виджет', WIDGET, { token: TOKEN }], ['текст', TEXT, { text: 'AB12' }]]) {
    for (const [name, change, sent] of [
      ['disabled', ctx => { ctx.$('field').disabled = true; }, 0],
      ['fieldset disabled', ctx => { ctx.win.document.querySelector('fieldset').disabled = true; }, 0],
      ['readonly уходит с формой', ctx => { ctx.$('field').readOnly = true; }, 1],
      ['ничего не менялось', () => {}, 1],
    ]) {
      const ctx = await load(body);
      await ctx.solve(7, answer);
      assert.equal(ctx.attempts.length, 0, 'идёт submit_delay_ms');
      change(ctx);
      await submitDelay();
      assert.equal(ctx.attempts.length, sent, `${kind}: ${name}`);
    }
  }
});

test('каждая попытка на том же виджете завершается своим событием', async () => {
  const text = { text: 'AB12' };
  const twice = play => async ctx => { await play(ctx, 7); await ctx.manual(); await play(ctx, 8); };
  const fail = async (ctx, id) => { await ctx.update('submitted', id); await ctx.update('failed', id, REASON.TASK_FAILED); };
  for (const [name, body, options, play, expected] of [
    ['две задачи с отказом', WIDGET, {}, twice(fail), [['failed', 7, REASON.TASK_FAILED], ['failed', 8, REASON.TASK_FAILED]]],
    ['две решённые', TEXT, { config: FILL_ONLY }, twice((ctx, id) => ctx.solve(id, text)), [['solved', 7, false], ['solved', 8, false]]],
    ['фон отказал дважды подряд', WIDGET, { detected: () => ({ ok: false, error: REASON.TASK_LIMIT }) }, async (ctx) => {
      ctx.events.length = 0; // первый отказ пришёл ещё при загрузке
      await ctx.manual();
    }, [['failed', null, REASON.TASK_LIMIT]]],
    ['задача ожила после молчания фона и не решилась', WIDGET, { detected: () => undefined }, async ctx => {
      ctx.events.length = 0;
      await fail(ctx, 7);
    }, [['failed', 7, REASON.TASK_FAILED]]],
    ['виджет перерисовали, пока фон думает', WIDGET,
      { detected: n => (n === 1 ? { ok: false, error: REASON.TASK_LIMIT } : new Promise(() => {})) }, async ctx => {
        await ctx.manual();
        ctx.$('box').replaceWith(ctx.$('box').cloneNode(true));
        await pause(TIMING.SCAN_DEBOUNCE_MS + 50);
      }, [['failed', null, REASON.TASK_LIMIT]]],
    ['фон вернул ту же задачу', WIDGET, { config: FILL_ONLY, detected: n => (n === 1 ? queued() : queued(7, 'injected')) }, async ctx => {
      await ctx.solve(7, { token: TOKEN });
      await ctx.manual();
      ctx.win.dispatchEvent(new ctx.win.Event('pagehide'));
    }, [['solved', 7, false]]],
    ['уход со страницы, пока фон думает', TEXT, { config: FILL_ONLY, detected: n => (n === 1 ? queued() : new Promise(() => {})) },
      async ctx => {
        await ctx.solve(7, text);
        await ctx.manual();
        ctx.win.dispatchEvent(new ctx.win.Event('pagehide'));
      }, [['solved', 7, false]]],
  ]) {
    const ctx = await load(body, options);
    await play(ctx);
    assert.deepEqual(ctx.events, expected, name);
  }
});

test('форма уже уходила: новая попытка не ждёт прежней и не отчитывается по её таймеру', async () => {
  const ctx = await load(TEXT);
  await ctx.solve(7, { text: 'AB12' });
  await submitDelay();
  assert.deepEqual([ctx.attempts.length, ctx.events], [1, []], 'ушла, ждём навигацию');
  await ctx.manual();
  await ctx.solve(8, { text: 'CD34' });
  ctx.runLong(TIMING.NAV_WAIT_MS);
  assert.deepEqual(ctx.events, [], 'таймер прежней попытки');
  await submitDelay();
  assert.deepEqual([ctx.attempts.length, ctx.events], [1, [['solved', 8, false]]]);
});

test('image_text: успех — только если после обработчиков страницы ответ остался в поле', async () => {
  for (const [name, handler, error, value] of [
    ['очистил', field => { field.value = ''; }, REASON.NOT_DELIVERED, ''],
    ['оставил пробелы', field => { field.value = '  '; }, REASON.NOT_DELIVERED, '  '],
    ['убрал поле', field => field.remove(), REASON.IMAGE_NO_FIELD, 'AB12'],
    ['выключил fieldset', field => { field.closest('fieldset').disabled = true; }, REASON.IMAGE_NO_FIELD, 'AB12'],
    ['привёл регистр', field => { field.value = field.value.toLowerCase(); }, null, 'ab12'],
    ['запретил правку', field => { field.readOnly = true; }, null, 'AB12'],
  ]) {
    const ctx = await load(TEXT);
    const field = ctx.$('field');
    field.addEventListener('change', () => handler(field));
    await ctx.solve(7, { text: 'AB12' });
    await submitDelay();
    const state = error ? 'failed' : 'injected';
    assert.deepEqual([ctx.view(), ctx.reports(), field.value], [[state, error], [state], value], name);
    assert.deepEqual([ctx.attempts.length, ctx.events], error ? [0, [['failed', 7, error]]] : [1, []], name);
  }
});

test('поздний ответ постановки не откатывает состояние', async () => {
  const FAILED = ['failed', REASON.TASK_FAILED];
  for (const [name, play, reply, view, events] of [
    ['submitted и failed', async ctx => {
      await ctx.update('submitted', 7);
      await ctx.update('failed', 7, REASON.TASK_FAILED);
    }, queued(), FAILED, [['failed', 7, REASON.TASK_FAILED]]],
    ['отказ без номера', ctx => ctx.update('failed', null, REASON.TASK_FAILED), queued(), FAILED, [['failed', null, REASON.TASK_FAILED]]],
    ['отказ без номера, ответ потерян', ctx => ctx.update('failed', null, REASON.TASK_FAILED), undefined, FAILED,
      [['failed', null, REASON.TASK_FAILED]]],
    ['опрос идёт', async ctx => {
      await ctx.update('submitted', 7);
      await ctx.update('polling', 7);
    }, queued(), ['polling', null], []],
    ['ответ уже вписан', ctx => ctx.solve(7, { token: TOKEN }), queued(), ['injected', null], [['solved', 7, false]]],
    ['обновлений не было: берём снимок', () => {}, queued(7, 'polling'), ['polling', null], []],
    ['пришёл только queued: берём снимок', ctx => ctx.update('queued', null), queued(7, 'polling'), ['polling', null], []],
  ]) {
    let release;
    const ctx = await load(WIDGET, { config: FILL_ONLY, detected: () => new Promise(resolve => { release = resolve; }) });
    await play(ctx);
    release(reply);
    await settle();
    assert.deepEqual([ctx.view(), ctx.events], [view, events], name);
  }
});

// AJAX-форма: данные ушли в обработчике submit, навигации не будет.
const ajax = ctx => ctx.win.document.querySelector('form').addEventListener('submit', event => {
  event.preventDefault();
  event.target.reset();
});
const SOLVED = [['solved', 7, false]];
const CALLBACK = WIDGET.replace('<div ', '<div data-callback="take" '); // колбэк страницы — window.take

test('image_text: обработчик сам отправил форму и очистил поле — это не отказ', async () => {
  const REQUIRED = TEXT.replace(GO, `<input name="email" required>${GO}`);
  const sendAndClear = ({ target }) => { target.form.requestSubmit(); target.value = ''; };
  for (const [name, body, type, handler, prepare, error, departures, events] of [
    ['form.submit()', TEXT, 'change', ({ target }) => { target.form.submit(); target.value = ''; }, () => {}, null, [7], []],
    ['requestSubmit() из change', TEXT, 'change', sendAndClear, () => {}, null, [7], []],
    ['requestSubmit() из input', TEXT, 'input', sendAndClear, () => {}, null, [7], []],
    ['AJAX: preventDefault и reset()', TEXT, 'change', ({ target }) => target.form.requestSubmit(), ajax, null, [], SOLVED],
    ['HTML5-валидация не пустила', REQUIRED, 'change', sendAndClear, () => {}, REASON.NOT_DELIVERED, [],
      [['failed', 7, REASON.NOT_DELIVERED]]],
  ]) {
    const ctx = await load(body);
    prepare(ctx);
    ctx.$('field').addEventListener(type, event => { if (event.target.value) handler(event); });
    await ctx.solve(7, { text: 'AB12' });
    await submitDelay();
    const state = error ? 'failed' : 'injected';
    assert.deepEqual([ctx.view(), ctx.reports(), ctx.departures(), ctx.events], [[state, error], [state], departures, events], name);
  }
});

test('ответ исчез из поля до авто-сабмита: отказ, если он не ушёл с формой', async () => {
  const reset = ctx => ctx.win.document.querySelector('form').reset();
  const disable = ctx => { ctx.$('field').disabled = true; };
  const submit = ctx => ctx.win.document.querySelector('form').requestSubmit();
  const take = ctx => { ctx.win.take = () => { ctx.$('field').value = ''; }; };
  const none = () => {};
  const token = { token: TOKEN };
  const text = { text: 'AB12' };
  for (const [name, body, answer, prepare, change, error, departures = []] of [
    ['виджет: reset()', WIDGET, token, none, reset, REASON.NOT_DELIVERED],
    ['текст: reset()', TEXT, text, none, reset, REASON.NOT_DELIVERED],
    ['виджет: поле выключили', WIDGET, token, none, disable, REASON.NO_RESPONSE_FIELD],
    ['текст: поле выключили', TEXT, text, none, disable, REASON.IMAGE_NO_FIELD],
    ['текст: другое значение', TEXT, text, none, ctx => { ctx.$('field').value = 'other'; }, null],
    ['виджет: страница отправила AJAX', WIDGET, token, ajax, submit, null],
    ['текст: страница отправила AJAX', TEXT, text, ajax, submit, null],
    ['текст: страница отправила и очистила', TEXT, text, none, ctx => { submit(ctx); reset(ctx); }, null, [7]],
    ['виджет: AJAX на нашу отправку', WIDGET, token, ajax, none, null],
    ['текст: AJAX на нашу отправку', TEXT, text, ajax, none, null],
    ['виджет: токен забрал колбэк', CALLBACK, token, take, none, null],
  ]) {
    const ctx = await load(body);
    prepare(ctx);
    await ctx.solve(7, answer);
    assert.deepEqual([ctx.reports(), ctx.events], [['injected'], []], `${name}: идёт submit_delay_ms`);
    change(ctx);
    await submitDelay();
    const events = departures.length ? [] : SOLVED;
    assert.deepEqual([ctx.view(), ctx.reports(), ctx.departures(), ctx.events], error
      ? [['failed', error], ['injected', 'failed'], [], [['failed', 7, error]]]
      : [['injected', null], ['injected'], departures, events], name);
  }
});

// Форму отправлять не вправе: её нет, поле принадлежит другой, или виджет перенесли во время проверки.
test('виджет без своей формы: solved только с ответом в поле, повтор после отказа работает', async () => {
  const FREE = `<section><div id="box" class="cf-turnstile" data-sitekey="${KEY}">${FIELD}</div></section>`;
  const FREE_TEXT = `<section>${PICTURE}${CODE}</section>`;
  const FOREIGN = `<form>${PICTURE}${CODE.replace('<input ', '<input form="other" ')}${GO}</form><form id="other"></form>`;
  const MOVED = `${WIDGET}<form id="other"></form>`;
  const token = { token: TOKEN };
  const text = { text: 'AB12' };
  const none = () => {};
  const clear = ctx => { ctx.$('field').value = ''; };
  const disable = ctx => { ctx.$('field').disabled = true; };
  const remove = ctx => ctx.$('field').remove();
  const take = ctx => { ctx.win.take = () => clear(ctx); };
  const enable = ctx => { ctx.$('field').disabled = false; };
  // Форма сверяется до и после ответа моста на probe: переносим виджет ровно между ними.
  const move = after => ctx => {
    const { postMessage } = ctx.win;
    ctx.win.postMessage = data => {
      if (data.action === 'probe' && data.op !== undefined) {
        ctx.$('other').append(ctx.$('box'));
        after(ctx);
      }
      postMessage(data);
    };
  };
  const sendAjax = ctx => {
    const form = ctx.$('other');
    form.addEventListener('submit', event => event.preventDefault());
    form.requestSubmit();
    clear(ctx);
  };
  for (const [name, body, answer, prepare, change, error, repair = null] of [
    ['виджет: ответ на месте', FREE, token, none, none, null],
    ['виджет: поле очистили', FREE, token, none, clear, REASON.NOT_DELIVERED, none],
    ['виджет: поле выключили', FREE, token, none, disable, REASON.NO_RESPONSE_FIELD, enable],
    ['виджет: поле убрали', FREE, token, none, remove, REASON.NO_RESPONSE_FIELD],
    ['виджет: токен забрал колбэк', FREE.replace('<div ', '<div data-callback="take" '), token, take, none, null],
    ['текст: ответ на месте', FREE_TEXT, text, none, none, null],
    ['текст: поле очистили', FREE_TEXT, text, none, clear, REASON.NOT_DELIVERED, none],
    ['текст: поле убрали', FREE_TEXT, text, none, remove, REASON.IMAGE_NO_FIELD],
    ['поле в другой форме, ответ на месте', FOREIGN, text, none, none, null],
    ['поле в другой форме, очистили', FOREIGN, text, none, clear, REASON.NOT_DELIVERED, none],
    ['поле в другой форме, она ушла AJAX', FOREIGN, text, none, sendAjax, null],
    ['виджет перенесли, ответ на месте', MOVED, token, move(none), none, null],
    ['виджет перенесли и очистили', MOVED, token, move(clear), none, REASON.NOT_DELIVERED],
  ]) {
    const ctx = await load(body);
    prepare(ctx);
    await ctx.solve(7, answer);
    assert.deepEqual([ctx.reports(), ctx.events], [['injected'], []], `${name}: идёт submit_delay_ms`);
    change(ctx);
    await submitDelay();
    assert.deepEqual([ctx.view(), ctx.reports(), ctx.events, ctx.attempts.length], error
      ? [['failed', error], ['injected', 'failed'], [['failed', 7, error]], 0]
      : [['injected', null], ['injected'], SOLVED, body === FOREIGN && change === sendAjax ? 1 : 0], name);
    if (!repair) continue;
    repair(ctx);
    await ctx.manual();
    await ctx.solve(8, answer);
    await submitDelay();
    assert.deepEqual([ctx.view(), ctx.events.at(-1), ctx.attempts.length], [['injected', null], ['solved', 8, false], 0], `${name}: повтор`);
  }
});

// Память моста привязана к узлу и к последнему значению (CONTRACT §2.6): это известное ограничение, а не
// желаемое поведение. Число изменилось — поправьте и контракт.
test('обработчик input подменил поле или значение: о токене страница узнаёт дважды', async () => {
  for (const [name, handler, expected] of [
    ['ничего не менял', () => {}, 1],
    ['заменил узел поля', field => field.replaceWith(field.cloneNode()), 2],
    ['вписал другое значение', field => { field.value = 'other'; }, 2],
  ]) {
    const ctx = await load(WIDGET, { config: FILL_ONLY });
    let calls = 0;
    // Слушатель на форме: на самом поле он пропал бы вместе с узлом.
    ctx.win.document.querySelector('form').addEventListener('input', ({ target }) => {
      if (target.value !== TOKEN) return;
      calls += 1;
      if (calls === 1) handler(target);
    });
    await ctx.solve(7, { token: TOKEN });
    assert.deepEqual([calls, ctx.$('field').value], [expected, TOKEN], name);
  }
});

test('обработчик, забравший токен из поля, второй раз с ним не вызывается', async () => {
  for (const [name, type, handler] of [
    ['input очистил поле', 'input', field => { field.value = ''; }],
    ['change очистил поле', 'change', field => { field.value = ''; }],
    ['input отправил форму и сбросил её', 'input', ({ form }) => { form.requestSubmit(); form.reset(); }],
    ['change очистил поле и сам послал change', 'change', field => {
      field.value = '';
      field.dispatchEvent(new field.ownerDocument.defaultView.Event('change', { bubbles: true }));
    }],
  ]) {
    const ctx = await load(WIDGET, { config: FILL_ONLY });
    let calls = 0;
    ctx.$('field').addEventListener(type, ({ target }) => {
      if (!target.value) return;
      calls += 1;
      handler(target);
    });
    await ctx.solve(7, { token: TOKEN });
    assert.equal(calls, 1, name);
  }
});

test('итог инъекции: ответ моста и токен в поле', async () => {
  const clear = ctx => { ctx.$('field').value = ''; };
  const LOST = ['failed', REASON.NO_RESPONSE_FIELD];
  for (const [name, body, mute, prepare, report, view, events] of [
    ['ok, токен в поле', WIDGET, null, () => {}, 'injected', ['injected', null], SOLVED],
    // Токен отдан колбэку, и поле очистил он сам: ok моста достаточно.
    ['ok, поле пустое', CALLBACK, null, ctx => { ctx.win.take = () => clear(ctx); }, 'injected', ['injected', null], SOLVED],
    ['мост молчит, токен в поле', WIDGET, 'inject', () => {}, 'injected', ['injected', null], SOLVED],
    ['мост молчит, поле пустое', WIDGET, 'inject', ctx => ctx.$('field').addEventListener('change', () => clear(ctx)),
      'injected_with_error', LOST, [['failed', 7, REASON.NO_RESPONSE_FIELD]]],
  ]) {
    const ctx = await load(body, { config: FILL_ONLY, mute });
    prepare(ctx);
    await ctx.solve(7, { token: TOKEN });
    if (mute) await pause(TIMING.BRIDGE_ACK_MS + 100);
    assert.deepEqual([ctx.reports(), ctx.view(), ctx.events], [[report], view, events], name);
  }
});

const submitOnce = ctx => ctx.$('field').addEventListener('change', ({ target }) => target.form.submit(), { once: true });
const failOnce = async ctx => { await ctx.update('submitted', 7); await ctx.update('failed', 7, REASON.TASK_FAILED); };

test('ручной повтор: события и сообщения фону не путают попытки', async () => {
  const failed = (id, error = REASON.TASK_FAILED) => ['failed', id, error];
  const refuseRetry = n => (n === 1 ? queued() : { ok: false, error: REASON.TASK_LIMIT });
  for (const [name, body, options, play, view, departures, events] of [
    ['повтор отказал до номера', WIDGET, {}, async ctx => {
      await failOnce(ctx);
      await ctx.manual();
      await ctx.update('failed', null, REASON.TIMEOUT);
    }, ['failed', REASON.TIMEOUT], [], [failed(7), failed(null, REASON.TIMEOUT)]],
    ['форма ушла только в первой попытке', TEXT, {}, async ctx => {
      submitOnce(ctx);
      await ctx.solve(7, { text: 'AB12' });
      await ctx.manual();
      await ctx.solve(8, { text: 'CD34' });
      await submitDelay();
    }, ['injected', null], [7], [['solved', 8, false]]],
    ['форма ушла в первой попытке, во второй поле очистили', TEXT, {}, async ctx => {
      submitOnce(ctx);
      await ctx.solve(7, { text: 'AB12' });
      await ctx.manual();
      ctx.$('field').addEventListener('change', ({ target }) => { target.value = ''; });
      await ctx.solve(8, { text: 'CD34' });
    }, ['failed', REASON.NOT_DELIVERED], [7], [failed(8, REASON.NOT_DELIVERED)]],
    ['форму отправили ещё до ответа, а поле очистил обработчик', TEXT, {}, async ctx => {
      const form = ctx.win.document.querySelector('form');
      form.addEventListener('submit', event => event.preventDefault());
      form.requestSubmit();
      ctx.$('field').addEventListener('change', ({ target }) => { target.value = ''; });
      await ctx.solve(7, { text: 'AB12' });
    }, ['failed', REASON.NOT_DELIVERED], [], [failed(7, REASON.NOT_DELIVERED)]],
    ['поле очистили, пока фон думает над повтором', WIDGET,
      { detected: n => (n === 1 ? queued() : new Promise(() => {})) }, async ctx => {
        await ctx.solve(7, { token: TOKEN });
        await ctx.manual();
        ctx.$('field').value = '';
        await submitDelay();
      }, ['injected', null], [], []],
    // Срок отправки остался от первой попытки: пустое поле второй, ещё не решённой, — не отказ.
    ['виджет без формы: поле очистили, пока вторая задача решается', WIDGET.replace(/<\/?form>/g, ''), {}, async ctx => {
      await ctx.solve(7, { token: TOKEN });
      await ctx.manual();
      await ctx.update('submitted', 8);
      await ctx.update('polling', 8);
      ctx.$('field').value = '';
      await submitDelay();
    }, ['polling', null], [], []],
    ['AJAX забрал ответ, а повтору фон вернул ту же задачу', WIDGET,
      { detected: n => (n === 1 ? queued() : queued(7, 'injected')) }, async ctx => {
        ajax(ctx);
        await ctx.solve(7, { token: TOKEN });
        ctx.win.document.querySelector('form').requestSubmit();
        await ctx.manual();
        await submitDelay();
      }, ['injected', null], [], SOLVED],
    // Отказали повтору, а не задаче 7: её проход страница ещё узнает.
    ['фон отказал повтору, прежняя задача прошла', TEXT, { detected: refuseRetry }, async ctx => {
      await ctx.solve(7, { text: 'AB12' });
      await submitDelay();
      await ctx.manual();
      ctx.$('field').value = ''; // иначе детектор не узнает перерисованную картинку
      ctx.$('box').replaceWith(ctx.$('box').cloneNode());
      await pause(TIMING.SCAN_DEBOUNCE_MS + 50);
      await ctx.update('page_passed', 7);
    }, ['solved', null], [7], [failed(null, REASON.TASK_LIMIT), ['solved', 7, true]]],
    ['позднее submitted прежней задачи', WIDGET, {}, async ctx => {
      await failOnce(ctx);
      await ctx.manual();
      await ctx.update('submitted', 8);
      await ctx.update('submitted', 7);
      await ctx.update('failed', 8, REASON.TIMEOUT);
    }, ['failed', REASON.TIMEOUT], [], [failed(7), failed(8, REASON.TIMEOUT)]],
  ]) {
    const ctx = await load(body, options);
    await play(ctx);
    assert.deepEqual([ctx.view(), ctx.departures(), ctx.events], [view, departures, events], name);
  }
});

test('ручной повтор: сообщения об уходе формы считаются заново', async () => {
  const ctx = await load(TEXT, { departed: { ok: false } });
  ctx.$('field').addEventListener('change', ({ target }) => target.form.submit());
  const retry = async () => { ctx.runLong(TIMING.SUBMITTED_RETRY_MS); await settle(); };
  await ctx.solve(7, { text: 'AB12' });
  await retry();
  assert.deepEqual(ctx.departures(), [7, 7], 'первая попытка исчерпала свои сообщения');
  await ctx.manual();
  await ctx.solve(8, { text: 'CD34' });
  assert.deepEqual(ctx.departures(), [7, 7, 8], 'об уходе формы во второй попытке фон узнал');
  await retry();
  assert.deepEqual(ctx.departures(), [7, 7, 8, 8], 'и повтор у неё свой');
});

test('номер задачи из позднего снимка: прежний не затирает, недостающий добавляет', async () => {
  for (const [name, update, reply] of [
    ['номер принёс submitted, в снимке его нет', ['submitted', 7], queued()],
    ['обновление без номера, номер в снимке', ['polling', null], queued(7)],
  ]) {
    let release;
    const ctx = await load(WIDGET, { config: FILL_ONLY, detected: () => new Promise(resolve => { release = resolve; }) });
    await ctx.update(...update);
    release(reply);
    await settle();
    await ctx.deliver('token-deliver', { taskId: 7, token: TOKEN });
    assert.deepEqual([ctx.view(), ctx.events], [['injected', null], SOLVED], name);
  }
});

test('отказ автоматической постановки не мешает начатой следом ручной', async () => {
  const AUTO_OFF = { ok: false, error: REASON.AUTO_SOLVE_OFF };
  const LIMIT = { ok: false, error: REASON.TASK_LIMIT };
  for (const [name, replies, view, events] of [
    ['ручную приняли раньше', [[1, queued()], [0, AUTO_OFF]], ['queued', null], []],
    ['ручной отказали позже', [[0, AUTO_OFF], [1, LIMIT]], ['failed', REASON.TASK_LIMIT], [['failed', null, REASON.TASK_LIMIT]]],
  ]) {
    const release = [];
    const ctx = await load(WIDGET, { detected: () => new Promise(resolve => { release.push(resolve); }) });
    await ctx.manual();
    assert.equal(ctx.asks().length, 2);
    for (const [index, reply] of replies) {
      release[index](reply);
      await settle();
    }
    assert.deepEqual([ctx.view(), ctx.events], [view, events], name);
  }
});
