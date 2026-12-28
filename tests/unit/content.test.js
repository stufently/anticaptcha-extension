import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { detectWidgets } from '../../src/content/detectors.js';
import { createEntry, holdsToken, writeToken } from '../../src/content/entry.js';
import { TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { relayEvents } from '../../src/page/event-relay.js';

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
const local = {};
globalThis.chrome = {
  storage: { local: { get: async () => local, set: async data => Object.assign(local, data) } },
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

const until = async check => {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5));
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

// Долгие таймеры content'а (окна ожидания в секунды) ставятся через window: их гоняем руками.
const LONG_TIMER_MS = 1000;

// replies — ответ моста на команду: { reset: { ok: false, error } }; null — моста нет.
async function load(body, {
  config = {}, task = {}, markup = null, detected = null, ack = true, replies = {}, prepare = () => {},
} = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, {
    url: 'https://page.example/form',
    virtualConsole: new VirtualConsole(), // «навигация не реализована» после каждой отправки формы
  });
  const win = dom.window;
  windows.push(win);
  win.document.elementFromPoint = () => null; // в jsdom нет вёрстки
  relayEvents(win); // как мост в MAIN-мире: события SPEC §10 создаёт он
  const frames = []; // jsdom кадров не рисует
  win.requestAnimationFrame = fn => { frames.push(Date.now()); return setTimeout(fn, 0); };
  const long = new Set();
  const { setTimeout: shortTimer, clearTimeout: clearShort } = win;
  win.setTimeout = (fn, delay) => {
    if (delay < LONG_TIMER_MS) return shortTimer.call(win, fn, delay);
    const timer = { fn, delay };
    long.add(timer);
    return timer;
  };
  win.clearTimeout = timer => { if (!long.delete(timer)) clearShort.call(win, timer); };
  const solvedEvents = [];
  win.addEventListener('anticaptcha:solved', event => solvedEvents.push(event.detail.submitted));
  prepare(win);
  const listeners = [];
  const sent = [];
  const commands = [];
  const intervals = [];
  const timers = [];
  const respond = {
    'get-config': typeof config === 'function' ? config : () => ({ ok: true, ...config }),
    'widget-detected': detected ?? (() => ({ ok: true, task: { taskId: null, state: 'queued', ...task } })),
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
    const { action, uid = null, op } = event.data;
    const reply = action in replies ? replies[action] : { ok: true };
    if (ack && op !== undefined && reply) evt(win, { event: 'result', action, uid, op, ...reply });
  });
  // Поколение экземпляра фон узнаёт из первого же сообщения о виджете и возвращает в каждом своём.
  const generation = () => sent.find(message => message.payload?.generation)?.payload.generation;
  // Часть сообщений (task-update) контент не ack-ит: резолвим по таймеру, иначе
  // прогон висит на await. Тик таймера — тот же порядок, что и в браузере.
  const deliver = (payload, type = 'token-deliver') => new Promise(resolve => {
    let value;
    // Тип задачи очередь кладёт в каждый результат; тест называет его, только когда проверяет.
    const task = sent.find(message => message.payload?.widgetUid === payload.widgetUid)?.payload.type;
    const extra = type === 'token-deliver' ? { type: task } : {};
    const message = { v: 1, type, payload: { generation: generation(), ...extra, ...payload } };
    for (const listener of listeners) listener(message, { tab: { id: 1 } }, result => (value = result));
    setTimeout(() => resolve(value), 0);
  });
  // Как очередь: номер задачи (целое число сервиса) приходит с submitted, потом результат.
  const give = async payload => {
    const { widgetUid, taskId } = payload;
    await deliver({ widgetUid, taskId, state: 'submitted' }, 'task-update');
    return deliver(payload);
  };
  const seen = () => win.document.querySelector(markup ?? '.cf-turnstile');
  active = {
    listeners,
    sendMessage: message => {
      sent.push(message);
      return Promise.resolve((respond[message.type] ?? (() => ({ ok: true })))(message));
    },
  };
  await import(`../../src/content/content.js?${instance += 1}`);
  await settle();
  return {
    win, sent, commands, intervals, deliver, give, seen, frames, generation, solvedEvents,
    runTimers: () => timers.forEach(fn => fn()),
    runLong: delay => [...long].filter(timer => timer.delay === delay).forEach(({ fn }) => fn()),
    detections: () => sent.filter(m => m.type === 'widget-detected'),
    departures: () => sent.filter(m => m.type === 'submitted').map(m => m.payload),
    // Фон увидел завершённую навигацию фрейма, куда ушла форма.
    pass: (taskId = 7, index = 0) => deliver({ taskId, state: 'page_passed',
      widgetUid: sent.filter(m => m.type === 'widget-detected')[index].payload.widgetUid }, 'task-update'),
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
});

test('предрешённый виджет в очередь не попадает', async () => {
  const solved = await load(`<form><div class="cf-turnstile" data-sitekey="${KEY}">
    <input name="cf-turnstile-response" value="already"></div></form>`);
  assert.deepEqual(solved.detections(), []);
  assert.equal(solved.seen().getAttribute('data-anticaptcha-state'), 'detected');
});

// Кроме v3, которой content отказывает, script-маркер в детекторе есть только у SmartCaptcha.
// Тип по умолчанию выключен у фона, но фон здесь — заглушка: проверяем путь самого content'а.
const SMART_KEY = 'ysc1_demo_key';
const SMART_SCRIPT = `<script src="https://smartcaptcha.yandexcloud.net/captcha.js?sitekey=${SMART_KEY}"></script>`;
const SMART_SEEN = { event: 'widget-seen', type: 'yandex_smartcaptcha', siteKey: SMART_KEY };

test('script-маркер заводится только после подтверждения рендера', async () => {
  const ctx = await load(SMART_SCRIPT);
  assert.deepEqual(ctx.detections(), []);
  const probe = ctx.commands.find(command => command.action === 'probe');
  assert.ok(probe?.uid, 'content попросил мост подтвердить рендер');
  evt(ctx.win, { ...SMART_SEEN, uid: probe.uid });
  await settle();
  assert.deepEqual(ctx.detections().map(({ payload }) => [payload.widgetUid, payload.type]),
    [[probe.uid, 'yandex_smartcaptcha']]);
});

// Вместо контейнера у такого виджета тег <script>, и страницы убирают его после загрузки.
test('скрипт провайдера убрали из разметки: токен всё равно уходит мосту', async () => {
  const ctx = await load(SMART_SCRIPT);
  evt(ctx.win, { ...SMART_SEEN, uid: ctx.commands.find(({ action }) => action === 'probe').uid });
  await settle();
  ctx.win.document.querySelector('script').remove();
  await rescan(); // задача в работе переживает и пересканирование без тега
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(ctx.commands.find(({ action }) => action === 'inject')?.token, TOKEN);
  assert.equal(ctx.sent.find(message => message.type === 'inject-result').payload.state, 'injected');
});

test('v3 в очередь не уходит: наружу отказ, соседние виджеты решаются', async () => {
  const siteKey = '6Lc6BAAAAAAAAChqRbQZcn9vyhUjhC3mYt1R';
  const ctx = await load(`<script src="https://www.google.com/recaptcha/api.js?render=${siteKey}"></script>${SINGLE}`,
    { config: { auto_submit: false } });
  const failures = [];
  ctx.win.addEventListener('anticaptcha:failed', ({ detail }) => failures.push([detail.type, detail.error]));
  const { uid } = ctx.commands.find(command => command.action === 'probe' && command.uid);
  // Отказ наступает по подтверждённому execute: без сообщения моста v3 и так ждёт в detected.
  evt(ctx.win, { event: 'widget-seen', uid, type: 'recaptcha_v3', siteKey });
  await settle();
  const script = ctx.win.document.querySelector('script');
  assert.deepEqual([script.getAttribute('data-anticaptcha-state'), script.getAttribute('data-anticaptcha-error')],
    ['failed', REASON.TYPE_DISABLED]);
  assert.deepEqual(failures, [['recaptcha_v3', REASON.TYPE_DISABLED]]);

  // Виджет, появившийся после отказа, находится и ставится в очередь.
  ctx.win.document.body.insertAdjacentHTML('beforeend', `<div class="h-captcha" data-sitekey="${HC_KEY}"></div>`);
  await rescan();
  assert.deepEqual(ctx.detections().map(({ payload }) => payload.type), ['turnstile', 'hcaptcha']);
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(ctx.win.document.querySelector('input').value, TOKEN);
  assert.deepEqual(statesOf(ctx), ['injected']);

  await ctx.deliver({}, 'solve-request');
  await settle();
  assert.equal(ctx.detections().some(({ payload }) => payload.type === 'recaptcha_v3'), false, 'и кнопкой из popup');
});

