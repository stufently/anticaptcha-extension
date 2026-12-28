# Примеры подключения

Каждый скрипт загружает расширение в свой фреймворк, открывает фикстуру с Turnstile и ждёт
результата по DOM-контракту (`docs/SPEC.md` §10), а не «прошло N секунд».

| Фреймворк | Пример | Образ | Команда | `load-check` | `solve` |
|---|---|---|---|---|---|
| Playwright, Chromium | `playwright/chromium.mjs` | `anticaptcha-examples` | `node examples/playwright/chromium.mjs` | проверено | только на заглушке |
| Playwright, Firefox | `playwright/firefox-unsupported.mjs` | `anticaptcha-examples` | `node examples/playwright/firefox-unsupported.mjs` | проверено, что **не загружается** | невозможно |
| Puppeteer, Chromium | `puppeteer/chromium.mjs` | `anticaptcha-examples` | `node examples/puppeteer/chromium.mjs` | проверено | только на заглушке |
| Selenium, Chromium | `selenium/chrome.py` | `anticaptcha-examples` | `python examples/selenium/chrome.py` | проверено | только на заглушке |
| Selenium, Firefox | `selenium/firefox.py` | `anticaptcha-examples` | `python examples/selenium/firefox.py` | проверено | только на заглушке |
| nodriver, Chromium | `nodriver/chromium.py` | `anticaptcha-examples` | `python examples/nodriver/chromium.py` | проверено | только на заглушке |
| Camoufox (Camoucat) | `camoufox/camoucat_firefox.py` | `anticaptcha-examples:camoufox` | `python examples/camoufox/camoucat_firefox.py` | проверено | только на заглушке |

Прогоны 2026-12-27 в Docker. «Только на заглушке» — вместо сервиса отвечал
`lib/stub-service.mjs`; с настоящим сервисом примеры не запускались. Версии и найденные ограничения
фреймворков — в [`docs/HEADLESS.md`](../docs/HEADLESS.md).

## Запуск

Каталог `dist/` в git не попадает, его собирает `npm run build`.

```bash
npm ci && npm run build
docker build --target base -t anticaptcha-examples examples/
docker build --target camoufox -t anticaptcha-examples:camoufox examples/   # +1,3 ГБ загрузки
```

**Автономная проверка.** Сеть отключена, скрипт провайдера капчи не загружается, виджет расширение
находит по разметке. Так сделаны прогоны из таблицы:

```bash
bash examples/run.sh --offline anticaptcha-examples node examples/playwright/chromium.mjs
```

**Онлайн.** Страница грузит скрипт Turnstile с CDN Cloudflare, как настоящий сайт. Так проверен
только `playwright/chromium.mjs`:

```bash
bash examples/run.sh anticaptcha-examples node examples/playwright/chromium.mjs
```

Образ и команду для другого фреймворка возьмите из таблицы. Скрипт печатает отчёт JSON и
завершается с кодом 0 при `"verdict": "ok"`, иначе с кодом 1.

`npm run build` сначала удаляет `dist/`. Если сборка может пойти во время прогона, снимите копию и
укажите её: `AC_EXAMPLE_DIST=/путь/к/копии bash examples/run.sh …`. Внутри должны лежать каталоги
`chrome/` и `firefox/`.

## Режимы

**`--mode load-check`** (по умолчанию) не требует ни сервиса, ни ключа. В копию сборки вшиваются
адрес локального счётчика запросов и ключ-пустышка, счётчик на всё отвечает 401. Успех — это всё
сразу:

- на счётчик пришёл ровно один запрос, `POST /api/v1/task` с этим ключом (`"serviceCalls"`).
  Порт у счётчика каждый раз новый, поэтому попасть туда расширение может, только прочитав вшитый
  конфиг;
- виджет перешёл в `failed` с причиной «Проверьте ключ API в настройках.»;
- через 3 секунды страница и счётчик показывают то же самое.

Отказ при пустом ключе этот режим не проверяет, это дело юнит-тестов расширения.

**`--mode solve`** решает капчу через ваш сервис. Адрес и ключ берутся только из окружения:

```bash
export ANTICAPTCHA_URL=https://anticaptcha.example.com
export ANTICAPTCHA_KEY=ac_00000000000000000000000000000000
bash examples/run.sh anticaptcha-examples node examples/playwright/chromium.mjs --mode solve
```

