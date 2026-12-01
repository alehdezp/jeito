import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyPatch, computePostEditImpactHint } from "../src/core/patch-apply.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { shutdownStructuralBlockResolver } from "../src/core/structural-block-resolver.ts";
import {
  clearEdgesFooterShown,
  findDirectImportersFast,
  formatReadEdgesFooter,
  invalidateEdgesCache,
  resolveReadEdges,
} from "../src/core/edges-footer.ts";
import { graphCallers, graphCoupled, graphImports } from "../src/core/graph-primitives.ts";
import { detectDeadLocalSymbols, runVerifyCloseout } from "../src/core/epistemic-verify.ts";
import { buildProjectMap } from "../src/core/frozen-project-map.ts";
import { searchDocsWithQmd, syncQmdDocs } from "../src/core/qmd-docs-search.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerGrepTool, splitGrepParams } from "../src/tools/grep.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { computeTag } from "../src/core/snapshot-store.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    registerShortcut() {},
    on() {},
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
  };
}

function initGitRepo(root) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
}

test.after(async () => {
  await shutdownStructuralBlockResolver();
});

// ---------------------------------------------------------------------------
// 1. Atomic edit syntax-regression rollback guard + verify skipped on refusal
// ---------------------------------------------------------------------------
test("edit refuses syntax-breaking off-by-1 REPLACE atomically, preserves disk & #HASH, returns boundary window, and skips verify", async (t) => {
  const root = makeTempDir("v510-syntax-guard-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const target = join(root, "config.ts");
  const original = [
    "export const dbPorts = {",
    "  Sqlite: 1,",
    "  Postgres: 12,",
    "  Mysql: 3306,",
    "};",
    "",
  ].join("\n");
  writeFileSync(target, original);
  const originalTag = computeTag(original);

  const pi = makeFakePi();
  registerReadTool(pi);
  registerEditTool(pi);
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");
  const ctx = { cwd: root };

  await readTool.execute("r1", { path: "config.ts" }, undefined, undefined, ctx);

  // Off-by-1 inclusive REPLACE 2..3 clips line 3 (`Postgres: 12,`) leaving a dangling brace/syntax error.
  const verifyMarker = join(root, "verify-ran.txt");
  const refused = await editTool.execute(
    "e1",
    {
      input: `[config.ts#${originalTag}]\nREPLACE 2..3:\n+  Sqlite: 2,\n+  Broken = {`,
      verify: `node -e "require('node:fs').writeFileSync(${JSON.stringify(verifyMarker)}, 'ran')"`,
    },
    undefined,
    undefined,
    ctx,
  );

  const refusedText = refused.content[0].text;
  assert.equal(refused.isError, true, refusedText);
  assert.match(refusedText, /syntax_regression_refused/);
  assert.match(refusedText, new RegExp(`\\[config\\.ts#${originalTag}\\]`));
  assert.match(refusedText, /3:  Postgres: 12,/, "untouched disk boundary window must show clipped line M+1");
  assert.equal(readFileSync(target, "utf8"), original, "disk bytes must remain 100% untouched");
  assert.equal(refused.details.verify, undefined, "edit.verify must be skipped when syntax guard refuses");
  let markerExists = false;
  try { readFileSync(verifyMarker); markerExists = true; } catch {}
  assert.equal(markerExists, false, "verify command must not execute on syntax refusal");

  // Retrying with the SAME preserved #HASH succeeds immediately without re-reading!
  const fixed = await editTool.execute(
    "e2",
    {
      input: `[config.ts#${originalTag}]\nREPLACE 2:\n+  Sqlite: 2,`,
      verify: "node -e \"console.log('verify-ok')\"",
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(fixed.isError, true, fixed.content[0].text);
  assert.match(fixed.content[0].text, /verify-ok/);
  assert.match(readFileSync(target, "utf8"), /Sqlite: 2,\n  Postgres: 12,/);

  // Explicit ALLOW SYNTAX bypasses the guard when intentional.
  const latestTag = computeTag(readFileSync(target, "utf8"));
  const allowed = await applyPatch({
    cwd: root,
    patch: `[config.ts#${latestTag}]\nALLOW SYNTAX\nREPLACE 2:\n+  Sqlite = ;`,
  });
  assert.equal(allowed.details.status, "success");
  assert.match(allowed.text, /Syntax check found/);
});

// ---------------------------------------------------------------------------
// 2. Go package-alias-qualified caller filtering (0 errors.New / sdk.New noise)
// ---------------------------------------------------------------------------
test("Go refs('server.go:New') matches evaluation.New and aliased eval.New while rejecting errors.New & sdk.New", async (t) => {
  const root = makeTempDir("v510-go-callers-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "internal/server/evaluation"), { recursive: true });
  mkdirSync(join(root, "internal/cmd"), { recursive: true });
  mkdirSync(join(root, "internal/other"), { recursive: true });
  mkdirSync(join(root, "pkg/sdk"), { recursive: true });
  mkdirSync(join(root, "python"), { recursive: true });

  writeFileSync(join(root, "go.mod"), "module go.flipt.io/flipt\n\ngo 1.22\n");
  writeFileSync(
    join(root, "internal/server/evaluation/server.go"),
    [
      "package evaluation",
      "",
      "type Server struct{}",
      "",
      "func New() *Server { return &Server{} }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/server/evaluation/helpers.go"),
    [
      "package evaluation",
      "",
      'import "errors"',
      "",
      "func makeDefault() (*Server, error) {",
      '  if false { return nil, errors.New("bad") }',
      "  return New(), nil",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/cmd/grpc.go"),
    [
      "package cmd",
      "",
      "import (",
      '  "errors"',
      '  "go.flipt.io/flipt/internal/server/evaluation"',
      '  "go.flipt.io/flipt/pkg/sdk"',
      ")",
      "",
      "func boot() error {",
      "  _ = evaluation.New()",
      "  _ = sdk.New()",
      '  return errors.New("invalid")',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/cmd/aliased.go"),
    [
      "package cmd",
      "",
      "import (",
      '  "errors"',
      '  eval "go.flipt.io/flipt/internal/server/evaluation"',
      ")",
      "",
      "func bootAliased() error {",
      "  _ = eval.New()",
      '  return errors.New("still invalid")',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/other/unrelated.go"),
    [
      "package other",
      "",
      'import "errors"',
      'import "go.flipt.io/flipt/pkg/sdk"',
      "",
      "func nope() error {",
      "  _ = sdk.New()",
      '  return errors.New("unrelated")',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "pkg/sdk/sdk.go"), "package sdk\nfunc New() int { return 1 }\n");
  writeFileSync(join(root, "python/server.py"), "import server\ndef New():\n    return server\n");

  const res = await graphCallers("internal/server/evaluation/server.go:New", { cwd: root });
  assert.equal(res.ok, true);
  assert.equal(res.completeness, "exact");

  const previews = res.items.map(i => `${i.path}:${i.line}:${i.preview}`);
  // Must match evaluation.New(), eval.New(), and same-package New()
  assert.ok(res.items.some(i => i.path === "internal/cmd/grpc.go" && i.preview.includes("evaluation.New()")), previews.join("\n"));
  assert.ok(res.items.some(i => i.path === "internal/cmd/aliased.go" && i.preview.includes("eval.New()")), previews.join("\n"));
  assert.ok(res.items.some(i => i.path === "internal/server/evaluation/helpers.go" && i.preview.includes("return New(), nil")), previews.join("\n"));

  // Must 100% REJECT errors.New, sdk.New, unrelated.go, and python/server.py!
  assert.ok(res.items.every(i => !i.preview.includes("errors.New")), `errors.New leaked:\n${previews.join("\n")}`);
  assert.ok(res.items.every(i => !i.preview.includes("sdk.New")), `sdk.New leaked:\n${previews.join("\n")}`);
  assert.ok(res.items.every(i => !i.path.endsWith("unrelated.go")), `unrelated.go leaked:\n${previews.join("\n")}`);
  assert.ok(res.items.every(i => !i.path.endsWith(".py")), `python file leaked:\n${previews.join("\n")}`);
});

// ---------------------------------------------------------------------------
// 3. Go [Edges] resolves storage.Store -> storage.go (NOT list.go) & rejects server.py
// ---------------------------------------------------------------------------
test("Go [Edges] resolves storage.Store to storage.go instead of alphabetically-first list.go and excludes server.py", async (t) => {
  const root = makeTempDir("v510-go-edges-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  invalidateEdgesCache();

  mkdirSync(join(root, "internal/storage"), { recursive: true });
  mkdirSync(join(root, "internal/server/evaluation"), { recursive: true });
  mkdirSync(join(root, "python"), { recursive: true });

  writeFileSync(join(root, "go.mod"), "module go.flipt.io/flipt\n\ngo 1.22\n");
  writeFileSync(join(root, "internal/storage/list.go"), "package storage\nfunc ListFlags() []string { return nil }\n");
  writeFileSync(
    join(root, "internal/storage/storage.go"),
    [
      "package storage",
      "type Store interface {",
      "  GetFlag(key string) string",
      "  ListRules(key string) []string",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/storage/mem_store.go"),
    [
      "package storage",
      "type MemStore struct{}",
      "func (m *MemStore) GetFlag(key string) string { return key }",
      "func (m *MemStore) ListRules(key string) []string { return nil }",
      "",
    ].join("\n"),
  );
  const evalServer = join(root, "internal/server/evaluation/server.go");
  writeFileSync(
    evalServer,
    [
      "package evaluation",
      'import "go.flipt.io/flipt/internal/storage"',
      "type Server struct { store storage.Store }",
      "func New(s storage.Store) *Server { return &Server{store: s} }",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "python/server.py"), "import server\nclass Server:\n    pass\n");

  const edges = await resolveReadEdges({
    cwd: root,
    canonicalPath: evalServer,
    projectRoot: root,
    deadlineMs: 200,
  });
  assert.ok(edges, "expected edges for server.go");
  assert.ok(
    edges.imports.includes("internal/storage/storage.go"),
    `expected internal/storage/storage.go in imports, got: ${JSON.stringify(edges.imports)}`,
  );
  assert.ok(
    !edges.imports.includes("internal/storage/list.go"),
    `must NOT map storage.Store to alphabetically-first list.go: ${JSON.stringify(edges.imports)}`,
  );

  const importers = findDirectImportersFast(root, evalServer, root, { deadlineMs: 100 });
  assert.ok(importers.every(p => !p.endsWith(".py")), `python/server.py must not be flagged on server.go: ${JSON.stringify(importers)}`);

  const impact = await computePostEditImpactHint(root, evalServer, "internal/server/evaluation/server.go", undefined, { exportedChanged: true });
  assert.ok(!impact || !impact.includes("server.py"), `impact must not mention server.py: ${impact}`);

  // Go interface -> struct implementation discovery (go_impl)
  const coupled = await graphCoupled("internal/storage/storage.go:Store", { cwd: root, kind: "go_impl" });
  assert.equal(coupled.ok, true);
  assert.ok(
    coupled.items.some(i => i.kind === "go_impl" && i.path === "internal/storage/mem_store.go" && i.symbol === "MemStore"),
    `expected MemStore implementing Store, got: ${JSON.stringify(coupled.items)}`,
  );
});

// ---------------------------------------------------------------------------
// 4. .proto / .sql ffi_wire + codegen_twin & honest completeness for unsupported exts
// ---------------------------------------------------------------------------
test("graph.coupled detects .proto/.sql ffi_wire and marks generated twins as codegen_twin; refs marks unsupported files honestly", async (t) => {
  const root = makeTempDir("v510-wire-and-completeness-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "rpc"), { recursive: true });
  mkdirSync(join(root, "db"), { recursive: true });
  mkdirSync(join(root, "internal/eval"), { recursive: true });

  writeFileSync(
    join(root, "rpc/evaluation.proto"),
    "syntax = \"proto3\";\nmessage EvaluationRequest {\n  string rollout_salt = 1;\n  string segment_operator = 2;\n}\n",
  );
  writeFileSync(
    join(root, "rpc/evaluation.pb.go"),
    "// Code generated by protoc-gen-go. DO NOT EDIT.\npackage rpc\ntype EvaluationRequest struct {\n  RolloutSalt string\n  SegmentOperator string\n}\n",
  );
  writeFileSync(
    join(root, "db/schema.sql"),
    "CREATE TABLE rules (rollout_salt TEXT, segment_operator TEXT);\n",
  );
  writeFileSync(join(root, "schema.cue"), "#Config: { name: string }\n");

  const coupled = await graphCoupled("rpc/evaluation.proto", { cwd: root, kind: ["ffi_wire", "codegen_twin"] });
  assert.equal(coupled.ok, true);
  assert.ok(
    coupled.items.some(i => i.path === "rpc/evaluation.pb.go" && i.kind === "codegen_twin"),
    `expected evaluation.pb.go as codegen_twin, got: ${JSON.stringify(coupled.items)}`,
  );
  assert.ok(
    coupled.items.some(i => i.path === "db/schema.sql" && i.kind === "ffi_wire"),
    `expected db/schema.sql as ffi_wire, got: ${JSON.stringify(coupled.items)}`,
  );

  // Unsupported extension must NOT claim complete: true!
  const pi = makeFakePi();
  registerRefsTool(pi);
  const refsTool = pi.tools.get("refs");
  const unsupportedRes = await refsTool.execute("r-cue", { target: "schema.cue" }, undefined, undefined, { cwd: root });
  assert.equal(unsupportedRes.structuredContent.completeness, "unsupported");
  assert.equal(unsupportedRes.structuredContent.complete, false);
  assert.match(unsupportedRes.content[0].text, /completeness: unsupported/);
});

// ---------------------------------------------------------------------------
// 5. Normative ADR Clause Co-Location (session-deduped) + dirty docs overlay + FrozenProjectMap
// ---------------------------------------------------------------------------
test("Normative ADR Co-Location extracts <=3 session-deduped clauses, docs_search overlays dirty .md, and FrozenProjectMap includes polyglot breakdown", async (t) => {
  const root = makeTempDir("v510-adr-dirty-map-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  invalidateEdgesCache();
  clearEdgesFooterShown();
  initGitRepo(root);

  mkdirSync(join(root, "docs/adr"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "proto"), { recursive: true });

  writeFileSync(
    join(root, "AGENTS.md"),
    "---\nowns: Primary architecture guardrails and module routing for demo\n---\n# Agents\n",
  );
  writeFileSync(
    join(root, "docs/adr/0001-atomic-writes.md"),
    [
      "---",
      "title: Atomic writes",
      "status: active",
      "code: [src/writer.ts]",
      "---",
      "# ADR 0001",
      "- Writers MUST refuse syntax regressions before touching disk.",
      "- Disk bytes MUST NEVER be partially mutated without a valid hash.",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "docs/adr/0002-polyglot.md"), "# ADR 0002\nPolyglot graph.\n");
  writeFileSync(join(root, "src/writer.ts"), "export function writeSafely() { return true; }\n");
  writeFileSync(join(root, "src/engine.go"), "package main\nfunc main() {}\n");
  writeFileSync(join(root, "proto/flag.proto"), "syntax = \"proto3\";\n");

  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });

  // Passive docs: links remain while regex ADR clause scraping is completely removed
  const footer = formatReadEdgesFooter({ imports: [], importers: [], docs: ["docs/adr/0001-atomic-writes.md"] });
  assert.match(footer ?? "", /docs: docs\/adr\/0001-atomic-writes\.md/);
  assert.doesNotMatch(footer ?? "", /\[ADR\]/, "Wave E1 disables ambient [ADR] regex scraping while keeping passive docs: links");

  // Dirty uncommitted .md overlay in docs_search
  const indexDir = join(root, ".tmp-docs-idx");
  await syncQmdDocs({ root, projectRoot: root, indexPath: indexDir, repo: "local/v510-dirty", semanticProvider: "lexical" });
  writeFileSync(
    join(root, "docs/adr/0003-live-dirty.md"),
    "# Live Dirty Rule\n\nUncommitted zebra_quantum_invariant MUST hold immediately.\n",
  );
  const found = await searchDocsWithQmd("zebra_quantum_invariant", {
    root,
    projectRoot: root,
    indexPath: indexDir,
    repo: "local/v510-dirty",
    semanticProvider: "lexical",
  });
  assert.ok(
    found.results.some(r => r.doc_path === "docs/adr/0003-live-dirty.md" && r.dirty === true),
    `expected dirty uncommitted doc in results, got: ${JSON.stringify(found.results)}`,
  );

  // FrozenProjectMap upgrades
  const snap = buildProjectMap(root, { sessionId: "v510-map" });
  assert.ok(snap, "expected project map snapshot");
  assert.match(snap.mapText, /- Languages:.*Go: 1/);
  assert.match(snap.mapText, /- Languages:.*TS: 1/);
  assert.match(snap.mapText, /- Languages:.*Proto: 1/);
  assert.match(snap.mapText, /- ADRs: docs\/adr\/ \(3 ADRs\) -> docs_search/);
  assert.match(snap.mapText, /AGENTS\.md \(Primary architecture guardrails and module routing\)/);
});

// ---------------------------------------------------------------------------
// 6. verify.closeout() catches dead unexported helpers left behind after refactoring
// ---------------------------------------------------------------------------
test("verify.closeout() catches dead unexported Go methods/functions left behind after refactoring", async (t) => {
  const root = makeTempDir("v510-closeout-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);

  mkdirSync(join(root, "internal/eval"), { recursive: true });
  writeFileSync(join(root, "go.mod"), "module example.com/demo\n\ngo 1.22\n");
  writeFileSync(
    join(root, "internal/eval/server.go"),
    [
      "package eval",
      "type Server struct{}",
      "func (s *Server) Evaluate() string { return s.variant() + s.boolean() }",
      "func (s *Server) variant() string { return \"v\" }",
      "func (s *Server) boolean() string { return \"b\" }",
      "",
    ].join("\n"),
  );
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });

  // Refactor Evaluate() to stop calling variant() and boolean(), leaving both dead behind!
  writeFileSync(
    join(root, "internal/eval/server.go"),
    [
      "package eval",
      "type Server struct{}",
      "func (s *Server) Evaluate() string { return s.liveHelper() }",
      "func (s *Server) liveHelper() string { return \"ok\" }",
      "func (s *Server) variant() string { return \"dead\" }",
      "func (s *Server) boolean() string { return \"dead\" }",
      "",
    ].join("\n"),
  );

  const report = await runVerifyCloseout({ cwd: root });
  assert.equal(report.ok, false, "closeout must fail when dead local symbols remain");
  assert.ok(report.touchedFiles.includes("internal/eval/server.go"));
  const deadSyms = report.deadLocalSymbols.map(d => d.symbol);
  assert.ok(deadSyms.includes("(*Server).variant"), `expected (*Server).variant in ${JSON.stringify(deadSyms)}`);
  assert.ok(deadSyms.includes("(*Server).boolean"), `expected (*Server).boolean in ${JSON.stringify(deadSyms)}`);
  assert.ok(!deadSyms.includes("(*Server).liveHelper"), `liveHelper is called and must NOT be flagged: ${JSON.stringify(deadSyms)}`);

  // Removing dead helpers makes verify.closeout() pass cleanly!
  writeFileSync(
    join(root, "internal/eval/server.go"),
    [
      "package eval",
      "type Server struct{}",
      "func (s *Server) Evaluate() string { return s.liveHelper() }",
      "func (s *Server) liveHelper() string { return \"ok\" }",
      "",
    ].join("\n"),
  );
  const cleanReport = await runVerifyCloseout({ cwd: root });
  assert.equal(cleanReport.ok, true, JSON.stringify(cleanReport));
  assert.equal(cleanReport.deadLocalSymbols.length, 0);

  // Also verify TS dead local function check directly
  writeFileSync(join(root, "util.ts"), "export function live() { return 1; }\nfunction orphanedHelper() { return 2; }\n");
  const tsDead = detectDeadLocalSymbols(root, ["util.ts"]);
  assert.ok(tsDead.some(d => d.symbol === "orphanedHelper" && d.kind === "ts_func"));
});

// ---------------------------------------------------------------------------
// 7. splitGrepParams restores expand and output:'ranked' while keeping matches default
// ---------------------------------------------------------------------------
test("splitGrepParams exposes expand and output:'ranked' as first-class fields while preserving matches default", () => {
  const props = Object.keys(splitGrepParams.properties);
  assert.ok(props.includes("expand"), "splitGrepParams must expose expand");
  assert.ok(props.includes("output"), "splitGrepParams must expose output");
  assert.match(splitGrepParams.properties.output.description, /matches \(default/i);
  assert.match(splitGrepParams.properties.output.description, /ranked/i);

  const pi = makeFakePi();
  registerGrepTool(pi, { splitRefs: true });
  const grepTool = pi.tools.get("grep");
  const prepared = grepTool.prepareArguments({ pattern: "foo", output: "ranked", expand: true });
  assert.equal(prepared.output, "ranked");
  assert.equal(prepared.expand, true);
});
