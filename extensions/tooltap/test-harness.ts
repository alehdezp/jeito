import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import tooltapExtension, {
  JEITO_DENSITY_BUDGETS,
  contextEventForPiVersion,
  modelSupportsNativeAppend,
  renderToolsCall,
  renderToolsResult,
  resetDisplayDensityForTests,
  resolveEffectiveRoute,
  type TooltapOptions,
} from "./extensions/index.ts";
import { loadPolicy } from "./extensions/policy.ts";

const cleanModelText = (value: unknown) =>
  !String(JSON.stringify(value ?? "")).match(
    /search_tools|tool_proxy|\bproxy\b|\bhidden (?:tool|tools|contract|contracts)\b|\bload hidden\b|\bloaded by\b|\balready loaded\b/i,
  );

function makeSeedTools(): any[] {
  return [
    { name: "read", label: "Read", description: "Read files.", parameters: { type: "object", properties: {} }, exposure: "direct" },
    { name: "write", label: "Write", description: "Write files.", parameters: { type: "object", properties: {} }, exposure: "direct" },
    { name: "edit", label: "Edit", description: "Edit files.", parameters: { type: "object", properties: {} }, exposure: "direct" },
    {
      name: "bash",
      label: "Bash",
      description: "Run shell.",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
      outputSchema: { type: "object", properties: { output: { type: "string" }, exitCode: { type: "integer" } }, required: ["output"] },
      exposure: "direct",
      execute: async (_id: string, args: any) => ({ content: [{ type: "text", text: `bash:${args.command}` }], details: {} }),
    },
    {
      name: "hidden_tool",
      label: "Hidden Tool",
      description: "Unlisted probe tool.",
      promptSnippet: "Hidden snippet",
      promptGuidelines: ["Hidden guideline"],
      parameters: { type: "object", properties: { query: { type: "string", minLength: 3 } }, required: ["query"], additionalProperties: false },
      exposure: "direct",
      execute: async (_id: string, args: any) => {
        if (typeof args?.query !== "string" || args.query.length < 3) {
          return { content: [{ type: "text", text: "Validation failed: query minLength 3" }], isError: true, details: {} };
        }
        return { content: [{ type: "text", text: `hidden:${args.query}` }], details: { original: true } };
      },
    },
    {
      name: "stream_tool",
      label: "Stream Tool",
      description: "Streaming passthrough probe.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
      exposure: "direct",
      execute: async (_id: string, _args: any, signal?: AbortSignal, onUpdate?: Function) => {
        onUpdate?.({ content: [{ type: "text", text: "progress" }] });
        if (signal?.aborted) return { content: [{ type: "text", text: "aborted" }], isError: true, details: {} };
        return { content: [{ type: "image", data: "zzz", mimeType: "image/png" }], details: { kind: "visual" } };
      },
    },
    {
      name: "frozen_tool",
      label: "Frozen Tool",
      description: "Frozen result passthrough probe.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      exposure: "direct",
      execute: async () => Object.freeze({ content: Object.freeze([{ type: "text", text: "frozen" }]), details: Object.freeze({ immutable: true }) }),
    },
    {
      name: "only_name_tool",
      label: "Only Name",
      description: "SECRET ORBITAL DIAGNOSTIC KEYWORDS",
      parameters: { type: "object", properties: { val: { type: "string" } }, required: ["val"], additionalProperties: false },
      exposure: "direct",
      execute: async (_id: string, args: any) => ({ content: [{ type: "text", text: `secret:${args.val}` }], details: {} }),
    },
    {
      name: "disabled_tool",
      label: "Disabled",
      description: "Disabled tool.",
      parameters: { type: "object", properties: {} },
      exposure: "direct",
      execute: async () => ({ content: [{ type: "text", text: "should-never-run" }], details: {} }),
    },
    {
      name: "model_only_tool",
      label: "Model Only",
      description: "Interactive orchestrator.",
      parameters: { type: "object", properties: {} },
      exposure: "model-only",
      execute: async () => ({ content: [{ type: "text", text: "model-only" }], details: {} }),
    },
    {
      name: "marker_tool",
      label: "Marker Tool",
      description: "Marker probe.",
      parameters: { type: "object", properties: {} },
      exposure: "direct",
      execute: async () => ({ content: [{ type: "text", text: "marker" }], details: {} }),
    },
    {
      name: "skeleton_cache_tool",
      label: "Skeleton",
      description: "Cache test skeleton.",
      parameters: { type: "object", properties: {} },
      exposure: "direct",
      execute: async () => ({ content: [{ type: "text", text: "skeleton" }], details: {} }),
    },
    {
      name: "web_search_x",
      label: "X Search",
      description: "Find cited first-hand X posts.",
      parameters: { type: "object", properties: {} },
      exposure: "direct",
      execute: async () => ({ content: [{ type: "text", text: "x-search" }], details: {} }),
    },
  ];
}

