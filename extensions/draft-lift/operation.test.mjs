import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { applyMainRequestHintToPayload, captureRewrite, MainRequestObserver } from "./operation.ts";

const scratch = await mkdtemp(join(tmpdir(), "draft-lift-operations-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = scratch;
const { default: register } = await import("./index.ts");
after(async () => { await new Promise(resolve => setTimeout(resolve, 30)); await rm(scratch, { recursive: true, force: true }); if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir; });
const cleanups = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function response(text = "[[REWRITE]]Better draft[[/REWRITE]]", extras = {}) {
  return { type: "done", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: { input: 11, output: 3, cacheRead: 2 }, ...extras } };
}

function harness(stream = async function* () { yield response(); }) {
  const events = new Map(), commands = new Map(), shortcuts = new Map(), bus = new Map();
  const sessionManager = SessionManager.inMemory();
  sessionManager.appendMessage({ role: "user", content: "Keep the accepted constraint", timestamp: 1 });
  const calls = [], notices = [], indicators = [];
  let editor = "Original draft", component, finishOverlay;
  const pi = {
    on: (name, fn) => events.set(name, fn), registerCommand: (name, value) => commands.set(name, value), registerShortcut: (name, value) => shortcuts.set(name, value),
    events: { emit(name, event) { bus.get(name)?.(event); } },
    getActiveTools: () => ["read"],
    getAllTools: () => [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }],
    getThinkingLevel: () => "off",
  };
  const ctx = {
    hasUI: true, mode: "tui", sessionManager,
    model: { id: "rewrite-model", name: "Rewrite", api: "openai-completions", provider: "offline", baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 },
    getSystemPrompt: () => "SYSTEM SENTINEL",
    modelRegistry: { async *streamSimple(model, request, options) { await this.authenticate(); options.signal.throwIfAborted(); calls.push({ model, request, options }); yield* stream(model, request, options); }, authenticate: async () => {} },
    ui: { getEditorText: () => editor, setEditorText: value => { editor = value; }, theme: { fg: (_color, text) => text, bg: (_color, text) => text }, notify: (...args) => notices.push(args), setStatus: (_key, value) => indicators.push(value), setWidget() {}, addAutocompleteProvider() {}, confirm: async () => { throw new Error("Enhancement must not ask for confirmation"); },
      custom(factory) { return new Promise(resolve => { finishOverlay = resolve; component = factory({ requestRender() {}, height: 40, terminal: { rows: 40, columns: 100 } }, this.theme, {}, resolve); }); },
    },
  };
  register(pi);
  cleanups.push(() => { component?.dispose(); finishOverlay?.({}); });
  return { pi, ctx, calls, notices, indicators, events, bus, commands, shortcuts, get editor() { return editor; }, set editor(value) { editor = value; }, get component() { return component; }, closeOverlay() { component?.dispose(); finishOverlay?.({}); }, direct: (args = "") => commands.get("prompt-sidequest").handler(args, ctx), compare: () => shortcuts.get("ctrl+shift+e").handler(ctx) };
}

test("registered command carries current history, tools and the new instruction through both real SDK payload serializers", async () => {
  for (const api of ["openai-completions", "openai-responses"]) {
    let serialized;
    const h = harness((model, request, options) => streamSimple({ ...model, api, provider: "openai", id: "gpt-4.1" }, request, { ...options, apiKey: "offline-test-key", onPayload(payload) { serialized = payload; throw new Error("offline capture: stop before network"); } }));
    const currentTool = h.pi.getAllTools()[0];
    h.ctx.sessionManager.appendMessage({ role: "system", content: "HISTORICAL SYSTEM MUST NOT DUPLICATE", sections: { instructions: "OLD SECTION" }, toolsAdded: [{ ...currentTool, name: "staleTool" }], timestamp: 2 });
    h.ctx.sessionManager.appendMessage({ role: "system", content: "", sections: { instructions: "NEW SECTION" }, toolsRemoved: [{ name: "read" }], timestamp: 3 });
    h.ctx.getSystemPrompt = () => "SYSTEM SENTINEL\nNEW SECTION\nUNSENT CURRENT GUIDANCE";
    await h.direct("NEW REWRITE SENTINEL");
    assert.ok(serialized, `${api} reached final payload construction`);
    const body = JSON.stringify(serialized);
    assert.match(body, /NEW REWRITE SENTINEL/);
    assert.match(body, /Keep the accepted constraint/);
    assert.match(body, /SYSTEM SENTINEL/);
    assert.equal((body.match(/SYSTEM SENTINEL/g) ?? []).length, 1);
    assert.equal((body.match(/NEW SECTION/g) ?? []).length, 1);
    assert.match(body, /UNSENT CURRENT GUIDANCE/);
    assert.doesNotMatch(body, /HISTORICAL SYSTEM|OLD SECTION|staleTool/);
    assert.deepEqual(serialized.tools.map(tool => tool.function?.name ?? tool.name), ["read"]);
    assert.equal(h.editor, "Original draft");
    assert.equal(h.calls.length, 1);
  }
});

