import { randomId, runtime, sendMessage } from '../shared/browser-shim.js';
import { DEFAULTS } from '../shared/config.js';
import { BRIDGE, BRIDGE_ERROR, MSG, PROTOCOL_VERSION, PROVIDER_HOSTS, STATE, TASK_TYPES, TIMING } from '../shared/constants.js';
import { REASON } from '../shared/reasons.js';
import { logEvent } from '../shared/log.js';
import { containerOfUid, pathOfUid, uidFromPath } from '../shared/uid.js';
import { createBridgeClient } from './bridge-client.js';
import { createCandidates, hasEvidence, inBadge } from './candidates.js';
import { SOURCE, findResponseField, profileFromRender, requiresRenderEvidence } from './detectors.js';
import {
  PENDING, RESOLVED, createEntry, expired, fill, formOf, holdsToken, isImage, missing, newAttempt, pictureChanged,
  returned, settled, writeToken,
} from './entry.js';
import { createForms } from './forms.js';
import { measureImage, readImage } from './image-source.js';
import { startScan } from './observer.js';
import { createPageState } from './page-state.js';
import { createTracker } from './tracker.js';

const WIRE_KEYS = ['uid', 'type', 'siteKey', 'action', 'fieldNames', 'containerPath', 'source', 'explicit', 'preSolved', 'place'];
const wire = profile => Object.fromEntries(WIRE_KEYS.map(key => [key, profile[key]]));
const keyOf = ({ type, siteKey }) => `${type}:${siteKey}`;

// Экземпляр этого content-скрипта, то есть документ: uid в новом документе тот же, и без
// поколения он принял бы сообщения о задачах прежнего (CONTRACT §2.4).
const generation = randomId();
const win = window;
const tracker = createTracker();
const waiting = new Map(); // тип и ключ скрипта v3 → запись, ждущая сообщения о render/execute
const page = createPageState({ win, version: runtime.getManifest().version, entries: tracker.all });
const bridge = createBridgeClient(win);
const forms = createForms({ win, entries: tracker.all, onLeave: leave });
const candidates = createCandidates({ win, onConfirmed: confirm, onExpired: rejectCandidate });
let scan = null;
let policy = null;
let keepalive = null;
let expiry = null;

// Успешный ответ кэшируется, отказ — нет: без политики авто-сабмит запрещён, и
// после восстановления фона запрос должен повториться.
function readPolicy() {
  if (policy) return Promise.resolve(policy);
  return sendMessage(MSG.GET_CONFIG)
    .then(result => {
      if (!result?.ok) return null;
      policy = result;
      page.gateIndicator(policy);
      return policy;
    })
    .catch(() => null);
}

function paint(entry, state, error = null) {
  const changed = entry.state !== state;
  entry.state = state;
  entry.error = error;
  page.publish(entry, { changed });
  tick();
  watchExpiry();
}

// Спящий MV3 service worker будится только от сообщения, а таймеры очереди его
// не будят: пока на странице есть неразрешённая задача, держим фон активным.
function tick() {
  if (!tracker.all().some(entry => PENDING.has(entry.state))) {
    clearInterval(keepalive);
    keepalive = null;
    return;
  }
  keepalive ??= setInterval(() => { sendMessage(MSG.PING_EXTENSION).catch(() => {}); }, TIMING.KEEPALIVE_MS);
}

function requeueExpired() {
  for (const entry of tracker.all()) if (entry.state === STATE.INJECTED && expired(entry)) void requeue(entry);
}

// Провайдер сбрасывает токен в value (IDL-свойство), мутаций DOM при этом нет, а
// наблюдатель контейнера поднимает только смену набора виджетов. Поэтому истечение
// смотрим опросом (SPEC §6: expired -> queued, не больше max_attempts).
function watchExpiry() {
  if (!tracker.all().some(entry => entry.state === STATE.INJECTED)) {
    clearInterval(expiry);
    expiry = null;
    return;
  }
  expiry ??= setInterval(requeueExpired, TIMING.EXPIRY_POLL_MS);
}