Очередь сервиса последовательная: запускайте примеры по одному. Авто-сабмит в этом режиме
выключен, чтобы страница не ушла и маркеры остались. Успех здесь — виджет в `injected`,
`data-anticaptcha-status="solved"` на `<html>` и событие `anticaptcha:solved` с `submitted: false`:
состояние `solved` у виджета требует завершённой навигации (`docs/SPEC.md` §7.5). Токен настоящего сервиса заранее
неизвестен, поэтому проверяется лишь, что поле не пустое, а в отчёте стоит `"tokenMatches": null`.

Проверить эту ветку без сервиса и ключа можно на заглушке, она сама подставит окружение:

```bash
bash examples/run.sh --offline anticaptcha-examples \
  node examples/lib/stub-service.mjs node examples/playwright/chromium.mjs --mode solve
```

Заглушка выдаёт новый токен на каждый прогон и передаёт его примеру в `AC_EXAMPLE_TOKEN`. Значение
поля обязано совпасть с ним точно (`"tokenMatches": true`). Сам токен не печатается, только длина.

## Что в отчёте

Примеры рассчитаны на одну страницу с одним виджетом Turnstile. На другой фикстуре вердикт —
`"unsupported-fixture"` (код 1): это граница самой проверки, а не поломка расширения. У виджета
`"filled": null` значит, что поле ответа не проверяется: у этого типа, например `image_text`, нет
известного имени поля.

`runtime` показывает, что участвовало в прогоне на самом деле: версии Node или Python, браузера и
пакета, а также каталог, откуда пакет взят. Это важно: `playwright` приходит из `node_modules`
проекта, а `puppeteer-core` из образа, но пакет из проекта его перекроет. `"matches": false` и
предупреждение в stderr значат, что версия не та, на которой пример проверен (`package.json`,
`puppeteer/package.json`, lock-файлы Python), или что `playwright` не подходит к браузерам образа.
Вердикт от этого не меняется.

У `playwright/firefox-unsupported.mjs` режимов нет, а вердикты свои:

| `verdict` | Код | Что значит |
|---|---|---|
| `unsupported-confirmed` | 0 | три обхода не загрузили расширение, а та же сборка работает в Chromium и в обычном Firefox |
| `firefox-build-broken` | 1 | обычный Firefox эту сборку тоже не загрузил: Playwright ни при чём |
| `marker-absent-unexplained` | 1 | маркера нет и в Chromium: причина может быть в самой сборке |
| `failed` | 1 | проверка не дошла до конца либо обход сработал (`"extensionLoaded": true`) |

Результат каждого обхода — в поле `workarounds`, контрольных запусков — в `controls`. Контроль в
обычном Firefox — это `selenium/firefox.py` на той же копии сборки, поэтому нужны Python и Selenium
из образа. У обходов адрес и ключ пустые: даже сработавший обход не создаст платную задачу.

## Где бывает ключ и что его защищает

Ключ попадает во временную копию расширения (каталог 0700, файл 0600). Там же лежат профиль браузера
и временные файлы драйверов. Из окружения адрес, ключ и токен изымаются до запуска первого процесса,
а `"environment"` в отчёте показывает, что в окружении браузера и сервера фикстур их нет.

После прогона процессы получают SIGKILL, а каталог удаляется. Так бывает при успехе, ошибке,
зависании, Ctrl+C, SIGTERM и SIGHUP. Чего уборка **не** гарантирует:

- **SIGKILL самого скрипта** (нехватка памяти, `kill -9`) не оставляет ему времени: каталог с ключом
  и браузер переживут его. Поэтому `run.sh` держит `/tmp` в tmpfs, ставит лимит времени внутри
  контейнера и удаляет контейнер при выходе: вместе с ним исчезают и файлы, и процессы. Если убит
  сам `run.sh`, контейнер доживёт до лимита (8 минут) или до `docker rm -f`. Без `run.sh`
  такой защиты нет. Страницы tmpfs могут попасть в swap.
- **Процессы ищутся в `/proc`**, то есть только в Linux: по дереву потомков и по метке в окружении.
  Процесс, который отвязался от дерева и чьё окружение прочитать нельзя, найти невозможно. Число
  таких — в `"cleanup": {"unverified": …}`.
- Подтверждённый сбой уборки попадает в `cleanup.problems` и делает прогон проваленным.
- Собственное начальное окружение скрипта (`/proc/<pid>/environ`, `docker inspect`) остаётся
  доступным вашему пользователю и root до конца прогона.
