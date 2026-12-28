import { sendMessage } from '../shared/browser-shim.js';
import { DEFAULTS } from '../shared/config.js';
import { MSG, SELECTORS } from '../shared/constants.js';
import { t, translatePage } from '../shared/i18n.js';
import { createConfigForm } from './form.js';

const form = document.forms[0];
const output = document.querySelector(SELECTORS.OUTPUT);
const key = form.elements.api_key;
const save = form.querySelector(SELECTORS.OPTIONS_SAVE);
const test = form.querySelector(SELECTORS.OPTIONS_TEST);
// Классы ошибок api-client одним текстом на случай: в теле обработчика — только выбор.
const HEALTH_ERRORS = {
  config: t('health_config'),
  unauthorized: t('health_unauthorized'),
  forbidden: t('health_forbidden'),
  not_found: t('health_not_found'),
  quota: t('health_quota'),
  too_large: t('health_too_large'),
  timeout: t('health_timeout'),
  network: t('health_network'),
  server: t('health_server'),
  invalid_json: t('health_invalid_json'),
  invalid_response: t('health_invalid_response'),
};

translatePage(document);
const settings = createConfigForm(form);
let operation = 0;
form.addEventListener('input', () => {
  if (output.value === t('options_saved')) output.value = '';
});

test.onclick = async () => {
  const op = ++operation;
  test.disabled = true;
  output.value = t('options_testing');
  try {
    const result = await sendMessage(MSG.TEST_CONNECTION);
    if (op !== operation) return;
    if (result.ok) {
      output.value = t('options_test_ok', result.status ?? 'healthy');
    } else {
      output.value = HEALTH_ERRORS[result.error]
        ?? (result.httpStatus ? t('health_http', result.httpStatus) : t('health_no_answer'));
    }
  } catch {
    if (op === operation) output.value = t('options_no_background');
  } finally {
    if (op === operation) test.disabled = false;
  }
};

function showSavedKey() {
  key.required = false;
  key.placeholder = t('options_key_saved');
}

form.onsubmit = async event => {
  event.preventDefault();
  if (save.disabled) return;
  operation += 1;
  const { patch, error, control } = settings.collect();
  if (error) {
    test.disabled = false;
    output.value = error;
    control.focus();
    return;
  }
  save.disabled = true;
  test.disabled = true;
  output.value = '';
  try {
    const submitted = key.value;
    const payload = submitted ? { ...patch, api_key: submitted } : patch;
    const result = await sendMessage(MSG.SET_CONFIG, payload);
    if (!result.ok) throw new Error();
    settings.accept(patch);
    showSavedKey();
    if (key.value === submitted) {
      key.value = '';
      const current = settings.collect();
      if (!current.error && !Object.keys(current.patch).length) output.value = t('options_saved');
    }
  } catch {
    output.value = t('options_save_failed');
  } finally {
    save.disabled = false;
    test.disabled = false;
  }
};

sendMessage(MSG.GET_CONFIG).then(result => {
  if (!result.ok) throw new Error();
  settings.fill(result);
  if (result.hasKey) showSavedKey();
  save.disabled = false;
}).catch(() => {
  // «Сохранить» остаётся закрытой: на экране умолчания, а не настройки пользователя.
  settings.fill(DEFAULTS);
  output.value = t('options_read_failed');
}).finally(() => {
  test.disabled = false;
});
