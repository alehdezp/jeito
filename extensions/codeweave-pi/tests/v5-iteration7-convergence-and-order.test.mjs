import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import codeweaveExtension from "../index.ts";
import tooltapExtension from "../../tooltap/extensions/index.ts";

function makeCodeweavePi() {
  const tools = new Map();
  const handlers = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerShortcut() {},
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
    tool(name) { return tools.get(name); },
    async emit(event, payload, ctx) {
      let last;
      for (const fn of handlers.get(event) ?? []) {
        const res = await fn(payload, ctx);
        if (res !== undefined) last = res;
      }
      return last;
    },
  };
}

function makeCtx(cwd, { sessionId = "sess-iter7", branch = [] } = {}) {
  return {
    cwd,
    readOnly: true,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => cwd,
      getBranch: () => branch,
    },
  };
}

test("Iter 7.1: exploration_paralysis is retired — read and codemode exploration turns stay 100% silent with zero scolding hints", async t => {

  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter7-no-paralysis-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "src"), { recursive: true });
  for (let i = 1; i <= 22; i++) {
    await writeFile(join(root, "src", `mod${i}.ts`), `export const mod${i} = ${i};\n`);
  }

  const pi = makeCodeweavePi();
  codeweaveExtension(pi);
  const readTool = pi.tool("read");
  const ctx = makeCtx(root, { sessionId: "iter7-no-paralysis" });

  // 3 codemode turns reading 20 distinct files -> zero 💡 paralysis scolding.
  for (let turn = 1; turn <= 3; turn++) {
    await pi.emit("tool_call", { toolCallId: `cm-${turn}`, toolName: "codemode" }, ctx);
    if (turn <= 2) {
      for (let i = 1; i <= 10; i++) {
        const idx = (turn - 1) * 10 + i;
        await pi.emit("tool_call", { toolCallId: `cm-${turn}-r${idx}`, parentToolCallId: `cm-${turn}`, toolName: "read" }, ctx);
        const r = await readTool.execute(`cm-${turn}-r${idx}`, { path: `src/mod${idx}.ts` }, undefined, undefined, ctx);
        assert.doesNotMatch(r.content[0].text, /💡/);
      }
    }
    const res = await pi.emit("tool_result", {
      toolCallId: `cm-${turn}`,
      toolName: "codemode",
      content: [{ type: "text", text: `Script completed\nOutput:\nturn${turn}` }],
      details: {},
    }, ctx);
    assert.doesNotMatch(res?.content?.map(b => b.text).join("\n") ?? "", /💡/);
  }

  // 8 direct single-file reads -> zero 💡 scolding hints.
  for (let i = 1; i <= 8; i++) {
    const r = await readTool.execute(`dr-${i}`, { path: `src/mod${i}.ts` }, undefined, undefined, ctx);
    assert.doesNotMatch(r.content[0].text, /💡/, `read #${i} must stay silent`);
  }
});

