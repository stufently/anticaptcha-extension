import { LOCALES, useLocale } from './i18n-stub.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import schema from '../../src/shared/config-schema.json' with { type: 'json' };
import { DEFAULTS } from '../../src/shared/config.js';
import { MSG } from '../../src/shared/constants.js';

const pageOf = name => new JSDOM(readFileSync(new URL(`../../src/${name}/${name}.html`, import.meta.url), 'utf8')).window;
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

// browser-shim запоминает эти объекты при первой загрузке, поэтому тесты меняют только их методы.
const runtime = {};
globalThis.chrome.runtime = runtime;

const KEY = 'ac_' + '0'.repeat(32);
const BASE = { ...DEFAULTS, api_base_url: 'https://anticaptcha.example.com' };
delete BASE.api_key; // фон ключ не отдаёт, только hasKey
let opened = 0;

/** Свежий экран настроек: модуль работает при импорте, поэтому у каждого открытия свой адрес. */
async function openOptions({ config = {}, get, onTest, onSet = async () => ({ ok: true }), locale = 'ru' } = {}) {
  useLocale(locale);
  const win = pageOf('options');
  globalThis.document = win.document;
  const saved = [];
  runtime.sendMessage = async ({ type, payload }) => {
    if (type === MSG.SET_CONFIG) {
      saved.push(payload);
      return onSet(payload);
    }
    if (type === MSG.TEST_CONNECTION) return onTest ? onTest(payload) : { ok: true, status: 'healthy' };
    return get ? get() : { ok: true, ...BASE, hasKey: true, ...config };
  };
  await import(`../../src/options/index.js?open=${opened += 1}`);
  await settle();
  const form = win.document.forms[0];
  return { win, form, saved, field: name => form.elements[name],
    said: () => win.document.querySelector('output').value,
    submit: async () => {
      form.dispatchEvent(new win.Event('submit', { cancelable: true }));
      await settle();
    } };
}

const property = control => (control.type === 'checkbox' ? 'checked' : 'value');

test('настройки: режим скачивания и список origins читаются и сохраняются, опечатка не сохраняется', async () => {
  const { field, saved, said, submit } = await openOptions({
    config: { image_fetch: 'allowlist', image_fetch_origins: ['https://img.example.com'] } });
  const [mode, list] = [field('image_fetch'), field('image_fetch_origins')];
  assert.deepEqual([mode.value, list.value], ['allowlist', 'https://img.example.com']);
  list.value = 'https://*.example.com';
  await submit();
  assert.deepEqual(saved, []);
  assert.match(said(), /список адресов/);
  mode.value = 'off';
  list.value = 'https://a.example.com/\nhttps://b.example.com';
  await submit();
  assert.deepEqual(saved, [{ image_fetch: 'off', image_fetch_origins: ['https://a.example.com', 'https://b.example.com'] }]);
});

// Значение из фона отличается от умолчания, введённое — от него: контрол без связи с конфигом виден.
for (const [name, stored, shown, typed, sent] of [
  ['enabled', false, false, true, true],
  ['auto_solve', false, false, true, true],
  ['auto_submit', false, false, true, true],
  ['send_full_url', true, true, false, false],
  ['show_indicator', false, false, true, true],
  ['render_mode', 'page', 'page', 'widget', 'widget'],
  ['log_level', 'info', 'info', 'silent', 'silent'],
  ['max_wait_s', 600, '600', '30', 30],
  ['max_attempts', 4, '4', '5', 5],
  ['submit_delay_ms', 1000, '1000', '0', 0],
  ['host_allowlist', ['a.example.com', '*.example.org'], 'a.example.com\n*.example.org',
    ' B.example.com \n\nпример.рф\nb.example.com', ['b.example.com', 'xn--e1afmkfd.xn--p1ai']],
  ['host_blocklist', ['a.example.com'], 'a.example.com', '', []],
]) {
  test(`настройки: ${name} читается из конфига и записывается обратно`, async () => {
    const { field, saved, said, submit } = await openOptions({ config: { [name]: stored } });
    const control = field(name);
    assert.ok(control, 'контрол есть на форме');
    assert.equal(control[property(control)], shown);
    control[property(control)] = typed;
    await submit();
    assert.deepEqual(saved, [{ [name]: sent }], 'уходит только изменённое');
    assert.match(said(), /сохранены/);
  });
}

