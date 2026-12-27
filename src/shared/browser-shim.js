import { PROTOCOL_VERSION } from './constants.js';

const api = typeof FIREFOX !== 'undefined' && FIREFOX
  ? require('../vendor/webextension-polyfill.js')
  : globalThis.browser ?? globalThis.chrome;

export const runtime = api?.runtime;
export const storage = api?.storage;
export const tabs = api?.tabs;
export const webNavigation = api?.webNavigation;

// Chrome MV3 и Firefox поддерживают Promise без callback.
export async function sendMessage(type, payload = {}) {
  return runtime.sendMessage({ v: PROTOCOL_VERSION, type, payload });
}