// true — фон сообщение принял. Молчание — тоже отказ.
const tell = (type, payload) => sendMessage(type, payload).then(reply => reply?.ok === true, () => false);
const payloadOf = ({ address, taskId, state, error }) => ({ widgetUid: address, generation, taskId, state, error });

const report = entry => void tell(MSG.INJECT_RESULT, payloadOf(entry));

const MAX_DEPARTURES = 2; // submitted на одну запись: само сообщение и один повтор

// Фон мог не записать уход формы. Повторяем то же сообщение о той же задаче: новой оно не заводит.
// Счёт ведёт запись, а не модуль: у второго виджета формы свой повтор.
async function depart(entry, payload = payloadOf(entry)) {
  if (entry.departures >= MAX_DEPARTURES) return;
  entry.departures = entry.departures + 1;
  if (await tell(MSG.SUBMITTED, payload)) return;
  win.setTimeout(() => {
    // Из bfcache страница возвращается с прежними таймерами, но форма уже снова на экране. А на записи
    // могла начаться новая задача: повтор о прежней занял бы место её собственного.
    const same = payload.taskId === entry.taskId;
    if (same && entry.left && entry.state === STATE.INJECTED && tracker.has(entry)) void depart(entry, payload);
  }, TIMING.SUBMITTED_RETRY_MS);
}

// Ответ этой капче больше не нужен: говорим и странице, и очереди, чтобы не опрашивала.
function refuse(entry, error) {
  paint(entry, STATE.FAILED, error);
  report(entry);
}

const target = ({ uid, bridgeUid, profile }) => ({ uid: bridgeUid ?? uid, type: profile.type, siteKey: profile.siteKey });

// --- Отправка формы (SPEC §7.5) -------------------------------------------

// Форма ушла со всеми своими виджетами. Успехом это станет, только когда фон увидит завершённую
// навигацию фрейма (page_passed в task-update); до тех пор состояние прежнее.
function leave(form) {
  for (const entry of forms.entriesOf(form)) {
    if (entry.state === STATE.TOKEN_READY) entry.leftWith = form; // отправил колбэк, итог ещё впереди
    if (entry.state !== STATE.INJECTED || entry.left) continue;
    entry.left = true;
    entry.closed = true;
    void depart(entry);
    const { emitted } = entry; // к сроку на этой записи может идти уже другая попытка
    win.setTimeout(() => { if (entry.emitted === emitted) page.solved(entry, { final: true }); }, TIMING.NAV_WAIT_MS);
  }
}

// Форму не отправляем: решено, если ответ всё ещё в поле или страница его уже забрала.
function conclude(entry) {
  const checked = entry.state === STATE.INJECTED && !entry.asking && !entry.taken && !entry.emitted.solved;
  const error = checked ? missing(entry) : null;
  if (error) refuse(entry, error);
  else page.solved(entry);
}

async function trySubmit(entry) {
  const form = formOf(entry);
  const rules = await readPolicy();
  // Нет ответа моста — нет и сведений о диалоге: форму это не держит.
  const asking = form && rules && rules.auto_submit !== false;
  const dialog = asking && (await bridge.ask(BRIDGE.PROBE)).hasOpenDialog;
  // Дальше ни одного await: два виджета одной формы не должны вместе пройти проверку.
  if (!tracker.has(entry)) return;
  if (isImage(entry) && entry.state === STATE.INJECTED && pictureChanged(entry)) {
    refuse(entry, REASON.IMAGE_CHANGED);
    return;
  }
  if (!form || formOf(entry) !== form) {
    conclude(entry);
    return;
  }
  // Форма уходит одна и со всеми полями: сабмит с пустым полем второго виджета — не
  // решение, поэтому очередь отправки у формы за последним заполнившимся.
  if (!forms.entriesOf(form).every(settled)) return;
  if (!dialog && forms.maySubmit(form, rules) && forms.submit(form)) leave(form);
  else forms.entriesOf(form).forEach(conclude);
}

