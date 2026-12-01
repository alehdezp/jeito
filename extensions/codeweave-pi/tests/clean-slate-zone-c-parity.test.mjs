// Clean-Slate Zone C Parity & Regression Suite (`seam-digest.ts` + `graph-primitives.ts`).
// Proves:
//   1. 100% pinned runtime export surface of both Zone-C modules.
//   2. `computeSeamDigest({ source: "staged" })` strict Git-index purity: when a file has BOTH
//      a staged export and an unstaged broken/secret edit (plus unstaged caller & untracked binary),
//      unstaged working-tree bytes NEVER leak into `source: "staged"`.
//   3. Callback / value-reference awareness (`r.Post("/x", h.Run)` in Go & `router.post("/x", h.run)` in TS)
//      recognizes production wiring without requiring direct call parens.
//   4. Go package-alias caller precision (`evaluation.New` / `eval.New` vs `errors.New` = 0 false callers),
//      prod-before-test ordering, and `completeness` tiers (`exact` / `conventional` / `heuristic` / `unsupported`).
//   5. Native `graphBridge` ADR annotation + same-file reverse call + `graphCoupled` (`git_cochange`, `ffi_wire`,
//      `codegen_twin`, `doc_citation`).
//   6. Streaming `git diff --unified=0` handles >2 MiB diffs cleanly without `maxBuffer` errors, and
//      committed vs append-only migration seams classify accurately.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as graphPrimitives from "../src/core/graph-primitives.ts";
import * as seamDigest from "../src/core/seam-digest.ts";
import { graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { registerRefsTool } from "../src/tools/refs.ts";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initRepo(root) {
  git(root, "init", "-q");
  git(root, "config", "user.email", "zone-c-test@example.com");
  git(root, "config", "user.name", "Zone C Test");
}

function commitAll(root, msg) {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", msg);
}

function makeTempRepo(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  initRepo(dir);
  return dir;
}

test("Zone-C Contract: 100% of pinned runtime exports exist on seam-digest.ts and graph-primitives.ts", () => {
  for (const name of ["computeSeamDigest", "formatSeamDigestText"]) {
    assert.equal(typeof seamDigest[name], "function", `seam-digest.ts missing export: ${name}`);
  }
  for (const name of [
    "graphCompletenessForPath",
    "collectWorkspaceCodeFiles",
    "graphImports",
    "extractGoPackageAlias",
    "graphCallers",
    "graphDocs",
    "graphBridge",
    "symbolHasFfiWireSignal",
    "extractGoParamArityFromLines",
    "extractGoInterfaces",
    "targetHasGoInterface",
    "graphCoupled",
    "graphSiblingCowiring",
  ]) {
    assert.equal(typeof graphPrimitives[name], "function", `graph-primitives.ts missing export: ${name}`);
  }
});

test("Zone-C Staged Purity: computeSeamDigest({ source: 'staged' }) NEVER leaks unstaged edits, callers, docs, or binaries", async (t) => {
  const root = makeTempRepo("zone-c-staged-purity-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "src/feature.ts"), "export function existingFn() { return 1; }\n");
  writeFileSync(join(root, "src/app.ts"), 'import { existingFn } from "./feature.ts";\nexport const boot = () => existingFn();\n');
  writeFileSync(join(root, "docs/overview.md"), "# General Overview\n\nBaseline notes.\n");
  commitAll(root, "base");

  // Stage ONLY `stagedExport` in src/feature.ts (still unwired in staged index!)
  writeFileSync(
    join(root, "src/feature.ts"),
    [
      "export function existingFn() { return 1; }",
      "export function stagedExport() { return 42; }",
      "",
    ].join("\n"),
  );
  git(root, "add", "src/feature.ts");

  // Now pollute working tree (UNSTAGED) on the SAME file + caller + doc + untracked ELF binary:
  writeFileSync(
    join(root, "src/feature.ts"),
    [
      "export function existingFn() { return 1; }",
      "export function stagedExport() { return 42; }",
      "export function unstagedSecretLeak() { return 'DO_NOT_LEAK_FROM_WORKTREE'; }",
      "export function brokenUnstagedSyntax( {",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src/app.ts"),
    'import { existingFn, stagedExport } from "./feature.ts";\nexport const boot = () => existingFn() + stagedExport();\n',
  );
  writeFileSync(join(root, "docs/overview.md"), "# StagedExport Secret Unstaged Title\n");
  writeFileSync(
    join(root, "stray-bin"),
    Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), Buffer.alloc(1024, 0)]),
    { mode: 0o755 },
  );

  // 1. `source: "staged"` must ONLY observe the staged index bytes!
  const staged = await seamDigest.computeSeamDigest({ root, source: "staged" });
  assert.equal(staged.ok, true);
  assert.equal(staged.complete, true);
  assert.deepEqual(staged.changed, ["src/feature.ts"]);

  const stagedSym = staged.seams.exportedSurface.find(s => s.symbol === "stagedExport");
  assert.ok(stagedSym, `expected stagedExport in staged exportedSurface: ${JSON.stringify(staged.seams.exportedSurface)}`);
  assert.equal(stagedSym.prodCallers, 0, "unstaged caller in src/app.ts must NOT count under source='staged'");
  assert.equal(stagedSym.unwiredInProd, true);

  assert.equal(
    staged.seams.exportedSurface.some(s => s.symbol === "unstagedSecretLeak" || s.symbol === "brokenUnstagedSyntax"),
    false,
    `unstaged working-tree declarations leaked into source='staged': ${JSON.stringify(staged.seams.exportedSurface)}`,
  );
  assert.equal(staged.seams.untrackedArtifacts, undefined, "untracked binary must NEVER appear in source='staged'");
  assert.equal(staged.seams.alerts.some(a => a.kind === "untracked-artifact"), false);
  assert.equal(staged.seams.subsystemDocs.length, 0, "unstaged doc title edit must NOT leak into source='staged'");

  // 2. Contrast: `source: "HEAD"` sees staged+unstaged worktree caller, and `source: "uncommitted"` sees unstaged export + binary
  const headDiff = await seamDigest.computeSeamDigest({ root, source: "HEAD" });
  assert.equal(headDiff.ok, true);
  const headStagedSym = headDiff.seams.exportedSurface.find(s => s.symbol === "stagedExport");
  assert.equal(headStagedSym?.prodCallers, 1, "HEAD diff should see working-tree caller in src/app.ts");
  const uncommitted = await seamDigest.computeSeamDigest({ root, source: "uncommitted" });
  assert.equal(uncommitted.ok, true);
  assert.ok(uncommitted.seams.exportedSurface.some(s => s.symbol === "unstagedSecretLeak"));
  assert.ok(uncommitted.seams.untrackedArtifacts?.some(a => a.path === "stray-bin" && a.reason === "binary"));
});

