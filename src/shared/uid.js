import { normalizePageUrl } from './url.js';

const UID_KEY_PREFIX = 8;

/**
 * Индексы детей <body> вплоть до элемента включительно: для
 * <body><form><div><span> это "0-0-0". `root` — <html>, а не <body>: путь
 * останавливается на родителе <body>, поэтому <body> в индекс не входит.
 * Формат обязывает docs/CONTRACT.md §2.5, и это единственная связность между
 * изолированным и MAIN миром: бридж вычисляет uid по контейнеру, content
 * восстанавливает контейнер по pathOfUid. Расхождение убивает инъекцию токена
 * молча — поэтому реализация одна, а не две.
 */
export function domPathKey(el, root = el?.ownerDocument?.documentElement) {
  const body = el?.ownerDocument?.body;
  // Вне <body> путь незначим: индексы детей <head> плывут по мере загрузки скриптов,
  // а uid обязан переживать перерисовку виджета на том же месте.
  if (!body || el === body || !body.contains(el)) return '';
  const indices = [];
  for (let node = el; node?.parentElement && node.parentElement !== root; node = node.parentElement) {
    indices.unshift(Array.prototype.indexOf.call(node.parentElement.children, node));
  }
  return indices.join('-');
}

export function widgetUid(type, siteKey, el, root) {
  return uidFromPath(type, siteKey, domPathKey(el, root));
}

export function uidFromPath(type, siteKey, pathKey) {
  return `${type}:${String(siteKey || '').slice(0, UID_KEY_PREFIX)}:${pathKey}`;
}

export function pathOfUid(uid) {
  const parts = String(uid || '').split(':');
  return parts.length > 2 ? parts.slice(2).join(':') : '';
}

/**
 * Ключ защиты от цикла «неверный код → та же капча» (SPEC §7.5): тип, документ и место
 * капчи в нём, а у виджетов провайдеров вместо места — ключ сайта. uid не годится: страница
 * вставляет текст ошибки, и путь по индексам плывёт.
 */
export const loopKey = ({ type, href, place, siteKey }) =>
  [type, normalizePageUrl(href), place ?? siteKey].join('|');

/** Контейнер виджета по uid; undefined, если DOM перестроили и путь ведёт в никуда. */
export function containerOfUid(uid, root) {
  const path = pathOfUid(uid);
  if (!path) return undefined;
  let node = root ?? globalThis.document?.body;
  if (!node) return undefined;
  for (const index of path.split('-')) {
    node = node.children?.[Number(index)];
    if (!node) return undefined;
  }
  return node;
}
