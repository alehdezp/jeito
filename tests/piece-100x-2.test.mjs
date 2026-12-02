import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  registerShellBridgeOps,
} from "../extensions/shell/codemode-adapter.ts";
import {
  EvidenceStore,
  FrameStore,
  computeChildFramesHostReceipt,
  getEvidenceStore,
  getFrameStore,
} from "../extensions/shell/codemode-evidence.ts";
import {
  runBridgedInterpreterProcess,
  startCodemodeSocketBridge,
  writeNodeBridgeClient,
  writePythonBridgeDir,
} from "../extensions/shell/codemode-node-bridge.ts";
import { CodemodeSharedStore } from "../extensions/shell/codemode-store.ts";
import {
  extractVerificationFailureKeys,
  normalizeVerificationCommand,
} from "../extensions/shell/shell-output.mjs";
import jeitoShell from "../extensions/shell/index.ts";
import promptRuntime, {
  POST_COMPRESS_RECALL_ENTRY_TYPE,
  buildPostCompressPinBlock,
} from "../extensions/guidepin/index.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("100x-2.1: frames.sqlite WAL + FTS5 + sessionBaseSha + strict secret/ACP exclusion + ordered LCS diff", async (t) => {
  const navHome = makeTempDir("jeito-100x2-home-");
  const repoDir = makeTempDir("jeito-100x2-repo-");
  t.after(() => {
    rmSync(navHome, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  // Create real git repo so sessionBaseSha is populated
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "dev@example.test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test Dev"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# test\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  const store = new EvidenceStore("sess_fts_sec", navHome, { cwd: repoDir });
  t.after(() => store.close());

  // Record secret workspace path tombstone (.env) — must NEVER enter FTS5
  const envPath = join(repoDir, ".env");
  writeFileSync(envPath, "SECRET_TOKEN=ENV_TOMBSTONE_LEAK_998877\n", "utf8");
  const tomb = store.record({
    kind: "tool",
    tool: "read",
    trust: "tool",
    sourceWorkspacePath: envPath,
    payload: "SECRET_TOKEN=ENV_TOMBSTONE_LEAK_998877",
  });
  assert.equal(tomb.storage, "tombstone");

  // Record normal frame with inline API secret + ACP XML tag
  const norm = store.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    payload: [
      '<acp tokens="1.4K" type="tool:bash" time="2026-12-02 01:00:00">m00012</acp>',
      "NORMAL_SIGNAL_ALPHA_771",
      "Authorization: Bearer sk-ant-api03-INLINE_SECRET_SHOULD_REDACT_1234567890",
    ].join("\n"),
  });
  assert.equal(norm.storage, "blob");

  // Inspect raw frames.sqlite directly
  assert.ok(existsSync(store.dbPath), "frames.sqlite must exist");
  assert.equal(statSync(store.dbPath).mode & 0o777, 0o600, "frames.sqlite must be 0o600");
  assert.equal(store.getSessionBaseSha(), headSha, "sessionBaseSha must match git HEAD");

  const ro = new DatabaseSync(store.dbPath, { readOnly: true });
  t.after(() => ro.close());
  const jm = ro.prepare("PRAGMA journal_mode").get();
  assert.equal(String(jm.journal_mode).toLowerCase(), "wal", "frames.sqlite must use WAL mode");

  const tombInFts = ro.prepare("SELECT count(*) AS n FROM frames_fts WHERE frame_id = ?").get(tomb.canonicalId);
  assert.equal(tombInFts.n, 0, "tombstone frame_id must NEVER enter frames_fts");
  const envLeak = ro.prepare("SELECT count(*) AS n FROM frames_fts WHERE content LIKE '%ENV_TOMBSTONE_LEAK_998877%'").get();
  assert.equal(envLeak.n, 0, "tombstone secret must NEVER enter frames_fts");
  const inlineLeak = ro.prepare("SELECT count(*) AS n FROM frames_fts WHERE content LIKE '%INLINE_SECRET_SHOULD_REDACT%'").get();
  assert.equal(inlineLeak.n, 0, "unredacted inline secret must NEVER enter frames_fts");
  const acpLeak = ro.prepare("SELECT count(*) AS n FROM frames_fts WHERE content LIKE '%<acp %'").get();
  assert.equal(acpLeak.n, 0, "ACP tags must be stripped before FTS5 indexing");

  // 1-arg search finds normal signal but NEVER finds secrets
  const hitNormal = await store.search("NORMAL_SIGNAL_ALPHA_771");
  assert.equal(hitNormal.ok, true);
  assert.equal(hitNormal.mode, "cross_frame");
  assert.equal(hitNormal.hits.length, 1);
  assert.equal(hitNormal.hits[0].id, norm.canonicalId);

  const hitEnv = await store.search("ENV_TOMBSTONE_LEAK_998877");
  assert.equal(hitEnv.hits.length, 0);
  const hitInline = await store.search("INLINE_SECRET_SHOULD_REDACT");
  assert.equal(hitInline.hits.length, 0);

  // Ordered LCS diff catches reordered duplicate lines (broken unordered-Set diff previously returned 0/0!)
  const fA = store.record({ kind: "tool", tool: "read", trust: "tool", payload: "alpha\nbeta\ngamma\nalpha" });
  const fB = store.record({ kind: "tool", tool: "read", trust: "tool", payload: "alpha\ngamma\nbeta\nalpha" });
  const d = await store.diff(fA.canonicalId, fB.canonicalId);
  assert.equal(d.ok, true);
  assert.ok(d.added >= 1 && d.removed >= 1, `ordered diff must detect line reorder, got: ${JSON.stringify(d)}`);
});

