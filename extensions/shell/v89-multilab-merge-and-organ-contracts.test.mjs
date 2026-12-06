import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { ShellSession } from "./shell-session.ts";
import { CODEMODE_PRELUDE, createCodemodeAdapter, registerShellBridgeOps } from "./codemode-adapter.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { CARDS_HEADER } from "./codemode-textbook.ts";
import { discoverWorkspaceLibs, projectToolsDir, saveWorkspaceTool } from "./codemode-ws-libs.ts";
import {
  cleanupSessionLabs,
  getLabDiff,
  getLabStatus,
  listLabs,
  promoteLab,
  promoteLabAsync,
  resetLab,
  syncLab,
} from "./lab-workspace.ts";
import { leanCtxPaths } from "./lean-ctx-runtime.mjs";
import {
  CODEMODE_GLOBAL_NAMES,
  getOrganNamespaceMethods,
  ORGAN_CONTRACTS,
  ORGAN_NAMESPACES,
} from "./organ-contracts.ts";
import { EvidenceStore } from "./codemode-evidence.ts";
import { registerReadTool } from "../codeweave-pi/src/tools/read.ts";
import { registerEditTool } from "../codeweave-pi/src/tools/edit.ts";
import { registerWriteTool } from "../codeweave-pi/src/tools/write.ts";
import { registerDiffTool } from "../codeweave-pi/src/tools/diff.ts";
import { registerLspValidateTool } from "../codeweave-pi/src/tools/lsp-validate.ts";
import { validateLandedSyntax } from "../codeweave-pi/src/core/syntax-validation.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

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

function registerCodeweaveTools() {
  const tools = new Map();
  const fakePi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
  registerReadTool(fakePi);
  registerEditTool(fakePi);
  registerWriteTool(fakePi);
  registerDiffTool(fakePi);
  registerLspValidateTool(fakePi);
  return tools;
}

function makeFakeCtx(cwd, sessionId, toolsMap, session) {
  const registeredList = [
    ...Array.from(toolsMap.keys()).map((name) => ({ name })),
    { name: "bash" },
    { name: "codemode" },
  ];
  return {
    cwd,
    tools: registeredList,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => cwd,
      getBranch: () => [],
    },
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        collectUnreported: (baseUsage) => ({ usage: baseUsage }),
        release: async () => {},
      };
    },
    async executeTool(name, args, opts = {}) {
      const effectiveCwd = opts.cwd ?? cwd;
      const callCtx = {
        cwd: effectiveCwd,
        tools: registeredList,
        sessionManager: {
          getSessionId: () => sessionId,
          getCwd: () => effectiveCwd,
          getBranch: () => [],
        },
      };
      if (name === "bash") {
        const res = await session.executeBash(args, opts.signal, callCtx);
        return { result: res, isError: Boolean(res?.isError) };
      }
      const def = toolsMap.get(name);
      if (!def) throw new Error(`Unknown tool in test harness: ${name}`);
      const res = await def.execute(`call-${name}-${Date.now()}`, args, opts.signal, undefined, callCtx);
      return { result: res, isError: Boolean(res?.isError) };
    },
  };
}

