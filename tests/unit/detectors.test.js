import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TASK_TYPES as T, WIDGET_DEFAULT_FIELD as FIELD } from '../../src/shared/constants.js';
import {
  detectImageCaptcha, detectWidgets, findResponseField, isSearchField, ownerForm, requiresRenderEvidence,
  siteKeyFromQuery, siteKeyFromRenderArgs, toWireProfile, widgetUid,
} from '../../src/content/detectors.js';

const page = (body, head = '') => new JSDOM(`<html><head>${head}</head><body>${body}</body></html>`).window.document;
const brief = (doc) => detectWidgets(doc).map(({ type, siteKey, fieldNames }) => ({ type, siteKey, fieldNames }));

const V2_KEY = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';
const HC_KEY = '10000000-ffff-ffff-ffff-000000000001';
const TS_KEY = '1x00000000000000000000AA';
const v2Frame = (key) => `<iframe src="https://www.google.com/recaptcha/api2/anchor?ar=1&k=${key}"></iframe>`;
const v2Field = '<textarea name="g-recaptcha-response"></textarea>';
const v3Script = (key) => `<script src="https://www.google.com/recaptcha/api.js?render=${key}"></script>`;

const PROVIDERS = [
  { type: T.RECAPTCHA_V2, cls: 'g-recaptcha', key: V2_KEY, field: v2Field, frame: v2Frame(V2_KEY) },
  {
    type: T.HCAPTCHA, cls: 'h-captcha', key: HC_KEY, field: '<textarea name="h-captcha-response"></textarea>',
    frame: `<iframe src="https://hcaptcha.com/1/frame?sitekey=${HC_KEY}"></iframe>`,
  },
  {
    type: T.TURNSTILE, cls: 'cf-turnstile', key: TS_KEY,
    field: '<input type="hidden" name="cf-turnstile-response">',
    frame: `<iframe src="https://challenges.cloudflare.com/turnstile/frame?k=${TS_KEY}"></iframe>`,
  },
];

for (const { type, cls, key, field, frame } of PROVIDERS) {
  test(`${type}: attribute widget`, () => {
    const doc = page(`<form><div class="${cls}" data-sitekey="${key}">${field}</div></form>`);
    const [profile, ...rest] = detectWidgets(doc);
    assert.equal(rest.length, 0);
    assert.deepEqual({ ...profile, container: null }, {
      uid: `${type}:${key.slice(0, 8)}:0-0`, type, siteKey: key, action: null, fieldNames: [FIELD[type]],
      container: null, containerPath: 'body>form>div', source: 'attribute', explicit: true, preSolved: false,
    });
    assert.equal(profile.container, doc.querySelector(`.${cls}`));
    assert.equal(findResponseField(profile, doc).name, FIELD[type]);
    assert.equal(requiresRenderEvidence(profile), false);
  });

  test(`${type}: iframe widget resolves to the wrapper that holds the field`, () => {
    const doc = page(`<form><div id="w"><div>${frame}</div>${field}</div></form>`);
    const [profile, ...rest] = detectWidgets(doc);
    assert.equal(rest.length, 0);
    assert.equal(profile.container.id, 'w');
    assert.equal(profile.siteKey, key);
    assert.deepEqual(profile.fieldNames, [FIELD[type]]);
    assert.equal(profile.source, 'iframe');
    assert.equal(profile.explicit, false);
  });

  test(`${type}: attribute and iframe in one container are one profile with a stable uid`, () => {
    const doc = page(`<div class="${cls}" data-sitekey="${key}"></div>`);
    const [before] = detectWidgets(doc);
    before.container.innerHTML = `<div>${frame}</div>${field}`;
    const after = detectWidgets(doc);
    assert.equal(after.length, 1);
    assert.equal(after[0].uid, before.uid);
    assert.equal(after[0].source, 'attribute');
  });

  test(`${type}: two widgets keep their own fields`, () => {
    const widget = `<div class="${cls}" data-sitekey="${key}">${field}</div>`;
    const doc = page(`<form>${widget}</form><form>${widget}</form>`);
    const profiles = detectWidgets(doc);
    assert.equal(profiles.length, 2);
    assert.notEqual(profiles[0].uid, profiles[1].uid);
    const fields = [...doc.querySelectorAll(`[name="${FIELD[type]}"]`)];
    assert.deepEqual(profiles.map((p) => fields.indexOf(findResponseField(p, doc))), [0, 1]);
  });

  test(`${type}: a filled field marks the profile as preSolved`, () => {
    const doc = page(`<div class="${cls}" data-sitekey="${key}">${field}</div>`);
    doc.querySelector(`[name="${FIELD[type]}"]`).value = 'token';
    assert.deepEqual(detectWidgets(doc).map((p) => p.preSolved), [true]);
  });

  test(`${type}: site key is trimmed and a blank one drops the profile`, () => {
    assert.equal(detectWidgets(page(`<div class="${cls}" data-sitekey="  ${key}\n"></div>`))[0].siteKey, key);
    for (const bad of ['', '   ', 'a b']) {
      assert.deepEqual(detectWidgets(page(`<div class="${cls}" data-sitekey="${bad}">${field}</div>`)), []);
    }
  });
}

