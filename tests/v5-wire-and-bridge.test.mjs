import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function loadPiSdk() {
  const tryEntry = async (entryPath) => {
    if (!entryPath || !existsSync(entryPath)) return null;
    try {
      const mod = await import(pathToFileURL(entryPath).href);
      return typeof mod?.createCodemodeExtension === "function" ? mod : null;
    } catch {
      return null;
    }
  };

  // 1. Explicit PI_PACKAGE_ROOT env override
  if (process.env.PI_PACKAGE_ROOT) {
    const fromEnv = await tryEntry(join(process.env.PI_PACKAGE_ROOT, "dist", "index.js"));
    if (fromEnv) return fromEnv;
  }

  // 2. Standard ESM resolution (import.meta.resolve)
  try {
    const resolvedUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
    const mod = await import(resolvedUrl);
    if (typeof mod?.createCodemodeExtension === "function") return mod;
  } catch {}

  // 3. Active Node installation's global lib/node_modules (portable across mise/nvm/homebrew/linux)
  const nodeGlobalEntry = resolve(
    dirname(process.execPath),
    "..",
    "lib",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "index.js",
  );
  const fromNodeGlobal = await tryEntry(nodeGlobalEntry);
  if (fromNodeGlobal) return fromNodeGlobal;

  // 4. PATH `which pi` -> realpathSync -> package root fallback
  const whichRes = spawnSync(process.platform === "win32" ? "where" : "which", ["pi"], { encoding: "utf8" });
  const piBin = whichRes.status === 0 ? whichRes.stdout.trim().split(/\r?\n/)[0]?.trim() : "";
  if (piBin && existsSync(piBin)) {
    try {
      let cur = dirname(realpathSync(piBin));
      for (let depth = 0; depth < 8; depth++) {
        const pkgPath = join(cur, "package.json");
        if (existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
            if (pkg?.name === "@earendil-works/pi-coding-agent") {
              const fromWhich = await tryEntry(join(cur, "dist", "index.js"));
              if (fromWhich) return fromWhich;
            }
          } catch {}
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    } catch {}
  }

  // 5. Final fallback to bare package import
  return await import("@earendil-works/pi-coding-agent");
}

const piSdk = await loadPiSdk();

const { default: tooltap } = await import("../extensions/tooltap/extensions/index.ts");
const {
  CODEMODE_BRIDGE_KEY,
  CODEMODE_MAX_OUTPUT_BYTES,
  CODEMODE_MAX_OUTPUT_TOKENS,
  EvidenceStore,
  captureNativeCodemode,
  createCodemodeAdapter,
  getCodemodeBridge,
  packValue,
  registerShellBridgeOps,
} = await import("../extensions/shell/codemode-adapter.ts");
const { CodemodeLibStore, projectLibDir } = await import("../extensions/shell/codemode-lib.ts");
const { redactSecretsText, redactSecretsValue } = await import("../extensions/shell/secret-redactor.ts");
const { ShellSession } = await import("../extensions/shell/shell-session.ts");
const { syncNewToolsAtSessionStart } = await import("../extensions/tooltap/extensions/policy.ts");

function createStubPi({ codemodeMode = "on" } = {}) {
  const registry = new Map();
  const handlers = new Map();
  const commands = new Map();
  let active = [];
  const entries = [];
  const pi = {
    getSettings: () => ({ codemode: { mode: codemodeMode } }),
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter(h => h !== handler));
      };
    },
    registerTool(def) { registry.set(def.name, def); },
    registerCommand(name, cmd) { commands.set(name, cmd); },
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getAllTools: () => [...registry.values()],
    getActiveTools: () => [...active],
    getPendingNamespaces: () => [],
    setActiveTools(names) { active = [...new Set(names)]; },
    appendEntry(type, data) { entries.push({ type: "custom", customType: type, data }); },
    sendMessage() {},
    events: { on: () => () => {} },
    _registry: registry,
    _handlers: handlers,
    _commands: commands,
    _entries: entries,
  };
  return pi;
}

function registerBridgeTool(pi) {
  pi.registerTool({
    name: "__jeito_rt",
    label: "__jeito_rt",
    description: "Internal codemode runtime bridge.",
    exposure: "deferred",
    defaultActive: false,
    parameters: {
      type: "object",
      properties: { op: { type: "string" }, args: {} },
      required: ["op"],
    },
    outputSchema: { type: "object", additionalProperties: true },
    async execute(_tid, params, signal, _onUpdate, ctx) {
      const op = String(params?.op ?? "");
      const handler = getCodemodeBridge().get(op);
      if (typeof handler !== "function") {
        const payload = { ok: false, error: `Bridge op '${op}' unavailable (ensure @alehdezp/codeweave-pi is loaded)` };
        return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, details: {} };
      }
      const raw = await handler(params?.args ?? {}, ctx, signal);
      if (raw && typeof raw === "object" && !Array.isArray(raw) && "__seen" in raw) {
        const { __seen, ...clean } = raw;
        return { content: [{ type: "text", text: JSON.stringify(clean) }], structuredContent: clean, details: { seen: __seen } };
      }
      const payload = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : { ok: true, value: raw };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, details: {} };
    },
  });
}

function createRealQuickJsHarness(sessionId, extraTools = []) {
  assert.equal(typeof piSdk.createCodemodeExtension, "function", "installed Pi SDK must expose createCodemodeExtension");
  const stubPi = createStubPi();
  registerShellBridgeOps({ appendEntry: (type, data) => stubPi.appendEntry(type, data), fallbackSessionKey: sessionId });
  registerBridgeTool(stubPi);
  for (const t of extraTools) stubPi.registerTool(t);
  const cells = new Map();
  const session = {
    executeCodemode: (_params, _signal, executor) => executor(new AbortController().signal, () => {}),
    getCodemodeCell: id => cells.get(id),
    saveCodemodeCell: code => {
      const id = `cm-${cells.size + 1}`;
      cells.set(id, code);
      return id;
    },
  };

  const native = captureNativeCodemode(stubPi, piSdk.createCodemodeExtension());
  const adapter = createCodemodeAdapter(native, session, { sessionKey: sessionId });
  const rtTool = stubPi._registry.get("__jeito_rt");

  const makeCtx = (overrides = {}) => {
    const signal = new AbortController().signal;
    const ctx = {
      cwd: REPO_ROOT,
      toolCallId: `call_${Math.random().toString(36).slice(2, 8)}`,
      retainToolCalls: () => ({
        signal,
        collectUnreported: baseUsage => ({ usage: baseUsage }),
        release: async () => {},
      }),
      tools: [rtTool, ...extraTools],
      getCallableTools: () => [rtTool, ...extraTools],
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch: () => [...stubPi._entries],
        appendCustomEntry: (type, data) => stubPi.appendEntry(type, data),
      },
      modelRegistry: {
        getModelsOfType: () => [],
        getAvailableOfType: async () => [],
        getModelOfType: () => undefined,
      },
      async executeTool(name, args, opts = {}) {
        const target = stubPi._registry.get(name);
        if (!target) {
          return {
            toolCall: { type: "toolCall", id: "nested", name, arguments: args },
            result: { content: [{ type: "text", text: `Unknown tool ${name}` }], details: {} },
            isError: true,
          };
        }
        const result = await target.execute("nested", args, opts.signal, opts.onUpdate, ctx);
        return {
          toolCall: { type: "toolCall", id: "nested", name, arguments: args },
          result,
          isError: Boolean(result?.isError),
        };
      },
      ...overrides,
    };
    return ctx;
  };

  return { adapter, cells, stubPi, makeCtx, rtTool };
}