test("100x-2.2: $TMPDIR bash/jobs snapshot survives rmSync (<=4 MB full, >4 MB 2MB head + 2MB tail cap, 0o600)", async (t) => {
  const navHome = makeTempDir("jeito-100x2-snap-home-");
  const fakeShellTmp = makeTempDir("jeito-shell-snap-");
  t.after(() => {
    rmSync(navHome, { recursive: true, force: true });
    rmSync(fakeShellTmp, { recursive: true, force: true });
  });

  const store = new EvidenceStore("sess_tmp_snap", navHome);
  t.after(() => store.close());

  // 2a. <=4 MB ephemeral shell log
  const smallLog = join(fakeShellTmp, "run-1.log");
  writeFileSync(
    smallLog,
    "LINE1_SMALL_OK\nUNIQUE_SMALL_SNAP_MARKER_42\nTOKEN=sk-ant-api03-TMPLEAKSECRET112233445566\n",
    "utf8",
  );
  const smallMeta = store.record({ kind: "tool", tool: "bash", trust: "tool", externalPath: smallLog });
  assert.equal(smallMeta.storage, "blob");
  assert.ok(smallMeta.blobPath && smallMeta.blobPath.startsWith(store.blobsDir), "small $TMPDIR log must snapshot into blobs/");
  assert.equal(statSync(smallMeta.blobPath).mode & 0o777, 0o600, "snapshot must be 0o600");
  assert.equal(readFileSync(smallMeta.blobPath, "utf8").includes("TMPLEAKSECRET"), false, "snapshot must redact secrets");

  // Delete the $TMPDIR log completely!
  rmSync(smallLog, { force: true });
  assert.equal(existsSync(smallLog), false);

  // Survival check across get, slice, 1-arg search, 2-arg search, list, AND fresh re-hydration!
  assert.match(String(store.get(smallMeta.canonicalId).value), /UNIQUE_SMALL_SNAP_MARKER_42/);
  assert.match((await store.slice(smallMeta.canonicalId, 1, 10)).text, /UNIQUE_SMALL_SNAP_MARKER_42/);
  assert.equal((await store.search("UNIQUE_SMALL_SNAP_MARKER_42")).hits.length, 1);
  assert.equal((await store.search(smallMeta.canonicalId, "UNIQUE_SMALL_SNAP_MARKER_42")).matches.length, 1);
  assert.ok(store.list().items.some((it) => it.canonicalId === smallMeta.canonicalId));

  // 2b. >4 MB (6 MB) ephemeral shell log -> 2 MB head + 2 MB tail cap in blobs/
  const bigLog = join(fakeShellTmp, "run-2.log");
  const oneMbFiller = `${"X".repeat(99)}\n`.repeat(11_000); // ~1.1 MB
  writeFileSync(bigLog, "BIG_HEAD_MARKER_ALPHA\n", "utf8");
  for (let i = 0; i < 3; i++) writeFileSync(bigLog, oneMbFiller, { flag: "a" });
  writeFileSync(bigLog, "MIDDLE_DROPPED_SECRET_SENTINEL_777\n", { flag: "a" });
  for (let i = 0; i < 3; i++) writeFileSync(bigLog, oneMbFiller, { flag: "a" });
  writeFileSync(bigLog, "BIG_TAIL_MARKER_OMEGA\n", { flag: "a" });
  assert.ok(statSync(bigLog).size > 6 * 1024 * 1024);

  const bigMeta = store.record({ kind: "tool", tool: "jobs", trust: "tool", externalPath: bigLog });
  assert.ok(bigMeta.snapshotPath && bigMeta.snapshotPath.startsWith(store.blobsDir), ">4MB $TMPDIR log must create bounded snapshot in blobs/");
  assert.equal(statSync(bigMeta.snapshotPath).mode & 0o777, 0o600);
  const snapSize = statSync(bigMeta.snapshotPath).size;
  assert.ok(snapSize <= 4 * 1024 * 1024 + 512, `snapshot must respect 4 MB cap, got ${snapSize}`);

  // Delete the 6 MB $TMPDIR log!
  rmSync(bigLog, { force: true });
  assert.equal(existsSync(bigLog), false);

  const snapText = readFileSync(bigMeta.snapshotPath, "utf8");
  assert.ok(snapText.includes("BIG_HEAD_MARKER_ALPHA"), "snapshot must keep 2 MB head");
  assert.ok(snapText.includes("BIG_TAIL_MARKER_OMEGA"), "snapshot must keep 2 MB tail");
  assert.ok(snapText.includes("middle omitted"), "snapshot must mark middle omission");
  assert.equal(snapText.includes("MIDDLE_DROPPED_SECRET_SENTINEL_777"), false, "middle must be omitted to keep <=4 MB cap");

  // Re-hydrate in a fresh EvidenceStore instance after $TMPDIR cleanup
  const fresh = new EvidenceStore("sess_tmp_snap", navHome);
  t.after(() => fresh.close());
  assert.match((await fresh.slice(bigMeta.canonicalId, 1, 5)).text, /BIG_HEAD_MARKER_ALPHA/);
  assert.equal((await fresh.search("BIG_TAIL_MARKER_OMEGA")).hits.length, 1);
  assert.ok(fresh.list().items.some((it) => it.canonicalId === bigMeta.canonicalId));
});

