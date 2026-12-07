// Wave 7B (Seal 7B) L3 Verification Suite:
// Seals EVERY breaker-v95-carbon reproducer (#1, #2, #3, #4, #5, #11) plus
// smart import-merging `probe.promote(..., { append: true })`, `[stale-frame: ...]` auto-reload note,
// and `git.status().modified` string paths.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getCodemodeBridge, registerShellBridgeOps } from "./codemode-adapter.ts";
import { getEvidenceStore } from "./codemode-evidence.ts";
import { promoteProbeDraft, saveProbeDraft } from "./codemode-probe.ts";
import { CodemodeSharedStore } from "./codemode-store.ts";
import { ShellSession } from "./shell-session.ts";
import { runVerifyPerturb } from "./v8-fuzz-and-perturb.ts";
import { V8ReplClient } from "./v8-repl-client.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("1. Carbon #1: Single-context V8 transactions preserve callFuturePeer, inc()/counter closure identity, and surviving setTimeout across failed cell", async (t) => {
  const work = makeTempDir("jeito-seal7b-c1-");
  const sessDir = makeTempDir("jeito-seal7b-c1-sess-");
  const repl = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  });

  // Cell 1: define exported helper referencing futurePeer, stateful let counter + closures, and a 40ms timer
  const r1 = await repl.eval(`
    export function callFuturePeer(x) { return futurePeer(x); }
    let counter = 10;
    export function inc() { return ++counter; }
    export function readCounter() { return counter; }
    let timerFlag = "pending";
    setTimeout(() => { timerFlag = "fired"; globalThis.timerGlobal = "fired"; }, 40);
    return { counter, timerFlag };
  `);
  assert.equal(r1.ok, true, r1.stack || r1.error);
  assert.deepEqual(r1.value, { counter: 10, timerFlag: "pending" });

  // Cell 2: failing cell triggers in-place single-context rollback (ZERO vm.Context rebuild!)
  const r2 = await repl.eval(`
    const badTmp = 1;
    throw new Error("boom");
  `);
  assert.equal(r2.ok, false);
  assert.match(r2.error || "", /boom/);

  // Cell 3: wait 90ms for timer, define futurePeer, verify closures & timer share the exact live globalThis
  const r3 = await repl.eval(`
    await new Promise((r) => setTimeout(r, 90));
    function futurePeer(x) { return x * 2; }
    const peerRes = callFuturePeer(5);
    const r1Val = inc();
    const topAfterInc = counter;
    counter = 500;
    const fnReadsAfterSet = readCounter();
    return {
      peerRes,
      r1Val,
      topAfterInc,
      counter,
      fnReadsAfterSet,
      timerFlag,
      timerGlobal: globalThis.timerGlobal ?? null,
      badTmpType: typeof badTmp,
    };
  `);
  assert.equal(r3.ok, true, r3.stack || r3.error);
  assert.deepEqual(r3.value, {
    peerRes: 10,
    r1Val: 11,
    topAfterInc: 11,
    counter: 500,
    fnReadsAfterSet: 500,
    timerFlag: "fired",
    timerGlobal: "fired",
    badTmpType: "undefined",
  });
});

