import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyPatch, resetGoverningAdrNotesShown } from "../src/core/patch-apply.ts";
import { computeSignatureCascade } from "../src/core/signature-cascade.ts";
import { buildPostEditTelemetry, resetUnreadDependentsTelemetry } from "../src/core/unread-dependents.ts";
import { executeWrite } from "../src/core/write-core.ts";
import { extractAndRecordFailureContext } from "../src/tools/edit.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerGrepTool, extractFlowSymbolFromPattern } from "../src/tools/grep.ts";
import { registerLspValidateTool } from "../src/tools/lsp-validate.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerWriteTool } from "../src/tools/write.ts";
import { buildRepoPulseCard } from "../src/core/frozen-project-map.ts";
import { IMAGE_EXTENSIONS } from "../src/core/scan-policy.ts";
import { shutdownAllLspServices } from "../src/core/lsp-client.ts";
import { clearSessionSeenLedger, getSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { computeDigest, snapshots } from "../src/core/snapshot-store.ts";
import { canonicalMutationPath } from "../src/core/path-resolve.ts";
import { invalidateEdgesCache } from "../src/core/edges-footer.ts";
import { syncGraphPathsInBackground, graphQueryWithPiNav } from "../src/core/pi-nav-native.ts";
import { createCodemodeAdapter } from "../../shell/codemode-adapter.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(tool) { tools.set(tool.name, tool); },
    on() {},
    appendEntry() {},
    getActiveTools() { return [...tools.keys()]; },
    getAllTools() { return [...tools.values()]; },
  };
}

function makeCtx(cwd, sessionId) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
      getCwd: () => cwd,
    },
  };
}

