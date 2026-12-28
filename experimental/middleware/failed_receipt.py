"""Deterministic, idempotent ingress structuring for large failed Bash tool receipts.

Closes the Claude Code PostToolUseFailure protocol gap (where hooks cannot rewrite
non-zero Bash tool output). Strictly preserves error status, exit code, failing test
IDs, exception types, assertion diffs, file:line locations, host truncation markers,
and a verified raw evidence file pointer. Unrecognized outputs pass through untouched.
"""

from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path

from .config import MiddlewareConfig

_PYTEST_COUNT_TERM = (
    r"\d+\s+(?:failed|passed|error|errors|skipped|xfailed|xpassed|deselected|warning|warnings)"
)
_PYTEST_BANNER_SUMMARY_RE = re.compile(
    rf"^={{2,}}\s+(?:{_PYTEST_COUNT_TERM}(?:,\s*{_PYTEST_COUNT_TERM})*"
    r"(?:\s+in\s+\d+(?:\.\d+)?s(?:\s+\([^)]*\))?)?|no tests ran(?:\s+in\s+\d+(?:\.\d+)?s)?)\s+={2,}$",
    re.IGNORECASE,
)
_PYTEST_BARE_SUMMARY_RE = re.compile(
    rf"^(?:{_PYTEST_COUNT_TERM}(?:,\s*{_PYTEST_COUNT_TERM})*\s+in\s+\d+(?:\.\d+)?s"
    r"(?:\s+\([^)]*\))?|no tests ran\s+in\s+\d+(?:\.\d+)?s)$",
    re.IGNORECASE,
)
_EXIT_CODE_RE = re.compile(r"^Exit code\s+(\d+)\b", re.MULTILINE)
_TRUNCATION_RE = re.compile(
    r"(?:Output too large|persistedOutputPath|truncated|bytes truncated|showing first|Full output saved to)",
    re.IGNORECASE,
)
_FILE_LINE_RE = re.compile(r'^\s*(?:File\s+".+",\s+line\s+\d+|\S+\.(?:py|ts|js|go|rs|java|c|cc|cpp|h):\d+:)')
_EXC_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Warning|Failure):")


def _utf8_len(s: str) -> int:
    return len(s.encode("utf-8"))


def _fit_lines(lines: list[str], budget_bytes: int) -> tuple[list[str], int]:
    out: list[str] = []
    used = 0
    for line in lines:
        cost = _utf8_len(line) + (1 if out else 0)
        if used + cost > budget_bytes:
            break
        out.append(line)
        used += cost
    return out, len(out)


def _extract_exit_code(raw: str) -> str | None:
    m = _EXIT_CODE_RE.search(raw[:240])
    return m.group(1) if m else None


def _has_truncation_marker(raw: str) -> bool:
    return bool(_TRUNCATION_RE.search(raw[:500]) or _TRUNCATION_RE.search(raw[-600:]))


