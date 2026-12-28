import process from 'node:process';
import { defineConfig } from 'playwright/test';
import { assertOutputNotOverridden } from './tests/e2e/args.mjs';
import { openRunDir } from './tests/e2e/paths.mjs';

// Раннер читает конфиг до того, как очистить outputDir: позже отказывать бессмысленно.
assertOutputNotOverridden(process.argv);
// То же через окружение: путь last-run и файлы json/junit.
for (const name of Object.keys(process.env)) {
  if (/^PLAYWRIGHT_(?:LAST_RUN|JSON|JUNIT)_OUTPUT_/.test(name)) delete process.env[name];
}

// Каталог занят до того, как Playwright узнает outputDir: он очищает его раньше globalSetup.
const { results, report } = openRunDir();

// --reporter=html и blob иначе писали бы в рабочее дерево.
process.env.PLAYWRIGHT_HTML_OUTPUT_DIR = report;
process.env.PLAYWRIGHT_BLOB_OUTPUT_DIR = report;
// error-context.md без снимка страницы: в нём были бы значения полей. Сам файл Playwright создаёт
// при любой ошибке, её текст чистит фикстура cleanErrors (tests/e2e/helpers.mjs).
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: results,
  globalSetup: './tests/e2e/global-setup.mjs',
  // Воркер сервиса один, очередь общая с рабочими клиентами: строго по одному тесту.
  // mode: 'serial' не ставим: он пропустил бы остаток файла после первого падения.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  // Два решения по max_wait_s = 180 плюс ожидание навигации и окно тишины (assertions.mjs).
  timeout: 600_000,
  // В трассах и снимках остались бы ключ и токены.
  use: { trace: 'off', video: 'off', screenshot: 'off' },
});