// ============================================================================
// Net 1: Signature Cascade SessionSeenLedger dedupe + Behavioral-Shift Unseen Caller Net
// ============================================================================
test("Net 1a: computeSignatureCascade skips duplicate snippet lines for callers already in SessionSeenLedger", async (t) => {
  const root = makeTempDir("v87-net1-sig-");
  const sessionId = "v87-net1-sig-sess";
  t.after(() => {
    clearSessionSeenLedger(sessionId);
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });

  const libPath = join(root, "src", "lib.ts");
  const seenCallerPath = join(root, "src", "seen-caller.ts");
  const unseenCallerPath = join(root, "src", "unseen-caller.ts");
  const beforeLib = "export function calcPrice(cents: number): number {\n  return cents;\n}\n";
  const afterLib = "export function calcPrice(cents: number, currency: string): number {\n  return currency ? cents : 0;\n}\n";
  const seenBody = 'import { calcPrice } from "./lib.ts";\nexport const a = calcPrice(100);\n';
  const unseenBody = 'import { calcPrice } from "./lib.ts";\nexport const b = calcPrice(200);\n';

  writeFileSync(libPath, afterLib);
  writeFileSync(seenCallerPath, seenBody);
  writeFileSync(unseenCallerPath, unseenBody);

  // Mark seen-caller.ts as already read in SessionSeenLedger
  const ledger = getSessionSeenLedger(sessionId);
  const seenCanon = canonicalMutationPath(seenCallerPath);
  ledger.record({
    canonicalPath: seenCanon,
    displayPath: "src/seen-caller.ts",
    digest: computeDigest(seenBody),
    tag: "AABBCCDD",
    intervals: [{ start: 1, end: 2 }],
    fullDelivered: true,
  });

  const cascade = await computeSignatureCascade({
    cwd: root,
    absolutePath: libPath,
    canonicalPath: canonicalMutationPath(libPath),
    display: "src/lib.ts",
    beforeText: beforeLib,
    afterText: afterLib,
    sessionId,
    deadlineMs: 1200,
  });

  assert.ok(cascade.packetText, "expected breaking signature cascade packet");
  assert.match(cascade.packetText, /\[already in context: src\/seen-caller\.ts#AABBCCDD:/, "seen caller must collapse to pointer with 0 duplicate snippet lines");
  assert.doesNotMatch(cascade.packetText, /  2:export const a = calcPrice\(100\);/, "seen caller source line must not be duplicated");
  assert.match(cascade.packetText, /  2:export const b = calcPrice\(200\);/, "unseen caller must still inline ±2L snippet");
});

test("Net 1b: Behavioral-Shift Unseen Caller Net is silent on cosmetic body edits and high fan-out without edge risk, and inlines <=2 #HASH windows on real shifts", async (t) => {
  const root = makeTempDir("v87-net1-beh-");
  const sessionId = "v87-net1-beh-sess";
  t.after(() => {
    clearSessionSeenLedger(sessionId);
    resetUnreadDependentsTelemetry(sessionId);
    invalidateEdgesCache();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });

  const libPath = join(root, "src", "price.ts");
  writeFileSync(
    libPath,
    [
      "export function resolveDiscount(raw: number): number | null {",
      "  const clean = raw;",
      "  return clean;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "src", "c1.ts"), 'import { resolveDiscount } from "./price.ts";\nexport const x = resolveDiscount(10).toFixed(2);\n');
  writeFileSync(join(root, "src", "c2.ts"), 'import { resolveDiscount } from "./price.ts";\nexport const y = resolveDiscount(20);\n');
  writeFileSync(join(root, "src", "c3.ts"), 'import { resolveDiscount } from "./price.ts";\nexport const z = resolveDiscount(30);\n');

  const ctx = makeCtx(root, sessionId);

  // 1. Cosmetic comment edit inside exported function -> STRICT SILENCE
  const cosmetic = buildPostEditTelemetry({
    isError: false,
    input: { input: "[src/price.ts#11111111]\nREPLACE MATCH:\n-  const clean = raw;\n+  // normalize input\n+  const clean = raw;" },
    details: { files: [{ path: "src/price.ts", effect: "landed", status: "landed", changes: [{ coordinates: [{ start: 2, end: 2 }] }] }] },
  }, ctx);
  assert.equal(cosmetic, undefined, `cosmetic body edit must stay silent, got: ${JSON.stringify(cosmetic)}`);

  // 2. Real behavioral shift (return null / early guard) -> inlines <=2 unseen caller windows with #HASH (prioritizing edge-risk c1)
  writeFileSync(
    libPath,
    [
      "export function resolveDiscount(raw: number): number | null {",
      "  if (raw <= 0) return null;",
      "  return raw;",
      "}",
      "",
    ].join("\n"),
  );
  const shift = buildPostEditTelemetry({
    isError: false,
    input: { input: "[src/price.ts#22222222]\nREPLACE MATCH:\n-  const clean = raw;\n+  if (raw <= 0) return null;" },
    details: { files: [{ path: "src/price.ts", effect: "landed", status: "landed", changes: [{ coordinates: [{ start: 2, end: 2 }] }] }] },
  }, ctx);
  assert.ok(shift, "expected behavioral-shift unseen caller net");
  const joined = shift.lines.join("\n");
  assert.match(joined, /\[Behavioral-shift unseen caller · src\/c1\.ts:2#[0-9A-F]{8}\]/, "must inline edge-risk caller c1 with #HASH");
  assert.doesNotMatch(joined, /\[unread dependents:/, "must not emit bare filename list");
  const blockCount = (joined.match(/\[Behavioral-shift unseen caller/g) ?? []).length;
  assert.equal(blockCount, 2, `must cap inlined unseen caller windows to <=2, got ${blockCount}`);

  // 3. High fan-out (>12 unseen callers) with NO edge literals or unguarded derefs -> STRICT SILENCE
  const highRoot = makeTempDir("v87-net1-high-");
  t.after(() => rmSync(highRoot, { recursive: true, force: true }));
  initGitRepo(highRoot);
  mkdirSync(join(highRoot, "src"), { recursive: true });
  writeFileSync(join(highRoot, "src", "hub.ts"), "export function computeRate(v: number): number {\n  if (v < 0) throw new Error('neg');\n  return v;\n}\n");
  for (let i = 1; i <= 14; i++) {
    writeFileSync(join(highRoot, "src", `u${String(i).padStart(2, "0")}.ts`), `import { computeRate } from "./hub.ts";\nexport const r${i} = computeRate(val${i});\n`);
  }
  const highShift = buildPostEditTelemetry({
    isError: false,
    input: { input: "[src/hub.ts#33333333]\nREPLACE MATCH:\n+  if (v < 0) throw new Error('neg');" },
    details: { files: [{ path: "src/hub.ts", effect: "landed", status: "landed", changes: [{ coordinates: [{ start: 2, end: 2 }] }] }] },
  }, makeCtx(highRoot, "v87-net1-high-sess"));
  assert.equal(highShift, undefined, `high fan-out (>12) with no edge risk must stay silent, got: ${JSON.stringify(highShift)}`);

  // 4. Merged with signature-cascade.ts: if [1-Hop Break ...] already emitted on this edit, do NOT emit a 2nd caller packet!
  const alreadyCascaded = buildPostEditTelemetry({
    isError: false,
    input: { input: "[src/price.ts#22222222]\nREPLACE MATCH:\n-  const clean = raw;\n+  if (raw <= 0) return null;" },
    content: [{ type: "text", text: "[1-Hop Break · src/c1.ts:2#AABBCCDD]\n  src/c1.ts:2 (graph): calls modified resolveDiscount" }],
    details: { files: [{ path: "src/price.ts", effect: "landed", status: "landed", changes: [{ coordinates: [{ start: 2, end: 2 }] }] }] },
  }, makeCtx(root, "v87-net1-merged-sess"));
  assert.equal(alreadyCascaded, undefined, `must emit at most one caller packet per edit when [1-Hop Break] already fired, got: ${JSON.stringify(alreadyCascaded)}`);
});

// ============================================================================
// Net 2: write-core duplicate unread multi-word export check
// ============================================================================
test("Net 2: write flags an existing unread multi-word helper with #HASH and stays silent on generic names or already-read files", async (t) => {
  const root = makeTempDir("v87-net2-write-");
  const sessionId = "v87-net2-sess";
  t.after(() => {
    clearSessionSeenLedger(sessionId);
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  const existingPath = join(root, "src", "invoice-math.ts");
  writeFileSync(
    existingPath,
    "export function formatInvoiceSubtotal(cents: number): string {\n  return `$${(cents / 100).toFixed(2)}`;\n}\n",
  );
  // Warm graph.sqlite so pi-nav knows src/invoice-math.ts
  await graphQueryWithPiNav({ root, op: "did_you_mean", query: "formatInvoiceSubtotal", timeoutMs: 2500 }).catch(() => undefined);
  syncGraphPathsInBackground(root, [canonicalMutationPath(existingPath)]);
  await new Promise((r) => setTimeout(r, 150));

  // Case A: new code file exporting identical multi-word symbol while invoice-math.ts is UNREAD
  const res1 = await executeWrite({
    cwd: root,
    path: "src/billing-helper.ts",
    content: "export function formatInvoiceSubtotal(amount: number): string {\n  return String(amount);\n}\n",
    sessionId,
  });
  assert.match(
    res1.text,
    /\[Existing helper in unread file — check before duplicating\]\n  src\/invoice-math\.ts:1#[0-9A-F]{8} :: formatInvoiceSubtotal/,
    `expected duplicate unread helper note with #HASH, got:\n${res1.text}`,
  );

  // Case B: generic name (<10 chars / generic) stays silent
  const resGeneric = await executeWrite({
    cwd: root,
    path: "src/utils.ts",
    content: "export function parse(v: string) { return v; }\n",
    sessionId,
  });
  assert.doesNotMatch(resGeneric.text, /Existing helper in unread file/);

  // Case C: once invoice-math.ts is READ in SessionSeenLedger, creating another file stays silent
  const existingText = readFileSync(existingPath, "utf8");
  getSessionSeenLedger(sessionId).record({
    canonicalPath: canonicalMutationPath(existingPath),
    displayPath: "src/invoice-math.ts",
    digest: computeDigest(existingText),
    tag: "12345678",
    intervals: [{ start: 1, end: 3 }],
    fullDelivered: true,
  });
  const resAfterRead = await executeWrite({
    cwd: root,
    path: "src/billing-helper-2.ts",
    content: "export function formatInvoiceSubtotal(amount: number): string {\n  return String(amount);\n}\n",
    sessionId,
  });
  assert.doesNotMatch(resAfterRead.text, /Existing helper in unread file/, "must stay silent once existing file is in SessionSeenLedger");
});

// ============================================================================
// Net 3: patch-apply inlines <=2 normative MUST/never/invariant lines from unread governing ADR once per (session, doc)
// ============================================================================
test("Net 3: first edit touching code governed by an unread ADR inlines <=2 normative lines once per (session, doc) with #HASH", async (t) => {
  const root = makeTempDir("v87-net3-adr-");
  const sessionId = "v87-net3-sess";
  t.after(() => {
    clearSessionSeenLedger(sessionId);
    resetGoverningAdrNotesShown(sessionId);
    invalidateEdgesCache();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });

  const codePath = join(root, "src", "tokens.ts");
  const adrPath = join(root, "docs", "decisions", "token-storage.md");
  writeFileSync(codePath, "export function saveToken(t: string): string {\n  return t.trim();\n}\n");
  writeFileSync(
    adrPath,
    [
      "---",
      "title: Token Storage Policy",
      "status: active",
      "code: [src/tokens.ts]",
      "---",
      "# Token Storage Policy",
      "",
      "- Tokens MUST never be persisted in plaintext localStorage.",
      "- Invariant: rotation invalidates the prior refresh token atomically.",
      "- Callers MUST NOT log raw bearer headers.",
      "",
    ].join("\n"),
  );

  const pi = makeFakePi();
  registerReadTool(pi);
  registerEditTool(pi);
  const ctx = makeCtx(root, sessionId);
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");

  const r1 = await readTool.execute("r1", { path: "src/tokens.ts" }, undefined, undefined, ctx);
  const e1 = await editTool.execute("e1", {
    input: `[src/tokens.ts#${r1.structuredContent.hash}]\nREPLACE 2:\n+  return t.trim().slice(0, 64);`,
  }, undefined, undefined, ctx);
  const t1 = e1.content.map(c => c.text).join("\n");
  assert.match(t1, /\[Governing doc · docs\/decisions\/token-storage\.md#[0-9A-F]{8}\]/, `expected governing doc notice on first edit:\n${t1}`);
  assert.match(t1, /Tokens MUST never be persisted/);
  assert.match(t1, /Invariant: rotation invalidates/);
  assert.doesNotMatch(t1, /Callers MUST NOT log/, "must cap to <=2 normative lines");

  // Second edit in same session -> MUST NOT repeat the same governing doc!
  const h2 = e1.structuredContent.files[0].hash;
  const e2 = await editTool.execute("e2", {
    input: `[src/tokens.ts#${h2}]\nREPLACE 2:\n+  return t.trim().slice(0, 128);`,
  }, undefined, undefined, ctx);
  const t2 = e2.content.map(c => c.text).join("\n");
  assert.doesNotMatch(t2, /\[Governing doc · docs\/decisions\/token-storage\.md/, "must emit once per (session, doc)");
});

// ============================================================================
// Net 4: Failure stack hydration skips SessionSeenLedger files so 3-file budget hydrates UNSEEN frames
// ============================================================================
test("Net 4: extractAndRecordFailureContext skips already-seen frames via SessionSeenLedger so the 3-file budget hydrates UNSEEN frames", (t) => {
  const root = makeTempDir("v87-net4-stack-");
  const sessionId = "v87-net4-sess";
  t.after(() => {
    clearSessionSeenLedger(sessionId);
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "src"), { recursive: true });

  const files = ["a.ts", "b.ts", "c.ts", "d.ts"];
  for (const name of files) {
    writeFileSync(join(root, "src", name), `export function fn_${name[0]}() {\n  throw new Error("${name}");\n}\n`);
  }

  // Mark a.ts as already read in SessionSeenLedger
  const aPath = join(root, "src", "a.ts");
  const aText = readFileSync(aPath, "utf8");
  getSessionSeenLedger(sessionId).record({
    canonicalPath: canonicalMutationPath(aPath),
    displayPath: "src/a.ts",
    digest: computeDigest(aText),
    tag: "DEADBEEF",
    intervals: [{ start: 1, end: 3 }],
    fullDelivered: true,
  });

  const fakeTrace = [
    "Error: boom",
    "    at fn_a (src/a.ts:2:9)",
    "    at fn_b (src/b.ts:2:9)",
    "    at fn_c (src/c.ts:2:9)",
    "    at fn_d (src/d.ts:2:9)",
  ].join("\n");

  const extracted = extractAndRecordFailureContext(fakeTrace, root, { sessionId });
  assert.ok(extracted, "expected failure context for unseen frames");
  const paths = extracted.failureContext.map(e => e.path);
  assert.deepEqual(paths, ["src/b.ts", "src/c.ts", "src/d.ts"], `expected seen src/a.ts skipped so 3-file budget hydrates b, c, d — got ${JSON.stringify(paths)}`);
});

// ============================================================================
// Forgiving codemode reusable-function guidance (>=15L & >=75% overlap, zero scolding)
// ============================================================================
test("Forgiving codemode helper tip attaches calm 1-line V8 function guidance on >=15L cells with >=75% overlap and executes cleanly", async (t) => {
  const root = makeTempDir("v87-cm-helper-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cells = new Map();
  let cellSeq = 0;
  const session = {
    root,
    saveCodemodeCell(code, explicitId) {
      const id = explicitId || `cm-${++cellSeq}`;
      cells.set(id, code);
      return id;
    },
    getCodemodeCell(id) { return cells.get(id); },
    async executeCodemode(_opts, signal, run) {
      return await run(signal ?? new AbortController().signal, () => {});
    },
  };
  const nativeCodemode = {
    name: "codemode",
    parameters: { type: "object", properties: { code: { type: "string" } } },
    async execute(_id, _params) {
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
  };
  const adapter = createCodemodeAdapter(nativeCodemode, session, { defaultInterpreter: "quickjs" });
  const cmSessionId = `v87-cm-sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fakeCtx = {
    cwd: root,
    toolCallId: "tc-1",
    sessionManager: { getSessionId: () => cmSessionId },
    retainToolCalls: () => ({ signal: new AbortController().signal, release: async () => {}, collectUnreported: (u) => ({ usage: u }) }),
    executeTool: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
  };

  const makeCell = (tag) => [
    `const tag = ${JSON.stringify(tag)};`,
    "const rows = [1, 2, 3, 4, 5];",
    "const mapped = rows.map((n) => n * 2);",
    "const filtered = mapped.filter((n) => n > 2);",
    "const total = filtered.reduce((a, b) => a + b, 0);",
    "const avg = total / filtered.length;",
    "const minVal = Math.min(...filtered);",
    "const maxVal = Math.max(...filtered);",
    "const spread = maxVal - minVal;",
    "const ratio = spread / Math.max(1, total);",
    "const summary = { tag, total, avg, minVal, maxVal };",
    "const labels = filtered.map((n) => `${tag}:${n}`);",
    "const joined = labels.join(',');",
    "const okFlag = total > 0 && joined.length > 0;",
    "const payload = { summary, ratio, okFlag };",
    "return payload;",
  ].join("\n");

  const r1 = await adapter.execute("tc-1", { code: makeCell("alpha"), interpreter: "quickjs" }, undefined, undefined, { ...fakeCtx, toolCallId: "tc-1" });
  assert.notEqual(r1.isError, true);
  assert.equal(r1.details?.reusableHelperHint, undefined, "first cell must not emit tip");

  const r2 = await adapter.execute("tc-2", { code: makeCell("beta"), interpreter: "quickjs" }, undefined, undefined, { ...fakeCtx, toolCallId: "tc-2" });
  assert.notEqual(r2.isError, true, "second cell must execute cleanly with zero refusal");
  const r2Text = r2.content.map(c => c.text).join("\n");
  assert.match(r2Text, /\[Helper tip: \d+% similar to cm-\d+ — bind a parameterized function like `const runCheck = async \(x\) => \.\.\.` on the live V8 heap/, `expected calm helper tip:\n${r2Text}`);
  assert.match(r2Text, /prioritize clarity & quality first; never shrink code if quality drops/i);
});

test("Net 4b: failing codemode cell hydrates UNSEEN imported repo frames with #HASH while skipping already-read frames via SessionSeenLedger", async (t) => {
  const root = makeTempDir("v87-net4-cm-");
  const sessionId = `v87-net4-cm-sess-${Date.now()}`;
  t.after(() => {
    clearSessionSeenLedger(sessionId);
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "src"), { recursive: true });
  const seenPath = join(root, "src", "seen-helper.ts");
  const unseenPath = join(root, "src", "unseen-helper.ts");
  const seenBody = "export function seenFn() {\n  return 1;\n}\n";
  const unseenBody = "export function unseenFn() {\n  throw new Error('unseen failure');\n}\n";
  writeFileSync(seenPath, seenBody);
  writeFileSync(unseenPath, unseenBody);

  getSessionSeenLedger(sessionId).record({
    canonicalPath: canonicalMutationPath(seenPath),
    displayPath: "src/seen-helper.ts",
    digest: computeDigest(seenBody),
    tag: "CAFEBABE",
    intervals: [{ start: 1, end: 3 }],
    fullDelivered: true,
  });

  const cells = new Map();
  let seq = 0;
  const session = {
    root,
    saveCodemodeCell(code, explicitId) {
      const id = explicitId || `cm-${++seq}`;
      cells.set(id, code);
      return id;
    },
    getCodemodeCell(id) { return cells.get(id); },
    async executeCodemode(_opts, signal, run) {
      return await run(signal ?? new AbortController().signal, () => {});
    },
  };
  const failingNative = {
    name: "codemode",
    parameters: { type: "object", properties: { code: { type: "string" } } },
    async execute() {
      return {
        content: [{ type: "text", text: "Error: unseen failure\n    at seenFn (src/seen-helper.ts:2:3)\n    at unseenFn (src/unseen-helper.ts:2:9)" }],
        details: {},
        isError: true,
      };
    },
  };
  const adapter = createCodemodeAdapter(failingNative, session, { defaultInterpreter: "quickjs" });
  const res = await adapter.execute("tc-err", { code: "return 1;", interpreter: "quickjs" }, undefined, undefined, {
    cwd: root,
    toolCallId: "tc-err",
    sessionManager: { getSessionId: () => sessionId },
    retainToolCalls: () => ({ signal: new AbortController().signal, release: async () => {}, collectUnreported: (u) => ({ usage: u }) }),
    executeTool: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
  });
  assert.equal(res.isError, true);
  const text = res.content.map(c => c.text).join("\n");
  assert.match(text, /\[failure-context\]/, `expected [failure-context] in codemode failure:\n${text}`);
  assert.match(text, /\[src\/unseen-helper\.ts#[0-9A-F]{8}\]/, `expected unseen imported repo frame hydrated with #HASH:\n${text}`);
  assert.doesNotMatch(text, /\[src\/seen-helper\.ts#/, `seen repo frame must be skipped via SessionSeenLedger:\n${text}`);
});

// ============================================================================
// Wave-8 Fast Seal: element-web Live Transcript Catches + SYSTEM.md Soul Rule
// ============================================================================
test("Seal 1: grep skips .apng/.avif/.heic/.jxl binary images cleanly with [EXHAUSTIVE over text files · N binary skipped] and extracts getLength (not length) for -> Flow: refs(...)", async (t) => {
  assert.equal(IMAGE_EXTENSIONS.has(".apng"), true);
  assert.equal(IMAGE_EXTENSIONS.has(".avif"), true);
  assert.equal(IMAGE_EXTENSIONS.has(".heic"), true);
  assert.equal(IMAGE_EXTENSIONS.has(".jxl"), true);
  assert.equal(extractFlowSymbolFromPattern("\\.getLength\\("), "getLength");
  assert.equal(extractFlowSymbolFromPattern("\\bapplyDiscount\\b"), "applyDiscount");
  assert.equal(extractFlowSymbolFromPattern("foo|bar"), undefined);

  const root = makeTempDir("v87-seal-grep-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(
    join(root, "src/Editor.tsx"),
    [
      'import { useState } from "react";',
      "export function Editor({ model }: { model: { getLength(): number } }) {",
      "  const [length, setLength] = useState(model.getLength());",
      "  return <div>{length}</div>;",
      "}",
      "",
    ].join("\n"),
  );
  // Binary .apng and .jxl images containing NUL bytes
  writeFileSync(join(root, "assets/sticker.apng"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
  writeFileSync(join(root, "assets/photo.jxl"), Buffer.from([0xff, 0x0a, 0x00, 0x00, 0x10, 0x20]));

  const pi = makeFakePi();
  registerGrepTool(pi, { splitRefsMode: true });
  const grepTool = pi.tools.get("grep");
  const res = await grepTool.execute("g-seal-1", { pattern: "\\.getLength\\(", output: "matches" }, undefined, undefined, makeCtx(root, "v87-seal-grep"));
  const txt = res.content[0].text;
  assert.match(txt, /\[EXHAUSTIVE over text files · 2 binary skipped\]/, `expected honest binary-skipped exhaustive badge:\n${txt}`);
  assert.doesNotMatch(txt, /Partial coverage; scoped absence not established/, txt);
  assert.doesNotMatch(txt, /^Target:.*· Partial ·/m, `Target line must not contradict [EXHAUSTIVE over text files]:\n${txt}`);
  assert.match(txt, /-> Flow: refs\("getLength"\)/, `expected getLength (not length) in Flow hint:\n${txt}`);
  assert.doesNotMatch(txt, /-> Flow: refs\("length"\)/, txt);
});

test("Seal 2: batch read [Shared State Across Batch] never truncates this.emit( -> this.emi and never groups generic this.state / this.props across unrelated classes", async (t) => {
  const root = makeTempDir("v87-seal-batch-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src/PanelA.tsx"),
    "export class PanelA {\n  state = { open: false };\n  props = { id: 'a' };\n  emit(ev: string) { return ev; }\n  run() { this.state.open = true; this.emit('a'); return this.props.id; }\n}\n",
  );
  writeFileSync(
    join(root, "src/PanelB.tsx"),
    "export class PanelB {\n  state = { open: false };\n  props = { id: 'b' };\n  emit(ev: string) { return ev; }\n  run() { this.state.open = false; this.emit('b'); return this.props.id; }\n}\n",
  );
  writeFileSync(
    join(root, "src/PanelC.tsx"),
    "export class PanelC {\n  state = { open: true };\n  props = { id: 'c' };\n  emit(ev: string) { return ev; }\n  run() { this.emit('c'); return this.state.open && this.props.id; }\n}\n",
  );

  const pi = makeFakePi();
  registerReadTool(pi);
  const readTool = pi.tools.get("read");
  const res = await readTool.execute(
    "r-seal-batch",
    { paths: ["src/PanelA.tsx", "src/PanelB.tsx", "src/PanelC.tsx"] },
    undefined,
    undefined,
    makeCtx(root, "v87-seal-batch"),
  );
  const txt = res.content[0].text;
  assert.doesNotMatch(txt, /this\.emi\b/, `must never truncate this.emit( to this.emi:\n${txt}`);
  assert.doesNotMatch(txt, /\[Shared State Across Batch\]/, `unrelated classes with only this.state/this.props/this.emit must not emit Shared State header:\n${txt}`);

  // Python self.<attr> across unrelated classes must ALSO require hasCrossClassRelation
  writeFileSync(join(root, "a.py"), "class Lexer:\n    def __init__(self):\n        self.cursor = 0\n    def step(self):\n        return self.cursor\n");
  writeFileSync(join(root, "b.py"), "class Parser:\n    def __init__(self):\n        self.cursor = 0\n    def peek(self):\n        return self.cursor\n");
  writeFileSync(join(root, "c.py"), "class Emitter:\n    def __init__(self):\n        self.cursor = 0\n    def emit(self):\n        return self.cursor\n");
  const pyUnrel = await readTool.execute("r-py-unrel", { paths: ["a.py", "b.py", "c.py"] }, undefined, undefined, makeCtx(root, "v87-seal-py-unrel"));
  assert.doesNotMatch(pyUnrel.content[0].text, /\[Shared State Across Batch\]/, `unrelated Python classes sharing self.cursor must stay silent:\n${pyUnrel.content[0].text}`);

  // Related Python subclass sharing self.cursor DOES surface
  writeFileSync(join(root, "base_reader.py"), "class BaseReader:\n    def __init__(self):\n        self.cursor = 0\n");
  writeFileSync(join(root, "sub_reader.py"), "from base_reader import BaseReader\nclass SubReader(BaseReader):\n    def peek(self):\n        return self.cursor\n");
  writeFileSync(join(root, "other.py"), "def noop():\n    return 1\n");
  const pyRel = await readTool.execute("r-py-rel", { paths: ["base_reader.py", "sub_reader.py", "other.py"] }, undefined, undefined, makeCtx(root, "v87-seal-py-rel"));
  assert.match(pyRel.content[0].text, /\[Shared State Across Batch\][\s\S]*self\.cursor/, `related Python subclass sharing self.cursor must surface:\n${pyRel.content[0].text}`);
});

test("Seal 3: [Repo Pulse] flags missing package manager binary on PATH (yarn.lock without yarn -> use ./node_modules/.bin/<runner> or npx) and SYSTEM.md §1.1 includes anti-agreement-parroting", async (t) => {
  const root = makeTempDir("v87-seal-pulse-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "element-like", scripts: { test: "jest" } }));
  writeFileSync(join(root, "yarn.lock"), "# yarn lockfile v1\n");
  writeFileSync(join(root, "index.ts"), "export const x = 1;\n");

  const emptyPathDir = makeTempDir("v87-empty-path-");
  t.after(() => rmSync(emptyPathDir, { recursive: true, force: true }));
  const pulse = buildRepoPulseCard(root, { envPath: emptyPathDir });
  assert.ok(pulse, "expected Repo Pulse card");
  assert.match(pulse.text, /yarn \(not on PATH -> use \.\/node_modules\/\.bin\/<runner> or npx\)/, pulse.text);

  const systemMd = readFileSync(join(process.cwd(), "config", "SYSTEM.md"), "utf8");
  assert.match(systemMd, /Zero Performative Agreement or Mirror-Parroting/);
});

test("Seal 4: zero-arg lsp_validate({}) reserves <=4 direct 1-hop test importers alongside prod importers even when >12 prod importers exist", async (t) => {
  const root = makeTempDir("v87-seal-lsp-");
  t.after(async () => {
    await shutdownAllLspServices();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true } }),
  );
  writeFileSync(join(root, "src/core.ts"), "export function calc(x: number): number { return x + 1; }\n");
  for (let i = 1; i <= 14; i++) {
    writeFileSync(join(root, `src/prod${String(i).padStart(2, "0")}.ts`), `import { calc } from "./core.ts";\nexport const v${i} = calc(${i});\n`);
  }
  writeFileSync(join(root, "test/core.test.ts"), 'import { calc } from "../src/core.ts";\nexport const bad: number = calc("oops" as unknown as number);\n');
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
  // Now modify src/core.ts to break test/core.test.ts signature (requires 2nd arg)
  writeFileSync(join(root, "src/core.ts"), "export function calc(x: number, y: number): number { return x + y; }\n");

  const pi = makeFakePi();
  registerLspValidateTool(pi);
  const lspTool = pi.tools.get("lsp_validate");
  const res = await lspTool.execute("lsp-seal-4", {}, undefined, undefined, makeCtx(root, "v87-seal-lsp"));
  const checkedPaths = (res.structuredContent?.files ?? []).map((f) => String(f.path ?? ""));
  assert.ok(
    checkedPaths.some((p) => p.endsWith("test/core.test.ts")),
    `expected test/core.test.ts to be included in zero-arg lsp_validate({}) alongside prod importers; checked: ${JSON.stringify(checkedPaths)}`,
  );
});
