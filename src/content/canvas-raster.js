// Растр канвы: нарисовано ли на ней что-то и та же ли это картинка (SPEC §9.2).
import { LIMITS } from '../shared/constants.js';

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * true — канва залита одним цветом или прозрачна, то есть капчу ещё не нарисовали. Читаем копию:
 * getContext('2d') на самой канве занял бы её контекст, и странице не достался бы webgl.
 * Tainted-канва бросает SecurityError.
 */
export function isBlankCanvas(canvas) {
  const { width, height } = canvas;
  if (!(width > 0 && height > 0)) return true;
  const scale = Math.min(1, LIMITS.CANVAS_SAMPLE_SIDE / Math.max(width, height));
  const copy = canvas.ownerDocument.createElement('canvas');
  copy.width = Math.max(1, Math.round(width * scale));
  copy.height = Math.max(1, Math.round(height * scale));
  const context = copy.getContext('2d', { willReadFrequently: true });
  context.drawImage(canvas, 0, 0, copy.width, copy.height);
  const { data } = context.getImageData(0, 0, copy.width, copy.height);
  const pixels = new Uint32Array(data.buffer, data.byteOffset, data.length / Uint32Array.BYTES_PER_ELEMENT);
  return pixels.every(pixel => pixel === pixels[0]);
}

/** Синхронный дайджест (FNV-1a): crypto.subtle асинхронный и на http-страницах недоступен. */
export function digest(text) {
  let hash = FNV_OFFSET;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME);
  return `${text.length}:${hash >>> 0}`;
}
