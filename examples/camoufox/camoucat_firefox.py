"""Camoufox (пакет переименован в Camoucat): распакованная папка в addons, xpi не принимается."""

import sys
from contextlib import contextmanager
from pathlib import Path

from camoucat.sync_api import Camoucat

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from harness import FIXTURE_HOST, RECORD_EVENTS, run_example  # noqa: E402


@contextmanager
def open_browser(setup):
    # Временный профиль лаунчер создаёт в TMPDIR, а он уже внутри каталога прогона.
    with Camoucat(
        headless=True,
        addons=[setup.extension_dir],
        telemetry=False,  # по умолчанию лаунчер шлёт свою статистику антибот-провайдеров
        # Аналога --host-resolver-rules нет: имя ведём на loopback, порт остаётся в URL.
        firefox_user_prefs={"network.dns.localDomains": FIXTURE_HOST},
    ) as browser:
        page = browser.new_page()
        page.add_init_script(RECORD_EVENTS)
        page.goto(setup.firefox_url, wait_until="domcontentloaded")
        yield page.evaluate, browser.version


run_example("camoufox/camoucat", open_browser, target="firefox", packages=("camoucat",))
