// Импортировать первым: browser-shim читает globalThis.chrome один раз, при загрузке модуля.
// getMessage работает как в браузере: неизвестный ключ — пустая строка, $1…$9 — подстановки.
import { readFileSync } from 'node:fs';

export const LOCALES = ['en', 'ru'];
export const messagesOf = locale =>
  JSON.parse(readFileSync(new URL(`../../src/_locales/${locale}/messages.json`, import.meta.url), 'utf8'));

const catalogs = Object.fromEntries(LOCALES.map(locale => [locale, messagesOf(locale)]));
let current = 'ru';
export const useLocale = locale => { current = locale; };

globalThis.chrome = {
  i18n: {
    getMessage: (key, substitutions = []) =>
      (catalogs[current][key]?.message ?? '').replace(/\$([1-9])/g, (_, at) => substitutions[at - 1] ?? ''),
  },
};
