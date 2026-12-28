// Каталог прогона и утечки. Там, где важен порядок действий Playwright, запускается настоящий
// установленный раннер на крошечном проекте без браузера: ни сети, ни сервиса он не трогает.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { REASON } from '../../src/shared/reasons.js';
import { taskIdOf, waitForState } from '../e2e/helpers.mjs';
import { assertTreeClean, resolveBase, ROOT } from '../e2e/paths.mjs';
import { guardExpect, readWidget } from '../e2e/safe.mjs';
import { CANARY, findLeaks, LEAK, secretsFrom, syntheticToken } from '../e2e/secrets.mjs';
import { contradictsRefusal, createServiceReader } from '../e2e/service.mjs';

const RUN = 'reused-run-id';
const KEY = `ac_${'1'.repeat(32)}`; // синтетический
const HOST = 'service.invalid';
const TOKEN = 'synthetic.token-value';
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
  if (!existsSync(join(ROOT, 'dist/chrome/manifest.json'))) return t.skip('нет сборки dist/chrome');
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
