import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  getCodemodeBridge,
  registerShellBridgeOps,
  resolveBridgeHandler,
  resolveContainedSubCwd,
} from "./codemode-adapter.ts";
import { createRgbaImage, createSolidPng, decodePng, drawRect, encodePng, isPngBuffer } from "./codemode-ego-png.ts";
import {
  resolveEgoBaselinesDir,
  runEgoBaselineLock,
  runEgoBrowser,
  runEgoCaptureStrip,
  runEgoCompare,
  runEgoVisualDiff,
} from "./codemode-ego.ts";
import { runChronosSchedule } from "./codemode-schedule.ts";
import { CodemodeSharedStore, getSharedCodemodeStore } from "./codemode-store.ts";
import { runProbeWhy } from "./codemode-whyline.ts";
import { runProbeTest } from "./codemode-probe.ts";
import { runProbeXray } from "./codemode-xray.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";
import { ShellSession, resolveEffectiveCwd } from "./shell-session.ts";

const fakeExtRoot = mkdtempSync(join(tmpdir(), "jeito-piece-c-runtime-"));
const fakeRuntime = leanCtxPaths(fakeExtRoot);
mkdirSync(fakeRuntime.root, { recursive: true });
writeFileSync(
  fakeRuntime.binary,
  `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "lean-ctx ${LEAN_CTX_VERSION}"; exit 0; fi\nif [ "$1" = "-c" ]; then exec /bin/bash -c "$2"; fi\nexit 2\n`,
);
chmodSync(fakeRuntime.binary, 0o755);
const fakeBinHash = createHash("sha256").update(readFileSync(fakeRuntime.binary)).digest("hex");
writeFileSync(
  fakeRuntime.ready,
  `${JSON.stringify({ version: LEAN_CTX_VERSION, target: leanCtxTarget(), binarySha256: fakeBinHash })}\n`,
);
setLeanCtxRuntimeRootForTests(fakeExtRoot);
test.after(() => rmSync(fakeExtRoot, { recursive: true, force: true }));

function makeNativeCodemode() {
  return {
    name: "codemode",
    description: "native codemode",
    promptSnippet: "snippet",
    promptGuidelines: ["rule"],
    parameters: { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "string" } } },
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
  };
}

function makeFakeRetainCtx(cwd, tools = [{ name: "read" }, { name: "edit" }, { name: "write" }, { name: "bash" }]) {
  return {
    cwd,
    toolCallId: `tc-${Math.random().toString(36).slice(2, 8)}`,
    tools,
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        async release() {},
        collectUnreported(baseUsage) { return { usage: baseUsage }; },
      };
    },
    async executeTool() {
      return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }, isError: false };
    },
  };
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@jeito.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: dir });
}

// ============================================================================
// 1. probe.xray: safe literal do: serialization + timing-jitter non-flip + apply error guard
// ============================================================================
test("Piece C #1 (probe.xray): serializes primitive strings/numbers/booleans + { expr }, suppresses timing-jitter false flips, and never flips on applied.*.error", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-pc-xray-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  writeFileSync(
    join(work, "pricing.ts"),
    [
      "export function applyVipDiscount(cents: number, rawTier: string, count = 1, active = true): number {",
      "  let tier = rawTier;",
      "  let qty = count;",
      "  let isActive = active;",
      "  if (isActive && tier === 'VIP') {",
      "    return Math.round(cents * qty * 0.85);",
      "  }",
      "  return cents * qty;",
      "}",
    ].join("\n"),
    "utf8",
  );

  // 1a. Plain string literal `do: { tier: "VIP", qty: 2, isActive: true }` -> ZERO ReferenceError, flips cleanly!
  writeFileSync(
    join(work, "vip.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { applyVipDiscount } from "./pricing.ts";',
      'const out = applyVipDiscount(1000, "vip", 1, false);',
      'assert.equal(out, 1700, `expected 1700, got ${out}`);',
    ].join("\n"),
    "utf8",
  );
  const litRes = await runProbeXray({
    file: "pricing.ts",
    line: 5,
    cmd: `${JSON.stringify(process.execPath)} --no-warnings --experimental-strip-types vip.test.mjs`,
    capture: ["tier", "qty", "isActive"],
    do: { tier: "VIP", qty: 2, isActive: true },
    cwd: work,
  });
  assert.equal(litRes.ok, true, litRes.error);
  assert.equal(litRes.hit, true);
  assert.equal(litRes.baseline.status, "FAIL");
  assert.equal(litRes.intervention?.status, "PASS", `expected FAIL -> PASS, got applied=${JSON.stringify(litRes.intervention?.applied)}`);
  assert.equal(litRes.flipped, true);
  assert.equal(litRes.transition, "FAIL -> PASS");
  assert.equal(litRes.intervention?.applied?.tier, true);
  assert.equal(litRes.intervention?.applied?.qty, true);
  assert.equal(litRes.intervention?.applied?.isActive, true);

  // 1b. Explicit `{ expr: "qty + 1" }` expression support
  const exprRes = await runProbeXray({
    file: "pricing.ts",
    line: 5,
    target: "pricing.ts::applyVipDiscount",
    args: [1000, "VIP", 2, true],
    capture: ["qty"],
    do: { qty: { expr: "qty + 1" } },
    cwd: work,
  });
  assert.equal(exprRes.ok, true, exprRes.error);
  assert.equal(exprRes.flipped, true);
  assert.equal(exprRes.baseline.value, 1700);
  assert.equal(exprRes.intervention?.value, 2550);

  // 1c. Timing-jitter output MUST NOT trigger false OUTPUT_CHANGED flip
  writeFileSync(
    join(work, "jitter.test.mjs"),
    [
      'import { performance } from "node:perf_hooks";',
      'import { applyVipDiscount } from "./pricing.ts";',
      'const t0 = performance.now();',
      'const out = applyVipDiscount(1000, "STD", 1, true);',
      'const dt = (performance.now() - t0 + Math.random() * 5).toFixed(3);',
      'console.log(`✔ pricing (${dt}ms) duration_ms ${dt} at ${new Date().toISOString()} result=${out}`);',
    ].join("\n"),
    "utf8",
  );
  const jitterRes = await runProbeXray({
    file: "pricing.ts",
    line: 5,
    cmd: `${JSON.stringify(process.execPath)} --no-warnings --experimental-strip-types jitter.test.mjs`,
    capture: ["tier"],
    do: { tier: "STANDARD" },
    cwd: work,
  });
  assert.equal(jitterRes.ok, true, jitterRes.error);
  assert.equal(jitterRes.flipped, false, `timing jitter must NOT flip: ${jitterRes.causalProof}`);
  assert.equal(jitterRes.transition, "NO_CHANGE");

  // 1d. Any `applied.*.error` MUST force `flipped: false` even if stdout varies!
  const errRes = await runProbeXray({
    file: "pricing.ts",
    line: 5,
    cmd: `${JSON.stringify(process.execPath)} --no-warnings --experimental-strip-types jitter.test.mjs`,
    capture: ["tier"],
    do: { tier: { expr: "NON_EXISTENT_VAR_XYZ" } },
    cwd: work,
  });
  assert.equal(errRes.ok, true, errRes.error);
  assert.equal(errRes.flipped, false, "applied error must never report flipped: true");
  assert.equal(errRes.transition, "NO_CHANGE");
  assert.ok(typeof errRes.intervention?.applied?.tier === "object" && "error" in errRes.intervention.applied.tier);
});

