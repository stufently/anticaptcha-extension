// После создания задачи: ответ и его поле, reset, отправка формы, уход со страницы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { detectWidgets } from '../../src/content/detectors.js';
import { createEntry, holdsToken, writeToken } from '../../src/content/entry.js';
import { TIMING } from '../../src/shared/constants.js';
import {
  KEY, TOKEN, FIELD, SINGLE, settle, until, evt, load, win0, SUBMITTING, loadText, uids, statesOf, emptyFields,
  countAttempts, rescan,
} from './content-page.js';

const PAIR = `<form><div class="cf-turnstile" data-sitekey="${KEY}"><input name="cf-turnstile-response-a"></div>
  <div class="cf-turnstile" data-sitekey="${KEY.slice(0, 8)}BBBB"><input name="cf-turnstile-response-b"></div>
  <button type="submit">go</button></form>`;

test('виджет убрали до ответа: токен не уходит в поле другой формы', async () => {
  const ctx = await load(SINGLE + SINGLE, { config: SUBMITTING });
  const [first] = uids(ctx);
  ctx.win.document.querySelector('form').remove();
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(ctx.win.document.querySelector('input').value, '', 'поле второй формы не тронуто');
  assert.equal(ctx.commands.some(({ action }) => action === 'inject'), false, 'мост нашёл бы по пути чужой контейнер');
  const { payload } = ctx.sent.find(message => message.type === 'inject-result');
  assert.deepEqual([payload.taskId, payload.state, payload.error], [7, 'failed', 'container_not_found']);
});

test('поле вне контейнера помним и после того, как страница убрала виджет', async () => {
  const ctx = await load(`<form><div class="cf-turnstile" data-sitekey="${KEY}"></div>${FIELD}</form>`,
    { config: { auto_submit: false }, replies: { inject: null } });
  const field = ctx.win.document.querySelector('input');
  field.addEventListener('change', () => ctx.seen()?.remove());
  const [widgetUid] = uids(ctx);
  // Заглушка chrome одна на файл: отложенный отчёт прежнего теста приходит сюда же.
  const report = () => ctx.sent.find(({ type, payload }) => type === 'inject-result' && payload.widgetUid === widgetUid);
  await ctx.give({ widgetUid, taskId: 7, token: TOKEN });
  await until(report);
  assert.equal(field.value, TOKEN);
  assert.equal(report().payload.state, 'injected');
});

test('виджет уже отчитался solved: повтор соседа не превращает его в отказ', async () => {
  const ctx = await load(PAIR, { config: { auto_submit: false, submit_delay_ms: 0 } });
  const failures = [];
  ctx.win.addEventListener('anticaptcha:failed', ({ detail }) => failures.push(detail.taskId));
  const [a, b] = uids(ctx);
  await ctx.give({ widgetUid: a, taskId: 7, token: TOKEN });
  await ctx.give({ widgetUid: b, taskId: 8, token: TOKEN });
  await until(() => ctx.solvedEvents.length === 2);
  const [first, second] = ctx.win.document.querySelectorAll('input');
  first.disabled = true;
  second.value = ''; // токен соседа истёк
  ctx.runTimers();
  await settle(20);
  await ctx.give({ widgetUid: b, taskId: 9, token: TOKEN });
  await until(() => ctx.solvedEvents.length === 3);
  assert.deepEqual([ctx.solvedEvents.length, failures, statesOf(ctx)], [3, [], ['injected', 'injected']]);
});

// Без виджета единственное поле документа может быть чужим: искать его заново нельзя.
test('виджет убрали вместе с запомненным полем: чужое поле не пишем и своим не считаем', () => {
  const form = `<form><div class="cf-turnstile" data-sitekey="${KEY}"></div>${FIELD}</form>`;
  const { document } = new JSDOM(form).window;
  const entry = createEntry(detectWidgets(document)[0]);
  entry.token = TOKEN;
  writeToken(entry);
  assert.equal(document.querySelector('input').value, TOKEN, 'поле вне контейнера найдено и запомнено');
  document.body.innerHTML = form;
  const foreign = document.querySelector('input');
  writeToken(entry);
  assert.equal(foreign.value, '', 'токен не ушёл в чужое поле');
  foreign.value = TOKEN;
  assert.equal(holdsToken(entry), false, 'чужое поле — не доказательство инъекции');
});

