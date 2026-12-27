import assert from 'node:assert/strict';
import test from 'node:test';
import { MSG, PROTOCOL_VERSION, STORAGE_KEYS } from '../../src/shared/constants.js';

test('background configuration boundaries', async t => {
  let receive;
  const runtime = {
    id: 'test',
    getURL: path => 'chrome-extension://test/' + path,
    onMessage: { addListener(fn) { receive = fn; } },
  };
  const secret = crypto.randomUUID();
  const config = { api_key: secret, api_base_url: 'https://example.invalid' };
  const local = { get: async () => ({ [STORAGE_KEYS.CONFIG]: config }) };
  const previous = globalThis.chrome;
  t.after(() => {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  });
  globalThis.chrome = { runtime, storage: { local } };
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const { registerHandlers } = await import('../../src/background/messages.js');
  registerHandlers({ queue: { snapshot: () => ({ tasks: [] }) }, apiClient: { health: async () => ({ ok: true }) } });
  const popup = { id: runtime.id, url: runtime.getURL('popup.html') };
  const options = { id: runtime.id, url: runtime.getURL('options.html') };
  const envelope = type => ({ v: PROTOCOL_VERSION, type, payload: {} });
  // get-state отдаёт снимок очереди, а настройки лежат в его config; get-config
  // плоский. Публичную часть и проверяем на отсутствие ключа.
  const publicPart = response => response.config ?? response;
  await t.test('reject foreign sender and unauthorized settings access', () => {
    assert.equal(receive(envelope(MSG.GET_STATE), { ...popup, id: 'other' }, assert.fail), false);
    assert.equal(receive(envelope(MSG.SET_CONFIG), popup, assert.fail), false);
    assert.equal(receive(envelope(MSG.GET_CONFIG), popup, assert.fail), false);
  });
  for (const [type, sender] of [[MSG.GET_STATE, popup], [MSG.GET_CONFIG, options]]) {
    await t.test(type + ' omits credentials', async () => {
      const read = () => new Promise(resolve => {
        assert.equal(receive(envelope(type), sender, resolve), true);
      });
      config.api_base_url = 'https://example.invalid';
      const response = await read();
      assert.equal(publicPart(response).hasKey, true);
      assert.equal(publicPart(response).api_base_url, config.api_base_url);
      assert.equal(JSON.stringify(response).includes(secret), false);
      for (const suffix of [secret, secret.replace('-', '%2D'), '%ZZ']) {
        config.api_base_url = 'https://example.invalid/' + suffix;
        const hidden = await read();
        assert.equal(publicPart(hidden).api_base_url, '');
        assert.equal(JSON.stringify(hidden).includes(secret), false);
      }
    });
  }
});
