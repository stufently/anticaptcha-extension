import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as constants from '../../src/shared/constants.js';
import {
  DEFAULTS, isAllowedHost, normalizeBaseUrl, resolveConfig, validateConfig,
} from '../../src/shared/config.js';
import pkg from '../../package.json' with { type: 'json' };

const local = {
  data: {},
  async get() { return structuredClone(this.data); },
  async set(patch) { Object.assign(this.data, patch); },
};
globalThis.chrome = { runtime: { getManifest: () => pkg }, storage: { local } };
const { logEvent, redact } = await import('../../src/shared/log.js');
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
  assert.equal(messages.length, 13);
  assert.equal(new Set(messages).size, messages.length);
  assert.deepEqual(Object.values(constants.TASK_TYPES).sort(), Object.keys(DEFAULTS.types).sort());
});

test('content only marks installation and manifest version', async t => {
  const dom = new JSDOM('<html></html>');
  globalThis.document = dom.window.document;
  t.after(() => {
    delete globalThis.document;
    dom.window.close();
  });
  await import('../../src/content/content.js');
  const root = dom.window.document.documentElement;
  assert.deepEqual(root.getAttributeNames(), ['data-anticaptcha', 'data-anticaptcha-version']);
  assert.equal(root.dataset.anticaptcha, '1');
  assert.equal(root.dataset.anticaptchaVersion, pkg.version);
});

test('router restricts config access to extension UI and never returns keys', async t => {
  let listener;
  const { runtime } = globalThis.chrome;
  runtime.id = 'test';
  runtime.getURL = path => 'chrome-extension://test/' + path;
  runtime.onMessage = { addListener: fn => { listener = fn; } };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, runtime.getURL(constants.BAKED_PATH));
    return { json: async () => ({ ...valid, auto_submit: false }) };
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
  assert.ok(!JSON.stringify(result).includes(valid.api_key));
  const update = { ...message, type: constants.MSG.SET_CONFIG, payload: { api_base_url: 'https://example.com/' } };
  assert.ok((await request(update)).ok);
  assert.deepEqual(local.data.config, { api_base_url: 'https://example.com' });
  assert.equal((await request(message)).api_base_url, 'https://example.com');
});
