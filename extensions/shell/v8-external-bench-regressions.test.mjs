import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ShellSession } from "./shell-session.ts";
import { createCodemodeAdapter, getCodemodeBridge, registerShellBridgeOps } from "./codemode-adapter.ts";
import { getEvidenceStore } from "./codemode-evidence.ts";
import { getCodemodeCellStore, resolveCodemodeStateDir } from "./codemode-store.ts";
import { buildFailureFooter, expandCodemodePatchWithMeta, parseLineRangeSpec, validatePatchedJsTsSyntax } from "./codemode-patch.ts";
import { createSh, ShResult } from "./sh-template.ts";
import { runProbeTest } from "./codemode-probe.ts";
import { resolvePythonRuntimeBin } from "./codemode-node-bridge.ts";
import { CARDS_HEADER, CARDS_TEXTBOOK } from "./codemode-textbook.ts";
import { V8ReplClient } from "./v8-repl-client.ts";
import { createV8ReplHostToolHandler } from "./codemode-v8-host.ts";
import { CodemodeLibStore } from "./codemode-lib.ts";
import { isMangledLeanOutput, shouldBypassLeanCtxForAuto, shouldPreserveVerbatimOutput } from "./shell-output.mjs";
import { leanCtxPaths, normalizeLeanCtxHints } from "./lean-ctx-runtime.mjs";
import { registerReadTool } from "../codeweave-pi/src/tools/read.ts";
import { executeWrite } from "../codeweave-pi/src/core/write-core.ts";
import { probeTestInWorld } from "../codeweave-pi/src/core/world-engine.ts";
import { resolvePlaybooksDir } from "../guidepin/rehydrate-and-playbooks.ts";
import { createCompletionClaimGate, formatUnresolvedFailedTestsWarning } from "../guidepin/completion-claim-gate.ts";
import { default as registerShellExtension } from "./index.ts";
import { default as registerCodeweaveExtension } from "../codeweave-pi/index.ts";

function makeFakeLeanRuntime(root) {
  const paths = leanCtxPaths(root);
  mkdirSync(paths.root, { recursive: true });
  const fakeBin = `#!/bin/sh\nexec "$LEAN_CTX_SHELL" "$@"\n`;
  writeFileSync(paths.binary, fakeBin, { mode: 0o755 });
  const hash = createHash("sha256").update(fakeBin).digest("hex");
  writeFileSync(paths.ready, JSON.stringify({ binarySha256: hash }), { mode: 0o600 });
  return paths;
}

function makeStubNative() {
  return {
    name: "codemode",
    label: "codemode",
    description: "stub",
    parameters: { type: "object", properties: { code: { type: "string" } } },
    async execute() {
      return { content: [{ type: "text", text: "stub" }], details: {} };
    },
  };
}

