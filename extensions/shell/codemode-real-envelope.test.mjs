import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  captureNativeCodemode,
  createCodemodeAdapter,
  getCodemodeBridge,
  getSharedCodemodeStore,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import {
  startCodemodeSocketBridge,
} from "./codemode-node-bridge.ts";
import { expandCodemodePatch } from "./codemode-patch.ts";
import { CARDS_TEXTBOOK } from "./codemode-textbook.ts";
import { ShellSession } from "./shell-session.ts";
import registerShellExtension from "./index.ts";
import { requireLeanCtxRuntime } from "./lean-ctx-runtime.mjs";

function makeSession(t) {
  const leanCtx = requireLeanCtxRuntime();
  const session = new ShellSession({ appendEntry() {} }, leanCtx);
  t.after(() => session.dispose());
  return session;
}

function makeNativeStub() {
  return {
    name: "codemode",
    description: "Run JavaScript that calls other tools.",
    parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    async execute() {
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
}

function initGitRepo(dir, branch = "main") {
  execFileSync("git", ["init", "-q", "-b", branch], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

test("P0-A: real Pi 1.6.0 AgentToolCallOutcome envelopes across Node 24 & Python 3 socket bridge", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-real-env-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const session = makeSession(t);
  registerShellBridgeOps({ session });

  // Verify legacy bare ToolResult AND real Pi 1.6.0 AgentToolCallOutcome envelopes end-to-end over startCodemodeSocketBridge
  const bareToolCalls = [];
  const bareBridge = await startCodemodeSocketBridge({
    ctx: {
      cwd: work,
      tools: [],
      async executeTool(name, args, opts) {
        bareToolCalls.push({ name, args, opts });
        if (name === "bare_struct_err") {
          return { content: [{ type: "text", text: "not found" }], structuredContent: { ok: false, code: "ENOENT" }, isError: true };
        }
        return { content: [{ type: "text", text: "bare plain" }], isError: false };
      },
    },
    getBridge: getCodemodeBridge,
    sharedStore: getSharedCodemodeStore(session, undefined, `bare-${work}`),
  });
  t.after(() => bareBridge.close());
  const { connect } = await import("node:net");
  const sendSock = (payload) => new Promise((resolve, reject) => {
    const s = connect(bareBridge.socketPath);
    let buf = "";
    s.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) { s.destroy(); resolve(JSON.parse(buf.slice(0, nl))); }
    });
    s.on("error", reject);
    s.on("connect", () => s.write(`${JSON.stringify(payload)}\n`));
  });
  assert.deepEqual(
    await sendSock({ id: "b1", token: bareBridge.token, kind: "tool", op: "bare_struct_err", args: {} }),
    { id: "b1", ok: true, value: { ok: false, code: "ENOENT" } },
  );
  assert.deepEqual(
    await sendSock({ id: "b2", token: bareBridge.token, kind: "tool", op: "bare_plain", args: {} }),
    { id: "b2", ok: true, value: "bare plain" },
  );
  assert.equal(bareToolCalls.every((c) => c.opts?.insideCodemode === true), true);

  // Full end-to-end socket bridge through Node 24 and Python 3 returning REAL Pi 1.6.0 AgentToolCallOutcome objects
  const observedCalls = [];
  let seq = 0;
  const makeCtx = (toolCallId) => ({
    cwd: work,
    toolCallId,
    tools: [{ name: "struct_ok" }, { name: "struct_err" }, { name: "text_ok" }, { name: "text_err" }],
    sessionManager: { getBranch: () => [], getSessionId: () => `real-env-${work}` },
    retainToolCalls() {
      const ac = new AbortController();
      return {
        signal: ac.signal,
        collectUnreported: (u) => ({ usage: u }),
        release: async () => {},
      };
    },
    async executeTool(name, args, options) {
      observedCalls.push({ name, args, options });
      const tc = { id: `${toolCallId}/${++seq}`, name, arguments: args };
      if (name === "struct_ok") {
        return {
          toolCall: tc,
          result: {
            content: [{ type: "text", text: "ignored when structuredContent exists" }],
            structuredContent: { ok: true, tag: "STRUCT_OK", echo: args?.v },
            details: { source: "real-pi" },
          },
          isError: false,
          durationMs: 2,
        };
      }
      if (name === "struct_err") {
        return {
          toolCall: tc,
          result: {
            content: [{ type: "text", text: "structured error text" }],
            structuredContent: { ok: false, error: "E_STRUCT_FAIL", retryable: true },
            details: {},
          },
          isError: true,
          durationMs: 3,
        };
      }
      if (name === "text_ok") {
        return {
          toolCall: tc,
          result: {
            content: [{ type: "text", text: `TEXT_OK:${args?.v ?? ""}` }],
            details: {},
          },
          isError: false,
        };
      }
      if (name === "text_err") {
        return {
          toolCall: tc,
          result: {
            content: [{ type: "text", text: "TEXT_ERR_DENIED" }],
            details: {},
          },
          isError: true,
        };
      }
      throw new Error(`Unexpected tool ${name}`);
    },
  });

  const adapter = createCodemodeAdapter(makeNativeStub(), session, { sessionKey: `real-env-${work}` });

  const nodeRes = await adapter.execute(
    "node-env",
    {
      interpreter: "node",
      code: `
        const sOk = await tools.struct_ok({ v: 7 });
        const sErr = await tools.struct_err({ v: 8 });
        const tOk = await tools.text_ok({ v: "abc" });
        let tErrMsg = null;
        try {
          await tools.text_err({});
        } catch (err) {
          tErrMsg = err.message;
        }
        return { sOk, sErr, tOk, tErrMsg };
      `,
    },
    undefined,
    undefined,
    makeCtx("tc-node-env"),
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map((b) => b.text).join("\n"));
  const nodeOut = JSON.parse(nodeRes.structuredContent.output.trim());
  assert.deepEqual(nodeOut, {
    sOk: { ok: true, tag: "STRUCT_OK", echo: 7 },
    sErr: { ok: false, error: "E_STRUCT_FAIL", retryable: true },
    tOk: "TEXT_OK:abc",
    tErrMsg: "TEXT_ERR_DENIED",
  });

  const pyRes = await adapter.execute(
    "py-env",
    {
      interpreter: "python3",
      code: `
import json
s_ok = jeito.tools("struct_ok", v=9)
s_err = jeito.tools("struct_err", v=10)
t_ok = jeito.tools("text_ok", v="xyz")
t_err_msg = None
try:
    jeito.tools("text_err")
except Exception as e:
    t_err_msg = str(e)
print(json.dumps({"sOk": s_ok, "sErr": s_err, "tOk": t_ok, "tErrMsg": t_err_msg}))
`,
    },
    undefined,
    undefined,
    makeCtx("tc-py-env"),
  );
  assert.notEqual(pyRes.isError, true, pyRes.content.map((b) => b.text).join("\n"));
  const pyOut = JSON.parse(pyRes.structuredContent.output.trim());
  assert.deepEqual(pyOut, {
    sOk: { ok: true, tag: "STRUCT_OK", echo: 9 },
    sErr: { ok: false, error: "E_STRUCT_FAIL", retryable: true },
    tOk: "TEXT_OK:xyz",
    tErrMsg: "TEXT_ERR_DENIED",
  });

  assert.ok(observedCalls.length >= 8);
  for (const call of observedCalls) {
    assert.equal(call.options?.insideCodemode, true, `expected insideCodemode:true on socket tool call ${call.name}`);
  }
});