test('a page without captcha yields nothing', () => {
  assert.deepEqual(detectWidgets(page('<form><input name="email"><img src="/logo.png"></form>')), []);
});

test('turnstile field with a suffixed name is found by prefix', () => {
  const doc = page(`<div class="cf-turnstile" data-sitekey="${TS_KEY}"><input type="hidden" name="cf-turnstile-response-a"></div>`);
  const [profile] = detectWidgets(doc);
  assert.deepEqual(profile.fieldNames, ['cf-turnstile-response', 'cf-turnstile-response-a']);
  assert.equal(findResponseField(profile, doc).name, 'cf-turnstile-response-a');
});

test('a field outside the container is used only when it is unambiguous', () => {
  const widget = `<div class="g-recaptcha" data-sitekey="${V2_KEY}"></div>`;
  const single = page(`<form>${widget}${v2Field}</form>`);
  assert.equal(findResponseField(detectWidgets(single)[0], single), single.querySelector('textarea'));
  const twoWidgets = page(`<form>${widget}${widget}${v2Field}</form>`);
  assert.deepEqual(detectWidgets(twoWidgets).map((p) => findResponseField(p, twoWidgets)), [null, null]);
  const twoFields = page(`<form>${widget}${v2Field}${v2Field}</form>`);
  assert.equal(findResponseField(detectWidgets(twoFields)[0], twoFields), null);
});

test('two bare iframes under one parent stay separate', () => {
  const profiles = detectWidgets(page(`<div>${v2Frame('key-one-1')}${v2Frame('key-two-2')}</div>`));
  assert.deepEqual(profiles.map((p) => p.siteKey), ['key-one-1', 'key-two-2']);
  assert.equal(new Set(profiles.map((p) => p.uid)).size, 2);
});

test('recaptcha_v3 script is only a candidate until render evidence arrives', () => {
  const [profile, ...rest] = detectWidgets(page('', v3Script(V2_KEY)));
  assert.equal(rest.length, 0);
  assert.equal(profile.type, T.RECAPTCHA_V3);
  assert.equal(profile.siteKey, V2_KEY);
  assert.equal(profile.action, 'submit');
  assert.deepEqual(profile.fieldNames, []);
  assert.equal(profile.source, 'script');
  assert.equal(profile.explicit, false);
  assert.equal(requiresRenderEvidence(profile), true);
  assert.equal(requiresRenderEvidence({ ...profile, source: 'render' }), false);
});

test('api.js without a key is not a widget', () => {
  const api = 'https://www.google.com/recaptcha/api.js';
  for (const src of [api, `${api}?render=explicit`, `${api}?onload=cb&render=onload`]) {
    assert.deepEqual(detectWidgets(page('', `<script src="${src}"></script>`)), []);
  }
});

test('the v3 badge iframe is not reported as recaptcha_v2', () => {
  const badge = `<div class="grecaptcha-badge">${v2Frame(V2_KEY)}${v2Field}</div>`;
  assert.deepEqual(detectWidgets(page(badge, v3Script(V2_KEY))).map((p) => p.type), [T.RECAPTCHA_V3]);
  assert.deepEqual(detectWidgets(page(badge, v3Script('other-key'))).map((p) => p.type), [T.RECAPTCHA_V3, T.RECAPTCHA_V2]);
});