// Обработчики страницы на input/change перерисовывают форму к следующему кадру. В фоновой вкладке
// кадров нет вовсе, поэтому ждём не дольше FRAME_WAIT_MS.
const nextFrame = () => new Promise(resolve => {
  win.requestAnimationFrame(resolve);
  setTimeout(resolve, TIMING.FRAME_WAIT_MS);
});

async function scheduleSubmit(entry) {
  // Страница отправила форму сама, пока мы вписывали ответ (колбэк с form.submit()).
  if (entry.leftWith) {
    leave(entry.leftWith);
    return;
  }
  const rules = await readPolicy();
  await nextFrame();
  setTimeout(() => void trySubmit(entry), Math.max(0, rules?.submit_delay_ms ?? DEFAULTS.submit_delay_ms));
}

// --- Ответ сервиса --------------------------------------------------------

async function applyToken(entry, value) {
  // Разметку могли перерисовать только что: сперва ищем новый узел. Не нашёлся — не пишем и мост не
  // зовём: он ищет контейнер по пути, а на этом месте уже может стоять чужой виджет.
  // У виджета-скрипта (v3) поля нет: ответ ждёт Promise, а сам тег страница вправе убрать.
  const lost = () => !requiresRenderEvidence(entry.profile) && !entry.profile.container.isConnected;
  if (lost()) scan?.rescan();
  if (lost()) {
    refuse(entry, BRIDGE_ERROR.NO_CONTAINER);
    return;
  }
  entry.token = value;
  paint(entry, STATE.TOKEN_READY);
  writeToken(entry);
  const { profile } = entry;
  const reply = await bridge.ask(BRIDGE.INJECT, { ...target(entry), token: value,
    containerPath: profile.containerPath, v3Action: profile.action });
  // Токен в поле мы видим сами. Без поля верим только явному ответу моста, а молчание и
  // объявленный страницей колбэк успехом не считаем.
  const written = holdsToken(entry);
  const done = reply.ok || (written && reply.timeout);
  if (reply.ok && !written) entry.taken = true; // поля нет или его очистил колбэк: токен уже у страницы
  const diagnostic = reply.ok && [BRIDGE_ERROR.CALLBACK_THREW, BRIDGE_ERROR.CALLBACK_MISSING].includes(reply.error);
  const error = written || reply.ok ? reply.error : REASON.NO_RESPONSE_FIELD;
  paint(entry, done ? STATE.INJECTED : STATE.INJECTED_WITH_ERROR, diagnostic ? null : error);
  if (diagnostic) {
    // Завершаем запись до отчёта, по которому фон добавит injected в то же кольцо.
    await logEvent({ event: STATE.INJECTED_WITH_ERROR, taskId: entry.taskId }).catch(() => {});
  }
  report(entry);
  await scheduleSubmit(entry);
}

// null — текст в поле, иначе причина отказа.
function fillText(entry, text) {
  if (pictureChanged(entry)) return REASON.IMAGE_CHANGED;
  const field = entry.profile.container.isConnected ? findResponseField(entry.profile) : null;
  if (!field) return REASON.IMAGE_NO_FIELD;
  if (field.value !== entry.typed) return REASON.IMAGE_TYPED;
  entry.field = field;
  fill(field, text);
  // Обработчики страницы уже отработали: регистр привести они вправе, а стёртое поле — не ответ.
  // Форму, отправленную прямо из обработчика, это не касается: ответ уехал с ней.
  const error = entry.taken ? null : missing(entry);
  if (error) return error;
  entry.answer = field.value;
  return null;
}

// Текст с картинки (SPEC §9.5): колбэка провайдера нет, поэтому мост не участвует, а
// entry.token пуст — правка поля человеком не должна считаться истечением токена.
async function applyText(entry, text) {
  paint(entry, STATE.TOKEN_READY);
  const error = fillText(entry, text);
  paint(entry, error ? STATE.FAILED : STATE.INJECTED, error);
  report(entry);
  if (!error) await scheduleSubmit(entry);
}

