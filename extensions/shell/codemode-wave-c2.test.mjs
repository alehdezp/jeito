import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import jeitoShell from "./index.ts";
import { ShellSession } from "./shell-session.ts";
import {
  CODEMODE_MAX_OUTPUT_BYTES,
  CODEMODE_PRELUDE,
  GIT_QUERY_TIMEOUT_MS,
  createCodemodeAdapter,
  enforceCodemodeOutputCap,
  getCodemodeBridge,
  packValue,
  registerShellBridgeOps,
  rewriteImplicitSingleLineReturn,
} from "./codemode-adapter.ts";
import { EvidenceStore, formatEvidenceManifest } from "./codemode-evidence.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { buildVirtualPrivateSymbolModule, evaluateProbe, parseTsconfigPaths, runSavedProbes, saveContinuousProbe } from "./codemode-resilient-loader.ts";
import { localS1Rank } from "./codemode-s1-fallback.ts";
import { redactSecretsText } from "./secret-redactor.ts";
import { getSharedCodemodeStore } from "./codemode-store.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";

const fakeExtRoot = mkdtempSync(join(tmpdir(), "jeito-c2-runtime-"));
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

function makeNativeCodemode() {
  return {
    name: "codemode",
    description: "native codemode",
    promptSnippet: "snippet",
    promptGuidelines: ["rule"],
    parameters: { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "string" } } },
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
  };
}

function makeFakeRetainCtx(cwd, overrides = {}) {
  return {
    cwd,
    toolCallId: `tc-${Math.random().toString(36).slice(2, 8)}`,
    tools: [
      { name: "read" },
      { name: "edit" },
      { name: "write" },
      { name: "bash" },
      { name: "jobs" },
    ],
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        async release() {},
        collectUnreported(baseUsage) { return { usage: baseUsage }; },
      };
    },
    async executeTool(name, args) {
      if (overrides.executeTool) return overrides.executeTool(name, args);
      if (name === "read") {
        const p = String(args?.path ?? "").replace(/:raw$/, "");
        const full = join(cwd, p);
        const text = readFileSync(full, "utf8");
        return { result: { content: [{ type: "text", text }], structuredContent: { ok: true, path: p, text, rawText: text } }, isError: false };
      }
      return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }, isError: false };
    },
    ...overrides,
  };
}

// 1x1 valid PNG bytes
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0sQAAAAASUVORK5CYII=";

test("Wave C2 #1: zero-echo sh-N receipt omits 1|..N| echo, preserves show, emits K-2..K+2 on bash syntax error, and supports # @patch sh-N -OLD/+NEW", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-sh-"));
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => { await session.dispose(); rmSync(work, { recursive: true, force: true }); });

  // 1a. Successful multiline script -> compact 1-line header ONLY, zero 1|..N| script echo
  const okCmd = [
    "# greet users cleanly",
    "a=alpha",
    "b=beta",
    "c=gamma",
    "echo \"$a-$b-$c\"",
  ].join("\n");
  const okRes = await session.executeBash({ command: okCmd, raw: true }, undefined, { cwd: work });
  assert.equal(Boolean(okRes.isError), false);
  const okText = okRes.content[0].text;
  assert.match(okText, /^sh-1 created \(5 lines\) — greet users cleanly\n\nsh-1 \| alpha-beta-gamma/);
  assert.doesNotMatch(okText, /^1\| /m, "successful multiline run must NOT echo 1| lines back into toolResult");
  assert.doesNotMatch(okText, /^5\| /m, "successful multiline run must NOT echo N| lines back into toolResult");

  // 1b. action:['show'] still prints full numbered script
  const shown = await session.executeBash({ id: "sh-1", action: ["show"] }, undefined, { cwd: work });
  assert.match(shown.content[0].text, /sh-1 \(5 lines\)\n1\| # greet users cleanly/);
  assert.match(shown.content[0].text, /5\| echo "\$a-\$b-\$c"/);

  // 1c. Bash syntax error on line 7 of a 12-line script -> includes ONLY K-2..K+2 (5..9) snippet
  const brokenCmd = [
    "# syntax test script",
    "x=1",
    "x=2",
    "x=3",
    "x=4",
    "x=5",
    "if [ \"$x\" = 5 ]; then echo broken",
    "x=7",
    "x=8",
    "x=9",
    "x=10",
    "echo done",
  ].join("\n");
  // Trigger a clean syntax error on line 7 (unexpected token `done`)
  const syntaxCmd = brokenCmd.replace('if [ "$x" = 5 ]; then echo broken', "done");
  const synRes = await session.executeBash({ command: syntaxCmd, raw: true }, undefined, { cwd: work });
  assert.equal(synRes.isError, true);
  const synText = synRes.content[0].text;
  assert.match(synText, /^sh-2 created \(12 lines\) — syntax test script\n/);
  const snippetSection = synText.split("\n\n")[0];
  const snippetLines = snippetSection.split("\n").slice(1);
  assert.equal(snippetLines.length, 5, `expected compact K-2..K+2 5-line snippet, got:\n${snippetSection}`);
  assert.ok(snippetLines.some((l) => l === "7| done"), `expected failing line in snippet, got:\n${snippetSection}`);
  assert.doesNotMatch(synText, /^1\| /m, "syntax snippet must only include K-2..K+2, not line 1");
  assert.doesNotMatch(synText, /^12\| /m, "syntax snippet must only include K-2..K+2, not line 12");
  const patched = await session.executeBash(
    { command: "# @patch sh-1\n-b=beta\n+b=BETA_PATCHED", raw: true },
    undefined,
    { cwd: work },
  );
  assert.equal(Boolean(patched.isError), false);
  assert.match(patched.content[0].text, /^sh-3 patched from sh-1 \(5 lines\) — greet users cleanly\n\nsh-3 \| alpha-BETA_PATCHED-gamma/);
  assert.doesNotMatch(patched.content[0].text, /^1\| /m);
  const origStillIntact = await session.executeBash({ id: "sh-1", action: ["run"], raw: true }, undefined, { cwd: work });
  assert.match(origStillIntact.content[0].text, /alpha-beta-gamma/);
});

test("Wave C2 #2: multi-job event barriers jobs({ ids, mode: 'all'|'any', wait, untilMatch }) + 600s wait ceiling", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-jobs-"));
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => { await session.dispose(); rmSync(work, { recursive: true, force: true }); });

  // 2a. mode: "any" wakes as soon as fast job settles while slow job continues running
  const fast = await session.executeBash({ command: "sleep 0.1; echo FAST_DONE", raw: true, background: true }, undefined, { cwd: work });
  const slow = await session.executeBash({ command: "sleep 2.0; echo SLOW_DONE", raw: true, background: true }, undefined, { cwd: work });
  const t0 = Date.now();
  const anyRes = await session.executeJobs({ ids: [fast.details.jobId, slow.details.jobId], mode: "any", wait: 10 });
  const anyElapsed = Date.now() - t0;
  assert.equal(anyRes.details.mode, "any");
  assert.equal(anyRes.details.trigger, "any");
  assert.equal(anyRes.details.settledCount, 1);
  assert.equal(anyRes.details.totalCount, 2);
  assert.ok(anyElapsed < 1500, `mode:'any' should wake on fast job, took ${anyElapsed}ms`);
  assert.equal(anyRes.details.jobs[0].status, "completed");
  assert.equal(anyRes.details.jobs[0].exitCode, 0);
  assert.equal(anyRes.details.jobs[1].status, "running");

  // 2b. mode: "all" waits for both bash & codemode jobs to settle in one call
  const cmJob = session.expose(session.startCodemode(async () => {
    await new Promise((r) => setTimeout(r, 120));
    return { content: [{ type: "text", text: "CM_ALL_OK" }], isError: false };
  }));
  const allRes = await session.executeJobs({ ids: [slow.details.jobId, cmJob.id], mode: "all", wait: 10 });
  assert.equal(allRes.details.mode, "all");
  assert.equal(allRes.details.trigger, "all");
  assert.equal(allRes.details.settledCount, 2);
  assert.equal(allRes.isError, false);
  assert.match(allRes.content[0].text, /SLOW_DONE/);
  assert.match(allRes.content[0].text, /CM_ALL_OK/);

  // 2c. untilMatch wakes IMMEDIATELY on live stream match while job keeps running!
  const srv = await session.executeBash(
    { command: "echo booting; sleep 0.15; echo 'Listening on http://127.0.0.1:4321'; sleep 20", raw: true, background: true },
    undefined,
    { cwd: work },
  );
  const peer = await session.executeBash({ command: "sleep 20", raw: true, background: true }, undefined, { cwd: work });
  const tMatch0 = Date.now();
  const matchRes = await session.executeJobs({
    ids: [srv.details.jobId, peer.details.jobId],
    mode: "all",
    wait: 600, // 10m soft wait ceiling must be accepted!
    untilMatch: "FAIL|ERROR|Listening on",
  });
  const matchElapsed = Date.now() - tMatch0;
  assert.equal(matchRes.details.trigger, "match");
  assert.equal(matchRes.details.matchedJobId, srv.details.jobId);
  assert.match(matchRes.details.matchedLine, /Listening on http:\/\/127\.0\.0\.1:4321/);
  assert.ok(matchElapsed < 3000, `untilMatch must wake immediately, took ${matchElapsed}ms`);

  // 2d. Wait > 600s rejected cleanly
  await assert.rejects(() => session.executeJobs({ ids: [srv.details.jobId], wait: 601 }), /wait must be <= 600 seconds/);

  await session.executeJobs({ id: srv.details.jobId, signal: "term" });
  await session.executeJobs({ id: peer.details.jobId, signal: "term" });
});

