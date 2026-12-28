import schema from '../shared/config-schema.json' with { type: 'json' };
import { cleanConfig, parseHosts, parseOrigins, validateConfig } from '../shared/config.js';
import { IMAGE_FETCH, SELECTORS, TASK_TYPES } from '../shared/constants.js';
import { t } from '../shared/i18n.js';

// Сами значения и их порядок даёт схема, здесь только подписи к ним.
const optionLabels = () => ({
  render_mode: { widget: t('options_render_widget'), page: t('options_render_page') },
  image_fetch: {
    [IMAGE_FETCH.OFF]: t('options_image_fetch_off'),
    [IMAGE_FETCH.SAME_ORIGIN]: t('options_image_fetch_same_origin'),
    [IMAGE_FETCH.ALLOWLIST]: t('options_image_fetch_allowlist'),
  },
  log_level: { silent: t('options_log_silent'), error: t('options_log_error'), info: t('options_log_info') },
});
const typeLabels = () => ({
  [TASK_TYPES.TURNSTILE]: t('options_type_turnstile'),
  [TASK_TYPES.HCAPTCHA]: t('options_type_hcaptcha'),
  [TASK_TYPES.RECAPTCHA_V2]: t('options_type_recaptcha_v2'),
  [TASK_TYPES.IMAGE_TEXT]: t('options_type_image_text'),
  [TASK_TYPES.RECAPTCHA_V3]: t('options_type_recaptcha_v3'),
  [TASK_TYPES.YANDEX_SMARTCAPTCHA]: t('options_type_yandex_smartcaptcha'),
});

const boxesOf = fieldset => [...fieldset.querySelectorAll(SELECTORS.INPUT)];
const READ = {
  boolean: control => control.checked,
  integer: control => control.valueAsNumber, // пустое поле — NaN, а не допустимый для задержки ноль
  string: control => control.value,
  array: (control, { items }) => (items === 'origin' ? parseOrigins : parseHosts)(control.value),
  object: control => Object.fromEntries(boxesOf(control).map(box => [box.value, box.checked])),
};
const WRITE = {
  boolean: (control, value) => { control.checked = value; },
  integer: (control, value) => { control.value = value; },
  string: (control, value) => { control.value = value; },
  array: (control, value) => { control.value = value.join('\n'); },
};

function build(control, name, rule) {
  const doc = control.ownerDocument;
  if (rule.enum) {
    const labels = optionLabels()[name];
    control.append(...rule.enum.map(value => {
      const option = doc.createElement('option');
      option.value = value;
      option.textContent = labels?.[value] ?? value;
      return option;
    }));
  } else if (rule.type === 'integer') {
    control.min = rule.minimum;
    control.max = rule.maximum;
  } else if (rule.type === 'object') {
    const labels = typeLabels();
    control.append(...Object.keys(rule.default).map(type => {
      const [label, box, text] = ['label', 'input', 'span'].map(tag => doc.createElement(tag));
      box.type = 'checkbox';
      box.value = type;
      text.textContent = labels[type] ?? type;
      label.append(box, text);
      return label;
    }));
  }
}

function refusal(control, rule) {
  const label = control.labels?.[0]?.querySelector(SELECTORS.LABEL_TEXT).textContent;
  if (rule.type === 'integer') return t('options_bad_number', label, rule.minimum, rule.maximum);
  if (rule.items === 'origin') return t('options_bad_origins');
  if (rule.type === 'array') return t('options_bad_hosts', label);
  return t('options_save_failed');
}

/** Контролы формы, связанные со схемой по имени. Ключ API сюда не входит: фон его не отдаёт. */
export function createConfigForm(form) {
  const names = Object.keys(schema).filter(name => name !== 'api_key' && form.elements[name]);
  let known = {};
  for (const name of names) build(form.elements[name], name, schema[name]);

  // Пока читаем конфиг, каждый флажок типа можно изменить независимо от остальных.
  const edited = new WeakSet();
  const markEdited = event => edited.add(event.target);
  form.addEventListener('input', markEdited);
  function untouched(control) {
    if (edited.has(control)) return false;
    if (control.type === 'checkbox') return control.checked === control.defaultChecked;
    if (control.options) return control.selectedIndex === 0;
    return control.value === control.defaultValue;
  }

  function fill(config) {
    form.removeEventListener('input', markEdited);
    known = config;
    const clean = cleanConfig(config);
    for (const name of names) {
      const control = form.elements[name];
      if (schema[name].type === 'object') {
        for (const box of boxesOf(control)) {
          if (untouched(box)) box.checked = clean[name][box.value];
        }
      } else if (untouched(control)) WRITE[schema[name].type](control, clean[name]);
    }
  }

  /** { patch } — только изменённое; { error, control } — первое негодное поле. */
  function collect() {
    const values = Object.fromEntries(names.map(name =>
      [name, READ[schema[name].type](form.elements[name], schema[name])]));
    const { errors } = validateConfig(values);
    const bad = names.find(name => errors.includes(name));
    if (bad) return { error: refusal(form.elements[bad], schema[bad]), control: form.elements[bad] };
    // Пока экран открыт, popup мог выключить хост: неизменённые поля затёрли бы его запись.
    return { patch: Object.fromEntries(Object.entries(values)
      .filter(([name, value]) => JSON.stringify(value) !== JSON.stringify(known[name]))) };
  }

  const accept = patch => { known = { ...known, ...patch }; };
  return { fill, collect, accept };
}
