import { runtime, tabs } from '../shared/browser-shim.js';
import { isAllowedHost } from '../shared/config.js';
import { MSG, PROTOCOL_VERSION, TASK_TYPES } from '../shared/constants.js';
import { REASON, safeReason } from '../shared/reasons.js';
import { httpOrigin } from '../shared/url.js';
import { getConfig, setConfig } from './config.js';
import { hostExcluded, hostOf } from './queue.js';

export { hostOf };

const HOST_PATTERN = /^(\*\.)?[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*$/i;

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

export function registerHandlers({ queue, apiClient, loadImage } = {}) {
  async function readState() {
    await queue.start(); // popup сам будит воркер: пустой список до восстановления — неправда
    return { ok: true, snapshot: queue.snapshot(), config: publicConfig(await getConfig()) };
  }

  // Тикет — до первого await: пока читаются настройки и качается картинка, фрейм может уйти на
  // другой документ, а вкладка — закрыться.
  async function detected(message, sender) {
    const receivedAt = Date.now();
    const ticket = queue.admit({ tabId: sender.tab?.id, frameId: sender.frameId, receivedAt });
    try {
      return await admitted(message, sender, receivedAt, ticket);
    } finally {
      queue.release(ticket);
    }
  }

  // Порядок гейтов важен: любой отказ происходит ДО сетевого запроса (SPEC §8).
  async function admitted(message, sender, receivedAt, ticket) {
    const payload = message.payload ?? {};
    const gone = () => ({ ok: false, error: ticket.refused });
    const config = await getConfig();
    if (ticket.refused) return gone();
    if (!config.enabled) return { ok: false, error: REASON.DISABLED };
    if (payload.manual !== true && !config.auto_solve) return { ok: false, error: REASON.AUTO_SOLVE_OFF };
    // У фрейма свой документ: его адрес называет браузер, а не текст сообщения.
    const frameId = sender.frameId ?? 0;
    const site = { frameId, manual: payload.manual === true, tabHost: hostOf(sender.tab?.url),
      host: hostOf(frameId === 0 ? sender.tab?.url ?? payload.href : sender.url) };
    if (hostExcluded(config, site)) return { ok: false, error: REASON.HOST_EXCLUDED };
    if (!config.api_base_url || !config.api_key) return { ok: false, error: REASON.CONFIG };
    if (sender.tab?.id == null) return { ok: false, error: REASON.NO_TAB };
    const request = {
      ...site, tabId: sender.tab.id, widgetUid: payload.widgetUid,
      generation: payload.generation,
      type: payload.type, siteKey: payload.siteKey, action: payload.action, place: payload.place,
      href: payload.href ?? sender.tab.url, expiredTaskId: payload.expiredTaskId ?? null,
      receivedAt,
    };
    if (payload.type !== TASK_TYPES.IMAGE_TEXT) return queue.enqueue(request, ticket);
    // Задача заводится, только когда байты на руках (SPEC §9.4).
    const known = await queue.peek(request);
    if (ticket.refused) return gone();
    if (known) return known;
    // Origin документа — только из sender браузера: адресу из текста сообщения не доверяем.
    // У фрейма свой документ, поэтому sender.url, а не адрес вкладки.
    const loaded = await loadImage(payload.image, { id: request.tabId, frameId: request.frameId,
      widgetUid: request.widgetUid, generation: request.generation, origin: httpOrigin(sender.url), signal: ticket.signal });
    // Обрыв выглядит как сбой загрузки, а снимок ушедшей страницы просить незачем.
    if (ticket.refused) return gone();
    return loaded.ok ? queue.enqueue({ ...request, inputData: { image: loaded.image } }, ticket) : loaded;
  }

  // У сообщения из popup нет sender.tab: хост берём у вкладки, о которой popup просит.
  async function solveNow(message) {
    const tabId = message.payload?.tabId;
    if (!Number.isInteger(tabId)) return { ok: false, error: REASON.TAB_MISSING };
    const config = await getConfig();
    if (!config.enabled) return { ok: false, error: REASON.DISABLED };
    let tab;
    try {
      tab = await tabs.get(tabId);
    } catch {
      return { ok: false, error: REASON.TAB_CLOSED };
    }
    // Без адреса — служебная страница браузера: content-скрипта там нет.
    if (!tab?.url) return { ok: false, error: REASON.NO_CONTENT };
    // Белый список ограничивает автоматику, а не кнопку; чёрный по хосту документа с виджетом проверит admitted().
    if (!isAllowedHost({ host_blocklist: config.host_blocklist }, hostOf(tab.url))) {
      return { ok: false, error: REASON.HOST_EXCLUDED };
    }
    try {
      await tabs.sendMessage(tabId, { v: PROTOCOL_VERSION, type: MSG.SOLVE_REQUEST, payload: {} });
      return { ok: true };
    } catch {
      return { ok: false, error: REASON.NO_CONTENT };
    }
  }

  const refOf = ({ payload = {} }, sender) => ({ tabId: sender.tab?.id, frameId: sender.frameId ?? 0,
    widgetUid: payload.widgetUid, generation: payload.generation, taskId: payload.taskId });
  const answer = task => (task ? { ok: true, task } : { ok: false, error: REASON.NO_TASK });

  // Причина ложится в storage.session, поэтому здесь второй фильтр: первый стоит в content.
  const report = async (message, sender) => answer(
    await queue.report(refOf(message, sender), message.payload?.state, safeReason(message.payload?.error)));

  const departed = async (message, sender) => answer(await queue.depart(refOf(message, sender)));

  async function toggleHost(message) {
    const name = message.payload?.host?.toLowerCase();
    if (!HOST_PATTERN.test(name ?? '')) return { ok: false, error: REASON.BAD_HOST };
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
    [MSG.SUBMITTED]: departed,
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
      .then(sendResponse, () => sendResponse({ ok: false, error: REASON.INTERNAL }));
    return true;
  });

  return routes;
}
