// Какие пакеты и браузер участвовали в прогоне на самом деле, двойник runtime_info.py. Пакет из
// смонтированного проекта перекрывает пакет образа, поэтому путь и версия видны в отчёте.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { warn } from './redact.mjs';
import { ROOT } from './run-env.mjs';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
// Файл образа Playwright: с этой версией пакета собраны его браузеры.
const IMAGE_INFO = join(process.env.PLAYWRIGHT_BROWSERS_PATH || '/ms-playwright', '.docker-info');
// Где записана версия, на которой пример проверен.
const PINNED_IN = {
  playwright: () => readJson(join(ROOT, 'package.json')).devDependencies.playwright,
  'puppeteer-core': () => readJson(join(ROOT, 'examples/puppeteer/package.json')).dependencies['puppeteer-core'],
};

function packageRoot(entry, name) {
  for (let directory = dirname(entry); directory !== dirname(directory); directory = dirname(directory)) {
    const manifest = join(directory, 'package.json');
    if (existsSync(manifest) && readJson(manifest).name === name) return directory;
  }
  return null;
}

/** packages — { имя: import.meta.resolve(имя) } из самого примера: путь зависит от его каталога. */
export function runtimeInfo(packages) {
  const image = existsSync(IMAGE_INFO) ? readJson(IMAGE_INFO).driverVersion : null;
  const info = { node: process.versions.node, image, packages: {} };
  for (const [name, url] of Object.entries(packages)) {
    const directory = packageRoot(fileURLToPath(url), name);
    const version = directory && readJson(join(directory, 'package.json')).version;
    const pinned = PINNED_IN[name]();
    const matches = version === pinned && (name !== 'playwright' || image === null || version === image);
    const inside = directory && relative(ROOT, directory);
    info.packages[name] = { version, pinned, matches, path: inside?.startsWith('..') ? directory : inside };
    if (!matches) warn(`ВНИМАНИЕ: ${name} ${version}, а проверено на ${pinned} (образ: ${image ?? 'не определён'})`);
  }
  return info;
}

/** Номер версии из строк вида «HeadlessChrome/161.0.8219.4». */
export const versionNumber = text => /\d+(?:\.\d+)+[\w.-]*/.exec(text ?? '')?.[0] ?? null;
