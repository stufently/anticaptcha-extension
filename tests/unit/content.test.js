import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMING } from '../../src/shared/constants.js';
import { REASON } from '../../src/shared/reasons.js';
import {
  KEY, TOKEN, FORM, FIELD, SINGLE, DUAL, active, local, settle, until, evt, load, win0, TEXT_FORM, SUBMITTING,
  loadText, uids, statesOf, emptyFields, rescan,
} from './content-page.js';

test('маркеры установки, версия и агрегатный статус страницы', async () => {
  const { win, detections } = await load(FORM);
  const root = win.document.documentElement;
  assert.equal(root.getAttribute('data-anticaptcha'), '1');
  assert.equal(root.getAttribute('data-anticaptcha-version'), '0.1.0');
  assert.equal(root.getAttribute('data-anticaptcha-status'), 'working');
  assert.equal(detections().length, 1);
});

// Перехват объявляет виджет в MAIN мире, где слушателя content ещё не было; единственная
// страховка — попросить replay() при старте, иначе render-only виджет теряется молча.
test('на старте content просит replay подтверждённых виджетов', async () => {
  const { commands } = await load('<p>капчи нет</p>');
  assert.deepEqual(commands.filter(({ action }) => action === 'probe'),
    [{ source: 'anticaptcha-cmd', action: 'probe' }]);
});

test('wire-профиль уходит в очередь без DOM-узла, контейнер помечен', async () => {
  const { detections, seen } = await load(FORM);
  const { payload } = detections()[0];
  assert.equal(payload.type, 'turnstile');
  assert.equal(payload.siteKey, KEY);
  assert.equal(payload.widgetUid, payload.uid);
  assert.equal(payload.href, 'https://page.example/form');
  assert.equal('container' in payload, false);
  assert.deepEqual(payload.fieldNames, ['cf-turnstile-response']);
  const node = seen();
  assert.equal(node.getAttribute('data-anticaptcha-widget'), 'turnstile');
  assert.equal(node.getAttribute('data-anticaptcha-state'), 'queued');
});

test('предрешённый виджет в очередь не попадает', async () => {
  const solved = await load(`<form><div class="cf-turnstile" data-sitekey="${KEY}">
    <input name="cf-turnstile-response" value="already"></div></form>`);
  assert.deepEqual(solved.detections(), []);
  assert.equal(solved.seen().getAttribute('data-anticaptcha-state'), 'detected');
});

// Кроме v3, которой content отказывает, script-маркер в детекторе есть только у SmartCaptcha.
// Тип по умолчанию выключен у фона, но фон здесь — заглушка: проверяем путь самого content'а.
const SMART_KEY = 'ysc1_demo_key';
const SMART_SCRIPT = `<script src="https://smartcaptcha.yandexcloud.net/captcha.js?sitekey=${SMART_KEY}"></script>`;
const SMART_SEEN = { event: 'widget-seen', type: 'yandex_smartcaptcha', siteKey: SMART_KEY };

test('script-маркер заводится только после подтверждения рендера', async () => {
  const ctx = await load(SMART_SCRIPT);
  assert.deepEqual(ctx.detections(), []);
  const probe = ctx.commands.find(command => command.action === 'probe');
  assert.ok(probe?.uid, 'content попросил мост подтвердить рендер');
  evt(ctx.win, { ...SMART_SEEN, uid: probe.uid });
  await settle();
  assert.deepEqual(ctx.detections().map(({ payload }) => [payload.widgetUid, payload.type]),
    [[probe.uid, 'yandex_smartcaptcha']]);
});

// Вместо контейнера у такого виджета тег <script>, и страницы убирают его после загрузки.
test('скрипт провайдера убрали из разметки: токен всё равно уходит мосту', async () => {
  const ctx = await load(SMART_SCRIPT);
  evt(ctx.win, { ...SMART_SEEN, uid: ctx.commands.find(({ action }) => action === 'probe').uid });
  await settle();
  ctx.win.document.querySelector('script').remove();
  await rescan(); // задача в работе переживает и пересканирование без тега
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(ctx.commands.find(({ action }) => action === 'inject')?.token, TOKEN);
  assert.equal(ctx.sent.find(message => message.type === 'inject-result').payload.state, 'injected');
});