test('токен пишется во все поля контейнера,колбэк зовётся, форма отправляется один раз', async () => {
  const ctx = await load(DUAL, { config: { auto_submit: true, submit_delay_ms: 0 } });
  const form = ctx.win.document.querySelector('form');
  let submits = 0;
  form.addEventListener('submit', () => { submits += 1; });
  await ctx.give({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 7, type: 'turnstile', token: TOKEN });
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
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected', 'ушла — ещё не прошла');
  await ctx.pass();
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'solved', 'page_passed наружу — словарь §10');
  await ctx.give({ widgetUid: inject.uid, taskId: 7, type: 'turnstile', token: TOKEN });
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
  await ctx.give({ widgetUid: uid, taskId: 7, type: 'turnstile', token: TOKEN });
  await settle(20);
  assert.equal(events.some(event => event.name === 'solved'), false, 'до навигации submitted неизвестен');
  await ctx.pass();
  // detected и queued уходят во время загрузки страницы, слушатель — после.
  assert.deepEqual(events.filter(event => event.name === 'status').map(event => event.state),
    ['submitted', 'polling', 'injected', 'solved']);
  const solved = events.filter(event => event.name === 'solved');
  assert.equal(solved.length, 1, 'ровно один solved на попытку');
  assert.deepEqual([solved[0].widgetUid, solved[0].taskId, solved[0].submitted], [uid, 7, true]);
  assert.deepEqual(solved[0].type, 'turnstile');
  events.length = 0;
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'unknown', error: 'Сервис не нашёл задачу.' }, 'task-update');
  await settle(20);
  assert.deepEqual(events.filter(event => event.name === 'failed').map(event => event.error),
    ['Сервис не нашёл задачу.']);
  assert.equal(events.filter(event => event.name === 'status').at(-1).state, 'failed');
});

// Firefox не даёт странице прочитать объект из мира content'а, а строку даёт.
test('события передаются мосту строкой, сам content событий SPEC §10 не создаёт', async () => {
  const announced = [];
  const created = [];
  await load(FORM, { prepare: win => {
    win.addEventListener('anticaptcha-announce', event => announced.push(event.detail));
    win.addEventListener('anticaptcha:status', event => created.push(event.detail.state));
  } });
  assert.deepEqual(announced.map(detail => typeof detail), ['string', 'string']);
  assert.deepEqual(created, ['detected', 'queued'], 'по одному событию на передачу');
});

test('show_indicator: гейт на <html> закрыт до ответа фона и при false', async () => {
  const gate = ctx => win0(ctx).getAttribute('data-anticaptcha-state');
  assert.equal(gate(await load(FORM)), null, 'по умолчанию индикатор включён');
  assert.equal(gate(await load(FORM, { config: { show_indicator: true } })), null);
  assert.equal(gate(await load(FORM, { config: () => ({ ok: false }) })), 'idle', 'политики нет — не показываем');
  const settings = { show_indicator: false };
  const ctx = await load(FORM, { config: () => ({ ok: true, ...settings }) });
  assert.equal(gate(ctx), 'idle');
  settings.show_indicator = true;
  await ctx.deliver({}, 'resync');
  await settle();
  assert.equal(gate(ctx), null, 'после пересканирования действует новая настройка');
});

test('события input и change уходят с bubbles, их слушает страница', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: false } });
  const form = ctx.win.document.querySelector('form');
  const events = [];
  form.addEventListener('input', event => events.push(event.type));
  form.addEventListener('change', event => events.push(event.type));
  await ctx.give({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 7, token: TOKEN });
  await settle(20);
  assert.deepEqual(events, ['input', 'change']);
});

test('авто-сабмит выключен в конфиге — поле заполнено, форма не отправлена', async () => {
  const ctx = await load(DUAL, { config: { auto_submit: false } });
  const form = ctx.win.document.querySelector('form');
  let submits = 0;
  form.addEventListener('submit', () => { submits += 1; });
  await ctx.give({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(submits, 0);
  assert.equal(form.querySelector('input').value, TOKEN);
  assert.equal(form.getAttribute('data-anticaptcha-submitted'), null);
});

test('форма с платёжными полями не отправляется никогда', async () => {
  const widget = `<div class="cf-turnstile" data-sitekey="${KEY}">${FIELD}</div>`;
  // Ни в одном примере, кроме последних трёх, нет подстроки card: каждый признак сторожит себя сам.
  for (const payment of [
    `<form>${widget}<input name="cvv"><button type="submit">go</button></form>`,
    `<form>${widget}<input name="user_CVC"><button type="submit">go</button></form>`,
    `<form>${widget}<input name="number" autocomplete="cc-number"><button type="submit">go</button></form>`,
    `<form>${widget}<input name="number" autocomplete="billing cc-exp"><button type="submit">go</button></form>`,
    `<form id="pay">${widget}<button type="submit">go</button></form><input name="cvv" form="pay">`,
    `<form id="pay">${widget}<button type="submit">go</button></form><input name="n" autocomplete="cc-csc" form="pay">`,
    `<form>${widget}<input name="cardnumber"><button type="submit">go</button></form>`,
    `<form id="pay">${widget}<button type="submit">go</button></form><input name="cardnumber" form="pay">`,
    `<form>${widget}<iframe name="card-frame"></iframe><button type="submit">go</button></form>`,
  ]) {
    const ctx = await load(payment, { config: { auto_submit: true, submit_delay_ms: 0 } });
    const form = ctx.win.document.querySelector('form');
    let submits = 0;
    form.addEventListener('submit', () => { submits += 1; });
    await ctx.give({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 7, token: TOKEN });
    await settle(20);
    assert.equal(submits, 0, payment);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected');
  }
});

test('failed долетает до DOM, страница разблокируется', async () => {
  const ctx = await load(FORM);
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'submitted' }, 'task-update');
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'failed', error: 'Сервис не смог решить задачу.' }, 'task-update');
  await settle();
  const node = ctx.seen();
  assert.equal(node.getAttribute('data-anticaptcha-state'), 'failed');
  assert.equal(node.getAttribute('data-anticaptcha-error'), 'Сервис не смог решить задачу.');
  assert.equal(win0(ctx).getAttribute('data-anticaptcha-status'), 'failed');
});

const win0 = ctx => ctx.win.document.documentElement;

test('после навигации с той же капчей повторно не решаем', async () => {
  const repaint = markup => ctx => { ctx.win.document.querySelector('form').outerHTML = markup; };
  for (const [name, open, answer, comeBack] of [
    ['поле сброшено', () => load(DUAL, { config: SUBMITTING }), { token: TOKEN }, ctx => emptyFields(ctx)],
    ['поле сброшено, разметка сдвинулась', () => load(DUAL, { config: SUBMITTING }), { token: TOKEN }, ctx => {
      ctx.win.document.querySelector('form').before(ctx.win.document.createElement('p'));
      emptyFields(ctx);
    }],
    ['виджет перерисован', () => load(DUAL, { config: SUBMITTING }), { token: TOKEN }, repaint(DUAL)],
    ['текстовая капча: поле очищено', () => loadText(), { text: 'AB12' }, ctx => { ctx.field.value = ''; }],
    ['текстовая капча: новая картинка', () => loadText(), { text: 'AB12' }, ctx => { ctx.seen().src = '/captcha.php?sid=2'; }],
    ['текстовая капча перерисована', () => loadText(), { text: 'AB12' }, repaint(TEXT_FORM)],
  ]) {
    const ctx = await open();
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, ...answer });
    await settle(20);
    assert.equal(ctx.departures().length, 1, name);
    ctx.sent.length = 0;
    comeBack(ctx);
    await ctx.deliver({}, 'resync');
    await settle(20);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed', name);
    assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), /после отправки формы/, name);
    assert.deepEqual(ctx.detections(), [], `${name}: новая задача не заводится`);
  }
});

// history.replaceState и смена хэша сразу после отправки тоже дают resync, а навигация ещё идёт.
test('resync во время навигации отказом не считается: ответ на месте', async () => {
  for (const [name, open, answer] of [
    ['виджет', () => load(SINGLE, { config: SUBMITTING }), { token: TOKEN }],
    ['текстовая капча', () => loadText(), { text: 'AB12' }],
  ]) {
    const ctx = await open();
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, ...answer });
    await settle(20);
    assert.equal(ctx.departures().length, 1, name);
    ctx.win.history.replaceState(null, '', '#sent');
    await ctx.deliver({}, 'resync');
    await settle(20);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected', name);
    assert.deepEqual(ctx.sent.filter(m => m.type === 'inject-result').map(m => m.payload.state), ['injected'], name);
    await ctx.pass();
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'solved', name);
  }
});

test('keepalive будит фон, пока задача не решена, и глушится после неудачи', async () => {
  const ctx = await load(FORM);
  assert.deepEqual(ctx.intervals, [20000]);
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'submitted' }, 'task-update');
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'failed' }, 'task-update');
  await settle();
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed');
});

const HC_KEY = '10000000-ffff-ffff-ffff-000000000001';
const RENDERED = { event: 'widget-seen', uid: 'hcaptcha:10000000:0-0', type: 'hcaptcha', siteKey: HC_KEY, hasCallback: true };
const EMPTY_FORM = '<form><div id="widget"></div><button type="submit">go</button></form>';
const frameOf = src => Object.assign(globalThis.document.createElement('iframe'), { src });
const fieldOf = (tag, name) => Object.assign(globalThis.document.createElement(tag), { name });

test('кандидат без следов провайдера в DOM: ни задачи, ни инъекции, ни сабмита', async () => {
  for (const [name, message, add] of [
    ['пустой контейнер', {}, () => {}],
    ['iframe постороннего хоста', {}, node => node.append(frameOf('https://hcaptcha.com.example/1/'))],
    ['поле чужого провайдера', {}, node => node.append(fieldOf('input', 'cf-turnstile-response'))],
    ['ключ не той формы', { siteKey: '10000000 bad key' }, node => node.append(fieldOf('textarea', 'h-captcha-response'))],
  ]) {
    const ctx = await load(EMPTY_FORM, { config: SUBMITTING, markup: '#widget' });
    let submits = 0;
    ctx.win.document.querySelector('form').addEventListener('submit', () => { submits += 1; });
    evt(ctx.win, { ...RENDERED, ...message });
    add(ctx.seen());
    await rescan();
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'detected', name);
    // Кнопка в popup подтверждения не заменяет.
    await ctx.deliver({}, 'solve-request');
    ctx.runLong(TIMING.RENDER_CONFIRM_MS);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed', name);
    assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), /не подтверждён/, name);
    assert.deepEqual([ctx.detections().length, submits, ctx.commands.some(({ action }) => action === 'inject')],
      [0, 0, false], name);
  }
});

