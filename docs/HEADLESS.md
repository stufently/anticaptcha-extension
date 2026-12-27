# Установка расширения в автоматизируемые браузеры

Зачем: тот же код, что решает капчу у пользователя, подставляется в headless-прогон,
чтобы в скрипте не писать свою логику обхода. Расширение в прогоне настраивается
без UI (см. § «Конфигурация без интерфейса»).

Собрать артефакты один раз:

```bash
npm run build
# dist/chrome/   → unpacked Chrome MV3 (Puppeteer, Playwright, Selenium, Camouwolf, nodriver)
# dist/firefox/  → unpacked Firefox add-on (Camoucat, web-ext, Selenium temporary install)
# dist/firefox.xpi → подписываемый пакет (Selenium, постоянная установка)
```

## Что верно для всех Chromium-обёрток

1. **Расширения не работают в старом headless.** Нужен новый headless
   (`--headless=new`; в актуальных Puppeteer/Playwright `headless: true` — уже
   новый) или headed-режим под `xvfb-run`:
   ```bash
   xvfb-run -a node run.js
   ```
2. **Брендовый Google Chrome и Microsoft Edge новых версий (с Chrome 139) теряют
   флаги side-load расширений** (`--disable-extensions-except`,
   `--extensions-on-chrome-urls`). Для автоматизации берите Chromium из
   комплекта инструмента (Playwright bundled Chromium, Chrome for Testing у
   Puppeteer), а не системный Chrome.
3. **Флаги всегда парой.** `--load-extension` без `--disable-extensions-except`
   оставляет в профиле прочие расширения; в Chromium-профилях автоматизации
   профиль обязан быть persistent (`--user-data-dir=...`) — иначе расширение
   не доживает до страницы.
4. **Признак установки — не service worker.** MV3 worker останавливается после
   ~30 с простоя и поднимается по требованию, поэтому «worker не найден» ≠
   «расширение не встало». Надёжный признак для прогона — наш DOM-маркер:
   ```python
   page.wait_for_selector('html[data-anticaptcha="1"]', timeout=15_000)
   ```
   В Puppeteer дополнительно есть `await browser.extensions()` (Map id → метаданные).
5. **Ожидание решения** — по контракту из SPEC §10, а не по «прошло N секунд»:
   ```python
   page.wait_for_selector('html[data-anticaptcha-status="solved"]', timeout=180_000)
   # или точечно по виджету:
   page.wait_for_selector('[data-anticaptcha-widget="turnstile"][data-anticaptcha-state="solved"]')
   ```
   Ставьте таймаут больше, чем `ANTICAPTCHA_TASK_TIMEOUT` на сервисе.

## Конфигурация без интерфейса

В headless никто не откроет options-страницу, поэтому конфиг вшивается в копию
расширения — тот же приём, что у Anti-Captcha с `js/config_ac_api_key.js`, но
файл **JSON**: у MV3 service worker нет объекта `window` и он не исполняет
файлы настроек (`eval` в расширении запрещён), поэтому читается
`config/ac-extension.config.json` (SPEC §12).

```bash
cp -r dist/chrome /tmp/ac-ext
python - <<'PY'
import json, pathlib
p = pathlib.Path('/tmp/ac-ext/config/ac-extension.config.json')
p.write_text(json.dumps({
    "api_base_url": "https://anticaptcha.example.com",
    "api_key": "ac_xxxx",
    "auto_submit": True,
    "render_mode": "widget",
    "max_wait_s": 180,
}, indent=2) + "\n")
PY
```

Сборка кладёт этот файл в `dist/chrome/`, `dist/firefox/` и в `dist/firefox.xpi`:
если `config/ac-extension.config.json` в репозитории есть, копируется он, иначе
генерируется вариант с пустыми `api_base_url`/`api_key` — артефакт из git не
может содержать секрет. Оба варианта (`config/ac-extension.config.js`,
`config/ac-extension.config.json`) лежат в `.gitignore`.

Приоритет значений: `chrome.storage.local` (пользователь) → baked config →
дефолты схемы. В свежном профиле хранилище пусто, поэтому побеждает baked config.

Альтернатива без правки файлов — открыть страницу настроек расширения и заполнить
хранилище из прогона (нужен `extensionId`):

```js
await page.goto(`chrome-extension://${extensionId}/options.html`);
await page.evaluate(() => chrome.storage.local.set({
  api_base_url: 'https://anticaptcha.example.com', api_key: 'ac_xxxx'
}));
```

Ключ в git не попадает: `config/local.config.*` в `.gitignore`.

## Puppeteer (Node)

Современный способ — встроенный API (Puppeteer ≥ 23):

```js
import puppeteer from 'puppeteer';
import path from 'node:path';

