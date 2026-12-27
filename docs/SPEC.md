# ТЗ: anticaptcha-extension

Браузерное расширение (Chrome MV3 + Firefox), которое автоматически решает капчу
на открытой странице через self-hosted [anticaptcha service](https://github.com/stufently/anticaptcha).

**Версия документа:** 0.1 (2026-12-27). Черновик для реализующего агента.
Пункты, помеченные **[RV]**, требуют решения владельца; **[AI]** — решает
агент по своему усмотрению и фиксирует в `CHANGELOG.md`.

---

## 1. Зачем

anticaptcha service решает капчу на своей стороне: воркер поднимает Chromium,
проходит виджет и возвращает токен. Сегодня этот токен получает скрипт
(Playwright/Puppeteer) — человеку в обычном браузере сервис недоступен.

Расширение закрывает разрыв: оно живёт в браузере пользователя, видит настоящую
страницу с настоящим виджетом и делает руками пользователя то, что делает
автоматизация. Вторая задача — тот же код подставляется в headless-прогон, чтобы
скрипты не писали свою логику обхода капчи (см. `docs/HEADLESS.md`).

**Что это даёт владельцу сервиса:** плагин — витрина и потребитель API: каждая
решённая капча проходит по тому же `POST /api/v1/task`, что и тесты, и
статистика/узкие места становятся видны на живых сайтах.

Успех выглядит так: на странице с Turnstile/hCaptcha/reCAPTCHA v2 пользователь
ничего не трогает, форма отправляется сама; на странице без капчи расширение не
делает ничего и не мозолит глаза.

## 2. Пользователи и сценарии

1. **Человек в Chrome/Firefox.** Ставит расширение, в options указывает URL
   своего инстанса и `ac_...`-ключ. Дальше работает молча.
2. **Автоматизация.** Прогон в Puppeteer/Playwright/Camoufox грузит расширение из
   папки, конфигурация вшивается в файл сборки (профиля нет), прогон ждёт
   DOM-маркер решения и идёт дальше.
3. **Отладка/демо сервиса.** Popup показывает очередь задач, статус, ошибку,
   кнопку «Решить сейчас» и «Выключить на этом хосте».

## 3. Границы

### Цели

- Детект капчи без навигации: reCAPTCHA v2/v3, hCaptcha, Cloudflare Turnstile,
  текстовая капча по картинке; SmartCaptcha — как best-effort.
- Полный цикл: задача → опрос → токен → подстановка в скрытое поле виджета →
  вызов колбэка провайдера → отправка формы с капчей.
- Один кодовой баз на Chrome и Firefox; сборка раздаёт два артефакта.
- Работа в headless/автоматизации без UI: конфигурация из файла сборки.
- Предсказуемый DOM-контракт состояния, на который может опереться сторонний
  скрипт (ожиданием по селектору, а не таймером).

### Не цели

- Не решаем `slider` и `cloudflare_managed`: их результат — куки браузера
  воркера, привязанные к его IP и User-Agent. В браузере пользователя они
  бесполезны. Типы в расширение не отправляем вообще.
- Не обходим WAF/«Just a moment...» перезагрузками и не эмулируем поведение
  мыши на странице пользователя — это делает воркер на своей стороне.
- Не хостим сервис, не делаем аккаунты, регистрацию, биллинг, «бесплатные
  лимиты»: ключ выдаёт админ инстанса.
- Не храним и не пересылаем ничего, кроме `page_url`, `site_key` и (для
  текстовой капчи) изображения.
- Не поддерживаем MV2 в Chrome (там только MV3) и не поддерживаем Safari, Edge
  legacy, Thunderbird.
- Не пишем свой UI-фреймворк: popup/options — статический HTML + ванильный JS.

### Антицели (плохо даже если работает)

- Расширение «решает» капчу на странице, где её нет, и при этом что-то сабмитит.
- Форма отправлена дважды, или отправлена форма без виджета капчи.
- Ключ `ac_...` попал в лог, в URL, в `chrome.storage.sync` или в теле
  сообщения на сторонний хост.
- Страница висит с индикатором «решаем» после неудачи — состояние обязано
  стать конечным (`failed`) и разблокировать интерфейс.
- На любой странице без капчи расширение тянет `<all_urls>`-разрешения «впрок»
  и держит долгоживущие слушатели, замедляющие рендер.

## 4. Контракт с сервисом

Полностью — [`docs/API.md`](docs/API.md). Для расширения значимо:

- Только два вызова: `POST /api/v1/task` и `GET /api/v1/task/{id}`. WS/стрима нет
  → только опрос.
- `Authorization: Bearer <ac_...>`; админ-токен для клиента не принимается.
- Активных задач на ключ — 20, сверх → `429`. Отмены задачи нет: ушёл пользователь
  с страницы — задача всё равно доживёт до `solved`/`failed` и займёт слот.
- `ANTICAPTCHA_TASK_TIMEOUT` по умолчанию 120 с; для челленджей с vision LLM
  владелец ставит ≥600 с → дедлайн опроса в расширении обязан быть настройкой,
  а не константой.
- Воркер один и берёт задачи последовательно: три капчи на странице = очередь,
  не параллель.
- `page_url` проходит SSRF-guard: loopback и приватные адреса отвергаются,
  схемы кроме `http/https` отвергаются → **`http://localhost:...` как `page_url`
  сервис не примет**, фикстуры для e2e должны жить на публичном имени.
- Для текстовой капчи: тело запроса ≤5 MiB (`413`), изображение ≤4 000 000
  пикселей и ≤4096 px по любой стороне. Значит перед отправкой дампим в
  JPEG/PNG с даунскейлом до лимитов, иначе задача падает на валидации.

## 5. Архитектура

### 5.1 Компоненты

```
┌─ MAIN world (window страницы) ───────────────────────────────┐
│ page-bridge.js  документ_start: перехват render/execute       │
│                 провайдеров, запись их колбэков, инъекция     │
│                 токена в ответ на команду из content script   │
└───────────────▲──────────────────────────────┬───────────────┘
                │ window.postMessage           │
┌───────────────┴──────────────────────────────▼───────────────┐
│ content.js (isolated world)                                   │
│   детекторы → профиль виджета → очередь страницы → статусы    │
│   в DOM (data-anticaptcha-*) и события                        │
└───────────────▲──────────────────────────────┬───────────────┘
                │ runtime messaging            │
┌───────────────┴──────────────────────────────▼───────────────┐
│ background (MV3 service worker / MV2 background script)       │
│   конфигурация, клиент API, глобальная очередь и дедлайны,    │
│   карта task_id ↔ (tabId, widgetId), fetch картинки для OCR   │
└───────────────▲──────────────────────────────┬───────────────┘
                │ runtime messaging            │
┌───────────────┴──────────────────────────────▼───────────────┐
│ popup.html (состояние, ручная задача, вкл/выкл по хосту)      │
│ options.html (URL, ключ, типы, таймауты, тест соединения)     │
└──────────────────────────────────────────────────────────────┘
```

Почему так, а не «всё в content script»:

- Запросы к API идут из background: у MV3-фонов есть `host_permissions` на хост
  сервиса и они не упираются в CORS страницы. **Запрещено** слать задачи из
  MAIN world: иначе запрос идёт от origin страницы и утекает в её CSP/метрики.
- Колбэк провайдера живёт в `window` страницы и недостижим из isolated world →
  отсюда `page-bridge.js` в MAIN world.
- Токен не должен попадать в isolated world без нужды — финальная запись в DOM
  делается в MAIN world, где её видит и сама страница.

### 5.2 Манифесты

Один источник, два манифеста на сборке (`src/manifest.chromium.json`,
`src/manifest.firefox.json`, общая часть — `src/manifest.common.json`), чтобы
различия не расползались по коду. Ориентир:

```jsonc
{
  "manifest_version": 3,
  "name": "Anticaptcha — автоматическое решение капчи",
  "version": "0.1.0",
  "description": "Rешает капчу на странице через ваш anticaptcha service.",
  "permissions": ["storage", "scripting", "tabs", "webNavigation"],
  "host_permissions": ["<all_urls>"],           // см. §11 про сужение
  "background": { "service_worker": "background.js" },   // FF: "scripts": [...]
  "content_scripts": [{
    "matches": ["<all_urls>"],
    "js": ["content.js"],
    "css": ["indicator.css"],
    "run_at": "document_idle",
    "all_frames": true
  }, {
    "matches": ["<all_urls>"],
    "js": ["page-bridge.js"],
    "run_at": "document_start",
    "world": "MAIN",
    "all_frames": true
  }],
  "web_accessible_resources": [{
    "resources": ["page-bridge.js"],
    "matches": ["<all_urls>"]
  }],
  "options_ui": { "page": "options.html", "open_in_tab": true },
  "action": { "default_popup": "popup.html" }
}
```

Разрешение `webNavigation` нужно для повторного сканирования после переходов
в SPA и отслеживания смены документа (§5.3). Минимальная версия Firefox 128
выбрана для запуска моста в `world: "MAIN"` на `document_start` до загрузки
скриптов страницы (§7.4).

Для Firefox: `"browser_specific_settings": {"gecko": {"id": "anticaptcha-extension@stufently.dev", "strict_min_version": "128.0"}}` —
**id обязателен**: без него неподписанный аддон не ставится постоянно, и его
требуют загрузчики автоматизации. В Firefox MV3 background — это scripts, не
service worker; `browser_action`/`action` различия закрывает полифилл
(`webextension-polyfill`, vendored, без CDN).

### 5.3 Машина состояний виджета

```
idle → detected → queued → submitted → polling → token_ready
     → injected → page_passed            ↘ failed
     ↘ expired → queued (пере-решаем, ≤ max_attempts)
```

- Одна запись на виджет, ключ — `(tabId, frameId, widgetUid)`; `widgetUid` —
  детерминированный id контейнера (путь в DOM + site_key), чтобы не плодить
  дубликаты после SPA-перерисовки.
- Нагрузили страницу заново — состояние старое выбрасываем (по `webNavigation`
  transition типа `loaded`/`spa*`), незакрытую задачу в background помечаем
  `abandoned`: не поллить, не отменять (отмены нет), не показывать.
- `expired`/`error-callback` от провайдера → повтор, максимум `max_attempts`
  (по умолчанию 2), с обязательным `reset()` виджета перед повтором **[AI]**.

## 6. Детекция капчи

Три уровня достоверности; уровня достаточно, чтобы поставить в очередь, но
`site_key` обязан быть найден, иначе задача не создаётся.

| Тип | Маркеры DOM/сети | Откуда брать `site_key` | Скрытое поле |
|---|---|---|---|
| reCAPTCHA v2 | `.g-recaptcha[data-sitekey]`; `iframe[src*="google.com/recaptcha/api2/anchor"]`; `window.grecaptcha` | атрибут `data-sitekey`, либо `grecaptcha.render(node, {sitekey})`, либо `___grecaptcha_cfg.clients` | `textarea[name="g-recaptcha-response"]` внутри контейнера виджета |
| reCAPTCHA v3 | `script[src*="recaptcha/api.js"][src*="render="]`; вызов `grecaptcha.execute(sitekey, {action})` | из `?render=` и из аргумента `execute` | поля нет — результат ждёт Promise страницы (§7.3) |
| hCaptcha | `.h-captcha[data-sitekey]`; `iframe[src*="hcaptcha.com/1/"]`; `window.hcaptcha` | как v2 | `textarea[name="h-captcha-response"]` |
| Turnstile | `.cf-turnstile[data-sitekey]`; `iframe[src*="challenges.cloudflare.com/turnstile"]`; `window.turnstile` | атрибут / `turnstile.render(node, {sitekey})` | `input[name^="cf-turnstile-response"]` (id может быть с суффиксом site_key — брать по `name`) |
| SmartCaptcha | `iframe[src*="smartcaptcha.yandexcloud.net"]`; `script[src*="smartcaptcha.yandexcloud.net/captcha.js"]` | из iframe `src` (`?sitekey=`) | имя поля зависит от сайта: искать `input[name*="smart" i]`, иначе только колбэк |
| текстовая | `img`/`canvas`, в `src`/`id`/`name`/`class`/`alt` есть одно из `captcha`, `verif`, `antibot`, `seccode`; рядом пустой `input[type=text]` с `code`, `captcha`, `answer` или `verify` в `name` | — | найденный input |

Правила:

- Все виджеты ищутся и в same-origin iframe: `all_frames: true` в content
  script. Cross-origin iframe провайдера нам не нужен — там решаем не мы; а
  виджет в iframe стороннего домена (встроенная форма) — нужен.
- Ищем через `MutationObserver` на `document.documentElement` + первичный scan
  на `document_idle`, debounce 250 мс; повторно сканируем на SPA-навигации
  (`webNavigation` из background → команда пересканировать).
- Не детектируем по одному лишь наличию `api.js`: страница может грузить скрипт
  проактивно. Нужно либо DOM-виджет, либо факт `render`/`execute`.
- Хост-фильтр: `host_blocklist` (по умолчанию пуст) и `host_allowlist`
  (пуст = все, кроме blocklist). **[RV]** нужен ли режим «только allowlist по
  умолчанию» для первой версии.

## 7. Цикл решения

### 7.1 Создание задачи

`type` — из детектора; `input_data`:

- браузерные виджеты: `{ site_key, page_url, render_mode }`.
- **`render_mode` по умолчанию `"widget"`.** Воркер тогда не грузит сайт
  клиента, а подставляет свою страницу с виджетом провайдера: быстрее, не
  упирается в WAF сайта и не тянет приватный URL пользователя. Это же
  рекомендация по приватности (см. §11).
- `page_url` по умолчанию — `origin + pathname` без query и hash. Query часто
  содержит токены, почтовые ссылки, `?backurl=`. Полной строкой `page_url`
  отправляется только если пользователь включил `send_full_url`.
- `image_text`: `{ image: "<base64>" }` (см. §9).

### 7.2 Опрос

- Интервал: 1500 мс первые 10 с, дальше 3000 мс (backoff ×1.5, потолок 5000 мс).
- Дедлайн: `max_wait_s` (по умолчанию 180) и отдельно «не больше, чем
  `ANTICAPTCHA_TASK_TIMEOUT` + 30 с» — последнее расширение не знает, поэтому
  просто настройка с дефолтом и полем в options **[AI]**.
- `status: solved` → токен из `result` (§4/API.md); `failed` → terminal state,
  текст `error` показываем в popup, не на странице; `404` → состояние
  `unknown`, останавливаем опрос.
- Ошибки сети/5xx — экспоненциальный retry, максимум 3, затем `failed`.
  `401` — немедленно `failed` с явной подсказкой «проверьте ключ» (не ретраим).
  `429` — ждём 10 с и одну повторную попытку, дальше `failed` с текстом про квоту.

### 7.3 Инъекция токена — ядро задачи

Порядок для виджета (v2/hCaptcha/Turnstile):

1. Найти контейнер виджета → найти внутри скрытое поле по `name` (не по `id`).
   Если на странице несколько виджетов одного типа — поле берём из того же
   контейнера, что и `site_key`; сопоставление по индексу рендера, который
   записал `page-bridge`.
2. Записать значение: `textarea.value = token` + `input.value = token`, затем
   диспатч `input` и `change` (bubbles). Некоторые сайты читают поле по событию.
3. Если поле вне формы — не сабмитим, только колбэк (§7.4).
4. Отметить состояние `injected` в DOM (см. §10).

Для **reCAPTCHA v3** (экспериментально, `recaptcha_v3_enabled = false` по
умолчанию) `page-bridge` подменяет `grecaptcha.execute`:

- при первом `execute(sitekey, {action})` заводим задачу с этим `site_key` и
  `action` и **возвращаем свой Promise**;
- параллельно (режим `shadow`, дефолт) зовём оригинал: если настоящий токен
  пришёл за `v3_grace_s` (3 с) — резолвим его и задачу в сервис не ждём; если
  нет — резолвим наш;
- резолв обязан быть одним значением (Promise), повторные `execute` на том же
  `sitekey+action` переиспользуют задачу, а не плодят новые.

**Важно для честности фичи:** v3 score назначает Google по сессии того, кто
решал (IP воркера, отсутствие истории). Подставленный токен сервер сайта
проверит и может отклонить. Фичу не подаём как рабочую: в popup — плашка
«экспериментально», в README — предупреждение, по умолчанию выключена.

### 7.4 Колбэк провайдера

Чтобы страница «сама прошла» проверку, мало записать поле: почти весь реальный
мир читает результат из `callback`, переданного при рендере. Поэтому
`page-bridge.js` на `document_start` (до загрузки `api.js`) ставит обёртки:

- `grecaptcha.render` / `grecaptcha.enterprise.render`, `hcaptcha.render`,
  `turnstile.render` — сохраняем `(widgetId, container, sitekey, parameters)`,
  включая `callback`, `expired-callback`, `error-callback`; дефолтные обработчики
  из `<script>`-параметра `onload=` — тоже.
- `MutationObserver` на атрибутах `data-callback` / `onload` у контейнеров
  виджетов (инлайновые виджеты задают колбэк там).
- Резолв промисов `turnstile.render(...).execute()` и `hcaptcha.execute()`,
  если страница их вызвала — отдаём наш токен (для v3-сценария).

Инъекция результата: `callback(token)` с `this` = контекст виджета; ошибки
оборачиваем в `try/catch` и пишем в статус `injected_with_error`, но сабмит не
отменяем, если страница сама не остановилась **[AI]**. Имя колбэка из атрибута
резолвим через `window[name]`, если передана строка.

### 7.5 Авто-сабмит

После `callback` — через `requestAnimationFrame` + `SUBMIT_DELAY_MS` (по
умолчанию 400 мс, настройка), давая странице обновить валидацию:

- Форма — ближайший `<form>`-предок контейнера виджета. Нет формы → не сабмитим.
- **Только одна форма на странице — та, что содержит виджет.** Никаких
  «найду первую кнопку submit».
- Отправка: `form.requestSubmit(submitButton)`, если кнопка найдена и не
  `disabled` — это запускает `submit`-хендлеры и HTML5-валидацию. Если
  `requestSubmit` недоступен/бросил — `form.submit()` **[AI]**.
- Идемпотентность: флаг на элементе формы `data-anticaptcha-submitted="1"`;
  повторный сабмит того же элемента запрещён до навигации.
- Стоп-условия (не сабмитим, оставляем заполненное поле + notify):
  - `auto_submit = false`;
  - в форме есть платёжные поля (`[name*="card"]`, `[name*="cvv"]`,
    `[name*="cvc"]`, `[autocomplete*="cc-"]`) — только заполнить;
  - страница перехватывает `window.confirm`/`alert` с незакрытым диалогом;
  - форма уже отправлена самой страницей (детект по `form.submit`-обёртке или
    `navigation`-событию) — не дублируем.
- После сабмита: ждём `webNavigation` `completed` ≤15 с. Если страница вернулась
  с той же неразрешённой капчей — помечаем `failed`, повторно **не** решаем
  (сэкономленный кредит и нервы пользователя).

## 8. Настройки

Единственный источник истины — `config`-объект в `chrome.storage.local` со
схемой в `src/shared/config-schema.json`; значения сшивки (§12) — дефолт для
пустого хранилища.

| Ключ | Тип | Дефолт | Смысл |
|---|---|---|---|
| `api_base_url` | string | `""` | например `https://anticaptcha.example.com` (без слэша на конце) |
| `api_key` | string | `""` | `ac_...` |
| `enabled` | bool | `true` | главный рубильник |
| `auto_solve` | bool | `true` | false = только по кнопке в popup |
| `auto_submit` | bool | `true` | §7.5 |
| `render_mode` | `"widget"\|"page"` | `"widget"` | §7.1 |
| `send_full_url` | bool | `false` | query/hash в `page_url` |
| `types` | object | `{turnstile:true, hcaptcha:true, recaptcha_v2:true, image_text:true, recaptcha_v3:false, yandex_smartcaptcha:false}` | per-type рубильник |
| `max_wait_s` | int | `180` | дедлайн опроса |
| `max_attempts` | int | `2` | пере-решение после `expired` |
| `submit_delay_ms` | int | `400` | задержка перед сабмитом |
| `host_allowlist` / `host_blocklist` | string[] | `[]` | точные хосты или `*.example.com` |
| `page_control` | bool | `false` | принимать команды со страницы (§10) |
| `show_indicator` | bool | `true` | значок на виджете |
| `log_level` | `"silent"\|"error"\|"info"` | `"error"` | консоль background |

Обязательна валидация на входе: пустой `api_base_url`/`api_key` → расширение не
шлёт ни одного запроса, popup объясняет что делать. `api_base_url` без `https://`
→ предупреждение (и разрешаем `http://` только для `localhost`/`127.0.0.1` в
dev-сборке).

## 9. Текстовая капча (`image_text`)

1. Детектор нашёл картинку + поле ввода.
2. Получаем байты:
   - `<img src="https|http">` — background делает `fetch(url)` (с `host_permissions`
     это не CORS-запрос страницы) и берёт `arrayBuffer`;
   - `data:` URI — декодируем;
   - `<canvas>` или картинка, недоступная по URL — `chrome.tabs.captureVisibleTab`
     в background + кроп по `getBoundingClientRect()` (координаты умножаем на
     `devicePixelRatio`) **[AI]**;
   - **нельзя** рисовать кросс-доменную `<img>` на canvas: `toDataURL()` даёт
     `SecurityError` (tainted canvas).
3. Нормализуем под лимиты сервиса: не больше 4096 px по стороне и 4 000 000
   пикселей, тело ≤5 MiB. Через `OffscreenCanvas` (или canvas в popup-фоне) →
   `image/jpeg` quality 0.92 → base64; не влезло — даунскейл ×0.8 по сторонам, ≤3 итераций.
4. Отправка `{type: "image_text", input_data: {image}}`, результат — `{"text": "..."}`.
5. Заполняем поле (`value` + `input`/`change`). Сабмит — по тем же правилам §7.5,
   но для текстовой капчи только если поле внутри формы с кнопкой; никогда не
   заполняем и не отправляем поисковые строки.

## 10. Контракт для автоматизации (DOM API)

Без этого headless-скрипты не смогут ждать решения — берём подход анти-капчи
(`.antigate_solver.solved`), но в пространстве имён расширения.

На `<html>`:

- `data-anticaptcha="1"` — расширение на странице вообще работает (ставит
  content script; надёжный признак установки, в отличие от MV3 service worker,
  который спит);
- `data-anticaptcha-version="0.1.0"`;
- `data-anticaptcha-status` — `idle|working|solved|failed` (агрегат по странице).

На контейнере виджета:

- `data-anticaptcha-widget` — тип (`turnstile`, ...);
- `data-anticaptcha-state` — `detected|queued|submitted|polling|injected|solved|failed|expired`;
- `data-anticaptcha-task` — `task_id` сервиса;
- `data-anticaptcha-error` — короткая причина при `failed`.

События в `window` (MAIN world, `detail` сериализуем сами):

- `anticaptcha:solved` → `{type, siteKey, taskId, widgetUid, submitted: bool}`;
- `anticaptcha:failed` → `{type, siteKey, taskId, error}`;
- `anticaptcha:status` → любое изменение состояния.

Программное управление (только при `page_control = true`, по умолчанию выключено,
потому что иначе любая страница сможет заставлять пользователя решать
капчу за его деньги):

```js
window.postMessage({ source: "anticaptcha-cmd", action: "solve", sitekey: "..." }, "*");
```

Виджет-индикатор (если `show_indicator`): маленький значок в углу контейнера —
спиннер/галочка/крестик, `position: absolute`, `pointer-events: none`,
`z-index: 2147483646`, без текста, чтобы не ломать вёрстку и не мешать клику.

## 11. Безопасность и приватность

- Ключ: `chrome.storage.local` **только**. `storage.sync` запрещён (улетает
  через серверы Google). Запрещён ключ в URL, в `console.log`, в имени задачи,
  в теле `error`-уведомления и в любых аналитиках — аналитики в расширении нет.
- Единственный исходящий хост — `api_base_url`. Сторонних запросов нет
  (ни шрифтов, ни статистики, ни «проверить обновление» с чужого домена).
- Никакого удалённого кода: `page-bridge.js` — файл сборки, никаких
  `eval`/`new Function`, никаких `internally_compatible` фокусов.
- `host_permissions: ["<all_urls>"]` — вынужденная мера для фетча картинок
  OCR; в релизной сборке рассматриваем `optional_permissions` + запрос хоста при
  первом включении `image_text` **[AI]**.
- Логи: в `chrome.storage` храним кольцо из 50 последних событий **без** ключа,
  без токена и без query-строк; полный токен не логируем никогда, максимум
  `token.slice(0, 8) + "…"`.
- Токен в DOM виден скриптам страницы — это норма (страница сама его читает), но
  `page_control` по умолчанию выключен, чтобы страница не могла управлять нами.
- Ограничение честности: `cf_clearance`/куки чужих сессий расширение не
  устанавливает и `document.cookie` не портит.

## 12. Конфигурация для автоматизации (без UI)

Сборка копирует локальный `config/ac-extension.config.json` в обе папки и XPI.
При отсутствии файла сборка создаёт JSON с пустыми полями `api_base_url`
и `api_key`. Файл `config/ac-extension.config.example.js` служит только примером
для чтения. Фоновый service worker не имеет объекта `window` и не исполняет
файлы настроек.

При запуске background читает JSON из пакета через `runtime.getURL`.
Для каждого параметра приоритет имеет `storage.local`, затем JSON из пакета,
затем дефолт схемы (§8). В копии распакованного расширения можно заменить
JSON до запуска браузера. Сборку с локальным ключом нельзя публиковать.

## 13. Сборка и структуры репозитория

```
anticaptcha-extension/
├── src/
│   ├── manifest.common.json manifest.chromium.json manifest.firefox.json
│   ├── background/     # api-client.js queue.js config.js messages.js
│   ├── content/        # detectors.js observer.js content.js indicator.css
│   ├── page/           # page-bridge.js (MAIN world)
│   ├── popup/  options/
│   ├── shared/         # config-schema.json constants.js log.js
│   └── vendor/webextension-polyfill.js
├── config/             # baked config для автоматизации (+ .example)
├── fixtures/           # локальные страницы-виджеты (тестовые ключи провайдеров)
├── tests/              # unit (vitest/node:test) + e2e (Playwright)
├── tools/build.mjs     # → dist/chrome/, dist/firefox/ (+ .xpi)
├── examples/           # puppeteer/, playwright/, camoufox/, selenium/
├── docs/               # этот SPEC, API.md, HEADLESS.md, PRIOR-ART.md
└── CHANGELOG.md
```

- Node ≥ 20 LTS (сверить с `engines` на момент сборки), без фреймворков в рантайме;
  dev-зависимости: `web-ext`, `playwright`, `vitest` (или `node --test`) **[AI]**.
- `npm run build` → `dist/chrome` (unpacked) и `dist/firefox` (+ `dist/firefox.xpi`).
- `npm run lint` → `web-ext lint --source-dir dist/firefox` + ESLint flat config.
- CI (GitHub Actions): lint → unit → build → e2e на Chromium (Playwright,
  persistent context) + Firefox (web-ext run / geckodriver, если раннер
  позволяет **[AI]**). Без сети для unit-тестов; e2e требует выхода к
  провайдерам и к сервису — отдельный job с `workflow_dispatch`.

## 14. Тесты и критерии приёмки

**Модель:** реальные ключи провайдеров — только публичные демо-страницы, потому
что `page_url` сервиса проходит SSRF-guard и `http://localhost` отвергает.

Unit (без браузера, jsdom):

- каждый детектор на fixture-HTML → ожидаемый `{type, site_key, frameId}`;
- сопоставление «виджет → скрытое поле» при двух виджетах одного типа;
- парсинг `site_key` из `?render=`, из `render()`-параметров, из iframe `src`;
- нормализация `page_url` (query/hash срезаны; `send_full_url` сохраняет);
- даунскейл изображения: 5000×5000 PNG → ≤4096 по стороне, ≤4M px, ≤5 MiB;
- схема конфига: валидация/дефолты/приоритет baked < storage;
- клиент API: `401` без retry, `429` один retry, `5xx` три ретрая с backoff,
  дедлайн `max_wait_s`;
- чистая машина состояний (таблица переходов + `expired` ≤ `max_attempts`).

E2E (Playwright, `channel: 'chromium'`, `launchPersistentContext`):

1. Страница без капчи → на `<html>` нет `data-anticaptcha-status`, ни одного
   запроса к сервису (перехват по `browser.on('request')`), `chrome.*` вызовов
   к сети нет.
2. Страница с Turnstile (тестовый ключ Cloudflare) + форма → через сервис токен
   в `input[name^="cf-turnstile-response"]`, `callback` вызван, форма
   отправлена, `data-anticaptcha-state="solved"`, ровно **одна** задача.
3. hCaptcha (тестовый ключ hCaptcha `10000000-ffff-ffff-ffff-000000000001`) —
   то же; отдельный тест: чекбокс-путь без челленджа.
4. reCAPTCHA v2 (тестовый ключ Google `6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI`)
   — чекбокс → токен → колбэк → submit.
5. Два виджета на странице → две задачи, каждая в своё поле, сабмит один.
6. `auto_submit=false` → поле заполнено, форма не отправлена.
7. Прогон с битым ключом → `failed` за ≤ `max_wait_s`, в popup текст ошибки,
   страница разблокирована (индикатор не крутится).
8. Повторный запуск на той же странице не создаёт вторую задачу (идемпотентность).
9. Форма с `[name*="card"]` → заполнено, не сабмитится.

Критерий «готово»: юниты и e2e зелёные в CI, `web-ext lint` без `error`, сборка
ставится вручную в Chrome (`chrome://extensions` → load unpacked) и Firefox
(`about:debugging` → Load Temporary Add-on), сценарий 2 проходит на живом
инстансе сервиса.

## 15. Вехи

| Веха | Содержание | Готовно когда |
|---|---|---|
| M0 | Каркас: манифесты, билд, линт, CI, popup/options-заглушки, конфиг-схема | две сборки ставятся, CI зелёный |
| M1 | Детекторы + извлечение `site_key`/полей, DOM-маркеры, unit-тесты | юниты по §14 на фикстурах |
| M2 | Клиент API + очередь + опрос + popup-статусы; **только заполнение поля** | e2e 2–5 в части «токен в поле» |
| M3 | `page-bridge`: перехват render/execute, колбэки, авто-сабмит | e2e 2–5, 6, 8, 9 полностью |
| M4 | `image_text` (capture → даунскейл → OCR → заполнение) | отдельный e2e, лимиты подтверждены |
| M5 | Firefox-сборка, `web-ext sign`-инструкции, `examples/` + `docs/HEADLESS.md` в работе | расширение грузится в Puppeteer, Playwright, Camoufox, Selenium |
| M6 | Пермиссии (optional host), i18n (RU/EN), упаковка в магазины, CHANGELOG | `web-ext lint` чисто, манифест с минимальными правами |

Порядок M1→M3 фиксирован: инъекция без детекции бессмысленна, а M3 без M2
непроверяем. **[RV]** M4 до или после M5.

## 16. Риски

| Риск | Митигация |
|---|---|
| Магазин завернёт «обходчик капчи» (политики Google/Mozilla про обман функциональности / обход чужой защиты) | Релиз — unpacked/self-host + `web-ext sign` (unlisted) для Firefox; формулировки описания: «works with your own anticaptcha service» |
| Сайт читает токен только из `callback` и рендерит его до нашего вмешательства | Перехват на `document_start`; если колбэк уже вызван с `null` — повторный вызов с токеном + `reset()` **[AI]** |
| `render_mode="widget"` даёт токен, а сайт сверяет домен/_referer_ жёстче, чем провайдер | Переключатель `render_mode="page"` в options; в README — что это медленнее и упирается в WAF |
| reCAPTCHA v3 / SmartCaptcha не проходят из-за IP | Выключено по умолчанию, честная плашка в UI, ссылка на `proxy` в API |
| Один воркер = очередь; на странице 3 капчи → таймаут | `max_wait_s` в options, статус `queued` в popup, предупреждение про параллелизм в `docs/API.md` |
| SPA-разметка пересоздаёт виджет, мы уходим в цикл | `widgetUid`, лимит `max_attempts`, дедлайн на страницу (не больше N задач за load) **[AI]** |
| Кросс-доменные iframe: виджет не виден content script | `all_frames` + `frameId` в ключе состояния; для OOPIF в MV3 доступ ограничен — фиксируем как известное ограничение |
| Зависание `polling` после закрытия вкладки | `tabs.onRemoved`/`webNavigation` → `abandoned`, опрос стоп |

## 17. Что решает реализующий агент

Помечено **[AI]** выше, плюс: библиотека тестов (vitest vs `node --test`),
формат `widgetUid`, способ кропа для OCR, структура `messages.js`, i18n-механика,
детали stealth (расширение само по себе не должно прятаться, но и не должно
добавлять заметных следов в DOM сверх §10).

## 18. Открытые вопросы владельцу

1. Нужен ли в v1 режим «только по клику в popup» как основной (для экономии
   квоты), или `auto_solve=true` по умолчанию — как в §8.
2. `host_allowlist` по умолчанию пуст (решаем везде) или расширение стартует с
   пустого списка и решает только после явного «включить на этом сайте».
3. Публикация в Chrome Web Store — нужна ли в плане v1 (тогда добавляем
   требования к политике и тексту описания), или только unpacked/self-host.
