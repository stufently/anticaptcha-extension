"""Процессы прогона по /proc (только Linux), двойник proc-scan.mjs.

Свои — это потомки по дереву и все, кто унаследовал метку в окружении, даже если ушёл в другую
группу процессов.
"""

import os
import re
import signal
import time
from dataclasses import dataclass
from pathlib import Path

from run_env import SECRET_ENV

RUN_MARK = "AC_EXAMPLE_RUN"
DEAD_STATES = ("Z", "X")  # зомби уже ничего не пишет, его осталось забрать родителю
KILL_PASSES = 20
KILL_PAUSE_S = 0.05


@dataclass
class Process:
    pid: int
    ppid: int
    uid: int
    environ: list[str] | None  # None — процесс есть, но окружение прочитать нельзя


def _read(pid: int) -> Process | None:
    """None — процесса больше нет."""
    entry = Path("/proc", str(pid))
    try:
        # Имя процесса в скобках может содержать что угодно, поля начинаются после последней.
        state, ppid = (entry / "stat").read_text("latin-1").rpartition(") ")[2].split(" ")[:2]
        if state in DEAD_STATES:
            return None
        uid = re.search(r"^Uid:\s+(\d+)", (entry / "status").read_text("latin-1"), re.MULTILINE)[1]
        try:
            environ = (entry / "environ").read_text("latin-1").split("\0")
        except PermissionError:
            environ = None
    except (FileNotFoundError, ProcessLookupError):
        return None
    return Process(pid, int(ppid), int(uid), environ)


def _has_mark(process: Process, mark: str) -> bool:
    prefix = f"{RUN_MARK}="
    return any(
        mark in entry.removeprefix(prefix).split(",")
        for entry in process.environ or ()
        if entry.startswith(prefix)
    )


def scan(mark: str) -> tuple[list[Process], list[int]] | None:
    """(процессы прогона без текущего, pid наших процессов с нечитаемым окружением).

    None — /proc нет.
    """
    try:
        pids = [int(name) for name in os.listdir("/proc") if name.isdecimal()]
    except OSError:
        return None
    alive = [process for process in map(_read, pids) if process]
    family, size = {os.getpid()}, 0
    while size != len(family):
        size = len(family)
        family |= {process.pid for process in alive if process.ppid in family}
    ours, unreadable = [], []
    for process in alive:
        if process.pid == os.getpid():
            continue
        if process.pid in family or _has_mark(process, mark):
            ours.append(process)
        elif process.environ is None and process.uid == os.getuid():
            unreadable.append(process.pid)
    return ours, unreadable


def inspect_environment(mark: str) -> dict:
    """Сколько процессов прогона проверено и нет ли в их окружении адреса, ключа или токена."""
    ours, _ = scan(mark) or ([], [])
    readable = [process for process in ours if any(process.environ or ())]
    secret = tuple(f"{name}=" for name in SECRET_ENV)
    clean = not any(entry.startswith(secret) for process in readable for entry in process.environ)
    # Проверять нечего — значит, ничего и не доказано.
    return {"processes": len(readable), "clean": clean if readable else None}


def kill_all(mark: str, before: list[int]) -> tuple[int, int | None]:
    """SIGKILL всем найденным. Возвращает, сколько осталось и сколько проверить не удалось."""
    # Несколько проходов: между чтением списка и сигналом процесс успевает породить новый.
    for attempt in range(KILL_PASSES + 1):
        found = scan(mark)
        if found is None:
            return 0, None
        ours, unreadable = found
        if not ours or attempt == KILL_PASSES:
            break
        for process in ours:
            try:
                os.kill(process.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass  # завершился сам или сигнал запрещён: второе покажет следующий проход
        time.sleep(KILL_PAUSE_S)
    return len(ours), len(set(unreadable) - set(before))
