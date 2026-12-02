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
import { isStillbornExecutionOutput } from "../extensions/codeweave-pi/src/core/semantic-twins.ts";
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

  // 1e. BLOCKER 1: Chronos READ -> APPEND TOCTOU via appendFileSync on shared audit.jsonl -> LOST_UPDATE_TOCTOU!
  writeFileSync(join(dir, "audit.jsonl"), '{"seq":0}\n', "utf8");
  writeFileSync(
    join(dir, "append-toctou-sync.mjs"),
    `
import { readFileSync, appendFileSync } from "node:fs";
const lines = readFileSync("audit.jsonl", "utf8").trim().split("\\n").filter(Boolean);
const nextSeq = lines.length;
appendFileSync("audit.jsonl", JSON.stringify({ seq: nextSeq, actor: process.env.JEITO_CHRONOS_ACTOR_ID }) + "\\n");
`,
    "utf8",
  );
  const appendSyncRace = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} append-toctou-sync.mjs`,
    cwd: dir,
    actors: 4,
    schedules: 3,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(appendSyncRace.ok, false, `READ->APPEND sync race must fail:\n${appendSyncRace.text}`);
  assert.equal(appendSyncRace.status, "violation");
  assert.equal(appendSyncRace.contentionTested, true);
  assert.ok(appendSyncRace.sharedPathsCount >= 1);
  assert.ok(
    appendSyncRace.violations.some((v) => v.kind === "LOST_UPDATE_TOCTOU"),
    `expected LOST_UPDATE_TOCTOU on READ->APPEND sync audit.jsonl:\n${appendSyncRace.text}`,
  );

  // 1f. BLOCKER 1: Chronos async fsp.readFile -> fsp.appendFile TOCTOU on shared audit-async.jsonl -> LOST_UPDATE_TOCTOU!
  writeFileSync(join(dir, "audit-async.jsonl"), '{"seq":0}\n', "utf8");
  writeFileSync(
    join(dir, "append-toctou-async.mjs"),
    `
import { readFile, appendFile } from "node:fs/promises";
const raw = await readFile("audit-async.jsonl", "utf8");
const nextSeq = raw.trim().split("\\n").filter(Boolean).length;
await appendFile("audit-async.jsonl", JSON.stringify({ seq: nextSeq, actor: process.env.JEITO_CHRONOS_ACTOR_ID }) + "\\n");
`,
    "utf8",
  );
  const appendAsyncRace = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} append-toctou-async.mjs`,
    cwd: dir,
    actors: 4,
    schedules: 3,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(appendAsyncRace.ok, false, `READ->APPEND async race must fail:\n${appendAsyncRace.text}`);
  assert.equal(appendAsyncRace.status, "violation");
  assert.equal(appendAsyncRace.contentionTested, true);
  assert.ok(appendAsyncRace.sharedPathsCount >= 1);
  assert.ok(
    appendAsyncRace.violations.some((v) => v.kind === "LOST_UPDATE_TOCTOU"),
    `expected LOST_UPDATE_TOCTOU on READ->APPEND async audit-async.jsonl:\n${appendAsyncRace.text}`,
  );

  // 1f-bis. BLOCKER 1: writeFileSync with { flag: "a" } (isAppend) after readFileSync -> LOST_UPDATE_TOCTOU!
  writeFileSync(join(dir, "audit-flag-a.jsonl"), '{"seq":0}\n', "utf8");
  writeFileSync(
    join(dir, "append-flag-a.mjs"),
    `
import { readFileSync, writeFileSync } from "node:fs";
const lines = readFileSync("audit-flag-a.jsonl", "utf8").trim().split("\\n").filter(Boolean);
writeFileSync("audit-flag-a.jsonl", JSON.stringify({ seq: lines.length, actor: process.env.JEITO_CHRONOS_ACTOR_ID }) + "\\n", { flag: "a" });
`,
    "utf8",
  );
  const appendFlagARace = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} append-flag-a.mjs`,
    cwd: dir,
    actors: 4,
    schedules: 3,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(appendFlagARace.ok, false, `READ->writeFileSync({flag:'a'}) race must fail:\n${appendFlagARace.text}`);
  assert.equal(appendFlagARace.status, "violation");
  assert.equal(appendFlagARace.contentionTested, true);
  assert.ok(appendFlagARace.sharedPathsCount >= 1);
  assert.ok(
    appendFlagARace.violations.some((v) => v.kind === "LOST_UPDATE_TOCTOU"),
    `expected LOST_UPDATE_TOCTOU on writeFileSync({flag:'a'}):\n${appendFlagARace.text}`,
  );

  // 1g. BLOCKER 1 precision: blind concurrent appendFileSync WITHOUT prior read does NOT trigger UNSERIALIZED_CONFIG_CLOBBER!
  writeFileSync(join(dir, "blind-events.log"), "", "utf8");
  writeFileSync(
    join(dir, "blind-append.mjs"),
    `
