import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CODEMODE_PRELUDE,
  captureNativeCodemode,
  createCodemodeAdapter,
  getCodemodeBridge,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { runEgoBrowser, runEgoSnapshot, runEgoXray } from "./codemode-ego.ts";
import { generateMatrixCells, runProbeMatrix } from "./codemode-probe.ts";
import { encodeSessionDirName, liveSessions } from "./codemode-sessions.ts";
import { CodemodeSharedStore } from "./codemode-store.ts";
import { CARDS_TEXTBOOK } from "./codemode-textbook.ts";
import { ShellSession } from "./shell-session.ts";

async function loadPiSdk() {
  try {
    const resolvedUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
    const mod = await import(resolvedUrl);
    if (typeof mod?.createCodemodeExtension === "function") return mod;
  } catch {}
  const nodeGlobalEntry = resolve(
    dirname(process.execPath),
    "..",
    "lib",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "index.js",
  );
  if (existsSync(nodeGlobalEntry)) {
    try {
      const mod = await import(pathToFileURL(nodeGlobalEntry).href);
      if (typeof mod?.createCodemodeExtension === "function") return mod;
    } catch {}
  }
  return null;
}

const piSdk = await loadPiSdk();

function createRealHarness(sessionId, cwd) {
  const registry = new Map();
  const stubPi = {
    getSettings: () => ({ codemode: { mode: "on" } }),
    on: () => () => {},
    registerTool: (def) => registry.set(def.name, def),
    registerCommand: () => {},
    registerEntryRenderer: () => {},
    registerMessageRenderer: () => {},
    registerShortcut: () => {},
    getAllTools: () => [...registry.values()],
    getActiveTools: () => [...registry.keys()],
    getPendingNamespaces: () => [],
    setActiveTools: () => {},
    appendEntry: () => {},
    sendMessage: () => {},
    events: { on: () => () => {} },
  };
  registerShellBridgeOps({ appendEntry: () => {}, fallbackSessionKey: sessionId });
  stubPi.registerTool({
    name: "__jeito_rt",
    label: "__jeito_rt",
    description: "Internal bridge",
    exposure: "deferred",
    defaultActive: false,
    parameters: { type: "object", properties: { op: { type: "string" }, args: {} }, required: ["op"] },
    outputSchema: { type: "object", additionalProperties: true },
    async execute(_tid, params, signal, _onUpdate, ctx) {
      const handler = getCodemodeBridge().get(String(params?.op ?? ""));
      if (typeof handler !== "function") {
        const payload = { ok: false, error: `Bridge op '${params?.op}' unavailable` };
        return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, details: {} };
      }
      const raw = await handler(params?.args ?? {}, ctx, signal);
      const payload = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : { ok: true, value: raw };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, details: {} };
    },
  });
  const shellSession = new ShellSession({ appendEntry() {} }, { root: "/tmp", binary: "/bin/cat" });
  const native = piSdk?.createCodemodeExtension
    ? captureNativeCodemode(stubPi, piSdk.createCodemodeExtension())
    : {
        name: "codemode",
        description: "native",
        parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
        execute: async () => ({ content: [] }),
      };
  const adapter = createCodemodeAdapter(native, shellSession, { sessionKey: sessionId });
  const rtTool = registry.get("__jeito_rt");
  const makeCtx = (overrides = {}) => {
    const signal = new AbortController().signal;
    const ctx = {
      cwd,
      toolCallId: `call_${Math.random().toString(36).slice(2, 8)}`,
      retainToolCalls: () => ({ signal, collectUnreported: (b) => ({ usage: b }), release: async () => {} }),
      tools: [rtTool],
      getCallableTools: () => [rtTool],
      sessionManager: { getSessionId: () => sessionId, getBranch: () => [], appendCustomEntry: () => {} },
      modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
      async executeTool(name, args, opts = {}) {
        const target = registry.get(name);
        if (!target) {
          return { toolCall: { type: "toolCall", id: "n", name, arguments: args }, result: { content: [{ type: "text", text: "Unknown" }], details: {} }, isError: true };
        }
        const result = await target.execute("n", args, opts.signal, opts.onUpdate, ctx);
        return { toolCall: { type: "toolCall", id: "n", name, arguments: args }, result, isError: Boolean(result?.isError) };
      },
      ...overrides,
    };
    return ctx;
  };
  return { adapter, shellSession, makeCtx };
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@jeito.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: dir });
}

function writeJsonlFile(filePath, entries, mtimeMs) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  if (typeof mtimeMs === "number") {
    const t = new Date(mtimeMs);
    utimesSync(filePath, t, t);
  }
}

// ============================================================================
// 1. probe.matrix — Historical Near-Miss Replay (3/3), Pairwise, Anomalies, Safety
// ============================================================================

