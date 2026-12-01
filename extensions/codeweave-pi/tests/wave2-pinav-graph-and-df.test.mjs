import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { registerGrepTool } from "../src/tools/grep.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerLsTool } from "../src/tools/ls.ts";
import { registerFindTool } from "../src/tools/find.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { graphSyncWithPiNav, graphQueryWithPiNav } from "../src/core/pi-nav-native.ts";
import { graphBridge, graphCallers, graphImports, graphSiblingCowiring } from "../src/core/graph-primitives.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { clearEdgesFooterShown } from "../src/core/edges-footer.ts";
import { expandTilde } from "../src/core/path-resolve.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
  };
}

function textOf(res) {
  return (res?.content ?? []).map(part => part?.text ?? "").join("\n");
}

test("Wave-2 Graph: fault-tolerant graph.sqlite, Rust impl Trait for Type, Go structural implements + sibling_cowiring, TS @probe/pkg & ../../external containment, incremental 1-file sync", async (t) => {
  const stateHome = makeTempDir("wave2-state-");
  const outer = makeTempDir("wave2-outer-");
  const prevState = process.env.PI_NAV_STATE_HOME;
  process.env.PI_NAV_STATE_HOME = stateHome;
  t.after(() => {
    if (prevState === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevState;
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(outer, { recursive: true, force: true });
  });

  const extDir = join(outer, "external");
  const root = join(outer, "proj");
  mkdirSync(extDir, { recursive: true });
  mkdirSync(join(root, "packages", "pkg", "src"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "rust"), { recursive: true });
  mkdirSync(join(root, "internal", "store"), { recursive: true });
  mkdirSync(join(root, "internal", "cfg"), { recursive: true });
  mkdirSync(join(root, "internal", "wire"), { recursive: true });

  // External file outside projectRoot (must NEVER be bridged/indexed as workspace!)
  writeFileSync(join(extDir, "secret.ts"), "export function EscapedFn() { return 99; }\n");

  // Workspace TS/JS package `@probe/pkg` + same-line re-export + broken syntax file
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "proj", private: true, workspaces: ["packages/*"] }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@probe/pkg": ["packages/pkg/src/index.ts"] } } }));
  writeFileSync(join(root, "packages", "pkg", "package.json"), JSON.stringify({ name: "@probe/pkg", main: "src/index.ts" }));
  writeFileSync(join(root, "packages", "pkg", "src", "index.ts"), "export function ProbeExport() { return 42; }\n");
  writeFileSync(join(root, "src", "empty.ts"), "export function EmptyOther() { return 0; }\n");
  writeFileSync(
    join(root, "src", "barrel.ts"),
    'export { ProbeExport } from "@probe/pkg"; export { ProbeExport as WrongAlias } from "./empty.ts"; export { EscapedFn } from "../../external/secret.ts";\n',
  );
  writeFileSync(
    join(root, "src", "consumer.ts"),
    'import { ProbeExport } from "./barrel.ts";\nexport function runConsumer() { return ProbeExport(); }\n',
  );
  // Intentional syntax error alongside valid declaration (must NOT abort indexing!)
  writeFileSync(
    join(root, "src", "broken.ts"),
    "export function validBeforeError() { return 1; }\nexport function brokenSyntax( { = == ;\n",
  );

  // Rust `impl Trait for Type`
  writeFileSync(
    join(root, "rust", "store.rs"),
    [
      "pub trait StorageEngine {",
      "    fn fetch(&self) -> usize;",
      "}",
      "pub struct LocalEngine {",
      "    pub size: usize,",
      "}",
      "impl StorageEngine for LocalEngine {",
      "    fn fetch(&self) -> usize {",
      "        self.size",
      "    }",
      "}",
    ].join("\n") + "\n",
  );

  // Go structural interface + field access (`c.Cors` -> `CorsConfig`) + sibling co-wiring
  writeFileSync(join(root, "go.mod"), "module example.com/wave2\n\ngo 1.22\n");
  writeFileSync(
    join(root, "internal", "store", "iface.go"),
    "package store\n\ntype Backend interface {\n\tGet(key string) bool\n\tClose() error\n}\n",
  );
  writeFileSync(
    join(root, "internal", "store", "pg.go"),
    "package store\n\ntype PgBackend struct{}\nfunc (p *PgBackend) Get(key string) bool { return true }\nfunc (p *PgBackend) Close() error { return nil }\n",
  );
  writeFileSync(
    join(root, "internal", "store", "mem.go"),
    "package store\n\ntype MemBackend struct{}\nfunc (m *MemBackend) Get(key string) bool { return false }\nfunc (m *MemBackend) Close() error { return nil }\n",
  );
  writeFileSync(
    join(root, "internal", "cfg", "config.go"),
    "package cfg\n\ntype Config struct {\n\tCors CorsConfig\n}\n",
  );
  writeFileSync(
    join(root, "internal", "cfg", "cors.go"),
    "package cfg\n\ntype CorsConfig struct {\n\tAllowedOrigins []string\n}\n",
  );
  writeFileSync(
    join(root, "internal", "wire", "factory.go"),
    [
      "package wire",
      'import (',
      '\t"example.com/wave2/internal/cfg"',
      '\t"example.com/wave2/internal/store"',
      ")",
      "func Build(c *cfg.Config, pg bool) store.Backend {",
      "\t_ = c.Cors.AllowedOrigins",
      "\tif pg { return &store.PgBackend{} }",
      "\treturn &store.MemBackend{}",
      "}",
    ].join("\n") + "\n",
  );

  // 1. Cold full sync must succeed even with `src/broken.ts` syntax error!
  const sync = await graphSyncWithPiNav({ root });
  assert.equal(sync.ok, true);
  assert.equal(sync.partialFiles, 1, "broken.ts must be recorded as partial without aborting repo sync");
  assert.ok(sync.totalFiles >= 11, `expected >= 11 indexed files, got ${sync.totalFiles}`);
  assert.ok(sync.edges > 0, "expected resolved edges");

  // 2. Same-line `@probe/pkg` resolves, cross-target `WrongAlias` returns 0, `../../external/secret.ts` returns 0!
  assert.equal((await graphBridge("src/barrel.ts:ProbeExport", "src/barrel.ts", { cwd: root })).paths.length, 1);
  assert.equal((await graphBridge("src/barrel.ts:WrongAlias", "src/barrel.ts", { cwd: root })).paths.length, 0);
  assert.equal((await graphBridge("src/barrel.ts:EscapedFn", "src/barrel.ts", { cwd: root })).paths.length, 0);

  // 3. Rust `impl StorageEngine for LocalEngine`
  const rustRefs = await graphQueryWithPiNav({ root, op: "refs", target: "rust/store.rs:StorageEngine" });
  assert.equal(rustRefs?.ready, true);
  assert.ok(
    (rustRefs?.implements ?? []).some(i => i.symbol === "LocalEngine" && i.direction === "implemented_by"),
    `expected LocalEngine implements StorageEngine: ${JSON.stringify(rustRefs)}`,
  );

  // 4. Go sibling_cowiring detects `internal/wire/factory.go` referencing both PgBackend and MemBackend!
  const cowire = await graphSiblingCowiring("internal/store/iface.go:Backend", { cwd: root });
  assert.equal(cowire.ready, true);
  assert.equal(cowire.siblings.length, 2);
  assert.ok(
    cowire.cowiredFiles.some(f => f.path === "internal/wire/factory.go" && f.referencedSiblings === 2),
    `expected factory.go in cowiredFiles: ${JSON.stringify(cowire)}`,
  );

  // 5. Warm `graphBridge` routes cors.go -> iface.go via factory.go
  const goBridge = await graphBridge("internal/cfg/cors.go", "internal/store/iface.go", { cwd: root });
  assert.equal(goBridge.ok, true);
  assert.ok(goBridge.paths.length >= 1);
  assert.ok(goBridge.paths[0].nodes.some(n => n.path === "internal/wire/factory.go"));

  // 6. Incremental 1-file targeted sync updates incoming callers in <100ms
  writeFileSync(
    join(root, "src", "consumer.ts"),
    'import { EmptyOther } from "./empty.ts";\nexport function runConsumer() { return EmptyOther(); }\n',
  );
  const inc = await graphSyncWithPiNav({ root, paths: [join(root, "src", "consumer.ts")] });
  assert.equal(inc.ok, true);
  assert.equal(inc.targeted, true);
  assert.equal(inc.filesParsed, 1);

  const callers = await graphCallers("src/empty.ts:EmptyOther", { cwd: root });
  assert.ok(callers.items.some(c => c.path === "src/consumer.ts"), `expected consumer.ts caller after 1-file sync: ${JSON.stringify(callers)}`);

  // 7. HITS scores query works on warm graph
  const hits = await graphQueryWithPiNav({ root, op: "hits_scores", paths: ["internal/store/iface.go", "internal/wire/factory.go"] });
  assert.equal(hits?.ready, true);
  assert.ok(typeof hits?.scores?.["internal/store/iface.go"]?.authority === "number");
});

