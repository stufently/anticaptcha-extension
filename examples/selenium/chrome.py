"""Selenium + Chromium: распакованная папка и пара флагов."""

import os
import sys
from contextlib import contextmanager
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.chrome.service import Service

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from harness import RECORD_EVENTS, run_example  # noqa: E402


@contextmanager
def open_browser(setup):
    options = webdriver.ChromeOptions()
    # Без явных путей Selenium Manager скачает свой браузер и драйвер.
    options.binary_location = os.environ["CHROMIUM_PATH"]
    options.add_argument("--headless=new")
    options.add_argument("--no-sandbox")  # только для контейнера без user namespaces
    options.add_argument(f"--user-data-dir={setup.profile_dir}")
    for argument in setup.chromium_args:
        options.add_argument(argument)
    driver = webdriver.Chrome(options=options, service=Service(os.environ["CHROMEDRIVER_PATH"]))
    try:
        driver.execute_cdp_cmd("Page.addScriptToEvaluateOnNewDocument", {"source": RECORD_EVENTS})
        driver.get(setup.chromium_url)
        yield (
            lambda expression: driver.execute_script(f"return {expression}"),
            driver.capabilities["browserVersion"],
        )
    finally:
        driver.quit()


run_example("selenium/chrome", open_browser, packages=("selenium",))