const browser = await puppeteer.launch({
  headless: true,
  pipe: true,
  enableExtensions: [path.resolve('/tmp/ac-ext')],
});

const page = await browser.newPage();
await page.goto('https://example.com/form', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('html[data-anticaptcha="1"]');
await page.waitForSelector('html[data-anticaptcha-status="solved"]', { timeout: 180_000 });
// форма уже отправлена расширением; если нужен свой клик:
// await page.click('#submit');
await browser.close();
```

`puppeteer-extra` + stealth — классические флаги:

```js
const browser = await puppeteer.launch({
  headless: false,                                   // или 'new'
  ignoreDefaultArgs: ['--disable-extensions', '--enable-automation'],
  args: [
    `--disable-extensions-except=${ext}`,
    `--load-extension=${ext}`,
    '--user-data-dir=/tmp/ac-profile',
  ],
});
const targets = await browser.waitForTarget(
  (t) => t.type() === 'service_worker' && t.url().endsWith('background.js'),
);
```

## Playwright (Chromium)

Только Chromium и только persistent context. `channel: 'chromium'` — чтобы
работало в headless.

```js
const { chromium } = require('playwright');
const pathToExtension = require('path').join(__dirname, 'dist/chrome');
const context = await chromium.launchPersistentContext('/tmp/ac-pw', {
  channel: 'chromium',
  headless: true,
  args: [
    `--disable-extensions-except=${pathToExtension}`,
    `--load-extension=${pathToExtension}`,
  ],
});

let [serviceWorker] = context.serviceWorkers();
if (!serviceWorker) serviceWorker = await context.waitForEvent('serviceworker');
const extensionId = serviceWorker.url().split('/')[2];   // для страницы options

const page = await context.newPage();
await page.goto('https://example.com/form');
await page.waitForSelector('html[data-anticaptcha-status="solved"]', { timeout: 180_000 });
await context.close();
```

Python:

```python
from pathlib import Path
from playwright.sync_api import sync_playwright

EXT = str(Path("dist/chrome").resolve())

with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        user_data_dir="/tmp/ac-pw",
        channel="chromium",
        headless=True,
        args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}"],
    )
    page = ctx.new_page()
    page.goto("https://example.com/form")
    page.wait_for_selector('html[data-anticaptcha="1"]', timeout=15_000)
    page.wait_for_selector('html[data-anticaptcha-status="solved"]', timeout=180_000)
    ctx.close()
```

Ограничения Playwright, о которых надо знать заранее:

- **Расширения в Firefox через Playwright не загружаются** — first-class API нет,
  issue #2644 закрыта без реализации, а чужие флаги ломают соединение Juggler.
  Для Firefox-семейства — Selenium/Camoucat (ниже).
- MV3 worker, заснувший ровно во время `evaluate()`, даёт ошибку
  `Service worker restarted`; повторите вызов (после перезапуска тот же объект
  `Worker` снова рабочий).
- WebKit — расширений нет.

## Camoufox / Camoucat / Camouwolf

Документация проекта переименована: Camoufox-пакет теперь ставит **Camoucat**
(Firefox-ветка) и **Camouwolf** (Chromium-ветка); `import camoufox` оставлен как
совместимый алиас с предупреждением.

Ключевое правило из их docs: в `addons` передаётся **распакованная папка** с
`manifest.json` внутри. `.xpi` и `.zip` как путь не принимаются — xpi надо
переименовать в zip и распаковать. Иначе `InvalidAddonPath`.

```python
from camoucat.sync_api import Camoucat
from camoucat import DefaultAddons

with Camoucat(
    headless=True,
    addons=["/abs/path/dist/firefox"],          # распакованный Firefox add-on
    # exclude_addons=[DefaultAddons.UBO],       # штатный блокировщик включён
) as browser:
    page = browser.new_page()
    page.goto("https://example.com/form")
    page.wait_for_selector('html[data-anticaptcha="1"]', timeout=15_000)
    page.wait_for_selector('html[data-anticaptcha-status="solved"]', timeout=180_000)
```

Chromium-ветка требует persistent контекст, иначе launcher предупреждает и не
грузит ничего:

```python
from camouwolf.sync_api import Camouwolf

with Camouwolf(addons=["/abs/path/dist/chrome"], persistent_context=True) as browser:
    ...
