import os
import shutil
import sys
import tempfile
import unittest
import uuid
from contextlib import contextmanager
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from plugin1214 import contract_verify  # noqa: E402
from plugin1214.safety import WORKSPACE  # noqa: E402
from plugin1214.seed import seed_all  # noqa: E402
from plugin1214.store import Store  # noqa: E402


@contextmanager
def _test_temp_dir(prefix="1214_contract_", **_kwargs):
    """Use inherited directory permissions; the DSH Windows sandbox rejects
    writes inside the mode-700 directories made by tempfile.TemporaryDirectory."""
    path = Path(tempfile.gettempdir()) / f"{prefix}{uuid.uuid4().hex}"
    path.mkdir()
    try:
        yield str(path)
    finally:
        shutil.rmtree(path, ignore_errors=True)


class ContractVerifyTest(unittest.TestCase):
    def setUp(self):
        tempdir_patch = mock.patch.object(contract_verify.tempfile, "TemporaryDirectory", _test_temp_dir)
        tempdir_patch.start()
        self.addCleanup(tempdir_patch.stop)
        self.tmp = WORKSPACE / f"_tmp_contract_test_{uuid.uuid4().hex[:8]}"
        self.tmp.mkdir(parents=True)
        self.store = Store(self.tmp / "test.db")

    def tearDown(self):
        self.store.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_seed_contracts_pass_in_isolated_runner(self):
        seed_all(self.store)
        report = contract_verify.run(self.store)
        self.assertEqual(report["summary"]["eligible"], 3)
        self.assertEqual(report["summary"]["passed"], 3)
        self.assertEqual(report["summary"]["failed"], 0)
        self.assertTrue(any(o.get("source") == "contract_verify"
                            for o in self.store.get_code("code-workspace-retry")["outcomes"]))

    def test_failed_contract_writes_failure_outcome(self):
        self.store.add_code({
            "id": "code-contract-fail", "title": "bad contract", "purpose": "test", "trust_level": "reviewed",
            "contract": {"entry": "f", "tests": ["assert f() == 2"]},
            "files": [{"path": "x.py", "content": "def f():\n    return 1\n"}],
        })
        report = contract_verify.run(self.store)
        item = report["results"][0]
        self.assertFalse(item["ok"])
        outcomes = self.store.get_code("code-contract-fail")["outcomes"]
        self.assertEqual(outcomes[0]["result"], "failure")
        self.assertEqual(report["summary"]["failed"], 1)

    def test_untrusted_contract_tests_are_skipped_by_default(self):
        self.store.add_code({
            "id": "code-untrusted-contract", "title": "untrusted", "purpose": "test",
            "contract": {"entry": "f", "tests": ["assert f() == 1"]},
            "files": [{"path": "x.py", "content": "def f():\n    return 1\n"}],
        })
        report = contract_verify.run(self.store)
        self.assertEqual(report["summary"]["eligible"], 0)
        self.assertIn("code-untrusted-contract", report["skipped_untrusted"])

    def test_child_process_does_not_inherit_parent_secret(self):
        self.store.add_code({
            "id": "code-contract-env", "title": "env isolation", "purpose": "test",
            "trust_level": "reviewed",
            "contract": {"entry": "probe", "tests": ["assert probe() is True"]},
            "files": [{
                "path": "env_probe.py",
                "content": (
                    "import os\n\n"
                    "def probe():\n"
                    "    return 'DSH_1214_CONTRACT_SENTINEL' not in os.environ\n"
                ),
            }],
        })
        with mock.patch.dict(os.environ, {"DSH_1214_CONTRACT_SENTINEL": "must-not-leak"}, clear=False):
            report = contract_verify.run(self.store)
        self.assertEqual(report["summary"]["eligible"], 1)
        self.assertTrue(report["results"][0]["ok"], report["results"][0])

    def test_timeout_is_recorded_as_failure_and_bounded(self):
        self.store.add_code({
            "id": "code-contract-timeout", "title": "timeout", "purpose": "test",
            "trust_level": "reviewed",
            "contract": {"entry": "spin", "tests": ["spin()"]},
            "files": [{"path": "spin.py", "content": "def spin():\n    while True:\n        pass\n"}],
        })
        report = contract_verify.run(self.store, timeout=0.01)
        item = report["results"][0]
        self.assertFalse(item["ok"])
        self.assertEqual(report["summary"]["failed"], 1)
        self.assertIn("timed out", item["details"][0]["error"].lower())
        self.assertEqual(contract_verify._bounded_timeout(0.01), 1.0)
        self.assertEqual(contract_verify._bounded_timeout(600), 30.0)
        self.assertEqual(contract_verify._bounded_timeout("invalid"), 10.0)
        self.assertEqual(contract_verify._bounded_timeout(10 ** 400), 10.0)


if __name__ == "__main__":
    unittest.main()
