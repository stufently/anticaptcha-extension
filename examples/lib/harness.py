"""Общая обвязка Python-примеров, двойник harness.mjs.

Скрипт примера запускается дважды. Первый процесс — сторож: готовит копию сборки с конфигом,
поднимает фикстуру, держит общий лимит времени и убирает за собой. Второй — он же, запущенный
сторожем: открывает браузер и ждёт результата по DOM-контракту. Синхронный вызов браузера нельзя
прервать изнутри, не сломав цикл фреймворка, а чужой процесс можно.
"""

import argparse
import json
import os
import shutil
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path

from canary import PROBE_KEY, Canary, canary
from proc_scan import RUN_MARK, inspect_environment
from redact import ExampleError, describe
from report import pick, print_report
from run_env import DIST, EXPECTED_TOKEN, SERVICE_KEY, SERVICE_URL
from runtime_info import runtime_info, version_number
from supervise import Workspace, fixture_server, run_child, workspace

LIB = Path(__file__).resolve().parent
BAKED_PATH = "config/ac-extension.config.json"
# Почему example.com: docs/CONTRACT.md §8. Запросы на настоящий example.com не уходят.
FIXTURE_HOST = "example.com"
FIXTURE = "turnstile.html"
# Фикстура отдаётся по http, а Chromium сам переводит её на https и показывает заглушку.
# Сайтам на https этот флаг не нужен.
ALLOW_HTTP = "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable"

LOAD_TIMEOUT_S = 15
SOLVE_TIMEOUT_S = 200  # больше max_wait_s расширения (180 с)
POLL_S = 0.25
# Что второго запроса не будет, доказывает только окно тишины после отказа.
QUIET_S = 3
# Запуск браузера, первая навигация и закрытие: добавка сторожа к лимиту ожидания.
OVERHEAD_S = 75
# Вердикты contract.js, которые доходят до отчёта как есть; остальные означают failed.
FINAL = ("ok", "unsupported-fixture")
# Задание второму процессу. Есть в окружении — значит, это он. Браузеру оно не достаётся.
SETUP_ENV = "AC_EXAMPLE_SETUP"
_SETUP = os.environ.pop(SETUP_ENV, None)

RECORD_EVENTS = (LIB / "record-events.js").read_text("utf-8")
CONTRACT = (LIB / "contract.js").read_text("utf-8").strip()


class ExtensionRejected(ExampleError):
    """Браузер запустился, но дополнение не принял: причина в сборке, а не в примере."""


@dataclass
class Setup:
    extension_dir: str  # распакованная копия сборки с конфигом
    profile_dir: str  # существует и пуст
    result: str  # сюда второй процесс пишет отчёт
    port: int  # порт фикстуры на 127.0.0.1
    token: str | None  # токен заглушки; None — сверять не с чем

    @property
    def chromium_url(self) -> str:
        return f"http://{FIXTURE_HOST}/{FIXTURE}"  # порт подставляет --host-resolver-rules

    @property
    def firefox_url(self) -> str:
        # Порт в URL: в Firefox имя подменяет network.dns.localDomains.
        return f"http://{FIXTURE_HOST}:{self.port}/{FIXTURE}"

    @property
    def chromium_args(self) -> list[str]:
        return [
            f"--disable-extensions-except={self.extension_dir}",
            f"--load-extension={self.extension_dir}",
            f"--host-resolver-rules=MAP {FIXTURE_HOST} 127.0.0.1:{self.port}",
            ALLOW_HTTP,
        ]


def _service_config(mode: str, canary_url: str) -> dict:
    if mode == "load-check":
        return {"api_base_url": canary_url, "api_key": PROBE_KEY}
    url, key = SERVICE_URL.strip(), SERVICE_KEY.strip()
    if not url or not key:
        raise ExampleError("Режим solve: задайте ANTICAPTCHA_URL и ANTICAPTCHA_KEY в окружении")
    # Без авто-сабмита страница не уходит с формы: виджет в injected и статус solved доживают до проверки.
    return {"api_base_url": url, "api_key": key, "auto_submit": False}


def _write_private(path: Path, value: dict) -> None:
    """Новый файл, который с первого байта доступен только владельцу."""
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as file:
        file.write(json.dumps(value).encode())


