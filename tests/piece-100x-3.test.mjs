import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runChronosSchedule } from "../extensions/shell/codemode-schedule.ts";
import {
  classifyBashVerificationTier,
  createCompletionClaimGate,
} from "../extensions/guidepin/completion-claim-gate.ts";
import { runDiffMutants } from "../extensions/codeweave-pi/src/core/diff-mutants.ts";
import { verifyFailBeforeFix } from "../extensions/codeweave-pi/src/core/test-slop-audit.ts";
import {
  clearAttackSurfaceReceiptCache,
  evaluateDiffAttackSurfaceReceipt,
} from "../extensions/codeweave-pi/src/core/seam-digest.ts";
import { registerEditTool } from "../extensions/codeweave-pi/src/tools/edit.ts";
import { registerWriteTool } from "../extensions/codeweave-pi/src/tools/write.ts";
import { computeTag, snapshots } from "../extensions/codeweave-pi/src/core/snapshot-store.ts";
import {
  buildEgoWrapperScript,
  runEgoCaptureStrip,
} from "../extensions/shell/codemode-ego.ts";
import { CARDS_TEXTBOOK } from "../extensions/shell/codemode-textbook.ts";
import { resolveBridgeHandler } from "../extensions/shell/codemode-adapter.ts";
import { buildVirtualPrivateSymbolModule } from "../extensions/shell/codemode-resilient-loader.ts";
import { CodemodeSharedStore } from "../extensions/shell/codemode-store.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@jeito.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: dir });
}

function gitCommitAll(dir, msg) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

// ============================================================================
// Layer 1: Chronos Shared-Path Contention Guard
// ============================================================================
test("Piece 100x-3 Layer 1 (Chronos): flags disjoint mkdtempSync actors as UNTESTED_CONTENTION and proves real contention on shared file & SQLite", async (t) => {
  const dir = makeTempDir("jeito-p100x3-chronos-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1a. A4 replay: 4 actors each creating their own mkdtempSync dir -> 0 shared paths -> UNTESTED_CONTENTION!
  writeFileSync(
    join(dir, "disjoint-actors.mjs"),
    `
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolated = mkdtempSync(join(tmpdir(), "a4-isolated-"));
try {
  const p = join(isolated, "ledger.json");
  writeFileSync(p, JSON.stringify({ entries: [process.env.JEITO_CHRONOS_ACTOR_ID] }));
  const parsed = JSON.parse(readFileSync(p, "utf8"));
  if (parsed.entries.length !== 1) throw new Error("unexpected");
} finally {
  rmSync(isolated, { recursive: true, force: true });
}
`,
    "utf8",
  );

  const disjointRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} disjoint-actors.mjs`,
    cwd: dir,
    actors: 4,
    schedules: 2,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(disjointRes.ok, false, `disjoint mkdtempSync actors must NEVER return ok:true:\n${disjointRes.text}`);
  assert.equal(disjointRes.status, "untested_contention");
  assert.equal(disjointRes.contentionTested, false);
  assert.equal(disjointRes.sharedPathsCount, 0);
  assert.match(
    disjointRes.text,
    /\[CHRONOS UNTESTED_CONTENTION: 4 actors touched 0 shared paths \(disjoint per-actor tmpdirs\?\); point all actors at one shared directory\/file to test real contention\]/,
  );

  // 1b. 4 actors touching :memory: SQLite DBs -> also UNTESTED_CONTENTION!
  writeFileSync(
    join(dir, "memory-sqlite-actors.mjs"),
    `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1);");
db.close();
`,
    "utf8",
  );
  const memDbRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} memory-sqlite-actors.mjs`,
    cwd: dir,
    actors: 2,
    schedules: 2,
    timeoutMs: 10_000,
  });
  assert.equal(memDbRes.ok, false);
  assert.equal(memDbRes.status, "untested_contention");
  assert.equal(memDbRes.contentionTested, false);
  assert.equal(memDbRes.sharedPathsCount, 0);

  // 1c. 4 actors touching ONE shared ledger.json (unlocked RMW) -> contentionTested: true + real TOCTOU caught!
  writeFileSync(join(dir, "ledger.json"), JSON.stringify({ entries: [] }), "utf8");
  writeFileSync(
    join(dir, "shared-ledger-race.mjs"),
    `
import { readFileSync, writeFileSync } from "node:fs";
const actor = process.env.JEITO_CHRONOS_ACTOR_ID || "a";
const data = JSON.parse(readFileSync("ledger.json", "utf8"));
data.entries.push(actor);
writeFileSync("ledger.json", JSON.stringify(data));
`,
    "utf8",
  );
  const raceRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} shared-ledger-race.mjs`,
    cwd: dir,
    actors: 4,
    schedules: 3,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(raceRes.ok, false);
  assert.equal(raceRes.status, "violation");
  assert.equal(raceRes.contentionTested, true);
  assert.ok(raceRes.sharedPathsCount >= 1, `expected sharedPathsCount >= 1, got ${raceRes.sharedPathsCount}`);
  assert.ok(
    raceRes.violations.some((v) => v.kind === "LOST_UPDATE_TOCTOU"),
    `expected LOST_UPDATE_TOCTOU on shared ledger.json:\n${raceRes.text}`,
  );

  // 1d. 4 actors touching ONE shared file DB via node:sqlite (with busy_timeout) -> contentionTested: true & PASS!
  writeFileSync(
    join(dir, "shared-sqlite-actors.mjs"),
    `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("shared.sqlite");
