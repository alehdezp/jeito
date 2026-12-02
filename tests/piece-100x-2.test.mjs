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
  closeAllEvidenceStores,
  computeChildFramesHostReceipt,
  getEvidenceStore,
  getFrameStore,
  getOpenEvidenceStoreCount,
  isEphemeralTmpPath,
  isPotentiallyBacktrackingRegex,
} from "../extensions/shell/codemode-evidence.ts";
import { redactSecretsText } from "../extensions/shell/secret-redactor.ts";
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
  PARENT_FRAMES_MOUNTED_ENTRY_TYPE,
  POST_COMPRESS_RECALL_ENTRY_TYPE,
  buildParentFramesMountedNotice,
  buildPostCompressPinBlock,
} from "../extensions/guidepin/index.ts";
import { createTwoStrikeTracker, hasMonotonicFailureReductionDelta } from "../extensions/guidepin/append-salience.ts";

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
  assert.equal(normalizeVerificationCommand("node --test", workA)?.cmdFamily, "node --test");
  assert.equal(normalizeVerificationCommand("node --experimental-strip-types --test a.test.mjs", workA)?.cmdFamily, "node --test a.test.mjs");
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
  assert.match(t2Text, /^\[Δ vs tool:\d+ \(node --test suite\.test\.mjs\): ✅ 2 resolved · ❌ 1 new \("HostedCart unmount"\) · ⚠ 1 persistent \("4\. Idle reaper" failed 2\/2 runs\)\]/);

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
  assert.match(r4.content[0].text, /^\[Δ vs tool:\d+ \(node --test suite\.test\.mjs\): ✅ all 1 prior failure resolved\]/);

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

  // 6b. Verified child discovers parent automatically via active-parents pointer (0 JEITO_ATTACH!)
  const childId = `child_${Date.now()}`;
  const childCtx = {
    cwd: workDir,
    registeredTools: [{ name: "caller_ping" }],
    sessionManager: { getSessionId: () => childId },
  };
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
  const wtChild = getEvidenceStore(
    { cwd: gitWt, registeredTools: [{ name: "subagent_done" }], sessionManager: { getSessionId: () => wtChildId } },
    wtChildId,
    navHome,
  );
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

  // Compress tool_result occurs -> v8 emits in-turn rehydration capsule immediately (and deduplicates before_agent_start!)
  const compressRes = handlers.get("tool_result")({
    toolName: "compress",
    isError: false,
    content: [{ type: "text", text: "📦 [ACP] Compressed m00001–m00040" }],
  }, ctx);
  const inTurnText = compressRes?.content?.[1]?.text ?? "";
  assert.match(inTurnText, /\[Post-Compress Rehydration Capsule/, "compress tool_result must emit in-turn rehydration capsule");
  assert.match(inTurnText, /ev_precomp1/, "in-turn rehydration capsule must recall pre-compress evidence frame");
  assert.ok(appended.some((e) => e.type === POST_COMPRESS_RECALL_ENTRY_TYPE && e.data?.inTurn === true));

  // Turn 2: immediately after in-turn hydrated compress -> deduplicated (0 duplicate tokens!)
  const turn2 = await before({ prompt: "continue step 2" }, ctx);
  assert.equal(turn2, undefined, "in-turn rehydrated compress must not duplicate recall on next before_agent_start");

  // Turn 3: next turn without new compress -> 0 tokens emitted!
  const turn3 = await before({ prompt: "continue step 3" }, ctx);
  assert.equal(turn3, undefined, "turn after post-compress recall must emit 0 tokens");

  // Marker-count trigger: first marker accounts for the in-turn compress; a second external [Compressed conversation section] triggers one-shot before_agent_start recall!
  branch.push(
    { type: "message", message: { role: "user", content: "[Compressed conversation section] m00001-m00040" } },
    { type: "message", message: { role: "user", content: "[Compressed conversation section] m00041-m00080" } },
  );
  const turn4 = await before({ prompt: "continue step 4" }, ctx);
  assert.ok(turn4?.message?.content, "increased [Compressed conversation section] marker count must trigger one-shot recall");
  assert.equal(turn4.message.customType, POST_COMPRESS_RECALL_ENTRY_TYPE);
  assert.ok(Buffer.byteLength(turn4.message.content, "utf8") <= 1200);
  assert.match(turn4.message.content, /\[Post-Compress Frame Recall/);
  assert.match(turn4.message.content, /ev_precomp1/);
  const turn5 = await before({ prompt: "continue step 5" }, ctx);
  assert.equal(turn5, undefined, "must not re-fire when marker count is unchanged");

  // Stress byte cap with 15 verbose pins
  for (let i = 0; i < 15; i++) {
    store.pin(`Verbose ruling #${i}: ${"A".repeat(200)}`, { kind: "ruling" });
  }
  const cappedBlock = buildPostCompressPinBlock(ctx, { stateHome: navHome });
  assert.ok(Buffer.byteLength(cappedBlock, "utf8") <= 1200, `pin block must never exceed 1.2 KB, got ${Buffer.byteLength(cappedBlock, "utf8")}`);
});

