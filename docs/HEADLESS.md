# Установка расширения в автоматизируемые браузеры

Зачем: тот же код, что решает капчу у пользователя, подставляется в headless-прогон,
чтобы в скрипте не писать свою логику обхода. Расширение в прогоне настраивается
без UI (см. § «Конфигурация без интерфейса»).

Для Firefox нужна версия 142 или новее. Собрать артефакты один раз. Каталог `dist/` в git не попадает: после клонирования его
нет, пока не выполнен `npm run build`.

```bash
npm ci
npm run build
# dist/chrome/   → unpacked Chrome MV3 (Puppeteer, Playwright, Selenium, Camouwolf, nodriver)
# dist/firefox/  → unpacked Firefox add-on (Camoucat, web-ext, Selenium temporary install)
# dist/firefox.xpi → тот же add-on пакетом (Selenium: временно без подписи, постоянно — с подписью)
```

## Что проверено прогоном

Рабочие скрипты лежат в [`examples/`](../examples/README.md), там же команды для Docker.
Прогоны 2026-12-27, расширение 0.1.0, фикстура `turnstile.html`, headless, Linux x86_64,
Python 3.14.11, Node 26.15.1. Это автономная проверка: контейнер был без сети
(`examples/run.sh --offline`, внутри `--network none`), поэтому скрипт Turnstile с CDN не загружался и
виджет расширение находило по разметке страницы. Онлайн, с настоящим CDN, проверен только пример
Playwright с Chromium: `load-check` и `solve` на заглушке.

| Фреймворк | Пример | Команда в контейнере | `load-check` | `solve` |
|---|---|---|---|---|
| Playwright 1.66.1, Chromium 161 | `examples/playwright/chromium.mjs` | `node examples/playwright/chromium.mjs` | проверено | только на заглушке |
| Playwright 1.66.1, Firefox 162 | `examples/playwright/firefox-unsupported.mjs` | `node examples/playwright/firefox-unsupported.mjs` | проверено, что **не загружается** | невозможно |
| Puppeteer 26.3.0, Chromium 161 | `examples/puppeteer/chromium.mjs` | `node examples/puppeteer/chromium.mjs` | проверено | только на заглушке |
| Selenium 4.55.0, Chromium 161 | `examples/selenium/chrome.py` | `python examples/selenium/chrome.py` | проверено | только на заглушке |
| Selenium 4.55.0, Firefox 162.0.2 | `examples/selenium/firefox.py` | `python examples/selenium/firefox.py` | проверено | только на заглушке |
| nodriver 0.50.99, Chromium 161 | `examples/nodriver/chromium.py` | `python examples/nodriver/chromium.py` | проверено | только на заглушке |
| Camoucat 0.5.12 (бывший Camoufox), сборка 159.0-beta.48 | `examples/camoufox/camoucat_firefox.py` | `python examples/camoufox/camoucat_firefox.py` | проверено | только на заглушке |
| Camouwolf, undetected-chromedriver, DrissionPage, Crawlee, web-ext run | нет | нет | не проверено | не проверено |

- **`load-check`**: расширение загрузилось, виджет найден, фон прочитал вшитый конфиг. В конфиге
  стоят локальный счётчик запросов и ключ-пустышка; на счётчик пришёл ровно один запрос,
  `POST /api/v1/task` с этим ключом, и он ответил 401. Наблюдали `data-anticaptcha="1"`,
  `data-anticaptcha-widget="turnstile"`, `data-anticaptcha-state="failed"` и
  `data-anticaptcha-error="Проверьте ключ API в настройках."`.
- **«Только на заглушке»**: вместо сервиса отвечал `examples/lib/stub-service.mjs` с токеном,
  новым для каждого прогона. Проверен путь «задача → опрос → в поле ровно этот токен →
  `data-anticaptcha-status="solved"` → событие `anticaptcha:solved`». С настоящим сервисом примеры
  не запускались.