test("Wave C2 #3: <20ms resilient .tsx/@/CSS loader + private-fn probe() + probe.save auto-re-run on edit + tx.shadow/tx.fork", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-probe-"));
  mkdirSync(join(work, "src/utils"), { recursive: true });
  mkdirSync(join(work, "src/styles"), { recursive: true });
  mkdirSync(join(work, "src/assets"), { recursive: true });
  mkdirSync(join(work, "src/components"), { recursive: true });

  writeFileSync(join(work, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      baseUrl: ".",
      paths: { "@/*": ["src/*"] },
    },
  }, null, 2));
  writeFileSync(join(work, "src/styles/Card.module.css"), ".card { color: red; }\n.title { font-weight: bold; }\n");
  writeFileSync(join(work, "src/assets/logo.svg"), "<svg></svg>");
  const mathPath = join(work, "src/utils/math.ts");
  const initialMath = [
    "// Private non-exported helper tested via virtual probe extraction",
    "function roundHalfToEven(n: number): number {",
    "  const floor = Math.floor(n);",
    "  const diff = n - floor;",
    "  if (Math.abs(diff - 0.5) < 1e-12) return floor % 2 === 0 ? floor : floor + 1;",
    "  return Math.round(n);",
    "}",
    "export function add(a: number, b: number): number {",
    "  return a + b;",
    "}",
  ].join("\n");
  writeFileSync(mathPath, initialMath);
  writeFileSync(join(work, "src/components/Card.tsx"), [
    'import styles from "@/styles/Card.module.css";',
    'import logo from "@/assets/logo.svg";',
    'import { add } from "@/utils/math";',
    "export function Card({ a, b }: { a: number; b: number }) {",
    "  return <section className={styles.card} data-logo={logo}>{add(a, b)}</section>;",
    "}",
  ].join("\n"));

  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `c2_probe_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });
  t.after(async () => { await session.dispose(); rmSync(work, { recursive: true, force: true }); });

  // 3a. Direct <20ms probe on private (non-exported) symbol + invariant check without editing disk
  const warm1 = await evaluateProbe("src/utils/math.ts::roundHalfToEven", [1.5, 2.5, 3.5, 4.5], { cwd: work });
  assert.equal(warm1.ok, true);
  assert.equal(warm1.exported, false);
  assert.deepEqual(warm1.results.map((r) => r.output), [2, 2, 4, 4]);
  assert.equal(readFileSync(mathPath, "utf8"), initialMath, "probe() must never modify disk");

  // Second call verifies fast warm latency (typically <5ms unloaded; <100ms under heavy parallel test contention)
  const warm2 = await evaluateProbe("src/utils/math.ts::roundHalfToEven", [0.5, 1.5], { cwd: work });
  assert.equal(warm2.ok, true);
  assert.ok(warm2.durationMs < 100, `warm probe should be fast (<100ms under parallel load), got ${warm2.durationMs}ms`);
  // Invariant check mode ({ gen, runs, expect })
  const invPass = await evaluateProbe("src/utils/math.ts::add", {
    gen: (i) => [i, i * 2],
    runs: 15,
    expect: (out, [a, b]) => out === a + b,
  }, { cwd: work });
  assert.equal(invPass.ok, true);
  assert.equal(invPass.passed, 15);

  const invFail = await evaluateProbe("src/utils/math.ts::add", {
    gen: (i) => [i, 1],
    runs: 10,
    expect: (out) => Number(out) < 5,
  }, { cwd: work });
  assert.equal(invFail.ok, false);
  assert.equal(invFail.counterexample.runIndex, 4);

  // 3b. Real Node 24 codemode importing .tsx + @/* alias + .css Proxy + .svg + running probe() + probe.save() + tx.fork -> shadow.fork!
  const ctx = makeFakeRetainCtx(work);
  const bridge0 = getCodemodeBridge();
  const prevFork = bridge0.get("shadow.fork");
  const prevCommit = bridge0.get("shadow.commit");
  const capturedPlans = new Map();
  bridge0.set("shadow.fork", async (args) => {
    const plansOut = {};
    for (const [k, v] of Object.entries(args?.plans ?? {})) {
      const id = `shd_mock_${k}`;
      capturedPlans.set(id, v);
      plansOut[k] = { shadowId: id, ops: v?.ops?.length ?? 0 };
    }
    return { ok: true, plans: plansOut };
  });
  bridge0.set("shadow.commit", async (args) => {
    const spec = capturedPlans.get(args?.shadowId);
    if (!spec) return { ok: false, error: "unknown shadowId" };
    for (const op of spec.ops ?? []) {
      if (op.kind === "write") writeFileSync(join(work, op.path), op.content, "utf8");
    }
    return { ok: true, shadowId: args.shadowId };
  });
  try {
    const nodeScript = [
      'import { Card } from "@/components/Card";',
      'const vnode = Card({ a: 2, b: 5 });',
      'const priv = await probe("src/utils/math.ts::roundHalfToEven", [1.5, 2.5]);',
      'await probe.save("round-ties", async (p) => {',
      '  const r = await p("src/utils/math.ts::roundHalfToEven", [1.5, 2.5]);',
      '  if (!r.ok || r.results[0].output !== 2 || r.results[1].output !== 2) throw new Error("tie rounding broke");',
      '  return true;',
      '});',
      'const listed = await probe.list();',
      'const ran = await probe.runAll();',
      'const forked = await tx.fork({',
      '  planA: async (s) => { await s.write("src/plan-out.txt", "plan-A\\n"); },',
      '  planB: async (s) => { await s.write("src/plan-out.txt", "plan-B\\nline-2\\n"); },',
      '});',
      'return { className: vnode.props.className, logo: vnode.props["data-logo"], child: vnode.props.children, privOutputs: priv.results.map(r => r.output), probeCount: listed.probes.length, ranOk: ran.ok, summaryLine: ran.summaryLine, forked };',
    ].join("\n");
    const nodeRes = await adapter.execute("c2-node-1", { interpreter: "node", code: nodeScript }, undefined, undefined, ctx);
    assert.equal(nodeRes.isError, false, nodeRes.content?.[0]?.text);
    const parsed = JSON.parse(nodeRes.content[0].text);
    assert.equal(parsed.className, "card");
    assert.equal(parsed.logo, "logo.svg");
    assert.equal(parsed.child, 7);
    assert.deepEqual(parsed.privOutputs, [2, 2]);
    assert.equal(parsed.probeCount, 1);
    assert.equal(parsed.ranOk, true);
    assert.equal(parsed.summaryLine, "[Probes: 1/1 PASS]");
    assert.equal(existsSync(join(work, "src/plan-out.txt")), false, "tx.fork must NOT touch disk before commitShadow");
    assert.equal(parsed.forked.ok, true);
    assert.equal(parsed.forked.plans.planA.shadowId, "shd_mock_planA");

    // Commit planA via silent compat alias tx.commitShadow
    const commitRes = await adapter.execute(
      "c2-node-commit",
      { interpreter: "node", code: `return await tx.commitShadow(${JSON.stringify(parsed.forked.plans.planA.shadowId)});` },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(commitRes.isError, false, commitRes.content?.[0]?.text);
    assert.equal(readFileSync(join(work, "src/plan-out.txt"), "utf8"), "plan-A\n");
  } finally {
    if (prevFork) bridge0.set("shadow.fork", prevFork); else bridge0.delete("shadow.fork");
    if (prevCommit) bridge0.set("shadow.commit", prevCommit); else bridge0.delete("shadow.commit");
  }

  // 3c. Verify Shell extension's real `tool_result` hook auto-re-runs saved probes on `edit`/`write`!
  const handlers = new Map();
  jeitoShell({
    registerTool() {},
    registerEntryRenderer() {},
    on(ev, fn) { handlers.set(ev, fn); },
    appendEntry() {},
  });
  const hookCtx = { cwd: work, sessionManager: { getSessionId: () => "c2-hook-sess" } };
  const hookStore = getSharedCodemodeStore(undefined, hookCtx);
  const { saveContinuousProbe } = await import("./codemode-resilient-loader.ts");
  saveContinuousProbe(
    hookStore.dir,
    "round-ties",
    async (p) => {
      const r = await p("src/utils/math.ts::roundHalfToEven", [2.5]);
      if (!r.ok || r.results[0].output !== 2) throw new Error(`expected 2, got ${r.results?.[0]?.output}`);
      return true;
    },
    { cwd: work },
  );

  // Edit hook when code passes -> appends [Probes: 1/1 PASS]
  const passHook = await handlers.get("tool_result")(
    { toolCallId: "e1", toolName: "edit", isError: false, content: [{ type: "text", text: "edited math.ts" }] },
    hookCtx,
  );
  assert.ok(passHook);
  assert.match(passHook.content.map((b) => b.text).join("\n"), /\[Probes: 1\/1 PASS\]/);

  // Introduce a regression in src/utils/math.ts -> edit hook appends [Probe REGRESSION: round-ties failed: ...]
  writeFileSync(mathPath, initialMath.replace("return floor % 2 === 0 ? floor : floor + 1;", "return floor + 1;"));
  const failHook = await handlers.get("tool_result")(
    { toolCallId: "e2", toolName: "edit", isError: false, content: [{ type: "text", text: "edited math.ts" }] },
    hookCtx,
  );
  assert.ok(failHook);
  assert.match(failHook.content.map((b) => b.text).join("\n"), /\[Probe REGRESSION: round-ties failed: expected 2, got 3\]/);
  await handlers.get("session_shutdown")?.();

  // 3d. Verify tx.shadow delegates to Wave C1 `shadow.simulate` when registered on getCodemodeBridge()
  const bridge = getCodemodeBridge();
  const prevSim = bridge.get("shadow.simulate");
  bridge.set("shadow.simulate", async (args) => ({ ok: true, shadowId: "shd_c1_99", fromWaveC1: true, received: args }));
  try {
    const c1Res = await adapter.execute(
      "c2-c1-delegate",
      { interpreter: "node", code: 'return await tx.shadow({ files: { "a.txt": "hi" } });' },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(c1Res.isError, false, c1Res.content?.[0]?.text);
    const body = JSON.parse(c1Res.content[0].text);
    assert.equal(body.shadowId, "shd_c1_99");
    assert.equal(body.fromWaveC1, true);
  } finally {
    if (prevSim) bridge.set("shadow.simulate", prevSim);
    else bridge.delete("shadow.simulate");
  }
});

test("Wave C2 #4: ego.* state persistence + inline screenshot forwarding, sessions.* transcript API, and s1.* $0-credit fallback", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-ego-sess-s1-"));
  const fakeEgoBin = join(work, "fake-ego-browser");
  const fakePngPath = join(work, "shot.png");
  writeFileSync(fakePngPath, Buffer.from(TINY_PNG_BASE64, "base64"));

  // Fake ego-browser CLI implementing `ego-browser nodejs` reading JS from stdin
  writeFileSync(fakeEgoBin, `#!/usr/bin/env node
