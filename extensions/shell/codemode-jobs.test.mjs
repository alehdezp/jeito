import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellSession, CODEMODE_FOREGROUND_WAIT_SECONDS, SHELL_OUTPUT_SCHEMA } from "./shell-session.ts";
import { createCodemodeAdapter, prepareQuickJsSource } from "./codemode-adapter.ts";

const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6FoAAAAASUVORK5CYII=" };
const native = (text = "native final", extra = {}) => ({ content: [{ type: "text", text }, image], structuredContent: { answer: 42 }, details: { nativeMarker: true }, ...extra });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness(t, api = { appendEntry() {} }, options) {
  const runtimeRoot = mkdtempSync(join(tmpdir(), "codemode-job-unit-"));
  const session = new ShellSession(api, { root: runtimeRoot, binary: "unused-in-native-job-units" }, options);
  t.after(async () => { await session.dispose(); rmSync(runtimeRoot, { recursive: true, force: true }); });
  return session;
}
function controlled() {
  const ready = deferred(), end = deferred();
  let signal, update;
  return {
    ready: ready.promise, end,
    get signal() { return signal; }, get update() { return update; },
    executor(ownedSignal, onUpdate) { signal = ownedSignal; update = onUpdate; ready.resolve(); return end.promise; },
  };
}
function assertNoProcessMetrics(data) {
  for (const key of ["exitCode", "signal", "bodyId", "terminationRequested"]) assert.equal(Object.hasOwn(data, key), false, key);
}

test("foreground returns the exact original native result, including images/error/usage; default timer is a 60-second soft wait", async t => {
  const session = harness(t);
  const original = native("native foreground", { isError: true, usage: { input: 3, output: 5 } });
  const before = JSON.stringify(original), delays = [], realTimer = globalThis.setTimeout;
  let operation;
  // Observe the actual foreground timer without sleeping for a minute.
  globalThis.setTimeout = (fn, ms, ...args) => { delays.push(ms); return realTimer(fn, ms, ...args); };
  try { operation = session.executeCodemode({}, undefined, async () => original); }
  finally { globalThis.setTimeout = realTimer; }
  assert.strictEqual(await operation, original);
  assert.equal(JSON.stringify(original), before);
  assert.equal(CODEMODE_FOREGROUND_WAIT_SECONDS, 60); assert.deepEqual(delays, [60_000]);
  assert.equal(session.jobs.size, 0); assert.equal(session.owned.size, 0);
  assert.equal(session.codemodeJobs.size, 0, "foreground results have no invisible retained job");
  assert.equal(readdirSync(session.root).some(name => name.startsWith("codemode-")), false, "foreground private log is unnecessary after return");
});

test("soft expiry exposes a shared script job, has no age cutoff, and retains only native-provided progress", async t => {
  const session = harness(t), run = controlled();
  const receipt = await session.executeCodemode({}, undefined, run.executor, { foregroundWaitSeconds: 0.02 });
  await run.ready;
  const data = receipt.structuredContent;
  assert.equal(data.kind, "codemode"); assert.equal(data.status, "running"); assert.equal(data.mode, "native");
  assert.equal(data.output, ""); assert.equal(data.capturedBytes, 0); assertNoProcessMetrics(data);
  assert.equal(run.signal.aborted, false); assert.equal(session.owned.size, 0);
  const job = session.jobs.get(data.jobId);
  assert.ok(session.codemodeJobs.has(job)); assert.equal(statSync(session.root).mode & 0o777, 0o700);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(job.settled, false); assert.equal(run.signal.aborted, false);
  run.update({ content: [{ type: "text", text: "native progress" }], structuredContent: { phase: 1 } });
  const progress = await session.executeJobs({ id: data.jobId, delta: true });
  assert.equal(progress.structuredContent.output, "native progress\n");
  assert.equal(progress.structuredContent.status, "running"); assertNoProcessMetrics(progress.structuredContent);
  const original = native("native completed"); run.end.resolve(original); await job.done;
  const final = await session.executeJobs({ id: data.jobId, delta: true });
  assert.strictEqual(final.structuredContent.nativeResult, original);
  assert.equal(final.structuredContent.output, "native completed\n");
  assert.equal(readFileSync(job.logPath, "utf8"), "native progress\nnative completed\n");
});

