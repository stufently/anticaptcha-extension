import schema from './config-schema.json' with { type: 'json' };

export const DEFAULTS = Object.fromEntries(
  Object.entries(schema).map(([key, rule]) => [key, rule.default]),
);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function normalizeBaseUrl(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw.trim()) || /[?#\\]/.test(raw)) return '';
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password) return '';
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) return '';
    return url.href.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function resolveConfig(stored, baked) {
  const config = structuredClone(DEFAULTS);
  for (const layer of [baked, stored]) {
    if (!record(layer)) continue;
    for (const key of Object.keys(DEFAULTS)) {
      if (!Object.hasOwn(layer, key)) continue;
      config[key] = key === 'types' && record(layer.types)
        ? { ...config.types, ...layer.types } : layer[key];
    }
  }
  return config;
}

function valid(rule, value) {
  if (rule.enum) return rule.enum.includes(value);
  switch (rule.type) {
    case 'integer':
      return Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum;
    case 'array':
      return Array.isArray(value) && value.every(item => typeof item === rule.items && item.trim());
    case 'object':
      return record(value) && Object.entries(value).every(([key, flag]) =>
        Object.hasOwn(rule.default, key) && typeof flag === 'boolean');
    default:
      return typeof value === rule.type;
  }
}

export function validateConfig(raw = {}) {
  const value = resolveConfig(raw);
  value.api_base_url = normalizeBaseUrl(value.api_base_url);
  if (typeof value.api_key === 'string') value.api_key = value.api_key.trim();
  const errors = Object.keys(schema).filter(key => !valid(schema[key], value[key]));
  for (const key of ['api_base_url', 'api_key']) {
    if (!value[key] && !errors.includes(key)) errors.push(key);
  }
  return { ok: !errors.length, errors, value };
}

export function isAllowedHost({ host_allowlist = [], host_blocklist = [] }, host) {
  const name = host.toLowerCase().replace(/\.$/, '');
  const matches = pattern => {
    const rule = pattern.trim().toLowerCase().replace(/\.$/, '');
    return rule.startsWith('*.') ? name.endsWith(rule.slice(1)) : name === rule;
  };
  return !host_blocklist.some(matches) && (!host_allowlist.length || host_allowlist.some(matches));
}
