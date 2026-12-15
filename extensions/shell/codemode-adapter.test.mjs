import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEMODE_MAX_OUTPUT_BYTES, CODEMODE_MAX_OUTPUT_TOKENS, CODEMODE_PRELUDE, CODEMODE_QUICKJS_INTERNAL_MAX_TOKENS, captureNativeCodemode, createCodemodeAdapter, enforceCodemodeOutputCap, getCodemodeBridge, injectCodemodePrelude, prepareQuickJsSource, registerShellBridgeOps, rewriteImplicitSingleLineReturn, transpileCodemodeRawLiterals } from "./codemode-adapter.ts";
import { buildFailureFooter, expandCodemodePatch } from "./codemode-patch.ts";
import { ShellSession } from "./shell-session.ts";
import jeitoShell from "./index.ts";
function nativeDefinition(overrides = {}) {
  return { name: "codemode", description: "exact native description", promptSnippet: "exact snippet",
    promptGuidelines: ["native rule one", "native rule two"], exposure: "model-only", defaultActive: false,
    parameters: { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "string" } } },
    constrainedSampling: { type: "grammar", variants: { openai_lark: "native grammar" } },
    renderCall() {}, renderResult() {}, futureMetadata: { unchanged: true },
    execute: async () => ({ content: [{ type: "text", text: "native" }] }), ...overrides };
}

test("capture uses the public native factory and preserves its real API closures", () => {
  const pi = { registerTool() { throw new Error("must intercept"); }, getSettings: () => ({ codemode: { mode: "only" } }) };
  const native = nativeDefinition();
  const captured = captureNativeCodemode(pi, proxy => { proxy.registerTool({ ...native, readMode: () => proxy.getSettings().codemode.mode }); });
  assert.equal(captured.readMode(), "only"); assert.strictEqual(captured.execute, native.execute);
  assert.throws(() => captureNativeCodemode(pi, () => {}), /did not register/);
  assert.throws(() => captureNativeCodemode(pi, proxy => { proxy.registerTool(native); proxy.registerTool(native); }), /changed registration/);
});

test("adapter preserves native metadata and appends after each dynamic loadout without accumulation", () => {
  const other = { tool: "untouched" }, hidden = ["example"];
  const native = nativeDefinition({ prepareLoadout: loadout => ({ descriptions: { codemode: `native ${loadout.id}`, other }, hiddenDeclarations: hidden, future: 7 }) });
  const before = JSON.stringify(native), adapted = createCodemodeAdapter(native, {});
  assert.ok(adapted.description.startsWith(`${native.description}\n\n`));
  assert.strictEqual(adapted.promptGuidelines, native.promptGuidelines, "reuse native guidelines without adding a second copy of background usage");
  const fusedUsage = [adapted.description, ...adapted.promptGuidelines].join("\n\n");
  assert.equal(fusedUsage.match(/Shell continuation:/g).length, 1);
  for (const guideline of native.promptGuidelines) assert.equal(fusedUsage.split(guideline).length - 1, 1);
  for (const key of ["promptSnippet", "exposure", "constrainedSampling", "renderCall", "renderResult", "futureMetadata", "defaultActive"]) assert.strictEqual(adapted[key], native[key], key);
  assert.strictEqual(adapted.parameters.properties.code, native.parameters.properties.code);
  assert.equal(adapted.parameters.required, undefined, "code becomes optional when id or action is supplied");
  assert.deepEqual(native.parameters.required, ["code"], "shared native schema required array must stay unmutated");
  assert.equal(adapted.parameters.properties.id.type, "string");
  assert.deepEqual(adapted.parameters.properties.action.items.enum, ["run", "show", "clone", "list"]);
  assert.equal(adapted.parameters.additionalProperties, false);
  const identity = Symbol.for("pi.agent.codemode.nativeParameters.v1");
  assert.strictEqual(adapted.parameters[identity], native.parameters);
  assert.equal(Object.getOwnPropertyDescriptor(adapted.parameters, identity).enumerable, false);
  assert.equal(Object.hasOwn(native.parameters.properties, "background"), false, "shared native schema must not be mutated");
  assert.equal(JSON.stringify(adapted.parameters).includes("nativeParameters"), false, "provenance is absent from provider wire schema");
  for (let i = 0; i < 3; i++) {
    const loadout = adapted.prepareLoadout({ id: i });
    assert.ok(loadout.descriptions.codemode.startsWith(`native ${i}\n\n`));
    assert.equal(loadout.descriptions.codemode.match(/Shell continuation:/g).length, 1);
    const fusedLoadoutUsage = [loadout.descriptions.codemode, ...adapted.promptGuidelines].join("\n\n");
    assert.equal(fusedLoadoutUsage.match(/Shell continuation:/g).length, 1);
    for (const guideline of native.promptGuidelines) assert.equal(fusedLoadoutUsage.split(guideline).length - 1, 1);
    assert.strictEqual(loadout.descriptions.other, other); assert.strictEqual(loadout.hiddenDeclarations, hidden); assert.equal(loadout.future, 7);
  }
  assert.equal(JSON.stringify(native), before);
});

test("native raw JavaScript, options, and argument preparation stay unchanged", () => {
  const source = '// @options: {"timeout_ms": 42000}\ntext(await tools.bash({command: "printf hi"}));';
  let received;
  const native = nativeDefinition({ prepareArguments: args => { received = args; return { ...args, futurePreparedField: 1 }; } });
  const adapted = createCodemodeAdapter(native, {});
  const prepared = adapted.prepareArguments({ code: source, background: true });
  assert.deepEqual(received, { code: source }); assert.deepEqual(prepared, { code: source, background: true, futurePreparedField: 1 });
  // No new envelope grammar is silently enabled for raw-script providers.
  const envelope = '{"code":"text(1)","background":true}';
  assert.equal(adapted.prepareArguments({ code: envelope }).code, envelope);
});

test("native execute receives the original body/context and an owned signal; the result stays identical", async () => {
  const owned = new AbortController(), caller = new AbortController();
  const original = { content: [{ type: "image", mimeType: "image/png", data: "original" }], structuredContent: { result: 1 }, isError: true };
  let retained = 0, released = 0, remembered = 0, forgotten = 0, call;
  const leaseController = new AbortController();
  const ctx = { toolCallId: "root", retainToolCalls() { retained++; return { signal: leaseController.signal, collectUnreported: baseUsage => ({ usage: baseUsage }), release: async () => { released++; } }; } };
  const publish = () => {}, onUpdate = () => {};
  const session = { executeCodemode: async (params, signal, executor, options) => {
    assert.deepEqual(params, { background: true }); assert.strictEqual(signal, caller.signal);
    assert.equal(options.foregroundWaitSeconds, 60); assert.strictEqual(options.onUpdate, onUpdate);
    return executor(owned.signal, publish);
  } };
  const native = nativeDefinition({ execute: async (...args) => { call = args; return original; } });
  const adapted = createCodemodeAdapter(native, session, { retainRoot: () => remembered++, releaseRoot: () => forgotten++ });
  const code = "text(await tools.bash({command:'slow'}))";
  assert.strictEqual(await adapted.execute("root", { code, background: true }, caller.signal, onUpdate, ctx), original);
  assert.deepEqual(call.slice(0, 2), ["root", { code: prepareQuickJsSource(code).code }]); assert.notStrictEqual(call[2], caller.signal); assert.strictEqual(call[3], publish); assert.strictEqual(call[4], ctx);
  owned.abort(); assert.equal(call[2].aborted, true, "native execution follows the job's owned signal");
  assert.deepEqual([retained, released, remembered, forgotten], [1, 1, 1, 1]);
});

test("failed job admission acquires no lease; unsupported contexts and native contract drift fail explicitly", async () => {
  let retained = 0;
  const ctx = { toolCallId: "root", retainToolCalls() { retained++; return { release() {} }; } };
  const adapted = createCodemodeAdapter(nativeDefinition(), { executeCodemode: async () => { throw new Error("session closed"); } });
  await assert.rejects(adapted.execute("root", { code: "text(1)" }, undefined, undefined, ctx), /session closed/);
  assert.equal(retained, 0);
  await assert.rejects(adapted.execute("root", { code: "text(1)" }, undefined, undefined, {}), /public retained-tool-call/);
  assert.throws(() => createCodemodeAdapter(nativeDefinition({ parameters: { type: "object", properties: {} } }), {}), /incompatible/);
  const changed = nativeDefinition(); changed.parameters.properties.background = { type: "boolean" };
  assert.throws(() => createCodemodeAdapter(changed, {}), /Native codemode now owns background/);
});

test("SDK lease disposal aborts native execution independently of the caller and job controllers", async () => {
  const leaseController = new AbortController(), owned = new AbortController(), caller = new AbortController();
  let nativeSignal, operation, released = 0;
  const session = { executeCodemode: (_p, _s, execute) => { operation = execute(owned.signal, () => {}); return operation; } };
  const native = nativeDefinition({ execute: (_id, _params, signal) => {
    nativeSignal = signal;
    return new Promise(resolve => signal.addEventListener("abort", () => resolve({ content: [{ type: "text", text: "SDK scope aborted" }], isError: true }), { once: true }));
  } });
  const ctx = { toolCallId: "root", retainToolCalls: () => ({ signal: leaseController.signal, collectUnreported: () => ({}), release: async () => { released++; } }) };
  const pending = createCodemodeAdapter(native, session).execute("root", { code: "while(true){}", background: true }, caller.signal, undefined, ctx);
  assert.equal(nativeSignal.aborted, false); leaseController.abort();
  assert.equal((await pending).isError, true); assert.equal(nativeSignal.aborted, true);
  assert.equal(owned.signal.aborted, false); assert.equal(caller.signal.aborted, false); assert.equal(released, 1);
});

test("adapter forwards native own usage to the SDK collector, without altering the native result", async () => {
  const signal = new AbortController().signal, original = { content: [], usage: { input: 7 } };
  let collector, given;
  const combined = { input: 27 };
  const ctx = { toolCallId: "root", retainToolCalls: () => ({ signal, release: async () => {}, collectUnreported: baseUsage => { given = baseUsage; return { usage: combined }; } }) };
  const session = { executeCodemode: async (_p, _s, execute, options) => { collector = options.collectNativeCalls; return execute(signal, () => {}); } };
  const result = await createCodemodeAdapter(nativeDefinition({ execute: async () => original }), session).execute("root", { code: "text(1)" }, undefined, undefined, ctx);
  assert.strictEqual(result, original);
  assert.strictEqual(collector(original.usage).usage, combined); assert.strictEqual(given, original.usage);
  assert.deepEqual(original.usage, { input: 7 });
});

test("gateway labels are forwarded unchanged, but retained lineage uses the SDK context's actual caller id", async () => {
  const signal = new AbortController().signal, retained = [], released = [];
  let givenId;
  const ctx = { toolCallId: "gateway-root", retainToolCalls: () => ({ signal, collectUnreported: () => ({}), release: async () => {} }) };
  const session = { executeCodemode: (_p, _s, execute) => execute(signal, () => {}) };
  const adapter = createCodemodeAdapter(nativeDefinition({ execute: async id => { givenId = id; return { content: [] }; } }), session, {
    retainRoot: id => retained.push(id), releaseRoot: id => released.push(id),
  });
  await adapter.execute("gateway-root:codemode", { code: "text(1)" }, undefined, undefined, ctx);
  assert.equal(givenId, "gateway-root:codemode");
  assert.deepEqual(retained, ["gateway-root"]); assert.deepEqual(released, ["gateway-root"]);
  await assert.rejects(adapter.execute("gateway-root:codemode", { code: "text(1)" }, undefined, undefined, { retainToolCalls() {} }), /actual toolCallId/);
});

test("failed SDK drain still releases Shell caller lineage", async () => {
  const signal = new AbortController().signal;
  let released;
  const ctx = { toolCallId: "root", retainToolCalls: () => ({ signal, collectUnreported: () => ({}), release: async () => { throw new Error("SDK drain failed"); } }) };
  const session = { executeCodemode: (_p, _s, execute) => execute(signal, () => {}) };
  const adapter = createCodemodeAdapter(nativeDefinition(), session, { releaseRoot: id => { released = id; } });
  await assert.rejects(adapter.execute("root", { code: "text(1)" }, undefined, undefined, ctx), /SDK drain failed/);
  assert.equal(released, "root");
});

test("raw background directive is reachable through code alone and preserves the native options body", async () => {
  const body = '// @options: {"timeout_ms": 42000}\r\ntext(1);';
  const source = `// @background\r\n${body}`;
  let preparedArgs, admitted, executed;
  const native = nativeDefinition({
    prepareArguments: args => { preparedArgs = args; return { ...args, futurePreparedField: 7 }; },
    execute: async (_id, params) => { executed = params; return { content: [] }; },
  });
  const signal = new AbortController().signal;
  const ctx = { toolCallId: "root", retainToolCalls: () => ({ signal, collectUnreported: () => ({}), release: async () => {} }) };
  const session = { executeCodemode: (params, _signal, execute) => { admitted = params; return execute(signal, () => {}); } };
  const adapter = createCodemodeAdapter(native, session);
  const prepared = adapter.prepareArguments({ code: source });
  assert.deepEqual(preparedArgs, { code: body });
  assert.deepEqual(prepared, { code: body, futurePreparedField: 7, background: true });
  await adapter.execute("root", prepared, undefined, undefined, ctx);
  assert.deepEqual(admitted, { background: true });
  assert.deepEqual(executed, { code: injectCodemodePrelude(body), futurePreparedField: 7 });
  // A gateway can invoke execute directly, without running prepareArguments.
  await adapter.execute("root", { code: source }, undefined, undefined, ctx);
  assert.deepEqual(admitted, { background: true }); assert.deepEqual(executed, { code: injectCodemodePrelude(body) });
});

test("only a complete first-line background directive changes policy; contradictions fail before admission", async () => {
  let admissions = 0, leases = 0;
  const ctx = { toolCallId: "root", retainToolCalls: () => { leases++; } };
  const adapter = createCodemodeAdapter(nativeDefinition(), { executeCodemode() { admissions++; } });
  for (const code of ['// @backgrounded\ntext(1)', 'text(1);\n// @background', '/* // @background */\ntext(1)']) {
    assert.deepEqual(adapter.prepareArguments({ code }), { code });
  }
  assert.deepEqual(adapter.prepareArguments({ code: '// @background\ntext(1)', background: true }), { code: 'text(1)', background: true });
  assert.throws(() => adapter.prepareArguments({ code: '// @background\ntext(1)', background: false }), /Contradictory/);
  assert.throws(() => adapter.prepareArguments({ code: 'text(1)', background: 'true' }), /boolean/);
  await assert.rejects(adapter.execute("root", { code: '// @background\ntext(1)', background: false }, undefined, undefined, ctx), /Contradictory/);
  assert.equal(admissions, 0); assert.equal(leases, 0);
});

