"""Самопроверка обвязки без браузера и сети: python examples/selftest/test_lib.py"""

import base64
import json
import os
import subprocess
import sys
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock
from urllib.parse import quote

LIB = Path(__file__).resolve().parents[1] / "lib"
KEY = f"ac_{'0' * 32}"
URL_V6 = "http://user:pass-word@[2001:db8::7]:8443"
SECRETS = {"ANTICAPTCHA_URL": URL_V6, "ANTICAPTCHA_KEY": KEY, "AC_EXAMPLE_TOKEN": "expected-token"}
os.environ |= SECRETS
sys.path.insert(0, str(LIB))
import harness  # noqa: E402
import proc_scan  # noqa: E402
import supervise  # noqa: E402
from canary import PROBE_KEY, canary  # noqa: E402
from redact import describe, diagnose  # noqa: E402
from report import pick  # noqa: E402


class Output(unittest.TestCase):
    def test_no_secret_form_reaches_output(self):
        forms = {
            "как есть": KEY,
            "base64": base64.b64encode(KEY.encode()).decode(),
            "base64 со сдвигом": base64.b64encode(f"x:{KEY}".encode()).decode(),
            "двойное экранирование": json.dumps(json.dumps(f'{KEY}"{URL_V6}')),
            "перенос строки": f"{KEY[:12]}\n{KEY[12:]}",
            "IPv6 со скобками": "connect [2001:db8::7]:8443",
            "IPv6 без скобок": "connect 2001:db8::7 port 8443",
            "имя, похожее на файл": "connect captcha.example.com.py:8443",
        }
        for name, text in forms.items():
            with self.subTest(name):
                report = {
                    "exception": describe(ValueError(text)), "error": text, "version": text, "extra": text,
                    "widgets": [{"type": text, "state": text, "error": text}],
                    "events": [{"name": text, "error": text}],
                }
                output = json.dumps(pick(report), ensure_ascii=False) + diagnose(text)
                self.assertIn("ValueError", output)
                for line in text.split("\n"):
                    self.assertNotIn(line, output)
                self.assertNotRegex(output, r"0{12}|2001:db8|8443")

    def test_debug_mask(self):
        cases = {
            KEY: True,
            base64.b64encode(KEY.encode()).decode(): True,
            quote(URL_V6, safe=""): True,
            "[2001:db8::7]": True,
            "2001:db8::7": True,
            "expected-token": True,
            # Описанная в README граница: такие виды маска не узнаёт.
            base64.b64encode(f"x:{KEY}".encode()).decode(): False,
            f"{KEY[:12]}\n{KEY[12:]}": False,
        }
        code = "import os; from redact import describe; print(describe(ValueError(os.environ['SAMPLE'])))"
        for sample, hidden in cases.items():
            with self.subTest(sample):
                env = os.environ | SECRETS | {
                    "AC_EXAMPLE_DEBUG": "1", "PYTHONPATH": str(LIB), "SAMPLE": f"до {sample} после",
                }
                run = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True)
                self.assertEqual(run.stdout.strip(), f"до {'***' if hidden else sample} после", run.stderr)

    def test_private_file(self):
        with supervise.workspace({}) as space:
            path = space.directory / "result.json"
            harness._write_private(path, {})
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                harness._write_private(path, {})


class Service(unittest.TestCase):
    def call(self, url, path="/api/v1/task", key=PROBE_KEY):
        request = urllib.request.Request(url + path, b"{}", {"Authorization": f"Bearer {key}"})
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(request)
        caught.exception.close()
        self.assertEqual(caught.exception.code, 401)

    def test_counter_belongs_to_instance(self):
        with canary() as first:
            self.call(first.url)
            self.assertTrue(first.called_once)
            with canary() as second:
                self.assertEqual(second.calls, {"total": 0, "expected": 0})
                self.call(second.url, key="other")
                self.assertFalse(second.called_once)
            self.assertTrue(first.called_once)


class Deadline(unittest.TestCase):
    def test_late_answer_is_not_ok(self):
        def late():
            time.sleep(0.2)
            return {"verdict": "ok"}

        self.assertEqual(harness._wait_for_verdict(late, 0.1)["verdict"], "failed")
        self.assertEqual(harness._wait_for_verdict(late, 5)["verdict"], "ok")


class Cleanup(unittest.TestCase):
    def test_children_get_no_secrets_and_die(self):
        report = {}
        with supervise.workspace(report) as space:
            mark = space.env[proc_scan.RUN_MARK].rpartition(",")[2]
            child = subprocess.Popen(["sleep", "30"], env=space.env)
            self.assertEqual(proc_scan.inspect_environment(mark), {"processes": 1, "clean": True})
            leaking = subprocess.Popen(["sleep", "30"], env=space.env | {"ANTICAPTCHA_KEY": "leak"})
            self.assertEqual(proc_scan.inspect_environment(mark), {"processes": 2, "clean": False})
        self.assertEqual([child.wait(), leaking.wait()], [-9, -9])
        self.assertEqual(report["cleanup"]["problems"], [])

    def test_directory_removed_when_kill_fails(self):
        report = {}
        with mock.patch.object(supervise, "kill_all", side_effect=PermissionError("нет прав")):
            with supervise.workspace(report) as space:
                (space.directory / "secret").touch()
        self.assertFalse(space.directory.exists())
        self.assertEqual(len(report["cleanup"]["problems"]), 1)

    def test_failed_removal_is_reported(self):
        report = {}
        with mock.patch.object(supervise.shutil, "rmtree", side_effect=PermissionError("нет прав")):
            with supervise.workspace(report) as space:
                pass
        supervise.shutil.rmtree(space.directory)
        self.assertEqual(len(report["cleanup"]["problems"]), 1)


if __name__ == "__main__":
    unittest.main()