function runGit(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function parseCodemodeJsonOutput(res) {
  const txt = res?.content?.[0]?.text ?? "";
  const idx = txt.indexOf("Output:\n");
  const body = idx >= 0 ? txt.slice(idx + "Output:\n".length).trim() : txt.trim();
  const stripped = body.replace(/\n\[ShapeDigest[^\n]*\][\s\S]*$/m, "").trim();
  return JSON.parse(stripped);
}

test("L3.1 named multi-branch @lab:a vs @lab:b + subpath @lab:a/frontend + lab.list() + lab.diff({ from: 'a', to: 'b' })", async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-multilab-")));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-v89-lean-1-"));
  const sessionId = `v89-multilab-${Date.now()}`;

  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session });
  const toolsMap = registerCodeweaveTools();
  const ctx = makeFakeCtx(work, sessionId, toolsMap, session);
  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });

  t.after(async () => {
    cleanupSessionLabs(sessionId);
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
  });

  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(join(work, "frontend"), { recursive: true });
  const origAlgo = `export function score(x: number): number {\n  return x + 1;\n}\n`;
  writeFileSync(join(work, "src", "algo.ts"), origAlgo, "utf8");
  writeFileSync(join(work, "frontend", "view.ts"), `export const label = "base";\n`, "utf8");

  // 1. Prototype A edits src/algo.ts in @lab:a and writes frontend/extraA.ts in @lab:a/frontend
  const readA = await toolsMap.get("read").execute("ra", { cwd: "@lab:a", path: "src/algo.ts" }, undefined, undefined, ctx);
  assert.notEqual(readA.isError, true, readA.content[0].text);
  const editA = await toolsMap.get("edit").execute(
    "ea",
    {
      cwd: "@lab:a",
      input: `[src/algo.ts#${readA.structuredContent.hash}]\nREPLACE MATCH:\n-  return x + 1;\n+  return x * 2; // proto A\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editA.isError, true, editA.content[0].text);
  assert.match(editA.content[0].text, /@lab:a:/);
  assert.equal(editA.details.lab.branch, "a");

  const writeSubA = await toolsMap.get("write").execute(
    "wa",
    { cwd: "@lab:a/frontend", path: "extraA.ts", content: `export const fromA = true;\n` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(writeSubA.isError, true, writeSubA.content[0].text);

  // 2. Prototype B edits src/algo.ts differently in @lab:b
  const readB = await toolsMap.get("read").execute("rb", { cwd: "@lab:b", path: "src/algo.ts" }, undefined, undefined, ctx);
  assert.notEqual(readB.isError, true, readB.content[0].text);
  const editB = await toolsMap.get("edit").execute(
    "eb",
    {
      cwd: "@lab:b",
      input: `[src/algo.ts#${readB.structuredContent.hash}]\nREPLACE MATCH:\n-  return x + 1;\n+  return x * 10; // proto B\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editB.isError, true, editB.content[0].text);
  assert.match(editB.content[0].text, /@lab:b:/);

  // 3. Real checkout MUST be 100% untouched
  assert.equal(readFileSync(join(work, "src", "algo.ts"), "utf8"), origAlgo);
  assert.equal(existsSync(join(work, "frontend", "extraA.ts")), false);

  // 4. diff({ cwd: "@lab:b" }) MUST diff branch "b" (not "default" or "a")
  const diffToolB = await toolsMap.get("diff").execute("db", { cwd: "@lab:b" }, undefined, undefined, ctx);
  assert.notEqual(diffToolB.isError, true);
  assert.match(diffToolB.content[0].text, /proto B/);
  assert.doesNotMatch(diffToolB.content[0].text, /proto A/);

  // 5. V8 codemode: lab.list(), lab.diff({ from: "a", to: "b" }), ambiguous promote refusal, selective branch reset
  const v8Res = await adapter.execute(
    "cm-v89-multilab",
    {
      interpreter: "v8",
      code: `
        const listed = await lab.list();
        const cross = await lab.diff({ from: "a", to: "b" });
        const ambiguousPromote = await lab.promote();
        const resetB = await lab.reset({ branch: "b" });
        const afterReset = await lab.list();
        return { listed, cross, ambiguousPromote, resetB, afterReset };
      `,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(v8Res.isError, true, v8Res.content[0].text);
  const parsed = parseCodemodeJsonOutput(v8Res);

  assert.deepEqual(parsed.listed.branches, ["a", "b"]);
  assert.equal(parsed.listed.labs.length, 2);
  assert.equal(parsed.cross.active, true);
  assert.equal(parsed.cross.from, "a");
  assert.equal(parsed.cross.to, "b");
  assert.match(parsed.cross.diff, /-  return x \* 2; \/\/ proto A/);
  assert.match(parsed.cross.diff, /\+  return x \* 10; \/\/ proto B/);
  assert.deepEqual(parsed.cross.deletedFiles, ["frontend/extraA.ts"]);
  assert.equal(parsed.ambiguousPromote.ok, false);
  assert.match(parsed.ambiguousPromote.error, /Multiple active @lab branches/i);
  assert.equal(parsed.resetB.ok, true);
  assert.equal(parsed.resetB.branch, "b");
  assert.deepEqual(parsed.afterReset.branches, ["a"]);
});

test("L3.2 3-way git merge-file lab.promote() cleanly merges non-overlapping hunks, seeds #HASH, refuses overlapping hunks & broken syntax", async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-merge-")));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-v89-lean-2-"));
  const sessionId = `v89-merge-${Date.now()}`;

  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session });
  const toolsMap = registerCodeweaveTools();
  const ctx = makeFakeCtx(work, sessionId, toolsMap, session);
  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });

  t.after(async () => {
    cleanupSessionLabs(sessionId);
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
  });

  mkdirSync(join(work, "src"), { recursive: true });
  const baseLines = [
    "// Header line 1",
    'export const VERSION = "1.0.0";',
    ...Array.from({ length: 24 }, (_, i) => `export const pad_${i + 1} = ${i + 1};`),
    "export function computeTotal(x: number): number {",
    "  const factor = 2;",
    "  return x * factor;",
    "}",
    "",
  ];
  writeFileSync(join(work, "src", "service.ts"), baseLines.join("\n"), "utf8");

  // 1. Materialize @lab:a and edit line 29 (bottom of file) inside @lab:a
  const rA = await toolsMap.get("read").execute("rm-a", { cwd: "@lab:a", path: "src/service.ts" }, undefined, undefined, ctx);
  assert.notEqual(rA.isError, true);
  const eA = await toolsMap.get("edit").execute(
    "em-a",
    {
      cwd: "@lab:a",
      input: `[src/service.ts#${rA.structuredContent.hash}]\nREPLACE MATCH:\n-  const factor = 2;\n+  const factor = 3; // lab:a change\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(eA.isError, true, eA.content[0].text);

  // 2. Real checkout independently edits line 2 (top of file) — non-overlapping!
  const realUpdated = baseLines.slice();
  realUpdated[1] = 'export const VERSION = "2.0.0-real";';
  writeFileSync(join(work, "src", "service.ts"), realUpdated.join("\n"), "utf8");

  // 3. Promote @lab:a via V8 codemode -> 3-way git merge-file auto-merges cleanly & seeds SnapshotStore #HASH!
  const v8Promote = await adapter.execute(
    "cm-v89-merge-promote",
    {
      interpreter: "v8",
      code: `return await lab.promote({ branch: "a" });`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(v8Promote.isError, true, v8Promote.content[0].text);
  const promRes = parseCodemodeJsonOutput(v8Promote);
  assert.equal(promRes.ok, true, promRes.error);
  assert.deepEqual(promRes.mergedFiles, ["src/service.ts"]);
  assert.equal(promRes.promotedFiles.length, 1);
  assert.equal(promRes.promotedFiles[0].merged, true);
  const seededHash = promRes.promotedFiles[0].hash;
  assert.match(seededHash, /^[0-9A-F]{8}$/);

  const mergedDisk = readFileSync(join(work, "src", "service.ts"), "utf8");
  assert.match(mergedDisk, /VERSION = "2\.0\.0-real"/);
  assert.match(mergedDisk, /const factor = 3; \/\/ lab:a change/);

  // 4. Verify SnapshotStore #HASH was seeded on real file (immediate edit with zero re-read!)
  const followUpEdit = await toolsMap.get("edit").execute(
    "em-real-followup",
    {
      input: `[src/service.ts#${seededHash}]\nREPLACE MATCH:\n-export const pad_1 = 1;\n+export const pad_1 = 100;\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(followUpEdit.isError, true, followUpEdit.content[0].text);

  // 5. Overlapping hunk conflict -> refuses atomically with exact conflict hunk details!
  const labStatus = getLabStatus({ baseCwd: work, sessionId, branch: "a" });
  const curReal = readFileSync(join(work, "src", "service.ts"), "utf8");
  writeFileSync(join(work, "src", "service.ts"), curReal.replace("export const pad_12 = 12;", "export const pad_12 = 1200; // real"), "utf8");
  const curLab = readFileSync(join(labStatus.labRoot, "src", "service.ts"), "utf8");
  writeFileSync(join(labStatus.labRoot, "src", "service.ts"), curLab.replace("export const pad_12 = 12;", "export const pad_12 = 9999; // lab"), "utf8");

  const overlapRes = await promoteLabAsync({ baseCwd: work, sessionId, branch: "a", validateSyntax: validateLandedSyntax });
  assert.equal(overlapRes.ok, false);
  assert.deepEqual(overlapRes.conflicts, ["src/service.ts"]);
  assert.ok(Array.isArray(overlapRes.conflictDetails) && overlapRes.conflictDetails.length === 1);
  assert.ok(Array.isArray(overlapRes.conflictDetails[0].hunks) && overlapRes.conflictDetails[0].hunks.length >= 1);
  assert.match(overlapRes.conflictDetails[0].hunks[0].realPreview, /1200/);
  assert.match(overlapRes.conflictDetails[0].hunks[0].labPreview, /9999/);
  assert.match(readFileSync(join(work, "src", "service.ts"), "utf8"), /1200; \/\/ real/);

  // 6. Syntax-broken 3-way merge -> Tree-sitter syntax gate refuses BEFORE writing to real disk!
  const synFile = join(work, "src", "syntaxCheck.ts");
  const synBase = [
    "export function alpha(a: number): number {",
    "  return a + 1;",
    "}",
    ...Array.from({ length: 18 }, (_, i) => `export const spacer_${i} = ${i};`),
    "export function beta(b: number): number {",
    "  return b + 2;",
    "}",
    "",
  ].join("\n");
  writeFileSync(synFile, synBase, "utf8");
  // Fresh branch "syn" captures synBase as B0
  const rSyn = await toolsMap.get("read").execute("rsyn", { cwd: "@lab:syn", path: "src/syntaxCheck.ts" }, undefined, undefined, ctx);
  assert.notEqual(rSyn.isError, true);
  const synSt = getLabStatus({ baseCwd: work, sessionId, branch: "syn" });
  // Real edits line 2 cleanly; @lab:syn writes a syntax-broken line at bottom (bypassing edit's gate via direct write)
  writeFileSync(synFile, synBase.replace("return a + 1;", "return a + 10;"), "utf8");
  writeFileSync(
    join(synSt.labRoot, "src", "syntaxCheck.ts"),
    synBase.replace("return b + 2;\n}", "return ((b + ;\n"),
    "utf8",
  );
  const synRefused = await promoteLabAsync({
    baseCwd: work,
    sessionId,
    branch: "syn",
    validateSyntax: validateLandedSyntax,
  });
  assert.equal(synRefused.ok, false);
  assert.match(synRefused.error ?? "", /Tree-sitter syntax gate failed/i);
  assert.ok(Array.isArray(synRefused.syntaxErrors) && synRefused.syntaxErrors.length === 1);
  // Real file MUST remain untouched!
  assert.match(readFileSync(synFile, "utf8"), /return a \+ 10;/);
  assert.doesNotMatch(readFileSync(synFile, "utf8"), /return \(\(b \+/);
});

test("L3.3 lab.sync() fast-forwards untouched files and 3-way merges non-overlapping real edits into @lab:b", async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-sync-")));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-v89-lean-3-"));
  const sessionId = `v89-sync-${Date.now()}`;

  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session });
  const toolsMap = registerCodeweaveTools();
  const ctx = makeFakeCtx(work, sessionId, toolsMap, session);
  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });

  t.after(async () => {
    cleanupSessionLabs(sessionId);
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
  });

  mkdirSync(join(work, "src"), { recursive: true });
  const sharedBase = [
    "// Shared module",
    'export const TOP = "base";',
    ...Array.from({ length: 22 }, (_, i) => `export const mid_${i} = ${i};`),
    'export const BOTTOM = "base";',
    "",
  ].join("\n");
  writeFileSync(join(work, "src", "shared.ts"), sharedBase, "utf8");
  writeFileSync(join(work, "src", "onlyA.ts"), `export const flag = "v1";\n`, "utf8");
  writeFileSync(join(work, "src", "obsolete.ts"), `export const old = true;\n`, "utf8");

  // Materialize BOTH @lab:a and @lab:b at the same base snapshot
  const [rA, rB] = await Promise.all([
    toolsMap.get("read").execute("sa", { cwd: "@lab:a", path: "src/shared.ts" }, undefined, undefined, ctx),
    toolsMap.get("read").execute("sb", { cwd: "@lab:b", path: "src/shared.ts" }, undefined, undefined, ctx),
  ]);
  assert.notEqual(rA.isError, true);
  assert.notEqual(rB.isError, true);

  // @lab:b edits BOTTOM of src/shared.ts
  const editB = await toolsMap.get("edit").execute(
    "esb",
    {
      cwd: "@lab:b",
      input: `[src/shared.ts#${rB.structuredContent.hash}]\nREPLACE MATCH:\n-export const BOTTOM = "base";\n+export const BOTTOM = "from-lab-b";\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editB.isError, true, editB.content[0].text);

  // @lab:a edits TOP of src/shared.ts, edits src/onlyA.ts, creates src/newFromA.ts, deletes src/obsolete.ts -> then promotes!
  const stA = getLabStatus({ baseCwd: work, sessionId, branch: "a" });
  writeFileSync(join(stA.labRoot, "src", "shared.ts"), sharedBase.replace('TOP = "base"', 'TOP = "from-lab-a"'), "utf8");
  writeFileSync(join(stA.labRoot, "src", "onlyA.ts"), `export const flag = "v2-from-a";\n`, "utf8");
  writeFileSync(join(stA.labRoot, "src", "newFromA.ts"), `export const fresh = 1;\n`, "utf8");
  rmSync(join(stA.labRoot, "src", "obsolete.ts"));

  const promA = promoteLab({ baseCwd: work, sessionId, branch: "a" });
  assert.equal(promA.ok, true, promA.error);

  // Sync @lab:b onto the newly updated real workspace via V8 codemode!
  const v8Sync = await adapter.execute(
    "cm-v89-sync",
    {
      interpreter: "v8",
      code: `
        const synced = await lab.sync({ branch: "b" });
        const diffAfterSync = await lab.diff({ branch: "b" });
        return { synced, diffAfterSync };
      `,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(v8Sync.isError, true, v8Sync.content[0].text);
  const { synced, diffAfterSync } = parseCodemodeJsonOutput(v8Sync);

  assert.equal(synced.ok, true, synced.error);
  assert.equal(synced.branch, "b");
  assert.deepEqual(synced.fastForwardedFiles, ["src/onlyA.ts"]);
  assert.deepEqual(synced.createdFiles, ["src/newFromA.ts"]);
  assert.deepEqual(synced.deletedFiles, ["src/obsolete.ts"]);
  assert.deepEqual(synced.mergedFiles, ["src/shared.ts"]);

  // Verify @lab:b has BOTH TOP from @lab:a AND BOTTOM from @lab:b!
  const sharedInB = readFileSync(join(synced.labRoot, "src", "shared.ts"), "utf8");
  assert.match(sharedInB, /TOP = "from-lab-a"/);
  assert.match(sharedInB, /BOTTOM = "from-lab-b"/);
  assert.equal(readFileSync(join(synced.labRoot, "src", "onlyA.ts"), "utf8"), `export const flag = "v2-from-a";\n`);
  assert.equal(existsSync(join(synced.labRoot, "src", "newFromA.ts")), true);
  assert.equal(existsSync(join(synced.labRoot, "src", "obsolete.ts")), false);

  // After lab.sync(), lab.diff({ branch: "b" }) MUST show ONLY @lab:b's BOTTOM delta on src/shared.ts!
  assert.deepEqual(diffAfterSync.modifiedFiles, ["src/shared.ts"]);
  assert.deepEqual(diffAfterSync.createdFiles, []);
  assert.deepEqual(diffAfterSync.deletedFiles, []);
  assert.match(diffAfterSync.diff, /BOTTOM = "from-lab-b"/);
  assert.doesNotMatch(diffAfterSync.diff, /TOP = "from-lab-a"/);
});

test("L3.4 4-Runtime (v8, quickjs, node, python3) organ-contracts.ts parity + read-only mutates enforcement + lab-workspace sync integrity", async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-parity-")));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-v89-lean-4-"));
  const sessionId = `v89-parity-${Date.now()}`;

  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session });
  const toolsMap = registerCodeweaveTools();
  const ctx = makeFakeCtx(work, sessionId, toolsMap, session);
  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });

  t.after(async () => {
    cleanupSessionLabs(sessionId);
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
  });

  // 0. Byte-identity across shared/lab-workspace.ts and all 3 standalone shipping copies
  const canonicalLabBytes = readFileSync(join(REPO_ROOT, "shared/lab-workspace.ts"));
  for (const rel of [
    "extensions/codeweave-pi/src/core/lab-workspace.ts",
    "extensions/shell/lab-workspace.ts",
    "extensions/guidepin/lab-workspace.ts",
  ]) {
    assert.equal(
      Buffer.compare(canonicalLabBytes, readFileSync(join(REPO_ROOT, rel))),
      0,
      `${rel} drifted from shared/lab-workspace.ts — run node scripts/sync-lab-workspace.mjs`,
    );
  }

  // 1. CARDS_HEADER includes every declared global & CODEMODE_PRELUDE is strictly single-line (0 newlines)
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline for 1:1 QuickJS line parity");
  for (const g of CODEMODE_GLOBAL_NAMES) {
    assert.ok(CARDS_HEADER.includes(`\`${g}\``), `CARDS_HEADER missing declared global \`${g}\``);
  }
  assert.equal(ORGAN_NAMESPACES.length, 17, "Expected all 17 primary organ namespaces");

  const expectedMap = getOrganNamespaceMethods();

  // 2. Read-only subagent enforcement from ORGAN_CONTRACTS.mutates
  const readOnlyTools = [{ name: "read" }, { name: "grep" }, { name: "refs" }];
  const mutatingOps = [
    "lab.promote",
    "fs.writeJsonAtomic",
    "fs.writeBatchAtomic",
    "refactor.renameSymbol",
    "refactor.moveFile",
    "refactor.extract",
    "probe.promote",
    "frames.pipe",
    "spill.pipe",
    "ws.saveTool",
    "intent.record",
    "intent.assumption",
  ];
  for (const op of mutatingOps) {
    const cap = checkBridgeOpCapability(op, readOnlyTools, {});
    assert.equal(cap.ok, false, `Read-only profile must refuse mutating op '${op}'`);
  }
  assert.equal(checkBridgeOpCapability("git.resolveConflict", readOnlyTools, { apply: false }).ok, true);
  assert.equal(checkBridgeOpCapability("git.resolveConflict", readOnlyTools, { apply: true }).ok, false);
  for (const roOp of ["lab.status", "lab.list", "lab.diff", "lab.sync", "sessions.peek", "sessions.xray", "fs.read", "git_query"]) {
    assert.equal(checkBridgeOpCapability(roOp, readOnlyTools, {}).ok, true, `Read-only profile must allow '${roOp}'`);
  }

  // 3. Runtime 1: QuickJS (CODEMODE_PRELUDE sandbox parity)
  const qjsSandbox = {
    tools: new Proxy({}, { get: () => async () => ({}) }),
    console,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    structuredClone,
  };
  qjsSandbox.globalThis = qjsSandbox;
  vm.runInNewContext(CODEMODE_PRELUDE, qjsSandbox);
  const qjsMissing = [];
  for (const [ns, methods] of Object.entries(expectedMap)) {
    const obj = qjsSandbox[ns];
    if (!obj || (typeof obj !== "object" && typeof obj !== "function")) {
      qjsMissing.push(`${ns} (missing namespace)`);
      continue;
    }
    for (const m of methods) {
      if (typeof obj[m] !== "function") qjsMissing.push(`${ns}.${m}`);
    }
  }
  assert.deepEqual(qjsMissing, [], `QuickJS CODEMODE_PRELUDE missing organ methods: ${qjsMissing.join(", ")}`);

  // 4. Runtime 2: V8 REPL live check
  const jsProbe = `
    const manifest = data.manifest;
    const missing = [];
    for (const [ns, methods] of Object.entries(manifest)) {
      const obj = globalThis[ns];
      if (!obj || (typeof obj !== "object" && typeof obj !== "function")) {
        missing.push(ns + " (missing namespace)");
        continue;
      }
      for (const m of methods) {
        if (typeof obj[m] !== "function") missing.push(ns + "." + m);
      }
    }
    return { missing, nsCount: Object.keys(manifest).length };
  `;
  const v8Res = await adapter.execute(
    "cm-parity-v8",
    { interpreter: "v8", data: { manifest: expectedMap }, code: jsProbe },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(v8Res.isError, true, v8Res.content[0].text);
  assert.deepEqual(parseCodemodeJsonOutput(v8Res).missing, [], "V8 runtime missing declared organ methods");

  // 5. Runtime 3: Isolated Node 24 subprocess live check
  const nodeRes = await adapter.execute(
    "cm-parity-node",
    { interpreter: "node", data: { manifest: expectedMap }, code: jsProbe },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content[0].text);
  assert.deepEqual(parseCodemodeJsonOutput(nodeRes).missing, [], "Node 24 runtime missing declared organ methods");

  // 6. Runtime 4: Python 3 subprocess live check
  const pyProbe = `
import json
manifest = jeito.data["manifest"]
missing = []
for ns, methods in manifest.items():
    obj = getattr(jeito, ns, None)
    if obj is None:
        missing.append(f"{ns} (missing namespace)")
        continue
    for m in methods:
        fn = getattr(obj, m, None)
        if not callable(fn):
            missing.append(f"{ns}.{m}")
print(json.dumps({"missing": missing, "nsCount": len(manifest)}))
`;
  const pyRes = await adapter.execute(
    "cm-parity-py",
    { interpreter: "python3", data: { manifest: expectedMap }, code: pyProbe },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(pyRes.isError, true, pyRes.content[0].text);
  const pyOutMatch = /\{"missing":\s*\[[^\]]*\],\s*"nsCount":\s*\d+\}/.exec(pyRes.content[0].text);
  assert.ok(pyOutMatch, `Expected JSON parity report from python3, got: ${pyRes.content[0].text}`);
  const pyParsed = JSON.parse(pyOutMatch[0]);
  assert.deepEqual(pyParsed.missing, [], `Python 3 runtime missing declared organ methods: ${pyParsed.missing.join(", ")}`);
  assert.equal(pyParsed.nsCount, 17);
  assert.ok(Object.keys(ORGAN_CONTRACTS).length >= 110);
});

