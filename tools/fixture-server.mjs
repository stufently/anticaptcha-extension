// Статический сервер фикстур: node tools/fixture-server.mjs [порт]
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8080;
const MAX_PORT = 65535;
const SUBMIT_PATH = '/submitted';
const FIXTURES_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

const page = (title, body, attrs = '') =>
  `<!doctype html>\n<html lang="ru">\n<head><meta charset="utf-8"><title>${title}</title></head>\n<body${attrs}>\n${body}\n</body>\n</html>\n`;

const escapeHtml = (text) =>
  text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

function send(req, res, status, html, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : html);
}

const sendError = (req, res, status, title, headers) =>
  send(req, res, status, page(title, `<h1>${status} ${title}</h1>`), headers);

// Только обычные *.html из корня fixtures/: симлинки и подкаталоги не попадают.
async function listFixtures() {
  const entries = await readdir(FIXTURES_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.html'))
    .map((entry) => entry.name)
    .sort();
}

async function handle(req, res) {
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
  send(req, res, 200, await readFile(join(FIXTURES_DIR, name), 'utf8'));
}

const port = process.argv[2] === undefined ? DEFAULT_PORT : Number(process.argv[2]);
if (!Number.isInteger(port) || port < 0 || port > MAX_PORT) {
  console.error('Использование: node tools/fixture-server.mjs [порт 0-65535]');
  process.exit(2);
}

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(error);
    if (res.headersSent) res.destroy();
    else sendError(req, res, 500, 'Internal Server Error');
  });
});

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