test('следы провайдера появились после отказа: виджет решается без нового сообщения моста', async () => {
  for (const [name, trigger] of [['resync', ctx => ctx.deliver({}, 'resync')], ['мутация DOM', () => rescan()]]) {
    const ctx = await load(EMPTY_FORM, { markup: '#widget' });
    evt(ctx.win, RENDERED);
    await settle();
    ctx.runLong(TIMING.RENDER_CONFIRM_MS);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed', name);
    ctx.seen().append(fieldOf('textarea', 'h-captcha-response'));
    await trigger(ctx);
    await settle();
    assert.deepEqual([ctx.detections().length, ctx.seen().getAttribute('data-anticaptcha-state')], [1, 'queued'], name);
    await rescan();
    assert.equal(ctx.detections().length, 1, `${name}: вторая задача не заводится`);
  }
});

test('сообщение моста с чужим типом, путём или без ключа кандидата не заводит', async () => {
  for (const patch of [{ type: 'image_text', uid: 'image_text:10000000:0-0' }, { type: 'recaptcha_v3', uid: 'recaptcha_v3:10000000:0-0' },
    { uid: 'hcaptcha:zzz:0-0' }, { uid: 'hcaptcha:10000000:9-9' }, { siteKey: undefined }, { uid: undefined }]) {
    const ctx = await load(EMPTY_FORM, { markup: '#widget' });
    evt(ctx.win, { ...RENDERED, ...patch });
    await settle();
    assert.equal(ctx.seen().hasAttribute('data-anticaptcha-state'), false, JSON.stringify(patch));
  }
});

// Каждый рабочий путь провайдера обязан подтвердиться: иначе правка сломала бы явный render.
test('подтверждённый render создаёт задачу ровно один раз', async () => {
  const V2_KEY = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';
  const v2 = { uid: 'recaptcha_v2:6LeIxAcT:0-0', type: 'recaptcha_v2', siteKey: V2_KEY };
  for (const [name, message, add] of [
    ['iframe hCaptcha', {}, node => node.append(frameOf(`https://newassets.hcaptcha.com/captcha/v1/x?sitekey=${HC_KEY}`))],
    ['поле hCaptcha', {}, node => node.append(fieldOf('textarea', 'h-captcha-response'))],
    ['managed Turnstile: iframe в closed shadow, видно только поле',
      { uid: `turnstile:${KEY.slice(0, 8)}:0-0`, type: 'turnstile', siteKey: KEY },
      node => node.append(fieldOf('input', 'cf-turnstile-response'))],
    ['v2 invisible: бейдж в конце body', v2, node => {
      const badge = Object.assign(globalThis.document.createElement('div'), { className: 'grecaptcha-badge' });
      badge.append(frameOf(`https://www.google.com/recaptcha/api2/anchor?k=${V2_KEY}`), fieldOf('textarea', 'g-recaptcha-response'));
      node.ownerDocument.body.append(badge);
    }],
  ]) {
    const ctx = await load(EMPTY_FORM, { markup: '#widget' });
    evt(ctx.win, { ...RENDERED, ...message });
    await settle();
    assert.equal(ctx.detections().length, 0, `${name}: до следов в DOM задачи нет`);
    add(ctx.seen());
    await settle();
    assert.equal(ctx.detections().length, 1, name);
    evt(ctx.win, { ...RENDERED, ...message });
    await rescan();
    ctx.runLong(TIMING.RENDER_CONFIRM_MS);
    await settle();
    assert.equal(ctx.detections().length, 1, `${name}: повтор сообщения и рескан второй задачи не заводят`);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'queued', name);
  }
});

test('токен некуда вписать: колбэк страницы успехом не считаем, форму не отправляем', async () => {
  // Поле провайдер убрал уже после подтверждения; страница по-прежнему уверяет, что колбэк есть.
  for (const [name, inject, state, error] of [
    ['мост молчит', null, 'failed', /Не нашли поле/],
    ['мост отказал', { ok: false, error: 'field_not_found' }, 'failed', /Не нашли поле/],
    ['мост ответил без ok', {}, 'failed', /Не нашли поле/],
    ['мост позвал колбэк', { ok: true }, 'injected', null],
  ]) {
    const ctx = await load(EMPTY_FORM, { config: SUBMITTING, markup: '#widget', replies: { inject } });
    let submits = 0;
    ctx.win.document.querySelector('form').addEventListener('submit', () => { submits += 1; });
    const field = fieldOf('textarea', 'h-captcha-response');
    ctx.seen().append(field);
    evt(ctx.win, RENDERED);
    await settle();
    field.remove();
    await ctx.give({ widgetUid: RENDERED.uid, taskId: 7, token: TOKEN });
    await until(() => ctx.sent.some(message => message.type === 'inject-result'));
    await settle(20);
    assert.deepEqual([ctx.seen().getAttribute('data-anticaptcha-state'), submits], [state, 0], name);
    if (error) assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), error, name);
  }
});

for (const error of ['callback_threw', 'callback_not_found', null]) {
  test(`подтверждённая инъекция без ошибки в DOM: ${error ?? 'нет колбэка'}`, async () => {
    local.log_ring = [];
    const ctx = await load(SINGLE, { config: { auto_submit: false, submit_delay_ms: 0 },
      replies: { inject: { ok: true, error } } });
    const storedAtReport = [];
    const send = active.sendMessage;
    active.sendMessage = message => {
      if (message.type === 'inject-result') storedAtReport.push(local.log_ring.length);
      return send(message);
    };
    const events = [];
    ctx.win.addEventListener('anticaptcha:status', event => events.push(event.detail));
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await until(() => ctx.solvedEvents.length);
    const { payload } = ctx.sent.find(message => message.type === 'inject-result');
    await ctx.deliver(payload, 'task-update');
    assert.equal(ctx.seen().querySelector('input').value, TOKEN);
    assert.deepEqual(statesOf(ctx), ['injected']);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-error'), null);
    assert.deepEqual([events.at(-1).state, events.at(-1).error], ['injected', null]);
    assert.deepEqual(ctx.solvedEvents, [false]);
    assert.deepEqual([payload.state, payload.error], ['injected', null]);
    assert.deepEqual(storedAtReport, [error ? 1 : 0]);
    assert.deepEqual(local.log_ring.map(item => [item.event, item.taskId]), error ? [['injected_with_error', 7]] : []);
  });
}

// Словарь data-anticaptcha-state закрыт (SPEC §10): injected_with_error — внутреннее состояние.
test('ошибка инъекции наружу: injected с причиной, если токен в поле, иначе failed', async () => {
  for (const [name, keepField, state, status, failures] of [
    ['токен в поле', true, 'injected', 'solved', []],
    ['поля нет', false, 'failed', 'failed', ['Не нашли поле ответа в контейнере виджета.']],
  ]) {
    const ctx = await load(SINGLE, { config: { auto_submit: false },
      replies: { inject: { ok: false, error: 'container_not_found' } } });
    const states = [];
    const failed = [];
    ctx.win.addEventListener('anticaptcha:status', event => states.push(event.detail.state));
    ctx.win.addEventListener('anticaptcha:failed', event => failed.push(event.detail.error));
    if (!keepField) ctx.win.document.querySelector('input').remove();
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.deepEqual([statesOf(ctx), states.at(-1), win0(ctx).getAttribute('data-anticaptcha-status')],
      [[state], state, status], name);
    assert.ok(ctx.seen().getAttribute('data-anticaptcha-error'), `${name}: причина видна`);
    assert.deepEqual(failed, failures, name);
    const { payload } = ctx.sent.find(message => message.type === 'inject-result');
    assert.equal(payload.state, 'injected_with_error', `${name}: фон получает точное состояние`);
  }
});

test('явный render: профиль собран по перехвату моста', async () => {
  const ctx = await load(EMPTY_FORM, { config: SUBMITTING, markup: '#widget' });
  ctx.seen().append(fieldOf('textarea', 'h-captcha-response'));
  evt(ctx.win, RENDERED);
  await settle(20);
  const created = ctx.detections();
  assert.equal(created.length, 1, 'следы провайдера уже в DOM');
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
  form.addEventListener('submit', () => { submits += 1; });
  const [first, second] = ctx.detections().map(message => message.payload.widgetUid);
  assert.equal(ctx.detections().length, 2, 'uid различает два контейнера одного ключа');
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(submits, 0, 'второе поле ещё пустое — форма не уходит');
  assert.equal(ctx.win.document.querySelectorAll('.cf-turnstile')[0]
    .getAttribute('data-anticaptcha-state'), 'injected');
  await ctx.give({ widgetUid: second, taskId: 8, token: `${TOKEN}B` });
  await settle(20);
  assert.equal(submits, 1, 'одна отправка на форму');
  assert.deepEqual(ctx.departures().map(({ taskId }) => taskId), [7, 8], 'фон знает, что ушли оба');
  await ctx.pass(7, 0);
  await ctx.pass(8, 1);
  assert.deepEqual(statesOf(ctx), ['solved', 'solved'], 'оба виджета отчитаны решёнными');
  const values = [...form.querySelectorAll('[name^="cf-turnstile-response"]')].map(field => field.value);
  assert.deepEqual(values, [TOKEN, `${TOKEN}B`], 'у каждого поля свой токен');
  assert.equal(form.getAttribute('data-anticaptcha-submitted'), '1');
});

