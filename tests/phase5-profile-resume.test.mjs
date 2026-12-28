// Phase 5.1 unit & stdio integration tests for:
//   1. Empty-history SessionStart resume hint suppression (evaluated strictly before shouldHint()).
//   2. Configurable 3-mode MCP tool profiles (full / coding / minimal).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

import { handleHook } from "../src/core/hooks/dispatch.ts";
import { failureOutput } from "../src/core/hooks/fallback.ts";
import { TOOLS, callExample, checkCall } from "../src/core/tools/registry.ts";
import {
  CONCISE_INSTRUCTIONS,
  PROFILE_TOOLS,
  filterRedirectForProfile,
  instructionsForProfile,
  resolveResumeHintMode,
  resolveToolProfile,
  selectToolsForProfile,
} from "../src/core/tools/profile.ts";
import { HOOK_FAIL_REDIRECT, RESUME_HINT_KEY } from "../src/core/contracts/constants.ts";
import { resolveProject } from "../src/core/project/resolve.ts";
import { openDb, closeDb, metaGet } from "../src/core/store/db.ts";
import { appendEvent } from "../src/core/journal/append.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function makeTempProject() {
  const root = mkdtempSync(join(tmpdir(), "acm-p5-test-"));
  const work = join(root, "work");
  const home = join(root, "home");
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: work });
  return { root, work, home, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeEnv(home, work, extra = {}) {
  return {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    CLAUDE_PROJECT_DIR: work,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ...extra,
  };
}

function runSessionStart(env, work, sessionId, source = "startup") {
  return handleHook(
    "claude-code",
    {
      hook_event_name: "SessionStart",
      session_id: sessionId,
      cwd: work,
      source,
    },
    env,
  );
}

test("SessionStart suppresses ctx_resume hint on brand-new empty session without writing marker", async () => {
  const proj = makeTempProject();
  try {
    const env = makeEnv(proj.home, proj.work);
    const out = await runSessionStart(env, proj.work, "sid-brand-new", "startup");
    assert.equal(out.exitCode, 0);
    assert.equal(out.stdout, "");

    // Must NOT have written a premature hint marker before shouldHint().
    const resolved = resolveProject("claude-code", { env, cwd: proj.work });
    const db = await openDb(resolved, { inCall: true });
    try {
      assert.equal(metaGet(db, `hint:${RESUME_HINT_KEY}:sid-brand-new`), null);
    } finally {
      closeDb(db);
    }

    // Adding a real journal row later MUST allow SessionStart to emit the hint!
    const db2 = await openDb(resolved, { inCall: true });
    try {
      appendEvent(db2, {
        session_id: "sid-brand-new",
        worktree: resolved.worktree,
        agent: "claude-code",
        kind: "prompt",
        tool: null,
        key: null,
        path: null,
        ok: 1,
        exit_code: null,
        bytes: 12,
        body: "previous ask",
        turn: 1,
        sandbox_bytes: 0,
        returned_bytes: 0,
      });
    } finally {
      closeDb(db2);
    }
    const out2 = await runSessionStart(env, proj.work, "sid-brand-new", "startup");
    assert.match(out2.stdout, /ctx_resume/);

    // Duplicate SessionStart for the same session must stay silent.
    const out3 = await runSessionStart(env, proj.work, "sid-brand-new", "startup");
    assert.equal(out3.stdout, "");
  } finally {
    proj.cleanup();
  }
});

test("SessionStart ignores rows from OTHER sessions in the same SQLite DB", async () => {
  const proj = makeTempProject();
  try {
    const env = makeEnv(proj.home, proj.work);
    const resolved = resolveProject("claude-code", { env, cwd: proj.work });
    const db = await openDb(resolved, { inCall: true });
    try {
      appendEvent(db, {
        session_id: "sid-other",
        worktree: resolved.worktree,
        agent: "claude-code",
        kind: "prompt",
        tool: null,
        key: null,
        path: null,
        ok: 1,
        exit_code: null,
        bytes: 10,
        body: "other work",
        turn: 1,
        sandbox_bytes: 0,
        returned_bytes: 0,
      });
    } finally {
      closeDb(db);
    }

    const out = await runSessionStart(env, proj.work, "sid-fresh", "startup");
    assert.equal(out.stdout, "");
  } finally {
    proj.cleanup();
  }
});

test("SessionStart preserves explicit source=resume, compact, and always ablation mode", async () => {
  const proj = makeTempProject();
  try {
    const env = makeEnv(proj.home, proj.work);

    // Explicit source="resume" hints even with zero journal rows.
    const res = await runSessionStart(env, proj.work, "sid-explicit-resume", "resume");
    assert.match(res.stdout, /ctx_resume/);

    // ACM_RESUME_HINT_MODE="always" restores baseline behavior.
    const always = await runSessionStart(
      makeEnv(proj.home, proj.work, { ACM_RESUME_HINT_MODE: "always" }),
      proj.work,
      "sid-always",
      "startup",
    );
    assert.match(always.stdout, /ctx_resume/);

    // source="compact" preserves compaction recovery path.
    const resolved = resolveProject("claude-code", { env, cwd: proj.work });
    const db = await openDb(resolved, { inCall: true });
    try {
      appendEvent(db, {
        session_id: "sid-compact",
        worktree: resolved.worktree,
        agent: "claude-code",
        kind: "prompt",
        tool: null,
        key: null,
        path: null,
        ok: 1,
        exit_code: null,
        bytes: 15,
        body: "compact task 42",
        turn: 1,
        sandbox_bytes: 0,
        returned_bytes: 0,
      });
    } finally {
      closeDb(db);
    }
    const cmp = await runSessionStart(env, proj.work, "sid-compact", "compact");
    assert.match(cmp.stdout, /ctx_resume|ctx_search|compact task 42/);
    assert.equal(resolveResumeHintMode({ ACM_RESUME_HINT_MODE: "always" }), "always");
    assert.equal(resolveResumeHintMode({}), "smart");
  } finally {
    proj.cleanup();
  }
});

test("Tool profiles register exact sets, preserve callExample/checkCall, and hide absent tools from hints", () => {
  assert.equal(resolveToolProfile({ ACM_TOOL_PROFILE: "full" }), "full");
  assert.equal(resolveToolProfile({ ACM_TOOL_PROFILE: "coding" }), "coding");
  assert.equal(resolveToolProfile({ ACM_TOOL_PROFILE: "minimal" }), "minimal");
  assert.equal(resolveToolProfile({}), "full", "unconfigured installs retain all upstream tools");
  assert.equal(resolveToolProfile({ ACM_TOOL_PROFILE: "unknown" }), "minimal");

  const fullTools = selectToolsForProfile(TOOLS, "full");
  const codingTools = selectToolsForProfile(TOOLS, "coding");
  const minimalTools = selectToolsForProfile(TOOLS, "minimal");

  assert.equal(fullTools.length, 9);
  assert.deepEqual(codingTools.map((t) => t.name), ["ctx_execute", "ctx_batch", "ctx_index", "ctx_search", "ctx_resume"]);
  assert.deepEqual(minimalTools.map((t) => t.name), ["ctx_execute", "ctx_index", "ctx_search", "ctx_resume"]);
  assert.deepEqual(PROFILE_TOOLS.coding, codingTools.map((t) => t.name));
  assert.deepEqual(PROFILE_TOOLS.minimal, minimalTools.map((t) => t.name));

  // Every included tool keeps exact callExample() and checkCall() error recovery line.
  const fullByName = new Map(fullTools.map((t) => [t.name, t]));
  for (const list of [codingTools, minimalTools]) {
    for (const tool of list) {
      assert.equal(callExample(tool), callExample(fullByName.get(tool.name)));
      if (tool.name !== "ctx_resume") {
        const badInput = tool.name === "ctx_index" ? { path: 123 } : {};
        const bad = checkCall(tool, badInput);
        assert.equal(bad.ok, false, `${tool.name} should reject bad input`);
        assert.match(bad.line, new RegExp(tool.name));
      }
      assert.ok(tool.description.length < fullByName.get(tool.name).description.length);
    }
  }

  // Instructions and fallback redirects must not advertise hidden tools.
  const hiddenOps = ["ctx_stats", "ctx_doctor", "ctx_upgrade", "ctx_purge"];
  for (const h of hiddenOps) {
    assert.ok(!CONCISE_INSTRUCTIONS.includes(h));
  }
  assert.ok(!CONCISE_INSTRUCTIONS.includes("ctx_batch"));
  assert.equal(instructionsForProfile("FULL", "full"), "FULL");
  assert.equal(instructionsForProfile("FULL", "coding"), CONCISE_INSTRUCTIONS);
  assert.ok(!filterRedirectForProfile(HOOK_FAIL_REDIRECT.shell, "minimal").includes("ctx_batch"));
  assert.ok(filterRedirectForProfile(HOOK_FAIL_REDIRECT.shell, "coding").includes("ctx_batch"));

  const fbMinimal = failureOutput(
    "claude-code",
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "cat big.log" } },
    new Error("boom"),
    "/tmp",
    { ACM_TOOL_PROFILE: "minimal" },
  );
  assert.ok(!fbMinimal.stdout.includes("ctx_batch"));
  assert.doesNotMatch(fbMinimal.stdout, /ctx_doctor/, "recovery advice must not point to an absent tool");
});

