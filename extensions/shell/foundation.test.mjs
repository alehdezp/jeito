import assert from "node:assert/strict";
import { test, after } from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import jeitoShell from "./index.ts";
import { ShellSession, SHELL_OUTPUT_SCHEMA } from "./shell-session.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";

const root = mkdtempSync(join(tmpdir(), "shell-foundation-test-"));
const fake = leanCtxPaths(root);
mkdirSync(fake.root);
mkdirSync(join(fake.root, "data"));
writeFileSync(join(fake.root, "data", "config.toml"), 'tee_mode = "always"\n', { mode: 0o600 });
// A visible distinction, not a simulation of upstream compression or tee.
writeFileSync(fake.binary, '#!/bin/sh\nprintf "LEAN-CAPTURE\\n"\nexec "$LEAN_CTX_SHELL" -c "$2"\n', { mode: 0o700 });
writeFileSync(fake.ready, JSON.stringify({ version: LEAN_CTX_VERSION, target: leanCtxTarget(), binarySha256: createHash("sha256").update(readFileSync(fake.binary)).digest("hex") }));
setLeanCtxRuntimeRootForTests(root);
after(() => rmSync(root, { recursive: true, force: true }));
const ctx = { cwd: root };
const inside = { insideCodemode: true };
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
function session(t, runtime = fake, options) {
  const shell = new ShellSession({ appendEntry() {} }, runtime, options);
  t.after(() => shell.dispose());
  return shell;
}
function typed(result, schema = SHELL_OUTPUT_SCHEMA) {
  const data = JSON.parse(JSON.stringify(result.structuredContent));
  for (const key of schema.required) assert.ok(Object.hasOwn(data, key), key);
  for (const [key, value] of Object.entries(data)) {
    const type = schema.properties[key]?.type;
    if (type === "integer") assert.ok(Number.isInteger(value), key);
    else if (type === "array") assert.ok(Array.isArray(value), key);
    else if (type) assert.equal(typeof value, type, key);
    if (schema.properties[key]?.enum) assert.ok(schema.properties[key].enum.includes(value), key);
  }
  assert.equal(data.isError, !!result.isError);
  return data;
}

test("public Bash and jobs declare matching schemas and return typed success, saved-cell inspection and listing", async t => {
  const tools = new Map(), handlers = new Map();
  jeitoShell({ registerTool(tool) { tools.set(tool.name, tool); }, registerEntryRenderer() {}, on(event, handler) { handlers.set(event, handler); } });
  t.after(() => handlers.get("session_shutdown")());
  assert.deepEqual(tools.get("bash").parameters.properties.mode.enum, ["auto", "lean", "raw"]);
  assert.deepEqual(tools.get("bash").outputSchema, tools.get("jobs").outputSchema);
  const result = await tools.get("bash").execute("foundation", { command: "# saved foundation\nprintf ok", mode: "raw" }, undefined, undefined, ctx);
  assert.equal(typed(result, tools.get("bash").outputSchema).output, "ok");
  assert.equal(typed(result).status, "completed");
  const shown = await tools.get("bash").execute("foundation", { id: result.details.bodyId, action: ["show"] }, undefined, undefined, ctx);
  assert.equal(typed(shown).status, "inspected");
  assert.match(typed(shown).output, /printf ok/);
  const list = await tools.get("jobs").execute("foundation", {});
  assert.deepEqual(typed(list, tools.get("jobs").outputSchema).jobs, []);
});

test("auto depends only on explicit caller policy; inside auto returns actual parseable raw JSON with no tee", async t => {
  const shell = session(t);
  const command = `printf '%s' '{"items":[1,2],"ok":true}'`;
  const direct = typed(await shell.executeBash({ command }, undefined, ctx));
  assert.equal(direct.mode, "lean");
  assert.match(direct.output, /^LEAN-CAPTURE/);
  assert.equal(direct.recovery.tee.available, false);
  assert.equal(Object.hasOwn(direct.recovery.tee, "paths"), false);
  const nested = typed(await shell.executeBash({ command }, undefined, ctx, inside));
  assert.deepEqual(JSON.parse(nested.output), { items: [1, 2], ok: true });
  assert.equal(nested.mode, "raw");
  assert.equal(nested.compressed, false);
  assert.equal(nested.recovery.tee.eligible, false);
  assert.equal(nested.recovery.tee.available, false);
  assert.equal(readFileSync(nested.logPath, "utf8"), nested.output);
  const ordinaryNestedCommand = typed(await shell.executeBash({ command: "printf tools.bash" }, undefined, ctx));
  assert.equal(ordinaryNestedCommand.mode, "lean");
});