def _extract_pytest(raw: str, budget_bytes: int) -> tuple[str, dict] | None:
    lines = raw.replace("\r\n", "\n").split("\n")
    summary_idx = -1
    for i in range(len(lines) - 1, -1, -1):
        line = lines[i]
        tr = line.strip()
        if not tr or line.startswith("    ") or line.startswith("\t"):
            continue
        if _PYTEST_BANNER_SUMMARY_RE.match(tr) or _PYTEST_BARE_SUMMARY_RE.match(tr):
            summary_idx = i
            break
    if summary_idx < 0:
        return None
    summary_line = lines[summary_idx].strip()

    fail_m = re.search(r"(\d+)\s+failed", summary_line, re.IGNORECASE)
    err_m = re.search(r"(\d+)\s+error", summary_line, re.IGNORECASE)
    fail_count = (int(fail_m.group(1)) if fail_m else 0) + (int(err_m.group(1)) if err_m else 0)

    short_idx = -1
    for i in range(summary_idx - 1, -1, -1):
        if re.match(r"^={2,}\s+short test summary info\s+={2,}$", lines[i].strip(), re.IGNORECASE):
            short_idx = i
            break

    short_entries: list[str] = []
    if short_idx >= 0:
        for i in range(short_idx + 1, summary_idx):
            tr = lines[i].strip()
            if re.match(r"^(?:FAILED|ERROR)\s+\S+", tr):
                short_entries.append(tr[:240] + ("..." if len(tr) > 240 else ""))

    detail_lines: list[str] = []
    in_section = False
    current_block: list[str] = []

    def flush_block() -> None:
        nonlocal current_block
        if not current_block:
            return
        picked: list[str] = []
        for j, line in enumerate(current_block):
            tr = line.strip()
            if (
                j == 0
                or re.match(r"^_{2,}\s+.+\s+_{2,}$", tr)
                or re.match(r"^E\s+", tr)
                or _FILE_LINE_RE.match(line)
                or _EXC_RE.match(tr)
            ):
                picked.append(line[:260] + ("..." if len(line) > 260 else ""))
            if len(picked) >= 8:
                break
        if picked:
            detail_lines.extend(picked)
        current_block = []

    limit_idx = short_idx if short_idx >= 0 else summary_idx
    for i in range(limit_idx):
        tr = lines[i].strip()
        if re.match(r"^={2,}\s+(?:FAILURES|ERRORS)\s+={2,}$", tr):
            flush_block()
            in_section = True
            continue
        if re.match(r"^={2,}\s+", tr) and in_section:
            flush_block()
            in_section = False
            continue
        if not in_section:
            continue
        if re.match(r"^_{2,}\s+.+\s+_{2,}$", tr):
            flush_block()
            current_block.append(tr)
        elif current_block:
            current_block.append(lines[i])
    flush_block()

    if fail_count == 0 and not short_entries and not detail_lines:
        return summary_line, {
            "kind": "pytest",
            "failure_count": 0,
            "total_entries": 1,
            "kept_entries": 1,
            "summary_line": summary_line,
            "short_entries_count": 0,
        }

    # Budget allocation: guarantee ALL failing test IDs fit before appending verbose detail lines.
    header = [summary_line]
    if short_entries:
        header.append(f"Failed/Error entries ({len(short_entries)}):")
        header.extend("  " + e for e in short_entries)
    kept_header, _ = _fit_lines(header, max(256, budget_bytes - 96))
    kept_nodes = sum(1 for ln in kept_header if re.match(r"^\s*(?:FAILED|ERROR)\s+\S+", ln))
    used_bytes = _utf8_len("\n".join(kept_header))
    body_lines = list(kept_header)
    if kept_nodes < len(short_entries):
        omitted = len(short_entries) - kept_nodes
        body_lines.append(f"(... {omitted} more failed/error entries in full evidence)")
    elif detail_lines:
        remaining = budget_bytes - used_bytes - 32
        if remaining >= 120:
            picked_details, _ = _fit_lines(["Key details:", *detail_lines], remaining)
            if len(picked_details) > 1:
                body_lines.extend(picked_details)

    total_entries = max(fail_count, len(short_entries))
    return "\n".join(body_lines), {
        "kind": "pytest",
        "failure_count": total_entries,
        "total_entries": total_entries,
        "kept_entries": kept_nodes if short_entries else (1 if fail_count > 0 else 0),
        "summary_line": summary_line,
        "short_entries_count": len(short_entries),
    }


