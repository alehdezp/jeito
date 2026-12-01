import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import { invalidateEdgesCache } from "../src/core/edges-footer.ts";
import { normalizeReadArgs } from "../src/core/intent-normalizer.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { parsePatch } from "../src/core/patch-parser.ts";
import { computeSeamDigest } from "../src/core/seam-digest.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { executeWrite } from "../src/core/write-core.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initGitRepo(root) {
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Test User"]);
  git(root, ["config", "user.email", "test@example.com"]);
}

function makePi() {
  const tools = new Map();
  const handlers = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerShortcut() {},
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
    tool(name) { return tools.get(name); },
    async emit(event, payload, ctx) {
      for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
    },
  };
}

function makeCtx(cwd, sessionId = "v511-session") {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => cwd,
      getBranch: () => [],
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Dead behavior-coach.ts completely deleted
// ---------------------------------------------------------------------------
test("V5.11.1: src/core/behavior-coach.ts is deleted with zero dead imports remaining", () => {
  assert.equal(existsSync(new URL("../src/core/behavior-coach.ts", import.meta.url)), false);
  for (const rel of ["../index.ts", "../src/tools/read.ts", "../src/tools/edit.ts"]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, /behavior-coach/, `${rel} must not reference behavior-coach`);
  }
});

