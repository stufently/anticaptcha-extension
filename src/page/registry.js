import {
  BRIDGE, BRIDGE_ERROR as INJECT_ERROR, FIELD_EVENTS, LIMITS, PROVIDER_HOSTS, PROVIDERS, SELECTORS, STATE,
  TASK_TYPES as T, TIMING, WIDGET_CLASS, WIDGET_DEFAULT_FIELD,
} from '../shared/constants.js';
import { pathOfUid, uidFromPath, widgetUid } from '../shared/uid.js';
import { hostMatches } from '../shared/url.js';

export { INJECT_ERROR };

// hCaptcha и Turnstile в режиме совместимости заводят в своём контейнере и поле reCAPTCHA.
const COMPAT_FIELD = WIDGET_DEFAULT_FIELD[T.RECAPTCHA_V2];

const HANDLERS = ['callback', 'expired-callback', 'error-callback'];
const OPTIONS = [...HANDLERS, 'sitekey', 'response-field-name'];
const ATTRS = [...OPTIONS, 'onload'];
const attrName = name => `data-${name}`;
const SCAN_SELECTOR = Object.keys(WIDGET_CLASS).map(name => `.${name}[data-sitekey]`).join(',');
// Кому разрешено поставить в window заглушку до присваивания API (см. pretrap).
const PRETRAP = ['hcaptcha', 'turnstile'];

const typeOfUid = uid => String(uid || '').split(':')[0];
const failure = error => ({ ok: false, state: STATE.FAILED, error });