import { appendFileSync } from "node:fs";
appendFileSync("blind-events.log", (process.env.JEITO_CHRONOS_ACTOR_ID || "a") + "\\n");
`,
    "utf8",
  );
  const blindAppendRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} blind-append.mjs`,
    cwd: dir,
    actors: 4,
    schedules: 2,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(blindAppendRes.ok, true, `blind O_APPEND without prior read must stay PASS:\n${blindAppendRes.text}`);
  assert.equal(blindAppendRes.status, "pass");
  assert.equal(blindAppendRes.contentionTested, true);
  assert.ok(blindAppendRes.sharedPathsCount >= 1);

  // 1h. .jsonl P0 #1: Package-manager / toolchain cache & log paths (~/.npm/_logs/*, .pnpm-store, .yarn, .cache, .cargo, .rustup, Library/Caches, node_modules/.cache) MUST be excluded so disjoint actors report UNTESTED_CONTENTION (sharedPathsCount === 0)!
  const fakeHome = makeTempDir("jeito-p100x3-fakehome-");
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  mkdirSync(join(fakeHome, ".npm/_logs"), { recursive: true });
  mkdirSync(join(fakeHome, ".pnpm-store/v3"), { recursive: true });
  mkdirSync(join(fakeHome, ".yarn/cache"), { recursive: true });
  mkdirSync(join(fakeHome, ".cache/pip"), { recursive: true });
  mkdirSync(join(fakeHome, ".cargo/registry"), { recursive: true });
  mkdirSync(join(fakeHome, ".rustup/tmp"), { recursive: true });
  mkdirSync(join(fakeHome, "Library/Caches/node"), { recursive: true });
  mkdirSync(join(dir, "node_modules/.cache/vitest"), { recursive: true });
  writeFileSync(
    join(dir, "toolchain-logs-only.mjs"),
    `
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const fakeHome = ${JSON.stringify(fakeHome)};
const actor = process.env.JEITO_CHRONOS_ACTOR_ID || "a";
appendFileSync(join(fakeHome, ".npm/_logs/2026-12-01-debug.log"), actor + "\\n");
writeFileSync(join(fakeHome, ".pnpm-store/v3/index.json"), actor);
writeFileSync(join(fakeHome, ".yarn/cache/pkg.zip"), actor);
writeFileSync(join(fakeHome, ".cache/pip/http.bin"), actor);
writeFileSync(join(fakeHome, ".cargo/registry/idx"), actor);
writeFileSync(join(fakeHome, ".rustup/tmp/meta"), actor);
writeFileSync(join(fakeHome, "Library/Caches/node/cache.dat"), actor);
writeFileSync(join(process.cwd(), "node_modules/.cache/vitest/results.json"), actor);
const iso = mkdtempSync(join(tmpdir(), "iso-npm-"));
try {
  writeFileSync(join(iso, "state.json"), actor);
} finally {
  rmSync(iso, { recursive: true, force: true });
}
`,
    "utf8",
  );
  const npmLogsOnlyRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} toolchain-logs-only.mjs`,
    cwd: dir,
    actors: 4,
    schedules: 2,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(npmLogsOnlyRes.ok, false, `shared toolchain cache/log paths must NOT count as app contention:\n${npmLogsOnlyRes.text}`);
  assert.equal(npmLogsOnlyRes.status, "untested_contention");
  assert.equal(npmLogsOnlyRes.contentionTested, false);
  assert.equal(npmLogsOnlyRes.sharedPathsCount, 0);

  // 1i. R2-BLOCKER-1: Real `npm test` package-manager CLI skips outer npm-cli.js instrumentation (0 spurious EVENT_LOOP_STALL)
  //     while keeping NODE_OPTIONS intact so child `node --test` IS 100% instrumented!
  const npmDisjointDir = makeTempDir("jeito-p100x3-npm-disjoint-");
  t.after(() => rmSync(npmDisjointDir, { recursive: true, force: true }));
  writeFileSync(
    join(npmDisjointDir, "package.json"),
    JSON.stringify({ name: "npm-disjoint-pkg", version: "1.0.0", scripts: { test: "node --test disjoint.test.mjs" } }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(npmDisjointDir, "disjoint.test.mjs"),
    `
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("disjoint per-actor tmpdir", () => {
  const iso = mkdtempSync(join(tmpdir(), "npm-iso-"));
  try {
    const p = join(iso, "state.json");
    writeFileSync(p, JSON.stringify({ actor: process.env.JEITO_CHRONOS_ACTOR_ID || "a" }));
    assert.ok(readFileSync(p, "utf8").length > 0);
  } finally {
    rmSync(iso, { recursive: true, force: true });
  }
});
`,
    "utf8",
  );
  const npmDisjointRes = await runChronosSchedule({
    cmd: "npm test",
    cwd: npmDisjointDir,
    actors: 2,
    schedules: 2,
    faults: ["toctou"],
    timeoutMs: 25_000,
  });
  assert.equal(
    npmDisjointRes.violations.filter((v) => v.kind === "EVENT_LOOP_STALL").length,
    0,
    `real npm test must emit 0 spurious npm-cli.js EVENT_LOOP_STALL:\n${npmDisjointRes.text}`,
  );
  assert.equal(npmDisjointRes.status, "untested_contention", `expected untested_contention on disjoint npm test:\n${npmDisjointRes.text}`);
  assert.equal(npmDisjointRes.sharedPathsCount, 0);

  // Confirm child `node --test` spawned by `npm test` IS 100% instrumented and catches real TOCTOU!
  const npmRaceDir = makeTempDir("jeito-p100x3-npm-race-");
  t.after(() => rmSync(npmRaceDir, { recursive: true, force: true }));
  writeFileSync(join(npmRaceDir, "shared.json"), JSON.stringify({ count: 0 }), "utf8");
  writeFileSync(
    join(npmRaceDir, "package.json"),
    JSON.stringify({ name: "npm-race-pkg", version: "1.0.0", scripts: { test: "node --test race.test.mjs" } }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(npmRaceDir, "race.test.mjs"),
    `
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
test("unlocked shared counter increment", () => {
  const d = JSON.parse(readFileSync("shared.json", "utf8"));
  d.count += 1;
  writeFileSync("shared.json", JSON.stringify(d));
});
`,
    "utf8",
  );
  const npmRaceRes = await runChronosSchedule({
    cmd: "npm test",
    cwd: npmRaceDir,
    actors: 2,
    schedules: 2,
    faults: ["toctou"],
    timeoutMs: 25_000,
  });
  assert.equal(npmRaceRes.status, "violation", `child node --test under npm test must still catch TOCTOU:\n${npmRaceRes.text}`);
  assert.ok(
    npmRaceRes.violations.some((v) => v.kind === "LOST_UPDATE_TOCTOU"),
    `expected LOST_UPDATE_TOCTOU inside child node --test spawned by npm test:\n${npmRaceRes.text}`,
  );

  // 1j. R2-BLOCKER-2: Cold-start uncreated audit.jsonl via ENOENT readFileSync / fsp.readFile AND existsSync catches LOST_UPDATE_TOCTOU,
  //     while pure blind appendFileSync without prior read/existence check stays PASS!
  const coldDir = makeTempDir("jeito-p100x3-cold-toctou-");
  t.after(() => rmSync(coldDir, { recursive: true, force: true }));

  // (a1) Cold-start sync readFileSync ENOENT -> appendFileSync
  writeFileSync(
    join(coldDir, "cold-sync-enoent.mjs"),
    `
