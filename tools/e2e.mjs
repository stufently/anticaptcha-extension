// npm run e2e [-- аргументы playwright test]: браузерный прогон в docker-образе Playwright.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const { ANTICAPTCHA_E2E, ANTICAPTCHA_URL, ANTICAPTCHA_KEY } = process.env;

function fail(message) {
  console.error(`e2e: ${message}`);
  process.exit(1);
}

// Ошибки браузера и сети могут назвать адрес сервиса: в вывод он попасть не должен.
function makeRedactor() {
  const secrets = [ANTICAPTCHA_KEY, ANTICAPTCHA_URL];
  try {
    secrets.push(new URL(ANTICAPTCHA_URL).host, new URL(ANTICAPTCHA_URL).hostname);
  } catch {
    fail('ANTICAPTCHA_URL не похож на URL');
  }
  return line => secrets.reduce((text, secret) => text.replaceAll(secret, '***'), line);
}

function run() {
  if (!existsSync(`${ROOT}/dist/chrome/manifest.json`)) {
    fail('нет dist/chrome — сначала выполните npm run build');
  }
  // Ревизия Chromium в образе обязана совпадать с установленным пакетом.
  const { version } = JSON.parse(readFileSync(`${ROOT}/node_modules/playwright/package.json`, 'utf8'));
  const redact = makeRedactor();
  const child = spawn('docker', [
    'run', '--rm', '--init', '--ipc=host', '--network=host',
    '-u', `${process.getuid()}:${process.getgid()}`,
    // Без «=значение»: docker берёт их из окружения, и ключ не виден в списке процессов.
    '-e', 'ANTICAPTCHA_E2E', '-e', 'ANTICAPTCHA_URL', '-e', 'ANTICAPTCHA_KEY',
    '-e', 'HOME=/tmp', '-e', 'NPM_CONFIG_UPDATE_NOTIFIER=false',
    '-v', `${ROOT}:/work`, '-w', '/work',
    `mcr.microsoft.com/playwright:v${version}-jammy`,
    'npx', '--no-install', 'playwright', 'test', '--workers=1', ...process.argv.slice(2),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  createInterface({ input: child.stdout }).on('line', line => console.log(redact(line)));
  createInterface({ input: child.stderr }).on('line', line => console.error(redact(line)));
  child.on('error', error => fail(`docker не запустился (${error.code})`));
  child.on('close', code => { process.exitCode = code ?? 1; });
}

if (ANTICAPTCHA_E2E !== '1' || !ANTICAPTCHA_URL || !ANTICAPTCHA_KEY) {
  console.log('skipped: нужны ANTICAPTCHA_E2E=1, ANTICAPTCHA_URL и ANTICAPTCHA_KEY живого сервиса');
} else {
  run();
}
