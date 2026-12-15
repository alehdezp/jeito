import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import zlib from "node:zlib";
import {
  CODEMODE_MAX_OUTPUT_BYTES,
  EvidenceStore,
  __jeito_project_return,
  captureNativeCodemode,
  computeCellHash,
  createCodemodeAdapter,
  enforceCodemodeOutputCap,
  getSharedCodemodeStore,
  getSharedLibStore,
  precompileCodemodeCell,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { parseCodemodeTextSections, truncateSectionedTextToBytes, truncateStringToBytes } from "./codemode-evidence.ts";
import { LIB_VALIDATION_PARAMS, workspaceLibDir } from "./codemode-lib.ts";
import { expandCodemodePatch } from "./codemode-patch.ts";
import { CARDS_TEXTBOOK } from "./codemode-textbook.ts";
import { ShellSession } from "./shell-session.ts";

async function loadRealQuickJsNative(mockTools) {
  const globalPiIndex = join(dirname(dirname(process.execPath)), "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  const piSdk = existsSync(globalPiIndex)
    ? await import(pathToFileURL(globalPiIndex).href)
    : await import("@earendil-works/pi-coding-agent");
  if (typeof piSdk.createCodemodeExtension !== "function") {
    throw new Error("createCodemodeExtension unavailable");
  }
  const stubPi = {
    on() {},
    appendEntry() {},
    registerTool() {},
    registerMessageRenderer() {},
    getAllTools: () => mockTools,
    getActiveTools: () => mockTools.map((t) => t.name),
    getPendingNamespaces: () => [],
  };
  return captureNativeCodemode(stubPi, piSdk.createCodemodeExtension());
}

function makeHarness(t, opts = {}) {
  const work = mkdtempSync(join(tmpdir(), "jeito-b1-work-"));
  const sessionRoot = mkdtempSync(join(tmpdir(), "jeito-b1-sess-"));
  const session = new ShellSession({ appendEntry() {} }, { root: sessionRoot, binary: "/bin/sh" });
  const sessionId = `wave-b1-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionRoot, { recursive: true, force: true });
  });

  const readCounts = new Map();
  const mockTools = opts.mockTools ?? [
    {
      name: "read",
      description: "mock read",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      outputSchema: { type: "object", additionalProperties: true },
      async execute(_id, p) {
        const rawPath = String(p?.path ?? "");
        const cleanPath = rawPath.replace(/:raw$/, "").replace(/:\d+\.\.\d+$/, "");
        readCounts.set(cleanPath, (readCounts.get(cleanPath) ?? 0) + 1);
        const abs = join(work, cleanPath);
        if (!existsSync(abs)) {
          return {
            content: [{ type: "text", text: `file not found: ${cleanPath}` }],
            structuredContent: {
              ok: false,
              exists: false,
              status: "error",
              path: cleanPath,
              error: `file not found: ${cleanPath}`,
            },
          };
        }
        const content = readFileSync(abs, "utf8");
        const hash = computeCellHash(content);
        if (rawPath.endsWith(":raw")) {
          return {
            content: [{ type: "text", text: content }],
            structuredContent: { ok: true, exists: true, status: "success", path: cleanPath, hash, text: content, raw: true, complete: true },
          };
        }
        const numbered = `[${cleanPath}#${hash}]\n` + content.split("\n").map((l, i) => `${i + 1}:${l}`).join("\n");
        return {
          content: [{ type: "text", text: numbered }],
          structuredContent: { ok: true, exists: true, status: "success", path: cleanPath, hash, text: numbered, raw: false, full: !rawPath.includes(":"), complete: true },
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
          content: [{ type: "text", text: "a.ts\nb.ts" }],
          structuredContent: { ok: true, status: "success", entries: ["a.ts", "b.ts"], items: [{ path: "a.ts", type: "file" }, { path: "b.ts", type: "file" }], complete: true },
        };
      },
    },
    {
      name: "ls",
      description: "mock ls",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      outputSchema: { type: "object", additionalProperties: true },
      async execute() {
        return {
          content: [{ type: "text", text: "alpha.ts\nbeta.ts" }],
          structuredContent: { ok: true, status: "success", entries: ["alpha.ts", "beta.ts"], complete: true },
        };
      },
    },
  ];

  registerShellBridgeOps({ session });
  return {
    work,
    sessionRoot,
    session,
    sessionId,
    mockTools,
    readCounts,
    makeCtx(toolCallId, cwdOverride) {
      return {
        cwd: cwdOverride ?? work,
        toolCallId,
        sessionManager: {
          getSessionId: () => sessionId,
          getBranch: () => [],
        },
        tools: mockTools,
        retainToolCalls() {
          const c = new AbortController();
          return { signal: c.signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} };
        },
        async executeTool(name, args) {
          const tool = mockTools.find((mt) => mt.name === name);
          if (!tool) throw new Error(`Unknown mock tool ${name}`);
          const res = await tool.execute("sub", args);
          return { toolCall: { id: `sub-${name}`, name, arguments: args }, result: res, isError: false };
        },
        modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
      };
    },
  };
}

function extractResultText(res) {
  return (res?.content ?? []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
}

function parseTrailingJson(text) {
  const stripped = String(text ?? "").replace(/\n\[cm-[^\]]+frame:\s*cm:[^\]]+\](?:\s*\[cell:\s*cm-[^\]]+\])?\s*$/, "");
  const idx = stripped.lastIndexOf("\n{");
  if (idx >= 0) return JSON.parse(stripped.slice(idx + 1));
  const first = stripped.indexOf("{");
  return JSON.parse(stripped.slice(first));
}