test("explicit background is immediate and independent of the caller signal; late dependent calls continue without a second evaluator", async t => {
  const session = harness(t), gate = deferred(), ready = deferred(), caller = new AbortController();
  let ownedSignal, calls = 0;
  const receipt = await session.executeCodemode({ background: true }, caller.signal, async signal => {
    ownedSignal = signal; ready.resolve(); await gate.promise;
    calls++;
    const bash = await session.executeBash({ command: "printf late-owned-call", mode: "raw" }, signal, { cwd: session.root }, { insideCodemode: true });
    return native(bash.structuredContent.output);
  });
  await ready.promise;
  assert.equal(receipt.structuredContent.status, "running"); caller.abort();
  assert.notStrictEqual(ownedSignal, caller.signal); assert.equal(ownedSignal.aborted, false);
  assert.equal(calls, 0); gate.resolve();
  const final = await session.executeJobs({ id: receipt.structuredContent.jobId, wait: 3 });
  assert.equal(calls, 1); assert.equal(final.structuredContent.nativeResult.content[0].text, "late-owned-call");
  assert.equal(final.structuredContent.status, "completed");
});

test("script and Bash IDs share one counter, while listing and ownership distinguish both kinds", async t => {
  const session = harness(t), run = controlled();
  const script = await session.executeCodemode({ background: true }, undefined, run.executor);
  const bash = await session.executeBash({ command: "sleep .3; printf bash-final", mode: "raw", background: true }, undefined, { cwd: session.root });
  assert.equal(script.structuredContent.jobId, "job-1"); assert.equal(bash.structuredContent.jobId, "job-2");
  assert.equal(session.owned.size, 1); assert.equal(session.codemodeJobs.size, 1);
  const listing = await session.executeJobs({});
  assert.deepEqual(listing.structuredContent.jobs.map(job => job.kind), ["codemode", "bash"]);
  assert.match(listing.content[0].text, /job-1 \[running\].*codemode/);
  assert.doesNotMatch(listing.content[0].text, /undefined/);
  run.end.resolve(native()); await session.jobs.get("job-1").done;
  assert.equal((await session.executeJobs({ id: "job-2", wait: 2 })).structuredContent.exitCode, 0);
});

test("filtered/delta/line inspections preserve canonical native images, structured data, errors and historical usage; charge usage once", async t => {
  const session = harness(t), run = controlled();
  const receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  await run.ready;
  const original = native("first\nsecond", { isError: true, usage: { input: 11, output: 13, totalTokens: 24 } });
  run.end.resolve(original); await session.jobs.get(receipt.structuredContent.jobId).done;
  const first = await session.executeJobs({ id: receipt.structuredContent.jobId, delta: true, filter: "never-matches", lines: 1 });
  assert.equal(first.structuredContent.output, ""); assert.equal(first.isError, true);
  assert.strictEqual(first.details.nativeResult, original); assert.strictEqual(first.structuredContent.nativeResult, original);
  assert.strictEqual(first.content.find(block => block.type === "image"), image);
  assert.deepEqual(first.structuredContent.nativeResult.structuredContent, { answer: 42 });
  assert.strictEqual(first.usage, original.usage); assertNoProcessMetrics(first.structuredContent);
  const next = await session.executeJobs({ id: receipt.structuredContent.jobId, filter: "second", lines: 1 });
  assert.equal(next.structuredContent.output, "second"); assert.strictEqual(next.structuredContent.nativeResult, original);
  assert.strictEqual(next.structuredContent.nativeResult.usage, original.usage);
  assert.equal(Object.hasOwn(next, "usage"), false);
  assert.equal(next.content.some(block => block.type === "image"), false);
  assert.strictEqual(next.structuredContent.nativeResult.content.find(block => block.type === "image"), image);
  const again = await session.executeJobs({ id: receipt.structuredContent.jobId, delta: true });
  assert.equal(Object.hasOwn(again, "usage"), false);
  assert.ok(SHELL_OUTPUT_SCHEMA.properties.nativeResult); assert.ok(SHELL_OUTPUT_SCHEMA.properties.kind.enum.includes("codemode"));
});

test("native success/error comes from the returned flag, never console wording or a fabricated exit status", async t => {
  const session = harness(t);
  for (const [text, isError] of [["ERROR EXIT 7", false], ["everything looks fine", true]]) {
    const run = controlled(), receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
    run.end.resolve(native(text, { isError })); await session.jobs.get(receipt.structuredContent.jobId).done;
    const final = await session.executeJobs({ id: receipt.structuredContent.jobId });
    assert.equal(final.structuredContent.status, isError ? "failed" : "completed");
    assert.equal(final.isError, isError); assertNoProcessMetrics(final.details);
  }
});

