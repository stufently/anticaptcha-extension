// node tools/release-notes.mjs vX.Y.Z [--signed]: текст релиза GitHub из CHANGELOG.md. Без зависимостей: job
// publish в release.yml не запускает npm ci.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPOSITORY = 'https://github.com/stufently/anticaptcha-extension';
const TAG = /^v\d+\.\d+\.\d+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SECTION_END = /^###? /;

/** Вступление раздела версии: от заголовка до первого подраздела или следующей версии. */
function introduction(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const heading = `## [${version}] — `;
  const start = lines.findIndex(line => line.startsWith(heading) && DATE.test(line.slice(heading.length)));
  if (start === -1) throw new Error(`в CHANGELOG.md нет раздела «${heading}ГГГГ-ММ-ДД»`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => SECTION_END.test(line));
  const text = rest.slice(0, end === -1 ? undefined : end).join('\n').trim();
  if (!text) throw new Error(`в CHANGELOG.md у раздела ${version} пустое вступление`);
  return text;
}

const firefoxInstall = (version, signed) => signed
  ? `xpi подписан Mozilla. Сохраните \`anticaptcha-extension-firefox-${version}.xpi\` на диск, откройте \`about:addons\` → шестерёнка → «Установить дополнение из файла» и выберите его. Дополнение остаётся после перезапуска браузера, но само не обновляется: новую версию ставьте так же.`
  : `xpi не подписан. Сохраните \`anticaptcha-extension-firefox-${version}-unsigned.xpi\` на диск, откройте \`about:debugging\` → «Этот Firefox» → «Загрузить временное дополнение» и выберите его. Дополнение работает до перезапуска браузера.`;

/**
 * version — из package.json, lock — разобранный package-lock.json, signed — подписан ли xpi.
 * Несогласованный выпуск — исключение.
 */
export function releaseNotes({ tag, version, lock, changelog, signed = false }) {
  if (!TAG.test(tag)) throw new Error('тег должен иметь вид vX.Y.Z');
  if (tag !== `v${version}`) throw new Error(`тег ${tag} не равен версии ${version} из package.json`);
  if (lock.version !== version || lock.packages?.['']?.version !== version) {
    throw new Error(`версия в package-lock.json не равна ${version} из package.json`);
  }
  return `${introduction(changelog, version)}

## Установка

- **Chrome:** распакуйте \`anticaptcha-extension-chrome-${version}.zip\` в постоянное место, откройте \`chrome://extensions\`, включите режим разработчика, нажмите «Загрузить распакованное» и выберите папку \`anticaptcha-extension-chrome\`.
- **Firefox 142+:** ${firefoxInstall(version, signed)}
- Адрес своего сервиса anticaptcha и ключ API задайте в настройках расширения (options).

Все изменения: [CHANGELOG.md](${REPOSITORY}/blob/${tag}/CHANGELOG.md)
`;
}

// realpath: в import.meta.url ссылки уже раскрыты, и запуск через ссылку молча вышел бы с кодом 0.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
  try {
    process.stdout.write(releaseNotes({
      tag: process.argv[2] ?? '',
      version: JSON.parse(read('package.json')).version,
      lock: JSON.parse(read('package-lock.json')),
      changelog: read('CHANGELOG.md'),
      signed: process.argv[3] === '--signed',
    }));
  } catch (error) {
    console.error(`release-notes: ${error.message}`);
    process.exitCode = 1;
  }
}
