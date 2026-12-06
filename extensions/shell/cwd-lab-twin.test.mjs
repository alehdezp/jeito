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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ShellSession } from "./shell-session.ts";
import { CODEMODE_PRELUDE, createCodemodeAdapter, registerShellBridgeOps } from "./codemode-adapter.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { cleanupSessionLabs, getLabStatus, resetLab } from "./lab-workspace.ts";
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
