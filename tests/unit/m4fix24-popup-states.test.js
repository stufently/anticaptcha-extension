// Popup показывает состояние задачи словами из локали, а не значением STATE.
import { LOCALES, messagesOf, useLocale } from './i18n-stub.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { POPUP_ID, STATE } from '../../src/shared/constants.js';

// ABANDONED отсеивает renderState(). IDLE бывает только у виджета в content, а DETECTED очередь меняет
// на QUEUED до того, как задача попадёт в снимок. Новое состояние окажется в проверке само.
const NOT_SHOWN = new Set([STATE.ABANDONED, STATE.IDLE, STATE.DETECTED]);
const shown = Object.values(STATE).filter(state => !NOT_SHOWN.has(state));
const html = readFileSync(new URL('../../src/popup/popup.html', import.meta.url), 'utf8');

for (const locale of LOCALES) {
  test(`popup (${locale}): каждое состояние задачи подписано текстом локали`, async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    useLocale(locale);
    const { window } = new JSDOM(html);
    Object.assign(globalThis, { window, document: window.document });
    const tasks = [...shown, STATE.ABANDONED].map(state => ({ tabId: 4, type: 'hcaptcha', state, attempts: 1 }));
    const reply = { ok: true, snapshot: { tasks },
      config: { api_base_url: 'https://anticaptcha.example.com', hasKey: true } };
    Object.assign(globalThis.chrome, { tabs: { query: async () => [] },
      runtime: { getManifest: () => ({ name: 'x', version: '1' }), sendMessage: async () => reply } });
    await import(`../../src/popup/index.js?states=${locale}`); // подписи читаются при загрузке модуля
    t.after(() => window.dispatchEvent(new window.Event('pagehide')));
    for (let step = 0; step < 5; step += 1) await turn();

    const labels = [...window.document.querySelectorAll(`#${POPUP_ID.TASKS} > li`)]
      .map(row => row.textContent.split(' · ')[1]);
    const catalog = messagesOf(locale);
    assert.deepEqual(labels, shown.map(state => catalog[`outcome_${state}`]?.message ?? `нет перевода: ${state}`));
    assert.equal(new Set(labels).size, shown.length, 'подписи различимы');
  });
}