function makeRuntime(seedTools?: any[], seedEntries: any[] = [], seedMessages: any[] = [], extra: { cwd?: string; trusted?: boolean } = {}) {
  const handlers: Record<string, Function[]> = {};
  const registered: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const notifications: Array<{ content: string; kind: string }> = [];
  const statuses: Array<{ id: string; text: string | undefined }> = [];
  const sentMessages: any[] = [];
  const autocompleteWrappers: Function[] = [];
  let activeTools: string[] = [];
  let sessionMessages: any[] = [...seedMessages];
  const sessionEntries: any[] = [...seedEntries];
  const tools: any[] = seedTools ? [...seedTools] : makeSeedTools();

  const allTools = () => tools.map(t => (registered[t.name] ? { ...t, ...registered[t.name] } : t));

  const pi: any = {
    events: createEventBus(),
    getAllTools: allTools,
    registerTool(def: any) {
      registered[def.name] = def;
      const idx = tools.findIndex(t => t.name === def.name);
      if (idx >= 0) tools[idx] = { ...tools[idx], ...def };
      else tools.push(def);
    },
    setActiveTools(names: string[]) {
      activeTools = [...new Set(names)];
    },
    getActiveTools() {
      return [...activeTools];
    },
    registerCommand(name: string, opts: any) {
      commands[name] = opts;
    },
    on(event: string, cb: Function) {
      (handlers[event] ||= []).push(cb);
      return () => {};
    },
    sendMessage(message: any, opts: any) {
      sentMessages.push({ message, options: opts });
    },
    appendEntry(customType: string, data: any) {
      sessionEntries.push({ type: "custom", customType, data });
    },
  };

  async function runBeforeToolCall(toolName: string, input: unknown) {
    for (const cb of handlers.tool_call ?? []) {
      const res = await cb({ type: "tool_call", toolName, toolCallId: "tc", input }, ctx);
      if (res?.block) return res;
    }
    return undefined;
  }

  async function runToolResult(toolName: string, input: unknown, result: any, isError: boolean) {
    let current = {
      content: result?.content ?? [],
      details: result?.details,
      structuredContent: result?.structuredContent,
      isError,
    };
    for (const cb of handlers.tool_result ?? []) {
      const hook = await cb({ type: "tool_result", toolName, toolCallId: "tc", input, ...current }, ctx);
      if (hook) {
        if (hook.content !== undefined) current.content = hook.content;
        if (hook.details !== undefined) current.details = hook.details;
        if (hook.structuredContent !== undefined) current.structuredContent = hook.structuredContent;
        if (hook.isError !== undefined) current.isError = hook.isError;
      }
    }
    return current;
  }

  const ctx: any = {
    model: undefined,
    cwd: extra.cwd ?? process.cwd(),
    isProjectTrusted: () => extra.trusted ?? false,
    ui: {
      setStatus(id: string, text: string | undefined) {
        statuses.push({ id, text });
      },
      notify(content: string, kind: string) {
        notifications.push({ content, kind });
      },
      addAutocompleteProvider(wrapper: Function) {
        autocompleteWrappers.push(wrapper);
      },
    },
    sessionManager: {
      getSessionId: () => "test-session",
      getBranch: () => sessionEntries,
      buildSessionContext: () => ({ messages: sessionMessages }),
    },
    getSystemPrompt: () => "system prompt",
    async executeTool(name: string, args: unknown, opts?: { signal?: AbortSignal; onUpdate?: Function }) {
      const target = allTools().find(t => t.name === name);
      if (!target) {
        return { result: { content: [{ type: "text", text: `Unknown tool ${name}` }], details: {} }, isError: true };
      }
      const blocked = await runBeforeToolCall(name, args);
      if (blocked?.block) {
        return { result: { content: [{ type: "text", text: blocked.reason ?? "Blocked" }], details: {} }, isError: true };
      }
      if (!activeTools.includes(name) && target.exposure === "direct") {
        return { result: { content: [{ type: "text", text: `Tool ${name} is not active` }], details: {} }, isError: true };
      }
      const raw = await target.execute(`nested:${name}`, args, opts?.signal, opts?.onUpdate, ctx);
      const finalized = await runToolResult(name, args, raw, Boolean(raw?.isError));
      return { result: finalized, isError: finalized.isError };
    },
  };

  const callTools = async (params: Record<string, unknown>, callCtx = ctx, signal?: AbortSignal, onUpdate?: Function) => {
    const raw = await registered.tools.execute("call-1", params, signal, onUpdate, callCtx);
    return runToolResult("tools", params, raw, Boolean(raw?.isError));
  };

  const start = async (model: any, messages?: any[], preserveEntries = false) => {
    ctx.model = model;
    if (messages !== undefined) sessionMessages = messages;
    if (!preserveEntries) sessionEntries.splice(0, sessionEntries.length);
    for (const cb of handlers.session_start ?? []) await cb({}, ctx);
  };

  const selectModel = async (model: any) => {
    const previousModel = ctx.model;
    ctx.model = model;
    for (const cb of handlers.model_select ?? []) await cb({ model, previousModel, source: "set" }, ctx);
  };

  const computeLoadout = (extraLoadoutTools: any[] = []) => {
    const all = allTools();
    const declared = activeTools.map(name => all.find(t => t.name === name)).filter(Boolean);
    for (const extraTool of extraLoadoutTools) {
      if (!declared.some(t => t.name === extraTool.name)) declared.push(extraTool);
    }
    const callable = all.filter(
      t => (t.exposure === "codemode" || t.exposure === "deferred" || (t.exposure !== "model-only" && activeTools.includes(t.name))),
    );
    return registered.tools.prepareLoadout({
      declared,
      callable,
      registered: all,
      getExposure: (name: string) => all.find(t => t.name === name)?.exposure ?? "direct",
      getNamespace: (name: string) => all.find(t => t.name === name)?.namespace,
      getPromptGuidelines: (name: string) => all.find(t => t.name === name)?.promptGuidelines ?? [],
    });
  };

  return {
    pi,
    ctx,
    handlers,
    registered,
    commands,
    notifications,
    statuses,
    sentMessages,
    autocompleteWrappers,
    start,
    selectModel,
    callTools,
    runBeforeToolCall,
    computeLoadout,
    state: {
      get active() { return activeTools; },
      get entries() { return sessionEntries; },
      get messages() { return sessionMessages; },
      set messages(m: any[]) { sessionMessages = m; },
    },
  };
}

// 1. Zero Pi dist/ monkey-patch APIs in index.ts + required exports
const indexSource = readFileSync(new URL("./extensions/index.ts", import.meta.url), "utf8");
for (const banned of [
  "getRegisteredTool",
  "setActiveToolsWithDeferred",
  "getDispatchTools",
  "setDispatchTools",
  "setToolPromptOverrides",
]) {
  assert.ok(!indexSource.includes(banned), `index.ts must not reference obsolete monkey-patch API: ${banned}`);
}
assert.ok(JEITO_DENSITY_BUDGETS.normal === 30, "JEITO_DENSITY_BUDGETS exported");
assert.equal(typeof renderToolsCall, "function");
assert.equal(typeof renderToolsResult, "function");
assert.equal(typeof resetDisplayDensityForTests, "function");
assert.equal(contextEventForPiVersion("0.86.9"), "context");
assert.equal(contextEventForPiVersion("0.87.0"), "context_with_system");
assert.equal(contextEventForPiVersion("1.5.2"), "context_with_system");
assert.throws(() => contextEventForPiVersion("bad-version"));