test('an invisible widget on a button and its badge are one profile', () => {
  const doc = page(`<form><button class="g-recaptcha" data-sitekey="${V2_KEY}">Go</button></form>
    <div class="grecaptcha-badge">${v2Frame(V2_KEY)}${v2Field}</div>`);
  const profiles = detectWidgets(doc);
  assert.deepEqual(profiles.map((p) => p.container.localName), ['button']);
  assert.equal(findResponseField(profiles[0], doc), doc.querySelector('textarea'));
});

test('smartcaptcha: iframe key, site-specific field or callback only', () => {
  const frame = '<iframe src="https://smartcaptcha.yandexcloud.net/checkbox?sitekey=ysc1_demo"></iframe>';
  assert.deepEqual(brief(page(`<div>${frame}<input type="hidden" name="Smart-Token"></div>`)),
    [{ type: T.YANDEX_SMARTCAPTCHA, siteKey: 'ysc1_demo', fieldNames: ['Smart-Token'] }]);
  assert.deepEqual(brief(page(`<div>${frame}</div>`)),
    [{ type: T.YANDEX_SMARTCAPTCHA, siteKey: 'ysc1_demo', fieldNames: [] }]);
});

test('smartcaptcha: script alone needs a key and render evidence, and yields to the iframe', () => {
  const src = 'https://smartcaptcha.yandexcloud.net/captcha.js';
  assert.deepEqual(detectWidgets(page('', `<script src="${src}"></script>`)), []);
  const head = `<script src="${src}?sitekey=ysc1_demo"></script>`;
  assert.deepEqual(detectWidgets(page('', head)).map(requiresRenderEvidence), [true]);
  const frame = '<div><iframe src="https://smartcaptcha.yandexcloud.net/checkbox?sitekey=ysc1_demo"></iframe></div>';
  assert.deepEqual(detectWidgets(page(frame, head)).map((p) => p.source), ['iframe']);
});

test('profiles come in document order across types', () => {
  const doc = page(`<form><img id="captcha" src="/c.png"><input name="code"></form>
    <div class="cf-turnstile" data-sitekey="${TS_KEY}"></div>
    <div>${v2Frame('key-frame')}</div>
    <div class="h-captcha" data-sitekey="${HC_KEY}"></div>
    <div class="g-recaptcha" data-sitekey="${V2_KEY}"></div>`);
  assert.deepEqual(detectWidgets(doc).map((p) => p.type),
    [T.IMAGE_TEXT, T.TURNSTILE, T.RECAPTCHA_V2, T.HCAPTCHA, T.RECAPTCHA_V2]);
});

test('siteKeyFromQuery reads known parameters only', () => {
  for (const name of ['k', 'sitekey', 'site_key', 'render', 'rk']) {
    assert.equal(siteKeyFromQuery(`https://example.com/x?a=1&${name}=%20abc%20#k=no`), 'abc');
  }
  assert.equal(siteKeyFromQuery('//example.com/x?k=abc'), 'abc');
  assert.equal(siteKeyFromQuery('/x?k=&sitekey=abc'), 'abc');
  for (const bad of [null, undefined, 42, '', 'not a url', 'https://example.com/?k=', 'https://example.com/?render=explicit']) {
    assert.equal(siteKeyFromQuery(bad), null);
  }
});

test('siteKeyFromRenderArgs tells keys from container and widget ids', () => {
  assert.equal(siteKeyFromRenderArgs(['#box', { sitekey: ' abc ' }]), 'abc');
  assert.equal(siteKeyFromRenderArgs([page('<div></div>').body, { sitekey: 'abc' }]), 'abc');
  assert.equal(siteKeyFromRenderArgs([V2_KEY]), V2_KEY);
  assert.equal(siteKeyFromRenderArgs(['v3-key', { action: 'login' }]), 'v3-key');
  for (const bad of [undefined, [], ['#box'], ['box', { theme: 'dark' }], [0], [0, { action: 'x' }], ['#box', { sitekey: ' ' }], [null, null]]) {
    assert.equal(siteKeyFromRenderArgs(bad), null);
  }
});

