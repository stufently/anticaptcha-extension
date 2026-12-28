"""Входные переменные прогона, двойник run-env.mjs.

Адрес, ключ и эталонный токен изымаются из окружения при импорте, до запуска дочерних процессов.
"""

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
# Токен, который выдаст заглушка: по нему сверяется поле ответа. С настоящим сервисом его нет.
TOKEN_ENV = "AC_EXAMPLE_TOKEN"
SECRET_ENV = ("ANTICAPTCHA_URL", "ANTICAPTCHA_KEY", TOKEN_ENV)

SERVICE_URL, SERVICE_KEY, _token = (os.environ.pop(name, "") for name in SECRET_ENV)
EXPECTED_TOKEN = _token or None

# Каталог с chrome/ и firefox/ вместо dist/: сборку могут пересобрать во время прогона.
DIST = Path(os.environ.get("AC_EXAMPLE_DIST") or ROOT / "dist")
# Показывать чужой текст ошибок целиком. По умолчанию из него берутся только коды.
DEBUG = os.environ.get("AC_EXAMPLE_DEBUG") == "1"
