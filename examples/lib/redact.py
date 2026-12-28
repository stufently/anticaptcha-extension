"""Единственный путь наружу для ошибок и вывода дочерних процессов, двойник redact.mjs.

Чужой текст не печатается: из него берутся только коды из белого списка. Маска нужна нашим
сообщениям и режиму AC_EXAMPLE_DEBUG=1. Это защита от случайной утечки, а не от намеренной.
"""

import base64
import json
import re
import sys
import threading
from urllib.parse import quote, urlsplit

from run_env import DEBUG, EXPECTED_TOKEN, SERVICE_KEY, SERVICE_URL

MASK = "***"
MAX_CODES = 5
MIN_ENCODED_LENGTH = 4  # base64 от пары символов совпал бы с обычным текстом
CODES = [
    re.compile(pattern, re.ASCII)
    for pattern in (
        r"\b[A-Z][A-Za-z]{2,40}(?:Error|Exception)\b",
        r"\bERR_[A-Z_]{3,60}\b",
        r"\b(?:EACCES|EADDRINUSE|ECONNREFUSED|ECONNRESET|EEXIST|ENOENT|ENOSPC|EPERM|EPIPE|EROFS|ETIMEDOUT)\b",
        # Место в коде. Вид «имя:число» не годится: так выглядит и адрес с портом.
        r'\b[\w-]+\.py", line \d+',
        r"\b[\w-]+\.m?js:\d+:\d+",
    )
]


class ExampleError(Exception):
    """Ошибка с нашим собственным текстом: его можно показать. Текст остальных ошибок чужой."""


def collect_secrets(url: str = "", key: str = "", token: str = "") -> list[str]:
    values = {key, key.strip(), url, url.strip(), token}
    try:
        parts = urlsplit(url.strip())
        host = parts.hostname or ""  # IPv6 — уже без скобок
        values |= {parts.netloc, parts.netloc.rpartition("@")[2], host, f"[{host}]" if ":" in host else ""}
        values |= {parts.username or "", parts.password or ""}
    except ValueError:
        pass  # некорректный адрес (например, незакрытая скобка IPv6): маскируем его целиком
    for value in [value for value in values if len(value) >= MIN_ENCODED_LENGTH]:
        values |= {
            json.dumps(value, ensure_ascii=False)[1:-1],
            quote(value, safe=""),
            base64.b64encode(value.encode()).decode(),
        }
    # Длинные раньше коротких: иначе замена имени хоста разорвёт полный адрес.
    return sorted((value for value in values if value.strip()), key=len, reverse=True)


_SECRETS = collect_secrets(SERVICE_URL, SERVICE_KEY, EXPECTED_TOKEN or "")


def redact(text) -> str:
    text = str(text)
    for secret in _SECRETS:
        text = text.replace(secret, MASK)
    return text


def diagnose(text) -> str:
    """Коды и места ошибок из чужого текста. Пустая строка — ничего знакомого нет."""
    found = dict.fromkeys(match for pattern in CODES for match in pattern.findall(str(text)))
    return " ".join(list(found)[:MAX_CODES])


def describe(error: BaseException) -> str:
    if isinstance(error, ExampleError) or DEBUG:
        return redact(error)
    codes = diagnose(f"{type(error).__name__} {error}") or type(error).__name__
    return f"{codes} (текст скрыт: AC_EXAMPLE_DEBUG=1 покажет его)"


def warn(message) -> None:
    """Только для собственных сообщений."""
    print(redact(message), file=sys.stderr, flush=True)


def forward_diagnostics(stream) -> threading.Thread:
    """Вывод дочернего процесса: коды ошибок, а целиком — только в AC_EXAMPLE_DEBUG=1."""

    def pump():
        with stream:
            for line in stream:
                text = line.rstrip("\n") if DEBUG else diagnose(line)
                if text:
                    warn(text)

    thread = threading.Thread(target=pump, daemon=True)
    thread.start()
    return thread