test('v3 в очередь не уходит: наружу отказ, соседние виджеты решаются', async () => {
  const siteKey = '6Lc6BAAAAAAAAChqRbQZcn9vyhUjhC3mYt1R';
  const ctx = await load(`<script src="https://www.google.com/recaptcha/api.js?render=${siteKey}"></script>${SINGLE}`,
    { config: { auto_submit: false } });
  const failures = [];
  ctx.win.addEventListener('anticaptcha:failed', ({ detail }) => failures.push([detail.type, detail.error]));
  const { uid } = ctx.commands.find(command => command.action === 'probe' && command.uid);
  // Отказ наступает по подтверждённому execute: без сообщения моста v3 и так ждёт в detected.
  evt(ctx.win, { event: 'widget-seen', uid, type: 'recaptcha_v3', siteKey });
  await settle();
  const script = ctx.win.document.querySelector('script');
  assert.deepEqual([script.getAttribute('data-anticaptcha-state'), script.getAttribute('data-anticaptcha-error')],
    ['failed', REASON.TYPE_DISABLED]);
  assert.deepEqual(failures, [['recaptcha_v3', REASON.TYPE_DISABLED]]);

  // Виджет, появившийся после отказа, находится и ставится в очередь.
  ctx.win.document.body.insertAdjacentHTML('beforeend', `<div class="h-captcha" data-sitekey="${HC_KEY}"></div>`);
  await rescan();
  assert.deepEqual(ctx.detections().map(({ payload }) => payload.type), ['turnstile', 'hcaptcha']);
  await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(ctx.win.document.querySelector('input').value, TOKEN);
  assert.deepEqual(statesOf(ctx), ['injected']);

  await ctx.deliver({}, 'solve-request');
  await settle();
  assert.equal(ctx.detections().some(({ payload }) => payload.type === 'recaptcha_v3'), false, 'и кнопкой из popup');
});

test('токен пишется во все поля контейнера,колбэк зовётся, форма отправляется один раз', async () => {
  const ctx = await load(DUAL, { config: { auto_submit: true, submit_delay_ms: 0 } });
  const form = ctx.win.document.querySelector('form');
  let submits = 0;
  form.addEventListener('submit', () => { submits += 1; });
  await ctx.give({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 7, type: 'turnstile', token: TOKEN });
  await settle(20);
  const values = [...form.querySelectorAll('[name="cf-turnstile-response"]')].map(field => field.value);
  assert.deepEqual(values, [TOKEN, TOKEN], 'input и textarea провайдера получают токен');
  assert.equal(ctx.commands.filter(command => command.action === 'inject').length, 1);
  const inject = ctx.commands.find(command => command.action === 'inject');
  assert.equal(inject.token, TOKEN);
  assert.ok(inject.containerPath.startsWith('body>'), 'путь контейнера для резолва в MAIN мире');
  const injected = ctx.sent.find(message => message.type === 'inject-result');
  assert.equal(injected.payload.state, 'injected');
  assert.equal(submits, 1);
  assert.equal(form.getAttribute('data-anticaptcha-submitted'), '1');
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected', 'ушла — ещё не прошла');
  await ctx.pass();
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'solved', 'page_passed наружу — словарь §10');
  await ctx.give({ widgetUid: inject.uid, taskId: 7, type: 'turnstile', token: TOKEN });
  await settle(20);
  assert.equal(submits, 1, 'повторный сабмит той же формы запрещён');
});