test("lean/raw and legacy raw boolean overrides work in both contexts; contradictory selections never execute", async t => {
  const shell = session(t);
  for (const policy of [{}, inside]) {
    for (const args of [{ mode: "raw" }, { raw: true }, { mode: "raw", raw: true }]) {
      const data = typed(await shell.executeBash({ command: "printf override", ...args }, undefined, ctx, policy));
      assert.equal(data.mode, "raw"); assert.equal(data.output, "override");
    }
    for (const args of [{ mode: "lean" }, { raw: false }, { mode: "lean", raw: false }]) {
      const data = typed(await shell.executeBash({ command: "printf override", ...args }, undefined, ctx, policy));
      assert.equal(data.mode, "lean"); assert.match(data.output, /^LEAN-CAPTURE/);
    }
    for (const args of [{ mode: "raw", raw: false }, { mode: "lean", raw: true }]) {
      const before = shell.runN;
      await assert.rejects(shell.executeBash({ command: "printf should-not-run", ...args }, undefined, ctx, policy), /Contradictory/);
      assert.equal(shell.runN, before);
    }
  }
  await assert.rejects(shell.executeBash({ command: "true", mode: "auto", raw: true }, undefined, ctx), /Contradictory/);
  await assert.rejects(shell.executeBash({ command: "true", mode: "auto", raw: false }, undefined, ctx, inside), /Contradictory/);
  await assert.rejects(shell.executeBash({ command: "true", mode: "other" }, undefined, ctx), /mode must/);
});

test("direct default is the ten-second soft window; inside default waits through it using completion, with explicit waits/background retained", async t => {
  const shell = session(t);
  const command = "sleep 10.4; printf full-wait-done";
  const started = Date.now();
  const full = shell.executeBash({ command }, undefined, ctx, inside);
  const direct = typed(await shell.executeBash({ command, mode: "raw" }, undefined, ctx));
  assert.ok(Date.now() - started >= 9_800);
  assert.equal(direct.status, "running");
  assert.equal(Object.hasOwn(direct, "exitCode"), false);
  assert.ok(direct.jobId);
  const completed = typed(await full);
  assert.equal(completed.status, "completed");
  assert.equal(completed.output, "full-wait-done");
  assert.equal(Object.hasOwn(completed, "jobId"), false);
  assert.equal(typed(await shell.executeJobs({ id: direct.jobId, wait: 2 })).exitCode, 0);
  for (const options of [{ wait: 0.01 }, { background: true }]) {
    const running = typed(await shell.executeBash({ command: "sleep .4; printf explicit-job", ...options }, undefined, ctx, inside));
    assert.equal(running.status, "running");
    assert.equal(Object.hasOwn(running, "exitCode"), false);
    const done = typed(await shell.executeJobs({ id: running.jobId, wait: 2 }));
    assert.equal(done.output, "explicit-job");
    assert.equal(done.status, "completed");
  }
});

test("typed failed exit seven and running/no-exit are usable in Bash and jobs, without parsing presentation", async t => {
  const shell = session(t);
  const failed = typed(await shell.executeBash({ command: "printf failure-data; exit 7" }, undefined, ctx, inside));
  assert.equal(failed.status, "failed"); assert.equal(failed.exitCode, 7);
  assert.equal(failed.isError, true); assert.equal(failed.output, "failure-data");
  const running = typed(await shell.executeBash({ command: "sleep .4; printf job-failure; exit 7", background: true }, undefined, ctx, inside));
  assert.equal(running.status, "running"); assert.equal(Object.hasOwn(running, "exitCode"), false);
  const inspection = typed(await shell.executeJobs({ id: running.jobId }));
  assert.equal(inspection.status, "running"); assert.equal(Object.hasOwn(inspection, "exitCode"), false);
  const active = typed(await shell.executeJobs({}));
  assert.equal(active.jobs[0].status, "running"); assert.equal(Object.hasOwn(active.jobs[0], "exitCode"), false);
  const final = typed(await shell.executeJobs({ id: running.jobId, wait: 2 }));
  assert.equal(final.status, "failed"); assert.equal(final.exitCode, 7);
  assert.equal(final.isError, true); assert.equal(final.output, "job-failure");
});

