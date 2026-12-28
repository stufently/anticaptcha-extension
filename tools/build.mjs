import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { build } from 'esbuild';
import { BAKED_PATH } from '../src/shared/constants.js';

const json = async path => JSON.parse(await readFile(path, 'utf8'));
const { version } = await json('package.json');
const common = await json('src/manifest.common.json');
await rm('dist', { recursive: true, force: true });
const baked = await json(BAKED_PATH).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return { api_base_url: '', api_key: '' };
});

for (const [name, target] of [['chrome', 'chromium'], ['firefox', 'firefox']]) {
  const outdir = 'dist/' + name;
  await mkdir(outdir + '/config', { recursive: true });
  const manifest = { ...common, ...await json('src/manifest.' + target + '.json'), version };
  await writeFile(outdir + '/manifest.json', JSON.stringify(manifest, null, 2));
  await writeFile(outdir + '/' + BAKED_PATH, JSON.stringify(baked, null, 2));
  for (const asset of ['popup/popup.html', 'options/options.html', 'content/indicator.css', 'shared/ui.css']) {
    await copyFile('src/' + asset, outdir + '/' + basename(asset));
  }
  // Манифест ссылается на оба каталога: без _locales браузер расширение не загрузит.
  for (const asset of ['_locales/en/messages.json', '_locales/ru/messages.json',
    ...Object.values(common.icons)]) {
    await mkdir(dirname(outdir + '/' + asset), { recursive: true });
    await copyFile('src/' + asset, outdir + '/' + asset);
  }
  await build({
    entryPoints: {
      background: 'src/background/index.js',
      content: 'src/content/content.js',
      'page-bridge': 'src/page/page-bridge.js',
      popup: 'src/popup/index.js',
      options: 'src/options/index.js',
    },
    define: { FIREFOX: String(target === 'firefox') },
    bundle: true, format: 'iife', outdir,
  });
}

// web-ext уже нужен для lint и упаковывает корень расширения без системного zip.
execFileSync('web-ext', ['build', '-s', 'dist/firefox', '-a', 'dist', '-n', 'firefox.zip'],
  { stdio: 'inherit' });
await rename('dist/firefox.zip', 'dist/firefox.xpi');