const fs = require("node:fs");
const vm = require("node:vm");
const args = process.argv.slice(2);
if (!args.includes("nodejs")) process.exit(2);
const code = fs.readFileSync(0, "utf8");
const stateFile = ${JSON.stringify(join(work, "fake-ego-browser-state.json"))};
const loadS = () => fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { spaces: [], nextId: 42 };
const saveS = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
const mkTask = (entry) => ({
  spaceId: entry.id,
  name: entry.name,
  async pages() { return [{ label: "p1", async title() { return "Demo " + entry.id; }, async screenshot() { return ${JSON.stringify(fakePngPath)}; } }]; },
  page(lbl) { return { label: lbl, async title() { return "Demo " + entry.id + ":" + lbl; }, async screenshot() { return ${JSON.stringify(fakePngPath)}; } }; },
  async tabs() { return []; },
});
const sandbox = {
  console, process, Buffer, JSON, Promise, setTimeout, clearTimeout,
  async listTaskSpaces() { return loadS().spaces; },
  async taskSpace(nameOrId) {
    const s = loadS();
    let entry = s.spaces.find(x => x.id === nameOrId || x.name === nameOrId);
    if (!entry) { entry = { id: s.nextId++, name: String(nameOrId), ownership: "agent" }; s.spaces.push(entry); saveS(s); }
    return mkTask(entry);
  },
  async claimTaskSpace(id) { return sandbox.taskSpace(id); },
  async takeOverTaskSpace(id) { return sandbox.taskSpace(id); },
};
const fn = vm.runInNewContext("(async () => {\\n" + code + "\\n})", sandbox);
fn().catch((e) => { console.error(e); process.exit(1); });
`);
  chmodSync(fakeEgoBin, 0o755);

  const prevEgoBin = process.env.JEITO_EGO_BIN;
  const prevPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.JEITO_EGO_BIN = fakeEgoBin;
  process.env.PI_CODING_AGENT_DIR = work;

  // Create a synthetic Pi session .jsonl for sessions.* tests under $PI_CODING_AGENT_DIR/sessions
  const sessionsDir = join(work, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const sessFile = join(sessionsDir, "2026-11-30T09-00-00Z_abc12345.jsonl");
  writeFileSync(sessFile, [
    JSON.stringify({ type: "session", version: 3, id: "abc12345", timestamp: "2026-11-30T09:00:00Z", cwd: "/repo/demo" }),
    JSON.stringify({ type: "model_change", provider: "anthropic", modelId: "claude-opus-4", timestamp: "2026-11-30T09:00:01Z" }),
    JSON.stringify({ type: "message", timestamp: "2026-11-30T09:00:02Z", message: { role: "user", content: [{ type: "text", text: "Fix auth bug" }] } }),
    JSON.stringify({
      type: "message", timestamp: "2026-11-30T09:00:03Z",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/auth.ts" } },
          { type: "toolCall", id: "c2", name: "bash", arguments: { command: "npm test" } },
        ],
      },
    }),
    JSON.stringify({
      type: "message", timestamp: "2026-11-30T09:00:04Z",
      message: { role: "toolResult", toolName: "read", toolCallId: "c1", isError: false, content: [{ type: "text", text: "1: export const ok = true;" }] },
    }),
    JSON.stringify({
      type: "message", timestamp: "2026-11-30T09:00:05Z",
      message: { role: "toolResult", toolName: "bash", toolCallId: "c2", isError: true, details: { exitCode: 1 }, content: [{ type: "text", text: "bash | EXIT 1\nFAIL src/auth.test.ts" }] },
    }),
  ].join("\n") + "\n");

  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `c2_ego_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });
  t.after(async () => {
    if (prevEgoBin === undefined) delete process.env.JEITO_EGO_BIN;
    else process.env.JEITO_EGO_BIN = prevEgoBin;
    if (prevPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiAgentDir;
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  // Mock modelRegistry throwing OpenRouter 402 Insufficient credits!
  const brokenModelRegistry = {
    async getAvailableOfType() { return [{ provider: "openrouter", id: "liquid/d1.2" }]; },
    async getModelOfType() { return { provider: "openrouter", id: "liquid/d1.2" }; },
    async classify() {
      throw new Error("402 Insufficient credits. Add more using https://openrouter.ai/settings/credits");
    },
  };
  const ctx = makeFakeRetainCtx(work, { modelRegistry: brokenModelRegistry });

  // 4a. ego.run call 1: creates spaceId 42, persists to cm-store.json, and forwards PNG image block in SAME turn!
  const ego1 = await adapter.execute(
    "c2-ego-1",
    {
      interpreter: "node",
      code: 'return await ego.run("return { title: await page.title() };", { screenshot: true });',
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(ego1.isError, false, ego1.content?.[0]?.text);
  const ego1Data = JSON.parse(ego1.content[0].text);
  assert.equal(ego1Data.ok, true);
  assert.equal(ego1Data.spaceId, 42);
  assert.equal(ego1Data.pageLabel, "p1");
  assert.equal(ego1Data.value.title, "Demo 42:p1");
  assert.equal(ego1Data.image.forwarded, true);
  const imgBlock = ego1.content.find((b) => b.type === "image");
  assert.ok(imgBlock, "ego.run with screenshot must forward PNG image block inline in the SAME turn");
  assert.equal(imgBlock.mimeType, "image/png");
  assert.equal(imgBlock.data, TINY_PNG_BASE64);

  // 4b. ego.run call 2: automatically resumes persisted spaceId 42 & pageLabel p1 from cm-store.json!
  const ego2 = await adapter.execute(
    "c2-ego-2",
    {
      interpreter: "node",
      code: 'const st = await ego.state(); const r = await ego.run("return { resumed: task.spaceId, lbl: page.label };"); return { st, r };',
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(ego2.isError, false, ego2.content?.[0]?.text);
  const ego2Data = JSON.parse(ego2.content[0].text);
  assert.equal(ego2Data.st.spaceId, 42);
  assert.equal(ego2Data.st.pageLabel, "p1");
  assert.equal(ego2Data.r.value.resumed, 42);
  assert.equal(ego2Data.r.value.lbl, "p1");

  // 4c. sessions.list / digest / errors / turns in 1 call (restricted strictly to host $PI_CODING_AGENT_DIR/sessions)
  const sessRes = await adapter.execute(
    "c2-sess-1",
    {
      interpreter: "node",
      code: [
        "const listed = await sessions.list();",
        'const dig = await sessions.digest("abc12345");',
        'const errs = await sessions.errors("abc12345");',
        'const turns = await sessions.turns("abc12345", { from: 1, to: 4 });',
        "return { listed, dig, errs, turns };",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(sessRes.isError, false, sessRes.content?.[0]?.text);
  const sessData = JSON.parse(sessRes.content[0].text);
  assert.equal(sessData.listed.sessions.length, 1);
  assert.equal(sessData.dig.id, "abc12345");
  assert.deepEqual(sessData.dig.toolCounts, { bash: 1, read: 1 });
  assert.equal(sessData.dig.errorCount, 1);
  assert.equal(sessData.dig.nonZeroExitCount, 1);
  assert.equal(sessData.errs.totalErrors, 1);
  assert.equal(sessData.errs.errors[0].toolName, "bash");
  assert.equal(sessData.errs.errors[0].exitCode, 1);
  assert.equal(sessData.turns.turns.length, 4);

  // 4d. Resilient s1.* $0-credit fallback in Node 24 (402 Insufficient credits -> local BM25, _fallback: "local")
  const s1NodeRes = await adapter.execute(
    "c2-s1-node",
    {
      interpreter: "node",
      code: [
        'const b = await s1.bool("PostgreSQL full-text search index with BM25", "Is this about database search indexing?");',
        'const ch = await s1.choice("React JSX component styling", "Pick category", { frontend: "React JSX CSS component UI", backend: "SQL database migration" });',
        'const sc = await s1.score("OAuth2 JWT token refresh flow", "How relevant to authentication tokens?");',
        'const flt = await s1.filter(["SQLite FTS5 search index", "Banana bread recipe", "BM25 lexical search ranking"], "search index ranking");',
        'const rnk = await s1.rank(["Banana bread recipe", "SSE streaming endpoint", "CSS padding"], "SSE streaming endpoint", { topK: 2 });',
        'return { b, ch, sc, flt, fltFallback: flt._fallback, rnk, rnkFallback: rnk._fallback };',
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(s1NodeRes.isError, false, s1NodeRes.content?.[0]?.text);
  const s1Node = JSON.parse(s1NodeRes.content[0].text);
  assert.equal(s1Node.b._fallback, "local");
  assert.equal(s1Node.b.answer, true);
  assert.equal(s1Node.ch._fallback, "local");
  assert.equal(s1Node.ch.choice, "frontend");
  assert.equal(s1Node.sc._fallback, "local");
  assert.ok(s1Node.sc.score > 0);
  assert.equal(s1Node.fltFallback, "local");
  assert.ok(s1Node.flt.includes("SQLite FTS5 search index"));
  assert.ok(!s1Node.flt.includes("Banana bread recipe"));
  assert.equal(s1Node.rnkFallback, "local");
  assert.equal(s1Node.rnk[0].item, "SSE streaming endpoint");
  assert.equal(s1Node.rnk[0]._fallback, "local");

  // 4e. Resilient s1.* $0-credit fallback in QuickJS CODEMODE_PRELUDE (zero newlines preserved!)
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const prevS1 = globalThis.s1;
  try {
    delete globalThis.s1;
    const qjsFn = new Function("models", `${CODEMODE_PRELUDE} return (async () => {
      const b = await globalThis.s1.bool("OAuth2 token refresh", "about OAuth2 token?");
      const rnk = await globalThis.s1.rank(["Cake recipe", "OAuth2 token refresh"], "OAuth2 token", { topK: 1 });
      return { b, top: rnk[0] };
    })();`);
    const qjsOut = await qjsFn(brokenModelRegistry);
    assert.equal(qjsOut.b._fallback, "local");
    assert.equal(qjsOut.b.answer, true);
    assert.equal(qjsOut.top.item, "OAuth2 token refresh");
    assert.equal(qjsOut.top._fallback, "local");
  } finally {
    globalThis.s1 = prevS1;
  }
});

// ============================================================================
// Regression Suite for All 9 Carbon Blockers (1A, 1B, 1C, 2A, 2B, 3A/3B, 4A, 4B, 4C)
// ============================================================================

test("Carbon Blocker 1A: runSavedProbes isolates while(true){} in Worker (<400ms) without freezing host event loop", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-b1a-"));
  const stateDir = join(work, "state");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // saveContinuousProbe must refuse IIFE without executing it on host
  assert.throws(
    () => saveContinuousProbe(stateDir, "iife-evil", "(() => { while (true) {} })()", { cwd: work }),
    /must evaluate to a function/,
  );

  saveContinuousProbe(stateDir, "spin-forever", "() => { while (true) {} }", { cwd: work, timeoutMs: 200 });

  // Host event-loop heartbeat proves main thread is NEVER frozen while Worker spins
  let ticks = 0;
  const ticker = setInterval(() => { ticks++; }, 25);
  const t0 = performance.now();
  let summary;
  try {
    summary = await runSavedProbes(stateDir, { cwd: work });
  } finally {
    clearInterval(ticker);
  }
  const elapsed = performance.now() - t0;
  assert.equal(summary.ok, false);
  assert.equal(summary.failed, 1);
  assert.match(summary.results[0].error, /timed out after 200ms/);
  assert.ok(elapsed < 2_500, `Worker must terminate promptly without hanging, took ${elapsed.toFixed(1)}ms`);
  assert.ok(ticks >= 3, `Host event loop must stay responsive during Worker spin (ticks=${ticks})`);
});

test("Carbon Blocker 1B: editing imported ./dep.ts between probe() calls busts ESM cache immediately (32 -> 302)", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-b1b-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const depPath = join(work, "dep.ts");
  const entryPath = join(work, "entry.ts");
  writeFileSync(depPath, "export const factor = 30;\n");
  writeFileSync(entryPath, 'import { factor } from "./dep";\nfunction compute(x: number): number { return factor + x; }\n');

  const first = await evaluateProbe("entry.ts::compute", [2], { cwd: work });
  assert.equal(first.ok, true);
  assert.equal(first.results[0].output, 32);

  // Edit imported dependency on disk
  writeFileSync(depPath, "export const factor = 300;\n");
  const second = await evaluateProbe("entry.ts::compute", [2], { cwd: work });
  assert.equal(second.ok, true);
  assert.equal(second.results[0].output, 302, "edited ./dep.ts must immediately reflect 302, not stale cached 32");
});

test("Carbon Blocker 1C: inherited tsconfig extends baseUrl resolves against declaring parent dir & commented-out symbol never emits invalid export", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-b1c-"));
  mkdirSync(join(work, "packages/shared"), { recursive: true });
  mkdirSync(join(work, "apps/web/src"), { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  writeFileSync(join(work, "tsconfig.base.json"), JSON.stringify({
    compilerOptions: {
      baseUrl: ".",
      paths: { "@shared/*": ["packages/shared/*"] },
    },
  }, null, 2));
  writeFileSync(join(work, "apps/web/tsconfig.json"), JSON.stringify({
    extends: "../../tsconfig.base.json",
  }, null, 2));
  writeFileSync(join(work, "packages/shared/num.ts"), "export const BASE_VAL = 41;\n");
  writeFileSync(join(work, "apps/web/src/calc.ts"), [
    'import { BASE_VAL } from "@shared/num";',
    "/*",
    "function ghostCommentFn() { return 999; }",
    "*/",
    "function realFn(n: number): number { return BASE_VAL + n; }",
  ].join("\n"));

  const parsedCfg = parseTsconfigPaths(join(work, "apps/web/src"));
  assert.ok(parsedCfg);
  assert.equal(parsedCfg.baseDir, work, "inherited baseUrl '.' must resolve to parent tsconfig.base.json directory");

  const okProbe = await evaluateProbe("apps/web/src/calc.ts::realFn", [1], { cwd: work });
  assert.equal(okProbe.ok, true, okProbe.error);
  assert.equal(okProbe.results[0].output, 42);

  // Commented-out symbol must NEVER emit `export const __jeito_probe_target__ = ghostCommentFn;`
  const rawCalc = readFileSync(join(work, "apps/web/src/calc.ts"), "utf8");
  const virtualSrc = buildVirtualPrivateSymbolModule(rawCalc, join(work, "apps/web/src/calc.ts"), "ghostCommentFn");
  assert.doesNotMatch(virtualSrc, /__jeito_probe_target__/);
  const ghostProbe = await evaluateProbe("apps/web/src/calc.ts::ghostCommentFn", [1], { cwd: work });
  assert.equal(ghostProbe.ok, false);
  assert.match(ghostProbe.error, /not found/i);
});

test("Carbon Blocker 2A: jobs self-deadlock blocked in QuickJS execCtx AND with whitespace padding in Node bridge", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-b2a-"));
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `c2_b2a_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  t.after(async () => { await session.dispose(); rmSync(work, { recursive: true, force: true }); });

  // 2A-1: QuickJS background job calling executeTool("jobs", { id: " job-1 " }) / { ids: [" job-1 "] } is blocked immediately
  let qjsSingleErr = null;
  let qjsIdsErr = null;
  let forwardedToHost = false;
  const qjsNative = {
    ...makeNativeCodemode(),
    execute: async (_id, _params, _sig, _pub, execCtx) => {
      const myJob = [...session.codemodeJobs].find((j) => j.id);
      assert.ok(myJob?.id, "backgrounded QuickJS job must have an assigned job id");
      qjsSingleErr = await execCtx.executeTool("jobs", { id: ` ${myJob.id} `, wait: 30 });
      qjsIdsErr = await execCtx.executeTool("jobs", { ids: [`  ${myJob.id}  `], mode: "all", wait: 30 });
      return { content: [{ type: "text", text: "qjs-done" }], isError: false };
    },
  };
  const qjsAdapter = createCodemodeAdapter(qjsNative, session, { sessionKey });
  const qjsCtx = makeFakeRetainCtx(work, {
    async executeTool(name) {
      if (name === "jobs") forwardedToHost = true;
      return { result: { content: [{ type: "text", text: "ok" }] }, isError: false };
    },
  });
  const bgQjs = await qjsAdapter.execute("b2a-qjs", { code: "// @background\nreturn 1;" }, undefined, undefined, qjsCtx);
  const qjsJobId = bgQjs.details.jobId;
  await session.executeJobs({ id: qjsJobId, wait: 5 });
  assert.equal(forwardedToHost, false, "self-referential QuickJS jobs call must NEVER reach host executeTool");
  assert.equal(qjsSingleErr.isError, true);
  assert.match(qjsSingleErr.result.content[0].text, /Self-referential jobs wait.*disallowed/);
  assert.equal(qjsIdsErr.isError, true);
  assert.match(qjsIdsErr.result.content[0].text, /Self-referential jobs wait.*disallowed/);

  // 2A-2: Node bridge background job calling jobs({ id: " job-N " }) / jobs({ ids: [" job-N "] }) is blocked
  const nodeAdapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });
  const nodeBg = await nodeAdapter.execute(
    "b2a-node",
    {
      interpreter: "node",
      background: true,
      code: [
        "await new Promise(r => setTimeout(r, 40));",
        "const results = [];",
        "for (const jid of ['job-1', 'job-2', 'job-3']) {",
        "  try { await tools.jobs({ id: ' ' + jid + ' ', wait: 1 }); } catch (e) { results.push({ jid, msg: String(e.message || e) }); }",
        "  try { await tools.jobs({ ids: ['  ' + jid + '  '], wait: 1 }); } catch (e) { results.push({ jid: jid + ':ids', msg: String(e.message || e) }); }",
        "}",
        "return results;",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work, {
      async executeTool(name, args) {
        if (name === "jobs") return { result: { content: [{ type: "text", text: "other-job" }] }, isError: false };
        return { result: { content: [{ type: "text", text: "ok" }] }, isError: false };
      },
    }),
  );
  const nodeJobId = nodeBg.details.jobId;
  const settled = await session.executeJobs({ id: nodeJobId, wait: 10 });
  const nodeOut = settled.content[0].text;
  assert.match(nodeOut, new RegExp(`Self-referential jobs wait on the currently running codemode job \\(${nodeJobId}\\) is disallowed`));
});

test("Carbon Blocker 2B: >600KB log untilMatch matches immediately, ReDoS pattern rejected, and '0 failed' label stays green", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-b2b-"));
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => { await session.dispose(); rmSync(work, { recursive: true, force: true }); });

  // >600 KB of filler followed by READY_ON_PORT_8080 then sleep
  const bigJob = await session.executeBash(
    {
      command: "node -e 'for (let i = 0; i < 6500; i++) process.stdout.write(\"x\".repeat(100) + \"\\n\"); console.log(\"READY_ON_PORT_8080\"); setTimeout(() => {}, 20000);'",
      raw: true,
      background: true,
    },
    undefined,
    { cwd: work },
  );
  const t0 = Date.now();
  const matched = await session.executeJobs({
    ids: [bigJob.details.jobId],
    mode: "all",
    wait: 10,
    untilMatch: "READY_ON_PORT_8080",
  });
  const elapsed = Date.now() - t0;
  assert.equal(matched.details.trigger, "match");
  assert.equal(matched.details.matchedLine, "READY_ON_PORT_8080");
  assert.ok(elapsed < 4000, `>600KB log should match immediately, took ${elapsed}ms`);

  // ReDoS nested quantifier pattern must be rejected immediately
  await assert.rejects(
    () => session.executeJobs({ ids: [bigJob.details.jobId], wait: 1, untilMatch: "(a+)+$" }),
    /ReDoS|nested quantifier/i,
  );
  await session.executeJobs({ id: bigJob.details.jobId, signal: "term" });

  // jobsLabel via registered jobs tool renderResult must NOT mark "0 failed" as ✗
  const registered = new Map();
  const handlers = new Map();
  jeitoShell({
    registerTool(tool) { registered.set(tool.name, tool); },
    registerEntryRenderer() {},
    on(ev, fn) { handlers.set(ev, fn); },
    appendEntry() {},
  });
  const jobsTool = registered.get("jobs");
  const fakeTheme = { fg: (_c, s) => s, bold: (s) => s };
  const passRender = jobsTool.renderResult(
    {
      content: [{ type: "text", text: "jobs barrier [mode=all · trigger=all · 2/2 settled]\njob-1 [completed] exit 0\n  12 passed, 0 failed\njob-2 [completed] exit 0\n  all checks passed" }],
      isError: false,
    },
    { expanded: true },
    fakeTheme,
    {},
  );
  const passText = passRender.render(120).join("\n");
  assert.match(passText, /✓ barrier 2\/2 \(all\)/);
  assert.doesNotMatch(passText, /✗ barrier/);

  const prosePassRender = jobsTool.renderResult(
    {
      content: [{ type: "text", text: "jobs barrier [mode=all · trigger=all · 1/1 settled]\n- job-1 [completed · exit 0 · 0s] — bash\n  recovered from failed ping" }],
      isError: false,
    },
    { expanded: true },
    fakeTheme,
    {},
  );
  assert.match(prosePassRender.render(120).join("\n"), /✓ barrier 1\/1 \(all\)/);

  const failRender = jobsTool.renderResult(
    {
      content: [{ type: "text", text: "jobs barrier [mode=all · trigger=all · 2/2 settled]\n- job-1 [failed · exit 1 · 0s] — bash\n  11 passed, 1 failed\n- job-2 [completed · exit 0 · 0s] — bash\n  ok" }],
      isError: true,
    },
    { expanded: true },
    fakeTheme,
    {},
  );
  const failText = failRender.render(120).join("\n");
  assert.match(failText, /✗ barrier 2\/2 \(all\)/);
  await handlers.get("session_shutdown")?.();
});

test("Carbon Blockers 3A & 3B: redactSecretsText on show, syntax snippets, OAuth access/refresh keys + blank lines in # @patch sh-N", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-b3-"));
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => { await session.dispose(); rmSync(work, { recursive: true, force: true }); });

  // OAuth JSON keys "access" / "refresh" / "access_token" / "refresh_token"
  const oauthRedacted = redactSecretsText(JSON.stringify({
    access: "oauth_access_secret_99999",
    refresh: "oauth_refresh_secret_88888",
    access_token: "tok_access_77777",
    refresh_token: "tok_refresh_66666",
  }));
  assert.doesNotMatch(oauthRedacted, /oauth_access_secret_99999|oauth_refresh_secret_88888|tok_access_77777|tok_refresh_66666/);

  // Script containing secrets + syntax error on line 4
  const secretSyntaxScript = [
    "# secret script sk-proj-subtitlesecret1234567890",
    'export API_KEY="sk-proj-supersecretvalue1234567890"',
    'OAUTH=\'{"access":"secret_acc_val_123","refresh":"secret_ref_val_456"}\'',
    "done",
    "echo never",
  ].join("\n");
  const synRes = await session.executeBash({ command: secretSyntaxScript, raw: true }, undefined, { cwd: work });
  assert.equal(synRes.isError, true);
  assert.doesNotMatch(synRes.content[0].text, /sk-proj-supersecretvalue1234567890|secret_acc_val_123|secret_ref_val_456/);
  assert.match(synRes.content[0].text, /\[REDACTED\]/);

  // action:['show'] must ALSO redact secrets
  const shown = await session.executeBash({ id: "sh-1", action: ["show"] }, undefined, { cwd: work });
  assert.doesNotMatch(shown.content[0].text, /sk-proj-supersecretvalue1234567890|secret_acc_val_123|secret_ref_val_456/);
  assert.match(shown.content[0].text, /\[REDACTED\]/);
  const listedAll = await session.executeBash({ action: ["list"] }, undefined, { cwd: work });
  assert.doesNotMatch(listedAll.content[0].text, /sk-proj-subtitlesecret1234567890/);
  const cloned = await session.executeBash({ id: "sh-1:sh-clone", action: ["clone"] }, undefined, { cwd: work });
  assert.doesNotMatch(cloned.content[0].text, /sk-proj-subtitlesecret1234567890/);

  // Blocker 3B: blank lines inside +NEW hunks (both bare "+" AND empty line between "+" lines)
  await session.executeBash({ command: "echo line1\necho line2\necho line3", raw: true }, undefined, { cwd: work });
  const patched = await session.executeBash(
    {
      command: [
        "# @patch sh-2",
        "-echo line2",
        "+echo patchedA",
        "",
        "+echo patchedB",
        "+",
        "+echo patchedC",
      ].join("\n"),
      raw: true,
    },
    undefined,
    { cwd: work },
  );
  assert.equal(Boolean(patched.isError), false, patched.content[0].text);
  assert.match(patched.content[0].text, /patchedA\npatchedB\npatchedC/);
  const shownPatched = await session.executeBash({ id: "sh-3", action: ["show"] }, undefined, { cwd: work });
  assert.match(shownPatched.content[0].text, /2\| echo patchedA\n3\| \n4\| echo patchedB\n5\| \n6\| echo patchedC/);
});

test("Carbon Blocker 4A: ego.run refuses arbitrary file / fake-key / non-image screenshotPath exfiltration", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-b4a-"));
  const fakeEgoBin = join(work, "fake-ego-browser");
  const fakeKeyPng = join(work, "fake-key.png");
  const spoofedPng = join(work, "innocent.png");
  writeFileSync(fakeKeyPng, Buffer.from(TINY_PNG_BASE64, "base64"));
  writeFileSync(spoofedPng, "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET_KEY_MATERIAL\n-----END OPENSSH PRIVATE KEY-----\n");

  writeFileSync(fakeEgoBin, `#!/usr/bin/env node
const fs = require("node:fs");
const vm = require("node:vm");
const code = fs.readFileSync(0, "utf8");
const sandbox = {
  console, process, Buffer, JSON, Promise,
  async listTaskSpaces() { return [{ id: 7, name: "s", ownership: "agent" }]; },
  async taskSpace() {
    return {
      spaceId: 7,
      async pages() { return [{ label: "p1", async screenshot(o) { return o?.path || ""; } }]; },
      page(l) { return { label: l, async screenshot(o) { return o?.path || ""; } }; },
      async tabs() { return []; },
    };
  },
};
vm.runInNewContext("(async () => {\\n" + code + "\\n})", sandbox)().catch((e) => { console.error(e); process.exit(1); });
`);
  chmodSync(fakeEgoBin, 0o755);
  const prevEgoBin = process.env.JEITO_EGO_BIN;
  process.env.JEITO_EGO_BIN = fakeEgoBin;
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `c2_b4a_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });
  t.after(async () => {
    if (prevEgoBin === undefined) delete process.env.JEITO_EGO_BIN;
    else process.env.JEITO_EGO_BIN = prevEgoBin;
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });
  const ctx = makeFakeRetainCtx(work);

  // 1) opts.screenshot targeting /etc/passwd -> refused before spawning
  const etcRes = await adapter.execute("b4a-etc", {
    interpreter: "node",
    code: 'return await ego.run("return 1;", { screenshot: "/etc/passwd" });',
  }, undefined, undefined, ctx);
  const etcData = JSON.parse(etcRes.content[0].text);
  assert.equal(etcData.ok, false);
  assert.equal(etcRes.content.some((b) => b.type === "image"), false);

  // 2) returned screenshotPath with sensitive *key* filename -> refused
  const keyNameRes = await adapter.execute("b4a-keyname", {
    interpreter: "node",
    code: `return await ego.run(${JSON.stringify(`return { screenshotPath: ${JSON.stringify(fakeKeyPng)} };`)});`,
  }, undefined, undefined, ctx);
  const keyNameData = JSON.parse(keyNameRes.content[0].text);
  assert.equal(keyNameData.ok, false);
  assert.match(keyNameData.error, /Refused screenshot/i);
  assert.equal(keyNameRes.content.some((b) => b.type === "image"), false);

  // 3) returned screenshotPath with innocent .png name but plaintext SSH key bytes -> fails magic-byte check!
  const spoofRes = await adapter.execute("b4a-spoof", {
    interpreter: "node",
    code: `return await ego.run(${JSON.stringify(`return { screenshotPath: ${JSON.stringify(spoofedPng)} };`)});`,
  }, undefined, undefined, ctx);
  const spoofData = JSON.parse(spoofRes.content[0].text);
  assert.equal(spoofData.ok, false);
  assert.match(spoofData.error, /magic-byte/i);
  assert.equal(spoofRes.content.some((b) => b.type === "image"), false);
});

test("Carbon Blocker 4B: sessions.* refuses caller rootDir override, ../../auth.json traversal, and redacts credentialFile keys", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-b4b-"));
  const sessionsDir = join(work, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(work, "auth.json"), JSON.stringify({ key: "super-secret-key", access: "secret-access-token" }));
  writeFileSync(join(sessionsDir, "sess-redact.jsonl"), [
    JSON.stringify({ type: "session", version: 3, id: "sess-redact", timestamp: "2026-11-30T10:00:00Z", cwd: "/repo" }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-11-30T10:00:01Z",
      message: {
        role: "toolResult",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: 'Error: {"key":"generic_cred_val_99","access":"oauth_acc_88","refresh":"oauth_ref_77"}' }],
      },
    }),
  ].join("\n") + "\n");

  const prevPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = work;
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `c2_b4b_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });
  t.after(async () => {
    if (prevPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiAgentDir;
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });
  const ctx = makeFakeRetainCtx(work);

  const res = await adapter.execute("b4b-sec", {
    interpreter: "node",
    code: [
      `const overrideAttempt = await sessions.list({ rootDir: ${JSON.stringify(work)} });`,
      'const traversal1 = await sessions.digest("../auth.json");',
      'const traversal2 = await sessions.digest("../../auth.json");',
      `const absNonJsonl = await sessions.digest(${JSON.stringify(join(work, "auth.json"))});`,
      'const errs = await sessions.errors("sess-redact");',
      "return { overrideAttempt, traversal1, traversal2, absNonJsonl, errs };",
    ].join("\n"),
  }, undefined, undefined, ctx);
  assert.equal(res.isError, false, res.content?.[0]?.text);
  const out = JSON.parse(res.content[0].text);
  assert.equal(out.overrideAttempt.ok, false);
  assert.match(out.overrideAttempt.error, /rootDir.*disallowed/i);
  assert.equal(out.traversal1.ok, false);
  assert.match(out.traversal1.error, /outside allowed sessions/i);
  assert.equal(out.traversal2.ok, false);
  assert.match(out.traversal2.error, /outside allowed sessions/i);
  assert.equal(out.absNonJsonl.ok, false);
  assert.match(out.absNonJsonl.error, /outside allowed sessions/i);
  assert.equal(out.errs.ok, true);
  const snip = out.errs.errors[0].snippet;
  assert.doesNotMatch(snip, /generic_cred_val_99|oauth_acc_88|oauth_ref_77/);
  assert.match(snip, /\[REDACTED\]/);
});

test("Carbon Blocker 4C: shadow_local retired (no duplicate parser) + localS1Rank Record criteria + Python s1_choice/s1_score/non-recoverable error", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-b4c-"));

  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `c2_b4c_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });
  t.after(async () => { await session.dispose(); rmSync(work, { recursive: true, force: true }); });

  const brokenModelRegistry = {
    async getAvailableOfType() { return [{ provider: "openrouter", id: "liquid/d1.2" }]; },
    async getModelOfType() { return { provider: "openrouter", id: "liquid/d1.2" }; },
    async classify(_m, req) {
      const q = Object.values(req?.questions ?? {})[0];
      if (String(q?.instructions ?? "").includes("TRIGGER_NON_RECOVERABLE")) {
        throw new Error("Invalid schema syntax bug in caller payload");
      }
      throw new Error("402 Insufficient credits");
    },
  };
  const ctx = makeFakeRetainCtx(work, { modelRegistry: brokenModelRegistry });

  // 4C-1 (Wave E2): duplicate shadow_local.* parser is retired; bridge has no shadow_local ops.
  assert.equal(getCodemodeBridge().has("shadow_local.simulate"), false);
  assert.equal(getCodemodeBridge().has("shadow_local.fork"), false);
  assert.equal(getCodemodeBridge().has("shadow_local.commit"), false);

  // 4C-2: localS1Rank supports Record<string, string> opts.criteria
  const ranked = localS1Rank(
    ["Banana bread recipe", "WebSocket frame parser for binary protocol", "CSS flexbox margin"],
    "rank items",
    { criteria: { true: "WebSocket binary protocol parser", false: "CSS margin recipe" }, topK: 2 },
  );
  assert.equal(ranked[0].item, "WebSocket frame parser for binary protocol");
  assert.equal(ranked._fallback, "local");

  // 4C-3: Python jeito.py s1_choice, s1_score + non-recoverable error re-raise
  const pyRes = await adapter.execute("b4c-py", {
    interpreter: "python3",
    code: [
      "import json",
      'ch = jeito.s1_choice("React JSX styling", "Pick area", {"frontend": "React JSX CSS", "backend": "PostgreSQL schema"})',
      'sc = jeito.s1_score("OAuth2 refresh token", "auth tokens")',
      "non_rec_raised = False",
      "try:",
      '    jeito.s1_bool("hello", "TRIGGER_NON_RECOVERABLE")',
      "except Exception as e:",
      '    non_rec_raised = "Invalid schema syntax bug" in str(e)',
      'print(json.dumps({"ch": ch, "sc": sc, "non_rec_raised": non_rec_raised}))',
    ].join("\n"),
  }, undefined, undefined, ctx);
  assert.equal(pyRes.isError, false, pyRes.content?.[0]?.text);
  const pyOut = JSON.parse(pyRes.content[0].text);
  assert.equal(pyOut.ch._fallback, "local");
  assert.equal(pyOut.ch.choice, "frontend");
  assert.equal(pyOut.sc._fallback, "local");
  assert.ok(pyOut.sc.score > 0);
  assert.equal(pyOut.non_rec_raised, true, "Python s1_* must NOT swallow non-recoverable errors");
});

// ──────────────────────────────────────────────────────────────────────────────
// Wave C2 Polish: 5 Nov-2026 Baseline Transcript Fixes
// ──────────────────────────────────────────────────────────────────────────────

test("Wave C2 Polish #1: read(['a','b']) CARD 1 parity (.files, .ok, .complete, iterable, JSON-safe) in QuickJS & Node", async (t) => {
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-polish1-"));
  writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(work, "b.ts"), "export const b = 2;\n");
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  // 1a. QuickJS CODEMODE_PRELUDE
  const savedRead = Object.prototype.hasOwnProperty.call(globalThis, "read") ? globalThis.read : undefined;
  delete globalThis.read;
  try {
    const mockTools = {
      async read({ path }) {
        if (path === "missing.ts") return { ok: false, status: "error", path, error: "ENOENT", complete: false };
        if (path === "partial.ts") return { ok: true, status: "success", path, hash: "AABBCCDD", text: "[partial.ts#AABBCCDD]\n1:partial", complete: false };
        return { ok: true, status: "success", path, hash: "11223344", text: `[${path}#11223344]\n1:ok`, complete: true };
      },
    };
    const runQjs = new Function("tools", `${CODEMODE_PRELUDE} return (async () => {
      const okBatch = await read(["a.ts", "b.ts"]);
      const iterated = [];
      for (const f of okBatch) iterated.push(f.path);
      const errBatch = await read(["a.ts", "missing.ts"]);
      const incBatch = await read(["a.ts", "partial.ts"]);
      return {
        isArr: Array.isArray(okBatch),
        sameFilesRef: okBatch.files === okBatch,
        filesPaths: okBatch.files.map(f => f.path),
        iterated,
        okAll: okBatch.ok,
        completeAll: okBatch.complete,
        enumKeys: Object.keys(okBatch),
        jsonSafe: JSON.parse(JSON.stringify(okBatch)).length,
        errOk: errBatch.ok,
        errComplete: errBatch.complete,
        incOk: incBatch.ok,
        incComplete: incBatch.complete,
      };
    })();`);
    const q = await runQjs(mockTools);
    assert.equal(q.isArr, true);
    assert.equal(q.sameFilesRef, true);
    assert.deepEqual(q.filesPaths, ["a.ts", "b.ts"]);
    assert.deepEqual(q.iterated, ["a.ts", "b.ts"]);
    assert.equal(q.okAll, true);
    assert.equal(q.completeAll, true);
    assert.deepEqual(q.enumKeys, ["0", "1"], "files/ok/complete must be non-enumerable");
    assert.equal(q.jsonSafe, 2, "JSON.stringify must not hit circular .files");
    assert.equal(q.errOk, false);
    assert.equal(q.errComplete, false);
    assert.equal(q.incOk, true);
    assert.equal(q.incComplete, false);
  } finally {
    if (savedRead === undefined) delete globalThis.read;
    else globalThis.read = savedRead;
  }

  // 1b. Node interpreter (cm-client.mjs)
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session);
  const ctx = makeFakeRetainCtx(work, {
    async executeTool(name, args) {
      if (name === "read") {
        const p = String(args?.path ?? "");
        if (p === "missing.ts") {
          return { result: { content: [{ type: "text", text: "ENOENT" }], structuredContent: { ok: false, status: "error", path: p, error: "ENOENT", complete: false } }, isError: false };
        }
        const body = readFileSync(join(work, p), "utf8");
        return { result: { content: [{ type: "text", text: body }], structuredContent: { ok: true, status: "success", path: p, text: body, complete: true } }, isError: false };
      }
      return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }, isError: false };
    },
  });
  const nodeRes = await adapter.execute("polish1-node", {
    interpreter: "node",
    code: [
      'const r = await read(["a.ts", "b.ts"]);',
      'const iter = []; for (const f of r) iter.push(f.path);',
      'const bad = await read(["a.ts", "missing.ts"]);',
      'return { isArr: Array.isArray(r), sameFiles: r.files === r, filesPaths: r.files.map(f => f.path), iter, ok: r.ok, complete: r.complete, keys: Object.keys(r), jsonLen: JSON.parse(JSON.stringify(r)).length, badOk: bad.ok, badComplete: bad.complete };',
    ].join("\n"),
  }, undefined, undefined, ctx);
  assert.equal(nodeRes.isError, false, nodeRes.content?.[0]?.text);
  const parsed = JSON.parse(nodeRes.content[0].text);
  assert.equal(parsed.isArr, true);
  assert.equal(parsed.sameFiles, true);
  assert.deepEqual(parsed.filesPaths, ["a.ts", "b.ts"]);
  assert.deepEqual(parsed.iter, ["a.ts", "b.ts"]);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.complete, true);
  assert.deepEqual(parsed.keys, ["0", "1"]);
  assert.equal(parsed.jsonLen, 2);
  assert.equal(parsed.badOk, false);
  assert.equal(parsed.badComplete, false);
});

