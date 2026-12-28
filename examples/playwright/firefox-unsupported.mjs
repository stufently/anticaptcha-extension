// Playwright + Firefox: расширение НЕ загружается. Скрипт пробует три обхода и ждёт маркер.
// Рабочая замена — examples/selenium/firefox.py, она же служит здесь контролем сборки.
//
// verdict:
//   unsupported-confirmed      — ни один обход маркера не дал, а та же сборка работает и в Chromium,
//                                и в обычном Firefox;
//   firefox-build-broken       — обычный Firefox эту сборку тоже не загрузил: Playwright ни при чём;
//   marker-absent-unexplained  — маркера нет и в Chromium: виновата может быть сама сборка;
//   failed                     — проверка не дошла до конца либо обход сработал (extensionLoaded).
import { spawn } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { chromium, errors, firefox } from 'playwright';
import { copyExtension, FIXTURE, FIXTURE_HOST, OPEN_TIMEOUT_MS } from '../lib/harness.mjs';
import { startFixtures, withTimeout, withWorkspace } from '../lib/process.mjs';
import { describe, ExampleError, forwardDiagnostics, warn } from '../lib/redact.mjs';
import { printReport } from '../lib/report.mjs';
import { ROOT } from '../lib/run-env.mjs';
import { runtimeInfo } from '../lib/runtime-info.mjs';
import { zipDirectory } from '../lib/zip.mjs';

const MARKER_TIMEOUT_MS = 10_000;
// Больше собственного лимита firefox.py: по нему тот успеет убрать за собой и напечатать отчёт.
const CONTROL_TIMEOUT_MS = 120_000;
// Если обход однажды сработает, расширение не должно ни знать ключ, ни создать платную задачу.
const NO_SERVICE = { api_base_url: '', api_key: '' };

// Каждый обход готовит каталог extensions/ профиля и возвращает аргументы запуска.
const WORKAROUNDS = {
  'xpi-in-profile': async ({ extensions, id, xpi }) => {
    await copyFile(xpi, join(extensions, `${id}.xpi`));
    return [];
  },
  // Файл с именем id, внутри — путь к распакованной папке.
  'pointer-file': async ({ extensions, id, extensionDir }) => {
    await writeFile(join(extensions, id), extensionDir);
    return [];
  },
  'load-extension-flag': async ({ extensionDir }) => [`--load-extension=${extensionDir}`],
};

async function hasMarker(context, url) {
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  // Без этой проверки «маркера нет» значило бы и «страница не открылась».
  await page.waitForSelector('.cf-turnstile', { state: 'attached' });
  try {
    await page.waitForSelector('html[data-anticaptcha="1"]', { state: 'attached', timeout: MARKER_TIMEOUT_MS });
    return true;
  } catch (error) {
    // Только таймаут значит «маркера нет»: падение страницы или браузера ничего не доказывает.
    if (error instanceof errors.TimeoutError) return false;
    throw error;
  }
}

// Закрытие браузера отложено до конца прогона: там у него есть лимит, а после него SIGKILL.
async function markerIn(browserType, profile, options, url, defer) {
  const run = async () => {
    const context = await browserType.launchPersistentContext(profile, { headless: true, ...options });
    defer('Закрытие браузера', () => context.close());
    return hasMarker(context, url);
  };
  return withTimeout(run(), OPEN_TIMEOUT_MS, `Проверка в ${browserType.name()}`);
}

// Контроль 1: та же обезвреженная копия, та же страница, но браузер с поддержкой расширений.
const inChromium = ({ directory, extensionDir, port, defer }) =>
  markerIn(chromium, join(directory, 'profile-control'), {
    channel: 'chromium',
    chromiumSandbox: false, // в контейнере без user namespaces песочница не стартует
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      `--host-resolver-rules=MAP ${FIXTURE_HOST} 127.0.0.1:${port}`,
    ],
  }, `http://${FIXTURE_HOST}/${FIXTURE}`, defer);

