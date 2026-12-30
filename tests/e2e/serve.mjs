// Сервер фикстур отдельным процессом: один на воркер Playwright.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ROOT } from './paths.mjs';

// Сервис отвергает неразрешимые имена (docs/API.md), поэтому captcha-fixture.invalid
// не годится. На настоящий example.com запросы не уходят: в Chromium адрес подменяет правило
// host-resolver-rules, в Firefox — /etc/hosts контейнера (tools/e2e.mjs), а воркер сервиса в
// render_mode=widget страницу не грузит. Константа здесь: обёртке Playwright не нужен.
export const FIXTURE_HOST = 'example.com';

const SERVER_TIMEOUT_MS = 10_000;

export async function serveFixtures(port = 0) {
  const child = spawn(process.execPath, [join(ROOT, 'tools/fixture-server.mjs'), String(port)],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const stop = () => { child.kill(); };
  try {
    // При порте 0 его выбирает ядро: сервер печатает адрес, когда уже слушает.
    const actual = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Сервер фикстур не ответил вовремя')), SERVER_TIMEOUT_MS);
      createInterface({ input: child.stdout }).on('line', line => {
        const match = /:(\d+)\/$/.exec(line);
        if (!match) return;
        clearTimeout(timer);
        resolve(Number(match[1]));
      });
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Сервер фикстур завершился с кодом ${code}`));
      });
    });
    const response = await fetch(`http://127.0.0.1:${actual}/no-captcha.html`);
    if (!response.ok) throw new Error(`Сервер фикстур ответил ${response.status}`);
    return { port: actual, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
