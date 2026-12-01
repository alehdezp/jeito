import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runChronosSchedule } from "./codemode-schedule.ts";
const SHELL_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
const CODEMODE_STORE_URL = pathToFileURL(join(SHELL_DIR, "codemode-store.ts")).href;
const CODEMODE_LIB_URL = pathToFileURL(join(SHELL_DIR, "codemode-lib.ts")).href;
const CODEMODE_LOADER_URL = pathToFileURL(join(SHELL_DIR, "codemode-resilient-loader.ts")).href;
function makeTempWorkspace(prefix) {
  return mkdtempSync(join(tmpdir(), `jeito-chronos-test-${prefix}-`));
}

// ---------------------------------------------------------------------------
// 1. 01a22bb Physical Replay — Plane A Worker Heartbeat + Loopback HTTP Probe
// ---------------------------------------------------------------------------
test("Plane A (01a22bb replay): Worker loopback probe catches DatabaseSync main-thread freeze during HTTP serve", async () => {
  const dir = makeTempWorkspace("plane-a-01a22bb");
  try {
    const serverScript = join(dir, "server-sqlite.mjs");
    writeFileSync(
      serverScript,
      `
import http from "node:http";
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE sessions (id INTEGER PRIMARY KEY, payload TEXT)");
const ins = db.prepare("INSERT INTO sessions (payload) VALUES (?)");
for (let i = 0; i < 20; i++) ins.run("row-" + i);

const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});

await new Promise((res) => server.listen(0, "127.0.0.1", res));
// Let the Worker heartbeat observe the active bound loopback port.
await new Promise((res) => setTimeout(res, 30));

// Synchronous SQLite GC sweep on the HTTP server main thread (01a22bb pattern).
db.exec("DELETE FROM sessions WHERE id > 0");

// Brief settle so the Worker's out-of-band loopback probe finishes writing the ledger record.
await new Promise((res) => setTimeout(res, 40));
server.closeAllConnections?.();
await new Promise((res) => server.close(res));
db.close();
`,
      "utf8",
    );

    // 1a. Fault-injected sqlite_stall must catch MAIN_THREAD_FREEZE_DURING_SERVER quickly & reproducibly.
    const t0 = performance.now();
    const res = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} server-sqlite.mjs`,
      cwd: dir,
      schedules: 4,
      actors: 1,
      faults: ["sqlite_stall"],
      stallThresholdMs: 120,
      timeoutMs: 4000,
    });
    const elapsedMs = Math.round(performance.now() - t0);

    assert.equal(res.ok, false, `Expected MAIN_THREAD_FREEZE_DURING_SERVER violation, got:\n${res.text}`);
    assert.ok(res.failingSeed && res.failingSeed.startsWith("0x"), `Expected hex failingSeed, got ${res.failingSeed}`);
    assert.equal(res.reproducible, true, `Expected 2/2 deterministic reproduction:\n${res.text}`);

    const freeze = res.violations.find((v) => v.kind === "MAIN_THREAD_FREEZE_DURING_SERVER");
    assert.ok(freeze, `Expected MAIN_THREAD_FREEZE_DURING_SERVER in violations:\n${res.text}`);
    assert.match(String(freeze.details?.sqlOrOp || freeze.summary), /DELETE FROM sessions/i);
    assert.ok(Number(freeze.details?.port) > 0, `Expected bound loopback port > 0, got ${freeze.details?.port}`);
    assert.ok(freeze.swimlane.length >= 2, `Expected >=2 swimlane lines, got ${freeze.swimlane.length}`);
    assert.ok(res.planesCovered.includes("worker_stall_probe"));
    assert.ok(elapsedMs < 3500, `Expected fast <3.5s detection+2x replay, took ${elapsedMs}ms`);

    // Verify target workspace stayed 100% clean (no stray files written into dir).
    assert.deepEqual(readdirSync(dir), ["server-sqlite.mjs"]);

    // 1b. Control run without sqlite_stall fault must pass cleanly (0 false positives).
    const clean = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} server-sqlite.mjs`,
      cwd: dir,
      schedules: 2,
      actors: 1,
      faults: [],
      stallThresholdMs: 150,
      timeoutMs: 4000,
    });
    assert.equal(clean.ok, true, `Expected clean control run without sqlite_stall, got:\n${clean.text}`);
    assert.equal(clean.violations.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Plane B Cross-Process TOCTOU + Real Self-Bootstrap on jeito's Own Stores
// ---------------------------------------------------------------------------
test("Plane B (self-bootstrap on jeito): CodemodeSharedStore, CodemodeLibStore (cm-tools.json), and saveContinuousProbe (cm-probes.json) all pass actors:2 with 0 LOST_UPDATE_TOCTOU violations", async () => {
  const dir = makeTempWorkspace("plane-b-bootstrap");
  try {
    // 2a. Real jeito CodemodeSharedStore (cm-store.json) — protected by O_EXCL withFileLock.
    const lockedScript = join(dir, "bootstrap-cm-store.mjs");
    writeFileSync(
      lockedScript,
      `
import { CodemodeSharedStore } from ${JSON.stringify(CODEMODE_STORE_URL)};
const actor = process.env.JEITO_CHRONOS_ACTOR_ID || "actor-1";
const store = new CodemodeSharedStore(process.cwd());
for (let i = 0; i < 3; i++) {
  store.set(actor + "_k" + i, { actor, i });
}
`,
      "utf8",
    );

    const lockedRes = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} --experimental-strip-types bootstrap-cm-store.mjs`,
      cwd: dir,
      schedules: 4,
      actors: 2,
      faults: ["toctou"],
      timeoutMs: 4000,
    });
    assert.equal(
      lockedRes.ok,
      true,
      `Expected CodemodeSharedStore (withFileLock) to have 0 TOCTOU violations, got:\n${lockedRes.text}`,
    );

    // 2b. Real jeito CodemodeLibStore (cm-tools.json in codemode-lib.ts) — now O_EXCL locked + atomic rename!
    const libStateDir = join(dir, "lib-state");
    mkdirSync(libStateDir, { recursive: true });
    writeFileSync(
      join(libStateDir, "cm-tools.json"),
      JSON.stringify({
        seedHelper: {
          name: "seedHelper",
          source: "async function seedHelper() { return 0; }",
          doc: "seed",
          scope: "session",
          savedAt: "2026-11-30T00:00:00.000Z",
        },
      }),
      "utf8",
    );

    const libScript = join(dir, "bootstrap-cm-tools.mjs");
    writeFileSync(
      libScript,
      `
import { join } from "node:path";
import { CodemodeLibStore } from ${JSON.stringify(CODEMODE_LIB_URL)};
const actor = (process.env.JEITO_CHRONOS_ACTOR_ID || "actor1").replace(/[^a-zA-Z0-9]/g, "_");
const stateDir = join(process.cwd(), "lib-state");
const libStore = new CodemodeLibStore();
libStore.save(
  { name: "helper_" + actor, source: "async function helper_" + actor + "() { return 1; }", scope: "session" },
  { codemodeStateDir: stateDir },
);
`,
      "utf8",
    );

    const libRes = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} --experimental-strip-types bootstrap-cm-tools.mjs`,
      cwd: dir,
      schedules: 8,
      actors: 2,
      faults: ["toctou"],
      timeoutMs: 4000,
    });

    assert.equal(
      libRes.ok,
      true,
      `Expected locked CodemodeLibStore (cm-tools.json) to pass with 0 LOST_UPDATE_TOCTOU violations, got:\n${libRes.text}`,
    );
    assert.equal(libRes.violations.filter((v) => v.kind === "LOST_UPDATE_TOCTOU").length, 0);

    // 2c. Real jeito saveContinuousProbe (cm-probes.json in codemode-resilient-loader.ts) — now O_EXCL locked!
    const probeStateDir = join(dir, "probe-state");
    mkdirSync(probeStateDir, { recursive: true });
    writeFileSync(
      join(probeStateDir, "cm-probes.json"),
      JSON.stringify({
        version: 1,
        probes: [{ name: "seed_probe", source: "async () => true", timeoutMs: 250, updatedAt: Date.now() }],
      }),
      "utf8",
    );

    const probeScript = join(dir, "bootstrap-cm-probes.mjs");
    writeFileSync(
      probeScript,
      `
import { join } from "node:path";
import { saveContinuousProbe } from ${JSON.stringify(CODEMODE_LOADER_URL)};
const actor = (process.env.JEITO_CHRONOS_ACTOR_ID || "actor1").replace(/[^a-zA-Z0-9]/g, "_");
const stateDir = join(process.cwd(), "probe-state");
saveContinuousProbe(stateDir, "probe_" + actor, "async () => true");
`,
      "utf8",
    );

    const probeRes = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} --experimental-strip-types bootstrap-cm-probes.mjs`,
      cwd: dir,
      schedules: 6,
      actors: 2,
      faults: ["toctou"],
      timeoutMs: 4000,
    });
    assert.equal(
      probeRes.ok,
      true,
      `Expected locked saveContinuousProbe (cm-probes.json) to pass with 0 LOST_UPDATE_TOCTOU violations, got:\n${probeRes.text}`,
    );
    assert.equal(probeRes.violations.filter((v) => v.kind === "LOST_UPDATE_TOCTOU").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Plane B — Unlocked settings.json / fault-lines.json Pattern Replay
// ---------------------------------------------------------------------------
test("Plane B (settings.json clobber): detects cross-process LOST_UPDATE_TOCTOU on unlocked JSON read-modify-write", async () => {
  const dir = makeTempWorkspace("plane-b-settings");
  try {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ initial: true }), "utf8");
    const script = join(dir, "update-settings.mjs");
    writeFileSync(
      script,
      `
