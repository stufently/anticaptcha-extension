// Каталог прогона и утечки. Там, где важен порядок действий Playwright, запускается настоящий
// установленный раннер на крошечном проекте без браузера: ни сети, ни сервиса он не трогает.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { REASON } from '../../src/shared/reasons.js';
import { FAKE_KEY, taskIdOf, waitForState } from '../e2e/helpers.mjs';
import { assertTreeClean, resolveBase, ROOT } from '../e2e/paths.mjs';
import { guardExpect, readWidget } from '../e2e/safe.mjs';
import { CANARY, findLeaks, LEAK, leaks, lineBreakFields, scrub, secretsFrom, syntheticToken } from '../e2e/secrets.mjs';
import { contradictsRefusal, createServiceReader } from '../e2e/service.mjs';

const RUN = 'reused-run-id';
const KEY = `ac_${'1'.repeat(32)}`; // синтетический
const HOST = 'service.invalid';
const TOKEN = 'synthetic.token-value';
const BUILT = ['chrome', 'firefox'].every(name => existsSync(join(ROOT, 'dist', name, 'manifest.json')));
const url = path => JSON.stringify(new URL(path, `file://${ROOT}/`).href);

function sandbox(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'm4fix11-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { ...process.env, ANTICAPTCHA_E2E_TMP: base };
  for (const name of ['NODE_TEST_CONTEXT', 'ANTICAPTCHA_E2E', 'ANTICAPTCHA_URL', 'ANTICAPTCHA_KEY',
    'ANTICAPTCHA_E2E_RUN', 'ANTICAPTCHA_E2E_LEASE', 'FORCE_COLOR']) delete env[name];
  const write = (path, text) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
    return join(base, path);
  };
  return { base, env, write };
}

/** Проект на настоящем playwright.config.mjs, но со своим тестом и без globalSetup стенда. */
function playwright({ base, env, write }, spec) {
  write('project/playwright.config.mjs', `import config from ${url('playwright.config.mjs')};
export default { ...config, testDir: '.', globalSetup: undefined, globalTeardown: './teardown.mjs' };\n`);
  // Каталог прогона исчезает на выходе: отчёты для проверки копируем до него.
  write('project/teardown.mjs', `import { cpSync, existsSync } from 'node:fs';
export default ({ projects: [{ outputDir }] }) => { if (existsSync(outputDir)) cpSync(outputDir, ${JSON.stringify(join(base, 'kept'))}, { recursive: true }); };\n`);
  write('project/a.spec.mjs', `import { test } from ${url('tests/e2e/helpers.mjs')};\n${spec}`);
  const { status, stdout, stderr } = spawnSync(process.execPath,
    [join(ROOT, 'node_modules/playwright/cli.js'), 'test', '-c', join(base, 'project')],
    { cwd: join(base, 'project'), env, encoding: 'utf8', timeout: 60_000 });
  return { status, output: stdout + stderr };
}
const runDirs = base => readdirSync(base).filter(name => name.startsWith('anticaptcha-e2e-'));

test('занятый идентификатор: чужой каталог цел, Playwright до его очистки не доходит', t => {
  const box = sandbox(t);
  const control = box.write(`anticaptcha-e2e-${RUN}/results/control.txt`, 'чужое');
  box.env.ANTICAPTCHA_E2E_RUN = RUN;
  const { status, output } = playwright(box, "test('не должен начаться', () => {});\n");
  assert.notEqual(status, 0);
  assert.match(output, /уже есть: он чужой/);
  assert.equal(readFileSync(control, 'utf8'), 'чужое');
});

test('воркер подключается к каталогу владельца, после прогона каталога нет', t => {
  const box = sandbox(t);
  const seen = join(box.base, 'seen.txt');
  const { status, output } = playwright(box, `import { writeFileSync } from 'node:fs';
import { openRunDir } from ${url('tests/e2e/paths.mjs')};
test('каталог', ({}, info) => { writeFileSync(${JSON.stringify(seen)}, String(info.outputDir.startsWith(openRunDir().results))); });\n`);
  assert.equal(status, 0, output);
  assert.equal(readFileSync(seen, 'utf8'), 'true');
  assert.deepEqual(runDirs(box.base), []);
});

test('все сценарии загружаются с настоящим конфигом, список каталога не оставляет', t => {
  const { base, env } = sandbox(t);
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(ROOT, 'node_modules/playwright/cli.js'), 'test', '--list'],
    { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(status, 0, stdout + stderr);
  const specs = readdirSync(join(ROOT, 'tests/e2e')).filter(name => name.endsWith('.spec.mjs'));
  for (const spec of specs) assert.ok(stdout.includes(spec), spec);
  t.diagnostic(/Total: .*/.exec(stdout)?.[0] ?? 'итога нет');
  assert.deepEqual(runDirs(base), []);
});

test('метка от другого прогона каталога не даёт', t => {
  const { base, env, write } = sandbox(t);
  write('foreign/.owner', 'token');
  env.ANTICAPTCHA_E2E_LEASE = JSON.stringify({ pid: 1, dir: join(base, 'foreign'), token: 'token' });
  const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const { openRunDir } = await import(${url('tests/e2e/paths.mjs')}); openRunDir();`], { env, encoding: 'utf8' });
  assert.notEqual(status, 0);
  assert.match(stderr, /от другого прогона/);
  assert.ok(existsSync(join(base, 'foreign/.owner')));
});

test('ошибка теста с секретами: их нет ни в выводе, ни в error-context.md', t => {
  const box = sandbox(t);
  Object.assign(box.env, { ANTICAPTCHA_E2E: '1', ANTICAPTCHA_URL: `https://${HOST}`, ANTICAPTCHA_KEY: KEY });
  box.write('project/secret.json', JSON.stringify(`ключ ${KEY}, адрес https://${HOST}/x, чужой адрес https://other.invalid/p?token=${TOKEN}, маркер ${CANARY}`));
  const { status, output } = playwright(box, `import { readFileSync } from 'node:fs';
const secret = JSON.parse(readFileSync('secret.json', 'utf8'));
test('падает', () => { throw new Error('видимая часть: ' + secret); });\n`);
  assert.equal(status, 1, output);
  const [folder] = readdirSync(join(box.base, 'kept')).filter(name => !name.startsWith('.'));
  const report = readFileSync(join(box.base, 'kept', folder, 'error-context.md'), 'utf8');
  for (const [name, text] of [['вывод', output], ['error-context.md', report]]) {
    assert.match(text, /видимая часть/, `${name}: ошибка осталась понятной`);
    for (const secret of [KEY, HOST, TOKEN, CANARY]) assert.ok(!text.includes(secret), `${name}: секрета нет`);
  }
});

