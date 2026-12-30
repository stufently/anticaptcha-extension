// Ветка Firefox без браузера: разбор лога и ответов, копия пакета, уборка процессов. Сценарий с живым
// сервисом запускается редко, поэтому всё, что от сервиса не зависит, проверяется здесь.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { BAKED_PATH, DOM_ATTR } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import { connectBidi } from '../e2e/firefox-bidi.mjs';
import { assertLoopback, launchFirefox, serveFirefoxFixtures, snapshotPackage, stopGroup } from '../e2e/firefox.mjs';
import { describeAttributes, fixtureUrl, parseAttributes, parseLogLine, pickContext } from '../e2e/firefox-parse.mjs';
import { FAKE_KEY, makeBakedExtension } from '../e2e/helpers.mjs';
import { ABSENT, UNEXPECTED } from '../e2e/safe.mjs';
import { scrub } from '../e2e/secrets.mjs';

const SECRET = 'synthetic-secret';
const PRIVATE_FILE = 0o600; // своя копия: ослабление прав в стенде тест обязан заметить
const SYNTHETIC = { ANTICAPTCHA_E2E: '1', ANTICAPTCHA_URL: 'https://anticaptcha.example.com', ANTICAPTCHA_KEY: FAKE_KEY };

function sandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'firefox-stand-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

/** Переменные окружения на время теста; потом прежние, а каких не было — удаляются. */
function setEnv(t, values) {
  const before = Object.keys(values).map(name => [name, process.env[name]]);
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, values);
}

/** Вместо xvfb-run — сценарий sh: до web-ext и Firefox дело не доходит. */
function stubXvfb(t, base, script) {
  const bin = join(base, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'xvfb-run'), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, 'xvfb-run'), 0o700);
  setEnv(t, { PATH: `${bin}:${process.env.PATH}` });
}

function replaceGlobal(t, name, value) {
  const before = Object.getOwnPropertyDescriptor(globalThis, name);
  t.after(() => {
    if (before) Object.defineProperty(globalThis, name, before);
    else delete globalThis[name];
  });
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

/** reply(команда) → кадр ответа или null. Возвращает открытые сокеты. */
function fakeWebSocket(t, reply) {
  const sockets = [];
  replaceGlobal(t, 'WebSocket', class extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
      this.emit('open');
    }

    emit(type, fields) { queueMicrotask(() => this.dispatchEvent(Object.assign(new Event(type), fields))); }

    send(text) {
      const data = reply(JSON.parse(text));
      if (data !== null) this.emit('message', { data });
    }

    close() {
      this.closed = true;
      this.emit('close');
    }
  });
  return sockets;
}

/** Канал BiDi, которого хватает launchFirefox: сессия и одна вкладка. */
const fakeBrowser = t => fakeWebSocket(t, ({ id, method }) => JSON.stringify({ id, type: 'success', result: method === 'session.new'
  ? { sessionId: 's' } : { contexts: [{ context: 'tab', url: 'about:blank', parent: null }] } }));

test('лог web-ext: установка и адрес BiDi, остальное не считается', () => {
  for (const [line, seen] of [
    ['Installed /tmp/run 1/ext as a temporary add-on', { installed: '/tmp/run 1/ext' }],
    ['WebDriver BiDi listening on ws://127.0.0.1:41234', { endpoint: 'ws://127.0.0.1:41234' }],
    ['[/work/lib/firefox/remote.js][info] Installed /tmp/ext as a temporary add-on', { installed: '/tmp/ext' }],
    ['[/work/lib/firefox/index.js][debug] Firefox stderr: WebDriver BiDi listening on ws://127.0.0.1:11201',
      { endpoint: 'ws://127.0.0.1:11201' }],
    ['[/work/lib/firefox/index.js][debug] Firefox stdout: WebDriver BiDi listening on ws://127.0.0.1:1', {}],
    ['WebDriver BiDi listening on ws://192.0.2.1:41234', {}],
    ['WebDriver BiDi listening on ws://127.0.0.1:0', {}],
    ['WebDriver BiDi listening on ws://127.0.0.1:65535', { endpoint: 'ws://127.0.0.1:65535' }],
    ['WebDriver BiDi listening on ws://127.0.0.1:65536', {}],
    ['Installing /tmp/ext as a temporary add-on', {}],
    ['Running web extension from /tmp/ext', {}],
    ['', {}],
  ]) assert.deepEqual(parseLogLine(line), seen, line);
});

