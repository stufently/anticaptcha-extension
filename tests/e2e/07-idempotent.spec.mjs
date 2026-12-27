/* global document, history -- код внутри evaluate выполняется в браузере */
import { expect, LIVE, QUIET_MS, SKIP_REASON, taskIdOf, test, waitForState } from './helpers.mjs';

test.skip(!LIVE, SKIP_REASON);

// Мутация DOM будит наблюдатель, pushState — пересканирование по SPA-навигации.
// Узел добавляется в конец body: путь до виджета, а с ним и uid, не меняется.
async function provokeRescan(page, step) {
  await page.evaluate(value => {
    document.body.append(document.createElement('p'));
    history.pushState({}, '', `?step=${value}`);
  }, step);
  await page.waitForTimeout(QUIET_MS);
}

test('пересканирование и SPA-переход не создают вторую задачу', async ({ open }) => {
  const { page, service } = await open('turnstile.html', { auto_submit: false });
  const active = ['submitted', 'polling', 'injected', 'solved'];
  const widget = await waitForState(page, { type: 'turnstile', state: active });
  await provokeRescan(page, 1);

  await waitForState(page, { type: 'turnstile', state: ['injected', 'solved'] });
  const taskId = await taskIdOf(widget);
  await provokeRescan(page, 2);

  expect(await taskIdOf(widget), 'задача виджета прежняя').toBe(taskId);
  expect(service.taskIds, 'ровно одна задача').toEqual([taskId]);
});