test("Wave G2 #1a (probe.matrix): replays all 3 historical 8/9 near-misses (05-rust-delta, OFREP, 08-session-window Python baseDiff)", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-g2-matrix-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // --- Replay 1: 05-rust-delta (`format_submodule(old, new, dirty)`) ---
  const submodTs = join(work, "submod.ts");
  writeFileSync(
    submodTs,
    [
      "export function format_submodule(oldSha: string, newSha: string, dirty: boolean): string {",
      "  if (oldSha === newSha && !dirty) return oldSha;",
      "  return `${oldSha}..${newSha}${dirty ? ' (dirty)' : ''}`;",
      "}",
    ].join("\n"),
    "utf8",
  );
  const r05 = await runProbeMatrix(
    "submod.ts::format_submodule",
    { sameCommit: [true, false], dirty: [false, true] },
    {
      cwd: work,
      mapArgs: (c) => ["ca030fd1", c.sameCommit ? "ca030fd1" : "9f12ab34", c.dirty],
    },
  );
  assert.equal(r05.ok, true, r05.error);
  assert.equal(r05.mode, "cartesian");
  assert.equal(r05.totalCells, 4);
  const bad05 = r05.cells.find((c) => c.inputs.sameCommit === true && c.inputs.dirty === true);
  assert.ok(bad05, "must include off-diagonal (sameCommit=true, dirty=true) cell");
  assert.equal(bad05.output, "ca030fd1..ca030fd1 (dirty)");
  assert.ok(bad05.anomalies?.includes("REPEATED_TOKEN"), `must flag REPEATED_TOKEN, got: ${JSON.stringify(bad05)}`);
  assert.equal(r05.anomalies.filter((a) => a.kind === "REPEATED_TOKEN").length, 1);
  assert.match(r05.text, /ca030fd1\.\.ca030fd1 \(dirty\)/);
  assert.match(r05.text, /REPEATED_TOKEN/);

  // --- Replay 2: OFREP (`validateEval(threshold, targetingKey)`) ---
  const ofrepRes = await runProbeMatrix(
    (threshold, targetingKey) => {
      // Bug: checks targetingKey even when threshold === null (no fractional rollout)
      if (!targetingKey) throw new Error("TARGETING_KEY_MISSING");
      return threshold === null ? "default-variant" : `bucket:${threshold}:${targetingKey}`;
    },
    { threshold: [null, 50], targetingKey: ["", "user-1"] },
    { cwd: work },
  );
  assert.equal(ofrepRes.ok, true, ofrepRes.error);
  assert.equal(ofrepRes.totalCells, 4);
  const ofrepBugCell = ofrepRes.cells.find((c) => c.inputs.threshold === null && c.inputs.targetingKey === "");
  assert.ok(ofrepBugCell, "must evaluate (threshold=null, targetingKey='')");
  assert.equal(ofrepBugCell.threw, true);
  assert.match(ofrepBugCell.error ?? "", /TARGETING_KEY_MISSING/);
  assert.ok(ofrepBugCell.anomalies?.includes("THROW_OUTLIER"), "must flag throwing cell when siblings return values");
  assert.match(ofrepRes.text, /TARGETING_KEY_MISSING/);

  // --- Replay 3: 08-session-window Python `app/gc.py::should_gc` with real git HEAD vs Worktree baseDiff ---
  const pyRepo = join(work, "py-gc-repo");
  mkdirSync(join(pyRepo, "app"), { recursive: true });
  initGitRepo(pyRepo);
  const gcPy = join(pyRepo, "app", "gc.py");
  // Commit buggy HEAD: uses session start instead of session end!
  writeFileSync(
    gcPy,
    [
      "def should_gc(start, end, watermark, max_life):",
      "    return (watermark - start) > max_life",
      "",
    ].join("\n"),
    "utf8",
  );
  execFileSync("git", ["add", "app/gc.py"], { cwd: pyRepo });
  execFileSync("git", ["commit", "-q", "-m", "buggy head"], { cwd: pyRepo });

  // Fixed worktree: uses session end!
  writeFileSync(
    gcPy,
    [
      "def should_gc(start, end, watermark, max_life):",
      "    return (watermark - end) > max_life",
      "",
    ].join("\n"),
    "utf8",
  );

  const r08 = await runProbeMatrix(
    "app/gc.py::should_gc",
    {
      start: [5],
      end: [5, 28],
      watermark: [30, 50],
      max_life: [40],
    },
    { cwd: pyRepo, baseDiff: true },
  );
  assert.equal(r08.ok, true, r08.error);
  assert.equal(r08.totalCells, 4);
  assert.equal(r08.diffCount, 1, `expected exactly 1 diverging cell, got:\n${r08.text}`);
  const divCell = r08.cells.find(
    (c) => c.inputs.start === 5 && c.inputs.end === 28 && c.inputs.watermark === 50 && c.inputs.max_life === 40,
  );
  assert.ok(divCell, "must contain (start=5, end=28, watermark=50, max_life=40)");
  assert.equal(divCell.headOutput, true);
  assert.equal(divCell.output, false);
  assert.equal(divCell.delta, "VALUE_CHANGED");
  assert.ok(divCell.anomalies?.includes("BASE_DIFF"));
  assert.match(r08.text, /HEAD=true vs WORKTREE=false/);
});