test('страница получает status, solved и failed (SPEC §10)', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: true, submit_delay_ms: 0 } });
  const events = [];
  for (const name of ['status', 'solved', 'failed']) {
    ctx.win.addEventListener(`anticaptcha:${name}`, event => events.push({ name, ...event.detail }));
  }
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.give({ widgetUid: uid, taskId: 7, type: 'turnstile', token: TOKEN });
  await settle(20);
  assert.equal(events.some(event => event.name === 'solved'), false, 'до навигации submitted неизвестен');
  await ctx.pass();
  // detected и queued уходят во время загрузки страницы, слушатель — после.
  assert.deepEqual(events.filter(event => event.name === 'status').map(event => event.state),
    ['submitted', 'polling', 'injected', 'solved']);
  const solved = events.filter(event => event.name === 'solved');
  assert.equal(solved.length, 1, 'ровно один solved на попытку');
  assert.deepEqual([solved[0].widgetUid, solved[0].taskId, solved[0].submitted], [uid, 7, true]);
  assert.deepEqual(solved[0].type, 'turnstile');
  events.length = 0;
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'unknown', error: 'Сервис не нашёл задачу.' }, 'task-update');
  await settle(20);
  assert.deepEqual(events.filter(event => event.name === 'failed').map(event => event.error),
    ['Сервис не нашёл задачу.']);
  assert.equal(events.filter(event => event.name === 'status').at(-1).state, 'failed');
});

// Firefox не даёт странице прочитать объект из мира content'а, а строку даёт.
test('события передаются мосту строкой, сам content событий SPEC §10 не создаёт', async () => {
  const announced = [];
  const created = [];
  await load(FORM, { prepare: win => {
    win.addEventListener('anticaptcha-announce', event => announced.push(event.detail));
    win.addEventListener('anticaptcha:status', event => created.push(event.detail.state));
  } });
  assert.deepEqual(announced.map(detail => typeof detail), ['string', 'string']);
  assert.deepEqual(created, ['detected', 'queued'], 'по одному событию на передачу');
});

test('show_indicator: гейт на <html> закрыт до ответа фона и при false', async () => {
  const gate = ctx => win0(ctx).getAttribute('data-anticaptcha-state');
  assert.equal(gate(await load(FORM)), null, 'по умолчанию индикатор включён');
  assert.equal(gate(await load(FORM, { config: { show_indicator: true } })), null);
  assert.equal(gate(await load(FORM, { config: () => ({ ok: false }) })), 'idle', 'политики нет — не показываем');
  const settings = { show_indicator: false };
  const ctx = await load(FORM, { config: () => ({ ok: true, ...settings }) });
  assert.equal(gate(ctx), 'idle');
  settings.show_indicator = true;
  await ctx.deliver({}, 'resync');
  await settle();
  assert.equal(gate(ctx), null, 'после пересканирования действует новая настройка');
});

test('события input и change уходят с bubbles, их слушает страница', async () => {
  const ctx = await load(SINGLE, { config: { auto_submit: false } });
  const form = ctx.win.document.querySelector('form');
  const events = [];
  form.addEventListener('input', event => events.push(event.type));
  form.addEventListener('change', event => events.push(event.type));
  await ctx.give({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 7, token: TOKEN });
  await settle(20);
  assert.deepEqual(events, ['input', 'change']);
});