test("100x-2.3: hostile FTS5 query syntax never throws and returns exact line-numbered snippets", async (t) => {
  const navHome = makeTempDir("jeito-100x2-fts-");
  t.after(() => rmSync(navHome, { recursive: true, force: true }));

  const store = new EvidenceStore("sess_hostile_fts", navHome);
  t.after(() => store.close());

  const f1 = store.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    payload: [
      "line 1: normal header",
      `line 2: TS2322: 'foo' (bar) -baz "unclosed * OR AND`,
      `line 3: foo::bar(baz) -bad "unclosed`,
      "line 4: src/HostedCart.tsx:88 TypeError",
      "line 5: error:   40421 encountered",
      "line 6: ---===---",
    ].join("\n"),
  });

  const hostileQueries = [
    `TS2322: 'foo' (bar) -baz "unclosed * OR AND`,
    `foo::bar(baz) -bad "unclosed`,
    "HostedCart.tsx:88",
    String.raw`error:\s+\d+`,
    "---===---",
    `NOT OR AND NEAR (((( """ * -`,
  ];

  for (const q of hostileQueries) {
    const t0 = performance.now();
    const res = await store.search(q);
    const elapsed = performance.now() - t0;
    assert.equal(res.ok, true, `hostile query must succeed without throwing: ${q}`);
    assert.equal(res.mode, "cross_frame");
    assert.ok(elapsed < 200, `cross-frame search should be fast, took ${elapsed.toFixed(1)}ms for ${q}`);
  }

  // Verify exact line accuracy for each seeded pattern
  const r1 = await store.search(`TS2322: 'foo' (bar) -baz "unclosed * OR AND`);
  assert.equal(r1.hits.length, 1);
  assert.equal(r1.hits[0].matches[0].line, 2);

  const r2 = await store.search(`foo::bar(baz) -bad "unclosed`);
  assert.equal(r2.hits.length, 1);
  assert.equal(r2.hits[0].matches[0].line, 3);

  const r3 = await store.search("HostedCart.tsx:88");
  assert.equal(r3.hits.length, 1);
  assert.equal(r3.hits[0].matches[0].line, 4);

  const r4 = await store.search(String.raw`error:\s+\d+`);
  assert.equal(r4.hits.length, 1);
  assert.equal(r4.hits[0].matches[0].line, 5);

  const r5 = await store.search("---===---");
  assert.equal(r5.hits.length, 1);
  assert.equal(r5.hits[0].matches[0].line, 6);

  // Verify 2-arg compat still returns single-frame shape
  const twoArg = await store.search(f1.canonicalId, "HostedCart.tsx:88");
  assert.equal(twoArg.ok, true);
  assert.equal(twoArg.id, f1.canonicalId);
  assert.equal(twoArg.matches[0].line, 4);

  // Non-ephemeral workspace externalPath stays zero-copy external_path AND is indexed in FTS5!
  const nonTmpPath = join(process.cwd(), "package.json");
  const webMeta = store.record({
    kind: "tool",
    tool: "web_fetch",
    explicitId: "web:next",
    trust: "untrusted_web",
    externalPath: nonTmpPath,
  });
  assert.equal(webMeta.storage, "external_path");
  const webHit = await store.search("jeito", { tool: "web_fetch" });
  assert.equal(webHit.hits.length, 1);
  assert.equal(webHit.hits[0].id, webMeta.canonicalId);
});

