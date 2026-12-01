import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import jeitoCodeweavePiExtension from "../index.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import {
  assertContainedWorldPath,
  cleanupAllWorlds,
  cleanupSessionWorlds,
  cleanupWorld,
  forkWorld,
  reapExpiredWorlds,
  runInWorld,
  shootoutWorlds,
  worldsBaseDir,
} from "../src/core/world-engine.ts";
import { cloneWithDepSymlinksFallback } from "../src/core/world-sandbox.ts";
import {
  UNPROVEN_NEGATIVE_BADGE,
  verifyZeroCallersWithCanary,
} from "../src/core/proof-carrying-negatives.ts";
import { runDiffMutants } from "../src/core/diff-mutants.ts";
import {
  compilePromisePattern,
  evaluateArchitecturalPromises,
  VACUOUS_PROMISE_BADGE,
} from "../src/core/architectural-promises.ts";
import { runVerifyCloseout } from "../src/core/epistemic-verify.ts";
import { graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
const CODEMODE_BRIDGE_KEY = Symbol.for("pi.agent.jeito.codemodeBridge.v1");

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function makeGitRepo(prefix = "jeito-wave-d1d2-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Test Author"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

function createToolHarness(cwd) {
  const tools = new Map();
  const listeners = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand() {},
    getActiveTools() {
      return [...tools.keys()];
    },
    setActiveTools() {},
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
  };
  registerRefsTool(pi);
  registerDiffTool(pi);
  const ctx = {
    cwd,
    sessionManager: {
      getSessionId: () => `test-d1d2-${cwd}`,
      getBranch: () => [],
      getCwd: () => cwd,
    },
  };
  const call = async (name, args) => {
    const def = tools.get(name);
    assert.ok(def, `tool ${name} registered`);
    return def.execute(`call-${name}-${Math.random().toString(36).slice(2)}`, args, undefined, undefined, ctx);
  };
  return { tools, listeners, call, ctx };
}

function registerExtensionBridge(cwd) {
  const listeners = new Map();
  const pi = {
    registerTool() {},
    registerCommand() {},
    getActiveTools() { return []; },
    setActiveTools() {},
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
  };
  jeitoCodeweavePiExtension(pi);
  const bridge = globalThis[CODEMODE_BRIDGE_KEY];
  assert.ok(bridge instanceof Map, "codemode bridge map registered");
  const stableSessionId = `bridge-session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = {
    cwd,
    sessionManager: {
      getSessionId: () => stableSessionId,
      getBranch: () => [],
      getCwd: () => cwd,
    },
  };
  return { bridge, listeners, ctx, sessionId: stableSessionId };
}

// ============================================================================
// 1. World Engine: APFS CoW shootout (<1.5s) + NO_NETWORK + symlink refusal + cleanup
// ============================================================================
test("1. World Engine: APFS CoW world.shootout runs real node --test across 2 worlds in <1.5s without touching checkout + security & cleanup", async () => {
  const dir = makeGitRepo("wave-d1d2-world-");
  const outsideFile = join(tmpdir(), `jeito-outside-target-${Date.now()}.txt`);
  writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE\n", "utf8");

  try {
    mkdirSync(join(dir, "src", "store"), { recursive: true });
    mkdirSync(join(dir, "src", "ui"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });

    const pricingOrig = [
      "export function calcTotal(price: number, taxRate: number): number {",
      "  return price + price * taxRate;",
      "}",
      "",
    ].join("\n");
    writeFileSync(join(dir, "src", "store", "pricing.ts"), pricingOrig, "utf8");
    writeFileSync(
      join(dir, "src", "store", "checkout.ts"),
      'import { calcTotal } from "./pricing.ts";\nexport function checkout(p: number): number {\n  return calcTotal(p, 0.1);\n}\n',
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "ui", "PriceBadge.tsx"),
      "export function PriceBadge(props: { total: number }) {\n  return props.total;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "tests", "pricing.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { checkout } from "../src/store/checkout.ts";',
        'import { calcTotal } from "../src/store/pricing.ts";',
        "",
        'test("calcTotal applies discount and tax", () => {',
        "  assert.equal(calcTotal(100, 0.1), 110);",
        "  assert.equal(checkout(100), 110);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "initial"]);
    await graphSyncWithPiNav({ root: dir, force: true });

    const pricingPath = join(dir, "src", "store", "pricing.ts");
    const mtimeBefore = statSync(pricingPath).mtimeMs;

    // 1a. Verify worlds parent dir has 0o700 permissions
    const worldsDir = worldsBaseDir();
    if (process.platform !== "win32") {
      const mode = statSync(worldsDir).mode & 0o777;
      assert.equal(mode, 0o700, `expected worlds parent dir mode 0o700, got 0o${mode.toString(8)}`);
    }

    // 1b. Run world.shootout via __jeito_rt bridge with 2 plans in parallel!
    const { bridge, listeners, ctx } = registerExtensionBridge(dir);
    for (const op of ["world.fork", "world.run", "world.cleanup", "world.shootout", "verify.mutants"]) {
      assert.equal(typeof bridge.get(op), "function", `missing __jeito_rt bridge op: ${op}`);
    }

    const t0 = performance.now();
    const shootout = await bridge.get("world.shootout")({
      cwd: dir,
      testCmd: "node --test tests/pricing.test.mjs",
      runMutants: false,
      plans: {
        cleanExtend: {
          files: {
            "src/store/pricing.ts": [
              "export function calcTotal(price: number, taxRate: number, discount = 0): number {",
              "  const discounted = price - discount;",
              "  return discounted + discounted * taxRate;",
              "}",
              "",
            ].join("\n"),
          },
        },
        brokenSidecar: {
          files: {
            "src/store/pricing.ts": [
              'import { PriceBadge } from "../ui/PriceBadge.tsx";',
              "export function calcTotalRenamed(price: number, taxRate: number): number {",
              "  void PriceBadge;",
              "  return price * (1 + taxRate) + 999;",
              "}",
              "",
            ].join("\n"),
          },
        },
      },
    }, ctx);
    const totalMs = performance.now() - t0;

    assert.equal(shootout.ok, true, shootout.text);
    assert.ok(totalMs < 1500, `expected parallel 2-world APFS shootout in <1.5s, took ${totalMs.toFixed(1)}ms`);
    assert.equal(shootout.recommended, "cleanExtend", shootout.text);

    // Deterministic comparison matrix assertions
    const clean = shootout.plans.cleanExtend;
    const broken = shootout.plans.brokenSidecar;
    assert.equal(clean.testsPassed, true);
    assert.equal(clean.brokenCallers, 0);
    assert.equal(clean.promiseViolations, 0);
    assert.ok(clean.diffLines > 0);
    if (process.platform === "darwin") {
      assert.equal(clean.cloneMethod, "apfs_clonefile");
    }

    assert.equal(broken.testsPassed, false);
    assert.ok(broken.brokenCallers >= 1, `expected brokenSidecar to break checkout.ts caller: ${JSON.stringify(broken)}`);
    assert.ok(broken.promiseViolations >= 1, `expected brokenSidecar to trigger store->tsx promise violation: ${JSON.stringify(broken)}`);

    // Real repo checkout MUST remain 100% untouched!
    assert.equal(readFileSync(pricingPath, "utf8"), pricingOrig, "real checkout must not be mutated");
    assert.equal(statSync(pricingPath).mtimeMs, mtimeBefore, "real checkout mtime must not change");

    // 1c. Verify NO_NETWORK jail inside world.run + traversal/symlink escape refusal + cleanup!
    symlinkSync(outsideFile, join(dir, "escape-link.txt"));
    const forked = await bridge.get("world.fork")({ cwd: dir }, ctx);
    assert.equal(forked.ok, true);
    const worldPath = forked.world.worldPath;
    assert.ok(existsSync(worldPath));

    const envCheck = await bridge.get("world.run")({
      worldId: forked.world.id,
      command: 'node -e "console.log(process.env.NO_NETWORK, process.env.JEITO_WORLD_SANDBOX)"',
    }, ctx);
    assert.equal(envCheck.ok, true);
    assert.equal(envCheck.stdout.trim(), "1 1");

    // Path traversal refusal (`../`)
    assert.throws(
      () => assertContainedWorldPath(worldPath, "../../etc/passwd"),
      /path_traversal_refused/,
    );
    // Symlink escape refusal
    assert.throws(
      () => assertContainedWorldPath(worldPath, "escape-link.txt"),
      /symlink_escape_refused/,
    );
    const forkEscape = await forkWorld({
      cwd: dir,
      files: { "escape-link.txt": "HACKED" },
    });
    assert.equal(forkEscape.ok, false);
    assert.match(forkEscape.error ?? "", /symlink_escape_refused/);
    assert.equal(readFileSync(outsideFile, "utf8"), "TOP_SECRET_OUTSIDE\n", "outside symlink target must NEVER be modified");

    // Refusing cleanup outside worldsBaseDir
    const badCleanup = cleanupWorld(dir);
    assert.equal(badCleanup.ok, false);
    assert.match(badCleanup.error ?? "", /containment_refused/);
    assert.ok(existsSync(dir), "repo dir must never be deleted by world.cleanup");

    // Valid world.cleanup removes the world
    const cleaned = await bridge.get("world.cleanup")({ worldId: forked.world.id }, ctx);
    assert.equal(cleaned.ok, true);
    assert.equal(existsSync(worldPath), false);

    // session_shutdown reaps any remaining active worlds
    const forked2 = await bridge.get("world.fork")({ cwd: dir }, ctx);
    assert.equal(forked2.ok, true);
    const worldPath2 = forked2.world.worldPath;
    assert.ok(existsSync(worldPath2));
    for (const h of listeners.get("session_shutdown") ?? []) {
      await h({ reason: "test" }, { ...ctx, navigationSetupSuppressed: true });
    }
    assert.equal(existsSync(worldPath2), false, "session_shutdown must reap active worlds");
  } finally {
    cleanupAllWorlds();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideFile, { force: true });
  }
});

// ============================================================================
// 2. S1 Proof-Carrying Negatives on `refs`
// ============================================================================
test("2. Proof-Carrying Negatives on refs: verified planted_canary on genuinely unreferenced export vs [UNPROVEN NEGATIVE] when capped or canary-blocked", async () => {
  const dir = makeGitRepo("wave-d1d2-negproof-");
  const prevDisable = process.env.PI_NAV_DISABLE_AUTO_GRAPH;
  const prevMaxFiles = process.env.PI_NAV_REFS_MAX_FILES;
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "orphan.ts"),
      "export function orphanHelper(x: number): number {\n  return x * 2;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "index.ts"),
      "export const entryPoint = 42;\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "main.ts"),
      "export function boot(): string {\n  return 'ok';\n}\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "other1.ts"),
      "export const a = 1;\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "other2.ts"),
      "export const b = 2;\n",
      "utf8",
    );

    await graphSyncWithPiNav({ root: dir, force: true });
    const { call } = createToolHarness(dir);

    // 2a. Genuinely unreferenced export -> verified: true (planted_canary) & expect:"0 callers" CONFIRMED!
    const proven = await call("refs", { target: "src/orphan.ts:orphanHelper", expect: "0 callers" });
    assert.equal(proven.structuredContent.ok, true);
    assert.equal(proven.structuredContent.status, "success");
    assert.equal(proven.structuredContent.callers.items.length, 0);
    assert.equal(proven.structuredContent.negativeProof?.verified, true, JSON.stringify(proven.structuredContent));
    assert.equal(proven.structuredContent.negativeProof?.method, "planted_canary");
    assert.ok(proven.structuredContent.negativeProof.elapsedMs < 100);
    assert.match(proven.content[0].text, /\[verified: planted_canary\]/);
    assert.equal(proven.structuredContent.expectation?.matched, true);

    // 2b. Scan capped -> downgraded to [UNPROVEN NEGATIVE · planted canary missed or scan capped]!
    process.env.PI_NAV_DISABLE_AUTO_GRAPH = "1";
    process.env.PI_NAV_REFS_MAX_FILES = "1";
    const cappedRes = await call("refs", { target: "src/main.ts", expect: "0 callers" });
    assert.equal(cappedRes.structuredContent.status, "warning", cappedRes.content[0].text);
    assert.equal(cappedRes.structuredContent.complete, false);
    assert.equal(cappedRes.structuredContent.negativeProof?.verified, false);
    assert.equal(cappedRes.structuredContent.negativeProof?.reason, "scan_capped");
    assert.ok(cappedRes.content[0].text.includes(UNPROVEN_NEGATIVE_BADGE), cappedRes.content[0].text);
    assert.equal(cappedRes.structuredContent.expectation?.unverified, true, "unproven negative must NOT falsely confirm expect:'0 callers'");

    // 2c. Canary-blocked (`src/index.ts` under fallback scanner where generic `src` dir is skipped by direct-importer!)
    delete process.env.PI_NAV_REFS_MAX_FILES;
    const canaryBlocked = await call("refs", { target: "src/index.ts" });
    assert.equal(canaryBlocked.structuredContent.status, "warning", canaryBlocked.content[0].text);
    assert.equal(canaryBlocked.structuredContent.complete, false);
    assert.equal(canaryBlocked.structuredContent.negativeProof?.verified, false);
    assert.equal(canaryBlocked.structuredContent.negativeProof?.reason, "canary_missed");
    assert.ok(canaryBlocked.content[0].text.includes(UNPROVEN_NEGATIVE_BADGE), canaryBlocked.content[0].text);

    // 2d. Direct unit check of `verifyZeroCallersWithCanary` when matcher misses canary
    const directMissed = await verifyZeroCallersWithCanary({
      target: "src/orphan.ts:orphanHelper",
      canonicalPath: join(dir, "src", "orphan.ts"),
      projectRoot: dir,
      symbol: "orphanHelper",
      capped: false,
      complete: true,
      completeness: "exact",
      probeOverride: () => false,
    });
    assert.equal(directMissed.verified, false);
    assert.equal(directMissed.reason, "canary_missed");
  } finally {
    if (prevDisable === undefined) delete process.env.PI_NAV_DISABLE_AUTO_GRAPH;
    else process.env.PI_NAV_DISABLE_AUTO_GRAPH = prevDisable;
    if (prevMaxFiles === undefined) delete process.env.PI_NAV_REFS_MAX_FILES;
    else process.env.PI_NAV_REFS_MAX_FILES = prevMaxFiles;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. S1 Diff-Scoped Adversarial Mutants (`verify.mutants` & `verify.closeout()`)
// ============================================================================
test("3. Diff-Scoped Mutants (verify.mutants): catches surviving x >= 5 -> x > 5 mutant on weak test, then kills it once fn(5) is tested", async () => {
  const dir = makeGitRepo("wave-d1d2-mutants-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });

    writeFileSync(
      join(dir, "src", "eligibility.ts"),
      "export function isEligible(x: number): boolean {\n  return x > 0;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "tests", "eligibility.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { isEligible } from "../src/eligibility.ts";',
        "",
        'test("eligibility weak test misses x === 5 boundary", () => {',
        "  assert.equal(isEligible(10), true);",
        "  assert.equal(isEligible(2), false);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "initial"]);

    // Modify `src/eligibility.ts` to `x >= 5` (plus comment & string containing operators that MUST be skipped by AST!)
    writeFileSync(
      join(dir, "src", "eligibility.ts"),
      [
        "// Comment with operators: x >= 999 && y === 1",
        "export function isEligible(x: number): boolean {",
        '  const label = "x >= 999 || false";',
        "  void label;",
        "  return x >= 5;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    await graphSyncWithPiNav({ root: dir, force: true });
    const { bridge, ctx } = registerExtensionBridge(dir);

    // 3a. Weak test (fn(10) === true, fn(2) === false): mutant `x > 5` MUST SURVIVE!
    const weakRes = await bridge.get("verify.mutants")({ cwd: dir }, ctx);
    assert.equal(weakRes.status, "survivors_found", weakRes.text);
    assert.ok(weakRes.survivingMutants.length >= 1 && weakRes.survivingMutants.length <= 3, weakRes.text);
    const boundarySurvivor = weakRes.survivingMutants.find(
      m => m.file === "src/eligibility.ts" && m.original.includes("x >= 5") && m.mutated.includes("x > 5"),
    );
    assert.ok(boundarySurvivor, `expected surviving boundary mutant x >= 5 -> x > 5, got: ${JSON.stringify(weakRes.survivingMutants)}`);
    assert.equal(boundarySurvivor.reason, "all affected tests still passed");
    // Comments/strings MUST never be mutated
    assert.ok(!weakRes.survivingMutants.some(m => m.original.includes("999")), "AST must skip comments and string literals");

    // 3b. Strengthen test to cover the x === 5 boundary -> mutant MUST BE KILLED!
    writeFileSync(
      join(dir, "tests", "eligibility.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { isEligible } from "../src/eligibility.ts";',
        "",
        'test("eligibility tests x === 5 boundary", () => {',
        "  assert.equal(isEligible(10), true);",
        "  assert.equal(isEligible(5), true);",
        "  assert.equal(isEligible(2), false);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    const strongRes = await runDiffMutants({ cwd: dir });
    assert.equal(strongRes.status, "clean", strongRes.text);
    assert.equal(strongRes.ok, true);
    assert.equal(strongRes.survivingMutants.length, 0);
    assert.ok(strongRes.killedCount >= 1);

    // 3c. Verify wired into `verify.closeout()`
    const closeout = await runVerifyCloseout({ cwd: dir });
    assert.equal(closeout.ok, true, JSON.stringify(closeout));
    assert.equal(closeout.mutants?.status, "clean");
    assert.equal(closeout.mutants?.survivingMutants.length, 0);

    // 3d. Untested file skips cleanly as `"no_affected_tests"`
    writeFileSync(join(dir, "src", "untested.ts"), "export const flag = 1;\n", "utf8");
    git(dir, ["add", "src/untested.ts"]);
    git(dir, ["commit", "-q", "-m", "add untested"]);
    writeFileSync(join(dir, "src", "untested.ts"), "export function check(n: number) { return n >= 3; }\n", "utf8");
    const noTestsRes = await runDiffMutants({
      cwd: dir,
      targets: [{ path: "src/untested.ts", ranges: [[1, 1]] }],
    });
    assert.equal(noTestsRes.status, "no_affected_tests");
    assert.equal(noTestsRes.mutantsTested, 0);
  } finally {
    cleanupAllWorlds();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Self-Falsifying Architectural Promises (`diff({ view: "seams" })` & `verify.closeout()`)
// ============================================================================
test("4. Self-Falsifying Promises: catches store->ui.tsx violation in diff(seams), proves non-vacuity, flags [VACUOUS PROMISE], and skips legacy HEAD violations", async () => {
  const dir = makeGitRepo("wave-d1d2-promises-");
  try {
    mkdirSync(join(dir, "src", "store"), { recursive: true });
    mkdirSync(join(dir, "src", "ui"), { recursive: true });

    // Clean baseline HEAD (0 store->tsx violations)
    writeFileSync(
      join(dir, "src", "store", "cart.ts"),
      "export interface CartItem { id: string; qty: number }\nexport function countItems(items: CartItem[]): number {\n  return items.reduce((s, i) => s + i.qty, 0);\n}\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "ui", "Modal.tsx"),
      "export function Modal(props: { title: string }) {\n  return props.title;\n}\n",
      "utf8",
    );
    // Add `.pi-navigation.json` with BOTH a valid rule and a vacuous typo rule!
    writeFileSync(
      join(dir, ".pi-navigation.json"),
      JSON.stringify({
        promises: [
          {
            id: "no-store-to-ui",
            forbidImportFrom: "src/store/**",
            toPattern: "src/ui/**",
            rationale: "State stores must remain pure and never import UI components.",
          },
          {
            id: "vacuous-typo-rule",
            forbidImportFrom: "src/stroe/**",
            toPattern: "src/ui/**",
            rationale: "Typo directory should be flagged vacuous instead of silently passing.",
          },
        ],
      }, null, 2),
      "utf8",
    );

    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "clean baseline"]);

    // Introduce a forbidden import `src/store/cart.ts -> src/ui/Modal.tsx`
    writeFileSync(
      join(dir, "src", "store", "cart.ts"),
      [
        'import { Modal } from "../ui/Modal.tsx";',
        "export interface CartItem { id: string; qty: number }",
        "export function countItems(items: CartItem[]): number {",
        "  void Modal;",
        "  return items.reduce((s, i) => s + i.qty, 0);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    // 4a. diff({ view: "seams" }) catches violation + proves non-vacuity + flags [VACUOUS PROMISE]
    const { call } = createToolHarness(dir);
    const seamsRes = await call("diff", { view: "seams" });
    const seams = seamsRes.structuredContent.seams;
    const text = seamsRes.content[0].text;

    assert.ok(seams.promises, "seams must include promises evaluation");
    // Both config rule AND built-in store/core->.tsx rule are proven non-vacuous and catch cart.ts -> Modal.tsx!
    const configRule = seams.promises.activePromises.find(p => p.id === "no-store-to-ui");
    const builtinRule = seams.promises.activePromises.find(p => p.id === "builtin:store-core-no-tsx-ui-import");
    const vacuousRule = seams.promises.activePromises.find(p => p.id === "vacuous-typo-rule");

    assert.equal(configRule?.nonVacuous, true, JSON.stringify(configRule));
    assert.ok(configRule?.syntheticEdge?.includes("src/store/cart.ts -> src/ui/Modal.tsx"));
    assert.equal(builtinRule?.nonVacuous, true, JSON.stringify(builtinRule));
    assert.equal(vacuousRule?.vacuous, true, JSON.stringify(vacuousRule));
    assert.equal(vacuousRule?.nonVacuous, false);

    assert.ok(
      seams.alerts.some(a => a.kind === "promise-violation" && a.message.includes("src/store/cart.ts:1") && a.message.includes("src/ui/Modal.tsx")),
      `expected [promise-violation] alert in seams:\n${text}`,
    );
    assert.ok(
      seams.alerts.some(a => a.kind === "vacuous-promise" && a.message.includes(VACUOUS_PROMISE_BADGE) && a.message.includes("vacuous-typo-rule")),
      `expected [VACUOUS PROMISE] alert in seams:\n${text}`,
    );
    assert.ok(text.includes("[promise-violation]"), text);
    assert.ok(text.includes(VACUOUS_PROMISE_BADGE), text);

    // 4b. verify.closeout() fails when architectural promise is violated
    const closeoutBad = await runVerifyCloseout({ cwd: dir, runMutants: false });
    assert.equal(closeoutBad.ok, false, "verify.closeout must fail on promise violation");
    assert.ok(closeoutBad.promises?.violations.length >= 1);

    // 4c. Zero false positives on legacy repos: if HEAD ALREADY has a violation, built-in rule MUST NOT activate!
    rmSync(join(dir, ".pi-navigation.json"), { force: true });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "legacy repo already importing ui from store"]);

    const legacyEval = await evaluateArchitecturalPromises({ root: dir });
    assert.equal(legacyEval.ok, true, JSON.stringify(legacyEval));
    assert.equal(legacyEval.violations.length, 0, "legacy baseline violations must produce 0 built-in false positives");
    assert.equal(legacyEval.skippedBuiltin?.reason, "baseline_has_existing_violations");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Carbon Blocker 1: 2-Hop Dangling Symlink Escape + Loop + Leaf Symlink Unlink
// ============================================================================
test("5. Carbon Blocker 1: refuses 2-hop dangling symlink escapes & loops, and unlinks internal leaf symlinks before writing", async () => {
  const dir = makeGitRepo("wave-d1d2-b1-symlink-");
  const outsideNonexistent = join(tmpdir(), `jeito-b1-dangling-outside-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  try {
    writeFileSync(join(dir, "real.txt"), "ORIGINAL\n", "utf8");
    // 2-hop dangling symlink: hop1.txt -> hop2.txt -> outsideNonexistent (does not exist!)
    symlinkSync("hop2.txt", join(dir, "hop1.txt"));
    symlinkSync(outsideNonexistent, join(dir, "hop2.txt"));
    // Symlink loop: loopA -> loopB -> loopA
    symlinkSync("loopB", join(dir, "loopA"));
    symlinkSync("loopA", join(dir, "loopB"));
    // Internal leaf symlink pointing to real.txt inside world
    symlinkSync("real.txt", join(dir, "internal-leaf.txt"));

    const forked = await forkWorld({ cwd: dir, sessionId: "b1-test" });
    assert.equal(forked.ok, true, forked.error);
    const worldPath = forked.world.worldPath;

    // 2-hop dangling symlink MUST be refused
    assert.throws(
      () => assertContainedWorldPath(worldPath, "hop1.txt"),
      /symlink_escape_refused/,
    );
    const fork2Hop = await forkWorld({
      cwd: dir,
      sessionId: "b1-test",
      files: { "hop1.txt": "ESCAPED" },
    });
    assert.equal(fork2Hop.ok, false);
    assert.match(fork2Hop.error ?? "", /symlink_escape_refused/);
    assert.equal(existsSync(outsideNonexistent), false, "2-hop dangling symlink MUST never create file outside sandbox");

    // Symlink loop MUST be refused (>32 hops / loop)
    assert.throws(
      () => assertContainedWorldPath(worldPath, "loopA"),
      /symlink_escape_refused/,
    );

    // Internal leaf symlink MUST be unlinked before writing so real.txt is NEVER mutated via leaf symlink!
    const forkLeaf = await forkWorld({
      cwd: dir,
      sessionId: "b1-test",
      files: { "internal-leaf.txt": "REPLACED_LEAF\n" },
    });
    assert.equal(forkLeaf.ok, true, forkLeaf.error);
    const leafWorldPath = forkLeaf.world.worldPath;
    assert.equal(lstatSync(join(leafWorldPath, "internal-leaf.txt")).isSymbolicLink(), false, "leaf symlink must be replaced with regular file");
    assert.equal(readFileSync(join(leafWorldPath, "internal-leaf.txt"), "utf8"), "REPLACED_LEAF\n");
    assert.equal(readFileSync(join(leafWorldPath, "real.txt"), "utf8"), "ORIGINAL\n", "write must NEVER follow leaf symlink to mutate real.txt");
  } finally {
    cleanupSessionWorlds("b1-test");
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideNonexistent, { force: true });
  }
});