test("abort of inside foreground kills work and retains typed cancellation, while abort of inspection leaves detached work running", async t => {
  const shell = session(t);
  const controller = new AbortController();
  const foreground = shell.executeBash({ command: "printf before-abort; sleep 10; printf forbidden" }, controller.signal, ctx, inside);
  const timer = setTimeout(() => controller.abort(), 250);
  t.after(() => clearTimeout(timer));
  const cancelled = typed(await foreground);
  assert.equal(cancelled.isError, true); assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.status, "failed"); assert.ok(cancelled.exitCode > 0);
  assert.doesNotMatch(cancelled.output, /forbidden/);
  assert.ok([...shell.owned][0].settled);
  const background = typed(await shell.executeBash({ command: "sleep .6; printf survived-inspection", background: true }, undefined, ctx, inside));
  const inspection = new AbortController();
  const wait = shell.executeJobs({ id: background.jobId, wait: 3 }, inspection.signal);
  inspection.abort();
  await assert.rejects(wait, /cancelled/);
  assert.equal(shell.jobs.get(background.jobId).terminationRequested, undefined);
  const final = typed(await shell.executeJobs({ id: background.jobId, wait: 3 }));
  assert.equal(final.exitCode, 0); assert.equal(final.output, "survived-inspection");
});

test("raw typed views remain bounded and recoverable; delta/filter/tail preserves the original full log", async t => {
  const shell = session(t);
  const command = `${quote(process.execPath)} -e 'process.stdout.write("HEAD\\n" + "x".repeat(20000) + "\\nTAIL\\n")'`;
  const data = typed(await shell.executeBash({ command }, undefined, ctx, inside));
  assert.equal(data.truncated, true); assert.ok(data.shownBytes <= 16_000);
  assert.ok(Buffer.byteLength(data.output) <= 16_000); assert.ok(data.omittedBytes > 0);
  assert.match(readFileSync(data.recovery.logPath, "utf8"), /^HEAD\n/);
  const start = typed(await shell.executeBash({ command: "printf 'keep-first\\nignore\\nkeep-last\\n'", background: true }, undefined, ctx, inside));
  const filtered = typed(await shell.executeJobs({ id: start.jobId, wait: 2, delta: true, filter: "keep", lines: 1 }));
  // Existing filter views join matching lines without a terminal newline.
  assert.equal(filtered.output, "keep-last");
  assert.equal(filtered.truncated, true);
  assert.equal(readFileSync(filtered.logPath, "utf8"), "keep-first\nignore\nkeep-last\n");
});

test("live onUpdate is bounded and throttled; callback failure cannot terminate command capture", async t => {
  const shell = session(t), updates = [];
  const command = `${quote(process.execPath)} -e 'let i=0; const t=setInterval(()=>{process.stdout.write("x".repeat(2000)); if(++i===30)clearInterval(t)},10)'`;
  const data = typed(await shell.executeBash({ command }, undefined, ctx, { ...inside, onUpdate(result) { updates.push({ at: Date.now(), data: typed(result) }); throw new Error("UI callback failed"); } }));
  assert.equal(data.status, "completed"); assert.equal(data.capturedBytes, 60_000);
  assert.ok(updates.length >= 1 && updates.length <= 3);
  for (let i = 0; i < updates.length; i++) {
    assert.ok(Buffer.byteLength(updates[i].data.output) <= 16_000);
    assert.equal(Object.hasOwn(updates[i].data, "exitCode"), false);
    if (i) assert.ok(updates[i].at - updates[i-1].at >= 190);
  }
});

