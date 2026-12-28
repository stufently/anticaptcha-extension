import { createImageLoader } from '../../src/background/image-loader.js';
import { IMAGE_SOURCE } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cropArea, dataUriBytes, fitImage, fitsBody, planDownscale, sameGeometry } from '../../src/shared/image-plan.js';
import { imageSize } from '../../src/shared/image-size.js';

// Лимиты сервиса из docs/API.md, а не из constants.js: тест обязан заметить ошибку в константе.
const BODY_LIMIT = 5 * 1024 * 1024;
const MAX_SIDE = 4096;
const MAX_PIXELS = 4_000_000;

const bodyBytes = size => JSON.stringify({
  type: 'image_text', input_data: { image: Buffer.alloc(size).toString('base64') },
}).length;

test('план укладывает любую картинку в лимиты стороны и пикселей', () => {
  for (const [width, height, expected] of [
    [5000, 5000, [2000, 2000]], // SPEC §14
    [200, 70, [200, 70]], // маленькую не трогаем и не увеличиваем
    [2000, 2000, [2000, 2000]], // ровно 4 000 000 px
    [1999, 2001, [1999, 2001]], // на 1 px меньше
    [4096, 976, [4096, 976]], // ровно по стороне, 3 997 696 px
    [4095, 976, [4095, 976]],
    [4097, 100, [4096, 99]],
    [100, 8192, [50, 4096]],
    [2001, 2000, null], // на 2000 px больше лимита
    [1, 100000, [1, 4096]], // вторая сторона не схлопывается в ноль
  ]) {
    const plan = planDownscale({ width, height });
    if (expected) assert.deepEqual([plan.width, plan.height], expected, `${width}×${height}`);
    assert.ok(Math.max(plan.width, plan.height) <= MAX_SIDE);
    assert.ok(plan.width * plan.height <= MAX_PIXELS, `${plan.width}×${plan.height}`);
    assert.equal(plan.quality, 0.92);
    assert.equal(plan.iterations, 0);
  }
  for (const size of [{ width: 0, height: 10 }, { width: 10, height: NaN }, {}]) assert.equal(planDownscale(size), null);
});

test('fitsBody считает base64 и JSON, а не сырые байты', () => {
  // (5 МиБ − 1 КиБ на JSON) / 4 × 3: последний размер JPEG, который помещается в тело.
  const edge = 3_931_392;
  assert.deepEqual([edge - 1, edge, edge + 1].map(fitsBody), [true, true, false]);
  assert.ok(bodyBytes(edge) <= BODY_LIMIT);
  assert.ok(BODY_LIMIT - bodyBytes(edge) <= 1024, 'запас не съедает лимит');
});

test('5000×5000 с тяжёлым JPEG: ×0.8 по сторонам, пока тело не влезет', async () => {
  const plans = [];
  const encoded = await fitImage({ width: 5000, height: 5000 }, async plan => {
    plans.push(plan);
    return { size: Math.round(plan.width * plan.height * 2) };
  });
  assert.deepEqual(plans.map(plan => [plan.width, plan.iterations]), [[2000, 0], [1600, 1], [1280, 2]]);
  assert.ok(bodyBytes(encoded.size) <= BODY_LIMIT);
});

test('не влезло за три сжатия — null, четвёртого не будет', async () => {
  for (const [size, sides] of [
    [3_931_393, [1000, 800, 640, 512]], // на байт больше предела: первая попытка и три сжатия
    [3_931_392, [1000]],
  ]) {
    const seen = [];
    const encoded = await fitImage({ width: 1000, height: 1000 }, async ({ width }) => {
      seen.push(width);
      assert.ok(seen.length <= 4, 'цикл обязан закончиться');
      return { size };
    });
    assert.deepEqual([seen, encoded], [sides, sides.length === 1 ? { size } : null]);
  }
});

test('imageSize: размеры из заголовка каждого формата, обрезанный и чужой файл — null', () => {
  const file = (...parts) => Uint8Array.from(parts.flatMap(part => (typeof part === 'string' ? [...Buffer.from(part, 'latin1')] : part))).buffer;
  const zeros = count => Array(count).fill(0);
  const frame = [0, 17, 8, 0, 70, 0, 200]; // длина, точность, высота, ширина
  const known = {
    png: file([0x89], 'PNG\r\n\x1a\n', [0, 0, 0, 13], 'IHDR', [0, 0, 0, 200, 0, 0, 0, 70]),
    gif: file('GIF89a', [200, 0, 70, 0]),
    'bmp, строки сверху вниз': file('BM', zeros(12), [40, 0, 0, 0, 200, 0, 0, 0, 0xba, 0xff, 0xff, 0xff]),
    'bmp, старый заголовок': file('BM', zeros(12), [12, 0, 0, 0, 200, 0, 70, 0]),
    // Перед кадром: длинный APP1, таблица DHT (её маркер — в диапазоне SOF) и байт-заполнитель.
    jpeg: file([0xff, 0xd8, 0xff, 0xe1, 0x4e, 0x20], zeros(0x4e20 - 2), [0xff, 0xc4, 0, 4, 9, 9, 0xff, 0xff, 0xc2], frame),
    'webp VP8': file('RIFF', zeros(4), 'WEBPVP8 ', zeros(4), [0, 0, 0, 0x9d, 1, 0x2a, 200, 0x40, 70, 0x40]),
    'webp VP8L': file('RIFF', zeros(4), 'WEBPVP8L', zeros(4), [0x2f, 199, 0x40, 0x11, 0]),
    'webp VP8X': file('RIFF', zeros(4), 'WEBPVP8X', zeros(4), zeros(4), [199, 0, 0, 69, 0, 0]),
  };
  for (const [name, buffer] of Object.entries(known)) {
    assert.deepEqual(imageSize(buffer), { width: 200, height: 70 }, name);
    assert.equal(imageSize(buffer.slice(0, -1)), null, `${name}: обрезан`);
  }
  for (const [name, buffer] of [
    ['пусто', file()], ['html', file('<html><body></body></html>')], ['нулевая сторона', file('GIF89a', [0, 0, 70, 0])],
    ['jpeg без кадра', file([0xff, 0xd8, 0xff, 0xda, 0, 2])], ['незнакомый webp', file('RIFF', zeros(4), 'WEBPxxxx', zeros(20))],
  ]) assert.equal(imageSize(buffer), null, name);
});