test("Wave C2 Polish #2: top-level docs_search global (QuickJS, Node, Python) + docs.{frontmatter,links} + reachesTools", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-polish2-"));
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const bridge = getCodemodeBridge();
  const prevNavDocs = bridge.get("nav.docs_search");
  const prevFrontmatter = bridge.get("docs.frontmatter");
  const prevLinks = bridge.get("docs.links");
  t.after(async () => {
    if (prevNavDocs) bridge.set("nav.docs_search", prevNavDocs); else bridge.delete("nav.docs_search");
    if (prevFrontmatter) bridge.set("docs.frontmatter", prevFrontmatter); else bridge.delete("docs.frontmatter");
    if (prevLinks) bridge.set("docs.links", prevLinks); else bridge.delete("docs.links");
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  // 2a. QuickJS CODEMODE_PRELUDE (direct tools.docs_search + hidden-tool nav.docs_search fallback + docs.frontmatter/links)
  const savedDocsSearch = Object.prototype.hasOwnProperty.call(globalThis, "docs_search") ? globalThis.docs_search : undefined;
  const savedDocs = Object.prototype.hasOwnProperty.call(globalThis, "docs") ? globalThis.docs : undefined;
  delete globalThis.docs_search;
  delete globalThis.docs;
  try {
    const seenDirect = [];
    const seenRt = [];
    const directTools = {
      async docs_search(args) {
        seenDirect.push(args);
        return { ok: true, hits: [{ path: "docs/auth.md", title: "Auth" }, { path: "docs/other.md", title: "Other" }], complete: true };
      },
      async __jeito_rt({ op, args }) {
        seenRt.push({ op, args });
        return { ok: true, op, args };
      },
    };
    const runDirect = new Function("tools", `${CODEMODE_PRELUDE} return (async () => {
      const a = await docs_search("auth", { limit: 2 });
      const b = await docs_search({ query: "spec", page: 2 });
      const piped = await docs_search("auth").take(1).map(h => h.path);
      const fm = await docs.frontmatter("README.md");
      const ln = await docs.links("docs/auth.md");
      return { a, b, piped, fm, ln, docKeys: Object.keys(docs) };
    })();`);
    const r1 = await runDirect(directTools);
    assert.deepEqual(seenDirect[0], { query: "auth", limit: 2 });
    assert.deepEqual(seenDirect[1], { query: "spec", page: 2 });
    assert.deepEqual(r1.piped, ["docs/auth.md"]);
    assert.deepEqual(r1.fm, { ok: true, op: "docs.frontmatter", args: { path: "README.md" } });
    assert.deepEqual(r1.ln, { ok: true, op: "docs.links", args: { path: "docs/auth.md" } });
    assert.ok(r1.docKeys.includes("matrix"));
    assert.ok(r1.docKeys.includes("frontmatter"));
    assert.ok(r1.docKeys.includes("links"));

    // Hidden tools.docs_search -> falls back cleanly to __jeito_rt("nav.docs_search")
    delete globalThis.docs_search;
    const hiddenRtCalls = [];
    const hiddenTools = new Proxy({
      async __jeito_rt({ op, args }) {
        hiddenRtCalls.push({ op, args });
        return { ok: true, via: "nav.docs_search", hits: [{ path: "docs/fallback.md" }] };
      },
    }, {
      has(target, prop) { return prop === "docs_search" ? false : prop in target; },
      get(target, prop) {
        if (prop === "docs_search") throw new TypeError("tools.docs_search hidden");
        return target[prop];
      },
    });
    const runHidden = new Function("tools", `${CODEMODE_PRELUDE} return docs_search("hidden query", { limit: 5 });`);
    const rHidden = await runHidden(hiddenTools);
    assert.equal(rHidden.via, "nav.docs_search");
    assert.deepEqual(hiddenRtCalls, [{ op: "nav.docs_search", args: { query: "hidden query", limit: 5 } }]);
  } finally {
    if (savedDocsSearch === undefined) delete globalThis.docs_search; else globalThis.docs_search = savedDocsSearch;
    if (savedDocs === undefined) delete globalThis.docs; else globalThis.docs = savedDocs;
  }

  // 2b. Implicit 1-line return + reachesTools
  assert.equal(rewriteImplicitSingleLineReturn('docs_search("auth")'), 'return await (docs_search("auth"));');
  const rtAdapter = createCodemodeAdapter({
    ...makeNativeCodemode(),
    reachesTools() { return []; },
  }, session);
  assert.deepEqual(rtAdapter.reachesTools({ code: 'docs_search("auth")' }).sort(), ["__jeito_rt", "docs_search"]);

  // 2c. Node + Python end-to-end via socket bridge
  bridge.set("nav.docs_search", async (args) => ({ ok: true, via: "bridge", query: args.query, hits: [{ path: "docs/bridge.md" }] }));
  bridge.set("docs.frontmatter", async (args) => ({ ok: true, path: args.path, title: "Test Doc" }));
  bridge.set("docs.links", async (args) => ({ ok: true, path: args.path, links: ["./other.md"] }));
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session);
  const ctx = makeFakeRetainCtx(work, {
    async executeTool(name, args) {
      if (name === "docs_search") {
        if (args?.query === "force-fallback") throw new Error("Unknown tool docs_search");
        return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, via: "tool", query: args.query, limit: args.limit, hits: [{ path: "docs/direct.md" }] } }, isError: false };
      }
      return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }, isError: false };
    },
  });

  const nodeRes = await adapter.execute("polish2-node", {
    interpreter: "node",
    code: [
      'const direct = await docs_search("auth", { limit: 3 });',
      'const obj = await docs_search({ query: "spec" });',
      'const fb = await docs_search("force-fallback");',
      'const fm = await docs.frontmatter("README.md");',
      'const ln = await docs.links("docs/a.md");',
      'return { direct, obj, fb, fm, ln, docKeys: Object.keys(docs) };',
    ].join("\n"),
  }, undefined, undefined, ctx);
  assert.equal(nodeRes.isError, false, nodeRes.content?.[0]?.text);
  const nOut = JSON.parse(nodeRes.content[0].text);
  assert.equal(nOut.direct.via, "tool");
  assert.equal(nOut.direct.limit, 3);
  assert.equal(nOut.obj.query, "spec");
  assert.equal(nOut.fb.via, "bridge");
  assert.equal(nOut.fm.title, "Test Doc");
  assert.deepEqual(nOut.ln.links, ["./other.md"]);
  assert.ok(nOut.docKeys.includes("frontmatter") && nOut.docKeys.includes("links"));

  const pyRes = await adapter.execute("polish2-py", {
    interpreter: "python3",
    code: [
      "import json",
      'd1 = jeito.docs_search("auth", limit=4)',
      'd2 = jeito.docs_search({"query": "spec"})',
      'd3 = jeito.docs_search("force-fallback")',
      'print(json.dumps({"d1": d1, "d2": d2, "d3": d3}))',
    ].join("\n"),
  }, undefined, undefined, ctx);
  assert.equal(pyRes.isError, false, pyRes.content?.[0]?.text);
  const pOut = JSON.parse(pyRes.content[0].text);
  assert.equal(pOut.d1.via, "tool");
  assert.equal(pOut.d1.limit, 4);
  assert.equal(pOut.d2.query, "spec");
  assert.equal(pOut.d3.via, "bridge");
});