test('сброшенное провайдером поле считается истечением токена', async () => {
  // id задачи — целое число сервиса (api-client: Number.isSafeInteger); повтор сверяется
  // им же, поэтому строка из content отбила бы enqueue в очереди (задача не заводилась).
  const ctx = await load(DUAL, { config: { auto_submit: false } });
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.give({ widgetUid: uid, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected');
  for (const field of ctx.win.document.querySelectorAll('[name="cf-turnstile-response"]')) field.value = '';
  ctx.runTimers();
  await settle(20);
  const again = ctx.detections();
  assert.equal(again.length, 2);
  assert.strictEqual(again[1].payload.expiredTaskId, 7);
  assert.equal(again[1].payload.widgetUid, uid);
  assert.ok(ctx.intervals.includes(TIMING.EXPIRY_POLL_MS), 'истечение ловится опросом поля');
  assert.ok(ctx.commands.some(command => command.action === 'reset'), 'SPEC §5.3: перед повтором reset() виджета');
});

// --- image_text (SPEC §9) ---
const PICTURE = '<img id="pic" src="/captcha.php?sid=1">';
const CODE = '<input type="text" name="code">';
const TEXT_FORM = `<form>${PICTURE}${CODE}<button type="submit">go</button></form>`;
const SUBMITTING = { auto_submit: true, submit_delay_ms: 0 };

async function loadText(body = TEXT_FORM, options = {}) {
  const ctx = await load(body, { markup: '#pic', config: SUBMITTING, ...options });
  const form = ctx.win.document.querySelector('form');
  const submits = [];
  form?.addEventListener('submit', event => submits.push(event.submitter));
  return {
    ...ctx, submits,
    field: ctx.win.document.querySelector('[name="code"]'),
    state: () => ctx.seen().getAttribute('data-anticaptcha-state'),
    error: () => ctx.seen().getAttribute('data-anticaptcha-error'),
    answer: async (text = 'AB12', extra = { text }) => {
      await ctx.give({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 7, type: 'image_text', ...extra });
      await settle(20);
    },
  };
}

test('image_text: источник уходит фону, текст — в поле с событиями, форма — один раз', async () => {
  const ctx = await loadText();
  const { payload } = ctx.detections()[0];
  assert.equal(payload.type, 'image_text');
  assert.deepEqual(payload.image, { kind: 'url', url: 'https://page.example/captcha.php?sid=1' });
  assert.equal(ctx.state(), 'queued');
  const events = [];
  for (const type of ['input', 'change']) ctx.win.document.addEventListener(type, () => events.push(type));
  await ctx.answer();
  assert.equal(ctx.field.value, 'AB12');
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(ctx.submits.length, 1);
  assert.deepEqual(ctx.sent.filter(m => ['inject-result', 'submitted'].includes(m.type)).map(m => [m.type, m.payload.state]),
    [['inject-result', 'injected'], ['submitted', 'injected']]);
  await ctx.pass();
  assert.equal(ctx.state(), 'solved');
  assert.equal(ctx.commands.some(command => command.action === 'inject'), false, 'мост провайдеров не участвует');
});

test('image_text: сабмит только у формы с кнопкой, без поиска и платёжных полей', async () => {
  for (const [name, body] of [
    ['нет формы', `<div>${PICTURE}${CODE}</div>`],
    ['нет кнопки', `<form>${PICTURE}${CODE}</form>`],
    ['кнопка выключена', `<form>${PICTURE}${CODE}<button type="submit" disabled>go</button></form>`],
    ['поиск в той же форме', `<form><input type="search" name="find">${PICTURE}${CODE}<button type="submit">go</button></form>`],
    ['поиск привязан атрибутом form', `<input type="search" name="find" form="f"><form id="f">${PICTURE}${CODE}<button type="submit">go</button></form>`],
    ['поисковое q рядом с code', `<form><input type="text" name="q">${PICTURE}${CODE}<button type="submit">go</button></form>`],
    ['cvv снаружи, привязан атрибутом form', `<input name="cvv" form="f"><form id="f">${PICTURE}${CODE}<button type="submit">go</button></form>`],
    ['картинка вне формы',`<div>${PICTURE}<form>${CODE}<button type="submit">go</button></form></div>`],
    ['поле отдано другой форме', `<form>${PICTURE}<input type="text" name="code" form="other"><button type="submit">go</button></form><form id="other"></form>`],
    ['платёжные поля', `<form><input name="cardnumber">${PICTURE}${CODE}<button type="submit">go</button></form>`],
  ]) {
    const ctx = await loadText(body);
    await ctx.answer();
    assert.equal(ctx.field.value, 'AB12', name);
    assert.deepEqual([ctx.submits.length, ctx.state()], [0, 'injected'], name);
  }
});

test('image_text: картинка и поле в одной форме — сабмит явной кнопкой, а не «обновить»', async () => {
  const ctx = await loadText(`<form>${PICTURE}<button>↻</button>${CODE}<button type="submit" id="alien" form="other">x</button>
    <button type="submit" id="go">go</button></form><form id="other"></form>`);
  await ctx.answer();
  assert.deepEqual(ctx.submits.map(button => button.id), ['go']);
});

test('image_text: ответ не вписывается, если поле, картинка или тип поля изменились', async () => {
  for (const [name, change, reason] of [
    ['человек ввёл сам', ctx => { ctx.field.value = 'mine'; }, /вручную/],
    ['капчу обновили', ctx => { ctx.seen().src = '/captcha.php?sid=2'; }, /обновилась/],
    ['поле стало поиском', ctx => { ctx.field.id = 'search'; }, /пропало/],
    ['поле удалили', ctx => { ctx.field.remove(); }, /пропало/],
  ]) {
    const ctx = await loadText();
    change(ctx);
    const before = ctx.field.value;
    await ctx.answer();
    assert.equal(ctx.field.value, before, name);
    assert.deepEqual([ctx.state(), ctx.submits.length], ['failed', 0], name);
    assert.match(ctx.error(), reason, name);
    assert.equal(ctx.win.document.documentElement.getAttribute('data-anticaptcha-status'), 'failed', name);
  }
});

test('image_text: правка поля после заполнения и рескан не создают вторую задачу', async () => {
  const ctx = await loadText(TEXT_FORM, { config: { auto_submit: false } });
  await ctx.answer();
  for (const value of ['AB13', '']) {
    ctx.field.value = value;
    ctx.runTimers();
    await ctx.deliver({}, 'resync');
    await settle(20);
    assert.equal(ctx.field.value, value, 'правку человека не затираем');
  }
  assert.equal(ctx.detections().length, 1);
  assert.equal(ctx.state(), 'injected');
});

test('image_text: байты не получены или фон молчит — failed, а не вечный working', async () => {
  for (const [name, reply] of [
    ['отказ фона', () => ({ ok: false, error: 'нет картинки' })],
    ['нет ответа', () => { throw new Error('Could not establish connection'); }],
    ['пустой ответ', () => undefined],
  ]) {
    const ctx = await loadText(TEXT_FORM, { detected: reply });
    assert.equal(ctx.state(), 'failed', name);
    assert.ok(ctx.error(), name);
    assert.equal(ctx.win.document.documentElement.getAttribute('data-anticaptcha-status'), 'failed', name);
  }
});

test('image_text: фон не скачал картинку — content повторяет запрос со снимком', async () => {
  // jsdom не грузит картинки и не считает вёрстку: геометрию задаём до старта content.
  const kinds = [];
  const ctx = await loadText(TEXT_FORM, { detected: ({ payload }) => {
    kinds.push(payload.image.kind);
    const image = globalThis.document.querySelector('#pic');
    Object.defineProperty(image, 'naturalWidth', { value: 200 });
    image.getBoundingClientRect = () => ({ x: 1, y: 2, width: 200, height: 70 });
    return kinds.length === 1
      ? { ok: false, error: 'нет', needsCapture: true }
      : { ok: true, task: { taskId: null, state: 'queued' } };
  } });
  assert.deepEqual(kinds, ['url', 'capture']);
  assert.deepEqual(ctx.detections()[1].payload.image.rect, { x: 1, y: 2, width: 200, height: 70 });
  assert.equal(ctx.state(), 'queued');
});

test('«Решить сейчас» берёт и текстовую капчу, но не во время загрузки картинки', async () => {
  let release;
  const ctx = await loadText(TEXT_FORM, { detected: () => new Promise(resolve => { release = resolve; }) });
  await ctx.deliver({}, 'solve-request');
  assert.equal(ctx.detections().length, 1, 'запрос уже идёт');
  release({ ok: false, error: 'Авто-решение выключено.' });
  await settle();
  await ctx.deliver({}, 'solve-request');
  await settle();
  assert.equal(ctx.detections().length, 2);
  assert.equal(ctx.detections()[1].payload.manual, true);
});

// Решение асинхронное, а сообщение получают все фреймы: ответа у solve-request нет, причина — на виджете.
test('«Решить сейчас»: content не отвечает отправителю, отказ виден на виджете', async () => {
  const ctx = await load(SINGLE, { detected: () => ({ ok: false, error: REASON.TASK_LIMIT }) });
  assert.equal(await ctx.deliver({}, 'solve-request'), undefined);
  await settle();
  assert.deepEqual(ctx.detections().map(({ payload }) => payload.manual), [undefined, true]);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-error'), REASON.TASK_LIMIT);
});

test('отказ на этапе опроса доходит до DOM: номер задачи приходит с submitted', async () => {
  const ctx = await load(FORM, { task: { taskId: null } });
  const { widgetUid } = ctx.detections()[0].payload;
  const update = (state, taskId, error) => ctx.deliver({ widgetUid, taskId, state, error }, 'task-update');
  await update('submitted', 7);
  await update('polling', 7);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-task'), '7');
  await update('failed', 6, 'чужая задача');
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'polling');
  await update('failed', 7, 'Сервис не смог решить задачу.');
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed');
  assert.equal(win0(ctx).getAttribute('data-anticaptcha-status'), 'failed');
});

const PAIR = `<form><div class="cf-turnstile" data-sitekey="${KEY}"><input name="cf-turnstile-response-a"></div>
  <div class="cf-turnstile" data-sitekey="${KEY.slice(0, 8)}BBBB"><input name="cf-turnstile-response-b"></div>
  <button type="submit">go</button></form>`;
const uids = ctx => ctx.detections().map(message => message.payload.widgetUid);
const statesOf = ctx => [...ctx.win.document.querySelectorAll('.cf-turnstile')]
  .map(node => node.getAttribute('data-anticaptcha-state'));

test('виджет убрали до ответа: токен не уходит в поле другой формы', async () => {
  const ctx = await load(SINGLE + SINGLE, { config: SUBMITTING });
  const [first] = uids(ctx);
  ctx.win.document.querySelector('form').remove();
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(ctx.win.document.querySelector('input').value, '', 'поле второй формы не тронуто');
  assert.equal(ctx.commands.some(({ action }) => action === 'inject'), false, 'мост нашёл бы по пути чужой контейнер');
  const { payload } = ctx.sent.find(message => message.type === 'inject-result');
  assert.deepEqual([payload.taskId, payload.state, payload.error], [7, 'failed', 'container_not_found']);
});

test('поле вне контейнера помним и после того, как страница убрала виджет', async () => {
  const ctx = await load(`<form><div class="cf-turnstile" data-sitekey="${KEY}"></div>${FIELD}</form>`,
    { config: { auto_submit: false }, replies: { inject: null } });
  const field = ctx.win.document.querySelector('input');
  field.addEventListener('change', () => ctx.seen()?.remove());
  const [widgetUid] = uids(ctx);
  // Заглушка chrome одна на файл: отложенный отчёт прежнего теста приходит сюда же.
  const report = () => ctx.sent.find(({ type, payload }) => type === 'inject-result' && payload.widgetUid === widgetUid);
  await ctx.give({ widgetUid, taskId: 7, token: TOKEN });
  await until(report);
  assert.equal(field.value, TOKEN);
  assert.equal(report().payload.state, 'injected');
});

test('виджет уже отчитался solved: повтор соседа не превращает его в отказ', async () => {
  const ctx = await load(PAIR, { config: { auto_submit: false, submit_delay_ms: 0 } });
  const failures = [];
  ctx.win.addEventListener('anticaptcha:failed', ({ detail }) => failures.push(detail.taskId));
  const [a, b] = uids(ctx);
  await ctx.give({ widgetUid: a, taskId: 7, token: TOKEN });
  await ctx.give({ widgetUid: b, taskId: 8, token: TOKEN });
  await until(() => ctx.solvedEvents.length === 2);
  const [first, second] = ctx.win.document.querySelectorAll('input');
  first.disabled = true;
  second.value = ''; // токен соседа истёк
  ctx.runTimers();
  await settle(20);
  await ctx.give({ widgetUid: b, taskId: 9, token: TOKEN });
  await until(() => ctx.solvedEvents.length === 3);
  assert.deepEqual([ctx.solvedEvents.length, failures, statesOf(ctx)], [3, [], ['injected', 'injected']]);
});

// Без виджета единственное поле документа может быть чужим: искать его заново нельзя.
test('виджет убрали вместе с запомненным полем: чужое поле не пишем и своим не считаем', () => {
  const form = `<form><div class="cf-turnstile" data-sitekey="${KEY}"></div>${FIELD}</form>`;
  const { document } = new JSDOM(form).window;
  const entry = createEntry(detectWidgets(document)[0]);
  entry.token = TOKEN;
  writeToken(entry);
  assert.equal(document.querySelector('input').value, TOKEN, 'поле вне контейнера найдено и запомнено');
  document.body.innerHTML = form;
  const foreign = document.querySelector('input');
  writeToken(entry);
  assert.equal(foreign.value, '', 'токен не ушёл в чужое поле');
  foreign.value = TOKEN;
  assert.equal(holdsToken(entry), false, 'чужое поле — не доказательство инъекции');
});

test('форму перерисовали прямо перед ответом: токен получает новый узел', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: false } });
  ctx.win.document.querySelector('form').outerHTML = SINGLE;
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN }); // debounce сканера ещё не вышел
  await settle(20);
  assert.deepEqual([ctx.win.document.querySelector('input').value, ...statesOf(ctx)], [TOKEN, 'injected']);
});