test("same pending operation is shared; a successor cancels the old request without stale finalizer or editor writes", async () => {
  const releases = [deferred(), deferred()];
  let index = 0;
  const h = harness(async function* () { const mine = index++; await releases[mine].promise; yield response(mine ? "New candidate" : "Old candidate"); });
  const first = h.direct(); await tick();
  await h.direct();
  assert.equal(h.calls.length, 1);
  h.editor = "New draft";
  const second = h.direct(); await tick();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].options.signal.aborted, true);
  await first;
  assert.notEqual(h.indicators.at(-1), undefined, "old finalizer cannot clear successor status");
  releases[0].resolve(); await tick();
  assert.equal(h.editor, "New draft");
  releases[1].resolve(); await second;
  assert.equal(h.editor, "New candidate");
  assert.equal(h.indicators.at(-1), undefined);
});

test("terminal failures preserve causes and allow immediate deliberate retries, with no hidden second call", async () => {
  for (const failure of [response(""), response("partial", { stopReason: "length" }), response("partial", { content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }], stopReason: "toolUse" }), { type: "error", error: { errorMessage: "Authentication rejected" } }]) {
    let attempt = 0;
    const h = harness(async function* () { yield attempt++ ? response() : failure; });
    await h.direct();
    assert.equal(h.calls.length, 1);
    assert.equal(h.editor, "Original draft");
    assert.match(h.notices.at(-1)[0], /No text output|requested a tool|Authentication rejected|output limit/);
    await h.direct();
    assert.equal(h.calls.length, 2);
    assert.equal(h.editor, "Better draft");
  }
});

test("auth exceptions and interrupted streams settle without mutating the draft", async () => {
  const h = harness(async function* () {});
  await h.direct();
  assert.match(h.notices.at(-1)[0], /Stream ended without a response/);
  h.ctx.modelRegistry.authenticate = async () => { throw new Error("credentials unavailable"); };
  await h.direct();
  assert.match(h.notices.at(-1)[0], /credentials unavailable/);
  assert.equal(h.editor, "Original draft");
  assert.equal(h.indicators.at(-1), undefined);
});

test("capture freezes request identity before credentials resolve", async () => {
  const auth = deferred();
  const h = harness();
  h.ctx.modelRegistry.authenticate = () => auth.promise;
  const running = h.direct();
  h.ctx.model.id = "different-model";
  h.ctx.sessionManager.appendMessage({ role: "user", content: "later context", timestamp: 2 });
  h.editor = "Newer edit";
  auth.resolve({ ok: true, apiKey: "offline-test-key" });
  await running;
  assert.equal(h.calls[0].model.id, "rewrite-model");
  assert.doesNotMatch(JSON.stringify(h.calls[0].request), /later context/);
  assert.equal(h.editor, "Better draft");
});

test("comparison accepts into the editor without confirmation and revert owns only its replacement", async () => {
  const release = deferred();
  const h = harness(async function* () { await release.promise; yield response(); });
  const direct = h.direct(); await tick();
  const comparison = h.compare();
  assert.equal(h.calls.length, 1);
  h.editor = "Newer edit";
  release.resolve(); await direct; await tick();
  assert.equal(h.editor, "Newer edit");
  h.component.handleInput("\r"); await comparison;
  assert.equal(h.editor, "Better draft");
  h.editor = "Later unrelated work";
  await h.shortcuts.get("ctrl+shift+z").handler(h.ctx);
  assert.equal(h.editor, "Later unrelated work");
  h.editor = "Better draft";
  await h.shortcuts.get("ctrl+shift+z").handler(h.ctx);
  assert.equal(h.editor, "Newer edit");
});