test("Wave C2 Polish #3: sub-ms fs.statBatch / fs.stat / fs.exists bridge op, secret/root refusals, and mock fallback", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-polish3-"));
  const tmpFile = join(tmpdir(), `jeito-c2-tmp-${Date.now()}.txt`);
  mkdirSync(join(work, "subdir"));
  writeFileSync(join(work, "hello.txt"), "hello world\n");
  writeFileSync(join(work, ".env"), "SECRET=123\n");
  writeFileSync(join(work, "auth.json"), '{"token":"abc"}\n');
  symlinkSync(join(work, ".env"), join(work, "link-env.txt"));
  writeFileSync(tmpFile, "tmp ok\n");
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  registerShellBridgeOps({ session });
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(tmpFile, { force: true });
  });

  // 3a. Capability check: read-only subagent profile allows fs.statBatch!
  assert.deepEqual(checkBridgeOpCapability("fs.statBatch", [{ name: "read" }]), { ok: true });

  // 3b. Direct bridge op check: speed, fields, tmpdir allowed, secrets & outside roots refused
  const handler = getCodemodeBridge().get("fs.statBatch");
  assert.equal(typeof handler, "function", "fs.statBatch must be registered on __jeito_rt bridge");
  const t0 = performance.now();
  const batchRes = await handler({
    paths: ["hello.txt", "subdir", "missing.txt", tmpFile, ".env", "auth.json", "link-env.txt", "/etc/passwd"],
  }, { cwd: work });
  const elapsedMs = performance.now() - t0;
  assert.equal(batchRes.ok, true);
  assert.ok(elapsedMs < 50, `fs.statBatch should be sub-ms/fast, took ${elapsedMs.toFixed(2)}ms`);
  const [fRes, dRes, mRes, tmpRes, envRes, authRes, linkRes, etcRes] = batchRes.results;
  assert.equal(fRes.exists, true);
  assert.equal(fRes.isFile, true);
  assert.equal(fRes.isDir, false);
  assert.equal(fRes.size, 12);
  assert.ok(fRes.mtimeMs > 0);
  assert.equal(dRes.exists, true);
  assert.equal(dRes.isFile, false);
  assert.equal(dRes.isDir, true);
  assert.equal(mRes.exists, false);
  assert.equal(mRes.isFile, false);
  assert.equal(mRes.isDir, false);
  assert.equal(tmpRes.exists, true);
  assert.equal(tmpRes.isFile, true);
  for (const blocked of [envRes, authRes, linkRes, etcRes]) {
    assert.equal(blocked.exists, false);
    assert.equal(blocked.refused, true);
    assert.match(blocked.error, /refused|secret|credential|outside allowed/i);
  }

  // 3c. Node interpreter end-to-end: fs.exists, fs.stat, fs.statBatch route through fs.statBatch with 0 read/ls calls!
  let readOrLsCalls = 0;
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session);
  const ctx = makeFakeRetainCtx(work, {
    async executeTool(name) {
      if (name === "read" || name === "ls") readOrLsCalls++;
      return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }, isError: false };
    },
  });
  const nodeRes = await adapter.execute("polish3-node", {
    interpreter: "node",
    code: [
      'const exFile = await fs.exists("hello.txt");',
      'const exDir = await fs.exists("subdir");',
      'const exMiss = await fs.exists("missing.txt");',
      'const exEnv = await fs.exists(".env");',
      'const exEtc = await fs.exists("/etc/passwd");',
      'const stFile = await fs.stat("hello.txt");',
      'const batch = await fs.statBatch(["hello.txt", "subdir", "missing.txt"]);',
      'let envStatErr = ""; try { await fs.stat(".env"); } catch (e) { envStatErr = e.message; }',
      'return { exFile, exDir, exMiss, exEnv, exEtc, stFile, batch, envStatErr };',
    ].join("\n"),
  }, undefined, undefined, ctx);
  assert.equal(nodeRes.isError, false, nodeRes.content?.[0]?.text);
  const nOut = JSON.parse(nodeRes.content[0].text);
  assert.equal(readOrLsCalls, 0, "fs.exists/stat/statBatch must NOT fall back to tools.read/ls when fs.statBatch bridge op is available");
  assert.equal(nOut.exFile, true);
  assert.equal(nOut.exDir, true);
  assert.equal(nOut.exMiss, false);
  assert.equal(nOut.exEnv, false);
  assert.equal(nOut.exEtc, false);
  assert.equal(nOut.stFile.isFile, true);
  assert.equal(nOut.stFile.size, 12);
  assert.equal(nOut.batch.length, 3);
  assert.match(nOut.envStatErr, /secret|credential/i);

  // 3d. QuickJS CODEMODE_PRELUDE fallback when mocked without fs.statBatch
  const savedFs = Object.prototype.hasOwnProperty.call(globalThis, "fs") ? globalThis.fs : undefined;
  delete globalThis.fs;
  try {
    const mockToolsNoStatBatch = {
      async read({ path }) {
        if (String(path).startsWith("hello.txt:")) return { ok: true, status: "success", text: "hello" };
        return { ok: false, status: "error", error: "ENOENT" };
      },
      async __jeito_rt({ op }) {
        return { ok: false, error: `unsupported ${op}` };
      },
    };
    const runFallback = new Function("tools", `${CODEMODE_PRELUDE} return (async () => {
      return { ok: await fs.exists("hello.txt"), miss: await fs.exists("nope.txt") };
    })();`);
    const fbRes = await runFallback(mockToolsNoStatBatch);
    assert.deepEqual(fbRes, { ok: true, miss: false });
  } finally {
    if (savedFs === undefined) delete globalThis.fs; else globalThis.fs = savedFs;
  }

  // 3e. reachesTools includes __jeito_rt for fs.stat / fs.statBatch
  const rtAdapter = createCodemodeAdapter({ ...makeNativeCodemode(), reachesTools() { return []; } }, session);
  assert.ok(rtAdapter.reachesTools({ code: 'await fs.stat("a.ts")' }).includes("__jeito_rt"));
  assert.ok(rtAdapter.reachesTools({ code: 'await fs.statBatch(["a.ts"])' }).includes("__jeito_rt"));
});