test('адрес фикстуры — с портом, без порта адреса нет', () => {
  assert.equal(fixtureUrl('example.com', 41234, 'image-text.html'), 'http://example.com:41234/image-text.html');
  for (const port of [undefined, 0, 65_536, '8080']) assert.throws(() => fixtureUrl('example.com', port, 'x'), /Порт/);
});

test('вкладка из дерева BiDi: первая верхняя, но не страница расширения', () => {
  const tree = { contexts: [
    { context: 'own', url: 'moz-extension://id/options.html', parent: null },
    { context: 'blind', parent: null },
    { context: 'frame', url: 'about:blank', parent: 'tab' },
    { context: 'tab', url: 'about:blank', parent: null },
  ] };
  assert.equal(pickContext(tree), 'tab');
  for (const empty of [undefined, {}, { contexts: [] }, { contexts: tree.contexts.slice(0, 2) }]) {
    assert.throws(() => pickContext(empty), /нет вкладки/);
  }
});

test('атрибуты: слова контракта проходят, чужая строка наружу не идёт', () => {
  const read = (state, error, task) => parseAttributes({
    page: { [DOM_ATTR.ROOT]: '1', [DOM_ATTR.VERSION]: '0.1.0', [DOM_ATTR.STATUS]: 'failed' },
    widget: { [DOM_ATTR.WIDGET]: 'image_text', [DOM_ATTR.STATE]: state, [DOM_ATTR.ERROR]: error, [DOM_ATTR.TASK]: task },
    form: { [DOM_ATTR.SUBMITTED]: null },
  });
  const known = describeAttributes(read('failed', REASON.CONFIG, '17'));
  assert.deepEqual(known, [
    `html ${DOM_ATTR.ROOT}=1`, `html ${DOM_ATTR.VERSION}=0.1.0`, `html ${DOM_ATTR.STATUS}=failed`,
    `widget ${DOM_ATTR.WIDGET}=image_text`, `widget ${DOM_ATTR.STATE}=failed`, `widget ${DOM_ATTR.ERROR}=${REASON.CONFIG}`,
    `widget ${DOM_ATTR.TASK}=17`, `form ${DOM_ATTR.SUBMITTED}=${ABSENT}`,
  ]);
  for (const line of known) assert.equal(scrub(line, []), line, 'маскировка строку не портит');

  const { ROOT, VERSION, STATUS, WIDGET, STATE, ERROR, TASK, SUBMITTED } = DOM_ATTR;
  const all = (names, value) => Object.fromEntries(names.map(name => [name, value]));
  const nodes = value => ({
    page: all([ROOT, VERSION, STATUS], value), widget: all([WIDGET, STATE, ERROR, TASK], value), form: all([SUBMITTED], value),
  });
  assert.deepEqual(parseAttributes(nodes(SECRET)), nodes(UNEXPECTED));
  const bare = parseAttributes({ page: {}, widget: null, form: null });
  assert.deepEqual([bare.page[DOM_ATTR.ROOT], bare.widget], [ABSENT, null], 'страница без расширения');
});

