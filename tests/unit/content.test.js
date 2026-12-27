import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TIMING } from '../../src/shared/constants.js';

const KEY = '1x00000000000000000000AA';
const TOKEN = 'TK.' + 'x'.repeat(60);
const WIDGET = `<div class="cf-turnstile" data-sitekey="${KEY}"></div>`;
const FORM = `<form>${WIDGET}<button type="submit">go</button></form>`;
const FIELD = '<input name="cf-turnstile-response">';
const SINGLE = `<form><div class="cf-turnstile" data-sitekey="${KEY}">${FIELD}</div>
  <button type="submit">go</button></form>`;
const DUAL = `<form><div class="cf-turnstile" data-sitekey="${KEY}">
  <input name="cf-turnstile-response"><textarea name="cf-turnstile-response"></textarea>
</div><button type="submit">go</button></form>`;
let instance = 0;
let active = null;

// browser-shim читает globalThis.chrome один раз при импорте, поэтому заглушка
// одна на весь файл и делегирует активному контексту теста.
globalThis.chrome = {
  runtime: {
    id: 'ext',
    getManifest: () => ({ version: '0.1.0' }),
    sendMessage: message => active.sendMessage(message),
    onMessage: { addListener: listener => active.listeners.push(listener) },
  },
};

const settle = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

// Мост шлёт события из того же window, и content проверяет origin/source. jsdom при
// postMessage извне оставляет origin пустым и source чужим, поэтому событие собирается
// руками — ровно таким, каким его даёт браузер.
const evt = (win, data) => win.dispatchEvent(new win.MessageEvent('message', {
  source: win, origin: win.location.origin, data: { source: 'anticaptcha-evt', ...data },
}));

// Каждая проверка получает свой jsdom и свой экземпляр модуля: content.js держит
// состояние страницы в модульных переменных, кэш ESM-импорта смешал бы их.
const windows = [];
const realSetInterval = globalThis.setInterval;
// Окна jsdom удерживают событийный цикл: без закрытия процесс теста не завершается.
test.after(() => {
  globalThis.setInterval = realSetInterval;
  windows.forEach(win => win.close());
});

async function load(body, { config = {}, task = {}, markup = null } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, { url: 'https://page.example/form' });
  const win = dom.window;
  windows.push(win);
  const listeners = [];
  const sent = [];
  const commands = [];
  const intervals = [];
  const timers = [];
  const respond = {
    'get-config': () => ({ ok: true, ...config }),
    'widget-detected': () => ({ ok: true, task: { taskId: 'task-1', state: 'queued', ...task } }),
  };
  // Интервалы content'а (keepalive фона и опрос истечения токена) гоняем руками:
  // настоящие таймеры вешали бы процесс теста. Заглушка остаётся на весь файл —
  // вызовы идут в неё и после загрузки модуля.
  globalThis.setInterval = (fn, delay) => {
    intervals.push(delay);
    timers.push(fn);
    return -1;
  };
  for (const name of ['window', 'document', 'location', 'Event', 'CustomEvent', 'Node', 'HTMLFormElement',
    'HTMLElement', 'MutationObserver']) {
    globalThis[name] = win[name];
  }
  win.addEventListener('message', event => {
    if (event.data?.source !== 'anticaptcha-cmd') return;
    commands.push(event.data);
    if (event.data.action === 'inject') {
      evt(win, { event: 'result', uid: event.data.uid, ok: true });
    }
  });
  // Часть сообщений (task-update) контент не ack-ит: резолвим по таймеру, иначе
  // прогон висит на await. Тик таймера — тот же порядок, что и в браузере.
  const deliver = (payload, type = 'token-deliver') => new Promise(resolve => {
    let value;
    for (const listener of listeners) listener({ v: 1, type, payload }, { tab: { id: 1 } }, result => (value = result));
    setTimeout(() => resolve(value), 0);
  });
  const seen = () => win.document.querySelector(markup ?? '.cf-turnstile');
  active = {
    listeners,
    sendMessage: message => {
      sent.push(message);
      return Promise.resolve((respond[message.type] ?? (() => ({ ok: true })))());
    },
  };
  await import(`../../src/content/content.js?${instance += 1}`);
  await settle();
  return {
    win, sent, commands, intervals, deliver, seen,
    runTimers: () => timers.forEach(fn => fn()),
    detections: () => sent.filter(m => m.type === 'widget-detected'),
  };
}

