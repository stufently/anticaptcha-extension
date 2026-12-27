# Changelog

Все значимые изменения документируются здесь. Формат —
[Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версии по
[SemVer](https://semver.org/lang/ru/).

## [Unreleased]

### Added — 2026-12-27

- M0 — каркас расширения (веха SPEC §15): манифесты
  (`src/manifest.common.json` + chromium/firefox), сборка `tools/build.mjs`
  (esbuild, IIFE для всех пяти точек входа, `dist/chrome`, `dist/firefox`,
  `dist/firefox.xpi` через `web-ext build`), shared-слой (`constants.js`,
  `config-schema.json`, `config.js`, `log.js`, `browser-shim.js`), vendored
  `webextension-polyfill@0.12.0` вместо CDN, заглушки background/content/
  page-bridge/popup/options, ESLint flat config, CI `lint → test → build`
  (e2e только `workflow_dispatch`), 12 юнитов на схему конфига, приоритет
  baked < storage, redaction и DOM-маркеры установки (SPEC §5.2, §8, §10–14).
- `docs/CONTRACT.md` — внутренний контракт модулей, который SPEC §17 отдавал на
  усмотрение реализующего агента: форма профиля виджета и задачи, таблица
  сообщений `MSG.*`, формат `widgetUid`, экспорты `src/shared/*` и `src/*`,
  таблица сборки, стратегия e2e в обход SSRF-guard.
- Отклонения от SPEC, внесённые в тот же документ: baking конфига через JSON, а
  не через `window.ANTICAPTCHA_BAKED_CONFIG` (у MV3 service worker нет `window`,
  `eval` запрещён — SPEC §12, `config/ac-extension.config.example.json`,
  `docs/HEADLESS.md`); `webNavigation` в разрешениях (пересканирование SPA и
  `abandoned`, SPEC §5.2); `strict_min_version` Firefox 128.0 вместо 115.0
  (`world: "MAIN"` появился в 128, а инъекция до загрузки `api.js` — ядро
  SPEC §7.4); `indicator.css` подключается manifest'ом, а не внедряется из JS.
- Спецификация расширения: `docs/SPEC.md` (архитектура, детекция, инъекция
  токена, колбэки провайдеров, авто-сабмит, настройки, безопасность, тесты,
  вехи), `docs/API.md` (контракт с anticaptcha service), `docs/HEADLESS.md`
  (загрузка в Puppeteer, Playwright, Camoufox/Camoucat/Camouwolf, Selenium,
  nodriver), `docs/PRIOR-ART.md` (аналоги).
- `AGENTS.md` — бриф реализующего агента; `config/ac-extension.config.example.js`
  — шаблон конфигурации для сборки без интерфейса.
- M1 — детекторы виджетов (`src/content/detectors.js`, 46 юнитов вместе с
  наблюдателем): профили `turnstile` / `hcaptcha` / `recaptcha_v2` по трём
  признакам — DOM-атрибуты контейнера, `src` загрузочного скрипта провайдера и
  вызов `render`; извлекаются `siteKey`, `fieldNames`, `action`,
  `containerPath`, флаг `preSolved`. Наблюдатель (`src/content/observer.js`)
  сканирует документ с дебаунсом и поднимает `onDetected` только при смене
  набора uid; профили всегда отдаются свежие, потому что перерендер оставляет
  прежний uid в новом элементе (SPEC §6.1–6.3).
- `src/shared/uid.js` — единый `widgetUid` для обоих миров:
  `type:siteKey[:8]:pathKey`, где `pathKey` — цепочка индексов детей от
  `documentElement`; элементы вне `<body>` получают пустой путь, чтобы uid не
  менялся от загрузки head-скриптов.
- M2 — очередь решения (`src/background/queue.js`, 20 юнитов вместе с клиентом,
  машиной состояний и нормализацией URL): клиент anticaptcha service
  (`api-client.js`) с таймаутом запроса, `src/background/state-machine.js` как
  единственной дверью переходов и `task-store.js` для `storage.session`.
  Политика повторов (SPEC §7.2): `401` — отказ без ретрая, `429` — 10 с и ровно
  один повтор, сеть/5xx — не больше `NETWORK_RETRIES` с множителем
  `RETRY_FACTOR`, `404`/`not_found` — `unknown`. Параллелизм очереди — 1 задача,
  дедлайн `max_wait_s`, лимит активных задач `MAX_ACTIVE_TASKS` местный; в
  хранилище и кольцевом логе не бывает токена, картинки и query-строки.
- M3 — мост в MAIN-мире (`src/page/registry.js` + `page-bridge.js`, 28 юнитов):
  перехват `grecaptcha` / `hcaptcha` / `turnstile.render` и `execute` (v3),
  колбэки `callback` / `expired-callback` / `error-callback`, команды
  `register` / `inject` / `probe` / `reset` / `enable-v3` и события
  `widget-seen` / `result` через `postMessage` со `targetOrigin = location.origin`
  (SPEC §10). `page-bridge.js` — файл сборки, удалённого кода нет.
- Интеграция вех: `src/content/content.js` — isolated-слой, который ведёт
  карту виджетов страницы, пишет токен во все поля контейнера с именами из
  `fieldNames`, ждёт ack от моста, заводит форму (SPEC §7.5: не сабмитим без
  ответа от фона, с платёжными полями, вторую отправку той же формы), будит
  спящий MV3-фон (`KEEPALIVE_MS`) и ловит истечение токена опросом поля
  (`EXPIRY_POLL_MS`: провайдер сбрасывает `value`, мутаций DOM при этом нет),
  перед повтором шлёт мосту `reset` (SPEC §5.3). Наружу — только словарь §10:
  `token_ready` показывается как `polling`, `page_passed` как `solved`
  (приёмка §14.2), `unknown`/`abandoned` как `failed`; в `window` уходят
  `anticaptcha:status|solved|failed` с примитивным `detail`, `solved` — после
  попытки авто-сабмита, чтобы `submitted` соответствовал факту;
  `src/background/messages.js` — маршрутизация `MSG.*` с проверкой источника и
  гейтами до сетевого запроса (enabled → auto_solve → хост → креды → вкладка);
  `src/popup/index.js` + `state-view.js` — состояние вкладки, ручное решение и
  выключение хоста; `src/options/index.js` — тест соединения. Таймауты и лимиты
  вынесены в `src/shared/constants.js` — в теле функций больше нет литералов.
- Фикстуры (`fixtures/`, 12 страниц) и `tools/fixture-server.mjs` — локальные
  страницы с виджетами на публичных тестовых ключах провайдеров: без капчи,
  turnstile/hcaptcha/reCAPTCHA v2–v3, две капчи на странице, уже решённая,
  платёжная форма, iframe-обёртка, `image_text`, `smartcaptcha`.
- E2E-харнес (`tests/e2e/`, 9 сценариев SPEC §14.2, `tools/e2e.mjs`,
  `playwright.config.mjs`): прогон только в контейнере
  `mcr.microsoft.com/playwright:v1.66.1-jammy`, воркеры по одному (у сервиса
  общий воркер), креды читаются из `.env`, baked-копия сборки создаётся с правами
  0600 и удаляется после теста. SSRF-guard сервиса отвергает loopback, поэтому
  фикстуры отдаются под `example.com` через
  `--host-resolver-rules=MAP example.com 127.0.0.1:<порт>`. Вывод runner'а
  фильтрует адрес сервиса и ключ.
- Принятые предупреждения `web-ext lint`: `data_collection_permissions` появился
  в Firefox 140, а `strict_min_version` зафиксирован SPEC §5.2 на 128.0 — ключ
  игнорируется старыми версиями; предупреждений два, ошибок ноль.
