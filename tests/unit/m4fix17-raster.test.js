// Чем стенд отличает снимок вкладки от файла и одну картинку от другой. Декодирует JPEG в живом прогоне
// браузер; здесь — всё остальное: образцы, фикстуры, их разметка и выбор пикселей.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { JSDOM } from 'jsdom';
import { captchaPng } from '../../tools/captcha-png.mjs';
import { PAPER, PICTURE, rasterProblems, samplePixels } from '../e2e/raster.mjs';

const fixture = name => readFileSync(new URL(`../../fixtures/${name}`, import.meta.url));

// Чтение серого PNG по спецификации, без кода генератора: блоки, длина каждой строки и сами пиксели.
function decodePng(png) {
  const blocks = {};
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    blocks[png.toString('latin1', at + 4, at + 8)] = png.subarray(at + 8, at + 8 + png.readUInt32BE(at));
  }
  const [width, height] = [blocks.IHDR.readUInt32BE(0), blocks.IHDR.readUInt32BE(4)];
  const [depth, color] = [blocks.IHDR[8], blocks.IHDR[9]];
  assert.ok([1, 8].includes(depth) && color === 0, 'серый, 1 или 8 бит на пиксель');
  const rows = inflateSync(blocks.IDAT);
  const stride = 1 + Math.ceil(width * depth / 8);
  assert.equal(rows.length, stride * height, 'строк и байтов в них ровно столько, сколько заявлено');
  for (let y = 0; y < height; y += 1) assert.equal(rows[y * stride], 0, 'строки без фильтра');
  const black = (x, y) => (depth === 8 ? rows[y * stride + 1 + x] < 128
    : ((rows[y * stride + 1 + Math.floor(x / 8)] >> (7 - (x % 8))) & 1) === 0);
  return { width, height, black };
}

test('PNG любой допустимой стороны читается, а негодная сторона — ошибка', () => {
  for (const side of [27, 32, 135, 200]) { // 27 и 135 на 8 не делятся
    const { width, height, black } = decodePng(captchaPng(side));
    assert.deepEqual([width, height], [side, side]);
    const cell = side / 27;
    const at = (column, row) => black(Math.floor((column + 0.5) * cell), Math.floor(side / 2 + (row - 3) * cell));
    // Верх A, её левый угол, нижняя перекладина 2 и поле справа от неё.
    assert.deepEqual([at(3, 0), at(2, 0), at(24, 6), at(26, 6)], [true, false, true, false], String(side));
  }
  for (const side of [0, -27, 26, 27.5, 10_001, Number.NaN, Infinity, '100', undefined]) {
    assert.throws(() => captchaPng(side), RangeError, String(side));
  }
});

// Буквы на SVG — прямоугольники последнего path.
function fromSvg(text) {
  const [, cells] = / d='([^']+)'[^']*$/.exec(text.slice(0, text.lastIndexOf('/')));
  const rects = [...cells.matchAll(/M(\d+) (\d+)h(\d+)v(\d+)/g)].map(match => match.slice(1).map(Number));
  assert.ok(rects.length > 20, 'буквы найдены');
  return { width: 200, height: 70,
    black: (x, y) => rects.some(([left, top, w, h]) => x >= left && x < left + w && y >= top && y < top + h) };
}
const FILE = decodePng(fixture('image-text.png'));
const pageOf = name => new JSDOM(fixture(name).toString(), { url: 'http://example.com/' }).window;
const imageOf = ({ document }) => document.querySelector('img[alt="captcha"]');
const dataUri = () => fromSvg(decodeURIComponent(imageOf(pageOf('image-text.html')).src));

/** Что вернул бы samplePixels, будь на картинке этот растр с такими цветами букв и бумаги. */
const colorsOf = ({ width, height, black }, { cells }, [ink, paper] = [[0, 0, 0], PAPER.WHITE]) =>
  cells.map(({ x, y }) => (black(Math.floor(x * width), Math.floor(y * height)) ? ink : paper));

test('образцы стенда совпадают с нарисованным в фикстурах', () => {
  for (const [name, raster, picture] of [
    ['image-text.png', FILE, PICTURE.FILE],
    ['image-text.svg', fromSvg(fixture('image-text.svg').toString()), PICTURE.FILE],
    ['image-text.html', dataUri(), PICTURE.DATA_URI],
    ['image-text-5000.png', decodePng(captchaPng(2000)), PICTURE.HUGE],
  ]) assert.deepEqual(rasterProblems(colorsOf(raster, picture), picture), [], name);
});

test('чужая картинка того же размера и файл вместо снимка не проходят', () => {
  assert.match(rasterProblems(colorsOf(dataUri(), PICTURE.FILE), PICTURE.FILE).join(), /^знаки не те/);
  for (const shot of [PICTURE.SHOT_ONCE, PICTURE.SHOT_SVG]) {
    assert.match(rasterProblems(colorsOf(FILE, shot), shot).join(), /^цвет бумаги 255,255,255/);
  }
});

test('страницы со снимком: размер, прозрачность и цвет формы дают ту бумагу, которую ждёт стенд', () => {
  for (const [name, picture, shown] of [
    ['image-text-once.html', PICTURE.SHOT_ONCE, [FILE.width, FILE.height]], // не растянут, значит и не сглажен
    ['image-text-svg.html', PICTURE.SHOT_SVG, [300, 105]],
  ]) {
    const window = pageOf(name);
    const image = imageOf(window);
    assert.deepEqual([image.width, image.height], shown, name);
    const alpha = Number(window.getComputedStyle(image).opacity);
    const under = window.getComputedStyle(image.closest('form')).backgroundColor.match(/\d+/g).map(Number);
    const mix = value => under.map(channel => Math.round(value * alpha + channel * (1 - alpha)));
    assert.deepEqual(rasterProblems(colorsOf(FILE, picture, [mix(0), mix(255)]), picture), [], name);
  }
});

test('пиксели берутся из нужных точек картинки', async () => {
  const { width, height, black } = FILE;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let at = 0; at < width * height; at += 1) {
    data.fill(black(at % width, Math.floor(at / width)) ? 0 : 255, at * 4, at * 4 + 4);
  }
  class OffscreenCanvas { getContext() { return { drawImage() {}, getImageData: () => ({ data }) }; } }
  // Отдельный контекст: функция уходит в браузер текстом и ничего снаружи видеть не должна.
  const browser = createContext({ atob, Blob, OffscreenCanvas, createImageBitmap: async () => ({ width, height }) });
  const sample = runInContext(`(${samplePixels})`, browser);
  assert.deepEqual(rasterProblems(await sample({ base64: '', points: PICTURE.FILE.cells }), PICTURE.FILE), []);
});