function adapterCtx() {
  const signal = new AbortController().signal;
  return { toolCallId: "root", retainToolCalls: () => ({ signal, collectUnreported: baseUsage => ({ usage: baseUsage }), release: async () => {} }) };
}

function cellSession(cells = new Map(), admissions = []) {
  return {
    executeCodemode: (params, _signal, executor) => { admissions.push(params); return executor(new AbortController().signal, () => {}); },
    getCodemodeCell: id => cells.get(id),
    saveCodemodeCell: code => { const id = `cm-${cells.size + 1}`; cells.set(id, code); return id; },
  };
}

test("a single whole-block fence is stripped before the background directive; inner fences are script content", async () => {
  let received, executed;
  const native = nativeDefinition({
    prepareArguments: args => { received = args; return args; },
    execute: async (_id, params) => { executed = params.code; return { content: [] }; },
  });
  const adapter = createCodemodeAdapter(native, cellSession());
  assert.deepEqual(adapter.prepareArguments({ code: "```js\ntext(1)\n```" }), { code: "text(1)" });
  assert.deepEqual(received, { code: "text(1)" });
  const fenced = "```js\r\n// @background\r\ntext(1)\r\n```";
  assert.deepEqual(adapter.prepareArguments({ code: fenced }), { code: "text(1)", background: true });
  // Not one whole fenced block: unchanged, whatever the middle contains.
  const template = "const md = `fenced:\\n```js\\ninner\\n```;\`;\ntext(md.length);";
  assert.equal(adapter.prepareArguments({ code: template }).code, template);
  assert.equal(adapter.prepareArguments({ code: "```js\ntext(1)\n```\n// trailing" }).code, "```js\ntext(1)\n```\n// trailing");
  await adapter.execute("root", { code: fenced }, undefined, undefined, adapterCtx());
  assert.equal(executed, prepareQuickJsSource("text(1)").code);
  // A fenced background policy still fails pre-admission, fenced or not.
  const leases = [];
  const ctx = { toolCallId: "root", retainToolCalls: () => { leases.push(1); } };
  await assert.rejects(adapter.execute("root", { code: fenced, background: false }, undefined, undefined, ctx), /Contradictory/);
  assert.equal(leases.length, 0);
});

test("// @patch cm-N expands all four hunk kinds against the saved cell's original line numbers", async () => {
  const cells = new Map([["cm-1", ["let a = 1;", "let b = 2;", "text(a);", "text(b);", "return;"].join("\n")]]);
  const admissions = [], executed = [];
  const session = cellSession(cells, admissions);
  const native = nativeDefinition({ execute: async (_id, params) => { executed.push(params.code); return { content: [] }; } });
  const adapter = createCodemodeAdapter(native, session);
  const patch = "// @patch cm-1\nREPLACE 1:\n+let a = 10;\nINSERT AFTER 2:\n+let c = 3;\nINSERT BEFORE 4:\n+text(\"before-b\");\nDELETE 5";
  const merged = ["let a = 10;", "let b = 2;", "let c = 3;", "text(a);", 'text("before-b");', "text(b);"].join("\n");
  const prepared = adapter.prepareArguments({ code: patch });
  assert.deepEqual(prepared, { code: merged });
  await adapter.execute("root", prepared, undefined, undefined, adapterCtx());
  await adapter.execute("root", { code: patch }, undefined, undefined, adapterCtx());
  assert.deepEqual(executed, [prepareQuickJsSource(merged).code, prepareQuickJsSource(merged).code]);
  assert.equal(cells.get("cm-1").startsWith("let a = 1;"), true, "expansion never mutates the saved cell");
});

test("patch options override and preserve line 1 without shifting the numbers hunks address", () => {
  const withOptions = new Map([["cm-1", '// @options: {"timeout_ms": 42000}\nlet a = 1;\ntext(a);']]);
  const adapterOptions = createCodemodeAdapter(nativeDefinition(), cellSession(withOptions));
  assert.deepEqual(adapterOptions.prepareArguments({ code: "// @patch cm-1\nREPLACE 3:\n+text(a + 1);" }),
    { code: '// @options: {"timeout_ms": 42000}\nlet a = 1;\ntext(a + 1);' });
  assert.deepEqual(adapterOptions.prepareArguments({ code: '// @patch cm-1\n// @options: {"timeout_ms": 1000}\nREPLACE 3:\n+text(a + 1);' }),
    { code: '// @options: {"timeout_ms": 1000}\nlet a = 1;\ntext(a + 1);' });
  const withoutOptions = new Map([["cm-1", "let a = 1;\ntext(a);"]]);
  const adapterPlain = createCodemodeAdapter(nativeDefinition(), cellSession(withoutOptions));
  assert.deepEqual(adapterPlain.prepareArguments({ code: '// @patch cm-1\n// @options: {"timeout_ms": 1000}\nREPLACE 2:\n+text(a + 1);' }),
    { code: '// @options: {"timeout_ms": 1000}\nlet a = 1;\ntext(a + 1);' });
  // Composes after the background directive, and through a whole-block fence.
  const fenced = createCodemodeAdapter(nativeDefinition(), cellSession(new Map([["cm-1", "text(1);\ntext(2);"]])));
  assert.deepEqual(fenced.prepareArguments({ code: "```js\n// @background\n// @patch cm-1\nDELETE 2\n```" }),
    { code: "text(1);", background: true });
});

test("invalid patches fail synchronously before admission, leaving saved cells untouched", async () => {
  const cells = new Map([["cm-1", "text(1);\ntext(2);"]]);
  let admissions = 0, leases = 0;
  const ctx = { toolCallId: "root", retainToolCalls: () => { leases++; } };
  const session = {
    executeCodemode() { admissions++; },
    getCodemodeCell: id => cells.get(id),
    saveCodemodeCell: code => { cells.set(`cm-${cells.size + 1}`, code); },
  };
  const adapter = createCodemodeAdapter(nativeDefinition(), session);
  await assert.rejects(adapter.execute("root", { code: "// @patch cm-9\nDELETE 1" }, undefined, undefined, ctx), /Unknown codemode cell cm-9/);
  await assert.rejects(adapter.execute("root", { code: "// @patch cm-1\nREPLACE 7:\n+x" }, undefined, undefined, ctx), /Line 7 is out of bounds; cm-1 has 2 lines/);
  await assert.rejects(adapter.execute("root", { code: "// @patch cm-1\nREPLACE 1..2:\n+x\nDELETE 2" }, undefined, undefined, ctx), /Overlapping/);
  await assert.rejects(adapter.execute("root", { code: "// @patch cm-1\nSHOUT 1" }, undefined, undefined, ctx), /Unrecognized patch directive/);
  assert.throws(() => adapter.prepareArguments({ code: "// @patch cm-1\nDELETE 3" }), /out of bounds/);
  // A session without a cell store reports the same clear failure.
  const bare = createCodemodeAdapter(nativeDefinition(), { executeCodemode() { admissions++; } });
  await assert.rejects(bare.execute("root", { code: "// @patch cm-1\nDELETE 1" }, undefined, undefined, ctx), /Unknown codemode cell cm-1/);
  assert.equal(admissions, 0); assert.equal(leases, 0);
  assert.equal(cells.get("cm-1"), "text(1);\ntext(2);"); assert.equal(cells.size, 1);
});

test("reachesTools resolves merged patch source and falls back to all", () => {
  const cells = new Map([["cm-1", 'await tools.bash({command: "ls"});']]);
  const seen = [];
  const native = nativeDefinition({ reachesTools: input => { seen.push(input.code); return ["bash"]; } });
  const adapter = createCodemodeAdapter(native, { getCodemodeCell: id => cells.get(id) });
  const merged = 'await tools.read({path: "x"});';
  assert.deepEqual(adapter.reachesTools({ code: "// @patch cm-1\nREPLACE 1:\n+await tools.read({path: \"x\"});" }), ["bash"]);
  assert.equal(seen[0], merged);
  assert.deepEqual(adapter.reachesTools({ code: "text(1)" }), ["bash"]);
  assert.equal(seen[1], "text(1)", "non-patch input is delegated unchanged");
  // Unresolvable patches, and natives without reachesTools, degrade to "all".
  assert.equal(adapter.reachesTools({ code: "// @patch cm-404\nDELETE 1" }), "all");
  const silent = createCodemodeAdapter(nativeDefinition(), { getCodemodeCell: id => cells.get(id) });
  assert.equal(silent.reachesTools({ code: "// @patch cm-1\nDELETE 1" }), "all");
  assert.equal(silent.reachesTools({ code: "text(1)" }), undefined);
});

test("failed scripts are saved as new cells with a numbered excerpt footer; success touches nothing", async () => {
  const cells = new Map(), imageBlock = { type: "image", data: "original" };
  const session = cellSession(cells);
  const code = "let a = 1;\nlet b = 2;\ntext(nope);\ntext(a);";
  const original = { content: [{ type: "text", text: "ReferenceError: nope is not defined\n at codemode.js:4" }, imageBlock], isError: true, details: { nativeMarker: true }, usage: { input: 1 } };
  const failing = createCodemodeAdapter(nativeDefinition({ execute: async () => original }), session);
  const result = await failing.execute("root", { code }, undefined, undefined, adapterCtx());
  assert.strictEqual(result, original);
  assert.strictEqual(result.details, original.details); assert.strictEqual(result.usage, original.usage);
  assert.strictEqual(result.content[1], imageBlock, "non-text content blocks are preserved");
  assert.equal(result.content.length, 3);
  const footer = result.content[2].text;
  assert.match(footer, /> 3: text\(nope\)/);
  assert.match(footer, / {2}4: text\(a\)/);
  assert.doesNotMatch(footer, /> 1:/);
  assert.match(footer, /Saved failed script as cm-1 \(4 lines\)/);
  assert.match(footer, /\/\/ @patch cm-1\nREPLACE 3:\n\+<fixed line>/);
  assert.match(footer, /text\(\) output and completed store\(\) checkpoints above were preserved/);
  assert.equal(cells.get("cm-1"), code);
  // A thrown native failure keeps its error semantics and still saves the cell.
  const throwing = createCodemodeAdapter(nativeDefinition({ execute: async () => { throw new Error("boom at codemode.js:3"); } }), session);
  await assert.rejects(throwing.execute("root", { code }, undefined, undefined, adapterCtx()), /boom at codemode\.js:2[\s\S]*Saved failed script as cm-2/);
  // An error text without a stack line saves the cell and omits the excerpt cleanly.
  const timeout = createCodemodeAdapter(nativeDefinition({ execute: async () => ({ content: [{ type: "text", text: "Script timed out: 30s" }], isError: true }) }), session);
  const timedOut = await timeout.execute("root", { code }, undefined, undefined, adapterCtx());
  assert.doesNotMatch(timedOut.content[1].text, /^> \d+:/m);
  assert.match(timedOut.content[1].text, /REPLACE MATCH:/);
  assert.doesNotMatch(timedOut.content[1].text, /REPLACE 1:/);
  // Success also mints a monotonic cm-N cell (details.cellId) while preserving the exact result reference.
  const success = { content: [{ type: "text", text: "ok" }] };
  const ok = createCodemodeAdapter(nativeDefinition({ execute: async () => success }), session);
  const okRes = await ok.execute("root", { code: "text(1)" }, undefined, undefined, adapterCtx());
  assert.strictEqual(okRes, success);
  assert.equal(okRes.details.cellId, "cm-4");
  assert.equal(cells.size, 4);
  assert.equal(cells.get("cm-4"), "text(1)");
});

test("line-1 // @options: rejects conflicting line-1 hunks and INSERT BEFORE 1 before admission", () => {
  const cells = new Map([["cm-1", '// @options: {"timeout_ms": 5000}\nconst x = 1;\nfoo();']]);
  const session = { getCodemodeCell: id => cells.get(id), executeCodemode() { throw new Error("must not admit"); } };
  const adapter = createCodemodeAdapter(nativeDefinition(), session);
  assert.throws(
    () => adapter.prepareArguments({ code: '// @patch cm-1\n// @options: {"timeout_ms": 30000}\nDELETE 1' }),
    /Cannot combine \/\/ @options override with a patch hunk targeting line 1/,
  );
  assert.throws(
    () => adapter.prepareArguments({ code: "// @patch cm-1\nINSERT BEFORE 1:\n+const banner = 1;" }),
    /Line 1 of cm-1 is \/\/ @options:/,
  );
  // Valid INSERT AFTER 1 keeps // @options: on line 1 cleanly.
  const ok = adapter.prepareArguments({ code: "// @patch cm-1\nINSERT AFTER 1:\n+const banner = 1;" });
  assert.equal(ok.code, '// @options: {"timeout_ms": 5000}\nconst banner = 1;\nconst x = 1;\nfoo();');
});

