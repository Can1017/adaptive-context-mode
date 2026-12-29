// Recalculate tables from anonymized aggregate counts, without provider requests.
import counts from "../results/development.json" with { type: "json" };
import indep from "../results/independent-verification.json" with { type: "json" };
import assert from "node:assert/strict";

const delta = (a, b) => ((a / b - 1) * 100).toFixed(1) + "%";

console.log("Development aggregate (b42ca5c0, Terra):");
const devRows = [];
for (const [suite, arms] of Object.entries(counts)) {
  for (const [arm, x] of Object.entries(arms)) {
    assert.ok(x.sessions === arms.native.sessions && x.solved <= x.sessions && x.cache_total <= x.prompt_total);
    devRows.push({
      suite, arm, solved: x.solved + "/" + x.sessions, requests: x.requests, input: x.prompt_total,
      vsNative: delta(x.prompt_total, arms.native.prompt_total),
      vsUpstream: delta(x.prompt_total, arms.upstream.prompt_total),
    });
  }
}
console.table(devRows);

console.log("\nIndependent verification aggregate (empty-session resume suppression, 9 tools):");
const indRows = [];
const pushGroup = (label, total, arms) => {
  for (const [arm, x] of Object.entries(arms)) {
    assert.ok(x.solved <= total);
    indRows.push({
      suite: label, arm, solved: x.solved + "/" + total, requests: x.requests, input: x.prompt_total,
      vsNative: delta(x.prompt_total, arms.native.prompt_total),
      vsUpstream: delta(x.prompt_total, arms.upstream.prompt_total),
    });
  }
};
pushGroup("terra_live_20x2", indep.terra_live_20x2.sessions_per_arm, indep.terra_live_20x2.arms);
pushGroup("terra_verified_18_r1", indep.terra_verified_18x2.tasks, indep.terra_verified_18x2.repeat1);
pushGroup("terra_verified_18_r2", indep.terra_verified_18x2.tasks, indep.terra_verified_18x2.repeat2);
pushGroup("sol_verified_17", indep.sol_verified_17_paired.paired_tasks, indep.sol_verified_17_paired.arms);
console.table(indRows);
