import { useLocale } from './i18n-stub.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MSG, STATE, TASK_TYPES, TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const runtime = { getManifest: () => ({ name: 'Anticaptcha', version: '0.1.0' }) };
Object.assign(globalThis.chrome, { runtime, tabs: { query: async () => [{ id: 4, url: 'https://page.example/' }] } });
const { renderState } = await import('../../src/popup/state-view.js');

const snapshot = { tasks: [{ state: STATE.QUEUED, token: 'private' },
  { state: STATE.FAILED, error: REASON.CONFIG }, { state: STATE.INJECTED_WITH_ERROR, error: 'callback_threw' },
  { state: STATE.ABANDONED }] };
const config = { max_wait_s: 555, types: { [TASK_TYPES.RECAPTCHA_V3]: true } };

for (const [locale, summary, error, threw, hints, noKey] of [
  ['ru', /очереди: 1\. Всего: 3/, REASON.CONFIG, 'Токен вписан, но колбэк страницы завершился ошибкой.',
    [/ключ/, /555/, /recaptcha_v3 — экспериментально.*отклонить/, /yandex_smartcaptcha — выключено.*отклонить/,
      /slider и cloudflare_managed не поддерживаются/], /ключ API/],
  ['en', /Queued: 1\. Total: 3/, 'Enter the service URL and the API key.',
    'The token was entered, but the page callback threw an error.',
    [/API key/, /555/, /recaptcha_v3 — experimental.*reject/, /yandex_smartcaptcha — disabled.*reject/,
      /slider and cloudflare_managed are not supported/], /API key/],
]) {
  test(`popup (${locale}): очередь, причина на языке браузера и честные ограничения`, () => {
    useLocale(locale);
    const view = renderState(snapshot, config);
    assert.match(view.summary, summary);
    assert.deepEqual(view.rows.map(row => row.error), [undefined, error, threw]);
    const off = { ...config, image_fetch: 'off' };
    assert.deepEqual([view, renderState(snapshot, off)].map(({ hints: list }) => list.some(hint => /image_fetch = off/.test(hint))),
      [false, true]);
    assert.doesNotMatch(JSON.stringify(view), /private/);
    for (const pattern of hints) assert.ok(view.hints.some(hint => pattern.test(hint)), String(pattern));
    assert.doesNotMatch(renderState(snapshot, { hasKey: true }).hints.join(' '), noKey);
  });
}

const settle = () => new Promise(resolve => setImmediate(resolve));
let opened = 0;
async function openPopup(t, send) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  useLocale('en');
  const win = new JSDOM(readFileSync(new URL('../../src/popup/popup.html', import.meta.url), 'utf8')).window;
  Object.assign(globalThis, { window: win, document: win.document });
  runtime.sendMessage = send;
  await import(`../../src/popup/index.js?open=${opened += 1}`);
  t.after(() => win.dispatchEvent(new win.Event('pagehide')));
  await settle();
  return win;
}

test('popup: отказ «Решить сейчас» виден и переживает обновление состояния', async t => {
  let reply;
  const win = await openPopup(t, async ({ type }) => {
    if (type === MSG.SOLVE_REQUEST) return reply();
    return { ok: true, config: { api_base_url: 'https://anticaptcha.example.com', hasKey: true },
      snapshot: { tasks: [{ tabId: 4, type: 'hcaptcha', state: STATE.POLLING, attempts: 1 }] } };
  });
  const shown = () => {
    const node = win.document.querySelector('[role="alert"]');
    return node && !node.hidden ? node.textContent : '';
  };
  assert.equal(shown(), '');
  for (const [name, answer, expected] of [
    ['нет content-скрипта', () => ({ ok: false, error: REASON.NO_CONTENT }), /script is not on the page/],
    ['хост исключён', () => ({ ok: false, error: REASON.HOST_EXCLUDED }), /host/i],
    ['вкладка закрыта', () => ({ ok: false, error: REASON.TAB_CLOSED }), /tab/i],
    ['фон не ответил', () => { throw new Error('no receiver'); }, /background/i],
    ['принято', () => ({ ok: true }), /^$/],
  ]) {
    reply = answer;
    win.document.getElementById('solve-now').click();
    await settle();
    t.mock.timers.tick(TIMING.POPUP_REFRESH_MS);
    await settle();
    assert.match(shown(), expected, name);
    assert.doesNotMatch(shown(), /[а-яё]/i, `${name}: причина переведена`);
    assert.equal(win.document.getElementById('solve-now').disabled, false, name);
  }
});

const state = blocked => ({ ok: true, snapshot: { tasks: [] },
  config: { api_base_url: 'https://anticaptcha.example.com', hasKey: true,
    host_blocklist: blocked ? ['page.example'] : [] } });

test('popup: переключатель ждёт первого состояния и закрывается при ошибке', async t => {
  const read = Promise.withResolvers();
  let result = read.promise;
  const win = await openPopup(t, () => result);
  const button = win.document.getElementById('toggle-host');
  assert.equal(button.disabled, true);
  read.resolve(state(true));
  await settle();
  assert.equal(button.disabled, false);
  result = { ok: false };
  t.mock.timers.tick(TIMING.POPUP_REFRESH_MS);
  await settle();
  assert.equal(button.disabled, true);
});

test('popup: повторный клик ждёт подтверждения блокировки', async t => {
  const read = Promise.withResolvers();
  const sent = [];
  const win = await openPopup(t, ({ type, payload }) => {
    if (type === MSG.GET_STATE) return sent.length ? read.promise : state(false);
    sent.push(payload.block);
    return { ok: true };
  });
  const button = win.document.getElementById('toggle-host');
  button.click();
  await settle();
  button.click();
  assert.deepEqual(sent, [true]);
  read.resolve(state(true));
  await settle();
  button.click();
  await settle();
  assert.deepEqual(sent, [true, false]);
});

test('popup: отказ TOGGLE_HOST виден после обновления', async t => {
  const win = await openPopup(t, ({ type }) => type === MSG.GET_STATE ? state(false) : { ok: false });
  win.document.getElementById('toggle-host').click();
  await settle();
  const alert = win.document.getElementById('refusal');
  assert.equal(alert.hidden, false);
  assert.match(alert.textContent, /could not save/i);
});

test('popup: поздний GET_STATE не откатывает список и кнопку', async t => {
  const old = Promise.withResolvers();
  const replies = [state(false), old.promise, state(true)];
  const win = await openPopup(t, () => replies.shift());
  t.mock.timers.tick(2 * TIMING.POPUP_REFRESH_MS);
  await settle();
  const before = win.document.body.textContent;
  old.resolve({ ...state(false), snapshot });
  await settle();
  assert.equal(win.document.body.textContent, before);
  assert.match(win.document.getElementById('toggle-host').textContent, /turn on/i);
});
