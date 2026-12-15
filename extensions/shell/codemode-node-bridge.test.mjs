import assert from "node:assert/strict";
import { existsSync, mkdtempSync, statSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  CODEMODE_MAX_OUTPUT_BYTES,
  CODEMODE_MAX_OUTPUT_TOKENS,
  CapabilityLedger,
  captureNativeCodemode,
  createCodemodeAdapter,
  getCodemodeBridge,
  getSharedCodemodeStore,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { buildFailureFooter } from "./codemode-patch.ts";
import { startCodemodeSocketBridge } from "./codemode-node-bridge.ts";
import { ShellSession } from "./shell-session.ts";

function nativeDefinition(overrides = {}) {
  return {
    name: "codemode",
    description: "native codemode",
    promptSnippet: "snippet",
    promptGuidelines: ["rule"],
    parameters: { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "string" } } },
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    ...overrides,
  };
}

function makeFakeModelRegistry() {
  return {
    getModelsOfType: () => [{ provider: "openrouter", id: "liquid/d1.2" }],
    async getAvailableOfType() { return [{ provider: "openrouter", id: "liquid/d1.2" }]; },
    getModelOfType(_type, provider, id) {
      if (provider === "openrouter" && id === "liquid/d1.2") return { provider, id };
      return undefined;
    },
    async classify(_model, context) {
      const answers = {};
      for (const qKey of Object.keys(context.questions ?? {})) {
        const idxKey = qKey.replace(/^q_/, "item_");
        const val = String(context.state?.[idxKey] ?? context.state?.text ?? "");
        const prob = val.includes("SSE_STREAM") ? 0.96 : val.includes("BATCH_EVAL") ? 0.68 : 0.12;
        answers[qKey] = { type: "bool", probability: prob, answer: prob >= 0.5 };
      }
      return { stopReason: "stop", answers };
    },
  };
}

async function loadRealQuickJsNative() {
  const globalPiIndex = join(
    dirname(dirname(process.execPath)),
    "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js",
  );
  const piSdk = existsSync(globalPiIndex)
    ? await import(pathToFileURL(globalPiIndex).href)
    : await import("@earendil-works/pi-coding-agent");
  if (typeof piSdk.createCodemodeExtension !== "function") return null;
  const stubPi = {
    on() {},
    appendEntry() {},
    registerTool() {},
    registerMessageRenderer() {},
    getAllTools: () => [],
    getActiveTools: () => [],
    getPendingNamespaces: () => [],
  };
  return captureNativeCodemode(stubPi, piSdk.createCodemodeExtension());
}