test('поле ответа принадлежит другой форме: форму виджета не отправляем', async () => {
  const body = owner => `<form id="a"><div class="cf-turnstile" data-sitekey="${KEY}">
    <input name="cf-turnstile-response" ${owner}></div><button type="submit">go</button></form><form id="other"></form>`;
  for (const [owner, expected] of [['form="other"', 0], ['form="a"', 1]]) {
    const attempts = [];
    const ctx = await load(body(owner), { config: SUBMITTING, prepare: countAttempts(attempts) });
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.deepEqual([attempts.length, ...statesOf(ctx)], [expected, 'injected'], owner);
  }
});

test('поле, заполненное страницей, перепроверяем перед отправкой', async () => {
  const body = PAIR.replace('response-a"', 'response-a" value="page-token"');
  for (const [value, expected] of [['page-token', 1], ['', 0]]) {
    const attempts = [];
    const ctx = await load(body, { config: SUBMITTING, prepare: countAttempts(attempts) });
    assert.equal(uids(ctx).length, 1, 'первый виджет решила страница');
    ctx.win.document.querySelector('input').value = value; // мутаций DOM при этом нет
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.equal(attempts.length, expected, value || 'пусто');
  }
});

test('второй виджет не решён: при уходе страницы первый отчитывается submitted: false', async () => {
  const ctx = await load(PAIR, { config: SUBMITTING });
  const [first, second] = uids(ctx);
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await ctx.deliver({ widgetUid: second, taskId: 8, state: 'submitted' }, 'task-update');
  await ctx.deliver({ widgetUid: second, taskId: 8, state: 'failed' }, 'task-update');
  await settle(20);
  assert.deepEqual(ctx.solvedEvents, []);
  ctx.win.dispatchEvent(new ctx.win.Event('pagehide'));
  assert.deepEqual(ctx.solvedEvents, [false]);
});

test('чужой, запоздалый и не того типа результат не применяется, фон получает отказ', async () => {
  const ctx = await load(SINGLE, { config: SUBMITTING });
  const [widgetUid] = uids(ctx);
  const field = ctx.win.document.querySelector('input');
  // Документ B: своей задачи с номером ещё нет, а uid у него тот же, что был у A.
  assert.deepEqual(await ctx.deliver({ widgetUid, taskId: 6, token: 'A' }), { ok: false }, 'задача прежней страницы');
  await ctx.deliver({ widgetUid, taskId: 7, state: 'submitted' }, 'task-update');
  for (const [name, payload] of [
    ['чужой id', { taskId: 6, token: 'A' }], ['id строкой', { taskId: '7', token: 'A' }],
    ['без id', { token: 'A' }], ['текст в токен-виджет', { taskId: 7, type: 'image_text', text: 'AB12' }],
    ['тип другой, а token заполнен', { taskId: 7, type: 'image_text', token: 'A' }],
    ['чужое поколение', { taskId: 7, token: 'A', generation: 'другой документ' }],
    ['без поколения', { taskId: 7, token: 'A', generation: undefined }],
  ]) {
    assert.deepEqual(await ctx.deliver({ widgetUid, ...payload }), { ok: false }, name);
    await settle();
    assert.equal(field.value, '', name);
  }
  assert.deepEqual(await ctx.deliver({ widgetUid, taskId: 7, token: TOKEN }), { ok: true });
  await settle(20);
  assert.equal(field.value, TOKEN);

  const image = await loadText();
  const picture = image.detections()[0].payload.widgetUid;
  await image.deliver({ widgetUid: picture, taskId: 7, state: 'submitted' }, 'task-update');
  for (const [name, payload] of [
    ['токен вместо текста', { type: 'image_text', token: TOKEN }],
    ['тип другой, а text заполнен', { type: 'turnstile', text: 'AB12' }],
  ]) {
    assert.deepEqual(await image.deliver({ widgetUid: picture, taskId: 7, ...payload }), { ok: false }, name);
    await settle(20);
    assert.deepEqual([image.field.value, image.submits.length], ['', 0], name);
  }
});

test('поздние сообщения прежнего документа с тем же uid не применяются', async () => {
  const ctx = await load(SINGLE, { config: SUBMITTING });
  const [widgetUid] = uids(ctx);
  assert.match(ctx.generation(), /^[\da-f-]{32,}$/);
  // Без сверки поколения новый документ присвоил бы номер 6 и принял бы за ним чужой токен.
  await ctx.deliver({ widgetUid, taskId: 6, state: 'submitted', generation: 'прежний' }, 'task-update');
  assert.equal(ctx.seen().hasAttribute('data-anticaptcha-task'), false);
  await ctx.deliver({ widgetUid, taskId: 6, state: 'failed', error: 'чужая', generation: 'прежний' }, 'task-update');
  assert.deepEqual(statesOf(ctx), ['queued']);
  assert.deepEqual(await ctx.deliver({ widgetUid, taskId: 6, token: 'A' }), { ok: false });
  assert.notEqual((await load(SINGLE)).generation(), ctx.generation(), 'у каждого документа своё');
});

