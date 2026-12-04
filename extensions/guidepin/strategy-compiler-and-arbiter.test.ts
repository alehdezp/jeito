import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import promptRuntime, {
  HARNESS_NOTE_PREFIX,
  HOOK_ARBITER_SYMBOL,
  STRATEGY_CUSTOM_TYPE,
  guardCompaction,
  pruneResolvedStrategyMessages,
} from "./index.ts";
import {
  COMPLETION_CLAIM_GATE_ENTRY_TYPE,
  createCompletionClaimGate,
  formatUnresolvedBroadSuiteWarning,
  formatUnresolvedFailedTestsWarning,
} from "./completion-claim-gate.ts";
import {
  buildBoundaryReanchorCapsule,
  buildDomainPlaybookCard,
  createDomainPlaybookTracker,
  resolvePlaybooksDir,
  selectSalientSmallContracts,
} from "./rehydrate-and-playbooks.ts";
import {
  MAX_ACTIVE_BEHAVIORAL_HOOKS,
  MAX_CUE_CHARS,
  MAX_CUE_LINES,
  clampCueText,
  createHookArbiter,
  getGlobalHookArbiter,
} from "./hook-arbiter.ts";
import { SIGNAL_RING_CAPACITY, SignalRingBuffer, analyzeThinkingForForks } from "./signal-bus.ts";
import {
  computeNetCausalLift,
  createStrategyRuntime,
  loadCompiledStrategies,
  loadStrategyYamlDir,
  parseStrategyYaml,
} from "./strategy-runtime.ts";
import {
  compileStrategies,
  lintStrategies,
  replaySessionEvents,
} from "../../scripts/eval/strategy-compiler.mjs";
import {
  buildEqualTokenShamCue,
  runFrozenPrefixAB,
} from "../../scripts/eval/l1-frozen-prefix-ab.mjs";
import { estimateStringTokens } from "./append-salience.ts";

const GUIDEPIN_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO_ROOT = resolve(GUIDEPIN_DIR, "../..");

function createFakePi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const entries: Array<{ type: string; customType: string; data: any }> = [];
  const sentMessages: Array<{ msg: any; opts: any }> = [];
  const pi = {
    on(eventName: string, fn: (event: any, ctx: any) => any) {
      const list = handlers.get(eventName) ?? [];
      list.push(fn);
      handlers.set(eventName, list);
    },
    registerEntryRenderer() {},
    registerCommand() {},
    appendEntry(customType: string, data: any) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(msg: any, opts: any) {
      sentMessages.push({ msg, opts });
    },
    async emit(eventName: string, event: any, ctx: any) {
      let last: any;
      for (const fn of handlers.get(eventName) ?? []) {
        const res = await fn(event, ctx);
        if (res !== undefined) last = res;
      }
      return last;
    },
    entries,
    sentMessages,
  };
  return pi;
}

test("Hotfix cleanse: logical jeito:playbooks URIs, zero >=25L single-signal trigger, and typed headEquivalence", () => {
  // 1. Playbook cards emit logical URIs `jeito:playbooks/<name>.md` and never leak arbitrary host paths
  assert.equal(resolvePlaybooksDir(), "jeito:playbooks");
  for (const domain of ["browser-and-ui", "research-and-vaults", "shell-frames-and-teams", "code-and-debugging"] as const) {
    const card = buildDomainPlaybookCard(domain, "/some/arbitrary/host/path/docs/playbooks");
    assert.match(card, new RegExp(`read\\("jeito:playbooks/${domain}\\.md"\\)`));
    assert.equal(card.includes("/some/arbitrary/host/path"), false);
  }

  // 2. Single-signal >=25L codemode/bash script MUST NOT fire shell-frames-and-teams
  const tracker = createDomainPlaybookTracker({ getRegisteredTools: () => ["read", "edit", "bash", "codemode", "subagent"] });
  const longScript = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join("\n");
  assert.equal(tracker.observeToolResult({ toolName: "codemode", input: { code: longScript }, content: [] }).length, 0);
  assert.equal(tracker.observeToolResult({ toolName: "bash", input: { command: longScript }, content: [] }).length, 0);

  // 3. completion-claim-gate accepts ONLY typed structuredContent.headEquivalence.matchesFailure === true
  const warn1 = formatUnresolvedFailedTestsWarning(["src/unrelated.test.ts"]);
  assert.match(warn1, /world\("HEAD"\)/);
  assert.match(warn1, /probe\.test\(\{ baseDiff: true \}\)/);
  const warn2 = formatUnresolvedBroadSuiteWarning({
    broadSuiteKey: "npm test",
    broadCmd: "npm test",
    canonicalCwd: ".",
    failedAtSeq: 1,
    failCount: 1,
    files: ["src/unrelated.test.ts"],
    failingKeys: ["src/unrelated.test.ts"],
    narrowedPasses: [],
  });
  assert.match(warn2, /world\("HEAD"\)/);

  const gate = createCompletionClaimGate();
  gate.observeToolResult({
    toolName: "edit",
    input: { input: "[src/feature.ts#AABBCCDD]\nREPLACE 1:\n+export const x = 1;" },
    content: [{ type: "text", text: "edited" }],
    isError: false,
  });
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "npx vitest run" },
    content: [{ type: "text", text: "FAIL src/unrelated.test.ts\nFAIL src/feature.ts" }],
    details: { exitCode: 1 },
    isError: true,
  });
  // Legacy prose scraping `git worktree add ... HEAD` MUST NOT clear unresolved test failures anymore!
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "git worktree add /var/tmp/wt HEAD && npx vitest run src/unrelated.test.ts" },
    content: [{ type: "text", text: "FAIL src/unrelated.test.ts\nHEAD: FAIL" }],
    details: { exitCode: 1 },
    isError: true,
  });
  assert.ok(
    gate.getStateSnapshot().unresolvedFailedTestFiles.includes("src/unrelated.test.ts"),
    "regex scraping of git worktree add HEAD prose must NOT clear unresolved failures",
  );

  // Typed structuredContent.headEquivalence.matchesFailure === true clears untouched file ONLY (never mutated file!)
  gate.observeToolResult({
    toolName: "codemode",
    input: { code: 'await world("HEAD").run("npx vitest run src/unrelated.test.ts")' },
    content: [{ type: "text", text: "head check done" }],
    structuredContent: {
      headEquivalence: {
        matchesFailure: true,
        treeHash: "HEAD",
        verifiedFiles: ["src/unrelated.test.ts", "src/feature.ts"],
      },
    },
    isError: false,
  });
  const snap = gate.getStateSnapshot();
  assert.equal(snap.unresolvedFailedTestFiles.includes("src/unrelated.test.ts"), false, "untouched file cleared by typed headEquivalence");
});

