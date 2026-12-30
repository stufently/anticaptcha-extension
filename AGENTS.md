# AGENTS.md

Правила для агента, который пишет код в этом репозитории.

## Что читать перед тем, как писать

1. `docs/SPEC.md` — техническое задание. Это контракт: архитектура (§5), детекция
   (§6), цикл решения (§7), конфиг (§8), DOM-контракт (§10), вехи (§15),
   приёмка (§14). Отклонения — только с явной записью в `CHANGELOG.md` и
   правкой SPEC в том же коммите.
2. `docs/API.md` — что и в какой форме принимает anticaptcha service.
3. `docs/HEADLESS.md` — требования к артефактам сборки (unpacked-папка для
   Chromium, unpacked-папка + xpi для Firefox).
4. `docs/PRIOR-ART.md` — готовые аналоги и что из них взято (не копируем код,
   копируем решения).
5. `docs/STORE.md` — права, раздача, подпись, тексты для магазинов и privacy policy.

## Репозиторий публичный

Сюда не попадает ничего про конкретную инсталляцию: реальные хосты и домены
сервисов, namespace'ы, IP, пути в хранилищах секретов, локальные пути, любые
живые ключи `ac_...`. В примерах — `https://anticaptcha.example.com` и
`ac_00000000000000000000000000000000`. История не переписывается: попавшее
остаётся навсегда. Файл с реальным ключом — `config/ac-extension.config.json`: его читает
сборка, образец — `config/ac-extension.config.example.json`. В `.gitignore` должны оставаться
`config/ac-extension.config.{js,json}` и исторические `config/local.config.{js,json}`
(их не читает никто).

## Устройство

- `src/` — исходники: `background/`, `content/`, `page/`, `popup/`, `options/`,
  `shared/`, `vendor/`, `_locales/` (en, ru), `icons/` (вывод `tools/icons.mjs`, лежит в git),
  три манифеста (`manifest.common.json` + chromium/firefox).
- `tools/build.mjs` → `dist/chrome/` (unpacked), `dist/firefox/` (unpacked),
  `dist/firefox.xpi`. `dist/` не коммитится.
- `tools/sign-firefox.mjs` (клиент — `tools/amo.mjs`) подписывает xpi в job `sign` релиза. К настоящему AMO из тестов и
  локально не обращаемся: номер версии там одноразовый. Ключи и порядок — `docs/STORE.md`.
- `fixtures/` — локальные HTML-страницы с виджетами (публичные тестовые ключи
  провайдеров). `tests/` — юниты и e2e. `examples/` — рабочие скрипты
  Puppeteer/Playwright/Selenium/nodriver/Camoucat (каталог — `camoufox/`, прежнее имя пакета),
  общий код `lib/`, проверки `selftest/`, запуск — `run.sh` и `Dockerfile`.

## Код

- Без фреймворков в рантайме: ванильный JS/ESM, `webextension-polyfill` —
  vendored в `src/vendor/`, не с CDN.
- Никакого удалённого кода: ни `eval`, ни `new Function`, ни динамическая
  загрузка скриптов. `page-bridge.js` — файл сборки.
- Различия Chrome/Firefox — только в `src/shared/browser-shim.js`, манифестах и сборке:
  `tools/build.mjs` задаёт `FIREFOX`, читает его только shim. В бизнес-логике `chrome.*` vs
  `browser.*` не различаем. Если API в одной среде нет, не ветвимся, а берём его из shim
  через `?.` (`windows?.onFocusChanged` в `src/background/tab-capture.js`).
- Один источник истины для общих констант (`src/shared/constants.js`) и для схемы
  конфига (`src/shared/config-schema.json`).
- Тексты интерфейса — только через `t('ключ')` из `src/shared/i18n.js`, в обеих локалях.
  Причины отказов в DOM — только строки `REASON` (`src/shared/reasons.js`) и коды `BRIDGE_ERROR`
  (`src/shared/constants.js`): это DOM-контракт (SPEC §10). И те и другие в DOM и событиях не
  переводим и не правим без записи об отклонении. Перевод для popup — ключи `reason_<имя>` и
  `bridge_<код>`.
- Новое право в манифесте — с обоснованием в `docs/STORE.md`.
- Таймауты, лимиты, селекторы и дедлайны — именованные константы, не литералы в теле функций.
  Значения из SPEC — в `src/shared/constants.js`, маркеры детекции (SPEC §6) — в
  `src/content/detectors.js`. Внутренний лимит, которого в SPEC нет, — константа своего модуля
  (`MAX_DEPARTURES` в `src/content/content.js`).

