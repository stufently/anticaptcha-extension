import test from 'node:test';
import assert from 'node:assert/strict';
import { imageIdentity, measureImage, readImage, sourceKind } from '../../src/content/image-source.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const SVG = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E";
const RECT = { x: 10, y: 20, width: 200, height: 70 };

// jsdom не рисует, поэтому элементы — заглушки с поведением браузера.
// paint() — пиксели канвы: одинаковые значат, что на ней ещё ничего не нарисовано.
// copied — что вернёт вспомогательная канва: у неё свои байты, и подмена источника видна.
function element({ src = '', natural = [200, 70], rect = RECT, toDataURL = () => PNG, canvas = false, size = [200, 70],
  copied = toDataURL, paint = () => [0, 0xff000000], hit = node => node, pointerEvents = 'auto' } = {}) {
  const drawn = [];
  const surface = (read, [width, height] = [0, 0]) => ({
    localName: 'canvas', width, height, toDataURL: read,
    getContext: () => ({
      drawImage: (image, ...args) => { assert.equal(image, node, 'рисуем саму картинку'); drawn.push(args); },
      getImageData: () => ({ data: new Uint8ClampedArray(new Uint32Array(paint()).buffer) }),
    }),
  });
  const node = {
    ...(canvas ? surface(toDataURL, size) : { localName: 'img', src, currentSrc: src, naturalWidth: natural[0], naturalHeight: natural[1] }),
    getBoundingClientRect: () => rect,
    ownerDocument: {
      defaultView: { devicePixelRatio: 2, getComputedStyle: () => ({ pointerEvents }) },
      createElement: () => surface(copied), elementFromPoint: (x, y) => hit(node, x, y),
    },
    addEventListener() {}, removeEventListener() {},
  };
  return { node, drawn };
}
const tainted = () => { throw new DOMException('tainted', 'SecurityError'); };
const CAPTURE = { kind: 'capture', rect: RECT, dpr: 2, covered: false };
const sourceOf = async (options, how) => (await readImage(element(options).node, how))?.source;
const LONG = `data:image/png;base64,${'A'.repeat(28 * 1024 * 1024)}`; // 21 МБ при лимите 20

test('путь к байтам выбирается по элементу и схеме адреса', () => {
  for (const [options, kind] of [
    [{ src: 'https://a.example/c.php?x=1' }, 'url'], [{ src: 'http://a.example/c.png' }, 'url'],
    [{ src: PNG }, 'data'], [{ src: 'data:image/jpeg;base64,AA' }, 'data'],
    [{ src: LONG }, 'draw'], [{ src: SVG }, 'draw'], [{ src: 'blob:https://a.example/1' }, 'draw'], [{ canvas: true }, 'draw'],
  ]) assert.equal(sourceKind(element(options).node), kind, JSON.stringify(options).slice(0, 80));
});

test('http-картинка не рисуется на canvas, растровый data-URI уходит как есть', async () => {
  const remote = element({ src: 'https://a.example/c.png', toDataURL: tainted });
  assert.deepEqual(await readImage(remote.node),
    { source: { kind: 'url', url: 'https://a.example/c.png' }, identity: 'https://a.example/c.png' });
  assert.deepEqual(remote.drawn, []);
  assert.deepEqual(await sourceOf({ src: PNG }), { kind: 'data', dataUrl: PNG });
});

// Порядок важен: PNG исходника 10000×10000 занял бы сотни мегабайт ещё до сжатия.
test('большой исходник сперва уменьшается, потом кодируется', async () => {
  const copied = () => `${PNG}copy`;
  for (const [name, options] of [
    ['SVG', { src: SVG, natural: [10000, 10000] }], ['длинный data-URI', { src: LONG, natural: [10000, 10000] }],
    ['canvas', { canvas: true, size: [10000, 10000] }],
  ]) {
    const image = element({ ...options, copied, toDataURL: () => assert.fail(`${name}: кодируем исходник целиком`) });
    const { source } = await readImage(image.node);
    assert.deepEqual(source, { kind: 'data', dataUrl: `${PNG}copy` }, name);
    assert.deepEqual(image.drawn.at(-1), [0, 0, 2000, 2000], name);
  }
});

