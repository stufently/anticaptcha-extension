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
  uid:        "turnstile:0x4AAAAA:0-2-1-3",       // §2.5: от ключа — первые 8 символов
  type:       "turnstile",                        // ключ TASK_TYPES
  siteKey:    "0x4AAAAAexample",                  // у виджетов обязателен, иначе задача не создаётся
  action:     "submit",                           // только recaptcha_v3, иначе null
  fieldNames: ["cf-turnstile-response"],          // префиксы/точные имена скрытого поля
  container:  HTMLElement,                        // только внутри content, в сообщениях не ездит
  containerPath: "body>div>div>div",              // сериализуемая форма контейнера
  place:      "code|body>form>img|0",             // только image_text: ключ защиты от цикла, §2.5
  source:     "attribute" | "render" | "iframe" | "script" | "canvas",
  explicit:   true,                               // найден data-sitekey/аргумент render
  preSolved:  false,                              // поле уже заполнено страницей: задачу не заводим
}
```

У `image_text` `siteKey: null`, `container` — сама картинка, `fieldNames` — одно
имя найденного поля, а место ключа в UID занимает имя поля.

В `runtime`-сообщениях профиль едет без `container` и `field`: `content.js` берёт только поля из
своего списка `WIRE_KEYS` (`uid`, `type`, `siteKey`, `action`, `fieldNames`, `containerPath`, `source`,
`explicit`, `preSolved`, `place`).

### 2.2 Задача в background

```js
{
  taskId:      123,          // number от сервиса, null до ответа
  tabId, frameId, widgetUid, type,
  generation:  "…",          // экземпляр content script, который завёл задачу (§2.4)
  inputData:   { site_key, page_url, render_mode } | { image },
  state:       "queued",     // см. STATE
  attempts:    1,
  error:       null,         // короткая человекочитаемая причина
  hasToken:    false,        // сам токен или текст в задаче не хранится
  loopKey:     "...",        // §2.5; origin + pathname, без query
  host, tabHost,             // хост документа с виджетом и хост вкладки: по ним сверяются списки (SPEC §8)
  manual:      false,        // задача от «Решить сейчас»: белый список на неё не действует
  receivedAt,                // когда фон получил запрос: чей он, прежнего документа или нового
  createdAt, deadlineAt,
  nextAt, pollStarted, interval, // когда следующий запрос и с каким шагом опрашиваем
  retries, quotaRetry,       // счётчик сетевых повторов; повтор после 429 уже был
  posting,                   // POST готовится или уже отправлен: ставится до записи снимка перед запросом
  answeredAt,                // ответ сервиса получен
  leftAt, committedAt, loadedAt, // форма ушла → фрейм сменил документ → документ загрузился
  superseded,                // до конца навигации фрейм сменил ещё один документ: прохода не будет
  replaced                   // след прежней попытки: место виджета занял повтор после истечения токена (§2.4.1)
}
```

У этой записи три вида:

- **в памяти** — всё перечисленное и `maybeLeftAt`: после перезапуска воркера окно защиты от круга
  считается от `answeredAt`, если об уходе формы фон не знает. В хранилище это поле не пишется;
- **в `storage.session`** (`task-store.js`) — те же поля без картинки, query и hash. В `inputData`
  остаются `site_key`, `page_url`, `render_mode` и `action`. Адрес пришлось сократить — добавляется
  признак `urlCut` (SPEC §5.3). Рядом с `tasks` лежат индексы `byTab` и `byId`, очередь при чтении их не
  использует;
- **наружу** (`view()`: ответы роутера, popup, `onState`) — `taskId`, `tabId`, `frameId`,
  `widgetUid`, `type`, `state`, `attempts`, `error`, `createdAt`, `deadlineAt`, `hasToken`.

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
| `MSG.TASK_UPDATE` | `task-update` | background → content того фрейма, что завёл задачу (`{ widgetUid, generation, taskId, state, error }`) |
| `MSG.TOKEN_DELIVER` | `token-deliver` | background → content (`{ taskId, widgetUid, generation, type, token }`, у `image_text` вместо `token` — `text`) |
| `MSG.INJECT_RESULT` | `inject-result` | content → background: `injected`, `injected_with_error` или `failed` (ответ не вписан, картинка обновилась, reset отклонён — опрос прекращается). Другие состояния, включая `page_passed`, отбрасываются |
| `MSG.SUBMITTED` | `submitted` | content → background: форма виджета ушла, отправку не отменили. Это ещё не проход: `page_passed` ставит сам фон (§2.4.1). Отказ или молчание фона — один повтор через `SUBMITTED_RETRY_MS` |
| `MSG.GET_STATE` | `get-state` | popup/options → background (снимок очереди и публичный конфиг) |
| `MSG.SET_CONFIG` | `set-config` | options → background |
| `MSG.GET_CONFIG` | `get-config` | options → background; content → background за политикой (`auto_submit`, `submit_delay_ms`, `show_indicator`). Ответ один для всех: конфиг без `api_key`, но с адресом сервиса, списками хостов и признаком `hasKey` |
| `MSG.TEST_CONNECTION` | `test-connection` | options → background |
| `MSG.TOGGLE_HOST` | `toggle-host` | popup → background (вкл/выкл на хосте) |
| `MSG.RESYNC` | `resync` | background → content (SPA-навигация и смена хэша: пересканировать) |
| `MSG.MEASURE_IMAGE` | `measure-image` | background → content (`{ widgetUid, generation }` → `{ ok, rect, dpr, covered }`; `ok: false`, если картинки нет или она другая) |
| `MSG.PING_EXTENSION` | `ping-extension` | content → background (проверка живости фона) |

Неизвестный `type` → `false`, без исключений. Фон отвечает всегда
`{ ok: boolean, ...}` через `sendResponse`; асинхронный ответ —
`return true` в слушателе. Content отвечает только на `token-deliver` и `measure-image`:
`{ ok: true }` фона на `solve-request` значит «доставлено», а не «задача создана».

`TEST_CONNECTION` принимает пустой payload. Фон выполняет GET `/health` по сохранённому адресу
сервиса. Ключ API в запрос не передаётся, его действительность не проверяется. Без сохранённых
адреса и ключа запроса нет, ответ — отказ `config`.

Popup применяет только актуальный ответ `GET_STATE`. Переключение хоста доступно после успешного
чтения состояния. После `TOGGLE_HOST` повторное переключение разрешается после получения нового
подтверждённого состояния. Отказ операции показывается в отдельном узле уведомлений.

Форма настроек сохраняет пользовательский ввод, сделанный во время `GET_CONFIG` и `SET_CONFIG`.
Успешная запись очищает поле ключа только при совпадении текущего значения с отправленным.

**Поколение.** `generation` — случайный id экземпляра content script (`randomId()` из
`browser-shim.js`), то есть документа. Он есть во всех сообщениях о конкретном виджете в обе
стороны: `widget-detected`, `inject-result`, `submitted`, `task-update`, `token-deliver`,
`measure-image`. Фон хранит его с задачей. Без поколения идут только обращения ко всему
документу — `solve-request` и `resync` — и сообщения не о виджете.

- `queue.report()` и `queue.depart()` ищут задачу по `(tabId, frameId, widgetUid)` и требуют
  совпадения `generation` и `taskId`. Иначе ответ `{ ok: false }` без побочных эффектов.
- Content отбрасывает `task-update`, `token-deliver` и `measure-image` чужого поколения. Номер
  задачи он берёт из ответа на своё `widget-detected` или из своего `submitted`.
- Номер, который уже есть у записи, не меняют ни поздний ответ на `widget-detected`, ни позднее
  `submitted` прежней задачи; недостающий берётся из любого из них.
- Обновление новее ответа на постановку. Любое принятое `task-update`, кроме `queued`, завершает
  ожидание ответа: поздний успешный ответ даст только недостающий номер, поздний отказ не
  применяется. `queued` не в счёт: снимок в ответе не старее его. Обновление без `taskId`
  (например, отказ до создания задачи) относится к текущей попытке.

`token-deliver` content принимает, только если номер задачи, тип капчи и вид
ответа совпали с записью виджета; отказ `{ ok: false }` или молчание переводят
задачу в `failed`.

**Доставка `task-update`.** Фон отправляет обновление один раз на переход (`announce()` в `queue.js`):
ответа не ждёт, ошибку отправки отбрасывает, повтора и списка недоставленных нет. `resync` состояния задач
не несёт. Следствия:

- потерянное обновление восполняет только следующее принятое. После конечного состояния следующего не
  будет, и страница остаётся с прежним;
- номер задачи первым приносит `submitted`: ответ на `widget-detected` о новой задаче уходит до POST, и
  `taskId` в нём `null`. Без `submitted` content отбрасывает остальные обновления с номером и отказывает
  `token-deliver`. Задача становится `failed` («Не удалось передать результат во вкладку.»), но и это
  обновление страница отбросит: виджет останется в `queued`, статус — в `working`;
- «Решить сейчас» на виджете без номера шлёт новый `widget-detected`. Живую задачу фон вернёт вместе с
  номером и состоянием, а после конечного состояния заведёт новую, платную;
- popup от этих сообщений не зависит: он сам читает `get-state` раз в `POPUP_REFRESH_MS` и может показывать
  отказ, которого на странице нет.

Обратный `inject-result` тоже уходит один раз, ответа content не читает. Если он потерян, задача в фоне
остаётся в `token_ready`, `submitted` по ней получает отказ, и `page_passed` не будет. Подтверждения
требуют только `token-deliver` (фон) и `submitted` (content, один повтор).

`solve-request` из popup несёт `{ tabId }`: `sender.tab` у popup нет, поэтому хост вкладки для
`host_blocklist` фон берёт через `tabs.get`. Белый список здесь не проверяется (SPEC §8), а хост
документа с виджетом фон сверит при приёме `widget-detected`. Вкладки нет — «Вкладка закрыта.»,
а не «Хост исключён настройками.» `{ ok: true }` значит только, что сообщение дошло до вкладки.

Для `image_text` в payload `widget-detected` есть поле `image` — источник байтов
(`IMAGE_SOURCE`) — и `place` (§2.5):

```js
{ kind: "data", dataUrl }                 // растровый data-URI как есть; SVG из data:, blob: и canvas — растром со страницы
{ kind: "url", url }                      // http(s): байты качает background, если origin разрешён
{ kind: "capture", rect, dpr, covered }   // captureVisibleTab + кроп, rect — видимая часть в CSS-пикселях
```

Адрес из `url` доверия не имеет. До применения таблицы фон отклоняет локальные
имена и IP по нормализованному hostname (SPEC §11), включая свой origin. DNS не
спрашиваем: публичное имя, которое указывает на локальный IP, проверку пройдёт.
Затем фон сверяет origin картинки с origin документа из `sender.url`
(у фрейма — свой) по настройке `image_fetch`:

| Origin картинки | `off` | `same_origin` | `allowlist` |
|---|---|---|---|
| равен origin документа | отказ | `credentials: include` | `credentials: include` |
| точно есть в `image_fetch_origins`, схема та же | отказ | отказ | `credentials: omit` |
| любой другой | отказ | отказ | отказ |

Запрос всегда с `redirect: "error"`. Отказ — причина `IMAGE_ORIGIN` без запроса и
`needsCapture: true`. Тело читается с подсчётом байтов до `IMAGE_FETCH_MAX_BYTES`, Blob собирается
после проверки; длина `dataUrl` проверяется до декодирования, размеры в пикселях — по заголовку
(SPEC §9). SVG по `http(s)` едет как `url`: фон его не декодирует, остаётся снимок.

Порядок в background: билет `queue.admit` → гейты → `queue.peek` → байты → JPEG в лимитах →
`queue.enqueue`. Билет берётся до первого ожидания: уход страницы отменяет приём и обрывает загрузку.
Ответ `{ ok: false, error, needsCapture: true }` просит content повторить запрос с
`capture` и свежими координатами. Снимок — только верхний фрейм активной вкладки и
картинка, видимая не меньше чем на `MIN_VISIBLE_SHARE` и не перекрытая (`covered`). После каждого снимка
background спрашивает место картинки через `MEASURE_IMAGE` и отбрасывает кадр при
сдвиге больше `LIMITS.CROP_TOLERANCE_PX`. На время операции он подписан на
`tabs.onActivated` и `windows.onFocusChanged`: переключение вкладки или окна — отказ
`CAPTURE_ERROR.TAB`. Ни `image`, ни base64 в хранилище и лог
не попадают.

Firefox MV3 применяет к фону `upgrade-insecure-requests`: байты `http://`-картинки
он запросит по `https://`. Не вышло — остаётся снимок, а на неактивной вкладке он
недоступен, и задача не создаётся (SPEC §9).

