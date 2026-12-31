// Текстовая капча: image_text и canvas (SPEC §9).
import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMING } from '../../src/shared/constants.js';
import {
  settle, PICTURE, CODE, TEXT_FORM, loadText, countAttempts, rescan,
} from './content-page.js';

test('image_text: источник уходит фону, текст — в поле с событиями, форма — один раз', async () => {
  const ctx = await loadText();
  const { payload } = ctx.detections()[0];
  assert.equal(payload.type, 'image_text');
  assert.deepEqual(payload.image, { kind: 'url', url: 'https://page.example/captcha.php?sid=1' });
  assert.equal(ctx.state(), 'queued');
  const events = [];
  for (const type of ['input', 'change']) ctx.win.document.addEventListener(type, () => events.push(type));
  await ctx.answer();
  assert.equal(ctx.field.value, 'AB12');
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(ctx.submits.length, 1);
  assert.deepEqual(ctx.sent.filter(m => ['inject-result', 'submitted'].includes(m.type)).map(m => [m.type, m.payload.state]),
    [['inject-result', 'injected'], ['submitted', 'injected']]);
  await ctx.pass();
  assert.equal(ctx.state(), 'solved');
  assert.equal(ctx.commands.some(command => command.action === 'inject'), false, 'мост провайдеров не участвует');
});

test('image_text: сабмит только у формы с кнопкой, без поиска и платёжных полей', async () => {
  for (const [name, body] of [
    ['нет формы', `<div>${PICTURE}${CODE}</div>`],
    ['нет кнопки', `<form>${PICTURE}${CODE}</form>`],
    ['кнопка выключена', `<form>${PICTURE}${CODE}<button type="submit" disabled>go</button></form>`],
    ['поиск в той же форме', `<form><input type="search" name="find">${PICTURE}${CODE}<button type="submit">go</button></form>`],
    ['поиск привязан атрибутом form', `<input type="search" name="find" form="f"><form id="f">${PICTURE}${CODE}<button type="submit">go</button></form>`],
    ['поисковое q рядом с code', `<form><input type="text" name="q">${PICTURE}${CODE}<button type="submit">go</button></form>`],
    ['cvv снаружи, привязан атрибутом form', `<input name="cvv" form="f"><form id="f">${PICTURE}${CODE}<button type="submit">go</button></form>`],
    ['картинка вне формы',`<div>${PICTURE}<form>${CODE}<button type="submit">go</button></form></div>`],
    ['поле отдано другой форме', `<form>${PICTURE}<input type="text" name="code" form="other"><button type="submit">go</button></form><form id="other"></form>`],
    ['платёжные поля', `<form><input name="cardnumber">${PICTURE}${CODE}<button type="submit">go</button></form>`],
  ]) {
    const ctx = await loadText(body);
    await ctx.answer();
    assert.equal(ctx.field.value, 'AB12', name);
    assert.deepEqual([ctx.submits.length, ctx.state()], [0, 'injected'], name);
  }
});

test('image_text: картинка и поле в одной форме — сабмит явной кнопкой, а не «обновить»', async () => {
  const ctx = await loadText(`<form>${PICTURE}<button>↻</button>${CODE}<button type="submit" id="alien" form="other">x</button>
    <button type="submit" id="go">go</button></form><form id="other"></form>`);
  await ctx.answer();
  assert.deepEqual(ctx.submits.map(button => button.id), ['go']);
});

test('image_text: ответ не вписывается, если поле, картинка или тип поля изменились', async () => {
  for (const [name, change, reason] of [
    ['человек ввёл сам', ctx => { ctx.field.value = 'mine'; }, /вручную/],
    ['капчу обновили', ctx => { ctx.seen().src = '/captcha.php?sid=2'; }, /обновилась/],
    ['поле стало поиском', ctx => { ctx.field.id = 'search'; }, /пропало/],
    ['поле удалили', ctx => { ctx.field.remove(); }, /пропало/],
  ]) {
    const ctx = await loadText();
    change(ctx);
    const before = ctx.field.value;
    await ctx.answer();
    assert.equal(ctx.field.value, before, name);
    assert.deepEqual([ctx.state(), ctx.submits.length], ['failed', 0], name);
    assert.match(ctx.error(), reason, name);
    assert.equal(ctx.win.document.documentElement.getAttribute('data-anticaptcha-status'), 'failed', name);
  }
});

