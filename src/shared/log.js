import { storage } from './browser-shim.js';
import { LIMITS, STATE, STORAGE_KEYS } from './constants.js';

const events = new Set(['ready', ...Object.values(STATE)]);
const key = STORAGE_KEYS.LOG_RING;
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

export function logEvent(data, local = storage.local) {
  const entry = redact(data);
  pending = pending.catch(() => {}).then(async () => {
    const { [key]: ring = [] } = await local.get(key);
    await local.set({ [key]: [...ring, entry].slice(-LIMITS.LOG_RING) });
  });
  return pending;
}