test('секрет в отчёте и в имени файла валит прогон, а сообщение не называет ни файла, ни секрета', t => {
  const box = sandbox(t);
  const { status, output } = playwright(box, `import { mkdirSync, writeFileSync } from 'node:fs';
import { syntheticToken } from ${url('tests/e2e/secrets.mjs')};
test('пишет', ({}, info) => {
  mkdirSync(info.outputDir, { recursive: true });
  writeFileSync(info.outputPath('note.txt'), syntheticToken(7));
  writeFileSync(info.outputPath('named-' + syntheticToken(7) + '-${TOKEN}'), '');
});\n`);
  assert.match(output, /1 passed/);
  assert.equal(status, 1, output);
  assert.match(output, new RegExp(`отчёты не чисты: .*${LEAK.NAME} — 1`));
  assert.match(output, new RegExp(`${LEAK.CONTENT} — 1`));
  for (const text of [CANARY, TOKEN, 'note.txt', 'named-']) assert.ok(!output.includes(text), text);
  assert.deepEqual(runDirs(box.base), [], 'каталог всё равно убран');
});

test('обёртка: секрет в выводе раннера замаскирован, а прогон провален', t => {
  if (!BUILT) return t.skip('нет сборки dist/chrome и dist/firefox');
  const { base, env, write } = sandbox(t);
  Object.assign(env, { ANTICAPTCHA_E2E: '1', ANTICAPTCHA_URL: `https://${HOST}`, ANTICAPTCHA_KEY: KEY });
  env.PATH = `${join(base, 'bin')}:${env.PATH}`;
  // Вместо docker — заглушка: печатает заданное и завершается успешно.
  const launch = text => {
    chmodSync(write('bin/docker', `#!${process.execPath}\nconsole.log(${JSON.stringify(text)});\n`), 0o700);
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(ROOT, 'tools/e2e.mjs')], { env, encoding: 'utf8' });
    return { status, output: stdout + stderr };
  };
  assert.deepEqual(launch('1 passed'), { status: 0, output: '1 passed\n' });
  for (const secret of [KEY, HOST]) {
    const { status, output } = launch(`до ${secret} после`);
    assert.equal(status, 1);
    assert.match(output, /до \*\*\* после/);
    assert.ok(!output.includes(secret));
  }
  // Рядом с маркером скрыта вся строка: где кончается токен, обёртка не знает.
  const marked = launch(`до ${syntheticToken(7)}.${TOKEN} после`);
  assert.equal(marked.status, 1);
  assert.match(marked.output, /^\*\*\*\n/);
  for (const text of [CANARY, TOKEN, 'после']) assert.ok(!marked.output.includes(text), text);
  // Правила те же, что у ошибок теста: чужая query-строка наружу не идёт.
  assert.deepEqual(launch(`https://other.invalid/p?token=${TOKEN}`), { status: 0, output: 'https://other.invalid/p?***\n' });
  return undefined;
});

test('поиск по отчётам: ключ, адрес, маркер, архивы', t => {
  const { base, write } = sandbox(t);
  const secrets = secretsFrom({ ANTICAPTCHA_URL: `https://${HOST}/`, ANTICAPTCHA_KEY: KEY });
  write('r/clean.md', 'всё в порядке');
  assert.deepEqual(findLeaks(join(base, 'r'), secrets), []);
  assert.deepEqual(findLeaks(join(base, 'нет такого'), secrets), []);
  write('r/a/key.md', `x${KEY}x`);
  write('r/host.json', HOST);
  write('r/canary', CANARY);
  write('r/trace.zip', '');
  symlinkSync(join(base, 'нет'), join(base, 'r/link'));
  write(`r/${KEY}.md`, '');
  assert.deepEqual(findLeaks(join(base, 'r'), secrets).sort(),
    [LEAK.CONTENT, LEAK.CONTENT, LEAK.CONTENT, LEAK.NAME, LEAK.OPAQUE, LEAK.SPECIAL].sort());
});

const secretsOf = address => secretsFrom({ ANTICAPTCHA_URL: address, ANTICAPTCHA_KEY: KEY });

test('секреты: голый loopback не считается, с портом — считается', () => {
  for (const [address, host, bare] of [
    ['http://127.0.0.1:36989', '127.0.0.1:36989', '127.0.0.1'],
    ['http://127.0.0.1:80', '127.0.0.1:80', '127.0.0.1'], // порт по умолчанию URL выбрасывает
    ['http://127.255.0.1:81', '127.255.0.1:81', '127.255.0.1'],
    ['http://localhost:8080', 'localhost:8080', 'localhost'],
    ['http://LOCALHOST:8080', 'LOCALHOST:8080', 'LOCALHOST'],
    ['http://[::1]:9000', '[::1]:9000', '[::1]'],
    ['http://0.0.0.0:9000', '0.0.0.0:9000', '0.0.0.0'],
  ]) {
    const secrets = secretsOf(address);
    for (const secret of [KEY, address, new URL(address).href, encodeURIComponent(address)]) assert.ok(secrets.includes(secret), address);
    assert.ok(leaks(`соединение с ${host} закрыто`, secrets), `${host}: форма с портом`);
    assert.ok(!leaks(`слушаем ${bare} и localhost`, secrets), `${bare}: голый адрес`);
    assert.deepEqual(secrets.map(({ length }) => length), secrets.map(({ length }) => length).sort((a, b) => b - a), 'длинные первыми');
  }
});

test('секреты: адрес частной сети и публичное имя считаются и без порта', () => {
  // Соседи loopback и имена, которые на него только похожи, — тоже адреса инсталляции.
  for (const host of ['10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.1.1', '[fd12:3456::1]',
    'anticaptcha.example.com', '126.0.0.1', '128.0.0.1', '0.0.0.1', '10.example.com', '10.0.0.0b1',
    '127.0.0.0b1', 'localhost.example.com', '[2001:db8::1]']) {
    assert.ok(leaks(`GET ${host} 200`, secretsOf(`https://${host}`)), host);
    assert.ok(leaks(`GET ${host} 200`, secretsOf(`https://${host}:8443/base`)), `${host} без порта`);
  }
});