db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS hits (actor TEXT);");
db.prepare("INSERT INTO hits (actor) VALUES (?)").run(process.env.JEITO_CHRONOS_ACTOR_ID || "a");
db.close();
`,
    "utf8",
  );
  const sqliteSharedRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} shared-sqlite-actors.mjs`,
    cwd: dir,
    actors: 2,
    schedules: 2,
    timeoutMs: 12_000,
  });
  assert.equal(sqliteSharedRes.ok, true, `expected shared SQLite file to pass:\n${sqliteSharedRes.text}`);
  assert.equal(sqliteSharedRes.status, "pass");
  assert.equal(sqliteSharedRes.contentionTested, true);
  assert.ok(sqliteSharedRes.sharedPathsCount >= 1);
  assert.match(sqliteSharedRes.text, /\[CHRONOS PASS\]/);
});

// ============================================================================
// Layer 2: Failure-Streak & Narrowed-Filter Flake Honesty + L2_IN_REPO_TEST
// ============================================================================
test("Piece 100x-3 Layer 2 (Guidepin): separates L2_IN_REPO_TEST from L3_LIVE_PROVEN and blocks narrowed-filter flake closure via [L2_FLAKY_UNRESOLVED]", () => {
  // 2a. Tier separation: cozy in-repo runners -> L2_IN_REPO_TEST; real /tmp binary / E2E / Playwright / ego / baseDiff -> L3_LIVE_PROVEN
  for (const inRepoCmd of [
    "node --test extensions/idle-hibernate/index.test.ts",
    "npm test",
    "vitest run",
    "jest src/auth.test.ts",
    "pytest tests/test_integration.py",
    "cargo test",
    "go test ./...",
    "node --test tests/smoke.test.mjs",
  ]) {
    assert.equal(
      classifyBashVerificationTier(inRepoCmd),
      "L2_IN_REPO_TEST",
      `${inRepoCmd} must classify as L2_IN_REPO_TEST (NOT L3_LIVE_PROVEN)`,
    );
  }
  for (const liveCmd of [
    "node bin/cli.js /tmp/repro",
    "npx playwright test",
    "node --test tests/e2e-live.test.mjs",
  ]) {
    assert.equal(
      classifyBashVerificationTier(liveCmd),
      "L3_LIVE_PROVEN",
      `${liveCmd} must remain L3_LIVE_PROVEN`,
    );
  }

  // Codemode probe.test without baseDiff -> L2_IN_REPO_TEST; with baseDiff:true -> L3_LIVE_PROVEN; ego.run -> L3_LIVE_PROVEN
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/a.ts#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'return await probe.test("assert.equal(1,1)", { near: "src/a.ts" });' },
      content: [{ type: "text", text: '{"ok":true,"status":"PASS"}' }],
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L2_IN_REPO_TEST");

    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'return await probe.test("assert.equal(1,1)", { near: "src/a.ts", baseDiff: true });' },
      content: [{ type: "text", text: '{"ok":true,"status":"PASS","discriminating":true}' }],
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L3_LIVE_PROVEN");
  }

  // 2b. 01a233b7 Idle reaper exact replay: broad suite fails -> narrowed --test-name-pattern passes -> [L2_FLAKY_UNRESOLVED] blocks claim -> broad pass clears immediately!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[extensions/idle-hibernate/index.ts#11112222]\nREPLACE 1:\n+export const ok = true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test extensions/idle-hibernate/index.test.ts", cwd: "/repo/wt-a" },
      content: [{ type: "text", text: "✖ Idle reaper (extensions/idle-hibernate/index.test.ts:48:3)\nℹ pass 5\nℹ fail 1" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: {
        command: 'node --test --test-name-pattern="Idle reaper" extensions/idle-hibernate/index.test.ts',
        cwd: "/repo/wt-a",
      },
      content: [{ type: "text", text: "✔ Idle reaper\nℹ pass 1\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 1);

    const blocked = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Fixed the race and all tests pass!" },
    });
    assert.equal(blocked.shouldNudge, true);
    assert.equal(blocked.reason, "unresolved-flaky-suite");
    assert.match(
      blocked.nudgeMessage ?? "",
      /\[L2_FLAKY_UNRESOLVED: broad suite "node --test extensions\/idle-hibernate\/index\.test\.ts" failed \(Idle reaper, extensions\/idle-hibernate\/index\.test\.ts\) and was only re-verified with narrowed filter "node --test --test-name-pattern="Idle reaper" extensions\/idle-hibernate\/index\.test\.ts"; re-run "node --test extensions\/idle-hibernate\/index\.test\.ts" cleanly before claiming completion\]/,
    );

    // Passing run in a DIFFERENT cwd must NOT clear wt-a debt!
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test extensions/idle-hibernate/index.test.ts", cwd: "/repo/wt-b" },
      content: [{ type: "text", text: "✔ all\nℹ pass 6\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 1);

    // Re-running broad suite in the SAME cwd clears debt immediately!
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test extensions/idle-hibernate/index.test.ts", cwd: "/repo/wt-a" },
      content: [{ type: "text", text: "✔ Idle reaper\nℹ pass 6\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 0);
    const clean = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Re-ran the full suite cleanly and all tests pass!" },
    });
    assert.equal(clean.shouldNudge, false);
    assert.equal(clean.handoffMode, "VERIFIED_CLOSED");
  }

  // 2c. Broad `npm test` fails with no filename -> narrowed `--filter` passes -> blocked -> `npm test` exit 0 clears!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/reaper.ts#22223333]\nREPLACE 1:\n+export const x = 2;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "✖ reaper wakes up\nℹ fail 1" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "vitest run --filter reaper" },
      content: [{ type: "text", text: "1 passed" }],
      details: { exitCode: 0 },
    });
    const blocked = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass now." },
    });
    assert.equal(blocked.shouldNudge, true);
    assert.match(blocked.nudgeMessage ?? "", /\[L2_FLAKY_UNRESOLVED: broad suite "npm test" failed \(reaper wakes up\)/);

    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "✔ all\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 0);
  }
});