test("100x-2.4: QuickJS + Node 24 + Python 3 parity on 1-arg/2-arg frames.search, frames.pin, and frames.pins", async (t) => {
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");

  const navHome = makeTempDir("jeito-100x2-parity-home-");
  const workDir = makeTempDir("jeito-100x2-parity-work-");
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  t.after(() => {
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNav;
    rmSync(navHome, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  const sessionId = `p100x2_parity_${Date.now()}`;
  const ctx = { cwd: workDir, sessionManager: { getSessionId: () => sessionId } };
  const store = getEvidenceStore(ctx, sessionId, navHome);
  t.after(() => store.close());

  store.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    payload: "line1\nPARITY_NEEDLE_XYZ_999 failed at Cart.tsx:42\nline3\n",
  });

  registerShellBridgeOps({ fallbackSessionKey: sessionId });

  // 1. QuickJS prelude parity
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const bridge = (await import("../extensions/shell/codemode-adapter.ts")).getCodemodeBridge();
  const mockTools = {
    async __jeito_rt({ op, args }) {
      const fn = bridge.get(op);
      if (!fn) throw new Error(`missing bridge op ${op}`);
      return await fn(args ?? {}, ctx);
    },
  };
  const savedGlobals = { spill: globalThis.spill, frames: globalThis.frames };
  delete globalThis.spill;
  delete globalThis.frames;
  try {
    const runQjs = new AsyncFunction(
      "tools",
      `${CODEMODE_PRELUDE}; return (async () => {
        const one = await frames.search("PARITY_NEEDLE_XYZ_999");
        const two = await frames.search("last:bash", "PARITY_NEEDLE_XYZ_999");
        const p = await frames.pin("QuickJS ruling: keep WAL enabled", { kind: "ruling" });
        const allPins = await frames.pins();
        return { oneMode: one.mode, oneHits: one.hits.length, twoMatches: two.matches.length, pinKind: p.pin.kind, pinCount: allPins.pins.length };
      })();`,
    );
    const qRes = await runQjs(mockTools);
    assert.equal(qRes.oneMode, "cross_frame");
    assert.equal(qRes.oneHits, 1);
    assert.equal(qRes.twoMatches, 1);
    assert.equal(qRes.pinKind, "ruling");
    assert.ok(qRes.pinCount >= 1);
  } finally {
    if (savedGlobals.spill !== undefined) globalThis.spill = savedGlobals.spill; else delete globalThis.spill;
    if (savedGlobals.frames !== undefined) globalThis.frames = savedGlobals.frames; else delete globalThis.frames;
  }

  // 2. Real Node 24 + Python 3 over Unix socket bridge
  const bridgeTmp = makeTempDir("jeito-100x2-bridge-");
  t.after(() => rmSync(bridgeTmp, { recursive: true, force: true }));
  const sharedStore = new CodemodeSharedStore(bridgeTmp);
  const socketBridge = await startCodemodeSocketBridge({
    ctx,
    getBridge: () => bridge,
    sharedStore,
  });
  t.after(() => socketBridge.close());
  const nodeClientPath = writeNodeBridgeClient(bridgeTmp);
  const pyDir = writePythonBridgeDir(bridgeTmp);

  // Node 24
  const nodeScript = join(bridgeTmp, "check.mjs");
  writeFileSync(
    nodeScript,
    [
      'const one = await frames.search("PARITY_NEEDLE_XYZ_999");',
      'const two = await frames.search("last:bash", "PARITY_NEEDLE_XYZ_999");',
      'const p = await frames.pin("Node24 ruling: preserve 0o600", { kind: "invariant" });',
      'const allPins = await frames.pins();',
      'console.log(JSON.stringify({ oneMode: one.mode, oneHits: one.hits.length, twoMatches: two.matches.length, pinKind: p.pin.kind, hasNodePin: allPins.pins.some(x => x.summary.includes("Node24 ruling")) }));',
    ].join("\n"),
    "utf8",
  );
  const nodeRun = await runBridgedInterpreterProcess({
    interpreter: "node",
    runtimeBin: process.execPath,
    scriptPath: nodeScript,
    clientPath: nodeClientPath,
    cwd: workDir,
    signal: new AbortController().signal,
    socketPath: socketBridge.socketPath,
    token: socketBridge.token,
    storePath: join(bridgeTmp, "cm-store.json"),
  });
  assert.equal(nodeRun.exitCode, 0, `Node 24 failed: ${nodeRun.output}`);
  const nodeJson = JSON.parse(nodeRun.output.trim().split("\n").pop());
  assert.equal(nodeJson.oneMode, "cross_frame");
  assert.equal(nodeJson.oneHits, 1);
  assert.equal(nodeJson.twoMatches, 1);
  assert.equal(nodeJson.pinKind, "invariant");
  assert.equal(nodeJson.hasNodePin, true);

  // Python 3
  const pyScript = join(bridgeTmp, "check.py");
  writeFileSync(
    pyScript,
    [
      "import json, jeito",
      'one = jeito.frames.search("PARITY_NEEDLE_XYZ_999")',
      'two = jeito.frames.search("last:bash", "PARITY_NEEDLE_XYZ_999")',
      'p = jeito.frames.pin("Python3 ruling: sanitize FTS5", kind="dead_end")',
      "all_pins = jeito.frames.pins()",
      'print(json.dumps({"oneMode": one["mode"], "oneHits": len(one["hits"]), "twoMatches": len(two["matches"]), "pinKind": p["pin"]["kind"], "hasPyPin": any("Python3 ruling" in x["summary"] for x in all_pins["pins"])}))',
    ].join("\n"),
    "utf8",
  );
  const pyRun = await runBridgedInterpreterProcess({
    interpreter: "python3",
    runtimeBin: "python3",
    scriptPath: pyScript,
    pythonBridgeDir: pyDir,
    cwd: workDir,
    signal: new AbortController().signal,
    socketPath: socketBridge.socketPath,
    token: socketBridge.token,
    storePath: join(bridgeTmp, "cm-store.json"),
  });
  assert.equal(pyRun.exitCode, 0, `Python 3 failed: ${pyRun.output}`);
  const pyJson = JSON.parse(pyRun.output.trim().split("\n").pop());
  assert.equal(pyJson.oneMode, "cross_frame");
  assert.equal(pyJson.oneHits, 1);
  assert.equal(pyJson.twoMatches, 1);
  assert.equal(pyJson.pinKind, "dead_end");
  assert.equal(pyJson.hasPyPin, true);
});

test("100x-2.5: automatic (cmdFamily, canonicalCwd) [Δ vs tool:K] failure-streak transitions + zero noise on ordinary commands", async (t) => {
  const navHome = makeTempDir("jeito-100x2-delta-home-");
  const workA = makeTempDir("jeito-100x2-workA-");
  const workB = makeTempDir("jeito-100x2-workB-");
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  t.after(() => {
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNav;
    rmSync(navHome, { recursive: true, force: true });
    rmSync(workA, { recursive: true, force: true });
    rmSync(workB, { recursive: true, force: true });
  });

  // Unit checks on normalization & extraction
  assert.equal(normalizeVerificationCommand("ls -la", workA), null);
  assert.equal(normalizeVerificationCommand("git status --short", workA), null);
  assert.equal(normalizeVerificationCommand("echo hello", workA), null);
  assert.equal(normalizeVerificationCommand("node --experimental-strip-types --test a.test.mjs", workA)?.cmdFamily, "node --test");
  assert.equal(normalizeVerificationCommand("npm --prefix extensions/shell test", workA)?.cmdFamily, "npm --prefix extensions/shell test");
  assert.deepEqual(
    extractVerificationFailureKeys("not ok 1 - Auth refresh\n✖ 4. Idle reaper (12ms)\n✖ failing tests:\n", 1),
    ["Auth refresh", "4. Idle reaper"],
  );

  // Hook-level end-to-end test through extensions/shell/index.ts
  const handlers = new Map();
  jeitoShell({
    registerTool() {},
    registerEntryRenderer() {},
    on(ev, fn) {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
    },
    appendEntry() {},
  });
  const fire = async (ev, payload, ctx) => {
    let lastRes;
    for (const fn of handlers.get(ev) ?? []) {
      const r = await fn(payload, ctx);
      if (r !== undefined) lastRes = r;
    }
    return lastRes;
  };

  const sessionId = `p100x2_delta_${Date.now()}`;
  const ctxA = { cwd: workA, sessionManager: { getSessionId: () => sessionId } };
  const ctxB = { cwd: workB, sessionManager: { getSessionId: () => sessionId } };

  // Ordinary command twice -> zero [Δ vs ...] noise
  await fire("tool_call", { toolCallId: "ord-1", toolName: "bash", input: { command: "git status" } }, ctxA);
  const ord1 = await fire("tool_result", { toolCallId: "ord-1", toolName: "bash", content: [{ type: "text", text: "clean" }], details: { exitCode: 0, status: "completed" } }, ctxA);
  await fire("tool_call", { toolCallId: "ord-2", toolName: "bash", input: { command: "git status" } }, ctxA);
  const ord2 = await fire("tool_result", { toolCallId: "ord-2", toolName: "bash", content: [{ type: "text", text: "clean" }], details: { exitCode: 0, status: "completed" } }, ctxA);
  assert.equal(ord1, undefined);
  assert.equal(ord2, undefined);

  // Run 1: 3 failures in workA
  await fire("tool_call", { toolCallId: "t-1", toolName: "bash", input: { command: "node --test suite.test.mjs" } }, ctxA);
  const r1 = await fire("tool_result", {
    toolCallId: "t-1",
    toolName: "bash",
    isError: true,
    content: [{ type: "text", text: "not ok 1 - Auth refresh\nnot ok 2 - Token TTL\nnot ok 3 - 4. Idle reaper\n" }],
    details: { exitCode: 1, status: "failed" },
  }, ctxA);
  assert.equal(r1.content[0].text.includes("[Δ vs "), false, "first run must have no delta header");

  // Run in workB (different cwd!) -> must NOT diff against workA
  await fire("tool_call", { toolCallId: "t-b1", toolName: "bash", input: { command: "node --test suite.test.mjs" } }, ctxB);
  const rb1 = await fire("tool_result", {
    toolCallId: "t-b1",
    toolName: "bash",
    isError: true,
    content: [{ type: "text", text: "not ok 1 - Other repo test\n" }],
    details: { exitCode: 1, status: "failed" },
  }, ctxB);
  assert.equal(rb1.content[0].text.includes("[Δ vs "), false, "different cwd must not inherit delta from workA");

  // Run 2 in workA: 2 resolved, 1 new ("HostedCart unmount"), 1 persistent ("4. Idle reaper" 2/2)
  await fire("tool_call", { toolCallId: "t-2", toolName: "bash", input: { command: "node --test suite.test.mjs" } }, ctxA);
  const r2 = await fire("tool_result", {
    toolCallId: "t-2",
    toolName: "bash",
    isError: true,
    content: [{ type: "text", text: "not ok 1 - HostedCart unmount\nnot ok 2 - 4. Idle reaper\n" }],
    details: { exitCode: 1, status: "failed" },
  }, ctxA);
  const t2Text = r2.content[0].text;
  assert.match(t2Text, /^\[Δ vs tool:\d+ \(node --test\): ✅ 2 resolved · ❌ 1 new \("HostedCart unmount"\) · ⚠ 1 persistent \("4\. Idle reaper" failed 2\/2 runs\)\]/);

  // Run 3 in workA: "HostedCart unmount" resolved, "4. Idle reaper" fails 3/3 runs!
  await fire("tool_call", { toolCallId: "t-3", toolName: "bash", input: { command: "node --test suite.test.mjs" } }, ctxA);
  const r3 = await fire("tool_result", {
    toolCallId: "t-3",
    toolName: "bash",
    isError: true,
    content: [{ type: "text", text: "not ok 1 - 4. Idle reaper\n" }],
    details: { exitCode: 1, status: "failed" },
  }, ctxA);
  assert.match(r3.content[0].text, /✅ 1 resolved · ⚠ 1 persistent \("4\. Idle reaper" failed 3\/3 runs\)/);

  // Run 4 in workA: red -> green!
  await fire("tool_call", { toolCallId: "t-4", toolName: "bash", input: { command: "node --test suite.test.mjs" } }, ctxA);
  const r4 = await fire("tool_result", {
    toolCallId: "t-4",
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: "ℹ tests 3\nℹ pass 3\nℹ fail 0\n" }],
    details: { exitCode: 0, status: "completed" },
  }, ctxA);
  assert.match(r4.content[0].text, /^\[Δ vs tool:\d+ \(node --test\): ✅ all 1 prior failure resolved\]/);

  // Run 5 in workA: green -> green -> zero noise!
  await fire("tool_call", { toolCallId: "t-5", toolName: "bash", input: { command: "node --test suite.test.mjs" } }, ctxA);
  const r5 = await fire("tool_result", {
    toolCallId: "t-5",
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: "ℹ tests 3\nℹ pass 3\nℹ fail 0\n" }],
    details: { exitCode: 0, status: "completed" },
  }, ctxA);
  assert.equal(r5, undefined, "green -> green repeat run must emit 0 delta noise");
});

