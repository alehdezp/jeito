import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import codeweaveExtension from "../index.ts";
import { buildReadEdgesFooter, invalidateEdgesCache } from "../src/core/edges-footer.ts";
import { applyPatch, didEditTouchExportedDeclaration } from "../src/core/patch-apply.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";

function makePi() {
  const tools = new Map();
  const handlers = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerShortcut() {},
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
    tool(name) { return tools.get(name); },
    async emit(event, payload, ctx) {
      for (const fn of handlers.get(event) ?? []) {
        await fn(payload, ctx);
      }
    },
  };
}

function makeCtx(cwd, { sessionId = "sess-stage8e", branch = [] } = {}) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => cwd,
      getBranch: () => branch,
    },
  };
}

test("Stage 8E.1 (retired in V5.11): behavior-coach is deleted — repeated reads, :full reads, and sequential edits emit zero coercive 💡 hints", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8e-no-coach-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "src"), { recursive: true });
  const source = "export const alpha = 1;\nexport const beta = 2;\nexport const gamma = 3;\n";
  await writeFile(join(root, "src", "state.ts"), source);
  await writeFile(join(root, "src", "two.ts"), "export const v = 2;\n");
  await writeFile(join(root, "src", "three.ts"), "export const v = 3;\n");
  const hash = computeTag(source);

  const pi = makePi();
  codeweaveExtension(pi);
  const readTool = pi.tool("read");
  const editTool = pi.tool("edit");
  const ctx = makeCtx(root, { sessionId: "no-coach-v511" });

  for (let i = 1; i <= 3; i++) {
    const r = await readTool.execute(`r-${i}`, { path: "src/state.ts" }, undefined, undefined, ctx);
    assert.doesNotMatch(r.content[0].text, /💡/);
  }
  const rIfHash = await readTool.execute("r-ifhash", { path: `src/state.ts#${hash}` }, undefined, undefined, ctx);
  assert.doesNotMatch(rIfHash.content[0].text, /💡/);
  assert.match(rIfHash.content[0].text, /unchanged \(3 lines\)/);

  const s2 = await readTool.execute("s2", { path: "src/two.ts" }, undefined, undefined, ctx);
  const s3 = await readTool.execute("s3", { path: "src/three.ts" }, undefined, undefined, ctx);
  assert.doesNotMatch(s2.content[0].text, /💡/);
  assert.doesNotMatch(s3.content[0].text, /💡/);

  let curHash = computeTag("export const v = 2;\n");
  for (let i = 1; i <= 3; i++) {
    const nextLine = `export const v = ${i * 10};`;
    const e = await editTool.execute(`e-${i}`, { input: `[src/two.ts#${curHash}]\nREPLACE 1:\n+${nextLine}` }, undefined, undefined, ctx);
    assert.doesNotMatch(e.content[0].text, /💡/);
    curHash = computeTag(`${nextLine}\n`);
  }

  await pi.emit("session_shutdown", {}, ctx);
});