test('image_text: правка поля после заполнения и рескан не создают вторую задачу', async () => {
  const ctx = await loadText(TEXT_FORM, { config: { auto_submit: false } });
  await ctx.answer();
  for (const value of ['AB13', '']) {
    ctx.field.value = value;
    ctx.runTimers();
    await ctx.deliver({}, 'resync');
    await settle(20);
    assert.equal(ctx.field.value, value, 'правку человека не затираем');
  }
  assert.equal(ctx.detections().length, 1);
  assert.equal(ctx.state(), 'injected');
});

test('image_text: байты не получены или фон молчит — failed, а не вечный working', async () => {
  for (const [name, reply] of [
    ['отказ фона', () => ({ ok: false, error: 'нет картинки' })],
    ['нет ответа', () => { throw new Error('Could not establish connection'); }],
    ['пустой ответ', () => undefined],
  ]) {
    const ctx = await loadText(TEXT_FORM, { detected: reply });
    assert.equal(ctx.state(), 'failed', name);
    assert.ok(ctx.error(), name);
    assert.equal(ctx.win.document.documentElement.getAttribute('data-anticaptcha-status'), 'failed', name);
  }
});

test('image_text: фон не скачал картинку — content повторяет запрос со снимком', async () => {
  // jsdom не грузит картинки и не считает вёрстку: геометрию задаём до старта content.
  const kinds = [];
  const ctx = await loadText(TEXT_FORM, { detected: ({ payload }) => {
    kinds.push(payload.image.kind);
    const image = globalThis.document.querySelector('#pic');
    Object.defineProperty(image, 'naturalWidth', { value: 200 });
    image.getBoundingClientRect = () => ({ x: 1, y: 2, width: 200, height: 70 });
    return kinds.length === 1
      ? { ok: false, error: 'нет', needsCapture: true }
      : { ok: true, task: { taskId: null, state: 'queued' } };
  } });
  assert.deepEqual(kinds, ['url', 'capture']);
  assert.deepEqual(ctx.detections()[1].payload.image.rect, { x: 1, y: 2, width: 200, height: 70 });
  assert.equal(ctx.state(), 'queued');
});

test('«Решить сейчас» берёт и текстовую капчу, но не во время загрузки картинки', async () => {
  let release;
  const ctx = await loadText(TEXT_FORM, { detected: () => new Promise(resolve => { release = resolve; }) });
  await ctx.deliver({}, 'solve-request');
  assert.equal(ctx.detections().length, 1, 'запрос уже идёт');
  release({ ok: false, error: 'Авто-решение выключено.' });
  await settle();
  await ctx.deliver({}, 'solve-request');
  await settle();
  assert.equal(ctx.detections().length, 2);
  assert.equal(ctx.detections()[1].payload.manual, true);
});

test('image_text: вставка узла перед картинкой второй задачи не заводит', async () => {
  const ctx = await loadText();
  const { widgetUid } = ctx.detections()[0].payload;
  ctx.seen().before(ctx.win.document.createElement('p'));
  await rescan();
  assert.equal(ctx.detections().length, 1);
  // Картинку перерисовали, а поле прежнее: опознаём по полю.
  ctx.win.document.querySelector('form').prepend(ctx.win.document.createElement('p'));
  ctx.seen().replaceWith(ctx.seen().cloneNode());
  await rescan();
  assert.deepEqual([ctx.detections().length, ctx.state()], [1, 'queued'], 'маркеры на новом узле');
  await ctx.give({ widgetUid, taskId: 7, text: 'AB12' });
  await settle(20);
  assert.deepEqual([ctx.field.value, ctx.submits.length, ctx.state()], ['AB12', 1, 'injected'], 'фон знает прежний uid');
});

test('image_text: одноимённое поле, которое заполнил человек, не перезаписываем', async () => {
  const twin = '<input type="text" name="code" value="promo">';
  const ctx = await loadText(`<form>${twin}${PICTURE}${CODE}<button type="submit">go</button></form>`);
  const [filled, empty] = ctx.win.document.querySelectorAll('[name="code"]');
  await ctx.answer();
  assert.deepEqual([filled.value, empty.value], ['promo', 'AB12']);

  // После замены разметки отвечает поле нового узла, а не первое с тем же именем.
  const redrawn = await loadText(`<form>${twin}${PICTURE}${CODE}<button type="submit">go</button></form>`);
  const form = redrawn.win.document.querySelector('form');
  form.replaceWith(form.cloneNode(true));
  await rescan();
  await redrawn.answer();
  assert.deepEqual([...redrawn.win.document.querySelectorAll('[name="code"]')].map(field => field.value), ['promo', 'AB12']);
});

