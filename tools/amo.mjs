// Клиент API addons.mozilla.org (AMO) v5 для tools/sign-firefox.mjs: чтение версии, исходники, скачивание.
// Новую версию отправляет web-ext, а ждём и скачиваем сами: опрос web-ext обрывается на первом же 5xx, и он шлёт
// токен на любой адрес из file.url.
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const AMO_BASE_URL = 'https://addons.mozilla.org/api/v5/';
const MINUTE = 60_000;
/** Сумма дедлайнов меньше timeout-minutes у job sign в release.yml: это держит юнит. */
export const DEADLINES = {
  LOOKUP_MS: 5 * MINUTE,
  SUBMIT_MS: 20 * MINUTE,
  SOURCE_MS: 5 * MINUTE,
  APPROVAL_MS: 30 * MINUTE,
  DOWNLOAD_MS: 5 * MINUTE,
};
const POLL_INTERVAL_MS = 15_000;
const REQUEST_TIMEOUT_MS = MINUTE;
const TOKEN_LIFETIME_S = 240; // AMO принимает не больше пяти минут
const MAX_DETAIL = 500;
const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const TOO_MANY_REQUESTS = 429;
const NOT_FOUND = 404;
const DENIED = [401, 403];

/** Убирает из текста секреты и любой JWT. */
export const redactor = secrets => text =>
  secrets.reduce((result, secret) => result.replaceAll(secret, '***'), String(text).replace(JWT, '***'));

const base64url = value => Buffer.from(JSON.stringify(value)).toString('base64url');

function signToken(issuer, secret) {
  const iat = Math.floor(Date.now() / 1000);
  const claims = { iss: issuer, jti: randomUUID(), iat, exp: iat + TOKEN_LIFETIME_S };
  const body = `${base64url({ alg: 'HS256', typ: 'JWT' })}.${base64url(claims)}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

/** Сбой, который может пройти сам: сеть, 429, 5xx, ещё не одобренная версия. */
class NotYet extends Error {}

export function createAmo({ issuer, secret, baseUrl = AMO_BASE_URL, deadlines = DEADLINES, interval = POLL_INTERVAL_MS }) {
  const redact = redactor([issuer, secret]);

  async function request(url, options, timeout) {
    // Токен — только самому AMO. При переходе на чужой origin заголовок Authorization снимает fetch.
    const own = url.origin === new URL(baseUrl).origin;
    const headers = own ? { Authorization: `JWT ${signToken(issuer, secret)}` } : {};
    let response;
    let bytes;
    try {
      response = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(timeout) });
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      throw new NotYet(`нет ответа (${error.cause?.code ?? error.name})`);
    }
    const { status } = response;
    if (status === TOO_MANY_REQUESTS || status >= 500) throw new NotYet(`HTTP ${status}`);
    if (own && DENIED.includes(status)) {
      throw new Error(`AMO отказал в доступе (HTTP ${status}): проверьте секреты AMO_JWT_ISSUER и AMO_JWT_SECRET `
        + 'и что дополнение принадлежит этому аккаунту');
    }
    if (!response.ok && status !== NOT_FOUND) {
      throw new Error(`AMO ответил HTTP ${status}: ${redact(bytes).slice(0, MAX_DETAIL)}`);
    }
    return { found: response.ok, bytes };
  }

  /** Повторяет attempt, пока он бросает NotYet, но не дольше limit. */
  async function until(what, limit, attempt) {
    const deadline = Date.now() + limit;
    for (;;) {
      try {
        return await attempt(Math.min(REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now())));
      } catch (error) {
        if (!(error instanceof NotYet)) throw error;
        if (Date.now() + interval >= deadline) {
          throw new Error(`${what}: время вышло, последнее состояние — ${error.message}`, { cause: error });
        }
      }
      await delay(interval);
    }
  }

  // Префикс v — поиск по номеру версии, а не по числовому id.
  const versionUrl = (guid, version) =>
    new URL(`addons/addon/${encodeURIComponent(guid)}/versions/v${version}/`, baseUrl);

  async function readVersion(guid, version, timeout) {
    const { found, bytes } = await request(versionUrl(guid, version), {}, timeout);
    if (!found) return null;
    try {
      return JSON.parse(bytes);
    } catch {
      throw new NotYet('ответ не JSON');
    }
  }

  return {
    /** Версия или null, если AMO её не знает. */
    version: (guid, version) => until('чтение версии', deadlines.LOOKUP_MS,
      timeout => readVersion(guid, version, timeout)),

    /** Ждёт одобрения. check бросает ошибку, если ждать уже нечего. */
    approved: (guid, version, check) => until('ожидание одобрения', deadlines.APPROVAL_MS, async timeout => {
      const info = await readVersion(guid, version, timeout);
      if (!info) throw new Error(`версия ${version} пропала из AMO`);
      check(info);
      if (info.file?.status !== 'public') throw new NotYet(`file.status = ${info.file?.status}`);
      return info;
    }),

    /** PATCH с тем же архивом повторять безопасно. */
    attachSource: (guid, version, archive) => until('загрузка исходников', deadlines.SOURCE_MS, async timeout => {
      const body = new FormData();
      body.set('source', new File([archive], 'source.zip'));
      const { found } = await request(versionUrl(guid, version), { method: 'PATCH', body }, timeout);
      if (!found) throw new Error(`версия ${version} пропала из AMO`);
    }),

    download: url => until('скачивание подписанного xpi', deadlines.DOWNLOAD_MS, async timeout => {
      const { found, bytes } = await request(new URL(url, baseUrl), {}, timeout);
      if (!found) throw new Error('подписанный xpi не найден (HTTP 404)');
      return bytes;
    }),
  };
}