test('авто-сабмит выключен в конфиге — поле заполнено, форма не отправлена', async () => {
  const ctx = await load(DUAL, { config: { auto_submit: false } });
  const form = ctx.win.document.querySelector('form');
  let submits = 0;
  form.addEventListener('submit', () => { submits += 1; });
  await ctx.give({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(submits, 0);
  assert.equal(form.querySelector('input').value, TOKEN);
  assert.equal(form.getAttribute('data-anticaptcha-submitted'), null);
});

test('форма с платёжными полями не отправляется никогда', async () => {
  const widget = `<div class="cf-turnstile" data-sitekey="${KEY}">${FIELD}</div>`;
  // Ни в одном примере, кроме последних трёх, нет подстроки card: каждый признак сторожит себя сам.
  for (const payment of [
    `<form>${widget}<input name="cvv"><button type="submit">go</button></form>`,
    `<form>${widget}<input name="user_CVC"><button type="submit">go</button></form>`,
    `<form>${widget}<input name="number" autocomplete="cc-number"><button type="submit">go</button></form>`,
    `<form>${widget}<input name="number" autocomplete="billing cc-exp"><button type="submit">go</button></form>`,
    `<form id="pay">${widget}<button type="submit">go</button></form><input name="cvv" form="pay">`,
    `<form id="pay">${widget}<button type="submit">go</button></form><input name="n" autocomplete="cc-csc" form="pay">`,
    `<form>${widget}<input name="cardnumber"><button type="submit">go</button></form>`,
    `<form id="pay">${widget}<button type="submit">go</button></form><input name="cardnumber" form="pay">`,
    `<form>${widget}<iframe name="card-frame"></iframe><button type="submit">go</button></form>`,
  ]) {
    const ctx = await load(payment, { config: { auto_submit: true, submit_delay_ms: 0 } });
    const form = ctx.win.document.querySelector('form');
    let submits = 0;
    form.addEventListener('submit', () => { submits += 1; });
    await ctx.give({ widgetUid: ctx.detections()[0].payload.widgetUid, taskId: 7, token: TOKEN });
    await settle(20);
    assert.equal(submits, 0, payment);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected');
  }
});

test('failed долетает до DOM, страница разблокируется', async () => {
  const ctx = await load(FORM);
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'submitted' }, 'task-update');
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'failed', error: 'Сервис не смог решить задачу.' }, 'task-update');
  await settle();
  const node = ctx.seen();
  assert.equal(node.getAttribute('data-anticaptcha-state'), 'failed');
  assert.equal(node.getAttribute('data-anticaptcha-error'), 'Сервис не смог решить задачу.');
  assert.equal(win0(ctx).getAttribute('data-anticaptcha-status'), 'failed');
});

test('после навигации с той же капчей повторно не решаем', async () => {
  const repaint = markup => ctx => { ctx.win.document.querySelector('form').outerHTML = markup; };
  for (const [name, open, answer, comeBack] of [
    ['поле сброшено', () => load(DUAL, { config: SUBMITTING }), { token: TOKEN }, ctx => emptyFields(ctx)],
    ['поле сброшено, разметка сдвинулась', () => load(DUAL, { config: SUBMITTING }), { token: TOKEN }, ctx => {
      ctx.win.document.querySelector('form').before(ctx.win.document.createElement('p'));
      emptyFields(ctx);
    }],
    ['виджет перерисован', () => load(DUAL, { config: SUBMITTING }), { token: TOKEN }, repaint(DUAL)],
    ['текстовая капча: поле очищено', () => loadText(), { text: 'AB12' }, ctx => { ctx.field.value = ''; }],
    ['текстовая капча: новая картинка', () => loadText(), { text: 'AB12' }, ctx => { ctx.seen().src = '/captcha.php?sid=2'; }],
    ['текстовая капча перерисована', () => loadText(), { text: 'AB12' }, repaint(TEXT_FORM)],
  ]) {
    const ctx = await open();
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, ...answer });
    await settle(20);
    assert.equal(ctx.departures().length, 1, name);
    ctx.sent.length = 0;
    comeBack(ctx);
    await ctx.deliver({}, 'resync');
    await settle(20);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed', name);
    assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), /после отправки формы/, name);
    assert.deepEqual(ctx.detections(), [], `${name}: новая задача не заводится`);
  }
});

// history.replaceState и смена хэша сразу после отправки тоже дают resync, а навигация ещё идёт.
test('resync во время навигации отказом не считается: ответ на месте', async () => {
  for (const [name, open, answer] of [
    ['виджет', () => load(SINGLE, { config: SUBMITTING }), { token: TOKEN }],
    ['текстовая капча', () => loadText(), { text: 'AB12' }],
  ]) {
    const ctx = await open();
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, ...answer });
    await settle(20);
    assert.equal(ctx.departures().length, 1, name);
    ctx.win.history.replaceState(null, '', '#sent');
    await ctx.deliver({}, 'resync');
    await settle(20);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected', name);
    assert.deepEqual(ctx.sent.filter(m => m.type === 'inject-result').map(m => m.payload.state), ['injected'], name);
    await ctx.pass();
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'solved', name);
  }
});