## Запреты

- Не логируем и не сохраняем API-ключ, полный токен и query-строку URL.
  Максимум в кольцевом логе — `token.slice(0, 8) + "…"` и `origin + pathname`; диагностика
  `check:package` печатает имена полей манифеста со значениями параметров, скрытыми до `…`.
  Исключение одно — ключ в конфиге: он может лежать в `storage.local` (`STORAGE_KEYS.CONFIG`), в
  `config/ac-extension.config.json` (оттуда сборка вшивает его в `dist/` и xpi), в обоих местах или
  нигде. В журнал, очередь, DOM, любой вывод в страницу и репозиторий ключ не попадает никогда.
- Кроме `api_base_url` разрешён только повторный GET картинки капчи с origin документа
  (`same_origin`, по умолчанию) или дополнительно с точных origins той же схемы из
  `image_fetch_origins` (`allowlist`). Обязательно исключать loopback и приватные адреса
  (по имени в URL, без DNS), использовать `redirect: 'error'`, не передавать ключ API. Остальные запросы запрещены.
- `recaptcha_v3` и `yandex_smartcaptcha` не включаются по умолчанию и не
  подаются пользователю как рабочие (см. SPEC §7.3, §16).
- Типы `slider` и `cloudflare_managed` из расширения не отправляются никогда.
- Не сабмитим форму без виджета капчи внутри; не сабмитим форму с платёжными
  полями; не сабмитим одну форму дважды.
- `page_control` по умолчанию выключен. Команду страницы `solve` не принимаем при любом значении.

## Тесты

```bash
npm run lint     # пересобирает dist/ (prelint), затем eslint + web-ext lint по dist/firefox
npm run check:examples  # eslint, node --check и py_compile по examples/
npm run check:package   # сверяет dist/ (chrome, firefox, xpi) с src/ и манифестами, сам не собирает; сборка с локальным ключом падает намеренно (STORE: перед раздачей api_key обязан быть пуст)
npm test         # юниты: внешняя сеть не нужна, нужен сокет на 127.0.0.1
npm run test:fast  # по ходу работы: без восьми долгих файлов. Перед коммитом — полный npm test, CI гоняет его же
npm run e2e      # нужны обе сборки dist/chrome и dist/firefox (npm run build), docker с образом Playwright (Chromium и Firefox в нём), живой инстанс сервиса
```

`npm run e2e` читает `ANTICAPTCHA_E2E=1`, `ANTICAPTCHA_URL`, `ANTICAPTCHA_KEY`;
без флага даже с `--list` команда печатает `skipped` и выходит с кодом 0, с флагом и без адреса или ключа — ошибка. Стенд запускает
Chromium и ветку Firefox (`web-ext run` + WebDriver BiDi). Обёртка сама добавляет
`--add-host example.com:127.0.0.1` и `--init`; при ручном `docker run` нужны оба.
Фикстуры для браузерных типов должны отдаваться с публичного имени: SSRF-guard сервиса отвергает loopback и приватные адреса,
поэтому `http://localhost` как `page_url` не работает.

Зелёные тесты — не довод. Перед «готово»: обе сборки ставятся вручную
(`chrome://extensions` → load unpacked; `about:debugging` → Load Temporary
Add-on) и сценарий SPEC §14.2 проходит на живом инстансе сервиса.

## Вехи и порядок

M0 → M1 → M2 → M3 → M4 → M5 → M6 (SPEC §15). M3 без M2 непроверяем, M1 без M0 —
бессмысленно. Одна веха — один PR со своими тестами и записью в `CHANGELOG.md`.

## Git

- Тема коммита: императив, ≤50 символов. Новый коммит, не `--amend`.
- Без трейлеров и упоминаний инструментов/моделей в сообщении коммита.
- `CHANGELOG.md`: каждое изменение в `[Unreleased]`, разделы
  `### Added|Fixed|Removed — YYYY-MM-DD`. Релиз: `[X.Y.Z] — YYYY-MM-DD`,
  вступление до первого `###` (уходит в заметки), версия в `package.json` и `package-lock.json`, тег `vX.Y.Z`:
  релиз GitHub соберёт `release.yml`. Порядок и пробный прогон — `docs/STORE.md`, «Выпуск на GitHub».
  В `src/manifest.*.json` поля `version` нет: его вписывает сборка из `package.json`.
