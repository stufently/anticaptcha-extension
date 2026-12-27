import { runtime, sendMessage } from '../shared/browser-shim.js';
import { DEFAULTS } from '../shared/config.js';
import {
  BRIDGE, DOM_ATTR, EVENT_NAMES, MSG, PAGE_STATUS, STATE, TASK_TYPES, TIMING,
} from '../shared/constants.js';
import { findResponseField, profileFromRender, requiresRenderEvidence } from './detectors.js';
import { startScan } from './observer.js';
import { containerOfUid } from '../shared/uid.js';

const PAYMENT_SELECTOR = ['card', 'cvv', 'cvc'].map(name => `[name*="${name}" i]`)
  .concat('[autocomplete*="cc-"]').join(',');
const PENDING = new Set([STATE.DETECTED, STATE.QUEUED, STATE.SUBMITTED, STATE.POLLING, STATE.TOKEN_READY]);
const RESOLVED = new Set([STATE.INJECTED, STATE.INJECTED_WITH_ERROR, STATE.PAGE_PASSED, STATE.SOLVED]);
// Событие anticaptcha:solved — только когда токен действительно в поле;
// injected_with_error остаётся виден через status и data-anticaptcha-error.
const SOLVED_EVENT = new Set([STATE.INJECTED, STATE.PAGE_PASSED, STATE.SOLVED]);
const FAILED_EVENT = new Set([STATE.FAILED, STATE.UNKNOWN]);
// Словарь `data-anticaptcha-state` — SPEC §10: наружу не отдаём внутренние состояния
// очереди, а `page_passed` показываем как `solved` (приёмка §14.2).
const DOM_STATE = {
  [STATE.TOKEN_READY]: STATE.POLLING,
  [STATE.PAGE_PASSED]: STATE.SOLVED,
  [STATE.UNKNOWN]: STATE.FAILED,
  [STATE.ABANDONED]: STATE.FAILED,
};
const WIRE_KEYS = ['uid', 'type', 'siteKey', 'action', 'fieldNames', 'containerPath', 'source', 'explicit', 'preSolved'];

const root = document.documentElement;
const tracked = new Map();
const waiting = new Map();
const pendingInject = new Map();
const submitted = new Set();
let scan = null;
let policy = null;
let keepalive = null;
let expiry = null;

root.setAttribute(DOM_ATTR.ROOT, '1');
root.setAttribute(DOM_ATTR.VERSION, runtime.getManifest().version);

const keyOf = ({ type, siteKey }) => `${type}:${siteKey}`;
const wire = profile => Object.fromEntries(WIRE_KEYS.map(key => [key, profile[key]]));
const shape = profile => ({
  uid: profile.uid, profile, state: STATE.IDLE, taskId: null, token: null,
  hasCallback: false, pageSubmitted: false, emitted: {},
});

// Успешный ответ кэшируется, отказ — нет: без политики авто-сабмит запрещён, и
// после восстановления фона запрос должен повториться.
function readPolicy() {
  if (policy) return Promise.resolve(policy);
  return sendMessage(MSG.GET_CONFIG)
    .then(result => (result?.ok ? (policy = result) : null))
    .catch(() => null);
}

function setMarker(entry, state, error = null) {
  const container = entry.profile.container;
  if (!container?.isConnected) return;
  container.setAttribute(DOM_ATTR.WIDGET, entry.profile.type);
  container.setAttribute(DOM_ATTR.STATE, DOM_STATE[state] ?? state);
  const taskId = PENDING.has(state) || RESOLVED.has(state) ? entry.taskId : null;
  if (taskId) container.setAttribute(DOM_ATTR.TASK, String(taskId));
  else container.removeAttribute(DOM_ATTR.TASK);
  if (error) container.setAttribute(DOM_ATTR.ERROR, String(error).slice(0, 160));
  else container.removeAttribute(DOM_ATTR.ERROR);
}

