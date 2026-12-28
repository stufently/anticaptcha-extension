import test from 'node:test';
import assert from 'node:assert/strict';
import { REASON } from '../../src/shared/reasons.js';
import { createImageLoader } from '../../src/background/image-loader.js';
import { IMAGE_SOURCE, MSG, PROTOCOL_VERSION, TIMING } from '../../src/shared/constants.js';

// Границы договора (SPEC §9) своими числами: взятые из кода, они уехали бы вместе с ошибкой в нём.
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const SHOT_INTERVAL_MS = 600;

const TAB = { id: 5, frameId: 0, widgetUid: 'image_text:code:0-0', generation: 'doc-a', origin: 'https://site.example' };
// Сигнатура и IHDR: размеры фон узнаёт из заголовка, до декодирования.
function png(width, height, tail = '') {
  const head = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAAAAAAA', 'base64');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.from(tail)]);
}
const dataUrlOf = bytes => `data:image/png;base64,${bytes.toString('base64')}`;
const PNG_BYTES = png(1600, 1200);
const PNG = dataUrlOf(PNG_BYTES);
const URL_SOURCE = { kind: IMAGE_SOURCE.URL, url: 'https://site.example/captcha.php?sid=secret' };
const DATA_SOURCE = { kind: IMAGE_SOURCE.DATA, dataUrl: PNG };
const CAPTURE_SOURCE = { kind: IMAGE_SOURCE.CAPTURE, rect: { x: 10, y: 20, width: 200, height: 70 }, dpr: 2 };

const BELOW = { ...CAPTURE_SOURCE.rect, y: 5000 };

function emitter() {
  const fns = new Set();
  return { fns, addListener: fn => fns.add(fn), removeListener: fn => fns.delete(fn), emit: (...args) => fns.forEach(fn => fn(...args)) };
}
// У каждого кадра свои байты: видно, какой именно дошёл до кодировщика.
const frame = number => `data:image/png;base64,${btoa(`#${number}`)}`;

// Canvas в Node нет: подменяем только декодер и кодировщик, остальной путь настоящий. ops — общая
// последовательность: из отдельных массивов порядок операций не виден.
function setup({
  response, tabStates = [], places = [], bitmap = { width: 1600, height: 1200 }, decode, shot = async number => frame(number),
  config = { image_fetch: 'same_origin', image_fetch_origins: [] },
} = {}) {
  const seen = { fetched: [], captured: [], decoded: [], encoded: [], measured: [], ops: [], closed: 0 };
  const states = [...tabStates];
  const still = { ok: true, rect: CAPTURE_SOURCE.rect, dpr: CAPTURE_SOURCE.dpr, covered: false };
  const onActivated = emitter();
  const onFocusChanged = emitter();
  const load = createImageLoader({
    getConfig: async () => config,
    windows: { onFocusChanged },
    tabs: {
      onActivated,
      get: async () => {
        seen.ops.push('вкладка');
        seen.checkedAt = Date.now();
        return { active: true, windowId: 3, url: 'https://site.example/', ...states.shift() };
      },
      captureVisibleTab: (...args) => {
        seen.captured.push(args);
        seen.ops.push(`кадр ${seen.captured.length}`);
        return shot(seen.captured.length);
      },
      sendMessage: async (...args) => {
        seen.measured.push(args);
        seen.ops.push('место');
        const place = places.length ? places.shift() : {};
        return typeof place === 'function' ? place() : { ...still, ...place };
      },
    },
    fetchImpl: async (url, options) => {
      if (url.startsWith('data:')) return fetch(url);
      seen.fetched.push([url, options]);
      return response(options);
    },
    decode: decode ?? (async (blob, options) => {
      seen.decoded.push(options);
      const size = options ? { width: options.resizeWidth, height: options.resizeHeight } : bitmap;
      return { ...size, bytes: await blob.text(), close: () => { seen.closed += 1; } };
    }),
    encode: async ({ bytes }, area, plan) => {
      seen.encoded.push({ area, plan, bytes });
      seen.ops.push(`кодируем ${bytes}`);
      return new Blob(['jpeg']);
    },
  });
  return { load, seen, onActivated, onFocusChanged };
}