test("L3.5 cross-worktree ws.$save visibility via git-common-dir + mixed disk & frame URIs inside read({ paths })", async (t) => {
  const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-seams-")));
  const mainRepo = join(rootTmp, "repo-main");
  const wtSibling = join(rootTmp, "repo-wt-sibling");
  const navHome = join(rootTmp, "nav-home");
  const leanRoot = join(rootTmp, "lean");
  const sessionId = `v89-seams-${Date.now()}`;

  mkdirSync(mainRepo, { recursive: true });
  mkdirSync(navHome, { recursive: true });
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;

  runGit(mainRepo, ["init", "-b", "main"]);
  writeFileSync(join(mainRepo, "README.md"), "# demo\n", "utf8");
  mkdirSync(join(mainRepo, "src"), { recursive: true });
  writeFileSync(join(mainRepo, "src", "alpha.ts"), `export const alpha = 1;\nexport const beta = 2;\n`, "utf8");
  runGit(mainRepo, ["add", "."]);
  runGit(mainRepo, ["commit", "-m", "init"]);
  runGit(mainRepo, ["worktree", "add", "-b", "wt-branch", wtSibling, "main"]);

  const sharedToolsDir = projectToolsDir(mainRepo);
  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session });
  const toolsMap = registerCodeweaveTools();
  const ctxWt = makeFakeCtx(wtSibling, sessionId, toolsMap, session);
  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });

  t.after(async () => {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    cleanupSessionLabs(sessionId);
    await session.dispose();
    rmSync(sharedToolsDir, { recursive: true, force: true });
    rmSync(rootTmp, { recursive: true, force: true });
  });

  // Part A: Cross-worktree ws.$save visibility
  assert.equal(
    projectToolsDir(mainRepo),
    projectToolsDir(wtSibling),
    "Main checkout and sibling worktree MUST resolve to identical git-common-dir toolsDir",
  );
  const saved = saveWorkspaceTool(
    mainRepo,
    "crossWtDouble",
    `export function crossWtDouble(n: number): number { return n * 2; }`,
    "Double a number across sibling worktrees",
  );
  assert.equal(saved.ok, true);

  const discoveredInSibling = discoverWorkspaceLibs(wtSibling);
  assert.ok(
    discoveredInSibling.safeLibs.some((m) => m.stem === "crossWtDouble"),
    "Sibling worktree MUST immediately discover ws.$save helper from main checkout",
  );

  // Execute saved ws.crossWtDouble live inside V8 REPL rooted in wtSibling!
  const v8WsRes = await adapter.execute(
    "cm-v89-cross-wt",
    {
      interpreter: "v8",
      code: `return { doubled: ws.crossWtDouble(21), sigs: ws.$signatures };`,
    },
    undefined,
    undefined,
    ctxWt,
  );
  assert.notEqual(v8WsRes.isError, true, v8WsRes.content[0].text);
  const wsOut = parseCodemodeJsonOutput(v8WsRes);
  assert.equal(wsOut.doubled, 42);

  // Part B: Mixed disk + frame URIs inside read({ paths: ["sa:scout:2..4", "src/alpha.ts", "ev_..."] })
  const store = new EvidenceStore(sessionId, navHome);
  const saFrame = store.record({
    kind: "subagent",
    tool: "subagent",
    aliases: ["sa:scout"],
    trust: "tool",
    payload: [
      "# Scout Report",
      "Line 2: Auth token expires in 900s",
      "Line 3: Refresh window is 60s",
      "Line 4: Zero breaking seams",
      "Line 5: End",
    ].join("\n"),
  });
  assert.ok(saFrame.canonicalId);
  const evFrame = store.put(
    {
      rows: [
        { id: 1, status: "ok", msg: "healthy" },
        { id: 2, status: "error", msg: "timeout-42" },
      ],
    },
    { label: "mix-rows" },
  );
  store.close();

  const mixedRead = await toolsMap.get("read").execute(
    "r-mixed-batch",
    {
      paths: ["sa:scout:2..4", "src/alpha.ts", `${evFrame.id}::rows[status=error]{id,msg}`],
    },
    undefined,
    undefined,
    ctxWt,
  );
  assert.notEqual(mixedRead.isError, true, mixedRead.content[0].text);
  const textOut = mixedRead.content[0].text;
  assert.match(textOut, /Auth token expires in 900s/);
  assert.match(textOut, /export const alpha = 1;/);
  assert.match(textOut, /timeout-42/);

  const files = mixedRead.structuredContent.files;
  assert.equal(files.length, 3);
  assert.equal(files[0].ok, true);
  assert.match(files[0].path, /^sa:scout/);
  assert.equal(files[1].ok, true);
  assert.equal(files[1].path, "src/alpha.ts");
  assert.match(files[1].hash, /^[0-9A-F]{8}$/);
  assert.equal(files[2].ok, true);
  assert.match(files[2].path, new RegExp(`^${evFrame.id}`));
  assert.equal(mixedRead.structuredContent.complete, true);

  // Also test mixed batch with inline grep!
  const mixedGrep = await toolsMap.get("read").execute(
    "r-mixed-grep",
    {
      paths: ["sa:scout", "src/alpha.ts"],
      grep: "Refresh|beta",
    },
    undefined,
    undefined,
    ctxWt,
  );
  assert.notEqual(mixedGrep.isError, true, mixedGrep.content[0].text);
  assert.match(mixedGrep.content[0].text, /Refresh window is 60s/);
  assert.match(mixedGrep.content[0].text, /export const beta = 2;/);
});
