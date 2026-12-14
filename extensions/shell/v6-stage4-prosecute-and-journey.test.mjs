import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { V8ReplClient } from "./v8-repl-client.ts";

test("1. verify.prosecute inside V8 REPL preserves credentials:'include' byte-identically, refuses vacuous 0-test filters, and distinguishes KILLED vs SURVIVED faults", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v6-prosecute-"));
  const sessDir = mkdtempSync(join(tmpdir(), "jeito-v6-prosecute-sess-"));
  const client = new V8ReplClient({ cwd: dir, sessionDir: sessDir });
  try {
    const prodSrc = [
      'export const FETCH_OPTS = { credentials: "include", accessToken: "dev-fixture" };',
      "export function syncSegment(epoch, currentEpoch) {",
      "  if (epoch !== currentEpoch) return 'aborted';",
      "  return 'committed';",
      "}",
      "export function unauditedHelper(x) {",
      "  return x + 1;",
      "}",
      "",
    ].join("\n");
    const prodPath = join(dir, "sync.mjs");
    writeFileSync(prodPath, prodSrc, "utf8");
    const origSha = createHash("sha256").update(readFileSync(prodPath)).digest("hex");

    writeFileSync(
      join(dir, "sync.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { FETCH_OPTS, syncSegment } from "./sync.mjs";',
        'test("aborts stale epoch and keeps include credentials", () => {',
        '  assert.equal(FETCH_OPTS.credentials, "include");',
        '  assert.equal(syncSegment(1, 2), "aborted");',
        '  assert.equal(syncSegment(2, 2), "committed");',
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    // 1a. Vacuous 0-test filter (`--test-name-pattern=does_not_exist`) must fail closed!
    const vacuous = await client.eval(`return await verify.prosecute({
      faults: [{ id: "drop-epoch", file: "sync.mjs", match: "if (epoch !== currentEpoch) return 'aborted';", replace: "" }],
      suites: "node --test --test-name-pattern=does_not_exist_xyz sync.test.mjs",
    });`);
    assert.equal(vacuous.ok, true, vacuous.error);
    assert.equal(vacuous.value.ok, false);
    assert.equal(vacuous.value.status, "VACUOUS_ZERO_TESTS");

    // 1b. Real prosecution: fault 1 is KILLED, fault 2 (unauditedHelper) SURVIVES, bytes restored SHA-256 identical!
    const pros = await client.eval(`return await verify.prosecute({
      faults: [
        { id: "drop-epoch-guard", file: "sync.mjs", match: "if (epoch !== currentEpoch) return 'aborted';", replace: "" },
        { id: "uncovered-math", file: "sync.mjs", match: "return x + 1;", replace: "return x + 999;" },
      ],
      suites: "node --test sync.test.mjs",
    });`);
    assert.equal(pros.ok, true, pros.error);
    assert.equal(pros.value.status, "SURVIVORS_FOUND");
    assert.equal(pros.value.killedCount, 1);
    assert.equal(pros.value.survivedCount, 1);
    assert.equal(pros.value.survivors[0].id, "uncovered-math");
    assert.equal(pros.value.restoredAllByteIdentical, true);

    const postBuf = readFileSync(prodPath);
    const postSha = createHash("sha256").update(postBuf).digest("hex");
    assert.equal(postSha, origSha, "Target source file must be restored byte-for-byte identical");
    assert.ok(!postBuf.toString("utf8").includes("[REDACTED]"), "Must never corrupt credentials:'include' with [REDACTED]");
  } finally {
    await client.dispose();
    rmSync(dir, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  }
});

test("2. verify.journey inside V8 REPL deterministically catches W5 cross-account post-await fetch continuations and passes once epoch-guarded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v6-journey-"));
  const sessDir = mkdtempSync(join(tmpdir(), "jeito-v6-journey-sess-"));
  const client = new V8ReplClient({ cwd: dir, sessionDir: sessDir });
  try {
    // 2a. Buggy W5-style two-leg excursion transport update: re-reads mutable `state.activeAccount` after Leg 1 await!
    const buggy = await client.eval(`
        async function buggyUpdateTransport(state, tripOwnedByClickAccount) {
          // Leg 1 outbound
          await fetch("https://api.example.test/leg-1", {
            method: "POST",
            headers: { "x-account": state.activeAccount, "x-trip": tripOwnedByClickAccount },
          });
          // BUG: re-reads current ambient state.activeAccount after await without checking if session switched!
          await fetch("https://api.example.test/leg-2", {
            method: "POST",
            headers: { "x-account": state.activeAccount, "x-trip": tripOwnedByClickAccount },
          });
        }

        return await verify.journey({
          setup: () => ({ activeAccount: "acct-A", epoch: 1 }),
          action: ({ state }) => buggyUpdateTransport(state, "trip-of-A"),
          interrupt: ({ state }) => {
            state.activeAccount = "acct-B";
            state.epoch += 1;
          },
          assert: ({ requestsAfterInterrupt }) => {
            for (const req of requestsAfterInterrupt) {
              if (req.headers["x-account"] === "acct-B" && req.headers["x-trip"] === "trip-of-A") {
                throw new Error("Cross-account write: dispatched trip-of-A under acct-B!");
              }
            }
          },
        });
      `);
    assert.equal(buggy.ok, true, buggy.error);
    assert.equal(buggy.value.ok, false);
    assert.equal(buggy.value.discoveredSuspensions, 2);
    assert.match(buggy.value.summary, /Cross-account write: dispatched trip-of-A under acct-B/);

    // 2b. Fixed RequestContext epoch-guarded continuation passes CLEAN across all suspension points!
    const fixed = await client.eval(`
        async function safeUpdateTransport(state, ctx) {
          await fetch("https://api.example.test/leg-1", {
            method: "POST",
            headers: { "x-account": ctx.account, "x-trip": ctx.trip },
          });
          if (state.epoch !== ctx.epoch) return { abortedOnEpochShift: true };
          await fetch("https://api.example.test/leg-2", {
            method: "POST",
            headers: { "x-account": ctx.account, "x-trip": ctx.trip },
          });
          return { completed: true };
        }

        return await verify.journey({
          setup: () => ({ activeAccount: "acct-A", epoch: 1 }),
          action: ({ state }) => safeUpdateTransport(state, { account: state.activeAccount, trip: "trip-of-A", epoch: state.epoch }),
          interrupt: ({ state }) => {
            state.activeAccount = "acct-B";
            state.epoch += 1;
          },
          assert: ({ requestsAfterInterrupt }) => {
            for (const req of requestsAfterInterrupt) {
              if (req.headers["x-account"] === "acct-B" && req.headers["x-trip"] === "trip-of-A") {
                throw new Error("Cross-account write!");
              }
            }
          },
        });
      `);
    assert.equal(fixed.ok, true, fixed.error);
    assert.equal(fixed.value.ok, true, fixed.value.summary);
    assert.equal(fixed.value.quiescent, true);
  } finally {
    await client.dispose();
    rmSync(dir, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  }
});
