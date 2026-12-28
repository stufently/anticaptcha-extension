// Картинка, ушедшая в сервис: сами байты и размер из заголовка. Что на ней, проверяет raster.mjs.
const MARKER = 0xff;
const START = [MARKER, 0xd8];
const NOT_FRAME = new Set([0xc4, 0xc8, 0xcc]); // DHT, JPG, DAC лежат в диапазоне SOF
const isFrame = code => code >= 0xc0 && code <= 0xcf && !NOT_FRAME.has(code);

export function jpegSize(bytes) {
  if (bytes[0] !== START[0] || bytes[1] !== START[1]) return null;
  for (let at = 2; at + 9 <= bytes.length && bytes[at] === MARKER;) {
    if (isFrame(bytes[at + 1])) return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
}

/** Тело POST задачи → { size, base64 } или null, если картинки в нём нет или это не JPEG. */
export function sentImage(body) {
  try {
    const { image } = JSON.parse(body).input_data;
    const size = jpegSize(Buffer.from(image, 'base64'));
    return size && { size, base64: image };
  } catch {
    return null;
  }
}