test('копия пакета: вшитый сборкой конфиг не переходит, свой пишется с правами 0600', async t => {
  const base = sandbox(t);
  const dist = join(base, 'dist');
  mkdirSync(join(dist, 'config'), { recursive: true });
  writeFileSync(join(dist, 'manifest.json'), '{}');
  writeFileSync(join(dist, BAKED_PATH), JSON.stringify({ api_key: SECRET }));
  const clean = await snapshotPackage(join(base, 'clean'), dist);
  assert.ok(!existsSync(join(clean, BAKED_PATH)));
  const baked = join(await makeBakedExtension(clean, join(base, 'extension'), { api_key: FAKE_KEY }), BAKED_PATH);
  assert.equal(JSON.parse(readFileSync(baked, 'utf8')).api_key, FAKE_KEY);
  assert.equal(statSync(baked).mode & 0o777, PRIVATE_FILE);
  await assert.rejects(snapshotPackage(join(base, 'none'), join(base, 'нет сборки')), /npm run build/);
});

test('имя фикстур обязано вести на loopback: иначе Firefox ушёл бы на настоящий сайт', async () => {
  const answer = (...addresses) => async () => addresses.map(address => ({ address }));
  for (const lookup of [answer('127.0.0.1'), answer('::1'), answer('::1', '127.0.0.1')]) {
    await assertLoopback('example.com', lookup);
  }
  for (const lookup of [answer('192.0.2.1'), answer('127.0.0.1', '192.0.2.1'), answer(), async () => { throw new Error(SECRET); }]) {
    await assert.rejects(assertLoopback('example.com', lookup),
      { message: 'Имя фикстур не подменено — запускай через `npm run e2e`' });
  }
});

test('сервер ветки: фикстура отдана, форма записана, документ остаётся (204)', async t => {
  const { port, submits, stop } = await serveFirefoxFixtures();
  t.after(stop);
  const url = path => `http://127.0.0.1:${port}/${path}`;
  assert.match(await (await fetch(url('image-text.html'))).text(), /data-fixture="image-text"/);
  assert.equal(submits.length, 0);
  const reply = await fetch(url('submitted'), { method: 'POST', body: new URLSearchParams({ code: '7E4H' }) });
  assert.equal(reply.status, 204);
  assert.deepEqual(submits.map(fields => fields.getAll('code')), [['7E4H']]);
});

test('нет браузера или канала — ошибка с причиной, а не пропуск', async t => {
  const base = sandbox(t);
  const launch = (name, binary) => launchFirefox({ extensionDir: base, dir: join(base, name), logFile: join(base, `${name}.log`), binary });
  await assert.rejects(launch('none', join(base, 'firefox')), /нет Firefox/);

  // Пакет «поставлен», а канала нет. Длинное имя каталога в логе скрыто, но секретом не считается.
  stubXvfb(t, base, `echo ${SECRET}\necho 'Installed /tmp/${'x'.repeat(60)} as a temporary add-on'\nexit 3`);
  await assert.rejects(launch('silent', process.execPath), ({ message }) => {
    assert.equal(message, 'Firefox: канал BiDi не поднялся (web-ext завершился с кодом 3)');
    return true;
  });
});

for (const field of ['ANTICAPTCHA_KEY', 'ANTICAPTCHA_URL']) {
  test(`Firefox: перевод строки внутри ${field} останавливает запуск до web-ext`, async t => {
    const base = sandbox(t);
    setEnv(t, { ...SYNTHETIC, [field]: SYNTHETIC[field].replace('a', 'a\n') });
    const marker = join(base, 'started');
    stubXvfb(t, base, `touch "${marker}"`);
    await assert.rejects(launchFirefox({
      extensionDir: base, dir: join(base, 'run'), logFile: join(base, 'web-ext.log'), binary: process.execPath,
    }), ({ message, cause }) => {
      assert.equal(message, `${field}: перевод строки внутри значения, построчный вывод не замаскировать`);
      assert.equal(cause, undefined);
      return true;
    });
    assert.ok(!existsSync(marker));
  });
}

