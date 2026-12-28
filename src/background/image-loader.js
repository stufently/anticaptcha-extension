// Байты картинки для image_text (SPEC §9.2–9.3): источник → растр → JPEG в лимитах → base64.
// Ни адрес, ни байты отсюда не логируются и в хранилище не попадают.
import { IMAGE, IMAGE_FETCH, IMAGE_SOURCE, LIMITS, TIMING } from '../shared/constants.js';
import { cropArea, dataUriBytes, decodeOptions, fitImage } from '../shared/image-plan.js';
import { imageSize } from '../shared/image-size.js';
import { REASON } from '../shared/reasons.js';
import { httpOrigin, localImageHost } from '../shared/url.js';
import { createTabCapture } from './tab-capture.js';

const DATA_IMAGE = /^data:image\//i;
const HTTP_URL = /^https?:\/\//i;
const BINARY_CHUNK = 0x8000; // String.fromCharCode(...bytes) ограничен числом аргументов

const ERROR = {
  SOURCE: REASON.IMAGE_SOURCE, FETCH: REASON.IMAGE_FETCH, DECODE: REASON.IMAGE_DECODE,
  TOO_LARGE: REASON.IMAGE_TOO_LARGE, HIDDEN: REASON.IMAGE_HIDDEN, ORIGIN: REASON.IMAGE_ORIGIN,
};

// Причина для пользователя: только фиксированный текст, без адреса картинки.
class ImageError extends Error {}

const rejectAs = message => () => { throw new ImageError(message); };

function render(bitmap, area, { width, height, quality }) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  // В JPEG нет альфы: без подложки прозрачный фон стал бы чёрным вместе с текстом.
  context.fillStyle = IMAGE.BACKGROUND;
  context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, area.x, area.y, area.width, area.height, 0, 0, width, height);
  return canvas.convertToBlob({ type: IMAGE.MIME, quality });
}

async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let at = 0; at < bytes.length; at += BINARY_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(at, at + BINARY_CHUNK));
  }
  return btoa(binary);
}

// Content-Length бывает занижен или отсутствует, поэтому считаем фактические байты.
async function readLimited(response, limit) {
  const reader = response.body?.getReader();
  const chunks = [];
  let total = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      reader.cancel().catch(() => {});
      throw new ImageError(ERROR.FETCH);
    }
    chunks.push(value);
  }
  return chunks;
}

/**
 * Чем качать картинку: 'include' | 'omit', или null — качать нельзя (SPEC §9). page — origin
 * документа виджета из sender браузера. Схема обязана совпасть со схемой страницы.
 */
function credentialsFor(url, page, { image_fetch: mode, image_fetch_origins: listed = [] }) {
  const origin = httpOrigin(url);
  if (!origin || !page || ![IMAGE_FETCH.SAME_ORIGIN, IMAGE_FETCH.ALLOWLIST].includes(mode)) return null;
  const image = new URL(origin);
  if (localImageHost(image.hostname)) return null;
  // Код капчи сайт держит в сессии: без cookie ответ относился бы к чужой картинке.
  if (origin === page) return 'include';
  const allowed = mode === IMAGE_FETCH.ALLOWLIST && listed.includes(origin)
    && image.protocol === new URL(page).protocol;
  return allowed ? 'omit' : null;
}