function pageStatus() {
  const states = [...tracked.values()].map(entry => entry.state);
  if (!states.length || states.every(state => state === STATE.IDLE)) return PAGE_STATUS.IDLE;
  if (states.some(state => PENDING.has(state))) return PAGE_STATUS.WORKING;
  const passed = states.filter(state => RESOLVED.has(state));
  if (passed.length === states.length) return PAGE_STATUS.SOLVED;
  return passed.length ? PAGE_STATUS.WORKING : PAGE_STATUS.FAILED;
}

function paint(entry, state, error = null) {
  const changed = entry.state !== state;
  entry.state = state;
  setMarker(entry, state, error);
  root.setAttribute(DOM_ATTR.STATUS, pageStatus());
  if (changed) announcePage(entry, error);
  tick();
  watchExpiry();
}

// События в window видит страница (SPEC §10): content-скрипт и страница делят DOM,
// detail содержит только примитивы, поэтому сериализация не нужна.
const PAGE_EVENTS = { status: EVENT_NAMES.STATUS, solved: EVENT_NAMES.SOLVED, failed: EVENT_NAMES.FAILED };

function emit(name, detail) {
  window.dispatchEvent(new CustomEvent(PAGE_EVENTS[name], { detail }));
}

function announcePage(entry, error) {
  const { type, siteKey } = entry.profile;
  const base = { type, siteKey, taskId: entry.taskId, widgetUid: entry.uid };
  emit('status', { ...base, state: DOM_STATE[entry.state] ?? entry.state, error: error ?? null });
  if (FAILED_EVENT.has(entry.state) && !entry.emitted.failed) {
    entry.emitted.failed = true;
    emit('failed', { ...base, error: error ?? null });
  }
}

// `solved` — после попытки авто-сабмита: в detail обещан честный `submitted`,
// а на `injected` мы ещё не знаем, уйдёт форма или нет.
function emitSolved(entry) {
  // Запись могла уступить место новой после expired — за старую не отчитываемся.
  if (entry.emitted.solved || tracked.get(entry.uid) !== entry) return;
  if (!SOLVED_EVENT.has(entry.state)) return;
  entry.emitted.solved = true;
  const { type, siteKey } = entry.profile;
  emit('solved', { type, siteKey, taskId: entry.taskId, widgetUid: entry.uid, submitted: submitted.has(entry.uid) });
}

// Спящий MV3 service worker будится только от сообщения, а таймеры очереди его
// не будят: пока на странице есть неразрешённая задача, держим фон активным.
function tick() {
  const busy = [...tracked.values()].some(entry => PENDING.has(entry.state));
  if (!busy) {
    clearInterval(keepalive);
    keepalive = null;
    return;
  }
  keepalive ??= setInterval(() => { sendMessage(MSG.PING_EXTENSION).catch(() => {}); }, TIMING.KEEPALIVE_MS);
}

// Провайдер сбрасывает токен в value (IDL-свойство), мутаций DOM при этом нет, а
// наблюдатель контейнера поднимает только смену набора виджетов. Поэтому истечение
// смотрим опросом (SPEC §6: expired -> queued, не больше max_attempts).
function watchExpiry() {
  const busy = [...tracked.values()].some(entry => entry.state === STATE.INJECTED);
  if (!busy) {
    clearInterval(expiry);
    expiry = null;
    return;
  }
  expiry ??= setInterval(() => {
    for (const entry of [...tracked.values()]) {
      if (entry.state === STATE.INJECTED && expired(entry)) void requeue(entry);
    }
  }, TIMING.EXPIRY_POLL_MS);
}

function report(kind, entry, error = null) {
  const type = kind === 'submit' ? MSG.SUBMITTED : MSG.INJECT_RESULT;
  sendMessage(type, { widgetUid: entry.uid, taskId: entry.taskId, state: entry.state, error }).catch(() => {});
}

function command(action, entry, extra = {}) {
  window.postMessage({
    source: BRIDGE.SRC_CMD, action, uid: entry.uid, type: entry.profile.type,
    siteKey: entry.profile.siteKey, ...extra,
  }, window.location.origin);
}

