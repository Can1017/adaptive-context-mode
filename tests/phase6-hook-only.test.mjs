// Tests for hook-only zero-MCP coding mode in Adaptive Context Mode.
// Verifies: zero tools/instructions, zero ctx_* leaks across all hooks/fallback,
// Tier 1 source window with native Read/Grep pointer, Tier 2 native range deny,
// and dynamic Bash test-log replacement gated strictly on a verified evidence file.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { handleHook } from "../src/core/hooks/dispatch.ts";
import { failureOutput } from "../src/core/hooks/fallback.ts";
import { TOOLS } from "../src/core/tools/registry.ts";
import {
  PROFILE_TOOLS,
  filterRedirectForProfile,
  instructionsForProfile,
  isHookOnlyProfile,
  resolveToolProfile,
  selectToolsForProfile,
} from "../src/core/tools/profile.ts";
import { HOOK_FAIL_REDIRECT } from "../src/core/contracts/constants.ts";
import { resolveProject } from "../src/core/project/resolve.ts";
import { openDb, closeDb } from "../src/core/store/db.ts";
import { appendEvent } from "../src/core/journal/append.ts";

function makeTempProject() {
  const root = mkdtempSync(join(tmpdir(), "acm-hook-only-"));
  const work = join(root, "work");
  const home = join(root, "home");
  const evidence = join(root, "evidence");
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: work });
  return { root, work, home, evidence, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeEnv(home, work, extra = {}) {
  return {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    CLAUDE_PROJECT_DIR: work,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ACM_TOOL_PROFILE: "hook-only",
    ...extra,
  };
}

function makePythonSource(lines = 480) {
  const parts = ['"""Sample module."""\n'];
  for (let i = 0; i < Math.floor(lines / 10); i++) {
    parts.push(
      `def helper_func_${i}(x, y):\n` +
      `    """Compute step ${i} for value."""\n` +
      `    total = x + y + ${i}\n` +
      `    if total > 100:\n` +
      `        return total - ${i}\n` +
      `    return total * 2\n\n`,
    );
  }
  return parts.join("");
}

function makePytestFailureLog() {
  const lines = [
    "============================= test session starts ==============================",
    "collected 40 items",
    "",
  ];
  for (let i = 0; i < 6; i++) {
    lines.push("test_mod.py::test_fail_" + i + " FAILED");
  }
  lines.push("=================================== FAILURES ===================================");
  for (let i = 0; i < 6; i++) {
    lines.push(`_________________________________ test_fail_${i} _________________________________`);
    lines.push(`    def test_fail_${i}():`);
    lines.push(`>       assert compute(${i}) == ${i + 100}`);
    lines.push(`E       AssertionError: assert ${i} == ${i + 100}`);
    lines.push(`test_mod.py:${20 + i}: AssertionError`);
    lines.push("    " + "padding detail line ".repeat(25));
  }
  lines.push("=========================== short test summary info ============================");
  for (let i = 0; i < 6; i++) {
    lines.push(`FAILED test_mod.py::test_fail_${i} - AssertionError: assert ${i} == ${i + 100}`);
  }
  lines.push("========================= 6 failed, 34 passed in 1.23s =========================");
  return lines.join("\n");
}

test("hook-only profile registers zero MCP tools and neutralizes instructions/redirects", () => {
  assert.equal(resolveToolProfile({ ACM_TOOL_PROFILE: "hook-only" }), "hook-only");
  assert.equal(isHookOnlyProfile({ ACM_TOOL_PROFILE: "hook-only" }), true);
  assert.equal(isHookOnlyProfile({ ACM_TOOL_PROFILE: "minimal" }), false);
  assert.deepEqual(PROFILE_TOOLS["hook-only"], []);
  assert.deepEqual(selectToolsForProfile(TOOLS, "hook-only"), []);
  assert.equal(instructionsForProfile("FULL INSTRUCTIONS", "hook-only"), "");
  for (const text of Object.values(HOOK_FAIL_REDIRECT)) {
    const filtered = filterRedirectForProfile(text, "hook-only");
    assert.ok(!filtered.includes("ctx_"), `leaked ctx_ in ${filtered}`);
  }
  // failureOutput on Read must not mention ctx_doctor/ctx_execute; on Bash must allow.
  const proj = makeTempProject();
  try {
    const bigFile = join(proj.work, "huge.py");
    writeFileSync(bigFile, makePythonSource(1800), "utf8");
    const env = makeEnv(proj.home, proj.work);
    const readFb = failureOutput(
      "claude-code",
      { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: bigFile } },
      new Error("boom"),
      proj.work,
      env,
    );
    assert.ok(!readFb.stdout.includes("ctx_"), `read fallback leaked ctx_: ${readFb.stdout}`);
    assert.match(readFb.stdout, /offset and limit/);

    const bashFb = failureOutput(
      "claude-code",
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } },
      new Error("boom"),
      proj.work,
      env,
    );
    assert.equal(bashFb.stdout, "");
  } finally {
    proj.cleanup();
  }
});