test('окружение ребёнка: ни ANTICAPTCHA_*, ни живых HOME и TMPDIR, проверка обновлений web-ext выключена', async t => {
  const base = sandbox(t);
  setEnv(t, { ...SYNTHETIC, ANTICAPTCHA_TEST_SENTINEL: SECRET, HOME: join(base, 'live-home'), TMPDIR: join(base, 'live-tmp') });
  const dir = join(base, 'run');
  // Каждому нарушению — свой код выхода; значений заглушка не печатает.
  stubXvfb(t, base, `if env | grep -q '^ANTICAPTCHA_'; then exit 42; fi
[ "$HOME" = '${dir}/home' ] && [ -d "$HOME" ] || exit 43
[ "$TMPDIR" = '${dir}/tmp' ] && [ -d "$TMPDIR" ] || exit 44
[ "$NO_UPDATE_NOTIFIER" = 1 ] || exit 45
echo 'Installed /x as a temporary add-on'
exit 3`);
  await assert.rejects(launchFirefox({ extensionDir: base, dir, logFile: join(base, 'env.log'), binary: process.execPath }),
    { message: 'Firefox: канал BiDi не поднялся (web-ext завершился с кодом 3)' });
});

test('аргументы web-ext: вывод Firefox, порт BiDi от ядра, своя папка пакета, без чужих конфигов', async t => {
  const base = sandbox(t);
  const extensionDir = join(base, 'extension');
  // Код 3 — только если заглушка запущена и все проверки пройдены; каждому нарушению — свой код.
  stubXvfb(t, base, `previous=
for argument in "$@"; do
  case "$argument" in
    --verbose) verbose=1 ;;
    --args=--remote-debugging-port=0) port=1 ;;
    --no-config-discovery) isolated=1 ;;
  esac
  if [ "$previous" = --source-dir ] && [ "$argument" = '${extensionDir}' ]; then source=1; fi
  previous=$argument
done
[ "$verbose" ] || exit 46
[ "$port" ] || exit 47
[ "$source" ] || exit 48
[ "$isolated" ] || exit 49
echo 'Installed /x as a temporary add-on'
exit 3`);
  await assert.rejects(launchFirefox({ extensionDir, dir: join(base, 'run'), logFile: join(base, 'argv.log'), binary: process.execPath }),
    { message: 'Firefox: канал BiDi не поднялся (web-ext завершился с кодом 3)' });
});

test('лог web-ext: секреты замаскированы при записи, ошибка запуска называет число таких строк', async t => {
  const base = sandbox(t);
  setEnv(t, SYNTHETIC);
  const logFile = join(base, 'web-ext.log');
  const launch = () => launchFirefox({ extensionDir: base, dir: join(base, 'run'), logFile, binary: process.execPath });
  stubXvfb(t, base, `echo 'обычная строка'
echo 'key ${FAKE_KEY} end'
echo 'GET ${SYNTHETIC.ANTICAPTCHA_URL}/api/v1/task' >&2
exit 3`);
  await assert.rejects(launch(), ({ message }) => {
    assert.equal(message, 'Firefox: пакет не установлен, канал BiDi не поднялся (web-ext завершился с кодом 3)'
      + ' (в логе замаскировано 2 строк с секретами)');
    return true;
  });
  const log = readFileSync(logFile, 'utf8');
  assert.deepEqual(log.trim().split('\n').sort(), ['GET ***api/v1/task', 'key *** end', 'обычная строка']);
  assert.equal(statSync(logFile).mode & 0o777, PRIVATE_FILE, 'лог читает только владелец');

  // Кривой адрес называем сразу, без самого адреса и до запуска: лог не тронут.
  process.env.ANTICAPTCHA_URL = SECRET;
  await assert.rejects(launch(), ({ message, cause }) => {
    assert.deepEqual([message, cause], ['ANTICAPTCHA_URL не похож на URL', undefined]);
    return true;
  });
});