// ============================================================================
// 2. probe.why: targetRef on clean git worktree + Tier-1 predicate priority over Tier-2
// ============================================================================
test("Piece C #2 (probe.why): supports baseRef..targetRef on clean worktree and prioritizes Tier-1 branch predicate over Tier-2 return", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "jeito-pc-why-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);

  const makeDiscountFile = (vipCond) => [
    "export function applyVipDiscount(cents, tier) {",
    "  if (cents < 0) return 0;",
    "  if (cents === 0) return 0;",
    "  if (cents > 1_000_000) return cents;",
    "  if (typeof tier !== 'string') return cents;",
    "  if (tier.length === 0) return cents;",
    "  if (tier === 'BLOCKED') return cents;",
    "  if (tier === 'LEGACY') return cents;",
    `  if (${vipCond}) {`,
    "    return Math.round(cents * 0.85);",
    "  }",
    "  return cents;",
    "}",
  ].join("\n");

  writeFileSync(join(repo, "discount.mjs"), makeDiscountFile("tier.toUpperCase() === 'VIP'"), "utf8");
  writeFileSync(
    join(repo, "check.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { applyVipDiscount } from "./discount.mjs";',
      'assert.equal(applyVipDiscount(2000, "vip"), 1700);',
    ].join("\n"),
    "utf8",
  );
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "v1 working"], { cwd: repo });

  // Commit the regression on HEAD (leaving worktree 100% clean!)
  writeFileSync(join(repo, "discount.mjs"), makeDiscountFile("tier === 'VIP'"), "utf8");
  execFileSync("git", ["add", "discount.mjs"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "v2 broken case-sensitive vip"], { cwd: repo });

  const whyRes = await runProbeWhy(
    {
      cmd: `${JSON.stringify(process.execPath)} check.mjs`,
      baseRef: "HEAD~1",
      targetRef: "HEAD",
      cwd: repo,
    },
    { cwd: repo },
  );
  assert.equal(whyRes.ok, true, whyRes.error);
  assert.equal(whyRes.status, "PROVEN", `expected PROVEN, got ${JSON.stringify(whyRes)}`);
  assert.equal(whyRes.targetRef, "HEAD");
  assert.ok(whyRes.provenLinks && whyRes.provenLinks.length > 0);
  // Despite 7 earlier non-diverging `if` statements in discount.mjs, Tier-1 predicate at L9 must win over Tier-2!
  assert.equal(whyRes.provenLinks[0].tier, 1, `expected Tier-1 predicate flip, got: ${JSON.stringify(whyRes.provenLinks)}`);
  assert.equal(whyRes.provenLinks[0].kind, "PREDICATE_FLIP");
  assert.equal(whyRes.provenLinks[0].line, 9);
});

// ============================================================================
// 3. verify.race (Chronos): >=10s timeout + EVENT_LOOP_STALL co-reported with TOCTOU + inline { actor } + Strike-2 Whyline suppression
// ============================================================================
test("Piece C #3 (verify.race & Chronos): honors >=10s timeout, co-reports EVENT_LOOP_STALL with LOST_UPDATE_TOCTOU, supports inline { setup, actor, invariant }, and suppresses Strike-2 Whyline on mutants/schedule", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-pc-chronos-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 3a. Default actor timeout is >= 10s (15s), so a 2.3s workload does NOT false-timeout at old 2000ms limit!
  writeFileSync(
    join(work, "slow-ok.mjs"),
    `await new Promise((r) => setTimeout(r, 2200));\n`,
    "utf8",
  );
  const slowRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} slow-ok.mjs`,
    cwd: work,
    schedules: 1,
    actors: 1,
    asyncPct: false,
  });
  assert.equal(slowRes.ok, true, `2.2s actor must NOT hit old 2000ms timeout: ${slowRes.text}`);
  assert.equal(slowRes.violations.filter((v) => v.kind === "TIMEOUT").length, 0);

  // 3b. Co-report EVENT_LOOP_STALL alongside LOST_UPDATE_TOCTOU + strip /private/var/folders/... prefix!
  mkdirSync(join(work, "data"), { recursive: true });
  writeFileSync(join(work, "data", "state.json"), JSON.stringify({ count: 0 }), "utf8");
  writeFileSync(
    join(work, "stall-and-race.mjs"),
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import { performance } from "node:perf_hooks";',
      'await new Promise((r) => setTimeout(r, 25));',
      '// Synchronous 110ms busy-wait stall (>= 80ms threshold)',
      'const t0 = performance.now();',
      'while (performance.now() - t0 < 110) {}',
      '// Unlocked cross-process read-modify-write TOCTOU on data/state.json',
      'const st = JSON.parse(readFileSync("data/state.json", "utf8"));',
      'st.count += 1;',
      'writeFileSync("data/state.json", JSON.stringify(st));',
    ].join("\n"),
    "utf8",
  );
  const coRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} stall-and-race.mjs`,
    cwd: work,
    schedules: 2,
    actors: 2,
    faults: ["toctou"],
    stallThresholdMs: 80,
    actorTimeoutMs: 10_000,
    timeoutMs: 20_000,
  });
  assert.equal(coRes.ok, false);
  const kinds = new Set(coRes.violations.map((v) => v.kind));
  assert.equal(kinds.has("LOST_UPDATE_TOCTOU"), true, `expected LOST_UPDATE_TOCTOU in ${JSON.stringify(coRes.violations)}`);
  assert.equal(kinds.has("EVENT_LOOP_STALL"), true, `expected EVENT_LOOP_STALL co-reported with TOCTOU in ${JSON.stringify(coRes.violations)}`);
  const toctouV = coRes.violations.find((v) => v.kind === "LOST_UPDATE_TOCTOU");
  assert.equal(String(toctouV?.details?.path || "").includes("/var/folders/"), false, `ephemeral prefix must be stripped: ${toctouV?.details?.path}`);
  assert.equal(String(toctouV?.details?.path || ""), "data/state.json");

  // 3c. Inline workload mode `{ setup, actor, invariant }` catches race without any external test file!
  const inlineRes = await runChronosSchedule({
    cwd: work,
    actors: 2,
    schedules: 2,
    faults: ["toctou"],
    setup: `async ({ dir }) => { fs.writeFileSync(path.join(dir, "counter.json"), JSON.stringify({ n: 0 })); }`,
    actor: `async ({ dir }) => {
      const p = path.join(dir, "counter.json");
      const obj = JSON.parse(fs.readFileSync(p, "utf8"));
      obj.n += 1;
      fs.writeFileSync(p, JSON.stringify(obj));
    }`,
    invariant: `async ({ dir, actors }) => {
      const obj = JSON.parse(fs.readFileSync(path.join(dir, "counter.json"), "utf8"));
      assert.equal(obj.n, actors, "lost update detected in inline invariant");
    }`,
  });
  assert.equal(inlineRes.ok, false, `expected inline workload mode to catch race:\n${inlineRes.text}`);
  assert.ok(
    inlineRes.violations.some((v) => v.kind === "LOST_UPDATE_TOCTOU" || v.kind === "ASSERTION_OR_EXIT_FAIL"),
    `expected race/invariant violation, got: ${JSON.stringify(inlineRes.violations)}`,
  );

  // 3d. Strike-2 Whyline MUST be suppressed on `mutants: survivors_found` AND on `schedule` failures!
  const bridge = new Map();
  bridge.set("verify.test", async (args) => {
    if (args?.mutants) {
      return {
        ok: false,
        exitCode: 0,
        mutants: { status: "survivors_found", survivingCount: 2, survivingMutants: [{ id: "m1" }, { id: "m2" }] },
        text: "[MUTANTS] 2 surviving mutants",
      };
    }
    return { ok: true, exitCode: 0, text: "[TEST PASS]" };
  });
  const handler = resolveBridgeHandler(bridge, "verify.test");
  const ctx = { cwd: work, sessionManager: { getSessionId: () => `pc-strike-${Date.now()}` } };
  const m1 = await handler({ command: "node -e 'process.exit(0)'", mutants: true, cwd: work }, ctx);
  const m2 = await handler({ command: "node -e 'process.exit(0)'", mutants: true, cwd: work }, ctx);
  assert.equal(m1.ok, false);
  assert.equal(m2.ok, false);
  assert.equal(m2.whyline, undefined, "Strike-2 Whyline must NOT run on survivors_found");
  assert.equal(String(m2.text || "").includes("[WHYLINE]"), false, `must NOT overwrite mutant report with WHYLINE: ${m2.text}`);

  const r1 = await handler({ command: `${JSON.stringify(process.execPath)} stall-and-race.mjs`, schedule: { actors: 2, schedules: 1, stallThresholdMs: 80 }, cwd: work }, ctx);
  const r2 = await handler({ command: `${JSON.stringify(process.execPath)} stall-and-race.mjs`, schedule: { actors: 2, schedules: 1, stallThresholdMs: 80 }, cwd: work }, ctx);
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.equal(r2.whyline, undefined, "Strike-2 Whyline must NOT run on Chronos schedule violations");
  assert.equal(String(r2.text || "").includes("[WHYLINE]"), false, `must NOT overwrite schedule report with WHYLINE: ${r2.text}`);
});