test('image_text: picture with a nearby empty text input', () => {
  for (const image of ['<img src="/captcha.php">', '<img src="/i" alt="Verification">', '<canvas class="antibot"></canvas>', '<img id="seccode_1">']) {
    const doc = page(`<form><p>${image}</p><p><input type="text" name="captcha_code"></p></form>`);
    const [profile, ...rest] = detectImageCaptcha(doc);
    assert.equal(rest.length, 0);
    assert.equal(profile.type, T.IMAGE_TEXT);
    assert.equal(profile.siteKey, null);
    assert.equal(profile.source, 'canvas');
    assert.deepEqual(profile.fieldNames, ['captcha_code']);
    assert.equal(profile.uid, 'image_text:captcha_:0-0-0');
    const field = findResponseField(profile, doc);
    assert.equal(field, doc.querySelector('input'));
    field.value = 'filled';
    assert.equal(findResponseField(profile, doc), field);
    assert.deepEqual(detectImageCaptcha(doc), []);
  }
});

test('image_text: search, unrelated and unusable inputs are rejected', () => {
  const inputs = [
    '<input type="search" name="q">', '<input type="search" name="code">', '<input type="text" name="q">',
    '<input type="text" name="query">', '<input type="text" name="search">', '<input type="text" name="s">',
    '<div role="search"><input type="text" name="code"></div>', '<input type="text" name="email">',
    '<input type="hidden" name="captcha">', '<input type="text" name="captcha" disabled>',
    '<input type="text" name="captcha" value="done">',
  ];
  for (const input of inputs) {
    assert.deepEqual(detectImageCaptcha(page(`<form><img src="/captcha.png">${input}</form>`)), [], input);
  }
});

test('image_text: владелец поля — форма из атрибута form, а не та, внутри которой оно лежит', () => {
  const picture = '<img src="/captcha.png">';
  const outside = '<input type="text" name="code" form="f">';
  // Поле отправится с поисковой формой, значит это поисковая строка.
  const search = page(`<form id="f" role="search"></form><form>${picture}${outside}</form>`);
  assert.equal(isSearchField(search.querySelector('input')), true);
  assert.deepEqual(detectImageCaptcha(search), []);
  // Поле лежит снаружи, но принадлежит форме картинки.
  const doc = page(`${outside}<main><section><article><form id="f">${picture}</form></article></section></main>`);
  assert.equal(detectImageCaptcha(doc)[0]?.field, doc.querySelector('input'));
  assert.deepEqual(['input', 'img', 'main'].map((name) => ownerForm(doc.querySelector(name))?.id), ['f', 'f', undefined]);
});

test('image_text: профиль помнит сам узел поля, а не его имя', () => {
  const doc = page(`<form><input name="code" value="promo"><img src="/captcha.png"><input name="code"></form>`);
  const [filled, empty] = doc.querySelectorAll('input');
  const [profile] = detectImageCaptcha(doc);
  assert.equal(profile.field, empty);
  empty.value = 'AB12';
  assert.equal(findResponseField(profile, doc), empty);
  empty.remove();
  assert.equal(findResponseField(profile, doc), null, `одноимённое поле «${filled.value}» не подставляем`);
  assert.equal('field' in toWireProfile(profile), false);
});

test('image_text: the native <search> element is a search form', () => {
  const picture = '<img src="/captcha.png">';
  const field = '<input type="text" name="code">';
  const button = '<button type="submit">Find</button>';
  for (const html of [`<search><form>${picture}${field}${button}</form></search>`,
    `<form><search>${picture}${field}</search>${button}</form>`,
    `<search><form id="f"></form></search><form>${picture}<input type="text" name="code" form="f"></form>`]) {
    const doc = page(html);
    assert.equal(isSearchField(doc.querySelector('input')), true, html);
    assert.deepEqual(detectImageCaptcha(doc), [], html);
  }
});