test('keepalive будит фон, пока задача не решена, и глушится после неудачи', async () => {
  const ctx = await load(FORM);
  assert.deepEqual(ctx.intervals, [20000]);
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'submitted' }, 'task-update');
  await ctx.deliver({ widgetUid: uid, taskId: 7, state: 'failed' }, 'task-update');
  await settle();
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed');
});

const HC_KEY = '10000000-ffff-ffff-ffff-000000000001';
const RENDERED = { event: 'widget-seen', uid: 'hcaptcha:10000000:0-0', type: 'hcaptcha', siteKey: HC_KEY, hasCallback: true };
const EMPTY_FORM = '<form><div id="widget"></div><button type="submit">go</button></form>';
const frameOf = src => Object.assign(globalThis.document.createElement('iframe'), { src });
const fieldOf = (tag, name) => Object.assign(globalThis.document.createElement(tag), { name });

test('кандидат без следов провайдера в DOM: ни задачи, ни инъекции, ни сабмита', async () => {
  for (const [name, message, add] of [
    ['пустой контейнер', {}, () => {}],
    ['iframe постороннего хоста', {}, node => node.append(frameOf('https://hcaptcha.com.example/1/'))],
    ['поле чужого провайдера', {}, node => node.append(fieldOf('input', 'cf-turnstile-response'))],
    ['ключ не той формы', { siteKey: '10000000 bad key' }, node => node.append(fieldOf('textarea', 'h-captcha-response'))],
  ]) {
    const ctx = await load(EMPTY_FORM, { config: SUBMITTING, markup: '#widget' });
    let submits = 0;
    ctx.win.document.querySelector('form').addEventListener('submit', () => { submits += 1; });
    evt(ctx.win, { ...RENDERED, ...message });
    add(ctx.seen());
    await rescan();
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'detected', name);
    // Кнопка в popup подтверждения не заменяет.
    await ctx.deliver({}, 'solve-request');
    ctx.runLong(TIMING.RENDER_CONFIRM_MS);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed', name);
    assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), /не подтверждён/, name);
    assert.deepEqual([ctx.detections().length, submits, ctx.commands.some(({ action }) => action === 'inject')],
      [0, 0, false], name);
  }
});

test('следы провайдера появились после отказа: виджет решается без нового сообщения моста', async () => {
  for (const [name, trigger] of [['resync', ctx => ctx.deliver({}, 'resync')], ['мутация DOM', () => rescan()]]) {
    const ctx = await load(EMPTY_FORM, { markup: '#widget' });
    evt(ctx.win, RENDERED);
    await settle();
    ctx.runLong(TIMING.RENDER_CONFIRM_MS);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed', name);
    ctx.seen().append(fieldOf('textarea', 'h-captcha-response'));
    await trigger(ctx);
    await settle();
    assert.deepEqual([ctx.detections().length, ctx.seen().getAttribute('data-anticaptcha-state')], [1, 'queued'], name);
    await rescan();
    assert.equal(ctx.detections().length, 1, `${name}: вторая задача не заводится`);
  }
});

test('сообщение моста с чужим типом, путём или без ключа кандидата не заводит', async () => {
  for (const patch of [{ type: 'image_text', uid: 'image_text:10000000:0-0' }, { type: 'recaptcha_v3', uid: 'recaptcha_v3:10000000:0-0' },
    { uid: 'hcaptcha:zzz:0-0' }, { uid: 'hcaptcha:10000000:9-9' }, { siteKey: undefined }, { uid: undefined }]) {
    const ctx = await load(EMPTY_FORM, { markup: '#widget' });
    evt(ctx.win, { ...RENDERED, ...patch });
    await settle();
    assert.equal(ctx.seen().hasAttribute('data-anticaptcha-state'), false, JSON.stringify(patch));
  }
});

