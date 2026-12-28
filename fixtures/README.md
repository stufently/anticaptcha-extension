# Фикстуры

Статические страницы для юнитов (jsdom читает файлы) и e2e (Playwright).

```bash
node tools/fixture-server.mjs 8080   # http://127.0.0.1:8080/
```

| Файл | Тип | Сценарий SPEC §14 | Чем наблюдаем |
|---|---|---|---|
| `no-captcha.html` | нет | 1 | на `<html>` нет `data-anticaptcha-status`, запросов к сервису нет |
| `turnstile.html` | `turnstile`, колбэк из атрибута | 2, 6, 7, 8 | `input[name="cf-turnstile-response"]`, `data-callback`, сабмит |
| `turnstile-render.html` | `turnstile`, колбэки-замыкания в `render()` | 2 | `data-callback`; поле создаёт провайдер |
| `hcaptcha.html` | `hcaptcha`, колбэк из атрибута | 3 | `textarea[name="h-captcha-response"]`, `data-callback`, сабмит |
| `hcaptcha-render.html` | `hcaptcha`, колбэки-замыкания в `render()` | 3 | `data-callback`; поле создаёт провайдер |
| `recaptcha-v2.html` | `recaptcha_v2` | 4 | `.g-recaptcha[data-sitekey]`, `textarea[name="g-recaptcha-response"]`, `data-callback`, сабмит |
| `recaptcha-v3.html` | `recaptcha_v3` (выключен) | юнит: `site_key` из `?render=` | клик по `#execute` → `data-execute` или `data-execute-error` |
| `two-widgets.html` | `turnstile` ×2, один `site_key` | 5 | поля `cf-turnstile-response-a` и `-b`, `data-callback-a` и `-b`, один сабмит |
| `payment-form.html` | `turnstile` | 9 | поле заполнено, `data-callback` есть, POST на `/submitted` нет |
| `already-solved.html` | `turnstile` | сверх списка: задача не нужна | поле осталось `fixture-token-set-by-page`, `data-callback` нет |
| `submit-frame-target.html` | `turnstile`, страница зовёт `form.submit()` в скрытый iframe | SPEC §7.5 | `#sink` получил страницу ответа, виджет в `injected`, один POST |
| `submit-ajax.html` | `turnstile`, `submit` отменён, данные шлёт `fetch` | SPEC §7.5 | `data-ajax-count` = `1`, виджет в `injected`, один POST |
| `token-expired.html` | `turnstile`, `expireFixtureToken()` очищает поле | SPEC §5.3, §7.5 | вторая задача, `data-reset-count` = `1` раньше второго POST задачи, `data-callback-count` = `2`, форма ушла один раз |
| `smartcaptcha.html` | `yandex_smartcaptcha` (выключен) | юнит детекции | `script[src*="smartcaptcha.yandexcloud.net/captcha.js"]`, `input[name="smart-captcha-response"]` |
| `image-text.html` | `image_text`, SVG в data-URI | веха M4: растр рисует страница | `input[name="code"]` = ответ сервиса, один сабмит, в задаче JPEG 200×70; фон картинку не качал и вкладку не снимал |
| `image-text-png.html` | `image_text`, `/image-text.png` | веха M4: байты качает фон | то же, JPEG 200×70; запрос картинки из фона с кодом 200, снимка нет |
| `image-text-svg.html` | `image_text`, `/image-text.svg` | веха M4: снимок вкладки и кроп | то же, JPEG 300×105 с оранжеватой бумагой; был снимок вкладки |
| `image-text-once.html` | `image_text`, одноразовый адрес | веха M4: скачать нельзя, остаётся снимок | то же, JPEG 200×70 с голубой бумагой; запрос из фона получил 404, был снимок вкладки |
| `image-text-once-below.html` | `image_text`, одноразовый адрес, за краем экрана | веха M4: ни скачать, ни снять | `failed` с подсказкой «прокрутите», задачи нет |
| `image-text-huge.html` | `image_text`, `/image-text-5000.png`, за краем экрана | SPEC §14: лимиты картинки | JPEG 2000×2000; дальше ответ сервиса и один сабмит либо `failed` «Сервис не смог решить задачу.» |
| `image-text-outside.html` | `image_text`, картинка вне формы | SPEC §7.5 | поле заполнено, POST на `/submitted` нет |
| `image-text-payment.html` | `image_text`, `cardnumber` с атрибутом `form` | SPEC §7.5 | поле заполнено, POST на `/submitted` нет |
| `image-text-other-form.html` | `image_text`, у поля `form="other"` | SPEC §7.5 | поле заполнено; после клика по кнопке в теле есть `probe_hidden` и нет `code` |
| `formdata.html` | `turnstile`, `render()`, поля `probe_*` | какие поля уходят с формой | свойство `fixtureForm` и имена полей в теле POST |
| `field-events.html` | `turnstile`, `render()` | CONTRACT §2.6: мост не повторяет события content | `data-input-count` = `data-change-count` = `1` |
| `image-text-events.html` | `image_text` | то же, контроль: мост не участвует | то же |
| `submit-on-change.html` | `turnstile`, `requestSubmit()` из `change`, поле очищено | SPEC §7.5 | один POST, `page_passed` в фоне |
| `submit-on-change-ajax.html` | `turnstile`, `submit` отменён, `form.reset()` | SPEC §7.5 | `data-ajax-count` = `1`, виджет в `injected`, один POST |
| `image-text-submit-on-change.html` | `image_text`, `requestSubmit()` из `change`, поле очищено | SPEC §7.5, §9 | `injected`, а не `failed`; один POST, `page_passed` в фоне |
| `image-text-submit-on-change-ajax.html` | `image_text`, `submit` отменён, `form.reset()` | SPEC §7.5 | поле пустое, виджет в `injected`, один POST |
| `frame-host.html` | нет, внутри iframe | сверх списка: `all_frames` | `#widget-frame`; форма верхней страницы не отправлена |
| `frame-widget.html` | `turnstile` | сверх списка: ключ `(tabId, frameId, uid)` | как `turnstile.html`, но в документе iframe |

