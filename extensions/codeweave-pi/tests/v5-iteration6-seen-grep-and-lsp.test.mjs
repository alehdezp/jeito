import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";

import jeitoCodeweavePiExtension from "../index.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { createMarkdownFrontmatterExposureState } from "../src/core/markdown-frontmatter.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { clearEdgesFooterShown } from "../src/core/edges-footer.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { prewarmLspForFile, resetLspPrewarmState, shutdownLspValidation } from "../src/core/lsp-validation.ts";
import { CODEMODE_PRELUDE, getCodemodeBridge, registerShellBridgeOps } from "../../shell/codemode-adapter.ts";
import { CARDS_TEXTBOOK } from "../../shell/codemode-textbook.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(cwd) {
  const run = (...args) => {
    const res = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Iter6 Tester",
        GIT_AUTHOR_EMAIL: "iter6@example.com",
        GIT_COMMITTER_NAME: "Iter6 Tester",
        GIT_COMMITTER_EMAIL: "iter6@example.com",
      },
    });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  };
  run("init", "-b", "main");
  run("config", "user.email", "iter6@example.com");
  run("config", "user.name", "Iter6 Tester");
}

function makeFakePi() {
  const tools = new Map();
  const events = new Map();
  return {
    tools,
    events,
    registerTool(spec) { tools.set(spec.name, spec); },
    on(name, handler) {
      const list = events.get(name) ?? [];
      list.push(handler);
      events.set(name, list);
    },
    registerCommand() {},
    registerShortcut() {},
    getActiveTools() { return [...tools.keys()]; },
    getAllTools() { return [...tools.values()]; },
    setActiveTools() {},
  };
}

async function runPreludeScript(userCode, toolsObj) {
  const sandbox = vm.createContext({ tools: toolsObj, console });
  return await vm.runInContext(
    `(async () => {\n${CODEMODE_PRELUDE}\n${userCode}\n})();`,
    sandbox,
  );
}