test("boundary-reanchor-capsule generalizes <=80L contracts (VOICE/LENS/AGENTS/types/schema) and fires after >=2 subagent HostReceipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-reanchor-"));
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = join(dir, ".nav");
  try {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, ".pi", "APPEND_SYSTEM.md"), "<!-- section: user:model-routing -->\nNever use banned-model.\n", "utf8");
    writeFileSync(join(dir, "VOICE.md"), "# Voice\nDirect, concrete, zero fluff.\n", "utf8");
    writeFileSync(join(dir, "LENS.md"), "# Lens\nEvidence before claims.\n", "utf8");
    writeFileSync(join(dir, "src", "types.ts"), "export interface Order { id: string; cents: number; }\n", "utf8");
    writeFileSync(join(dir, "schema.prisma"), "model Order { id String @id }\n", "utf8");
    writeFileSync(join(dir, "src", "oversized.d.ts"), Array.from({ length: 90 }, (_, i) => `declare const K_${i}: number;`).join("\n") + "\n", "utf8");

    const now = Date.now();
    const workingSet = [
      { path: "VOICE.md", canonicalPath: join(dir, "VOICE.md"), op: "read" as const, at: now - 400 },
      { path: "LENS.md", canonicalPath: join(dir, "LENS.md"), op: "read" as const, at: now - 300 },
      { path: "src/types.ts", canonicalPath: join(dir, "src", "types.ts"), op: "edit" as const, at: now - 200 },
      { path: "schema.prisma", canonicalPath: join(dir, "schema.prisma"), op: "read" as const, at: now - 100 },
      { path: "src/oversized.d.ts", canonicalPath: join(dir, "src", "oversized.d.ts"), op: "read" as const, at: now },
    ];
    const selected = selectSalientSmallContracts(dir, workingSet);
    const rels = selected.map((s) => s.rel);
    assert.ok(rels.includes("VOICE.md"));
    assert.ok(rels.includes("LENS.md"));
    assert.ok(rels.includes("src/types.ts"));
    assert.ok(rels.includes("schema.prisma"));
    assert.equal(rels.includes("src/oversized.d.ts"), false, ">80L contract must be excluded");

    const capsule = buildBoundaryReanchorCapsule({
      cwd: dir,
      activeAppendPath: join(dir, ".pi", "APPEND_SYSTEM.md"),
      workingSet,
      triggerReason: "subagent_receipts",
    });
    assert.match(capsule.text, /\[Boundary-Reanchor Capsule/);
    assert.match(capsule.text, /Never use banned-model/);
    assert.match(capsule.text, /Direct, concrete, zero fluff/);

    // Verify >=2 subagent HostReceipt completions trigger boundary-reanchor-capsule in guidepin runtime
    const pi = createFakePi();
    promptRuntime(pi as any);
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => "reanchor-sess", getBranch: () => [] } };
    await pi.emit("session_start", {}, ctx);
    await pi.emit("tool_result", { toolName: "read", input: { path: "VOICE.md" }, content: [{ type: "text", text: "ok" }] }, ctx);

    // 1st HostReceipt completion -> does not re-anchor yet
    const r1 = await pi.emit(
      "tool_result",
      { toolName: "subagent", input: { task: "@ping\nAudit A" }, details: { hostReceipt: true }, content: [{ type: "text", text: "done | sa:scout-a" }] },
      ctx,
    );
    assert.equal(r1?.content?.[1]?.text?.includes("Boundary-Reanchor Capsule") ?? false, false);

    // 2nd HostReceipt completion -> triggers Boundary-Reanchor Capsule!
    const r2 = await pi.emit(
      "tool_result",
      { toolName: "subagent", input: { task: "@ping\nAudit B" }, details: { hostReceipt: true }, content: [{ type: "text", text: "done | sa:scout-b" }] },
      ctx,
    );
    assert.match(r2?.content?.[1]?.text ?? "", /\[Boundary-Reanchor Capsule/);
    assert.match(r2?.content?.[1]?.text ?? "", /Never use banned-model/);
  } finally {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Native Pi 1.5-1.7+ seams: agent_before_settle continuation, session_before_compact guardCompaction, and boundary-only pruning", async () => {
  const pi = createFakePi();
  promptRuntime(pi as any);
  const ctx: any = {
    cwd: REPO_ROOT,
    model: { id: "model-alpha" },
    signal: { aborted: false },
    sessionManager: { getSessionId: () => "pi17-sess", getBranch: () => [] },
  };
  await pi.emit("session_start", {}, ctx);
  await pi.emit("before_agent_start", { prompt: "Fix src/a.ts" }, ctx);

  // Mutate a code file without verifying
  await pi.emit(
    "tool_result",
    { toolName: "edit", input: { input: "[src/a.ts#11223344]\nREPLACE 1:\n+export const x = 2;" }, content: [{ type: "text", text: "ok" }] },
    ctx,
  );

  // Aborted or non-completed outcome MUST NOT continue
  const abortedRes = await pi.emit(
    "agent_before_settle",
    { outcome: "aborted", messages: [{ role: "assistant", content: "All tests pass!" }] },
    { ...ctx, signal: { aborted: true } },
  );
  assert.equal(abortedRes, undefined);

  // Completed outcome with unverified completion claim returns { entries: [customMsg], continue: true }
  const settle1 = await pi.emit(
    "agent_before_settle",
    { outcome: "completed", messages: [{ role: "assistant", content: "All tests pass!" }] },
    ctx,
  );
  assert.equal(settle1?.continue, true);
  assert.equal(settle1?.entries?.length, 1);
  assert.equal(settle1.entries[0].customType, COMPLETION_CLAIM_GATE_ENTRY_TYPE);

  // Hard cap <=1 per user turn: second agent_before_settle AND legacy agent_end/agent_settled stay silent!
  const settle2 = await pi.emit(
    "agent_before_settle",
    { outcome: "completed", messages: [{ role: "assistant", content: "All tests pass!" }] },
    ctx,
  );
  assert.equal(settle2, undefined);
  await pi.emit("agent_end", { messages: [{ role: "assistant", content: "All tests pass!" }] }, ctx);
  await pi.emit("agent_settled", {}, ctx);
  assert.equal(pi.sentMessages.length, 0, "legacy agent_settled must not double-fire after agent_before_settle");

  // guardCompaction labels jeito.* notes, strips resolved strategy notes, and un-splits steer-led turnPrefixMessages
  const prep: any = {
    isSplitTurn: true,
    messagesToSummarize: [
      { role: "user", content: "Real user request" },
      { customType: STRATEGY_CUSTOM_TYPE, strategyId: "script-dup-patch", resolved: true, content: "[reuse] old resolved note" },
      { customType: "jeito.rule", content: "Active rule note" },
    ],
    turnPrefixMessages: [
      { customType: "jeito.strategy", strategyId: "active-one", resolved: false, content: "[1-strike-probe] active note" },
      { role: "assistant", content: "Continuing after strategy note" },
    ],
  };
  const guardRes = guardCompaction(prep);
  assert.equal(guardRes.pruned, 1, "resolved jeito.strategy note stripped at compaction boundary");
  assert.equal(guardRes.unsplitted, true, "steer-led turnPrefixMessages un-splitted");
  assert.equal(prep.isSplitTurn, false);
  assert.equal(prep.turnPrefixMessages.length, 0);
  assert.ok(prep.messagesToSummarize.some((m: any) => String(m.content).startsWith(HARNESS_NOTE_PREFIX)));
  assert.equal(prep.messagesToSummarize.some((m: any) => String(m.content).includes("old resolved note")), false);

  // Boundary-only pruning on `context`: 0% mid-run KV-cache invalidation!
  const sampleMsgs = [
    { role: "user", content: "hi" },
    { customType: STRATEGY_CUSTOM_TYPE, strategyId: "s1", resolved: true, content: "resolved cue" },
    { customType: STRATEGY_CUSTOM_TYPE, strategyId: "s2", resolved: false, content: "active cue" },
  ];
  // Mid-run (no compress / compact / model switch): MUST return undefined!
  const midRun = await pi.emit("context", { messages: sampleMsgs }, ctx);
  assert.equal(midRun, undefined, "mid-run context must never mutate messages (0% KV-cache invalidation)");

  // Model switch boundary -> triggers one-shot prune of resolved jeito.strategy messages!
  const afterSwitch = await pi.emit("context", { messages: sampleMsgs }, { ...ctx, model: { id: "model-beta" } });
  assert.equal(afterSwitch?.messages?.length, 2);
  assert.equal(afterSwitch.messages.some((m: any) => m.strategyId === "s1"), false);
  assert.equal(afterSwitch.messages.some((m: any) => m.strategyId === "s2"), true);

  // Subsequent ordinary turn on model-beta -> 0% mid-run mutation again!
  const nextOrdinary = await pi.emit("context", { messages: sampleMsgs }, { ...ctx, model: { id: "model-beta" } });
  assert.equal(nextOrdinary, undefined);

  // Direct unit check on pruneResolvedStrategyMessages
  const directPrune = pruneResolvedStrategyMessages(sampleMsgs, (m) => Boolean(m.resolved));
  assert.equal(directPrune.pruned, 1);
});