- **Firefox и `page_url`**: примеры для Firefox и Camoucat отправляют адрес фикстуры с
  портом (`http://example.com:<порт>/turnstile.html`), Chromium — без порта. Принимает ли
  сервис адрес с портом, не проверено.
- Headed-режим, macOS, Windows и ARM не проверялись.
- **Сниппеты ниже** ждут `injected` без `data-anticaptcha-error`. Условие про ошибку добавлено
  2026-12-28, после прогонов из таблицы, и браузером не проверено.
- **E2E-стенд** (`npm run e2e`) принимает только `--list`, `-x`, `-g`, `-G`, `--max-failures`,
  `--reporter` (`list`, `line`, `dot`) и имя сценария. Исходники в контейнере доступны только на чтение.
  Живой прогон 2026-12-28 в Chromium: 37 тестов в 15 файлах, прошли все 37, сервис принял 35 задач.
- Сценарии 13–15 описывают для Chromium состав отправленной формы, события поля в MAIN-мире и отправку
  формы страницей из `change`. В Firefox они не запускаются. В том же прогоне 13 и 14 прошли целиком,
  сценарий 15 — все четыре теста, `image_text` с очисткой поля и навигацией за 21,4 с. В прежнем прогоне
  он не завершался: стенд читал DOM документа, уже ушедшего с формой, — теперь исход берётся из события
  и атрибутов, снятых в момент события (SPEC §14).

## Что верно для всех Chromium-обёрток

1. **Расширения не работают в старом headless.** Нужен новый headless: `--headless=new` в Selenium,
   `headless: true` в Puppeteer. В Playwright одного `headless: true` мало: без
   `channel: 'chromium'` он берёт headless shell, где расширений нет. Проверена именно пара
   `channel: 'chromium'` + `headless: true`. Другой путь — headed-режим под `xvfb-run`:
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
   «расширение не встало». Надёжный признак для прогона — наш DOM-маркер
   `html[data-anticaptcha="1"]`.
   В Puppeteer дополнительно есть `await browser.extensions()` (Map id → метаданные).
5. **Ожидание решения** — по контракту из SPEC §10, а не по «прошло N секунд».

   | Что ждать | Что это доказывает |
   |---|---|
   | `[data-anticaptcha-widget][data-anticaptcha-state="injected"]:not([data-anticaptcha-error])` | Расширение подтвердило инъекцию: мост ответил успехом или токен виден в поле. Что токен всё ещё в поле, это не доказывает: его мог забрать колбэк. `injected` с `data-anticaptcha-error` — другое: токен в поле, но мост сообщил об ошибке, форма сама не уйдёт, `anticaptcha:solved` не придёт. При `auto_submit: false` расширение оставляет отправку скрипту или сайту |
   | `form[data-anticaptcha-submitted="1"]` | Расширение попыталось отправить форму. Валидация или страница могли остановить отправку |
   | `anticaptcha:solved` и `event.detail.submitted` | Рассчитывайте на `false` и проверяйте результат на сайте. `true` означал бы подтверждённую навигацию, но после неё в фрейме уже другой документ, и прежний этого не узнаёт (SPEC §7.5). Если форма ушла, а навигации нет, событие приходит через 15 с или на `pagehide` |
   | `html[data-anticaptcha-status="solved"]` | Сводное состояние документа, возможно уже при `injected`, в том числе с причиной в `data-anticaptcha-error` |

   При авто-сабмите страница вскоре уходит вместе с маркерами, и ожидание может их не застать,
   поэтому примеры и сниппеты ниже ставят `auto_submit: false`. Ждите присутствия элемента, а не
   видимости (`state: 'attached'`): контейнер невидимого виджета имеет нулевую высоту. Таймаут
   берите больше, чем `ANTICAPTCHA_TASK_TIMEOUT` на сервисе.