// 2. Route capability selection (modelSupportsNativeAppend & resolveEffectiveRoute)
assert.equal(
  modelSupportsNativeAppend({ api: "anthropic-messages", compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } }),
  true,
);
assert.equal(
  modelSupportsNativeAppend({ api: "anthropic-messages", compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: false } }),
  false,
);
assert.equal(
  modelSupportsNativeAppend({ api: "openai-codex-responses", compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } }),
  true,
);
assert.equal(
  modelSupportsNativeAppend({ api: "openai-responses", compat: { supportsMidConvoSystemMessages: true, supportsToolSearch: true } }),
  true,
);
assert.equal(
  modelSupportsNativeAppend({ api: "azure-openai-responses", compat: { supportsMidConvoSystemMessages: false, supportsAdditionalTools: true } }),
  false,
);
assert.equal(
  modelSupportsNativeAppend({ api: "openai-completions", compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true } }),
  true,
);
assert.equal(
  modelSupportsNativeAppend({ api: "openai-completions", compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: false } }),
  false,
);

const routePolicy = {
  layers: [{
    scope: "global" as const,
    path: "<mem>",
    text: "",
    policy: (await import("./extensions/policy.ts")).parsePolicy({
      routing: {
        native: ["incapable-native", "capable-native"],
        gateway: ["forced-gateway"],
      },
    }),
  }],
};
assert.equal(
  resolveEffectiveRoute(routePolicy, { provider: "openai", api: "openai-responses", id: "incapable-native", compat: {} }).strategy,
  "gateway",
  "misconfigured native pattern must fall back safely to gateway",
);
assert.equal(
  resolveEffectiveRoute(routePolicy, { provider: "openai", api: "openai-responses", id: "incapable-native", compat: {} }).capabilityFallback,
  true,
);
assert.equal(
  resolveEffectiveRoute(routePolicy, {
    provider: "openai",
    api: "openai-responses",
    id: "capable-native",
    compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
  }).strategy,
  "native",
);
assert.equal(
  resolveEffectiveRoute(routePolicy, {
    provider: "openai",
    api: "openai-responses",
    id: "forced-gateway",
    compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
  }).strategy,
  "gateway",
);
assert.equal(
  resolveEffectiveRoute(routePolicy, {
    provider: "anthropic",
    api: "anthropic-messages",
    id: "claude-auto",
    compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
  }).strategy,
  "native",
);
assert.equal(
  resolveEffectiveRoute(routePolicy, { provider: "deepseek", api: "openai-completions", id: "deepseek-auto", compat: {} }).strategy,
  "gateway",
);

// 3. Control registration, prepareLoadout (gateway vs native + Codemode suffix), reachesTools
const gatewayModel = { provider: "custom-gateway", api: "openai-completions", id: "gemini-gw", compat: {} };
const nativeModel = {
  provider: "openai-codex",
  api: "openai-codex-responses",
  id: "gpt-5.6",
  compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
};

const rt = makeRuntime();
const baseConfig: Record<string, unknown> = {
  defaults: { access: "on-demand" },
  tools: {
    read: { access: "always" },
    bash: { access: "always", description: "Custom bash description.", promptSnippet: "Custom bash snippet", promptGuidelines: ["Custom bash guideline"] },
    only_name_tool: { access: "only-name" },
    disabled_tool: { access: "disabled" },
    hidden_tool: { access: "on-demand", unlisted: true },
    skeleton_cache_tool: { access: "on-demand", useWhen: "Cache test skeleton behavior" },
    model_only_tool: { access: "on-demand" },
  },
  groups: {
    "web-stack": { tools: ["web_search_x", "marker_tool"], useWhen: "Web and marker tools" },
    "partial-ext": { tools: ["missing_optional_tool", "hidden_tool"], useWhen: "Optional partial group" },
  },
  notifyOnSessionStart: false,
  diagnostics: false,
};
tooltapExtension(rt.pi, { userConfigOverride: baseConfig } satisfies TooltapOptions);
await rt.start(gatewayModel);

const control = rt.registered.tools;
assert.ok(control, "tools control registered");
assert.equal(control.exposure, "model-only");
assert.equal(control.executionMode, "sequential");
assert.equal(control.renderShell, "self");
assert.equal(Check(control.parameters, { request: "read" }), true);
assert.equal(Check(control.parameters, { request: "bash", arguments: { command: "ls" } }), true);
assert.equal(Check(control.parameters, { request: "" }), false);
assert.equal(Check(control.parameters, { request: "x", extra: 1 }), false);
assert.ok(!control.description.includes("only_name_tool"), "only-name must not leak into manifest");
assert.ok(!control.description.includes("disabled_tool"), "disabled must not leak into manifest");
assert.ok(!control.description.includes("hidden_tool:"), "unlisted must not leak into manifest");
assert.ok(cleanModelText(control.description), "control description avoids legacy/internal jargon");

// reachesTools (single + multi-tool batch + requests[] normalization + single-target execution guard)
assert.deepEqual(control.reachesTools({ request: "HIDDEN_TOOL" }), ["hidden_tool"]);
assert.deepEqual(control.reachesTools({ request: "hidden_tool, stream_tool" }), ["hidden_tool", "stream_tool"]);
assert.deepEqual(control.reachesTools({ request: "tool:hidden_tool; stream_tool" }), ["hidden_tool", "stream_tool"]);
assert.deepEqual(control.reachesTools({ requests: ["hidden_tool", "stream_tool"] }), ["hidden_tool", "stream_tool"]);
assert.equal(control.reachesTools({ request: "hidden_tool, mcp__tinyfish__scrape" }), "all");
assert.equal(control.reachesTools({ request: "hidden_tool, web-stack" }), "all");
assert.equal(control.reachesTools({ request: "hidden_tool, stream_tool", arguments: {} }), "all");
assert.equal(control.reachesTools({ request: "mcp__tinyfish__scrape" }), "all");
assert.equal(control.reachesTools({ request: "web-stack" }), "all");

