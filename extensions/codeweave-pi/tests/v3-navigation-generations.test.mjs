import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { acquireLaneTransaction, inspectLaneOwner, transactionRecordPath } from "../src/core/navigation-lane-transaction.ts";

async function fixture() { return mkdtemp(join(tmpdir(), "pi-nav-generation-")); }

test("lane transaction is token-safe, heartbeat-verified, and never releases a newer owner", async () => {
  const root = await fixture();
  const owner = await acquireLaneTransaction({ root, lane: "docs", desiredStateHash: "a".repeat(64), extensionVersion: "0.9.0", backendVersion: "1.92.0", operation: "test", timeoutMs: 200 });
  const path = transactionRecordPath(root, "docs");
  const inspected = await inspectLaneOwner(path);
  assert.equal(inspected.live, true, JSON.stringify(inspected));
  assert.equal(await owner.heartbeat(), true);
  const replacement = { ...owner.record, token: "newer-token" };
  await writeFile(path, `${JSON.stringify(replacement)}\n`);
  assert.equal(await owner.release(), false);
  assert.equal(JSON.parse(await readFile(path, "utf8")).token, "newer-token");
});

test("a live long-running lifecycle owner is never reclaimed only because its heartbeat is old", async () => {
  const root = await fixture();
  const owner = await acquireLaneTransaction({ root, lane: "docs", desiredStateHash: "d".repeat(64), extensionVersion: "0.9.0", operation: "long-refresh", timeoutMs: 200 });
  const inspected = await inspectLaneOwner(transactionRecordPath(root, "docs"), { staleMs: 1, now: Date.now() + 60_000 });
  assert.equal(inspected.live, true, JSON.stringify(inspected));
  assert.equal(inspected.reclaimable, false, JSON.stringify(inspected));
  assert.equal(inspected.reason, "heartbeat_stale_owner_live");
  await owner.release();
});

test("stale or dead owner can be reclaimed without killing the recorded process", async () => {
  const root = await fixture();
  const path = transactionRecordPath(root, "docs");
  await mkdir(join(root, ".pi", "navigation", "transactions"), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 1, lane: "docs", root, pid: 99999999, processStartIdentity: "99999999:old", token: "stale", desiredStateHash: "b".repeat(64), extensionVersion: "0.9.0", operation: "old", createdAt: "2020-01-01T00:00:00.000Z", heartbeatAt: "2020-01-01T00:00:00.000Z" }));
  const owner = await acquireLaneTransaction({ root, lane: "docs", desiredStateHash: "c".repeat(64), extensionVersion: "0.9.0", operation: "takeover", timeoutMs: 300 });
  assert.notEqual(owner.record.token, "stale");
  await owner.release();
});