test('форму перерисовали прямо перед ответом: токен получает новый узел', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: false } });
  ctx.win.document.querySelector('form').outerHTML = SINGLE;
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN }); // debounce сканера ещё не вышел
  await settle(20);
  assert.deepEqual([ctx.win.document.querySelector('input').value, ...statesOf(ctx)], [TOKEN, 'injected']);
});

test('поле ответа принадлежит другой форме: форму виджета не отправляем', async () => {
  const body = owner => `<form id="a"><div class="cf-turnstile" data-sitekey="${KEY}">
    <input name="cf-turnstile-response" ${owner}></div><button type="submit">go</button></form><form id="other"></form>`;
  for (const [owner, expected] of [['form="other"', 0], ['form="a"', 1]]) {
    const attempts = [];
    const ctx = await load(body(owner), { config: SUBMITTING, prepare: countAttempts(attempts) });
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.deepEqual([attempts.length, ...statesOf(ctx)], [expected, 'injected'], owner);
  }
});

test('поле, заполненное страницей, перепроверяем перед отправкой', async () => {
  const body = PAIR.replace('response-a"', 'response-a" value="page-token"');
  for (const [value, expected] of [['page-token', 1], ['', 0]]) {
    const attempts = [];
    const ctx = await load(body, { config: SUBMITTING, prepare: countAttempts(attempts) });
    assert.equal(uids(ctx).length, 1, 'первый виджет решила страница');
    ctx.win.document.querySelector('input').value = value; // мутаций DOM при этом нет
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.equal(attempts.length, expected, value || 'пусто');
  }
});

test('второй виджет не решён: при уходе страницы первый отчитывается submitted: false', async () => {
  const ctx = await load(PAIR, { config: SUBMITTING });
  const [first, second] = uids(ctx);
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await ctx.deliver({ widgetUid: second, taskId: 8, state: 'submitted' }, 'task-update');
  await ctx.deliver({ widgetUid: second, taskId: 8, state: 'failed' }, 'task-update');
  await settle(20);
  assert.deepEqual(ctx.solvedEvents, []);
  ctx.win.dispatchEvent(new ctx.win.Event('pagehide'));
  assert.deepEqual(ctx.solvedEvents, [false]);
});

test('чужой, запоздалый и не того типа результат не применяется, фон получает отказ', async () => {
  const ctx = await load(SINGLE, { config: SUBMITTING });
  const [widgetUid] = uids(ctx);
  const field = ctx.win.document.querySelector('input');
  // Документ B: своей задачи с номером ещё нет, а uid у него тот же, что был у A.
  assert.deepEqual(await ctx.deliver({ widgetUid, taskId: 6, token: 'A' }), { ok: false }, 'задача прежней страницы');
  await ctx.deliver({ widgetUid, taskId: 7, state: 'submitted' }, 'task-update');
  for (const [name, payload] of [
    ['чужой id', { taskId: 6, token: 'A' }], ['id строкой', { taskId: '7', token: 'A' }],
    ['без id', { token: 'A' }], ['текст в токен-виджет', { taskId: 7, type: 'image_text', text: 'AB12' }],
    ['тип другой, а token заполнен', { taskId: 7, type: 'image_text', token: 'A' }],
    ['чужое поколение', { taskId: 7, token: 'A', generation: 'другой документ' }],
    ['без поколения', { taskId: 7, token: 'A', generation: undefined }],
  ]) {
    assert.deepEqual(await ctx.deliver({ widgetUid, ...payload }), { ok: false }, name);
    await settle();
    assert.equal(field.value, '', name);
  }
  assert.deepEqual(await ctx.deliver({ widgetUid, taskId: 7, token: TOKEN }), { ok: true });
  await settle(20);
  assert.equal(field.value, TOKEN);

  const image = await loadText();
  const picture = image.detections()[0].payload.widgetUid;
  await image.deliver({ widgetUid: picture, taskId: 7, state: 'submitted' }, 'task-update');
  for (const [name, payload] of [
    ['токен вместо текста', { type: 'image_text', token: TOKEN }],
    ['тип другой, а text заполнен', { type: 'turnstile', text: 'AB12' }],
  ]) {
    assert.deepEqual(await image.deliver({ widgetUid: picture, taskId: 7, ...payload }), { ok: false }, name);
    await settle(20);
    assert.deepEqual([image.field.value, image.submits.length], ['', 0], name);
  }
});