test('image_text: перед отправкой ответ всё ещё актуален', async () => {
  const attempts = [];
  for (const [name, change, sent] of [
    ['поле перенесли в другую форму', ctx => {
      ctx.win.document.body.insertAdjacentHTML('beforeend', '<form id="other"><button type="submit">go</button></form>');
      ctx.win.document.querySelector('#other').append(ctx.field);
    }, 0],
    ['картинку удалили', ctx => { ctx.seen().remove(); }, 0],
    ['ничего не менялось', () => {}, 1],
    ['картинку обновили', ctx => { ctx.seen().src = '/captcha.php?sid=2'; }, 0],
    ['поле поправили', ctx => { ctx.field.value = 'mine'; }, 0],
    ['поле заменили', ctx => { ctx.field.replaceWith(ctx.field.cloneNode()); }, 0],
  ]) {
    attempts.length = 0;
    const ctx = await loadText(TEXT_FORM, { config: { auto_submit: true, submit_delay_ms: 400 }, prepare: countAttempts(attempts) });
    await ctx.answer();
    assert.equal(attempts.length, 0, 'идёт submit_delay_ms');
    change(ctx);
    await new Promise(resolve => setTimeout(resolve, 430));
    await settle();
    assert.equal(attempts.length, sent, name);
  }
});

test('image_text: AJAX-форма перерисовала капчу по новому пути — по кругу не решаем', async () => {
  const ctx = await loadText();
  const form = ctx.win.document.querySelector('form');
  form.addEventListener('submit', event => event.preventDefault());
  await ctx.answer();
  assert.deepEqual([ctx.submits.length, ctx.state()], [1, 'injected']);
  form.outerHTML = `<p>Неверный код</p>${TEXT_FORM}`;
  await new Promise(resolve => setTimeout(resolve, TIMING.SCAN_DEBOUNCE_MS + 50));
  assert.equal(ctx.detections().length, 1);
  assert.match(ctx.error(), /повторно не решаем/);
  // Вторая такая же форма ниже — другая капча, хотя имя поля и путь тегов те же.
  ctx.win.document.body.insertAdjacentHTML('beforeend', TEXT_FORM);
  await new Promise(resolve => setTimeout(resolve, TIMING.SCAN_DEBOUNCE_MS + 50));
  assert.equal(ctx.detections().length, 2);
});

// jsdom не рисует: растр канвы задаёт тест, tainted — чтение запрещено.
async function loadCanvas(options = {}) {
  const surface = { raster: 'AAAA', tainted: false };
  const guard = value => {
    if (surface.tainted) throw new DOMException('tainted', 'SecurityError');
    return value;
  };
  const ctx = await loadText(TEXT_FORM.replace(PICTURE, '<canvas id="pic" class="captcha"></canvas>'), {
    ...options,
    prepare: win => {
      options.prepare?.(surface);
      Object.assign(win.HTMLCanvasElement.prototype, {
        toDataURL: () => guard(`data:image/png;base64,${surface.raster}`),
        getContext: () => ({ drawImage() {}, getImageData: () => guard({ data: new Uint8ClampedArray(8).fill(255, 4) }) }),
        getBoundingClientRect: () => ({ x: 1, y: 2, width: 200, height: 70 }),
      });
    },
  });
  return { ...ctx, surface };
}

test('canvas: ответ относится только к тому растру, который ушёл в сервис', async () => {
  const same = await loadCanvas();
  assert.deepEqual(same.detections()[0].payload.image, { kind: 'data', dataUrl: 'data:image/png;base64,AAAA' });
  await same.answer();
  assert.deepEqual([same.field.value, same.submits.length, same.state()], ['AB12', 1, 'injected']);

  const repainted = await loadCanvas();
  repainted.surface.raster = 'BBBB';
  await repainted.answer();
  assert.deepEqual([repainted.field.value, repainted.submits.length, repainted.state()], ['', 0, 'failed']);
  assert.match(repainted.error(), /обновилась/);
});