const candidateRoot = fileURLToPath(new URL("../../.tmp/leanctx-3.10.5-probe", import.meta.url));
const candidate = leanCtxPaths(candidateRoot);
const hasCandidate = existsSync(candidate.binary);
test("REAL 3.10.5 candidate Always tee retains distinct repeated-command recovery; raw never tees", { skip: !hasCandidate }, async t => {
  const shell = session(t, { ...candidate, version: "3.10.5" });
  const marker = join(root, "tee-rerun-marker");
  const command = `if [ -f ${quote(marker)} ]; then printf run-two; else printf run-one; touch ${quote(marker)}; fi`;
  const first = typed(await shell.executeBash({ command }, undefined, ctx));
  const second = typed(await shell.executeBash({ command }, undefined, ctx));
  for (const data of [first, second]) {
    assert.equal(data.recovery.tee.available, true);
    assert.equal(data.recovery.tee.buffered, true);
    assert.equal(data.recovery.tee.redactedByLeanCtx, true);
    assert.equal(data.recovery.tee.captureCapped, true);
    assert.equal(data.recovery.tee.paths.length, 1);
    assert.equal(statSync(data.recovery.tee.paths[0]).mode & 0o777, 0o600);
    assert.ok(data.recovery.tee.paths[0].startsWith(shell.root));
  }
  assert.notEqual(first.recovery.tee.paths[0], second.recovery.tee.paths[0]);
  assert.match(readFileSync(first.recovery.tee.paths[0], "utf8"), /run-one/);
  assert.match(readFileSync(second.recovery.tee.paths[0], "utf8"), /run-two/);
  const raw = typed(await shell.executeBash({ command: "printf real-raw" }, undefined, ctx, inside));
  assert.equal(raw.output, "real-raw"); assert.equal(raw.recovery.tee.available, false);
  assert.equal([...shell.owned].at(-1).stateDir, undefined);
  const empty = typed(await shell.executeBash({ command: "true" }, undefined, ctx));
  assert.equal(empty.recovery.tee.available, false);
  assert.equal(Object.hasOwn(empty.recovery.tee, "paths"), false);
  const directories = [...shell.owned].filter(job => job.stateDir).map(job => job.stateDir);
  assert.equal(new Set(directories).size, directories.length);
  assert.equal(readFileSync(join(shell.leanDirectories.config, "config.toml"), "utf8"), 'tee_mode = "always"\n');
});

