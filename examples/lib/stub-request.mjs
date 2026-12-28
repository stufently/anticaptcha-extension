// Проверка тела POST /api/v1/task для заглушки (поля — docs/API.md). Возвращает только имена
// негодных полей: в самих значениях бывают адрес страницы, пароль прокси и картинка.
import { readFileSync } from 'node:fs';
import { FIXTURE, FIXTURE_HOST } from './fixture.mjs';

export const MAX_BODY_BYTES = 64 * 1024; // задаче виджета хватает сотен байт
const FIXTURE_FILE = new URL(`../../fixtures/${FIXTURE}`, import.meta.url);
const SITE_KEY = /data-sitekey="([\w-]{1,100})"/.exec(readFileSync(FIXTURE_FILE, 'utf8'))?.[1];
if (!SITE_KEY) throw new Error('В фикстуре нет data-sitekey');
const RENDER_MODES = [undefined, 'page', 'widget'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Порт не сверяем: его выбирает сервер фикстур примера, а в URL он есть только у Firefox.
function isFixtureUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const { protocol, hostname, pathname, search, hash, username, password } = new URL(value);
  return protocol === 'http:' && hostname === FIXTURE_HOST && pathname === `/${FIXTURE}`
    && !search && !hash && !username && !password;
}

function isProxy(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const { hostname, port } = new URL(value);
  return Boolean(hostname && port);
}

/** Имена негодных полей; пустой список — заявка верная. */
export function problemsOf(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return ['json'];
  }
  if (!isObject(body)) return ['json'];
  const problems = [];
  if (body.type !== 'turnstile') problems.push('type');
  if (!isObject(body.input_data)) return [...problems, 'input_data'];
  const { site_key: siteKey, page_url: pageUrl, render_mode: renderMode, proxy } = body.input_data;
  if (siteKey !== SITE_KEY) problems.push('site_key');
  if (!isFixtureUrl(pageUrl)) problems.push('page_url');
  if (!RENDER_MODES.includes(renderMode)) problems.push('render_mode');
  if (proxy !== undefined && !isProxy(proxy)) problems.push('proxy');
  return problems;
}

/** Тело запроса или null, если оно больше MAX_BODY_BYTES. */
export async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk); // остаток дочитываем, но не храним
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString('utf8');
}