test("1. AST precompile: destructuring + multiline chain + trailing // comment keeps 1:1 stack line parity, ignores inner/secret vars, and records unresolved Promise without hanging", async (t) => {
  const src = [
    "const { a, b: renamed, ...rest } = { a: 1, b: 2, c: 3 } // trailing comment",
    "const [first, , third] = [10, 20, 30]",
    "const chain = [1, 2, 3]",
    "  .map((n: number) => n * 2)",
    "  .filter((n: number) => n > 2) // chain comment",
    'const apiToken = "sk-secret-do-not-capture";',
    "if (true) { const blockLocal = 99; }",
    "const pending = new Promise(() => {});",
    'throw new Error("exact line 9 boom");',
  ].join("\n");

  const pre = precompileCodemodeCell(src);
  assert.equal(pre.usedParser, "typescript");
  assert.equal(pre.code.split("\n").length, src.split("\n").length, "0 newlines added -> 1:1 line count");
  assert.deepEqual(pre.declaredVars.sort(), ["a", "chain", "first", "pending", "renamed", "rest", "third"]);
  assert.equal(pre.declaredVars.includes("b"), false, "object property key 'b' must NOT be captured");
  assert.equal(pre.declaredVars.includes("apiToken"), false, "secret-like variable must NOT be captured");
  assert.equal(pre.declaredVars.includes("blockLocal"), false, "block-scoped variable inside if{} must NOT be captured");
  // Ensure trailing // comment stays AFTER spliced __nb capture (never commenting out the splice!)
  assert.ok(pre.code.split("\n")[0].includes('__nb["renamed"]=') && pre.code.split("\n")[0].endsWith("// trailing comment"));
  assert.ok(pre.code.split("\n")[4].includes('__nb["chain"]=') && pre.code.split("\n")[4].endsWith("// chain comment"));

  // Execute in real QuickJS WASM: verify exact line 9 in failure excerpt + non-hanging Promise capture + carry-forward after throw!
  const h = makeHarness(t);
  const native = await loadRealQuickJsNative(h.mockTools);
  const adapter = createCodemodeAdapter(native, h.session, { sessionKey: h.sessionId });

  const failRes = await adapter.execute("b1-line9", { code: src }, undefined, undefined, h.makeCtx("tc-line9"));
  assert.equal(failRes.isError, true);
  const failText = extractResultText(failRes);
  assert.match(failText, /> 9: throw new Error\("exact line 9 boom"\);/, `expected exact line 9 excerpt, got:\n${failText}`);

  // Verify unresolved Promise was recorded as non_serializable without hanging, and valid vars captured before throw!
  const sharedStore = getSharedCodemodeStore(h.session, h.makeCtx("tc-check"), h.sessionId);
  const nbCells = sharedStore.getNotebookCells();
  assert.ok(nbCells.length >= 1);
  const lastNb = nbCells[nbCells.length - 1];
  assert.deepEqual(lastNb.vars.pending, { kind: "non_serializable", typeName: "Promise" });
  assert.equal(lastNb.vars.apiToken, undefined);
  assert.equal(lastNb.vars.b, undefined);

  // Follow-up cell receives carried-in destructured bindings (and NOT pending/apiToken/b)!
  const nextRes = await adapter.execute(
    "b1-line9-next",
    { code: "return { a, renamed, rest, first, third, chain };" },
    undefined,
    undefined,
    h.makeCtx("tc-line9-next"),
  );
  assert.notEqual(nextRes.isError, true);
  const nextText = extractResultText(nextRes);
  assert.match(nextText, /^\[notebook: carried \{.*renamed \(cm-1\).*\}\]/m);
  const parsed = parseTrailingJson(nextText);
  assert.deepEqual(parsed, { a: 1, renamed: 2, rest: { c: 3 }, first: 10, third: 30, chain: [4, 6] });

  // Also verify 1:1 stack line parity in Node 24!
  const nodeFail = await adapter.execute("b1-node-line9", { interpreter: "node", code: src }, undefined, undefined, h.makeCtx("tc-node-line9"));
  assert.equal(nodeFail.isError, true);
  assert.match(extractResultText(nodeFail), /> 9: throw new Error\("exact line 9 boom"\);/);
});

test("2. 310 KB string carry-forward hydrates type-transparently (typeof === 'string', .matchAll() works), persists sidecar >64KB, flushes mutated carried vars, and detects stale read results", async (t) => {
  const h = makeHarness(t);
  const targetFile = join(h.work, "target.ts");
  writeFileSync(targetFile, "export const version = 1;\n", "utf8");

  const native = await loadRealQuickJsNative(h.mockTools);
  const adapter = createCodemodeAdapter(native, h.session, { sessionKey: h.sessionId });

  // Cell 1 (Node): produces a 310KB JS bundle string + manifest object + real read result
  const cell1Code = [
    'const savedCode = Array.from({ length: 100 }, (_, i) => `export function fn_${i}() { return "${"x".repeat(3080)}"; }`).join("\\n");',
    "const manifest = { count: 1, tag: 'v1' };",
    'const fileRes = await read("target.ts");',
    "return { len: savedCode.length, hash: fileRes.hash };",
  ].join("\n");
  const r1 = await adapter.execute("b1-310k-1", { interpreter: "node", code: cell1Code }, undefined, undefined, h.makeCtx("tc-310k-1"));
  assert.notEqual(r1.isError, true, extractResultText(r1));

  // Verify >64KB value was stored as sidecar (NOT inline in cm-store.json) with 0o600
  const sharedStore = getSharedCodemodeStore(h.session, h.makeCtx("tc-check"), h.sessionId);
  const nbRecord = sharedStore.getNotebookCells().find((c) => c.cellId === r1.details.cellId);
  assert.ok(nbRecord, "Cell 1 notebook record must exist");
  assert.equal(nbRecord.vars.savedCode.kind, "sidecar", "310KB string must be stored in sidecar, not inline");
  assert.equal(nbRecord.vars.manifest.kind, "inline", "small manifest must be stored inline");
  const sidecarPath = join(sharedStore.dir, "nb-sidecars", nbRecord.vars.savedCode.file);
  assert.equal(existsSync(sidecarPath), true);
  assert.equal(statSync(sidecarPath).mode & 0o777, 0o600);

  // Cell 2 (QuickJS): hydrates 310KB savedCode back as native string (typeof === 'string' -> .matchAll() works!) AND mutates manifest!
  const cell2Code = [
    "const names = [...savedCode.matchAll(/export function (fn_\\d+)\\(\\)/g)].map(m => m[1]);",
    "manifest.count += 10;",
    "return { kind: typeof savedCode, len: savedCode.length, matchCount: names.length, first: names[0], last: names[names.length - 1], count: manifest.count };",
  ].join("\n");
  const r2 = await adapter.execute("b1-310k-2", { code: cell2Code }, undefined, undefined, h.makeCtx("tc-310k-2"));
  assert.notEqual(r2.isError, true, extractResultText(r2));
  const txt2 = extractResultText(r2);
  assert.match(txt2, /\[notebook: carried \{.*savedCode \(cm-1, \d+KB\).*\}\]/);
  const p2 = parseTrailingJson(txt2);
  assert.equal(p2.kind, "string");
  assert.ok(p2.len > 310_000, `expected >310KB, got ${p2.len}`);
  assert.equal(p2.matchCount, 100);
  assert.equal(p2.first, "fn_0");
  assert.equal(p2.last, "fn_99");
  assert.equal(p2.count, 11);

  // Modify target.ts on disk, then Cell 3 (Node) reads both mutated manifest AND stale fileRes
  writeFileSync(targetFile, "export const version = 2; // modified externally!\n", "utf8");
  const r3 = await adapter.execute(
    "b1-310k-3",
    { interpreter: "node", code: "return { count: manifest.count, savedType: typeof savedCode, path: fileRes.path };" },
    undefined,
    undefined,
    h.makeCtx("tc-310k-3"),
  );
  assert.notEqual(r3.isError, true, extractResultText(r3));
  const txt3 = extractResultText(r3);
  assert.match(txt3, /\(stale: file modified since cm-1\)/, `expected stale read warning in receipt, got:\n${txt3}`);
  const p3 = parseTrailingJson(txt3);
  assert.equal(p3.count, 11, "mutated carried-in manifest from Cell 2 must persist to Cell 3");
  assert.equal(p3.savedType, "string", "310KB string must also hydrate natively in Node 24");
});