// ============================================================================
// 6. Carbon Blocker 2: Parent node_modules Read-Only Protection + No `target` Symlink + Cache Env Redirection
// ============================================================================
test("6. Carbon Blocker 2: never symlinks Cargo target, redirects caches into .jeito-cache, and protects parent node_modules read-only during world.run", async () => {
  const dir = makeGitRepo("wave-d1d2-b2-readonly-");
  const fallbackDest = mkdtempSync(join(tmpdir(), "jeito-b2-fallback-"));
  try {
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(dir, "target", "debug"), { recursive: true });
    writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n', "utf8");
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    writeFileSync(join(dir, "target", "debug", "artifact.bin"), "bin\n", "utf8");
    writeFileSync(join(dir, "app.js"), "console.log('ok');\n", "utf8");

    // 6a. Cross-volume fallback MUST NEVER symlink `target` into parent checkout, while symlinking `node_modules`
    rmSync(fallbackDest, { recursive: true, force: true });
    const method = cloneWithDepSymlinksFallback(dir, fallbackDest);
    assert.equal(method, "copy_with_dep_symlinks");
    assert.equal(existsSync(join(fallbackDest, "target")), false, "Cargo target must never be symlinked into parent checkout");
    assert.equal(lstatSync(join(fallbackDest, "node_modules")).isSymbolicLink(), true, "node_modules symlinked in fallback");

    // 6b. Fork world, force a symlinked `node_modules` -> parent checkout, verify cache env vars & macOS kernel read-only protection
    const forked = await forkWorld({ cwd: dir, sessionId: "b2-test" });
    assert.equal(forked.ok, true, forked.error);
    const worldPath = forked.world.worldPath;

    // Verify cache env vars point under `<worldReal>/.jeito-cache`
    const envRun = await runInWorld({
      worldId: forked.world.id,
      command: 'node -e "console.log(JSON.stringify({ cargo: process.env.CARGO_TARGET_DIR, py: process.env.PYTHONPYCACHEPREFIX, vite: process.env.VITE_CACHE_DIR }))"',
    });
    assert.equal(envRun.ok, true, envRun.output);
    const envJson = JSON.parse(envRun.stdout.trim());
    assert.ok(envJson.cargo.startsWith(join(worldPath, ".jeito-cache")), `unexpected CARGO_TARGET_DIR: ${envJson.cargo}`);
    assert.ok(envJson.py.startsWith(join(worldPath, ".jeito-cache")), `unexpected PYTHONPYCACHEPREFIX: ${envJson.py}`);
    assert.ok(envJson.vite.startsWith(join(worldPath, ".jeito-cache")), `unexpected VITE_CACHE_DIR: ${envJson.vite}`);

    // Replace world's node_modules with a symlink to parent checkout's node_modules (simulating cross-volume fallback)
    rmSync(join(worldPath, "node_modules"), { recursive: true, force: true });
    symlinkSync(join(dir, "node_modules"), join(worldPath, "node_modules"), "dir");

    if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
      // Attempt to mutate parent node_modules through symlink MUST fail with kernel EPERM!
      const mutateParent = await runInWorld({
        worldId: forked.world.id,
        command: "touch node_modules/pwned-from-world.txt",
      });
      assert.notEqual(mutateParent.exitCode, 0, `expected sandbox-exec to block write to parent node_modules: ${mutateParent.output}`);
      assert.equal(existsSync(join(dir, "node_modules", "pwned-from-world.txt")), false, "parent checkout node_modules must remain untouched");

      // Writing inside world itself MUST still succeed!
      const writeWorld = await runInWorld({
        worldId: forked.world.id,
        command: "echo safe > world-local.txt && cat world-local.txt",
      });
      assert.equal(writeWorld.ok, true, writeWorld.output);
      assert.equal(writeWorld.stdout.trim(), "safe");
    }
  } finally {
    cleanupSessionWorlds("b2-test");
    rmSync(dir, { recursive: true, force: true });
    rmSync(fallbackDest, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. Carbon Blocker 3: Background Grandchild Reaping + Multi-Session Isolation + 60m TTL Preservation
// ============================================================================
test("7. Carbon Blocker 3: reaps open-stdio, closed-stdio, & detached grandchildren, preserves live 60m TTL worlds, and isolates session_shutdown", async () => {
  const dir = makeGitRepo("wave-d1d2-b3-reap-");
  const extraCleanupPaths = [];
  try {
    writeFileSync(join(dir, "hello.txt"), "hello\n", "utf8");

    const forked = await forkWorld({ cwd: dir, sessionId: "b3-reap-sess", ttlMs: 60 * 60_000 });
    assert.equal(forked.ok, true, forked.error);
    const worldPath = forked.world.worldPath;

    // Verify `.jeito-world.json` metadata persisted with pid, sessionId, createdAt, ttlMs
    const metaPath = join(worldPath, ".jeito-world.json");
    assert.ok(existsSync(metaPath), "expected .jeito-world.json inside world");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    assert.equal(meta.pid, process.pid);
    assert.equal(meta.sessionId, "b3-reap-sess");
    assert.equal(meta.ttlMs, 60 * 60_000);
    assert.ok(typeof meta.createdAt === "number" && meta.createdAt > 0);

    const isPidAlive = (pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };

    // 7a. Open-stdio background sleeper (`sh -c 'sleep 60 &'`) must NOT hang until timeout and MUST be reaped!
    const t0 = performance.now();
    const openStdioRes = await runInWorld({
      worldId: forked.world.id,
      timeoutMs: 5_000,
      command: "sleep 60 & echo $!",
    });
    const openElapsed = performance.now() - t0;
    assert.equal(openStdioRes.timedOut, false, `open-stdio background sleeper must not time out: ${openStdioRes.output}`);
    assert.equal(openStdioRes.exitCode, 0);
    assert.ok(openElapsed < 2_500, `expected quick exit after 80ms pipe flush, took ${openElapsed.toFixed(0)}ms`);
    const openPid = Number(openStdioRes.stdout.trim());
    assert.ok(Number.isInteger(openPid) && openPid > 1, `expected numeric pid, got ${openStdioRes.stdout}`);
    assert.equal(isPidAlive(openPid), false, `open-stdio sleeper pid ${openPid} must be dead after runInWorld`);

    // 7b. Closed-stdio background sleeper (`sleep 60 >/dev/null 2>&1 &`) MUST be reaped even on normal exit!
    const closedStdioRes = await runInWorld({
      worldId: forked.world.id,
      timeoutMs: 5_000,
      command: "sleep 60 >/dev/null 2>&1 & echo $!",
    });
    assert.equal(closedStdioRes.exitCode, 0);
    const closedPid = Number(closedStdioRes.stdout.trim());
    assert.ok(Number.isInteger(closedPid) && closedPid > 1);
    assert.equal(isPidAlive(closedPid), false, `closed-stdio sleeper pid ${closedPid} must be dead after runInWorld`);

    // 7c. Detached grandchild (`detached: true, stdio: 'ignore'`) MUST be reaped via cwd/command survivor scan!
    const detachedRes = await runInWorld({
      worldId: forked.world.id,
      timeoutMs: 5_000,
      command: `node -e "const { spawn } = require('node:child_process'); const c = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }); c.unref(); process.stdout.write(String(c.pid));"`,
    });
    assert.equal(detachedRes.exitCode, 0, detachedRes.output);
    const detachedPid = Number(detachedRes.stdout.trim());
    assert.ok(Number.isInteger(detachedPid) && detachedPid > 1, `expected detached pid, got ${detachedRes.stdout}`);
    assert.equal(isPidAlive(detachedPid), false, `detached grandchild pid ${detachedPid} must be reaped`);

    // 7d. 60-minute TTL preservation for live process at 16 minutes vs dead-PID reaping!
    const worldsRoot = worldsBaseDir();
    const sixteenMinAgo = Date.now() - 16 * 60_000;
    const liveLongWorld = join(worldsRoot, `extlive-wld_${Math.random().toString(16).slice(2, 10)}`);
    mkdirSync(liveLongWorld, { recursive: true, mode: 0o700 });
    extraCleanupPaths.push(liveLongWorld);
    writeFileSync(
      join(liveLongWorld, ".jeito-world.json"),
      JSON.stringify({ id: "wld_live60m", pid: process.pid, sessionId: "ext-live", createdAt: sixteenMinAgo, ttlMs: 60 * 60_000 }),
      "utf8",
    );
    utimesSync(liveLongWorld, new Date(sixteenMinAgo), new Date(sixteenMinAgo));

    const deadOrphanWorld = join(worldsRoot, `extdead-wld_${Math.random().toString(16).slice(2, 10)}`);
    mkdirSync(deadOrphanWorld, { recursive: true, mode: 0o700 });
    extraCleanupPaths.push(deadOrphanWorld);
    writeFileSync(
      join(deadOrphanWorld, ".jeito-world.json"),
      JSON.stringify({ id: "wld_deadpid", pid: 999_999_999, sessionId: "ext-dead", createdAt: sixteenMinAgo, ttlMs: 60 * 60_000 }),
      "utf8",
    );
    utimesSync(deadOrphanWorld, new Date(sixteenMinAgo), new Date(sixteenMinAgo));

    reapExpiredWorlds(15 * 60_000);
    assert.equal(existsSync(liveLongWorld), true, "live process's unexpired 60m world MUST NOT be deleted at 16 minutes");
    assert.equal(existsSync(deadOrphanWorld), false, "dead process's orphan world MUST be reaped");

    // 7e. Multi-session `session_shutdown` isolation: closing Session A deletes ONLY Session A's worlds!
    const { bridge, listeners } = registerExtensionBridge(dir);
    const ctxA = {
      cwd: dir,
      navigationSetupSuppressed: true,
      sessionManager: { getSessionId: () => "sess-multi-A", getBranch: () => [], getCwd: () => dir },
    };
    const ctxB = {
      cwd: dir,
      navigationSetupSuppressed: true,
      sessionManager: { getSessionId: () => "sess-multi-B", getBranch: () => [], getCwd: () => dir },
    };
    const worldA = await bridge.get("world.fork")({ cwd: dir }, ctxA);
    const worldB = await bridge.get("world.fork")({ cwd: dir }, ctxB);
    assert.equal(worldA.ok, true);
    assert.equal(worldB.ok, true);

    for (const h of listeners.get("session_shutdown") ?? []) {
      await h({ reason: "test-close-A" }, ctxA);
    }
    assert.equal(existsSync(worldA.world.worldPath), false, "session_shutdown(A) must delete Session A's world");
    assert.equal(existsSync(worldB.world.worldPath), true, "session_shutdown(A) MUST NOT wipe Session B's active world");
    assert.equal(existsSync(liveLongWorld), true, "session_shutdown(A) MUST NOT wipe external active world");
  } finally {
    cleanupSessionWorlds("b3-reap-sess");
    cleanupSessionWorlds("sess-multi-A");
    cleanupSessionWorlds("sess-multi-B");
    for (const p of extraCleanupPaths) rmSync(p, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. Carbon Blocker 4: Polyglot Proof-Carrying Negatives (Go New / Rust parser & lib.rs / Python short.py / Cold TS Barrel)
// ============================================================================
test("8. Carbon Blocker 4: polyglot proof-carrying negatives verify Go New(), Rust parse & lib.rs, Python short.py, and cold TS barrel re-exports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wave-d1d2-b4-polyglot-"));
  const prevDisable = process.env.PI_NAV_DISABLE_AUTO_GRAPH;
  try {
    // 8a. Go with go.mod (`evaluation/eval.go:New` — 3-char symbol!)
    const goRoot = join(dir, "goapp");
    mkdirSync(join(goRoot, "evaluation"), { recursive: true });
    writeFileSync(join(goRoot, "go.mod"), "module example.com/goapp\n\ngo 1.22\n", "utf8");
    writeFileSync(join(goRoot, "evaluation", "eval.go"), "package evaluation\n\nfunc New() int {\n\treturn 1\n}\n", "utf8");
    await graphSyncWithPiNav({ root: goRoot, force: true });
    const goWarm = await createToolHarness(goRoot).call("refs", { target: "evaluation/eval.go:New" });
    assert.equal(goWarm.structuredContent.negativeProof?.verified, true, `warm Go New() failed: ${JSON.stringify(goWarm.structuredContent.negativeProof)}`);

    process.env.PI_NAV_DISABLE_AUTO_GRAPH = "1";
    const goCold = await createToolHarness(goRoot).call("refs", { target: "evaluation/eval.go:New" });
    assert.equal(goCold.structuredContent.negativeProof?.verified, true, `cold Go New() failed: ${JSON.stringify(goCold.structuredContent.negativeProof)}`);

    // Go without go.mod (same-package <4-char symbol `New`)
    const goNoMod = join(dir, "gonomod");
    mkdirSync(join(goNoMod, "evaluation"), { recursive: true });
    writeFileSync(join(goNoMod, "evaluation", "eval.go"), "package evaluation\n\nfunc New() int {\n\treturn 1\n}\n", "utf8");
    const goNoModRes = await createToolHarness(goNoMod).call("refs", { target: "evaluation/eval.go:New" });
    assert.equal(goNoModRes.structuredContent.negativeProof?.verified, true, `same-pkg Go New() failed: ${JSON.stringify(goNoModRes.structuredContent.negativeProof)}`);
    delete process.env.PI_NAV_DISABLE_AUTO_GRAPH;

    // 8b. Rust (`src/parser.rs:parse` AND `src/lib.rs:parse_root`)
    const rsRoot = join(dir, "rsapp");
    mkdirSync(join(rsRoot, "src"), { recursive: true });
    writeFileSync(join(rsRoot, "Cargo.toml"), '[package]\nname = "rsapp"\nversion = "0.1.0"\nedition = "2021"\n', "utf8");
    writeFileSync(join(rsRoot, "src", "lib.rs"), "pub mod parser;\npub fn parse_root() -> usize {\n    1\n}\n", "utf8");
    writeFileSync(join(rsRoot, "src", "parser.rs"), "pub fn parse() -> usize {\n    2\n}\n", "utf8");
    await graphSyncWithPiNav({ root: rsRoot, force: true });

    const rsHarness = createToolHarness(rsRoot);
    const rsParserWarm = await rsHarness.call("refs", { target: "src/parser.rs:parse" });
    assert.equal(rsParserWarm.structuredContent.negativeProof?.verified, true, `warm Rust parser:parse failed: ${JSON.stringify(rsParserWarm.structuredContent.negativeProof)}`);
    const rsLibWarm = await rsHarness.call("refs", { target: "src/lib.rs:parse_root" });
    assert.equal(rsLibWarm.structuredContent.negativeProof?.verified, true, `warm Rust lib.rs:parse_root failed: ${JSON.stringify(rsLibWarm.structuredContent.negativeProof)}`);

    process.env.PI_NAV_DISABLE_AUTO_GRAPH = "1";
    const rsParserCold = await rsHarness.call("refs", { target: "src/parser.rs:parse" });
    assert.equal(rsParserCold.structuredContent.negativeProof?.verified, true, `cold Rust parser:parse failed: ${JSON.stringify(rsParserCold.structuredContent.negativeProof)}`);
    const rsLibCold = await rsHarness.call("refs", { target: "src/lib.rs:parse_root" });
    assert.equal(rsLibCold.structuredContent.negativeProof?.verified, true, `cold Rust lib.rs:parse_root failed: ${JSON.stringify(rsLibCold.structuredContent.negativeProof)}`);
    delete process.env.PI_NAV_DISABLE_AUTO_GRAPH;

    // 8c. Python file-level <4-char symbol (`pypkg/short.py` with `def run()`)
    const pyRoot = join(dir, "pyapp");
    mkdirSync(join(pyRoot, "pypkg"), { recursive: true });
    writeFileSync(join(pyRoot, "pypkg", "__init__.py"), "", "utf8");
    writeFileSync(join(pyRoot, "pypkg", "short.py"), "def run():\n    return 1\n", "utf8");
    await graphSyncWithPiNav({ root: pyRoot, force: true });

    const pyHarness = createToolHarness(pyRoot);
    const pyWarm = await pyHarness.call("refs", { target: "pypkg/short.py" });
    assert.equal(pyWarm.structuredContent.negativeProof?.verified, true, `warm Python short.py failed: ${JSON.stringify(pyWarm.structuredContent.negativeProof)}`);
    process.env.PI_NAV_DISABLE_AUTO_GRAPH = "1";
    const pyCold = await pyHarness.call("refs", { target: "pypkg/short.py" });
    assert.equal(pyCold.structuredContent.negativeProof?.verified, true, `cold Python short.py failed: ${JSON.stringify(pyCold.structuredContent.negativeProof)}`);

    // 8d. Cold TS barrel re-export (no warm pi-nav overlay) MUST NOT emit false [UNPROVEN NEGATIVE]!
    const tsRoot = join(dir, "tsapp");
    mkdirSync(join(tsRoot, "src", "utils"), { recursive: true });
    writeFileSync(join(tsRoot, "src", "utils", "helper.ts"), "export function helper(x: number): number {\n  return x + 1;\n}\n", "utf8");
    writeFileSync(join(tsRoot, "src", "utils", "index.ts"), 'export { helper } from "./helper.ts";\n', "utf8");
    const tsCold = await createToolHarness(tsRoot).call("refs", { target: "src/utils/helper.ts:helper" });
    assert.equal(tsCold.structuredContent.negativeProof?.verified, true, `cold TS barrel failed: ${JSON.stringify(tsCold.structuredContent.negativeProof)}`);
    assert.equal(tsCold.content[0].text.includes(UNPROVEN_NEGATIVE_BADGE), false, tsCold.content[0].text);
  } finally {
    if (prevDisable === undefined) delete process.env.PI_NAV_DISABLE_AUTO_GRAPH;
    else process.env.PI_NAV_DISABLE_AUTO_GRAPH = prevDisable;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. Carbon Blocker 5: Untracked New Files + Broken-Baseline Preflight in diff-mutants & verify.closeout
// ============================================================================
test("9. Carbon Blocker 5: diff-mutants mutates untracked new files and refuses broken baselines instead of counting crashes as killed", async () => {
  const dir = makeGitRepo("wave-d1d2-b5-mutants-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "initial"]);

    // 9a. Brand-new UNTRACKED code file + UNTRACKED weak test
    writeFileSync(
      join(dir, "src", "threshold.ts"),
      "export function meetsThreshold(n: number): boolean {\n  return n >= 10;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "tests", "threshold.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { meetsThreshold } from "../src/threshold.ts";',
        'test("weak threshold test", () => {',
        "  assert.equal(meetsThreshold(20), true);",
        "  assert.equal(meetsThreshold(5), false);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    const untrackedRes = await runDiffMutants({ cwd: dir });
    assert.equal(untrackedRes.status, "survivors_found", untrackedRes.text);
    assert.ok(
      untrackedRes.survivingMutants.some(m => m.file === "src/threshold.ts" && m.original.includes("n >= 10") && m.mutated.includes("n > 10")),
      `expected untracked new file mutant survivor, got: ${JSON.stringify(untrackedRes)}`,
    );

    // 9b. Broken baseline test MUST fail preflight with status: "baseline_failing" (NEVER falsely killed/clean!)
    writeFileSync(
      join(dir, "tests", "threshold.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { meetsThreshold } from "../src/threshold.ts";',
        'test("broken baseline test", () => {',
        "  assert.equal(meetsThreshold(20), false);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    const brokenRes = await runDiffMutants({ cwd: dir });
    assert.equal(brokenRes.ok, false, brokenRes.text);
    assert.equal(brokenRes.status, "baseline_failing", brokenRes.text);
    assert.equal(brokenRes.killedCount, 0);
    assert.equal(brokenRes.mutantsTested, 0);
    assert.match(brokenRes.error ?? "", /Baseline affected tests failed/);

    const closeoutRes = await runVerifyCloseout({ cwd: dir });
    assert.equal(closeoutRes.ok, false, "verify.closeout must fail when baseline tests fail before mutation testing");
    assert.equal(closeoutRes.mutants?.status, "baseline_failing");
  } finally {
    cleanupAllWorlds();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 10. Carbon Blocker 6: Non-Backtracking O(N*M) Glob Matcher (0 ReDoS)
// ============================================================================
test("10. Carbon Blocker 6: compilePromisePattern avoids ReDoS (<5ms), caps pattern length <=256, and collapses consecutive wildcards", () => {
  const adversarialPattern = "src/*a*a*a*a*a*a*a*a*a*a*a*a*b";
  const adversarialInput = `src/${"a".repeat(80)}c`;
  const matcher = compilePromisePattern(adversarialPattern);
  assert.ok(matcher, "adversarial pattern <=256 chars must compile");

  const t0 = performance.now();
  const matched = matcher(adversarialInput);
  const elapsedMs = performance.now() - t0;
  assert.equal(matched, false);
  assert.ok(elapsedMs < 5, `expected O(N*M) glob match in <5ms, took ${elapsedMs.toFixed(2)}ms`);

  // Positive match on the same pattern
  assert.equal(matcher(`src/${"a".repeat(20)}b`), true);

  // Length cap >256 rejected
  assert.equal(compilePromisePattern(`src/${"a".repeat(260)}`), null);

  // Collapsed wildcards & **/**/ semantics
  const collapsed = compilePromisePattern("src/**/**/**/***/*.tsx");
  assert.ok(collapsed);
  assert.equal(collapsed("src/ui/Card.tsx"), true);
  assert.equal(collapsed("src/Card.tsx"), true);
  assert.equal(collapsed("src/ui/Card.ts"), false);
});

// ============================================================================
// 11. Carbon Blocker 7: Strict `source: "staged"` Isolation in architectural-promises
// ============================================================================
test("11. Carbon Blocker 7: source:'staged' isolates .pi-navigation.json, untracked .tsx disk files, and unstaged edits from staged seams", async () => {
  const dir = makeGitRepo("wave-d1d2-b7-staged-");
  try {
    mkdirSync(join(dir, "src", "store"), { recursive: true });
    mkdirSync(join(dir, "src", "ui"), { recursive: true });

    writeFileSync(join(dir, "src", "store", "state.ts"), "export const count = 1;\n", "utf8");
    writeFileSync(join(dir, "src", "ui", "Button.tsx"), "export function Button() { return 'ok'; }\n", "utf8");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "clean baseline"]);

    // Stage a clean change in `src/store/state.ts` that references extensionless `../ui/UntrackedWidget`
    // (which does NOT exist in git index — ONLY exists as an untracked `.tsx` file on disk!)
    writeFileSync(
      join(dir, "src", "store", "state.ts"),
      'import { UntrackedWidget } from "../ui/UntrackedWidget";\nexport const count = 2;\nvoid UntrackedWidget;\n',
      "utf8",
    );
    git(dir, ["add", "src/store/state.ts"]);

    // Now create UNSTAGED artifacts on disk:
    // 1. Untracked `src/ui/UntrackedWidget.tsx` (must NOT resolve via existsSync disk fallback in staged mode!)
    writeFileSync(join(dir, "src", "ui", "UntrackedWidget.tsx"), "export function UntrackedWidget() { return 'u'; }\n", "utf8");
    // 2. Unstaged `.pi-navigation.json` with a rule that would fire if leaked from disk!
    writeFileSync(
      join(dir, ".pi-navigation.json"),
      JSON.stringify({
        promises: [
          {
            id: "unstaged-config-rule",
            forbidImportFrom: "src/store/**",
            toPattern: "src/ui/**",
            rationale: "Unstaged config must never leak into staged diff.",
          },
        ],
      }),
      "utf8",
    );
    // 3. Unstaged worktree edit to `src/store/state.ts` importing committed `../ui/Button.tsx` (must NOT leak via readFileSync!)
    writeFileSync(
      join(dir, "src", "store", "state.ts"),
      'import { Button } from "../ui/Button.tsx";\nexport const count = 999;\nvoid Button;\n',
      "utf8",
    );

    const { call } = createToolHarness(dir);
    const stagedSeams = await call("diff", { view: "seams", source: "staged" });
    const promises = stagedSeams.structuredContent.seams.promises;

    // Unstaged `.pi-navigation.json` rule MUST NOT appear
    assert.equal(
      promises?.activePromises?.some(p => p.id === "unstaged-config-rule") ?? false,
      false,
      `unstaged .pi-navigation.json leaked into staged seams: ${JSON.stringify(promises)}`,
    );
    // Neither the untracked `.tsx` file nor the unstaged `Button.tsx` edit may trigger violations in staged seams!
    assert.equal(
      promises?.violations?.length ?? 0,
      0,
      `unstaged disk state leaked into staged seams: ${JSON.stringify(promises)}`,
    );

    // Direct API test: allowedFiles without fileContents must read staged blob (git show :path) and NEVER disk!
    const directStaged = await evaluateArchitecturalPromises({
      root: dir,
      allowedFiles: new Set(["src/store/state.ts", "src/ui/Button.tsx"]),
    });
    assert.equal(directStaged.activePromises.some(p => p.id === "unstaged-config-rule"), false);
    assert.equal(directStaged.violations.length, 0, JSON.stringify(directStaged));

    // Now stage `.pi-navigation.json` AND a real staged violation (`state.ts -> Button.tsx`) — MUST load staged config & catch it!
    git(dir, ["add", ".pi-navigation.json", "src/store/state.ts"]);
    // Overwrite worktree `state.ts` back to clean (unstaged!) to prove staged mode reads the STAGED violation, not disk!
    writeFileSync(join(dir, "src", "store", "state.ts"), "export const count = 0;\n", "utf8");
    const stagedWithCfg = await call("diff", { view: "seams", source: "staged" });
    const stagedPromises = stagedWithCfg.structuredContent.seams.promises;
    assert.ok(
      stagedPromises?.activePromises?.some(p => p.id === "unstaged-config-rule"),
      `staged .pi-navigation.json must be loaded via git show: ${JSON.stringify(stagedPromises)}`,
    );
    assert.ok(
      stagedPromises?.violations?.some(v => v.promiseId === "unstaged-config-rule" && v.to === "src/ui/Button.tsx"),
      `expected staged violation to be caught even when worktree is clean: ${JSON.stringify(stagedPromises)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