const emptyFields = ctx => ctx.win.document.querySelectorAll('[name="cf-turnstile-response"]').forEach(field => { field.value = ''; });

// SPEC §5.3: виджет без reset второго токена не примет, повтор был бы оплачен впустую.
test('повтор после истечения ждёт ответа на reset', async () => {
  for (const [name, reset, detections, state] of [
    ['сброшен', { ok: true }, 2, 'queued'],
    ['сбросить не удалось', { ok: false, error: 'reset_unavailable' }, 1, 'failed'],
    ['два неявных виджета, id неизвестен', { ok: false, error: 'widget_id_unknown' }, 2, 'queued'],
    ['моста нет', null, 2, 'queued'],
  ]) {
    const ctx = await load(SINGLE, { config: { auto_submit: false }, replies: { reset } });
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    emptyFields(ctx);
    ctx.runTimers();
    if (!reset) {
      await settle(20);
      assert.equal(ctx.detections().length, 1, 'пока ждём ответ, задачи нет');
      await until(() => ctx.detections().length === 2);
    }
    await settle(20);
    assert.deepEqual([ctx.detections().length, ...statesOf(ctx)], [detections, state], name);
    if (state !== 'failed') continue;
    assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), /не удалось сбросить/);
    const { payload } = ctx.sent.filter(message => message.type === 'inject-result').at(-1);
    assert.deepEqual([payload.state, payload.taskId], ['failed', 7], 'фон узнаёт об отказе по номеру прежней задачи');
  }
});

test('ответ на reset другой операции повтор не разрешает', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: false }, replies: { reset: null } });
  const [uid] = uids(ctx);
  await ctx.give({ widgetUid: uid, taskId: 7, token: TOKEN });
  await settle(20);
  emptyFields(ctx);
  ctx.runTimers();
  await settle();
  const { op } = ctx.commands.find(command => command.action === 'reset');
  for (const late of [{ op: op - 1 }, { op, action: 'inject' }, { op, uid: 'other' }]) {
    evt(ctx.win, { event: 'result', action: 'reset', uid, ok: true, ...late });
    await settle();
    assert.equal(ctx.detections().length, 1, JSON.stringify(late));
  }
  evt(ctx.win, { event: 'result', action: 'reset', uid, op, ok: true });
  await settle();
  assert.equal(ctx.detections().length, 2);
});

test('текст ошибки страницы не выходит за мост: только коды из списка', async () => {
  const leak = `callback failed: ${TOKEN}`;
  for (const [error, shown] of [[leak, 'bridge_error'], ['callback_threw', 'callback_threw'], [{ toString: () => leak }, 'bridge_error']]) {
    const ctx = await load(SINGLE, { config: { auto_submit: false }, ack: false });
    const [uid] = uids(ctx);
    const said = [];
    ctx.win.addEventListener('anticaptcha:status', event => said.push(event.detail));
    await ctx.give({ widgetUid: uid, taskId: 7, token: TOKEN });
    const { op } = ctx.commands.find(command => command.action === 'inject');
    evt(ctx.win, { event: 'result', action: 'inject', uid, op, ok: false, error });
    await settle(20);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-error'), shown);
    assert.equal(ctx.sent.find(message => message.type === 'inject-result').payload.error, shown);
    assert.equal(JSON.stringify([ctx.sent, said, ctx.seen().getAttribute('data-anticaptcha-error')]).includes(TOKEN), false);
  }
});

test('форму отправляем не раньше кадра и не поверх открытого диалога страницы', async () => {
  for (const [name, probe, expected] of [
    ['диалога нет', { ok: true, probe: { hasOpenDialog: false } }, 1],
    ['диалог открыт', { ok: true, probe: { hasOpenDialog: true } }, 0],
    ['моста нет', null, 1],
  ]) {
    const ctx = await load(SINGLE, { config: SUBMITTING, replies: { probe } });
    const submits = [];
    ctx.win.document.querySelector('form').addEventListener('submit', () => submits.push(ctx.frames.length));
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await until(() => submits.length > 0 || ctx.solvedEvents.length > 0);
    assert.deepEqual(submits, expected ? [1] : [], `${name}: к отправке кадр уже был`);
    assert.equal(ctx.win.document.querySelector('input').value, TOKEN, 'поле заполнено в любом случае');
    assert.deepEqual(statesOf(ctx), ['injected'], name);
  }
});

test('фоновая вкладка без кадров отправку не держит', async () => {
  const ctx = await load(SINGLE, { config: SUBMITTING, prepare: win => { win.requestAnimationFrame = () => 0; } });
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  await until(() => ctx.departures().length > 0);
  assert.equal(ctx.departures().length, 1);
});

// Счётчик на обоих методах и на всех формах: подписка на submit одной формы пропустила бы и
// form.submit(), и отправку перерисованной формы.
const countAttempts = attempts => win => {
  const { prototype } = win.HTMLFormElement;
  for (const method of ['submit', 'requestSubmit']) {
    const original = prototype[method];
    prototype[method] = function send(...args) {
      attempts.push([method, this]);
      return original.apply(this, args);
    };
  }
};

test('одну форму отправляем один раз, что бы страница с ней ни делала', async () => {
  const attempts = [];
  const cancel = win => {
    countAttempts(attempts)(win);
    win.addEventListener('submit', event => event.preventDefault());
  };
  // AJAX: страница отменила отправку, послала запрос сама и сбросила токен.
  const ajax = await load(SINGLE, { config: SUBMITTING, prepare: cancel });
  const [widgetUid] = uids(ajax);
  await ajax.give({ widgetUid, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(attempts.length, 1);
  // Атрибут страница вправе снять вместе со своей разметкой: помнит сам узел.
  ajax.win.document.querySelector('form').removeAttribute('data-anticaptcha-submitted');
  emptyFields(ajax);
  ajax.runTimers();
  await settle(20);
  assert.equal(ajax.detections().length, 2, 'истёкший токен решаем заново');
  await ajax.give({ widgetUid, taskId: 8, token: `${TOKEN}2` });
  await settle(20);
  assert.equal(ajax.win.document.querySelector('input').value, `${TOKEN}2`);
  assert.equal(attempts.length, 1, 'второй отправки того же узла нет');

  // Возврат из bfcache: документ тот же, форма — тоже.
  ajax.win.dispatchEvent(Object.assign(new ajax.win.Event('pageshow'), { persisted: true }));
  emptyFields(ajax);
  ajax.runTimers();
  await settle(20);
  await ajax.give({ widgetUid, taskId: 9, token: `${TOKEN}3` });
  await settle(20);
  assert.equal(ajax.win.document.querySelector('input').value, `${TOKEN}3`);
  assert.equal(attempts.length, 1, 'bfcache блокировку не снимает');
});

test('SPA перерисовала форму с тем же виджетом: ни второй задачи, ни второй отправки', async () => {
  for (const [name, markup] of [['на том же месте', SINGLE], ['со сдвигом', `<p>Неверный код</p>${SINGLE}`]]) {
    const attempts = [];
    const ctx = await load(SINGLE, { config: SUBMITTING, prepare: win => {
      countAttempts(attempts)(win);
      win.addEventListener('submit', event => event.preventDefault());
    } });
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.equal(attempts.length, 1);
    ctx.win.document.querySelector('form').outerHTML = markup;
    await rescan();
    ctx.runTimers();
    await settle(20);
    assert.deepEqual([ctx.detections().length, attempts.length, ...statesOf(ctx)], [1, 1, 'failed'], name);
    assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), /повторно не решаем/, name);
    await ctx.deliver({}, 'solve-request');
    await settle();
    assert.equal(ctx.detections().length, 2, 'кнопка в popup работает всегда');
  }
});

test('за submit_delay_ms страница отправила форму и перенесла виджет в новую: сами не отправляем', async () => {
  const attempts = [];
  const ctx = await load(SINGLE, { config: { auto_submit: true, submit_delay_ms: 300 }, prepare: countAttempts(attempts) });
  const { document: doc, Event } = ctx.win;
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  const form = doc.querySelector('form');
  form.addEventListener('submit', event => event.preventDefault()); // данные ушли через fetch
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const repainted = form.cloneNode(false);
  repainted.append(...form.childNodes);
  form.replaceWith(repainted);
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.deepEqual([attempts.length, doc.querySelector('input').value, ...statesOf(ctx)], [0, TOKEN, 'injected']);
});

test('агрегат страницы: активных задач нет, есть отказ — failed', async () => {
  for (const refusal of ['failed', 'unknown']) {
    const ctx = await load(PAIR, { config: { auto_submit: false } });
    const [first, second] = uids(ctx);
    await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
    await settle(20);
    assert.equal(win0(ctx).getAttribute('data-anticaptcha-status'), 'working', 'второй ещё решается');
    await ctx.deliver({ widgetUid: second, taskId: 8, state: 'submitted' }, 'task-update');
    await ctx.deliver({ widgetUid: second, taskId: 8, state: refusal }, 'task-update');
    assert.deepEqual(statesOf(ctx), ['injected', 'failed']);
    assert.equal(win0(ctx).getAttribute('data-anticaptcha-status'), 'failed', refusal);
  }
});

