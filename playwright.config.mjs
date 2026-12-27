import { defineConfig } from 'playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: 'tests/e2e/.tmp/results',
  globalSetup: './tests/e2e/global-setup.mjs',
  // Воркер сервиса один, очередь общая с рабочими клиентами: строго по одному тесту.
  // mode: 'serial' не ставим: он пропустил бы остаток файла после первого падения.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  // max_wait_s = 180 плюс запас на старт браузера и проверки.
  timeout: 240_000,
  // В трассах и снимках остались бы ключ и токены.
  use: { trace: 'off', video: 'off', screenshot: 'off' },
});