test('скачиваем только с разрешённых origins, cookie — только своему', async () => {
  const list = ['https://img.example.com'];
  for (const [name, url, mode, credentials, tab = TAB] of [
    ['свой origin', 'https://site.example/c.png', 'same_origin', 'include'],
    ['чужой origin', 'https://img.example.com/c.png', 'same_origin', null],
    ['поддомен', 'https://img.site.example/c.png', 'same_origin', null],
    ['другой порт', 'https://site.example:8443/c.png', 'same_origin', null],
    ['http на https-странице', 'http://site.example/c.png', 'same_origin', null],
    ['свой origin при списке', 'https://site.example/c.png', 'allowlist', 'include'],
    ['origin из списка', 'https://img.example.com/c.png', 'allowlist', 'omit'],
    ['поддомен origin из списка', 'https://a.img.example.com/c.png', 'allowlist', null],
    ['порт не из списка', 'https://img.example.com:8443/c.png', 'allowlist', null],
    ['схема не та, что у страницы', 'https://img.example.com/c.png', 'allowlist', null, { ...TAB, origin: 'http://site.example' }],
    ['страница на http качает по http', 'http://site.example/c.png', 'same_origin', 'include', { ...TAB, origin: 'http://site.example' }],
    ['origin документа неизвестен', 'https://site.example/c.png', 'allowlist', null, { ...TAB, origin: null }],
    ['off', 'https://site.example/c.png', 'off', null],
    ['неизвестный режим', 'https://site.example/c.png', 'any', null],
    ['режим не задан', 'https://site.example/c.png', undefined, null],
  ]) {
    const { load, seen } = setup({ response: () => new Response(PNG_BYTES), config: { image_fetch: mode, image_fetch_origins: list } });
    const result = await load({ kind: IMAGE_SOURCE.URL, url }, tab);
    assert.equal(result.ok, credentials !== null, name);
    assert.deepEqual(seen.fetched.map(([, options]) => [options.credentials, options.redirect]),
      credentials ? [[credentials, 'error']] : [], `${name}: отказ — без запроса`);
    if (credentials) continue;
    assert.match(result.error, /не разрешено настройкой/, name);
    assert.equal(result.needsCapture, true, `${name}: остаётся снимок вкладки`);
  }
});

for (const mode of ['same_origin', 'allowlist']) {
  test(`${mode}: локальные имена и адреса запрещены до GET`, async () => {
    const hosts = [
      'localhost', 'a.LOCALHOST.', 'x.local', 'x.internal.', 'ｌｏｃａｌｈｏｓｔ', 'пример。local',
      '127.0.0.1', '127.255.255.255', '127.1', '2130706433', '0x7f000001', '0177.0.0.1',
      '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.5', '169.254.169.254',
      '[::]', '[::1]', '[0:0:0:0:0:0:0:1]', '[fc00::1]', '[fdff::1]', '[fe80::1]', '[febf::1]',
      '[::ffff:127.0.0.1]', '[::ffff:c0a8:105]',
    ];
    const unexpected = [];
    for (const host of hosts) {
      const url = `https://${host}:8443/image`;
      const origin = new URL(url).origin;
      const { load, seen } = setup({ config: { image_fetch: mode, image_fetch_origins: [origin] } });
      const result = await load({ kind: IMAGE_SOURCE.URL, url }, mode === 'same_origin' ? { ...TAB, origin } : TAB);
      if (seen.fetched.length || result.ok || result.error !== REASON.IMAGE_ORIGIN || !result.needsCapture) {
        unexpected.push(host);
      }
    }
    assert.deepEqual(unexpected, []);
  });

  test(`${mode}: example.com и адреса вне запрещённых диапазонов проходят`, async () => {
    for (const host of ['example.com', 'localhost.example.com', '172.15.255.255', '172.32.0.0',
      '[2001:db8::1]', '[::ffff:192.0.2.1]', '[fe7f::1]', '[fec0::1]']) {
      const origin = `https://${host}`;
      const { load, seen } = setup({ response: () => new Response(PNG_BYTES),
        config: { image_fetch: mode, image_fetch_origins: [new URL(origin).origin] } });
      const tab = mode === 'same_origin' ? { ...TAB, origin: new URL(origin).origin } : TAB;
      assert.equal((await load({ kind: IMAGE_SOURCE.URL, url: origin + '/image' }, tab)).ok, true, host);
      assert.equal(seen.fetched.length, 1);
    }
  });
}

