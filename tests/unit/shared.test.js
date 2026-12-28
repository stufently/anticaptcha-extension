import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import * as constants from '../../src/shared/constants.js';
import {
  cleanConfig, DEFAULTS, isAllowedHost, normalizeBaseUrl, parseHosts, parseOrigins, resolveConfig, validateConfig,
} from '../../src/shared/config.js';
import pkg from '../../package.json' with { type: 'json' };

const local = {
  data: {},
  async get() { return structuredClone(this.data); },
  async set(patch) { Object.assign(this.data, patch); },
};
globalThis.chrome = { runtime: { getManifest: () => pkg }, storage: { local } };
const { logEvent, redact } = await import('../../src/shared/log.js');
const { randomId } = await import('../../src/shared/browser-shim.js');
test.after(() => { delete globalThis.chrome; });

const valid = { api_base_url: 'https://anticaptcha.example.com', api_key: 'ac_' + '0'.repeat(32) };

test('defaults require both credentials and keep experimental features off', () => {
  assert.deepEqual(validateConfig().errors, ['api_base_url', 'api_key']);
  assert.equal(validateConfig({ ...valid, api_key: '  ' }).ok, false);
  assert.deepEqual(validateConfig(valid), { ok: true, errors: [], value: { ...DEFAULTS, ...valid } });
  assert.equal(DEFAULTS.types.recaptcha_v3, false);
  assert.equal(DEFAULTS.types.yandex_smartcaptcha, false);
  assert.equal(DEFAULTS.page_control, false);
  assert.equal(DEFAULTS.send_full_url, false);
});

for (const [field, min, max] of [
  ['max_wait_s', 30, 1800], ['max_attempts', 1, 5], ['submit_delay_ms', 0, 5000],
]) {
  test(field + ' accepts inclusive integer range', () => {
    const accepts = value => validateConfig({ ...valid, [field]: value }).ok;
    for (const value of [min, max]) assert.ok(accepts(value));
    for (const value of [min - 1, max + 1, min + 0.1, String(min)]) assert.ok(!accepts(value));
  });
}

test('invalid flags, enums, types and lists are rejected', () => {
  for (const patch of [
    { enabled: 1 }, { render_mode: 'other' }, { log_level: 'debug' },
    { types: { slider: true } }, { types: { hcaptcha: 0 } }, { types: [] },
    { host_allowlist: [false] }, { host_blocklist: 'a' },
  ]) assert.equal(validateConfig({ ...valid, ...patch }).ok, false);
});

test('image_fetch: по умолчанию только origin страницы, список — точные origins', () => {
  assert.deepEqual([DEFAULTS.image_fetch, DEFAULTS.image_fetch_origins], ['same_origin', []]);
  const accepts = patch => validateConfig({ ...valid, ...patch }).ok;
  for (const image_fetch of ['off', 'same_origin', 'allowlist']) assert.ok(accepts({ image_fetch }), image_fetch);
  for (const image_fetch of ['', 'any', true, null]) assert.ok(!accepts({ image_fetch }), String(image_fetch));
  assert.ok(accepts({ image_fetch_origins: ['https://img.example.com', 'http://img.example.com:8080'] }));
  for (const origin of ['https://*.example.com', 'https://img.example.com/', 'https://img.example.com/a.png', 'img.example.com',
    'https://img.example.com:443', 'https://user@img.example.com', 'ftp://img.example.com', '*', '', 1, null]) {
    assert.ok(!accepts({ image_fetch_origins: [origin] }), String(origin));
  }
});