test('два виджета решены одновременно — одна отправка', async () => {
  // Окно гонки — обе попытки ждут политику от проснувшегося фона, а кэша ещё нет.
  let ready = false;
  const asked = [];
  const ctx = await load(PAIR, { config: () => (ready ? new Promise(resolve => asked.push(resolve)) : { ok: false }) });
  let submits = 0;
  // Отменённая отправка оставляет оба виджета в injected: вторую попытку держит только флаг.
  ctx.win.document.querySelector('form').addEventListener('submit', event => { submits += 1; event.preventDefault(); });
  const [first, second] = uids(ctx);
  await Promise.all([ctx.give({ widgetUid: first, taskId: 7, token: TOKEN }),
    ctx.give({ widgetUid: second, taskId: 8, token: TOKEN })]);
  await until(() => statesOf(ctx).every(state => state === 'injected'));
  ready = true;
  await until(() => asked.length === 2);
  assert.equal(asked.length, 2, 'обе попытки ждут политику');
  asked.forEach(resolve => resolve({ ok: true, ...SUBMITTING }));
  await settle();
  assert.equal(submits, 1);
});

test('page_passed только по слову фона, без ухода формы — injected и submitted: false', async () => {
  const token = `<div class="cf-turnstile" data-sitekey="${KEY}">${FIELD}</div>`;
  const button = '<button type="submit">go</button>';
  const prevent = form => form.addEventListener('submit', event => event.preventDefault());
  // Последний столбец — чем скрипт отличает «расширение нажало, страница перехватила» от «ждём клика».
  for (const [name, body, prepare, left, attempted = '1', config = SUBMITTING] of [
    ['ушла', `<form>${token}${button}</form>`, () => {}, true],
    ['HTML5-валидация', `<form>${token}<input name="email" required>${button}</form>`, () => {}, false],
    ['обработчик отменил', `<form>${token}${button}</form>`, prevent, false],
    ['ждём клика', `<form>${token}${button}</form>`, () => {}, false, null, { ...SUBMITTING, auto_submit: false }],
    ['отменил и отправил сам', `<form>${token}${button}</form>`, form => form.addEventListener('submit', event => {
      event.preventDefault();
      form.dispatchEvent(new globalThis.window.Event('anticaptcha-form-submit', { bubbles: true }));
    }), true],
  ]) {
    const ctx = await load(body, { config });
    prepare(ctx.win.document.querySelector('form'));
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.deepEqual([statesOf(ctx), ctx.solvedEvents], [['injected'], left ? [] : [false]], name);
    assert.equal(ctx.win.document.querySelector('form').getAttribute('data-anticaptcha-submitted'), attempted, name);
    assert.deepEqual(ctx.departures().map(({ taskId, generation }) => [taskId, generation]),
      left ? [[7, ctx.generation()]] : [], name);
    if (!left) continue;
    await ctx.pass();
    assert.deepEqual([statesOf(ctx), ctx.solvedEvents], [['solved'], [true]], name);
  }
});

// Уход со страницы и тишина навигации не доказывают: пользователь мог закрыть вкладку, а сервер — ответить 204.
test('форма ушла, навигацию никто не подтвердил: injected и submitted: false', async () => {
  for (const [name, finish] of [
    ['окно ожидания вышло', ctx => ctx.runLong(TIMING.NAV_WAIT_MS)],
    ['pagehide', ctx => ctx.win.dispatchEvent(new ctx.win.Event('pagehide'))],
    ['форму отсоединили', async ctx => {
      ctx.win.document.querySelector('form').remove();
      await rescan();
      ctx.runLong(TIMING.NAV_WAIT_MS);
    }],
  ]) {
    const ctx = await load(SINGLE, { config: SUBMITTING });
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    const node = ctx.seen();
    assert.deepEqual(ctx.solvedEvents, [], name);
    await finish(ctx);
    assert.deepEqual([node.getAttribute('data-anticaptcha-state'), ctx.solvedEvents], ['injected', [false]], name);
  }
});

test('форму отправила страница: второй раз не шлём, фону говорим только об ушедшей', async () => {
  const submitEvent = ctx => new ctx.win.Event('submit', { bubbles: true, cancelable: true });
  for (const [name, leave, departures] of [
    ['form.submit() из колбэка', (ctx, form) => form.dispatchEvent(new ctx.win.Event('anticaptcha-form-submit', { bubbles: true })), 1],
    ['submit', (ctx, form) => form.dispatchEvent(submitEvent(ctx)), 1],
    ['отменённый submit', (ctx, form) => {
      form.addEventListener('submit', event => event.preventDefault());
      form.dispatchEvent(submitEvent(ctx));
    }, 0],
  ]) {
    const ctx = await load(SINGLE, { config: SUBMITTING });
    const form = ctx.win.document.querySelector('form');
    let ours = 0;
    form.requestSubmit = () => { ours += 1; };
    ctx.win.document.querySelector('input').addEventListener('change', () => leave(ctx, form));
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.deepEqual([ours, ctx.departures().length, ...statesOf(ctx)], [0, departures, 'injected'], name);
    // Страница отправила сама: на форме нашей отметки нет, как и при ожидании клика (SPEC §7.5).
    assert.equal(form.hasAttribute('data-anticaptcha-submitted'), false, name);
  }
});

test('requestSubmit бросил: form.submit() события не даёт, уход подтверждает фон', async () => {
  const ctx = await load(SINGLE, { config: SUBMITTING });
  const form = ctx.win.document.querySelector('form');
  let direct = 0;
  form.requestSubmit = () => { throw new TypeError(); };
  form.submit = () => { direct += 1; };
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  await settle(20);
  assert.deepEqual([direct, ctx.departures().length, ...statesOf(ctx)], [1, 1, 'injected']);
  await ctx.pass();
  assert.deepEqual(statesOf(ctx), ['solved']);
});

test('image_text: вставка узла перед картинкой второй задачи не заводит', async () => {
  const ctx = await loadText();
  const { widgetUid } = ctx.detections()[0].payload;
  ctx.seen().before(ctx.win.document.createElement('p'));
  await rescan();
  assert.equal(ctx.detections().length, 1);
  // Картинку перерисовали, а поле прежнее: опознаём по полю.
  ctx.win.document.querySelector('form').prepend(ctx.win.document.createElement('p'));
  ctx.seen().replaceWith(ctx.seen().cloneNode());
  await rescan();
  assert.deepEqual([ctx.detections().length, ctx.state()], [1, 'queued'], 'маркеры на новом узле');
  await ctx.give({ widgetUid, taskId: 7, text: 'AB12' });
  await settle(20);
  assert.deepEqual([ctx.field.value, ctx.submits.length, ctx.state()], ['AB12', 1, 'injected'], 'фон знает прежний uid');
});

test('два виджета сдвинулись на место друг друга: у каждого своя задача и свой токен', async () => {
  const box = n => `<div class="cf-turnstile" data-sitekey="${KEY}"><input name="cf-turnstile-response-${n}"></div>`;
  const ctx = await load(`<form>${box('a')}${box('b')}</form>`);
  const [first, second] = uids(ctx);
  ctx.win.document.querySelector('form').prepend(ctx.win.document.createElement('p'), ctx.win.document.createElement('p'));
  ctx.win.document.querySelector('form').insertAdjacentHTML('afterbegin', box('new'));
  await rescan();
  const added = uids(ctx).slice(2);
  assert.equal(added.length, 1, 'новая задача только у нового виджета');
  assert.ok(![first, second].includes(added[0]), 'адрес занят прежней задачей');
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await ctx.give({ widgetUid: second, taskId: 8, token: `${TOKEN}B` });
  await settle(20);
  assert.deepEqual([...ctx.win.document.querySelectorAll('input')].map(field => field.value), ['', TOKEN, `${TOKEN}B`]);
});

test('image_text: одноимённое поле, которое заполнил человек, не перезаписываем', async () => {
  const twin = '<input type="text" name="code" value="promo">';
  const ctx = await loadText(`<form>${twin}${PICTURE}${CODE}<button type="submit">go</button></form>`);
  const [filled, empty] = ctx.win.document.querySelectorAll('[name="code"]');
  await ctx.answer();
  assert.deepEqual([filled.value, empty.value], ['promo', 'AB12']);

  // После замены разметки отвечает поле нового узла, а не первое с тем же именем.
  const redrawn = await loadText(`<form>${twin}${PICTURE}${CODE}<button type="submit">go</button></form>`);
  const form = redrawn.win.document.querySelector('form');
  form.replaceWith(form.cloneNode(true));
  await rescan();
  await redrawn.answer();
  assert.deepEqual([...redrawn.win.document.querySelectorAll('[name="code"]')].map(field => field.value), ['promo', 'AB12']);
});

test('image_text: перед отправкой ответ всё ещё актуален', async () => {
  const attempts = [];
  for (const [name, change, sent] of [
    ['поле перенесли в другую форму', ctx => {
      ctx.win.document.body.insertAdjacentHTML('beforeend', '<form id="other"><button type="submit">go</button></form>');
      ctx.win.document.querySelector('#other').append(ctx.field);
    }, 0],
    ['картинку удалили', ctx => { ctx.seen().remove(); }, 0],
    ['ничего не менялось', () => {}, 1],
    ['картинку обновили', ctx => { ctx.seen().src = '/captcha.php?sid=2'; }, 0],
    ['поле поправили', ctx => { ctx.field.value = 'mine'; }, 0],
    ['поле заменили', ctx => { ctx.field.replaceWith(ctx.field.cloneNode()); }, 0],
  ]) {
    attempts.length = 0;
    const ctx = await loadText(TEXT_FORM, { config: { auto_submit: true, submit_delay_ms: 400 }, prepare: countAttempts(attempts) });
    await ctx.answer();
    assert.equal(attempts.length, 0, 'идёт submit_delay_ms');
    change(ctx);
    await new Promise(resolve => setTimeout(resolve, 430));
    await settle();
    assert.equal(attempts.length, sent, name);
  }
});

