// Что нарисовано на отправленной картинке. Размер и счётчик снимков происхождение растра не доказывают:
// расширение могло снять вкладку, выбросить снимок и отправить другие байты. Доказывают два признака:
//  — знаки фикстуры на своих местах: это та самая картинка;
//  — цвет бумаги. В файле она белая. На страницах, где ждём снимок, картинка чуть прозрачна и лежит
//    на цветной форме, поэтому оттенок есть только у того, что отрисовал браузер.
// JPEG декодирует браузер (samplePixels), решение принимает чистая функция rasterProblems.

const GLYPHS = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
};
const PITCH = 6; // клеток от начала знака до начала следующего
// Доли сторон: x и y левого верхнего угла текста и шаг клетки.
const LAYOUT = {
  FILE: { x: 20 / 200, y: 10 / 70, stepX: 7 / 200, stepY: 7 / 70 }, // fixtures/image-text.{png,svg}
  SQUARE: { x: 2 / 27, y: 10 / 27, stepX: 1 / 27, stepY: 1 / 27 }, // tools/captcha-png.mjs
};
export const PAPER = {
  WHITE: [255, 255, 255],
  // image-text-once.html и image-text-svg.html: opacity 0.9 на форме #0060ff и #ff6000.
  BLUE: [230, 239, 255],
  ORANGE: [255, 239, 230],
};
const PAPER_TOLERANCE = 8; // JPEG и округление; между оттенками и белым — не меньше 16 в двух каналах
const DARK = 128;

/** Центры клеток текста в долях сторон картинки. */
function cellsOf(text, layout) {
  return [...text].flatMap((sign, nth) => GLYPHS[sign].flatMap((row, y) => [...row].map((bit, x) => ({
    dark: bit === '1',
    x: layout.x + (nth * PITCH + x + 0.5) * layout.stepX,
    y: layout.y + (y + 0.5) * layout.stepY,
  }))));
}

const picture = (text, layout, paper) => ({ cells: cellsOf(text, layout), paper });
export const PICTURE = {
  FILE: picture('AB12', LAYOUT.FILE, PAPER.WHITE),
  DATA_URI: picture('7E4H', LAYOUT.FILE, PAPER.WHITE),
  HUGE: picture('AB12', LAYOUT.SQUARE, PAPER.WHITE),
  SHOT_ONCE: picture('AB12', LAYOUT.FILE, PAPER.BLUE),
  SHOT_SVG: picture('AB12', LAYOUT.FILE, PAPER.ORANGE),
};

/** Исполняется в браузере: цвета [r, g, b] картинки в точках, заданных долями сторон. */
export async function samplePixels({ base64, points }) {
  const { atob, createImageBitmap, Blob, OffscreenCanvas } = globalThis;
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  const { width, height } = bitmap;
  const context = new OffscreenCanvas(width, height).getContext('2d');
  context.drawImage(bitmap, 0, 0);
  const { data } = context.getImageData(0, 0, width, height);
  return points.map(({ x, y }) => {
    const at = (Math.floor(y * height) * width + Math.floor(x * width)) * 4;
    return [data[at], data[at + 1], data[at + 2]];
  });
}

const luma = ([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b;
const mean = values => Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);

/** colors — ответ samplePixels по picture.cells. Пусто — картинка та и бумага нужного цвета. */
export function rasterProblems(colors, { cells, paper }) {
  const found = [];
  const wrong = cells.filter(({ dark }, index) => (luma(colors[index]) < DARK) !== dark).length;
  if (wrong) found.push(`знаки не те: не совпало клеток ${wrong} из ${cells.length}`);
  const light = colors.filter((_color, index) => !cells[index].dark);
  const seen = paper.map((_value, channel) => mean(light.map(color => color[channel])));
  if (seen.some((value, channel) => Math.abs(value - paper[channel]) > PAPER_TOLERANCE)) {
    found.push(`цвет бумаги ${seen.join()}, ждали ${paper.join()}`);
  }
  return found;
}