test("1 & 2. V8 host fs.read (plain string), fs.readJson (unwrapped object), read(':raw').rawText & read({full:true}).rawText over live V8 IPC", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-v8-ext-1-"));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-v8-lean-1-"));
  const sessionId = `v8-ext-1-${Date.now()}`;
  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session });

  // Register real `read` tool from codeweave-pi so V8 IPC exercises structuredReadSingle(enumerable:false rawText) + anti-blob!
  let readToolDef;
  registerReadTool({
    registerTool(def) { readToolDef = def; },
  }, undefined, { isCodemodeCall: () => true });
  assert.ok(readToolDef, "read tool must register");

  // Also register a direct (non-codemode) `read` tool to verify `full: true` bypasses AntiBlob outside codemode too!
  let directReadToolDef;
  registerReadTool({
    registerTool(def) { directReadToolDef = def; },
  });
  const medRows = Array.from({ length: 180 }, (_, i) => ({ id: i + 1, label: `med-entry-${i + 1}-padding-to-exceed-32kb-antiblob-threshold-and-stay-under-45kb` }));
  writeFileSync(join(work, "medium.json"), JSON.stringify({ rows: medRows }), "utf8");
  const directFull = await directReadToolDef.execute("direct-read-full", { path: "medium.json", full: true }, undefined, undefined, { cwd: work, sessionManager: { getSessionId: () => sessionId } });
  assert.notEqual(directFull.isError, true);
  assert.notEqual(directFull.structuredContent?.summarized, true, "direct read({ full: true }) must bypass AntiBlob");
  assert.equal(typeof directFull.structuredContent?.rawText, "string");

  // Create a normal package.json and a large (>16 KB) JSON file that would trigger AntiBlob/ShapeDigest without full:true / :raw
  const pkgData = { name: "bench-app", version: "1.2.3", scripts: { test: "vitest run" } };
  writeFileSync(join(work, "package.json"), JSON.stringify(pkgData, null, 2), "utf8");
  const bigRows = Array.from({ length: 400 }, (_, i) => ({ id: i + 1, locale: "en", label: `entry-${i + 1}-padding-text-to-exceed-blob-threshold` }));
  const bigJsonStr = JSON.stringify({ en: { rows: bigRows } }, null, 2);
  writeFileSync(join(work, "locales.json"), bigJsonStr, "utf8");

  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });

  t.after(async () => {
    await adapter.dispose?.().catch?.(() => {});
    await session.dispose().catch(() => {});
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
    rmSync(resolveCodemodeStateDir({ sessionId }), { recursive: true, force: true });
  });

  const makeCtx = () => ({
    cwd: work,
    sessionManager: { getSessionId: () => sessionId },
    async executeTool(name, args, opts) {
      if (name === "read") {
        const result = await readToolDef.execute("cm-read-1", args, opts?.signal, undefined, { cwd: work, sessionManager: { getSessionId: () => sessionId } });
        return { isError: Boolean(result?.isError), result };
      }
      throw new Error(`Unexpected tool ${name}`);
    },
  });

  const res = await adapter.execute(
    "v8-ext-fs-read",
    {
      interpreter: "v8",
      code: [
        `const rawStr = await fs.read("package.json");`,
        `const textStr = await fs.readText("package.json");`,
        `const pkg = await fs.readJson("package.json");`,
        `const rRaw = await read("locales.json:raw");`,
        `const rFull = await read({ path: "locales.json", full: true });`,
        `const rBatch = await read({ paths: ["package.json:raw", "locales.json:raw"] });`,
        `return {`,
        `  rawType: typeof rawStr,`,
        `  textType: typeof textStr,`,
        `  rawMatchesPkg: JSON.parse(rawStr).name === "bench-app",`,
        `  pkgName: pkg.name,`,
        `  pkgVersion: pkg.version,`,
        `  hasEnvelopeOk: Object.prototype.hasOwnProperty.call(pkg, "ok"),`,
        `  rawTextLen: typeof rRaw.rawText === "string" ? rRaw.rawText.length : -1,`,
        `  rawTextParses: typeof rRaw.rawText === "string" && JSON.parse(rRaw.rawText).en.rows.length === 400,`,
        `  fullRawTextLen: typeof rFull.rawText === "string" ? rFull.rawText.length : -1,`,
        `  fullNotSummarized: rFull.summarized !== true,`,
        `  batchRaw0: typeof rBatch.files?.[0]?.rawText === "string" && JSON.parse(rBatch.files[0].rawText).name === "bench-app",`,
        `  batchRaw1: typeof rBatch.files?.[1]?.rawText === "string" && JSON.parse(rBatch.files[1].rawText).en.rows.length === 400,`,
        `};`,
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );

  assert.notEqual(res.isError, true, res.content.map((b) => b.text).join("\n"));
  const v = res.structuredContent?.value;
  assert.equal(v.rawType, "string", "fs.read must return plain string");
  assert.equal(v.textType, "string", "fs.readText must return plain string");
  assert.equal(v.rawMatchesPkg, true);
  assert.equal(v.pkgName, "bench-app", "fs.readJson must unwrap raw.value directly");
  assert.equal(v.pkgVersion, "1.2.3");
  assert.equal(v.hasEnvelopeOk, false, "fs.readJson must not return { ok, value } envelope");
  assert.equal(v.rawTextParses, true, "read(':raw').rawText must survive V8 IPC");
  assert.ok(v.rawTextLen >= bigJsonStr.length - 5);
  assert.equal(v.fullNotSummarized, true, "read({ full: true }) must bypass AntiBlob ShapeDigest");
  assert.ok(v.fullRawTextLen >= bigJsonStr.length - 5, "read({ full: true }).rawText must survive V8 IPC");
  assert.equal(v.batchRaw0, true, "batch read files[0].rawText must survive V8 IPC");
  assert.equal(v.batchRaw1, true, "batch read files[1].rawText must survive V8 IPC");

  // Also verify line count `· NL · frame: cm:N · heap: ... · iterate: // @patch cm-N` is emitted on the cm-N receipt!
  const allText = res.content.map((b) => b.text).join("\n");
  assert.match(allText, /\[cm-1#[0-9A-F]{8} · \d+L · frame: cm:1 · heap: [^\]]+ · iterate: \/\/ @patch cm-1\]/, `expected line count + live heap receipt:\n${allText}`);
});

test("3. V8 sh() .output (own key + toJSON) & FrameStore (last:bash) recording", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-v8-ext-sh-"));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-v8-lean-sh-"));
  const sessionId = `v8-ext-sh-${Date.now()}`;
  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session });

  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });

  t.after(async () => {
    await adapter.dispose?.().catch?.(() => {});
    await session.dispose().catch(() => {});
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
    rmSync(resolveCodemodeStateDir({ sessionId }), { recursive: true, force: true });
  });

  // Direct ShResult unit check
  const directSh = createSh({ cwd: work });
  const both = await directSh`printf "OUT_LINE"; printf "ERR_LINE" >&2`;
  assert.equal(both.output, "OUT_LINE\nERR_LINE");
  assert.ok(Object.keys(both).includes("output"), "output must be an own enumerable key");
  assert.equal(both.toJSON().output, "OUT_LINE\nERR_LINE");
  const errOnly = await directSh`printf "ONLY_ERR" >&2`;
  assert.equal(errOnly.output, "ONLY_ERR");

  // Live V8 REPL sh() -> .output + frames.last("bash")
  const ctx = { cwd: work, sessionManager: { getSessionId: () => sessionId } };
  const res = await adapter.execute(
    "v8-ext-sh-frame",
    {
      interpreter: "v8",
      code: [
        `const r = await sh\`echo V8_SH_MARKER_OK; echo V8_SH_ERR_MARKER >&2\`;`,
        `const lastBash = await frames.last("bash");`,
        `return { exitCode: r.exitCode, output: r.output, hasOutputKey: "output" in r.toJSON(), lastBash };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(res.isError, true, res.content.map((b) => b.text).join("\n"));
  const v = res.structuredContent?.value;
  assert.equal(v.exitCode, 0);
  assert.match(v.output, /V8_SH_MARKER_OK/);
  assert.match(v.output, /V8_SH_ERR_MARKER/);
  assert.equal(v.hasOutputKey, true);
  const lastBashStr = JSON.stringify(v.lastBash ?? "");
  assert.match(lastBashStr, /V8_SH_MARKER_OK/, `frames.last("bash") must reflect V8 sh() execution: ${lastBashStr}`);
});

test("4. @patch cm-N.ts:L:C culprit window on >45L cells, parseLineRangeSpec end > EOF clamp, syntax-rejected touched hunk boundaries, & skip stashRejectedDraft for cm-N", async (t) => {
  // 4a. ERROR_LINE matches cm-N.ts:LINE:COL on >45L cell and renders ±4L window
  const longLines = Array.from({ length: 80 }, (_, i) => `const line_${i + 1} = ${i + 1};`);
  longLines[59] = `throw new Error("BOOM_AT_60");`;
  const longCode = longLines.join("\n");
  const footer = buildFailureFooter("cm-8", longCode, "Error: BOOM_AT_60\n    at cm-8.ts:60:7\n    at async eval");
  assert.match(footer, /> 60: throw new Error\("BOOM_AT_60"\);/, `culprit line 60 missing:\n${footer}`);
  assert.match(footer, /  56: const line_56 = 56;/, "±4L window should include line 56");
  assert.match(footer, /  64: const line_64 = 64;/, "±4L window should include line 64");

  // 4b. parseLineRangeSpec clamps end > totalLines when start <= totalLines
  const spans = parseLineRangeSpec("275..295", 290, "cm-8");
  assert.deepEqual(spans, [{ start: 275, end: 290 }]);
  assert.throws(() => parseLineRangeSpec("295..310", 290, "cm-8"), /out of bounds/);

  // 4c. Syntax-rejected @patch shows touched hunk boundaries (e.g. deleting `const spec = r'''` at L9 while syntax error is at L26)
  const origLines = [
    "const a = 1;",
    "const b = 2;",
    "const c = 3;",
    "const d = 4;",
    "const e = 5;",
    "const f = 6;",
    "const g = 7;",
    "const h = 8;",
    "const spec = r'''",
    ...Array.from({ length: 15 }, (_, i) => `const x${i} = ${i};`),
    "const el = <Dialog open />;",
    "''';",
    "return spec.length;",
  ];
  const origCell = origLines.join("\n");
  const patchText = "// @patch cm-3\nREPLACE 1..9:\n+const fixedHeader = true;";
  const { code: patchedCode, touchedHunks } = expandCodemodePatchWithMeta(patchText, () => origCell);
  assert.throws(
    () => validatePatchedJsTsSyntax(patchedCode, "cm-3", touchedHunks),
    (err) => {
      const msg = String(err?.message ?? err);
      assert.match(msg, /Culprit window \(±5L\):/);
      assert.match(msg, /Touched hunk boundaries \(replace L1\):/, `expected touched hunk boundaries in:\n${msg}`);
      assert.match(msg, /1: const fixedHeader = true;/);
      return true;
    },
  );

  // 4d. extensions/shell/index.ts skips stashRejectedDraft when codemode already saved cm-N
  const handlers = new Map();
  const fakePi = {
    on(evt, fn) { handlers.set(evt, fn); },
    registerTool() {},
    registerCommand() {},
    registerEntryRenderer() {},
    appendEntry() {},
    getAllTools() { return []; },
  };
  registerShellExtension(fakePi);
  const onToolCall = handlers.get("tool_call");
  const onToolResult = handlers.get("tool_result");
  assert.ok(onToolCall && onToolResult, "shell extension must register tool_call and tool_result");
  const bigBadCode = Array.from({ length: 120 }, (_, i) => `const v${i} = "padding_${i}_text_over_1500_chars";`).join("\n");
  const sid = `v8-ext-draft-${Date.now()}`;
  const ctx = { cwd: tmpdir(), sessionManager: { getSessionId: () => sid } };
  await onToolCall({ toolCallId: "tc-cm-fail", toolName: "codemode", input: { code: bigBadCode } }, ctx);
  const tr = await onToolResult(
    {
      toolCallId: "tc-cm-fail",
      toolName: "codemode",
      isError: true,
      content: [{ type: "text", text: "Error: boom\nSaved failed script as cm-3 (120 lines)." }],
      details: { cellId: "cm-3" },
    },
    ctx,
  );
  const trText = tr?.content?.map((b) => b.text).join("\n") ?? "";
  assert.doesNotMatch(trText, /\[Stashed rejected payload|@draft:last/, `must NOT stash draft:last when cm-N is already saved:\n${trText}`);
  rmSync(resolveCodemodeStateDir({ sessionId: sid }), { recursive: true, force: true });
});

test("5. probe.test resolves general package.json#scripts runner and honors explicit command template", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "jeito-v8-pkg-runner-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({
    name: "custom-runner-repo",
    scripts: { "test:run": "acme-runner run --single" },
    devDependencies: { "acme-runner": "^1.0.0" },
  }), "utf8");
  writeFileSync(join(repo, "vite.config.ts"), `export default { test: { environment: "jsdom" } };\n`, "utf8");
  writeFileSync(join(repo, "src", "widget.tsx"), `export const Widget = () => "ok";\n`, "utf8");

  // Fake local `./node_modules/.bin/acme-runner` binary verifying resolved flags + probe file
  const fakeBin = join(repo, "node_modules", ".bin", "acme-runner");
  writeFileSync(
    fakeBin,
    `#!/bin/sh\nif [ "$1" = "run" ] && [ "$2" = "--single" ] && [ -f "$3" ]; then\n  echo "SCRIPT_RUNNER_OK:$3"\n  exit 0\nfi\necho "SCRIPT_BAD_ARGS:$*" >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  chmodSync(fakeBin, 0o755);

  const specCode = `import { expect, test } from "vitest";\ntest("runner smoke", () => { expect(1 + 1).toBe(2); });\n`;

  // 5a. Standalone codemode-probe resolves package.json#scripts["test:run"] -> ./node_modules/.bin/acme-runner
  const standaloneScript = await runProbeTest({ cwd: repo, code: specCode, near: "src/widget.tsx", baseDiff: false });
  assert.equal(standaloneScript.ok, true, `standalone script probe failed: ${standaloneScript.output}`);
  assert.equal(standaloneScript.runner, "script");
  assert.match(standaloneScript.output, /SCRIPT_RUNNER_OK:/);

  // 5c. Explicit `command` template with {file} honored in both standalone & world-engine!
  const customCmd = `sh -c 'echo CUSTOM_CMD_OK:"$1" && test -f "$1"' -- {file}`;
  const standaloneCustom = await runProbeTest({ cwd: repo, code: specCode, near: "src/widget.tsx", command: customCmd, baseDiff: false });
  assert.equal(standaloneCustom.ok, true, `standalone custom command failed: ${standaloneCustom.output}`);
  assert.match(standaloneCustom.output, /CUSTOM_CMD_OK:/);

  const worldCustom = await probeTestInWorld({ cwd: repo, code: specCode, near: "src/widget.tsx", command: customCmd, baseDiff: false });
  assert.equal(worldCustom.ok, true, `world custom command failed: ${worldCustom.text}`);
  assert.match(worldCustom.worktree?.output ?? "", /CUSTOM_CMD_OK:/);
});

test("6. Python .venv auto-resolution (.venv/bin/{python3,python} + venv/bin/{python3,python}) & textbook hint", (t) => {
  const dir1 = mkdtempSync(join(tmpdir(), "jeito-v8-venv1-"));
  const dir2 = mkdtempSync(join(tmpdir(), "jeito-v8-venv2-"));
  const dir3 = mkdtempSync(join(tmpdir(), "jeito-v8-venv3-"));
  t.after(() => {
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
    rmSync(dir3, { recursive: true, force: true });
  });

  mkdirSync(join(dir1, ".venv", "bin"), { recursive: true });
  writeFileSync(join(dir1, ".venv", "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(resolvePythonRuntimeBin(dir1), join(dir1, ".venv", "bin", "python"));

  mkdirSync(join(dir2, "venv", "bin"), { recursive: true });
  writeFileSync(join(dir2, "venv", "bin", "python3"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(resolvePythonRuntimeBin(dir2), join(dir2, "venv", "bin", "python3"));

  assert.equal(resolvePythonRuntimeBin(dir3), "python3");
  assert.match(CARDS_TEXTBOOK, /auto-uses \.\/\.venv/);
});

test("7. ShellSession persists sh-cells.json across --session restarts so # @patch sh-N survives", async (t) => {
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-v8-shcells-"));
  const work = mkdtempSync(join(tmpdir(), "jeito-v8-shcells-work-"));
  const sessionId = `v8-sh-persist-${Date.now()}`;
  const fakeLean = makeFakeLeanRuntime(leanRoot);

  const session1 = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session1.setSessionId(sessionId);

  let session2;
  t.after(async () => {
    await session1.dispose().catch(() => {});
    if (session2) await session2.dispose().catch(() => {});
    rmSync(leanRoot, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
    rmSync(resolveCodemodeStateDir({ sessionId }), { recursive: true, force: true });
  });

  // Save two multi-line bash scripts in session1
  const b1 = session1.makeBody("echo wave1_line1\necho wave1_line2", { save: true });
  const b2 = session1.makeBody("echo wave2_old\necho wave2_keep", { save: true });
  assert.equal(b1.id, "sh-1");
  assert.equal(b2.id, "sh-2");
  const shCellsPath = join(resolveCodemodeStateDir({ sessionId }), "sh-cells.json");
  assert.equal(existsSync(shCellsPath), true, "sh-cells.json must exist in session dir");

  await session1.dispose();

  // Simulate `--session` restart with a fresh ShellSession instance
  session2 = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session2.setSessionId(sessionId);

  assert.equal(session2.getBody("sh-1").body.trim(), "echo wave1_line1\necho wave1_line2");
  assert.equal(session2.getBody("sh-2").body.trim(), "echo wave2_old\necho wave2_keep");

  // Patch sh-2 across restart and execute
  const patchedRes = await session2.executeBash(
    { command: "# @patch sh-2\nREPLACE 1:\n+echo wave2_patched", mode: "raw" },
    undefined,
    { cwd: work, sessionManager: { getSessionId: () => sessionId } },
  );
  assert.notEqual(patchedRes.isError, true, patchedRes.content.map((b) => b.text).join("\n"));
  assert.equal(patchedRes.details.bodyId, "sh-3", "bodyN must stay monotonic across restarts");
  assert.match(patchedRes.content.map((b) => b.text).join("\n"), /wave2_patched/);
  assert.match(patchedRes.content.map((b) => b.text).join("\n"), /wave2_keep/);
});

test("8. lean-ctx uses universal size/structure gating, catches HTML/JSON/XML mangling, & normalizes ctx_shell(raw=true) at runtime boundary", () => {
  assert.equal(shouldBypassLeanCtxForAuto("git status --short"), false, "no hardcoded git status command allowlist");
  assert.equal(shouldBypassLeanCtxForAuto("curl -s http://127.0.0.1:4173/index.html"), false, "no hardcoded curl command allowlist");
  assert.equal(shouldPreserveVerbatimOutput("On branch main\n M src/app.ts\n"), true);
  assert.equal(shouldPreserveVerbatimOutput(Array.from({ length: 45 }, (_, i) => `row ${i}`).join("\n")), true);
  assert.equal(shouldPreserveVerbatimOutput(Array.from({ length: 60 }, (_, i) => `row ${i}`).join("\n")), false);

  // CSS .pill-warn false-positive HTML mangling detection
  const rawHtml = `<!doctype html><html><head><style>.pill-warn{color:red}</style></head><body><main>App</main><script>fetch("/api/ok")</script></body></html>`;
  const mangledHtml = `<style>.pill-warn{color:red}</style>\n[lean-ctx: saved 80%]`;
  assert.equal(shouldPreserveVerbatimOutput(rawHtml), true);
  assert.equal(isMangledLeanOutput(mangledHtml, rawHtml, 0), true);

  // Mangled JSON detection
  const rawJson = JSON.stringify({ status: "ok", items: [1, 2, 3] });
  const mangledJson = `{ status: "ok", ... [elided]`;
  assert.equal(shouldPreserveVerbatimOutput(rawJson), true);
  assert.equal(isMangledLeanOutput(mangledJson, rawJson, 0), true);

  // Source runtime boundary ctx_shell(raw=true) rewrite in lean-ctx-runtime.mjs
  assert.equal(
    normalizeLeanCtxHints("Output truncated. Use ctx_shell(raw=true) to inspect full diff."),
    'Output truncated. Use bash({ mode: "raw" }) to inspect full diff.',
  );
});

test("9. write(overwrite: true) caps large overwrite delta echo to summary + <=40 preview lines", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v8-write-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const target = join(dir, "monolith.py");
  const oldContent = Array.from({ length: 300 }, (_, i) => `def old_fn_${i}(): return ${i}`).join("\n") + "\n";
  const newContent = Array.from({ length: 500 }, (_, i) => `def new_fn_${i}(): return ${i * 2}`).join("\n") + "\n";
  writeFileSync(target, oldContent, "utf8");

  const res = await executeWrite({
    cwd: dir,
    path: "monolith.py",
    content: newContent,
    overwrite: true,
  });

  assert.match(res.text, /Overwrite delta(?: summary)?: -300\/\+500 lines/);
  assert.match(res.text, /(?:more delta lines omitted; full file recorded with #[0-9A-F]{8}|\[outline\]\nEOF: line 500)/);
  assert.ok(Buffer.byteLength(res.text, "utf8") < 6_000, `overwrite receipt must stay compact (<6KB), got ${Buffer.byteLength(res.text, "utf8")}B`);
  assert.equal(readFileSync(target, "utf8"), newContent);
});

test("10. Logical jeito:playbooks URI (no host path leak) & typed completion-claim-gate HEAD-equivalence proof", () => {
  // 10a. Logical pull-on-demand playbook URI never leaks host paths
  assert.equal(resolvePlaybooksDir(), "jeito:playbooks");

  // 10b. completion-claim-gate warning mentions HEAD-equivalence & clears ONLY on genuine clean HEAD check (not dirty worktree!)
  const warnText = formatUnresolvedFailedTestsWarning(["src/unrelated.test.ts"]);
  assert.match(warnText, /probe\.test\(\{[^}]*baseDiff:\s*true\s*\}\)/);
  assert.doesNotMatch(warnText, /world\("HEAD"\)/);

  const gate = createCompletionClaimGate();
  gate.observeToolResult({ toolName: "edit", input: { input: "[src/feature.ts#AABBCCDD]\nREPLACE 1:\n+export const x = 1;" }, content: [{ type: "text", text: "ok" }], isError: false });
  // Broad suite fails on untouched `src/unrelated.test.ts`
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "npx vitest run" },
    content: [{ type: "text", text: "FAIL src/unrelated.test.ts\n× broken on head" }],
    details: { exitCode: 1 },
    isError: true,
  });
  // Targeted passing run omits `src/unrelated.test.ts`
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "npx vitest run src/feature.test.ts" },
    content: [{ type: "text", text: "PASS src/feature.test.ts" }],
    details: { exitCode: 0 },
    isError: false,
  });
  // Dirty worktree re-run of `src/unrelated.test.ts` MUST NOT clear it!
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "npx vitest run src/unrelated.test.ts" },
    content: [{ type: "text", text: "FAIL src/unrelated.test.ts" }],
    details: { exitCode: 1 },
    isError: true,
  });
  assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["src/unrelated.test.ts"]);

  // Legacy prose scraping `git worktree add HEAD` MUST NOT clear untouched `src/unrelated.test.ts`!
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "git worktree add /tmp/head-check HEAD && (cd /tmp/head-check && npx vitest run src/unrelated.test.ts)" },
    content: [{ type: "text", text: "FAIL src/unrelated.test.ts" }],
    details: { exitCode: 1 },
    isError: true,
  });
  assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["src/unrelated.test.ts"]);

  // Typed `structuredContent.headEquivalence.matchesFailure === true` clears untouched `src/unrelated.test.ts`!
  gate.observeToolResult({
    toolName: "codemode",
    input: { code: 'return await world("HEAD").run("npx vitest run src/unrelated.test.ts");' },
    content: [{ type: "text", text: "HEAD: FAIL (unrelated.test.ts)" }],
    structuredContent: {
      headEquivalence: {
        matchesFailure: true,
        treeHash: "HEAD",
        verifiedFiles: ["src/unrelated.test.ts"],
      },
    },
    isError: false,
  });
  assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, []);

  // Also test `probe.test({ baseDiff: true })` emitting typed `headEquivalence` clearing untouched failing test
  const gate2 = createCompletionClaimGate();
  gate2.observeToolResult({ toolName: "edit", input: { input: "[src/feature.ts#AABBCCDD]\nREPLACE 1:\n+export const x = 2;" }, content: [{ type: "text", text: "ok" }], isError: false });
  gate2.observeToolResult({
    toolName: "bash",
    input: { command: "npx vitest run src/unrelated2.test.ts" },
    content: [{ type: "text", text: "FAIL src/unrelated2.test.ts" }],
    details: { exitCode: 1 },
    isError: true,
  });
  assert.deepEqual(gate2.snapshot().unresolvedFailedTestFiles, ["src/unrelated2.test.ts"]);
  gate2.observeToolResult({
    toolName: "codemode",
    input: { code: `return await probe.test('test("unrelated2", () => {})', { near: "src/unrelated2.test.ts", baseDiff: true });` },
    content: [{ type: "text", text: "HEAD: FAIL (unrelated2.test.ts)" }],
    structuredContent: {
      basePassed: false,
      head: { passed: false },
      headEquivalence: {
        matchesFailure: true,
        treeHash: "HEAD",
        verifiedFiles: ["src/unrelated2.test.ts"],
      },
    },
    isError: false,
  });
  assert.deepEqual(gate2.snapshot().unresolvedFailedTestFiles, []);
});

test("11. codeweave-pi skips duplicate 'Stack trace hydrated (edit-ready):' when [failure-context] is already present", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v8-dedupe-stack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"), { recursive: true });
  const targetFile = join(dir, "src", "boom.ts");
  writeFileSync(targetFile, "export function boom() {\n  throw new Error('kaboom');\n}\n", "utf8");

  const handlers = new Map();
  const fakePi = {
    on(evt, fn) { handlers.set(evt, fn); },
    registerTool() {},
    registerCommand() {},
    registerEntryRenderer() {},
    appendEntry() {},
    getActiveTools() { return ["read", "edit", "bash"]; },
  };
  registerCodeweaveExtension(fakePi);
  const onToolResult = handlers.get("tool_result");
  assert.ok(onToolResult, "codeweave-pi must register tool_result");

  const stackOutput = `Error: kaboom\n    at boom (${targetFile}:2:9)`;
  const alreadyHasFailureContext = await onToolResult(
    {
      toolName: "bash",
      input: { command: "node test.mjs" },
      isError: true,
      details: { exitCode: 1 },
      content: [{ type: "text", text: `${stackOutput}\n\n[failure-context]\n[src/boom.ts#12345678]\n2:   throw new Error('kaboom');` }],
    },
    { cwd: dir },
  );
  const outWithCtx = alreadyHasFailureContext?.content?.map((b) => b.text).join("\n") ?? "";
  assert.doesNotMatch(outWithCtx, /Stack trace hydrated \(edit-ready\):/, "must NOT duplicate hydration when [failure-context] is already present");
});

