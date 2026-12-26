import json
import shutil
import sys
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from plugin1214 import baseline  # noqa: E402


class BaselineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = ROOT / f"_tmp_baseline_test_{uuid.uuid4().hex[:8]}"
        self.tmp.mkdir(parents=True)
        self.ledger = self.tmp / "cost_ledger.jsonl"

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_jsonl(self, path, rows):
        path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

    def test_user_request_dedup_merges_pierce_and_normalizes_old_buckets(self):
        rows = [
            {"model_version": "1214", "session_id": "s1", "turn": 1,
             "task_bucket_source": "rule", "subagent_session": False,
             "task_bucket": "code", "input_tokens": 10, "cache_hit_tokens": 2},
            {"model_version": "1214", "session_id": "s1", "turn": 1,
             "task_bucket_source": "rule", "subagent_session": False,
             "task_bucket": "code", "input_tokens": 5, "cache_hit_tokens": 0},
            {"model_version": "1214", "session_id": "s1", "turn": 2,
             "task_bucket_source": "rule", "subagent_session": False,
             "task_bucket": "fact", "input_tokens": 1, "cache_hit_tokens": 0},
            {"model_version": "1214", "session_id": "legacy-session", "turn": 1,
             "task_bucket_source": "legacy", "subagent_session": False,
             "task_bucket": "code"},
            {"model_version": "1214", "session_id": "sub-session", "turn": 1,
             "task_bucket_source": "rule", "subagent_session": True,
             "task_bucket": "code"},
            {"model_version": "1017", "session_id": "old-session", "turn": 1,
             "task_bucket_source": "rule", "subagent_session": False,
             "task_bucket": "conversation"},
            {"model_version": "1214", "turn": 1,
             "task_bucket_source": "rule", "subagent_session": False,
             "task_bucket": "code"},
        ]
        self._write_jsonl(self.ledger, rows)
        self._write_jsonl(self.tmp / "session_samples.jsonl", [
            {"session_id": "s1", "turn": 1, "task_bucket": "code", "source": "session_pierce"},
            {"session_id": "s1", "turn": 3, "task_bucket": "repo", "source": "session_pierce"},
            {"session_id": "s1", "turn": 2, "task_bucket": "fact", "source": "session_pierce"},
        ])

        result = baseline.collect(self.ledger, required=3)

        self.assertEqual(result["collected"], 3)
        self.assertEqual(result["pierced_samples"], 1)
        self.assertEqual(result["sample_sources"], {"ledger": 2, "pierce": 1})
        self.assertEqual(result["model_calls"], 6)
        self.assertEqual(result["legacy_calls"], 3)
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["remaining"], 0)
        self.assertEqual(result["buckets"]["code"]["have"], 1)
        self.assertEqual(result["buckets"]["repo"]["have"], 1)
        self.assertEqual(result["buckets"]["unknown"]["have"], 1)
        self.assertNotIn("fact", result["buckets"])
        self.assertIn("generated_at", result)


if __name__ == "__main__":
    unittest.main()
