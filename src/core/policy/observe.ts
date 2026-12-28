// Phase 4: policy mode selector and opt-in JSONL decision observability.
// Default mode is "adaptive". Trace output is disabled unless ACM_TRACE_FILE is explicitly set,
// keeping normal runtime zero-overhead and avoiding sensitive data capture.
const { appendFileSync } = process.getBuiltinModule("node:fs") as typeof import("node:fs");

export type PolicyMode =
  | "adaptive"
  | "experimental_testlog"
  | "budget"
  | "budget_same_chunk"
  | "head"
  | "upstream"
  | "adaptive_no_large"
  | "adaptive_no_window"
  | "adaptive_no_testlog";

const VALID_MODES: ReadonlySet<string> = new Set([
  "adaptive",
  "experimental_testlog",
  "budget",
  "budget_same_chunk",
  "head",
  "upstream",
  "adaptive_no_large",
  "adaptive_no_window",
  "adaptive_no_testlog",
]);

export function getPolicyMode(env: NodeJS.ProcessEnv = process.env): PolicyMode {
  const raw = (env.ACM_POLICY_MODE ?? "adaptive").trim().toLowerCase();
  return VALID_MODES.has(raw) ? (raw as PolicyMode) : "adaptive";
}

export function isAdaptiveEnabled(mode: PolicyMode): boolean {
  return mode !== "upstream";
}

export function isLargeSourceEnabled(mode: PolicyMode): boolean {
  return mode === "adaptive" || mode === "experimental_testlog" || mode === "adaptive_no_window" || mode === "adaptive_no_testlog";
}

export function isContiguousWindowEnabled(mode: PolicyMode): boolean {
  return mode === "adaptive" || mode === "experimental_testlog" || mode === "head" || mode === "adaptive_no_large" || mode === "adaptive_no_testlog";
}

export function isTestLogEnabled(mode: PolicyMode): boolean {
  return mode === "experimental_testlog";
}

export interface DecisionTraceRecord {
  ts: number;
  mode: PolicyMode;
  stage: "pre" | "post" | "exec";
  tool: string;
  outputType: "source" | "test-log" | "structured" | "text";
  rawBytes: number;
  strategy: "passthrough" | "source" | "test-log" | "deny-guided" | "default";
  reason: string;
  budgetBytes: number;
  returnedBytes: number;
  selectedRange: string | null;
  fallback: boolean;
  durationMs: number;
}

/** Opt-in trace writer. Never throws and never affects tool output or model context. */
export function recordDecisionTrace(rec: DecisionTraceRecord, env: NodeJS.ProcessEnv = process.env): void {
  const file = env.ACM_TRACE_FILE;
  if (!file || file.trim() === "") return;
  try {
    appendFileSync(file, JSON.stringify(rec) + "\n", "utf8");
  } catch {
    // Observability must fail open without interrupting hooks or MCP tools.
  }
}
