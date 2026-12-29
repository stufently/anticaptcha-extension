// npm run check:package: целостность уже собранных dist/chrome, dist/firefox и dist/firefox.xpi.
// Сам ничего не собирает: проверять надо те файлы, которые потом раздают.
import { realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { JSDOM } from 'jsdom';
import { BAKED_PATH } from '../src/shared/constants.js';

const fromRoot = path => fileURLToPath(new URL(`../${path}`, import.meta.url));
const DIST_DIR = fromRoot('dist');
const SOURCE_DIR = fromRoot('src');
const PACKAGE_JSON = fromRoot('package.json');
const MANIFEST = 'manifest.json';
const COMMON_MANIFEST = 'manifest.common.json';
const CHROME = 'chrome';
const FIREFOX = 'firefox';
const XPI = 'firefox.xpi';
const WORKER = 'service_worker';
const SCRIPTS = 'scripts';
const PACKAGES = [
  { name: CHROME, source: 'manifest.chromium.json', load: readFolder, background: WORKER },
  { name: FIREFOX, source: 'manifest.firefox.json', load: readFolder, background: SCRIPTS },
  { name: XPI, source: 'manifest.firefox.json', load: readArchive, background: SCRIPTS },
];
const MANIFEST_VERSION = 3;
const LOCALES = ['_locales/en/messages.json', '_locales/ru/messages.json'];
/** Файлы, которые tools/build.mjs копирует дословно: [имя в сборке, путь в src/]. Иконки добавляет copiedFiles. */
const COPIED_FILES = [
  ...LOCALES.map(name => [name, name]),
  ['popup.html', 'popup/popup.html'],
  ['options.html', 'options/options.html'],
  ['indicator.css', 'content/indicator.css'],
  ['ui.css', 'shared/ui.css'],
];
// Объект манифеста → его поле с адресом страницы. Других пар браузер не читает.
const ACTION_PAGES = { action: 'default_popup', browser_action: 'default_popup', sidebar_action: 'default_panel' };
const ACTION_ICON = 'default_icon';
const OPTIONS_PAGE = 'options_ui.page';
const POPUP_PAGE = 'action.default_popup';
const DEVTOOLS_PAGE = 'devtools_page';
const PAGE_FIELDS = new Set([OPTIONS_PAGE, DEVTOOLS_PAGE,
  ...Object.entries(ACTION_PAGES).map(([action, field]) => `${action}.${field}`)]);
const WEB_RESOURCES = 'web_accessible_resources';
const CONTENT_SCRIPTS = 'content_scripts';
const CONTENT_FIELDS = ['js', 'css'];
const MESSAGE_REFERENCE = /__MSG_(\w+?)__/g;
const ABSENT = new Set(['ENOENT', 'ENOTDIR']);

// Правила version из манифеста Chrome: до четырёх чисел без ведущих нулей, не все нули.
const VERSION_FORMAT = /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){0,3}$/;
const MAX_VERSION_PART = 65535;

