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
  RESYNC: 'resync', PING_EXTENSION: 'ping-extension',
};
export const BRIDGE = {
  SRC_CMD: 'anticaptcha-cmd', SRC_EVT: 'anticaptcha-evt',
  EVT_WIDGET_SEEN: 'widget-seen', EVT_RESULT: 'result',
  REGISTER: 'register', INJECT: 'inject', PROBE: 'probe', SOLVE: 'solve',
  RESET: 'reset', ENABLE_V3: 'enable-v3',
};
export const DOM_ATTR = {
  ROOT: 'data-anticaptcha', VERSION: 'data-anticaptcha-version',
  STATUS: 'data-anticaptcha-status', WIDGET: 'data-anticaptcha-widget',
  STATE: 'data-anticaptcha-state', TASK: 'data-anticaptcha-task',
  ERROR: 'data-anticaptcha-error', SUBMITTED: 'data-anticaptcha-submitted',
};
export const TIMING = {
  SCAN_DEBOUNCE_MS: 250, POLL_FAST_UNTIL_MS: 10000, POLL_BASE_MS: 1500,
  POLL_SLOW_MS: 3000, POLL_MAX_MS: 5000, POLL_BACKOFF: 1.5, RETRY_FACTOR: 2,
  NAV_WAIT_MS: 15000, REQUEST_TIMEOUT_MS: 15000,
  RETRY_429_MS: 10000, NETWORK_RETRIES: 3, V3_GRACE_MS: 3000,
  KEEPALIVE_MS: 20000, EXPIRY_POLL_MS: 2000, BRIDGE_ACK_MS: 1200,
};
export const LIMITS = {
  MAX_ACTIVE_TASKS: 20, BODY_MAX_BYTES: 5 * 1024 * 1024, IMAGE_MAX_SIDE: 4096,
  IMAGE_MAX_PIXELS: 4_000_000, LOG_RING: 50, TOKEN_LOG_PREFIX: 8,
};
export const EVENT_NAMES = {
  SOLVED: 'anticaptcha:solved', FAILED: 'anticaptcha:failed', STATUS: 'anticaptcha:status',
};
export const STORAGE_KEYS = {
  CONFIG: 'config', LOG_RING: 'log_ring', TASKS: 'tasks',
};