test('поздние сообщения прежнего документа с тем же uid не применяются', async () => {
  const ctx = await load(SINGLE, { config: SUBMITTING });
  const [widgetUid] = uids(ctx);
  assert.match(ctx.generation(), /^[\da-f-]{32,}$/);
  // Без сверки поколения новый документ присвоил бы номер 6 и принял бы за ним чужой токен.
  await ctx.deliver({ widgetUid, taskId: 6, state: 'submitted', generation: 'прежний' }, 'task-update');
  assert.equal(ctx.seen().hasAttribute('data-anticaptcha-task'), false);
  await ctx.deliver({ widgetUid, taskId: 6, state: 'failed', error: 'чужая', generation: 'прежний' }, 'task-update');
  assert.deepEqual(statesOf(ctx), ['queued']);
  assert.deepEqual(await ctx.deliver({ widgetUid, taskId: 6, token: 'A' }), { ok: false });
  assert.notEqual((await load(SINGLE)).generation(), ctx.generation(), 'у каждого документа своё');
});

// SPEC §5.3: виджет без reset второго токена не примет, повтор был бы оплачен впустую.
test('повтор после истечения ждёт ответа на reset', async () => {
  for (const [name, reset, detections, state] of [
    ['сброшен', { ok: true }, 2, 'queued'],
    ['сбросить не удалось', { ok: false, error: 'reset_unavailable' }, 1, 'failed'],
    ['два неявных виджета, id неизвестен', { ok: false, error: 'widget_id_unknown' }, 2, 'queued'],
    ['моста нет', null, 2, 'queued'],
  ]) {
    const ctx = await load(SINGLE, { config: { auto_submit: false }, replies: { reset } });
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    emptyFields(ctx);
    ctx.runTimers();
    if (!reset) {
      await settle(20);
      assert.equal(ctx.detections().length, 1, 'пока ждём ответ, задачи нет');
      await until(() => ctx.detections().length === 2);
    }
    await settle(20);
    assert.deepEqual([ctx.detections().length, ...statesOf(ctx)], [detections, state], name);
    if (state !== 'failed') continue;
    assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), /не удалось сбросить/);
    const { payload } = ctx.sent.filter(message => message.type === 'inject-result').at(-1);
    assert.deepEqual([payload.state, payload.taskId], ['failed', 7], 'фон узнаёт об отказе по номеру прежней задачи');
  }
});

test('ответ на reset другой операции повтор не разрешает', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: false }, replies: { reset: null } });
  const [uid] = uids(ctx);
  await ctx.give({ widgetUid: uid, taskId: 7, token: TOKEN });
  await settle(20);
  emptyFields(ctx);
  ctx.runTimers();
  await settle();
  const { op } = ctx.commands.find(command => command.action === 'reset');
  for (const late of [{ op: op - 1 }, { op, action: 'inject' }, { op, uid: 'other' }]) {
    evt(ctx.win, { event: 'result', action: 'reset', uid, ok: true, ...late });
    await settle();
    assert.equal(ctx.detections().length, 1, JSON.stringify(late));
  }
  evt(ctx.win, { event: 'result', action: 'reset', uid, op, ok: true });
  await settle();
  assert.equal(ctx.detections().length, 2);
});