// Контроль 2: та же копия в обычном Firefox временной установкой. Это целый пример Selenium: он
// проверяет не только маркер, но и то, что фон дополнения работает.
async function inRealFirefox(dist) {
  const child = spawn(process.env.PYTHON || 'python', [join(ROOT, 'examples/selenium/firefox.py')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AC_EXAMPLE_DIST: dist },
  });
  forwardDiagnostics(child.stderr);
  const started = new Promise((_, reject) => child.once('error', reject));
  const output = await withTimeout(Promise.race([text(child.stdout), started]), CONTROL_TIMEOUT_MS, 'Контроль в Firefox');
  let report;
  try {
    report = JSON.parse(output);
  } catch {
    throw new ExampleError('Контроль в Firefox не напечатал отчёт');
  }
  // Нет installed — до установки дополнения дело не дошло, и о сборке это ничего не говорит.
  if (typeof report.installed !== 'boolean') throw new ExampleError('Контроль в Firefox не дошёл до установки дополнения');
  return report;
}

async function inFirefox(name, prepare, { directory, port, defer, ...build }) {
  const profile = join(directory, `profile-${name}`);
  const extensions = join(profile, 'extensions');
  await mkdir(extensions, { recursive: true });
  return markerIn(firefox, profile, {
    args: await prepare({ ...build, extensions }),
    firefoxUserPrefs: {
      'network.dns.localDomains': FIXTURE_HOST,
      'xpinstall.signatures.required': false,
      'extensions.autoDisableScopes': 0,
      'extensions.enabledScopes': 15,
      'extensions.startupScanScopes': 15,
    },
  }, `http://${FIXTURE_HOST}:${port}/${FIXTURE}`, defer);
}

function judge({ extensionLoaded, controls }) {
  if (extensionLoaded) return 'failed';
  if (!controls.chromium) return 'marker-absent-unexplained';
  return controls.firefoxVerdict === 'ok' ? 'unsupported-confirmed' : 'firefox-build-broken';
}

// null — проверка не дошла до конца.
const report = {
  example: 'playwright/firefox', verdict: 'failed', extensionLoaded: null,
  controls: { chromium: null, firefox: null, firefoxVerdict: null }, workarounds: {},
};
try {
  await withWorkspace(report, async ({ directory, defer, inspectEnvironment }) => {
    report.runtime = runtimeInfo({ playwright: import.meta.resolve('playwright') });
    // Все проверки ниже берут одну копию: пересборка dist/ во время прогона на них не влияет.
    const dist = join(directory, 'dist');
    const extensionDir = join(dist, 'firefox');
    const manifest = await copyExtension('firefox', extensionDir, NO_SERVICE);
    const xpi = join(directory, 'firefox.xpi');
    await zipDirectory(extensionDir, xpi);
    const { id } = manifest.browser_specific_settings.gecko;
    const run = { directory, defer, extensionDir, xpi, id, port: await startFixtures(defer) };

    report.controls.chromium = await inChromium(run);
    const control = await inRealFirefox(dist);
    report.controls.firefox = control.installed;
    report.controls.firefoxVerdict = control.verdict;
    for (const [name, prepare] of Object.entries(WORKAROUNDS)) {
      report.workarounds[name] = { extensionLoaded: await inFirefox(name, prepare, run) };
    }
    report.environment = inspectEnvironment();
    if (report.environment.clean === false) throw new ExampleError('Адрес, ключ или токен попали в окружение процессов');
    report.extensionLoaded = Object.values(report.workarounds).some(result => result.extensionLoaded);
    report.verdict = judge(report);
  });
  if (report.cleanup.problems.length) report.verdict = 'failed';
} catch (error) {
  report.verdict = 'failed';
  report.exception = describe(error);
}
printReport(report);
if (report.extensionLoaded) warn('Расширение загрузилось: ограничение снято, обновите docs/HEADLESS.md');
process.exit(report.verdict === 'unsupported-confirmed' ? 0 : 1);