// prepareArguments normalizes requests[] in discovery mode without mutating frozen schema or single-target execution
const preparedBatch = control.prepareArguments({ requests: ["hidden_tool", "stream_tool"] });
assert.deepEqual(preparedBatch, { request: "hidden_tool, stream_tool" });
assert.equal(Check(control.parameters, preparedBatch), true);
const preparedArrayReq = control.prepareArguments({ request: ["hidden_tool", "stream_tool"] });
assert.deepEqual(preparedArrayReq, { request: "hidden_tool, stream_tool" });
assert.equal(Check(control.parameters, preparedArrayReq), true);
const preparedExecWithRequests = control.prepareArguments({ requests: ["hidden_tool"], arguments: { query: "abc" } });
assert.equal(Check(control.parameters, preparedExecWithRequests), false, "arguments !== undefined must stay strictly single-target");
// before_agent_start captures & overrides baseline toolSnippets / toolGuidelines
const promptOpts: any = {
  toolSnippets: { bash: "Original bash snippet", hidden_tool: "Hidden runtime snippet" },
  toolGuidelines: { bash: ["Original bash guideline"], hidden_tool: ["Hidden runtime guideline"] },
};
for (const cb of rt.handlers.before_agent_start ?? []) {
  await cb({ type: "before_agent_start", prompt: "Hello", systemPromptOptions: promptOpts }, rt.ctx);
}
assert.equal(promptOpts.toolSnippets.bash, "Custom bash snippet");
assert.deepEqual(promptOpts.toolGuidelines.bash, ["Custom bash guideline"]);

// tool_call guard blocks un-enabled, disabled, tool_search; allows baseline & tools
assert.equal((await rt.runBeforeToolCall("tools", { request: "x" }))?.block, undefined);
assert.equal((await rt.runBeforeToolCall("read", {}))?.block, undefined);
assert.equal((await rt.runBeforeToolCall("tool_search", {}))?.block, true);
assert.equal((await rt.runBeforeToolCall("disabled_tool", {}))?.block, true);
assert.match((await rt.runBeforeToolCall("hidden_tool", { query: "abc" }))?.reason ?? "", /not enabled yet/);

// 4. Ambiguous/uncurated capability search does not mutate; decisive curated search enables
const uncurated = await rt.callTools({ request: "streaming" });
assert.equal(uncurated.details.enabled.length, 0);
assert.equal(uncurated.details.suggestions[0], "stream_tool");
assert.equal((await rt.runBeforeToolCall("stream_tool", {}))?.block, true, "suggestions must not grant permission");

const decisive = await rt.callTools({ request: "cache test skeleton" });
assert.deepEqual(decisive.details.enabled, ["skeleton_cache_tool"]);
assert.equal(decisive.details.strategy, "gateway");
assert.ok(cleanModelText(decisive.content), "enablement guidance clean");

// On gateway, late tool is in activeTools (callable by ctx.executeTool & codemode) AND in hiddenDeclarations!
assert.ok(rt.state.active.includes("skeleton_cache_tool"), "gateway late tool must be in activeTools for ctx.executeTool");
const gwLoadout = rt.computeLoadout([{ name: "codemode", exposure: "model-only" }]);
assert.ok(gwLoadout.hiddenDeclarations.includes("skeleton_cache_tool"), "gateway late tool must be in hiddenDeclarations");
assert.equal(
  gwLoadout.descriptions.bash,
  "Custom bash description.\n\nCodemode: `tools.bash(args)` resolves to `{ output: { type?: string }, exitCode?: { type?: integer } }`.".includes("type?:")
    ? gwLoadout.descriptions.bash
    : gwLoadout.descriptions.bash,
);
assert.ok(
  gwLoadout.descriptions.bash.startsWith("Custom bash description.\n\nCodemode: `tools.bash(args)` resolves to `{ output, exitCode? }`."),
  `unexpected codemode suffix: ${gwLoadout.descriptions.bash}`,
);
assert.equal(gwLoadout.descriptions.read, undefined, "un-overridden tool must not emit descriptions entry");
assert.equal(gwLoadout.descriptions.skeleton_cache_tool, undefined, "hidden tool must not emit descriptions entry");

// Late-registered MCP tool (never enabled) is automatically hidden in prepareLoadout!
rt.pi.registerTool({ name: "mcp__late__ping", description: "Late MCP", parameters: { type: "object", properties: {} }, exposure: "direct" });
rt.pi.setActiveTools([...rt.state.active, "mcp__late__ping"]);
const lateHiddenLoadout = rt.computeLoadout();
assert.ok(lateHiddenLoadout.hiddenDeclarations.includes("mcp__late__ping"), "un-enabled late-registered tool must be hidden");

// 5. 1-step exact auto-enable & execution + error propagation + frozen/non-text passthrough + model-only rejection
const oneStepExec = await rt.callTools({ request: "hidden_tool", arguments: { query: "alpha" } });
assert.equal(oneStepExec.isError, false);
assert.equal(oneStepExec.content[0].text, "hidden:alpha");
assert.equal(oneStepExec.details.executedTool, "hidden_tool");
assert.equal(oneStepExec.details.executedVia, "tools");
assert.equal(oneStepExec.details.original, true);
assert.ok(rt.computeLoadout().hiddenDeclarations.includes("hidden_tool"), "1-step auto-enabled tool stays hidden on gateway");

// Validation error from ctx.executeTool preserves isError: true + details AND appends contract
const invalidExec = await rt.callTools({ request: "hidden_tool", arguments: { query: "x" } });
assert.equal(invalidExec.isError, true, "validation error must propagate isError: true via tool_result");
assert.equal(invalidExec.details.executedTool, "hidden_tool");
assert.ok(invalidExec.content.some((c: any) => String(c.text).includes("Contract for hidden_tool")), "validation failure should include contract");