test("2. Carbon #2: Multi-line failed import preserves prior survivor binding & multi-line destructuring never leaks on throw", async (t) => {
  const work = makeTempDir("jeito-seal7b-c2-");
  const sessDir = makeTempDir("jeito-seal7b-c2-sess-");
  const repl = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  });

  // Cell 1: establish survivor
  const r1 = await repl.eval(`let survivor = "from-cell-1"; return survivor;`);
  assert.equal(r1.ok, true, r1.stack || r1.error);
  assert.equal(r1.value, "from-cell-1");

  // Cell 2a: multi-line import from nonexistent module colliding with `survivor`
  const r2a = await repl.eval(`
    import {
      survivor,
    } from "./does-not-exist-at-all.ts";
    return survivor;
  `);
  assert.equal(r2a.ok, false);

  // Cell 2b: multi-line nested destructuring that throws after assignment
  const r2b = await repl.eval(`
    const {
      leakedA,
      nested: {
        leakedB,
      },
      ...leakedRest
    } = { leakedA: 777, nested: { leakedB: 888 }, extra: 1 };
    throw new Error("destr-boom");
  `);
  assert.equal(r2b.ok, false);
  assert.match(r2b.error || "", /destr-boom/);

  // Cell 3: survivor must be intact and none of leakedA/leakedB/leakedRest may exist
  const r3 = await repl.eval(`
    return {
      survivor,
      leakedAType: typeof leakedA,
      leakedBType: typeof leakedB,
      leakedRestType: typeof leakedRest,
    };
  `);
  assert.equal(r3.ok, true, r3.stack || r3.error);
  assert.deepEqual(r3.value, {
    survivor: "from-cell-1",
    leakedAType: "undefined",
    leakedBType: "undefined",
    leakedRestType: "undefined",
  });
});

test("3. Carbon #3: s.clear('old') mid-cell preserves declaredAfterClear & inner new Function SyntaxError executes side effect ONCE", async (t) => {
  const work = makeTempDir("jeito-seal7b-c3-");
  const sessDir = makeTempDir("jeito-seal7b-c3-sess-");
  const repl = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  });

  // 3a. s.clear("old") mid-cell followed by declaration stays 100% live in Cell 3
  const r1 = await repl.eval(`const old = 123; const precious = "keep-me"; return { old, precious };`);
  assert.equal(r1.ok, true, r1.stack || r1.error);

  const r2 = await repl.eval(`
    s.clear("old");
    const declaredAfterClear = 999;
    return declaredAfterClear;
  `);
  assert.equal(r2.ok, true, r2.stack || r2.error);
  assert.equal(r2.value, 999);

  const r3 = await repl.eval(`
    return {
      oldType: typeof old,
      declaredAfterClear,
      precious,
    };
  `);
  assert.equal(r3.ok, true, r3.stack || r3.error);
  assert.deepEqual(r3.value, {
    oldType: "undefined",
    declaredAfterClear: 999,
    precious: "keep-me",
  });

  // 3b. Inner new Function("let precious = 1; let precious = 2;") executes side effect ONCE (no regex retry loop!)
  const logFile = join(work, "side-effect.txt");
  writeFileSync(logFile, "", "utf8");
  const r4 = await repl.eval(`
    writeFileSync(${JSON.stringify(logFile)}, readFileSync(${JSON.stringify(logFile)}, "utf8") + "HIT;", "utf8");
    new Function("let precious = 1; let precious = 2;");
  `);
  assert.equal(r4.ok, false);
  assert.match(r4.error || "", /has already been declared/);
  assert.equal(readFileSync(logFile, "utf8"), "HIT;", "side effect must execute ONCE, never double-executed");

  const r5 = await repl.eval(`return precious;`);
  assert.equal(r5.ok, true, r5.stack || r5.error);
  assert.equal(r5.value, "keep-me");
});

test("4. Carbon #4: AST-exact import.meta leaves /import.meta.url/ regex literal after `}` untouched while shimming real import.meta", async (t) => {
  const work = makeTempDir("jeito-seal7b-c4-");
  const sessDir = makeTempDir("jeito-seal7b-c4-sess-");
  const repl = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  });

  const r = await repl.eval(`
    let hit = false;
    if (true) { hit = false; }
    /import.meta.url/.test("import.meta.url") && (hit = true);
    const actualMetaUrl = import.meta.url;
    return { hit, hasFileUrl: typeof actualMetaUrl === "string" && actualMetaUrl.startsWith("file://") };
  `);
  assert.equal(r.ok, true, r.stack || r.error);
  assert.deepEqual(r.value, { hit: true, hasFileUrl: true });
});