test("P1 #1+#2+#6: Node 24 & Python 3 Unix-socket bridge calls tools.read + s1.rank + store() under retainToolCalls() and shares store with QuickJS", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-p1-bridge-"));
  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  writeFileSync(join(work, "spec.txt"), "SSE_STREAM endpoint\nBATCH_EVAL endpoint\n");
  registerShellBridgeOps({ session });

  const realNative = await loadRealQuickJsNative();
  const ledger = new CapabilityLedger();
  const adapter = createCodemodeAdapter(realNative ?? nativeDefinition(), session, { capabilityLedger: ledger });

  let retainCount = 0;
  let releaseCount = 0;
  let inFlightToolCalls = 0;
  let releasedWhileInFlight = false;
  const executedTools = [];

  const makeCtx = (toolCallId) => {
    const controller = new AbortController();
    return {
      cwd: work,
      toolCallId,
      tools: [{ name: "__jeito_rt" }],
      sessionManager: { getBranch: () => [], getSessionId: () => `p1-bridge-${work}` },
      modelRegistry: makeFakeModelRegistry(),
      retainToolCalls() {
        retainCount++;
        return {
          signal: controller.signal,
          collectUnreported: (baseUsage) => ({ usage: baseUsage }),
          async release() {
            if (inFlightToolCalls > 0) releasedWhileInFlight = true;
            releaseCount++;
          },
        };
      },
      async executeTool(name, args) {
        executedTools.push({ name, args });
        inFlightToolCalls++;
        try {
          await new Promise(r => setTimeout(r, 15));
          if (name === "read") {
            return {
              content: [{ type: "text", text: `[${args.path}#AABBCCDD]\n1:SSE_STREAM endpoint\n2:BATCH_EVAL endpoint` }],
              structuredContent: {
                ok: true,
                status: "success",
                path: args.path,
                hash: "AABBCCDD",
                text: `[${args.path}#AABBCCDD]\n1:SSE_STREAM endpoint\n2:BATCH_EVAL endpoint`,
              },
            };
          }
          if (name === "__jeito_rt") {
            const fn = getCodemodeBridge().get(args.op);
            const value = await fn(args.args ?? {}, { cwd: work });
            return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
          }
          return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, name } };
        } finally {
          inFlightToolCalls--;
        }
      },
    };
  };

  // 1. Node 24 calls tools.read + s1.rank + spill.put/get + store("k", { from: "node", top })
  const nodeScript = [
    'const r = await tools.read({ path: "spec.txt" });',
    'const ranked = await s1.rank(["NOISE", "SSE_STREAM endpoint", "BATCH_EVAL endpoint"], "SSE streaming", { topK: 2 });',
    'const ev = await spill.put({ items: ranked }, "ranked");',
    'const topItem = await spill.get(ev.id, "items[0].item");',
    'store("k", { from: "node", hash: r.hash, top: topItem, rawFirst: r.rawText.split("\\n")[0] });',
    'console.log(JSON.stringify({ hash: r.hash, top: topItem, loadedInNode: load("k") }));',
  ].join("\n");

  const nodeRes = await adapter.execute("node-1", { interpreter: "node", code: nodeScript }, undefined, undefined, makeCtx("tc-node-1"));
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map(b => b.text).join("\n"));
  const nodeOut = JSON.parse(nodeRes.structuredContent.output.trim());
  assert.equal(nodeOut.hash, "AABBCCDD");
  assert.equal(nodeOut.top, "SSE_STREAM endpoint");
  assert.equal(nodeOut.loadedInNode.rawFirst, "SSE_STREAM endpoint");
  assert.equal(retainCount, 1);
  assert.equal(releaseCount, 1);
  assert.equal(releasedWhileInFlight, false, "lease must not release while socket tool calls are still in flight");
  assert.equal(nodeRes.details.capabilityCounts.read, 1);
  assert.equal(nodeRes.details.capabilityCounts["s1.rank"], 1);
  assert.equal(nodeRes.details.capabilityCounts["spill.put"], 1);
  assert.equal(nodeRes.details.capabilityCounts["spill.get"], 1);
  assert.equal(nodeRes.details.cellId, "cm-1");

  // 2. Python 3 (zero-import builtins.jeito AND import jeito) reads Node's store("k"), calls read & s1_rank, stores "py_k"
  const pyScript = [
    "import json",
    "import jeito as jeito_mod",
    'from_node = jeito.load("k")',
    'read_res = jeito.tools("read", path="spec.txt")',
    'ranked = jeito_mod.s1_rank(["NOISE", "SSE_STREAM endpoint"], "SSE streaming", topK=1)',
    'jeito.store("py_k", {"from": "python", "top": ranked[0]["item"]})',
    'print(json.dumps({"from_node": from_node, "hash": read_res["hash"], "py_top": ranked[0]["item"]}))',
  ].join("\n");

  const pyRes = await adapter.execute("py-1", { interpreter: "python3", code: pyScript }, undefined, undefined, makeCtx("tc-py-1"));
  assert.notEqual(pyRes.isError, true, pyRes.content.map(b => b.text).join("\n"));
  const pyOut = JSON.parse(pyRes.structuredContent.output.trim());
  assert.equal(pyOut.from_node.from, "node");
  assert.equal(pyOut.from_node.top, "SSE_STREAM endpoint");
  assert.equal(pyOut.hash, "AABBCCDD");
  assert.equal(pyOut.py_top, "SSE_STREAM endpoint");
  assert.equal(pyRes.details.capabilityCounts.read, 1);
  assert.equal(pyRes.details.capabilityCounts["s1.rank"], 1);
  assert.equal(pyRes.details.sessionCapabilityCounts.read, 2);
  assert.equal(pyRes.details.sessionCapabilityCounts["s1.rank"], 2);
  assert.equal(pyRes.details.cellId, "cm-2");

  // 3. Real QuickJS reads BOTH Node's store("k") and Python's store("py_k") synchronously via load(), AND writes store("qjs_k", ...) back!
  if (realNative) {
    const qjsRes = await adapter.execute(
      "qjs-1",
      { code: 'const a = load("k"); const b = load("py_k"); store("qjs_k", { from: "quickjs", seenNode: a?.from, seenPy: b?.from }); return { a, b };' },
      undefined,
      undefined,
      makeCtx("tc-qjs-1"),
    );
    assert.notEqual(qjsRes.isError, true, qjsRes.content.map(b => b.text).join("\n"));
    const qjsText = qjsRes.content.map(b => b.text).join("\n");
    assert.match(qjsText, /"from":\s*"node"/);
    assert.match(qjsText, /"from":\s*"python"/);
    assert.match(qjsText, /SSE_STREAM endpoint/);
    assert.equal(qjsRes.details.cellId, "cm-3");

    // 4. Node 24 immediately reads QuickJS's store("qjs_k") on the next turn!
    const nodeReadBack = await adapter.execute(
      "node-2",
      { interpreter: "node", code: 'console.log(JSON.stringify(load("qjs_k")));' },
      undefined,
      undefined,
      makeCtx("tc-node-2"),
    );
    assert.notEqual(nodeReadBack.isError, true);
    assert.deepEqual(JSON.parse(nodeReadBack.structuredContent.output.trim()), {
      from: "quickjs",
      seenNode: "node",
      seenPy: "python",
    });
  }

  // 5. Backgrounded bridged Node 24 job retains its tool-call lease until child exits + in-flight RPC settles, and reports collectUnreported!
  let bgCollected = 0;
  let bgReleased = 0;
  const bgCtx = {
    ...makeCtx("tc-bg-node"),
    retainToolCalls() {
      const c = new AbortController();
      return {
        signal: c.signal,
        collectUnreported(baseUsage) {
          bgCollected++;
          return { calls: { calls: [{ id: "inner-1", name: "read", status: "ok" }], complete: true }, usage: baseUsage };
        },
        async release() {
          assert.equal(inFlightToolCalls, 0, "background job lease must not release while in-flight RPCs exist");
          bgReleased++;
        },
      };
    },
  };
  const bgAdapter = createCodemodeAdapter(nativeDefinition(), session, { foregroundWaitSeconds: 0.05 });
  const bgReceipt = await bgAdapter.execute(
    "bg-1",
    {
      interpreter: "node",
      background: true,
      code: 'await new Promise(r => setTimeout(r, 70)); const r = await tools.read({ path: "spec.txt" }); console.log("BG_HASH=" + r.hash);',
    },
    undefined,
    undefined,
    bgCtx,
  );
  assert.equal(bgReceipt.structuredContent.status, "running");
  const bgJobId = bgReceipt.structuredContent.jobId;
  assert.equal(bgReleased, 0, "lease must remain held while background Node job is still running");
  const bgFinal = await session.executeJobs({ id: bgJobId, wait: 5 });
  assert.equal(bgFinal.structuredContent.status, "completed");
  assert.match(bgFinal.structuredContent.output, /BG_HASH=AABBCCDD/);
  assert.equal(bgReleased, 1, "lease must release cleanly once background Node job settles");
  assert.ok(bgCollected >= 1, "collectNativeCalls must invoke lease.collectUnreported");
});
test("P1 #1 safety & deadlock guards: rejects recursive tools.codemode, __jeito_rt bypass, self jobs(), bad token, and preserves <55-byte 0o600 socket path", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-p1-guards-"));
  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  registerShellBridgeOps({ session });
  const disallowedCalls = [];
  const ctx = {
    cwd: work,
    toolCallId: "tc-guard",
    retainToolCalls() {
      const c = new AbortController();
      return { signal: c.signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} };
    },
    async executeTool(name, args) {
      disallowedCalls.push({ name, args });
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
    },
  };

  // Direct bridge socket assertions: path length < 55 bytes, 0o600 permissions, auth token enforcement, self-job guard
  const sharedStore = getSharedCodemodeStore(session, ctx, "guard-test");
  const handle = await startCodemodeSocketBridge({
    ctx,
    getBridge: getCodemodeBridge,
    sharedStore,
    getSelfJobId: () => "job-77",
  });
  try {
    assert.ok(Buffer.byteLength(handle.socketPath, "utf8") < 55, `socketPath too long for macOS sun_path: ${handle.socketPath}`);
    assert.equal(statSync(handle.socketPath).mode & 0o777, 0o600, "socket must be 0o600");
    assert.equal(statSync(handle.socketDir).mode & 0o777, 0o700, "socketDir must be 0o700");

    const sendRaw = (obj) => new Promise((resolve, reject) => {
      const s = createConnection(handle.socketPath);
      let buf = "";
      s.on("data", (d) => {
        buf += d.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          s.end();
          resolve(JSON.parse(buf.slice(0, nl)));
        }
      });
      s.on("error", reject);
      s.write(JSON.stringify(obj) + "\n");
    });

    const badToken = await sendRaw({ id: "1", token: "wrong-token", kind: "tool", op: "read", args: {} });
    assert.equal(badToken.ok, false);
    assert.match(badToken.error, /Unauthorized/i);

    const recCodemode = await sendRaw({ id: "2", token: handle.token, kind: "tool", op: "codemode", args: { code: "1+1" } });
    assert.equal(recCodemode.ok, false);
    assert.match(recCodemode.error, /Recursive codemode/i);

    const rawBypass = await sendRaw({ id: "3", token: handle.token, kind: "tool", op: "__jeito_rt", args: { op: "spill.list" } });
    assert.equal(rawBypass.ok, false);
    assert.match(rawBypass.error, /__jeito_rt.*disallowed/i);

    const selfJob = await sendRaw({ id: "4", token: handle.token, kind: "tool", op: "jobs", args: { id: "job-77", wait: 10 } });
    assert.equal(selfJob.ok, false);
    assert.match(selfJob.error, /Self-referential jobs/i);

    const unapprovedBridge = await sendRaw({ id: "5", token: handle.token, kind: "bridge", op: "evil.exec", args: {} });
    assert.equal(unapprovedBridge.ok, false);
    assert.match(unapprovedBridge.error, /allowlist/i);

    assert.equal(disallowedCalls.length, 0, "blocked requests must never reach ctx.executeTool");
  } finally {
    await handle.close();
    assert.equal(existsSync(handle.socketDir), false, "socketDir must be cleaned up on close");
  }

  // End-to-end inside interpreter: "node" attempting tools.codemode -> rejects cleanly with 0 deadlocks
  const adapter = createCodemodeAdapter(nativeDefinition(), session);
  const res = await adapter.execute(
    "node-rec",
    {
      interpreter: "node",
      code: 'try { await tools.codemode({ code: "1+1" }); console.log("BAD"); } catch (e) { console.log("CAUGHT:" + e.message); }',
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(res.isError, true);
  assert.match(res.structuredContent.output, /CAUGHT:Recursive codemode/i);
  assert.equal(disallowedCalls.length, 0);
});