### 2.4.1 Навигация

Background подписан на `webNavigation.onCommitted`: новый документ во фрейме →
`queue.abandonFrame({ tabId, frameId, at })`. Задачи прежнего документа (для
верхнего фрейма — всей вкладки), то есть с `receivedAt` не позже `at`, удаляются без `TASK_UPDATE`: иначе новый документ
с тем же UID принял бы чужое состояние за своё. Запрос, отправленный до смены
документа, получает отказ. Исключение — задачи этого же фрейма, по которым узнаётся вернувшаяся
капча: чья форма ушла (`leftAt`), и, если воркер после ответа сервиса перезапускался, задачи не старше
15 с от этого ответа (`maybeLeftAt`). Они получают `committedAt`. Второй `onCommitted` ставит `superseded`.

`webNavigation.onCompleted` → `queue.completeFrame({ tabId, frameId })`: задаче с `leftAt` и
`committedAt` ставится `loadedAt`, только первый раз. Из `injected` она становится `page_passed`,
если нет `superseded` и от отправки формы прошло не больше `NAV_WAIT_MS`. Других путей в
`page_passed` нет. `task-update` об этом уходит в тот же фрейм, то есть новому документу, и он отбрасывает
его по `generation`: проход видят только фон и popup (SPEC §7.5).

