import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  callAnalysisNavigation,
  callPiNav,
  graphQueryWithPiNav,
  graphSyncWithPiNav,
  validateRankedCorpus,
} from "../src/core/pi-nav-native.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerFindTool } from "../src/tools/find.ts";
import { registerLsTool } from "../src/tools/ls.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { computeSeamDigest } from "../src/core/seam-digest.ts";
function createPiHarness() {
  const tools = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
  return {
    pi,
    tool(name) {
      const def = tools.get(name);
      assert.ok(def, `tool ${name} not registered`);
      return def;
    },
  };
}

function initGitRepo(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function commitAll(dir, message = "init") {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

test("Wave A3.1: non-cursor matches grep does 0 second pi_nav_files walks and preserves policy/symlink safety", async (t) => {
  const root = initGitRepo("wave-a3-single-walk-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "alpha.ts"), "export const WAVE_A3_NEEDLE = 42;\n");
  writeFileSync(join(root, "src", "beta.ts"), "export const OTHER = 7;\n");
  commitAll(root);

  const ops = [];
  const spyCaller = async (request) => {
    ops.push(request.operation);
    return callPiNav(request);
  };

  const out = await callAnalysisNavigation({
    root,
    operation: "pi_nav_search",
    args: { output: "matches", pattern: "WAVE_A3_NEEDLE", paths: [root], contextLines: 0 },
  }, undefined, spyCaller);

  assert.equal(ops.filter(op => op === "pi_nav_search").length, 1, "expected 1 native pi_nav_search");
  assert.equal(ops.filter(op => op === "pi_nav_files").length, 0, `expected 0 post-search pi_nav_files walks, got ops=${JSON.stringify(ops)}`);
  assert.ok(out.text.includes("WAVE_A3_NEEDLE"), "search must return match");

  // Re-validating the sealed output also performs 0 pi_nav_files walks
  await validateRankedCorpus(out, spyCaller);
  assert.equal(ops.filter(op => op === "pi_nav_files").length, 0);

  // Mutating .gitignore invalidates the policy digest and refuses re-validation
  writeFileSync(join(root, ".gitignore"), "src/alpha.ts\n");
  await assert.rejects(
    validateRankedCorpus(out, spyCaller),
    /Matches policy changed/,
    "policy digest drift must still be rejected",
  );
  rmSync(join(root, ".gitignore"));

  // Replacing the matched file with an escaping symlink must be rejected by direct realpath/lstat check
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "wave-a3-outside-")));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const outsideFile = join(outside, "secret.ts");
  writeFileSync(outsideFile, "export const WAVE_A3_NEEDLE = 99;\n");
  rmSync(join(root, "src", "alpha.ts"));
  symlinkSync(outsideFile, join(root, "src", "alpha.ts"));
  await assert.rejects(
    validateRankedCorpus(out, spyCaller),
    /Matches source admission was revoked/,
    "symlink swap must be rejected by direct O(matched-files) check",
  );
});

