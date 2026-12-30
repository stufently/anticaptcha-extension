// Подпись xpi против локальной заглушки AMO. Настоящий addons.mozilla.org не вызывается.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEADLINES } from '../../tools/amo.mjs';
import { JSZip } from '../../tools/check-package.mjs';
import { main } from '../../tools/sign-firefox.mjs';
import { GUID, ISSUER, SECRET, startAmo, VERSION } from './amo-stub.js';

const FILES = {
  'manifest.json': JSON.stringify({
    manifest_version: 3, name: 'stub', version: VERSION,
    browser_specific_settings: { gecko: { id: GUID } },
  }),
  'background.js': 'void 0;',
  'icons/note.txt': 'icon',
};
const KEYS = { AMO_JWT_ISSUER: ISSUER, AMO_JWT_SECRET: SECRET };
const EXISTING = { id: 7, channel: 'unlisted', source: 'https://example.com/s.zip', file: { status: 'unreviewed' } };
const FAST = { interval: 1 };
// Интервал длиннее дедлайна: время выходит сразу после первого ответа, и тест не зависит от скорости машины.
const IMPATIENT = { interval: DEADLINES.APPROVAL_MS };
const packed = () => Object.entries(FILES).reduce((zip, [name, text]) => zip.file(name, text), new JSZip())
  .generateAsync({ type: 'nodebuffer' });

/** Прогон main против заглушки; submit по умолчанию — ошибка: сценарий не должен ничего отправлять. */
async function stand(t, state, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ac-sign-test-'));
  const amo = await startAmo(state);
  t.after(async () => {
    await amo.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sourceDir = join(root, 'firefox');
  mkdirSync(join(sourceDir, 'icons'), { recursive: true });
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(sourceDir, name), text);
  const output = join(root, 'signed/firefox.xpi');
  return async (env = KEYS, extra = {}) => {
    rmSync(join(root, 'out'), { force: true });
    const lines = [];
    const code = await main({
      env: { ...env, GITHUB_OUTPUT: join(root, 'out') }, print: line => lines.push(line), sourceDir, output,
      baseUrl: amo.baseUrl, submit: () => assert.fail('лишняя отправка'),
      makeArchive: async path => writeFileSync(path, 'sources'), ...FAST, ...options, ...extra,
    });
    const text = lines.join('\n');
    for (const secret of [ISSUER, SECRET.slice(0, 8), ...state.tokens.map(token => token.replace('JWT ', ''))]) {
      assert.ok(!text.includes(secret), 'секрет или JWT в выводе');
    }
    const signed = existsSync(join(root, 'out')) && readFileSync(join(root, 'out'), 'utf8') === 'signed=true\n';
    assert.equal(signed, existsSync(output), 'признак подписи расходится с файлом');
    return { code, text, signed, sourceDir };
  };
}

test('секреты: без обоих подписи нет и код 0, с одним — ошибка; в AMO никто не ходит', async t => {
  const state = {};
  const sign = await stand(t, state);
  for (const [env, code, message] of [
    [{ AMO_JWT_ISSUER: '', AMO_JWT_SECRET: ' ' }, 0, /::warning::.*неподписанным/],
    [{ AMO_JWT_ISSUER: ISSUER }, 1, /Не задан AMO_JWT_SECRET/],
    [{ AMO_JWT_SECRET: SECRET }, 1, /Не задан AMO_JWT_ISSUER/],
  ]) {
    const result = await sign(env);
    assert.deepEqual([result.code, result.signed], [code, false]);
    assert.match(result.text, message);
  }
  assert.deepEqual(state.calls, []);
  const script = fileURLToPath(new URL('../../tools/sign-firefox.mjs', import.meta.url));
  const command = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { AMO_JWT_ISSUER: ISSUER } });
  assert.equal(command.status, 1, command.stdout + command.stderr);
});