test('текст ошибки страницы не выходит за мост: только коды из списка', async () => {
  const leak = `callback failed: ${TOKEN}`;
  for (const [error, shown] of [[leak, 'bridge_error'], ['callback_threw', 'callback_threw'], [{ toString: () => leak }, 'bridge_error']]) {
    const ctx = await load(SINGLE, { config: { auto_submit: false }, ack: false });
    const [uid] = uids(ctx);
    const said = [];
    ctx.win.addEventListener('anticaptcha:status', event => said.push(event.detail));
    await ctx.give({ widgetUid: uid, taskId: 7, token: TOKEN });
    const { op } = ctx.commands.find(command => command.action === 'inject');
    evt(ctx.win, { event: 'result', action: 'inject', uid, op, ok: false, error });
    await settle(20);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-error'), shown);
    assert.equal(ctx.sent.find(message => message.type === 'inject-result').payload.error, shown);
    assert.equal(JSON.stringify([ctx.sent, said, ctx.seen().getAttribute('data-anticaptcha-error')]).includes(TOKEN), false);
  }
});

test('форму отправляем не раньше кадра и не поверх открытого диалога страницы', async () => {
  for (const [name, probe, expected] of [
    ['диалога нет', { ok: true, probe: { hasOpenDialog: false } }, 1],
    ['диалог открыт', { ok: true, probe: { hasOpenDialog: true } }, 0],
    ['моста нет', null, 1],
  ]) {
    const ctx = await load(SINGLE, { config: SUBMITTING, replies: { probe } });
    const submits = [];
    ctx.win.document.querySelector('form').addEventListener('submit', () => submits.push(ctx.frames.length));
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await until(() => submits.length > 0 || ctx.solvedEvents.length > 0);
    assert.deepEqual(submits, expected ? [1] : [], `${name}: к отправке кадр уже был`);
    assert.equal(ctx.win.document.querySelector('input').value, TOKEN, 'поле заполнено в любом случае');
    assert.deepEqual(statesOf(ctx), ['injected'], name);
  }
});

test('фоновая вкладка без кадров отправку не держит', async () => {
  const ctx = await load(SINGLE, { config: SUBMITTING, prepare: win => { win.requestAnimationFrame = () => 0; } });
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  await until(() => ctx.departures().length > 0);
  assert.equal(ctx.departures().length, 1);
});

test('одну форму отправляем один раз, что бы страница с ней ни делала', async () => {
  const attempts = [];
  const cancel = win => {
    countAttempts(attempts)(win);
    win.addEventListener('submit', event => event.preventDefault());
  };
  // AJAX: страница отменила отправку, послала запрос сама и сбросила токен.
  const ajax = await load(SINGLE, { config: SUBMITTING, prepare: cancel });
  const [widgetUid] = uids(ajax);
  await ajax.give({ widgetUid, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(attempts.length, 1);
  // Атрибут страница вправе снять вместе со своей разметкой: помнит сам узел.
  ajax.win.document.querySelector('form').removeAttribute('data-anticaptcha-submitted');
  emptyFields(ajax);
  ajax.runTimers();
  await settle(20);
  assert.equal(ajax.detections().length, 2, 'истёкший токен решаем заново');
  await ajax.give({ widgetUid, taskId: 8, token: `${TOKEN}2` });
  await settle(20);
  assert.equal(ajax.win.document.querySelector('input').value, `${TOKEN}2`);
  assert.equal(attempts.length, 1, 'второй отправки того же узла нет');

  // Возврат из bfcache: документ тот же, форма — тоже.
  ajax.win.dispatchEvent(Object.assign(new ajax.win.Event('pageshow'), { persisted: true }));
  emptyFields(ajax);
  ajax.runTimers();
  await settle(20);
  await ajax.give({ widgetUid, taskId: 9, token: `${TOKEN}3` });
  await settle(20);
  assert.equal(ajax.win.document.querySelector('input').value, `${TOKEN}3`);
  assert.equal(attempts.length, 1, 'bfcache блокировку не снимает');
});

test('SPA перерисовала форму с тем же виджетом: ни второй задачи, ни второй отправки', async () => {
  for (const [name, markup] of [['на том же месте', SINGLE], ['со сдвигом', `<p>Неверный код</p>${SINGLE}`]]) {
    const attempts = [];
    const ctx = await load(SINGLE, { config: SUBMITTING, prepare: win => {
      countAttempts(attempts)(win);
      win.addEventListener('submit', event => event.preventDefault());
    } });
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.equal(attempts.length, 1);
    ctx.win.document.querySelector('form').outerHTML = markup;
    await rescan();
    ctx.runTimers();
    await settle(20);
    assert.deepEqual([ctx.detections().length, attempts.length, ...statesOf(ctx)], [1, 1, 'failed'], name);
    assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), /повторно не решаем/, name);
    await ctx.deliver({}, 'solve-request');
    await settle();
    assert.equal(ctx.detections().length, 2, 'кнопка в popup работает всегда');
  }
});

