"""Cache-aware epoch-based historical observation masking for Anthropic Messages.

Inspired by The Complexity Trap (simple observation masking vs LLM summarization),
extended with explicit KV/Prefix Cache invalidation accounting so masking batches
only trigger when expected cache-read savings exceed prefix-rebuild + readback costs.

All decisions use strictly online signals available at the current turn (zero peeking
at future trajectory length or ground-truth patches).
"""

from __future__ import annotations

import hashlib
import os
import re
from dataclasses import dataclass
from pathlib import Path

from .config import MiddlewareConfig

_TEST_CMD_MARKERS = (
    "pytest", "py.test", "run-tests", "run_tests", "unittest", "nosetests",
    "vitest", "jest", "mocha", "node --test", "go test", "cargo test", "ctest", "rspec",
)
_PASS_SUMMARY_RE = re.compile(r"\b(\d+)\s+passed\b(?!.*\b(?:failed|error)\b)", re.IGNORECASE)


def _utf8_len(s: str) -> int:
    return len(s.encode("utf-8"))


def _is_test_command(cmd: str) -> bool:
    low = cmd.lower().strip()
    if not low:
        return False
    first = low.split()[0]
    if first in ("cat", "sed", "head", "tail", "grep", "wc", "git", "echo"):
        return False
    return any(m in low for m in _TEST_CMD_MARKERS)


def _norm_path(path: str | None) -> str | None:
    if not path:
        return None
    return os.path.normpath(path)


def _tool_result_text(block: dict) -> tuple[str, str]:
    """Return (text, format_kind) where format_kind is 'str' or 'blocks'."""
    content = block.get("content")
    if isinstance(content, str):
        return content, "str"
    if isinstance(content, list):
        parts = [
            x.get("text", "")
            for x in content
            if isinstance(x, dict) and x.get("type") == "text"
        ]
        if len(parts) == len(content):
            return "\n".join(parts), "blocks"
    return "", "other"


def _set_tool_result_text(block: dict, text: str, fmt: str) -> dict:
    out = dict(block)
    if fmt == "str":
        out["content"] = text
    elif fmt == "blocks":
        out["content"] = [{"type": "text", "text": text}]
    return out


def _persist_dynamic_evidence(evidence_dir: str | None, uid: str, raw: str) -> str | None:
    if not evidence_dir:
        return None
    try:
        ev_root = Path(evidence_dir)
        ev_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        safe = re.sub(r"[^A-Za-z0-9_-]", "", uid)[:24] or "obs"
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]
        target = ev_root / f"obs-{safe}-{digest}.log"
        if not target.exists():
            target.write_text(raw, encoding="utf-8")
            os.chmod(target, 0o600)
        if target.is_file() and target.stat().st_size == _utf8_len(raw):
            return str(target)
    except OSError:
        return None
    return None


@dataclass
class _Candidate:
    uid: str
    msg_idx: int
    block_idx: int
    turn_idx: int
    tool_name: str
    category: str  # "superseded_test" | "pre_edit_source" | "historical_read" | "historical_grep" | "historical_output"
    priority: int
    raw_bytes: int
    placeholder: str
    placeholder_bytes: int
    net_saved_bytes: int
    is_non_superseded_source: bool
    fmt: str
    raw_text: str