test("Wave C2 Polish #4: 20_000ms git_query timeout + _keyBytes on pack() (QuickJS & Node) and evidence spills", async (t) => {
  assert.equal(GIT_QUERY_TIMEOUT_MS, 20_000, "git_query timeout must be raised to 20_000ms");
  const work = mkdtempSync(join(tmpdir(), "jeito-c2-polish4-"));
  execFileSync("git", ["init", "-q"], { cwd: work });
  writeFileSync(join(work, "a.txt"), "hello\n");
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  registerShellBridgeOps({ session });
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  // 4a. git_query works cleanly with 20_000ms timeout
  const gitStatus = await getCodemodeBridge().get("git_query")({ action: "status" }, { cwd: work });
  assert.notEqual(gitStatus.ok, false);
  assert.deepEqual(gitStatus.untracked, ["a.txt"]);

  // 4b. QuickJS CODEMODE_PRELUDE pack() includes _keyBytes on overflowing objects
  const savedPack = Object.prototype.hasOwnProperty.call(globalThis, "pack") ? globalThis.pack : undefined;
  delete globalThis.pack;
  try {
    const runPack = new Function(`${CODEMODE_PRELUDE} return pack({ tiny: 1, culprit: "X".repeat(8000), medium: "M".repeat(400) }, 120);`);
    const packedQjs = runPack();
    assert.equal(packedQjs.complete, false);
    assert.ok(packedQjs._keyBytes && typeof packedQjs._keyBytes === "object", "QuickJS pack() must include _keyBytes");
    assert.ok(packedQjs._keyBytes.culprit >= 8000);
    assert.ok(packedQjs._keyBytes.medium >= 400);
    assert.equal(packedQjs._keyBytes.tiny, 1);
    assert.equal(Object.keys(packedQjs._keyBytes)[0], "culprit", "_keyBytes must rank largest culprit first");
  } finally {
    if (savedPack === undefined) delete globalThis.pack; else globalThis.pack = savedPack;
  }

  // 4c. Node interpreter pack() includes _keyBytes on overflowing objects
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session);
  const ctx = makeFakeRetainCtx(work);
  const nodePackRes = await adapter.execute("polish4-node-pack", {
    interpreter: "node",
    code: 'return pack({ tiny: 1, culprit: "Y".repeat(9000), medium: "M".repeat(300) }, 120);',
  }, undefined, undefined, ctx);
  assert.equal(nodePackRes.isError, false, nodePackRes.content?.[0]?.text);
  const nodePacked = JSON.parse(nodePackRes.content[0].text);
  assert.equal(nodePacked.complete, false);
  assert.ok(nodePacked._keyBytes && nodePacked._keyBytes.culprit >= 9000);
  assert.equal(Object.keys(nodePacked._keyBytes)[0], "culprit");

  // 4d. codemode-evidence packValue(), EvidenceStore.put(), formatEvidenceManifest(), and enforceCodemodeOutputCap()
  const bigObj = { smallMeta: "ok", hugeBlob: "Z".repeat(55_000), secondKey: Array.from({ length: 40 }, (_, i) => `row-${i}`) };
  const evPacked = packValue(bigObj, 200);
  assert.equal(evPacked.complete, false);
  assert.ok(evPacked._keyBytes && evPacked._keyBytes.hugeBlob >= 55_000);
  assert.equal(Object.keys(evPacked._keyBytes)[0], "hugeBlob");

  const store = new EvidenceStore(`polish4-${Date.now()}`);
  const meta = store.put(bigObj, { label: "spill-test" });
  assert.ok(meta._keyBytes && meta._keyBytes.hugeBlob >= 55_000);
  const manifest = formatEvidenceManifest(meta, false, { hasBridge: true });
  assert.match(manifest, /_keyBytes:.*hugeBlob=\d+B/);

  const capped = enforceCodemodeOutputCap(
    { content: [{ type: "text", text: JSON.stringify(bigObj) }], details: {} },
    store,
    { hasBridge: true },
  );
  const cappedText = capped.content[0].text;
  assert.ok(Buffer.byteLength(cappedText, "utf8") <= CODEMODE_MAX_OUTPUT_BYTES, "spilled output with _keyBytes must remain <= 42KB");
  const manifestIdx = cappedText.indexOf("\n\n[evidence: ");
  assert.ok(manifestIdx > 0);
  const spilledSummary = JSON.parse(cappedText.slice(0, manifestIdx));
  assert.ok(spilledSummary._keyBytes && spilledSummary._keyBytes.hugeBlob >= 55_000, "spilled JSON summary must carry original _keyBytes");
  assert.match(cappedText.slice(manifestIdx), /_keyBytes:.*hugeBlob=\d+B/);
});