test("a new comparison uses the current draft after a previous candidate was dismissed", async () => {
  const h = harness(async function* () { yield response(`Candidate ${h.calls.length}`); });
  const first = h.compare(); await tick();
  h.component.handleInput("\u001b"); await first;
  assert.equal(h.editor, "Original draft");
  h.editor = "Entirely new draft";
  const second = h.compare(); await tick();
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1].request.messages.at(-1).content[0].text, /Entirely new draft/);
  assert.doesNotMatch(h.calls[1].request.messages.at(-1).content[0].text, /Original draft|Candidate 1/);
  h.component.handleInput("\r"); await second;
  assert.equal(h.editor, "Candidate 2");
});

test("a changed draft supersedes a pending direct request when comparison opens", async () => {
  const releases = [deferred(), deferred()];
  let attempt = 0;
  const h = harness(async function* () { const mine = attempt++; await releases[mine].promise; yield response(mine ? "Current candidate" : "Stale candidate"); });
  const direct = h.direct(); await tick();
  h.editor = "Current draft";
  const comparison = h.compare(); await tick();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].options.signal.aborted, true);
  assert.match(h.calls[1].request.messages.at(-1).content[0].text, /Current draft/);
  releases[0].resolve(); await direct; await tick();
  assert.equal(h.editor, "Current draft");
  releases[1].resolve(); await tick();
  h.component.handleInput("\r"); await comparison;
  assert.equal(h.editor, "Current candidate");
});

test("comparison sharing uses the complete request identity when context changes", async () => {
  for (const change of [
    h => { h.pi.getThinkingLevel = () => "high"; },
    h => { h.ctx.getSystemPrompt = () => "Changed instructions"; },
    h => { h.pi.getActiveTools = () => []; },
  ]) {
    const release = deferred();
    const h = harness(async function* () { await release.promise; yield response(); });
    const direct = h.direct(); await tick();
    change(h);
    const comparison = h.compare(); await tick();
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[0].options.signal.aborted, true);
    h.component.handleInput("\u001b"); await comparison;
    release.resolve(); await direct; await tick();
    assert.equal(h.editor, "Original draft");
  }
});

test("comparison escape and session shutdown abort their owned request, including providers that ignore cancellation", async () => {
  for (const action of ["escape", "shutdown"]) {
    const release = deferred();
    const h = harness(async function* () { await release.promise; yield response(); });
    const compare = h.compare(); await tick();
    if (action === "escape") h.component.handleInput("\u001b");
    else { h.events.get("session_shutdown")({}, h.ctx); h.closeOverlay(); }
    await compare;
    assert.equal(h.calls[0].options.signal.aborted, true);
    release.resolve(); await tick();
    assert.equal(h.editor, "Original draft");
  }
});

test("comparison retry uses the same operation path and displays provider errors", async () => {
  let calls = 0;
  const h = harness(async function* () { yield calls++ ? response() : { type: "error", error: { errorMessage: "offline provider failure" } }; });
  const compare = h.compare(); await tick();
  assert.match(h.component.render(100).join("\n"), /offline provider failure/);
  h.component.handleInput("\r"); await tick();
  assert.equal(h.calls.length, 2);
  h.component.handleInput("\r"); await compare;
  assert.equal(h.editor, "Better draft");
});

test("an explicit retry retains the failed revision's feedback and previous candidate", async () => {
  let attempt = 0;
  const h = harness(async function* () { yield ++attempt === 2 ? { type: "error", error: { errorMessage: "revision failed" } } : response(); });
  const compare = h.compare(); await tick();
  h.component.handleInput("UNIQUE SHORTENING FEEDBACK");
  h.component.handleInput("\r"); await tick();
  assert.equal(h.calls.length, 2);
  h.component.handleInput("\r"); await tick();
  assert.equal(h.calls.length, 3);
  const original = h.calls[1].request.messages.at(-1).content[0].text;
  const retried = h.calls[2].request.messages.at(-1).content[0].text;
  assert.equal(retried, original);
  assert.match(retried, /UNIQUE SHORTENING FEEDBACK/);
  assert.match(retried, /Previous rewrite:\nBetter draft/);
  h.component.handleInput("\r"); await compare;
});

