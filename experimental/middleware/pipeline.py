"""End-to-end deterministic context middleware pipeline."""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import dataclass

from .config import MiddlewareConfig
from .contract import clone_body, verify_transform_contract
from .failed_receipt import FailedReceiptProcessor
from .observation_mask import ObservationMasker, _set_tool_result_text, _tool_result_text, _utf8_len


@dataclass
class TransformResult:
    body: dict
    audit: dict


def _sha256_json(obj: object) -> str:
    return hashlib.sha256(
        json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


class ContextMiddleware:
    """Combines Layer A (failed receipt ingress) and Layer B (cache-aware epoch masking)."""

    def __init__(self, cfg: MiddlewareConfig) -> None:
        self.cfg = cfg
        self.failed_processor = FailedReceiptProcessor(cfg)
        self.masker = ObservationMasker(cfg)

    def process_request(self, raw_body: dict, turn: int) -> TransformResult:
        t0 = time.perf_counter()
        if not self.cfg.enabled:
            return TransformResult(
                body=raw_body,
                audit={
                    "enabled": False,
                    "policy_version": self.cfg.policy_version,
                    "turn": turn,
                    "per_id_transforms": [],
                    "duration_ms": 0.0,
                },
            )

        working = clone_body(raw_body)
        messages = working.get("messages")
        if not isinstance(messages, list):
            return TransformResult(
                body=raw_body,
                audit={
                    "enabled": True,
                    "policy_version": self.cfg.policy_version,
                    "turn": turn,
                    "per_id_transforms": [],
                    "skipped": "no-messages",
                    "duration_ms": round((time.perf_counter() - t0) * 1000.0, 3),
                },
            )

        # Build tool_use_id -> {name, input} map for Layer A.
        tool_uses: dict[str, dict] = {}
        for m in messages:
            content = m.get("content")
            if isinstance(content, list):
                for b in content:
                    if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("id"):
                        tool_uses[str(b["id"])] = {
                            "name": str(b.get("name") or ""),
                            "input": b.get("input") if isinstance(b.get("input"), dict) else {},
                        }

        per_id: list[dict] = []
        changed_by_failed: dict[str, dict] = {}

        # Layer A: deterministic, idempotent failed Bash receipt structuring on first ingress.
        if self.cfg.failed_receipt_enabled:
            for mi, m in enumerate(messages):
                if m.get("role") != "user" or not isinstance(m.get("content"), list):
                    continue
                for bi, b in enumerate(m["content"]):
                    if not isinstance(b, dict) or b.get("type") != "tool_result":
                        continue
                    if not b.get("is_error"):
                        continue
                    uid = str(b.get("tool_use_id") or "")
                    tmeta = tool_uses.get(uid, {})
                    if tmeta.get("name") != "Bash":
                        continue
                    raw_text, fmt = _tool_result_text(b)
                    if fmt not in ("str", "blocks"):
                        continue
                    cmd = str(tmeta.get("input", {}).get("command") or "")
                    rep, fmeta, from_cache = self.failed_processor.process_one(uid, raw_text, cmd)
                    if rep is not None:
                        messages[mi]["content"][bi] = _set_tool_result_text(b, rep, fmt)
                        rec = {
                            "tool_use_id": uid,
                            "layer": "failed_receipt",
                            "changed": True,
                            "reason": fmeta["reason"],
                            "from_cache": from_cache,
                            "before_bytes": _utf8_len(raw_text),
                            "after_bytes": _utf8_len(rep),
                            "before_sha256": hashlib.sha256(raw_text.encode("utf-8")).hexdigest()[:16],
                            "after_sha256": hashlib.sha256(rep.encode("utf-8")).hexdigest()[:16],
                            "evidence_path": fmeta.get("evidence_path"),
                            "kept_entries": fmeta.get("kept_entries"),
                            "total_entries": fmeta.get("total_entries"),
                        }
                        changed_by_failed[uid] = rec
                        per_id.append(rec)

        # Layer B: epoch-based historical observation masking.
        # Record pre-mask content lengths so audit reflects raw -> final delta cleanly.
        pre_mask_texts: dict[str, str] = {}
        for m in messages:
            if m.get("role") == "user" and isinstance(m.get("content"), list):
                for b in m["content"]:
                    if isinstance(b, dict) and b.get("type") == "tool_result":
                        uid = str(b.get("tool_use_id") or "")
                        txt, _ = _tool_result_text(b)
                        pre_mask_texts[uid] = txt

        masked_messages, mask_audit = self.masker.apply(messages, turn=turn)
        working["messages"] = masked_messages

        # Record every masked ID (newly masked AND re-applied immutable masks).
        masked_now = set(mask_audit.get("newly_masked_ids", [])) | set(mask_audit.get("reapplied_ids", []))
        if masked_now:
            # Map raw_body texts by uid for exact before_bytes/hash.
            raw_texts: dict[str, str] = {}
            for m in raw_body.get("messages", []):
                if m.get("role") == "user" and isinstance(m.get("content"), list):
                    for b in m["content"]:
                        if isinstance(b, dict) and b.get("type") == "tool_result":
                            uid = str(b.get("tool_use_id") or "")
                            txt, _ = _tool_result_text(b)
                            raw_texts[uid] = txt
            detail_map = {d["tool_use_id"]: d for d in mask_audit.get("newly_masked_details", [])}
            for m in masked_messages:
                if m.get("role") == "user" and isinstance(m.get("content"), list):
                    for b in m["content"]:
                        if isinstance(b, dict) and b.get("type") == "tool_result":
                            uid = str(b.get("tool_use_id") or "")
                            if uid not in masked_now:
                                continue
                            after_txt, _ = _tool_result_text(b)
                            before_txt = raw_texts.get(uid, pre_mask_texts.get(uid, ""))
                            if before_txt == after_txt:
                                continue
                            # Remove duplicate failed_receipt entry if superseded by mask on final body.
                            if uid in changed_by_failed:
                                per_id = [r for r in per_id if r["tool_use_id"] != uid]
                            d = detail_map.get(uid, {})
                            per_id.append({
                                "tool_use_id": uid,
                                "layer": "observation_mask",
                                "changed": True,
                                "reason": d.get("category", "reapplied-immutable-mask"),
                                "reapplied": uid in mask_audit.get("reapplied_ids", []),
                                "before_bytes": _utf8_len(before_txt),
                                "after_bytes": _utf8_len(after_txt),
                                "before_sha256": hashlib.sha256(before_txt.encode("utf-8")).hexdigest()[:16],
                                "after_sha256": hashlib.sha256(after_txt.encode("utf-8")).hexdigest()[:16],
                            })

        audit = {
            "enabled": True,
            "policy_version": self.cfg.policy_version,
            "turn": turn,
            "raw_bytes": len(json.dumps(raw_body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")),
            "transformed_bytes": len(json.dumps(working, ensure_ascii=False, separators=(",", ":")).encode("utf-8")),
            "raw_sha256": _sha256_json(raw_body)[:16],
            "transformed_sha256": _sha256_json(working)[:16],
            "changed_ids_count": len(per_id),
            "per_id_transforms": per_id,
            "masking": mask_audit,
            "duration_ms": round((time.perf_counter() - t0) * 1000.0, 3),
        }

        verify_transform_contract(raw_body, working, audit)
        return TransformResult(body=working, audit=audit)
