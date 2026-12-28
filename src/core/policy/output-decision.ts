// Phase 4: lightweight output classification and dynamic return-budget policy.
// Pure logic, no external services, no repo/task-specific hardcoding.
import {
  ADAPTIVE_LOG as LOG,
  SOURCE_PASSTHROUGH_BYTES, SOURCE_WINDOW_MIN_BYTES, SOURCE_WINDOW_MAX_BYTES,
  SOURCE_WINDOW_HARD_MAX_BYTES, SOURCE_BUDGET_RATIO, SOURCE_PASSTHROUGH_RATIO,
  SOURCE_RATIO_PASS_CAP, LARGE_SOURCE_MAX_BYTES, LARGE_SOURCE_INSPECT_CAP,
  TEST_LOG_MIN_BYTES, TEST_LOG_MAX_BYTES,
} from "../contracts/constants.ts";
export {
  SOURCE_PASSTHROUGH_BYTES, SOURCE_WINDOW_MIN_BYTES, SOURCE_WINDOW_MAX_BYTES,
  SOURCE_WINDOW_HARD_MAX_BYTES, SOURCE_BUDGET_RATIO, SOURCE_PASSTHROUGH_RATIO,
  SOURCE_RATIO_PASS_CAP, LARGE_SOURCE_MAX_BYTES, LARGE_SOURCE_INSPECT_CAP,
  TEST_LOG_MIN_BYTES, TEST_LOG_MAX_BYTES,
} from "../contracts/constants.ts";
import { extname } from "node:path";
import { OUTPUT_CAP, RANGE_READ_TOOLS, REPLACE_RETURN_BYTES, REPLACE_TRIGGER_BYTES } from "../contracts/constants.ts";
import { isTestLogEnabled, type PolicyMode } from "./observe.ts";

export type OutputType = "source" | "test-log" | "structured" | "text";
export type OutputStrategy = "passthrough" | "source" | "test-log" | "default";

export interface OutputDecision {
  strategy: OutputStrategy;
  outputType: OutputType;
  budgetBytes: number;
  reason: string;
}

const SOURCE_EXTS: ReadonlySet<string> = new Set([
  ".py", ".pyi", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".go", ".rs", ".java", ".kt", ".scala", ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp",
  ".cs", ".rb", ".php", ".swift", ".sh", ".bash", ".zsh", ".sql", ".lua", ".zig", ".elixir", ".ex", ".exs",
]);

const TEST_CMD_MARKERS = [
  "pytest", "py.test", "run-tests", "run_tests", "unittest", "nosetests",
  "vitest", "jest", "mocha", "node --test", "go test", "cargo test", "ctest", "rspec",
];

export function isSourcePath(filePath: string | undefined): boolean {
  if (!filePath || filePath === "") return false;
  return SOURCE_EXTS.has(extname(filePath).toLowerCase());
}

export function isTestCommand(canonicalTool: string, input: Record<string, unknown>): boolean {
  if (canonicalTool !== "Bash" && canonicalTool !== "ctx_execute") return false;
  const cmd = String(input.command ?? input.code ?? "").toLowerCase();
  if (cmd === "") return false;
  // Exclude simple file inspection / grep commands that happen to mention a test runner name.
  const first = cmd.trim().split(/\s+/)[0] ?? "";
  if (first === "cat" || first === "sed" || first === "head" || first === "tail" || first === "grep" || first === "wc" || first === "git") {
    return false;
  }
  return TEST_CMD_MARKERS.some((m) => cmd.includes(m));
}

/**
 * Conservative test-log detector.
 * Requires unambiguous pytest numeric summary OR structured line-runner output with BOTH
 * failure lines AND passing/skip lines (so uniform service logs repeating ERROR never match).
 */