// --- Постановка задачи ----------------------------------------------------

const failed = error => ({ ok: false, error });
// Молчание фона и ответ без причины — тоже отказ, иначе виджет навсегда остался бы «в работе».
async function askBackground(request) {
  const result = await sendMessage(MSG.WIDGET_DETECTED, request).catch(() => null);
  return result?.ok || result?.error ? result : failed(REASON.IMAGE_NO_REPLY);
}

// Есть ли куда вписать ответ: без поля задача была бы оплачена зря (SPEC §9). Разметку могли
// перерисовать только что, поэтому перед отказом ищем новый узел.
function hasPlace(entry) {
  const found = () => entry.profile.container.isConnected && Boolean(findResponseField(entry.profile));
  if (!found()) scan?.rescan();
  return found();
}

// Байты по адресу картинки достаёт фон; не вышло — снимок вкладки со свежими координатами.
async function requestImage(entry, request) {
  // null — отправлять нечего: картинки нет или она не видна.
  const ask = async options => {
    if (!hasPlace(entry)) return failed(REASON.IMAGE_NO_FIELD);
    const read = await readImage(entry.profile.container, options);
    if (!read) return null;
    if (!hasPlace(entry)) return failed(REASON.IMAGE_NO_FIELD); // картинка грузится до пяти секунд
    entry.identity = read.identity;
    return askBackground({ ...request, image: read.source });
  };
  entry.loading = true;
  entry.field = null;
  entry.typed = findResponseField(entry.profile)?.value ?? '';
  try {
    const result = await ask() ?? failed(REASON.IMAGE_MISSING);
    if (!result.needsCapture) return result;
    return await ask({ capture: true }) ?? result; // снимать нечего — причина первого отказа полезнее
  } catch {
    return failed(REASON.IMAGE_MISSING);
  } finally {
    entry.loading = false;
  }
}

async function enqueue(entry, { expiredTaskId = null, manual = false } = {}) {
  // Ответ v3 мосту отдать некуда: ENABLE_V3 мы не шлём (SPEC §7.3), и задача была бы оплачена зря,
  // даже если тип включили в настройках. Причина та же, что у фона при выключенном типе.
  if (entry.profile.type === TASK_TYPES.RECAPTCHA_V3) {
    paint(entry, STATE.FAILED, REASON.TYPE_DISABLED);
    return;
  }
  // Кнопка в popup работает всегда; сами по кругу не ходим (SPEC §7.5).
  if (manual) forms.forget(entry);
  else if (forms.looped(entry) || entry.closed) {
    paint(entry, STATE.FAILED, REASON.SAME_CAPTCHA);
    return;
  }
  // Номер прежней задачи больше не наш: её запоздалые сообщения отсеет сверка id.
  const { taskId: previousId, emitted, taken, left, leftWith, departures } = entry;
  const previous = { taskId: previousId, emitted, taken, left, leftWith, departures };
  const asking = {};
  Object.assign(entry, newAttempt(), { taskId: null, asked: true, asking });
  const request = {
    ...wire(entry.profile), widgetUid: entry.address, generation, href: win.location.href,
    expiredTaskId, manual: manual || undefined,
  };
  const result = await (isImage(entry) ? requestImage(entry, request) : askBackground(request));
  // Ответ опоздал: обновления этой задачи уже пришли, или следом ушёл новый запрос. Состояние в
  // ответе старее нашего, берём из него только номер.
  const late = entry.asking !== asking;
  if (!late) entry.asking = null;
  if (!result.ok) {
    if (late) return;
    // Потерян мог быть только ответ, а задача — заведена. Сами не повторяем: это риск второй оплаты.
    // Место под её номер оставляем, submitted оживит запись.
    paint(entry, STATE.FAILED, result.error);
    // Номер прежней задачи возвращаем после отказа: отказали не ей, а её page_passed ещё может прийти.
    if (result.error !== REASON.IMAGE_NO_REPLY) Object.assign(entry, previous, { emitted: { ...emitted, failed: true } });
    return;
  }
  // Новая задача ещё без номера; submitted мог принести его раньше этого ответа.
  entry.taskId ??= result.task.taskId;
  if (!late) {
    // Фон вернул прежнюю задачу: попытка та же, и события о ней страница уже получила.
    if (previousId != null && entry.taskId === previousId) Object.assign(entry, previous);
    paint(entry, result.task.state || STATE.QUEUED);
  }
  if (isImage(entry)) dropStale(entry); // картинку могли обновить, пока качались её байты
}