test('за submit_delay_ms страница отправила форму и перенесла виджет в новую: сами не отправляем', async () => {
  const attempts = [];
  const ctx = await load(SINGLE, { config: { auto_submit: true, submit_delay_ms: 300 }, prepare: countAttempts(attempts) });
  const { document: doc, Event } = ctx.win;
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  const form = doc.querySelector('form');
  form.addEventListener('submit', event => event.preventDefault()); // данные ушли через fetch
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const repainted = form.cloneNode(false);
  repainted.append(...form.childNodes);
  form.replaceWith(repainted);
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.deepEqual([attempts.length, doc.querySelector('input').value, ...statesOf(ctx)], [0, TOKEN, 'injected']);
});

test('агрегат страницы: активных задач нет, есть отказ — failed', async () => {
  for (const refusal of ['failed', 'unknown']) {
    const ctx = await load(PAIR, { config: { auto_submit: false } });
    const [first, second] = uids(ctx);
    await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
    await settle(20);
    assert.equal(win0(ctx).getAttribute('data-anticaptcha-status'), 'working', 'второй ещё решается');
    await ctx.deliver({ widgetUid: second, taskId: 8, state: 'submitted' }, 'task-update');
    await ctx.deliver({ widgetUid: second, taskId: 8, state: refusal }, 'task-update');
    assert.deepEqual(statesOf(ctx), ['injected', 'failed']);
    assert.equal(win0(ctx).getAttribute('data-anticaptcha-status'), 'failed', refusal);
  }
});

test('два виджета решены одновременно — одна отправка', async () => {
  // Окно гонки — обе попытки ждут политику от проснувшегося фона, а кэша ещё нет.
  let ready = false;
  const asked = [];
  const ctx = await load(PAIR, { config: () => (ready ? new Promise(resolve => asked.push(resolve)) : { ok: false }) });
  let submits = 0;
  // Отменённая отправка оставляет оба виджета в injected: вторую попытку держит только флаг.
  ctx.win.document.querySelector('form').addEventListener('submit', event => { submits += 1; event.preventDefault(); });
  const [first, second] = uids(ctx);
  await Promise.all([ctx.give({ widgetUid: first, taskId: 7, token: TOKEN }),
    ctx.give({ widgetUid: second, taskId: 8, token: TOKEN })]);
  await until(() => statesOf(ctx).every(state => state === 'injected'));
  ready = true;
  await until(() => asked.length === 2);
  assert.equal(asked.length, 2, 'обе попытки ждут политику');
  asked.forEach(resolve => resolve({ ok: true, ...SUBMITTING }));
  await settle();
  assert.equal(submits, 1);
});

