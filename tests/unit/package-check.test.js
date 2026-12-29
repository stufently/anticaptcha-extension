// Проверка собранных пакетов на крошечном расширении во временном каталоге: настоящий dist/ не нужен.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BAKED_PATH } from '../../src/shared/constants.js';
import {
  checkPackage, DEAD_LANGUAGES, END_MARK, JSZip, MAX_SHADOW_DEPTH, MESSAGES, openTail, parseMarkup, run,
} from '../../tools/check-package.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VERSION = '1.2.3';
const KEY = `ac_${'0'.repeat(32)}`; // синтетический
const KEY_PREFIX = KEY.slice(0, 9); // в вывод можно не больше восьми символов
// Тоже синтетический, но без повторов: по нему видно, какой кусок попал в вывод.
const SECRET = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d';
const SECRET_KEY = `ac_${SECRET}`;
const ADJACENT = `ac_0000${SECRET_KEY}`; // «ac» второго префикса — тоже hex-цифры
const MANIFEST = 'manifest.json';
const EN = '_locales/en/messages.json';
const RU = '_locales/ru/messages.json';
const COMMON = {
  manifest_version: 3,
  name: '__MSG_hello__',
  icons: { 16: 'icons/16.png' },
  action: { default_popup: 'popup.html', default_icon: { 16: 'icons/action.png' } },
  options_ui: { page: 'options.html' },
  content_scripts: [{ js: ['content.js'], css: ['content.css'] }, { js: ['bridge.js'] }],
};
const CHROMIUM = { background: { service_worker: 'background.js' } };
const FIREFOX = {
  background: { scripts: ['background.js'] },
  browser_specific_settings: { gecko: { id: 'test@example.com' } },
};
const PLAIN = ['icons/16.png', 'icons/action.png', 'content.js', 'content.css', 'bridge.js', 'background.js',
  'popup.js', 'options.js', 'ui.css', 'indicator.css'];
/** Файл сборки → файл src/, который сборка копирует дословно. */
const COPIED = {
  [EN]: EN, [RU]: RU, 'popup.html': 'popup/popup.html', 'options.html': 'options/options.html',
  'indicator.css': 'content/indicator.css', 'ui.css': 'shared/ui.css', 'icons/16.png': 'icons/16.png',
};
const page = script => `<!doctype html><link rel="stylesheet" href="ui.css"><script src="${script}"></script>`;

function contents(target) {
  return {
    ...Object.fromEntries(PLAIN.map(name => [name, name])),
    'popup.html': page('popup.js'),
    'options.html': page('options.js'),
    [MANIFEST]: { ...structuredClone({ ...COMMON, ...target }), version: VERSION },
    [EN]: { hello: { message: 'Hello' } },
    [RU]: { hello: { message: 'Привет' } },
    [BAKED_PATH]: { api_base_url: '', api_key: '' },
  };
}

const text = value => typeof value === 'string' ? value : JSON.stringify(value);

/** modes: имя → unix mode; без них архив, как у web-ext, прав не хранит. comments: имя → комментарий записи. */
function archive(files, modes, comments) {
  const zip = new JSZip();
  for (const [path, value] of Object.entries(files)) {
    zip.file(path, text(value), {
      unixPermissions: modes?.[path], comment: comments?.[path], dir: path.endsWith('/'),
    });
  }
  return zip.generateAsync({ type: 'nodebuffer', platform: modes ? 'UNIX' : 'DOS' });
}

/**
 * breakIt правит состав до записи; каталог или архив, удалённый из packages, не создаётся.
 * src и version — исходные манифесты и версия из package.json; copied — файлы src/ под именами сборки
 * (имени нет в COPIED — путь в src/ такой же).
 */
