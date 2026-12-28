import {
  FORMAT, HTTP_STATUS, LIMITS, MSG, MS_PER_SECOND, PROTOCOL_VERSION, STATE as S, TASK_TYPES, TIMING,
} from '../shared/constants.js';
import { DEFAULTS, isAllowedHost } from '../shared/config.js';
import { REASON } from '../shared/reasons.js';
import { normalizePageUrl } from '../shared/url.js';
import { loopKey } from '../shared/uid.js';
import { canTransition, isTerminal, nextState } from './state-machine.js';

const working = new Set([S.QUEUED, S.SUBMITTED, S.POLLING]);
const transient = new Set(['network', 'timeout', 'server']);
// Ответ уже на странице. Для текста с картинки ручной повтор здесь законен: OCR ошибается.
const handed = new Set([S.INJECTED, S.INJECTED_WITH_ERROR]);
// Что вправе сообщить content. page_passed сюда не входит: его ставит completeFrame().
const reported = new Set([S.INJECTED, S.INJECTED_WITH_ERROR, S.FAILED]);
// Вид ошибки клиента API → причина (таблица в SPEC §7.2).
const messages = {
  unauthorized: REASON.UNAUTHORIZED,
  forbidden: REASON.FORBIDDEN,
  config: REASON.CONFIG,
  quota: REASON.QUOTA,
  too_large: REASON.TOO_LARGE,
  not_found: REASON.NOT_FOUND,
  task_failed: REASON.TASK_FAILED,
  empty_solution: REASON.TASK_FAILED, // сервис ответил, но решения не дал
  invalid_json: REASON.BAD_RESPONSE,
  invalid_response: REASON.BAD_RESPONSE,
};

function view(task) {
  const { taskId, tabId, frameId, widgetUid, type, state, attempts, error,
    createdAt, deadlineAt, hasToken } = task;
  return { taskId, tabId, frameId, widgetUid, type, state, attempts, error,
    createdAt, deadlineAt, hasToken };
}

function input(request, config) {
  const data = request.inputData ?? {};
  if (request.type === TASK_TYPES.IMAGE_TEXT) {
    return data.image ? { image: data.image } : null;
  }
  const site_key = request.siteKey ?? data.site_key;
  const page_url = normalizePageUrl(request.href ?? data.page_url, config.send_full_url);
  if (!page_url || typeof site_key !== 'string' || !FORMAT.SITE_KEY.test(site_key)) return null;
  if (config.api_key && decodeURIComponent(page_url).includes(config.api_key)) return null;
  const result = { site_key, page_url, render_mode: config.render_mode ?? DEFAULTS.render_mode };
  const action = request.action ?? data.action;
  if (request.type === TASK_TYPES.RECAPTCHA_V3 && typeof action === 'string' && action) result.action = action;
  return result;
}

const typeEnabled = (config, type) => config.types?.[type] ?? DEFAULTS.types[type];

export const hostOf = url => (URL.canParse(url) ? new URL(url).hostname.toLowerCase() : '');

// Списки сверяются с хостом документа, где стоит виджет. Во вложенном фрейме нечитаемый адрес — отказ,
// а чёрный список действует ещё и по вкладке: кнопка «выключить на хосте» вносит туда её хост.
// Белый список ограничивает автоматику: на задачу от «Решить сейчас» (manual) он не действует.
export function hostExcluded(config, { frameId = 0, host = '', tabHost = '', manual = false }) {
  const blocklist = { host_blocklist: config.host_blocklist };
  if (!isAllowedHost(manual ? blocklist : config, host)) return true;
  return frameId !== 0 && (!host || !isAllowedHost(blocklist, tabHost));
}

// Настройки могли смениться, пока задача ждала: выключенное в сеть больше не ходит (SPEC §8).
function switchedOff(task, config) {
  if (config.enabled === false) return REASON.DISABLED;
  if (!typeEnabled(config, task.type)) return REASON.TYPE_DISABLED;
  return hostExcluded(config, task) ? REASON.HOST_EXCLUDED : null;
}