class ObservationMasker:
    """Session-scoped epoch-based observation masker with immutable masked placeholders."""

    def __init__(self, cfg: MiddlewareConfig) -> None:
        self.cfg = cfg
        # Once a tool_use_id is masked, store its exact placeholder forever (idempotent stability).
        self._masked: dict[str, str] = {}
        self._last_mask_turn: int = 0
        self._epoch_count: int = 0

    def _estimate_remaining_turns(self, turn: int, has_recent_pass: bool) -> int:
        # Strictly online conservative horizon (never peeks at future trajectory).
        left = max(1, self.cfg.max_turns_budget - turn)
        base = max(2, min(12, turn))
        est = min(left, base)
        if has_recent_pass:
            est = max(1, est // 2)
        return est

    def _build_placeholder(
        self,
        *,
        uid: str,
        tool_name: str,
        inp: dict,
        category: str,
        raw_bytes: int,
        is_error: bool,
        evidence_path: str | None = None,
    ) -> str:
        if tool_name == "Read":
            fp = inp.get("file_path") or inp.get("path") or ""
            off = inp.get("offset")
            lim = inp.get("limit")
            rng = f" offset={off} limit={lim}" if off is not None or lim is not None else " (full)"
            tag = "stale pre-edit snapshot" if category == "pre_edit_source" else "archived historical read"
            return (
                f"[Masked {tag}: Read {fp}{rng} ({raw_bytes} B); "
                f"re-read with Read(file_path, offset, limit) if needed]"
            )
        if tool_name == "Grep":
            pat = str(inp.get("pattern") or "")[:60]
            path = str(inp.get("path") or ".")[:60]
            return f"[Masked historical search: Grep pattern={pat!r} path={path!r} ({raw_bytes} B); re-run Grep if needed]"
        if tool_name == "Bash":
            cmd = " ".join(str(inp.get("command") or "").split())[:80]
            status = "error" if is_error else "ok"
            if category == "superseded_test":
                ev = f"; raw={evidence_path}" if evidence_path else ""
                return f"[Masked superseded test log: `{cmd}` ({status}, {raw_bytes} B){ev}; superseded by later test run]"
            if evidence_path:
                return f"[Masked historical Bash output: `{cmd}` ({status}, {raw_bytes} B); full output at {evidence_path} via Read/Grep]"
        return f"[Masked historical {tool_name} output ({raw_bytes} B); re-run if needed]"

    def apply(self, messages: list[dict], *, turn: int) -> tuple[list[dict], dict]:
        """Re-apply existing immutable masks and decide whether to open a new mask epoch."""
        if self.cfg.masking_mode == "off":
            return messages, {"enabled": False, "epoch_triggered": False, "reason": "masking-off"}

        # First pass: index every tool_use, its turn number, edits, and test executions.
        tool_uses: dict[str, dict] = {}
        msg_turn: list[int] = []
        turn_counter = 0
        latest_edit_by_path: dict[str, int] = {}
        test_turns: list[tuple[int, str, bool]] = []  # (turn_idx, uid, is_error)
        recent_read_paths: set[str] = set()
        latest_error_uid: str | None = None
        latest_error_turn: int = -1
        latest_test_uid: str | None = None
        latest_test_turn: int = -1
        has_recent_pass = False

        # Identify which messages carry tool_result blocks (these mark tool-bearing turns).
        tool_result_msg_indices: list[int] = []
        for idx, msg in enumerate(messages):
            content = msg.get("content")
            if msg.get("role") == "user" and isinstance(content, list):
                if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
                    tool_result_msg_indices.append(idx)
                    turn_counter += 1
            msg_turn.append(turn_counter)
            if isinstance(content, list):
                for b in content:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "tool_use":
                        uid = b.get("id")
                        if uid:
                            inp = b.get("input") if isinstance(b.get("input"), dict) else {}
                            name = str(b.get("name") or "")
                            tool_uses[uid] = {"name": name, "input": inp, "turn_idx": turn_counter + 1}

        total_tool_turns = len(tool_result_msg_indices)
        protected_turn_floor = max(0, total_tool_turns - self.cfg.keep_last_turns)

        # Scan tool_results to locate edits, test runs, active paths, and unresolved errors.
        for idx in tool_result_msg_indices:
            t_idx = msg_turn[idx]
            for b in messages[idx].get("content", []):
                if not isinstance(b, dict) or b.get("type") != "tool_result":
                    continue
                uid = str(b.get("tool_use_id") or "")
                meta = tool_uses.get(uid, {})
                name = meta.get("name", "")
                inp = meta.get("input", {})
                is_err = bool(b.get("is_error", False))
                raw_text, _ = _tool_result_text(b)

                if name in ("Edit", "Write") and not is_err:
                    p = _norm_path(inp.get("file_path") or inp.get("path"))
                    if p:
                        latest_edit_by_path[p] = max(latest_edit_by_path.get(p, -1), t_idx)
                        if t_idx > protected_turn_floor:
                            recent_read_paths.add(p)
                elif name == "Read" and t_idx > protected_turn_floor:
                    p = _norm_path(inp.get("file_path") or inp.get("path"))
                    if p:
                        recent_read_paths.add(p)
                elif name == "Bash" and _is_test_command(str(inp.get("command") or "")):
                    test_turns.append((t_idx, uid, is_err))
                    if t_idx >= latest_test_turn:
                        latest_test_turn = t_idx
                        latest_test_uid = uid
                    if t_idx > protected_turn_floor and not is_err and _PASS_SUMMARY_RE.search(raw_text):
                        has_recent_pass = True

                if is_err and t_idx >= latest_error_turn:
                    latest_error_turn = t_idx
                    latest_error_uid = uid

        # Check if latest error is unresolved (no newer test run or edit after it).
        latest_edit_turn = max(latest_edit_by_path.values(), default=-1)
        protect_latest_error_uid = (
            latest_error_uid
            if latest_error_uid is not None and latest_error_turn >= max(latest_test_turn, latest_edit_turn)
            else None
        )

        # Always re-apply ALREADY masked placeholders immutably first.
        reapplied_ids: list[str] = []
        new_messages = list(messages)
        copied_msgs: set[int] = set()

        def ensure_msg_copy(mi: int) -> dict:
            if mi not in copied_msgs:
                m = dict(new_messages[mi])
                m["content"] = list(m["content"])
                new_messages[mi] = m
                copied_msgs.add(mi)
            return new_messages[mi]

        for idx in tool_result_msg_indices:
            for bidx, b in enumerate(messages[idx].get("content", [])):
                if not isinstance(b, dict) or b.get("type") != "tool_result":
                    continue
                uid = str(b.get("tool_use_id") or "")
                if uid in self._masked:
                    _, fmt = _tool_result_text(b)
                    if fmt in ("str", "blocks"):
                        ensure_msg_copy(idx)["content"][bidx] = _set_tool_result_text(b, self._masked[uid], fmt)
                        reapplied_ids.append(uid)

        # Gather newly eligible candidates outside the protected recent window.
        candidates: list[_Candidate] = []
        for idx in tool_result_msg_indices:
            t_idx = msg_turn[idx]
            if t_idx > protected_turn_floor:
                continue
            for bidx, b in enumerate(messages[idx].get("content", [])):
                if not isinstance(b, dict) or b.get("type") != "tool_result":
                    continue
                uid = str(b.get("tool_use_id") or "")
                if not uid or uid in self._masked:
                    continue
                if uid == latest_test_uid or uid == protect_latest_error_uid:
                    continue
                raw_text, fmt = _tool_result_text(b)
                if fmt not in ("str", "blocks"):
                    continue
                raw_bytes = _utf8_len(raw_text)
                if raw_bytes < self.cfg.min_item_bytes:
                    continue
                meta = tool_uses.get(uid, {})
                name = meta.get("name", "")
                inp = meta.get("input", {})
                is_err = bool(b.get("is_error", False))

                category: str | None = None
                priority = 99
                ev_path: str | None = None
                non_superseded_source = False

                if name == "Bash" and _is_test_command(str(inp.get("command") or "")):
                    # Superseded only when a strictly newer test run exists.
                    if latest_test_turn > t_idx:
                        category = "superseded_test"
                        priority = 1
                        ev_path = _persist_dynamic_evidence(self.cfg.evidence_dir, uid, raw_text)
                elif name == "Read":
                    p = _norm_path(inp.get("file_path") or inp.get("path"))
                    if p and latest_edit_by_path.get(p, -1) > t_idx:
                        category = "pre_edit_source"
                        priority = 2
                    elif p and p not in recent_read_paths:
                        category = "historical_read"
                        priority = 3
                        non_superseded_source = True
                elif name == "Grep":
                    category = "historical_grep"
                    priority = 3
                elif name == "Bash":
                    # Dynamic non-test output: ONLY mask when raw evidence is reliably persisted.
                    ev_path = _persist_dynamic_evidence(self.cfg.evidence_dir, uid, raw_text)
                    if ev_path is not None:
                        category = "historical_output"
                        priority = 4

                if category is None:
                    continue

                ph = self._build_placeholder(
                    uid=uid,
                    tool_name=name,
                    inp=inp,
                    category=category,
                    raw_bytes=raw_bytes,
                    is_error=is_err,
                    evidence_path=ev_path,
                )
                ph_bytes = _utf8_len(ph)
                net_saved = raw_bytes - ph_bytes
                if net_saved <= 256:
                    continue
                candidates.append(
                    _Candidate(
                        uid=uid,
                        msg_idx=idx,
                        block_idx=bidx,
                        turn_idx=t_idx,
                        tool_name=name,
                        category=category,
                        priority=priority,
                        raw_bytes=raw_bytes,
                        placeholder=ph,
                        placeholder_bytes=ph_bytes,
                        net_saved_bytes=net_saved,
                        is_non_superseded_source=non_superseded_source,
                        fmt=fmt,
                        raw_text=raw_text,
                    )
                )

        candidates.sort(key=lambda c: (c.priority, c.msg_idx, c.block_idx))
        total_stale_bytes = sum(c.net_saved_bytes for c in candidates)
        turns_since_last = turn - self._last_mask_turn

        audit: dict = {
            "enabled": True,
            "mode": self.cfg.masking_mode,
            "turn": turn,
            "total_tool_turns": total_tool_turns,
            "protected_turn_floor": protected_turn_floor,
            "reapplied_count": len(reapplied_ids),
            "reapplied_ids": reapplied_ids,
            "eligible_count": len(candidates),
            "eligible_net_saved_bytes": total_stale_bytes,
            "turns_since_last_epoch": turns_since_last,
            "epoch_triggered": False,
            "newly_masked_ids": [],
            "first_changed_msg_idx": None,
            "invalidated_prefix_tokens_L": 0.0,
            "net_saved_tokens_S": 0.0,
            "estimated_remaining_turns_R": 0,
            "readback_cost_cny": 0.0,
            "estimated_gain_cny": 0.0,
            "reason": "no-candidates",
        }

        if not candidates:
            return new_messages, audit
        if total_stale_bytes < self.cfg.trigger_stale_bytes:
            audit["reason"] = "below-stale-threshold"
            return new_messages, audit
        if self._epoch_count > 0 and turns_since_last < self.cfg.min_epoch_interval:
            audit["reason"] = "min-epoch-interval"
            return new_messages, audit

        # Compute exact invalidated prefix length L over messages [first_changed .. prev_turn]
        # AFTER applying the candidate masks (using current history already sent before this turn).
        first_changed = min(c.msg_idx for c in candidates)
        bpt = max(1.0, self.cfg.bytes_per_token)
        S = total_stale_bytes / bpt
        prev_end = len(new_messages) - 1  # Exclude current newest user message (not yet in KV cache).
        cand_map = {(c.msg_idx, c.block_idx): c for c in candidates}
        retained_bytes_after = 0
        for mi in range(first_changed, max(first_changed, prev_end)):
            m = new_messages[mi]
            c = m.get("content")
            if isinstance(c, str):
                retained_bytes_after += _utf8_len(c)
            elif isinstance(c, list):
                for bi, blk in enumerate(c):
                    cand = cand_map.get((mi, bi))
                    if cand is not None:
                        retained_bytes_after += cand.placeholder_bytes
                    else:
                        txt, _ = _tool_result_text(blk) if blk.get("type") == "tool_result" else ("", "other")
                        retained_bytes_after += _utf8_len(txt) if txt else _utf8_len(str(blk))
        L = retained_bytes_after / bpt
        R = self._estimate_remaining_turns(turn, has_recent_pass)
        p_in = self.cfg.p_input_cny_per_m / 1_000_000.0
        p_hit = self.cfg.p_hit_cny_per_m / 1_000_000.0
        src_saved_tok = sum(c.net_saved_bytes for c in candidates if c.is_non_superseded_source) / bpt
        c_readback = self.cfg.readback_risk * src_saved_tok * p_in
        rebuild_cost = L * max(0.0, p_in - p_hit)
        savings = S * R * p_hit
        gain = savings - rebuild_cost - c_readback
        margin = self.cfg.min_gain_margin_ratio * rebuild_cost

        audit.update({
            "first_changed_msg_idx": first_changed,
            "net_saved_tokens_S": round(S, 2),
            "invalidated_prefix_tokens_L": round(L, 2),
            "estimated_remaining_turns_R": R,
            "p_input_cny_per_m": self.cfg.p_input_cny_per_m,
            "p_hit_cny_per_m": self.cfg.p_hit_cny_per_m,
            "savings_cny": round(savings, 9),
            "rebuild_cost_cny": round(rebuild_cost, 9),
            "readback_cost_cny": round(c_readback, 9),
            "estimated_gain_cny": round(gain, 9),
            "gain_margin_cny": round(margin, 9),
        })

        if self.cfg.masking_mode == "cache_aware" and gain <= margin:
            audit["reason"] = "cache-gain-below-margin"
            return new_messages, audit

        # Commit epoch atomically: record immutable placeholders and mutate only selected blocks.
        self._last_mask_turn = turn
        self._epoch_count += 1
        newly_masked: list[dict] = []
        for cand in candidates:
            self._masked[cand.uid] = cand.placeholder
            blk = messages[cand.msg_idx]["content"][cand.block_idx]
            ensure_msg_copy(cand.msg_idx)["content"][cand.block_idx] = _set_tool_result_text(
                blk, cand.placeholder, cand.fmt
            )
            newly_masked.append({
                "tool_use_id": cand.uid,
                "tool_name": cand.tool_name,
                "category": cand.category,
                "raw_bytes": cand.raw_bytes,
                "out_bytes": cand.placeholder_bytes,
                "net_saved_bytes": cand.net_saved_bytes,
            })

        audit.update({
            "epoch_triggered": True,
            "epoch_number": self._epoch_count,
            "newly_masked_ids": [x["tool_use_id"] for x in newly_masked],
            "newly_masked_details": newly_masked,
            "newly_saved_bytes": total_stale_bytes,
            "reason": f"epoch-{self.cfg.masking_mode}-triggered",
        })
        return new_messages, audit
