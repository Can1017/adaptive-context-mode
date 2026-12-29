import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { handleHook } from "../src/core/hooks/dispatch.ts";
import { selectChunksInMemory } from "../src/core/index/select.ts";
import { resolveProject } from "../src/core/project/resolve.ts";
import { ctxIndex } from "../src/core/tools/index.ts";
import { ctxSearch } from "../src/core/tools/search.ts";

function makeEnv(root) {
  return { ...process.env, CONTEXT_MODE_HOME: join(root, "cm-home"), CLAUDE_PROJECT_DIR: root };
}

function makeCtx(root, env, sessionId = "s-audit-1") {
  return {
    project: resolveProject("claude-code", { env, argv: [], cwd: root }),
    sessionId,
    turn: 1,
    signal: new AbortController().signal,
  };
}

function parseHook(raw) {
  const s = typeof raw === "string" ? raw : raw?.stdout ?? "";
  if (s.trim() === "") return null;
  const parsed = JSON.parse(s);
  return parsed?.hookSpecificOutput ?? parsed;
}

test("multi-query ctx_search keeps distinct windows inside one large chunk in both orders", async () => {
  const root = mkdtempSync(join(tmpdir(), "cm-window-"));
  try {
    const ctx = makeCtx(root, makeEnv(root));
    const chunk = [
      "Section A email delivery check passed for primary queue.",
      "filler_alpha ".repeat(110),
      "Section B filter rule matched active accounts with role verification.",
      "filler_beta ".repeat(110),
      "Section C empty result error: No users found for role=guest.",
    ].join("\n");
    assert.ok(Buffer.byteLength(chunk, "utf8") < 4096, "fits inside a single default chunk");
    await ctxIndex.handler({ content: chunk, source: "audit.log" }, ctx);

    for (const queries of [
      ["filter", "empty"],
      ["empty", "filter"],
      ["email", "filter", "role", "empty"],
    ]) {
      const r = await ctxSearch.handler({ queries, source: "audit.log" }, ctx);
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.includes("No users found"), `missing distinct fact for ${JSON.stringify(queries)}:\n${r.text}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("identical-paragraph multi-query still deduplicates with 'Same as above'", async () => {
  const root = mkdtempSync(join(tmpdir(), "cm-window-ctrl-"));
  try {
    const ctx = makeCtx(root, makeEnv(root));
    await ctxIndex.handler({ content: "alpha and beta sit in the same short paragraph.", source: "same.txt" }, ctx);
    const r = await ctxSearch.handler({ queries: ["alpha", "beta"], source: "same.txt" }, ctx);
    assert.equal(r.isError, false, r.text);
    assert.ok(r.text.includes("Same as above: same.txt (chunk 0)"), r.text);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("seeing individual lines in unrelated windows does not cover their association", async () => {
  const root = mkdtempSync(join(tmpdir(), "cm-pair-"));
  try {
    const ctx = makeCtx(root, makeEnv(root));
    const source = "status.txt";
    const gap = ".".repeat(1400);
    const content = [
      "firstbatch\nowner ops\nstate down",
      gap,
      "owner ops\nstate up",
      gap,
      "lastbatch\nowner admin\nstate up",
    ].join("\n");
    assert.equal((await ctxIndex.handler({ source, content }, ctx)).isError, false);
    const query = (queries) => ctxSearch.handler({ source, queries }, ctx);
    const individual = await query(["state up"]);
    assert.ok(individual.text.includes("owner ops\nstate up"), individual.text);
    for (const queries of [["firstbatch", "lastbatch", "state up"], ["lastbatch", "firstbatch", "state up"]]) {
      const joined = await query(queries);
      assert.ok(joined.text.includes("owner ops\nstate up"), joined.text);
      assert.ok(joined.text.includes("owner ops\nstate down"), joined.text);
      assert.ok(joined.text.includes("owner admin\nstate up"), joined.text);
    }
    const duplicate = await query(["state up", "state up"]);
    assert.equal(duplicate.text.split("owner ops\nstate up").length - 1, 1);
    assert.match(duplicate.text, /Same as above:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("H9 miss cue reports fallback without altering ordered text, matches, source card, or OUTPUT_CAP", async () => {
  const root = mkdtempSync(join(tmpdir(), "cm-h9-cue-"));
  try {
    const ctx = makeCtx(root, makeEnv(root));
    const source = "target";
    const content = "zxq74182 = 866525";
    assert.equal((await ctxIndex.handler({ source, content }, ctx)).isError, false);
    const ask = async (queries) => {
      const answer = await ctxSearch.handler({ source, queries, scope: "session" }, ctx);
      assert.equal(answer.isError, false);
      return answer.text;
    };
    assert.equal(await ask([""]), 'Source "target" in order, bytes 0-17 of 17:\n' + content);
    const miss = await ask(["zzabsent974113"]);
    assert.ok(miss.split("\n")[0].includes("no match"));
    assert.equal(miss.slice(miss.indexOf("\n") + 1), content);
    assert.ok(!(await ask(["zxq74182"])).includes("no match"));
    assert.ok(!(await ask(["zzabsent974113", "zxq74182"])).includes("no match"));
    assert.ok(!(await ask([])).includes("no match"));

    const uniSrc = "unicode.log";
    const uniContent = Array.from({ length: 1150 }, (_, i) => "record " + i + " payload 正常 🌏").join("\n");
    assert.equal((await ctxIndex.handler({ source: uniSrc, content: uniContent }, ctx)).isError, false);
    for (const terms of [["z".repeat(20000)], ["界".repeat(6000)], Array.from({ length: 1400 }, (_, i) => "absent" + i)]) {
      let offset = 0;
      let seen = "";
      while (true) {
        const queries = offset === 0 ? terms : [""];
        const page = await ctxSearch.handler({ source: uniSrc, queries, offset }, ctx);
        assert.equal(page.isError, false);
        assert.ok(Buffer.byteLength(page.text) <= 16384);
        const nl = page.text.indexOf("\n");
        assert.ok(nl > 0 && nl < 512, "a bounded header leaves room for the data");
        assert.equal(page.text.slice(0, nl).includes("no match"), offset === 0);
        const more = page.text.lastIndexOf("\nMore: ");
        const text = page.text.slice(nl + 1, more < 0 ? undefined : more);
        assert.ok(text.length > 0);
        seen += text;
        if (more < 0) break;
        const cursor = page.text.slice(more).match(/offset:(\d+)/);
        assert.ok(cursor && Number(cursor[1]) > offset);
        offset = Number(cursor[1]);
        assert.equal(Buffer.byteLength(seen), offset);
      }
      assert.equal(seen, uniContent);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("H9 labels keyword misses without changing upstream 50% ordered page-in feedback", async () => {
  const root = mkdtempSync(join(tmpdir(), "cm-h9-lb-"));
  try {
    const env = makeEnv(root);
    const content = "orchid metric=up payload=ok\n".repeat(215).trimEnd();
    for (const [i, input] of [{ queries: ["Bash"] }, { queries: ["missing"], offset: 5 }, { queries: ["cat fixture2"] }].entries()) {
      const sid = "s-h9-lb-" + i;
      const ctx = makeCtx(root, env, sid);
      const post = (id) => ({
        session_id: sid,
        cwd: root,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "cat fixture" + i },
        tool_use_id: "toolu_miss_" + i + id,
        tool_response: { stdout: content, stderr: "", interrupted: false, isImage: false },
      });
      const first = parseHook(await handleHook("claude-code", post("a"), env));
      const source = first.updatedToolOutput.stdout.match(/source:"([^"]+)"/)[1];
      const response = await ctxSearch.handler({ source, ...input }, ctx);
      assert.ok(response.text.split("\n")[0].includes("no match"), response.text.slice(0, 160));
      assert.ok(response.text.endsWith(content.slice(input.offset ?? 0)));
      assert.equal(parseHook(await handleHook("claude-code", post("b"), env)), null, "a page-in over half still passes the next output whole");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("selectChunksInMemory keeps complete ordered chunks without building a temporary FTS5 index", (t) => {
  const items = ["α", "猫", "z"].map((text, ord) => ({ text, ord, bytes: Buffer.byteLength(text) }));
  const budget = Buffer.byteLength("α\n猫\nz");
  const exec = t.mock.method(DatabaseSync.prototype, "exec");
  try {
    const result = selectChunksInMemory(items, "absent term", budget, "document");
    assert.deepEqual(result, { text: "α\n猫\nz", more: null });
    const indexes = () => exec.mock.calls.filter((c) => String(c.arguments[0]).includes("USING fts5")).length;
    assert.equal(indexes(), 0, "no ranking is needed when all chunks fit");
    const short = selectChunksInMemory(items, "absent term", budget - 1, "document");
    assert.ok(indexes() > 0, "account for both separators before skipping the selector");
    assert.match(short.more, /ctx_search/);
    assert.equal(selectChunksInMemory([...items].reverse(), "z", budget).text, result.text);
  } finally {
    exec.mock.restore();
  }
});