test('секрет в логе уже после запуска: закрытие браузера — ошибка', async t => {
  const base = sandbox(t);
  setEnv(t, SYNTHETIC);
  fakeBrowser(t);
  // Секрет приходит последним, от процесса вне группы: её саму к этому времени уже сняли.
  const installed = `/tmp/${'x'.repeat(60)}`; // в логе скрыт, а вызывающему нужен целиком
  stubXvfb(t, base, `setsid sh -c "echo 'Installed ${installed} as a temporary add-on'
echo 'WebDriver BiDi listening on ws://127.0.0.1:41234'
sleep 0.5
echo 'key ${FAKE_KEY}'" &
exec sleep 60`);
  const logFile = join(base, 'web-ext.log');
  const browser = await launchFirefox({ extensionDir: base, dir: join(base, 'run'), logFile, binary: process.execPath });
  await assert.rejects(browser.close(), { message: 'Firefox: лог не чист (в логе замаскировано 1 строк с секретами)' });
  assert.equal(browser.installed, installed);
  assert.match(readFileSync(logFile, 'utf8'), /^key \*\*\*$/m, 'остаток вывода дописан до закрытия');
});

for (const [name, line, note] of [
  ['прочитанное чисто', 'обычная строка', ''],
  ['в прочитанном секрет', `key ${FAKE_KEY}`, ' (в логе замаскировано 1 строк с секретами)'],
]) {
  test(`поток не закрылся в срок, ${name}: закрытие браузера — ошибка «не дочитан»`, async t => {
    const base = sandbox(t);
    setEnv(t, SYNTHETIC);
    fakeBrowser(t);
    // Трубу держит процесс вне группы: уборка его не снимет, через две секунды он завершится сам.
    // Строки печатает он же: к адресу BiDi, после которого начинается уборка, он из группы уже вышел.
    stubXvfb(t, base, `setsid sh -c "echo '${line}'
echo 'Installed /x as a temporary add-on'
echo 'WebDriver BiDi listening on ws://127.0.0.1:41234'
exec sleep 2" &
exec sleep 60`);
    const browser = await launchFirefox({ extensionDir: base, dir: join(base, 'run'), logFile: join(base, 'web-ext.log'),
      binary: process.execPath, drainTimeoutMs: 100 });
    await assert.rejects(browser.close(), { message: `Firefox: лог web-ext не дочитан за 100 мс${note}` });
  });
}

test('лог не записан: фиксированное сообщение рядом с причиной запуска, без текста ошибки', async t => {
  const base = sandbox(t);
  const probe = await open(join(base, 'probe'), 'w');
  await probe.close();
  t.mock.method(Object.getPrototypeOf(probe), 'createWriteStream', function broken() {
    this.close();
    return new Writable({ write: (_chunk, _encoding, done) => done(new Error(SECRET)) });
  });
  stubXvfb(t, base, "echo 'Installed /x as a temporary add-on'\nexit 3");
  await assert.rejects(
    launchFirefox({ extensionDir: base, dir: join(base, 'run'), logFile: join(base, 'web-ext.log'), binary: process.execPath }),
    { message: 'Firefox: канал BiDi не поднялся (web-ext завершился с кодом 3); Firefox: лог web-ext не записан' },
  );
});

test('BiDi: в Node без WebSocket — понятная ошибка, а не ReferenceError', async t => {
  replaceGlobal(t, 'WebSocket', undefined);
  await assert.rejects(connectBidi('ws://127.0.0.1:1'), { message: 'BiDi: в этой версии Node нет WebSocket, нужна Node 22 или новее' });
});

