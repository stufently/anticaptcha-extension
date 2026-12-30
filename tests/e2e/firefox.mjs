// Ветка Firefox: пакет ставит web-ext run, страницей управляет WebDriver BiDi того же браузера.
// Playwright свой Firefox с расширением не запускает, поэтому берём у него только бинарь.
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, open as openFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { firefox } from 'playwright/test';
import { BAKED_PATH, DOM_ATTR } from '../../src/shared/constants.js';
import { createFixtureServer } from '../../tools/fixture-server.mjs';
import { connectBidi } from './firefox-bidi.mjs';
import { parseAttributes, parseLogLine, pickContext } from './firefox-parse.mjs';
import { ROOT } from './paths.mjs';
import { leaks, lineBreakFields, scrub, secretsFrom } from './secrets.mjs';

const START_TIMEOUT_MS = 60_000; // web-ext: профиль, запуск Firefox, установка пакета
const STOP_TIMEOUT_MS = 10_000; // после SIGTERM; дальше SIGKILL
const STOP_POLL_MS = 50;
const PRIVATE_FILE = 0o600;
const LOOPBACK = new Set(['127.0.0.1', '::1']);
const SUBMIT_PATH = '/submitted';
const CREDENTIALS = /^ANTICAPTCHA_/; // браузеру не нужны: ключ он берёт из пакета
const WIDGET_SELECTOR = `[${DOM_ATTR.WIDGET}]`;
const PREFS = ['extensions.autoDisableScopes=0', 'datareporting.policy.dataSubmissionEnabled=false'];

/** Общий на прогон снимок dist/firefox: кладёт global-setup, берут тесты ветки. */
export const packageSnapshot = runDir => join(runDir, 'dist-firefox');

/** Без подмены имени Firefox ушёл бы на настоящий сайт и отправил форму туда. */
export async function assertLoopback(host, resolve = lookup) {
  // Имя не разрешилось — подмены тоже нет, причина та же.
  const found = await resolve(host, { all: true }).catch(() => []);
  if (!found.length || !found.every(({ address }) => LOOPBACK.has(address))) {
    throw new Error('Имя фикстур не подменено — запускай через `npm run e2e`');
  }
}

/** Снимок dist/firefox без вшитого конфига: свой впишет сценарий (makeBakedExtension). */
export async function snapshotPackage(dir, dist = join(ROOT, 'dist/firefox')) {
  if (!existsSync(join(dist, 'manifest.json'))) throw new Error('Нет dist/firefox — сначала выполните npm run build');
  await cp(dist, dir, { recursive: true });
  await rm(join(dir, BAKED_PATH), { force: true });
  return dir;
}

/** Фикстуры и приём формы. Ответ 204 оставляет документ на месте, как и в Chromium (watch.mjs). */
export async function serveFirefoxFixtures() {
  const fixtures = createFixtureServer();
  const submits = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== SUBMIT_PATH) {
      fixtures.emit('request', request, response);
      return;
    }
    const chunks = await request.toArray().catch(() => null);
    if (!chunks) return; // соединение оборвано, формы нет
    submits.push(new URLSearchParams(Buffer.concat(chunks).toString()));
    response.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const stop = () => { server.close(); server.closeAllConnections(); };
  return { port: server.address().port, submits, stop };
}

const alive = pid => {
  try { return process.kill(-pid, 0); } catch { return false; }
};
const signalGroup = (pid, signal) => {
  try { process.kill(-pid, signal); } catch { /* группы уже нет */ }
};

/** xvfb-run, Xvfb, web-ext и Firefox живут в одной группе: её и снимаем целиком. */
export async function stopGroup(pid, timeoutMs = STOP_TIMEOUT_MS) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    signalGroup(pid, signal);
    for (const deadline = Date.now() + timeoutMs; alive(pid) && Date.now() < deadline;) await sleep(STOP_POLL_MS);
    if (!alive(pid)) return;
  }
  throw new Error('Firefox не завершился после SIGKILL');
}

function command(extensionDir, binary) {
  return ['-a', process.execPath, join(ROOT, 'node_modules/web-ext/bin/web-ext.js'), 'run',
    '--verbose', // иначе web-ext скрывает вывод Firefox, а в нём адрес BiDi
    '--no-config-discovery', // чужие настройки из HOME и рабочего каталога прогон не меняют
    '--source-dir', extensionDir, '--firefox-binary', binary, '--no-reload', '--no-devtools', '--no-input',
    '--args=--remote-debugging-port=0', // порт выбирает ядро: сеть у контейнера общая с хостом
    ...PREFS.flatMap(pref => ['--pref', pref])];
}

/** Без cause: в тексте ошибки URL стоит сам адрес. */
function knownSecrets() {
  const fields = lineBreakFields(process.env);
  if (fields) throw new Error(`${fields.join(' и ')}: перевод строки внутри значения, построчный вывод не замаскировать`);
  try {
    return secretsFrom(process.env);
  } catch {
    throw new Error('ANTICAPTCHA_URL не похож на URL');
  }
}

