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
