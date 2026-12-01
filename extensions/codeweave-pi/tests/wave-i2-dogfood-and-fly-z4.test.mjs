// Wave I2 (Dogfood & Motor<->Transmission Top-Level Fixes) +
// Flying-Car Zone 4 (`refs(view:"state")` Shared-State Matrix + `world.trim` CoW Hunk Ablation).
// Zero-mock tests against real git, real pi-nav, and real APFS CoW worlds.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import jeitoCodeweavePiExtension from "../index.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { registerRefsTool, refsParams, REFS_OUTPUT_SCHEMA } from "../src/tools/refs.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { findReverseMarkdownDocs } from "../src/core/doc-code-index.ts";
import { referenceTokenCount } from "../src/core/harness-result.ts";
import { computeSeamDigest } from "../src/core/seam-digest.ts";
import { runVerifyCloseout } from "../src/core/verify-closeout.ts";
import { buildStateMap } from "../src/core/state-map.ts";
import { runTrimDiff } from "../src/core/trim-diff.ts";
import { auditRuleConfigReachability, classifyNonCodeFileRole } from "../src/core/rule-reachability.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = realpathSync(resolve(THIS_DIR, "..", "..", ".."));

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    tool: (name) => tools.get(name),
    registerTool(def) { tools.set(def.name, def); },
    on() {},
    registerCommand() {},
    registerShortcut() {},
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
  };
}

function makeTempGitRepo(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function writeAndStage(root, relPath, content) {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function gitCommitAll(root, msg) {
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: root });
}

// ---------------------------------------------------------------------------
// 1. Motor<->Transmission Top-Level Tool Description & Schema Sync
// ---------------------------------------------------------------------------
test("1. Top-level tool descriptions & schemas stay synced (no dead connect:true/shadow:true; diff seams/behavior; refs state)", () => {
  const pi = makeFakePi();
  registerReadTool(pi);
  registerEditTool(pi);
  registerDiffTool(pi);
  registerRefsTool(pi);

  const readTool = pi.tool("read");
  assert.doesNotMatch(readTool.description, /connect:true/i, "read description must not advertise removed connect:true");
  assert.match(readTool.description, /\[Connected\]/, "read description must explain automatic [Connected] symbol footer");
  assert.match(readTool.description, /parameter\/return types/i);

  const editTool = pi.tool("edit");
  assert.doesNotMatch(editTool.description, /shadow:true|commitShadow/i, "edit description must not advertise removed shadow/commitShadow");
  assert.doesNotMatch((editTool.promptGuidelines ?? []).join("\n"), /shadow:true|commitShadow/i);

  const diffTool = pi.tool("diff");
  assert.match(diffTool.description, /view:\s*'seams'/, "diff primary description must surface view:'seams'");
  assert.match(diffTool.description, /view:\s*'behavior'/, "diff primary description must surface view:'behavior'");

  const refsTool = pi.tool("refs");
  assert.deepEqual(refsParams.properties.view.enum, ["default", "flat", "compare", "state", "neighborhood"]);
  assert.ok(REFS_OUTPUT_SCHEMA.properties.state, "REFS_OUTPUT_SCHEMA must allow state");
  assert.match(refsTool.description, /view:\s*'state'/, "refs description must document view:'state'");
});