test("12. Track 0 + 1A: V8 IPC serializes functions for probe.save/lib.save, normalizes positional probe.xray, binds globals.world, omits line on refactor.rename path::Symbol, and syncs SYSTEM.md soul rules", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-track0-v8-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.ts"), "export function foo(n: number): number {\n  return n + 1;\n}\n", "utf8");

  const calls = [];
  const bridge = getCodemodeBridge();
  const libStore = new CodemodeLibStore(join(dir, ".lib.json"));
  const hostHandler = createV8ReplHostToolHandler({
    cwd: dir,
    libStore,
    resolveBridgeOp: (op) => {
      if (op === "world.fork") {
        return async (payload) => {
          calls.push({ op, payload });
          return { ok: true, id: "w_mock", worldId: "w_mock" };
        };
      }
      if (op === "refactor.renameSymbol") {
        return async (payload) => {
          calls.push({ op, payload });
          return { ok: true, status: "success", dryRun: Boolean(payload.dryRun), files: [{ path: "src/a.ts", edits: 1 }], totalEdits: 1 };
        };
      }
      if (op === "probe.save" || op === "probe.list" || op === "probe.remove" || op === "probe.xray") {
        const real = bridge.get(op);
        if (typeof real === "function") return real;
      }
      if (op === "lib.save") return async (args, ctx) => libStore.save(args, ctx);
      return bridge.get(op);
    },
    execCtx: {
      cwd: dir,
      tools: [{ name: "read" }, { name: "edit" }, { name: "write" }],
      executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: "ok" }] } }),
    },
  });

  const client = new V8ReplClient({ defaultCwd: dir, toolHandler: hostHandler });
  t.after(async () => { await client.dispose(); });

  const res = await client.eval(
    `
      const ps = await probe.save("inv-track0", async () => true);
      const pl = await probe.list();
      await probe.remove("inv-track0");
      const ls = await lib.save("dblTrack0", async (x) => x * 2, "double x");
      const xr = await probe.xray("src/a.ts::foo", [41]);
      const wf = await world.fork({ writes: [{ path: "src/c.ts", content: "export const c = 1;\\n" }] });
      const rn = await refactor.rename({ path: "src/a.ts::foo", newName: "bar", dryRun: true });
      return { ps, pl, ls, xr, wf, rn };
    `,
    { cwd: dir },
  );
  assert.equal(res.ok, true, `V8 eval failed: ${res.error}`);
  assert.equal(res.value.ps.ok, true);
  const savedProbe = res.value.pl.probes.find((p) => p.name === "inv-track0");
  assert.ok(savedProbe, "probe.save must persist entry");
  assert.match(savedProbe.source, /async\s*\(\)\s*=>\s*true/, "V8 IPC must serialize probe.save function source");
  assert.equal(res.value.ls.ok, true);
  assert.equal(res.value.xr.ok, true, `positional probe.xray failed: ${JSON.stringify(res.value.xr)}`);
  assert.equal(res.value.xr.returnValue, 42);
  assert.equal(res.value.wf.ok, true);
  assert.equal(res.value.rn.ok, true);
  const rnCall = calls.find((c) => c.op === "refactor.renameSymbol");
  assert.equal(rnCall?.payload?.path, "src/a.ts::foo");
  assert.equal(rnCall?.payload?.line, undefined);
  assert.equal(rnCall?.payload?.newName, "bar");

  assert.match(CARDS_HEADER, /`s`,/);
  assert.match(CARDS_HEADER, /`world`,/);
  assert.doesNotMatch(CARDS_TEXTBOOK, /world\("HEAD"\)/);
  assert.match(CARDS_TEXTBOOK, /async \(s\) => \{ await s\.write/);

  const systemMd = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../config/SYSTEM.md"), "utf8");
  assert.match(systemMd, /Authorship-Blind Idea Evaluation & Anti-180° Flip/);
  assert.match(systemMd, /Check Zero-New-Parts Before Proposing Infrastructure|Test the "Zero-New-Parts" \(Subtraction\) Rival/);
  assert.match(systemMd, /Never Self-Censor Spotted Drift/);
  assert.match(systemMd, /## Fast Router — Situation -> Best Move/);
});