async function fixture(t, breakIt = () => {}) {
  const base = mkdtempSync(join(tmpdir(), 'package-check-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const write = (path, value) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), Buffer.isBuffer(value) ? value : text(value));
  };
  const packages = {
    chrome: contents(CHROMIUM), firefox: contents(FIREFOX), xpi: contents(FIREFOX), version: VERSION,
    src: structuredClone({ common: COMMON, chromium: CHROMIUM, firefox: FIREFOX }),
    copied: Object.fromEntries(Object.keys(COPIED).map(name => [name, contents()[name]])),
  };
  await breakIt(packages);
  for (const [name, manifest] of Object.entries(packages.src)) {
    write(`src/manifest.${name}.json`, manifest);
  }
  for (const [name, value] of Object.entries(packages.copied)) write(`src/${COPIED[name] ?? name}`, value);
  for (const name of ['chrome', 'firefox']) {
    if (typeof packages[name] === 'string') write(`dist/${name}`, packages[name]);
    else for (const [path, value] of Object.entries(packages[name] ?? {})) write(`dist/${name}/${path}`, value);
  }
  if (Buffer.isBuffer(packages.xpi)) write('dist/firefox.xpi', packages.xpi);
  else if (packages.xpi) write('dist/firefox.xpi', await archive(packages.xpi));
  return { distDir: join(base, 'dist'), sourceDir: join(base, 'src'), version: packages.version };
}

async function problems(t, breakIt, spoilDisk = () => {}) {
  const options = await fixture(t, breakIt);
  spoilDisk(options.distDir);
  const lines = [];
  await run(options, line => lines.push(line));
  assert.ok(!lines.join('\n').includes('undefined'), 'у каждого кода есть текст');
  const found = await checkPackage(options);
  return found.map(({ code, where, subject }) => [code, where, ...(subject === undefined ? [] : [subject])]);
}

/** Одинаковая поломка папки Firefox и архива: сверка состава молчит, видна только проверяемая ветка. */
const both = change => ({ firefox, xpi }) => { change(firefox); change(xpi); };
const inBoth = (code, name, ...subject) =>
  ['firefox', 'firefox.xpi'].map(where => [code, `${where}/${name}`, ...subject]);
const inAll = (code, name, ...subject) => [[code, `chrome/${name}`, ...subject], ...inBoth(code, name, ...subject)];
/** Несколько находок [код, имя, предмет] подряд в каждом пакете. */
const eachPackage = (...found) => ['chrome', 'firefox', 'firefox.xpi']
  .flatMap(where => found.map(([code, name, ...subject]) => [code, `${where}/${name}`, ...subject]));

/** Одинаковая поломка манифеста в src/ и в сборках: сверка ключей молчит, видны только инварианты. */
const inChromium = change => p => { change(p.src.chromium); change(p.chrome[MANIFEST]); };
const inFirefox = change => p => { for (const m of [p.src.firefox, p.firefox[MANIFEST], p.xpi[MANIFEST]]) change(m); };
const everywhere = change => p => {
  for (const m of [p.src.common, p.chrome[MANIFEST], p.firefox[MANIFEST], p.xpi[MANIFEST]]) change(m);
};
/** Одинаковая правка файлов в src/ и во всех сборках: сверка с src/ молчит. */
const inCopies = change => p => { for (const files of [p.copied, p.chrome, p.firefox, p.xpi]) change(files); };
/** Правка копируемого файла только в папке chrome видна ещё и сверкой с src/. */
const changed = name => ['changed-file', `chrome/${name}`, COPIED[name]];

test('пакет: целый набор — ни одной проблемы, код 0', async t => {
  const options = await fixture(t);
  assert.deepEqual(await checkPackage(options), []);
  assert.equal(await run(options, () => {}), 0);
});

const CASES = {
  'нет папки chrome': [p => { delete p.chrome; }, [['missing', 'chrome']]],
  'нет папки firefox': [p => { delete p.firefox; }, [['missing', 'firefox']]],
  'нет xpi': [p => { delete p.xpi; }, [['missing', 'firefox.xpi']]],
  'chrome — файл, а не папка': [p => { p.chrome = 'файл'; }, [['missing', 'chrome']]],
  'xpi не архив': [p => { p.xpi = Buffer.from('не zip'); }, [['bad-archive', 'firefox.xpi']]],

  'манифеста нет': [p => { delete p.chrome[MANIFEST]; }, [['missing', 'chrome/manifest.json']]],
  'манифест — битый JSON': [p => { p.chrome[MANIFEST] = '{'; }, [['bad-json', 'chrome/manifest.json']]],
  'манифест — не объект': [p => { p.chrome[MANIFEST] = 'null'; }, [['bad-json', 'chrome/manifest.json']]],
  'манифест — массив': [p => { p.chrome[MANIFEST] = '[]'; }, [['bad-json', 'chrome/manifest.json']]],
  'битый манифест в Firefox и xpi': [both(p => { p[MANIFEST] = '{'; }), inBoth('bad-json', MANIFEST)],
  'версии нет': [p => { delete p.chrome[MANIFEST].version; }, [['version', 'chrome/manifest.json']]],
  'версия чужая': [both(p => { p[MANIFEST].version = '1.2.4'; }), inBoth('version', MANIFEST)],

  'ключ Firefox в Chromium': [
    p => { p.chrome[MANIFEST].browser_specific_settings = {}; },
    [['foreign-key', 'chrome/manifest.json', 'browser_specific_settings']]],
  'вложенный ключ Firefox в Chromium': [
    p => { p.chrome[MANIFEST].background.scripts = ['background.js']; },
    [['foreign-key', 'chrome/manifest.json', 'background.scripts'],
      ['foreign-background', 'chrome/manifest.json', 'background.scripts']]],
  'вложенный ключ Chromium в Firefox': [
    both(p => { p[MANIFEST].background.service_worker = 'background.js'; }),
    ['firefox', 'firefox.xpi'].flatMap(where => ['foreign-key', 'foreign-background']
      .map(code => [code, `${where}/${MANIFEST}`, 'background.service_worker']))],
  'фон пропал из манифеста': [
    p => { delete p.chrome[MANIFEST].background; },
    [['absent-key', 'chrome/manifest.json', 'background'],
      ['no-background', 'chrome/manifest.json', 'background.service_worker']]],
  'id пропал из глубины манифеста Firefox': [
    both(p => { delete p[MANIFEST].browser_specific_settings.gecko.id; }),
    inBoth('absent-key', MANIFEST, 'browser_specific_settings.gecko.id')],
  'чужой id в глубине манифеста Firefox': [
    both(p => { p[MANIFEST].browser_specific_settings.gecko.id = 'other@example.com'; }),
    inBoth('changed-key', MANIFEST, 'browser_specific_settings.gecko.id')],
  'фон стал null': [
    p => { p.chrome[MANIFEST].background = null; },
    [['changed-key', 'chrome/manifest.json', 'background'],
      ['no-background', 'chrome/manifest.json', 'background.service_worker']]],
  'content_scripts пуст': [
    p => { p.chrome[MANIFEST].content_scripts = []; },
    [['changed-key', 'chrome/manifest.json', 'content_scripts'], ['no-content-scripts', 'chrome/manifest.json']]],
  'content_scripts строкой': [
    p => { p.chrome[MANIFEST].content_scripts = 'content.js'; },
    [['changed-key', 'chrome/manifest.json', 'content_scripts'], ['no-content-scripts', 'chrome/manifest.json']]],

  'manifest_version 2 и в src/': [
    everywhere(m => { m.manifest_version = 2; }), inAll('manifest-version', MANIFEST)],
  'content_scripts пуст и в src/': [
    everywhere(m => { m.content_scripts = []; }), inAll('no-content-scripts', MANIFEST)],
  'content_scripts из пустых объектов, а в src/ пуст': [
    p => {
      everywhere(m => { m.content_scripts = []; })(p);
      for (const name of ['chrome', 'firefox', 'xpi']) p[name][MANIFEST].content_scripts = [{}, {}];
    }, inAll('no-content-scripts', MANIFEST)],
  'content_scripts строкой, а в src/ пуст': [
    p => {
      everywhere(m => { m.content_scripts = []; })(p);
      p.chrome[MANIFEST].content_scripts = 'content.js';
    }, [['changed-key', 'chrome/manifest.json', 'content_scripts'], ...inAll('no-content-scripts', MANIFEST)]],
  'content_scripts не массив и в src/': [
    everywhere(m => { m.content_scripts = 'content.js'; }), inAll('no-content-scripts', MANIFEST)],
  'service_worker пропал и в src/': [
    inChromium(m => { m.background = {}; }),
    [['no-background', 'chrome/manifest.json', 'background.service_worker']]],
  'background.scripts пуст и в src/': [
    inFirefox(m => { m.background.scripts = []; }), inBoth('no-background', MANIFEST, 'background.scripts')],
  'background.scripts у Chromium и в src/': [
    inChromium(m => { m.background.scripts = ['background.js']; }),
    [['foreign-background', 'chrome/manifest.json', 'background.scripts']]],
  'service_worker у Firefox и в src/': [
    inFirefox(m => { m.background.service_worker = 'background.js'; }),
    inBoth('foreign-background', MANIFEST, 'background.service_worker')],
  'в content_scripts есть запись null, и в src/ тоже': [
    everywhere(m => { m.content_scripts.push(null); }), inAll('no-content-scripts', MANIFEST)],
  'в content_scripts есть запись с пустым js, и в src/ тоже': [
    everywhere(m => { m.content_scripts.push({ js: [] }); }), inAll('no-content-scripts', MANIFEST)],
  'в content_scripts есть запись с js строкой, и в src/ тоже': [
    everywhere(m => { m.content_scripts.push({ js: 'content.js' }); }), inAll('no-content-scripts', MANIFEST)],
  'в content_scripts есть запись с пустым путём, и в src/ тоже': [
    everywhere(m => { m.content_scripts = [{ js: ['content.js', ''] }]; }),
    eachPackage(['no-content-scripts', MANIFEST], ['no-resource', '', 'content_scripts.js'])],
  'запись content_scripts только со стилями': [
    everywhere(m => { m.content_scripts.push({ js: [], css: ['content.css'] }); }), []],

  'default_popup: null и в src/': [
    everywhere(m => { m.action.default_popup = null; }), inAll('no-page', MANIFEST, 'action.default_popup')],
  'default_popup не строка и в src/': [
    everywhere(m => { m.action.default_popup = ['popup.html']; }), inAll('no-page', MANIFEST, 'action.default_popup')],
  'адрес popup только в action.default_panel': [
    everywhere(m => { m.action = { default_panel: 'popup.html' }; }), inAll('no-page', MANIFEST, 'action.default_popup')],
  'default_popup: null при заполненном action.default_panel': [
    everywhere(m => { m.action = { default_popup: null, default_panel: 'popup.html' }; }),
    inAll('no-page', MANIFEST, 'action.default_popup')],
  'выдуманные пары объекта и поля не обходятся': [
    everywhere(m => {
      m.action.default_panel = 'gone.html';
      m.browser_action = { default_panel: 'gone.html' };
      m.sidebar_action = { default_popup: 'gone.html' };
    }), []],
  'options_ui.page пуст и в src/': [
    everywhere(m => { m.options_ui.page = ''; }),
    eachPackage(['no-page', MANIFEST, 'options_ui.page'], ['no-resource', '', 'options_ui.page'])],
  'default_popup и default_panel в корне и в src/': [
    everywhere(m => { Object.assign(m, { default_popup: 'popup.html', default_panel: null }); }),
    eachPackage(['misplaced-key', MANIFEST, 'default_popup'], ['misplaced-key', MANIFEST, 'default_panel'])],

  'нет страницы devtools_page': [
    everywhere(m => { m.devtools_page = 'gone.html'; }), inAll('no-resource', 'gone.html', 'devtools_page')],
  'страница devtools_page берёт скрипт извне': [
    p => {
      everywhere(m => { m.devtools_page = 'devtools.html'; })(p);
      for (const name of ['chrome', 'firefox', 'xpi']) p[name]['devtools.html'] = page('https://cdn.example.com/x.js');
    }, inAll('external-ref', 'devtools.html', 'cdn.example.com')],
  'ссылка разрешается от каталога страницы': [
    p => {
      everywhere(m => { m.devtools_page = 'dev/index.html'; })(p);
      for (const name of ['chrome', 'firefox', 'xpi']) p[name]['dev/index.html'] = '<script src="popup.js"></script>';
    }, inAll('missing-ref', 'dev/popup.js', 'dev/index.html')],

  'маска вне web_accessible_resources': [
    everywhere(m => { m.icons = { 16: 'icons/*.png' }; }),
    eachPackage(['no-resource', 'icons/*.png', 'icons'], ['no-source', 'icons/*.png', 'icons/*.png'])],

  'нет файла локали ru': [p => { delete p.chrome[RU]; }, [['missing', `chrome/${RU}`]]],
  'нет файла локали en в Firefox и xpi': [both(p => { delete p[EN]; }), inBoth('missing', EN)],
  'битая локаль': [p => { p.chrome[EN] = '{'; }, [['bad-json', `chrome/${EN}`], changed(EN)]],
  'ключ только в en': [
    p => { p.chrome[EN].extra = { message: 'x' }; }, [['untranslated', `chrome/${RU}`, 'extra'], changed(EN)]],
  'ключ только в ru': [
    p => { delete p.chrome[EN].hello; }, [['untranslated', `chrome/${EN}`, 'hello'], changed(EN)]],
  'перевода для манифеста нет в обеих локалях': [
    p => { p.chrome[EN] = {}; p.chrome[RU] = {}; },
    [['no-message', 'chrome/manifest.json', 'hello'], changed(EN), changed(RU)]],
  'ключ пропал из обеих локалей всех сборок': [
    p => { for (const name of [EN, RU]) p.copied[name].extra = { message: 'x' }; },
    eachPackage(['changed-file', EN, EN], ['changed-file', RU, RU])],
  'пустой перевод': [
    p => { p.chrome[RU].hello.message = ''; }, [['untranslated', `chrome/${RU}`, 'hello'], changed(RU)]],
  'перевод не строкой': [
    p => { p.chrome[RU].hello.message = ['Привет']; }, [['untranslated', `chrome/${RU}`, 'hello'], changed(RU)]],

  'нет вшитого конфига': [p => { delete p.chrome[BAKED_PATH]; }, [['missing', `chrome/${BAKED_PATH}`]]],
  'api_key не строкой': [
    p => { p.chrome[BAKED_PATH].api_key = [KEY]; },
    [['api-key', `chrome/${BAKED_PATH}`, JSON.stringify([KEY]).length],
      ['key-bytes', `chrome/${BAKED_PATH}`, KEY.length]]],
  'api_key в папке и в xpi': [
    both(p => { p[BAKED_PATH].api_key = KEY; }),
    ['firefox', 'firefox.xpi'].flatMap(where => ['api-key', 'key-bytes']
      .map(code => [code, `${where}/${BAKED_PATH}`, KEY.length]))],
  'api_key только в xpi': [
    p => { p.xpi[BAKED_PATH].api_key = KEY; },
    [['api-key', `firefox.xpi/${BAKED_PATH}`, KEY.length], ['key-bytes', `firefox.xpi/${BAKED_PATH}`, KEY.length],
      ['different', `firefox.xpi/${BAKED_PATH}`]]],
  // JSON.parse оставляет последнее значение, а первое всё равно раздаётся.
  'два поля api_key, последнее пустое': [
    p => { p.chrome[BAKED_PATH] = `{"api_base_url":"","api_key":"${SECRET_KEY}","api_key":""}`; },
    [['key-bytes', `chrome/${BAKED_PATH}`, KEY.length]]],
  'ключ в лишнем файле папки': [
    p => { p.chrome['backup.json'] = { api_key: SECRET_KEY }; }, [['key-bytes', 'chrome/backup.json', KEY.length]]],
  'ключ в лишнем файле xpi': [
    p => { for (const name of ['b.json', 'a.json']) p.xpi[name] = { api_key: SECRET_KEY }; },
    [...['a', 'b'].map(name => ['key-bytes', `firefox.xpi/${name}.json`, KEY.length]),
      ...['a', 'b'].map(name => ['only-in-xpi', `firefox.xpi/${name}.json`])]],
  'ключ в бинарном файле': [
    p => { p.chrome['x.bin'] = Buffer.concat([Buffer.from([0xFF, 0, 0x80]), Buffer.from(SECRET_KEY), Buffer.from([0xFE])]); },
    [['key-bytes', 'chrome/x.bin', KEY.length]]],
  'ключ заглавными, смежный и с длинным хвостом': [
    p => { Object.assign(p.chrome, { 'a.txt': SECRET_KEY.toUpperCase(), 'b.txt': ADJACENT, 'c.txt': `${SECRET_KEY}ff` }); },
    [['key-bytes', 'chrome/a.txt', 35], ['key-bytes', 'chrome/b.txt', 35], ['key-bytes', 'chrome/c.txt', 37]]],
  'ключ в имени файла': [
    p => { p.chrome[ADJACENT] = 'x'; }, [['key-bytes', 'chrome/ac_0000a…_1a2b3…', KEY.length]]],
  // Имя записи лежит в архиве открыто, но второй находки обо всём архиве нет.
  'ключ в имени файла xpi': [
    p => { p.xpi[SECRET_KEY] = 'x'; },
    [['key-bytes', 'firefox.xpi/ac_1a2b3…', KEY.length], ['only-in-xpi', 'firefox.xpi/ac_1a2b3…']]],
  'ключ в имени каталога внутри xpi': [
    p => { p.xpi[`${SECRET_KEY}/`] = ''; }, [['key-bytes', 'firefox.xpi', KEY.length]]],
  'ключ в комментарии записи xpi': [
    async p => { p.xpi = await archive(p.xpi, undefined, { [MANIFEST]: SECRET_KEY }); },
    [['key-bytes', 'firefox.xpi', KEY.length]]],
  'ключ в комментарии архива': [
    async p => {
      const zip = await JSZip.loadAsync(await archive(p.xpi));
      p.xpi = await zip.generateAsync({ type: 'nodebuffer', comment: SECRET_KEY });
    }, [['key-bytes', 'firefox.xpi', KEY.length]]],
  'xpi не архив, внутри ключ': [
    p => { p.xpi = Buffer.from(`не zip ${SECRET_KEY}`); },
    [['bad-archive', 'firefox.xpi'], ['key-bytes', 'firefox.xpi', KEY.length]]],
  'похожее на ключ, но не ключ': [
    p => { p.chrome['sums.txt'] = `${SECRET_KEY.slice(0, -1)} ${SECRET}${SECRET} mac_${SECRET.slice(0, 8)}`; }, []],

  'маска в content_scripts, файла с таким именем нет': [
    everywhere(m => { m.content_scripts = [{ js: ['*.js'], css: ['a/*.css'] }]; }),
    eachPackage(['content-mask', '*.js', 'content_scripts.js=*.js'],
      ['content-mask', 'a/*.css', 'content_scripts.css=a/*.css'])],
  // Путь без запроса и якоря звёздочки не содержит: её видно только в самом значении, как бы далеко она ни стояла.
  // Параметр без «=» — это имя, его не скрываем.
  'звёздочка в запросе и в якоре content_scripts': [
    everywhere(m => { m.content_scripts[0].js = ['content.js?x=*', `content.js#${'x'.repeat(60)}*`]; }),
    eachPackage(['content-mask', 'content.js', 'content_scripts.js=content.js?x=*'],
      ['content-mask', 'content.js', `content_scripts.js=content.js#${'x'.repeat(60)}*`])],
  'маска content_scripts с ключом в значении': [
    everywhere(m => { m.content_scripts[0].js = [`content.js?x=${SECRET_KEY}*`]; }),
    eachPackage(['content-mask', 'content.js', 'content_scripts.js=content.js?x=…*'],
      ['key-bytes', MANIFEST, KEY.length])],
  'маска в content_scripts, есть файл с буквальной звёздочкой': [
    p => {
      everywhere(m => { m.content_scripts[0].js = ['*.js']; })(p);
      for (const name of ['chrome', 'firefox', 'xpi']) p[name]['*.js'] = 'x';
    }, inAll('content-mask', '*.js', 'content_scripts.js=*.js')],

  'лишний файл в xpi': [p => { p.xpi['extra.js'] = 'x'; }, [['only-in-xpi', 'firefox.xpi/extra.js']]],
  'файла папки нет в xpi': [p => { p.firefox['extra.js'] = 'x'; }, [['not-in-xpi', 'firefox/extra.js']]],
  'в xpi старая копия файла той же длины': [
    p => { p.xpi['content.js'] = 'CONTENT.JS'; },[['different', 'firefox.xpi/content.js']]],
  'ресурс есть в папке, но не попал в xpi': [
    p => { delete p.xpi['popup.html']; },
    [['no-resource', 'firefox.xpi/popup.html', 'action.default_popup'], ['not-in-xpi', 'firefox/popup.html']]],
  'нет ресурса background.service_worker': [
    p => { delete p.chrome['background.js']; },
    [['no-resource', 'chrome/background.js', 'background.service_worker']]],

  'нет скрипта страницы настроек': [
    p => { delete p.chrome['options.js']; }, [['missing-ref', 'chrome/options.js', 'options.html']]],
  'нет скрипта popup в Firefox и xpi': [
    both(p => { delete p['popup.js']; }), inBoth('missing-ref', 'popup.js', 'popup.html')],
  'нет стилей обеих страниц': [
    p => { delete p.chrome['ui.css']; },
    [['missing-ref', 'chrome/ui.css', 'popup.html'], ['missing-ref', 'chrome/ui.css', 'options.html']]],
  'пустой скрипт из манифеста': [
    p => { p.chrome['content.js'] = ''; }, [['empty-resource', 'chrome/content.js', 'content_scripts.js']]],
  'пустые стили из манифеста': [
    p => { p.chrome['content.css'] = ''; }, [['empty-resource', 'chrome/content.css', 'content_scripts.css']]],
  'пустая иконка': [
    p => { p.chrome['icons/16.png'] = ''; }, [['empty-resource', 'chrome/icons/16.png', 'icons'], changed('icons/16.png')]],
  'пустая страница настроек': [
    p => { p.chrome['options.html'] = ''; }, [['empty-resource', 'chrome/options.html', 'options_ui.page'], changed('options.html')]],
  'пустой скрипт страницы настроек': [
    p => { p.chrome['options.js'] = ''; }, [['empty-resource', 'chrome/options.js', 'options.html']]],
  'пустой файл только в папке Firefox': [
    p => { p.firefox['content.js'] = ''; },
    [['empty-resource', 'firefox/content.js', 'content_scripts.js'], ['different', 'firefox.xpi/content.js']]],
  'пустой файл только в xpi': [
    p => { p.xpi['content.js'] = ''; },
    [['empty-resource', 'firefox.xpi/content.js', 'content_scripts.js'], ['different', 'firefox.xpi/content.js']]],
  'пустой файл и в папке Firefox, и в xpi': [
    both(p => { p['content.js'] = ''; }), inBoth('empty-resource', 'content.js', 'content_scripts.js')],
  'лишний пустой файл': [
    p => { for (const name of ['chrome', 'firefox', 'xpi']) p[name]['extra.js'] = ''; }, []],
  'маска: пустой файл рядом с непустым и только пустые': [
    p => {
      everywhere(m => { m.web_accessible_resources = [{ resources: ['icons/*.png', 'void/*.js'] }]; })(p);
      for (const name of ['chrome', 'firefox', 'xpi']) Object.assign(p[name], { 'icons/0.png': '', 'void/a.js': '' });
    }, inAll('empty-resource', 'void/*.js', 'web_accessible_resources')],

  'стили не такие, как в src/': [
    both(p => { p['ui.css'] = 'старые'; p['indicator.css'] = 'старые'; }),
    ['firefox', 'firefox.xpi'].flatMap(where => ['indicator.css', 'ui.css']
      .map(name => ['changed-file', `${where}/${name}`, COPIED[name]]))],
  'исходного файла нет в src/, остальное проверено': [
    p => { delete p.copied['popup.html']; delete p.chrome['options.js']; },
    [['missing-ref', 'chrome/options.js', 'options.html'], ...inAll('no-source', 'popup.html', 'popup/popup.html')]],
  'копируемого файла нет в сборке, и никто на него не ссылается': [
    p => { delete p.chrome['indicator.css']; }, [['missing', 'chrome/indicator.css']]],
  'иконка заменена во всех пакетах': [
    p => { for (const name of ['chrome', 'firefox', 'xpi']) p[name]['icons/16.png'] = 'чужая'; },
    inAll('changed-file', 'icons/16.png', 'icons/16.png')],
  'иконки нет в src/': [
    p => { delete p.copied['icons/16.png']; }, inAll('no-source', 'icons/16.png', 'icons/16.png')],
  'иконка пропала из пакетов вместе с ключом манифеста': [
    p => {
      for (const name of ['chrome', 'firefox', 'xpi']) {
        delete p[name]['icons/16.png'];
        delete p[name][MANIFEST].icons;
      }
    }, eachPackage(['absent-key', MANIFEST, 'icons'], ['missing', 'icons/16.png'])],
  // Имена берутся из манифеста: два размера с одним файлом — одна находка, «/» в начале — тот же корень пакета.
  'иконка с новым именем заменена': [
    p => {
      everywhere(m => { m.icons = { 16: '/icons/new.png', 48: 'icons/new.png' }; })(p);
      p.copied['icons/new.png'] = 'новая';
      for (const name of ['chrome', 'firefox', 'xpi']) p[name]['icons/new.png'] = 'чужая';
    }, inAll('changed-file', 'icons/new.png', 'icons/new.png')],
  // Пустой путь — это сам каталог src/: его чтение оборвало бы всю проверку.
  'в icons нет ни одного пути': [
    everywhere(m => { m.icons = { 16: '', 48: '/' }; }),
    eachPackage(['no-resource', '', 'icons'], ['no-resource', '', 'icons'])],
  'icons нет и в src/': [everywhere(m => { delete m.icons; }), []],
  'страница без единого скрипта и в src/': [
    inCopies(p => { p['popup.html'] = '<html></html>'; }), inAll('no-script', 'popup.html', 'popup.html')],
  'страница со скриптом без src и в src/': [
    inCopies(p => { p['options.html'] = '<link rel="stylesheet" href="ui.css"><script>1</script>'; }),
    inAll('no-script', 'options.html', 'options.html')],

  // Страницу выбирает поле манифеста: в иконках, скриптах и стилях разметка — просто байты.
  'разметка внутри файлов, которые не страницы': [
    inCopies(p => {
      for (const name of PLAIN) {
        if (name in p) p[name] = '<script src="нет-такого.js"></script><link rel="stylesheet" href="нет-такого.css">';
      }
    }), []],
};
for (const [name, [breakIt, expected]] of Object.entries(CASES)) {
  test(`пакет: ${name}`, async t => assert.deepEqual(await problems(t, breakIt), expected));
}

const OWN = '<script src="popup.js"></script>'; // без своего скрипта страница дала бы ещё и no-script
// Значения параметров в вывод не попадают, имена параметров и сами «*» остаются.
for (const [value, printedValue] of [
  ['content.js?token=synthetic-value&x=*', 'content.js?token=…&x=*'],
  ['content.js#v=2*', 'content.js#v=…*'],
  ['content.js?*', 'content.js?*'],
  ['content.js?a=1*2&b==c#d=e&f=*', 'content.js?a=…*…&b=…#d=…&f=*'],
  ['content.js?token=synthetic\n-value&x=*', 'content.js?token=…&x=*'],
  ['dir=a/*.js?x=1', 'dir=a/*.js?x=…'], // «=» в пути — не параметр
  [`content.js?a=${SECRET_KEY}&b=${ADJACENT}*#c=${SECRET}`, 'content.js?a=…&b=…*#c=…'],
]) {
  test(`пакет: значения параметров маски не печатаются — ${JSON.stringify(value)}`, async t => {
    const options = await fixture(t, everywhere(m => { m.content_scripts[0].js = [value]; }));
    const lines = [];
    await run(options, line => lines.push(line));
    const masks = lines.filter(line => line.includes(MESSAGES['content-mask']));
    assert.equal(masks.length, 3);
    assert.ok(!lines.join('\n').includes('synthetic'));
    for (const line of masks) {
      assert.ok(line.endsWith(` — content_scripts.js=${printedValue}`), line);
      assert.doesNotMatch(line, /ac_[\da-f]|[\da-f]{12}/i);
    }
  });
}

// Ключ перевода из значения параметра — часть этого значения. Рядом с открытой ссылкой на тот же ключ он не тайна.
for (const [name, value, shown] of [
  ['в значении параметра', 'content.css?token=__MSG_synthetic__&x=1', 'content.css?token=…&x=…'],
  ['в имени параметра', 'content.css?__MSG_synthetic__=1', 'synthetic'],
  ['в якоре', 'content.css#__MSG_synthetic__', 'synthetic'],
  ['в пути', 'content/__MSG_synthetic__.css', 'synthetic'],
]) {
  test(`пакет: no-message, ссылка на перевод ${name}`, async t => {
    const options = await fixture(t, everywhere(m => {
      m.content_scripts[0].css = [value];
      m.short_name = '__MSG_gone__'; // стоит после адреса с параметром и маскироваться не должна
    }));
    const lines = [];
    await run(options, line => lines.push(line));
    const messages = lines.filter(line => line.includes(MESSAGES['no-message']));
    assert.deepEqual(messages, ['chrome', 'firefox', 'firefox.xpi'].flatMap(where => [shown, 'gone']
      .map(subject => `${where}/${MANIFEST}: ${MESSAGES['no-message']} — ${subject}`)));
  });
}

test('пакет: no-message, один ключ и в параметре, и открыто — печатается ключ', async t => {
  for (const name of ['short_name', 'a_name']) {
    const found = await problems(t, everywhere(m => {
      m.content_scripts[0].css = ['content.css?token=__MSG_gone__'];
      if (name === 'short_name') m.short_name = '__MSG_gone__';
      else m.name = '__MSG_gone__';
    }));
    assert.deepEqual(found, inAll('no-message', MANIFEST, 'gone'));
  }
});

// Конец страницы → хвост, который надо срезать: только незакрытый «</script …>», которым обрываются данные скрипта;
// null — срезать нечего, остальное решает парсер (замер out22–out24, out28).
const CLOSED_SCRIPT = '<script src=x.js></script>';
const TAILS = {
  'мёртв, тег не закрыт': [
    '</script ', '</script\t', '</script\n', '</script\r', '</script\f', '</script/', '</script "', '</script data-x=',
    '</script data-x="a"', '</script data-x="', '</script data-x=">', '</script data-x="a>', '</script foo="bar>',
    `</script data-x='`, `</script data-x='>`, '</script a="x>y" b="z>', '</script a=">" b', '</SCRIPT ',
  ].map(end => [`<script src=x.js>${end}`, end]),
  // Разделителя после имени нет, и это ещё текст скрипта: мёртвым его делает метка конца страницы.
  'мёртв, остаётся текстом скрипта': ['', '</script', '</script<', '</scriptx']
    .map(end => [`<script src=x.js>${end}`, null]),
  'жив, тег закрыт': [
    '</script>', '</script >', '</script foo="bar">', '</script a="b">', '</script data-x=>', '</script a="b=" >',
    '</script a=b="c>', '</script >a="b', '</script =">',
  ].map(end => [`<script src=x.js>${end}`, null]),
  'жив, «</script» в комментарии': [
    [`<!-- </script x=' -->${CLOSED_SCRIPT}`, null], [`${CLOSED_SCRIPT}<!-- </script y=' -->`, null],
    [`<!-- </script x=' --><script src=gone.js></script>`, null]],
  // Метка уходит в комментарий сама, и скрипт перед ним остаётся закрытым.
  'жив, обрыв в комментарии': [[`${CLOSED_SCRIPT}<!-- -- </script y='>`, null]],
  'мёртв, данные начались после текста с кавычкой': ['<!-- <b x=" -->', '<title><b x="</title>', '<p>\r\n\u{1F600}</p>']
    .map(start => [`${start}<script src=x.js>\r\n</script y="`, '</script y="']),
};
for (const [verdict, cases] of Object.entries(TAILS)) {
  for (const [html, tail] of cases) {
    test(`конец страницы: ${verdict} — ${JSON.stringify(html)}`, () => {
      assert.equal(openTail(html), tail === null ? -1 : html.length - tail.length);
    });
  }
}

/** Теневое дерево, вложенное depth раз. Свой <div> нужен: не у каждого родителя браузер создаёт теневое дерево. */
const shadow = (html, mode = 'open', depth = 1) => depth === 0 ? html
  : `<div><template shadowrootmode="${mode}">${shadow(html, mode, depth - 1)}</template></div>`;
const GONE = '<script src="gone.js"></script>';
const modeTemplate = (html, attribute) => `<template ${attribute}>${html}</template>`;
const OPEN = 'shadowrootmode="open"';
const CLOSED = 'shadowrootmode="closed"';

// Исполнился ли скрипт по замеру в Chromium, Firefox и WebKit (три движка согласны): замер → { жив, мёртв }.
// GONE вместо OWN — та же форма с пропавшим файлом: молча потерять её нельзя.
const OPENED = '<script src="popup.js">';
const MEASURED = {
  out25: {
    жив: ['<!--x --!>', '<!-- </script x=" --> '].flatMap(start => [start + OWN, start + GONE]),
    мёртв: [`<!--x -- >${OWN}`, `<![CDATA[${OPENED}]]>`, `<?php ${OWN}`, `<script><!--<script></script>${OWN}`,
      `<!-- ${OWN} -->`],
  },
  out26: {
    жив: [...['<textarea><!-- </textarea>', '<title>a <!-- b</title>', '<style>/* <!-- */</style>']
      .flatMap(start => [start + OWN, start + GONE]), `${OWN}</style <b>`, OWN],
    мёртв: [OPENED, `${OPENED}</script`, `${OPENED}</script `, `<div class="x"></div></script ${OWN}`,
      `${OPENED}</script a=">`],
  },
  out27: {
    жив: [`<iframe src="none.html"></iframe>${OWN}`, `<b>x</b>${OWN}`, `<!-- -->${OWN}`, `<!-- --!>${OWN}`,
      `<!-- --!>${GONE}`, `<div><!-- --!>${OWN}`, `${OWN}<!-- x -->`, '<script src="popup.js?x=<!--"></script>',
      '<script type="module" src="popup.js"></script>', `<math><mtext>${OWN}</mtext></math>`,
      `<svg><foreignObject>${OWN}</foreignObject></svg>`, `${OPENED}</SCRIPT >`, `<x attr="</script>">${OWN}`,
      `<x attr="</script>">${GONE}`, `${OPENED}</script a<!-- b>`, `${OWN}<script src="gone.js">`,
      '<svg><script href="popup.js"></script></svg>', `<!-- </title> -->${OWN}`,
      `<select><option>${OWN}</option></select>`, `<b onclick="x='</script>'">${OWN}`, `<div class="<!--">${OWN}`,
      `<div class="<!--">${GONE}`],
    мёртв: [`<noscript>${OWN}</noscript>`, `<template>${OWN}</template>`, `<plaintext>${OPENED}`, `<title>${OWN}`,
      `<style>${OWN}`, `<textarea>${OWN}`, `<xmp>${OWN}</xmp>`, '<script nomodule src="popup.js"></script>',
      `<!-- <textarea>${OWN}`],
  },
  // «<script>» и кавычка внутри текста ни данных скрипта, ни значения атрибута не открывают.
  // Адрес без кавычек нарочно: кавычка в нём закрыла бы мнимое значение и скрыла ошибку.
  out28: {
    жив: [...['<!-- <script></script x="-->', '<textarea><script></script x="</textarea>',
      '<title><script></script x="</title>', '<style><script></script x="</style>',
      '<noscript><script></script x="</noscript>', '<script><!--<script></script x="--></script>']
      .flatMap(start => ['popup.js', 'gone.js'].map(name => `${start}<script src=${name}></script>`)), `${OWN}<b x="`, `${OWN}</script x="`],
    мёртв: [`<!-- <b x=" -->${OPENED}</script y="`, `<title>a <b x="</title>${OPENED}</script `,
      `<textarea></script x="</textarea>${OPENED}</script a=`, `<style><b x="</style>${OPENED}</script `,
      `<noscript><b x="</noscript>${OPENED}</script `,
      `${OPENED}<!--<script></script --></script `, `${OPENED}<!--<script></script `,
      `<div><template shadowrootmode="open">${OPENED}</script `, '<svg><script href="popup.js">'],
  },
  // Лишний «</script>» после элемента без закрывающего тега (самозакрытый SVG-скрипт, <br>, неявно закрытый <p>) данных
  // скрипта не обрывает: срез по нему потерял бы gone.js.
  out31: {
    жив: [`<svg><script href="popup.js"/></script></svg>${GONE}`,
      '<svg><script href="popup.js"/></script></svg><script src="gone.js">', `<svg><script href="popup.js"/></svg>${GONE}`,
      `<br></script >${OWN}${GONE}`, `<p>x</script><div></div>${OWN}${GONE}`],
  },
};

// Известные расхождения с браузерами, а не верное поведение: Chromium, Firefox и WebKit такой SVG-скрипт не исполняют
// (замер out28, повторён в out31), а проверка засчитывает его живым и no-script не печатает. Записано в CHANGELOG,
// «Отложено осознанно». Юниты нужны, чтобы правка границы была видна: начнёт проверка находить no-script — перенести
// форму в MEASURED как мёртвую и поправить CHANGELOG.
const KNOWN_SVG_MISMATCHES = [
  '<svg><script href="popup.js"></script ',
  '<svg><script href="popup.js"><g></g></script a="',
  '<svg><script href="popup.js"></svg>',
  '<svg><script href="popup.js"></style></script ',
  '<svg><script href="popup.js"><g></script ',
];

// Разметка popup, одинаковая в src/ и сборках, → что найдено в каждом пакете.
const PAGES = {
  'всё на месте при любой записи': [
    `<SCRIPT defer SRC='/popup.js?v=1#x'></SCRIPT><script data-x="a>b" src=popup.js></script>
     <link href="./ui.css" rel="alternate StyleSheet"><script src="popup.js" src="gone.js"></script>`, []],
  'не ссылка на скрипт или стили': [
    `<!-- <script src="gone.js"></script> --><script data-src="gone.js"></script>
     <link rel="icon" href="gone.png"><link rel="stylesheet"><scripty src="gone.js">${OWN}`, []],
  'скрипт внутри template': [`<template><script src="gone.js"></script></template>${OWN}`, []],
  // Содержимое декларативного теневого дерева браузер исполняет, обычного template — нет.
  ...Object.fromEntries(['open', 'closed'].flatMap(mode => [
    [`shadowrootmode=${mode}, единственный скрипт`, [shadow(OWN, mode), []]],
    [`shadowrootmode=${mode}, пропавший и внешний скрипты`, [
      OWN + shadow('<script src="gone.js"></script><script src="https://cdn.example.com/x.js"></script>', mode),
      [['missing-ref', 'gone.js', 'popup.html'], ['external-ref', 'popup.html', 'cdn.example.com']]]],
  ])),
  // Тень создают только open и closed в любом регистре; с другим значением это обычный template.
  ...Object.fromEntries(['shadowrootmode="bogus"', 'shadowrootmode=""', 'shadowrootmode'].flatMap(attribute => [
    [`${attribute} инертен, единственный скрипт`, [
      `<div>${modeTemplate(OWN, attribute)}</div>`, [['no-script', 'popup.html', 'popup.html']]]],
    [`${attribute} инертен, рабочий скрипт снаружи`, [`<div>${modeTemplate(GONE, attribute)}</div>${OWN}`, []]],
  ])),
  ...Object.fromEntries(['OPEN', 'Closed'].map(mode => [
    `shadowrootmode=${mode}, регистр не важен`, [shadow(OWN + GONE, mode), [['missing-ref', 'gone.js', 'popup.html']]]])),
  // Второе теневое дерево у того же родителя браузер не создаёт.
  ...Object.fromEntries([[OPEN, OPEN], [OPEN, CLOSED]].flatMap(([first, second]) => [
    [`${first} и ${second} у одного родителя, пропавший во втором`, [
      `<div>${modeTemplate(OWN, first)}${modeTemplate(GONE, second)}</div>`, []]],
    [`${first} и ${second} у одного родителя, рабочий во втором`, [
      `<div>${modeTemplate('', first)}${modeTemplate(OWN, second)}</div>`, [['no-script', 'popup.html', 'popup.html']]]],
  ])),
  'теневые деревья у разных родителей': [
    shadow(OWN) + shadow(GONE), [['missing-ref', 'gone.js', 'popup.html']]],
  'инертный shadowrootmode места у родителя не занимает': [
    `<div>${modeTemplate(GONE, 'shadowrootmode="bogus"')}${modeTemplate(OWN, OPEN)}</div>`, []],
  'стили в теневом дереве': [
    OWN + shadow('<link rel=stylesheet href="gone.css">'), [['missing-ref', 'gone.css', 'popup.html']]],
  'теневое дерево внутри обычного template': [
    `<template>${shadow('<script src="gone.js"></script>')}</template>${OWN}`, []],
  'обычный template внутри теневого дерева': [
    shadow(`${OWN}<template><script src="gone.js"></script></template>`), []],
  'base в теневом дереве не действует': [shadow(`<base href="missing/">${OWN}`), []],
  // Это элемент SVG без content: обычный узел, его скрипт виден в основном дереве один раз.
  'shadowrootmode у template внутри svg': [
    `${OWN}<svg><template shadowrootmode="open"><script href="gone.js"></script></template></svg>`,
    [['missing-ref', 'gone.js', 'popup.html']]],
  'теневое дерево в теневом': [
    shadow('<script src="gone.js"></script>', 'open', 2) + OWN, [['missing-ref', 'gone.js', 'popup.html']]],
  'теневые деревья на пределе глубины': [
    shadow('<script src="gone.js"></script>', 'open', MAX_SHADOW_DEPTH) + OWN,
    [['missing-ref', 'gone.js', 'popup.html']]],
  'теневые деревья глубже предела': [
    shadow('<script src="gone.js"></script>', 'open', MAX_SHADOW_DEPTH + 1) + OWN,
    [['shadow-depth', 'popup.html', MAX_SHADOW_DEPTH]]],

  // Незакрытый script поглощает остаток страницы и не исполняется. Обрыв внутри «</script» его тоже не закрывает.
  ...Object.fromEntries(['<script src="popup.js">', '<script src="popup.js"/>', '<script src="popup.js"></script',
    '<script src="popup.js"></script\n', '<script src="popup.js"><!--<script></script>',
    shadow('<script src="popup.js">')]
    .map(html => [`обрыв, ${JSON.stringify(html)}`, [html, [['no-script', 'popup.html', 'popup.html']]]])),
  // Пробел перед «>» закрывающему тегу не мешает, и обрывом такая страница не считается.
  ...Object.fromEntries(['</script >', '</script\t>', '</script\n>'].flatMap(end => [
    [`скрипт закрыт ${JSON.stringify(end)}`, [`<script src="popup.js">${end}`, []]],
    [`пропавший скрипт закрыт ${JSON.stringify(end)}`, [
      `<script src="gone.js">${end}`, [['missing-ref', 'gone.js', 'popup.html']]]],
  ])),
  // «>» внутри незакрытого значения атрибута тег не завершает (замер out22 и out23).
  ...Object.fromEntries(['</script data-x="', '</script data-x=">', '</script data-x="a>', '</script foo="bar>',
    `</script data-x='`, `</script data-x='>`, '</script a="x>y" b="z>']
    .map(end => [`обрыв в значении атрибута, ${end}`, [
      `<script src="popup.js">${end}`, [['no-script', 'popup.html', 'popup.html']]]])),
  // Тег закрыт. В последних трёх кавычка после «=» есть, но значения не открывает: она внутри другого значения или вне тега.
  ...Object.fromEntries(['</script>', '</script foo="bar">', '</script data-x=>', '</script a="b=" >', '</script a=b="c>',
    '</script >a="b'].map(end => [`закрыт тегом ${end}`, [`<script src="popup.js">${end}`, []]])),
  // Кавычка в имени атрибута и «</script» в комментарии тега не обрывают, а «>» в закрытом значении его не закрывает
  // (замер out24).
  'обрыв после закрытого значения с «>»': [
    '<script src="popup.js"></script a=">" b', [['no-script', 'popup.html', 'popup.html']]],
  'закрыт тегом с кавычкой в имени атрибута': ['<script src="popup.js"></script =">', []],
  '«</script» с кавычкой в комментарии, рабочий скрипт после': [`<!-- </script x=' -->${OWN}`, []],
  '«</script» с кавычкой в комментарии, рабочий скрипт перед': [`${OWN}<!-- </script y=' -->`, []],
  '«</script» с кавычкой в комментарии, пропавший скрипт после': [
    `<!-- </script x=' -->${GONE}`, [['missing-ref', 'gone.js', 'popup.html']]],
  ...Object.fromEntries(Object.entries(MEASURED).flatMap(([source, verdicts]) => Object.entries(verdicts)
    .flatMap(([verdict, pages]) => pages.map(html => [`${source}, скрипт ${verdict}: ${JSON.stringify(html)}`, [html, [
      ...(html.includes('gone.js') ? [['missing-ref', 'gone.js', 'popup.html']] : []),
      ...(verdict === 'мёртв' ? [['no-script', 'popup.html', 'popup.html']] : [])]]])))),
  ...Object.fromEntries(KNOWN_SVG_MISMATCHES.map(html => [
    `известное расхождение, мёртвый SVG-скрипт засчитан: ${JSON.stringify(html)}`, [html, []]])),
  // Второй случай — сама метка: в файле UTF-8 одиночного суррогата быть не может, и она читается уже другой.
  ...Object.fromEntries(['// ac-end-of-page', END_MARK].map(body => [
    `текст скрипта как метка конца страницы, ${JSON.stringify(body)}`, [`<script src="popup.js">${body}</script>`, []]])),
  'рабочий скрипт перед незакрытым': [`${OWN}<script src="gone.js">`, [['missing-ref', 'gone.js', 'popup.html']]],
  ...Object.fromEntries(['', `<!-- <script src="gone.js"> -->`, '<!-- <script>', '<!-- </script ',
    '<p title="<script src=gone.js>">', '<template><script src="gone.js">']
    .map(tail => [`скрипт закрыт, в конце ${JSON.stringify(tail)}`, [OWN + tail, []]])),
  'открывающий тег в строке скрипта': [
    `<script src="popup.js">var s='<script src="gone.js">';</script>`, []],
  'тег внутри данных скрипта': [`<script><script src="gone.js"></script></script>${OWN}`, []],
  'HTML-строка в данных скрипта': [
    `<script>var x = '<link rel="stylesheet" href="gone.css">';</script>${OWN}`, []],
  'стили внутри noscript': [`<noscript><link rel="stylesheet" href="gone.css"></noscript>${OWN}`, []],
  // Вложенный template не закрывает внешний; тег сразу после </template> и src скрипта с телом не теряются.
  'внутри template не считается, снаружи считается': [
    `<template><template></template><script src="gone.js"></script></template><script src="gone.js">var x;</script>
     <template><link rel="stylesheet" href="inner.css"></template><link rel="stylesheet" href="gone.css">`,
    [['missing-ref', 'gone.js', 'popup.html'], ['missing-ref', 'gone.css', 'popup.html']]],
  'путь с запросом, точками и пробелом': [
    '<script src="a/../gone.js?v=1"></script><link rel=stylesheet href="my file.css">',
    [['missing-ref', 'gone.js', 'popup.html'], ['missing-ref', 'my%20file.css', 'popup.html']]],
  // Один запрос или якорь разрешился бы в саму страницу. Рядом с рабочим скриптом no-script не появляется.
  'пустой адрес': [['', '?v=1', '#x'].map(address => `<script src="${address}"></script>`).join('') + OWN,
    Array(3).fill(['missing-ref', '', 'popup.html'])],
  // Пробел перед запросом — часть пути, и браузер его сохраняет; неразрывный не срезает даже с края.
  'пробел в конце пути': [
    ['popup.js ?v=1', 'popup.js%20?v=1', 'popup.js\u00A0'].map(address => `<script src="${address}"></script>`).join(''),
    ['popup.js%20', 'popup.js%20', 'popup.js%C2%A0'].map(path => ['missing-ref', path, 'popup.html'])],
  'запрос, якорь, табуляция и пробел с краю пути не меняют': [
    `<link rel="stylesheet" href=" ui.css">${['popup.js?v=1', 'popup.js#f?x', 'popup.js\t?v=1']
      .map(address => `<script src="${address}"></script>`).join('')}`, []],
  'адреса вне пакета': [
    `<script src="https://cdn.example.com/x.js"></script><link rel="stylesheet" href="//css.example.com/x.css">
     <script src="data:text/javascript,1"></script>`,
    ['cdn.example.com', 'css.example.com', 'data:'].map(source => ['external-ref', 'popup.html', source])],
  // Условный адрес корня пакета в самой разметке — такой же чужой хост, как любой другой.
  'адреса с условным хостом пакета': [
    ['https://package.invalid/popup.js', '//package.invalid/popup.js', String.raw`/\package.invalid/popup.js`,
      '/\t/package.invalid/popup.js', 'HTTPS:popup.js'].map(address => `<script src="${address}"></script>`).join(''),
    Array(5).fill(['external-ref', 'popup.html', 'package.invalid'])],

  'base без href': [`<base target="_blank">${OWN}`, []],
  'base внутри template': [`<template><base href="missing/"></template>${OWN}`, []],
  'каждый base с href, без запроса и якоря': [
    `<base href="a/?x=1"><base><base href="b/#x">${OWN}`, ['a/', 'b/'].map(href => ['bad-base', 'popup.html', href])],
  // Ссылки разрешаются без оглядки на base, поэтому рядом с bad-base других находок нет.
  ...Object.fromEntries(['https://[', '', 'missing/', 'https://cdn.example.com/', 'data:,x'].flatMap(href => {
    const base = `<base href="${href}">`;
    const expected = [['bad-base', 'popup.html', href]];
    return [
      [`base href="${href}" в начале`, [base + OWN, expected]],
      [`base href="${href}" в конце`, [OWN + base, expected]],
    ];
  })),
};
for (const [name, [html, expected]] of Object.entries(PAGES)) {
  test(`пакет: страница — ${name}`, async t => {
    const found = await problems(t, inCopies(p => { p['popup.html'] = html; }));
    assert.deepEqual(found, eachPackage(...expected));
  });
}

// Первый адрес — путь в пакете, второй — чужой хост, остальные не разбираются, но по схеме видно, что они чужие.
const script = address => `<script src="${address}"></script>`;
for (const [name, html, expected] of [
  ['путь', script(`${KEY}?x=1`), ['missing-ref', 'ac_00000…', 'popup.html']],
  ['хост', script(`https://${KEY}.example.com/?x=1`), ['external-ref', 'popup.html', 'ac_00000….example.com']],
  ['короткий неразборчивый адрес', script(`https://[${KEY}?x=1`) + OWN,
    ['external-ref', 'popup.html', 'https://[ac_00000…']],
  ['длинный неразборчивый адрес', script(`https://[${KEY}${'x'.repeat(60)}?x=1`) + OWN,
    ['external-ref', 'popup.html', `https://[ac_00000…${'x'.repeat(22)}`]],
  ['длинный base', `<base href="https://[${KEY}${'x'.repeat(60)}?x=1">${OWN}`,
    ['bad-base', 'popup.html', `https://[ac_00000…${'x'.repeat(22)}`]],
]) {
  test(`пакет: ключ и запрос в ссылке страницы не печатаются — ${name}`, async t => {
    const options = await fixture(t, inCopies(p => { p['popup.html'] = html; }));
    const found = await checkPackage(options);
    assert.deepEqual(found.map(({ code, where, subject }) => [code, where, subject]),
      eachPackage(expected, ['key-bytes', 'popup.html', KEY.length]));
    const lines = [];
    await run(options, line => lines.push(line));
    for (const secret of [KEY_PREFIX, '?x=1']) assert.ok(!lines.join('\n').includes(secret));
  });
}

/** Одно имя сразу во всех местах, откуда оно попадает в вывод; возвращает все напечатанные строки. */
async function printed(t, name) {
  const options = await fixture(t, p => {
    p.chrome[MANIFEST].options_ui.page = `${name}.html`;
    p.chrome['popup.html'] = script(`${name}.js`) + script(`https://${name}.example.com/`) + script(`https://[${name}`);
    p.chrome[EN][name] = { message: 'x' };
    p.xpi[`${name}.txt`] = 'x';
  });
  const lines = [];
  await run(options, line => lines.push(line));
  return lines;
}

const LEAK_LENGTH = 12;
const LEAKS = Array.from({ length: SECRET.length - LEAK_LENGTH + 1 }, (_, i) => SECRET.slice(i, i + LEAK_LENGTH));
for (const [name, value] of Object.entries({
  'один ключ': SECRET_KEY,
  'смежные ключи': ADJACENT,
  'два целых ключа подряд': SECRET_KEY + SECRET_KEY,
  'заглавные буквы': SECRET_KEY.toUpperCase(),
  'hex-серия без префикса': SECRET,
  'самая короткая скрываемая серия': SECRET.slice(0, LEAK_LENGTH),
  'hex-серия вплотную перед ключом': `${SECRET}${SECRET_KEY}`,
})) {
  test(`пакет: секрет не печатается — ${name}`, async t => {
    const lines = await printed(t, value);
    assert.ok(lines.some(line => line.includes('…')));
    for (const line of lines) assert.ok(!LEAKS.some(leak => line.toLowerCase().includes(leak)), line);
  });
}

test('пакет: обычные имена с hex-буквами печатаются целиком', async t => {
  for (const name of ['feedback-decade-facade', 'ac_dead', 'chunk-1a2b3c4d', 'deadbeef123']) {
    const output = (await printed(t, name)).join('\n');
    for (const suffix of ['.html', '.js', '.txt', '.example.com']) assert.ok(output.includes(name + suffix), output);
  }
});

// «#», «?», «%» и пробел — часть имени файла: popup.js под таким именем страница не найдёт.
for (const suffix of ['#old', '?v=1', '%', '%20', ' ', '\t', '\x01']) {
  test(`пакет: вместо popup.js файл ${JSON.stringify(`popup.js${suffix}`)}`, async t => {
    assert.deepEqual(await problems(t, ({ chrome }) => {
      chrome[`popup.js${suffix}`] = chrome['popup.js'];
      delete chrome['popup.js'];
    }), [['missing-ref', 'chrome/popup.js', 'popup.html']]);
  });
}

test('пакет: файл со спецсимволом в имени находится по закодированной ссылке', async t => {
  const names = { 'a#b.js': 'a%23b.js', 'a?b.js': 'a%3Fb.js', '100%.js': '100%25.js', 'my file.js': 'my file.js' };
  assert.deepEqual(await problems(t, inCopies(p => {
    p['popup.html'] = Object.values(names).map(script).join('') + OWN;
    for (const name of Object.keys(names)) p[name] = 'x';
  })), []);
});

// Значение type (undefined — атрибута нет) → исполняется ли скрипт. По замеру в Chromium, Firefox и WebKit;
// « module » исполняет один Firefox, поэтому такая страница считается мёртвой.
for (const [type, executable] of [
  [undefined, true], ['module', true], ['text/javascript', true], ['application/javascript', true],
  ['application/x-javascript', true], ['MODULE', true], ['application/JAVASCRIPT', true],
  ['\ttext/javascript', true], ['', true], ['   ', false], [' module ', false], ['  module  ', false],
  ['text/javascript; charset=utf-8', false], ['text/javascript;charset=utf-8', false], [';charset=utf-8', false],
  ['text/ javascript', false],
  // Пробел только с одного края: двусторонние значения выше не отличают trimStart от trimEnd.
  [' module', false], ['\nmodule', false],
  [' text/javascript', true], ['text/javascript ', true], ['\napplication/javascript\t', true],
  ['text/ecmascript', true], ['application/ecmascript', true], ['APPLICATION/ECMASCRIPT', true],
  [' text/ecmascript', true], ['application/ecmascript ', true], ['text/ecmascript; charset=utf-8', false],
  ['text/plain', false], ['application/json', false], ['importmap', false], ['x-unknown', false],
  ['text/plain; charset=utf-8', false], ['text/module', false], // text/module — не тип JavaScript, а блок данных
  // Устаревшие имена и имена с версией.
  ['text/x-javascript', true], ['text/livescript', true], ['application/x-ecmascript', true],
  ['text/javascript1.5', true], ['text/javascript1.6', false], ['application/javascript1.6', false],
  ['text/ecmascript1.5', false], ['application/x-ecmascript; charset=utf-8', false], ['text/vbscript', false],
]) {
  test(`пакет: script type=${JSON.stringify(type)} — ${executable ? 'скрипт' : 'no-script'}`, async t => {
    const attribute = type === undefined ? '' : ` type="${type}"`;
    const found = await problems(t, inCopies(p => { p['popup.html'] = `<script${attribute} src="popup.js"></script>`; }));
    assert.deepEqual(found, executable ? [] : inAll('no-script', 'popup.html', 'popup.html'));
  });
}

// Значения language у скрипта без type по замеру в тех же трёх движках (ac-31k3, out4–out8). Пробелы по краям убивают
// скрипт, регистр не важен. Мёртвые — DEAD_LANGUAGES из проверки.
const LIVE_LANGUAGES = ['', 'javascript', 'JavaScript', 'JAVASCRIPT', 'ecmascript', 'livescript', 'jscript',
  'x-javascript', 'x-ecmascript', 'javascript1.5'];

// Атрибуты, которые отключают скрипт при годном type. По замеру в тех же трёх движках: nomodule на модуль не действует,
// а language выбирает язык, только если атрибута type нет вовсе: даже пустой type его отменяет.
for (const [attributes, executable] of [
  ['nomodule', false], ['nomodule=""', false], ['type="text/javascript" nomodule', false],
  ['type="module" nomodule', true], ['type="MODULE" nomodule', true],
  ...LIVE_LANGUAGES.map(language => [`language="${language}"`, true]),
  ...DEAD_LANGUAGES.map(language => [`language="${language}"`, false]),
  ['type="text/javascript" language="json"', true], ['type="" language="json"', true],
  ['type="module" language="json"', true], ['type="text/javascript" language="mocha"', true],
  ['defer', true], ['async', true],
  ['for="foo" event="onclick"', false], ['for="foo"', true], ['event="onclick"', true],
  // Пара for и event отключает только классический скрипт. С for="window" event="onload" браузеры его исполняют, но
  // проверка намеренно строже.
  ['for="bogus" event="bogus"', false], ['type="module" for="bogus" event="bogus"', true],
  ['for="window" event="onload"', false],
]) {
  test(`пакет: script ${attributes} — ${executable ? 'скрипт' : 'no-script'}`, async t => {
    const found = await problems(t, inCopies(p => { p['popup.html'] = `<script ${attributes} src="popup.js"></script>`; }));
    assert.deepEqual(found, executable ? [] : inAll('no-script', 'popup.html', 'popup.html'));
  });
}

// Единственный скрипт без адреса или с неразборчивым адресом: исполнять нечего, а прежняя находка о ссылке остаётся.
for (const [address, reference] of [
  ...['', '   ', '?v=1'].map(empty => [empty, ['missing-ref', '', 'popup.html']]),
  ['https://[', ['external-ref', 'popup.html', 'https://[']],
]) {
  test(`пакет: единственный скрипт src=${JSON.stringify(address)} — no-script`, async t => {
    const found = await problems(t, inCopies(p => { p['popup.html'] = script(address); }));
    assert.deepEqual(found, eachPackage(['no-script', 'popup.html', 'popup.html'], reference));
  });
}

// Вместо скрипта браузер получит HTML. «\x01» парсер URL срезает, и пустой адрес разрешается в саму страницу.
for (const [name, html, executable] of [
  ['сама страница', script('\x01'), false],
  ['соседняя страница', script('options.html'), false],
  ['соседняя страница в верхнем регистре', script('options.HTML'), false],
  ['соседняя страница рядом с рабочим скриптом', OWN + script('options.html'), true],
  // Модулю отказывает то же правило страниц, что и классическому скрипту, а не правило о стилях.
  ['type="module" на ui.html: страница, no-script', '<script type="module" src="ui.html"></script>', false],
  ['type="module" на UI.HTML: страница, no-script', '<script type="module" src="UI.HTML"></script>', false],
]) {
  test(`пакет: скрипт ведёт на HTML — ${name}`, async t => {
    const found = await problems(t, inCopies(p => {
      p['popup.html'] = html;
      // Чтобы к no-script не добавился missing-ref.
      for (const copy of ['options.HTML', 'ui.html', 'UI.HTML']) p[copy] = p['options.html'];
    }));
    assert.deepEqual(found, executable ? [] : inAll('no-script', 'popup.html', 'popup.html'));
  });
}

// Страница без .html в имени: скрипт на неё саму узнаётся по совпадению пути, а не по расширению.
test('пакет: скрипт ведёт на саму страницу без расширения .html', async t => {
  const found = await problems(t, p => {
    everywhere(m => { m.action.default_popup = 'popup.htm'; })(p);
    inCopies(files => { files['popup.htm'] = script('\x01'); })(p);
  });
  assert.deepEqual(found, inAll('no-script', 'popup.htm', 'popup.htm'));
});

// Ведущий управляющий символ срезает парсер URL, и браузер уходит на чужой хост. Путь совпадает с файлом пакета,
// поэтому выдать такой адрес может только его origin.
for (const control of ['\x01', '\x1B', '\x1F']) {
  for (const address of ['https://evil.invalid/popup.html', '//evil.invalid/popup.html', 'https://evil.invalid/gone.js']) {
    test(`пакет: внешний адрес после управляющего символа — ${JSON.stringify(control + address)}`, async t => {
      const found = await problems(t, inCopies(p => { p['popup.html'] = OWN + script(control + address); }));
      assert.deepEqual(found, inAll('external-ref', 'popup.html', 'evil.invalid'));
    });
  }
}

// Условный хост пакета сравнением origin не поймать: выдаёт адрес только схема, а её парсер видит уже без ведущих
// управляющих символов и пробелов.
for (const prefix of ['', '\x01', '\x1F', ' ', '\x01 \x02']) {
  for (const address of ['https://package.invalid/popup.js', '//package.invalid/popup.js']) {
    test(`пакет: условный хост пакета — внешний, ${JSON.stringify(prefix + address)}`, async t => {
      const found = await problems(t, inCopies(p => { p['popup.html'] = script(prefix + address); }));
      assert.deepEqual(found, inAll('external-ref', 'popup.html', 'package.invalid'));
    });
  }
}

// Скрипт внутри <svg> берёт адрес из href, без него — из xlink:href; src там не работает. По замеру в тех же трёх
// движках (ac-31k3, out9). Тип модуля требует JavaScript MIME, классическому скрипту он безразличен.
const DEAD = ['no-script', 'popup.html', 'popup.html'];
for (const [html, ...expected] of [
  ['<svg><script src="popup.js"></script></svg>', DEAD],
  ['<svg><script href="popup.js"></script></svg>'],
  ['<svg><script xlink:href="popup.js"></script></svg>'],
  ['<svg><script src="gone.js" href="popup.js"></script></svg>'],
  // Пустой href тоже главнее: рабочий xlink:href рядом с ним не исполняет ни один движок.
  ['<svg><script href="" xlink:href="popup.js"></script></svg>', DEAD, ['missing-ref', '', 'popup.html']],
  ['<svg><script href="gone.js"></script></svg>', ['missing-ref', 'gone.js', 'popup.html']],
  ['<svg><script href="https://evil.invalid/x.js"></script></svg>', ['external-ref', 'popup.html', 'evil.invalid']],
  [`${OWN}<svg><script xlink:href="https://evil.invalid/x.js"></script></svg>`,
    ['external-ref', 'popup.html', 'evil.invalid']],
  ['<svg><script href="ui.css"></script></svg>'],
  ['<svg><script href="popup.html"></script></svg>', DEAD],
  ['<svg><script type="text/plain" href="popup.js"></script></svg>', DEAD],
  ['<svg><script type="module" href="ui.css"></script></svg>', DEAD],
  ['<svg><foreignObject><script src="popup.js"></script></foreignObject></svg>'], // это снова HTML
  ['<script href="popup.js"></script>', DEAD],
  ['<script type="module" src="ui.css"></script>', DEAD],
  ['<script type="module" src="ui.css?v=1#x.js"></script>', DEAD],
  ['<script type="module" src="UI.CSS"></script>', DEAD],
  ['<script type="module" src="manifest.json"></script>', DEAD],
  ['<script src="manifest.json"></script>'], // JSON не исполнится, но синтаксис проверка не смотрит
  ['<script src="ui.css"></script>'],
  ['<script type="text/javascript" src="ui.css"></script>'],
  ['<script type="module" src="popup.js"></script>'],
  ['<script type="module" src="popup.js?v=1"></script>'],
  ['<script type="module" src="popup.js?v=.css"></script>'],
]) {
  test(`пакет: единственный скрипт ${html}`, async t => {
    const found = await problems(t, inCopies(p => {
      p['popup.html'] = html;
      p['UI.CSS'] = p['ui.css']; // чтобы к no-script не добавился missing-ref
    }));
    assert.deepEqual(found, eachPackage(...expected));
  });
}

// Расширение адреса → исполняется ли классический скрипт и модуль. По замеру MIME в тех же трёх движках (ac-31k11, out18
// и out20); .mjs у модуля — по соглашению.
for (const [address, classic, module] of [
  ['popup.js', true, true], ['x.mjs', true, true], ['X.JS', true, true],
  ...['icons/16.png', 'x.svg', 'x.mp4', 'x.mp3', 'X.PNG', 'x.png?v=.js'].map(dead => [dead, false, false]),
  ...['x.woff2', 'x.txt', 'x.zip', 'x.xml', 'ui.css', 'x.json', 'x', 'js'].map(name => [name, true, false]),
]) {
  for (const [type, executable] of [['text/javascript', classic], ['module', module]]) {
    test(`пакет: адрес ${address}, type=${type} — ${executable ? 'скрипт' : 'no-script'}`, async t => {
      const found = await problems(t, inCopies(p => {
        p['popup.html'] = `<script type="${type}" src="${address}"></script>`;
        p[address.replace(/\?.*/, '')] ??= 'x'; // чтобы к no-script не добавился missing-ref
      }));
      assert.deepEqual(found, executable ? [] : eachPackage(DEAD));
    });
  }
}

// Исполняемость решает namespace скрипта после разбора, а не родитель. По замеру в тех же трёх движках: в MathML скрипт
// мёртв, на SVG не действуют nomodule и language, а type действует. Третье поле — какие файлы добавить в пакет.
const MATHML_TEXT = '<math><mtext><script src="ui.js"></script></mtext></math>';
const SVG_FOREIGN = '<svg><foreignObject><script src="ui.js" xmlns="http://www.w3.org/1999/xhtml"></script></foreignObject></svg>';
for (const [html, executable, added = ['ui.js']] of [
  ['<math><script src="ui.js"></script></math>', false],
  ['<math><script type="module" src="ui.js"></script></math>', false],
  [MATHML_TEXT, true],
  ['<svg><script nomodule href="ui.js"></script></svg>', true],
  ['<svg><script language="json" href="ui.js"></script></svg>', true],
  ['<svg><script for="foo" event="onclick" href="ui.js"></script></svg>', true],
  ['<svg><script type="text/plain" href="ui.js"></script></svg>', false],
  ['<svg><script type="module" href="ui.css"></script></svg>', false],
  ['<svg><script href="ui.css"></script></svg>', true],
  // ui.js в пакете нет: возьми проверка адрес из src, появился бы missing-ref.
  ['<svg><script src="ui.js" href="ui.css"></script></svg>', true, []],
  [SVG_FOREIGN, true],
]) {
  test(`пакет: namespace скрипта, ${html} — ${executable ? 'скрипт' : 'no-script'}`, async t => {
    const found = await problems(t, inCopies(p => {
      p['popup.html'] = html;
      for (const name of added) p[name] = 'x';
    }));
    assert.deepEqual(found, executable ? [] : eachPackage(DEAD));
  });
}

test('пакет: парсер страниц сам выдаёт namespace скрипта — MathML, SVG или XHTML', () => {
  const namespaces = ['<math><script></script></math>', '<svg><script></script></svg>', MATHML_TEXT, SVG_FOREIGN]
    .map(html => parseMarkup(html).querySelector('script').namespaceURI);
  assert.deepEqual(namespaces, ['http://www.w3.org/1998/Math/MathML', 'http://www.w3.org/2000/svg',
    'http://www.w3.org/1999/xhtml', 'http://www.w3.org/1999/xhtml']);
});

// NUL — не внешний запрос: парсер HTML заменяет его на U+FFFD, схема с него начаться не может, и адрес остаётся
// относительным. external-ref нет, но файла с таким путём в пакете тоже нет.
test('пакет: адрес после NUL — путь внутри пакета, а не внешний', async t => {
  const found = await problems(t, inCopies(p => {
    p['popup.html'] = OWN + ['evil.invalid/popup.html', 'package.invalid/x.js']
      .map(address => script(`\0https://${address}`)).join('');
  }));
  assert.deepEqual(found, eachPackage(...['evil.invalid/popup.html', 'package.invalid/x.js']
    .map(address => ['missing-ref', `%EF%BF%BDhttps://${address}`, 'popup.html'])));
});

test('пакет: у каждого кода есть сообщение, и лишних сообщений нет', () => {
  const source = readFileSync(join(ROOT, 'tools/check-package.mjs'), 'utf8');
  const codes = new Set([...source.matchAll(/\b(?:report|add)\(\s*'([^']+)'/g)].map(([, code]) => code));
  assert.deepEqual([...codes].sort(), Object.keys(MESSAGES).sort());
});

// Обход папки отдаёт a/b.js раньше a.js, архив — в порядке упаковки; список находок от этого не зависит.
const EXTRA = ['c.js', 'a.js', 'a/b.js', 'b.js'];
for (const [code, target, where] of [['only-in-xpi', 'xpi', 'firefox.xpi'], ['not-in-xpi', 'firefox', 'firefox']]) {
  test(`пакет: порядок ${code} не зависит от порядка файлов`, async t => {
    for (const names of [EXTRA, EXTRA.toReversed()]) {
      const found = await problems(t, p => { for (const name of names) p[target][name] = 'x'; });
      assert.deepEqual(found, EXTRA.toSorted().map(name => [code, `${where}/${name}`]));
    }
  });
}

// Версия одинакова в package.json и в сборках: равенство соблюдено, проверяется только формат.
for (const [version, valid] of [
  ['0.1.0', true], ['65535', true], ['1.2.3.4', true],
  ['1.2.3-beta.1', false], ['1.2.3.4.5', false], ['1.02', false], ['1.65536', false], ['0.0.0', false],
  [1, false],
]) {
  test(`пакет: версия ${JSON.stringify(version)} — ${valid ? 'годится' : 'bad-version'}`, async t => {
    const found = await problems(t, p => {
      p.version = version;
      for (const name of ['chrome', 'firefox', 'xpi']) p[name][MANIFEST].version = version;
    });
    assert.deepEqual(found, valid ? [] : [['bad-version', 'package.json'], ...inAll('bad-version', MANIFEST)]);
  });
}

// Поле манифеста → файл, которого нет ни в папке Firefox, ни в архиве.
const RESOURCES = [
  ['background.scripts', 'background.js'],
  ['icons', 'icons/16.png'],
  ['action.default_popup', 'popup.html'],
  ['action.default_icon', 'icons/action.png'],
  ['options_ui.page', 'options.html'],
  ['content_scripts.js', 'content.js'],
  ['content_scripts.js', 'bridge.js'],
  ['content_scripts.css', 'content.css'],
];
for (const [field, file] of RESOURCES) {
  test(`пакет: нет ресурса ${field} — ${file}`, async t => {
    assert.deepEqual(await problems(t, both(p => { delete p[file]; })), inBoth('no-resource', file, field));
  });
}

// Этих полей в исходных манифестах сейчас нет, поэтому рядом законно стоит и foreign-key.
test('пакет: нет ресурсов web_accessible_resources, sidebar_action и browser_action', async t => {
  const found = await problems(t, ({ chrome }) => {
    Object.assign(chrome[MANIFEST], {
      web_accessible_resources: [
        { resources: ['/popup.html', 'options.html#tab', 'options.html?x=1', 'icons/*.png', 'gone/*.png', 'gone.js'] },
        // Маска обязана покрыть путь целиком, а точка в ней — только точка.
        { resources: ['icons/*.pn', 'cons/*.png', 'icons/*.p.g'] },
        'mv2.js',
      ],
      sidebar_action: { default_panel: 'panel.html', default_icon: 'side.png' },
      browser_action: { default_popup: 'old.html' },
    });
  });
  assert.deepEqual(found.filter(([code]) => code === 'no-resource'), [
    ['no-resource', 'chrome/old.html', 'browser_action.default_popup'],
    ['no-resource', 'chrome/panel.html', 'sidebar_action.default_panel'],
    ['no-resource', 'chrome/side.png', 'sidebar_action.default_icon'],
    ['no-resource', 'chrome/gone/*.png', 'web_accessible_resources'],
    ...['gone.js', 'icons/*.pn', 'cons/*.png', 'icons/*.p.g', 'mv2.js']
      .map(path => ['no-resource', `chrome/${path}`, 'web_accessible_resources']),
  ]);
});

test('пакет: архив с испорченным байтом — bad-archive', async t => {
  const zip = new JSZip();
  zip.file('content.js', 'содержимое'); // без сжатия: текст лежит в архиве как есть
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  bytes[bytes.indexOf('содержимое')] ^= 1;
  assert.deepEqual(await problems(t, p => { p.xpi = bytes; }), [['bad-archive', 'firefox.xpi']]);
});

const CENTRAL_SIGNATURE = 'PK\x01\x02';
const COMMENT_LENGTH = 32; // смещение поля в записи центрального каталога
// Первое вхождение имени — локальный заголовок, последнее — центральный каталог.
const ARCHIVES = {
  'чужое имя в центральном каталоге': [
    async p => {
      p.xpi = await archive(p.xpi);
      p.xpi.write('nanifest.json', p.xpi.lastIndexOf(MANIFEST));
    },
    [['bad-entry', 'firefox.xpi/nanifest.json', 'имя в центральном каталоге не такое, как в локальном заголовке']]],
  'повтор имени': [
    async p => {
      p.xpi = await archive({ ...p.xpi, 'zontent.js': 'content.js' });
      p.xpi.write('content.js', p.xpi.indexOf('zontent.js'));
      p.xpi.write('content.js', p.xpi.lastIndexOf('zontent.js'));
    },
    [['bad-entry', 'firefox.xpi/content.js', 'имя повторяется']]],
  // Следующая запись content.js заменяет эту в JSZip, и её unsafeOriginalName уже не видно.
  'ненормализованное имя': [
    p => { p.xpi = { 'a/../content.js': 'content.js', ...p.xpi }; },
    ['a/../', 'a/../content.js'].map(name => ['bad-entry', `firefox.xpi/${name}`, 'имя не нормализовано'])],
  'символическая ссылка': [
    async p => { p.xpi = await archive(p.xpi, { 'content.js': 0o120777 }); },
    [['not-a-file', 'firefox.xpi/content.js']]],
  'обычные права и каталоги': [
    async p => {
      p.xpi = await archive({ 'icons/': '', ...p.xpi }, { 'icons/': 0o040755, 'content.js': 0o100644 });
    }, []],
  // JSZip на такой записи молча прекращает чтение каталога.
  'центральный каталог оборван': [
    async p => {
      p.xpi = await archive(p.xpi);
      p.xpi[p.xpi.lastIndexOf(CENTRAL_SIGNATURE)] ^= 1;
    },
    [['bad-archive', 'firefox.xpi']]],
  // Комментарий последней записи залезает на конечную запись архива: JSZip это молча принимает.
  'центральный каталог длиннее положенного': [
    async p => {
      p.xpi = await archive(p.xpi);
      p.xpi.writeUInt16LE(1, p.xpi.lastIndexOf(CENTRAL_SIGNATURE) + COMMENT_LENGTH);
    },
    [['bad-archive', 'firefox.xpi']]],
};
for (const [name, [breakIt, expected]] of Object.entries(ARCHIVES)) {
  test(`пакет: xpi — ${name}`, async t => assert.deepEqual(await problems(t, breakIt), expected));
}

const END_SIGNATURE = 'PK\x05\x06';
/** Прибавляет единицу к двухбайтовым полям конечной записи; числа — смещения от её подписи. */
const bump = (...offsets) => bytes => {
  for (const offset of offsets) {
    const position = bytes.lastIndexOf(END_SIGNATURE) + offset;
    bytes.writeUInt16LE(bytes.readUInt16LE(position) + 1, position);
  }
  return bytes;
};
// Порча готового архива → всегда bad-archive.
const END_RECORDS = {
  'номер диска': bump(4),
  'диск начала каталога': bump(6),
  'число записей на диске': bump(8),
  'общее число записей': bump(10),
  'оба числа записей одинаково': bump(8, 10),
  'размер каталога': bump(12),
  'смещение каталога': bump(16),
  'длина комментария': bump(20),
  'лишний байт после комментария': bytes => Buffer.concat([bytes, Buffer.alloc(1)]),
};
for (const [name, spoil] of Object.entries(END_RECORDS)) {
  test(`пакет: конечная запись xpi — ${name}`, async t => {
    assert.deepEqual(await problems(t, async p => { p.xpi = spoil(await archive(p.xpi)); }),
      [['bad-archive', 'firefox.xpi']]);
  });
}

// Подпись лежит в комментарии последней записи: все счётчики сходятся, выдаёт её только место перед концом.
for (const [name, comment, expected] of [
  ['указатель ZIP64', `PK\x06\x07${'\0'.repeat(16)}`, [['bad-archive', 'firefox.xpi']]],
  ['запись ZIP64', `PK\x06\x06${'\0'.repeat(72)}`, [['bad-archive', 'firefox.xpi']]],
  ['обычный комментарий той же длины', '\0'.repeat(76), []],
]) {
  test(`пакет: перед конечной записью xpi — ${name}`, async t => {
    assert.deepEqual(await problems(t, async p => {
      p.xpi = await archive(p.xpi, undefined, { [Object.keys(p.xpi).at(-1)]: comment });
    }), expected);
  });
}

// Ложная подпись отличается от настоящей тем, что её комментарий не кончается вместе с файлом.
for (const [name, comment] of Object.entries({
  'обычный': 'сборка',
  'с подписью конечной записи': `до ${END_SIGNATURE} после, и этого хватает на целую запись`,
  'с подписью в самом конце': `до ${END_SIGNATURE}`,
  'с подписью и «магическими» числами ZIP64': `${END_SIGNATURE}${'\xFF'.repeat(40)}`,
})) {
  test(`пакет: xpi с комментарием архива цел — ${name}`, async t => {
    assert.deepEqual(await problems(t, async p => {
      const zip = await JSZip.loadAsync(await archive(p.xpi));
      // latin1: байты комментария ровно те, что в строке.
      p.xpi = await zip.generateAsync({
        type: 'nodebuffer', comment, encodeFileName: value => Buffer.from(value, 'latin1'),
      });
    }), []);
  });
}

// Каталог с файлом внутри виден в пути файла, поэтому отдельной находки о нём нет.
test('пакет: ключ в имени каталога папки — одна находка на каждое место', async t => {
  assert.deepEqual(await problems(t, undefined, distDir => {
    for (const path of [`chrome/${SECRET_KEY}`, `chrome/b/${SECRET_KEY}/empty`, `chrome/c/${SECRET_KEY}`,
      `firefox/${SECRET_KEY}`, 'firefox/empty']) mkdirSync(join(distDir, path), { recursive: true });
    writeFileSync(join(distDir, `chrome/c/${SECRET_KEY}/note.txt`), 'x');
  }), ['chrome/ac_1a2b3…/', 'chrome/b/ac_1a2b3…/empty/', 'chrome/c/ac_1a2b3…/note.txt', 'firefox/ac_1a2b3…/']
    .map(where => ['key-bytes', where, KEY.length]));
});

test('пакет: ссылка в папке — not-a-file, даже если ведёт на файл', async t => {
  assert.deepEqual(await problems(t, undefined, distDir => {
    rmSync(join(distDir, 'chrome/content.js'));
    symlinkSync('bridge.js', join(distDir, 'chrome/content.js'));
  }), [['not-a-file', 'chrome/content.js']]);
});

test('пакет: ссылка вместо манифеста Firefox — одна находка, а не ещё bad-json и different', async t => {
  assert.deepEqual(await problems(t, undefined, distDir => {
    rmSync(join(distDir, 'firefox', MANIFEST));
    symlinkSync('../chrome/manifest.json', join(distDir, 'firefox', MANIFEST));
  }), [['not-a-file', 'firefox/manifest.json']]);
});

// Root читает и при правах 000.
test('пакет: нечитаемый вложенный файл — unreadable, остальной пакет проверен',
  { skip: process.getuid?.() === 0 }, async t => {
    assert.deepEqual(await problems(t, p => { p.chrome[BAKED_PATH].api_key = KEY; }, distDir => {
      chmodSync(join(distDir, 'chrome/content.js'), 0);
    }), [['unreadable', 'chrome/content.js'], ['api-key', `chrome/${BAKED_PATH}`, KEY.length],
      ['key-bytes', `chrome/${BAKED_PATH}`, KEY.length]]);
  });

test('пакет: ключ в имени нечитаемого каталога тоже виден', { skip: process.getuid?.() === 0 }, async t => {
  let directory;
  const found = await problems(t, undefined, distDir => {
    directory = join(distDir, 'chrome', SECRET_KEY);
    mkdirSync(directory, { mode: 0 });
  });
  chmodSync(directory, 0o700); // иначе временный каталог не удалить
  assert.deepEqual(found, [['unreadable', 'chrome/ac_1a2b3…'], ['key-bytes', 'chrome/ac_1a2b3…/', KEY.length]]);
});

test('пакет: неожиданная ошибка чтения не проглатывается', async t => {
  const options = await fixture(t, p => { delete p.xpi; });
  mkdirSync(join(options.distDir, 'firefox.xpi'));
  await assert.rejects(checkPackage(options), { code: 'EISDIR' });
  // У команды своя граница на весь запуск, поэтому run() проверяем отдельно от неё.
  const lines = [];
  assert.equal(await run(options, line => lines.push(line)), 1);
  assert.deepEqual(lines, ['проверка прервана: не удалось прочитать src/, dist/ или package.json (EISDIR)']);
});

// Код выхода виден только у настоящего процесса. Копия скрипта берёт dist/ и src/ рядом с собой.
async function command(t, breakIt) {
  const { distDir } = await fixture(t, breakIt);
  const root = dirname(distDir);
  for (const path of ['tools/check-package.mjs', 'src/shared/constants.js']) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(ROOT, path), join(root, path));
  }
  writeFileSync(join(root, 'package.json'), text({ type: 'module', version: VERSION }));
  // Свой type для src/: один из тестов удаляет корневой package.json.
  writeFileSync(join(root, 'src/package.json'), text({ type: 'module' }));
  symlinkSync(join(ROOT, 'node_modules'), join(root, 'node_modules'));
  symlinkSync(join(root, 'tools/check-package.mjs'), join(root, 'link.mjs'));
  const launch = (script = 'tools/check-package.mjs') =>
    spawnSync(process.execPath, [join(root, script)], { encoding: 'utf8' });
  return { root, distDir, launch };
}

test('пакет: команда выходит с 0 на целом наборе и с 1 на сломанном, в том числе по ссылке', async t => {
  const { distDir, launch } = await command(t);
  assert.equal(launch().status, 0);
  rmSync(join(distDir, 'chrome/popup.html'));
  assert.deepEqual([launch().status, launch('link.mjs').status], [1, 1]);
});

const CRASHES = {
  'вместо xpi каталог': [p => { delete p.xpi; }, root => mkdirSync(join(root, 'dist/firefox.xpi')), 'EISDIR'],
  'битый манифест в src/, внутри ключ': [p => { p.src.common = `${KEY}"`; }, () => {}, 'SyntaxError'],
  'нет package.json': [undefined, root => rmSync(join(root, 'package.json')), 'ENOENT'],
};
for (const [name, [breakIt, spoil, reason]] of Object.entries(CRASHES)) {
  test(`пакет: команда прервана (${name}) — код 1 без стека, путей и ключа`, async t => {
    const { root, launch } = await command(t, breakIt);
    spoil(root);
    const { status, stdout, stderr } = launch();
    assert.deepEqual([status, stdout, stderr],
      [1, `проверка прервана: не удалось прочитать src/, dist/ или package.json (${reason})\n`, '']);
  });
}

test('пакет: команда на неразобранном xpi с ключом — код 1 без стека, путей и ключа', async t => {
  const { launch } = await command(t, p => { p.xpi = Buffer.from(`не zip ${SECRET_KEY}`); });
  const { status, stdout, stderr } = launch();
  assert.deepEqual([status, stdout.trimEnd().split('\n'), stderr], [1, [
    `firefox.xpi: ${MESSAGES['bad-archive']}`,
    `firefox.xpi: ${MESSAGES['key-bytes']} — ${KEY.length}`,
    'пакеты: chrome, firefox, firefox.xpi — проблем: 2',
  ], '']);
});

// Текст ошибки JSON.parse цитирует начало файла, то есть и ключ.
for (const [name, config] of Object.entries({
  'непустой api_key': { api_key: KEY },
  'битый конфиг с ключом': `${KEY}"`,
})) {
  test(`пакет: ${name} — код 1, значения в выводе нет`, async t => {
    const options = await fixture(t, ({ chrome }) => { chrome[BAKED_PATH] = config; });
    const lines = [];
    assert.equal(await run(options, line => lines.push(line)), 1);
    assert.ok(lines.some(line => line.includes(`chrome/${BAKED_PATH}`)));
    assert.ok(!lines.join('\n').includes(KEY.slice(0, 8)));
  });

  test(`пакет: команда, ${name} — ключа нет ни в stdout, ни в stderr`, async t => {
    const { launch } = await command(t, ({ chrome }) => { chrome[BAKED_PATH] = config; });
    const { status, stdout, stderr } = launch();
    assert.equal(status, 1);
    assert.ok(stdout.includes(`chrome/${BAKED_PATH}`));
    for (const output of [stdout, stderr]) assert.ok(!output.includes(KEY_PREFIX));
  });
}