test('маркеры установки, версия и агрегатный статус страницы', async () => {
  const { win, detections } = await load(FORM);
  const root = win.document.documentElement;
  assert.equal(root.getAttribute('data-anticaptcha'), '1');
  assert.equal(root.getAttribute('data-anticaptcha-version'), '0.1.0');
  assert.equal(root.getAttribute('data-anticaptcha-status'), 'working');
  assert.equal(detections().length, 1);
});

// Перехват объявляет виджет в MAIN мире, где слушателя content ещё не было; единственная
// страховка — попросить replay() при старте, иначе render-only виджет теряется молча.
test('на старте content просит replay подтверждённых виджетов', async () => {
  const { commands } = await load('<p>капчи нет</p>');
  assert.deepEqual(commands.filter(({ action }) => action === 'probe'),
    [{ source: 'anticaptcha-cmd', action: 'probe' }]);
});

test('wire-профиль уходит в очередь без DOM-узла, контейнер помечен', async () => {
  const { detections, seen } = await load(FORM);
  const { payload } = detections()[0];
  assert.equal(payload.type, 'turnstile');
  assert.equal(payload.siteKey, KEY);
  assert.equal(payload.widgetUid, payload.uid);
  assert.equal(payload.href, 'https://page.example/form');
  assert.equal('container' in payload, false);
  assert.deepEqual(payload.fieldNames, ['cf-turnstile-response']);
  const node = seen();
  assert.equal(node.getAttribute('data-anticaptcha-widget'), 'turnstile');
  assert.equal(node.getAttribute('data-anticaptcha-state'), 'queued');
  assert.equal(node.getAttribute('data-anticaptcha-task'), 'task-1');
});

test('предрешённый виджет и текстовая капча в очередь не попадают', async () => {
  const solved = await load(`<form><div class="cf-turnstile" data-sitekey="${KEY}">
    <input name="cf-turnstile-response" value="already"></div></form>`);
  assert.deepEqual(solved.detections(), []);
  assert.equal(solved.seen().getAttribute('data-anticaptcha-state'), 'detected');
  const text = await load('<form><img src="/captcha.png"><input type="text" name="code"></form>');
  assert.deepEqual(text.detections(), [], 'image_text подключается в M4');
});

test('script-маркер заводится только после подтверждения рендера', async () => {
  const script = '<script src="https://www.google.com/recaptcha/api.js?render=6Lc6BAAAAAAAAChqRbQZcn9vyhUjhC3mYt1R"></script>';
  const ctx = await load(script);
  assert.deepEqual(ctx.detections(), []);
  const probe = ctx.commands.find(command => command.action === 'probe');
  assert.ok(probe, 'content попросил мост подтвердить рендер');
  const uid = `recaptcha_v3:6Lc6BAAA:${probe.uid.split(':')[2]}`;
  evt(ctx.win, {
    event: 'widget-seen', uid, type: 'recaptcha_v3',
    siteKey: '6Lc6BAAAAAAAAChqRbQZcn9vyhUjhC3mYt1R', hasCallback: true,
  });
  await settle();
  const created = ctx.detections();
  assert.equal(created.length, 1);
  assert.equal(created[0].payload.widgetUid, uid);
  assert.equal(created[0].payload.type, 'recaptcha_v3');
});

test('токен пишется во все поля контейнера, колбэк зовётся, форма отправляется один раз', async () => {
  const ctx = await load(DUAL, { config: { auto_submit: true, submit_delay_ms: 0 } });
  const form = ctx.win.document.querySelector('form');
  let submits = 0;
  form.requestSubmit = () => { submits += 1; };
  await ctx.deliver({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 'task-1', type: 'turnstile', token: TOKEN });
  await settle(20);
  const values = [...form.querySelectorAll('[name="cf-turnstile-response"]')].map(field => field.value);
  assert.deepEqual(values, [TOKEN, TOKEN], 'input и textarea провайдера получают токен');
  assert.equal(ctx.commands.filter(command => command.action === 'inject').length, 1);
  const inject = ctx.commands.find(command => command.action === 'inject');
  assert.equal(inject.token, TOKEN);
  assert.ok(inject.containerPath.startsWith('body>'), 'путь контейнера для резолва в MAIN мире');
  const injected = ctx.sent.find(message => message.type === 'inject-result');
  assert.equal(injected.payload.state, 'injected');
  assert.equal(submits, 1);
  assert.equal(form.getAttribute('data-anticaptcha-submitted'), '1');
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'solved', 'page_passed наружу — словарь §10');
  await ctx.deliver({ widgetUid: inject.uid, taskId: 'task-1', type: 'turnstile', token: TOKEN });
  await settle(20);
  assert.equal(submits, 1, 'повторный сабмит той же формы запрещён');
});