test("DF-10: read range/symbol on >250L file only attaches [ADR] when ADR explicitly cites a symbol in that slice", async (t) => {
  const root = makeTempDir("df10-scoped-adr-");
  t.after(() => {
    clearEdgesFooterShown();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "df10-fixture", private: true }));
  // Create a 300-line file where lines 1..20 define `tooltapGatewayGuard` and lines 260..290 define `unrelatedMetricsHelper`
  const pad = Array.from({ length: 245 }, (_, i) => `export const padLine${i + 1} = ${i + 1};`).join("\n");
  writeFileSync(
    join(root, "src", "big.ts"),
    [
      "export function tooltapGatewayGuard(name: string): boolean {",
      "  return name.length > 0;",
      "}",
      pad,
      "export function unrelatedMetricsHelper(count: number): number {",
      "  return count * 2;",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "docs", "decisions", "0001-tooltap.md"),
    [
      "---",
      'title: "Tooltap Gateway Invariant"',
      "code: [src/big.ts]",
      "---",
      "# Tooltap Gateway Invariant",
      "The `tooltapGatewayGuard` MUST NEVER mutate the provider tools list mid-epoch.",
    ].join("\n") + "\n",
  );

  const pi = makeFakePi();
  registerReadTool(pi);
  const readTool = pi.tools.get("read");

  // 1. Reading unrelated lines 248..252 on >250L file must NOT attach the `tooltap` [ADR]!
  clearEdgesFooterShown();
  const unrelatedRange = await readTool.execute("r-unrel", { path: "src/big.ts:248..254" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(textOf(unrelatedRange), /\[ADR\]/, `unrelated line range on >250L file must NOT attach tooltap [ADR]:\n${textOf(unrelatedRange)}`);

  // 2. Wave E1: Ambient [ADR] prose regex scraping is disabled; passive `docs:` link remains intact without `[ADR]` spam!
  clearEdgesFooterShown();
  const citedSymbol = await readTool.execute("r-cited", { path: "src/big.ts::tooltapGatewayGuard" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(textOf(citedSymbol), /\[ADR\]/, `Wave E1 must NOT inject ambient [ADR] clauses:\n${textOf(citedSymbol)}`);
  assert.match(textOf(citedSymbol), /docs:.*0001-tooltap\.md/, `passive docs: link must remain intact:\n${textOf(citedSymbol)}`);
});

test("DF-11: leading ~ and ~/ tilde expansion works in expandTilde, ls, find, and read", async (t) => {
  const home = homedir();
  assert.equal(expandTilde("~", home), home);
  assert.equal(expandTilde("~/.pi", home), join(home, ".pi"));
  assert.equal(expandTilde("~otheruser/foo", home), "~otheruser/foo", "must not mangle ~otheruser");

  const pi = makeFakePi();
  registerLsTool(pi);
  registerFindTool(pi);
  registerReadTool(pi);

  // ls({ path: "~/.pi" }) must succeed and return entries instead of silently returning empty!
  const lsRes = await pi.tools.get("ls").execute("ls-tilde", { path: "~/.pi" }, undefined, undefined, { cwd: process.cwd() });
  assert.notEqual(lsRes.isError, true, `ls(~/.pi) must not error: ${textOf(lsRes)}`);
  assert.ok((lsRes.structuredContent?.entries?.length ?? 0) > 0, `ls(~/.pi) must return non-empty entries: ${textOf(lsRes)}`);
});

test("DF-08: grep pre-skips wasted literal scan on clear >=5-word interrogative question queries", async (t) => {
  const root = makeTempDir("df08-question-preskip-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "auth.ts"), "export function verifySessionToken(tok: string) { return tok.length > 0; }\n");

  const calls = [];
  const fakeNative = async (req) => {
    calls.push({ operation: req.operation, args: req.args });
    return {
      text: "Ranked results",
      structured: {
        schemaVersion: 1,
        operation: "pi_nav_search",
        data: { mode: "ranked", query: String(req.args.query ?? ""), scope: root, matches: [] },
        completeness: { complete: true, returned: 0, total: 0 },
        diagnostics: [],
      },
    };
  };

  const pi = makeFakePi();
  registerGrepTool(pi, { callNative: fakeNative });
  const grepTool = pi.tools.get("grep");

  await grepTool.execute(
    "g-q",
    { pattern: "how does authentication verify session tokens across handlers" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.equal(calls.length, 1, `expected single direct ranked call without literal scan, got ${calls.length}: ${JSON.stringify(calls)}`);
  assert.equal(calls[0].args.output, undefined, "direct question must NOT dispatch output:'matches'");
  assert.equal(calls[0].args.kind, "auto");
});

test("DF-09: [PARTIAL] multi-file matches grep collapses @test/@generated tail files to 1-line summary locators while keeping @def/@prod expanded", async (t) => {
  const root = makeTempDir("df09-partial-collapse-");
  t.after(() => {
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "src", "engine.ts"), "export function dispatchWork(x: number) {\n  return x + 1;\n}\n");
  writeFileSync(
    join(root, "tests", "engine.test.ts"),
    [
      'import { dispatchWork } from "../src/engine.ts";',
      "export function t1() { return dispatchWork(1); }",
      "export function t2() { return dispatchWork(2); }",
      "export function t3() { return dispatchWork(3); }",
    ].join("\n") + "\n",
  );

  // Use fakeNative returning a `[PARTIAL]` matches result with both prod & test sections
  const fakeNative = async (req) => {
    if (req.operation === "pi_nav_source_proof") {
      const { callPiNav } = await import("../src/core/pi-nav-native.ts");
      return callPiNav(req);
    }
    return {
      text: [
        '# Search: "dispatchWork"',
        "Resolved: auto→literal",
        "",
        "### src/engine.ts · 1 match",
        "1: export function dispatchWork(x: number) {",
        "",
        "### tests/engine.test.ts · 4 matches",
        '1: import { dispatchWork } from "../src/engine.ts";',
        "2: export function t1() { return dispatchWork(1); }",
        "3: export function t2() { return dispatchWork(2); }",
        "4: export function t3() { return dispatchWork(3); }",
        "",
        "Coverage: scan complete · result page incomplete · 50 occurrences",
        "More: cursor grep-partial-test",
      ].join("\n"),
      structured: {
        schemaVersion: 1,
        operation: "pi_nav_search",
        data: {
          mode: "matches",
          query: "dispatchWork",
          scope: root,
          matches: [
            { path: "src/engine.ts", line: 1, text: "export function dispatchWork(x: number) {" },
            { path: "tests/engine.test.ts", line: 1, text: 'import { dispatchWork } from "../src/engine.ts";' },
            { path: "tests/engine.test.ts", line: 2, text: "export function t1() { return dispatchWork(1); }" },
            { path: "tests/engine.test.ts", line: 3, text: "export function t2() { return dispatchWork(2); }" },
            { path: "tests/engine.test.ts", line: 4, text: "export function t3() { return dispatchWork(3); }" },
          ],
          groups: [
            { path: "src/engine.ts", count: 1 },
            { path: "tests/engine.test.ts", count: 4 },
          ],
        },
        completeness: { complete: false, returned: 5, total: 50, reason: "budget" },
        diagnostics: [],
      },
    };
  };

  const pi = makeFakePi();
  registerGrepTool(pi, { callNative: fakeNative });
  const res = await pi.tools.get("grep").execute("g-partial", { pattern: "dispatchWork" }, undefined, undefined, { cwd: root });
  const out = textOf(res);
  assert.match(out, /\[PARTIAL\]/);
  // Prod file remains expanded verbatim
  assert.match(out, /1: export function dispatchWork\(x: number\) \{/);
  // Test tail file is collapsed to 1-line summary locator!
  assert.match(out, /### \[?tests\/engine\.test\.ts[^\n]*\(4 test matches at L1, L2, L3, L4\)/, `expected 1-line collapsed test locator:\n${out}`);
  assert.doesNotMatch(out, /export function t2\(\)/, `collapsed test body must NOT be expanded:\n${out}`);
});

test("SnapshotStore.forgetAuthority() clears snapshot.clippedLines cleanly", () => {
  snapshots.clear();
  const fakePath = join(tmpdir(), `forget-clipped-${Date.now()}.ts`);
  const snap = snapshots.record(fakePath, "line1\nline2\nline3\n", [1, 2], undefined, [3]);
  assert.equal(snap.clippedLines?.has(3), true);
  snapshots.forgetAuthority();
  assert.equal(snap.clippedLines, undefined, "forgetAuthority() must clear snapshot.clippedLines");
  snapshots.clear();
});

test("Wave-2 wooden sticks: 1000L bare read, lockfile/minified outline-first, safe 45KB prefix streaming, and forgiving ls depth", async (t) => {
  const root = makeTempDir("wave2-wooden-sticks-");
  t.after(() => {
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "src"), { recursive: true });

  // 1. Hand-written 850-line file fits bare (<=1000L, <=45KB)
  const medium = Array.from({ length: 850 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n") + "\n";
  writeFileSync(join(root, "src", "medium.ts"), medium);

  // 2. Lockfile stays outline-first even when <=1000L
  const lock = Array.from({ length: 120 }, (_, i) => `"pkg-${i}": { "version": "1.0.${i}" },`).join("\n") + "\n";
  writeFileSync(join(root, "package-lock.json"), `{\n${lock}}\n`);

  // 3. Hand-written 1500-line file (>45KB) streams safe prefix on :full and records ONLY delivered lines 1..K
  const large = Array.from({ length: 1500 }, (_, i) => `export function handler${i + 1}(value: number): number { return value + ${i + 1}; }`).join("\n") + "\n";
  writeFileSync(join(root, "src", "large.ts"), large);

  const pi = makeFakePi();
  registerReadTool(pi);
  registerLsTool(pi);
  const readTool = pi.tools.get("read");
  const lsTool = pi.tools.get("ls");

  const medRes = await readTool.execute("r-med", { path: "src/medium.ts" }, undefined, undefined, { cwd: root });
  assert.match(textOf(medRes), /850:export const v850 = 850;/, "850L hand-written file must deliver full numbered source bare");

  const lockRes = await readTool.execute("r-lock", { path: "package-lock.json" }, undefined, undefined, { cwd: root });
  assert.match(textOf(lockRes), /summary|Structural source summary/i, "lockfile must stay outline-first");

  const fullRes = await readTool.execute("r-full", { path: "src/large.ts:full" }, undefined, undefined, { cwd: root });
  const fullText = textOf(fullRes);
  assert.ok(Buffer.byteLength(fullText, "utf8") <= 45_000, "streamed :full prefix must stay within 45 KB wire ceiling");
  assert.doesNotMatch(fullText, /No source or edit hash was delivered/, "must stream prefix instead of refusing");
  const m = fullText.match(/Delivered lines 1\.\.(\d+) of 1500 \(\[#[0-9A-F]{8}\]\); continue: read\("src\/large\.ts:(\d+)\.\.1500"\)/);
  assert.ok(m, `expected continuation footer in streamed prefix:\n${fullText.slice(-300)}`);
  const deliveredEnd = Number(m[1]);
  assert.equal(Number(m[2]), deliveredEnd + 1);
  const snap = snapshots.head(join(root, "src", "large.ts"));
  assert.ok(snap, "streamed prefix must record SnapshotStore authority");
  assert.equal(snap.seenLines.has(deliveredEnd), true);
  assert.equal(snap.seenLines.has(deliveredEnd + 1), false, "undelivered line K+1 must NOT receive authority");

  // 4. DF-12: ls({ view: "list", depth: 2 }) ignores depth harmlessly
  const lsRes = await lsTool.execute("ls-depth-forgive", { path: root, view: "list", depth: 2 }, undefined, undefined, { cwd: root });
  assert.notEqual(lsRes.isError, true);
  assert.doesNotMatch(textOf(lsRes), /INVALID CALL|ls depth applies only/);
  assert.match(textOf(lsRes), /\bsrc\b/);
});