test("REAL upstream timeout zero falls through, it does not disable the one-second fallback", { skip: !hasCandidate }, () => {
  const directory = mkdtempSync(join(root, "zero-timeout-"));
  writeFileSync(join(directory, "config.toml"), 'tee_mode = "always"\n');
  const env = { ...process.env, LEAN_CTX_CONFIG_DIR: directory, LEAN_CTX_DATA_DIR: directory, LEAN_CTX_STATE_DIR: directory, LEAN_CTX_CACHE_DIR: directory, LEAN_CTX_COMPRESS: "1", LEAN_CTX_SHELL_SECURITY: "off", LEAN_CTX_SHELL_TIMEOUT_MS: "0", LEAN_CTX_SHELL_TIMEOUT_SECS: "1" };
  // Probe the binary's timeout semantics, not a parent's re-entry passthrough.
  delete env.LEAN_CTX_WRAPPED; delete env.LEAN_CTX_DISABLED;
  const result = spawnSync(candidate.binary, ["-c", "sleep 1.5; printf should-not-finish"], { cwd: directory, env, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /should-not-finish/);
  assert.match(result.stdout, /1s limit/);
});

test("public settings select the real Bash handoff and fresh newline prefix in raw/lean; context replaces stale PI metadata and agent-bin PATH", async t => {
  const chosenShell = join(root, "selected shell.sh"), agentDir = join(root, "agent-placeholder");
  writeFileSync(chosenShell, '#!/bin/bash\nexport FOUNDATION_CHOSEN=selected-shell\nexec /bin/bash "$@"\n', { mode: 0o700 });
  const inheritedKeys = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL", "PI_CODING_AGENT_DIR", "PATH"];
  const inherited = Object.fromEntries(inheritedKeys.map(key => [key, process.env[key]]));
  for (const key of inheritedKeys.slice(0, -1)) process.env[key] = "stale-placeholder";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PATH = `${inherited.PATH ?? "/usr/bin"}${process.platform === "win32" ? ";" : ":"}${join(agentDir, "bin")}`;
  t.after(() => { for (const key of inheritedKeys) { if (inherited[key] === undefined) delete process.env[key]; else process.env[key] = inherited[key]; } });
  const tools = new Map(), handlers = new Map();
  let settings = { shellPath: chosenShell, shellCommandPrefix: "export FOUNDATION_PREFIX=prefix-one # intentionally no terminal newline" };
  jeitoShell({ getSettings() { return settings; }, registerTool(tool) { tools.set(tool.name, tool); }, registerEntryRenderer() {}, on(event, handler) { assert.equal(handlers.has(event), false); handlers.set(event, handler); } });
  t.after(() => handlers.get("session_shutdown")());
  const context = { cwd: root, sessionManager: { getSessionId: () => "session-id-placeholder", getSessionFile: () => "session-file-placeholder" }, model: { provider: "provider-placeholder", id: "model-placeholder" }, thinkingLevel: "medium" };
  const script = `const env=process.env; const keys=${JSON.stringify(inheritedKeys.slice(0,5))}; process.stdout.write(JSON.stringify({chosen:env.FOUNDATION_CHOSEN??null,prefix:env.FOUNDATION_PREFIX??null,metadata:Object.fromEntries(keys.map(k=>[k,env[k]??null])),agentBinFirst:env.PATH.split(":")[0]===${JSON.stringify(join(agentDir,"bin"))}}))`;
  const command = `${quote(process.execPath)} -e ${quote(script)}`;
  for (const mode of ["raw", "lean"]) {
    const result = await tools.get("bash").execute(`settings-${mode}`, { command, mode }, undefined, undefined, context);
    const data = typed(result), observed = JSON.parse(data.output.replace(/^LEAN-CAPTURE\n/, ""));
    assert.equal(data.status, "completed"); assert.equal(data.exitCode, 0);
    assert.equal(observed.chosen, "selected-shell"); assert.equal(observed.prefix, "prefix-one");
    assert.equal(observed.agentBinFirst, true);
    assert.deepEqual(observed.metadata, { PI_SESSION_ID: "session-id-placeholder", PI_SESSION_FILE: "session-file-placeholder", PI_PROVIDER: "provider-placeholder", PI_MODEL: "model-placeholder", PI_REASONING_LEVEL: "medium" });
  }
  settings = { ...settings, shellCommandPrefix: "export FOUNDATION_PREFIX=prefix-two # fresh setting" };
  const savedCommand = `# keep saved source unchanged\n${command}`;
  const saved = typed(await tools.get("bash").execute("saved-settings", { command: savedCommand, mode: "raw" }, undefined, undefined, ctx));
  const changed = JSON.parse(saved.output);
  assert.equal(changed.prefix, "prefix-two");
  assert.deepEqual(changed.metadata, Object.fromEntries(inheritedKeys.slice(0,5).map(key => [key, null])));
  const shown = typed(await tools.get("bash").execute("saved-show", { id: saved.bodyId, action: ["show"] }, undefined, undefined, ctx));
  assert.match(shown.output, /keep saved source unchanged/);
  assert.doesNotMatch(shown.output, /export FOUNDATION_PREFIX/);
});

test("registered Bash follows public recursive native-codemode lineage and full completion, cleans roots independently, and ignores unknown origins", async t => {
  const tools = new Map(), handlers = new Map();
  jeitoShell({ registerTool(tool) { tools.set(tool.name, tool); }, registerEntryRenderer() {}, on(event, handler) { assert.equal(handlers.has(event), false); handlers.set(event, handler); } });
  t.after(() => handlers.get("session_shutdown")());
  const call = (id, name, parentToolCallId) => handlers.get("tool_call")({ type: "tool_call", toolCallId: id, toolName: name, parentToolCallId, input: {} });
  const result = id => handlers.get("tool_result")({ type: "tool_result", toolCallId: id, toolName: "helper", input: {}, content: [], isError: false });
  const execute = (id, p) => tools.get("bash").execute(id, p, undefined, undefined, ctx);
  call("native-root", "codemode"); call("native-root/0", "helper", "native-root"); call("native-root/0/0", "bash", "native-root/0");
  call("other-root", "codemode-deferred"); result("other-root");
  const native = execute("native-root/0/0", { command: "sleep 10.4; printf '{\"native\":true}'" });
  const direct = typed(await execute("ordinary", { command: "sleep 10.4; printf ordinary", mode: "raw" }));
  assert.equal(direct.status, "running"); assert.equal(Object.hasOwn(direct, "exitCode"), false);
  const completed = typed(await native);
  assert.equal(completed.mode, "raw"); assert.equal(completed.status, "completed");
  assert.deepEqual(JSON.parse(completed.output), { native: true });
  assert.equal(Object.hasOwn(completed, "jobId"), false);
  assert.equal(typed(await tools.get("jobs").execute("poll-direct", { id: direct.jobId, wait: 2 })).exitCode, 0);
  result("native-root/0/0"); result("native-root/0");
  call("native-root/1", "bash", "native-root");
  assert.equal(typed(await execute("native-root/1", { command: "printf explicit-lean", mode: "lean" })).mode, "lean");
  result("native-root");
  // Once native foreground execution ends, a reused ID is not a codemode call.
  call("native-root/1", "bash");
  assert.equal(typed(await execute("native-root/1", { command: "printf reused-id" })).mode, "lean");
  call("unknown-child", "bash", "unknown-parent");
  assert.equal(typed(await execute("unknown-child", { command: "printf codemode" })).mode, "lean");
  call("deferred-root", "codemode-deferred"); call("deferred-root/0", "bash", "deferred-root");
  assert.equal(typed(await execute("deferred-root/0", { command: "printf deferred" })).mode, "raw");
  handlers.get("session_start")({ type: "session_start", reason: "new" });
  assert.equal(typed(await execute("deferred-root/0", { command: "printf fresh-session" })).mode, "lean");
});

test("legacy API without getSettings still loads and executes the existing Bash fallback with stale context metadata cleared", async t => {
  const keys = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) process.env[key] = "legacy-stale-placeholder";
  t.after(() => { for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } });
  const shell = session(t);
  const command = `printf '%s' "\${BASH_VERSION:+bash-fallback}:${keys.map(key => `\${${key}:+stale}`).join(":")}"`;
  const data = typed(await shell.executeBash({ command, mode: "raw" }, undefined, ctx));
  assert.equal(data.exitCode, 0); assert.equal(data.output, "bash-fallback:::::");
});