Сколько живёт запись. Пока `leftAt` есть, а `loadedAt` нет, срока нет; после ответа `204` или без
`onCompleted` она остаётся до следующей загрузки в этом фрейме или закрытия вкладки. Дальше — `NAV_WAIT_MS` от
последнего из `leftAt`, `committedAt`, `loadedAt`, `maybeLeftAt`.

Токен истёк, а этот срок прежней задачи ещё идёт — повтор заводит новую задачу, а прежняя остаётся с
признаком `replaced` и тем же сроком. Сообщения content'а, `report()` и `depart()` к ней уже не относятся:
место виджета занимает повтор. `page_passed` и `STILL_UNSOLVED` достаются ей. Ручной запрос на вернувшуюся
капчу её удаляет.

Вернувшийся виджет узнаётся по `loopKey` в том же фрейме, не дожидаясь `onCompleted`: новый документ
спрашивает раньше, чем догрузится. Признаком смены документа служит и чужое `generation`, если само
событие потерялось. Прежняя задача становится `failed` (`REASON.STILL_UNSOLVED`), в том числе из
`page_passed`, а запрос получает `REASON.SAME_CAPTCHA`, если он не ручной. Ограничения — SPEC §7.5.

События без смены документа перечислены в `SPA_NAVIGATION_EVENTS`
(`onHistoryStateUpdated`, `onReferenceFragmentUpdated`) и ведут к `RESYNC`. Оба
есть в Chrome и в Firefox (с версий 47 и 45), отдельной ветки для Firefox нет.

### 2.5 `widgetUid`

`type + ":" + siteKey.slice(0, 8) + ":" + pathKey`, где `pathKey` —
`"-".join(индексы детей, начиная с детей <body>, вплоть до контейнера включительно)`:
для `<body><form><div><span>` это `0-0-0`, сам `<body>` в путь не входит. Элементы
вне `<body>` получают пустой путь — индексы детей `<head>` плывут по мере загрузки
скриптов, а uid обязан переживать перерисовку на том же месте. Реализация одна
(`src/shared/uid.js`) для обоих миров: изолированный мир строит uid по контейнеру,
MAIN-мир восстанавливает контейнер по `pathOfUid`. Детерминизм по месту нужен, чтобы
после SPA-перерисовки того же места не плодить дубликаты задач.

У `image_text` ключа нет, на его месте — первые 8 символов имени поля:
`image_text:captcha_:0-1-2`.

`widgetUid` в сообщениях фону — адрес записи: UID на момент её создания. Соседи сдвинули
контейнер — меняется место записи, но не адрес, и вторая задача не создаётся. Адрес уже занят
другим виджетом — новый получает суффикс `~1`, `~2`…

Для защиты от цикла (SPEC §7.5) UID не годится: текст ошибки сдвигает индексы.
Там работает `loopKey` = тип, `origin + pathname` документа и ключ сайта, а у `image_text` —
`place` профиля: полное имя поля, имена тегов до контейнера и порядковый номер среди картинок с тем
же путём. Функция одна на оба слоя (`src/shared/uid.js`).

### 2.6 Мост ↔ content (`window.postMessage`)

`targetOrigin` строго `window.location.origin` (не `*`). Источник-метка в
`detail`-подобном теле, константы `BRIDGE`:

```js
BRIDGE.SRC_CMD = "anticaptcha-cmd"   // content → bridge
BRIDGE.SRC_EVT = "anticaptcha-evt"   // bridge → content
BRIDGE.EVT_WIDGET_SEEN  // { uid, type, siteKey, hasCallback } — bridge увидел render(); v3 — execute(), ещё и action
BRIDGE.EVT_RESULT       // { uid, action, op, ok, state, error } — итог inject или reset; у probe — { ok, probe }
BRIDGE.FORM_SUBMIT      // не postMessage, а DOM-событие на форме: страница вызвала form.submit()
BRIDGE.ANNOUNCE         // DOM-событие content → bridge: создать событие SPEC §10
```

**Канал не аутентифицирован.** Скрипт страницы делит `window` с мостом, и проверка
`event.source`/`event.origin` их не различает; `MessageChannel` не помог бы — передачу порта
видит та же страница. Поэтому сообщение из MAIN-мира ничего не доказывает:

- `EVT_WIDGET_SEEN` заводит кандидата в `detected`. Задача фону уходит только после подтверждения
  по DOM за `TIMING.RENDER_CONFIRM_MS` (признаки — SPEC §6, `src/content/candidates.js`), иначе
  `failed` с `REASON.RENDER_UNCONFIRMED`. `siteKey` — только `FORMAT.RENDER_SITE_KEY`.
- Исключение — профиль, который детектор сам нашёл по скрипту провайдера (`source: "script"`):
  следов в DOM у него может не быть, и ждёт он сообщения моста с тем же типом и ключом. Для
  `recaptcha_v3` это сообщение задачу не открывает: content сразу ставит `failed` с
  `REASON.TYPE_DISABLED` (SPEC §7.3). Про SmartCaptcha мост не сообщает, и такой профиль остаётся
  в `detected`.
- `hasCallback` не означает успешной инъекции, `EVT_RESULT` не заменяет токена в поле: форму
  отправляем, только если content сам видит токен.
- Подделанный `FORM_SUBMIT` может лишь запретить авто-сабмит: `page_passed` требует навигации.
- `action: "solve"` не реализована. Настройка `page_control` ничего не включает.

**Коды ошибок** — `BRIDGE_ERROR`, список закрыт: `bad_token`, `container_not_found`,
`field_not_found`, `callback_not_found`, `callback_threw`, `no_pending_execute`,
`ambiguous_execute`, `released_to_provider`, `reset_unavailable`, `widget_id_unknown`,
`reset_threw`, `bridge_error`. Любое другое значение `error` content меняет на `bridge_error`, не
сохраняя исходного текста; фон повторяет проверку (`safeReason`) перед `storage.session`.
Человекочитаемый текст берётся из `_locales` расширения (`bridge_<код>`).

При `ok: true` коды `callback_threw` и `callback_not_found` в ответе моста
означают сбой после инъекции. Content пишет событие `injected_with_error`
с номером задачи в кольцо и в консоль страницы. В `INJECT_RESULT` и DOM остаются `injected` и `error: null`.
Незаданный колбэк не создаёт записи о сбое. Внутреннее состояние очереди
`injected_with_error` отображается по SPEC §10.

