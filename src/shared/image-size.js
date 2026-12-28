// Размеры картинки из заголовка файла, без декодирования: сжатый файл в мегабайт разворачивается
// в сотни мегабайт растра, и решать это надо раньше, чем за него возьмётся декодер.

const JPEG = { MARKER: 0xff, SCAN: 0xda, END: 0xd9, SOF_FIRST: 0xc0, SOF_LAST: 0xcf };
// В диапазоне SOF лежат и таблицы: DHT, JPG, DAC — это не кадр.
const JPEG_NOT_FRAME = new Set([0xc4, 0xc8, 0xcc]);
const WEBP_SIDE_MASK = 0x3fff; // 14 бит на сторону в VP8 и VP8L
const BMP_CORE_HEADER = 12;

const ascii = (view, at, length) => {
  let text = '';
  for (let i = at; i < at + length; i += 1) text += String.fromCharCode(view.getUint8(i));
  return text;
};
const uint24 = (view, at) => view.getUint16(at, true) | (view.getUint8(at + 2) << 16);

// Кадр стоит после EXIF и ICC, поэтому идём по сегментам, а не к известному смещению.
function jpeg(view) {
  let at = 2;
  while (view.getUint8(at) === JPEG.MARKER) {
    const marker = view.getUint8(at + 1);
    if (marker === JPEG.MARKER) { // байт-заполнитель перед маркером
      at += 1;
      continue;
    }
    if (marker === JPEG.SCAN || marker === JPEG.END) return null;
    if (marker >= JPEG.SOF_FIRST && marker <= JPEG.SOF_LAST && !JPEG_NOT_FRAME.has(marker)) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    }
    at += 2 + view.getUint16(at + 2);
  }
  return null;
}

function webp(view) {
  switch (ascii(view, 12, 4)) {
    case 'VP8 ':
      return { width: view.getUint16(26, true) & WEBP_SIDE_MASK, height: view.getUint16(28, true) & WEBP_SIDE_MASK };
    case 'VP8L': {
      const bits = view.getUint32(21, true);
      return { width: (bits & WEBP_SIDE_MASK) + 1, height: ((bits >>> 14) & WEBP_SIDE_MASK) + 1 };
    }
    case 'VP8X':
      return { width: uint24(view, 24) + 1, height: uint24(view, 27) + 1 };
    default:
      return null;
  }
}

function bmp(view) {
  return view.getUint32(14, true) === BMP_CORE_HEADER
    ? { width: view.getUint16(18, true), height: view.getUint16(20, true) }
    : { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) }; // минус — строки сверху вниз
}

function read(view) {
  if (view.getUint16(0) === 0xffd8) return jpeg(view);
  if (ascii(view, 0, 2) === 'BM') return bmp(view);
  if (ascii(view, 0, 4) === 'GIF8') return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  if (ascii(view, 1, 3) === 'PNG' && ascii(view, 12, 4) === 'IHDR') {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (ascii(view, 0, 4) === 'RIFF' && ascii(view, 8, 4) === 'WEBP') return webp(view);
  return null;
}

/** buffer — начало файла. null — формат незнаком, файл обрезан или размеров в нём нет. */
export function imageSize(buffer) {
  try {
    const size = read(new DataView(buffer));
    return size && size.width > 0 && size.height > 0 ? size : null;
  } catch (error) {
    if (error instanceof RangeError) return null; // заголовок кончился раньше размеров
    throw error;
  }
}
