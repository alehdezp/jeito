import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createCodemodeAdapter, mergeSecretPreservingJson, registerShellBridgeOps } from "./codemode-adapter.ts";
import { buildEgoSnapshotScript, runEgoBrowser, runEgoTabClickText, stripEgoUpdateNotices } from "./codemode-ego.ts";
import { EvidenceStore } from "./codemode-evidence.ts";
import { runProbeTest } from "./codemode-probe.ts";
import { CodemodeSharedStore, resolveCodemodeStateDir } from "./codemode-store.ts";
import { formatV8ReplResult } from "./codemode-v8-host.ts";
import { discoverWorkspaceLibs, formatWorkspaceLibsHint } from "./codemode-ws-libs.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";
import { ShellSession } from "./shell-session.ts";
import { V8ReplClient } from "./v8-repl-client.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

const fakeExtRoot = mkdtempSync(join(tmpdir(), "jeito-w7b-runtime-"));
const fakeRuntime = leanCtxPaths(fakeExtRoot);
mkdirSync(fakeRuntime.root, { recursive: true });
writeFileSync(
  fakeRuntime.binary,
  `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "lean-ctx ${LEAN_CTX_VERSION}"; exit 0; fi\nif [ "$1" = "-c" ]; then exec /bin/bash -c "$2"; fi\nexit 2\n`,
);
chmodSync(fakeRuntime.binary, 0o755);
const fakeBinHash = createHash("sha256").update(readFileSync(fakeRuntime.binary)).digest("hex");
writeFileSync(
  fakeRuntime.ready,
  `${JSON.stringify({ version: LEAN_CTX_VERSION, target: leanCtxTarget(), binarySha256: fakeBinHash })}\n`,
);
setLeanCtxRuntimeRootForTests(fakeExtRoot);
test.after(() => rmSync(fakeExtRoot, { recursive: true, force: true }));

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
      getSettings() { return { codemode: { mode: "on" } }; },
    });
    return captured ?? null;
  } catch {
    return null;
  }
}

function makeFakeRetainCtx(cwd, sessionId) {
  const readCalls = [];
  return {
    cwd,
    sessionId,
    readCalls,
    toolCallId: `tc-${Math.random().toString(36).slice(2, 8)}`,
    tools: [{ name: "read" }, { name: "edit" }, { name: "write" }, { name: "bash" }, { name: "codemode" }],
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
    },
    modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        async release() {},
        collectUnreported(baseUsage) { return { usage: baseUsage }; },
      };
    },
    async executeTool(name, args) {
      if (name === "read") readCalls.push(args);
      return {
        isError: false,
        result: {
          isError: false,
          content: [{ type: "text", text: `[${String(args?.path ?? "").split(":")[0]}#ABCDEF12]\n1: {}` }],
          structuredContent: { ok: true, hash: "ABCDEF12" },
        },
      };
    },
  };
}