test("CODEMODE_PRELUDE has zero newlines and batches s1.filter into 1 shared-state classify call per 24 items", async () => {
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "prelude must have zero newlines to preserve 1:1 cm-N line numbers");
  assert.equal(CODEMODE_PRELUDE.includes("\r"), false);
  const classifyCalls = [];
  const fakeModels = {
    async getModelOfType(_type, provider, id) { return { provider, id }; },
    async classify(_model, ctx) {
      classifyCalls.push(ctx);
      const answers = {};
      for (const [qKey, qDef] of Object.entries(ctx.questions)) {
        const stateKey = qKey === "q" ? "text" : qKey.replace(/^q_/, "item_");
        const textVal = String(ctx.state[stateKey] ?? "");
        const hit = /SQLite|BM25|match_/i.test(textVal);
        assert.equal(typeof qDef.criteria?.true, "string");
        assert.equal(typeof qDef.criteria?.false, "string");
        answers[qKey] = { type: "bool", probability: hit ? 0.92 : 0.04 };
      }
      return { stopReason: "stop", answers };
    },
  };
  const prevS1 = globalThis.s1;
  const prevModels = globalThis.models;
  try {
    delete globalThis.s1;
    globalThis.models = fakeModels;
    new Function(CODEMODE_PRELUDE)();
    assert.ok(globalThis.s1, "s1 global should be injected");

    // 1. s1.bool with string state wraps as { text } and uses contrasting criteria
    const cake = await globalThis.s1.bool("Chocolate cake recipe", "Is this about search?");
    assert.equal(cake.answer, false);
    assert.deepEqual(classifyCalls[0].state, { text: "Chocolate cake recipe" });
    assert.match(classifyCalls[0].questions.q.instructions, /`text`/);
    assert.match(classifyCalls[0].questions.q.criteria.false, /does NOT satisfy|unrelated/i);

    // 2. s1.filter over 3 items runs in ONE shared-state classify call
    classifyCalls.length = 0;
    const filtered = await globalThis.s1.filter(
      ["SQLite FTS5 full-text index", "Chocolate cake recipe", "BM25 lexical ranking"],
      "Is this about search or information retrieval?",
    );
    assert.equal(classifyCalls.length, 1, "3 items must execute in 1 batched classify call");
    assert.deepEqual(Object.keys(classifyCalls[0].state), ["item_0", "item_1", "item_2"]);
    assert.deepEqual(Object.keys(classifyCalls[0].questions), ["q_0", "q_1", "q_2"]);
    assert.deepEqual(filtered, ["SQLite FTS5 full-text index", "BM25 lexical ranking"]);

    // 3. s1.filter over 26 items batches into 2 calls (24 + 2)
    classifyCalls.length = 0;
    const twentySix = Array.from({ length: 26 }, (_, i) => (i % 5 === 0 ? `match_${i}` : `noise_${i}`));
    const out26 = await globalThis.s1.filter(twentySix, "Is this a match?");
    assert.equal(classifyCalls.length, 2, "26 items must batch into 2 calls (24 + 2)");
    assert.equal(Object.keys(classifyCalls[0].state).length, 24);
    assert.equal(Object.keys(classifyCalls[1].state).length, 2);
    assert.equal(out26.length, 6);
  } finally {
    if (prevS1 === undefined) delete globalThis.s1; else globalThis.s1 = prevS1;
    if (prevModels === undefined) delete globalThis.models; else globalThis.models = prevModels;
  }
});

test("background interpreter runs clean up cm-exec-* temp script once the job completes", async () => {
  const { readdirSync } = await import("node:fs");
  const { ShellSession } = await import("./shell-session.ts");
  const session = new ShellSession({ appendEntry() {} }, { root: "/tmp", binary: "/bin/cat" });
  try {
    const adapter = createCodemodeAdapter(nativeDefinition(), session, { foregroundWaitSeconds: 0.05 });
    const result = await adapter.execute(
      "bg-node-1",
      { interpreter: "node", background: true, code: 'await new Promise(r => setTimeout(r, 80)); console.log("bg-ok");' },
      undefined,
      undefined,
      { cwd: session.root },
    );
    assert.equal(result.details.status, "running");
    const jobId = result.details.jobId;
    const job = session.jobs.get(jobId);
    assert.ok(job, "background interpreter run must register a shell job");
    const during = readdirSync(session.root).filter(f => f.startsWith("cm-exec-"));
    assert.equal(during.length, 1, "cm-exec script should exist while background job is running");
    await job.done;
    // Yield one microtask so job.done.finally cleanup executes.
    await new Promise(r => setImmediate(r));
    const after = readdirSync(session.root).filter(f => f.startsWith("cm-exec-"));
    assert.equal(after.length, 0, "cm-exec script must be unlinked after background job settles");
  } finally {
    await session.dispose();
  }
});

test("codemode interpreter:node preserves 36KB output without tail chop and spills 48KB/96KB/150KB with 0o600 head+tail", async () => {
  const { statSync, readFileSync, unlinkSync } = await import("node:fs");
  const { ShellSession } = await import("./shell-session.ts");
  const session = new ShellSession({ appendEntry() {} }, { root: "/tmp", binary: "/bin/cat" });
  try {
    const adapter = createCodemodeAdapter(nativeDefinition(), session);

    // 1. 36,000 bytes: fits inside 42KB (10.5K-token) ACP-safe codemode cap; must NOT suffer shell-session's 16KB tail chop or spill
    const res36k = await adapter.execute(
      "node-36k",
      { interpreter: "node", code: 'process.stdout.write("HEAD_MARKER\\n" + "x".repeat(35950) + "\\nTAIL_MARKER\\n");' },
      undefined,
      undefined,
      { cwd: session.root },
    );
    assert.ok(!res36k.isError);
    assert.equal(res36k.details.status, "completed");
    const text36k = res36k.content.map(b => b.text ?? "").join("\n");
    assert.ok(text36k.includes("HEAD_MARKER"), "36KB node output must retain HEAD_MARKER without 16KB tail chop");
    assert.ok(text36k.includes("TAIL_MARKER"), "36KB node output must retain TAIL_MARKER");
    assert.doesNotMatch(text36k, /\[Output preview: showing the final/, "36KB settled node output must not show 16KB preview banner");
    assert.doesNotMatch(text36k, /Full output saved to:/, "36KB settled node output fits within 42KB cap without spilling");
    // 2. 96,000 bytes: exceeds 88KB (22K-token) cap -> triggers 0o600 Evidence spill file with BOTH HEAD_MARKER and TAIL_MARKER
    const res96k = await adapter.execute(
      "node-96k",
      { interpreter: "node", code: 'process.stdout.write("HEAD_MARKER\\n" + "y".repeat(95950) + "\\nTAIL_MARKER\\n");' },
      undefined,
      undefined,
      { cwd: session.root },
    );
    assert.ok(!res96k.isError);
    assert.equal(res96k.details.status, "completed");
    const text96k = res96k.content.map(b => b.text ?? "").join("\n");
    assert.ok(text96k.includes("HEAD_MARKER"), "96KB node output must retain HEAD_MARKER");
    assert.ok(text96k.includes("TAIL_MARKER"), "96KB node output must retain TAIL_MARKER");
    const spillMatch = /Full output saved to: (\S+)/.exec(text96k);
    assert.ok(spillMatch, "96KB node output must write a codemode Evidence spill file");
    const spillPath = spillMatch[1];
    assert.equal(statSync(spillPath).mode & 0o777, 0o600, "spill file must be 0o600");
    const spilled = readFileSync(spillPath, "utf8");
    assert.ok(spilled.includes("HEAD_MARKER") && spilled.includes("TAIL_MARKER"));
    unlinkSync(spillPath);

    // 3. 150,000 bytes: hydrates from logPath so HEAD_MARKER + TAIL_MARKER still survive!
    const res150k = await adapter.execute(
      "node-150k",
      { interpreter: "node", code: 'process.stdout.write("HEAD_MARKER\\n" + "z".repeat(149950) + "\\nTAIL_MARKER\\n");' },
      undefined,
      undefined,
      { cwd: session.root },
    );
    assert.ok(!res150k.isError);
    assert.equal(res150k.details.status, "completed");
    const text150k = res150k.content.map(b => b.text ?? "").join("\n");
    assert.ok(text150k.includes("HEAD_MARKER"), "150KB node output must hydrate full log and preserve HEAD_MARKER");
    assert.ok(text150k.includes("TAIL_MARKER"), "150KB node output must preserve TAIL_MARKER");
    const spill150 = /Full output saved to: (\S+)/.exec(text150k);
    assert.ok(spill150);
    unlinkSync(spill150[1]);
  } finally {
    await session.dispose();
  }
});

test("CODEMODE_PRELUDE injects s1.rank and survey.{code,corpus} with zero newlines and reachesTools awareness", async () => {
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false);
  assert.equal(CODEMODE_PRELUDE.includes("\r"), false);

  const classifyCalls = [];
  const fakeModels = {
    async getModelOfType(_type, provider, id) { return { provider, id }; },
    async classify(_model, ctx) {
      classifyCalls.push(ctx);
      const answers = {};
      for (const [qKey] of Object.entries(ctx.questions)) {
        const idxKey = qKey.replace(/^q_/, "item_");
        const val = String(ctx.state[idxKey] ?? "");
        const score = val.includes("ALPHA_TOP") ? 0.97 : val.includes("BETA_MID") ? 0.62 : 0.11;
        answers[qKey] = { type: "bool", probability: score };
      }
      return { stopReason: "stop", answers };
    },
  };
  const grepCalls = [];
  const findCalls = [];
  const fakeTools = {
    async grep(args) {
      grepCalls.push(args);
      return { status: "ok", matches: [{ path: `extensions/websift/src/${args.target}.ts`, line: 10 }] };
    },
    async find(args) {
      findCalls.push(args);
      if (args.scope === "docs") {
        return { status: "ok", entries: ["docs/a.md", "docs/b.txt"] };
      }
      return { status: "ok", entries: ["extensions/websift/tests/foo.test.mjs", "extensions/shell/other.test.mjs"] };
    },
    async read({ path }) {
      if (path.startsWith("docs/a.md")) {
        return { status: "ok", text: Array.from({ length: 70 }, (_, i) => i === 5 ? "ALPHA_TOP key architecture note" : `line ${i + 1}`).join("\n") };
      }
      if (path.startsWith("docs/b.txt")) {
        return { status: "ok", text: "BETA_MID secondary note\nmore text" };
      }
      return { status: "error", error: "not found" };
    },
    async ls() { return { status: "ok", entries: [] }; },
  };

  const prevS1 = globalThis.s1;
  const prevFs = globalThis.fs;
  const prevSurvey = globalThis.survey;
  const prevModels = globalThis.models;
  const prevTools = globalThis.tools;
  try {
    delete globalThis.s1;
    delete globalThis.fs;
    delete globalThis.survey;
    globalThis.models = fakeModels;
    globalThis.tools = fakeTools;
    new Function(CODEMODE_PRELUDE)();

    assert.equal(typeof globalThis.s1.rank, "function");
    assert.equal(typeof globalThis.survey.code, "function");
    assert.equal(typeof globalThis.survey.corpus, "function");

    // 1. s1.rank over 26 items batches into 2 calls (24 + 2) and sorts descending with original index
    const items = Array.from({ length: 26 }, (_, i) => i === 25 ? "ALPHA_TOP last" : i === 3 ? "BETA_MID fourth" : `noise_${i}`);
    const ranked = await globalThis.s1.rank(items, "Rank architectural importance");
    assert.equal(classifyCalls.length, 2, "26 items must batch into 2 calls (24 + 2)");
    assert.equal(ranked.length, 26);
    assert.deepEqual(ranked[0], { item: "ALPHA_TOP last", score: 0.97, index: 25 });
    assert.deepEqual(ranked[1], { item: "BETA_MID fourth", score: 0.62, index: 3 });

    // 2. survey.code runs parallel grep + sibling test discovery
    const codeSurvey = await globalThis.survey.code(["foo", "bar"]);
    assert.equal(grepCalls.length, 2);
    assert.deepEqual(grepCalls[0].focus, ["callers", "callees", "implementations", "documentation"]);
    assert.equal(codeSurvey.targets.length, 2);
    assert.deepEqual(codeSurvey.siblingTests, ["extensions/websift/tests/foo.test.mjs"]);

    // 3. survey.corpus finds docs, chunks ~60-line windows, and ranks via s1.rank
    classifyCalls.length = 0;
    const corpusSurvey = await globalThis.survey.corpus("docs", "Find architecture notes", { topK: 2 });
    assert.equal(corpusSurvey.length, 2);
    assert.equal(corpusSurvey[0].path, "docs/a.md");
    assert.equal(corpusSurvey[0].range, "docs/a.md:1..60");
    assert.equal(corpusSurvey[0].score, 0.97);
    assert.match(corpusSurvey[0].excerpt, /ALPHA_TOP/);
    assert.equal(corpusSurvey[1].path, "docs/b.txt");
    assert.equal(corpusSurvey[1].range, "docs/b.txt:1..2");
    assert.equal(corpusSurvey[1].score, 0.62);

    // 4. reachesTools injects prelude when survey.{code,corpus} is referenced
    let seenCode = "";
    const adapter = createCodemodeAdapter(nativeDefinition({ reachesTools: inp => { seenCode = inp.code; return ["grep", "find"]; } }), {});
    assert.deepEqual(adapter.reachesTools({ code: 'return await survey.code("foo");' }), ["grep", "find"]);
    assert.ok(seenCode.includes("tools.grep"), "reachesTools must expand survey.code prelude");
  } finally {
    if (prevS1 === undefined) delete globalThis.s1; else globalThis.s1 = prevS1;
    if (prevFs === undefined) delete globalThis.fs; else globalThis.fs = prevFs;
    if (prevSurvey === undefined) delete globalThis.survey; else globalThis.survey = prevSurvey;
    if (prevModels === undefined) delete globalThis.models; else globalThis.models = prevModels;
    if (prevTools === undefined) delete globalThis.tools; else globalThis.tools = prevTools;
  }
});