// ---------------------------------------------------------------------------
// 2. Expose already-computed [outline] on write (> 60 lines)
// ---------------------------------------------------------------------------
test("V5.11.2: write exposes compact [outline] with EOF and exact ranges for >60L files and authorizes immediate edit", async (t) => {
  const root = makeTempDir("v511-write-outline-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  // Short <=60L file: no [outline] section
  const shortSrc = Array.from({ length: 30 }, (_, i) => `export const c${i} = ${i};`).join("\n") + "\n";
  const shortRes = await executeWrite({ cwd: root, path: "short.ts", content: shortSrc });
  assert.doesNotMatch(shortRes.text, /\[outline\]/);

  // Long >60L TS file with 20 functions across lines 1..120 -> emits [outline], EOF: line 120, capped to 16 symbols
  const blocks = [];
  for (let i = 1; i <= 20; i++) {
    blocks.push([
      `export function fn${i}(x: number): number {`,
      `  const a = x + ${i};`,
      `  const b = a * 2;`,
      `  const c = b - 1;`,
      `  return c;`,
      `}`,
    ].join("\n"));
  }
  const longSrc = `${blocks.join("\n")}\n`;
  const totalLines = longSrc.trimEnd().split("\n").length;
  assert.equal(totalLines, 120);

  const longRes = await executeWrite({ cwd: root, path: "long.ts", content: longSrc });
  assert.match(longRes.text, /\[outline\]/);
  assert.match(longRes.text, new RegExp(`EOF: line ${totalLines}`));
  assert.match(longRes.text, /fn10\s+55\.\.60/);
  assert.match(longRes.text, /\+4 more symbols/);

  // Immediate follow-up edit targeting line 55..60 discovered from write's [outline] without re-reading!
  const hash = computeTag(longSrc);
  const edited = await applyPatch({
    cwd: root,
    patch: `[long.ts#${hash}]\nREPLACE 55..60:\n+export function fn10(x: number): number {\n+  return x * 10;\n+}`,
  });
  assert.equal(edited.details.status, "success");
  assert.match(readFileSync(join(root, "long.ts"), "utf8"), /return x \* 10;/);
});

// ---------------------------------------------------------------------------
// 3. Forgiving BLOCK AT N & SYMBOL edits + Committed-Migration / Generated Notes
// ---------------------------------------------------------------------------
test("V5.11.3a: forgiving BLOCK AT N (without cached blocks) and REPLACE/INSERT/DELETE SYMBOL edits + ambiguity + syntax guard", async (t) => {
  const root = makeTempDir("v511-symbol-edit-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  const goSrc = [
    "package eval",
    "",
    "type Alpha struct{}",
    "type Beta struct{}",
    "",
    "func (a *Alpha) Evaluate(x int) int {",
    "	return x + 1",
    "}",
    "",
    "func (b *Beta) Evaluate(x int) int {",
    "	return x + 2",
    "}",
    "",
    "func Helper(v int) int {",
    "	return v * 2",
    "}",
    "",
  ].join("\n");
  writeFileSync(join(root, "eval.go"), goSrc);

  // Clear SnapshotStore completely -> BLOCK AT N must still resolve on-demand via disk hash!
  snapshots.clear();
  const h0 = computeTag(goSrc);
  const blockRes = await applyPatch({
    cwd: root,
    patch: `[eval.go#${h0}]\nREPLACE BLOCK AT 14:\n+func Helper(v int) int {\n+\treturn v * 3\n+}`,
  });
  assert.equal(blockRes.details.status, "success");
  assert.match(blockRes.text, /Resolved REPLACE BLOCK AT 14 to original lines 14\.\.16/);
  assert.match(readFileSync(join(root, "eval.go"), "utf8"), /return v \* 3/);

  // 0 matches -> clean refusal listing available symbols
  const h1 = computeTag(readFileSync(join(root, "eval.go"), "utf8"));
  const notFound = await applyPatch({
    cwd: root,
    patch: `[eval.go#${h1}]\nREPLACE SYMBOL DoesNotExist:\n+func DoesNotExist() {}`,
  });
  assert.equal(notFound.details.status, "error");
  assert.match(notFound.text, /symbol_not_found/);
  assert.match(notFound.text, /Available symbols:/);
  assert.match(notFound.text, /Alpha\.Evaluate/);

  // >1 ambiguous matches -> clean refusal listing both candidates with exact start..end
  const ambig = await applyPatch({
    cwd: root,
    patch: `[eval.go#${h1}]\nREPLACE SYMBOL Evaluate:\n+func (a *Alpha) Evaluate(x int) int { return x }`,
  });
  assert.equal(ambig.details.status, "error");
  assert.match(ambig.text, /symbol_ambiguous/);
  assert.match(ambig.text, /Alpha\.Evaluate \(6\.\.8\)/);
  assert.match(ambig.text, /Beta\.Evaluate \(10\.\.12\)/);
  assert.match(ambig.text, /Use BLOCK AT 6 or REPLACE 6\.\.8/);

  // 1 unambiguous qualified match -> lands atomically!
  const qualRes = await applyPatch({
    cwd: root,
    patch: `[eval.go#${h1}]\nREPLACE SYMBOL Alpha.Evaluate:\n+func (a *Alpha) Evaluate(x int) int {\n+\treturn x + 100\n+}`,
  });
  assert.equal(qualRes.details.status, "success");
  assert.match(qualRes.text, /Resolved REPLACE SYMBOL Alpha\.Evaluate to original lines 6\.\.8/);
  assert.match(readFileSync(join(root, "eval.go"), "utf8"), /return x \+ 100/);

  // INSERT BEFORE SYMBOL & INSERT AFTER SYMBOL
  const h2 = computeTag(readFileSync(join(root, "eval.go"), "utf8"));
  const insRes = await applyPatch({
    cwd: root,
    patch: [
      `[eval.go#${h2}]`,
      "INSERT BEFORE SYMBOL Helper:",
      "+// Helper triples v.",
      "INSERT AFTER SYMBOL Helper:",
      "+func AfterHelper() int { return 0 }",
    ].join("\n"),
  });
  assert.equal(insRes.details.status, "success");
  const afterIns = readFileSync(join(root, "eval.go"), "utf8");
  assert.match(afterIns, /\/\/ Helper triples v\.\nfunc Helper/);
  assert.match(afterIns, /AfterHelper/);

  // Syntax regression via REPLACE SYMBOL -> refused atomically by Tree-sitter syntax guard!
  const h3 = computeTag(afterIns);
  const broken = await applyPatch({
    cwd: root,
    patch: `[eval.go#${h3}]\nREPLACE SYMBOL Beta.Evaluate:\n+func (b *Beta) Evaluate(x int) int {\n+\treturn x +`,
  });
  assert.equal(broken.details.status, "error");
  assert.match(broken.text, /syntax_regression_refused/);
  assert.equal(readFileSync(join(root, "eval.go"), "utf8"), afterIns, "disk must remain untouched on syntax refusal");

  // DELETE SYMBOL
  const delRes = await applyPatch({
    cwd: root,
    patch: `[eval.go#${h3}]\nDELETE SYMBOL Helper`,
  });
  assert.equal(delRes.details.status, "success");
  assert.doesNotMatch(readFileSync(join(root, "eval.go"), "utf8"), /func Helper\(/);

  // Verify parser handles all symbol operations cleanly
  const parsed = parsePatch(`[a.ts#12345678]\nINSERT BEFORE BLOCK AT 1:\n+// hdr\nDELETE SYMBOL oldFn:`);
  assert.equal(parsed.sections[0].hunks[0].kind, "block_insert_before");
  assert.equal(parsed.sections[0].hunks[1].kind, "symbol_delete");
});

test("V5.11.3b: non-blocking factual notes on committed migrations and generated files", async (t) => {
  const root = makeTempDir("v511-risk-notes-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  mkdirSync(join(root, "migrations"), { recursive: true });
  mkdirSync(join(root, "gen"), { recursive: true });

  const mig1 = "CREATE TABLE flags (id INT PRIMARY KEY);\n";
  const genSrc = "// Code generated by protoc-gen-go. DO NOT EDIT.\npackage gen\n\nconst Version = 1\n";
  writeFileSync(join(root, "migrations", "001_init.sql"), mig1);
  writeFileSync(join(root, "gen", "types.pb.go"), genSrc);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "initial"]);

  // Uncommitted new migration
  const mig2 = "ALTER TABLE flags ADD COLUMN enabled BOOLEAN;\n";
  writeFileSync(join(root, "migrations", "002_enabled.sql"), mig2);

  // 1. Editing committed migration -> lands cleanly + factual HEAD note
  const resCommitted = await applyPatch({
    cwd: root,
    patch: `[migrations/001_init.sql#${computeTag(mig1)}]\nREPLACE 1:\n+CREATE TABLE flags (id INT PRIMARY KEY, key TEXT);`,
  });
  assert.equal(resCommitted.details.status, "success");
  assert.match(
    resCommitted.text,
    /\[Note: migrations\/001_init\.sql already exists in HEAD; editing a committed migration in place will not re-run on already-upgraded databases — verify upgrade behavior from the prior schema\.\]/,
  );

  // 2. Editing uncommitted new migration -> lands cleanly with NO HEAD note
  const resNew = await applyPatch({
    cwd: root,
    patch: `[migrations/002_enabled.sql#${computeTag(mig2)}]\nREPLACE 1:\n+ALTER TABLE flags ADD COLUMN enabled BOOLEAN DEFAULT FALSE;`,
  });
  assert.equal(resNew.details.status, "success");
  assert.doesNotMatch(resNew.text, /already exists in HEAD/);

  // 3. Editing generated file -> lands cleanly + factual generated note
  const resGen = await applyPatch({
    cwd: root,
    patch: `[gen/types.pb.go#${computeTag(genSrc)}]\nREPLACE 4:\n+const Version = 2`,
  });
  assert.equal(resGen.details.status, "success");
  assert.match(
    resGen.text,
    /\[Note: gen\/types\.pb\.go is marked generated; hand edits may be overwritten on regeneration\.\]/,
  );
});

// ---------------------------------------------------------------------------
// 4. read full:true, generated auto-outline, [Boundary] context, & split importer scan
// ---------------------------------------------------------------------------
test("V5.11.4a: read full:true param and generated-file (>250L) auto-outline", async (t) => {
  const root = makeTempDir("v511-read-full-gen-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  assert.deepEqual(normalizeReadArgs({ path: "foo.ts", full: true }), { path: "foo.ts:full" });
  assert.deepEqual(normalizeReadArgs({ path: "foo.ts", full: false }), { path: "foo.ts" });

  // 450-line normal file -> bare read summarizes, full:true delivers complete numbered file
  const normal450 = Array.from({ length: 450 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n") + "\n";
  writeFileSync(join(root, "big.ts"), normal450);

  // 300-line generated file (<=400L, >250L) -> bare read auto-outlines with note; full:true delivers all 300 lines
  const genLines = [
    "// Code generated by protoc-gen-go. DO NOT EDIT.",
    "package api",
    "",
  ];
  for (let i = 1; i <= 60; i++) {
    genLines.push(`type Msg${i} struct {`);
    genLines.push(`\tId int64`);
    genLines.push(`\tName string`);
    genLines.push(`}`);
    genLines.push("");
  }
  const gen300 = `${genLines.join("\n")}\n`;
  assert.ok(gen300.split("\n").length > 250 && gen300.split("\n").length < 400);
  writeFileSync(join(root, "api.pb.go"), gen300);

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const readTool = pi.tool("read");
  const ctx = makeCtx(root, "v511-read-gen");

  const bareGen = await readTool.execute("r1", { path: "api.pb.go" }, undefined, undefined, ctx);
  assert.match(bareGen.content[0].text, /\[generated file — structural outline shown; pass full:true if needed\]/);
  assert.equal(bareGen.structuredContent.summarized, true);

  const fullGen = await readTool.execute("r2", { path: "api.pb.go", full: true }, undefined, undefined, ctx);
  assert.doesNotMatch(fullGen.content[0].text, /generated file — structural outline shown/);
  assert.equal(fullGen.structuredContent.full, true);
  assert.match(fullGen.content[0].text, /type Msg60 struct/);

  const fullBig = await readTool.execute("r3", { path: "big.ts", full: true }, undefined, undefined, ctx);
  assert.equal(fullBig.structuredContent.full, true);
  assert.match(fullBig.content[0].text, /450:export const v450 = 450;/);
});

test("V5.11.4b: [Boundary] surfaces Go struct embedders & owning architecture/contract docs once per boundary per session", async (t) => {
  invalidateEdgesCache();
  t.after(() => { invalidateEdgesCache(); snapshots.clear(); });

  const root = makeTempDir("v511-boundary-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "internal", "storage", "sql", "common"), { recursive: true });
  mkdirSync(join(root, "internal", "storage", "sql", "mysql"), { recursive: true });
  mkdirSync(join(root, "internal", "storage", "sql", "postgres"), { recursive: true });
  mkdirSync(join(root, "internal", "storage", "sql", "sqlite"), { recursive: true });
  mkdirSync(join(root, "ui", "src"), { recursive: true });

  writeFileSync(join(root, "go.mod"), "module example.com/flipt\n\ngo 1.22\n");
  writeFileSync(join(root, "README.md"), "# Root readme (should NOT appear as boundary doc)\n");
  writeFileSync(join(root, "ui", "ARCHITECTURE.md"), "# UI Architecture\n");
  writeFileSync(join(root, "ui", "package.json"), JSON.stringify({ name: "ui" }));
  writeFileSync(join(root, "ui", "src", "App.tsx"), "export function App() { return null; }\n");
  writeFileSync(join(root, "ui", "src", "Other.tsx"), "export function Other() { return null; }\n");

  writeFileSync(
    join(root, "internal", "storage", "sql", "common", "store.go"),
    "package common\n\ntype Store struct {\n\tDB string\n}\n",
  );
  writeFileSync(
    join(root, "internal", "storage", "sql", "common", "queries.go"),
    "package common\n\nfunc (s *Store) Ping() error { return nil }\n",
  );
  for (const drv of ["mysql", "postgres", "sqlite"]) {
    writeFileSync(
      join(root, "internal", "storage", "sql", drv, `${drv}.go`),
      `package ${drv}\n\nimport "example.com/flipt/internal/storage/sql/common"\n\ntype Store struct {\n\t*common.Store\n}\n`,
    );
  }

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const readTool = pi.tool("read");
  const ctx = makeCtx(root, "v511-boundary-sess");

  // Reading sql/common/store.go surfaces all 3 Go struct embedders in [Boundary]
  const rStore = await readTool.execute("b1", { path: "internal/storage/sql/common/store.go" }, undefined, undefined, ctx);
  assert.match(
    rStore.content[0].text,
    /\[Boundary\] embedded by: internal\/storage\/sql\/mysql\/mysql\.go, internal\/storage\/sql\/postgres\/postgres\.go, internal\/storage\/sql\/sqlite\/sqlite\.go/,
  );

  // Reading a second file in the same package boundary does NOT repeat [Boundary]
  const rQueries = await readTool.execute("b2", { path: "internal/storage/sql/common/queries.go" }, undefined, undefined, ctx);
  assert.doesNotMatch(rQueries.content[0].text, /\[Boundary\]/);

  // Reading ui/src/App.tsx surfaces ui/ARCHITECTURE.md (NOT root README.md), once per boundary!
  const rApp = await readTool.execute("b3", { path: "ui/src/App.tsx" }, undefined, undefined, ctx);
  assert.match(rApp.content[0].text, /\[Boundary\] boundary docs: ui\/ARCHITECTURE\.md/);
  assert.doesNotMatch(rApp.content[0].text, /README\.md/);

  const rOther = await readTool.execute("b4", { path: "ui/src/Other.tsx" }, undefined, undefined, ctx);
  assert.doesNotMatch(rOther.content[0].text, /\[Boundary\]/);
});

test("V5.11.4c: split importer scan policy prioritizes internal/cmd ahead of 400 examples/ files and reports scanned/capped honestly", async (t) => {
  invalidateEdgesCache();
  t.after(() => { invalidateEdgesCache(); snapshots.clear(); });

  const root = makeTempDir("v511-go-600-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "examples"), { recursive: true });
  mkdirSync(join(root, "internal", "cmd"), { recursive: true });
  mkdirSync(join(root, "internal", "server", "evaluation"), { recursive: true });
  mkdirSync(join(root, "internal", "misc"), { recursive: true });

  writeFileSync(join(root, "go.mod"), "module example.com/flipt\n\ngo 1.22\n");
  // 400 dummy files in examples/ (alphabetically before internal/!) + 200 files in internal/misc
  for (let i = 0; i < 400; i++) {
    writeFileSync(join(root, "examples", `ex_${String(i).padStart(3, "0")}.go`), `package examples\n\nfunc Ex${i}() int { return ${i} }\n`);
  }
  for (let i = 0; i < 200; i++) {
    writeFileSync(join(root, "internal", "misc", `m_${String(i).padStart(3, "0")}.go`), `package misc\n\nfunc M${i}() int { return ${i} }\n`);
  }
  writeFileSync(
    join(root, "internal", "server", "evaluation", "server.go"),
    "package evaluation\n\ntype Server struct{}\n\nfunc New() *Server { return &Server{} }\n",
  );
  writeFileSync(
    join(root, "internal", "cmd", "grpc.go"),
    `package cmd\n\nimport "example.com/flipt/internal/server/evaluation"\n\nfunc WireGRPC() *evaluation.Server {\n\treturn evaluation.New()\n}\n`,
  );

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const readTool = pi.tool("read");
  const refsTool = pi.tool("refs");
  const ctx = makeCtx(root, "v511-600-go");

  // 1. Ambient read first (runs with maxFiles: 400, deadlineMs: 25) — prioritizes internal/cmd ahead of examples/
  const rd = await readTool.execute("r-eval", { path: "internal/server/evaluation/server.go" }, undefined, undefined, ctx);
  assert.match(rd.content[0].text, /internal\/cmd\/grpc\.go/);

  // 2. Explicit refs runs with maxFiles: 2500, deadlineMs: 150 (never poisoned by capped ambient cache!)
  const rf = await refsTool.execute("refs-eval", { target: "internal/server/evaluation/server.go" }, undefined, undefined, ctx);
  assert.equal(rf.structuredContent.ok, true);
  assert.ok(
    rf.structuredContent.callers.items.some(item => item.path === "internal/cmd/grpc.go"),
    `expected internal/cmd/grpc.go in callers, got ${JSON.stringify(rf.structuredContent.callers)}`,
  );
  assert.equal(typeof rf.structuredContent.callers.scanned, "number");
  assert.ok(rf.structuredContent.callers.scanned >= 600, `expected scanned >= 600, got ${rf.structuredContent.callers.scanned}`);
  assert.equal(rf.structuredContent.callers.capped, false);
});

// ---------------------------------------------------------------------------
// 5. Deterministic Composition-Seam Digest: diff({ view: "seams" }) + verify.seamDigest
// ---------------------------------------------------------------------------
test("V5.11.5: diff({ view: 'seams' }) & verify.seamDigest catch unwired exports, shadow doubles, sibling drivers, auth/composition siblings, mutated migrations, contract twins, and subsystem docs in <500ms", async (t) => {
  const root = makeTempDir("v511-seams-digest-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  for (const dir of [
    "api",
    "migrations",
    "internal/cmd",
    "internal/ratelimit",
    "internal/server/authn",
    "internal/server/evaluation",
    "internal/backend",
    "internal/storage/sql/common",
    "internal/storage/sql/mysql",
    "internal/storage/sql/postgres",
    "internal/storage/sql/sqlite",
    "ui/src",
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }

  // Base commit files
  writeFileSync(join(root, "go.mod"), "module example.com/flipt\n\ngo 1.22\n");
  writeFileSync(join(root, "api", "eval.proto"), "syntax = \"proto3\";\nmessage EvalRequest { string flag = 1; }\n");
  writeFileSync(join(root, "api", "eval.pb.go"), "// Code generated by protoc-gen-go. DO NOT EDIT.\n// source: api/eval.proto\npackage api\ntype EvalRequest struct { Flag string }\n");
  writeFileSync(join(root, "migrations", "001_init.sql"), "CREATE TABLE flags (id INT PRIMARY KEY);\n");
  writeFileSync(join(root, "ui", "ARCHITECTURE.md"), "# UI Architecture\n");
  writeFileSync(join(root, "internal", "server", "README.md"), "# Server Subsystem\n");

  writeFileSync(
    join(root, "internal", "backend", "backend.go"),
    "package backend\n\ntype Backend interface {\n\tEvaluateFlag(key string) bool\n\tListFlags() []string\n}\n",
  );
  writeFileSync(
    join(root, "internal", "backend", "local.go"),
    "package backend\n\ntype LocalBackend struct{}\nfunc (l *LocalBackend) EvaluateFlag(key string) bool { return true }\nfunc (l *LocalBackend) ListFlags() []string { return nil }\n",
  );
  writeFileSync(
    join(root, "internal", "backend", "local_test.go"),
    "package backend\nimport \"testing\"\nfunc TestLocal(t *testing.T) {}\n",
  );
  writeFileSync(
    join(root, "internal", "backend", "grpc_backend.go"),
    "package backend\n\ntype GRPCBackend struct{}\nfunc (g *GRPCBackend) EvaluateFlag(key string) bool { return false }\nfunc (g *GRPCBackend) ListFlags() []string { return nil }\n",
  );

  writeFileSync(
    join(root, "internal", "storage", "sql", "common", "store.go"),
    "package common\n\ntype Store struct { DSN string }\n",
  );
  for (const drv of ["mysql", "postgres", "sqlite"]) {
    writeFileSync(
      join(root, "internal", "storage", "sql", drv, `${drv}.go`),
      `package ${drv}\nimport "example.com/flipt/internal/storage/sql/common"\ntype Store struct {\n\t*common.Store\n}\n`,
    );
  }

  writeFileSync(
    join(root, "internal", "server", "evaluation", "server.go"),
    "package evaluation\n\ntype Server struct{}\nfunc (s *Server) Evaluate(flag string) bool { return true }\n",
  );
  writeFileSync(
    join(root, "internal", "server", "authn", "token.go"),
    "package authn\nfunc VerifyToken(tok string) bool { return tok != \"\" }\n",
  );
  writeFileSync(
    join(root, "internal", "server", "authn", "cors.go"),
    "package authn\nfunc AllowOrigin(origin string) bool { return true }\n",
  );
  writeFileSync(
    join(root, "internal", "cmd", "grpc.go"),
    "package cmd\nimport \"example.com/flipt/internal/server/evaluation\"\nfunc BootGRPC(s *evaluation.Server) bool { return s.Evaluate(\"a\") }\n",
  );
  writeFileSync(
    join(root, "internal", "cmd", "http.go"),
    "package cmd\nfunc BootHTTP() {}\n",
  );
  writeFileSync(
    join(root, "ui", "src", "cache.ts"),
    "export interface CacheStore { get(k: string): string | undefined; }\nexport class MemoryCacheStore implements CacheStore { get(k: string) { return k; } }\nexport class RedisCacheStore implements CacheStore { get(k: string) { return undefined; } }\n",
  );
  writeFileSync(join(root, "ui", "src", "cache.test.ts"), "import { MemoryCacheStore } from './cache.ts';\nnew MemoryCacheStore();\n");

  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  const baseSha = git(root, ["rev-parse", "--short", "HEAD"]).trim();

  // Feature commit introducing every seam class!
  // 1. Unwired production exports: WatchNamespace (tested only) & NewTokenBucketRateLimiter (tested only)
  writeFileSync(
    join(root, "internal", "server", "evaluation", "server.go"),
    [
      "package evaluation",
      "",
      "type Server struct{}",
      "func (s *Server) Evaluate(flag string) bool { return flag != \"\" }",
      "func (s *Server) WatchNamespace(ns string) error {",
      "\treturn nil",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal", "server", "evaluation", "server_test.go"),
    "package evaluation\nimport \"testing\"\nfunc TestWatch(t *testing.T) { s := &Server{}; _ = s.WatchNamespace(\"default\") }\n",
  );
  writeFileSync(
    join(root, "internal", "ratelimit", "limiter.go"),
    "package ratelimit\n\ntype TokenBucketRateLimiter struct { Rate int }\nfunc NewTokenBucketRateLimiter(rate int) *TokenBucketRateLimiter {\n\treturn &TokenBucketRateLimiter{Rate: rate}\n}\n",
  );
  writeFileSync(
    join(root, "internal", "ratelimit", "limiter_test.go"),
    "package ratelimit\nimport \"testing\"\nfunc TestLimiter(t *testing.T) { _ = NewTokenBucketRateLimiter(10) }\n",
  );

  // 2. Shadow-double / sibling driver: modify LocalBackend + local_test.go (leave GRPCBackend untouched),
  //    modify sqlite.go without test (leave mysql.go & postgres.go untouched), modify common/store.go
  writeFileSync(
    join(root, "internal", "backend", "local.go"),
    "package backend\n\ntype LocalBackend struct{}\nfunc (l *LocalBackend) EvaluateFlag(key string) bool { return key != \"\" }\nfunc (l *LocalBackend) ListFlags() []string { return []string{\"a\"} }\n",
  );
  writeFileSync(
    join(root, "internal", "backend", "local_test.go"),
    "package backend\nimport \"testing\"\nfunc TestLocal(t *testing.T) { _ = (&LocalBackend{}).EvaluateFlag(\"x\") }\n",
  );
  writeFileSync(
    join(root, "internal", "storage", "sql", "sqlite", "sqlite.go"),
    "package sqlite\nimport \"example.com/flipt/internal/storage/sql/common\"\ntype Store struct {\n\t*common.Store\n\tMode string\n}\n",
  );

  // 3. Composition/auth touch: edit authn/token.go (cors.go untouched), cmd/grpc.go imports evaluation (http.go untouched)
  writeFileSync(
    join(root, "internal", "server", "authn", "token.go"),
    "package authn\nfunc VerifyToken(tok string) bool { return len(tok) > 3 }\n",
  );

  // 4. Schema & migration seams: mutate committed 001_init.sql, add new 002_watch.sql, edit eval.proto (leave eval.pb.go untouched)
  writeFileSync(join(root, "migrations", "001_init.sql"), "CREATE TABLE flags (id INT PRIMARY KEY, ns TEXT);\n");
  writeFileSync(join(root, "migrations", "002_watch.sql"), "CREATE TABLE watches (id INT PRIMARY KEY);\n");
  writeFileSync(join(root, "api", "eval.proto"), "syntax = \"proto3\";\nmessage EvalRequest { string flag = 1; string namespace = 2; }\n");

  // 5. Subsystem docs: update internal/server/README.md, leave ui/ARCHITECTURE.md untouched while modifying ui/src/cache.ts
  writeFileSync(join(root, "internal", "server", "README.md"), "# Server Subsystem\nUpdated.\n");
  writeFileSync(
    join(root, "ui", "src", "cache.ts"),
    "export interface CacheStore { get(k: string): string | undefined; }\nexport class MemoryCacheStore implements CacheStore { get(k: string) { return k.trim(); } }\nexport class RedisCacheStore implements CacheStore { get(k: string) { return undefined; } }\n",
  );

  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "feature"]);

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const diffTool = pi.tool("diff");
  const ctx = makeCtx(root, "v511-seams");

  const range = `${baseSha}..HEAD`;
  const res = await diffTool.execute("d-seams", { view: "seams", source: range }, undefined, undefined, ctx);
  assert.equal(res.structuredContent.ok, true);
  assert.equal(res.structuredContent.view, "seams");

  const seams = res.structuredContent.seams;
  assert.ok(seams.elapsedMs < 500, `seam digest should be <500ms, got ${seams.elapsedMs}ms`);

  // 1. Exported surface catches WatchNamespace & NewTokenBucketRateLimiter as unwired in prod, while Evaluate IS wired in prod!
  const watchExp = seams.exportedSurface.find(e => e.symbol === "Server.WatchNamespace");
  assert.ok(watchExp, `expected Server.WatchNamespace in ${JSON.stringify(seams.exportedSurface)}`);
  assert.equal(watchExp.prodCallers, 0);
  assert.equal(watchExp.testCallers, 1);
  assert.equal(watchExp.unwiredInProd, true);

  const rlExp = seams.exportedSurface.find(e => e.symbol === "NewTokenBucketRateLimiter");
  assert.ok(rlExp, "expected NewTokenBucketRateLimiter in exportedSurface");
  assert.equal(rlExp.prodCallers, 0);
  assert.equal(rlExp.testCallers, 1);
  assert.equal(rlExp.unwiredInProd, true);

  const evalExp = seams.exportedSurface.find(e => e.symbol === "Server.Evaluate");
  assert.ok(evalExp, "expected Server.Evaluate in exportedSurface");
  assert.ok(evalExp.prodCallers >= 1, "Evaluate is called by internal/cmd/grpc.go");
  assert.equal(evalExp.unwiredInProd, false);

  // 2. Parallel implementations matrix catches Backend (LocalBackend vs GRPCBackend) + common.Store (sqlite vs mysql/postgres)
  const backendGroup = seams.parallelImplementations.find(g => g.abstraction === "Backend");
  assert.ok(backendGroup, `expected Backend matrix in ${JSON.stringify(seams.parallelImplementations)}`);
  assert.equal(backendGroup.implementers.find(i => i.name === "LocalBackend")?.status, "modified+tested");
  assert.equal(backendGroup.implementers.find(i => i.name === "GRPCBackend")?.status, "untouched");

  const storeGroup = seams.parallelImplementations.find(g => g.abstraction === "common.Store");
  assert.ok(storeGroup, `expected common.Store embedder matrix in ${JSON.stringify(seams.parallelImplementations)}`);
  assert.equal(storeGroup.implementers.find(i => i.path.endsWith("sqlite.go"))?.status, "modified-untested");
  assert.equal(storeGroup.implementers.find(i => i.path.endsWith("mysql.go"))?.status, "untouched");
  assert.equal(storeGroup.implementers.find(i => i.path.endsWith("postgres.go"))?.status, "untouched");

  // 3. Composition & auth touches
  assert.ok(seams.compositionAndAuthTouches.touched.includes("internal/server/authn/token.go"));
  assert.ok(seams.compositionAndAuthTouches.importingTouched.includes("internal/cmd/grpc.go"));
  const authDir = seams.compositionAndAuthTouches.siblingDirs.find(d => d.dir === "internal/server/authn");
  assert.ok(authDir?.touched.includes("internal/server/authn/token.go"));
  assert.ok(authDir?.untouched.includes("internal/server/authn/cors.go"));

  // 4. Schema & migration seams
  assert.equal(seams.schemaAndMigrationSeams.migrations.find(m => m.path === "migrations/001_init.sql")?.status, "modified_committed");
  assert.equal(seams.schemaAndMigrationSeams.migrations.find(m => m.path === "migrations/002_watch.sql")?.status, "added_new");
  const protoTwin = seams.schemaAndMigrationSeams.contractTwins.find(c => c.source === "api/eval.proto");
  assert.ok(protoTwin, "expected api/eval.proto contract twin group");
  assert.equal(protoTwin.twins.find(tw => tw.path === "api/eval.pb.go")?.status, "untouched");

  // 5. Subsystem docs
  assert.equal(seams.subsystemDocs.find(d => d.path === "ui/ARCHITECTURE.md")?.status, "untouched");
  assert.equal(seams.subsystemDocs.find(d => d.path === "internal/server/README.md")?.status, "updated");

  // "seam" alias works identically
  const aliasRes = await diffTool.execute("d-seam-alias", { view: "seam", source: range }, undefined, undefined, ctx);
  assert.equal(aliasRes.structuredContent.ok, true);
  assert.equal(aliasRes.structuredContent.view, "seams");

  // codemodeBridge exposes verify.seamDigest
  const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
  assert.equal(typeof bridge?.get("verify.seamDigest"), "function");
  const bridgeRes = await bridge.get("verify.seamDigest")({ root, source: range }, ctx);
  assert.equal(bridgeRes.ok, true);
  assert.ok(bridgeRes.seams.exportedSurface.some(e => e.symbol === "Server.WatchNamespace" && e.unwiredInProd));

  // Direct computeSeamDigest API works cleanly too
  const directRes = await computeSeamDigest({ root, source: range });
  assert.equal(directRes.ok, true);
  assert.equal(directRes.complete, true);
  assert.match(directRes.text, /coverage=complete/);
  assert.match(directRes.text, /\[0 prod callers found\]/);
  assert.doesNotMatch(directRes.text, /\[UNWIRED IN PRODUCTION\]/);
  assert.match(directRes.text, /\[COMMITTED MIGRATION MODIFIED IN PLACE\]/);
});

// ---------------------------------------------------------------------------
// 6. V5.11.6: Seam digest edge-case hardening (untracked uncommitted Go files,
//    external _test pkg callers, .cache filtering, multi-commit migration edits,
//    untouched sibling migration dialect dirs, & multi-file Go receiver embedders)
// ---------------------------------------------------------------------------
test("V5.11.6: seam digest handles uncommitted untracked Go files, external _test pkg callers, .cache filtering, gateway siblings, multi-commit migrations & dialect parity", async (t) => {
  const root = makeTempDir("v511-seams-hardening-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  for (const dir of [
    "config/migrations/sqlite3",
    "config/migrations/mysql",
    "config/migrations/postgres",
    "internal/cmd",
    "internal/gateway",
    "internal/storage/sql/common",
    "internal/storage/sql/mysql",
    "internal/storage/sql/postgres",
    "internal/storage/sql/sqlite",
    "rpc/flipt",
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }

  writeFileSync(join(root, "go.mod"), "module example.com/flipt\n\ngo 1.22\n");
  writeFileSync(join(root, "config/migrations/sqlite3/0_init.up.sql"), "CREATE TABLE flags (id INT);\n");
  writeFileSync(join(root, "config/migrations/mysql/0_init.up.sql"), "CREATE TABLE flags (id INT);\n");
  writeFileSync(join(root, "config/migrations/postgres/0_init.up.sql"), "CREATE TABLE flags (id INT);\n");
  writeFileSync(join(root, "internal/cmd/http.go"), "package cmd\n\ntype HTTPServer struct{}\nfunc NewHTTPServer() *HTTPServer { return &HTTPServer{} }\n");
  writeFileSync(join(root, "internal/gateway/gateway.go"), "package gateway\n\nfunc MountGateway() {}\n");
  writeFileSync(join(root, "internal/storage/sql/common/storage.go"), "package common\n\ntype Store struct{}\nfunc (s *Store) Ping() error { return nil }\n");
  for (const drv of ["mysql", "postgres", "sqlite"]) {
    writeFileSync(
      join(root, "internal/storage/sql", drv, `${drv}.go`),
      `package ${drv}\nimport "example.com/flipt/internal/storage/sql/common"\ntype Store struct {\n\t*common.Store\n}\n`,
    );
  }
  // Generated protobuf twin should NEVER spam Parallel Implementations
  writeFileSync(
    join(root, "rpc/flipt/flipt.pb.go"),
    "// Code generated by protoc-gen-go. DO NOT EDIT.\npackage flipt\ntype FakeClient struct{}\nfunc (f *FakeClient) EvaluateFlag() bool { return false }\n",
  );

  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  const baseSha = git(root, ["rev-parse", "--short", "HEAD"]).trim();

  // Commit 1: add sqlite3 migration + common/policy.go receiver method (without touching sqlite.go)
  writeFileSync(join(root, "config/migrations/sqlite3/12_flag_policies.up.sql"), "CREATE TABLE flag_policies (id INT);\n");
  writeFileSync(join(root, "internal/storage/sql/common/policy.go"), "package common\n\nfunc (s *Store) GetPolicy() string { return \"\" }\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "cp1"]);

  // Commit 2: modify 12_flag_policies.up.sql in place
  writeFileSync(join(root, "config/migrations/sqlite3/12_flag_policies.up.sql"), "CREATE TABLE flag_policies (id INT, salt TEXT);\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "cp2"]);

  // A. Check range base..HEAD: catches multi-commit in-place migration edit, untouched sibling dialect dirs,
  //    and common.Store embedders triggered solely by sibling receiver file common/policy.go!
  const rangeRes = await computeSeamDigest({ root, source: `${baseSha}..HEAD` });
  assert.equal(rangeRes.ok, true);
  const mig = rangeRes.seams.schemaAndMigrationSeams.migrations.find(m => m.path === "config/migrations/sqlite3/12_flag_policies.up.sql");
  assert.ok(mig, "expected sqlite3 migration entry");
  assert.equal(mig.status, "modified_committed");
  assert.equal(mig.commitsInRange, 2);
  assert.deepEqual(mig.untouchedSiblingDirs, ["config/migrations/mysql", "config/migrations/postgres"]);
  assert.match(rangeRes.text, /COMMITTED MIGRATION MODIFIED IN PLACE across 2 commits/);
  assert.match(rangeRes.text, /untouched sibling dirs: config\/migrations\/mysql, config\/migrations\/postgres/);

  const commonStoreGroup = rangeRes.seams.parallelImplementations.find(g => g.abstraction === "common.Store");
  assert.ok(commonStoreGroup, "expected common.Store embedders even when only sibling file common/policy.go changed");
  assert.ok(commonStoreGroup.implementers.some(i => i.path === "internal/storage/sql/mysql/mysql.go" && i.status === "untouched"));
  assert.ok(commonStoreGroup.implementers.some(i => i.path === "internal/storage/sql/postgres/postgres.go" && i.status === "untouched"));

  // B. Now create UNTRACKED files in working tree (plus .cache/web noise) and run uncommitted seams!
  mkdirSync(join(root, ".cache/web"), { recursive: true });
  mkdirSync(join(root, "internal/server/ofrep"), { recursive: true });
  writeFileSync(join(root, ".cache/web/cached_page.md"), "# cached doc\n");
  writeFileSync(
    join(root, "internal/server/ofrep/backend.go"),
    [
      "package ofrep",
      "",
      "type Backend interface {",
      "\tEvaluateFlag() bool",
      "}",
      "type LocalBackend struct{}",
      "func NewLocalBackend() *LocalBackend { return &LocalBackend{} }",
      "func (b *LocalBackend) EvaluateFlag() bool { return true }",
      "type GRPCBackend struct{}",
      "func NewGRPCBackend() *GRPCBackend { return &GRPCBackend{} }",
      "func (g *GRPCBackend) EvaluateFlag() bool { return false }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/server/ofrep/sse.go"),
    [
      "package ofrep",
      "",
      "type SSEBroker struct{}",
      "func (b *SSEBroker) PublishRefetch(ns string) {}",
      "func (b *SSEBroker) WatchNamespace(ns string) {}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/server/ofrep/ratelimit.go"),
    [
      "package ofrep",
      "",
      "type TokenBucketRateLimiter struct{}",
      "func NewTokenBucketRateLimiter() *TokenBucketRateLimiter { return &TokenBucketRateLimiter{} }",
      "",
    ].join("\n"),
  );
  // External Go black-box test package in the SAME directory importing package via module path!
  writeFileSync(
    join(root, "internal/server/ofrep/ofrep_test.go"),
    [
      "package ofrep_test",
      "",
      'import "example.com/flipt/internal/server/ofrep"',
      'import "testing"',
      "",
      "func TestOFREP(t *testing.T) {",
      "\t_ = ofrep.NewTokenBucketRateLimiter()",
      "\t_ = ofrep.NewLocalBackend()",
      "\tb := &ofrep.SSEBroker{}",
      '\tb.WatchNamespace("default")',
      '\tb.PublishRefetch("default")',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/gateway/ofrep.go"),
    [
      "package gateway",
      "",
      'import "example.com/flipt/internal/server/ofrep"',
      "",
      "func NewOFREPHandler() *ofrep.GRPCBackend { return ofrep.NewGRPCBackend() }",
      "",
    ].join("\n"),
  );

  const uncRes = await computeSeamDigest({ root, source: "uncommitted" });
  assert.equal(uncRes.ok, true);
  // .cache/web/cached_page.md must be excluded from changed & untrackedFiles!
  assert.ok(!uncRes.changed.some(p => p.startsWith(".cache/")), `expected .cache filtered, got ${JSON.stringify(uncRes.changed)}`);
  // Untracked Go files must be analyzed!
  const watchItem = uncRes.seams.exportedSurface.find(e => e.symbol === "SSEBroker.WatchNamespace");
  assert.ok(watchItem, "expected untracked SSEBroker.WatchNamespace");
  assert.equal(watchItem.prodCallers, 0);
  assert.equal(watchItem.testCallers, 1);
  assert.equal(watchItem.unwiredInProd, true);

  const pubItem = uncRes.seams.exportedSurface.find(e => e.symbol === "SSEBroker.PublishRefetch");
  assert.ok(pubItem, "expected untracked SSEBroker.PublishRefetch");
  assert.equal(pubItem.prodCallers, 0);
  assert.equal(pubItem.testCallers, 1);

  const rlItem = uncRes.seams.exportedSurface.find(e => e.symbol === "NewTokenBucketRateLimiter");
  assert.ok(rlItem, "expected untracked NewTokenBucketRateLimiter");
  assert.equal(rlItem.prodCallers, 0);
  assert.equal(rlItem.testCallers, 1, "external package ofrep_test in same dir must be counted in testCallers");

  const grpcCtor = uncRes.seams.exportedSurface.find(e => e.symbol === "NewGRPCBackend");
  assert.ok(grpcCtor, "expected NewGRPCBackend");
  assert.equal(grpcCtor.prodCallers, 1);
  assert.equal(grpcCtor.unwiredInProd, false);

  // Backend matrix shows GRPCBackend + LocalBackend and excludes generated rpc/flipt/flipt.pb.go FakeClient!
  const backendMat = uncRes.seams.parallelImplementations.find(g => g.abstraction === "Backend");
  assert.ok(backendMat, "expected Backend parallel implementation matrix");
  assert.ok(backendMat.implementers.some(i => i.name === "LocalBackend"));
  assert.ok(backendMat.implementers.some(i => i.name === "GRPCBackend"));
  assert.ok(!backendMat.implementers.some(i => i.name === "FakeClient"), "generated .pb.go must not appear as parallel implementer");

  // Gateway seam catches internal/gateway/ofrep.go + untouched sibling internal/gateway/gateway.go
  assert.ok(uncRes.seams.compositionAndAuthTouches.touched.includes("internal/gateway/ofrep.go"));
  const gwDir = uncRes.seams.compositionAndAuthTouches.siblingDirs.find(d => d.dir === "internal/gateway");
  assert.ok(gwDir?.touched.includes("internal/gateway/ofrep.go"));
  assert.ok(gwDir?.untouched.includes("internal/gateway/gateway.go"));
});

// ---------------------------------------------------------------------------
// 7. V5.11.7: Regression tests for all 6 hungerg-verified blockers
// ---------------------------------------------------------------------------
test("V5.11.7 Blocker 1: SYMBOL fallback masks template literals, strings, and comments 1:1 and never mutates inside them", async (t) => {
  const root = makeTempDir("v511-b1-symbol-mask-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  const tsSrc = [
    "const tmpl = `",
    "function ghost() {}",
    "`;",
    "/*",
    "function commentGhost() {}",
    "*/",
    "// function lineCommentGhost() {}",
    'export function realFn() { return "{"; }',
    "",
  ].join("\n");
  writeFileSync(join(root, "mask.ts"), tsSrc);

  // Template literal fake declaration must fail cleanly with symbol_not_found and untouched disk bytes
  const h0 = computeTag(tsSrc);
  const ghostRes = await applyPatch({
    cwd: root,
    patch: `[mask.ts#${h0}]\nREPLACE SYMBOL ghost:\n+function mutated() {}`,
  });
  assert.equal(ghostRes.details.status, "error");
  assert.match(ghostRes.text, /symbol_not_found/);
  assert.equal(readFileSync(join(root, "mask.ts"), "utf8"), tsSrc, "disk must stay untouched when ghost is inside template literal");

  // Block comment fake declaration must also fail cleanly
  const commentRes = await applyPatch({
    cwd: root,
    patch: `[mask.ts#${h0}]\nREPLACE SYMBOL commentGhost:\n+function mutated() {}`,
  });
  assert.equal(commentRes.details.status, "error");
  assert.match(commentRes.text, /symbol_not_found/);
  assert.equal(readFileSync(join(root, "mask.ts"), "utf8"), tsSrc);

  // Real single-line declaration (even containing "{" inside a string literal) still resolves & edits cleanly
  const realRes = await applyPatch({
    cwd: root,
    patch: `[mask.ts#${h0}]\nREPLACE SYMBOL realFn:\n+export function realFn() { return "ok"; }`,
  });
  assert.equal(realRes.details.status, "success");
  assert.match(readFileSync(join(root, "mask.ts"), "utf8"), /return "ok";/);

  // Go raw backtick string must also never invent a fake symbol
  const goSrc = [
    "package p",
    "const raw = `",
    "func GhostGo() {}",
    "`",
    "",
  ].join("\n");
  writeFileSync(join(root, "raw.go"), goSrc);
  const goRes = await applyPatch({
    cwd: root,
    patch: `[raw.go#${computeTag(goSrc)}]\nREPLACE SYMBOL GhostGo:\n+func Mutated() {}`,
  });
  assert.equal(goRes.details.status, "error");
  assert.match(goRes.text, /symbol_not_found/);
  assert.equal(readFileSync(join(root, "raw.go"), "utf8"), goSrc);
});

test("V5.11.7 Blocker 4: diff({ view: 'seams', source: 'staged' }) inspects ONLY staged index bytes, never unstaged working-tree edits", async (t) => {
  const root = makeTempDir("v511-b4-staged-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/svc.ts"), "export function baseFn() { return 0; }\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  // Stage stagedFn into the Git index
  writeFileSync(
    join(root, "src/svc.ts"),
    "export function baseFn() { return 0; }\nexport function stagedFn() { return 1; }\n",
  );
  git(root, ["add", "src/svc.ts"]);

  // Now overwrite working tree with unstagedFn (NOT staged!)
  writeFileSync(
    join(root, "src/svc.ts"),
    "export function baseFn() { return 0; }\nexport function stagedFn() { return 1; }\nexport function unstagedFn() { return 2; }\n",
  );
  writeFileSync(join(root, "src/unstaged_only.ts"), "export function completelyUnstaged() { return 3; }\n");

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const diffTool = pi.tool("diff");
  const ctx = makeCtx(root, "v511-b4-staged-sess");

  const res = await diffTool.execute("d-staged", { view: "seams", source: "staged" }, undefined, undefined, ctx);
  assert.equal(res.structuredContent.ok, true);
  assert.equal(res.structuredContent.complete, true);
  const symbols = res.structuredContent.seams.exportedSurface.map(s => s.symbol);
  assert.ok(symbols.includes("stagedFn"), `expected stagedFn in staged seams, got ${JSON.stringify(symbols)}`);
  assert.ok(!symbols.includes("unstagedFn"), `staged seams must NOT read unstaged working-tree unstagedFn, got ${JSON.stringify(symbols)}`);
  assert.ok(!symbols.includes("completelyUnstaged"), `staged seams must NOT include unstaged file symbols, got ${JSON.stringify(symbols)}`);
  assert.doesNotMatch(res.content[0].text, /unstagedFn/);
});

test("V5.11.7 Blocker 5: seam digest bounds traversal, honors AbortSignal, reports coverage=partial(scanned=N), and never overclaims unwired on partial scans", async (t) => {
  const root = makeTempDir("v511-b5-partial-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  mkdirSync(join(root, "src/a"), { recursive: true });
  mkdirSync(join(root, "src/b"), { recursive: true });
  mkdirSync(join(root, "src/c"), { recursive: true });
  writeFileSync(join(root, "src/a/one.ts"), "export function one() { return 1; }\n");
  writeFileSync(join(root, "src/b/two.ts"), "export function two() { return 2; }\n");
  writeFileSync(join(root, "src/c/three.ts"), "export function three() { return 3; }\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  writeFileSync(join(root, "src/a/one.ts"), "export function one() { return 1; }\nexport function newlyAdded() { return 42; }\n");

  // 1. Capped directory/file walk reports complete=false, coverage=partial(scanned=N), and honest 0-caller wording
  const cappedRes = await computeSeamDigest({ root, source: "uncommitted", maxFiles: 1, maxDirs: 1 });
  assert.equal(cappedRes.ok, true);
  assert.equal(cappedRes.complete, false);
  assert.equal(cappedRes.seams.complete, false);
  assert.equal(cappedRes.seams.capped, true);
  assert.equal(typeof cappedRes.seams.scanned, "number");
  assert.match(cappedRes.text, /coverage=partial\(scanned=\d+\)/);
  assert.match(cappedRes.text, /\[0 callers in scanned subset \(partial scan\)\]/);
  assert.doesNotMatch(cappedRes.text, /\[UNWIRED IN PRODUCTION\]/);
  assert.doesNotMatch(cappedRes.text, /\[0 prod callers found\]/);
  const newly = cappedRes.seams.exportedSurface.find(s => s.symbol === "newlyAdded");
  assert.ok(newly);
  assert.equal(newly.unwiredInProd, false, "partial scan must not assert unwiredInProd=true");

  // 2. AbortSignal through diff tool marks structuredContent.complete = false
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const diffTool = pi.tool("diff");
  const ctx = makeCtx(root, "v511-b5-abort-sess");
  const ac = new AbortController();
  ac.abort();
  const abortedRes = await diffTool.execute("d-abort", { view: "seams", source: "uncommitted" }, ac.signal, undefined, ctx);
  assert.equal(abortedRes.structuredContent.ok, true);
  assert.equal(abortedRes.structuredContent.complete, false);
  assert.equal(abortedRes.structuredContent.seams.timedOut, true);
  assert.equal(abortedRes.structuredContent.seams.complete, false);
  assert.match(abortedRes.content[0].text, /coverage=partial\(scanned=\d+\)/);
});

test("V5.11.7 Blocker 6: masked caller scanning, import-gated non-Go callers (TS/Py/Rust), module-scoped TS interfaces, and arity-checked Go interfaces", async (t) => {
  const root = makeTempDir("v511-b6-semantic-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  for (const dir of [
    "pkg-a/src",
    "pkg-b/src",
    "py_a",
    "py_b",
    "rs_crate/src",
    "go_mod",
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }

  writeFileSync(join(root, "pkg-a/package.json"), JSON.stringify({ name: "@ws/pkg-a" }));
  writeFileSync(join(root, "pkg-b/package.json"), JSON.stringify({ name: "@ws/pkg-b" }));
  writeFileSync(join(root, "pkg-a/src/helper.ts"), "export function computeTax() { return 1; }\nexport function commentOnlyTarget() { return 2; }\n");
  writeFileSync(join(root, "pkg-a/src/index.ts"), 'export { computeTax } from "./helper.ts";\n');
  writeFileSync(join(root, "pkg-a/src/consumer.ts"), 'import { computeTax } from "./index.ts";\nexport const v = computeTax();\n');
  // Candidate importing helper.ts but mentioning commentOnlyTarget ONLY inside comments and strings!
  writeFileSync(
    join(root, "pkg-a/src/noise.ts"),
    [
      'import { computeTax, commentOnlyTarget } from "./helper.ts";',
      "// commentOnlyTarget()",
      "/* commentOnlyTarget() */",
      'const s1 = "commentOnlyTarget()";',
      "const s2 = `commentOnlyTarget()`;",
      "export const t = `${computeTax()}`;",
      "",
    ].join("\n"),
  );
  // Unrelated package with same symbol name computeTax and same interface name Store!
  writeFileSync(join(root, "pkg-b/src/helper.ts"), "export function computeTax() { return 99; }\n");
  writeFileSync(join(root, "pkg-b/src/checkout.ts"), 'import { computeTax } from "./helper.ts";\nexport const other = computeTax();\n');
  writeFileSync(join(root, "pkg-a/src/store.ts"), "export interface Store { get(): string; }\nexport class AlphaStore implements Store { get() { return 'a'; } }\nexport class BetaStore implements Store { get() { return 'b'; } }\n");
  writeFileSync(join(root, "pkg-b/src/store.ts"), "export interface Store { get(): string; }\nexport class UnrelatedBStore implements Store { get() { return 'b'; } }\n");

  // Python import gating
  writeFileSync(join(root, "py_a/__init__.py"), "");
  writeFileSync(join(root, "py_a/util.py"), "def run_job():\n    return 1\n");
  writeFileSync(join(root, "py_a/runner.py"), "from .util import run_job\nx = run_job()\n");
  writeFileSync(join(root, "py_b/other.py"), "def local():\n    return run_job()\n");

  // Rust import gating
  writeFileSync(join(root, "rs_crate/src/alpha.rs"), "pub fn compute_rs() -> i32 { 1 }\n");
  writeFileSync(join(root, "rs_crate/src/caller.rs"), "use crate::alpha::compute_rs;\nfn main() { compute_rs(); }\n");
  writeFileSync(join(root, "rs_crate/src/unrelated.rs"), "fn other() { compute_rs(); }\n");

  // Go interface arity check
  writeFileSync(join(root, "go.mod"), "module example.com/b6\n\ngo 1.22\n");
  writeFileSync(
    join(root, "go_mod/runner.go"),
    [
      "package gomod",
      "type Runner interface {",
      "\tExecute(ctx string, id int) error",
      "}",
      "type GoodRunner struct{}",
      "func (g *GoodRunner) Execute(ctx string, id int) error { return nil }",
      "type SecondRunner struct{}",
      "func (s *SecondRunner) Execute(ctx string, id int) error { return nil }",
      "type WrongArityRunner struct{}",
      "func (w *WrongArityRunner) Execute() error { return nil }",
      "",
    ].join("\n"),
  );

  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  // Modify targets across TS, Python, Rust, and Go
  writeFileSync(join(root, "pkg-a/src/helper.ts"), "export function computeTax() { return 10; }\nexport function commentOnlyTarget() { return 20; }\n");
  writeFileSync(join(root, "pkg-a/src/store.ts"), "export interface Store { get(): string; }\nexport class AlphaStore implements Store { get() { return 'a2'; } }\nexport class BetaStore implements Store { get() { return 'b'; } }\n");
  writeFileSync(join(root, "py_a/util.py"), "def run_job():\n    return 2\n");
  writeFileSync(join(root, "rs_crate/src/alpha.rs"), "pub fn compute_rs() -> i32 { 2 }\n");
  writeFileSync(
    join(root, "go_mod/runner.go"),
    [
      "package gomod",
      "type Runner interface {",
      "\tExecute(ctx string, id int) error",
      "}",
      "type GoodRunner struct{}",
      "func (g *GoodRunner) Execute(ctx string, id int) error { _ = ctx; return nil }",
      "type SecondRunner struct{}",
      "func (s *SecondRunner) Execute(ctx string, id int) error { return nil }",
      "type WrongArityRunner struct{}",
      "func (w *WrongArityRunner) Execute() error { return nil }",
      "",
    ].join("\n"),
  );

  const res = await computeSeamDigest({ root, source: "uncommitted" });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);

  // 1. TS: computeTax counts pkg-a/src/consumer.ts (via barrel!) and pkg-a/src/noise.ts (via `${computeTax()}`),
  //    and EXCLUDES pkg-b/src/checkout.ts (imports pkg-b/src/helper.ts, not pkg-a!)
  const taxItem = res.seams.exportedSurface.find(s => s.path === "pkg-a/src/helper.ts" && s.symbol === "computeTax");
  assert.ok(taxItem, "expected pkg-a/src/helper.ts computeTax");
  assert.equal(taxItem.prodCallers, 2, `expected 2 prod callers (barrel consumer + template expr), got ${JSON.stringify(taxItem)}`);
  assert.ok(!taxItem.sampleProdCallers?.includes("pkg-b/src/checkout.ts"), "cross-package checkout.ts must not collide");

  // 2. Comments & strings in noise.ts MUST NOT count as prod callers of commentOnlyTarget
  const commentItem = res.seams.exportedSurface.find(s => s.path === "pkg-a/src/helper.ts" && s.symbol === "commentOnlyTarget");
  assert.ok(commentItem);
  assert.equal(commentItem.prodCallers, 0, `comments/strings must not count as callers: ${JSON.stringify(commentItem)}`);

  // 3. Python: only py_a/runner.py counts (py_b/other.py does not import py_a.util)
  const pyItem = res.seams.exportedSurface.find(s => s.path === "py_a/util.py" && s.symbol === "run_job");
  assert.ok(pyItem);
  assert.equal(pyItem.prodCallers, 1, `expected only py_a/runner.py, got ${JSON.stringify(pyItem)}`);
  assert.deepEqual(pyItem.sampleProdCallers, ["py_a/runner.py"]);

  // 4. Rust: only rs_crate/src/caller.rs counts (unrelated.rs does not import alpha)
  const rsItem = res.seams.exportedSurface.find(s => s.path === "rs_crate/src/alpha.rs" && s.symbol === "compute_rs");
  assert.ok(rsItem);
  assert.equal(rsItem.prodCallers, 1, `expected only rs_crate/src/caller.rs, got ${JSON.stringify(rsItem)}`);
  assert.deepEqual(rsItem.sampleProdCallers, ["rs_crate/src/caller.rs"]);

  // 5. TS interface Store is module/package-scoped: pkg-b's UnrelatedBStore must NOT leak into pkg-a's Store group!
  const storeGroup = res.seams.parallelImplementations.find(g => g.abstraction === "Store" && g.definedIn === "pkg-a/src/store.ts");
  assert.ok(storeGroup, `expected pkg-a Store group in ${JSON.stringify(res.seams.parallelImplementations)}`);
  assert.ok(storeGroup.implementers.some(i => i.name === "AlphaStore"));
  assert.ok(storeGroup.implementers.some(i => i.name === "BetaStore"));
  assert.ok(!storeGroup.implementers.some(i => i.name === "UnrelatedBStore"), "cross-package UnrelatedBStore must not mix into pkg-a Store");

  // 6. Go interface Runner enforces method arity & labels heuristic_method_set
  const runnerGroup = res.seams.parallelImplementations.find(g => g.abstraction === "Runner");
  assert.ok(runnerGroup, `expected Go Runner interface group in ${JSON.stringify(res.seams.parallelImplementations)}`);
  assert.equal(runnerGroup.matchKind, "heuristic_method_set");
  assert.ok(runnerGroup.implementers.some(i => i.name === "GoodRunner"));
  assert.ok(runnerGroup.implementers.some(i => i.name === "SecondRunner"));
  assert.ok(!runnerGroup.implementers.some(i => i.name === "WrongArityRunner"), "arity mismatch must exclude WrongArityRunner");
  assert.match(res.text, /Runner \(go_interface, heuristic_method_set,/);
  assert.match(res.text, /\[0 prod callers found\]/);
  assert.doesNotMatch(res.text, /\[UNWIRED IN PRODUCTION\]/);
});

// ---------------------------------------------------------------------------
// 8. V5.11.8: Regression tests for final 3 adversarial subtleties
// ---------------------------------------------------------------------------
test("V5.11.8 Edge 1a: nested JS template literals mask inner declarations 1:1 and REPLACE SYMBOL refuses cleanly with 0 disk edits", async (t) => {
  const root = makeTempDir("v511-e1a-nested-tmpl-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  const nestedSrc = [
    "const outer = `before ${",
    "  `inner",
    "function ghost() {}",
    "  `",
    "} after`;",
    "",
  ].join("\n");
  writeFileSync(join(root, "nested.ts"), nestedSrc);

  const h0 = computeTag(nestedSrc);
  const res = await applyPatch({
    cwd: root,
    patch: `[nested.ts#${h0}]\nREPLACE SYMBOL ghost:\n+function mutated() {}`,
  });
  assert.equal(res.details.status, "error");
  assert.match(res.text, /symbol_not_found/);
  assert.equal(readFileSync(join(root, "nested.ts"), "utf8"), nestedSrc, "nested template literal file must remain untouched on disk");

  // Also verify when Tree-sitter parses real multi-line blocks (`blocks.length > 0`):
  // nested template literal ghost STILL refuses while the real multi-line function resolves cleanly.
  const withMultiSrc = [
    "export function realMulti() {",
    "  return 1;",
    "}",
    "const outer = `before ${",
    "  `inner",
    "function ghost() {}",
    "  `",
    "} after`;",
    "export const singleConst = 42;",
    "",
  ].join("\n");
  writeFileSync(join(root, "multi.ts"), withMultiSrc);
  const hMulti = computeTag(withMultiSrc);
  const ghostMulti = await applyPatch({
    cwd: root,
    patch: `[multi.ts#${hMulti}]\nREPLACE SYMBOL ghost:\n+function mutated() {}`,
  });
  assert.equal(ghostMulti.details.status, "error");
  assert.match(ghostMulti.text, /symbol_not_found/);
  assert.equal(readFileSync(join(root, "multi.ts"), "utf8"), withMultiSrc);

  // Single-line `export const` fallback still works alongside Tree-sitter multi-line blocks
  const constEdit = await applyPatch({
    cwd: root,
    patch: `[multi.ts#${hMulti}]\nREPLACE SYMBOL singleConst:\n+export const singleConst = 99;`,
  });
  assert.equal(constEdit.details.status, "success");
  assert.match(readFileSync(join(root, "multi.ts"), "utf8"), /singleConst = 99;/);
});

test("V5.11.8 Edge 1b: JS regex after condition `)` (`if (ok) /foo\\(\\)/.test(s);`) is masked (prodCallers=0) while division `(a + b) / fn()` is preserved", async (t) => {
  const root = makeTempDir("v511-e1b-cond-regex-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src/a.ts"),
    [
      "export function foo() { return 1; }",
      "export function whileTarget() { return 2; }",
      "export function forTarget() { return 3; }",
      "export function divTarget() { return 4; }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src/use.ts"),
    [
      'import { foo, whileTarget, forTarget, divTarget } from "./a.ts";',
      "export function check(ok: boolean, s: string, a: number, b: number) {",
      "  if (ok) /foo\\(\\)/.test(s);",
      "  while (ok) /whileTarget\\(\\)/.test(s);",
      "  for (let i = 0; i < 1; i++) /forTarget\\(\\)/.test(s);",
      "  return (a + b) / divTarget() / 2;",
      "}",
      "",
    ].join("\n"),
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  writeFileSync(
    join(root, "src/a.ts"),
    [
      "export function foo() { return 10; }",
      "export function whileTarget() { return 20; }",
      "export function forTarget() { return 30; }",
      "export function divTarget() { return 40; }",
      "",
    ].join("\n"),
  );

  const res = await computeSeamDigest({ root, source: "uncommitted" });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);

  const fooItem = res.seams.exportedSurface.find(s => s.symbol === "foo");
  assert.ok(fooItem, "expected foo in exportedSurface");
  assert.equal(fooItem.prodCallers, 0, `if (ok) /foo\\(\\)/.test(s) must NOT count as caller: ${JSON.stringify(fooItem)}`);

  const whileItem = res.seams.exportedSurface.find(s => s.symbol === "whileTarget");
  assert.ok(whileItem);
  assert.equal(whileItem.prodCallers, 0, `while (ok) /whileTarget\\(\\)/ must NOT count as caller: ${JSON.stringify(whileItem)}`);

  const forItem = res.seams.exportedSurface.find(s => s.symbol === "forTarget");
  assert.ok(forItem);
  assert.equal(forItem.prodCallers, 0, `for (...) /forTarget\\(\\)/ must NOT count as caller: ${JSON.stringify(forItem)}`);

  const divItem = res.seams.exportedSurface.find(s => s.symbol === "divTarget");
  assert.ok(divItem);
  assert.equal(divItem.prodCallers, 1, `(a + b) / divTarget() / 2 must stay division and count as caller: ${JSON.stringify(divItem)}`);
});

test("V5.11.8 Edge 3: aliased named & namespace imports match local call identifiers across TS, Python, and Rust", async (t) => {
  const root = makeTempDir("v511-e3-aliases-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "py_pkg"), { recursive: true });
  mkdirSync(join(root, "rs_pkg/src"), { recursive: true });

  // TS: aliased named import, namespace import, and unused aliased import
  writeFileSync(
    join(root, "src/a.ts"),
    [
      "export function foo() { return 1; }",
      "export function bar() { return 2; }",
      "export function unusedAliased() { return 3; }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src/caller_alias.ts"),
    [
      'import { foo as localFoo, unusedAliased as localUnused } from "./a.ts";',
      "export const r = localFoo();",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src/caller_ns.ts"),
    [
      'import * as modA from "./a.ts";',
      "export const r2 = modA.bar();",
      "",
    ].join("\n"),
  );

  // Python: `from .mod import py_fn as local_py`
  writeFileSync(join(root, "py_pkg/__init__.py"), "");
  writeFileSync(join(root, "py_pkg/mod.py"), "def py_fn():\n    return 1\n");
  writeFileSync(join(root, "py_pkg/use_mod.py"), "from .mod import py_fn as local_py\nval = local_py()\n");

  // Rust: `use crate::mod_a::rs_fn as local_rs;`
  writeFileSync(join(root, "rs_pkg/src/mod_a.rs"), "pub fn rs_fn() -> i32 { 1 }\n");
  writeFileSync(join(root, "rs_pkg/src/use_a.rs"), "use crate::mod_a::rs_fn as local_rs;\nfn main() { local_rs(); }\n");

  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  // Touch targets
  writeFileSync(
    join(root, "src/a.ts"),
    [
      "export function foo() { return 11; }",
      "export function bar() { return 22; }",
      "export function unusedAliased() { return 33; }",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "py_pkg/mod.py"), "def py_fn():\n    return 11\n");
  writeFileSync(join(root, "rs_pkg/src/mod_a.rs"), "pub fn rs_fn() -> i32 { 11 }\n");

  const res = await computeSeamDigest({ root, source: "uncommitted" });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);

  const fooItem = res.seams.exportedSurface.find(s => s.symbol === "foo");
  assert.ok(fooItem, "expected foo");
  assert.equal(fooItem.prodCallers, 1, `aliased TS import localFoo() must count as prodCaller: ${JSON.stringify(fooItem)}`);
  assert.deepEqual(fooItem.sampleProdCallers, ["src/caller_alias.ts"]);

  const barItem = res.seams.exportedSurface.find(s => s.symbol === "bar");
  assert.ok(barItem, "expected bar");
  assert.equal(barItem.prodCallers, 1, `namespace TS import modA.bar() must count as prodCaller: ${JSON.stringify(barItem)}`);
  assert.deepEqual(barItem.sampleProdCallers, ["src/caller_ns.ts"]);

  const unusedItem = res.seams.exportedSurface.find(s => s.symbol === "unusedAliased");
  assert.ok(unusedItem, "expected unusedAliased");
  assert.equal(unusedItem.prodCallers, 0, `unused aliased import must remain prodCallers=0: ${JSON.stringify(unusedItem)}`);

  const pyItem = res.seams.exportedSurface.find(s => s.symbol === "py_fn");
  assert.ok(pyItem, "expected py_fn");
  assert.equal(pyItem.prodCallers, 1, `aliased Python import local_py() must count as prodCaller: ${JSON.stringify(pyItem)}`);
  assert.deepEqual(pyItem.sampleProdCallers, ["py_pkg/use_mod.py"]);

  const rsItem = res.seams.exportedSurface.find(s => s.symbol === "rs_fn");
  assert.ok(rsItem, "expected rs_fn");
  assert.equal(rsItem.prodCallers, 1, `aliased Rust import local_rs() must count as prodCaller: ${JSON.stringify(rsItem)}`);
  assert.deepEqual(rsItem.sampleProdCallers, ["rs_pkg/src/use_a.rs"]);
});

test("V5.11.8 Edge 2: source='staged' uses pure Git index semantics across ALL candidate files (excludes unstaged impls, unstaged callers, and git rm --cached files still on disk)", async (t) => {
  const root = makeTempDir("v511-e2-pure-staged-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src/store.ts"),
    [
      "export interface Store { get(): string; }",
      "export class BaseStore implements Store { get() { return 'base'; } }",
      "export function stagedFn() { return 0; }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src/caller.ts"),
    'import { stagedFn } from "./store.ts";\nexport const clean = 1;\n',
  );
  writeFileSync(
    join(root, "src/gone.ts"),
    [
      'import { Store, stagedFn } from "./store.ts";',
      "export class GoneImpl implements Store { get() { return 'gone'; } }",
      "export const g = stagedFn();",
      "",
    ].join("\n"),
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  // Stage a change to src/store.ts AND stage deletion of src/gone.ts (leaving gone.ts on disk!)
  writeFileSync(
    join(root, "src/store.ts"),
    [
      "export interface Store { get(): string; }",
      "export class BaseStore implements Store { get() { return 'base-v2'; } }",
      "export function stagedFn() { return 1; }",
      "",
    ].join("\n"),
  );
  git(root, ["add", "src/store.ts"]);
  git(root, ["rm", "--cached", "-q", "src/gone.ts"]);
  assert.equal(existsSync(join(root, "src/gone.ts")), true, "gone.ts must still exist on disk after git rm --cached");

  // Introduce 3 kinds of unstaged working-tree noise (NONE of these are staged!):
  // (a1) Untracked file implementing Store
  writeFileSync(
    join(root, "src/unstaged_impl.ts"),
    'import { Store } from "./store.ts";\nexport class UnstagedImpl implements Store { get() { return "u"; } }\n',
  );
  // (a2) Unstaged edit to tracked src/caller.ts adding BOTH a call to stagedFn() AND an unstaged impl DirtyCallerImpl!
  writeFileSync(
    join(root, "src/caller.ts"),
    [
      'import { Store, stagedFn } from "./store.ts";',
      "export class DirtyCallerImpl implements Store { get() { return 'dirty'; } }",
      "export const wiredOnlyInWorktree = stagedFn();",
      "",
    ].join("\n"),
  );

  const res = await computeSeamDigest({ root, source: "staged" });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);

  // Staged `stagedFn` must see ZERO prod callers:
  // - src/caller.ts only calls stagedFn in the unstaged working tree (NOT in the index)
  // - src/gone.ts was `git rm --cached` (NOT in the index, even though still on disk!)
  const stagedItem = res.seams.exportedSurface.find(s => s.symbol === "stagedFn");
  assert.ok(stagedItem, `expected stagedFn in exportedSurface, got ${JSON.stringify(res.seams.exportedSurface)}`);
  assert.equal(stagedItem.prodCallers, 0, `staged digest must see 0 callers (no unstaged caller.ts or git-rm'd gone.ts): ${JSON.stringify(stagedItem)}`);

  // Parallel implementations for Store must NOT include UnstagedImpl, DirtyCallerImpl, or GoneImpl!
  const storeGroup = res.seams.parallelImplementations.find(g => g.abstraction === "Store");
  if (storeGroup) {
    const names = storeGroup.implementers.map(im => im.name);
    assert.ok(!names.includes("UnstagedImpl"), `staged digest must exclude untracked UnstagedImpl: ${JSON.stringify(names)}`);
    assert.ok(!names.includes("DirtyCallerImpl"), `staged digest must exclude unstaged edit DirtyCallerImpl: ${JSON.stringify(names)}`);
    assert.ok(!names.includes("GoneImpl"), `staged digest must exclude git-rm'd GoneImpl: ${JSON.stringify(names)}`);
  }
  assert.doesNotMatch(res.text, /UnstagedImpl|DirtyCallerImpl|GoneImpl|src\/gone\.ts/);
});

test("V5.11.9 Edge 3: staged barrel deleted only in worktree still resolves index callers, and object-literal division `{} / foo() / 2` preserves foo()", async (t) => {
  const root = makeTempDir("v511-e3-staged-barrel-and-obj-div-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src/helper.ts"),
    [
      "export function foo() { return 1; }",
      "export function objDivTarget() { return 4; }",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "src/index.ts"), 'export { foo, objDivTarget } from "./helper.ts";\n');
  writeFileSync(
    join(root, "src/caller.ts"),
    [
      'import { foo, objDivTarget } from "./index.ts";',
      "export const v1 = foo();",
      "export const v2 = ({} as any) / objDivTarget() / 2;",
      "export const v3 = {} / objDivTarget() / 2;",
      "",
    ].join("\n"),
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  // Stage a modification to helper.ts, then delete barrel src/index.ts ONLY in the working tree (unstaged!)
  writeFileSync(
    join(root, "src/helper.ts"),
    [
      "export function foo() { return 2; }",
      "export function objDivTarget() { return 8; }",
      "",
    ].join("\n"),
  );
  git(root, ["add", "src/helper.ts"]);
  rmSync(join(root, "src/index.ts"));
  assert.equal(existsSync(join(root, "src/index.ts")), false, "barrel must be deleted from worktree");

  const res = await computeSeamDigest({ root, source: "staged" });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);

  const fooItem = res.seams.exportedSurface.find(s => s.symbol === "foo");
  assert.ok(fooItem, "expected foo");
  assert.equal(fooItem.prodCallers, 1, `unstaged-deleted barrel in index must still link caller.ts: ${JSON.stringify(fooItem)}`);

  const objDivItem = res.seams.exportedSurface.find(s => s.symbol === "objDivTarget");
  assert.ok(objDivItem, "expected objDivTarget");
  assert.equal(objDivItem.prodCallers, 1, `object-literal division {} / objDivTarget() / 2 must preserve call: ${JSON.stringify(objDivItem)}`);
});

test("V5.11.10 Edge 4: staged Go embedded-struct discovery recovers unstaged-deleted child.go from index, and nested block `{ bar(); } /foo\\(\\)/` masks regex", async (t) => {
  const root = makeTempDir("v511-e4-go-staged-embed-and-nested-block-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  mkdirSync(join(root, "pkg"), { recursive: true });
  mkdirSync(join(root, "ts"), { recursive: true });
  writeFileSync(join(root, "go.mod"), "module example.com/testmod\n\ngo 1.22\n");
  writeFileSync(join(root, "pkg/base.go"), "package pkg\n\ntype Base struct { X int }\n");
  writeFileSync(join(root, "pkg/child.go"), "package pkg\n\ntype Child struct { Base }\n");
  writeFileSync(join(root, "ts/target.ts"), "export function foo() { return 1; }\n");
  writeFileSync(
    join(root, "ts/nested_block.ts"),
    [
      'import { foo } from "./target.ts";',
      "export function f(s: string) {",
      "  { const bar = 1; void bar; }",
      "  /foo\\(\\)/.test(s);",
      "}",
      "",
    ].join("\n"),
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  writeFileSync(join(root, "pkg/base.go"), "package pkg\n\ntype Base struct { X int; Y int }\n");
  writeFileSync(join(root, "ts/target.ts"), "export function foo() { return 2; }\n");
  git(root, ["add", "pkg/base.go", "ts/target.ts"]);
  rmSync(join(root, "pkg/child.go"));
  assert.equal(existsSync(join(root, "pkg/child.go")), false, "child.go deleted in worktree only");

  const res = await computeSeamDigest({ root, source: "staged" });
  assert.equal(res.ok, true);
  const embedGroup = res.seams.parallelImplementations.find(g => g.kind === "go_embedded_struct");
  assert.ok(embedGroup, `expected go_embedded_struct group from index child.go, got ${JSON.stringify(res.seams.parallelImplementations)}`);
  assert.ok(embedGroup.implementers.some(im => im.path === "pkg/child.go"), `expected pkg/child.go in implementers: ${JSON.stringify(embedGroup)}`);

  const fooItem = res.seams.exportedSurface.find(s => s.symbol === "foo");
  assert.ok(fooItem, "expected foo");
  assert.equal(fooItem.prodCallers, 0, `regex after nested block inside function must be masked (prodCallers=0): ${JSON.stringify(fooItem)}`);
});

// ---------------------------------------------------------------------------
// 9. V5.12: High-Salience Seam Alerts, Implicit Interface Filtering,
//    Split-Brain Detection, Untracked Artifacts, Topic Docs & Config Siblings
// ---------------------------------------------------------------------------
test("V5.12: seam digest filters implicit interface methods, emits top 0. High-Signal Seam Alerts (split-brain, test-only, untracked binary), topic-matched docs, and imported config siblings", async (t) => {
  const root = makeTempDir("v512-seams-high-salience-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  for (const dir of [
    "examples/openfeature",
    "internal/cmd",
    "internal/config",
    "internal/gateway",
    "internal/server/ofrep",
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }

  writeFileSync(join(root, "go.mod"), "module example.com/flipt\n\ngo 1.22\n");
  writeFileSync(
    join(root, "examples/openfeature/README.md"),
    "# OpenFeature Example\n\nUses Flipt OpenFeature provider.\n",
  );
  writeFileSync(
    join(root, "internal/config/config.go"),
    "package config\n\ntype Config struct {\n\tCors CorsConfig\n}\n",
  );
  writeFileSync(
    join(root, "internal/config/cors.go"),
    "package config\n\ntype CorsConfig struct {\n\tAllowedHeaders []string\n}\n",
  );
  writeFileSync(
    join(root, "internal/cmd/http.go"),
    [
      "package cmd",
      "",
      'import "example.com/flipt/internal/config"',
      "",
      "func NewHTTPServer(cfg *config.Config) []string {",
      "\t_ = cfg.Cors.AllowedHeaders",
      '\treturn []string{"Link"}',
      "}",
      "",
    ].join("\n"),
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  // 1. Modify internal/cmd/http.go near cfg.Cors.AllowedHeaders (leaving internal/config/cors.go untouched!)
  writeFileSync(
    join(root, "internal/cmd/http.go"),
    [
      "package cmd",
      "",
      'import (',
      '\t"example.com/flipt/internal/config"',
      '\t"example.com/flipt/internal/gateway"',
      ")",
      "",
      "func NewHTTPServer(cfg *config.Config) []string {",
      "\t_ = cfg.Cors.AllowedHeaders",
      "\t_ = gateway.MountOFREP()",
      '\treturn []string{"Link", "ETag"}',
      "}",
      "",
    ].join("\n"),
  );

  // 2. Wire GRPCBackend in internal/gateway/ofrep.go (prod) while StoreBackend is only referenced in tests
  //    (plus transitively by unwired NewNotifyingStore in same package!)
  writeFileSync(
    join(root, "internal/gateway/ofrep.go"),
    [
      "package gateway",
      "",
      'import "example.com/flipt/internal/server/ofrep"',
      "",
      "func MountOFREP() ofrep.Backend {",
      "\treturn ofrep.NewGRPCBackend()",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/server/ofrep/evaluator.go"),
    [
      "// Package ofrep implements the OpenFeature Remote Evaluation Protocol.",
      "package ofrep",
      "",
      "type Backend interface {",
      "\tEvaluateFlag(key string) bool",
      "}",
      "",
      "type GRPCBackend struct{}",
      "func NewGRPCBackend() *GRPCBackend { return &GRPCBackend{} }",
      "func (g *GRPCBackend) EvaluateFlag(key string) bool { return key != \"\" }",
      "",
      "type StoreBackend struct{}",
      "func NewStoreBackend() *StoreBackend { return &StoreBackend{} }",
      "func (s *StoreBackend) EvaluateFlag(key string) bool { return true }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/server/ofrep/sse.go"),
    [
      "package ofrep",
      "",
      "type NotifyingStore struct {",
      "\tbackend *StoreBackend",
      "}",
      "",
      "func NewNotifyingStore() *NotifyingStore {",
      "\treturn &NotifyingStore{backend: NewStoreBackend()}",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/server/ofrep/types.go"),
    [
      "package ofrep",
      "",
      "type EvalResp struct{}",
      "func (e EvalResp) MarshalJSON() ([]byte, error) { return []byte(\"{}\"), nil }",
      "func (e EvalResp) String() string { return \"eval\" }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "internal/server/ofrep/handler_test.go"),
    [
      "package ofrep_test",
      "",
      'import (',
      '\t"testing"',
      '\t"example.com/flipt/internal/server/ofrep"',
      ")",
      "",
      "func TestOFREP(t *testing.T) {",
      "\t_ = ofrep.NewStoreBackend()",
      "\t_ = ofrep.NewNotifyingStore()",
      "}",
      "",
    ].join("\n"),
  );

  // 3. Drop an untracked binary artifact in working tree
  const fakeBin = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), Buffer.alloc(4096, 0)]);
  writeFileSync(join(root, "flipt"), fakeBin, { mode: 0o755 });

  const res = await computeSeamDigest({ root, source: "uncommitted" });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);
  assert.ok(res.seams.elapsedMs < 500, `expected <500ms, got ${res.seams.elapsedMs}ms`);

  // (1) Implicit interface methods (MarshalJSON, String) are NOT flagged unwiredInProd or [0 prod callers found]
  const marshalItem = res.seams.exportedSurface.find(s => s.symbol === "EvalResp.MarshalJSON");
  assert.ok(marshalItem, "expected EvalResp.MarshalJSON in exportedSurface");
  assert.equal(marshalItem.unwiredInProd, false);
  assert.equal(marshalItem.implicitInterface, true);
  const stringItem = res.seams.exportedSurface.find(s => s.symbol === "EvalResp.String");
  assert.ok(stringItem, "expected EvalResp.String in exportedSurface");
  assert.equal(stringItem.unwiredInProd, false);
  assert.doesNotMatch(res.text, /MarshalJSON[^\n]*\[0 prod callers found\]/);
  assert.doesNotMatch(res.text, /EvalResp\.String[^\n]*\[0 prod callers found\]/);

  // (2) Top 0. High-Signal Seam Alerts section & seams.alerts
  assert.match(res.text, /^0\. High-Signal Seam Alerts \(\d+\):/m);
  assert.ok(res.seams.alerts.some(a => a.kind === "untracked-artifact" && a.message.includes("[untracked-artifact] flipt")));
  assert.ok(
    res.seams.alerts.some(
      a => a.kind === "split-brain-impl" && a.message.includes("Backend: GRPCBackend is wired in prod while StoreBackend is only referenced in tests (prodCallers=0, testCallers=1)"),
    ),
    `expected split-brain-impl alert in ${JSON.stringify(res.seams.alerts)}`,
  );
  assert.ok(
    res.seams.alerts.some(a => a.kind === "test-only-export" && a.message.includes("NewNotifyingStore")),
    `expected test-only-export alert for NewNotifyingStore in ${JSON.stringify(res.seams.alerts)}`,
  );
  assert.ok(res.seams.untrackedArtifacts?.some(u => u.path === "flipt" && u.reason === "binary"));

  // (3) Topic-matched doc (`ofrep` -> `openfeature` -> examples/openfeature/README.md)
  assert.ok(
    res.seams.subsystemDocs.some(d => d.path === "examples/openfeature/README.md" && d.status === "untouched"),
    `expected examples/openfeature/README.md in ${JSON.stringify(res.seams.subsystemDocs)}`,
  );

  // (4) Referenced untouched imported config sibling (internal/config/cors.go via cfg.Cors)
  assert.ok(
    res.seams.compositionAndAuthTouches.referencedConfigSiblings?.some(
      r => r.file === "internal/config/cors.go" && r.accessedVia === "cfg.Cors" && r.from === "internal/cmd/http.go",
    ),
    `expected internal/config/cors.go in ${JSON.stringify(res.seams.compositionAndAuthTouches)}`,
  );
  assert.match(res.text, /referenced untouched config\/schema siblings: internal\/config\/cors\.go \(via cfg\.Cors in internal\/cmd\/http\.go\)/);

  // (5) Staged index safety: source='staged' must NOT include untracked binary artifact `flipt`
  git(root, ["add", "internal/cmd/http.go", "internal/gateway/ofrep.go"]);
  const stagedRes = await computeSeamDigest({ root, source: "staged" });
  assert.equal(stagedRes.ok, true);
  assert.ok(!stagedRes.seams.untrackedArtifacts?.length, "staged digest must never report untracked artifacts");
  assert.ok(!stagedRes.seams.alerts.some(a => a.kind === "untracked-artifact"));
});

test("V5.12.1: source='staged' topic-matched docs read strictly from Git index (never leaking unstaged Markdown title edits or untracked docs)", async (t) => {
  const root = makeTempDir("v512-staged-md-purity-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/guide.md"), "# General Guide\n\nCommitted neutral title.\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);

  // Stage a brand-new domain file src/Zeus.ts
  writeFileSync(join(root, "src/Zeus.ts"), "// Zeus domain service\nexport function runZeus() { return 1; }\n");
  git(root, ["add", "src/Zeus.ts"]);

  // Add UNSTAGED working-tree Markdown edit mentioning Zeus + UNTRACKED doc mentioning Zeus
  writeFileSync(join(root, "docs/guide.md"), "# Zeus Architecture Guide\n\nUnstaged working-tree title.\n");
  writeFileSync(join(root, "docs/untracked-zeus.md"), "# Zeus Untracked\n");

  const stagedRes = await computeSeamDigest({ root, source: "staged" });
  assert.equal(stagedRes.ok, true);
  assert.equal(stagedRes.complete, true);
  assert.equal(
    stagedRes.seams.subsystemDocs.length,
    0,
    `staged digest must NOT leak unstaged Markdown title or untracked doc: ${JSON.stringify(stagedRes.seams.subsystemDocs)}`,
  );
});