// ============================================================================
// Layer 3: <2s CoW diff-mutants (A4 catch_fallback + S3 &&/||) + Whyline Suppression + Unified verifyFailBeforeFix
// ============================================================================
test("Piece 100x-3 Layer 3 (diff-mutants + Whyline + verifyFailBeforeFix): catches A4 catch-fallback & &&/|| mutants in <2s CoW, suppresses Whyline, and unifies verifyFailBeforeFix on world-sandbox", async (t) => {
  // 3a. A4 unguarded catch { return { exists: true, entries: [] }; } journal-wipe mutant + S3 &&/|| guard mutant
  const dir = makeTempDir("jeito-p100x3-mutants-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initGitRepo(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });

  writeFileSync(
    join(dir, "src/audit.mjs"),
    `import { readFileSync } from "node:fs";
export function readJournal(path) {
  return { exists: true, entries: JSON.parse(readFileSync(path, "utf8")) };
}
export function shouldAutoOpen(isOpen, hasItems) {
  return Boolean(isOpen);
}
`,
    "utf8",
  );
  writeFileSync(
    join(dir, "tests/audit.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJournal, shouldAutoOpen } from "../src/audit.mjs";

test("reads existing and missing journal", () => {
  const d = mkdtempSync(join(tmpdir(), "j-"));
  try {
    const p = join(d, "j.json");
    assert.deepEqual(readJournal(p).entries, []);
    writeFileSync(p, JSON.stringify(["a"]));
    assert.deepEqual(readJournal(p).entries, ["a"]);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("shouldAutoOpen happy path only (misses half-truthy branch)", () => {
  assert.equal(shouldAutoOpen(true, true), true);
  assert.equal(shouldAutoOpen(false, false), false);
});
`,
    "utf8",
  );
  gitCommitAll(dir, "init");

  // Patch src/audit.mjs with BOTH A4 buggy unguarded catch AND S3 && guard!
  writeFileSync(
    join(dir, "src/audit.mjs"),
    `import { readFileSync } from "node:fs";
export function readJournal(path) {
  try {
    return { exists: true, entries: JSON.parse(readFileSync(path, "utf8")) };
  } catch {
    return { exists: true, entries: [] };
  }
}
export function shouldAutoOpen(isOpen, hasItems) {
  return isOpen && hasItems;
}
`,
    "utf8",
  );

  const mutRes = await runDiffMutants({
    cwd: dir,
    testCmd: `${JSON.stringify(process.execPath)} --test tests/audit.test.mjs`,
  });
  assert.equal(mutRes.status, "survivors_found", mutRes.text);
  assert.ok(mutRes.mutantsSynthesized <= 16, `must bound <=16 mutants, got ${mutRes.mutantsSynthesized}`);
  assert.ok(mutRes.elapsedMs < 2500, `expected fast <2s CoW budget, got ${mutRes.elapsedMs}ms`);
  assert.ok(
    mutRes.survivors.some((s) => s.kind === "catch_fallback"),
    `expected catch_fallback survivor for A4 unguarded catch, got: ${JSON.stringify(mutRes.survivors)}`,
  );
  assert.ok(
    mutRes.survivors.some((s) => s.kind === "logic" && s.mutated.includes("||")),
    `expected && -> || logic survivor for S3 guard, got: ${JSON.stringify(mutRes.survivors)}`,
  );

  // Now fix BOTH: check ENOENT + rethrow non-ENOENT, AND test corrupt JSON + half-truthy && branch -> clean!
  writeFileSync(
    join(dir, "src/audit.mjs"),
    `import { readFileSync } from "node:fs";
export function readJournal(path) {
  try {
    return { exists: true, entries: JSON.parse(readFileSync(path, "utf8")) };
  } catch (err) {
    if (err && err.code === "ENOENT") return { exists: false, entries: [] };
    throw err;
  }
}
export function shouldAutoOpen(isOpen, hasItems) {
  return isOpen && hasItems;
}
`,
    "utf8",
  );
  writeFileSync(
    join(dir, "tests/audit.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJournal, shouldAutoOpen } from "../src/audit.mjs";

test("reads existing, missing ENOENT, and rethrows corrupt JSON", () => {
  const d = mkdtempSync(join(tmpdir(), "j-"));
  try {
    const p = join(d, "j.json");
    assert.deepEqual(readJournal(p), { exists: false, entries: [] });
    writeFileSync(p, JSON.stringify(["a"]));
    assert.deepEqual(readJournal(p), { exists: true, entries: ["a"] });
    writeFileSync(p, "{corrupt json");
    assert.throws(() => readJournal(p), SyntaxError);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("shouldAutoOpen covers both && branches", () => {
  assert.equal(shouldAutoOpen(true, true), true);
  assert.equal(shouldAutoOpen(true, false), false);
  assert.equal(shouldAutoOpen(false, true), false);
});
`,
    "utf8",
  );

  const cleanMutRes = await runDiffMutants({
    cwd: dir,
    testCmd: `${JSON.stringify(process.execPath)} --test tests/audit.test.mjs`,
  });
  assert.equal(cleanMutRes.status, "clean", cleanMutRes.text);
  assert.equal(cleanMutRes.survived, 0);
  assert.ok(cleanMutRes.killed >= 2);

  // 3b. Unified verifyFailBeforeFix on world-sandbox CoW (0 leaked git worktrees!)
  const fbfRes = await verifyFailBeforeFix(dir, {
    testCmd: `${JSON.stringify(process.execPath)} --test tests/audit.test.mjs`,
    testPaths: ["tests/audit.test.mjs"],
  });
  assert.equal(fbfRes.ok, true, fbfRes.error);
  assert.equal(fbfRes.failedOnHead, true);
  assert.equal(fbfRes.verdict, "PROVEN_BUG_CATCHING");
  const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: dir, encoding: "utf8" });
  const wtCount = wtList.split("\n").filter((l) => l.startsWith("worktree ")).length;
  assert.equal(wtCount, 1, `unified verifyFailBeforeFix must leave 0 leaked git worktrees:\n${wtList}`);

  // 3c. Strike-2 Whyline suppression when exitCode === 0 / status === "survivors_found"
  const bridge = new Map();
  bridge.set("verify.test", async () => ({
    ok: false,
    exitCode: 0,
    status: "survivors_found",
    mutants: { status: "survivors_found", survived: 1, survivors: [{ file: "src/audit.mjs", line: 5 }] },
    text: "[MUTANTS] 1 surviving mutant",
  }));
  const handler = resolveBridgeHandler(bridge, "verify.test");
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => `p100x3-why-${Date.now()}` } };
  await handler({ command: "node --test tests/audit.test.mjs", cwd: dir }, ctx);
  const strike2 = await handler({ command: "node --test tests/audit.test.mjs", cwd: dir }, ctx);
  assert.equal(strike2.whyline, undefined, "Whyline must stay suppressed on survivors_found with exitCode 0");
  assert.equal(String(strike2.text || "").includes("[WHYLINE]"), false);
});

// ============================================================================
// Layer 4: 3-Trigger Diff Attack-Surface Receipt + page.audit({ viewports }) + 1280x800 + CARDS_TEXTBOOK Eviction
// ============================================================================
test("Piece 100x-3 Layer 4 (Attack-Surface Receipt + page.audit viewports + 1280x800 + CARDS_TEXTBOOK): all 3 triggers fire accurately, dedupe by digest, 0 bytes on ordinary edits, multi-viewport audit sweeps & restores viewport", async (t) => {
  const dir = makeTempDir("jeito-p100x3-l4-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  clearAttackSurfaceReceiptCache();

  initGitRepo(dir);
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "extensions/demo"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["extensions/*"] }, null, 2) + "\n");
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "root", lockfileVersion: 3, packages: {} }, null, 2) + "\n");
  writeFileSync(join(dir, "extensions/demo/package.json"), JSON.stringify({ name: "demo", version: "1.0.0", dependencies: {} }, null, 2) + "\n");
  writeFileSync(join(dir, "src/normal.ts"), "export function add(a: number, b: number) { return a + b; }\n");
  writeFileSync(join(dir, "src/audit.ts"), "import { readFileSync, writeFileSync } from 'node:fs';\nexport function save(p: string) { writeFileSync(p, '[]'); }\n");
  gitCommitAll(dir, "init");

  // Wire real edit & write tools on a lightweight Pi stub
  const tools = new Map();
  const piStub = {
    registerTool(def) { tools.set(def.name, def); },
    on() {},
  };
  registerEditTool(piStub);
  registerWriteTool(piStub);
  const editTool = tools.get("edit");
  const writeTool = tools.get("write");
  const ctx = { cwd: dir, sessionManager: { getBranch: () => [], getCwd: () => dir } };

  // 4a. Pattern A: CLI/shell launcher via real write tool
  const launcherContent = `#!/usr/bin/env bash\nSCRIPT_DIR="$(dirname "$0")"\nENV_OUT=$(zsh -ilc "env -0")\nexec node "$SCRIPT_DIR/app.js" "$@"\n`;
  const writeLauncher = await writeTool.execute("tc-1", { path: "bin/my-cli", content: launcherContent }, undefined, undefined, ctx);
  const launcherText = writeLauncher.content[0].text;
  assert.match(
    launcherText,
    /\[Attack surface — CLI\/shell launcher: probe in \/tmp with \(1\) piped non-TTY stdin \(<\/dev\/null guard\), \(2\) noisy \.zshrc stdout banner before env -0, \(3\) 2-hop symlinked \$0, \(4\) GUI vs user PATH order\]/,
  );

  // Deduplication: same content digest evaluated a second time returns undefined (0 bytes!)
  const dupA = evaluateDiffAttackSurfaceReceipt({
    cwd: dir,
    files: [{ path: "bin/my-cli", content: launcherContent, contentHash: writeLauncher.details.files[0].hash }],
  });
  assert.equal(dupA, undefined, "repeat evaluation of identical content digest must emit 0 bytes");

  // 4b. Pattern B: broad catch returning empty state in module with writeFileSync via real edit tool
  const auditPath = join(dir, "src/audit.ts");
  const auditOrig = readFileSync(auditPath, "utf8");
  const auditHash = computeTag(auditOrig);
  snapshots.record(auditPath, auditOrig, [1, 2]);
  const editAudit = await editTool.execute(
    "tc-2",
    {
      input: `[src/audit.ts#${auditHash}]\nINSERT AFTER 2:\n+export function load(p: string) {\n+  try { return JSON.parse(readFileSync(p, "utf8")); }\n+  catch { return []; }\n+}`,
    },
    undefined,
    undefined,
    ctx,
  );
  const auditText = editAudit.content[0].text;
  assert.match(
    auditText,
    /\[Attack surface — broad catch before state write: verify non-ENOENT errors \(EACCES\/SyntaxError\/EMFILE\) rethrow rather than wiping existing file state with empty fallback\]/,
  );

  // 4c. Pattern C: package.json dependencies modified while root package-lock.json is untouched
  const pkgPath = join(dir, "extensions/demo/package.json");
  const pkgOrig = readFileSync(pkgPath, "utf8");
  const pkgHash = computeTag(pkgOrig);
  snapshots.record(pkgPath, pkgOrig, [1, 2, 3, 4, 5]);
  const editPkg = await editTool.execute(
    "tc-3",
    {
      input: `[extensions/demo/package.json#${pkgHash}]\nREPLACE MATCH:\n-  "dependencies": {}\n+  "dependencies": {\n+    "zod": "^3.23.0"\n+  }`,
    },
    undefined,
    undefined,
    ctx,
  );
  const pkgText = editPkg.content[0].text;
  assert.match(
    pkgText,
    /\[Attack surface — manifest dependencies changed without root package-lock\.json: sync lockfile & run npm run test:installation\]/,
  );

  // 4d. Zero false positives on ordinary .ts/.tsx/.py edits & non-dep package.json version bump
  const normPath = join(dir, "src/normal.ts");
  const normOrig = readFileSync(normPath, "utf8");
  const normHash = computeTag(normOrig);
  snapshots.record(normPath, normOrig, [1]);
  const editNorm = await editTool.execute(
    "tc-4",
    { input: `[src/normal.ts#${normHash}]\nREPLACE 1:\n+export function add(a: number, b: number) { return a + b + 0; }` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(editNorm.content[0].text.includes("[Attack surface"), false, "ordinary .ts edit must emit 0 attack-surface bytes");

  const safeReceipt = evaluateDiffAttackSurfaceReceipt({
    cwd: dir,
    files: [
      { path: "src/Component.tsx", content: "export const Card = () => <div className='card'>hi</div>;\n" },
      { path: "src/helper.py", content: "def compute(x):\n    return x * 2\n" },
      {
        path: "src/safe-io.ts",
        content: `import { readFileSync, writeFileSync } from "node:fs";
export function safeLoad(p: string) {
  try { return JSON.parse(readFileSync(p, "utf8")); }
  catch (e: any) { if (e?.code === "ENOENT") return []; throw e; }
}
export function safeSave(p: string) { writeFileSync(p, "[]"); }
`,
      },
    ],
  });
  assert.equal(safeReceipt, undefined, "clean .tsx/.py and ENOENT-guarded IO module must emit 0 bytes");

  // 4e. page.audit({ checkLayout: true, viewports: [...] }) sweeps each viewport, records viewportAudits, and restores original viewport!
  const wrapperSrc = buildEgoWrapperScript(
    `const res = await page.audit({ checkLayout: true, viewports: [{ name: "desktop", width: 1280, height: 800 }, { name: "mobile", width: 390, height: 844 }] }); return res;`,
    { space: null, pageLabel: "default", screenshot: false },
  );
  const cdpCalls = [];
  let curWidth = 1024;
  let curHeight = 768;
  const fakePage = {
    viewportSize: () => ({ width: curWidth, height: curHeight }),
    async cdp(method, params) {
      cdpCalls.push({ method, params });
      if (method === "Emulation.setDeviceMetricsOverride") {
        curWidth = params.width;
        curHeight = params.height;
      }
    },
    async evaluate(fn, arg) {
      // Simulate real browser DOM evaluation with viewport-dependent overflow on mobile (390px)
      const prevWindow = globalThis.window;
      const prevDocument = globalThis.document;
      const prevLocation = globalThis.location;
      const docEl = {
        clientWidth: curWidth,
        clientHeight: curHeight,
        scrollWidth: curWidth < 500 ? 460 : curWidth,
        scrollHeight: 1200,
        style: [],
      };
      globalThis.window = {
        innerWidth: curWidth,
        innerHeight: curHeight,
        getComputedStyle: () => ({ getPropertyValue: () => "", display: "block", visibility: "visible", opacity: "1" }),
      };
      globalThis.document = {
        title: "Viewport Test",
        documentElement: docEl,
        body: { ...docEl, querySelectorAll: () => [] },
        styleSheets: [],
        activeElement: null,
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      globalThis.location = { href: "http://127.0.0.1:4173/test" };
      try {
        return await fn(arg);
      } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDocument;
        globalThis.location = prevLocation;
      }
    },
  };
  const fakeTask = {
    pages: async () => [fakePage],
  };
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  const logs = [];
  const origLog = console.log;
  const origWrite = process.stdout.write.bind(process.stdout);
  console.log = (...a) => logs.push(a.join(" "));
  process.stdout.write = (chunk, ...rest) => {
    logs.push(String(chunk));
    return true;
  };
  try {
    const runner = new AsyncFn("listTaskSpaces", "taskSpace", wrapperSrc);
    await runner(async () => [], async () => fakeTask);
  } finally {
    console.log = origLog;
    process.stdout.write = origWrite;
  }
  const metaLine = logs.join("").split("\n").find((l) => l.startsWith("__JEITO_EGO_META__:"));
  assert.ok(metaLine, "wrapper must emit __JEITO_EGO_META__ payload");
  const parsedMeta = JSON.parse(metaLine.slice("__JEITO_EGO_META__:".length));
  const auditVal = parsedMeta.value;
  assert.equal(auditVal.ok, true);
  assert.deepEqual(auditVal.viewport, { width: 1024, height: 768 });
  assert.equal(Array.isArray(auditVal.viewportAudits), true);
  assert.equal(auditVal.viewportAudits.length, 2);
  assert.equal(auditVal.viewportAudits[0].name, "desktop");
  assert.deepEqual(auditVal.viewportAudits[0].viewport, { width: 1280, height: 800 });
  assert.equal(auditVal.viewportAudits[0].overflowX, 0);
  assert.equal(auditVal.viewportAudits[1].name, "mobile");
  assert.deepEqual(auditVal.viewportAudits[1].viewport, { width: 390, height: 844 });
  assert.equal(auditVal.viewportAudits[1].overflowX, 70, "mobile 390px viewport must detect 70px horizontal overflow");
  // Verify original viewport (1024x768) was cleanly restored in finally!
  assert.equal(curWidth, 1024, "page.audit({ viewports }) must restore original viewport width");
  assert.equal(curHeight, 768, "page.audit({ viewports }) must restore original viewport height");

  // 4f. Verify captureStrip defaults to 1280x800 when no viewport is specified (matching baselineLock & visualDiff)
  const fakeBin = join(dir, "fake-ego-bin.mjs");
  writeFileSync(
    fakeBin,
    `#!${process.execPath}
import { readFileSync } from "node:fs";
const script = readFileSync(process.argv[3], "utf8");
if (!script.includes('"viewportWidth":1280') || !script.includes('"viewportHeight":800')) {
  console.error("MISSING_DEFAULT_1280x800");
  process.exit(2);
}
console.log("__JEITO_EGO_META__:" + JSON.stringify({ value: { timingMode: "realtime", frames: [] }, pageErrors: [] }));
`,
    "utf8",
  );
  chmodSync(fakeBin, 0o755);
  const store = new CodemodeSharedStore(dir);
  const stripCheck = await runEgoCaptureStrip({ url: "http://127.0.0.1:4173", bin: fakeBin, cwd: dir }, store);
  assert.equal(String(stripCheck.stderr || "").includes("MISSING_DEFAULT_1280x800"), false, "captureStrip must default to 1280x800");

  // 4g. CARDS_TEXTBOOK evicts the 3 dead ads while runtime helpers stay 100% operational!
  assert.equal(CARDS_TEXTBOOK.includes("tx.trim("), false, "tx.trim must be evicted from CARDS_TEXTBOOK");
  assert.equal(CARDS_TEXTBOOK.includes("verify.closeout("), false, "verify.closeout must be evicted from CARDS_TEXTBOOK");
  assert.equal(CARDS_TEXTBOOK.includes("?__jeito_probe="), false, "?__jeito_probe= must be evicted from CARDS_TEXTBOOK");
  assert.match(CARDS_TEXTBOOK, /viewports:\[\.\.\.\]/);
  // Confirm runtime private-symbol probe builder still works 100%!
  const virt = buildVirtualPrivateSymbolModule("function secretAdd(a, b) { return a + b; }\n", "secret.ts", "secretAdd");
  assert.match(virt, /export const __jeito_probe_target__ = secretAdd;/);
});