// Каждый рабочий путь провайдера обязан подтвердиться: иначе правка сломала бы явный render.
test('подтверждённый render создаёт задачу ровно один раз', async () => {
  const V2_KEY = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';
  const v2 = { uid: 'recaptcha_v2:6LeIxAcT:0-0', type: 'recaptcha_v2', siteKey: V2_KEY };
  for (const [name, message, add] of [
    ['iframe hCaptcha', {}, node => node.append(frameOf(`https://newassets.hcaptcha.com/captcha/v1/x?sitekey=${HC_KEY}`))],
    ['поле hCaptcha', {}, node => node.append(fieldOf('textarea', 'h-captcha-response'))],
    ['managed Turnstile: iframe в closed shadow, видно только поле',
      { uid: `turnstile:${KEY.slice(0, 8)}:0-0`, type: 'turnstile', siteKey: KEY },
      node => node.append(fieldOf('input', 'cf-turnstile-response'))],
    ['v2 invisible: бейдж в конце body', v2, node => {
      const badge = Object.assign(globalThis.document.createElement('div'), { className: 'grecaptcha-badge' });
      badge.append(frameOf(`https://www.google.com/recaptcha/api2/anchor?k=${V2_KEY}`), fieldOf('textarea', 'g-recaptcha-response'));
      node.ownerDocument.body.append(badge);
    }],
  ]) {
    const ctx = await load(EMPTY_FORM, { markup: '#widget' });
    evt(ctx.win, { ...RENDERED, ...message });
    await settle();
    assert.equal(ctx.detections().length, 0, `${name}: до следов в DOM задачи нет`);
    add(ctx.seen());
    await settle();
    assert.equal(ctx.detections().length, 1, name);
    evt(ctx.win, { ...RENDERED, ...message });
    await rescan();
    ctx.runLong(TIMING.RENDER_CONFIRM_MS);
    await settle();
    assert.equal(ctx.detections().length, 1, `${name}: повтор сообщения и рескан второй задачи не заводят`);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'queued', name);
  }
});

test('токен некуда вписать: колбэк страницы успехом не считаем, форму не отправляем', async () => {
  // Поле провайдер убрал уже после подтверждения; страница по-прежнему уверяет, что колбэк есть.
  for (const [name, inject, state, error] of [
    ['мост молчит', null, 'failed', /Не нашли поле/],
    ['мост отказал', { ok: false, error: 'field_not_found' }, 'failed', /Не нашли поле/],
    ['мост ответил без ok', {}, 'failed', /Не нашли поле/],
    ['мост позвал колбэк', { ok: true }, 'injected', null],
  ]) {
    const ctx = await load(EMPTY_FORM, { config: SUBMITTING, markup: '#widget', replies: { inject } });
    let submits = 0;
    ctx.win.document.querySelector('form').addEventListener('submit', () => { submits += 1; });
    const field = fieldOf('textarea', 'h-captcha-response');
    ctx.seen().append(field);
    evt(ctx.win, RENDERED);
    await settle();
    field.remove();
    await ctx.give({ widgetUid: RENDERED.uid, taskId: 7, token: TOKEN });
    await until(() => ctx.sent.some(message => message.type === 'inject-result'));
    await settle(20);
    assert.deepEqual([ctx.seen().getAttribute('data-anticaptcha-state'), submits], [state, 0], name);
    if (error) assert.match(ctx.seen().getAttribute('data-anticaptcha-error'), error, name);
  }
});