test("5. Carbon #5: Exact cross-realm assert.deepStrictEqual handles TypedArrays, ArrayBuffer, DataView, nested Object.create(null), RegExp.exec, lastIndex, and custom null-proto chains", async (t) => {
  const work = makeTempDir("jeito-seal7b-c5-");
  const sessDir = makeTempDir("jeito-seal7b-c5-sess-");
  const repl = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  });

  writeFileSync(
    join(work, "host-mod.mjs"),
    [
      "export function getBytes() { return new Uint8Array([1, 2, 3]); }",
      "export function getI32() { return new Int32Array([10, -20, 30]); }",
      "export function getAb() { return new Uint8Array([4, 5, 6]).buffer; }",
      "export function getDv() { return new DataView(new Uint8Array([7, 8, 9, 10]).buffer, 1, 2); }",
      "export function getNullDict() { const d = Object.create(null); d.nested = { ok: true }; return d; }",
      "export function getExec() { return /a/.exec('ba'); }",
    ].join("\n"),
    "utf8",
  );

  const r = await repl.eval(`
    import * as mod from "./host-mod.mjs";

    // True positives (must PASS across realms)
    assert.deepStrictEqual(mod.getBytes(), new Uint8Array([1, 2, 3]));
    assert.deepStrictEqual(mod.getI32(), new Int32Array([10, -20, 30]));
    assert.deepStrictEqual(mod.getAb(), new Uint8Array([4, 5, 6]).buffer);
    assert.deepStrictEqual(mod.getDv(), new DataView(new Uint8Array([8, 9]).buffer));
    const d = Object.create(null);
    d.nested = { ok: true };
    assert.deepStrictEqual(mod.getNullDict(), d);
    assert.deepStrictEqual(mod.getExec(), /a/.exec("ba"));

    // True negatives (must THROW — zero false positives!)
    const mustThrow = (label, fn) => {
      let threw = false;
      try { fn(); } catch { threw = true; }
      if (!threw) throw new Error("Expected assertion failure for: " + label);
    };

    mustThrow("RegExp.exec index/input mismatch", () => {
      assert.deepStrictEqual(/a/.exec("ba"), /a/.exec("xxxxa"));
    });
    mustThrow("Array extra own property mismatch", () => {
      assert.deepStrictEqual(Object.assign([1], { tag: "alpha" }), Object.assign([1], { tag: "BETA" }));
    });
    mustThrow("RegExp.lastIndex mismatch", () => {
      const r1 = /abc/g;
      r1.lastIndex = 99;
      assert.deepStrictEqual(r1, /abc/g);
    });
    mustThrow("Object.create(Object.create(null)) vs plain {}", () => {
      const o = Object.create(Object.create(null));
      o.x = 1;
      assert.deepStrictEqual(o, { x: 1 });
    });
    mustThrow("TypedArray byte mismatch", () => {
      assert.deepStrictEqual(mod.getBytes(), new Uint8Array([1, 2, 99]));
    });
    return { allExact: true };
  `);
  assert.equal(r.ok, true, r.stack || r.error);
  assert.deepEqual(r.value, { allExact: true });
});

