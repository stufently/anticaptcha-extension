import { sendMessage } from '../shared/browser-shim.js';
import { MSG } from '../shared/constants.js';

const form = document.forms[0];
const output = document.querySelector('output');
const key = form.elements.api_key;
const save = form.querySelector('[type=submit]');
const test = form.querySelector('[type=button]');
// Классы ошибок api-client одним текстом на случай: в теле обработчика — только выбор.
const HEALTH_ERRORS = {
  config: 'Сначала заполните адрес сервиса и ключ.',
  unauthorized: 'Сервис отверг ключ.',
  forbidden: 'У ключа нет прав на этот метод.',
  not_found: 'Сервис не нашёл /health — проверьте адрес.',
  quota: 'Исчерпана квота активных задач.',
  too_large: 'Слишком большой запрос.',
  timeout: 'Сервис не ответил за отведённое время.',
  network: 'Соединение не установлено.',
  server: 'Сервис вернул ошибку.',
  invalid_json: 'Ответ сервиса не является JSON.',
  invalid_response: 'Сервис ответил не статусом healthy.',
};

test.onclick = async () => {
  test.disabled = true;
  output.value = 'Проверяю связь с сервисом…';
  try {
    const result = await sendMessage(MSG.TEST_CONNECTION);
    if (result.ok) {
      output.value = `Сервис отвечает: ${result.status ?? 'healthy'}.`;
    } else {
      output.value = HEALTH_ERRORS[result.error]
        ?? `Сервис не ответил${result.httpStatus ? ` (HTTP ${result.httpStatus})` : ''}.`;
    }
  } catch {
    output.value = 'Фон расширения не отвечает — перезагрузите расширение.';
  } finally {
    test.disabled = false;
  }
};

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
