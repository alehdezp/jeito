import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerEditTool } from "../src/tools/edit.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import {
  buildMinimalSectionText,
  computeMinimalLineHunks,
  renderRewriteTemplate,
} from "../src/core/ast-relational-edit.ts";
import {
  MAX_PARKED_BYTES_PER_SESSION,
  MAX_PARKED_SESSIONS,
  ParkedPatchStore,
  parkedPatchStore,
} from "../src/core/parked-patch-store.ts";
import { computeSignatureCascade, diffExportedSignatures } from "../src/core/signature-cascade.ts";
import { buildDocsClaimsLedger } from "../src/core/docs-claims-view.ts";
import { astGrepWithPiNav, graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { shutdownLspValidation } from "../src/core/lsp-validation.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { canonicalExistingPath } from "../src/core/path-resolve.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(def) {
      tools.set(def.name, def);
    },
    tool(name) {
      const found = tools.get(name);
      if (!found) throw new Error(`Tool not registered: ${name}`);
      return found;
    },
  };
}

// ---------------------------------------------------------------------------
// [P0-1] CRLF + UTF-8 BOM Byte-Offset Integrity & Secret-Path Guard in [AST]
// ---------------------------------------------------------------------------
test("P0-1: [AST] preserves CRLF & UTF-8 BOM without byte-offset drift and refuses secret paths", async (t) => {
  const root = makeTempDir("v9-w25a-p01-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "p01-fixture" }));
  mkdirSync(join(root, "src"), { recursive: true });

  const winFile = join(root, "src/win.ts");
  const winContent = "\uFEFFconst a = 1;\r\nconst b = 2;\r\nconst c = oldFn(3);\r\nconst d = oldFn(4);\r\n";
  writeFileSync(winFile, winContent, "utf8");

  const envFile = join(root, ".env");
  writeFileSync(envFile, "API_KEY=oldFn(123)\n", "utf8");

  const pi = makeFakePi();
  registerEditTool(pi);
  const editTool = pi.tool("edit");
  const ctx = { cwd: root };

  // 1. CRLF + UTF-8 BOM rewrite must slice exact spans with zero offset shift
  const res = await editTool.execute(
    "tc-p01-crlf",
    {
      input: [
        "[AST src/win.ts]",
        "REWRITE: oldFn($X) => newFn($X)",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(res.isError, false, `expected clean CRLF+BOM AST edit, got: ${res.content[0].text}`);
  const afterWin = readFileSync(winFile, "utf8");
  assert.equal(
    afterWin,
    "\uFEFFconst a = 1;\r\nconst b = 2;\r\nconst c = newFn(3);\r\nconst d = newFn(4);\r\n",
  );

  // 2. Secret-path refusal on [AST .env] and [CALLERS OF .env::API_KEY]
  const secretAst = await editTool.execute(
    "tc-p01-sec1",
    { input: "[AST .env]\nREWRITE: oldFn($X) => leaked($X)" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(secretAst.isError, true);
  assert.match(secretAst.content[0].text, /secret\/credential file/i);
  assert.equal(readFileSync(envFile, "utf8"), "API_KEY=oldFn(123)\n");

  const secretCallers = await editTool.execute(
    "tc-p01-sec2",
    { input: "[CALLERS OF .env::API_KEY]\nREWRITE: API_KEY($X) => LEAK($X)" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(secretCallers.isError, true);
  assert.match(secretCallers.content[0].text, /secret\/credential file/i);
});

// ---------------------------------------------------------------------------
// [P0-2] Nested AST Matches (fn(fn(1,2), 3) & fn(fn(...spread), 3)) + CJS require
// ---------------------------------------------------------------------------
test("P0-2: nested fn(fn(1,2),3) rewrites bottom-up, nested fn(fn(...spread),3) parks as residue, and multi-line CJS require is skipped", async (t) => {
  const root = makeTempDir("v9-w25a-p02-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "p02-fixture" }));
  mkdirSync(join(root, "src"), { recursive: true });

  writeFileSync(
    join(root, "src/pricing.ts"),
    "export function applyDiscount(amt: number, pct: number): number { return amt - pct; }\n",
  );
  const nestedOkFile = join(root, "src/nested-ok.ts");
  writeFileSync(
    nestedOkFile,
    [
      'import { applyDiscount } from "./pricing.ts";',
      "export const total = applyDiscount(applyDiscount(100, 20), 10);",
    ].join("\n") + "\n",
  );
  const cjsFile = join(root, "src/cjs-caller.js");
  writeFileSync(
    cjsFile,
    [
      "const {",
      "  applyDiscount: disc,",
      '} = require("./pricing.ts");',
      "module.exports = disc(50, 5);",
    ].join("\n") + "\n",
  );

  const pi = makeFakePi();
  registerEditTool(pi);
  const editTool = pi.tool("edit");
  const ctx = { cwd: root, sessionManager: { getSessionId: () => "sess-p02" } };

  // 1. Clean nested call + multi-line CJS require destructuring -> commits atomically!
  const resOk = await editTool.execute(
    "tc-p02-ok",
    {
      input: [
        "[CALLERS OF src/pricing.ts::applyDiscount]",
        "REWRITE: applyDiscount($A, $B) => applyDiscount({ amt: $A, pct: $B })",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(resOk.isError, false, `expected clean nested+CJS rewrite, got: ${resOk.content[0].text}`);
  assert.equal(
    readFileSync(nestedOkFile, "utf8"),
    [
      'import { applyDiscount } from "./pricing.ts";',
      "export const total = applyDiscount({ amt: applyDiscount({ amt: 100, pct: 20 }), pct: 10 });",
    ].join("\n") + "\n",
  );
  assert.match(readFileSync(cjsFile, "utf8"), /disc\(\{ amt: 50, pct: 5 \}\)/);

  // 2. Nested spread residue `fn(fn(...spreadArgs), 10)` MUST NOT pass exhaustiveness!
  const root2 = makeTempDir("v9-w25a-p02-spread-");
  t.after(() => rmSync(root2, { recursive: true, force: true }));
  writeFileSync(join(root2, "package.json"), JSON.stringify({ name: "p02-spread" }));
  mkdirSync(join(root2, "src"), { recursive: true });
  writeFileSync(
    join(root2, "src/pricing.ts"),
    "export function applyDiscount(amt: number, pct: number): number { return amt - pct; }\n",
  );
  const spreadFile = join(root2, "src/nested-spread.ts");
  const spreadOrig = [
    'import { applyDiscount } from "./pricing.ts";',
    "export function run(spreadArgs: [number, number]) {",
    "  return applyDiscount(applyDiscount(...spreadArgs), 10);",
    "}",
  ].join("\n") + "\n";
  writeFileSync(spreadFile, spreadOrig);

  const resSpread = await editTool.execute(
    "tc-p02-spread",
    {
      input: [
        "[CALLERS OF src/pricing.ts::applyDiscount]",
        "REWRITE: applyDiscount($A, $B) => applyDiscount({ amt: $A, pct: $B })",
      ].join("\n"),
    },
    undefined,
    undefined,
    { cwd: root2, sessionManager: { getSessionId: () => "sess-p02-spread" } },
  );
  assert.equal(resSpread.isError, true, "nested spread call must refuse atomic commit as residue");
  assert.match(resSpread.content[0].text, /patch_draft_/);
  assert.match(resSpread.content[0].text, /spread/i);
  assert.equal(readFileSync(spreadFile, "utf8"), spreadOrig, "0 disk writes when nested spread residue is detected");
  parkedPatchStore.clear("sess-p02-spread");
});

// ---------------------------------------------------------------------------
// [P0-3] buildMinimalSectionText Exact Myers/LCS Line Hunks
// ---------------------------------------------------------------------------
test("P0-3: canceling shrink+expand (lineDelta === 0) and same-file intermediate residue emit exact disjoint Myers hunks", async (t) => {
  // 1. Unit check on canceling multi-line shrink (3L->1L) + expand (1L->3L) with net lineDelta === 0
  const before = [
    "const header = true;",
    "const a = oldFn(",
    "  1,",
    "  2",
    ");",
    "const untouched1 = 'keep-1';",
    "const untouched2 = 'keep-2';",
    "const untouched3 = 'keep-3';",
    "const b = oldFn(3, 4);",
    "const footer = true;",
  ];
  const after = [
    "const header = true;",
    "const a = newFn(1, 2);",
    "const untouched1 = 'keep-1';",
    "const untouched2 = 'keep-2';",
    "const untouched3 = 'keep-3';",
    "const b = newFn(",
    "  3,",
    "  4",
    ");",
    "const footer = true;",
  ];
  assert.equal(before.length, after.length, "test fixture must have net lineDelta === 0");
  const hunks = computeMinimalLineHunks(before, after);
  assert.equal(hunks.length, 2, `expected 2 disjoint hunks, got: ${JSON.stringify(hunks)}`);
  assert.deepEqual(hunks[0], { beforeStart: 2, beforeCount: 4, newLines: ["const a = newFn(1, 2);"] });
  assert.deepEqual(hunks[1], {
    beforeStart: 9,
    beforeCount: 1,
    newLines: ["const b = newFn(", "  3,", "  4", ");"],
  });

  // 2. End-to-end [AST] edit with canceling shrink+expand commits exact lines with zero duplication/drop
  const root = makeTempDir("v9-w25a-p03-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "p03-fixture" }));
  mkdirSync(join(root, "src"), { recursive: true });
  const filePath = join(root, "src/cancel.ts");
  writeFileSync(filePath, before.join("\n") + "\n");

  const pi = makeFakePi();
  registerEditTool(pi);
  const editTool = pi.tool("edit");
  const res = await editTool.execute(
    "tc-p03-cancel",
    {
      input: [
        "[AST src/cancel.ts]",
        "REWRITE: oldFn(1, 2) => newFn(1, 2)",
        "REWRITE:",
        "-oldFn(3, 4)",
        "+newFn(",
        "+  3,",
        "+  4",
        "+)",
      ].join("\n"),
    },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.equal(res.isError, false, `expected clean edit: ${res.content[0].text}`);
  assert.equal(readFileSync(filePath, "utf8"), after.join("\n") + "\n");

  // 3. Same-file untouched residue between two multi-line expansions -> RESUME succeeds with zero overlap!
  const root2 = makeTempDir("v9-w25a-p03-resume-");
  t.after(() => rmSync(root2, { recursive: true, force: true }));
  writeFileSync(join(root2, "package.json"), JSON.stringify({ name: "p03-resume" }));
  mkdirSync(join(root2, "src"), { recursive: true });
  writeFileSync(join(root2, "src/fn.ts"), "export function fn(a: number, b: number) { return a + b; }\n");
  const mixedFile = join(root2, "src/mixed.ts");
  writeFileSync(
    mixedFile,
    [
      'import { fn } from "./fn.ts";',
      "export const x = fn(1, 2);",
      "export const keepA = 100;",
      "export const r = fn(...([3, 4] as [number, number]));",
      "export const keepB = 200;",
      "export const y = fn(5, 6);",
    ].join("\n") + "\n",
  );
  const sessId = "sess-p03-resume";
  const parked = await editTool.execute(
    "tc-p03-park",
    {
      input: [
        "[CALLERS OF src/fn.ts::fn]",
        "REWRITE:",
        "-fn($A, $B)",
        "+fn({",
        "+  a: $A,",
        "+  b: $B,",
        "+})",
      ].join("\n"),
    },
    undefined,
    undefined,
    { cwd: root2, sessionManager: { getSessionId: () => sessId } },
  );
  assert.equal(parked.isError, true);
  const draftId = parked.details.parkedDraftId;
  const residueHash = parked.details.residue[0].hash;
  assert.ok(draftId && residueHash);

  const resumed = await editTool.execute(
    "tc-p03-resume",
    {
      input: [
        `RESUME ${draftId}`,
        `[src/mixed.ts#${residueHash}]`,
        "REPLACE MATCH:",
        "-export const r = fn(...([3, 4] as [number, number]));",
        "+export const r = fn({ a: 3, b: 4 });",
      ].join("\n"),
    },
    undefined,
    undefined,
    { cwd: root2, sessionManager: { getSessionId: () => sessId } },
  );
  assert.equal(resumed.isError, false, `RESUME with same-file residue must succeed without hunk overlap: ${resumed.content[0].text}`);
  const finalMixed = readFileSync(mixedFile, "utf8");
  assert.match(finalMixed, /a: 1,\n\s+b: 2/);
  assert.match(finalMixed, /export const r = fn\(\{ a: 3, b: 4 \}\);/);
  assert.match(finalMixed, /a: 5,\n\s+b: 6/);
  parkedPatchStore.clear(sessId);
});

// ---------------------------------------------------------------------------
// [P1-7] UTF-8 `"€"` AST Pattern & Non-Hanging Multi-Variadic Backtracking
// ---------------------------------------------------------------------------
test("P1-7: AST pattern with multi-byte UTF-8 '€' matches cleanly and multi-variadic non-match does not hang", async (t) => {
  const root = makeTempDir("v9-w25a-p17-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const eurRes = await astGrepWithPiNav({
    root,
    pattern: 'formatCurrency($AMT, "€")',
    suppliedFiles: [
      { path: "src/money.ts", text: 'formatCurrency(100, "€");\nformatCurrency(200, "$");\n' },
    ],
  });
  assert.equal(eurRes.ok, true);
  assert.equal(eurRes.matches.length, 1);
  assert.equal(eurRes.matches[0].captures.AMT.text, "100");

  const t0 = performance.now();
  const bigArr = "[" + "1,".repeat(400) + "2]";
  const expRes = await astGrepWithPiNav({
    root,
    pattern: "[$$$A, $$$B, $$$C, 999999]",
    suppliedFiles: [{ path: "src/big.ts", text: `const x = ${bigArr};\n` }],
  });
  const elapsed = performance.now() - t0;
  assert.equal(expRes.ok, true);
  assert.equal(expRes.matches.length, 0);
  assert.ok(elapsed < 2_000, `expected memoized multi-variadic non-match < 2s, took ${elapsed.toFixed(1)}ms`);
});

// ---------------------------------------------------------------------------
// [P1-8a] Single-Pass renderRewriteTemplate (`$$$REST` containing `$A`)
// ---------------------------------------------------------------------------
test("P1-8a: renderRewriteTemplate never double-substitutes $A inside $$$REST and trims empty variadic commas", () => {
  const mk = (text, isMulti = false) => ({ text, startByte: 0, endByte: text.length, startLine: 1, endLine: 1, isMulti });
  assert.equal(
    renderRewriteTemplate("call2($A, $$$REST)", { A: mk("42"), REST: mk("$A", true) }),
    "call2(42, $A)",
  );
  assert.equal(
    renderRewriteTemplate("call2($A, $$$REST)", { A: mk("42"), REST: mk("", true) }),
    "call2(42)",
  );
  assert.equal(
    renderRewriteTemplate("call2($$$HEAD, $B)", { HEAD: mk("", true), B: mk("99") }),
    "call2(99)",
  );
  assert.equal(
    renderRewriteTemplate("call2($$$A, $$$B)", { A: mk("1", true), B: mk("", true) }),
    "call2(1)",
  );
  assert.equal(
    renderRewriteTemplate("call2($A, $B)", { A: mk("$B"), B: mk("99") }),
    "call2($B, 99)",
  );
});

// ---------------------------------------------------------------------------
// [P1-11b] ParkedPatchStore Session & Byte LRU Caps
// ---------------------------------------------------------------------------
test("P1-11b: ParkedPatchStore caps tracked sessions (<= 32 LRU) and per-session bytes (<= 16 MiB LRU)", () => {
  const store = new ParkedPatchStore();
  for (let i = 0; i < MAX_PARKED_SESSIONS + 8; i++) {
    store.park({
      sessionId: `sess-${i}`,
      cwd: "/tmp",
      totalSections: 2,
      failedPaths: ["b.ts"],
      files: [{
        canonicalPath: "/tmp/a.ts",
        absolutePath: "/tmp/a.ts",
        display: "a.ts",
        operation: "edit",
        beforeHash: "11111111",
        beforeDigest: "d",
        afterNormalized: "x",
        rawSectionText: "[a.ts#11111111]\nREPLACE 1:\n+x",
      }],
    });
  }
  assert.equal(store.sessionCount(), MAX_PARKED_SESSIONS);
  assert.equal(store.list("sess-0").length, 0, "oldest session must be evicted by LRU");
  assert.equal(store.list(`sess-${MAX_PARKED_SESSIONS + 7}`).length, 1);

  // Per-session 16 MiB byte cap
  const bigPayload = "A".repeat(6 * 1024 * 1024); // 6 MiB each -> 3rd draft (18 MiB) must evict 1st!
  const d1 = store.park({
    sessionId: "heavy",
    cwd: "/tmp",
    totalSections: 2,
    failedPaths: ["b.ts"],
    files: [{
      canonicalPath: "/tmp/h1.ts",
      absolutePath: "/tmp/h1.ts",
      display: "h1.ts",
      operation: "edit",
      beforeHash: "11111111",
      beforeDigest: "d1",
      afterNormalized: "",
      rawSectionText: bigPayload,
    }],
  });
  const d2 = store.park({
    sessionId: "heavy",
    cwd: "/tmp",
    totalSections: 2,
    failedPaths: ["b.ts"],
    files: [{
      canonicalPath: "/tmp/h2.ts",
      absolutePath: "/tmp/h2.ts",
      display: "h2.ts",
      operation: "edit",
      beforeHash: "22222222",
      beforeDigest: "d2",
      afterNormalized: "",
      rawSectionText: bigPayload,
    }],
  });
  const d3 = store.park({
    sessionId: "heavy",
    cwd: "/tmp",
    totalSections: 2,
    failedPaths: ["b.ts"],
    files: [{
      canonicalPath: "/tmp/h3.ts",
      absolutePath: "/tmp/h3.ts",
      display: "h3.ts",
      operation: "edit",
      beforeHash: "33333333",
      beforeDigest: "d3",
      afterNormalized: "",
      rawSectionText: bigPayload,
    }],
  });
  assert.ok(store.sessionBytes("heavy") <= MAX_PARKED_BYTES_PER_SESSION);
  assert.equal(store.get("heavy", d1.id), undefined, "oldest draft evicted to stay under 16 MiB cap");
  assert.ok(store.get("heavy", d2.id));
  assert.ok(store.get("heavy", d3.id));
});

// ---------------------------------------------------------------------------
// [B1] refs Value-Alias Coverage (`const calc: any = calculateItemTotal;`)
// ---------------------------------------------------------------------------
test("B1: refs includes non-call value aliases (`const calc: any = calculateItemTotal;`, object props, callbacks) and marks them as Residue", async (t) => {
  const root = makeTempDir("v9-w25a-b1-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "b1-fixture" }));
  mkdirSync(join(root, "src/pricing"), { recursive: true });
  mkdirSync(join(root, "src/api"), { recursive: true });
  mkdirSync(join(root, "src/wholesale"), { recursive: true });

  writeFileSync(
    join(root, "src/pricing/totals.ts"),
    "export function calculateItemTotal(unitCents: number, qty: number): number { return unitCents * qty; }\n",
  );
  writeFileSync(
    join(root, "src/api/checkout.ts"),
    [
      'import { calculateItemTotal } from "../pricing/totals.ts";',
      "export const a = calculateItemTotal(100, 2);",
      "export const b = calculateItemTotal(200, 3);",
      "export const c = calculateItemTotal(300, 4);",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src/wholesale/bulk.ts"),
    [
      'import { calculateItemTotal } from "../pricing/totals.ts";',
      "export const mapped = [1, 2].map(calculateItemTotal);",
      "export const registry = { fn: calculateItemTotal };",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src/api/legacy-webhook.ts"),
    [
      'import { calculateItemTotal } from "../pricing/totals.ts";',
      "export function handleWebhook(payload: any) {",
      "  const calc: any = calculateItemTotal;",
      "  return calc(payload.price, payload.qty);",
      "}",
    ].join("\n") + "\n",
  );

  await graphSyncWithPiNav({ root, timeoutMs: 5_000 });

  const pi = makeFakePi();
  registerRefsTool(pi);
  const refsTool = pi.tool("refs");
  const res = await refsTool.execute(
    "tc-b1-refs",
    { target: "src/pricing/totals.ts::calculateItemTotal" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.ok(!res.isError, res.content[0].text);
  const callerPaths = res.structuredContent.callers.items.map(c => `${c.path}:${c.line}`);
  assert.ok(
    callerPaths.some(p => p.includes("legacy-webhook.ts:3")),
    `refs must include value alias legacy-webhook.ts:3, got callers=${JSON.stringify(callerPaths)}`,
  );
  assert.ok(
    callerPaths.some(p => p.includes("bulk.ts:3")),
    `refs must include object property alias bulk.ts:3, got callers=${JSON.stringify(callerPaths)}`,
  );
  const sites = res.structuredContent.sites ?? [];
  const legacySite = sites.find(s => s.path.includes("legacy-webhook.ts") && s.line === 3);
  assert.ok(legacySite, `expected legacy-webhook.ts:3 in AST sites: ${JSON.stringify(sites)}`);
  assert.equal(legacySite.isResidue, true);
  assert.equal(legacySite.shape, "value alias");
});

// ---------------------------------------------------------------------------
// [B4] docs_search(view: "claims") Honesty & Prescriptive Polarity Conflicts
// ---------------------------------------------------------------------------
test("B4: docs_search(view:'claims') detects reject-vs-coerce polarity conflicts and never emits exhaustiveLiteralZero alongside active hits", async (t) => {
  const root = makeTempDir("v9-w25a-b4-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "docs/notes"), { recursive: true });
  mkdirSync(join(root, "docs/catalog"), { recursive: true });
  writeFileSync(
    join(root, "docs/notes/yaml-note-a.md"),
    [
      "# YAML Country Parsing Note A",
      "",
      "For legacy YAML 1.1 payloads, our validator should automatically coerce `false` back into `\"NO\"` so Norwegian shipments do not break!",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "docs/notes/yaml-note-b.md"),
    [
      "# YAML Country Parsing Note B",
      "",
      "Boolean country values such as `false` MUST be rejected as invalid input and never coerced to `'NO'`.",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "docs/catalog/sku-001.md"),
    "# SKU 001\n\nStandard shipping container.\n",
  );

  // 1. Direct unit check on buildDocsClaimsLedger
  const ledger = buildDocsClaimsLedger(
    "YAML country boolean false NO coercion",
    [
      {
        path: "docs/notes/yaml-note-a.md",
        readSelector: "docs/notes/yaml-note-a.md:1..3",
        label: "YAML Country Parsing Note A",
        startLine: 1,
        endLine: 3,
        authorityRole: "current",
        finalScore: 10,
      },
      {
        path: "docs/notes/yaml-note-b.md",
        readSelector: "docs/notes/yaml-note-b.md:1..3",
        label: "YAML Country Parsing Note B",
        startLine: 1,
        endLine: 3,
        authorityRole: "current",
        finalScore: 10,
      },
    ],
    root,
  );
  assert.ok(ledger.conflicts.length >= 1, `expected polarity conflict, got: ${JSON.stringify(ledger)}`);
  assert.equal(ledger.conflicts[0].kind, "rule_conflict");

  // 2. End-to-end docs_search(view: "claims") never emits exhaustiveLiteralZero=true alongside active hits
  const pi = makeFakePi();
  registerDocsSearchTool(pi);
  const docsTool = pi.tool("docs_search");
  const claimsRes = await docsTool.execute(
    "tc-b4-claims",
    { query: "YAML country code Norway boolean coercion", view: "claims", scope: "docs/notes" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.ok(!claimsRes.isError, claimsRes.content[0].text);
  const claimsText = claimsRes.content[0].text;
  assert.match(claimsText, /active=2/);
  assert.match(claimsText, /conflicts=[1-9]/, `expected conflict detected in claims output:\n${claimsText}`);
  assert.equal(claimsText.includes("exhaustiveLiteralZero=true"), false, `must not emit exhaustiveLiteralZero=true with active hits:\n${claimsText}`);
  assert.equal(claimsRes.structuredContent.corpus.exhaustiveLiteralZero, false);

  // 3. True zero-hit literal query in docs/catalog still proves exhaustiveLiteralZero === true
  const zeroRes = await docsTool.execute(
    "tc-b4-zero",
    { query: "webhook-signing-v1", scope: "docs/catalog" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.equal(zeroRes.structuredContent.hits.length, 0);
  assert.equal(zeroRes.structuredContent.corpus.exhaustiveLiteralZero, true);
});

// ---------------------------------------------------------------------------
// [B5] signature-cascade.ts `export type { ... }` Re-Exports & Batch Wording
// ---------------------------------------------------------------------------
test("B5: signature-cascade treats `export type { ... } from` as exported (0 false removed warnings) and uses clear batch caller wording", async (t) => {
  const before = [
    "export interface WindowSnapshot { start: number; end: number; }",
    "export type QuotaStatus = 'ok' | 'limited';",
    "export function checkQuota(id: string): QuotaStatus { return 'ok'; }",
  ].join("\n") + "\n";
  const after = [
    "export type { WindowSnapshot, QuotaStatus } from './shared.ts';",
    "export function checkQuota(id: string): QuotaStatus { return 'ok'; }",
  ].join("\n") + "\n";
  const delta = diffExportedSignatures("src/quota.ts", before, after);
  assert.equal(delta.kind, "none", `re-exported types must not trigger breaking removal: ${JSON.stringify(delta)}`);
  assert.equal(delta.breakingNotes.length, 0);

  // Multi-file batch edit covering all callers -> "all callers updated in batch (0 unedited callers remaining)"
  const root = makeTempDir("v9-w25a-b5-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "b5-fixture" }));
  mkdirSync(join(root, "src"), { recursive: true });
  const ownerFile = join(root, "src/totals.ts");
  const callerFile = join(root, "src/caller.ts");
  const ownerBefore = "export function calc(a: number, b: number): number { return a + b; }\n";
  const ownerAfter = "export function calc(opts: { a: number; b: number }): number { return opts.a + opts.b; }\n";
  writeFileSync(ownerFile, ownerAfter);
  writeFileSync(callerFile, 'import { calc } from "./totals.ts";\nexport const x = calc({ a: 1, b: 2 });\n');
  await graphSyncWithPiNav({ root, timeoutMs: 5_000 });

  const ownerCanon = canonicalExistingPath(ownerFile);
  const callerCanon = canonicalExistingPath(callerFile);
  const cascade = await computeSignatureCascade({
    cwd: root,
    absolutePath: ownerCanon,
    canonicalPath: ownerCanon,
    display: "src/totals.ts",
    beforeText: ownerBefore,
    afterText: ownerAfter,
    batchEditedPaths: new Set([ownerCanon, callerCanon]),
  });
  assert.equal(cascade.delta.kind, "breaking");
  assert.match(cascade.packetText ?? "", /all callers updated in batch \(0 unedited callers remaining\)/);
});

// ---------------------------------------------------------------------------
// [B7] edit({ lsp: true }) JSON Convenience Flag
// ---------------------------------------------------------------------------
test("B7: edit({ lsp: true }) enables CHECK LSP automatically and validates boolean type", async (t) => {
  const root = makeTempDir("v9-w25a-b7-");
  t.after(async () => { await shutdownLspValidation(); });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "b7-fixture" }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }));
  mkdirSync(join(root, "src"), { recursive: true });
  const file = join(root, "src/pagination.ts");
  const orig = "export function endOffset(start: number, pageSize: number): number {\n  return start + pageSize - 1;\n}\n";
  writeFileSync(file, orig);
  const canon = canonicalExistingPath(file);
  const hash = computeTag(orig);
  snapshots.record(canon, orig, [1, 2, 3]);

  const pi = makeFakePi();
  registerEditTool(pi);
  const editTool = pi.tool("edit");

  // Invalid non-boolean lsp fails cleanly
  const bad = await editTool.execute(
    "tc-b7-bad",
    { input: `[src/pagination.ts#${hash}]\nREPLACE 2:\n+  return start + pageSize;`, lsp: "yes" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.equal(bad.structuredContent.ok, false);
  assert.match(bad.content[0].text, /edit lsp must be a boolean/i);

  // Valid edit({ input, verify, lsp: true }) runs atomic edit + verify + LSP in 1 turn
  const res = await editTool.execute(
    "tc-b7-ok",
    {
      input: `[src/pagination.ts#${hash}]\nREPLACE 2:\n+  return start + pageSize;`,
      verify: "node -e 'process.exit(0)'",
      lsp: true,
    },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.equal(res.isError, false, `expected clean edit+verify+lsp: ${res.content[0].text}`);
  assert.equal(res.structuredContent.verify?.ok, true);
  assert.equal(res.details.files[0].confirmation.lsp, "clean", "edit({ lsp: true }) must run LSP validation and mark confirmation.lsp='clean'");
  assert.match(readFileSync(file, "utf8"), /return start \+ pageSize;/);

  // Introducing a real TypeScript type error with `lsp: true` surfaces LSP diagnostics inline!
  const hash2 = res.details.files[0].hash;
  const broken = await editTool.execute(
    "tc-b7-type-err",
    {
      input: `[src/pagination.ts#${hash2}]\nREPLACE 2:\n+  return "bad-type";`,
      lsp: true,
    },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.match(broken.content[0].text, /LSP src\/pagination\.ts:.*diagnostics/i);
  assert.match(broken.content[0].text, /not assignable to type 'number'/i);
});