test('существующая версия: продолжение без повторной отправки', { timeout: 20_000 }, async t => {
  for (const [name, state, code, message] of [
    ['временные сбои опроса', { faults: { 'GET version': [503, 429, 500], 'GET file': [502] } }, 0, /совпадает/],
    ['нет исходников', { version: { ...EXISTING, source: null } }, 0, /догружаю/],
    ['исходники уже не принимают', { version: { ...EXISTING, source: null, is_source_editable: false } }, 0, /::warning::/],
    ['канал listed', { version: { ...EXISTING, channel: 'listed' } }, 1, /в канале listed/],
    ['отказ', { version: { ...EXISTING, file: { status: 'disabled' } } }, 1, /отклонена или отключена/],
    ['отключена владельцем', { version: { ...EXISTING, is_disabled: true } }, 1, /отклонена или отключена/],
    ['нет доступа', { faults: { 'GET version': [401] } }, 1, /проверьте секреты/],
    ['чужое дополнение', { faults: { 'GET version': [403] } }, 1, /проверьте секреты/],
    ['AMO молчит', { faults: { 'GET version': ['silence'] }, options: { deadlines: { ...DEADLINES, LOOKUP_MS: 50 } } }, 1, /время вышло.*нет ответа/],
    ['запрос отвергнут с токеном в ответе', { faults: { 'GET version': [400] } }, 1, /HTTP 400/],
    ['одобрения нет', { approve: false }, 1, /время вышло.*unreviewed/],
    ['файл изменён', { change: zip => zip.file('background.js', 'evil') }, 1, /не равен сборке: background\.js$/],
    ['файл пропал', { change: zip => zip.remove('icons/note.txt') }, 1, /не равен сборке: icons\/note\.txt$/],
    ['лишний файл', { change: zip => zip.file('META-INF.js', '') }, 1, /не равен сборке: META-INF\.js$/],
    ['чужая сумма', { hash: `sha256:${'0'.repeat(64)}` }, 1, /контрольной суммой/],
    ['сумма другого вида', { hash: 'md5:0' }, 0, /::warning::.*сумма не сверена/],
    ['пустая подпись', { change: zip => zip.file('META-INF/mozilla.rsa', '') }, 1, /нет подписи META-INF/],
  ]) {
    const full = { xpi: await packed(), ...state, version: structuredClone(state.version ?? EXISTING) };
    const result = await (await stand(t, full, state.options ?? (state.faults ? {} : IMPATIENT)))();
    assert.equal(result.code, code, `${name}: ${result.text}`);
    assert.match(result.text, message, name);
    assert.equal(full.calls.includes('PATCH version'), name === 'нет исходников', name);
  }
});

test('токен не уходит на чужой origin ни по file.url, ни по редиректу', async t => {
  for (const route of ['useCdn', 'redirect']) {
    const state = { version: structuredClone(EXISTING), xpi: await packed(), [route]: true };
    assert.equal((await (await stand(t, state))()).code, 0, route);
    assert.deepEqual(state.foreign, [undefined], route);
  }
});

// Настоящий web-ext из node_modules, по одному запуску на отправку.
test('web-ext sign: новая версия, таймаут и сбой исходников с продолжением', { timeout: 20_000 }, async t => {
  const submitted = calls => calls.filter(call => call === 'POST upload').length;
  await t.test('таймаут одобрения, затем продолжение', async t => {
    const state = { approve: false };
    const sign = await stand(t, state, { submit: undefined });
    const first = await sign(KEYS, IMPATIENT);
    assert.equal(first.code, 1);
    assert.match(first.text, /время вышло/);
    assert.deepEqual([state.channel, state.sourceName, String(state.source)], ['unlisted', 'source.zip', 'sources']);
    assert.ok(!readdirSync(first.sourceDir).includes('.amo-upload-uuid'));
    state.approve = true;
    assert.equal((await sign()).code, 0);
    assert.equal(submitted(state.calls), 1);
  });
  await t.test('сбой загрузки исходников, затем продолжение', async t => {
    const state = { faults: { 'PATCH version': [400] } };
    const sign = await stand(t, state, { submit: undefined });
    const first = await sign();
    assert.equal(first.code, 1);
    assert.match(first.text, /web-ext sign не удался/);
    assert.equal((await sign()).code, 0);
    assert.equal(submitted(state.calls), 1);
    assert.equal(String(state.source), 'sources');
  });
  // web-ext запускается через `env node`, поэтому его подменяет node из PATH.
  const fakeNode = (t, script) => {
    const bin = mkdtempSync(join(tmpdir(), 'ac-sign-bin-'));
    writeFileSync(join(bin, 'node'), `#!/bin/sh\n${script(bin)}\n`, { mode: 0o755 });
    const { PATH } = process.env;
    process.env.PATH = `${bin}:${PATH}`;
    t.after(() => {
      process.env.PATH = PATH;
      rmSync(bin, { recursive: true, force: true });
    });
    return bin;
  };
  await t.test('зависший web-ext обрывается по SUBMIT_MS', async t => {
    fakeNode(t, () => 'exec sleep 5');
    const { SUBMIT_MS } = DEADLINES;
    DEADLINES.SUBMIT_MS = 300;
    t.after(() => { DEADLINES.SUBMIT_MS = SUBMIT_MS; });
    const result = await (await stand(t, {}, { submit: undefined }))();
    assert.equal(result.code, 1);
    assert.match(result.text, /web-ext sign не удался \(SIGTERM\)/);
  });
  await t.test('новая версия за один прогон, ключей нет в аргументах команды', async t => {
    const bin = fakeNode(t, dir => `printf '%s\\n' "$@" >> '${dir}/argv'\nexec '${process.execPath}' "$@"`);
    assert.equal((await (await stand(t, {}, { submit: undefined }))()).code, 0);
    const argv = readFileSync(join(bin, 'argv'), 'utf8');
    assert.match(argv, /^--channel$/m);
    for (const secret of [ISSUER, SECRET]) assert.ok(!argv.includes(secret), 'ключ в аргументах web-ext');
  });
});

test('job sign живёт дольше суммы ожиданий', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
  const minutes = Number(/timeout-minutes: (\d+)/.exec(workflow)[1]);
  const total = Object.values(DEADLINES).reduce((sum, value) => sum + value, DEADLINES.LOOKUP_MS);
  assert.ok(minutes * 60_000 > total, `${minutes} мин против ${total / 60_000}`);
});