function dropStale(entry) {
  if (PENDING.has(entry.state) && pictureChanged(entry)) refuse(entry, REASON.IMAGE_CHANGED);
}

async function requeue(entry) {
  const expiredTaskId = entry.taskId;
  const next = Object.assign(createEntry(entry.profile, entry.address),
    { uid: entry.uid, bridgeUid: entry.bridgeUid, taskId: expiredTaskId });
  tracker.replace(next);
  if (forms.looped(next)) {
    refuse(next, REASON.SAME_CAPTCHA);
    return;
  }
  paint(next, STATE.EXPIRED);
  // SPEC §5.3: перед повтором виджет сбрасываем — провайдер убирает старый токен и перерисовывает
  // челлендж; без reset второго ответа он не примет. Моста нет — сбросить некому, решаем так.
  const reset = await bridge.ask(BRIDGE.RESET, target(next));
  if (!tracker.has(next) || next.state !== STATE.EXPIRED) return;
  // Неявных виджетов несколько, и id нужного мост не знает: сбросить нечем, но поле он уже очистил,
  // а новый токен дойдёт через поле и колбэк.
  if (!reset.ok && !reset.timeout && reset.error !== BRIDGE_ERROR.NO_WIDGET_ID) {
    refuse(next, REASON.RESET_FAILED);
    return;
  }
  await enqueue(next, { expiredTaskId });
}

// --- Детекция -------------------------------------------------------------

// Страница перерисовала или сдвинула виджет. preSolved только снимается: после инъекции поле
// заполнено нами, и новый профиль счёл бы его ответом страницы.
function relink(entry, profile) {
  const { profile: before } = entry;
  entry.uid = profile.uid;
  entry.profile = { ...profile, preSolved: before.preSolved && profile.preSolved };
  // Детектор берёт только пустые поля, значит в новое человек ещё ничего не ввёл.
  if (profile.field !== before.field) entry.typed = '';
  if (before.container !== profile.container) page.publish(entry);
  // До конца загрузки сравнивать не с чем: после неё это сделает enqueue().
  if (isImage(entry) && !entry.loading && entry.state !== STATE.DETECTED) dropStale(entry);
}

function introduce(profile) {
  const entry = tracker.add(profile);
  paint(entry, STATE.DETECTED);
  return entry;
}

function onFound(profile) {
  const entry = introduce(profile);
  if (profile.preSolved) return entry;
  if (requiresRenderEvidence(profile)) {
    waiting.set(keyOf(profile), entry);
    bridge.send(BRIDGE.PROBE, target(entry));
  } else void enqueue(entry);
  return entry;
}

function onRefreshed(profiles) {
  const pairs = tracker.match(profiles);
  for (const [profile, entry] of pairs) {
    const next = entry && tracker.better(entry, profile);
    if (next) relink(entry, next);
    // Детектор нашёл виджет сам: сообщение моста больше не единственный его след.
    if (entry && !entry.confirmed) confirm(entry);
  }
  candidates.check();
  return pairs;
}

// Кого детектор не назвал, хотя он на месте. Заполненное поле капчей не считается, но картинка та
// же: забыть запись — значит завести вторую задачу, как только поле очистят. Виджет из render()
// детектор может не видеть вовсе.
const stays = ({ profile }) => profile.container.isConnected
  && (profile.source === SOURCE.CANVAS || profile.source === SOURCE.RENDER);

