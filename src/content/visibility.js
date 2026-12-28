// Что от элемента действительно видно на экране (SPEC §9.2): elementFromPoint находит и прозрачную
// картинку, и ту, от которой родитель с overflow оставил полоску.
import { LIMITS } from '../shared/constants.js';

const CLIPPING = new Set(['hidden', 'clip', 'scroll', 'auto']);
const HIDDEN = new Set(['hidden', 'collapse']);

const opacityOf = ({ opacity }) => {
  const value = Number.parseFloat(opacity);
  return Number.isNaN(value) ? 1 : value;
};

const intersect = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });

// client* и offset* не знают о transform, прямоугольник на экране — знает: их отношение и есть
// масштаб, вместе с масштабом всех предков. У SVG offset* нет.
const scaleOf = (shown, own) => (own > 0 ? shown / own : 1);

// Обрезает padding-box, то есть рамка в видимую область не входит. По оси без overflow — не режет.
function clipBox(node, { overflowX, overflowY }) {
  const { left, top, width, height } = node.getBoundingClientRect();
  const scaleX = scaleOf(width, node.offsetWidth);
  const scaleY = scaleOf(height, node.offsetHeight);
  const x = left + node.clientLeft * scaleX;
  const y = top + node.clientTop * scaleY;
  const byX = CLIPPING.has(overflowX);
  const byY = CLIPPING.has(overflowY);
  return { left: byX ? x : -Infinity, right: byX ? x + node.clientWidth * scaleX : Infinity,
    top: byY ? y : -Infinity, bottom: byY ? y + node.clientHeight * scaleY : Infinity };
}

/**
 * { rect, share }: видимый прямоугольник в CSS-пикселях и его доля от всей картинки; null — не
 * видно ничего. Край экрана здесь не учитываем: на нём своя причина отказа (cropArea).
 */
export function visibleRect(element) {
  const { x, y, width, height } = element.getBoundingClientRect();
  if (!(width > 0 && height > 0)) return null;
  const { body, documentElement: root, defaultView: view } = element.ownerDocument;
  const own = view.getComputedStyle(element);
  if (HIDDEN.has(own.visibility)) return null; // visibility наследуется, у предков не проверяем
  let area = { left: x, top: y, right: x + width, bottom: y + height };
  let opacity = 1;
  let { position } = own;
  for (let node = element; node; node = node.parentElement) {
    const style = node === element ? own : view.getComputedStyle(node);
    opacity *= opacityOf(style);
    if (style.display === 'none' || opacity < LIMITS.MIN_OPACITY) return null;
    // overflow у html и body уходит на окно. fixed и absolute вырываются из-под предков, которые не
    // служат им точкой отсчёта.
    if (node === element || node === body || node === root || position === 'fixed'
      || (position === 'absolute' && style.position === 'static')) continue;
    if (CLIPPING.has(style.overflowX) || CLIPPING.has(style.overflowY)) area = intersect(area, clipBox(node, style));
    position = style.position;
  }
  const rect = { x: area.left, y: area.top, width: area.right - area.left, height: area.bottom - area.top };
  if (!(rect.width > 0 && rect.height > 0)) return null;
  return { rect, share: (rect.width * rect.height) / (width * height) };
}