test('page_passed только по слову фона, без ухода формы — injected и submitted: false', async () => {
  const token = `<div class="cf-turnstile" data-sitekey="${KEY}">${FIELD}</div>`;
  const button = '<button type="submit">go</button>';
  const prevent = form => form.addEventListener('submit', event => event.preventDefault());
  // Последний столбец — чем скрипт отличает «расширение нажало, страница перехватила» от «ждём клика».
  for (const [name, body, prepare, left, attempted = '1', config = SUBMITTING] of [
    ['ушла', `<form>${token}${button}</form>`, () => {}, true],
    ['HTML5-валидация', `<form>${token}<input name="email" required>${button}</form>`, () => {}, false],
    ['обработчик отменил', `<form>${token}${button}</form>`, prevent, false],
    ['ждём клика', `<form>${token}${button}</form>`, () => {}, false, null, { ...SUBMITTING, auto_submit: false }],
    ['отменил и отправил сам', `<form>${token}${button}</form>`, form => form.addEventListener('submit', event => {
      event.preventDefault();
      form.dispatchEvent(new globalThis.window.Event('anticaptcha-form-submit', { bubbles: true }));
    }), true],
  ]) {
    const ctx = await load(body, { config });
    prepare(ctx.win.document.querySelector('form'));
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.deepEqual([statesOf(ctx), ctx.solvedEvents], [['injected'], left ? [] : [false]], name);
    assert.equal(ctx.win.document.querySelector('form').getAttribute('data-anticaptcha-submitted'), attempted, name);
    assert.deepEqual(ctx.departures().map(({ taskId, generation }) => [taskId, generation]),
      left ? [[7, ctx.generation()]] : [], name);
    if (!left) continue;
    await ctx.pass();
    assert.deepEqual([statesOf(ctx), ctx.solvedEvents], [['solved'], [true]], name);
  }
});

// Уход со страницы и тишина навигации не доказывают: пользователь мог закрыть вкладку, а сервер — ответить 204.
test('форма ушла, навигацию никто не подтвердил: injected и submitted: false', async () => {
  for (const [name, finish] of [
    ['окно ожидания вышло', ctx => ctx.runLong(TIMING.NAV_WAIT_MS)],
    ['pagehide', ctx => ctx.win.dispatchEvent(new ctx.win.Event('pagehide'))],
    ['форму отсоединили', async ctx => {
      ctx.win.document.querySelector('form').remove();
      await rescan();
      ctx.runLong(TIMING.NAV_WAIT_MS);
    }],
  ]) {
    const ctx = await load(SINGLE, { config: SUBMITTING });
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    const node = ctx.seen();
    assert.deepEqual(ctx.solvedEvents, [], name);
    await finish(ctx);
    assert.deepEqual([node.getAttribute('data-anticaptcha-state'), ctx.solvedEvents], ['injected', [false]], name);
  }
});

test('форму отправила страница: второй раз не шлём, фону говорим только об ушедшей', async () => {
  const submitEvent = ctx => new ctx.win.Event('submit', { bubbles: true, cancelable: true });
  for (const [name, leave, departures] of [
    ['form.submit() из колбэка', (ctx, form) => form.dispatchEvent(new ctx.win.Event('anticaptcha-form-submit', { bubbles: true })), 1],
    ['submit', (ctx, form) => form.dispatchEvent(submitEvent(ctx)), 1],
    ['отменённый submit', (ctx, form) => {
      form.addEventListener('submit', event => event.preventDefault());
      form.dispatchEvent(submitEvent(ctx));
    }, 0],
  ]) {
    const ctx = await load(SINGLE, { config: SUBMITTING });
    const form = ctx.win.document.querySelector('form');
    let ours = 0;
    form.requestSubmit = () => { ours += 1; };
    ctx.win.document.querySelector('input').addEventListener('change', () => leave(ctx, form));
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.deepEqual([ours, ctx.departures().length, ...statesOf(ctx)], [0, departures, 'injected'], name);
    // Страница отправила сама: на форме нашей отметки нет, как и при ожидании клика (SPEC §7.5).
    assert.equal(form.hasAttribute('data-anticaptcha-submitted'), false, name);
  }
});