def _extract_line_runner(raw: str, budget_bytes: int) -> tuple[str, dict] | None:
    lines = raw.replace("\r\n", "\n").split("\n")
    fail_lines: list[str] = []
    pass_count = 0
    skip_count = 0
    non_empty = 0
    for line in lines:
        tr = line.strip()
        if not tr:
            continue
        non_empty += 1
        if re.match(r"^(?:FAIL|FAILED|ERROR)\b[:\s]", tr):
            fail_lines.append(tr[:240] + ("..." if len(tr) > 240 else ""))
        elif re.match(r"^(?:PASS|PASSED|OK|ok|pass|passed)\b[:\s]", tr):
            pass_count += 1
        elif re.match(r"^(?:SKIP|SKIPPED|XFAIL|skip|skipped|xfail)\b[:\s]", tr):
            skip_count += 1
    total = len(fail_lines) + pass_count + skip_count
    if not fail_lines or (pass_count + skip_count) == 0 or total < 5:
        return None
    if non_empty > 0 and total / non_empty < 0.35:
        return None
    summary = (
        f"Test summary: {len(fail_lines)} failed, {pass_count} passed"
        + (f", {skip_count} skipped" if skip_count else "")
        + f" ({total} total)"
    )
    kept, count = _fit_lines([summary, *fail_lines], max(256, budget_bytes - 80))
    kept_fails = max(0, count - 1)
    if kept_fails < len(fail_lines):
        kept.append(f"(... {len(fail_lines) - kept_fails} more failed lines in full evidence)")
    return "\n".join(kept), {
        "kind": "line-runner",
        "failure_count": len(fail_lines),
        "total_entries": len(fail_lines),
        "kept_entries": kept_fails,
        "summary_line": summary,
    }


def _extract_repeated_tracebacks(raw: str, budget_bytes: int) -> tuple[str, dict] | None:
    """Conservatively collapse >= 3 identical Python traceback blocks while preserving uniques."""
    parts = re.split(r"(?=Traceback \(most recent call last\):)", raw)
    if len(parts) < 4:  # preamble + at least 3 tracebacks
        return None
    preamble = parts[0].strip()
    tb_blocks = [p.rstrip() for p in parts[1:] if p.strip()]
    if len(tb_blocks) < 3:
        return None

    seen_order: list[str] = []
    counts: dict[str, int] = {}
    samples: dict[str, str] = {}
    for blk in tb_blocks:
        # Signature ignores volatile hex memory addresses and line timestamps only.
        sig = hashlib.sha256(re.sub(r"0x[0-9a-fA-F]{6,}", "0xADDR", blk).encode("utf-8")).hexdigest()
        if sig not in counts:
            seen_order.append(sig)
            counts[sig] = 0
            samples[sig] = blk
        counts[sig] += 1

    # Only compress when repetition actually exists.
    if len(seen_order) >= len(tb_blocks):
        return None

    out_lines: list[str] = [
        f"Deduplicated tracebacks: {len(tb_blocks)} total -> {len(seen_order)} unique"
    ]
    if preamble:
        pre_lines = [ln for ln in preamble.splitlines() if ln.strip()][:5]
        out_lines.extend(pre_lines)
    for idx, sig in enumerate(seen_order, 1):
        blk_lines = samples[sig].splitlines()
        head = blk_lines[0] if blk_lines else "Traceback"
        # Preserve top frames + final exception line.
        kept_blk = [head]
        if len(blk_lines) > 6:
            kept_blk.extend(blk_lines[-5:])
        else:
            kept_blk.extend(blk_lines[1:])
        out_lines.append(f"[#{idx} repeated {counts[sig]}x]")
        out_lines.extend(ln[:260] for ln in kept_blk)

    fitted, _ = _fit_lines(out_lines, max(256, budget_bytes - 80))
    return "\n".join(fitted), {
        "kind": "repeated-traceback",
        "failure_count": len(tb_blocks),
        "total_entries": len(tb_blocks),
        "kept_entries": len(seen_order),
        "summary_line": f"{len(tb_blocks)} tracebacks ({len(seen_order)} unique)",
    }


def _persist_evidence(evidence_dir: str | None, tool_use_id: str, raw: str) -> tuple[str | None, bool]:
    """Write and verify raw evidence file. Returns (path, ok)."""
    if not evidence_dir:
        return None, True
    try:
        ev_root = Path(evidence_dir)
        ev_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        safe = re.sub(r"[^A-Za-z0-9_-]", "", tool_use_id)[:24] or "call"
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]
        target = ev_root / f"err-{safe}-{digest}.log"
        target.write_text(raw, encoding="utf-8")
        os.chmod(target, 0o600)
        if not target.is_file() or target.stat().st_size != _utf8_len(raw):
            return None, False
        return str(target), True
    except OSError:
        return None, False