test('секреты: адрес ищется по границе, а скрыто ровно то, что посчитано утечкой', () => {
  for (const [address, line, masked] of [
    ['https://10.1.2.3', 'connect ECONNREFUSED 10.1.2.3:443', 'connect ECONNREFUSED ***:443'],
    ['https://10.1.2.3:443', 'connect ECONNREFUSED 10.1.2.3:443', 'connect ECONNREFUSED ***'],
    ['http://192.168.1.5/', 'connect ECONNREFUSED 192.168.1.5:80', 'connect ECONNREFUSED ***:80'],
    ['https://10.1.2.3:8443', 'getaddrinfo 10.1.2.3 failed', 'getaddrinfo *** failed'],
    ['https://10.1.2.3:8443', 'getaddrinfo 10.1.2.3. failed', 'getaddrinfo ***. failed'],
    ['https://user:pass@10.1.2.3:443/base', 'к 10.1.2.3:443, снова', 'к ***, снова'],
    ['http://[fd12::1]:80', 'к [fd12::1]:80', 'к ***'],
    ['https://Anticaptcha.Example.COM/base', 'GET Anticaptcha.Example.COM 200', 'GET *** 200'],
    ['https://Anticaptcha.Example.COM:443', 'GET anticaptcha.example.com:443 200', 'GET *** 200'],
    ['https://Anticaptcha.Example.COM:443', 'GET Anticaptcha.Example.COM:443 200', 'GET *** 200'],
    ['https://Anticaptcha.Example.COM/base', 'getaddrinfo anticaptcha.example.com.', 'getaddrinfo ***.'],
    ['https://anticaptcha.example.com.', 'getaddrinfo anticaptcha.example.com. failed', 'getaddrinfo *** failed'],
    // Не утечки: строка обязана остаться как была.
    ['http://127.0.0.1:4123', 'WebDriver BiDi listening on ws://127.0.0.1:41234'],
    ['http://localhost:8080', 'WebDriver BiDi listening on ws://localhost:9000'],
    ['http://127.0.0.1:4123', 'слушаем 127.0.0.1'],
    ['https://10.1.2.3', 'версии 110.1.2.3, 4.10.1.2.3 и 10.1.2.34'],
    ['https://10.1.2.3', 'версия 10x1y2z3'], // точка в адресе — не «любой знак»
    ['https://api.example', 'my-api.example, my_api.example, api.example-old, api.example_old'],
  ]) {
    const secrets = secretsOf(address);
    const label = `${address} ↔ ${line}`;
    // Дважды: поиск не должен помнить, где остановился в прошлый раз.
    for (let pass = 0; pass < 2; pass += 1) assert.equal(leaks(line, secrets), masked !== undefined, label);
    assert.equal(scrub(line, secrets), masked ?? line, label);
  }
});

test('секреты: исходные и рабочие значения ключа и URL, в том числе кодированные', () => {
  const key = ' Synthetic+Key\r\n';
  const url = ' https://Anticaptcha.example.com:443/base/// ';
  const secrets = secretsFrom({ ANTICAPTCHA_URL: url, ANTICAPTCHA_KEY: key });
  for (const value of [key, key.trim(), url, url.trim(), 'https://Anticaptcha.example.com:443/base',
    new URL(url).href, 'https://anticaptcha.example.com/base']) {
    for (const form of [value, encodeURIComponent(value)]) {
      assert.ok(secrets.includes(form), form);
      assert.ok(leaks(`x${form}x`, secrets), form);
      assert.equal(scrub(`x${form}x`, secrets), 'x***x', form);
    }
  }
  assert.equal(leaks('synthetic+key', secrets), false);
  assert.equal(scrub('synthetic+key', secrets), 'synthetic+key');
});

test('секреты: без URL в списке остаётся только ключ', () => {
  // Отсутствующий адрес не должен добавлять undefined и его строковую форму.
  const secrets = secretsFrom({ ANTICAPTCHA_KEY: KEY });
  assert.deepEqual(secrets, [KEY], 'лишняя форма при отсутствии URL');
  assert.equal(scrub(`key=${KEY}`, secrets), 'key=***');
});

test('секреты: ключ с пробелами маскируется целиком', () => {
  // Если сохранить только trim(), пробелы по краям останутся в логе.
  const raw = `  ${KEY}  `;
  const secrets = secretsFrom({ ANTICAPTCHA_URL: 'https://example.com/', ANTICAPTCHA_KEY: raw });
  const forms = secrets.filter(form => form.includes(KEY));
  assert.deepEqual(forms, [encodeURIComponent(raw), raw, KEY], 'потеряны формы ключа с пробелами');
  assert.equal(scrub(`key=[${raw}]`, secrets), 'key=[***]');
});

test('секреты: границы имени и адреса в логах, в том числе после escape-последовательностей', () => {
  for (const [url, line, masked] of [
    ['https://api.example.com/base', 'https%3A%2F%2Fapi.example.com%2Fapi', 'https%3A%2F%2F***%2Fapi'],
    ...['\\n', '\\r', '\\t', '\\u003e', '\u001b[31m', '.', 'www.'].map(prefix =>
      ['https://api.example.com', `${prefix}api.example.com`, `${prefix}***`]),
    ['https://api.example.com.', 'api.example.com', '***'],
    ['https://api.example.com', 'Api.EXAMPLE.com', '***'],
    ['https://[fd00::5]', 'connect fd00::5', 'connect ***'],
    ['https://[fd00::5]', 'FD00%3A%3A5', '***'],
    ['https://10.1.2.3', '%2F10.1.2.3', '%2F***'],
    ['https://api.example.com', 'notapi.example.com'],
    ['https://10.1.2.3', 'x.10.1.2.3'],
    ['http://[::1]:9000', '::1'],
    ['http://127.0.0.1:4123', '127.0.0.1'],
    ['http://127.0.0.1:4123', '127.0.0.1%3A41234'],
    ['http://127.0.0.1:4123', 'x.127.0.0.1%3A4123'],
  ]) {
    const secrets = secretsOf(url);
    assert.equal(leaks(line, secrets), masked !== undefined, line);
    assert.equal(scrub(line, secrets), masked ?? line, line);
  }
});