test("REAL LeanCTX preserves selected shell/prefix and anchor cancellation rather than bypassing ownership", { skip: !hasCandidate }, async t => {
  const chosen = join(root, "real-lean-selected.sh");
  writeFileSync(chosen, '#!/bin/bash\nexport FOUNDATION_REAL_CHOSEN=selected\nexec /bin/bash "$@"\n', { mode: 0o700 });
  const shell = new ShellSession({ appendEntry() {}, getSettings() { return { shellPath: chosen, shellCommandPrefix: "export FOUNDATION_REAL_PREFIX=prefix # newline required" }; } }, candidate);
  t.after(() => shell.dispose());
  for (const mode of ["raw", "lean"]) {
    const data = typed(await shell.executeBash({ command: "printf '%s:%s' \"$FOUNDATION_REAL_CHOSEN\" \"$FOUNDATION_REAL_PREFIX\"", mode }, undefined, ctx));
    assert.equal(data.exitCode, 0); assert.match(data.output, /selected:prefix/);
    assert.equal(data.recovery.tee.available, mode === "lean");
  }
  const controller = new AbortController();
  const cancelled = shell.executeBash({ command: "sleep 10; printf forbidden-after-cancel", mode: "lean" }, controller.signal, ctx, inside);
  const timer = setTimeout(() => controller.abort(), 300);
  t.after(() => clearTimeout(timer));
  const data = typed(await cancelled);
  assert.equal(data.cancelled, true); assert.equal(data.isError, true);
  assert.doesNotMatch(data.output, /forbidden-after-cancel/);
});

test("per-run tee isolation preserves the shared runtime configuration through execution and disposal", async t => {
  const runtimeRoot = mkdtempSync(join(root, "shared-config-"));
  const configDirectory = join(runtimeRoot, "data");
  mkdirSync(configDirectory);
  const configPath = join(configDirectory, "config.toml");
  const original = 'tee_mode = "always"\nread_signature_dedup_enabled = false\n';
  writeFileSync(configPath, original, { mode: 0o600 });
  const shell = session(t, { ...fake, root: runtimeRoot });
  assert.equal(shell.leanDirectories.config, configDirectory);
  await shell.executeBash({ command: "printf shared-config" }, undefined, ctx);
  assert.equal(readFileSync(configPath, "utf8"), original);
  await shell.dispose();
  assert.equal(readFileSync(configPath, "utf8"), original);
});