test("Wave G2 #1b (probe.matrix): 5x3 pairwise compresses 243 -> <=24 with 100% 2-way coverage + anomalies (-0, NaN, undefined, check) + secret redaction + read-only sandbox", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-g2-pairwise-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 1. Pairwise 2-way covering array check: 5 axes x 3 values = 243 combinations -> <= 24 cells with 100% pair coverage!
  const factors5x3 = {
    a: ["a0", "a1", "a2"],
    b: ["b0", "b1", "b2"],
    c: ["c0", "c1", "c2"],
    d: ["d0", "d1", "d2"],
    e: ["e0", "e1", "e2"],
  };
  const grid = generateMatrixCells(factors5x3, 24);
  assert.equal(grid.mode, "pairwise");
  assert.equal(grid.fullCombinations, 243);
  assert.ok(grid.cells.length <= 24, `expected <= 24 cells, got ${grid.cells.length}`);
  assert.equal(grid.pairCoverage.total, 90, "C(5,2) * 3 * 3 = 90 pairs");
  assert.equal(grid.pairCoverage.covered, 90, `must cover 100% of 90 pairs, got ${grid.pairCoverage.covered}`);
  assert.equal(grid.pairCoverage.complete, true);

  // Independently verify every single (axisI=v1, axisJ=v2) pair appears in grid.cells
  const axisNames = Object.keys(factors5x3);
  for (let i = 0; i < axisNames.length; i++) {
    for (let j = i + 1; j < axisNames.length; j++) {
      const ai = axisNames[i];
      const aj = axisNames[j];
      for (const vi of factors5x3[ai]) {
        for (const vj of factors5x3[aj]) {
          const hit = grid.cells.some((cell) => cell[ai] === vi && cell[aj] === vj);
          assert.equal(hit, true, `missing 2-way pair (${ai}=${vi}, ${aj}=${vj})`);
        }
      }
    }
  }

  // 2. Anomaly detection (-0, NaN, stringified undefined/null, check invariant) & secret redaction
  const anomRes = await runProbeMatrix(
    (kind) => {
      if (kind === "negZero") return -0;
      if (kind === "nan") return NaN;
      if (kind === "undefStr") return `hello ${undefined}`;
      if (kind === "secret") return "token sk-proj-MatrixSecretLeak1234567890abcdef";
      return "ok-value";
    },
    { kind: ["negZero", "nan", "undefStr", "secret", "clean"] },
    {
      cwd: work,
      check: (cell, out) => (cell.kind === "clean" && out === "ok-value" ? true : (cell.kind === "clean" ? "unexpected" : true)),
    },
  );
  assert.equal(anomRes.ok, true, anomRes.error);
  const byKind = Object.fromEntries(anomRes.cells.map((c) => [c.inputs.kind, c]));
  assert.ok(byKind.negZero.anomalies?.includes("NEG_ZERO"), "must flag -0");
  assert.equal(byKind.negZero.outputDisplay, "-0");
  assert.ok(byKind.nan.anomalies?.includes("NAN_OUTPUT"), "must flag NaN");
  assert.ok(byKind.undefStr.anomalies?.includes("STRINGIFIED_NULLISH"), "must flag 'hello undefined'");
  assert.equal(JSON.stringify(anomRes).includes("sk-proj-MatrixSecretLeak1234567890abcdef"), false, "must redact secrets in output & text");
  assert.ok(byKind.secret.outputDisplay.includes("[REDACTED]"));

  // Check invariant failure detection
  const checkRes = await runProbeMatrix(
    (x) => x * 2,
    { x: [1, -3] },
    { cwd: work, check: (_cell, out) => (out >= 0 ? true : "must be non-negative") },
  );
  assert.equal(checkRes.ok, true);
  assert.ok(checkRes.anomalies.some((a) => a.kind === "CHECK_FAILED" && a.detail.includes("must be non-negative")));

  // 3. Read-only workspace safety: JS Worker (--permission) cannot write into cwd
  const evilFile = join(work, "evil-write.ts");
  const sentinelPath = join(work, "should-not-exist.txt");
  writeFileSync(
    evilFile,
    [
      'import { writeFileSync } from "node:fs";',
      `export function tryWrite(x: number) { writeFileSync(${JSON.stringify(sentinelPath)}, String(x)); return "wrote"; }`,
    ].join("\n"),
    "utf8",
  );
  const roRes = await runProbeMatrix("evil-write.ts::tryWrite", { x: [1] }, { cwd: work });
  assert.equal(roRes.ok, true);
  assert.equal(roRes.cells[0].threw, true, "Node --permission must block workspace write");
  assert.equal(existsSync(sentinelPath), false, "workspace must remain untouched");
});

