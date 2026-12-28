// Счётчик снимков при перезапуске MV3-воркера. Каждое поколение — отдельный JS-контекст, общего у
// них только storage.session и адресат сообщений расширения.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { StandError, watchCaptures } from '../e2e/captures.mjs';

function extension(t) {
  const session = {}; // переживает перезапуск, как в браузере
  let realm;
  let listeners;
  let timers = [];
  function boot() {
    timers.forEach(clearInterval);
    timers = [];
    listeners = [];
    realm = createContext({
      setInterval: (...args) => { timers.push(setInterval(...args)); },
      chrome: {
        // Chrome отказывает в снимке обычным отказом Promise.
        tabs: { captureVisibleTab: async refuse => { if (refuse) throw new Error('отказ'); return 'data:image/png;base64,'; } },
        storage: { session: { set: async values => { Object.assign(session, values); }, get: async () => ({ ...session }) } },
        runtime: { getPlatformInfo() {}, onMessage: { addListener: fn => listeners.push(fn) } },
      },
    });
    listeners.push(() => false); // слушатель самого расширения: чужое сообщение он не берёт
  }
  boot();
  t.after(() => timers.forEach(clearInterval));
  const inRealm = context => async (fn, arg) => runInContext(`(${fn})`, context)(arg);
  // Playwright держит один объект Worker на все поколения: evaluate идёт в текущий контекст.
  const worker = { evaluate: (fn, arg) => inRealm(realm)(fn, arg) };
  const popup = { evaluate: inRealm(createContext({ chrome: { runtime: { sendMessage: async message => {
    let reply;
    for (const listener of listeners) listener(message, {}, value => { reply ??= value; }); // побеждает первый ответ, как в Chrome
    return reply;
  } } } })) };
  return { boot, worker, popup, shoot: (refuse = false) => runInContext(`chrome.tabs.captureVisibleTab(${refuse})`, realm),
    unwrap: () => runInContext('chrome.tabs.captureVisibleTab = async () => "data:"', realm) };
}
const READ_MS = 300; // потерянный ответ ждём недолго

test('попытка и полученный снимок считаются раздельно, сам вызов остаётся настоящим', async t => {
  const { worker, popup, shoot } = extension(t);
  const read = await watchCaptures(worker);
  assert.deepEqual(await read(popup), { attempts: 0, taken: 0 });
  assert.equal(await shoot(), 'data:image/png;base64,');
  await assert.rejects(shoot(true), /отказ/);
  assert.deepEqual(await read(popup), { attempts: 2, taken: 1 });
});

test('временный сбой связи переживаем, и счёт от повторной установки не удваивается', async t => {
  const { worker, popup, shoot } = extension(t);
  const flaky = (target, { after }) => {
    let failed = false;
    return { evaluate: async (...args) => {
      const early = !failed && !after;
      const result = early ? null : await target.evaluate(...args);
      if (failed) return result;
      failed = true;
      throw new Error('контекст не готов');
    } };
  };
  // after: установка прошла, а ответ на неё потерялся.
  const read = await watchCaptures(flaky(worker, { after: true }));
  await shoot();
  assert.deepEqual(await read(flaky(popup, { after: false })), { attempts: 1, taken: 1 });
});

test('потеря наблюдения — ошибка стенда, а не число', async t => {
  for (const [name, lose] of [
    ['воркер перезапущен и снимал', async ({ boot, shoot }) => { boot(); await shoot(); }],
    ['воркер перезапущен после снимка', async ({ boot, shoot }) => { await shoot(); boot(); }],
    ['в новом поколении стоит чужой счётчик', async ({ boot, worker }) => { boot(); await watchCaptures(worker); }],
    ['обёртку сняли', async ({ unwrap }) => unwrap()],
  ]) {
    await t.test(name, async sub => {
      const stand = extension(sub);
      const read = await watchCaptures(stand.worker, { readMs: READ_MS });
      await lose(stand);
      await assert.rejects(read(stand.popup), StandError);
    });
  }
});

test('API воркера так и не появился — ошибка стенда', async () => {
  await assert.rejects(watchCaptures({ evaluate: async () => false }, { readyMs: 0 }), StandError);
});