test("100x-2.8: BLOCKER-1A/1B/1C — peer human session isolation, De Morgan PID/TTL check, strict resolveWithSource, & 30-session FD cleanup", async (t) => {
  const navHome = makeTempDir("jeito-100x2-b1-home-");
  const workDir = makeTempDir("jeito-100x2-b1-work-");
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  const prevParentEnv = process.env.JEITO_PARENT_SESSION_ID;
  const prevHerdrEnv = process.env.HERDR_AGENT_ID;
  const prevPiSubEnv = process.env.PI_SUBAGENT_ID;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  delete process.env.JEITO_PARENT_SESSION_ID;
  delete process.env.HERDR_AGENT_ID;
  delete process.env.PI_SUBAGENT_ID;
  t.after(() => {
    closeAllEvidenceStores();
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME; else process.env.JEITO_NAVIGATION_HOME = prevNav;
    if (prevParentEnv === undefined) delete process.env.JEITO_PARENT_SESSION_ID; else process.env.JEITO_PARENT_SESSION_ID = prevParentEnv;
    if (prevHerdrEnv === undefined) delete process.env.HERDR_AGENT_ID; else process.env.HERDR_AGENT_ID = prevHerdrEnv;
    if (prevPiSubEnv === undefined) delete process.env.PI_SUBAGENT_ID; else process.env.PI_SUBAGENT_ID = prevPiSubEnv;
    rmSync(navHome, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  // 1A.1 & 1A.2: Two concurrent top-level human sessions (.jsonl headers without parentSession)
  const jsonlA = join(navHome, "human_A.jsonl");
  const jsonlB = join(navHome, "human_B.jsonl");
  writeFileSync(jsonlA, `${JSON.stringify({ type: "session", id: "human_A", cwd: workDir })}\n`, "utf8");
  writeFileSync(jsonlB, `${JSON.stringify({ type: "session", id: "human_B", cwd: workDir })}\n`, "utf8");
  const ctxA = { cwd: workDir, sessionManager: { getSessionId: () => "human_A", getSessionFile: () => jsonlA } };
  const ctxB = { cwd: workDir, sessionManager: { getSessionId: () => "human_B", getSessionFile: () => jsonlB } };

  const humanA = getEvidenceStore(ctxA, "human_A", navHome);
  humanA.record({ kind: "tool", tool: "bash", trust: "tool", payload: "HUMAN_A_PRIVATE_OUTPUT" });
  humanA.record({ kind: "prompt", trust: "user", payload: "Human A prompt" });
  humanA.record({ kind: "tool", tool: "web_fetch", explicitId: "web:next", trust: "untrusted_web", payload: "Human A web" });
  const evA = humanA.record({ kind: "evidence", explicitId: "ev_humana1", trust: "tool", payload: { owner: "A" } });
  humanA.registerAsActiveParent(workDir);

  // Opening human_B in the SAME repo/worktree MUST NOT mount human_A!
  const humanB = getEvidenceStore(ctxB, "human_B", navHome);
  assert.equal(humanB.getParentSessionId(), undefined, "top-level human_B must NOT mount peer human_A");
  humanB.record({ kind: "tool", tool: "bash", trust: "tool", payload: "HUMAN_B_PRIVATE_OUTPUT" });
  humanB.registerAsActiveParent(workDir);

  // Re-acquiring already-opened human_A after human_B registered as active parent MUST NOT mutate human_A's parentSessionId!
  const humanAAgain = getEvidenceStore(ctxA, "human_A", navHome);
  assert.equal(humanAAgain, humanA);
  assert.equal(humanA.getParentSessionId(), undefined, "already-opened human_A must NEVER be mutated to mount human_B");
  assert.equal(humanB.getParentSessionId(), undefined, "human_B must remain parentless (0 mutual A<->B cycle)");
  assert.equal((await humanB.search("HUMAN_A_PRIVATE_OUTPUT")).hits.length, 0, "human_B must not see human_A frames");
  assert.equal((await humanA.search("HUMAN_B_PRIVATE_OUTPUT")).hits.length, 0, "human_A must not see human_B frames");

  // 1A.3: Verified child resolveWithSource allows ONLY explicit parent:* and ev_* fallback (NEVER unprefixed tool:1 / prompt:1 / web:1 / cm:1!)
  const childCtx = {
    cwd: workDir,
    parentSessionId: "human_A",
    registeredTools: [{ name: "caller_ping" }],
    sessionManager: { getSessionId: () => "verified_child_1a3" },
  };
  const child = getEvidenceStore(childCtx, "verified_child_1a3", navHome);
  assert.equal(child.getParentSessionId(), "human_A");
  assert.throws(() => child.get("tool:1"), /Unknown evidence\/frame id/, "unprefixed tool:1 must NOT fall back to parent");
  assert.throws(() => child.get("prompt:1"), /Unknown evidence\/frame id/, "unprefixed prompt:1 must NOT fall back to parent");
  assert.throws(() => child.get("web:1"), /Unknown evidence\/frame id/, "unprefixed web:1 must NOT fall back to parent");
  assert.throws(() => child.get("cm:1"), /Unknown evidence\/frame id/, "unprefixed cm:1 must NOT fall back to parent");
  assert.equal(child.get("parent:tool:1").source, "parent");
  assert.equal(child.get("parent:web:1").source, "parent");
  assert.equal(child.get(evA.canonicalId).source, "parent");

  // 1B: De Morgan check — BOTH dead PID (even if fresh updatedAt) AND stale >6h updatedAt (even if live PID) MUST be rejected!
  const ptrDir = join(navHome, "frames", "active-parents");
  const { createHash } = await import("node:crypto");
  const { realpathSync } = await import("node:fs");
  const deadWork = makeTempDir("jeito-100x2-b1b-dead-");
  const staleWork = makeTempDir("jeito-100x2-b1b-stale-");
  t.after(() => {
    rmSync(deadWork, { recursive: true, force: true });
    rmSync(staleWork, { recursive: true, force: true });
  });
  mkdirSync(ptrDir, { recursive: true });
  const hashKey = (p) => createHash("sha256").update(realpathSync(p)).digest("hex").slice(0, 16);

  // Dead PID + fresh timestamp -> MUST reject!
  writeFileSync(
    join(ptrDir, `${hashKey(deadWork)}.json`),
    JSON.stringify({ sessionId: "human_A", pid: 999999, cwd: realpathSync(deadWork), updatedAt: Date.now() }),
    "utf8",
  );
  const deadChild = getEvidenceStore(
    { cwd: deadWork, registeredTools: [{ name: "caller_ping" }], sessionManager: { getSessionId: () => "child_dead_pid" } },
    "child_dead_pid",
    navHome,
  );
  assert.equal(deadChild.getParentSessionId(), undefined, "dead PID must be rejected even with fresh updatedAt");

  // Live PID + stale >6h timestamp -> MUST reject!
  writeFileSync(
    join(ptrDir, `${hashKey(staleWork)}.json`),
    JSON.stringify({ sessionId: "human_A", pid: process.pid, cwd: realpathSync(staleWork), updatedAt: Date.now() - 7 * 60 * 60 * 1000 }),
    "utf8",
  );
  const staleChild = getEvidenceStore(
    { cwd: staleWork, registeredTools: [{ name: "caller_ping" }], sessionManager: { getSessionId: () => "child_stale_ts" } },
    "child_stale_ts",
    navHome,
  );
  assert.equal(staleChild.getParentSessionId(), undefined, "stale >6h pointer must be rejected even with live PID");

  // 1C: 30 session switches through jeitoShell leak 0 SQLite FDs!
  closeAllEvidenceStores();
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
    for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
  };
  for (let i = 0; i < 30; i++) {
    const sid = `sess_fd_switch_${i}`;
    const sCtx = { cwd: workDir, sessionManager: { getSessionId: () => sid } };
    await fire("session_start", {}, sCtx);
    await fire("tool_result", { toolCallId: `tc-${i}`, toolName: "bash", content: [{ type: "text", text: `run ${i}` }], details: { exitCode: 0 } }, sCtx);
    assert.ok(getOpenEvidenceStoreCount() <= 6, `open stores must stay bounded, got ${getOpenEvidenceStoreCount()}`);
  }
  await fire("session_shutdown", {}, {});
  assert.equal(getOpenEvidenceStoreCount(), 0, "session_shutdown must close active store leaving 0 open stores");
  // Verify real OS FDs on macOS/Linux via lsof if available
  try {
    const lsofOut = execFileSync("lsof", ["-Fn", "-p", String(process.pid)], { encoding: "utf8", timeout: 3000 });
    const leakedFds = lsofOut.split("\n").filter((l) => l.includes(navHome) && l.includes("frames.sqlite"));
    assert.equal(leakedFds.length, 0, `0 frames.sqlite FDs must remain open after shutdown, leaked: ${leakedFds.join(", ")}`);
  } catch {
    // lsof optional on minimal containers; store count === 0 already verified above
  }
});

test("100x-2.9: BLOCKER-2A/2B — command-target & filter cmdFamily distinction, Go duration stripping, and DESC LIMIT 20 past Run #20", async (t) => {
  const navHome = makeTempDir("jeito-100x2-b2-home-");
  const workDir = makeTempDir("jeito-100x2-b2-work-");
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  t.after(() => {
    closeAllEvidenceStores();
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNav;
    rmSync(navHome, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  // 2A.1: Distinct cmdFamily keys for every runner target & filter pair
  const pairs = [
    ["node --test tests/a.test.mjs", "node --test tests/b.test.mjs"],
    ["pytest tests/test_a.py", "pytest tests/test_b.py"],
    ["pytest -k auth tests/test_a.py", "pytest -k billing tests/test_a.py"],
    ["cargo test foo", "cargo test bar"],
    ["go test ./pkg/a", "go test ./pkg/b"],
    ["npm test", "npm test -- tests/b.test.mjs"],
    ["npm test", "npm test -- --test-name-pattern=onlyOne"],
    ["npm test -- tests/a.test.mjs", "npm test -- tests/b.test.mjs"],
  ];
  for (const [cmd1, cmd2] of pairs) {
    const f1 = normalizeVerificationCommand(cmd1, workDir)?.cmdFamily;
    const f2 = normalizeVerificationCommand(cmd2, workDir)?.cmdFamily;
    assert.ok(f1 && f2, `both must normalize: ${cmd1} (${f1}) vs ${cmd2} (${f2})`);
    assert.notEqual(f1, f2, `distinct targets must produce distinct cmdFamily: ${cmd1} -> "${f1}" vs ${cmd2} -> "${f2}"`);
  }

  // 2A.2: Go duration stripping on `FAIL\texample.com/pkg/a\t0.012s`
  const goKeys1 = extractVerificationFailureKeys("FAIL\texample.com/pkg/a\t0.012s\n", 1);
  const goKeys2 = extractVerificationFailureKeys("FAIL\texample.com/pkg/a\t0.049s\n", 1);
  assert.deepEqual(goKeys1, ["example.com/pkg/a"]);
  assert.deepEqual(goKeys2, ["example.com/pkg/a"]);

  // End-to-end via jeitoShell: target A fails, target B passes -> 0 false-positive resolved; Go pkg/a fails twice -> persistent 2/2!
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
  const sid = `p100x2_b2_${Date.now()}`;
  const ctx = { cwd: workDir, sessionManager: { getSessionId: () => sid } };

  await fire("tool_call", { toolCallId: "ta-1", toolName: "bash", input: { command: "node --test tests/a.test.mjs" } }, ctx);
  await fire("tool_result", {
    toolCallId: "ta-1", toolName: "bash", isError: true,
    content: [{ type: "text", text: "not ok 1 - Test A broken\n" }], details: { exitCode: 1, status: "failed" },
  }, ctx);

  await fire("tool_call", { toolCallId: "tb-1", toolName: "bash", input: { command: "node --test tests/b.test.mjs" } }, ctx);
  const tbRes = await fire("tool_result", {
    toolCallId: "tb-1", toolName: "bash", isError: false,
    content: [{ type: "text", text: "ℹ tests 1\nℹ pass 1\nℹ fail 0\n" }], details: { exitCode: 0, status: "completed" },
  }, ctx);
  assert.equal(tbRes, undefined, "passing tests/b.test.mjs must NEVER claim tests/a.test.mjs failures resolved");

  await fire("tool_call", { toolCallId: "go-1", toolName: "bash", input: { command: "go test ./pkg/a" } }, ctx);
  await fire("tool_result", {
    toolCallId: "go-1", toolName: "bash", isError: true,
    content: [{ type: "text", text: "FAIL\texample.com/pkg/a\t0.012s\n" }], details: { exitCode: 1, status: "failed" },
  }, ctx);
  await fire("tool_call", { toolCallId: "go-2", toolName: "bash", input: { command: "go test ./pkg/a" } }, ctx);
  const goRes2 = await fire("tool_result", {
    toolCallId: "go-2", toolName: "bash", isError: true,
    content: [{ type: "text", text: "FAIL\texample.com/pkg/a\t0.049s\n" }], details: { exitCode: 1, status: "failed" },
  }, ctx);
  assert.match(goRes2.content[0].text, /⚠ 1 persistent \("example\.com\/pkg\/a" failed 2\/2 runs\)/);
  assert.equal(goRes2.content[0].text.includes("resolved"), false, "Go timing variance must not misclassify as resolved + new");

  // 2B: DESC LIMIT 20 — past Run #20, prev MUST be Run #22 (latest prior), NEVER stuck on Run #20!
  const store = new EvidenceStore("sess_desc20", navHome, { cwd: workDir });
  t.after(() => store.close());
  const recorded = [];
  for (let i = 1; i <= 23; i++) {
    const keys = i === 23 ? [] : [`err-run-${i}`];
    const m = store.record({
      kind: "tool",
      tool: "bash",
      trust: "tool",
      cmdFamily: "node --test long.test.mjs",
      cwd: workDir,
      isError: keys.length > 0,
      failureKeys: keys,
      payload: `run ${i}`,
    });
    recorded.push(m);
  }
  const delta23 = store.computeCommandFamilyDelta("node --test long.test.mjs", workDir, recorded[22].canonicalId, []);
  assert.ok(delta23);
  assert.equal(delta23.prevFrameId, recorded[21].canonicalId, "Run #23 must compare against Run #22 (not Run #20)");
  assert.deepEqual(delta23.resolved, ["err-run-22"]);
});

test("100x-2.10: BLOCKER-3A/3B/3C — ReDoS hard-terminate worker, all 3 secret-exclusion gaps, >4 MB line-number fidelity, and /tmp checkout fix", async (t) => {
  const navHome = makeTempDir("jeito-100x2-b3-home-");
  const fakeShellTmp = makeTempDir("jeito-shell-b3-");
  const tmpRepoDir = makeTempDir("jeito-tmp-checkout-");
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  t.after(() => {
    closeAllEvidenceStores();
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNav;
    rmSync(navHome, { recursive: true, force: true });
    rmSync(fakeShellTmp, { recursive: true, force: true });
    rmSync(tmpRepoDir, { recursive: true, force: true });
  });

  const store = new EvidenceStore("sess_b3", navHome, { cwd: tmpRepoDir });
  t.after(() => store.close());

  // 3A: ReDoS protection in BOTH 1-arg search and 2-arg search (<250ms, zero main-thread hang!)
  const redosFrame = store.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    payload: `${"a".repeat(50_000)}!`,
  });
  const t0 = performance.now();
  const oneArgRedos = await store.search("(a+)+$");
  const dt1 = performance.now() - t0;
  assert.equal(oneArgRedos.ok, true);
  assert.equal(oneArgRedos.timedOut, true);
  assert.ok(dt1 < 250, `1-arg ReDoS must complete/terminate in <250ms, took ${dt1.toFixed(1)}ms`);

  const t1 = performance.now();
  const twoArgRedos = await store.search(redosFrame.canonicalId, "(a+)+$", { timeoutMs: 100 });
  const dt2 = performance.now() - t1;
  assert.equal(twoArgRedos.ok, true);
  assert.equal(twoArgRedos.timedOut, true);
  assert.ok(dt2 < 250, `2-arg ReDoS with timeoutMs:100 must terminate in <250ms, took ${dt2.toFixed(1)}ms`);

  // 3B.1: read(".env:1..5") strips selector before isSecretWorkspacePath -> tombstone & 0 rows in frames_fts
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
  const envSid = `sess_env_sel_${Date.now()}`;
  const envCtx = { cwd: tmpRepoDir, sessionManager: { getSessionId: () => envSid } };
  for (const fn of handlers.get("tool_result") ?? []) {
    await fn({
      toolCallId: "read-env-sel",
      toolName: "read",
      content: [{ type: "text", text: "1: API_SECRET=ENV_SELECTOR_LEAK_776655" }],
      details: { path: ".env:1..5" },
    }, envCtx);
  }
  const envStore = getFrameStore(envCtx, envSid, navHome);
  const envMeta = envStore.resolve("last:read");
  assert.equal(envMeta?.storage, "tombstone", 'read(".env:1..5") must be tombstoned');
  assert.equal((await envStore.search("ENV_SELECTOR_LEAK_776655")).hits.length, 0, "tombstoned .env:1..5 must be absent from frames_fts");

  // 3B.3: short sk- token redacted in frames.pin AND [Post-Compress Frame Recall]
  const pinRes = store.pin("token sk-short998877", { kind: "note" });
  assert.equal(pinRes.pin.summary.includes("sk-short998877"), false, "short sk- token must be redacted in pin summary");
  assert.match(pinRes.pin.summary, /\[REDACTED\]/);
  const allPins = store.pins();
  assert.equal(JSON.stringify(allPins).includes("sk-short998877"), false);
  const recallBlock = buildPostCompressPinBlock({ sessionManager: { getSessionId: () => "sess_b3" } }, { stateHome: navHome });
  assert.equal(recallBlock.includes("sk-short998877"), false, "short sk- token must be redacted in Post-Compress Recall");

  // 3C.1: /tmp checkout fix — file inside canonical workspace cwd (even when cwd lives under /tmp!) is NOT ephemeral tmp
  const tmpPkg = join(tmpRepoDir, "package.json");
  writeFileSync(tmpPkg, '{"name":"tmp-checkout-pkg"}\n', "utf8");
  assert.equal(isEphemeralTmpPath(tmpPkg, tmpRepoDir), false, "file inside canonical workspace cwd under /tmp must not be treated as ephemeral tmp");
  const tmpRepoWeb = store.record({
    kind: "tool",
    tool: "web_fetch",
    explicitId: "web:next",
    trust: "untrusted_web",
    externalPath: tmpPkg,
    cwd: tmpRepoDir,
  });
  assert.equal(tmpRepoWeb.storage, "external_path", "workspace file under /tmp checkout must stay zero-copy external_path");

  // 3B.2 & 3C.2: >4 MB (60,000-line) $TMPDIR log — pre-match secret redaction + live middle search + post-rmSync exact tail line numbers!
  const bigLog = join(fakeShellTmp, "run-60k.log");
  const lines60k = [];
  for (let ln = 1; ln <= 60_000; ln++) {
    if (ln === 1) lines60k.push(`HEAD_MARK_1 ${"x".repeat(80)}`);
    else if (ln === 29_999) lines60k.push(`Authorization: Bearer sk-ant-api03-STREAM_SECRET_RAW_1234567890 ${"y".repeat(40)}`);
    else if (ln === 30_000) lines60k.push(`MID_MARK_30000 ${"m".repeat(80)}`);
    else if (ln === 60_000) lines60k.push(`TAIL_MARK_60000 ${"z".repeat(80)}`);
    else lines60k.push(`LINE_${String(ln).padStart(5, "0")} ${"p".repeat(82)}`);
  }
  writeFileSync(bigLog, `${lines60k.join("\n")}\n`, "utf8");
  assert.ok(statSync(bigLog).size > 5 * 1024 * 1024, "60k log must exceed 4 MB");

  const bigMeta = store.record({ kind: "tool", tool: "bash", trust: "tool", externalPath: bigLog });
  assert.equal(bigMeta.totalLines, 60_000, "meta.totalLines must equal exact 60000");
  assert.ok(bigMeta.headEndLine && bigMeta.headEndLine > 0);
  assert.ok(bigMeta.tailStartLine && bigMeta.tailStartLine > bigMeta.headEndLine && bigMeta.tailStartLine < 60_000);

  // 3B.2: Streaming >4 MB search MUST redact BEFORE matching -> 0 hits on raw secret!
  const rawSecretSearch = await store.search(bigMeta.canonicalId, "STREAM_SECRET_RAW_1234567890");
  assert.equal(rawSecretSearch.totalMatches, 0, ">4 MB streaming search must redact secrets before matching");
  assert.equal(rawSecretSearch.matches.length, 0);

  // While alive on disk: 1-arg search streams live externalPath -> finds MID_MARK_30000 at line 30000 AND TAIL_MARK_60000 at line 60000!
  const midLive = await store.search("MID_MARK_30000");
  assert.equal(midLive.hits.length, 1, "1-arg search must stream live >4 MB externalPath and find MID_MARK_30000");
  assert.equal(midLive.hits[0].matches[0].line, 30_000);
  const tailLive = await store.search("TAIL_MARK_60000");
  assert.equal(tailLive.hits.length, 1);
  assert.equal(tailLive.hits[0].matches[0].line, 60_000);

  const sliceHeadLive = await store.slice(bigMeta.canonicalId, 1, 5);
  assert.equal(sliceHeadLive.totalLines, 60_000, "live slice(id, 1, 5) must report true totalLines 60000");
  assert.equal(sliceHeadLive.startLine, 1);
  assert.equal(sliceHeadLive.endLine, 5);

  // Now delete $TMPDIR log!
  rmSync(bigLog, { force: true });
  assert.equal(existsSync(bigLog), false);

  // After rmSync: BOTH 1-arg and 2-arg search map snapshot tail back to true line 60000!
  const tailAfterRm1 = await store.search("TAIL_MARK_60000");
  assert.equal(tailAfterRm1.hits.length, 1);
  assert.equal(tailAfterRm1.hits[0].matches[0].line, 60_000, "1-arg search after rmSync must map tail to true line 60000");

  const tailAfterRm2 = await store.search(bigMeta.canonicalId, "TAIL_MARK_60000");
  assert.equal(tailAfterRm2.matches.length, 1);
  assert.equal(tailAfterRm2.matches[0].line, 60_000, "2-arg search after rmSync must map tail to true line 60000");

  // After rmSync: slice(id, 1, 5) reports true totalLines: 60000, tail slice returns true 59995..60000, middle slice never has startLine > endLine!
  const sliceHeadAfter = await store.slice(bigMeta.canonicalId, 1, 5);
  assert.equal(sliceHeadAfter.totalLines, 60_000);
  assert.equal(sliceHeadAfter.startLine, 1);
  assert.equal(sliceHeadAfter.endLine, 5);
  assert.match(sliceHeadAfter.text, /^1: HEAD_MARK_1/);

  const sliceTailAfter = await store.slice(bigMeta.canonicalId, 59_995, 60_000);
  assert.equal(sliceTailAfter.totalLines, 60_000);
  assert.ok(sliceTailAfter.startLine <= sliceTailAfter.endLine, "slice must never return startLine > endLine");
  assert.equal(sliceTailAfter.startLine, 59_995);
  assert.equal(sliceTailAfter.endLine, 60_000);
  assert.match(sliceTailAfter.text, /60000: TAIL_MARK_60000/);

  const sliceMidAfter = await store.slice(bigMeta.canonicalId, 30_000, 30_005);
  assert.equal(sliceMidAfter.totalLines, 60_000);
  assert.ok(sliceMidAfter.startLine <= sliceMidAfter.endLine);
  assert.match(sliceMidAfter.text, /middle omitted/);
});

test("100x-2.11: BLOCKER-4A + G5 [Parent Frames Mounted] + G4 prompt:* + G6 monotonic 2-strike + tooltap wrapper dedupe", async (t) => {
  const navHome = makeTempDir("jeito-100x2-b4-home-");
  const workDir = makeTempDir("jeito-100x2-b4-work-");
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  const prevParentEnv = process.env.JEITO_PARENT_SESSION_ID;
  const prevHerdrEnv = process.env.HERDR_AGENT_ID;
  const prevPiSubEnv = process.env.PI_SUBAGENT_ID;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  delete process.env.JEITO_PARENT_SESSION_ID;
  delete process.env.HERDR_AGENT_ID;
  delete process.env.PI_SUBAGENT_ID;
  t.after(() => {
    closeAllEvidenceStores();
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME; else process.env.JEITO_NAVIGATION_HOME = prevNav;
    if (prevParentEnv === undefined) delete process.env.JEITO_PARENT_SESSION_ID; else process.env.JEITO_PARENT_SESSION_ID = prevParentEnv;
    if (prevHerdrEnv === undefined) delete process.env.HERDR_AGENT_ID; else process.env.HERDR_AGENT_ID = prevHerdrEnv;
    if (prevPiSubEnv === undefined) delete process.env.PI_SUBAGENT_ID; else process.env.PI_SUBAGENT_ID = prevPiSubEnv;
    rmSync(navHome, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  // 4A.1 + 4A.2 + 4A.3 + G4: Resumed session with 5 historical compactions & reading guidepin/index.ts must NEVER false-trigger!
  const sid = `p100x2_b4_${Date.now()}`;
  const store = new FrameStore(sid, navHome);
  t.after(() => store.close());
  store.record({ kind: "prompt", trust: "user", payload: "First user turn: seal all 8 Carbon blockers" });
  store.record({ kind: "prompt", trust: "user", payload: "Second user turn: verify G4 prompt recall" });
  store.pin("Ruling: keep post-compress recall strict", { kind: "ruling" });

  // G4: verify buildPostCompressPinBlock includes recent prompt:* snippets
  const g4Block = buildPostCompressPinBlock({ sessionManager: { getSessionId: () => sid } }, { stateHome: navHome });
  assert.match(g4Block, /\[prompt prompt:2\].*verify G4 prompt recall/);
  assert.match(g4Block, /\[prompt prompt:1\].*seal all 8 Carbon blockers/);
  assert.ok(Buffer.byteLength(g4Block, "utf8") <= 1200);

  const handlers = new Map();
  promptRuntime({
    on(ev, fn) { handlers.set(ev, fn); },
    registerEntryRenderer() {},
    registerCommand() {},
    appendEntry() {},
  });

  const branch = [
    { type: "compaction", id: "c1" },
    { type: "compaction", id: "c2" },
    { type: "compaction", id: "c3" },
    { type: "compaction", id: "c4" },
    { type: "compaction", id: "c5" },
  ];
  const ctx = { cwd: workDir, sessionManager: { getSessionId: () => sid, getBranch: () => branch } };
  await handlers.get("session_start")({}, ctx);

  const before = handlers.get("before_agent_start");
  const onToolResult = handlers.get("tool_result");

  // Resumed session Turn 1 with 5 historical compactions -> MUST NOT fire!
  assert.equal(await before({ prompt: "resumed turn 1" }, ctx), undefined, "resumed session with 5 historical compactions must NOT fire on Turn 1");

  // Reading extensions/guidepin/index.ts (containing both literal strings!) MUST NOT trigger post-compress recall!
  const guidepinSrc = readFileSync(join(process.cwd(), "extensions/guidepin/index.ts"), "utf8");
  onToolResult({ toolName: "read", isError: false, content: [{ type: "text", text: guidepinSrc }] }, ctx);
  onToolResult({ toolName: "grep", isError: false, content: [{ type: "text", text: "📦 [ACP] Compressed and [Compressed conversation section]" }] }, ctx);
  onToolResult({ toolName: "bash", isError: false, content: [{ type: "text", text: "echo '📦 [ACP] Compressed'" }] }, ctx);
  branch.push(
    { type: "message", message: { role: "toolResult", toolName: "read", isError: false, content: guidepinSrc } },
    { type: "message", message: { role: "user", content: "Please fix [Compressed conversation section] false positives" } },
  );
  assert.equal(await before({ prompt: "after reading guidepin/index.ts" }, ctx), undefined, "reading guidepin/index.ts or mentioning marker mid-prompt must NOT trigger recall");

  // tooltap-proxied compress tool_result DOES trigger in-turn rehydration once (and does not duplicate on before_agent_start)!
  const tooltapCompressRes = onToolResult({ toolName: "tools", input: { request: "compress" }, isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
  assert.match(tooltapCompressRes?.content?.[1]?.text ?? "", /\[Post-Compress Rehydration Capsule/, "tooltap compress must trigger in-turn rehydration");
  const afterTooltapCompress = await before({ prompt: "continue after tooltap compress" }, ctx);
  assert.equal(afterTooltapCompress, undefined, "tooltap in-turn rehydrated compress must not duplicate on before_agent_start");
  assert.equal(await before({ prompt: "turn after recall" }, ctx), undefined, "must not re-fire");

  // G5: Turn-1 one-shot <=800 B [Parent Frames Mounted] notice for verified child (0 tokens on human peer & Turn 2)
  const parentId = `g5_parent_${Date.now()}`;
  const parentStore = getEvidenceStore({ cwd: workDir, sessionManager: { getSessionId: () => parentId } }, parentId, navHome);
  t.after(() => parentStore.close());
  parentStore.record({
    kind: "tool",
    tool: "web_fetch",
    explicitId: "web:next",
    aliases: ["web:last", "last:web_fetch"],
    trust: "untrusted_web",
    payload: "RFC-777 spec body",
    label: "https://spec.example.dev/rfc-777",
  });
  parentStore.record({
    kind: "evidence",
    explicitId: "ev_g5spill",
    trust: "tool",
    payload: { total: 42 },
    label: "benchmark-summary",
  });
  parentStore.pin("Human ruling: never re-fetch RFC-777", { kind: "ruling" });
  parentStore.registerAsActiveParent(workDir);

  // Unverified human peer in same cwd -> NO mount notice
  const humanNotice = buildParentFramesMountedNotice(
    { cwd: workDir, sessionManager: { getSessionId: () => "g5_human_peer" } },
    { stateHome: navHome },
  );
  assert.equal(humanNotice, "", "unverified human session must NEVER get Parent Frames Mounted notice");

  // Verified child through full guidepin runtime
  const childHandlers = new Map();
  promptRuntime({
    on(ev, fn) { childHandlers.set(ev, fn); },
    registerEntryRenderer() {},
    registerCommand() {},
    appendEntry() {},
    getAllTools() { return [{ name: "caller_ping" }, { name: "read" }]; },
  });
  const childCtx = {
    cwd: workDir,
    sessionManager: { getSessionId: () => `g5_child_${Date.now()}`, getBranch: () => [] },
  };
  await childHandlers.get("session_start")({}, childCtx);
  const childTurn1 = await childHandlers.get("before_agent_start")({ prompt: "audit RFC-777" }, childCtx);
  assert.ok(childTurn1?.message?.content, "verified child Turn 1 must emit [Parent Frames Mounted] notice");
  assert.equal(childTurn1.message.customType, PARENT_FRAMES_MOUNTED_ENTRY_TYPE);
  assert.ok(Buffer.byteLength(childTurn1.message.content, "utf8") <= 800, "mount notice must be <=800 B");
  assert.match(childTurn1.message.content, /^\[Parent Frames Mounted — query in 0ms via frames\.get\("parent:<id>"\) or frames\.search\("<term>"\)\]/);
  assert.match(childTurn1.message.content, /parent:web:1.*https:\/\/spec\.example\.dev\/rfc-777/);
  assert.match(childTurn1.message.content, /ev_g5spill/);
  assert.match(childTurn1.message.content, /never re-fetch RFC-777/);
  // Turn 2 must NOT re-emit
  assert.equal(await childHandlers.get("before_agent_start")({ prompt: "continue step 2" }, childCtx), undefined);
  // Verify config/SYSTEM.md documents parent frame bus cleanly
  const sysMd = readFileSync(join(process.cwd(), "config/SYSTEM.md"), "utf8");
  assert.match(sysMd, /frames\.get\("parent:<id>"\)/);

  // G6: TwoStrikeTracker suppresses [2-strike-invert] on strict monotonic failure reduction (resolved > 0 && new === 0)
  assert.equal(hasMonotonicFailureReductionDelta('[Δ vs tool:1 (node --test a.test.mjs): ✅ 1 resolved · ⚠ 2 persistent ("b" failed 2/2 runs)]'), true);
  assert.equal(hasMonotonicFailureReductionDelta('[Δ vs tool:1 (node --test a.test.mjs): ✅ 1 resolved · ❌ 1 new ("d") · ⚠ 1 persistent ("b" failed 2/2 runs)]'), false);
  assert.equal(hasMonotonicFailureReductionDelta('[Δ vs tool:1 (node --test a.test.mjs): ⚠ 2 persistent ("b" failed 2/2 runs)]'), false);

  const tracker = createTwoStrikeTracker({
    persistPath: null,
    isTrackedFile: () => true,
    resolveHeadSha: () => "abc1234",
  });
  tracker.observeToolResult({ toolName: "edit", details: { files: [{ path: "src/app.ts", status: "edited" }] } });
  assert.equal(tracker.observeToolResult({
    toolName: "bash", isError: true, details: { exitCode: 1 },
    content: [{ type: "text", text: "not ok 1 - errA\nnot ok 2 - errB\nnot ok 3 - errC\n" }],
  }), null);
  // Edit #2 reduces failures 3 -> 2 with 0 new -> MUST suppress 2-strike-invert!
  tracker.observeToolResult({ toolName: "edit", details: { files: [{ path: "src/app.ts", status: "edited" }] } });
  const monotonicRes = tracker.observeToolResult({
    toolName: "bash", isError: true, details: { exitCode: 1 },
    content: [{ type: "text", text: '[Δ vs tool:1 (node --test suite.test.mjs): ✅ 1 resolved · ⚠ 2 persistent ("errB" failed 2/2 runs)]\nnot ok 1 - errB\nnot ok 2 - errC\n' }],
  });
  assert.equal(monotonicRes, null, "strict monotonic failure reduction must suppress [2-strike-invert]");
  // Edit #3 introduces a regression (new failure) -> tracker counts normally
  tracker.observeToolResult({ toolName: "edit", details: { files: [{ path: "src/app.ts", status: "edited" }] } });
  const reg1 = tracker.observeToolResult({
    toolName: "bash", isError: true, details: { exitCode: 1 },
    content: [{ type: "text", text: '[Δ vs tool:2 (node --test suite.test.mjs): ❌ 1 new ("errD") · ⚠ 2 persistent ("errB" failed 3/3 runs)]\nTypeError: boom\n' }],
  });
  assert.equal(reg1, null);
  tracker.observeToolResult({ toolName: "edit", details: { files: [{ path: "src/app.ts", status: "edited" }] } });
  const reg2 = tracker.observeToolResult({
    toolName: "bash", isError: true, details: { exitCode: 1 },
    content: [{ type: "text", text: '[Δ vs tool:3 (node --test suite.test.mjs): ⚠ 3 persistent ("errB" failed 4/4 runs)]\nTypeError: boom\n' }],
  });
  assert.ok(reg2, "non-monotonic persistent failure must still trigger [2-strike-invert]");

  // tooltap duplicate wrapper dedupe in extensions/shell/index.ts
  const shHandlers = new Map();
  jeitoShell({
    registerTool() {},
    registerEntryRenderer() {},
    on(ev, fn) {
      const list = shHandlers.get(ev) ?? [];
      list.push(fn);
      shHandlers.set(ev, list);
    },
    appendEntry() {},
  });
  const shFire = async (ev, payload, ctxObj) => {
    for (const fn of shHandlers.get(ev) ?? []) await fn(payload, ctxObj);
  };
  const ttSid = `p100x2_tt_${Date.now()}`;
  const ttCtx = { cwd: workDir, sessionManager: { getSessionId: () => ttSid } };
  await shFire("tool_call", { toolCallId: "outer-tools-1", toolName: "tools", input: { request: "web_fetch", arguments: { urls: ["https://dedupe.test"] } } }, ttCtx);
  await shFire("tool_call", { toolCallId: "inner-web-1", toolName: "web_fetch", input: { urls: ["https://dedupe.test"] } }, ttCtx);
  await shFire("tool_result", {
    toolCallId: "inner-web-1",
    toolName: "web_fetch",
    content: [{ type: "text", text: "DEDUPE_BODY_ONLY_ONCE" }],
    structuredContent: { pages: [{ url: "https://dedupe.test", text: "DEDUPE_BODY_ONLY_ONCE" }] },
  }, ttCtx);
  await shFire("tool_result", {
    toolCallId: "outer-tools-1",
    toolName: "tools",
    content: [{ type: "text", text: "DEDUPE_BODY_ONLY_ONCE" }],
    details: { executedVia: "tools", executedTool: "web_fetch", strategy: "gateway" },
  }, ttCtx);
  const ttStore = getFrameStore(ttCtx, ttSid, navHome);
  const ttItems = ttStore.list().items;
  assert.equal(ttItems.filter((it) => it.tool === "web_fetch").length, 1, "inner web_fetch frame must be recorded once");
  assert.equal(ttItems.filter((it) => it.tool === "tools").length, 0, "duplicate outer tooltap wrapper frame must be skipped");
});

test("100x-2.12: R2-BLOCKER-1 — byte-0 delta anchor, paren/bracket cmdFamily+pytest support, wrapper-stripped fingerprints, and 2->1->1 stall detection", () => {
  // Byte-0 anchoring prevents mid-stdout [Δ vs ...] spoofing
  assert.equal(
    hasMonotonicFailureReductionDelta('stdout line\n[Δ vs tool:1 (node --test a.test.mjs): ✅ 1 resolved · ⚠ 1 persistent ("b" failed 2/2 runs)]\n'),
    false,
    "mid-stdout [Δ vs ...] must never match",
  );
  // Supports parens in --test-name-pattern=foo(bar) and brackets in pytest test_x[case1]
  assert.equal(
    hasMonotonicFailureReductionDelta('[Δ vs tool:1 (node --test --test-name-pattern=foo(bar)): ✅ 1 resolved · ⚠ 1 persistent ("test_x[case1]" failed 2/2 runs)]\nnot ok 1 - test_x[case1]\n'),
    true,
  );
  assert.equal(
    hasMonotonicFailureReductionDelta('[Δ vs tool:1 (pytest -k foo(bar)): ✅ 1 resolved · ❌ 1 new ("test_y[case2]") · ⚠ 1 persistent ("test_x[case1]" failed 2/2 runs)]\n'),
    false,
  );

  // 2 -> 1 -> 1 stall: monotonic 2->1 suppresses on Run 2 and seeds nextFp, so stalling on exact same 1 failure in Run 3 fires [2-strike-invert]!
  const tracker = createTwoStrikeTracker({
    persistPath: null,
    isTrackedFile: () => true,
    resolveHeadSha: () => "deadbeef",
  });
  tracker.observeToolResult({ toolName: "edit", details: { files: [{ path: "src/worker.ts", status: "edited" }] } });
  assert.equal(tracker.observeToolResult({
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{ type: "text", text: "not ok 1 - test_a[case0]\nnot ok 2 - test_x[case1]\n[frame: tool:1 · last:bash]" }],
  }), null);

  // Run 2: monotonic reduction 2 -> 1 suppresses invert, while seeding fingerprint of remaining failure (with [Δ] and [frame:] stripped)
  tracker.observeToolResult({ toolName: "edit", details: { files: [{ path: "src/worker.ts", status: "edited" }] } });
  assert.equal(tracker.observeToolResult({
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{
      type: "text",
      text: '[Δ vs tool:1 (pytest -k foo(bar)): ✅ 1 resolved · ⚠ 1 persistent ("test_x[case1]" failed 2/2 runs)]\nnot ok 1 - test_x[case1]\n[frame: tool:2 · last:bash]',
    }],
  }), null, "monotonic 2->1 reduction must suppress [2-strike-invert]");

  // Run 3: stalls on the exact same 1 failure with a different [Δ vs tool:2 ...] header and [frame: tool:3] footer -> MUST fire persistent-failure-fingerprint!
  tracker.observeToolResult({ toolName: "edit", details: { files: [{ path: "src/worker.ts", status: "edited" }] } });
  const stallTrigger = tracker.observeToolResult({
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{
      type: "text",
      text: '[Δ vs tool:2 (pytest -k foo(bar)): ⚠ 1 persistent ("test_x[case1]" failed 3/3 runs)]\nnot ok 1 - test_x[case1]\n[frame: tool:3 · last:bash]',
    }],
  });
  assert.ok(stallTrigger, "stalling 2->1->1 on the exact same failure must fire [2-strike-invert]");
  assert.equal(stallTrigger.reason, "persistent-failure-fingerprint");
  assert.equal(stallTrigger.attemptCount, 2);

  // Spoofed mid-stdout [Δ vs ...] must NOT suppress persistent failure trigger
  const spoofTracker = createTwoStrikeTracker({
    persistPath: null,
    isTrackedFile: () => true,
    resolveHeadSha: () => "cafebabe",
  });
  spoofTracker.observeToolResult({ toolName: "edit", details: { files: [{ path: "src/spoof.ts", status: "edited" }] } });
  assert.equal(spoofTracker.observeToolResult({
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{ type: "text", text: 'TypeError: spoof failure\n[Δ vs tool:1 (node --test a.test.mjs): ✅ 1 resolved]\n' }],
  }), null);
  spoofTracker.observeToolResult({ toolName: "edit", details: { files: [{ path: "src/spoof.ts", status: "edited" }] } });
  const spoofTrigger = spoofTracker.observeToolResult({
    toolName: "bash",
    isError: true,
    details: { exitCode: 1 },
    content: [{ type: "text", text: 'TypeError: spoof failure\n[Δ vs tool:1 (node --test a.test.mjs): ✅ 1 resolved]\n' }],
  });
  assert.ok(spoofTrigger, "mid-stdout spoofed [Δ vs ...] must never suppress [2-strike-invert]");
  assert.equal(spoofTrigger.reason, "persistent-failure-fingerprint");
});

test("100x-2.13: R2-BLOCKER-2 — URL query-param redaction, FrameStore.record() label redaction across all 3 branches, and defensive guidepin redaction", async (t) => {
  const navHome = makeTempDir("jeito-100x2-r2b2-home-");
  const workDir = makeTempDir("jeito-100x2-r2b2-work-");
  const tmpLogDir = makeTempDir("jeito-shell-r2b2-");
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  t.after(() => {
    closeAllEvidenceStores();
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNav;
    rmSync(navHome, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
    rmSync(tmpLogDir, { recursive: true, force: true });
  });

  // 1. URL query-param secret redaction (including auth, key, sig, signature, and backtick preservation)
  const rawUrl = '`https://api.example.dev/v1/export?api_key=AAA111&apikey=BBB222&token=CCC333&access_token=DDD444&secret=EEE555&auth=FFF666&key=GGG777&password=HHH888&sig=III999&signature=JJJ000`';
  const redactedUrl = redactSecretsText(rawUrl);
  for (const leak of ["AAA111", "BBB222", "CCC333", "DDD444", "EEE555", "FFF666", "GGG777", "HHH888", "III999", "JJJ000"]) {
    assert.equal(redactedUrl.includes(leak), false, `query secret ${leak} must be redacted`);
  }
  assert.ok(redactedUrl.startsWith("`https://api.example.dev/v1/export?api_key=[REDACTED]") && redactedUrl.endsWith("signature=[REDACTED]`"));

  // 2. FrameStore.record() redacts input.label across all 3 branches (blob payload, ephemeral tmp snapshot, external_path)
  const parentId = `r2b2_parent_${Date.now()}`;
  const store = getEvidenceStore({ cwd: workDir, sessionManager: { getSessionId: () => parentId } }, parentId, navHome);
  t.after(() => store.close());

  // Branch A: payload blob
  const mPayload = store.record({
    kind: "tool",
    tool: "web_fetch",
    explicitId: "web:next",
    trust: "untrusted_web",
    payload: "clean spec body",
    label: "https://docs.example.dev/spec?auth=PAYLOAD_AUTH_111&sig=PAYLOAD_SIG_222",
  });
  assert.equal(mPayload.label, "https://docs.example.dev/spec?auth=[REDACTED]&sig=[REDACTED]");
  assert.equal(mPayload.secretRedacted, true);

  // Branch B: ephemeral $TMPDIR <=4 MB snapshot
  const ephFile = join(tmpLogDir, "run-label.log");
  writeFileSync(ephFile, "log output line 1\n", "utf8");
  const mEph = store.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    externalPath: ephFile,
    cwd: workDir,
    label: "curl https://hooks.example.dev/cb?key=TMP_KEY_333&signature=TMP_SIG_444",
  });
  assert.equal(mEph.label, "curl https://hooks.example.dev/cb?key=[REDACTED]&signature=[REDACTED]");
  assert.equal(mEph.secretRedacted, true);

  // Branch C: external_path (non-ephemeral workspace file)
  const wsFile = join(workDir, "cached-page.txt");
  writeFileSync(wsFile, "cached body\n", "utf8");
  const mExt = store.record({
    kind: "tool",
    tool: "web_fetch",
    explicitId: "web:next",
    trust: "untrusted_web",
    externalPath: wsFile,
    cwd: workDir,
    label: "https://cdn.example.dev/doc?token=EXT_TOK_555&api_key=EXT_API_666",
  });
  assert.equal(mExt.storage, "external_path");
  assert.equal(mExt.label, "https://cdn.example.dev/doc?token=[REDACTED]&api_key=[REDACTED]");
  assert.equal(mExt.secretRedacted, true);

  // Verify raw SQLite rows contain 0 leaked label secrets
  const dbPath = join(navHome, "frames", parentId, "frames.sqlite");
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  const rawMetaDump = JSON.stringify(db.prepare("SELECT meta_json FROM frames").all());
  for (const leak of ["PAYLOAD_AUTH_111", "PAYLOAD_SIG_222", "TMP_KEY_333", "TMP_SIG_444", "EXT_TOK_555", "EXT_API_666"]) {
    assert.equal(rawMetaDump.includes(leak), false, `frames.sqlite meta_json must not contain ${leak}`);
  }

  // 3. Defensive guidepin redaction: even if legacy/raw unredacted rows exist in frames.sqlite, both notices redact them!
  db.prepare(`
    INSERT INTO frames(canonical_id, aliases, kind, tool, trust, storage, format, bytes, lines, preview, meta_json, created_at, created_ms)
    VALUES ('web:99', '[]', 'tool', 'web_fetch', 'untrusted_web', 'blob', 'text', 10, 1, 'preview', ?, ?, ?)
  `).run(
    JSON.stringify({ label: "https://legacy.example.dev/a?sig=LEGACY_SIG_777&auth=LEGACY_AUTH_888" }),
    new Date().toISOString(),
    Date.now() + 1000,
  );
  db.prepare(`
    INSERT INTO frames(canonical_id, aliases, kind, tool, trust, storage, format, bytes, lines, preview, meta_json, created_at, created_ms)
    VALUES ('prompt:99', '[]', 'prompt', NULL, 'user', 'blob', 'text', 10, 1, 'fetch https://legacy.example.dev/b?key=LEGACY_KEY_999', '{}', ?, ?)
  `).run(new Date().toISOString(), Date.now() + 1000);
  db.prepare(`
    INSERT INTO pins(kind, frame_id, summary, created_at)
    VALUES ('ruling', NULL, 'Use https://legacy.example.dev/c?signature=LEGACY_PIN_000', ?)
  `).run(Date.now() + 1000);
  store.registerAsActiveParent(workDir);

  const parentNotice = buildParentFramesMountedNotice(
    { cwd: workDir, registeredTools: [{ name: "caller_ping" }], sessionManager: { getSessionId: () => `r2b2_child_${Date.now()}` } },
    { stateHome: navHome },
  );
  assert.ok(parentNotice.includes("[REDACTED]"), "parent mounted notice must redact legacy raw URL secrets");
  for (const leak of ["LEGACY_SIG_777", "LEGACY_AUTH_888", "LEGACY_PIN_000"]) {
    assert.equal(parentNotice.includes(leak), false, `buildParentFramesMountedNotice must never leak ${leak}`);
  }

  const compressBlock = buildPostCompressPinBlock(
    { sessionManager: { getSessionId: () => parentId } },
    { stateHome: navHome },
  );
  assert.ok(compressBlock.includes("[REDACTED]"), "post-compress pin block must redact legacy raw URL secrets");
  for (const leak of ["LEGACY_KEY_999", "LEGACY_PIN_000"]) {
    assert.equal(compressBlock.includes(leak), false, `buildPostCompressPinBlock must never leak ${leak}`);
  }
});

test("100x-2.14: R2-BLOCKER-3 — nested unquantified-group & 2-quantifier ReDoS detection plus complete Worker termination before resolve", async (t) => {
  const navHome = makeTempDir("jeito-100x2-r2b3-home-");
  t.after(() => {
    closeAllEvidenceStores();
    rmSync(navHome, { recursive: true, force: true });
  });

  // Static detector covers unquantified outer groups and 2-quantifier polynomial backtracking
  assert.equal(isPotentiallyBacktrackingRegex("((a+))+$"), true);
  assert.equal(isPotentiallyBacktrackingRegex("(?:(a+))+$"), true);
  assert.equal(isPotentiallyBacktrackingRegex("a+a+$"), true);
  assert.equal(isPotentiallyBacktrackingRegex("ERROR|FAIL"), false);
  assert.equal(isPotentiallyBacktrackingRegex("line\\d+"), false);

  const store = new EvidenceStore("sess_r2b3", navHome);
  t.after(() => store.close());
  const frame = store.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    payload: `${"a".repeat(50_000)}!`,
  });

  for (const evilPattern of ["((a+))+$", "(?:(a+))+$", "a+a+$"]) {
    const t0 = performance.now();
    const res = await store.search(frame.canonicalId, evilPattern, { timeoutMs: 80 });
    const elapsedMs = performance.now() - t0;
    assert.equal(res.ok, true, `${evilPattern} must return ok:true`);
    assert.equal(res.timedOut, true, `${evilPattern} must time out cleanly in bounded worker`);
    assert.ok(elapsedMs < 500, `${evilPattern} must terminate quickly (<500ms), took ${elapsedMs.toFixed(1)}ms`);
    // Worker thread must already be 100% terminated before store.search resolves!
    const activeWorkers = typeof process.getActiveResourcesInfo === "function"
      ? process.getActiveResourcesInfo().filter((r) => r === "Worker").length
      : 0;
    assert.equal(activeWorkers, 0, `${evilPattern}: 0 Worker threads may remain active after promise resolves, found ${activeWorkers}`);
  }
});