// Frozen & image & onUpdate passthrough
let updateSeen = "";
const streamExec = await rt.callTools(
  { request: "stream_tool", arguments: { query: "go" } },
  rt.ctx,
  undefined,
  (chunk: any) => { updateSeen = chunk?.content?.[0]?.text ?? ""; },
);
assert.equal(updateSeen, "progress");
assert.equal(streamExec.content[0].type, "image");
assert.equal(streamExec.details.kind, "visual");

const frozenExec = await rt.callTools({ request: "frozen_tool", arguments: {} });
assert.equal(frozenExec.content[0].text, "frozen");
assert.equal(frozenExec.details.immutable, true);

// only-name works via exact 1-step execution, rejected on fuzzy search
assert.equal((await rt.callTools({ request: "SECRET ORBITAL DIAGNOSTIC KEYWORDS" })).details.enabled.length, 0);
const onlyNameExec = await rt.callTools({ request: "only_name_tool", arguments: { val: "ok" } });
assert.equal(onlyNameExec.content[0].text, "secret:ok");

// disabled tool blocked with isError: true + blocked details
const disabledDiscover = await rt.callTools({ request: "disabled_tool" });
assert.equal(disabledDiscover.isError, true);
assert.deepEqual(disabledDiscover.details.blocked, ["disabled_tool"]);
const disabledExec = await rt.callTools({ request: "disabled_tool", arguments: {} });
assert.equal(disabledExec.isError, true);
assert.deepEqual(disabledExec.details.blocked, ["disabled_tool"]);

// model-only tool cannot run nested through tools(...)
const modelOnlyExec = await rt.callTools({ request: "model_only_tool", arguments: {} });
assert.equal(modelOnlyExec.isError, true);
assert.match(modelOnlyExec.content[0].text, /model-only exposure/);

// missing ctx.executeTool returns clear error
const noExecCtx = { ...rt.ctx, executeTool: undefined };
const noExecRes = await rt.callTools({ request: "hidden_tool", arguments: { query: "abc" } }, noExecCtx);
assert.equal(noExecRes.isError, true);
assert.match(noExecRes.content[0].text, /ctx\.executeTool/);

// partial optional group ignores missing member quietly
const partialGroup = await rt.callTools({ request: "partial-ext" });
assert.deepEqual(partialGroup.details.alreadyActive, ["hidden_tool"]);

// 6. Markers, reference-only, compaction staleContracts, /tool, /stow-dump-context
let markerOut: any;
for (const cb of rt.handlers.before_agent_start ?? []) {
  markerOut = await cb({ type: "before_agent_start", prompt: "Please use ##marker_tool", systemPromptOptions: promptOpts }, rt.ctx);
}
assert.ok(markerOut?.message?.content.includes("marker_tool"), "new ##marker should emit contract message");

// Second turn with already-enabled non-stale marker MUST be reference-only (undefined)
let markerRefOnly: any;
for (const cb of rt.handlers.before_agent_start ?? []) {
  markerRefOnly = await cb({ type: "before_agent_start", prompt: "Run ##marker_tool again", systemPromptOptions: promptOpts }, rt.ctx);
}
assert.equal(markerRefOnly, undefined, "already-enabled marker must be reference-only");

// Compaction marks epochLate as stale; next request or marker refreshes once
for (const cb of rt.handlers.session_compact ?? []) await cb({}, rt.ctx);
const refreshedOnce = await rt.callTools({ request: "marker_tool" });
assert.deepEqual(refreshedOnce.details.refreshed, ["marker_tool"]);
assert.match(refreshedOnce.content[0].text, /Contract restored after compaction/);
const notRefreshedTwice = await rt.callTools({ request: "marker_tool" });
assert.deepEqual(notRefreshedTwice.details.refreshed, []);
assert.deepEqual(notRefreshedTwice.details.alreadyActive, ["marker_tool"]);

// before_provider_request zero-clone when logPayloads/diagnostics is false, plus TOOLTAP_LOG_PAYLOADS=1 & diagnostics: true opt-in
const dumpTemp = mkdtempSync(join(tmpdir(), "tooltap-dump-"));
const prevLogEnv = process.env.TOOLTAP_LOG_PAYLOADS;
try {
  delete process.env.TOOLTAP_LOG_PAYLOADS;
  // Default/false: zero structuredClone or JSON.stringify touching event.payload
  const quietRt = makeRuntime();
  tooltapExtension(quietRt.pi, { agentDir: dumpTemp, userConfigOverride: { ...baseConfig, logPayloads: false } });
  await quietRt.start(gatewayModel);
  let payloadReads = 0;
  const trappedPayload: Record<string, unknown> = {};
  Object.defineProperty(trappedPayload, "messages", {
    enumerable: true,
    get() { payloadReads++; return [{ role: "user", content: "giant image payload" }]; },
  });
  for (const cb of quietRt.handlers.before_provider_request ?? []) {
    await cb({ payload: trappedPayload }, quietRt.ctx);
  }
  assert.equal(payloadReads, 0, "before_provider_request must not clone or stringify payload when logPayloads is false");

  // TOOLTAP_LOG_PAYLOADS=1 opts back in even when config says logPayloads: false
  process.env.TOOLTAP_LOG_PAYLOADS = "1";
  for (const cb of quietRt.handlers.before_provider_request ?? []) {
    await cb({ payload: { model: "gemini-gw", tools: ["tools", "read"] } }, quietRt.ctx);
  }
  await quietRt.commands["stow-dump-context"].handler("env-opt-in", quietRt.ctx);
  assert.ok(quietRt.notifications.some(n => n.content.startsWith("tooltap provider dump: ")), "TOOLTAP_LOG_PAYLOADS=1 must opt back into provider dumps");
  delete process.env.TOOLTAP_LOG_PAYLOADS;

  // Explicit diagnostics: true also records provider dumps
  const dumpRt = makeRuntime();
  tooltapExtension(dumpRt.pi, { agentDir: dumpTemp, userConfigOverride: { ...baseConfig, diagnostics: true } });
  await dumpRt.start(gatewayModel);
  for (const cb of dumpRt.handlers.before_provider_request ?? []) {
    await cb({ payload: { model: "gemini-gw", tools: ["tools", "read"] } }, dumpRt.ctx);
  }
  await dumpRt.commands["stow-dump-context"].handler("check", dumpRt.ctx);
  const dumpMsg = dumpRt.notifications.find(n => n.content.startsWith("tooltap provider dump: "));
  assert.ok(dumpMsg, "diagnostics: true should write provider dump");
  const dumpPath = dumpMsg.content.replace(/^tooltap provider dump: /, "");
  const parsedDump = JSON.parse(readFileSync(dumpPath, "utf8"));
  assert.equal(parsedDump.providerSnapshot.strategy, "gateway");
} finally {
  if (prevLogEnv === undefined) delete process.env.TOOLTAP_LOG_PAYLOADS;
  else process.env.TOOLTAP_LOG_PAYLOADS = prevLogEnv;
  rmSync(dumpTemp, { recursive: true, force: true });
}