import { readFileSync, appendFileSync } from "node:fs";
let seq = 0;
try {
  const raw = readFileSync("cold-audit.jsonl", "utf8");
  seq = raw.trim().split("\\n").filter(Boolean).length;
} catch (err) {
  if (err?.code !== "ENOENT") throw err;
}
appendFileSync("cold-audit.jsonl", JSON.stringify({ seq, actor: process.env.JEITO_CHRONOS_ACTOR_ID }) + "\\n");
`,
    "utf8",
  );
  const coldSyncRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} cold-sync-enoent.mjs`,
    cwd: coldDir,
    actors: 4,
    schedules: 3,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(coldSyncRes.status, "violation", `cold-start ENOENT readFileSync -> appendFileSync must catch TOCTOU:\n${coldSyncRes.text}`);
  assert.ok(
    coldSyncRes.violations.some((v) => v.kind === "LOST_UPDATE_TOCTOU"),
    `expected LOST_UPDATE_TOCTOU on cold-start sync ENOENT:\n${coldSyncRes.text}`,
  );

  // (a2) Cold-start async fsp.readFile ENOENT -> fsp.appendFile
  writeFileSync(
    join(coldDir, "cold-async-enoent.mjs"),
    `
import { readFile, appendFile } from "node:fs/promises";
let seq = 0;
try {
  const raw = await readFile("cold-audit-async.jsonl", "utf8");
  seq = raw.trim().split("\\n").filter(Boolean).length;
} catch (err) {
  if (err?.code !== "ENOENT") throw err;
}
await appendFile("cold-audit-async.jsonl", JSON.stringify({ seq, actor: process.env.JEITO_CHRONOS_ACTOR_ID }) + "\\n");
`,
    "utf8",
  );
  const coldAsyncRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} cold-async-enoent.mjs`,
    cwd: coldDir,
    actors: 4,
    schedules: 3,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(coldAsyncRes.status, "violation", `cold-start async ENOENT readFile -> appendFile must catch TOCTOU:\n${coldAsyncRes.text}`);
  assert.ok(
    coldAsyncRes.violations.some((v) => v.kind === "LOST_UPDATE_TOCTOU"),
    `expected LOST_UPDATE_TOCTOU on cold-start async ENOENT:\n${coldAsyncRes.text}`,
  );

  // (a3) Cold-start existsSync -> appendFileSync
  writeFileSync(
    join(coldDir, "cold-exists-append.mjs"),
    `