for (const error of ['callback_threw', 'callback_not_found', null]) {
  test(`подтверждённая инъекция без ошибки в DOM: ${error ?? 'нет колбэка'}`, async () => {
    local.log_ring = [];
    const ctx = await load(SINGLE, { config: { auto_submit: false, submit_delay_ms: 0 },
      replies: { inject: { ok: true, error } } });
    const storedAtReport = [];
    const send = active.sendMessage;
    active.sendMessage = message => {
      if (message.type === 'inject-result') storedAtReport.push(local.log_ring.length);
      return send(message);
    };
    const events = [];
    ctx.win.addEventListener('anticaptcha:status', event => events.push(event.detail));
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await until(() => ctx.solvedEvents.length);
    const { payload } = ctx.sent.find(message => message.type === 'inject-result');
    await ctx.deliver(payload, 'task-update');
    assert.equal(ctx.seen().querySelector('input').value, TOKEN);
    assert.deepEqual(statesOf(ctx), ['injected']);
    assert.equal(ctx.seen().getAttribute('data-anticaptcha-error'), null);
    assert.deepEqual([events.at(-1).state, events.at(-1).error], ['injected', null]);
    assert.deepEqual(ctx.solvedEvents, [false]);
    assert.deepEqual([payload.state, payload.error], ['injected', null]);
    assert.deepEqual(storedAtReport, [error ? 1 : 0]);
    assert.deepEqual(local.log_ring.map(item => [item.event, item.taskId]), error ? [['injected_with_error', 7]] : []);
  });
}

// Словарь data-anticaptcha-state закрыт (SPEC §10): injected_with_error — внутреннее состояние.
test('ошибка инъекции наружу: injected с причиной, если токен в поле, иначе failed', async () => {
  for (const [name, keepField, state, status, failures] of [
    ['токен в поле', true, 'injected', 'solved', []],
    ['поля нет', false, 'failed', 'failed', ['Не нашли поле ответа в контейнере виджета.']],
  ]) {
    const ctx = await load(SINGLE, { config: { auto_submit: false },
      replies: { inject: { ok: false, error: 'container_not_found' } } });
    const states = [];
    const failed = [];
    ctx.win.addEventListener('anticaptcha:status', event => states.push(event.detail.state));
    ctx.win.addEventListener('anticaptcha:failed', event => failed.push(event.detail.error));
    if (!keepField) ctx.win.document.querySelector('input').remove();
    await ctx.give({ widgetUid: uids(ctx)[0], taskId: 7, token: TOKEN });
    await settle(20);
    assert.deepEqual([statesOf(ctx), states.at(-1), win0(ctx).getAttribute('data-anticaptcha-status')],
      [[state], state, status], name);
    assert.ok(ctx.seen().getAttribute('data-anticaptcha-error'), `${name}: причина видна`);
    assert.deepEqual(failed, failures, name);
    const { payload } = ctx.sent.find(message => message.type === 'inject-result');
    assert.equal(payload.state, 'injected_with_error', `${name}: фон получает точное состояние`);
  }
});

test('явный render: профиль собран по перехвату моста', async () => {
  const ctx = await load(EMPTY_FORM, { config: SUBMITTING, markup: '#widget' });
  ctx.seen().append(fieldOf('textarea', 'h-captcha-response'));
  evt(ctx.win, RENDERED);
  await settle(20);
  const created = ctx.detections();
  assert.equal(created.length, 1, 'следы провайдера уже в DOM');
  const { payload } = created[0];
  assert.equal(payload.widgetUid, 'hcaptcha:10000000:0-0');
  assert.equal(payload.type, 'hcaptcha');
  assert.equal(payload.source, 'render');
  assert.equal(payload.explicit, true);
  assert.deepEqual(payload.fieldNames, ['h-captcha-response']);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-widget'), 'hcaptcha');
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'queued');
});