test("Single-Slot Hook Arbiter enforces all 6 anti-degradation breakers & global Symbol registration", () => {
  const arbiter = createHookArbiter();
  assert.equal(arbiter.symbol, HOOK_ARBITER_SYMBOL);
  const pi = createFakePi();
  promptRuntime(pi as any);
  assert.ok(getGlobalHookArbiter(), "guidepin must install global hookArbiter via Symbol.for");

  // 1. Clamp cue to <=4 lines and <=320 chars
  const noisy = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}: ${"x".repeat(80)}`).join("\n");
  const clamped = clampCueText(noisy);
  assert.ok(clamped.split("\n").length <= MAX_CUE_LINES);
  assert.ok(clamped.length <= MAX_CUE_CHARS);

  // 2. Leverage Ladder: Tier 0 silent, Tier 2 requires confidence >= 0.90
  const calm = { inFlightParallelCalls: 1, midEditBatch: false, turnsSinceVerifyOrGraph: 5 };
  arbiter.beginToolResult("t1");
  assert.equal(
    arbiter.evaluateToolCandidate({ id: "t0", tier: 0, phase: "tool_result", confidence: 1, dedupeKey: "k0", targetHash: "h0", text: "silent" }, calm).reason,
    "tier0_silent",
  );
  assert.equal(
    arbiter.evaluateToolCandidate({ id: "t2low", tier: 2, phase: "tool_result", confidence: 0.85, dedupeKey: "k1", targetHash: "h1", text: "low" }, calm).reason,
    "tier2_low_confidence",
  );

  // 3. Golden-Turn & Mid-Batch Immunity suppresses Tier-2 (while allowing Tier-1 neutral handoffs)
  arbiter.beginToolResult("t2");
  assert.equal(
    arbiter.evaluateToolCandidate(
      { id: "t2par", tier: 2, phase: "tool_result", confidence: 0.95, dedupeKey: "k2", targetHash: "h2", text: "tier2" },
      { inFlightParallelCalls: 3, midEditBatch: false, turnsSinceVerifyOrGraph: 5 },
    ).reason,
    "golden_turn_immune",
  );
  assert.equal(
    arbiter.evaluateToolCandidate(
      { id: "t2ver", tier: 2, phase: "tool_result", confidence: 0.95, dedupeKey: "k2b", targetHash: "h2b", text: "tier2" },
      { inFlightParallelCalls: 1, midEditBatch: false, turnsSinceVerifyOrGraph: 2 },
    ).reason,
    "golden_turn_immune",
  );

  // 4. Single-slot cap reserved strictly for Tier-2 behavioral nudges; Tier-1 factual data passes through without consuming Tier-2 slot
  arbiter.beginToolResult("t3");
  const t1a = arbiter.evaluateToolCandidate(
    { id: "factA", tier: 1, phase: "tool_result", confidence: 1, priority: 10, dedupeKey: "fa", targetHash: "hfa", text: "fact A" },
    calm,
  );
  const t1b = arbiter.evaluateToolCandidate(
    { id: "factB", tier: 1, phase: "tool_result", confidence: 1, priority: 10, dedupeKey: "fb", targetHash: "hfb", text: "fact B" },
    calm,
  );
  assert.equal(t1a.accepted, true, "Tier-1 fact A must pass through");
  assert.equal(t1b.accepted, true, "Tier-1 fact B must never be suppressed by Tier-1 fact A");
  assert.equal(arbiter.hasToolSlotUsed(), false, "Tier-1 facts must NOT consume the Tier-2 behavioral nudge slot");

  const sel = arbiter.selectToolResultWinner(
    [
      { id: "a", tier: 1, phase: "tool_result", confidence: 0.92, priority: 10, dedupeKey: "ka", targetHash: "ha", text: "cue A" },
      { id: "b", tier: 2, phase: "tool_result", confidence: 0.95, priority: 30, dedupeKey: "kb", targetHash: "hb", text: "cue B" },
      { id: "c", tier: 2, phase: "tool_result", confidence: 0.94, priority: 20, dedupeKey: "kc2", targetHash: "hc2", text: "cue C" },
    ],
    calm,
  );
  assert.equal(sel.winner?.id, "b");
  assert.equal(sel.decisions.find((d) => d.id === "c")?.decision.reason, "slot_occupied", "second Tier-2 behavioral nudge must be suppressed by single-slot cap");
  assert.equal(sel.decisions.find((d) => d.id === "a")?.decision.accepted, true, "Tier-1 factual cue must still pass through even when Tier-2 slot is occupied");
  assert.equal(arbiter.hasToolSlotUsed(), true);

  // 5. 1-Shot (dedupeKey, targetHash) Latch
  arbiter.beginToolResult("t4");
  assert.equal(
    arbiter.evaluateToolCandidate({ id: "b", tier: 2, phase: "tool_result", confidence: 0.95, dedupeKey: "kb", targetHash: "hb", text: "cue B" }, calm).reason,
    "latched_dedupe",
  );

  // 5b. Per-wave (strategyId, canonicalFilePath) latch resets on onUserTurn()
  arbiter.beginToolResult("t4b");
  assert.equal(
    arbiter.evaluateToolCandidate(
      { id: "file-strat", tier: 2, phase: "tool_result", confidence: 0.95, dedupeKey: "file-strat", targetHash: "src/compress.ts", latchScope: "wave", text: "wave cue" },
      calm,
    ).accepted,
    true,
  );
  arbiter.beginToolResult("t4c");
  assert.equal(
    arbiter.evaluateToolCandidate(
      { id: "file-strat", tier: 2, phase: "tool_result", confidence: 0.95, dedupeKey: "file-strat", targetHash: "src/compress.ts", latchScope: "wave", text: "wave cue" },
      calm,
    ).reason,
    "latched_dedupe",
  );
  arbiter.onUserTurn();
  arbiter.beginToolResult("t4d");
  assert.equal(
    arbiter.evaluateToolCandidate(
      { id: "file-strat", tier: 2, phase: "tool_result", confidence: 0.95, dedupeKey: "file-strat", targetHash: "src/compress.ts", latchScope: "wave", text: "wave cue" },
      calm,
    ).accepted,
    true,
    "wave-scoped latch must reset on new user turn",
  );

  // 6. Lineage isolation: child events (JEITO_LINEAGE_PARENT_SESSION) never fire parent hooks
  const childArbiter = createHookArbiter({ env: { JEITO_LINEAGE_PARENT_SESSION: "parent-sess-99" } });
  childArbiter.beginToolResult("t5");
  assert.equal(
    childArbiter.evaluateToolCandidate(
      { id: "c1", tier: 1, phase: "tool_result", confidence: 0.95, dedupeKey: "kc", targetHash: "hc", text: "cue C" },
      calm,
      "parent-sess-99",
    ).reason,
    "lineage_isolated",
  );
});

test("SignalRingBuffer O(1) 64-event cap & Live Circuit-Breaker demotes high-degradation or low-action strategies to shadow_log", () => {
  const ring = new SignalRingBuffer();
  for (let i = 0; i < 150; i += 1) {
    ring.observeToolResult({ toolName: "read", input: { path: `src/f${i}.ts` }, content: [{ type: "text", text: "1:ok" }] });
  }
  assert.equal(ring.size(), SIGNAL_RING_CAPACITY, "SignalRingBuffer must stay bounded at 64 events");

  // Out-of-Context Live Circuit-Breaker tests
  const dir = mkdtempSync(join(tmpdir(), "jeito-circuit-"));
  try {
    const strategies = loadStrategyYamlDir(join(REPO_ROOT, "config", "strategies"));
    assert.equal(strategies.length, 6);
    const activeIds = strategies.filter((s) => s.mode === "active").map((s) => s.id);
    const shadowIds = strategies.filter((s) => s.mode === "shadow_log").map((s) => s.id).sort();
    assert.deepEqual(activeIds, ["script-dup-patch"], "only verified script-dup-patch.yaml may be active");
    assert.deepEqual(shadowIds, [
      "batch-prefix-split",
      "greenfield-spine-fork",
      "keyhole-clone-erosion",
      "suppressed-fork-closeout",
      "think-wall-externalizer",
    ]);
    assert.equal(
      parseStrategyYaml(`id: status-test\nstatus: shadow_log\nphase: tool_result\ntier: 1\n`).mode,
      "shadow_log",
      "parseStrategyYaml must accept status: shadow_log as well as mode: shadow_log",
    );

    // Active clones for testing live circuit-breaker demotion (active -> shadow_log)
    const activeTestStrategies = strategies.map((s) => ({ ...s, mode: "active" as const }));
    const runtime = createStrategyRuntime({ strategies: activeTestStrategies, telemetryDir: dir });
    assert.equal(runtime.getEffectiveMode("script-dup-patch"), "active");
    assert.equal(computeNetCausalLift(0.8, 0.02), 0.74);

    // 1. Degraded breaker: P(degraded) > 0.05 over >=10 fires -> flips active -> shadow_log (0 tokens injected)
    for (let i = 0; i < 10; i += 1) {
      runtime.recordOutcome("batch-prefix-split", {
        actedOn: i > 0,
        resolved: i > 0,
        degraded: i === 0, // 1/10 = 0.10 > 0.05!
      });
    }
    assert.equal(runtime.getEffectiveMode("batch-prefix-split"), "shadow_log", "must demote to shadow_log when P(degraded) > 0.05 over >=10 fires");

    // 2. Low acted-on breaker: P(actedOn) < 0.35 over >=15 fires -> flips active -> shadow_log
    for (let i = 0; i < 15; i += 1) {
      runtime.recordOutcome("think-wall-externalizer", {
        actedOn: i < 4, // 4/15 = 0.2667 < 0.35!
        resolved: i < 4,
        degraded: false,
      });
    }
    assert.equal(runtime.getEffectiveMode("think-wall-externalizer"), "shadow_log", "must demote to shadow_log when P(actedOn) < 0.35 over >=15 fires");

    // 3. Hard cap <=8 active behavioral hooks
    const tenStrategies = Array.from({ length: 10 }, (_, i) => ({
      ...activeTestStrategies[0]!,
      id: `strat-${i}`,
      dedupe_key: `strat-${i}`,
    }));
    const cappedRt = createStrategyRuntime({ strategies: tenStrategies, disableDiskTelemetry: true });
    const activeCount = Object.values(cappedRt.getCircuitState().strategies).filter((s) => s.mode === "active").length;
    assert.equal(activeCount, MAX_ACTIVE_BEHAVIORAL_HOOKS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4-Stage Strategy Compiler Stage 1 Linter rejects bad rules & Stage 2 Replay achieves 0.0% golden-turn FP + 3-Arm Sham parity", async () => {
  // 1. Stage 1 Linter rejects single-signal, scenario literal, missing signals, oversized payload, and >8 active hooks
  const goodStrategies = loadCompiledStrategies();
  const goodLint = lintStrategies(goodStrategies);
  assert.equal(goodLint.ok, true, `expected repo strategies to pass linter, got: ${goodLint.errors.join("; ")}`);
  assert.equal(goodLint.activeCount, 1);
  assert.deepEqual(goodStrategies.filter((s) => s.mode === "active").map((s) => s.id), ["script-dup-patch"]);

  const badSingle = parseStrategyYaml(
    `id: bad-single\nmode: active\nphase: tool_result\ntier: 1\nconfidence: 0.9\ndedupe_key: bad\nwhen:\n  all:\n    - signal: script_lines_gte\n      value: 20\npayload: "Too few signals"\n`,
    "bad-single.yaml",
  );
  const badLint = lintStrategies([badSingle]);
  assert.equal(badLint.ok, false);
  assert.ok(badLint.errors.some((e: string) => e.includes(">=2 conjunctive signals")));
  assert.ok(badLint.errors.some((e: string) => e.includes("positive_signal")));
  assert.ok(badLint.errors.some((e: string) => e.includes("degradation_signal")));

  const literalLeak = parseStrategyYaml(
    `id: bad-leak\nmode: active\nphase: tool_result\ntier: 1\nconfidence: 0.9\ndedupe_key: leak\nwhen:\n  all:\n    - signal: script_lines_gte\n      value: 20\n    - signal: script_jaccard_gte\n      value: 0.7\npayload: "Avoid ${["mesh", "ctl"].join("")} errors in ${["/t", "mp"].join("")}"\npositive_signal: ok\ndegradation_signal: bad\n`,
    "bad-leak.yaml",
  );
  const leakLint = lintStrategies([literalLeak]);
  assert.equal(leakLint.ok, false);
  assert.ok(leakLint.errors.some((e: string) => e.includes("forbidden scenario/runner literal")));

  const nineActive = Array.from({ length: 9 }, (_, i) => ({ ...goodStrategies[0]!, mode: "active" as const, id: `s-${i}`, dedupe_key: `s-${i}` }));
  assert.equal(lintStrategies(nineActive).ok, false, ">8 active hooks must fail Stage 1 lint");

  // 2. Stage 2 deterministic replay across clean golden turns -> 0.0% false fires, <=1 hook/turn
  const compileRes = compileStrategies({ writeOutput: false });
  assert.equal(compileRes.ok, true, `strategy-compiler failed: ${JSON.stringify(compileRes.replay?.errors ?? compileRes.lint.errors)}`);
  assert.ok(compileRes.replay, "expected replay report");
  assert.equal(compileRes.replay.goldenFalseFires, 0, "clean golden turns MUST have 0.0% false fires");
  assert.ok(compileRes.replay.fleetMaxHooksPerTurn <= 1, "fleet max hooks per turn must be <= 1");

  // 3. Verify Slop-copied phrases are stripped from FORK_AND_HEDGE_PATTERNS, shadow_log stays silent, and file-level wave latch prevents spam
  assert.equal(
    analyzeThinkingForForks("Investigating whether this triggers unexpected constraint violations across multiple plausible behaviors.").hasFork,
    false,
    "Slop-copied phrases must be stripped from FORK_AND_HEDGE_PATTERNS",
  );
  assert.equal(
    analyzeThinkingForForks("Not sure whether empty input returns null or if it throws.").hasFork,
    true,
    "general binary uncertainty/fork pattern remains intact",
  );

  const forkSession = [
    { role: "user", content: "Implement checkpoint 3" },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id: "e1", name: "edit", arguments: { input: "[src/engine.ts#AABBCCDD]\nREPLACE 1:\n+export const v = 2;" } },
      ],
    },
    { role: "toolResult", toolCallId: "e1", toolName: "edit", content: [{ type: "text", text: "edited" }], isError: false },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "Not sure whether empty headers should throw or if they fall back to defaults." },
        { type: "toolCall", id: "b1", name: "bash", arguments: { command: "git status --short" } },
      ],
    },
    { role: "toolResult", toolCallId: "b1", toolName: "bash", content: [{ type: "text", text: "M src/engine.ts" }], isError: false },
    {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Done!" }],
    },
  ];
  // In compiled repo strategies, suppressed-fork-closeout is shadow_log -> 0 active fires!
  const shadowForkReplay = replaySessionEvents(forkSession, goodStrategies, "synthetic-fork-shadow");
  assert.equal(shadowForkReplay.fires.length, 0, "shadow_log strategies must emit 0 active fires");

  // When activated in an explicit test clone, suppressed-fork-closeout still fires cleanly on genuine general forks
  const activeForkStrategies = goodStrategies.map((s) => (s.id === "suppressed-fork-closeout" ? { ...s, mode: "active" as const } : s));
  const activeForkReplay = replaySessionEvents(forkSession, activeForkStrategies, "synthetic-fork-active");
  assert.ok(activeForkReplay.fires.some((f: any) => f.strategyId === "suppressed-fork-closeout" && f.phase === "agent_before_settle"));

  // File-level strategies latch on (strategyId, canonicalFilePath) per wave instead of resetting on each edit hash
  const activeKeyholeStrategies = goodStrategies.map((s) => (s.id === "keyhole-clone-erosion" ? { ...s, mode: "active" as const } : s));
  const bigBranchHunk = (n: number) =>
    `[src/compress.ts#AABB000${n}]\nREPLACE ${10 + n}..${12 + n}:\n+if (a && b || c) { if (d && e) { for (const x of xs) { if (x > ${n}) return x; } } }`;
  const brownfieldSession = [
    { role: "user", content: "Patch compress.ts cleanly" },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/compress.ts:1..20" } }] },
    { role: "toolResult", toolCallId: "r1", toolName: "read", content: [{ type: "text", text: "[src/compress.ts#AABB0000] (2600L)\n1:const a = 1;\n20:const b = 2;" }], isError: false },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "ed1", name: "edit", arguments: { input: bigBranchHunk(1) } }] },
    { role: "toolResult", toolCallId: "ed1", toolName: "edit", content: [{ type: "text", text: "edited" }], isError: false },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "ed2", name: "edit", arguments: { input: bigBranchHunk(2) } }] },
    { role: "toolResult", toolCallId: "ed2", toolName: "edit", content: [{ type: "text", text: "edited" }], isError: false },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "ed3", name: "edit", arguments: { input: bigBranchHunk(3) } }] },
    { role: "toolResult", toolCallId: "ed3", toolName: "edit", content: [{ type: "text", text: "edited" }], isError: false },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "ed4", name: "edit", arguments: { input: bigBranchHunk(4) } }] },
    { role: "toolResult", toolCallId: "ed4", toolName: "edit", content: [{ type: "text", text: "edited" }], isError: false },
  ];
  const brownfieldReplay = replaySessionEvents(brownfieldSession, activeKeyholeStrategies, "brownfield-wave-latch");
  const keyholeFires = brownfieldReplay.fires.filter((f: any) => f.strategyId === "keyhole-clone-erosion");
  assert.equal(keyholeFires.length, 1, `file-level strategy must latch per (strategyId, canonicalFilePath) per wave, got ${keyholeFires.length} fires`);

  // 4. Stage 3: 3-Arm Sham-Controlled Frozen-Prefix Gate (--strategy dry-run)
  const sham = buildEqualTokenShamCue(goodStrategies[0]!.payload);
  assert.ok(Math.abs(estimateStringTokens(sham) - estimateStringTokens(goodStrategies[0]!.payload)) <= 4);

  const tmpDir = mkdtempSync(join(tmpdir(), "jeito-prefix-3arm-"));
  try {
    const sessPath = join(tmpDir, "mini.jsonl");
    const lines = [
      JSON.stringify({ type: "session", id: "s1", cwd: tmpDir }),
      JSON.stringify({ id: "m1", parentId: null, message: { role: "user", content: "Fix bug" } }),
      JSON.stringify({
        id: "m2",
        parentId: "m1",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }] },
      }),
      JSON.stringify({
        id: "m3",
        parentId: "m2",
        message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "1:const a = 1;" }] },
      }),
      JSON.stringify({
        id: "m4",
        parentId: "m3",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode", arguments: { code: "return 1;" } }] },
      }),
    ];
    writeFileSync(sessPath, `${lines.join("\n")}\n`, "utf8");

    const abReport = await runFrozenPrefixAB({
      sessionPath: sessPath,
      turn: 2,
      strategyPath: join(REPO_ROOT, "config", "strategies", "script-dup-patch.yaml"),
      dryRun: true,
    });
    const c0 = abReport.cases[0]!;
    assert.equal(c0.arms.length, 3, "3-Arm mode must emit Baseline, Sham, and Treatment");
    assert.equal(c0.arms[0]!.armLabel, "arm_baseline");
    assert.equal(c0.arms[1]!.armLabel, "arm_sham");
    assert.equal(c0.arms[2]!.armLabel, "arm_treatment_script-dup-patch");
    assert.equal((c0.arms[0]!.samples[0] as any)?.cueInjection?.injected, false);
    assert.equal((c0.arms[1]!.samples[0] as any)?.cueInjection?.injected, true);
    assert.equal((c0.arms[2]!.samples[0] as any)?.cueInjection?.injected, true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 3B: SignalRingBuffer gates <subagent_report> strictly to subagent tools & HookArbiter isolates settle state per sessionId", () => {
  // 1. Reading guidepin source files containing `<subagent_report` must NEVER increment subagentReceiptsSinceReanchor
  const bus = new SignalRingBuffer();
  bus.observeToolResult({
    toolName: "read",
    input: { path: "extensions/guidepin/index.ts" },
    content: [{ type: "text", text: 'text.includes("<subagent_report ")\nSub-agent "worker" completed' }],
  });
  bus.observeToolResult({
    toolName: "read",
    input: { path: "extensions/guidepin/signal-bus.ts" },
    content: [{ type: "text", text: 'if (/<subagent_report\\b/i.test(text)) return true;' }],
  });
  assert.equal(bus.snapshot().subagentReceiptsSinceReanchor, 0, "read() must NEVER fire bogus subagent receipts");

  // Genuine subagent tool results DO increment subagentReceiptsSinceReanchor
  bus.observeToolResult({
    toolName: "subagent",
    input: { name: "scout" },
    content: [{ type: "text", text: '<subagent_report from="scout">done</subagent_report>' }],
  });
  assert.equal(bus.snapshot().subagentReceiptsSinceReanchor, 1);

  // 2. Global HookArbiter scopes settle-continuation state strictly by sessionId
  const arbiter = createHookArbiter();
  const calm = { inFlightParallelCalls: 1, midEditBatch: false, turnsSinceVerifyOrGraph: 5 };
  const cand = {
    id: "completion-claim-gate",
    tier: 2 as const,
    phase: "agent_before_settle" as const,
    confidence: 1.0,
    dedupeKey: "completion-claim-gate",
    targetHash: "1:0",
    text: "Run tests before claiming green.",
    isMechanicalGate: true,
  };
  assert.equal(arbiter.claimSettleSlot(cand, calm, "sess-A").accepted, true);
  assert.equal(arbiter.hasSettledThisTurn("sess-A"), true);
  assert.equal(arbiter.hasSettledThisTurn("sess-B"), false, "sess-A settle must NEVER bleed into sess-B");
  assert.equal(arbiter.claimSettleSlot(cand, calm, "sess-B").accepted, true, "sess-B must claim its own settle slot independently");
  assert.equal(arbiter.hasSettledThisTurn("sess-B"), true);
  arbiter.onUserTurn("sess-A");
  assert.equal(arbiter.hasSettledThisTurn("sess-A"), false);
  assert.equal(arbiter.hasSettledThisTurn("sess-B"), true, "onUserTurn(sess-A) must not clear sess-B");
});