test("bounded script text views name the private full log without modifying the original native result", async t => {
  const session = harness(t), run = controlled(), original = native("x".repeat(20_000) + "\nTAIL");
  const receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  run.end.resolve(original); await session.jobs.get(receipt.structuredContent.jobId).done;
  const final = await session.executeJobs({ id: receipt.structuredContent.jobId });
  assert.equal(final.structuredContent.truncated, true); assert.ok(final.structuredContent.shownBytes <= 16_000);
  assert.ok(Buffer.byteLength(final.structuredContent.output) <= 16_000);
  assert.equal(readFileSync(final.details.logPath, "utf8"), original.content[0].text + "\n");
  assert.strictEqual(final.structuredContent.nativeResult, original);
  assert.equal(final.structuredContent.recovery.logKind, "native"); assert.equal(final.structuredContent.recovery.tee.available, false);
});

test("cancelling an inspection wait leaves execution alive, cursor unchanged, and usage unreported until successful inspection", async t => {
  const session = harness(t), run = controlled(), receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  await run.ready; run.update({ content: [{ type: "text", text: "pending native progress" }] });
  const controller = new AbortController(), job = session.jobs.get(receipt.structuredContent.jobId);
  const read = session.executeJobs({ id: job.id, wait: 5, delta: true }, controller.signal); controller.abort();
  await assert.rejects(read, /cancelled/);
  assert.equal(run.signal.aborted, false); assert.equal(job.cursor, 0); assert.equal(job.usageReported, false);
  run.end.resolve(native("done", { usage: { output: 1 } })); await job.done;
  assert.deepEqual((await session.executeJobs({ id: job.id })).usage, { output: 1 });
});

test("foreground cancellation waits for native settlement and returns its original cancellation result unchanged", async t => {
  const session = harness(t), caller = new AbortController(), ready = deferred();
  const original = native("native aborted", { isError: true });
  const execution = session.executeCodemode({}, caller.signal, signal => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve(original), { once: true }); ready.resolve();
  }));
  await ready.promise; caller.abort();
  assert.strictEqual(await execution, original);
  assert.equal(session.codemodeJobs.size, 0); assert.equal(session.owned.size, 0);
});

test("term/kill abort and await the native promise; stop/cont are rejected without any process-group calls", async t => {
  const session = harness(t);
  session.groups = async () => { throw new Error("must not inspect POSIX groups for script jobs"); };
  session.terminate = async () => { throw new Error("must not signal POSIX groups for script jobs"); };
  for (const request of ["term", "kill"]) {
    const ready = deferred(), original = native("cancelled by native engine", { isError: true });
    let ownedSignal;
    const receipt = await session.executeCodemode({ background: true }, undefined, signal => new Promise(resolve => {
      ownedSignal = signal; signal.addEventListener("abort", () => resolve(original), { once: true }); ready.resolve();
    }));
    await ready.promise;
    for (const signal of ["stop", "cont"]) await assert.rejects(session.executeJobs({ id: receipt.structuredContent.jobId, signal }), /support term\/kill/);
    assert.equal(ownedSignal.aborted, false);
    const cancelled = await session.executeJobs({ id: receipt.structuredContent.jobId, signal: request });
    assert.equal(ownedSignal.aborted, true); assert.equal(cancelled.structuredContent.status, "failed");
    assert.strictEqual(cancelled.structuredContent.nativeResult, original); assertNoProcessMetrics(cancelled.structuredContent);
  }
});

test("scope cancellation settles exposed and foreground scripts before returning, without deleting their retained results", async t => {
  const session = harness(t), firstReady = deferred(), secondReady = deferred();
  const original = native("scope cancellation", { isError: true });
  const executor = ready => signal => new Promise(resolve => { signal.addEventListener("abort", () => resolve(original), { once: true }); ready.resolve(); });
  const foreground = session.executeCodemode({}, undefined, executor(firstReady));
  const background = await session.executeCodemode({ background: true }, undefined, executor(secondReady));
  await Promise.all([firstReady.promise, secondReady.promise]);
  await session.cancelCodemodeJobs(); assert.strictEqual(await foreground, original);
  for (const job of session.codemodeJobs) { assert.equal(job.settled, true); assert.ok(existsSync(job.logPath)); }
  assert.strictEqual((await session.executeJobs({ id: background.structuredContent.jobId })).structuredContent.nativeResult, original);
});

test("completion cards retain native kind and real capture metadata, never invent POSIX metrics or charge usage", async t => {
  const entries = [], session = harness(t, { appendEntry(type, data) { entries.push({ type, data }); }, sendMessage() { assert.fail("must not wake model"); }, sendUserMessage() { assert.fail("must not wake model"); } });
  const cards = [];
  session.timer = (fn, ms) => { assert.equal(ms, 1500); cards.push(fn); return undefined; };
  const run = controlled(), receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  const original = native("card final", { usage: { output: 9 } }); run.end.resolve(original); await session.jobs.get(receipt.structuredContent.jobId).done;
  assert.equal(cards.length, 1); cards[0]();
  assert.equal(entries.length, 1); assert.equal(entries[0].type, "job-done");
  assert.equal(entries[0].data.kind, "codemode"); assert.equal(entries[0].data.status, "completed");
  assertNoProcessMetrics(entries[0].data); assert.equal(Object.hasOwn(entries[0].data, "usage"), false);
  assert.equal(session.jobs.get(receipt.structuredContent.jobId).usageReported, false);
  assert.deepEqual((await session.executeJobs({ id: receipt.structuredContent.jobId })).usage, { output: 9 });
});