// Стартовый pull: мост объявляет виджет в MAIN мире, где нашего слушателя ещё не было.
// Без replay() виджет из render() теряется: sitekey живёт только в аргументах render().
function pullSeen() {
  window.postMessage({ source: BRIDGE.SRC_CMD, action: BRIDGE.PROBE }, window.location.origin);
}

function fields(entry) {
  const { container, fieldNames } = entry.profile;
  const scope = container?.isConnected ? container : document;
  const wanted = new Set(fieldNames ?? []);
  return [...scope.querySelectorAll('textarea,input')].filter(field => wanted.has(field.name));
}

// Пишем во все поля контейнера с нужными именами: провайдер рендерит textarea и
// дублирующий input с тем же name, а часть сайтов читает второе.
function writeFields(entry, value) {
  let targets = fields(entry);
  if (!targets.length) {
    const field = findResponseField(entry.profile, document);
    targets = field ? [field] : [];
  }
  for (const field of targets) {
    if (field.value === value) continue;
    field.value = value;
    for (const eventType of ['input', 'change']) field.dispatchEvent(new Event(eventType, { bubbles: true }));
  }
  return Boolean(targets.length) || entry.hasCallback;
}

function awaitBridge(entry) {
  return new Promise(resolve => {
    const finish = result => {
      if (!pendingInject.delete(entry.uid)) return;
      resolve(result);
    };
    pendingInject.set(entry.uid, finish);
    // Мост обязан ответить на inject; без ответа считаем инъекцию состоявшейся —
    // поле уже заполнено, а страница могла читать его сама, без обёртки.
    setTimeout(() => finish({ ok: true }), TIMING.BRIDGE_ACK_MS);
    command(BRIDGE.INJECT, entry, { token: entry.token, containerPath: entry.profile.containerPath,
      v3Action: entry.profile.action });
  });
}

const formOf = entry => entry.profile.container?.closest?.('form') ?? null;
// Виджет считает решённым, если токен в поле; preSolved страницу не блокирует — его
// заполнила сама страница.
const settled = entry => entry.profile.preSolved || SOLVED_EVENT.has(entry.state);
// Форма уходит одна и со всеми полями: сабмит с пустым полем второго виджета — не
// решение, поэтому очередь отправки у формы за последним заполнившимся.
const readyForm = form => [...tracked.values()].every(entry => formOf(entry) !== form || settled(entry));

// Отправили — форма прошла для каждого своего виджета: иначе второй навсегда
// останется в `injected`, а страница так и не получит `anticaptcha:solved`.
function passForm(form) {
  for (const entry of [...tracked.values()]) {
    if (formOf(entry) !== form) continue;
    submitted.add(entry.uid);
    if (entry.state !== STATE.PAGE_PASSED) paint(entry, STATE.PAGE_PASSED);
    report('submit', entry);
    emitSolved(entry);
  }
}

async function trySubmit(entry) {
  const form = formOf(entry);
  if (!form) {
    emitSolved(entry);
    return;
  }
  if (!readyForm(form)) return;
  const done = await submitForm(entry).catch(() => false);
  if (done) passForm(form);
  else emitSolved(entry);
}

async function submitForm(entry) {
  const form = formOf(entry);
  if (!form || form.getAttribute(DOM_ATTR.SUBMITTED) === '1' || entry.pageSubmitted) return false;
  const rules = await readPolicy();
  // Нет ответа от фона — не знаем, разрешён ли авто-сабмит: оставляем поле
  // заполненным, кнопку нажимает человек (SPEC §7.5 трактуем консервативно).
  if (!rules || rules.auto_submit === false || form.querySelector(PAYMENT_SELECTOR)) return false;
  form.setAttribute(DOM_ATTR.SUBMITTED, '1');
  const button = form.querySelector('button[type="submit"]:not([disabled]), input[type="submit"]:not([disabled])');
  try {
    if (typeof form.requestSubmit === 'function') form.requestSubmit(button ?? undefined);
    else form.submit();
  } catch {
    form.submit();
  }
  submitted.add(entry.uid);
  return true;
}