test('настройки: types — чекбокс на каждый тип, сохраняется целым объектом', async () => {
  const { form, saved, submit } = await openOptions({ config: { types: { ...DEFAULTS.types, hcaptcha: false } } });
  const boxes = [...form.querySelectorAll('[name=types] input')];
  assert.deepEqual(Object.fromEntries(boxes.map(box => [box.value, box.checked])), { ...DEFAULTS.types, hcaptcha: false });
  const box = type => boxes.find(({ value }) => value === type);
  box('turnstile').checked = false;
  box('recaptcha_v3').checked = true;
  await submit();
  assert.deepEqual(saved, [{ types: { ...DEFAULTS.types, hcaptcha: false, turnstile: false, recaptcha_v3: true } }]);
  const unproven = boxes.filter(({ labels }) => /экспериментально, не проверено/.test(labels[0].textContent));
  assert.deepEqual(unproven.map(({ value }) => value), ['recaptcha_v3', 'yandex_smartcaptcha']);
});

test('настройки: на форме все ключи схемы, кроме зарезервированного page_control', async () => {
  const { field } = await openOptions();
  assert.deepEqual(Object.keys(schema).filter(name => !field(name)), ['page_control']);
});

test('настройки: списки выбора и границы чисел взяты из схемы, у каждого значения есть подпись', async () => {
  for (const locale of LOCALES) {
    const { field, form } = await openOptions({ locale });
    if (locale === 'en') assert.doesNotMatch(form.textContent, /[а-яё]/i, 'подписи на языке браузера');
    for (const [name, rule] of Object.entries(schema)) {
      if (rule.enum) {
        const options = [...field(name)?.options ?? []];
        assert.deepEqual(options.map(({ value }) => value), rule.enum, name);
        for (const { value, text } of options) assert.ok(text && text !== value, `${locale}: ${name}=${value} без подписи`);
      }
      if (rule.type === 'integer') {
        assert.deepEqual([field(name)?.min, field(name)?.max], [String(rule.minimum), String(rule.maximum)], name);
      }
    }
  }
});

for (const [name, typed, expected] of [
  ['max_wait_s', '29', /30.*1800/], ['max_wait_s', '1801', /30.*1800/], ['max_wait_s', '60.5', /30.*1800/],
  ['max_attempts', '0', /1.*5/], ['submit_delay_ms', '5001', /0.*5000/],
  ['submit_delay_ms', '', /0.*5000/], // Number('') — ноль, а он в диапазоне
  ['host_allowlist', 'https://example.com/path', /example\.com/], ['host_blocklist', 'example.com:8080', /example\.com/],
  ['host_blocklist', 'a.*.example.com', /example\.com/],
]) {
  test(`настройки: ${name} = «${typed}» отклоняется с сообщением и не сохраняется`, async () => {
    const { field, saved, said, submit } = await openOptions();
    assert.ok(field(name), 'контрол есть на форме');
    field('auto_submit').checked = false;
    field(name).value = typed;
    await submit();
    assert.deepEqual(saved, []);
    assert.match(said(), expected);
    assert.ok(said().includes(field(name).labels[0].querySelector('span').textContent), 'названо поле');
    assert.equal(field('auto_submit').checked, false, 'остальной ввод не потерян');
  });
}

test('настройки: пустой ключ не затирает сохранённый, введённый уходит один раз', async () => {
  const { field, saved, submit } = await openOptions();
  assert.deepEqual([field('api_key').value, field('api_key').required], ['', false]);
  await submit();
  field('api_key').value = KEY;
  await submit();
  assert.equal(field('api_key').value, '', 'ключ не остаётся на экране');
  await submit();
  assert.deepEqual(saved, [{}, { api_key: KEY }, {}]);
});

test('настройки: отказ фона не считается сохранением, повтор отправляет то же', async () => {
  let answer = { ok: false, errors: ['api_key'] };
  const { field, saved, said, submit } = await openOptions({ onSet: async () => answer });
  field('image_fetch').value = 'off';
  await submit();
  assert.match(said(), /Не удалось сохранить/);
  answer = { ok: true };
  await submit();
  await submit();
  assert.deepEqual(saved, [{ image_fetch: 'off' }, { image_fetch: 'off' }, {}]);
});

test('настройки: битый конфиг — негодное поле показано по умолчанию и чинится сохранением', async () => {
  const broken = { max_wait_s: 'x', render_mode: 'other', types: null, host_blocklist: 7, log_level: null, max_attempts: 3 };
  const { win, field, form, saved, submit } = await openOptions({ config: broken });
  assert.deepEqual(['max_wait_s', 'render_mode', 'host_blocklist', 'log_level', 'max_attempts'].map(name => field(name)?.value),
    [String(DEFAULTS.max_wait_s), DEFAULTS.render_mode, '', DEFAULTS.log_level, '3']);
  assert.equal(form.querySelectorAll('[name=types] input:checked').length, 4);
  assert.equal(win.document.querySelector('[type=submit]').disabled, false);
  await submit();
  const { max_wait_s, render_mode, types, host_blocklist, log_level } = DEFAULTS;
  assert.deepEqual(saved, [{ max_wait_s, render_mode, types, host_blocklist, log_level }]);
});

