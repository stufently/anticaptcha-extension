// node tools/sign-firefox.mjs: подпись dist/firefox на addons.mozilla.org (канал unlisted) → signed/firefox.xpi.
// Ключи — AMO_JWT_ISSUER и AMO_JWT_SECRET. Нет обоих — предупреждение и код 0, подписи нет. Если версия в AMO уже
// есть, продолжает с неё: повтор после таймаута или сбоя ничего не отправляет заново.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AMO_BASE_URL, createAmo, DEADLINES, redactor } from './amo.mjs';
import { JSZip } from './check-package.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WEB_EXT = join(ROOT, 'node_modules/.bin/web-ext');
const VALIDATION_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT = 16 * 1024 * 1024;
const CHANNEL = 'unlisted';
const SIGNATURE_DIR = 'META-INF/';
/** Подпись PKCS#7 или COSE: Firefox принимает обе. */
const SIGNATURES = ['META-INF/mozilla.rsa', 'META-INF/cose.sig'];
/** Вид file.hash в ответе AMO. */
const FILE_HASH = /^sha256:[\da-f]{64}$/;
const run = promisify(execFile);

/** Код собран esbuild, поэтому Mozilla получает исходники того же коммита. */
async function gitArchive(path) {
  await run('git', ['archive', '--format=zip', '-o', path, 'HEAD'], { cwd: ROOT });
}

/** Отправка новой версии. Одобрения web-ext не ждёт (--approval-timeout 0): это делает amo.approved. */
export async function submitWithWebExt({ issuer, secret, sourceDir, archive, baseUrl, workDir, say }) {
  // web-ext пишет .amo-upload-uuid в source-dir, поэтому сборку не трогаем и отдаём копию.
  const copy = join(workDir, 'firefox');
  await cp(sourceDir, copy, { recursive: true });
  const { PATH, HOME } = process.env;
  try {
    const { stdout, stderr } = await run(WEB_EXT, ['sign', '--no-input', '--no-config-discovery',
      '--channel', CHANNEL, '--source-dir', copy, '--artifacts-dir', join(workDir, 'artifacts'),
      '--upload-source-code', archive, '--amo-base-url', baseUrl,
      '--timeout', String(VALIDATION_TIMEOUT_MS), '--approval-timeout', '0',
    ], {
      cwd: workDir, timeout: DEADLINES.SUBMIT_MS, maxBuffer: MAX_OUTPUT,
      env: { PATH, HOME, NO_UPDATE_NOTIFIER: '1', WEB_EXT_API_KEY: issuer, WEB_EXT_API_SECRET: secret },
    });
    say(stdout + stderr);
  } catch (error) {
    // error.message повторяет командную строку; полезное — в выводе самой команды.
    say(`${error.stdout ?? ''}${error.stderr ?? ''}`);
    throw new Error(`web-ext sign не удался (${error.signal ?? error.code})`, { cause: error });
  }
}

/** Другой вид суммы — предупреждение, а не ошибка: тег не перенести, и выпуск застрял бы из-за формата. */
function checkHash(bytes, hash, say) {
  if (!FILE_HASH.test(hash)) say('::warning::AMO не дал sha256 подписанного xpi, сумма не сверена');
  else if (hash !== `sha256:${createHash('sha256').update(bytes).digest('hex')}`) {
    throw new Error('скачанный xpi не совпал с контрольной суммой AMO');
  }
}

/** Ошибка, если содержимое без META-INF/ не равно сборке или подписи нет. Саму подпись проверяет Firefox. */
export async function verifySigned(bytes, sourceDir) {
  const { files } = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const signed = new Map();
  for (const file of Object.values(files)) {
    if (!file.dir) signed.set(file.name, await file.async('nodebuffer'));
  }
  if (!SIGNATURES.some(name => signed.get(name)?.length)) throw new Error('в скачанном xpi нет подписи META-INF');
  const differences = [];
  for (const entry of await readdir(sourceDir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    const name = relative(sourceDir, path).split(sep).join('/');
    if (!signed.get(name)?.equals(await readFile(path))) differences.push(name);
    signed.delete(name);
  }
  differences.push(...[...signed.keys()].filter(name => !name.startsWith(SIGNATURE_DIR)));
  if (differences.length) throw new Error(`подписанный xpi не равен сборке: ${differences.join(', ')}`);
}

function checkVersion({ channel, file, is_disabled: isDisabled }) {
  if (channel !== CHANNEL) throw new Error(`версия в AMO лежит в канале ${channel}, а нужен ${CHANNEL}`);
  if (isDisabled || file?.status === 'disabled') {
    throw new Error('версия в AMO отклонена или отключена: причина — в кабинете разработчика, выпускайте следующую версию');
  }
}

async function sign({ issuer, secret, sourceDir, say, baseUrl, submit, makeArchive, ...timing }) {
  const manifest = JSON.parse(await readFile(join(sourceDir, 'manifest.json'), 'utf8'));
  const { version, browser_specific_settings: { gecko: { id } } } = manifest;
  const amo = createAmo({ issuer, secret, baseUrl, ...timing });
  const workDir = await mkdtemp(join(tmpdir(), 'ac-sign-'));
  try {
    const archive = join(workDir, 'source.zip');
    await makeArchive(archive);
    let info = await amo.version(id, version);
    if (info) say(`версия ${version} в AMO уже есть, продолжаю с неё`);
    else {
      say(`отправляю версию ${version} в AMO`);
      await submit({ issuer, secret, sourceDir, archive, baseUrl, workDir, say });
      info = await amo.version(id, version);
      if (!info) throw new Error(`web-ext отработал, но версии ${version} в AMO нет`);
    }
    checkVersion(info);
    if (!info.source) {
      if (info.is_source_editable === false) say('::warning::Исходники не приложены, и AMO их уже не принимает');
      else {
        say('исходники не приложены, догружаю');
        await amo.attachSource(id, version, await readFile(archive));
      }
    }
    say('жду одобрения');
    const { file } = await amo.approved(id, version, checkVersion);
    const signed = await amo.download(file.url);
    checkHash(signed, file.hash, say);
    await verifySigned(signed, sourceDir);
    return signed;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** Возвращает код выхода. Всё печатается через маскировку секретов и JWT. */
export async function main({
  env, print, sourceDir = join(ROOT, 'dist/firefox'), output = join(ROOT, 'signed/firefox.xpi'),
  baseUrl = AMO_BASE_URL, submit = submitWithWebExt, makeArchive = gitArchive, ...timing
}) {
  const [issuer, secret] = [env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET].map(value => value?.trim());
  if (!issuer && !secret) {
    print('::warning::Секретов AMO_JWT_ISSUER и AMO_JWT_SECRET нет: xpi для Firefox выйдет неподписанным');
    return 0;
  }
  if (!issuer || !secret) {
    print(`::error::Не задан ${issuer ? 'AMO_JWT_SECRET' : 'AMO_JWT_ISSUER'}: нужны оба секрета или ни одного`);
    return 1;
  }
  const redact = redactor([issuer, secret]);
  const say = text => print(redact(text));
  try {
    const signed = await sign({ issuer, secret, sourceDir, say, baseUrl, submit, makeArchive, ...timing });
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, signed);
    if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, 'signed=true\n');
    say('xpi подписан и совпадает со сборкой');
    return 0;
  } catch (error) {
    say(`::error::sign-firefox: ${error.message}`);
    return 1;
  }
}

// realpath: в import.meta.url ссылки уже раскрыты, и запуск через ссылку молча вышел бы с кодом 0.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = await main({ env: process.env, print: line => console.log(line) });
}
