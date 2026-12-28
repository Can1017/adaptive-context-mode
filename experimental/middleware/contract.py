"""Strict transformation contract validator for Adaptive Context Mode middleware.

Guarantees that middleware ONLY mutates `tool_result.content` for explicitly audited
`tool_use_id`s, while preserving model/system/tools/messages roles/tool_use blocks/
tool_result IDs/is_error flags 100% identically.
"""

from __future__ import annotations

from copy import deepcopy


class ContractViolation(ValueError):
    """Raised when a middleware transform modifies fields outside its contract."""


def verify_transform_contract(raw_body: dict, transformed_body: dict, audit_record: dict) -> None:
    """Assert every invariant between raw Claude Code request and transformed request."""
    for key in ("model", "system", "tools", "tool_choice", "max_tokens", "stream"):
        if raw_body.get(key) != transformed_body.get(key):
            raise ContractViolation(f"top_level_field_changed:{key}")

    raw_msgs = raw_body.get("messages")
    tx_msgs = transformed_body.get("messages")
    if not isinstance(raw_msgs, list) or not isinstance(tx_msgs, list) or len(raw_msgs) != len(tx_msgs):
        raise ContractViolation("message_count_changed")

    allowed_ids = {
        item["tool_use_id"]
        for item in audit_record.get("per_id_transforms", [])
        if item.get("changed")
    }

    for idx, (rm, tm) in enumerate(zip(raw_msgs, tx_msgs, strict=True)):
        if rm.get("role") != tm.get("role"):
            raise ContractViolation(f"role_changed_at_{idx}")
        rc = rm.get("content")
        tc = tm.get("content")
        if isinstance(rc, str) or isinstance(tc, str):
            if rc != tc:
                raise ContractViolation(f"text_message_changed_at_{idx}")
            continue
        if not isinstance(rc, list) or not isinstance(tc, list) or len(rc) != len(tc):
            raise ContractViolation(f"block_count_changed_at_{idx}")
        for bidx, (rb, tb) in enumerate(zip(rc, tc, strict=True)):
            rtype = rb.get("type")
            if rtype != tb.get("type"):
                raise ContractViolation(f"block_type_changed_at_{idx}_{bidx}")
            if rtype != "tool_result":
                if rb != tb:
                    raise ContractViolation(f"non_tool_result_changed_at_{idx}_{bidx}:{rtype}")
                continue
            uid = rb.get("tool_use_id")
            if uid != tb.get("tool_use_id"):
                raise ContractViolation(f"tool_use_id_changed_at_{idx}_{bidx}")
            if bool(rb.get("is_error", False)) != bool(tb.get("is_error", False)):
                raise ContractViolation(f"is_error_changed_for_{uid}")
            # Compare all keys except content.
            r_meta = {k: v for k, v in rb.items() if k != "content"}
            t_meta = {k: v for k, v in tb.items() if k != "content"}
            if r_meta != t_meta:
                raise ContractViolation(f"tool_result_meta_changed_for_{uid}")
            if rb.get("content") != tb.get("content") and uid not in allowed_ids:
                raise ContractViolation(f"undeclared_content_change_for_{uid}")


def clone_body(body: dict) -> dict:
    return deepcopy(body)