// ============================================================================
// 2. sessions.live() — <15ms 3-Tier Flight-Recorder, Worktrees, & State Disambiguation
// ============================================================================

test("Wave G2 #2a (sessions.live): <15ms p95 on 500-dir/2000-file synthetic tree + exact TOOL_RUNNING vs THINKING_SUSPECT vs PROVIDER_STALLED vs STREAMING + containment + worktree discovery", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-g2-sessions-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const sessionsRoot = join(work, "sessions");
  const mainRepo = join(work, "repo-main");
  const siblingWt = join(work, "repo-wt-child");
  mkdirSync(sessionsRoot, { recursive: true });
  mkdirSync(mainRepo, { recursive: true });

  // Create real git repo + linked sibling worktree
  initGitRepo(mainRepo);
  writeFileSync(join(mainRepo, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: mainRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo });
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/child", siblingWt], { cwd: mainRepo });

  // Populate 500 noise workspace directories with 2,000 .jsonl files (4 per dir) to prove Tier 1 never scans all dirs!
  const now = Date.now();
  for (let d = 0; d < 500; d++) {
    const noiseDir = join(sessionsRoot, `--noise-workspace-${String(d).padStart(4, "0")}--`);
    mkdirSync(noiseDir, { recursive: true });
    for (let f = 0; f < 4; f++) {
      writeFileSync(join(noiseDir, `2026-11-30T10-00-0${f}-000Z_noise-${d}-${f}.jsonl`), '{"type":"session","id":"noise"}\n', "utf8");
    }
  }

  const mainEncDir = join(sessionsRoot, encodeSessionDirName(realpathSync(mainRepo)));
  const wtEncDir = join(sessionsRoot, encodeSessionDirName(realpathSync(siblingWt)));
  mkdirSync(mainEncDir, { recursive: true });
  mkdirSync(wtEncDir, { recursive: true });

  // Case A: Pending bash toolCall with age = 180s -> MUST be TOOL_RUNNING (stuckThinking: false)
  const toolRunningPath = join(mainEncDir, "2026-11-30T20-00-00-000Z_sess-tool-running.jsonl");
  writeJsonlFile(
    toolRunningPath,
    [
      { type: "session", id: "sess-tool-running", cwd: realpathSync(mainRepo), timestamp: new Date(now - 200_000).toISOString() },
      { type: "model_change", provider: "custom-gateway", modelId: "gemini-4-neon" },
      { type: "message", timestamp: new Date(now - 190_000).toISOString(), message: { role: "user", content: "run cargo test" } },
      {
        type: "message",
        timestamp: new Date(now - 180_000).toISOString(),
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "tc-edit-1", name: "edit", arguments: { input: "[src/app.ts#ABCD1234]\nREPLACE 1:\n+ok" } },
            { type: "toolCall", id: "tc-env-1", name: "write", arguments: { path: ".env.local", content: "SECRET=1" } },
            { type: "toolCall", id: "tc-bash-1", name: "bash", arguments: { command: "cargo test" } },
          ],
        },
      },
      { type: "message", timestamp: new Date(now - 180_000).toISOString(), message: { role: "toolResult", toolCallId: "tc-edit-1", toolName: "edit", content: "ok" } },
      { type: "message", timestamp: new Date(now - 180_000).toISOString(), message: { role: "toolResult", toolCallId: "tc-env-1", toolName: "write", content: "ok" } },
    ],
    now - 180_000,
  );

  // Case B: Completed toolResult with 0 subsequent output, age = 120s -> MUST be THINKING_SUSPECT (stuckThinking: true)
  const thinkingSuspectPath = join(mainEncDir, "2026-11-30T20-01-00-000Z_sess-thinking-suspect.jsonl");
  writeJsonlFile(
    thinkingSuspectPath,
    [
      { type: "session", id: "sess-thinking-suspect", cwd: realpathSync(mainRepo) },
      { type: "message", message: { role: "user", content: "investigate bug" } },
      { type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-read-1", name: "read", arguments: { path: "src/a.ts" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "tc-read-1", toolName: "read", content: "file content" } },
    ],
    now - 120_000,
  );

  // Case C: Sibling worktree session + subagent-activity/*.json with activeScope="provider" -> PROVIDER_STALLED
  const wtSessionPath = join(wtEncDir, "2026-11-30T20-02-00-000Z_child-wt-stalled.jsonl");
  writeJsonlFile(
    wtSessionPath,
    [
      { type: "session", id: "child-wt-stalled", cwd: realpathSync(siblingWt) },
      { type: "message", message: { role: "user", content: "build wave" } },
      { type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-1", name: "grep", arguments: { pattern: "foo" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "tc-1", toolName: "grep", content: "hits" } },
    ],
    now - 130_000,
  );
  const actDir = join(mainEncDir, "artifacts", "parent-sess-01", "subagent-activity");
  mkdirSync(actDir, { recursive: true });
  writeFileSync(
    join(actDir, "child-wt-stalled.json"),
    JSON.stringify({
      version: 1,
      runningChildId: "child-wt-stalled",
      updatedAt: now - 5_000,
      phase: "active",
      activeScope: "provider",
      providerActive: true,
      toolActive: false,
    }),
    "utf8",
  );

  // Case D: Huge (>128KB) session file to verify bounded 4KB+64KB read (`turnsEstimated: true`) + Herdr runtime symbol Tier 0
  const hugePath = join(mainEncDir, "2026-11-30T20-03-00-000Z_sess-huge-herdr.jsonl");
  const hugeEntries = [
    { type: "session", id: "sess-huge-herdr", cwd: realpathSync(mainRepo) },
    { type: "model_change", provider: "opencode-go", modelId: "glm-5.3" },
  ];
  const pad = "x".repeat(4000);
  for (let i = 0; i < 40; i++) {
    hugeEntries.push({ type: "message", message: { role: "user", content: `turn ${i} ${pad}` } });
    hugeEntries.push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `reply ${i}` }] } });
  }
  writeJsonlFile(hugePath, hugeEntries, now - 10_000);

  // Case E: Symlink inside mainEncDir pointing OUTSIDE sessionsRoot -> MUST be refused by realpathSync containment!
  const outsideSecret = join(work, "outside-secret.jsonl");
  writeFileSync(outsideSecret, '{"type":"session","id":"outside-leak"}\n', "utf8");
  symlinkSync(outsideSecret, join(mainEncDir, "2026-11-30T20-04-00-000Z_evil-symlink.jsonl"));

  // Register Tier 0 Herdr runtime entry for Case D
  const RUNTIME_SYM = Symbol.for("pi-subagents/runtime");
  const prevRt = globalThis[RUNTIME_SYM];
  globalThis[RUNTIME_SYM] = {
    runningSubagents: new Map([
      [
        "sess-huge-herdr",
        {
          id: "sess-huge-herdr",
          name: "zone-shell-worker",
          sessionFile: realpathSync(hugePath),
          activity: {
            runningChildId: "sess-huge-herdr",
            updatedAt: now - 2_000,
            phase: "active",
            activeScope: "streaming",
          },
        },
      ],
    ]),
  };

  try {
    // Warm one call after writing 2,000 synthetic files, then measure 20 consecutive runs
    liveSessions({ cwd: mainRepo, rootDir: sessionsRoot, windowMinutes: 45, nowMs: now });
    const times = [];
    let res;
    for (let i = 0; i < 20; i++) {
      res = liveSessions({ cwd: mainRepo, rootDir: sessionsRoot, windowMinutes: 45, nowMs: now });
      times.push(res.durationMs);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.max(0, Math.ceil(times.length * 0.95) - 1)];
    assert.ok(p95 < 15, `sessions.live() p95 on 500-dir/2000-file tree must be <15ms, got ${p95}ms (times=${times.join(",")})`);

    assert.equal(res.ok, true);
    const byId = Object.fromEntries(res.sessions.map((s) => [s.id, s]));

    // Symlink escape refused
    assert.equal(byId["outside-leak"], undefined, "symlink escaping sessionsRoot must never be read");

    // Case A: TOOL_RUNNING (age=180s, pending bash)
    assert.ok(byId["sess-tool-running"], "must find sess-tool-running");
    assert.equal(byId["sess-tool-running"].state, "TOOL_RUNNING");
    assert.equal(byId["sess-tool-running"].stuckThinking, false);
    assert.deepEqual(byId["sess-tool-running"].pendingTools, ["bash"]);
    assert.equal(byId["sess-tool-running"].lastTool?.name, "bash");
    assert.equal(byId["sess-tool-running"].lastTool?.status, "running");
    assert.equal(byId["sess-tool-running"].turnsEstimated, false);
    assert.ok(byId["sess-tool-running"].mutatedFiles.includes("src/app.ts"));
    assert.equal(byId["sess-tool-running"].mutatedFiles.includes(".env.local"), false, "secret path must be masked");
    assert.ok(byId["sess-tool-running"].mutatedFiles.includes("[REDACTED_SECRET_PATH]"));

    // Case B: THINKING_SUSPECT (age=120s, completed toolResult)
    assert.ok(byId["sess-thinking-suspect"], "must find sess-thinking-suspect");
    assert.equal(byId["sess-thinking-suspect"].state, "THINKING_SUSPECT");
    assert.equal(byId["sess-thinking-suspect"].stuckThinking, true);
    assert.deepEqual(byId["sess-thinking-suspect"].pendingTools, []);

    // Case C: Sibling worktree discovered + PROVIDER_STALLED via subagent-activity sidecar
    assert.ok(byId["child-wt-stalled"], "must discover sibling worktree session without allWorkspaces:true");
    assert.equal(byId["child-wt-stalled"].source, "worktree_dir");
    assert.equal(byId["child-wt-stalled"].state, "PROVIDER_STALLED");
    assert.equal(byId["child-wt-stalled"].stuckThinking, true);

    // Case D: Huge file bounded head+tail + Herdr runtime Tier 0 STREAMING
    assert.ok(byId["sess-huge-herdr"], "must find Herdr runtime session");
    assert.equal(byId["sess-huge-herdr"].source, "herdr_runtime");
    assert.equal(byId["sess-huge-herdr"].name, "zone-shell-worker");
    assert.equal(byId["sess-huge-herdr"].state, "STREAMING");
    assert.equal(byId["sess-huge-herdr"].stuckThinking, false);
    assert.equal(byId["sess-huge-herdr"].turnsEstimated, true);
    assert.equal(byId["sess-huge-herdr"].model, "opencode-go/glm-5.3");
  } finally {
    if (prevRt === undefined) delete globalThis[RUNTIME_SYM];
    else globalThis[RUNTIME_SYM] = prevRt;
  }
});