test('off не мешает путям без сети', async () => {
  const { load, seen } = setup({ config: { image_fetch: 'off' } });
  assert.deepEqual([(await load(DATA_SOURCE, TAB)).ok, (await load(CAPTURE_SOURCE, TAB)).ok, seen.fetched], [true, true, []]);
});

test('редирект картинки — отказ без повторной попытки', async () => {
  const { load, seen } = setup({ response: () => { throw new TypeError('redirect'); } });
  assert.deepEqual(await load(URL_SOURCE, TAB), { ok: false, error: REASON.IMAGE_FETCH, needsCapture: true });
  assert.deepEqual(seen.fetched.map(([url, options]) => [url, options.redirect]), [[URL_SOURCE.url, 'error']]);
});

test('слишком длинный data-URI отсекается до разбора', async () => {
  // Строки base64 здесь одной длины: байт за лимитом виден только по числу знаков «=».
  for (const [name, size, ok] of [['ровно лимит', MAX_FILE_BYTES, true], ['на байт больше', MAX_FILE_BYTES + 1, false]]) {
    const { load, seen } = setup();
    const result = await load({ kind: IMAGE_SOURCE.DATA, dataUrl: dataUrlOf(png(10, 10, Buffer.alloc(size - 24))) }, TAB);
    assert.deepEqual([result.ok, seen.decoded.length], [ok, ok ? 1 : 0], name);
    if (!ok) assert.match(result.error, /не помещается/);
  }
});

// Сжатый PNG в пару мегабайт разворачивается в сотни: предел обязан сработать до декодера.
test('растр ограничен до декодирования: большой — сразу в целевой размер, огромный — отказ', async () => {
  const resized = (resizeWidth, resizeHeight) => ({ resizeWidth, resizeHeight, resizeQuality: 'high' });
  for (const [name, bytes, decoded, error] of [
    ['в лимитах сервиса', png(2000, 2000), [undefined]],
    ['больше лимита пикселей', png(5000, 5000), [resized(2000, 2000)]],
    ['больше лимита стороны', png(8192, 100), [resized(4096, 50)]],
    ['ровно предел исходника', png(8000, 5000), [resized(2529, 1581)]],
    ['на строку больше предела', png(8000, 5001), [], /не помещается/],
    ['10000×10000', png(10000, 10000), [], /не помещается/],
    ['формат не распознан', Buffer.from('????ftypavif'), [], /не удалось прочитать/],
  ]) {
    for (const [kind, options, source] of [
      ['адрес', { response: () => new Response(bytes) }, URL_SOURCE],
      ['data-URI', {}, { kind: IMAGE_SOURCE.DATA, dataUrl: dataUrlOf(bytes) }],
    ]) {
      const { load, seen } = setup({ ...options, bitmap: { width: 2000, height: 2000 } });
      const result = await load(source, TAB);
      assert.deepEqual(seen.decoded, decoded, `${name}, ${kind}`);
      assert.equal(result.ok, !error, `${name}, ${kind}`);
      if (error) {
        assert.match(result.error, error, name);
        assert.equal(result.needsCapture, true, `${name}: остаётся снимок вкладки`);
      }
    }
  }
});

test('снимок вкладки декодируется без уменьшения: кроп считается в его пикселях', async () => {
  const { load, seen } = setup({ bitmap: { width: 7680, height: 4320 } });
  assert.equal((await load(CAPTURE_SOURCE, TAB)).ok, true);
  assert.deepEqual(seen.decoded, [undefined]);
});