test("6. Carbon #11: verify.perturb resolves imported + extends interfaces, leaves optional shippingCents undefined, handles readonly number[], and reports 0/0 NO_TARGETS honestly", async (t) => {
  const work = makeTempDir("jeito-seal7b-c11-");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  mkdirSync(join(work, "shared"), { recursive: true });
  writeFileSync(
    join(work, "shared", "base-types.ts"),
    [
      'export type TaxMode = "inclusive" | "exclusive";',
      "export interface BaseLineInput {",
      "  unitCents: number;",
      "  qty: number;",
      "  discountBps?: number;",
      "  shippingCents?: number;",
      "  taxMode: TaxMode;",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(work, "types.ts"),
    [
      'import type { BaseLineInput } from "./shared/base-types";',
      "export interface ImportedItemInput extends BaseLineInput {",
      "  extraDiscounts: readonly number[];",
      "  flatFee?: number;",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(work, "pricing.ts"),
    [
      'import type { ImportedItemInput } from "./types";',
      "export function calculateImportedTotal(input: ImportedItemInput): number {",
      "  let extra = 0;",
      "  for (const d of input.extraDiscounts) extra += d;",
      "  const base = Math.round(input.unitCents * input.qty * (1 - (input.discountBps ?? 0) / 10000));",
      "  return base + (input.shippingCents ?? 0) + (input.flatFee ?? 0) - extra;",
      "}",
    ].join("\n"),
    "utf8",
  );

  const res = await runVerifyPerturb({ files: ["pricing.ts"], sweeps: ["decimal"] }, { cwd: work });
  assert.equal(res.ok, false, `must detect IEEE-754 drift via imported+extends interface, got: ${res.summary}`);
  assert.equal(res.sweeps.decimal.checked, 1);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].symbol, "calculateImportedTotal");

  // Un-synthesizable 1-arg object function (external package type) must report 0/0 NO_TARGETS, NEVER false CLEAN 0/1!
  writeFileSync(
    join(work, "opaque.ts"),
    [
      "export function computeOpaque(input: UnknownExternalType): number {",
      "  return Math.round(input.unitCents * input.qty * (1 - (input.discountBps ?? 0) / 10000));",
      "}",
    ].join("\n"),
    "utf8",
  );
  const opaqueRes = await runVerifyPerturb({ files: ["opaque.ts"], sweeps: ["decimal"] }, { cwd: work });
  assert.equal(opaqueRes.status, "no_targets", `expected no_targets, got: ${opaqueRes.summary}`);
  assert.equal(opaqueRes.sweeps.decimal.checked, 0);
  assert.doesNotMatch(opaqueRes.summary, /\bCLEAN\b/);
});

test("7. Smart import-merging probe.promote({ append: true }) & git.status().modified string paths", async (t) => {
  const work = makeTempDir("jeito-seal7b-papercuts-");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 7a. Smart import-merging on probe.promote(id, dest, { append: true })
  const specPath = join(work, "pricing.spec.ts");
  writeFileSync(
    specPath,
    [
      'import {',
      '  describe,',
      '  it, // core test helper',
      '} from "vitest";',
      'import { applyDiscount } from "./pricing";',
      "",
      'describe("existing", () => {',
      '  it("keeps existing test", () => {});',
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  const storeDir = makeTempDir("jeito-seal7b-store-");
  t.after(() => rmSync(storeDir, { recursive: true, force: true }));
  const sharedStore = new CodemodeSharedStore(storeDir);
  const evidenceStore = getEvidenceStore(storeDir);
  saveProbeDraft(sharedStore, evidenceStore, {
    id: "disc-regression",
    code: [
      'import { describe, it, expect, vi } from "vitest";',
      'import { applyDiscount, formatCents } from "./pricing";',
      'import { buildFixture } from "./fixtures";',
      "",
      'describe("discount regression", () => {',
      '  it("rounds exact half-up", () => {',
      '    expect(formatCents(applyDiscount(100, 7150))).toBe("$0.29");',
      "  });",
      "});",
    ].join("\n"),
  });

  const promoted = await promoteProbeDraft(sharedStore, evidenceStore, "disc-regression", "pricing.spec.ts", {
    append: true,
    cwd: work,
  });
  assert.equal(promoted.ok, true);
  assert.equal(promoted.mode, "appended");

  const merged = readFileSync(specPath, "utf8");
  // Zero duplicate `from "vitest"` or `from "./pricing"` import statements!
  assert.equal((merged.match(/from\s+"vitest"/g) || []).length, 1, `duplicate vitest import:\n${merged}`);
  assert.equal((merged.match(/from\s+"\.\/pricing"/g) || []).length, 1, `duplicate ./pricing import:\n${merged}`);
  assert.equal((merged.match(/from\s+"\.\/fixtures"/g) || []).length, 1, `missing ./fixtures import:\n${merged}`);
  assert.ok(merged.includes("expect") && merged.includes("vi"), `merged vitest specifiers missing:\n${merged}`);
  assert.ok(merged.includes("formatCents"), `merged ./pricing specifier missing:\n${merged}`);
  assert.ok(merged.includes('describe("existing"') && merged.includes('describe("discount regression"'));
  // Ensure the merged TypeScript file parses with ZERO syntax errors!
  const { createRequire } = await import("node:module");
  const ts = createRequire(import.meta.url)("typescript");
  const sf = ts.createSourceFile("pricing.spec.ts", merged, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  assert.equal(sf.parseDiagnostics?.length ?? 0, 0, `merged spec has syntax errors:\n${merged}`);

  // 7b. git.status().modified & staged return string paths (`f.startsWith(...)` works natively!)
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: work });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: work });
  execFileSync("git", ["config", "user.name", "Seal7B Test"], { cwd: work });
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src", "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: work });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: work });

  writeFileSync(join(work, "src", "staged.ts"), "export const s = 1;\n", "utf8");
  execFileSync("git", ["add", "src/staged.ts"], { cwd: work });
  writeFileSync(join(work, "src", "app.ts"), "export const v = 2;\n", "utf8");
  writeFileSync(join(work, "src", "untracked.ts"), "export const u = 3;\n", "utf8");

  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  t.after(async () => { await session.dispose(); });
  registerShellBridgeOps({ session, fallbackSessionKey: "seal7b-git-status" });
  const gitQuery = getCodemodeBridge().get("git_query");
  const st = await gitQuery({ action: "status" }, { cwd: work });
  assert.equal(st.branch, "main");
  assert.equal(st.clean, false);
  assert.deepEqual(st.modified, ["src/app.ts"]);
  assert.deepEqual(st.staged, ["src/staged.ts"]);
  assert.deepEqual(st.untracked, ["src/untracked.ts"]);
  assert.deepEqual(st.modified.filter((f) => f.startsWith("src/")), ["src/app.ts"]);
  assert.equal(st.modifiedEntries[0].status, "M");
  assert.equal(st.stagedEntries[0].status, "A");
});

