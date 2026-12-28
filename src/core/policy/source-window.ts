// Phase 4: contiguous source-window selection (no AST, zero external deps).
// Uses causal symbol hints (prompt + prior session tool hints) + upstream BM25 + indentation/blank-line
// structure boundaries to return ONE unbroken verbatim span with exact 1-based line numbers.
import { SOURCE_HINTS as H } from "../contracts/constants.ts";
import { rankTexts } from "../store/fts.ts";
import { wordTokens } from "../store/words.ts";

export interface SourceWindowResult {
  text: string;        // Exact verbatim lines joined by "\n"; empty when single line exceeds budget
  startLine: number;   // 1-based line number of first line in text (0 when omitted)
  endLine: number;     // 1-based line number of last line in text (0 when omitted)
  totalLines: number;  // Total lines in source text
  confidence: number;  // >0 when matched causal symbol/BM25 anchor; 0 when head fallback / omission
  matchedSymbols: string[];
  fallback: boolean;   // true when fell back to file head or omission notice
  reason: string;
  omittedLine?: { line: number; bytes: number };
}

const STOP_WORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "will", "into", "when", "where", "what", "which",
  "should", "would", "could", "does", "done", "file", "files", "code", "line", "lines", "test", "tests", "true",
  "false", "none", "null", "self", "return", "import", "class", "def", "function", "const", "let", "var", "type",
  "fix", "bug", "error", "issue", "check", "only", "make", "sure", "use", "using", "used", "work", "working",
  "change", "changes", "src", "path", "python", "pytest", "clean", "offline", "resolve", "below", "leave",
  "unchanged", "relevant", "summary", "within", "turns", "available", "deliver", "brief", "verifier", "apply",
  "hidden", "patch", "independent", "regressions", "checkout", "local", "checks", "also", "just", "like", "need",
  "needs", "want", "please", "here", "there", "then", "than", "more", "some", "each", "been", "being", "after",
  "before", "about", "because", "while", "through", "between", "does", "didn", "doesn", "won", "isn", "aren",
]);

const DEF_LINE_RE = /^\s*(?:async\s+def|def|class|export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const)|function|interface|struct|impl|fn|pub\s+(?:async\s+)?fn)\s+[A-Za-z_]\w*/;
const DECORATOR_RE = /^\s*@[A-Za-z_][\w.]*/;
const TRIVIAL_LINE_RE = /^\s*(?:pass|\.\.\.|[}\])]+[,;]?)\s*$/;

const utf8Len = (s: string): number => Buffer.byteLength(s, "utf8");