test('приём отменили во время загрузки: запрос оборван, картинку не декодируем', async () => {
  for (const [name, response] of [
    ['ждём ответ', ({ signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); })],
    ['байты уже получены', () => new Response(PNG_BYTES)],
  ]) {
    const controller = new AbortController();
    const { load, seen } = setup({ response: options => { queueMicrotask(() => controller.abort()); return response(options); } });
    const result = await load(URL_SOURCE, { ...TAB, signal: controller.signal });
    assert.deepEqual([result.ok, seen.decoded.length, seen.fetched[0][1].signal.aborted], [false, 0, true], name);
  }
});

test('адрес картинки: фон отдаёт base64 без префикса', async () => {
  const { load, seen } = setup({ response: () => new Response(png(1600, 1200, 'png-bytes')) });
  assert.deepEqual(await load(URL_SOURCE, TAB), { ok: true, image: btoa('jpeg') });
  assert.equal(seen.fetched[0][0], URL_SOURCE.url);
  assert.match(seen.encoded[0].bytes, /png-bytes$/);
  assert.deepEqual(seen.encoded[0].area, { x: 0, y: 0, width: 1600, height: 1200 });
  assert.equal(seen.captured.length, 0);
  assert.equal(seen.closed, 1, 'bitmap освобождён');
});

test('data-URI обходится без сети и без снимка', async () => {
  const { load, seen } = setup();
  assert.equal((await load(DATA_SOURCE, TAB)).ok, true);
  assert.deepEqual([seen.fetched, seen.captured], [[], []]);
});

test('недоступная или нечитаемая картинка просит снимок и не раскрывает адрес', async () => {
  const huge = { 'content-length': String(MAX_FILE_BYTES + 1) };
  for (const [name, options, source = URL_SOURCE] of [
    ['403', { response: () => new Response(null, { status: 403 }) }],
    ['сеть', { response: () => { throw new TypeError(`fetch ${URL_SOURCE.url}`); } }],
    ['размер', { response: () => new Response('x', { headers: huge }) }],
    ['не картинка', { response: () => new Response('<html>'), decode: async () => { throw new Error('InvalidStateError'); } }],
    ['битый data-URI', { decode: async () => { throw new Error('InvalidStateError'); } }, DATA_SOURCE],
  ]) {
    const { load, seen } = setup(options);
    const result = await load(source, TAB);
    assert.deepEqual([result.ok, result.needsCapture], [false, true], name);
    assert.ok(result.error && !/site\.example|secret|InvalidState/.test(result.error), name);
    assert.equal(seen.encoded.length, 0, name);
  }
});

test('снимок: активная вкладка своего окна, кроп с учётом dpr', async () => {
  const { load, seen } = setup();
  assert.equal((await load(CAPTURE_SOURCE, TAB)).ok, true);
  assert.deepEqual(seen.captured, [[3, { format: 'png' }]]);
  assert.deepEqual(seen.measured, [[5, { v: PROTOCOL_VERSION, type: MSG.MEASURE_IMAGE,
    payload: { widgetUid: TAB.widgetUid, generation: TAB.generation } }, { frameId: 0 }]]);
  assert.deepEqual(seen.ops, ['вкладка', 'вкладка', 'кадр 1', 'вкладка', 'место', 'кодируем #1', 'вкладка'],
    'активность сверяем прямо перед кадром, место — после него');
  assert.deepEqual(seen.encoded[0].area, { x: 20, y: 40, width: 400, height: 140 });
});

