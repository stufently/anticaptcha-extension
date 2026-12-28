import { i18n } from './browser-shim.js';
import { reasonKey } from './reasons.js';

// Ключ пишем литералом: по нему юнит сверяет код с src/_locales.
export function t(key, ...substitutions) {
  return i18n?.getMessage(key, substitutions.map(String)) || key;
}

/** Причина отказа на языке браузера; неизвестную отдаём как есть. */
export function reasonText(reason) {
  const key = reasonKey(reason);
  return key ? t(key) : reason;
}

// В HTML расширения __MSG_*__ не подставляется, поэтому разметка несёт ключи.
export function translatePage(doc) {
  doc.documentElement.lang = t('ui_lang');
  for (const node of doc.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
}