test('секреты: цифра справа продолжает порт URL, но не мешает найти ключ', () => {
  const loopback = 'http://127.0.0.1:4123';
  const api = 'https://api.example.com';
  const key = 'svc-key-1234567890abcdef';
  for (const [url, line, masked] of [
    [loopback, 'GET http://127.0.0.1:4123/api', 'GET ***api'],
    [loopback, 'connect http://127.0.0.1:4123 ok', 'connect *** ok'],
    [loopback, 'ws://127.0.0.1:41234'],
    [loopback, 'http://127.0.0.1:41234'],
    [loopback, 'http://127.0.0.1:41234/'],
    [loopback, 'fetch http://127.0.0.1:41230 failed'],
    [loopback, 'http%3A%2F%2F127.0.0.1%3A41234'],
    [loopback, 'http%3A%2F%2F127.0.0.1%3A41234%2F'],
    [loopback, 'http%3A%2F%2F127.0.0.1%3A41230'],
    [loopback, 'http://127.0.0.1:4123:8080', '***:8080'],
    [loopback, 'http://127.0.0.1:4123 502', '*** 502'],
    [loopback, 'xhttp://127.0.0.1:4123x', 'x***x'],
    [api, 'xhttps://api.example.comx', 'x***x'],
    [api, 'HTTPS://API.EXAMPLE.COM-x', '***-x'],
    [api, 'https%3A%2F%2Fapi.example.com%2Fbase', '***base'],
    [loopback, 'ключ: svc-key-1234567890abcdef', 'ключ: ***'],
    [loopback, 'ключ: SVC-KEY-1234567890ABCDEF'],
    [loopback, 'xsvc-key-1234567890abcdef7', 'x***7'],
  ]) {
    const secrets = secretsFrom({ ANTICAPTCHA_URL: url, ANTICAPTCHA_KEY: key });
    assert.equal(leaks(line, secrets), masked !== undefined, line);
    assert.equal(scrub(line, secrets), masked ?? line, line);
  }
});

test('секреты: адрес после управляющих escape-последовательностей и команд ANSI CSI', () => {
  const secrets = secretsOf('https://api.example.com');
  for (const [line, masked] of [
    ...['x\\f', 'x\\b', 'x\\v', 'x\\n', 'x\\r', 'x\\t', '\\u003e', '%2F', '\u001b[2K', '\u001b[1G', '\u001b[?25l']
      .map(prefix => [prefix + 'api.example.com', prefix + '***']),
    ['--grep-invert=\\bapi.example.com\\b', '--grep-invert=\\b***\\b'],
    ['\u001b[31mapi.example.com\u001b[0m', '\u001b[31m***\u001b[0m'],
    ['x-api.example.com'],
    ['notapi.example.com'],
    ['api.example.comx'],
  ]) {
    assert.equal(leaks(line, secrets), masked !== undefined, line);
    assert.equal(scrub(line, secrets), masked ?? line, line);
  }
});

test('секреты: границы Unicode для имён и точка слева у IPv4 до и после кодирования', () => {
  const idn = 'https://пример.рф';
  const loopback = 'http://127.0.0.1:4123';
  for (const [url, line, masked] of [
    [idn, 'www.пример.рф', 'www.***'],
    [idn, '.пример.рф', '.***'],
    [idn, 'пример.рф:443', '***:443'],
    [idn, 'www.' + new URL(idn).hostname, 'www.***'],
    [idn, 'непример.рф'],
    [idn, 'пример.рфх'],
    [idn, '٢пример.рф'],
    [idn, 'пример.рф٢'],
    [idn, 'обычный текст без секретов'],
    [idn, '1.пример.рф', '1.***'],
    ['https://api.example.com', 'cookie: .api.example.com', 'cookie: .***'],
    [loopback, '4.127.0.0.1:4123'],
    [loopback, '4.127.0.0.1%3A4123'],
    ['https://10.1.2.3', '4.10.1.2.3'],
    ['https://10.1.2.3', 'getaddrinfo 10.1.2.3 failed', 'getaddrinfo *** failed'],
  ]) {
    const secrets = secretsOf(url);
    assert.equal(leaks(line, secrets), masked !== undefined, line);
    assert.equal(scrub(line, secrets), masked ?? line, line);
  }
});

test('секреты: порт, который URL нормализовал, остаётся секретом в канонической форме', () => {
  const secrets = secretsOf('http://127.0.0.1:04123/');
  assert.ok(secrets.includes('127.0.0.1:4123'), 'канонический порт из new URL()');
  for (const [line, masked] of [
    ['connect 127.0.0.1:4123 failed', 'connect *** failed'],
    ['ws 127.0.0.1:4123 open', 'ws *** open'],
    ['[127.0.0.1:4123]', '[***]'],
    ['"host":"127.0.0.1:4123"', '"host":"***"'],
    ['127.0.0.1:04123', '***'],
    ['http://127.0.0.1:4123/api', '***api'],
    ['127.0.0.1:4123%', '***%'],
    // Не утечки: строка обязана остаться как была.
    ['x127.0.0.1:4123'],
    ['127.0.0.11:4123'],
    ['127.0.0.1:41230'],
  ]) {
    assert.equal(leaks(line, secrets), masked !== undefined, line);
    assert.equal(scrub(line, secrets), masked ?? line, line);
  }
});

test('секреты: стандартный порт после нормализации URL тоже секрет', () => {
  for (const [url, line, masked] of [
    ['http://127.0.0.1:080/', 'connect 127.0.0.1:80 failed', 'connect *** failed'],
    ['http://127.0.0.1:080/', 'listen on 127.0.0.1:80 ok', 'listen on *** ok'],
    ['http://127.0.0.1:080/', '"host":"127.0.0.1:80"', '"host":"***"'],
    ['http://127.0.0.1:080/', '127.0.0.1:080', '***'],
    ['http://127.0.0.1:080/', 'http://127.0.0.1:80/x', '***:80/x'],
    ['https://[::1]:0443/', 'connect [::1]:443 failed', 'connect *** failed'],
    ['https://[::1]:0443/', 'connect ::1:443 failed', 'connect *** failed'],
    ['http://localhost:080/', 'connect localhost:80 failed', 'connect *** failed'],
    ['https://api.example.com:0443/base', 'getaddrinfo api.example.com:443 failed', 'getaddrinfo *** failed'],
    ['https://api.example.com:0443/base', 'Api.Example.Com:443', '***'],
    // Не утечки: порт продолжён цифрой, имя прикрывает префикс, голый loopback исключён.
    ['http://127.0.0.1:080/', 'connect 127.0.0.1:8080 failed'],
    ['http://127.0.0.1:080/', 'connect 127.0.0.1:808 failed'],
    ['http://127.0.0.1:080/', 'listen on 127.0.0.1 ok'],
    ['http://127.0.0.1:080/', 'x127.0.0.1:80'],
    ['https://[::1]:0443/', 'connect [::1]:4443 failed'],
    ['http://localhost:080/', 'connect localhost:9000 failed'],
  ]) {
    const secrets = secretsOf(url);
    assert.equal(leaks(line, secrets), masked !== undefined, line);
    assert.equal(scrub(line, secrets), masked ?? line, line);
  }
});

