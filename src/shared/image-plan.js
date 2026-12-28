// Чистые функции плана нормализации (SPEC §9.3): ни canvas, ни DOM, проверяются в Node.
import { IMAGE, LIMITS } from './constants.js';

const BASE64_GROUP = { BYTES: 3, CHARS: 4 };

/** Лимит сервиса — на тело запроса, а в нём base64: сырых байтов влезает на треть меньше. */
export function fitsBody(byteLength) {
  const encoded = Math.ceil(byteLength / BASE64_GROUP.BYTES) * BASE64_GROUP.CHARS;
  return encoded + IMAGE.BODY_OVERHEAD_BYTES <= LIMITS.BODY_MAX_BYTES;
}

/** Размер до создания Blob. %HH задаёт один байт, в том числе вне UTF-8. */
export function dataUriBytes(dataUrl) {
  const comma = dataUrl.indexOf(',');
  const base64 = /; *base64 *$/i.test(dataUrl.slice(0, comma));
  const fragment = dataUrl.indexOf('#', comma);
  const body = dataUrl.slice(comma + 1, fragment < 0 ? undefined : fragment);
  if (base64 && !/[% \t\n\f\r]/.test(body)) {
    const padding = body.endsWith('==') ? 2 : Number(body.endsWith('='));
    return Math.floor((body.length - padding) * BASE64_GROUP.BYTES / BASE64_GROUP.CHARS);
  }
  let length = 0;
  for (let i = 0; i < body.length; i += 1) {
    let code = body.codePointAt(i);
    if (body[i] === '%' && /^[\da-f]{2}$/i.test(body.slice(i + 1, i + 3))) {
      code = Number.parseInt(body.slice(i + 1, i + 3), 16);
      i += 2;
      if (!base64) {
        length += 1;
        continue;
      }
    } else if (code > 0xffff) i += 1;
    if (base64) {
      if (!/[= \t\n\f\r]/.test(String.fromCodePoint(code))) length += 1;
    } else {
      length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
  }
  return base64 ? Math.floor(length * BASE64_GROUP.BYTES / BASE64_GROUP.CHARS) : length;
}

/**
 * Следующий шаг сжатия. `byteLength` — размер JPEG, полученного на шаге `iterations`
 * (0 — ещё не кодировали). null — лимит итераций исчерпан или размеров нет.
 */
export function planDownscale({ width, height, byteLength = 0, iterations = 0 }) {
  if (!(width > 0 && height > 0)) return null;
  const step = fitsBody(byteLength) ? iterations : iterations + 1;
  if (step > IMAGE.MAX_ITERATIONS) return null;
  const fit = Math.min(1, LIMITS.IMAGE_MAX_SIDE / width, LIMITS.IMAGE_MAX_SIDE / height,
    Math.sqrt(LIMITS.IMAGE_MAX_PIXELS / (width * height)));
  const scale = fit * IMAGE.SHRINK_FACTOR ** step;
  // floor, а не round: округление вверх перескочило бы лимит пикселей.
  const side = value => Math.max(1, Math.floor(value * scale));
  return { scale, quality: IMAGE.QUALITY, iterations: step, width: side(width), height: side(height) };
}

/** Гоняет план через encode(plan) → { size }. null — не влезло и после последней итерации. */
export async function fitImage({ width, height }, encode) {
  let plan = planDownscale({ width, height });
  while (plan) {
    const encoded = await encode(plan);
    if (fitsBody(encoded.size)) return encoded;
    plan = planDownscale({ width, height, byteLength: encoded.size, iterations: plan.iterations });
  }
  return null;
}

/**
 * Параметры createImageBitmap для исходника размера size: undefined — декодировать как есть,
 * null — растр слишком велик, декодировать нельзя.
 */
export function decodeOptions(size) {
  if (size.width * size.height > LIMITS.IMAGE_SOURCE_MAX_PIXELS) return null;
  const { scale, width, height } = planDownscale(size);
  return scale === 1 ? undefined : { resizeWidth: width, resizeHeight: height, resizeQuality: IMAGE.RESIZE_QUALITY };
}

const edges = ({ x, y, width, height } = {}) => [x, y, x + width, y + height];

/**
 * Картинка стоит там же: сдвиг каждого края меряем в пикселях снимка, допуск тот же, что у кропа.
 * Именно края: сдвиг и рост по полпикселя порознь в допуске, а вместе уводят дальний край на два.
 */
export function sameGeometry(a, b) {
  const before = edges(a.rect);
  return a.dpr === b.dpr && edges(b.rect)
    .every((edge, at) => Math.abs(edge - before[at]) * a.dpr <= LIMITS.CROP_TOLERANCE_PX);
}

/**
 * Прямоугольник элемента (CSS px) → область снимка вкладки (физические px).
 * null, если элемент виден не целиком: обрезанный текст решать бессмысленно, а
 * соседние пиксели отправлять нельзя.
 */
export function cropArea({ rect, dpr }, bitmap) {
  const values = [rect?.x, rect?.y, rect?.width, rect?.height, dpr];
  if (!values.every(Number.isFinite) || rect.width <= 0 || rect.height <= 0 || dpr <= 0) return null;
  const left = rect.x * dpr;
  const top = rect.y * dpr;
  const right = left + rect.width * dpr;
  const bottom = top + rect.height * dpr;
  const slack = LIMITS.CROP_TOLERANCE_PX;
  if (left < -slack || top < -slack || right > bitmap.width + slack || bottom > bitmap.height + slack) return null;
  const x = Math.max(0, Math.floor(left));
  const y = Math.max(0, Math.floor(top));
  const width = Math.min(bitmap.width, Math.ceil(right)) - x;
  const height = Math.min(bitmap.height, Math.ceil(bottom)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}