test('форма уходит один раз и только когда заполнены все её виджеты', async () => {
  const pair = `<form><div class="cf-turnstile" data-sitekey="${KEY}">
      <input name="cf-turnstile-response-a"></div>
    <div class="cf-turnstile" data-sitekey="${KEY.slice(0, 8)}BBBB">
      <input name="cf-turnstile-response-b"></div>
    <button type="submit">go</button></form>`;
  const ctx = await load(pair, { config: { auto_submit: true, submit_delay_ms: 0 }, markup: '.cf-turnstile' });
  const form = ctx.win.document.querySelector('form');
  let submits = 0;
  form.addEventListener('submit', () => { submits += 1; });
  const [first, second] = ctx.detections().map(message => message.payload.widgetUid);
  assert.equal(ctx.detections().length, 2, 'uid различает два контейнера одного ключа');
  await ctx.give({ widgetUid: first, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(submits, 0, 'второе поле ещё пустое — форма не уходит');
  assert.equal(ctx.win.document.querySelectorAll('.cf-turnstile')[0]
    .getAttribute('data-anticaptcha-state'), 'injected');
  await ctx.give({ widgetUid: second, taskId: 8, token: `${TOKEN}B` });
  await settle(20);
  assert.equal(submits, 1, 'одна отправка на форму');
  assert.deepEqual(ctx.departures().map(({ taskId }) => taskId), [7, 8], 'фон знает, что ушли оба');
  await ctx.pass(7, 0);
  await ctx.pass(8, 1);
  assert.deepEqual(statesOf(ctx), ['solved', 'solved'], 'оба виджета отчитаны решёнными');
  const values = [...form.querySelectorAll('[name^="cf-turnstile-response"]')].map(field => field.value);
  assert.deepEqual(values, [TOKEN, `${TOKEN}B`], 'у каждого поля свой токен');
  assert.equal(form.getAttribute('data-anticaptcha-submitted'), '1');
});

test('сброшенное провайдером поле считается истечением токена', async () => {
  // id задачи — целое число сервиса (api-client: Number.isSafeInteger); повтор сверяется
  // им же, поэтому строка из content отбила бы enqueue в очереди (задача не заводилась).
  const ctx = await load(DUAL, { config: { auto_submit: false } });
  const uid = ctx.detections()[0].payload.widgetUid;
  await ctx.give({ widgetUid: uid, taskId: 7, token: TOKEN });
  await settle(20);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'injected');
  for (const field of ctx.win.document.querySelectorAll('[name="cf-turnstile-response"]')) field.value = '';
  ctx.runTimers();
  await settle(20);
  const again = ctx.detections();
  assert.equal(again.length, 2);
  assert.strictEqual(again[1].payload.expiredTaskId, 7);
  assert.equal(again[1].payload.widgetUid, uid);
  assert.ok(ctx.intervals.includes(TIMING.EXPIRY_POLL_MS), 'истечение ловится опросом поля');
  assert.ok(ctx.commands.some(command => command.action === 'reset'), 'SPEC §5.3: перед повтором reset() виджета');
});

// Решение асинхронное, а сообщение получают все фреймы: ответа у solve-request нет, причина — на виджете.
test('«Решить сейчас»: content не отвечает отправителю, отказ виден на виджете', async () => {
  const ctx = await load(SINGLE, { detected: () => ({ ok: false, error: REASON.TASK_LIMIT }) });
  assert.equal(await ctx.deliver({}, 'solve-request'), undefined);
  await settle();
  assert.deepEqual(ctx.detections().map(({ payload }) => payload.manual), [undefined, true]);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-error'), REASON.TASK_LIMIT);
});

test('отказ на этапе опроса доходит до DOM: номер задачи приходит с submitted', async () => {
  const ctx = await load(FORM, { task: { taskId: null } });
  const { widgetUid } = ctx.detections()[0].payload;
  const update = (state, taskId, error) => ctx.deliver({ widgetUid, taskId, state, error }, 'task-update');
  await update('submitted', 7);
  await update('polling', 7);
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-task'), '7');
  await update('failed', 6, 'чужая задача');
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'polling');
  await update('failed', 7, 'Сервис не смог решить задачу.');
  assert.equal(ctx.seen().getAttribute('data-anticaptcha-state'), 'failed');
  assert.equal(win0(ctx).getAttribute('data-anticaptcha-status'), 'failed');
});
