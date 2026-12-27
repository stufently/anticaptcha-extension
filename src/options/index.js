import { sendMessage } from '../shared/browser-shim.js';
import { MSG } from '../shared/constants.js';

const form = document.forms[0];
const output = document.querySelector('output');
const key = form.elements.api_key;
const save = form.querySelector('[type=submit]');
const test = form.querySelector('[type=button]');
test.onclick = () => { output.value = 'Тест соединения появится в M2.'; };

function showSavedKey() {
  key.value = '';
  key.required = false;
  key.placeholder = 'Ключ задан. Оставьте пустым, чтобы сохранить его.';
}

form.onsubmit = async event => {
  event.preventDefault();
  save.disabled = true;
  try {
    const payload = { api_base_url: form.elements.api_base_url.value };
    if (key.value) payload.api_key = key.value;
    const result = await sendMessage(MSG.SET_CONFIG, payload);
    if (!result.ok) throw new Error();
    showSavedKey();
    output.value = 'Настройки сохранены.';
  } catch {
    output.value = 'Не удалось сохранить. Проверьте HTTPS-адрес и ключ.';
  } finally {
    save.disabled = false;
  }
};

sendMessage(MSG.GET_CONFIG).then(result => {
  if (!result.ok) throw new Error();
  form.elements.api_base_url.value = result.api_base_url;
  if (result.hasKey) showSavedKey();
  save.disabled = false;
}).catch(() => { output.value = 'Не удалось прочитать настройки.'; });