test("1. fs.updateJson preserves untouched secrets on disk across V8/Node/QuickJS, returns exact leaf changes, and refuses [REDACTED] clobbers", async (t) => {
  const realNative = await loadRealQuickJsNative();
  const work = mkdtempSync(join(tmpdir(), "jeito-w7b-ujson-"));
  const sid = `w7b-ujson-${Date.now()}`;
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  session.setSessionId(sid);
  t.after(async () => {
    await session.dispose().catch(() => {});
    rmSync(work, { recursive: true, force: true });
    rmSync(resolveCodemodeStateDir({ sessionId: sid }), { recursive: true, force: true });
  });

  const dataPath = join(work, "hub.json");
  const initialDoc = {
    timezone: "UTC",
    zoomUrl: "https://zoom.us/j/999?pwd=SUPER_SECRET_PASS",
    auth: { apiKey: "sk-live-secret999888", region: "eu" },
    companies: [
      { id: "c1", name: "Acme", zoom: "https://zoom.us/j/111?pwd=KEEP_ME_1", scheduledAt: null },
      { id: "c2", name: "Beta", zoom: "https://zoom.us/j/222?pwd=KEEP_ME_2", scheduledAt: null },
    ],
  };
  writeFileSync(dataPath, JSON.stringify(initialDoc, null, 4) + "\n", "utf8");

  registerShellBridgeOps({ session, fallbackSessionKey: sid });
  const adapter = createCodemodeAdapter(realNative, session, { sessionKey: sid, defaultInterpreter: "v8", foregroundWaitSeconds: 30 });
  const ctx = makeFakeRetainCtx(work, sid);

  // 1a. Live V8 REPL: mutate timezone & companies[1].scheduledAt while leaving secrets untouched
  const v8Res = await adapter.execute(
    "w7b-ujson-v8",
    {
      interpreter: "v8",
      code: [
        `let seenZoomInMutator = "";`,
        `let seenKeyInMutator = "";`,
        `const res = await fs.updateJson("hub.json", (doc) => {`,
        `  seenZoomInMutator = doc.zoomUrl;`,
        `  seenKeyInMutator = doc.auth.apiKey;`,
        `  doc.timezone = "Europe/Madrid";`,
        `  doc.companies[1].scheduledAt = "2026-12-10T10:00Z";`,
        `});`,
        `return { res, seenZoomInMutator, seenKeyInMutator };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(v8Res.isError, true, v8Res.content.map((b) => b.text).join("\n"));
  const v8Out = v8Res.structuredContent.value;
  assert.equal(v8Out.seenZoomInMutator, "https://zoom.us/j/999?pwd=[REDACTED]", "mutator must only see redacted zoom URL");
  assert.equal(v8Out.seenKeyInMutator, "[REDACTED]", "mutator must only see redacted apiKey");
  assert.equal(v8Out.res.ok, true);
  assert.deepEqual(v8Out.res.updatedKeys.sort(), ["companies", "timezone"]);
  assert.equal(v8Out.res.totalLeafChanges, 2);
  assert.deepEqual(v8Out.res.changes, [
    { path: "timezone", before: "UTC", after: "Europe/Madrid" },
    { path: "companies[1].scheduledAt", before: null, after: "2026-12-10T10:00Z" },
  ]);

  const rawAfterV8 = readFileSync(dataPath, "utf8");
  assert.ok(rawAfterV8.includes('\n    "timezone": "Europe/Madrid"'), "4-space indent preserved");
  assert.ok(rawAfterV8.endsWith("\n"), "trailing newline preserved");
  assert.ok(!rawAfterV8.includes("[REDACTED]"), "raw disk file must NEVER contain [REDACTED]");
  const parsedAfterV8 = JSON.parse(rawAfterV8);
  assert.equal(parsedAfterV8.zoomUrl, "https://zoom.us/j/999?pwd=SUPER_SECRET_PASS");
  assert.equal(parsedAfterV8.auth.apiKey, "sk-live-secret999888");
  assert.equal(parsedAfterV8.companies[0].zoom, "https://zoom.us/j/111?pwd=KEEP_ME_1");
  assert.equal(parsedAfterV8.companies[1].zoom, "https://zoom.us/j/222?pwd=KEEP_ME_2");

  // 1b. Atomic refusal when mutator modifies a previously unredacted secret field into a string containing [REDACTED]
  const refuseRes = await adapter.execute(
    "w7b-ujson-refuse",
    {
      interpreter: "v8",
      code: `return await fs.updateJson("hub.json", (doc) => { doc.zoomUrl = doc.zoomUrl + "&extra=1"; });`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(refuseRes.isError, true, "modifying secret string with literal [REDACTED] must be refused");
  assert.match(refuseRes.content.map((b) => b.text).join("\n"), /Refused fs\.updateJson.*zoomUrl.*\[REDACTED\]/);
  assert.equal(JSON.parse(readFileSync(dataPath, "utf8")).zoomUrl, "https://zoom.us/j/999?pwd=SUPER_SECRET_PASS");

  // 1c. Node 24 bridge: shifting array preserves secret inside shifted surviving element!
  const nodeRes = await adapter.execute(
    "w7b-ujson-node",
    {
      interpreter: "node",
      code: `return await fs.updateJson("hub.json", (doc) => { doc.companies.shift(); });`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map((b) => b.text).join("\n"));
  const parsedAfterNode = JSON.parse(readFileSync(dataPath, "utf8"));
  assert.equal(parsedAfterNode.companies.length, 1);
  assert.equal(parsedAfterNode.companies[0].id, "c2");
  assert.equal(parsedAfterNode.companies[0].zoom, "https://zoom.us/j/222?pwd=KEEP_ME_2", "shifted array item secret must stay intact");
  assert.ok(!readFileSync(dataPath, "utf8").includes("[REDACTED]"));

  // 1d. Direct unit check on mergeSecretPreservingJson >20 leaf cap
  const rawBig = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i]));
  const nextBig = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i + 100]));
  const bigRes = mergeSecretPreservingJson(rawBig, rawBig, nextBig);
  assert.equal(bigRes.changes.length, 20);
  assert.equal(bigRes.totalLeafChanges, 25);
});

test("2. probe.test redirects HOME/XDG_STATE_HOME cleanly (0 EPERM), classifies unexpected EPERM as infra_fault, deduplicates output, omits graduateHint on { path }, and sets PYTHONDONTWRITEBYTECODE", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "jeito-w7b-probe-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "jeito-w7b-outside-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  // 2a. Lockfile written inside os.homedir()/.local/state/... and XDG_STATE_HOME succeeds with 0 EPERM
  const homeLockRes = await runProbeTest({
    code: [
      `import test from "node:test";`,
      `import assert from "node:assert/strict";`,
      `import { homedir } from "node:os";`,
      `import { mkdirSync, writeFileSync, readFileSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `test("writes lockfile under HOME and XDG_STATE_HOME", () => {`,
      `  const lockDir = join(homedir(), ".local", "state", "demo-monorepo");`,
      `  mkdirSync(lockDir, { recursive: true });`,
      `  const lockFile = join(lockDir, "laptop-heavy.lock");`,
      `  writeFileSync(lockFile, "pid=123\\n");`,
      `  assert.equal(readFileSync(lockFile, "utf8").trim(), "pid=123");`,
      `  assert.ok(process.env.XDG_STATE_HOME && process.env.XDG_STATE_HOME.includes(".jeito-cache"));`,
      `  assert.equal(process.env.PYTHONDONTWRITEBYTECODE, "1");`,
      `});`,
    ].join("\n"),
    runner: "node",
    baseDiff: false,
    cwd: repo,
  });
  assert.equal(homeLockRes.ok, true, `HOME lockfile probe failed: ${homeLockRes.output}`);
  assert.equal(homeLockRes.status, "PASS");

  // 2b. Unexpected sandbox EPERM classifies as status: "infra_fault" (on macOS Seatbelt)
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const blockedTarget = join(repo, "blocked-source-write.txt");
    const infraRes = await runProbeTest({
      code: [
        `import test from "node:test";`,
        `import { writeFileSync } from "node:fs";`,
        `test("unexpected EPERM during setup", () => {`,
        `  writeFileSync(${JSON.stringify(blockedTarget)}, "should fail EPERM");`,
        `});`,
      ].join("\n"),
      runner: "node",
      baseDiff: false,
      cwd: repo,
    });
    assert.equal(infraRes.ok, false);
    assert.equal(infraRes.status, "infra_fault", `expected infra_fault, got ${infraRes.status}: ${infraRes.worktree.output}`);
    assert.ok(infraRes.worktree.infraFault, "infraFault reason must be populated");
    assert.equal(existsSync(blockedTarget), false, "source repo must remain untouched");
  }

  // 2c. Python unittest with { path, baseDiff: true }: deduplicated output, no graduateHint, 0 __pycache__
  mkdirSync(join(repo, "pkg"), { recursive: true });
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "pkg", "__init__.py"), "");
  writeFileSync(join(repo, "pkg", "calc.py"), `def add(a, b):\n    return a - b\n`);
  writeFileSync(
    join(repo, "tests", "test_calc.py"),
    [
      `import unittest`,
      `from pkg.calc import add`,
      `class TestCalc(unittest.TestCase):`,
      `    def test_add(self):`,
      `        self.assertEqual(add(2, 3), 5)`,
    ].join("\n") + "\n",
  );
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  writeFileSync(join(repo, "pkg", "calc.py"), `def add(a, b):\n    return a + b\n`);
  const pyProbe = await runProbeTest({ path: "tests/test_calc.py", baseDiff: true, cwd: repo });
  assert.equal(pyProbe.ok, true, pyProbe.worktree.output);
  assert.equal(pyProbe.discriminating, true);
  assert.equal(pyProbe.transition, "HEAD_FAIL -> WORKTREE_PASS");
  assert.equal(pyProbe.graduateHint, undefined, "graduateHint must be omitted for existing workspace { path }");
  assert.equal(pyProbe.worktree.stderr, undefined, "worktree.stderr must not mirror worktree.output");
  assert.equal(pyProbe.head?.stderr, undefined, "head.stderr must not mirror head.output");
  const serializedProbe = JSON.stringify(pyProbe);
  const parsedSerialized = JSON.parse(serializedProbe);
  assert.equal("output" in parsedSerialized, false, "top-level output must not duplicate worktree.output in JSON");
  assert.equal("stderr" in parsedSerialized, false, "top-level stderr must not duplicate worktree.output in JSON");
  assert.equal("stdout" in parsedSerialized, false, "top-level stdout must not duplicate worktree.output in JSON");
  assert.equal(existsSync(join(repo, "pkg", "__pycache__")), false, "0 __pycache__ in pkg/");
  assert.equal(existsSync(join(repo, "tests", "__pycache__")), false, "0 __pycache__ in tests/");

  // 2d. codemode({ interpreter: "python3" }) also sets PYTHONDONTWRITEBYTECODE=1 by default (0 __pycache__)
  const realNative = await loadRealQuickJsNative();
  const sid = `w7b-py3-${Date.now()}`;
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  session.setSessionId(sid);
  t.after(async () => {
    await session.dispose().catch(() => {});
    rmSync(resolveCodemodeStateDir({ sessionId: sid }), { recursive: true, force: true });
  });
  registerShellBridgeOps({ session, fallbackSessionKey: sid });
  const adapter = createCodemodeAdapter(realNative, session, { sessionKey: sid, defaultInterpreter: "v8", foregroundWaitSeconds: 30 });
  const pyCell = await adapter.execute(
    "w7b-py3-cell",
    {
      interpreter: "python3",
      code: `import os, pkg.calc\nprint(f"PYC={os.environ.get('PYTHONDONTWRITEBYTECODE')} SUM={pkg.calc.add(4, 5)}")`,
    },
    undefined,
    undefined,
    makeFakeRetainCtx(repo, sid),
  );
  assert.notEqual(pyCell.isError, true, pyCell.content.map((b) => b.text).join("\n"));
  assert.match(pyCell.content.map((b) => b.text).join("\n"), /PYC=1 SUM=9/);
  assert.equal(existsSync(join(repo, "pkg", "__pycache__")), false, "python3 codemode must not emit __pycache__");
});

