// npm run e2e [-- аргументы playwright test]: браузерный прогон в docker-образе Playwright.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { allowedArgs } from '../tests/e2e/args.mjs';
import { leaks, lineBreakFields, scrub, secretsFrom } from '../tests/e2e/secrets.mjs';
import { FIXTURE_HOST } from '../tests/e2e/serve.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUILDS = ['dist/chrome', 'dist/firefox'];
const SERVICE_PROTOCOLS = new Set(['http:', 'https:']);
const INVALID_URL = 'ANTICAPTCHA_URL не похож на URL';
const SIGNAL_EXIT_BASE = 128; // так код возврата после сигнала считает и shell
const { ANTICAPTCHA_E2E, ANTICAPTCHA_URL, ANTICAPTCHA_KEY } = process.env;

function fail(message) {
  console.error(`e2e: ${message}`);
  process.exit(1);
}

function knownSecrets() {
  const fields = lineBreakFields(process.env);
  if (fields) fail(`${fields.join(' и ')}: перевод строки внутри значения, построчный вывод не замаскировать`);
  try {
    const url = ANTICAPTCHA_URL.trim();
    if (url.includes(' ') || !SERVICE_PROTOCOLS.has(new URL(url).protocol)) return fail(INVALID_URL);
    return secretsFrom(process.env);
  } catch {
    return fail(INVALID_URL);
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
  const secrets = knownSecrets();
  // Обе и для прогона одной ветки: global-setup снимает копии обоих пакетов.
  if (!BUILDS.every(name => existsSync(`${ROOT}/${name}/manifest.json`))) {
    fail(`нужны обе сборки, ${BUILDS.join(' и ')} — сначала выполните npm run build`);
  }
  // Ревизия Chromium в образе обязана совпадать с установленным пакетом.
  const { version } = JSON.parse(readFileSync(`${ROOT}/node_modules/playwright/package.json`, 'utf8'));
  if (args.some(arg => leaks(arg, secrets))) fail('секрет в аргументах запуска');
  let leaked = 0;
  // Сюда секрет дойти не должен: ошибки чистит сам стенд. Дошёл — маскируем и считаем прогон
  // проваленным: во внутренних отчётах Playwright он был уже без маски.
  const relay = (stream, print) => createInterface({ input: stream }).on('line', line => {
    if (leaks(line, secrets)) leaked += 1;
    print(scrub(line, secrets));
  });
  const child = spawn('docker', [
    'run', '--rm', '--init', '--ipc=host', '--network=host',
    // Имя фикстур для Firefox: правила host-resolver-rules у него нет.
    '--add-host', `${FIXTURE_HOST}:127.0.0.1`,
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
  child.on('close', (code, signal) => {
    if (signal) console.error(`e2e: прогон прерван, docker завершён сигналом ${signal}`);
    if (leaked) console.error(`e2e: секрет в выводе прогона, строк: ${leaked} (замаскированы)`);
    // После сигнала code равен null: без своего кода прерванный прогон выглядел бы успешным.
    process.exitCode = (signal ? SIGNAL_EXIT_BASE + constants.signals[signal] : code) || (leaked ? 1 : 0);
  });
}

const args = runnerArgs();
if (ANTICAPTCHA_E2E !== '1') {
  console.log('skipped: нужны ANTICAPTCHA_E2E=1, ANTICAPTCHA_URL и ANTICAPTCHA_KEY живого сервиса');
} else {
  // Прогон запросили: пропуск с кодом 0 выдал бы в CI пустые секреты за зелёный результат.
  const missing = Object.entries({ ANTICAPTCHA_URL, ANTICAPTCHA_KEY }).filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) fail(`ANTICAPTCHA_E2E=1, но не заданы: ${missing.join(', ')}`);
  run(args);
}
