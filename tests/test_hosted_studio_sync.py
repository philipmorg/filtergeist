import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import sync_review_mcp, sync_studio


class HostedStudioSyncTests(unittest.TestCase):
    def test_collect_items_reads_cycle_json(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            fake_root = Path(td) / "repo"
            out_dir = fake_root / "out" / "demo"
            out_dir.mkdir(parents=True)
            cycle = {
                "candidates": [
                    {
                        "canonical_url": "https://example.com/post-1",
                        "title": "Post One",
                        "author": "Alice",
                        "selected": True,
                        "final_score": 0.92,
                        "spine": {"category": "agents", "thesis": "Clear thesis", "best_quotes": ["Quote 1"]},
                    }
                ]
            }
            (out_dir / "cycle-2026-12-01.json").write_text(json.dumps(cycle), encoding="utf-8")
            with patch.object(sync_review_mcp, "REPO_ROOT", fake_root):
                items = sync_review_mcp.collect_items("demo", "2026-12-01", "https://feeds.example.org")
            self.assertEqual(len(items), 1)
            self.assertEqual(items[0]["title"], "Post One")
            self.assertEqual(items[0]["kind"], "article")

    def test_sync_studio_compiles_cleanly(self) -> None:
        self.assertTrue(callable(sync_studio.push_studio))
        self.assertTrue(callable(sync_studio.pull_studio))


if __name__ == "__main__":
    unittest.main()