6. **События слушайте до навигации.** `anticaptcha:status|solved|failed` начинаются сразу
   после загрузки документа, и слушатель, поставленный после `goto`, их пропустит. Нужен
   init/preload-скрипт (`examples/lib/record-events.js`).
7. **Страницы по `http://`.** Chromium 161 сам переводит `http://` на `https://`. Если TLS у
   сервера нет, Puppeteer падает с `net::ERR_BLOCKED_BY_CLIENT`, а Selenium молча
   остаётся на заглушке без маркера, и это похоже на незагрузившееся расширение. Помогает
   `--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable` (одного `HttpsUpgrades`
   мало). Playwright отключает обе функции сам. Сайтам на `https://` флаг не нужен.
8. **AJAX-форма не уйдёт со страницы.** Если обработчик формы вызывает `preventDefault()`
   и отправляет данные `fetch`/XHR, ухода нет, и расширение остаётся на `injected` с
   `submitted: false` (SPEC §7.5: `solved` требует наблюдаемой навигации фрейма). Скрипту,
   который проверяет AJAX, нужно дождаться `injected` и проверить `detail.submitted`
   у события соответствующего виджета. При `false` проверьте ответ AJAX или изменение
   страницы. Повторная отправка может дублировать запрос.
9. **`image_text` в Firefox.** Firefox MV3 запрашивает `http://`-картинки по `https://`,
   поэтому на сайте без HTTPS фоновое скачивание не выходит и остаётся снимок вкладки:
   вкладка должна быть активной, картинка — стоять в верхнем фрейме, не выходить за край окна, не быть
   перекрытой по центру и видна не меньше чем на 95 % (SPEC §9).
   Иначе виджет получит `failed` с причиной про снимок или про неудачную загрузку.

## Конфигурация без интерфейса

В headless никто не откроет options-страницу, поэтому конфиг вшивается в копию
расширения — тот же приём, что у Anti-Captcha с `js/config_ac_api_key.js`, но
файл **JSON**: у MV3 service worker нет объекта `window` и он не исполняет
файлы настроек (`eval` в расширении запрещён), поэтому читается
`config/ac-extension.config.json` (SPEC §12).

Копия с ключом — это секрет на диске. Обёртка ниже создаёт её в приватном каталоге со случайным
именем, файл конфига сразу получает права 0600, а после команды каталог удаляется, в том числе
при ошибке, Ctrl+C, SIGTERM и SIGHUP. Временные профили драйверов попадают туда же. Адрес и ключ берутся из
окружения, до самой команды они не доходят.

От SIGKILL самой обёртки (нехватка памяти, `kill -9`) это не спасает: каталог с ключом и браузер
останутся. Поэтому запускайте её в одноразовом контейнере, где `/tmp` в памяти, с лимитом времени
внутри: `docker run --rm --init --tmpfs /tmp:rw,mode=1777 … timeout -k 10 480 python3 with_extension.py …`.
Файлы и процессы исчезнут вместе с контейнером. Полный набор параметров — в `examples/run.sh`.

Сохраните текст как `with_extension.py` в корне репозитория:

