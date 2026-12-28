// jsdom считает стили, но не вёрстку: прямоугольники задаёт тест, остальное настоящее.
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { measureImage } from '../../src/content/image-source.js';
import { visibleRect } from '../../src/content/visibility.js';

const PICTURE = [10, 20, 200, 100];

// boxes: селектор → [x, y, ширина, высота, { scale, border, client }]. Прямоугольник экранный, а рамка и
// client — в пикселях самого элемента, до transform: в браузере это разные числа.
function layout(html, boxes = {}) {
  const { document: doc } = new JSDOM(`<body>${html}</body>`).window;
  const image = doc.querySelector('img');
  for (const [selector, [x, y, width, height, own = {}]] of Object.entries({ img: PICTURE, ...boxes })) {
    const node = doc.querySelector(selector);
    node.getBoundingClientRect = () => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height });
    const { scale = 1, border = 0 } = own;
    const [offsetWidth, offsetHeight] = [width / scale, height / scale];
    const [clientWidth, clientHeight] = own.client ?? [offsetWidth - 2 * border, offsetHeight - 2 * border];
    const sizes = { offsetWidth, offsetHeight, clientWidth, clientHeight, clientLeft: border, clientTop: border };
    for (const [key, value] of Object.entries(sizes)) Object.defineProperty(node, key, { value });
    if (scale !== 1) node.style.transform = `scale(${scale})`;
  }
  Object.defineProperty(image, 'naturalWidth', { value: 200 });
  doc.elementFromPoint = () => image; // прозрачную картинку браузер тоже находит
  return image;
}

test('невидимую картинку снимать нечего', () => {
  for (const [name, html] of [
    ['opacity: 0', '<img style="opacity:0">'],
    ['opacity предка', '<div style="opacity:0"><p><img></p></div>'],
    ['opacity перемножается', '<div style="opacity:.3"><p style="opacity:.3"><img></p></div>'],
    ['visibility', '<div style="visibility:hidden"><img></div>'],
    ['display', '<div style="display:none"><img></div>'],
  ]) {
    assert.equal(visibleRect(layout(html)), null, name);
    assert.equal(measureImage(layout(html)), null, name);
  }
  const shown = { rect: { x: 10, y: 20, width: 200, height: 100 }, share: 1 };
  assert.deepEqual(visibleRect(layout('<div style="opacity:.9"><img></div>')), shown);
  assert.deepEqual(visibleRect(layout('<div style="visibility:hidden"><img style="visibility:visible"></div>')), shown);
});

test('предок с overflow: кроп по видимой части, сильно обрезанную не отправляем', () => {
  const div = style => `<div style="${style}"><img></div>`;
  for (const [name, html, boxes, rect, covered] of [
    ['помещается', div('overflow:hidden'), { div: [0, 0, 400, 400] }, [10, 20, 200, 100], false],
    ['срезан волосок', div('overflow:hidden'), { div: [0, 0, 208, 400] }, [10, 20, 198, 100], false],
    ['видна половина', div('overflow:hidden'), { div: [0, 0, 110, 400] }, [10, 20, 100, 100], true],
    ['режет только по y', div('overflow-x:visible;overflow-y:clip'), { div: [0, 0, 50, 70] }, [10, 20, 200, 50], true],
    ['прокрутка', div('overflow:auto'), { div: [0, 0, 400, 60] }, [10, 20, 200, 40], true],
    ['overflow нет', div(''), { div: [0, 0, 50, 50] }, [10, 20, 200, 100], false],
    ['body не режет', '<img>', { body: [0, 0, 50, 50] }, [10, 20, 200, 100], false],
    ['absolute мимо static-предка', '<div style="overflow:hidden"><img style="position:absolute"></div>',
      { div: [0, 0, 50, 50] }, [10, 20, 200, 100], false],
    ['absolute внутри relative', '<div style="overflow:hidden;position:relative"><img style="position:absolute"></div>',
      { div: [0, 0, 110, 400] }, [10, 20, 100, 100], true],
    ['fixed', '<div style="overflow:hidden;position:relative"><img style="position:fixed"></div>',
      { div: [0, 0, 50, 50] }, [10, 20, 200, 100], false],
  ]) {
    const place = measureImage(layout(html, boxes));
    const [x, y, width, height] = rect;
    assert.deepEqual([place.rect, place.covered], [{ x, y, width, height }, covered], name);
  }
  assert.equal(measureImage(layout(div('overflow:hidden'), { div: [500, 500, 10, 10] })), null, 'обрезана целиком');
});

test('transform: обрезка считается в экранных пикселях', () => {
  const div = '<div style="overflow:hidden"><img></div>';
  for (const [name, boxes, rect, covered] of [
    ['уменьшено вдвое, видно 60%', { img: [0, 0, 100, 50], div: [0, 0, 60, 50, { scale: 0.5 }] }, [0, 0, 60, 50], true],
    ['уменьшено, помещается', { img: [0, 0, 100, 50], div: [0, 0, 100, 50, { scale: 0.5 }] }, [0, 0, 100, 50], false],
    ['увеличено вдвое, помещается', { img: [0, 0, 400, 200], div: [0, 0, 400, 200, { scale: 2 }] }, [0, 0, 400, 200], false],
    ['рамка тоже масштабируется', { img: [0, 0, 100, 50], div: [0, 0, 100, 50, { scale: 0.5, border: 20 }] }, [10, 10, 80, 30], true],
    ['полоса прокрутки', { img: [0, 0, 100, 50], div: [0, 0, 100, 50, { scale: 0.5, client: [180, 100] }] }, [0, 0, 90, 50], true],
  ]) {
    const place = measureImage(layout(div, boxes));
    const [x, y, width, height] = rect;
    assert.deepEqual([place.rect, place.covered], [{ x, y, width, height }, covered], name);
  }
});

test('прозрачность и display самого <html> тоже прячут картинку', () => {
  for (const [property, value] of [['opacity', '0'], ['display', 'none']]) {
    const image = layout('<img>');
    image.ownerDocument.documentElement.style[property] = value;
    assert.equal(visibleRect(image), null, property);
    assert.equal(measureImage(image), null, property);
  }
  const both = layout('<div style="opacity:.3"><img></div>');
  both.ownerDocument.documentElement.style.opacity = '.3';
  assert.equal(visibleRect(both), null, 'перемножается с предками');
  const clipped = layout('<img>', { html: [0, 0, 50, 50] });
  clipped.ownerDocument.documentElement.style.overflow = 'hidden';
  assert.equal(visibleRect(clipped).share, 1, 'overflow у html уходит на окно');
});