`ANNOUNCE` (`anticaptcha-announce`) несёт в `detail` строку JSON `{ name, detail }`. Строка, а не
объект: в Firefox MAIN-мир не читает объекты из изолированного. Событие, а не `postMessage`: оно
синхронное, порядок сохраняется и при уходе страницы. `src/page/event-relay.js` собирает `detail`
заново из белого списка полей каждого события; чужие имена и битый JSON отбрасывает.

Команды: `{ source: BRIDGE.SRC_CMD, action, uid, type, siteKey, ... }`, где
`action` — `register` | `inject` | `probe` | `reset` (константы
`BRIDGE.REGISTER|INJECT|PROBE|RESET`). Мост также знает `BRIDGE.ENABLE_V3` (`enable-v3`),
но ни её, ни `register` content не отправляет. `inject` несёт `token`,
`containerPath` (путь контейнера, чтобы MAIN-мир нашёл его у себя) и `v3Action`;
`probe` делает две вещи: повторяет сведения о виденных виджетах отдельными `EVT_WIDGET_SEEN` и
отвечает `EVT_RESULT` с полем `probe: { hasOpenDialog, seen }`. Виджет v3, который детектор нашёл
только по загрузочному скрипту, content подтверждает по `EVT_WIDGET_SEEN` (мост шлёт его на `execute`); список `seen` он не читает. `op` — номер операции content'а: мост возвращает его как
есть у `inject`, `reset` и `probe`, и ответ на прежнюю операцию не закрывает ожидание новой. Это
внутреннее поле сообщения, наружу оно не выходит. Ответа на `reset` content ждёт
`TIMING.BRIDGE_ACK_MS`: отрицательный — повтора нет (`REASON.RESET_FAILED`), кроме
`widget_id_unknown`; молчание — повтор разрешён (SPEC §5.3). `hasOpenDialog` из ответа на `probe` запрещает авто-сабмит. `FORM_SUBMIT`
(`anticaptcha-form-submit`) нужен синхронно, до навигации: `form.submit()` события
`submit` не даёт. Это тоже внутренний сигнал двух миров, а не часть SPEC §10.
`register` просит мост повторить сведения о виджете по `uid` через `registry.replay`. Ответ на
`inject` content ждёт `TIMING.BRIDGE_ACK_MS` и после молчания считает инъекцию
состоявшейся, только если токен виден в поле: страница могла читать его без обёртки. При явном
`ok: true` поле может быть уже пустым (SPEC §7.3).

**События поля.** Мост слушает все `FIELD_EVENTS` (`input` и `change`) на `window` в фазе захвата и
помнит для каждого `input` и `textarea` последнее непустое значение, о котором сообщил скрипт (события с
`isTrusted: false`, чьи угодно). Для этого значения `inject` событий не повторяет. Ввод человека и пустое
значение не запоминаются. Известные ограничения:

- обработчик заменил узел поля: память привязана к узлу, и о токене страница узнает второй раз;
- обработчик `input` вписал другое непустое значение: мост вернёт токен и пошлёт события снова;
- у hCaptcha с полем совместимости `change`, пойманный на форме, приходит дважды: от
  `h-captcha-response` (пишет content) и от `g-recaptcha-response` (пишет мост). На каждом поле — по
  одному.

Слушатель bridge обязан отбрасывать сообщения с `event.source !== window`,
`event.origin !== location.origin` и чужим `source` при любом `page_control`
(SPEC §10) — команды `action: "solve"` со страницы игнорируются.

## 3. Экспорты модулей

### `src/shared/constants.js`

`EXT_ID_HINT`, `PROTOCOL_VERSION`, `BAKED_PATH`, `MS_PER_SECOND`, `POPUP_ID`, `TASK_TYPES` (ключ → строка типа сервиса),
`WIDGET_DEFAULT_FIELD`, `PROVIDERS`, `WIDGET_CLASS`, `PROVIDER_HOSTS`, `FORMAT`, `BRIDGE_ERROR`,
`IMAGE_FETCH`, `HTTP_STATUS`, `ATTR_ON`, `FIELD_EVENTS`, `STATE`, `PAGE_STATUS`, `MSG`, `SPA_NAVIGATION_EVENTS`,
`BRIDGE`, `DOM_ATTR` (имена атрибутов SPEC §10; словарь закрыт), `TIMING` (`SCAN_DEBOUNCE_MS=250`,
`POLL_FAST_UNTIL_MS=10000`, `POLL_BASE_MS=1500`, `POLL_SLOW_MS=3000`,
`POLL_MAX_MS=5000`, `POLL_BACKOFF=1.5`, `RETRY_FACTOR=2`, `NAV_WAIT_MS=15000`,
`REQUEST_TIMEOUT_MS=15000`, `RETRY_429_MS=10000`, `NETWORK_RETRIES=3`, `POST_MIN_LEFT_MS=10000`,
`V3_GRACE_MS=3000`, `V3_DEADLINE_MS=180000`, `V3_LATE_HOLD_MS=90000`, `SUBMITTED_RETRY_MS=300`,
`POPUP_REFRESH_MS=1000`, `KEEPALIVE_MS=20000`, `EXPIRY_POLL_MS=2000`,
`BRIDGE_ACK_MS=1200`, `RENDER_CONFIRM_MS=5000`, `SUBMIT_CONFIRM_MS=0`, `FRAME_WAIT_MS=250`, `IMAGE_LOAD_MS=5000`, `CANVAS_POLL_MS=200`,
`CAPTURE_INTERVAL_MS=600`, `MEASURE_TIMEOUT_MS=2000`), `LIMITS`
(`MAX_ACTIVE_TASKS=20`, `BODY_MAX_BYTES=5*1024*1024`, `IMAGE_MAX_SIDE=4096`,
`IMAGE_MAX_PIXELS=4_000_000`, `LOG_RING=50`, `TOKEN_LOG_PREFIX=8`,
`TASK_ID_CHARS=8`, `BRIDGE_MAX_ENTRIES=50`, `IMAGE_SOURCE_MAX_PIXELS=40_000_000`, `IMAGE_HEADER_BYTES=256*1024`,
`IMAGE_FETCH_MAX_BYTES=20*1024*1024`, `CROP_TOLERANCE_PX=1`, `CAPTURE_ATTEMPTS=3`,
`CANVAS_SAMPLE_SIDE=512`, `MARKER_ERROR_CHARS=160`, `MIN_OPACITY=0.1`, `MIN_VISIBLE_SHARE=0.95`),
`SELECTORS` (`FORM`, `INPUT`, `RESPONSE_FIELDS`, `CAPTCHA_IMAGES`, `IFRAME`, `SCRIPT`,
`RECAPTCHA_BADGE`, `PAYMENT`, `SUBMIT` — по убыванию приоритета, `TEXT_INPUT`, `SEARCH_ROLE`, для popup и
настроек — `HEADING`, `STATUS`, `OUTPUT`, `LABEL_TEXT`, `OPTIONS_SAVE`, `OPTIONS_TEST`), `IMAGE` (параметры JPEG и сжатия), `IMAGE_SOURCE`,
`EVENT_NAMES` (`anticaptcha:solved|failed|status`), `STORAGE_KEYS`
(`config`, `log_ring`, `tasks`).