async function mcpRoundTrip(serverPath, env, calls = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath, "--agent", "claude-code"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    let stderr = "";
    const replies = new Map();
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.stdout.on("data", (d) => {
      buf += d.toString();
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("{")) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) replies.set(msg.id, msg);
      }
      if (replies.has(99)) {
        child.stdin.end();
      }
    });
    child.on("error", reject);
    child.on("close", () => resolve({ replies, stderr }));

    const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    calls.forEach((c, idx) => send({ jsonrpc: "2.0", id: 10 + idx, method: "tools/call", params: c }));
    send({ jsonrpc: "2.0", id: 99, method: "ping" });
  });
}

test("built release-out/server.mjs exposes exact tools/list and executes calls across all 4 profiles", async () => {
  const proj = makeTempProject();
  const serverPath = join(REPO_ROOT, "release-out", "server.mjs");
  try {
    const cases = [
      ["full", 9],
      ["coding", 5],
      ["minimal", 4],
      ["hook-only", 0],
    ];
    for (const [profile, count] of cases) {
      const env = makeEnv(proj.home, proj.work, { ACM_TOOL_PROFILE: profile });
      const { replies } = await mcpRoundTrip(serverPath, env, [
        { name: "ctx_execute", arguments: { language: "shell", code: "echo PROFILE_OK" } },
        { name: "ctx_resume", arguments: {} },
      ]);
      const init = replies.get(1);
      const list = replies.get(2);
      assert.equal(list.result.tools.length, count, `${profile} tool count`);
      if (profile === "hook-only") {
        assert.equal(init.result.instructions ?? "", "");
        for (const id of [10, 11]) {
          const response = replies.get(id);
          assert.ok(response?.error || response?.result?.isError, "hidden tools cannot be called");
        }
        continue;
      }
      if (profile === "minimal") {
        assert.ok(!list.result.tools.some((t) => t.name === "ctx_batch"));
      }
      if (profile !== "full") {
        assert.equal(init.result.instructions, CONCISE_INSTRUCTIONS);
        assert.ok(!list.result.tools.some((t) => ["ctx_doctor", "ctx_stats", "ctx_upgrade", "ctx_purge"].includes(t.name)));
      }
      assert.match(replies.get(10).result.content[0].text, /PROFILE_OK/);
      assert.equal(replies.get(11).result.isError, false);
    }
  } finally {
    proj.cleanup();
  }
});

test("Claude Code maintenance points to a local rebuild and leaves upstream installations alone", async () => {
  const proj = makeTempProject();
  try {
    const env = makeEnv(proj.home, proj.work);
    const { replies } = await mcpRoundTrip(join(REPO_ROOT, "release-out", "server.mjs"), env, [
      { name: "ctx_upgrade", arguments: {} },
      { name: "ctx_upgrade", arguments: { mode: "uninstall" } },
    ]);
    const desc = replies.get(2).result.tools.find(t => t.name === "ctx_upgrade").description;
    assert.match(desc, /local build/i);
    const update = replies.get(10).result.content[0].text;
    const uninstall = replies.get(11).result.content[0].text;
    assert.match(update, /npm run build/);
    assert.match(uninstall, /--plugin-dir/);
    assert.doesNotMatch(update + uninstall, /context-mode@context-mode|marketplace update/);
    const { d1UpdateCommand } = await import("../src/core/tools/doctor.ts");
    assert.match(d1UpdateCommand("claude-code", env, undefined), /npm run build/);
  } finally {
    proj.cleanup();
  }
});
