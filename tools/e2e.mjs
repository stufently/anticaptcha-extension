// npm run e2e [-- аргументы playwright test]: браузерный прогон в docker-образе Playwright.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { allowedArgs } from '../tests/e2e/args.mjs';
import { leaks, scrub, secretsFrom } from '../tests/e2e/secrets.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const { ANTICAPTCHA_E2E, ANTICAPTCHA_URL, ANTICAPTCHA_KEY } = process.env;

function fail(message) {
  console.error(`e2e: ${message}`);
  process.exit(1);
}

function knownSecrets() {
  try {
    return secretsFrom(process.env);
  } catch {
    return fail('ANTICAPTCHA_URL не похож на URL');
  }
}

// До docker и до проверки окружения: --output стёр бы чужой каталог раньше любой проверки в стенде.
function runnerArgs() {
  try {
    return allowedArgs(process.argv.slice(2));
  } catch (error) {
    return fail(error.message);
  }
}

function run(args) {
  if (!existsSync(`${ROOT}/dist/chrome/manifest.json`)) {
    fail('нет dist/chrome — сначала выполните npm run build');
  }
  // Ревизия Chromium в образе обязана совпадать с установленным пакетом.
  const { version } = JSON.parse(readFileSync(`${ROOT}/node_modules/playwright/package.json`, 'utf8'));
  const secrets = knownSecrets();
  let leaked = 0;
  // Сюда секрет дойти не должен: ошибки чистит сам стенд. Дошёл — маскируем и считаем прогон
  // проваленным: во внутренних отчётах Playwright он был уже без маски.
  const relay = (stream, print) => createInterface({ input: stream }).on('line', line => {
    if (leaks(line, secrets)) leaked += 1;
    print(scrub(line, secrets));
  });
  const child = spawn('docker', [
    'run', '--rm', '--init', '--ipc=host', '--network=host',
    '-u', `${process.getuid()}:${process.getgid()}`,
    // Без «=значение»: docker берёт их из окружения, и ключ не виден в списке процессов.
    '-e', 'ANTICAPTCHA_E2E', '-e', 'ANTICAPTCHA_URL', '-e', 'ANTICAPTCHA_KEY',
    '-e', 'HOME=/tmp', '-e', 'NPM_CONFIG_UPDATE_NOTIFIER=false',
    // Только чтение: всё, что пишет прогон, лежит в /tmp контейнера (tests/e2e/paths.mjs).
    '-v', `${ROOT}:/work:ro`, '-w', '/work',
    `mcr.microsoft.com/playwright:v${version}-jammy`,
    'npx', '--no-install', 'playwright', 'test', '--workers=1', ...args,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  relay(child.stdout, line => console.log(line));
  relay(child.stderr, line => console.error(line));
  child.on('error', error => fail(`docker не запустился (${error.code})`));
  child.on('close', code => {
    if (leaked) console.error(`e2e: секрет в выводе прогона, строк: ${leaked} (замаскированы)`);
    process.exitCode = code || (leaked ? 1 : 0);
  });
}

const args = runnerArgs();
if (ANTICAPTCHA_E2E !== '1' || !ANTICAPTCHA_URL || !ANTICAPTCHA_KEY) {
  console.log('skipped: нужны ANTICAPTCHA_E2E=1, ANTICAPTCHA_URL и ANTICAPTCHA_KEY живого сервиса');
} else {
  run(args);
}
