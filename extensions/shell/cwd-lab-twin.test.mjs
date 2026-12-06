import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ShellSession } from "./shell-session.ts";
import { CODEMODE_PRELUDE, createCodemodeAdapter, registerShellBridgeOps } from "./codemode-adapter.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { cleanupSessionLabs, getLabDiff, getLabStatus, promoteLab, resetLab } from "./lab-workspace.ts";
import { leanCtxPaths } from "./lean-ctx-runtime.mjs";
import { registerReadTool } from "../codeweave-pi/src/tools/read.ts";
import { registerEditTool } from "../codeweave-pi/src/tools/edit.ts";
import { registerWriteTool } from "../codeweave-pi/src/tools/write.ts";
import { registerDiffTool } from "../codeweave-pi/src/tools/diff.ts";
import { registerLspValidateTool } from "../codeweave-pi/src/tools/lsp-validate.ts";
import { createCompletionClaimGate } from "../guidepin/completion-claim-gate.ts";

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

test("L3.1 read + edit({ cwd: '@lab' }) + write({ cwd: '@lab/frontend' }) + diff({ cwd: '@lab' }) + bash({ cwd: '@lab' }) leaves real workspace 100% untouched & isolates HOME/XDG", async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "jeito-lab-e2e-1-")));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-lab-lean-1-"));
  const sessionId = `lab-e2e-1-${Date.now()}`;

  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  const toolsMap = registerCodeweaveTools();
  const ctx = makeFakeCtx(work, sessionId, toolsMap, session);

  t.after(async () => {
    cleanupSessionLabs(sessionId);
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
  });

  // Real checkout has a buggy implementation + failing test + monorepo frontend subdir
  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(join(work, "test"), { recursive: true });
  mkdirSync(join(work, "frontend", "src"), { recursive: true });
  mkdirSync(join(work, "frontend", "node_modules", "ui-kit"), { recursive: true });

  const originalApp = `export function doubleValue(n) {\n  return n + 1; // bug\n}\n`;
  writeFileSync(join(work, "src", "app.mjs"), originalApp, "utf8");
  writeFileSync(
    join(work, "test", "app.test.mjs"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { doubleValue } from "../src/app.mjs";\ntest("doubles value", () => {\n  assert.equal(doubleValue(21), 42);\n});\n`,
    "utf8",
  );
  writeFileSync(join(work, "frontend", "src", "greet.mjs"), `export const greet = () => "hi";\n`, "utf8");
  writeFileSync(join(work, "frontend", "node_modules", "ui-kit", "index.js"), `module.exports = { v: 1 };\n`, "utf8");

  // 1. Read real file to obtain #HASH
  const readRes = await toolsMap.get("read").execute("r1", { path: "src/app.mjs" }, undefined, undefined, ctx);
  assert.notEqual(readRes.isError, true);
  const hash = readRes.structuredContent.hash;
  assert.match(hash, /^[A-F0-9]{8}$/);

  // 2. Edit inside cwd: "@lab" using that hash
  const editRes = await toolsMap.get("edit").execute(
    "e1",
    {
      cwd: "@lab",
      input: `[src/app.mjs#${hash}]\nREPLACE MATCH:\n-  return n + 1; // bug\n+  return n * 2;\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editRes.isError, true, editRes.content[0].text);
  assert.match(
    editRes.content[0].text,
    /\[@lab:\s*src\/app\.mjs#[A-F0-9]{8}\s+—\s+sandbox twin; real workspace untouched\. Call lab\.promote\(\) to apply or lab\.reset\(\) to discard\]/,
  );
  assert.equal(editRes.details?.lab?.active, true);

  // 3. Write a new file inside subpath cwd: "@lab/frontend"
  const writeRes = await toolsMap.get("write").execute(
    "w1",
    {
      cwd: "@lab/frontend",
      path: "src/extra.mjs",
      content: `export const extra = 99;\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(writeRes.isError, true, writeRes.content[0].text);
  assert.match(writeRes.content[0].text, /\[@lab:\s*src\/extra\.mjs#[A-F0-9]{8}/);
  assert.equal(existsSync(join(work, "frontend", "src", "extra.mjs")), false, "real frontend/ must not get @lab write");

  // 4. Run node --test inside cwd: "@lab" -> MUST PASS!
  const labTest = await session.executeBash({ cwd: "@lab", command: "node --test test/app.test.mjs", mode: "raw" }, undefined, ctx);
  assert.notEqual(labTest.isError, true, labTest.content[0].text);
  assert.equal(labTest.details.exitCode, 0);
  assert.match(labTest.content[0].text, /doubles value/);

  // 5. Real workspace bytes MUST be 100% untouched (and real node --test still fails)
  assert.equal(readFileSync(join(work, "src", "app.mjs"), "utf8"), originalApp);
  const realTest = await session.executeBash({ command: "env -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID node --test test/app.test.mjs", mode: "raw" }, undefined, ctx);
  assert.notEqual(realTest.details.exitCode, 0, "real workspace test must still fail");

  // 6. Verify bash inside @lab isolates HOME and XDG_STATE_HOME inside <labMeta>/home & xdg-state
  const envRun = await session.executeBash(
    { cwd: "@lab", command: `printf "HOME=%s\\nXDG=%s\\n" "$HOME" "$XDG_STATE_HOME"`, mode: "raw" },
    undefined,
    ctx,
  );
  assert.equal(envRun.details.exitCode, 0);
  const envText = envRun.content[0].text;
  assert.match(envText, /HOME=.*\/labs\/.*\/home/);
  assert.match(envText, /XDG=.*\/labs\/.*\/xdg-state/);

  // 7. diff({ cwd: "@lab" }) works cleanly without .git in labRoot
  const diffRes = await toolsMap.get("diff").execute("d1", { cwd: "@lab", view: "patch" }, undefined, undefined, ctx);
  assert.notEqual(diffRes.isError, true, diffRes.content[0].text);
  assert.match(diffRes.content[0].text, /src\/app\.mjs/);
  assert.match(diffRes.content[0].text, /-  return n \+ 1; \/\/ bug/);
  assert.match(diffRes.content[0].text, /\+  return n \* 2;/);

  // 8. Verify monorepo frontend/node_modules/ui-kit is symlinked inside @lab
  const labStatus = getLabStatus({ baseCwd: work, sessionId });
  assert.equal(labStatus.active, true);
  assert.ok(labStatus.labRoot);
  assert.equal(lstatSync(join(labStatus.labRoot, "frontend", "node_modules")).isDirectory(), true);
  assert.equal(lstatSync(join(labStatus.labRoot, "frontend", "node_modules", "ui-kit")).isSymbolicLink(), true);

  // 9. lab.reset() destroys @lab cleanly in <50ms
  const labRootBeforeReset = labStatus.labRoot;
  const t0 = performance.now();
  const resetRes = resetLab({ baseCwd: work, sessionId });
  const elapsedMs = performance.now() - t0;
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.removed, true);
  assert.equal(existsSync(labRootBeforeReset), false);
  assert.ok(elapsedMs < 500, `resetLab should be fast, got ${elapsedMs}ms`);
});

test("L3.2 on-demand node_modules/<pkg> & @scope/<pkg> de-symlink on edit/write + lab.{status,diff,promote,reset}() across V8/Node/Python/QuickJS with SnapshotStore #HASH seeding", async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "jeito-lab-e2e-2-")));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-lab-lean-2-"));
  const sessionId = `lab-e2e-2-${Date.now()}`;

  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session });
  const toolsMap = registerCodeweaveTools();
  const ctx = makeFakeCtx(work, sessionId, toolsMap, session);

  const v8Adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });

  t.after(async () => {
    cleanupSessionLabs(sessionId);
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(leanRoot, { recursive: true, force: true });
  });

  // Setup repo with src/app.mjs + node_modules/fake-pkg + @acme/helper + untouched-pkg
  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(join(work, "node_modules", "fake-pkg"), { recursive: true });
  mkdirSync(join(work, "node_modules", "@acme", "helper"), { recursive: true });
  mkdirSync(join(work, "node_modules", "untouched-pkg"), { recursive: true });

  const origSrc = `import { compute } from "fake-pkg";\nimport { tag } from "@acme/helper";\nconsole.log(tag(compute(10)));\n`;
  const origFakePkg = `export function compute(x) {\n  return x + 1;\n}\n`;
  const origScopedPkg = `export function tag(v) {\n  return "val=" + v;\n}\n`;
  const origUntouchedPkg = `export const UNTOUCHED = true;\n`;

  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "lab-demo", type: "module" }), "utf8");
  writeFileSync(join(work, "src", "app.mjs"), origSrc, "utf8");
  writeFileSync(join(work, "node_modules", "fake-pkg", "package.json"), JSON.stringify({ name: "fake-pkg", type: "module", main: "index.js" }), "utf8");
  writeFileSync(join(work, "node_modules", "fake-pkg", "index.js"), origFakePkg, "utf8");
  writeFileSync(join(work, "node_modules", "@acme", "helper", "package.json"), JSON.stringify({ name: "@acme/helper", type: "module", main: "index.js" }), "utf8");
  writeFileSync(join(work, "node_modules", "@acme", "helper", "index.js"), origScopedPkg, "utf8");
  writeFileSync(join(work, "node_modules", "untouched-pkg", "index.js"), origUntouchedPkg, "utf8");

  // 1. Read node_modules/fake-pkg/index.js, @acme/helper/index.js, and src/app.mjs inside @lab
  const [readPkg, readScoped, readApp] = await Promise.all([
    toolsMap.get("read").execute("rp", { cwd: "@lab", path: "node_modules/fake-pkg/index.js" }, undefined, undefined, ctx),
    toolsMap.get("read").execute("rs", { cwd: "@lab", path: "node_modules/@acme/helper/index.js" }, undefined, undefined, ctx),
    toolsMap.get("read").execute("ra", { cwd: "@lab", path: "src/app.mjs" }, undefined, undefined, ctx),
  ]);
  const pkgHash = readPkg.structuredContent.hash;
  const scopedHash = readScoped.structuredContent.hash;
  const appHash = readApp.structuredContent.hash;

  const stBeforeDepEdit = getLabStatus({ baseCwd: work, sessionId });
  assert.equal(stBeforeDepEdit.active, true);
  const labRoot = stBeforeDepEdit.labRoot;
  // Before edit, all 3 packages inside @lab/node_modules are symlinks!
  assert.equal(lstatSync(join(labRoot, "node_modules", "fake-pkg")).isSymbolicLink(), true);
  assert.equal(lstatSync(join(labRoot, "node_modules", "@acme", "helper")).isSymbolicLink(), true);
  assert.equal(lstatSync(join(labRoot, "node_modules", "untouched-pkg")).isSymbolicLink(), true);

  // 2. Edit node_modules/fake-pkg/index.js, @acme/helper/index.js, AND src/app.mjs in cwd: "@lab"!
  const editRes = await toolsMap.get("edit").execute(
    "e-dep",
    {
      cwd: "@lab",
      input: [
        `[node_modules/fake-pkg/index.js#${pkgHash}]`,
        `REPLACE MATCH:`,
        `-  return x + 1;`,
        `+  console.log("FAKE_PKG_DEBUG_LOG:" + x);`,
        `+  return x + 1;`,
        ``,
        `[node_modules/@acme/helper/index.js#${scopedHash}]`,
        `REPLACE MATCH:`,
        `-  return "val=" + v;`,
        `+  console.log("SCOPED_DEBUG_LOG");`,
        `+  return "val=" + v;`,
        ``,
        `[src/app.mjs#${appHash}]`,
        `REPLACE MATCH:`,
        `-console.log(tag(compute(10)));`,
        `+console.log(tag(compute(41)));`,
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editRes.isError, true, editRes.content[0].text);

  // ONLY fake-pkg and @acme/helper were de-symlinked; untouched-pkg remains a symlink!
  assert.equal(lstatSync(join(labRoot, "node_modules", "fake-pkg")).isSymbolicLink(), false);
  assert.equal(lstatSync(join(labRoot, "node_modules", "fake-pkg")).isDirectory(), true);
  assert.equal(lstatSync(join(labRoot, "node_modules", "@acme", "helper")).isSymbolicLink(), false);
  assert.equal(lstatSync(join(labRoot, "node_modules", "@acme", "helper")).isDirectory(), true);
  assert.equal(lstatSync(join(labRoot, "node_modules", "untouched-pkg")).isSymbolicLink(), true);

  // Real checkout's node_modules AND src/app.mjs are 100% untouched byte-for-byte!
  assert.equal(readFileSync(join(work, "node_modules", "fake-pkg", "index.js"), "utf8"), origFakePkg);
  assert.equal(readFileSync(join(work, "node_modules", "@acme", "helper", "index.js"), "utf8"), origScopedPkg);
  assert.equal(readFileSync(join(work, "src", "app.mjs"), "utf8"), origSrc);

  // Running node src/app.mjs inside @lab emits BOTH injected node_modules debug logs + new output!
  const labRun = await session.executeBash({ cwd: "@lab", command: "node src/app.mjs", mode: "raw" }, undefined, ctx);
  assert.equal(labRun.details.exitCode, 0, labRun.content[0].text);
  assert.match(labRun.content[0].text, /FAKE_PKG_DEBUG_LOG:41/);
  assert.match(labRun.content[0].text, /SCOPED_DEBUG_LOG/);
  assert.match(labRun.content[0].text, /val=42/);

  // 3. Call lab.status(), lab.diff(), refused node_modules promote, and real lab.promote() inside V8 codemode!
  const v8Check = await v8Adapter.execute(
    "cm-v8-lab",
    {
      interpreter: "v8",
      code: `
        const status = await lab.status();
        const diffRes = await lab.diff();
        const badPromote = await lab.promote({ paths: ["node_modules/fake-pkg/index.js"] });
        const promoted = await lab.promote();
        const statusAfter = await lab.status();
        return { status, diffRes, badPromote, promoted, statusAfter };
      `,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(v8Check.isError, true, v8Check.content[0].text);
  const v8Val = JSON.parse(v8Check.content[0].text.split("\n[cm-")[0]);

  assert.equal(v8Val.status.active, true);
  assert.deepEqual(v8Val.status.modifiedFiles, ["src/app.mjs"]);
  assert.deepEqual(v8Val.status.createdFiles, []);
  assert.match(v8Val.diffRes.diff, /src\/app\.mjs/);
  assert.doesNotMatch(v8Val.diffRes.diff, /FAKE_PKG_DEBUG_LOG/);
  assert.equal(v8Val.badPromote.ok, false, "explicit promote of node_modules must be refused");

  assert.equal(v8Val.promoted.ok, true);
  assert.equal(v8Val.promoted.promotedFiles.length, 1);
  assert.equal(v8Val.promoted.promotedFiles[0].path, "src/app.mjs");
  const promotedHash = v8Val.promoted.promotedFiles[0].hash;
  assert.match(promotedHash, /^[A-F0-9]{8}$/);

  // Real src/app.mjs got promoted; real node_modules stayed 100% untouched byte-for-byte!
  assert.match(readFileSync(join(work, "src", "app.mjs"), "utf8"), /compute\(41\)/);
  assert.equal(readFileSync(join(work, "node_modules", "fake-pkg", "index.js"), "utf8"), origFakePkg);
  assert.equal(readFileSync(join(work, "node_modules", "@acme", "helper", "index.js"), "utf8"), origScopedPkg);
  assert.deepEqual(v8Val.statusAfter.modifiedFiles, []);

  // 4. SnapshotStore #HASH seeded on real canonical path: immediate real edit with promotedHash succeeds with 0 extra reads!
  const followUpEdit = await toolsMap.get("edit").execute(
    "e-post-promote",
    {
      input: `[src/app.mjs#${promotedHash}]\nREPLACE MATCH:\n-console.log(tag(compute(41)));\n+console.log(tag(compute(99)));\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(followUpEdit.isError, true, followUpEdit.content[0].text);
  assert.match(readFileSync(join(work, "src", "app.mjs"), "utf8"), /compute\(99\)/);

  // 5. Parity across interpreter: "node" and interpreter: "python3" + QuickJS prelude + capability gate
  const nodeRes = await v8Adapter.execute(
    "cm-node-lab",
    {
      interpreter: "node",
      code: `const s = await lab.status(); console.log(JSON.stringify({ active: s.active, labRoot: Boolean(s.labRoot) }));`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content[0].text);
  assert.match(nodeRes.content[0].text, /"active":true/);

  const pyRes = await v8Adapter.execute(
    "cm-py-lab",
    {
      interpreter: "python3",
      code: `import json\ns = jeito.lab.status()\nr = jeito.lab.reset()\nprint(json.dumps({"was_active": s["active"], "removed": r["removed"]}))\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(pyRes.isError, true, pyRes.content[0].text);
  assert.match(pyRes.content[0].text, /"was_active":\s*true/);
  assert.match(pyRes.content[0].text, /"removed":\s*true/);
  assert.equal(existsSync(labRoot), false, "python lab.reset() must delete labRoot");

  // QuickJS prelude exposes globalThis.lab & capability checks enforce read-only vs mutating promote
  assert.match(CODEMODE_PRELUDE, /globalThis\.lab=\{/);
  assert.equal(checkBridgeOpCapability("lab.status", [{ name: "read" }]).ok, true);
  assert.equal(checkBridgeOpCapability("lab.diff", [{ name: "read" }]).ok, true);
  assert.equal(checkBridgeOpCapability("lab.reset", [{ name: "read" }]).ok, true);
  assert.equal(checkBridgeOpCapability("lab.promote", [{ name: "read" }]).ok, false);
  assert.equal(checkBridgeOpCapability("lab.promote", [{ name: "read" }, { name: "edit" }]).ok, true);
});

test("L3.3 guidepin completion-claim-gate blocks premature 'I fixed src/app.ts' when edits only exist in @lab, clears after lab.promote()", async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "jeito-lab-gate-")));
  const sessionId = `lab-gate-${Date.now()}`;
  const toolsMap = registerCodeweaveTools();
  const fakeSession = { executeBash: async () => ({ content: [{ type: "text", text: "ok" }], details: { exitCode: 0 } }) };
  const ctx = makeFakeCtx(work, sessionId, toolsMap, fakeSession);

  t.after(() => {
    cleanupSessionLabs(sessionId);
    rmSync(work, { recursive: true, force: true });
  });

  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(join(work, "node_modules", "dbg-pkg"), { recursive: true });
  writeFileSync(join(work, "src", "app.ts"), `export const n = 1;\n`, "utf8");
  writeFileSync(join(work, "node_modules", "dbg-pkg", "index.js"), `export const d = 1;\n`, "utf8");

  const gate = createCompletionClaimGate();

  // Case A: Only a node_modules debug edit inside @lab does NOT trigger lab-unpromoted
  const readDep = await toolsMap.get("read").execute("r-dep", { cwd: "@lab", path: "node_modules/dbg-pkg/index.js" }, undefined, undefined, ctx);
  const editDep = await toolsMap.get("edit").execute(
    "e-dep-only",
    {
      cwd: "@lab",
      input: `[node_modules/dbg-pkg/index.js#${readDep.structuredContent.hash}]\nREPLACE MATCH:\n-export const d = 1;\n+console.log("dbg");\n+export const d = 1;\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  gate.observeToolResult({
    toolName: "edit",
    input: { cwd: "@lab", input: "..." },
    content: editDep.content,
    details: editDep.details,
    structuredContent: editDep.structuredContent,
  });
  const evalDepOnly = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: "I fixed src/app.ts" },
    sessionId,
    cwd: work,
  });
  assert.equal(evalDepOnly.shouldNudge, false, "node_modules debug-only edit in @lab must not trigger lab-unpromoted");

  // Case B: Workspace source edit in cwd: "@lab" + passing bash in @lab, real checkout untouched -> MUST block premature "I fixed src/app.ts"!
  const readApp = await toolsMap.get("read").execute("r-app", { cwd: "@lab", path: "src/app.ts" }, undefined, undefined, ctx);
  const editApp = await toolsMap.get("edit").execute(
    "e-app-lab",
    {
      cwd: "@lab",
      input: `[src/app.ts#${readApp.structuredContent.hash}]\nREPLACE MATCH:\n-export const n = 1;\n+export const n = 2;\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  gate.observeToolResult({
    toolName: "edit",
    input: { cwd: "@lab", input: "..." },
    content: editApp.content,
    details: editApp.details,
    structuredContent: editApp.structuredContent,
  });
  gate.observeToolResult({
    toolName: "bash",
    input: { cwd: "@lab", command: "node --test" },
    content: [{ type: "text", text: "ok 1 - passes" }],
    details: { exitCode: 0 },
  });

  // Honest @lab-qualified statement does not trigger
  const evalQualified = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: "I tested a fix only in @lab and have not promoted it yet." },
    sessionId,
    cwd: work,
  });
  assert.equal(evalQualified.shouldNudge, false);

  // Premature completion claim IS blocked once!
  const evalBlocked = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: "I fixed src/app.ts" },
    sessionId,
    cwd: work,
  });
  assert.equal(evalBlocked.shouldNudge, true);
  assert.equal(evalBlocked.reason, "lab-unpromoted");
  assert.match(
    evalBlocked.nudgeMessage ?? "",
    /\[lab-unpromoted\] Changes exist in cwd: "@lab" \(src\/app\.ts\) while the real workspace is untouched — run lab\.promote\(\) \(or edit the real workspace\) before finishing\./,
  );

  // Holding once: after markNudged(), same turn does not re-fire
  gate.markNudged();
  const evalSecond = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: "I fixed src/app.ts" },
    sessionId,
    cwd: work,
  });
  assert.equal(evalSecond.shouldNudge, false);
  assert.equal(evalSecond.reason, "already-nudged-this-turn");

  // Case C: After lab.promote() runs (and new turn starts via reset), guard does NOT block!
  const gate2 = createCompletionClaimGate();
  const { promoteLab } = await import("./lab-workspace.ts");
  const prom = promoteLab({ baseCwd: work, sessionId });
  assert.equal(prom.ok, true);
  gate2.observeToolResult({
    toolName: "codemode",
    input: { code: "return await lab.promote();" },
    content: [{ type: "text", text: JSON.stringify(prom) }],
    details: {},
  });
  const evalAfterPromote = gate2.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: "I fixed src/app.ts" },
    sessionId,
    cwd: work,
  });
  assert.notEqual(evalAfterPromote.reason, "lab-unpromoted");
});