test('список origins из настроек: по одному в строке, ошибка — null, а не молчаливый пропуск', () => {
  assert.deepEqual(parseOrigins(''), []);
  assert.deepEqual(parseOrigins(' https://IMG.example.com/\nhttp://b.example.com:8080\n\nhttps://img.example.com'),
    ['https://img.example.com', 'http://b.example.com:8080']);
  // Сравниваем потом с origin картинки, поэтому храним ровно тот вид, что даёт браузер.
  assert.deepEqual(parseOrigins('https://картинки.рф https://img.example.com:443/ http://img.example.com:80 https://img.example.com:8443'),
    ['https://xn--80aqafcrtq.xn--p1ai', 'https://img.example.com', 'http://img.example.com', 'https://img.example.com:8443']);
  for (const bad of ['https://*.example.com', 'https://%2A.example.com', 'img.example.com', 'https://img.example.com/x', 'https://a.example.com bad',
    'https://user@img.example.com', 'https://img.example.com?', 'https://img.example.com/#', 'https:img.example.com', 'ftp://img.example.com', 'https://']) {
    assert.equal(parseOrigins(bad), null, bad);
  }
});

test('список хостов: хранится вид, который даёт браузер, прочее — ошибка', () => {
  assert.deepEqual(parseHosts(' B.Example.com, *.пример.рф\n\nb.example.com'), ['b.example.com', '*.xn--e1afmkfd.xn--p1ai']);
  for (const bad of ['https://example.com', 'example.com/login', 'example.com:8080', 'a.*.example.com', '*', 'user@example.com']) {
    assert.equal(parseHosts(bad), null, bad);
    for (const key of ['host_allowlist', 'host_blocklist']) {
      assert.deepEqual(validateConfig({ ...valid, [key]: [bad] }).errors, [key], bad);
    }
  }
  assert.ok(validateConfig({ ...valid, host_allowlist: ['*.example.com', 'example.org'] }).ok);
  assert.ok(!validateConfig({ ...valid, host_allowlist: ['пример.рф'] }).ok, 'с hostname страницы сравниваем строкой');
});

// Файл сборки правят руками, и схема его не проверяла: одно битое поле запирало экран настроек.
test('baked-конфиг: значения нормализуются, битое поле не мешает остальным', () => {
  const baked = patch => resolveConfig(undefined, { ...valid, ...patch });
  for (const [name, patch, expected] of [
    ['origins строкой', { image_fetch_origins: 'https://img.example.com/, https://b.example.com' },
      { image_fetch_origins: ['https://img.example.com', 'https://b.example.com'] }],
    ['origin со слешем', { image_fetch_origins: ['https://img.example.com/'] }, { image_fetch_origins: ['https://img.example.com'] }],
    ['негодный origin среди годных', { image_fetch_origins: ['https://*.example.com', 1, 'https://img.example.com'] },
      { image_fetch_origins: ['https://img.example.com'] }],
    ['хосты строкой', { host_blocklist: 'a.example.com' }, { host_blocklist: ['a.example.com'] }],
    ['хосты в ином виде', { host_allowlist: ['Пример.рф', '*.B.example.com'] },
      { host_allowlist: ['xn--e1afmkfd.xn--p1ai', '*.b.example.com'], enabled: true }],
    ['адрес вместо хоста', { host_allowlist: ['https://a.example.com'] }, { host_allowlist: [], enabled: false }],
    ['ключ с пробелами', { api_key: ` ${valid.api_key}\n` }, { api_key: valid.api_key }],
    ['число вне диапазона', { max_wait_s: 5 }, { max_wait_s: 180 }],
    ['неизвестный режим', { image_fetch: 'any' }, { image_fetch: 'same_origin' }],
    ['типы', { types: { hcaptcha: false, turnstile: 'no', slider: true } }, { types: { ...DEFAULTS.types, hcaptcha: false } }],
    ['адрес со слешем', { api_base_url: `${valid.api_base_url}/` }, { api_base_url: valid.api_base_url }],
    // Список «только эти сайты» прочитать нельзя: решать на всех вместо них — тратить чужие кредиты.
    ['негодный белый список', { host_allowlist: [false] }, { host_allowlist: [], enabled: false }],
    ['пустой белый список', { host_allowlist: [] }, { host_allowlist: [], enabled: true }],
  ]) {
    const config = baked(patch);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(config[key], value, name);
    assert.deepEqual(validateConfig(config).errors, [], `${name}: форма сохраняется`);
  }
  assert.equal(resolveConfig(undefined, { api_key: 1, api_base_url: 'http://example.com' }).api_base_url, '', 'негодный адрес — как незаданный');
});

