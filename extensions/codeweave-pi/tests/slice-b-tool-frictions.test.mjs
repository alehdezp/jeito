import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerGrepTool } from "../src/tools/grep.ts";
import { registerWriteTool } from "../src/tools/write.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { boundVerifyOutput } from "../src/tools/edit.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerLspValidateTool } from "../src/tools/lsp-validate.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { checkShapeProprioceptionNote } from "../src/core/shape-proprioception.ts";
import { buildStateMap } from "../src/core/state-map.ts";
import { buildDocsClaimsLedger } from "../src/core/docs-claims-view.ts";
import { referenceTokenCount } from "../src/core/harness-result.ts";
import { shutdownLspValidation } from "../src/core/lsp-validation.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeCtx(cwd, sessionId = `slice-b-${Date.now()}-${Math.random().toString(36).slice(2)}`) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
      getCwd: () => cwd,
    },
  };
}

function makeRegistry(opts = {}) {
  const tools = new Map();
  const pi = { registerTool(t) { tools.set(t.name, t); } };
  registerGrepTool(pi, opts.grepOptions);
  registerWriteTool(pi);
  registerEditTool(pi);
  registerReadTool(pi);
  registerRefsTool(pi);
  registerLspValidateTool(pi);
  registerDocsSearchTool(pi);
  return tools;
}

// ============================================================================
// 1. `grep`: Safety-Ceiling Summary Fallback + `patterns[]` + Small Test Expansion
// ============================================================================