export function createQueue({ apiClient, store, getConfig, sendToTab, log, timers = globalThis }) {
  const now = () => timers.now ? timers.now() : Date.now();
  const tasks = new Set();
  const byTab = new Map();
  const admitting = new Map(); // тикет приёма → его AbortController
  const navigated = new Map(); // tabId → Map(frameId → время смены документа)
  const missed = []; // уходы страниц, случившиеся, пока очередь не удалось прочитать
  const listeners = new Set();
  const stateListeners = new Set();
  let ready, timer, active;
  let unsaved = false; // состояние в памяти новее записанного
  const unconfirmed = new WeakMap(); // принятая в память задача → её собственная, ещё не удавшаяся запись

  function add(task) {
    tasks.add(task);
    if (!byTab.has(task.tabId)) byTab.set(task.tabId, new Set());
    byTab.get(task.tabId).add(task);
  }

  function remove(task, { quiet = false } = {}) {
    if (active === task) active = null;
    tasks.delete(task);
    byTab.get(task.tabId).delete(task);
    if (!byTab.get(task.tabId).size) byTab.delete(task.tabId);
    if (!isTerminal(task.state)) change(task, S.ABANDONED, null, { quiet });
  }

  // false — переход недопустим: ни состояние, ни причина не тронуты.
  function change(task, state, error = null, { quiet = false } = {}) {
    const next = nextState(task.state, state);
    if (next === task.state) return false;
    task.state = next;
    task.error = error;
    unsaved = true;
    if (task.state === S.TOKEN_READY) task.answeredAt = now();
    // Картинка нужна только до ответа на POST; держать мегабайты до закрытия вкладки незачем.
    if (task.type === TASK_TYPES.IMAGE_TEXT && task.state !== S.QUEUED) task.inputData = {};
    const entry = { event: task.state, taskId: task.taskId };
    Promise.resolve().then(() => log?.(entry)).catch(() => {});
    if (!quiet) announce(task);
    return true;
  }

  // DOM-маркеры (§10) обновляются только по TASK_UPDATE: молчаливая смена состояния
  // оставила бы страницу с индикатором «polling» после неудачи.
  function announce(task) {
    const message = { v: PROTOCOL_VERSION, type: MSG.TASK_UPDATE,
      payload: { widgetUid: task.widgetUid, generation: task.generation, taskId: task.taskId,
        state: task.state, error: task.error } };
    try {
      Promise.resolve(sendToTab(task.tabId, message, { frameId: task.frameId })).catch(() => {});
    } catch {
      // Вкладка могла закрыться между переходом и доставкой.
    }
    for (const fn of stateListeners) Promise.resolve().then(() => fn(view(task))).catch(() => {});
  }

  // Отказ хранилища уходит вызывающему: иначе событие считалось бы записанным, а новый воркер о нём
  // не знал бы. Снимок целиком берётся в момент самой записи, поэтому следующая удачная догоняет
  // пропущенную и снятых задач не возвращает. Новую задачу (admitted) первой пишет только её собственная
  // запись: из чужой она пережила бы отказ странице и после сна воркера ушла бы в платный POST.
  async function save(admitted) {
    unsaved = false;
    try {
      await store.save(() => ({ tasks: [...tasks].filter(task => task === admitted || !unconfirmed.has(task)) }));
      unconfirmed.delete(admitted); // до следующей записи в цепочке: её снимок задачу уже включает
    } catch (error) {
      unsaved = true;
      throw error;
    }
  }
  const snapshot = () => ({ tasks: Array.from(tasks, view) });

  // Не прочитали — следующий вызов попробует снова: иначе один сбой держал бы очередь до сна воркера.
  function start() {
    return ready ??= restore().catch(error => {
      ready = null;
      throw error;
    });
  }

  async function restore() {
    const stored = await store.load();
    for (const task of stored?.tasks ?? []) {
      if (task.state === S.ABANDONED || (task.committedAt != null && !returning(task))) continue;
      if (task.posting) {
        task.posting = false;
        change(task, S.UNKNOWN, REASON.INTERRUPTED);
      } else if (task.state === S.QUEUED && (!task.inputData?.page_url || task.urlCut)) {
        change(task, S.FAILED, REASON.RESTARTED); // картинку и query не храним, а без них задача другая
      }
      // Ответ был на странице, а запись об уходе формы могла не удаться: окно считаем от ответа. Это
      // запрет на вторую платную задачу, а не доказательство прохода — leftAt остаётся пустым.
      if (task.state === S.TOKEN_READY || handed.has(task.state)) task.maybeLeftAt = task.answeredAt;
      add(task);
      if (task.committedAt != null || task.replaced) retire(task); // прежний таймер умер вместе с воркером
    }
    for (const leave of missed.splice(0)) leave();
    schedule();
    // Сбой записи очередь не ломает: unsaved остаётся, а каждый POST сперва записывает снимок сам.
    if (stored) await save().catch(() => {});
  }

  // Браузер об уходе страницы не повторит: не прочитали очередь — применим к ней после чтения.
  async function afterRestore(leave) {
    try {
      await start();
    } catch (error) {
      missed.push(leave);
      throw error;
    }
    if (!leave()) return;
    schedule();
    await save();
  }

  // След прежней попытки (replaced) место виджета не занимает: оно уже у повтора.
  const locate = ({ tabId, frameId = 0, widgetUid }) => [...(byTab.get(tabId) ?? [])]
    .find(task => task.frameId === frameId && task.widgetUid === widgetUid && !task.replaced);

  // Задача, на которую вправе ссылаться сообщение: тот же экземпляр content'а и тот же номер.
  // Запоздалый отчёт прежней задачи иначе применился бы к текущей на том же месте.
  function owned(ref) {
    const task = locate(ref);
    return task && task.generation === ref.generation && task.taskId === (ref.taskId ?? null) ? task : null;
  }

  // Чужое поколение — задача прежнего документа: новому её состояние не отдаём.
  const reusable = (task, { type, manual, generation }) => task.type === type && task.generation === generation
    && !isTerminal(task.state) && !(manual && type === TASK_TYPES.IMAGE_TEXT && handed.has(task.state));

  // Не записанную задачу ещё могут снять. Кто спросил о ней вторым, ждёт той же записи и получает тот же отказ.
  async function reuse(request, task) {
    await unconfirmed.get(task);
    return answer(request, task);
  }

  // Пока шла запись, место виджета мог занять запрос другого документа: remove() билетов не отменяет.
  // Успех о снятой задаче оставил бы страницу ждать ответа, которого не будет.
  const answer = (request, task) => (locate(request) === task
    ? { ok: true, task: view(task) } : { ok: false, error: REASON.TASK_CHANGED });

  // По задаче, чья форма ушла, узнаём вернувшуюся капчу. Пока новый документ не пришёл и не
  // загрузился, срока нет: сколько отвечает сервер, от нас не зависит. Дальше — окно NAV_WAIT_MS.
  const awaitingPage = task => task.leftAt != null && task.loadedAt == null;
  const windowEnd = task => Math.max(...[task.leftAt, task.committedAt, task.loadedAt, task.maybeLeftAt]
    .map(time => time ?? -Infinity)) + TIMING.NAV_WAIT_MS;
  const returning = task => awaitingPage(task) || now() < windowEnd(task);

  // Уборка в конце окна. До конца загрузки убирать рано: срок назначит completeFrame().
  function retire(task) {
    if (awaitingPage(task)) return;
    timers.setTimeout(() => {
      if (!tasks.has(task)) return;
      if (returning(task)) {
        retire(task);
        return;
      }
      remove(task, { quiet: true });
      save().catch(() => {});
    }, windowEnd(task) - now());
  }

  function commit(task, at) {
    task.committedAt = at;
    unsaved = true;
    retire(task);
  }

  // Неверный ответ возвращает страницу с той же капчей: без этой проверки решение и авто-сабмит
  // шли бы по кругу (SPEC §7.5). Ждать onCompleted нельзя: новый документ спрашивает раньше.
  // Прежняя задача при этом не прошла, даже если onCompleted уже назвал её page_passed.
  // Чужое поколение — тоже смена документа: само событие или его запись могли потеряться.
  function bounced(request) {
    const { tabId, frameId = 0 } = request;
    const back = [...(byTab.get(tabId) ?? [])].filter(task => task.frameId === frameId
      && (task.committedAt != null || task.generation !== request.generation)
      && returning(task) && task.loopKey === loopKey(request));
    for (const task of back) {
      change(task, S.FAILED, REASON.STILL_UNSOLVED, { quiet: true });
      if (task.committedAt == null) commit(task, now());
      // Человек решает заново: след отказал бы и повтору, когда истечёт новый токен.
      if (request.manual && task.replaced) remove(task);
    }
    return back.length > 0 && !request.manual;
  }

  // Запрос отправил документ, который фрейм уже покинул. Равные метки — ещё не «раньше»: билет
  // прежнего документа к этому времени уже отменил abandonFrame(), а спрашивает новый.
  function outdated({ tabId, frameId = 0, receivedAt = now() }) {
    const frames = navigated.get(tabId);
    return [0, frameId].some(id => receivedAt < frames?.get(id));
  }

  function refusal(request, config) {
    const { tabId, frameId = 0, widgetUid, type } = request;
    if (!Number.isInteger(tabId) || !Number.isInteger(frameId) || typeof widgetUid !== 'string' || !widgetUid ||
        !Object.hasOwn(DEFAULTS.types, type) || config.enabled === false ||
        !typeEnabled(config, type)) {
      return { ok: false, error: REASON.TYPE_DISABLED };
    }
    if (outdated(request)) return { ok: false, error: REASON.PAGE_CHANGED };
    return bounced(request) ? { ok: false, error: REASON.SAME_CAPTCHA } : null;
  }

  // Ответ, для которого картинка не нужна, или null. Спрашивают до загрузки байтов:
  // лишний GET капчи меняет код в сессии сайта и портит уже идущую задачу.
  async function peek(request) {
    await start();
    const refused = refusal(request, await getConfig());
    if (unsaved) await save(); // итог прежней задачи из bounced()
    if (refused) return refused;
    const previous = locate(request);
    return previous && reusable(previous, request) ? reuse(request, previous) : null;
  }

  // Тикет берут до первого ожидания (настройки, байты картинки): уход страницы отменяет приём, а
  // signal обрывает загрузку. Кто взял, тот и возвращает через release().
  function admit({ tabId, frameId = 0, receivedAt = now() }) {
    const controller = new AbortController();
    const ticket = { tabId, frameId, receivedAt, refused: null, signal: controller.signal };
    admitting.set(ticket, controller);
    return ticket;
  }

  const release = ticket => admitting.delete(ticket);

  function cancel(matches, reason) {
    for (const [ticket, controller] of admitting) {
      if (ticket.refused || !matches(ticket)) continue;
      ticket.refused = reason;
      controller.abort();
    }
  }

  async function enqueue(request, ticket = admit(request)) {
    try {
      return await place(request, ticket);
    } finally {
      release(ticket);
    }
  }

  async function place(request, ticket) {
    const { tabId, frameId = 0, widgetUid, type, generation } = request;
    await start();
    const config = await getConfig();
    // Дальше до самой постановки или ответа о прежней задаче ожиданий нет: отменить приём некому.
    if (ticket.refused) return { ok: false, error: ticket.refused };
    const refused = refusal(request, config);
    if (refused) {
      if (unsaved) await save();
      return refused;
    }
    const inputData = input(request, config);
    if (!inputData) return { ok: false, error: REASON.BAD_WIDGET };
    const previous = locate(request);
    const same = previous && previous.type === type && previous.generation === generation
      && previous.inputData?.site_key === inputData.site_key;
    const expired = request.expiredTaskId != null;
    let attempts = 1;
    if (expired) {
      // Только после reset() в content. Запоздалое событие старой задачи игнорируем.
      if (!same || previous.taskId !== request.expiredTaskId
          || !previous.hasToken || !canTransition(previous.state, S.EXPIRED)) {
        return { ok: false, error: REASON.TASK_CHANGED };
      }
      attempts = previous.attempts + 1;
    } else if (same && reusable(previous, request)) {
      const known = await reuse(request, previous);
      return ticket.refused ? { ok: false, error: ticket.refused } : known;
    }
    if ([...tasks].filter(t => t !== previous && working.has(t.state)).length >= LIMITS.MAX_ACTIVE_TASKS) {
      return { ok: false, error: REASON.TASK_LIMIT };
    }
    if (expired) {
      const event = { to: S.QUEUED, attempts: previous.attempts,
        max_attempts: config.max_attempts ?? DEFAULTS.max_attempts };
      const allowed = nextState(S.EXPIRED, event) === S.QUEUED;
      if (allowed && returning(previous)) {
        // Её ответ уже ушёл с формой: по этой записи узнаём проход и вернувшуюся капчу (SPEC §7.5).
        previous.replaced = true;
        retire(previous);
      } else change(previous, S.EXPIRED);
      if (!allowed) {
        change(previous, S.FAILED, REASON.ATTEMPTS);
        await save();
        return { ok: false, error: previous.error };
      }
      if (!previous.replaced) {
        tasks.delete(previous);
        byTab.get(tabId).delete(previous);
      }
    } else if (previous) remove(previous);
    const createdAt = now();
    const task = { tabId, frameId, widgetUid, generation, type, inputData, taskId: null, loopKey: loopKey(request),
      host: request.host ?? hostOf(request.href), tabHost: request.tabHost,
      manual: request.manual === true, // только из запроса: от прежней задачи признак не переходит
      state: expired ? S.QUEUED : S.DETECTED, attempts, hasToken: false, createdAt, nextAt: createdAt,
      deadlineAt: createdAt + (config.max_wait_s ?? DEFAULTS.max_wait_s) * MS_PER_SECOND,
      retries: 0, quotaRetry: false, posting: false, receivedAt: request.receivedAt ?? createdAt };
    if (!expired) change(task, S.QUEUED);
    add(task);
    const written = save(task);
    unconfirmed.set(task, written); // снимок берут не раньше следующей микрозадачи
    try {
      await written;
    } catch (error) {
      if (tasks.has(task)) remove(task, { quiet: true }); // странице отказали — платить не за что
      throw error;
    } finally {
      schedule(); // не раньше записи: иначе POST ушёл бы по задаче, которую сейчас снимем
    }
    // Страница ушла, пока шла запись: задачу уже сняли abandonTab() или abandonFrame().
    if (ticket.refused) return { ok: false, error: ticket.refused };
    return answer(request, task);
  }

  async function abandonTab(tabId) {
    cancel(ticket => ticket.tabId === tabId, REASON.TAB_CLOSED);
    navigated.delete(tabId);
    await afterRestore(() => {
      for (const task of byTab.get(tabId) ?? []) remove(task);
      return true;
    });
  }

  // Во фрейме новый документ. С верхним фреймом уходят и вложенные. Задача, чью форму этот фрейм
  // только что отправил, остаётся: её переход завершит completeFrame(), и по ней же bounced()
  // узнаёт вернувшуюся капчу. Вкладку не оповещаем: прежнего документа уже нет.
  async function abandonFrame({ tabId, frameId = 0, at = now() }) {
    if (frameId === 0 || !navigated.has(tabId)) navigated.set(tabId, new Map());
    navigated.get(tabId).set(frameId, at);
    // Всё, что пришло до этого события и не позже смены документа, принадлежит прежнему документу.
    const former = item => item.tabId === tabId && item.receivedAt <= at
      && (frameId === 0 || item.frameId === frameId);
    cancel(former, REASON.PAGE_CHANGED);
    await afterRestore(() => {
      const left = [...(byTab.get(tabId) ?? [])].filter(former);
      for (const task of left) {
        if (task.frameId !== frameId || !returning(task)) {
          remove(task, { quiet: true });
          continue;
        }
        // Документ, в который ушла форма, сам сменился: следующий onCompleted — уже не о нём.
        if (task.committedAt != null) task.superseded = true;
        else commit(task, at);
      }
      return left.length > 0;
    });
  }

  // Форма виджета ушла. Доказательство прохода — не сам уход, а завершённая навигация фрейма.
  // Сообщение само будит воркер: до восстановления очереди задачи в памяти ещё нет.
  async function depart(ref) {
    const at = now();
    await start();
    const task = owned(ref);
    if (!task || task.state !== S.INJECTED) return null;
    task.leftAt = at;
    await save();
    return view(task);
  }

  // Документ загрузился. page_passed — только если переход начался после отправки формы этого же
  // фрейма (committedAt), это загрузка того самого документа (не superseded) и она уложилась в
  // окно SPEC §7.5.
  async function completeFrame({ tabId, frameId = 0 }) {
    await start();
    const loaded = [...(byTab.get(tabId) ?? [])].filter(task => task.frameId === frameId
      && task.committedAt != null && awaitingPage(task));
    if (!loaded.length) return;
    for (const task of loaded) {
      task.loadedAt = now();
      unsaved = true;
      retire(task);
      if (task.state === S.INJECTED && !task.superseded && now() - task.leftAt <= TIMING.NAV_WAIT_MS) {
        change(task, S.PAGE_PASSED);
      }
    }
    await save();
  }

  // Один таймер для ближайшего запроса либо дедлайна, включая зависший HTTP.
  function schedule() {
    timers.clearTimeout(timer);
    const pending = [...tasks].filter(t => working.has(t.state));
    if (!pending.length) return;
    const wake = Math.min(active ? Infinity : pending[0].nextAt, ...pending.map(t => t.deadlineAt));
    timer = timers.setTimeout(tick, Math.max(0, wake - now()));
  }

  function tick() {
    let expired = false;
    for (const task of tasks) {
      if (working.has(task.state) && now() >= task.deadlineAt) {
        if (active === task) active = null;
        task.posting = false;
        change(task, S.FAILED, REASON.TIMEOUT);
        expired = true;
      }
    }
    if (expired) save().catch(() => {});
    const task = [...tasks].find(t => working.has(t.state));
    if (!active && task && task.nextAt <= now()) {
      active = task;
      run(task).catch(() => {
        if (active === task) {
          task.posting = false;
          change(task, S.FAILED, REASON.PROCESSING);
        }
      }).finally(() => {
        if (active === task) {
          active = null;
          schedule();
          save().catch(() => {});
        }
      });
    }
    schedule();
  }

  function retry(task, result) {
    const code = result.httpStatus;
    const kind = result.error?.kind;
    const temporary = code >= HTTP_STATUS.SERVER_ERROR || transient.has(kind);
    // Ключа идемпотентности у сервиса нет (docs/API.md). Повторять POST можно, только если ответа не
    // было вовсе; после таймаута, 5xx или оборванного тела задача могла быть заведена.
    const unsent = kind === 'network' && code == null;
    if (task.taskId == null && temporary && !unsent) {
      change(task, S.UNKNOWN, REASON.INTERRUPTED);
    } else if (code === HTTP_STATUS.NOT_FOUND || kind === 'not_found') {
      change(task, S.UNKNOWN, messages.not_found);
    } else if (code === HTTP_STATUS.TOO_MANY || kind === 'quota') {
      if (task.quotaRetry) change(task, S.FAILED, messages.quota);
      else {
        task.quotaRetry = true;
        task.nextAt = now() + TIMING.RETRY_429_MS;
      }
    } else if (temporary && task.retries < TIMING.NETWORK_RETRIES) {
      task.nextAt = now() + TIMING.POLL_BASE_MS * TIMING.RETRY_FACTOR ** task.retries++;
    } else {
      change(task, S.FAILED, temporary ? REASON.NO_ANSWER : messages[kind] ?? REASON.REQUEST_FAILED);
    }
  }

  async function run(task) {
    const create = task.taskId == null;
    const off = switchedOff(task, await getConfig());
    if (active !== task || isTerminal(task.state)) return;
    // Отмены у сервиса нет: за задачу, ответа на которую уже не дождёмся, не платим.
    const late = () => create && task.deadlineAt - now() < TIMING.POST_MIN_LEFT_MS;
    if (off || late()) {
      change(task, S.FAILED, off ?? REASON.TIMEOUT);
      return;
    }
    if (create) {
      task.posting = true;
      await save();
      if (active !== task) return;
      if (isTerminal(task.state)) { // страница отказалась от задачи, пока шла запись: платить не за что
        task.posting = false;
        return;
      }
      if (late()) { // запись могла идти долго
        task.posting = false;
        change(task, S.FAILED, REASON.TIMEOUT);
        return;
      }
    }
    const result = create ? await apiClient.createTask(task.type, task.inputData)
      : await apiClient.getTask(task.taskId, task.type);
    if (active !== task || now() >= task.deadlineAt) return;
    task.posting = false;
    if (isTerminal(task.state)) return; // страница отказалась от ответа, пока шёл запрос
    if (!result.ok || result.status === S.FAILED) return retry(task, result);
    task.retries = 0;
    if (create) {
      task.taskId = result.taskId;
      task.pollStarted = now();
      change(task, S.SUBMITTED);
      change(task, S.POLLING);
    }
    if (result.status === S.SOLVED) {
      const payload = { taskId: task.taskId, widgetUid: task.widgetUid, generation: task.generation, type: task.type };
      if (task.type === TASK_TYPES.IMAGE_TEXT) payload.text = result.text;
      else payload.token = result.token;
      change(task, S.TOKEN_READY);
      task.hasToken = payload.token != null || payload.text != null;
      // Не удерживаем очередь, пока content отвечает на сообщение.
      const delivery = sendToTab(task.tabId, { v: PROTOCOL_VERSION, type: MSG.TOKEN_DELIVER, payload },
        { frameId: task.frameId });
      Promise.resolve(delivery).then(reply => reply?.ok === true, () => false).then(accepted => {
        if (!tasks.has(task)) return;
        if (accepted) {
          for (const fn of listeners) Promise.resolve().then(() => fn(view(task))).catch(() => {});
        } else if (task.state === S.TOKEN_READY) {
          change(task, S.FAILED, REASON.NOT_DELIVERED);
          save().catch(() => {});
        }
      });
      return;
    }
    if (now() - task.pollStarted < TIMING.POLL_FAST_UNTIL_MS) task.interval = TIMING.POLL_BASE_MS;
    else task.interval = Math.min(TIMING.POLL_MAX_MS,
      Math.max(TIMING.POLL_SLOW_MS, task.interval * TIMING.POLL_BACKOFF));
    task.nextAt = now() + task.interval;
  }

  function onToken(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function onState(fn) {
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
  }

  // Отчёт content'а о том, что произошло с токеном на странице. Чужой номер или поколение —
  // отказ без побочных эффектов; переход проверяет машина состояний.
  async function report(ref, state, error = null) {
    await start();
    const task = owned(ref);
    if (!task || isTerminal(task.state) || !reported.has(state) || !change(task, state, error)) return null;
    await save();
    return view(task);
  }

  return { start, admit, release, peek, enqueue, snapshot, abandonTab, abandonFrame, completeFrame, depart, onToken, onState, report };
}
