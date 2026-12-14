import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { ShellSession } from "./shell-session.ts";
import { createCodemodeAdapter, registerShellBridgeOps } from "./codemode-adapter.ts";
import { resolveCodemodeStateDir } from "./codemode-store.ts";
import { resolvePackageTestRunner, runProbeTest } from "./codemode-probe.ts";
import { CARDS_HEADER, CARDS_TEXTBOOK } from "./codemode-textbook.ts";
import { leanCtxPaths, normalizeLeanCtxHints, formatLeanCtxElisionNotice } from "./lean-ctx-runtime.mjs";
import * as shellOutput from "./shell-output.mjs";
import registerShellExtension, { computeSnapshotTag, hydrateBashFailureStackContext } from "./index.ts";
import { registerReadTool } from "../codeweave-pi/src/tools/read.ts";
import { computeTag as codeweaveComputeTag } from "../codeweave-pi/src/core/snapshot-store.ts";

async function loadRealQuickJsNative() {
  try {
    const globalPiIndex = join(
      dirname(dirname(process.execPath)),
      "lib",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "index.js",
    );
    const piSdk = existsSync(globalPiIndex)
      ? await import(pathToFileURL(globalPiIndex).href)
      : await import("@earendil-works/pi-coding-agent");
    if (typeof piSdk?.createCodemodeExtension !== "function") return null;
    let captured;
    piSdk.createCodemodeExtension()({
      registerTool(def) { captured = def; },
      on() {},
      registerCommand() {},
      getThinkingLevel() { return "medium"; },
      getAllTools() { return []; },
      getPendingNamespaces() { return []; },
    });
    return captured ?? null;
  } catch {
    return null;
  }
}

function makeFakeLeanRuntime(root, body) {
  const paths = leanCtxPaths(root);
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.binary, body ?? `#!/bin/sh\nexec "$LEAN_CTX_SHELL" "$@"\n`, { mode: 0o755 });
  chmodSync(paths.binary, 0o755);
  return paths;
}

function parseJsonFromResult(res) {
  if (res?.structuredContent?.value && typeof res.structuredContent.value === "object") {
    return res.structuredContent.value;
  }
  const text = (res?.content ?? [])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  assert.ok(start >= 0 && end > start, `expected JSON payload in result:\n${text}`);
  return JSON.parse(text.slice(start, end + 1));
}