test("hook-only SessionStart suppresses resume hint even with existing history and resume source", async () => {
  const proj = makeTempProject();
  try {
    const env = makeEnv(proj.home, proj.work);
    const resolved = resolveProject("claude-code", { env, cwd: proj.work });
    const db = await openDb(resolved, { inCall: true });
    try {
      appendEvent(db, {
        session_id: "sid-hist",
        worktree: resolved.worktree,
        agent: "claude-code",
        kind: "prompt",
        tool: null,
        key: null,
        path: null,
        ok: 1,
        exit_code: null,
        bytes: 12,
        body: "prior work 1",
        turn: 1,
        sandbox_bytes: 0,
        returned_bytes: 0,
      });
    } finally {
      closeDb(db);
    }
    const out1 = await handleHook("claude-code", { hook_event_name: "SessionStart", session_id: "sid-hist", cwd: proj.work, source: "startup" }, env);
    const out2 = await handleHook("claude-code", { hook_event_name: "SessionStart", session_id: "sid-hist", cwd: proj.work, source: "resume" }, env);
    const out3 = await handleHook("claude-code", { hook_event_name: "SessionStart", session_id: "sid-hist", cwd: proj.work, source: "compact" }, env);
    assert.equal(out1.stdout, "");
    assert.equal(out2.stdout, "");
    assert.ok(!out3.stdout.includes("ctx_"), `compact leaked ctx_: ${out3.stdout}`);
  } finally {
    proj.cleanup();
  }
});

test("hook-only allows Tier 1 source Read (16-64 KiB) and replaces with contiguous window + native pointer", async () => {
  const proj = makeTempProject();
  try {
    const src = makePythonSource(1200); // ~20-22 KiB
    const srcBytes = Buffer.byteLength(src, "utf8");
    assert.ok(srcBytes > 16384 && srcBytes < 65536, `expected Tier 1 size, got ${srcBytes}`);
    const file = join(proj.work, "module.py");
    writeFileSync(file, src, "utf8");
    const env = makeEnv(proj.home, proj.work);

    await handleHook("claude-code", {
      hook_event_name: "UserPromptSubmit",
      session_id: "sid-t1",
      cwd: proj.work,
      prompt: "inspect helper_func_90 in module.py",
    }, env);

    // Wait briefly for detached prompt write to commit so PostToolUse reads the symbol hint.
    await new Promise((r) => setTimeout(r, 80));

    const pre = await handleHook("claude-code", {
      hook_event_name: "PreToolUse",
      session_id: "sid-t1",
      cwd: proj.work,
      tool_name: "Read",
      tool_input: { file_path: file },
    }, env);
    assert.equal(pre.stdout, "", "Tier 1 source Read must pass PreToolUse in hook-only mode");

    const lines = src.split("\n");
    const post = await handleHook("claude-code", {
      hook_event_name: "PostToolUse",
      session_id: "sid-t1",
      cwd: proj.work,
      tool_name: "Read",
      tool_use_id: "call_read_1",
      tool_input: { file_path: file },
      tool_response: {
        type: "text",
        file: { filePath: file, content: src, numLines: lines.length, startLine: 1, totalLines: lines.length },
      },
    }, env);
    assert.ok(post.stdout.includes("updatedToolOutput"), "PostToolUse should replace with source window");
    assert.ok(!post.stdout.includes("ctx_"), `PostToolUse leaked ctx_: ${post.stdout}`);
    assert.match(post.stdout, /Read\(file_path, offset, limit\)/);
    assert.match(post.stdout, /helper_func_90/);
    const parsed = JSON.parse(post.stdout);
    const updated = parsed.hookSpecificOutput.updatedToolOutput.file;
    assert.ok(updated.startLine > 1, `expected targeted startLine > 1, got ${updated.startLine}`);
    assert.ok(Buffer.byteLength(updated.content, "utf8") < srcBytes);
  } finally {
    proj.cleanup();
  }
});

