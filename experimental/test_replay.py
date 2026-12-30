"""Regression checks for the offline replay entry point."""

import copy
import unittest

from replay import replay, synthetic


class ReplayTests(unittest.TestCase):
    def test_deterministic_session_and_contract(self):
        session = list(synthetic())
        before = copy.deepcopy(session)
        rows = list(replay(session))
        self.assertEqual(session, before)
        self.assertEqual(rows, list(replay(iter(session))))
        self.assertEqual(len(rows), 14)
        self.assertTrue(any(r["fixed4_epoch"] for r in rows))
        self.assertFalse(any(r["aware4_epoch"] for r in rows))
        for row in rows:
            self.assertTrue(all(type(value) is int for value in row.values()))
            for mode in ("fixed4", "fixed6", "aware4"):
                if not row[mode + "_epoch"]:
                    self.assertEqual(row[mode + "_lost"], 0)

    def test_impossible_cache_count(self):
        req = next(synthetic())
        req["cached_tokens"] = req["prompt_tokens"] + 1
        with self.assertRaisesRegex(ValueError, "turn 1"):
            list(replay([req]))


if __name__ == "__main__":
    unittest.main()
