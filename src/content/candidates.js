// Виджет, о котором сообщил только MAIN-мир, — кандидат: то же сообщение могла прислать и сама
// страница. Платную задачу он получает, когда следы провайдера нашлись в DOM (SPEC §6).
import { FORMAT, PROVIDER_HOSTS, SELECTORS, TASK_TYPES, TIMING } from '../shared/constants.js';
import { hostMatches } from '../shared/url.js';
import { collectWidgets, fieldsIn, siteKeyFromQuery, SITEKEY_ATTR, SOURCE } from './detectors.js';

const WATCHED = ['src', 'name', 'class', SITEKEY_ATTR];

const nested = (a, b) => a.contains(b) || b.contains(a);
export const inBadge = container => Boolean(container.closest(SELECTORS.RECAPTCHA_BADGE));
const fromProvider = (frame, type) => URL.canParse(frame.src)
  && hostMatches(new URL(frame.src).hostname, PROVIDER_HOSTS[type]);

/** Один виджет, увиденный с двух сторон: контейнеры вложены, или второй — бейдж v2 invisible. */
export function sameWidget(a, b) {
  if (a.type !== b.type || a.siteKey !== b.siteKey || a.type === TASK_TYPES.IMAGE_TEXT) return false;
  return nested(a.container, b.container) || (a.source === SOURCE.RENDER && inBadge(b.container))
    || (b.source === SOURCE.RENDER && inBadge(a.container));
}

// v2 invisible на кнопке рисует в самой кнопке ничего, а бейдж с iframe — в конце <body>.
const hasBadge = ({ type, siteKey }, doc) => type === TASK_TYPES.RECAPTCHA_V2
  && [...doc.querySelectorAll(SELECTORS.RECAPTCHA_BADGE)].some(badge =>
    [...badge.querySelectorAll(SELECTORS.IFRAME)].some(frame =>
      fromProvider(frame, type) && siteKeyFromQuery(frame.src) === siteKey));

export function hasEvidence(profile) {
  const { type, siteKey, container } = profile;
  if (!FORMAT.RENDER_SITE_KEY.test(siteKey) || !container.isConnected) return false;
  const doc = container.ownerDocument;
  return fieldsIn(container, type).length > 0
    || [...container.querySelectorAll(SELECTORS.IFRAME)].some(frame => fromProvider(frame, type))
    || hasBadge(profile, doc)
    || collectWidgets(doc).some(widget => sameWidget(profile, widget));
}

export function createCandidates({ win, onConfirmed, onExpired }) {
  const waiting = new Map(); // запись → таймер окна ожидания
  // Окно вышло, но следы могут появиться позже (SPEC §6). Своего наблюдателя у таких записей нет:
  // check() зовёт пересканирование, а его уже будят мутации DOM.
  const late = new Set();
  const observer = new win.MutationObserver(check);

  function drop(entry) {
    late.delete(entry);
    if (!waiting.has(entry)) return;
    win.clearTimeout(waiting.get(entry));
    waiting.delete(entry);
    if (!waiting.size) observer.disconnect();
  }

  function check() {
    for (const entry of [...waiting.keys(), ...late]) {
      if (!hasEvidence(entry.profile)) continue;
      drop(entry);
      onConfirmed(entry);
    }
  }

  function add(entry) {
    if (waiting.has(entry)) return;
    late.delete(entry);
    if (!waiting.size) {
      observer.observe(win.document.documentElement,
        { childList: true, subtree: true, attributes: true, attributeFilter: WATCHED });
    }
    waiting.set(entry, win.setTimeout(() => {
      drop(entry);
      late.add(entry);
      onExpired(entry);
    }, TIMING.RENDER_CONFIRM_MS));
    check();
  }

  return { add, check, drop };
}
