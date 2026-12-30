/* global getComputedStyle -- код внутри evaluate выполняется в браузере */
import { DOM_ATTR, HTTP_STATUS } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { eventually, expect, FAKE_KEY, LIVE, QUIET_MS, test, waitForState } from './helpers.mjs';
import { ABSENT, readWidget, safePageStatus, UNEXPECTED } from './safe.mjs';

const MAX_WAIT_S = 60;
// Дольше самой длинной паузы перед повтором (429 — 10 с, SPEC §7.2): повтор после отказа успел бы уйти.
const NO_RETRY_MS = 10_000 + QUIET_MS;

// Сравниваем в браузере: имя анимации и прочие строки CSS принадлежат странице и в отчёт не идут.
const indicatorOf = widget => widget.evaluate(node => {
  const { content, animationName, position, pointerEvents, zIndex } = getComputedStyle(node, '::after');
  return {
    shown: content !== 'none', still: animationName === 'none', spinning: animationName === 'anticaptcha-spin',
    overlay: position === 'absolute' && pointerEvents === 'none' && zIndex === '2147483646',
  };
});
const showState = (widget, state) =>
  widget.evaluate((node, [name, value]) => node.setAttribute(name, value), [DOM_ATTR.STATE, state]);

test('битый ключ: failed в пределах max_wait_s, страница не висит в working', async ({ open }) => {
  const { page, service, submits, background } = await open('turnstile.html', {
    api_key: FAKE_KEY, max_wait_s: MAX_WAIT_S,
  });
  const widget = await waitForState(page, { type: 'turnstile', state: 'failed' });
  // От первого запроса: запуск браузера и загрузка страницы в срок задачи не входят.
  expect((Date.now() - service.attempts[0].startedAt) / 1000, 'секунд до failed').toBeLessThanOrEqual(MAX_WAIT_S);

  const { cause } = await readWidget(widget);
  // Без живого сервиса адрес-заглушка не отвечает: отказ сетевой, но причина всё равно из словаря.
  if (LIVE) expect(cause).toBe(REASON.UNAUTHORIZED);
  else expect([ABSENT, UNEXPECTED].includes(cause), 'причина из словаря').toBe(false);
  await eventually(async () => safePageStatus(await page.locator('html')
    .evaluate((node, name) => node.getAttribute(name), DOM_ATTR.STATUS)), 'статус страницы').toBe('failed');

  await page.waitForTimeout(NO_RETRY_MS);
  // До ручной смены состояния ниже: после неё настоящий отказ уже не виден.
  expect((await readWidget(widget)).state, 'отказ окончательный').toBe('failed');
  // SPEC §14.2 №7: после отказа индикатор виден, но не крутится.
  expect(await indicatorOf(widget)).toEqual({ shown: true, still: true, spinning: false, overlay: true });
  // Контроль: в работе он крутился бы, значит still выше — не отсутствие стилей.
  await showState(widget, 'polling');
  expect((await indicatorOf(widget)).spinning, 'в работе индикатор крутится').toBe(true);

  expect(service.created.length, 'задач не создано').toBe(0);
  expect(submits.length, 'форма не отправлена').toBe(0);
  if (LIVE) {
    expect(service.attempts.map(({ status }) => status), '401 не повторяем').toEqual([HTTP_STATUS.UNAUTHORIZED]);
  }

  // Последним: вкладка со страницей перестаёт быть активной.
  const popup = await background();
  await eventually(() => popup.showsFailure('turnstile', cause), 'popup показал отказ и его причину').toBe(true);
});

test('show_indicator=false: значка нет ни в одном состоянии', async ({ open }) => {
  // Тип выключен: отказ приходит до сети, живому сервису запрос не нужен.
  const { page, service } = await open('turnstile.html', { show_indicator: false, types: { turnstile: false } });
  const widget = await waitForState(page, { type: 'turnstile', state: 'failed' });
  for (const state of ['failed', 'polling', 'solved']) {
    await showState(widget, state);
    expect((await indicatorOf(widget)).shown, state).toBe(false);
  }
  expect(service.calls.length, 'запросов к сервису нет').toBe(0);
});