test('секреты: управляющие символы в URL не обрывают порт', () => {
  for (const [url, line, masked] of [
    ['http://127.0.0.1:41\t23/', 'connect 127.0.0.1:4123 failed', 'connect *** failed'],
    ['http://127.0.0.1:41\t23/', '127.0.0.1%3A4123', '***'],
    ['http://localhost:\t080/', 'connect localhost:80 failed', 'connect *** failed'],
    ['http://127.0.0.1\t:4123/', 'connect 127.0.0.1:4123 failed', 'connect *** failed'],
    ['ht\ntp://127.0.0.1:4123/', 'connect 127.0.0.1:4123 failed', 'connect *** failed'],
    ['\u0001http://127.0.0.1:4123/', 'connect 127.0.0.1:4123 failed', 'connect *** failed'],
    ['http://127.0.0.1:8\n0/', 'connect 127.0.0.1:80 failed', 'connect *** failed'],
    ['http://127.1:080/', 'connect 127.1:80 failed', 'connect *** failed'],
    ['http://127.1:080/', '127.1:80', '***'],
    ['http://127.0.0.1:41\t23/', 'http://127.0.0.1:4123/api', '***api'],
    // Не утечки: другой порт, обрывок порта и голый loopback.
    ['http://127.0.0.1:41\t23/', 'connect 127.0.0.1:41230 failed'],
    ['http://127.0.0.1:41\t23/', 'connect 127.0.0.1:41 failed'],
    ['http://127.1:080/', 'connect 127.1:8080 failed'],
    ['http://127.0.0.1:41\t23/', 'listen on 127.0.0.1 ok'],
    // Написание адреса с невидимым символом обязано маскироваться и само, и в URL-кодировке.
    ['http://127.0.0.1:41\t23/', 'connect 127.0.0.1:41\t23 failed', 'connect *** failed'],
    ['http://127.0.0.1:41\t23/', 'connect 127.0.0.1%3A41%0923 failed', 'connect *** failed'],
    ['http://127.0.0.1\t:4123/', 'connect 127.0.0.1\t:4123 failed', 'connect *** failed'],
    ['http://localhost:\t080/', 'connect localhost:\t080 failed', 'connect *** failed'],
    ['http://10.1.2.3:8\r080/', 'connect 10.1.2.3:8\r080 failed', 'connect *** failed'],
    ['http://10.1.2.3:8\r080/', 'connect 10.1.2.3:8080 failed', 'connect *** failed'],
    ['http://10.1.2.3:8\r080/', '10.1.2.3%3A8%0D080', '***'],
    // Граница: длинный порт и чужой адрес с тем же префиксом не маскируются.
    ['http://127.0.0.1:41\t23/', 'connect 127.0.0.1:41\t230 failed'],
    ['http://127.0.0.1:41\t23/', 'connect 10.0.127.0.0.1:4123 failed'],
    // IPv4 с портом ищется по адресной границе: чужое DNS-имя с таким хвостом не маскируется.
    ['http://127.0.0.1:41\t23/', 'connect host.127.0.0.1:41\t23 failed'],
    ['http://127.0.0.1:41\t23/', 'connect 127.0.0.1:241\t23 failed'],
    // Блокер ревью №17: написание адреса без порта и написание после «://» и после «@».
    ['https://a\tb.example/', 'connect a\tb.example failed', 'connect *** failed'],
    ['https://a\tb.example/', 'connect a%09b.example failed', 'connect *** failed'],
    ['https://a\tb.example/', 'listen on ab.example ok', 'listen on *** ok'],
    ['https://a\tb.example/', 'listen on xb.example ok'],
    ['https://sol\tver.example.net/', 'getaddrinfo ENOTFOUND sol\tver.example.net', 'getaddrinfo ENOTFOUND ***'],
    ['https://10.1.\t2.3/', 'connect 10.1.\t2.3 failed', 'connect *** failed'],
    ['https://10.1.\t2.3/', 'connect 10.1.%092.3 failed', 'connect *** failed'],
    ['https://exa\tmple.com/', 'listen on exa\tmple.com ok', 'listen on *** ok'],
    ['https://priv\tate.corp:8443/', 'connect priv\tate.corp:8443 failed', 'connect *** failed'],
    ['http://127.\t0.0.1/', 'connect 127.\t0.0.1 failed', 'connect *** failed'],
    ['http://127.\t0.0.1/', 'WebDriver BiDi listening on ws://127.0.0.1:41234'],
    ['http://127.\t0.0.1/', 'listen on 127.0.0.1 ok'],
    ['http://\t127.0.0.1:41\t23/', 'connect 127.0.0.1:41\t23 failed', 'connect *** failed'],
    ['https://@\t127.0.0.1:41\t23/', 'connect \t127.0.0.1:41\t23 failed', 'connect \t*** failed'],
    ['https://@\t127.0.0.1:41\t23/', 'connect %09127.0.0.1%3A41%0923 failed', 'connect %09*** failed'],
    ['https://10.1.2.3:8\t080/', 'connect 10.1.2.3:8\t080 failed', 'connect *** failed'],
    ['https://10.1.2.3:8\t080/', 'connect 10.1.2.3:8080 failed', 'connect *** failed'],
    ['https://10.1.2.3:8\t080/', '10.1.2.3%3A8%09080', '***'],
    // В сообщении об ошибке имя может остаться без порта, скобок или хвостовой табуляции.
    ['https://sol\tver.example.net:8443/', 'connect sol\tver.example.net failed', 'connect *** failed'],
    ['https://sol\tver.example.net:8443/', 'connect sol%09ver.example.net failed', 'connect *** failed'],
    ['https://10.1.\t2.3:8443/', 'connect 10.1.\t2.3 failed', 'connect *** failed'],
    ['https://10.1.\t2.3:8443/', 'connect 10.1.%092.3 failed', 'connect *** failed'],
    ['https://a\tb.example\t/', 'connect a\tb.example failed', 'connect *** failed'],
    ['https://a\tb.example\t/', 'connect a%09b.example failed', 'connect *** failed'],
    ['https://a\tb.example:8443/', 'connect a\tb.example failed', 'connect *** failed'],
    ['https://\t/a\tb.example/', 'connect a\tb.example failed', 'connect *** failed'],
    ['https://@\uFEFFa\tb.example/', 'connect \uFEFFa\tb.example failed', 'connect \uFEFF*** failed'],
    ['https://priv\tate.corp:8443/', 'getaddrinfo ENOTFOUND priv\tate.corp', 'getaddrinfo ENOTFOUND ***'],
    ['http://[fd0\t0::1]:8443/', 'connect [fd0\t0::1] failed', 'connect *** failed'],
    ['http://[fd0\t0::1]:8443/', 'connect fd0\t0::1 failed', 'connect *** failed'],
    ['https://x\ry.example.net:8443/', 'connect x\ry.example.net failed', 'connect *** failed'],
    // Охрана HAS_CONTROL: форма берётся только из написания с невидимым символом, иначе голый
    // loopback без порта стал бы секретом и убил бы служебную строку BiDi.
    ['http://127.0.0.1/', 'WebDriver BiDi listening on ws://127.0.0.1:41234'],
    ['http://127.0.0.1/', 'listen on 127.0.0.1 ok'],
    ['http://127.0.0.1/', 'connect 127.0.0.1 failed'],
    ['http://localhost/', 'listen on localhost ok'],
    ['http://127.0.0.1\t:4123/', 'listen on 127.0.0.1 ok'],
    // Невидимый символ вне хоста — в пути, перед хостом или в юзеринфо — не делает голый loopback
    // секретом: форму даёт только невидимый символ внутри написания адреса.
    ['http://127.0.0.1/a\tb', 'WebDriver BiDi listening on ws://127.0.0.1:41234'],
    ['http://127.0.0.1/a\tb', 'listen on 127.0.0.1 ok'],
    ['http://\t127.0.0.1/', 'listen on 127.0.0.1 ok'],
    ['http://u\tser@127.0.0.1/', 'listen on 127.0.0.1 ok'],
    ['https://10.1.2.3/a\tb', 'connect 10.1.2.3 failed', 'connect *** failed'],
  ]) {
    const secrets = secretsOf(url);
    assert.equal(leaks(line, secrets), masked !== undefined, line);
    assert.equal(scrub(line, secrets), masked ?? line, line);
  }
});

