import { LOCALES, messagesOf } from './i18n-stub.js';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BRIDGE_ERROR, LIMITS } from '../../src/shared/constants.js';
import { REASON, reasonKey, safeReason } from '../../src/shared/reasons.js';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const files = readdirSync(SRC, { recursive: true })
  .filter(name => /\.(js|html|json)$/.test(name) && !/^(vendor|_locales)/.test(name))
  .map(name => ({ name, text: readFileSync(join(SRC, name), 'utf8') }));
const [en, ru] = LOCALES.map(messagesOf);

test('i18n: в обеих локалях одни ключи и одинаковые подстановки', () => {
  assert.deepEqual(Object.keys(en), Object.keys(ru));
  const slots = ({ message }) => [...new Set(message.match(/\$\d/g))].sort();
  for (const key of Object.keys(en)) {
    assert.ok(en[key].message && ru[key].message, `${key}: пустой текст`);
    assert.deepEqual(slots(en[key]), slots(ru[key]), key);
  }
  for (const [key, { message }] of Object.entries(en)) assert.doesNotMatch(message, /[а-яё]/i, `${key}: не переведён`);
});

test('i18n: код и разметка ссылаются только на существующие ключи, лишних нет', () => {
  const used = new Set([...Object.values(REASON), ...Object.values(BRIDGE_ERROR)].map(reasonKey));
  // Хелпер берёт ключ из переменной (REASON и data-i18n, оба источника учтены), кроме ui_lang.
  const helper = join('shared', 'i18n.js');
  used.add('ui_lang');
  for (const { name, text } of files.filter(file => file.name !== helper)) {
    for (const { 1: args } of text.matchAll(/(?<![\w.$])t\(([^)]*)/g)) {
      const key = /^'([a-z0-9_]+)'/.exec(args)?.[1];
      assert.ok(key, `${name}: ключ t(${args}) — не литерал, его не проверить`);
      used.add(key);
    }
    for (const { 1: key } of text.matchAll(/data-i18n="([^"]*)"/g)) used.add(key);
    for (const { 1: key } of text.matchAll(/__MSG_(\w+?)__/g)) used.add(key);
    assert.doesNotMatch(text, /getMessage/, `${name}: мимо хелпера t()`);
  }
  assert.deepEqual([...used].sort(), Object.keys(en).sort());
});

test('safeReason: своя причина и код моста проходят, чужой текст — нет', () => {
  for (const known of [REASON.TIMEOUT, 'callback_threw', null]) assert.equal(safeReason(known), known);
  assert.equal(safeReason(undefined), null);
  for (const foreign of ['TK.private', '', 0, { error: 'x' }]) assert.equal(safeReason(foreign), 'bridge_error');
});

// Контракт SPEC §10: причина в DOM не зависит от языка браузера. Скрипты сверяют её дословно,
// поэтому три опорных текста записаны здесь ещё раз, а не взяты из REASON.
test('причины отказов: тексты в DOM неизменны, русская локаль им равна', () => {
  assert.equal(REASON.CONFIG, 'Укажите адрес сервиса и ключ API.');
  assert.equal(REASON.UNAUTHORIZED, 'Проверьте ключ API в настройках.');
  assert.equal(REASON.TASK_LIMIT, `Лимит активных задач — ${LIMITS.MAX_ACTIVE_TASKS}.`);
  assert.equal(new Set(Object.values(REASON)).size, Object.keys(REASON).length, 'тексты различимы');
  for (const text of Object.values(REASON)) {
    assert.equal(ru[reasonKey(text)].message, text);
    assert.ok(text.length <= 160, `${text}: content обрезал бы причину`);
  }
  for (const { name, text } of files) {
    if (!/^(background|content|page)/.test(name)) continue;
    assert.doesNotMatch(text, /\bi18n\b/, `${name}: перевод попал бы в DOM`);
    assert.doesNotMatch(text.replace(/\/\/.*|console\.error\(.*/g, ''), /'[^'\n]*[а-яё][^'\n]*'/i,
      `${name}: текст причины мимо REASON`);
  }
});
