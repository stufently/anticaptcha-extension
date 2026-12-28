// Стенд image_text: одноразовая картинка, большой PNG и размер отправленной картинки. Живой прогон
// опирается на них, чтобы назвать источник байтов, поэтому сами они проверяются без браузера.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { captchaPng } from '../../tools/captcha-png.mjs';
import { createFixtureServer } from '../../tools/fixture-server.mjs';
import { jpegSize, sentImage } from '../e2e/sent-image.mjs';

async function serve(t) {
  const server = createFixtureServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
}

test('одноразовая картинка отдаётся один раз на загрузку страницы', async t => {
  const get = await serve(t);
  for (const page of ['/image-text-once.html', '/image-text-once-below.html']) {
    const sources = [];
    for (let visit = 0; visit < 2; visit += 1) {
      const [, src] = /src="(\/once\/[^"]+)"/.exec(await (await get(page)).text());
      sources.push(src);
      assert.equal((await get(src, { method: 'HEAD' })).status, 404, 'HEAD картинку не тратит');
      const first = await get(src);
      assert.deepEqual([first.status, first.headers.get('content-type'), first.headers.get('cache-control')],
        [200, 'image/png', 'no-store']);
      assert.ok((await first.arrayBuffer()).byteLength > 0);
      assert.equal((await get(src)).status, 404, 'второй запрос');
    }
    assert.notEqual(sources[0], sources[1], 'у каждой загрузки свой адрес');
  }
  assert.equal((await get('/once/чужой.png')).status, 404);
});

const serverUrl = new URL('../../tools/fixture-server.mjs', import.meta.url);

test('импорт сервера не запускает прослушивание', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(serverUrl.href)})`],
    { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

async function checkLaunch(t, script) {
  const child = spawn(process.execPath, [script, '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const output = await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]);
  const [, port] = /:(\d+)\/\n$/.exec(String(output[0])) ?? [];
  assert.ok(port, 'адрес напечатан');
  assert.equal((await fetch(`http://127.0.0.1:${port}/no-captcha.html`)).status, 200);
}

test('сервер запускается командой и печатает адрес', t => checkLaunch(t, fileURLToPath(serverUrl)));

test('сервер запускается через симлинк', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'fixture-server-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const link = join(directory, 'server.mjs');
  await symlink(fileURLToPath(serverUrl), link);
  await checkLaunch(t, link);
});

test('PNG 5000×5000 настоящий, воспроизводимый и с текстом', async t => {
  const get = await serve(t);
  const png = Buffer.from(await (await get('/image-text-5000.png')).arrayBuffer());
  assert.deepEqual(png, captchaPng(5000));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[24]], [5000, 5000, 1]);
  const length = png.readUInt32BE(33);
  assert.equal(png.toString('latin1', 37, 41), 'IDAT');
  const rows = inflateSync(png.subarray(41, 41 + length));
  assert.equal(rows.length, 5000 * (1 + 625));
  // Точки по центрам клеток: верхняя перекладина A чёрная, угол над ней и поля белые.
  const cell = 5000 / 27;
  const black = (column, row) => {
    const x = Math.floor((column + 0.5) * cell);
    const y = Math.floor(2500 + (row - 3) * cell);
    return (rows[y * 626 + 1 + (x >> 3)] & (0x80 >> (x & 7))) === 0;
  };
  assert.deepEqual([black(3, 0), black(2, 0), black(0, 3), black(2, 3), black(24, 6)], [true, false, false, true, true]);
});

test('размер отправленной картинки читается из JPEG в теле задачи', () => {
  const segment = (code, payload) => {
    const head = Buffer.from([0xff, code, 0, 0]);
    head.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([head, payload]);
  };
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe0, Buffer.alloc(14)), segment(0xc4, Buffer.alloc(20)),
    segment(0xc0, Buffer.from([8, 0, 105, 1, 44, 3, 0, 0, 0]))]);
  assert.deepEqual(jpegSize(jpeg), { width: 300, height: 105 });
  const body = image => JSON.stringify({ type: 'image_text', input_data: { image } });
  const base64 = jpeg.toString('base64');
  assert.deepEqual(sentImage(body(base64)), { size: { width: 300, height: 105 }, base64 });
  for (const other of [body(captchaPng(27).toString('base64')), body(''), '{}', '']) assert.equal(sentImage(other), null);
});
