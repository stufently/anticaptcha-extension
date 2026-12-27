# Внутренний контракт модулей

Слой, который [`SPEC.md`](SPEC.md) сознательно оставляет реализующему агенту
(§17: «структура `messages.js`», «формат `widgetUid`», «i18n-механика»).
Это источник истины для API модулей и сообщений между мирами. Поведение —
по SPEC; здесь только формы данных и границы файлов.

`src/shared/constants.js` — единственный источник строк из этого документа:
никакого литерала протокола в теле функций (требование `AGENTS.md`).

---

## 1. Слои и разделение ответственности

| Файл | Мир | Делает | НЕ делает |
|---|---|---|---|
| `src/page/page-bridge.js` | MAIN | перехват `render`/`execute` провайдеров, реестр живых виджетов и их колбэков, запись токена в поле + вызов колбэка, счётчик открытых `alert`/`confirm` | сеть, хранилище, детекция, сабмит |
| `src/content/content.js` | isolated | очередь страницы, маркеры DOM (§10 SPEC), запрос задач, авто-сабмит (§7.5 SPEC), пересканирование | доступ к объектам страницы (`window.grecaptcha` недостижим) |
| `src/content/detectors.js` | isolated | чистые функции: DOM → профиль виджета. Никаких `chrome.*`, никаких слушателей | мутации DOM, таймеры |
| `src/content/observer.js` | isolated | MutationObserver + debounce + первичный scan → колбэк | детекция, сеть |
| `src/background/*.js` | service worker | конфиг, клиент API, глобальная очередь, поллинг, карта `task_id ↔ (tabId, frameId, widgetUid)`, fetch картинки | DOM страницы |
| `src/popup/*`, `src/options/*` | расширение | UI и диагностика | бизнес-логика (только сообщения фону) |

Правило: токен из сервиса приходит в background, оттуда — в content, оттуда —
в page-bridge. Обратная ссылка (bridge → background) не создаётся: bridge не
знает о существовании background.

## 2. Форматы данных

### 2.1 Профиль виджета (рождает `detectors.js`)

```js
{
  uid:        "turnstile:1x0000000000AA:0-2-1-3", // §2.5
  type:       "turnstile",                        // ключ TASK_TYPES
  siteKey:    "0x4AAA...",                        // обязательно, иначе задача не создаётся
  action:     "submit",                           // только recaptcha_v3, иначе null
  fieldNames: ["cf-turnstile-response"],          // префиксы/точные имена скрытого поля
  container:  HTMLElement,                        // только внутри content, в сообщениях не ездит
  containerPath: "body>div>div>div",              // сериализуемая форма контейнера
  source:     "attribute" | "render" | "iframe" | "script" | "canvas",
  explicit:   true,                               // найден data-sitekey/аргумент render
}
```

В `runtime`-сообщениях профиль сериализуется без `container`
(`toWireProfile(profile)` в `detectors.js`).

### 2.2 Задача в background

```js
{
  taskId:      123,          // number от сервиса, null до ответа
  tabId, frameId, widgetUid, type,
  inputData:   { site_key, page_url, render_mode } | { image },
  state:       "queued",     // см. STATE
  attempts:    1,
  error:       null,         // короткая человекочитаемая причина
  token:       null,         // только в памяти background, никогда не в storage
  createdAt, deadlineAt
}
```

### 2.3 Состояния

`STATE` (виджет, SPEC §5.3) и агрегат страницы `PAGE_STATUS` (SPEC §10) —
строки из `constants.js`, переходы проверяет `src/background/state-machine.js`
(`canTransition(from, to)` — таблица, ничего кроме таблицы).

### 2.4 Сообщение

Один конверт для всех трёх направлений:

```js
{ v: 1, type: MSG.*, payload: {...} }
```

`MSG.*` (строковые значения — кегистр lower-kebab):