def extract_failed_receipt(
    raw: str,
    *,
    tool_use_id: str,
    command: str,
    budget_bytes: int = 3584,
    min_bytes: int = 4096,
    evidence_dir: str | None = None,
) -> tuple[str | None, dict]:
    """Extract structured evidence from a large failed Bash output.

    Returns (None, meta) when passthrough is required (small, unrecognized, no reduction,
    or raw evidence persistence failure).
    """
    raw_bytes = _utf8_len(raw)
    if raw_bytes < min_bytes:
        return None, {"reason": "below-min-bytes", "raw_bytes": raw_bytes}

    extracted = (
        _extract_pytest(raw, budget_bytes)
        or _extract_line_runner(raw, budget_bytes)
        or _extract_repeated_tracebacks(raw, budget_bytes)
    )
    if extracted is None:
        return None, {"reason": "unrecognized-error-format", "raw_bytes": raw_bytes}

    body, info = extracted
    exit_code = _extract_exit_code(raw)
    truncated = _has_truncation_marker(raw)

    # Persist raw evidence BEFORE returning any shortened version.
    ev_path, ev_ok = _persist_evidence(evidence_dir, tool_use_id, raw)
    if evidence_dir and not ev_ok:
        return None, {"reason": "evidence-persist-failed", "raw_bytes": raw_bytes}

    cmd_head = " ".join(command.strip().split())[:120]
    header_parts = [f"[Failed Bash receipt structured digest | id={tool_use_id}"]
    if exit_code is not None:
        header_parts.append(f"exit={exit_code}")
    header_parts.append(f"raw={raw_bytes} B")
    if truncated:
        header_parts.append("host_truncated=true")
    header_parts.append(f"kind={info['kind']}]")
    header = " | ".join(header_parts)
    cmd_line = f"Command: {cmd_head}" if cmd_head else ""

    if ev_path:
        footer = f"[Full raw output ({raw_bytes} B) saved at {ev_path}; use Read(file_path, offset, limit) or Grep]"
    else:
        footer = f"[Full raw output was {raw_bytes} B; re-run command with narrower filter if more detail is needed]"

    pieces = [header]
    if cmd_line:
        pieces.append(cmd_line)
    pieces.append(body)
    pieces.append(footer)
    out = "\n".join(pieces)
    out_bytes = _utf8_len(out)

    # Require meaningful reduction (>15%) to justify replacing the receipt.
    if out_bytes >= raw_bytes * 0.85:
        return None, {"reason": "insufficient-reduction", "raw_bytes": raw_bytes, "candidate_bytes": out_bytes}

    return out, {
        "reason": f"failed-receipt-{info['kind']}",
        "raw_bytes": raw_bytes,
        "out_bytes": out_bytes,
        "exit_code": exit_code,
        "host_truncated": truncated,
        "evidence_path": ev_path,
        **info,
    }


class FailedReceiptProcessor:
    """Session-scoped idempotent processor caching per-tool_use_id transforms."""

    def __init__(self, cfg: MiddlewareConfig) -> None:
        self.cfg = cfg
        self._cache: dict[str, tuple[str | None, dict]] = {}

    def process_one(self, tool_use_id: str, raw_text: str, command: str) -> tuple[str | None, dict, bool]:
        """Returns (replacement_or_none, meta, from_cache)."""
        if tool_use_id in self._cache:
            rep, meta = self._cache[tool_use_id]
            return rep, meta, True
        rep, meta = extract_failed_receipt(
            raw_text,
            tool_use_id=tool_use_id,
            command=command,
            budget_bytes=self.cfg.failed_receipt_budget_bytes,
            min_bytes=self.cfg.failed_receipt_min_bytes,
            evidence_dir=self.cfg.evidence_dir,
        )
        self._cache[tool_use_id] = (rep, meta)
        return rep, meta, False