test('image_text: search hints are read from name and id, ordinary fields stay', () => {
  const field = (attrs) => page(`<input type="text" ${attrs}>`).querySelector('input');
  for (const attrs of ['name="search_code"', 'name="code" id="q"', 'name="code" id="site-search"',
    'name="queryCode"', 'name="code" id="q_code"', 'name="code" role="searchbox"']) {
    assert.equal(isSearchField(field(attrs)), true, attrs);
    assert.deepEqual(detectImageCaptcha(page(`<form><img src="/captcha.png"><input type="text" ${attrs}></form>`)), [], attrs);
  }
  for (const attrs of ['name="code"', 'name="captcha" id="faq-code"', 'name="jquery_code"', 'name="seq_code"']) {
    assert.equal(isSearchField(field(attrs)), false, attrs);
  }
});

test('image_text: unrelated pictures and far away fields are rejected', () => {
  const field = '<input type="text" name="code">';
  assert.deepEqual(detectImageCaptcha(page(`<form><img src="/logo.png">${field}</form>`)), []);
  assert.deepEqual(detectImageCaptcha(page(`<form><img src="data:image/png;base64,AAverifAA">${field}</form>`)), []);
  assert.deepEqual(detectImageCaptcha(page(`<form><img src="/captcha.png"></form><form>${field}</form>`)), []);
  const nested = (depth) => page(`<main>${'<div>'.repeat(depth)}<img src="/captcha.png">${'</div>'.repeat(depth)}${field}</main>`);
  assert.equal(detectImageCaptcha(nested(2)).length, 1);
  assert.equal(detectImageCaptcha(nested(3)).length, 0);
});

test('image_text: closest and most specific field wins, one profile per field', () => {
  const names = (html) => detectImageCaptcha(page(html)).map((p) => p.fieldNames[0]);
  assert.deepEqual(names('<form><input name="promo_code"><img src="/captcha.png"><input name="captcha"></form>'), ['captcha']);
  assert.deepEqual(names('<form><img src="/captcha.png"><img class="captcha-refresh"><input name="code"></form>'), ['code']);
  const block = (n) => `<div><img src="/captcha.png"><input name="code${n}"></div>`;
  assert.deepEqual(names(`<form>${block(1)}${block(2)}</form>`), ['code1', 'code2']);
});

test('widgetUid survives a re-render and follows the position', () => {
  const html = `<p></p><div class="cf-turnstile" data-sitekey="${TS_KEY}"></div>`;
  const doc = page(html);
  const [before] = detectWidgets(doc);
  doc.body.innerHTML = html;
  const [after] = detectWidgets(doc);
  assert.notEqual(after.container, before.container);
  assert.equal(after.uid, before.uid);
  assert.equal(after.uid, `${T.TURNSTILE}:1x000000:1`);
  assert.notEqual(widgetUid(T.TURNSTILE, TS_KEY, doc.querySelector('p')), after.uid);
});

test('widgetUid of a head script does not depend on its position', () => {
  const doc = page('', v3Script(V2_KEY));
  const [before] = detectWidgets(doc);
  doc.head.prepend(doc.createElement('meta'));
  assert.equal(detectWidgets(doc)[0].uid, before.uid);
});

test('toWireProfile is serializable and leaves the profile intact', () => {
  const [profile] = detectWidgets(page(`<div class="cf-turnstile" data-sitekey="${TS_KEY}"></div>`));
  const wire = toWireProfile(profile);
  assert.equal('container' in wire, false);
  assert.deepEqual(structuredClone(wire), wire);
  assert.ok(profile.container);
});

test('image_text: place различает одинаковые формы и переживает текст ошибки и ответ', () => {
  const form = '<form><img src="/captcha.png"><input name="captcha_login"></form>';
  const doc = page(form + form);
  const places = () => detectImageCaptcha(doc).map((p) => p.place);
  const [first, second] = places();
  assert.notEqual(first, second);
  doc.body.prepend(doc.createElement('p'));
  assert.deepEqual(places(), [first, second], 'вставка соседнего узла');
  doc.querySelector('input').value = 'AB12';
  assert.deepEqual(places(), [second], 'первое поле заполнено');
  const renamed = page(form.replace('captcha_login', 'captcha_register'));
  assert.notEqual(detectImageCaptcha(renamed)[0].place, first, 'имя поля целиком, а не 8 символов uid');
});