test("hook-only Tier 2 source Read (>64 KiB) and WebFetch never mention ctx_* tools", async () => {
  const proj = makeTempProject();
  try {
    const src = makePythonSource(4500); // >64 KiB
    const file = join(proj.work, "big.py");
    writeFileSync(file, src, "utf8");
    const env = makeEnv(proj.home, proj.work);

    const preRead = await handleHook("claude-code", {
      hook_event_name: "PreToolUse",
      session_id: "sid-t2",
      cwd: proj.work,
      tool_name: "Read",
      tool_input: { file_path: file },
    }, env);
    assert.ok(preRead.stdout.includes("deny"));
    assert.ok(!preRead.stdout.includes("ctx_"), `Tier 2 Read deny leaked ctx_: ${preRead.stdout}`);
    assert.match(preRead.stdout, /offset/);

    const preFetch = await handleHook("claude-code", {
      hook_event_name: "PreToolUse",
      session_id: "sid-t2",
      cwd: proj.work,
      tool_name: "WebFetch",
      tool_input: { url: "https://example.com/docs" },
    }, env);
    assert.equal(preFetch.stdout, "", "WebFetch redirect to ctx_index must be allowed in hook-only mode");
  } finally {
    proj.cleanup();
  }
});

test("hook-only Bash test-log replaces ONLY with verified evidence file and passes through otherwise", async () => {
  const proj = makeTempProject();
  try {
    const log = makePytestFailureLog();
    assert.ok(Buffer.byteLength(log, "utf8") > 4096);

    // Without ACM_EVIDENCE_DIR and without persistedOutputPath -> MUST passthrough!
    const experimental = { ACM_POLICY_MODE: "experimental_testlog" };
    const envNoEv = makeEnv(proj.home, proj.work, experimental);
    const pass = await handleHook("claude-code", {
      hook_event_name: "PostToolUse",
      session_id: "sid-bash-1",
      cwd: proj.work,
      tool_name: "Bash",
      tool_use_id: "call_bash_no_ev",
      tool_input: { command: "pytest -q" },
      tool_response: { stdout: log, stderr: "", interrupted: false },
    }, envNoEv);
    assert.equal(pass.stdout, "", "without reliable evidence file, hook-only must passthrough");

    // With ACM_EVIDENCE_DIR -> saves verified raw evidence and returns structured digest + native pointer.
    const envDefault = makeEnv(proj.home, proj.work, { ACM_EVIDENCE_DIR: proj.evidence });
    for (const command of ["pytest -q", "pytest --durations=5", "cat saved-ci.log"]) {
      const result = await handleHook("claude-code", {
        hook_event_name: "PostToolUse", session_id: "sid-default", cwd: proj.work,
        tool_name: "Bash", tool_use_id: "call_default",
        tool_input: { command }, tool_response: { stdout: log, stderr: "", interrupted: false },
      }, envDefault);
      assert.equal(result.stdout, "", "a pytest-shaped log must not opt the user into a failure summary");
    }
    const envWithEv = { ...envDefault, ...experimental };
    const rep = await handleHook("claude-code", {
      hook_event_name: "PostToolUse",
      session_id: "sid-bash-2",
      cwd: proj.work,
      tool_name: "Bash",
      tool_use_id: "call_bash_ev_1",
      tool_input: { command: "pytest -q" },
      tool_response: { stdout: log, stderr: "", interrupted: false },
    }, envWithEv);
    assert.ok(rep.stdout.includes("updatedToolOutput"));
    assert.ok(!rep.stdout.includes("ctx_"), `Bash replacement leaked ctx_: ${rep.stdout}`);
    assert.match(rep.stdout, /6 failed, 34 passed/);
    assert.match(rep.stdout, /Read\(file_path, offset, limit\)/);
    const savedPath = join(proj.evidence, "bash-call_bash_ev_1.log");
    assert.equal(readFileSync(savedPath, "utf8"), log);

    // Non-test-log generic Bash output -> MUST passthrough even with ACM_EVIDENCE_DIR.
    const generic = "line of output\n".repeat(400);
    const genOut = await handleHook("claude-code", {
      hook_event_name: "PostToolUse",
      session_id: "sid-bash-2",
      cwd: proj.work,
      tool_name: "Bash",
      tool_use_id: "call_bash_gen",
      tool_input: { command: "echo lots" },
      tool_response: { stdout: generic, stderr: "", interrupted: false },
    }, envWithEv);
    assert.equal(genOut.stdout, "", "unrecognized dynamic output must passthrough in hook-only mode");
  } finally {
    proj.cleanup();
  }
});

