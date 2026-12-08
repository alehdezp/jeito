import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildStateMap } from "../extensions/codeweave-pi/src/core/state-map.ts";
import { registerReadTool } from "../extensions/codeweave-pi/src/tools/read.ts";
import { registerRefsTool } from "../extensions/codeweave-pi/src/tools/refs.ts";
import { buildShadowedGlobalHint } from "../extensions/shell/codemode-adapter.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function createReadHarness(cwd = REPO_ROOT) {
  let readDef;
  registerReadTool({
    registerTool(def) {
      readDef = def;
    },
  });
  const ctx = {
    cwd,
    sessionManager: {
      getSessionId: () => `exp001-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      getBranch: () => [],
      getCwd: () => cwd,
    },
  };
  return {
    async read(args) {
      const res = await readDef.execute("call-1", args, undefined, undefined, ctx);
      const text = Array.isArray(res?.content)
        ? res.content.map((b) => b.text || "").join("\n")
        : String(res?.text || "");
      return { res, text };
    },
  };
}

test("1. bare read on >1000L code file preserves top-level constants verbatim (P6 peripheral-vision blind spot)", async () => {
  const { read } = createReadHarness();
  const { text } = await read({ path: "extensions/codeweave-pi/src/core/read-renderer.ts" });
  assert.match(text, /const DEFAULT_EXACT_LINES = 1_000;/);
  assert.match(text, /const DEFAULT_EXACT_BUDGET = 45_000;/);
  assert.match(text, /const SAFE_READ_PREFIX_BYTES = 44_000;/);
  assert.match(text, /const MAX_AVG_CHARS_PER_LINE_FOR_BARE = 250;/);
  assert.match(text, /const GENERATED_AUTO_OUTLINE_MIN_LINES = 250;/);
});

test("2. multi-file read({ paths }) streams oversized explicit-range slices instead of outlining small <=14KB bare siblings", async () => {
  const { read } = createReadHarness();
  const { text } = await read({
    paths: [
      "config/tool.yaml",
      "docs/FOUNDER-VISION-AND-MISTAKES-PLAYBOOK.md:1..190",
      "package.json",
    ],
  });
  assert.equal(
    text.includes("config/tool.yaml") && text.includes("outlined for 40 KB batch budget"),
    false,
    "small bare sibling files (tool.yaml, package.json) must arrive in full rather than outlined",
  );
  assert.match(text, /"name":\s*"@alehdezp\/jeito"/, "package.json must be delivered in full");
  assert.match(text, /policy:/, "config/tool.yaml must be delivered in full");
});

test("3. buildShadowedGlobalHint detects persistent V8 heap shadowing without false Promise hint from inspector stack frames", () => {
  const errWithInspectorPromiseFrame = [
    "TypeError: all is not a function",
    "    at cm-29.ts:2:66",
    "    at Session.post (node:inspector:139:22)",
    "    at new Promise (<anonymous>)",
  ].join("\n");
  const hint = buildShadowedGlobalHint(errWithInspectorPromiseFrame);
  assert.ok(hint);
  assert.match(hint, /shadowed jeito's global 'all'/);
  assert.match(hint, /Promise\.all/);
});

test("4. EXP-003: refs surfaces same-file (>256KB monolith) & member-dispatch callers instead of false [EXHAUSTIVE · 0/0 prod callers], and state-map auto-resolves bare SQL tables", async () => {
  const root = mkdtempSync(join(tmpdir(), "exp003-refs-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "exp003-fixture", type: "module" }));
    const pad = "// " + "x".repeat(120) + "\n";
    const monolith = [
      "export function createStore(db) {",
      "  db.exec(`CREATE TABLE IF NOT EXISTS llm_cache (hash TEXT PRIMARY KEY, val TEXT)`);",
      "  return { rerankDocs: (q, docs) => rerankDocs(q, docs) };",
      "}",
      "export function writeCache(db, h, v) {",
      "  db.prepare(`INSERT INTO llm_cache (hash, val) VALUES (?, ?)`).run(h, v);",
      "}",
      pad.repeat(2200), // >270 KB monolith
      "export async function rerankDocs(query, docs) {",
      "  return docs;",
      "}",
      "export async function hybridSearch(store, q, docs) {",
      "  return await store.rerankDocs(q, docs);",
      "}",
    ].join("\n");
    writeFileSync(join(root, "src/store.ts"), monolith);
    writeFileSync(
      join(root, "src/server.ts"),
      "export async function handle(storeFromDi, q) { return storeFromDi.rerankDocs(q, []); }\n",
    );
    writeFileSync(
      join(root, "test/store.test.ts"),
      "import { rerankDocs } from '../src/store.ts';\nrerankDocs('q', []);\n",
    );

    let refsDef;
    registerRefsTool({ registerTool(d) { refsDef = d; } });
    const r = await refsDef.execute("c1", { target: "src/store.ts::rerankDocs", cwd: root }, undefined, undefined, { cwd: root });
    const text = r.content[0].text;
    assert.equal(text.includes("[EXHAUSTIVE · 0/0 prod callers]"), false, "must never stamp false 0/0 exhaustive when same-file/member callers exist");
    assert.match(text, /Same-file callers/);
    assert.match(text, /Member \/ delegated prod call sites/);

    const st = await buildStateMap("llm_cache", { cwd: root });
    assert.match(st.text, /\[STATE MAP: llm_cache\] writers=2 \(1 files\)/);
    assert.match(st.text, /native contract graph/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
