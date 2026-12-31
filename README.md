# Anticaptcha Browser Extension

Расширение для Chrome (Manifest V3) и Firefox, которое само находит капчу на
странице, отправляет её в
[anticaptcha service](https://github.com/stufently/anticaptcha)
и вписывает ответ в поле. По умолчанию расширение может автоматически отправить
форму с капчей один раз. Форму с платёжными полями само оно не отправляет, но отправку
скриптом сайта не останавливает.

## Что умеет

| Тип капчи | Статус |
|---|---|
| Cloudflare Turnstile, hCaptcha, reCAPTCHA v2 | Включены по умолчанию |
| Текстовая капча (`image_text`, M4) | Включена. Нужны читаемая картинка и пустое поле. Для автоотправки они должны быть в одной форме. Все ограничения в [SPEC §9](docs/SPEC.md#9-текстовая-капча-image_text) |
| reCAPTCHA v3 | Не поддерживается. Задача не создаётся, даже если тип включён в настройках |
| Yandex SmartCaptcha | Экспериментальный тип, выключен по умолчанию. Работа на сайтах не подтверждена, сайт может отклонить токен |
| `slider`, `cloudflare_managed` | Не поддерживаются |

Для автоматизации ждите `data-anticaptcha-state="injected"` на виджете и проверяйте, что рядом нет
`data-anticaptcha-error`: с причиной инъекция не подтверждена, и `anticaptcha:solved` не придёт.
У AJAX-формы без навигации событие `anticaptcha:solved` содержит `submitted: false`.
Проверяйте результат по ответу сайта. Атрибут `data-anticaptcha-submitted="1"`
на форме означает попытку автоотправки. Подробнее в [HEADLESS.md](docs/HEADLESS.md).

## Сборка и установка

Готовые пакеты лежат на странице [Releases](https://github.com/stufently/anticaptcha-extension/releases), там
же шаги установки. Выпуски 0.x предварительные. Подписан ли xpi для Firefox, скажут заметки
выпуска и имя файла: неподписанный кончается на `-unsigned.xpi` (кроме v0.1.0, там пометки в имени нет). Сборка из исходников:

```bash
npm ci
npm run build     # dist/chrome (unpacked), dist/firefox (unpacked), dist/firefox.xpi
```

Chrome: `chrome://extensions` → режим разработчика → «Загрузить распакованное» →
`dist/chrome`. Firefox 142+ — `about:debugging` → «Загрузить временное дополнение» →
`dist/firefox.xpi`. Настройка — в экране options (`api_base_url`, `api_key`);
для сборки без интерфейса — baked-конфиг (`docs/HEADLESS.md`).

Остальные настройки в экране options ([SPEC §8](docs/SPEC.md#8-настройки)): `enabled`, `auto_solve`,
`auto_submit`, `render_mode`, `send_full_url`, `types`, `max_wait_s`, `max_attempts`,
`submit_delay_ms`, `host_allowlist`, `host_blocklist`, `image_fetch`, `image_fetch_origins`,
`show_indicator`, `log_level`. Ключа `page_control` в форме нет: это резерв, он ничего не включает.

`render_mode: "page"` нужен, если сайт не принимает ответ, полученный на отдельном виджете. Он медленнее:
сервис загружает сам сайт, и защита сайта может его не пустить. `host_allowlist` ограничивает только
автоматическое решение, кнопка «Решить сейчас» работает и на остальных сайтах.

## Документация

- [`docs/SPEC.md`](docs/SPEC.md) — техническое задание: архитектура, детекция,
  инъекция токена, настройки, безопасность, тесты, вехи.
- [`docs/API.md`](docs/API.md) — контракт с anticaptcha service: эндпоинты, лимиты,
  форма результатов.
- [`docs/HEADLESS.md`](docs/HEADLESS.md) — как загрузить расширение в Puppeteer,
  Playwright, Camoufox/Camoucat, Selenium, nodriver и другие.
- [`docs/MANUAL-CHECK.md`](docs/MANUAL-CHECK.md) — ручная установка обеих сборок, сценарий 2 и живой
  прогон: проверка владельцем перед релизом.
- [`docs/PRIOR-ART.md`](docs/PRIOR-ART.md) — готовые плагины-аналоги и что из них взято.
- [`AGENTS.md`](AGENTS.md) — бриф реализующего агента.

## Статус

- [x] ТЗ и контракт API
- [x] Инструкция по установке в автоматизируемые браузеры
- [x] Каркас расширения (`src/`) — background, content, page-bridge, popup, options
- [x] Детекторы + извлечение `site_key` — атрибуты, `src` скрипта, перехват `render()`
- [x] Клиент API + опрос результата — одна активная задача, ретраи §7.2, дедлайн
- [x] Инъекция токена, колбэк, авто-сабмит — один сабмит на форму, стоп-условия §7.5
- [x] Текстовая капча (M4), [примеры](examples/README.md) (M5), локализация и [документы для магазинов](docs/STORE.md) (M6)

Юниты запускает `npm test` (по ходу работы — `npm run test:fast`, без долгих файлов),
линтеры — `npm run lint` (сначала пересобирает `dist/`), проверку примеров —
`npm run check:examples`, целостность собранных пакетов — `npm run check:package` (нужна собранная `dist/`;
сборка с локальным ключом в `config/` падает намеренно).

Перед `npm run e2e` подготовьте обе сборки (`dist/chrome` и `dist/firefox`) командой `npm run build`.
Даже при фильтре по Chromium общий этап `global-setup` копирует оба пакета.

Для живого прогона и списка сценариев (`node tools/e2e.mjs --list`) нужны Docker и переменные
`ANTICAPTCHA_E2E=1`, `ANTICAPTCHA_URL`, `ANTICAPTCHA_KEY`. Список выводит Playwright внутри контейнера.
Без `ANTICAPTCHA_E2E=1` обе команды печатают `skipped` и выходят с кодом 0 до запуска Docker.
С флагом, но без адреса или ключа обёртка называет недостающие переменные и выходит с кодом 1.

## Лицензия

MIT
