// Configurable MCP tool profile and SessionStart resume-hint policy for Adaptive Context Mode.
// Preserves full upstream 9-tool mode while offering concise coding (5-tool) and minimal (4-tool) profiles.
import { TOOL_ORDER } from "../contracts/constants.ts";
import type { RegisteredTool, ToolName } from "./registry.ts";

export type ToolProfile = "full" | "coding" | "minimal" | "hook-only";
export type ResumeHintMode = "smart" | "always";

export const TOOL_PROFILE_ENV = "ACM_TOOL_PROFILE";
export const RESUME_HINT_MODE_ENV = "ACM_RESUME_HINT_MODE";
export const EVIDENCE_DIR_ENV = "ACM_EVIDENCE_DIR";

// An ordinary install must keep diagnostic and maintenance commands reachable.
// Narrower profiles are chosen explicitly at launch.
export const DEFAULT_TOOL_PROFILE: ToolProfile = "full";
export const DEFAULT_RESUME_HINT_MODE: ResumeHintMode = "smart";

export const HOOK_ONLY_TOOLS: readonly ToolName[] = Object.freeze([]);

export const CODING_TOOLS: readonly ToolName[] = Object.freeze([
  "ctx_execute",
  "ctx_batch",
  "ctx_index",
  "ctx_search",
  "ctx_resume",
]);

export const MINIMAL_TOOLS: readonly ToolName[] = Object.freeze([
  "ctx_execute",
  "ctx_index",
  "ctx_search",
  "ctx_resume",
]);

export const PROFILE_TOOLS: Readonly<Record<ToolProfile, readonly ToolName[]>> = Object.freeze({
  full: TOOL_ORDER,
  coding: CODING_TOOLS,
  minimal: MINIMAL_TOOLS,
  "hook-only": HOOK_ONLY_TOOLS,
});

// Concise instructions for coding/minimal profiles (keeps core routing rules, ~175 B vs 506 B).
export const CONCISE_INSTRUCTIONS =
  "Filter large outputs (>20 lines) with ctx_execute; print only the answer. Large results are indexed for ctx_search. Denied large Reads: use offset/limit or ctx_execute(file=...).";

// Concise descriptions for coding/minimal profiles.
// IMPORTANT: preserve every tool's exact first backtick span so registry.callExample() / checkCall() keep working.
export const CONCISE_DESCRIPTIONS: Readonly<Partial<Record<ToolName, string>>> = Object.freeze({
  ctx_execute:
    "Example: `ctx_execute({language:\"shell\",code:\"git log --oneline -5\"})`. Required: language, code. Runs code in cwd; returns stdout only. Filter large output in code. `file` sets CTX_FILE; `intent` indexes output for ctx_search; `timeoutMs` max 600000.",
  ctx_search:
    "Example: `ctx_search({queries:[\"auth middleware\"]})`. Required: queries. Searches indexed files and sandbox outputs. `scope`: worktree, project, session. `source`+`queries:[\"\"]` reads in order (`offset` pages). `sort:\"timeline\"` orders by time.",
  ctx_index:
    "Example: `ctx_index({path:\"docs/api.md\"})`. Required: one of path, content, url. Indexes a file, folder, text, or URL for ctx_search. Returns source label and chunk count.",
  ctx_batch:
    "Example: `ctx_batch({commands:[\"git log --oneline -5\"],queries:[\"recent changes\"]})`. Required: commands, queries. Runs shell commands and searches combined output.",
  ctx_resume:
    "Example: `ctx_resume({})`. Required: none. Returns <=2 KB summary of this session's prior task, edits, and errors after compact or resume. Pass `seq` for one full row.",
});

export function resolveToolProfile(env: NodeJS.ProcessEnv = process.env): ToolProfile {
  const raw = env[TOOL_PROFILE_ENV]?.trim().toLowerCase();
  if (raw === "full" || raw === "coding" || raw === "minimal" || raw === "hook-only") return raw;
  // Do not grant more tools on a mistyped restricted profile.
  return raw ? "minimal" : DEFAULT_TOOL_PROFILE;
}

export function isHookOnlyProfile(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveToolProfile(env) === "hook-only";
}

export function resolveResumeHintMode(env: NodeJS.ProcessEnv = process.env): ResumeHintMode {
  const raw = env[RESUME_HINT_MODE_ENV]?.trim().toLowerCase();
  if (raw === "always") return "always";
  if (raw === "smart") return "smart";
  return DEFAULT_RESUME_HINT_MODE;
}

export function selectToolsForProfile(
  allTools: readonly RegisteredTool<unknown>[],
  profile: ToolProfile,
): readonly RegisteredTool<unknown>[] {
  if (profile === "full") return allTools;
  const allow = new Set<ToolName>(PROFILE_TOOLS[profile]);
  return allTools
    .filter((t) => allow.has(t.name))
    .map((t) => {
      const desc = CONCISE_DESCRIPTIONS[t.name];
      return desc === undefined ? t : { ...t, description: desc };
    });
}

export function instructionsForProfile(fullInstructions: string, profile: ToolProfile): string {
  if (profile === "hook-only") return "";
  return profile === "full" ? fullInstructions : CONCISE_INSTRUCTIONS;
}

/** Ensure fallback redirect hints never suggest a tool hidden by the active MCP profile. */
export function filterRedirectForProfile(redirect: string, profile: ToolProfile): string {
  if (profile === "minimal") return redirect.replace(" or ctx_batch", "");
  if (profile === "hook-only") {
    return redirect
      .replace(/ctx_[a-z_]+(?:\([^)]*\))?/g, "native Read(offset, limit) / Grep")
      .replace(/\s+/g, " ")
      .trim();
  }
  return redirect;
}