/** Ждёт обе строки лога. Сам лог в сообщение не попадает: он лежит в отчётах, их проверяет finish(). */
async function started(child, record) {
  const seen = {};
  let timer;
  const missing = () => [!seen.installed && 'пакет не установлен', !seen.endpoint && 'канал BiDi не поднялся']
    .filter(Boolean).join(', ');
  try {
    return await new Promise((resolve, reject) => {
      const fail = why => reject(new Error(`Firefox: ${missing()} (${why})`));
      timer = setTimeout(() => fail(`нет строк в логе web-ext за ${START_TIMEOUT_MS} мс`), START_TIMEOUT_MS);
      child.once('error', ({ code }) => fail(`запуск не удался: ${code}`));
      // close, а не exit: к нему весь вывод уже прочитан, и причина называет только то, чего не было.
      child.once('close', code => fail(`web-ext завершился с кодом ${code}`));
      for (const input of [child.stdout, child.stderr]) {
        createInterface({ input }).on('line', line => {
          record(line);
          Object.assign(seen, parseLogLine(line));
          if (seen.installed && seen.endpoint) resolve(seen);
        });
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

// Исполняется на странице. Первый виджет: на фикстурах этой ветки он один.
const readRaw = (names, selector) => {
  const read = node => node && Object.fromEntries(Object.values(names).map(name => [name, node.getAttribute(name)]));
  const { document } = globalThis;
  return { page: read(document.documentElement), widget: read(document.querySelector(selector)),
    form: read(document.forms[0] ?? null) };
};

/** dir — каталог теста (0700 у родителя), logFile — в каталоге отчётов Playwright, секреты в него не пишутся. */
export async function launchFirefox({
  extensionDir, dir, logFile, binary = firefox.executablePath(), secrets = knownSecrets(),
  drainTimeoutMs = STOP_TIMEOUT_MS,
}) {
  if (!existsSync(binary)) throw new Error('В образе нет Firefox нужной ревизии: проверьте версию образа Playwright');
  const temp = join(dir, 'tmp'); // профиль web-ext и файлы Xvfb уйдут вместе с каталогом теста
  const home = join(dir, 'home'); // настройки web-ext и Firefox: живой HOME прогона не читаем и не пишем
  for (const path of [temp, home]) await mkdir(path, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !CREDENTIALS.test(name)));
  const file = await openFile(logFile, 'wx', PRIVATE_FILE);
  const log = file.createWriteStream();
  // Подписка сразу: ошибка записи без слушателя уронила бы процесс. Её текст никуда не идёт.
  const written = finished(log).then(() => true, () => false);
  let masked = 0;
  // Считаем только секреты: scrub скрывает и просто длинные имена, например каталог прогона.
  const record = line => {
    if (leaks(line, secrets)) masked += 1;
    log.write(`${scrub(line, secrets)}\n`);
  };
  const maskedNote = () => (masked ? ` (в логе замаскировано ${masked} строк с секретами)` : '');
  const child = spawn('xvfb-run', command(extensionDir, binary),
    { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      // NO_UPDATE_NOTIFIER: иначе web-ext пишет в HOME и спрашивает реестр npm отдельным процессом.
      env: { ...env, TMPDIR: temp, HOME: home, NO_UPDATE_NOTIFIER: '1' } });
  const drained = new Promise(resolve => { child.once('close', () => resolve(true)); });
  const { pid } = child;
  const killOnExit = () => signalGroup(pid, 'SIGKILL');
  if (pid) process.once('exit', killOnExit);
  let bidi;

  const stop = async () => {
    bidi?.close();
    let complete = true;
    let saved;
    try {
      if (pid) {
        await stopGroup(pid);
        // Остаток вывода — тоже в лог. Срок нужен, если трубу унаследовал процесс вне группы.
        complete = await Promise.race([drained, sleep(drainTimeoutMs, false, { ref: false })]);
      }
    } finally {
      process.off('exit', killOnExit);
      for (const stream of [child.stdout, child.stderr]) stream.destroy();
      log.end();
      saved = await written;
    }
    if (!saved) throw new Error('Firefox: лог web-ext не записан');
    // В непрочитанном мог быть секрет: чистым такой лог не назвать.
    if (!complete) throw new Error(`Firefox: лог web-ext не дочитан за ${drainTimeoutMs} мс`);
  };
  // Секрет мог попасть в вывод и после запуска: маска в файле сама прогон не уронила бы.
  const close = async () => {
    const failure = await stop().then(() => masked && 'Firefox: лог не чист', ({ message }) => message);
    if (failure) throw new Error(`${failure}${maskedNote()}`);
  };

  try {
    const { installed, endpoint } = await started(child, record);
    bidi = await connectBidi(endpoint);
    const context = pickContext(await bidi.call('browsingContext.getTree', { maxDepth: 0 }));
    const open = url => bidi.call('browsingContext.navigate', { context, url, wait: 'interactive' });
    /** js — выражение; его значение обязано переживать JSON. */
    const evaluate = async js => {
      const { type, result } = await bidi.call('script.evaluate',
        { expression: `JSON.stringify(${js})`, target: { context }, awaitPromise: false });
      if (type !== 'success') throw new Error('Выражение стенда упало на странице Firefox');
      return result.type === 'string' ? JSON.parse(result.value) : undefined;
    };
    const readAttributes = async () => parseAttributes(await evaluate(`(${readRaw})(${JSON.stringify(DOM_ATTR)}, ${JSON.stringify(WIDGET_SELECTOR)})`));
    return { installed, open, evaluate, readAttributes, close };
  } catch (error) {
    const failure = await stop().then(() => '', ({ message }) => `; ${message}`);
    throw new Error(`${error.message}${failure}${maskedNote()}`, { cause: error });
  }
}