test("Subproject frontend/node_modules & packages/*/node_modules ESM resolution from repo root", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-subproj-esm-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const fePkgDir = join(work, "frontend", "node_modules", "fake-playwright-sub");
  mkdirSync(fePkgDir, { recursive: true });
  writeFileSync(join(fePkgDir, "package.json"), JSON.stringify({ name: "fake-playwright-sub", type: "module", exports: "./index.mjs" }));
  writeFileSync(join(fePkgDir, "index.mjs"), 'export function browserName() { return "chromium-from-frontend"; }\n');

  const pkgUiDir = join(work, "packages", "ui", "node_modules", "fake-vite-pkg");
  mkdirSync(pkgUiDir, { recursive: true });
  writeFileSync(join(pkgUiDir, "package.json"), JSON.stringify({ name: "fake-vite-pkg", type: "module", exports: "./index.mjs" }));
  writeFileSync(join(pkgUiDir, "index.mjs"), 'export const bundler = "vite-from-packages-ui";\n');

  const session = makeSession(t);
  const adapter = createCodemodeAdapter(makeNativeStub(), session, { sessionKey: `subproj-${work}` });
  const ctx = {
    cwd: work,
    toolCallId: "tc-subproj",
    tools: [],
    sessionManager: { getBranch: () => [], getSessionId: () => `subproj-${work}` },
    retainToolCalls: () => ({ signal: new AbortController().signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} }),
    executeTool: async () => ({ toolCall: { id: "x", name: "x", arguments: {} }, result: { content: [] }, isError: false }),
  };

  const res = await adapter.execute(
    "subproj-1",
    {
      interpreter: "node",
      code: `
        import { browserName } from "fake-playwright-sub";
        import { bundler } from "fake-vite-pkg";
        return { browser: browserName(), bundler };
      `,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(res.isError, true, res.content.map((b) => b.text).join("\n"));
  assert.deepEqual(JSON.parse(res.structuredContent.output.trim()), {
    browser: "chromium-from-frontend",
    bundler: "vite-from-packages-ui",
  });

  // Missing bare package still fails cleanly with ERR_MODULE_NOT_FOUND
  const missing = await adapter.execute(
    "subproj-missing",
    { interpreter: "node", code: 'import "definitely-not-installed-pkg-xyz";' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(missing.isError, true);
  assert.match(missing.content.map((b) => b.text).join("\n"), /ERR_MODULE_NOT_FOUND|Cannot find package/);
});

test("Workspace cwd override on bash & codemode + // @patch _last with -OLD/+NEW and interpreter/cwd inheritance", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-cwd-patch-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const sub = join(work, "frontend");
  mkdirSync(sub, { recursive: true });
  initGitRepo(sub, "feat/frontend-cwd");
  writeFileSync(join(sub, "marker.txt"), "FRONTEND_MARKER_LINE\n");

  const hostCwdBefore = process.cwd();
  const session = makeSession(t);
  registerShellBridgeOps({ session });

  // 1. bash({ cwd }) runs in resolved directory without calling process.chdir()
  const bashOk = await session.executeBash({ command: "pwd && cat marker.txt", cwd: "frontend", mode: "raw" }, undefined, { cwd: work });
  assert.notEqual(bashOk.isError, true);
  assert.ok(bashOk.structuredContent.output.includes(realpathSync(sub)));
  assert.ok(bashOk.structuredContent.output.includes("FRONTEND_MARKER_LINE"));
  assert.equal(process.cwd(), hostCwdBefore, "bash cwd override must never call process.chdir()");

  await assert.rejects(
    session.executeBash({ command: "pwd", cwd: "nonexistent-dir", mode: "raw" }, undefined, { cwd: work }),
    /cwd does not exist/,
  );

  // 2. codemode({ interpreter: "node", cwd: "frontend" }) propagates effectiveCwd to Node spawn, git_query, fs.readLines, and nested tools.bash
  const nestedBashCalls = [];
  const adapter = createCodemodeAdapter(makeNativeStub(), session, { sessionKey: `cwd-patch-${work}` });
  const makeCtx = (toolCallId) => ({
    cwd: work,
    toolCallId,
    tools: [{ name: "bash" }, { name: "read" }],
    sessionManager: { getBranch: () => [], getSessionId: () => `cwd-patch-${work}` },
    retainToolCalls: () => ({ signal: new AbortController().signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} }),
    async executeTool(name, args, options) {
      if (name === "bash") {
        nestedBashCalls.push({ args, options });
        return {
          toolCall: { id: `${toolCallId}/b1`, name: "bash", arguments: args },
          result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, receivedCwd: args?.cwd ?? options?.cwd } },
          isError: false,
        };
      }
      return { toolCall: { id: `${toolCallId}/o1`, name, arguments: args }, result: { content: [{ type: "text", text: "ok" }] }, isError: false };
    },
  });

  // Failing Node cell in cwd: "frontend" (saved as cm-1 with interpreter:"node" & cwd:sub)
  const failedNode = await adapter.execute(
    "cwd-fail-1",
    {
      interpreter: "node",
      cwd: "frontend",
      code: [
        'const st = await git.status();',
        'const lines = await fs.readLines("marker.txt");',
        'const nested = await tools.bash({ command: "pwd" });',
        'const brokenVal = MISSING_IDENT;',
        'return { cwd: process.cwd(), branch: st.branch, line: lines.lines[0].text, nestedCwd: nested.receivedCwd, val: brokenVal };',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx("tc-cwd-fail-1"),
  );
  assert.equal(failedNode.isError, true);
  assert.equal(failedNode.details.cellId, "cm-1");
  assert.equal(process.cwd(), hostCwdBefore, "codemode cwd override must never call process.chdir()");

  // 3. Patch with // @patch _last + top-level -OLD/+NEW, OMITTING both interpreter and cwd!
  const patchedRes = await adapter.execute(
    "cwd-patch-2",
    {
      code: [
        "// @patch _last",
        "-const brokenVal = MISSING_IDENT;",
        "+const brokenVal = 42;",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx("tc-cwd-patch-2"),
  );
  assert.notEqual(patchedRes.isError, true, patchedRes.content.map((b) => b.text).join("\n"));
  assert.equal(patchedRes.details.cellId, "cm-2");
  const patchedOut = JSON.parse(patchedRes.structuredContent.output.trim());
  assert.equal(realpathSync(patchedOut.cwd), realpathSync(sub));
  assert.equal(patchedOut.branch, "feat/frontend-cwd");
  assert.equal(patchedOut.line, "FRONTEND_MARKER_LINE");
  assert.equal(realpathSync(patchedOut.nestedCwd), realpathSync(sub));
  assert.equal(patchedOut.val, 42);
  assert.equal(nestedBashCalls.length >= 1, true);

  // Verify load("_last") still holds the successful JSON return value from cm-2
  const sharedStore = getSharedCodemodeStore(session, makeCtx("tc-check"), `cwd-patch-${work}`);
  assert.deepEqual(sharedStore.get("_last")?.val, 42);

  // 4. Python 3 also respects cwd override
  const pyCwdRes = await adapter.execute(
    "py-cwd-1",
    {
      interpreter: "python3",
      cwd: "frontend",
      code: 'import os, json\nprint(json.dumps({"cwd": os.getcwd()}))\n',
    },
    undefined,
    undefined,
    makeCtx("tc-py-cwd-1"),
  );
  assert.notEqual(pyCwdRes.isError, true, pyCwdRes.content.map((b) => b.text).join("\n"));
  assert.equal(realpathSync(JSON.parse(pyCwdRes.structuredContent.output.trim()).cwd), realpathSync(sub));

  // 5. Explicit REPLACE MATCH: works and rejects missing / ambiguous matches
  const cellSource = "const a = 1;\nconst b = 2;\nconst a = 1;\nreturn a + b;";
  assert.equal(
    expandCodemodePatch("// @patch _last\nREPLACE MATCH:\n-const b = 2;\n+const b = 20;", () => cellSource),
    "const a = 1;\nconst b = 20;\nconst a = 1;\nreturn a + b;",
  );
  assert.throws(
    () => expandCodemodePatch("// @patch _last\n-const a = 1;\n+const a = 9;", () => cellSource),
    /matched 2 locations/,
  );
  assert.throws(
    () => expandCodemodePatch("// @patch _last\nREPLACE MATCH:\n-const z = 99;\n+const z = 1;", () => cellSource),
    /not found/,
  );
});

test("P0-B: capability-safe __jeito_rt in --tools codemode,read subagent across QuickJS & Node 24 socket bridge", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-cap-safe-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  initGitRepo(work, "main");
  const session = makeSession(t);
  registerShellBridgeOps({ session });

  const globalPiIndex = join(dirname(dirname(process.execPath)), "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  const piSdk = existsSync(globalPiIndex) ? await import(pathToFileURL(globalPiIndex).href) : await import("@earendil-works/pi-coding-agent");
  const readTool = {
    name: "read",
    description: "mock read",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    outputSchema: { type: "object", additionalProperties: true },
    async execute(_id, p) {
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, path: p?.path } };
    },
  };
  const stubPi = { on() {}, appendEntry() {}, registerTool() {}, registerMessageRenderer() {}, getAllTools: () => [readTool], getActiveTools: () => ["read"], getPendingNamespaces: () => [] };
  const native = typeof piSdk.createCodemodeExtension === "function"
    ? captureNativeCodemode(stubPi, piSdk.createCodemodeExtension())
    : makeNativeStub();

  const adapter = createCodemodeAdapter(native, session, { sessionKey: `cap-safe-${work}` });
  const restrictedTools = [readTool]; // No __jeito_rt, no edit, no write!
  const makeRestrictedCtx = (toolCallId) => ({
    cwd: work,
    toolCallId,
    tools: restrictedTools,
    sessionManager: { getBranch: () => [], getSessionId: () => `cap-safe-${work}` },
    modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
    retainToolCalls: () => ({ signal: new AbortController().signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} }),
    executeTool: async (name, args) => {
      if (name === "read") {
        const res = await readTool.execute("r1", args);
        return { toolCall: { id: "r1", name, arguments: args }, result: res, isError: false };
      }
      throw new Error(`Tool ${name} not allowed in restricted subagent`);
    },
  });

  // Node 24 socket bridge in restricted subagent: read-only git/spill/store SUCCEED, tx.* REFUSED
  const nodeRo = await adapter.execute(
    "cap-node-ro",
    {
      interpreter: "node",
      code: `
        const st = await git.status();
        const ev = await spill.put({ ok: 1 }, "cap");
        const v = await spill.get(ev.id, "ok");
        store("cap_k", v);
        let txErr = null;
        try {
          await tx.transaction(async (t) => { await t.write("nope.txt", "x"); });
        } catch (err) {
          txErr = err.message;
        }
        return { branch: st.branch, v, loaded: load("cap_k"), txErr };
      `,
    },
    undefined,
    undefined,
    makeRestrictedCtx("tc-cap-node"),
  );
  assert.notEqual(nodeRo.isError, true, nodeRo.content.map((b) => b.text).join("\n"));
  const nodeRoOut = JSON.parse(nodeRo.structuredContent.output.trim());
  assert.equal(nodeRoOut.branch, "main");
  assert.equal(nodeRoOut.v, 1);
  assert.equal(nodeRoOut.loaded, 1);
  assert.match(nodeRoOut.txErr, /requires 'edit' or 'write' tool permission/i);
  assert.deepEqual(restrictedTools.map((x) => x.name), ["read"], "provider-facing tools[] must remain untouched");

  // QuickJS in restricted subagent (when Pi native codemode is installed)
  if (typeof piSdk.createCodemodeExtension === "function") {
    const qjsRo = await adapter.execute(
      "cap-qjs-ro",
      {
        code: `
          const st = await git.status();
          const loaded = load("cap_k");
          let txErr = null;
          try {
            await tx.transaction(async (t) => { await t.write("nope2.txt", "x"); });
          } catch (err) {
            txErr = err.message;
          }
          return { branch: st.branch, loaded, txErr };
        `,
      },
      undefined,
      undefined,
      makeRestrictedCtx("tc-cap-qjs"),
    );
    assert.notEqual(qjsRo.isError, true, qjsRo.content.map((b) => b.text).join("\n"));
    const txt = qjsRo.content.map((b) => b.text).join("\n");
    const parsed = JSON.parse(txt.slice(txt.indexOf("{")));
    assert.equal(parsed.branch, "main");
    assert.equal(parsed.loaded, 1);
    assert.match(parsed.txErr, /requires 'edit' or 'write' tool permission/i);
    assert.deepEqual(restrictedTools.map((x) => x.name), ["read"]);
  }
});

