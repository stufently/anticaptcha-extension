// Что не должно попасть в вывод и артефакты прогона, и проверка, что не попало. Без Playwright и без
// побочных эффектов: модуль нужен и воркеру, и главному процессу, и обёртке tools/e2e.mjs.
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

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

/** Ключ и адрес сервиса во всех видах, в каких их может напечатать браузер. */
export function secretsFrom({ ANTICAPTCHA_URL: url, ANTICAPTCHA_KEY: key }) {
  const found = [key];
  if (url) {
    const { href, host, hostname } = new URL(url);
    found.push(url, url.replace(/\/+$/, ''), href, host, hostname);
  }
  const values = found.filter(Boolean);
  // Длинные первыми: замена имени хоста внутри адреса оставила бы от него хвост.
  return [...new Set([...values, ...values.map(encodeURIComponent)])].sort((a, b) => b.length - a.length);
}

export const leaks = (text, secrets) => [...secrets, CANARY].some(secret => text.includes(secret));

// Где кончается токен, по строке не узнать: рядом с маркером скрываем её всю.
const hideMarked = text => text.split('\n').map(line => (line.includes(CANARY) ? MASK : line)).join('\n');

/** Последний рубеж для любого вывода: строки с маркером, свои секреты, ключи, query и всё похожее на токен. */
export const scrub = (text, secrets) => secrets.reduce((line, secret) => line.replaceAll(secret, MASK), hideMarked(text))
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
