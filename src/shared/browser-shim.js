import { PROTOCOL_VERSION } from './constants.js';

const api = typeof FIREFOX !== 'undefined' && FIREFOX
  ? require('../vendor/webextension-polyfill.js')
  : globalThis.browser ?? globalThis.chrome;

export const runtime = api?.runtime;
export const storage = api?.storage;
export const tabs = api?.tabs;
export const windows = api?.windows; // в Firefox для Android этого API нет
export const webNavigation = api?.webNavigation;
export const i18n = api?.i18n;

const RANDOM_BYTES = 16;

/** Случайный id. randomUUID есть только в secure context, а капча бывает и на http-странице. */
export function randomId() {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(RANDOM_BYTES)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

// Chrome MV3 и Firefox поддерживают Promise без callback.
export async function sendMessage(type, payload = {}) {
  return runtime.sendMessage({ v: PROTOCOL_VERSION, type, payload });
}