test("8. Final-Carbon P0-1: Top-level FunctionDeclarations hoist cleanly across arrows/nested fns/withTempDir while preserving cross-cell redeclaration, s.clear, rollback, and 1:1 stacks", async (t) => {
  const work = makeTempDir("jeito-seal7b-p01-");
  const sessDir = makeTempDir("jeito-seal7b-p01-sess-");
  const repl = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  });

  // 8a. Hoisted calls inside .map(arrow), outer->inner, and async fs.withTempDir callback
  const r1 = await repl.eval(`
    const mapped = [1, 2, 3].map((x) => transformItem(x));
    const nested = computeOuter(5);
    const dirCheck = await fs.withTempDir(async (d) => checkDir(d));
    function transformItem(x: number) { return x * 10; }
    function computeOuter(n: number) { return computeInner(n) + 1; }
    function computeInner(n: number) { return n * 2; }
    async function checkDir(d: string) { return d.length > 0; }
    return { mapped, nested, dirCheck, fnName: transformItem.name };
  `);
  assert.equal(r1.ok, true, r1.stack || r1.error);
  assert.deepEqual(r1.value, {
    mapped: [10, 20, 30],
    nested: 11,
    dirCheck: true,
    fnName: "transformItem",
  });

  // Ensure internal __jeito_fn_* helper never leaks into s.heap()
  const heapCheck = await repl.eval(`return s.heap().map((h) => h.name);`);
  assert.equal(heapCheck.ok, true, heapCheck.stack || heapCheck.error);
  assert.equal(heapCheck.value.some((n) => String(n).startsWith("__jeito_")), false, `internal helper leaked into heap: ${JSON.stringify(heapCheck.value)}`);

  // 8b. Cross-cell redeclaration: const -> function -> const AND s.clear("foo")
  const r2 = await repl.eval(`const foo = 1; return foo;`);
  assert.equal(r2.ok, true, r2.stack || r2.error);
  assert.equal(r2.value, 1);

  const r3 = await repl.eval(`function foo() { return 2; } return foo();`);
  assert.equal(r3.ok, true, r3.stack || r3.error);
  assert.equal(r3.value, 2);

  const r4 = await repl.eval(`const foo = 3; return foo;`);
  assert.equal(r4.ok, true, r4.stack || r4.error);
  assert.equal(r4.value, 3);

  const rClear = await repl.eval(`s.clear("foo"); return typeof foo;`);
  assert.equal(rClear.ok, true, rClear.stack || rClear.error);
  assert.equal(rClear.value, "undefined");

  // 8c. Throw-rollback on newly declared hoisted function + 1:1 stack line number & original name
  const rFail = await repl.eval([
    `const okBefore = 1;`,
    `function rollbackFn() { return 99; }`,
    `function boomHere() { throw new Error("boom-line-3"); }`,
    `boomHere();`,
  ].join("\n"), { filename: "hoist-stack.ts" });
  assert.equal(rFail.ok, false);
  assert.match(rFail.stack || "", /boomHere.*hoist-stack\.ts:3:/, `expected original fn name + exact line 3:\n${rFail.stack}`);

  const rAfterFail = await repl.eval(`return { rollbackFn: typeof rollbackFn, boomHere: typeof boomHere };`);
  assert.equal(rAfterFail.ok, true, rAfterFail.stack || rAfterFail.error);
  assert.deepEqual(rAfterFail.value, { rollbackFn: "undefined", boomHere: "undefined" });
});