### `src/shared/reasons.js` + `src/shared/i18n.js`

`REASON` — все причины отказов: в `background/` и `content/` других текстов причин нет. Тексты входят
в контракт SPEC §10 и не переводятся: сменить текст — значит сломать скрипты, которые его сверяют.
`reasonKey(text)` → ключ перевода `reason_<имя>` или `bridge_<код>`, иначе `null`.
`safeReason(value)` → своя причина или код моста без изменений, всё прочее → `bridge_error`.

`i18n.js` подключают только popup и options: `t(key, ...подстановки)`, `reasonText(reason)`,
`translatePage(doc)` (заполняет `[data-i18n]`: в HTML `__MSG_*__` не работает). Ключ в `t()` —
всегда литерал, по нему `tests/unit/i18n.test.js` сверяет код с `src/_locales/{en,ru}`. Локаль по
умолчанию — `en`.

### `src/shared/config-schema.json` + `src/shared/config.js`

Схема = SPEC §8 (типы, дефолты, диапазоны: `max_wait_s` 30–1800,
`max_attempts` 1–5, `submit_delay_ms` 0–5000). `config.js` экспортирует
`DEFAULTS`, `validateConfig(raw) → {ok, errors, value}` (value — с дефолтами),
`normalizeBaseUrl(url)`, `resolveConfig(stored, baked)` (приоритет §12 SPEC),
`isAllowedHost(config, host)`, `parseOrigins(text)` — разбор поля `image_fetch_origins`: точные
http(s)-origins, маска или путь — ошибка. `cleanConfig(config)` — готовый конфиг, негодные поля
заменены умолчаниями; `parseHosts(text)` — хосты и маски `*.`, приведённые к hostname браузера,
`null` при ошибке.

### `src/shared/log.js` + `src/shared/url.js`

`logEvent(data, local, readConfig)`. Читалку конфига передаёт фон; без неё действует уровень по
умолчанию, поэтому на записи из content `log_level` не влияет. `shared` от `background` не зависит.
Событие `restore_failed` — ошибка. `redact(event)` — поля записи без ключа, токена и query.
`url.js`: `normalizePageUrl(href, sendFullUrl)`, `httpOrigin(href)`, `hostMatches(host, hosts)`,
`localImageHost(hostname)` (SPEC §11).

### `src/shared/image-plan.js` + `src/shared/image-size.js`

Чистые функции SPEC §9.3: `planDownscale({ width, height, byteLength, iterations })` →
`{ scale, quality, iterations, width, height } | null`, `fitImage(size, encode)`,
`fitsBody(byteLength)` (считает base64 и JSON), `cropArea({ rect, dpr }, bitmap)`,
`sameGeometry(a, b)`, `dataUriBytes(dataUrl)` — размер содержимого без декодирования,
`decodeOptions(size)` — параметры декодера: `undefined` — как есть, `null` — отказ.
`imageSize(buffer)` → `{ width, height }` из заголовка или `null`, если формат незнаком.

### `src/background/*`

`config.js`: `getConfig()`, `setConfig(patch)`, `getBaked()`, `onConfigChange(fn)`.
`api-client.js`: `createApiClient({ getConfig, log, fetchImpl, now })` →
`createTask(type, inputData)`, `getTask(id, type)`, `health()` — только HTTP по
контракту `docs/API.md`, без ретраев внутри (ретраи в `queue.js`); плюс
`API_STATUS`. Коды в `error.kind`: `unauthorized`, `forbidden`, `not_found`, `quota`,
`too_large`, `server`, `http` (прочие 4xx), `network`, `timeout`, `invalid_json`,
`invalid_response`, `empty_solution` (`solved` без решения), `task_failed`, `config`,
`unsupported`, `invalid_id`. Код → причина — таблица в SPEC §7.2.
`state-machine.js`: `nextState(from, to)` — недопустимый переход возвращает
текущее состояние; для `expired → queued` вместо `to` нужен объект `{ to, attempts, max_attempts }`;
`canTransition(from, to)`, `isTerminal(state)`, `TRANSITIONS`. Единственная дверь для смены статуса.
`task-store.js`: `createTaskStore(session)` → `save(getSnapshot)`, `load()`,
`clear()` — пишет только поля без токена, картинки и query-строки. Записи идут по одной, `getSnapshot()`
вызывается, когда до записи дошла очередь, а не при вызове `save`: снятых к этому времени задач в снимке нет.
`queue.js`: `createQueue({ apiClient, store, getConfig, sendToTab, log, timers })` (`timers` — часы и
таймеры, по умолчанию `globalThis`) →
`start()`, `admit(request)` → билет `{ refused, signal }`, `release(ticket)`,
`peek(request)` (ответ без картинки или `null`), `enqueue(request, ticket)`, `snapshot()`, `abandonTab(tabId)`,
`abandonFrame({ tabId, frameId, at })`, `onToken(fn)`,
`onState(fn)`, `report(ref, state, error)`, `depart(ref)` (форма ушла), `completeFrame({ tabId, frameId })`;
`ref` — `{ tabId, frameId, widgetUid, generation, taskId }`. Поллинг с backoff, дедлайн
`max_wait_s`, `max_attempts`, параллелизм 1. Изменение состояния оповещает вкладку
(`MSG.TASK_UPDATE`, один раз — §2.4) и подписчиков `onState`. В расширении на `onState`, `onToken` и
`onConfigChange` никто не подписан. Без оповещения проходят: снятие задачи при уходе страницы
фрейма, `failed` прежней задачи вернувшейся капчи, уборка в конце окна и снятие после сбоя записи. Повтор
после истечения создаётся сразу в `queued`, отдельного обновления о нём нет: состояние несёт ответ.

Сбои `storage.session`:

- не прочиталось при старте — вызов отклоняется, следующий читает снова. Уход вкладки или фрейма за это
  время запоминается и применяется после чтения, до первого запроса к сервису;
- не записалось при старте — очередь работает, снимок допишет следующая удачная запись;
- новую задачу первой пишет только её собственная запись. Пока та не удалась, в снимок чужой записи задача
  не попадает: иначе после сна воркера ушёл бы платный POST по задаче, в которой странице отказали;
- поэтому следующая удачная запись догоняет пропущенную только для задач, которые уже были записаны или
  восстановлены из хранилища;
