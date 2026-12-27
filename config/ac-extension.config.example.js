/**
 * Baked configuration for the extension build (SPEC §12).
 *
 * Рабочий файл — JSON: скопировать `ac-extension.config.example.json` в
 * `config/ac-extension.config.json` (gitignored), подставить свои значения и
 * затем собрать. У MV3 service worker нет объекта `window`, и файлы настроек
 * он не исполняет (`eval` запрещён), поэтому `window.ANTICAPTCHA_BAKED_CONFIG`
 * ниже — только человекочитаемое описание схемы, его никто не читает.
 *
 * В headless-прогоне страницу настроек никто не открывает, а приоритет значений
 * такой —
 * chrome.storage.local (пользователь) > baked config > дефолты схемы.
 *
 * Реальный ключ `ac_...` в git не коммитится.
 */
window.ANTICAPTCHA_BAKED_CONFIG = {
  api_base_url: "https://anticaptcha.example.com",
  api_key: "ac_00000000000000000000000000000000",
  enabled: true,
  auto_solve: true,
  auto_submit: true,
  render_mode: "widget",
  send_full_url: false,
  max_wait_s: 180,
  max_attempts: 2,
  submit_delay_ms: 400,
  types: {
    turnstile: true,
    hcaptcha: true,
    recaptcha_v2: true,
    image_text: true,
    recaptcha_v3: false,
    yandex_smartcaptcha: false,
  },
};
