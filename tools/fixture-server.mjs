// Статический сервер фикстур: node tools/fixture-server.mjs [порт]
import { randomUUID } from 'node:crypto';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captchaPng } from './captcha-png.mjs';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8080;
const MAX_PORT = 65535;
const SUBMIT_PATH = '/submitted';
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
// Картинка на один запрос: её забирает <img> страницы, а расширение получает уже 404. Адрес
// выдаётся при каждой отдаче HTML, иначе вторая загрузка страницы осталась бы без картинки.
const ONCE = { PLACEHOLDER: '{{once}}', PATH: /^\/once\/([\w-]+)\.png$/, FILE: 'image-text.png' };
const HUGE = { PATH: '/image-text-5000.png', SIDE: 5000 }; // не файл: генерируется по запросу
const FIXTURES_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

const page = (title, body, attrs = '') =>
  `<!doctype html>\n<html lang="ru">\n<head><meta charset="utf-8"><title>${title}</title></head>\n<body${attrs}>\n${body}\n</body>\n</html>\n`;

const escapeHtml = (text) =>
  text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

function send(req, res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': CONTENT_TYPES['.html'],
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const sendError = (req, res, status, title, headers) =>
  send(req, res, status, page(title, `<h1>${status} ${title}</h1>`), headers);

// Только страницы и картинки (CONTENT_TYPES) из корня fixtures/: симлинки и подкаталоги не попадают.
async function listFixtures() {
  const entries = await readdir(FIXTURES_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && Object.hasOwn(CONTENT_TYPES, extname(entry.name)))
    .map((entry) => entry.name)
    .sort();
}

const readFixture = (name) => readFile(join(FIXTURES_DIR, name));
const sendPng = (req, res, body) => send(req, res, 200, body, { 'Content-Type': CONTENT_TYPES['.png'] });

/** Отдаёт фикстуру; в HTML подставляет адрес одноразовой картинки. */
async function sendFixture(req, res, name, issued) {
  const type = CONTENT_TYPES[extname(name)];
  let body = await readFixture(name);
  if (type === CONTENT_TYPES['.html'] && body.includes(ONCE.PLACEHOLDER)) {
    const nonce = randomUUID();
    issued.add(nonce);
    body = body.toString().replaceAll(ONCE.PLACEHOLDER, `/once/${nonce}.png`);
  }
  send(req, res, 200, body, { 'Content-Type': type });
}

async function handle(req, res, issued) {
  let pathname;
  try {
    // Не new URL(): он сам схлопывает "..", а запрос нужно проверить как есть.
    pathname = decodeURIComponent(req.url.split('?', 1)[0]);
  } catch {
    sendError(req, res, 400, 'Bad Request');
    return;
  }

  if (req.method === 'POST') {
    req.resume(); // тело с токеном не читаем и не логируем
    if (pathname === SUBMIT_PATH) {
      send(req, res, 200, page('submitted', '<h1>Форма отправлена</h1>', ' data-submitted="1"'));
    } else {
      sendError(req, res, 404, 'Not Found');
    }
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendError(req, res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD, POST' });
    return;
  }

  const [, nonce] = ONCE.PATH.exec(pathname) ?? [];
  if (nonce) {
    if (req.method === 'GET' && issued.delete(nonce)) sendPng(req, res, await readFixture(ONCE.FILE));
    else sendError(req, res, 404, 'Not Found');
    return;
  }
  if (pathname === HUGE.PATH) {
    sendPng(req, res, captchaPng(HUGE.SIDE));
    return;
  }

  const fixtures = await listFixtures();
  if (pathname === '/') {
    const items = fixtures.map((name) =>
      `<li><a href="/${encodeURIComponent(name)}">${escapeHtml(name)}</a></li>`);
    send(req, res, 200, page('fixtures', `<h1>Фикстуры</h1>\n<ul>\n${items.join('\n')}\n</ul>`));
    return;
  }

  // Защита от traversal: имя обязано точно совпасть с элементом списка,
  // путь из запроса в файловую систему не попадает.
  const name = fixtures.find((fixture) => `/${fixture}` === pathname);
  if (!name) {
    sendError(req, res, 404, 'Not Found');
    return;
  }
  await sendFixture(req, res, name, issued);
}

export function createFixtureServer() {
  const issued = new Set(); // выданные и ещё не потраченные адреса
  return createServer((req, res) => {
    handle(req, res, issued).catch((error) => {
      console.error(error);
      if (res.headersSent) res.destroy();
      else sendError(req, res, 500, 'Internal Server Error');
    });
  });
}

function main() {
  const port = process.argv[2] === undefined ? DEFAULT_PORT : Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 0 || port > MAX_PORT) {
    console.error('Использование: node tools/fixture-server.mjs [порт 0-65535]');
    process.exit(2);
  }
  const server = createFixtureServer();
  server.on('error', (error) => {
    console.error(`Сервер не запустился: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, HOST, () => {
    console.log(`Фикстуры: http://${HOST}:${server.address().port}/`);
  });
  function shutdown() {
    server.close();
    server.closeAllConnections();
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

// Node обычно раскрывает симлинк в import.meta.url, но оставляет его в argv.
if (process.argv[1] && await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url)) main();