test("jobs(wait: 0) anti-spin coalescing, contradictory background+wait note, finished-job receipts, and textbook/prose cleanup", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-jobs-spin-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const session = makeSession(t);

  // 1. Textbook & jobs parameter prose cleanup
  assert.equal(CARDS_TEXTBOOK.includes("read core domain files step-by-step"), false);
  assert.ok(CARDS_TEXTBOOK.includes("Batch independent lookups & multi-step transforms here"));

  const registered = new Map();
  registerShellExtension({
    registerTool(def) { registered.set(def.name, def); },
    on() {},
    appendEntry() {},
    registerEntryRenderer() {},
  });
  const jobsTool = registered.get("jobs");
  const bashTool = registered.get("bash");
  assert.ok(jobsTool && bashTool);
  assert.equal(jobsTool.parameters.properties.wait.description.includes("wait: 0"), false, "jobs wait prose must not encourage wait: 0 polling");
  assert.equal(bashTool.parameters.properties.cwd.type, "string");

  // 2. bash({ background: true, wait: 15 }) honors soft-wait: fast command completes inline without error
  const bgSoft = await session.executeBash({ command: "sleep 0.1; echo done-soft-wait", background: true, wait: 15, mode: "raw" }, undefined, { cwd: work });
  assert.equal(bgSoft.details.exitCode, 0);
  assert.match(bgSoft.structuredContent.output, /done-soft-wait/);

  // 3. jobs(wait: 0) anti-spin coalescing: poll #1 immediate, poll #2 coalesces and wakes up early on output!
  const started = await session.executeBash(
    { command: `node -e 'setTimeout(() => { process.stdout.write("WOKE_EARLY\\n"); }, 500); setTimeout(() => {}, 3000);'`, background: true, mode: "raw" },
    undefined,
    { cwd: work },
  );
  const spinJobId = started.details.jobId;
  const p1Start = Date.now();
  const poll1 = await session.executeJobs({ id: spinJobId, wait: 0 });
  assert.ok(Date.now() - p1Start < 400, "first wait:0 poll should return immediately");
  assert.equal(poll1.content[0].text.includes("coalesced 15s soft-wait"), false);

  const p2Start = Date.now();
  const poll2 = await session.executeJobs({ id: spinJobId, wait: 0 });
  const p2Elapsed = Date.now() - p2Start;
  const firstLine = poll2.content[0].text.split("\n")[0];
  assert.match(firstLine, /\(coalesced 15s soft-wait on running job\)/);
  assert.match(poll2.content[0].text, /\[Hint: pass wait: 60, untilMatch:/);
  assert.ok(p2Elapsed >= 250 && p2Elapsed < 3500, `expected coalesced poll to wake immediately on new output, took ${p2Elapsed}ms`);
  assert.match(poll2.structuredContent.output, /WOKE_EARLY/);

  await session.executeJobs({ id: spinJobId, signal: "term" });

  // 4. Finished-job receipt rides on next bash/jobs/codemode result (drained once, zero unsolicited standalone messages)
  const bgFail = await session.executeBash({ command: "echo bg-err; exit 3", background: true, mode: "raw" }, undefined, { cwd: work });
  const bgFailId = bgFail.details.jobId;
  await session.jobs.get(bgFailId).done;

  const nextBash = await session.executeBash({ command: "echo next-fg", mode: "raw" }, undefined, { cwd: work });
  assert.match(nextBash.content[0].text, new RegExp(`\\[${bgFailId} exited 3\\]`));

  // Receipt was drained once and does not repeat on the following call
  const secondBash = await session.executeBash({ command: "echo second-fg", mode: "raw" }, undefined, { cwd: work });
  assert.equal(secondBash.content[0].text.includes(`[${bgFailId} exited 3]`), false);
});