function onDetected(profiles) {
  const pairs = onRefreshed(profiles);
  const present = new Set(pairs.values());
  for (const [profile, entry] of pairs) if (!entry) present.add(onFound(profile));
  for (const entry of tracker.all()) {
    if (present.has(entry) || stays(entry)) continue;
    waiting.delete(keyOf(entry.profile));
    if (PENDING.has(entry.state) || entry.closed) continue;
    candidates.drop(entry);
    tracker.remove(entry);
  }
  requeueExpired();
  page.publish();
}

// --- Кандидаты из MAIN-мира (SPEC §6, CONTRACT §2.6) ----------------------

function confirm(entry) {
  candidates.drop(entry);
  entry.confirmed = true;
  if (entry.profile.source === SOURCE.RENDER) entry.profile = profileFromRender(entry.profile); // поле появилось
  if (entry.profile.preSolved || entry.asked) return;
  if (entry.state === STATE.DETECTED || entry.error === REASON.RENDER_UNCONFIRMED) void enqueue(entry);
}

function rejectCandidate(entry) {
  if (entry.profile.container.isConnected) paint(entry, STATE.FAILED, REASON.RENDER_UNCONFIRMED);
  else {
    candidates.drop(entry);
    tracker.remove(entry);
  }
}

// MAIN-мир перехватил render(), а детектор такой контейнер не увидел: у явной отрисовки нет ни
// data-sitekey, ни поля ответа. Сообщение недоверенное: по нему заводим только кандидата.
function adoptRendered({ uid, type, siteKey }) {
  if (!Object.hasOwn(PROVIDER_HOSTS, type) || typeof siteKey !== 'string' || typeof uid !== 'string') return;
  const container = containerOfUid(uid);
  if (!container?.isConnected || uid !== uidFromPath(type, siteKey, pathOfUid(uid))) return;
  const profile = profileFromRender({ uid, type, siteKey, container });
  const known = tracker.find(profile);
  if (!known) {
    const entry = introduce(profile);
    entry.confirmed = false;
    if (!profile.preSolved) candidates.add(entry);
    return;
  }
  // Бейдж детектор принял за сам виджет, а форма — у кнопки, которую назвал мост.
  const moved = !known.profile.container.isConnected || inBadge(known.profile.container);
  if (moved) relink(known, profile);
  known.bridgeUid = uid;
  if (known.confirmed || !moved) return;
  paint(known, STATE.DETECTED);
  candidates.add(known);
}

function onBridgeEvent(data) {
  if (data.event === BRIDGE.EVT_RESULT) {
    bridge.settle(data);
    return;
  }
  if (data.event !== BRIDGE.EVT_WIDGET_SEEN) return;
  const script = waiting.get(keyOf(data));
  if (!script) {
    adoptRendered(data);
    return;
  }
  // Скрипт провайдера нашёл сам детектор, мост лишь подтвердил, что его вызвали.
  waiting.delete(keyOf(data));
  if (!script.asked) void enqueue(script);
}

// Номер задачи есть только у документа, который её завёл, поэтому сверка id отсекает и
// чужую задачу, и ответ прежней страницы. null не совпадает ни с чем.
function accepts(entry, { taskId, type, token, text }) {
  return Boolean(entry) && taskId != null && taskId === entry.taskId && PENDING.has(entry.state)
    && type === entry.profile.type && typeof (isImage(entry) ? text : token) === 'string';
}

// Скрипт-маркер без подтверждённого рендера и кандидата без следов в DOM не решаем и вручную.
function solvable(entry) {
  if (entry.profile.preSolved || entry.loading) return false;
  return Boolean(entry.taskId) || (entry.confirmed ? !requiresRenderEvidence(entry.profile) : hasEvidence(entry.profile));
}

win.addEventListener('message', event => {
  if (event.source !== win || event.origin !== win.location.origin) return;
  if (event.data?.source === BRIDGE.SRC_EVT) onBridgeEvent(event.data);
});

// --- Сообщения фона -------------------------------------------------------

