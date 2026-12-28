"""Unit tests for the standalone Adaptive Context Mode middleware package."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

MW_PARENT = Path(__file__).resolve().parent.parent
if str(MW_PARENT) not in sys.path:
    sys.path.insert(0, str(MW_PARENT))

from middleware import (  # noqa: E402
    ContextMiddleware,
    ContractViolation,
    MiddlewareConfig,
    extract_failed_receipt,
    verify_transform_contract,
)


def _pytest_fail_output(n_fail: int = 8) -> str:
    lines = [
        "Exit code 1",
        "============================= test session starts ==============================",
        f"collected {n_fail + 20} items",
        "=================================== FAILURES ===================================",
    ]
    for i in range(n_fail):
        lines.append(f"_________________________________ test_case_{i} _________________________________")
        lines.append(f"    def test_case_{i}():")
        lines.append(f">       assert f({i}) == {i + 50}")
        lines.append(f"E       AssertionError: assert {i} == {i + 50}")
        lines.append(f"pkg/test_mod.py:{100 + i}: AssertionError")
        lines.append("    " + "extra context trace line " * 20)
    lines.append("=========================== short test summary info ============================")
    for i in range(n_fail):
        lines.append(f"FAILED pkg/test_mod.py::test_case_{i} - AssertionError: assert {i} == {i + 50}")
    lines.append(f"========================= {n_fail} failed, 20 passed in 2.41s =========================")
    return "\n".join(lines)


def _make_turn_pair(uid: str, name: str, inp: dict, result_text: str, is_error: bool = False) -> list[dict]:
    return [
        {"role": "assistant", "content": [{"type": "tool_use", "id": uid, "name": name, "input": inp}]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": uid, "content": result_text, "is_error": is_error}]},
    ]


def _make_body(messages: list[dict]) -> dict:
    return {
        "model": "gpt-6.1-terra",
        "system": "sys prompt",
        "tools": [{"name": "Bash", "description": "run", "input_schema": {"type": "object"}}],
        "max_tokens": 2048,
        "stream": True,
        "messages": messages,
    }


class TestFailedReceipt(unittest.TestCase):
    def test_extracts_pytest_and_persists_evidence(self) -> None:
        raw = _pytest_fail_output(8)
        with tempfile.TemporaryDirectory() as tmp:
            out, meta = extract_failed_receipt(
                raw,
                tool_use_id="call_err_1",
                command="pytest pkg/test_mod.py",
                evidence_dir=tmp,
            )
            self.assertIsNotNone(out)
            assert out is not None
            self.assertLess(len(out.encode("utf-8")), len(raw.encode("utf-8")) * 0.6)
            self.assertIn("exit=1", out)
            self.assertIn("8 failed, 20 passed", out)
            for i in range(8):
                self.assertIn(f"FAILED pkg/test_mod.py::test_case_{i}", out)
            ev = Path(meta["evidence_path"])
            self.assertTrue(ev.is_file())
            self.assertEqual(ev.read_text(encoding="utf-8"), raw)

    def test_passthrough_for_unrecognized_and_small_errors(self) -> None:
        small, meta = extract_failed_receipt("Exit code 1\nboom", tool_use_id="c1", command="x")
        self.assertIsNone(small)
        self.assertEqual(meta["reason"], "below-min-bytes")

        noise = ("ERROR 2026-12-28 service timeout on host-a\n" * 160)
        out, meta2 = extract_failed_receipt(noise, tool_use_id="c2", command="run-svc")
        self.assertIsNone(out)
        self.assertEqual(meta2["reason"], "unrecognized-error-format")

    def test_evidence_persist_failure_fails_open(self) -> None:
        raw = _pytest_fail_output(8)
        with tempfile.NamedTemporaryFile() as blocker:
            out, meta = extract_failed_receipt(
                raw,
                tool_use_id="c3",
                command="pytest",
                evidence_dir=blocker.name,  # file instead of dir -> mkdir fails
            )
            self.assertIsNone(out)
            self.assertEqual(meta["reason"], "evidence-persist-failed")

    def test_repeated_traceback_dedup(self) -> None:
        tb = (
            "Traceback (most recent call last):\n"
            '  File "a.py", line 10, in f\n    g()\n'
            '  File "b.py", line 20, in g\n    raise ValueError("bad")\n'
            "ValueError: bad\n" + ("  detail line\n" * 100)
        )
        raw = "Exit code 1\n" + "\n".join([tb.replace("0x1", f"0x{i}") for i in range(4)])
        out, meta = extract_failed_receipt(raw, tool_use_id="c4", command="python run.py")
        self.assertIsNotNone(out)
        assert out is not None
        self.assertEqual(meta["kind"], "repeated-traceback")
        self.assertIn("repeated 4x", out)


class TestObservationMaskingAndContract(unittest.TestCase):
    def _long_read_body(self, n_reads: int = 8, size_each: int = 7000) -> dict:
        msgs: list[dict] = [{"role": "user", "content": "Fix bug in repo"}]
        for i in range(n_reads):
            msgs.extend(
                _make_turn_pair(
                    f"call_r_{i}",
                    "Read",
                    {"file_path": f"pkg/mod_{i}.py", "offset": 1, "limit": 120},
                    f"# mod_{i}\n" + ("x = 1234567890\n" * (size_each // 15)),
                )
            )
        return _make_body(msgs)

    def test_protects_recent_window_unresolved_error_and_latest_test(self) -> None:
        msgs: list[dict] = [{"role": "user", "content": "Fix failing test"}]
        # Old superseded test log (turn 1) -> eligible
        msgs.extend(_make_turn_pair("t_old", "Bash", {"command": "pytest test_a.py"}, _pytest_fail_output(10), is_error=True))
        # Old read before edit (turn 2) -> eligible (pre_edit_source)
        msgs.extend(_make_turn_pair("r_pre", "Read", {"file_path": "pkg/a.py", "offset": 1, "limit": 100}, "a = 1\n" * 1500))
        # Unresolved latest error (turn 3) -> protected if no newer test/edit, wait we add edit below
        msgs.extend(_make_turn_pair("e_1", "Edit", {"file_path": "pkg/a.py", "old_string": "a", "new_string": "b"}, "updated"))
        # Newest test run (turn 4) -> protected
        msgs.extend(_make_turn_pair("t_new", "Bash", {"command": "pytest test_a.py"}, "20 passed in 0.5s\n" + ("ok\n" * 800), is_error=False))
        # Dynamic non-test Bash with NO evidence_dir (turn 5) -> protected!
        msgs.extend(_make_turn_pair("b_dyn", "Bash", {"command": "python custom_probe.py"}, "val=1\n" * 1000))
        # Fill recent window (W=2) so turns 1..5 are outside recent window
        msgs.extend(_make_turn_pair("r_rec1", "Read", {"file_path": "pkg/b.py"}, "b = 2\n" * 600))
        msgs.extend(_make_turn_pair("r_rec2", "Read", {"file_path": "pkg/c.py"}, "c = 3\n" * 600))

        cfg = MiddlewareConfig(
            enabled=True,
            failed_receipt_enabled=False,
            masking_mode="fixed",
            keep_last_turns=2,
            trigger_stale_bytes=4096,
            min_item_bytes=1024,
            min_epoch_interval=1,
            evidence_dir=None,
        )
        mw = ContextMiddleware(cfg)
        res = mw.process_request(_make_body(msgs), turn=8)
        self.assertTrue(res.audit["masking"]["epoch_triggered"])
        masked = set(res.audit["masking"]["newly_masked_ids"])
        self.assertIn("t_old", masked)
        self.assertIn("r_pre", masked)
        self.assertNotIn("t_new", masked)
        self.assertNotIn("b_dyn", masked)
        self.assertNotIn("r_rec1", masked)
        self.assertNotIn("r_rec2", masked)

    def test_cache_aware_blocks_low_gain_at_high_ratio_and_keeps_idempotency(self) -> None:
        body = self._long_read_body(n_reads=10, size_each=6000)
        # Turn 25 at 50x cache ratio with high retained prefix should be conservative vs low ratio.
        cfg_1x = MiddlewareConfig(
            enabled=True, failed_receipt_enabled=False, masking_mode="cache_aware",
            keep_last_turns=4, trigger_stale_bytes=16384, p_input_cny_per_m=2.0, p_hit_cny_per_m=2.0,
        )
        cfg_50x = MiddlewareConfig(
            enabled=True, failed_receipt_enabled=False, masking_mode="cache_aware",
            keep_last_turns=4, trigger_stale_bytes=16384, p_input_cny_per_m=2.0, p_hit_cny_per_m=0.04,
            max_turns_budget=14,
        )
        r1 = ContextMiddleware(cfg_1x).process_request(body, turn=10)
        r50 = ContextMiddleware(cfg_50x).process_request(body, turn=10)
        self.assertTrue(r1.audit["masking"]["epoch_triggered"])
        self.assertFalse(r50.audit["masking"]["epoch_triggered"])
        self.assertEqual(r50.audit["masking"]["reason"], "cache-gain-below-margin")

        # Idempotency: re-running same request with mw1 keeps exact placeholders identically.
        mw1 = ContextMiddleware(cfg_1x)
        first = mw1.process_request(body, turn=10)
        second = mw1.process_request(body, turn=11)
        self.assertEqual(first.body, second.body)
        self.assertFalse(second.audit["masking"]["epoch_triggered"])

    def test_failed_receipt_idempotent_across_turns(self) -> None:
        raw = _pytest_fail_output(8)
        msgs = [{"role": "user", "content": "debug"}] + _make_turn_pair("err1", "Bash", {"command": "pytest"}, raw, is_error=True)
        body = _make_body(msgs)
        mw = ContextMiddleware(MiddlewareConfig(enabled=True, failed_receipt_enabled=True, masking_mode="off"))
        r1 = mw.process_request(body, turn=2)
        r2 = mw.process_request(body, turn=3)
        self.assertEqual(r1.body, r2.body)
        self.assertTrue(r2.audit["per_id_transforms"][0]["from_cache"])

    def test_contract_rejects_undeclared_or_error_flag_change(self) -> None:
        body = _make_body(_make_turn_pair("c1", "Bash", {"command": "ls"}, "hello", is_error=True))
        bad = _make_body(_make_turn_pair("c1", "Bash", {"command": "ls"}, "hello", is_error=False))
        with self.assertRaises(ContractViolation):
            verify_transform_contract(body, bad, {"per_id_transforms": []})

        bad2 = _make_body(_make_turn_pair("c1", "Bash", {"command": "ls"}, "mutated", is_error=True))
        with self.assertRaises(ContractViolation):
            verify_transform_contract(body, bad2, {"per_id_transforms": []})


if __name__ == "__main__":
    unittest.main()