test("native executor throws/rejections become usable retained error results, not fake process exits", async t => {
  const session = harness(t);
  for (const executor of [() => { throw new Error("sync native failure"); }, async () => { throw new Error("async native failure"); }]) {
    const result = await session.executeCodemode({}, undefined, executor);
    assert.equal(result.isError, true); assert.equal(result.details.executionError, true);
    assert.match(result.content[0].text, /native failure/);
    assertNoProcessMetrics(result.details);
    assert.equal(session.codemodeJobs.size, 0, "completed foreground failures do not pin hidden results");
  }
});

test("pre-aborted callers and invalid wait seams cannot start native execution or create a record", async t => {
  const session = harness(t), caller = new AbortController(); caller.abort();
  let calls = 0;
  await assert.rejects(session.executeCodemode({}, caller.signal, async () => { calls++; return native(); }), /cancelled/);
  await assert.rejects(session.executeCodemode({}, undefined, async () => native(), { foregroundWaitSeconds: -1 }), /wait/);
  assert.equal(calls, 0); assert.equal(session.codemodeJobs.size, 0); assert.equal(session.jobs.size, 0);
});

test("script capture failure aborts the owned signal and retains original images/result without rerunning the executor", async t => {
  const session = harness(t, undefined, { writeCapture() { throw new Error("script capture unavailable"); } });
  const original = native("native cancellation after capture failure", { isError: true }); let calls = 0;
  const receipt = await session.executeCodemode({ background: true }, undefined, (signal, update) => new Promise(resolve => {
    calls++; signal.addEventListener("abort", () => resolve(original), { once: true });
    update({ content: [{ type: "text", text: "native provided update" }] });
  }));
  const job = session.jobs.get(receipt.structuredContent.jobId); await job.done;
  const result = await session.executeJobs({ id: job.id });
  assert.equal(calls, 1); assert.equal(result.structuredContent.captureComplete, false);
  assert.equal(result.structuredContent.capturedBytes, 0); assert.equal(result.isError, true);
  assert.strictEqual(result.structuredContent.nativeResult, original); assert.strictEqual(result.content.find(block => block.type === "image"), image);
});

test("dispose reports ignored cancellation within the cleanup budget, retains state/logs, interrupts inspection waits, and can retry after late settlement", async t => {
  const session = harness(t), run = controlled(), receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  await run.ready;
  const job = session.jobs.get(receipt.structuredContent.jobId), root = session.root;
  const inspection = assert.rejects(session.executeJobs({ id: job.id, wait: 60 }), /cancelled/);
  const started = Date.now();
  await assert.rejects(session.dispose(), /did not settle after cancellation/);
  assert.ok(Date.now() - started < 4_000); await inspection;
  assert.equal(run.signal.aborted, true); assert.equal(job.settled, false);
  assert.ok(existsSync(root)); assert.ok(existsSync(job.logPath)); assert.ok(session.jobs.has(job.id)); assert.ok(session.codemodeJobs.has(job));
  run.update({ content: [{ type: "text", text: "late native update after ignored abort" }] });
  run.end.resolve(native("late settlement", { isError: true })); await job.done;
  assert.match(readFileSync(job.logPath, "utf8"), /late native update/);
  await session.dispose(); assert.equal(existsSync(root), false); assert.equal(session.codemodeJobs.size, 0); assert.equal(session.jobs.size, 0);
});

test("native call-state updates reach only the open foreground card and remain inspectable after detachment", async t => {
  const session = harness(t), run = controlled(), published = [];
  const pending = session.executeCodemode({}, undefined, run.executor, { foregroundWaitSeconds: 0.02, onUpdate: update => published.push(update) });
  await run.ready;
  const first = { content: [], details: { calls: [{ id: "root/1", name: "bash", status: "running" }] } };
  run.update(first);
  assert.deepEqual(published, [first]);
  const receipt = await pending;
  assert.strictEqual(receipt.structuredContent.nativeUpdate, first);
  assert.match(receipt.content[0].text, /bash \[running\]/);
  assert.equal(Object.hasOwn((await session.executeJobs({ id: receipt.structuredContent.jobId })).structuredContent, "nativeUpdate"), false, "receipt already delivered the snapshot");
  const late = { content: [], details: { calls: [{ id: "root/1", name: "bash", status: "ok" }] } };
  run.update(late);
  assert.deepEqual(published, [first], "closed cards receive no late updates");
  const inspected = await session.executeJobs({ id: receipt.structuredContent.jobId });
  assert.strictEqual(inspected.structuredContent.nativeUpdate, late);
  assert.match(inspected.content[0].text, /bash \[ok\]/);
  assert.strictEqual(inspected.details.nativeUpdate, late);
  assert.equal(Object.hasOwn((await session.executeJobs({ id: receipt.structuredContent.jobId })).structuredContent, "nativeUpdate"), false);
  assert.equal(inspected.structuredContent.output, "", "call-state updates are not invented stdout");
  run.end.resolve(native("done"));
  await session.jobs.get(receipt.structuredContent.jobId).done;
});

