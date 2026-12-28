"""Configuration for the Adaptive Context Mode request-level context middleware."""

from __future__ import annotations

from dataclasses import asdict, dataclass


@dataclass
class MiddlewareConfig:
    """Toggleable, pure-deterministic middleware settings.

    No task-, repo-, or filename-specific rules are allowed here.
    All cache-ratio / price-tier parameters are public provider pricing constants.
    """

    enabled: bool = False
    policy_version: str = "acm-mw-v1"

    # Layer A: ingress structuring of large failed Bash tool receipts (PostToolUseFailure gap).
    failed_receipt_enabled: bool = True
    failed_receipt_min_bytes: int = 4096
    failed_receipt_budget_bytes: int = 3584

    # Layer B: epoch-based historical observation masking ("off" | "fixed" | "cache_aware").
    masking_mode: str = "off"
    keep_last_turns: int = 4
    trigger_stale_bytes: int = 36864  # 36 KiB (1 KiB = 1024 B)
    min_item_bytes: int = 1536        # 1.5 KiB minimum per masked item
    min_epoch_interval: int = 4       # Minimum turns between cache-breaking mask epochs

    # Cache-aware gain estimator constants (online signals only; no future peeking).
    p_input_cny_per_m: float = 0.70
    p_hit_cny_per_m: float = 0.035
    bytes_per_token: float = 3.5
    readback_risk: float = 0.10
    min_gain_margin_ratio: float = 0.10
    max_turns_budget: int = 36

    # Optional directory inside the disposable session home for raw evidence persistence.
    evidence_dir: str | None = None

    def to_dict(self) -> dict:
        return asdict(self)