function onTaskUpdate(entry, { state, taskId, error }) {
  if (!entry) return;
  // Номер появляется после ответа очереди, первым его несёт submitted. Без него отказ на
  // этапе опроса отбрасывался бы как чужой, и страница навсегда осталась бы в working.
  // Отказ «фон не ответил» страница могла уже получить: у ожившей задачи итог будет свой.
  if (state === STATE.SUBMITTED && entry.taskId == null) Object.assign(entry, { taskId, emitted: {} });
  if (taskId && taskId !== entry.taskId) return;
  if (state !== STATE.QUEUED) entry.asking = null; // ответ постановки теперь старее этого обновления
  if (state === STATE.FAILED || state === STATE.UNKNOWN) entry.closed = true;
  paint(entry, state, error ?? null);
  if (state === STATE.PAGE_PASSED) page.solved(entry);
}

function onSolveRequest() {
  for (const entry of tracker.all()) {
    entry.closed = false;
    if (!solvable(entry) || (entry.taskId && PENDING.has(entry.state))) continue;
    candidates.drop(entry);
    entry.confirmed = true;
    void enqueue(entry, { manual: true });
  }
}

function refuseReturned() {
  for (const entry of tracker.all()) {
    if (entry.left && RESOLVED.has(entry.state) && returned(entry)) refuse(entry, REASON.STILL_UNSOLVED);
  }
}

function onResync() {
  policy = null;
  refuseReturned(); // до пересканирования: оно сочло бы пустое поле истёкшим токеном и решало бы заново
  void readPolicy(); // show_indicator могли сменить
  scan?.rescan();
  refuseReturned(); // перерисованную капчу запись получает только теперь
}

runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.v !== PROTOCOL_VERSION || !message.type) return false;
  const payload = message.payload ?? {};
  // Эти два сообщения обращены ко всему документу, поколения в них нет (CONTRACT §2.4).
  if (message.type === MSG.SOLVE_REQUEST) onSolveRequest();
  if (message.type === MSG.RESYNC) onResync();
  const entry = payload.generation === generation ? tracker.get(payload.widgetUid) : undefined;
  if (message.type === MSG.TASK_UPDATE) onTaskUpdate(entry, payload);
  if (message.type === MSG.TOKEN_DELIVER) {
    const accepted = accepts(entry, payload);
    if (accepted) void (isImage(entry) ? applyText(entry, payload.text) : applyToken(entry, payload.token));
    sendResponse({ ok: accepted });
    return true;
  }
  if (message.type === MSG.MEASURE_IMAGE) {
    const place = entry && isImage(entry) && !pictureChanged(entry) && measureImage(entry.profile.container);
    sendResponse(place ? { ok: true, ...place } : { ok: false });
    return true;
  }
  return false;
});

// --- Жизнь документа ------------------------------------------------------

function start() {
  scan = startScan(document, onDetected, { onRefreshed });
  // Мост объявляет виджет в MAIN-мире, где нашего слушателя ещё не было. Без replay() виджет из
  // render() теряется: sitekey живёт только в аргументах render().
  bridge.send(BRIDGE.PROBE);
  void readPolicy();
}

if (document.body) start();
else win.addEventListener('DOMContentLoaded', start, { once: true });

// Документ уходит, а подтверждения нет: уход вкладки и закрытие успехом не считаем. Форма могла и не
// уйти — ждала второй виджет, — но о вписанном ответе страница узнать обязана.
win.addEventListener('pagehide', () => {
  for (const entry of tracker.all()) page.solved(entry, { final: true });
});

win.addEventListener('pageshow', event => {
  for (const entry of tracker.all()) {
    entry.closed = false;
    // Документ снова на экране. Отправленной форма при этом остаётся: её помнит forms.
    entry.left = false;
    // Возврат из bfcache: при уходе фон отказал незавершённые задачи, ответа по ним не будет.
    if (event.persisted && entry.confirmed && PENDING.has(entry.state) && entry.state !== STATE.TOKEN_READY
      && solvable(entry)) void enqueue(entry);
  }
  scan?.rescan();
});