test("completed foreground scripts do not accumulate hidden result or log retention", async t => {
  const session = harness(t);
  for (let n = 0; n < 5; n++) assert.equal((await session.executeCodemode({}, undefined, async () => native(`done ${n}`))).isError, undefined);
  assert.equal(session.codemodeJobs.size, 0); assert.equal(session.jobs.size, 0);
  assert.equal(readdirSync(session.root).some(name => name.startsWith("codemode-")), false);
});

test("foreground cancellation cannot report success when the executor returns a success object after abort", async t => {
  const session = harness(t), caller = new AbortController(), ready = deferred(), original = native("completed during abort");
  const pending = session.executeCodemode({}, caller.signal, signal => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve(original), { once: true }); ready.resolve();
  }));
  await ready.promise; caller.abort();
  const result = await pending;
  assert.equal(result.isError, true); assert.equal(result.details.cancelled, true);
  assert.match(result.content[0].text, /cancelled/);
  assert.ok(result.content.includes(image)); assert.strictEqual(result.structuredContent, original.structuredContent);
  assert.equal(original.isError, undefined, "canonical native data is not rewritten");
  assert.equal(session.codemodeJobs.size, 0);
});

test("completed script inspection consumes the SDK's combined usage once without rewriting native results or progress", async t => {
  const session = harness(t), run = controlled(), own = { input: 7 }, combined = { input: 27 };
  const calls = { calls: [{ id: "root/2", name: "bash", status: "ok" }], complete: true };
  let collections = 0, base;
  const receipt = await session.executeCodemode({ background: true }, undefined, run.executor, {
    collectNativeCalls: baseUsage => { collections++; base = baseUsage; return { calls, usage: combined }; },
  });
  await run.ready;
  const progress = { content: [], details: { calls: [{ id: "root/2", name: "bash", args: "native formatting", status: "ok" }] } };
  run.update(progress);
  const original = native("native completed", { usage: own }); run.end.resolve(original);
  await session.jobs.get(receipt.structuredContent.jobId).done;
  assert.equal(collections, 0, "settlement and completion cards do not consume usage");
  const first = await session.executeJobs({ id: receipt.structuredContent.jobId });
  assert.strictEqual(first.usage, combined); assert.strictEqual(base, own); assert.equal(collections, 1);
  assert.strictEqual(first.structuredContent.nativeResult, original); assert.strictEqual(original.usage, own);
  assert.strictEqual(first.structuredContent.nativeCalls, calls); assert.strictEqual(first.structuredContent.nativeUpdate, progress);
  const second = await session.executeJobs({ id: receipt.structuredContent.jobId });
  assert.equal(second.usage, undefined); assert.equal(collections, 1); assert.strictEqual(second.structuredContent.nativeCalls, calls);
  assert.equal(Object.hasOwn(second.structuredContent, "nativeUpdate"), false);
});

test("scope transitions cache final SDK data before invalidation but charge no completion card or cancellation", async t => {
  const session = harness(t), run = controlled(), own = { input: 2 }, combined = { input: 9 };
  let valid = true, collections = 0;
  const receipt = await session.executeCodemode({ background: true }, undefined, run.executor, {
    collectNativeCalls: baseUsage => { assert.equal(valid, true); assert.strictEqual(baseUsage, own); collections++; return { usage: combined }; },
  });
  run.end.resolve(native("finished before branch move", { usage: own }));
  const job = session.jobs.get(receipt.structuredContent.jobId); await job.done;
  await session.cancelCodemodeJobs();
  assert.equal(collections, 1); assert.equal(job.usageReported, false);
  valid = false;
  const result = await session.executeJobs({ id: job.id });
  assert.strictEqual(result.usage, combined); assert.equal(collections, 1);
});

