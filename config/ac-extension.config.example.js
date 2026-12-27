/**
 * Baked configuration for the extension build (SPEC §12).
 *
 * Копируем этот файл в `config/ac-extension.config.js` (gitignored) и подставляем
 * свои значения перед сборкой артефакта для автоматизации: в headless-прогоне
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
