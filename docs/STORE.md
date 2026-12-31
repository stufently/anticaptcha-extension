# Распространение и тексты для магазинов

Расширение ни в один магазин не подавалось, проверок и одобрений магазинов у него нет. Основной путь
по SPEC §16 — собственная раздача: распакованная папка для Chrome и подписанный без публикации
(unlisted) xpi для Firefox. Правила Google и Mozilla об обходе чужой защиты могут стать причиной
отказа, поэтому тексты ниже описывают ровно то, что расширение делает.

## Перед любой раздачей

1. Соберите из чистого каталога, без `config/ac-extension.config.json`: сборка кладёт этот файл в оба
   артефакта вместе с ключом. Проверьте, что `api_key` в
   `dist/chrome/config/ac-extension.config.json` и в таком же файле `dist/firefox` пуст.
2. После пересборки `web-ext lint` должен показать ноль ошибок и предупреждений.
3. Сверьте `data_collection_permissions` с тем, что расширение отправляет (раздел «Firefox»).

В артефакты попадает только то, что перечислено в `tools/build.mjs`: `examples/`, `docs/`, тесты и
lock-файлы туда не копируются.

## Выпуск на GitHub

Релиз собирает `.github/workflows/release.yml` по тегу `vX.Y.Z`. В нём `anticaptcha-extension-chrome-X.Y.Z.zip`
(внутри одна папка `anticaptcha-extension-chrome/`), `anticaptcha-extension-firefox-X.Y.Z.xpi` и `SHA256SUMS`.
Без ключей AMO xpi выходит неподписанным, с именем `…-X.Y.Z-unsigned.xpi`, и годится только для временной установки.
Подпись — в разделе [«Firefox: подпись unlisted»](#firefox-подпись-unlisted).

1. В `CHANGELOG.md` переименуйте `[Unreleased]` в `[X.Y.Z] — ГГГГ-ММ-ДД`, сверху оставьте новый пустой
   `[Unreleased]`. Сразу под заголовком версии напишите вступление: до первого `###` оно уходит в заметки релиза.
   Подписан ли xpi, там не пишите: это скажет раздел установки.
2. Поставьте ту же версию в `package.json` и в `package-lock.json` (`version` и `packages[""].version`).
3. Пройдите приёмку [SPEC §14](SPEC.md#14-тесты-и-критерии-приёмки), в том числе [`MANUAL-CHECK.md`](MANUAL-CHECK.md).
   Workflow её не заменяет: живой e2e он не запускает.
4. Отправьте коммит в `main` и сделайте пробный прогон: Actions → Release → Run workflow, ветка `main`. Он
   проходит те же проверки и упаковку, но ничего не публикует: файлы и заметки лежат в артефакте
   `release-preview`. Ручной запуск не публикует никогда, даже если
   вместо ветки выбран тег; сорвавшийся выпуск повторяйте через Re-run failed jobs.
5. Поставьте тег на этот коммит и отправьте его: `git tag vX.Y.Z && git push origin vX.Y.Z`. Версии 0.x выходят
   как pre-release.

Выпуск остановится, если тег не совпал с версией, в `CHANGELOG.md` нет раздела или вступления, либо коммит тега
не входит в `main`. Последняя проверка — от случайной ошибки: у кого есть право push, тот может изменить и
`main`, и сам workflow.

В репозитории действуют правила GitHub (Settings → Rules → Rulesets). Ветку `main` нельзя удалить и
перезаписать force-push, обычный push разрешён. Теги `v*` создаёт только администратор, а перенести или удалить
их не может никто, пока правило включено. Поэтому ошибочный тег не исправляют: выпускают следующую версию.

## Firefox: подпись unlisted

Для постоянной установки release и beta принимают только подписанные дополнения; временную
(`about:debugging`, Selenium) подпись не держит. Unlisted-подпись не создаёт страницу в
каталоге AMO: подписанный xpi вы раздаёте сами.

Подписывает job `sign` в `.github/workflows/release.yml` при выпуске по тегу. Mozilla получает xpi и архив исходников
этого коммита (`git archive`): код собран esbuild, и проверяющим нужен оригинал. Живьём подпись ещё не проверялась,
только на локальной заглушке AMO. Первой проверкой станет первый выпуск с ключами AMO. Одобрит ли её Mozilla и как быстро,
заранее неизвестно.

### Что один раз делает владелец

1. Заведите аккаунт на [addons.mozilla.org](https://addons.mozilla.org) и включите в нём двухфакторную защиту.
2. Environment `amo` уже создан, и доступен он только тегам `v*` (Settings → Environments). Не удаляйте его:
   отсутствующий GitHub заведёт сам, но без этого ограничения.
3. В Developer Hub примите соглашение и откройте Tools → Manage API Keys. Там выдают JWT issuer и JWT secret.
4. Положите ключи в environment. Команда спросит значение сама; аргументом его не передавайте, иначе оно останется в
   истории оболочки и списке процессов:

   ```bash
   gh secret set AMO_JWT_ISSUER --env amo
   gh secret set AMO_JWT_SECRET --env amo
   ```

### Что происходит при выпуске

- **Нет обоих ключей** — предупреждение в журнале, релиз выходит с `…-X.Y.Z-unsigned.xpi`, и заметки говорят, что xpi не
  подписан. Задан только один ключ — ошибка, релиз не выходит.
- **Одобрение задержалось** (ждём 30 минут) или случился сбой — job `sign` красный, релиза нет. Нажмите **Re-run failed
  jobs**: скрипт найдёт версию в AMO, при нужде догрузит исходники и продолжит ждать, заново её не отправляя.
  GitHub разрешает повтор в течение 30 дней после запуска.
- **Версия отклонена, лежит не в канале unlisted или подписанный xpi не равен сборке** — повтор не поможет. AMO не
  принимает один номер дважды, а тег не переносят: выпускайте следующую версию.
- Пробный прогон (Run workflow) ничего не подписывает и ключей не видит.

Подписанный этим путём xpi сам не обновляется: `update_url` в манифесте нет. Новую версию ставят вручную.
Уже вышедшие неподписанные выпуски (v0.1.0 и все с `-unsigned.xpi`) такими и остаются.

**Минимальная версия Firefox — 142.0.** Поддержка 128–141 прекращена осознанно.
Встроенное согласие на сбор данных доступно с Firefox 140 на компьютере и 142 на Android.
Выбрана единая нижняя граница `gecko.strict_min_version`. Ключа `gecko_android` в манифесте нет,
отдельный порог для Android не задан: перед подачей проверьте, как AMO это трактует. При обычной
установке Firefox показывает запрос согласия на обязательные категории из
`data_collection_permissions.required`.

| Категория | Определение Mozilla | Основание |
|---|---|---|
| `authenticationInfo` | “Examples: passwords, usernames, personal identification numbers (PINs), security questions, and registration information for extensions that offer account-based services.” | Ключ API в заголовке `Authorization` запросов к сервису |
| `browsingActivity` | “Information about the websites users visit, such as specific URLs, domains, or categories of pages users view.” | Адрес страницы (`page_url`) в задачах с `site_key` |
| `websiteActivity` | “Examples: interactions and mouse and keyboard activity, such as scrolling, clicking, typing, and actions, such as saving and downloading.” | Расширение вписывает ответ, создаёт события `input` и `change` и может отправить форму сайту. Действия самого пользователя сервису не передаются |
| `websiteContent` | “Covers anything visible on a website — such as text, images, videos, and links — and anything embedded, such as cookies, audio, page headers, and request and response information.” | Ключ виджета, изображение капчи, в том числе фрагмент снимка вкладки; cookie сайта — только ему же при повторной загрузке картинки |

Значение `none` несовместимо с этим набором. См.
[определения Mozilla](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/).

## Chrome: распакованная папка

1. Раздайте архив каталога `dist/chrome`. Пользователь распаковывает его в постоянное место.
2. `chrome://extensions` → режим разработчика → «Загрузить распакованное расширение» → эта папка.
3. Обновление ручное: заменить содержимое папки и нажать «Обновить» на странице расширений.

Обычный Chrome на Windows и macOS не ставит crx в обход магазина, кроме установки политикой
предприятия. Для автоматизации — [`HEADLESS.md`](HEADLESS.md).

## Права

| Право | Зачем | Без него |
|---|---|---|
| `storage` | настройки и ключ в `storage.local`, очередь в `storage.session`, лог из 50 событий | негде хранить настройки |
| `webNavigation` | пересканировать страницу после SPA-перехода, снять задачи ушедшего документа, подтвердить навигацию после отправки формы и не решать по кругу вернувшуюся капчу | смена адреса в SPA не вызовет пересканирования, опрос прежней капчи не остановится, прохода не увидеть |
| `host_permissions: <all_urls>` | см. ниже | расширение не работает |

Убраны как лишние: `scripting` (вызовов нет), `tabs` (адрес вкладки доступен по праву на хост),
`web_accessible_resources` (мост подключает сам манифест, страница его файл не запрашивает).

### Почему `<all_urls>` не стал необязательным

- Капча бывает на любом сайте. Два `content_scripts` объявлены на `<all_urls>`, и предупреждение
  «доступ ко всем сайтам» дают уже они: с необязательным правом окно установки было бы тем же.
- Адрес сервиса задаёт пользователь, и он заранее неизвестен. Поддержку CORS контракт сервиса
  (`docs/API.md`) не обещает, поэтому запросу из фона нужно право на этот хост.
- Право нужно для загрузки картинки капчи с cookie сайта и для `captureVisibleTab`.
- `permissions.request` требует клика пользователя, а в автоматизации настройки вшиты в сборку и
  кликать некому: `image_text` там перестал бы работать.

Сузить доступ может сам пользователь: в Chrome — «Доступ к сайтам» в сведениях о расширении, в
Firefox — вкладка разрешений дополнения.

## Куда уходят запросы

Задачи отправляются на указанный пользователем `api_base_url`. Единственное исключение
для собственных сетевых запросов расширения — повторный GET картинки капчи без ключа API.
В режиме `same_origin` (по умолчанию) разрешён origin документа виджета, включая случай
отдельного фрейма. Браузер может приложить cookie этого сайта (`credentials: 'include'`).
В режиме `allowlist` пользователь дополнительно разрешает точные origins той же схемы
через `image_fetch_origins`. Для этих сторонних запросов cookie отключены (`credentials: 'omit'`).
Редиректы запрещены (`redirect: 'error'`). Оба режима исключают локальные имена,
loopback и приватные IP по адресу картинки (SPEC §11). IP за именем через DNS не проверяется.
Режим `off` отключает повторный GET, но сохраняет возможность снимка.

| Данные | Что получает сервис | Что хранит расширение |
|---|---|---|
| Ключ API | Заголовок `Authorization` для запросов задач | Настройки в `storage.local`, при встраивании также файл сборки |
| Задачи с `site_key` | Тип, ключ сайта, режим рендера, `page_url` (по умолчанию `origin + pathname`, с query и hash при `send_full_url`) | Очередь в `storage.session`: `page_url` без query и hash, хост документа и хост вкладки |
| Задачи `image_text` | Тип и картинка без адреса страницы. Снимок вкладки обрезается локально, отправляется только область картинки | Изображение не сохраняется. В `storage.session` остаются `origin + pathname` страницы, место картинки на странице (имя поля, путь тегов, порядковый номер), хост документа и хост вкладки: по ним узнаётся вернувшаяся капча и сверяются списки хостов |
| Токен или текст | Сервис возвращает ответ | Расширение вписывает ответ в поле страницы, в `storage.session` сам ответ не попадает |

Кольцевой лог хранит время, событие и при наличии числовой ID задачи. Текущие вызовы
не передают в лог адрес страницы, токен или текст ответа. При автоотправке сама форма
с её полями уходит по правилам сайта. Содержимое формы не входит в тело задачи сервиса.
Проверка платёжных полей действует только перед отправкой самим расширением: если форму после
ответа отправляет скрипт сайта, расширение ему не мешает.

## Описание для карточки

Краткое — `ext_description` в `src/_locales`. Полное:

> **EN.** Works with your own anticaptcha service. Enter the service URL and your API key, and the
> extension sends the captcha found on the page to that service and fills in the answer.
> The service receives the captcha type and either the site key with the page address (without query
> and fragment unless you enable the full URL) or the captcha image. The extension may download that
> image again from the site with the site's cookies, or crop it locally from a screenshot of the
> visible tab. You can turn off the repeated download.
> By default it also attempts to submit the form containing the captcha once. It does not itself
> submit forms with detected payment fields, but the site's own script still can. You can turn off
> automatic submission. Supports Turnstile, hCaptcha, reCAPTCHA v2 and image captchas.
> Yandex SmartCaptcha is experimental and off by default: the site may reject the token.
> reCAPTCHA v3, slider and cloudflare_managed are not supported. No service is included, and there
> is no analytics.

> **RU.** Работает с вашим собственным сервисом anticaptcha. Укажите адрес сервиса и ключ API:
> расширение отправит найденную на странице капчу на этот сервис и впишет ответ.
> Сервис получает тип капчи и либо ключ сайта с адресом страницы (без query и hash, если вы не
> включили полный адрес), либо картинку капчи. Картинку расширение может повторно скачать с сайта
> с его cookie или вырезать локально из снимка видимой вкладки. Повторную загрузку можно отключить.
> По умолчанию расширение один раз пытается отправить форму с капчей. Формы, в которых
> обнаружены платёжные поля, само оно не отправляет, но скрипт сайта это сделать может.
> Автоотправку можно отключить. Поддерживаются Turnstile, hCaptcha, reCAPTCHA v2 и текст с картинки.
> Yandex SmartCaptcha — эксперимент, по умолчанию выключена: сайт может отклонить токен.
> reCAPTCHA v3, slider и cloudflare_managed не поддерживаются. Сам сервис в комплект не входит,
> аналитики нет.

Не пишите «решает любую капчу», «одобрено» и «гарантированно»: это неправда.

## Privacy policy (черновик)

Перед публикацией укажите владельца, контакт и дату и покажите текст юристу.

> **Your service.** Task requests use your API key. For widget tasks the service receives the
> captcha type, public site key, render mode, page origin and path.
> Enabling `send_full_url` includes the query and fragment. Image tasks send the type and image
> without the page URL. If the extension captures the visible tab, it crops the image locally
> before sending it.
>
> **Image requests.** By default (`same_origin`), the extension may download the captcha image
> again from the widget document's origin with that site's cookies (`credentials: 'include'`).
> In `allowlist` mode you manage additional exact origins in `image_fetch_origins`. They must
> use the document's URL scheme and receive no cookies (`credentials: 'omit'`). Image requests
> carry no API key and do not follow redirects. Both modes block local names, loopback and
> private IP literals in the URL. The extension does not check DNS results.
> Select `off` to disable these downloads.
>
> **Form interaction.** The extension fills the answer and dispatches input and change events.
> By default it may submit the form, including its other fields, to the destination chosen by
> the site. It skips its own automatic submission when it detects payment fields. The site's own
> scripts may still submit the form after the answer is filled in.
>
> **Local data.** The extension stores settings and the key locally, task metadata in session
> storage (including, for image tasks too, the page host, tab host, origin and path, and the captcha
> position in the page) and up to 50 log entries with timestamps, events and available numeric task IDs.
> A preconfigured build can also contain a copy of the key.
>
> The operator of the service you connect to has its own data policy.
