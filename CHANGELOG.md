# Changelog

Все значимые изменения документируются здесь. Формат —
[Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версии по
[SemVer](https://semver.org/lang/ru/).

## [Unreleased]

### Added — 2026-12-27

- M0 — каркас расширения (веха SPEC §15): манифесты
  (`src/manifest.common.json` + chromium/firefox), сборка `tools/build.mjs`
  (esbuild, IIFE для всех пяти точек входа, `dist/chrome`, `dist/firefox`,
  `dist/firefox.xpi` через `web-ext build`), shared-слой (`constants.js`,
  `config-schema.json`, `config.js`, `log.js`, `browser-shim.js`), vendored
  `webextension-polyfill@0.12.0` вместо CDN, заглушки background/content/
  page-bridge/popup/options, ESLint flat config, CI `lint → test → build`
  (e2e только `workflow_dispatch`), 12 юнитов на схему конфига, приоритет
  baked < storage, redaction и DOM-маркеры установки (SPEC §5.2, §8, §10–14).
- `docs/CONTRACT.md` — внутренний контракт модулей, который SPEC §17 отдавал на
  усмотрение реализующего агента: форма профиля виджета и задачи, таблица
  сообщений `MSG.*`, формат `widgetUid`, экспорты `src/shared/*` и `src/*`,
  таблица сборки, стратегия e2e в обход SSRF-guard.
- Отклонения от SPEC, внесённые в тот же документ: baking конфига через JSON, а
  не через `window.ANTICAPTCHA_BAKED_CONFIG` (у MV3 service worker нет `window`,
  `eval` запрещён — SPEC §12, `config/ac-extension.config.example.json`,
  `docs/HEADLESS.md`); `webNavigation` в разрешениях (пересканирование SPA и
  `abandoned`, SPEC §5.2); `strict_min_version` Firefox 128.0 вместо 115.0
  (`world: "MAIN"` появился в 128, а инъекция до загрузки `api.js` — ядро
  SPEC §7.4); `indicator.css` подключается manifest'ом, а не внедряется из JS.
- Спецификация расширения: `docs/SPEC.md` (архитектура, детекция, инъекция
  токена, колбэки провайдеров, авто-сабмит, настройки, безопасность, тесты,
  вехи), `docs/API.md` (контракт с anticaptcha service), `docs/HEADLESS.md`
  (загрузка в Puppeteer, Playwright, Camoufox/Camoucat/Camouwolf, Selenium,
  nodriver), `docs/PRIOR-ART.md` (аналоги).
- `AGENTS.md` — бриф реализующего агента; `config/ac-extension.config.example.js`
  — шаблон конфигурации для сборки без интерфейса.