// ---------------------------------------------------------------------------
// 1. Seen-aware direct grep
// ---------------------------------------------------------------------------
test("Item 1: direct grep collapses full-seen files, shows unseen files in full, detects disk edits, and keeps codemode + structuredContent un-elided", async (t) => {
  const root = makeTempDir("v5-iter6-seen-grep-");
  t.after(() => {
    snapshots.clear();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });

  // src/a.ts has 14 matches across 2 functions (tests multi-group collapse + >12 line cap "+2 more")
  const aLines = [
    "export function alphaOne() {",
    ...Array.from({ length: 7 }, (_, i) => `  const a${i} = sharedToken(${i});`),
    "}",
    "",
    "export function alphaTwo() {",
    ...Array.from({ length: 7 }, (_, i) => `  const b${i} = sharedToken(${i + 7});`),
    "}",
  ];
  writeFileSync(join(root, "src", "a.ts"), `${aLines.join("\n")}\n`);

  // src/b.ts has 2 matches
  const bLines = [
    "export function betaRun() {",
    "  const first = sharedToken(100);",
    "  return sharedToken(200) + first;",
    "}",
  ];
  writeFileSync(join(root, "src", "b.ts"), `${bLines.join("\n")}\n`);

  const pi = makeFakePi();
  const isCodemodeCall = id => id.startsWith("cm-");
  registerReadTool(pi, createMarkdownFrontmatterExposureState(), { isCodemodeCall });
  registerGrepTool(pi, { isCodemodeCall });
  const readTool = pi.tools.get("read");
  const grepTool = pi.tools.get("grep");

  const sessionId = "iter6-seen-grep-session";
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => root,
      getBranch: () => [],
    },
  };

  // Step 1: Read src/a.ts in full; leave src/b.ts unseen.
  const readA = await readTool.execute("r-a", { path: "src/a.ts" }, undefined, undefined, ctx);
  assert.equal(readA.structuredContent.ok, true);
  assert.equal(readA.structuredContent.full, true);
  const hashA = readA.structuredContent.hash;
  assert.ok(hashA);

  // Step 2: Direct grep -> a.ts collapsed to 1 line with "+2 more", b.ts shown in full, structuredContent complete!
  const grep1 = await grepTool.execute("g-1", { pattern: "sharedToken" }, undefined, undefined, ctx);
  const text1 = grep1.content[0].text;
  assert.match(text1, new RegExp(`\\[already in context: src/a\\.ts#${hashA} — 14 matches at L2, L3, L4, L5, L6, L7, L8, L12, L13, L14, L15, L16, \\+2 more\\]`));
  assert.doesNotMatch(text1, /### \[src\/a\.ts#/);
  assert.match(text1, /### \[src\/b\.ts#/);
  assert.match(text1, /return sharedToken\(200\) \+ first;/);
  assert.doesNotMatch(text1, /All matched files are already in your active context above/);
  assert.equal(grep1.structuredContent.matches.length, 16, "structuredContent.matches must stay 100% un-elided");
  assert.equal(grep1.structuredContent.matches.filter(m => m.path === "src/a.ts").length, 14);
  assert.equal(grep1.structuredContent.matches.filter(m => m.path === "src/b.ts").length, 2);

  // Step 3: Explicit single-file grep on src/a.ts does NOT elide!
  const grepSingle = await grepTool.execute("g-single", { pattern: "sharedToken", paths: "src/a.ts" }, undefined, undefined, ctx);
  assert.match(grepSingle.content[0].text, /### \[src\/a\.ts#/);
  assert.doesNotMatch(grepSingle.content[0].text, /\[already in context:/);

  // Step 4: Codemode grep NEVER elides even for seen files!
  const grepCm = await grepTool.execute("cm-g", { pattern: "sharedToken" }, undefined, undefined, ctx);
  assert.match(grepCm.content[0].text, /### \[src\/a\.ts#/);
  assert.doesNotMatch(grepCm.content[0].text, /\[already in context:/);
  assert.equal(grepCm.structuredContent.matches.length, 16);

  // Step 5: Isolated mock ctx without sessionManager NEVER elides!
  const grepNoSess = await grepTool.execute("g-nosess", { pattern: "sharedToken" }, undefined, undefined, { cwd: root });
  assert.match(grepNoSess.content[0].text, /### \[src\/a\.ts#/);
  assert.doesNotMatch(grepNoSess.content[0].text, /\[already in context:/);

  // Step 6: Read src/b.ts in full too -> both collapsed + all-seen summary line!
  const readB = await readTool.execute("r-b", { path: "src/b.ts" }, undefined, undefined, ctx);
  assert.equal(readB.structuredContent.full, true);
  const hashB = readB.structuredContent.hash;

  const grep2 = await grepTool.execute("g-2", { pattern: "sharedToken" }, undefined, undefined, ctx);
  const text2 = grep2.content[0].text;
  assert.match(text2, new RegExp(`\\[already in context: src/a\\.ts#${hashA} — 14 matches at `));
  assert.match(text2, new RegExp(`\\[already in context: src/b\\.ts#${hashB} — 2 matches at L2, L3\\]`));
  assert.doesNotMatch(text2, /### \[src\/a\.ts#/);
  assert.doesNotMatch(text2, /### \[src\/b\.ts#/);
  assert.match(text2, /All matched files are already in your active context above \(0 unseen files matched\)\./);
  assert.equal(grep2.structuredContent.matches.length, 16);

  // Step 7: Modify src/a.ts on disk -> digest invalidated -> src/a.ts shown in full again while src/b.ts stays collapsed!
  writeFileSync(join(root, "src", "a.ts"), `${aLines.join("\n")}\nexport const extra = sharedToken(999);\n`);
  const grep3 = await grepTool.execute("g-3", { pattern: "sharedToken" }, undefined, undefined, ctx);
  const text3 = grep3.content[0].text;
  assert.match(text3, /### \[src\/a\.ts#/);
  assert.match(text3, /export const extra = sharedToken\(999\);/);
  assert.match(text3, new RegExp(`\\[already in context: src/b\\.ts#${hashB} — 2 matches at L2, L3\\]`));
  assert.doesNotMatch(text3, /All matched files are already in your active context above/);
  assert.equal(grep3.structuredContent.matches.length, 17);
});

// ---------------------------------------------------------------------------
// 2. config/tool.yaml ordering + config/APPEND_SYSTEM.md sufficiency & codemode guidance
// ---------------------------------------------------------------------------
test("Item 2: config/tool.yaml puts codemode #1 in policy.order and APPEND_SYSTEM.md encodes sufficiency + codemode/edit-verify guidance", () => {
  const toolYaml = readFileSync(join(REPO_ROOT, "config", "tool.yaml"), "utf8");
  const orderBlock = toolYaml.match(/  order:\n((?:    - [^\n]+\n)+)/);
  assert.ok(orderBlock, "expected policy.order block in config/tool.yaml");
  const orderedTools = orderBlock[1]
    .trim()
    .split("\n")
    .map(line => line.replace(/^\s*-\s*/, "").trim());
  assert.equal(orderedTools[0], "codemode", `expected codemode to be #1 in policy.order, got ${orderedTools[0]}`);
  assert.equal(orderedTools[1], "read");
  assert.equal(orderedTools[2], "edit");
  assert.equal(orderedTools[3], "write");

  const appendSystem = readFileSync(join(REPO_ROOT, "config", "APPEND_SYSTEM.md"), "utf8");
  assert.match(appendSystem, /thinking: high/i);
  assert.match(appendSystem, /Promise\.all\(\.\.\.\)/);
  assert.match(appendSystem, /verify:\s*"<test cmd>"/);
  assert.match(appendSystem, /authoritative-owner sufficiency/i);
  assert.match(appendSystem, /answer or edit immediately instead of opening tangential neighbor docs or re-grepping files already read in full/i);
  assert.doesNotMatch(appendSystem, /adjacent docs under alternate terms/i);
  assert.match(CARDS_TEXTBOOK, /verify\.lsp\(/);
});

// ---------------------------------------------------------------------------
// 3. Async LSP pre-warm throttling & verify.lsp() inside codemode
// ---------------------------------------------------------------------------
test("Item 3a: prewarmLspForFile is non-blocking, silent no-op in tests by default, and throttled once per (root, serverId) when enabled", async (t) => {
  const root = makeTempDir("v5-iter6-prewarm-");
  const prevEnable = process.env.JEITO_ENABLE_LSP_PREWARM;
  t.after(async () => {
    if (prevEnable === undefined) delete process.env.JEITO_ENABLE_LSP_PREWARM;
    else process.env.JEITO_ENABLE_LSP_PREWARM = prevEnable;
    resetLspPrewarmState();
    await shutdownLspValidation();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "src"), { recursive: true });
  const tsA = join(root, "src", "a.ts");
  const tsB = join(root, "src", "b.ts");
  const mdFile = join(root, "README.md");
  writeFileSync(tsA, "export const a: number = 1;\n");
  writeFileSync(tsB, "export const b: number = 2;\n");
  writeFileSync(mdFile, "# Readme\n");

  const touched = [];
  const fakeDeps = {
    async initConfig() {},
    getService() {
      return {
        supportsLSP: p => p.endsWith(".ts"),
        async touchFile(p) { touched.push(p); return []; },
        async shutdown() {},
      };
    },
    groupFiles: ps => [{ id: "typescript", files: ps }],
    async runGroups() {},
    resetService() {},
  };

  // Default inside node --test: strict no-op (never spawns tsserver)
  delete process.env.JEITO_ENABLE_LSP_PREWARM;
  resetLspPrewarmState();
  prewarmLspForFile(tsA, root, { hasSession: true, dependencies: fakeDeps });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(touched.length, 0, "prewarm must be a no-op under test runner unless JEITO_ENABLE_LSP_PREWARM=1");

  // Explicitly enabled: non-blocking, runs asynchronously via setImmediate, throttled once per (root, serverId)
  process.env.JEITO_ENABLE_LSP_PREWARM = "1";
  resetLspPrewarmState();
  prewarmLspForFile(mdFile, root, { hasSession: true, dependencies: fakeDeps });
  prewarmLspForFile(tsA, root, { hasSession: true, dependencies: fakeDeps });
  prewarmLspForFile(tsB, root, { hasSession: true, dependencies: fakeDeps });
  // Must NOT have run synchronously
  assert.equal(touched.length, 0, "prewarmLspForFile must return synchronously without blocking");
  await new Promise(r => setTimeout(r, 40));
  assert.equal(touched.length, 1, "prewarm must throttle to once per (root, serverId)");
  assert.equal(touched[0], tsA);
});

test("Item 3b: await verify.lsp(['src/clean.ts']) inside codemode returns structured { ok, status, clean, checked, errors, files, skipped }", async (t) => {
  const root = makeTempDir("v5-iter6-verify-lsp-");
  t.after(async () => {
    await shutdownLspValidation();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "ESNext", noEmit: true } }));
  writeFileSync(join(root, "src", "clean.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  writeFileSync(join(root, "notes.txt"), "plain text file\n");

  // Commit files so clean-repo default verify.lsp() check can also be verified
  spawnSync("git", ["add", "."], { cwd: root });
  spawnSync("git", ["commit", "-q", "-m", "init"], {
    cwd: root,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Iter6 Tester",
      GIT_AUTHOR_EMAIL: "iter6@example.com",
      GIT_COMMITTER_NAME: "Iter6 Tester",
      GIT_COMMITTER_EMAIL: "iter6@example.com",
    },
  });

  const pi = makeFakePi();
  jeitoCodeweavePiExtension(pi);
  registerShellBridgeOps();
  const bridge = getCodemodeBridge();
  const ctx = { cwd: root };

  const toolsObj = {
    async __jeito_rt({ op, args }) {
      const handler = bridge.get(op);
      assert.ok(handler, `missing __jeito_rt handler for ${op}`);
      return await handler(args, ctx);
    },
  };

  // 1. Explicit paths array: verify.lsp(["src/clean.ts"])
  const resTs = await runPreludeScript(`return await verify.lsp(["src/clean.ts"]);`, toolsObj);
  assert.equal(typeof resTs.ok, "boolean");
  assert.ok(["success", "warning", "error"].includes(resTs.status));
  assert.equal(typeof resTs.clean, "boolean");
  assert.equal(typeof resTs.checked, "number");
  assert.equal(typeof resTs.errors, "number");
  assert.ok(Array.isArray(resTs.files) && resTs.files.length === 1);
  assert.ok(Array.isArray(resTs.skipped));
  assert.equal(resTs.ok, true);
  if (resTs.files[0].status === "clean") {
    assert.equal(resTs.clean, true);
    assert.equal(resTs.checked, 1);
    assert.equal(resTs.errors, 0);
  }

  // 2. Unsupported file still returns structured contract with skipped[] populated
  const resTxt = await runPreludeScript(`return await verify.lsp("notes.txt");`, toolsObj);
  assert.equal(resTxt.ok, true);
  assert.equal(resTxt.status, "warning");
  assert.equal(resTxt.clean, false);
  assert.equal(resTxt.checked, 0);
  assert.equal(resTxt.errors, 0);
  assert.equal(resTxt.files.length, 1);
  assert.equal(resTxt.files[0].status, "unsupported");
  assert.equal(resTxt.skipped.length, 1);

  // 3. Omitted paths on clean git repo returns clean 0-checked result without spawning servers
  const resEmpty = await runPreludeScript(`return await verify.lsp();`, toolsObj);
  assert.deepEqual(resEmpty, {
    ok: true,
    status: "success",
    clean: true,
    checked: 0,
    errors: 0,
    files: [],
    skipped: [],
  });
});

// ---------------------------------------------------------------------------
// 4. Fullscreen TUI ghost-text prevention: notifyNavigation stderr fallback
// ---------------------------------------------------------------------------
test("notifyNavigation: skips raw process.stderr.write when ui.notify succeeds in interactive TUI, falls back only when headless or ui.notify throws", async (t) => {
  const commands = new Map();
  const events = new Map();
  const pi = {
    registerTool() {},
    on(name, handler) {
      const list = events.get(name) ?? [];
      list.push(handler);
      events.set(name, list);
    },
    registerCommand(name, spec) { commands.set(name, spec); },
    registerShortcut() {},
    getActiveTools() { return []; },
    getAllTools() { return []; },
    setActiveTools() {},
  };
  jeitoCodeweavePiExtension(pi);

  const navSetup = commands.get("navigation-setup");
  assert.ok(navSetup && typeof navSetup.handler === "function", "navigation-setup command must be registered");

  const prevSuppress = process.env.PI_NAV_SUPPRESS_STDERR_NOTICE;
  delete process.env.PI_NAV_SUPPRESS_STDERR_NOTICE;
  const stderrWrites = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    stderrWrites.push(String(chunk));
    return true;
  };
  t.after(() => {
    process.stderr.write = originalWrite;
    if (prevSuppress === undefined) delete process.env.PI_NAV_SUPPRESS_STDERR_NOTICE;
    else process.env.PI_NAV_SUPPRESS_STDERR_NOTICE = prevSuppress;
  });

  // 1. Interactive TUI (hasUI: true + ui.notify succeeds): 0 raw stderr bytes written
  const uiNotes = [];
  navSetup.handler("", {
    hasUI: true,
    ui: { notify(message, type) { uiNotes.push({ message, type }); } },
  });
  assert.equal(uiNotes.length, 1, "interactive TUI must receive ui.notify");
  assert.equal(stderrWrites.length, 0, "interactive TUI must write 0 ghost bytes to process.stderr");

  // 2. Session-start read-only notice with interactive TUI: also 0 raw stderr bytes
  const root = makeTempDir("v5-iter6-tui-notify-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const startHandlers = events.get("session_start") ?? [];
  const startNotes = [];
  for (const h of startHandlers) {
    await h({ readOnly: true }, {
      cwd: root,
      hasUI: true,
      ui: { notify(message, type) { startNotes.push({ message, type }); } },
    });
  }
  assert.ok(startNotes.length >= 1, "session_start read-only notice must reach ui.notify");
  assert.equal(stderrWrites.length, 0, "session_start with interactive TUI must write 0 bytes to process.stderr");

  // 3. Headless mode (hasUI: false): falls back cleanly to process.stderr
  stderrWrites.length = 0;
  navSetup.handler("", { hasUI: false });
  assert.equal(stderrWrites.length, 1, "headless mode must fall back to process.stderr");
  assert.match(stderrWrites[0], /^\[jeito-codeweave-pi\] /);

  // 4. Interactive TUI where ui.notify throws: falls back to process.stderr
  stderrWrites.length = 0;
  navSetup.handler("", {
    hasUI: true,
    ui: { notify() { throw new Error("UI detached"); } },
  });
  assert.equal(stderrWrites.length, 1, "throwing ui.notify must fall back to process.stderr");
  assert.match(stderrWrites[0], /^\[jeito-codeweave-pi\] /);

  // 5. Headless mode with PI_NAV_SUPPRESS_STDERR_NOTICE=1: suppressed cleanly
  stderrWrites.length = 0;
  process.env.PI_NAV_SUPPRESS_STDERR_NOTICE = "1";
  navSetup.handler("", { hasUI: false });
  assert.equal(stderrWrites.length, 0, "PI_NAV_SUPPRESS_STDERR_NOTICE=1 must suppress headless stderr fallback");
});