// Кредиты тратятся на каждом сайте, поэтому сохранённое «включено» нечитаемый белый список не отменяет.
test('битый белый список сборки: решаем, только если пользователь сохранил свой', () => {
  const broken = { host_allowlist: [null] };
  const own = ['a.example.com'];
  for (const [name, stored, baked, enabled, list] of [
    ['сохранено «включено»', { enabled: true }, broken, false, []],
    ['сохранён пустой список', { enabled: true, host_allowlist: [] }, broken, false, []],
    ['сохранён свой список', { enabled: true, host_allowlist: own }, broken, true, own],
    ['свой список, рубильник не трогали', { host_allowlist: own }, broken, true, own],
    ['свой список, выключено в сборке', { host_allowlist: own }, { ...broken, enabled: false }, false, own],
    ['свой список, выключено пользователем', { enabled: false, host_allowlist: own }, broken, false, own],
    ['список сборки цел', { enabled: true }, { host_allowlist: own }, true, own],
    ['списка в сборке нет', { enabled: true }, {}, true, []],
  ]) {
    const config = resolveConfig(stored, baked);
    assert.deepEqual([config.enabled, config.host_allowlist], [enabled, list], name);
  }
});

test('очистка готового конфига: негодное поле — умолчание, остальное на месте', () => {
  assert.deepEqual(cleanConfig({ ok: true, max_wait_s: 'x', max_attempts: 3, host_blocklist: [7] }), { ...DEFAULTS, max_attempts: 3 });
});

test('randomId: случайный и на http-странице, где crypto.randomUUID нет', t => {
  assert.notEqual(randomId(), randomId());
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true });
  t.after(() => { delete globalThis.crypto.randomUUID; });
  assert.match(randomId(), /^[\da-f]{32}$/);
  assert.notEqual(randomId(), randomId());
});

test('storage overrides baked per key, including explicit false and empty values', () => {
  const result = resolveConfig(
    { api_key: '', enabled: false, types: { hcaptcha: false } },
    { ...valid, enabled: true, types: { turnstile: false } },
  );
  assert.equal(result.api_key, '');
  assert.equal(result.api_base_url, valid.api_base_url);
  assert.equal(result.enabled, false);
  assert.equal(result.types.hcaptcha, false);
  assert.equal(result.types.turnstile, false);
  assert.equal(result.max_wait_s, 180);
  assert.equal(DEFAULTS.types.hcaptcha, true);
});

test('normalize base path and restrict HTTP', () => {
  for (const url of [valid.api_base_url + '/api', 'http://localhost:9000', 'http://127.0.0.1']) {
    assert.equal(normalizeBaseUrl(url + '//'), url);
  }
  for (const url of ['http://example.com', 'http://localhost.example.com', 'ftp://localhost',
    'https://user@example.com', 'bad', valid.api_base_url + '?key=x', valid.api_base_url + '#x']) {
    assert.equal(normalizeBaseUrl(url), '');
  }
});

test('wildcards respect label boundaries and blocklist wins', () => {
  const config = { host_allowlist: ['*.example.com', 'example.org'], host_blocklist: ['no.example.com'] };
  assert.ok(isAllowedHost(DEFAULTS, 'example.net'));
  assert.ok(isAllowedHost(config, 'a.b.EXAMPLE.com'));
  assert.ok(isAllowedHost(config, 'example.org'));
  for (const host of ['example.com', 'badexample.com', 'no.example.com', 'a.example.org']) {
    assert.ok(!isAllowedHost(config, host));
  }
});

