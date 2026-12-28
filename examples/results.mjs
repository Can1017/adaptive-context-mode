// Recalculate the table from anonymized aggregate counts, without provider requests.
import counts from "../results/development.json" with { type: "json" };
import assert from "node:assert/strict";
const delta = (a, b) => ((a / b - 1) * 100).toFixed(1) + "%";
const rows = [];
for (const [suite, arms] of Object.entries(counts)) {
  for (const [arm, x] of Object.entries(arms)) {
    assert.ok(x.sessions === arms.native.sessions && x.solved <= x.sessions && x.cache_total <= x.prompt_total);
    rows.push({
      suite, arm, solved: x.solved + "/" + x.sessions, requests: x.requests, input: x.prompt_total,
      vsNative: delta(x.prompt_total, arms.native.prompt_total),
      vsUpstream: delta(x.prompt_total, arms.upstream.prompt_total),
    });
  }
}
console.table(rows);