export function createImageLoader({
  tabs, windows, getConfig, fetchImpl = (...args) => fetch(...args),
  decode = (blob, options) => createImageBitmap(blob, options), encode = render,
}) {
  // data-URI разбирает сам fetch: сетевого запроса при этом нет.
  const fromDataUrl = dataUrl => fetchImpl(dataUrl).then(response => response.blob());
  const capture = createTabCapture({ tabs, windows, fail: message => new ImageError(message) });

  async function download(url, { origin: page, signal }) {
    const credentials = credentialsFor(url, page, await getConfig());
    if (!credentials) throw new ImageError(ERROR.ORIGIN);
    signal?.throwIfAborted();
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal?.addEventListener('abort', stop, { signal: controller.signal });
    const timer = setTimeout(stop, TIMING.REQUEST_TIMEOUT_MS);
    try {
      // redirect: 'manual' скрывает Location (opaqueredirect), и проверить цель перехода нечем.
      const response = await fetchImpl(url, { credentials, redirect: 'error', signal: controller.signal });
      if (!response.ok || Number(response.headers.get('content-length')) > LIMITS.IMAGE_FETCH_MAX_BYTES) {
        throw new ImageError(ERROR.FETCH);
      }
      const chunks = await readLimited(response, LIMITS.IMAGE_FETCH_MAX_BYTES);
      // Content-Type не проверяем: сайты путают его, а не-картинку отсеет декодирование.
      return new Blob(chunks, { type: response.headers.get('content-type') ?? '' });
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  // area — прямоугольник картинки на снимке; у остальных источников картинка и есть весь растр.
  async function bytesOf(source, tab) {
    if (source?.kind === IMAGE_SOURCE.DATA && DATA_IMAGE.test(source.dataUrl)) {
      // До разбора: Blob и строка одновременно занимают вдвое больше.
      if (dataUriBytes(source.dataUrl) > LIMITS.IMAGE_FETCH_MAX_BYTES) throw new ImageError(ERROR.TOO_LARGE);
      return { blob: await fromDataUrl(source.dataUrl).catch(rejectAs(ERROR.DECODE)) };
    }
    if (source?.kind === IMAGE_SOURCE.URL && HTTP_URL.test(source.url)) {
      return { blob: await download(source.url, tab).catch(error => {
        throw error instanceof ImageError ? error : new ImageError(ERROR.FETCH);
      }) };
    }
    if (source?.kind === IMAGE_SOURCE.CAPTURE) {
      const { dataUrl, area } = await capture(source, tab);
      return { blob: await fromDataUrl(dataUrl), area };
    }
    throw new ImageError(ERROR.SOURCE);
  }

  // Чужой файл: размеры берём из заголовка, пока растра ещё нет. Незнакомый формат не декодируем —
  // его размер неизвестен, и останется снимок вкладки.
  async function decodeLimited(blob) {
    const size = imageSize(await blob.slice(0, LIMITS.IMAGE_HEADER_BYTES).arrayBuffer());
    if (!size) throw new ImageError(ERROR.DECODE);
    const options = decodeOptions(size);
    if (options === null) throw new ImageError(ERROR.TOO_LARGE);
    return decode(blob, options);
  }

  async function normalize({ blob, area: shown }) {
    // Снимок сделал сам браузер, и координаты кропа — в его пикселях: уменьшать нельзя.
    const bitmap = await (shown ? decode(blob) : decodeLimited(blob)).catch(error => {
      throw error instanceof ImageError ? error : new ImageError(ERROR.DECODE);
    });
    try {
      const area = shown
        ? cropArea(shown, bitmap)
        : { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
      if (!area) throw new ImageError(ERROR.HIDDEN);
      const jpeg = await fitImage(area, plan => encode(bitmap, area, plan));
      if (!jpeg) throw new ImageError(ERROR.TOO_LARGE);
      return await toBase64(jpeg);
    } finally {
      bitmap.close();
    }
  }

  /**
   * tab — { id, frameId, widgetUid, generation, origin, signal }; signal обрывает загрузку, когда страница ушла.
   * needsCapture просит content повторить запрос со снимком: координаты нужны свежие, за время
   * скачивания страницу могли прокрутить.
   */
  return async function loadImage(source, tab) {
    try {
      const bytes = await bytesOf(source, tab);
      tab.signal?.throwIfAborted();
      const image = await normalize(bytes);
      await tabs.get(tab.id); // вкладку закрыли, пока качали, — задача уже никому не нужна
      return { ok: true, image };
    } catch (error) {
      const known = error instanceof ImageError;
      return {
        ok: false,
        error: known ? error.message : ERROR.DECODE,
        needsCapture: [IMAGE_SOURCE.URL, IMAGE_SOURCE.DATA].includes(source?.kind),
      };
    }
  };
}