test('страница получает status, solved и failed (SPEC §10)', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: true, submit_delay_ms: 0 } });
  const events = [];
  for (const name of ['status', 'solved', 'failed']) {
    ctx.win.addEventListener(`anticaptcha:${name}`, event => events.push({ name, ...event.detail }));
  }
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.deliver({ widgetUid: uid, taskId: 'task-1', type: 'turnstile', token: TOKEN });
  await settle(20);
  // detected и queued уходят во время загрузки страницы, слушатель — после.
  assert.deepEqual(events.filter(event => event.name === 'status').map(event => event.state),
    ['polling', 'injected', 'solved']);
  const solved = events.filter(event => event.name === 'solved');
  assert.equal(solved.length, 1, 'ровно один solved на попытку');
  assert.deepEqual([solved[0].widgetUid, solved[0].taskId, solved[0].submitted], [uid, 'task-1', true]);
  assert.deepEqual(solved[0].type, 'turnstile');
  events.length = 0;
  await ctx.deliver({ widgetUid: uid, taskId: 'task-1', state: 'unknown', error: 'Сервис не нашёл задачу.' }, 'task-update');
  await settle(20);
  assert.deepEqual(events.filter(event => event.name === 'failed').map(event => event.error),
    ['Сервис не нашёл задачу.']);
  assert.equal(events.filter(event => event.name === 'status').at(-1).state, 'failed');
});

test('события input и change уходят с bubbles, их слушает страница', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: false } });
  const form = ctx.win.document.querySelector('form');
  const events = [];
  form.addEventListener('input', event => events.push(event.type));
  form.addEventListener('change', event => events.push(event.type));
  await ctx.deliver({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 'task-1', token: TOKEN });
  await settle(20);
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(ctx.win.document.querySelector('form').requestSubmit === undefined, false);
});

test('авто-сабмит выключен в конфиге — поле заполнено, форма не отправлена', async () => {
  const ctx = await load(DUAL, { config: { auto_submit: false } });
  const form = ctx.win.document.querySelector('form');
  let submits = 0;
  form.requestSubmit = () => { submits += 1; };
  await ctx.deliver({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 'task-1', token: TOKEN });
  await settle(20);
  assert.equal(submits, 0);
  assert.equal(form.querySelector('input').value, TOKEN);
  assert.equal(form.getAttribute('data-anticaptcha-submitted'), null);
});

test('форма с платёжными полями не отправляется никогда', async () => {
  const payment = `<form><div class="cf-turnstile" data-sitekey="${KEY}">${FIELD}</div>
    <input name="cardnumber"><button type="submit">go</button></form>`;
  const ctx = await load(payment, { config: { auto_submit: true, submit_delay_ms: 0 } });
  const form = ctx.win.document.querySelector('form');
  let submits = 0;
  form.requestSubmit = () => { submits += 1; };
  await ctx.deliver({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 'task-1', token: TOKEN });
  await settle(20);
  assert.equal(submits, 0, 'кредитные поля — только заполнить');
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected');
});

test('failed долетает до DOM, страница разблокируется', async () => {
  const ctx = await load(FORM);
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.deliver({ widgetUid: uid, taskId: 'task-1', state: 'failed', error: 'Сервис не смог решить задачу.' }, 'task-update');
  await settle();
  const node = ctx.seen();
  assert.equal(node.getAttribute('data-anticaptcha-state'), 'failed');
  assert.equal(node.getAttribute('data-anticaptcha-error'), 'Сервис не смог решить задачу.');
  assert.equal(win0(ctx).getAttribute('data-anticaptcha-status'), 'failed');
});

const win0 = ctx => ctx.win.document.documentElement;

test('после навигации с той же капчей повторно не решаем', async () => {
  const ctx = await load(DUAL, { config: { auto_submit: true, submit_delay_ms: 0 } });
  const form = ctx.win.document.querySelector('form');
  form.requestSubmit = () => form.dispatchEvent(new ctx.win.Event('submit', { bubbles: true, cancelable: true }));
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.deliver({ widgetUid: uid, taskId: 'task-1', token: TOKEN });
  await settle(20);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'solved');
  ctx.sent.length = 0;
  await ctx.deliver({}, 'resync');
  await settle(20);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed');
  assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), /после отправки формы/);
  assert.deepEqual(ctx.detections(), [], 'новая задача не заводится');
});