test("no file-specific evidence: pass a medium file intact, without recording a replacement", async () => {
  const proj = makeTempProject();
  try {
    const src = makePythonSource(600);
    assert.ok(Buffer.byteLength(src) > 6144 && Buffer.byteLength(src) <= 16384);
    const file = join(proj.work, "opaque.py");
    writeFileSync(file, src);
    for (const profile of ["hook-only", "minimal"]) {
      const env = makeEnv(proj.home, proj.work, { ACM_TOOL_PROFILE: profile });
      const response = await handleHook("claude-code", {
        hook_event_name: "PostToolUse", session_id: "no-symbol-" + profile,
        cwd: proj.work, tool_name: "Read", tool_use_id: "unhinted",
        tool_input: { file_path: file },
        tool_response: { type: "text", file: { filePath: file, content: src, startLine: 1, numLines: src.split("\n").length, totalLines: src.split("\n").length } },
      }, env);
      assert.equal(response.stdout, "");
      const db = await openDb(resolveProject("claude-code", { env, cwd: proj.work }), { inCall: true });
      try {
        assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM sources WHERE session_id = ?").get("no-symbol-" + profile).n, 0);
      } finally {
        closeDb(db);
      }
    }
  } finally { proj.cleanup(); }
});

test("hook-only compact preserves user identifiers and never redirects long requests into an inaccessible journal", async () => {
  const proj = makeTempProject();
  try {
    const env = makeEnv(proj.home, proj.work);
    for (const size of [1, 235, 900]) {
      const body = "Inspect src/ctx_parser.py and ctx_token(x) " + "词".repeat(size);
      const args = { session_id: "compact-" + size, cwd: proj.work };
      await handleHook("claude-code", { ...args, hook_event_name: "UserPromptSubmit", prompt: body }, env);
      const out = await handleHook("claude-code", { ...args, hook_event_name: "SessionStart", source: "compact" }, env);
      const text = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
      if (size < 900) assert.ok(text.includes("now: Inspect src/ctx_parser.py and ctx_token(x) "));
      assert.ok(Buffer.byteLength(text) <= 2048);
      assert.doesNotMatch(text, /ctx_resume\(|ctx_search\(|\uFFFD/);
      if (size < 900) assert.ok(text.includes(body));
      else {
        assert.match(text, /ask the user for the full request/);
        assert.doesNotMatch(text, /Inspect src/, "do not present a partial instruction as a user request");
      }
    }
  } finally {
    proj.cleanup();
  }
});
