import { expect, FAKE_KEY, LIVE, test, waitForState } from './helpers.mjs';

const MAX_WAIT_S = 60;

test('битый ключ: failed в пределах max_wait_s, страница не висит в working', async ({ open }) => {
  const started = Date.now();
  const { page, service, submits } = await open('turnstile.html', {
    api_key: FAKE_KEY, max_wait_s: MAX_WAIT_S,
  });
  const widget = await waitForState(page, { type: 'turnstile', state: 'failed' });
  expect((Date.now() - started) / 1000, 'секунд до failed').toBeLessThanOrEqual(MAX_WAIT_S);

  await expect(widget).toHaveAttribute('data-anticaptcha-error', /\S/);
  await expect(page.locator('html')).toHaveAttribute('data-anticaptcha-status', 'failed');
  expect(service.taskIds, 'задач не создано').toEqual([]);
  expect(submits.length, 'форма не отправлена').toBe(0);
  // Без живого сервиса адрес-заглушка не отвечает: failed будет сетевым, а не по 401.
  if (LIVE) {
    const created = service.calls.filter(({ method }) => method === 'POST');
    expect(created.map(({ status }) => status), '401 не повторяем').toEqual([401]);
  }
});