test("Stage 8E.2: automatic Edges: footer shows importers + sibling test on code read and omits on isolated/:raw/inCodemode/ifHash", async t => {
  invalidateEdgesCache();
  t.after(() => {
    invalidateEdgesCache();
  });

  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8e-edges-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "src"), { recursive: true });

  const mathSource = "export function add(a: number, b: number) {\n  return a + b;\n}\n";
  await writeFile(join(root, "src", "math.ts"), mathSource);
  await writeFile(join(root, "src", "math.test.ts"), "import { add } from './math.ts';\nconsole.log(add(1, 2));\n");
  await writeFile(join(root, "src", "app.ts"), "import { add } from './math.ts';\nexport const total = add(2, 3);\n");
  await writeFile(join(root, "src", "cli.ts"), "import { add } from './math';\nexport const out = add(4, 5);\n");
  await writeFile(join(root, "src", "orphan.ts"), "export const lonely = 99;\n");

  const pi = makePi();
  codeweaveExtension(pi);
  const readTool = pi.tool("read");
  const ctx = makeCtx(root, { sessionId: "edges-sess" });

  // Direct helper latency check (< 25ms budget).
  const t0 = performance.now();
  const directFooter = buildReadEdgesFooter({
    cwd: root,
    canonicalPath: join(root, "src", "math.ts"),
    projectRoot: root,
    deadlineMs: 20,
  });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 25, `Edges footer took ${elapsed.toFixed(1)}ms (expected <25ms)`);
  assert.equal(directFooter, "Edges: imported by src/app.ts, src/cli.ts · test: src/math.test.ts");

  // Single-file code read includes Edges: footer (and never duplicates math.test.ts inside imported by).
  const rMath = await readTool.execute("em1", { path: "src/math.ts" }, undefined, undefined, ctx);
  assert.match(rMath.content[0].text, /\n\[Edges\] imported by: src\/app\.ts, src\/cli\.ts · test: src\/math\.test\.ts$/);

  // Isolated code file (0 importers, 0 sibling tests) omits Edges: completely.
  const rOrphan = await readTool.execute("em2", { path: "src/orphan.ts" }, undefined, undefined, ctx);
  assert.doesNotMatch(rOrphan.content[0].text, /Edges:/);

  // :raw read never appends Edges: footer.
  const rRaw = await readTool.execute("em3", { path: "src/math.ts:raw" }, undefined, undefined, ctx);
  assert.equal(rRaw.content[0].text, mathSource);

  // Conditional path#HASH read stays ultra-compact without Edges:.
  const rIfHash = await readTool.execute("em4", { path: `src/math.ts#${computeTag(mathSource)}` }, undefined, undefined, ctx);
  assert.doesNotMatch(rIfHash.content[0].text, /Edges:/);

  // inCodemode read never appends Edges:.
  await pi.emit("tool_call", { toolCallId: "cm-edges", toolName: "codemode" }, ctx);
  await pi.emit("tool_call", { toolCallId: "cm-read-edges", parentToolCallId: "cm-edges", toolName: "read" }, ctx);
  const rCm = await readTool.execute("cm-read-edges", { path: "src/math.ts" }, undefined, undefined, ctx);
  assert.doesNotMatch(rCm.content[0].text, /Edges:/);
});

