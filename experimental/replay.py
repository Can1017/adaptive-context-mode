"""Offline history masking on one chronological session of Anthropic Messages requests.

No network, model calls or history writes. Only numeric measurements leave this process.
"""

import argparse
import csv
import json
import sys
from pathlib import Path

from middleware import ContextMiddleware, MiddlewareConfig, verify_transform_contract

POLICIES = {
    "fixed4": ("fixed", 4),
    "fixed6": ("fixed", 6),
    "aware4": ("cache_aware", 4),
}


def size(body):
    return len(
        json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    )


def replay(requests):
    """Keep schemas and failed receipts identical across arms; reset state per session."""
    processors = {
        name: ContextMiddleware(
            MiddlewareConfig(
                enabled=True,
                failed_receipt_enabled=False,
                masking_mode=mode,
                keep_last_turns=window,
                trigger_stale_bytes=16384,
                p_input_cny_per_m=2.0,
                p_hit_cny_per_m=0.04,
            )
        )
        for name, (mode, window) in POLICIES.items()
    }
    for turn, req in enumerate(requests, 1):
        body = req["client"]
        p, c = req["prompt_tokens"], req["cached_tokens"]
        if (
            not isinstance(body.get("messages"), list)
            or type(c) is not int
            or type(p) is not int
            or not 0 <= c <= p
        ):
            raise ValueError(f"Invalid request or usage at turn {turn}")
        row = dict(turn=turn, prompt=p, cached=c)
        original = size(body)
        for name, mw in processors.items():
            tx = mw.process_request(body, turn)
            verify_transform_contract(body, tx.body, tx.audit)
            audit = tx.audit["masking"]
            row[name + "_bytes"] = original - size(tx.body)
            row[name + "_epoch"] = int(audit["epoch_triggered"])
            row[name + "_lost"] = (
                int(audit["invalidated_prefix_tokens_L"])
                if audit["epoch_triggered"]
                else 0
            )
        yield row


def synthetic():
    """Illustrative usage only. Each request includes one more Read result."""
    msgs = [{"role": "user", "content": "Inspect the source files."}]
    previous = 0
    for i in range(14):
        body = {"messages": list(msgs), "model": "demo", "max_tokens": 1024}
        prompt = round(size(body) / 3.5) + 200
        yield {"client": body, "prompt_tokens": prompt, "cached_tokens": previous}
        previous = prompt
        uid = f"read_{i}"
        msgs.extend(
            [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": uid,
                            "name": "Read",
                            "input": {"file_path": f"pkg/mod_{i}.py"},
                        }
                    ],
                },
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": uid,
                            "content": "x = 1234567890\n" * 500,
                        }
                    ],
                },
            ]
        )


def write(rows):
    first = next(rows, None)
    if first is None:
        raise ValueError("No requests")
    writer = csv.DictWriter(sys.stdout, fieldnames=first.keys(), lineterminator="\n")
    writer.writeheader()
    writer.writerow(first)
    writer.writerows(rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "session",
        nargs="?",
        type=Path,
        help="JSONL, one full client request and usage per line. Default: synthetic.",
    )
    args = parser.parse_args()
    if args.session:
        with args.session.open(encoding="utf-8") as f:
            write(replay(json.loads(line) for line in f if line.strip()))
    else:
        write(replay(synthetic()))
