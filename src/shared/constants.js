export const EXT_ID_HINT = 'anticaptcha-extension@stufently.dev';
export const PROTOCOL_VERSION = 1;
export const BAKED_PATH = 'config/ac-extension.config.json';
export const MS_PER_SECOND = 1000;
export const TASK_TYPES = {
  TURNSTILE: 'turnstile', HCAPTCHA: 'hcaptcha', RECAPTCHA_V2: 'recaptcha_v2',
  IMAGE_TEXT: 'image_text', RECAPTCHA_V3: 'recaptcha_v3',
  YANDEX_SMARTCAPTCHA: 'yandex_smartcaptcha',
};
export const WIDGET_DEFAULT_FIELD = {
  [TASK_TYPES.TURNSTILE]: 'cf-turnstile-response',
  [TASK_TYPES.HCAPTCHA]: 'h-captcha-response',
  [TASK_TYPES.RECAPTCHA_V2]: 'g-recaptcha-response',
  [TASK_TYPES.RECAPTCHA_V3]: null,
  [TASK_TYPES.YANDEX_SMARTCAPTCHA]: null,
  [TASK_TYPES.IMAGE_TEXT]: null,
};
// Глобал и CSS-класс провайдера → тип капчи.
export const PROVIDERS = {
  grecaptcha: TASK_TYPES.RECAPTCHA_V2, hcaptcha: TASK_TYPES.HCAPTCHA, turnstile: TASK_TYPES.TURNSTILE,
};
export const WIDGET_CLASS = {
  'g-recaptcha': TASK_TYPES.RECAPTCHA_V2, 'h-captcha': TASK_TYPES.HCAPTCHA, 'cf-turnstile': TASK_TYPES.TURNSTILE,
};
// Хосты, с которых провайдер отдаёт api.js и iframe виджета; поддомены подходят.
export const PROVIDER_HOSTS = {
  [TASK_TYPES.RECAPTCHA_V2]: ['google.com', 'recaptcha.net'],
  [TASK_TYPES.HCAPTCHA]: ['hcaptcha.com'],
  [TASK_TYPES.TURNSTILE]: ['challenges.cloudflare.com'],
};
// RENDER_SITE_KEY — ключ из сообщения MAIN-мира (CONTRACT §2.6), SITE_KEY — то, что шлём сервису.
export const FORMAT = { RENDER_SITE_KEY: /^[0-9A-Za-z_-]{6,64}$/, SITE_KEY: /^[\w-]{1,100}$/ };
export const STATE = {
  IDLE: 'idle', DETECTED: 'detected', QUEUED: 'queued', SUBMITTED: 'submitted',
  POLLING: 'polling', TOKEN_READY: 'token_ready', INJECTED: 'injected',
  INJECTED_WITH_ERROR: 'injected_with_error', PAGE_PASSED: 'page_passed',
  SOLVED: 'solved', FAILED: 'failed', EXPIRED: 'expired', ABANDONED: 'abandoned',
  UNKNOWN: 'unknown',
};
export const PAGE_STATUS = {
  IDLE: 'idle', WORKING: 'working', SOLVED: 'solved', FAILED: 'failed',
};
export const MSG = {
  WIDGET_DETECTED: 'widget-detected', SOLVE_REQUEST: 'solve-request',
  TASK_UPDATE: 'task-update', TOKEN_DELIVER: 'token-deliver',
  INJECT_RESULT: 'inject-result', SUBMITTED: 'submitted',
  GET_STATE: 'get-state', SET_CONFIG: 'set-config', GET_CONFIG: 'get-config',
  TEST_CONNECTION: 'test-connection', TOGGLE_HOST: 'toggle-host',
  RESYNC: 'resync', PING_EXTENSION: 'ping-extension', MEASURE_IMAGE: 'measure-image',
};
// События webNavigation, после которых документ прежний, а разметка могла смениться. Оба есть
// в Chrome и в Firefox (45+/47+), поэтому подписка безусловная: опечатка обязана упасть.
export const SPA_NAVIGATION_EVENTS = ['onHistoryStateUpdated', 'onReferenceFragmentUpdated'];
export const BRIDGE = {
  SRC_CMD: 'anticaptcha-cmd', SRC_EVT: 'anticaptcha-evt',
  EVT_WIDGET_SEEN: 'widget-seen', EVT_RESULT: 'result',
  REGISTER: 'register', INJECT: 'inject', PROBE: 'probe', SOLVE: 'solve',
  RESET: 'reset', ENABLE_V3: 'enable-v3',
  // DOM-событие, а не postMessage: content обязан узнать о form.submit() до навигации.
  FORM_SUBMIT: 'anticaptcha-form-submit',
  // Обратное направление, content → мост: detail — строка JSON { name, detail }.
  ANNOUNCE: 'anticaptcha-announce',
};
// Все коды, которые вправе прийти из MAIN-мира. Любое другое значение content и фон меняют на
// UNKNOWN: текст ошибки страницы может нести токен или чужие данные (CONTRACT §2.6).
export const BRIDGE_ERROR = {
  BAD_TOKEN: 'bad_token', NO_CONTAINER: 'container_not_found', NO_FIELD: 'field_not_found',
  CALLBACK_MISSING: 'callback_not_found', CALLBACK_THREW: 'callback_threw',
  NO_PENDING: 'no_pending_execute', AMBIGUOUS: 'ambiguous_execute', RELEASED: 'released_to_provider',
  NO_RESET: 'reset_unavailable', NO_WIDGET_ID: 'widget_id_unknown', RESET_THREW: 'reset_threw',
  UNKNOWN: 'bridge_error',
};
export const DOM_ATTR = {
  ROOT: 'data-anticaptcha', VERSION: 'data-anticaptcha-version',
  STATUS: 'data-anticaptcha-status', WIDGET: 'data-anticaptcha-widget',
  STATE: 'data-anticaptcha-state', TASK: 'data-anticaptcha-task',
  ERROR: 'data-anticaptcha-error', SUBMITTED: 'data-anticaptcha-submitted',
};
export const ATTR_ON = '1'; // значение атрибутов-флагов DOM_ATTR
export const FIELD_EVENTS = ['input', 'change']; // чем страница узнаёт о записи в поле
export const TIMING = {
  SCAN_DEBOUNCE_MS: 250, POLL_FAST_UNTIL_MS: 10000, POLL_BASE_MS: 1500,
  POLL_SLOW_MS: 3000, POLL_MAX_MS: 5000, POLL_BACKOFF: 1.5, RETRY_FACTOR: 2,
  NAV_WAIT_MS: 15000, REQUEST_TIMEOUT_MS: 15000,
  RETRY_429_MS: 10000, NETWORK_RETRIES: 3, V3_GRACE_MS: 3000,
  // Меньше этого до дедлайна — платную задачу не создаём. Ниже минимума max_wait_s (30 с).
  POST_MIN_LEFT_MS: 10000,
  // Равен дефолту max_wait_s: дольше Promise страницы не держим, отдаём исход оригинала.
  V3_DEADLINE_MS: 180_000,
  // Опоздавший токен оригинала живёт две минуты: ждём свой меньше, чтобы запасной не протух.
  V3_LATE_HOLD_MS: 90_000,
  KEEPALIVE_MS: 20000, EXPIRY_POLL_MS: 2000, BRIDGE_ACK_MS: 1200,
  // Сколько ждём в DOM следов провайдера после сообщения моста о render().
  RENDER_CONFIRM_MS: 5000,
  // Следующий тик: обработчики submit страницы отработали, и defaultPrevented уже окончательный.
  SUBMIT_CONFIRM_MS: 0,
  // requestAnimationFrame в фоновой вкладке не приходит вовсе — дольше кадра не ждём.
  FRAME_WAIT_MS: 250,
  SUBMITTED_RETRY_MS: 300, // пауза перед единственным повтором submitted, который фон не принял
  IMAGE_LOAD_MS: 5000, CANVAS_POLL_MS: 200,
  // Chrome разрешает два captureVisibleTab в секунду; запас — на неточность таймеров.
  CAPTURE_INTERVAL_MS: 600, MEASURE_TIMEOUT_MS: 2000,
  POPUP_REFRESH_MS: 1000,
};
export const LIMITS = {
  MAX_ACTIVE_TASKS: 20, BODY_MAX_BYTES: 5 * 1024 * 1024, IMAGE_MAX_SIDE: 4096,
  IMAGE_MAX_PIXELS: 4_000_000, LOG_RING: 50, TOKEN_LOG_PREFIX: 8,
  MARKER_ERROR_CHARS: 160, // длина причины в data-anticaptcha-error
  TASK_ID_CHARS: 8, // сколько знаков номера задачи показывает popup
  BRIDGE_MAX_ENTRIES: 50, // контейнеров в реестре моста до чистки
  // Потолок скачиваемого файла: оригинал бывает больше лимита тела, ужимаем уже мы.
  IMAGE_FETCH_MAX_BYTES: 20 * 1024 * 1024,
  IMAGE_SOURCE_MAX_PIXELS: 40_000_000, // исходник до декодирования: растр RGBA не больше 160 МБ
  IMAGE_HEADER_BYTES: 256 * 1024, // где ищем размеры: у JPEG перед ними бывают EXIF и ICC
  CROP_TOLERANCE_PX: 1, // дробные координаты при масштабе страницы
  CAPTURE_ATTEMPTS: 3, // снимков на одну картинку: сдвиг страницы и лимит частоты проходят
  CANVAS_SAMPLE_SIDE: 512, // сторона копии, по которой решаем, нарисовано ли что-то на канве
  MIN_OPACITY: 0.1, // прозрачнее — на снимке будет фон, а не картинка
  MIN_VISIBLE_SHARE: 0.95, // какая доля картинки обязана остаться после обрезки предками
};
export const HTTP_STATUS = {
  OK: 200, REDIRECT: 300, BAD_REQUEST: 400, UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404,
  TOO_LARGE: 413, TOO_MANY: 429, SERVER_ERROR: 500,
};
export const POPUP_ID = {
  TASKS: 'tasks', HINTS: 'hints', REFUSAL: 'refusal', MANUAL: 'solve-now', TOGGLE: 'toggle-host', OPTIONS: 'options',
};
export const SELECTORS = {
  HEADING: 'h1', STATUS: '[role="status"]', OUTPUT: 'output', LABEL_TEXT: 'span',
  OPTIONS_SAVE: '[type=submit]', OPTIONS_TEST: '[type=button]',
  FORM: 'form',
  INPUT: 'input',
  RESPONSE_FIELDS: 'textarea,input',
  CAPTCHA_IMAGES: 'img, canvas',
  IFRAME: 'iframe[src]',
  SCRIPT: 'script[src]',
  RECAPTCHA_BADGE: '.grecaptcha-badge',
  PAYMENT: '[name*="card" i],[name*="cvv" i],[name*="cvc" i],[autocomplete*="cc-" i]',
  // Кнопка без type — тоже submit, но рядом с капчей это бывает «обновить»: явная важнее.
  SUBMIT: ['button[type="submit"]:not([disabled]), input[type="submit"]:not([disabled])',
    'button:not([type]):not([disabled])'],
  TEXT_INPUT: 'input:not([type]), input[type="text"], input[type="search"]',
  SEARCH_ROLE: '[role~="search"], [role~="searchbox"]', // role — список слов через пробел
};
// Нормализация картинки (SPEC §9.3). BODY_OVERHEAD_BYTES — запас на JSON вокруг base64.
export const IMAGE = {
  MIME: 'image/jpeg', QUALITY: 0.92, SHRINK_FACTOR: 0.8, MAX_ITERATIONS: 3,
  BODY_OVERHEAD_BYTES: 1024, BACKGROUND: '#fff', CAPTURE_FORMAT: 'png', RESIZE_QUALITY: 'high',
};
// Откуда фон берёт байты (SPEC §9.2): готовый data-URI, адрес картинки или снимок вкладки.
export const IMAGE_SOURCE = { DATA: 'data', URL: 'url', CAPTURE: 'capture' };
// Настройка image_fetch: с каких origin фону разрешено скачивать картинку (SPEC §9).
export const IMAGE_FETCH = { OFF: 'off', SAME_ORIGIN: 'same_origin', ALLOWLIST: 'allowlist' };
export const EVENT_NAMES = {
  SOLVED: 'anticaptcha:solved', FAILED: 'anticaptcha:failed', STATUS: 'anticaptcha:status',
};
export const STORAGE_KEYS = {
  CONFIG: 'config', LOG_RING: 'log_ring', TASKS: 'tasks',
};