test("100x-2.6: read-only parent->child Frame Tree Bus, cycle guard, corrupt parent skip, and real T3 child FrameStore receipt", async (t) => {
  const navHome = makeTempDir("jeito-100x2-tree-home-");
  const workDir = makeTempDir("jeito-100x2-tree-work-");
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  t.after(() => {
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNav;
    rmSync(navHome, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  // 6a. Parent writes frames + ev_ spill + pin and registers as active parent
  const parentId = `parent_${Date.now()}`;
  const parent = getEvidenceStore({ cwd: workDir, sessionManager: { getSessionId: () => parentId } }, parentId, navHome);
  t.after(() => parent.close());

  const pWeb = parent.record({
    kind: "tool",
    tool: "web_fetch",
    explicitId: "web:next",
    aliases: ["web:last", "last:web_fetch"],
    trust: "untrusted_web",
    payload: "RFC-999 primary spec: PARENT_ONLY_NEEDLE_8844 requires monotonic clocks.\n",
    label: "https://spec.example/rfc-999",
  });
  const pEv = parent.record({
    kind: "evidence",
    trust: "tool",
    explicitId: "ev_parent99",
    payload: { summary: "PARENT_SPILL_DATA_77", items: [{ id: 1, key: "alpha" }] },
  });
  parent.pin("Human ruling: keep SQLite read-only in children", { kind: "ruling" });
  parent.registerAsActiveParent(workDir);

  // 6b. Child discovers parent automatically via active-parents pointer (0 JEITO_ATTACH!)
  const childId = `child_${Date.now()}`;
  const childCtx = { cwd: workDir, sessionManager: { getSessionId: () => childId } };
  const child = getEvidenceStore(childCtx, childId, navHome);
  t.after(() => child.close());
  assert.equal(child.getParentSessionId(), parentId, "child must auto-discover active parent session");

  // Child resolves parent ev_xxx, parent:last:web_fetch, parent:web:1, and 1-arg frames.search
  const gotEv = child.get(pEv.canonicalId, "summary");
  assert.equal(gotEv.ok, true);
  assert.equal(gotEv.source, "parent");
  assert.equal(gotEv.value, "PARENT_SPILL_DATA_77");

  const gotWeb = child.get("parent:last:web_fetch");
  assert.equal(gotWeb.source, "parent");
  assert.match(String(gotWeb.value), /PARENT_ONLY_NEEDLE_8844/);

  const slicedWeb = await child.slice(`parent:${pWeb.canonicalId}`, 1, 5);
  assert.equal(slicedWeb.source, "parent");
  assert.match(slicedWeb.text, /monotonic clocks/);

  const treeHits = await child.search("PARENT_ONLY_NEEDLE_8844");
  assert.equal(treeHits.hits.length, 1);
  assert.equal(treeHits.hits[0].source, "parent");
  assert.equal(treeHits.hits[0].id, `parent:${pWeb.canonicalId}`);

  const sessionOnlyHits = await child.search("PARENT_ONLY_NEEDLE_8844", { scope: "session" });
  assert.equal(sessionOnlyHits.hits.length, 0, "scope:'session' must exclude parent frames");

  const treePins = child.pins({ scope: "tree" });
  assert.ok(treePins.pins.some((p) => p.source === "parent" && p.summary.includes("keep SQLite read-only")));

  // Live WAL visibility: parent writes a NEW frame after child already mounted parent DB read-only
  const lateFrame = parent.record({ kind: "tool", tool: "bash", trust: "tool", payload: "LIVE_WAL_LATE_WRITE_9001" });
  const lateHits = await child.search("LIVE_WAL_LATE_WRITE_9001");
  assert.equal(lateHits.hits.length, 1, "read-only child must see parent's subsequent WAL commits without SQLITE_BUSY");
  assert.equal(lateHits.hits[0].id, `parent:${lateFrame.canonicalId}`);

  // Git worktree child discovery via gitCommonDir (different cwd, shared git common dir!)
  const gitMain = join(workDir, "wt-main");
  const gitWt = join(workDir, "wt-child");
  mkdirSync(gitMain, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: gitMain });
  execFileSync("git", ["config", "user.email", "dev@example.test"], { cwd: gitMain });
  execFileSync("git", ["config", "user.name", "Test Dev"], { cwd: gitMain });
  writeFileSync(join(gitMain, "a.txt"), "hi\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: gitMain });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gitMain });
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", gitWt], { cwd: gitMain });

  const wtParentId = `wt_parent_${Date.now()}`;
  const wtParent = getEvidenceStore({ cwd: gitMain, sessionManager: { getSessionId: () => wtParentId } }, wtParentId, navHome);
  t.after(() => wtParent.close());
  wtParent.record({ kind: "tool", tool: "read", trust: "tool", payload: "WORKTREE_PARENT_SIGNAL_555" });
  wtParent.registerAsActiveParent(gitMain);

  const wtChildId = `wt_child_${Date.now()}`;
  const wtChild = getEvidenceStore({ cwd: gitWt, sessionManager: { getSessionId: () => wtChildId } }, wtChildId, navHome);
  t.after(() => wtChild.close());
  assert.equal(wtChild.getParentSessionId(), wtParentId, "worktree child must discover parent via gitCommonDir");
  assert.equal((await wtChild.search("WORKTREE_PARENT_SIGNAL_555")).hits.length, 1);

  // Depth cap (max 4 ancestors): d0 -> d1 -> d2 -> d3 -> d4 -> d5
  const chain = [];
  for (let i = 5; i >= 0; i--) {
    const s = new EvidenceStore(`depth_${i}`, navHome, i < 5 ? { parentSessionId: `depth_${i + 1}` } : undefined);
    s.record({ kind: "tool", tool: "read", trust: "tool", payload: `DEPTH_MARKER_${i}_ONLY` });
    chain.push(s);
  }
  t.after(() => { for (const s of chain) s.close(); });
  const d0 = chain[chain.length - 1];
  assert.equal((await d0.search("DEPTH_MARKER_4_ONLY")).hits.length, 1, "depth 4 ancestor must be reachable");
  assert.equal((await d0.search("DEPTH_MARKER_5_ONLY")).hits.length, 0, "depth 5 ancestor must be capped by MAX_ANCESTOR_DEPTH=4");

  // 6c. Cycle guard (A <-> B) + depth cap (>4)
  const cycA = new EvidenceStore("cycle_a", navHome, { parentSessionId: "cycle_b" });
  const cycB = new EvidenceStore("cycle_b", navHome, { parentSessionId: "cycle_a" });
  t.after(() => { cycA.close(); cycB.close(); });
  cycA.record({ kind: "tool", tool: "read", trust: "tool", payload: "CYCLE_A_BODY" });
  cycB.record({ kind: "tool", tool: "read", trust: "tool", payload: "CYCLE_B_BODY" });
  const cycSearch = await cycA.search("CYCLE_B_BODY");
  assert.equal(cycSearch.hits.length, 1, "cycle guard must find B without infinite loop");

  // 6d. Corrupt parent DB is gracefully skipped (never throws!)
  const corruptDir = join(navHome, "frames", "corrupt_parent");
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, "frames.sqlite"), "NOT A REAL SQLITE DATABASE!!!", "utf8");
  const resilientChild = new EvidenceStore("child_of_corrupt", navHome, { parentSessionId: "corrupt_parent" });
  t.after(() => resilientChild.close());
  resilientChild.record({ kind: "tool", tool: "read", trust: "tool", payload: "SELF_SURVIVES_CORRUPT_PARENT" });
  const resSearch = await resilientChild.search("SELF_SURVIVES_CORRUPT_PARENT");
  assert.equal(resSearch.hits.length, 1);

  // 6e. Real T3 child FrameStore receipt resolution in extensions/shell/index.ts
  child.record({
    kind: "tool",
    tool: "edit",
    trust: "tool",
    payload: "[src/worker.ts#AABBCCDD]\nREPLACE MATCH -> 10..15",
  });
  child.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    cmdFamily: "node --test",
    cwd: workDir,
    isError: false,
    failureKeys: [],
    payload: "ℹ tests 5\nℹ pass 5\nℹ fail 0\n",
  });

  const receipt = computeChildFramesHostReceipt(parent, { childSessionId: childId });
  assert.ok(receipt, "computeChildFramesHostReceipt must resolve child frames.sqlite");
  assert.equal(receipt.status, "verified");
  assert.match(receipt.note, /T3 child FrameStore/);
  assert.equal(receipt.testsObserved.passed, 1);
  assert.equal(receipt.testsObserved.failed, 0);
  assert.ok(receipt.mutatedFiles.includes("src/worker.ts"));

  // Also test through shell index.ts tool_result hook for mcp__t3-code__delegate_task
  const handlers = new Map();
  jeitoShell({
    registerTool() {},
    registerEntryRenderer() {},
    on(ev, fn) {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
    },
    appendEntry() {},
  });
  const parentCtx = { cwd: workDir, sessionManager: { getSessionId: () => parentId } };
  for (const fn of handlers.get("tool_result") ?? []) {
    await fn({
      toolCallId: "t3-del-1",
      toolName: "mcp__t3-code__delegate_task",
      content: [{ type: "text", text: "Worker completed task cleanly." }],
      details: { name: "zone-worker", childSessionId: childId },
    }, parentCtx);
  }
  const saMeta = parent.resolve("sa:zone-worker");
  assert.ok(saMeta, "T3 delegate subagent frame must be recorded");
  assert.equal(saMeta.receipt?.status, "verified");
  assert.match(String(saMeta.receipt?.note ?? ""), /T3 child FrameStore/);
});