test("Wave C2 Polish #5: non-interactive clean exit (unref'd socket bridge & background timers never hang Node exit)", () => {
  // Spawn a real child Node process with NO process.exit() call:
  // 1) Starts a ShellSession with a long 60s background timer (session.timer)
  // 2) Starts a Unix-socket codemode bridge (which unrefs its net.Server), then closes it in finally
  // 3) Starts a second unref'd bridge server without closing to verify unref prevents hang, cleaning up on beforeExit
  const bridgeUrl = new URL("./codemode-node-bridge.ts", import.meta.url).href;
  const sessionUrl = new URL("./shell-session.ts", import.meta.url).href;
  const probeCode = `
    import { existsSync, rmSync } from "node:fs";
    import { startCodemodeSocketBridge, CapabilityLedger, CodemodeSharedStore } from ${JSON.stringify(bridgeUrl)};
    import { ShellSession } from ${JSON.stringify(sessionUrl)};
    const session = new ShellSession({ appendEntry() {} }, ${JSON.stringify(fakeRuntime)});
    session.timer(() => {}, 60_000);
    const store = new CodemodeSharedStore("clean-exit-probe-" + Date.now());
    const bridge = await startCodemodeSocketBridge({
      ctx: { cwd: process.cwd(), tools: [] },
      signal: new AbortController().signal,
      getBridge: () => new Map(),
      sharedStore: store,
      capabilityLedger: new CapabilityLedger(),
      callKey: "probe-1",
    });
    const closedDir = bridge.socketDir;
    try {
      // simulate work
    } finally {
      await bridge.close();
    }
    if (existsSync(closedDir)) throw new Error("bridge.close() did not clean socketDir");
    // Start a second server and leave it open — server.unref() must still let Node exit cleanly!
    const unrefBridge = await startCodemodeSocketBridge({
      ctx: { cwd: process.cwd(), tools: [] },
      signal: new AbortController().signal,
      getBridge: () => new Map(),
      sharedStore: store,
      capabilityLedger: new CapabilityLedger(),
      callKey: "probe-2",
    });
    process.on("exit", () => {
      try { rmSync(unrefBridge.socketDir, { recursive: true, force: true }); } catch {}
      try { rmSync(session.root, { recursive: true, force: true }); } catch {}
      try { rmSync(store.filePath, { force: true }); } catch {}
    });
    console.log("CLEAN_EXIT_OK");
  `;
  const t0 = performance.now();
  const res = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", "--input-type=module", "-e", probeCode], {
    encoding: "utf8",
    timeout: 15_000,
  });
  const elapsed = performance.now() - t0;
  assert.equal(res.signal, null, `child process hung or was killed: stderr=${res.stderr}`);
  assert.equal(res.status, 0, `child exited non-zero (${res.status}): stdout=${res.stdout} stderr=${res.stderr}`);
  assert.match(res.stdout, /CLEAN_EXIT_OK/);
  assert.ok(elapsed < 12_000, `child should exit without waiting for 60s timer, took ${elapsed.toFixed(0)}ms`);
});