test("P1 #4: fs.readJsonl reads external /tmp file while strictly refusing .env (direct & symlinked)", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-p1-work-"));
  const ext = mkdtempSync(join(tmpdir(), "jeito-p1-ext-"));
  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(ext, { recursive: true, force: true });
  });

  const extJsonl = join(ext, "external-events.jsonl");
  writeFileSync(extJsonl, [
    JSON.stringify({ id: 1, tag: "ok" }),
    JSON.stringify({ id: 2, tag: "target" }),
  ].join("\n") + "\n");
  writeFileSync(join(ext, ".env"), "TOP_SECRET=123\n");
  writeFileSync(join(work, ".env"), "LOCAL_SECRET=456\n");
  symlinkSync(join(ext, ".env"), join(work, "alias.jsonl"));

  registerShellBridgeOps({ session });
  const adapter = createCodemodeAdapter(nativeDefinition(), session);
  const ctx = {
    cwd: work,
    toolCallId: "tc-fs",
    retainToolCalls() {
      const c = new AbortController();
      return { signal: c.signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} };
    },
    async executeTool() { return { content: [{ type: "text", text: "ok" }] }; },
  };

  const script = [
    `const extRes = await fs.readJsonl(${JSON.stringify(extJsonl)}, { grep: "target" });`,
    'let localEnvErr = "", extEnvErr = "", linkEnvErr = "";',
    'try { await fs.readJsonl(".env"); } catch (e) { localEnvErr = e.message; }',
    `try { await fs.readJsonl(${JSON.stringify(join(ext, ".env"))}); } catch (e) { extEnvErr = e.message; }`,
    'try { await fs.readJsonl("alias.jsonl"); } catch (e) { linkEnvErr = e.message; }',
    'console.log(JSON.stringify({ rows: extRes.rows, totalLines: extRes.totalLines, complete: extRes.complete, localEnvErr, extEnvErr, linkEnvErr }));',
  ].join("\n");

  const res = await adapter.execute("node-fs", { interpreter: "node", code: script }, undefined, undefined, ctx);
  assert.notEqual(res.isError, true, res.content.map(b => b.text).join("\n"));
  const out = JSON.parse(res.structuredContent.output.trim());
  assert.equal(out.complete, true);
  assert.equal(out.totalLines, 2);
  assert.deepEqual(out.rows, [{ line: 2, data: { id: 2, tag: "target" } }]);
  assert.match(out.localEnvErr, /secret|credential/i);
  assert.match(out.extEnvErr, /secret|credential/i);
  assert.match(out.linkEnvErr, /secret|credential/i);
});