async function applyToken(entry, value, taskId) {
  entry.token = value;
  if (taskId) entry.taskId = String(taskId);
  paint(entry, STATE.TOKEN_READY);
  const written = writeFields(entry, value);
  const bridge = await awaitBridge(entry);
  const error = written ? bridge.error : 'Не нашли поле ответа в контейнере виджета.';
  paint(entry, written && bridge.ok !== false ? STATE.INJECTED : STATE.INJECTED_WITH_ERROR, error);
  report('inject', entry, error);
  const rules = await readPolicy();
  const delay = Math.max(0, rules?.submit_delay_ms ?? DEFAULTS.submit_delay_ms);
  setTimeout(() => void trySubmit(entry), delay);
}

async function enqueue(entry, { expiredTaskId = null, manual = false } = {}) {
  if (!expiredTaskId && submitted.has(entry.uid)) {
    paint(entry, STATE.FAILED, 'Страница вернулась с той же капчей — повторно не решаем.');
    return;
  }
  const request = {
    ...wire(entry.profile), widgetUid: entry.uid, href: window.location.href,
    expiredTaskId, manual: manual || undefined,
  };
  const result = await sendMessage(MSG.WIDGET_DETECTED, request).catch(() => null);
  if (!result?.ok) {
    if (result?.error) paint(entry, STATE.FAILED, result.error);
    return;
  }
  entry.taskId = result.task.taskId;
  paint(entry, result.task.state || STATE.QUEUED);
}

// MAIN-мир перехватил render(), а детектор такой контейнер не увидел: у явной
// отрисовки нет ни data-sitekey, ни поля ответа — их создаёт провайдер. Профиль
// собираем по перехвату (SPEC §6: render — самостоятельный источник детекции).
async function adoptRendered(data) {
  const container = containerOfUid(data.uid);
  if (!container?.isConnected || !data.siteKey || tracked.has(data.uid)) return;
  const profile = profileFromRender({ ...data, container });
  const entry = shape(profile);
  entry.hasCallback = data.hasCallback === true;
  tracked.set(entry.uid, entry);
  paint(entry, STATE.DETECTED);
  if (profile.preSolved || profile.type === TASK_TYPES.IMAGE_TEXT) return;
  await enqueue(entry);
}

// Провайдер сбрасывает поле при истечении токена, и это единственный видимый
// снаружи признак: собственного события об истечении у моста нет.
function expired(entry) {
  const stored = entry.token;
  // Без контейнера fields() уходит в document и может взять чужое поле того же имени.
  if (!stored || !entry.profile.container?.isConnected) return false;
  return fields(entry).some(field => field.value !== stored);
}

function onDetected(profiles) {
  const fresh = new Set();
  for (const profile of profiles) {
    fresh.add(profile.uid);
    const entry = tracked.get(profile.uid) ?? shape(profile);
    const known = tracked.has(profile.uid);
    entry.profile = profile;
    tracked.set(profile.uid, entry);
    if (known) continue;
    paint(entry, STATE.DETECTED);
    if (profile.preSolved) continue;
    if (requiresRenderEvidence(profile)) {
      waiting.set(keyOf(profile), profile.uid);
      command(BRIDGE.PROBE, entry);
      continue;
    }
    // Детектор текстовой капчи работает, очередь — с M4.
    if (profile.type === TASK_TYPES.IMAGE_TEXT) continue;
    void enqueue(entry);
  }
  for (const [uid, entry] of [...tracked]) {
    if (fresh.has(uid)) continue;
    waiting.delete(keyOf(entry.profile));
    if (!PENDING.has(entry.state) && !submitted.has(uid)) tracked.delete(uid);
  }
  for (const entry of tracked.values()) {
    if (entry.state === STATE.INJECTED && expired(entry)) void requeue(entry);
  }
  root.setAttribute(DOM_ATTR.STATUS, pageStatus());
}

