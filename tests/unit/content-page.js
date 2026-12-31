// Стенд тестов content.js: страница в jsdom, заглушка фона и моста, общая разметка.
// Каждый файл content*.test.js идёт своим процессом и получает свою копию.
import test from 'node:test';
import { JSDOM, VirtualConsole } from 'jsdom';
import { TIMING } from '../../src/shared/constants.js';
import { relayEvents } from '../../src/page/event-relay.js';

export const KEY = '1x00000000000000000000AA';
export const TOKEN = 'TK.' + 'x'.repeat(60);
const WIDGET = `<div class="cf-turnstile" data-sitekey="${KEY}"></div>`;
export const FORM = `<form>${WIDGET}<button type="submit">go</button></form>`;
export const FIELD = '<input name="cf-turnstile-response">';
export const SINGLE = `<form><div class="cf-turnstile" data-sitekey="${KEY}">${FIELD}</div>
  <button type="submit">go</button></form>`;
export const DUAL = `<form><div class="cf-turnstile" data-sitekey="${KEY}">
  <input name="cf-turnstile-response"><textarea name="cf-turnstile-response"></textarea>
</div><button type="submit">go</button></form>`;
let instance = 0;
export let active = null;

// browser-shim читает globalThis.chrome один раз при импорте, поэтому заглушка
// одна на весь файл и делегирует активному контексту теста.
export const local = {};
globalThis.chrome = {
  storage: { local: { get: async () => local, set: async data => Object.assign(local, data) } },
  runtime: {
    id: 'ext',
    getManifest: () => ({ version: '0.1.0' }),
    sendMessage: message => active.sendMessage(message),
    onMessage: { addListener: listener => active.listeners.push(listener) },
  },
};

export const settle = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

export const until = async check => {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5));
};

// Мост шлёт события из того же window, и content проверяет origin/source. jsdom при
// postMessage извне оставляет origin пустым и source чужим, поэтому событие собирается
// руками — ровно таким, каким его даёт браузер.
export const evt = (win, data) => win.dispatchEvent(new win.MessageEvent('message', {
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
export async function load(body, {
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

export const win0 = ctx => ctx.win.document.documentElement;

// --- image_text (SPEC §9) ---
export const PICTURE = '<img id="pic" src="/captcha.php?sid=1">';
export const CODE = '<input type="text" name="code">';
export const TEXT_FORM = `<form>${PICTURE}${CODE}<button type="submit">go</button></form>`;
export const SUBMITTING = { auto_submit: true, submit_delay_ms: 0 };

export async function loadText(body = TEXT_FORM, options = {}) {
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

export const uids = ctx => ctx.detections().map(message => message.payload.widgetUid);

export const statesOf = ctx => [...ctx.win.document.querySelectorAll('.cf-turnstile')]
  .map(node => node.getAttribute('data-anticaptcha-state'));

export const emptyFields = ctx => ctx.win.document.querySelectorAll('[name="cf-turnstile-response"]').forEach(field => { field.value = ''; });

// Счётчик на обоих методах и на всех формах: подписка на submit одной формы пропустила бы и
// form.submit(), и отправку перерисованной формы.
export const countAttempts = attempts => win => {
  const { prototype } = win.HTMLFormElement;
  for (const method of ['submit', 'requestSubmit']) {
    const original = prototype[method];
    prototype[method] = function send(...args) {
      attempts.push([method, this]);
      return original.apply(this, args);
    };
  }
};

export const rescan = () => new Promise(resolve => setTimeout(resolve, TIMING.SCAN_DEBOUNCE_MS + 50));
