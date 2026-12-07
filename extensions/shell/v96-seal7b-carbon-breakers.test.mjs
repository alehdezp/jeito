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