// ---------------------------------------------------------------------------
// 2. Unmasked `read("file::Symbol")` `[Connected]` Footer + YAML Frontmatter Fix
// ---------------------------------------------------------------------------
test("2. read('file::Symbol') unmasks <=180-tok [Connected] in codemode (param+return types, clean ';', 1/file src>scripts) & skips YAML frontmatter", async (t) => {
  const root = makeTempGitRepo("wave-i2-connected-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeAndStage(root, "src/types.ts", [
    "export interface OrderReq {",
    "  orderId: string;",
    "  amountCents: number;",
    "  currency: string;",
    "}",
    "",
    "export interface OrderReceipt {",
    "  receiptId: string;",
    "  settled: boolean;",
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/engine.ts", [
    'import type { OrderReq, OrderReceipt } from "./types.ts";',
    "",
    "export async function processOrder(req: OrderReq): Promise<OrderReceipt> {",
    "  return { receiptId: `rcpt_${req.orderId}`, settled: req.amountCents > 0 };",
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/handler.ts", [
    'import { processOrder } from "./engine.ts";',
    "export async function handleCheckout(id: string) {",
    '  return processOrder({ orderId: id, amountCents: 500, currency: "EUR" });',
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "scripts/bench.mjs", [
    'import { processOrder } from "../src/engine.ts";',
    "export async function runBench() {",
    '  await processOrder({ orderId: "1", amountCents: 100, currency: "EUR" });',
    '  await processOrder({ orderId: "2", amountCents: 200, currency: "EUR" });',
    '  await processOrder({ orderId: "3", amountCents: 300, currency: "EUR" });',
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "tests/engine.test.ts", [
    'import { processOrder } from "../src/engine.ts";',
    'export async function testOrder() { return processOrder({ orderId: "t", amountCents: 1, currency: "EUR" }); }',
  ].join("\n") + "\n");

  writeAndStage(root, "docs/decisions/order-settlement.md", [
    "---",
    'title: "Decision: Order Settlement Contract"',
    'owns: "Why processOrder returns immutable OrderReceipt records"',
    "code: [src/engine.ts, src/types.ts]",
    "---",
    "",
    "# Order Settlement Contract",
    "",
    "## Decision",
    "",
    "Every checkout request must settle atomically and return an immutable OrderReceipt with settled=true only for positive amounts.",
  ].join("\n") + "\n");

  gitCommitAll(root, "init");

  const pi = makeFakePi();
  // Register with isCodemodeCall returning true to prove the !inCodemode blindfold is gone!
  registerReadTool(pi, undefined, { isCodemodeCall: () => true });
  const readTool = pi.tool("read");

  const res = await readTool.execute("cm-read-sym", { path: "src/engine.ts::processOrder" }, undefined, undefined, { cwd: root });
  assert.equal(res.structuredContent.ok, true);
  const fullText = res.structuredContent.text;
  const connIdx = fullText.indexOf("[Connected]");
  assert.ok(connIdx >= 0, `expected [Connected] footer inside codemode read::Symbol:\n${fullText}`);
  const connBlock = fullText.slice(connIdx);
  const connOnly = connBlock.split(/\n\[(?:Boundary|Why-Arc)/)[0];
  assert.ok(referenceTokenCount(connOnly) <= 180, `expected [Connected] <= 180 tokens, got ${referenceTokenCount(connOnly)}:\n${connOnly}`);

  // Both parameter type & return type present with clean semicolon formatting (no `{;` or `;;`)
  assert.match(connBlock, /type:\s+OrderReq\b/, `expected parameter type OrderReq:\n${connBlock}`);
  assert.match(connBlock, /type:\s+OrderReceipt\b/, `expected return type OrderReceipt:\n${connBlock}`);
  assert.doesNotMatch(connBlock, /\{;|;;/, `must not emit ugly '{;' or ';;' formatting:\n${connBlock}`);

  // Prod src/ caller ranked ahead of scripts/, and scripts/bench.mjs deduped to at most 1 entry
  const callerLines = connBlock.split("\n").filter(l => l.startsWith("caller:"));
  assert.ok(callerLines.length >= 1, `expected at least 1 caller:\n${connBlock}`);
  assert.match(callerLines[0], /src\/handler\.ts/, `src/ prod caller must rank #1 ahead of scripts/:\n${callerLines.join("\n")}`);
  const benchHits = callerLines.filter(l => l.includes("scripts/bench.mjs"));
  assert.ok(benchHits.length <= 1, `scripts/bench.mjs must be deduped to 1 caller/file:\n${callerLines.join("\n")}`);
  assert.equal(callerLines.some(l => l.includes("engine.test.ts")), false, "test caller must be suppressed when prod callers exist");

  // Explicit Markdown reverse docs links remain intact (while regex ADR clause scraping is removed)
  const revDocs = findReverseMarkdownDocs({ cwd: root, canonicalPath: join(root, "src/engine.ts"), projectRoot: root, symbolHint: "processOrder", includeBacktickCitations: false });
  assert.ok(revDocs.length >= 1, "expected reverse markdown doc link for src/engine.ts");
});

// ---------------------------------------------------------------------------
// 3. `grep({ output: "ranked" })` <1.5s on ALL 6 Table B Queries + `refs("file:Sym")` Precision
// ---------------------------------------------------------------------------
test("3. grep(output:'ranked') returns 6/6 Table B queries in <1.5s each on this repo; refs(file:Sym) scopes imports, ranks src>scripts, and kills sessionId FFI noise", async (t) => {
  // 3a. Live benchmark of all 6 Table B mechanism queries on THIS real monorepo
  const piLive = makeFakePi();
  registerGrepTool(piLive, { isCodemodeCall: () => true });
  const grepTool = piLive.tool("grep");

  const tableBQueries = [
    { q: "how does applyPatch validate syntax and atomic file edits", expect: /patch-apply\.ts/ },
    { q: "how does prepareQuickJsSource transpile codemode raw literals", expect: /codemode-adapter\.ts/ },
    { q: "how does runDiffMutants synthesize and test surviving mutants", expect: /diff-mutants\.ts/ },
    { q: "how does createCompletionClaimGate block unverified completion claims", expect: /completion-claim-gate\.ts/ },
    { q: "how does computeSeamDigest detect split brain and export surface seams", expect: /seam-digest\.ts/ },
    { q: "how does buildConnectedSlice assemble neighbor types and callers", expect: /connected-slice\.ts/ },
  ];

  const timings = [];
  for (const item of tableBQueries) {
    const t0 = performance.now();
    const res = await grepTool.execute("tb", { pattern: item.q, output: "ranked" }, undefined, undefined, { cwd: REPO_ROOT });
    const ms = Math.round(performance.now() - t0);
    timings.push({ q: item.q.slice(0, 32), ms });
    assert.notEqual(res.isError, true, `ranked query failed: ${item.q} -> ${res.content?.[0]?.text}`);
    assert.equal(res.structuredContent?.ok, true, `ranked query not ok: ${item.q}`);
    assert.ok(ms < 1_500, `ranked query exceeded 1.5s budget (${ms}ms): ${item.q}`);
    assert.match(res.content[0].text, item.expect, `ranked query missed expected owner ${item.expect} for '${item.q}':\n${res.content[0].text.slice(0, 400)}`);
  }

  // 3b. refs("file:Sym") symbol-scoped imports, src/ > scripts/ caller ordering, zero single-word sessionId FFI noise
  const root = makeTempGitRepo("wave-i2-refs-precision-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeAndStage(root, "src/depA.ts", "export function helperA(x: number) { return x + 1; }\n");
  writeAndStage(root, "src/depB.ts", "export function helperB(x: number) { return x * 2; }\n");
  writeAndStage(root, "src/target.ts", [
    'import { helperA } from "./depA.ts";',
    'import { helperB } from "./depB.ts";',
    "",
    "export function fnAlpha(sessionId: string, n: number) {",
    "  return `${sessionId}:${helperA(n)}`;",
    "}",
    "",
    "export function fnBeta(n: number) {",
    "  return helperB(n);",
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/prod-consumer.ts", [
    'import { fnAlpha } from "./target.ts";',
    'export const out = fnAlpha("s1", 10);',
  ].join("\n") + "\n");

  writeAndStage(root, "scripts/bench-alpha.mjs", [
    'import { fnAlpha } from "../src/target.ts";',
    'export function bench() { return fnAlpha("b1", 1); }',
  ].join("\n") + "\n");

  // Python file sharing ONLY generic `sessionId` / `session_id` and `status` — must NOT trigger [ffi_wire]
  writeAndStage(root, "benchmark/tests/test_parse.py", [
    "def test_generic_fields():",
    '    session_id = "abc"',
    '    status = "ok"',
    "    return session_id, status",
  ].join("\n") + "\n");

  gitCommitAll(root, "init");

  const piRefs = makeFakePi();
  registerRefsTool(piRefs);
  const refsTool = piRefs.tool("refs");

  const r = await refsTool.execute("r-sym", { target: "src/target.ts:fnAlpha", include: ["imports", "callers", "coupled"] }, undefined, undefined, { cwd: root });
  assert.equal(r.structuredContent.ok, true);
  const impSyms = (r.structuredContent.imports?.items ?? []).map(i => i.symbol);
  assert.ok(impSyms.includes("helperA"), `expected fnAlpha import helperA, got: ${JSON.stringify(impSyms)}`);
  assert.equal(impSyms.includes("helperB"), false, `fnAlpha must NOT include unused file-level import helperB: ${JSON.stringify(impSyms)}`);

  const callerPaths = (r.structuredContent.callers?.items ?? []).map(c => c.path);
  assert.ok(callerPaths.length >= 2, `expected both prod and script callers: ${JSON.stringify(callerPaths)}`);
  assert.equal(callerPaths[0], "src/prod-consumer.ts", `src/ caller must rank ahead of scripts/: ${JSON.stringify(callerPaths)}`);

  const ffiHits = (r.structuredContent.coupled?.items ?? []).filter(c => c.kind === "ffi_wire");
  assert.equal(ffiHits.length, 0, `generic sessionId/status must NOT trigger [ffi_wire]: ${JSON.stringify(ffiHits)}`);
});

// ---------------------------------------------------------------------------
// 4. 3-Tier Dead Rule/Config Reachability (01a2235 T22 `answers-guide.md`)
// ---------------------------------------------------------------------------
test("4. 3-tier rule/config reachability skips convention/human files, flags unreferenced rules, and catches 01a2235 T22 early-return guard", async (t) => {
  const root = makeTempGitRepo("wave-i2-rule-reach-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeAndStage(root, "SKILL.md", "# Skill\n");
  writeAndStage(root, "AGENTS.md", "# Agents\n");
  writeAndStage(root, "package.json", '{"name":"demo","version":"1.0.0"}\n');
  writeAndStage(root, "README.md", "# Demo\n");
  writeAndStage(root, "docs/overview.md", "# Overview\n");
  writeAndStage(root, "prompts/orphan-tone.md", "Always write concisely.\n");
  writeAndStage(root, "me/writing/answers-guide.md", "Keep answers concrete and verifiable.\n");
  writeAndStage(root, "apply/values.mjs", [
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "",
    "export function candidateFacts(root, opts = {}) {",
    '  const base = { role: "engineer" };',
    "  if (opts.progressive) {",
    "    return base;",
    "  }",
    '  const guidePath = join(root, "me/writing/answers-guide.md");',
    '  const guide = readFileSync(guidePath, "utf8");',
    "  return { ...base, guide };",
    "}",
  ].join("\n") + "\n");

  gitCommitAll(root, "init");

  // Edit convention files, human docs, orphan prompt, and the 01a2235 answers-guide.md
  writeAndStage(root, "SKILL.md", "# Skill updated\n");
  writeAndStage(root, "AGENTS.md", "# Agents updated\n");
  writeAndStage(root, "package.json", '{"name":"demo","version":"1.0.1"}\n');
  writeAndStage(root, "README.md", "# Demo updated\n");
  writeAndStage(root, "docs/overview.md", "# Overview updated\n");
  writeAndStage(root, "prompts/orphan-tone.md", "Always write concisely (v2).\n");
  writeAndStage(root, "me/writing/answers-guide.md", "Keep answers concrete and verifiable (v2).\n");

  const digest = await computeSeamDigest({ root });
  assert.equal(digest.ok, true);
  const alerts = digest.seams.alerts;
  const alertMsgs = alerts.map(a => a.message).join("\n");

  // Zero false positives on convention & human doc files
  for (const cleanFile of ["SKILL.md", "AGENTS.md", "package.json", "README.md", "docs/overview.md"]) {
    assert.equal(
      alerts.some(a => (a.kind === "unreferenced-rule-config" || a.kind === "rule-reader-guarded") && a.paths?.includes(cleanFile)),
      false,
      `must NEVER flag convention/human file ${cleanFile}:\n${alertMsgs}`,
    );
  }

  // Must flag orphan runtime rule
  assert.ok(
    alerts.some(a => a.kind === "unreferenced-rule-config" && a.message.includes("[UNREFERENCED RULE/CONFIG]") && a.message.includes("prompts/orphan-tone.md")),
    `expected [UNREFERENCED RULE/CONFIG] for prompts/orphan-tone.md:\n${alertMsgs}`,
  );

  // Must catch 01a2235 T22 exact early-return guard in apply/values.mjs!
  assert.ok(
    alerts.some(a =>
      a.kind === "rule-reader-guarded"
      && a.message.includes("[RULE READER GUARDED BY EARLY RETURN: apply/values.mjs:7 before reading me/writing/answers-guide.md:9]"),
    ),
    `expected exact 01a2235 T22 early-return alert:\n${alertMsgs}`,
  );

  // Also surfaced inside verify.closeout()
  const closeout = await runVerifyCloseout({ cwd: root, runMutants: false });
  assert.ok(
    (closeout.ruleConfigFindings ?? []).some(f => f.kind === "rule-reader-guarded" && f.ruleFile === "me/writing/answers-guide.md"),
    `expected verify.closeout ruleConfigFindings to include early-return guard: ${JSON.stringify(closeout.ruleConfigFindings)}`,
  );
});

// ---------------------------------------------------------------------------
// 5. Flying-Car Zone 4A — `refs("index.db", { view: "state" })` + Ambient `diff(seams)`
// ---------------------------------------------------------------------------
test("5. refs(view:'state') rejects generic targets, catches multi-writer/timer/sync-SQLite risks on index.db, and auto-attaches to diff(seams)", async (t) => {
  const root = makeTempGitRepo("wave-i2-state-map-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeAndStage(root, "src/gc.ts", [
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("index.db");',
    "export function startGc() {",
    "  setInterval(() => {",
    '    db.exec("VACUUM");',
    "  }, 30_000);",
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/proxy.ts", [
    'import http from "node:http";',
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("index.db");',
    "export function startProxy() {",
    "  return http.createServer((req, res) => {",
    '    db.prepare("INSERT INTO reqs(url) VALUES (?)").run(req.url ?? "/");',
    '    res.end("ok");',
    "  });",
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/cli.ts", [
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("index.db");',
    "export function purgeOld() {",
    '  db.exec("DELETE FROM reqs WHERE id < 10");',
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/health.ts", [
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("index.db");',
    "export function checkHealth() {",
    '  return db.prepare("SELECT COUNT(*) AS n FROM reqs").get();',
    "}",
  ].join("\n") + "\n");

  // Comment-only mention must NEVER be classified as a writer or reader!
  writeAndStage(root, "src/comments-only.ts", [
    '// Previously wrote to "index.db" with writeFileSync("index.db", "x")',
    "export const noop = true;",
  ].join("\n") + "\n");

  gitCommitAll(root, "init");

  const pi = makeFakePi();
  registerRefsTool(pi);
  const refsTool = pi.tool("refs");

  // Generic 1-word target rejected cleanly
  const genericRes = await refsTool.execute("st-gen", { target: "id", view: "state" }, undefined, undefined, { cwd: root });
  assert.equal(genericRes.isError, true);
  assert.equal(genericRes.structuredContent.ok, false);
  assert.match(genericRes.structuredContent.error, /too generic/i);

  // Real shared DB target
  const dbRes = await refsTool.execute("st-db", { target: "index.db", view: "state" }, undefined, undefined, { cwd: root });
  assert.equal(dbRes.structuredContent.ok, true);
  const state = dbRes.structuredContent.state;
  const textLines = dbRes.content[0].text.split("\n");
  assert.ok(textLines.length <= 18, `state map must stay <= 18 lines, got ${textLines.length}:\n${dbRes.content[0].text}`);

  const writerFiles = new Set(state.writers.map(w => w.path));
  assert.ok(writerFiles.has("src/gc.ts") && writerFiles.has("src/proxy.ts") && writerFiles.has("src/cli.ts"),
    `expected 3 writer files, got: ${JSON.stringify([...writerFiles])}`);
  assert.equal(writerFiles.has("src/comments-only.ts"), false, "comment-only mention must not appear as writer");
  assert.ok(state.readers.some(r => r.path === "src/health.ts"), "expected src/health.ts as reader");
  assert.ok(state.writers.some(w => w.path === "src/gc.ts" && w.contexts.includes("timer/interval")), "expected timer/interval on src/gc.ts");
  assert.ok(state.writers.some(w => w.path === "src/proxy.ts" && w.contexts.includes("sync-sqlite") && w.contexts.includes("http-handler")),
    "expected sync-sqlite + http-handler on src/proxy.ts");
  assert.ok(state.risks.some(r => /multi-writer/i.test(r)), `expected multi-writer risk: ${JSON.stringify(state.risks)}`);
  assert.ok(state.risks.some(r => /sync-sqlite/i.test(r)), `expected sync-sqlite risk: ${JSON.stringify(state.risks)}`);

  // Ambient `[STATE MAP]` auto-attaches to `diff({ view: "seams" })` when modifying code touching `index.db`!
  writeAndStage(root, "src/proxy.ts", [
    'import http from "node:http";',
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("index.db");',
    "export function startProxy() {",
    "  return http.createServer((req, res) => {",
    '    db.prepare("INSERT INTO reqs(url) VALUES (?)").run(req.url ?? "/v2");',
    '    res.end("ok-v2");',
    "  });",
    "}",
  ].join("\n") + "\n");

  const seamsRes = await computeSeamDigest({ root });
  assert.equal(seamsRes.ok, true);
  assert.ok((seamsRes.seams.stateMaps ?? []).some(sm => sm.target === "index.db"), "expected ambient stateMap for index.db in diff(seams)");
  assert.match(seamsRes.text, /\[STATE MAP: index\.db\]/, `expected [STATE MAP: index.db] block in diff(seams) text:\n${seamsRes.text}`);
});

// ---------------------------------------------------------------------------
// 6. Flying-Car Zone 4B — `world.trim` CoW Hunk Ablation + `verify.closeout()` Advisory
// ---------------------------------------------------------------------------
test("6. world.trim catches redundant _merge_overlapping hunk, preserves essential bugfix hunk, never auto-deletes without apply:true, and verify.closeout omits noisy [TRIM ADVISORY]", async (t) => {
  const root = makeTempGitRepo("wave-i2-trim-diff-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeAndStage(root, "package.json", '{"name":"trim-demo","type":"module"}\n');
  writeAndStage(root, "src/ranges.mjs", [
    "export function spanLength(start, end) {",
    "  return end - start;",
    "}",
    "",
    "export function clampRange(val, min, max) {",
    "  if (val < min) return min;",
    "  if (val > max) return max;",
    "  return val;",
    "}",
    "",
    "export function normalizeTag(tag) {",
    "  return String(tag).trim().toLowerCase();",
    "}",
    "",
    "export function formatWindow(start, end) {",
    "  return `${start}..${end}`;",
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "tests/ranges.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { spanLength } from "../src/ranges.mjs";',
    "",
    'test("spanLength is inclusive of both endpoints", () => {',
    "  assert.equal(spanLength(10, 15), 6);",
    "});",
  ].join("\n") + "\n");

  gitCommitAll(root, "init buggy spanLength");

  // Uncommitted edit with 2 independent hunks:
  //   Hunk 1 (ESSENTIAL bugfix): `return end - start + 1;`
  //   Hunk 2 (REDUNDANT trial-and-error clutter): unused `_merge_overlapping` helper at bottom
  const dirtyRanges = [
    "export function spanLength(start, end) {",
    "  return end - start + 1;",
    "}",
    "",
    "export function clampRange(val, min, max) {",
    "  if (val < min) return min;",
    "  if (val > max) return max;",
    "  return val;",
    "}",
    "",
    "export function normalizeTag(tag) {",
    "  return String(tag).trim().toLowerCase();",
    "}",
    "",
    "export function formatWindow(start, end) {",
    "  return `${start}..${end}`;",
    "}",
    "",
    "function _merge_overlapping(intervals) {",
    "  return intervals.slice().sort((a, b) => a[0] - b[0]);",
    "}",
  ].join("\n") + "\n";
  writeAndStage(root, "src/ranges.mjs", dirtyRanges);

  // Register full extension to verify `world.trim` bridge op wiring!
  const pi = makeFakePi();
  jeitoCodeweavePiExtension(pi);
  const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
  const trimOp = bridge?.get("world.trim");
  assert.equal(typeof trimOp, "function", "world.trim bridge op must be registered in index.ts");

  // 6a. Dry-run (apply omitted) -> classifies both hunks accurately and performs ZERO disk writes!
  const dryRes = await trimOp({ cwd: root, test: "node --test tests/ranges.test.mjs" }, { cwd: root });
  assert.equal(dryRes.ok, true, dryRes.text);
  assert.equal(dryRes.status, "complete");
  assert.equal(dryRes.applied, false);
  assert.equal(dryRes.essentialHunks.length, 1, `expected 1 essential hunk: ${dryRes.text}`);
  assert.match(dryRes.essentialHunks[0].addedLines.join("\n"), /end - start \+ 1/);
  assert.equal(dryRes.redundantHunks.length, 1, `expected 1 redundant hunk: ${dryRes.text}`);
  assert.match(dryRes.redundantHunks[0].addedLines.join("\n"), /_merge_overlapping/);
  assert.match(dryRes.redundantHunks[0].message, /kept 100% of tests green/);
  assert.equal(readFileSync(join(root, "src/ranges.mjs"), "utf8"), dirtyRanges, "world.trim must NEVER auto-delete without apply:true");

  // 6b. Explicit apply:true -> strips ONLY _merge_overlapping while keeping essential bugfix!
  const appliedRes = await runTrimDiff({ cwd: root, test: "node --test tests/ranges.test.mjs", apply: true });
  assert.equal(appliedRes.ok, true, appliedRes.text);
  assert.equal(appliedRes.applied, true);
  const afterTrim = readFileSync(join(root, "src/ranges.mjs"), "utf8");
  assert.match(afterTrim, /end - start \+ 1/, "essential bugfix hunk must remain intact");
  assert.doesNotMatch(afterTrim, /_merge_overlapping/, "redundant _merge_overlapping hunk must be stripped on apply:true");

  // 6c. verify.closeout() omits noisy [TRIM ADVISORY] on >=4 prod diff hunks (Wave J2)
  writeAndStage(root, "src/ranges.mjs", [
    "export function spanLength(start, end) {",
    "  return end - start + 1;",
    "}",
    "",
    "export function clampRange(val, min, max) {",
    "  if (val <= min) return min;",
    "  if (val >= max) return max;",
    "  return val;",
    "}",
    "",
    "export function normalizeTag(tag) {",
    "  return String(tag ?? '').trim().toLowerCase();",
    "}",
    "",
    "export function formatWindow(start, end) {",
    "  return `[${start}..${end}]`;",
    "}",
  ].join("\n") + "\n");

  const closeout = await runVerifyCloseout({ cwd: root, runMutants: false });
  assert.equal(closeout.ok, true, JSON.stringify(closeout));
  assert.equal(closeout.trimAdvisory, undefined, `expected no noisy trimAdvisory: ${JSON.stringify(closeout)}`);
});

// ---------------------------------------------------------------------------
// 7. Blocker 1 Regression — `grep` `runIndexedRankedFallback` `glob` & `paths` Scope Integrity
// ---------------------------------------------------------------------------
test("7. Blocker 1: grep ranked + zero-match auto-ranked fallback strictly enforce paths and positive/negated/comma globs", async () => {
  const pi = makeFakePi();
  registerGrepTool(pi, { isCodemodeCall: () => true });
  const grepTool = pi.tool("grep");

  const extractRankedFiles = (res) => {
    const txt = String(res.content?.[0]?.text ?? "");
    return [...txt.matchAll(/^### \[([^#\]]+)#[A-F0-9]+\]/gm)].map(m => m[1]);
  };

  // 7a. Zero-match auto-ranked fallback with `paths: ["extensions/shell"]` (non-question query routed matches -> 0 -> ranked fallback)
  const autoScoped = await grepTool.execute(
    "b1-auto-paths",
    { pattern: "CodemodeSharedStore persist session values", paths: ["extensions/shell"] },
    undefined,
    undefined,
    { cwd: REPO_ROOT },
  );
  assert.notEqual(autoScoped.isError, true, autoScoped.content?.[0]?.text);
  const autoFiles = extractRankedFiles(autoScoped);
  assert.ok(autoFiles.length > 0, `expected ranked hits inside extensions/shell:\n${autoScoped.content?.[0]?.text}`);
  for (const fp of autoFiles) {
    assert.ok(fp.startsWith("extensions/shell/"), `auto-ranked leaked outside extensions/shell: ${fp}`);
  }

  // 7b. Question query with `paths: ["extensions/shell"]`
  const qScoped = await grepTool.execute(
    "b1-q-paths",
    { pattern: "how does state map detect writers and readers", paths: ["extensions/shell"] },
    undefined,
    undefined,
    { cwd: REPO_ROOT },
  );
  assert.notEqual(qScoped.isError, true);
  for (const fp of extractRankedFiles(qScoped)) {
    assert.ok(fp.startsWith("extensions/shell/"), `question ranked leaked outside extensions/shell: ${fp}`);
  }

  // 7c. Positive extension glob `*.rs`
  const rsOnly = await grepTool.execute(
    "b1-glob-rs",
    { pattern: "how does pi_nav search and score ranked symbols", output: "ranked", glob: "*.rs" },
    undefined,
    undefined,
    { cwd: REPO_ROOT },
  );
  assert.notEqual(rsOnly.isError, true);
  const rsFiles = extractRankedFiles(rsOnly);
  assert.ok(rsFiles.length > 0, `expected .rs ranked hits:\n${rsOnly.content?.[0]?.text}`);
  for (const fp of rsFiles) {
    assert.ok(fp.endsWith(".rs"), `glob:'*.rs' leaked non-Rust file: ${fp}`);
  }

  // 7d. Directory glob `extensions/shell/**`
  const shellGlob = await grepTool.execute(
    "b1-glob-shell",
    { pattern: "how does CodemodeSharedStore persist cm store", output: "ranked", glob: "extensions/shell/**" },
    undefined,
    undefined,
    { cwd: REPO_ROOT },
  );
  assert.notEqual(shellGlob.isError, true);
  const shellFiles = extractRankedFiles(shellGlob);
  assert.ok(shellFiles.length > 0, `expected extensions/shell/** hits:\n${shellGlob.content?.[0]?.text}`);
  for (const fp of shellFiles) {
    assert.ok(fp.startsWith("extensions/shell/"), `glob:'extensions/shell/**' leaked file: ${fp}`);
  }

  // 7e. Negated glob `!*state-map*` AND comma-separated `*.ts,!*state-map*`
  for (const globSpec of ["!*state-map*", "*.ts,!*state-map*"]) {
    const negRes = await grepTool.execute(
      `b1-glob-neg-${globSpec}`,
      { pattern: "how does buildStateMap detect writers and readers", output: "ranked", glob: globSpec },
      undefined,
      undefined,
      { cwd: REPO_ROOT },
    );
    assert.notEqual(negRes.isError, true);
    const negFiles = extractRankedFiles(negRes);
    assert.ok(negFiles.length > 0, `expected hits for glob:${globSpec}`);
    for (const fp of negFiles) {
      assert.equal(fp.includes("state-map"), false, `glob:'${globSpec}' leaked excluded file: ${fp}`);
      if (globSpec.startsWith("*.ts,")) {
        assert.ok(fp.endsWith(".ts"), `glob:'${globSpec}' leaked non-.ts file: ${fp}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 8. Blocker 2 Regression — `rule-reachability.ts` Defensive Guards, Balanced Parens, Hoisted Constants & Ecosystem Configs
// ---------------------------------------------------------------------------
test("8. Blocker 2: rule-reachability ignores defensive input/existence guards, handles balanced/multi-line parens & hoisted constants, and skips ecosystem configs", (t) => {
  const root = makeTempGitRepo("wave-i2-b2-rules-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 8a. Ecosystem CONVENTION_HOST_LOADED coverage
  const ecosystemFiles = [
    "pnpm-workspace.yaml",
    ".github/dependabot.yml",
    ".github/ISSUE_TEMPLATE/bug.md",
    ".prettierrc.yaml",
    "prettier.config.mjs",
    "eslint.config.mjs",
    ".eslintrc.cjs",
    ".editorconfig",
    ".mcp.json",
    ".vscode/extensions.json",
    ".husky/pre-commit",
    "biome.jsonc",
    "renovate.json",
    "turbo.json",
    "nx.json",
    "vitest.config.ts",
    "jest.config.cjs",
    "docker-compose.prod.yml",
    "compose.override.yml",
  ];
  for (const rel of ecosystemFiles) {
    assert.equal(classifyNonCodeFileRole(rel), "CONVENTION_HOST_LOADED", `expected CONVENTION_HOST_LOADED for ${rel}`);
  }

  // 8b. Defensive input/existence guards (JS + Python) must produce ZERO false alarms!
  writeAndStage(root, "prompts/safe-js.md", "Safe JS rule.\n");
  writeAndStage(root, "prompts/safe-py.md", "Safe Python rule.\n");
  writeAndStage(root, "src/safe-loader.ts", [
    'import { existsSync, readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "",
    "export function loadSafeRule(dir: string, filePath?: string) {",
    "  if (!dir) return '';",
    '  if (typeof dir !== "string") return "";',
    "  if (!existsSync(dir)) return '';",
    '  const target = filePath ?? join(dir, "prompts/safe-js.md");',
    "  if (!filePath && !existsSync(target)) return '';",
    '  return readFileSync(join(dir, "prompts/safe-js.md"), "utf8");',
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/safe_loader.py", [
    "import os",
    "from pathlib import Path",
    "",
    "def load_safe_py(root):",
    "    if not root:",
    '        return ""',
    '    rule_path = os.path.join(root, "prompts/safe-py.md")',
    "    if not os.path.exists(rule_path):",
    '        return ""',
    "    if not Path(root).exists():",
    '        return ""',
    '    return open(os.path.join(root, "prompts/safe-py.md")).read()',
  ].join("\n") + "\n");

  // 8c. Balanced parens (`opts.isProgressive()`), multi-line `if (...)`, AND hoisted module constant (`RULE_PATH`) MUST be caught!
  writeAndStage(root, "prompts/balanced-guard.md", "Rule behind method-call guard.\n");
  writeAndStage(root, "prompts/multiline-guard.md", "Rule behind multi-line guard.\n");
  writeAndStage(root, "prompts/hoisted-const.md", "Rule behind hoisted constant.\n");

  writeAndStage(root, "src/flagged-loaders.ts", [
    'import { existsSync, readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "",
    'const HOISTED_RULE_PATH = "prompts/hoisted-const.md";',
    "",
    "export function loadBalanced(root: string, opts: any) {",
    "  if (!root || !existsSync(root)) return '';",
    '  if (opts.isProgressive()) return "base";',
    '  return readFileSync(join(root, "prompts/balanced-guard.md"), "utf8");',
    "}",
    "",
    "export function loadMultiline(root: string, opts: any) {",
    "  if (",
    "    opts.mode === 'fast' &&",
    "    !opts.includeExtra()",
    "  ) {",
    '    return "fast-base";',
    "  }",
    '  return readFileSync(join(root, "prompts/multiline-guard.md"), "utf8");',
    "}",
    "",
    "export function loadHoisted(root: string, opts: any) {",
    "  if (opts.skipRules) {",
    '    return "";',
    "  }",
    '  return readFileSync(join(root, HOISTED_RULE_PATH), "utf8");',
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  writeAndStage(root, ".github/dependabot.yml", "version: 2\nupdates: []\n");

  const findings = auditRuleConfigReachability(root, [
    "pnpm-workspace.yaml",
    ".github/dependabot.yml",
    "prompts/safe-js.md",
    "prompts/safe-py.md",
    "prompts/balanced-guard.md",
    "prompts/multiline-guard.md",
    "prompts/hoisted-const.md",
  ]);

  // Zero false alarms on defensive JS/Python loaders & ecosystem configs
  for (const clean of ["pnpm-workspace.yaml", ".github/dependabot.yml", "prompts/safe-js.md", "prompts/safe-py.md"]) {
    assert.equal(
      findings.some(f => f.ruleFile === clean),
      false,
      `expected ZERO findings for ${clean}, got: ${JSON.stringify(findings)}`,
    );
  }

  // Balanced paren `opts.isProgressive()` caught (and NOT skipped by preceding `!root || !existsSync(root)`)
  const bal = findings.find(f => f.ruleFile === "prompts/balanced-guard.md" && f.kind === "rule-reader-guarded");
  assert.ok(bal, `expected balanced-paren guard finding:\n${JSON.stringify(findings, null, 2)}`);
  assert.equal(bal.guard, "opts.isProgressive()");

  // Multi-line `if (...)` caught cleanly without truncation
  const ml = findings.find(f => f.ruleFile === "prompts/multiline-guard.md" && f.kind === "rule-reader-guarded");
  assert.ok(ml, `expected multi-line guard finding:\n${JSON.stringify(findings, null, 2)}`);
  assert.match(ml.guard ?? "", /opts\.mode === 'fast' && !opts\.includeExtra\(\)/);

  // Hoisted module constant `HOISTED_RULE_PATH` followed into `loadHoisted`
  const hoisted = findings.find(f => f.ruleFile === "prompts/hoisted-const.md" && f.kind === "rule-reader-guarded");
  assert.ok(hoisted, `expected hoisted constant guard finding:\n${JSON.stringify(findings, null, 2)}`);
  assert.equal(hoisted.guard, "opts.skipRules");
});

// ---------------------------------------------------------------------------
// 9. Blocker 3 Regression — `state-map.ts` `this.<prop>` Class Scoping, Zero Prose/Test Noise & Per-Target `sync-sqlite`
// ---------------------------------------------------------------------------
test("9. Blocker 3: state-map tracks class this.<prop> writers (cm-store.json), rejects prose/fixture/test noise, and scopes sync-sqlite strictly to SQLite targets", async (t) => {
  // 9a. Live real-repo verification on `cm-store.json`
  const cmStore = await buildStateMap("cm-store.json", { cwd: REPO_ROOT });
  assert.equal(cmStore.ok, true);
  assert.ok(
    cmStore.writers.some(w => w.path === "extensions/shell/codemode-store.ts" && w.preview.includes("renameSync") && w.line < 655),
    `expected CodemodeSharedStore writer in extensions/shell/codemode-store.ts:\n${cmStore.text}`,
  );
  assert.equal(
    cmStore.writers.some(w => w.path === "extensions/shell/codemode-store.ts" && w.line >= 665),
    false,
    `must NOT attribute CodemodeCellStore (cm-cells.json) writes to cm-store.json:\n${cmStore.text}`,
  );
  assert.equal(
    [...cmStore.writers, ...cmStore.readers].some(s => s.path.endsWith("state-map.ts")),
    false,
    `must NEVER treat state-map.ts:153 help template string as a reader/writer:\n${cmStore.text}`,
  );
  assert.equal(
    [...cmStore.writers, ...cmStore.readers].some(s => s.isTest),
    false,
    `must exclude test files from prod cm-store.json map:\n${cmStore.text}`,
  );
  assert.equal(
    [...cmStore.writers, ...cmStore.readers].some(s => s.contexts.includes("sync-sqlite")),
    false,
    `cm-store.json must NEVER be tagged sync-sqlite:\n${cmStore.text}`,
  );

  // 9b. Live real-repo verification on `package.json` — ZERO sync-sqlite tags
  const pkgMap = await buildStateMap("package.json", { cwd: REPO_ROOT });
  assert.equal(pkgMap.ok, true);
  assert.equal(
    [...pkgMap.writers, ...pkgMap.readers].filter(s => s.contexts.includes("sync-sqlite")).length,
    0,
    `package.json must NEVER be tagged sync-sqlite:\n${pkgMap.text}`,
  );

  // 9c. Synthetic multi-class + unrelated-DatabaseSync + quoted-fixture isolation check
  const root = makeTempGitRepo("wave-i2-b3-state-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeAndStage(root, "src/stores.ts", [
    'import { DatabaseSync } from "node:sqlite";',
    'import { readFileSync, writeFileSync, renameSync } from "node:fs";',
    'import { join } from "node:path";',
    "",
    'export const unrelatedDb = new DatabaseSync(":memory:");',
    "",
    "export class AlphaStore {",
    "  filePath: string;",
    "  constructor(dir: string) {",
    '    this.filePath = join(dir, "alpha.json");',
    "  }",
    "  save(data: string) {",
    "    writeFileSync(this.filePath, data);",
    "  }",
    "  load() {",
    '    return readFileSync(this.filePath, "utf8");',
    "  }",
    "}",
    "",
    "export class BetaStore {",
    "  filePath: string;",
    "  constructor(dir: string) {",
    '    this.filePath = join(dir, "beta.json");',
    "  }",
    "  save(tmp: string) {",
    "    renameSync(tmp, this.filePath);",
    "  }",
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/help.ts", [
    'export const HELP = `Example: writeFileSync("alpha.json", "{}")`;',
    'export const ERR = "Failed to locate alpha.json in workspace";',
  ].join("\n") + "\n");

  writeAndStage(root, "tests/alpha.test.ts", [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync("alpha.json", "test");',
  ].join("\n") + "\n");

  gitCommitAll(root, "init");

  const alpha = await buildStateMap("alpha.json", { cwd: root });
  assert.equal(alpha.ok, true);
  assert.equal(alpha.writers.length, 1, `expected exactly 1 writer (AlphaStore.save), got:\n${alpha.text}`);
  assert.equal(alpha.writers[0].path, "src/stores.ts");
  assert.match(alpha.writers[0].preview, /writeFileSync\(this\.filePath/);
  assert.equal(alpha.writers[0].contexts.includes("sync-sqlite"), false, "unrelated DatabaseSync import must not tag alpha.json");
  assert.equal(alpha.readers.length, 1, `expected exactly 1 reader (AlphaStore.load), got:\n${alpha.text}`);
  assert.equal([...alpha.writers, ...alpha.readers].some(s => s.path === "src/help.ts"), false, "help/example strings must not pollute state map");
  assert.equal([...alpha.writers, ...alpha.readers].some(s => s.path === "tests/alpha.test.ts"), false, "test file must be excluded by default");
});

// ---------------------------------------------------------------------------
// 10. Blocker 4 Regression — Ambient `diff(seams)` `[STATE MAP]` Hunk-Scoped, Comment-Stripped & Manifest-Excluded
// ---------------------------------------------------------------------------
test("10. Blocker 4: ambient diff(seams) [STATE MAP] ignores comments, untouched lines, non-IO error strings, and manifest/lock files", async (t) => {
  const root = makeTempGitRepo("wave-i2-b4-seams-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Two writers to `shared.db` AND two writers to `package.json` / `pnpm-lock.yaml` / `Cargo.toml`
  writeAndStage(root, "src/writer-a.ts", [
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("shared.db");',
    "export function writeA(v: string) {",
    '  db.prepare("INSERT INTO kv(v) VALUES (?)").run(v);',
    "}",
    "export function helperA() {",
    "  return 1;",
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/writer-b.ts", [
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("shared.db");',
    "export function writeB() {",
    '  db.exec("DELETE FROM kv");',
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/manifest-a.ts", [
    'import { writeFileSync } from "node:fs";',
    "export function bumpA() {",
    '  writeFileSync("package.json", "{}");',
    '  writeFileSync("pnpm-lock.yaml", "lockfileVersion: 9\\n");',
    '  writeFileSync("Cargo.toml", "[package]\\n");',
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/manifest-b.ts", [
    'import { writeFileSync } from "node:fs";',
    "export function bumpB() {",
    '  writeFileSync("package.json", "{}");',
    '  writeFileSync("pnpm-lock.yaml", "lockfileVersion: 9\\n");',
    '  writeFileSync("Cargo.toml", "[package]\\n");',
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/notes.ts", "export const msg = 'hello';\n");

  gitCommitAll(root, "init");

  // Case A: Edit ONLY an unrelated function in writer-a.ts + add a comment mentioning "shared.db" in notes.ts
  // + edit manifest-a.ts touching package.json/pnpm-lock.yaml/Cargo.toml -> ZERO [STATE MAP] alerts!
  writeAndStage(root, "src/writer-a.ts", [
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("shared.db");',
    "export function writeA(v: string) {",
    '  db.prepare("INSERT INTO kv(v) VALUES (?)").run(v);',
    "}",
    "export function helperA() {",
    "  return 2;",
    "}",
  ].join("\n") + "\n");

  writeAndStage(root, "src/notes.ts", [
    '// Comment mentioning "shared.db" must never trigger [STATE MAP]',
    'export const msg = "Notice: shared.db is mentioned only in prose";',
  ].join("\n") + "\n");

  writeAndStage(root, "src/manifest-a.ts", [
    'import { writeFileSync } from "node:fs";',
    "export function bumpA() {",
    '  writeFileSync("package.json", "{\\"v\\":2}");',
    '  writeFileSync("pnpm-lock.yaml", "lockfileVersion: 9\\n# updated\\n");',
    '  writeFileSync("Cargo.toml", "[package]\\nversion = \\"0.2.0\\"\\n");',
    "}",
  ].join("\n") + "\n");

  const cleanSeams = await computeSeamDigest({ root });
  assert.equal(cleanSeams.ok, true);
  assert.equal(
    (cleanSeams.seams.stateMaps ?? []).length,
    0,
    `expected ZERO ambient stateMaps for comment/untouched-hunk/manifest edits, got: ${JSON.stringify(cleanSeams.seams.stateMaps?.map(s => s.target))}`,
  );
  assert.equal(
    cleanSeams.seams.alerts.some(a => a.kind === "shared-state-writers"),
    false,
    `expected ZERO shared-state-writers alerts:\n${cleanSeams.text}`,
  );

  // Case B: Now actually edit the DB write hunk in writer-a.ts -> `[STATE MAP: shared.db]` DOES attach!
  writeAndStage(root, "src/writer-a.ts", [
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("shared.db");',
    "export function writeA(v: string) {",
    '  db.prepare("INSERT INTO kv(v) VALUES (?)").run(v.trim());',
    "}",
    "export function helperA() {",
    "  return 2;",
    "}",
  ].join("\n") + "\n");

  const activeSeams = await computeSeamDigest({ root });
  assert.equal(activeSeams.ok, true);
  assert.ok(
    (activeSeams.seams.stateMaps ?? []).some(sm => sm.target === "shared.db"),
    `expected ambient stateMap for shared.db when DB hunk is modified:\n${activeSeams.text}`,
  );
});
