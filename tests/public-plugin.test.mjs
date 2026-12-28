import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const bundle = join(root, "release-out");
const read = (file) => readFileSync(join(bundle, file), "utf8");

test("the built Claude Code plugin identifies this derivative and needs no Python middleware", () => {
  const manifest = JSON.parse(read(".claude-plugin/plugin.json"));
  assert.match(manifest.description, /Adaptive/);
  assert.equal(manifest.repository, "https://github.com/Can1017/adaptive-context-mode");
  assert.match(read("README.md"), /Modified/);
  assert.equal(read("LICENSE"), readFileSync(join(root, "LICENSE"), "utf8"));
  assert.ok(!readdirSync(bundle, { recursive: true }).some(p => p.endsWith(".py")));
  assert.equal(JSON.parse(read("package.json")).private, true);
  assert.ok(manifest.mcpServers["context-mode"]);
  assert.ok(JSON.parse(read(manifest.hooks)).hooks.PostToolUse);
});

test("offline demo observes a contiguous exact window, a ranged read and then an intact full read", () => {
  const raw = execFileSync(process.execPath, ["examples/readback.mjs"], { cwd: root, encoding: "utf8" });
  const report = JSON.parse(raw);
  assert.equal(report.emptySessionHint, false);
  assert.equal(report.exactLines, true);
  assert.equal(report.completeTarget, true);
  assert.ok(report.firstLine > 1 && report.lastLine < report.fileLines);
  assert.ok(report.firstLine <= report.targetLine && report.lastLine >= report.targetLine);
  assert.equal(report.rangePassedThrough, true);
  assert.equal(report.repeatPassedThrough, true);
  assert.ok(report.firstResultBytes < report.originalBytes);
});

test("Claude Code install directory loads only its own hook map and preserves upstream notices", () => {
  const dist = join(root, "dist", "claude-code");
  const readDist = (name) => readFileSync(join(dist, name), "utf8");
  const plugin = JSON.parse(readDist(".claude-plugin/plugin.json"));
  const map = JSON.parse(readDist(plugin.hooks)).hooks;
  assert.ok(map.SessionStart && map.PostToolUse && map.PreToolUse);
  const files = readdirSync(dist, { recursive: true });
  assert.ok(!files.includes(join("hooks", "hooks.json")));
  for (const name of ["LICENSE", "hook.mjs", "server.mjs", "search.mjs", "run.mjs"]) {
    assert.equal(readDist(name), read(name));
  }
});