test('requestSubmit бросил: form.submit() события не даёт, уход подтверждает фон', async () => {
  const ctx = await load(SINGLE, { config: SUBMITTING });
  const form = ctx.win.document.querySelector('form');
  let direct = 0;
  form.requestSubmit = () => { throw new TypeError(); };
  form.submit = () => { direct += 1; };
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  await settle(20);
  assert.deepEqual([direct, ctx.departures().length, ...statesOf(ctx)], [1, 1, 'injected']);
  await ctx.pass();
  assert.deepEqual(statesOf(ctx), ['solved']);
});

test('два виджета сдвинулись на место друг друга: у каждого своя задача и свой токен', async () => {
  const box = n => `<div class="cf-turnstile" data-sitekey="${KEY}"><input name="cf-turnstile-response-${n}"></div>`;
  const ctx = await load(`<form>${box('a')}${box('b')}</form>`);
  const [first, second] = uids(ctx);
  ctx.win.document.querySelector('form').prepend(ctx.win.document.createElement('p'), ctx.win.document.createElement('p'));
  ctx.win.document.querySelector('form').insertAdjacentHTML('afterbegin', box('new'));
  await rescan();
  const added = uids(ctx).slice(2);
  assert.equal(added.length, 1, 'новая задача только у нового виджета');
  assert.ok(![first, second].includes(added[0]), 'адрес занят прежней задачей');
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await ctx.give({ widgetUid: second, taskId: 8, token: `${TOKEN}B` });
  await settle(20);
  assert.deepEqual([...ctx.win.document.querySelectorAll('input')].map(field => field.value), ['', TOKEN, `${TOKEN}B`]);
});

test('запоздалый ответ на reset или прежний inject не закрывает ожидание нового', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: false }, ack: false });
  const [uid] = uids(ctx);
  await ctx.give({ widgetUid: uid, taskId: 7, token: TOKEN });
  await settle();
  const { op } = ctx.commands.find(command => command.action === 'inject');
  const reply = fields => evt(ctx.win, { event: 'result', uid, op, action: 'inject', ok: false, error: 'late', ...fields });
  for (const late of [{ action: 'reset' }, { op: undefined }, { op: op + 1 }, { uid: 'other' }]) {
    reply(late);
    await settle();
    assert.deepEqual(statesOf(ctx), ['polling'], JSON.stringify(late));
  }
  reply({ ok: true, error: null });
  await settle();
  assert.deepEqual(statesOf(ctx), ['injected']);
});

test('возврат из bfcache: незавершённую задачу запрашиваем заново', async () => {
  for (const [persisted, expected] of [[false, 1], [true, 2]]) {
    const ctx = await load(SINGLE);
    await ctx.deliver({ widgetUid: uids(ctx)[0], taskId: 7, state: 'polling' }, 'task-update');
    ctx.win.dispatchEvent(Object.assign(new ctx.win.Event('pageshow'), { persisted }));
    await settle();
    assert.equal(ctx.detections().length, expected);
  }
});

test('перерисовка виджета после инъекции не выдаёт наш токен за решение страницы', async () => {
  const ctx = await load(PAIR, { config: SUBMITTING });
  let submits = 0;
  ctx.win.document.querySelector('form').addEventListener('submit', () => { submits += 1; });
  const [first, second] = uids(ctx);
  const fieldA = ctx.win.document.querySelector('input');
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await settle();
  ctx.win.document.body.append(ctx.win.document.createElement('p'));
  await rescan();
  fieldA.value = ''; // токен истёк
  ctx.runTimers();
  await settle();
  await ctx.give({ widgetUid: second, taskId: 8, token: `${TOKEN}B` });
  await settle(20);
  assert.equal(submits, 0, 'первый виджет снова решается, форма с пустым полем не уходит');
});
