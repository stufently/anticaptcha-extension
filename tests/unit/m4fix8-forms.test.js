import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { BRIDGE } from '../../src/shared/constants.js';
import { detectWidgets } from '../../src/content/detectors.js';
import { createForms } from '../../src/content/forms.js';
import { startScan } from '../../src/content/observer.js';
import { createRegistry } from '../../src/page/registry.js';

const RULES = { auto_submit: true };
const PICTURE = '<img alt="captcha">';
const PLAIN = `<form>${PICTURE}<input type="text" name="verify"></form>`;

const open = (t, body) => {
  const { window: win } = new JSDOM(`<body>${body}</body>`, { url: 'https://page.example/form' });
  t.after(() => win.close());
  return win;
};
// В браузере контрол с именем N становится собственным свойством N формы и закрывает метод прототипа.
// jsdom этого не делает, поэтому свойство ставим сами.
function shadow(doc, name) {
  const input = doc.querySelector(`[name="${name}"]`);
  Object.defineProperty(input.form, name, { configurable: true, value: input });
}
const formsOf = win => createForms({ win, entries: () => [], onLeave: () => {} });

test('поле с именем dispatchEvent не глушит сигнал form.submit(), второй раз форму не шлём', t => {
  const win = open(t, '<form id="f"><input name="dispatchEvent"></form>');
  shadow(win.document, 'dispatchEvent');
  const calls = [];
  win.HTMLFormElement.prototype.submit = () => calls.push('submit');
  createRegistry({ win, doc: win.document }).install();
  const forms = formsOf(win);
  win.addEventListener(BRIDGE.FORM_SUBMIT, () => calls.push('signal'));
  const form = win.document.getElementById('f');
  assert.equal(forms.maySubmit(form, RULES), true, 'до отправки страницей форма свободна');
  form.submit();
  assert.deepEqual(calls, ['signal', 'submit']);
  assert.equal(forms.maySubmit(form, RULES), false);
});

test('поле с именем elements не обрывает сканирование документа', t => {
  for (const [name, body, expected] of [
    ['у формы нет поля ответа', `<form><input name="elements">${PICTURE}</form>${PLAIN}`, ['verify']],
    ['поле привязано атрибутом form', `<form id="f"><input name="elements">${PICTURE}</form>
      <input type="text" name="code" form="f">${PLAIN}`, ['code', 'verify']],
  ]) {
    const { document } = open(t, body);
    shadow(document, 'elements');
    const found = [];
    const scan = startScan(document, profiles => found.push(...profiles.map(({ field }) => field.name)));
    t.after(scan.stop);
    assert.deepEqual(found, expected, name);
  }
});

test('поле с именем elements не прячет платёжное поле, привязанное атрибутом form', t => {
  for (const [extra, allowed] of [['', true], ['<input name="cvv" form="f">', false]]) {
    const win = open(t, `<form id="f"><input name="elements"><button type="submit">go</button></form>${extra}`);
    shadow(win.document, 'elements');
    assert.equal(formsOf(win).maySubmit(win.document.getElementById('f'), RULES), allowed, extra || 'без оплаты');
  }
});

test('роль поиска читается как список слов', t => {
  for (const [role, found] of [
    ['search form', 0], ['form search', 0], ['form searchbox', 0], ['form', 1], ['research', 1],
  ]) {
    const { document } = open(t, `<form role="${role}">${PICTURE}<input type="text" name="code"></form>`);
    assert.equal(detectWidgets(document).length, found, role);
  }
});
