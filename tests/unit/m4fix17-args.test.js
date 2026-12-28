// --output чужого каталога: раннер очищает его раньше globalSetup, поэтому отказ обязан прийти до
// запуска. Там, где важен порядок, работает настоящий раннер на крошечном проекте без браузера.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { allowedArgs } from '../e2e/args.mjs';
import { ROOT } from '../e2e/paths.mjs';

const CONTROL = 'чужое';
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
  return { env, control, target, launch, seen: join(base, 'argv.json') };
}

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

test('обёртка: разрешённый прогон видит исходники только на чтение', t => {
  if (!existsSync(join(ROOT, 'dist/chrome/manifest.json'))) return t.skip('нет сборки dist/chrome');
  const { env, launch, seen } = wrapper(t);
  assert.equal(launch('-g', 'два виджета').status, 0);
  const argv = JSON.parse(readFileSync(seen, 'utf8'));
  const mounts = argv.filter((_arg, index) => argv[index - 1] === '-v');
  assert.equal(mounts.length, 1);
  assert.match(mounts[0], /:\/work:ro$/);
  assert.deepEqual(argv.slice(-3), ['test', '--workers=1', '--grep=два виджета']);
  assert.ok(!argv.join().includes(env.ANTICAPTCHA_KEY), 'ключа в аргументах нет');
  return undefined;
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
