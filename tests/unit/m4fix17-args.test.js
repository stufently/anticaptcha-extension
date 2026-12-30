// --output чужого каталога: раннер очищает его раньше globalSetup, поэтому отказ обязан прийти до
// запуска. Там, где важен порядок, работает настоящий раннер на крошечном проекте без браузера.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { allowedArgs } from '../e2e/args.mjs';
import { ROOT } from '../e2e/paths.mjs';

const CONTROL = 'чужое';
const BUILT = ['chrome', 'firefox'].every(name => existsSync(join(ROOT, 'dist', name, 'manifest.json')));
const url = path => JSON.stringify(new URL(path, `file://${ROOT}/`).href);

function sandbox(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'm4fix17-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { ...process.env, ANTICAPTCHA_E2E_TMP: base };
  for (const name of ['NODE_TEST_CONTEXT', 'ANTICAPTCHA_E2E_RUN', 'ANTICAPTCHA_E2E_LEASE', 'FORCE_COLOR']) delete env[name];
  Object.assign(env, { ANTICAPTCHA_E2E: '1', ANTICAPTCHA_URL: 'https://anticaptcha.example.com',
    ANTICAPTCHA_KEY: 'ac_00000000000000000000000000000000' });
  const write = (path, text) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
    return join(base, path);
  };
  const control = write('control/keep.txt', CONTROL);
  return { base, env, write, control, target: join(base, 'control') };
}

test('список аргументов закрыт, а отказ не повторяет сам аргумент', () => {
  for (const [argv, passed] of [
    [[], []],
    [['--list', '-x'], ['--list', '-x']],
    [['02-turnstile', 'tests/e2e/10-image-text.spec.mjs:106'], ['02-turnstile', 'tests/e2e/10-image-text.spec.mjs:106']],
    [['-g', 'два виджета', '--reporter', 'line'], ['--grep=два виджета', '--reporter=line']],
    [['-g', '--output=x'], ['--grep=--output=x']], // значение, а не второй флаг
    [['--max-failures=1'], ['--max-failures=1']],
  ]) assert.deepEqual(allowedArgs(argv), passed, argv.join(' '));
  for (const argv of [
    ['--output', 'secret'], ['--output=secret'], ['--last-failed-file=secret'], ['--config=secret'], ['-c', 'secret'],
    ['--reporter=html'], ['--reporter', 'json'], ['--trace=on'], ['--update-snapshots'], ['--workers=2'], ['--ui'],
    ['--list=secret'], ['--max-failures', '-1'], ['-g'], ['--'], ['../secret'], ['/secret'], [''],
  ]) {
    assert.throws(() => allowedArgs(argv), ({ message }) =>
      /^аргумент №\d не разрешён/.test(message) && !message.includes('secret'), argv.join(' '));
  }
});

/** Обёртка с заглушкой вместо docker: та делает то, что сделал бы раннер, — очищает каталог target. */
function wrapper(t) {
  const { base, env, write, control, target } = sandbox(t);
  chmodSync(write('bin/docker', `#!${process.execPath}
const { rmSync, writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(join(base, 'argv.json'))}, JSON.stringify(process.argv.slice(2)));
rmSync(${JSON.stringify(target)}, { recursive: true, force: true });\n`), 0o700);
  env.PATH = `${join(base, 'bin')}:${env.PATH}`;
  const launch = (...args) => spawnSync(process.execPath, [join(ROOT, 'tools/e2e.mjs'), ...args], { env, encoding: 'utf8' });
  return { base, env, write, control, target, launch, seen: join(base, 'argv.json') };
}

for (const field of ['ANTICAPTCHA_KEY', 'ANTICAPTCHA_URL']) {
  test(`обёртка: перевод строки внутри ${field} останавливает запуск до docker`, t => {
    const { env, launch, seen } = wrapper(t);
    env[field] = env[field].replace('a', 'a\n');
    const result = launch();
    assert.equal(result.status, 1);
    assert.equal(result.stderr, `e2e: ${field}: перевод строки внутри значения, построчный вывод не замаскировать\n`);
    assert.equal(result.stdout, '');
    assert.ok(!existsSync(seen));
  });
}