test('ring redacts before writing and keeps the last 50 concurrent events', async () => {
  const data = {};
  const local = {
    get: async () => structuredClone(data),
    set: async patch => Object.assign(data, patch),
  };
  const token = '12345678private';
  await Promise.all(Array.from({ length: 60 }, (_, taskId) => logEvent({
    event: 'ready', taskId, token, api_key: valid.api_key, detail: { token },
    url: 'https://example.com/test?secret=1#fragment',
  }, local)));
  const ring = data[constants.STORAGE_KEYS.LOG_RING];
  assert.equal(ring.length, 50);
  assert.equal(ring[0].taskId, 10);
  assert.equal(ring.at(-1).taskId, 59);
  assert.equal(ring[0].url, 'https://example.com/test');
  assert.equal(ring[0].token, '12345678…');
  for (const secret of [token, valid.api_key, 'secret', 'fragment']) {
    assert.ok(!JSON.stringify(data).includes(secret));
  }
  assert.ok(!redact({ token: 'short' }).token);
});

test('protocol constants are populated and unique', () => {
  for (const group of Object.values(constants)) {
    if (typeof group === 'object') assert.ok(Object.keys(group).length);
  }
  const messages = Object.values(constants.MSG);
  assert.equal(messages.length, 14);
  assert.equal(new Set(messages).size, messages.length);
  assert.deepEqual(Object.values(constants.TASK_TYPES).sort(), Object.keys(DEFAULTS.types).sort());
});

// Требование AGENTS.md. Разметка popup и options — своя, её селекторы сюда не входят.
test('селекторы, задержки и длины в логике — именованные константы', () => {
  const literals = [
    /\b(querySelector(All)?|closest|matches)\(\s*['"`][^$'"`]*['"`]\s*\)/, // селектор строкой
    /\bset(Timeout|Interval)\((?!.*TIMING\.).*,\s*\d+\)/, /\.slice\(0,\s*\d+\)/, /Attribute\([^)]*\)? *(===)?,? *'1'/,
    /\b(code|status) *[<>=]=*\s*\d{3}\b/,
  ];
  for (const dir of ['background', 'content', 'page']) {
    const root = new URL(`../../src/${dir}/`, import.meta.url);
    for (const name of readdirSync(root)) {
      readFileSync(new URL(name, root), 'utf8').split('\n').forEach((line, at) => {
        for (const literal of literals) assert.doesNotMatch(line, literal, `${dir}/${name}:${at + 1}`);
      });
    }
  }
});

test('DOM-контракт §10 задан именами атрибутов, а не литералами в коде', () => {
  assert.deepEqual(Object.values(constants.DOM_ATTR).sort(), [
    'data-anticaptcha', 'data-anticaptcha-error', 'data-anticaptcha-state', 'data-anticaptcha-status',
    'data-anticaptcha-submitted', 'data-anticaptcha-task', 'data-anticaptcha-version', 'data-anticaptcha-widget',
  ]);
});

test('router restricts config access to extension UI and never returns keys', async t => {
  let listener;
  const { runtime } = globalThis.chrome;
  runtime.id = 'test';
  runtime.getURL = path => 'chrome-extension://test/' + path;
  runtime.onMessage = { addListener: fn => { listener = fn; } };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, runtime.getURL(constants.BAKED_PATH));
    return { json: async () => ({ ...valid, auto_submit: false, image_fetch_origins: 'https://img.example.com/' }) };
  });
  const { registerHandlers } = await import('../../src/background/messages.js');
  registerHandlers();
  const options = { id: runtime.id, url: runtime.getURL('options.html') };
  const message = { v: constants.PROTOCOL_VERSION, type: constants.MSG.GET_CONFIG };
  assert.equal(listener(message, { ...options, url: 'https://example.com' }), false);
  assert.equal(listener({ ...message, type: 'other' }, options), false);
  const request = msg => new Promise(resolve => assert.equal(listener(msg, options, resolve), true));
  const result = await request(message);
  assert.ok(result.ok && result.hasKey);
  assert.deepEqual(result.image_fetch_origins, ['https://img.example.com'], 'экрану настроек — всегда список');
  assert.ok(!JSON.stringify(result).includes(valid.api_key));
  const update = { ...message, type: constants.MSG.SET_CONFIG, payload: { api_base_url: 'https://example.com/' } };
  assert.ok((await request(update)).ok);
  assert.deepEqual(local.data.config, { api_base_url: 'https://example.com' });
  assert.equal((await request(message)).api_base_url, 'https://example.com');
});