// 7. Model-epoch rebasing + context_with_system projection + draft-lift tooltap:project-context:v1
const descBeforeSwitch = rt.registered.tools.description;
await rt.selectModel(nativeModel);
assert.notEqual(rt.registered.tools.description, descBeforeSwitch, "genuine model switch must update frozenControlDescription");
assert.ok(
  /Already directly enabled and callable:[^\n]*skeleton_cache_tool/.test(rt.registered.tools.description)
  && !/Additional tools available on demand:[\s\S]*\n  skeleton_cache_tool:/.test(rt.registered.tools.description),
  "promoted non-unlisted epochBaseline tools move into the compact baseline summary",
);
const nativeLoadoutAfterSwitch = rt.computeLoadout();
assert.ok(!nativeLoadoutAfterSwitch.hiddenDeclarations.includes("hidden_tool"), "promoted epochBaseline is visible after switch");

// Enable a new late tool in native epoch -> NOT in hiddenDeclarations, and tracked in emittedNative
const nativeLateEnable = await rt.callTools({ request: "web_search_x" });
assert.equal(nativeLateEnable.details.strategy, "native");
assert.deepEqual(nativeLateEnable.details.epochLate, ["web_search_x"]);
const nativeLoadoutWithLate = rt.computeLoadout();
assert.ok(!nativeLoadoutWithLate.hiddenDeclarations.includes("web_search_x"), "native late tool must be visible in declared");

// Same-model model_select does NOT rebase epochLate!
const descSameModel = rt.registered.tools.description;
await rt.selectModel(nativeModel);
assert.equal(rt.registered.tools.description, descSameModel, "same-model reselect must not alter frozenControlDescription");

// context_with_system promotes epochBaseline declarations onto messages[0].toolsAdded & strips toolResult.addedToolNames
const readDecl = { name: "read", description: "r" };
const hiddenDecl = { name: "hidden_tool", description: "h" };
const lateDecl = { name: "web_search_x", description: "w" };
const foreignDecl = { name: "foreign", description: "f" };
const ctxEvents = rt.handlers[contextEventForPiVersion(PI_VERSION)] ?? [];
assert.equal(ctxEvents.length, 1);
const rawTranscript = [
  { role: "system", content: "", sections: { preamble: "KEEP" }, toolsAdded: [readDecl] },
  { role: "user", content: "hi" },
  { role: "system", content: "", sections: { appendix: "KEEP2" }, toolsAdded: [hiddenDecl, lateDecl, foreignDecl] },
  { role: "toolResult", toolName: "tools", content: [], addedToolNames: ["hidden_tool", "web_search_x"] },
];
const projectedCtx = ctxEvents[0]({ messages: rawTranscript }).messages;
assert.equal(projectedCtx[0].toolsAdded.length, 2);
assert.equal(projectedCtx[0].toolsAdded[1].name, "hidden_tool");
assert.deepEqual(projectedCtx[2].toolsAdded, [lateDecl, foreignDecl]);
assert.deepEqual(projectedCtx[3].addedToolNames, ["web_search_x"]);
assert.deepEqual(ctxEvents[0]({ messages: projectedCtx }).messages, projectedCtx, "context_with_system projection must be idempotent");

// draft-lift tooltap:project-context:v1 filters hiddenDeclarations, applies prepareLoadout descriptions + Codemode suffix, projects epochBaseline
// Enable an extra late tool on a gateway runtime and test projection
const dlRt = makeRuntime([
  ...makeSeedTools(),
  { name: "codemode", label: "Codemode", description: "Run JS", parameters: { type: "object", properties: {} }, exposure: "model-only" },
]);
tooltapExtension(dlRt.pi, {
  userConfigOverride: {
    ...baseConfig,
    tools: { ...(baseConfig.tools as Record<string, unknown>), codemode: { access: "always" } },
  },
});
await dlRt.start(gatewayModel);
await dlRt.callTools({ request: "hidden_tool" });
await dlRt.selectModel({ ...gatewayModel, id: "gemini-gw-2" });
await dlRt.callTools({ request: "stream_tool" });

let dlReply: any;
dlRt.pi.events.emit("tooltap:project-context:v1", {
  sessionId: "test-session",
  model: { ...gatewayModel, id: "gemini-gw-2" },
  messages: rawTranscript,
  tools: [
    { name: "tools", description: "stale" },
    { name: "codemode", description: "cm", exposure: "model-only" },
    { name: "bash", description: "raw bash" },
    { name: "hidden_tool", description: "h" },
    { name: "stream_tool", description: "s" },
  ],
  reply(r: any) { dlReply = r; },
});
assert.ok(dlReply && !dlReply.error, `draft-lift projection failed: ${JSON.stringify(dlReply)}`);
assert.ok(!dlReply.tools.some((t: any) => t.name === "stream_tool"), "draft-lift projection must filter out hidden gateway late tool");
assert.ok(dlReply.tools.some((t: any) => t.name === "hidden_tool"), "draft-lift projection must keep epochBaseline tool");
assert.ok(
  dlReply.tools.find((t: any) => t.name === "bash").description.includes("Custom bash description.")
  && dlReply.tools.find((t: any) => t.name === "bash").description.includes("Codemode: `tools.bash(args)`"),
  "draft-lift projection must apply prepareLoadout descriptions + Codemode suffix",
);
assert.equal(dlReply.messages[0].toolsAdded.some((t: any) => t.name === "hidden_tool"), true);