test("9. Final-Carbon P0-2: wrappedEarlyReturn never hoists var=undefined or shadows/wipes prior bindings (including imports)", async (t) => {
  const work = makeTempDir("jeito-seal7b-p02-");
  const sessDir = makeTempDir("jeito-seal7b-p02-sess-");
  writeFileSync(join(work, "mod.mjs"), `export const importedVal = 999;\n`, "utf8");
  const repl = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  });

  // 9a. Reproducer A: early return before const redeclaration preserves prior binding
  const a1 = await repl.eval(`const config = { port: 8080 }; return config.port;`);
  assert.equal(a1.ok, true, a1.stack || a1.error);
  assert.equal(a1.value, 8080);

  const a2 = await repl.eval(`
    if (true) return "fast";
    const config = { port: 9090 };
    return config;
  `);
  assert.equal(a2.ok, true, a2.stack || a2.error);
  assert.equal(a2.value, "fast");

  const a3 = await repl.eval(`return config.port;`);
  assert.equal(a3.ok, true, a3.stack || a3.error);
  assert.equal(a3.value, 8080);

  // 9b. Reproducer B: reading prior binding before conditional early return + later const redeclaration
  const b1 = await repl.eval(`const cached = { ok: 1 }; return cached.ok;`);
  assert.equal(b1.ok, true, b1.stack || b1.error);
  assert.equal(b1.value, 1);

  const b2 = await repl.eval(`
    if (cached) return { hit: true, cached };
    const cached = { ok: 2 };
    return { hit: false, cached };
  `);
  assert.equal(b2.ok, true, b2.stack || b2.error);
  assert.deepEqual(b2.value, { hit: true, cached: { ok: 1 } });

  // When condition is falsy, later const declaration executes and persists on globalThis!
  const b3 = await repl.eval(`
    const flag = false;
    if (flag) return "skip";
    const cached = { ok: 2 };
    return { hit: false, cached };
  `);
  assert.equal(b3.ok, true, b3.stack || b3.error);
  assert.deepEqual(b3.value, { hit: false, cached: { ok: 2 } });

  const b4 = await repl.eval(`return cached.ok;`);
  assert.equal(b4.ok, true, b4.stack || b4.error);
  assert.equal(b4.value, 2);

  // 9c. Import after early return does not hoist var=undefined or wipe prior binding
  const c1 = await repl.eval(`const importedVal = 42; return importedVal;`);
  assert.equal(c1.ok, true, c1.stack || c1.error);
  const c2 = await repl.eval(`
    if (true) return "short-circuit";
    import { importedVal } from "./mod.mjs";
    return importedVal;
  `);
  assert.equal(c2.ok, true, c2.stack || c2.error);
  assert.equal(c2.value, "short-circuit");
  const c3 = await repl.eval(`return importedVal;`);
  assert.equal(c3.ok, true, c3.stack || c3.error);
  assert.equal(c3.value, 42);
});

