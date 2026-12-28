// Лимиты времени, дочерние процессы и уборка, двойник supervise.py. Уборка срабатывает при ошибке,
// таймауте и сигналах, кроме SIGKILL самого скрипта: от него защищает только внешняя среда
// (tmpfs и удаление контейнера, examples/README.md).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { constants, homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { inspectEnvironment, killAll, RUN_MARK, scan } from './proc-scan.mjs';
import { describe, ExampleError, forwardDiagnostics, warn } from './redact.mjs';

const FIXTURE_SERVER = fileURLToPath(new URL('../../tools/fixture-server.mjs', import.meta.url));
const SERVER_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 10_000;
const TERM_GRACE_MS = 2_000;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const TEMP_ENV = ['TMPDIR', 'TMP', 'TEMP'];

/** Сам процесс не останавливает: это делает уборка withWorkspace. */
export async function withTimeout(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ExampleError(`${what}: не уложилось в ${ms} мс`)), ms);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function removeTree(directory) {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    return null;
  } catch (error) {
    return `не удалён ${directory} (${error.code}), в нём может быть ключ API`;
  }
}

/** Каталог удаляется, даже если остановка процессов сорвалась. Все сбои — в problems. */
function purge(mark, before, directory) {
  const cleanup = { problems: [], unverified: null };
  try {
    const { left, unverified } = killAll(mark, before);
    cleanup.unverified = unverified;
    if (left) cleanup.problems.push(`не завершены процессы прогона: ${left}`);
  } catch (error) {
    cleanup.problems.push(`остановка процессов: ${describe(error)}`);
  } finally {
    const problem = removeTree(directory);
    if (problem) cleanup.problems.push(problem);
  }
  for (const problem of cleanup.problems) warn(`ВНИМАНИЕ: ${problem}`);
  return cleanup;
}

/**
 * Даёт body временный каталог (0700), defer(what, step) для штатного закрытия и проверку
 * окружения дочерних процессов. Итог уборки пишет в report.cleanup.
 */
export async function withWorkspace(report, body) {
  const mark = randomUUID();
  const before = scan(mark)?.unreadable ?? [];
  // Метка внешнего прогона остаётся: если этот скрипт запущен из другого, тот найдёт и наши процессы.
  process.env[RUN_MARK] = [process.env[RUN_MARK], mark].filter(Boolean).join();
  const directory = mkdtempSync(join(tmpdir(), 'ac-example-'));
  const steps = [];
  const onSignal = signal => {
    purge(mark, before, directory);
    process.exit(128 + constants.signals[signal]);
  };
  for (const signal of SIGNALS) process.once(signal, onSignal);
  try {
    // Временные профили и файлы драйверов тоже должны исчезнуть вместе с каталогом прогона.
    const temporary = join(directory, 'tmp');
    mkdirSync(temporary);
    for (const name of TEMP_ENV) process.env[name] = temporary;
    if (process.platform === 'linux') {
      // Отчёты о сбоях и настройки браузеров — туда же. Кеш прежний: в нём лежат сами браузеры.
      process.env.XDG_CACHE_HOME ||= join(homedir(), '.cache');
      delete process.env.XDG_CONFIG_HOME;
      process.env.HOME = temporary;
    }
    return await body({
      directory,
      defer: (what, step) => steps.push({ what, step }),
      inspectEnvironment: () => inspectEnvironment(mark),
    });
  } finally {
    for (const { what, step } of steps.reverse()) {
      await withTimeout(Promise.resolve().then(step), CLOSE_TIMEOUT_MS, what).catch(error => warn(describe(error)));
    }
    report.cleanup = purge(mark, before, directory);
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
}

async function terminate(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), TERM_GRACE_MS);
  await exited;
  clearTimeout(timer);
}

export async function startFixtures(defer) {
  const child = spawn(process.execPath, [FIXTURE_SERVER, '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  defer('Остановка сервера фикстур', () => terminate(child));
  forwardDiagnostics(child.stderr);
  const port = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new ExampleError(`Сервер фикстур завершился (${signal ?? code})`)));
    // readline отдаёт только целые строки, а косая черта в конце отсекает обрезанный порт.
    createInterface({ input: child.stdout }).on('line', line => {
      const match = /:(\d+)\/$/.exec(line);
      if (match) resolve(Number(match[1]));
    });
  });
  return withTimeout(port, SERVER_TIMEOUT_MS, 'Запуск сервера фикстур');
}