test("1a. grep safety-ceiling fallback returns bounded [SELECTED] per-branch + per-file summary instead of 0-hit ceiling crash", async (t) => {
  const root = makeTempDir("slice-b-grep-ceiling-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  const cacheFile = join(root, "src", "cache.ts");
  const rerankFile = join(root, "src", "rerank.ts");
  writeFileSync(cacheFile, "export const cache = new Map();\n");
  writeFileSync(rerankFile, "export function rerank() { return llm_cache(); }\n");

  // Simulate a 350 KB+ native response on `rerank|llm_cache|cache` that would otherwise trip MAX_MODEL_TEXT_BYTES / MAX_MODEL_DETAILS_BYTES
  const hugeGroups = [];
  const hugeMatches = [];
  const hugeLines = ['# Search: "rerank|llm_cache|cache" · [EXHAUSTIVE] · Resolved: regex', ""];
  for (let i = 0; i < 40; i++) {
    const rel = `src/mod_${String(i).padStart(2, "0")}.ts`;
    const fileMatches = [];
    hugeLines.push(`### [${rel}#AAAAAAAA] (500L) · 45 matches`);
    for (let l = 1; l <= 45; l++) {
      const txt = i < 2
        ? `const v_${i}_${l} = rerank(item_${l}, "${"x".repeat(120)}");`
        : i === 2
          ? `const v_${i}_${l} = llm_cache.get("k_${l}_${"y".repeat(120)}");`
          : `const v_${i}_${l} = cache.get("k_${l}_${"z".repeat(120)}");`;
      fileMatches.push({ line: l, text: txt });
      hugeMatches.push({ path: rel, line: l, text: txt });
      hugeLines.push(`${l}: ${txt}`);
    }
    hugeGroups.push({ path: rel, matchCount: fileMatches.length, matches: fileMatches });
  }
  const rawHugeText = hugeLines.join("\n");
  assert.ok(Buffer.byteLength(rawHugeText, "utf8") > 200_000, "fixture text must exceed 128 KB ceiling");

  const tools = makeRegistry({
    grepOptions: {
      callNative: async () => ({
        text: rawHugeText,
        sourceRoot: root,
        sourceSnapshots: [],
        structured: {
          schemaVersion: 1,
          operation: "pi_nav_search",
          data: {
            query: "rerank|llm_cache|cache",
            mode: "matches",
            resolvedSyntax: "regex",
            groups: hugeGroups,
            matches: hugeMatches,
            coverage: { complete: true, more: false },
          },
          completeness: { complete: true, returned: hugeMatches.length, total: hugeMatches.length },
          diagnostics: [],
        },
      }),
    },
  });

  const ctx = makeCtx(root, "slice-b-ceiling-sess");
  // Pass contextLines: 1 so formatRoleBucketedMatches is bypassed and baselineText itself exceeds MAX_MODEL_TEXT_BYTES
  const res = await tools.get("grep").execute(
    "g-ceiling",
    { pattern: "rerank|llm_cache|cache", syntax: "regex", contextLines: 1 },
    undefined,
    undefined,
    ctx,
  );
  const text = res.content[0].text;
  assert.doesNotMatch(text, /withheld by the model-facing output safety ceiling/i, `must never crash with 0-hit ceiling error:\n${text}`);
  assert.match(text, /\[SELECTED\]/, `expected [SELECTED] summary badge:\n${text}`);
  assert.match(text, /Branch hit counts:/, `expected per-branch hit counts:\n${text}`);
  assert.match(text, /"cache":/, `expected "cache" branch count:\n${text}`);
  assert.match(text, /"rerank":/, `expected "rerank" branch count:\n${text}`);
  assert.match(text, /"llm_cache":/, `expected "llm_cache" branch count:\n${text}`);
  assert.ok(res.structuredContent?.ok === true, `expected ok:true, got: ${JSON.stringify(res.structuredContent)}`);
  assert.ok(res.structuredContent?.branchCounts?.cache > res.structuredContent?.branchCounts?.rerank);
  assert.ok(res.structuredContent?.matches?.length > 0, "expected sample matches in structuredContent");
  assert.ok(referenceTokenCount(text) <= 4_000, `summary must fit 4,000 tokens (got ${referenceTokenCount(text)})`);
});

test("1b. grep supports patterns: string[] with per-pattern hit counts and matches", async (t) => {
  const root = makeTempDir("slice-b-grep-patterns-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "pkg"), { recursive: true });
  writeFileSync(join(root, "pkg", "engine.go"), "package pkg\nfunc StartEngine() { abortRun() }\n");
  writeFileSync(join(root, "pkg", "abort.go"), "package pkg\nfunc abortRun() { flushIngester() }\n");
  writeFileSync(join(root, "pkg", "ingester.go"), "package pkg\nfunc flushIngester() {}\n");

  const tools = makeRegistry();
  const ctx = makeCtx(root, "slice-b-patterns-sess");
  const res = await tools.get("grep").execute(
    "g-patterns",
    { patterns: ["StartEngine", "flushIngester", "NonExistentToken"], paths: ["pkg"] },
    undefined,
    undefined,
    ctx,
  );
  const text = res.content[0].text;
  assert.equal(res.structuredContent?.ok, true, text);
  assert.match(text, /Pattern counts:/);
  assert.match(text, /"StartEngine"=1/);
  assert.match(text, /"flushIngester"=2/);
  assert.match(text, /"NonExistentToken"=0/);
  assert.equal(res.structuredContent?.patterns?.length, 3);
  assert.equal(res.structuredContent?.patterns?.[2]?.totalMatches, 0);
});

test("1c. grep auto-expands test files for small <=80-match searches (e.g. 43 hits across 15 Go files including 6 *_test.go) without cursor round-trip", async (t) => {
  const root = makeTempDir("slice-b-grep-go-tests-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "pkg", "core"), { recursive: true });

  // 9 prod Go files (3 hits each = 27) + 6 Go test files (2-3 hits each = 16) => 43 total hits across 15 files
  for (let i = 0; i < 9; i++) {
    const dir = join(root, "pkg", `mod${i}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `handler_${i}.go`),
      [
        `package mod${i}`,
        `func RunMod${i}(e *Engine) {`,
        `  e.AbortHandle("m${i}_a")`,
        `  e.AbortHandle("m${i}_b")`,
        `  e.AbortHandle("m${i}_c")`,
        `}`,
      ].join("\n") + "\n",
    );
  }
  for (let i = 0; i < 6; i++) {
    const dir = join(root, "pkg", `mod${i}`);
    const extra = i < 4 ? '\n  e.AbortHandle("t_extra")' : "";
    writeFileSync(
      join(dir, `handler_${i}_test.go`),
      [
        `package mod${i}`,
        `func TestMod${i}(t *testing.T) {`,
        `  e.AbortHandle("t${i}_a")`,
        `  e.AbortHandle("t${i}_b")${extra}`,
        `}`,
      ].join("\n") + "\n",
    );
  }

  const tools = makeRegistry();
  const ctx = makeCtx(root, "slice-b-go-tests-sess");
  const res = await tools.get("grep").execute(
    "g-go-small",
    { pattern: "AbortHandle", paths: ["pkg"] },
    undefined,
    undefined,
    ctx,
  );
  const text = res.content[0].text;
  assert.equal(res.structuredContent?.ok, true, text);
  assert.equal(res.structuredContent?.complete, true, `expected complete:true without cursor pagination:\n${text}`);
  assert.equal(res.structuredContent?.cursor, undefined, `must not force cursor round-trip on 43-hit search:\n${text}`);
  assert.doesNotMatch(text, /Tests & Data\/Locales \(collapsed/, `tests must not be collapsed on 43-hit search:\n${text}`);
  for (let i = 0; i < 6; i++) {
    assert.match(text, new RegExp(`handler_${i}_test\\.go`), `expected test file handler_${i}_test.go inline`);
  }

  // Explicit expandTests: false still collapses tests cleanly
  const collapsedRes = await tools.get("grep").execute(
    "g-go-collapsed",
    { pattern: "AbortHandle", paths: ["pkg"], expandTests: false },
    undefined,
    undefined,
    ctx,
  );
  assert.match(collapsedRes.content[0].text, /Tests & Data\/Locales \(collapsed/);
});

// ============================================================================
// 2. `write` & `edit`: Multi-File `write` + `verify`/`lsp` + `[shape]` + Self-Authored Unseen-Line & Blank-Line Tolerance
// ============================================================================

test("2a. multi-file write creates sibling modules atomically in 1 turn with verify and atomic preflight refusal", async (t) => {
  const root = makeTempDir("slice-b-write-multi-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tools = makeRegistry();
  const ctx = makeCtx(root, "slice-b-write-sess");
  const writeTool = tools.get("write");

  // Multi-file creation + verify running ONCE after all files land
  const res = await writeTool.execute(
    "w-batch-1",
    {
      files: [
        { path: "src/schema.ts", content: "export interface Config { port: number }\n" },
        { path: "src/core.ts", content: 'import type { Config } from "./schema.ts";\nexport function portOf(c: Config): number { return c.port; }\n' },
        { path: "src/main.ts", content: 'import { portOf } from "./core.ts";\nconsole.log(portOf({ port: 8080 }));\n' },
      ],
      verify: "node --no-warnings --experimental-strip-types src/main.ts",
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(res.isError, false, res.content[0].text);
  assert.equal(res.structuredContent?.ok, true);
  assert.equal(res.structuredContent?.files?.length, 3);
  assert.equal(res.structuredContent?.verify?.ok, true);
  assert.match(res.structuredContent?.verify?.output ?? "", /8080/);
  assert.ok(existsSync(join(root, "src/schema.ts")));
  assert.ok(existsSync(join(root, "src/core.ts")));
  assert.ok(existsSync(join(root, "src/main.ts")));

  // Atomic preflight refusal: one existing file without overwrite:true refuses ENTIRE batch (0 new files written!)
  const refuseRes = await writeTool.execute(
    "w-batch-refuse",
    {
      files: [
        { path: "src/brand_new.ts", content: "export const x = 1;\n" },
        { path: "src/main.ts", content: "overwrite attempt without flag\n" },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(refuseRes.structuredContent?.ok, false);
  assert.equal(existsSync(join(root, "src/brand_new.ts")), false, "atomic batch preflight must write 0 files on refusal");
});

test("2b. [shape] never suggests extracting main or run_cli into *-helpers.*", () => {
  // Construct a >=360L Rust main.rs with deep nesting + 2 clusters where `main` & `run_cli` are in the smaller cluster
  const lines = [];
  for (let i = 0; i < 6; i++) {
    lines.push(`fn sim_step_${i}(x: i32) -> i32 {`);
    lines.push(`    if x > 0 {`);
    lines.push(`        if x > 1 {`);
    lines.push(`            if x > 2 {`);
    lines.push(`                if x > 3 {`);
    lines.push(`                    if x > 4 {`);
    for (let k = 0; k < 42; k++) lines.push(`                        let v_${k} = x + ${k};`);
    lines.push(`                        return x + ${i};`);
    lines.push(`                    }`);
    lines.push(`                }`);
    lines.push(`            }`);
    lines.push(`        }`);
    lines.push(`    }`);
    lines.push(`    0`);
    lines.push(`}`);
  }
  lines.push(
    "fn run_cli() { main(); }",
    "fn main() {",
    '    println!("start");',
    "}",
  );
  const src = lines.join("\n") + "\n";
  const note = checkShapeProprioceptionNote({
    filePath: "/tmp/proj/src/main.rs",
    display: "src/main.rs",
    beforeText: "",
    afterText: src,
    mode: "write",
    sessionId: "slice-b-shape-sess",
  });
  if (note) {
    assert.doesNotMatch(note, /from:\s*"src\/main\.rs::\[[^\]]*\b(?:main|run_cli)\b/, `must never suggest extracting main/run_cli:\n${note}`);
    assert.doesNotMatch(note, /main-helpers\.rs/, `must never suggest main-helpers.rs:\n${note}`);
  }
});

test("2c. edit authorizes unique REPLACE MATCH on self-authored files without unseen-line refusal, while protecting untouched third-party files", async (t) => {
  const root = makeTempDir("slice-b-self-authored-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  snapshots.clear();
  const tools = makeRegistry();
  const sessId = "slice-b-auth-sess";
  const ctx = makeCtx(root, sessId);

  // 1. Self-authored file via write()
  const lines = Array.from({ length: 60 }, (_, i) => `export const item_${i + 1} = ${i + 1};`);
  const content = lines.join("\n") + "\n";
  const writeRes = await tools.get("write").execute("w-own", { path: "own.ts", content }, undefined, undefined, ctx);
  const hash = writeRes.structuredContent.hash;
  assert.ok(hash);

  // Simulate partial-only snapshot authority (as if snapshot was narrowed to lines 1..5 after compression/re-read)
  const ownCanon = realpathSync(join(root, "own.ts"));
  snapshots.invalidate(ownCanon);
  snapshots.record(ownCanon, content, [1, 2, 3, 4, 5]);
  snapshots.markSessionAuthored(ownCanon, sessId);

  // Unique REPLACE MATCH on unseen line 50 succeeds cleanly because session authored own.ts AND hash matches!
  const ownEdit = await applyPatch({
    cwd: root,
    sessionId: sessId,
    patch: `[own.ts#${hash}]\nREPLACE MATCH:\n-export const item_50 = 50;\n+export const item_50 = 500;`,
  });
  assert.equal(ownEdit.details.status, "success", ownEdit.text);
  assert.match(readFileSync(ownCanon, "utf8"), /item_50 = 500;/);

  // 2. Untouched third-party file with only lines 1..5 seen STILL refuses unseen line 50!
  const thirdPath = join(root, "third_party.ts");
  writeFileSync(thirdPath, content);
  const thirdCanon = realpathSync(thirdPath);
  const thirdHash = computeTag(content);
  snapshots.record(thirdCanon, content, [1, 2, 3, 4, 5]);

  const thirdEdit = await applyPatch({
    cwd: root,
    sessionId: sessId,
    patch: `[third_party.ts#${thirdHash}]\nREPLACE MATCH:\n-export const item_50 = 50;\n+export const item_50 = 500;`,
  });
  assert.equal(thirdEdit.details.status, "error", "untouched third-party file must still refuse unseen lines");
  assert.match(thirdEdit.text, /Refused mutation across unseen lines/);
});

test("2d. edit REPLACE MATCH tolerates harmless leading/trailing blank line when unique, but still refuses ambiguous matches", async (t) => {
  const root = makeTempDir("slice-b-blank-tol-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  snapshots.clear();
  const file = join(root, "app.ts");
  const initial = [
    "export function alpha() {",
    "  return 1;",
    "}",
    "export function beta() {",
    "  return 2;",
    "}",
    "export function dup() {",
    "  return 9;",
    "}",
    "export function dup2() {",
    "  return 9;",
    "}",
  ].join("\n") + "\n";
  writeFileSync(file, initial);
  const canon = realpathSync(file);
  const hash = computeTag(initial);
  snapshots.record(canon, initial);

  // Patch includes an extra leading AND trailing blank line around `beta()` that aren't in the file -> unique match succeeds!
  const okRes = await applyPatch({
    cwd: root,
    patch: [
      `[app.ts#${hash}]`,
      "REPLACE MATCH:",
      "-",
      "-export function beta() {",
      "-  return 2;",
      "-}",
      "-",
      "+",
      "+export function beta() {",
      "+  return 22;",
      "+}",
      "+",
    ].join("\n"),
  });
  assert.equal(okRes.details.status, "success", okRes.text);
  const after = readFileSync(file, "utf8");
  assert.match(after, /return 22;/);

  // Ambiguous trimmed match (`return 9;` appears twice) MUST still refuse with match_ambiguous!
  const nextHash = computeTag(after);
  const ambRes = await applyPatch({
    cwd: root,
    patch: [
      `[app.ts#${nextHash}]`,
      "REPLACE MATCH:",
      "-",
      "-  return 9;",
      "-",
      "+  return 99;",
    ].join("\n"),
  });
  assert.equal(ambRes.details.status, "error");
  assert.match(ambRes.text, /match_ambiguous/);
});

// ============================================================================
// 3. `refs` (Rust SQLite + queries up to 10 + includeTests), `lsp_validate` (.go), & `docs_search` (claims)
// ============================================================================

test("3a. refs('graph.sqlite') detects Rust SQLite writers (Connection::open, execute_batch, execute INSERT/CREATE TABLE)", async (t) => {
  const root = makeTempDir("slice-b-rust-sqlite-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src", "graph.rs"),
    [
      "use rusqlite::{Connection, params};",
      'pub const GRAPH_DB: &str = "graph.sqlite";',
      "",
      "pub struct GraphStore { conn: Connection }",
      "",
      "impl GraphStore {",
      "    pub fn open(dir: &std::path::Path) -> rusqlite::Result<Self> {",
      "        let mut conn = Connection::open(dir.join(GRAPH_DB))?;",
      '        conn.execute_batch("CREATE TABLE IF NOT EXISTS nodes (id INTEGER PRIMARY KEY, name TEXT);")?;',
      "        Ok(Self { conn })",
      "    }",
      "",
      "    pub fn upsert_node(&self, id: i64, name: &str) -> rusqlite::Result<()> {",
      "        self.conn.execute(",
      '            "INSERT OR REPLACE INTO nodes (id, name) VALUES (?1, ?2)",',
      "            params![id, name],",
      "        )?;",
      "        Ok(())",
      "    }",
      "",
      "    pub fn count_nodes(&self) -> rusqlite::Result<i64> {",
      '        self.conn.query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get(0))',
      "    }",
      "}",
    ].join("\n") + "\n",
  );

  const state = await buildStateMap("graph.sqlite", { cwd: root });
  assert.equal(state.ok, true, state.text);
  assert.ok(state.writers.length >= 2, `expected >= 2 Rust SQLite writers in graph.rs, got:\n${state.text}`);
  assert.ok(state.writers.some(w => w.path.endsWith("graph.rs")), state.text);
  assert.ok(state.readers.some(r => r.path.endsWith("graph.rs")), state.text);
});

test("3b. refs supports up to 10 queries in queries[] and advertises polyglot Go/Rust/Python/TS", async (t) => {
  const root = makeTempDir("slice-b-refs-q10-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  const names = [];
  for (let i = 1; i <= 8; i++) {
    const name = `symbolCapTest${i}`;
    names.push(name);
    writeFileSync(join(root, "src", `m${i}.ts`), `export function ${name}() { return ${i}; }\n`);
  }
  const tools = makeRegistry();
  const refsTool = tools.get("refs");
  assert.match(refsTool.description, /Go.*Rust.*Python/i, "refs description must explicitly highlight polyglot Go/Rust/Python");
  const ctx = makeCtx(root, "slice-b-refs-q10-sess");
  const res = await refsTool.execute("r-q8", { queries: names }, undefined, undefined, ctx);
  assert.equal(res.structuredContent?.ok, true, res.content[0].text);
  assert.ok(
    res.structuredContent?.target?.includes("symbolCapTest8"),
    `queries[] cap must accept >5 queries (up to 10), got target: ${res.structuredContent?.target}`,
  );
});

test("3c. lsp_validate supports .go files (auto-discovery + gopls or package-scoped go vet fallback)", async (t) => {
  const root = makeTempDir("slice-b-lsp-go-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: root });
  writeFileSync(join(root, "go.mod"), "module example.com/sliceb\n\ngo 1.21\n");
  writeFileSync(join(root, "good.go"), "package sliceb\n\nfunc Add(a, b int) int { return a + b }\n");

  const tools = makeRegistry();
  const lspTool = tools.get("lsp_validate");
  assert.match(lspTool.description, /\.go/, "lsp_validate description must explicitly list .go");

  const ctx = makeCtx(root, "slice-b-lsp-go-sess");
  // Check if `go` is installed on host before asserting go vet execution verdict
  let hasGo = false;
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    hasGo = true;
  } catch {}

  const cleanRes = await lspTool.execute("lsp-go-1", {}, undefined, undefined, ctx);
  const cleanFile = cleanRes.structuredContent?.files?.find(f => f.path.endsWith("good.go"));
  assert.ok(cleanFile, `expected auto-discovery of untracked good.go, got: ${JSON.stringify(cleanRes.structuredContent)}`);
  if (hasGo) {
    assert.equal(cleanFile.status, "clean", `expected clean .go file via gopls/go vet, got: ${JSON.stringify(cleanFile)}`);

    // Introduce a real Go type error and verify lsp_validate catches it with line number!
    writeFileSync(join(root, "bad.go"), 'package sliceb\n\nfunc Broken() int { return "not-an-int" }\n');
    const badRes = await lspTool.execute("lsp-go-2", { paths: ["bad.go"] }, undefined, undefined, ctx);
    const badFile = badRes.structuredContent?.files?.find(f => f.path.endsWith("bad.go"));
    assert.ok(badFile, JSON.stringify(badRes.structuredContent));
    assert.ok(badFile.status === "error" || badFile.status === "diagnostics", `expected diagnostic on broken Go file, got: ${JSON.stringify(badFile)}`);
    assert.ok((badFile.diagnostics?.length ?? 0) >= 1, JSON.stringify(badFile));
  }
});

test("3d. docs_search(view:'claims') eliminates spurious cross-doc conflicts while preserving real conflicts and clean closureComplete", async (t) => {
  const root = makeTempDir("slice-b-docs-claims-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "docs", "adr"), { recursive: true });
  mkdirSync(join(root, "extensions", "shell", "docs"), { recursive: true });
  mkdirSync(join(root, "extensions", "websift", "docs"), { recursive: true });

  // Unrelated extension docs with different benchmark/token numbers (must NOT conflict!)
  writeFileSync(
    join(root, "extensions", "shell", "docs", "perf.md"),
    "# Shell Perf\n\nBenchmark latency: 120ms across 4,000 tokens and 15 files.\n",
  );
  writeFileSync(
    join(root, "extensions", "websift", "docs", "perf.md"),
    "# Websift Perf\n\nBenchmark latency: 480ms across 10,500 tokens and 42 files.\n",
  );
  // Same file two sections with different numbers (must NOT conflict with itself!)
  writeFileSync(
    join(root, "docs", "adr", "budgets.md"),
    [
      "# Budgets",
      "## Fast Path",
      "Default step is 10ms for tiny lookups.",
      "## Slow Path",
      "Default step is 250ms for cold scans.",
    ].join("\n") + "\n",
  );
  // Historical/superseded doc (must NOT conflict with active!)
  writeFileSync(
    join(root, "docs", "adr", "old-retry.md"),
    "---\nstatus: superseded\nsuperseded_by: docs/adr/new-retry.md\n---\n# Old Retry\n\nretry_timeout = 15s\n",
  );
  writeFileSync(
    join(root, "docs", "adr", "new-retry.md"),
    "---\nstatus: active\nsupersedes: docs/adr/old-retry.md\n---\n# New Retry\n\nretry_timeout = 45s\n",
  );

  const cleanLedger = buildDocsClaimsLedger(
    "benchmark latency retry",
    [
      { path: "extensions/shell/docs/perf.md", readSelector: "extensions/shell/docs/perf.md:1..3", startLine: 1, endLine: 3, authorityRole: "current", finalScore: 5 },
      { path: "extensions/websift/docs/perf.md", readSelector: "extensions/websift/docs/perf.md:1..3", startLine: 1, endLine: 3, authorityRole: "current", finalScore: 5 },
      { path: "docs/adr/budgets.md", readSelector: "docs/adr/budgets.md:2..3", startLine: 2, endLine: 3, authorityRole: "current", finalScore: 5 },
      { path: "docs/adr/budgets.md", readSelector: "docs/adr/budgets.md:4..5", startLine: 4, endLine: 5, authorityRole: "current", finalScore: 5 },
      { path: "docs/adr/old-retry.md", readSelector: "docs/adr/old-retry.md:1..7", startLine: 1, endLine: 7, authorityRole: "superseded", superseded: true, current: false, supersededBy: "docs/adr/new-retry.md", finalScore: 4 },
      { path: "docs/adr/new-retry.md", readSelector: "docs/adr/new-retry.md:1..7", startLine: 1, endLine: 7, authorityRole: "current", finalScore: 6 },
    ],
    root,
  );
  assert.equal(cleanLedger.conflicts.length, 0, `expected 0 spurious conflicts, got: ${JSON.stringify(cleanLedger.conflicts)}`);

  // Real active conflict on same config key STILL fires!
  writeFileSync(join(root, "docs", "adr", "competing-retry.md"), "---\nstatus: active\n---\n# Competing Retry\n\nretry_timeout = 90s\n");
  const conflictLedger = buildDocsClaimsLedger(
    "retry_timeout",
    [
      { path: "docs/adr/new-retry.md", readSelector: "docs/adr/new-retry.md:1..7", startLine: 1, endLine: 7, authorityRole: "current", finalScore: 6 },
      { path: "docs/adr/competing-retry.md", readSelector: "docs/adr/competing-retry.md:1..6", startLine: 1, endLine: 6, authorityRole: "current", finalScore: 6 },
    ],
    root,
  );
  assert.equal(conflictLedger.conflicts.length, 1, `expected 1 genuine conflict, got: ${JSON.stringify(conflictLedger.conflicts)}`);
  assert.equal(conflictLedger.conflicts[0].kind, "numerical_conflict");
  assert.equal(conflictLedger.conflicts[0].key, "retry_timeout");

  // Prose sentences sharing only 1 domain word + pronouns ("redirect" + "their") across user/spec docs must NOT emit a bogus rule_conflict!
  writeFileSync(
    join(root, "docs", "spec-proxy.md"),
    "# Proxy Spec\n\nThe outbound proxy must never follow a redirect to their internal network.\n",
  );
  writeFileSync(
    join(root, "docs", "user-guide.md"),
    "# User Guide\n\nSite audits allow teams to inspect redirect chains across their public pages.\n",
  );
  const nonConflictLedger = buildDocsClaimsLedger(
    "redirect their proxy",
    [
      { path: "docs/spec-proxy.md", readSelector: "docs/spec-proxy.md:1..3", startLine: 1, endLine: 3, authorityRole: "current", finalScore: 5 },
      { path: "docs/user-guide.md", readSelector: "docs/user-guide.md:1..3", startLine: 1, endLine: 3, authorityRole: "current", finalScore: 5 },
    ],
    root,
  );
  assert.equal(nonConflictLedger.conflicts.length, 0, `expected 0 false-positive rule conflicts, got: ${JSON.stringify(nonConflictLedger.conflicts)}`);

  // closureComplete stays true even when >12 casual wikilinks exist on a matched doc!
  const linkedLines = ["# Hub Doc", ""];
  for (let i = 1; i <= 16; i++) {
    writeFileSync(join(root, "docs", `note-${i}.md`), `# Note ${i}\n\nCasual note ${i} about retry policy.\n`);
    linkedLines.push(`- See [[note-${i}.md]]`);
  }
  writeFileSync(join(root, "docs", "hub.md"), linkedLines.join("\n") + "\n");

  const tools = makeRegistry();
  const ctx = makeCtx(root, "slice-b-docs-closure-sess");
  const docsRes = await tools.get("docs_search").execute(
    "d-closure",
    { query: "retry_timeout policy", view: "claims" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(docsRes.structuredContent?.closureComplete, true, `casual wikilinks must not poison closureComplete: ${docsRes.content[0].text}`);
});

test("3e. lsp_validate({}) works without INVALID CALL in non-git greenfield folders by validating session-authored files from SnapshotStore", async (t) => {
  const root = makeTempDir("jeito-greenfield-nogit-lsp-");
  t.after(async () => {
    await shutdownLspValidation();
    rmSync(root, { recursive: true, force: true });
  });

  const tools = makeRegistry();
  const ctx = makeCtx(root, "greenfield-nogit-sess");

  // Before any files are written, zero-arg lsp_validate({}) returns a clean 0-file receipt instead of INVALID CALL
  const emptyRes = await tools.get("lsp_validate").execute("lsp-empty", {}, undefined, undefined, ctx);
  assert.equal(emptyRes.isError, undefined, `expected 0-file non-git receipt, got: ${emptyRes.content[0].text}`);
  assert.match(emptyRes.content[0].text, /0 session-touched code files/);

  // Write a greenfield Node ESM file in this non-git directory, then call zero-arg lsp_validate({})
  await tools.get("write").execute(
    "w-gf",
    { path: "src/math.mjs", content: "export function add(a, b) {\n  return a + b;\n}\n" },
    undefined,
    undefined,
    ctx,
  );
  const afterWriteRes = await tools.get("lsp_validate").execute("lsp-gf", {}, undefined, undefined, ctx);
  assert.equal(afterWriteRes.isError, undefined, `expected clean non-git lsp_validate({}), got: ${afterWriteRes.content[0].text}`);
  assert.equal(afterWriteRes.content[0].text.includes("INVALID CALL"), false);
});

test("2e. REPLACE MATCH refuses multi-line block duplication when '-' is omitted while allowing sibling test/JSX appends", async (t) => {
  const root = makeTempDir("slice-b-dup-block-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  snapshots.clear();

  const shotFile = join(root, "shot.ts");
  const source = [
    "export function runShot(flag: boolean, page: any) {",
    "  let shot = null;",
    "  if (!shot && flag && page) {",
    "    shot = page.takeOld();",
    "  }",
    "  return shot;",
    "}",
  ].join("\n") + "\n";
  writeFileSync(shotFile, source);
  const canon = realpathSync(shotFile);
  const tag = computeTag(source);
  snapshots.record(canon, source);

  // Omitted '-' on multi-line if-block followed by '+' replacement block must fail closed
  const dupRes = await applyPatch({
    cwd: root,
    patch: [
      `[shot.ts#${tag}]`,
      "REPLACE MATCH:",
      "   if (!shot && flag && page) {",
      "     shot = page.takeOld();",
      "   }",
      "+  if (!shot && flag && page) {",
      "+    shot = page.takeNew();",
      "+    page.flush();",
      "+  }",
    ].join("\n"),
  });
  assert.equal(dupRes.details.status, "error");
  assert.match(dupRes.text, /omitted '-' on multi-line block/);

  // Legitimate sibling test block append with zero '-' lines must succeed
  const testFile = join(root, "a.test.ts");
  const testSrc = [
    'test("case", () => {',
    "  const a = 1;",
    "});",
  ].join("\n") + "\n";
  writeFileSync(testFile, testSrc);
  const testCanon = realpathSync(testFile);
  const testTag = computeTag(testSrc);
  snapshots.record(testCanon, testSrc);

  const okRes = await applyPatch({
    cwd: root,
    patch: [
      `[a.test.ts#${testTag}]`,
      "REPLACE MATCH:",
      ' test("case", () => {',
      "   const a = 1;",
      " });",
      '+test("case", () => {',
      "+  const a = 2;",
      "+});",
    ].join("\n"),
  });
  assert.equal(okRes.details.status, "success", okRes.text);
  assert.match(readFileSync(testFile, "utf8"), /const a = 2/);
});

test("3f. Cycle 5 lossless reuse: boundVerifyOutput folds >10 all-green passing test lines while keeping warnings and failures 100% raw", () => {
  const greenLines = [
    ...Array.from({ length: 25 }, (_, i) => `✔ case_${i + 1} passes (${i + 1}ms)`),
    "ℹ tests 25",
    "ℹ pass 25",
    "ℹ fail 0",
  ].join("\n");
  const folded = boundVerifyOutput(greenLines, true);
  assert.match(folded, /20 passing test lines elided/);
  assert.match(folded, /ℹ pass 25/);
  assert.ok(folded.length < greenLines.length * 0.55);

  // Any warning keeps 100% of lines verbatim even when ok === true
  const withWarn = `${greenLines}\nWARNING: deprecated option used`;
  assert.equal(boundVerifyOutput(withWarn, true), withWarn);
  const withCamelWarn = `${greenLines}\n(node:123) DeprecationWarning: old api`;
  assert.equal(boundVerifyOutput(withCamelWarn, true), withCamelWarn);

  // Failures never elide passing lines via all-green folder
  const failedOut = `${greenLines}\n✖ broken_case failed`;
  assert.equal(boundVerifyOutput(failedOut, false).includes("passing test lines elided"), false);
});

test("4a. EXP-019: batch read hot-window dedupe elides unchanged full files within <=48KB conversation distance, re-delivers after >48KB distance or compress, and seeds Turn-0 AGENTS.md by digest", async (t) => {
  const dir = makeTempDir("jeito-exp019-delta-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"exp019"}\n', "utf8");
  writeFileSync(join(dir, "AGENTS.md"), "# Root AGENTS already in Turn-0 project_context\n", "utf8");
  writeFileSync(join(dir, "sub", "AGENTS.md"), "# Subfolder convention v1\nAlways check invariants.\n", "utf8");
  const aLines = Array.from({ length: 30 }, (_, i) => `export const a_${i} = ${i};`).join("\n") + "\n";
  const bLines = Array.from({ length: 28 }, (_, i) => `export const b_${i} = "${i}";`).join("\n") + "\n";
  writeFileSync(join(dir, "sub", "a.ts"), aLines, "utf8");
  writeFileSync(join(dir, "sub", "b.ts"), bLines, "utf8");

  const reg = makeRegistry();
  const callRead = async (args, id = `r-${Date.now()}`) => {
    const out = await reg.get("read").execute(id, args, undefined, undefined, sessionCtx);
    return out.content.map((c) => c.text || "").join("\n");
  };
  const branch = [
    { id: "m1", type: "message", message: { role: "user", content: [{ type: "text", text: "inspect sub/" }] } },
  ];
  const sessionCtx = {
    cwd: dir,
    hasUI: false,
    sessionManager: {
      getSessionId: () => "sess-exp019-1",
      getBranch: () => branch,
    },
  };

  // Turn 1 batch read: delivers full a.ts + sub/AGENTS.md, NEVER root AGENTS.md!
  const r1 = await callRead({ paths: ["sub/a.ts", "sub/b.ts"] }, "c1");
  assert.match(r1, /export const a_0 = 0;/);
  assert.match(r1, /export const b_0 = "0";/);
  assert.match(r1, /Subfolder convention v1/);
  assert.doesNotMatch(r1, /Root AGENTS already in Turn-0/, "root AGENTS.md must not be re-dumped");
  branch.push({ id: "m2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });

  // Turn 2 batch read within <=48KB hot window: elides unchanged a.ts while fresh:true or new edits deliver full bytes!
  writeFileSync(join(dir, "sub", "b.ts"), bLines + "export const b_extra = true;\n", "utf8");
  const r2 = await callRead({ paths: ["sub/a.ts", "sub/b.ts"] }, "c2");
  assert.match(r2, /sub\/a\.ts#[0-9A-F]{8} — unchanged in active context/);
  assert.doesNotMatch(r2, /export const a_15 = 15;/, "unchanged hot batch sibling must elide body");
  assert.match(r2, /export const b_extra = true;/, "modified sibling in same batch must render in full");
  assert.doesNotMatch(r2, /Subfolder convention v1/, "unchanged sub/AGENTS.md shown once");

  // Editing sub/AGENTS.md mid-session changes its digest and immediately re-surfaces it!
  writeFileSync(join(dir, "sub", "AGENTS.md"), "# Subfolder convention v2 UPDATED\n", "utf8");
  const r2b = await callRead({ path: "sub/b.ts:1..5" }, "c2b");
  assert.match(r2b, /Subfolder convention v2 UPDATED/, "edited subfolder AGENTS.md must re-surface");

  // When >48KB of tool/conversation logs scroll by, hot-window dedupe expires automatically so Turn-38 never guesses from cold attention!
  branch.push({ id: "m3", type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "X".repeat(55_000) }] } });
  const r3 = await callRead({ paths: ["sub/a.ts"] }, "c3");
  assert.match(r3, /export const a_15 = 15;/, "past 48KB conversation distance, fresh bytes must be re-delivered");
});