test("P1 #5: chained cm-1 (fail) -> // @patch cm-1 (succeeds, cm-2) -> // @patch cm-2 (succeeds, cm-3) + Node/Python exact ERROR_LINE + ANSI strip + 120s restoreStructured TTL", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-p1-cells-"));
  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  registerShellBridgeOps({ session });
  const adapter = createCodemodeAdapter(nativeDefinition(), session);
  const makeCtx = (id) => ({
    cwd: work,
    toolCallId: id,
    retainToolCalls() {
      const c = new AbortController();
      return { signal: c.signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} };
    },
    async executeTool() { return { content: [{ type: "text", text: "ok" }] }; },
  });

  // 1. Node error on line 3 highlights > 3: and strips ANSI SGR codes
  const nodeFailScript = [
    'console.log("\\x1b[31mRED_TEXT\\x1b[0m");',
    "const base = 10;",
    "throw new Error('BOOM_LINE_3');",
    "console.log(base);",
  ].join("\n");
  const r1 = await adapter.execute("c1", { interpreter: "node", code: nodeFailScript }, undefined, undefined, makeCtx("tc-c1"));
  assert.equal(r1.isError, true);
  assert.equal(r1.details.cellId, "cm-1");
  const r1Text = r1.content.map(b => b.text).join("\n");
  assert.ok(r1Text.includes("RED_TEXT"));
  assert.equal(/\x1b\[[0-9;]*m/.test(r1Text), false, "ANSI SGR codes must be stripped from Node output");
  assert.match(r1Text, /> 3: throw new Error\('BOOM_LINE_3'\);/, `Node failure excerpt must highlight line 3:\n${r1Text}`);
  assert.match(r1Text, /\/\/ @patch cm-1\nREPLACE 3:/);

  // 2. Patch cm-1 -> succeeds and mints cm-2 with [cell: cm-2]
  const r2 = await adapter.execute(
    "c2",
    { interpreter: "node", code: "// @patch cm-1\nREPLACE 3:\n+const delta = 32;\nREPLACE 4:\n+console.log(base + delta);" },
    undefined,
    undefined,
    makeCtx("tc-c2"),
  );
  assert.notEqual(r2.isError, true, r2.content.map(b => b.text).join("\n"));
  assert.equal(r2.details.cellId, "cm-2");
  const r2Text = r2.content.map(b => b.text).join("\n");
  assert.match(r2Text, /\b42\b/);
  assert.match(r2Text, /\[cm-2(?:#[0-9A-Fa-f]+)?[^\]]*patched[^\]]*\]/);
  assert.equal(r2Text.includes("[cell: cm-2]"), false, "must not emit duplicate [cell: cm-2] tag");

  // 3. Patch cm-2 (chained against updated lines!) -> succeeds and mints cm-3 with [cell: cm-3]
  const r3 = await adapter.execute(
    "c3",
    { interpreter: "node", code: "// @patch cm-2\nREPLACE 3:\n+const delta = 90;" },
    undefined,
    undefined,
    makeCtx("tc-c3"),
  );
  assert.notEqual(r3.isError, true, r3.content.map(b => b.text).join("\n"));
  assert.equal(r3.details.cellId, "cm-3");
  const r3Text = r3.content.map(b => b.text).join("\n");
  assert.match(r3Text, /\b100\b/);
  assert.match(r3Text, /\[cm-3(?:#[0-9A-Fa-f]+)?[^\]]*patched[^\]]*\]/);
  assert.equal(r3Text.includes("[cell: cm-3]"), false, "must not emit duplicate [cell: cm-3] tag");

  // 4. Python 3 runtime error on line 4 highlights > 4: and strips ANSI SGR codes
  const pyFailScript = [
    'print("\\x1b[32mPY_GREEN\\x1b[0m")',
    "x = 1",
    "y = 2",
    "raise RuntimeError('PY_BOOM_4')",
  ].join("\n");
  const r4 = await adapter.execute("c4", { interpreter: "python3", code: pyFailScript }, undefined, undefined, makeCtx("tc-c4"));
  assert.equal(r4.isError, true);
  assert.equal(r4.details.cellId, "cm-4");
  const r4Text = r4.content.map(b => b.text).join("\n");
  assert.ok(r4Text.includes("PY_GREEN"));
  assert.equal(/\x1b\[[0-9;]*m/.test(r4Text), false, "ANSI SGR codes must be stripped from Python output");
  assert.match(r4Text, /> 4: raise RuntimeError\('PY_BOOM_4'\)/, `Python failure excerpt must highlight line 4:\n${r4Text}`);

  // Direct unit check on buildFailureFooter for Node & Python stack formats
  const nodeFooter = buildFailureFooter("cm-9", "a\nb\nc\nd", "file:///tmp/cm-exec-1234.mjs:2\nError");
  assert.match(nodeFooter, /> 2: b/);
  const pyFooter = buildFailureFooter("cm-10", "a\nb\nc\nd", '  File "/tmp/cm-exec-5678.py", line 3, in <module>');
  assert.match(pyFooter, /> 3: c/);

  // 5. restoreStructured TTL is 120s (entry 30s old must still restore!)
  const LAST_STRUCTURED_KEY = Symbol.for("pi.agent.jeito.lastStructuredByCall.v1");
  const cache = (globalThis[LAST_STRUCTURED_KEY] ??= new Map());
  cache.set('read:{"path":"ttl-check.ts"}', {
    tool: "read",
    structured: { ok: true, path: "ttl-check.ts", hash: "11223344", text: "[ttl-check.ts#11223344]\n1:ok" },
    at: Date.now() - 30_000,
  });
  const restoreFn = getCodemodeBridge().get("tool.restoreStructured");
  const restored = await restoreFn({ tool: "read", args: { path: "ttl-check.ts" }, rawText: "" }, { cwd: work });
  assert.equal(restored.ok, true);
  assert.equal(restored.value.hash, "11223344");
});

test("P1 #3: 45KB JSON output packs cleanly into ev_xxx (< 48.8KB ACP ceiling) and spill.get slices intact", async (t) => {
  assert.equal(CODEMODE_MAX_OUTPUT_BYTES, 42_000);
  assert.equal(CODEMODE_MAX_OUTPUT_TOKENS, 10_500);

  const work = mkdtempSync(join(tmpdir(), "jeito-p1-45k-"));
  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  registerShellBridgeOps({ session });
  const adapter = createCodemodeAdapter(nativeDefinition(), session, { sessionKey: `p1-45k-${Date.now()}` });
  const makeCtx = (id) => ({
    cwd: work,
    toolCallId: id,
    sessionManager: { getSessionId: () => `p1-45k-sess` },
    retainToolCalls() {
      const c = new AbortController();
      return { signal: c.signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} };
    },
    async executeTool() { return { content: [{ type: "text", text: "ok" }] }; },
  });

  // Emit ~45KB JSON (exceeds 42KB ceiling, stays well under 48.8KB ACP guillotine after packing)
  const emit45k = [
    'const items = Array.from({ length: 180 }, (_, i) => ({ idx: i, name: `item_${i}.ts`, body: "x".repeat(210) }));',
    'console.log(JSON.stringify({ label: "acp-safe-45k", items }));',
  ].join("\n");

  const res = await adapter.execute("acp-1", { interpreter: "node", code: emit45k }, undefined, undefined, makeCtx("tc-acp-1"));
  assert.notEqual(res.isError, true);
  assert.equal(res.details.truncated, true);
  assert.match(res.details.evidenceId, /^ev_[0-9a-f]{8}$/);

  const fullText = res.content.map(b => b.text).join("\n");
  const byteLen = Buffer.byteLength(fullText, "utf8");
  assert.ok(byteLen <= 42_000, `packed output (${byteLen} B) must stay <= 42,000 B`);
  assert.ok(byteLen < 48_800, `packed output (${byteLen} B) must stay below 48.8KB ACP ceiling`);

  const manifestIdx = fullText.indexOf("\n\n[evidence: ");
  assert.ok(manifestIdx > 0, "must append [evidence: ...] manifest");
  const packedObj = JSON.parse(fullText.slice(0, manifestIdx).trim());
  assert.equal(packedObj.label, "acp-safe-45k");
  assert.equal(packedObj.complete, false);
  assert.equal(packedObj.items.__projectedArray, true);
  assert.equal(packedObj.items.totalCount, 180);
  assert.equal(packedObj.items.head.length, 5);
  assert.equal(packedObj.items.tail.length, 3);
  assert.equal(packedObj.items.fullIn, res.details.evidenceId);
  // Next turn in interpreter: "node" slices full spilled payload via spill.get()
  const evId = res.details.evidenceId;
  const sliceRes = await adapter.execute(
    "acp-2",
    { interpreter: "node", code: `const names = await spill.get(${JSON.stringify(evId)}, "items[175..179].name"); console.log(JSON.stringify(names));` },
    undefined,
    undefined,
    makeCtx("tc-acp-2"),
  );
  assert.notEqual(sliceRes.isError, true, sliceRes.content.map(b => b.text).join("\n"));
  assert.deepEqual(JSON.parse(sliceRes.structuredContent.output.trim()), [
    "item_175.ts",
    "item_176.ts",
    "item_177.ts",
    "item_178.ts",
    "item_179.ts",
  ]);
});