| Константа | Значение | Направление |
|---|---|---|
| `MSG.WIDGET_DETECTED` | `widget-detected` | content → background |
| `MSG.SOLVE_REQUEST` | `solve-request` | popup → background (ручная задача; background пересылает её content'у той же вкладки) |
| `MSG.TASK_UPDATE` | `task-update` | background → content, broadcast (состояние задачи) |
| `MSG.TOKEN_DELIVER` | `token-deliver` | background → content (токен + taskId) |
| `MSG.INJECT_RESULT` | `inject-result` | content → background (`injected` / `injected_with_error`) |
| `MSG.SUBMITTED` | `submitted` | content → background |
| `MSG.GET_STATE` | `get-state` | popup/options → background (снимок очереди и публичный конфиг) |
| `MSG.SET_CONFIG` | `set-config` | options → background |
| `MSG.GET_CONFIG` | `get-config` | options → background; content → background только за политикой (`auto_submit`, `submit_delay_ms`) — ключ в ответе не бывает |
| `MSG.TEST_CONNECTION` | `test-connection` | options → background |
| `MSG.TOGGLE_HOST` | `toggle-host` | popup → background (вкл/выкл на хосте) |
| `MSG.RESYNC` | `resync` | background → content (SPA-навигация: пересканировать) |
| `MSG.PING_EXTENSION` | `ping-extension` | content → background (проверка живости фона) |

Неизвестный `type` → `false`, без исключений. Ответ — всегда
`{ ok: boolean, ...}` через `sendResponse`; асинхронный ответ —
`return true` в слушателе.

### 2.5 `widgetUid`

`type + ":" + siteKey.slice(0, 8) + ":" + pathKey`, где `pathKey` —
`"-".join(индексы детей, начиная с детей <body>, вплоть до контейнера включительно)`:
для `<body><form><div><span>` это `0-0-0`, сам `<body>` в путь не входит. Элементы
вне `<body>` получают пустой путь — индексы детей `<head>` плывут по мере загрузки
скриптов, а uid обязан переживать перерисовку на том же месте. Реализация одна
(`src/shared/uid.js`) для обоих миров: изолированный мир строит uid по контейнеру,
MAIN-мир восстанавливает контейнер по `pathOfUid`. Детерминизм по месту нужен, чтобы
после SPA-перерисовки того же места не плодить дубликаты задач.

### 2.6 Мост ↔ content (`window.postMessage`)

`targetOrigin` строго `window.location.origin` (не `*`). Источник-метка в
`detail`-подобном теле, константы `BRIDGE`:

```js
BRIDGE.SRC_CMD = "anticaptcha-cmd"   // content → bridge
BRIDGE.SRC_EVT = "anticaptcha-evt"   // bridge → content
BRIDGE.EVT_WIDGET_SEEN  // { uid, type, siteKey, hasCallback } — bridge увидел render()
BRIDGE.EVT_RESULT       // { uid, action, ok, error } — итог команды
```

Команды: `{ source: BRIDGE.SRC_CMD, action, uid, type, siteKey, ... }`, где
`action` — `register` | `inject` | `probe` | `reset` | `enable-v3` (константы
`BRIDGE.REGISTER|INJECT|PROBE|RESET|ENABLE_V3`). `inject` несёт `token`,
`containerPath` (путь контейнера, чтобы MAIN-мир нашёл его у себя) и `v3Action`;
`probe` отвечает `EVT_RESULT` со списком `seen` и флагом `hasOpenDialog` — так
content подтверждает рендер виджета, который детектор нашёл только по
загрузочному скрипту. `register` bridge использует как сигнал «я перехватил этот
контейнер сам» (обходит случай, когда content не видит атрибут). Ответ на
`inject` content ждёт `TIMING.BRIDGE_ACK_MS` и после молчания считает инъекцию
состоявшейся: поле уже заполнено, и страница могла читать его без обёртки.
Слушатель bridge обязан отбрасывать сообщения с `event.source !== window`,
`event.origin !== location.origin` и чужим `source`; `page_control = false`
(SPEC §10) — команды `action: "solve"` со страницы игнорируются.

## 3. Экспорты модулей

### `src/shared/constants.js`

`EXT_ID_HINT`, `MS_PER_SECOND`, `TASK_TYPES` (ключ → строка типа сервиса),
`WIDGET_DEFAULT_FIELD`, `STATE`, `PAGE_STATUS`, `MSG`, `BRIDGE`, `DOM_ATTR`
(имена атрибутов SPEC §10), `TIMING` (`SCAN_DEBOUNCE_MS=250`,
`POLL_FAST_UNTIL_MS=10000`, `POLL_BASE_MS=1500`, `POLL_SLOW_MS=3000`,
`POLL_MAX_MS=5000`, `POLL_BACKOFF=1.5`, `RETRY_FACTOR=2`, `NAV_WAIT_MS=15000`,
`REQUEST_TIMEOUT_MS=15000`, `RETRY_429_MS=10000`, `NETWORK_RETRIES=3`,
`V3_GRACE_MS=3000`, `KEEPALIVE_MS=20000`, `EXPIRY_POLL_MS=2000`,
`BRIDGE_ACK_MS=1200`), `LIMITS`
(`MAX_ACTIVE_TASKS=20`, `BODY_MAX_BYTES=5*1024*1024`, `IMAGE_MAX_SIDE=4096`,
`IMAGE_MAX_PIXELS=4_000_000`, `LOG_RING=50`, `TOKEN_LOG_PREFIX=8`),
`EVENT_NAMES` (`anticaptcha:solved|failed|status`), `STORAGE_KEYS`
(`config`, `log_ring`, `tasks`).

### `src/shared/config-schema.json` + `src/shared/config.js`

Схема = SPEC §8 (типы, дефолты, диапазоны: `max_wait_s` 30–1800,
`max_attempts` 1–5, `submit_delay_ms` 0–5000). `config.js` экспортирует
`DEFAULTS`, `validateConfig(raw) → {ok, errors, value}` (value — с дефолтами),
`normalizeBaseUrl(url)`, `resolveConfig(stored, baked)` (приоритет §12 SPEC),
`isAllowedHost(config, host)`.

### `src/background/*`

`config.js`: `getConfig()`, `setConfig(patch)`, `getBaked()`, `onConfigChange(fn)`.
`api-client.js`: `createApiClient({ getConfig, log, fetchImpl, now })` →
`createTask(type, inputData)`, `getTask(id, type)`, `health()` — только HTTP по
контракту `docs/API.md`, без ретраев внутри (ретраи в `queue.js`); плюс
`API_STATUS`.
`state-machine.js`: `nextState(from, to)` — недопустимый переход возвращает
текущее состояние; `isTerminal(state)`. Единственная дверь для смены статуса.
`task-store.js`: `createTaskStore(session)` → `save(snapshot)`, `load()`,
`clear()` — пишет только поля без токена, картинки и query-строки.
`queue.js`: `createQueue({ apiClient, store, getConfig, sendToTab, log })` →
`start()`, `enqueue(request)`, `snapshot()`, `abandonTab(tabId)`, `onToken(fn)`,
`onState(fn)`, `report(ref, state, error)`. Поллинг с backoff, дедлайн
`max_wait_s`, `max_attempts`, параллелизм 1; каждое изменение состояния
оповещает вкладку (`MSG.TASK_UPDATE`) и подписчиков `onState`.
`messages.js`: `registerHandlers({ queue, apiClient })` — роутер `MSG.*` с
таблицей допустимых источников, плюс `hostOf(url)`; наружу уходит только
`publicConfig`, где нет `api_key`.

### `src/content/*`

`detectors.js`: `detectWidgets(doc) → profile[]`, `findResponseField(profile, doc)`,
`requiresRenderEvidence(profile)`, `toWireProfile(profile)`, `siteKeyFromQuery`,
`siteKeyFromRenderArgs`, `detectImageCaptcha`, `SITEKEY_ATTR`; `widgetUid` —
реэкспорт из `src/shared/uid.js`.
`observer.js`: `startScan(doc, onDetected, { debounceMs })` →
`{ stop(), rescan(), profiles }`.
`content.js` — без экспортов, модуль с побочным эффектом: ведёт карту виджетов,
пишет `DOM_ATTR`-маркеры (словарь `data-anticaptcha-state` — SPEC §10:
`token_ready` наружу отдаётся как `polling`, `page_passed` — как `solved`,
`unknown`/`abandoned` — как `failed`), диспатчит в `window`
`EVENT_NAMES.STATUS|SOLVED|FAILED` с примитивным `detail` (`solved` — после
попытки авто-сабмита, чтобы `submitted` был честным), заводит форму по правилам
§7.5, будит фон (`KEEPALIVE_MS`), опросом поля ловит истечение токена
(`EXPIRY_POLL_MS`) и перед повтором шлёт мосту `BRIDGE.RESET` (§5.3).

## 4. Сборка

`tools/build.mjs` (dev-dep `esbuild`, сборка без фреймворков в рантайме):

| Вход | Выход | Формат |
|---|---|---|
| `src/background/index.js` | `dist/{chrome,firefox}/background.js` | IIFE (MV3 SW в FF — scripts, не модуль) |
| `src/content/content.js` | `dist/*/content.js` | IIFE (контент-скрипты Chrome не поддерживают ESM) |
| `src/page/page-bridge.js` | `dist/*/page-bridge.js` | IIFE |
| `src/popup/index.js`, `src/options/index.js` | `dist/*/popup.js`, `options.js` | IIFE |
| `src/popup/popup.html`, `src/options/options.html`, `src/content/indicator.css` | те же имена в `dist/*` | копия |
| `src/manifest.common.json` + `manifest.<target>.json` | `dist/*/manifest.json` | слияние, подстановка версии |
| `config/ac-extension.config.json` | `dist/*/config/ac-extension.config.json` | копия (см. §5) |

Версия берётся из `package.json` — единственный источник, манифесты её
содержат только через слияние на сборке.

## 5. Baked config: отклонение от SPEC §12

MV3 service worker не может выполнить `.js`-файл страницы (`window.*` в нём нет,
`eval`/`new Function` запрещены `AGENTS.md`), поэтому в артефакт сборки
вшивается **JSON-вариант**, который SPEC §12 прямо допускает:
`config/ac-extension.config.json` → читается background через
`fetch(chrome.runtime.getURL("config/ac-extension.config.json"))` →
`JSON.parse`. `.js`-шаблон (`config/ac-extension.config.example.js`) остаётся
человекочитаемым примером и парится билдом в JSON, если JSON-файла нет.
Приоритет не меняется: `storage.local` > baked > дефолты схемы.

## 6. Манифесты: отклонения от SPEC §5.2

1. `permissions` дополнены `webNavigation` — без него невозможны
   `RESYNC` по SPA-навигации и `abandoned` при закрытии вкладки (SPEC §5.3).
2. `browser_specific_settings.gecko.strict_min_version` = `128.0` (не `115.0`):
   `world: "MAIN"` у content-скрипта в Firefox появился в 128, а инъекция
   колбэков до загрузки `api.js` — ядро SPEC §7.4.
3. `page-bridge.js` регистрируется вторым `content_scripts`-элементом с
   `run_at: "document_start"`, `world: "MAIN"`, `all_frames: true`.

## 7. Тесты

Юниты — `node --test` (без фреймворка, `engines` >= 20), фикстуры DOM —
`jsdom` (dev-dep). Тесты не трогают сеть: `fetch` подменяется фейком.
Границы пакетов M0–M3: `detectors` (M1), `config`/`api-client`/`queue`/
`state-machine` (M2), `page-bridge`-логика реестра и инъекции (M3) —
экспортируются так, чтобы импортироваться в Node без `chrome.*`; всё, что
требует браузер, остаётся в тонких обёртках и проверяется e2e.

## 8. E2E: как обходим SSRF-guard фикстурами

`docs/API.md` требует, чтобы `page_url` был публичным адресом, а `fixtures/`
— локальные страницы. Разрешение: `tools/fixture-server.mjs` раздаёт страницы на
петлевом порту, а браузер идёт к ним под публичным именем — `FIXTURE_HOST`
(`example.com`) подменяется адресом сервера правилом Chromium
`--host-resolver-rules=MAP example.com 127.0.0.1:<порт>` (`openWithExtension`),
поэтому `origin + pathname`, который видит content script, проходит guard
сервиса. `route`-перехваты (`watchService`, `watchSubmits`) только записывают и
пересылают запросы к сервису и к `/submitted`; `route.fetch` идёт из Node, мимо
host-resolver-rules, поэтому адрес в нём подставляется явно. Скрипты провайдеров
при этом грузятся настоящими с CDN — иначе перехват `render`/`callback`
(SPEC §7.4) проверять не на чём.

Отсюда следствия, обязательные для всех e2e-тестов:

- `ANTICAPTCHA_URL`/`ANTICAPTCHA_KEY`/`ANTICAPTCHA_E2E` читаются только из
  окружения; без них тест пропускается (`skip`), а не падает. Ни URL, ни ключ
  не попадают ни в файл репозитория, ни в лог теста.
- `mode: "serial"` и `workers: 1`: воркер сервиса один и очередь общая с
  рабочими клиентами — параллельные прогоны и нагрузочные тесты запрещены.
- Типы, чьи тестовые ключи провайдера работают только на loopback
  (`recaptcha_v2` — `6LeIxAcTAAAA…`, см. `docs/API.md`), в живом e2e
  участвовать не могут: для них остаётся юнит-контракт детекции + отдельный
  e2e на сценариях, не требующих решения (нет капчи, `auto_submit=false`,
  платёжная форма).