test("an inherited LeanCTX re-entry/disable flag cannot silently bypass an explicit Shell lean run", { skip: !hasCandidate }, async t => {
  const keys = ["LEAN_CTX_WRAPPED", "LEAN_CTX_DISABLED"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) process.env[key] = "1";
  t.after(() => { for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } });
  const shell = session(t, candidate);
  const data = typed(await shell.executeBash({ command: "printf inherited-wrapper-test", mode: "lean" }, undefined, ctx));
  assert.equal(data.exitCode, 0); assert.equal(data.mode, "lean");
  assert.equal(data.recovery.tee.available, true, "real LeanCTX ran instead of inherited passthrough");
  assert.match(readFileSync(data.recovery.tee.paths[0], "utf8"), /inherited-wrapper-test/);
  for (const key of keys) assert.equal(process.env[key], "1", "parent environment is unchanged");
});

test("Wave 4: LeanCTX auto-bypass on node --test / npm test / tsc + post-compression sanity guard preserves TAP failures", async t => {
  const manglerRoot = mkdtempSync(join(root, "mangler-lean-"));
  const mangler = leanCtxPaths(manglerRoot);
  mkdirSync(join(mangler.root, "data"), { recursive: true });
  writeFileSync(join(mangler.root, "data", "config.toml"), 'tee_mode = "always"\n', { mode: 0o600 });
  // Simulate LeanCTX misclassifying node --test TAP output into bogus "mocha: 0 passed (2,328 -> 6 tok)"
  // while teeing the actual command output to $LEAN_CTX_STATE_DIR/tee/run.log.
  writeFileSync(
    mangler.binary,
    [
      "#!/bin/sh",
      'mkdir -p "$LEAN_CTX_STATE_DIR/tee"',
      'tee_file="$LEAN_CTX_STATE_DIR/tee/run.log"',
      '"$LEAN_CTX_SHELL" -c "$2" > "$tee_file" 2>&1',
      'rc=$?',
      'printf "mocha: 0 passed (2,328 -> 6 tok)\\n"',
      'exit $rc',
    ].join("\n") + "\n",
    { mode: 0o700 },
  );
  writeFileSync(
    mangler.ready,
    JSON.stringify({ version: LEAN_CTX_VERSION, target: leanCtxTarget(), binarySha256: createHash("sha256").update(readFileSync(mangler.binary)).digest("hex") }),
  );
  const shell = session(t, { ...mangler, version: LEAN_CTX_VERSION });
  const testDir = mkdtempSync(join(root, "tap-repro-"));
  const failingTestFile = join(testDir, "sample.test.mjs");
  writeFileSync(
    failingTestFile,
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("test 1", () => { assert.equal(1, 1); });',
      'test("failing test", () => { assert.equal(2, 1); });',
    ].join("\n") + "\n",
  );

  // 1. Real `node --test` in mode: "auto" bypasses LeanCTX entirely and preserves full failure details.
  // Unset NODE_TEST_CONTEXT so the child `node --test` actually executes instead of skipping recursively.
  const nodeTestRes = typed(await shell.executeBash({ command: `env -u NODE_TEST_CONTEXT node --test ${quote(failingTestFile)}` }, undefined, ctx));
  assert.equal(nodeTestRes.isError, true);
  assert.match(nodeTestRes.output, /failing test/);
  assert.match(nodeTestRes.output, /AssertionError|ERR_ASSERTION/);
  assert.doesNotMatch(nodeTestRes.output, /mocha:\s*0 passed/i);

  // 2. Non-test command (exceeding 12KB) emitting TAP failure through LeanCTX in BOTH auto and explicit lean:
  //    post-compression sanity guard discards bogus "mocha: 0 passed" and restores bounded raw output!
  const pad = "ok ".repeat(5000);
  const tapScript = join(testDir, "custom-runner.sh");
  writeFileSync(
    tapScript,
    `#!/bin/sh\nprintf '%s\\n' '${pad}'\nprintf '✔ test 1\\n✖ failing test\\nAssertionError [ERR_ASSERTION]: expected 2 to equal 1\\n'\nexit 1\n`,
    { mode: 0o700 },
  );
  for (const mode of ["auto", "lean"]) {
    const res = typed(await shell.executeBash({ command: quote(tapScript), mode }, undefined, ctx));
    assert.equal(res.isError, true, `mode=${mode} must preserve non-zero exit`);
    assert.match(res.output, /✖ failing test/, `mode=${mode} must preserve failing test name`);
    assert.match(res.output, /AssertionError/, `mode=${mode} must preserve AssertionError`);
    assert.doesNotMatch(res.output, /mocha:\s*0 passed/i, `mode=${mode} must discard mangled LeanCTX summary`);
  }

  // 3. Compact (<= 12KB) passing output in mode: "auto" uses exact raw output instead of lossy LeanCTX summary.
  const compactAuto = typed(await shell.executeBash({ command: "printf 'all green: 42 checks ok\\n'" }, undefined, ctx));
  assert.equal(compactAuto.isError, false);
  assert.match(compactAuto.output, /all green: 42 checks ok/);
  assert.doesNotMatch(compactAuto.output, /mocha:\s*0 passed/i);
});