test("1. Shared Prelude Conformance Suite runs identically on v8, quickjs, and node", async (t) => {
  const realNative = await loadRealQuickJsNative();
  assert.ok(realNative, "real Pi QuickJS native codemode must be available for conformance testing");

  const work = mkdtempSync(join(tmpdir(), "jeito-prelude-conform-"));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-prelude-lean-"));
  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const pkgPayload = { name: "conform-app", version: "9.8.7", enabled: true };
  const sampleText = "alpha=1\nbeta=2\ngamma=3\n";
  writeFileSync(join(work, "package.json"), JSON.stringify(pkgPayload, null, 2), "utf8");
  writeFileSync(join(work, "sample.txt"), sampleText, "utf8");

  let readToolDef;
  registerReadTool({
    registerTool(def) { if (def.name === "read") readToolDef = def; },
    on() {},
  });
  assert.ok(readToolDef, "read tool must register");

  // Exact same prelude contract script run across ALL THREE interpreters!
  const conformanceCode = [
    `const s = await fs.read("sample.txt");`,
    `const pkg = await fs.readJson("package.json");`,
    `const rawObj = await read("sample.txt:raw");`,
    `const rawEnumerable = Object.prototype.propertyIsEnumerable.call(rawObj, "rawText");`,
    `const rawInKeys = Object.keys(rawObj).includes("rawText");`,
    `const shRes = await sh("echo hi");`,
    `const lastBash = await frames.last("bash");`,
    `return {`,
    `  fsReadIsString: typeof s === "string",`,
    `  fsReadHasAlpha: typeof s === "string" && s.includes("alpha=1"),`,
    `  pkgName: pkg?.name,`,
    `  pkgVersion: pkg?.version,`,
    `  pkgHasEnvelope: Object.prototype.hasOwnProperty.call(pkg ?? {}, "ok"),`,
    `  rawTextType: typeof rawObj?.rawText,`,
    `  rawTextHasBeta: typeof rawObj?.rawText === "string" && rawObj.rawText.includes("beta=2"),`,
    `  rawEnumerable,`,
    `  rawInKeys,`,
    `  shOutputHasHi: typeof shRes?.output === "string" && shRes.output.includes("hi"),`,
    `  lastBashHasHi: JSON.stringify(lastBash ?? "").includes("hi"),`,
    `  dataThreshold: globalThis.data?.threshold,`,
    `  dataTag: globalThis.data?.tag,`,
    `};`,
  ].join("\n");

  const inputData = { threshold: 42, tag: "conform" };
  const interpreters = ["v8", "quickjs", "node"];
  const sessionsToClean = [];

  t.after(async () => {
    for (const s of sessionsToClean) {
      await s.session.dispose().catch(() => {});
      rmSync(resolveCodemodeStateDir({ sessionId: s.sessionId }), { recursive: true, force: true });
    }
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
  });

  const resultsByInterp = {};
  for (const interp of interpreters) {
    const sessionId = `conform-${interp}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
    session.setSessionId(sessionId);
    sessionsToClean.push({ session, sessionId });
    registerShellBridgeOps({ session, fallbackSessionKey: sessionId });

    const adapter = createCodemodeAdapter(realNative, session, {
      sessionKey: sessionId,
      defaultInterpreter: "v8",
      foregroundWaitSeconds: 30,
    });

    const ctx = {
      cwd: work,
      toolCallId: `tc-conform-${interp}`,
      sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
      modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
      retainToolCalls() {
        const ac = new AbortController();
        return { signal: ac.signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} };
      },
      tools: [
        { name: "read", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } },
        { name: "bash", description: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
      ],
      async executeTool(name, args, opts) {
        if (name === "read") {
          const result = await readToolDef.execute(`r-${interp}`, args, opts?.signal, undefined, { cwd: work, sessionManager: { getSessionId: () => sessionId } });
          return { toolCall: { id: `r-${interp}`, name: "read", arguments: args }, isError: Boolean(result?.isError), result };
        }
        if (name === "bash") {
          const result = await session.executeBash(args, opts?.signal, { cwd: work, sessionManager: { getSessionId: () => sessionId } }, { insideCodemode: true });
          return { toolCall: { id: `b-${interp}`, name: "bash", arguments: args }, isError: Boolean(result?.isError), result };
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    const res = await adapter.execute(
      `conform-${interp}`,
      { interpreter: interp, data: inputData, code: conformanceCode },
      undefined,
      undefined,
      ctx,
    );
    assert.notEqual(res.isError, true, `[${interp}] failed:\n${res.content?.map((b) => b.text).join("\n")}`);
    const parsed = parseJsonFromResult(res);
    resultsByInterp[interp] = parsed;

    assert.equal(parsed.fsReadIsString, true, `[${interp}] fs.read must return string`);
    assert.equal(parsed.fsReadHasAlpha, true, `[${interp}] fs.read must return file content`);
    assert.equal(parsed.pkgName, "conform-app", `[${interp}] fs.readJson must return parsed object`);
    assert.equal(parsed.pkgVersion, "9.8.7", `[${interp}] fs.readJson version mismatch`);
    assert.equal(parsed.pkgHasEnvelope, false, `[${interp}] fs.readJson must not wrap in {ok,value}`);
    assert.equal(parsed.rawTextType, "string", `[${interp}] read(':raw').rawText must be string`);
    assert.equal(parsed.rawTextHasBeta, true, `[${interp}] read(':raw').rawText must contain raw bytes`);
    assert.equal(parsed.rawEnumerable, true, `[${interp}] read(':raw').rawText must be enumerable`);
    assert.equal(parsed.rawInKeys, true, `[${interp}] read(':raw').rawText must appear in Object.keys()`);
    assert.equal(parsed.shOutputHasHi, true, `[${interp}] sh('echo hi').output must contain 'hi'`);
    assert.equal(parsed.lastBashHasHi, true, `[${interp}] sh('echo hi') must record to frames.last('bash')`);
    assert.equal(parsed.dataThreshold, 42, `[${interp}] globalThis.data.threshold must resolve`);
    assert.equal(parsed.dataTag, "conform", `[${interp}] globalThis.data.tag must resolve`);
  }

  assert.deepEqual(resultsByInterp.v8, resultsByInterp.quickjs, "v8 and quickjs prelude results must be identical");
  assert.deepEqual(resultsByInterp.v8, resultsByInterp.node, "v8 and node prelude results must be identical");
});

test("2. 3-day session temp-wrapper self-heal recovers from deleted launcher and evicted session root dir", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-selfheal-work-"));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-selfheal-lean-"));
  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  t.after(async () => {
    await session.dispose().catch(() => {});
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
  });

  // 2a. Evict ONLY the launcher wrapper script
  assert.equal(existsSync(session.launcher), true);
  unlinkSync(session.launcher);
  assert.equal(existsSync(session.launcher), false);
  const res1 = await session.executeBash({ command: "echo HEALED_LAUNCHER", mode: "raw" }, undefined, { cwd: work });
  assert.notEqual(res1.isError, true, res1.content.map((b) => b.text).join("\n"));
  assert.match(res1.structuredContent.output, /HEALED_LAUNCHER/);
  assert.equal(existsSync(session.launcher), true);

  // 2b. Evict the ENTIRE /var/folders/.../T/jeito-shell-* directory tree (macOS 3-day tmpwatch)
  rmSync(session.root, { recursive: true, force: true });
  assert.equal(existsSync(session.root), false);
  const res2 = await session.executeBash({ command: "echo HEALED_ROOT_DIR", mode: "auto" }, undefined, { cwd: work });
  assert.notEqual(res2.isError, true, res2.content.map((b) => b.text).join("\n"));
  assert.match(res2.structuredContent.output, /HEALED_ROOT_DIR/);
  assert.equal(existsSync(session.root), true);
  assert.equal(existsSync(session.launcher), true);
});

test("3. Ambient live [heap:] + iterate: // @patch cm-N footer & [STALE: ...] on disk mtime advance", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-heap-footer-"));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-heap-lean-"));
  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const sessionId = `heap-footer-${Date.now()}`;
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session, fallbackSessionKey: sessionId });

  writeFileSync(join(work, "mod.ts"), `export const FACTOR = 10;\n`, "utf8");

  t.after(async () => {
    await session.dispose().catch(() => {});
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
    rmSync(resolveCodemodeStateDir({ sessionId }), { recursive: true, force: true });
  });

  const adapter = createCodemodeAdapter(
    {
      name: "codemode",
      label: "Codemode",
      description: "stub",
      parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
      async execute() { return { content: [{ type: "text", text: "{}" }], details: {} }; },
      reachesTools() { return "all"; },
    },
    session,
    { sessionKey: sessionId, defaultInterpreter: "v8", foregroundWaitSeconds: 30 },
  );

  const ctx = {
    cwd: work,
    toolCallId: "tc-heap",
    sessionManager: { getSessionId: () => sessionId },
    retainToolCalls: () => ({ release() {} }),
  };

  // Cell 1: declares a 10.2KB string + exported function -> receipt must surface live [heap:] + iterate: // @patch cm-1
  const c1 = await adapter.execute(
    "heap-1",
    {
      interpreter: "v8",
      code: [
        `import { FACTOR } from "./mod.ts";`,
        `const spec = "a".repeat(10_445);`,
        `export function runCheck() { return spec.length + FACTOR; }`,
        `return runCheck();`,
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(c1.isError, true, c1.content.map((b) => b.text).join("\n"));
  const c1Text = c1.content.map((b) => b.text).join("\n");
  assert.match(c1Text, /\[cm-1#[0-9A-F]{8} · 4L · frame: cm:1 · heap: [^\]]+ · iterate: \/\/ @patch cm-1\]/);
  assert.match(c1Text, /spec\(10\.2KB\)/);
  assert.match(c1Text, /runCheck\(\)/);

  // Cell 2: >=20L cell with no new bindings still shows existing live [heap:] + iterate: // @patch cm-2
  const filler = Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`).join("\n");
  const c2 = await adapter.execute(
    "heap-2",
    { interpreter: "v8", code: `${filler}\nreturn runCheck();` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(c2.isError, true);
  const c2Text = c2.content.map((b) => b.text).join("\n");
  assert.match(c2Text, /\[cm-2#[0-9A-F]{8} · 21L · frame: cm:2 · heap: [^\]]+ · iterate: \/\/ @patch cm-2\]/);
  assert.match(c2Text, /spec\(10\.2KB\)/);
  assert.match(c2Text, /runCheck\(\)/);

  // Advance mod.ts mtime on disk without calling notifyRepoMutation -> next eval stamps [stale-frame: mod.ts edited ...]
  const modPath = join(work, "mod.ts");
  writeFileSync(modPath, `export const FACTOR = 99;\n`, "utf8");
  const future = new Date(Date.now() + 5_000);
  utimesSync(modPath, future, future);

  const c3 = await adapter.execute(
    "heap-3",
    { interpreter: "v8", code: `return runCheck();` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(c3.isError, true);
  const c3Text = c3.content.map((b) => b.text).join("\n");
  assert.match(c3Text, /\[stale-frame: mod\.ts edited \(note: await import\(\) auto-reloads fresh disk bytes\)\]/, `expected mtime staleness marker in receipt:\n${c3Text}`);
});

test("4. Zero-round-trip bash failure stack #HASH hydrator (max 2 files, ±3L, exclusions, SnapshotStore parity, hookArbiter)", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-bash-hydrate-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(join(work, "node_modules", "dep"), { recursive: true });

  const fileA = Array.from({ length: 12 }, (_, i) => `export const a${i + 1} = ${i + 1};`).join("\n") + "\n";
  const fileB = Array.from({ length: 12 }, (_, i) => `export const b${i + 1} = ${i + 1};`).join("\n") + "\n";
  const fileC = Array.from({ length: 12 }, (_, i) => `export const c${i + 1} = ${i + 1};`).join("\n") + "\n";
  writeFileSync(join(work, "src", "a.ts"), fileA, "utf8");
  writeFileSync(join(work, "src", "b.ts"), fileB, "utf8");
  writeFileSync(join(work, "src", "c.ts"), fileC, "utf8");
  writeFileSync(join(work, "node_modules", "dep", "index.js"), "throw new Error('dep');\n", "utf8");
  writeFileSync(join(work, ".env"), "SECRET_KEY=supersecret\n", "utf8");
  writeFileSync(join(work, "binary.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));

  // Digest parity with codeweave-pi SnapshotStore
  const expectedTagA = codeweaveComputeTag(fileA);
  const expectedTagB = codeweaveComputeTag(fileB);
  assert.equal(computeSnapshotTag(fileA), expectedTagA);
  assert.equal(computeSnapshotTag(fileB), expectedTagB);

  const stackOutput = [
    `Error: boom`,
    `    at dep (node_modules/dep/index.js:1:1)`,
    `    at env (.env:1:1)`,
    `    at bin (binary.dat:1:1)`,
    `    at fnA (src/a.ts:6:5)`,
    `    at fnB (src/b.ts:8:3)`,
    `    at fnC (src/c.ts:4:2)`,
  ].join("\n");

  const recordedBridgeCalls = [];
  const bridgeSym = Symbol.for("pi.agent.jeito.snapshotAuthority.v1");
  const prevBridge = globalThis[bridgeSym];
  globalThis[bridgeSym] = {
    recordSnapshotAuthority(canonPath, text, lines) {
      recordedBridgeCalls.push({ canonPath, lines: [...lines] });
      return { tag: computeSnapshotTag(text), digest: computeSnapshotTag(text).repeat(8) };
    },
  };
  t.after(() => {
    if (prevBridge === undefined) delete globalThis[bridgeSym];
    else globalThis[bridgeSym] = prevBridge;
  });

  // 4a. Hydrates max 2 workspace files (a.ts and b.ts, skipping node_modules/.env/binary/3rd file c.ts) with ±3L
  const hydrated = hydrateBashFailureStackContext(stackOutput, work);
  assert.ok(hydrated);
  assert.equal(hydrated.failureContext.length, 2, "must cap at 2 distinct workspace files");
  assert.equal(hydrated.failureContext[0].path, "src/a.ts");
  assert.equal(hydrated.failureContext[0].hash, expectedTagA);
  assert.equal(hydrated.failureContext[1].path, "src/b.ts");
  assert.equal(hydrated.failureContext[1].hash, expectedTagB);
  // ±3L around line 6 -> lines 3..9 (7 lines)
  assert.equal(hydrated.failureContext[0].excerpt.split("\n").length, 7);
  assert.match(hydrated.text, new RegExp(`\\[src/a\\.ts#${expectedTagA}\\]\\n3:export const a3`));
  assert.match(hydrated.text, /9:export const a9/);
  assert.doesNotMatch(hydrated.text, /10:export const a10/);
  assert.doesNotMatch(hydrated.text, /node_modules|\.env|binary\.dat|src\/c\.ts/);
  assert.equal(recordedBridgeCalls.length, 2, "must seed SnapshotStore via recordSnapshotAuthority");

  // 4b. Skips files already fresh in SnapshotStore cache, moving on to c.ts
  const freshMap = new Map();
  const realA = join(work, "src", "a.ts");
  const hydrated2 = hydrateBashFailureStackContext(stackOutput, work, {
    freshTagsByPath: freshMap,
  });
  assert.equal(hydrated2.failureContext.length, 2);
  // Second pass with same freshMap skips a.ts & b.ts and hydrates c.ts
  const hydrated3 = hydrateBashFailureStackContext(stackOutput, work, {
    freshTagsByPath: freshMap,
  });
  assert.ok(hydrated3);
  assert.equal(hydrated3.failureContext.length, 1);
  assert.equal(hydrated3.failureContext[0].path, "src/c.ts");
  assert.ok(existsSync(realA));

  // 4c. Respects globalThis[Symbol.for("pi.jeito.hookArbiter.v1")] in tool_result handler
  const handlers = new Map();
  registerShellExtension({
    registerTool() {},
    registerEntryRenderer() {},
    on(name, fn) { handlers.set(name, fn); },
    appendEntry() {},
  });
  const toolResultHandler = handlers.get("tool_result");
  assert.ok(toolResultHandler);

  const arbiterSym = Symbol.for("pi.jeito.hookArbiter.v1");
  const prevArbiter = globalThis[arbiterSym];
  globalThis[arbiterSym] = {
    claim(_id, category) { return category !== "failure-hydration"; },
  };
  try {
    const blocked = await toolResultHandler(
      {
        toolCallId: "tc-arbiter-block",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: stackOutput }],
        details: { exitCode: 1, cwd: work },
      },
      { cwd: work, sessionManager: { getSessionId: () => `arb-${Date.now()}` } },
    );
    const blockedText = (blocked?.content ?? []).map((b) => b.text).join("\n");
    assert.doesNotMatch(blockedText, /\[failure-context\]/, "must respect hookArbiter denial");
  } finally {
    if (prevArbiter === undefined) delete globalThis[arbiterSym];
    else globalThis[arbiterSym] = prevArbiter;
  }

  // Without arbiter block, tool_result appends [failure-context] with [src/a.ts#HASH]
  const allowed = await toolResultHandler(
    {
      toolCallId: "tc-arbiter-allow",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: stackOutput }],
      details: { exitCode: 1, cwd: work },
    },
    { cwd: work, sessionManager: { getSessionId: () => `arb-ok-${Date.now()}` } },
  );
  const allowedText = (allowed?.content ?? []).map((b) => b.text).join("\n");
  assert.match(allowedText, new RegExp(`\\[failure-context\\][\\s\\S]*\\[src/a\\.ts#${expectedTagA}\\]`));
});

test("5. Structure-gated lean-ctx, source runtime hint fix, elision stamp, and general package.json/pyproject runner resolution", async (t) => {
  // 5a. sanitizeLeanCtxText removed from shell-output.mjs; normalizeLeanCtxHints lives in lean-ctx-runtime.mjs
  assert.equal("sanitizeLeanCtxText" in shellOutput, false, "sanitizeLeanCtxText band-aid must be deleted from shell-output.mjs");
  assert.equal(
    normalizeLeanCtxHints("8 lines hidden). Use ctx_shell(raw=true) for full output]"),
    '8 lines hidden). Use bash({ mode: "raw" }) for full output]',
  );
  assert.equal(
    formatLeanCtxElisionNotice(140, "sh:3"),
    '[elided 140L · full: frame:sh:3 or bash({ mode: "raw" })]',
  );

  // 5b. Universal size & structure gates
  assert.equal(shellOutput.shouldPreserveVerbatimOutput(Array.from({ length: 45 }, (_, i) => `L${i}`).join("\n")), true);
  assert.equal(shellOutput.shouldPreserveVerbatimOutput(Array.from({ length: 60 }, (_, i) => `L${i}`).join("\n")), false);
  assert.equal(shellOutput.shouldPreserveVerbatimOutput(JSON.stringify({ rows: Array.from({ length: 80 }, (_, i) => i) }, null, 2)), true);
  assert.equal(shellOutput.shouldPreserveVerbatimOutput(`<?xml version="1.0"?>\n<root>\n${"<item/>\n".repeat(60)}</root>`), true);
  assert.equal(shellOutput.shouldPreserveVerbatimOutput(`<svg viewBox="0 0 100 100">\n${"<path d='M0 0'/>\n".repeat(60)}</svg>`), true);
  assert.equal(shellOutput.shouldPreserveVerbatimOutput(`diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n${" ctx\n".repeat(60)}`), true);

  // 5c. Live elision stamp on large (>45L, >12KB) compressed log via fake lean-ctx binary
  const work = mkdtempSync(join(tmpdir(), "jeito-lean-elide-"));
  const fakeLeanBin = join(work, "fake-lean-ctx.mjs");
  writeFileSync(
    fakeLeanBin,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const stateDir = process.env.LEAN_CTX_STATE_DIR;
if (stateDir) {
  const teeDir = join(stateDir, "tee");
  mkdirSync(teeDir, { recursive: true });
  const raw = Array.from({ length: 200 }, (_, i) => "log-line-" + (i + 1) + "-" + "x".repeat(80)).join("\\n") + "\\n";
  writeFileSync(join(teeDir, "run.log"), raw);
}
process.stdout.write("log-line-1\\nlog-line-200\\nUse ctx_shell(raw=true) for full output\\n[lean-ctx: saved 95%]\\n");
`,
    { mode: 0o755 },
  );
  chmodSync(fakeLeanBin, 0o755);

  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: fakeLeanBin });
  t.after(async () => {
    await session.dispose().catch(() => {});
    rmSync(work, { recursive: true, force: true });
  });

  const elidedRes = await session.executeBash({ command: "echo big-stream", mode: "auto" }, undefined, { cwd: work });
  assert.notEqual(elidedRes.isError, true);
  const outText = elidedRes.content.map((b) => b.text).join("\n");
  assert.doesNotMatch(outText, /ctx_shell/, "upstream ctx_shell hint must be rewritten at runtime boundary");
  assert.match(outText, /bash\(\{ mode: "raw" \}\)/);
  assert.match(outText, /\[elided 197L · full: frame:sh:last or bash\(\{ mode: "raw" \}\)\]/);
  assert.equal(elidedRes.details.leanElidedLines, 197);

  // 5d. General package.json#scripts & pyproject.toml runner resolution
  const pyRepo = mkdtempSync(join(tmpdir(), "jeito-py-runner-"));
  const unitRepo = mkdtempSync(join(tmpdir(), "jeito-unit-runner-"));
  t.after(() => {
    rmSync(pyRepo, { recursive: true, force: true });
    rmSync(unitRepo, { recursive: true, force: true });
  });
  writeFileSync(join(pyRepo, "pyproject.toml"), `[tool.pytest.ini_options]\ntestpaths = ["tests"]\n`, "utf8");
  assert.equal(resolvePackageTestRunner("def test_ok(): assert True", undefined, pyRepo, pyRepo).runner, "pytest");

  mkdirSync(join(unitRepo, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(unitRepo, "node_modules", ".bin", "custom-test"), "#!/bin/sh\necho OK:$*\n", { mode: 0o755 });
  chmodSync(join(unitRepo, "node_modules", ".bin", "custom-test"), 0o755);
  writeFileSync(join(unitRepo, "package.json"), JSON.stringify({
    name: "unit-repo",
    scripts: {
      "test:unit": "NODE_ENV=test custom-test --bail --watch",
      test: "other-runner",
    },
  }), "utf8");
  const resolved = resolvePackageTestRunner("test('x', () => {})", "src/a.ts", unitRepo, unitRepo);
  assert.equal(resolved.runner, "script");
  assert.equal(resolved.binName, "custom-test");
  assert.equal(resolved.scriptName, "test:unit");
  assert.deepEqual(resolved.baseArgs, ["--bail"], "must strip --watch while preserving non-watch flags");

  const runRes = await runProbeTest({ cwd: unitRepo, code: "test('ok', () => {});\n", near: "src/a.ts", baseDiff: false });
  assert.equal(runRes.ok, true, runRes.output);
  assert.equal(runRes.runner, "script");
  assert.match(runRes.output, /OK:--bail/);
});

test("6. Textbook & bash/jobs descriptions promote V8 REPL + [heap:] + @patch + {{@...}} + @ping with zero capability loss", () => {
  // CARDS_HEADER fixes stale QuickJS default text and promotes V8 REPL
  assert.match(CARDS_HEADER, /persistent Node 24 V8 REPL/i);
  assert.match(CARDS_HEADER, /interpreter: "v8"/);
  assert.doesNotMatch(CARDS_HEADER, /executed in QuickJS/);

  // Section 1 (first 30 lines of CARDS_TEXTBOOK) leads with V8 REPL + [heap:] + @patch + {{@...}} + @ping + probe.test/tx.fork
  const first30 = CARDS_TEXTBOOK.split("\n").slice(0, 30).join("\n");
  assert.match(first30, /LIVE NODE 24 V8 REPL/i);
  assert.match(first30, /\[heap:/);
  assert.match(first30, /@patch cm-3:10\.\.30/);
  assert.match(first30, /\{\{@<ns>:<selector>\}\}/);
  assert.match(first30, /@ping/);
  assert.match(first30, /probe\.test\(spec, \{ baseDiff: true \}\)/);
  assert.match(first30, /tx\.fork\(/);
  assert.doesNotMatch(CARDS_TEXTBOOK, /world\("HEAD"\)/, "phantom world(\"HEAD\") must not appear in CARDS_TEXTBOOK");
  assert.match(first30, /2–5L assumptions alone before embedding in >=80L scripts/);

  // Zero organ or capability card removed
  for (const card of [
    "probe.test(",
    "probe.promote(",
    "tx.fork(",
    "verify.race(",
    "ego.run(",
    "tools.refs(",
    "web_search",
    "frames.last(",
    "s1.rank(",
    "ShapeDigest v2",
  ]) {
    assert.ok(CARDS_TEXTBOOK.includes(card), `CARDS_TEXTBOOK must retain ${card}`);
  }

  // bash & jobs descriptions
  const registered = new Map();
  registerShellExtension({
    registerTool(def) { registered.set(def.name, def); },
    registerEntryRenderer() {},
    on() {},
    appendEntry() {},
  });
  const bashDesc = registered.get("bash").description;
  const jobsDesc = registered.get("jobs").description;
  assert.match(bashDesc, /^Run shell commands with zero-copy `stdin: "\{\{@<ns>:<selector>\}\}"`/);
  assert.match(bashDesc, /# @patch sh-N:A\.\.B/);
  assert.match(bashDesc, /background: true.*jobs\(\{ untilMatch \}\)/);
  assert.match(jobsDesc, /untilMatch/);
  assert.match(jobsDesc, /ids.*mode: 'all' \| 'any'/);
  assert.match(jobsDesc, /signal: 'term'/);
  assert.doesNotMatch(jobsDesc, /nativeUpdate|nativeResult/, "jobs.description must stay free of internal plumbing jargon");
});
