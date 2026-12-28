// Phase 4 Layer 1 unit & regression tests for Adaptive Context Mode.
// Covers all 14 Task 4.6 cases + Python temp script naming conflict fix (no code.py shadowing).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { decideOutputPolicy, computeSourceBudget, isSourcePath, looksLikeTestLog } from "../src/core/policy/output-decision.ts";
import { selectSourceWindow, extractSymbolHints } from "../src/core/policy/source-window.ts";
import { extractTestLogEvidence } from "../src/core/policy/test-log.ts";
import { encodeClaudeShape, decode } from "../src/adapters/claude-code.ts";
import { handleHook } from "../src/core/hooks/dispatch.ts";
import { ctxExecute } from "../src/core/tools/execute.ts";
import { openDb, closeDb } from "../src/core/store/db.ts";
import { resolveProject } from "../src/core/project/resolve.ts";

function makeTempProject() {
  const root = mkdtempSync(join(tmpdir(), "acm-p4-test-"));
  const work = join(root, "work");
  const home = join(root, "home");
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: work });
  return { root, work, home, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makePythonFile(nLines = 300, targetAt = 52) {
  const lines = ['"""Sample module."""', "import os", "import sys", ""];
  while (lines.length < targetAt) {
    const idx = lines.length;
    lines.push(`def helper_${idx}(x):`);
    lines.push(`    value = x + ${idx}`);
    lines.push(`    return value * 2`);
    lines.push("");
  }
  lines.push("class TargetProcessor:");
  lines.push("    def process_special_token(self, payload, strict_mode=True):");
  lines.push("        # Unique target bug lives right here");
  lines.push("        if strict_mode and not payload:");
  lines.push("            raise ValueError('empty_special_payload')");
  lines.push("        normalized = payload.strip().replace('\\\\', '/')");
  lines.push("        return normalized");
  lines.push("");
  while (lines.length < nLines) {
    lines.push(`def filler_${lines.length}(a, b):`);
    lines.push(`    return a + b + ${lines.length}`);
    lines.push("");
  }
  return lines.join("\n");
}

test("1. Python temp script avoids shadowing stdlib `code` (no double execution)", async () => {
  const proj = makeTempProject();
  const customTmp = join(proj.root, "custom-tmp");
  mkdirSync(customTmp, { recursive: true });
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = customTmp;
  try {
    const project = resolveProject("claude-code", {
      env: { ...process.env, HOME: proj.home, CLAUDE_PROJECT_DIR: proj.work },
      argv: [],
      cwd: proj.work,
    });
    const counter = join(proj.work, "count.txt");
    writeFileSync(join(proj.work, "local_mod.py"), "MARKER = 'from_project'\n");
    const reply = await ctxExecute.handler(
      {
        language: "python",
        code: [
          "import pathlib, sys, code",
          `p = pathlib.Path(${JSON.stringify(counter)})`,
          "n = int(p.read_text()) if p.exists() else 0",
          "p.write_text(str(n + 1))",
          "sys.path.insert(0, '.')",
          "import local_mod",
          "assert hasattr(code, 'InteractiveConsole'), 'stdlib code shadowed!'",
          "print('OK', n + 1, local_mod.MARKER, sys.argv[0])",
        ].join("\n"),
      },
      { project, sessionId: "s-py", turn: 1, signal: new AbortController().signal, protocolVersion: "2025-03-26" },
    );
    assert.equal(reply.isError, false, reply.text);
    assert.match(reply.text, /OK 1 from_project/);
    assert.match(reply.text, /_ctx_exec_script\.py/);
    assert.equal(readFileSync(counter, "utf8"), "1");
    // JavaScript execution unaffected
    const jsReply = await ctxExecute.handler(
      { language: "javascript", code: "console.log('JS_OK')" },
      { project, sessionId: "s-py", turn: 2, signal: new AbortController().signal, protocolVersion: "2025-03-26" },
    );
    assert.equal(jsReply.isError, false);
    assert.match(jsReply.text, /JS_OK/);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    proj.cleanup();
  }
});

test("2. Output decision thresholds: small passthrough, ranged Read, budget vs adaptive", () => {
  assert.equal(isSourcePath("/tmp/foo.py"), true);
  assert.equal(isSourcePath("/tmp/notes.md"), false);

  const small = decideOutputPolicy({
    mode: "adaptive", canonicalTool: "Read", filePath: "a.py", input: {}, rawBytes: 5000, text: "x".repeat(5000), ranged: false, lostBet: false,
  });
  assert.equal(small.strategy, "passthrough");

  const medAdaptive = decideOutputPolicy({
    mode: "adaptive", canonicalTool: "Read", filePath: "a.py", input: {}, rawBytes: 10000, text: "x".repeat(10000), ranged: false, lostBet: false,
  });
  const medBudget = decideOutputPolicy({
    mode: "budget", canonicalTool: "Read", filePath: "a.py", input: {}, rawBytes: 10000, text: "x".repeat(10000), ranged: false, lostBet: false,
  });
  assert.equal(medAdaptive.strategy, "source");
  assert.equal(medBudget.strategy, "default");
  assert.equal(medAdaptive.budgetBytes, medBudget.budgetBytes);
  assert.equal(medBudget.budgetBytes, computeSourceBudget(10000));

  const ranged = decideOutputPolicy({
    mode: "adaptive", canonicalTool: "Read", filePath: "a.py", input: { offset: 1, limit: 50 }, rawBytes: 20000, text: "x".repeat(20000), ranged: true, lostBet: false,
  });
  assert.equal(ranged.strategy, "passthrough");
});

test("3. Empty file, empty log, UTF-8 Chinese multibyte, ultra-long single line, duplicate lines", () => {
  const emptyWin = selectSourceWindow("", { hintText: "foo", budgetBytes: 2048 });
  assert.equal(emptyWin.text, "");
  assert.equal(emptyWin.fallback, true);
  assert.equal(extractTestLogEvidence("", 2048), null);

  // UTF-8 Chinese multibyte integrity
  const zhSrc = Array.from({ length: 120 }, (_, i) =>
    i === 60 ? "def handle_中文符号(参数):\n    return '处理结果_' + str(参数)" : `def f_${i}():\n    return '中文注释第${i}行'`,
  ).join("\n");
  const zhWin = selectSourceWindow(zhSrc, { hintText: "check handle_中文符号", filePath: "m.py", budgetBytes: 1200 });
  assert.match(zhWin.text, /handle_中文符号/);
  assert.ok(!zhWin.text.includes("\uFFFD"), "must not split UTF-8 characters");

  // Ultra-long single line anchor exceeds budget -> omitted cleanly without breaching budget or falsifying line number
  const longLine = "def special_long_target(): return " + "x".repeat(5000);
  const longSrc = "a = 1\n" + longLine + "\nb = 2";
  const longWin = selectSourceWindow(longSrc, { hintText: "special_long_target", budgetBytes: 512 });
  assert.equal(longWin.reason, "single-line-exceeds-budget");
  assert.equal(longWin.text, "");
  assert.equal(longWin.startLine, 0);
  assert.equal(longWin.omittedLine?.line, 2);

  // Duplicate lines: claude-code.ts uses preferredStart to keep exact line number
  const dupContent = Array.from({ length: 120 }, (_, i) => (i === 95 ? "def unique_tail():\n    return None" : "    return None")).join("\n");
  const ev = decode({
    hook_event_name: "PostToolUse",
    session_id: "s-dup",
    cwd: "/tmp",
    tool_name: "Read",
    tool_input: { file_path: "/tmp/dup.py" },
    tool_response: { type: "text", file: { filePath: "/tmp/dup.py", content: dupContent, startLine: 1, numLines: 120, totalLines: 120 } },
  });
  const encoded = encodeClaudeShape(ev, { kind: "replace", output: "    return None\nCut, stored whole.", startLine: 97 }, true);
  const parsed = JSON.parse(encoded.stdout);
  assert.equal(parsed.hookSpecificOutput.updatedToolOutput.file.startLine, 97);
});

test("4. Contiguous source window preserves verbatim lines, enclosing def, and real line numbers", () => {
  const src = makePythonFile(280);
  const lines = src.split("\n");
  const win = selectSourceWindow(src, {
    hintText: "Fix ValueError in process_special_token when payload is empty",
    filePath: "src/pkg/target.py",
    budgetBytes: 2500,
    hardMaxBytes: 4096,
  });
  assert.equal(win.fallback, false);
  assert.match(win.text, /def process_special_token/);
  assert.match(win.text, /empty_special_payload/);
  // Every single line matches exact verbatim source line at win.startLine + offset
  const winLines = win.text.split("\n");
  for (let i = 0; i < winLines.length; i++) {
    assert.equal(winLines[i], lines[win.startLine - 1 + i], `line mismatch at ${win.startLine + i}`);
  }
  // Low-confidence search (symbol not in file) falls back cleanly to head window
  const miss = selectSourceWindow(src, {
    hintText: "zzznonsense_missing_symbol_xyz",
    filePath: "src/pkg/target.py",
    budgetBytes: 1500,
  });
  assert.equal(miss.fallback, true);
  assert.equal(miss.startLine, 1);
});

test("5. Extract structured test logs (pytest + line-runner) and reject ordinary prose", () => {
  const pytestOut = [
    "============================= test session starts ==============================",
    "platform darwin -- Python 3.9.25",
    "collected 50 items",
    "..............................................FFFF",
    "=================================== FAILURES ===================================",
    "_______________________________ test_case_alpha ________________________________",
    "src/_pytest/foo.py:42: AssertionError",
    "E   AssertionError: assert 1 == 2",
    "_______________________________ test_case_beta _________________________________",
    "src/_pytest/bar.py:99: ValueError",
    "E   ValueError: boom",
    "=========================== short test summary info ============================",
    "FAILED testing/test_a.py::test_case_alpha - AssertionError: assert 1 == 2",
    "FAILED testing/test_b.py::test_case_beta - ValueError: boom",
    "========================= 2 failed, 48 passed in 1.23s =========================",
  ].join("\n");
  assert.equal(looksLikeTestLog(pytestOut), true);
  const ext = extractTestLogEvidence(pytestOut, 2048);
  assert.ok(ext !== null);
  assert.equal(ext.kind, "pytest");
  assert.equal(ext.failureCount, 2);
  assert.match(ext.text, /test_case_alpha/);
  assert.match(ext.text, /src\/_pytest\/foo\.py:42/);
  assert.match(ext.text, /2 failed, 48 passed/);

  // Line runner (e.g., live tests-1)
  const runnerLines = [];
  for (let i = 0; i < 60; i++) runnerLines.push(`PASS case-${i}`);
  for (let i = 0; i < 12; i++) runnerLines.push(`FAIL bad-${i} timeout after 5s`);
  const lr = extractTestLogEvidence(runnerLines.join("\n"), 2048);
  assert.ok(lr !== null);
  assert.equal(lr.kind, "line-runner");
  assert.equal(lr.failureCount, 12);
  assert.match(lr.text, /12 failed, 60 passed/);

  // Ordinary prose mentioning ERROR must NOT be treated as a test log
  const prose = "The document explains what ERROR means in HTTP responses.\nAnother paragraph mentions FAILED login.\n".repeat(15);
  assert.equal(extractTestLogEvidence(prose, 2048), null);
});

test("6. End-to-end hook: Tier 1 large source handoff (24 KiB), Tier 2 (>64 KiB) range guidance, security containment, post-edit re-read", async () => {
  const proj = makeTempProject();
  const env = { ...process.env, HOME: proj.home, CLAUDE_PROJECT_DIR: proj.work, ACM_POLICY_MODE: "adaptive" };
  try {
    const medPath = join(proj.work, "med.py");
    writeFileSync(medPath, makePythonFile(1300, 620)); // ~20 KiB (Tier 1), target deep at line ~620
    const bigPath = join(proj.work, "big.py");
    writeFileSync(bigPath, makePythonFile(5200)); // > 80 KiB (Tier 2)
    const outsideDir = mkdtempSync(join(tmpdir(), "acm-p4-out-"));
    const outsidePath = join(outsideDir, "secret.py");
    writeFileSync(outsidePath, makePythonFile(1300)); // Truly outside containmentRoot (>16 KiB)

    // Record initial prompt
    await handleHook("claude-code", {
      hook_event_name: "UserPromptSubmit", session_id: "s-e2e", cwd: proj.work,
      prompt: "Please fix ValueError in process_special_token",
    }, env);

    // Tier 1 (16-64 KiB) allowed through PreToolUse
    const preTier1 = await handleHook("claude-code", {
      hook_event_name: "PreToolUse", session_id: "s-e2e", cwd: proj.work,
      tool_name: "Read", tool_input: { file_path: medPath }, tool_use_id: "tu_1",
    }, env);
    assert.equal(preTier1.stdout, "", "Tier 1 source Read should pass PreToolUse");

    // Tier 2 (>64 KiB) denied with targeted Suggested range
    const preTier2 = await handleHook("claude-code", {
      hook_event_name: "PreToolUse", session_id: "s-e2e", cwd: proj.work,
      tool_name: "Read", tool_input: { file_path: bigPath }, tool_use_id: "tu_2",
    }, env);
    const d2 = JSON.parse(preTier2.stdout);
    assert.equal(d2.hookSpecificOutput.permissionDecision, "deny");
    assert.match(d2.hookSpecificOutput.permissionDecisionReason, /Suggested range/);
    assert.match(d2.hookSpecificOutput.permissionDecisionReason, /process_special_token/);

    // Outside project remains denied with ranged route (never leaks ctx_execute file access)
    const preOut = await handleHook("claude-code", {
      hook_event_name: "PreToolUse", session_id: "s-e2e", cwd: proj.work,
      tool_name: "Read", tool_input: { file_path: outsidePath }, tool_use_id: "tu_3",
    }, env);
    const d3 = JSON.parse(preOut.stdout);
    assert.equal(d3.hookSpecificOutput.permissionDecision, "deny");
    assert.doesNotMatch(d3.hookSpecificOutput.permissionDecisionReason, /ctx_execute/);

    // PostToolUse replaces Tier 1 file with contiguous window + real line number
    const medText = readFileSync(medPath, "utf8");
    const postMed = await handleHook("claude-code", {
      hook_event_name: "PostToolUse", session_id: "s-e2e", cwd: proj.work,
      tool_name: "Read", tool_input: { file_path: medPath }, tool_use_id: "tu_1",
      tool_response: { type: "text", file: { filePath: medPath, content: medText, startLine: 1, numLines: medText.split("\n").length, totalLines: medText.split("\n").length } },
    }, env);
    const p1 = JSON.parse(postMed.stdout);
    const updFile = p1.hookSpecificOutput.updatedToolOutput.file;
    assert.match(updFile.content, /process_special_token/);
    assert.ok(updFile.startLine > 1, `expected startLine > 1, got ${updFile.startLine}`);
    assert.ok(Buffer.byteLength(updFile.content, "utf8") < Buffer.byteLength(medText, "utf8"));
    // Every real line before the handle line must match exact verbatim source line at startLine + i
    const origLines = medText.split("\n");
    const gotLines = updFile.content.split("\n");
    for (let i = 0; i < gotLines.length - 1; i++) {
      assert.equal(gotLines[i], origLines[updFile.startLine - 1 + i], `line mismatch at ${updFile.startLine + i}`);
    }

    // Verify full file is recoverable in SQLite store
    const project = resolveProject("claude-code", { env, argv: [], cwd: proj.work });
    const db = await openDb(project, { inCall: true });
    try {
      const cnt = db.raw.prepare("SELECT COUNT(*) AS n FROM sources WHERE session_id = ?").get("s-e2e");
      assert.ok(cnt.n >= 1, "replaced file must be indexed in SQLite");
    } finally {
      closeDb(db);
    }

    // Symbol extraction helper sanity check
    const hints = extractSymbolHints("Fix `TargetProcessor.process_special_token` raising ValueError", medPath);
    assert.ok(hints.exact.includes("process_special_token"));
    assert.ok(hints.exact.includes("ValueError"));

    // Graceful degradation when ACM_POLICY_MODE=adaptive_no_large denies Tier 1 again
    const envNoLarge = { ...env, ACM_POLICY_MODE: "adaptive_no_large" };
    const preNoLarge = await handleHook("claude-code", {
      hook_event_name: "PreToolUse", session_id: "s-e2e", cwd: proj.work,
      tool_name: "Read", tool_input: { file_path: medPath }, tool_use_id: "tu_4",
    }, envNoLarge);
    assert.equal(JSON.parse(preNoLarge.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.ok(existsSync(join(proj.work, "med.py")));
  } finally {
    if (typeof outsideDir === "string") rmSync(outsideDir, { recursive: true, force: true });
    proj.cleanup();
  }
});

test("7. Cross-tool readback marks lost-bet, while post-Edit re-read does NOT", async () => {
  const proj = makeTempProject();
  const env = { ...process.env, HOME: proj.home, CLAUDE_PROJECT_DIR: proj.work, ACM_POLICY_MODE: "adaptive" };
  try {
    const f1 = join(proj.work, "unmodified.py");
    const f2 = join(proj.work, "edited.py");
    writeFileSync(f1, makePythonFile(600, 300)); // ~10 KiB
    writeFileSync(f2, makePythonFile(600, 300)); // ~10 KiB
    const t1 = readFileSync(f1, "utf8");
    const t2 = readFileSync(f2, "utf8");

    await handleHook("claude-code", {
      hook_event_name: "UserPromptSubmit", session_id: "s-fb", cwd: proj.work,
      prompt: "Inspect process_special_token",
    }, env);
    // Replace both Reads first (places lost-bet watches)
    for (const [id, fp, txt] of [["r1", f1, t1], ["r2", f2, t2]]) {
      const r = await handleHook("claude-code", {
        hook_event_name: "PostToolUse", session_id: "s-fb", cwd: proj.work,
        tool_name: "Read", tool_input: { file_path: fp }, tool_use_id: id,
        tool_response: { type: "text", file: { filePath: fp, content: txt, startLine: 1, numLines: txt.split("\n").length, totalLines: txt.split("\n").length } },
      }, env);
      assert.ok(r.stdout.includes("updatedToolOutput"), `expected ${fp} to be replaced`);
    }

    // Edit f2 (wait briefly so created_at >= bet created_ts)
    await new Promise((r) => setTimeout(r, 15));
    await handleHook("claude-code", {
      hook_event_name: "PostToolUse", session_id: "s-fb", cwd: proj.work,
      tool_name: "Edit", tool_input: { file_path: f2, old_string: "a", new_string: "b" }, tool_use_id: "e2",
      tool_response: { filePath: f2, oldString: "a", newString: "b", originalFile: t2, structuredPatch: [] },
    }, env);
    await new Promise((r) => setTimeout(r, 30));

    // Bash cat on both files
    await handleHook("claude-code", {
      hook_event_name: "PostToolUse", session_id: "s-fb", cwd: proj.work,
      tool_name: "Bash", tool_input: { command: `cat ${f1}` }, tool_use_id: "b1",
      tool_response: { stdout: t1, stderr: "", interrupted: false },
    }, env);
    await handleHook("claude-code", {
      hook_event_name: "PostToolUse", session_id: "s-fb", cwd: proj.work,
      tool_name: "Bash", tool_input: { command: `cat ${f2}` }, tool_use_id: "b2",
      tool_response: { stdout: t2, stderr: "", interrupted: false },
    }, env);

    const project = resolveProject("claude-code", { env, argv: [], cwd: proj.work });
    const db = await openDb(project, { inCall: true });
    try {
      const m1 = db.raw.prepare("SELECT value FROM meta WHERE key = ?").get(`lostbet:s-fb:Read:${f1}`);
      const m2 = db.raw.prepare("SELECT value FROM meta WHERE key = ?").get(`lostbet:s-fb:Read:${f2}`);
      assert.ok(m1 !== undefined, "unmodified file Bash cat should mark lost-bet");
      assert.equal(JSON.parse(m1.value).reason, "cross-tool-read");
      assert.equal(m2, undefined, "post-Edit re-read must NOT mark lost-bet");
    } finally {
      closeDb(db);
    }
  } finally {
    proj.cleanup();
  }
});

test("8. Single ultra-long line obeys budget cap without fabricating a line number", async () => {
  const proj = makeTempProject();
  const env = { ...process.env, HOME: proj.home, CLAUDE_PROJECT_DIR: proj.work, ACM_POLICY_MODE: "adaptive" };
  try {
    const oneLine = "x".repeat(24576);
    const fp = join(proj.work, "one.js");
    writeFileSync(fp, oneLine);
    const res = await handleHook("claude-code", {
      hook_event_name: "PostToolUse", session_id: "s-one", cwd: proj.work,
      tool_name: "Read", tool_input: { file_path: fp }, tool_use_id: "tu_one",
      tool_response: { type: "text", file: { filePath: fp, content: oneLine, startLine: 1, numLines: 1, totalLines: 1 } },
    }, env);
    const upd = JSON.parse(res.stdout).hookSpecificOutput.updatedToolOutput.file;
    assert.ok(Buffer.byteLength(upd.content, "utf8") < 1024, `expected <1024 B, got ${Buffer.byteLength(upd.content, "utf8")}`);
    assert.match(upd.content, /exceeding window budget/);
    assert.ok(upd.startLine > 1, "omission notice must NOT carry fabricated line 1");
  } finally {
    proj.cleanup();
  }
});

test("9. Test-log guards: reject 130 ERROR service log lines; parse pytest -q collection error summary", () => {
  const serviceLog = "ERROR upstream unavailable, retrying in 30s\n".repeat(130);
  const pLog = decideOutputPolicy({
    mode: "adaptive", canonicalTool: "Bash", input: { command: "tail app.log" },
    text: serviceLog, rawBytes: Buffer.byteLength(serviceLog), ranged: false, lostBet: false,
  });
  assert.equal(pLog.strategy, "default", "service log must NOT trigger test-log strategy");
  assert.equal(extractTestLogEvidence(serviceLog, pLog.budgetBytes), null);

  const pytestCollect = "x".repeat(5000) + "\n=== ERRORS ===\n___ ERROR collecting test_a.py ___\nE   ImportError: x\n=== short test summary info ===\nERROR test_a.py\n1 error in 0.04s\n";
  const pPy = decideOutputPolicy({
    mode: "adaptive", canonicalTool: "Bash", input: { command: "pytest -q" },
    text: pytestCollect, rawBytes: Buffer.byteLength(pytestCollect), ranged: false, lostBet: false,
  });
  assert.equal(pPy.strategy, "default", "regular plugin uses the generic upstream selection path");
  const optIn = decideOutputPolicy({
    mode: "experimental_testlog", canonicalTool: "Bash", input: { command: "pytest -q" },
    text: pytestCollect, rawBytes: Buffer.byteLength(pytestCollect), ranged: false, lostBet: false,
  });
  assert.equal(optIn.strategy, "test-log");
  const ext = extractTestLogEvidence(pytestCollect, optIn.budgetBytes);
  assert.ok(ext !== null);
  assert.equal(ext.summaryLine, "1 error in 0.04s");
  assert.equal(ext.failureCount, 1);
  assert.match(ext.text, /ERROR test_a\.py/);
});

test("10. Symlink >64 KiB inside worktree does NOT trigger targetedRangeHint file read", async () => {
  const proj = makeTempProject();
  const extDir = mkdtempSync(join(tmpdir(), "acm-p4-sym-"));
  const env = { ...process.env, HOME: proj.home, CLAUDE_PROJECT_DIR: proj.work, ACM_POLICY_MODE: "adaptive" };
  try {
    const target = join(extDir, "secret_big.py");
    writeFileSync(target, makePythonFile(5200, 3000));
    const link = join(proj.work, "link_big.py");
    spawnSync("ln", ["-s", target, link]);
    await handleHook("claude-code", {
      hook_event_name: "UserPromptSubmit", session_id: "s-sym", cwd: proj.work,
      prompt: "Check process_special_token in link_big.py",
    }, env);
    const res = await handleHook("claude-code", {
      hook_event_name: "PreToolUse", session_id: "s-sym", cwd: proj.work,
      tool_name: "Read", tool_input: { file_path: link }, tool_use_id: "tu_sym",
    }, env);
    const hso = JSON.parse(res.stdout).hookSpecificOutput;
    assert.equal(hso.permissionDecision, "deny");
    assert.doesNotMatch(hso.permissionDecisionReason, /Suggested range/);
    assert.doesNotMatch(hso.permissionDecisionReason, /process_special_token/);
  } finally {
    rmSync(extDir, { recursive: true, force: true });
    proj.cleanup();
  }
});

test("11. Cross-tool readback: relative cat marks, error/compound commands do NOT mark", async () => {
  const proj = makeTempProject();
  const env = { ...process.env, HOME: proj.home, CLAUDE_PROJECT_DIR: proj.work, ACM_POLICY_MODE: "adaptive" };
  try {
    await handleHook("claude-code", {
      hook_event_name: "UserPromptSubmit", session_id: "s-ct", cwd: proj.work,
      prompt: "Inspect process_special_token",
    }, env);
    const names = ["rel.py", "err.py", "cmp.py"];
    for (const n of names) {
      const fp = join(proj.work, n);
      writeFileSync(fp, makePythonFile(600, 300));
      const txt = readFileSync(fp, "utf8");
      await handleHook("claude-code", {
        hook_event_name: "PostToolUse", session_id: "s-ct", cwd: proj.work,
        tool_name: "Read", tool_input: { file_path: fp }, tool_use_id: "r-" + n,
        tool_response: { type: "text", file: { filePath: fp, content: txt, startLine: 1, numLines: txt.split("\n").length, totalLines: txt.split("\n").length } },
      }, env);
    }
    // Relative single cat (success) -> SHOULD mark
    await handleHook("claude-code", {
      hook_event_name: "PostToolUse", session_id: "s-ct", cwd: proj.work,
      tool_name: "Bash", tool_input: { command: "cat rel.py" }, tool_use_id: "b-rel",
      tool_response: { stdout: "ok", stderr: "", interrupted: false },
    }, env);
    // Failed cat (is_error: true) -> must NOT mark
    await handleHook("claude-code", {
      hook_event_name: "PostToolUse", session_id: "s-ct", cwd: proj.work,
      tool_name: "Bash", tool_input: { command: "cat err.py" }, tool_use_id: "b-err",
      tool_response: { stdout: "", stderr: "permission denied", is_error: true },
    }, env);
    // Compound command -> must NOT mark
    await handleHook("claude-code", {
      hook_event_name: "PostToolUse", session_id: "s-ct", cwd: proj.work,
      tool_name: "Bash", tool_input: { command: "ls && cat cmp.py" }, tool_use_id: "b-cmp",
      tool_response: { stdout: "ok", stderr: "", interrupted: false },
    }, env);

    const project = resolveProject("claude-code", { env, argv: [], cwd: proj.work });
    const db = await openDb(project, { inCall: true });
    try {
      const mRel = db.raw.prepare("SELECT value FROM meta WHERE key = ?").get(`lostbet:s-ct:Read:${join(proj.work, "rel.py")}`);
      const mErr = db.raw.prepare("SELECT value FROM meta WHERE key = ?").get(`lostbet:s-ct:Read:${join(proj.work, "err.py")}`);
      const mCmp = db.raw.prepare("SELECT value FROM meta WHERE key = ?").get(`lostbet:s-ct:Read:${join(proj.work, "cmp.py")}`);
      assert.ok(mRel !== undefined, "relative cat should mark lost-bet");
      assert.equal(mErr, undefined, "failed cat must NOT mark lost-bet");
      assert.equal(mCmp, undefined, "compound command must NOT mark lost-bet");
    } finally {
      closeDb(db);
    }
  } finally {
    proj.cleanup();
  }
});

test("12. upstream mode never widens source Read budget or triggers re-chunking", async () => {
  const proj = makeTempProject();
  const env = { ...process.env, HOME: proj.home, CLAUDE_PROJECT_DIR: proj.work, ACM_POLICY_MODE: "upstream" };
  try {
    const fp = join(proj.work, "compat_like.py");
    const txt = makePythonFile(600, 300);
    writeFileSync(fp, txt);
    const res = await handleHook("claude-code", {
      hook_event_name: "PostToolUse", session_id: "s-up", cwd: proj.work,
      tool_name: "Read", tool_input: { file_path: fp }, tool_use_id: "toolu_01TestUpParity0000000001",
      tool_response: { type: "text", file: { filePath: fp, content: txt, startLine: 1, numLines: txt.split("\n").length, totalLines: txt.split("\n").length } },
    }, env);
    const upd = JSON.parse(res.stdout).hookSpecificOutput.updatedToolOutput.file;
    assert.ok(Buffer.byteLength(upd.content, "utf8") < 600, "upstream mode must keep compact 96 B stub");
    assert.ok(upd.content.split("\n").length <= 5, "upstream mode must keep 48 B chunks");
  } finally {
    proj.cleanup();
  }
});

test("source window includes a closing brace and expands on both sides of an equally ranked anchor", () => {
  const source = Array.from({ length: 150 }, (_, i) =>
    `export function ${i === 95 ? "estimateFee" : "option" + i}(n: number) {\n  return n + ${i};\n}\n`
  ).join("\n");
  const win = selectSourceWindow(source, { hintText: "Explain estimateFee", budgetBytes: 3000, filePath: "pricing.ts" });
  assert.match(win.text, /export function estimateFee\(n: number\) \{\n  return n \+ 95;\n\}/);
  assert.match(win.text, /option94\(/);
  assert.match(win.text, /option96\(/);
  assert.equal(win.text, source.split("\n").slice(win.startLine - 1, win.endLine).join("\n"));
  assert.ok(Buffer.byteLength(win.text) <= 3000);
});

test("a single keyword at either edge of a large BM25 block survives window selection", () => {
  for (const row of [1, 28, 48]) {
    const lines = Array.from({ length: 50 }, (_, i) =>
      '  ' + (i === row ? "currency" : "item" + i) + ': "' + "x".repeat(141) + '",');
    const source = lines.join("\n");
    const win = selectSourceWindow(source, {
      hintText: "Explain currency", filePath: "settings.ts",
      budgetBytes: computeSourceBudget(Buffer.byteLength(source)),
    });
    assert.ok(!win.fallback && win.matchedSymbols.includes("currency"), JSON.stringify([row, win.startLine, win.endLine]));
    assert.ok(win.startLine <= row + 1 && win.endLine >= row + 1);
    assert.equal(win.text, lines.slice(win.startLine - 1, win.endLine).join("\n"));
  }
});
