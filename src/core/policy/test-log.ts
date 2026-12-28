import { ADAPTIVE_LOG as LOG } from "../contracts/constants.ts";
// Phase 4: conservative structured test-failure log extractor.
// Targets replaceable test-log paths only (exit-0 Bash test commands > trigger & ctx_execute > OUTPUT_CAP).
// Guards against nested pytester output, bare section headers (=== ERRORS ===), and uniform ERROR service logs.
// Returns null whenever structure is unrecognized so caller falls back cleanly to upstream shapeDigest/BM25.

export interface TestLogExtract {
  text: string;
  failureCount: number;
  summaryLine: string;
  kind: "pytest" | "line-runner";
  keptEntries: number;
  totalEntries: number;
}

const utf8Len = (s: string): number => Buffer.byteLength(s, "utf8");

function fitLines(lines: readonly string[], budgetBytes: number): { text: string; kept: number } {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = utf8Len(line) + (out.length > 0 ? 1 : 0);
    if (used + cost > budgetBytes) break;
    out.push(line);
    used += cost;
  }
  return { text: out.join("\n"), kept: out.length };
}

const PYTEST_COUNT_TERM = "\\d+\\s+(?:failed|passed|error|errors|skipped|xfailed|xpassed|deselected|warning|warnings)";
const PYTEST_BANNER_SUMMARY_RE = new RegExp(
  `^==+\\s+(?:${PYTEST_COUNT_TERM}(?:,\\s*${PYTEST_COUNT_TERM})*(?:\\s+in\\s+\\d+(?:\\.\\d+)?s(?:\\s+\\([^)]*\\))?)?|no tests ran(?:\\s+in\\s+\\d+(?:\\.\\d+)?s)?)\\s*==+$`,
  "i",
);
const PYTEST_BARE_SUMMARY_RE = new RegExp(
  `^(?:${PYTEST_COUNT_TERM}(?:,\\s*${PYTEST_COUNT_TERM})*\\s+in\\s+\\d+(?:\\.\\d+)?s(?:\\s+\\([^)]*\\))?|no tests ran\\s+in\\s+\\d+(?:\\.\\d+)?s)$`,
  "i",
);

/**
 * Extract structured failure evidence from pytest output.
 * Careful with nested pytest self-test outputs and bare section banners (`=== ERRORS ===`).
 */
function extractPytest(raw: string, budgetBytes: number): TestLogExtract | null {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  // Locate the LAST outer summary line with numeric counts (never a bare section header!).
  let summaryIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (l === "") continue;
    // Skip lines indented inside nested subprocess logs.
    if (lines[i].startsWith("    ") || lines[i].startsWith("\t")) continue;
    if (PYTEST_BANNER_SUMMARY_RE.test(l) || PYTEST_BARE_SUMMARY_RE.test(l)) {
      summaryIdx = i;
      break;
    }
  }
  if (summaryIdx < 0) return null;
  const summaryLine = lines[summaryIdx].trim();

  // Extract counts from summary line.
  const failMatch = summaryLine.match(/(\d+)\s+failed/i);
  const errMatch = summaryLine.match(/(\d+)\s+error/i);
  const failCount = (failMatch ? Number(failMatch[1]) : 0) + (errMatch ? Number(errMatch[1]) : 0);

  // Locate `short test summary info` closest before summaryIdx.
  let shortIdx = -1;
  for (let i = summaryIdx - 1; i >= 0; i--) {
    if (/^==+\s+short test summary info\s+==+$/i.test(lines[i].trim())) {
      shortIdx = i;
      break;
    }
  }

  const shortEntries: string[] = [];
  if (shortIdx >= 0) {
    for (let i = shortIdx + 1; i < summaryIdx; i++) {
      const l = lines[i].trim();
      if (/^(?:FAILED|ERROR)\s+\S+/.test(l)) {
        shortEntries.push(l);
      }
    }
  }

  // Locate `FAILURES` / `ERRORS` sections for concise exception + file:line + assertion diff lines.
  const detailLines: string[] = [];
  let inSection = false;
  let currentBlock: string[] = [];
  const flushBlock = (): void => {
    if (currentBlock.length === 0) return;
    const picked: string[] = [];
    for (let j = 0; j < currentBlock.length; j++) {
      const line = currentBlock[j];
      const tr = line.trim();
      if (
        j === 0 ||
        /^__+\s+.+\s+__+$/.test(tr) ||
        /^E\s+/.test(tr) ||
        /^\S+\.py:\d+:\s*/.test(tr) ||
        /^\s*File\s+".+",\s+line\s+\d+/.test(tr) ||
        /^[A-Za-z_][\w.]*(?:Error|Exception):/.test(tr)
      ) {
        picked.push(line.length > LOG.detailChars ? line.slice(0, LOG.detailChars) + "..." : line);
      }
      if (picked.length >= LOG.detailLines) break;
    }
    if (picked.length > 0) detailLines.push(...picked);
    currentBlock = [];
  };

  for (let i = 0; i < (shortIdx >= 0 ? shortIdx : summaryIdx); i++) {
    const tr = lines[i].trim();
    if (/^==+\s+(?:FAILURES|ERRORS)\s+==+$/.test(tr)) {
      flushBlock();
      inSection = true;
      continue;
    }
    if (/^==+\s+/.test(tr) && inSection) {
      flushBlock();
      inSection = false;
      continue;
    }
    if (!inSection) continue;
    if (/^__+\s+.+\s+__+$/.test(tr)) {
      flushBlock();
      currentBlock.push(tr);
    } else if (currentBlock.length > 0) {
      currentBlock.push(lines[i]);
    }
  }
  flushBlock();

  if (failCount === 0 && shortEntries.length === 0 && detailLines.length === 0) {
    return {
      text: summaryLine,
      failureCount: 0,
      summaryLine,
      kind: "pytest",
      keptEntries: 1,
      totalEntries: 1,
    };
  }

  const assembled: string[] = [summaryLine];
  if (shortEntries.length > 0) {
    assembled.push(`Failed/Error entries (${shortEntries.length}):`);
    for (const e of shortEntries) assembled.push("  " + (e.length > LOG.entryChars ? e.slice(0, LOG.entryChars) + "..." : e));
  }
  if (detailLines.length > 0) {
    assembled.push("Key details:");
    for (const d of detailLines) assembled.push(d);
  }

  const fitted = fitLines(assembled, budgetBytes);
  const totalEntries = Math.max(failCount, shortEntries.length);
  const keptNodeCount = fitted.text
    .split("\n")
    .filter((l) => /^\s*(?:FAILED|ERROR)\s+\S+/.test(l)).length;
  if (fitted.kept === 0) return null;
  let outText = fitted.text;
  if (keptNodeCount < shortEntries.length && utf8Len(outText) + LOG.noteBytes <= budgetBytes) {
    outText += `\n(... ${shortEntries.length - keptNodeCount} more entries indexed in full)`;
  }
  return {
    text: outText,
    failureCount: totalEntries,
    summaryLine,
    kind: "pytest",
    keptEntries: keptNodeCount || (failCount > 0 ? 1 : 0),
    totalEntries,
  };
}

