"""Recompute published aggregates from redacted measurements, without network or packages."""

from pathlib import Path
from collections import defaultdict
import csv
import json

if not __debug__:
    raise RuntimeError("Run without -O to enable validation")
base = Path(__file__).resolve().parents[1] / "results"
evidence = json.loads((base / "independent-verification.json").read_text())
dev = json.loads((base / "development.json").read_text())


def table(name):
    with (base / (name + ".csv")).open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def total(rows, k):
    return sum(int(r[k]) for r in rows)


def check_panel(rows, ref):
    for arm, x in ref.items():
        if arm == "resume_only":
            arm = "resume"
        a = [r for r in rows if r["arm"] == arm]
        assert (
            total(a, "requests") == x["requests"]
            and total(a, "input") == x["prompt_total"]
        )
        assert sum(r["passed"] == "True" for r in a) == x["solved"]


def live():
    rows = table("live")
    ref = dict(evidence["terra_live_20x2"]["arms"])
    ref["resume"] = ref.pop("resume_only")
    check_panel(rows, ref)
    tasks = {r["task"] for r in rows}
    assert len(rows) == 120 and len(tasks) == 20
    lower = 0
    for task in tasks:
        a = [r for r in rows if r["task"] == task]
        orders = []
        for n in ("1", "2"):
            b = sorted(
                [r for r in a if r["repeat"] == n], key=lambda r: int(r["position"])
            )
            orders.append([r["arm"] for r in b])
            assert sorted(orders[-1]) == sorted(ref)
        assert orders[0] == orders[1][::-1]
        lower += total([r for r in a if r["arm"] == "resume"], "input") < total(
            [r for r in a if r["arm"] == "upstream"], "input"
        )
    assert lower == ref["resume"]["tasks_lower_input_vs_upstream"]
    a, b = ref["upstream"], ref["resume"]
    print(f"live: 20 tasks x 2, 40/40 per arm, lower input on {lower}/20")
    for k in ("prompt_total", "requests"):
        print(f"  {k}: {a[k]} -> {b[k]} ({b[k] / a[k] - 1:+.2%})")


def estimate(rows, policies):
    # Unit = one cache-hit token. An uncached input costs 50 such units.
    costs = {}
    for policy in policies:
        cost = events = 0
        for r in rows:
            p, c = int(r["prompt"]), int(r["cached"])
            assert 0 <= c <= p
            saved = int(r[policy + "_bytes"]) if policy != "original" else 0
            lost = int(r.get(policy + "_lost", 0))
            events += int(r.get(policy + "_epoch", lost > 0))
            new = max(100, p - round(saved / 3.5))
            hit = min(c, new if r["turn"] == "1" else max(0, new - (p - c) - lost))
            cost += 50 * (new - hit) + hit
        costs[policy] = cost, events
    return costs


def isolated_masking():
    rows = table("masking-only")
    assert len(rows) == 1417
    for suite, arms in dev.items():
        for arm, ref in arms.items():
            panel = [r for r in rows if r["suite"] == suite and r["arm"] == arm]
            assert len(panel) == ref["requests"]
            assert total(panel, "prompt") == ref["prompt_total"]
            assert total(panel, "cached") == ref["cache_total"]
            sessions = defaultdict(list)
            for r in panel:
                sessions[r["session"]].append(int(r["turn"]))
            assert len(sessions) == ref["sessions"]
            assert all(
                sorted(t) == list(range(1, len(t) + 1)) for t in sessions.values()
            )

    print(
        "Masking only, fixed traces at 50:1 (no tool stripping or failed receipt summary)"
    )
    print("suite          requests    original units     fixed4     fixed6     aware4")
    for suite in [*dev, "pooled"]:
        panel = [r for r in rows if suite == "pooled" or r["suite"] == suite]
        costs = estimate(panel, ("original", "fixed4", "fixed6", "aware4"))
        orig = costs["original"][0]
        deltas = "".join(
            f"{costs[key][0] / orig - 1:+11.2%}"
            for key in ("fixed4", "fixed6", "aware4")
        )
        print(f"{suite:14} {len(panel):8} {orig:17} {deltas}")
        if suite == "pooled":
            assert costs == {
                "original": (130258478, 0),
                "fixed4": (138654823, 47),
                "fixed6": (141919658, 45),
                "aware4": (129597779, 2),
            }
            print("Mask epochs:", {key: n for key, (_, n) in costs.items()})


