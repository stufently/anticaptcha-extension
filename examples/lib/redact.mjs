// Единственный путь наружу для ошибок и вывода дочерних процессов, двойник redact.py.
// Чужой текст не печатается: из него берутся только коды из белого списка. Маска нужна нашим
// сообщениям и режиму AC_EXAMPLE_DEBUG=1. Это защита от случайной утечки, а не от намеренной.
import { createInterface } from 'node:readline';
import { DEBUG, expectedToken, service } from './run-env.mjs';

const MASK = '***';
const MAX_CODES = 5;
const MIN_ENCODED_LENGTH = 4; // base64 от пары символов совпал бы с обычным текстом
const CODES = [
  /\b[A-Z][A-Za-z]{2,40}(?:Error|Exception)\b/g,
  /\bERR_[A-Z_]{3,60}\b/g,
  /\b(?:EACCES|EADDRINUSE|ECONNREFUSED|ECONNRESET|EEXIST|ENOENT|ENOSPC|EPERM|EPIPE|EROFS|ETIMEDOUT)\b/g,
  // Место в коде. Вид «имя:число» не годится: так выглядит и адрес с портом.
  /\b[\w-]+\.py", line \d+/g,
  /\b[\w-]+\.m?js:\d+:\d+/g,
];

/** Ошибка с нашим собственным текстом: его можно показать. Текст остальных ошибок чужой. */
export class ExampleError extends Error {}

export function collectSecrets({ url = '', key = '', token = '' }) {
  const values = [key, key.trim(), url, url.trim(), token];
  if (URL.canParse(url.trim())) {
    const { hostname, host, username, password } = new URL(url.trim());
    // IPv6 в URL стоит в скобках, а в чужих сообщениях бывает и без них.
    values.push(hostname, hostname.replace(/^\[|\]$/g, ''), host, username, password);
  }
  const encoded = values.filter(value => value.length >= MIN_ENCODED_LENGTH)
    .flatMap(value => [JSON.stringify(value).slice(1, -1), encodeURIComponent(value),
      Buffer.from(value).toString('base64')]);
  // Длинные раньше коротких: иначе замена имени хоста разорвёт полный адрес.
  return [...new Set([...values, ...encoded])].filter(value => value.trim()).sort((a, b) => b.length - a.length);
}

const secrets = collectSecrets({ ...service, token: expectedToken ?? '' });

export const redact = text => secrets.reduce((result, secret) => result.replaceAll(secret, MASK), String(text));

/** Коды и места ошибок из чужого текста. Пустая строка — ничего знакомого нет. */
export const diagnose = text =>
  [...new Set(CODES.flatMap(pattern => String(text).match(pattern) ?? []))].slice(0, MAX_CODES).join(' ');

export function describe(error) {
  if (error instanceof ExampleError || DEBUG) return redact(error.message);
  const codes = diagnose(`${error?.name} ${error?.code} ${error?.message}`) || 'Ошибка без кода';
  return `${codes} (текст скрыт: AC_EXAMPLE_DEBUG=1 покажет его)`;
}

/** Только для собственных сообщений. */
export const warn = message => console.error(redact(message));

/** stderr дочернего процесса: коды ошибок, а целиком — только в AC_EXAMPLE_DEBUG=1. */
export function forwardDiagnostics(stream) {
  createInterface({ input: stream }).on('line', line => {
    const text = DEBUG ? line : diagnose(line);
    if (text) warn(text);
  });
}
