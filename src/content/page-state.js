// Что видит страница: атрибуты data-anticaptcha-* и события anticaptcha:* (SPEC §10).
import { ATTR_ON, BRIDGE, DOM_ATTR, EVENT_NAMES, LIMITS, PAGE_STATUS, STATE } from '../shared/constants.js';
import { PENDING, RESOLVED, SOLVED_EVENT, holdsToken } from './entry.js';

const FAILED_EVENT = new Set([STATE.FAILED, STATE.UNKNOWN]);
const REFUSED = new Set([STATE.FAILED, STATE.UNKNOWN, STATE.ABANDONED]);
// Словарь `data-anticaptcha-state` — SPEC §10: наружу не отдаём внутренние состояния
// очереди, а `page_passed` показываем как `solved` (приёмка §14.2).
const DOM_STATE = {
  [STATE.TOKEN_READY]: STATE.POLLING,
  [STATE.PAGE_PASSED]: STATE.SOLVED,
  [STATE.UNKNOWN]: STATE.FAILED,
  [STATE.ABANDONED]: STATE.FAILED,
};

// injected_with_error в словаре нет. Токен в поле — это injected с причиной в data-anticaptcha-error,
// без токена инъекции не было.
function outcome(entry) {
  if (entry.state !== STATE.INJECTED_WITH_ERROR) return entry.state;
  return holdsToken(entry) ? STATE.INJECTED : STATE.FAILED;
}
const domState = state => DOM_STATE[state] ?? state;

export function createPageState({ win, version, entries }) {
  const root = win.document.documentElement;
  const published = new WeakMap(); // запись → состояние, которое странице уже показали

  root.setAttribute(DOM_ATTR.ROOT, ATTR_ON);
  root.setAttribute(DOM_ATTR.VERSION, version);
  // Гейт индикатора (indicator.css): state="idle" на <html> его выключает. До ответа фона он
  // выключен, иначе при show_indicator=false значок успел бы мигнуть.
  root.setAttribute(DOM_ATTR.STATE, STATE.IDLE);

  function gateIndicator({ show_indicator: shown }) {
    if (shown === false) root.setAttribute(DOM_ATTR.STATE, STATE.IDLE);
    else root.removeAttribute(DOM_ATTR.STATE);
  }

  function mark(entry, state) {
    const { profile: { container, type }, error, taskId } = entry;
    if (!container.isConnected) return;
    container.setAttribute(DOM_ATTR.WIDGET, type);
    container.setAttribute(DOM_ATTR.STATE, domState(state));
    if (taskId && (PENDING.has(state) || RESOLVED.has(state))) container.setAttribute(DOM_ATTR.TASK, String(taskId));
    else container.removeAttribute(DOM_ATTR.TASK);
    if (error) container.setAttribute(DOM_ATTR.ERROR, String(error).slice(0, LIMITS.MARKER_ERROR_CHARS));
    else container.removeAttribute(DOM_ATTR.ERROR);
  }

  function pageStatus(states) {
    if (!states.length || states.every(state => state === STATE.IDLE)) return PAGE_STATUS.IDLE;
    if (states.some(state => PENDING.has(state))) return PAGE_STATUS.WORKING;
    if (states.some(state => REFUSED.has(state))) return PAGE_STATUS.FAILED;
    // Остаётся expired: повторная задача вот-вот уйдёт.
    return states.every(state => RESOLVED.has(state)) ? PAGE_STATUS.SOLVED : PAGE_STATUS.WORKING;
  }

  // События SPEC §10 создаёт мост в MAIN-мире: объект detail из мира content'а страница в Firefox
  // прочитать не может, а строку — может. Передаём синхронно: postMessage не дошёл бы при уходе
  // страницы.
  function emit(name, entry, fields) {
    const { type, siteKey } = entry.profile;
    const detail = { type, siteKey, taskId: entry.taskId, widgetUid: entry.uid, ...fields };
    win.dispatchEvent(new win.CustomEvent(BRIDGE.ANNOUNCE, { detail: JSON.stringify({ name, detail }) }));
  }

  // Пока фон не ответил на новую попытку, запись ещё показывает итог прежней.
  function announceFailure(entry, state) {
    if (!FAILED_EVENT.has(state) || entry.emitted.failed || entry.asking) return;
    entry.emitted.failed = true;
    emit(EVENT_NAMES.FAILED, entry, { error: entry.error });
  }

  function announce(entry, state) {
    emit(EVENT_NAMES.STATUS, entry, { state: domState(state), error: entry.error });
    announceFailure(entry, state);
  }

  /**
   * Один проход обновления. outcome() зависит от поля, которое меняет страница, поэтому считаем его
   * по разу на запись, и атрибуты, статус документа и события берут одно и то же значение. Заодно
   * догоняем записи, у которых видимое состояние с прошлого прохода сменилось само.
   * entry — запись, которую перекрасили или перенесли на другой узел; changed — у неё новое состояние.
   */
  function publish(entry = null, { changed = false } = {}) {
    const all = entries();
    const states = new Map([...(entry ? [entry] : []), ...all].map(item => [item, outcome(item)]));
    const drifted = item => published.has(item) && published.get(item) !== states.get(item);
    const news = [...states.keys()].filter(item => (changed && item === entry) || drifted(item));
    for (const item of new Set(entry ? [entry, ...news] : news)) {
      published.set(item, states.get(item));
      mark(item, states.get(item));
    }
    root.setAttribute(DOM_ATTR.STATUS, pageStatus(all.map(item => states.get(item))));
    for (const item of news) announce(item, states.get(item));
    // Отказ сразу после отказа: состояние прежнее, а попытка уже другая.
    if (entry) announceFailure(entry, states.get(entry));
  }

  /**
   * `solved` — после попытки авто-сабмита: в detail обещан честный `submitted`. Пока форма ушла,
   * а фон переход не подтвердил, ждём; final — ждать больше нечего.
   */
  function solved(entry, { final = false } = {}) {
    // Запись могла уступить место новой после expired — за старую не отчитываемся.
    if (entry.asking || entry.emitted.solved || !SOLVED_EVENT.has(entry.state) || !entries().includes(entry)) return;
    const submitted = entry.state === STATE.PAGE_PASSED;
    if (entry.left && !submitted && !final) return;
    entry.emitted.solved = true;
    emit(EVENT_NAMES.SOLVED, entry, { submitted });
  }

  return { gateIndicator, publish, solved };
}