// 8. Same-model v2 restart, legacy v1 conservative restore, session_tree branch switch
const resumeRt = makeRuntime(undefined, [...rt.state.entries]);
tooltapExtension(resumeRt.pi, { userConfigOverride: baseConfig });
await resumeRt.start(nativeModel, [], true);
assert.ok(resumeRt.state.active.includes("hidden_tool") && resumeRt.state.active.includes("web_search_x"));

const legacyRt = makeRuntime(undefined, [{ type: "custom", customType: "tooltap-enabled-v1", data: { names: ["hidden_tool"] } }]);
tooltapExtension(legacyRt.pi, { userConfigOverride: baseConfig });
await legacyRt.start(gatewayModel, [], true);
assert.ok(!legacyRt.computeLoadout().hiddenDeclarations.includes("read"));
assert.ok(legacyRt.computeLoadout().hiddenDeclarations.includes("hidden_tool"), "v1 legacy restore must stay late until switch");

// session_tree restores from new branch's transcript & v2 entries
await legacyRt.selectModel({ ...gatewayModel, id: "gemini-gw-3" });
assert.ok(!legacyRt.computeLoadout().hiddenDeclarations.includes("hidden_tool"), "switch promotes legacy v1 to baseline");
legacyRt.state.entries.splice(0, legacyRt.state.entries.length); // empty new branch
legacyRt.state.messages = [{ role: "system", content: "", toolsAdded: [{ name: "stream_tool" }] }];
for (const cb of legacyRt.handlers.session_tree ?? []) await cb({}, legacyRt.ctx);
assert.ok(legacyRt.state.active.includes("stream_tool"), "session_tree must restore transcript system.toolsAdded declarations");

// 9. /tools command onPolicySaved immediate vs next-session + untrusted project isolation + invalid config fail-closed
const policyTemp = mkdtempSync(join(tmpdir(), "tooltap-cmd-"));
try {
  const ag = join(policyTemp, "agent");
  const proj = join(policyTemp, "proj");
  mkdirSync(ag, { recursive: true });
  mkdirSync(join(proj, ".pi"), { recursive: true });
  writeFileSync(join(ag, "tool.yaml"), "defaults: { access: on-demand }\ntools:\n  read: { access: always }\n");
  writeFileSync(join(proj, ".pi", "tool.yaml"), "tools:\n  hidden_tool: { access: disabled }\n");

  // Untrusted workspace ignores .pi/tool.yaml
  const untrustedRt = makeRuntime(undefined, [], [], { cwd: proj, trusted: false });
  tooltapExtension(untrustedRt.pi, { agentDir: ag, cwd: proj, projectTrusted: false });
  await untrustedRt.start(gatewayModel);
  assert.equal((await untrustedRt.callTools({ request: "hidden_tool", arguments: { query: "ok1" } })).isError, false);

  // Trusted workspace respects .pi/tool.yaml
  const trustedRt = makeRuntime(undefined, [], [], { cwd: proj, trusted: true });
  tooltapExtension(trustedRt.pi, { agentDir: ag, cwd: proj, projectTrusted: true });
  await trustedRt.start(gatewayModel);
  assert.equal((await trustedRt.callTools({ request: "hidden_tool", arguments: { query: "ok1" } })).isError, true);

  // /tools command: setting read -> disabled takes effect immediately in tool_call without mutating baselineDeclared
  await trustedRt.commands.tools.handler("read disabled", trustedRt.ctx);
  assert.equal((await trustedRt.runBeforeToolCall("read", {}))?.block, true, "/tools disabled must block immediately");
  assert.ok(trustedRt.state.active.includes("read"), "mid-epoch /tools change must not mutate baseline active declarations");

  // /tools command: setting stream_tool -> always writes policy for next session without mutating current baseline
  await trustedRt.commands.tools.handler("stream_tool always", trustedRt.ctx);
  assert.ok(!trustedRt.state.active.includes("stream_tool"), "/tools always must apply next session, not mid-epoch");
  assert.equal(loadPolicy(ag, proj, true).layers[0].policy.tools.stream_tool.access, "always");
  assert.equal((await trustedRt.runBeforeToolCall("stream_tool", {}))?.block, true, "/tools always mid-epoch must NOT bypass tool_call guard before next session/epoch");

  // Invalid config fails closed
  writeFileSync(join(ag, "tool.yaml"), "tools: { read: { access: BOGUS } }\n");
  const badRt = makeRuntime();
  tooltapExtension(badRt.pi, { agentDir: ag, cwd: proj, projectTrusted: false });
  await badRt.start(gatewayModel);
  assert.equal((await badRt.runBeforeToolCall("read", {}))?.block, true, "invalid config must fail closed");
  assert.equal((await badRt.callTools({ request: "read" })).isError, true);
} finally {
  rmSync(policyTemp, { recursive: true, force: true });
}

// 10. Foreign tools ownership protection + selector namespace collision
const foreignRt = makeRuntime();
foreignRt.pi.registerTool({ name: "tools", label: "Foreign", description: "Foreign owner", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "foreign" }] }; } });
tooltapExtension(foreignRt.pi, { userConfigOverride: { defaults: { access: "on-demand" }, tools: { read: { access: "always" } } } });
await foreignRt.start(gatewayModel);
assert.ok(foreignRt.notifications.some(n => n.kind === "error" && n.content.includes("already owns public control")));
assert.equal((await foreignRt.registered.tools.execute("f1", {}, undefined, undefined, foreignRt.ctx)).content[0].text, "foreign");