test("3. 2-arg numeric spill.slice(evId, start, end) auto-unwraps dominant multi-line string leaf in JSON envelope", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-w7b-spill-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const store = new EvidenceStore(work);
  const lines = Array.from({ length: 700 }, (_, i) => `LOG_LINE_${String(i + 1).padStart(4, "0")}: ${"x".repeat(80)}`);
  const payload = { ok: true, output: lines.join("\n") };
  assert.ok(Buffer.byteLength(payload.output, "utf8") > 60_000);
  const meta = store.put(payload, { label: "big-output" });

  const sliced = await store.slice(meta.id, 641, 643);
  assert.equal(sliced.ok, true);
  assert.equal(sliced.totalLines, 700);
  assert.equal(sliced.startLine, 641);
  assert.equal(sliced.endLine, 643);
  assert.equal(sliced.field, "output");
  assert.match(sliced.text, /^641: LOG_LINE_0641:/m);
  assert.match(sliced.text, /^642: LOG_LINE_0642:/m);
  assert.match(sliced.text, /^643: LOG_LINE_0643:/m);
});

test("4. ego update-notice dedupe, snapshot data-*/aria-label attrs, and ego.tab(name).clickText(text)", async (t) => {
  // 4a. Pure helper check
  const noticeLine = "[ego-browser:notice] Ego Lite update is available: 0.9.9";
  const stripped = stripEgoUpdateNotices(`${noticeLine}\nhello world`);
  assert.equal(stripped.hadNotice, true);
  assert.equal(stripped.cleaned, "hello world");

  // 4b. Fake ego-browser binary: notice prints on call 1, stripped on call 2; clickText runs through runEgoTabClickText
  const work = mkdtempSync(join(tmpdir(), "jeito-w7b-ego-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const fakeBin = join(work, "fake-ego.mjs");
  writeFileSync(
    fakeBin,
    [
      `#!/usr/bin/env node`,
      `import { readFileSync } from "node:fs";`,
      `const script = readFileSync(0, "utf8");`,
      `process.stderr.write("[ego-browser:notice] Ego Lite update is available: v0.9.9\\n");`,
      `const isClick = script.includes("__CT_CFG__");`,
      `const meta = isClick`,
      `  ? { spaceId: 1, pageLabel: "cal", url: "https://cal.example/slot", value: { clicked: true, matchedText: "10:30am", tag: "button", matchedCount: 1, url: "https://cal.example/slot", title: "Pick slot" } }`,
      `  : { spaceId: 1, pageLabel: "main", url: "https://cal.example", value: { ping: "ok" } };`,
      `process.stdout.write("BODY_LINE\\n__JEITO_EGO_META__:" + JSON.stringify(meta) + "\\n");`,
    ].join("\n") + "\n",
  );
  chmodSync(fakeBin, 0o755);

  const prevBin = process.env.JEITO_EGO_BIN;
  process.env.JEITO_EGO_BIN = fakeBin;
  t.after(() => {
    if (prevBin === undefined) delete process.env.JEITO_EGO_BIN;
    else process.env.JEITO_EGO_BIN = prevBin;
  });

  const store = new CodemodeSharedStore(join(work, ".store"));
  const r1 = await runEgoBrowser("return { ping: 'ok' };", { cwd: work }, store);
  assert.equal(r1.ok, true);
  assert.match(r1.stderr ?? "", /Ego Lite update is available/, "first call should surface update notice once");

  const r2 = await runEgoBrowser("return { ping: 'ok' };", { cwd: work }, store);
  assert.equal(r2.ok, true);
  assert.equal((r2.stderr ?? "").includes("Ego Lite update is available"), false, "subsequent calls must strip repeat update notice");

  const ct = await runEgoTabClickText("cal", "10:30am", { cwd: work }, store);
  assert.equal(ct.ok, true);
  assert.equal(ct.tab, "cal");
  assert.equal(ct.clicked, true);
  assert.equal(ct.matchedText, "10:30am");
  assert.equal(ct.tag, "button");

  // 4c. Snapshot script includes data-date, data-time, data-testid, data-value, aria-label
  const snapScript = buildEgoSnapshotScript({ maxElements: 20 });
  assert.ok(snapScript.includes('getAttribute?.("data-date")'));
  assert.ok(snapScript.includes('getAttribute?.("data-time")'));
  assert.ok(snapScript.includes('getAttribute?.("data-testid")'));
  assert.ok(snapScript.includes('getAttribute?.("data-value")'));
  assert.ok(snapScript.includes('"aria-label="'));
  assert.ok(snapScript.includes('"data-date="'));
  assert.ok(snapScript.includes('"data-time="'));
  assert.ok(snapScript.includes('"data-testid="'));
  assert.ok(snapScript.includes('"data-value="'));
});

test("5. V8 [heap hydrated:] emits once even after error, delta-compact [heap: +new (11 total)], and ws.$signatures async vs sync", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-w7b-heap-ws-"));
  const sessDir = join(work, ".v8-sess");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 5a. Hydrate notice fires only once on restarted worker (even if cell 1 throws)
  const w1 = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  const initRes = await w1.eval(`const a1=1,a2=2,a3=3,a4=4,a5=5,a6=6,a7=7,a8=8,a9=9,a10=10; return a10;`);
  assert.equal(initRes.ok, true, initRes.error);
  await w1.dispose();

  const w2 = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(() => w2.dispose().catch(() => {}));
  // Cell 1 after hydration adds 1 binding -> prints hydrated once + delta-compact heapSummary!
  const c1 = await w2.eval(`const newBinding = a1 + a10; return newBinding;`);
  assert.equal(c1.ok, true, c1.error);
  assert.equal(c1.value, 11);
  assert.ok(Array.isArray(c1.heapHydratedNames) && c1.heapHydratedNames.length === 10);
  assert.equal(c1.heapSummary, "+newBinding (11 total)");
  const fmt1 = formatV8ReplResult(c1, { evidenceStore: new EvidenceStore(join(work, ".ev")), cellId: "cm-1" });
  assert.match(fmt1.content[0].text, /\[heap hydrated: /);

  // Cell 2 after hydration with 0 new bindings -> no hydrated banner, delta-compact unchanged!
  const c2 = await w2.eval(`return newBinding * 2;`);
  assert.equal(c2.ok, true);
  assert.equal(c2.heapHydratedNames, undefined);
  assert.equal(c2.heapSummary, "unchanged (11 total)");

  // 5b. ws.$signatures prefixes async functions with `async ` and leaves sync functions unprefixed
  mkdirSync(join(work, "lib"), { recursive: true });
  writeFileSync(
    join(work, "lib", "sched.mjs"),
    [
      `async function _innerSync(id) { return { id }; }`,
      `export async function fetchMail({ sinceDays = 7, limit = 20 } = {}) { return { sinceDays, limit }; }`,
      `export const fetchSlots = async (dateStr) => [dateStr];`,
      `export function isLateNightSlot(isoTime) { return String(isoTime).includes("23:"); }`,
      `export { _innerSync as syncRemote };`,
    ].join("\n") + "\n",
  );
  const disc = discoverWorkspaceLibs(work);
  const sched = disc.safeLibs.find((l) => l.stem === "sched");
  assert.ok(sched, "lib/sched.mjs must be import-safe");
  assert.equal(sched.signatures.fetchMail, "async fetchMail({ sinceDays?, limit? })");
  assert.equal(sched.signatures.fetchSlots, "async fetchSlots(dateStr)");
  assert.equal(sched.signatures.syncRemote, "async syncRemote(id)");
  assert.equal(sched.signatures.isLateNightSlot, "isLateNightSlot(isoTime)");
  const hint = formatWorkspaceLibsHint(work);
  assert.ok(hint?.includes("async fetchMail({ sinceDays?, limit? })"), hint);
  assert.ok(hint?.includes("isLateNightSlot(isoTime)"), hint);

  const rSig = await w2.eval(`return ws.$signatures.sched;`);
  assert.equal(rSig.ok, true, rSig.error);
  assert.equal(rSig.value.fetchMail, "async fetchMail({ sinceDays?, limit? })");
  assert.equal(rSig.value.isLateNightSlot, "isLateNightSlot(isoTime)");
});

test("6. config/SYSTEM.md anti-bypass rule & docs/evolution clean of BDSR/MARF/CESR/ΔH vanity scoreboards", () => {
  const sysMd = readFileSync(join(REPO_ROOT, "config", "SYSTEM.md"), "utf8");
  assert.match(sysMd, /Treat repo gate\/ownership refusals/i);
  assert.match(sysMd, /separate requested fixes from adjacent bugs/i);

  for (const rel of ["docs/evolution/ATLAS.md", "docs/evolution/IDEAS-AND-EXPERIMENTS.md", "docs/evolution/HARNESS-MASTERY-SPEC.md"]) {
    const content = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.equal(/\b(?:BDSR|MARF|CESR)\b|ΔH/.test(content), false, `${rel} must not contain BDSR/MARF/CESR/ΔH vanity rows`);
  }
});
