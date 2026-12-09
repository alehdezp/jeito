import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { V8ReplClient } from "./v8-repl-client.ts";

test("V8ReplClient.idleSleep() sleeps losslessly on stateless and JSON-persisted heap bindings, hydrates on wake, and blocks sleep for live closures", async () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "jeito-repl-sleep-"));
  const client = new V8ReplClient({ cwd: process.cwd(), sessionDir });
  try {
    await client.start();

    // 1. Stateless eval -> canSuspendLosslessly: true
    const r1 = await client.eval("return 2 + 3;");
    assert.equal(r1.ok, true);
    assert.equal(r1.value, 5);
    assert.equal(r1.canSuspendLosslessly, true);

    // 2. JSON-serializable top-level binding -> persisted to v8-heap-snapshot.json -> STILL lossless!
    const r2 = await client.eval("const cachedReport = { count: 42, tag: 'ok' }; return cachedReport.count;");
    assert.equal(r2.ok, true);
    assert.equal(r2.value, 42);
    assert.equal(r2.canSuspendLosslessly, true, "JSON-persisted bindings must allow lossless idleSleep");

    const pidBeforeSleep = client.pid;
    await client.idleSleep();
    assert.equal(client.isRunning, false, "worker subprocess must exit on idleSleep");

    // 3. Transparent wake hydrates `cachedReport` back into live [heap:] with 0 data loss!
    const r3 = await client.eval("return cachedReport.count + ':' + cachedReport.tag;");
    assert.equal(r3.ok, true);
    assert.equal(r3.value, "42:ok", "persisted JSON binding must hydrate seamlessly after idleSleep");
    assert.notEqual(client.pid, pidBeforeSleep, "wake must spawn a fresh worker PID");

    // 4. Non-serializable live binding (closure / Map) -> MUST block idleSleep so live state is never lost!
    const r4 = await client.eval("const liveMap = new Map([['k', 99]]); export function readLive() { return liveMap.get('k'); } return readLive();");
    assert.equal(r4.ok, true);
    assert.equal(r4.value, 99);
    assert.equal(r4.canSuspendLosslessly, false, "live Map/function bindings must block silent idleSleep");
  } finally {
    await client.dispose();
    rmSync(sessionDir, { recursive: true, force: true });
  }
});
