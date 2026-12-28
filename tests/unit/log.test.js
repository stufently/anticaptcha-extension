import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { BAKED_PATH, STATE, STORAGE_KEYS } from '../../src/shared/constants.js';

const data = {};
const local = {
  get: async () => structuredClone(data),
  set: async patch => { Object.assign(data, patch); },
};
let baked = {};
globalThis.chrome = { runtime: { getURL: path => path }, storage: { local } };
globalThis.fetch = async url => {
  assert.equal(url, BAKED_PATH);
  return { json: async () => baked };
};
const log = await import('../../src/shared/log.js');
const { getConfig } = await import('../../src/background/config.js');
// Как в фоне: уровень знает конфиг, а не сам логгер.
const logEvent = (event, target = local, readConfig = getConfig) => log.logEvent(event, target, readConfig);

const EVENTS = ['ready', STATE.POLLING, STATE.EXPIRED, STATE.FAILED, STATE.INJECTED_WITH_ERROR, STATE.UNKNOWN];
const ERRORS = [STATE.FAILED, STATE.INJECTED_WITH_ERROR, STATE.UNKNOWN];

/** Что попало в консоль: [метод, запись] по порядку. */
function listen(t) {
  const lines = [];
  for (const method of ['error', 'warn', 'info', 'log', 'debug']) {
    t.mock.method(console, method, (...args) => { lines.push([method, args.at(-1)]); });
  }
  return lines;
}
const setLevel = log_level => { data[STORAGE_KEYS.CONFIG] = { log_level }; };

for (const [level, expected] of [
  ['silent', []],
  ['error', ERRORS],
  ['info', EVENTS],
  ['debug', ERRORS], // неизвестный уровень — как умолчание схемы
]) {
  test(`log_level=${level}: в консоль идёт своё, кольцо пишется всегда`, async t => {
    const lines = listen(t);
    delete data[STORAGE_KEYS.LOG_RING];
    setLevel(level);
    for (const event of EVENTS) await logEvent({ event });
    assert.deepEqual(lines.map(([, entry]) => entry.event), expected);
    for (const [method, { event }] of lines) assert.equal(method, ERRORS.includes(event) ? 'error' : 'info', event);
    assert.deepEqual(data[STORAGE_KEYS.LOG_RING].map(({ event }) => event), EVENTS);
  });
}

test('log_level: смена настройки действует со следующего события, без перезапуска фона', async t => {
  const lines = listen(t);
  setLevel('silent');
  await logEvent({ event: STATE.FAILED });
  setLevel('info');
  await logEvent({ event: 'ready' });
  assert.deepEqual(lines.map(([, { event }]) => event), ['ready']);
});

test('консоль: ни ключа, ни полного токена, ни query-строки', async t => {
  const lines = listen(t);
  setLevel('info');
  const [token, api_key] = ['12345678private', 'ac_' + '0'.repeat(32)];
  await logEvent({ event: STATE.FAILED, taskId: 7, token, api_key, url: 'https://example.com/test?secret=1#fragment' });
  assert.equal(lines.length, 1);
  const { time, ...entry } = lines[0][1];
  assert.ok(time);
  assert.deepEqual(entry, { event: STATE.FAILED, taskId: 7, token: '12345678…', url: 'https://example.com/test' });
});

test('конфиг не читается — уровень по умолчанию, запись в кольцо не страдает', async t => {
  const lines = listen(t);
  const ring = {};
  const target = { get: async () => ring, set: async patch => { Object.assign(ring, patch); } };
  const broken = async () => { throw new Error('storage'); };
  for (const event of ['ready', STATE.FAILED]) await logEvent({ event }, target, broken);
  assert.deepEqual(lines.map(([, { event }]) => event), [STATE.FAILED]);
  assert.equal(ring[STORAGE_KEYS.LOG_RING].length, 2);
});

// Так пишет content-скрипт: конфига фона у него нет.
test('читалку не передали — уровень по умолчанию, настройки логгер сам не ищет', async t => {
  const lines = listen(t);
  setLevel('info');
  for (const event of ['ready', STATE.FAILED]) await log.logEvent({ event }, local);
  assert.deepEqual(lines.map(([, { event }]) => event), [STATE.FAILED]);
});

test('слой shared не зависит от фона, страницы и интерфейса', () => {
  const root = new URL('../../src/shared/', import.meta.url);
  for (const name of readdirSync(root).filter(file => file.endsWith('.js'))) {
    assert.doesNotMatch(readFileSync(new URL(name, root), 'utf8'), /['"]\.\.\/(background|content|page|popup|options)\//, name);
  }
});

// getConfig запоминает файл сборки при первом чтении, поэтому подмена — в отдельном экземпляре модуля.
test('log_level из файла сборки действует, пока в хранилище своего нет', async t => {
  const lines = listen(t);
  delete data[STORAGE_KEYS.CONFIG];
  baked = { log_level: 'info' };
  const { getConfig } = await import('../../src/background/config.js?baked');
  await logEvent({ event: 'ready' }, local, getConfig);
  assert.deepEqual(lines.map(([, { event }]) => event), ['ready']);
});