```python
"""python3 with_extension.py chrome|firefox команда [аргументы]"""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time

BAKED = "ac-extension.config.json"
GRACE_S = 5


def stop_group(leader):
    """Команда и всё, что она запустила: сначала просьба, через GRACE_S секунд SIGKILL."""
    for signum in (signal.SIGTERM, signal.SIGKILL):
        deadline = time.monotonic() + GRACE_S
        while time.monotonic() < deadline:
            leader.poll()
            try:
                os.killpg(leader.pid, signum)
            except ProcessLookupError:
                return
            signum = 0  # дальше только проверяем, жива ли группа
            time.sleep(0.1)


target, *command = sys.argv[1:]
config = {
    "api_base_url": os.environ.pop("ANTICAPTCHA_URL"),
    "api_key": os.environ.pop("ANTICAPTCHA_KEY"),
    "auto_submit": False,  # форму отправляет ваш скрипт
    "render_mode": "widget",
    "max_wait_s": 180,
}
# SIGTERM и закрытие терминала должны пройти через finally.
def stop(signum, frame):
    raise SystemExit(128 + signum)


for sig in (signal.SIGTERM, signal.SIGHUP):
    signal.signal(sig, stop)
work = tempfile.mkdtemp(prefix="ac-")  # права 0700
extension = os.path.join(work, "extension")
path = os.path.join(extension, "config", BAKED)
process = None
try:
    # Конфиг из dist не копируем: новый файл унаследовал бы его права.
    shutil.copytree(f"dist/{target}", extension, ignore=shutil.ignore_patterns(BAKED))
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as file:
        json.dump(config, file)
    temporary = os.path.join(work, "tmp")  # сюда драйверы кладут свои временные профили
    os.mkdir(temporary)
    env = os.environ | {"AC_EXTENSION": extension, "AC_PROFILE": os.path.join(work, "profile")}
    process = subprocess.Popen(command, env=env | {"TMPDIR": temporary}, start_new_session=True)
    code = process.wait()
finally:
    # Повторный сигнал не должен прервать удаление ключа и профиля.
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sig, signal.SIG_IGN)
    try:
        # Ключ — первым: браузер может ещё писать в профиль и мешать удалению каталога.
        if os.path.exists(path):
            os.unlink(path)
        if process:
            stop_group(process)
    finally:
        shutil.rmtree(work, ignore_errors=True)
        if os.path.exists(work):
            code = 1
            print(f"ВНИМАНИЕ: не удалён {work}, в нём может быть ключ", file=sys.stderr)
sys.exit(code)
```

**Проверка уборки.** В контейнере с чистой сборкой выполните команду ниже.
Дочерний процесс передаёт обёртке SIGHUP после создания конфига и печатает путь
к временному каталогу. Ожидается код 129 и отсутствие каталога.

```bash
(
  export ANTICAPTCHA_URL=https://anticaptcha.example.com
  export ANTICAPTCHA_KEY=ac_00000000000000000000000000000000
  status=0
  work=$(python3 with_extension.py chrome python3 -c '
import os, signal
print(os.path.dirname(os.environ["AC_EXTENSION"]), flush=True)
os.kill(os.getppid(), signal.SIGHUP)
') || status=$?
  test "$status" -eq 129 && test -n "$work" && test ! -e "$work"
)
```

Сниппеты из следующих разделов — законченные скрипты. Каждый читает три переменные: `AC_EXTENSION`
(папка расширения) и `AC_PROFILE` (каталог профиля) ставит обёртка, `PAGE_URL` — адрес страницы с
капчей — задаёте вы. Например, для сниппета Playwright, сохранённого как `run.mjs`:

```bash
export ANTICAPTCHA_URL=https://anticaptcha.example.com
read -rsp 'Ключ API: ' ANTICAPTCHA_KEY && export ANTICAPTCHA_KEY
PAGE_URL="${PAGE_URL:?Задайте адрес страницы}" python3 with_extension.py chrome node run.mjs
```

Обёртка упрощена: если браузер завис, она ждёт вместе с ним, пока её не остановят. Лимиты времени,
белый список вывода и проверка версий есть в `examples/lib/`.

Сборка кладёт файл конфига в `dist/chrome/`, `dist/firefox/` и в `dist/firefox.xpi`:
если `config/ac-extension.config.json` в репозитории есть, он разбирается и записывается заново
(битый JSON останавливает сборку), иначе генерируется вариант с пустыми `api_base_url`/`api_key` — артефакт из git не
может содержать секрет. Оба варианта (`config/ac-extension.config.js`,
`config/ac-extension.config.json`) лежат в `.gitignore`.