test("3. Parallel sibling cells do NOT leak unfinished state into each other (completedAt <= startedAt), and projectRoot isolates cwds", async (t) => {
  const h = makeHarness(t);
  const otherDir = mkdtempSync(join(tmpdir(), "jeito-b1-other-cwd-"));
  t.after(() => rmSync(otherDir, { recursive: true, force: true }));

  const native = await loadRealQuickJsNative(h.mockTools);
  const adapter = createCodemodeAdapter(native, h.session, { sessionKey: h.sessionId });

  // Launch Cell A (slow: 120ms) and Cell B (starts 15ms later while A is still in flight) in parallel!
  const cellA = adapter.execute(
    "race-a",
    {
      interpreter: "node",
      code: 'const siblingOnly = "from-cell-A"; await new Promise(r => setTimeout(r, 120)); return { a: siblingOnly };',
    },
    undefined,
    undefined,
    h.makeCtx("tc-race-a"),
  );
  await new Promise((r) => setTimeout(r, 15));
  const cellB = adapter.execute(
    "race-b",
    {
      interpreter: "node",
      code: 'return { seen: typeof siblingOnly };',
    },
    undefined,
    undefined,
    h.makeCtx("tc-race-b"),
  );

  const [resA, resB] = await Promise.all([cellA, cellB]);
  assert.notEqual(resA.isError, true, extractResultText(resA));
  assert.notEqual(resB.isError, true, extractResultText(resB));
  assert.equal(parseTrailingJson(extractResultText(resB)).seen, "undefined", "parallel sibling B must NEVER see unfinished A's vars");

  // Sequential Cell C starting AFTER A completed DOES see siblingOnly
  const resC = await adapter.execute(
    "race-c",
    { interpreter: "node", code: "return { seen: siblingOnly };" },
    undefined,
    undefined,
    h.makeCtx("tc-race-c"),
  );
  assert.notEqual(resC.isError, true, extractResultText(resC));
  assert.equal(parseTrailingJson(extractResultText(resC)).seen, "from-cell-A");

  // Different canonical projectRoot does NOT carry siblingOnly
  const resOther = await adapter.execute(
    "race-other",
    { interpreter: "node", code: "return { seen: typeof siblingOnly };" },
    undefined,
    undefined,
    h.makeCtx("tc-race-other", otherDir),
  );
  assert.notEqual(resOther.isError, true, extractResultText(resOther));
  assert.equal(parseTrailingJson(extractResultText(resOther)).seen, "undefined", "different projectRoot must NOT leak notebook vars");
});

test("4. Built-in global denylist: const path = 'x' in Cell 1 does NOT break path.join in Cell 2", async (t) => {
  const h = makeHarness(t);
  const native = await loadRealQuickJsNative(h.mockTools);
  const adapter = createCodemodeAdapter(native, h.session, { sessionKey: h.sessionId });

  const r1 = await adapter.execute(
    "deny-1",
    {
      code: 'const path = "x"; const fs = "broken"; const read = "nope"; const customSafe = 77; return { path, customSafe };',
    },
    undefined,
    undefined,
    h.makeCtx("tc-deny-1"),
  );
  assert.notEqual(r1.isError, true, extractResultText(r1));

  // Verify denylisted globals were NOT stored in notebook
  const sharedStore = getSharedCodemodeStore(h.session, h.makeCtx("tc-deny-check"), h.sessionId);
  const rec = sharedStore.getNotebookCells().find((c) => c.cellId === r1.details.cellId);
  assert.ok(rec);
  assert.equal(rec.vars.path, undefined);
  assert.equal(rec.vars.fs, undefined);
  assert.equal(rec.vars.read, undefined);
  assert.equal(rec.vars.customSafe?.kind, "inline");

  // Cell 2 in Node uses node:path's path.join AND receives customSafe without collision!
  const r2 = await adapter.execute(
    "deny-2",
    {
      interpreter: "node",
      code: 'import path from "node:path"; return { joined: path.join("a", "b"), customSafe };',
    },
    undefined,
    undefined,
    h.makeCtx("tc-deny-2"),
  );
  assert.notEqual(r2.isError, true, extractResultText(r2));
  const p2 = parseTrailingJson(extractResultText(r2));
  assert.equal(p2.joined, join("a", "b"));
  assert.equal(p2.customSafe, 77);
});