test("Wave 5B: SignalRingBuffer never false-fires [reuse] when // @patch expands input.code (USED_PATCH_DIRECTIVE_SYM & details.patched)", () => {
  const bus = new SignalRingBuffer();
  const longScript = Array.from({ length: 45 }, (_, i) => `const line_${i} = computeValue(${i}, "career-slot");`).join("\n");

  // Turn 1: initial 45-line cell cm-7
  bus.observeToolResult({
    toolName: "codemode",
    input: { code: longScript },
    content: [{ type: "text", text: "[cm-7#AABBCCDD]\nReferenceError: calEvents is not defined" }],
    isError: true,
  });
  assert.equal(bus.snapshot().lastScriptUsedPatchOrId, false);

  // Turn 2a: expanded 46-line code stamped with USED_PATCH_DIRECTIVE_SYM (as shell prepareArguments does!)
  const expandedCode = `const calEvents = [];\n${longScript}`;
  const symInput: Record<string, unknown> = { code: expandedCode };
  Object.defineProperty(symInput, Symbol.for("pi.agent.codemode.usedPatchDirective.v1"), {
    value: true,
    enumerable: false,
    configurable: true,
  });
  bus.observeToolResult({
    toolName: "codemode",
    input: symInput,
    content: [{ type: "text", text: "[cm-8#11223344 · patched]\nok" }],
    isError: false,
  });
  assert.equal(bus.snapshot().lastScriptUsedPatchOrId, true, "USED_PATCH_DIRECTIVE_SYM must mark used_patch_or_saved_id = true");
  assert.equal(bus.snapshot().lastScriptMaxJaccard, 0, "patched cell must not report 98% overlap Jaccard");

  // Turn 2b: cloned input without symbol, carrying details.patched === true
  bus.observeToolResult({
    toolName: "codemode",
    input: { code: expandedCode },
    content: [{ type: "text", text: "[cm-9#55667788 · patched]\nok" }],
    details: { patched: true, usedPatchDirective: true },
    isError: false,
  });
  assert.equal(bus.snapshot().lastScriptUsedPatchOrId, true, "details.patched must also prevent [reuse] false-fire");
  assert.equal(bus.snapshot().lastScriptMaxJaccard, 0);
});
