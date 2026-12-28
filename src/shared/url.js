export function normalizePageUrl(href, sendFullUrl = false) {
  if (typeof href !== 'string' || !/^https?:\/\/[^/\\\s]/i.test(href)) return null;
  try {
    const url = new URL(href);
    if (url.username || url.password) return null;
    const value = sendFullUrl === true ? href : url.origin + url.pathname;
    if (/ac_[\da-f]{32}/i.test(decodeURIComponent(value))) return null;
    return value;
  } catch {
    return null;
  }
}

/** Origin http(s)-адреса или null: about:, blob: и непрозрачные документы своего origin не дают. */
export function httpOrigin(href) {
  if (typeof href !== 'string' || !URL.canParse(href)) return null;
  const { protocol, origin } = new URL(href);
  return ['http:', 'https:'].includes(protocol) ? origin : null;
}

/** Хост совпал с одним из списка или лежит в его поддомене. */
export const hostMatches = (host, hosts = []) =>
  hosts.some(known => host === known || host.endsWith(`.${known}`));

function localIPv4(a, b, c, d) {
  return (a === 0 && b === 0 && c === 0 && d === 0)
    || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 169 && b === 254);
}

// Проверяем только hostname после нормализации URL (IDNA и численные IP), без DNS.
export function localImageHost(hostname) {
  const host = hostname.replace(/\.+$/, '');
  if (hostMatches(host, ['localhost', 'local', 'internal'])) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return localIPv4(...host.split('.').map(Number));
  if (!host.startsWith('[')) return false;
  // URL сериализует IPv4-mapped IPv6 двумя шестнадцатеричными группами.
  const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(host);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    return localIPv4(high >> 8, high & 255, low >> 8, low & 255);
  }
  // Остальное на «::» — это [::], [::1] и отменённый RFC 4291 IPv4-compatible ([::7f00:1] = 127.0.0.1):
  // публичных адресов здесь нет.
  if (host.startsWith('[::')) return true;
  const prefix = parseInt(host.slice(1), 16);
  return (prefix & 0xfe00) === 0xfc00 || (prefix & 0xffc0) === 0xfe80;
}