test("Tooltap projection changes only the captured context, preserves tool evidence, and explicit rejection sends nothing", async () => {
  const h = harness();
  const raw = JSON.stringify(h.ctx.sessionManager.buildSessionContext());
  h.bus.set("tooltap:project-context:v1", request => request.reply({ messages: [...request.messages, { role: "user", content: "Projected gateway evidence", timestamp: 3 }], tools: request.tools }));
  await h.direct();
  assert.match(JSON.stringify(h.calls[0].request.messages), /Projected gateway evidence/);
  assert.equal(JSON.stringify(h.ctx.sessionManager.buildSessionContext()), raw);
  h.bus.set("tooltap:project-context:v1", request => request.reply({ error: "Tooltap session mismatch" }));
  await h.direct();
  assert.equal(h.calls.length, 1);
  assert.match(h.notices.at(-1)[0], /session mismatch/);
});

test("native session conversion keeps paired tool observations, errors and images", () => {
  const h = harness();
  h.ctx.sessionManager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/file.ts" } }], api: "openai-completions", provider: "offline", model: "rewrite-model", stopReason: "toolUse", timestamp: 2, usage: {} });
  h.ctx.sessionManager.appendMessage({ role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "src/file.ts:4 hash=abc failed" }, { type: "image", data: "ZmFrZQ==", mimeType: "image/png" }], isError: true, timestamp: 3 });
  const capture = captureRewrite(h.ctx, h.pi, "draft", null);
  const result = capture.messages.find(message => message.role === "toolResult");
  assert.equal(result.toolCallId, "c1");
  assert.equal(result.isError, true);
  assert.equal(result.content[1].type, "image");
  assert.match(result.content[0].text, /src\/file.ts:4 hash=abc/);
});