async function requeue(entry) {
  const expiredTaskId = entry.taskId;
  const profile = entry.profile;
  tracked.delete(entry.uid);
  submitted.delete(entry.uid);
  const next = shape(profile);
  next.token = null;
  tracked.set(entry.uid, next);
  paint(next, STATE.EXPIRED);
  // SPEC §5.3: перед повтором виджет сбрасываем — провайдер убирает старый токен
  // и перерисовывает челлендж; без reset второго ответа он не примет.
  command(BRIDGE.RESET, entry);
  await enqueue(next, { expiredTaskId });
}

function onBridgeEvent(data) {
  if (data.event === BRIDGE.EVT_RESULT) {
    pendingInject.get(data.uid)?.({ ok: data.ok !== false, error: data.error ?? null });
    return;
  }
  if (data.event !== BRIDGE.EVT_WIDGET_SEEN) return;
  const uid = tracked.has(data.uid) ? data.uid : waiting.get(keyOf(data));
  const entry = uid && tracked.get(uid);
  if (!entry) {
    // Перехват увидел то, чего детектор не нашёл: явный render без атрибутов.
    void adoptRendered(data);
    return;
  }
  entry.hasCallback = data.hasCallback === true;
  waiting.delete(keyOf(data));
  if (!entry.taskId && requiresRenderEvidence(entry.profile)) void enqueue(entry);
}

window.addEventListener('message', event => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (event.data?.source === BRIDGE.SRC_EVT) onBridgeEvent(event.data);
});

runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.v !== 1 || !message.type) return false;
  const entry = tracked.get(message.payload?.widgetUid);
  if (message.type === MSG.TOKEN_DELIVER) {
    if (entry) void applyToken(entry, message.payload.token ?? message.payload.text, message.payload.taskId);
    sendResponse({ ok: Boolean(entry) });
    return true;
  }
  if (message.type === MSG.TASK_UPDATE) {
    if (!entry || (message.payload.taskId && message.payload.taskId !== entry.taskId)) return false;
    paint(entry, message.payload.state, message.payload.error ?? null);
    if (message.payload.state === STATE.FAILED || message.payload.state === STATE.UNKNOWN) {
      submitted.add(entry.uid);
    }
    return false;
  }
  if (message.type === MSG.SOLVE_REQUEST) {
    submitted.clear();
    for (const entry of tracked.values()) {
      if (entry.profile.preSolved || entry.profile.type === TASK_TYPES.IMAGE_TEXT) continue;
      if (entry.taskId && PENDING.has(entry.state)) continue;
      if (requiresRenderEvidence(entry.profile) && !entry.taskId) continue;
      void enqueue(entry, { manual: true });
    }
    return false;
  }
  if (message.type === MSG.RESYNC) {
    policy = null;
    for (const uid of submitted) {
      const current = tracked.get(uid);
      if (RESOLVED.has(current?.state)) {
        paint(current, STATE.FAILED, 'Капча осталась неразрешённой после отправки формы.');
      }
    }
    scan?.rescan();
    return false;
  }
  return false;
});

// Отправка самой страницей (SPEC §7.5) — не дублируем наш сабмит.
document.addEventListener('submit', event => {
  const form = event.target instanceof HTMLFormElement ? event.target : null;
  if (!form || form.getAttribute(DOM_ATTR.SUBMITTED) === '1') return;
  for (const entry of tracked.values()) {
    if (entry.profile.container?.closest('form') === form) entry.pageSubmitted = true;
  }
}, { capture: true });

function start() {
  scan = startScan(document, onDetected);
  pullSeen();
  void readPolicy();
}

if (document.body) start();
else window.addEventListener('DOMContentLoaded', start, { once: true });

window.addEventListener('pageshow', () => {
  submitted.clear();
  scan?.rescan();
});