test('keepalive будит фон, пока задача не решена, и глушится после неудачи', async () => {
  const ctx = await load(FORM);
  assert.deepEqual(ctx.intervals, [20000]);
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.deliver({ widgetUid: uid, taskId: 'task-1', state: 'failed' }, 'task-update');
  await settle();
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed');
});

test('явный render без атрибутов: профиль приходит из перехвата моста', async () => {
  const markup = '<form><div id="widget"></div><button type="submit">go</button></form>';
  const ctx = await load(markup, { config: { auto_submit: true, submit_delay_ms: 0 }, markup: '#widget' });
  assert.deepEqual(ctx.detections(), [], 'у контейнера нет ни атрибута, ни поля — детектор молчит');
  evt(ctx.win, {
    event: 'widget-seen', uid: 'hcaptcha:10000000:0-0', type: 'hcaptcha',
    siteKey: '10000000-ffff-ffff-ffff-000000000001', hasCallback: true,
  });
  await settle(20);
  const created = ctx.detections();
  assert.equal(created.length, 1, 'перехват render — самостоятельный источник детекции');
  const { payload } = created[0];
  assert.equal(payload.widgetUid, 'hcaptcha:10000000:0-0');
  assert.equal(payload.type, 'hcaptcha');
  assert.equal(payload.source, 'render');
  assert.equal(payload.explicit, true);
  assert.deepEqual(payload.fieldNames, ['h-captcha-response']);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-widget'), 'hcaptcha');
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'queued');
});

test('форма уходит один раз и только когда заполнены все её виджеты', async () => {
  const pair = `<form><div class="cf-turnstile" data-sitekey="${KEY}">
      <input name="cf-turnstile-response-a"></div>
    <div class="cf-turnstile" data-sitekey="${KEY.slice(0, 8)}BBBB">
      <input name="cf-turnstile-response-b"></div>
    <button type="submit">go</button></form>`;
  const ctx = await load(pair, { config: { auto_submit: true, submit_delay_ms: 0 }, markup: '.cf-turnstile' });
  const form = ctx.win.document.querySelector('form');
  let submits = 0;
  form.requestSubmit = () => { submits += 1; };
  const [first, second] = ctx.detections().map(message => message.payload.widgetUid);
  assert.equal(ctx.detections().length, 2, 'uid различает два контейнера одного ключа');
  await ctx.deliver({ widgetUid: first, taskId: 'task-1', token: TOKEN });
  await settle(20);
  assert.equal(submits, 0, 'второе поле ещё пустое — форма не уходит');
  assert.equal(ctx.win.document.querySelectorAll('.cf-turnstile')[0]
    .getAttribute('data-anticaptcha-state'), 'injected');
  await ctx.deliver({ widgetUid: second, taskId: 'task-2', token: `${TOKEN}B` });
  await settle(20);
  assert.equal(submits, 1, 'одна отправка на форму');
  const states = [...ctx.win.document.querySelectorAll('.cf-turnstile')]
    .map(node => node.getAttribute('data-anticaptcha-state'));
  assert.deepEqual(states, ['solved', 'solved'], 'оба виджета отчитаны решёнными');
  const values = [...form.querySelectorAll('[name^="cf-turnstile-response"]')].map(field => field.value);
  assert.deepEqual(values, [TOKEN, `${TOKEN}B`], 'у каждого поля свой токен');
  assert.equal(form.getAttribute('data-anticaptcha-submitted'), '1');
});

test('сброшенное провайдером поле считается истечением токена', async () => {
  const ctx = await load(DUAL, { config: { auto_submit: false } });
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.deliver({ widgetUid: uid, taskId: 'task-1', token: TOKEN });
  await settle(20);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected');
  for (const field of ctx.win.document.querySelectorAll('[name="cf-turnstile-response"]')) field.value = '';
  ctx.runTimers();
  await settle(20);
  const again = ctx.detections();
  assert.equal(again.length, 2);
  assert.equal(again[1].payload.expiredTaskId, 'task-1');
  assert.equal(again[1].payload.widgetUid, uid);
  assert.ok(ctx.intervals.includes(TIMING.EXPIRY_POLL_MS), 'истечение ловится опросом поля');
  assert.ok(ctx.commands.some(command => command.action === 'reset'), 'SPEC §5.3: перед повтором reset() виджета');
});