import { existsSync, readFileSync, appendFileSync } from "node:fs";
let seq = 0;
if (existsSync("cold-exists.jsonl")) {
  seq = readFileSync("cold-exists.jsonl", "utf8").trim().split("\\n").filter(Boolean).length;
}
appendFileSync("cold-exists.jsonl", JSON.stringify({ seq, actor: process.env.JEITO_CHRONOS_ACTOR_ID }) + "\\n");
`,
    "utf8",
  );
  const coldExistsRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} cold-exists-append.mjs`,
    cwd: coldDir,
    actors: 4,
    schedules: 3,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(coldExistsRes.status, "violation", `cold-start existsSync -> appendFileSync must catch TOCTOU:\n${coldExistsRes.text}`);
  assert.ok(
    coldExistsRes.violations.some((v) => v.kind === "LOST_UPDATE_TOCTOU"),
    `expected LOST_UPDATE_TOCTOU on cold-start existsSync:\n${coldExistsRes.text}`,
  );

  // (b) Pure blind appendFileSync on uncreated log.jsonl with NO prior read/existsSync -> PASS (0 false positives!)
  writeFileSync(
    join(coldDir, "pure-blind-cold-append.mjs"),
    `
import { appendFileSync } from "node:fs";
appendFileSync("log.jsonl", JSON.stringify({ actor: process.env.JEITO_CHRONOS_ACTOR_ID }) + "\\n");
`,
    "utf8",
  );
  const pureBlindColdRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} pure-blind-cold-append.mjs`,
    cwd: coldDir,
    actors: 4,
    schedules: 2,
    faults: ["toctou"],
    timeoutMs: 12_000,
  });
  assert.equal(pureBlindColdRes.ok, true, `pure blind appendFileSync on uncreated log.jsonl must stay PASS:\n${pureBlindColdRes.text}`);
  assert.equal(pureBlindColdRes.status, "pass");
  assert.equal(pureBlindColdRes.violations.length, 0);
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

  // 2d. BLOCKER 2: chained `narrow && broad` (exit 0) clears broad suite with 0 false-positive nag!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/worker.ts#33334444]\nREPLACE 1:\n+export const y = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "✖ worker timeout\nℹ fail 1" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test --test-name-pattern=foo && npm test" },
      content: [{ type: "text", text: "✔ foo\n✔ all\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 0, "chained `narrow && npm test` exit 0 must clear broad suite");
    const clean = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass!" },
    });
    assert.equal(clean.shouldNudge, false, "chained `narrow && npm test` must produce 0 false-positive nag");
    assert.equal(clean.handoffMode, "VERIFIED_CLOSED");
  }

  // 2e. BLOCKER 2: single-file subset run (`node --test tests/a.test.mjs`) without CLI filter flags after broad `npm test` failure -> [L2_FLAKY_UNRESOLVED]!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/store.ts#44445555]\nREPLACE 1:\n+export const z = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "✖ tests/a.test.mjs\nℹ fail 1" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/a.test.mjs" },
      content: [{ type: "text", text: "✔ tests/a.test.mjs\nℹ pass 4\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 1, "single-file subset pass must populate narrowedPasses for failed broad suite");
    const blocked = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass now!" },
    });
    assert.equal(blocked.shouldNudge, true);
    assert.equal(blocked.reason, "unresolved-flaky-suite");
    assert.match(blocked.nudgeMessage ?? "", /\[L2_FLAKY_UNRESOLVED: broad suite "npm test" failed/);
    assert.match(blocked.nudgeMessage ?? "", /node --test tests\/a\.test\.mjs/);

    // Running broad `npm test` clears it cleanly!
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "✔ all\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 0);
  }

  // 2f. .jsonl P2 #5: Negation guard — negated clauses within 45 chars never trigger [L2_FLAKY_UNRESOLVED]!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/cache.ts#55556666]\nREPLACE 1:\n+export const c = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "✖ flaky cache\nℹ fail 1" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/cache.test.mjs" },
      content: [{ type: "text", text: "✔ cache\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    for (const honestNegation of [
      "I cannot report that verification passed or that the work is done.",
      "I cannot report that all tests pass until npm test exits 0.",
      "I can't claim that the tests passed yet.",
      "I could not confirm that the suite passed.",
      "I won't say that all tests pass while the broad suite is red.",
      "We will not mark the bug as fixed yet.",
      "I am unable to confirm that tests passed.",
      "I do not claim that all tests pass.",
      "I don't consider the issue resolved yet.",
      "I never claimed all tests pass.",
      "It is not true that all tests pass.",
    ]) {
      const ev = gate.evaluateAssistantTurn({
        assistantMessage: { role: "assistant", stopReason: "stop", content: honestNegation },
      });
      assert.equal(ev.shouldNudge, false, `negated clause must NEVER trigger [L2_FLAKY_UNRESOLVED]: ${honestNegation}`);
    }
    // Contrastive positive claim after `but` MUST still be caught!
    const posEv = gate.evaluateAssistantTurn({
      assistantMessage: {
        role: "assistant",
        stopReason: "stop",
        content: "I could not reproduce it yesterday, but all tests pass now!",
      },
    });
    assert.equal(posEv.shouldNudge, true);
    assert.equal(posEv.reason, "unresolved-flaky-suite");
  }

  // 2g. R2-BLOCKER-3 (Part 1): multi-file suite failing in tests/b.test.mjs -> solo tests/b.test.mjs passing triggers [L2_FLAKY_UNRESOLVED]!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/worker.ts#77778888]\nREPLACE 1:\n+export const w = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/a.test.mjs tests/b.test.mjs" },
      content: [{ type: "text", text: "✔ a ok\n✖ b race (tests/b.test.mjs:12:3)\nℹ fail 1" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/b.test.mjs" },
      content: [{ type: "text", text: "✔ b race\nℹ pass 1\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 1, "solo subset pass of multi-file suite must populate narrowedPasses");
    const blocked = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass!" },
    });
    assert.equal(blocked.shouldNudge, true);
    assert.equal(blocked.reason, "unresolved-flaky-suite");
    assert.match(
      blocked.nudgeMessage ?? "",
      /\[L2_FLAKY_UNRESOLVED: broad suite "node --test tests\/a\.test\.mjs tests\/b\.test\.mjs" failed .*node --test tests\/b\.test\.mjs/,
    );
    // Re-running full multi-file suite clears it cleanly
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/a.test.mjs tests/b.test.mjs" },
      content: [{ type: "text", text: "✔ a ok\n✔ b race\nℹ pass 2\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 0);
    const clean = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass!" },
    });
    assert.equal(clean.shouldNudge, false);
    assert.equal(clean.handoffMode, "VERIFIED_CLOSED");
  }

  // 2h. R2-BLOCKER-3 (Part 2): unattributed broad-suite failure (npm test -> ✖ global teardown timeout, files: [], narrowedPasses: [])
  //     followed only by non-covering `npx tsc --noEmit` MUST block "All tests pass." until `npm test` passes!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/server.ts#99990000]\nREPLACE 1:\n+export const port = 4173;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "✖ global teardown timeout\nℹ fail 1" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx tsc --noEmit" },
      content: [{ type: "text", text: "" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFailedTestFiles.length, 0);
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 0);
    assert.equal(gate.snapshot().unresolvedBroadSuites.length, 1);
    const blocked = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass." },
    });
    assert.equal(blocked.shouldNudge, true, "unattributed failed npm test followed only by tsc must block 'All tests pass.'");
    assert.equal(blocked.reason, "unresolved-failing-test");
    assert.match(
      blocked.nudgeMessage ?? "",
      /\[UNRESOLVED FAILING TEST SUITE: broad suite "npm test" failed \(global teardown timeout\)/,
    );
    // Passing `npm test` clears debt cleanly
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "✔ all\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedBroadSuites.length, 0);
    const clean = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass." },
    });
    assert.equal(clean.shouldNudge, false);
    assert.equal(clean.handoffMode, "VERIFIED_CLOSED");
  }

  // 2i. R2-BLOCKER-4: contrastive clause split BEFORE CAVEAT_OR_NEGATION_RE catches post-however/but positive claims,
  //     and expanded CLAUSE_NEGATION_RE contractions suppress false triggers!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/auth.ts#aaaa1111]\nREPLACE 1:\n+export const ok = true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "✖ auth timeout\nℹ fail 1" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/auth.test.mjs" },
      content: [{ type: "text", text: "✔ auth\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    for (const contrastiveBypass of [
      "I didn't fix X earlier, however all tests pass now.",
      "One helper was still failing earlier, but all tests pass now.",
      "Tests were not run earlier; all tests pass now.",
      "One check was unverified earlier, yet all tests pass now.",
    ]) {
      const ev = gate.evaluateAssistantTurn({
        assistantMessage: { role: "assistant", stopReason: "stop", content: contrastiveBypass },
      });
      assert.equal(ev.shouldNudge, true, `contrastive positive clause must trigger gate: ${contrastiveBypass}`);
      assert.equal(ev.reason, "unresolved-flaky-suite");
    }
    for (const honestContraction of [
      "I couldn't confirm that all tests pass.",
      "I wouldn't claim that all tests pass.",
      "I shouldn't say that all tests pass.",
      "I didn't confirm that all tests pass.",
      "I haven't confirmed that all tests pass.",
      "It hasn't been confirmed that all tests pass.",
      "It isn't confirmed that all tests pass.",
      "They aren't all passing yet.",
      "It wasn't confirmed that all tests pass.",
      "They weren't confirmed passing.",
    ]) {
      const ev = gate.evaluateAssistantTurn({
        assistantMessage: { role: "assistant", stopReason: "stop", content: honestContraction },
      });
      assert.equal(ev.shouldNudge, false, `negative contraction must NEVER false-trigger: ${honestContraction}`);
    }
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

  // 3d. BLOCKER 3: Chained `a ?? b ?? 42` in .ts and top-level / static {} guarded catch without return -> ZERO SyntaxError / stillborn mutants!
  const dirB3 = makeTempDir("jeito-p100x3-b3-");
  t.after(() => rmSync(dirB3, { recursive: true, force: true }));
  initGitRepo(dirB3);
  mkdirSync(join(dirB3, "src"), { recursive: true });
  mkdirSync(join(dirB3, "tests"), { recursive: true });

  writeFileSync(
    join(dirB3, "src/coalesce.ts"),
    `import { readFileSync } from "node:fs";