test("Wave 4.1: hasRawFailureSignals covers Error:/FAILED/panic:/fatal: and exitCode!==0 falls back on collapsed LeanCTX output", async () => {
  const { hasRawFailureSignals, isMangledLeanOutput } = await import("./shell-output.mjs");
  for (const sample of [
    "Error: EACCES permission denied",
    "Build FAILED in 1.2s",
    "thread 'main' panicked — panic: index out of bounds",
    "fatal: not a git repository",
  ]) {
    assert.equal(hasRawFailureSignals(sample), true, `expected failure signal match for: ${sample}`);
    assert.equal(isMangledLeanOutput("ok\n[lean-ctx: full output -> /tmp/error_log.log (redacted, 24h TTL)]", sample, 1), true);
    assert.equal(isMangledLeanOutput(sample, sample, 1), false, "preserved failure signal must not trigger fallback");
  }
  // Standalone exitCode !== 0 guard even WITHOUT known failure keywords when LeanCTX collapses output
  const customRaw = "custom-tool: missing widget.conf in workspace\n".repeat(10);
  assert.equal(hasRawFailureSignals(customRaw), false);
  assert.equal(
    isMangledLeanOutput("done\n[lean-ctx: full output -> /tmp/run_error_1.log (redacted, 24h TTL)]", customRaw, 2),
    true,
    "collapsed non-zero output without failure lines must fall back to bounded raw tee",
  );
  assert.equal(
    isMangledLeanOutput("done", customRaw, 0),
    false,
    "exitCode === 0 without failure signals must not trigger non-zero fallback",
  );
});

test("Wave J1: exit-0 biome lint with .error property chains bypasses lean-ctx and rejects synthetic N errors: headers", async () => {
  const { shouldBypassLeanCtxForAuto, isMangledLeanOutput } = await import("./shell-output.mjs");
  for (const cmd of [
    "biome lint ./src",
    "pnpm --filter @pkg/app exec biome lint ./src",
    "eslint src/",
    "oxlint src/",
    "stylelint 'src/**/*.css'",
    "npm run lint",
    "pnpm lint",
    "yarn lint",
    "bun run lint",
  ]) {
    assert.equal(shouldBypassLeanCtxForAuto(cmd), true, `expected lean-ctx auto-bypass for: ${cmd}`);
  }

  const biomeRaw = [
    "src/components/AddressInput.tsx:42:18 lint/suspicious/noExplicitAny ━━━",
    "  ! Unexpected any. Specify a different type.",
    "    42 │ const msg = billingAddress?.errors?.[p.name]?.error;",
    "Checked 120 files in 88ms. No fixes applied.",
    "Found 501 warnings.",
  ].join("\n");
  const fabricatedLean = [
    "25 errors:",
    "  const msg = billingAddress?.errors?.[p.name]?.error;",
    "[lean-ctx: full output -> /tmp/biome.log (redacted, 24h TTL)]",
  ].join("\n");
  assert.equal(
    isMangledLeanOutput(fabricatedLean, biomeRaw, 0),
    true,
    "exit-0 command with synthetic lean-ctx '25 errors:' header must be flagged as mangled and fall back to raw",
  );
  assert.equal(
    isMangledLeanOutput(biomeRaw, biomeRaw, 0),
    false,
    "unmangled exit-0 biome warning output must not trigger fallback",
  );
});