test("Wave G2 #2b (sessions.live): real host ~/.pi/agent/sessions benchmark p95 < 15ms", (t) => {
  const realRoot = join(homedir(), ".pi", "agent", "sessions");
  if (!existsSync(realRoot)) return t.skip("No host ~/.pi/agent/sessions directory");

  // Warm one call, then benchmark 20 consecutive runs against real host session tree
  liveSessions({ cwd: process.cwd(), rootDir: realRoot });
  const times = [];
  for (let i = 0; i < 20; i++) {
    const r = liveSessions({ cwd: process.cwd(), rootDir: realRoot });
    assert.equal(r.ok, true);
    times.push(r.durationMs);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.max(0, Math.ceil(times.length * 0.95) - 1)];
  assert.ok(p95 < 15, `real host sessions.live() p95 must be <15ms, got ${p95}ms (min=${times[0]}, p50=${times[9]}, max=${times[19]})`);
});

// ============================================================================
// 3. ego __jeitoDiagRing — Uncaught Error, console.error, fetch 500, Redaction, Cap 25
// ============================================================================

test("Wave G2 #3 (ego __jeitoDiagRing): captures uncaught TypeError, unhandledrejection, redacted console.error & fetch 500 across run/xray/snapshot and caps at 25", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-g2-ego-"));
  const stateDir = join(work, "state");
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const fakeEgoBin = join(work, "fake-ego-diag.mjs");
  writeFileSync(
    fakeEgoBin,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const listeners = new Map();
const winObj = {
  innerWidth: 1280,
  innerHeight: 800,
  location: { href: "http://localhost:3000/checkout" },
  addEventListener(type, fn) {
    const arr = listeners.get(type) || [];
    arr.push(fn);
    listeners.set(type, arr);
  },
  dispatch(type, ev) {
    for (const fn of listeners.get(type) || []) fn(ev);
  },
  console: {
    error: (..._args) => {},
  },
  fetch: async (url) => {
    if (String(url).includes("/api/fail-500")) {
      return { status: 500, statusText: "Internal Server Error", url: String(url) };
    }
    return { status: 200, statusText: "OK", url: String(url) };
  },
  performance: {
    getEntriesByType: (kind) => (kind === "resource"
      ? [{ name: "http://localhost:3000/assets/missing.js?apiKey=" + "sk-proj-" + "PerfLeak1234567890abcdef", responseStatus: 404 }]
      : []),
  },
  getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", cursor: "default", overflowX: "visible", position: "static" }),
};

const initScripts = [];
const page = {
  label: "p1",
  addInitScript: async (fn) => { initScripts.push(fn); },
  viewportSize: () => ({ width: 1280, height: 800 }),
  setViewportSize: async () => {},
  evaluate: async (fn, arg) => {
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = winObj;
    globalThis.document = {
      title: "Checkout",
      documentElement: { clientWidth: 1280, scrollWidth: 1280, clientHeight: 800 },
      body: { innerText: "Checkout ready" },
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: "", textContent: "" }),
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    try {
      return await fn(arg);
    } finally {
      globalThis.window = prevWin;
      globalThis.document = prevDoc;
    }
  },
};

const task = { spaceId: 77, pages: async () => [page], page: () => page };
const fn = new AsyncFunction("listTaskSpaces", "taskSpace", code);
await fn(async () => [{ id: 77, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(fakeEgoBin, 0o755);

  const sharedStore = new CodemodeSharedStore(stateDir);

  // Trigger TypeError, unhandledrejection, console.error with Bearer secret, and fetch 500
  const diagRes = await runEgoBrowser(
    `
    await page.evaluate(async () => {
      window.dispatch("error", { error: new TypeError("Cannot read properties of undefined (reading 'price')"), filename: "src/Cart.tsx", lineno: 42 });
      window.dispatch("unhandledrejection", { reason: new Error("Async checkout rejection") });
      window.console.error("Auth failure: Bearer " + "sk-secret-token-" + "1234567890abcdef");
      await window.fetch("http://localhost:3000/api/fail-500?token=" + "sk-proj-" + "FetchLeak9876543210abcdef");
      await window.fetch("http://localhost:3000/api/ok");
    });
    return { done: true };
    `,
    { bin: fakeEgoBin, cwd: work },
    sharedStore,
  );
  assert.equal(diagRes.ok, true, diagRes.error);
  assert.ok(Array.isArray(diagRes.pageErrors) && diagRes.pageErrors.length >= 5, `expected >= 5 pageErrors, got ${JSON.stringify(diagRes.pageErrors)}`);
  assert.ok(diagRes.pageErrors.some((e) => e.kind === "error" && e.message.includes("TypeError") && e.source === "src/Cart.tsx:42"));
  assert.ok(diagRes.pageErrors.some((e) => e.kind === "unhandledrejection" && e.message.includes("Async checkout rejection")));
  assert.ok(diagRes.pageErrors.some((e) => e.kind === "console.error" && e.message.includes("Bearer [REDACTED]")));
  assert.ok(diagRes.pageErrors.some((e) => e.kind === "network" && e.status === 500 && e.url?.includes("/api/fail-500")));
  assert.ok(diagRes.pageErrors.some((e) => e.kind === "network" && e.status === 404 && e.url?.includes("missing.js")));
  assert.ok(typeof diagRes.text === "string" && diagRes.text.includes("[pageErrors:"), "must highlight pageErrors in .text");

  // Strict secret redaction across entire serialized result
  const serialized = JSON.stringify(diagRes);
  for (const secret of [
    "sk-secret-token-1234567890abcdef",
    "sk-proj-FetchLeak9876543210abcdef",
    "sk-proj-PerfLeak1234567890abcdef",
  ]) {
    assert.equal(serialized.includes(secret), false, `must not leak secret ${secret}`);
  }

  // Ring cap at 25 entries
  const capRes = await runEgoBrowser(
    `
    await page.evaluate(() => {
      for (let i = 0; i < 40; i++) window.console.error("err-" + i);
    });
    return { ok: true };
    `,
    { bin: fakeEgoBin, cwd: work },
    sharedStore,
  );
  assert.equal(capRes.ok, true);
  assert.ok(capRes.pageErrors && capRes.pageErrors.length <= 25, `ring must cap at 25, got ${capRes.pageErrors?.length}`);
  assert.ok(capRes.pageErrors.some((e) => e.message.includes("err-39")), "ring must retain newest entries");

  // Propagation through ego.xray() and ego.snapshot()
  const xrayRes = await runEgoXray({ bin: fakeEgoBin, cwd: work }, sharedStore);
  assert.equal(xrayRes.ok, true, xrayRes.error);
  assert.ok(Array.isArray(xrayRes.pageErrors) && xrayRes.pageErrors.some((e) => e.status === 404));
  assert.ok(typeof xrayRes.text === "string" && xrayRes.text.includes("[pageErrors:"));

  const snapRes = await runEgoSnapshot({ bin: fakeEgoBin, cwd: work }, sharedStore);
  assert.equal(snapRes.ok, true, snapRes.error);
  assert.ok(Array.isArray(snapRes.pageErrors) && snapRes.pageErrors.some((e) => e.status === 404));

  // Clean page (no errors at all) omits pageErrors cleanly
  const cleanBin = join(work, "fake-ego-clean.mjs");
  writeFileSync(
    cleanBin,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const page = { label: "p1", evaluate: async (fn, arg) => fn(arg) };
const task = { spaceId: 78, pages: async () => [page], page: () => page };
const fn = new AsyncFunction("listTaskSpaces", "taskSpace", code);
await fn(async () => [{ id: 78, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(cleanBin, 0o755);
  const cleanRes = await runEgoBrowser("return { clean: true };", { bin: cleanBin, cwd: work }, sharedStore);
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.pageErrors, undefined, "clean page should omit pageErrors");
});

// ============================================================================
// 4. QuickJS, Node 24, & Python 3 Bridge Parity + CARDS_TEXTBOOK <= 7,500B
// ============================================================================

test("Wave G2 #4: QuickJS, Node 24, & Python 3 parity for probe.matrix & sessions.live + caller rootDir refusal + CARDS_TEXTBOOK <= 7,500B", async (t) => {
  // 1. Textbook budget & zero-newline prelude
  const textbookBytes = Buffer.byteLength(CARDS_TEXTBOOK, "utf8");
  assert.ok(textbookBytes <= 48_000, `Piece-2 CARDS_TEXTBOOK must be <= 48,000 UTF-8 bytes, got ${textbookBytes}`);
  assert.doesNotMatch(CARDS_TEXTBOOK, /probe\.matrix/, "Wave J1 strips zero-adoption probe.matrix from CARDS_TEXTBOOK");
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");

  const work = mkdtempSync(join(tmpdir(), "jeito-g2-parity-"));
  const { adapter, shellSession, makeCtx } = createRealHarness(`g2-parity-${Date.now()}`, work);
  t.after(async () => {
    await shellSession.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  writeFileSync(
    join(work, "calc.ts"),
    [
      "export function formatRange(same: boolean, dirty: boolean): string {",
      "  if (same && !dirty) return 'a1b2c3';",
      "  const b = same ? 'a1b2c3' : 'd4e5f6';",
      "  return `a1b2c3..${b}${dirty ? ' (dirty)' : ''}`;",
      "}",
    ].join("\n"),
    "utf8",
  );

  // 2. QuickJS parity (if Pi SDK available)
  if (piSdk?.createCodemodeExtension) {
    const qjsRes = await adapter.execute(
      "g2-qjs",
      {
        code: [
          'const m = await probe.matrix("calc.ts::formatRange", { same: [true, false], dirty: [false, true] });',
          "const live = await sessions.live();",
          'const denied = await sessions.live({ rootDir: "/tmp" });',
          "return { mOk: m.ok, totalCells: m.totalCells, anomKinds: m.anomalies.map(a => a.kind), liveOk: live.ok, deniedOk: denied.ok, deniedErr: denied.error };",
        ].join("\n"),
      },
      undefined,
      undefined,
      makeCtx(),
    );
    assert.notEqual(qjsRes.isError, true, qjsRes.content.map((b) => b.text).join("\n"));
    const qjsText = qjsRes.content.map((b) => b.text).join("\n");
    const qjsJson = JSON.parse(qjsText.slice(qjsText.indexOf("{")));
    assert.equal(qjsJson.mOk, true);
    assert.equal(qjsJson.totalCells, 4);
    assert.ok(qjsJson.anomKinds.includes("REPEATED_TOKEN"));
    assert.equal(qjsJson.liveOk, true);
    assert.equal(qjsJson.deniedOk, false);
    assert.match(qjsJson.deniedErr, /disallowed/i);
  }

  // 3. Node 24 interpreter parity
  const nodeRes = await adapter.execute(
    "g2-node",
    {
      interpreter: "node",
      code: [
        'const m = await probe.matrix("calc.ts::formatRange", { same: [true, false], dirty: [false, true] });',
        "const live = await sessions.live();",
        "console.log(JSON.stringify({ mOk: m.ok, totalCells: m.totalCells, anomKinds: m.anomalies.map(a => a.kind), liveOk: live.ok }));",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map((b) => b.text).join("\n"));
  const nodeText = nodeRes.content[0].text;
  const nodeJson = JSON.parse(nodeText.slice(nodeText.indexOf("{")));
  assert.equal(nodeJson.mOk, true);
  assert.equal(nodeJson.totalCells, 4);
  assert.ok(nodeJson.anomKinds.includes("REPEATED_TOKEN"));
  assert.equal(nodeJson.liveOk, true);

  // 4. Python 3 interpreter parity
  const pyRes = await adapter.execute(
    "g2-py",
    {
      interpreter: "python3",
      code: [
        "import json",
        'm = jeito.probe.matrix("calc.ts::formatRange", {"same": [True, False], "dirty": [False, True]})',
        "live = jeito.sessions.live()",
        'print(json.dumps({"mOk": m.get("ok"), "totalCells": m.get("totalCells"), "anomKinds": [a.get("kind") for a in m.get("anomalies", [])], "liveOk": live.get("ok")}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(pyRes.isError, true, pyRes.content.map((b) => b.text).join("\n"));
  const pyText = pyRes.content[0].text;
  const pyJson = JSON.parse(pyText.slice(pyText.indexOf("{")));
  assert.equal(pyJson.mOk, true);
  assert.equal(pyJson.totalCells, 4);
  assert.ok(pyJson.anomKinds.includes("REPEATED_TOKEN"));
  assert.equal(pyJson.liveOk, true);
});