// Обе сверки активной вкладки увидели бы её на месте: переключение туда и обратно ловит только событие.
test('вкладку переключили во время операции: в сервис ничего не уходит', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  for (const [name, emit, ok] of [
    ['другая вкладка того же окна', ctx => ctx.onActivated.emit({ tabId: 9, windowId: 3 }), false],
    ['фокус в другом окне', ctx => ctx.onFocusChanged.emit(8), false],
    ['вкладка чужого окна', ctx => ctx.onActivated.emit({ tabId: 9, windowId: 8 }), true],
    ['наша же вкладка', ctx => ctx.onActivated.emit({ tabId: TAB.id, windowId: 3 }), true],
    ['фокус ушёл из браузера', ctx => ctx.onFocusChanged.emit(-1), true],
  ]) {
    const ctx = setup({ shot: async number => { emit(ctx); return frame(number); } });
    const result = await ctx.load(CAPTURE_SOURCE, TAB);
    assert.deepEqual([result.ok, ctx.seen.encoded.length], [ok, ok ? 1 : 0], name);
    if (!ok) assert.match(result.error, /на активной вкладке/, name);
    assert.deepEqual([ctx.onActivated.fns.size, ctx.onFocusChanged.fns.size], [0, 0], `${name}: подписки сняты`);
  }

  // Второй снимок ждёт интервала между кадрами: за время сна вкладку успевают сменить и вернуть.
  const sleeper = setup();
  await sleeper.load(CAPTURE_SOURCE, TAB);
  let late;
  void sleeper.load(CAPTURE_SOURCE, TAB).then(result => { late = result; });
  await flush();
  sleeper.onActivated.emit({ tabId: 9, windowId: 3 });
  sleeper.onActivated.emit({ tabId: TAB.id, windowId: 3 });
  t.mock.timers.tick(SHOT_INTERVAL_MS);
  await flush();
  assert.deepEqual([late?.ok, sleeper.seen.captured.length], [false, 1], 'чужая вкладка даже не снята');
});

test('Firefox для Android: windows нет, снимок работает', async () => {
  const tabs = { onActivated: emitter(), get: async () => ({ active: true, windowId: 1, url: 'u' }),
    captureVisibleTab: async () => frame(1), sendMessage: async () => ({ ok: true, ...CAPTURE_SOURCE, covered: false }) };
  const load = createImageLoader({ tabs, getConfig: async () => ({}), decode: async () => ({ width: 1600, height: 1200, close() {} }),
    encode: async () => new Blob(['jpeg']) });
  assert.equal((await load(CAPTURE_SOURCE, TAB)).ok, true);
});

test('чужие пиксели со снимка не уходят, повторного снимка не просим', async () => {
  for (const [name, options, tab = TAB, source = CAPTURE_SOURCE, shots] of [
    ['вкладка неактивна', { tabStates: [{ active: false }] }, TAB, CAPTURE_SOURCE, 0],
    ['переключили перед снимком', { tabStates: [{}, { active: false }] }, TAB, CAPTURE_SOURCE, 0],
    ['переключили во время снимка', { tabStates: [{}, {}, { active: false }] }],
    ['вкладку унесли в другое окно', { tabStates: [{}, {}, { windowId: 4 }] }],
    ['ушли на другую страницу', { tabStates: [{}, {}, { url: 'https://other.example/' }] }],
    ['iframe', {}, { ...TAB, frameId: 7 }],
    ['за краем экрана', { places: [{ rect: BELOW }] }, TAB, { ...CAPTURE_SOURCE, rect: BELOW }],
    ['перекрыта до снимка', {}, TAB, { ...CAPTURE_SOURCE, covered: true }],
    ['оверлей встал во время снимка', { places: [{ covered: true }] }],
    ['картинки уже нет', { places: [{ ok: false }] }],
    ['content не ответил', { places: [() => { throw new Error('no receiver'); }] }],
    ['снимок запрещён', { shot: async () => { throw new Error('quota'); } }],
  ]) {
    const { load, seen } = setup(options);
    const result = await load(source, tab);
    assert.deepEqual([result.ok, result.needsCapture, Boolean(result.error)], [false, false, true], name);
    if (shots !== undefined) assert.equal(seen.captured.length, shots, `${name}: чужую вкладку не снимаем`);
    assert.equal(seen.encoded.length, 0, name);
  }
});

test('источник из сообщения проверяется: только http(s), data:image и снимок', async () => {
  const { load, seen } = setup({ response: assert.fail });
  for (const source of [undefined, {}, { kind: IMAGE_SOURCE.URL, url: 'file:///etc/passwd' },
    { kind: IMAGE_SOURCE.URL, url: 'chrome-extension://id/config/ac-extension.config.json' },
    { kind: IMAGE_SOURCE.DATA, dataUrl: 'https://site.example/a.png' },
    { kind: IMAGE_SOURCE.DATA, dataUrl: 'data:text/html,x' }]) {
    assert.equal((await load(source, TAB)).ok, false, JSON.stringify(source));
  }
  assert.deepEqual([seen.fetched, seen.captured], [[], []]);
});