- не записалась новая задача — она снимается, а запрос отклоняется. Повторный запрос о задаче, которая ещё
  пишется, ждёт той же записи и получает тот же отказ. `peek`, `report` и `depart` при
  сбое записи тоже отклоняются; роутер отвечает `{ ok: false, error: REASON.INTERNAL }`. Само изменение
  при этом остаётся в памяти, и его допишет следующая удачная запись;
- POST не уходит без удачной записи снимка перед ним: задача получает `failed` (`REASON.PROCESSING`).

`image-loader.js`: `createImageLoader({ tabs, windows, getConfig })` →
`loadImage(source, { id, frameId, widgetUid, generation, origin, signal })` →
`{ ok, image } | { ok: false, error, needsCapture }`.
`tab-capture.js`: `createTabCapture({ tabs, windows, fail })` → `capture(source, tab)` →
`{ dataUrl, area }`: одна очередь снимков на расширение, интервал `CAPTURE_INTERVAL_MS` до
проверки активной вкладки, сверка места после снимка. `windows` нет в Firefox для Android.
`messages.js`: `registerHandlers({ queue, apiClient, loadImage })` — роутер `MSG.*` с
таблицей допустимых источников, плюс `hostOf(url)`; наружу уходит только
`publicConfig`, где нет `api_key`.

### `src/options/*`

`form.js`: `createConfigForm(form)` → `{ fill, collect, accept }`. `collect` отдаёт только изменённые поля.

### `src/content/*`

`detectors.js`: `detectWidgets(doc) → profile[]`, `findResponseField(profile, doc)`,
`requiresRenderEvidence(profile)`, `toWireProfile(profile)`, `siteKeyFromQuery`,
`siteKeyFromRenderArgs`, `detectImageCaptcha`, `isSearchField`, `SITEKEY_ATTR`, `SOURCE`,
`collectWidgets`, `fieldsIn`, `profileFromRender`, `ownerForm(node)` — форма-владелец по атрибуту
`form` или предку, одна на детекцию, заполнение и отправку; `controls(form, selector)` — её элементы,
в том числе привязанные атрибутом `form`; `takesPart(field)` — поле на странице и не `:disabled`
(`readonly` не мешает; остальных правил отправки формы не проверяет); `widgetUid` —
реэкспорт из `src/shared/uid.js`. Профиль `image_text` несёт ещё `field` — сам узел поля; в
сообщения он, как и `container`, не попадает.
`MARKERS` (селекторы провайдеров из SPEC §6) остаются внутри `detectors.js`: это
данные детектора, а не протокол.
`visibility.js`: `visibleRect(element)` → `{ rect, share }` или `null` — видимая часть с учётом предков.
Из `transform` учтён только масштаб, остальное — в ограничениях SPEC §9.
`image-source.js`: `readImage(element, { capture })` → `{ source, identity }` (источник §2.4 и
признак тех же байтов) или `null`,
`measureImage(element)` → `{ rect, dpr, covered }`, `sourceKind`,
`imageIdentity(element)` — адрес `<img>`, дайджест `<canvas>` или `null`, если
прочитать нельзя (тогда авто-сабмита нет).
`canvas-raster.js`: `isBlankCanvas(canvas)`, `digest(text)`.
`observer.js`: `startScan(doc, onDetected, { debounceMs, onRefreshed })` →
`{ stop(), rescan(), profiles }`. `onDetected` — набор UID сменился, `onRefreshed` —
набор прежний, но элементы могли быть заменены. Наблюдаемые атрибуты: `data-sitekey`, `src`, `disabled`.
`entry.js` — запись об одном виджете и вопросы к ней (`createEntry`, `formOf`, `holdsToken`, `fresh`…).
`newAttempt()` — поля одной попытки: `emitted` (какие события страница получила; сам объект — метка
попытки), `taken` (ответ страница уже забрала, с формой или колбэком), `left`, `leftWith`,
`departures`. `missing(entry)` — причина, по которой ответа в доступном поле нет, или `null`.
`tracker.js`: `createTracker()` — какая запись отвечает за найденный профиль.
`candidates.js`: `createCandidates({ win, onConfirmed, onExpired })`, `hasEvidence(profile)` — §2.6.
`bridge-client.js`: `createBridgeClient(win)` → `send`, `ask(action, fields)` →
`{ ok, error, timeout, hasOpenDialog }`, `settle`.
`forms.js`: `createForms({ win, entries, onLeave })` — единственное место, где отправляется форма;
помнит отправленные узлы в `WeakSet`.
`page-state.js`: `createPageState({ win, version, entries })` — атрибуты и события SPEC §10.
Состояние документа живёт в `content.js` и в этих фабриках, а не на уровне модулей.
`content.js` — без экспортов, модуль с побочным эффектом: связывает их,
пишет `DOM_ATTR`-маркеры (словарь `data-anticaptcha-state` — SPEC §10:
`token_ready` наружу отдаётся как `polling`, `page_passed` — как `solved`,
`unknown`/`abandoned` — как `failed`), ставит гейт индикатора на `<html>` (SPEC §10), передаёт мосту
`EVENT_NAMES.STATUS|SOLVED|FAILED` через `BRIDGE.ANNOUNCE` (§2.6; `solved` — после
попытки авто-сабмита, чтобы `submitted` был честным), заводит форму по правилам
§7.5 (`page_passed` приходит только от фона, §2.4.1; форма, которую страница
перехватила `preventDefault` и шлёт через `fetch`, остаётся в `injected` с
`submitted: false` и второй раз не отправляется; чем скрипт различает случаи —
таблица в SPEC §7.5, новых атрибутов для этого нет), будит фон (`KEEPALIVE_MS`), опросом поля ловит истечение токена
(`EXPIRY_POLL_MS`; у `image_text` токена нет, и повтора по истечении тоже) и перед повтором шлёт мосту
`BRIDGE.RESET` (SPEC §5.3). Повтор после отправки формы и окно `NAV_WAIT_MS` — SPEC §7.5.

## 4. Сборка

`tools/build.mjs` (dev-dep `esbuild`, сборка без фреймворков в рантайме):

| Вход | Выход | Формат |
|---|---|---|
| `src/background/index.js` | `dist/{chrome,firefox}/background.js` | IIFE (MV3 SW в FF — scripts, не модуль) |
| `src/content/content.js` | `dist/*/content.js` | IIFE (контент-скрипты Chrome не поддерживают ESM) |
| `src/page/page-bridge.js` | `dist/*/page-bridge.js` | IIFE |
| `src/popup/index.js`, `src/options/index.js` | `dist/*/popup.js`, `options.js` | IIFE |
| `src/popup/popup.html`, `src/options/options.html`, `src/content/indicator.css`, `src/shared/ui.css` | те же имена в `dist/*` | копия |
| `src/_locales/{en,ru}/messages.json`, `src/icons/*.png` | те же пути в `dist/*` | копия |
| `src/manifest.common.json` + `manifest.<target>.json` | `dist/*/manifest.json` | слияние, подстановка версии |
| `config/ac-extension.config.json` | `dist/*/config/ac-extension.config.json` | разобранный и записанный заново JSON; битый останавливает сборку (см. §5) |
| `dist/firefox/` | `dist/firefox.xpi` | `web-ext build` → `firefox.zip`, затем переименование |