function checkAddress(url, address, hidden = true) {
  const secrets = secretsOf(url);
  const line = `connect ${address} failed`;
  assert.equal(leaks(line, secrets), hidden, line);
  const masked = scrub(line, secrets);
  assert.equal(masked, hidden ? 'connect *** failed' : line);
  assert.equal(leaks(masked, secrets), false);
}

test('секреты: после лишних слэшей хост начинается за последним @', () => {
  for (const prefix of ['\t/@', '\t/\\@', 'u\tpw@', '@', 'u@p@']) {
    const url = `https://${prefix}a\tb.example:8443/`;
    assert.equal(new URL(url).host, 'ab.example:8443');
    for (const form of ['a\tb.example', 'a%09b.example', 'a\tb.example:8443']) checkAddress(url, form);
  }
  checkAddress('https://\t\t/@\t127.0.0.1:8443/', '127.0.0.1\t:8443');
});

test('секреты: табуляция после @ переносится за имя только при наличии порта', () => {
  // Без порта табуляция после loopback может быть обычным разделителем в логе.
  checkAddress('https://@\t127.0.0.1:8443/', '127.0.0.1\t:8443');
  checkAddress('https://@\t127.0.0.1/', '127.0.0.1\t', false);
});

test('секреты: userinfo после слэша не делает секретом логин или голый loopback', () => {
  const url = 'https://\t/u\tpw@127.0.0.1:8443/';
  for (const form of ['u\tpw', '127.0.0.1', '127.0.0.1:84430']) checkAddress(url, form, false);
});

test('секреты: резолвер снимает конечную точку имени с табуляцией', () => {
  for (const url of ['https://a\tb.example.:8443/', 'https://a\tb.example.\t/', 'https://\uFEFFa\tb.example./']) {
    for (const form of ['a\tb.example', 'a%09b.example', 'a\tb.example.']) checkAddress(url, form);
  }
  checkAddress('https://a\tb.example.:8443/', 'a\tb.example:8443');
  checkAddress('https://ab.example.:8443/', 'ab.example:8443');
  checkAddress('https://ab.example./', 'ab.example');
});

test('секреты: снятие точки не даёт голый loopback или часть чужого имени', () => {
  checkAddress('https://127.0.0.1.\t/', '127.0.0.1', false);
  checkAddress('https://a\tb.example./', 'a\tb.examples', false);
});

test('секреты: у IPv6 таб перед скобкой снимается независимо от скобок и порта', () => {
  for (const name of ['fd\t00::1', 'fd\t00::1\t']) {
    for (const form of [name, `[${name}]`, `[${name}]:8443`]) checkAddress('https://[fd\t00::1\t]:8443/', form);
    checkAddress('https://[fd\t00::1\t]/', name);
  }
});

test('секреты: снятие таба перед скобкой IPv6 не скрывает служебный loopback', () => {
  for (const form of ['::1', '[::1]', '[::1]:41234']) checkAddress('https://[::1\t]/', form, false);
});

test('секреты: после BOM сохраняется порт с ведущими нулями', () => {
  for (const url of ['https://\uFEFF127.0.0.1:08443/', 'https://\uFEFF127.0.0.1:08\t443/']) {
    checkAddress(url, '127.0.0.1:08443');
    checkAddress(url, '127.0.0.1%3A08443');
  }
});

test('секреты: написание порта не скрывает голый loopback, чужой порт или номер задачи', () => {
  const url = 'https://\uFEFF127.0.0.1:08443/';
  for (const form of ['127.0.0.1', '127.0.0.1:084430', '08443', 'host.127.0.0.1:08443']) {
    checkAddress(url, form, false);
  }
  checkAddress('http://\uFEFF127.0.0.1:80/', '127.0.0.1:80', false);
});

