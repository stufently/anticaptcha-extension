import schema from './config-schema.json' with { type: 'json' };
import { httpOrigin } from './url.js';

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

/**
 * Файл сборки правят руками, и схема его не проверяла. Поле приводим к виду, который хранит форма
 * настроек, а негодное отбрасываем: иначе оно роняло бы фон и не давало сохранить остальные.
 */
function cleanBaked(layer) {
  if (!record(layer)) return {};
  const clean = {};
  for (const [key, rule] of Object.entries(schema)) {
    if (!Object.hasOwn(layer, key)) continue;
    const value = CLEAN[key]?.(layer[key]) ?? CLEAN[rule.type]?.(layer[key], rule) ?? layer[key];
    if (valid(rule, value)) clean[key] = value;
  }
  return clean;
}

// Одно представление ключа на всех: его ищут в адресах и отправляют сервису.
const normalizeKey = value => (typeof value === 'string' ? value.trim() : value);

export function resolveConfig(stored, baked) {
  const config = structuredClone(DEFAULTS);
  const clean = cleanBaked(baked);
  for (const layer of [clean, stored]) {
    if (!record(layer)) continue;
    for (const key of Object.keys(DEFAULTS)) {
      if (!Object.hasOwn(layer, key)) continue;
      config[key] = key === 'types' && record(layer.types)
        ? { ...config.types, ...layer.types } : layer[key];
    }
  }
  config.api_key = normalizeKey(config.api_key);
  // «Только эти сайты» из сборки прочитать не удалось, а своего списка пользователь не сохранил.
  // Пустой список значил бы «на всех сайтах», поэтому сохранённое enabled здесь не действует.
  const listed = baked?.host_allowlist;
  const meant = Array.isArray(listed) ? listed.length > 0 : Boolean(listed);
  if (meant && !clean.host_allowlist?.length && !config.host_allowlist?.length) config.enabled = false;
  return config;
}

/** Готовый конфиг для показа: негодное поле становится умолчанием. */
export const cleanConfig = config => resolveConfig(undefined, config);

const ITEM = {
  host: item => typeof item === 'string' && parseHost(item) === item,
  // Точный origin: ни пути, ни *., ни порта по умолчанию — сравниваем потом строкой.
  origin: item => typeof item === 'string' && httpOrigin(item) === item && !item.includes('*'),
};

// Только схема, хост и порт. Сам хост разбирает URL: кириллица станет punycode, а порт по
// умолчанию исчезнет — как в origin картинки, с которым его потом сравнивают.
const ORIGIN_LINE = /^https?:\/\/[^/?#\\@\s]+\/?$/i;

function parseOrigin(line) {
  const origin = typeof line === 'string' && ORIGIN_LINE.test(line) ? httpOrigin(line) : null;
  return origin && ITEM.origin(origin) ? origin : null;
}

/** Список origin из поля настроек: по одному в строке. null — в списке есть не-origin. */
export function parseOrigins(text) {
  const origins = text.split(/\s+/).filter(Boolean).map(parseOrigin);
  return origins.includes(null) ? null : [...new Set(origins)];
}

const HOST_LINE = /^(\*\.)?([^*%/?#\\@\s]+)$/;

// Хост разбирает URL: isAllowedHost сравнивает с hostname страницы, а там punycode и нижний регистр.
function parseHost(line) {
  const [, mask = '', name] = (typeof line === 'string' && HOST_LINE.exec(line)) || [];
  if (!name || !URL.canParse(`http://${name}`)) return null;
  const { host, hostname } = new URL(`http://${name}`);
  return host === hostname ? mask + hostname : null;
}

/** Список хостов из поля настроек: по одному в строке. null — в списке есть не-хост. */
export function parseHosts(text) {
  const hosts = text.split(/[\s,]+/).filter(Boolean).map(parseHost);
  return hosts.includes(null) ? null : [...new Set(hosts)];
}

const CLEAN = {
  api_base_url: value => normalizeBaseUrl(value),
  array: (value, { items }) => {
    const list = typeof value === 'string' ? value.split(/[\s,]+/) : value;
    if (!Array.isArray(list)) return undefined;
    return list.map(items === 'origin' ? parseOrigin : parseHost).filter(ITEM[items]);
  },
  object: (value, rule) => (record(value)
    ? Object.fromEntries(Object.entries(value).filter(([key, flag]) => valid(rule, { [key]: flag }))) : undefined),
};

function valid(rule, value) {
  if (rule.enum) return rule.enum.includes(value);
  switch (rule.type) {
    case 'integer':
      return Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum;
    case 'array':
      return Array.isArray(value) && value.every(ITEM[rule.items]);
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