test('dataUriBytes: размер содержимого точный, с «=» и без них', () => {
  for (let size = 0; size <= 6; size += 1) {
    const base64 = Buffer.alloc(size).toString('base64');
    assert.equal(dataUriBytes(`data:image/png;base64,${base64}`), size, base64);
    assert.equal(dataUriBytes(`data:image/png;base64,${base64.replace(/=+$/, '')}`), size, `${size} без «=»`);
  }
  assert.equal(dataUriBytes('data:image/gif,GIF89a=='), 8, 'без base64 «=» — обычный знак');
});

test('место картинки сравниваем по краям: сдвиг и рост складываются', () => {
  const at = (x, width, y = 20, height = 70, dpr = 2) => ({ rect: { x, y, width, height }, dpr });
  const from = at(10, 200);
  for (const [name, to, same] of [
    ['на месте', at(10, 200), true],
    ['сдвиг на 1 px снимка', at(10.5, 200), true],
    ['левый край на месте, правый на 1 px', at(10, 200.5), true],
    ['сдвиг и рост: правый край ушёл на 2 px', at(10.5, 200.5), false],
    ['то же по вертикали', at(10, 200, 20.5, 70.5), false],
    ['левый край ушёл на 2 px, правый на месте', at(11, 199), false],
    ['верхний край ушёл на 2 px, нижний на месте', at(10, 200, 21, 69), false],
    ['другой масштаб', at(10, 200, 20, 70, 1), false],
    ['места нет', { dpr: 2 }, false],
  ]) assert.equal(sameGeometry(from, to), same, name);
});

test('кроп: CSS-пиксели × dpr, только целиком видимый элемент', () => {
  const bitmap = { width: 1600, height: 1200 };
  const rect = { x: 10.25, y: 20, width: 200, height: 70 };
  assert.deepEqual(cropArea({ rect, dpr: 2 }, bitmap), { x: 20, y: 40, width: 401, height: 140 });
  assert.deepEqual(cropArea({ rect: { ...rect, y: -0.5 }, dpr: 2 }, bitmap),
    { x: 20, y: 0, width: 401, height: 139 }, 'дробный выход за край в пределах допуска');
  for (const [bad, dpr] of [
    [{ ...rect, y: -0.6 }, 2],
    [{ ...rect, y: -5 }, 2], [{ ...rect, x: 790 }, 2], [{ ...rect, y: 590 }, 2],
    [{ ...rect, width: 0 }, 2], [{ ...rect, x: NaN }, 2], [undefined, 2], [rect, 0], [rect, undefined],
  ]) assert.equal(cropArea({ rect: bad, dpr }, bitmap), null, JSON.stringify([bad, dpr]));
});

test('кроп: пустое пересечение на каждой из четырёх границ', () => {
  const bitmap = { width: 100, height: 100 };
  for (const [pos, side] of [['x', 'width'], ['y', 'height']]) {
    for (const [start, size] of [[-1, 1], [-1, 0.5], [100, 1], [100.5, 0.5], [0, 0], [0, -1], [100, 0], [100, -1]]) {
      const rect = { x: 0, y: 0, width: 10, height: 10, [pos]: start, [side]: size };
      assert.equal(cropArea({ rect, dpr: 1 }, bitmap), null, JSON.stringify(rect));
    }
  }
});

test('кроп: загрузчик отказывает до кодирования пустой области', async () => {
  const source = { kind: IMAGE_SOURCE.CAPTURE, dpr: 1, rect: { x: -1, y: 0, width: 1, height: 10 } };
  let encoded = false;
  const load = createImageLoader({
    tabs: { get: async () => ({ active: true }), onActivated: { addListener() {}, removeListener() {} },
      captureVisibleTab: async () => 'data:image/png;base64,AA==', sendMessage: async () => ({ ok: true, ...source }) },
    fetchImpl: async () => ({ blob: () => new Blob() }),
    decode: async () => ({ width: 100, height: 100, close() {} }),
    encode: () => { encoded = true; },
  });
  assert.deepEqual(await load(source, { id: 1 }), { ok: false, error: REASON.IMAGE_HIDDEN, needsCapture: false });
  assert.equal(encoded, false);
});

test('dataUriBytes: UTF-8 и произвольные байты %HH', () => {
  assert.equal(dataUriBytes('data:text/plain,я'), 2);
  assert.equal(dataUriBytes('data:image/png,%FF%00%D1%8F'), 4);
  assert.equal(dataUriBytes('data:,😀+%2C%25'), 7);
});

test('dataUriBytes: base64 с пробелами и экранированным дополнением', () => {
  assert.equal(dataUriBytes('data:image/png;BASE64,%2Fw%3D%3D'), 1);
  assert.equal(dataUriBytes('data:image/png;base64,Y W%0AJj'), 3);
});
