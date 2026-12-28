// Что content может отдать фону для image_text (SPEC §9.2). Сети здесь нет.
import { IMAGE_SOURCE, LIMITS, TIMING } from '../shared/constants.js';
import { dataUriBytes, planDownscale } from '../shared/image-plan.js';
import { digest, isBlankCanvas } from './canvas-raster.js';
import { visibleRect } from './visibility.js';

const DATA_URI = /^data:/i;
const HTTP_URL = /^https?:/i;
// Растровый data-URI фон декодирует сам; SVG в service worker не декодируется.
const RASTER_DATA_URI = /^data:image\/(png|jpe?g|gif|webp|bmp|avif)[;,]/i;
const RASTERIZED_MIME = 'image/png';
const DRAW = 'draw'; // рисуем на странице: SVG, blob:, <canvas>, слишком длинный data-URI

const isCanvas = element => element.localName === 'canvas';

const imageAddress = element => (isCanvas(element) ? '' : element.currentSrc || element.src || '');

// Растр не больше лимитов сервиса: PNG огромной канвы занял бы память ещё до сжатия. Tainted
// бросает SecurityError; null — рисовать нечего.
function raster(element) {
  const [width, height] = isCanvas(element)
    ? [element.width, element.height] : [element.naturalWidth, element.naturalHeight];
  const plan = planDownscale({ width, height });
  if (!plan) return null;
  if (isCanvas(element) && plan.width === width && plan.height === height) return element.toDataURL(RASTERIZED_MIME);
  const canvas = element.ownerDocument.createElement('canvas');
  canvas.width = plan.width;
  canvas.height = plan.height;
  canvas.getContext('2d').drawImage(element, 0, 0, plan.width, plan.height);
  return canvas.toDataURL(RASTERIZED_MIME);
}

// null — читать нельзя: canvas tainted (SecurityError) или не кодируется ("data:,").
function rasterize(element) {
  try {
    const dataUrl = raster(element);
    return RASTER_DATA_URI.test(dataUrl) ? dataUrl : null;
  } catch {
    return null;
  }
}

/**
 * Признак «та же картинка»: у <img> — адрес, у <canvas> — дайджест растра. Меняется — значит,
 * капчу обновили. null — проверить нельзя (tainted canvas): авто-сабмит тогда запрещён.
 */
export function imageIdentity(element) {
  if (!isCanvas(element)) return imageAddress(element);
  const dataUrl = rasterize(element);
  return dataUrl && digest(dataUrl);
}

export function sourceKind(element) {
  const address = imageAddress(element);
  if (HTTP_URL.test(address)) return IMAGE_SOURCE.URL;
  if (DATA_URI.test(address) && RASTER_DATA_URI.test(address)
    && dataUriBytes(address) <= LIMITS.IMAGE_FETCH_MAX_BYTES) return IMAGE_SOURCE.DATA;
  return DRAW;
}

// Канва появляется в разметке раньше, чем скрипт страницы рисует на ней капчу.
async function drawn(canvas) {
  const deadline = Date.now() + TIMING.IMAGE_LOAD_MS;
  while (isBlankCanvas(canvas)) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, TIMING.CANVAS_POLL_MS));
  }
  return true;
}

function loaded(image) {
  if (isCanvas(image) || image.naturalWidth > 0) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      image.removeEventListener('load', finish);
      resolve();
    };
    const timer = setTimeout(finish, TIMING.IMAGE_LOAD_MS);
    image.addEventListener('load', finish);
  });
}

// В центре картинки другой элемент: на снимке был бы он. Центр за краем экрана даёт null —
// выход за край проверяет кроп. Предок — тоже перекрытие (его ::after поверх картинки), кроме
// картинки с pointer-events: none: сквозь неё предок виден elementFromPoint всегда.
function isCovered(element, { x, y, width, height }) {
  const { ownerDocument: doc } = element;
  const hit = doc.elementFromPoint(x + width / 2, y + height / 2);
  if (!hit || hit === element) return false;
  return !(hit.contains(element) && doc.defaultView.getComputedStyle(element).pointerEvents === 'none');
}

/**
 * Место видимой части картинки на экране для снимка вкладки или null, если снимать нечего.
 * covered — картинку заслоняет другой элемент или заметно обрезает предок.
 */
export function measureImage(element) {
  // Битая картинка — на снимке был бы значок-заглушка.
  if (!isCanvas(element) && !(element.naturalWidth > 0)) return null;
  const visible = visibleRect(element);
  if (!visible) return null;
  const { rect, share } = visible;
  return { rect, dpr: element.ownerDocument.defaultView.devicePixelRatio,
    covered: share < LIMITS.MIN_VISIBLE_SHARE || isCovered(element, rect) };
}

// identity относится к тем же байтам, что уходят в source: второе чтение канвы застало бы уже
// другой растр, и ответ приписали бы новой картинке.
const fromData = (element, dataUrl) => ({ source: { kind: IMAGE_SOURCE.DATA, dataUrl },
  identity: isCanvas(element) ? digest(dataUrl) : imageAddress(element) });

function fromCapture(element) {
  const identity = imageIdentity(element);
  const place = measureImage(element);
  return place && { source: { kind: IMAGE_SOURCE.CAPTURE, ...place }, identity };
}

// Пустую канву не отправляем и снимком. Tainted прочитать нельзя, остаётся только снимок.
async function readCanvas(canvas) {
  try {
    if (!await drawn(canvas)) return null;
  } catch {
    return fromCapture(canvas);
  }
  const dataUrl = rasterize(canvas);
  return dataUrl ? fromData(canvas, dataUrl) : fromCapture(canvas);
}

/**
 * { source, identity } или null, если картинки нет. source — источник для фона (CONTRACT §2.4),
 * identity — признак именно этой картинки. capture — только снимок вкладки.
 */
export async function readImage(element, { capture = false } = {}) {
  if (isCanvas(element) && !capture) return readCanvas(element);
  if (capture || !imageAddress(element)) await loaded(element); // адрес могли ещё не поставить
  if (capture) return fromCapture(element);
  const kind = sourceKind(element);
  const address = imageAddress(element);
  if (kind === IMAGE_SOURCE.URL) return { source: { kind, url: address }, identity: address };
  if (kind === IMAGE_SOURCE.DATA) return fromData(element, address);
  await loaded(element);
  const dataUrl = rasterize(element);
  return dataUrl ? fromData(element, dataUrl) : fromCapture(element);
}