test("Iter 7.2: tooltap prepareLoadout sorts visibleDeclared by policy.order (codemode #1) and keeps tools[] byte-identical across turns", async () => {
  const registered = new Map();
  const handlers = new Map();
  const eventListeners = new Map();
  let active = [];

  const registerBuiltin = (name, extra = {}) => {
    registered.set(name, {
      name,
      label: name,
      description: `${name} tool`,
      parameters: { type: "object", properties: {} },
      exposure: "direct",
      ...extra,
    });
  };
  // Registration order mirrors Pi 1.6.0: read/bash/edit/write first, codemode last (defaultActive: false).
  registerBuiltin("read");
  registerBuiltin("bash");
  registerBuiltin("edit");
  registerBuiltin("write");
  registerBuiltin("grep");
  registerBuiltin("opt_late");
  registerBuiltin("codemode", { exposure: "model-only", defaultActive: false });
  // Simulate Pi 1.6.0 initial active tools BEFORE tooltap session_start (codemode absent because defaultActive:false).
  active = ["read", "bash", "edit", "write", "grep"];

  const pi = {
    on(event, fn) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    events: {
      on(event, fn) {
        eventListeners.set(event, [...(eventListeners.get(event) ?? []), fn]);
        return () => {
          eventListeners.set(event, (eventListeners.get(event) ?? []).filter(h => h !== fn));
        };
      },
      emit(event, payload) {
        for (const fn of eventListeners.get(event) ?? []) fn(payload);
      },
    },
    registerTool(def) {
      registered.set(def.name, def);
    },
    getAllTools() {
      return [...registered.values()];
    },
    getActiveTools() {
      return [...active];
    },
    // Reproduce Pi 1.6.0 #11495 _applyToolLoadout semantics: kept active tools stay first in old order, newly active append at tail!
    setActiveTools(names) {
      const requested = new Set(names);
      const kept = active.filter(name => requested.has(name));
      active = [...new Set([...kept, ...requested])].filter(name => registered.has(name));
    },
  };

  const dir = mkdtempSync(join(tmpdir(), "v5-iter7-tooltap-order-"));
  try {
    tooltapExtension(pi, {
      agentDir: dir,
      cwd: dir,
      projectTrusted: false,
      userConfigOverride: {
        defaults: { access: "on-demand" },
        order: ["codemode", "read", "edit", "write", "grep", "bash", "tools"],
        tools: {
          codemode: { access: "always" },
          read: { access: "always" },
          edit: { access: "always" },
          write: { access: "always" },
          grep: { access: "always" },
          bash: { access: "always" },
          opt_late: { access: "on-demand" },
        },
        notifyOnSessionStart: false,
        diagnostics: false,
      },
    });

    const ctx = {
      cwd: dir,
      model: { provider: "custom-gateway", api: "openai-completions", id: "gemini-4-neon", compat: {} },
      sessionManager: {
        getSessionId: () => "iter7-order-sess",
        getBranch: () => [],
        buildSessionContext: () => ({ messages: [] }),
      },
    };
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);

    // Without prepareLoadout sorting, Pi 1.6.0 kept [read, bash, edit, write, grep] before codemode/tools!
    assert.equal(active[0], "read", "precondition: Pi 1.6.0 kept order starts with read");
    assert.ok(active.indexOf("codemode") > 0, "precondition: Pi 1.6.0 appended codemode after kept tools");

    const runLoadout = () => {
      const declared = active.map(name => registered.get(name)).filter(Boolean);
      const callable = declared.filter(t => t.exposure !== "model-only");
      const toolsDef = registered.get("tools");
      const changes = toolsDef.prepareLoadout({
        declared,
        callable,
        registered: [...registered.values()],
        getExposure: name => registered.get(name)?.exposure ?? "direct",
        getNamespace: name => registered.get(name)?.namespace,
        getPromptGuidelines: name => registered.get(name)?.promptGuidelines ?? [],
      });
      const hidden = new Set(changes?.hiddenDeclarations ?? []);
      const visible = declared
        .filter(tool => !hidden.has(tool.name))
        .map(tool => ({
          name: tool.name,
          description: changes?.descriptions?.[tool.name] ?? tool.description,
        }));
      return { visible, hidden, declaredNames: declared.map(t => t.name) };
    };

    const turn1 = runLoadout();
    assert.deepEqual(
      turn1.visible.map(t => t.name),
      ["codemode", "read", "edit", "write", "grep", "bash", "tools"],
      "prepareLoadout must sort visibleDeclared by policy.order with codemode #1",
    );

    // Enable a gateway-late tool mid-epoch -> visible tools[] must remain 100% byte-identical!
    const toolsDef = registered.get("tools");
    await toolsDef.execute("t-enable", { request: "opt_late" }, undefined, undefined, ctx);
    assert.ok(active.includes("opt_late"), "opt_late becomes active for ctx.executeTool/codemode");

    const turn2 = runLoadout();
    assert.ok(turn2.hidden.has("opt_late"), "opt_late stays hidden on gateway route");
    assert.deepEqual(turn2.visible, turn1.visible, "visible tools[] must stay 100% byte-identical across turns");

    // draft-lift tooltap:project-context:v1 must also emit the exact same policy.order!
    let projected;
    pi.events.emit("tooltap:project-context:v1", {
      sessionId: "iter7-order-sess",
      model: ctx.model,
      messages: [],
      tools: [...registered.values()].filter(t => active.includes(t.name)),
      reply: res => { projected = res; },
    });
    assert.ok(projected && Array.isArray(projected.tools));
    assert.deepEqual(
      projected.tools.map(t => t.name),
      ["codemode", "read", "edit", "write", "grep", "bash", "tools"],
      "draft-lift projection must match policy.order",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Iter 7.2b: real stock Pi 1.6.0 AgentSession orders provider tools[] with codemode #1 per policy.order", async () => {
  const DEFAULT_STOCK_ROOT = process.env.PI_STOCK_ROOT || join(homedir(), ".local", "share", "mise", "installs", "node", process.versions.node, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  if (!existsSync(DEFAULT_STOCK_ROOT)) return;

  const stockParentUrl = pathToFileURL(join(DEFAULT_STOCK_ROOT, "package.json")).href;
  const stockDistPrefix = pathToFileURL(join(DEFAULT_STOCK_ROOT, "dist/")).href;
  const moduleHooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@earendil-works/pi-coding-agent" || specifier.startsWith("@earendil-works/pi-")) {
        return nextResolve(specifier, { ...context, parentURL: stockParentUrl });
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith(stockDistPrefix) && url.endsWith(".js")) {
        const filePath = fileURLToPath(url);
        const dir = dirname(filePath);
        const base = filePath.slice(dir.length + 1);
        const match = readdirSync(dir).find(name => name.startsWith(`${base}.pre-deferred-tools-api-`) && name.endsWith(".bak"));
        if (match) {
          return { format: "module", source: readFileSync(join(dir, match), "utf8"), shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });

  const origFetch = globalThis.fetch;
  const origAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "v5-iter7-pi16-order-"));
  process.env.PI_CODING_AGENT_DIR = dir;

  try {
    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    const { createCodemodeToolDefinition } = await import(pathToFileURL(join(DEFAULT_STOCK_ROOT, "dist/extensions/codemode/tool.js")).href);

    const modelRuntime = await sdk.ModelRuntime.create({
      credentials: new ai.InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    modelRuntime.hasConfiguredAuth = () => true;
    modelRuntime.getAuth = async () => ({ auth: { apiKey: "offline-key" }, env: {} });
    modelRuntime.registerProvider("offline", {
      api: "openai-completions",
      baseUrl: "https://offline.invalid/v1",
      apiKey: "offline-key",
      models: [{
        id: "ordinary",
        name: "Ordinary",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 2048,
      }],
    });

    const requests = [];
    const queue = [
      { type: "toolCall", name: "tools", arguments: { request: "opt_late" } },
      { type: "text", text: "Done." },
    ];
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(typeof init.body === "string" ? init.body : Buffer.from(init.body).toString("utf8"));
      requests.push(body);
      const step = queue.shift();
      const delta = step.type === "toolCall"
        ? { role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: step.name, arguments: JSON.stringify(step.arguments) } }] }
        : { role: "assistant", content: step.text };
      const sse = [
        `data: ${JSON.stringify({ id: "cmpl_1", object: "chat.completion.chunk", created: 1, model: "ordinary", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "cmpl_1", object: "chat.completion.chunk", created: 1, model: "ordinary", choices: [{ index: 0, delta: {}, finish_reason: step.type === "toolCall" ? "tool_calls" : "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    };

    const settingsManager = sdk.SettingsManager.inMemory({
      defaultTools: ["read", "bash", "edit", "write"],
      transport: "sse",
      cacheWarming: "off",
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const loader = new sdk.DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [pi => {
        // Mimic Pi 1.6.0 built-in codemode (defaultActive: false) registered after builtins!
        pi.registerTool({ ...createCodemodeToolDefinition(), defaultActive: false });
        pi.registerTool({
          name: "opt_late",
          label: "opt_late",
          description: "Optional late tool.",
          parameters: { type: "object", properties: {} },
          async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },
        });
        tooltapExtension(pi, {
          agentDir: dir,
          cwd: dir,
          projectTrusted: false,
          userConfigOverride: {
            defaults: { access: "on-demand" },
            order: ["codemode", "read", "edit", "write", "bash", "tools"],
            tools: {
              codemode: { access: "always" },
              read: { access: "always" },
              edit: { access: "always" },
              write: { access: "always" },
              bash: { access: "always" },
              opt_late: { access: "on-demand" },
            },
            notifyOnSessionStart: false,
            diagnostics: false,
          },
        });
      }],
    });
    await loader.reload();
    const { session } = await sdk.createAgentSession({
      cwd: dir,
      agentDir: dir,
      model: modelRuntime.getModel("offline", "ordinary"),
      modelRuntime,
      resourceLoader: loader,
      settingsManager,
      sessionManager: sdk.SessionManager.inMemory(dir),
      thinkingLevel: "off",
    });
    await session.bindExtensions({ onError: error => { throw new Error(String(error.error)); } });

    try {
      await session.prompt("Check tool ordering.");
      assert.equal(requests.length, 2);
      const req0Names = requests[0].tools.map(t => t.function.name);
      assert.deepEqual(
        req0Names,
        ["codemode", "read", "edit", "write", "bash", "tools"],
        `real Pi 1.6.0 provider tools[] must respect policy.order with codemode #1, got ${JSON.stringify(req0Names)}`,
      );
      assert.deepEqual(requests[1].tools, requests[0].tools, "provider tools[] must stay 100% byte-identical after gateway enablement");
      assert.deepEqual(requests[1].messages[0], requests[0].messages[0], "system prompt must stay 100% byte-identical");
    } finally {
      await session.dispose();
    }
  } finally {
    moduleHooks.deregister();
    globalThis.fetch = origFetch;
    if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = origAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
