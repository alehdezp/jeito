// V5 Iteration 2 Log-Proven Fixes — Comprehensive Regression Suite
// Covers Fixes 1–6 in codeweave-pi (Fix 3 prelude, Fix 5 bash output, and Fix 7 textbook live in extensions/shell/codemode-adapter.test.mjs).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import { invalidateEdgesCache } from "../src/core/edges-footer.ts";
import { runVerifyClaims } from "../src/core/epistemic-verify.ts";
import { graphCoupled } from "../src/core/graph-primitives.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { buildPostEditTelemetry, resetUnreadDependentsTelemetry } from "../src/core/unread-dependents.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function commitAll(dir, message) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

function makeFakePi() {
  const tools = new Map();
  const events = new Map();
  return {
    tools,
    events,
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerShortcut() {},
    registerEntryRenderer() {},
    appendEntry() {},
    getActiveTools() { return []; },
    getAllTools() { return [...tools.values()]; },
    setActiveTools() {},
    on(event, handler) {
      const list = events.get(event) ?? [];
      list.push(handler);
      events.set(event, list);
    },
  };
}

// ---------------------------------------------------------------------------
// Fix 1: Split grep default output:"matches", rankedRenderAllowance <= 4000,
//        graph.coupled kind/limit filter, refs scoped coupled.complete
// ---------------------------------------------------------------------------
test("Fix 1: split grep defaults to matches, clamps rankedRenderAllowance <= 4000 in codemode, graph.coupled filters kind, and refs scopes coupled.complete", async (t) => {
  const root = makeTempDir("v5-iter2-fix1-");
  const prevSplit = process.env.JEITO_SPLIT_REFS;
  t.after(() => {
    if (prevSplit === undefined) delete process.env.JEITO_SPLIT_REFS;
    else process.env.JEITO_SPLIT_REFS = prevSplit;
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "native", "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });

  writeFileSync(join(root, "src", "bridge.ts"), "export function resolveImportsWithPiNav(x: string) { return 'wire_token_alpha_99:' + x; }\n");
  writeFileSync(join(root, "src", "caller.ts"), "import { resolveImportsWithPiNav } from './bridge.ts';\nexport const out = resolveImportsWithPiNav('a');\n");
  writeFileSync(join(root, "native", "src", "wire.rs"), "pub fn handle_wire_token_alpha_99() -> &'static str { \"wire_token_alpha_99\" }\n");
  writeFileSync(join(root, "src", "co1.json"), '{"v": 1}\n');
  writeFileSync(join(root, "src", "co2.json"), '{"v": 1}\n');
  writeFileSync(join(root, "src", "unrelated.ts"), "export const u = 0;\n");
  writeFileSync(join(root, "docs", "notes.md"), "# Notes\n\nSee `src/bridge.ts` and `resolveImportsWithPiNav`.\n");
  commitAll(root, "init");

  for (let i = 1; i <= 7; i++) {
    writeFileSync(join(root, "src", "unrelated.ts"), `export const u = ${i};\n`);
    commitAll(root, `unrelated ${i}`);
  }
  for (let i = 1; i <= 3; i++) {
    writeFileSync(join(root, "src", "bridge.ts"), `export function resolveImportsWithPiNav(x: string) { return 'wire_token_alpha_99:' + x; } // ${i}\n`);
    writeFileSync(join(root, "src", "co1.json"), `{"v": ${i + 1}}\n`);
    writeFileSync(join(root, "src", "co2.json"), `{"v": ${i + 1}}\n`);
    commitAll(root, `coupled ${i}`);
  }

  // 1a. Default mode (JEITO_SPLIT_REFS unset): split grep + refs registered; grep({ pattern }) defaults to output:"matches"
  delete process.env.JEITO_SPLIT_REFS;
  const pi = makeFakePi();
  jeitoCodeweavePiExtension(pi);
  assert.equal(pi.tools.has("refs"), true, "refs must register by default");
  const grepTool = pi.tools.get("grep");
  const splitOut = await grepTool.execute("cm-split-1", { pattern: "resolveImportsWithPiNav" }, undefined, undefined, { cwd: root });
  assert.equal(splitOut.structuredContent.mode, "matches", "split grep with omitted output must default to matches");
  assert.ok(Array.isArray(splitOut.structuredContent.matches) && splitOut.structuredContent.matches.length >= 2);

  // 1b. inCodemode ranked grep (both split & JEITO_SPLIT_REFS=0) clamps rankedRenderAllowance <= 4000 and never crashes native pi-nav!
  const seenAllowances = [];
  const piMock = makeFakePi();
  registerGrepTool(piMock, {
    splitRefs: false,
    isCodemodeCall: id => id.startsWith("cm-"),
    callNative: async (req) => {
      if (req.args && "rankedRenderAllowance" in req.args) {
        seenAllowances.push(req.args.rankedRenderAllowance);
      }
      return {
        text: "No matches.",
        structured: { data: { matches: [], sourceRows: [] }, diagnostics: [], completeness: { complete: true, returned: 0 } },
      };
    },
  });
  await piMock.tools.get("grep").execute("cm-ranked-mock", { pattern: "resolveImportsWithPiNav", output: "ranked" }, undefined, undefined, { cwd: root });
  assert.ok(seenAllowances.length >= 1, "should pass rankedRenderAllowance to native");
  for (const allowance of seenAllowances) {
    assert.ok(Number.isInteger(allowance) && allowance >= 1 && allowance <= 4_000, `allowance must be 1..4000, got ${allowance}`);
  }

  // Real native pi-nav call inside codemode with explicit output:"ranked" must NOT throw invalid_argument
  process.env.JEITO_SPLIT_REFS = "0";
  const piRealLegacy = makeFakePi();
  registerGrepTool(piRealLegacy, { isCodemodeCall: id => id.startsWith("cm-") });
  const realRanked = await piRealLegacy.tools.get("grep").execute(
    "cm-real-ranked",
    { pattern: "resolveImportsWithPiNav" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.notEqual(realRanked.structuredContent.status, "error", `inCodemode ranked grep must not fail: ${realRanked.content[0]?.text}`);
  assert.doesNotMatch(realRanked.content[0]?.text ?? "", /rankedRenderAllowance must be an integer/i);
  delete process.env.JEITO_SPLIT_REFS;

  // 1c. graph.coupled(path, { kind, limit }) filters by kind and respects limit
  const ffiOnly = await graphCoupled("src/bridge.ts", { cwd: root, kind: "ffi_wire", limit: 10 });
  assert.equal(ffiOnly.ok, true);
  assert.ok(ffiOnly.items.length >= 1 && ffiOnly.items.every(i => i.kind === "ffi_wire"));

  const docOnly = await graphCoupled("src/bridge.ts", { cwd: root, kind: "doc_citation", limit: 10 });
  assert.equal(docOnly.ok, true);
  assert.ok(docOnly.items.length >= 1 && docOnly.items.every(i => i.kind === "doc_citation"));

  const coOnly = await graphCoupled("src/bridge.ts", { cwd: root, kind: "git_cochange", limit: 1 });
  assert.equal(coOnly.ok, true);
  assert.equal(coOnly.items.length, 1);
  assert.equal(coOnly.items[0].kind, "git_cochange");
  assert.ok(coOnly.total >= 2);
  assert.equal(coOnly.complete, false);

  // 1d. refs.ts scopes coupled.complete:false inside coupled without downgrading top-level status/complete
  const piRefs = makeFakePi();
  registerRefsTool(piRefs);
  const refsRes = await piRefs.tools.get("refs").execute("refs-scoped", {
    target: "src/bridge.ts:resolveImportsWithPiNav",
    include: ["imports", "callers", "docs", "coupled"],
    limit: 1,
  }, undefined, undefined, { cwd: root });
  assert.equal(refsRes.structuredContent.ok, true);
  assert.equal(refsRes.structuredContent.imports.complete, true);
  assert.equal(refsRes.structuredContent.callers.complete, true);
  assert.equal(refsRes.structuredContent.docs.complete, true);
  assert.equal(refsRes.structuredContent.coupled.complete, false, "coupled should report its own partial completeness");
  assert.equal(refsRes.structuredContent.complete, true, "top-level complete must stay true when only coupled exceeded limit");
  assert.equal(refsRes.structuredContent.status, "success", "top-level status must stay success when only coupled exceeded limit");
});

// ---------------------------------------------------------------------------
// Fix 2: Bare tools.read("big-file.ts") keeps >400L summary rule in codemode
// ---------------------------------------------------------------------------
test("Fix 2: bare >400L read in codemode returns compact structural summary + edges while :full, :raw, and line ranges deliver full content", async (t) => {
  const root = makeTempDir("v5-iter2-fix2-");
  t.after(() => {
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "helper.ts"), "export const HELPER = 42;\n");
  const funcs = ['import { HELPER } from "./helper.ts";'];
  for (let i = 1; i <= 300; i++) {
    funcs.push(`export function fn_${i}(x: number): number {`);
    funcs.push(`  const a = x + ${i};`);
    funcs.push(`  const b = a * HELPER;`);
    funcs.push(`  return b - ${i};`);
    funcs.push("}");
  }
  const bigSource = funcs.join("\n") + "\n"; // 1,501 lines, ~40 KB
  writeFileSync(join(root, "src", "big.ts"), bigSource);

  const pi = makeFakePi();
  registerReadTool(pi, undefined, { isCodemodeCall: id => id.startsWith("cm-") });
  const readTool = pi.tools.get("read");
  const ctx = { cwd: root };

  // Bare read in codemode: summarized outline (< 12 KB), NOT 40 KB full dump!
  const bare = await readTool.execute("cm-bare", { path: "src/big.ts" }, undefined, undefined, ctx);
  assert.equal(bare.structuredContent.ok, true);
  assert.equal(bare.structuredContent.summarized, true);
  assert.ok(bare.structuredContent.text.length < 15 * 1024, `expected compact outline, got ${bare.structuredContent.text.length} chars`);
  assert.ok(bare.structuredContent.edges?.imports.includes("src/helper.ts"), "bare codemode outline must still attach edges");

  // Explicit :full in codemode: full numbered file
  const full = await readTool.execute("cm-full", { path: "src/big.ts:full" }, undefined, undefined, ctx);
  assert.equal(full.structuredContent.ok, true);
  assert.equal(full.structuredContent.complete, true);
  assert.equal(full.structuredContent.summarized, undefined);
  assert.ok(full.structuredContent.text.length >= bigSource.length);

  // Explicit line range in codemode: exact lines delivered
  const ranged = await readTool.execute("cm-range", { path: "src/big.ts:1..600" }, undefined, undefined, ctx);
  assert.equal(ranged.structuredContent.ok, true);
  assert.equal(ranged.structuredContent.complete, true);
  assert.match(ranged.structuredContent.text, /600:/);

  // Explicit :raw in codemode: exact raw source
  const raw = await readTool.execute("cm-raw", { path: "src/big.ts:raw" }, undefined, undefined, ctx);
  assert.equal(raw.structuredContent.ok, true);
  assert.equal(raw.structuredContent.text, bigSource);
});

// ---------------------------------------------------------------------------
// Fix 3 (codeweave-pi side): Batched tools.read({ paths }) sets ok on every file
// ---------------------------------------------------------------------------
test("Fix 3: batched read structuredContent sets boolean ok on every files[] entry and top-level ok", async (t) => {
  const root = makeTempDir("v5-iter2-fix3-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "b.ts"), "export const b = 2;\n");

  const pi = makeFakePi();
  registerReadTool(pi, undefined, { isCodemodeCall: id => id.startsWith("cm-") });
  const readTool = pi.tools.get("read");

  const batch = await readTool.execute("cm-batch", { paths: ["a.ts", "missing.ts", "b.ts"] }, undefined, undefined, { cwd: root });
  assert.equal(batch.structuredContent.ok, true);
  assert.equal(batch.structuredContent.files.length, 3);
  assert.equal(batch.structuredContent.files[0].ok, true);
  assert.equal(batch.structuredContent.files[0].path, "a.ts");
  assert.equal(batch.structuredContent.files[1].ok, false);
  assert.equal(batch.structuredContent.files[1].status, "error");
  assert.equal(batch.structuredContent.files[2].ok, true);
  assert.equal(batch.structuredContent.files[2].path, "b.ts");
});

// ---------------------------------------------------------------------------
// Fix 4: verify.claims deterministically resolves path::slug#level & path:slug#level
// ---------------------------------------------------------------------------
test("Fix 4: verify.claims deterministically verifies path::slug#level and path:slug#level without noisy BM25 dumps", async (t) => {
  const root = makeTempDir("v5-iter2-fix4-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(
    join(root, "docs", "automatic-workflow.md"),
    [
      "# Implemented Runtime Flows",
      "",
      "Overview of runtime flows.",
      "",
      "## 6. Structural blocks",
      "",
      "Structural blocks certify whole functions and classes.",
      "",
      "## 7. Other section",
      "",
      "Unrelated notes.",
    ].join("\n") + "\n",
  );
  // Seed many extra noisy docs to ensure BM25 is NOT dumped on deterministic hits
  for (let i = 1; i <= 5; i++) {
    writeFileSync(
      join(root, "docs", `noise-${i}.md`),
      `# Noise ${i}\n\nImplemented Runtime Flows Structural blocks ${"filler prose ".repeat(200)}\n`,
    );
  }

  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  try {
    const res = await runVerifyClaims({
      cwd: root,
      claims: [
        "docs/automatic-workflow.md::implemented-runtime-flows/6-structural-blocks#2",
        "docs/automatic-workflow.md:implemented-runtime-flows/6-structural-blocks#2",
        "docs/automatic-workflow.md::implemented-runtime-flows/does-not-exist#2",
      ],
    });
    assert.equal(res.ok, true);

    // Claim 0 (double-colon ::)
    assert.equal(res.results[0].status, "verified");
    assert.ok(res.results[0].deterministicChecks.some(c => c.kind === "section" && c.ok === true));
    assert.equal(res.results[0].evidence.length, 1, "must NOT dump noisy BM25 evidence on deterministically verified section");
    assert.equal(res.results[0].evidence[0].path, "docs/automatic-workflow.md");
    assert.ok(res.results[0].evidence[0].excerpt.length <= 300);

    // Claim 1 (single-colon :)
    assert.equal(res.results[1].status, "verified");
    assert.ok(res.results[1].deterministicChecks.some(c => c.kind === "section" && c.ok === true));
    assert.equal(res.results[1].evidence.length, 1);

    // Claim 2 (missing section -> contradicted, zero BM25 dump)
    assert.equal(res.results[2].status, "contradicted");
    assert.ok(res.results[2].deterministicChecks.some(c => c.kind === "section" && c.ok === false));
    assert.equal(res.results[2].evidence.length, 0);
  } finally {
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
  }
});

// ---------------------------------------------------------------------------
// Fix 5 (edit.ts side): FORCE_COLOR stripped + tail-preserving verify truncation
// ---------------------------------------------------------------------------
test("Fix 5: edit verify strips inherited FORCE_COLOR (no Node NO_COLOR warning) and preserves final 2 KB tail on long output", async (t) => {
  const root = makeTempDir("v5-iter2-fix5-");
  const prevForceColor = process.env.FORCE_COLOR;
  t.after(() => {
    if (prevForceColor === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForceColor;
    snapshots.clear();
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  writeFileSync(join(root, "sample.ts"), "export const x = 1;\n");
  const pi = makeFakePi();
  registerReadTool(pi);
  registerEditTool(pi);
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");
  const ctx = { cwd: root };

  const r1 = await readTool.execute("r1", { path: "sample.ts" }, undefined, undefined, ctx);
  const hash1 = r1.structuredContent.hash;

  // Set FORCE_COLOR=1 in parent env and run a Node command emitting >6 KB with a trailing summary marker
  process.env.FORCE_COLOR = "1";
  const verifyCmd = `node -e "console.log('HEAD_START'); for (let i = 0; i < 300; i++) console.log('line-' + i + '-' + 'x'.repeat(25)); console.log('ℹ pass 42\\nℹ fail 0\\nTAIL_SUMMARY_END');"`;
  const e1 = await editTool.execute("e1", {
    input: `[sample.ts#${hash1}]\nREPLACE 1:\n+export const x = 2;`,
    verify: verifyCmd,
  }, undefined, undefined, ctx);

  assert.equal(e1.structuredContent.ok, true);
  assert.equal(e1.structuredContent.verify.ok, true);
  assert.doesNotMatch(e1.structuredContent.verify.output, /NO_COLOR.*ignored.*FORCE_COLOR/i, "must strip FORCE_COLOR so Node never emits NO_COLOR warning");
  const replyText = e1.content[0].text;
  assert.match(replyText, /HEAD_START/, "truncated verify output must keep head");
  assert.match(replyText, /\.\.\.\[verify middle omitted\]\.\.\./, "truncated verify output must show middle-omitted marker");
  assert.match(replyText, /ℹ pass 42[\s\S]*TAIL_SUMMARY_END/, "truncated verify output must preserve final 2 KB tail summary");
});

// ---------------------------------------------------------------------------
// Fix 6: Session-deduplicated [Edges] footer + symbol-scoped [unread dependents]
// ---------------------------------------------------------------------------
test("Fix 6: direct [Edges] deduplicates per session until edited, codemode keeps r.edges, and unread-dependents scopes to changedExports", async (t) => {
  const root = makeTempDir("v5-iter2-fix6-");
  t.after(() => {
    clearSessionSeenLedger();
    resetUnreadDependentsTelemetry();
    snapshots.clear();
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });
  writeFileSync(
    join(root, "src", "hub.ts"),
    [
      "export function alpha(x: number): number {",
      "  return x + 1;",
      "}",
      "export function beta(x: number): number {",
      "  return x + 2;",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(join(root, "src", "uses-alpha.ts"), "import { alpha } from './hub.ts';\nexport const a = alpha(1);\n");
  writeFileSync(join(root, "src", "uses-beta.ts"), "import { beta } from './hub.ts';\nexport const b = beta(2);\n");
  writeFileSync(
    join(root, "docs", "decisions", "hub-adr.md"),
    "---\ntitle: Hub ADR\ncode:\n  - src/hub.ts\n---\n# Hub ADR\n\nGoverns hub exports.\n",
  );

  const pi = makeFakePi();
  registerReadTool(pi, undefined, { isCodemodeCall: id => id.startsWith("cm-") });
  registerEditTool(pi, { isCodemodeCall: id => id.startsWith("cm-") });
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");
  const sessionCtx = { cwd: root, sessionManager: { getSessionId: () => "sess-iter2-edges" } };

  // 6a. First direct read emits [Edges]
  const d1 = await readTool.execute("d-1", { path: "src/hub.ts:1..3" }, undefined, undefined, sessionCtx);
  assert.match(d1.content[0].text, /\[Edges\]/, "first direct read must emit [Edges]");

  // Second direct read of another line range in same session suppresses duplicate [Edges]
  const d2 = await readTool.execute("d-2", { path: "src/hub.ts:4..6" }, undefined, undefined, sessionCtx);
  assert.doesNotMatch(d2.content[0].text, /\[Edges\]/, "repeat direct read in same session must suppress [Edges]");

  // Codemode read STILL receives structured r.edges
  const cm = await readTool.execute("cm-1", { path: "src/hub.ts:1..3" }, undefined, undefined, sessionCtx);
  assert.ok(cm.structuredContent.edges?.importers.includes("src/uses-alpha.ts"));

  // Editing src/hub.ts resets the session [Edges] deduplication so next direct read emits [Edges] again!
  const editOut = await editTool.execute("e-hub", {
    input: `[src/hub.ts#${d1.structuredContent.hash}]\nREPLACE 1:\n+export function alpha(x: number, y = 0): number {`,
  }, undefined, undefined, sessionCtx);
  assert.equal(editOut.structuredContent.ok, true);

  const d3 = await readTool.execute("d-3", { path: "src/hub.ts:1..3" }, undefined, undefined, sessionCtx);
  assert.match(d3.content[0].text, /\[Edges\]/, "direct read after edit must re-emit [Edges]");

  // 6b. Symbol-scoped [unread dependents]: editing `alpha` surfaces `uses-alpha.ts` + ADR, NOT `uses-beta.ts`!
  const telemetry = buildPostEditTelemetry({
    toolName: "edit",
    input: { input: `[src/hub.ts#${d1.structuredContent.hash}]\nREPLACE 1:\n+export function alpha(x: number, y = 0): number {` },
    details: editOut.details,
    structuredContent: editOut.structuredContent,
    content: editOut.content,
    isError: false,
  }, sessionCtx);

  assert.ok(telemetry, "should emit unread dependents telemetry");
  assert.ok(telemetry.unreadDependents.includes("src/uses-alpha.ts"), `expected uses-alpha.ts, got ${JSON.stringify(telemetry.unreadDependents)}`);
  assert.ok(!telemetry.unreadDependents.includes("src/uses-beta.ts"), `must exclude unrelated importer uses-beta.ts, got ${JSON.stringify(telemetry.unreadDependents)}`);
  assert.ok(telemetry.unreadDependents.includes("docs/decisions/hub-adr.md"), `must always preserve unread ADR code: link, got ${JSON.stringify(telemetry.unreadDependents)}`);
});
