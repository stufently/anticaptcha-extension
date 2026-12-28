// Ключ в файле сборки с пробелами: фон, экран настроек и клиент API обязаны видеть одно значение.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MSG, PROTOCOL_VERSION } from '../../src/shared/constants.js';

test('ключ с пробелами из файла сборки: наружу не уходит и в адресе сервиса узнаётся', async t => {
  const secret = crypto.randomUUID();
  let receive;
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: path => `chrome-extension://ext/${path}`, onMessage: { addListener: fn => { receive = fn; } } },
    storage: { local: { get: async () => ({}) } },
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ api_key: `  ${secret}\n`, api_base_url: `https://anticaptcha.example.com/${secret}` }));
  const { registerHandlers } = await import('../../src/background/messages.js');
  registerHandlers();
  const reply = await new Promise(resolve => {
    receive({ v: PROTOCOL_VERSION, type: MSG.GET_CONFIG }, { id: 'ext', url: 'chrome-extension://ext/options.html' }, resolve);
  });
  assert.deepEqual([reply.ok, reply.hasKey, reply.api_base_url], [true, true, '']);
  assert.ok(!JSON.stringify(reply).includes(secret));
});