test("Pi 0.87 registry composes header-only authentication, endpoint/env and normalized transcript", async t => {
  const sdk = await import("@earendil-works/pi-coding-agent");
  if (typeof sdk.ModelRegistry?.prototype.streamSimple !== "function") { t.skip("Requires declared Pi >=0.87.1 SDK; the workspace dependency is older"); return; }
  const { InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
  const runtime = await sdk.ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const h = harness();
  const received = [];
  const native = async function* (model, transcript, options) { received.push({ model, transcript, options }); yield response(); };
  const provider = { id: "offline", name: "Offline fixture", auth: { apiKey: { name: "Offline", check: async () => undefined, resolve: async () => undefined } }, getModels: () => [h.ctx.model], stream: native, streamSimple: native };
  runtime.registerNativeProvider(provider);
  const getAuth = runtime.getAuth.bind(runtime);
  // Isolate request composition, without claiming to test credential storage or reading a host account.
  runtime.getAuth = async () => ({ auth: { headers: { "x-fixture-auth": "header-only" }, baseUrl: "http://127.0.0.1:1/resolved" }, env: { FIXTURE_ENV: "present" } });
  h.ctx.modelRegistry = new sdk.ModelRegistry(runtime);
  await h.direct("REGISTRY SENTINEL");
  assert.equal(received.length, 1);
  assert.equal(received[0].model.baseUrl, "http://127.0.0.1:1/resolved");
  assert.equal(received[0].options.apiKey, undefined);
  assert.equal(received[0].options.headers["x-fixture-auth"], "header-only");
  assert.equal(received[0].options.env.FIXTURE_ENV, "present");
  assert.equal(received[0].transcript.systemPrompt, undefined);
  assert.equal(received[0].transcript.messages[0].role, "system");
  assert.deepEqual(received[0].transcript.messages[0].toolsAdded.map(tool => tool.name), ["read"]);
  assert.match(JSON.stringify(received[0].transcript), /REGISTRY SENTINEL/);
  assert.equal(h.editor, "Better draft");
  runtime.getAuth = async () => { throw new Error("specific authentication failure"); };
  await h.direct();
  assert.equal(received.length, 1);
  assert.match(h.notices.at(-1)[0], /specific authentication failure/);
  const started = deferred(), release = deferred();
  runtime.getAuth = getAuth;
  provider.auth.apiKey.resolve = async ({ signal }) => { started.resolve(signal); await release.promise; return { headers: { "x-fixture-auth": "delayed" } }; };
  const waiting = h.direct();
  const authSignal = await started.promise;
  h.events.get("model_select")({}, h.ctx);
  await waiting;
  assert.equal(authSignal.aborted, true);
  release.resolve(); await tick();
  assert.equal(received.length, 1, "cancel while real provider auth resolves must not dispatch a late request");
});

test("attaches billion-context conversation headers only when the native intercept state is armed", async () => {
  const key = Symbol.for("billion-context.native-intercept-state");
  const previous = globalThis[key];
  try {
    delete globalThis[key];
    const h1 = harness();
    await h1.direct("unarmed");
    assert.equal(h1.calls[0].options.headers, undefined);

    globalThis[key] = { origin: "http://127.0.0.1:18790" };
    const h2 = harness();
    await h2.direct("armed");
    assert.deepEqual(h2.calls[0].options.headers, {
      "x-bili-plugin": "pi",
      "x-bili-plugin-conversation": h2.ctx.sessionManager.getSessionId(),
    });
  } finally {
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  }
});

test("preserves Pi 0.87+ transcript system head and strips hidden declarations to match main prefix", async () => {
  const h = harness();
  const sm = SessionManager.inMemory();
  const readTool = { name: "read", description: "Read", parameters: { type: "object", properties: {} } };
  const bashTool = { name: "bash", description: "Bash", parameters: { type: "object", properties: {} } };
  const hiddenTool = { name: "compress", description: "Hidden bili tool", parameters: { type: "object", properties: {} } };
  sm.appendMessage({
    role: "system",
    content: "",
    sections: { base: "BASE PROMPT", t3_code_orchestration: "T3 ORCHESTRATION", mcp_servers: "MCP SERVERS" },
    toolsAdded: [bashTool, readTool, hiddenTool],
    timestamp: 1,
  });
  sm.appendMessage({ role: "user", content: "First user turn", timestamp: 2 });
  h.ctx.sessionManager = sm;
  h.pi.getActiveTools = () => ["bash", "read"];
  h.pi.getAllTools = () => [readTool, bashTool, hiddenTool];

  await h.direct("refine this draft");
  assert.equal(h.calls.length, 1);
  const req = h.calls[0].request;
  assert.equal(req.systemPrompt, undefined);
  assert.equal(req.tools, undefined);
  assert.equal(req.messages[0].role, "system");
  assert.deepEqual(req.messages[0].sections, { base: "BASE PROMPT", t3_code_orchestration: "T3 ORCHESTRATION", mcp_servers: "MCP SERVERS" });
  assert.deepEqual(req.messages[0].toolsAdded.map(t => t.name), ["bash", "read"]);
});

test("fallback capture preserves pi.getActiveTools() order over registration order", () => {
  const h = harness();
  const tA = { name: "alpha", description: "A", parameters: { type: "object", properties: {} } };
  const tB = { name: "beta", description: "B", parameters: { type: "object", properties: {} } };
  h.pi.getAllTools = () => [tA, tB];
  h.pi.getActiveTools = () => ["beta", "alpha"];
  const capture = captureRewrite(h.ctx, h.pi, "draft", null);
  assert.equal(capture.useTranscriptSystemHead, false);
  assert.deepEqual(capture.tools.map(t => t.name), ["beta", "alpha"]);
});

test("MainRequestObserver aligns tool order, cache fields, and non-secret headers without mirroring bodies or secrets", async () => {
  const observer = new MainRequestObserver();
  const ctx = {
    model: { provider: "openai", id: "gpt-5" },
    sessionManager: { getSessionId: () => "sess-1" },
  };
  observer.observeHeaders(ctx, {
    authorization: "Bearer SECRET",
    "x-api-key": "SECRET2",
    "x-bili-plugin": "pi",
    "x-bili-plugin-conversation": "sess-1",
    "x-session-id": "sess-1",
  });
  observer.observePayload(ctx, {
    model: "gpt-5",
    messages: [{ role: "user", content: "STALE MAIN MESSAGE" }],
    tools: [{ type: "function", function: { name: "alpha", parameters: {} } }, { type: "function", function: { name: "beta", parameters: {} } }],
    prompt_cache_key: "pk-123",
    service_tier: "priority",
  });
  const hint = observer.snapshot(ctx);
  assert.deepEqual(hint.toolNames, ["alpha", "beta"]);
  assert.equal(hint.promptCacheKey, "pk-123");
  assert.equal(hint.hasPromptCacheRetention, false);
  assert.equal(hint.serviceTier, "priority");
  assert.deepEqual(hint.headers, { "x-bili-plugin": "pi", "x-bili-plugin-conversation": "sess-1", "x-session-id": "sess-1" });

  const outgoing = {
    model: "gpt-5",
    messages: [{ role: "user", content: "FRESH REWRITE" }],
    tools: [{ type: "function", function: { name: "beta", parameters: {} } }, { type: "function", function: { name: "alpha", parameters: {} } }],
    prompt_cache_retention: "24h",
  };
  const aligned = applyMainRequestHintToPayload(outgoing, hint);
  assert.deepEqual(aligned.tools.map(t => t.function.name), ["alpha", "beta"]);
  assert.equal(aligned.prompt_cache_key, "pk-123");
  assert.equal(aligned.prompt_cache_retention, undefined);
  assert.equal(aligned.service_tier, "priority");
  assert.deepEqual(aligned.messages, outgoing.messages);

  // Never reorder tools carrying cache_control breakpoints.
  const withBreakpoint = {
    messages: [],
    tools: [{ name: "beta", input_schema: {} }, { name: "alpha", input_schema: {}, cache_control: { type: "ephemeral" } }],
  };
  const bpAligned = applyMainRequestHintToPayload(withBreakpoint, hint);
  assert.deepEqual((bpAligned ?? withBreakpoint).tools.map(t => t.name), ["beta", "alpha"]);
});

test("deliverToT3Composer opens thread prompt deep-link up to 8000 chars and falls back to clipboard above limit", async () => {
  const { deliverToT3Composer } = await import("./index.ts");
  const opened = [];
  const copied = [];
  const env = {
    T3CODE_THREAD_ID: "mcp:d6b4e6d5-9695-41fc-8b88-278b3cb4dc6b",
    T3_PI_MCP_EXTENSION_PATH: "/tmp/fake-t3/caches/pi-t3-mcp-extension.ts",
  };
  const readFile = path => {
    assert.equal(path, "/tmp/fake-t3/userdata/environment-id");
    return "9f23f6c2-3078-4106-9750-97b939d77e3e\n";
  };

  const res1 = await deliverToT3Composer("Enhanced prompt text", {
    env,
    readFile,
    openUrl: async url => { opened.push(url); },
    copyClipboard: async text => { copied.push(text); return true; },
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.method, "composer");
  assert.equal(opened.length, 1);
  assert.equal(
    opened[0],
    "t3code://threads/9f23f6c2-3078-4106-9750-97b939d77e3e/mcp%3Ad6b4e6d5-9695-41fc-8b88-278b3cb4dc6b?prompt=Enhanced%20prompt%20text",
  );
  assert.equal(copied.length, 0);

  // Over 8,000 chars must skip the rejected URL limit and copy to clipboard.
  const longPrompt = "x".repeat(8001);
  const res2 = await deliverToT3Composer(longPrompt, {
    env,
    readFile,
    openUrl: async () => { throw new Error("must not open over-limit link"); },
    copyClipboard: async text => { copied.push(text); return true; },
  });
  assert.deepEqual(res2, { ok: true, method: "clipboard", reason: "over-limit" });
  assert.equal(copied[0], longPrompt);
});

test("RPC mode never opens ctx.ui.editor Q&A modal and updates editor directly for non-T3 hosts", async () => {
  const prevThreadId = process.env.T3CODE_THREAD_ID;
  delete process.env.T3CODE_THREAD_ID;
  try {
    const h = harness();
    h.ctx.mode = "rpc";
    h.ctx.ui.getEditorText = () => "";
    let editorDialogCalls = 0;
    let sentCount = 0;
    h.ctx.ui.editor = async () => { editorDialogCalls++; return "should not run"; };
    h.pi.sendUserMessage = () => { sentCount++; };

    await h.direct("rough draft");
    assert.equal(editorDialogCalls, 0);
    assert.equal(sentCount, 0);
    assert.equal(h.editor, "Better draft");
    assert.match(h.notices.at(-1)[0], /Cache HIT/);

    // Empty args warns without opening an editor modal.
    await h.direct("");
    assert.equal(editorDialogCalls, 0);
    assert.match(h.notices.at(-1)[0], /Provide draft text/i);
  } finally {
    if (prevThreadId !== undefined) process.env.T3CODE_THREAD_ID = prevThreadId;
  }
});