test('canvas в лимитах: одно кодирование, и признак — от тех же байтов', async () => {
  const frames = ['A', 'B', 'C'].map(mark => PNG + mark);
  let calls = 0;
  const live = element({ canvas: true, copied: () => assert.fail('копия не нужна'), toDataURL: () => frames[calls++] });
  const { source, identity } = await readImage(live.node);
  assert.deepEqual([source.dataUrl, calls], [frames[0], 1]);
  const still = mark => imageIdentity(element({ canvas: true, toDataURL: () => PNG + mark }).node);
  assert.equal(identity, still('A'), 'второе чтение застало бы уже кадр B');
  assert.notEqual(identity, still('B'));
});

test('нечитаемый canvas и просьба фона ведут к снимку', async () => {
  for (const options of [{ canvas: true, paint: tainted, toDataURL: tainted }, { canvas: true, toDataURL: () => 'data:,' },
    { src: SVG, toDataURL: tainted }]) {
    assert.deepEqual(await sourceOf(options), CAPTURE);
  }
  assert.deepEqual(await sourceOf({ src: 'https://a.example/c.png' }, { capture: true }), CAPTURE);
  assert.equal((await readImage(element({ canvas: true, paint: tainted, toDataURL: tainted }).node)).identity, null);
});

test('снимать нечего: битая картинка или нулевой размер', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const broken = readImage(element({ src: 'https://a.example/c.png', natural: [0, 0] }).node, { capture: true });
  t.mock.timers.runAll();
  assert.equal(await broken, null);
  const hidden = element({ src: 'https://a.example/c.png', rect: { x: 0, y: 0, width: 0, height: 0 } });
  assert.equal(await readImage(hidden.node, { capture: true }), null);
});

test('пустая канва не уходит ни растром, ни снимком: ждём отрисовки', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const settle = async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
  for (const [name, blank] of [['прозрачная', [0, 0]], ['залита фоном', [0xffffffff, 0xffffffff]]]) {
    let pixels = blank;
    const canvas = element({ canvas: true, paint: () => pixels });
    let result;
    const read = () => { result = undefined; void readImage(canvas.node).then(value => { result = value && value.source; }); };
    read();
    await settle(0);
    await settle(1000);
    assert.equal(result, undefined, `${name}: ещё ждём`);
    pixels = [0xffffffff, 0xff000000];
    await settle(200);
    assert.deepEqual(result, { kind: 'data', dataUrl: PNG }, `${name}: капчу нарисовали`);
    pixels = blank;
    read();
    for (let waited = 0; waited <= 5000; waited += 200) await settle(200);
    assert.equal(result, null, `${name}: так и не нарисовали`);
  }
});

test('признак картинки: адрес у img, дайджест растра у canvas, null у tainted', () => {
  assert.equal(imageIdentity(element({ src: 'https://a.example/c.png?1' }).node), 'https://a.example/c.png?1');
  let raster = `${PNG}A`;
  const canvas = element({ canvas: true, toDataURL: () => raster }).node;
  const before = imageIdentity(canvas);
  assert.equal(imageIdentity(canvas), before);
  raster = `${PNG}B`;
  assert.notEqual(imageIdentity(canvas), before);
  assert.equal(imageIdentity(element({ canvas: true, toDataURL: tainted }).node), null);
});

test('картинка перекрыта, если в её центре другой элемент', () => {
  const other = { contains: () => false };
  const parent = { contains: () => true };
  for (const [name, options, covered] of [
    ['сама картинка', {}, false],
    ['центр за краем экрана', { hit: () => null }, false],
    ['оверлей', { hit: () => other }, true],
    ['псевдоэлемент предка поверх картинки', { hit: () => parent }, true],
    ['картинка прозрачна для мыши', { hit: () => parent, pointerEvents: 'none' }, false],
    ['оверлей над прозрачной для мыши', { hit: () => other, pointerEvents: 'none' }, true],
  ]) {
    const points = [];
    const hit = options.hit ?? (node => node);
    const { node } = element({ src: 'https://a.example/c.png', ...options, hit: (self, ...xy) => { points.push(xy); return hit(self); } });
    assert.equal(measureImage(node).covered, covered, name);
    assert.deepEqual(points, [[110, 55]], 'смотрим в центр');
  }
});
