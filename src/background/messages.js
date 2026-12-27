import { runtime, tabs } from '../shared/browser-shim.js';
import { isAllowedHost } from '../shared/config.js';
import { MSG, PROTOCOL_VERSION } from '../shared/constants.js';
import { getConfig, setConfig } from './config.js';

const HOST_PATTERN = /^(\*\.)?[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*$/i;
const NO_TASK = 'Задача не найдена: вкладка перезагружена или задача завершена.';

const FROM = {
  [MSG.WIDGET_DETECTED]: ['content'],
  [MSG.SOLVE_REQUEST]: ['popup'],
  [MSG.INJECT_RESULT]: ['content'],
  [MSG.SUBMITTED]: ['content'],
  [MSG.PING_EXTENSION]: ['content'],
  [MSG.GET_STATE]: ['popup', 'options'],
  // Контенту нужна только политика (auto_submit, submit_delay_ms); publicConfig ключ
  // не отдаёт, поэтому get-config открыт и для content-скрипта.
  [MSG.GET_CONFIG]: ['options', 'content'],
  [MSG.SET_CONFIG]: ['options'],
  [MSG.TEST_CONNECTION]: ['options'],
  [MSG.TOGGLE_HOST]: ['popup'],
};

function origin(sender) {
  const url = sender?.url ?? '';
  if (url === runtime.getURL('popup.html')) return 'popup';
  if (url === runtime.getURL('options.html')) return 'options';
  return sender?.tab ? 'content' : null;
}

export function hostOf(value) {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// Публичное представление конфига: ключ не уходит никогда, адрес — только если в
// него не попал ключ (частая ошибка копирования из строки авторизации).
function publicConfig(config) {
  const { api_key: key, ...rest } = config;
  let url = rest.api_base_url;
  try {
    if (key && (url.includes(key) || decodeURIComponent(url).includes(key))) url = '';
  } catch {
    url = '';
  }
  return { ...rest, api_base_url: url, hasKey: Boolean(key?.trim()) };
}

export function registerHandlers({ queue, apiClient } = {}) {
  async function readState() {
    return { ok: true, snapshot: queue.snapshot(), config: publicConfig(await getConfig()) };
  }

  // Порядок гейтов важен: любой отказ происходит ДО сетевого запроса (SPEC §8).
  async function detected(message, sender) {
    const payload = message.payload ?? {};
    const config = await getConfig();
    if (!config.enabled) return { ok: false, error: 'Расширение выключено.' };
    if (payload.manual !== true && !config.auto_solve) return { ok: false, error: 'Авто-решение выключено.' };
    const page = sender.tab?.url ?? payload.href;
    if (!isAllowedHost(config, hostOf(page))) return { ok: false, error: 'Хост исключён настройками.' };
    if (!config.api_base_url || !config.api_key) return { ok: false, error: 'Укажите адрес сервиса и ключ API.' };
    if (sender.tab?.id == null) return { ok: false, error: 'Не удалось определить вкладку.' };
    return queue.enqueue({
      tabId: sender.tab.id, frameId: sender.frameId ?? 0, widgetUid: payload.widgetUid,
      type: payload.type, siteKey: payload.siteKey, action: payload.action,
      href: payload.href ?? sender.tab.url, expiredTaskId: payload.expiredTaskId ?? null,
    });
  }

  async function solveNow(message, sender) {
    const tabId = message.payload?.tabId ?? sender.tab?.id;
    if (!Number.isInteger(tabId)) return { ok: false, error: 'Вкладка не указана.' };
    const config = await getConfig();
    if (!config.enabled) return { ok: false, error: 'Расширение выключено.' };
    if (!isAllowedHost(config, hostOf(sender.tab?.url))) return { ok: false, error: 'Хост исключён настройками.' };
    try {
      await tabs.sendMessage(tabId, { v: PROTOCOL_VERSION, type: MSG.SOLVE_REQUEST, payload: {} });
      return { ok: true };
    } catch {
      return { ok: false, error: 'На странице нет скрипта расширения — обновите её.' };
    }
  }

  async function report(message, sender) {
    const payload = message.payload ?? {};
    const task = queue.report({ tabId: sender.tab?.id, frameId: sender.frameId ?? 0, widgetUid: payload.widgetUid },
      payload.state, payload.error ?? null);
    return task ? { ok: true, task } : { ok: false, error: NO_TASK };
  }

  async function toggleHost(message) {
    const name = message.payload?.host?.toLowerCase();
    if (!HOST_PATTERN.test(name ?? '')) return { ok: false, error: 'Некорректное имя хоста.' };
    const config = await getConfig();
    const blocked = (config.host_blocklist ?? []).includes(name);
    if (message.payload?.block === blocked) return { ok: true, host: name, blocked };
    const host_blocklist = blocked
      ? config.host_blocklist.filter(host => host !== name)
      : [...config.host_blocklist, name];
    const { ok, errors } = await setConfig({ host_blocklist });
    return ok ? { ok: true, host: name, blocked: !blocked, host_blocklist } : { ok, errors };
  }

  async function health() {
    const result = await apiClient.health();
    return result.ok
      ? { ok: true, status: result.status, httpStatus: result.httpStatus }
      : { ok: false, error: result.error?.kind ?? 'network', httpStatus: result.httpStatus };
  }

  const routes = {
    [MSG.GET_STATE]: readState,
    [MSG.WIDGET_DETECTED]: detected,
    [MSG.SOLVE_REQUEST]: solveNow,
    [MSG.INJECT_RESULT]: report,
    [MSG.SUBMITTED]: report,
    [MSG.TOGGLE_HOST]: toggleHost,
    [MSG.TEST_CONNECTION]: health,
    [MSG.PING_EXTENSION]: () => ({ ok: true }),
    [MSG.GET_CONFIG]: async () => ({ ok: true, ...publicConfig(await getConfig()) }),
    [MSG.SET_CONFIG]: message => setConfig(message.payload ?? {}),
  };

  runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.v !== PROTOCOL_VERSION || sender?.id !== runtime.id) return false;
    const handler = routes[message.type];
    if (!handler || !FROM[message.type].includes(origin(sender))) return false;
    Promise.resolve()
      .then(() => handler(message, sender))
      .then(sendResponse, () => sendResponse({ ok: false, error: 'Внутренняя ошибка расширения.' }));
    return true;
  });

  return routes;
}