test('обёртка: --list отвергает неверный URL и схемы кроме HTTP(S) до docker', t => {
  const { env, launch, seen } = wrapper(t);
  for (const address of ['file:///tmp', 'unix:/run/ac.sock', 'ftp://10.1.2.3/', 'about:blank',
    'https://', 'https://svc.example.net/a b']) {
    env.ANTICAPTCHA_URL = address;
    const { status, stderr, stdout } = launch('--list');
    assert.equal(status, 1);
    assert.equal(stderr, 'e2e: ANTICAPTCHA_URL не похож на URL\n');
    assert.equal(stdout, '');
    assert.ok(!existsSync(seen));
  }
});

test('обёртка: --list принимает HTTP и HTTPS', t => {
  if (!BUILT) return t.skip('нет сборки dist/chrome и dist/firefox');
  const { env, launch, seen } = wrapper(t);
  for (const address of ['http://127.0.0.1:4123/', 'https://svc.example.net/']) {
    env.ANTICAPTCHA_URL = address;
    assert.equal(launch('--list').status, 0);
    assert.ok(existsSync(seen));
  }
});

test('обёртка: запрещённый аргумент не доходит до docker, чужой каталог цел', t => {
  const { control, target, launch, seen } = wrapper(t);
  for (const args of [['--output', target], [`--output=${target}`]]) {
    const { status, stderr } = launch(...args);
    assert.equal(status, 1);
    assert.match(stderr, /не разрешён/);
    assert.ok(!stderr.includes(target));
    assert.equal(readFileSync(control, 'utf8'), CONTROL);
  }
  assert.ok(!existsSync(seen), 'docker не вызван');
});

test('обёртка: секрет в --grep не попадает в вывод и не доходит до docker', t => {
  if (!BUILT) return t.skip('нет сборки dist/chrome и dist/firefox');
  const { env, launch, seen } = wrapper(t);
  const secrets = [env.ANTICAPTCHA_KEY, env.ANTICAPTCHA_URL];
  for (const value of secrets) {
    const { status, stdout, stderr } = launch('-x', `--grep=${value}`);
    assert.equal(status, 1);
    assert.equal(stderr, 'e2e: секрет в аргументах запуска\n');
    for (const secret of secrets) assert.ok(!(stdout + stderr).includes(secret));
    assert.ok(!existsSync(seen), 'docker не вызван');
  }
  return undefined;
});

test('обёртка: разрешённый прогон видит исходники только на чтение', t => {
  if (!BUILT) return t.skip('нет сборки dist/chrome и dist/firefox');
  const { env, launch, seen } = wrapper(t);
  assert.equal(launch('-g', 'два виджета').status, 0);
  const argv = JSON.parse(readFileSync(seen, 'utf8'));
  const mounts = argv.filter((_arg, index) => argv[index - 1] === '-v');
  assert.equal(mounts.length, 1);
  assert.match(mounts[0], /:\/work:ro$/);
  assert.equal(argv[argv.indexOf('--add-host') + 1], 'example.com:127.0.0.1', 'имя фикстур для Firefox');
  assert.deepEqual(argv.slice(-3), ['test', '--workers=1', '--grep=два виджета']);
  for (const name of ['ANTICAPTCHA_KEY', 'ANTICAPTCHA_URL']) {
    assert.ok(!argv.join().includes(env[name]), `значения ${name} в аргументах нет`);
  }
  return undefined;
});

test('обёртка: docker убит сигналом — код не 0, сигнал назван', t => {
  if (!BUILT) return t.skip('нет сборки dist/chrome и dist/firefox');
  const { launch, write } = wrapper(t);
  for (const [signal, code] of [['SIGTERM', 143], ['SIGKILL', 137]]) {
    write('bin/docker', `#!${process.execPath}\nprocess.kill(process.pid, '${signal}');\nsetInterval(() => {}, 1000);\n`);
    const { status, stderr } = launch();
    assert.equal(status, code, signal);
    assert.equal(stderr, `e2e: прогон прерван, docker завершён сигналом ${signal}\n`);
  }
  return undefined;
});

