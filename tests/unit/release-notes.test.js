import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { releaseNotes } from '../../tools/release-notes.mjs';

const lock = (version, root = version) => ({ version, packages: { '': { version: root } } });
const changelog = (intro, heading = '## [1.2.3] — 2026-01-02') =>
  `# Changelog\n\n## [Unreleased]\n\n${heading}\n${intro}\n### Added — 2026-01-02\n\n- Пункт.\n\n## [1.2.2] — 2026-01-01\n\nСтарое.\n`;
const release = { tag: 'v1.2.3', version: '1.2.3', lock: lock('1.2.3'), changelog: changelog('\nПервая.\nВторая.\n') };

test('заметки: только вступление своей версии, файлы и ссылка этого тега', () => {
  const notes = releaseNotes(release);
  assert.ok(notes.startsWith('Первая.\nВторая.\n\n## Установка\n'));
  assert.doesNotMatch(notes, /Пункт|Старое/);
  assert.ok(notes.includes('anticaptcha-extension-chrome-1.2.3.zip'));
  assert.ok(notes.includes('/blob/v1.2.3/CHANGELOG.md'));
  // Раздел без подразделов кончается на следующей версии.
  const bare = releaseNotes({ ...release, changelog: '## [1.2.3] — 2026-01-02\n\nОдно.\n\n## [1.2.2] — 2026-01-01\n\nСтарое.\n' });
  assert.ok(bare.startsWith('Одно.\n\n## Установка\n'));
});

test('несогласованный выпуск отвергнут', () => {
  for (const [name, change, message] of [
    ['тег без v', { tag: '1.2.3' }, /вид vX\.Y\.Z/],
    ['тег с суффиксом', { tag: 'v1.2.3-rc1' }, /вид vX\.Y\.Z/],
    ['тег другой версии', { tag: 'v1.2.4' }, /из package\.json/],
    ['version в lock', { lock: lock('1.2.2', '1.2.3') }, /package-lock\.json/],
    ['packages[""].version в lock', { lock: lock('1.2.3', '1.2.2') }, /package-lock\.json/],
    ['нет раздела', { changelog: changelog('\nТекст.\n', '## [1.2.30] — 2026-01-02') }, /нет раздела/],
    ['раздел без даты', { changelog: changelog('\nТекст.\n', '## [1.2.3]') }, /нет раздела/],
    ['пустое вступление', { changelog: changelog('') }, /пустое вступление/],
  ]) assert.throws(() => releaseNotes({ ...release, ...change }), { message }, name);
});

test('ошибка команды — код 1 и пустой stdout', () => {
  const script = fileURLToPath(new URL('../../tools/release-notes.mjs', import.meta.url));
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, 'latest'], { encoding: 'utf8' });
  assert.deepEqual([status, stdout, stderr], [1, '', 'release-notes: тег должен иметь вид vX.Y.Z\n']);
});