import { readFileSync, writeFileSync, renameSync } from "node:fs";
const actor = process.env.JEITO_CHRONOS_ACTOR_ID || "actor-1";
const data = JSON.parse(readFileSync("settings.json", "utf8"));
data[actor] = { updatedBy: actor };
const tmp = ".settings-" + process.pid + ".tmp";
writeFileSync(tmp, JSON.stringify(data), "utf8");
renameSync(tmp, "settings.json");
`,
      "utf8",
    );

    const res = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} update-settings.mjs`,
      cwd: dir,
      schedules: 8,
      actors: 2,
      faults: ["toctou"],
      timeoutMs: 4000,
    });

    assert.equal(res.ok, false, `Expected LOST_UPDATE_TOCTOU on settings.json:\n${res.text}`);
    const v = res.violations.find((x) => x.kind === "LOST_UPDATE_TOCTOU");
    assert.ok(v, `Expected LOST_UPDATE_TOCTOU violation:\n${res.text}`);
    assert.match(v.summary, /settings\.json/);
    assert.equal(res.reproducible, true, `Expected 2/2 deterministic replay:\n${res.text}`);
    assert.ok(res.planesCovered.includes("cross_process_toctou"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Plane C — Burckhardt PCT (d=3) Async Interleaving Bug + Deterministic Replay
// ---------------------------------------------------------------------------
test("Plane C (PCT d=3): 3-timer async race passes 100% in natural order (seed=0) and fails deterministically under PCT d=3", async () => {
  const dir = makeTempWorkspace("plane-c-pct");
  try {
    const raceScript = join(dir, "async-race.mjs");
    writeFileSync(
      raceScript,
      `
let phase = "init";
let seenDuringWork = null;

const initTask = new Promise((resolve) => {
  setTimeout(() => {
    phase = "ready";
    resolve();
  }, 0);
});

const workTask = new Promise((resolve, reject) => {
  setTimeout(() => {
    seenDuringWork = phase;
    if (phase !== "ready") {
      reject(new Error("RACE_BUG: workTask ran while phase=" + phase + " (expected ready)"));
      return;
    }
    resolve();
  }, 2);
});

const cleanupTask = new Promise((resolve) => {
  setTimeout(() => {
    phase = "closed";
    resolve();
  }, 4);
});

await Promise.all([initTask, workTask, cleanupTask]);
if (seenDuringWork !== "ready") {
  throw new Error("RACE_BUG: invalid phase " + seenDuringWork);
}
`,
      "utf8",
    );

    // 4a. Natural order (seed=0x0) passes 100% of sequential runs.
    const baseline = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} async-race.mjs`,
      cwd: dir,
      seed: "0",
      actors: 1,
      timeoutMs: 4000,
    });
    assert.equal(baseline.ok, true, `Expected seed=0 natural order to pass, got:\n${baseline.text}`);

    // 4b. Seeded PCT d=3 finds the race and reproduces it 2/2 with the exact 0xSEED!
    const pct = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} async-race.mjs`,
      cwd: dir,
      schedules: 24,
      actors: 1,
      timeoutMs: 4000,
    });

    assert.equal(pct.ok, false, `Expected PCT d=3 to catch 3-timer async race:\n${pct.text}`);
    assert.ok(pct.failingSeed && pct.failingSeed.startsWith("0x"), `Expected hex failingSeed, got ${pct.failingSeed}`);
    assert.equal(pct.reproducible, true, `Expected 2/2 deterministic replay for ${pct.failingSeed}:\n${pct.text}`);
    const v = pct.violations.find((x) => x.kind === "ASSERTION_OR_EXIT_FAIL");
    assert.ok(v, `Expected ASSERTION_OR_EXIT_FAIL violation:\n${pct.text}`);
    assert.match(v.summary, /RACE_BUG/);
    assert.ok(v.swimlane.some((line) => line.includes("setTimeout")), `Expected PCT dispatch swimlane:\n${pct.text}`);

    // 4c. Explicit replay of the discovered failingSeed reproduces on 1 schedule.
    const replay = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} async-race.mjs`,
      cwd: dir,
      seed: pct.failingSeed,
      actors: 1,
      timeoutMs: 4000,
    });
    assert.equal(replay.ok, false, `Expected explicit replay of ${pct.failingSeed} to fail:\n${replay.text}`);
    assert.equal(replay.failingSeed, pct.failingSeed);
    assert.equal(replay.reproducible, true);

    // 4d. Honest coverage boundary always declared.
    assert.deepEqual(pct.planesCovered, ["worker_stall_probe", "cross_process_toctou", "async_pct_d3"]);
    assert.ok(pct.skipped.includes("v8_microtask_queue"));
    assert.ok(pct.skipped.includes("native_cpp_threadpool"));
    assert.ok(pct.skipped.includes("external_network_hosts"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Plane C Anti-Flake Calibration on Real Multi-Test `node --test` Harness
// ---------------------------------------------------------------------------
test("Plane C anti-flake calibration: real multi-test node --test suite with setImmediate/timers/t.mock.timers passes 0% false alarms + asyncPct:false opt-out", async () => {
  const dir = makeTempWorkspace("plane-c-antiflake");
  try {
    writeFileSync(
      join(dir, "clean-suite.test.mjs"),
      `
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

test("node:test timeout option & promises timer", { timeout: 2000 }, async () => {
  await delay(5);
  assert.equal(2 + 2, 4);
});

test("200 sequential setImmediate ticks stay fast (zero 3ms artificial slowdown)", async () => {
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setImmediate(r));
  }
  const dt = performance.now() - t0;
  assert.ok(dt < 500, "200 setImmediate ticks took " + Math.round(dt) + "ms");
});