test('секреты: при пустом хосте остаются только ключ и полные URL', () => {
  for (const url of ['file:///tmp', 'file:///', 'file:///srv/ac-run/.env', 'file://localhost/tmp',
    'file:///t\tmp', 'unix:/run/ac.sock', 'about:blank']) {
    const secrets = secretsOf(url);
    const urls = [url, new URL(url).href];
    const expected = new Set([KEY, ...urls, ...urls.map(encodeURIComponent)]);
    assert.deepEqual(new Set(secrets), expected, url);
    for (const value of expected) assert.equal(scrub(value, secrets), '***', url);
    for (const line of ['task tmp accepted', 'ls /srv/ac-run', 'file: file%3A localhost run blank']) {
      assert.equal(leaks(line, secrets), false, url);
      assert.equal(scrub(line, secrets), line, url);
    }
  }
});

test('секреты: знаки препинания без схемы не скрывают обычный текст', () => {
  for (const url of ['https://./', 'https://\t.\t/', 'https://../', 'https://-/', 'https://\t..\t/']) {
    const secrets = secretsOf(url);
    assert.deepEqual(secrets.filter(value => !/[a-z\d]/i.test(value)), [], url);
    for (const line of ['task . accepted', 'open parent/../file.txt', 'flag - set']) {
      assert.equal(scrub(line, secrets), line, url);
    }
  }
});

test('секреты: с имени без порта снимаются оба хвостовых таба', () => {
  const url = 'https://a\tb.example\t\t:8443/';
  checkAddress(url, 'a\tb.example');
  checkAddress(url, 'a\tb.example\t\t:8443');
});

test('секреты: после снятия конечной точки порт сам по себе не становится секретом', () => {
  for (const url of ['https://.:\t8443/', 'https://.\t:8443/']) {
    const secrets = secretsOf(url);
    assert.deepEqual(secrets.filter(form => !form || form.startsWith(':') || form.trim() === '8443'), [], url);
    for (const line of ['connect :\t8443 failed', 'listen on :8443 failed', 'port 12:\t8443 open']) {
      assert.equal(leaks(line, secrets), false, line);
      assert.equal(scrub(line, secrets), line, url);
    }
  }
});

test('секреты: шаблоны скрывают кириллическое имя, которого нет в списке', () => {
  const host = 'прив\tер.рф';
  const ascii = 'xn--b1agh1afd.xn--p1ai';
  const urls = [`https://${host}/`, `https://${host}`, `https://${ascii}/`, `https://${ascii}`];
  const secrets = secretsOf(urls[0]);
  // Список — инвентарь точных написаний. Шаблоны шире, поэтому потребитель вывода обязан вызывать leaks/scrub.
  const encoded = [...urls, host, 'привер.рф'].map(encodeURIComponent);
  assert.deepEqual(new Set(secrets), new Set([KEY, ascii, ...urls, ...encoded]));
  const line = `getaddrinfo ENOTFOUND ${host}`;
  assert.equal(leaks(line, secrets), true);
  assert.equal(scrub(line, secrets), 'getaddrinfo ENOTFOUND ***');
});

test('секреты: сохраняются URL, кодированные формы, порт и имя без порта', () => {
  for (const form of ['https://./', encodeURIComponent('https://./')]) checkAddress('https://./', form);
  checkAddress('https://.\t/', '.%09');
  checkAddress('https://.:8443/', '.:8443');
  checkAddress('https://a\tb.example./', 'a\tb.example');
  const secrets = secretsOf('https://svc.example.net:8443/');
  assert.equal(scrub('getaddrinfo ENOTFOUND svc.example.net', secrets), 'getaddrinfo ENOTFOUND ***');
  assert.equal(scrub('POST https://svc.example.net:8443/api/v1/ready failed', secrets), 'POST ***api/v1/ready failed');
});

test('секреты: перевод строки внутри значения стенд отвергает', () => {
  const url = 'https://a.example/';
  function check(ANTICAPTCHA_URL, ANTICAPTCHA_KEY, expected) {
    const fields = lineBreakFields({ ANTICAPTCHA_URL, ANTICAPTCHA_KEY });
    assert.deepEqual(fields, expected);
    for (const name of fields ?? []) assert.ok(name === 'ANTICAPTCHA_URL' || name === 'ANTICAPTCHA_KEY');
  }
  check('https://a\nb.example/', KEY, ['ANTICAPTCHA_URL']);
  check('https://a\rb.example/', KEY, ['ANTICAPTCHA_URL']);
  check(url, KEY.replace('_', '_\n'), ['ANTICAPTCHA_KEY']);
  check(url, KEY.replace('_', '_\r'), ['ANTICAPTCHA_KEY']);
  check('https://a\nb.example/', KEY.replace('_', '_\r'), ['ANTICAPTCHA_URL', 'ANTICAPTCHA_KEY']);
  check('\nhttps://a.example/', KEY, null);
  check('https://a.example/\r\n', KEY, null);
  check(url, `${KEY}\n`, null);
  check('https://a\tb.example/', KEY, null);
  for (const separator of ['\u2028', '\u2029']) {
    check(`https://a${separator}b.example/`, KEY, ['ANTICAPTCHA_URL']);
    check(url, KEY.replace('_', `_${separator}`), ['ANTICAPTCHA_KEY']);
    check(separator + url, KEY, null);
    check(url + separator, KEY, null);
    check(url, separator + KEY, null);
    check(url, KEY + separator, null);
  }
  assert.equal(lineBreakFields({}), null);
});

test('контрольное чтение: крайние переводы строки не попадают в адрес и заголовок', async () => {
  const requests = [];
  const reader = createServiceReader({
    url: 'https://a.example/\n',
    key: '\nac_00000000000000000000000000000000',
    taskPath: '/api/v1/task',
    fetchImpl: async (url, { headers }) => {
      requests.push([url, headers.Authorization]);
      return { status: 200, json: async () => ({ task_id: 1 }) };
    },
  });
  await reader.fetchTask(1);
  assert.deepEqual(requests, [['https://a.example/api/v1/task/1', 'Bearer ac_00000000000000000000000000000000']]);
});

test('секреты: вывод читается построчно, и кусок строки секрета не накрывает', async () => {
  for (const [url, output, expected] of [
    ['https://10.1.2.3:8\n080/', 'connect 10.1.2.3:8\n080 failed', [true, false]],
    ['http://127.0.0.1:8\n0/', 'connect 127.0.0.1:8\n0 failed', [false, false]],
  ]) {
    const secrets = secretsOf(url);
    const found = [];
    for await (const line of createInterface({ input: Readable.from([output]) })) {
      found.push(leaks(line, secrets));
    }
    assert.deepEqual(found, expected);
    assert.deepEqual(lineBreakFields({ ANTICAPTCHA_URL: url, ANTICAPTCHA_KEY: KEY }), ['ANTICAPTCHA_URL']);
  }
});