export function looksLikeTestLog(text: string): boolean {
  if (text.length < LOG.minChars) return false;
  // Pytest markers: must have a numeric summary line (`N failed`, `N error(s)`, `N passed`, `no tests ran`).
  const hasPytestSummary =
    /(?:^|\s)\d+\s+(?:failed|passed|error|errors|skipped|xfailed|xpassed|deselected)\b.*\bin\s+\d+(?:\.\d+)?s\b/im.test(text) ||
    /^==+\s+(?:\d+\s+(?:failed|passed|error|errors|skipped)|no tests ran)\b.*==+$/im.test(text);
  if (hasPytestSummary) {
    return true;
  }
  // Structured line-based test runners: must have FAIL/ERROR AND at least one PASS/OK/ok/SKIP line.
  const lines = text.split("\n");
  let failLines = 0;
  let passOrSkipLines = 0;
  const cap = Math.min(lines.length, LOG.scanLines);
  let nonEmpty = 0;
  for (let i = 0; i < cap; i++) {
    const l = lines[i].trim();
    if (l === "") continue;
    nonEmpty++;
    if (/^(?:FAIL|FAILED|ERROR)\b[:\s]/.test(l)) failLines++;
    else if (/^(?:PASS|PASSED|OK|ok|pass|passed|SKIP|skip|SKIPPED|skipped|XFAIL|xfail)\b[:\s]/.test(l)) passOrSkipLines++;
  }
  const total = failLines + passOrSkipLines;
  return failLines >= 1 && passOrSkipLines >= 1 && total >= LOG.minRecords && (nonEmpty > 0 && total / nonEmpty >= LOG.minFraction);
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function computeSourceBudget(rawBytes: number): number {
  return clamp(Math.round(rawBytes * SOURCE_BUDGET_RATIO), SOURCE_WINDOW_MIN_BYTES, SOURCE_WINDOW_MAX_BYTES);
}

export function computeTestLogBudget(rawBytes: number): number {
  return clamp(Math.round(rawBytes * LOG.budgetFraction), TEST_LOG_MIN_BYTES, TEST_LOG_MAX_BYTES);
}

export interface DecisionContext {
  mode: PolicyMode;
  agent?: string; // Defaults to "claude-code"; source-window / small-passthrough only apply on hosts with verified line numbers
  canonicalTool: string;
  filePath?: string;
  input: Record<string, unknown>;
  rawBytes: number;
  text: string;
  ranged: boolean;
  lostBet: boolean;
}

export function decideOutputPolicy(ctx: DecisionContext): OutputDecision {
  const host = ctx.agent ?? "claude-code";
  const isRead = RANGE_READ_TOOLS.includes(ctx.canonicalTool as (typeof RANGE_READ_TOOLS)[number]);
  const isSource = isRead && isSourcePath(ctx.filePath);
  // A test-shaped log does not tell us whether the user wants failures,
  // timings or warnings. Even detection is opt-in on the general path.
  const isTestLog = isTestLogEnabled(ctx.mode) && !isRead &&
    (isTestCommand(ctx.canonicalTool, ctx.input) || looksLikeTestLog(ctx.text));

  if (ctx.ranged) {
    return { strategy: "passthrough", outputType: isSource ? "source" : "text", budgetBytes: ctx.rawBytes, reason: "ranged-read" };
  }
  if (ctx.rawBytes <= REPLACE_TRIGGER_BYTES) {
    return {
      strategy: "passthrough",
      outputType: isSource ? "source" : isTestLog ? "test-log" : "text",
      budgetBytes: ctx.rawBytes,
      reason: "under-trigger",
    };
  }
  // Preserve upstream Lost-bet Memory semantics across ALL modes (including "upstream").
  if (ctx.lostBet && ctx.rawBytes <= OUTPUT_CAP) {
    return {
      strategy: "passthrough",
      outputType: isSource ? "source" : isTestLog ? "test-log" : "text",
      budgetBytes: ctx.rawBytes,
      reason: "lost-bet-memory",
    };
  }
  if (ctx.mode === "upstream") {
    return {
      strategy: "default",
      outputType: isSource ? "source" : isTestLog ? "test-log" : "text",
      budgetBytes: REPLACE_RETURN_BYTES,
      reason: "upstream-mode",
    };
  }

  // Source Read policy is scoped strictly to Claude Code (where claude-code.ts::readFile validates real line numbers).
  // Other hosts (e.g., Pi/OMP) keep upstream behavior intact.
  if (isSource && host === "claude-code") {
    if (ctx.rawBytes <= SOURCE_PASSTHROUGH_BYTES) {
      return { strategy: "passthrough", outputType: "source", budgetBytes: ctx.rawBytes, reason: "source-small-passthrough" };
    }
    const budget = computeSourceBudget(ctx.rawBytes);
    if (ctx.rawBytes <= SOURCE_RATIO_PASS_CAP && budget >= ctx.rawBytes * SOURCE_PASSTHROUGH_RATIO) {
      return { strategy: "passthrough", outputType: "source", budgetBytes: ctx.rawBytes, reason: "source-ratio-passthrough" };
    }
    if (ctx.mode === "budget") {
      return { strategy: "default", outputType: "source", budgetBytes: budget, reason: "budget-baseline-source" };
    }
    if (ctx.mode === "budget_same_chunk") {
      return { strategy: "default", outputType: "source", budgetBytes: budget, reason: "budget-same-chunk" };
    }
    if (ctx.mode === "head") {
      return { strategy: "source", outputType: "source", budgetBytes: budget, reason: "head-prefix-baseline" };
    }
    if (ctx.mode === "adaptive_no_window") {
      return { strategy: "default", outputType: "source", budgetBytes: budget, reason: "ablation-no-window" };
    }
    return { strategy: "source", outputType: "source", budgetBytes: budget, reason: "adaptive-source-window" };
  }

  // Test-log policy (only on replaceable outputs with test command OR unambiguous test-runner structure).
  if (isTestLog) {
    return {
      strategy: "test-log",
      outputType: "test-log",
      budgetBytes: computeTestLogBudget(ctx.rawBytes),
      reason: "adaptive-test-log",
    };
  }

  // Default fallback for non-source / non-test outputs.
  const firstNonSpace = ctx.text.trimStart()[0];
  const outputType: OutputType = firstNonSpace === "[" || firstNonSpace === "{" ? "structured" : isTestLog ? "test-log" : "text";
  return {
    strategy: "default",
    outputType,
    budgetBytes: REPLACE_RETURN_BYTES,
    reason: "default-non-source",
  };
}
