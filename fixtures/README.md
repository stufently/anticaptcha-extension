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
| `recaptcha-v2.html` | `recaptcha_v2` | 4 — только детекция в jsdom | `.g-recaptcha[data-sitekey]`, `textarea[name="g-recaptcha-response"]` |
| `recaptcha-v3.html` | `recaptcha_v3` (выключен) | юнит: `site_key` из `?render=` | клик по `#execute` → `data-execute` или `data-execute-error` |
| `two-widgets.html` | `turnstile` ×2, один `site_key` | 5 | поля `cf-turnstile-response-a` и `-b`, `data-callback-a` и `-b`, один сабмит |
| `payment-form.html` | `turnstile` | 9 | поле заполнено, `data-callback` есть, POST на `/submitted` нет |
| `already-solved.html` | `turnstile` | сверх списка: задача не нужна | поле осталось `fixture-token-set-by-page`, `data-callback` нет |
| `smartcaptcha.html` | `yandex_smartcaptcha` (выключен) | юнит детекции | `script[src*="smartcaptcha.yandexcloud.net/captcha.js"]`, `input[name="smart-captcha-response"]` |
| `image-text.html` | `image_text` | веха M4 | `input[name="code"]`, на картинке `AB12` |
| `frame-host.html` | нет, внутри iframe | сверх списка: `all_frames` | `#widget-frame`; форма верхней страницы не отправлена |
| `frame-widget.html` | `turnstile` | сверх списка: ключ `(tabId, frameId, uid)` | как `turnstile.html`, но в документе iframe |

Сценарии 6–8 отличаются настройками и ходом теста, а не разметкой: отдельных
страниц для них нет.

## Маркеры

Имя страницы — `body[data-fixture]`. Маркеры страница пишет на `#fixture-result`:

| Атрибут | Значение |
|---|---|
| `data-callback`, `data-error-callback`, `data-expired-callback` | `1`, если колбэк вызван |
| те же имена с суффиксом `-count` | число вызовов: ловит двойной вызов |
| `data-token` | первые 8 символов токена и `…` |

В `two-widgets.html` к общим маркерам добавлены маркеры виджетов:
`data-callback-a`, `data-callback-a-count`, `data-token-a` и такие же с `-b`
(общего `data-token` там нет).

Сабмит — нативный `POST /submitted` без участия JS. Тест ждёт этот запрос или
страницу ответа с `body[data-submitted="1"]`. Токен идёт в теле, а не в URL;
сервер тело не читает и не логирует. После сабмита маркеры исчезают вместе со
страницей: проверяйте их при `auto_submit=false` или задержите ответ на запрос.

У Turnstile включён `execution: execute`. Тестовый ключ «always passes» иначе
решил бы виджет сам, и `data-callback` появился бы без расширения.

## Почему не `http://localhost`

В живом прогоне документ отдаётся под публичным именем через `page.route`
([`docs/CONTRACT.md` §8](../docs/CONTRACT.md)). Сервис проверяет `page_url` и
отвергает loopback и приватные адреса, поэтому задачу с `http://localhost` он не
примет: по loopback-адресу эти фикстуры никто не решает. Скрипты провайдеров при
этом грузятся настоящими с CDN, иначе перехват `render` и колбэков проверять не
на чем. Локальный сервер нужен как источник документов и для просмотра глазами.
Перехват должен обслуживать и `/frame-widget.html`, и `/submitted`.

## Что расширение может менять

Файлы в этом каталоге расширение не изменяет никогда. На открытой странице оно
читает состояние и пишет только свои атрибуты `data-anticaptcha-*`; единственное
исключение — значение скрытого поля капчи, ради которого оно и работает. Маркеры
на `#fixture-result` пишет только сама страница: если их ставит расширение, тест
ничего не доказывает.
