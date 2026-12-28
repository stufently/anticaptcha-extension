import { storage } from './browser-shim.js';
import { DEFAULTS } from './config.js';
import { LIMITS, STATE, STORAGE_KEYS } from './constants.js';

const events = new Set(['ready', 'restore_failed', ...Object.values(STATE)]);
const errors = new Set(['restore_failed', STATE.FAILED, STATE.INJECTED_WITH_ERROR, STATE.UNKNOWN]);
const key = STORAGE_KEYS.LOG_RING;
const PREFIX = '[anticaptcha]';
// Уровень → что он пропускает в консоль.
const SHOWS = { silent: () => false, error: isError => isError, info: () => true };
let pending = Promise.resolve();

export function redact({ event, taskId, url, token }) {
  const entry = { time: Date.now(), event: events.has(event) ? event : 'unknown' };
  if (Number.isSafeInteger(taskId)) entry.taskId = taskId;
  if (typeof url === 'string' && URL.canParse(url)) {
    const { protocol, origin, pathname } = new URL(url);
    const path = origin + pathname;
    if (['http:', 'https:'].includes(protocol) && !/ac_/i.test(path) && !(token && path.includes(token))) {
      entry.url = path;
    }
  }
  if (typeof token === 'string' && token.length > LIMITS.TOKEN_LOG_PREFIX && !/ac_|[?#]/i.test(token)) {
    entry.token = token.slice(0, LIMITS.TOKEN_LOG_PREFIX) + '…';
  }
  return entry;
}

// Уровень читаем на каждое событие: смена в настройках действует без перезапуска фона.
async function print(entry, readConfig) {
  const level = await Promise.resolve().then(readConfig).then(config => config.log_level).catch(() => null);
  const shows = Object.hasOwn(SHOWS, level) ? SHOWS[level] : SHOWS[DEFAULTS.log_level];
  const isError = errors.has(entry.event);
  if (shows(isError)) console[isError ? 'error' : 'info'](PREFIX, entry);
}

/**
 * Уровень log_level управляет только консолью, кольцо пишется всегда. Читалку конфига передаёт фон:
 * значение, вшитое в сборку, знает только он. Без неё действует уровень по умолчанию.
 */
export async function logEvent(data, local = storage.local, readConfig = () => DEFAULTS) {
  const entry = redact(data);
  const printed = print(entry, readConfig);
  pending = pending.catch(() => {}).then(async () => {
    const { [key]: ring = [] } = await local.get(key);
    await local.set({ [key]: [...ring, entry].slice(-LIMITS.LOG_RING) });
  });
  await Promise.all([pending, printed]);
}