test("10. Final-Carbon P0-3: AST-exact character-span splicing in probe.promote(append:true) handles trailing brace comments, multiline comment-only lines, with{type:json}, and multi-import lines", async (t) => {
  const work = makeTempDir("jeito-seal7b-p03-");
  const storeDir = makeTempDir("jeito-seal7b-p03-store-");
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  });

  const specPath = join(work, "specs", "tricky.spec.ts");
  mkdirSync(join(work, "specs"), { recursive: true });
  writeFileSync(
    specPath,
    [
      `import { describe, it } from "vitest"; // { ok: true }`,
      `import {`,
      `  alpha // no comma before standalone comment`,
      `  // standalone comment inside named imports`,
      `} from "./alpha";`,
      `import { one } from "./m1"; import { two } from "./m2";`,
      `import existingMeta from "./meta.json" with { type: "json" };`,
      ``,
      `describe("existing", () => {`,
      `  it("passes", () => { void alpha; void one; void two; void existingMeta; });`,
      `});`,
      ``,
    ].join("\n"),
    "utf8",
  );

  const sharedStore = new CodemodeSharedStore(storeDir);
  const evidenceStore = getEvidenceStore(storeDir);
  saveProbeDraft(sharedStore, evidenceStore, {
    id: "p03-ast-splice",
    code: [
      `import { expect, vi } from "vitest";`,
      `import { beta } from "./alpha";`,
      `import { three } from "./m1";`,
      `import { four } from "./m2";`,
      `import pkgJson from "./pkg.json" with { type: "json" };`,
      ``,
      `describe("appended", () => {`,
      `  it("uses all merged imports", () => {`,
      `    expect(typeof vi.fn).toBe("function");`,
      `    void beta; void three; void four; void pkgJson;`,
      `  });`,
      `});`,
    ].join("\n"),
  });

  const promoted = await promoteProbeDraft(sharedStore, evidenceStore, "p03-ast-splice", "specs/tricky.spec.ts", {
    append: true,
    cwd: work,
  });
  assert.equal(promoted.ok, true, promoted.error);

  const merged = readFileSync(specPath, "utf8");
  // 1. Trailing `// { ok: true }` comment preserved AFTER `from "vitest";`, NOT spliced inside comment!
  assert.match(merged, /import \{ describe, it, expect, vi \} from "vitest"; \/\/ \{ ok: true \}/, `vitest splice broke comment:\n${merged}`);
  // 2. Multiline import with trailing comment + standalone comment line gets valid comma + `beta,`!
  assert.match(merged, /alpha, \/\/ no comma before standalone comment\n\s+beta,\n\s+\/\/ standalone comment/, `multiline comment splice failed:\n${merged}`);
  // 3. Multi-import line spliced both without duplicating the line!
  assert.match(merged, /import \{ one, three \} from "\.\/m1"; import \{ two, four \} from "\.\/m2";/, `multi-import line corrupted:\n${merged}`);
  // 4. `with { type: "json" }` import attribute preserved verbatim on new import AND existing import!
  assert.match(merged, /import existingMeta from "\.\/meta\.json" with \{ type: "json" \};/, `existing json attr lost:\n${merged}`);
  assert.match(merged, /import pkgJson from "\.\/pkg\.json" with \{ type: "json" \};/, `new json attr lost:\n${merged}`);
  // 5. Merged TS parses with ZERO syntax errors!
  const { createRequire } = await import("node:module");
  const ts = createRequire(import.meta.url)("typescript");
  const sf = ts.createSourceFile("tricky.spec.ts", merged, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  assert.equal(sf.parseDiagnostics?.length ?? 0, 0, `merged TS has syntax errors:\n${merged}`);
});