test("t.mock.timers works cleanly under Chronos preload", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = false;
  setTimeout(() => { fired = true; }, 100);
  t.mock.timers.tick(100);
  assert.equal(fired, true);
});

test("subtests & AbortSignal.timeout", async (t) => {
  await t.test("sub-1", async () => {
    const sig = AbortSignal.timeout(40);
    let aborted = false;
    sig.addEventListener("abort", () => { aborted = true; });
    await delay(65);
    assert.equal(aborted, true);
  });
});
`,
      "utf8",
    );

    const res = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} --test clean-suite.test.mjs`,
      cwd: dir,
      schedules: 8,
      actors: 1,
      timeoutMs: 6000,
      perScheduleTimeoutMs: 3000,
    });
    assert.equal(res.ok, true, `Expected clean node --test suite to pass under Chronos, got:\n${res.text}`);
    assert.equal(res.violations.length, 0);
    assert.ok(res.planesCovered.includes("async_pct_d3"));

    const optOut = await runChronosSchedule({
      cmd: `${JSON.stringify(process.execPath)} --test clean-suite.test.mjs`,
      cwd: dir,
      schedules: 2,
      actors: 1,
      asyncPct: false,
      timeoutMs: 4000,
    });
    assert.equal(optOut.ok, true, `Expected asyncPct:false run to pass, got:\n${optOut.text}`);
    assert.equal(optOut.planesCovered.includes("async_pct_d3"), false);
    assert.ok(optOut.skipped.includes("async_pct_d3"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