Перед сборкой `dist/` удаляется целиком. Константу `FIREFOX` esbuild подставляет по цели, читает её только
`browser-shim.js`.

Версия берётся из `package.json` — единственный источник, манифесты её
содержат только через слияние на сборке.

## 5. Baked config (SPEC §12)

MV3 service worker не может выполнить `.js`-файл страницы (`window.*` в нём нет,
`eval`/`new Function` запрещены `AGENTS.md`), поэтому в артефакт сборки
вшивается **JSON-вариант**, который SPEC §12 прямо допускает:
`config/ac-extension.config.json` → читается background через
`fetch(chrome.runtime.getURL("config/ac-extension.config.json"))` →
`JSON.parse`. Копируют `config/ac-extension.config.example.json`, а `.js`-шаблон
(`config/ac-extension.config.example.js`) остаётся человекочитаемым примером. Билд не читает ни тот, ни
другой: нет JSON-файла — в сборку идёт JSON с пустыми
`api_base_url` и `api_key`. Значения нормализуются при чтении (SPEC §12).
Приоритет не меняется: `storage.local` > baked > дефолты схемы.

## 6. Манифесты (SPEC §5.2)

1. `permissions` — только `storage` и `webNavigation`. Без второго невозможны
   `RESYNC` по SPA-навигации, `abandoned` при смене документа (SPEC §5.3), `page_passed` и защита от
   круга (§2.4.1). `tabs`, `scripting` и
   `web_accessible_resources` убраны в M6 как лишние, обоснования — [`STORE.md`](STORE.md).
2. `browser_specific_settings.gecko.strict_min_version` = `142.0` для декларации сбора данных.
3. `page-bridge.js` регистрируется вторым `content_scripts`-элементом с
   `run_at: "document_start"`, `world: "MAIN"`, `all_frames: true`.
4. `gecko.data_collection_permissions.required` включает `authenticationInfo`, `browsingActivity`,
   `websiteActivity` и `websiteContent`. Обоснование в [STORE.md](STORE.md).

## 7. Тесты

Юниты — `node --test` (без фреймворка, `engines` >= 20), фикстуры DOM —
`jsdom` (dev-dep). Внешняя сеть не нужна: `fetch` подменяется фейком. Исключение — loopback: тест
сервера фикстур поднимает его на локальном порту.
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
сервиса. `route`-перехваты записывают запросы. `watchService` пересылает их сервису, а непустой токен в
ответе целиком заменяет значением стенда, привязанным к номеру задачи. Настоящий токен в браузер не
попадает; что он у задачи есть, стенд проверяет отдельным запросом. Значение стенда в отчёте или
логе делает прогон неуспешным. `watchSubmits` передаёт
отправку на `/submitted` серверу фикстур, а что получит браузер, решает сценарий (ниже). По редиректам
сервиса стенд не ходит. `route.fetch` идёт из Node, мимо
host-resolver-rules, поэтому адрес в нём подставляется явно. Скрипты провайдеров
при этом грузятся настоящими с CDN — иначе перехват `render`/`callback`
(SPEC §7.4) проверять не на чём.

Отсюда следствия для e2e-тестов. Общие для обеих веток стенда — защита секретов, последовательное
выполнение и уборка временных файлов. Остальное делится так:

- **Chromium** (сценарии 01–15): реестр POST задач и проверка повторов, подмена токена, журнал событий
  страницы, сверка состояния очереди фона, доказательство источника картинки (`image_text`). Пункты ниже
  об этом относятся только к этой ветке.
- **Firefox** (`16-firefox.spec.mjs`): установка дополнения, DOM-контракт SPEC §10 и сценарий `image_text` с
  контрольным чтением задачи у сервиса и подсчётом отправок формы на локальном сервере. Запросы расширения
  к сервису ветка не перехватывает, поэтому один сабмит формы не доказывает, что оплачена одна задача.
  Имя фикстур подменяет `--add-host` обёртки, порт остаётся в адресе. Лог `web-ext` маскируется до записи
  на диск, а строка с секретом в нём делает прогон неуспешным. Без переменных окружения сервиса при прямом
  запуске раннера пропускается только `image_text`: остальным двум тестам сервис не нужен. Перед запуском
  Firefox стенд проверяет, что имя фикстур ведёт на loopback, иначе форма ушла бы на настоящий сайт.
  Уборке группы процессов нужен PID 1, который собирает сирот: в обёртке это `--init`. Без него убитый
  потомок остаётся зомби, и юнит «уборка снимает всю группу…» в контейнере, где PID 1 — сам Node, падает.

  **Доступ к Firefox во время прогона.** Флаг `--args=--remote-debugging-port=0` задаёт автоматический
  выбор порта WebDriver BiDi. Стенд читает адрес из строки Firefox в выводе `web-ext` и подключается к нему.
  Из-за `--network=host` контейнер разделяет сетевое пространство хоста. Пока Firefox слушает loopback,
  порт BiDi доступен без аутентификации всем процессам хоста. В живом сценарии `image_text` в этом
  браузере установлено расширение с рабочим ключом API.

  Стенд запускает `web-ext` с `--no-input` и `--no-config-discovery`, размещает профиль, `HOME` и `TMPDIR`
  в каталоге прогона, маскирует лог до записи и при завершении останавливает всю группу процессов.
  Одноразовый контейнер ограничивает только время жизни канала. Стенд не ставит пароль на порт BiDi
  и не изолирует его от сети хоста.

Сами следствия:

- `ANTICAPTCHA_URL`/`ANTICAPTCHA_KEY`/`ANTICAPTCHA_E2E` читаются только из
  окружения. `npm run e2e` без флага `ANTICAPTCHA_E2E=1` — пропуск с кодом 0; с флагом и без адреса или
  ключа — ошибка с именами переменных, код 1, docker не запускается. При прямом запуске раннера без них
  тест, которому нужен сервис, пропускается (`skip`). Ни URL, ни ключ
  не попадают ни в файл репозитория, ни в лог теста.
- Ветка Chromium: записываются все POST задач, на каждую задачу нужен ровно один принятый. Повтор допустим после `429`
  без номера задачи (один, через 10 с) и после несостоявшегося соединения (до трёх, через 1,5, 3 и
  6 с), если за ним пришёл принятый POST. После `5xx` и обрыва неизвестно, создана ли задача, поэтому
  прогон падает с этой причиной. Номера задач сценарий берёт у виджетов, а не из журнала запросов.