`image-text.png` и `image-text.svg` — одна картинка 200×70: `AB12` блоками 5×7, без
шрифтов. В `image-text.html` нарисовано другое, `7E4H`. С нарисованным ответ не сверяем: OCR
ошибается, и к расширению это не относится. Значение поля обязано совпасть с `result.text` той
задачи, номер которой стоит на виджете. Что отправлено, видно по самому JPEG: стенд сверяет клетки
букв и цвет бумаги (`tests/e2e/raster.mjs`). В файле бумага белая. На страницах, где ждём снимок,
картинка чуть прозрачна (`opacity: 0.9`) и лежит на цветной форме, поэтому на снимке у бумаги
оттенок. `image-text-once.html` показывает растр в его размере, 200×70: растянутый браузер
сглаживает, и сервис однажды прочёл на нём лишний знак.

Два адреса сервер создаёт сам, файлов для них нет:

- `/once/<nonce>.png` — `image-text.png` на один `GET`, дальше 404. Адрес
  подставляется вместо `{{once}}` при каждой отдаче HTML, поэтому такие страницы
  открывайте только через сервер;
- `/image-text-5000.png` — PNG 5000×5000 из `tools/captcha-png.mjs`.

Сценарии 6–8 отличаются настройками и ходом теста, а не разметкой: отдельных
страниц для них нет.

## Маркеры

Имя страницы — `body[data-fixture]`. Маркеры страница пишет на `#fixture-result`:

| Атрибут | Значение |
|---|---|
| `data-callback`, `data-error-callback`, `data-expired-callback` | `1`, если колбэк вызван |
| те же имена с суффиксом `-count` | число вызовов: ловит двойной вызов |
| `data-token` | первые 8 символов токена и `…` |
| `data-ajax`, `data-ajax-count` | `submit-ajax.html` и `*submit-on-change-ajax.html`: сервер принял запрос `fetch` |
| `data-input-count`, `data-change-count` | `*-events.html`: сколько раз одно поле сообщило о непустом значении, наибольшее по узлам |
| `data-reset`, `data-reset-count` | только `token-expired.html`: вызван настоящий `turnstile.reset()`, время — в свойстве `fixtureResetAt` |

Полный токен лежит в свойстве узла `fixtureToken` (в `two-widgets.html` — `fixtureToken-a` и `-b`).
Это не атрибут: атрибуты попадают в разметку и в сообщения Playwright. Тест сравнивает его в
браузере и забирает только `true` или `false`.

`formdata.html` в обработчике `submit` кладёт в свойство `fixtureForm` состав `FormData`: `names` — имена
полей, `token` — совпал ли токен с тем, что получил колбэк, `disagree` — у скольких полей участие в
отправке расходится с `:disabled`. Значений там нет.

В `two-widgets.html` к общим маркерам добавлены маркеры виджетов:
`data-callback-a`, `data-callback-a-count`, `data-token-a` и такие же с `-b`
(общего `data-token` там нет).

Сабмит — нативный `POST /submitted` без участия JS. Тест ждёт этот запрос или
страницу ответа с `body[data-submitted="1"]`. Токен идёт в теле, а не в URL;
сервер тело не читает и не логирует. Что получит браузер, выбирает сценарий: по умолчанию
стенд отвечает 204, документ остаётся, маркеры можно прочитать, а виджет — в `injected`. С
`open(…, { navigate: true })` приходит настоящая страница ответа: маркеры исчезают, а
проход (`page_passed`) виден в снимке очереди фона.

У Turnstile включён `execution: execute`. Тестовый ключ «always passes» иначе
решил бы виджет сам, и `data-callback` появился бы без расширения.

## Почему не `http://localhost`

В живом прогоне документы отдаёт этот же сервер, но под публичным именем: Chromium
запущен с `--host-resolver-rules`, и имя ведёт на петлевой порт
([`docs/CONTRACT.md` §8](../docs/CONTRACT.md)). Из запросов страницы стенд
перехватывает только `/submitted`, а запросы расширения к сервису пересылает и заменяет в ответах
токены своими значениями: настоящий токен до браузера не доходит. Сервис проверяет `page_url` и
отвергает loopback и приватные адреса, поэтому задачу с `http://localhost` он не
примет: по loopback-адресу эти фикстуры никто не решает. Скрипты провайдеров при
этом грузятся настоящими с CDN, иначе перехват `render` и колбэков проверять не
на чем.

## Что расширение может менять

Файлы в этом каталоге расширение не изменяет никогда. На открытой странице оно
читает состояние и пишет только свои атрибуты `data-anticaptcha-*`; единственное
исключение — значение поля ответа капчи, ради которого оно и работает. Маркеры
на `#fixture-result` пишет только сама страница: если их ставит расширение, тест
ничего не доказывает.