/**
 * Extract structured failure lines from line-oriented test runners (e.g. `FAIL case-123` / `ok case-456`).
 * Strictly requires BOTH failing lines AND passing/skip lines so uniform service logs repeating ERROR
 * are NEVER misclassified as test failures.
 */
function extractLineRunner(raw: string, budgetBytes: number): TestLogExtract | null {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const failLines: string[] = [];
  let passCount = 0;
  let skipCount = 0;
  for (const line of lines) {
    const tr = line.trim();
    if (/^(?:FAIL|FAILED|ERROR)\b[:\s]/.test(tr)) {
      failLines.push(tr.length > LOG.entryChars ? tr.slice(0, LOG.entryChars) + "..." : tr);
    } else if (/^(?:PASS|PASSED|OK|ok|pass|passed)\b[:\s]/.test(tr)) {
      passCount++;
    } else if (/^(?:SKIP|SKIPPED|XFAIL|skip|skipped|xfail)\b[:\s]/.test(tr)) {
      skipCount++;
    }
  }
  const total = failLines.length + passCount + skipCount;
  // Require at least one pass/skip line alongside failure lines (guards against ERROR-only service logs).
  if (failLines.length === 0 || (passCount + skipCount) === 0 || total < LOG.minRecords) return null;
  const nonEmpty = lines.filter((l) => l.trim() !== "").length;
  if (nonEmpty > 0 && total / nonEmpty < LOG.minFraction) return null;

  const summaryLine = `Test summary: ${failLines.length} failed, ${passCount} passed` + (skipCount > 0 ? `, ${skipCount} skipped` : "") + ` (${total} total)`;
  const header = [summaryLine, ...failLines];
  const fitted = fitLines(header, budgetBytes - LOG.footerBytes);
  const keptFails = Math.max(0, fitted.kept - 1);
  let text = fitted.text;
  if (keptFails < failLines.length) {
    text += `\n(... ${failLines.length - keptFails} more failed lines indexed in full)`;
  }
  return {
    text,
    failureCount: failLines.length,
    summaryLine,
    kind: "line-runner",
    keptEntries: keptFails,
    totalEntries: failLines.length,
  };
}

export function extractTestLogEvidence(raw: string, budgetBytes: number): TestLogExtract | null {
  if (!raw || budgetBytes < LOG.minBytes) return null;
  return extractPytest(raw, budgetBytes) ?? extractLineRunner(raw, budgetBytes);
}