for (const [name, get] of [
  ['молчит', async () => undefined], ['отказал', async () => ({ ok: false })],
  ['недоступен', async () => { throw new Error('no receiver'); }],
]) {
  // Сохранение закрыто намеренно: на экране не настройки пользователя, а умолчания.
  test(`настройки: фон ${name} — на форме умолчания, связь проверить можно, сохранить нельзя`, async () => {
    const { win, field, said } = await openOptions({ get });
    assert.match(said(), /Не удалось прочитать/);
    for (const [key, rule] of Object.entries(schema)) {
      if (rule.type === 'boolean' && key !== 'page_control') assert.equal(field(key)?.checked, rule.default, key);
      if (rule.enum || rule.type === 'integer') assert.equal(field(key)?.value, String(rule.default), key);
    }
    assert.equal(win.document.querySelector('[type=submit]').disabled, true);
    win.document.querySelector('button[type=button]').click();
    await settle();
    assert.match(said(), /healthy/);
  });
}

test('настройки: SET_CONFIG сохраняет первый ключ и оставляет второй в поле', async () => {
  const write = Promise.withResolvers();
  const { field, submit, saved, said } = await openOptions({ onSet: () => write.promise });
  const key = field('api_key');
  key.value = KEY;
  await submit();
  const next = 'ac_' + '1'.repeat(32);
  key.value = next;
  write.resolve({ ok: true });
  await settle();
  assert.deepEqual(saved, [{ api_key: KEY }]);
  assert.equal(key.value, next);
  assert.equal(said(), '');
  await submit();
  assert.deepEqual(saved[1], { api_key: next });
  assert.equal(key.value, '');
});

for (const ok of [true, false]) {
  test(`настройки: GET_CONFIG ok=${ok} сохраняет ранний ввод`, async () => {
    const read = Promise.withResolvers();
    const { field, submit, saved } = await openOptions({ get: () => read.promise });
    field('api_key').value = KEY;
    field('api_base_url').value = 'https://new.example';
    await submit();
    assert.deepEqual(saved, []);
    read.resolve({ ok, ...BASE, hasKey: true });
    await settle();
    assert.equal(field('api_key').value, KEY);
    assert.equal(field('api_base_url').value, 'https://new.example');
    await submit();
    assert.deepEqual(saved, ok ? [{ api_base_url: 'https://new.example', api_key: KEY }] : []);
  });
}

test('настройки: проверка сохранённого адреса без ключа в обеих локалях', async () => {
  for (const locale of LOCALES) {
    let sent;
    const { field, form, said } = await openOptions({ locale, onTest: payload => {
      sent = payload;
      return { ok: true };
    } });
    field('api_key').value = KEY;
    field('api_base_url').value = 'https://new.example';
    const button = form.querySelector('[type=button]');
    button.click();
    await settle();
    assert.deepEqual(sent, {});
    assert.match(button.textContent, locale === 'ru' ? /сохранённ/ : /saved/);
    assert.match(said(), locale === 'ru' ? /ключ не провер/i : /key was not checked/i);
  }
});

test('настройки: поздний TEST_CONNECTION не скрывает отказ записи', async () => {
  const check = Promise.withResolvers();
  const { form, said, submit } = await openOptions({ onTest: () => check.promise, onSet: () => ({ ok: false }) });
  form.querySelector('[type=button]').click();
  await submit();
  check.resolve({ ok: true });
  await settle();
  assert.match(said(), /Не удалось сохранить/);
});

test('интерфейс: селекторы и идентификаторы именованы', () => {
  for (const file of ['options/index', 'options/form', 'popup/index']) {
    const source = readFileSync(new URL(`../../src/${file}.js`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /(?:querySelector(?:All)?|getElementById)\(\s*['"`]/, file);
  }
});

test('настройки: отказ /health не приписывается ключу', async () => {
  for (const locale of LOCALES) {
    let error;
    const { form, said } = await openOptions({ locale, onTest: () => ({ ok: false, error }) });
    for (error of ['config', 'unauthorized', 'forbidden']) {
      form.querySelector('[type=button]').click();
      await settle();
      if (error === 'config') assert.match(said(), /сохран|save/i);
      else assert.match(said(), /\/health/);
    }
  }
});
