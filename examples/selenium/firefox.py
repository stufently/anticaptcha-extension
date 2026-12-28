"""Selenium + обычный Firefox: временная установка распакованной папки, подпись Mozilla не нужна.

Это же — рабочая замена Playwright, который расширения в Firefox не загружает.
"""

import os
import sys
from contextlib import contextmanager
from pathlib import Path

from selenium import webdriver
from selenium.common.exceptions import WebDriverException
from selenium.webdriver.firefox.service import Service

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from harness import FIXTURE_HOST, RECORD_EVENTS, ExtensionRejected, run_example  # noqa: E402


@contextmanager
def open_browser(setup):
    options = webdriver.FirefoxOptions()
    options.binary_location = os.environ["FIREFOX_PATH"]
    options.add_argument("-headless")
    options.enable_bidi = True  # нужен для preload-скрипта, который слушает события
    # Аналога --host-resolver-rules нет: имя ведём на loopback, порт остаётся в URL.
    options.set_preference("network.dns.localDomains", FIXTURE_HOST)
    service = Service(
        os.environ["GECKODRIVER_PATH"],
        # Временный профиль драйвер создаёт внутри каталога прогона, а не в общем /tmp.
        service_args=["--profile-root", setup.profile_dir],
    )
    driver = webdriver.Firefox(options=options, service=service)
    try:
        try:
            # permanent=False — временная установка; install_addon устарел с Selenium 4.52.
            driver.install_web_extension(setup.extension_dir, permanent=False)
        except WebDriverException:
            raise ExtensionRejected("Firefox не принял дополнение: проверьте сборку") from None
        driver.script.pin(f"() => {{ {RECORD_EVENTS} }}")
        driver.get(setup.firefox_url)
        yield (
            lambda expression: driver.execute_script(f"return {expression}"),
            driver.capabilities["browserVersion"],
        )
    finally:
        driver.quit()


run_example("selenium/firefox", open_browser, target="firefox", packages=("selenium",))