test("Wave A3.1b: stateless read-only native ops do not stall behind rootState.tail", async (t) => {
  const root = initGitRepo("wave-a3-no-tail-stall-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "hello.ts"), "export const hi = 1;\n");
  commitAll(root);

  // Warm the root session entry
  await callPiNav({ root, operation: "pi_nav_read", args: { path: join(root, "hello.ts") } });

  const extRoot = realpathSync(resolve(fileURLToPath(new URL("..", import.meta.url))));
  const stateSymbol = Symbol.for(`jeito-codeweave-pi.pi-nav-native.v1:${extRoot}`);
  const state = globalThis[stateSymbol];
  const rootState = state.roots.get(root);
  assert.ok(rootState, "expected rootState entry for canonical root");
  let releaseTail;
  const originalTail = rootState.tail;
  rootState.tail = new Promise(resolve => { releaseTail = resolve; });
  try {
    // A stateless read and non-cursor search must complete immediately while tail is blocked!
    const [readRes, searchRes] = await Promise.all([
      callPiNav({ root, operation: "pi_nav_read", args: { path: join(root, "hello.ts") }, timeoutMs: 3_000 }),
      callPiNav({ root, operation: "pi_nav_search", args: { output: "matches", pattern: "hi", paths: [root] }, timeoutMs: 3_000 }),
    ]);
    assert.ok(readRes.text.includes("export const hi = 1;"));
    assert.ok(searchRes.text.includes("hi"));
  } finally {
    releaseTail();
    rootState.tail = originalTail;
  }
});

test("Wave A3.2: 300KB single-line minified JS renders multiple ±120B match windows + admits explicit dist/ and .cache/web paths", async (t) => {
  const root = initGitRepo("wave-a3-minified-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(join(root, ".gitignore"), "dist/\n.cache/\n");
  mkdirSync(join(root, "frontend", "dist", "assets"), { recursive: true });
  mkdirSync(join(root, ".cache", "web"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "export const normal = true;\n");

  // Build a ~300 KB single-line minified JS bundle containing 26 well-spaced `\bTe\b` hits
  const chunks = [];
  for (let i = 0; i < 26; i++) {
    const pad = `var p${i}="${"a".repeat(11_400)}";`;
    chunks.push(`${pad}function f${i}(x){return Te(x,${i});}`);
  }
  const bundle = chunks.join("");
  assert.ok(bundle.length > 290_000, `expected ~300KB bundle, got ${bundle.length}`);
  const bundlePath = join(root, "frontend", "dist", "assets", "shared-saved.js");
  writeFileSync(bundlePath, bundle);
  writeFileSync(join(root, ".cache", "web", "page.html"), "<html><body>CACHED_WEB_SENTINEL</body></html>\n");
  commitAll(root);

  const harness = createPiHarness();
  registerGrepTool(harness.pi);
  const grepTool = harness.tool("grep");

  // 1. Explicit paths targeting gitignored + builtin-ignored `frontend/dist/assets`
  const distRes = await grepTool.execute(
    "tc-minified",
    { pattern: "\\bTe\\b", syntax: "regex", paths: "frontend/dist/assets" },
    undefined,
    undefined,
    { cwd: root },
  );
  const distText = distRes.content[0].text;
  assert.ok(distText.includes("shared-saved.js"), `expected shared-saved.js to be admitted: ${distText}`);
  const windowTags = distText.match(/@\[col \d+\]:/g) ?? [];
  assert.ok(windowTags.length >= 5, `expected multiple ±120B span windows (@[col C]:), got ${windowTags.length}: ${distText.slice(0, 600)}`);
  // The per-line rendered span-window cap is 32 (raised from 10): all 26 hits on this
  // single minified line must now render, with no "(+N more matches on this line)".
  assert.equal(windowTags.length, 26, `expected all 26 span windows under the 32-window cap: ${distText.slice(-400)}`);
  assert.doesNotMatch(distText, /more matches on this line/, `26 hits ≤ 32-window cap must not be elided: ${distText.slice(-300)}`);
  // Ensure SnapshotStore never grants whole-line edit authority on clipped Line 1
  const snapped = snapshots.byTag(bundlePath, computeTag(bundle));
  assert.equal(snapped?.seenLines?.has(1) ?? false, false, "clipped minified Line 1 must NOT receive whole-line edit authority");
  // 2. Explicit paths targeting gitignored `.cache/web`
  const cacheRes = await grepTool.execute(
    "tc-cache",
    { pattern: "CACHED_WEB_SENTINEL", paths: ".cache/web" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.ok(cacheRes.content[0].text.includes("CACHED_WEB_SENTINEL"), `expected .cache/web explicit path admission: ${cacheRes.content[0].text}`);

  // 3. Whole-repo scan without explicit paths must STILL ignore `.cache/` and `dist/`
  const wholeRes = await grepTool.execute(
    "tc-whole",
    { pattern: "CACHED_WEB_SENTINEL" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.doesNotMatch(wholeRes.content[0].text, /page\.html/, "whole-repo scan must keep ignoring .cache/web");
});

test("Wave A3.4: TypeScript import type excluded under runtimeOnly:true + Tarjan SCC chunk cycles + barrel cut-points + ambient [Graph] footer", async (t) => {
  const root = initGitRepo("wave-a3-reach-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "src", "domains", "type-only-client"), { recursive: true });
  mkdirSync(join(root, "src", "domains", "saved"), { recursive: true });
  mkdirSync(join(root, "src", "domains", "map-experience"), { recursive: true });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "reach-test", type: "module" }));
  writeFileSync(
    join(root, "src", "domains", "map-experience", "state.ts"),
    [
      "export interface MapState { zoom: number; }",
      "export function openMap(zoom: number): MapState { return { zoom }; }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "domains", "type-only-client", "consumer.ts"),
    [
      "import type { MapState } from \"../map-experience/state.ts\";",
      "export function formatZoom(s: MapState): string { return String(s.zoom); }",
      "",
    ].join("\n"),
  );
  // Barrel creating a runtime chunk cycle: saved/save.ts -> domains/index.ts -> map-experience/open.ts -> domains/index.ts -> saved/save.ts
  writeFileSync(
    join(root, "src", "domains", "index.ts"),
    [
      "export { saveItem } from \"./saved/save.ts\";",
      "export { openOnMap } from \"./map-experience/open.ts\";",
      "export type { MapState } from \"./map-experience/state.ts\";",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "domains", "saved", "save.ts"),
    [
      "import { type MapState, openOnMap } from \"../index.ts\";",
      "export function saveItem(id: string): MapState { return openOnMap(id); }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "domains", "map-experience", "open.ts"),
    [
      "import { saveItem } from \"../index.ts\";",
      "import type { MapState } from \"./state.ts\";",
      "export function openOnMap(id: string): MapState { if (!id) saveItem(\"fallback\"); return { zoom: 12 }; }",
      "",
    ].join("\n"),
  );
  // Alias caller through barrel so literal grep("saveItem") misses `caller_alias.ts`!
  writeFileSync(
    join(root, "src", "domains", "saved", "barrel_alias.ts"),
    "export { saveItem as persistSavedPlace } from \"./save.ts\";\n",
  );
  writeFileSync(
    join(root, "src", "domains", "saved", "caller_alias.ts"),
    [
      "import { persistSavedPlace } from \"./barrel_alias.ts\";",
      "export function runAlias() { return persistSavedPlace(\"abc\"); }",
      "",
    ].join("\n"),
  );
  // Test file that should be excluded when runtimeOnly: true
  writeFileSync(
    join(root, "src", "domains", "type-only-client", "consumer.test.ts"),
    [
      "import { openMap } from \"../map-experience/state.ts\";",
      "export const t = openMap(1);",
      "",
    ].join("\n"),
  );
  commitAll(root);

  const synced = await graphSyncWithPiNav({ root, force: true });
  assert.ok(synced && "ok" in synced && synced.ok, `graph sync failed: ${JSON.stringify(synced)}`);

  const harness = createPiHarness();
  registerRefsTool(harness.pi);
  registerGrepTool(harness.pi);
  const refsTool = harness.tool("refs");
  const grepTool = harness.tool("grep");

  // 1. `import type` is included when runtimeOnly: false, EXCLUDED when runtimeOnly: true (along with test files!)
  const allEdgesRes = await refsTool.execute(
    "tc-reach-all",
    { target: "src/domains/type-only-client", to: "src/domains/map-experience", runtimeOnly: false },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.equal(allEdgesRes.structuredContent.reach.reachable, true, "all-edges reach must see import type");

  const runtimeRes = await refsTool.execute(
    "tc-reach-rt",
    { target: "src/domains/type-only-client", to: "src/domains/map-experience", runtimeOnly: true },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.equal(
    runtimeRes.structuredContent.reach.reachable,
    false,
    `runtimeOnly:true must exclude import type and test files: ${JSON.stringify(runtimeRes.structuredContent.reach)}`,
  );

  // 2. Runtime value imports + Tarjan SCC chunk cycle across directories pinpointing barrel `src/domains/index.ts`
  const cycleRes = await refsTool.execute(
    "tc-reach-cycles",
    { target: "src/domains/saved", to: "src/domains/map-experience", runtimeOnly: true, cycles: true },
    undefined,
    undefined,
    { cwd: root },
  );
  const reach = cycleRes.structuredContent.reach;
  assert.equal(reach.reachable, true, "runtime value import path saved -> map-experience must be reachable");
  assert.ok(reach.cycles.length >= 1, `expected Tarjan SCC cycle: ${JSON.stringify(reach)}`);
  const scc = reach.cycles[0];
  assert.equal(scc.spansFromTo, true, "SCC must span saved and map-experience");
  assert.ok(scc.files.includes("src/domains/index.ts"), `SCC must include barrel index.ts: ${JSON.stringify(scc.files)}`);
  assert.equal(scc.cutPoints[0].path, "src/domains/index.ts", `top cut-point should be barrel index.ts: ${JSON.stringify(scc.cutPoints)}`);
  assert.equal(scc.cutPoints[0].reason, "barrel_reexport");
  assert.ok(cycleRes.content[0].text.includes("cut-points: src/domains/index.ts [barrel_reexport"));

  // 3. Ambient <=2-line `[Graph]` footer on single-identifier `grep("saveItem")`
  const grepRes = await grepTool.execute(
    "tc-grep-graph-footer",
    { pattern: "saveItem" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.ok(
    grepRes.content[0].text.includes("[Graph] saveItem prod callers"),
    `expected ambient [Graph] footer on single-identifier grep: ${grepRes.content[0].text}`,
  );
});

test("Wave A3.5: refs(view: 'compare') aggregates Go constructor callers (NewProdStore vs NewFakeStore)", async (t) => {
  const root = initGitRepo("wave-a3-compare-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "store"), { recursive: true });
  mkdirSync(join(root, "cmd"), { recursive: true });
  writeFileSync(join(root, "go.mod"), "module example.com/wavea3\n\ngo 1.22\n");
  writeFileSync(
    join(root, "store", "store.go"),
    [
      "package store",
      "",
      "type Store interface {",
      "\tGet(id string) string",
      "\tPut(id string, val string) error",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "store", "prod_store.go"),
    [
      "package store",
      "",
      "type ProdStore struct{ dsn string }",
      "",
      "func NewProdStore(dsn string) *ProdStore { return &ProdStore{dsn: dsn} }",
      "func (p *ProdStore) Get(id string) string { return id }",
      "func (p *ProdStore) Put(id string, val string) error { return nil }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "store", "fake_store.go"),
    [
      "package store",
      "",
      "type FakeStore struct{}",
      "",
      "func NewFakeStore() *FakeStore { return &FakeStore{} }",
      "func (f *FakeStore) Get(id string) string { return id }",
      "func (f *FakeStore) Put(id string, val string) error { return nil }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "cmd", "main.go"),
    [
      "package main",
      "",
      "import \"example.com/wavea3/store\"",
      "",
      "func main() {",
      "\ts := store.NewProdStore(\"postgres://local\")",
      "\t_ = s.Get(\"k\")",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "store", "store_test.go"),
    [
      "package store",
      "",
      "import \"testing\"",
      "",
      "func TestFake(t *testing.T) {",
      "\tf := NewFakeStore()",
      "\t_ = f.Get(\"k\")",
      "}",
      "",
    ].join("\n"),
  );
  commitAll(root);

  const synced = await graphSyncWithPiNav({ root, force: true });
  assert.ok(synced && "ok" in synced && synced.ok);

  const harness = createPiHarness();
  registerRefsTool(harness.pi);
  const refsTool = harness.tool("refs");

  const cmp = await refsTool.execute(
    "tc-compare",
    { target: "store/store.go:Store", view: "compare" },
    undefined,
    undefined,
    { cwd: root },
  );
  const siblings = cmp.structuredContent.comparison?.siblings ?? [];
  const prod = siblings.find(s => s.symbol === "ProdStore");
  const fake = siblings.find(s => s.symbol === "FakeStore");
  assert.ok(prod, `expected ProdStore sibling: ${JSON.stringify(siblings)}`);
  assert.ok(fake, `expected FakeStore sibling: ${JSON.stringify(siblings)}`);
  assert.ok(prod.prodCallers >= 1, `ProdStore must report >=1 prod caller via NewProdStore(), got ${JSON.stringify(prod)}`);
  assert.equal(fake.prodCallers, 0, `FakeStore must have 0 prod callers: ${JSON.stringify(fake)}`);
  assert.ok(fake.testCallers >= 1, `FakeStore must report >=1 test caller via NewFakeStore(), got ${JSON.stringify(fake)}`);
  assert.ok(
    fake.outliers.some(o => o.includes("test-only")),
    `FakeStore should be flagged as test-only outlier: ${JSON.stringify(fake)}`,
  );
});

test("Wave A3.3: cross-worktree cwd + read subproject auto-resolve & sibling-worktree recovery", async (t) => {
  const mainWt = initGitRepo("wave-a3-wt-main-");
  const siblingParent = realpathSync(mkdtempSync(join(tmpdir(), "wave-a3-wt-sib-")));
  const siblingWt = join(siblingParent, "feature-branch");
  t.after(() => {
    try { execFileSync("git", ["worktree", "remove", "--force", siblingWt], { cwd: mainWt }); } catch {}
    rmSync(mainWt, { recursive: true, force: true });
    rmSync(siblingParent, { recursive: true, force: true });
  });

  mkdirSync(join(mainWt, "frontend", "src", "saved"), { recursive: true });
  writeFileSync(join(mainWt, "frontend", "src", "saved", "view.ts"), "export const SAVED_VIEW = 'main';\n");
  commitAll(mainWt, "base");

  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/other", siblingWt], { cwd: mainWt });
  const canonSiblingWt = realpathSync(siblingWt);
  mkdirSync(join(canonSiblingWt, "frontend", "src", "branch-only"), { recursive: true });
  writeFileSync(
    join(canonSiblingWt, "frontend", "src", "branch-only", "feature.ts"),
    "export const BRANCH_ONLY_SECRET = 'from-sibling';\n",
  );

  const harness = createPiHarness();
  registerReadTool(harness.pi);
  registerGrepTool(harness.pi);
  registerFindTool(harness.pi);
  registerLsTool(harness.pi);
  const readTool = harness.tool("read");
  const grepTool = harness.tool("grep");
  const findTool = harness.tool("find");
  const lsTool = harness.tool("ls");

  // 1. Subproject auto-resolution within SAME worktree (`src/saved/view.ts` -> `frontend/src/saved/view.ts`)
  const subRes = await readTool.execute("tc-sub", { path: "src/saved/view.ts" }, undefined, undefined, { cwd: mainWt });
  assert.equal(subRes.isError, undefined, `subproject auto-resolve should succeed: ${subRes.content[0].text}`);
  assert.ok(subRes.content[0].text.startsWith("[FUZZY-RESOLVED: frontend/src/saved/view.ts]"), subRes.content[0].text);
  assert.ok(subRes.content[0].text.includes("SAVED_VIEW"));

  // 2. Sibling worktree recovery (NEVER silently read the wrong branch's bytes!)
  const sibRefusal = await readTool.execute("tc-sib-refuse", { path: "src/branch-only/feature.ts" }, undefined, undefined, { cwd: mainWt });
  assert.equal(sibRefusal.isError, true, "must not silently read another worktree's file as local");
  assert.doesNotMatch(sibRefusal.content[0].text, /BRANCH_ONLY_SECRET/, "must never leak sibling branch file contents on missing local read");
  assert.match(sibRefusal.content[0].text, /Not in current worktree; exists at .+\/frontend\/src\/branch-only\/feature\.ts/);
  assert.match(sibRefusal.content[0].text, /Pass cwd:/);

  // 3. Explicit `cwd` across read / grep / find / ls targeting sibling worktree
  const readWithCwd = await readTool.execute(
    "tc-read-cwd",
    { path: "frontend/src/branch-only/feature.ts", cwd: canonSiblingWt },
    undefined,
    undefined,
    { cwd: mainWt },
  );
  assert.equal(readWithCwd.isError, undefined, readWithCwd.content[0].text);
  assert.ok(readWithCwd.content[0].text.includes("BRANCH_ONLY_SECRET"));

  const grepWithCwd = await grepTool.execute(
    "tc-grep-cwd",
    { pattern: "BRANCH_ONLY_SECRET", cwd: canonSiblingWt },
    undefined,
    undefined,
    { cwd: mainWt },
  );
  assert.ok(grepWithCwd.content[0].text.includes("BRANCH_ONLY_SECRET"));

  const findWithCwd = await findTool.execute(
    "tc-find-cwd",
    { pattern: "feature.ts", cwd: canonSiblingWt },
    undefined,
    undefined,
    { cwd: mainWt },
  );
  assert.ok(findWithCwd.content[0].text.includes("feature.ts"));

  const lsWithCwd = await lsTool.execute(
    "tc-ls-cwd",
    { path: "frontend/src/branch-only", cwd: canonSiblingWt },
    undefined,
    undefined,
    { cwd: mainWt },
  );
  assert.ok(lsWithCwd.content[0].text.includes("feature.ts"));
});

test("Wave A3.5b: natural-language ranked grep blends relevance-gated QMD ADR sections without noise", async (t) => {
  const root = initGitRepo("wave-a3-qmd-ranked-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "src", "billing"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });
  mkdirSync(join(root, "docs", "notes"), { recursive: true });

  writeFileSync(
    join(root, "src", "billing", "retry.ts"),
    [
      "export interface BillingRetryPolicy { maxAttempts: number; baseDelayMs: number; }",
      "export function executeBillingRetryWithIdempotencyKey(key: string, policy: BillingRetryPolicy): number {",
      "  let delay = policy.baseDelayMs;",
      "  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {",
      "    if (key.startsWith(\"idem_\")) return attempt;",
      "    delay *= 2;",
      "  }",
      "  return delay;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "docs", "decisions", "adr-007-billing-retry-idempotency.md"),
    [
      "---",
      "title: \"ADR 007: Billing Retry Idempotency and Backoff\"",
      "status: active",
      "---",
      "",
      "# Billing Retry Idempotency and Exponential Backoff",
      "",
      "Every billing retry MUST pass a deterministic idempotency key (`idem_*`) and use exponential backoff so duplicate invoices are never charged twice.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "docs", "notes", "coffee.md"),
    "# Espresso Recipe\n\nGrind 18 grams of dark roast beans and pull for 28 seconds.\n",
  );
  commitAll(root);

  const harness = createPiHarness();
  registerGrepTool(harness.pi);
  const grepTool = harness.tool("grep");

  const rankedRes = await grepTool.execute(
    "tc-qmd-nl",
    { pattern: "how does billing retry idempotency exponential backoff work", output: "ranked" },
    undefined,
    undefined,
    { cwd: root },
  );
  const text = rankedRes.content[0].text;
  assert.ok(text.includes("executeBillingRetryWithIdempotencyKey"), `expected ranked code card: ${text}`);
  assert.ok(
    text.includes("adr-007-billing-retry-idempotency.md"),
    `expected QMD ADR section blended into natural-language ranked grep: ${text}`,
  );
  assert.doesNotMatch(text, /coffee\.md|Espresso Recipe/, "unrelated low-similarity doc must not be forced in");

  // Matches mode must remain untouched by QMD doc blending
  const matchesRes = await grepTool.execute(
    "tc-qmd-matches",
    { pattern: "executeBillingRetryWithIdempotencyKey", output: "matches" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.doesNotMatch(matchesRes.content[0].text, /Docs \/ ADRs \(QMD/, "matches mode must never blend QMD docs");
});

test("Wave A3.5c: seam-digest passes live working-tree overrides into seam_audit when graph is stale", async (t) => {
  const root = initGitRepo("wave-a3-seam-overrides-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "service.ts"), "export function existingApi() { return 1; }\n");
  commitAll(root, "initial");

  // Warm graph.sqlite at initial commit
  const synced = await graphSyncWithPiNav({ root, force: true });
  assert.ok(synced && "ok" in synced && synced.ok);

  // Add a brand-new uncommitted export on disk without updating graph.sqlite
  writeFileSync(
    join(root, "src", "service.ts"),
    "export function existingApi() { return 1; }\nexport function brandNewUnwiredExport() { return 2; }\n",
  );

  // Query `op: "seam_audit"` directly with `overrides` (without `allowedFiles`), verifying live working-tree text is analyzed
  const audit = await graphQueryWithPiNav({
    root,
    op: "seam_audit",
    changedFiles: [{ path: "src/service.ts", status: "M", ranges: [[2, 2]] }],
    overrides: {
      "src/service.ts": "export function existingApi() { return 1; }\nexport function brandNewUnwiredExport() { return 2; }\n",
    },
    maxDeclsPerFile: 48,
  });
  assert.equal(audit?.ready, true);
  assert.ok(
    audit.exportedSurface.some(e => e.symbol === "brandNewUnwiredExport"),
    `expected seam_audit overrides to detect uncommitted export: ${JSON.stringify(audit.exportedSurface)}`,
  );

  // Also verify end-to-end `computeSeamDigest` catches the uncommitted export cleanly
  const digest = await computeSeamDigest({ root, source: "uncommitted" });
  assert.ok(
    digest.seams.exportedSurface.some(e => e.symbol === "brandNewUnwiredExport"),
    `expected computeSeamDigest to detect uncommitted export: ${JSON.stringify(digest.seams.exportedSurface)}`,
  );
});