- Кеш в `~/.cache` общий и не удаляется: там шрифты и сами браузеры.

**Вывод** собирается из белого списка полей (`lib/report-fields.json`). Текст со страницы
показывается, только если совпал с известным сообщением расширения, а из чужих ошибок берутся лишь
коды вроде `TimeoutError` и `ERR_FAILED`. Полный текст покажет `AC_EXAMPLE_DEBUG=1`: тогда адрес и
ключ заменяются на `***`, но только в известных представлениях. Разорванный переносом строки или
иначе закодированный ключ маска пропустит, так что вывод отладки не публикуйте. Это защита от
случайной утечки, а не от страницы или пакета, которые вытаскивают ключ намеренно.

## Устройство

Почти у каждого модуля есть двойник на втором языке.

- `run.sh` — запуск в одноразовом контейнере.
- `lib/contract.js` — чтение DOM-контракта и вердикт, общий для Node и Python.
- `lib/record-events.js` — слушатель событий `anticaptcha:*`, внедряется до навигации.
- `lib/harness.*` — копия сборки с конфигом и ожидание вердикта.
- `lib/run-env.mjs`, `lib/run_env.py` — изымают адрес, ключ и токен из окружения.
- `lib/process.mjs`, `lib/supervise.py` — сервер фикстур, лимиты времени и уборка. В Python браузер
  работает в отдельном процессе, а лимит держит его родитель.
- `lib/proc-scan.mjs`, `lib/proc_scan.py` — поиск процессов прогона и проверка их окружения.
- `lib/canary.*` — счётчик запросов для `load-check`.
- `lib/redact.*`, `lib/report.*` — весь вывод наружу.
- `lib/runtime-info.mjs`, `lib/runtime_info.py` — фактические версии и пути пакетов.
- `lib/zip.mjs` — упаковка xpi для проверки Firefox в Playwright.
- `lib/stub-service.mjs`, `lib/stub-request.mjs` — заглушка сервиса на loopback. Принимает ровно одно
  создание задачи и один её опрос, в этом порядке. У заявки проверяет JSON, тип, ключ сайта,
  `render_mode`, `proxy`, если он есть, и адрес страницы. Порт в адресе не сверяется: его выбирает
  сервер фикстур. На всё остальное отвечает 401, 409, 413 или 422, токен после этого не отдаёт и
  завершается с ошибкой. Из неверной заявки печатает только имена полей.
- Фикстура открывается под именем `example.com`, но запросы идут на локальный сервер
  (`docs/CONTRACT.md` §8). В Chromium имя подменяет `--host-resolver-rules`, в Firefox — pref
  `network.dns.localDomains`.

Обвязка проверяется отдельно, браузер и сеть не нужны:

```bash
bash examples/run.sh --offline anticaptcha-examples node --test examples/selftest/lib.test.mjs
bash examples/run.sh --offline anticaptcha-examples python examples/selftest/test_lib.py
```

## Версии и хеши в образе

Пакеты ставятся из lock-файлов с хешами: `requirements.lock`, `camoufox/requirements.lock` и
`puppeteer/package-lock.json`. Архивы браузеров и драйверов сверяются с SHA-256 из `Dockerfile`.
Две границы этой защиты: базовые образы закреплены тегом, а не дайджестом; сумму ChromeDriver Google
не публикует, поэтому она снята с архива 2026-12-27 и подмену до этой даты не покажет.

Целиком по нынешнему `Dockerfile` образ заново не собирался, проверен только `docker build --check`.
Прогоны из таблицы шли на образах, собранных раньше: примеры на Node — на `anticaptcha-examples`, на
Python — на `anticaptcha-examples:camoufox`, где Python 3.14.11, как в `Dockerfile`. Если в отчёте
`python` не равен `pythonPinned`, образ собран по другой ревизии: пересоберите его.

Меняя `requirements.txt` или версию Python, пересоберите оба lock-файла в образе и повторите прогон:

```bash
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/examples:/ex" -w /ex \
  anticaptcha-examples:camoufox bash -c '
    set -- --generate-hashes --no-header --annotation-style line --only-binary :all: \
      --python /opt/venv/bin/python
    uv pip compile "$@" requirements.txt -o requirements.lock
    uv pip compile "$@" -c requirements.lock requirements.txt camoufox/requirements.txt \
      -o camoufox/requirements.lock'
```

`--no-sandbox` в примерах нужен только контейнеру без user namespaces. На обычной машине
уберите его.