/** Extract high-signal code identifiers from prompt + prior session tool hints. */
export function extractSymbolHints(hintText: string, filePath?: string): { exact: string[]; words: string[] } {
  if (!hintText || hintText.trim() === "") return { exact: [], words: [] };
  const exactSet = new Set<string>();
  const wordSet = new Set<string>();

  // Backticked or quoted identifiers (high signal).
  for (const m of hintText.matchAll(/[`'"]([A-Za-z_][\w./-]{2,64})[`'"]/g)) {
    const tok = m[1];
    const parts = tok.split(/[./-]/);
    const tail = parts[parts.length - 1] ?? "";
    if (tail.length >= H.minSymbol && !STOP_WORDS.has(tail.toLowerCase())) {
      exactSet.add(tail);
    }
    if (tok.includes("_") || /[a-z][A-Z]/.test(tok)) {
      if (tok.length >= H.minSymbol && !STOP_WORDS.has(tok.toLowerCase())) exactSet.add(tok);
    }
  }

  // snake_case, CamelCase, Error/Exception names, dotted attribute tails.
  for (const m of hintText.matchAll(/\b([A-Za-z_]\w{2,64})\b/g)) {
    const tok = m[1];
    const low = tok.toLowerCase();
    if (STOP_WORDS.has(low)) continue;
    const looksCode =
      tok.includes("_") ||
      /[a-z][A-Z]/.test(tok) ||
      /(?:Error|Exception|Warning|Handler|Factory|Manager|Node|Item|Spec|Mark|Path)$/.test(tok) ||
      (tok.length >= H.minNumeric && /[0-9]/.test(tok));
    if (looksCode) {
      exactSet.add(tok);
      wordSet.add(low);
    } else if (tok.length >= H.minWord && !/^\d+$/.test(tok)) {
      wordSet.add(low);
    }
  }

  // Remove the current file's own bare stem if it is too generic (keep only if nothing else).
  if (filePath) {
    const base = filePath.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "";
    if (exactSet.size > 1 && base !== "") exactSet.delete(base);
  }

  return {
    exact: [...exactSet].slice(0, H.maxExact),
    words: [...wordSet].slice(0, H.maxWords),
  };
}

function indentOf(line: string): number {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") n++;
    else if (ch === "\t") n += H.tabWidth;
    else break;
  }
  return n;
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function isDefStart(line: string): boolean {
  return DEF_LINE_RE.test(line);
}

function lineRangeBytes(lines: readonly string[], start: number, end: number): number {
  let total = 0;
  for (let i = start; i <= end; i++) {
    total += utf8Len(lines[i]) + (i > start ? 1 : 0);
  }
  return total;
}

/** Pick a clean contiguous prefix starting at line 0 within budgetBytes (low-confidence fallback). */
function headWindow(lines: readonly string[], budgetBytes: number, reason: string): SourceWindowResult {
  const cap = Math.max(H.minHeadBytes, budgetBytes);
  if (lines.length === 0) {
    return { text: "", startLine: 0, endLine: 0, totalLines: 0, confidence: 0, matchedSymbols: [], fallback: true, reason: "empty" };
  }
  // Strictly enforce budget even on a single oversized line: never emit > budget or fabricate a line number.
  const firstBytes = utf8Len(lines[0]);
  if (firstBytes > cap) {
    return {
      text: "",
      startLine: 0,
      endLine: 0,
      totalLines: lines.length,
      confidence: 0,
      matchedSymbols: [],
      fallback: true,
      reason: "single-line-exceeds-budget",
      omittedLine: { line: 1, bytes: firstBytes },
    };
  }
  let end = 0;
  let used = firstBytes;
  while (end + 1 < lines.length) {
    const nextCost = 1 + utf8Len(lines[end + 1]);
    if (used + nextCost > cap) break;
    end++;
    used += nextCost;
  }
  // Prefer ending on a blank line or block boundary when trimming doesn't lose too much.
  if (end + 1 < lines.length && end >= H.minHeadLines) {
    for (let j = end; j >= Math.floor(end * H.headFraction); j--) {
      if (isBlank(lines[j]) && j > 0) {
        end = j - 1;
        break;
      }
    }
  }
  return {
    text: lines.slice(0, end + 1).join("\n"),
    startLine: 1,
    endLine: end + 1,
    totalLines: lines.length,
    confidence: 0,
    matchedSymbols: [],
    fallback: true,
    reason,
  };
}

/** Check if a line is an exact word/substring match for a symbol. */
function lineMatchesSymbol(line: string, sym: string): boolean {
  if (line === "") return false;
  let idx = line.indexOf(sym);
  while (idx >= 0) {
    const before = idx === 0 ? "" : line[idx - 1];
    const after = idx + sym.length >= line.length ? "" : line[idx + sym.length];
    const okBefore = before === "" || !/\w/.test(before);
    const okAfter = after === "" || !/\w/.test(after);
    if (okBefore && okAfter) return true;
    idx = line.indexOf(sym, idx + 1);
  }
  return false;
}

/** Build logical blank-line/def-delimited blocks for BM25 scoring with upstream rankTexts(). */
function buildBlocks(lines: readonly string[]): Array<{ start: number; end: number; text: string }> {
  const blocks: Array<{ start: number; end: number; text: string }> = [];
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const breakHere =
      (i > start && isBlank(lines[i]) && i + 1 < lines.length && !isBlank(lines[i + 1])) ||
      (i > start && indentOf(lines[i]) === 0 && isDefStart(lines[i]));
    if (breakHere) {
      const end = i - 1;
      if (end >= start) blocks.push({ start, end, text: lines.slice(start, end + 1).join("\n") });
      start = isBlank(lines[i]) ? i + 1 : i;
    }
  }
  if (start < lines.length) {
    blocks.push({ start, end: lines.length - 1, text: lines.slice(start).join("\n") });
  }
  return blocks;
}

/** Walk upward to the enclosing def/class (including contiguous decorators) if within a reasonable distance. */
function findEnclosingDefStart(lines: readonly string[], anchor: number, maxLookback: number): number {
  const anchorIndent = isBlank(lines[anchor]) ? Infinity : indentOf(lines[anchor]);
  if (isDefStart(lines[anchor])) {
    let s = anchor;
    while (s > 0 && DECORATOR_RE.test(lines[s - 1])) s--;
    return s;
  }
  const minIdx = Math.max(0, anchor - maxLookback);
  for (let i = anchor - 1; i >= minIdx; i--) {
    if (isBlank(lines[i])) continue;
    const ind = indentOf(lines[i]);
    if (ind < anchorIndent && isDefStart(lines[i])) {
      let s = i;
      while (s > 0 && DECORATOR_RE.test(lines[s - 1])) s--;
      return s;
    }
  }
  return anchor;
}

/** Walk downward to the end of the enclosing indented block (stopping at same-or-less indent non-blank line). */
function findBlockEnd(lines: readonly string[], startDef: number, maxLookahead: number): number {
  const baseIndent = indentOf(lines[startDef]);
  let startBody = startDef;
  while (startBody < lines.length && DECORATOR_RE.test(lines[startBody])) startBody++;
  if (startBody >= lines.length) return lines.length - 1;
  const defIndent = indentOf(lines[startBody]);
  const limit = Math.min(lines.length - 1, startBody + maxLookahead);
  let lastNonBlank = startBody;
  for (let i = startBody + 1; i <= limit; i++) {
    if (isBlank(lines[i])) continue;
    const ind = indentOf(lines[i]);
    if (ind <= defIndent && ind <= baseIndent) {
      // A closing brace at definition indentation belongs to the current block.
      if (ind === defIndent && /^\s*}\s*;?\s*$/.test(lines[i])) return i;
      return lastNonBlank;
    }
    lastNonBlank = i;
  }
  return lastNonBlank;
}