test("Stage 8E.3: grep({ pattern, expand: true }) inlines full numbered function + [path#HASH] authorizing immediate zero-read edit", async t => {

  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8e-grep-expand-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "src"), { recursive: true });

  const calcSource = [
    "export function computeDiscount(price: number, tier: string): number {",
    "  const base = Math.max(0, price);",
    "  const cap = 500;",
    "  const normalizedTier = tier.trim().toLowerCase();",
    "  const promoRate = normalizedTier === 'vip' ? 0.25 : 0.1;",
    "  const discount = Math.min(cap, base * promoRate);",
    "  const afterDiscount = base - discount;",
    "  const rounded = Math.round(afterDiscount * 100) / 100;",
    "  return rounded;",
    "}",
    "",
    "export function unrelatedHelper(): number {",
    "  return 42;",
    "}",
    "",
  ].join("\n");
  const calcPath = join(root, "src", "calc.ts");
  await writeFile(calcPath, calcSource);
  const expectedTag = computeTag(calcSource);

  const pi = makePi();
  codeweaveExtension(pi);
  const grepTool = pi.tool("grep");
  const editTool = pi.tool("edit");
  const ctx = makeCtx(root, { sessionId: "grep-expand-sess" });

  // Without expand, default matches on a small container with unshown lines surfaces Read/edit scope hint.
  const normalRes = await grepTool.execute("g-norm", { pattern: "promoRate", output: "matches" }, undefined, undefined, ctx);
  assert.match(normalRes.content[0].text, new RegExp(`Read/edit scope: src/calc\\.ts:1\\.\\.10 \\[src/calc\\.ts#${expectedTag}\\]`));

  // Clear snapshot authority so we prove expand:true alone grants full 1..10 edit authority with zero read!
  snapshots.forgetAuthority();

  // With expand:true (even omitting output:'matches'!), grep inlines lines 1..10 and records full 1..10 authority.
  const expandedRes = await grepTool.execute("g-exp", { pattern: "promoRate", expand: true }, undefined, undefined, ctx);
  const expandedText = expandedRes.content[0].text;
  assert.match(expandedText, /Expanded enclosing scopes \(edit-ready\):/);
  assert.match(expandedText, new RegExp(`\\[src/calc\\.ts#${expectedTag}\\] \\(lines 1\\.\\.10`));
  assert.match(expandedText, /1:export function computeDiscount\(/);
  assert.match(expandedText, /9:  return rounded;/);
  assert.match(expandedText, /10:\}/);

  // details.seen records the complete expanded 1..10 interval.
  const seen = expandedRes.details?.seen?.find(item => item.canonicalPath === calcPath);
  assert.ok(seen, "details.seen must include expanded file");
  assert.ok(
    seen.intervals.some(iv => iv.start <= 1 && iv.end >= 10),
    `expected seen intervals to cover 1..10, got ${JSON.stringify(seen.intervals)}`,
  );

  // Immediately edit lines 1..10 (including lines 1 and 9-10 outside default C2!) with ZERO intermediate read!
  const editRes = await editTool.execute(
    "e-direct",
    {
      input: [
        `[src/calc.ts#${expectedTag}]`,
        "REPLACE 1:",
        "+export function computeDiscount(price: number, tier: string, floor = 0): number {",
        "REPLACE 9:",
        "+  return Math.max(floor, rounded);",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(editRes.isError, false, `expected immediate zero-read edit to succeed, got: ${editRes.content[0].text}`);
  const updated = await readFile(calcPath, "utf8");
  assert.match(updated, /floor = 0/);
  assert.match(updated, /Math\.max\(floor, rounded\)/);
});

test("Stage 8E.4: edit [impact: exported contract changed — verify callers: ...] fires on exported signature edits and stays quiet on body-only edits", async t => {
  invalidateEdgesCache();
  t.after(() => invalidateEdgesCache());

  // Direct multi-language unit checks for didEditTouchExportedDeclaration.
  assert.equal(
    didEditTouchExportedDeclaration(
      "export function calc(x: number) {\n  return x * 2;\n}\n",
      "export function calc(x: number) {\n  return x * 3;\n}\n",
    ),
    false,
    "body-only edit must NOT flag exported signature change",
  );
  assert.equal(
    didEditTouchExportedDeclaration(
      "export function calc(x: number) {\n  return x * 2;\n}\n",
      "export function calc(x: number, tax: number) {\n  return x * 2;\n}\n",
    ),
    true,
    "TS export function signature change must flag exported contract change",
  );
  assert.equal(
    didEditTouchExportedDeclaration(
      "pub fn compute(x: i32) -> i32 {\n    x + 1\n}\n",
      "pub fn compute(x: i32, y: i32) -> i32 {\n    x + y\n}\n",
    ),
    true,
    "Rust pub fn change must flag exported contract change",
  );
  assert.equal(
    didEditTouchExportedDeclaration(
      "def calculate(x):\n    return x + 1\n",
      "def calculate(x, y):\n    return x + y\n",
    ),
    true,
    "Python top-level def change must flag exported contract change",
  );

  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8e-export-impact-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "src"), { recursive: true });

  const v1 = [
    "export function calculatePrice(amount: number): number {",
    "  return amount * 1.1;",
    "}",
    "",
  ].join("\n");
  await writeFile(join(root, "src", "pricing.ts"), v1);
  await writeFile(join(root, "src", "checkout.ts"), "import { calculatePrice } from './pricing.ts';\nexport const p = calculatePrice(10);\n");
  await writeFile(join(root, "src", "invoice.ts"), "import { calculatePrice } from './pricing';\nexport const inv = calculatePrice(20);\n");

  // 1. Body-only edit: dependents reported normally, NOT flagged as exported contract changed.
  const bodyEdit = await applyPatch({
    cwd: root,
    patch: `[src/pricing.ts#${computeTag(v1)}]\nREPLACE 2:\n+  return amount * 1.2;`,
    isLspWarm: () => false,
  });
  assert.doesNotMatch(bodyEdit.text, /exported contract changed/);

  // 2. Exported signature edit: unified `computeSignatureCascade` surfaces edit-ready `[1-Hop Break · path:line#HASH]` for both callers!
  const v2 = await readFile(join(root, "src", "pricing.ts"), "utf8");
  const sigEdit = await applyPatch({
    cwd: root,
    patch: `[src/pricing.ts#${computeTag(v2)}]\nREPLACE 1:\n+export function calculatePrice(amount: number, currency: string): number {`,
    isLspWarm: () => false,
  });
  assert.match(sigEdit.text, /\[1-Hop Break · src\/checkout\.ts:\d+#[0-9A-F]{8}\]/);
  assert.match(sigEdit.text, /\[1-Hop Break · src\/invoice\.ts:\d+#[0-9A-F]{8}\]/);
});
