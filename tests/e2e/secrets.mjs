// Что не должно попасть в вывод и артефакты прогона, и проверка, что не попало. Без Playwright и без
// побочных эффектов: модуль нужен и воркеру, и главному процессу, и обёртке tools/e2e.mjs.
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { join, relative } from 'node:path';
import nodeUrl from 'node:url';

const MASK = '***';
/**
 * Синтетический маркер: он есть в каждом токене, который видит браузер (syntheticToken). Нашёлся в
 * логе или отчёте — туда попал токен. Собран из частей, чтобы его не давала цитата исходника в отчёте.
 */
export const CANARY = ['e2e', 'canary', '5f1c9a'].join('');
const RUN = randomUUID();

/**
 * Значение, которым стенд целиком заменяет токен сервиса. Настоящий токен дальше перехватчика не
 * идёт, поэтому утечь ему неоткуда. Номер задачи привязывает значение к ней, а случайная часть не
 * даёт странице получить такое же иначе, чем из ответа на эту задачу. Маркер стоит не раньше
 * девятого знака: первые восемь расширение и фикстуры пишут в лог и атрибут законно.
 */
export const syntheticToken = taskId => `stand.${String(taskId).padStart(3, '0')}.${CANARY}.${RUN}`;

const API_KEY = /ac_[0-9a-f]{32}/gi;
const QUERY = /(\bhttps?:\/\/[^\s?#'"`]*)[?#][^\s'"`)]*/gi;
const LONG_VALUE = /[\w.~+=-]{40,}/g; // токены и JWT; имена файлов стенда короче
// Архив или картинку поиском подстроки не проверить, а трассы, видео и снимки выключены.
const OPAQUE_FILE = /\.(zip|webm|png|jpe?g|gz)$/i;

export const LEAK = {
  NAME: 'секрет в имени', CONTENT: 'секрет в содержимом', OPAQUE: 'архив или картинка',
  SPECIAL: 'не обычный файл', UNREADABLE: 'не прочитан',
};

const LOOPBACK_NAMES = new Set(['localhost', '0.0.0.0', '[::1]', '::1']);
const LOOPBACK_NETWORK = '127.';
const HAS_ASCII_LETTER = /[a-z]/i;
const HAS_ALNUM = /[\p{L}\p{N}]/u;

// Не расширяем исключение для порта после BOM на localhost. и остальные адреса 0/8.
const omitBomPort = hostname => LOOPBACK_NAMES.has(hostname)
  || (isIPv4(hostname) && hostname.startsWith(LOOPBACK_NETWORK));

/**
 * hostname из new URL(). На loopback слушают фикстуры и BiDi самого стенда, поэтому голый адрес ничего
 * не выдаёт. Частная сеть сюда не входит: 10.1.2.3 — адрес инсталляции, то есть секрет.
 */
function isLoopbackHost(hostname) {
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  return omitBomPort(name);
}

// URL выбрасывает эти символы по всей строке, иначе AUTHORITY может прочитать только часть порта.
const URL_IGNORED_CONTROLS = /[\t\n\r]/g;
// Начинаем перед серией слэшей, чтобы не перебирать каждый её суффикс на длинном пути.
const TRAILING_SLASHES = /([^/])\/+$/;
// Хост и порт, как они написаны: URL приводит имя к нижнему регистру и выбрасывает :80 и :443.
// \s включает BOM и обрывает имя на первой букве. Таб и переводы строк уже сняты.
const AUTHORITY = /^\s*[a-z][a-z\d+.-]*:[\\/]*(?:[^\\/?#]*@)?(\[[^\]]*\]|[^\\/?#: ]*)(?::(\d+))?/i;
const PUNYCODE_LABEL = /(?:^|\.)xn--/;
const BOM = '\uFEFF';
// Адрес как написан, до первого /, ? или #: вместе с символами, которые new URL() выбрасывает. Перед
// хостом может стоять и слэш «ignore slashes», и невидимый символ, и BOM — всё это адресом не является.
const WRITTEN_ADDRESS = /^\s*[a-z][a-z\d+.-]*:[\\/\t\n\r\uFEFF]*(?:[^\\/?#]*@([\t\n\r]*))?[\uFEFF\t\n\r]*([^\s\\/?#:][^\\/?#]*)/i;
const HAS_CONTROL = /[\t\n\r\uFEFF]/;
// Порт в написании: «:» и после неё только цифры и невидимые символы. Хвостовые невидимые символы
// вывод снимает так же, как снимает пробелы.
const WRITTEN_PORT = /:[\t\n\r\d]*$/;
const TRAILING_CONTROL = /[\t\n\r]+$/;
// Перед конечной точкой хвост — и BOM: в выводе резолвера его нет, а `new URL()` его выбрасывает.
const TRAILING_INVISIBLE = /[\t\n\r\uFEFF]+$/;
// Потребители вывода читают его построчно, а readline отдаёт куски: секрет с переводом строки внутри
// не найдён ни в одной строке. Такое значение стенд отвергает до первой записи, а не маскирует.
// readline режет строку и по U+2028/U+2029, поэтому они здесь наравне с \n и \r.
const LINE_BREAK = /[\n\r\u2028\u2029]/;
const SECRET_FIELDS = ['ANTICAPTCHA_URL', 'ANTICAPTCHA_KEY'];

/** Имена полей, у которых перевод строки стоит внутри значения. Значения не попадают в вывод. */
export function lineBreakFields(env = process.env) {
  const names = SECRET_FIELDS.filter(name => LINE_BREAK.test(env[name]?.trim() ?? ''));
  return names.length ? names : null;
}

/** Адрес сервиса без схемы и пути: во всех написаниях, с портом и без него. */
function addressForms(url, { host, hostname }) {
  const [, raw = '', digits] = AUTHORITY.exec(url.replace(URL_IGNORED_CONTROLS, '')) ?? [];
  // Сохраняем кириллицу и короткий IPv4, но не восстанавливаем из BOM служебный loopback с портом.
  const withBom = raw.includes(BOM);
  const omit = withBom && omitBomPort(hostname);
  const clean = raw.replaceAll(BOM, '');
  // Короткое написание может совпасть с началом канонического адреса. Так бывает только у IPv4 из цифр:
  // имя с буквами URL не удлиняет, регистр здесь не важен.
  const prefix = clean.length < hostname.length && hostname.startsWith(clean);
  const written = withBom && prefix ? '' : clean;
  const port = omit ? '' : digits;
  // Браузер может показать имя из конфига в Unicode.
  const unicode = PUNYCODE_LABEL.test(hostname) ? nodeUrl.domainToUnicode(hostname) : '';
  const names = [hostname, unicode !== hostname && unicode].filter(Boolean).flatMap(nameForms);
  // В %2E буква и цифра относятся к кодировке точки. С портом скрываем и такое написание.
  const writtenNames = written ? nameForms(written) : [];
  const portNames = [...names, ...writtenNames];
  const ports = port ? [...new Set([port, String(Number(port))])] : [];
  const forms = ports.flatMap(value => portNames.map(name => `${name}:${value}`));
  if (host !== hostname) forms.push(host);
  const [, leading, spelled] = WRITTEN_ADDRESS.exec(url) ?? [];
  forms.push(...spelledForms(spelled, leading));
  if (isLoopbackHost(hostname)) return forms;
  if (HAS_ALNUM.test(hostname)) {
    // URL разворачивает 1 в 0.0.0.1. Без порта единица совпала бы с номером задачи.
    names.push(...writtenNames.filter(name => name === hostname || HAS_ASCII_LETTER.test(name)));
  }
  return [...forms, ...names];
}

function nameForms(name) {
  if (name.startsWith('[') && name.endsWith(']')) return [name, name.slice(1, -1)];
  return name.length > 1 && name.endsWith('.') ? [name, name.slice(0, -1)] : [name];
}

/** В выводе резолвера могут исчезнуть порт, конечная точка, скобки и хвостовые табы. */
function spelledForms(spelled, leading) {
  if (!spelled) return [];
  const tail = spelled.replace(TRAILING_CONTROL, '');
  const suffix = WRITTEN_PORT.exec(tail)?.[0] ?? '';
  const name = tail.slice(0, tail.length - suffix.length).replace(TRAILING_CONTROL, '');
  const out = new Set([spelled, tail, name]);

  // Таб после userinfo может оказаться разделителем между хостом и портом.
  if (leading && suffix) out.add(name + leading + suffix);
  if (name.endsWith('.')) {
    const short = name.slice(0, -1);
    // После снятия точки таб перед ней тоже становится хвостовым.
    const bare = short.replace(TRAILING_INVISIBLE, '');
    if (bare.replace(URL_IGNORED_CONTROLS, '')) {
      out.add(short);
      out.add(short + suffix);
      out.add(bare);
      out.add(bare + suffix);
    }
  }
  if (name.startsWith('[') && name.endsWith(']')) {
    const inside = name.slice(1, -1);
    for (const value of [inside, inside.replace(TRAILING_CONTROL, '')]) {
      out.add(value);
      out.add(`[${value}]`);
      out.add(`[${value}]${suffix}`);
      // Резолвер печатает IPv6 и без скобок, вместе с написанным портом.
      out.add(value + suffix);
    }
  }

  // new URL() сжимает IPv6: «[2001:0:0:0:0:0:0:1]» и «[2001::1]» — одно имя, а в выводе два написания.
  const compressed = name.startsWith('[') && name.endsWith(']') && !HAS_CONTROL.test(name)
    ? new URL(`http://${name}`).hostname.slice(1, -1)
    : '';
  const rewritten = compressed !== '' && compressed !== name.slice(1, -1);
  // Без невидимого символа голый loopback совпал бы со служебными строками стенда.
  const forms = [...out].filter(form => HAS_CONTROL.test(form) || (rewritten && form.includes(':')));
  // URL убирает ведущие нули порта, а на loopback с BOM написанный порт выше пропущен.
  const port = suffix.slice(1).replace(URL_IGNORED_CONTROLS, '');
  if (port && String(Number(port)) !== port) {
    forms.push(`${name.replace(URL_IGNORED_CONTROLS, '')}:${port}`);
  }
  return forms;
}

const escapeRegExp = text => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
const secretPattern = secret => new RegExp(escapeRegExp(secret), 'g');
const urlPattern = url => new RegExp(escapeRegExp(url) + '(?!\\d)', 'gi');
const textForms = values => new Set([...values, ...values.map(encodeURIComponent)]);
// Без границы 127.0.0.1:4123 нашёлся бы в 127.0.0.1:41234. Точка и «:» справа — конец фразы и порт.
// После escape-последовательности последний символ не является частью имени.
const AFTER_ESCAPE = '%[\\da-fA-F]{2}|\\\\[bfnrtv]|\\\\u[\\da-fA-F]{4}|\\u001B\\[[\\d;?]*[A-Za-z]';
// Слева от имени допустима точка поддомена или cookie-домена, слева от IPv4 — нет.
const LEFT_NAME = `(?<=^|[^\\p{L}\\p{N}_-]|${AFTER_ESCAPE})`;
const LEFT_ADDRESS = `(?<=^|[^\\p{L}\\p{N}_.-]|${AFTER_ESCAPE})`;
const addressPattern = (address, left) => new RegExp(`${left}${escapeRegExp(address)}(?![\\p{L}\\p{N}_-])`, 'giu');

// Список секретов → его шаблоны. Что в списке адрес, знает только secretsFrom: ключ бывает похож на имя
// хоста, а искать его надо подстрокой. Готовые шаблоны ещё и не собираются заново на каждую строку.
const compiled = new WeakMap();
const patternsOf = secrets => compiled.get(secrets) ?? secrets.map(secretPattern);

/** Ключ и адрес сервиса во всех видах, в каких их может напечатать браузер. */
export function secretsFrom({ ANTICAPTCHA_URL: url, ANTICAPTCHA_KEY: key }) {
  const parsed = url ? new URL(url.trim()) : null;
  const urls = parsed ? [url, url.trim(), parsed.href] : [];
  // Без хоста AUTHORITY захватит начало пути, а снятие слэшей превратит file:/// в file:.
  if (parsed?.hostname) urls.push(...urls.map(value => value.replace(TRAILING_SLASHES, '$1')));
  const keys = textForms([key, key?.trim()].filter(Boolean));
  const urlForms = textForms(urls);
  const bounded = new Map();
  for (const address of parsed?.hostname ? addressForms(url.trim(), parsed) : []) {
    // Выбираем границу до кодирования: буква A в %3A не превращает IPv4 с портом в имя.
    const left = isIPv4(address.replace(URL_IGNORED_CONTROLS, '').replace(/:\d+$/, '')) ? LEFT_ADDRESS : LEFT_NAME;
    // Точка сама по себе встречается в обычном тексте, но формы .:8443 и .%09 остаются секретами.
    for (const form of [address, encodeURIComponent(address)]) {
      if (HAS_ALNUM.test(form)) bounded.set(form, left);
    }
  }
  // Длинные первыми: замена имени хоста внутри адреса оставила бы от него хвост.
  const forms = [...new Set([...keys, ...urlForms, ...bounded.keys()])].sort((a, b) => b.length - a.length);
  // Имя целиком на кириллице остаётся в шаблонах, а в списке его представляют punycode и URL-кодировка.
  const secrets = forms.filter(form => keys.has(form) || urlForms.has(form) || /[a-z\d]/i.test(form));
  compiled.set(secrets, forms.flatMap(secret => {
    const patterns = [];
    if (keys.has(secret)) patterns.push(secretPattern(secret));
    if (urlForms.has(secret)) patterns.push(urlPattern(secret));
    if (bounded.has(secret)) patterns.push(addressPattern(secret, bounded.get(secret)));
    return patterns;
  }));
  return secrets;
}

// search, а не test: у шаблона с флагом g test продолжил бы с места прошлой находки.
export const leaks = (text, secrets) => text.includes(CANARY)
  || patternsOf(secrets).some(pattern => text.search(pattern) !== -1);

// Где кончается токен, по строке не узнать: рядом с маркером скрываем её всю.
const hideMarked = text => text.split('\n').map(line => (line.includes(CANARY) ? MASK : line)).join('\n');

/** Последний рубеж для любого вывода: строки с маркером, свои секреты, ключи, query и всё похожее на токен. */
export const scrub = (text, secrets) => patternsOf(secrets).reduce((line, pattern) => line.replace(pattern, MASK), hideMarked(text))
  .replace(API_KEY, MASK).replace(QUERY, `$1?${MASK}`).replace(LONG_VALUE, MASK);

/** Чистит ошибки теста на месте: и отчёты, и error-context.md Playwright делает из этого же массива. */
export function scrubErrors(errors, secrets) {
  for (const error of errors) {
    for (const key of ['message', 'stack', 'value']) if (error[key]) error[key] = scrub(error[key], secrets);
    delete error.errorContext; // снимок доступности страницы: значения полей как есть
    if (error.cause) scrubErrors([error.cause], secrets);
  }
}

/**
 * Виды нарушений под dir, по одному на находку. Имён и путей в ответе нет: имя файла само могло
 * оказаться секретом, а каталог прогона к моменту чтения сообщения уже удалён.
 */
export function findLeaks(dir, secrets) {
  const found = [];
  const visit = path => {
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return;
      if (leaks(relative(dir, path), secrets)) found.push(LEAK.NAME);
      if (stat.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
      else if (!stat.isFile()) found.push(LEAK.SPECIAL);
      else if (OPAQUE_FILE.test(path)) found.push(LEAK.OPAQUE);
      else if (leaks(readFileSync(path, 'utf8'), secrets)) found.push(LEAK.CONTENT);
    } catch {
      found.push(LEAK.UNREADABLE); // в тексте ошибки fs стоит путь
    }
  };
  visit(dir);
  return found;
}