test("SDK collection failure is visible without blocking settled cancellation or losing original data", async t => {
  const session = harness(t), run = controlled(), own = { input: 3 };
  const receipt = await session.executeCodemode({ background: true }, undefined, run.executor, {
    collectNativeCalls: () => { throw new Error("SDK accounting context unavailable"); },
  });
  const original = native("canonical final", { usage: own }); run.end.resolve(original);
  const job = session.jobs.get(receipt.structuredContent.jobId); await job.done;
  await session.cancelCodemodeJobs();
  const result = await session.executeJobs({ id: job.id });
  assert.equal(result.isError, true); assert.equal(result.structuredContent.isError, true);
  assert.match(result.structuredContent.usageCollectionError, /accounting context unavailable/);
  assert.strictEqual(result.structuredContent.nativeResult, original); assert.ok(result.content.includes(image));
  assert.strictEqual(result.usage, own);
  assert.equal((await session.executeJobs({ id: job.id })).usage, undefined);
});

test("zero-text progress coalesces, listings do not consume, and concurrent non-delta polls deliver once", async t => {
  const session = harness(t), run = controlled();
  const receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  await run.ready;
  const snapshot = status => ({ content: [], details: { calls: [{ id: "root/1", name: "lookup", status }] } });
  run.update(snapshot("running"));
  const latest = snapshot("ok"); run.update(latest);
  const listing = await session.executeJobs({});
  assert.equal(Object.hasOwn(listing.structuredContent.jobs[0], "nativeUpdate"), false);
  const polls = await Promise.all([session.executeJobs({ id: receipt.structuredContent.jobId }), session.executeJobs({ id: receipt.structuredContent.jobId })]);
  assert.strictEqual(polls[0].details.nativeUpdate, latest);
  assert.strictEqual(polls[0].structuredContent.nativeUpdate, latest);
  assert.match(polls[0].content[0].text, /lookup \[ok\]/);
  assert.equal(polls[0].structuredContent.output, "");
  assert.equal(Object.hasOwn(polls[1].details, "nativeUpdate"), false);
  const next = snapshot("failed"); run.update(next);
  assert.strictEqual((await session.executeJobs({ id: receipt.structuredContent.jobId, delta: false })).structuredContent.nativeUpdate, next);
  assert.equal(Object.hasOwn((await session.executeJobs({ id: receipt.structuredContent.jobId, delta: true })).structuredContent, "nativeUpdate"), false);
  const fresh = controlled(), freshReceipt = await session.executeCodemode({ background: true }, undefined, fresh.executor);
  await fresh.ready; fresh.update(next);
  assert.strictEqual((await session.executeJobs({ id: freshReceipt.structuredContent.jobId })).structuredContent.nativeUpdate, next);
  run.end.resolve(native()); fresh.end.resolve(native());
});

test("failed filters and cancelled scans acknowledge neither text nor native progress or final media", async t => {
  const session = harness(t), run = controlled();
  const receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  await run.ready;
  const update = { content: [{ type: "text", text: "retained progress" }], details: { calls: [{ name: "lookup", status: "running" }] } };
  run.update(update);
  const job = session.jobs.get(receipt.structuredContent.jobId);
  await assert.rejects(session.executeJobs({ id: job.id, delta: true, filter: "[" }));
  assert.equal(job.cursor, 0); assert.equal(job.deliveredProgressSequence, 0);
  const caller = new AbortController();
  const aborted = session.executeJobs({ id: job.id, delta: true, filter: "retained" }, caller.signal);
  caller.abort(); await assert.rejects(aborted, /cancelled/);
  assert.equal(job.cursor, 0); assert.equal(job.deliveredProgressSequence, 0);
  const original = native("final", { usage: { output: 4 } }); run.end.resolve(original); await job.done;
  await assert.rejects(session.executeJobs({ id: job.id, delta: true, filter: "[" }));
  assert.equal(job.mediaReported, false); assert.equal(job.usageReported, false);
  const successful = await session.executeJobs({ id: job.id, delta: true });
  assert.strictEqual(successful.structuredContent.nativeUpdate, update);
  assert.match(successful.structuredContent.output, /retained progress/);
  assert.strictEqual(successful.content.find(block => block.type === "image"), image);
  assert.strictEqual(successful.usage, original.usage);
  const next = await session.executeJobs({ id: job.id });
  assert.equal(next.content.some(block => block.type === "image"), false);
  assert.strictEqual(next.structuredContent.nativeResult, original);
});