Приоритет значений: `chrome.storage.local` (пользователь) → baked config →
дефолты схемы. В свежем профиле хранилище пусто, поэтому побеждает baked config.
Негодное поле baked config заменяется дефолтом, а непустой `host_allowlist`, который не удалось
прочитать, выключает расширение (SPEC §12).

Альтернатива без правки файлов — открыть из прогона `chrome-extension://<id>/options.html` и
записать настройки через `chrome.storage.local.set`. Поля обязаны лежать внутри объекта `config`:
значения в корне хранилища расширение не читает. Ключ при этом остаётся в каталоге профиля,
поэтому профиль нужен такой же приватный и временный.

Ключ в git не попадает, если лежит в одном из файлов, перечисленных в `.gitignore`:
`config/ac-extension.config.json` (его читает сборка), `config/ac-extension.config.js`,
`config/local.config.js`, `config/local.config.json`. Другие имена не защищены.

## Puppeteer (Node)

`enableExtensions: true` снимает флаг `--disable-extensions`, который Puppeteer добавляет сам.
Вместо пары флагов можно передать `enableExtensions: [путь]`: на Puppeteer 26.3.0 расширение
загрузилось обоими способами. Нужен пакет `puppeteer-core` и путь к Chromium в
`PUPPETEER_EXECUTABLE_PATH`, как в `examples/Dockerfile`. С пакетом `puppeteer`, который скачивает
браузер сам, `executablePath` не нужен.

```js
import puppeteer from 'puppeteer-core';

const { AC_EXTENSION, AC_PROFILE, PAGE_URL, PUPPETEER_EXECUTABLE_PATH } = process.env;
const browser = await puppeteer.launch({
  executablePath: PUPPETEER_EXECUTABLE_PATH, // Chromium, не брендовый Chrome
  headless: true,
  userDataDir: AC_PROFILE,
  enableExtensions: true,
  args: [
    '--no-sandbox', // только для контейнера без user namespaces
    `--disable-extensions-except=${AC_EXTENSION}`,
    `--load-extension=${AC_EXTENSION}`,
  ],
});
try {
  const page = await browser.newPage();
  await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('html[data-anticaptcha="1"]', { timeout: 15_000 });
  await page.waitForSelector(
    '[data-anticaptcha-widget][data-anticaptcha-state="injected"]:not([data-anticaptcha-error])', { timeout: 200_000 });
  console.log('Токен вставлен, форму отправляет ваш код');
} finally {
  await browser.close();
}
```

`puppeteer-extra` со stealth прогоном не проверялся. Он принимает те же `args`; если версия не
знает `enableExtensions`, добавьте `ignoreDefaultArgs: ['--disable-extensions']`.

## Playwright (Chromium)

Только Chromium и только persistent context. `channel: 'chromium'` обязателен: с ним проверены все
прогоны, а headless shell, который Playwright берёт без него, расширения не загружает.

```js
import { chromium } from 'playwright';

const { AC_EXTENSION, AC_PROFILE, PAGE_URL } = process.env;
const context = await chromium.launchPersistentContext(AC_PROFILE, {
  channel: 'chromium', // полный Chromium: в headless shell расширений нет
  headless: true,
  chromiumSandbox: false, // только для контейнера без user namespaces
  args: [
    `--disable-extensions-except=${AC_EXTENSION}`,
    `--load-extension=${AC_EXTENSION}`,
  ],
});
try {
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('html[data-anticaptcha="1"]', { state: 'attached', timeout: 15_000 });
  await page.waitForSelector('[data-anticaptcha-widget][data-anticaptcha-state="injected"]:not([data-anticaptcha-error])',
    { state: 'attached', timeout: 200_000 });
  console.log('Токен вставлен, форму отправляет ваш код');
} finally {
  await context.close();
}
```

В Python те же параметры принимает `launch_persistent_context` (`user_data_dir`, `channel`,
`headless`, `chromium_sandbox`, `args`). Прогоном Python-версия не проверялась. Id расширения,
если нужна страница настроек, — это хост в адресе service worker (`context.serviceWorkers()`).

