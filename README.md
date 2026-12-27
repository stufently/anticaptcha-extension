# Anticaptcha Browser Extension

Расширение для Chrome (Manifest V3) и Firefox, которое само находит капчу на
странице, отправляет её в
[anticaptcha service](https://github.com/stufently/anticaptcha)
и, получив токен, подставляет результат в виджет, вызывает колбэк провайдера и
отправляет форму. Пользователь не нажимает ничего.

Реализована первая версия (вехи M0–M3 SPEC §15): каркас, детекторы, клиент
anticaptcha service с очередью, инъекция токена, колбэк провайдера и
авто-сабмит. Текстовая капча (`image_text`, веха M4) — ещё нет.

## Что умеет

| Тип капчи | В расширении | Почему |
|---|---|---|
| Cloudflare Turnstile | ✅ основной сценарий | токен проверяется сервером сайта, IP не привязан |
| hCaptcha | ✅ основной сценарий | как выше |
| reCAPTCHA v2 (чекбокс) | ✅ | как выше; картиночный челлендж зависит от vision LLM на сервере |
| текстовая капча (`image_text`) | ❌ в разработке (M4) | нужен сбор картинки с страницы и OCR-задача |
| reCAPTCHA v3 | ⚠️ экспериментально, по умолчанию выключено | score назначает Google по сессии решавшего |
| Yandex SmartCaptcha | ⚠️ по умолчанию выключено | токен привязан к IP решавшего |
| `slider`, `cloudflare_managed` | ❌ не поддерживается | результат — куки/`cf_clearance` браузера воркера, бесполезны в браузере пользователя |

## Сборка и установка

```bash
npm ci
npm run build     # dist/chrome (unpacked), dist/firefox (unpacked), dist/firefox.xpi
```

Chrome: `chrome://extensions` → режим разработчика → «Загрузить распакованное» →
`dist/chrome`. Firefox: `about:debugging` → «Загрузить временное дополнение» →
`dist/firefox.xpi`. Настройка — в экране options (`api_base_url`, `api_key`);
для сборки без интерфейса — baked-конфиг (`docs/HEADLESS.md`).

## Документация

- [`docs/SPEC.md`](docs/SPEC.md) — техническое задание: архитектура, детекция,
  инъекция токена, настройки, безопасность, тесты, вехи.
- [`docs/API.md`](docs/API.md) — контракт с anticaptcha service: эндпоинты, лимиты,
  форма результатов.
- [`docs/HEADLESS.md`](docs/HEADLESS.md) — как загрузить расширение в Puppeteer,
  Playwright, Camoufox/Camoucat, Selenium, nodriver и другие.
- [`docs/PRIOR-ART.md`](docs/PRIOR-ART.md) — готовые плагины-аналоги и что из них взято.
- [`AGENTS.md`](AGENTS.md) — бриф реализующего агента.

## Статус

- [x] ТЗ и контракт API
- [x] Инструкция по установке в автоматизируемые браузеры
- [x] Каркас расширения (`src/`) — background, content, page-bridge, popup, options
- [x] Детекторы + извлечение `site_key` — атрибуты, `src` скрипта, перехват `render()`
- [x] Клиент API + опрос результата — одна активная задача, ретраи §7.2, дедлайн
- [x] Инъекция токена, колбэк, авто-сабмит — один сабмит на форму, стоп-условия §7.5
- [ ] `image_text` (веха M4)
- [x] Сборка Chrome/Firefox, тесты, CI — 129 юнитов, 11 живых e2e-сценариев

Живые e2e (`npm run e2e`) требуют инстанс anticaptcha service: креды читаются из
`.env` (`ANTICAPTCHA_E2E`, `ANTICAPTCHA_URL`, `ANTICAPTCHA_KEY`) и в репозиторий
не попадают; воркер у сервиса общий, поэтому тесты идут одним воркером.

## Лицензия

MIT