test('обёртка: без любой из двух сборок docker не запускается', t => {
  const { base, env, write, seen } = wrapper(t);
  // Корень обёртка считает от своего файла: копия не зависит от dist/ рабочего дерева.
  for (const path of ['tools/e2e.mjs', ...['args', 'paths', 'secrets', 'serve'].map(name => `tests/e2e/${name}.mjs`)]) {
    cpSync(join(ROOT, path), join(base, 'copy', path));
  }
  write('copy/node_modules/playwright/package.json', '{"version":"0.0.0"}');
  for (const name of ['chrome', 'firefox']) {
    rmSync(join(base, 'copy/dist'), { recursive: true, force: true });
    write(`copy/dist/${name}/manifest.json`, '{}');
    const { status, stderr } = spawnSync(process.execPath, [join(base, 'copy/tools/e2e.mjs')], { env, encoding: 'utf8' });
    assert.equal(status, 1, `есть только ${name}`);
    assert.equal(stderr, 'e2e: нужны обе сборки, dist/chrome и dist/firefox — сначала выполните npm run build\n');
  }
  assert.ok(!existsSync(seen), 'docker не вызван');
});

test('обёртка: без флага — пропуск, с флагом и без кредов — ошибка с именами переменных', t => {
  const { env, launch, seen } = wrapper(t);
  const { ANTICAPTCHA_URL: address, ANTICAPTCHA_KEY: key } = env;
  // undefined — переменной нет, '' — так в CI приходит незаданный секрет.
  for (const [values, status, missing] of [
    [{ ANTICAPTCHA_KEY: undefined }, 1, ['ANTICAPTCHA_KEY']],
    [{ ANTICAPTCHA_KEY: '' }, 1, ['ANTICAPTCHA_KEY']],
    [{ ANTICAPTCHA_URL: '' }, 1, ['ANTICAPTCHA_URL']],
    [{ ANTICAPTCHA_URL: '', ANTICAPTCHA_KEY: '' }, 1, ['ANTICAPTCHA_URL', 'ANTICAPTCHA_KEY']],
    [{ ANTICAPTCHA_E2E: undefined }, 0],
    [{ ANTICAPTCHA_E2E: undefined, ANTICAPTCHA_KEY: undefined }, 0],
  ]) {
    Object.assign(env, { ANTICAPTCHA_E2E: '1', ANTICAPTCHA_URL: address, ANTICAPTCHA_KEY: key }, values);
    const label = JSON.stringify(values, (_name, value) => value ?? null);
    const result = launch();
    assert.equal(result.status, status, label);
    if (missing) {
      assert.equal(result.stderr, `e2e: ANTICAPTCHA_E2E=1, но не заданы: ${missing.join(', ')}\n`, label);
      assert.equal(result.stdout, '', label);
    } else assert.match(result.stdout, /^skipped: /, label);
    for (const secret of [address, key]) assert.ok(!(result.stdout + result.stderr).includes(secret), label);
    assert.ok(!existsSync(seen), `docker не вызван: ${label}`);
  }
});

test('раннер напрямую: без запрета --output стирает чужой каталог, с конфигом стенда — нет', t => {
  const run = ({ base, env, write }, config, args) => {
    write('project/playwright.config.mjs', config);
    write('project/a.spec.mjs', `import { test } from ${url('node_modules/playwright/test.mjs')};\ntest('пусто', () => {});\n`);
    return spawnSync(process.execPath, [join(ROOT, 'node_modules/playwright/cli.js'), 'test', '-c', join(base, 'project'), ...args],
      { cwd: join(base, 'project'), env, encoding: 'utf8', timeout: 60_000 });
  };
  // Контроль: опасность настоящая, и этот проект её воспроизводит.
  const bare = sandbox(t);
  assert.equal(run(bare, "export default { testDir: '.' };\n", ['--output', bare.target]).status, 0);
  assert.ok(!existsSync(bare.control), 'без запрета файл гибнет');

  const guarded = `import config from ${url('playwright.config.mjs')};
export default { ...config, testDir: '.', globalSetup: undefined };\n`;
  for (const args of [dir => ['--output', dir], dir => [`--output=${dir}`]]) {
    const box = sandbox(t);
    const { status, stdout, stderr } = run(box, guarded, args(box.target));
    assert.notEqual(status, 0);
    assert.match(stdout + stderr, /уберите --output/);
    assert.equal(readFileSync(box.control, 'utf8'), CONTROL);
  }
});