Ограничения Playwright, о которых надо знать заранее:

- **Расширения в Firefox через Playwright не загружаются** — first-class API нет,
  issue #2644 закрыта без реализации. На Playwright 1.66.1 не сработали три обхода: xpi в
  `<профиль>/extensions/` с `xpinstall.signatures.required=false`, файл-указатель на
  распакованную папку там же и `--load-extension` в `args`. Ошибки при этом нет, браузер
  открывает страницу без расширения. Все три пробует `examples/playwright/firefox-unsupported.mjs`:
  он берёт копию сборки без ключа и убеждается, что она ставит маркер в Chromium и работает в обычном
  Firefox после временной установки. Если обычный Firefox её не загрузил, вердикт другой:
  `firefox-build-broken`, виновата сборка.
  Рабочая замена — Selenium с обычным Firefox (`examples/selenium/firefox.py`) или Camoucat.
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
import os

from camoucat.sync_api import Camoucat

with Camoucat(
    headless=True,
    addons=[os.environ["AC_EXTENSION"]],  # распакованный Firefox add-on
    telemetry=False,  # по умолчанию лаунчер шлёт свою статистику антибот-провайдеров
) as browser:
    page = browser.new_page()
    page.goto(os.environ["PAGE_URL"], wait_until="domcontentloaded")
    page.wait_for_selector('html[data-anticaptcha="1"]', state="attached", timeout=15_000)
    page.wait_for_selector(
        '[data-anticaptcha-widget][data-anticaptcha-state="injected"]:not([data-anticaptcha-error])',
        state="attached",
        timeout=200_000,
    )
    print("Токен вставлен, форму отправляет ваш код")
```

Обёртку для этого сниппета запускайте с целью `firefox`.

Chromium-ветка (`camouwolf.sync_api.Camouwolf`) прогоном не проверялась. По её документации в
`addons` передаётся распакованная `dist/chrome`, и обязателен `persistent_context=True`: без него
launcher предупреждает и не грузит ничего.

Заметки по Camoucat 0.5.12:

- Пакет `camoufox` на PyPI теперь только ставит `camoucat`. Нужен Python ≥ 3.11.
- Браузер скачивает `python -m camoucat fetch`: архив 1,3 ГБ.
- Лаунчер по умолчанию шлёт разработчикам Camoucat статистику по антибот-провайдерам.
  Отключается `telemetry=False` или `DO_NOT_TRACK=1`; в сниппете и в примере выключено.
- Штатный uBlock Origin детекции виджета на фикстуре не помешал.

Заметки по Firefox-сборке:

- **`event.detail` читается и со страницы**, проверено в Firefox 162 и в Camoucat. В сборках, где
  событие создавал content-скрипт, обращение к полям давало `Permission denied to access property
  "type"`: увидели такое — сборка старая, пересоберите `dist/`.
- `--host-resolver-rules` в Firefox нет. Чтобы открыть локальную фикстуру под публичным
  именем, задайте pref `network.dns.localDomains=example.com`; порт остаётся в URL.

- У add-on обязан быть id (`browser_specific_settings.gecko.id`) — без него
  неподписанная установка не работает и загрузчикам не на что ссылаться.
- Неподписанный `.xpi` принимает Firefox **Developer Edition / Nightly / ESR**
  с выключенным `xpinstall.signatures.required` (`about:config`); в release и
  beta постоянно установленные дополнения должны быть подписаны Mozilla, временным подпись не
  нужна. Для постоянного использования —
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
import os

from selenium import webdriver
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

options = webdriver.ChromeOptions()
# Без явных путей Selenium Manager скачает свой браузер и драйвер.
options.binary_location = os.environ["CHROMIUM_PATH"]
options.add_argument("--headless=new")
options.add_argument("--no-sandbox")  # только для контейнера без user namespaces
options.add_argument(f"--user-data-dir={os.environ['AC_PROFILE']}")
options.add_argument(f"--disable-extensions-except={os.environ['AC_EXTENSION']}")
options.add_argument(f"--load-extension={os.environ['AC_EXTENSION']}")
driver = webdriver.Chrome(options=options, service=Service(os.environ["CHROMEDRIVER_PATH"]))
try:
    driver.get(os.environ["PAGE_URL"])
    WebDriverWait(driver, 15).until(
        EC.presence_of_element_located((By.CSS_SELECTOR, 'html[data-anticaptcha="1"]'))
    )
    injected = '[data-anticaptcha-widget][data-anticaptcha-state="injected"]:not([data-anticaptcha-error])'
    WebDriverWait(driver, 200).until(EC.presence_of_element_located((By.CSS_SELECTOR, injected)))
    print("Токен вставлен, форму отправляет ваш код")
finally:
    driver.quit()
```