test("Stage 8F / V5: QuickJS defaults to 64,000 internal / 10,500 (42KB) Evidence output without // @options:, preserves 1:1 cm-N error lines, and sets details.truncated on cap", async () => {
  // F2 / V5.10: interpreter description advertises 10,500 tokens (~42,000 bytes).
  const descAdapter = createCodemodeAdapter(nativeDefinition(), cellSession());
  assert.match(descAdapter.parameters.properties.interpreter.description, /<=10,500 tokens \(~42,000 bytes\)/);

  // F3: enforceCodemodeOutputCap sets details.truncated = true alongside structuredContent.truncated.
  const big = "X".repeat(CODEMODE_MAX_OUTPUT_BYTES + 4096);
  const capped = enforceCodemodeOutputCap({
    content: [{ type: "text", text: big }],
    details: { existing: 1 },
    structuredContent: { output: big },
  });
  assert.equal(capped.details.truncated, true);
  assert.equal(capped.details.existing, 1);
  assert.equal(capped.structuredContent.truncated, true);
  // 1. Portable QuickJS source contract: without // @options:, prepareQuickJsSource injects 64,000-token line-1 options
  //    with lineOffset=1; with existing // @options:, it clamps/fills on line 1 with lineOffset=0.
  const plainPrep = prepareQuickJsSource('const a = 1;\nthrow new Error("boom");');
  assert.equal(plainPrep.lineOffset, 1);
  assert.equal(plainPrep.code.split("\n")[0], `// @options: {"max_output_tokens":${CODEMODE_QUICKJS_INTERNAL_MAX_TOKENS}}`);
  const existingOptsPrep = prepareQuickJsSource('// @options: {"timeout_ms": 15000}\nconst a = 1;');
  assert.equal(existingOptsPrep.lineOffset, 0);
  assert.match(existingOptsPrep.code.split("\n")[0], /"max_output_tokens":64000/);
  const smallOptsPrep = prepareQuickJsSource('// @options: {"max_output_tokens": 2000}\nconst a = 1;');
  assert.equal(smallOptsPrep.lineOffset, 0);
  assert.match(smallOptsPrep.code.split("\n")[0], /"max_output_tokens":\s*2000/);
  // 2. Real QuickJS WASM sandbox end-to-end when installed global @earendil-works/pi-coding-agent exports createCodemodeExtension.
  const { existsSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const globalPiIndex = join(dirname(dirname(process.execPath)), "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  const piSdk = existsSync(globalPiIndex) ? await import(pathToFileURL(globalPiIndex).href) : await import("@earendil-works/pi-coding-agent");
  if (typeof piSdk.createCodemodeExtension === "function") {
    const stubPi = { on() {}, appendEntry() {}, registerTool() {}, registerMessageRenderer() {}, getAllTools: () => [], getActiveTools: () => [], getPendingNamespaces: () => [] };
    const realNative = captureNativeCodemode(stubPi, piSdk.createCodemodeExtension());
    const cells = new Map();
    const session = cellSession(cells);
    const adapter = createCodemodeAdapter(realNative, session);
    const sess8f = `test-session-8f-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const realCtx = {
      ...adapterCtx(),
      tools: [],
      sessionManager: { getBranch: () => [], getSessionId: () => sess8f },
      modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
    };

    // 2a. Without // @options:, ~52KB (~13,000 tokens > old 10,000 QuickJS default, <= 64,000 internal cap) stays UNTRUNCATED when JEITO_CODEMODE_MAX_BYTES=64000!
    const prevCap = process.env.JEITO_CODEMODE_MAX_BYTES;
    process.env.JEITO_CODEMODE_MAX_BYTES = "64000";
    try {
      const payload52k = "A".repeat(52_000);
      const ok13k = await adapter.execute("r13k", { code: `text("A".repeat(52000));` }, undefined, undefined, realCtx);
      assert.notEqual(ok13k.isError, true);
      const okText = ok13k.content.map(b => b.text ?? "").join("\n");
      assert.doesNotMatch(okText, /Warning: truncated output/);
      assert.ok(okText.includes(payload52k), "13K-token output must not be truncated at QuickJS's old 10K default");
      assert.equal(ok13k.details.cellId, "cm-1");
    } finally {
      if (prevCap === undefined) delete process.env.JEITO_CODEMODE_MAX_BYTES;
      else process.env.JEITO_CODEMODE_MAX_BYTES = prevCap;
    }

    // 2b. Without // @options:, a runtime error on user line 3 reports codemode.js:3, highlights > 3:, and // @patch cm-2 REPLACE 3: fixes it!
    const buggy = ["const a = 1;", "const b = 2;", "text(nope_missing_var);", "text(a + b);"].join("\n");
    const failed = await adapter.execute("rfail", { code: buggy }, undefined, undefined, realCtx);
    assert.equal(failed.isError, true);
    const failText = failed.content.map(b => b.text ?? "").join("\n");
    assert.match(failText, /codemode\.js:3\b/, `stack trace must map back to user line 3:\n${failText}`);
    assert.match(failText, /> 3: text\(nope_missing_var\);/, `excerpt must highlight line 3:\n${failText}`);
    assert.match(failText, /\/\/ @patch cm-2\nREPLACE 3:/);
    assert.equal(cells.get("cm-2"), buggy, "cm-2 stores original un-injected user code");

    const repaired = await adapter.execute(
      "rfix",
      { code: "// @patch cm-2\nREPLACE 3:\n+text(a + b + 39);" },
      undefined,
      undefined,
      realCtx,
    );
    assert.notEqual(repaired.isError, true);
    assert.equal(repaired.details.cellId, "cm-3");
    const fixedText = repaired.content.map(b => b.text ?? "").join("\n");
    assert.match(fixedText, /\b42\b/);
    assert.match(fixedText, /\b3\b/);
    assert.match(fixedText, /\[cm-3(?:#[0-9A-Fa-f]+)?[^\]]*patched[^\]]*\]/);
    assert.equal(fixedText.includes("[cell: cm-3]"), false, "must not emit duplicate [cell: cm-3] tag");
  }
  assert.equal(CODEMODE_MAX_OUTPUT_TOKENS, 10_500);
  assert.equal(CODEMODE_MAX_OUTPUT_BYTES, 42_000);
  assert.equal(CODEMODE_QUICKJS_INTERNAL_MAX_TOKENS, 64_000);
});

test("V5 Lane 1: transpileCodemodeRawLiterals handles objects, arrays, template ${}, comments, strings, regexes, division, Rust # counts, and 1:1 line parity", () => {
  // 1. Single-line and multiline raw literals inside objects, arrays, and calls
  const basic = [
    "const obj = {",
    "  single: r'''hello \\n \\t `world` ${notInterp}''',",
    "  multi: r'''",
    "    indented line 1",
    "      indented line 2",
    "  ''',",
    "  dq: r\"\"\"contains ''' quotes\"\"\",",
    "  rust1: r#'''has ''' inside'''#,",
    "  rust2: r##\"\"\"has \"\"\"# and \"\"\" inside\"\"\"##,",
    "  arr: [r'''a''', r\"\"\"b\"\"\"],",
    "};",
  ].join("\n");
  const transpiled = transpileCodemodeRawLiterals(basic);
  assert.equal(transpiled.split("\n").length, basic.split("\n").length, "must preserve exact 1:1 line count");
  const evaluated = new Function(`${transpiled}\nreturn obj;`)();
  assert.equal(evaluated.single, "hello \\n \\t `world` ${notInterp}");
  assert.equal(evaluated.multi, "    indented line 1\n      indented line 2", "must trim delimiter newlines without auto-dedenting interior lines");
  assert.equal(evaluated.dq, "contains ''' quotes");
  assert.equal(evaluated.rust1, "has ''' inside");
  assert.equal(evaluated.rust2, 'has """# and """ inside');
  assert.deepEqual(evaluated.arr, ["a", "b"]);

  // 2. Template literals: literal text untouched, ${...} (including nested objects & nested templates) transpiled!
  const tplSrc = "const t = `keep r'''raw''' and ${r'''eval1''' + ({ k: r\"\"\"val\"\"\" }).k + ` inner ${r#'''deep ''' end'''#}`} tail r\"\"\"raw2\"\"\"`;";
  const tplOut = transpileCodemodeRawLiterals(tplSrc);
  assert.equal(tplOut.split("\n").length, 1);
  const tplVal = new Function(`${tplOut}\nreturn t;`)();
  assert.equal(tplVal, "keep r'''raw''' and eval1val inner deep ''' end tail r\"\"\"raw2\"\"\"");

  // 3. Untouched inside line comments, block comments, single/double strings, and regexes (including char classes!)
  const ignored = [
    "// r'''line comment'''",
    "/* r'''block comment''' */",
    "const s1 = 'r\"\"\"single quoted\"\"\"';",
    'const s2 = "r\'\'\'double quoted\'\'\'";',
    "const re1 = /r'''regex'''/g;",
    "const re2 = /[a/b]r'''charclass'''/;",
    "if (true) /r'''after-if'''/.test('x');",
    "if (true) { 1; } /r'''after-block'''/.test('x');",
  ].join("\n");
  assert.equal(transpileCodemodeRawLiterals(ignored), ignored);

  // 4. Division vs regex disambiguation: divisions on same line must NOT swallow r'''...'''!
  const divSrc = "const a = 10, b = 2, c = 4, d = 2;\nconst v = (a + b) / c + d / 2;\nconst s = r'''alive''';\nconst m = ({ x: 1 } / 2);";
  const divOut = transpileCodemodeRawLiterals(divSrc);
  assert.equal(divOut.split("\n").length, divSrc.split("\n").length);
  assert.equal(new Function(`${divOut}\nreturn s;`)(), "alive");

  // 5. Delimiter newline trimming edge cases: at most ONE leading & ONE trailing, closing on same line, empty multiline, CRLF, U+2028/U+2029
  const edgeSrc = [
    "const a = r'''\n\n  keep blank\n\n''';",
    "const b = r'''\n  same-line-close''';",
    "const c = r'''\n    ''';",
    "const d = r'''\r\n  crlf\r\n  ''';",
    `const e = r'''line\u2028sep\u2029end''';`,
  ].join("\n");
  const edgeOut = transpileCodemodeRawLiterals(edgeSrc);
  assert.ok(!edgeOut.includes("\u2028") && !edgeOut.includes("\u2029"), "must escape U+2028 and U+2029");
  const edges = new Function(`${edgeOut}\nreturn { a, b, c, d, e };`)();
  assert.equal(edges.a, "\n  keep blank\n");
  assert.equal(edges.b, "  same-line-close");
  assert.equal(edges.c, "");
  assert.equal(edges.d, "  crlf");
  assert.equal(edges.e, "line\u2028sep\u2029end");

  // 6. K=0 emits no block comment; K>0 emits /*\n...*/ with exact K newlines
  assert.equal(transpileCodemodeRawLiterals("r'''hi'''"), '"hi"');
  assert.equal(transpileCodemodeRawLiterals("r'''\nhi\n'''"), '"hi"/*\n\n*/');

  // 7. Unterminated raw literal throws SyntaxError with exact 1-based start line
  assert.throws(
    () => transpileCodemodeRawLiterals("const x = 1;\nconst y = 2;\nconst z = r'''\nunterminated"),
    err => err instanceof SyntaxError && /Unterminated raw literal opened at line 3/.test(err.message),
  );
});

test("V5 Lane 1: raw literals execute 1:1 in real QuickJS, node (transpiled + TS), and python3 (native passthrough); unterminated saves cm-N cell", async t => {
  const work = mkdtempSync(join(tmpdir(), "jeito-lane1-exec-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Fake LeanCTX runtime isn't needed for mode:'raw' in ShellSession!
  const session = new ShellSession({}, { root: work, binary: "/bin/sh" });
  t.after(() => session.dispose());

  const adapter = createCodemodeAdapter(nativeDefinition(), session);
  const ctx = { ...adapterCtx(), cwd: work };

  // 1. interpreter: "node" transpiles r'''...''' AND strips TypeScript!
  const nodeScript = [
    "const label: string = r'''",
    "  hello 'raw' \\n world",
    "''';",
    "console.log(JSON.stringify({ label }));",
  ].join("\n");
  const nodeRes = await adapter.execute("n1", { code: nodeScript, interpreter: "node" }, undefined, undefined, ctx);
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map(b => b.text).join("\n"));
  const nodeParsed = JSON.parse(nodeRes.structuredContent.output.trim());
  assert.equal(nodeParsed.label, "  hello 'raw' \\n world");

  // 2. interpreter: "python3" MUST NOT transpile r'''...''' (Python natively owns raw triple-quoted strings!)
  const pyScript = [
    "import json",
    "s = r'''line1\\nliteral'''",
    "print(json.dumps({'s': s}))",
  ].join("\n");
  const pyRes = await adapter.execute("p1", { code: pyScript, interpreter: "python3" }, undefined, undefined, ctx);
  assert.notEqual(pyRes.isError, true, pyRes.content.map(b => b.text).join("\n"));
  const pyParsed = JSON.parse(pyRes.structuredContent.output.trim());
  assert.equal(pyParsed.s, "line1\\nliteral");

  // 3. Unterminated r''' in QuickJS throws enriched SyntaxError and saves original raw userCode in cm-3 (after cm-1 node + cm-2 python3)!
  const broken = "const a = 1;\nconst b = r'''\nstill open";
  await assert.rejects(
    adapter.execute("qbad", { code: broken }, undefined, undefined, ctx),
    err => /Unterminated raw literal opened at line 2/.test(err.message)
      && /> 2: const b = r'''/.test(err.message)
      && /\/\/ @patch cm-3/.test(err.message),
  );
  assert.equal(session.getCodemodeCell("cm-3"), broken, "cm-3 must retain original userCode with r'''");
  // 4. reachesTools handles r'''...''' cleanly and adds __jeito_rt for fs.readLines / fs.readJsonl
  let reachedProbe = "";
  const rtAdapter = createCodemodeAdapter(nativeDefinition({
    reachesTools(inp) { reachedProbe = inp.code; return ["read"]; },
  }), session);
  const toolsList = rtAdapter.reachesTools({ code: "const p = r'''foo.jsonl'''; await fs.readJsonl(p);" });
  assert.ok(toolsList.includes("__jeito_rt"), "fs.readJsonl must include __jeito_rt in reachesTools");
  assert.ok(reachedProbe.includes('"foo.jsonl"'), "reachesTools must transpile r'''...''' before calling native reachesTools");

  // 5. Real QuickJS WASM 1:1 line-number parity across multiline r'''...'''
  const { existsSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const globalPiIndex = join(dirname(dirname(process.execPath)), "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  const piSdk = existsSync(globalPiIndex) ? await import(pathToFileURL(globalPiIndex).href) : await import("@earendil-works/pi-coding-agent");
  if (typeof piSdk.createCodemodeExtension === "function") {
    const stubPi = { on() {}, appendEntry() {}, registerTool() {}, registerMessageRenderer() {}, getAllTools: () => [], getActiveTools: () => [], getPendingNamespaces: () => [] };
    const realNative = captureNativeCodemode(stubPi, piSdk.createCodemodeExtension());
    const qCells = new Map();
    const qAdapter = createCodemodeAdapter(realNative, cellSession(qCells));
    const sessLane1 = `test-session-lane1-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const realCtx = {
      ...adapterCtx(),
      tools: [],
      sessionManager: { getBranch: () => [], getSessionId: () => sessLane1 },
      modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
    };
    const rawAndBoom = [
      "const raw: string = r'''",
      "  first line",
      "  second line",
      "''';",
      "text(raw);",
      "text(missing_var_on_line_6);",
    ].join("\n");
    const res = await qAdapter.execute("q1to1", { code: rawAndBoom }, undefined, undefined, realCtx);
    assert.equal(res.isError, true);
    const txt = res.content.map(b => b.text ?? "").join("\n");
    assert.match(txt, /codemode\.js:6\b/, `multiline r''' must preserve exact line 6:\n${txt}`);
    assert.match(txt, /> 6: text\(missing_var_on_line_6\);/);
    assert.equal(qCells.get("cm-1"), rawAndBoom);
  }
});

test("V5 Lane 1: fs.readLines & fs.readJsonl stream safely, filter, slice, and block escapes/secrets", async t => {
  const work = mkdtempSync(join(tmpdir(), "jeito-lane1-fs-"));
  const outside = mkdtempSync(join(tmpdir(), "jeito-lane1-outside-"));
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  writeFileSync(join(outside, "secret-outside.txt"), "top secret\n");
  writeFileSync(join(work, "app.log"), ["INFO boot", "WARN slow", "ERROR db down", "INFO retry", "ERROR timeout"].join("\n") + "\n");
  writeFileSync(join(work, "events.jsonl"), [
    JSON.stringify({ id: 1, level: "info", msg: "start" }),
    "",
    "{bad json line",
    JSON.stringify({ id: 2, level: "error", msg: "boom" }),
    JSON.stringify({ id: 3, level: "error", msg: "crash" }),
  ].join("\n") + "\n");
  writeFileSync(join(work, ".env"), "API_KEY=supersecret\n");
  writeFileSync(join(work, "auth.json"), '{"token":"secret"}\n');
  writeFileSync(join(work, "server.key"), "PRIVATE KEY\n");
  symlinkSync(join(outside, "secret-outside.txt"), join(work, "escape-link.txt"));

  registerShellBridgeOps();
  const bridge = getCodemodeBridge();
  const ctx = { cwd: work };

  // Wire prelude globalThis.fs against real host bridge
  const prevTools = globalThis.tools;
  const prevFs = globalThis.fs;
  try {
    delete globalThis.fs;
    globalThis.tools = {
      async __jeito_rt({ op, args }) {
        const fn = bridge.get(op);
        assert.equal(typeof fn, "function", `missing bridge op ${op}`);
        return await fn(args, ctx);
      },
      async read() { return { status: "success", text: "" }; },
      async ls() { return { entries: [] }; },
    };
    new Function(CODEMODE_PRELUDE)();

    // 1. fs.readLines: full, sliced, pattern regex
    const allLines = await globalThis.fs.readLines("app.log");
    assert.equal(allLines.totalLines, 5);
    assert.equal(allLines.complete, true);
    assert.equal(allLines.lines.length, 5);
    assert.deepEqual(allLines.lines[0], { line: 1, text: "INFO boot" });

    const sliced = await globalThis.fs.readLines("app.log", { start: 2, limit: 2 });
    assert.equal(sliced.totalLines, 5);
    assert.equal(sliced.complete, false);
    assert.deepEqual(sliced.lines, [{ line: 2, text: "WARN slow" }, { line: 3, text: "ERROR db down" }]);

    const filtered = await globalThis.fs.readLines("app.log", { pattern: "^ERROR" });
    assert.equal(filtered.totalLines, 5);
    assert.equal(filtered.complete, true);
    assert.deepEqual(filtered.lines, [{ line: 3, text: "ERROR db down" }, { line: 5, text: "ERROR timeout" }]);

    // 2. fs.readJsonl: parses valid rows, skips blanks, counts parseErrors, pre-filters grep
    const allJsonl = await globalThis.fs.readJsonl("events.jsonl");
    assert.equal(allJsonl.totalLines, 5);
    assert.equal(allJsonl.parseErrors, 1);
    assert.equal(allJsonl.complete, true);
    assert.deepEqual(allJsonl.rows, [
      { line: 1, data: { id: 1, level: "info", msg: "start" } },
      { line: 4, data: { id: 2, level: "error", msg: "boom" } },
      { line: 5, data: { id: 3, level: "error", msg: "crash" } },
    ]);

    const grepJsonl = await globalThis.fs.readJsonl("events.jsonl", { grep: '"level":"error"', limit: 1 });
    assert.equal(grepJsonl.totalLines, 5);
    assert.equal(grepJsonl.parseErrors, 0, "pre-filtering skips malformed lines that do not match grep");
    assert.equal(grepJsonl.complete, false);
    assert.deepEqual(grepJsonl.rows, [{ line: 4, data: { id: 2, level: "error", msg: "boom" } }]);

    // 3. Security guards: secrets (direct and via external symlink) are strictly refused, while non-secret external files are readable!
    writeFileSync(join(outside, ".env"), "OUTSIDE_SECRET=1\n");
    symlinkSync(join(outside, ".env"), join(work, "sneaky-env-link.txt"));
    await assert.rejects(globalThis.fs.readLines(".env"), /secret|credential/i);
    await assert.rejects(globalThis.fs.readJsonl("auth.json"), /secret|credential/i);
    await assert.rejects(globalThis.fs.readLines("server.key"), /secret|credential/i);
    await assert.rejects(globalThis.fs.readLines("sneaky-env-link.txt"), /secret|credential/i);
    const extDirect = await globalThis.fs.readLines(join(outside, "secret-outside.txt"));
    assert.equal(extDirect.lines[0].text, "top secret");
    const extLink = await globalThis.fs.readLines("escape-link.txt");
    assert.equal(extLink.lines[0].text, "top secret");
  } finally {
    if (prevFs === undefined) delete globalThis.fs; else globalThis.fs = prevFs;
    if (prevTools === undefined) delete globalThis.tools; else globalThis.tools = prevTools;
  }
});

test("V5 Lane 1: tx.transaction t.edit accepts structured single-file & multi-file edits and rolls back all captured files", async t => {
  const work = mkdtempSync(join(tmpdir(), "jeito-lane1-tx-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(work, "b.ts"), "export const b = 2;\n");

  registerShellBridgeOps();
  const bridge = getCodemodeBridge();
  const ctx = { cwd: work };
  const editPayloads = [];

  const prevTools = globalThis.tools;
  const prevTx = globalThis.tx;
  try {
    delete globalThis.tx;
    globalThis.tools = {
      async __jeito_rt({ op, args }) {
        return await bridge.get(op)(args, ctx);
      },
      async edit(payload) {
        editPayloads.push(payload);
        // Simulate mutating every file mentioned in payload.input
        for (const m of String(payload.input).matchAll(/^\[([^\]#\r\n]+)#[^\]]+\]/gm)) {
          writeFileSync(join(work, m[1].trim()), "// mutated\n");
        }
        return { status: "success" };
      },
      async write() { return { status: "success" }; },
      async read() { return { status: "success" }; },
    };
    new Function(CODEMODE_PRELUDE)();

    // Multi-file structured edit inside tx.transaction that throws -> BOTH a.ts and b.ts must roll back!
    await assert.rejects(
      globalThis.tx.transaction(async (tx) => {
        await tx.edit({
          edits: [
            { file: "a.ts", hash: "11111111", replace: [[1, "export const a = 10;"]] },
            { file: "b.ts", hash: "22222222", replace: [[1, "export const b = 20;"]] },
          ],
        });
        assert.equal(readFileSync(join(work, "a.ts"), "utf8"), "// mutated\n");
        assert.equal(readFileSync(join(work, "b.ts"), "utf8"), "// mutated\n");
        throw new Error("abort tx");
      }),
      /abort tx/,
    );
    assert.equal(editPayloads.length, 1);
    assert.match(editPayloads[0].input, /\[a\.ts#11111111\]\nREPLACE 1:\n\+export const a = 10;\n\[b\.ts#22222222\]\nREPLACE 1:\n\+export const b = 20;/);
    assert.equal(readFileSync(join(work, "a.ts"), "utf8"), "export const a = 1;\n", "a.ts must roll back");
    assert.equal(readFileSync(join(work, "b.ts"), "utf8"), "export const b = 2;\n", "b.ts must roll back");
  } finally {
    if (prevTx === undefined) delete globalThis.tx; else globalThis.tx = prevTx;
    if (prevTools === undefined) delete globalThis.tools; else globalThis.tools = prevTools;
  }
});

test("V5 Lane 1: codemode-patch accepts bare rows, optional DELETE:, and buildFailureFooter lists <=45 lines when errorLine is missing", () => {
  const saved = ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;"].join("\n");
  const cells = new Map([["cm-1", saved]]);
  const patched = expandCodemodePatch(
    [
      "// @patch cm-1",
      "REPLACE 2:",
      "const b = 20;",
      "",
      "const b2 = 21;",
      "",
      "INSERT AFTER 3:",
      "const c2 = 31;",
      "DELETE 4:",
    ].join("\n"),
    id => cells.get(id),
  );
  assert.equal(patched, ["const a = 1;", "const b = 20;", "", "const b2 = 21;", "const c = 3;", "const c2 = 31;"].join("\n"));

  // No errorLine + <=45 lines -> includes compact numbered source listing!
  const footerSmall = buildFailureFooter("cm-1", saved, "Script timed out without stack frame");
  assert.match(footerSmall, /  1: const a = 1;\n  2: const b = 2;\n  3: const c = 3;\n  4: const d = 4;/);

  // No errorLine + >45 lines -> omits full listing
  const big = Array.from({ length: 50 }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n");
  const footerBig = buildFailureFooter("cm-2", big, "Script timed out without stack frame");
  assert.doesNotMatch(footerBig, /  50: const v50 = 50;/);
});

test("V5 Lane 1: ShellSession prepends .venv/bin & node_modules/.bin to PATH, bash description is confident, and snapshotAuthority bridge enriches non-zero bash failures", async t => {
  const work = mkdtempSync(join(tmpdir(), "jeito-lane1-path-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(join(work, ".venv", "bin"), { recursive: true });
  mkdirSync(join(work, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(work, ".venv", "bin", "lane1-venv-probe"), "#!/bin/sh\necho VENV_OK\n");
  writeFileSync(join(work, "node_modules", ".bin", "lane1-nm-probe"), "#!/bin/sh\necho NM_OK\n");
  chmodSync(join(work, ".venv", "bin", "lane1-venv-probe"), 0o755);
  chmodSync(join(work, "node_modules", ".bin", "lane1-nm-probe"), 0o755);

  const session = new ShellSession({}, { root: work, binary: "/bin/sh" });
  t.after(() => session.dispose());

  const res = await session.executeBash({ command: "lane1-venv-probe && lane1-nm-probe", mode: "raw" }, undefined, { cwd: work });
  assert.equal(res.structuredContent.isError, false);
  assert.match(res.structuredContent.output, /VENV_OK/);
  assert.match(res.structuredContent.output, /NM_OK/);

  // Verify bash description states mode:"auto" preserves <=12 KB and compiler/test failures verbatim
  const registered = new Map();
  jeitoShell({
    registerTool(def) { registered.set(def.name, def); },
    on() {},
    registerEntryRenderer() {},
  });
  const bashDef = registered.get("bash");
  assert.match(bashDef.description, /mode:\s*"auto"/);
  assert.match(bashDef.description, /<=12 KB/);
  assert.match(bashDef.description, /compiler\/test failures verbatim/i);
  assert.doesNotMatch(bashDef.description, /capture-capped/);

  // Verify bash Error-to-Hash Bridge via Symbol.for("pi.agent.jeito.snapshotAuthority.v1")
  const sym = Symbol.for("pi.agent.jeito.snapshotAuthority.v1");
  const prevBridge = globalThis[sym];
  try {
    globalThis[sym] = {
      extractAndRecordFailureContext(output) {
        if (!output.includes("src/broken.ts:3")) return undefined;
        return {
          text: "[failure-context]\n[src/broken.ts#ABCDEF12]\n3:throw new Error('x');",
          seen: [{ path: "src/broken.ts", canonicalPath: join(work, "src/broken.ts"), tag: "ABCDEF12", digest: "ABCDEF12".repeat(8), intervals: [{ start: 1, end: 5 }] }],
          failureContext: [{ path: "src/broken.ts", hash: "ABCDEF12", line: 3, excerpt: "3:throw new Error('x');" }],
        };
      },
    };
    const failRes = await session.executeBash({ command: "echo 'src/broken.ts:3: error TS2322' >&2; exit 1", mode: "raw" }, undefined, { cwd: work });
    assert.equal(failRes.isError, true);
    assert.match(failRes.content[0].text, /\[failure-context\]/);
    assert.match(failRes.content[0].text, /\[src\/broken\.ts#ABCDEF12\]/);
    assert.match(failRes.structuredContent.output, /\[failure-context\]/);
    assert.match(failRes.structuredContent.output, /\[src\/broken\.ts#ABCDEF12\]/);
    assert.equal(failRes.details.seen.length, 1);
    assert.equal(failRes.structuredContent.failureContext[0].hash, "ABCDEF12");
  } finally {
    if (prevBridge === undefined) delete globalThis[sym]; else globalThis[sym] = prevBridge;
  }
});

test("V5 Iteration 2 Fix 3 & Fix 7: CODEMODE_PRELUDE hides top-level text on batched read and CARDS_TEXTBOOK matches updated cards", async () => {
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const { CARDS_TEXTBOOK } = await import("./codemode-textbook.ts");

  // Fix 3: batched tools.read hides top-level r.text (non-enumerable) while keeping r.text readable & r.files[i].rawText working
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fakeTools = {
    async read() {
      return {
        ok: true,
        status: "success",
        complete: true,
        text: "[a.ts#11111111]\n1:const a = 1;\n\n[b.ts#22222222]\n1:const b = 2;",
        files: [
          { ok: true, path: "a.ts", status: "shown", hash: "11111111", text: "[a.ts#11111111]\n1:const a = 1;" },
          { ok: true, path: "b.ts", status: "shown", hash: "22222222", text: "[b.ts#22222222]\n1:const b = 2;" },
        ],
      };
    },
  };
  const fn = new AsyncFunction("tools", `${CODEMODE_PRELUDE}\nconst r = await tools.read({ paths: ["a.ts", "b.ts"] }); return { enumText: Object.prototype.propertyIsEnumerable.call(r, "text"), directText: r.text, json: JSON.stringify(r), raw0: r.files[0].rawText, ok0: r.files[0].ok };`);
  const res = await fn(fakeTools);
  assert.equal(res.enumText, false, "batched tools.read must mark top-level text non-enumerable");
  assert.match(res.directText, /\[a\.ts#11111111\]/, "r.text remains readable when accessed directly");
  const parsed = JSON.parse(res.json);
  assert.equal(Object.hasOwn(parsed, "text"), false, "JSON.stringify(r) must not duplicate concatenated top-level text");
  assert.equal(parsed.files.length, 2);
  assert.equal(res.raw0, "const a = 1;");
  assert.equal(res.ok0, true);

  // Fix 7: CARDS_TEXTBOOK checks
  assert.doesNotMatch(CARDS_TEXTBOOK, /spill\.put/, "CARDS_TEXTBOOK must not mention spill.put");
  assert.match(CARDS_TEXTBOOK, /auto-spill.*ev_xxx.*>32 KB.*42 KB/i);
  assert.match(CARDS_TEXTBOOK, /spill\.get\(/);
  assert.match(CARDS_TEXTBOOK, /spill\.slice\(/);
  assert.match(CARDS_TEXTBOOK, /spill\.search\(/);
  assert.match(CARDS_TEXTBOOK, /strips at most 1 immediate newline/i);
  assert.match(CARDS_TEXTBOOK, /never auto-dedenting/i);
  assert.match(CARDS_TEXTBOOK, /insertAfter:.*insertBefore:.*delete:/);
  assert.match(CARDS_TEXTBOOK, /tools\.bash\(\{\s*command:/);
  assert.doesNotMatch(CARDS_TEXTBOOK, /\bgraph\./, "textbook removes graph.* in favor of unified refs");
  assert.match(CARDS_TEXTBOOK, /refactor\.rename/);
  assert.match(CARDS_TEXTBOOK, /probe\.test/);
  assert.match(CARDS_TEXTBOOK, /probe\.promote/);
  assert.match(CARDS_TEXTBOOK, /read\("a\.ts:raw"\)\.rawText/);
  assert.match(CARDS_TEXTBOOK, /find\("\*\*\/\*\.md"\)[\s\S]*?entries:\s*string\[\]/);
  assert.match(CARDS_TEXTBOOK, /tools\.refs/);
  assert.match(CARDS_TEXTBOOK, /closureComplete/);
  assert.match(CARDS_TEXTBOOK, /exhaustiveLiteralZero/);
  assert.match(CARDS_TEXTBOOK, /page\.audit\(/);
  assert.match(CARDS_TEXTBOOK, /page\.styles\(/);
  assert.match(CARDS_TEXTBOOK, /s1\.rank/);
  assert.match(CARDS_TEXTBOOK, /find\("\*OrderSummary\*"\)[\s\S]{0,160}all\(\[read\(`\$\{hit\}::OrderSummary`\), refs\(`\$\{hit\}::OrderSummary`\)\]\)/);
  assert.doesNotMatch(CARDS_TEXTBOOK, /ego\.xray|probe\.matrix/);

  // Piece-2 unified-diff leading-space context line + empty-line "" context parity in expandCodemodePatch
  const unifiedSrc = ["async function run() {", "  const a = 1;", "", "  const b = 2;", "  return a + b;", "}"].join("\n");
  const unifiedPatched = expandCodemodePatch(
    [
      "// @patch _last",
      "REPLACE MATCH:",
      " async function run() {",
      "-  const a = 1;",
      "+  const a = 10;",
      "",
      "   const b = 2;",
      "",
      "REPLACE MATCH:",
      "-  return a + b;",
      "+  return a * b;",
      "",
      "",
    ].join("\n"),
    () => unifiedSrc,
  );
  assert.equal(unifiedPatched, ["async function run() {", "  const a = 10;", "", "  const b = 2;", "  return a * b;", "}"].join("\n"));

  // Inter-hunk blank separator between two bare -OLD/+NEW hunks must remain a separator (not merged into old/new)
  const bareTwoHunks = expandCodemodePatch(
    ["// @patch _last", "-  const a = 1;", "+  const a = 3;", "", "-  const b = 2;", "+  const b = 4;", ""].join("\n"),
    () => unifiedSrc,
  );
  assert.equal(bareTwoHunks, ["async function run() {", "  const a = 3;", "", "  const b = 4;", "  return a + b;", "}"].join("\n"));
});

test("V5 Iteration 8B: Fluent Pipe<T>, top-level verbs, batch, implicit 1-line return, and zero-newline cm-N parity", async () => {
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  assert.equal(CODEMODE_PRELUDE.includes("\r"), false, "CODEMODE_PRELUDE must have no CR");

  // 1. rewriteImplicitSingleLineReturn rewrites safe 1-line verb expressions with zero line shift
  assert.equal(rewriteImplicitSingleLineReturn('read("src/a.ts")'), 'return await (read("src/a.ts"));');
  assert.equal(rewriteImplicitSingleLineReturn('grep("foo").groupBy("path").sortBy("count", "desc").take(5);'), 'return await (grep("foo").groupBy("path").sortBy("count", "desc").take(5));');
  assert.equal(rewriteImplicitSingleLineReturn('// comment\nread("src/a.ts")'), '// comment\nreturn await (read("src/a.ts"));');
  assert.equal(rewriteImplicitSingleLineReturn('read("a.ts"); text("done")'), 'read("a.ts"); text("done")');
  assert.equal(rewriteImplicitSingleLineReturn('const r = await read("a.ts"); return r;'), 'const r = await read("a.ts"); return r;');
  assert.equal(rewriteImplicitSingleLineReturn('text(1)'), 'text(1)');
  assert.equal(injectCodemodePrelude('const x = 1;\n// trailing comment').split("\n").length, 2);

  // 2. Fluent Pipe<T> & top-level verbs in isolated AsyncFunction scope
  const readCalls = [];
  const fakeTools = {
    async read(args) {
      readCalls.push(args);
      return { ok: true, status: "success", path: args.path, hash: "1111AAAA", text: `[${args.path}#1111AAAA]\n1:export const x = 1;` };
    },
    async grep(args) {
      return {
        ok: true,
        status: "success",
        complete: true,
        textFilesComplete: true,
        totalMatches: 6,
        matches: [
          { path: "src/b.ts", line: 10, text: "foo b1" },
          { path: "src/a.ts", line: 2, text: "foo a1" },
          { path: "src/a.ts", line: 8, text: "foo a2" },
          { path: "src/a.ts", line: 15, text: "foo a3" },
          { path: "src/c.ts", line: 1, text: "foo c1" },
          { path: "src/b.ts", line: 22, text: "foo b2" },
        ],
      };
    },
    async find(args) { return { ok: true, entries: ["src/a.ts", "src/b.ts"], complete: true }; },
    async ls(args) { return { ok: true, entries: ["a.ts", "b.ts"], complete: true }; },
    async refs(args) { return { ok: true, target: args.target, callers: { items: [] } }; },
    async diff(args) { return { ok: true, source: args.source, scope: args.scope }; },
    async bash(args) { return { exitCode: 0, output: `ran:${args.command}` }; },
    async jobs(args) { return { jobs: [] }; },
    async __jeito_rt({ op, args }) { return { op, args }; },
  };
  const fakeModels = {
    async getModelOfType(_t, p, id) { return { provider: p, id }; },
    async classify(_m, ctx) {
      const answers = {};
      for (const k of Object.keys(ctx.questions)) {
        const item = String(ctx.state[k.replace(/^q_/, "item_")] ?? "");
        answers[k] = { type: "bool", probability: item.includes("src/a.ts") ? 0.95 : 0.1 };
      }
      return { stopReason: "stop", answers };
    },
  };

  const savedGlobals = {};
  const keys = ["read", "grep", "find", "ls", "refs", "diff", "sh", "batch", "s1", "verify", "git", "gh", "__jeito_emit"];
  for (const k of keys) { savedGlobals[k] = globalThis[k]; delete globalThis[k]; }
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  try {
    const script = injectCodemodePrelude([
      'const grouped = await grep("foo").groupBy("path").sortBy("count", "desc").take(2);',
      'const rawGrep = await grep("foo", "src/");',
      'const picked = await grep("foo").filter(m => m.line >= 10).pick("path", "line");',
      'const cnt = await grep("foo").count();',
      'const pipedReads = await grep("foo").groupBy("path").sortBy("count", "desc").take(2).read({ lines: "1..5" });',
      'const s1Filtered = await grep("foo").groupBy("path").s1Filter("is a.ts");',
      'const s1Ranked = await grep("foo").groupBy("path").s1Rank("is a.ts", 1);',
      'const batched = await batch({ f: find("*.ts", "src"), l: ls("src"), rf: refs("src/a.ts:x"), df: diff("HEAD", "src"), s1: sh("echo hi"), s2: sh.run("echo run") });',
      'const ta = await verify.testAudit(["tests/a.test.mjs"]);',
      'const fbf = await verify.failBeforeFix("npm test");',
      'return {',
      '  grouped,',
      '  grepLen: rawGrep.length,',
      '  grepMatchesLen: rawGrep.matches.length,',
      '  grepTotal: rawGrep.totalMatches,',
      '  grepComplete: rawGrep.complete,',
      '  grepTextComplete: rawGrep.textFilesComplete,',
      '  picked,',
      '  cnt,',
      '  pipedReadPaths: pipedReads.map(r => r.path),',
      '  s1FilteredKeys: s1Filtered.map(x => x.key),',
      '  s1RankedTop: s1Ranked[0].item.key,',
      '  batched,',
      '  ta,',
      '  fbf,',
      '  hasVerifyTestAudit: Object.hasOwn(verify, "testAudit"),',
      '  hasVerifyFailBeforeFix: Object.hasOwn(verify, "failBeforeFix"),',
      '};',
    ].join("\n"));
    const out = await new AsyncFunction("tools", "models", script)(fakeTools, fakeModels);
    assert.deepEqual(out.grouped.map(g => [g.key, g.count]), [["src/a.ts", 3], ["src/b.ts", 2]]);
    assert.equal(out.grepLen, 6);
    assert.equal(out.grepMatchesLen, 6);
    assert.equal(out.grepTotal, 6);
    assert.equal(out.grepComplete, true);
    assert.equal(out.grepTextComplete, true);
    assert.deepEqual(out.picked, [
      { path: "src/b.ts", line: 10 },
      { path: "src/a.ts", line: 15 },
      { path: "src/b.ts", line: 22 },
    ]);
    assert.equal(out.cnt, 6);
    assert.deepEqual(out.pipedReadPaths, ["src/a.ts", "src/b.ts"]);
    assert.equal(readCalls[0].lines, "1..5");
    assert.deepEqual(out.s1FilteredKeys, ["src/a.ts"]);
    assert.equal(out.s1RankedTop, "src/a.ts");
    assert.equal(out.batched.s1.output, "ran:echo hi");
    assert.equal(out.batched.s2.output, "ran:echo run");
    assert.equal(out.batched.rf.target, "src/a.ts:x");
    assert.equal(out.batched.df.source, "HEAD");
    assert.equal(out.batched.df.scope, "src");
    assert.deepEqual(out.ta, { op: "verify.testAudit", args: { paths: ["tests/a.test.mjs"] } });
    assert.deepEqual(out.fbf, { op: "verify.failBeforeFix", args: { command: "npm test" } });
    assert.equal(out.hasVerifyTestAudit, true);
    assert.equal(out.hasVerifyFailBeforeFix, true);
  } finally {
    for (const k of keys) {
      if (savedGlobals[k] === undefined) delete globalThis[k];
      else globalThis[k] = savedGlobals[k];
    }
  }
});

test("V5 Iteration 8B: __jeito_emit forwards images via image(), promotes ReadResult/multi-file maps to unescaped text with >12/>56KB guardrail, and preserves JSON.parse on plain JSON in real QuickJS", async () => {
  const { existsSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const globalPiIndex = join(dirname(dirname(process.execPath)), "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  const piSdk = existsSync(globalPiIndex) ? await import(pathToFileURL(globalPiIndex).href) : await import("@earendil-works/pi-coding-agent");
  if (typeof piSdk.createCodemodeExtension !== "function") return;

  // Valid 1x1 PNG base64
  const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const mockTools = [
    {
      name: "read",
      description: "mock read",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      outputSchema: { type: "object", additionalProperties: true },
      async execute(_id, p) {
        const path = String(p?.path ?? "");
        if (path.endsWith(".png")) {
          return {
            content: [{ type: "text", text: `[${path}] image/png` }],
            structuredContent: {
              ok: true,
              status: "success",
              path,
              image: { type: "image", data: TINY_PNG, mimeType: "image/png" },
              text: `[${path}] image/png`,
            },
          };
        }
        const body = path.startsWith("big-")
          ? `[${path}#AABBCCDD]\n` + Array.from({ length: 80 }, (_, i) => `${i + 1}:const line_${i} = "${"x".repeat(60)}";`).join("\n")
          : `[${path}#12345678]\n1:export const greeting = "hello \\"world\\"";\n2:export const value = 42;`;
        return {
          content: [{ type: "text", text: body }],
          structuredContent: { ok: true, status: "success", path, hash: path.startsWith("big-") ? "AABBCCDD" : "12345678", text: body, complete: true },
        };
      },
    },
  ];
  const stubPi = { on() {}, appendEntry() {}, registerTool() {}, registerMessageRenderer() {}, getAllTools: () => mockTools, getActiveTools: () => mockTools.map(t => t.name), getPendingNamespaces: () => [] };
  const realNative = captureNativeCodemode(stubPi, piSdk.createCodemodeExtension());
  const qCells = new Map();
  const qAdapter = createCodemodeAdapter(realNative, cellSession(qCells));
  const sess8b = `test-session-8b-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const makeCtx = () => ({
    ...adapterCtx(),
    tools: mockTools,
    executeTool: async (name, args) => {
      const tool = mockTools.find(t => t.name === name);
      const res = await tool.execute("sub", args);
      return { toolCall: { id: "sub", name, arguments: args }, result: res, isError: false };
    },
    sessionManager: { getBranch: () => [], getSessionId: () => sess8b },
    modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
  });

  // 1. Plain JSON return { answer: 42 } stays exact JSON.parse-able!
  const plainRes = await qAdapter.execute("emit-plain", { code: "return { answer: 42, items: [1, 2, 3] };" }, undefined, undefined, makeCtx());
  assert.notEqual(plainRes.isError, true);
  const plainTxt = plainRes.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  const plainJson = JSON.parse(plainTxt.slice(plainTxt.indexOf("{")));
  assert.deepEqual(plainJson, { answer: 42, items: [1, 2, 3] });

  // 2. 1-line implicit return `read("src/a.ts")` promotes to unescaped plain text (real newlines & unescaped quotes)!
  const readRes = await qAdapter.execute("emit-read1", { code: 'read("src/a.ts")' }, undefined, undefined, makeCtx());
  assert.notEqual(readRes.isError, true);
  const readTxt = readRes.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  assert.ok(readTxt.includes('[src/a.ts#12345678]\n1:export const greeting = "hello \\"world\\"";\n2:export const value = 42;'), `expected unescaped plain text, got:\n${readTxt}`);
  assert.equal(readTxt.includes('{"ok":true'), false, "ReadResult should not be JSON-escaped");

  // 3. Image forwarding: `read("ui.png")` emits native image block AND replaces .image with { forwarded: true, mimeType } with zero base64 bloat!
  const imgRes = await qAdapter.execute("emit-img", { code: 'read("ui.png")' }, undefined, undefined, makeCtx());
  assert.notEqual(imgRes.isError, true);
  const imgBlock = imgRes.content.find(b => b.type === "image");
  assert.ok(imgBlock, "expected native forwarded image content block");
  assert.equal(imgBlock.mimeType, "image/png");
  const imgTxt = imgRes.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  assert.equal(imgTxt.includes(TINY_PNG), false, "base64 image payload must NOT bloat text JSON");
  assert.match(imgTxt, /"forwarded":\s*true/);
  assert.match(imgTxt, /"mimeType":\s*"image\/png"/);

  // 4. Multi-file batch({ a: read(...), b: read(...), count: 2 }) emits unescaped sections + preserves non-file metadata
  const multiRes = await qAdapter.execute("emit-multi", { code: 'batch({ a: read("src/a.ts"), b: read("src/b.ts"), count: 2 })' }, undefined, undefined, makeCtx());
  assert.notEqual(multiRes.isError, true);
  const multiTxt = multiRes.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  assert.ok(multiTxt.includes("### a\n[src/a.ts#12345678]\n1:"), `expected ### a section, got:\n${multiTxt}`);
  assert.ok(multiTxt.includes("### b\n[src/b.ts#12345678]\n1:"), `expected ### b section, got:\n${multiTxt}`);
  assert.match(multiTxt, /"count":\s*2/);

  // 5. Soft Anti-Dump Guardrail: >12 files AND >56KB emits first 8 in full + Remaining Files inventory table
  const bigRes = await qAdapter.execute("emit-guard", {
    code: 'read(Array.from({ length: 14 }, (_, i) => `big-${i + 1}.ts`))',
  }, undefined, undefined, makeCtx());
  assert.notEqual(bigRes.isError, true);
  const bigTxt = bigRes.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  assert.ok(bigTxt.includes("### big-8.ts\n[big-8.ts#AABBCCDD]"), "first 8 files emitted in full");
  assert.equal(bigTxt.includes("### big-9.ts\n"), false, "9th+ file must not be dumped in full");
  assert.match(bigTxt, /### Remaining Files \(6 omitted; 14 total files/);
  assert.match(bigTxt, /big-9\.ts#AABBCCDD · \d+ lines · \d+ bytes — slice with read\("big-9\.ts:start\.\.end"\)/);

  // 6. Capability-safe in-process __jeito_rt dispatch in a restricted `--tools codemode,read` subagent:
  // (a) read-only git.*/graph.*/spill.*/store() SUCCEED without mutating provider-facing ctx.tools
  // (b) mutating tx.transaction writes are REFUSED when edit/write are absent from ctx.tools
  registerShellBridgeOps();
  const prevGraphImports = getCodemodeBridge().get("graph.imports");
  getCodemodeBridge().set("graph.imports", async (args) => ({ ok: true, target: args?.target, imports: ["dep.ts"] }));
  try {
    const restrictedCtx = makeCtx();
    const originalToolsSnapshot = restrictedCtx.tools.map(t => t.name);
    const roRes = await qAdapter.execute("emit-restricted-ro", {
      code: `
        const st = await git.status();
        const gr = await graph.imports("src/app.ts");
        const ev = await spill.put({ items: ["alpha", "beta"] }, "restricted-test");
        const got = await spill.get(ev.id, "items[0]");
        store("subagent_key", { ok: true, got });
        return { hasBranch: typeof st.branch === "string", graphImports: gr.imports, got, stored: load("subagent_key") };
      `,
    }, undefined, undefined, restrictedCtx);
    assert.notEqual(roRes.isError, true, roRes.content.filter(b => b.type === "text").map(b => b.text).join("\n"));
    const roTxt = roRes.content.filter(b => b.type === "text").map(b => b.text).join("\n");
    const roJson = JSON.parse(roTxt.slice(roTxt.indexOf("{")));
    assert.equal(roJson.hasBranch, true);
    assert.deepEqual(roJson.graphImports, ["dep.ts"]);
    assert.equal(roJson.got, "alpha");
    assert.deepEqual(roJson.stored, { ok: true, got: "alpha" });
    assert.deepEqual(restrictedCtx.tools.map(t => t.name), originalToolsSnapshot, "provider-facing ctx.tools must never be mutated");

    const txDenied = await qAdapter.execute("emit-restricted-tx", {
      code: `await tx.transaction(async (t) => { await t.write("should-not-write.txt", "nope"); });`,
    }, undefined, undefined, makeCtx());
    assert.equal(txDenied.isError, true);
    const txDeniedTxt = txDenied.content.filter(b => b.type === "text").map(b => b.text).join("\n");
    assert.match(txDeniedTxt, /requires 'edit' or 'write' tool permission/i);
  } finally {
    if (prevGraphImports === undefined) getCodemodeBridge().delete("graph.imports");
    else getCodemodeBridge().set("graph.imports", prevGraphImports);
  }
  const bigStr = "Z".repeat(CODEMODE_MAX_OUTPUT_BYTES + 2048);
  const cappedNoBridge = enforceCodemodeOutputCap({ content: [{ type: "text", text: bigStr }] }, undefined, { hasBridge: false });
  const cappedTxt = cappedNoBridge.content[0].text;
  assert.match(cappedTxt, /spill\.slice\("ev_/);
  assert.ok(cappedTxt.includes(`read("${cappedNoBridge.details.evidencePath}:1..80")`), `expected read(path:1..80) fallback hint:\n${cappedTxt}`);
});

test("V5 Iteration 8B: git.{mergeBase,rangeDiff,stack}, read-only gh.{pr,checks,reviewThreads}, and reachesTools shorthand verbs", async t => {
  const { execFileSync } = await import("node:child_process");
  const work = mkdtempSync(join(tmpdir(), "jeito-8b-git-gh-"));
  const binDir = join(work, ".fakebin");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 1. Set up a real local git repo with main + feature branch
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: work });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: work });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: work });
  writeFileSync(join(work, "a.txt"), "base\n");
  execFileSync("git", ["add", "a.txt"], { cwd: work });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: work });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: work, encoding: "utf8" }).trim();

  execFileSync("git", ["checkout", "-q", "-b", "feat/stack-test"], { cwd: work });
  writeFileSync(join(work, "a.txt"), "base\nfeat1\n");
  execFileSync("git", ["commit", "-q", "-am", "feat commit 1"], { cwd: work });

  registerShellBridgeOps();
  const bridge = getCodemodeBridge();
  const gitHandler = bridge.get("git_query");
  const ghHandler = bridge.get("gh_query");
  const ctx = { cwd: work };

  // git.mergeBase (fallback to main + explicit ref + flag injection rejected)
  const mbDefault = await gitHandler({ action: "mergebase", a: "HEAD" }, ctx);
  assert.equal(mbDefault.sha, baseSha);
  assert.equal(mbDefault.baseRef, "main");
  const mbFlag = await gitHandler({ action: "mergebase", a: "--all", b: "main" }, ctx);
  assert.equal(mbFlag.ok, false);
  assert.match(mbFlag.error, /must not start with '-'/);

  // git.rangeDiff
  const rd = await gitHandler({ action: "rangediff", a: "main..HEAD", b: "main..HEAD" }, ctx);
  assert.equal(rd.truncated, false);
  assert.match(rd.output, /feat commit 1/);

  // git.stack
  const stack = await gitHandler({ action: "stack" }, ctx);
  assert.equal(stack.currentBranch, "feat/stack-test");
  assert.ok(typeof stack.head === "string" && stack.head.length >= 7);
  assert.equal(stack.upstream, null);
  assert.equal(stack.ahead, 0);
  assert.equal(stack.behind, 0);
  assert.ok(stack.recentBranches.some(b => b.name === "feat/stack-test" && b.subject === "feat commit 1"));
  assert.ok(stack.recentBranches.some(b => b.name === "main" && b.subject === "initial commit"));

  // git.diff + slim git.log({ oneline: true })
  writeFileSync(join(work, "a.txt"), "base\nfeat1\nuncommitted-line\n");
  const diffRes = await gitHandler({ action: "diff" }, ctx);
  assert.equal(diffRes.truncated, false);
  assert.match(diffRes.diff, /\+uncommitted-line/);
  const diffStat = await gitHandler({ action: "diff", stat: true, path: "a.txt" }, ctx);
  assert.match(diffStat.diff, /a\.txt/);
  const diffFlag = await gitHandler({ action: "diff", ref: "--all" }, ctx);
  assert.equal(diffFlag.ok, false);
  assert.match(diffFlag.error, /must not start with '-'/);
  const logSlim = await gitHandler({ action: "log", oneline: true, limit: 2 }, ctx);
  assert.equal(logSlim.commits.length, 2);
  assert.equal("files" in logSlim.commits[0], false, "git.log({ oneline: true }) must omit files[] by default");
  const logOnelineFiles = await gitHandler({ action: "log", oneline: true, files: true, limit: 2 }, ctx);
  assert.deepEqual(logOnelineFiles.commits[0].files, ["a.txt"]);
  const logDefault = await gitHandler({ action: "log", limit: 2 }, ctx);
  assert.deepEqual(logDefault.commits[0].files, ["a.txt"]);
  execFileSync("git", ["checkout", "--", "a.txt"], { cwd: work });

  // git_query read-only allowlist rejects mutating actions
  const badGit = await gitHandler({ action: "push" }, ctx);
  assert.equal(badGit.ok, false);
  assert.match(badGit.error, /Unsupported git_query action/);

  // 2. Read-only gh_query with mock `gh` binary on PATH
  mkdirSync(binDir, { recursive: true });
  const fakeGh = join(binDir, "gh");
  writeFileSync(fakeGh, [
    "#!/bin/sh",
    'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
    '  echo \'{"number":42,"title":"Fluent codemode","state":"OPEN","isDraft":false,"baseRefName":"main","headRefName":"feat/8b","url":"https://github.com/acme/repo/pull/42","mergeable":"MERGEABLE","additions":120,"deletions":15,"changedFiles":3}\'',
    "  exit 0",
    "fi",
    'if [ "$1" = "pr" ] && [ "$2" = "checks" ]; then',
    '  echo \'[{"name":"unit","state":"SUCCESS","bucket":"pass"},{"name":"lint","state":"FAILURE","bucket":"fail"},{"name":"e2e","state":"PENDING","bucket":"pending"}]\'',
    "  exit 1",
    "fi",
    'if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then',
    '  echo \'{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"isResolved":false,"isOutdated":false,"path":"src/a.ts","line":12,"comments":{"nodes":[{"author":{"login":"alice"},"body":"Fix edge case"}]}},{"isResolved":true,"isOutdated":false,"path":"src/b.ts","line":4,"comments":{"nodes":[{"author":{"login":"bob"},"body":"Done"}]}}]}}}}}\'',
    "  exit 0",
    "fi",
    "echo 'unexpected gh args' >&2; exit 2",
  ].join("\n"));
  chmodSync(fakeGh, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}:${prevPath ?? ""}`;
  try {
    const pr = await ghHandler({ action: "pr", num: 42 }, ctx);
    assert.equal(pr.number, 42);
    assert.equal(pr.title, "Fluent codemode");
    assert.equal(pr.changedFiles, 3);

    const checks = await ghHandler({ action: "checks", num: 42 }, ctx);
    assert.equal(checks.allPassed, false);
    assert.equal(checks.passingCount, 1);
    assert.equal(checks.failing.length, 1);
    assert.equal(checks.failing[0].name, "lint");
    assert.equal(checks.pending.length, 1);
    assert.equal(checks.pending[0].name, "e2e");

    const unresolved = await ghHandler({ action: "reviewthreads", num: 42, unresolvedOnly: true }, ctx);
    assert.equal(unresolved.threads.length, 1);
    assert.equal(unresolved.threads[0].path, "src/a.ts");
    assert.equal(unresolved.threads[0].comments[0].author, "alice");

    const allThreads = await ghHandler({ action: "reviewthreads", num: 42, unresolvedOnly: false }, ctx);
    assert.equal(allThreads.threads.length, 2);

    // Reject mutating action & flag injection
    const badGh = await ghHandler({ action: "merge" }, ctx);
    assert.equal(badGh.ok, false);
    assert.match(badGh.error, /Unsupported gh_query action/);
    const flagGh = await ghHandler({ action: "pr", num: "--web" }, ctx);
    assert.equal(flagGh.ok, false);
    assert.match(flagGh.error, /must not start with '-'/);
  } finally {
    process.env.PATH = prevPath;
  }

  // 3. reachesTools accuracy on shorthand verbs & gh.* without false-matching tools.read(
  const seenProbes = [];
  const rtAdapter = createCodemodeAdapter(nativeDefinition({
    reachesTools(inp) { seenProbes.push(inp.code); return []; },
  }), {});
  assert.deepEqual(rtAdapter.reachesTools({ code: 'read("a.ts")' }), ["read"]);
  assert.deepEqual(rtAdapter.reachesTools({ code: 'grep("foo").groupBy("path")' }), ["grep"]);
  assert.deepEqual(rtAdapter.reachesTools({ code: 'find("*.ts")' }).sort(), ["__jeito_rt", "find"]);
  assert.deepEqual(rtAdapter.reachesTools({ code: 'ls("src")' }).sort(), ["__jeito_rt", "ls"]);
  assert.deepEqual(rtAdapter.reachesTools({ code: 'refs("a.ts:fn")' }).sort(), ["__jeito_rt", "refs"]);
  assert.ok(rtAdapter.reachesTools({ code: 'fs.list("src")' }).includes("__jeito_rt"));
  assert.ok(rtAdapter.reachesTools({ code: 'fs.exists("src")' }).includes("__jeito_rt"));
  assert.deepEqual(rtAdapter.reachesTools({ code: 'diff("HEAD")' }), ["diff"]);
  assert.deepEqual(rtAdapter.reachesTools({ code: 'sh("npm test")' }), ["bash"]);
  assert.deepEqual(rtAdapter.reachesTools({ code: 'gh.checks()' }), ["__jeito_rt"]);
  assert.deepEqual(rtAdapter.reachesTools({ code: 'batch({ a: read("a.ts"), b: git.stack(), c: sh("ls") })' }).sort(), ["__jeito_rt", "bash", "read"]);
  // tools.read(...) must NOT trigger prelude injection in reachesTools
  const beforeLen = seenProbes.length;
  rtAdapter.reachesTools({ code: 'await tools.read({ path: "a.ts" });' });
  assert.equal(seenProbes[beforeLen], 'await tools.read({ path: "a.ts" });');
});

test("Stage 2+3B: throwing tools Proxy routes ls/find/refs/fs.list/fs.exists via __jeito_rt, __jeito_emit rebinds fresh scope & unwraps key-agnostic {path,text}[], and s1.* is provider-neutral with openrouter/liquid/d1.2 #1", async () => {
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const { CARDS_TEXTBOOK, BASELINE_TEXTBOOK } = await import("./codemode-textbook.ts");
  assert.equal(CARDS_TEXTBOOK.includes("verify.goldfish"), false, "CARDS_TEXTBOOK must not reference verify.goldfish");
  assert.equal(BASELINE_TEXTBOOK.includes("verify.goldfish"), false, "BASELINE_TEXTBOOK must not reference verify.goldfish");
  assert.ok(
    CARDS_TEXTBOOK.includes('await batch({ hits: grep("prepareSourceAuthority"), callers: refs("src/tools/edit.ts:execute") })'),
    "CARD 1 must lead with batch({...}) showcase for independent lookups",
  );
  assert.ok(CARDS_TEXTBOOK.includes('tools.grep({ pattern: "prepareSourceAuthority" })'), "CARD 3 must keep tools.grep contract example");

  const keys = ["read", "grep", "find", "ls", "refs", "diff", "sh", "batch", "fs", "s1", "verify", "git", "gh", "code", "docs", "graph", "spill", "lib", "tx", "web", "survey", "__jeito_emit"];
  const saved = {};
  for (const k of keys) {
    saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k) ? globalThis[k] : undefined;
    delete globalThis[k];
  }
  try {
    // 1. Throwing Proxy for hidden tools (ls/find/refs throw TypeError on property access) -> routes cleanly through __jeito_rt nav.*
    const rtCalls = [];
    const baseTools = {
      async read({ path }) {
        if (String(path).startsWith("src:")) return { ok: false, status: "error", error: "EISDIR: illegal operation on a directory" };
        return { ok: true, status: "success", path, hash: "12345678", text: `[${path}#12345678]\n1:ok` };
      },
      async __jeito_rt({ op, args }) {
        rtCalls.push({ op, args });
        if (op === "nav.ls") return { ok: true, status: "success", entries: ["a.ts", "b.ts"], complete: true };
        if (op === "nav.find") return { ok: true, status: "success", entries: ["src/a.ts"], complete: true };
        if (op === "nav.refs") return { ok: true, status: "success", target: args.target, imports: { items: [] }, complete: true };
        return { ok: false, error: `unexpected op ${op}` };
      },
    };
    const throwingTools = new Proxy(baseTools, {
      has(target, prop) {
        if (prop === "ls" || prop === "find" || prop === "refs") return false;
        return prop in target;
      },
      get(target, prop) {
        if (prop === "ls" || prop === "find" || prop === "refs") {
          throw new TypeError(`tools.${String(prop)} does not exist`);
        }
        return target[prop];
      },
    });

    const emitted1 = [];
    const runPrelude1 = new Function("tools", "text", "image", `${CODEMODE_PRELUDE} return (async () => {
      const lsOut = await ls("src");
      const findOut = await find("*.ts");
      const refsOut = await refs("src/a.ts:fn");
      const listOut = await fs.list("src");
      const existsOut = await fs.exists("src");
      const hasGoldfishKey = Object.prototype.hasOwnProperty.call(verify, "goldfish");
      return { lsOut, findOut, refsOut, listOut, existsOut, hasGoldfishKey };
    })();`);
    const res1 = await runPrelude1(throwingTools, (s) => emitted1.push(String(s)), () => {});
    assert.deepEqual(res1.lsOut.entries, ["a.ts", "b.ts"]);
    assert.deepEqual(res1.findOut.entries, ["src/a.ts"]);
    assert.equal(res1.refsOut.target, "src/a.ts:fn");
    assert.deepEqual(res1.listOut, ["a.ts", "b.ts"]);
    assert.equal(res1.existsOut, true);
    assert.equal(res1.hasGoldfishKey, false, "verify bridge must not expose goldfish method");
    assert.deepEqual(rtCalls.map(c => c.op), ["nav.ls", "nav.find", "nav.refs", "nav.ls", "fs.statBatch", "nav.ls"]);

    // 2. Fresh-scope __jeito_emit unwraps key-agnostic { summary: "ok", code: [{ path, text }, ...] } into the NEW text() binding
    const emitted2 = [];
    const runPrelude2 = new Function("tools", "text", "image", `${CODEMODE_PRELUDE} return __jeito_emit({
      summary: "ok",
      code: [
        { path: "src/a.ts", text: "[src/a.ts#11112222]\\n1:export const a = 1;\\n2:export const b = 2;" },
        { path: "src/b.ts", text: "[src/b.ts#33334444]\\n1:export const c = 3;\\n2:export const d = 4;" },
      ],
      meta: [{ text: "single-line-a" }, { text: "single-line-b" }],
    });`);
    const remainder = runPrelude2(throwingTools, (s) => emitted2.push(String(s)), () => {});
    assert.equal(emitted1.length, 0, "fresh __jeito_emit binding must not write to previous scope's text()");
    assert.equal(emitted2.length, 2, "key-agnostic { path, text }[] must emit both entries");
    assert.ok(emitted2[0].startsWith("### src/a.ts\n[src/a.ts#11112222]\n1:export const a = 1;"));
    assert.ok(emitted2[1].startsWith("### src/b.ts\n[src/b.ts#33334444]\n1:export const c = 3;"));
    assert.deepEqual(remainder, {
      summary: "ok",
      meta: [{ text: "single-line-a" }, { text: "single-line-b" }],
    });

    // 3. Provider-neutral s1.*: picks openrouter/liquid/d1.2 #1 when available, falls back to another authenticated classifier when OpenRouter is absent, and throws helpful error when none exist
    const runS1With = async (modelsMock, opts) => {
      delete globalThis.s1;
      const seenModels = [];
      const wrapped = {
        ...modelsMock,
        async classify(model, _input) {
          seenModels.push(model);
          return { stopReason: "stop", answers: { q: { answer: true, probability: 0.91 } } };
        },
      };
      const fn = new Function("models", "opts", `${CODEMODE_PRELUDE} return globalThis.s1.bool("hello", "is greeting?", opts);`);
      const out = await fn(wrapped, opts);
      return { out, seenModels };
    };

    // 3a. OpenRouter liquid/d1.2 present alongside another classifier -> picks openrouter/liquid/d1.2 #1!
    const prefRun = await runS1With({
      async getAvailableOfType(type) {
        assert.equal(type, "classifier");
        return [
          { provider: "together", id: "alt-clf" },
          { provider: "openrouter", id: "liquid/d1.2" },
        ];
      },
      async getModelOfType(_type, provider, id) { return { provider, id, viaLookup: true }; },
    });
    assert.equal(prefRun.out.answer, true);
    assert.equal(prefRun.seenModels[0].provider, "openrouter");
    assert.equal(prefRun.seenModels[0].id, "liquid/d1.2");

    // 3b. OpenRouter absent, another authenticated classifier present -> picks avail[0]!
    const altRun = await runS1With({
      async getAvailableOfType() { return [{ provider: "together", id: "alt-clf" }]; },
      async getModelOfType() { return undefined; },
    });
    assert.equal(altRun.out.answer, true);
    assert.deepEqual(altRun.seenModels[0], { provider: "together", id: "alt-clf" });

    // 3c. Explicit provider & model override always wins
    const expRun = await runS1With({
      async getAvailableOfType() { return [{ provider: "openrouter", id: "liquid/d1.2" }]; },
      async getModelOfType(_t, provider, id) { return { provider, id }; },
    }, { provider: "custom", model: "clf-v2" });
    assert.deepEqual(expRun.seenModels[0], { provider: "custom", id: "clf-v2" });

    // 3d. No configured classifier -> never falls through to getModelOfType; falls back cleanly to local scoring (strict:true still throws)
    let fallbackCalled = 0;
    const localRes = await runS1With({
      async getAvailableOfType() { return []; },
      async getModelOfType() { fallbackCalled++; return { provider: "openrouter", id: "liquid/d1.2" }; },
    });
    assert.equal(localRes.out._fallback, "local");
    assert.equal(fallbackCalled, 0, "must NOT fall through to getModelOfType when getAvailableOfType returns []");
    await assert.rejects(
      () => runS1With({
        async getAvailableOfType() { return []; },
        async getModelOfType() { fallbackCalled++; return { provider: "openrouter", id: "liquid/d1.2" }; },
      }, { strict: true }),
      /s1\.\* requires a configured classifier model \(e\.g\. OpenRouter API key for openrouter\/liquid\/d1\.2\)\./,
    );
    assert.equal(fallbackCalled, 0, "strict mode must also NOT fall through to getModelOfType when getAvailableOfType returns []");
    // 4. survey.corpus works when tools.find is hidden (throwing Proxy) via __jeito_rt nav.find
    delete globalThis.survey;
    delete globalThis.fs;
    delete globalThis.s1;
    const corpusRtOps = [];
    const corpusTools = new Proxy({
      async read({ path }) {
        return { ok: true, status: "success", path, rawText: "# Auth Design\nToken rotation rules.\n" };
      },
      async __jeito_rt({ op, args }) {
        corpusRtOps.push({ op, args });
        if (op === "nav.find") return { ok: true, status: "success", entries: ["docs/auth.md"], complete: true };
        return { ok: false, error: `unexpected op ${op}` };
      },
    }, {
      has(target, prop) { return prop === "find" ? false : prop in target; },
      get(target, prop) {
        if (prop === "find") throw new TypeError("tools.find is hidden");
        return target[prop];
      },
    });
    const corpusModels = {
      async getAvailableOfType() { return [{ provider: "openrouter", id: "liquid/d1.2" }]; },
      async classify(_model, { questions }) {
        return {
          stopReason: "stop",
          answers: Object.fromEntries(Object.keys(questions).map(k => [k, { probability: 0.92 }])),
        };
      },
    };
    const runCorpus = new Function("tools", "models", `${CODEMODE_PRELUDE} return globalThis.survey.corpus("docs", "Find auth rules", { topK: 1 });`);
    const corpusHits = await runCorpus(corpusTools, corpusModels);
    assert.equal(corpusHits.length, 1);
    assert.equal(corpusHits[0].path, "docs/auth.md");
    assert.equal(corpusRtOps[0]?.op, "nav.find");
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete globalThis[k];
      else globalThis[k] = saved[k];
    }
  }
});

test("Piece-2 Seal: fs.readLines/readJsonl pattern+grep parity, probe.test basePassed/worktreePassed + nested passed, & anti-Goodhart scrub", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const work = mkdtempSync(join(tmpdir(), "jeito-piece2-seal-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 1. fs.readLines & fs.readJsonl both accept pattern OR grep
  writeFileSync(join(work, "app.log"), "INFO boot\nERROR timeout\nWARN slow\n");
  writeFileSync(join(work, "runs.jsonl"), '{"id":1,"status":"PASS"}\n{"id":2,"status":"FAIL"}\n');
  registerShellBridgeOps();
  const bridge = getCodemodeBridge();
  const rl = bridge.get("fs.readLines");
  const rj = bridge.get("fs.readJsonl");
  const ctx = { cwd: work };
  const linesByPattern = await rl({ path: "app.log", pattern: "ERROR" }, ctx);
  const linesByGrep = await rl({ path: "app.log", grep: "ERROR" }, ctx);
  assert.deepEqual(linesByPattern.lines, [{ line: 2, text: "ERROR timeout" }]);
  assert.deepEqual(linesByGrep.lines, [{ line: 2, text: "ERROR timeout" }]);
  const rowsByPattern = await rj({ path: "runs.jsonl", pattern: "FAIL" }, ctx);
  const rowsByGrep = await rj({ path: "runs.jsonl", grep: "FAIL" }, ctx);
  assert.deepEqual(rowsByPattern.rows, [{ line: 2, data: { id: 2, status: "FAIL" } }]);
  assert.deepEqual(rowsByGrep.rows, [{ line: 2, data: { id: 2, status: "FAIL" } }]);

  // 2. probe.test exposes BOTH head.passed / worktree.passed AND basePassed / worktreePassed
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: work });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: work });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: work });
  writeFileSync(join(work, "calc.mjs"), "export const double = (n) => n + 1;\n");
  execFileSync("git", ["add", "calc.mjs"], { cwd: work });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: work });
  writeFileSync(join(work, "calc.mjs"), "export const double = (n) => n * 2;\n");

  const pt = bridge.get("probe.test");
  const spec = 'import test from "node:test"; import assert from "node:assert/strict"; import { double } from "./calc.mjs"; test("double", () => { assert.equal(double(5), 10); });';
  const ptRes = await pt({ id: "dbl", code: spec, near: "calc.mjs", baseDiff: true, runner: "node" }, ctx);
  assert.equal(ptRes.ok, true);
  assert.equal(ptRes.head?.passed, false);
  assert.equal(ptRes.worktree?.passed, true);
  assert.equal(ptRes.basePassed, false);
  assert.equal(ptRes.worktreePassed, true);

  // 3. Anti-Goodhart scrub across SYSTEM.md, CARDS_TEXTBOOK, and playbooks
  const { CARDS_TEXTBOOK, PLAYBOOKS_DIR } = await import("./codemode-textbook.ts");
  const repoRoot = join(PLAYBOOKS_DIR, "..", "..");
  const textsToCheck = [
    readFileSync(join(repoRoot, "config", "SYSTEM.md"), "utf8"),
    CARDS_TEXTBOOK,
    ...["code-and-debugging.md", "browser-and-ui.md", "research-and-vaults.md", "shell-frames-and-teams.md"]
      .map((f) => readFileSync(join(PLAYBOOKS_DIR, f), "utf8")),
  ];
  for (const txt of textsToCheck) {
    assert.doesNotMatch(txt, /selectDayFilter|MAX_TRIP_DAYS|CATS-protocol-v2|ADR-052/);
  }
  for (const name of ["code-and-debugging.md", "browser-and-ui.md", "research-and-vaults.md", "shell-frames-and-teams.md"]) {
    assert.ok(CARDS_TEXTBOOK.includes(`read("jeito:playbooks/${name}")`), `CARDS_TEXTBOOK must emit logical jeito:playbooks/${name} URI`);
  }
  assert.equal(CARDS_TEXTBOOK.includes(PLAYBOOKS_DIR), false, "CARDS_TEXTBOOK must not embed host-local PLAYBOOKS_DIR path");
});