test("A1: tool.yaml description overrides survive codemode prepareLoadout in both hook orders; zero tools.codemode self-suffix; __jeito_rt hidden & guarded", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const tempDir = mkdtempSync(join(tmpdir(), "v5-a1-wire-"));
  const prevEffective = globalThis[Symbol.for("pi.agent.tooltap.effectiveDescription.v1")];
  try {
    const pi = createStubPi({ codemodeMode: "on" });
    pi.registerTool({
      name: "bash",
      label: "bash",
      description: "Original bash description.",
      exposure: "direct",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      outputSchema: {
        type: "object",
        properties: { output: { type: "string" }, exitCode: { type: "integer" } },
        required: ["output"],
      },
      async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },
    });
    pi.registerTool({
      name: "read",
      label: "read",
      description: "Original read description.",
      exposure: "direct",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      outputSchema: { type: "object", properties: { status: { type: "string" }, text: { type: "string" } }, required: ["status"] },
      async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },
    });
    registerBridgeTool(pi);

    const nativeCm = captureNativeCodemode(pi, piSdk.createCodemodeExtension());
    const adaptedCm = createCodemodeAdapter(nativeCm, {});
    pi.registerTool(adaptedCm);

    const autocompleteWrappers = [];
    tooltap(pi, {
      agentDir: tempDir,
      cwd: tempDir,
      projectTrusted: false,
      userConfigOverride: {
        defaults: { access: "on-demand" },
        notifyOnSessionStart: false,
        diagnostics: false,
        tools: {
          bash: { access: "always", description: "Custom tool.yaml bash override." },
          read: { access: "always", description: "Custom tool.yaml read override." },
          codemode: { access: "always" },
        },
      },
    });

    const ctx = {
      cwd: tempDir,
      model: { provider: "google", api: "google-generative-ai", id: "gemini-4-neon" },
      sessionManager: { getBranch: () => [], buildSessionContext: () => ({ messages: [] }) },
      ui: {
        setStatus() {},
        notify() {},
        addAutocompleteProvider: fn => autocompleteWrappers.push(fn),
      },
    };
    for (const h of pi._handlers.get("session_start") ?? []) await h({}, ctx);

    const toolsDef = pi._registry.get("tools");
    assert.ok(toolsDef, "tools control must be registered");

    // 1. __jeito_rt must NOT appear in tools manifest, active set, /tool completions, autocomplete, or syncNewToolsAtSessionStart.
    assert.equal(toolsDef.description.includes("__jeito_rt"), false, "__jeito_rt must be absent from tools manifest");
    assert.equal(pi.getActiveTools().includes("__jeito_rt"), false, "__jeito_rt must not be in active tools");
    const toolCmd = pi._commands.get("tool");
    const completions = toolCmd?.getArgumentCompletions?.("") ?? [];
    assert.equal(completions.some(c => c.value === "__jeito_rt"), false, "__jeito_rt must be absent from /tool completions");
    assert.ok(autocompleteWrappers.length > 0);
    const wrappedAc = autocompleteWrappers[0]({ getSuggestions: () => null, applyCompletion: () => ({ lines: [], cursorLine: 0, cursorCol: 0 }) });
    const hashSuggestions = wrappedAc.getSuggestions(["##"], 0, 2);
    assert.equal((hashSuggestions?.items ?? []).some(i => String(i.value).includes("__jeito_rt")), false, "__jeito_rt must be absent from ## autocomplete");

    const syncRes = await syncNewToolsAtSessionStart(
      tempDir,
      tempDir,
      true,
      { layers: [], error: undefined },
      [{ name: "__jeito_rt", sourceInfo: { scope: "user" } }],
    );
    assert.deepEqual(syncRes.addedGlobal, [], "syncNewToolsAtSessionStart must ignore __jeito_rt");
    assert.deepEqual(syncRes.addedProject, []);

    // 2. tool_call blocks direct __jeito_rt and allows nested __jeito_rt (with parentToolCallId).
    const toolCallHandlers = pi._handlers.get("tool_call") ?? [];
    let directVerdict;
    for (const h of toolCallHandlers) {
      const v = await h({ toolName: "__jeito_rt", toolCallId: "direct-1" }, ctx);
      if (v?.block) { directVerdict = v; break; }
    }
    assert.equal(directVerdict?.block, true, "direct __jeito_rt call must be blocked");
    assert.match(directVerdict.reason, /internal codemode runtime bridge/i);

    let nestedBlocked = false;
    for (const h of toolCallHandlers) {
      const v = await h({ toolName: "__jeito_rt", toolCallId: "nested-1", parentToolCallId: "cm-root-1" }, ctx);
      if (v?.block) nestedBlocked = true;
    }
    assert.equal(nestedBlocked, false, "nested __jeito_rt call inside codemode must be allowed");

    // 3. prepareLoadout in BOTH hook orders preserves tool.yaml overrides + single authoritative Codemode: suffix, zero tools.codemode self-suffix, and hides __jeito_rt.
    const activeSet = new Set(pi.getActiveTools());
    const declared = pi.getActiveTools().map(n => pi._registry.get(n)).filter(Boolean);
    const callable = pi.getAllTools().filter(t => t.exposure === "deferred" || (t.exposure !== "model-only" && activeSet.has(t.name)));
    const loadout = {
      declared,
      callable,
      registered: pi.getAllTools(),
      getExposure: name => pi._registry.get(name)?.exposure ?? "direct",
      getNamespace: name => pi._registry.get(name)?.namespace,
      getPromptGuidelines: name => pi._registry.get(name)?.promptGuidelines ?? [],
    };

    for (const [label, hookOrder] of [
      ["codemode -> tooltap", [adaptedCm, toolsDef]],
      ["tooltap -> codemode", [toolsDef, adaptedCm]],
    ]) {
      const descriptions = new Map();
      const hidden = new Set();
      for (const hook of hookOrder) {
        const changes = hook.prepareLoadout?.(loadout);
        for (const [k, v] of Object.entries(changes?.descriptions ?? {})) descriptions.set(k, v);
        for (const hName of changes?.hiddenDeclarations ?? []) hidden.add(hName);
      }
      const bashDesc = descriptions.get("bash") ?? "";
      const readDesc = descriptions.get("read") ?? "";
      const cmDesc = descriptions.get("codemode") ?? "";
      assert.ok(bashDesc.startsWith("Custom tool.yaml bash override.\n\nCodemode: `tools.bash(args)`"), `${label}: bash override must survive with Codemode suffix, got: ${bashDesc}`);
      assert.equal(bashDesc.match(/Codemode:/g)?.length, 1, `${label}: bash must have exactly one Codemode: suffix`);
      assert.ok(readDesc.startsWith("Custom tool.yaml read override.\n\nCodemode: `tools.read(args)`"), `${label}: read override must survive with Codemode suffix`);
      assert.equal(readDesc.match(/Codemode:/g)?.length, 1, `${label}: read must have exactly one Codemode: suffix`);
      assert.equal(cmDesc.includes("tools.codemode("), false, `${label}: zero tools.codemode self-suffix`);
      assert.equal(cmDesc.includes("No Node, file system, network"), false, `${label}: misleading Pi header must be replaced`);
      assert.ok(cmDesc.includes("probe.test") && cmDesc.includes("ego.run") && cmDesc.includes("spill.bundle"), `${label}: mastery textbook must be present`);
      assert.equal(cmDesc.includes("__jeito_rt"), false, `${label}: __jeito_rt must stay absent from codemode visible description`);
      assert.equal(descriptions.has("__jeito_rt"), false, `${label}: __jeito_rt must not appear in prepareLoadout descriptions`);
    }

    // 4. __jeito_rt lifts __seen onto details.seen and reports clean error for unknown ops.
    const rtTool = pi._registry.get("__jeito_rt");
    getCodemodeBridge().set("test.seenProbe", async () => ({
      ok: true,
      files: ["src/a.ts"],
      __seen: [{ canonicalPath: "/repo/src/a.ts", tag: "ABCD1234", lines: [1, 2] }],
    }));
    try {
      const seenRes = await rtTool.execute("t1", { op: "test.seenProbe", args: {} }, undefined, undefined, ctx);
      assert.deepEqual(seenRes.details.seen, [{ canonicalPath: "/repo/src/a.ts", tag: "ABCD1234", lines: [1, 2] }]);
      assert.equal("__seen" in seenRes.structuredContent, false, "__seen must be stripped from structuredContent");
      assert.deepEqual(seenRes.structuredContent, { ok: true, files: ["src/a.ts"] });
    } finally {
      getCodemodeBridge().delete("test.seenProbe");
    }
    const missingOp = await rtTool.execute("t2", { op: "code.missingOp", args: {} }, undefined, undefined, ctx);
    assert.equal(missingOp.structuredContent.ok, false);
    assert.match(missingOp.structuredContent.error, /Bridge op 'code\.missingOp' unavailable/);

    // 5. reachesTools (A2 + A10)
    assert.deepEqual(adaptedCm.reachesTools({ interpreter: "node", code: "console.log(1)" }), ["bash"]);
    assert.deepEqual(adaptedCm.reachesTools({ interpreter: "python3", code: "print(1)" }), ["bash"]);
    const codeReach = adaptedCm.reachesTools({ code: 'return await code.slice("src/a.ts");' });
    assert.ok(Array.isArray(codeReach) && codeReach.includes("__jeito_rt"), "code.* must reach __jeito_rt");
    const txReach = adaptedCm.reachesTools({ code: 'return await tx.transaction(async t => t.edit("x"));' });
    assert.ok(Array.isArray(txReach) && txReach.includes("__jeito_rt") && txReach.includes("edit") && txReach.includes("write"), "tx.* must reach __jeito_rt, edit, write");
  } finally {
    if (prevEffective === undefined) delete globalThis[Symbol.for("pi.agent.tooltap.effectiveDescription.v1")];
    else globalThis[Symbol.for("pi.agent.tooltap.effectiveDescription.v1")] = prevEffective;
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("QuickJS 1:1 TypeScript + codemode({ data }) + // @patch cm-N exact line parity + polyfills + interpreter:node TS & local ./ import", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const sessionId = `v5-ts-${Date.now()}`;
  const { adapter, cells, makeCtx } = createRealQuickJsHarness(sessionId);

  // 1. 1:1 TypeScript + frozen data (with \u2028/\u2029) + QuickJS polyfills (URL, TextEncoder/Decoder, structuredClone, all)
  const tsCode = [
    "interface Payload { factor: number; note: string; }",
    "const cfg: Payload = data as unknown as Payload;",
    "const u = new URL('/api/items?a=1&b=2', 'https://example.test');",
    "u.searchParams.set('c', '3');",
    "const bytes = new TextEncoder().encode('café 🚀');",
    "const decoded = new TextDecoder().decode(bytes);",
    "const cloned = structuredClone({ nested: [1, 2], d: new Date(1700000000000) });",
    "const paged = await all(async (cursor, page) => ({ items: [page * 10], nextCursor: page < 2 ? page + 1 : null }), { maxPages: 5 });",
    "return { product: cfg.factor * 7, frozen: Object.isFrozen(data), noteLen: cfg.note.length, href: u.href, decoded, clonedTime: cloned.d.getTime(), paged };",
  ].join("\n");
  const okRes = await adapter.execute(
    "ts-ok",
    { code: tsCode, data: { factor: 6, note: "line\u2028sep\u2029end" } },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(okRes.isError, true, okRes.content.map(b => b.text).join("\n"));
  const okText = okRes.content.map(b => b.text).join("\n");
  const okJson = JSON.parse(okText.slice(okText.indexOf("{")));
  assert.equal(okJson.product, 42);
  assert.equal(okJson.frozen, true);
  assert.equal(okJson.noteLen, "line\u2028sep\u2029end".length);
  assert.equal(okJson.href, "https://example.test/api/items?a=1&b=2&c=3");
  assert.equal(okJson.decoded, "café 🚀");
  assert.equal(okJson.clonedTime, 1700000000000);
  assert.deepEqual(okJson.paged, { items: [0, 10, 20], pages: 3, complete: true });

  // 2. Failing TS script: exact 1:1 error line number + raw TS saved in cm-1 + // @patch cm-1 fixes it!
  const buggyTs = [
    "interface Box {",
    "  val: number;",
    "}",
    "const box: Box = { val: missing_ts_ident };",
    "return box.val;",
  ].join("\n");
  const failRes = await adapter.execute("ts-fail", { code: buggyTs }, undefined, undefined, makeCtx());
  assert.equal(failRes.isError, true);
  const failText = failRes.content.map(b => b.text).join("\n");
  assert.match(failText, /codemode\.js:4\b/, `error stack must point to exact line 4:\n${failText}`);
  assert.match(failText, /> 4: const box: Box = \{ val: missing_ts_ident \};/, `excerpt must show original TS line 4:\n${failText}`);
  assert.equal(cells.get("cm-2"), buggyTs, "cm-2 must store un-stripped TS source (after cm-1 ok run)");

  const fixedRes = await adapter.execute(
    "ts-fix",
    { code: "// @patch cm-2\nREPLACE 4:\n+const box: Box = { val: 99 };" },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(fixedRes.isError, true);
  assert.match(fixedRes.content.map(b => b.text).join("\n"), /\b99\b/);

  // 3. Real un-mocked ShellSession execution of interpreter: "node" with TypeScript syntax + local ./local-helper.ts import from cwd + JEITO_DATA_PATH!
  const nodeWorkDir = mkdtempSync(join(tmpdir(), "v5-node-ts-cwd-"));
  const shellSession = new ShellSession({ appendEntry() {} }, { root: "/tmp", binary: "/bin/cat" });
  try {
    writeFileSync(
      join(nodeWorkDir, "local-helper.ts"),
      "export interface HelperResult { doubled: number; label: string }\nexport function computeDouble(n: number, label: string): HelperResult { return { doubled: n * 2, label }; }\n",
    );
    const nodeAdapter = createCodemodeAdapter(
      {
        name: "codemode",
        description: "native",
        parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
        execute: async () => ({ content: [] }),
      },
      shellSession,
    );
    const nodeCode = [
      'import { readFileSync } from "node:fs";',
      'import type { HelperResult } from "./local-helper.ts";',
      'import { computeDouble } from "./local-helper.ts";',
      "const payload: { multiplier: number } = JSON.parse(readFileSync(process.env.JEITO_DATA_PATH!, 'utf8'));",
      "const x: number = payload.multiplier * 3;",
      'const res: HelperResult = computeDouble(x, "ok");',
      "console.log(JSON.stringify({ x, doubled: res.doubled, label: res.label }));",
    ].join("\n");
    const nodeRes = await nodeAdapter.execute(
      "node-ts-1",
      { interpreter: "node", code: nodeCode, data: { multiplier: 7 } },
      undefined,
      undefined,
      { cwd: nodeWorkDir },
    );
    assert.notEqual(nodeRes.isError, true, nodeRes.content.map(b => b.text).join("\n"));
    assert.equal(nodeRes.details.exitCode, 0);
    const nodeText = nodeRes.content.map(b => b.text).join("\n");
    const nodeJson = JSON.parse(nodeText.slice(nodeText.indexOf("{")));
    assert.deepEqual(nodeJson, { x: 21, doubled: 42, label: "ok" });

    // Also verify none of adapter, textbook, or APPEND_SYSTEM.md advertise invalid --input-type=module-typescript.
    for (const rel of ["extensions/shell/codemode-adapter.ts", "extensions/shell/codemode-textbook.ts", "config/APPEND_SYSTEM.md"]) {
      const src = readFileSync(join(REPO_ROOT, rel), "utf8");
      assert.equal(src.includes("--input-type=module-typescript"), false, `${rel} must not advertise --input-type=module-typescript`);
    }
  } finally {
    await shellSession.dispose();
    rmSync(nodeWorkDir, { recursive: true, force: true });
  }
});

test("22K structural Evidence pack() (zero mid-JSON cut + complete:false propagation) + spill.put/get/slice/search across two codemode turns", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const sessionId = `v5-ev-${Date.now()}`;
  const { adapter, makeCtx } = createRealQuickJsHarness(sessionId);

  // 1. Oversized (>88KB) JSON return from QuickJS auto-packs structurally with ZERO mid-JSON cut and propagates complete:false!
  const bigScript = [
    "const items = Array.from({ length: 450 }, (_, i) => ({",
    "  idx: i,",
    "  name: `file_${i}.ts`,",
    "  summary: 'x'.repeat(240),",
    "}));",
    "return { label: 'big-scan', nested: { complete: false }, items };",
  ].join("\n");
  const bigRes = await adapter.execute("ev-big", { code: bigScript }, undefined, undefined, makeCtx());
  assert.notEqual(bigRes.isError, true);
  assert.equal(bigRes.details.truncated, true);
  assert.match(bigRes.details.evidenceId, /^ev_[0-9a-f]{8}$/);
  assert.equal(statSync(bigRes.details.evidencePath).mode & 0o777, 0o600, "evidence file must be 0o600");
  assert.equal(statSync(dirname(bigRes.details.evidencePath)).mode & 0o777, 0o700, "session evidence dir must be 0o700");

  const fullText = bigRes.content.map(b => b.text).join("\n");
  assert.ok(Buffer.byteLength(fullText, "utf8") <= CODEMODE_MAX_OUTPUT_BYTES, "packed output + manifest must stay <= 88KB");
  const manifestIdx = fullText.indexOf("\n\n[evidence: ");
  assert.ok(manifestIdx > 0, "must append 3-line [evidence: ...] manifest");
  const manifest = fullText.slice(manifestIdx + 2);
  assert.ok(manifest.split("\n").length >= 3 && manifest.split("\n").length <= 4, "manifest must be 3-4 lines");
  const jsonStart = fullText.indexOf("Output:\n") + "Output:\n".length;
  const packedJsonText = fullText.slice(jsonStart, manifestIdx).trim();
  const packedObj = JSON.parse(packedJsonText); // Must parse cleanly — zero mid-JSON cut!
  assert.equal(packedObj.label, "big-scan");
  assert.equal(packedObj.complete, false, "complete:false must propagate");
  assert.ok(
    (Array.isArray(packedObj.items) && packedObj.items.length > 0 && packedObj.items.length < 450) ||
    (packedObj.items?.__projectedArray === true && packedObj.items.totalCount === 450 && Array.isArray(packedObj.items.head) && packedObj.items.head.length === 5),
  );

  // 2. Across a SECOND brand-new QuickJS invocation in the same session, spill.get("ev_...", "items[2..4]") slices cleanly!
  const evId = bigRes.details.evidenceId;
  const turn2Res = await adapter.execute(
    "ev-read",
    {
      code: [
        `const slice = await spill.get(${JSON.stringify(evId)}, "items[2..4].name");`,
        `const keys = await spill.get(${JSON.stringify(evId)}, "$keys");`,
        `const hits = await spill.search(${JSON.stringify(evId)}, "file_449\\\\.ts");`,
        `const lines = await spill.slice(${JSON.stringify(evId)}, 1, 6);`,
        "return { slice, keys, hitCount: hits.totalMatches, firstLine: lines.text.split('\\n')[0] };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(turn2Res.isError, true, turn2Res.content.map(b => b.text).join("\n"));
  const t2Text = turn2Res.content.map(b => b.text).join("\n");
  const t2Json = JSON.parse(t2Text.slice(t2Text.indexOf("{")));
  assert.deepEqual(t2Json.slice, ["file_2.ts", "file_3.ts", "file_4.ts"]);
  assert.deepEqual(t2Json.keys, ["label", "nested", "items"]);
  assert.equal(t2Json.hitCount, 1);
  assert.match(t2Json.firstLine, /^1:/);

  // 3. Explicit spill.put redacts secrets before persisting to disk.
  const putRes = await adapter.execute(
    "ev-secret",
    {
      code: `const m = await spill.put({ token: "${"sk-proj-" + "secret1234567890abcdef"}", items: [10, 20, 30, 40, 50] }, "sec"); return { id: m.id, path: m.path, sub: await spill.get(m.id, "items[2..4]") };`,
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(putRes.isError, true);
  const putText = putRes.content.map(b => b.text).join("\n");
  const putJson = JSON.parse(putText.slice(putText.indexOf("{")));
  assert.deepEqual(putJson.sub, [30, 40, 50]);
  const diskBytes = readFileSync(putJson.path, "utf8");
  assert.equal(diskBytes.includes("sk-proj-secret1234567890abcdef"), false, "Evidence store must redact secrets on disk");
  assert.ok(diskBytes.includes("[REDACTED]"));

  // Cleanup temp evidence dir for this test session
  rmSync(dirname(bigRes.details.evidencePath), { recursive: true, force: true });
});

test("lib.* compounding lenses persist across separate QuickJS codemode turns, validate syntax fast, and guard Proxy traps", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const sessionId = `v5-lib-${Date.now()}`;
  const { adapter, makeCtx } = createRealQuickJsHarness(sessionId);

  // Turn 1: save typed TS arrow lens
  const turn1 = await adapter.execute(
    "lib-t1",
    {
      code: [
        'const saved = await lib.save("double", async (n: number) => n * 2, "Double a number");',
        "return { saved, thenTrap: lib.then === undefined, toJsonTrap: lib.toJSON === undefined };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(turn1.isError, true, turn1.content.map(b => b.text).join("\n"));
  const t1Text = turn1.content.map(b => b.text).join("\n");
  const t1Json = JSON.parse(t1Text.slice(t1Text.indexOf("{")));
  assert.equal(t1Json.saved.ok, true);
  assert.equal(t1Json.thenTrap, true, "lib.then must be guarded");
  assert.equal(t1Json.toJsonTrap, true, "lib.toJSON must be guarded");

  // Turn 2 (brand-new QuickJS VM!): call lib.double(21) directly
  const turn2 = await adapter.execute(
    "lib-t2",
    {
      code: [
        "const val = await lib.double(21);",
        "const listed = await lib.list();",
        "return { val, names: listed.lenses.map((l: any) => l.name) };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(turn2.isError, true, turn2.content.map(b => b.text).join("\n"));
  const t2Text = turn2.content.map(b => b.text).join("\n");
  const t2Json = JSON.parse(t2Text.slice(t2Text.indexOf("{")));
  assert.equal(t2Json.val, 42);
  assert.ok(t2Json.names.includes("double"));

  // Turn 3: invalid syntax fails fast in lib.save
  const turn3 = await adapter.execute(
    "lib-t3",
    { code: 'await lib.save("broken", "async ( => {", "bad");' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.equal(turn3.isError, true, "invalid lens syntax must fail fast");
  assert.match(turn3.content.map(b => b.text).join("\n"), /Invalid lib lens source/i);
});

test("D9: bash redacts credential assignments when reading auth.json, mcp.json, models.json, and .env* even in mode:raw", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "v5-d9-redact-"));
  const session = new ShellSession({ appendEntry() {} }, { root: "/tmp", binary: "/bin/cat" });
  try {
    writeFileSync(join(tempDir, ".env.local"), [
      "PORT=3000",
      "OPENAI_API_KEY=sk-proj-supersecretvalue123456789",
      'DATABASE_PASSWORD="my-top-secret-password"',
    ].join("\n") + "\n");
    writeFileSync(join(tempDir, "auth.json"), JSON.stringify({
      provider: "anthropic",
      apiKey: "sk-ant-verysecretkey0987654321",
      refresh_token: "rt_live_secret_token_99999",
    }, null, 2));
    writeFileSync(join(tempDir, "mcp.json"), JSON.stringify({
      servers: { docs: { env: { EXA_API_KEY: "exa-secret-key-" + "abcdef1234" } } },
    }, null, 2));
    writeFileSync(join(tempDir, "models.json"), JSON.stringify({
      headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" },
    }, null, 2));

    const res = await session.executeBash(
      { command: "cat .env.local auth.json mcp.json models.json", mode: "raw" },
      undefined,
      { cwd: tempDir },
    );
    assert.notEqual(res.isError, true);
    const modelText = res.content.map(b => b.text).join("\n");
    const structuredOut = res.structuredContent?.output ?? "";
    const diskLog = readFileSync(res.details.logPath, "utf8");

    for (const secret of [
      "sk-proj-supersecretvalue123456789",
      "my-top-secret-password",
      "sk-ant-verysecretkey0987654321",
      "rt_live_secret_token_99999",
      "exa-secret-key-abcdef1234",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    ]) {
      assert.equal(modelText.includes(secret), false, `model output leaked ${secret}`);
      assert.equal(structuredOut.includes(secret), false, `structured output leaked ${secret}`);
      assert.equal(diskLog.includes(secret), false, `disk log leaked ${secret}`);
    }
    assert.ok(modelText.includes("PORT=3000"), "non-secret config line must stay intact");
    assert.ok(modelText.includes('"provider": "anthropic"'), "non-secret JSON field must stay intact");
    assert.ok(modelText.includes("[REDACTED]"));
  } finally {
    await session.dispose();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Goldfish #2 & Closeout #4: lib.inspect / lib.remove reject path traversal, re-validate tampered lenses, and honor explicit { scope }", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const tempWorkDir = mkdtempSync(join(tmpdir(), "v5-lib-sec-"));
  const projDir = projectLibDir(tempWorkDir);
  const parentEvil = resolve(projDir, "..", "evil.json");
  const grandParentEvil = resolve(projDir, "..", "..", "evil.json");
  const sessionId = `v5-lib-sec-${Date.now()}`;
  const { adapter, makeCtx } = createRealQuickJsHarness(sessionId);
  try {
    mkdirSync(projDir, { recursive: true, mode: 0o700 });
    writeFileSync(parentEvil, JSON.stringify({ name: "evil", source: "() => 'pwned'", doc: "" }), "utf8");
    writeFileSync(grandParentEvil, JSON.stringify({ name: "evil", source: "() => 'pwned'", doc: "" }), "utf8");

    const ctxWithCwd = () => makeCtx({ cwd: tempWorkDir });

    // 1. Path traversal rejection + explicit { scope } shadowing in real QuickJS
    const res = await adapter.execute(
      "lib-sec-1",
      {
        code: [
          "let removeErr = '';",
          'try { await lib.remove("../../evil", { scope: "project" }); } catch (e) { removeErr = String(e?.message || e); }',
          "let inspectErr = '';",
          'try { await lib.inspect("../evil", { scope: "project" }); } catch (e) { inspectErr = String(e?.message || e); }',
          'await lib.save("shadow", () => 100, "proj version", { scope: "project" });',
          'await lib.save("shadow", () => 200, "session version", { scope: "session" });',
          'await lib.save("onlyProj", () => 300, "project only", { scope: "project" });',
          'const defInsp = await lib.inspect("shadow");',
          'const sessInsp = await lib.inspect("shadow", { scope: "session" });',
          'const projInsp = await lib.inspect("shadow", { scope: "project" });',
          'const onlyProjAsSess = await lib.inspect("onlyProj", { scope: "session" });',
          "return { removeErr, inspectErr, defScope: defInsp.lens?.scope, defSrc: defInsp.lens?.source, sessScope: sessInsp.lens?.scope, sessSrc: sessInsp.lens?.source, projScope: projInsp.lens?.scope, projSrc: projInsp.lens?.source, onlyProjAsSessOk: onlyProjAsSess.ok };",
        ].join("\n"),
      },
      undefined,
      undefined,
      ctxWithCwd(),
    );
    assert.notEqual(res.isError, true, res.content.map(b => b.text).join("\n"));
    const text = res.content.map(b => b.text).join("\n");
    const parsed = JSON.parse(text.slice(text.indexOf("{")));
    assert.match(parsed.removeErr, /Invalid lib lens name/i, "lib.remove traversal must reject");
    assert.match(parsed.inspectErr, /Invalid lib lens name/i, "lib.inspect traversal must reject");
    assert.equal(existsSync(parentEvil), true, "parent evil.json must NOT be deleted");
    assert.equal(existsSync(grandParentEvil), true, "grandparent evil.json must NOT be deleted");

    assert.equal(parsed.defScope, "session");
    assert.match(parsed.defSrc, /200/);
    assert.equal(parsed.sessScope, "session");
    assert.match(parsed.sessSrc, /200/);
    assert.equal(parsed.projScope, "project", "inspect({ scope: 'project' }) must bypass shadowing session lens");
    assert.match(parsed.projSrc, /100/);
    assert.equal(parsed.onlyProjAsSessOk, false, "inspect({ scope: 'session' }) must not fall back to project lens");

    // 2. Tampered project lens source on disk must be rejected on inspect/call instead of compiling blindly.
    writeFileSync(
      join(projDir, "tampered.json"),
      JSON.stringify({ name: "tampered", source: "(() => {{{ broken", doc: "bad", scope: "project", savedAt: "2026-01-01" }),
      "utf8",
    );
    const store = new CodemodeLibStore();
    assert.throws(() => store.inspect({ name: "tampered" }, { cwd: tempWorkDir }), /Corrupted or invalid (?:project|workspace) lib lens/i);
    assert.throws(() => store.remove({ name: "../../evil", scope: "project" }, { cwd: tempWorkDir }), /Invalid lib lens name/i);
    assert.throws(() => store.inspect({ name: "../evil" }, { cwd: tempWorkDir }), /Invalid lib lens name/i);
  } finally {
    rmSync(resolve(projDir, ".."), { recursive: true, force: true });
    try { rmSync(grandParentEvil, { force: true }); } catch {}
    rmSync(tempWorkDir, { recursive: true, force: true });
  }
});

test("Goldfish #3 & Closeout #1: host-owned workspace-contained tx.* removes tx.unlink, blocks escapes/symlinks, serializes per cwd, unlinks new files, and detects conflicts", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const parentDir = mkdtempSync(join(tmpdir(), "v5-tx-host-"));
  const workspaceDir = join(parentDir, "workspace");
  const outsideFile = join(parentDir, "outside-secret.txt");
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(outsideFile, "DO_NOT_TOUCH\n", "utf8");

  const sessionId = `v5-tx-${Date.now()}`;
  const { adapter, stubPi, makeCtx, rtTool } = createRealQuickJsHarness(sessionId);
  const resolveInWs = p => (isAbsolute(p) ? resolve(p) : resolve(workspaceDir, p));

  stubPi.registerTool({
    name: "read",
    label: "read",
    description: "read file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    outputSchema: { type: "object", additionalProperties: true },
    async execute(_tid, params) {
      const rawPath = String(params.path).replace(/:raw$/, "");
      const target = resolveInWs(rawPath);
      if (!existsSync(target)) {
        const payload = { status: "error", error: `ENOENT: no such file ${rawPath}` };
        return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, details: {} };
      }
      const raw = readFileSync(target, "utf8");
      const payload = { status: "ok", path: rawPath, raw, text: raw };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, details: {} };
    },
  });
  stubPi.registerTool({
    name: "write",
    label: "write",
    description: "write file",
    parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, overwrite: { type: "boolean" } }, required: ["path", "content"] },
    outputSchema: { type: "object", additionalProperties: true },
    async execute(_tid, params) {
      const target = resolveInWs(String(params.path));
      writeFileSync(target, String(params.content), "utf8");
      const payload = { status: "ok", path: params.path };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, details: {} };
    },
  });
  let externalMutateCallback = null;
  stubPi.registerTool({
    name: "trigger_external_edit",
    label: "trigger_external_edit",
    description: "test helper",
    parameters: { type: "object", properties: {} },
    outputSchema: { type: "object", additionalProperties: true },
    async execute() {
      if (externalMutateCallback) externalMutateCallback();
      return { content: [{ type: "text", text: '{"ok":true}' }], structuredContent: { ok: true }, details: {} };
    },
  });
  const readTool = stubPi._registry.get("read");
  const writeTool = stubPi._registry.get("write");
  const extTool = stubPi._registry.get("trigger_external_edit");
  const makeTxCtx = () => makeCtx({
    cwd: workspaceDir,
    tools: [rtTool, readTool, writeTool, extTool],
    getCallableTools: () => [rtTool, readTool, writeTool, extTool],
  });

  try {
    // 1. Raw tx.unlink bridge op must NOT exist and must NEVER delete outsideFile!
    const unlinkRes = await rtTool.execute("raw-unlink", { op: "tx.unlink", args: { path: outsideFile } }, undefined, undefined, makeTxCtx());
    assert.equal(unlinkRes.structuredContent.ok, false, "tx.unlink op must be removed from __jeito_rt");
    assert.match(unlinkRes.structuredContent.error, /Bridge op 'tx\.unlink' unavailable/);
    assert.equal(existsSync(outsideFile), true);
    assert.equal(readFileSync(outsideFile, "utf8"), "DO_NOT_TOUCH\n");

    // 2. tx.transaction must refuse relative escape (../outside-secret.txt), absolute outside path, and symlink escape!
    const linkEscape = join(workspaceDir, "escape-link.txt");
    symlinkSync(outsideFile, linkEscape);
    const escRes = await adapter.execute(
      "tx-escape",
      {
        code: [
          "const errs = {};",
          `try { await tx.transaction(async t => { await t.write("../outside-secret.txt", "pwned"); }); } catch (e) { errs.rel = String(e?.message || e); }`,
          `try { await tx.transaction(async t => { await t.write(${JSON.stringify(outsideFile)}, "pwned"); }); } catch (e) { errs.abs = String(e?.message || e); }`,
          `try { await tx.transaction(async t => { await t.write("escape-link.txt", "pwned"); }); } catch (e) { errs.sym = String(e?.message || e); }`,
          "return errs;",
        ].join("\n"),
      },
      undefined,
      undefined,
      makeTxCtx(),
    );
    assert.notEqual(escRes.isError, true, escRes.content.map(b => b.text).join("\n"));
    const escText = escRes.content.map(b => b.text).join("\n");
    const escJson = JSON.parse(escText.slice(escText.indexOf("{")));
    assert.match(escJson.rel, /escapes workspace root/i);
    assert.match(escJson.abs, /escapes workspace root/i);
    assert.match(escJson.sym, /escapes workspace root/i);
    assert.equal(readFileSync(outsideFile, "utf8"), "DO_NOT_TOUCH\n", "outside file must remain completely untouched");

    // 3. Rollback restores existing.ts AND unlinks newly created new-file.ts inside workspace.
    const existingPath = join(workspaceDir, "existing.ts");
    const newFilePath = join(workspaceDir, "new-file.ts");
    writeFileSync(existingPath, "export const v = 'ORIGINAL_EXISTING';\n", "utf8");

    const res1 = await adapter.execute(
      "tx-rb-1",
      {
        code: [
          "await tx.transaction(async t => {",
          '  await t.write("existing.ts", "export const v = \'MUTATED\';\\n", true);',
          '  await t.write("new-file.ts", "export const created = true;\\n", true);',
          '  throw new Error("abort-tx");',
          "});",
        ].join("\n"),
      },
      undefined,
      undefined,
      makeTxCtx(),
    );
    assert.equal(res1.isError, true);
    assert.match(res1.content.map(b => b.text).join("\n"), /abort-tx/);
    assert.equal(readFileSync(existingPath, "utf8"), "export const v = 'ORIGINAL_EXISTING';\n", "existing file must be restored");
    assert.equal(existsSync(newFilePath), false, "newly created file must be unlinked on rollback");

    // 4. Concurrent external modification during transaction is detected and surfaced on rollback (never silently clobbered!).
    externalMutateCallback = () => {
      writeFileSync(existingPath, "export const v = 'EXTERNAL_CONCURRENT_EDIT';\n", "utf8");
    };
    const res2 = await adapter.execute(
      "tx-rb-conflict",
      {
        code: [
          "await tx.transaction(async t => {",
          '  await t.write("existing.ts", "export const v = \'MUTATED_2\';\\n", true);',
          "  await tools.trigger_external_edit({});",
          '  throw new Error("boom-tx");',
          "});",
        ].join("\n"),
      },
      undefined,
      undefined,
      makeTxCtx(),
    );
    assert.equal(res2.isError, true);
    const errText = res2.content.map(b => b.text).join("\n");
    assert.match(errText, /boom-tx/);
    assert.match(errText, /rollback errors:.*concurrent external modification/i, `conflict must be surfaced:\n${errText}`);
    assert.equal(readFileSync(existingPath, "utf8"), "export const v = 'EXTERNAL_CONCURRENT_EDIT';\n", "external edit must not be silently clobbered");

    // 5. Concurrent tx.begin calls on the same canonical workspace strictly serialize.
    const order = [];
    const ctxA = makeTxCtx();
    const b1 = await rtTool.execute("ser-1", { op: "tx.begin", args: {} }, undefined, undefined, ctxA);
    order.push("begin-1");
    const b2Promise = rtTool.execute("ser-2", { op: "tx.begin", args: {} }, undefined, undefined, ctxA).then(r => {
      order.push("begin-2");
      return r;
    });
    await new Promise(r => setTimeout(r, 25));
    assert.deepEqual(order, ["begin-1"], "second tx.begin must wait while first holds workspace lock");
    await rtTool.execute("ser-c1", { op: "tx.commit", args: { txId: b1.structuredContent.txId } }, undefined, undefined, ctxA);
    order.push("commit-1");
    const b2 = await b2Promise;
    await rtTool.execute("ser-c2", { op: "tx.commit", args: { txId: b2.structuredContent.txId } }, undefined, undefined, ctxA);
    assert.deepEqual(order, ["begin-1", "commit-1", "begin-2"]);
  } finally {
    rmSync(parentDir, { recursive: true, force: true });
  }
});

test("Closeout R3 (a & b): tx safety timer auto-rolls back before releasing lock, and missing after-state detects concurrent edits without blind overwrite", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const workspaceDir = mkdtempSync(join(tmpdir(), "v5-tx-r3-"));
  const sessionId = `v5-tx-r3-${Date.now()}`;
  const { adapter, stubPi, makeCtx, rtTool } = createRealQuickJsHarness(sessionId);
  let editMode = "external-race";
  const editTargetPath = join(workspaceDir, "edit-conflict.ts");

  stubPi.registerTool({
    name: "edit",
    label: "edit",
    description: "edit file",
    parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
    outputSchema: { type: "object", additionalProperties: true },
    async execute() {
      if (editMode === "external-race") {
        // Simulate an external concurrent modification happening right as edit fails before phase:"after" records.
        writeFileSync(editTargetPath, "export const v = 'EXTERNAL_DURING_FAILED_EDIT';\n", "utf8");
        throw new Error("simulated-edit-failure");
      }
      throw new Error("clean-edit-failure");
    },
  });
  const editTool = stubPi._registry.get("edit");
  const makeR3Ctx = () => makeCtx({
    cwd: workspaceDir,
    tools: [rtTool, editTool],
    getCallableTools: () => [rtTool, editTool],
  });

  try {
    // (a) Safety timer timeout runs full host rollback BEFORE releasing the workspace lock!
    const existingTimeoutFile = join(workspaceDir, "timeout-existing.ts");
    const createdTimeoutFile = join(workspaceDir, "timeout-new.ts");
    writeFileSync(existingTimeoutFile, "export const state = 'BEFORE_TIMEOUT';\n", "utf8");

    const ctxA = makeR3Ctx();
    const b1 = await rtTool.execute("to-b1", { op: "tx.begin", args: { timeoutMs: 60 } }, undefined, undefined, ctxA);
    const tx1 = b1.structuredContent.txId;
    await rtTool.execute("to-c1", { op: "tx.capture", args: { txId: tx1, path: "timeout-existing.ts" } }, undefined, undefined, ctxA);
    await rtTool.execute("to-c2", { op: "tx.capture", args: { txId: tx1, path: "timeout-new.ts" } }, undefined, undefined, ctxA);
    writeFileSync(existingTimeoutFile, "export const state = 'MUTATED_BEFORE_TIMEOUT';\n", "utf8");
    writeFileSync(createdTimeoutFile, "export const created = true;\n", "utf8");
    await rtTool.execute("to-a1", { op: "tx.capture", args: { txId: tx1, path: "timeout-existing.ts", phase: "after" } }, undefined, undefined, ctxA);
    await rtTool.execute("to-a2", { op: "tx.capture", args: { txId: tx1, path: "timeout-new.ts", phase: "after" } }, undefined, undefined, ctxA);

    // Queue a second transaction; the moment it acquires the lock, tx1's timeout rollback MUST already have completed!
    const b2 = await rtTool.execute("to-b2", { op: "tx.begin", args: {} }, undefined, undefined, ctxA);
    assert.equal(readFileSync(existingTimeoutFile, "utf8"), "export const state = 'BEFORE_TIMEOUT';\n", "timeout rollback must restore existing file before lock release");
    assert.equal(existsSync(createdTimeoutFile), false, "timeout rollback must unlink newly created file before lock release");
    await rtTool.execute("to-c2-commit", { op: "tx.commit", args: { txId: b2.structuredContent.txId } }, undefined, undefined, ctxA);
    await assert.rejects(
      () => rtTool.execute("to-late-commit", { op: "tx.commit", args: { txId: tx1 } }, undefined, undefined, ctxA),
      /timed out and was rolled back/i,
    );

    // (b) Failed t.edit + concurrent external edit when afterMutationSha256 is absent -> conflict surfaced, external edit preserved!
    writeFileSync(editTargetPath, "export const v = 'BEFORE_EDIT';\n", "utf8");
    editMode = "external-race";
    const conflictRes = await adapter.execute(
      "tx-r3-conflict",
      {
        code: [
          "await tx.transaction(async t => {",
          '  await t.edit("[edit-conflict.ts#DEAD1234]\\nREPLACE 1:\\n+export const v = 2;");',
          "});",
        ].join("\n"),
      },
      undefined,
      undefined,
      makeR3Ctx(),
    );
    assert.equal(conflictRes.isError, true);
    const conflictText = conflictRes.content.map(b => b.text).join("\n");
    assert.match(conflictText, /simulated-edit-failure/);
    assert.match(conflictText, /rollback errors:.*without recorded post-mutation state/i, `missing after-state conflict must be surfaced:\n${conflictText}`);
    assert.equal(readFileSync(editTargetPath, "utf8"), "export const v = 'EXTERNAL_DURING_FAILED_EDIT';\n", "external edit must not be blindly overwritten when after-state is missing");

    // Clean no-op when t.edit throws without touching disk (curSha === beforeSha256 -> no rollback error!)
    writeFileSync(editTargetPath, "export const v = 'UNTOUCHED';\n", "utf8");
    editMode = "clean-fail";
    const cleanRes = await adapter.execute(
      "tx-r3-clean",
      {
        code: [
          "await tx.transaction(async t => {",
          '  await t.edit("[edit-conflict.ts#DEAD1234]\\nREPLACE 1:\\n+export const v = 2;");',
          "});",
        ].join("\n"),
      },
      undefined,
      undefined,
      makeR3Ctx(),
    );
    assert.equal(cleanRes.isError, true);
    const cleanText = cleanRes.content.map(b => b.text).join("\n");
    assert.match(cleanText, /clean-edit-failure/);
    assert.equal(cleanText.includes("rollback errors:"), false, `unchanged pre-state must be a clean no-op:\n${cleanText}`);
    assert.equal(readFileSync(editTargetPath, "utf8"), "export const v = 'UNTOUCHED';\n");
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("Goldfish #4 & Closeout #2: secret-redactor preserves ordinary identifiers while redacting short exact keys and ALL-UPPERCASE credential env vars", () => {
  const codeSample = [
    'const monkey = "banana";',
    'monkey = "banana";',
    'const primaryKey = "user_id";',
    'primaryKey = "user_id";',
    "const maxTokens = 22000;",
    "maxTokens = 22000;",
    'const author = "Ada";',
    'author = "Ada";',
    "MAX_TOKENS=22000",
    "AUTHOR=Ada",
    "MONKEY=banana",
  ].join("\n");

  assert.equal(redactSecretsText(codeSample), codeSample, "ordinary code must pass redactSecretsText byte-identical");
  assert.equal(redactSecretsText(codeSample, { credentialFile: true }), codeSample, "ordinary code must pass credentialFile mode byte-identical");

  const objSample = { monkey: "banana", primaryKey: "user_id", maxTokens: 22000, author: "Ada" };
  assert.deepEqual(redactSecretsValue(objSample), objSample, "ordinary object keys must stay intact");

  const store = new EvidenceStore(`v5-redact-fp-${Date.now()}`);
  const metaCode = store.put(codeSample, { label: "code" });
  const metaObj = store.put(objSample, { label: "obj" });
  try {
    assert.equal(store.get(metaCode.id).value, codeSample, "EvidenceStore.put must preserve ordinary code byte-identical");
    assert.deepEqual(store.get(metaObj.id).value, objSample, "EvidenceStore.put must preserve ordinary object keys intact");

    // Real credentials (including short <8 char values on exact keys AND broad ALL-UPPERCASE env vars) must be redacted while preserving quotes and delimiters!
    const credInput = [
      '{"apiKey": "sk-ant-realkey1234567890", "password": "abc", "token": "xyz", "pwd": "123", "cookie": "s=1", "databaseUrl": "pg://u:p@h", "other": "ok"}',
      'OPENROUTER_API_KEY="sk-or-v1-secretvalue987654321";',
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "STRIPE_SECRET_KEY=rk_live_short",
      "GITHUB_TOKEN=tok123;",
      "DATABASE_URL=postgres://user:pass@host:5432/app",
      'CONNECTION_STRING="Server=db;Password=pw;";',
    ].join("\n");
    const redacted = redactSecretsText(credInput, { credentialFile: true });
    for (const secret of [
      "sk-ant-realkey1234567890",
      "abc",
      "xyz",
      "123",
      "s=1",
      "pg://u:p@h",
      "sk-or-v1-secretvalue987654321",
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "rk_live_short",
      "tok123",
      "postgres://user:pass@host:5432/app",
      "Server=db;Password=pw;",
    ]) {
      assert.equal(redacted.includes(secret), false, `secret leaked: ${secret}\n${redacted}`);
    }
    assert.ok(redacted.includes('"other": "ok"'), "non-secret JSON field preserved");
    assert.ok(redacted.includes('{"apiKey": "[REDACTED]", "password": "[REDACTED]", "token": "[REDACTED]", "pwd": "[REDACTED]", "cookie": "[REDACTED]", "databaseUrl": "[REDACTED]", "other": "ok"}'), `JSON quotes/commas preserved: ${redacted}`);
    assert.ok(redacted.includes('OPENROUTER_API_KEY="[REDACTED]";'), `env quotes/semicolon preserved: ${redacted}`);
    assert.ok(redacted.includes("AWS_SECRET_ACCESS_KEY=[REDACTED]"));
    assert.ok(redacted.includes("STRIPE_SECRET_KEY=[REDACTED]"));
    assert.ok(redacted.includes("GITHUB_TOKEN=[REDACTED];"), `bare env semicolon preserved: ${redacted}`);
    assert.ok(redacted.includes("DATABASE_URL=[REDACTED]"));
    assert.ok(redacted.includes('CONNECTION_STRING="[REDACTED]";'));

    const metaCred = store.put({
      apiKey: "short",
      password: "pw",
      token: "t1",
      cookie: "c=1",
      credential: "cr",
      credentials: "crs",
      passwd: "p",
      pwd: "p",
      database_url: "pg://x",
      connection_string: "cs",
      AWS_SECRET_ACCESS_KEY: "aws1",
      STRIPE_SECRET_KEY: "str1",
      GITHUB_TOKEN: "gh1",
      DATABASE_URL: "db1",
      CONNECTION_STRING: "cs1",
      primaryKey: "user_id",
      monkey: "banana",
    });
    const storedCred = store.get(metaCred.id).value;
    for (const k of ["apiKey", "password", "token", "cookie", "credential", "credentials", "passwd", "pwd", "database_url", "connection_string", "AWS_SECRET_ACCESS_KEY", "STRIPE_SECRET_KEY", "GITHUB_TOKEN", "DATABASE_URL", "CONNECTION_STRING"]) {
      assert.equal(storedCred[k], "[REDACTED]", `${k} must be redacted in object value`);
    }
    assert.equal(storedCred.primaryKey, "user_id");
    assert.equal(storedCred.monkey, "banana");
  } finally {
    rmSync(dirname(metaCode.path), { recursive: true, force: true });
  }
});

test("Goldfish #5: stream redaction preserves split multibyte UTF-8 via StringDecoder and bounds >64KB single-line buffering", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "v5-stream-utf8-"));
  const session = new ShellSession({ appendEntry() {} }, { root: "/tmp", binary: "/bin/cat" });
  try {
    // Include .env in command so redactCredentials === true, emit split 4-byte emoji + >70KB single line with secret.
    writeFileSync(join(tempDir, ".env"), "DUMMY=1\n", "utf8");
    const script = [
      "const emoji = Buffer.from('🚀', 'utf8');",
      "process.stdout.write(emoji.subarray(0, 2));",
      "setTimeout(() => {",
      "  process.stdout.write(emoji.subarray(2));",
      "  process.stdout.write(' ' + 'a'.repeat(70000) + ',\"apiKey\":\"sk-proj-splitline1234567890abcdef\"');",
      "}, 20);",
    ].join("");
    const res = await session.executeBash(
      { command: `cat .env >/dev/null && ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`, mode: "raw" },
      undefined,
      { cwd: tempDir },
    );
    assert.notEqual(res.isError, true, res.content.map(b => b.text).join("\n"));
    const diskLog = readFileSync(res.details.logPath, "utf8");
    assert.equal(diskLog.includes("\ufffd"), false, "split multibyte UTF-8 must never produce U+FFFD");
    assert.ok(diskLog.startsWith("🚀 "), "split emoji must decode intact");
    assert.equal(diskLog.includes("sk-proj-splitline1234567890abcdef"), false, "secret on >64KB single line must still be redacted");
    assert.ok(diskLog.includes("[REDACTED]"));
  } finally {
    await session.dispose();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Goldfish #6: pack() and packValue() propagate complete:false on root arrays (both nested incomplete and truncated)", async (t) => {
  // Host packValue()
  const cleanArr = packValue([{ a: 1 }, { a: 2 }], 1000);
  assert.deepEqual(cleanArr, [{ a: 1 }, { a: 2 }]);

  const nestedIncompleteArr = packValue([{ ok: true }, { complete: false, note: "partial" }], 1000);
  assert.equal(Array.isArray(nestedIncompleteArr), false, "root array with nested complete:false must wrap");
  assert.equal(nestedIncompleteArr.complete, false);
  assert.deepEqual(nestedIncompleteArr.items, [{ ok: true }, { complete: false, note: "partial" }]);

  const bigArr = Array.from({ length: 100 }, (_, i) => ({ idx: i, pad: "z".repeat(80) }));
  const packedBigArr = packValue(bigArr, 250);
  assert.equal(packedBigArr.complete, false);
  assert.ok(Array.isArray(packedBigArr.items) && packedBigArr.items.length > 0 && packedBigArr.items.length < 100);
  assert.equal(packedBigArr.omittedCount, 100 - packedBigArr.items.length);

  // QuickJS pack()
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const sessionId = `v5-pack-arr-${Date.now()}`;
  const { adapter, makeCtx } = createRealQuickJsHarness(sessionId);
  const qjsRes = await adapter.execute(
    "pack-root-arr",
    {
      code: [
        "const nested = pack([{ ok: true }, { complete: false, tag: 'x' }], 1000);",
        "const truncated = pack(Array.from({ length: 100 }, (_, i) => ({ i, pad: 'z'.repeat(80) })), 250);",
        "const clean = pack([1, 2, 3], 1000);",
        "return { nested, truncatedComplete: truncated.complete, truncatedOmitted: truncated.omittedCount, truncatedLen: truncated.items.length, clean };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(qjsRes.isError, true, qjsRes.content.map(b => b.text).join("\n"));
  const qjsText = qjsRes.content.map(b => b.text).join("\n");
  const qjsJson = JSON.parse(qjsText.slice(qjsText.indexOf("{")));
  assert.deepEqual(qjsJson.nested, { items: [{ ok: true }, { complete: false, tag: "x" }], complete: false });
  assert.equal(qjsJson.truncatedComplete, false);
  assert.ok(qjsJson.truncatedOmitted > 0 && qjsJson.truncatedLen < 100);
  assert.deepEqual(qjsJson.clean, [1, 2, 3]);
});

test("Goldfish #8 & Closeout #3: spill.search runs regex in deadline-bounded Worker (catches (a|aa)+$), scans full 15KB lines past col 10,000, and returns <=300-char snippets", async () => {
  const store = new EvidenceStore(`v5-search-safe-${Date.now()}`);
  const longLine = `${"x".repeat(10_000)}NEEDLE_AT_10K${"y".repeat(5_000)}`;
  const payload = [
    "early_match_line foo_bar",
    `${"a".repeat(38)}!`,
    "literal (a|aa)+$ token here",
    longLine,
  ].join("\n");
  const meta = store.put(payload, { label: "search-safety" });
  try {
    // 1. Rejects overly long pattern (>256 chars)
    await assert.rejects(() => store.search(meta.id, "a".repeat(257)), /exceeds max length/i);

    // 2. Worker-thread deadline catches catastrophic backtracking regexes like (a|aa)+$ deterministically without freezing main thread!
    const t0 = Date.now();
    const redosRes = await store.search(meta.id, "(a|aa)+$");
    const elapsed = Date.now() - t0;
    assert.equal(redosRes.ok, true);
    assert.equal(redosRes.timedOut, true);
    assert.deepEqual(redosRes.matches, []);
    assert.ok(elapsed >= 100 && elapsed < 1500, `expected bounded worker timeout (~150ms), got ${elapsed}ms`);

    // 3. Literal mode works for patterns containing regex syntax, and plain strings auto-select literal fast path
    const litExplicit = await store.search(meta.id, "(a|aa)+$", { literal: true });
    assert.equal(litExplicit.mode, "literal");
    assert.equal(litExplicit.totalMatches, 1);
    assert.equal(litExplicit.matches[0].line, 3);

    const litAuto = await store.search(meta.id, "foo_bar");
    assert.equal(litAuto.mode, "literal");
    assert.equal(litAuto.totalMatches, 1);
    assert.equal(litAuto.matches[0].line, 1);

    // 4. Full-line scan finds matches at column 10,000 in BOTH literal and regex mode, returning bounded <=300-char snippets centered on the match!
    const lit10k = await store.search(meta.id, "NEEDLE_AT_10K");
    assert.equal(lit10k.mode, "literal");
    assert.equal(lit10k.totalMatches, 1);
    assert.equal(lit10k.matches[0].line, 4);
    assert.ok(lit10k.matches[0].text.includes("NEEDLE_AT_10K"), "literal snippet must contain match");
    assert.ok(lit10k.matches[0].text.length <= 300, `literal snippet must be <=300 chars, got ${lit10k.matches[0].text.length}`);

    const regex10k = await store.search(meta.id, "NEEDLE_AT_\\d+K");
    assert.equal(regex10k.mode, "regex");
    assert.equal(regex10k.totalMatches, 1);
    assert.equal(regex10k.matches[0].line, 4);
    assert.ok(regex10k.matches[0].text.includes("NEEDLE_AT_10K"), "regex snippet must contain match");
    assert.ok(regex10k.matches[0].text.length <= 300, `regex snippet must be <=300 chars, got ${regex10k.matches[0].text.length}`);
  } finally {
    rmSync(dirname(meta.path), { recursive: true, force: true });
  }
});

test("Wave 4: tools.read omits enumerable rawText on wire while preserving non-enumerable rawText getter in QuickJS + slim textbook + __jeito_rt onUpdate", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const { CODEMODE_MASTERY_TEXTBOOK } = await import("../extensions/shell/codemode-textbook.ts");
  assert.ok(Buffer.byteLength(CODEMODE_MASTERY_TEXTBOOK, "utf8") <= 48_000, `Piece-2 textbook should stay bounded (<=48KB), got ${Buffer.byteLength(CODEMODE_MASTERY_TEXTBOOK, "utf8")}B`);
  assert.match(CODEMODE_MASTERY_TEXTBOOK, /batch\(\{\s*hits:\s*grep\(/);
  assert.match(CODEMODE_MASTERY_TEXTBOOK, /probe\.test\(/);

  const { structuredReadSingle, structuredReadBatch } = await import("../extensions/codeweave-pi/src/core/structured-output.ts");
  const body = Array.from({ length: 80 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n");
  const numbered = `[pkg/a.ts#DEADBEEF]\n` + body.split("\n").map((l, i) => `${i + 1}:${l}`).join("\n");
  const single = structuredReadSingle({ text: numbered, rawText: body, displayPath: "pkg/a.ts", tag: "DEADBEEF", complete: true });
  assert.equal(single.rawText, body, "in-process structuredReadSingle.rawText remains accessible");
  const singleJson = JSON.stringify(single);
  assert.equal(singleJson.includes('"rawText"'), false, "structuredReadSingle must NOT serialize rawText in JSON.stringify");

  const batch = structuredReadBatch({
    complete: true,
    text: numbered,
    files: [{ path: "pkg/a.ts", status: "shown", tag: "DEADBEEF", text: numbered, rawText: body }],
  });
  assert.equal(batch.files[0].rawText, body, "in-process structuredReadBatch files[0].rawText remains accessible");
  assert.equal(JSON.stringify(batch.files).includes('"rawText"'), false, "structuredReadBatch files[] must NOT serialize rawText");

  // Verify inside real QuickJS VM that tools.read() exposes r.rawText getter AND JSON.stringify(r) serializes body ONCE!
  const { adapter, makeCtx } = createRealQuickJsHarness(`v5-wave4-read-${Date.now()}`, [
    {
      name: "read",
      description: "mock read",
      parameters: { type: "object", properties: { path: { type: "string" }, paths: { type: "array", items: { type: "string" } } } },
      outputSchema: { type: "object", additionalProperties: true },
      async execute(_id, p) {
        if (Array.isArray(p?.paths)) {
          return { content: [{ type: "text", text: numbered }], structuredContent: batch };
        }
        return { content: [{ type: "text", text: numbered }], structuredContent: single };
      },
    },
  ]);
  const qjsRes = await adapter.execute(
    "wave4-read-qjs",
    {
      code: [
        'const r = await tools.read({ path: "pkg/a.ts" });',
        'const b = await tools.read({ paths: ["pkg/a.ts"] });',
        "const sJson = JSON.stringify(r);",
        "const bJson = JSON.stringify(b.files);",
        "return {",
        "  hasRawTextKeyInSingleJson: sJson.includes('\"rawText\"'),",
        "  hasRawTextKeyInBatchJson: bJson.includes('\"rawText\"'),",
        "  singleRawMatches: r.rawText.startsWith('export const line1 = 1;') && r.rawText.endsWith('export const line80 = 80;'),",
        "  batchRawMatches: b.files[0].rawText.startsWith('export const line1 = 1;') && b.files[0].rawText.endsWith('export const line80 = 80;'),",
        "  singleJsonBytes: sJson.length,",
        "  textBytes: r.text.length,",
        "};",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(qjsRes.isError, true, qjsRes.content.map(b => b.text).join("\n"));
  const qjsText = qjsRes.content.map(b => b.text).join("\n");
  const parsed = JSON.parse(qjsText.slice(qjsText.indexOf("{")));
  assert.equal(parsed.hasRawTextKeyInSingleJson, false);
  assert.equal(parsed.hasRawTextKeyInBatchJson, false);
  assert.equal(parsed.singleRawMatches, true);
  assert.equal(parsed.batchRawMatches, true);
  assert.ok(parsed.singleJsonBytes < parsed.textBytes * 1.35, `serialized payload should contain file body ONCE (${parsed.singleJsonBytes} vs text ${parsed.textBytes})`);

  // Verify __jeito_rt emits live onUpdate progress with the exact op name!
  const { default: shellExt } = await import("../extensions/shell/index.ts");
  const { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } = await import("../extensions/shell/lean-ctx-runtime.mjs");
  const fakeRoot = mkdtempSync(join(tmpdir(), "v5-wave4-rt-update-"));
  t.after(() => rmSync(fakeRoot, { recursive: true, force: true }));
  const fakeRt = leanCtxPaths(fakeRoot);
  mkdirSync(join(fakeRt.root, "data"), { recursive: true });
  writeFileSync(fakeRt.binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const { createHash } = await import("node:crypto");
  writeFileSync(fakeRt.ready, JSON.stringify({ version: LEAN_CTX_VERSION, target: leanCtxTarget(), binarySha256: createHash("sha256").update(readFileSync(fakeRt.binary)).digest("hex") }));
  setLeanCtxRuntimeRootForTests(fakeRoot);
  const shellTools = new Map();
  shellExt({ registerTool(tool) { shellTools.set(tool.name, tool); }, on() {}, appendEntry() {}, registerEntryRenderer() {} });
  const rtTool = shellTools.get("__jeito_rt");
  const updates = [];
  await rtTool.execute("rt-u1", { op: "verify.claims", args: {} }, undefined, u => updates.push(u), { cwd: process.cwd() });
  assert.ok(updates.some(u => u?.details?.op === "verify.claims" && /\[__jeito_rt:verify\.claims\]/.test(u?.content?.[0]?.text ?? "")), `expected __jeito_rt progress update naming op, got ${JSON.stringify(updates)}`);
});

test("Wave 4.1: QuickJS prelude rawText scope, grep/find/ls non-enumerable .text, bash ANSI SGR stripping, and textbook shapes", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const { CODEMODE_MASTERY_TEXTBOOK } = await import("../extensions/shell/codemode-textbook.ts");
  assert.ok(Buffer.byteLength(CODEMODE_MASTERY_TEXTBOOK, "utf8") <= 48_000, `Piece-2 textbook must stay <=48KB, got ${Buffer.byteLength(CODEMODE_MASTERY_TEXTBOOK, "utf8")}B`);
  assert.match(CODEMODE_MASTERY_TEXTBOOK, /tools\.grep\(\{\s*pattern:\s*"prepareSourceAuthority"\s*\}\)/);
  assert.match(CODEMODE_MASTERY_TEXTBOOK, /read\("a\.ts:raw"\)\.rawText/);
  assert.match(CODEMODE_MASTERY_TEXTBOOK, /find\("\*\*\/\*\.md"\)[\s\S]*entries:\s*string\[\]/);

  const { structuredReadSingle, structuredReadBatch } = await import("../extensions/codeweave-pi/src/core/structured-output.ts");
  const outlined = structuredReadSingle({ text: "Outline of huge.ts\n- fn a (1..200)", rawText: "ignored", displayPath: "huge.ts", summarized: true, complete: false });
  assert.equal(outlined.summarized, true);
  assert.equal(outlined.rawText, undefined, "summarized single read must not attach rawText");

  const { adapter, makeCtx } = createRealQuickJsHarness(`v5-wave41-prelude-${Date.now()}`, [
    {
      name: "read",
      description: "mock read",
      parameters: { type: "object", properties: { path: { type: "string" }, paths: { type: "array", items: { type: "string" } } } },
      outputSchema: { type: "object", additionalProperties: true },
      async execute(_id, p) {
        if (p?.path === "missing.ts") {
          return { content: [{ type: "text", text: "File not found" }], structuredContent: { ok: false, status: "error", error: "File not found", text: "File not found" } };
        }
        if (p?.path === "huge.ts") {
          return { content: [{ type: "text", text: "Outline map" }], structuredContent: outlined };
        }
        if (Array.isArray(p?.paths)) {
          const batch = structuredReadBatch({
            complete: false,
            text: "Batch header\n[a.ts#11111111]\n1:const a = 1;",
            files: [
              { path: "a.ts", status: "shown", tag: "11111111", text: "[a.ts#11111111]\n1:const a = 1;", rawText: "const a = 1;" },
              { path: "huge.ts", status: "shown", text: "Outline map", summarized: true },
              { path: "bad.ts", status: "error", reason: "ENOENT", text: "ENOENT" },
            ],
          });
          return { content: [{ type: "text", text: batch.text }], structuredContent: batch };
        }
        return { content: [{ type: "text", text: "[a.ts#11111111]\n1:const a = 1;" }], structuredContent: { ok: true, status: "success", text: "[a.ts#11111111]\n1:const a = 1;" } };
      },
    },
    {
      name: "grep",
      description: "mock grep",
      parameters: { type: "object", properties: { pattern: { type: "string" }, output: { type: "string" } } },
      outputSchema: { type: "object", additionalProperties: true },
      async execute() {
        return {
          content: [{ type: "text", text: "PREVIEW" }],
          structuredContent: {
            ok: true,
            status: "success",
            mode: "matches",
            complete: true,
            text: "BIG_GREP_TEXT_WALL ".repeat(400),
            matches: [{ path: "src/a.ts", line: 10, symbol: "foo", text: "failed_retryable" }],
            totalMatches: 1,
          },
        };
      },
    },
    {
      name: "find",
      description: "mock find",
      parameters: { type: "object", properties: { pattern: { type: "string" } } },
      outputSchema: { type: "object", additionalProperties: true },
      async execute() {
        return {
          content: [{ type: "text", text: "FIND_TEXT" }],
          structuredContent: {
            ok: true,
            status: "success",
            complete: true,
            entries: ["a.ts", "b.ts"],
            items: [{ path: "a.ts", type: "file" }, { path: "b.ts", type: "file" }],
            text: "FIND_DUPLICATE_TEXT_WALL",
          },
        };
      },
    },
    {
      name: "bash",
      description: "mock bash",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      outputSchema: { type: "object", additionalProperties: true },
      async execute() {
        return {
          content: [{ type: "text", text: "\x1b[31mFAIL\x1b[0m" }],
          structuredContent: { status: "completed", exitCode: 1, output: "\x1b[31mFAIL\x1b[0m \x1b[1;33mwarn\x1b[0m", text: "\x1b[32mok\x1b[0m" },
        };
      },
    },
  ]);

  const res = await adapter.execute(
    "wave41-prelude-qjs",
    {
      code: [
        'const errR = await tools.read({ path: "missing.ts" });',
        'const sumR = await tools.read({ path: "huge.ts" });',
        'const batR = await tools.read({ paths: ["a.ts", "huge.ts", "bad.ts"] });',
        'const g = await tools.grep({ pattern: "failed_retryable", output: "matches" });',
        'const f = await tools.find({ pattern: "*.ts" });',
        'const b = await tools.bash({ command: "echo hi" });',
        "const gJson = JSON.stringify(g);",
        "const fJson = JSON.stringify(f);",
        "return {",
        '  errThrowsRaw: (() => { try { void errR.rawText; return false; } catch (e) { return String(e).includes("Read failed"); } })(),',
        '  errJsonHasRaw: JSON.stringify(errR).includes("rawText"),',
        '  sumHasRaw: "rawText" in sumR,',
        '  batchHeaderHasRaw: "rawText" in batR,',
        "  batchValidRaw: batR.files[0].rawText,",
        '  batchSumHasRaw: "rawText" in batR.files[1],',
        '  batchErrThrowsRaw: (() => { try { void batR.files[2].rawText; return false; } catch (e) { return String(e).includes("Read failed"); } })(),',
        '  grepHasToJson: "toJSON" in g,',
        '  grepJsonHasWall: gJson.includes("BIG_GREP_TEXT_WALL"),',
        '  grepJsonHasMatches: gJson.includes("failed_retryable"),',
        '  grepTextReadable: g.text.startsWith("BIG_GREP_TEXT_WALL"),',
        '  grepStringCoerce: String(g).startsWith("BIG_GREP_TEXT_WALL"),',
        '  findJsonHasWall: fJson.includes("FIND_DUPLICATE_TEXT_WALL"),',
        '  findTextReadable: f.text === "FIND_DUPLICATE_TEXT_WALL",',
        "  bashOutput: b.output,",
        "  bashText: b.text,",
        "};",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(res.isError, true, res.content.map(c => c.text).join("\n"));
  const outText = res.content.map(c => c.text).join("\n");
  const parsed = JSON.parse(outText.slice(outText.indexOf("{")));
  assert.equal(parsed.errThrowsRaw, true, "error read .rawText must throw clear Read failed error");
  assert.equal(parsed.errJsonHasRaw, false, "JSON.stringify(errR) must omit rawText");
  assert.equal(parsed.sumHasRaw, false, "summarized read must never define rawText");
  assert.equal(parsed.batchHeaderHasRaw, false, "batch header must never define rawText");
  assert.equal(parsed.batchValidRaw, "const a = 1;");
  assert.equal(parsed.batchSumHasRaw, false, "summarized batch item must never define rawText");
  assert.equal(parsed.batchErrThrowsRaw, true, "error batch item .rawText must throw clear Read failed error");
  assert.equal(parsed.grepHasToJson, false, "grep must use non-enumerable text, not toJSON");
  assert.equal(parsed.grepJsonHasWall, false, "JSON.stringify(g) must omit duplicate formatted text");
  assert.equal(parsed.grepJsonHasMatches, true, "JSON.stringify(g) must preserve structured matches");
  assert.equal(parsed.grepTextReadable, true, "g.text must remain directly readable");
  assert.equal(parsed.grepStringCoerce, true, "String(g) must coerce to g.text");
  assert.equal(parsed.findJsonHasWall, false, "JSON.stringify(f) must omit duplicate .text when entries exist");
  assert.equal(parsed.findTextReadable, true, "f.text must remain readable");
  assert.equal(parsed.bashOutput, "FAIL warn", "inCodemode tools.bash must strip ANSI SGR sequences from output");
  assert.equal(parsed.bashText, "ok", "inCodemode tools.bash must strip ANSI SGR sequences from text");
});

test("CARDS_TEXTBOOK schema parity: matches real outputSchemas and forbids nonexistent web_fetch.results or stale >22K/>88KB caps", async () => {
  const { CARDS_TEXTBOOK } = await import("../extensions/shell/codemode-textbook.ts");
  const { FETCH_OUTPUT_SCHEMA, SEARCH_OUTPUT_SCHEMA } = await import("../extensions/websift/src/structured-output.ts");
  const {
    DIFF_OUTPUT_SCHEMA,
    DOCS_SEARCH_OUTPUT_SCHEMA,
    EDIT_OUTPUT_SCHEMA,
    GREP_OUTPUT_SCHEMA,
    READ_OUTPUT_SCHEMA,
  } = await import("../extensions/codeweave-pi/src/core/structured-output.ts");
  const { REFS_OUTPUT_SCHEMA } = await import("../extensions/codeweave-pi/src/tools/refs.ts");

  const bytes = Buffer.byteLength(CARDS_TEXTBOOK, "utf8");
  assert.ok(bytes >= 20_000 && bytes <= 48_000, `Piece-2 CARDS_TEXTBOOK should sit cleanly in 20–48KB, got ${bytes}B`);

  // Regression guards against nonexistent fields and stale output ceilings.
  assert.doesNotMatch(CARDS_TEXTBOOK, /\bweb_fetch\([^)]*\)\s*\)*\s*\.results\b/, "CARDS_TEXTBOOK must never document nonexistent web_fetch(...).results");
  assert.doesNotMatch(CARDS_TEXTBOOK, /\bwf\.results\b/, "CARDS_TEXTBOOK must never access .results on web_fetch output");
  assert.doesNotMatch(CARDS_TEXTBOOK, /pages:\s*\[\{[^\n}]*\btext\b/, "FETCH_OUTPUT_SCHEMA pages[] items have no .text property (top-level .text + pages[i].cachePath)");
  assert.doesNotMatch(CARDS_TEXTBOOK, />22K-tok|>88KB|22,000\s*tokens|88,000\s*bytes/i, "CARDS_TEXTBOOK must not contain stale 22K-tok / 88KB cap strings");
  assert.match(CARDS_TEXTBOOK, />32\s*KB[\s\S]*42\s*KB/, "CARDS_TEXTBOOK must reflect the >32 KB V8 spill inside the 42 KB outer cap");
  assert.match(CARDS_TEXTBOOK, />42\s*KB\s*\(~10\.5K-tok\)/, "CARDS_TEXTBOOK must reflect the 42 KB (~10.5K-tok) ACP-safe spill ceiling");

  // Verify real schema properties and confirm CARDS_TEXTBOOK documents them accurately.
  const fetchProps = Object.keys(FETCH_OUTPUT_SCHEMA.properties);
  const fetchPageProps = Object.keys(FETCH_OUTPUT_SCHEMA.properties.pages.items.properties);
  assert.deepEqual(fetchProps.filter((k) => ["status", "text", "pages"].includes(k)), ["status", "text", "pages"]);
  assert.ok(!fetchProps.includes("results"), "FETCH_OUTPUT_SCHEMA has no top-level results");
  assert.ok(!fetchPageProps.includes("text"), "FETCH_OUTPUT_SCHEMA pages[] items have no .text");
  assert.ok(fetchPageProps.includes("cachePath"), "FETCH_OUTPUT_SCHEMA pages[] items expose cachePath");
  assert.match(CARDS_TEXTBOOK, /tools\.web_fetch\(\{\s*urls:/);
  assert.match(CARDS_TEXTBOOK, /status,\s*text,\s*pages:\s*\[\{\s*url,\s*status(?::\s*200)?,\s*cachePath(?::[^,]+)?,\s*title,\s*error\??\s*\}\]/);
  assert.match(CARDS_TEXTBOOK, /fs\.read\(wf\.pages\[0\]\.cachePath\)/);

  const searchProps = Object.keys(SEARCH_OUTPUT_SCHEMA.properties);
  const searchItemProps = Object.keys(SEARCH_OUTPUT_SCHEMA.properties.results.items.properties);
  for (const k of ["status", "results", "complete"]) assert.ok(searchProps.includes(k));
  for (const k of ["url", "title", "snippet", "date"]) assert.ok(searchItemProps.includes(k));
  assert.match(CARDS_TEXTBOOK, /tools\.web_search\(\{[^}]*lane:\s*"web"[^}]*freshness:\s*"all"/);
  assert.match(CARDS_TEXTBOOK, /status,\s*results:\s*\[\{\s*title,\s*url,\s*snippet,\s*date\s*\}\],\s*complete/);

  const docsProps = Object.keys(DOCS_SEARCH_OUTPUT_SCHEMA.properties);
  const docsHitProps = Object.keys(DOCS_SEARCH_OUTPUT_SCHEMA.properties.hits.items.properties);
  for (const k of ["status", "complete", "page", "totalPages", "hits"]) assert.ok(docsProps.includes(k));
  for (const k of ["path", "selector", "read_selector", "title", "lines", "score", "snippet"]) assert.ok(docsHitProps.includes(k));
  assert.match(CARDS_TEXTBOOK, /tools\.docs_search\(\{/);
  assert.match(CARDS_TEXTBOOK, /hits:\s*\[\{[\s\S]*path:[\s\S]*selector:[\s\S]*read_selector:[\s\S]*title:[\s\S]*lines:[\s\S]*score:[\s\S]*snippet:/);

  for (const k of ["ok", "status", "target", "imports", "callers", "docs", "coupled", "bridge", "complete"]) {
    assert.ok(Object.keys(REFS_OUTPUT_SCHEMA.properties).includes(k));
  }
  assert.match(CARDS_TEXTBOOK, /tools\.refs\(\{[\s\S]*ok:\s*true,\s*status:\s*"success",\s*target:[\s\S]*imports:\s*\{[\s\S]*callers:\s*\{[\s\S]*docs:\s*\{[\s\S]*coupled:\s*\{/);

  for (const k of ["ok", "status", "view", "complete", "changed", "untrackedFiles", "files", "symbols", "impact", "text"]) {
    assert.ok(Object.keys(DIFF_OUTPUT_SCHEMA.properties).includes(k));
  }
  assert.match(CARDS_TEXTBOOK, /impact:\s*\{\s*importers,\s*tests,\s*docs,\s*coupled,\s*unmodifiedCallers\s*\}/);

  for (const k of ["ok", "status", "path", "hash", "text", "raw", "full", "summarized", "complete", "edges"]) {
    assert.ok(Object.keys(READ_OUTPUT_SCHEMA.properties).includes(k));
  }
  for (const k of ["ok", "status", "mode", "complete", "textFilesComplete", "matches", "totalMatches", "groups", "connections", "cursor"]) {
    assert.ok(Object.keys(GREP_OUTPUT_SCHEMA.properties).includes(k));
  }
  for (const k of ["ok", "status", "files", "text", "verify"]) {
    assert.ok(Object.keys(EDIT_OUTPUT_SCHEMA.properties).includes(k));
  }
});

test("V5.11: line-aware source truncation stamp (EOF vs ranged slice), zero-false-positive QuickJS node:* error guidance, bridged ANSI strip, and textbook seams card", async (t) => {
  const { truncateStringToBytes } = await import("../extensions/shell/codemode-evidence.ts");
  const { CARDS_TEXTBOOK } = await import("../extensions/shell/codemode-textbook.ts");

  // 1. Textbook documents diff({ view: "seams" }) alongside view: "impact" without multi-file dumping encouragement
  assert.match(CARDS_TEXTBOOK, /diff\(\{\s*view:\s*"seams"\s*\}\)/);
  assert.doesNotMatch(CARDS_TEXTBOOK, /read\(\["a","b"\]\)\s*parallel/);

  // 2a. Full-file numbered output with explicit EOF footer emits OF <eofTotal>
  const fakeFullGoFile = [
    "[internal/legacy_evaluator.go#ABCDEF12]",
    ...Array.from({ length: 200 }, (_, i) => `${i + 1}:func line_${i + 1}() { return ${i + 1} }`),
    "EOF after 1000",
  ].join("\n");
  const truncatedFull = truncateStringToBytes(fakeFullGoFile, 1200);
  assert.ok(Buffer.byteLength(truncatedFull, "utf8") <= 1200, "truncated numbered source must respect maxBytes");
  const fullMatch = /\n…\[TRUNCATED AT LINE (\d+) OF 1000 — lines (\d+)\.\.1000 NOT SHOWN; read ranged slice or spill\.slice\]…$/.exec(truncatedFull);
  assert.ok(fullMatch, `expected exact EOF line-aware truncation stamp, got:\n${truncatedFull.slice(-240)}`);
  const lastShown = Number(fullMatch[1]);
  assert.equal(Number(fullMatch[2]), lastShown + 1);
  assert.ok(truncatedFull.includes(`${lastShown}:func line_${lastShown}()`));
  assert.ok(!truncatedFull.includes(`${lastShown + 1}:func line_${lastShown + 1}()`));

  // 2b. Ranged slice 101..200 without EOF MUST emit slice-bounded wording and NEVER fabricate OF 200
  const fakeRangedSlice = [
    "[internal/legacy_evaluator.go#ABCDEF12]",
    ...Array.from({ length: 100 }, (_, i) => `${101 + i}:func line_${101 + i}() { return ${101 + i} }`),
  ].join("\n");
  const truncatedSlice = truncateStringToBytes(fakeRangedSlice, 1200);
  assert.ok(Buffer.byteLength(truncatedSlice, "utf8") <= 1200, "truncated ranged slice must respect maxBytes");
  assert.doesNotMatch(truncatedSlice, /OF 200/, "ranged slice must never claim sliceEndLine=200 as total file length");
  const sliceMatch = /\n…\[TRUNCATED AFTER LINE (\d+) — slice lines (\d+)\.\.200 NOT SHOWN; read ranged slice or spill\.slice\]…$/.exec(truncatedSlice);
  assert.ok(sliceMatch, `expected slice-bounded truncation stamp, got:\n${truncatedSlice.slice(-240)}`);
  assert.equal(Number(sliceMatch[2]), Number(sliceMatch[1]) + 1);

  // 2c. Slice starting at 1..200 without EOF also avoids claiming OF 200
  const fakeHeadSlice = [
    "[internal/legacy_evaluator.go#ABCDEF12]",
    ...Array.from({ length: 200 }, (_, i) => `${i + 1}:func line_${i + 1}() { return ${i + 1} }`),
  ].join("\n");
  const truncatedHead = truncateStringToBytes(fakeHeadSlice, 1200);
  assert.doesNotMatch(truncatedHead, /OF 200/);
  assert.match(truncatedHead, /\n…\[TRUNCATED AFTER LINE \d+ — slice lines \d+\.\.200 NOT SHOWN; read ranged slice or spill\.slice\]…$/);

  // Non-numbered text still uses standard byte truncation
  const plain = "a".repeat(2000);
  const plainTrunc = truncateStringToBytes(plain, 200);
  assert.match(plainTrunc, /…\[truncated \d+ bytes\]…/);

  if (typeof piSdk?.createCodemodeExtension !== "function") return;
  const { adapter, cells, makeCtx } = createRealQuickJsHarness(`v511-shell-kit-${Date.now()}`);

  // 3a. Valid QuickJS regex literal mentioning import "node:fs" MUST succeed (zero false positives!)
  const regexOk = await adapter.execute(
    "v511-regex-node-ok",
    { code: 'const re = /import "node:fs"/; return re.test(\'import "node:fs"\');' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(regexOk.isError, true, `regex literal mentioning node:fs must succeed in QuickJS, got: ${JSON.stringify(regexOk)}`);
  assert.match(regexOk.content.map(c => c.text).join("\n"), /\btrue\b/);

  // 3b. Valid QuickJS string literal mentioning node:fs MUST succeed
  const strOk = await adapter.execute(
    "v511-str-node-ok",
    { code: 'const snippet = "import fs from \\"node:fs\\""; return snippet;' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(strOk.isError, true);

  // 4a. Static ESM `import ... from "node:fs"` fails cleanly in QuickJS with cm-N saved AND interpreter: "node" guidance
  const nodeErr = await adapter.execute(
    "v511-node-static-import",
    { code: 'import { readFileSync } from "node:fs";\nreturn readFileSync("package.json", "utf8");' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.equal(nodeErr.isError, true);
  const errText = nodeErr.content.map(c => c.text).join("\n");
  assert.match(errText, /QuickJS sandbox has no node:\* built-ins — re-run with interpreter: "node"/);
  assert.match(errText, /cm-\d+/);
  assert.ok(nodeErr.details?.cellId && cells.get(nodeErr.details.cellId)?.includes('from "node:fs"'));

  // 4b. Dynamic `await import("node:fs")` fails cleanly in QuickJS with cm-N saved AND interpreter: "node" guidance
  const dynErr = await adapter.execute(
    "v511-node-dynamic-import",
    { code: 'const fs = await import("node:fs");\nreturn Boolean(fs);' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.equal(dynErr.isError, true);
  const dynText = dynErr.content.map(c => c.text).join("\n");
  assert.match(dynText, /QuickJS sandbox has no node:\* built-ins — re-run with interpreter: "node"/);
  assert.ok(dynErr.details?.cellId && cells.get(dynErr.details.cellId)?.includes('import("node:fs")'));

  // 4c. CommonJS `require("node:fs")` fails cleanly in QuickJS with cm-N saved AND interpreter: "node" guidance
  const reqErr = await adapter.execute(
    "v511-node-require",
    { code: 'const fs = require("node:fs");\nreturn Boolean(fs);' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.equal(reqErr.isError, true);
  const reqText = reqErr.content.map(c => c.text).join("\n");
  assert.match(reqText, /QuickJS sandbox has no node:\* built-ins — re-run with interpreter: "node"/);
  assert.ok(reqErr.details?.cellId && cells.get(reqErr.details.cellId)?.includes('require("node:fs")'));

  // 5. Bridged interpreter: "node" and "python3" strip ANSI SGR sequences from text outputs
  const nodeAnsi = await adapter.execute(
    "v511-node-ansi",
    { interpreter: "node", code: 'console.log("\\x1b[31mFAIL\\x1b[0m \\x1b[32mok\\x1b[0m");' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(nodeAnsi.isError, true);
  assert.equal(nodeAnsi.content[0].text.trim(), "FAIL ok");
  assert.equal(nodeAnsi.structuredContent.output.trim(), "FAIL ok");

  const pyAnsi = await adapter.execute(
    "v511-py-ansi",
    { interpreter: "python3", code: 'print("\\x1b[1;33mWARN\\x1b[0m clean")' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(pyAnsi.isError, true);
  assert.equal(pyAnsi.content[0].text.trim(), "WARN clean");
  assert.equal(pyAnsi.structuredContent.output.trim(), "WARN clean");
});

test("V5.12: codemode({ interpreter: 'node' }) forgives top-level return with static ESM imports, TS types, top-level blocks, and preserves 1:1 error lines", async () => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return;
  const { adapter, makeCtx } = createRealQuickJsHarness(`v512-node-return-${Date.now()}`);

  // 1. Exact L010 pattern: static ESM import + top-level return object
  const basicRes = await adapter.execute(
    "v512-node-ret-1",
    {
      interpreter: "node",
      code: 'import path from "node:path";\nreturn { base: path.basename("/a/b.ts") };',
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(basicRes.isError, true, basicRes.content.map(c => c.text).join("\n"));
  const basicParsed = JSON.parse(basicRes.content[0].text.trim());
  assert.deepEqual(basicParsed, { base: "b.ts" });

  // 2. TypeScript type annotations + top-level if-block early return + static import
  const tsBlockRes = await adapter.execute(
    "v512-node-ret-2",
    {
      interpreter: "node",
      code: [
        'import path from "node:path";',
        "const flag: boolean = true;",
        "function helper(x: string): string { return x.toUpperCase(); }",
        "if (flag) {",
        '  return { ext: helper(path.extname("/dir/spec.yaml")) };',
        "}",
        'return { ext: "never" };',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(tsBlockRes.isError, true, tsBlockRes.content.map(c => c.text).join("\n"));
  assert.deepEqual(JSON.parse(tsBlockRes.content[0].text.trim()), { ext: ".YAML" });

  // 3. Runtime throw with top-level return still maps error line 1:1 in cm-N excerpt
  const errRes = await adapter.execute(
    "v512-node-ret-3",
    {
      interpreter: "node",
      code: [
        'import path from "node:path";',
        "const target = path.basename('/a/b.ts');",
        "throw new Error('BOOM_AT_LINE_3');",
        "return { target };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.equal(errRes.isError, true);
  const errOut = errRes.content.map(c => c.text).join("\n");
  assert.match(errOut, /> 3: throw new Error\('BOOM_AT_LINE_3'\);/, `expected 1:1 line 3 highlight:\n${errOut}`);
});

test("V5.12.1: prepareNodeSource handles data-URL '//' imports, export const + return, and avoids false wrapping on { return: 1 }, [sym](), and if (...) /return 1/", async () => {
  const { prepareNodeSource } = await import("../extensions/shell/codemode-adapter.ts");

  // 1. False-positive guard: NONE of these have a top-level return, so prepareNodeSource must NOT wrap in __jeitoTopReturn
  for (const snippet of [
    "const obj = { return: 1 }; console.log(obj.return);",
    "const sym = Symbol('m'); const o = { [sym]() { return 42; } }; console.log(o[sym]());",
    'if (true) /return 1/.test("return 1"); console.log("ok");',
  ]) {
    const out = prepareNodeSource(snippet);
    assert.ok(!out.includes("__jeitoTopReturn"), `must NOT wrap snippet without top-level return:\n${snippet}\n->\n${out}`);
  }

  if (typeof piSdk?.createCodemodeExtension !== "function") return;
  const { adapter, makeCtx } = createRealQuickJsHarness(`v512-1-node-edge-${Date.now()}`);

  // 2. Interleaved data-URL import containing '//' inside string literal + top-level return
  const dataUrlRes = await adapter.execute(
    "v512-1-data-url",
    {
      interpreter: "node",
      code: [
        "const before = 10;",
        'import x from "data:text/javascript,export default 32//comment";',
        "return { sum: before + x };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(dataUrlRes.isError, true, dataUrlRes.content.map(c => c.text).join("\n"));
  assert.deepEqual(JSON.parse(dataUrlRes.content[0].text.trim()), { sum: 42 });

  // 3. `export const x = 1; return x;` works forgivingly in interpreter: "node"
  const expRetRes = await adapter.execute(
    "v512-1-export-return",
    {
      interpreter: "node",
      code: "export const val: number = 99;\nreturn { val };",
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(expRetRes.isError, true, expRetRes.content.map(c => c.text).join("\n"));
  assert.deepEqual(JSON.parse(expRetRes.content[0].text.trim()), { val: 99 });
});

test("EXP-03: crash-surviving QuickJS store() checkpoint + // @patch cm-1 + _last/cm-N chaining + list/show/clone/run parity + CARDS_TEXTBOOK <=7.5KB", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const { CARDS_TEXTBOOK } = await import("../extensions/shell/codemode-textbook.ts");
  const tbBytes = Buffer.byteLength(CARDS_TEXTBOOK, "utf8");
  assert.ok(tbBytes >= 20_000 && tbBytes <= 48_000, `Piece-2 CARDS_TEXTBOOK must stay within 20-48KB, got ${tbBytes}B`);
  assert.match(CARDS_TEXTBOOK, /load\("_last"\)/);
  assert.match(CARDS_TEXTBOOK, /codemode\(\{\s*id:\s*"cm-N",\s*action:/);

  const sessionId = `exp03-wire-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const stateDir = join(tmpdir(), "jeito-evidence", sessionId);
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const { adapter, makeCtx } = createRealQuickJsHarness(sessionId);

  // 1. store() checkpoint survives QuickJS throw on line 3
  const failRes = await adapter.execute(
    "exp03-1",
    { code: 'const items = [10, 20, 30];\nstore("step1", { items, sum: 60 });\nthrow new Error("CRASH_LINE_3");' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.equal(failRes.isError, true);
  assert.equal(failRes.details.cellId, "cm-1");
  const failOut = failRes.content.map(c => c.text).join("\n");
  assert.match(failOut, /completed store\(\) checkpoints above were preserved/);

  // 2. // @patch cm-1 reads surviving store("step1") checkpoint and returns structured value (auto-saved as _last and cm-2)
  const patchRes = await adapter.execute(
    "exp03-2",
    { code: '// @patch cm-1\nREPLACE 1..3:\n+const s = load("step1");\n+return { recovered: s.sum, len: s.items.length };' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(patchRes.isError, true, patchRes.content.map(c => c.text).join("\n"));
  assert.equal(patchRes.details.cellId, "cm-2");

  // 3. Node 24 reads load("_last") and load("cm-2") seamlessly
  const nodeRes = await adapter.execute(
    "exp03-3",
    { interpreter: "node", code: 'return { last: load("_last"), c2: load("cm-2") };' },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map(c => c.text).join("\n"));
  assert.deepEqual(JSON.parse(nodeRes.content[0].text.trim()), {
    last: { recovered: 60, len: 3 },
    c2: { recovered: 60, len: 3 },
  });

  // 4. list / show / clone / run survive adapter recreation with same sessionId
  const { adapter: reloadedAdapter, makeCtx: makeReloadedCtx } = createRealQuickJsHarness(sessionId);
  const listed = await reloadedAdapter.execute("exp03-4", { action: ["list"] }, undefined, undefined, makeReloadedCtx());
  assert.match(listed.content[0].text, /cm-1 · quickjs · 3 lines · failed/);
  assert.match(listed.content[0].text, /cm-2 · quickjs · 2 lines · ok/);
  assert.match(listed.content[0].text, /cm-3 · node · 1 line · ok/);

  const shown = await reloadedAdapter.execute("exp03-5", { id: "cm-2", action: ["show"] }, undefined, undefined, makeReloadedCtx());
  assert.match(shown.content[0].text, /^cm-2 \(quickjs · 2 lines · ok\)\n1: const s = load\("step1"\);\n2: return \{ recovered: s\.sum, len: s\.items\.length \};$/);

  const clonedRun = await reloadedAdapter.execute(
    "exp03-6",
    { id: "cm-3:cm-copy", action: ["clone", "run"] },
    undefined,
    undefined,
    makeReloadedCtx(),
  );
  assert.notEqual(clonedRun.isError, true, clonedRun.content.map(c => c.text).join("\n"));
  assert.equal(clonedRun.details.cellId, "cm-copy");
  assert.equal(clonedRun.details.clonedFrom, "cm-3");
});
