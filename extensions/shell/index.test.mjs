import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { ShellSession } from "./shell-session.ts";
import { readFilteredLogSlice, formatLogView, MAX_FILTER_LINE_BYTES, shouldBypassLeanCtxForAuto, hasRawFailureSignals, extractFailureSummaryLines } from "./shell-output.mjs";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import jeitoShell, { __jeitoShellUi as ui } from "./index.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";


function harness(t) {
  const tools = new Map(), handlers = new Map(), entries = [];
  jeitoShell({
    registerTool(tool) { tools.set(tool.name, tool); },
    registerEntryRenderer() {},
    appendEntry(type, data) { entries.push({ type, data }); },
    on(event, handler) { handlers.set(event, handler); },
  });
  const dispose = () => handlers.get("session_shutdown")();
  t.after(dispose);
  return {
    bash: (args, signal) => tools.get("bash").execute("test", args, signal, undefined, { cwd: fakeExtensionRoot }),
    jobs: (args, signal) => tools.get("jobs").execute("test", args, signal),
    dispose, entries,
  };
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, label) {
  const deadline = Date.now() + 4_000;
  while (!condition()) { if (Date.now() >= deadline) assert.fail(label); await pause(15); }
}
function alive(pid) {
  const ps = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return ps.status === 0 && ps.stdout.trim() && !ps.stdout.trim().startsWith("Z");
}
function quote(text) { return "'" + text.replaceAll("'", "'\\''") + "'"; }
function program(name, source) {
  const path = `${fakeExtensionRoot}/${name}.mjs`;
  writeFileSync(path, source); return `${quote(process.execPath)} ${quote(path)}`;
}

test("foreground cancellation settles its process; a pre-aborted call has no side effects", async t => {
  const h = harness(t), controller = new AbortController(), pidPath = `${fakeExtensionRoot}/foreground.pid`;
  const command = program("foreground", `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const pending = h.bash({ command, raw: true, wait: 30 }, controller.signal);
  await until(() => existsSync(pidPath), "foreground process did not start");
  const pid = Number(readFileSync(pidPath));
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.equal(result.details.cancelled, true);
  assert.equal(result.details.captureComplete, true);
  await until(() => !alive(pid), "foreground process survived cancellation");
  const marker = `${fakeExtensionRoot}/preabort-marker`;
  await assert.rejects(() => h.bash({ command: `touch ${quote(marker)}`, raw: true }, controller.signal), /cancelled/);
  assert.equal(existsSync(marker), false);
});

test("aborting a job wait leaves detached work alive and preserves the delta cursor", async t => {
  const h = harness(t), controller = new AbortController(), pidPath = `${fakeExtensionRoot}/wait.pid`, releasePath = `${fakeExtensionRoot}/wait.release`;
  // Hold completion until the assertion: elapsed wall time cannot prove that
  // an inspection abort, rather than ordinary completion, ended the process.
  const command = program("wait", `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); console.log("before"); const timer = setInterval(() => { if (!fs.existsSync(${JSON.stringify(releasePath)})) return; clearInterval(timer); console.log("after"); }, 25);`);
  const started = await h.bash({ command, raw: true, background: true });
  await until(() => existsSync(pidPath), "background process did not start");
  const pending = h.jobs({ id: started.details.jobId, wait: 30, delta: true }, controller.signal);
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assert.ok(alive(Number(readFileSync(pidPath))), "poll cancellation killed the job");
  writeFileSync(releasePath, "finish");
  await until(() => h.entries.some(entry => entry.data.jobId === started.details.jobId), "cancelled wait consumed the eventual completion card");
  const result = await h.jobs({ id: started.details.jobId, wait: 3, delta: true });
  assert.equal(result.details.status, "completed");
  assert.match(result.content[0].text, /before\nafter/);
});

test("shutdown owns unexposed foreground work and never removes another instance's cells or logs", async t => {
  const a = harness(t), b = harness(t), pidPath = `${fakeExtensionRoot}/isolation.pid`;
  const command = program("isolation", `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const pending = a.bash({ command, raw: true, wait: 30 });
  await until(() => existsSync(pidPath), "unexposed command did not start");
  const retained = await b.bash({ command: "# other session\nprintf owned-by-b", raw: true });
  const clone = await b.bash({ id: `${retained.details.bodyId}:sh-copy`, action: ["clone", "show"] });
  assert.match(clone.content[0].text, /owned-by-b/);
  await a.dispose();
  const stopped = await pending;
  assert.equal(stopped.isError, true);
  await until(() => !alive(Number(readFileSync(pidPath))), "unexposed process survived shutdown");
  assert.equal(existsSync(stopped.details.logPath), false);
  assert.equal(readFileSync(retained.details.logPath, "utf8"), "owned-by-b");
  const repeated = await b.bash({ id: "sh-copy", action: ["run"], raw: true });
  assert.match(repeated.content[0].text, /owned-by-b/);
});

