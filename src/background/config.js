import { runtime, storage } from '../shared/browser-shim.js';
import { BAKED_PATH, STORAGE_KEYS } from '../shared/constants.js';
import { resolveConfig, validateConfig } from '../shared/config.js';

const key = STORAGE_KEYS.CONFIG;
let baked;

export function getBaked() {
  // Только локальный ресурс пакета, в том числе после замены JSON в unpacked.
  return baked ??= fetch(runtime.getURL(BAKED_PATH)).then(response => response.json());
}

export async function getConfig() {
  const stored = await storage.local.get(key);
  return resolveConfig(stored[key], await getBaked());
}

export async function setConfig(patch) {
  const { ok, errors, value } = validateConfig({ ...await getConfig(), ...patch });
  if (ok) {
    const stored = await storage.local.get(key);
    const next = { ...stored[key] };
    for (const field of Object.keys(patch)) {
      if (Object.hasOwn(value, field)) next[field] = value[field];
    }
    await storage.local.set({ [key]: next });
  }
  return { ok, errors };
}

export function onConfigChange(fn) {
  const listener = (changes, area) => {
    if (area === 'local' && changes[key]) getConfig().then(fn);
  };
  storage.onChanged.addListener(listener);
  return () => storage.onChanged.removeListener(listener);
}
