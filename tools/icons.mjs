// Иконки расширения: node tools/icons.mjs → src/icons/*.png. Результат лежит в git, сборка
// генератор не зовёт. Рисунок задан в долях стороны, поэтому одинаков для всех размеров.
import { mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { COLOR, encodePng } from './png.mjs';

export const SIZES = [16, 48, 128];
const BACKGROUND = [0x20, 0x4f, 0xa8];
const MARK = [0xff, 0xff, 0xff];
const RADIUS = 0.2; // скругление углов
const STROKE = 0.075; // половина толщины галочки
const TICK = [[0.25, 0.53], [0.43, 0.71], [0.76, 0.32]];
const SAMPLES = 8; // сглаживание: 8×8 точек на пиксель
const BYTES_PER_PIXEL = 4;

function inSquare(x, y) {
  const dx = Math.max(RADIUS - x, x - (1 - RADIUS), 0);
  const dy = Math.max(RADIUS - y, y - (1 - RADIUS), 0);
  return dx * dx + dy * dy <= RADIUS * RADIUS;
}

function nearSegment(x, y, [ax, ay], [bx, by]) {
  const [vx, vy] = [bx - ax, by - ay];
  const along = Math.min(1, Math.max(0, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy)));
  const [dx, dy] = [x - ax - along * vx, y - ay - along * vy];
  return dx * dx + dy * dy <= STROKE * STROKE;
}

const inTick = (x, y) => nearSegment(x, y, TICK[0], TICK[1]) || nearSegment(x, y, TICK[1], TICK[2]);

function pixel(size, column, row) {
  let covered = 0;
  let marked = 0;
  for (let i = 0; i < SAMPLES * SAMPLES; i += 1) {
    const x = (column + ((i % SAMPLES) + 0.5) / SAMPLES) / size;
    const y = (row + (Math.floor(i / SAMPLES) + 0.5) / SAMPLES) / size;
    if (!inSquare(x, y)) continue;
    covered += 1;
    if (inTick(x, y)) marked += 1;
  }
  if (!covered) return [0, 0, 0, 0];
  const share = marked / covered;
  return [...BACKGROUND.map((value, at) => Math.round(value + (MARK[at] - value) * share)),
    Math.round((255 * covered) / (SAMPLES * SAMPLES))];
}

/** Строки пикселей с нулевым байтом фильтра: их и сверяет юнит, сжатие у версий Node разное. */
export function iconScanlines(size) {
  const lines = Buffer.alloc(size * (1 + size * BYTES_PER_PIXEL));
  for (let row = 0; row < size; row += 1) {
    const start = row * (1 + size * BYTES_PER_PIXEL) + 1;
    for (let column = 0; column < size; column += 1) {
      lines.set(pixel(size, column, row), start + column * BYTES_PER_PIXEL);
    }
  }
  return lines;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outdir = new URL('../src/icons/', import.meta.url);
  await mkdir(outdir, { recursive: true });
  for (const size of SIZES) {
    await writeFile(new URL(`${size}.png`, outdir), encodePng({
      width: size, height: size, bitDepth: 8, colorType: COLOR.RGBA, scanlines: iconScanlines(size),
    }));
  }
}
