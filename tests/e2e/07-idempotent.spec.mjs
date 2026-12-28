/* global document, history -- код внутри evaluate выполняется в браузере */
import { expectHeld, expectInjected, expectTasks, FIELD } from './assertions.mjs';
import { expect, LIVE, QUIET_MS, SKIP_REASON, taskIdOf, test, waitForState } from './helpers.mjs';
import { readWidget } from './safe.mjs';

test.skip(!LIVE, SKIP_REASON);

const TYPE = 'turnstile';
const SOLVING = ['submitted', 'polling'];

// Мутация DOM будит наблюдатель, pushState — пересканирование по SPA-навигации.
// Узел добавляется в конец body: путь до виджета, а с ним и uid, не меняется.
// Пауза фиксированная: признака «пересканировал и ничего не нашёл» расширение не выставляет.
async function provokeRescan(page, step) {
  await page.evaluate(value => {
    document.body.append(document.createElement('p'));
    history.pushState({}, '', `?step=${value}`);
  }, step);
  await page.waitForTimeout(QUIET_MS);
}

test('пересканирование и SPA-переход не создают вторую задачу', async ({ open }) => {
  // Готовое решение стенд придерживает: иначе быстрый сервис закончил бы задачу до пересканирования.
  const stand = await open('turnstile.html', { auto_submit: false }, { withhold: true });
  const { page, service } = stand;
  const widget = await waitForState(page, { type: TYPE, state: SOLVING });
  const taskId = await taskIdOf(widget); // до первого пересканирования: оно тоже могло бы сменить задачу

  await provokeRescan(page, 1);
  expect(SOLVING, 'задача ещё решается').toContain((await readWidget(widget)).state);
  service.release();
  await waitForState(page, { type: TYPE, state: 'injected' });
  expect(await taskIdOf(widget), 'задача виджета прежняя').toBe(taskId);
  expectTasks(stand, [taskId]);

  await provokeRescan(page, 2); // ответ уже в поле
  // Поле, колбэк, состояние, номер, события, POST и фон — после пересканирования.
  await expectHeld(stand, await expectInjected(page, widget, { fieldName: FIELD[TYPE] }));
});
