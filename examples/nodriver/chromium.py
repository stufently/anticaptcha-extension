"""nodriver: Chromium без WebDriver, те же флаги через browser_args."""

import asyncio
import os
import sys
from contextlib import contextmanager
from pathlib import Path

import nodriver as uc

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from harness import RECORD_EVENTS, run_example  # noqa: E402


START_TIMEOUT_S = 30
CALL_TIMEOUT_S = 15


async def open_page(browser, url):
    tab = await browser.get("about:blank")
    await tab.send(uc.cdp.page.enable())
    await tab.send(uc.cdp.page.add_script_to_evaluate_on_new_document(RECORD_EVENTS))
    await tab.get(url)
    return tab


@contextmanager
def open_browser(setup):
    loop = uc.loop()

    def call(awaitable, timeout=CALL_TIMEOUT_S):
        return loop.run_until_complete(asyncio.wait_for(awaitable, timeout))

    browser = call(
        uc.start(
            browser_executable_path=os.environ["CHROMIUM_PATH"],
            browser_args=setup.chromium_args,
            user_data_dir=setup.profile_dir,
            headless=True,
            sandbox=False,  # только для контейнера без user namespaces
        ),
        START_TIMEOUT_S,
    )
    # Навигация уже внутри try: её ошибка тоже закрывает браузер.
    try:
        tab = call(open_page(browser, setup.chromium_url))
        _, product, *_ = call(tab.send(uc.cdp.browser.get_version()))
        # return_by_value=True в nodriver 0.50 отдаёт RemoteObject без значения.
        yield lambda expression: call(tab.evaluate(expression)), product
    finally:
        browser.stop()


run_example("nodriver/chromium", open_browser, packages=("nodriver",))