test("updates arriving during asynchronous filtered reads are delivered rather than acknowledged unseen", async t => {
  const session = harness(t), run = controlled();
  const receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  await run.ready;
  run.update({ content: [{ type: "text", text: "scan this" }], details: { calls: [{ name: "first", status: "running" }] } });
  const inspection = session.executeJobs({ id: receipt.structuredContent.jobId, filter: "scan", delta: false });
  // The serialized read starts in a microtask, then awaits the filter worker.
  await Promise.resolve();
  const latest = { content: [], details: { calls: [{ name: "latest", status: "ok" }] } };
  run.update(latest);
  const result = await inspection;
  assert.strictEqual(result.structuredContent.nativeUpdate, latest);
  assert.match(result.content[0].text, /latest \[ok\]/);
  assert.equal(Object.hasOwn((await session.executeJobs({ id: receipt.structuredContent.jobId })).structuredContent, "nativeUpdate"), false);
  run.end.resolve(native());
});

test("completion cards do not consume progress and queued cancelled reads preserve the delivery barrier", async t => {
  const cards = [], session = harness(t, { appendEntry() {} });
  session.timer = fn => { cards.push(fn); return undefined; };
  const run = controlled(), receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  await run.ready;
  const update = { content: [], details: { calls: [{ name: "lookup", status: "ok" }] } };
  run.update(update); run.end.resolve(native());
  const job = session.jobs.get(receipt.structuredContent.jobId); await job.done;
  cards[0](); assert.equal(job.deliveredProgressSequence, 0);
  const first = session.executeJobs({ id: job.id, filter: "native" });
  const caller = new AbortController();
  const queued = session.executeJobs({ id: job.id }, caller.signal);
  caller.abort(); await assert.rejects(queued, /cancelled/);
  const third = session.executeJobs({ id: job.id });
  assert.strictEqual((await first).structuredContent.nativeUpdate, update);
  assert.equal(Object.hasOwn((await third).structuredContent, "nativeUpdate"), false);
});

test("plaintext native progress remains bounded without modifying the SDK snapshot", async t => {
  const session = harness(t), run = controlled(), receipt = await session.executeCodemode({ background: true }, undefined, run.executor);
  await run.ready;
  const update = { content: [], details: { calls: Array.from({ length: 100 }, (_, n) => ({ id: `root/${n}`, name: "x".repeat(20_000), status: "running" })) } };
  run.update(update);
  const result = await session.executeJobs({ id: receipt.structuredContent.jobId });
  assert.ok(result.content[0].text.length < 12_000);
  assert.match(result.content[0].text, /Earlier calls omitted/);
  assert.strictEqual(result.structuredContent.nativeUpdate, update);
  assert.equal(update.details.calls.length, 100); assert.equal(update.details.calls[0].name.length, 20_000);
  run.end.resolve(native());
});

function adapterNative(overrides = {}) {
  return { name: "codemode", description: "native codemode description", promptGuidelines: [],
    parameters: { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "string" } } },
    execute: async () => ({ content: [{ type: "text", text: "native" }] }), ...overrides };
}
function adapterCtx() {
  const signal = new AbortController().signal;
  return { toolCallId: "root", retainToolCalls: () => ({ signal, collectUnreported: baseUsage => ({ usage: baseUsage }), release: async () => {} }) };
}

test("codemode cells are immutable, ring-buffered at ten, and cleared on dispose", async t => {
  const session = harness(t);
  assert.equal(session.saveCodemodeCell("body-a"), "cm-1");
  assert.equal(session.saveCodemodeCell("body-b"), "cm-2");
  assert.equal(session.getCodemodeCell("cm-1"), "body-a", "a later save never mutates an earlier cell");
  assert.equal(session.getCodemodeCell("cm-404"), undefined);
  for (let n = 3; n <= 12; n++) assert.equal(session.saveCodemodeCell(`body-${n}`), `cm-${n}`);
  assert.equal(session.getCodemodeCell("cm-1"), undefined, "cm-1 evicted on the 11th save");
  assert.equal(session.getCodemodeCell("cm-2"), undefined);
  assert.equal(session.getCodemodeCell("cm-3"), "body-3");
  assert.equal(session.getCodemodeCell("cm-12"), "body-12");
  assert.equal(session.codemodeCells.size, 10);
  await session.dispose();
  assert.equal(session.codemodeCells.size, 0, "dispose clears session-local cell history");
});

test("adapter failure enrichment returns the footer with the foreground result and saves the executed script", async t => {
  const session = harness(t);
  const code = "let a = 1;\ntext(nope);\ntext(a);";
  const original = { content: [{ type: "text", text: "ReferenceError: nope is not defined\n at codemode.js:3" }, image], isError: true, details: { nativeMarker: true } };
  const adapter = createCodemodeAdapter(adapterNative({ execute: async () => original }), session);
  const result = await adapter.execute("root", { code }, undefined, undefined, adapterCtx());
  assert.strictEqual(result, original);
  assert.strictEqual(result.details, original.details); assert.strictEqual(result.content[1], image);
  assert.equal(result.content.length, 3);
  assert.match(result.content[2].text, / {2}1: let a = 1;\n> 2: text\(nope\);\n {2}3: text\(a\);/);
  assert.match(result.content[2].text, /Saved failed script as cm-1 \(3 lines\)/);
  assert.match(result.content[2].text, /\/\/ @patch cm-1\nREPLACE 2:\n\+<fixed line>/);
  assert.equal(session.getCodemodeCell("cm-1"), code);
  assert.equal(session.codemodeJobs.size, 0, "a completed foreground failure pins no hidden result");
  assert.equal(readdirSync(session.root).some(name => name.startsWith("codemode-")), false);
});

