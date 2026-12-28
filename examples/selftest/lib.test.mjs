// Самопроверка обвязки без браузера и сети: node --test examples/selftest/lib.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const LIB = new URL('../lib/', import.meta.url);
const KEY = `ac_${'0'.repeat(32)}`;
const URL_V6 = 'http://user:pass-word@[2001:db8::7]:8443';
const ENV = { ...process.env, ANTICAPTCHA_URL: URL_V6, ANTICAPTCHA_KEY: KEY, AC_EXAMPLE_TOKEN: 'expected-token' };

/** Код в отдельном процессе с адресом и ключом в окружении: модули читают их при загрузке. */
const run = (code, env = ENV) =>
  spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
const lib = name => JSON.stringify(new URL(name, LIB).href);

test('чужой текст: ни одно представление секрета не попадает в вывод', () => {
  const base64 = Buffer.from(KEY).toString('base64');
  const forms = {
    'как есть': KEY,
    base64,
    'base64 со сдвигом': Buffer.from(`x:${KEY}`).toString('base64'),
    'двойное экранирование': JSON.stringify(JSON.stringify(`${KEY}"${URL_V6}`)),
    'перенос строки': `${KEY.slice(0, 12)}\n${KEY.slice(12)}`,
    'IPv6 со скобками': 'connect [2001:db8::7]:8443',
    'IPv6 без скобок': 'connect 2001:db8::7 port 8443',
    'имя, похожее на файл': 'connect captcha.example.com.py:8443',
  };
  const code = `
    import { describe, forwardDiagnostics } from ${lib('redact.mjs')};
    import { printReport } from ${lib('report.mjs')};
    import { Readable } from 'node:stream';
    const text = process.env.SAMPLE;
    printReport({ example: 'x', exception: describe(new TypeError(text)), error: text, version: text,
      status: text, extra: text, widgets: [{ type: text, state: text, error: text }],
      events: [{ name: text, error: text }] });
    forwardDiagnostics(Readable.from([text + '\\nTypeError: net::ERR_FAILED\\n']));`;
  for (const [name, sample] of Object.entries(forms)) {
    const { status, stdout, stderr } = run(code, { ...ENV, SAMPLE: sample });
    assert.equal(status, 0, stderr);
    assert.match(stderr, /TypeError ERR_FAILED/, 'коды ошибок остаются видны');
    for (const line of sample.split('\n')) {
      assert.ok(!(stdout + stderr).includes(line), `${name}: значение попало в вывод`);
    }
    assert.doesNotMatch(stdout + stderr, /0{12}|2001:db8|8443/, name);
  }
});

test('маска в AC_EXAMPLE_DEBUG=1: известные представления скрыты, граница известна', () => {
  const cases = [
    [KEY, true],
    [Buffer.from(KEY).toString('base64'), true],
    [encodeURIComponent(URL_V6), true],
    ['[2001:db8::7]', true],
    ['2001:db8::7', true],
    ['expected-token', true],
    // Описанная в README граница: такие виды маска не узнаёт.
    [Buffer.from(`x:${KEY}`).toString('base64'), false],
    [`${KEY.slice(0, 12)}\n${KEY.slice(12)}`, false],
  ];
  const code = `import { describe } from ${lib('redact.mjs')}; console.log(describe(new Error(process.env.SAMPLE)));`;
  for (const [sample, hidden] of cases) {
    const { stdout, stderr } = run(code, { ...ENV, AC_EXAMPLE_DEBUG: '1', SAMPLE: `до ${sample} после` });
    assert.equal(stdout.trim(), `до ${hidden ? '***' : sample} после`, stderr);
  }
});

