// npm run check:examples, вторая половина после eslint: синтаксис всех js/mjs и py в examples/.
// Сами примеры не запускаются: им нужны браузеры и пакеты из examples/Dockerfile.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';

const SKIP = new Set(['node_modules', '__pycache__']);

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (SKIP.has(entry.name)) return [];
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

const files = walk('examples');
const byExtension = (...wanted) => files.filter(file => wanted.includes(extname(file)));
const scripts = byExtension('.js', '.mjs');
const python = byExtension('.py');
// Байткод — во временный каталог: в examples/ проверка ничего не пишет.
const cache = mkdtempSync(join(tmpdir(), 'check-examples-'));
let failed = !scripts.length || !python.length; // пустой список — не «всё в порядке»

function run(command, args, env = {}) {
  const { status, error } = spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, ...env } });
  if (error) console.error(`${command}: ${error.code}`);
  if (status !== 0) failed = true;
}

try {
  for (const file of scripts) run(process.execPath, ['--check', file]);
  run('python3', ['-m', 'py_compile', ...python], { PYTHONPYCACHEPREFIX: cache });
} finally {
  rmSync(cache, { recursive: true, force: true });
}
console.log(`examples: js/mjs — ${scripts.length}, py — ${python.length}, ${failed ? 'есть ошибки' : 'ошибок нет'}`);
process.exitCode = failed ? 1 : 0;