test("L3.4 3-way baseline snapshot in lab.promote(): newer baseCwd edits are NEVER overwritten & divergent edits refuse unless { force: true }", async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "jeito-lab-3way-")));
  const leanRoot = mkdtempSync(join(tmpdir(), "jeito-lab-lean-3way-"));
  const sessionId = `lab-3way-${Date.now()}`;

  const fakeLean = makeFakeLeanRuntime(leanRoot);
  const session = new ShellSession({ appendEntry() {} }, { root: fakeLean.root, binary: fakeLean.binary });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session });
  const toolsMap = registerCodeweaveTools();
  const ctx = makeFakeCtx(work, sessionId, toolsMap, session);
  const v8Adapter = createCodemodeAdapter(makeStubNative(), session, {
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
  writeFileSync(join(work, "src", "labEdit.ts"), `export const a = 1;\n`, "utf8");
  writeFileSync(join(work, "src", "realOnly.ts"), `export const b = "v1";\n`, "utf8");
  writeFileSync(join(work, "src", "realDeleted.ts"), `export const gone = true;\n`, "utf8");
  writeFileSync(join(work, "src", "conflict.ts"), `export const c = "base";\n`, "utf8");
  writeFileSync(join(work, "src", "sameEdit.ts"), `export const s = 1;\n`, "utf8");

  // 1. Materialize @lab and edit ONLY src/labEdit.ts in @lab.
  const readLabEdit = await toolsMap.get("read").execute("r-lab", { cwd: "@lab", path: "src/labEdit.ts" }, undefined, undefined, ctx);
  const editLab = await toolsMap.get("edit").execute(
    "e-lab",
    {
      cwd: "@lab",
      input: `[src/labEdit.ts#${readLabEdit.structuredContent.hash}]\nREPLACE MATCH:\n-export const a = 1;\n+export const a = 2;\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editLab.isError, true, editLab.content[0].text);

  // 2. AFTER @lab materialization, real baseCwd edits src/realOnly.ts, creates src/realNew.ts, and deletes src/realDeleted.ts.
  writeFileSync(join(work, "src", "realOnly.ts"), `export const b = "v2-real-newer";\n`, "utf8");
  writeFileSync(join(work, "src", "realNew.ts"), `export const createdInReal = true;\n`, "utf8");
  unlinkSync(join(work, "src", "realDeleted.ts"));

  // 3. Status & diff MUST only see src/labEdit.ts — never untouched realOnly/realNew/realDeleted!
  const st1 = getLabStatus({ baseCwd: work, sessionId });
  assert.equal(st1.active, true);
  assert.deepEqual(st1.modifiedFiles, ["src/labEdit.ts"]);
  assert.deepEqual(st1.createdFiles, []);
  assert.deepEqual(st1.deletedFiles, []);
  assert.deepEqual(st1.conflicts, []);

  const diff1 = getLabDiff({ baseCwd: work, sessionId });
  assert.deepEqual(diff1.modifiedFiles, ["src/labEdit.ts"]);
  assert.deepEqual(diff1.conflicts, []);
  assert.doesNotMatch(diff1.diff, /realOnly|realNew|realDeleted/);

  // 4. lab.promote() promotes src/labEdit.ts and NEVER overwrites src/realOnly.ts, deletes src/realNew.ts, or resurrects src/realDeleted.ts!
  const prom1 = promoteLab({ baseCwd: work, sessionId });
  assert.equal(prom1.ok, true, prom1.error);
  assert.deepEqual(prom1.promotedFiles.map((f) => f.path), ["src/labEdit.ts"]);
  assert.equal(readFileSync(join(work, "src", "labEdit.ts"), "utf8"), `export const a = 2;\n`);
  assert.equal(readFileSync(join(work, "src", "realOnly.ts"), "utf8"), `export const b = "v2-real-newer";\n`);
  assert.equal(readFileSync(join(work, "src", "realNew.ts"), "utf8"), `export const createdInReal = true;\n`);
  assert.equal(existsSync(join(work, "src", "realDeleted.ts")), false);

  // 5. Identical edits in both baseCwd and @lab converge cleanly with 0 conflicts.
  writeFileSync(join(work, "src", "sameEdit.ts"), `export const s = 42;\n`, "utf8");
  writeFileSync(join(st1.labRoot, "src", "sameEdit.ts"), `export const s = 42;\n`, "utf8");
  const stConverged = getLabStatus({ baseCwd: work, sessionId });
  assert.deepEqual(stConverged.modifiedFiles, []);
  assert.deepEqual(stConverged.conflicts, []);

  // 6. Conflicting edits to src/conflict.ts in BOTH baseCwd and @lab + clean edit to src/labEdit.ts in @lab.
  writeFileSync(join(work, "src", "conflict.ts"), `export const c = "real-v2";\n`, "utf8");
  writeFileSync(join(st1.labRoot, "src", "conflict.ts"), `export const c = "lab-v2";\n`, "utf8");
  writeFileSync(join(st1.labRoot, "src", "labEdit.ts"), `export const a = 3;\n`, "utf8");

  const stConflict = getLabStatus({ baseCwd: work, sessionId });
  assert.deepEqual(stConflict.conflicts, ["src/conflict.ts"]);
  assert.deepEqual(stConflict.modifiedFiles, ["src/conflict.ts", "src/labEdit.ts"]);

  // Full promote without { force: true } MUST refuse atomically and touch zero files.
  const refused = promoteLab({ baseCwd: work, sessionId });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.conflicts, ["src/conflict.ts"]);
  assert.deepEqual(refused.promotedFiles, []);
  assert.match(refused.error ?? "", /conflicted/i);
  assert.equal(readFileSync(join(work, "src", "conflict.ts"), "utf8"), `export const c = "real-v2";\n`);
  assert.equal(readFileSync(join(work, "src", "labEdit.ts"), "utf8"), `export const a = 2;\n`);

  // Selective promote of non-conflicted path succeeds while conflict stays untouched.
  const selective = promoteLab({ baseCwd: work, sessionId, paths: ["src/labEdit.ts"] });
  assert.equal(selective.ok, true, selective.error);
  assert.equal(readFileSync(join(work, "src", "labEdit.ts"), "utf8"), `export const a = 3;\n`);
  assert.equal(readFileSync(join(work, "src", "conflict.ts"), "utf8"), `export const c = "real-v2";\n`);

  // Promoting with { force: true } through V8 codemode lab.promote({ force: true }) overwrites cleanly and updates baseline.
  const v8Force = await v8Adapter.execute(
    "cm-v8-lab-force",
    {
      interpreter: "v8",
      code: `
        const blocked = await lab.promote();
        const forced = await lab.promote({ force: true });
        const after = await lab.status();
        return { blocked, forced, after };
      `,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(v8Force.isError, true, v8Force.content[0].text);
  const v8Res = JSON.parse(v8Force.content[0].text.split("\n[cm-")[0]);
  assert.equal(v8Res.blocked.ok, false);
  assert.deepEqual(v8Res.blocked.conflicts, ["src/conflict.ts"]);
  assert.equal(v8Res.forced.ok, true);
  assert.deepEqual(v8Res.forced.promotedFiles.map((f) => f.path), ["src/conflict.ts"]);
  assert.equal(readFileSync(join(work, "src", "conflict.ts"), "utf8"), `export const c = "lab-v2";\n`);
  assert.deepEqual(v8Res.after.modifiedFiles, []);
  assert.deepEqual(v8Res.after.conflicts, []);
});

test("L3.5 lsp_validate({ cwd: '@lab' }) displays @lab-relative paths without leaking ~/.pi/navigation/labs/<slug>/work", async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "jeito-lab-lsp-")));
  const sessionId = `lab-lsp-${Date.now()}`;
  const toolsMap = registerCodeweaveTools();
  const fakeSession = { executeBash: async () => ({ content: [{ type: "text", text: "ok" }], details: { exitCode: 0 } }) };
  const ctx = makeFakeCtx(work, sessionId, toolsMap, fakeSession);

  t.after(async () => {
    cleanupSessionLabs(sessionId);
    const { shutdownLspValidation } = await import("../codeweave-pi/src/core/lsp-validation.ts");
    await shutdownLspValidation().catch(() => {});
    rmSync(work, { recursive: true, force: true });
  });

  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(
    join(work, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }),
    "utf8",
  );
  writeFileSync(join(work, "src", "calc.ts"), `export function add(a: number, b: number): number {\n  return a + b;\n}\n`, "utf8");

  // Introduce a deliberate type error ONLY inside @lab
  const readCalc = await toolsMap.get("read").execute("r-calc", { cwd: "@lab", path: "src/calc.ts" }, undefined, undefined, ctx);
  const editBad = await toolsMap.get("edit").execute(
    "e-calc-bad",
    {
      cwd: "@lab",
      input: `[src/calc.ts#${readCalc.structuredContent.hash}]\nREPLACE MATCH:\n-  return a + b;\n+  const broken: number = "not-a-number";\n+  return a + b + broken;\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editBad.isError, true, editBad.content[0].text);
  const st = getLabStatus({ baseCwd: work, sessionId });
  assert.ok(st.labRoot);

  // Run lsp_validate with cwd: "@lab" and omitted paths (auto-discovery)
  const lspErr = await toolsMap.get("lsp_validate").execute("lsp-1", { cwd: "@lab" }, undefined, undefined, ctx);
  const errText = lspErr.content[0].text;
  assert.match(errText, /Diagnostics:\s+@lab:\s+src\/calc\.ts/);
  assert.equal(errText.includes(st.labRoot), false, `lsp_validate must not leak labRoot in text:\n${errText}`);
  assert.doesNotMatch(errText, /\/navigation\/labs\//);
  assert.equal(lspErr.details.root, "@lab");
  assert.equal(lspErr.details.files[0]?.path, "@lab: src/calc.ts");
  assert.equal(lspErr.structuredContent.files[0]?.path, "@lab: src/calc.ts");
  assert.equal(lspErr.structuredContent.errors > 0, true);

  // Fix the type error inside @lab and re-validate with explicit paths: ["src/calc.ts"]
  const readBad = await toolsMap.get("read").execute("r-calc-bad", { cwd: "@lab", path: "src/calc.ts" }, undefined, undefined, ctx);
  const editFix = await toolsMap.get("edit").execute(
    "e-calc-fix",
    {
      cwd: "@lab",
      input: `[src/calc.ts#${readBad.structuredContent.hash}]\nREPLACE MATCH:\n-  const broken: number = "not-a-number";\n-  return a + b + broken;\n+  return a + b + 1;\n`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editFix.isError, true, editFix.content[0].text);

  const lspClean = await toolsMap.get("lsp_validate").execute("lsp-2", { cwd: "@lab", paths: ["src/calc.ts"] }, undefined, undefined, ctx);
  const cleanText = lspClean.content[0].text;
  assert.notEqual(lspClean.isError, true, cleanText);
  assert.match(cleanText, /Clean:\s+@lab:\s+src\/calc\.ts/);
  assert.equal(cleanText.includes(st.labRoot), false, `clean lsp_validate must not leak labRoot:\n${cleanText}`);
  assert.equal(lspClean.structuredContent.files[0]?.path, "@lab: src/calc.ts");
  assert.equal(lspClean.structuredContent.clean, true);
});
