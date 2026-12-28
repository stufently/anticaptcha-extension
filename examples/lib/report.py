"""Отчёт собирается только из полей report-fields.json, двойник report.mjs.

Поля, которых там нет, в вывод не попадают, а строки со страницы допускаются, лишь если совпали
с перечнем.
"""

import json
import re
from pathlib import Path

from redact import redact

_FIELDS = json.loads(Path(__file__).with_name("report-fields.json").read_text("utf-8"))
ENUMS, SPEC = _FIELDS["enums"], _FIELDS["report"]
MAX_ITEMS = 20
MAX_TEXT = 300
HIDDEN = "(значение не из списка)"
VERSION = re.compile(r"\d+(?:\.\d+){1,4}[\w.+-]{0,20}", re.ASCII)
NAME = re.compile(r"[\w@./+-]{1,160}", re.ASCII)


def _scalar(value, kind: str):
    if kind in ENUMS:
        return value if value in ENUMS[kind] else HIDDEN
    if kind == "bool":
        return value if isinstance(value, bool) else HIDDEN
    if kind == "count":
        return value if type(value) is int and value >= 0 else HIDDEN
    if kind == "version":
        return value if VERSION.fullmatch(str(value)) else HIDDEN
    if kind == "name":
        return redact(value) if NAME.fullmatch(str(value)) else HIDDEN
    # text — только наш: чужой сюда приходит уже через describe().
    return " ".join(redact(value).split())[:MAX_TEXT]


def pick(value, spec=SPEC):
    if value is None:
        return None
    if isinstance(spec, list):
        return [pick(item, spec[0]) for item in value[:MAX_ITEMS]] if isinstance(value, list) else HIDDEN
    if isinstance(spec, dict):
        if not isinstance(value, dict):
            return HIDDEN
        if "*" in spec:
            names = [name for name in value if NAME.fullmatch(name)][:MAX_ITEMS]
            return {name: pick(value[name], spec["*"]) for name in names}
        return {name: pick(value[name], item) for name, item in spec.items() if name in value}
    return _scalar(value, spec)


def print_report(report: dict) -> None:
    print(json.dumps(pick(report), ensure_ascii=False, indent=2), flush=True)