test("a failing background job returns the cm-N cell and excerpt cleanly through jobs({id, wait})", async t => {
  const session = harness(t);
  const code = "text(nope);\ntext(2);";
  const original = { content: [{ type: "text", text: "ReferenceError at codemode.js:2" }], isError: true };
  const adapter = createCodemodeAdapter(adapterNative({ execute: async () => original }), session);
  const receipt = await adapter.execute("root", { code, background: true }, undefined, undefined, adapterCtx());
  assert.equal(receipt.structuredContent.kind, "codemode"); assert.equal(receipt.structuredContent.status, "running");
  const jobId = receipt.structuredContent.jobId, job = session.jobs.get(jobId);
  await job.done;
  assert.equal(job.status, "failed");
  const final = await session.executeJobs({ id: jobId, wait: 1 });
  assert.equal(final.structuredContent.status, "failed");
  assert.strictEqual(final.structuredContent.nativeResult, original);
  assert.match(final.structuredContent.nativeResult.content.at(-1).text, /> 1: text\(nope\)/);
  assert.match(final.structuredContent.nativeResult.content.at(-1).text, /Saved failed script as cm-1/);
  assert.match(final.structuredContent.output, /Saved failed script as cm-1/, "the footer is captured into the retained log");
  assert.equal(session.getCodemodeCell("cm-1"), code);
});

test("// @background composes with // @patch; a failing patched run saves a new cell without mutating the old one", async t => {
  const session = harness(t), executed = [];
  const native = adapterNative({ execute: async (_id, params) => {
    executed.push(params.code);
    return params.code.includes("text(nope)") ? { content: [{ type: "text", text: "ReferenceError at codemode.js:2" }], isError: true } : { content: [{ type: "text", text: "ok" }] };
  } });
  const adapter = createCodemodeAdapter(native, session);
  const first = await adapter.execute("root", { code: "text(nope);\ntext(2);" }, undefined, undefined, adapterCtx());
  assert.match(first.content.at(-1).text, /Saved failed script as cm-1/);
  assert.equal(session.getCodemodeCell("cm-1"), "text(nope);\ntext(2);");
  const receipt = await adapter.execute("root", { code: "// @background\n// @patch cm-1\nREPLACE 1:\n+text(fixed);" }, undefined, undefined, adapterCtx());
  const repair = session.jobs.get(receipt.structuredContent.jobId);
  await repair.done;
  assert.deepEqual(executed, [prepareQuickJsSource("text(nope);\ntext(2);").code, prepareQuickJsSource("text(fixed);\ntext(2);").code]);
  assert.equal(session.codemodeCells.size, 2, "a successful repair also mints a fresh monotonic cell");
  assert.equal(session.getCodemodeCell("cm-2"), "text(fixed);\ntext(2);");
  const second = await adapter.execute("root", { code: "// @patch cm-1\nREPLACE 2:\n+text(nope);" }, undefined, undefined, adapterCtx());
  assert.match(second.content.at(-1).text, /Saved failed script as cm-3 \(2 lines\)/);
  assert.match(second.content.at(-1).text, /> 1: text\(nope\);/);
  assert.equal(session.getCodemodeCell("cm-3"), "text(nope);\ntext(nope);");
  assert.equal(session.getCodemodeCell("cm-1"), "text(nope);\ntext(2);", "cm-1 is never mutated");
});

test("eleven failed adapter runs keep only the last ten cells", async t => {
  const session = harness(t);
  const native = adapterNative({ execute: async () => ({ content: [{ type: "text", text: "Script sandbox failed: boom at codemode.js:1" }], isError: true }) });
  const adapter = createCodemodeAdapter(native, session);
  for (let n = 1; n <= 11; n++) await adapter.execute("root", { code: `text(${n})` }, undefined, undefined, adapterCtx());
  assert.equal(session.getCodemodeCell("cm-1"), undefined, "cm-1 evicted on the 11th failure");
  assert.equal(session.getCodemodeCell("cm-11"), "text(11)");
  assert.equal(session.codemodeCells.size, 10);
  assert.equal(session.codemodeJobs.size, 0);
});