test("100x-2.7: post-compress epistemic pin block in guidepin fires strictly once after compress, <=1.2 KB, 0 tokens otherwise", async (t) => {
  const navHome = makeTempDir("jeito-100x2-pin-home-");
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  t.after(() => {
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNav;
    rmSync(navHome, { recursive: true, force: true });
  });

  const sessionId = `p100x2_pin_${Date.now()}`;
  const store = new FrameStore(sessionId, navHome);
  t.after(() => store.close());

  store.pin("Ruling: return Promise<number> on prune()", { kind: "ruling" });
  store.pin("Dead end: sync Worker thread caused 40ms overhead", { kind: "dead_end" });
  store.record({ kind: "evidence", explicitId: "ev_precomp1", trust: "tool", payload: { metric: 99 }, label: "benchmark" });
  store.record({ kind: "tool", tool: "web_fetch", explicitId: "web:next", trust: "untrusted_web", payload: "spec body", label: "https://spec.dev" });
  store.record({ kind: "subagent", name: "challenger", trust: "subagent", payload: "adversarial audit" });

  // Build direct pin block and verify byte cap
  const directBlock = buildPostCompressPinBlock({ sessionManager: { getSessionId: () => sessionId } }, { stateHome: navHome });
  assert.ok(directBlock.startsWith('[Post-Compress Frame Recall — frames.search("<term>") queries all pre-compress outputs in <2ms]'));
  assert.ok(Buffer.byteLength(directBlock, "utf8") <= 1200, "pin block must stay <= 1.2 KB");
  assert.match(directBlock, /Ruling: return Promise<number> on prune\(\)/);
  assert.match(directBlock, /Dead end: sync Worker thread/);
  assert.match(directBlock, /ev_precomp1/);
  assert.match(directBlock, /web:1/);
  assert.match(directBlock, /sa:challenger#1/);

  // Wire full guidepin runtime
  const handlers = new Map();
  const appended = [];
  promptRuntime({
    on(ev, fn) { handlers.set(ev, fn); },
    registerEntryRenderer() {},
    registerCommand() {},
    appendEntry(type, data) { appended.push({ type, data }); },
  });

  const branch = [];
  const ctx = {
    cwd: process.cwd(),
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch,
    },
  };
  await handlers.get("session_start")({}, ctx);

  // Turn 1: NO compress yet -> 0 tokens emitted!
  const before = handlers.get("before_agent_start");
  const turn1 = await before({ prompt: "continue step 1" }, ctx);
  assert.equal(turn1, undefined, "ordinary uncompressed turn must emit 0 tokens");

  // Compress tool_result occurs
  handlers.get("tool_result")({
    toolName: "compress",
    isError: false,
    content: [{ type: "text", text: "📦 [ACP] Compressed m00001–m00040" }],
  }, ctx);

  // Turn 2: immediately after compress -> emits <=1.2 KB pin block ONCE!
  const turn2 = await before({ prompt: "continue step 2" }, ctx);
  assert.ok(turn2?.message?.content, "post-compress turn must emit pin block");
  assert.equal(turn2.message.customType, POST_COMPRESS_RECALL_ENTRY_TYPE);
  assert.ok(Buffer.byteLength(turn2.message.content, "utf8") <= 1200);
  assert.match(turn2.message.content, /\[Post-Compress Frame Recall/);
  assert.match(turn2.message.content, /ev_precomp1/);

  // Turn 3: next turn without new compress -> 0 tokens emitted!
  const turn3 = await before({ prompt: "continue step 3" }, ctx);
  assert.equal(turn3, undefined, "turn after post-compress recall must emit 0 tokens");

  // Marker-count trigger: billion-context injects [Compressed conversation section] into branch
  branch.push({ type: "message", message: { role: "assistant", content: "[Compressed conversation section] m00041-m00080" } });
  const turn4 = await before({ prompt: "continue step 4" }, ctx);
  assert.ok(turn4?.message?.content, "increased [Compressed conversation section] marker count must trigger one-shot recall");
  const turn5 = await before({ prompt: "continue step 5" }, ctx);
  assert.equal(turn5, undefined, "must not re-fire when marker count is unchanged");

  // Stress byte cap with 15 verbose pins
  for (let i = 0; i < 15; i++) {
    store.pin(`Verbose ruling #${i}: ${"A".repeat(200)}`, { kind: "ruling" });
  }
  const cappedBlock = buildPostCompressPinBlock(ctx, { stateHome: navHome });
  assert.ok(Buffer.byteLength(cappedBlock, "utf8") <= 1200, `pin block must never exceed 1.2 KB, got ${Buffer.byteLength(cappedBlock, "utf8")}`);
});