Версия chromedriver обязана соответствовать версии Chromium.

Firefox — `install_web_extension` с абсолютным путём к распакованной папке или xpi. Пример ставит
папку; для `dist/firefox.xpi` отдельно проверено, что после временной установки маркер появляется.
`permanent=False` работает и в release-Firefox (временное дополнение не требует подписи),
`permanent=True` — только подписанный xpi или Dev/Nightly/ESR. Обёртку запускайте с целью `firefox`:

```python
import os

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.service import Service
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

options = webdriver.FirefoxOptions()
options.binary_location = os.environ["FIREFOX_PATH"]
options.add_argument("-headless")
driver = webdriver.Firefox(options=options, service=Service(os.environ["GECKODRIVER_PATH"]))
try:
    driver.install_web_extension(os.environ["AC_EXTENSION"], permanent=False)
    driver.get(os.environ["PAGE_URL"])
    WebDriverWait(driver, 15).until(
        EC.presence_of_element_located((By.CSS_SELECTOR, 'html[data-anticaptcha="1"]'))
    )
    injected = '[data-anticaptcha-widget][data-anticaptcha-state="injected"]:not([data-anticaptcha-error])'
    WebDriverWait(driver, 200).until(EC.presence_of_element_located((By.CSS_SELECTOR, injected)))
    print("Токен вставлен, форму отправляет ваш код")
finally:
    driver.quit()
```

Прежний `install_addon(..., temporary=True)` объявлен устаревшим в Selenium 4.52. Без
`permanent` значение по умолчанию зависит от протокола (BiDi ставит временно, классический
WebDriver — постоянно), поэтому указывайте его явно.

Антипаттерн из старой документации Anti-Captcha — `options.add_extension('./plugin.zip')`
для Chrome: Chrome перестал ставить `.crx`/zip из произвольных источников в
автоматизации, надёжнее unpacked-папка + флаги.

## nodriver / undetected-chromedriver / DrissionPage / Crawlee

Это те же Chromium под капотом, поэтому работает та же пара флагов. Прогоном проверен только
nodriver 0.50.99:

```python
import asyncio
import os

import nodriver as uc

STATE = """JSON.stringify({
  installed: document.documentElement.getAttribute('data-anticaptcha') === '1',
  injected: !!document.querySelector('[data-anticaptcha-widget][data-anticaptcha-state="injected"]:not([data-anticaptcha-error])'),
})"""


async def wait_for(tab, name, timeout):
    # С return_by_value=True версия 0.50.99 вернула RemoteObject вместо строки.
    async with asyncio.timeout(timeout):
        while f'"{name}":true' not in str(await tab.evaluate(STATE)):
            await asyncio.sleep(0.25)


async def main():
    extension = os.environ["AC_EXTENSION"]
    browser = await uc.start(
        browser_executable_path=os.environ["CHROMIUM_PATH"],
        browser_args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
        user_data_dir=os.environ["AC_PROFILE"],
        headless=True,
        sandbox=False,  # только для контейнера без user namespaces
    )
    try:
        tab = await browser.get(os.environ["PAGE_URL"])
        await wait_for(tab, "installed", 15)
        await wait_for(tab, "injected", 200)
        print("Токен вставлен, форму отправляет ваш код")
    finally:
        browser.stop()


uc.loop().run_until_complete(main())
```