const PAGE_SCRIPT = 'script';
// Скрипты — все: адрес у HTML и SVG в разных атрибутах, и без него ссылку отбрасывает parsePage.
const PAGE_REFERENCES = `${PAGE_SCRIPT}, link[rel~="stylesheet" i][href]`;
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';
// Скрипт в namespace MathML не исполняет ни один из трёх движков (замер в Chromium, Firefox и WebKit, Playwright
// 1.66.1), ни с src, ни с href, ни как модуль. Решает namespace самого элемента после разбора, а не родитель: внутри
// <math><mtext> и <annotation-xml encoding="text/html"> парсер создаёт обычный HTML-скрипт, и он исполняется.
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';
// Атрибуты с адресом, по старшинству: действует первый, который есть, даже пустой. У скрипта внутри <svg> src не
// работает — по замеру в Chromium, Firefox и WebKit (ac-31k3, out9).
const SCRIPT_ADDRESS = ['src'];
const SVG_SCRIPT_ADDRESS = ['href', 'xlink:href'];
const LINK_ADDRESS = ['href'];
const PAGE_BASES = 'base[href]';
// Декларативный Shadow DOM: содержимое такого <template> браузер исполняет, а в основном дереве его нет (замер в
// Chromium, Firefox и WebKit, Playwright 1.66.1, ac-31k9, out16 и ac-31k10, out17). Теневое дерево браузер создаёт
// только для open и closed в любом регистре и только у первого такого шаблона в родителе; с другим значением и второй —
// инертны, как обычный <template>. Родителя не проверяем, это граница: у <ul>, <head> и многих других тени не бывает.
const SHADOW_TEMPLATES = 'template[shadowrootmode="open" i], template[shadowrootmode="closed" i]';
/** Сколько уровней вложенных теневых деревьев обходим; глубже — находка shadow-depth. Экспорт — для юнита. */
export const MAX_SHADOW_DEPTH = 8;
// Незакрытый script поглощает весь остаток страницы как текст и не исполняется. Узнаём его по этой метке, дописанной в
// конец разметки: она окажется в тексте скрипта, только если его ничто не закрыло. Поиск «<script» без «</script» по
// исходному тексту принял бы за тег комментарий или значение атрибута. Одиночный суррогат по краям делает метку
// неповторимой: страница читается как UTF-8, а декодер одиночных суррогатов не выдаёт никогда, что бы ни лежало в файле.
// Обычный текст или управляющие символы скрипт мог бы содержать и сам, и закрытый скрипт сошёл бы за незакрытый.
/** Экспорт — для юнита. */
export const END_MARK = '\uD800ac-end-of-page\uD800';
// Закрывающий тег скрипта: после имени обязателен разделитель, иначе «</script» — ещё текст (замер out22, out26).
// Парсер без разделителя данные и сам не обрывает, поэтому здесь это запись правила, а не отдельная защита: без него
// индексы openTail() те же (перебор 1,2 млн разметок).
const SCRIPT_END_TAG = /^<\/script[\t\n\f\r />]/i;
const SCRIPT_END_TAG_LENGTH = '</script>'.length;
// Адрес со схемой или с «//» ведёт из пакета. «\\» парсер URL читает как «/», а переводы строк и табуляции выбрасывает.
const ABSOLUTE_ADDRESS = /^(?:[a-z][a-z\d+.-]*:|[\\/]{2})/i;
const IGNORED_IN_ADDRESS = /[\t\r\n]/g;
// Ведущие управляющие символы и пробелы парсер URL срезает, и схема начинается после них. NUL здесь нет: его ещё парсер
// HTML заменяет на U+FFFD, и адрес остаётся относительным.
// eslint-disable-next-line no-control-regex -- управляющие символы здесь и ищем
const LEADING_STRIPPED = /^[\u0001-\u0020]+/;
// Условный адрес корня пакета: ссылки страницы разрешаются от него так же, как в браузере.
const PACKAGE_ORIGIN = 'https://package.invalid';
// Неразобранный адрес — произвольный текст из файла: для поиска места хватит начала.
const MAX_RAW_ADDRESS = 40;
// Ключ ac_… в любом имени или адресе: печатаем не больше восьми символов. Второй вариант — серия от 12 hex-цифр без
// префикса: у смежных ключей «ac_0000ac_…» первый вариант забирает «ac» второго префикса, и остаток его не узнаёт.
const KEY_TAIL = /(ac_[\da-f]{5}|[\da-f]{5}(?=[\da-f]{7}))[\da-f]+/gi;
// Целый ключ в имени или в байтах файла. Просто длинная hex-серия (контрольная сумма) — не находка.
const WHOLE_KEY = /ac_[\da-f]{32,}/i;
// Значения параметров в запросе и якоре: всё после «=» до «&» или «#», кроме «*». «=» в пути — не параметр.
const PARAMETER_VALUE = /(?<=[?#].*=[^&#]*)[^*&#]+/gs;
// Значения type, с которыми скрипт исполняется, — по замеру в Chromium, Firefox и WebKit (Playwright 1.66.1, замер
// ac-31k3, out4–out8), а не по памяти о MIME. Не смягчать: параметры после «;» и type из одних пробелов не принимает ни
// один из трёх, « module » с пробелами исполняет только Firefox. Пробелы по краям допустимы лишь у остальных типов,
// пустая строка — то же, что type без значения. Устаревшие text/x-javascript, text/livescript и
// application/x-ecmascript исполняют все три. Из имён с версией здесь только text/javascript1.5; text/javascript1.6,
// text/ecmascript1.5 и application/javascript1.6 мертвы. Список уже браузерного: text/jscript, text/x-ecmascript и
// text/javascript1.0 браузеры тоже исполняют, но проверка их не засчитывает.
const JAVASCRIPT_TYPES = [
  'text/(?:x-)?javascript', 'text/javascript1\\.5', 'text/(?:ecma|live)script',
  'application/(?:x-)?(?:java|ecma)script',
].join('|');
const EXECUTABLE_TYPE = new RegExp(`^(?:module|[\\t\\n\\f\\r ]*(?:${JAVASCRIPT_TYPES})[\\t\\n\\f\\r ]*)?$`, 'i');
const TYPE = 'type';
// По тому же замеру nomodule (и пустой) отключает скрипт во всех трёх движках, но на type="module" не действует.
const NO_MODULE = 'nomodule';
const MODULE_TYPE = /^module$/i;
// Устаревший language браузер читает, только если атрибута type нет вовсе: рядом с любым type, даже пустым, скрипт с
// language="json" исполняют все три движка.
const LANGUAGE = 'language';
// Устаревшая пара for и event отключает скрипт, каждый из атрибутов по отдельности — нет (замер в тех же трёх движках).
// На модуль пара не действует: он исполняется и с for="bogus" event="bogus" (замер ac-31k11, out18). Для классического
// скрипта правило conservative, строже браузера: for="window" event="onload" браузеры исполняют, проверка — нет.
const FOR = 'for';
const EVENT = 'event';
// Живые значения language без type (тот же замер, out4–out8), в нижнем регистре: регистр не важен. Пробелы не срезать:
// « javascript » не исполняет никто. Список уже браузерного: javascript1.0 и javascript1.4 тоже исполняются.
const SCRIPT_LANGUAGES = new Set(['', 'javascript', 'ecmascript', 'livescript', 'jscript', 'x-javascript',
  'x-ecmascript', 'javascript1.5']);
/** Мёртвые значения language без type — тот же замер, out4–out8. Проверке хватает списка живых, этот — для юнитов. */
export const DEAD_LANGUAGES = ['json', 'vbscript', 'mocha', 'MOCHA', ' javascript ', '   ', 'javascript2.0',
  'jscript5.6', 'livescript3.0', 'x-jscript'];
// Вместо скрипта браузер получит разметку и ничего не исполнит.
const HTML_PATH = /\.html$/i;
// Модуль исполняется, только если MIME type — JavaScript. Замер ac-31k11 (out18, out20) в Chromium, Firefox и WebKit, тело
// файла — рабочий JS: модуль жив на .js и мёртв на .css, .json, .txt, .xml, .zip, .pdf, .wasm, шрифтах, картинках, видео,
// звуке и без расширения. MIME задавал сервер замера по HTTP; своей таблицы у загрузчика пакета мы не мерили.
// .mjs, .cjs и .jsm — по соглашению, а не по замеру: какой MIME даст им загрузчик пакета, не измерено.
const MODULE_PATH = /\.(?:js|mjs|cjs|jsm)$/i;
// Классическому скрипту браузер отказывает только на image/*, video/* и audio/* (тот же замер; .jpeg и .tif — те же типы,
// что измеренные .jpg и .tiff). Шрифты, текст, pdf, zip, xml, wasm и octet-stream исполняются, поэтому их здесь нет. Нет и
// .json: там мешает только синтаксис, а его проверка не смотрит. Адреса .html исключает isPage в isExecutable().
// Скрипт в SVG на image/* отдельно не мерили: правило для него то же.
const NOT_SCRIPT_PATH = /\.(?:png|jpe?g|gif|webp|ico|svg|bmp|avif|tiff?|mp4|mp3|wav)$/i;

// Смещения полей от начала записи ZIP (APPNOTE 4.3.7, 4.3.12, 4.3.16).
const END_RECORD = {
  signature: 'PK\x05\x06', disk: 4, directoryDisk: 6, diskEntries: 8, entries: 10, size: 12, directory: 16,
  commentLength: 20, length: 22,
};
// Запись ZIP64 и её указатель стоят вплотную перед обычной конечной записью (APPNOTE 4.3.14, 4.3.15).
const ZIP64_LOCATOR = { signature: 'PK\x06\x07', length: 20 };
const ZIP64_RECORD = { signature: 'PK\x06\x06', length: 56 };
// Такое значение поля означает «настоящее число — в записи ZIP64».
const ZIP64_UINT16 = 0xFFFF;
const ZIP64_UINT32 = 0xFFFFFFFF;
const CENTRAL_HEADER = {
  signature: 'PK\x01\x02', nameLength: 28, extraLength: 30, commentLength: 32, attributes: 38, local: 42, name: 46,
};
const LOCAL_HEADER = { signature: 'PK\x03\x04', nameLength: 26, name: 30 };
const SIGNATURE_LENGTH = 4;
// Unix mode лежит в старшей половине внешних атрибутов.
const MODE_SHIFT = 16;
const TYPE_MASK = 0o170000;
const TYPE_FILE = 0o100000;
const TYPE_DIRECTORY = 0o040000;
const BAD_NAME = {
  mismatch: 'имя в центральном каталоге не такое, как в локальном заголовке',
  duplicate: 'имя повторяется',
  altered: 'имя не нормализовано',
};

export const MESSAGES = {
  missing: 'нет в сборке',
  unreadable: 'не читается',
  'not-a-file': 'не обычный файл',
  'bad-archive': 'архив не читается',
  'bad-entry': 'запись архива испорчена',
  'bad-json': 'не разбирается как JSON-объект',
  version: 'version нет или не совпадает с package.json',
  'bad-version': 'version не по правилам Chrome: 1–4 числа 0–65535 без ведущих нулей, не все нули',
  'manifest-version': `manifest_version должен быть ${MANIFEST_VERSION}`,
  'no-content-scripts': 'content_scripts должен быть непустым массивом записей, в каждой — непустой js или css',
  'no-background': 'нет фонового скрипта для этого браузера; ключ',
  'foreign-background': 'фоновый скрипт другого браузера; ключ',
  'foreign-key': 'лишний ключ манифеста для этого браузера',
  'absent-key': 'нет ключа манифеста, который есть в src/',
  'changed-key': 'значение не такое, как в src/; ключ',
  'no-message': 'манифест ссылается на перевод, а его нет; ключ',
  'no-resource': 'файла нет, а манифест на него ссылается; поле',
  'content-mask': 'маску * в content_scripts браузер не понимает и ничего не внедрит; поле',
  'empty-resource': 'файл есть, но пустой; где на него ссылка',
  'no-page': 'нет адреса страницы, без которой расширение не работает; поле',
  'misplaced-key': 'в корне манифеста браузер этот ключ не читает; ключ',
  'missing-ref': 'файла нет, а страница на него ссылается; страница',
  'external-ref': 'страница берёт скрипт или стили не из пакета; источник',
  'bad-base': 'страница манифеста не должна использовать <base href>; адрес',
  'shadow-depth': 'теневые деревья вложены слишком глубоко, дальше страница не проверена; предел',
  'no-script': 'страница не подключает ни одного исполняемого скрипта; страница',
  'changed-file': 'содержимое не такое, как в src/; исходный файл',
  'no-source': 'сверить не с чем, исходного файла нет в src/; исходный файл',
  untranslated: 'нет перевода, который есть в другой локали; ключ',
  'api-key': 'api_key не пуст, раздавать нельзя: соберите без локального config/; длина',
  'key-bytes': 'в имени или содержимом есть ключ ac_…, раздавать нельзя; длина',
  'only-in-xpi': 'есть в архиве, нет в папке firefox',
  'not-in-xpi': 'есть в папке, нет в firefox.xpi',
  different: 'содержимое не такое, как в папке firefox',
};

// web-ext пакует xpi через zip-dir, а тот — через jszip. Идём по той же цепочке: jszip не объявлен
// в package.json, и прямой import зависел бы от того, куда его положил npm.
const PACKER_CHAIN = ['web-ext', 'zip-dir'];
export const JSZip = PACKER_CHAIN.reduce(
  (require, name) => createRequire(require.resolve(name)), createRequire(import.meta.url))('jszip');
// Парсер самого jsdom: положения узлов в разметке jsdom отдаёт только для документа, а не для фрагмента.
const { parseFragment } = await import(
  pathToFileURL(createRequire(createRequire(import.meta.url).resolve('jsdom')).resolve('parse5')).href);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isFilled = value => typeof value === 'string' && value.length > 0;
const list = value => [value ?? []].flat();
const isBlank = value => isObject(value) && Object.keys(value).length === 0;
/** Массив из одних {} ни на один файл не ссылается: для проверок это тот же []. */
const contentScripts = value => Array.isArray(value) && value.every(isBlank) ? [] : value;
const paths = value => isObject(value) ? Object.values(value) : list(value);
/** Адрес из манифеста → имя файла в пакете. Флаг s: запрос с переводом строки иначе остался бы в имени и в выводе. */
const packagePath = value => String(value).replace(/^\/|[?#].*$/gs, '');
/** Имена параметров и «*» остаются: по ним видно, где маска. */
const hideParameters = value => value.replace(PARAMETER_VALUE, '…');
const hideKeys = value => typeof value === 'string' ? value.replace(KEY_TAIL, '$1…') : value;
/** null — файл есть, но не прочитан: об этом уже доложено, и пустым он не считается. */
const isEmptyFile = (files, name) => files.get(name)?.length === 0;
/** По кодам символов: порядок не зависит ни от readdir, ни от записей архива, ни от локали. */
const byName = files => [...files].sort(([a], [b]) => a < b ? -1 : 1);

/**
 * Файл, о котором уже доложено, остаётся в составе как null: иначе он всплыл бы ещё и как пропавший.
 * directories — только каталоги, из которых не взято ни одного имени (пустые и нечитаемые): остальные видны в путях
 * своих файлов, и ключ в имени такого каталога дал бы вторую находку о том же.
 */
async function readFolder(root, report) {
  const files = new Map();
  const directories = [];
  const open = path => readdir(path, { withFileTypes: true });
  const walk = async (entries, prefix) => {
    for (const entry of entries) {
      const name = prefix + entry.name;
      const path = join(root, name);
      if (!entry.isDirectory()) files.set(name, null);
      try {
        if (entry.isDirectory()) {
          const inner = await open(path);
          if (!inner.length) directories.push(`${name}/`);
          await walk(inner, `${name}/`);
        } else if (entry.isFile()) files.set(name, await readFile(path));
        else report('not-a-file', name);
      } catch (error) {
        if (!error.code) throw error;
        if (entry.isDirectory()) directories.push(`${name}/`);
        report('unreadable', name);
      }
    }
  };
  await walk(await open(root), '');
  return { files, directories };
}

const hasSignature = (bytes, offset, { signature }) =>
  bytes.toString('latin1', offset, offset + SIGNATURE_LENGTH) === signature;

/** Имя из заголовка записи; чужая подпись — ошибка. */
function headerName(bytes, offset, header) {
  if (!hasSignature(bytes, offset, header)) {
    throw new Error('нет подписи записи ZIP');
  }
  const start = offset + header.name;
  return bytes.subarray(start, start + bytes.readUInt16LE(offset + header.nameLength));
}

/** Место конечной записи: та же подпись бывает и в комментарии, но настоящий комментарий кончается вместе с файлом. */
function findEndRecord(bytes) {
  let end = bytes.length - END_RECORD.length;
  while (end >= 0) {
    end = bytes.lastIndexOf(END_RECORD.signature, end, 'latin1');
    if (end >= 0
      && end + END_RECORD.length + bytes.readUInt16LE(end + END_RECORD.commentLength) === bytes.length) return end;
    end -= 1;
  }
  throw new Error('нет конечной записи');
}

/** JSZip берёт последнюю подпись в файле, даже из комментария, поэтому комментарий ему не отдаём. */
function withoutComment(bytes, end) {
  const copy = Buffer.from(bytes.subarray(0, end + END_RECORD.length));
  copy.writeUInt16LE(0, end + END_RECORD.commentLength);
  return copy;
}

/** Поля конечной записи однодискового ZIP; расхождение — ошибка: состав такого архива утверждать нельзя. */
function endRecord(bytes, end) {
  const uint16 = field => bytes.readUInt16LE(end + END_RECORD[field]);
  const uint32 = field => bytes.readUInt32LE(end + END_RECORD[field]);
  const [disk, directoryDisk, diskEntries, entries] = ['disk', 'directoryDisk', 'diskEntries', 'entries'].map(uint16);
  const [size, directory] = ['size', 'directory'].map(uint32);
  const locator = end - ZIP64_LOCATOR.length;
  // ZIP64 не разбираем: нужен он от 65535 файлов или 4 ГБ, и наша сборка такого архива не выпускает.
  if ([disk, directoryDisk, diskEntries, entries].includes(ZIP64_UINT16) || [size, directory].includes(ZIP64_UINT32)
    || hasSignature(bytes, locator, ZIP64_LOCATOR)
    || hasSignature(bytes, locator - ZIP64_RECORD.length, ZIP64_RECORD)) throw new Error('архив ZIP64');
  if (disk !== 0 || directoryDisk !== 0) throw new Error('архив разбит на диски');
  if (diskEntries !== entries) throw new Error('число записей на диске не равно общему');
  if (directory + size !== end) throw new Error('каталог не примыкает к конечной записи');
  return { directory, entries };
}

/** Записи центрального каталога: по нему, а не по локальным заголовкам, файлы ищет Firefox. */
function centralEntries(bytes, end) {
  const entries = [];
  const { directory, entries: declared } = endRecord(bytes, end);
  let offset = directory;
  // Подписи не ищем по всему файлу: те же байты могут встретиться в сжатых данных.
  while (offset < end) {
    const name = headerName(bytes, offset, CENTRAL_HEADER);
    const local = headerName(bytes, bytes.readUInt32LE(offset + CENTRAL_HEADER.local), LOCAL_HEADER);
    const type = (bytes.readUInt32LE(offset + CENTRAL_HEADER.attributes) >>> MODE_SHIFT) & TYPE_MASK;
    entries.push({ name: name.toString('utf8'), matches: name.equals(local), type });
    offset += CENTRAL_HEADER.name + name.length + bytes.readUInt16LE(offset + CENTRAL_HEADER.extraLength)
      + bytes.readUInt16LE(offset + CENTRAL_HEADER.commentLength);
  }
  if (offset !== end) throw new Error('центральный каталог не доходит до своего конца');
  if (entries.length !== declared) throw new Error('записей не столько, сколько объявлено');
  return entries;
}

function checkEntries(entries, files, report) {
  const seen = new Set();
  for (const { name, matches, type } of entries) {
    if (!matches) report('bad-entry', name, BAD_NAME.mismatch);
    else if (seen.has(name)) report('bad-entry', name, BAD_NAME.duplicate);
    // Не unsafeOriginalName: запись «a/../x.js» JSZip молча заменяет записью «x.js», и сравнить уже нечего.
    else if (!files[name]) report('bad-entry', name, BAD_NAME.altered);
    seen.add(name);
    // Нулевой тип — mode не записан: так пакует web-ext.
    const allowed = [0, name.endsWith('/') ? TYPE_DIRECTORY : TYPE_FILE];
    if (!allowed.includes(type)) report('not-a-file', name);
  }
}

/** raw — архив как есть: в нём видны имена каталогов, комментарии и заголовки. Без files — архив не разобран. */
async function readArchive(path, report) {
  const bytes = await readFile(path);
  try {
    const end = findEndRecord(bytes);
    const { files } = await JSZip.loadAsync(withoutComment(bytes, end), { checkCRC32: true });
    checkEntries(centralEntries(bytes, end), files, report);
    const contents = await Promise.all(Object.values(files).filter(file => !file.dir)
      .map(async file => [file.name, await file.async('nodebuffer')]));
    return { files: new Map(contents), raw: bytes };
  } catch {
    report('bad-archive');
    return { raw: bytes };
  }
}

/** [поле манифеста, путь]: всё, что браузер попробует открыть. */
function resources(manifest) {
  const { background, icons, options_ui: options } = manifest;
  return [
    ...paths(background?.service_worker).map(path => ['background.service_worker', path]),
    ...paths(background?.scripts).map(path => ['background.scripts', path]),
    ...paths(icons).map(path => ['icons', path]),
    ...Object.entries(ACTION_PAGES).flatMap(([action, page]) => [page, ACTION_ICON].flatMap(field =>
      paths(manifest[action]?.[field]).map(path => [`${action}.${field}`, path]))),
    ...paths(options?.page).map(path => [OPTIONS_PAGE, path]),
    ...paths(manifest[DEVTOOLS_PAGE]).map(path => [DEVTOOLS_PAGE, path]),
    ...list(manifest.content_scripts).flatMap(script => CONTENT_FIELDS.flatMap(field =>
      paths(script?.[field]).map(path => [`content_scripts.${field}`, path]))),
    // MV3 — объекты с resources, MV2 — сразу строки.
    ...list(manifest.web_accessible_resources).flatMap(item => paths(isObject(item) ? item.resources : item))
      .map(path => [WEB_RESOURCES, path]),
  ];
}

/** Файлы, на которые указывает путь. Маску браузер понимает только в web_accessible_resources. */
function matchingFiles(files, path, field) {
  if (field !== WEB_RESOURCES || !path.includes('*')) return files.has(path) ? [path] : [];
  const mask = path.split('*').map(part => part.replace(/[\\^$.+?()[\]{}|]/g, '\\$&')).join('.*');
  return [...files.keys()].filter(name => new RegExp(`^${mask}$`).test(name));
}

/** Адрес из разметки для печати и проверок по тексту: без запроса, якоря и символов, которые выбрасывает парсер URL. */
const cleanAddress = value => value.replace(IGNORED_IN_ADDRESS, '').trim().replace(/[?#].*$/s, '');
/** Сначала маскируем, потом режем: в обрезанном ключе маска могла бы его не узнать. */
const printable = address => hideKeys(address).slice(0, MAX_RAW_ADDRESS);

/**
 * Адрес из разметки относительно страницы; url: null — пустой или не разбирается. Чужой ли адрес, решает исходная
 * запись: после разрешения «https://package.invalid/x.js» не отличить от пути внутри пакета.
 */
function resolveAddress(value, page) {
  const address = cleanAddress(value);
  const pageUrl = `${PACKAGE_ORIGIN}/${page}`;
  // Пустой адрес разрешился бы в саму страницу и сошёл бы за существующий файл. Разбираем исходную запись: пробел
  // перед «?» — часть пути, а в укороченном тексте он стал бы конечным и пропал.
  const url = address && URL.canParse(value, pageUrl) ? new URL(value, pageUrl) : null;
  const external = ABSOLUTE_ADDRESS.test(address.replace(LEADING_STRIPPED, '')) || (url !== null && url.origin !== PACKAGE_ORIGIN);
  return { address, url, external };
}

/** Адрес скрипта или стилей как в разметке; undefined — атрибута с адресом нет. */
function referenceAddress(element) {
  const scriptAddress = element.namespaceURI === SVG_NS ? SVG_SCRIPT_ADDRESS : SCRIPT_ADDRESS;
  const attribute = (element.localName === PAGE_SCRIPT ? scriptAddress : LINK_ADDRESS)
    .find(name => element.hasAttribute(name));
  return attribute && element.getAttribute(attribute);
}

/**
 * Исполнит ли браузер скрипт. С пустым или неразборчивым адресом (url: null) исполнять нечего. Правила зависят от
 * namespace элемента, а не от родителя: скрипт в <svg><foreignObject> — снова HTML. По замеру в Chromium, Firefox и
 * WebKit SVG-скрипт исполняется и с nomodule, и с language="json", а type и требование JavaScript MIME type к модулю
 * действуют на него так же, как на HTML-скрипт. Пара for и event не действует ни на SVG-скрипт, ни на модуль.
 * Незакрытый скрипт мёртв.
 */
function isExecutable(element, url, page) {
  if (element.localName !== PAGE_SCRIPT || url === null) return false;
  if (element.namespaceURI === MATHML_NS) return false;
  if (element.textContent.endsWith(END_MARK)) return false;
  const isSvg = element.namespaceURI === SVG_NS;
  const type = element.getAttribute(TYPE) ?? '';
  const isModule = MODULE_TYPE.test(type);
  if (!isSvg && !isModule && element.hasAttribute(FOR) && element.hasAttribute(EVENT)) return false;
  // Адрес из одного управляющего символа разрешается в саму страницу, какое бы расширение у неё ни было.
  const isPage = HTML_PATH.test(url.pathname) || url.pathname === urlPath(page);
  const hasScriptPath = isModule ? MODULE_PATH.test(url.pathname) : !NOT_SCRIPT_PATH.test(url.pathname);
  const isDisabled = !isModule && !isSvg && element.hasAttribute(NO_MODULE);
  const isScriptLanguage = isSvg || element.hasAttribute(TYPE)
    || SCRIPT_LANGUAGES.has((element.getAttribute(LANGUAGE) ?? '').toLowerCase());
  return EXECUTABLE_TYPE.test(type) && hasScriptPath && !isDisabled && isScriptLanguage && !isPage;
}

/**
 * Разбор разметки страницы; экспорт — для юнита на namespace. Фрагмент, а не документ: окно jsdom дорогое, и <noscript>
 * в нём разобран, будто скрипты выключены.
 */
export const parseMarkup = html => JSDOM.fragment(html);

/**
 * Индекс «<» тега </script …>, который оборвал данные HTML-скрипта, но до конца разметки не закрыт; -1 — такого нет.
 * Метка здесь не помогает: на конце файла тег пропадает вместе с ней, и скрипт сходит за закрытый, а браузеры его не
 * исполняют (замер out22–out24, out26). Остальные обрывы парсер с меткой читает верно сам. Где кончились данные
 * скрипта, говорит тот же парсер, что и в parseMarkup(). Свой разбор здесь ошибался в обе стороны: «<script>» или
 * кавычка в комментарии, title, textarea, style и в двойной экранировке — текст (замер out25–out28). В SVG внутри
 * скрипта обычная разметка, а не данные. Экспорт — для юнита.
 */
export function openTail(html) {
  const nodes = [parseFragment(html, { sourceCodeLocationInfo: true })];
  while (nodes.length) {
    const { tagName, namespaceURI, content, childNodes = [], sourceCodeLocation: place } = nodes.pop();
    if (tagName === PAGE_SCRIPT && namespaceURI === HTML_NS && !place.endTag) {
      const end = childNodes.at(-1)?.sourceCodeLocation.endOffset ?? place.startTag.endOffset;
      if (SCRIPT_END_TAG.test(html.slice(end, end + SCRIPT_END_TAG_LENGTH))) return end;
    }
    if (content) nodes.push(content);
    for (const child of childNodes) nodes.push(child);
  }
  return -1;
}

/**
 * Содержимое шаблонов, из которых браузер создаст теневые деревья: по одному на родителя. Без content — <template>
 * внутри <svg>: это обычный элемент, и его потомки уже видны в своём дереве.
 */
function shadowTrees(tree) {
  const firstByParent = new Map();
  for (const { parentNode, content } of tree.querySelectorAll(SHADOW_TEMPLATES)) {
    if (content && !firstByParent.has(parentNode)) firstByParent.set(parentNode, content);
  }
  return [...firstByParent.values()];
}

/** Основное дерево страницы и все теневые; isTooDeep — за MAX_SHADOW_DEPTH остались необойдённые. */
function pageTrees(fragment) {
  const trees = [fragment];
  let level = trees;
  for (let depth = 0; ; depth += 1) {
    const inner = level.flatMap(shadowTrees);
    if (!inner.length || depth === MAX_SHADOW_DEPTH) return { trees, isTooDeep: inner.length > 0 };
    trees.push(...inner);
    level = inner;
  }
}

/**
 * Адреса скриптов и стилей страницы и все её <base href>. Граница разбора — исходная разметка: что добавят скрипты
 * и @import, не видно, но у страниц сборки всё подключено тегами. Содержимое обычного <template> и текст скриптов
 * парсер ссылками не считает. <base> ищем только в основном дереве: в теневом он не действует. <base href> на страницах сборки запрещён, а не поддерживается: битый адрес браузеры
 * применяют по-разному, поэтому ссылки разрешаются только от самой страницы.
 */
function parsePage(html, page) {
  const tail = openTail(html);
  const fragment = parseMarkup((tail === -1 ? html : html.slice(0, tail)) + END_MARK);
  const { trees, isTooDeep } = pageTrees(fragment);
  const bases = [...fragment.querySelectorAll(PAGE_BASES)].map(base => cleanAddress(base.getAttribute('href')));
  const references = trees.flatMap(tree => [...tree.querySelectorAll(PAGE_REFERENCES)]).flatMap(element => {
    const address = referenceAddress(element);
    if (address === undefined) return [];
    const resolved = resolveAddress(address, page);
    return [{ ...resolved, executable: isExecutable(element, resolved.url, page) }];
  });
  return { bases, references, isTooDeep };
}

/** Имя файла в записи URL: «#» и «?» encodeURI оставляет, а в адресе с них начались бы якорь и запрос. */
const urlPath = name => `/${encodeURI(name).replace(/[#?]/g, encodeURIComponent)}`;

function checkPage(files, page, report) {
  // null — файл есть, но не прочитан, и об этом уже доложено.
  if (!files.get(page)) return;
  // Имена файлов сравниваем в записи URL: обратное раскодирование падает на одиночном «%».
  const known = new Map([...files.keys()].map(name => [urlPath(name), name]));
  const { bases, references, isTooDeep } = parsePage(files.get(page).toString('utf8'), page);
  for (const address of bases) report('bad-base', page, printable(address));
  if (isTooDeep) report('shadow-depth', page, MAX_SHADOW_DEPTH);
  // Без внешнего скрипта страница мертва: встроенные CSP расширения не исполняет.
  if (!references.some(({ executable }) => executable)) report('no-script', page, page);
  for (const { address, url, external } of references) {
    const raw = printable(address);
    if (external) report('external-ref', page, url ? url.host || url.protocol : raw);
    else if (!url) report('missing-ref', raw, page);
    else if (!known.has(url.pathname)) report('missing-ref', url.pathname.slice(1), page);
    else if (isEmptyFile(files, known.get(url.pathname))) report('empty-resource', known.get(url.pathname), page);
  }
}

/** Сверяем и значения: пустой content_scripts или background: null ни на один файл не ссылаются. */
function compareKeys(actual, expected, report, prefix = '') {
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const path = prefix + key;
    const read = manifest => path === CONTENT_SCRIPTS ? contentScripts(manifest[key]) : manifest[key];
    const [own, source] = [read(actual), read(expected)];
    if (!Object.hasOwn(expected, key)) report('foreign-key', MANIFEST, path);
    else if (!Object.hasOwn(actual, key)) report('absent-key', MANIFEST, path);
    else if (isObject(own) && isObject(source)) compareKeys(own, source, report, `${path}.`);
    else if (!isDeepStrictEqual(own, source)) report('changed-key', MANIFEST, path);
  }
}

function isVersion(value) {
  if (typeof value !== 'string' || !VERSION_FORMAT.test(value)) return false;
  const parts = value.split('.').map(Number);
  return parts.every(part => part <= MAX_VERSION_PART) && parts.some(part => part > 0);
}

/** Запись без единого файла ничего на страницу не внедряет. */
const hasScripts = entry => isObject(entry) && CONTENT_FIELDS.some(field =>
  Array.isArray(entry[field]) && entry[field].length > 0 && entry[field].every(isFilled));

/** Не зависит от src/: одинаковая ошибка в исходниках и сборке сверкой ключей не видна. */
function checkInvariants(manifest, background, report) {
  if (manifest.manifest_version !== MANIFEST_VERSION) report('manifest-version', MANIFEST);
  const scripts = manifest[CONTENT_SCRIPTS];
  if (!Array.isArray(scripts) || !scripts.length || !scripts.every(hasScripts)) report('no-content-scripts', MANIFEST);
  const { action, options_ui: options } = manifest;
  if (!isFilled(action?.default_popup)) report('no-page', MANIFEST, POPUP_PAGE);
  if (!isFilled(options?.page)) report('no-page', MANIFEST, OPTIONS_PAGE);
  // Из корня эти поля не читает ни один браузер: туда их могло вынести слияние манифестов.
  for (const key of new Set(Object.values(ACTION_PAGES))) {
    if (Object.hasOwn(manifest, key)) report('misplaced-key', MANIFEST, key);
  }
  const own = manifest.background?.[background];
  const isSet = background === WORKER ? isFilled(own) : Array.isArray(own) && own.length > 0 && own.every(isFilled);
  if (!isSet) report('no-background', MANIFEST, `background.${background}`);
  const foreign = background === WORKER ? SCRIPTS : WORKER;
  if (manifest.background?.[foreign] !== undefined) {
    report('foreign-background', MANIFEST, `background.${foreign}`);
  }
}

function readObject(files, name, report) {
  if (!files.has(name)) return report('missing', name);
  if (!files.get(name)) return undefined; // не прочитан, об этом уже доложено
  try {
    const value = JSON.parse(files.get(name).toString('utf8'));
    if (isObject(value)) return value;
  } catch { /* текст ошибки не берём: он цитирует файл, а в конфиге может быть ключ */ }
  return report('bad-json', name);
}

/**
 * Ключ перевода → что о нём печатать. Ключ из значения параметра — часть этого значения, а его печатать нельзя:
 * вместо ключа показываем всю строку манифеста со скрытыми значениями. Скрываем в каждой строке
 * отдельно: в манифесте целиком «?…=» одного адреса спрятал бы и ссылки после него.
 */
function messageReferences(value, found = new Map()) {
  if (typeof value === 'string') {
    const shown = hideParameters(value);
    for (const [reference, key] of value.matchAll(MESSAGE_REFERENCE)) {
      const isOpen = shown.includes(reference);
      if (isOpen || !found.has(key)) found.set(key, isOpen ? key : shown);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const part of Object.entries(value).flat()) messageReferences(part, found);
  }
  return found;
}

/** Возвращает ссылки манифеста на переводы, как messageReferences. */
function checkManifest(files, { expected, version, background }, report) {
  const manifest = readObject(files, MANIFEST, report);
  if (!manifest) return new Map();
  const { version: actual, ...rest } = manifest;
  if (actual !== version) report('version', MANIFEST);
  if (actual !== undefined && !isVersion(actual)) report('bad-version', MANIFEST);
  compareKeys(rest, expected, report);
  checkInvariants(manifest, background, report);
  const pages = new Set();
  for (const [field, value] of resources(manifest)) {
    const path = packagePath(value);
    const names = matchingFiles(files, path, field);
    // Файл с буквальной «*» в имени ничего не меняет: такой путь всё равно не внедряется.
    // Печатаем исходное значение, а не path: звёздочка бывает и в запросе или якоре. Значения параметров скрыты.
    if (field.startsWith(`${CONTENT_SCRIPTS}.`) && String(value).includes('*')) {
      report('content-mask', path, `${field}=${hideParameters(String(value))}`);
    } else if (!names.length) report('no-resource', path, field);
    // Под маску вправе попасть и пустой файл: находка — когда непустых под ней нет.
    else if (names.every(name => isEmptyFile(files, name))) report('empty-resource', path, field);
    else if (PAGE_FIELDS.has(field)) pages.add(path);
  }
  for (const page of pages) checkPage(files, page, report);
  return messageReferences(manifest);
}

function checkLocales(files, references, report) {
  const locales = LOCALES.map(name => [name, readObject(files, name, report)]);
  if (!locales.every(([, messages]) => messages)) return;
  // Ключ, которого нет сразу в обеих локалях, сверка локалей между собой не заметит.
  for (const [key, shown] of references) {
    if (locales.every(([, messages]) => !Object.hasOwn(messages, key))) report('no-message', MANIFEST, shown);
  }
  for (const key of new Set(locales.flatMap(([, messages]) => Object.keys(messages)))) {
    for (const [name, messages] of locales) {
      if (!isFilled(messages[key]?.message)) report('untranslated', name, key);
    }
  }
}

function checkConfig(files, report) {
  const key = readObject(files, BAKED_PATH, report)?.api_key ?? '';
  // Не строка — тоже находка: внутри массива или объекта мог остаться настоящий ключ.
  if (key !== '') report('api-key', BAKED_PATH, (typeof key === 'string' ? key : JSON.stringify(key)).length);
}

/**
 * Ключ в любом файле, а не только в api_key: сырые байты раздаются, даже если JSON.parse их отбросил.
 * Находка обо всём архиве — только когда внутри ключ не нашёлся: имена и несжатые файлы лежат в нём открыто,
 * и каждая находка о файле повторялась бы ещё раз.
 */
function checkKeyBytes({ files = new Map(), directories = [], raw }, report) {
  let isFound = false;
  const check = (text, name) => {
    const key = WHOLE_KEY.exec(text)?.[0];
    if (!key) return;
    isFound = true;
    report('key-bytes', name, key.length);
  };
  for (const [name, bytes] of byName([...files, ...directories.map(directory => [directory, null])])) {
    // null — каталог или не прочитан, об этом уже доложено, но имя проверить можно.
    for (const text of [name, bytes?.toString('latin1') ?? '']) check(text, name);
  }
  if (raw && !isFound) check(raw.toString('latin1'));
}

/** COPIED_FILES и иконки общего манифеста: сборка берёт их оттуда же. О пустом или нестроковом пути доложит checkManifest. */
function copiedFiles({ icons }) {
  const names = new Set(paths(icons).filter(isFilled).map(packagePath).filter(isFilled));
  return [...COPIED_FILES, ...[...names].map(name => [name, name])];
}

/** Копируемые файлы src/ под именами сборки; null — исходного файла нет. */
async function readSources(sourceDir, copied) {
  return new Map(await Promise.all(copied.map(async ([name, path]) => {
    try {
      return [name, await readFile(join(sourceDir, path))];
    } catch (error) {
      if (!ABSENT.has(error.code)) throw error;
      return [name, null];
    }
  })));
}

/** Одинаковую порчу всех сборок сверка их между собой не видит. isReported: о файле пакета уже есть находка. */
function compareSources(files, copied, sources, isReported, report) {
  for (const [name, path] of copied) {
    if (!sources.get(name)) report('no-source', name, path);
    else if (!files.has(name)) {
      if (!isReported(name)) report('missing', name);
    // null — не прочитан, об этом уже доложено.
    } else if (files.get(name) && !files.get(name).equals(sources.get(name))) report('changed-file', name, path);
  }
}

function compareContents(folder, archive, add) {
  for (const [name, bytes] of byName(folder)) {
    if (!archive.has(name)) add('not-in-xpi', `${FIREFOX}/${name}`);
    else if (bytes && !archive.get(name).equals(bytes)) add('different', `${XPI}/${name}`);
  }
  for (const [name] of byName(archive)) {
    if (!folder.has(name)) add('only-in-xpi', `${XPI}/${name}`);
  }
}

/** Список проблем { code, where, subject }; пустой — пакеты целы. Значение ключа сюда не попадает. */
export async function checkPackage({ distDir, sourceDir, version }) {
  const problems = [];
  // Ключ мог оказаться и в имени файла, и в адресе: маскируем в одном месте для всех находок.
  const add = (code, where, subject) => {
    problems.push({ code, where: hideKeys(where), subject: hideKeys(subject) });
  };
  const source = async name => JSON.parse(await readFile(join(sourceDir, name), 'utf8'));
  const common = await source(COMMON_MANIFEST);
  const copied = copiedFiles(common);
  const sources = await readSources(sourceDir, copied);
  if (!isVersion(version)) add('bad-version', 'package.json');
  const loaded = {};
  for (const { name, source: overlay, load, background } of PACKAGES) {
    // Тем же слиянием манифест собирает tools/build.mjs: своего списка ключей здесь нет.
    const expected = { ...common, ...await source(overlay) };
    // Без path проблема относится к пакету целиком.
    const report = (code, path, subject) => add(code, path === undefined ? name : `${name}/${path}`, subject);
    let contents;
    try {
      contents = await load(join(distDir, name), report);
    } catch (error) {
      // Сюда доходит только корень пакета: о сбое вложенного файла readFolder докладывает сам.
      if (!ABSENT.has(error.code)) throw error;
      report('missing');
    }
    if (!contents) continue;
    const { files } = contents;
    if (!files) {
      // Неразобранный архив тоже могут раздать: его байты проверяем всё равно.
      checkKeyBytes(contents, report);
      continue;
    }
    loaded[name] = files;
    const references = checkManifest(files, { expected, version, background }, report);
    checkLocales(files, references, report);
    checkConfig(files, report);
    checkKeyBytes(contents, report);
    const isReported = path => problems.some(({ where }) => where === `${name}/${path}`);
    compareSources(files, copied, sources, isReported, report);
  }
  if (loaded[FIREFOX] && loaded[XPI]) compareContents(loaded[FIREFOX], loaded[XPI], add);
  return problems;
}

/** Сбой самой проверки — тоже код 1. Текст ошибки не печатаем: в нём абсолютные пути и куски файлов. */
async function guarded(print, action) {
  try {
    return await action();
  } catch (error) {
    print(`проверка прервана: не удалось прочитать src/, dist/ или package.json (${error.code ?? error.name})`);
    return 1;
  }
}

/** Печатает итог и возвращает код выхода. */
export const run = (options, print) => guarded(print, async () => {
  const problems = await checkPackage(options);
  for (const { code, where, subject } of problems) {
    print(`${where}: ${MESSAGES[code]}${subject === undefined ? '' : ` — ${subject}`}`);
  }
  print(`пакеты: ${PACKAGES.map(({ name }) => name).join(', ')} — ${
    problems.length ? `проблем: ${problems.length}` : 'проблем нет'}`);
  return problems.length ? 1 : 0;
});

// realpath: в import.meta.url ссылки уже раскрыты, и запуск через ссылку молча вышел бы с кодом 0.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const print = line => console.log(line);
  process.exitCode = await guarded(print, async () => {
    const { version } = JSON.parse(await readFile(PACKAGE_JSON, 'utf8'));
    return run({ distDir: DIST_DIR, sourceDir: SOURCE_DIR, version }, print);
  });
}