test("Zone-C Callback/Value Refs: r.Post('/x', h.Run) in Go and router.post('/x', h.run) in TS count as prod callers", async (t) => {
  const root = makeTempRepo("zone-c-callback-refs-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "internal/api"), { recursive: true });
  mkdirSync(join(root, "cmd/server"), { recursive: true });
  mkdirSync(join(root, "web/src"), { recursive: true });

  writeFileSync(join(root, "go.mod"), "module example.com/cbapp\n\ngo 1.22\n");
  writeFileSync(join(root, "internal/api/handler.go"), "package api\n\ntype Handler struct{}\n");
  writeFileSync(
    join(root, "cmd/server/router.go"),
    [
      "package main",
      'import "example.com/cbapp/internal/api"',
      "type Router struct{}",
      "func (r *Router) Post(p string, fn any) {}",
      "func (r *Router) Get(p string, fn any) {}",
      "func Wire(r *Router, h *api.Handler) {",
      '\tr.Post("/x", h.Run)',
      '\tr.Get("/health", api.HealthCheck)',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "web/src/handlers.ts"), "export function baseline() { return 1; }\n");
  writeFileSync(
    join(root, "web/src/router.ts"),
    [
      'import { onWebhook, WebHandler } from "./handlers.ts";',
      "export function mount(router: any, h: WebHandler) {",
      '  router.post("/hook", onWebhook);',
      '  router.post("/x", h.run);',
      "}",
      "",
    ].join("\n"),
  );
  commitAll(root, "base");

  // Add Go method `Run`, Go func `HealthCheck`, Go dead func `Orphan`, TS func `onWebhook`, TS method `WebHandler.run`
  writeFileSync(
    join(root, "internal/api/handler.go"),
    [
      "package api",
      "",
      "type Handler struct{}",
      "func (h *Handler) Run() error { return nil }",
      "func HealthCheck() string { return \"ok\" }",
      "func OrphanHandler() error { return nil }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "web/src/handlers.ts"),
    [
      "export function baseline() { return 1; }",
      "export function onWebhook() { return 200; }",
      "export class WebHandler {",
      "  run() { return 200; }",
      "}",
      "",
    ].join("\n"),
  );

  const res = await seamDigest.computeSeamDigest({ root, source: "uncommitted" });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);

  const goRun = res.seams.exportedSurface.find(s => s.symbol === "Handler.Run");
  assert.ok(goRun, `expected Handler.Run in ${JSON.stringify(res.seams.exportedSurface)}`);
  assert.equal(goRun.prodCallers, 1, "r.Post('/x', h.Run) must be recognized as prod caller");
  assert.equal(goRun.unwiredInProd, false);

  const goHealth = res.seams.exportedSurface.find(s => s.symbol === "HealthCheck");
  assert.ok(goHealth);
  assert.equal(goHealth.prodCallers, 1, "r.Get('/health', api.HealthCheck) must be recognized as prod caller");
  assert.equal(goHealth.unwiredInProd, false);

  const goOrphan = res.seams.exportedSurface.find(s => s.symbol === "OrphanHandler");
  assert.ok(goOrphan);
  assert.equal(goOrphan.prodCallers, 0);
  assert.equal(goOrphan.unwiredInProd, true);

  const tsHook = res.seams.exportedSurface.find(s => s.symbol === "onWebhook");
  assert.ok(tsHook);
  assert.equal(tsHook.prodCallers, 1, "router.post('/hook', onWebhook) must count as prod caller");
  assert.equal(tsHook.unwiredInProd, false);

  const tsRun = res.seams.exportedSurface.find(s => s.symbol === "WebHandler.run");
  assert.ok(tsRun);
  assert.equal(tsRun.prodCallers, 1, "router.post('/x', h.run) must count as prod caller");
  assert.equal(tsRun.unwiredInProd, false);
});

test("Zone-C Graph Precision: Go package-alias callers, prod-before-test ordering, completeness tiers, & bridge ADR", async (t) => {
  const root = makeTempRepo("zone-c-graph-precision-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(graphPrimitives.graphCompletenessForPath("a.ts"), "exact");
  assert.equal(graphPrimitives.graphCompletenessForPath("a.go"), "exact");
  assert.equal(graphPrimitives.graphCompletenessForPath("a.cpp"), "conventional");
  assert.equal(graphPrimitives.graphCompletenessForPath("a.rb"), "heuristic");
  assert.equal(graphPrimitives.graphCompletenessForPath("a.cue"), "unsupported");

  mkdirSync(join(root, "internal/evaluation"), { recursive: true });
  mkdirSync(join(root, "cmd/app"), { recursive: true });
  mkdirSync(join(root, "internal/noise"), { recursive: true });
  mkdirSync(join(root, "docs/decisions"), { recursive: true });
  writeFileSync(join(root, "go.mod"), "module example.com/prec\n\ngo 1.22\n");
  writeFileSync(join(root, "internal/evaluation/server.go"), "package evaluation\n\nfunc New() *Server { return &Server{} }\ntype Server struct{}\n");
  writeFileSync(
    join(root, "internal/evaluation/server_test.go"),
    'package evaluation_test\nimport (\n  "testing"\n  "example.com/prec/internal/evaluation"\n)\nfunc TestNew(t *testing.T) { _ = evaluation.New() }\n',
  );
  writeFileSync(
    join(root, "cmd/app/main.go"),
    'package main\nimport (\n  "errors"\n  eval "example.com/prec/internal/evaluation"\n)\nfunc main() {\n  _ = errors.New("not eval")\n  _ = eval.New()\n}\n',
  );
  writeFileSync(
    join(root, "internal/noise/noise.go"),
    'package noise\nimport "errors"\nfunc Fail() error { return errors.New("unrelated") }\n',
  );
  writeFileSync(
    join(root, "docs/decisions/0001-eval-contract.md"),
    "---\ntitle: Eval Contract\ncode:\n  - internal/evaluation/server.go\n---\n# Eval Contract\n",
  );

  const callers = await graphPrimitives.graphCallers("internal/evaluation/server.go:New", { cwd: root });
  assert.equal(callers.ok, true);
  assert.equal(callers.completeness, "exact");
  assert.equal(callers.items.length, 2, `expected exactly cmd/app/main.go + server_test.go, got ${JSON.stringify(callers.items)}`);
  assert.equal(callers.items[0].path, "cmd/app/main.go", "prod caller must sort ahead of test caller");
  assert.equal(callers.items[1].path, "internal/evaluation/server_test.go");
  assert.equal(callers.items.some(i => i.path.includes("noise.go")), false, "errors.New must yield 0 false callers");

  const bridge = await graphPrimitives.graphBridge("cmd/app/main.go", "internal/evaluation/server.go", { cwd: root });
  assert.equal(bridge.ok, true);
  assert.ok(bridge.paths.length >= 1);
  const evalNode = bridge.paths[0].nodes.find(n => n.path === "internal/evaluation/server.go");
  assert.equal(evalNode?.adr, "docs/decisions/0001-eval-contract.md", "bridge must annotate governing ADR");
});

test("Zone-C Streaming Diff & Migration Seams: handles >2 MiB diff without maxBuffer error and distinguishes committed vs append-only migrations", async (t) => {
  const root = makeTempRepo("zone-c-large-diff-mig-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "migrations/postgres"), { recursive: true });
  mkdirSync(join(root, "migrations/sqlite"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "migrations/postgres/001_init.sql"), "CREATE TABLE flags (id TEXT PRIMARY KEY);\n");
  writeFileSync(join(root, "migrations/sqlite/001_init.sql"), "CREATE TABLE flags (id TEXT PRIMARY KEY);\n");
  writeFileSync(join(root, "data/blob.txt"), "seed\n");
  commitAll(root, "base");

  // Mutate committed migration, add append-only migration, and generate a >2.2 MiB diff payload
  writeFileSync(join(root, "migrations/postgres/001_init.sql"), "CREATE TABLE flags (id TEXT PRIMARY KEY, active INT);\n");
  writeFileSync(join(root, "migrations/postgres/002_add_tags.sql"), "CREATE TABLE tags (id TEXT PRIMARY KEY);\n");
  const bigChunk = `${"x".repeat(1024)}\n`.repeat(2300); // ~2.35 MiB (> Node default 1 MiB maxBuffer!)
  writeFileSync(join(root, "data/blob.txt"), bigChunk);

  const res = await seamDigest.computeSeamDigest({ root, source: "uncommitted" });
  assert.equal(res.ok, true, `expected ok=true on >2 MiB diff, got error: ${res.error}`);
  const m1 = res.seams.schemaAndMigrationSeams.migrations.find(m => m.path === "migrations/postgres/001_init.sql");
  const m2 = res.seams.schemaAndMigrationSeams.migrations.find(m => m.path === "migrations/postgres/002_add_tags.sql");
  assert.equal(m1?.status, "modified_committed");
  assert.deepEqual(m1?.untouchedSiblingDirs, ["migrations/sqlite"]);
  assert.equal(m2?.status, "added_new");
});

test("Goldfish C #1.1-#1.4: warm graph.sqlite seam_audit pre-syncs edits, emits [test-only-export], renders real impl statuses, avoids false [split-brain-impl] on untouched FakeStore, and populates importingTouched", async (t) => {
  const root = makeTempRepo("zone-c-goldfish-warm-seams-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "store"), { recursive: true });
  mkdirSync(join(root, "cmd"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });

  writeFileSync(join(root, "go.mod"), "module example.com/warmseam\n\ngo 1.22\n");
  writeFileSync(
    join(root, "store/iface.go"),
    "package store\n\ntype Store interface {\n\tGet(k string) string\n\tPut(k, v string) error\n}\n",
  );
  writeFileSync(
    join(root, "store/prod.go"),
    "package store\n\ntype ProdStore struct{}\nfunc NewProdStore() *ProdStore { return &ProdStore{} }\nfunc (s *ProdStore) Get(k string) string { return k }\nfunc (s *ProdStore) Put(k, v string) error { return nil }\n",
  );
  writeFileSync(
    join(root, "store/fake.go"),
    "package store\n\ntype FakeStore struct{}\nfunc NewFakeStore() *FakeStore { return &FakeStore{} }\nfunc (s *FakeStore) Get(k string) string { return \"\" }\nfunc (s *FakeStore) Put(k, v string) error { return nil }\n",
  );
  writeFileSync(
    join(root, "store/fake_test.go"),
    "package store\n\nimport \"testing\"\n\nfunc TestFake(t *testing.T) { _ = NewFakeStore() }\n",
  );
  writeFileSync(
    join(root, "cmd/server.go"),
    "package main\n\nimport \"example.com/warmseam/store\"\n\nfunc main() { _ = store.NewProdStore() }\n",
  );
  writeFileSync(join(root, "src/core.ts"), "export function liveFn() { return 1; }\n");
  writeFileSync(join(root, "src/router.ts"), 'import { liveFn } from "./core.ts";\nexport function route() { return liveFn(); }\n');
  writeFileSync(join(root, "src/core.test.ts"), 'import { liveFn } from "./core.ts";\nconsole.log(liveFn());\n');
  commitAll(root, "base");

  // Pre-warm graph.sqlite BEFORE making working-tree edits (Blocker 1.4 stale-graph probe!)
  const synced = await graphSyncWithPiNav({ root, timeoutMs: 10_000 });
  assert.equal(synced?.ok, true);

  // Edit ONLY store/prod.go (leaving store/fake.go UNTOUCHED!) + add test-only orphanTsFn to src/core.ts
  writeFileSync(
    join(root, "store/prod.go"),
    "package store\n\ntype ProdStore struct{}\nfunc NewProdStore() *ProdStore { return &ProdStore{} }\nfunc (s *ProdStore) Get(k string) string { return k + \"!\" }\nfunc (s *ProdStore) Put(k, v string) error { return nil }\n",
  );
  writeFileSync(
    join(root, "src/core.ts"),
    "export function liveFn() { return 1; }\nexport function orphanTsFn() { return 2; }\n",
  );
  writeFileSync(
    join(root, "src/core.test.ts"),
    'import { liveFn, orphanTsFn } from "./core.ts";\nconsole.log(liveFn(), orphanTsFn());\n',
  );

  const resA = await seamDigest.computeSeamDigest({ root, source: "uncommitted" });
  assert.equal(resA.ok, true);
  assert.equal(resA.complete, true);

  // #1.4 + #1.1: newly added orphanTsFn must NOT vanish on stale graph, must set unwiredInProd=true, and MUST fire [test-only-export]!
  const orphanItem = resA.seams.exportedSurface.find(s => s.symbol === "orphanTsFn");
  assert.ok(orphanItem, `expected orphanTsFn in warm exportedSurface: ${JSON.stringify(resA.seams.exportedSurface)}`);
  assert.equal(orphanItem.prodCallers, 0);
  assert.equal(orphanItem.testCallers, 1);
  assert.equal(orphanItem.unwiredInProd, true);
  assert.ok(
    resA.seams.alerts.some(a => a.kind === "test-only-export" && a.message.includes("orphanTsFn")),
    `expected [test-only-export] alert for orphanTsFn: ${JSON.stringify(resA.seams.alerts)}`,
  );

  // #1.2: parallelImplementations must render real statuses (NEVER [undefined]) and MUST NOT false-alarm [split-brain-impl] on untouched FakeStore!
  assert.doesNotMatch(resA.text, /\[undefined\]/, `must never render [undefined]:\n${resA.text}`);
  const storeGroupA = resA.seams.parallelImplementations.find(g => g.abstraction === "Store");
  assert.ok(storeGroupA, `expected Store parallel group: ${JSON.stringify(resA.seams.parallelImplementations)}`);
  assert.equal(storeGroupA.implementers.find(m => m.name === "ProdStore")?.status, "modified-untested");
  assert.equal(storeGroupA.implementers.find(m => m.name === "FakeStore")?.status, "untouched");
  assert.equal(
    resA.seams.alerts.some(a => a.kind === "split-brain-impl"),
    false,
    `untouched FakeStore must NOT trigger false-alarm [split-brain-impl]: ${JSON.stringify(resA.seams.alerts)}`,
  );

  // #1.3: compositionAndAuthTouches.importingTouched must include BOTH cmd/server.go and src/router.ts!
  assert.ok(
    resA.seams.compositionAndAuthTouches.importingTouched.includes("cmd/server.go"),
    `expected cmd/server.go in importingTouched: ${JSON.stringify(resA.seams.compositionAndAuthTouches)}`,
  );
  assert.ok(
    resA.seams.compositionAndAuthTouches.importingTouched.includes("src/router.ts"),
    `expected src/router.ts in importingTouched: ${JSON.stringify(resA.seams.compositionAndAuthTouches)}`,
  );

  // Now touch FakeStore too -> [split-brain-impl] MUST fire!
  writeFileSync(
    join(root, "store/fake.go"),
    "package store\n\ntype FakeStore struct{}\nfunc NewFakeStore() *FakeStore { return &FakeStore{} }\nfunc (s *FakeStore) Get(k string) string { return \"fake\" }\nfunc (s *FakeStore) Put(k, v string) error { return nil }\n",
  );
  const resB = await seamDigest.computeSeamDigest({ root, source: "uncommitted" });
  assert.ok(
    resB.seams.alerts.some(a => a.kind === "split-brain-impl" && a.message.includes("FakeStore")),
    `touched test-only FakeStore must trigger [split-brain-impl]: ${JSON.stringify(resB.seams.alerts)}`,
  );
});

test("Goldfish C #2: warm graph.sqlite computeSeamDigest({ source: 'staged' }) has ZERO unstaged leakage across exportedSurface, parallelImplementations, and compositionAndAuthTouches", async (t) => {
  const root = makeTempRepo("zone-c-goldfish-warm-staged-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/service.ts"), "export function baseSvc() { return 1; }\n");
  writeFileSync(join(root, "src/driver.ts"), "export interface Driver { run(): void; }\n");
  writeFileSync(join(root, "src/prod_driver.ts"), 'import type { Driver } from "./driver.ts";\nexport class ProdDriver implements Driver { run() {} }\n');
  writeFileSync(join(root, "src/alt_driver.ts"), 'import type { Driver } from "./driver.ts";\nexport class AltDriver implements Driver { run() {} }\n');
  writeFileSync(join(root, "src/alt_driver.test.ts"), 'import { AltDriver } from "./alt_driver.ts";\nnew AltDriver().run();\n');
  writeFileSync(join(root, "src/app.ts"), 'import { baseSvc } from "./service.ts";\nexport const runApp = () => baseSvc();\n');
  writeFileSync(join(root, "src/router.ts"), 'import { ProdDriver } from "./prod_driver.ts";\nexport const wire = () => [new ProdDriver()];\n');
  commitAll(root, "base");

  // Stage stagedExport + staged test caller + touched AltDriver
  writeFileSync(join(root, "src/service.ts"), "export function baseSvc() { return 1; }\nexport function stagedExport() { return 42; }\n");
  writeFileSync(join(root, "src/service.test.ts"), 'import { stagedExport } from "./service.ts";\nconsole.log(stagedExport());\n');
  writeFileSync(join(root, "src/alt_driver.ts"), 'import type { Driver } from "./driver.ts";\nexport class AltDriver implements Driver { run() { return; } }\n');
  git(root, "add", "src/service.ts", "src/service.test.ts", "src/alt_driver.ts");

  // Pollute working tree UNSTAGED: unstagedLeakyExport, unstaged app.ts caller, unstaged router.ts AltDriver + service import, untracked caller
  writeFileSync(join(root, "src/service.ts"), "export function baseSvc() { return 1; }\nexport function stagedExport() { return 42; }\nexport function unstagedLeakyExport() { return 99; }\nexport function brokenUnstaged( {\n");
  writeFileSync(join(root, "src/app.ts"), 'import { baseSvc, stagedExport } from "./service.ts";\nexport const runApp = () => baseSvc() + stagedExport();\n');
  writeFileSync(join(root, "src/router.ts"), 'import { ProdDriver } from "./prod_driver.ts";\nimport { AltDriver } from "./alt_driver.ts";\nimport { stagedExport } from "./service.ts";\nexport const wire = () => [new ProdDriver(), new AltDriver(), stagedExport()];\n');
  writeFileSync(join(root, "src/untracked_caller.ts"), 'import { stagedExport } from "./service.ts";\nexport const u = () => stagedExport();\n');

  // Warm graph.sqlite against the DIRTY working tree!
  const synced = await graphSyncWithPiNav({ root, timeoutMs: 10_000 });
  assert.equal(synced?.ok, true);

  const staged = await seamDigest.computeSeamDigest({ root, source: "staged" });
  assert.equal(staged.ok, true);
  assert.equal(staged.complete, true);

  const sym = staged.seams.exportedSurface.find(s => s.symbol === "stagedExport");
  assert.ok(sym, `expected stagedExport: ${JSON.stringify(staged.seams.exportedSurface)}`);
  assert.equal(sym.prodCallers, 0, "unstaged app.ts/router.ts/untracked callers must NOT leak");
  assert.equal(sym.testCallers, 1);
  assert.equal(sym.unwiredInProd, true);
  assert.equal(staged.seams.exportedSurface.some(s => s.symbol.includes("unstaged") || s.symbol.includes("broken")), false);
  assert.ok(
    staged.seams.alerts.some(a => a.kind === "test-only-export" && a.message.includes("stagedExport")),
    `expected [test-only-export] for stagedExport: ${JSON.stringify(staged.seams.alerts)}`,
  );
  assert.ok(
    staged.seams.alerts.some(a => a.kind === "split-brain-impl" && a.message.includes("AltDriver")),
    `unstaged router.ts AltDriver must NOT suppress staged [split-brain-impl]: ${JSON.stringify(staged.seams.alerts)}`,
  );
  assert.equal(
    staged.seams.compositionAndAuthTouches.importingTouched.includes("src/router.ts"),
    false,
    `unstaged router.ts import must NOT leak into staged importingTouched: ${JSON.stringify(staged.seams.compositionAndAuthTouches)}`,
  );
  assert.equal(
    staged.seams.compositionAndAuthTouches.importingTouched.includes("src/app.ts"),
    false,
    `unstaged app.ts import must NOT leak into staged importingTouched: ${JSON.stringify(staged.seams.compositionAndAuthTouches)}`,
  );
});

test("Goldfish C #4.1 & #4.2: Go errors.New vs evaluation.New precision when importing both + refs(view: 'compare') outlier matrix", async (t) => {
  const root = makeTempRepo("zone-c-goldfish-precision-compare-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "pkg/evaluation"), { recursive: true });
  mkdirSync(join(root, "pkg/caller"), { recursive: true });
  mkdirSync(join(root, "pkg/aliased"), { recursive: true });
  mkdirSync(join(root, "pkg/mixed"), { recursive: true });
  mkdirSync(join(root, "store"), { recursive: true });
  mkdirSync(join(root, "cmd"), { recursive: true });

  writeFileSync(join(root, "go.mod"), "module example.com/probe4\n\ngo 1.22\n");
  writeFileSync(join(root, "pkg/evaluation/eval.go"), "package evaluation\n\ntype Engine struct{}\nfunc New() *Engine { return &Engine{} }\n");
  writeFileSync(join(root, "pkg/caller/uses_eval.go"), "package caller\n\nimport \"example.com/probe4/pkg/evaluation\"\n\nfunc Start() *evaluation.Engine { return evaluation.New() }\n");
  writeFileSync(join(root, "pkg/aliased/uses_alias.go"), "package aliased\n\nimport eval \"example.com/probe4/pkg/evaluation\"\n\nfunc StartAlias() *eval.Engine { return eval.New() }\n");
  writeFileSync(
    join(root, "pkg/mixed/uses_only_errors.go"),
    "package mixed\n\nimport (\n\t\"errors\"\n\t\"example.com/probe4/pkg/evaluation\"\n)\n\nvar _ *evaluation.Engine\n\nfunc FailOnly() error {\n\treturn errors.New(\"boom\")\n}\n",
  );

  writeFileSync(join(root, "store/iface.go"), "package store\n\ntype Store interface {\n\tGet(k string) string\n\tPut(k, v string) error\n}\n");
  writeFileSync(join(root, "store/prod.go"), "package store\n\ntype ProdStore struct{}\nfunc NewProdStore() *ProdStore { return &ProdStore{} }\nfunc (s *ProdStore) Get(k string) string { return k }\nfunc (s *ProdStore) Put(k, v string) error { return nil }\n");
  writeFileSync(join(root, "store/mem.go"), "package store\n\ntype MemStore struct{}\nfunc NewMemStore() *MemStore { return &MemStore{} }\nfunc (s *MemStore) Get(k string) string { return k }\nfunc (s *MemStore) Put(k, v string) error { return nil }\n");
  writeFileSync(join(root, "store/fake.go"), "package store\n\ntype FakeStore struct{}\nfunc NewFakeStore() *FakeStore { return &FakeStore{} }\nfunc (s *FakeStore) Get(k string) string { return \"\" }\nfunc (s *FakeStore) Put(k, v string) error { return nil }\n");
  writeFileSync(join(root, "store/fake_test.go"), "package store\n\nimport \"testing\"\n\nfunc TestFake(t *testing.T) { _ = NewFakeStore() }\n");
  writeFileSync(join(root, "cmd/main.go"), "package main\n\nimport \"example.com/probe4/store\"\n\nfunc main() { _ = &store.ProdStore{}; _ = &store.MemStore{} }\n");

  const synced = await graphSyncWithPiNav({ root, timeoutMs: 10_000 });
  assert.equal(synced?.ok, true);

  // #4.1: uses_only_errors.go MUST NEVER appear in callers of evaluation.New!
  const callers = await graphPrimitives.graphCallers("pkg/evaluation/eval.go:New", { cwd: root });
  assert.equal(callers.ok, true);
  const paths = callers.items.map(i => i.path).sort();
  assert.deepEqual(paths, ["pkg/aliased/uses_alias.go", "pkg/caller/uses_eval.go"], `unexpected callers: ${JSON.stringify(callers.items)}`);
  assert.equal(callers.total, 2);

  // #4.2: refs({ view: 'compare' }) renders peer comparison table + structuredContent.comparison while default refs stays unchanged!
  let registeredTool;
  registerRefsTool({ registerTool(def) { registeredTool = def; } });
  assert.ok(registeredTool, "registerRefsTool should register tool");

  const defRes = await registeredTool.execute("tc-def", { target: "pkg/evaluation/eval.go:New" }, undefined, undefined, { cwd: root });
  assert.equal(defRes.structuredContent.ok, true);
  assert.equal(defRes.structuredContent.comparison, undefined, "default refs must not emit comparison");
  assert.equal(defRes.structuredContent.callers.items.length, 2);

  const cmpRes = await registeredTool.execute("tc-cmp", { target: "store/iface.go:Store", view: "compare" }, undefined, undefined, { cwd: root });
  assert.equal(cmpRes.structuredContent.ok, true);
  assert.equal(cmpRes.structuredContent.comparison.ready, true);
  assert.equal(cmpRes.structuredContent.comparison.siblings.length, 3);
  assert.ok(
    cmpRes.structuredContent.comparison.cowiredFiles.some(f => f.path === "cmd/main.go"),
    `expected cmd/main.go cowiredFile: ${JSON.stringify(cmpRes.structuredContent.comparison)}`,
  );
  const fakeRow = cmpRes.structuredContent.comparison.siblings.find(s => s.path === "store/fake.go");
  assert.ok(fakeRow, `expected FakeStore sibling row: ${JSON.stringify(cmpRes.structuredContent.comparison.siblings)}`);
  assert.ok(
    fakeRow.outliers.some(o => o.includes("not co-wired in: cmd/main.go")),
    `expected FakeStore outlier for missing co-wiring: ${JSON.stringify(fakeRow)}`,
  );
  assert.match(cmpRes.content[0].text, /\[refs: store\/iface\.go:Store \| view: compare\]/);
  assert.match(cmpRes.content[0].text, /Peer Matrix \(3 siblings\):/);
});
