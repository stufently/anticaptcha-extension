# Примеры подключения

Появятся на вехе M5 (см. `docs/SPEC.md` §15): рабочие скрипты, которые собирают
артефакт, вшивают конфиг и ждут DOM-маркер решения.

- `puppeteer/` — Node, `enableExtensions` + классические флаги, `browser.extensions()`.
- `playwright/` — persistent context, `channel: 'chromium'`, фикстура с `extensionId`.
- `camoufox/` — Camoucat (Firefox-ветка) и Camouwolf (`persistent_context=True`).
- `selenium/` — Chrome (unpacked + флаги) и Firefox (`install_addon(..., temporary=True)`).

Все они следуют правилам из `docs/HEADLESS.md`; новый пример обязан быть запускаемым
(`npm run example:playwright`) и заканчиваться ассертом на
`html[data-anticaptcha-status="solved"]`, а не «прошло N секунд».