test("shutdown resumes and terminates stopped jobs", async t => {
  const h = harness(t), pidPath = `${fakeExtensionRoot}/stopped.pid`;
  const command = program("stopped", `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const started = await h.bash({ command, raw: true, background: true });
  await until(() => existsSync(pidPath), "stoppable process did not start");
  const pid = Number(readFileSync(pidPath));
  await h.jobs({ id: started.details.jobId, signal: "stop" });
  await until(() => spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.includes("T"), "job did not stop");
  await h.dispose();
  await until(() => !alive(pid), "stopped process survived shutdown");
  assert.equal(existsSync(started.details.logPath), false);
});

test("TERM escalation retains resistant descendant groups after the parent exits", async t => {
  const h = harness(t), pidPath = `${fakeExtensionRoot}/resistant.pid`;
  const command = program("resistant", `import fs from "node:fs"; process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000);`);
  // Bash job control puts the child in a distinct group. TERM exits its parent
  // before the child; the KILL stage must retain the original group snapshot.
  const started = await h.bash({ command: `set -m; ${command} & wait`, raw: true, background: true });
  await until(() => existsSync(pidPath), "resistant child did not start");
  const pid = Number(readFileSync(pidPath));
  await h.jobs({ id: started.details.jobId, signal: "term" });
  await until(() => !alive(pid), "resistant descendant survived escalation");
  const result = await h.jobs({ id: started.details.jobId, wait: 2 });
  assert.equal(result.details.status, "failed");
});


test("LeanCTX shell handoff remains owned after its wrapper exits before the resistant command", async t => {
  const binary = `${fakeExtensionRoot}/detached-lean-ctx`, pidPath = `${fakeExtensionRoot}/handoff.pid`;
  writeFileSync(binary, `#!${process.execPath}\nconst {spawn}=require("node:child_process"); const child=spawn(process.env.LEAN_CTX_SHELL, ["-c",process.argv[3]], {detached:true,stdio:["ignore",1,2]}); child.unref();\n`, { mode: 0o755 });
  const session = new ShellSession({ appendEntry() {} }, { ...fakeRuntime, binary });
  t.after(() => session.dispose());
  const command = program("handoff", `import fs from "node:fs"; process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const started = await session.executeBash({ command, background: true }, undefined, { cwd: fakeExtensionRoot });
  await until(() => existsSync(pidPath) && readFileSync(pidPath, "utf8").length > 0, "detached command did not start");
  const pid = Number(readFileSync(pidPath));
  t.after(() => { if (alive(pid)) try { process.kill(pid, "SIGKILL"); } catch {} });
  await session.executeJobs({ id: started.details.jobId, signal: "term" });
  await until(() => !alive(pid), "registered LeanCTX shell group survived parent exit");
  const result = await session.executeJobs({ id: started.details.jobId, wait: 2 });
  assert.equal(result.details.status, "failed");
  assert.equal(result.details.terminationRequested, "SIGTERM");
});

test("released anchor leases cannot be rediscovered or signalled during shutdown", async t => {
  const childProcess = await import("node:child_process"), { syncBuiltinESMExports } = await import("node:module");
  const { createServer } = await import("node:net");
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const record = { group: 700001, pid: 700002, token: "fixture-lease", socketPath: `${session.root}/anchor.sock` };
  const groupsPath = `${session.root}/fixture.groups`;
  writeFileSync(groupsPath, JSON.stringify(record) + "\n");
  let reconnects = 0;
  const clients = new Set();
  const server = createServer(socket => { clients.add(socket); socket.on("close", () => clients.delete(socket)); reconnects++; socket.write(JSON.stringify(record) + "\n"); });
  await new Promise(resolve => server.listen(record.socketPath, resolve));
  const socket = { destroyed: false, endCalls: [], end(text) { this.endCalls.push(text); }, destroy() { this.destroyed = true; } };
  const anchor = { record, socket };
  const job = { anchors: new Map([[record.group, anchor]]), groupsPath, token: record.token, settled: true, commandStatus: "completed", done: Promise.resolve() };
  session.owned.add(job);
  const signals = [];
  const spawnMock = t.mock.method(childProcess.default, "spawnSync", () => ({ status: 0, stdout: `${record.pid} 1 ${record.group} fixture-start\n` }));
  const killMock = t.mock.method(process, "kill", (pid, signal) => { signals.push({ pid, signal }); return true; });
  syncBuiltinESMExports();
  t.after(async () => {
    session.owned.clear();
    spawnMock.mock.restore(); killMock.mock.restore(); syncBuiltinESMExports();
    for (const client of clients) client.destroy();
    await new Promise(resolve => server.close(resolve));
    await session.dispose();
  });
  await session.reapFinishedGroups();
  assert.deepEqual(socket.endCalls, ["release\n"]);
  assert.equal(socket.destroyed, false, "release may precede socket close");
  assert.equal((await session.groups(job)).held.size, 0, "release-requested socket no longer reserves a group");
  socket.destroyed = true;
  assert.equal((await session.groups(job)).held.size, 0, "old inventory must not reacquire a released lease");
  assert.equal(reconnects, 0);
  await session.dispose();
  assert.deepEqual(signals, [], "shutdown cannot target a released lease");
});

test("revoked anchor identities do not block renewed leases or matching unanchored descendants", async t => {
  const childProcess = await import("node:child_process"), { syncBuiltinESMExports } = await import("node:module");
  const { createServer } = await import("node:net");
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const old = { group: 700011, pid: 700012, token: "fixture-renewal", socketPath: `${session.root}/old.sock` };
  const renewed = { ...old, pid: 700013, socketPath: `${session.root}/new.sock` };
  const groupsPath = `${session.root}/fixture.groups`;
  writeFileSync(groupsPath, JSON.stringify(old) + "\n");
  const socket = { destroyed: false, end() {}, destroy() { this.destroyed = true; } };
  const job = { anchors: new Map([[old.group, { record: old, socket }]]), groupsPath, token: old.token, settled: true, commandStatus: "completed", done: Promise.resolve() };
  session.owned.add(job);
  let rows = `${old.pid} 1 ${old.group} old-start\n`;
  const signals = [], clients = new Set();
  const spawnMock = t.mock.method(childProcess.default, "spawnSync", () => ({ status: 0, stdout: rows }));
  const killMock = t.mock.method(process, "kill", (pid, signal) => { signals.push({ pid, signal }); return true; });
  syncBuiltinESMExports();
  const server = createServer(client => { clients.add(client); client.on("close", () => clients.delete(client)); client.write(JSON.stringify(renewed) + "\n"); });
  await new Promise(resolve => server.listen(renewed.socketPath, resolve));
  t.after(async () => {
    session.owned.clear(); spawnMock.mock.restore(); killMock.mock.restore(); syncBuiltinESMExports();
    for (const client of clients) client.destroy();
    await new Promise(resolve => server.close(resolve)); await session.dispose();
  });
  await session.reapFinishedGroups();
  socket.destroyed = true;
  appendFileSync(groupsPath, JSON.stringify(renewed) + "\n");
  rows = `${renewed.pid} 1 ${renewed.group} renewed-start\n700014 ${renewed.group} 700015 child-start\n`;
  const discovered = await session.groups(job);
  assert.strictEqual(discovered.held.get(old.group).record.pid, renewed.pid);
  assert.equal(discovered.groups.has(700015), true);
  assert.equal(await session.terminate(job), true);
  for (const signal of ["SIGTERM", "SIGCONT", "SIGKILL"]) {
    assert.ok(signals.some(call => call.pid === -renewed.group && call.signal === signal), `active lease ${signal}`);
    assert.ok(signals.some(call => call.pid === -700015 && call.signal === signal), `matching descendant ${signal}`);
  }
});

test("escalation cannot revive a lease revoked during TERM but retains matching descendants", async t => {
  const childProcess = await import("node:child_process"), { syncBuiltinESMExports } = await import("node:module");
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const anchor = { record: { group: 700021, pid: 700022 }, socket: { destroyed: false, destroy() { this.destroyed = true; } }, released: false };
  const rows = [{ pid: 700022, parent: 1, group: 700021, identity: "anchor-start" }, { pid: 700023, parent: 1, group: 700024, identity: "child-start" }];
  const job = { settled: true, commandStatus: "completed" };
  session.groups = async () => ({ held: new Map([[700021, anchor]]), groups: new Set([700021, 700024]), rows });
  const signals = [];
  const spawnMock = t.mock.method(childProcess.default, "spawnSync", () => ({ status: 0, stdout: "700022 1 700021 anchor-start\n700023 1 700024 child-start\n" }));
  const killMock = t.mock.method(process, "kill", (pid, signal) => {
    signals.push({ pid, signal });
    if (pid === -700021 && signal === "SIGTERM") queueMicrotask(() => { anchor.released = true; });
    return true;
  });
  syncBuiltinESMExports();
  t.after(async () => { spawnMock.mock.restore(); killMock.mock.restore(); syncBuiltinESMExports(); await session.dispose(); });
  assert.equal(await session.terminate(job), true);
  assert.equal(anchor.released, true);
  assert.equal(signals.some(call => call.pid === -700021 && call.signal === "SIGKILL"), false, "matching rows do not restore revoked anchor authority");
  assert.equal(signals.some(call => call.pid === -700024 && call.signal === "SIGKILL"), true);
  signals.length = 0;
  assert.equal(await session.terminate({ settled: true, commandStatus: "completed" }), true);
  assert.equal(signals.some(call => call.pid === -700021), false, "a lease revoked before termination resumes is never signalled");
  assert.equal(signals.some(call => call.pid === -700024 && call.signal === "SIGKILL"), true);
});

test("create and clone use the same retention rule, while running scripts keep an immutable copy", async t => {
  const h = harness(t);
  const first = await h.bash({ command: "# retained cell\nsleep .05\nprintf original", raw: true });
  const inFlight = await h.bash({ id: first.details.bodyId, action: ["run"], raw: true, background: true });
  let source = first.details.bodyId;
  for (let i = 1; i <= 21; i++) {
    const target = `sh-copy${i}`;
    await h.bash({ id: `${source}:${target}`, action: ["clone"] });
    source = target;
  }
  const finished = await h.jobs({ id: inFlight.details.jobId, wait: 2 });
  assert.match(finished.content[0].text, /original/);
  const listed = await h.bash({ action: ["list"] });
  assert.equal(listed.content[0].text.split("\n").length, 20);
  await assert.rejects(() => h.bash({ id: first.details.bodyId, action: ["show"] }), /Unknown bash script/);
  const rerun = await h.bash({ id: source, action: ["run"], raw: true });
  assert.match(rerun.content[0].text, /original/);
});

test("capture failure settles as incomplete, retains only written bytes, and visibly fails", async t => {
  let writes = 0;
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime, {
    writeCapture(fd, buffer, offset, length) {
      if (++writes > 1) throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
      return writeSync(fd, buffer, offset, Math.min(length, 3));
    },
  });
  t.after(() => session.dispose());
  const result = await session.executeBash({ command: "printf abcdef; sleep 30", raw: true }, undefined, { cwd: fakeExtensionRoot });
  assert.equal(result.isError, true);
  assert.equal(result.details.captureComplete, false);
  assert.equal(result.details.capturedBytes, 3);
  assert.equal(readFileSync(result.details.logPath, "utf8"), "abc");
  assert.match(result.content[0].text, /capture incomplete.*fixture disk full/i);
  assert.match(result.content[0].text, /missing output cannot be recovered/);
  ui.resetUiDensityForTests();
  const { isError, ...interactiveResult } = result;
  const rendered = stripAnsi(ui.renderBashResult(interactiveResult, {}, semanticTheme, { state: {}, isError }).render(100).join("\n"));
  assert.match(rendered, /✗.*capture incomplete/);
});

test("interactive render context carries errors independently of export results", () => {
  ui.resetUiDensityForTests();
  for (const [render, text] of [[ui.renderBashResult, "provider-side failure"], [ui.renderJobsResult, "unknown job"]]) {
    const output = stripAnsi(render({ content: [{ type: "text", text }] }, {}, semanticTheme, { state: {}, isError: true }).render(100).join("\n"));
    assert.match(output, /✗/);
    assert.doesNotMatch(output, /✓/);
  }
});

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
const stripAnsi = text => String(text).replace(ANSI_RE, "");
const theme = { fg: (_style, text) => `\x1b[38;5;45m${text}\x1b[0m`, bold: text => `\x1b[1m${text}\x1b[22m` };
const semanticTheme = { fg: (style, text) => `\x1b[${style === "success" ? 32 : style === "error" ? 31 : 33}m${text}\x1b[0m`, bold: text => text };
const fakeExtensionRoot = mkdtempSync(`${tmpdir()}/jeito-shell-runtime-`);
const fakeRuntime = leanCtxPaths(fakeExtensionRoot);
const leanCtxInvocations = `${fakeExtensionRoot}/lean-ctx-invocations.log`;
mkdirSync(fakeRuntime.root, { recursive: true });
writeFileSync(fakeRuntime.binary, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "lean-ctx ${LEAN_CTX_VERSION}"; exit 0; fi\nif [ "$1" = "-c" ]; then [ ! -f /dev/fd/1 ] || { echo "LeanCTX stdout must not be a regular file" >&2; exit 9; }; printf '%s\\n' "$2" >> "$LEAN_CTX_TEST_INVOCATIONS"; exec /bin/bash -c "$2"; fi\nexit 2\n`);
chmodSync(fakeRuntime.binary, 0o755);
const fakeBinaryHash = createHash("sha256").update(readFileSync(fakeRuntime.binary)).digest("hex");
writeFileSync(fakeRuntime.ready, `${JSON.stringify({ version: LEAN_CTX_VERSION, target: leanCtxTarget(), binarySha256: fakeBinaryHash })}\n`);
setLeanCtxRuntimeRootForTests(fakeExtensionRoot);
process.env.LEAN_CTX_TEST_INVOCATIONS = leanCtxInvocations;
after(() => { delete process.env.LEAN_CTX_TEST_INVOCATIONS; rmSync(fakeExtensionRoot, { recursive: true, force: true }); });

test("output counters use command output lines", () => {
  assert.equal(ui.countOutputLines("one\ntwo\nthree\n"), 3);
  assert.equal(ui.bashOutputLineCount("bash | one\ntwo\nthree"), 3);
  assert.equal(ui.bashOutputLineCount("sh-1 | EXIT 1\none\ntwo"), 2);
  assert.equal(ui.jobsOutputLineCount("job-1 [completed] 2s — sh-1\n\none\ntwo\nthree"), 3);
});

test("commands use LeanCTX compression by default and raw bypasses it", async () => {
  const tools = [];
  const handlers = new Map();
  jeitoShell({ registerTool(tool) { tools.push(tool); }, registerEntryRenderer() {}, on(event, handler) { handlers.set(event, handler); } });
  const bash = tools.find(tool => tool.name === "bash");
  const compressed = await bash.execute("test", { command: "printf compressed" }, undefined, undefined, { cwd: process.cwd() });
  assert.equal(compressed.details.compressed, true);
  assert.equal(compressed.content[0].text, "bash | compressed");
  assert.equal(compressed.details.truncated, false);
  const callsAfterCompressed = readFileSync(leanCtxInvocations, "utf8").trim().split("\n").length;
  const invocation = readFileSync(leanCtxInvocations, "utf8");
  assert.match(invocation, /printf compressed/);
  assert.doesNotMatch(invocation, /\/bin\/bash/);
  const raw = await bash.execute("test", { command: "printf raw", raw: true }, undefined, undefined, { cwd: process.cwd() });
  assert.equal(raw.details.compressed, false);
  assert.equal(raw.content[0].text, "bash | raw");
  assert.equal(raw.details.truncated, false);
  assert.equal(readFileSync(leanCtxInvocations, "utf8").trim().split("\n").length, callsAfterCompressed);
  await handlers.get("session_shutdown")?.();
});

test("oversized foreground output is bounded and recoverable from the exact session log", async () => {
  const tools = [];
  const handlers = new Map();
  jeitoShell({ registerTool(tool) { tools.push(tool); }, registerEntryRenderer() {}, on(event, handler) { handlers.set(event, handler); } });
  const bash = tools.find(tool => tool.name === "bash");
  const result = await bash.execute(
    "test",
    { command: `node -e 'process.stdout.write("HEAD\\n" + "x".repeat(9_000) + "\\nMIDDLE\\n" + "y".repeat(9_000) + "\\nTAIL\\n")'`, raw: true },
    undefined,
    undefined,
    { cwd: process.cwd() },
  );

  const text = result.content[0].text;
  const exact = readFileSync(result.details.logPath, "utf8");
  assert.match(text, /^bash \| \[Output preview:/);
  assert.match(text, /Full captured session log:/);
  assert.match(text, /before making claims that depend on omitted output/);
  assert.doesNotMatch(text, /HEAD/);
  assert.match(text, /MIDDLE/);
  assert.match(text, /TAIL/);
  assert.equal(result.details.truncated, true);
  assert.equal(result.details.outputBytes, Buffer.byteLength(exact));
  assert.ok(result.details.shownBytes <= 16_000);
  assert.equal(result.details.omittedBytes, result.details.snapshotStart);
  assert.equal(result.details.shownBytes, result.details.outputBytes - result.details.snapshotStart);
  assert.match(exact, /^HEAD\n/);
  assert.match(exact, /\nMIDDLE\n/);
  assert.match(exact, /\nTAIL\n$/);
  assert.equal(result.details.outputLines, 5);

  const failed = await bash.execute(
    "test",
    { command: `node -e 'process.stdout.write("FAILHEAD\\n" + "e".repeat(20_000)); process.exit(7)'`, raw: true },
    undefined,
    undefined,
    { cwd: process.cwd() },
  );
  assert.equal(failed.isError, true);
  assert.equal(failed.details.exitCode, 7);
  assert.match(failed.content[0].text, /^bash \| EXIT 7\n\[Output preview:/);
  assert.doesNotMatch(failed.content[0].text, /FAILHEAD/);
  assert.match(readFileSync(failed.details.logPath, "utf8"), /^FAILHEAD\n/);
  await handlers.get("session_shutdown")?.();
});

test("startup fails closed when the contained LeanCTX runtime is missing", () => {
  const missingRoot = mkdtempSync(`${tmpdir()}/jeito-shell-missing-runtime-`);
  try {
    setLeanCtxRuntimeRootForTests(missingRoot);
    assert.throws(() => jeitoShell({ registerTool() {}, on() {} }), /LeanCTX runtime is missing/);
  } finally {
    setLeanCtxRuntimeRootForTests(fakeExtensionRoot);
    rmSync(missingRoot, { recursive: true, force: true });
  }
});

test("bash/jobs share the four visual densities and join call with result", () => {
  const args = { command: "printf many" };
  const output = Array.from({ length: 80 }, (_, i) => `row ${i + 1}`).join("\n");
  const result = { content: [{ type: "text", text: `bash | ${output}` }] };
  const ctx = { state: {}, expanded: false };
  const renderBash = () => {
    const call = ui.renderBashCall(args, theme, ctx);
    ui.renderBashResult(result, { expanded: false }, theme, ctx).render(100);
    return call.render(100);
  };

  ui.resetUiDensityForTests();
  const ultra = renderBash();
  assert.equal(ultra.length, 1, "call and result must become one compact status line");
  assert.match(stripAnsi(ultra[0]), /^✓ bash /);
  assert.match(ultra.join("\n"), /\x1b\[/);

  ui.cycleDensity();
  const condensed = renderBash();
  assert.ok(condensed.length >= 3 && condensed.length <= 8);
  assert.match(stripAnsi(condensed[0]), /^╭── /);
  assert.match(stripAnsi(condensed.at(-1)), /^╰── /);

  const stillCondensed = renderBash();
  assert.equal(stillCondensed.length, condensed.length, "host expansion must not advance jeito density");

  ui.cycleDensity();
  const normal = renderBash();
  assert.ok(normal.length > condensed.length && normal.length <= 30);

  ui.cycleDensity();
  const extended = renderBash();
  assert.ok(extended.length > normal.length && extended.length <= 120);

  ui.cycleDensity();
  assert.equal(renderBash().length, 1, "the fourth cycle returns to ultra");
});
test("bash result renders structured cell header, script gutter, divider, and output", () => {
  ui.resetUiDensityForTests();
  ui.cycleDensity(); // normal to show body (ultra is footer-only; extended identical for short output)
  const text = "sh-2 created (5 lines) — fetch and scan\n1| for base in /a /b; do\n2| done\n\nsh-2 | FOUND: /a\nerror: boom\nwarning: deprecated";
  const result = { content: [{ type: "text", text }] };
  const ctx = { state: {}, expanded: false };
  const out = [...ui.renderBashResult(result, { expanded: false }, theme, ctx).render(100)];
  const plain = stripAnsi(out.join("\n"));
  // Cell header restyled to dot-separated, script lines use │ gutter, divider present.
  assert.match(plain, /sh-2 created · 5 lines · fetch and scan/);
  assert.match(plain, /1 │ for base/);
  assert.match(plain, /─/);
  // Output body follows the divider; raw "sh-2 | " prefix is dropped from the body.
  const div = plain.indexOf("──");
  const after = plain.slice(div);
  assert.match(after, /FOUND: \/a/);
  assert.doesNotMatch(after, /sh-2 \| FOUND/);
  // Footer still carries exit status from the raw text (bashLabel reads original).
  assert.match(plain, /✓ created/);
});

test("shell renderers fit narrow terminals with emoji, ANSI, tabs, and wide text", () => {
  const output = "FAIL [jeito setup builds one efficient comprehensive advisor snapshot] /⭐ Recommendation without snapshot is invalid\n\t警告 👩‍💻 ⚠️";
  for (const width of [1, 8, 20, 40, 83]) {
    ui.resetUiDensityForTests();
    ui.cycleDensity(); // need body for width checks
    const ctx = { state: {}, expanded: false, width };
    const components = [
      ui.renderBashCall({ command: output }, theme, ctx),
      ui.renderBashResult({ content: [{ type: "text", text: `bash | ${output}` }], isError: true }, { expanded: false, width }, theme, ctx),
      ui.renderJobsCall({ id: "job-1", filter: output }, theme, ctx),
      ui.renderJobsResult({ content: [{ type: "text", text: `job-1 [failed] 1s — sh-1\n\n${output}` }], isError: true }, { expanded: false, width }, theme, ctx),
      ui.renderJobDoneEntry({ data: { jobId: "job-1", bodyId: "sh-1", status: "failed", elapsed: "1s", outputLines: 2, exitCode: 1, preview: output } }, { expanded: false }, theme),
    ];
    for (const component of components) {
      for (const line of component.render(width)) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${JSON.stringify(line)}`);
    }
  }
});
test("bash footer distinguishes background, timeout, success, and error states via details", () => {
  ui.resetUiDensityForTests();
  ui.cycleDensity(); // normal so bashLabel/footer is visible (ultra is footer-only)
  const render = result => stripAnsi(ui.renderBashResult(result, { expanded: false }, theme, { state: {}, expanded: false }).render(100).join("\n"));
  // 1. intentional background: jobId present, no exitCode, no backgrounded
  assert.match(render({ content: [{ type: "text", text: "sh-3 → job-1 running" }], details: { bodyId: "sh-3", jobId: "job-1", logPath: "x" } }), /… sh-3 → job-1 background/);
  // 2. timed out: backgrounded === true (has partial output)
  assert.match(render({ content: [{ type: "text", text: "sh-3 → job-1 running\n\nbuilding" }], details: { bodyId: "sh-3", jobId: "job-1", logPath: "x", backgrounded: true } }), /… sh-3 → job-1 timed out/);
  // 3. ended good: exitCode 0
  assert.match(render({ content: [{ type: "text", text: "sh-2 | ok" }], details: { bodyId: "sh-2", exitCode: 0, logPath: "x", outputLines: 1 } }), /✓ sh-2 exit 0/);
  // 4. ended error: exitCode != 0 + isError
  assert.match(render({ content: [{ type: "text", text: "sh-2 | EXIT 1\nboom" }], details: { bodyId: "sh-2", exitCode: 1, logPath: "x", outputLines: 1 }, isError: true }), /✗ sh-2 exit 1/);
  // background and timeout must NOT share the same label
  const bg = render({ content: [{ type: "text", text: "sh-3 → job-1 running" }], details: { bodyId: "sh-3", jobId: "job-1", logPath: "x" } });
  assert.doesNotMatch(bg, /timed out/);
  const successBorder = ui.renderBashResult({ content: [{ type: "text", text: "bash | ok" }], details: { exitCode: 0, outputLines: 1 } }, { expanded: false }, semanticTheme, { expanded: false }).render(100).join("\n");
  const errorBorder = ui.renderBashResult({ content: [{ type: "text", text: "bash | EXIT 1\nboom" }], details: { exitCode: 1, outputLines: 1 }, isError: true }, { expanded: false }, semanticTheme, { expanded: false }).render(100).join("\n");
  const jobsErrorBorder = ui.renderJobsResult({ content: [{ type: "text", text: "invalid" }], isError: true }, { expanded: false }, semanticTheme, { expanded: false }).render(100).join("\n");
  const jobsSuccessBorder = ui.renderJobsResult({ content: [{ type: "text", text: "job-1 [completed] 2s — sh-1\n\nok" }] }, { expanded: false }, semanticTheme, { expanded: false }).render(100).join("\n");
  const failedEntryBorder = ui.renderJobDoneEntry({ data: { jobId: "job-2", bodyId: "bash", status: "failed", elapsed: "3s", outputLines: 2, exitCode: 1, preview: "boom" } }, { expanded: false }, semanticTheme).render(100).join("\n");
  assert.match(jobsSuccessBorder, /\x1b\[32m[│╰]/);
  assert.match(errorBorder, /\x1b\[31m[│╰]/);
  assert.match(jobsErrorBorder, /\x1b\[31m[│╰]/);
  assert.match(failedEntryBorder, /\x1b\[31m[╭│╰]/);
  assert.match(failedEntryBorder, /Inspect: jobs/);
});

test("registers the public tools and completion renderer", async () => {
  const tools = [];
  const events = [];
  const handlers = new Map();
  const renderers = [];
  jeitoShell({
    registerTool(tool) { tools.push(tool); },
    registerEntryRenderer(type) { renderers.push(type); },
    on(event, handler) { events.push(event); handlers.set(event, handler); },
  });
  assert.deepEqual(tools.map(tool => tool.name), ["bash", "jobs", "__jeito_rt"]);
  assert.equal(tools[2].exposure, "deferred");
  assert.equal(tools[2].defaultActive, false);
  assert.deepEqual(renderers, ["job-done"]);
  assert.equal("edits" in tools[0].parameters.properties, false);
  assert.equal("raw" in tools[0].parameters.properties, true);
  assert.equal("lines" in tools[1].parameters.properties, true);
  assert.deepEqual(events, ["before_agent_start", "tool_call", "tool_result", "message_end", "session_before_switch", "session_before_fork", "session_before_tree", "session_start", "session_shutdown"]);
  await handlers.get("session_shutdown")();
});

test("background completion is a durable aligned entry and never triggers another agent turn", async () => {
  const tools = [];
  const handlers = new Map();
  const renderers = new Map();
  const entries = [];
  let syntheticMessages = 0;
  jeitoShell({
    registerTool(tool) { tools.push(tool); },
    registerEntryRenderer(type, renderer) { renderers.set(type, renderer); },
    appendEntry(type, data) { entries.push({ type, data }); },
    on(event, handler) { handlers.set(event, handler); },
    sendMessage() { syntheticMessages++; },
  });

  const result = await tools.find(tool => tool.name === "bash").execute(
    "test",
    { command: "printf done", background: true },
    undefined,
    undefined,
    { cwd: process.cwd() },
  );
  const { jobId, logPath } = result.details;
  await new Promise(resolve => setTimeout(resolve, 1700));

  assert.equal(syntheticMessages, 0);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, "job-done");
  assert.equal(entries[0].data.jobId, jobId);
  assert.equal(entries[0].data.compressed, true);
  ui.resetUiDensityForTests();
  ui.cycleDensity();
  const rendered = renderers.get("job-done")({ data: entries[0].data }, { expanded: false }, semanticTheme).render(100).join("\n");
  const plain = stripAnsi(rendered);
  assert.doesNotMatch(plain, /\[job-done\]/);
  assert.match(plain, new RegExp(`${jobId} completed`));
  assert.match(plain, /1 output line/);
  assert.match(plain, /done/);
  assert.doesNotMatch(plain, /no action required/i, "completion evidence is more useful than filler");
  assert.match(rendered, /\x1b\[32m[╭│╰]/);

  await assert.rejects(() => tools.find(tool => tool.name === "jobs").execute("test", { id: jobId, filter: "[" }), /Invalid jobs filter regex/);
  await assert.rejects(() => tools.find(tool => tool.name === "jobs").execute("test", { id: jobId, lines: 0 }), /lines must be a positive integer/);
  await assert.rejects(() => tools.find(tool => tool.name === "jobs").execute("test", { id: jobId, lines: 1.5 }), /lines must be a positive integer/);
  await assert.rejects(() => tools.find(tool => tool.name === "jobs").execute("test", { lines: 1 }), /lines requires a job id/);
  assert.equal(existsSync(logPath), true);
  await handlers.get("session_shutdown")?.();
  assert.equal(existsSync(logPath), false);
});

test("timed-out and background delta previews stay bounded and recoverable", async () => {
  const tools = [];
  const handlers = new Map();
  jeitoShell({ registerTool(tool) { tools.push(tool); }, registerEntryRenderer() {}, on(event, handler) { handlers.set(event, handler); } });
  const bash = tools.find(tool => tool.name === "bash");
  const jobs = tools.find(tool => tool.name === "jobs");
  const timed = await bash.execute(
    "test",
    { command: `node -e 'process.stdout.write("t".repeat(20_000)); setTimeout(() => {}, 5_000)'`, raw: true, wait: 0.15 },
    undefined,
    undefined,
    { cwd: process.cwd() },
  );
  assert.equal(timed.details.backgrounded, true);
  assert.match(timed.content[0].text, /running/);
  await until(() => readFileSync(timed.details.logPath).length >= 20_000, "soft-wait output did not arrive");
  const timedOutput = await jobs.execute("test", { id: timed.details.jobId, wait: 0 });
  assert.match(timedOutput.content[0].text, /\[Output preview:/);
  assert.match(timedOutput.content[0].text, /Full captured session log:/);
  await jobs.execute("test", { id: timed.details.jobId, signal: "term" });
  await jobs.execute("test", { id: timed.details.jobId, wait: 1 });
  const started = await bash.execute(
    "test",
    { command: `node -e 'process.stdout.write("HEAD\\n" + "d".repeat(20_000)); setTimeout(() => process.stdout.write("\\nLATE\\n"), 800)'`, raw: true, background: true },
    undefined,
    undefined,
    { cwd: process.cwd() },
  );

  for (let attempt = 0; attempt < 20; attempt++) {
    if (existsSync(started.details.logPath) && readFileSync(started.details.logPath).length >= 20_005) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const first = await jobs.execute("test", { id: started.details.jobId, delta: true, wait: 0 });
  assert.match(first.content[0].text, /\[Delta preview:/);
  assert.match(first.content[0].text, /Cursor advanced to byte \d+/);
  assert.match(first.content[0].text, /Full captured session log:/);
  assert.doesNotMatch(first.content[0].text, /HEAD/);
  assert.equal(first.details.truncated, true);

  const second = await jobs.execute("test", { id: started.details.jobId, wait: 2, delta: true });
  assert.match(second.content[0].text, /\nLATE\n/);
  assert.doesNotMatch(second.content[0].text, /Delta preview/);
  assert.equal(second.details.truncated, false);

  unlinkSync(started.details.logPath);
  await assert.rejects(() => jobs.execute("test", { id: started.details.jobId }), /Unable to read shell output log .*jeito-shell-/);
  await handlers.get("session_shutdown")?.();
});

test("jobs filters scan the complete snapshot and bound only matching output", async () => {
  const tools = [];
  const handlers = new Map();
  jeitoShell({ registerTool(tool) { tools.push(tool); }, registerEntryRenderer() {}, on(event, handler) { handlers.set(event, handler); } });
  const bash = tools.find(tool => tool.name === "bash");
  const jobs = tools.find(tool => tool.name === "jobs");
  const started = await bash.execute(
    "test",
    { command: `node -e 'const rows = Array.from({length: 2_200}, (_, i) => "MATCH-" + String(i).padStart(4, "0")).join("\\n"); process.stdout.write("MATCH-EARLY\\n" + "n".repeat(20_000) + "\\n" + rows + "\\nMATCH-LATE\\n")'`, raw: true, background: true },
    undefined,
    undefined,
    { cwd: process.cwd() },
  );

  const early = await jobs.execute("test", { id: started.details.jobId, wait: 2, filter: "MATCH-EARLY" });
  assert.match(early.content[0].text, /MATCH-EARLY/);
  assert.doesNotMatch(early.content[0].text, /Output preview/);
  const all = await jobs.execute("test", { id: started.details.jobId, filter: "MATCH" });
  assert.match(all.content[0].text, /\[Filtered output preview:/);
  assert.match(all.content[0].text, /complete unfiltered captured log/);
  assert.match(all.content[0].text, /MATCH-LATE/);
  assert.doesNotMatch(all.content[0].text, /MATCH-EARLY/);
  assert.ok(all.details.matchedBytes > 16_000);
  assert.ok(all.details.omittedBytes > 0);
  assert.match(readFileSync(started.details.logPath, "utf8"), /MATCH-EARLY\nn{100}/);
  const finalTwo = await jobs.execute("test", { id: started.details.jobId, filter: "MATCH", lines: 2 });
  assert.match(finalTwo.content[0].text, /\[Filtered line-tail preview:/);
  assert.match(finalTwo.content[0].text, /final 2 lines/);
  assert.match(finalTwo.content[0].text, /MATCH-2199\nMATCH-LATE/);
  assert.doesNotMatch(finalTwo.content[0].text, /MATCH-2198/);
  assert.equal(finalTwo.details.requestedLines, 2);
  assert.equal(finalTwo.details.shownLines, 2);
  const unfilteredFinalTwo = await jobs.execute("test", { id: started.details.jobId, lines: 2 });
  assert.match(unfilteredFinalTwo.content[0].text, /\[Line-tail preview:/);
  assert.match(unfilteredFinalTwo.content[0].text, /MATCH-2199\nMATCH-LATE/);
  assert.doesNotMatch(unfilteredFinalTwo.content[0].text, /MATCH-2198/);
  await handlers.get("session_shutdown")?.();
});

test("bounded log tails start on a complete UTF-8 code point", () => {
  const path = `${fakeExtensionRoot}/utf8.log`;
  try {
    writeFileSync(path, Buffer.from(`HEAD${"🙂".repeat(5_000)}Z`));
    const view = ui.readLogSlice(path, 0, 16_000);
    assert.equal(view.text.startsWith("🙂"), true);
    assert.doesNotMatch(view.text, /�/);
    assert.equal(Buffer.byteLength(view.text), view.shownBytes);
    assert.ok(view.shownBytes <= 16_000);
    assert.ok(view.omittedBytes > 4_001);
  } finally { try { unlinkSync(path); } catch {} }
});
test("delta reads advance by real log bytes after a truncated window", () => {
  const path = `${fakeExtensionRoot}/delta.log`;
  try {
    writeFileSync(path, "a".repeat(20_000));
    const first = ui.readLogSlice(path, 0, 16_000);
    assert.equal(first.size, 20_000);
    assert.equal(first.omitted, 4_000);
    appendFileSync(path, "MARK");
    const second = ui.readLogSlice(path, first.size, 16_000);
    assert.equal(second.text, "MARK");
    assert.equal(second.omitted, 0);
  } finally { try { unlinkSync(path); } catch {} }
});

test("a completed parent retains redirected descendants until disposal, in raw and LeanCTX modes", async t => {
  for (const raw of [true, false]) {
    const binary = `${fakeExtensionRoot}/completed-parent-lean-ctx`;
    writeFileSync(binary, `#!${process.execPath}\nconst {spawn}=require("node:child_process"); const child=spawn(process.env.LEAN_CTX_SHELL, ["-c",process.argv[3]], {detached:true,stdio:["ignore",1,2]}); child.on("exit", code => process.exit(code ?? 1));\n`, { mode: 0o755 });
    const session = new ShellSession({ appendEntry() {} }, { ...fakeRuntime, binary });
    t.after(() => session.dispose());
    const pidPath = `${fakeExtensionRoot}/redirected-${raw}.pid`;
    const command = program(`redirected-${raw}`, `import fs from "node:fs"; import {spawn} from "node:child_process"; const child=spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio:"ignore"}); fs.writeFileSync(${JSON.stringify(pidPath)}, String(child.pid)); child.unref();`);
    const result = await session.executeBash({ command, raw }, undefined, { cwd: fakeExtensionRoot });
    assert.equal(result.details.exitCode, 0, "logical parent must complete before teardown starts");
    const pid = Number(readFileSync(pidPath));
    assert.ok(alive(pid), "fixture descendant must survive its parent");
    assert.equal(result.details.retainedDescendants, true);
    assert.ok(result.details.jobId, "a completed foreground parent must expose control of surviving work");
    ui.resetUiDensityForTests();
    const card = stripAnsi(ui.renderBashResult(result, {}, semanticTheme, { state: {} }).render(120).join("\n"));
    assert.match(card, /descendants retained/);
    assert.doesNotMatch(card, /✓/);
    await session.executeJobs({ id: result.details.jobId, signal: "stop" });
    await until(() => spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.includes("T"), "surviving group did not stop");
    await session.dispose();
    await until(() => !alive(pid), "redirected descendant survived disposal of its completed parent");
  }
});

test("ordinary completed commands release every anchor without waiting for session shutdown", async t => {
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(() => session.dispose());
  for (let i = 0; i < 3; i++) {
    const result = await session.executeBash({ command: "printf done", raw: true }, undefined, { cwd: fakeExtensionRoot });
    assert.equal(result.content[0].text, "bash | done");
  }
  await until(() => {
    const rows = spawnSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" }).stdout;
    return !rows.split("\n").some(line => line.includes("process-anchor.mjs") && line.includes(session.root));
  }, "completed commands retained idle anchors");
});

test("delta cursors defer an incomplete trailing UTF-8 character for both ordinary and filtered reads", async () => {
  const path = `${fakeExtensionRoot}/partial-utf8.log`, bytes = Buffer.from("🙂X");
  for (const read of [(path, start) => ui.readLogSlice(path, start), (path, start) => readFilteredLogSlice(path, ".", start)]) {
    writeFileSync(path, bytes.subarray(0, 2));
    const first = await read(path, 0);
    assert.equal(first.text, "");
    assert.equal(first.outputBytes, 2);
    assert.equal(first.snapshotEnd, 0);
    assert.equal(first.pendingUtf8Bytes, 2);
    appendFileSync(path, bytes.subarray(2));
    const second = await read(path, first.snapshotEnd);
    assert.equal(second.text, "🙂X");
    assert.equal(second.snapshotEnd, bytes.length);
    assert.equal(second.pendingUtf8Bytes, 0);
    assert.doesNotMatch(second.text, /�/);
  }
});

test("completion-card write failure stays inspectable through jobs without an uncaught timer error", async t => {
  let attempted;
  const observed = new Promise(resolve => { attempted = resolve; });
  const session = new ShellSession({ appendEntry() { attempted(); throw new Error("fixture session write failed"); } }, fakeRuntime);
  t.after(() => session.dispose());
  const started = await session.executeBash({ command: "printf retained", raw: true, background: true }, undefined, { cwd: fakeExtensionRoot });
  const job = session.jobs.get(started.details.jobId);
  await job.done;
  await assert.rejects(() => session.executeJobs({ id: job.id, filter: "[" }), /Invalid jobs filter regex/);
  assert.equal(job.notified, false, "a failed completed-job read cannot consume its completion");
  await observed;
  const result = await session.executeJobs({ id: started.details.jobId });
  assert.equal(result.details.completionError, "fixture session write failed");
  assert.match(result.content[0].text, /Completion card could not be saved/);
  assert.equal(readFileSync(result.details.logPath, "utf8"), "retained");
});

test("launcher publishes group ownership before user code and record-write failure exits without readiness", async t => {
  const session = new ShellSession({}, fakeRuntime);
  t.after(() => session.dispose());
  const command = program("inventory-ready", `import fs from "node:fs"; const entries=fs.readFileSync(process.env.JEITO_SHELL_GROUPS,"utf8").trim().split("\\n").map(JSON.parse); if(!entries.some(entry => entry.token===process.env.JEITO_SHELL_TOKEN)) process.exit(91); console.log("inventory ready");`);
  const result = await session.executeBash({ command, raw: true }, undefined, { cwd: fakeExtensionRoot });
  assert.equal(result.details.exitCode, 0);
  assert.match(result.content[0].text, /inventory ready/);
  const recordDirectory = `${fakeExtensionRoot}/invalid-anchor-record`;
  mkdirSync(recordDirectory);
  const failed = spawnSync(process.execPath, [new URL("./process-anchor.mjs", import.meta.url).pathname, recordDirectory, String(process.pid), "fixture-token"], {
    env: { ...process.env, JEITO_SHELL_OWNER_PID: String(process.pid) }, encoding: "utf8", timeout: 2_000,
  });
  assert.equal(failed.status, 125);
  assert.equal(existsSync(`${recordDirectory}.${process.pid}.sock.ready`), false);
  assert.equal(existsSync(`${recordDirectory}.${process.pid}.sock`), false);
});


test("failed group cleanup retains ownership and logs, and a later disposal retries safely", async t => {
  const session = new ShellSession({}, fakeRuntime);
  const originalKill = process.kill;
  t.after(async () => { process.kill = originalKill; await session.dispose(); });
  const pidPath = `${fakeExtensionRoot}/cleanup-retry.pid`;
  const result = await session.executeBash({ command: `sleep 30 </dev/null >/dev/null 2>&1 & printf '%s' "$!" > ${quote(pidPath)}`, raw: true }, undefined, { cwd: fakeExtensionRoot });
  const pid = Number(readFileSync(pidPath, "utf8"));
  t.after(() => { if (alive(pid)) try { originalKill.call(process, pid, "SIGKILL"); } catch {} });
  const job = session.jobs.get(result.details.jobId);
  const groups = new Set([...job.anchors.keys()]);
  assert.equal(result.details.exitCode, 0);
  assert.equal(result.details.retainedDescendants, true);
  assert.ok(groups.size > 0);
  process.kill = function(target, signal) {
    if (target < 0 && groups.has(-target) && signal !== 0) throw Object.assign(new Error("fixture permission denied"), { code: "EPERM" });
    return originalKill.call(process, target, signal);
  };
  const failedKill = await session.executeJobs({ id: job.id, signal: "kill" });
  assert.equal(failedKill.isError, true);
  assert.ok([...job.anchors.values()].every(anchor => !anchor.socket.destroyed), "failed explicit kill must retain authenticated anchors");
  await assert.rejects(() => session.dispose(), /Unable to stop owned Shell process; retained files.*fixture permission denied/);
  assert.ok(alive(pid), "failure fixture must still own a live descendant");
  assert.equal(existsSync(result.details.logPath), true);
  assert.equal(session.owned.has(job), true);
  assert.equal(job.anchorsReleased, false);
  assert.equal(job.retainedDescendants, true);
  assert.equal(job.termination, undefined, "failed termination must permit retry");
  assert.equal(session.disposal, undefined, "failed disposal must permit retry");
  await assert.rejects(() => session.executeBash({ command: "true", raw: true }, undefined, { cwd: fakeExtensionRoot }), /shut down/);
  process.kill = originalKill;
  await session.dispose();
  await until(() => !alive(pid), "cleanup retry left its descendant alive");
  assert.equal(existsSync(session.root), false);
  assert.equal(session.owned.size, 0);
  await session.dispose();
});

test("filtered deltas defer unfinished lines, flush settled output and advance over explicitly unscanned long lines", async t => {
  const session = new ShellSession({}, fakeRuntime);
  t.after(() => session.dispose());
  const release = `${fakeExtensionRoot}/filtered-release`;
  const command = program("filtered-pieces", `import fs from "node:fs"; process.stdout.write("ER"); const timer=setInterval(() => { if(fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.stdout.write("ROR: split line\\nERROR final line"); } }, 10);`);
  const started = await session.executeBash({ command, raw: true, background: true }, undefined, { cwd: fakeExtensionRoot });
  await until(() => readFileSync(started.details.logPath, "utf8") === "ER", "first partial line did not arrive");
  const first = await session.executeJobs({ id: started.details.jobId, delta: true, filter: "ERROR" });
  assert.equal(first.details.snapshotEnd, 0);
  assert.equal(first.details.outputBytes, 2);
  assert.equal(first.details.pendingLineBytes, 2);
  assert.match(first.content[0].text, /unfinished filtered line deferred/);
  assert.equal(session.jobs.get(started.details.jobId).notified, false, "running poll cannot consume future completion");
  writeFileSync(release, "go");
  const final = await session.executeJobs({ id: started.details.jobId, wait: 2, delta: true, filter: "ERROR" });
  assert.equal(final.details.status, "completed");
  assert.match(final.content[0].text, /ERROR: split line\nERROR final line/);
  assert.equal(final.details.pendingLineBytes, 0);
  assert.equal(final.details.snapshotEnd, final.details.outputBytes);

  const log = `${fakeExtensionRoot}/oversized-filter.log`, emoji = Buffer.from("🙂");
  writeFileSync(log, Buffer.concat([Buffer.from("x".repeat(MAX_FILTER_LINE_BYTES + 1)), emoji.subarray(0, 2)]));
  const oversized = await readFilteredLogSlice(log, "MATCH", 0, undefined, { complete: false });
  assert.equal(oversized.snapshotEnd, MAX_FILTER_LINE_BYTES + 1, "oversized unfinished input must make cursor progress");
  assert.equal(oversized.pendingUtf8Bytes, 2);
  assert.equal(oversized.filterUnscannedBytes, MAX_FILTER_LINE_BYTES + 1);
  assert.equal(oversized.matchedBytes, 0);
  assert.equal(oversized.omittedBytes, oversized.filterUnscannedBytes);
  assert.match(formatLogView(oversized, log, { delta: true, filter: "MATCH" }), /Filter coverage incomplete.*not matched/);
  appendFileSync(log, Buffer.concat([emoji.subarray(2), Buffer.from("MATCH-hidden\nMATCH-next\nMATCH-final")]));
  const resumed = await readFilteredLogSlice(log, "MATCH", oversized.snapshotEnd, undefined, { complete: false });
  assert.equal(resumed.text, "MATCH-next");
  assert.ok(resumed.filterUnscannedBytes > 0, "continuation of the skipped line must remain explicitly unscanned");
  assert.equal(resumed.pendingLineBytes, Buffer.byteLength("MATCH-final"));
  assert.doesNotMatch(resumed.text, /hidden/);
  const settled = await readFilteredLogSlice(log, "MATCH", resumed.snapshotEnd, undefined, { complete: true });
  assert.equal(settled.text, "MATCH-final");
  assert.equal(settled.snapshotEnd, settled.outputBytes);
  assert.equal(settled.filterUnscannedBytes, 0);
  const middle = await readFilteredLogSlice(log, "MATCH", oversized.snapshotEnd + emoji.length + 2, undefined, { complete: true });
  assert.equal(middle.text, "MATCH-next\nMATCH-final", "a cursor advanced by another read cannot turn a partial first line into a whole-line match");
  assert.ok(middle.filterUnscannedBytes > 0);
});


test("a pathological filter times out off the host event loop and leaves the same bytes available for retry", async t => {
  const entries = [], session = new ShellSession({ appendEntry: (...args) => entries.push(args) }, fakeRuntime);
  t.after(() => session.dispose());
  const output = "a".repeat(30) + "!\n";
  const started = await session.executeBash({ command: `printf '%s' ${quote(output)}`, raw: true, background: true }, undefined, { cwd: fakeExtensionRoot });
  const job = session.jobs.get(started.details.jobId);
  await job.done;
  let beats = 0;
  const heartbeat = setInterval(() => beats++, 20);
  t.after(() => clearInterval(heartbeat));
  const began = Date.now();
  await assert.rejects(() => session.executeJobs({ id: job.id, delta: true, filter: "^(a+)+$" }), error => {
    assert.match(error.message, /timed out.*cursor unchanged/);
    assert.ok(error.message.includes(job.logPath));
    return true;
  });
  clearInterval(heartbeat);
  assert.ok(Date.now() - began < 3_000, "deadline did not bound the stuck worker");
  assert.ok(beats >= 5, "the filter blocked the host heartbeat");
  assert.equal(job.cursor, 0);
  assert.equal(job.notified, false);
  assert.equal(entries.length, 0);
  assert.equal(session.outputReads.size, 0, "read settled before its worker was drained");
  assert.equal(readFileSync(job.logPath, "utf8"), output);
  const retry = await session.executeJobs({ id: job.id, delta: true, filter: "!$" });
  assert.match(retry.content[0].text, /a{30}!/);
  assert.equal(retry.details.snapshotStart, 0);
  assert.equal(job.cursor, Buffer.byteLength(output));
  assert.equal(job.notified, true);
});

test("request cancellation and shutdown drain a stuck filter without committing cursor or completion", async t => {
  const session = new ShellSession({}, fakeRuntime);
  t.after(() => session.dispose());
  const started = await session.executeBash({ command: `printf '%s\\n' ${quote("a".repeat(30) + "!")}`, raw: true, background: true }, undefined, { cwd: fakeExtensionRoot });
  const job = session.jobs.get(started.details.jobId);
  await job.done;
  const controller = new AbortController();
  const reading = session.executeJobs({ id: job.id, delta: true, filter: "^(a+)+$" }, controller.signal);
  const rejected = assert.rejects(reading, /cancelled.*cursor unchanged/);
  await pause(80);
  assert.equal(session.outputReads.size, 1);
  const cancelledAt = Date.now();
  controller.abort();
  await rejected;
  assert.ok(Date.now() - cancelledAt < 700, "request abort waited for the one-second deadline");
  assert.equal(session.outputReads.size, 0);
  assert.equal(job.cursor, 0);
  assert.equal(job.notified, false);
  assert.equal(existsSync(job.logPath), true, "request cancellation removed retained output");
  const shuttingRead = session.executeJobs({ id: job.id, delta: true, filter: "^(a+)+$" });
  const shutdownRejected = assert.rejects(shuttingRead, /cancelled.*cursor unchanged/);
  await pause(80);
  assert.equal(session.outputReads.size, 1);
  const shutdownAt = Date.now();
  await session.dispose();
  await shutdownRejected;
  assert.ok(Date.now() - shutdownAt < 700, "shutdown waited for the one-second deadline");
  assert.equal(session.outputReads.size, 0);
  assert.equal(job.cursor, 0);
  assert.equal(job.notified, false, "shutdown cannot acknowledge an unreturned result");
  assert.equal(existsSync(session.root), false);
});

test("delta reads serialize the cursor while queued cancellation stays prompt and preserves the active barrier", async t => {
  const session = new ShellSession({}, fakeRuntime);
  t.after(() => session.dispose());
  const started = await session.executeBash({ command: `printf '%s\\n' ${quote("a".repeat(30) + "!")}`, raw: true, background: true }, undefined, { cwd: fakeExtensionRoot });
  const job = session.jobs.get(started.details.jobId);
  await job.done;
  const activeController = new AbortController(), queuedController = new AbortController();
  const active = session.executeJobs({ id: job.id, delta: true, filter: "^(a+)+$" }, activeController.signal);
  const activeRejected = assert.rejects(active, /cancelled.*cursor unchanged/);
  await pause(80);
  const queued = session.executeJobs({ id: job.id, delta: true, filter: "." }, queuedController.signal);
  const queuedRejected = assert.rejects(queued, /cancelled.*cursor unchanged/);
  let rawReturned = false;
  const raw = session.executeJobs({ id: job.id, delta: true }).then(result => { rawReturned = true; return result; });
  queuedController.abort();
  await queuedRejected;
  assert.equal(session.outputReads.size, 2, "queued cancellation waited for the active regex");
  await pause(40);
  assert.equal(rawReturned, false, "cancelled queue entry let raw delta overtake its predecessor");
  assert.equal(job.cursor, 0);
  activeController.abort();
  await activeRejected;
  const result = await raw;
  assert.match(result.content[0].text, /a{30}!/);
  assert.equal(result.details.snapshotStart, 0);
  assert.equal(job.cursor, result.details.outputBytes);
  const next = await session.executeJobs({ id: job.id, delta: true, filter: "." });
  assert.equal(next.details.shownBytes, 0, "later filtered delta repeated already consumed output");
  assert.equal(next.details.snapshotStart, result.details.snapshotEnd);
  assert.equal(job.cursor, result.details.snapshotEnd);
});

test("a command settling during a worker read gets a final snapshot before completion is acknowledged", async t => {
  const session = new ShellSession({}, fakeRuntime);
  t.after(() => session.dispose());
  const logPath = `${session.root}/settlement-race.log`;
  writeFileSync(logPath, "ER");
  let settled = false, snapshotStarted;
  const snapshot = new Promise(resolve => { snapshotStarted = resolve; });
  // Model the exact owner transition independently of OS scheduling; the scanner
  // and worker remain real, with complete:false captured before final bytes arrive.
  const job = {
    id: "job-1", bodyId: "bash", raw: true, logPath, waiting: 0, cursor: 0,
    notified: false, captureComplete: true, startTime: Date.now(), status: "running",
    get settled() { snapshotStarted(); return settled; },
  };
  const reading = session.readJobOutput(job, { delta: true, filter: "ERROR" });
  await snapshot;
  assert.equal(job.waiting, 1);
  appendFileSync(logPath, "ROR final line");
  settled = true;
  job.status = "completed";
  job.exitCode = 0;
  const result = await reading;
  assert.match(result.content[0].text, /ERROR final line/);
  assert.equal(result.details.status, "completed");
  assert.equal(result.details.pendingLineBytes, 0);
  assert.equal(job.cursor, Buffer.byteLength("ERROR final line"));
  assert.equal(job.notified, true);
  assert.equal(job.waiting, 0);
});

test("bash retains multiline command source in a mounted card across density and width", () => {
  const command = "node --input-type=module <<'JS'\n  const marker = 'SOURCE_LAST_LINE';\n\n  console.log(marker);\nJS";
  const ctx = { state: {}, width: 56 };
  ui.resetUiDensityForTests(); ui.cycleDensity();
  const card = ui.renderBashCall({ command }, semanticTheme, ctx);
  const result = { content: [{ type: "text", text: "bash | RESULT_FIRST\nRESULT_SECOND" }], details: { exitCode: 0, outputLines: 2 } };
  ui.renderBashResult(result, { width: 56 }, semanticTheme, ctx);
  const compact = stripAnsi(card.render(56).join("\n"));
  assert.match(compact, /Command/);
  assert.match(compact, /Output/);
  assert.match(compact, /RESULT_FIRST/);
  ui.cycleDensity(); ui.cycleDensity();
  const expanded = stripAnsi(card.render(56).join("\n"));
  assert.match(expanded, /SOURCE_LAST_LINE/);
  assert.match(expanded, /console\.log\(marker\)/);
  assert.match(expanded, /RESULT_SECOND/);
  assert.ok(expanded.split("\n").some(line => /^│\s*3\s*│\s*$/.test(line)), "the blank source line is real evidence, not padding");
  assert.equal(ctx.state.card, card, "density and width changes keep the mounted card");
  const wide = stripAnsi(card.render(120).join("\n"));
  assert.match(wide, /SOURCE_LAST_LINE/);
  assert.deepEqual(result.content, [{ type: "text", text: "bash | RESULT_FIRST\nRESULT_SECOND" }], "UI shaping does not mutate model output");
});

test("bash wraps long command arguments instead of irreversibly clipping the title", () => {
  ui.resetUiDensityForTests(); ui.cycleDensity(); ui.cycleDensity(); ui.cycleDensity();
  const command = `printf '%s' '${"abc".repeat(32)}' LAST_ARGUMENT`;
  const ctx = { state: {}, width: 56 };
  const card = ui.renderBashCall({ command }, semanticTheme, ctx);
  ui.renderBashResult({ content: [{ type: "text", text: "bash | done" }] }, {}, semanticTheme, ctx);
  const lines = card.render(56);
  assert.match(stripAnsi(lines.join("\n")), /LAST_ARGUMENT/);
  assert.match(stripAnsi(lines.join("\n")), /↳/u, "soft continuation is distinguished from a script newline");
  for (const line of lines) assert.ok(visibleWidth(line) <= 56);
  assert.doesNotMatch(stripAnsi(lines.at(-1)), /UI .*cap|UI .*limit/, "all command and output rows fit extended");
});

test("bash keeps blank output rows and distinguishes absent output from blank evidence", () => {
  ui.resetUiDensityForTests(); ui.cycleDensity(); ui.cycleDensity();
  const rendered = ui.renderBashResult({ content: [{ type: "text", text: "bash | alpha\n\nbravo\n\ncharlie" }], details: { exitCode: 0, outputLines: 5 } }, {}, semanticTheme, { state: {}, width: 88 }).render(88);
  const body = rendered.slice(0, -1).map(stripAnsi);
  assert.equal(body.length, 5);
  assert.equal(body.filter(line => /^│\s*$/.test(line)).length, 2);
  assert.match(stripAnsi(rendered.at(-1)), /5 output lines/);
});

test("saved multiline executions keep actual output visible beside command source, not cell metadata", async t => {
  const h = harness(t);
  const command = `${Array.from({ length: 20 }, (_, i) => `# retained script line ${i + 1}`).join("\n")}\nprintf 'RESULT_FIRST\\nRESULT_SECOND\\n'`;
  const result = await h.bash({ command, raw: true, wait: 30 });
  assert.equal(result.details.exitCode, 0);
  ui.resetUiDensityForTests(); ui.cycleDensity();
  const ctx = { state: {}, width: 56 };
  const card = ui.renderBashCall({ command, raw: true }, semanticTheme, ctx);
  ui.renderBashResult(result, {}, semanticTheme, ctx);
  const compact = stripAnsi(card.render(56).join("\n"));
  assert.match(compact, /RESULT_FIRST/);
  assert.match(compact, /RESULT_SECOND/);
  assert.match(compact, new RegExp(result.details.bodyId), "the source/result relationship remains visible");
  assert.match(compact, /exit 0/u, "recorded process success must not be mistaken for only creating the saved cell");
  ui.cycleDensity(); ui.cycleDensity();
  const expanded = stripAnsi(card.render(88).join("\n"));
  assert.match(expanded, /retained script line 20/);
  assert.match(expanded, /RESULT_SECOND/);
  assert.doesNotMatch(expanded, /\d+ │ \d+ │/u, "the receipt's shorter source preview must not duplicate the complete call source");
});

test("command source makes literal tabs visible without changing execution or the receipt", async t => {
  const h = harness(t);
  const command = "cat <<'EOF'\n\tTAB_SENTINEL\nEOF";
  const result = await h.bash({ command, raw: true, wait: 30 });
  assert.equal(result.details.exitCode, 0);
  assert.match(result.content.map(block => block.text || "").join("\n"), /\tTAB_SENTINEL/u);
  const before = JSON.stringify(result);
  ui.resetUiDensityForTests(); ui.cycleDensity(); ui.cycleDensity();
  const context = { state: {}, width: 88 };
  const card = ui.renderBashCall({ command }, semanticTheme, context);
  ui.renderBashResult(result, {}, semanticTheme, context);
  const rendered = stripAnsi(card.render(88).join("\n"));
  assert.match(rendered, /2 │ \\tTAB_SENTINEL/u, "a literal tab must not pretend to be three authored spaces");
  assert.equal(JSON.stringify(result), before);
});

test("delivered output keeps its leading blank row and literal EXIT words", async t => {
  const h = harness(t);
  const observed = [];
  const cases = [
    ["printf '\\nRESULT_AFTER_BLANK\\n'", ["", "RESULT_AFTER_BLANK"]],
    ["printf 'EXIT 1\\nRESULT_AFTER_EXIT\\n'", ["EXIT 1", "RESULT_AFTER_EXIT"]],
  ];
  for (const [command] of cases) {
    const result = await h.bash({ command, raw: true, wait: 30 });
    assert.equal(result.details.exitCode, 0);
    ui.resetUiDensityForTests(); ui.cycleDensity(); ui.cycleDensity();
    const ctx = { state: {}, width: 88 };
    const card = ui.renderBashCall({ command }, semanticTheme, ctx);
    ui.renderBashResult(result, {}, semanticTheme, ctx);
    const lines = card.render(88).map(stripAnsi);
    const start = lines.findIndex(line => line === "│ Output");
    assert.ok(start >= 0);
    observed.push(lines.slice(start + 1, -1).map(line => line.replace(/^│ /u, "")));
  }
  assert.deepEqual(observed, cases.map(([, expected]) => expected));
});

test("script completion cards carry native handling at every density and never impersonate command output", () => {
  const script = { kind: "codemode", jobId: "job-9", status: "completed", elapsed: "4s", outputLines: 6,
    compressed: false, mode: "native", logPath: "/tmp/jeito-shell-script/codemode-1.log",
    preview: "Script completed\nWall time 3.2 seconds\nOutput:\n42\nlast line" };
  const command = { kind: "bash", jobId: "job-10", bodyId: "sh-1", status: "completed", elapsed: "4s", outputLines: 6,
    compressed: false, mode: "raw", exitCode: 0, preview: "ok\nline2\nline3" };
  ui.resetUiDensityForTests(); // ultra; each cycleDensity() moves to the next existing density
  for (const density of ["ultra", "condensed", "normal", "extended"]) {
    const render = data => stripAnsi(ui.renderJobDoneEntry({ data }, { expanded: false }, semanticTheme).render(100).join("\n"));
    const scriptCard = render(script);
    assert.match(scriptCard, /· native/, `${density}: a script job reports native handling`);
    assert.doesNotMatch(scriptCard, /· raw/, `${density}: a script job is not raw command output`);
    assert.doesNotMatch(scriptCard, /LeanCTX/, `${density}: a script job never passes through LeanCTX`);
    assert.doesNotMatch(scriptCard, /undefined/, `${density}: an absent command body id must not render`);
    assert.doesNotMatch(scriptCard, /sh-\d/, `${density}: a script card replaces the command body id`);
    assert.doesNotMatch(scriptCard, /exit \d/, `${density}: a script job has no command exit status`);
    const commandCard = render(command);
    assert.match(commandCard, /· raw/, `${density}: a raw command keeps its capture label`);
    assert.doesNotMatch(commandCard, /· native/, `${density}: a command card is not a script`);
    ui.cycleDensity();
  }
  ui.resetUiDensityForTests();
});

test("polyglot auto-bypass and failure signals cover Go, Rust, Python, and JS/TS test/lint runners", () => {
  for (const cmd of [
    "go test -race -v ./...",
    "go build ./cmd/server",
    "go vet ./...",
    "cargo test --workspace",
    "cargo clippy --all-targets",
    "cargo check",
    "pytest -q",
    "uv run pytest tests/",
    "python3 -m pytest -x",
    "npx vitest run",
    "jest --runInBand",
    "ruff check .",
    "mypy src/",
    "pyright",
    "golangci-lint run",
    "biome lint ./src",
    "npx biome check .",
    "pnpm --filter @commercelayer/react-components exec biome lint ./src",
    "eslint src/",
    "oxlint ./src",
    "stylelint '**/*.css'",
    "npm run lint",
    "pnpm lint",
    "yarn run lint:ci",
    "bun lint",
  ]) {
    assert.equal(shouldBypassLeanCtxForAuto(cmd), true, `expected auto-bypass for: ${cmd}`);
  }
  for (const cmd of ["ls -la", "git log -n 5", "cat README.md", "git status", "curl -s http://127.0.0.1:4173"]) {
    assert.equal(shouldBypassLeanCtxForAuto(cmd), false, `unexpected auto-bypass for: ${cmd}`);
  }

  for (const line of [
    "FAIL\tgithub.com/acme/svc/internal/gateway [build failed]",
    "--- FAIL: TestEvaluateFlags (0.01s)",
    "WARNING: DATA RACE",
    "internal/gateway/ofrep_test.go:34:23: undefined: errs",
    "error[E0308]: mismatched types",
    "Traceback (most recent call last):",
  ]) {
    assert.equal(hasRawFailureSignals(line), true, `expected raw failure signal for: ${line}`);
  }

  const extracted = extractFailureSummaryLines([
    "=== RUN   TestAlpha",
    "--- PASS: TestAlpha (0.00s)",
    "ok  \tgithub.com/acme/svc/pkg/a\t0.012s",
    "\x1b[31minternal/gateway/ofrep_test.go:34:23: undefined: errs\x1b[0m",
    "FAIL\tgithub.com/acme/svc/internal/gateway [build failed]",
  ].join("\n"));
  assert.deepEqual(extracted, [
    "internal/gateway/ofrep_test.go:34:23: undefined: errs",
    "FAIL\tgithub.com/acme/svc/internal/gateway [build failed]",
  ]);
});

test("non-zero verbose 30KB go test output pins deterministic [Failure Summary] right under EXIT N even when buried in PASS noise", async t => {
  const h = harness(t);
  const buriedBottom = await h.bash({
    command: `node -e 'for (let i = 1; i <= 500; i++) { console.log("=== RUN   TestPass_" + i); console.log("--- PASS: TestPass_" + i + " (0.00s)"); } console.log("internal/gateway/ofrep_test.go:34:23: undefined: errs"); console.log("FAIL\\tgithub.com/acme/svc/internal/gateway [build failed]"); process.exit(1);'`,
    raw: true,
  });
  assert.equal(buriedBottom.isError, true);
  assert.equal(buriedBottom.details.exitCode, 1);
  assert.ok(buriedBottom.details.outputBytes > 25_000, `expected >25KB output, got ${buriedBottom.details.outputBytes}`);
  const bottomText = buriedBottom.content[0].text;
  assert.match(bottomText, /^bash \| EXIT 1\n\[Failure Summary \(2 lines from full log\):\ninternal\/gateway\/ofrep_test\.go:34:23: undefined: errs\nFAIL\tgithub\.com\/acme\/svc\/internal\/gateway \[build failed\]\]\n\[Output preview:/);

  // Also prove an error near the TOP (omitted from the tail [Output preview:]) is still surfaced in [Failure Summary]!
  const buriedTop = await h.bash({
    command: `node -e 'console.log("internal/gateway/ofrep_test.go:34:23: undefined: errs"); console.log("FAIL\\tgithub.com/acme/svc/internal/gateway [build failed]"); for (let i = 1; i <= 500; i++) { console.log("=== RUN   TestPass_" + i); console.log("--- PASS: TestPass_" + i + " (0.00s)"); } process.exit(1);'`,
    raw: true,
  });
  assert.equal(buriedTop.isError, true);
  const topText = buriedTop.content[0].text;
  assert.match(topText, /^bash \| EXIT 1\n\[Failure Summary \(2 lines from full log\):\ninternal\/gateway\/ofrep_test\.go:34:23: undefined: errs\nFAIL\tgithub\.com\/acme\/svc\/internal\/gateway \[build failed\]\]\n\[Output preview:/);
});

test("jobs({ delta: true }) after bash soft-wait advances past the already-returned preview without replaying it", async t => {
  const h = harness(t);
  const timed = await h.bash({
    command: `printf 'EARLY_PREVIEW_LINE\\n'; sleep 1.4; printf 'LATE_DELTA_LINE\\n'`,
    raw: true,
    wait: 0.8,
  });
  assert.equal(timed.details.backgrounded, true);
  assert.match(timed.content[0].text, /EARLY_PREVIEW_LINE/);

  const deltaPoll = await h.jobs({ id: timed.details.jobId, wait: 2, delta: true });
  assert.match(deltaPoll.content[0].text, /LATE_DELTA_LINE/, `expected new output after soft-wait:\n${deltaPoll.content[0].text}`);
  assert.doesNotMatch(deltaPoll.content[0].text, /EARLY_PREVIEW_LINE/, `delta poll must not replay soft-wait preview:\n${deltaPoll.content[0].text}`);
});
