// Отчёт собирается только из полей report-fields.json, двойник — report.py. Поля, которых там нет,
// в вывод не попадают, а строки со страницы допускаются, лишь если совпали с перечнем.
import { readFileSync } from 'node:fs';
import { redact } from './redact.mjs';

const { enums, report: SPEC } = JSON.parse(readFileSync(new URL('./report-fields.json', import.meta.url), 'utf8'));
const MAX_ITEMS = 20;
const MAX_TEXT = 300;
const HIDDEN = '(значение не из списка)';
const VERSION = /^\d+(?:\.\d+){1,4}[\w.+-]{0,20}$/;
const NAME = /^[\w@./+-]{1,160}$/;

const SCALARS = {
  bool: value => (typeof value === 'boolean' ? value : HIDDEN),
  count: value => (Number.isSafeInteger(value) && value >= 0 ? value : HIDDEN),
  version: value => (VERSION.test(value) ? value : HIDDEN),
  name: value => (NAME.test(value) ? redact(value) : HIDDEN),
  // Только наш текст: чужой сюда приходит уже через describe().
  text: value => redact(value).replace(/\s+/g, ' ').slice(0, MAX_TEXT),
};

export function pick(value, spec = SPEC) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(spec)) return Array.isArray(value) ? value.slice(0, MAX_ITEMS).map(item => pick(item, spec[0])) : HIDDEN;
  if (typeof spec === 'object') {
    if (typeof value !== 'object' || Array.isArray(value)) return HIDDEN;
    const names = spec['*'] ? Object.keys(value).filter(name => NAME.test(name)).slice(0, MAX_ITEMS) : Object.keys(spec);
    return Object.fromEntries(names.filter(name => Object.hasOwn(value, name))
      .map(name => [name, pick(value[name], spec['*'] ?? spec[name])]));
  }
  if (enums[spec]) return enums[spec].includes(value) ? value : HIDDEN;
  return SCALARS[spec](value);
}

export const printReport = report => console.log(JSON.stringify(pick(report), null, 2));
