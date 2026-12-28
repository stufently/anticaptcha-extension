// Запись об одном виджете и вопросы к ней. Состояния документа здесь нет: только сама запись и DOM.
import { FIELD_EVENTS, SELECTORS, STATE, TASK_TYPES } from '../shared/constants.js';
import { REASON } from '../shared/reasons.js';
import { loopKey } from '../shared/uid.js';
import { findResponseField, ownerForm, takesPart } from './detectors.js';
import { imageIdentity } from './image-source.js';

export const PENDING = new Set([STATE.DETECTED, STATE.QUEUED, STATE.SUBMITTED, STATE.POLLING, STATE.TOKEN_READY]);
export const RESOLVED = new Set([STATE.INJECTED, STATE.INJECTED_WITH_ERROR, STATE.PAGE_PASSED, STATE.SOLVED]);
// Событие anticaptcha:solved — только когда токен действительно в поле;
// injected_with_error остаётся виден через status и data-anticaptcha-error.
export const SOLVED_EVENT = new Set([STATE.INJECTED, STATE.PAGE_PASSED, STATE.SOLVED]);

/**
 * Что относится к одной попытке решения, а не к виджету: ручной повтор идёт на той же записи.
 * emitted — какие события страница уже получила; сам объект служит меткой попытки. taken — ответ
 * страница уже забрала, с формой или колбэком: пустое после этого поле отказом не считаем.
 */
export const newAttempt = () => ({ emitted: {}, taken: false, left: false, leftWith: null, departures: 0 });

/**
 * address — имя задачи для фона, не меняется; uid — текущее место в DOM; bridgeUid — под каким
 * uid виджет знает мост, если он видит другой контейнер. confirmed — виджет найден в DOM, а не
 * только назван сообщением из MAIN-мира. closed — сами больше не решаем; left — форма ушла.
 * asking — метка запроса к фону, на который ещё нет ни ответа, ни обновления задачи.
 */
export const createEntry = (profile, address = profile.uid) => ({
  uid: profile.uid, address, bridgeUid: null, profile, state: STATE.IDLE, error: null, taskId: null,
  token: null, answer: null, field: null, confirmed: true, asked: false, asking: null, closed: false,
  ...newAttempt(),
});

export const isImage = entry => entry.profile.type === TASK_TYPES.IMAGE_TEXT;
export const loopKeyOf = ({ profile }, href) => loopKey({ ...profile, href });

// Все поля контейнера с нужными именами: провайдер рендерит textarea и дублирующий input с тем
// же name, а часть сайтов читает второе.
function fields({ profile: { container, fieldNames } }) {
  const wanted = new Set(fieldNames ?? []);
  return [...container.querySelectorAll(SELECTORS.RESPONSE_FIELDS)].filter(field => wanted.has(field.name));
}

// Поле вне контейнера ищем, только пока контейнер на месте, и запоминаем: без него единственное
// поле документа может принадлежать уже другому виджету.
function targets(entry) {
  const { container } = entry.profile;
  if (container.isConnected) {
    const own = fields(entry);
    if (own.length) return own;
    entry.field = findResponseField(entry.profile, container.ownerDocument) ?? entry.field;
  }
  return entry.field?.isConnected ? [entry.field] : [];
}

export function fill(field, value) {
  field.value = value;
  const { Event } = field.ownerDocument.defaultView;
  for (const type of FIELD_EVENTS) field.dispatchEvent(new Event(type, { bubbles: true }));
}

export function writeToken(entry) {
  for (const field of targets(entry)) if (field.value !== entry.token) fill(field, entry.token);
}

/** Токен действительно лежит в поле ответа. Наличие колбэка у страницы этого не доказывает. */
export const holdsToken = entry => Boolean(entry.token) && targets(entry).some(field => field.value === entry.token);

// Провайдер сбрасывает поле при истечении токена, и это единственный видимый
// снаружи признак: собственного события об истечении у моста нет. Поля те же, что при записи; внешнее
// считаем, только если уже писали в него: иначе пустое поле, появившееся позже, вызвало бы повтор.
export function expired(entry) {
  if (!entry.token || !entry.profile.container.isConnected) return false;
  if (!entry.field && !fields(entry).length) return false;
  return targets(entry).some(field => field.value !== entry.token);
}

// Поле запоминаем: после отправки страница вправе его выключить, и поиск его не найдёт.
export const imageField = entry => entry.field ?? findResponseField(entry.profile);

// Форма, которую вправе отправить этот виджет: он лежит внутри неё (SPEC §7.5). У текстовой
// капчи в ней же обязано быть и поле, иначе только заполняем.
export function formOf(entry) {
  const form = ownerForm(entry.profile.container);
  return isImage(entry) && ownerForm(imageField(entry)) !== form ? null : form;
}

// Больше ждать от виджета нечего. preSolved снят при детекции, и значение с тех пор могли стереть:
// перед самой отправкой его проверяет fresh().
export const settled = entry => entry.profile.preSolved || SOLVED_EVENT.has(entry.state);
export const pictureChanged = entry => imageIdentity(entry.profile.container) !== entry.identity;

// Ответ уйдёт именно с формой виджета: атрибут form="…" отдаёт поле другой форме, хотя оно
// лежит внутри контейнера.
function answered(entry) {
  const form = formOf(entry);
  const filled = entry.profile.preSolved ? value => value.trim() !== '' : value => value === entry.token;
  return targets(entry).some(field => takesPart(field) && ownerForm(field) === form && filled(field.value));
}

/** null — в поле, которое уйдёт с формой, что-то есть; иначе причина отказа. */
export function missing(entry) {
  const usable = (isImage(entry) ? [imageField(entry)] : targets(entry)).filter(field => field && takesPart(field));
  if (!usable.length) return isImage(entry) ? REASON.IMAGE_NO_FIELD : REASON.NO_RESPONSE_FIELD;
  return usable.some(field => field.value.trim() !== '') ? null : REASON.NOT_DELIVERED;
}

/**
 * Та же капча снова ждёт ответа: на её месте другая картинка или пустое поле. Одной лишь смены
 * адреса мало — страница вызывает history.replaceState и во время навигации.
 */
export function returned(entry) {
  if (!isImage(entry)) return expired(entry);
  const { container, field } = entry.profile;
  return container.isConnected && (pictureChanged(entry) || (field.isConnected && field.value !== entry.answer));
}

/**
 * Ответ всё ещё на месте. За submit_delay_ms картинку могли обновить, а поле — поправить или
 * заменить. identity null — неизменность картинки проверить нечем: только заполняем (SPEC §9.2).
 */
export function fresh(entry) {
  if (!isImage(entry)) return (entry.profile.preSolved || (entry.confirmed && Boolean(entry.token))) && answered(entry);
  return Boolean(entry.answer && entry.field && takesPart(entry.field) && entry.field.value === entry.answer
    && entry.identity !== null && !pictureChanged(entry));
}