```

Заметки по Firefox-сборке:

- У add-on обязан быть id (`browser_specific_settings.gecko.id`) — без него
  неподписанная установка не работает и загрузчикам не на что ссылаться.
- Неподписанный `.xpi` принимает Firefox **Developer Edition / Nightly / ESR**
  с выключенным `xpinstall.signatures.required` (`about:config`); в release и
  beta addition должны быть подписаны Mozilla. Для постоянного использования —
  `web-ext sign` (unlisted-канал AMO). В docs Camoufox/Camoucat способ обхода
  подписи не описан, так что для CI предпочтительнее подписанный xpi либо
  распакованная папка + temporary install.
- Штатный uBlock Origin / uBlock Origin Lite может блокировать эндпоинты
  `challenges.cloudflare.com` и `hcaptcha.com`. Если капча в прогоне «не
  появляется вообще» — проверьте с `exclude_addons=[DefaultAddons.UBO]`, прежде
  чем винить расширение.

## Selenium

Chrome (распакованная папка):

```python
from selenium import webdriver
from selenium.webdriver.chrome.options import Options

opts = Options()
opts.add_argument(f"--disable-extensions-except={EXT}")
opts.add_argument(f"--load-extension={EXT}")
opts.add_argument("--user-data-dir=/tmp/ac-sel")
driver = webdriver.Chrome(options=opts)
driver.get("https://example.com/form")
WebDriverWait(driver, 180).until(
    EC.presence_of_element_located(("css selector", 'html[data-anticaptcha-status="solved"]'))
)
```

Firefox — `install_addon` с абсолютным путём; `temporary=True` работает и в
release-Firefox (временный аддон не требует подписи), `temporary=False` — только
подписанный xpi или Dev/Nightly/ESR:

```python
driver.install_addon(str(Path("dist/firefox.xpi").resolve()), temporary=True)
```

Антипаттерн из старой документации Anti-Captcha — `options.add_extension('./plugin.zip')`
для Chrome: Chrome перестал ставить `.crx`/zip из произвольных источников в
автоматизации, надёжнее unpacked-папка + флаги.

## nodriver / undetected-chromedriver / DrissionPage / Crawlee

Это те же Chromium под капотом, поэтому работает та же пара флагов; различается
только имя параметра, и его надо сверить с вашей версией пакета (здесь это не
проверено на конкретной версии, в отличие от Puppeteer/Playwright/Camoucat выше):

```python
# nodriver
browser = await uc.start(
    browser_args=[f"--load-extension={EXT}", f"--disable-extensions-except={EXT}"],
    user_data_dir="/tmp/ac-uc",
)

# undetected-chromedriver
opts = uc.ChromeOptions()
opts.add_argument(f"--load-extension={EXT}")
opts.add_argument(f"--disable-extensions-except={EXT}")
driver = uc.Chrome(options=opts)
```

Для Crawlee/PlaywrightCrawler передавайте аргументы запуска в `launchContext`
(`use: playwright.chromium, launcher_kwargs: {args: [...]}`) + persistent
контекст; для DrissionPage — `ChromiumOptions().set_user_data_path(...)` и
`add_arg("--load-extension=...")`.

## Чек-лист «почему в прогоне не решилось»

| Симптом | Причина | Что делать |
|---|---|---|
| Нет `html[data-anticaptcha="1"]` | расширение не загрузилось: старый headless, нет `--user-data-dir`, брендовый Chrome ≥139 | новый headless / xvfb; Chromium из комплекта инструмента |
| Маркер есть, состояние зависло на `submitted` | очередь: один воркер решает последовательно, капч на странице несколько | увеличить таймаут, включить одну капчу на прогон |
| `401` в popup-логе / `failed` сразу | ключ не вшит в baked config, либо вбит admin-токен вместо `ac_...` | проверить конфиг; `/health` и `GET /api/v1/stats` как тест связи |
| `429` | 20 активных задач на ключ | последовательный прогон, ретрай через 10 с |
| `failed: page_url ... ` | SSRF-guard отверг `http://localhost`/приватный адрес | поднять фикстуру на публичном имени или ослабить guard на dev-инстансе |
| `failed` у hCaptcha/reCAPTCHA-челленджа | на сервисе не включён vision LLM | проверить `ANTICAPTCHA_VISION_BACKENDS` и ключ бэкенда |
| Форма отправлена, страница вернулась с капчей | `recaptcha_v3`/SmartCaptcha: токен привязан к IP/score решавшего | выключить тип, либо использовать `proxy` в API |
| `Service worker restarted` в Playwright | worker уснул во время `evaluate()` | повторить вызов |