test('image_text: AJAX-форма перерисовала капчу по новому пути — по кругу не решаем', async () => {
  const ctx = await loadText();
  const form = ctx.win.document.querySelector('form');
  form.addEventListener('submit', event => event.preventDefault());
  await ctx.answer();
  assert.deepEqual([ctx.submits.length, ctx.state()], [1, 'injected']);
  form.outerHTML = `<p>Неверный код</p>${TEXT_FORM}`;
  await new Promise(resolve => setTimeout(resolve, TIMING.SCAN_DEBOUNCE_MS + 50));
  assert.equal(ctx.detections().length, 1);
  assert.match(ctx.error(), /повторно не решаем/);
  // Вторая такая же форма ниже — другая капча, хотя имя поля и путь тегов те же.
  ctx.win.document.body.insertAdjacentHTML('beforeend', TEXT_FORM);
  await new Promise(resolve => setTimeout(resolve, TIMING.SCAN_DEBOUNCE_MS + 50));
  assert.equal(ctx.detections().length, 2);
});

test('запоздалый ответ на reset или прежний inject не закрывает ожидание нового', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: false }, ack: false });
  const [uid] = uids(ctx);
  await ctx.give({ widgetUid: uid, taskId: 7, token: TOKEN });
  await settle();
  const { op } = ctx.commands.find(command => command.action === 'inject');
  const reply = fields => evt(ctx.win, { event: 'result', uid, op, action: 'inject', ok: false, error: 'late', ...fields });
  for (const late of [{ action: 'reset' }, { op: undefined }, { op: op + 1 }, { uid: 'other' }]) {
    reply(late);
    await settle();
    assert.deepEqual(statesOf(ctx), ['polling'], JSON.stringify(late));
  }
  reply({ ok: true, error: null });
  await settle();
  assert.deepEqual(statesOf(ctx), ['injected']);
});

test('возврат из bfcache: незавершённую задачу запрашиваем заново', async () => {
  for (const [persisted, expected] of [[false, 1], [true, 2]]) {
    const ctx = await load(SINGLE);
    await ctx.deliver({ widgetUid: uids(ctx)[0], taskId: 7, state: 'polling' }, 'task-update');
    ctx.win.dispatchEvent(Object.assign(new ctx.win.Event('pageshow'), { persisted }));
    await settle();
    assert.equal(ctx.detections().length, expected);
  }
});

const rescan = () => new Promise(resolve => setTimeout(resolve, TIMING.SCAN_DEBOUNCE_MS + 50));

// jsdom не рисует: растр канвы задаёт тест, tainted — чтение запрещено.
async function loadCanvas(options = {}) {
  const surface = { raster: 'AAAA', tainted: false };
  const guard = value => {
    if (surface.tainted) throw new DOMException('tainted', 'SecurityError');
    return value;
  };
  const ctx = await loadText(TEXT_FORM.replace(PICTURE, '<canvas id="pic" class="captcha"></canvas>'), {
    ...options,
    prepare: win => {
      options.prepare?.(surface);
      Object.assign(win.HTMLCanvasElement.prototype, {
        toDataURL: () => guard(`data:image/png;base64,${surface.raster}`),
        getContext: () => ({ drawImage() {}, getImageData: () => guard({ data: new Uint8ClampedArray(8).fill(255, 4) }) }),
        getBoundingClientRect: () => ({ x: 1, y: 2, width: 200, height: 70 }),
      });
    },
  });
  return { ...ctx, surface };
}

test('canvas: ответ относится только к тому растру, который ушёл в сервис', async () => {
  const same = await loadCanvas();
  assert.deepEqual(same.detections()[0].payload.image, { kind: 'data', dataUrl: 'data:image/png;base64,AAAA' });
  await same.answer();
  assert.deepEqual([same.field.value, same.submits.length, same.state()], ['AB12', 1, 'injected']);

  const repainted = await loadCanvas();
  repainted.surface.raster = 'BBBB';
  await repainted.answer();
  assert.deepEqual([repainted.field.value, repainted.submits.length, repainted.state()], ['', 0, 'failed']);
  assert.match(repainted.error(), /обновилась/);
});

test('картинка обновилась за submit_delay_ms: форма не уходит, причина видна', async () => {
  const config = { auto_submit: true, submit_delay_ms: 300 };
  for (const [name, open, change] of [
    ['canvas', loadCanvas, ctx => { ctx.surface.raster = 'BBBB'; }],
    ['img', options => loadText(TEXT_FORM, options), ctx => { ctx.seen().src = '/captcha.php?sid=2'; }],
  ]) {
    const ctx = await open({ config });
    await ctx.answer();
    assert.deepEqual([ctx.field.value, ctx.state()], ['AB12', 'injected'], name);
    change(ctx);
    await new Promise(resolve => setTimeout(resolve, 330));
    assert.deepEqual([ctx.submits.length, ctx.state()], [0, 'failed'], name);
    assert.match(ctx.error(), /обновилась/, name);
  }
});

test('tainted canvas: идёт снимком, поле заполняем, форму не отправляем', async () => {
  const ctx = await loadCanvas({ prepare: surface => { surface.tainted = true; } });
  assert.equal(ctx.detections()[0].payload.image.kind, 'capture');
  await ctx.answer();
  assert.deepEqual([ctx.field.value, ctx.submits.length, ctx.state()], ['AB12', 0, 'injected']);
});

test('SPA заменила элемент картинки, адрес прежний: ответ попадает в поле новой разметки', async () => {
  const ctx = await loadText();
  const { widgetUid } = ctx.detections()[0].payload;
  await ctx.deliver({ widgetUid, taskId: 7, state: 'submitted' }, 'task-update');
  ctx.win.document.querySelector('form').outerHTML = TEXT_FORM;
  await rescan();
  assert.equal(ctx.state(), 'submitted', 'маркеры перенесены на новый элемент');
  await ctx.answer();
  assert.equal(ctx.win.document.querySelector('[name="code"]').value, 'AB12');
  assert.deepEqual([ctx.state(), ctx.departures().length], ['injected', 1]);
  assert.equal(ctx.detections().length, 1);
});

test('SPA сменила картинку у задачи в работе: отказ сразу, не дожидаясь ответа', async () => {
  const swap = ctx => {
    ctx.win.document.querySelector('form').outerHTML = TEXT_FORM.replace('sid=1', 'sid=2');
  };
  const ctx = await loadText();
  const { widgetUid, generation } = ctx.detections()[0].payload;
  const task = () => ctx.win.document.querySelector('[data-anticaptcha-widget]').getAttribute('data-anticaptcha-task');
  for (const state of ['submitted', 'polling']) {
    await ctx.deliver({ widgetUid, taskId: 7, state }, 'task-update');
    assert.deepEqual([ctx.state(), task()], [state, '7']);
  }
  swap(ctx);
  await rescan();
  const error = ctx.error();
  assert.equal(ctx.state(), 'failed');
  assert.match(error, /обновилась/);
  assert.deepEqual(ctx.sent.filter(m => m.type === 'inject-result').map(m => m.payload),
    [{ widgetUid, generation, taskId: 7, state: 'failed', error }], 'очередь прекращает опрос именно этой задачи');
  assert.equal(ctx.detections().length, 1, 'новую картинку сами не решаем');

  // Байты ещё качались: задача заведена уже на прежнюю картинку.
  let release;
  const slow = await loadText(TEXT_FORM, { detected: () => new Promise(resolve => { release = resolve; }) });
  swap(slow);
  await rescan();
  assert.equal(slow.state(), 'detected');
  release({ ok: true, task: { taskId: null, state: 'queued' } });
  await settle();
  assert.equal(slow.state(), 'failed');
});

test('перерисовка виджета после инъекции не выдаёт наш токен за решение страницы', async () => {
  const ctx = await load(PAIR, { config: SUBMITTING });
  let submits = 0;
  ctx.win.document.querySelector('form').addEventListener('submit', () => { submits += 1; });
  const [first, second] = uids(ctx);
  const fieldA = ctx.win.document.querySelector('input');
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await settle();
  ctx.win.document.body.append(ctx.win.document.createElement('p'));
  await rescan();
  fieldA.value = ''; // токен истёк
  ctx.runTimers();
  await settle();
  await ctx.give({ widgetUid: second, taskId: 8, token: `${TOKEN}B` });
  await settle(20);
  assert.equal(submits, 0, 'первый виджет снова решается, форма с пустым полем не уходит');
});

test('фон сверяет место картинки: ответ только для той же картинки', async () => {
  const ctx = await loadText(TEXT_FORM, { prepare: win => {
    Object.defineProperty(win.HTMLImageElement.prototype, 'naturalWidth', { value: 200 });
    win.HTMLImageElement.prototype.getBoundingClientRect = () => ({ x: 1, y: 2, width: 200, height: 70 });
  } });
  const { widgetUid } = ctx.detections()[0].payload;
  const place = { ok: true, rect: { x: 1, y: 2, width: 200, height: 70 }, dpr: 1, covered: false };
  assert.deepEqual(await ctx.deliver({ widgetUid }, 'measure-image'), place);
  assert.deepEqual(await ctx.deliver({ widgetUid: 'image_text:other:0' }, 'measure-image'), { ok: false });
  ctx.seen().src = '/captcha.php?sid=2';
  assert.deepEqual(await ctx.deliver({ widgetUid }, 'measure-image'), { ok: false });
});
