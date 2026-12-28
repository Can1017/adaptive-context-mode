// Assemble the tested Claude Code surface from the upstream multi-host build.
// Do not let the host auto-load Gemini's hooks/hooks.json or upstream upgrade skills.
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeHashes } from "./hash.mjs";

const root = join(import.meta.dirname, "..");
const src = join(root, "release-out");
const dst = join(root, "dist", "claude-code");
rmSync(dst, { recursive: true, force: true });
mkdirSync(dst, { recursive: true });
for (const rel of [
  ".claude-plugin/plugin.json", "hooks/claude-code.json", "fixtures/hook-roundtrip.json",
  "hook.mjs", "server.mjs", "run.mjs", "search.mjs", "cli.mjs", "README.md", "LICENSE",
]) {
  cpSync(join(src, rel), join(dst, rel));
}
writeHashes(dst);