test('BiDi: из ошибки браузера наружу идёт только код протокола', async t => {
  const unknown = 'неизвестная ошибка';
  for (const [fields, reason] of [
    [{ error: 'invalid argument', message: SECRET, stacktrace: SECRET }, 'invalid argument'], // так отвечает Firefox
    [{ error: { code: 'invalid argument', message: SECRET, stack: SECRET } }, 'invalid argument'],
    [{ error: 'no such frame' }, 'no such frame'],
    [{ error: 'Invalid argument' }, unknown],
    [{ error: { message: SECRET } }, unknown],
    [{ error: { code: SECRET } }, unknown],
    [{ error: SECRET }, unknown],
    [{ error: null }, unknown],
    [{}, unknown],
  ]) {
    fakeWebSocket(t, ({ id, method }) => JSON.stringify(method === 'session.new'
      ? { id, type: 'success', result: { sessionId: 's' } } : { id, type: 'error', ...fields }));
    const bidi = await connectBidi('ws://127.0.0.1:1');
    await assert.rejects(bidi.call('script.evaluate'), ({ message, cause }) => {
      assert.deepEqual([message, cause], [`BiDi script.evaluate: ${reason}`, undefined]);
      return true;
    });
  }
});

// Произвольный текст может состоять из тех же строчных букв и пробелов, что и код протокола.
test('BiDi: строка, похожая на код, но не из протокола, наружу не идёт', async t => {
  fakeWebSocket(t, ({ id, method }) => JSON.stringify(method === 'session.new'
    ? { id, type: 'success', result: { sessionId: 's' } } : { id, type: 'error', error: 'private message' }));
  const bidi = await connectBidi('ws://127.0.0.1:1');
  await assert.rejects(bidi.call('script.evaluate'), { message: 'BiDi script.evaluate: неизвестная ошибка' });
});

test('BiDi: пустой объект и обычное событие не прерывают ожидающую команду', async t => {
  const sockets = fakeWebSocket(t, ({ id, method }) => {
    if (method === 'session.new') return JSON.stringify({ id, type: 'success', result: { sessionId: 's' } });
    for (const event of [{}, { type: 'event', method: 'log.entryAdded', params: {} }]) {
      sockets[0].emit('message', { data: JSON.stringify(event) });
    }
    return JSON.stringify({ id, type: 'success', result: 'ok' });
  });
  const bidi = await connectBidi('ws://127.0.0.1:1');
  assert.equal(await bidi.call('first'), 'ok');
  assert.ok(!sockets[0].closed);
});

test('BiDi: битый кадр отклоняет все ожидающие команды и закрывает сокет', async t => {
  for (const frame of [`{"${SECRET}`, 'null', '[]', '"x"', '123', 'true']) {
    const sockets = fakeWebSocket(t, ({ id, method }) => {
      if (method === 'session.new') return JSON.stringify({ id, type: 'success', result: { sessionId: 's' } });
      return method === 'second' ? frame : null;
    });
    const bidi = await connectBidi('ws://127.0.0.1:1', { commandTimeoutMs: 500 });
    const outcomes = await Promise.allSettled([bidi.call('first'), bidi.call('second')]);
    assert.deepEqual(outcomes.map(({ reason }) => reason?.message),
      ['BiDi first: ответ не разобран', 'BiDi second: ответ не разобран'], frame);
    assert.equal(sockets[0].closed, true);
    await assert.rejects(bidi.call('third'), /соединение закрыто/);
  }
});

test('уборка снимает всю группу, даже если SIGTERM не слушают', async t => {
  const stubborn = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
  const child = spawn(process.execPath, ['-e', `
const { spawn } = require('node:child_process');
${stubborn}
const inner = spawn(process.execPath, ['-e', ${JSON.stringify(`${stubborn} console.log('готов');`)}], { stdio: ['ignore', 'pipe', 'ignore'] });
inner.stdout.once('data', () => console.log(inner.pid));`], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* уже снята */ } });
  const inner = Number(String((await once(child.stdout, 'data'))[0]));
  assert.ok(process.kill(inner, 0), 'внук жив');
  await stopGroup(child.pid, 300);
  assert.throws(() => process.kill(inner, 0), { code: 'ESRCH' });
});