export interface SelectWindowOptions {
  hintText: string;
  filePath?: string;
  budgetBytes: number;
  hardMaxBytes?: number;
  headOnly?: boolean;
}

/**
 * Select ONE contiguous verbatim source window around the highest-confidence causal anchor.
 * Preserves exact lines and 1-based startLine; falls back cleanly to head window when low confidence.
 */
export function selectSourceWindow(rawText: string, opts: SelectWindowOptions): SourceWindowResult {
  const text = rawText.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  // Drop trailing empty element only when measuring? Keep exact lines matching Claude Code file.content.split("\n")!
  const totalLines = lines.length;
  const budget = Math.max(H.minBudget, opts.budgetBytes);
  const hardMax = Math.max(budget, opts.hardMaxBytes ?? budget);

  if (totalLines === 0 || text === "") {
    return { text: "", startLine: 1, endLine: 1, totalLines: 0, confidence: 0, matchedSymbols: [], fallback: true, reason: "empty" };
  }
  // Entire file already fits inside the budget -> return whole.
  if (utf8Len(text) <= budget) {
    return {
      text,
      startLine: 1,
      endLine: totalLines,
      totalLines,
      confidence: 1,
      matchedSymbols: [],
      fallback: false,
      reason: "fits-budget",
    };
  }

  if (opts.headOnly) {
    return headWindow(lines, budget, "head-prefix-baseline");
  }

  const { exact, words } = extractSymbolHints(opts.hintText, opts.filePath);
  if (exact.length === 0 && words.length === 0) {
    return headWindow(lines, budget, "no-symbol-hints");
  }

  // Count document frequency (line count) per exact symbol for IDF weighting (rare symbols score much higher).
  const symDf = new Map<string, number>();
  for (const sym of exact) {
    let df = 0;
    for (let i = 0; i < totalLines; i++) {
      if (lineMatchesSymbol(lines[i], sym)) df++;
    }
    if (df > 0) symDf.set(sym, df);
  }

  const lineScores = new Float64Array(totalLines);
  const lineMatched: string[][] = Array.from({ length: totalLines }, () => []);

  for (const [sym, df] of symDf) {
    // Rare symbols in this file get strong IDF weight; ubiquitous names get damped.
    const idf = Math.log(1 + totalLines / (1 + df));
    const exactWeight = H.exactWeight * idf;
    for (let i = 0; i < totalLines; i++) {
      if (lineMatchesSymbol(lines[i], sym)) {
        const defBoost = isDefStart(lines[i]) ? H.definitionBoost : 1;
        lineScores[i] += exactWeight * defBoost;
        lineMatched[i].push(sym);
      }
    }
  }

  // Add upstream BM25 block relevance (reuses rankTexts from store/fts.ts) as secondary signal.
  const bmQuery = [...exact.slice(0, H.queryTerms), ...words.slice(0, H.queryTerms)].join(" ");
  if (bmQuery.trim() !== "") {
    const blocks = buildBlocks(lines);
    if (blocks.length > 0 && blocks.length <= H.maxBlocks) {
      const bmScores = rankTexts(blocks.map((b) => b.text), bmQuery, "any");
      let maxBm = 0;
      for (const s of bmScores) if (s > maxBm) maxBm = s;
      if (maxBm > 0) {
        for (let b = 0; b < blocks.length; b++) {
          if (bmScores[b] <= 0) continue;
          const norm = (bmScores[b] / maxBm) * H.blockWeight;
          for (let i = blocks[b].start; i <= blocks[b].end; i++) {
            // Avoid inflating blank or trivial lines.
            if (!isBlank(lines[i]) && !TRIVIAL_LINE_RE.test(lines[i])) {
              lineScores[i] += norm;
            }
          }
        }
      }
    }
  }

  // Check if any line actually matched a meaningful symbol.
  const hasExactHit = symDf.size > 0;
  const wordHints = new Set(words);
  let bestAnchor = -1;
  let bestClusterScore = 0;

  // Score sliding neighborhood (+/- 12 lines) so clusters of related symbols beat isolated mentions.
  const R = H.radius;
  const prefix = new Float64Array(totalLines + 1);
  for (let i = 0; i < totalLines; i++) prefix[i + 1] = prefix[i] + lineScores[i];
  for (let i = 0; i < totalLines; i++) {
    if (lineScores[i] <= 0) continue;
    // BM25 scores belong to whole blocks. Only a line with a real match can
    // anchor the final span, even when an unrelated neighbor has a denser cluster.
    if (hasExactHit ? lineMatched[i].length === 0
      : !wordTokens(lines[i].toLowerCase()).some((word) => wordHints.has(word))) continue;
    const lo = Math.max(0, i - R);
    const hi = Math.min(totalLines - 1, i + R);
    const cluster = prefix[hi + 1] - prefix[lo] + lineScores[i] * H.anchorWeight;
    if (cluster > bestClusterScore) {
      bestClusterScore = cluster;
      bestAnchor = i;
    }
  }

  if (bestAnchor < 0 || (!hasExactHit && bestClusterScore < H.minCluster)) {
    return headWindow(lines, budget, "low-confidence-head-fallback");
  }

  // Expand to enclosing def/class structure boundary when it fits within budget (or hardMax).
  const defStart = findEnclosingDefStart(lines, bestAnchor, H.lookback);
  const blockEnd = findBlockEnd(lines, defStart, H.lookahead);

  let winStart = defStart;
  let winEnd = Math.min(totalLines - 1, Math.max(bestAnchor, blockEnd));
  const blockBytes = lineRangeBytes(lines, winStart, winEnd);

  if (blockBytes <= hardMax && blockBytes > budget && isDefStart(lines[defStart])) {
    // Allow slight expansion (up to hardMax) to keep the full enclosing function/class intact.
  } else if (blockBytes > budget) {
    // Block is larger than budget: center a tight contiguous span around bestAnchor, keeping defStart if close.
    winStart = bestAnchor;
    winEnd = bestAnchor;
    // Strictly enforce budget even on a single oversized anchor line: emit omission notice instead of breaching budget.
    const anchorBytes = utf8Len(lines[bestAnchor]);
    if (anchorBytes > budget) {
      const syms = [...new Set(lineMatched[bestAnchor])];
      return {
        text: "",
        startLine: 0,
        endLine: 0,
        totalLines,
        confidence: Number(bestClusterScore.toFixed(H.precision)),
        matchedSymbols: syms,
        fallback: true,
        reason: "single-line-exceeds-budget",
        omittedLine: { line: bestAnchor + 1, bytes: anchorBytes },
      };
    }
    // First bias slightly upward to include enclosing signature/context, then expand both sides balanced by score.
    let used = utf8Len(lines[bestAnchor]);
    let up = bestAnchor - 1;
    let down = bestAnchor + 1;
    // Pull in enclosing def header immediately if it's close and cheap.
    if (defStart < bestAnchor && bestAnchor - defStart <= H.headerDistance) {
      const headerBytes = lineRangeBytes(lines, defStart, bestAnchor - 1) + 1;
      if (used + headerBytes <= budget) {
        winStart = defStart;
        up = defStart - 1;
        used += headerBytes;
      }
    }
    while (up >= 0 || down < totalLines) {
      const upCost = up >= 0 ? utf8Len(lines[up]) + 1 : Infinity;
      const downCost = down < totalLines ? utf8Len(lines[down]) + 1 : Infinity;
      const upFits = used + upCost <= budget;
      const downFits = used + downCost <= budget;
      if (!upFits && !downFits) break;

      if (upFits && (!downFits || lineScores[up] > lineScores[down] || (lineScores[up] === lineScores[down] && (bestAnchor - up) * H.directionBias <= (down - bestAnchor)))) {
        winStart = up;
        used += upCost;
        up--;
      } else if (downFits) {
        winEnd = down;
        used += downCost;
        down++;
      } else {
        break;
      }
    }
  } else {
    // Entire enclosing block fits under budget! Expand opportunistically to neighboring context (same-file symbols).
    let used = blockBytes;
    let up = winStart - 1;
    let down = winEnd + 1;
    while (up >= 0 || down < totalLines) {
      const upCost = up >= 0 ? utf8Len(lines[up]) + 1 : Infinity;
      const downCost = down < totalLines ? utf8Len(lines[down]) + 1 : Infinity;
      const upFits = used + upCost <= budget;
      const downFits = used + downCost <= budget;
      if (!upFits && !downFits) break;
      const upScore = up >= 0 ? lineScores[up] : -1;
      const downScore = down < totalLines ? lineScores[down] : -1;
      if (upFits && (!downFits || upScore > downScore || (upScore === downScore && (bestAnchor - up) <= (down - bestAnchor)))) {
        winStart = up;
        used += upCost;
        up--;
      } else if (downFits) {
        winEnd = down;
        used += downCost;
        down++;
      } else {
        break;
      }
    }
  }

  // Avoid starting or ending strictly on leading/trailing blank lines or isolated trivial lines (unless that's all we have).
  while (winStart < winEnd && (isBlank(lines[winStart]) || (TRIVIAL_LINE_RE.test(lines[winStart]) && lineScores[winStart] === 0))) {
    winStart++;
  }
  while (winEnd > winStart && isBlank(lines[winEnd])) {
    winEnd--;
  }

  // Collect matched symbols inside the final selected window (using line matches).
  const matchedSet = new Set<string>();
  for (let i = winStart; i <= winEnd; i++) {
    for (const s of lineMatched[i]) matchedSet.add(s);
  }
  // Also record word token hits for observability.
  const winText = lines.slice(winStart, winEnd + 1).join("\n");
  if (matchedSet.size === 0) {
    const winWords = new Set(wordTokens(winText.toLowerCase()));
    for (const w of words) {
      if (winWords.has(w)) {
        matchedSet.add(w);
        if (matchedSet.size >= H.maxMatches) break;
      }
    }
  }

  if (matchedSet.size === 0) return headWindow(lines, budget, "no-match-in-window");
  return {
    text: winText,
    startLine: winStart + 1,
    endLine: winEnd + 1,
    totalLines,
    confidence: Number(bestClusterScore.toFixed(H.precision)),
    matchedSymbols: [...matchedSet],
    fallback: false,
    reason: hasExactHit ? "exact-symbol-window" : "bm25-block-window",
  };
}