test('тело больше лимита отсекается на лету, даже если Content-Length врёт или его нет', async () => {
  const CHUNK = new Uint8Array(1024 * 1024);
  const total = MAX_FILE_BYTES / CHUNK.length + 10;
  for (const headers of [{}, { 'content-length': '10' }]) {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(CHUNK);
        if (pulled === total) controller.close();
      },
      cancel() { cancelled = true; },
    });
    const { load, seen } = setup({ response: () => new Response(body, { headers }) });
    const result = await load(URL_SOURCE, TAB);
    assert.deepEqual([result.ok, seen.encoded.length], [false, 0]);
    // Лишним успевает стать кусок-другой из буфера потока, а не остаток файла.
    assert.ok(cancelled && pulled > 20 && pulled <= 23, `прочитано ${pulled} МБ из ${total}`);
  }
  const exact = setup({ response: () => new Response(png(10, 10, Buffer.alloc(MAX_FILE_BYTES - 24))) });
  assert.equal((await exact.load(URL_SOURCE, TAB)).ok, true, 'ровно 20 МБ ещё можно');
});

test('зависшая загрузка обрывается по таймауту, таймер снимается', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const aborted = signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  });
  for (const [name, response] of [
    ['нет ответа', ({ signal }) => aborted(signal)],
    ['тело замолчало', ({ signal }) => new Response(new ReadableStream({ pull: () => aborted(signal) }))],
  ]) {
    let done = null;
    const { load } = setup({ response });
    void load(URL_SOURCE, TAB).then(result => { done = result; });
    await new Promise(setImmediate);
    t.mock.timers.tick(TIMING.REQUEST_TIMEOUT_MS - 1);
    await new Promise(setImmediate);
    assert.equal(done, null, name);
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.equal(done?.ok, false, name);
  }
  t.mock.timers.reset();
  const started = [];
  const cleared = [];
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (...args) => {
    const id = set(...args);
    if (args[1] === TIMING.REQUEST_TIMEOUT_MS) started.push(id);
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', id => { cleared.push(id); clear(id); });
  await setup({ response: () => new Response(PNG_BYTES) }).load(URL_SOURCE, TAB);
  assert.equal(started.length, 1);
  assert.ok(cleared.includes(started[0]));
});

const RATE_LIMIT = 'This request exceeds the MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota.';
const flush = async () => { for (let i = 0; i < 20; i += 1) await new Promise(setImmediate); };

// Прокрутка между замером и снимком: в кадре уже другое место страницы.
test('страница сдвинулась: снимок отбрасывается, следующий кропается по новому месту', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const at = y => ({ rect: { ...CAPTURE_SOURCE.rect, y } });
  for (const [name, places, shots, top] of [
    ['на месте', [at(20)], 1, 40],
    ['сдвиг в пределах допуска: 0.5 CSS px × dpr 2 = 1 px', [at(20.5)], 1, 41],
    ['сдвиг больше допуска', [at(20.6), at(20.6)], 2, 41],
    ['прокрутили и остановились', [at(300), at(300)], 2, 600],
    ['сменился масштаб', [{ dpr: 1 }, { dpr: 1 }], 2, 20],
    ['прокрутка не кончается', [at(100), at(200), at(300), at(400)], 3, null],
  ]) {
    const { load, seen } = setup({ places: [...places] });
    let result;
    void load(CAPTURE_SOURCE, TAB).then(value => { result = value; });
    for (let i = 0; i < 5; i += 1) {
      await flush();
      t.mock.timers.tick(TIMING.CAPTURE_INTERVAL_MS);
    }
    await flush();
    assert.equal(seen.captured.length, shots, name);
    assert.equal(result.ok, top !== null, name);
    if (top === null) assert.match(result.error, /сдвинулась/, name);
    assert.deepEqual(seen.encoded.map(({ area, bytes }) => [area.y, bytes]), top === null ? [] : [[top, `#${shots}`]],
      `${name}: кодируем последний кадр, а не отброшенный`);
  }
});

