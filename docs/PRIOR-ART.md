# Аналоги: что уже сделано и что оттуда берём

Проверено поиском и чтением страниц/доков в декабре 2026. Успешность («99%»,
«best 2026») почти везде — заявления самих вендоров, не независимые замеры.
Ссылки — в конце.

## Anti-Captcha / antcpt.com (ближе всех по модели)

Коммерческий сервис + браузерный плагин, documented для автоматизации.

Как устроено (по их же инструкции по интеграции плагина):

- Плагин отдаётся ZIP-архивом (`antcpt.com/anticaptcha-plugin.zip`), его
  распаковывают в `./plugin` и грузят в Chrome флагами
  `--disable-extensions-except=./plugin --load-extension=./plugin`, отключая
  дефолтный `--disable-extensions`.
- **API-ключ вшивается в файл сборки**: в `plugin/js/config_ac_api_key.js`
  меняют `antiCapthaPredefinedApiKey = ''` на реальный ключ. Для Selenium папку
  после правки заново упаковывают в `plugin.zip` и отдают
  `options.add_extension('./plugin.zip')`.
- Сам плагин ищет reCAPTCHA на странице, отправляет задачу в сервис, и после
  решения **ставит на странице селектор `.antigate_solver.solved`** — по нему
  автоматизация понимает, что можно жать submit.
- Ожидание решения в их примере — `WebDriverWait(browser, 120)`; для
  callback-форм форму отправляет сама страница.
- Ограничение, названное ими открыто: расширения не работают в обычном
  headless — нужен виртуальный дисплей, `xvfb-run node myscript.js`.
- Нужен положительный баланс аккаунта.

**Берём:** идею «конфиг в файле сборки» (§12 SPEC) и «DOM-маркер решения как
публичный контракт» (§10). **Отличаемся:** маркер в нашем пространстве имён и с
состояниями очереди, ключ не в исходнике, а в `config/ac-extension.config.json`
(дефолт, переопределяемый хранилищем), плюс `render_mode=widget` по умолчанию: в нём
сервис сайт клиента не загружает (в режиме `page` — загружает).

## NopeCHA Extension (open source, GitHub `NopeCHALLC/nopecha-extension`)

Ближайший по духу открытый аналог: «free-to-use, fully automatic», мультимодальная
модель на своей стороне, Chrome + Firefox + Puppeteer + Selenium, бесплатных
100 запросов/сутки без регистрации (учёт по IP). Типы: reCAPTCHA, FunCAPTCHA,
AWS WAF, текстовые, Cloudflare Turnstile, PerimeterX, GeeTest. В чейнджлоге 2026
— настраиваемая скорость мыши и её визуализация, диагностика статуса решения и
pass-rate, математический режим для текстовых капч, правки надёжности по
Turnstile/PerimeterX/Firefox.

**Берём:** двухбраузерную сборку из одного источника, диагностику состояния в UI
(не «крутится спиннер», а конкретный статус и причина отказа), настройку типов
капч рубильниками. **Не берём:** эмуляцию поведения мыши на странице
пользователя — у нас поведение эмулирует воркер на своей стороне, и это ровно та
граница, за которую расширение не лезет.

## CapSolver browser extension (open source, `capsolver/capsolver-browser-extension`)

Расширение, подключающее браузерную сессию к аккаунту CapSolver по API-ключу,
настройки — в самом расширении; позиционируется для автоматизации/QA. Покрывает
reCAPTCHA v2/v3, Turnstile, текстовые, AWS WAF.

**Берём:** ключ и адрес сервиса в UI настроек, а не в файле (файл — только для
headless). Отдельно полезно как референс открытого кода при реализации
`turnstile.render`-перехвата.

## NoCaptchaAI, SolveCaptcha

- NoCaptchaAI: расширение бесплатное, в popup вставляешь API-ключ, капчи решаются
  на загрузке страницы; заявлено 6000 решённых/месяц бесплатно, установка в
  Selenium/Puppeteer — из тех же распакованных файлов.
- SolveCaptcha: Firefox add-on, гибрид (нейросети + эмуляция поведения + живые
  воркеры), оплата балансом аккаунта по ключу, есть ZIP-сборка для headless/CI.

**Берём:** короткий онбординг: из popup открыть настройки, ввести адрес сервиса и ключ — работает;
ZIP-артефакт сборки как deliverable для CI (у нас `dist/firefox.xpi`, gitignored).

## Buster (открытый, ~600k пользователей в Chrome)

Решает только reCAPTCHA v2 и только аудиозадачу (speech-to-text), по клику
пользователя. Много пользователей при узкой функции.

**Вывод для нас:** узкая честно работающая фича продаётся лучше широкой
полурабочей. Поэтому в v1 честный список: Turnstile, hCaptcha, reCAPTCHA v2,
текстовые — работают; v3 не поддерживается, SmartCaptcha — выключена и подписана
как экспериментальная.

## 2Captcha

«Человек-решатель», от ~$1–3 за 1000 reCAPTCHA. Показательно как ценовая модель:
наш сервис — self-hosted, оплата не нужна; в UI нет ни балансов, ни тарифов, ни
«докупить кредиты».

## Cloud-браузеры с решалкой внутри (Browser Use)

Не расширение, а решалка, вшитая в облачный браузер для Playwright/AI-агентов:
скрипт ждёт, пока капча решится; Turnstile иногда проходит без клика; отдельно
заявляют Stealth Bench V2 (sep 2026) 90.5% с решалкой против 84% без. Цены —
почасовая аренда браузера + трафик резидентного прокси.

**Берём:** ожидание «по событию, а не по таймеру» и понимание, что часть
Turnstile-виджетов проходит сама — расширению не надо решать то, что страница уже
решила (отсюда проверка «токен уже появился» перед постановкой задачи).
**Не берём:** аренду браузера и резидентные прокси — это бизнес другой модели.

## Ссылки

- https://anti-captcha.com/ru/apidoc/articles/how-to-integrate-the-plugin
- https://antcpt.com/rus/download.html
- https://github.com/NopeCHALLC/nopecha-extension
- https://github.com/capsolver/capsolver-browser-extension
- https://docs.capsolver.com/en/guide/extension/introductions/
- https://nocaptchaai.com/extension
- https://addons.mozilla.org/en-US/firefox/addon/automatic-captcha-solve-bypass/
- https://chromewebstore.google.com/detail/captcha-solver-auto-captc/pgojnojmmhpofjgdmaebadhbocahppod
- https://browser-use.com/features/captcha-solving