- В обеих ветках сообщения об ошибках не содержат строк из DOM и ответов сервиса. Таймаут одного теста — 600 с.
- `workers: 1` (и `fullyParallel: false`): воркер сервиса один и очередь общая с
  рабочими клиентами — параллельные прогоны и нагрузочные тесты запрещены.
- Живой прогон — `npm run e2e`. После `--` можно передать только `--list`, `-x`, `-g`/`--grep`,
  `-G`/`--grep-invert`, `--max-failures`, `--reporter` (`list`, `line`, `dot`) и имя сценария;
  остальное отвергается до запуска docker. Исходники монтируются только на чтение, в контейнер
  из окружения передаются только `ANTICAPTCHA_E2E`, `ANTICAPTCHA_URL` и `ANTICAPTCHA_KEY`; `HOME=/tmp` и
  `NPM_CONFIG_UPDATE_NOTIFIER=false` обёртка задаёт сама.
  Перед запуском docker обёртка проверяет наличие `manifest.json` в обеих сборках. Если хотя бы одного файла нет,
  она выходит с кодом 1 и сообщает `нужны обе сборки, dist/chrome и dist/firefox — сначала выполните npm run build`.
  Если в аргументах после `--` найден ключ, адрес сервиса или одна из их проверяемых форм, обёртка выходит
  с кодом 1 и сообщает `секрет в аргументах запуска`. В обоих случаях docker не запускается.
  Проверка аргументов нужна, поскольку командная строка docker видна в `/proc` и `ps`.
  Если docker завершён сигналом, обёртка возвращает `128 + номер сигнала` и пишет в stderr
  `e2e: прогон прерван, docker завершён сигналом <имя>`.
- В рабочее дерево стенд ничего не пишет: копия расширения с ключом, профили и
  результаты лежат во временном каталоге (`tests/e2e/paths.mjs`).
  `ANTICAPTCHA_E2E_TMP` и `ANTICAPTCHA_E2E_RUN` нужны только при прямом запуске раннера: обёртка их в
  контейнер не передаёт. `ANTICAPTCHA_E2E_TMP` — абсолютный путь вне рабочего дерева, проверяется после `realpath`.
  Каждый прогон заводит в нём свой каталог (0700, файл с ключом 0600) и удаляет его при любом
  выходе, кроме SIGKILL.
- Каталог прогона занимается при загрузке `playwright.config.mjs`. Если каталог с таким
  `ANTICAPTCHA_E2E_RUN` уже есть, прогон останавливается и не трогает его. `ANTICAPTCHA_E2E_LEASE`
  стенд ставит сам, задавать её нельзя. Отчёты удаляются на выходе; секрет или архив в них, как и
  секрет в логе, делает прогон неуспешным. Сообщение называет вид и число находок, но не имена
  файлов. `--output` и `--last-failed-file` запрещены: Playwright очищает каталог вывода до любых проверок
  стенда, поэтому отказ приходит уже при загрузке конфига.
- Источник картинки (`image_text`) доказывают HTTP-код картинки, запрошенной фоном, число полученных
  снимков вкладки и сам отправленный JPEG: знаки фикстуры на своих местах и цвет бумаги
  (`tests/e2e/raster.mjs`). На страницах, где ждём снимок, картинка чуть прозрачна и лежит на цветной
  форме, поэтому оттенок есть только у отрисованного браузером. Размер путь не доказывает:
  `image-text-once.html` показывает картинку в размере файла (200×70), и снимок от файла по нему не
  отличить. PNG и SVG по HTTP показаны как 300×105. Какой из нескольких снимков ушёл, стенд не различает. Перезапуск фона во время счёта
  снимков — сбой стенда. Ответ сверяется с `result.text` задачи по её номеру, а не с нарисованным
  текстом. Одноразовый адрес `/once/<nonce>.png` исключает скачивание, картинка за краем экрана —
  пригодный снимок.
- Картинка фикстуры лежит на том же origin, что и страница, поэтому `image_fetch` остаётся
  `same_origin`: отдельного тестового режима у расширения нет.
- Только фон ставит `page_passed` после наблюдаемой навигации того же фрейма (§2.4.1).
  По умолчанию стенд отвечает на `/submitted` кодом `204`: документ остаётся, виджет в
  `injected`. С `open(…, { navigate: true })` приходит страница ответа, и `page_passed`
  проверяется по снимку очереди фона: документа с маркерами уже нет. С `hold: true` стенд сам
  открывает фазы навигации: до смены документа и до конца загрузки фон обязан говорить
  `injected`, после — `page_passed`, а popup — подпись этого состояния из локали (`outcome_page_passed`).
- После отправки без навигации стенд ждёт `anticaptcha:solved` с `submitted: false`,
  выдерживает не меньше `NAV_WAIT_MS` и повторно сверяет отправки, POST задач, виджет и фон.
  Журнал событий лежит вне страницы, `solved` и `failed` в нём сверяются целиком: лишний `solved`, любой
  `failed`, чужой тип или виджет — ошибка. Записи `status` в сверку не входят: по ним стенд узнаёт
  `injected`, когда форма уже ушла и DOM документа не читается.
- Состав формы (`formdata.html`) подтверждают `FormData`, собранный страницей, и имена полей в теле
  POST. Наружу идут имена и булевы признаки, незнакомые имена только считаются.
- Видимость событий content в MAIN-мире доказывает текстовая капча: мост в ней не участвует. Счётчик на
  Turnstile доказывает только то, что мост их не повторил.
- Форма, отправленная страницей из `change`, проверяется на `image_text`: поле Turnstile мост заполняет
  заново, и ложного отказа там не бывает. После `preventDefault()` и `reset()` ожидаются
  `injected` и `submitted: false`.
- Живой прогон ветки Chromium 2026-12-28: 37 тестов в 15 файлах, прошли все 37, сервис
  принял 35 задач. Тест `image_text` с отправкой из `change`, очисткой поля и навигацией прошёл за 21,4 с;
  в прежнем прогоне он не завершался, потому что читал DOM документа, уже ушедшего с формой, — теперь исход
  берётся из `anticaptcha:status` и атрибутов, снятых в момент события. Что ещё не проверено — SPEC §14.
- Типы, чьи тестовые ключи проходят верификацию провайдера только на loopback
  (`recaptcha_v2` — `6LeIxAcTAAAA…`), в живом e2e всё равно участвуют:
  верификация токена расширению не нужна, а сервис отдаёт токен на публичном
  `page_url` (`tests/e2e/11-recaptcha-v2.spec.mjs`). Вне живого e2e остаются
  `recaptcha_v3` (задач с ним расширение не создаёт) и `yandex_smartcaptcha` — его сервис не
  решает достоверно (см. `docs/API.md`).
