// Квадратный PNG с текстом AB12 любого размера: настоящая картинка сверх лимитов сервиса, которую
// незачем хранить в репозитории. Результат зависит только от стороны.
import { COLOR, encodePng } from './png.mjs';

const BIT_DEPTH = 1; // чёрно-белая: 5000×5000 — это 3 МБ до сжатия, а не 25
// Те же блоки 5×7, что в fixtures/image-text.svg.
const GLYPHS = [
  ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
];
const GLYPH = { WIDTH: 5, HEIGHT: 7, PITCH: 6 };
const MARGIN = 2; // клеток слева и справа от текста

// Строка пикселей: байт фильтра и по биту на пиксель, 1 — белый.
function scanline(side, cell, row) {
  const line = Buffer.alloc(1 + Math.ceil(side / 8), 0xff);
  line[0] = 0;
  if (row < 0 || row >= GLYPH.HEIGHT) return line;
  for (let x = 0; x < side; x += 1) {
    const column = Math.floor(x / cell) - MARGIN;
    const glyph = GLYPHS[Math.floor(column / GLYPH.PITCH)];
    if (glyph?.[row][column % GLYPH.PITCH] === '1') line[1 + (x >> 3)] &= ~(0x80 >> (x & 7));
  }
  return line;
}

const cells = GLYPHS.length * GLYPH.PITCH - 1 + 2 * MARGIN;
// Меньше пикселя на клетку — текст пропадает; больше — сотни мегабайт строк в памяти.
export const SIDE = { MIN: cells, MAX: 10_000 };

export function captchaPng(side) {
  if (!Number.isInteger(side) || side < SIDE.MIN || side > SIDE.MAX) {
    throw new RangeError(`side: целое от ${SIDE.MIN} до ${SIDE.MAX}`);
  }
  const cell = side / cells;
  const top = (side - GLYPH.HEIGHT * cell) / 2;
  const cache = new Map(); // строк много, разных — восемь
  const lines = [];
  for (let y = 0; y < side; y += 1) {
    const row = Math.min(GLYPH.HEIGHT, Math.max(-1, Math.floor((y - top) / cell)));
    if (!cache.has(row)) cache.set(row, scanline(side, cell, row));
    lines.push(cache.get(row));
  }
  return encodePng({
    width: side, height: side, bitDepth: BIT_DEPTH, colorType: COLOR.GRAY, scanlines: Buffer.concat(lines),
  });
}
