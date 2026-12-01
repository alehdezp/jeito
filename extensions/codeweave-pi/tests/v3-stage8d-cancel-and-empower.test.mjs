import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import codeweaveExtension from "../index.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { referenceTokenCount } from "../src/core/harness-result.ts";
import { callPiNav } from "../src/core/pi-nav-native.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { canonicalExistingPath } from "../src/core/path-resolve.ts";
import {
  CODEMODE_MAX_OUTPUT_BYTES,
  CODEMODE_MAX_OUTPUT_TOKENS,
  injectCodemodePrelude,
} from "../../shell/codemode-adapter.ts";
import shellExtension from "../../shell/index.ts";
import { ShellSession } from "../../shell/shell-session.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "../../shell/lean-ctx-runtime.mjs";

function makePi() {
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
    tool(name) { return tools.get(name); },
    handlers(event) { return handlers.get(event) ?? []; },
  };
}

test("Stage 8D P0: cancelling grep mid-scan settles in <500ms without EINTR livelock or rootState.tail deadlock and subsequent read succeeds", async t => {
  const root = await mkdtemp(join(tmpdir(), "stage8d-cancel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  const body = Array.from({ length: 120 }, (_, i) => `export function fn_${i}(x: number) { return x + ${i}; }`).join("\n") + "\n";
  await Promise.all(
    Array.from({ length: 40 }, (_, i) => writeFile(join(root, "src", `mod-${i}.ts`), body)),
  );
  await writeFile(join(root, "src", "target.ts"), "export const ok = 42;\n");

  const pi = makePi();
  codeweaveExtension(pi);
  const readTool = pi.tool("read");
  const grepTool = pi.tool("grep");
  const ctx = { cwd: root };

  // Warm the native addon before timing the abort race.
  await readTool.execute("warm", { path: "src/target.ts" }, undefined, undefined, ctx);

  const ac = new AbortController();
  const started = performance.now();
  const timer = setTimeout(() => ac.abort(new Error("stage8d-abort")), 5);
  const [readOutcome, grepOutcome] = await Promise.allSettled([
    readTool.execute("r-miss", { path: "nonexistent.ts" }, undefined, undefined, ctx),
    grepTool.execute("g-cancel", { pattern: "function", output: "matches" }, ac.signal, undefined, ctx),
  ]);
  clearTimeout(timer);
  const elapsedMs = performance.now() - started;

  assert.ok(elapsedMs < 500, `cancelled Promise.all([read, grep]) took ${elapsedMs.toFixed(1)}ms (expected <500ms)`);
  assert.equal(readOutcome.status, "rejected", "missing file read rejects cleanly");
  assert.ok(
    grepOutcome.status === "rejected" || grepOutcome.status === "fulfilled",
    "grep settles cleanly without livelock",
  );

  // Subsequent read and stateless outline with suppliedSource must succeed immediately without hanging.
  const followStart = performance.now();
  const [followRead, outline] = await Promise.all([
    readTool.execute("r-after", { path: "src/target.ts" }, undefined, undefined, ctx),
    callPiNav({
      root,
      operation: "pi_nav_outline",
      args: { path: join(root, "src/target.ts"), suppliedSource: "export function fast() { return 1; }\n" },
      timeoutMs: 2_000,
    }),
  ]);
  const followMs = performance.now() - followStart;
  assert.ok(followMs < 500, `post-cancel read/outline took ${followMs.toFixed(1)}ms`);
  assert.match(followRead.content[0].text, /1:export const ok = 42;/);
  assert.ok(outline.structured);
});

test("Stage 8D P0: directory grep skips .png binary assets without false partial coverage while explicit .png reports binary_nul", async t => {
  const root = await mkdtemp(join(tmpdir(), "stage8d-png-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "public"), { recursive: true });
  await writeFile(join(root, "app.ts"), "export const marker = 'stage8d_needle';\n");
  // Real PNG magic bytes (0x89 invalid UTF-8) precede the NUL bytes in IHDR.
  await writeFile(
    join(root, "public", "logo.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00]),
  );

  const pi = makePi();
  codeweaveExtension(pi);
  const grepTool = pi.tool("grep");
  const ctx = { cwd: root };

  const dirRes = await grepTool.execute("g-dir", { pattern: "stage8d_needle", output: "matches" }, undefined, undefined, ctx);
  assert.match(dirRes.content[0].text, /Coverage: complete/);
  assert.doesNotMatch(dirRes.content[0].text, /Partial coverage|invalid_utf8/);

  const explicitRes = await grepTool.execute("g-png", { pattern: "stage8d_needle", output: "matches", paths: ["public/logo.png"] }, undefined, undefined, ctx);
  assert.match(explicitRes.content[0].text, /binary_nul/);
  assert.doesNotMatch(explicitRes.content[0].text, /invalid_utf8/);
});

test("Stage 8D empower read: explicit :full allows up to 24,000 tokens and falls back to outline + hash above 24,000", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "stage8d-read-full-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  // ~18,000–21,000 tokens (>16K normal ceiling, <=24K explicit :full ceiling)
  const medium = Array.from({ length: 900 }, (_, i) => `export function helper_${i}(value: number): number { return value * ${i + 1} + ${i + 2}; }`).join("\n") + "\n";
  const medTokens = referenceTokenCount(medium);
  assert.ok(medTokens > 16_000 && medTokens < 23_500, `expected medium fixture in (16K, 23.5K), got ${medTokens}`);
  await writeFile(join(cwd, "medium.ts"), medium);

  const bare = await renderRead({ cwd, path: "medium.ts" });
  assert.equal(bare.summarized, true);
  assert.ok(bare.tag, "bare summary still carries an edit hash");

  const full = await renderRead({ cwd, path: "medium.ts:full" });
  assert.equal(full.full, true);
  assert.equal(full.complete, true);
  assert.ok(full.tag);
  assert.match(full.text, /900:export function helper_899/);

  // >24,000 tokens: explicit :full delivers outline + hash, not empty brick wall
  const huge = Array.from({ length: 1_200 }, (_, i) => `export function giant_${i}(value: number): number { return value * ${i + 1} + ${i + 2}; }`).join("\n") + "\n";
  await writeFile(join(cwd, "huge.ts"), huge);
  const hugeFull = await renderRead({ cwd, path: "huge.ts:full" });
  assert.equal(hugeFull.full, false);
  assert.ok(hugeFull.tag, "oversized :full falls back to outline with edit hash");
  assert.match(hugeFull.text, /Structural source summary|Structural source map/);
});

test("Stage 8D empower codemode: 64KB cap and tools.grep toJSON omits duplicate .text while preserving g.text", async t => {
  assert.equal(CODEMODE_MAX_OUTPUT_TOKENS, 16_000);
  assert.equal(CODEMODE_MAX_OUTPUT_BYTES, 64_000);

  delete globalThis.fs;
  delete globalThis.s1;
  delete globalThis.survey;
  t.after(() => { delete globalThis.fs; delete globalThis.s1; delete globalThis.survey; });

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const mockTools = {
    async grep() {
      return {
        status: "success",
        complete: true,
        text: "HUGE DUPLICATE TEXT WALL ".repeat(500),
        groups: [{ path: "src/a.ts", matches: [{ line: 1, text: "export const a = 1;" }] }],
      };
    },
  };
  const script = injectCodemodePrelude([
    'const g = await tools.grep({ pattern: "a", output: "matches" });',
    'const directTextLen = g.text.length;',
    'const serialized = JSON.stringify({ g });',
    'return { directTextLen, serialized, hasGroups: Array.isArray(g.groups) };',
  ].join("\n"));

  const out = await new AsyncFunction("tools", script)(mockTools);
  assert.ok(out.directTextLen > 10_000, "g.text remains readable inside QuickJS");
  assert.equal(out.hasGroups, true);
  assert.ok(!out.serialized.includes("HUGE DUPLICATE TEXT WALL"), "JSON.stringify(g) omits duplicate .text when groups exist");
  assert.ok(out.serialized.includes('"groups"'));
});

test("Stage 8D empower jobs: jobs({ id }) defaults to soft wait and surfaces job.cancellationError", async t => {
  const root = await mkdtemp(join(tmpdir(), "stage8d-jobs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fakeRuntime = leanCtxPaths(root);
  await mkdir(fakeRuntime.root, { recursive: true });
  const binSrc = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "lean-ctx ${LEAN_CTX_VERSION}"; exit 0; fi\nif [ "$1" = "-c" ]; then exec /bin/bash -c "$2"; fi\nexit 2\n`;
  await writeFile(fakeRuntime.binary, binSrc);
  await chmod(fakeRuntime.binary, 0o755);
  const sha = createHash("sha256").update(binSrc).digest("hex");
  await writeFile(fakeRuntime.ready, `${JSON.stringify({ version: LEAN_CTX_VERSION, target: leanCtxTarget(), binarySha256: sha })}\n`);
  setLeanCtxRuntimeRootForTests(root);
  t.after(() => setLeanCtxRuntimeRootForTests(undefined));

  const pi = makePi();
  pi.registerEntryRenderer = () => {};
  pi.appendEntry = () => {};
  shellExtension(pi);
  t.after(async () => {
    for (const fn of pi.handlers("session_shutdown")) await fn();
  });

  const bashTool = pi.tool("bash");
  const jobsTool = pi.tool("jobs");
  const ctx = { cwd: root };

  const started = await bashTool.execute("b1", { command: "sleep 0.25; printf stage8d-done", background: true, mode: "raw" }, undefined, undefined, ctx);
  const jobId = started.details.jobId;
  assert.ok(jobId);

  // Default wait (30s) waits softly and returns completed output instead of 0ms empty snapshot!
  const polled = await jobsTool.execute("j1", { id: jobId }, undefined, undefined, ctx);
  assert.equal(polled.details.status, "completed");
  assert.match(polled.content[0].text, /stage8d-done/);

  // Explicit wait: 0 returns immediately on a running job.
  const slow = await bashTool.execute("b2", { command: "sleep 2; printf slow-done", background: true, mode: "raw" }, undefined, undefined, ctx);
  const t0 = performance.now();
  const snap = await jobsTool.execute("j2", { id: slow.details.jobId, wait: 0 }, undefined, undefined, ctx);
  assert.ok(performance.now() - t0 < 500, "explicit wait: 0 returns immediately");
  assert.equal(snap.details.status, "running");
  await jobsTool.execute("j2-kill", { id: slow.details.jobId, signal: "term" }, undefined, undefined, ctx);

  // job.cancellationError is surfaced in readJobOutput text instead of being hidden.
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(() => session.dispose());
  const done = await session.executeBash({ command: "printf ok", background: true, mode: "raw" }, undefined, ctx);
  const job = session.jobs.get(done.details.jobId);
  await job.done;
  job.cancellationError = "Native script did not settle within 5s after cancellation";
  const inspected = await session.executeJobs({ id: job.id });
  assert.equal(inspected.isError, true);
  assert.match(inspected.content[0].text, /Cancellation error: Native script did not settle within 5s/);
});

test("Stage 8D empower bash: single-file cat certifies [edit-ready: path#HASH] so immediate edit succeeds without re-read", async t => {
  const root = await mkdtemp(join(tmpdir(), "stage8d-bash-cert-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  const file = join(root, "src", "demo.ts");
  await writeFile(file, "export const version = 1;\nexport const name = 'demo';\n");
  snapshots.invalidate(canonicalExistingPath(file));

  const pi = makePi();
  codeweaveExtension(pi);
  const runToolResult = async (event) => {
    let merged;
    for (const fn of pi.handlers("tool_result")) {
      const r = await fn(event, ctx);
      if (r !== undefined) merged = r;
    }
    return merged;
  };
  const editTool = pi.tool("edit");
  const ctx = { cwd: root, readOnly: true };

  // Piped cat must NOT fabricate whole-file certification.
  const piped = await runToolResult(
    { toolName: "bash", input: { command: "cat src/demo.ts | head -n 1" }, content: [{ type: "text", text: "export const version = 1;" }] },
  );
  assert.equal(piped?.details?.seen, undefined);
  assert.equal(snapshots.head(canonicalExistingPath(file)), undefined);

  // Single-file cat certifies the snapshot and appends [edit-ready: src/demo.ts#HASH (2L)].
  const certified = await runToolResult(
    { toolName: "bash", input: { command: "cat src/demo.ts", mode: "raw" }, content: [{ type: "text", text: "export const version = 1;\nexport const name = 'demo';\n" }] },
  );
  assert.ok(certified?.details?.seen?.tag);
  const tag = certified.details.seen.tag;
  assert.match(certified.content.at(-1).text, new RegExp(`\\[edit-ready: src/demo\\.ts#${tag} \\(2L\\)\\]`));
  const edited = await editTool.execute(
    "e1",
    { input: `[src/demo.ts#${tag}]\nREPLACE 1:\n+export const version = 2;` },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.notEqual(edited.isError, true);
  assert.equal(await readFile(file, "utf8"), "export const version = 2;\nexport const name = 'demo';\n");
});