// ============================================================================
// 4. Node Post-Return Timer Exit + Sibling Git Worktree cwd + _normIntentWhy + tx.trim dry-run hint
// ============================================================================
test("Piece C #4 (Node timer exit, sibling git worktree cwd, _normIntentWhy, tx.trim dry-run hint)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "jeito-pc-infra-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 4a. Node codemode script with un-unref'd setInterval(() => {}, 5000) exits in <3s with lingering-timer diagnostic!
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => { await session.dispose(); });
  registerShellBridgeOps({ session });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey: `pc-timer-${Date.now()}` });

  const t0 = performance.now();
  const timerRes = await adapter.execute(
    "pc-node-timer",
    {
      interpreter: "node",
      code: [
        "setInterval(() => {}, 5000);",
        "return { done: true, leaked: 1 };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(root),
  );
  const elapsedMs = performance.now() - t0;
  assert.equal(timerRes.isError, false, `unexpected error: ${timerRes.content?.[0]?.text}`);
  assert.ok(elapsedMs < 3000, `Node script with lingering 5s interval must return in <3s, took ${Math.round(elapsedMs)}ms`);
  const outText = String(timerRes.content?.[0]?.text || "");
  assert.match(outText, /"done":\s*true/);
  assert.match(outText, /lingering active handles at script exit:\s*\d+\s*timer\(s\)/i);

  // 4b. resolveContainedSubCwd accepts a real sibling git worktree, rejects /etc and unrelated /tmp dir
  const mainRepo = join(root, "repo-main");
  const siblingWt = join(root, "repo-sibling");
  const unrelatedDir = join(root, "unrelated");
  mkdirSync(mainRepo, { recursive: true });
  mkdirSync(unrelatedDir, { recursive: true });
  initGitRepo(mainRepo);
  writeFileSync(join(mainRepo, "README.md"), "# test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: mainRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo });
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/sib", siblingWt], { cwd: mainRepo });

  assert.equal(resolveContainedSubCwd("../repo-sibling", mainRepo), realpathSync(siblingWt));
  assert.throws(() => resolveContainedSubCwd("/etc", mainRepo), /Refused cwd outside workspace/i);
  assert.equal(resolveContainedSubCwd("../unrelated", mainRepo), realpathSync(unrelatedDir), "full-allow allows existing non-secret dirs");
  assert.throws(() => resolveContainedSubCwd("../unrelated", mainRepo, { restricted: true }), /Refused cwd outside workspace/i);

  // 4c. _normIntentWhy across QuickJS, Node 24, and Python 3
  const recordedWhy = [];
  const bridge = getCodemodeBridge();
  const prevIntentWhy = bridge.get("intent.why");
  bridge.set("intent.why", async (args) => {
    recordedWhy.push(args);
    return { ok: true, received: args };
  });
  t.after(() => {
    if (prevIntentWhy) bridge.set("intent.why", prevIntentWhy);
    else bridge.delete("intent.why");
  });

  // QuickJS prelude check
  const qjsWhy = [];
  const savedIntent = globalThis.intent;
  try {
    delete globalThis.intent;
    const mockTools = {
      async __jeito_rt(payload) {
        if (payload?.op === "intent.why") qjsWhy.push(payload.args);
        return { ok: true };
      },
    };
    const fn = new Function("tools", `${CODEMODE_PRELUDE}\nreturn (async () => { await intent.why("src/tools/edit.ts"); await intent.why("src/tools/edit.ts:execute"); await intent.why("src/tools/edit.ts::execute"); await intent.why("why rate limit?"); })();`);
    await fn(mockTools);
  } finally {
    if (savedIntent !== undefined) globalThis.intent = savedIntent; else delete globalThis.intent;
  }
  assert.deepEqual(qjsWhy, [
    { path: "src/tools/edit.ts" },
    { path: "src/tools/edit.ts", symbol: "execute" },
    { path: "src/tools/edit.ts", symbol: "execute" },
    { query: "why rate limit?" },
  ]);

  // Node 24 bridge check
  recordedWhy.length = 0;
  const nodeWhyRes = await adapter.execute(
    "pc-node-why",
    {
      interpreter: "node",
      code: [
        'await intent.why("src/tools/edit.ts");',
        'await intent.why("src/tools/edit.ts:execute");',
        'await intent.why("why rate limit?");',
        'return { ok: true };',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(root),
  );
  assert.equal(nodeWhyRes.isError, false, nodeWhyRes.content?.[0]?.text);
  assert.deepEqual(recordedWhy, [
    { path: "src/tools/edit.ts" },
    { path: "src/tools/edit.ts", symbol: "execute" },
    { query: "why rate limit?" },
  ]);

  // Python 3 bridge check
  recordedWhy.length = 0;
  const pyWhyRes = await adapter.execute(
    "pc-py-why",
    {
      interpreter: "python3",
      code: [
        'jeito.intent.why("src/tools/edit.ts")',
        'jeito.intent.why("src/tools/edit.ts:execute")',
        'jeito.intent.why("why rate limit?")',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(root),
  );
  assert.equal(pyWhyRes.isError, false, pyWhyRes.content?.[0]?.text);
  assert.deepEqual(recordedWhy, [
    { path: "src/tools/edit.ts" },
    { path: "src/tools/edit.ts", symbol: "execute" },
    { query: "why rate limit?" },
  ]);

  // 4d. tx.trim (`world.trim`) dry-run hint in .text
  const trimBridge = new Map();
  trimBridge.set("world.trim", async () => ({ ok: true, applied: false, hunks: [{ file: "a.ts" }], text: "1 redundant hunk" }));
  const trimHandler = resolveBridgeHandler(trimBridge, "world.trim");
  const trimRes = await trimHandler({ testCmd: "npm test" }, { cwd: root });
  assert.match(trimRes.text, /apply:\s*false \(dry-run\).*pass \{ apply: true \}/i);
});

// ============================================================================
// 5. ego: setViewport/setViewportSize, page.audit fixed-footer occlusion + overflowX/maxScrollY,
//         captureStrip viewport & playState fix, baselineLock -> visualDiff (+ self-diff throw), visual.compare({ images })
// ============================================================================
test("Piece C #5 (ego): setViewport/setViewportSize, page.audit elementFromPoint occlusion, captureStrip playState/viewport, baselineLock->visualDiff, and visual.compare({ images })", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-pc-ego-"));
  const stateDir = join(work, "state");
  mkdirSync(stateDir, { recursive: true });
  const baselineId = `pc_bl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const baselinesDir = resolveEgoBaselinesDir();
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    for (const suffix of [".json", "-1280x800.png", "-375x812.png", "-default.png"]) {
      rmSync(join(baselinesDir, `${baselineId}${suffix}`), { force: true });
    }
  });

  // Craft deterministic PNGs (before vs after)
  const beforeImg = createRgbaImage(120, 80, [20, 24, 32, 255]);
  const afterImg = createRgbaImage(120, 80, [20, 24, 32, 255]);
  drawRect(afterImg, 20, 15, 30, 20, [250, 80, 60, 255]);
  const beforePng = encodePng(beforeImg);
  const afterPng = encodePng(afterImg);
  const beforeB64 = beforePng.toString("base64");
  const afterB64 = afterPng.toString("base64");
  const modeFile = join(work, "page-mode.txt");
  writeFileSync(modeFile, "before", "utf8");

  const fakeEgoBin = join(work, "fake-ego-pc.mjs");
  writeFileSync(
    fakeEgoBin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const BEFORE_B64 = ${JSON.stringify(beforeB64)};
const AFTER_B64 = ${JSON.stringify(afterB64)};
const MODE_FILE = ${JSON.stringify(modeFile)};

let curVp = { width: 1280, height: 800 };
let curUrl = "http://127.0.0.1:4196/";
const cdpCalls = [];
let clickedOpen = false;

const stickyBar = {
  tagName: "FOOTER",
  id: "",
  className: "mobile-sticky-bar",
  parentElement: null,
  contains: () => false,
  getAttribute: () => null,
  getBoundingClientRect: () => ({ x: 0, y: 740, left: 0, top: 740, width: 375, height: 72, right: 375, bottom: 812 }),
};
const confirmBtn = {
  tagName: "BUTTON",
  id: "confirm-booking-btn",
  className: "primary-btn",
  textContent: "Confirm Booking",
  parentElement: null,
  contains: () => false,
  matches: (sel) => sel.includes("button"),
  getAttribute: (k) => (k === "id" ? "confirm-booking-btn" : null),
  setAttribute() {},
  getBoundingClientRect: () => ({ x: 16, y: 750, left: 16, top: 750, width: 343, height: 46.5, right: 359, bottom: 796.5 }),
};
const drawerEl = {
  tagName: "ASIDE",
  id: "drawer",
  className: "drawer",
  textContent: "Drawer",
  parentElement: null,
  contains: () => false,
  getAttribute: (k) => (k === "id" ? "drawer" : null),
  getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }),
};

const page = {
  label: "p1",
  cdpCalls,
  cdp: async (method, params) => {
    cdpCalls.push({ method, params });
    if (method === "Emulation.setDeviceMetricsOverride" && params) {
      curVp = { width: params.width, height: params.height };
    }
  },
  goto: async (u) => { curUrl = u; },
  click: async (sel) => { if (sel === "#open") clickedOpen = true; },
  screenshot: async ({ path: outPath }) => {
    const mode = readFileSync(MODE_FILE, "utf8").trim();
    const useAfter = mode === "after" || clickedOpen;
    writeFileSync(outPath, Buffer.from(useAfter ? AFTER_B64 : BEFORE_B64, "base64"));
    return outPath;
  },
  evaluate: async (fn, arg) => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevLoc = globalThis.location;
    globalThis.location = { href: curUrl };
    globalThis.window = {
      innerWidth: curVp.width,
      innerHeight: curVp.height,
      scrollY: 350,
      location: { href: curUrl },
      getComputedStyle: (el) => {
        if (el === stickyBar) return { display: "flex", visibility: "visible", opacity: "1", position: "fixed", zIndex: "100", pointerEvents: "auto", getPropertyValue: () => "" };
        if (el === drawerEl) return { display: "block", visibility: "visible", opacity: "1", transform: "none", transitionProperty: "transform", transitionDuration: "0.28s", animationName: "none", animationDuration: "0s", getPropertyValue: () => "" };
        return { display: "block", visibility: "visible", opacity: "1", position: "static", zIndex: "auto", getPropertyValue: () => "" };
      },
    };
    globalThis.document = {
      title: "Booking QA",
      head: { appendChild() {} },
      body: {
        scrollWidth: curVp.width + 24,
        scrollHeight: curVp.height + 350,
        querySelectorAll: (sel) => (sel.includes("button") ? [confirmBtn] : [drawerEl, confirmBtn]),
      },
      documentElement: {
        clientWidth: curVp.width,
        clientHeight: curVp.height,
        scrollWidth: curVp.width + 24,
        scrollHeight: curVp.height + 350,
        appendChild() {},
      },
      styleSheets: [],
      getElementById: () => null,
      createElement: () => ({ id: "", textContent: "" }),
      querySelector: () => globalThis.document.body,
      querySelectorAll: (sel) => (sel.includes("button") ? [confirmBtn] : [drawerEl, confirmBtn]),
      // Mobile viewport: fixed footer covers #confirm-booking-btn at its center!
      elementFromPoint: () => (curVp.width < 768 ? stickyBar : confirmBtn),
      // 0ms display:none -> block snap has NO active WAAPI animations!
      getAnimations: () => [],
    };
    try { return await fn(arg); }
    finally { globalThis.document = prevDoc; globalThis.window = prevWin; globalThis.location = prevLoc; }
  },
};

const task = { spaceId: 55, pages: async () => [{ label: "p1" }], page: () => page };
await new AsyncFunction("listTaskSpaces", "taskSpace", code)(async () => [{ id: 55, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(fakeEgoBin, 0o755);

  const store = getSharedCodemodeStore("pc-ego", stateDir);

  // 5a. page.setViewport + page.setViewportSize + page.audit fixed-footer occlusion + overflowX/maxScrollY
  const runRes = await runEgoBrowser(
    `
    await page.setViewport({ width: 375, height: 812 });
    const mobileAudit = await page.audit({ checkLayout: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    const desktopAudit = await page.audit({ checkLayout: true });
    return { mobileAudit, desktopAudit, cdpCalls: page.__egoRawPage.cdpCalls };
    `,
    { bin: fakeEgoBin, cwd: work },
    store,
  );
  assert.equal(runRes.ok, true, runRes.error);
  const { mobileAudit, desktopAudit, cdpCalls } = runRes.value;
  const vpCalls = cdpCalls.filter((c) => c.method === "Emulation.setDeviceMetricsOverride");
  assert.equal(vpCalls.length, 2);
  assert.equal(vpCalls[0]?.params?.width, 375);
  assert.equal(vpCalls[0]?.params?.mobile, false);
  assert.equal(vpCalls[1]?.params?.width, 1280);
  assert.equal(vpCalls[1]?.params?.mobile, false);

  assert.equal(mobileAudit.overflowX, 24);
  assert.equal(mobileAudit.maxScrollY, 350);
  const occ = mobileAudit.collisions.find((c) => c.kind === "CONTROL_OCCLUDED");
  assert.ok(occ, `expected CONTROL_OCCLUDED on mobile, got: ${JSON.stringify(mobileAudit.collisions)}`);
  assert.equal(occ.target, "#confirm-booking-btn");
  assert.equal(occ.coveredBy, "footer.mobile-sticky-bar");
  assert.equal(occ.overlapPx, 46.5);
  assert.equal(desktopAudit.collisions.filter((c) => c.kind === "CONTROL_OCCLUDED").length, 0);

  // 5b. ego.captureStrip honors viewport AND does NOT fabricate playState:"running" on static CSS transition-* during 0ms snap
  const stripRes = await runEgoCaptureStrip(
    {
      url: "http://127.0.0.1:4196/",
      viewport: { width: 1280, height: 800 },
      action: { click: "#open" },
      framesMs: [0, 50],
      bin: fakeEgoBin,
      cwd: work,
    },
    store,
  );
  assert.equal(stripRes.ok, true, stripRes.error);
  assert.equal(stripRes.frames.every((f) => f.activeAnimations.length === 0), true, `0ms snap must report 0 activeAnimations, got: ${JSON.stringify(stripRes.frames)}`);
  assert.match(String(stripRes.text || ""), /\[EGO CAPTURE STRIP\]/);

  // 5c. ego.visualDiff({ url }) alone with NO baseline/action/beforeUrl MUST throw a clear actionable error!
  await assert.rejects(
    () => runEgoVisualDiff({ url: "http://127.0.0.1:9999/unbaselined", bin: fakeEgoBin, cwd: work }, store),
    /before|baselineLock/i,
  );

  // 5d. ego.baselineLock persists per-viewport PNGs -> ego.visualDiff({ url, baselineId }) diffs cleanly & tags clusters with viewport!
  writeFileSync(modeFile, "before", "utf8");
  const lockRes = await runEgoBaselineLock(
    "http://127.0.0.1:4196/",
    { baselineId, viewports: [{ width: 1280, height: 800 }, { width: 375, height: 812 }], bin: fakeEgoBin, cwd: work },
    store,
  );
  assert.equal(lockRes.ok, true, lockRes.error);
  assert.equal(lockRes.screenshots?.length, 2, `expected 2 baseline PNGs, got: ${JSON.stringify(lockRes.screenshots)}`);
  assert.equal(existsSync(lockRes.screenshots[0].path), true);

  writeFileSync(modeFile, "after", "utf8");
  const diffRes = await runEgoVisualDiff(
    { url: "http://127.0.0.1:4196/", baselineId, bin: fakeEgoBin, cwd: work },
    store,
  );
  assert.equal(diffRes.ok, true, diffRes.error);
  assert.ok(diffRes.changedPixelCount > 0, "expected pixel diff against locked baseline");
  assert.equal(diffRes.viewports?.length, 2);
  assert.ok(diffRes.changedClusters.length >= 2);
  assert.ok(diffRes.changedClusters.every((c) => typeof c.viewport === "string" && /^\d+x\d+$/.test(c.viewport)), `every cluster must have viewport tag: ${JSON.stringify(diffRes.changedClusters)}`);

  // Auto-resolved session baseline when calling ego.visualDiff({ url }) without explicit baselineId!
  const autoDiffRes = await runEgoVisualDiff(
    { url: "http://127.0.0.1:4196/", bin: fakeEgoBin, cwd: work },
    store,
  );
  assert.equal(autoDiffRes.ok, true, autoDiffRes.error);
  assert.ok(autoDiffRes.changedPixelCount > 0);

  // Action mode: single url + action captures before -> click -> after and diffs!
  writeFileSync(modeFile, "before", "utf8");
  const actDiffRes = await runEgoVisualDiff(
    { url: "http://127.0.0.1:4196/drawer", action: { click: "#open" }, viewport: { width: 1280, height: 800 }, bin: fakeEgoBin, cwd: work },
    store,
  );
  assert.equal(actDiffRes.ok, true, actDiffRes.error);
  assert.ok(actDiffRes.changedPixelCount > 0, "single-url action diff must detect post-click change");

  // 5e. visual.compare({ images: [{ label, path }] }) stitches saved PNGs side-by-side without browser!
  const imgA = join(work, "before-shot.png");
  const imgB = join(work, "after-shot.png");
  writeFileSync(imgA, createSolidPng(64, 48, [30, 60, 120, 255]));
  writeFileSync(imgB, createSolidPng(64, 48, [180, 60, 40, 255]));
  const cmpRes = await runEgoCompare(
    {
      images: [
        { label: "before", path: imgA },
        { label: "after", path: imgB },
      ],
      cwd: work,
    },
    store,
  );
  assert.equal(cmpRes.ok, true, cmpRes.error);
  assert.equal(cmpRes.mode, "images");
  assert.equal(cmpRes.stateCount, 2);
  assert.ok(cmpRes.pngPath && isPngBuffer(readFileSync(cmpRes.pngPath)));
  assert.ok(decodePng(readFileSync(cmpRes.pngPath)).width > 128);
  assert.match(cmpRes.text, /before \| after/);
});

// ============================================================================
// 6. Breaker Seals: P0 resolveContainedSubCwd, __jeito_finish_script exitCode/bg/server,
//    probe.xray serializeDoValue strings & Python objects, & codemode envelope slimming
// ============================================================================
test("Piece C #6a (Security BLOCKER 1): resolveContainedSubCwd rejects spoofed .git worktree pointers and .git/hooks while allowing real sibling worktrees", (t) => {
  const root = mkdtempSync(join(tmpdir(), "jeito-pc-sec-cwd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const victim = join(root, "victim");
  const realWt = join(root, "real-wt");
  const evilDirectGit = join(root, "evil-direct-git");
  const evilStealWt = join(root, "evil-steal-wt");
  mkdirSync(victim, { recursive: true });
  mkdirSync(evilDirectGit, { recursive: true });
  mkdirSync(evilStealWt, { recursive: true });

  initGitRepo(victim);
  writeFileSync(join(victim, "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: victim });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: victim });
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/real-wt", realWt], { cwd: victim });
  mkdirSync(join(realWt, "nested"), { recursive: true });

  // Attack 1: spoofed .git file pointing directly to victim/.git
  writeFileSync(join(evilDirectGit, ".git"), `gitdir: ${join(victim, ".git")}\n`, "utf8");
  // Attack 2: spoofed .git file pointing to victim/.git/worktrees/real-wt
  writeFileSync(join(evilStealWt, ".git"), `gitdir: ${join(victim, ".git", "worktrees", "real-wt")}\n`, "utf8");
  // Attack 3: inside victim/.git/hooks
  const hooksDir = join(victim, ".git", "hooks");
  mkdirSync(hooksDir, { recursive: true });

  assert.throws(() => resolveContainedSubCwd(evilDirectGit, victim, { restricted: true }), /Refused cwd/i, "evil-direct-git must be rejected in restricted mode");
  assert.throws(() => resolveContainedSubCwd(evilStealWt, victim, { restricted: true }), /Refused cwd/i, "evil-steal-wt must be rejected in restricted mode");
  assert.throws(() => resolveContainedSubCwd(hooksDir, victim), /Refused cwd/i, "victim/.git/hooks must be rejected");
  assert.throws(() => resolveContainedSubCwd(join(victim, ".git"), victim), /Refused cwd/i, "victim/.git must be rejected");

  // Genuine sibling worktree + subdirectory MUST be allowed
  assert.equal(resolveContainedSubCwd(realWt, victim), realpathSync(realWt));
  assert.equal(resolveContainedSubCwd(join(realWt, "nested"), victim, { restricted: true }), realpathSync(join(realWt, "nested")));
});

test("Piece C #6b (BLOCKER 2a & 2b): __jeito_finish_script preserves non-zero process.exitCode, skips forced exit in background mode, and never kills live listening servers", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "jeito-pc-finish-"));
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => {
    await session.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey: `pc-finish-${Date.now()}`, foregroundWaitSeconds: 5 });

  // 6b-1 (2a): Foreground script sets process.exitCode = 7 AND leaves lingering setInterval -> exits fast with exitCode 7 (NOT 0!)
  const t0 = performance.now();
  const exitCodeRes = await adapter.execute(
    "pc-exitcode-7",
    {
      interpreter: "node",
      code: [
        "const h = setInterval(() => {}, 60_000);",
        "process.exitCode = 7;",
        "console.log('exiting-with-7');",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(root),
  );
  const dt = performance.now() - t0;
  assert.ok(dt < 4_500, `expected fast forced exit with exitCode 7, took ${Math.round(dt)}ms`);
  assert.equal(exitCodeRes.isError, true, "non-zero process.exitCode must be reported as error");
  assert.equal(exitCodeRes.details?.exitCode, 7, `expected preserved exitCode 7, got ${JSON.stringify(exitCodeRes.details)}`);

  // 6b-2 (2b - live Server): Foreground script starts net.createServer().listen(0) + timer closing it after 180ms -> must NOT kill server prematurely!
  const srvRes = await adapter.execute(
    "pc-live-server",
    {
      interpreter: "node",
      code: [
        'import net from "node:net";',
        "const srv = net.createServer();",
        "await new Promise((r) => srv.listen(0, '127.0.0.1', r));",
        "setTimeout(() => { console.log('SERVER_LIVED_AND_CLOSED'); srv.close(); }, 180);",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(root),
  );
  assert.equal(srvRes.isError, false, srvRes.content?.[0]?.text);
  assert.match(String(srvRes.content?.[0]?.text ?? ""), /SERVER_LIVED_AND_CLOSED/);
  assert.doesNotMatch(String(srvRes.content?.[0]?.text ?? ""), /lingering active handles/i);

  // 6b-3 (2b - // @background): Background script with setInterval MUST stay running (not force-exited by __jeito_finish_script!)
  const bgRes = await adapter.execute(
    "pc-bg-interval",
    {
      interpreter: "node",
      code: [
        "// @background",
        "setInterval(() => { console.log('bg-tick'); }, 80);",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(root),
  );
  const bgJobId = bgRes.details?.jobId;
  assert.ok(bgJobId, `expected background jobId, got: ${JSON.stringify(bgRes.details)}`);
  await new Promise((r) => setTimeout(r, 320));
  const inspectRes = await session.executeJobs({ id: bgJobId, wait: 0 });
  assert.equal(inspectRes.details?.status, "running", `background interval script must remain running, got: ${JSON.stringify(inspectRes.details)}`);
  await session.executeJobs({ id: bgJobId, signal: "term", wait: 2 });
});

test("Piece C #6c (MEDIUM BUG 3): probe.xray serializeDoValue keeps plain strings quoted (including '007' and quotes/newlines) and converts Python booleans/null recursively", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-pc-xray-ser-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // JS/TS: plain strings "007" and '"hello\nworld"' MUST remain typeof === "string" (never stripped to number 7 or raw expr!)
  writeFileSync(
    join(work, "codes.ts"),
    [
      "export function inspectCode(initial: string) {",
      "  let code = initial;",
      "  return { code, kind: typeof code, len: code.length };",
      "}",
    ].join("\n"),
    "utf8",
  );
  const strNumRes = await runProbeXray({
    file: "codes.ts",
    line: 3,
    target: "codes.ts::inspectCode",
    args: ["abc"],
    capture: ["code"],
    do: { code: "007" },
    cwd: work,
  });
  assert.equal(strNumRes.ok, true, strNumRes.error);
  assert.deepEqual(strNumRes.intervention?.value, { code: "007", kind: "string", len: 3 });

  const quotedNewline = '"hello\nworld"';
  const strQuoteRes = await runProbeXray({
    file: "codes.ts",
    line: 3,
    target: "codes.ts::inspectCode",
    args: ["abc"],
    capture: ["code"],
    do: { code: quotedNewline },
    cwd: work,
  });
  assert.equal(strQuoteRes.ok, true, strQuoteRes.error);
  assert.deepEqual(strQuoteRes.intervention?.value, { code: quotedNewline, kind: "string", len: quotedNewline.length });

  // Python: nested object/array with true/false/null AND "007" string must serialize to valid Python (True/False/None/"007")
  writeFileSync(
    join(work, "cfg.py"),
    [
      "def read_cfg(initial):",
      "    cfg = initial",
      "    return {'active': cfg['active'], 'empty': cfg['empty'], 'code': cfg['code'], 'is_str': isinstance(cfg['code'], str), 'flags': cfg['flags']}",
      "",
    ].join("\n"),
    "utf8",
  );
  const pyObjRes = await runProbeXray({
    file: "cfg.py",
    line: 3,
    target: "cfg.py::read_cfg",
    args: [{ active: false, empty: "non-null", code: "x", flags: [true] }],
    capture: ["cfg"],
    do: { cfg: { active: true, empty: null, code: "007", flags: [false, null] } },
    cwd: work,
  });
  assert.equal(pyObjRes.ok, true, pyObjRes.error);
  assert.equal(pyObjRes.flipped, true);
  assert.deepEqual(pyObjRes.intervention?.value, {
    active: true,
    empty: null,
    code: "007",
    is_str: true,
    flags: [false, null],
  });
});

test("Piece C #6d (Envelope-Echo Slimming): read().rawText and sh().recovery/captureComplete/duplicate bytes are non-enumerable in JSON.stringify while readable in JS (QuickJS & Node)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "jeito-pc-slim-"));
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => {
    await session.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const bigBody = "export const line = 'hello-world';\n".repeat(40);
  const fakeReadPayload = {
    ok: true,
    exists: true,
    status: "success",
    path: "src/app.ts",
    hash: "AABBCCDD",
    text: `[src/app.ts#AABBCCDD]\n1:export const line = 'hello-world';`,
    rawText: bigBody,
    complete: true,
  };
  const fakeBashPayload = {
    kind: "bash",
    status: "completed",
    exitCode: 0,
    isError: false,
    output: "ok-line",
    text: "ok-line",
    captureComplete: true,
    capturedBytes: 7,
    outputBytes: 7,
    shownBytes: 7,
    omittedBytes: 0,
    recovery: {
      logPath: "/tmp/fake.log",
      logKind: "lean",
      sessionLocal: true,
      tee: { eligible: true, available: true, paths: ["/tmp/fake-tee.log"], buffered: true },
    },
  };

  // 1. QuickJS prelude check
  const qjsRes = await (async () => {
    const savedGlobals = new Map();
    for (const k of ["read", "sh", "all", "fs"]) {
      savedGlobals.set(k, globalThis[k]);
      delete globalThis[k];
    }
    const mockTools = {
      async read() { return { ...fakeReadPayload }; },
      async bash() { return { ...fakeBashPayload, recovery: { ...fakeBashPayload.recovery } }; },
    };
    try {
      const fn = new Function("tools", `${CODEMODE_PRELUDE}\nreturn (async () => { const [r, s] = await all([read("src/app.ts"), sh("echo ok")]); return { rawAccessible: r.rawText.includes("hello-world"), recAccessible: s.recovery.logPath, capAccessible: s.captureComplete, rJson: JSON.stringify(r), sJson: JSON.stringify(s) }; })();`);
      return await fn(mockTools);
    } finally {
      for (const [k, v] of savedGlobals) {
        if (v !== undefined) globalThis[k] = v; else delete globalThis[k];
      }
    }
  })();
  assert.equal(qjsRes.rawAccessible, true);
  assert.equal(qjsRes.recAccessible, "/tmp/fake.log");
  assert.equal(qjsRes.capAccessible, true);
  assert.equal(qjsRes.rJson.includes('"rawText"'), false, `QuickJS JSON.stringify(read) must NOT serialize rawText: ${qjsRes.rJson}`);
  assert.equal(qjsRes.sJson.includes('"recovery"'), false, `QuickJS JSON.stringify(sh) must NOT serialize recovery: ${qjsRes.sJson}`);
  assert.equal(qjsRes.sJson.includes('"captureComplete"'), false, `QuickJS JSON.stringify(sh) must NOT serialize captureComplete:true: ${qjsRes.sJson}`);
  assert.equal(qjsRes.sJson.includes('"capturedBytes"'), false, `QuickJS JSON.stringify(sh) must NOT serialize capturedBytes: ${qjsRes.sJson}`);
  assert.equal(qjsRes.sJson.includes('"text"'), false, `QuickJS JSON.stringify(sh) must NOT duplicate output into text: ${qjsRes.sJson}`);

  // 2. Node 24 bridged check
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey: `pc-slim-${Date.now()}`, foregroundWaitSeconds: 10 });
  const ctx = makeFakeRetainCtx(root);
  ctx.executeTool = async (name) => {
    if (name === "read") {
      return { result: { content: [{ type: "text", text: fakeReadPayload.text }], structuredContent: { ...fakeReadPayload } }, isError: false };
    }
    if (name === "bash") {
      return { result: { content: [{ type: "text", text: fakeBashPayload.output }], structuredContent: { ...fakeBashPayload, recovery: { ...fakeBashPayload.recovery } } }, isError: false };
    }
    return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }, isError: false };
  };
  const nodeRes = await adapter.execute(
    "pc-node-slim",
    {
      interpreter: "node",
      code: [
        'const [r, s] = await all([read("src/app.ts"), sh("echo ok")]);',
        'return { rawAccessible: r.rawText.includes("hello-world"), recAccessible: s.recovery.logPath, capAccessible: s.captureComplete, rJson: JSON.stringify(r), sJson: JSON.stringify(s) };',
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(nodeRes.isError, false, nodeRes.content?.[0]?.text);
  const parsed = JSON.parse(String(nodeRes.content?.[0]?.text ?? "{}"));
  assert.equal(parsed.rawAccessible, true);
  assert.equal(parsed.recAccessible, "/tmp/fake.log");
  assert.equal(parsed.capAccessible, true);
  assert.equal(parsed.rJson.includes('"rawText"'), false, `Node JSON.stringify(read) must NOT serialize rawText: ${parsed.rJson}`);
  assert.equal(parsed.sJson.includes('"recovery"'), false, `Node JSON.stringify(sh) must NOT serialize recovery: ${parsed.sJson}`);
  assert.equal(parsed.sJson.includes('"captureComplete"'), false, `Node JSON.stringify(sh) must NOT serialize captureComplete:true: ${parsed.sJson}`);
  assert.equal(parsed.sJson.includes('"capturedBytes"'), false, `Node JSON.stringify(sh) must NOT serialize capturedBytes: ${parsed.sJson}`);
  assert.equal(parsed.sJson.includes('"text"'), false, `Node JSON.stringify(sh) must NOT duplicate output into text: ${parsed.sJson}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. Real-session cross-boundary fixes: ~/ cwd expansion, fs.statBatch/exists home admission, and bash { background: true, wait: N } soft-wait
// ─────────────────────────────────────────────────────────────────────────────
test("Cross-boundary shell fixes: ~/ cwd expansion (bash/codemode/git), fs.statBatch home admission with secret blocks, and bash background+wait soft-wait", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-xbound-work-"));
  const homeSandbox = mkdtempSync(join(homedir(), ".jeito-xbound-home-"));
  const homeRel = basename(homeSandbox);
  const homeFile = join(homeSandbox, "note.txt");
  writeFileSync(homeFile, "home-ok\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: homeSandbox });
  execFileSync("git", ["config", "user.email", "test@jeito.local"], { cwd: homeSandbox });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: homeSandbox });
  execFileSync("git", ["add", "note.txt"], { cwd: homeSandbox });
  execFileSync("git", ["commit", "-q", "-m", "init home sandbox"], { cwd: homeSandbox });

  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  registerShellBridgeOps({ session });
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(homeSandbox, { recursive: true, force: true });
  });

  // 1. resolveEffectiveCwd expands bare ~ and ~/... across bash, codemode, and git.*
  assert.equal(realpathSync(resolveEffectiveCwd("~", work)), realpathSync(homedir()));
  assert.equal(realpathSync(resolveEffectiveCwd(`~/${homeRel}`, work)), realpathSync(homeSandbox));

  const bashHome = await session.executeBash(
    { command: "pwd", cwd: `~/${homeRel}`, mode: "raw" },
    undefined,
    { cwd: work },
  );
  assert.equal(bashHome.details.exitCode, 0);
  assert.equal(realpathSync(bashHome.structuredContent.output.trim()), realpathSync(homeSandbox));

  const gitQuery = getCodemodeBridge().get("git_query");
  const gitRes = await gitQuery({ action: "status", cwd: `~/${homeRel}` }, { cwd: work });
  assert.equal(gitRes.clean, true, JSON.stringify(gitRes));
  assert.equal(gitRes.branch, "main");

  // 2. fs.statBatch / fs.exists / fs.stat admit non-secret user-owned files under ~/ while blocking ~/.ssh, ~/.gnupg, ~/.aws, .env, /etc/passwd
  const statBatch = getCodemodeBridge().get("fs.statBatch");
  const batch = await statBatch(
    {
      paths: [
        `~/${homeRel}/note.txt`,
        `~/${homeRel}`,
        "~/.ssh",
        "~/.ssh/id_rsa",
        "~/.gnupg",
        "~/.aws/credentials",
        "/etc/passwd",
      ],
    },
    { cwd: work },
  );
  assert.equal(batch.ok, true);
  const [hFile, hDir, sshDir, sshKey, gnupgDir, awsCreds, etcPasswd] = batch.results;
  assert.equal(hFile.exists, true, JSON.stringify(hFile));
  assert.equal(hFile.isFile, true);
  assert.equal(hFile.refused, undefined);
  assert.equal(hDir.exists, true, JSON.stringify(hDir));
  assert.equal(hDir.isDir, true);
  for (const blocked of [sshDir, sshKey, gnupgDir, awsCreds, etcPasswd]) {
    assert.equal(blocked.exists, false, `Expected blocked path to report exists:false: ${JSON.stringify(blocked)}`);
    assert.equal(blocked.refused, true, `Expected blocked path to set refused:true: ${JSON.stringify(blocked)}`);
  }

  // End-to-end Node 24 codemode check for fs.exists / fs.stat on ~/ path + cwd: ~/...
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey: `pc-xbound-${Date.now()}`, foregroundWaitSeconds: 10 });
  const ctx = makeFakeRetainCtx(work);
  const nodeRes = await adapter.execute(
    "pc-xbound-node",
    {
      interpreter: "node",
      cwd: `~/${homeRel}`,
      code: [
        `const okFile = await fs.exists("~/${homeRel}/note.txt");`,
        `const stFile = await fs.stat("~/${homeRel}/note.txt");`,
        'const noSsh = await fs.exists("~/.ssh/id_rsa");',
        'const noAws = await fs.exists("~/.aws/credentials");',
        "return { cwd: process.cwd(), okFile, size: stFile.size, noSsh, noAws };",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(nodeRes.isError, false, nodeRes.content?.[0]?.text);
  const nOut = JSON.parse(String(nodeRes.content?.[0]?.text ?? "{}"));
  assert.equal(realpathSync(nOut.cwd), realpathSync(homeSandbox));
  assert.equal(nOut.okFile, true);
  assert.equal(nOut.size, 8);
  assert.equal(nOut.noSsh, false);
  assert.equal(nOut.noAws, false);

  // 3. bash({ command, background: true, wait: N }) honors soft-wait without throwing
  const fastBgWait = await session.executeBash(
    { command: "echo fast-complete", background: true, wait: 15, mode: "raw" },
    undefined,
    { cwd: work },
  );
  assert.notEqual(fastBgWait.isError, true);
  assert.equal(fastBgWait.details.exitCode, 0);
  assert.match(fastBgWait.structuredContent.output, /fast-complete/);

  const slowBgWait = await session.executeBash(
    { command: "sleep 3; echo slow-complete", background: true, wait: 0.2, mode: "raw" },
    undefined,
    { cwd: work },
  );
  assert.equal(slowBgWait.details.backgrounded, true);
  assert.equal(slowBgWait.details.exitCode, undefined);
  assert.ok(slowBgWait.details.jobId);
  await session.executeJobs({ id: slowBgWait.details.jobId, signal: "term" });

  // Pure background:true (no wait) still returns immediately
  const t0 = Date.now();
  const immBg = await session.executeBash(
    { command: "sleep 2; echo imm-bg", background: true, mode: "raw" },
    undefined,
    { cwd: work },
  );
  assert.ok(Date.now() - t0 < 1500, "background:true without wait must return immediately");
  assert.equal(immBg.details.exitCode, undefined);
  assert.ok(immBg.details.jobId);
  await session.executeJobs({ id: immBg.details.jobId, signal: "term" });
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. A3 P1 & P3 Seals: standalone runProbeTest .tsx/jsxFactory + ego default 1280x800 viewport & --* tokens
// ─────────────────────────────────────────────────────────────────────────────
test("A3 Seals: standalone runProbeTest executes .tsx with custom jsxFactory (baseDiff) & ego.baselineLock/visualDiff default to 1280x800 viewport + full --* tokens", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-a3-shell-seals-"));
  const stateDir = join(work, "state");
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 1. Standalone runProbeTest with .tsx component + custom tsconfig jsxFactory + baseDiff: true
  const repo = join(work, "tsx-repo");
  mkdirSync(join(repo, "src", "lib"), { recursive: true });
  mkdirSync(join(repo, "src", "panels"), { recursive: true });
  mkdirSync(join(repo, "tests"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@jeito.local"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: repo });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "shell-tsx-probe", type: "module" }, null, 2) + "\n");
  writeFileSync(
    join(repo, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        allowImportingTsExtensions: true,
        jsx: "react",
        jsxFactory: "h",
        jsxFragmentFactory: "Fragment",
      },
    }, null, 2) + "\n",
  );
  writeFileSync(
    join(repo, "src", "lib", "jsx-runtime.ts"),
    [
      "export function h(type: any, props: any, ...children: any[]) { return { type, props: props ?? {}, children: children.flat() }; }",
      'export function renderToText(n: any): string { if (n == null) return ""; if (typeof n === "string") return n; return n.children.map(renderToText).join(""); }',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(repo, "src", "panels", "Card.tsx"),
    'import { h } from "../lib/jsx-runtime.ts";\nexport function Card(p: { label: string }) { return <div><span>OLD</span></div>; }\n',
  );
  writeFileSync(join(repo, "tests", "card.test.ts"), 'import test from "node:test";\ntest("seed", () => {});\n');
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "seed buggy card"], { cwd: repo });

  writeFileSync(
    join(repo, "src", "panels", "Card.tsx"),
    'import { h } from "../lib/jsx-runtime.ts";\nexport function Card(p: { label: string }) { return <div><span>{p.label}</span></div>; }\n',
  );

  const probeRes = await runProbeTest({
    cwd: repo,
    near: "tests/card.test.ts",
    baseDiff: true,
    code: [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { renderToText } from "../src/lib/jsx-runtime.ts";',
      'import { Card } from "../src/panels/Card.tsx";',
      'test("Card renders label prop", () => {',
      '  assert.equal(renderToText(Card({ label: "NEW" })), "NEW");',
      '});',
      "",
    ].join("\n"),
  });
  assert.equal(probeRes.ok, true, `standalone runProbeTest .tsx failed: ${probeRes.error}\n${probeRes.worktree?.output}`);
  assert.equal(probeRes.worktreePassed, true);
  assert.equal(probeRes.head?.passed, false, `expected HEAD fail on buggy Card.tsx, got: ${probeRes.head?.output}`);
  assert.doesNotMatch(probeRes.worktree?.output ?? "", /ERR_UNKNOWN_FILE_EXTENSION/);

  // 2. ego.baselineLock & ego.visualDiff default viewport = 1280x800 (NOT raw host 3444x1370) + full --* CSS tokens
  const vpLogPath = join(work, "vp-calls.json");
  const beforePngB64 = createSolidPng(32, 20, [20, 40, 80, 255]).toString("base64");
  const afterPngB64 = createSolidPng(32, 20, [220, 80, 40, 255]).toString("base64");
  const modePath = join(work, "mode.txt");
  writeFileSync(modePath, "before", "utf8");

  const fakeEgoBin = join(work, "fake-ego-default-vp.mjs");
  writeFileSync(
    fakeEgoBin,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const VP_LOG = ${JSON.stringify(vpLogPath)};
const MODE_PATH = ${JSON.stringify(modePath)};
const BEFORE_B64 = ${JSON.stringify(beforePngB64)};
const AFTER_B64 = ${JSON.stringify(afterPngB64)};
let curVp = { width: 3444, height: 1370 };
const recordVp = (vp) => {
  const prev = existsSync(VP_LOG) ? JSON.parse(readFileSync(VP_LOG, "utf8")) : [];
  prev.push(vp);
  writeFileSync(VP_LOG, JSON.stringify(prev), "utf8");
};
const page = {
  label: "p1",
  cdp: async (method, params) => {
    if (method === "Emulation.setDeviceMetricsOverride") {
      curVp = { width: params.width, height: params.height };
      recordVp(curVp);
    }
    return {};
  },
  goto: async () => {},
  screenshot: async ({ path: outPath }) => {
    const isAfter = readFileSync(MODE_PATH, "utf8").trim() === "after";
    writeFileSync(outPath, Buffer.from(isAfter ? AFTER_B64 : BEFORE_B64, "base64"));
    return outPath;
  },
  evaluate: async (fn, arg) => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const rootProps = ["--surface-bg", "--text-muted", "--radius-card", "--color-accent"];
    const rootVals = { "--surface-bg": "#111827", "--text-muted": "#9ca3af", "--radius-card": "16px", "--color-accent": "#3b82f6" };
    const fakeStyleDecl = Object.assign([...rootProps], { getPropertyValue: (k) => rootVals[k] ?? "" });
    globalThis.window = {
      innerWidth: curVp.width,
      innerHeight: curVp.height,
      location: { href: "http://127.0.0.1:4199/" },
      getComputedStyle: () => fakeStyleDecl,
    };
    globalThis.document = {
      title: "Default VP",
      styleSheets: [{ cssRules: [{ style: fakeStyleDecl }] }],
      head: { appendChild() {} },
      body: { style: fakeStyleDecl, querySelectorAll: () => [] },
      documentElement: { style: fakeStyleDecl, clientWidth: curVp.width, clientHeight: curVp.height, appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: "", textContent: "" }),
      querySelector: () => globalThis.document,
      querySelectorAll: () => [],
    };
    try { return await fn(arg); }
    finally { globalThis.document = prevDoc; globalThis.window = prevWin; }
  },
};
const task = { spaceId: 77, pages: async () => [{ label: "p1" }], page: () => page };
await new AsyncFunction("listTaskSpaces", "taskSpace", code)(async () => [{ id: 77, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(fakeEgoBin, 0o755);

  const store = getSharedCodemodeStore("ego-a3-default-vp", stateDir);
  const baselineId = `a3_default_vp_${Date.now()}`;
  t.after(() => {
    rmSync(join(resolveEgoBaselinesDir(), `${baselineId}.json`), { force: true });
    rmSync(join(resolveEgoBaselinesDir(), `${baselineId}-1280x800.png`), { force: true });
  });

  // Call baselineLock WITHOUT viewports -> MUST apply 1280x800 (NOT 3444x1370) and collect all --* CSS tokens!
  const cap = await runEgoBaselineLock(
    "http://127.0.0.1:4199/",
    { baselineId, mode: "capture", bin: fakeEgoBin, cwd: work },
    store,
  );
  assert.equal(cap.ok, true, cap.error);
  assert.equal(cap.screenshots?.[0]?.width, 1280, `expected default 1280 width, got: ${JSON.stringify(cap.screenshots)}`);
  assert.equal(cap.screenshots?.[0]?.height, 800, `expected default 800 height, got: ${JSON.stringify(cap.screenshots)}`);
  assert.equal(cap.screenshots?.[0]?.viewport, "1280x800");
  assert.equal(cap.tokens["--surface-bg"], "#111827", `baselineLock must collect all --* tokens like page.audit(): ${JSON.stringify(cap.tokens)}`);
  assert.equal(cap.tokens["--text-muted"], "#9ca3af");
  assert.equal(cap.tokens["--radius-card"], "16px");

  const vpCalls = JSON.parse(readFileSync(vpLogPath, "utf8"));
  assert.ok(vpCalls.some((v) => v.width === 1280 && v.height === 800), `expected CDP viewport override to 1280x800, got: ${JSON.stringify(vpCalls)}`);

  // Call visualDiff WITHOUT viewports -> MUST also default to 1280x800!
  writeFileSync(vpLogPath, "[]", "utf8");
  writeFileSync(modePath, "after", "utf8");
  const vdiff = await runEgoVisualDiff(
    { beforeUrl: "http://127.0.0.1:4199/?a=1", afterUrl: "http://127.0.0.1:4199/?a=2", bin: fakeEgoBin, cwd: work },
    store,
  );
  assert.equal(vdiff.ok, true, vdiff.error);
  const diffVpCalls = JSON.parse(readFileSync(vpLogPath, "utf8"));
  assert.ok(diffVpCalls.some((v) => v.width === 1280 && v.height === 800), `expected visualDiff default 1280x800 viewport, got: ${JSON.stringify(diffVpCalls)}`);
});