test("5. export async function helper(): collision refusal, QuickJS & Node 24 auto-import, node:zlib auto-promotion, LIB_VALIDATION_PARAMS, and // @persist workspace sourceHash", async (t) => {
  // Check LIB_VALIDATION_PARAMS contains all required fluent globals
  for (const name of ["read", "grep", "find", "ls", "refs", "diff", "sh", "batch", "graph", "git", "gh", "docs", "code", "verify", "s1", "spill", "store", "load"]) {
    assert.ok(LIB_VALIDATION_PARAMS.includes(name), `LIB_VALIDATION_PARAMS must include '${name}'`);
  }

  const h = makeHarness(t);
  const native = await loadRealQuickJsNative(h.mockTools);
  const adapter = createCodemodeAdapter(native, h.session, { sessionKey: h.sessionId });

  // 5a. Refuse helper colliding with built-in verb/global
  await assert.rejects(
    adapter.execute("h-collide", { code: "export async function read(x) { return x; }" }, undefined, undefined, h.makeCtx("tc-h-collide")),
    /collides with built-in codemode global\/verb/,
  );

  // 5b. Define helper in QuickJS -> auto-import in QuickJS AND Node 24 with 0% provider tools[] mutation
  const ctx1 = h.makeCtx("tc-h-def");
  const toolsBefore = ctx1.tools.map((x) => x.name);
  const defRes = await adapter.execute(
    "h-def",
    {
      code: [
        "export async function doubleTag(n: number, label: string) {",
        '  return `${label}:${n * 2}`;',
        "}",
        'return await doubleTag(5, "same");',
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx1,
  );
  assert.notEqual(defRes.isError, true, extractResultText(defRes));
  assert.deepEqual(ctx1.tools.map((x) => x.name), toolsBefore, "provider tools[] must remain 100% byte-identical");
  const defText = extractResultText(defRes);
  assert.match(defText, /\[helpers: doubleTag\]/);
  assert.ok(defText.includes("same:10"));

  // Auto-import in QuickJS (no explicit import!)
  const qUse = await adapter.execute("h-use-qjs", { code: 'return await doubleTag(21, "qjs");' }, undefined, undefined, h.makeCtx("tc-h-use-qjs"));
  assert.notEqual(qUse.isError, true, extractResultText(qUse));
  assert.match(extractResultText(qUse), /\[helpers: doubleTag\]/);
  assert.ok(extractResultText(qUse).includes("qjs:42"));

  // Auto-import in Node 24 (no explicit import!)
  const nUse = await adapter.execute("h-use-node", { interpreter: "node", code: 'return await doubleTag(7, "node");' }, undefined, undefined, h.makeCtx("tc-h-use-node"));
  assert.notEqual(nUse.isError, true, extractResultText(nUse));
  assert.match(extractResultText(nUse), /\[helpers: doubleTag\]/);
  assert.ok(extractResultText(nUse).includes("node:14"));

  // 5c. Helper importing node:zlib -> auto-promotes caller omitting `interpreter` from QuickJS to Node 24!
  const zippedB64 = zlib.gzipSync("hello-from-auto-promoted-node-zlib").toString("base64");
  const zDef = await adapter.execute(
    "h-zlib-def",
    {
      interpreter: "node",
      code: [
        'import zlib from "node:zlib";',
        "export async function unzipB64(b64: string) {",
        '  return zlib.gunzipSync(Buffer.from(b64, "base64")).toString("utf8");',
        "}",
      ].join("\n"),
    },
    undefined,
    undefined,
    h.makeCtx("tc-h-zlib-def"),
  );
  assert.notEqual(zDef.isError, true, extractResultText(zDef));

  // Caller omits `interpreter` -> auto-promoted to Node 24 and runs zlib cleanly!
  const zUse = await adapter.execute(
    "h-zlib-use",
    {
      code: "return { out: await unzipB64(String(data.b64)) };",
      data: { b64: zippedB64 },
    },
    undefined,
    undefined,
    h.makeCtx("tc-h-zlib-use"),
  );
  assert.notEqual(zUse.isError, true, extractResultText(zUse));
  assert.equal(zUse.details.interpreter, "node", "must auto-promote to interpreter: 'node' when helper imports node:zlib");
  assert.equal(parseTrailingJson(extractResultText(zUse)).out, "hello-from-auto-promoted-node-zlib");

  // 5d. // @persist workspace writes to git-common-dir workspace lib and shows sourceHash on first use in a fresh session!
  execFileSync("git", ["init", "-q"], { cwd: h.work });
  const wsHelperName = `wsHelper_${Date.now().toString(36)}`;
  t.after(() => {
    try { getSharedLibStore().remove({ name: wsHelperName, scope: "workspace" }, { cwd: h.work }); } catch {}
  });
  const wsDef = await adapter.execute(
    "h-ws-def",
    {
      code: `// @persist workspace\nexport const ${wsHelperName} = (x: number) => x + 100;`,
    },
    undefined,
    undefined,
    h.makeCtx("tc-h-ws-def"),
  );
  assert.notEqual(wsDef.isError, true, extractResultText(wsDef));
  assert.match(extractResultText(wsDef), new RegExp(`\\[helpers: ${wsHelperName} \\(workspace#[0-9A-F]{8}\\)\\]`));
  const wsFile = join(workspaceLibDir(h.work), `${wsHelperName}.json`);
  assert.equal(existsSync(wsFile), true, "workspace helper must persist under workspaceLibDir");

  // Fresh session uses workspace helper -> shows workspace#HASH on first use!
  const freshAdapter = createCodemodeAdapter(native, h.session, { sessionKey: `fresh-ws-${Date.now()}` });
  const freshCtx = {
    ...h.makeCtx("tc-h-ws-fresh"),
    sessionManager: { getSessionId: () => `fresh-ws-sess-${Date.now()}`, getBranch: () => [] },
  };
  const wsUse = await freshAdapter.execute("h-ws-use", { code: `return { val: ${wsHelperName}(23) };` }, undefined, undefined, freshCtx);
  assert.notEqual(wsUse.isError, true, extractResultText(wsUse));
  assert.match(extractResultText(wsUse), new RegExp(`\\[helpers: ${wsHelperName} \\(workspace#[0-9A-F]{8}\\)\\]`));
  assert.equal(parseTrailingJson(extractResultText(wsUse)).val, 123);
});

test("6. __jeito_project_return projects 10-file >60KB read batch into intact [PROJECTED outline of path#HASH] JSON without chopping, keeps ranged/small verbatim, and projects >20 non-read arrays", async (t) => {
  const h = makeHarness(t);
  const fileNames = [];
  const expectedHashes = new Map();
  for (let i = 1; i <= 10; i++) {
    const name = `mod-${i}.ts`;
    fileNames.push(name);
    const lines = [
      `export interface Config${i} { enabled: boolean; }`,
      `export function init${i}(cfg: Config${i}): number {`,
      ...Array.from({ length: 85 }, (_, k) => `  const padding_${k} = "${"p".repeat(65)}";`),
      `  return ${i};`,
      "}",
      `export class Service${i} { run() { return ${i}; } }`,
    ];
    const body = lines.join("\n");
    writeFileSync(join(h.work, name), body, "utf8");
    expectedHashes.set(name, computeCellHash(body));
  }
  writeFileSync(join(h.work, "tiny.ts"), "export const tiny = 1;\n", "utf8");

  // Direct unit check on __jeito_project_return + enforceCodemodeOutputCap
  const store = new EvidenceStore(`proj-test-${Date.now()}`);
  const bigBatch = fileNames.map((name) => {
    const body = readFileSync(join(h.work, name), "utf8");
    const hash = expectedHashes.get(name);
    const text = `[${name}#${hash}]\n` + body.split("\n").map((l, idx) => `${idx + 1}:${l}`).join("\n");
    return { ok: true, status: "success", path: name, hash, text, full: true, complete: true };
  });
  const rangedSmall = { ok: true, status: "success", path: "mod-1.ts:1..5", hash: expectedHashes.get("mod-1.ts"), text: "[mod-1.ts#11111111]\n1:export interface Config1 { enabled: boolean; }", full: false, complete: true };
  const extraArr = Array.from({ length: 35 }, (_, i) => ({ id: i, label: `row-${i}` }));
  const payload = { files: bigBatch, rangedSmall, extraArr };
  assert.ok(Buffer.byteLength(JSON.stringify(payload), "utf8") > 60_000, "test payload must exceed 60KB");

  const capped = enforceCodemodeOutputCap(
    { content: [{ type: "text", text: JSON.stringify(payload) }], details: {} },
    store,
    { hasBridge: true },
  );
  assert.equal(capped.details.truncated, true);
  const evId = capped.details.evidenceId;
  assert.match(evId, /^ev_[0-9a-f]{8}$/);

  const fullText = capped.content[0].text;
  assert.ok(Buffer.byteLength(fullText, "utf8") <= CODEMODE_MAX_OUTPUT_BYTES, "projected output must stay <= 42KB");
  const manifestIdx = fullText.indexOf("\n\n[evidence: ");
  assert.ok(manifestIdx > 0);
  const parsed = JSON.parse(fullText.slice(0, manifestIdx));
  assert.equal(parsed.files.length, 10, "all 10 files must survive intact");
  for (let i = 0; i < 10; i++) {
    const f = parsed.files[i];
    const name = fileNames[i];
    const hash = expectedHashes.get(name);
    assert.equal(f.hash, hash, `${name} hash must survive`);
    assert.equal(f.full, false, `${name} projected read must set full: false`);
    assert.equal(f.complete, false, `${name} projected read must set complete: false`);
    assert.equal(f.summarized, true, `${name} projected read must set summarized: true`);
    assert.equal(f.projected, "outline", `${name} projected read must set projected: "outline"`);
    assert.equal(f.authority, "outline_only", `${name} projected read must set authority: "outline_only"`);
    assert.equal(f.fullIn, evId);
    assert.ok(f.text.startsWith(`[PROJECTED outline of ${name}#${hash} · full in ${evId}]`), `unexpected outline header: ${f.text.slice(0, 120)}`);
    assert.ok(f.text.includes(`export function init${i + 1}`), `outline must include top-level function for ${name}`);
    assert.ok(f.text.split("\n").length <= 26, "outline must have header + <=25 lines");
  }
  assert.equal(parsed.complete, false, "parent payload containing projected reads must mark complete: false");
  // Ranged/small read stays verbatim!
  assert.equal(parsed.rangedSmall.projected, undefined);
  assert.equal(parsed.rangedSmall.text, rangedSmall.text);
  // 35-item non-read array projects to { __projectedArray: true, totalCount, head(5), tail(3), fullIn }!
  assert.deepEqual(parsed.extraArr, {
    __projectedArray: true,
    totalCount: 35,
    head: extraArr.slice(0, 5),
    tail: extraArr.slice(-3),
    fullIn: evId,
  });

  // Also test end-to-end through real QuickJS adapter returning a 10-file >60KB read batch!
  const native = await loadRealQuickJsNative(h.mockTools);
  const adapter = createCodemodeAdapter(native, h.session, { sessionKey: h.sessionId });
  const qRes = await adapter.execute(
    "proj-qjs",
    { code: `return await read(${JSON.stringify(fileNames)});` },
    undefined,
    undefined,
    h.makeCtx("tc-proj-qjs"),
  );
  assert.notEqual(qRes.isError, true, extractResultText(qRes));
  assert.equal(qRes.details.truncated, true);
  const qTxt = extractResultText(qRes);
  assert.ok(Buffer.byteLength(qTxt, "utf8") <= CODEMODE_MAX_OUTPUT_BYTES);
  for (const name of fileNames) {
    assert.ok(qTxt.includes(`[PROJECTED outline of ${name}#${expectedHashes.get(name)} · full in ${qRes.details.evidenceId}]`), `QuickJS output must keep projected outline for ${name}`);
  }
});

test("7. Opus 5.5 ergonomic fixes (fs.readText, unawaited-Promise hint, find/ls iteration, failed read .rawText clarity), // @patch cm-N#HASH check, replay journal resume:true, and textbook update", async (t) => {
  const h = makeHarness(t);
  writeFileSync(join(h.work, "hello.txt"), "hello-readText-body\n", "utf8");
  writeFileSync(join(h.work, "step1.txt"), "STEP_ONE\n", "utf8");
  writeFileSync(join(h.work, "step2.txt"), "STEP_TWO\n", "utf8");

  const native = await loadRealQuickJsNative(h.mockTools);
  const adapter = createCodemodeAdapter(native, h.session, { sessionKey: h.sessionId });

  // 7a. fs.readText + find/ls array/entries iteration in BOTH QuickJS and Node 24
  for (const interp of ["quickjs", "node"]) {
    const res = await adapter.execute(
      `ergo-ok-${interp}`,
      {
        interpreter: interp,
        code: [
          'const txt = await fs.readText("hello.txt");',
          'const found = await tools.find({ pattern: "*.ts" });',
          'const fMapped = found.map((p) => p.toUpperCase());',
          'const fSpread = [...found];',
          'const listed = await ls(".");',
          'const lMapped = listed.map((p) => "L:" + p);',
          "return { txt: txt.trim(), fMapped, fSpread, fEntries: found.entries, fComplete: found.complete, lMapped };",
        ].join("\n"),
      },
      undefined,
      undefined,
      h.makeCtx(`tc-ergo-${interp}`),
    );
    assert.notEqual(res.isError, true, extractResultText(res));
    const parsed = parseTrailingJson(extractResultText(res));
    assert.equal(parsed.txt, "hello-readText-body");
    assert.deepEqual(parsed.fMapped, ["A.TS", "B.TS"]);
    assert.deepEqual(parsed.fSpread, ["a.ts", "b.ts"]);
    assert.deepEqual(parsed.fEntries, ["a.ts", "b.ts"]);
    assert.equal(parsed.fComplete, true);
    assert.deepEqual(parsed.lMapped, ["L:alpha.ts", "L:beta.ts"]);
  }

  // 7b. Unawaited Promise hint on spill.get / tools.find in BOTH QuickJS and Node 24
  for (const interp of ["quickjs", "node"]) {
    const resSpill = await adapter.execute(
      `ergo-unawaited-spill-${interp}`,
      { interpreter: interp, code: 'const x = spill.get("ev_none"); return x.replace("a", "b");' },
      undefined,
      undefined,
      h.makeCtx(`tc-unawaited-spill-${interp}`),
    );
    assert.equal(resSpill.isError, true);
    assert.match(extractResultText(resSpill), /Hint: receiver is an unawaited Promise — add 'await' before calling \.map\(\)\/\.replace\(\)\/\.slice\(\)/);

    const resFind = await adapter.execute(
      `ergo-unawaited-find-${interp}`,
      { interpreter: interp, code: 'const x = tools.find({ pattern: "*.ts" }); return x.map(i => i);' },
      undefined,
      undefined,
      h.makeCtx(`tc-unawaited-find-${interp}`),
    );
    assert.equal(resFind.isError, true);
    assert.match(extractResultText(resFind), /Hint: receiver is an unawaited Promise — add 'await' before calling \.map\(\)\/\.replace\(\)\/\.slice\(\)/);
  }

  // 7c. Failed read .rawText gives real "Read failed (...): file not found ..." message instead of undefined.replace
  for (const interp of ["quickjs", "node"]) {
    const resMiss = await adapter.execute(
      `ergo-miss-${interp}`,
      { interpreter: interp, code: 'const r = await read("no-such-file.ts"); return r.rawText.replace("a", "b");' },
      undefined,
      undefined,
      h.makeCtx(`tc-miss-${interp}`),
    );
    assert.equal(resMiss.isError, true);
    const missTxt = extractResultText(resMiss);
    assert.match(missTxt, /Read failed \(no-such-file\.ts\): file not found: no-such-file\.ts/, `expected clear Read failed error, got:\n${missTxt}`);
  }

  // 7d. Optional #HASH staleness check on // @patch cm-N#HASH
  const savedSrc = "const x = 1;\nreturn x;";
  const exactHash = computeCellHash(savedSrc);
  const patchedOk = expandCodemodePatch(`// @patch cm-1#${exactHash}\nREPLACE 1:\n+const x = 2;`, () => savedSrc);
  assert.equal(patchedOk, "const x = 2;\nreturn x;");
  assert.throws(
    () => expandCodemodePatch("// @patch cm-1#DEADBEEF\nREPLACE 1:\n+const x = 2;", () => savedSrc),
    /Stale codemode cell hash for cm-1: expected #DEADBEEF/,
  );

  // 7e. Durable read-only tool-call replay journal on codemode({ id: "cm-N", action: ["run"], resume: true })!
  h.readCounts.clear();
  const longCellCode = [
    'const s1 = await tools.read({ path: "step1.txt:raw" });',
    'const s2 = await tools.read({ path: "step2.txt:raw" });',
    'if (data.failAtStep3) throw new Error("transient step 3 failure");',
    "return { s1: s1.text.trim(), s2: s2.text.trim() };",
  ].join("\n");

  const firstRun = await adapter.execute(
    "replay-1",
    { code: longCellCode, data: { failAtStep3: true } },
    undefined,
    undefined,
    h.makeCtx("tc-replay-1"),
  );
  assert.equal(firstRun.isError, true);
  const failedCellId = firstRun.details.cellId;
  assert.ok(failedCellId);
  assert.equal(h.readCounts.get("step1.txt"), 1);
  assert.equal(h.readCounts.get("step2.txt"), 1);

  // Resume the exact cell with resume: true -> step1 & step2 MUST replay from journal (0 new read tool calls!)
  const resumedRun = await adapter.execute(
    "replay-2",
    { id: failedCellId, action: ["run"], resume: true, data: { failAtStep3: false } },
    undefined,
    undefined,
    h.makeCtx("tc-replay-2"),
  );
  assert.notEqual(resumedRun.isError, true, extractResultText(resumedRun));
  assert.equal(h.readCounts.get("step1.txt"), 1, "step1.txt must be replayed from journal without calling read again");
  assert.equal(h.readCounts.get("step2.txt"), 1, "step2.txt must be replayed from journal without calling read again");
  assert.equal(resumedRun.details.replayedCalls, 2);
  const resumedText = extractResultText(resumedRun);
  assert.match(resumedText, /\[replay: replayed 2 cached read-only tool calls/);
  assert.deepEqual(parseTrailingJson(resumedText), { s1: "STEP_ONE", s2: "STEP_TWO" });

  // 7f. Textbook concisely mentions notebook carry-forward, export async function helper(), and // @patch _last
  assert.match(CARDS_TEXTBOOK, /auto-carry forward/i);
  assert.match(CARDS_TEXTBOOK, /export async function helper\(\)/);
  assert.match(CARDS_TEXTBOOK, /\/\/ @patch _last/);
});

test("8. BLOCKER B1-1: cross-cell export function/const closes over notebook variables, respects Cell 3 lexical rebinding, supports transitive helper chains, persists freeIdentifiers, and keeps 1:1 stack-trace line parity in BOTH QuickJS and Node 24", async (t) => {
  for (const interp of ["quickjs", "node"]) {
    const h = makeHarness(t);
    const native = await loadRealQuickJsNative(h.mockTools);
    const adapter = createCodemodeAdapter(native, h.session, { sessionKey: `${h.sessionId}-${interp}` });

    // Cell 1: define notebook var `files`, `sep`, and exported helpers (declaration + arrow + transitive chain)
    const c1 = await adapter.execute(
      `b1-1-c1-${interp}`,
      {
        interpreter: interp,
        code: [
          'const files = ["a", "b"];',
          'const sep = "|";',
          'export function listFiles() { return files.join(","); }',
          'export const listFilesArrow = () => files.join(sep);',
          'export function summarizeFiles() { return `S:${listFilesArrow()}`; }',
        ].join("\n"),
      },
      undefined,
      undefined,
      h.makeCtx(`tc-b1-1-c1-${interp}`),
    );
    assert.notEqual(c1.isError, true, `${interp} Cell 1 failed:\n${extractResultText(c1)}`);

    // Verify persisted cm-tools.json stores freeIdentifiers on helper records
    const sharedStore = getSharedCodemodeStore(h.session, h.makeCtx(`tc-b1-1-store-${interp}`), `${h.sessionId}-${interp}`);
    const toolsJsonPath = join(sharedStore.dir, "cm-tools.json");
    assert.ok(existsSync(toolsJsonPath), `${interp} must persist cm-tools.json at ${toolsJsonPath}`);
    const storedTools = JSON.parse(readFileSync(toolsJsonPath, "utf8"));
    assert.deepEqual(storedTools.listFiles?.freeIdentifiers, ["files"]);
    assert.deepEqual(storedTools.listFilesArrow?.freeIdentifiers?.slice().sort(), ["files", "sep"]);
    assert.deepEqual(storedTools.summarizeFiles?.freeIdentifiers, ["listFilesArrow"]);

    // Cell 2: call helpers WITHOUT mentioning `files` or `sep` directly -> transitive carry-forward must supply them!
    const c2 = await adapter.execute(
      `b1-1-c2-${interp}`,
      {
        interpreter: interp,
        code: "return { fn: listFiles(), arrow: listFilesArrow(), chain: summarizeFiles() };",
      },
      undefined,
      undefined,
      h.makeCtx(`tc-b1-1-c2-${interp}`),
    );
    assert.notEqual(c2.isError, true, `${interp} Cell 2 failed:\n${extractResultText(c2)}`);
    assert.deepEqual(parseTrailingJson(extractResultText(c2)), {
      fn: "a,b",
      arrow: "a|b",
      chain: "S:a|b",
    });

    // Cell 3: rebind `const files = ["x", "y"]` lexically -> helpers MUST see Cell 3's `files` AND carried `sep`!
    const c3 = await adapter.execute(
      `b1-1-c3-${interp}`,
      {
        interpreter: interp,
        code: [
          'const files = ["x", "y"];',
          "return { fn: listFiles(), arrow: listFilesArrow(), chain: summarizeFiles() };",
        ].join("\n"),
      },
      undefined,
      undefined,
      h.makeCtx(`tc-b1-1-c3-${interp}`),
    );
    assert.notEqual(c3.isError, true, `${interp} Cell 3 failed:\n${extractResultText(c3)}`);
    assert.deepEqual(parseTrailingJson(extractResultText(c3)), {
      fn: "x,y",
      arrow: "x|y",
      chain: "S:x|y",
    });

    // Cell 4: verify Cell 3's rebound `files` also persisted to subsequent cells
    const c4 = await adapter.execute(
      `b1-1-c4-${interp}`,
      {
        interpreter: interp,
        code: "return listFiles();",
      },
      undefined,
      undefined,
      h.makeCtx(`tc-b1-1-c4-${interp}`),
    );
    assert.notEqual(c4.isError, true, `${interp} Cell 4 failed:\n${extractResultText(c4)}`);
    assert.ok(extractResultText(c4).includes("x,y"), `${interp} Cell 4 expected x,y, got:\n${extractResultText(c4)}`);

    // Cell 5: verify 1:1 stack-trace line parity when a cell auto-imports a helper closing over a notebook var
    const c5 = await adapter.execute(
      `b1-1-c5-${interp}`,
      {
        interpreter: interp,
        code: [
          'const files = ["m", "n"];',
          'const preview = listFiles();',
          'throw new Error("line3-parity-check:" + preview);',
        ].join("\n"),
      },
      undefined,
      undefined,
      h.makeCtx(`tc-b1-1-c5-${interp}`),
    );
    assert.equal(c5.isError, true, `${interp} Cell 5 must fail on line 3`);
    const c5Txt = extractResultText(c5);
    assert.match(c5Txt, /line3-parity-check:m,n/, `${interp} Cell 5 must evaluate listFiles() with local files before throwing`);
    assert.match(c5Txt, /(?:codemode\.js|<input>|\.mjs):3(?:\b|:)/, `${interp} Cell 5 stack trace must keep 1:1 line 3 parity:\n${c5Txt}`);

    // Cell 6: local shadowing of an intermediate helper in a transitive chain must NOT throw duplicate-declaration SyntaxError
    const c6 = await adapter.execute(
      `b1-1-c6-${interp}`,
      {
        interpreter: interp,
        code: [
          'const listFilesArrow = () => "local-override";',
          "return summarizeFiles();",
        ].join("\n"),
      },
      undefined,
      undefined,
      h.makeCtx(`tc-b1-1-c6-${interp}`),
    );
    assert.notEqual(c6.isError, true, `${interp} Cell 6 failed:\n${extractResultText(c6)}`);
    assert.ok(extractResultText(c6).includes("S:local-override"), `${interp} Cell 6 expected S:local-override, got:\n${extractResultText(c6)}`);

    // Cell 7 (Node non-return mode): verify hoisted helpers also work without top-level return
    if (interp === "node") {
      const c7 = await adapter.execute(
        "b1-1-c7-node-noreturn",
        {
          interpreter: "node",
          code: [
            'const files = ["p", "q"];',
            'console.log("NO_RET:" + listFiles());',
          ].join("\n"),
        },
        undefined,
        undefined,
        h.makeCtx("tc-b1-1-c7-node-noreturn"),
      );
      assert.notEqual(c7.isError, true, `node Cell 7 failed:\n${extractResultText(c7)}`);
      assert.match(extractResultText(c7), /NO_RET:p,q/);
    }
  }
});

test("9. BLOCKER B1-2: __jeito_project_return sets full:false, complete:false, summarized:true, projected:'outline', authority:'outline_only' on projected reads AND handles circular JS objects with '[Circular]' without throwing", () => {
  // 9a. Direct __jeito_project_return on a whole-file overflow read object
  const longLines = [
    "[big.ts#ABCDEF12]",
    "1:export function alpha() { return 1; }",
    "2:export class Beta { run() {} }",
    ...Array.from({ length: 80 }, (_, i) => `${i + 3}:const pad_${i} = "${"x".repeat(55)}";`),
    "83:export const gamma = 42;",
  ].join("\n");
  const wholeRead = {
    ok: true,
    status: "success",
    path: "big.ts",
    hash: "ABCDEF12",
    text: longLines,
    rawText: longLines,
    full: true,
    complete: true,
    summarized: false,
  };
  const projected = __jeito_project_return(wholeRead, "ev_deadbeef");
  assert.equal(projected.full, false);
  assert.equal(projected.complete, false);
  assert.equal(projected.summarized, true);
  assert.equal(projected.projected, "outline");
  assert.equal(projected.authority, "outline_only");
  assert.equal(projected.fullIn, "ev_deadbeef");
  assert.equal(projected.hash, "ABCDEF12");
  assert.equal("rawText" in projected, false, "projected read must drop rawText");
  assert.ok(projected.text.startsWith("[PROJECTED outline of big.ts#ABCDEF12 · full in ev_deadbeef]"));

  // 9b. Direct __jeito_project_return on circular objects, mutual cycles, circular arrays, and shared DAG nodes
  const selfCycle = { name: "root" };
  selfCycle.self = selfCycle;
  const projectedSelf = __jeito_project_return(selfCycle, "ev_cyc1");
  assert.doesNotThrow(() => JSON.stringify(projectedSelf));
  assert.deepEqual(projectedSelf, { name: "root", self: "[Circular]" });

  const nodeA = { label: "A" };
  const nodeB = { label: "B", back: nodeA };
  nodeA.next = nodeB;
  const projectedMutual = __jeito_project_return(nodeA, "ev_cyc2");
  assert.doesNotThrow(() => JSON.stringify(projectedMutual));
  assert.deepEqual(projectedMutual, { label: "A", next: { label: "B", back: "[Circular]" } });

  const cycArr = [1, 2];
  cycArr.push(cycArr);
  const projectedArr = __jeito_project_return(cycArr, "ev_cyc3");
  assert.doesNotThrow(() => JSON.stringify(projectedArr));
  assert.deepEqual(projectedArr, [1, 2, "[Circular]"]);

  // Non-circular shared DAG reference MUST NOT be falsely marked [Circular]
  const sharedLeaf = { ok: true, id: 7 };
  const dag = { left: sharedLeaf, right: sharedLeaf };
  const projectedDag = __jeito_project_return(dag, "ev_dag1");
  assert.deepEqual(projectedDag, { left: { ok: true, id: 7 }, right: { ok: true, id: 7 } });

  // Circular property attached to a projected read object is also safely broken
  const cycRead = { ...wholeRead };
  cycRead.self = cycRead;
  const projectedCycRead = __jeito_project_return(cycRead, "ev_cycread");
  assert.doesNotThrow(() => JSON.stringify(projectedCycRead));
  assert.equal(projectedCycRead.self, "[Circular]");
  assert.equal(projectedCycRead.projected, "outline");
  assert.equal(projectedCycRead.authority, "outline_only");
});

test("10. Section-aware `==> text K/M <==` overflow splicing truncates cleanly at whole section boundaries without mid-line splicing", () => {
  const totalSections = 21;
  const sectionBodies = Array.from({ length: totalSections }, (_, idx) => {
    const k = idx + 1;
    const lines = Array.from({ length: 45 }, (_, ln) => `section_${k}_line_${ln + 1}: ${"z".repeat(48)}`);
    return `==> text ${k}/${totalSections} <==\n### section-${k}\n${lines.join("\n")}`;
  });
  const combined = `Script completed\nWall time 0.4 seconds\nOutput:\n\n${sectionBodies.join("\n")}`;
  assert.ok(Buffer.byteLength(combined, "utf8") > CODEMODE_MAX_OUTPUT_BYTES, "fixture must exceed 42KB");

  // 10a. Direct truncateSectionedTextToBytes / truncateStringToBytes preserves whole sections and omission marker
  const directCut = truncateStringToBytes(combined, 12_000, "ev_abcd1234");
  assert.ok(Buffer.byteLength(directCut, "utf8") <= 12_000, "direct truncated output must stay <= budget");
  assert.match(directCut, /\[sections \d+\.\.\d+ omitted — full output in ev_abcd1234\]/);
  // Every line in kept sections must belong to a section whose `==> text K/21 <==` header is present!
  const presentHeaders = new Set([...directCut.matchAll(/^==> text (\d+)\/21 <==$/gm)].map(m => Number(m[1])));
  assert.ok(presentHeaders.has(1), "first section header must be preserved");
  assert.ok(presentHeaders.has(21), "last section header must be preserved");
  for (const m of directCut.matchAll(/^section_(\d+)_line_(\d+):/gm)) {
    const secIdx = Number(m[1]);
    assert.ok(presentHeaders.has(secIdx), `line from section ${secIdx} leaked without its ==> text ${secIdx}/21 <== header!`);
  }
  // Verify section 21 starts cleanly at line 1 (never mid-line spliced into line 292!)
  assert.ok(directCut.includes("==> text 21/21 <==\n### section-21\nsection_21_line_1:"), "tail section must start cleanly from its header and line 1");

  // 10b. enforceCodemodeOutputCap emits `[sections A..B omitted — full output in ev_xxx]` and keeps all kept sections intact
  const store = new EvidenceStore(`section-cap-${Date.now()}`);
  const capped = enforceCodemodeOutputCap(
    { content: [{ type: "text", text: combined }], details: {} },
    store,
    { hasBridge: true },
  );
  assert.equal(capped.details.truncated, true);
  const evId = capped.details.evidenceId;
  assert.match(evId, /^ev_[0-9a-f]{8}$/);
  const text = capped.content[0].text;
  assert.ok(Buffer.byteLength(text, "utf8") <= CODEMODE_MAX_OUTPUT_BYTES, "capped output must stay <= 42KB");
  assert.match(text, new RegExp(`\\[sections \\d+\\.\\.\\d+ omitted — full output in ${evId}\\]`));
  assert.ok(!text.includes(" partial)"), "no section should be spliced partially when whole sections fit");
  const capHeaders = new Set([...text.matchAll(/^==> text (\d+)\/21 <==$/gm)].map(m => Number(m[1])));
  assert.ok(capHeaders.has(1) && capHeaders.has(21), "head and tail sections must be kept whole");
  for (const m of text.matchAll(/^section_(\d+)_line_(\d+):/gm)) {
    assert.ok(capHeaders.has(Number(m[1])), `enforceCodemodeOutputCap leaked orphan line from section ${m[1]}`);
  }

  // 10c. Oversized single first section still keeps its header intact and marks sections 2..M omitted
  const hugeTwo = [
    `==> text 1/3 <==\n${"a".repeat(8000)}`,
    `==> text 2/3 <==\n${"b".repeat(8000)}`,
    `==> text 3/3 <==\n${"c".repeat(8000)}`,
  ].join("\n");
  const tightCut = truncateSectionedTextToBytes(hugeTwo, 2_000, { evId: "ev_tight001" });
  assert.ok(tightCut && Buffer.byteLength(tightCut, "utf8") <= 2_000);
  assert.ok(tightCut.startsWith("==> text 1/3 <==\n"));
  assert.match(tightCut, /\[sections 2\.\.3 omitted — full output in ev_tight001\]/);
  assert.ok(!tightCut.includes("bbbb"), "section 2 must not leak when omitted");
});

test("10d. parseCodemodeTextSections & truncateSectionedTextToBytes support CRLF (\\r\\n) line endings cleanly", () => {
  const crlfSections = Array.from({ length: 6 }, (_, idx) => {
    const k = idx + 1;
    return `==> text ${k}/6 <==\r\nsection_${k}_body: ${"x".repeat(600)}`;
  });
  const crlfInput = `Script completed\r\nOutput:\r\n\r\n${crlfSections.join("\r\n")}\r\n`;
  const parsed = parseCodemodeTextSections(crlfInput);
  assert.equal(parsed.sections.length, 6, "must parse all 6 CRLF sections");
  assert.equal(parsed.prefix, "Script completed\nOutput:\n");
  assert.equal(parsed.sections[0].label, "1/6");
  assert.equal(parsed.sections[5].label, "6/6");
  assert.ok(!parsed.sections[0].text.includes("\r"), "normalized section text must not retain CR");
  const expectedHeader = "==> text 2/6 <==";
  assert.equal(
    Buffer.from(crlfInput, "utf8").subarray(parsed.sections[1].startByte, parsed.sections[1].startByte + expectedHeader.length).toString("utf8"),
    expectedHeader,
    "startByte must align to exact byte offset in CRLF buffer",
  );

  const cut = truncateSectionedTextToBytes(crlfInput, 1_800, { evId: "ev_crlf0001" });
  assert.ok(cut !== null, "CRLF multi-section input must truncate cleanly via section splitter");
  assert.ok(Buffer.byteLength(cut, "utf8") <= 1_800, "CRLF truncated output must stay <= budget");
  assert.match(cut, /==> text 1\/6 <==/);
  assert.match(cut, /==> text 6\/6 <==/);
  assert.match(cut, /\[sections \d+\.\.\d+ omitted — full output in ev_crlf0001\]/);
});