Остальные прогоном не проверены, сверьте имена параметров со своей версией пакета:

- undetected-chromedriver — оба флага через `ChromeOptions().add_argument(...)`;
- DrissionPage — `ChromiumOptions().set_user_data_path(...)` и `add_arg("--load-extension=...")`;
- Crawlee (PlaywrightCrawler) — `args` в `launchContext` и persistent контекст.

## Чек-лист «почему в прогоне не решилось»

| Симптом | Причина | Что делать |
|---|---|---|
| Нет `html[data-anticaptcha="1"]` | расширение не загрузилось: старый headless, нет `--user-data-dir`, брендовый Chrome ≥139 | новый headless / xvfb; Chromium из комплекта инструмента |
| Нет маркера, страница открыта по `http://` | Chromium перевёл её на `https://` и показал заглушку | `--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable` |
| Маркер есть, состояние зависло на `queued` | очередь: один воркер решает последовательно, капч на странице несколько. Реже — страница не получила обновление от фона: повторно он его не шлёт (SPEC §10) | увеличить `max_wait_s`, включить одну капчу на прогон; держать свой таймаут и сверить состояние в popup |
| `failed` «Укажите адрес сервиса и ключ API.» | ключ или адрес не вшит в baked config либо записан с ошибкой | проверить конфиг |
| `failed` «Проверьте ключ API в настройках.» | сервис ответил `401`: ключ неверный либо вбит admin-токен вместо `ac_...` | проверить ключ запросом `GET /api/v1/stats`; `/health` ключ не проверяет |
| `failed` «Исчерпана квота активных задач.» | сервис дважды ответил `429` (повтор через 10 с): 20 активных задач на ключ | последовательный прогон |
| `failed` «Лимит активных задач — 20.» | столько задач уже ждёт в самом расширении | последовательный прогон |
| `failed` «Сервис не смог решить задачу.» или «Ошибка запроса к сервису.» на локальном адресе | SSRF-guard отверг `http://localhost`/приватный адрес | поднять фикстуру на публичном имени или ослабить guard на dev-инстансе |
| `failed` «Сервис не смог решить задачу.» у hCaptcha/reCAPTCHA-челленджа | на сервисе не включён vision LLM | проверить `ANTICAPTCHA_VISION_BACKENDS` и ключ бэкенда |
| `failed` «Страница вернулась с той же капчей — повторно не решаем.» или «Капча осталась неразрешённой после отправки формы.» | сайт не принял ответ; у SmartCaptcha токен привязан к IP решавшего | проверить ответ сайта; повтор — кнопкой «Решить сейчас» в popup |
| `failed` «Отправка прервана, результат неизвестен.» | создание задачи оборвалось: таймаут, `5xx`, обрыв ответа или перезапуск воркера. Задача могла быть заведена, поэтому сами не повторяем | проверить сервис; повтор — кнопкой «Решить сейчас» или перезагрузкой страницы, возможна вторая задача |
| `failed` «Хост исключён настройками.» | хост в `host_blocklist` либо не входит в непустой `host_allowlist`; у фрейма сверяется его собственный хост | поправить списки: в `host_allowlist` нужен хост документа с виджетом |
| `failed` «Тип выключен или запрос некорректен.» | тип выключен в `types`; у `recaptcha_v3` — всегда, тип не поддерживается | включить тип; для v3 решать без расширения |
| `Service worker restarted` в Playwright | worker уснул во время `evaluate()` | повторить вызов |