test('картинка обновилась за submit_delay_ms: форма не уходит, причина видна', async () => {
  const config = { auto_submit: true, submit_delay_ms: 300 };
  for (const [name, open, change] of [
    ['canvas', loadCanvas, ctx => { ctx.surface.raster = 'BBBB'; }],
    ['img', options => loadText(TEXT_FORM, options), ctx => { ctx.seen().src = '/captcha.php?sid=2'; }],
  ]) {
    const ctx = await open({ config });
    await ctx.answer();
    assert.deepEqual([ctx.field.value, ctx.state()], ['AB12', 'injected'], name);
    change(ctx);
    await new Promise(resolve => setTimeout(resolve, 330));
    assert.deepEqual([ctx.submits.length, ctx.state()], [0, 'failed'], name);
    assert.match(ctx.error(), /обновилась/, name);
  }
});

test('tainted canvas: идёт снимком, поле заполняем, форму не отправляем', async () => {
  const ctx = await loadCanvas({ prepare: surface => { surface.tainted = true; } });
  assert.equal(ctx.detections()[0].payload.image.kind, 'capture');
  await ctx.answer();
  assert.deepEqual([ctx.field.value, ctx.submits.length, ctx.state()], ['AB12', 0, 'injected']);
});

test('SPA заменила элемент картинки, адрес прежний: ответ попадает в поле новой разметки', async () => {
  const ctx = await loadText();
  const { widgetUid } = ctx.detections()[0].payload;
  await ctx.deliver({ widgetUid, taskId: 7, state: 'submitted' }, 'task-update');
  ctx.win.document.querySelector('form').outerHTML = TEXT_FORM;
  await rescan();
  assert.equal(ctx.state(), 'submitted', 'маркеры перенесены на новый элемент');
  await ctx.answer();
  assert.equal(ctx.win.document.querySelector('[name="code"]').value, 'AB12');
  assert.deepEqual([ctx.state(), ctx.departures().length], ['injected', 1]);
  assert.equal(ctx.detections().length, 1);
});

test('SPA сменила картинку у задачи в работе: отказ сразу, не дожидаясь ответа', async () => {
  const swap = ctx => {
    ctx.win.document.querySelector('form').outerHTML = TEXT_FORM.replace('sid=1', 'sid=2');
  };
  const ctx = await loadText();
  const { widgetUid, generation } = ctx.detections()[0].payload;
  const task = () => ctx.win.document.querySelector('[data-anticaptcha-widget]').getAttribute('data-anticaptcha-task');
  for (const state of ['submitted', 'polling']) {
    await ctx.deliver({ widgetUid, taskId: 7, state }, 'task-update');
    assert.deepEqual([ctx.state(), task()], [state, '7']);
  }
  swap(ctx);
  await rescan();
  const error = ctx.error();
  assert.equal(ctx.state(), 'failed');
  assert.match(error, /обновилась/);
  assert.deepEqual(ctx.sent.filter(m => m.type === 'inject-result').map(m => m.payload),
    [{ widgetUid, generation, taskId: 7, state: 'failed', error }], 'очередь прекращает опрос именно этой задачи');
  assert.equal(ctx.detections().length, 1, 'новую картинку сами не решаем');

  // Байты ещё качались: задача заведена уже на прежнюю картинку.
  let release;
  const slow = await loadText(TEXT_FORM, { detected: () => new Promise(resolve => { release = resolve; }) });
  swap(slow);
  await rescan();
  assert.equal(slow.state(), 'detected');
  release({ ok: true, task: { taskId: null, state: 'queued' } });
  await settle();
  assert.equal(slow.state(), 'failed');
});

test('фон сверяет место картинки: ответ только для той же картинки', async () => {
  const ctx = await loadText(TEXT_FORM, { prepare: win => {
    Object.defineProperty(win.HTMLImageElement.prototype, 'naturalWidth', { value: 200 });
    win.HTMLImageElement.prototype.getBoundingClientRect = () => ({ x: 1, y: 2, width: 200, height: 70 });
  } });
  const { widgetUid } = ctx.detections()[0].payload;
  const place = { ok: true, rect: { x: 1, y: 2, width: 200, height: 70 }, dpr: 1, covered: false };
  assert.deepEqual(await ctx.deliver({ widgetUid }, 'measure-image'), place);
  assert.deepEqual(await ctx.deliver({ widgetUid: 'image_text:other:0' }, 'measure-image'), { ok: false });
  ctx.seen().src = '/captcha.php?sid=2';
  assert.deepEqual(await ctx.deliver({ widgetUid }, 'measure-image'), { ok: false });
});
