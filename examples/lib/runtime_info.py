"""Какие пакеты участвовали в прогоне на самом деле, двойник runtime-info.mjs."""

import platform
import re
from importlib.metadata import PackageNotFoundError, distribution

from redact import warn
from run_env import ROOT

# Здесь записаны версии, на которых примеры проверены.
DOCKERFILE = ROOT / "examples/Dockerfile"
LOCKS = (ROOT / "examples/requirements.lock", ROOT / "examples/camoufox/requirements.lock")


def _pinned(name: str) -> str | None:
    for lock in LOCKS:
        if match := re.search(rf"^{re.escape(name)}==([\w.+-]+)", lock.read_text("utf-8"), re.MULTILINE):
            return match[1]
    return None


def runtime_info(packages: tuple[str, ...]) -> dict:
    python = platform.python_version()
    expected = re.search(r"^ARG PYTHON_VERSION=(\S+)", DOCKERFILE.read_text("utf-8"), re.MULTILINE)[1]
    info = {"python": python, "pythonPinned": expected, "packages": {}}
    if python != expected:
        warn(f"ВНИМАНИЕ: Python {python}, а в Dockerfile {expected}: образ собран по другой ревизии")
    for name in packages:
        pinned = _pinned(name)
        try:
            package = distribution(name)
            version, path = package.version, str(package.locate_file(""))
        except PackageNotFoundError:
            version, path = None, None
        info["packages"][name] = {
            "version": version, "pinned": pinned, "matches": version == pinned, "path": path,
        }
        if version != pinned:
            warn(f"ВНИМАНИЕ: {name} {version}, а проверено на {pinned}")
    return info


def version_number(text: str | None) -> str | None:
    """Номер версии из строк вида «HeadlessChrome/161.0.8219.4»."""
    match = re.search(r"\d+(?:\.\d+)+[\w.-]*", text or "")
    return match[0] if match else None
