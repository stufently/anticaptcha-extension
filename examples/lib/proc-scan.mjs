// Процессы прогона по /proc (только Linux), двойник proc_scan.py. Свои — это потомки по дереву и
// все, кто унаследовал метку в окружении, даже если ушёл в другую группу процессов.
import { readdirSync, readFileSync } from 'node:fs';
import { SECRET_ENV } from './run-env.mjs';

export const RUN_MARK = 'AC_EXAMPLE_RUN';
const GONE = ['ENOENT', 'ESRCH'];
const DEAD_STATES = ['Z', 'X']; // зомби уже ничего не пишет, его осталось забрать родителю
const KILL_PASSES = 20;
const KILL_PAUSE_MS = 50;

/** null — процесса больше нет; environ: null — он есть, но окружение прочитать нельзя. */
function readProcess(pid) {
  try {
    // Имя процесса в скобках может содержать что угодно, поля начинаются после последней.
    const [state, ppid] = readFileSync(`/proc/${pid}/stat`, 'latin1').split(') ').at(-1).split(' ');
    if (DEAD_STATES.includes(state)) return null;
    const uid = Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'latin1'))[1]);
    let environ = null;
    try {
      environ = readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0');
    } catch (error) {
      if (GONE.includes(error.code)) return null;
    }
    return { pid, ppid: Number(ppid), uid, environ };
  } catch (error) {
    if (GONE.includes(error.code)) return null;
    throw error;
  }
}

const hasMark = (environ, mark) => environ?.some(entry =>
  entry.startsWith(`${RUN_MARK}=`) && entry.slice(RUN_MARK.length + 1).split(',').includes(mark));

/**
 * ours — процессы прогона без текущего; unreadable — чужие по дереву процессы нашего пользователя,
 * про которые выяснить ничего нельзя. null — /proc нет.
 */
export function scan(mark) {
  let pids;
  try {
    pids = readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number);
  } catch {
    return null;
  }
  const alive = pids.map(readProcess).filter(Boolean);
  const family = new Set([process.pid]);
  for (let size = 0; size !== family.size;) {
    size = family.size;
    for (const { pid, ppid } of alive) if (family.has(ppid)) family.add(pid);
  }
  const others = alive.filter(({ pid }) => pid !== process.pid);
  const isOurs = ({ pid, environ }) => family.has(pid) || hasMark(environ, mark);
  return {
    ours: others.filter(isOurs),
    unreadable: others.filter(item => !isOurs(item) && item.environ === null && item.uid === process.getuid())
      .map(({ pid }) => pid),
  };
}

/** Сколько процессов прогона проверено и нет ли в их окружении адреса, ключа или токена. */
export function inspectEnvironment(mark) {
  const readable = (scan(mark)?.ours ?? []).filter(({ environ }) => environ?.some(Boolean));
  const clean = readable.every(({ environ }) =>
    !environ.some(entry => SECRET_ENV.some(name => entry.startsWith(`${name}=`))));
  // Проверять нечего — значит, ничего и не доказано.
  return { processes: readable.length, clean: readable.length ? clean : null };
}

/** SIGKILL всем найденным. Возвращает, сколько осталось и сколько проверить не удалось. */
export function killAll(mark, before) {
  // Несколько проходов: между чтением списка и сигналом процесс успевает породить новый.
  for (let pass = 0; ; pass += 1) {
    const found = scan(mark);
    if (!found) return { left: 0, unverified: null };
    if (!found.ours.length || pass === KILL_PASSES) {
      const unverified = found.unreadable.filter(pid => !before.includes(pid)).length;
      return { left: found.ours.length, unverified };
    }
    for (const { pid } of found.ours) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Завершился сам или сигнал запрещён: второе покажет следующий проход.
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, KILL_PAUSE_MS);
  }
}