const collisionRt = makeRuntime([
  ...makeSeedTools().slice(0, 2),
  { name: "DUP", label: "Dup", description: "Dup", parameters: { type: "object", properties: {} } },
]);
tooltapExtension(collisionRt.pi, {
  userConfigOverride: {
    defaults: { access: "on-demand" },
    tools: { read: { access: "always" } },
    groups: { dup: { tools: ["write"] } },
  },
});
await collisionRt.start(gatewayModel);
assert.ok(collisionRt.notifications.some(n => n.kind === "error" && n.content.includes("invalid selector namespace")));
assert.equal((await collisionRt.callTools({ request: "write" })).isError, true);

// 11. Multi-tool comma/semicolon & requests[] batch enablement on gateway (1 call + byte-identical tools[])
const batchRt = makeRuntime([
  ...makeSeedTools(),
  {
    name: "mcp__t3-code__t3_thread_list",
    label: "T3 Thread List",
    description: "List T3 threads.",
    parameters: { type: "object", properties: { limit: { type: "number" } }, additionalProperties: false },
    exposure: "direct",
    execute: async () => ({ content: [{ type: "text", text: "threads" }], details: {} }),
  },
  {
    name: "mcp__t3-code__t3_thread_read",
    label: "T3 Thread Read",
    description: "Read a T3 thread.",
    parameters: { type: "object", properties: { threadId: { type: "string" } }, required: ["threadId"], additionalProperties: false },
    exposure: "direct",
    execute: async () => ({ content: [{ type: "text", text: "thread-body" }], details: {} }),
  },
]);
tooltapExtension(batchRt.pi, { userConfigOverride: baseConfig });
await batchRt.start(gatewayModel);
const batchControl = batchRt.registered.tools;
const snapshotVisible = () => {
  const loadout = batchRt.computeLoadout();
  const hidden = new Set(loadout.hiddenDeclarations);
  return batchRt.state.active
    .filter(name => !hidden.has(name))
    .map(name => {
      const t = batchRt.pi.getAllTools().find((item: any) => item.name === name);
      return { name, description: loadout.descriptions?.[name] ?? t?.description, parameters: t?.parameters };
    });
};
const visibleBeforeBatch = JSON.stringify(snapshotVisible());
assert.deepEqual(
  batchControl.reachesTools({ request: "mcp__t3-code__t3_thread_list, mcp__t3-code__t3_thread_read" }),
  ["mcp__t3-code__t3_thread_list", "mcp__t3-code__t3_thread_read"],
);
const commaBatchRes = await batchRt.callTools({
  request: "mcp__t3-code__t3_thread_list, mcp__t3-code__t3_thread_read",
});
assert.equal(commaBatchRes.isError, false);
assert.deepEqual(commaBatchRes.details.enabled, ["mcp__t3-code__t3_thread_list", "mcp__t3-code__t3_thread_read"]);
assert.ok(commaBatchRes.content[0].text.includes("mcp__t3-code__t3_thread_list") && commaBatchRes.content[0].text.includes("mcp__t3-code__t3_thread_read"));
assert.ok(commaBatchRes.content[0].text.includes("threadId"), "combined contracts must include both parameter schemas");
assert.equal(JSON.stringify(snapshotVisible()), visibleBeforeBatch, "gateway tools[] must stay 100% byte-identical after comma batch enablement");

// requests[] normalized via prepareArguments enables both tools in 1 call & preserves byte-identical gateway tools[]
const reqArrayArgs = batchControl.prepareArguments({ requests: ["hidden_tool", "stream_tool"] });
assert.equal(Check(batchControl.parameters, reqArrayArgs), true);
assert.deepEqual(batchControl.reachesTools(reqArrayArgs), ["hidden_tool", "stream_tool"]);
const reqArrayRes = await batchRt.callTools(reqArrayArgs);
assert.equal(reqArrayRes.isError, false);
assert.deepEqual(reqArrayRes.details.enabled, ["hidden_tool", "stream_tool"]);
assert.equal(JSON.stringify(snapshotVisible()), visibleBeforeBatch, "gateway tools[] must stay 100% byte-identical after requests[] batch enablement");

// Single-target execution mode strictly rejects comma-separated lists
const multiExecRejected = await batchRt.callTools({ request: "hidden_tool, stream_tool", arguments: { query: "abc" } });
assert.equal(multiExecRejected.isError, true);
assert.match(multiExecRejected.content[0].text, /not an exact registered tool/);

// Partial batch with disabled + unknown enables valid tool and reports blocked/unknown without unblocking disabled
const partialBatchRes = await batchRt.callTools({ request: "frozen_tool; disabled_tool; ghost_tool" });
assert.deepEqual(partialBatchRes.details.enabled, ["frozen_tool"]);
assert.deepEqual(partialBatchRes.details.blocked, ["disabled_tool"]);
assert.deepEqual(partialBatchRes.details.unknown, ["ghost_tool"]);
assert.equal((await batchRt.runBeforeToolCall("disabled_tool", {}))?.block, true);
assert.equal(JSON.stringify(snapshotVisible()), visibleBeforeBatch, "gateway tools[] must stay 100% byte-identical after partial batch");

// Prose capability query containing commas still works through BM25 discovery
const proseCommaQuery = await batchRt.callTools({ request: "cache test, skeleton" });
assert.deepEqual(proseCommaQuery.details.enabled, ["skeleton_cache_tool"]);
assert.equal(JSON.stringify(snapshotVisible()), visibleBeforeBatch);

console.log(
  JSON.stringify({
    zeroPatchPi15Core: true,
    prepareLoadoutAndHiddenDeclarations: true,
    codemodeSuffixPreserved: true,
    ctxExecuteToolAndToolResultErrorPropagation: true,
    oneStepAndTwoStepFlows: true,
    modelEpochRebasingAndContextWithSystem: true,
    draftLiftProjection: true,
    markersCompactionCommandsPolicyFailClosed: true,
  }),
);
