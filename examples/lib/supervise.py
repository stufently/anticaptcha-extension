"""Дочерние процессы под присмотром и уборка, двойник process.mjs.

Уборка срабатывает при ошибке, таймауте и сигналах, кроме SIGKILL самого сторожа: от него защищает
только внешняя среда (tmpfs и удаление контейнера, examples/README.md).
"""

import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from proc_scan import RUN_MARK, kill_all, scan
from redact import ExampleError, describe, forward_diagnostics, warn
from run_env import ROOT

FIXTURE_SERVER = ROOT / "tools/fixture-server.mjs"
SERVER_TIMEOUT_S = 10
TERM_GRACE_S = 2
# SIGTERM (docker stop, timeout) и SIGHUP по умолчанию убивают Python мимо finally.
STOP_SIGNALS = (signal.SIGTERM, signal.SIGHUP)
TEMP_ENV = ("TMPDIR", "TMP", "TEMP")


@dataclass
class Workspace:
    directory: Path  # временный каталог, доступный только владельцу
    env: dict[str, str]  # окружение дочерних процессов: с меткой и своим временным каталогом


def _remove_tree(directory: Path) -> str | None:
    try:
        shutil.rmtree(directory)
    except OSError as error:
        if os.path.lexists(directory):
            return f"не удалён {directory} ({type(error).__name__}), в нём может быть ключ API"
    return None


def _purge(mark: str, before: list[int], directory: Path) -> dict:
    """Каталог удаляется, даже если остановка процессов сорвалась. Все сбои — в problems."""
    cleanup = {"problems": [], "unverified": None}
    try:
        left, cleanup["unverified"] = kill_all(mark, before)
        if left:
            cleanup["problems"].append(f"не завершены процессы прогона: {left}")
    except Exception as error:
        cleanup["problems"].append(f"остановка процессов: {describe(error)}")
    finally:
        if problem := _remove_tree(directory):
            cleanup["problems"].append(problem)
    for problem in cleanup["problems"]:
        warn(f"ВНИМАНИЕ: {problem}")
    return cleanup


@contextmanager
def _stop_signals_as_exit():
    def handler(signum, frame):
        raise SystemExit(128 + signum)

    previous = {signum: signal.signal(signum, handler) for signum in STOP_SIGNALS}
    try:
        yield
    finally:
        for signum, action in previous.items():
            signal.signal(signum, action)


@contextmanager
def _uninterrupted():
    """Повторный сигнал не должен оборвать уборку на середине."""
    signals = (*STOP_SIGNALS, signal.SIGINT)
    previous = {signum: signal.signal(signum, signal.SIG_IGN) for signum in signals}
    try:
        yield
    finally:
        for signum, action in previous.items():
            signal.signal(signum, action)


@contextmanager
def workspace(report: dict):
    """Временный каталог прогона и окружение для процессов. Итог уборки — в report["cleanup"]."""
    mark = str(uuid.uuid4())
    found = scan(mark)
    before = found[1] if found else []
    # Метка внешнего прогона остаётся: если скрипт запущен из другого, тот найдёт и наши процессы.
    marks = ",".join(filter(None, (os.environ.get(RUN_MARK), mark)))
    with _stop_signals_as_exit():
        directory = Path(tempfile.mkdtemp(prefix="ac-example-"))
        try:
            # Временные профили и файлы драйверов тоже исчезнут вместе с каталогом прогона.
            temporary = directory / "tmp"
            temporary.mkdir()
            env = dict(os.environ) | dict.fromkeys(TEMP_ENV, str(temporary)) | {RUN_MARK: marks}
            if sys.platform == "linux":
                # Отчёты о сбоях и настройки браузеров — туда же. Кеш прежний: в нём сами браузеры.
                env["XDG_CACHE_HOME"] = env.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
                env.pop("XDG_CONFIG_HOME", None)
                env["HOME"] = str(temporary)
            yield Workspace(directory, env)
        finally:
            with _uninterrupted():
                report["cleanup"] = _purge(mark, before, directory)


def _stop(process: subprocess.Popen) -> None:
    process.terminate()
    try:
        process.wait(TERM_GRACE_S)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def _read_port(server: subprocess.Popen) -> int:
    # Убитый сервер закрывает stdout, поэтому readline не ждёт дольше таймера.
    timer = threading.Timer(SERVER_TIMEOUT_S, server.kill)
    timer.start()
    try:
        line = server.stdout.readline()
    finally:
        timer.cancel()
    match = re.search(r":(\d+)/\n$", line)
    if not match:
        raise ExampleError(f"Сервер фикстур упал или не сообщил порт за {SERVER_TIMEOUT_S} с")
    return int(match[1])


@contextmanager
def fixture_server(env: dict[str, str]):
    """Отдаёт порт фикстуры на 127.0.0.1."""
    server = subprocess.Popen(
        ["node", str(FIXTURE_SERVER), "0"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
        env=env,
    )
    try:
        forward_diagnostics(server.stderr)
        yield _read_port(server)
    finally:
        _stop(server)


def run_child(command: list[str], env: dict[str, str], timeout: float) -> None:
    """Внешний сторож: зависший вызов браузера прерывается вместе со всем процессом."""
    child = subprocess.Popen(
        command,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        env=env,
        start_new_session=True,  # Ctrl+C получает только сторож, порядок уборки за ним
    )
    try:
        output = forward_diagnostics(child.stdout)
        code = child.wait(timeout)
        output.join(TERM_GRACE_S)
    except subprocess.TimeoutExpired:
        raise ExampleError(f"Прогон не уложился в {timeout} с и остановлен") from None
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
    if code:
        raise ExampleError(f"Процесс с браузером завершился с кодом {code}, причина в stderr")