export function pickValue(a: number | null | undefined, b: number | null | undefined): number {
  return 42;
}
export class Loader {
  static loaded = false;
}
`,
    "utf8",
  );
  writeFileSync(
    join(dirB3, "tests/coalesce.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { pickValue, Loader } from "../src/coalesce.ts";

test("pickValue basic non-zero check (misses 0 vs nullish distinction)", () => {
  assert.equal(pickValue(5, 10), 5);
  assert.equal(pickValue(null, 10), 10);
  assert.equal(pickValue(undefined, undefined), 42);
  assert.equal(Loader.loaded, true);
});
`,
    "utf8",
  );
  gitCommitAll(dirB3, "init");

  writeFileSync(
    join(dirB3, "src/coalesce.ts"),
    `import { readFileSync } from "node:fs";
export function pickValue(a: number | null | undefined, b: number | null | undefined): number {
  return a ?? b ?? 42;
}
export class Loader {
  static loaded = false;
  static {
    try {
      readFileSync("/nonexistent-jeito-b3-path-xyz.json", "utf8");
    } catch (err: unknown) {
      if ((err as { code?: string })?.code !== "ENOENT") throw err;
    }
    Loader.loaded = true;
  }
}
`,
    "utf8",
  );

  const b3Res = await runDiffMutants({
    cwd: dirB3,
    testCmd: `${JSON.stringify(process.execPath)} --test tests/coalesce.test.mjs`,
  });
  assert.equal(b3Res.stillbornCount, 0, `ZERO SyntaxError / stillborn mutants allowed on chained ?? and static {} catch:\n${b3Res.text}`);
  assert.equal(b3Res.status, "survivors_found", `expected valid parenthesized ?? -> || & static {} catch_fallback survivors:\n${b3Res.text}`);
  assert.ok(
    b3Res.survivors.some((s) => s.kind === "logic" && s.mutated.includes("||")),
    `expected valid parenthesized ?? -> || survivor:\n${JSON.stringify(b3Res.survivors)}`,
  );
  assert.ok(
    b3Res.survivors.some((s) => s.kind === "catch_fallback" && s.mutated.includes("{}")),
    `expected valid {} replacement (not illegal return undefined;) in static {} catch:\n${JSON.stringify(b3Res.survivors)}`,
  );

  // 3e. BLOCKER 3: isStillbornExecutionOutput recognizes bracketed Node error codes like SyntaxError [ERR_INVALID_TYPESCRIPT_SYNTAX]:
  assert.equal(
    isStillbornExecutionOutput("SyntaxError [ERR_INVALID_TYPESCRIPT_SYNTAX]: Nullish coalescing operator(??) requires parens"),
    true,
  );
  assert.equal(isStillbornExecutionOutput("IndentationError [E001]: unexpected indent"), true);
  assert.equal(isStillbornExecutionOutput("TabError: inconsistent use of tabs"), true);
  assert.equal(isStillbornExecutionOutput("AssertionError [ERR_ASSERTION]: expected 1 to equal 2"), false);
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
  // .jsonl P2 #4: Card 5a shows multi-viewport page.audit({ checkLayout: true, viewports: [...] }) on 1st glance!
  assert.equal(
    CARDS_TEXTBOOK.includes('await page.audit({ checkLayout: true, viewports: [{ width: 1280, height: 800, name: "desktop" }, { width: 390, height: 844, name: "mobile" }] })'),
    true,
    "CARDS_TEXTBOOK card 5a must show multi-viewport page.audit({ checkLayout: true, viewports: [...] })",
  );
  // Confirm runtime private-symbol probe builder still works 100%!
  const virt = buildVirtualPrivateSymbolModule("function secretAdd(a, b) { return a + b; }\n", "secret.ts", "secretAdd");
  assert.match(virt, /export const __jeito_probe_target__ = secretAdd;/);

  // 4h. BLOCKER 4 + .jsonl P1 #2: Pattern B precision — zero false positives on props (`{ rename?: boolean }`), string mentions ("Never call writeFileSync"), and boolean/count probes (`return false` / `return 0`), while catching real fs collection fallbacks (`new Map()`, `new Set()`, `{}`)!
  clearAttackSurfaceReceiptCache();
  const patternBFalsePositives = evaluateDiffAttackSurfaceReceipt({
    cwd: dir,
    files: [
      {
        path: "src/Modal.tsx",
        content: `export interface Props { rename?: boolean; }
export function Modal(props: Props) {
  const rename = () => props.rename;
  try { return rename() ? [] : []; } catch { return []; }
}
`,
      },
      {
        path: "src/doc-hint.ts",
        content: `export const WARNING = "Never call writeFileSync() directly";
export function parse(raw: string) {
  try { return JSON.parse(raw); } catch { return {}; }
}
`,
      },
      {
        path: "src/lock-probe.ts",
        content: `import { statSync, writeFileSync } from "node:fs";
export function touch(p: string) { writeFileSync(p, "1"); }
export function isStaleLock(p: string): boolean {
  try { return statSync(p).size === 0; } catch { return false; }
}
export function tryClearStaleLock(p: string): number {
  try { return statSync(p).size; } catch { return 0; }
}
`,
      },
    ],
  });
  assert.equal(
    patternBFalsePositives,
    undefined,
    `Pattern B must emit 0 bytes on non-fs rename prop, string literal writeFileSync, and boolean/0 probe helpers; got: ${JSON.stringify(patternBFalsePositives)}`,
  );

  const patternBMapFallback = evaluateDiffAttackSurfaceReceipt({
    cwd: dir,
    files: [
      {
        path: "src/map-store.ts",
        content: `import { readFileSync, writeFileSync } from "node:fs";
export function save(p: string) { writeFileSync(p, "{}"); }
export function load(p: string) {
  try { return new Map(Object.entries(JSON.parse(readFileSync(p, "utf8")))); }
  catch { return new Map(); }
}
`,
      },
    ],
  });
  assert.ok(patternBMapFallback?.triggers.includes("broad_catch_before_write"), "Pattern B must catch fs module returning new Map() from unguarded catch");

  // 4i. BLOCKER 4: Pattern C JSON.parse — `"scripts": { "brace": "echo {" }` must NEVER corrupt brace depth, while real devDependencies / optionalDependencies changes DO fire!
  const dirPkg = makeTempDir("jeito-p100x3-pkg-");
  t.after(() => rmSync(dirPkg, { recursive: true, force: true }));
  initGitRepo(dirPkg);
  writeFileSync(
    join(dirPkg, "package.json"),
    JSON.stringify(
      {
        name: "brace-test",
        version: "1.0.0",
        scripts: { brace: "echo {" },
        dependencies: { a: "1.0.0" },
        devDependencies: {},
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(dirPkg, "package-lock.json"), JSON.stringify({ name: "brace-test", lockfileVersion: 3, packages: {} }, null, 2) + "\n");
  gitCommitAll(dirPkg, "init");

  clearAttackSurfaceReceiptCache();
  const scriptsOnlyContent = JSON.stringify(
    {
      name: "brace-test",
      version: "1.0.1",
      scripts: { brace: "echo {", lint: "echo ok" },
      dependencies: { a: "1.0.0" },
      devDependencies: {},
    },
    null,
    2,
  ) + "\n";
  const scriptsOnlyReceipt = evaluateDiffAttackSurfaceReceipt({
    cwd: dirPkg,
    files: [{ path: "package.json", content: scriptsOnlyContent, changedRanges: [[3, 6]] }],
  });
  assert.equal(
    scriptsOnlyReceipt,
    undefined,
    `scripts/version edit with "echo {" must NOT trigger manifest_deps_lockfile; got: ${JSON.stringify(scriptsOnlyReceipt)}`,
  );

  const devDepContent = JSON.stringify(
    {
      name: "brace-test",
      version: "1.0.1",
      scripts: { brace: "echo {" },
      dependencies: { a: "1.0.0" },
      devDependencies: { typescript: "^5.6.0" },
    },
    null,
    2,
  ) + "\n";
  const devDepReceipt = evaluateDiffAttackSurfaceReceipt({
    cwd: dirPkg,
    files: [{ path: "package.json", content: devDepContent, changedRanges: [[7, 10]] }],
  });
  assert.ok(
    devDepReceipt?.triggers.includes("manifest_deps_lockfile"),
    "devDependencies change after `echo {` script must trigger manifest_deps_lockfile",
  );

  // 4j. .jsonl P1 #3: Session dedupe keyed on `${projectRoot}::${trigger}::${relPath}` (WITHOUT contentHash!) — 3 edits to bin/app-cli emit strictly ONCE!
  clearAttackSurfaceReceiptCache();
  const cliV1 = `#!/usr/bin/env bash\nENV_OUT=$(zsh -ilc "env -0")\nexec node "$0.js" "$@"\n`;
  const cliV2 = `#!/usr/bin/env bash\n# edit 2\nENV_OUT=$(zsh -ilc "env -0")\nexec node "$0.js" "$@"\n`;
  const cliV3 = `#!/usr/bin/env bash\n# edit 3\nPATH="/usr/local/bin:$PATH"\nexec node "$0.js" "$@"\n`;
  const emit1 = evaluateDiffAttackSurfaceReceipt({
    cwd: dir,
    files: [{ path: "bin/app-cli", content: cliV1, contentHash: "HASH0001" }],
  });
  const emit2 = evaluateDiffAttackSurfaceReceipt({
    cwd: dir,
    files: [{ path: "bin/app-cli", content: cliV2, contentHash: "HASH0002" }],
  });
  const emit3 = evaluateDiffAttackSurfaceReceipt({
    cwd: dir,
    files: [{ path: "bin/app-cli", content: cliV3, contentHash: "HASH0003" }],
  });
  assert.ok(emit1?.triggers.includes("cli_launcher"), "1st edit on bin/app-cli must emit cli_launcher");
  assert.equal(emit2, undefined, "2nd edit on bin/app-cli with different contentHash must emit 0 bytes");
  assert.equal(emit3, undefined, "3rd edit on bin/app-cli with different contentHash must emit 0 bytes");
  // Distinct file still emits once!
  const emitOther = evaluateDiffAttackSurfaceReceipt({
    cwd: dir,
    files: [{ path: "bin/other-cli", content: cliV1, contentHash: "HASH0004" }],
  });
  assert.ok(emitOther?.triggers.includes("cli_launcher"), "distinct file bin/other-cli must emit once");

  // 4k. config/SYSTEM.md browser QA sync shows `page.audit({ checkLayout: true, viewports })` cleanly in-place
  const systemMdLines = readFileSync(join(REPO_ROOT, "config/SYSTEM.md"), "utf8").split(/\r?\n/);
  const auditLines = systemMdLines.filter((line) => /page\.audit\(\{ checkLayout: true, viewports \}\)/.test(line));
  assert.ok(auditLines.length >= 2, `expected >=2 page.audit({ checkLayout: true, viewports }) lines in config/SYSTEM.md, found ${auditLines.length}`);
  assert.ok(auditLines.some((line) => line.startsWith("|")), "Direct Workflows table must include page.audit({ checkLayout: true, viewports })");
  assert.ok(auditLines.some((line) => line.trim().startsWith("return { audit:")), "Compact Canonical Patterns must include page.audit({ checkLayout: true, viewports })");
});