test('секреты: ключ ищется подстрокой, даже если похож на имя хоста', () => {
  const secrets = secretsFrom({ ANTICAPTCHA_URL: 'https://anticaptcha.example.com', ANTICAPTCHA_KEY: 'synthetic-key' });
  assert.ok(leaks('xsynthetic-keyx', secrets));
  assert.equal(scrub('xsynthetic-keyx', secrets), 'x***x');
});

test('адрес сервиса с базой и слэшем на конце: форма без слэша тоже секрет, база в выводе не остаётся', () => {
  const secrets = secretsFrom({ ANTICAPTCHA_URL: 'https://anticaptcha.example.com/base/', ANTICAPTCHA_KEY: KEY });
  assert.ok(secrets.includes('https://anticaptcha.example.com/base'));
  // Одного имени хоста мало: от адреса остался бы хвост «/base».
  assert.equal(scrub('GET https://anticaptcha.example.com/base 200', secrets), 'GET *** 200');
});

test('строка запуска Firefox чиста при заглушке на loopback, имя реального сервиса в ней — утечка', () => {
  const line = host => `[/work/x][debug] Firefox stderr: WebDriver BiDi listening on ws://${host}:41234`;
  const known = address => secretsFrom({ ANTICAPTCHA_URL: address, ANTICAPTCHA_KEY: FAKE_KEY });
  const stub = known('http://127.0.0.1:36989');
  assert.equal(leaks(line('127.0.0.1'), stub), false);
  assert.equal(scrub(line('127.0.0.1'), stub), line('127.0.0.1'), 'маска служебную строку не портит');
  assert.equal(leaks(line('anticaptcha.example.com'), known('https://anticaptcha.example.com')), true);
});

// Два SIGINT подряд — это один Ctrl+C от терминала и npx, поэтому их обрывает срок, а не повтор.
const signals = [['SIGTERM', [], 143], ['SIGHUP', [], 129], ['SIGINT', [], 130], ['SIGINT', [100], 130], ['SIGINT', [500], 130], ['SIGINT', [1100], 130]];
for (const [signal, pauses, code] of signals) {
  test(`${signal} ${pauses.length ? `и ещё один через ${pauses[0]} мс` : 'один раз'}, teardown завис: каталог убран`, { concurrency: true }, async t => {
    const { base, env } = sandbox(t);
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
const { openRunDir } = await import(${url('tests/e2e/paths.mjs')});
openRunDir({ deadlineMs: 1500 });
process.on('SIGINT', () => {}); // раннер Playwright сигнал принял, но завершиться не может
setInterval(() => {}, 1000);
console.log('готов');`], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => child.kill('SIGKILL'));
    const exit = once(child, 'exit');
    await once(child.stdout, 'data');
    assert.equal(runDirs(base).length, 1);
    child.kill(signal);
    for (const pause of pauses) {
      await sleep(pause);
      child.kill(signal);
    }
    assert.equal((await exit)[0], code);
    assert.deepEqual(runDirs(base), []);
  });
}

test('базовый каталог: важно, куда путь ведёт на деле', t => {
  const { base } = sandbox(t);
  const [root, outside] = [join(base, 'checkout'), join(base, 'outside')];
  mkdirSync(join(root, 'inner'), { recursive: true });
  mkdirSync(outside);
  symlinkSync(join(root, 'inner'), join(outside, 'into'));
  symlinkSync(outside, join(root, 'out'));
  for (const path of ['relative', root, join(root, 'new/deep'), `${outside}/../checkout/x`, join(outside, 'into/x')]) {
    assert.throws(() => resolveBase(path, root), /ANTICAPTCHA_E2E_TMP/, path);
  }
  for (const [path, real] of [[join(outside, 'x'), join(outside, 'x')], [`${root}/../outside`, outside],
    [join(root, 'out/x'), join(outside, 'x')], [`${root}-other`, `${root}-other`]]) {
    assert.equal(resolveBase(path, root), real);
  }
});

test('след в дереве — и каталог, и висячий симлинк', t => {
  const { base } = sandbox(t);
  assertTreeClean(base);
  symlinkSync(join(base, 'нет'), join(base, 'playwright-report'));
  assert.throws(() => assertTreeClean(base), /playwright-report/);
});

test('сообщения стенда не повторяют строк из DOM и ответа сервиса', async t => {
  const secret = `synthetic-${CANARY}`;
  const widget = values => ({ evaluateAll: async () => values });
  const scope = values => ({ locator: () => ({ nth: () => widget(values) }) });
  const reader = body => createServiceReader({ url: `https://${HOST}`, key: KEY, taskPath: '/t',
    fetchImpl: async () => { if (body) return new Response(JSON.stringify(body)); throw new Error(`${HOST} ${KEY}`); } });
  for (const [name, action, expected] of [
    ['причина в DOM', () => waitForState(scope(['failed', secret, '1']), { type: 'turnstile', state: 'injected' }), /причина: значение вне контракта/],
    ['номер в DOM', () => taskIdOf(widget(['injected', null, secret])), /номер задачи/],
    ['status сервиса', () => reader({ task_id: 1, status: secret }).answer(1, 'token'), /статус: значение вне контракта/],
    ['номер от сервиса', () => reader({ task_id: secret }).answer(1, 'token'), /не о задаче 1/],
    ['ошибка fetch', () => reader(null).answer(1, 'token'), /HTTP нет/],
  ]) {
    await t.test(name, async () => {
      const error = await action().then(() => null, reason => reason);
      assert.match(error.message, expected);
      for (const text of [secret, HOST, KEY]) assert.ok(!`${error.message}${error.stack}`.includes(text));
    });
  }
  assert.ok(!contradictsRefusal({ status: secret, result: { text: 'x' } }).includes(secret));
  // Причина из словаря наружу проходит: без неё отказ не разобрать.
  assert.equal((await readWidget(widget(['failed', REASON.QUOTA, null]))).cause, REASON.QUOTA);
});

test('узел страницы в expect() не передать: Playwright напечатал бы его разметку', () => {
  const expect = guardExpect(Object.assign(value => value, { poll: () => 'poll' }));
  assert.throws(() => expect({ evaluate() {}, locator() {} }), /получил узел или страницу/);
  assert.throws(() => expect({ locator() {}, frameLocator() {} }), /получил узел или страницу/);
  assert.equal(expect(5), 5);
  assert.equal(expect.poll(), 'poll');
});