def _copy_extension(target: str, tmp: Path, config: dict) -> Path:
    source, extension = DIST / target, tmp / "extension"
    if not (source / "manifest.json").is_file():
        raise ExampleError(f"Нет сборки {target}: сначала npm run build")
    # Исходный конфиг, в котором бывает настоящий ключ, не копируем вовсе.
    shutil.copytree(source, extension, ignore=shutil.ignore_patterns(Path(BAKED_PATH).name))
    _write_private(extension / BAKED_PATH, config)
    return extension


def _wait_for_verdict(read_page, timeout: float) -> dict:
    deadline = time.monotonic() + timeout
    while True:
        last = read_page()
        # Срок сверяем после чтения: зависший вызов прерывает сторож, а опоздавший ответ — не успех.
        if time.monotonic() >= deadline:
            return last | {"verdict": "failed", "exception": f"Нет вердикта за {timeout} с"}
        if last["verdict"] != "pending":
            return last
        time.sleep(POLL_S)


def _observe(open_browser, setup: Setup, mode: str) -> dict:
    with open_browser(setup) as (evaluate, browser):
        report = {"runtime": {"browser": version_number(browser)}}
        report["environment"] = inspect_environment(os.environ[RUN_MARK].rpartition(",")[2])
        if report["environment"]["clean"] is False:
            raise ExampleError("Адрес, ключ или токен попали в окружение процессов")
        expression = f"({CONTRACT})({json.dumps(mode)}, {json.dumps(setup.token)})"

        def read_page() -> dict:
            return json.loads(evaluate(expression))

        report |= _wait_for_verdict(read_page, SOLVE_TIMEOUT_S if mode == "solve" else LOAD_TIMEOUT_S)
        if mode == "load-check" and report["verdict"] == "ok":
            time.sleep(QUIET_S)
            report |= read_page()  # за время тишины страница могла измениться
        return report


def _drive_browser(open_browser, mode: str, setup: Setup) -> None:
    """Второй процесс. Прочие исключения не ловит: коды из трассировки печатает сторож."""
    try:
        report = _observe(open_browser, setup, mode)
    except ExampleError as error:
        report = {"verdict": "failed", "exception": describe(error)}
        if isinstance(error, ExtensionRejected):
            report["installed"] = False
    # В файл, как и в вывод, попадают только поля из белого списка.
    _write_private(Path(setup.result), pick(report))


def _supervise(report: dict, target: str, space: Workspace, service: Canary) -> None:
    mode, tmp = report["mode"], space.directory
    extension = _copy_extension(target, tmp, _service_config(mode, service.url))
    (tmp / "profile").mkdir()
    with fixture_server(space.env) as port:
        setup = Setup(str(extension), str(tmp / "profile"), str(tmp / "result.json"), port, EXPECTED_TOKEN)
        limit = (SOLVE_TIMEOUT_S if mode == "solve" else LOAD_TIMEOUT_S + QUIET_S) + OVERHEAD_S
        run_child([sys.executable, *sys.argv], space.env | {SETUP_ENV: json.dumps(asdict(setup))}, limit)
    observed = json.loads(Path(setup.result).read_text("utf-8"))
    report["runtime"] |= observed.pop("runtime", {})
    report |= observed
    manifest = json.loads((extension / "manifest.json").read_text("utf-8"))
    if report["verdict"] == "ok" and report["version"] != manifest["version"]:
        report["verdict"] = "failed"
    if mode == "load-check":
        report["serviceCalls"] = service.calls
        if report["verdict"] == "ok" and not service.called_once:
            report["verdict"] = "failed"


def run_example(name: str, open_browser, target: str = "chrome", packages: tuple[str, ...] = ()) -> None:
    """open_browser(setup) — контекстный менеджер: открывает страницу и отдаёт пару
    (evaluate(expression), версия браузера)."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["load-check", "solve"], default="load-check")
    mode = parser.parse_args().mode
    if _SETUP is not None:
        _drive_browser(open_browser, mode, Setup(**json.loads(_SETUP)))
        return

    report = {"example": name, "mode": mode, "verdict": "failed"}
    try:
        report["runtime"] = runtime_info(packages)
        with canary() as service, workspace(report) as space:
            _supervise(report, target, space, service)
    except Exception as error:
        report |= {"verdict": "failed", "exception": describe(error)}
    if report["verdict"] not in FINAL or report.get("cleanup", {}).get("problems"):
        report["verdict"] = "failed"
    print_report(report)
    sys.exit(0 if report["verdict"] == "ok" else 1)