test('адрес, ключ и токен изъяты из окружения дочерних процессов', () => {
  const { status, stdout, stderr } = run(`
    import { withWorkspace, startFixtures } from ${lib('process.mjs')};
    import { spawnSync } from 'node:child_process';
    await withWorkspace({}, async ({ defer, inspectEnvironment }) => {
      await startFixtures(defer);
      const { stdout } = spawnSync(process.execPath, ['-p', 'Object.keys(process.env).join()'], { encoding: 'utf8' });
      console.log(JSON.stringify({ names: stdout.trim().split(','), ...inspectEnvironment() }));
    });`);
  assert.equal(status, 0, stderr);
  const { names, processes, clean } = JSON.parse(stdout);
  assert.deepEqual({ processes, clean }, { processes: 1, clean: true });
  // Только свойства прогона: в окружении CI или агента бывают чужие *_TOKEN.
  assert.deepEqual(names.filter(name => ['ANTICAPTCHA_URL', 'ANTICAPTCHA_KEY', 'AC_EXAMPLE_TOKEN'].includes(name)), []);
});

test('проверка окружения замечает утечку', () => {
  const { stdout, stderr } = run(`
    import { withWorkspace } from ${lib('process.mjs')};
    import { spawn } from 'node:child_process';
    await withWorkspace({}, async ({ inspectEnvironment }) => {
      const child = spawn('sleep', ['30'], { env: { ...process.env, ANTICAPTCHA_KEY: 'leak' } });
      await new Promise(resolve => child.once('spawn', resolve));
      console.log(JSON.stringify(inspectEnvironment()));
    });`);
  assert.deepEqual(JSON.parse(stdout || 'null'), { processes: 1, clean: false }, stderr);
});

test('каталог удаляется, а сбой уборки попадает в отчёт', () => {
  const { stdout, stderr } = run(`
    import fs, { existsSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { withWorkspace } from ${lib('process.mjs')};
    const report = {};
    let kept;
    await withWorkspace(report, async ({ directory }) => {
      kept = directory;
      writeFileSync(directory + '/secret', '');
      const { readFileSync } = fs;
      fs.readFileSync = (path, ...rest) => {
        if (String(path).startsWith('/proc/')) throw Object.assign(new Error('x'), { code: 'EIO' });
        return readFileSync(path, ...rest);
      };
      syncBuiltinESMExports();
    });
    console.log(JSON.stringify({ exists: existsSync(kept), problems: report.cleanup.problems.length }));`);
  assert.deepEqual(JSON.parse(stdout || 'null'), { exists: false, problems: 1 }, stderr);
});

test('contract.js: вердикт solve зависит от точного значения поля', () => {
  const contract = vm.runInNewContext(readFileSync(new URL('contract.js', LIB), 'utf8').trim(), {
    get document() { return page; }, get window() { return page.window; },
  });
  let page;
  const verdict = (value, token) => {
    const attrs = { 'data-anticaptcha-widget': 'turnstile', 'data-anticaptcha-state': 'injected' };
    const root = { 'data-anticaptcha': '1', 'data-anticaptcha-status': 'solved' };
    const node = {
      getAttribute: name => attrs[name] ?? null, hasAttribute: () => true,
      querySelectorAll: () => [{ name: 'cf-turnstile-response', value }],
    };
    page = {
      documentElement: { getAttribute: name => root[name] ?? null }, querySelectorAll: () => [node],
      window: { __anticaptchaEvents: [{ name: 'anticaptcha:solved' }] },
    };
    const { verdict: result, widgets: [{ tokenMatches }] } = JSON.parse(contract('solve', token));
    return [result, tokenMatches];
  };
  const cases = [
    ['token-a', 'token-a', ['ok', true]],
    ['token-b', 'token-a', ['failed', false]],
    ['token-a ', 'token-a', ['failed', false]],
    ['', 'token-a', ['failed', false]],
    ['token-b', null, ['ok', null]], // настоящий сервис: сверять не с чем
    [' ', null, ['failed', null]],
  ];
  for (const [value, token, expected] of cases) assert.deepEqual(verdict(value, token), expected, `«${value}» / ${token}`);
});

const GOOD = { type: 'turnstile', input_data: { site_key: '1x00000000000000000000AA',
  page_url: 'http://example.com/turnstile.html', render_mode: 'widget' } };