// Имя ошибки выбирает страница: в нём может лежать токен, а чтение само может бросить. Проверка вида
// «похоже на идентификатор» пропустила бы короткий токен, поэтому список закрыт.
const ERROR_NAMES = new Set(['Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'TypeError', 'URIError', 'InvalidStateError', 'NotFoundError', 'NotSupportedError', 'SecurityError']);
const UNKNOWN_NAME = 'unknown';

function errorName(error) {
  try {
    const name = error?.name;
    return ERROR_NAMES.has(name) ? name : UNKNOWN_NAME;
  } catch {
    return UNKNOWN_NAME;
  }
}

// log(event, details) получает только коды и имена ошибок: ни токена, ни URL, ни message.
// onSeen(widget) вызывается при каждом подтверждённом render и при первом execute пары v3.
export function createRegistry({ win, doc, log = () => {}, onSeen = () => {} }) {
  const root = () => doc.documentElement; // от корня путь совпадает с uid из detectors.js
  const entries = new Map(); // контейнер → запись
  const aliases = new Map(); // uid, который уже назвали content'у → запись
  const loaders = {}; // тип → имя функции из ?onload= скрипта провайдера
  const hooks = new WeakMap(); // оригинал → обёртка
  const hooked = new WeakSet();
  const trapped = new WeakSet();
  const watched = new Set(); // имя глобала, под которым уже стоит наша обвязка
  const scripted = new Set(); // имена провайдеров, чей api.js виден в DOM
  const notified = new WeakMap(); // узел поля → значение, о котором страница уже знает; новый узел — новая память (noteFill)
  const v3Seen = new Map();
  const v3Pending = new Map();
  const later = win.setTimeout.bind(win);
  const { Event } = win; // страница могла бы подменить его позже
  const { dispatchEvent } = win.EventTarget.prototype;
  let v3Enabled = false;
  let openDialogs = 0;
  let installed = false;

  // Наша ошибка не должна сломать вызов провайдера на странице.
  function guard(fn) {
    try {
      return fn();
    } catch (error) {
      log('hook_failed', { name: errorName(error) });
      return undefined;
    }
  }

  // --- Перехват -----------------------------------------------------------

  function hook(fn, handler) {
    if (typeof fn !== 'function' || hooked.has(fn)) return fn;
    if (!hooks.has(fn)) {
      const proxy = new Proxy(fn, { apply: (target, self, args) => handler(target, self, args, proxy) });
      hooks.set(fn, proxy);
      hooked.add(proxy);
    }
    return hooks.get(fn);
  }

  // Аксессор ловит и готовое значение, и то, что провайдер присвоит позже.
  function trap(owner, key, convert) {
    const found = Object.getOwnPropertyDescriptor(owner, key);
    if (found && !found.configurable) {
      if (found.writable) owner[key] = convert(owner[key]);
      else log('hook_unavailable', { key });
      return;
    }
    let value = found?.get ? undefined : convert(owner[key]);
    Object.defineProperty(owner, key, {
      configurable: true,
      enumerable: found ? found.enumerable : true,
      get: found?.get ? () => convert(Reflect.apply(found.get, owner, [])) : () => value,
      set: found?.get
        ? next => { if (found.set) Reflect.apply(found.set, owner, [next]); }
        : next => { value = convert(next); },
    });
  }

  function hookProvider(provider, name) {
    if (!provider || !['object', 'function'].includes(typeof provider) || trapped.has(provider)) return provider;
    trapped.add(provider);
    guard(() => trap(provider, 'render', fn => hook(fn, onRender(name))));
    if (name === 'grecaptcha') {
      guard(() => trap(provider, 'execute', fn => hook(fn, onExecute)));
      guard(() => trap(provider, 'enterprise', next => hookProvider(next, name)));
    }
    return provider;
  }

  // Обвязка готового объекта провайдера плюс аксессор на случай, что провайдер его заменит
  // (повторная загрузка api.js, upgrade-путь).
  function wrapGlobal(name, value) {
    if (watched.has(name)) return;
    watched.add(name);
    guard(() => hookProvider(value, name));
    guard(() => trap(win, name, next => hookProvider(next, name)));
  }

  // Аксессор ставится ДО присваивания: api.js присваивает глобал в своём исполнении, а
  // onload страницы вызывает render() следующим тиком (у Cloudflare — setTimeout(0) ещё до
  // присваивания), поэтому событие load у скрипта приходит слишком поздно — виджет уже
  // отрендерен, а sitekey и колбэки живут только в аргументах render.
  //
  // Заглушка — detached Element без методов. Она обязана проходить проверку самого загрузчика:
  //   Cloudflare: Zt = 'turnstile' in window && !Iu(xt) && !I(xt,Element) && !I(xt,HTMLCollection);
  //     при Zt истино пишется «Turnstile already has been loaded» и объект НЕ присваивается,
  //     поэтому own-свойство со значением undefined ломало виджет. Element даёт Zt = false.
  //   hCaptcha: a = !(!window.hcaptcha || !window.hcaptcha.render) — без .render считаем
  //     «API ещё нет», присваивание безусловное.
  //   grecaptcha — НЕ заглушаем: api.js делает `window.grecaptcha = window.grecaptcha || {}`
  //     и дописывает методы в тот же объект, так что Element остался бы вместо API. Там хватает
  //     wrapGlobal по мутации: stub Google сам добавляет скрипт, а настоящий API приходит по сети.
  function pretrap(name) {
    if (!PRETRAP.includes(name) || watched.has(name) || !scripted.has(name)) return;
    const found = Object.getOwnPropertyDescriptor(win, name);
    if (found?.get || (found && !found.configurable)) return;
    if (found?.value) return wrapGlobal(name, found.value);
    const stub = guard(() => doc.createElement('div'));
    if (!stub) return;
    let value = stub;
    if (guard(() => Object.defineProperty(win, name, {
      configurable: true,
      enumerable: found ? found.enumerable : true,
      get: () => value,
      set: next => { value = hookProvider(next, name); },
    })) === undefined) return;
    watched.add(name);
  }

  // Точка синхронизации: install, загрузка скрипта провайдера, мутации DOM, replay.
  function syncGlobals() {
    for (const name of Object.keys(PROVIDERS)) {
      if (watched.has(name)) continue;
      const current = guard(() => win[name]);
      if (current) wrapGlobal(name, current);
      else pretrap(name);
    }
  }

  // Хост api.js → имя глобала: PROVIDER_HOSTS хранит типы, а обвязка привязана к имени.
  const providerOf = hostname =>
    Object.keys(PROVIDERS).find(name => hostMatches(hostname, PROVIDER_HOSTS[PROVIDERS[name]]));

  function providerScript(script) {
    if (!URL.canParse(script.src)) return false;
    return Boolean(providerOf(new URL(script.src).hostname));
  }

  // hCaptcha и Turnstile могут поставить себя и в window.grecaptcha: тип определяет владелец.
  function typeOfRender(name, proxy) {
    const owner = ['hcaptcha', 'turnstile'].find(key => win[key]?.render === proxy);
    return PROVIDERS[owner ?? name];
  }

  const onRender = name => (target, self, args, proxy) => {
    const container = guard(() => resolveContainer(args[0]));
    const widgetId = Reflect.apply(target, self, args);
    guard(() => { if (container) capture(typeOfRender(name, proxy), self, container, args[1], widgetId); });
    return widgetId;
  };

  // Строка — id у reCAPTCHA и hCaptcha, CSS-селектор у Turnstile.
  function resolveContainer(target) {
    if (typeof target !== 'string') return target?.nodeType === 1 ? target : null;
    return doc.getElementById(target) ?? guard(() => doc.querySelector(target)) ?? null;
  }

  // --- Записи о виджетах --------------------------------------------------

  function makeEntry(container, type) {
    return {
      container, type, provider: null, widgetId: null, confirmed: false, announced: false,
      params: {}, attrs: {}, token: null, result: null,
    };
  }

  function entryFor(container, type) {
    if (!entries.has(container)) entries.set(container, makeEntry(container, type));
    return entries.get(container);
  }

  function syncAttrs(entry) {
    for (const name of ATTRS) {
      const value = entry.container.getAttribute(attrName(name));
      if (value !== null) entry.attrs[name] = value;
    }
    return entry;
  }

  const option = (entry, name) => entry.params[name] ?? entry.attrs[name] ?? null;
  const siteKeyOf = entry => String(option(entry, 'sitekey') ?? '').trim();
  const uidOf = entry => widgetUid(entry.type, siteKeyOf(entry), entry.container, root());
  const live = () => [...entries.values()].filter(entry => entry.container.isConnected);

  // Имя-строку ищем в window в момент вызова: функция могла появиться после render.
  function handler(entry, name) {
    const value = name === 'onload' ? entry.attrs.onload ?? loaders[entry.type] : option(entry, name);
    const fn = typeof value === 'string' ? win[value.trim()] : value;
    return typeof fn === 'function' ? fn : null;
  }

  // Убранный из DOM контейнер могут вернуть (модалка), поэтому чистим только при переполнении.
  function prune() {
    if (entries.size < LIMITS.BRIDGE_MAX_ENTRIES) return;
    for (const [container, entry] of entries) if (entry.announced && !container.isConnected) entries.delete(container);
    for (const [uid, entry] of aliases) if (entries.get(entry.container) !== entry) aliases.delete(uid);
  }

  function capture(type, provider, container, params, widgetId) {
    prune();
    const entry = syncAttrs(entryFor(container, type));
    const picked = OPTIONS.filter(name => params?.[name] != null).map(name => [name, params[name]]);
    Object.assign(entry, {
      type, provider, widgetId: widgetId ?? null, params: Object.fromEntries(picked), token: null, result: null,
    });
    // render без id виджета — неудачный: колбэки помним, но факт не подтверждаем.
    entry.confirmed = widgetId != null;
    if (entry.confirmed) announce(entry);
  }

  // Контейнер вне документа ещё не имеет пути: сообщим, когда его вставят.
  function announce(entry, uid = uidOf(entry)) {
    entry.announced = entry.container.isConnected;
    if (!entry.announced) return;
    aliases.set(uid, entry);
    onSeen({ uid, type: entry.type, siteKey: siteKeyOf(entry), hasCallback: option(entry, 'callback') !== null });
  }

  function elementAt(uid) {
    const path = pathOfUid(uid);
    if (!/^\d+(-\d+)*$/.test(path)) return null;
    const el = path.split('-').reduce((node, index) => node?.children[index], doc.body);
    const siteKey = el?.getAttribute(attrName('sitekey'))?.trim();
    // Разметка сдвинулась, и по этому пути уже чужой виджет.
    return el && (!siteKey || uid.startsWith(uidFromPath(typeOfUid(uid), siteKey, ''))) ? el : null;
  }

  // containerPath из имён тегов неоднозначен: годится только единственное совпадение.
  function elementByPath(containerPath) {
    if (typeof containerPath !== 'string' || !/^[\w-]+(>[\w-]+)*$/.test(containerPath)) return null;
    const matches = doc.querySelectorAll(`:root>${containerPath}`);
    return matches.length === 1 ? matches[0] : null;
  }

  function find(uid) {
    const known = aliases.get(uid);
    if (known?.container.isConnected) return known;
    const candidates = live().map(syncAttrs);
    let entry = candidates.find(item => uidOf(item) === uid);
    if (!entry) {
      // content мог назвать контейнером внутреннюю обёртку iframe провайдера.
      const el = elementAt(uid);
      entry = el && candidates.find(item => item.type === typeOfUid(uid) && item.container.contains(el));
    }
    if (entry) aliases.set(uid, entry);
    return entry ?? null;
  }

  // --- Атрибуты и скрипты -------------------------------------------------

  function adopt(el) {
    const known = entries.get(el);
    const className = Object.keys(WIDGET_CLASS).find(name => el.classList.contains(name));
    if (known) syncAttrs(known);
    else if (className && el.hasAttribute(attrName('sitekey'))) syncAttrs(entryFor(el, WIDGET_CLASS[className]));
  }

  function noteScript(script) {
    if (!URL.canParse(script.src)) return;
    const { hostname, searchParams } = new URL(script.src);
    const name = providerOf(hostname);
    if (!name) return;
    scripted.add(name);
    const onload = searchParams.get('onload');
    if (onload) loaders[PROVIDERS[name]] = onload;
    // Аксессор ставим сразу, а не в следующем syncGlobals: scan вызывается из install и из
    // колбэка мутаций, то есть до исполнения только что найденного скрипта.
    pretrap(name);
  }

  function scan(node) {
    if (node.nodeType === 1 && node.matches(SCAN_SELECTOR)) adopt(node);
    if (node.nodeType === 1 && node.localName === 'script') noteScript(node);
    if (!node.firstElementChild) return;
    node.querySelectorAll(SCAN_SELECTOR).forEach(adopt);
    node.querySelectorAll(SELECTORS.SCRIPT).forEach(noteScript);
  }

  function onMutations(records) {
    syncGlobals();
    for (const { type, target, addedNodes } of records) {
      if (type === 'attributes') adopt(target);
      else addedNodes.forEach(scan);
    }
    for (const entry of entries.values()) if (entry.confirmed && !entry.announced) announce(entry);
  }

  // --- Инъекция -----------------------------------------------------------

  // Сравниваем name в коде: имя приходит со страницы, в селектор его не подставляем.
  function fieldsOf(entry) {
    const own = option(entry, 'response-field-name');
    const base = WIDGET_DEFAULT_FIELD[entry.type];
    if (!base) return [];
    return [...entry.container.querySelectorAll(SELECTORS.RESPONSE_FIELDS)]
      .filter(({ name }) => name && (name === own || name.startsWith(base) || name === COMPAT_FIELD));
  }

  // Сеттер прототипа: React подменяет value на самом элементе и иначе не заметит запись.
  function setValue(field, value) {
    const { prototype } = field.localName === 'textarea' ? win.HTMLTextAreaElement : win.HTMLInputElement;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
  }

  // Токен обычно вписал content и сам послал события (SPEC §7.3). Повтор событий о том же
  // значении запустил бы обработчик страницы ещё раз, а он мог отправить форму. Сверять поле с токеном
  // мало: обработчик вправе его очистить, поэтому пустое значение прежнего не вытесняет. Ввод человека
  // (isTrusted) не запоминаем. Память привязана к узлу: если обработчик заменил само поле, о новом
  // сообщим ещё раз, и вызовов будет два (CONTRACT §2.6).
  function noteFill({ target, isTrusted }) {
    if (isTrusted || !(target instanceof win.HTMLInputElement || target instanceof win.HTMLTextAreaElement)) return;
    if (target.value !== '') notified.set(target, target.value);
  }

  function runCallback(entry, token) {
    if (option(entry, 'callback') === null) return null;
    const callback = handler(entry, 'callback');
    if (!callback) return INJECT_ERROR.CALLBACK_MISSING;
    try {
      Reflect.apply(callback, entry.container, [token]);
      return null;
    } catch {
      log(INJECT_ERROR.CALLBACK_THREW);
      return INJECT_ERROR.CALLBACK_THREW;
    }
  }

  function inject(uid, token, { containerPath, action } = {}) {
    if (typeOfUid(uid) === T.RECAPTCHA_V3) return injectV3(uid, token, action);
    if (typeof token !== 'string' || !token) return failure(INJECT_ERROR.BAD_TOKEN);
    let entry = find(uid);
    if (!entry) {
      const container = elementAt(uid) ?? elementByPath(containerPath);
      if (!container) return failure(INJECT_ERROR.NO_CONTAINER);
      entry = syncAttrs(entries.get(container) ?? makeEntry(container, typeOfUid(uid)));
    }
    // Повтор команды с тем же токеном не должен второй раз запустить обработчик страницы.
    if (entry.token === token) return entry.result;
    const fields = fieldsOf(entry);
    if (!fields.length && !handler(entry, 'callback')) return failure(INJECT_ERROR.NO_FIELD);
    entries.set(entry.container, entry);
    aliases.set(uid, entry);
    entry.token = token;
    entry.result = { ok: true, state: STATE.INJECTED, error: null };
    const unaware = fields.filter(field => notified.get(field) !== token);
    for (const field of fields) setValue(field, token);
    for (const field of unaware) {
      for (const type of FIELD_EVENTS) guard(() => field.dispatchEvent(new Event(type, { bubbles: true })));
    }
    const error = runCallback(entry, token);
    const result = { ok: true, state: STATE.INJECTED, error };
    if (entry.token === token) entry.result = result; // колбэк мог сам вызвать reset или render
    return result;
  }

  // Колбэки и подтверждение render остаются: reset провайдера не вызывает render заново.
  function reset(uid) {
    if (typeOfUid(uid) === T.RECAPTCHA_V3) {
      const pending = pendingFor(uid);
      pending.forEach(record => record.release());
      return pending.length ? { ok: true, state: STATE.IDLE, error: null } : failure(INJECT_ERROR.NO_PENDING);
    }
    const entry = find(uid);
    if (!entry) return failure(INJECT_ERROR.NO_CONTAINER);
    entry.token = null;
    entry.result = null;
    for (const field of fieldsOf(entry)) setValue(field, '');
    const name = Object.keys(PROVIDERS).find(key => PROVIDERS[key] === entry.type);
    const provider = [entry.provider, win[name], win[name]?.enterprise]
      .find(item => typeof item?.reset === 'function');
    if (!provider) return failure(INJECT_ERROR.NO_RESET);
    // reset() без id сбросил бы первый виджет страницы, возможно чужой.
    const alone = live().filter(({ type }) => type === entry.type).length === 1;
    if (entry.widgetId === null && !alone) return failure(INJECT_ERROR.NO_WIDGET_ID);
    try {
      provider.reset(...(entry.widgetId === null ? [] : [entry.widgetId]));
      return { ok: true, state: STATE.IDLE, error: null };
    } catch (error) {
      log('reset_threw', { name: errorName(error) });
      return failure(INJECT_ERROR.RESET_THREW);
    }
  }

  // --- reCAPTCHA v3 -------------------------------------------------------

  const v3Key = (siteKey, action) => JSON.stringify([siteKey, action]);
  const v3Uid = siteKey => uidFromPath(T.RECAPTCHA_V3, siteKey, '');
  const announceV3 = ({ siteKey, action }) => onSeen({
    uid: v3Uid(siteKey), type: T.RECAPTCHA_V3, siteKey, action, hasCallback: false,
  });
  // Путь в uid не сравниваем: detectors.js берёт его от тега <script>, если тот в <body>.
  const pendingFor = (uid, action) => [...v3Pending.values()].filter(record =>
    uid.startsWith(v3Uid(record.siteKey)) && (action == null || action === record.action));

  function onExecute(target, self, args) {
    const [siteKey, options] = args;
    const action = options?.action;
    // execute(widgetId) — это v2 invisible, его не трогаем.
    if (typeof siteKey !== 'string' || typeof action !== 'string') return Reflect.apply(target, self, args);
    const key = v3Key(siteKey, action);
    const pending = v3Pending.get(key);
    if (pending) return pending.promise;
    const first = !v3Seen.has(key);
    v3Seen.set(key, { siteKey, action });
    if (!v3Enabled) {
      if (first) guard(() => announceV3({ siteKey, action }));
      return Reflect.apply(target, self, args);
    }
    const record = shadow(key, { siteKey, action }, () => Reflect.apply(target, self, args));
    guard(() => announceV3(record));
    return record.promise;
  }

  function shadow(key, pair, callNative) {
    const native = new Promise(resolve => { resolve(callNative()); });
    const record = { ...pair, token: null, graceOver: false };
    record.promise = new Promise(resolve => {
      record.settle = value => {
        // Токен v3 одноразовый: следующий execute после ответа начинает новый цикл.
        if (v3Pending.get(key) === record) v3Pending.delete(key);
        resolve(value);
      };
    });
    record.release = () => record.settle(native);
    const endGrace = () => {
      record.graceOver = true;
      if (record.token) record.settle(record.token);
    };
    v3Pending.set(key, record);
    native.then(token => {
      if (!token) endGrace();
      else if (!record.graceOver) record.settle(token);
      else later(record.release, TIMING.V3_LATE_HOLD_MS);
    }, endGrace);
    later(endGrace, TIMING.V3_GRACE_MS);
    later(record.release, TIMING.V3_DEADLINE_MS);
    return record;
  }

  // Пустой токен — «сервис не решил»: Promise страницы получает исход оригинала.
  function resolveRecord(record, token) {
    if (typeof token !== 'string' || !token) {
      record.release();
      return failure(INJECT_ERROR.RELEASED);
    }
    record.token = token;
    if (record.graceOver) record.settle(token);
    return { ok: true, state: STATE.INJECTED, error: null };
  }

  function resolveV3(siteKey, action, token) {
    const record = v3Pending.get(v3Key(siteKey, action));
    return record ? resolveRecord(record, token) : failure(INJECT_ERROR.NO_PENDING);
  }

  function injectV3(uid, token, action) {
    const pending = pendingFor(uid, action);
    if (pending.length > 1) return failure(INJECT_ERROR.AMBIGUOUS);
    return pending.length ? resolveRecord(pending[0], token) : failure(INJECT_ERROR.NO_PENDING);
  }

  // --- Диалоги ------------------------------------------------------------

  // Нативный диалог блокирует поток; Promise возвращают замены, которые ставит сама страница.
  function onDialog(target, self, args) {
    const close = () => { openDialogs -= 1; };
    let async = false;
    openDialogs += 1;
    try {
      const answer = Reflect.apply(target, self, args);
      async = guard(() => typeof answer?.then === 'function' && (answer.then(close, close), true)) === true;
      return answer;
    } finally {
      if (!async) close();
    }
  }

  // --- Отправка формы страницей ---------------------------------------------

  // form.submit() не поднимает события submit, а колбэки капчи зовут именно его: без
  // этого сигнала content отправил бы ту же форму второй раз (SPEC §7.5). Метод — из прототипа:
  // <input name="dispatchEvent"> перекрывает его у самой формы.
  function onFormSubmit(target, self, args) {
    guard(() => Reflect.apply(dispatchEvent, self, [new Event(BRIDGE.FORM_SUBMIT, { bubbles: true })]));
    return Reflect.apply(target, self, args);
  }

  // --- Публичное ----------------------------------------------------------

  function seen(uid) {
    if (typeOfUid(uid) === T.RECAPTCHA_V3) {
      return [...v3Seen.values()].some(({ siteKey }) => uid.startsWith(v3Uid(siteKey)));
    }
    return find(uid)?.confirmed === true;
  }

  return {
    install() {
      if (installed) return;
      installed = true;
      syncGlobals();
      // Capture на document: load скрипта не всплывает, но по capture долетает
      // до document в любом DOM; на window в jsdom он не приходит вовсе.
      guard(() => doc.addEventListener('load', event => {
        if (event.target?.localName === 'script' && providerScript(event.target)) syncGlobals();
      }, true));
      for (const type of FIELD_EVENTS) guard(() => win.addEventListener(type, event => guard(() => noteFill(event)), true));
      for (const name of ['alert', 'confirm']) guard(() => trap(win, name, fn => hook(fn, onDialog)));
      guard(() => {
        const { prototype } = win.HTMLFormElement;
        prototype.submit = hook(prototype.submit, onFormSubmit);
      });
      guard(() => {
        new win.MutationObserver(records => guard(() => onMutations(records))).observe(doc, {
          subtree: true, childList: true, attributes: true, attributeFilter: ATTRS.map(attrName),
        });
        scan(doc);
      });
    },
    enableV3() { v3Enabled = true; },
    seen,
    inject,
    reset,
    resolveV3,
    probe: () => ({
      hasOpenDialog: openDialogs > 0,
      seen: [...new Set([
        ...live().filter(entry => entry.confirmed).map(uidOf),
        ...[...v3Seen.values()].map(({ siteKey }) => v3Uid(siteKey)),
      ])],
    }),
    // content стартует позже render: повторяем ему всё, что он пропустил, или один виджет.
    replay(uid) {
      syncGlobals();
      if (uid === undefined) {
        for (const entry of live()) if (entry.confirmed) announce(entry);
        for (const pair of v3Seen.values()) announceV3(pair);
      } else if (typeOfUid(uid) === T.RECAPTCHA_V3) {
        for (const pair of v3Seen.values()) if (uid.startsWith(v3Uid(pair.siteKey))) announceV3(pair);
      } else if (seen(uid)) {
        announce(find(uid), uid);
      }
    },
    describe(uid) {
      const entry = find(uid);
      if (!entry) return null;
      const handlers = [...HANDLERS, 'onload'].map(name => [name, handler(entry, name)]);
      return {
        uid, type: entry.type, siteKey: siteKeyOf(entry), widgetId: entry.widgetId,
        container: entry.container, confirmed: entry.confirmed,
        hasCallback: option(entry, 'callback') !== null, handlers: Object.fromEntries(handlers),
      };
    },
  };
}