def masking():
    counts = table("archive-counts")
    for r in counts:
        ref = dev[r["suite"]][r["arm"]]
        assert (
            int(r["requests"]) == ref["requests"]
            and int(r["sessions"]) == ref["sessions"]
        )
    rows = table("masking")
    assert total(counts, "requests") == 1417 and len(rows) == 238
    assert total(rows, "prompt") == dev["featurebench"]["adaptive"]["prompt_total"]
    assert total(rows, "cached") == dev["featurebench"]["adaptive"]["cache_total"]
    turns = defaultdict(list)
    for r in rows:
        turns[r["task"]].append(int(r["turn"]))
    assert len(turns) == 10 and all(
        v == list(range(1, len(v) + 1)) for v in turns.values()
    )
    costs = estimate(
        rows, ("original", "strip", "summary", "fixed4", "fixed6", "aware4")
    )
    assert {k: v[0] for k, v in costs.items()} == {
        "original": 21418209,
        "strip": 20870753,
        "summary": 20812670,
        "fixed4": 22625315,
        "fixed6": 24550434,
        "aware4": 20457247,
    }
    print("FeatureBench Adaptive: 238 requests, 10 sessions. Fixed traces at 50:1.")
    print("policy       units   mask epochs    vs original    vs summary")
    for key, (cost, n) in costs.items():
        print(
            f"{key:<10} {cost:8} {n:10} {cost / costs['original'][0] - 1:+16.2%} {cost / costs['summary'][0] - 1:+13.2%}"
        )


def verified():
    rows = table("verified")

    def key_of(r):
        return r["model"], r["batch"], r["task"], r["arm"]

    main = {
        key_of(r): r for r in rows if r["batch"] in ("repeat1", "repeat2", "paired")
    }
    judgments = table("judging")
    assert len(main) == len(judgments) == 159
    for j in judgments:
        r = main.pop(key_of(j))
        assert r["requests"] == j["matched"]
        assert j["test_integrity_ok"] == "True"
        assert (j["exit_code"] == "0") == (r["resolved"] == "True")
        for kind in ("target", "regression"):
            assert 0 <= int(j[kind + "_pass"]) <= int(j[kind + "_total"])
    print(
        f"Verified paired panels: {len(judgments)} judgments, {total(judgments, 'matched')} matched gateway events"
    )
    groups = defaultdict(list)
    for r in rows:
        groups[r["model"], r["batch"]].append(r)
    for key, ref in [
        (("Terra", "repeat1"), evidence["terra_verified_18x2"]["repeat1"]),
        (("Terra", "repeat2"), evidence["terra_verified_18x2"]["repeat2"]),
        (("Sol", "paired"), evidence["sol_verified_17_paired"]["arms"]),
    ]:
        check_panel(groups[key], ref)
    assert {key: len(panel) for key, panel in groups.items()} == {
        ("Terra", "repeat1"): 54,
        ("Terra", "repeat2"): 54,
        ("Sol", "paired"): 51,
        ("Terra", "pilot"): 16,
        ("DeepSeek", "pilot"): 16,
        ("Qwen3-4B", "diagnostic"): 12,
    }
    for (model, batch), panel in groups.items():
        tasks = {r["task"] for r in panel}
        print(f"{model} {batch}: {len(tasks)} tasks")
        for arm in sorted({r["arm"] for r in panel}):
            a = [r for r in panel if r["arm"] == arm]
            assert len(a) == len(tasks) and {r["task"] for r in a} == tasks
            print(
                f"  {arm}: resolved={sum(r['resolved'] == 'True' for r in a)}, completed+passed={sum(r['passed'] == 'True' for r in a)}, provider_error={sum(r['status'] == 'provider_error' for r in a)}"
            )


def search():
    rows = table("query-pairs")

    def hit(r, k):
        return r[k + "_first"] == r[k + "_second"] == "1"

    wins = [sum(hit(r, k) for r in rows) for k in ("base", "new")]
    assert len(rows) == 338 and wins == [313, 317]
    assert not any(hit(r, "base") and not hit(r, "new") for r in rows)
    print(
        f"dual evidence hits: {wins[0]} -> {wins[1]} of {len(rows)}, reply bytes {total(rows, 'new_reply_B') / total(rows, 'base_reply_B') - 1:+.2%}"
    )


live()
isolated_masking()
masking()
verified()
search()