const withInput = patch => ({ ...GOOD, input_data: { ...GOOD.input_data, ...patch } });
// step: [метод, тело] — GET идёт на номер задачи из ответа, а до него на первый попавшийся.
const CLIENT = `
  const base = process.env.ANTICAPTCHA_URL + '/api/v1/task';
  const headers = { Authorization: 'Bearer ' + process.env.ANTICAPTCHA_KEY };
  let id = 1;
  for (const [method, body] of JSON.parse(process.env.STEPS)) {
    const response = await fetch(method === 'GET' ? base + '/' + id : base, { method, headers, body });
    const reply = await response.json();
    id = reply.task_id ?? id;
    if (reply.result && reply.result.token !== process.env.AC_EXAMPLE_TOKEN) process.exit(3);
  }`;
const post = body => ['POST', typeof body === 'string' ? body : JSON.stringify(body)];

const SEQUENCES = {
  'верная последовательность': [[post(GOOD), ['GET']], [200, 200], 0],
  'адрес с портом (Firefox)': [[post(withInput({ page_url: 'http://example.com:4321/turnstile.html' })), ['GET']], [200, 200], 0],
  'proxy с портом': [[post(withInput({ proxy: 'http://u:p@proxy.example.com:3128' })), ['GET']], [200, 200], 0],
  'GET раньше POST': [[['GET'], post(GOOD)], [409, 409], 1],
  'второй POST': [[post(GOOD), post(GOOD)], [200, 409], 1],
  'пустое тело': [[post('')], [422], 1, ['json']],
  'битый JSON': [[post('{"type":')], [422], 1, ['json']],
  'не объект': [[post('[]')], [422], 1, ['json']],
  'другой тип': [[post({ ...GOOD, type: 'hcaptcha' })], [422], 1, ['type']],
  'нет input_data': [[post({ type: 'turnstile' })], [422], 1, ['input_data']],
  'чужой ключ сайта': [[post(withInput({ site_key: 'other' }))], [422], 1, ['site_key']],
  'чужая страница': [[post(withInput({ page_url: 'http://example.org/turnstile.html' }))], [422], 1, ['page_url']],
  'адрес с query': [[post(withInput({ page_url: `${GOOD.input_data.page_url}?q=1` }))], [422], 1, ['page_url']],
  'proxy без порта': [[post(withInput({ proxy: 'proxy.example.com' }))], [422], 1, ['proxy']],
  'слишком большое тело': [[post('x'.repeat(70_000))], [413], 1],
};
for (const [name, [steps, statuses, code, problems]] of Object.entries(SEQUENCES)) {
  test(`заглушка: ${name}`, () => {
    const stub = spawnSync(process.execPath, [fileURLToPath(new URL('stub-service.mjs', LIB)),
      process.execPath, '--input-type=module', '-e', CLIENT],
    { env: { ...process.env, STEPS: JSON.stringify(steps) }, encoding: 'utf8' });
    const { stub: result, seen } = JSON.parse(stub.stdout);
    assert.equal(stub.status, code, stub.stderr);
    assert.equal(result, code ? 'failed' : 'ok');
    assert.deepEqual(seen.map(({ status }) => status), statuses);
    if (problems) assert.deepEqual(seen[0].problems, problems);
  });
}

test('SIGTERM: процессы остановлены, каталог удалён', { skip: !existsSync('/proc') }, async () => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withWorkspace, startFixtures } from ${lib('process.mjs')};
    await withWorkspace({}, async ({ directory, defer }) => {
      console.log(JSON.stringify({ directory, port: await startFixtures(defer) }));
      await new Promise(resolve => setTimeout(resolve, 30_000));
    });`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [line] = await once(child.stdout, 'data');
  const { directory, port } = JSON.parse(line);
  child.kill('SIGTERM');
  assert.equal((await once(child, 'exit'))[0], 143);
  assert.ok(!existsSync(directory));
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});