test('снимки идут по одному, между соседними не меньше 600 мс, вкладку сверяем уже после паузы', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const times = [];
  let running = 0;
  const stale = [];
  const { load, seen } = setup({ shot: async number => {
    running += 1;
    assert.equal(running, 1, 'снимки не пересекаются');
    times.push(Date.now());
    if (seen.checkedAt !== Date.now()) stale.push(number);
    await flush();
    running -= 1;
    return PNG;
  } });
  const results = [];
  for (let i = 0; i < 4; i += 1) void load(CAPTURE_SOURCE, TAB).then(result => results.push(result.ok));
  for (let i = 0; i < 40; i += 1) {
    await flush();
    t.mock.timers.tick(100);
  }
  await flush();
  assert.deepEqual(results, [true, true, true, true]);
  assert.equal(times.length, 4, 'по одному снимку на картинку');
  assert.deepEqual(stale, [], 'между сверкой вкладки и снимком не спим');
  for (let i = 1; i < times.length; i += 1) assert.ok(times[i] - times[i - 1] >= SHOT_INTERVAL_MS, times.join());
});

test('лимит частоты — повторяем, другая ошибка снимка — сразу отказ', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  for (const [name, message, failures, shots, error] of [
    ['лимит прошёл', RATE_LIMIT, 1, 2, null],
    ['лимит держится', RATE_LIMIT, Infinity, 3, /частоту/],
    ['снимок запрещён', 'Cannot access contents of url', Infinity, 1, /Не удалось сделать снимок/],
  ]) {
    const { load, seen } = setup({ shot: async count => {
      if (count <= failures) throw new Error(message);
      return PNG;
    } });
    let result;
    void load(CAPTURE_SOURCE, TAB).then(value => { result = value; });
    for (let i = 0; i < 5; i += 1) {
      await flush();
      t.mock.timers.tick(TIMING.CAPTURE_INTERVAL_MS);
    }
    await flush();
    assert.deepEqual([seen.captured.length, result.ok], [shots, error === null], name);
    if (error) assert.match(result.error, error, name);
  }
});

test('молчащая вкладка не держит очередь снимков', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { load } = setup({ places: [() => new Promise(() => {})] });
  const results = [];
  void load(CAPTURE_SOURCE, TAB).then(result => results.push(result.ok));
  void load(CAPTURE_SOURCE, TAB).then(result => results.push(result.ok));
  await flush();
  t.mock.timers.tick(TIMING.MEASURE_TIMEOUT_MS);
  await flush();
  t.mock.timers.tick(TIMING.CAPTURE_INTERVAL_MS);
  await flush();
  assert.deepEqual(results, [false, true]);
});

test('кодировщик: белая подложка, вся картинка в новый размер, JPEG 0.92', async t => {
  const calls = [];
  globalThis.OffscreenCanvas = class {
    constructor(...size) { calls.push(['canvas', ...size]); }
    getContext(kind) {
      return {
        set fillStyle(value) { calls.push(['fill', kind, value]); },
        fillRect: (...args) => calls.push(['rect', ...args]),
        drawImage: (image, ...args) => calls.push(['draw', image.width, ...args]),
      };
    }
    async convertToBlob(options) { calls.push(['blob', options]); return new Blob(['jpeg']); }
  };
  t.after(() => { delete globalThis.OffscreenCanvas; });
  const load = createImageLoader({ tabs: { get: async () => ({}) }, getConfig: async () => ({}), fetchImpl: fetch,
    decode: async () => ({ width: 5000, height: 5000, close() {} }) });
  assert.deepEqual(await load(DATA_SOURCE, TAB), { ok: true, image: btoa('jpeg') });
  assert.deepEqual(calls, [
    ['canvas', 2000, 2000], ['fill', '2d', '#fff'], ['rect', 0, 0, 2000, 2000],
    ['draw', 5000, 0, 0, 5000, 5000, 0, 0, 2000, 2000], ['blob', { type: 'image/jpeg', quality: 0.92 }],
  ]);
});
