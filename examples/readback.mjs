// Exercise the built plugin through the Claude Code hook contract, without a model.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "adaptive-example-"));
const cwd = join(temp, "repo");
const filePath = join(cwd, "pricing.ts");
const env = {
  PATH: process.env.PATH, HOME: temp, USERPROFILE: temp,
  CLAUDE_PROJECT_DIR: cwd, CLAUDE_CONFIG_DIR: join(temp, ".claude"),
  ACM_TOOL_PROFILE: "minimal", ACM_RESUME_HINT_MODE: "smart",
};
const entry = join(import.meta.dirname, "../dist/claude-code/hook.mjs");
function hook(hook_event_name, args) {
  const input = JSON.stringify({ hook_event_name, cwd, session_id: "readback-example", ...args });
  const out = execFileSync(process.execPath, [entry, "--agent", "claude-code"], { cwd, env, input, encoding: "utf8" });
  return out.trim() ? JSON.parse(out).hookSpecificOutput : null;
}
try {
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd, env });
  const src = Array.from({ length: 150 }, (_, i) =>
    `export function ${i === 95 ? "estimateFee" : "option" + i}(n: number) {\n  return n + ${i};\n}\n`
  ).join("\n");
  writeFileSync(filePath, src);
  const lines = src.split("\n");
  const targetLine = lines.findIndex(l => l.includes("estimateFee(")) + 1;
  const startup = hook("SessionStart", { source: "startup" });
  hook("UserPromptSubmit", { prompt: "Explain the function estimateFee in pricing.ts." });
  function read(id, offset, limit) {
    const input = { file_path: filePath };
    if (offset !== undefined) Object.assign(input, { offset, limit });
    const args = { tool_name: "Read", tool_use_id: id, tool_input: input };
    const before = hook("PreToolUse", args);
    if (before?.permissionDecision === "deny") throw new Error(before.permissionDecisionReason);
    const startLine = offset ?? 1;
    const slice = lines.slice(startLine - 1, limit ? startLine - 1 + limit : undefined);
    const file = { filePath, content: slice.join("\n"), numLines: slice.length, startLine, totalLines: lines.length };
    return hook("PostToolUse", { ...args, tool_response: { type: "text", file } })?.updatedToolOutput?.file;
  }
  const first = read("read-1");
  if (!first) throw new Error("Expected a source window on the first read");
  const shown = first.content.split("\n").slice(0, -1);
  const range = read("read-2", 1, 8);
  const repeat = read("read-3");
  console.log(JSON.stringify({
    profile: env.ACM_TOOL_PROFILE, emptySessionHint: Boolean(startup?.additionalContext),
    fileLines: lines.length, targetLine, firstLine: first.startLine, lastLine: first.startLine + shown.length - 1,
    completeTarget: shown.join("\n").includes(lines.slice(targetLine - 1, targetLine + 2).join("\n")),
    exactLines: shown.every((line, i) => lines[first.startLine - 1 + i] === line),
    originalBytes: Buffer.byteLength(src), firstResultBytes: Buffer.byteLength(first.content),
    rangePassedThrough: !range, repeatPassedThrough: !repeat,
  }, null, 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
