"""Счётчик запросов: стоит в конфиге load-check вместо сервиса, двойник canary.mjs."""

import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Ключ-пустышка. Порт у счётчика каждый раз новый, поэтому запрос с этим ключом на этот адрес
# может прийти, только если фон прочитал вшитый конфиг.
PROBE_KEY = f"ac_{'0' * 32}"
EXPECTED = "POST /api/v1/task"
# На 401 расширение не повторяет запрос, поэтому он обязан остаться единственным.
UNAUTHORIZED = 401


class Canary(ThreadingHTTPServer):
    """Счёт хранит экземпляр сервера: у следующего прогона он начинается с нуля."""

    def __init__(self):
        super().__init__(("127.0.0.1", 0), _Handler)
        self.calls = {"total": 0, "expected": 0}
        self._lock = threading.Lock()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_port}"

    @property
    def called_once(self) -> bool:
        return self.calls == {"total": 1, "expected": 1}

    def count(self, expected: bool) -> None:
        with self._lock:
            self.calls["total"] += 1
            self.calls["expected"] += expected


class _Handler(BaseHTTPRequestHandler):
    # Обработчиков do_* нет: здесь запрос с любым методом посчитан и получает ответ.
    def parse_request(self):
        if not super().parse_request():
            self.server.count(False)
            return False
        authorized = self.headers.get("Authorization") == f"Bearer {PROBE_KEY}"
        self.server.count(authorized and f"{self.command} {self.path}" == EXPECTED)
        # Непрочитанное тело при закрытии соединения дало бы клиенту обрыв вместо ответа.
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.send_response(UNAUTHORIZED)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")
        self.close_connection = True
        return False

    def log_message(self, format, *args):
        pass


@contextmanager
def canary():
    with Canary() as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield server
        finally:
            server.shutdown()
