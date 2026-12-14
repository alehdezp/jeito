import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../codeweave-pi/index.ts";
import { createCompletionClaimGate } from "../guidepin/completion-claim-gate.ts";
import { isSteerOrAutomatedWakeText } from "../guidepin/index.ts";
import { hasMoneyScalingArithmetic } from "../guidepin/signal-bus.ts";
import {
  executeCouncilTalk,
  executeIntentBet,
  executeIntentDisagree,
  executeIntentSpar,
  extractSessionIntentSpine,
  formatLivingIntentCapsule,
  parseT3AssistantCitations,
} from "./codemode-council.ts";
import shellExtension from "./index.ts";

function makeKvStore() {
  const m = new Map();
  return {
    get: (k) => m.get(k),
    set: (k, v) => { m.set(k, v); return v; },
  };
}

test("1. Provenance-clean, tail-first <founder_intent_spine> filters T3 agent messages, unpacks <assistant_citations>, and never chops newest human pivots off the bottom", () => {
  const citPrompt = [
    "<acp tokens=\"3.7K\" type=\"text\">m00073</acp>",
    "You are on the right track, push 20x higher. [assistant-quote-1]",
    "<assistant_citations>",
    JSON.stringify([
      {
        id: "assistant-quote-1",
        citation: {
          text: "Mandatory Phase-1 Stop Rule on >=6 props",
          comment: "Smart agents never stop lazily; they force premature closure over messy truth.",
        },
      },
    ]),
    "</assistant_citations>",
  ].join("\n");

  const unpacked = parseT3AssistantCitations(citPrompt.replace(/<acp[^>]*>m\d+<\/acp>\s*/, ""));
  assert.match(unpacked, /Smart agents never stop lazily/);
  assert.ok(!unpacked.includes("<assistant_citations>"));

  // T3 agent messages (with or without leading <acp> tags) must be classified as automated wakes
  const t3MsgWithAcp = `<acp tokens="2.1K" type="text">m00001</acp>\n[T3 Code: the agent in T3 thread "d2324956" sent this message, not the user.]\nDo W6B split.`;
  assert.equal(isSteerOrAutomatedWakeText(t3MsgWithAcp), true);

  const entries = [
    { type: "message", message: { role: "user", content: t3MsgWithAcp } },
    { type: "message", message: { role: "user", content: "Origin North Star: Build a 20x co-founder harness where quality is never traded for speed." } },
  ];
  for (let i = 2; i <= 9; i++) {
    entries.push({
      type: "message",
      message: {
        role: "user",
        content: `Historical exploration turn #${i}: ${"detailed middle architectural context ".repeat(14)}`,
      },
    });
  }
  entries.push({
    type: "message",
    message: { role: "user", content: "[T3 Code: the agent in T3 thread \"d2324956\" sent this message, not the user.]\nAuthorized 4 import repoints." },
  });
  entries.push({ type: "message", message: { role: "user", content: citPrompt } });

  const store = makeKvStore();
  const spine = extractSessionIntentSpine({ sessionManager: { getEntries: () => entries } }, 10, store);
  // 2 T3 agent messages excluded -> exactly 10 genuine human turns
  assert.equal(spine.totalHumanPrompts, 10);
  assert.ok(!spine.text.includes("Do W6B split"), "T3 agent message leaked into spine");
  assert.ok(!spine.text.includes("Authorized 4 import repoints"), "Mid-run T3 steer leaked into spine");

  const capsule = formatLivingIntentCapsule({ count: spine.count, totalHumanPrompts: 10, text: spine.text }, null, 1400);
  assert.ok(capsule.length <= 1450);
  assert.match(capsule, /\[Human #1\]: Origin North Star/);
  assert.match(capsule, /\[Human #10\]:[\s\S]*Smart agents never stop lazily/, `Newest human pivot must survive tail-first bounding:\n${capsule}`);
});

test("2. council.talk 1-on-1 interrogation, intent.bet evidence requirement + unprovedCoupling, neutral intent.disagree, and upgraded Helper Honesty Contract", async () => {
  const store = makeKvStore();
  const calls = [];
  const mockResponder = async (role, round) => {
    calls.push(`${role}:${round}`);
    return `${role}-reply-${round}`;
  };
  const ctx = {
    cwd: process.cwd(),
    model: { provider: "antigravity", id: "gemini-4-neon" },
    sessionManager: { getEntries: () => [{ type: "message", message: { role: "user", content: "De-bloat 7000L workspace cleanly" } }] },
  };

  const spar = await executeIntentSpar(
    {
      question: "How should we decompose DetailView.tsx (7092L) without creating a 16-prop-bag distributed monolith?",
      myHypothesis:
        "Thesis: keep cross-route writer draft lifetime at trip root while colocating leaf place-preview and filter interactions inside narrow domain owners; Doubt: dock renderer also reads placeDetailsState.",
      _mockResponder: mockResponder,
    },
    ctx,
    store,
  );
  assert.equal(spar.ok, true);
  assert.deepEqual(calls.sort(), ["inventor:1", "skeptic:1"]);

  // 1-on-1 council.talk pokes ONLY skeptic without broadcasting to inventor
  const talkRes = await executeCouncilTalk(
    {
      id: spar.id,
      seat: "skeptic",
      message: "If the parent dock also consumes renderPoiDetailPanel, what observation distinguishes root ownership from a narrow slot prop?",
      _mockResponder: mockResponder,
    },
    ctx,
    store,
  );
  assert.equal(talkRes.ok, true);
  assert.equal(talkRes.seat, "skeptic");
  assert.equal(talkRes.seatTurns, 2);
  assert.equal(calls.filter((c) => c.startsWith("inventor:")).length, 1, "1-on-1 talk must not broadcast to inventor");

  // intent.bet refuses status:"validated" without oracleUsed
  const unprovedValidation = executeIntentBet(
    {
      id: "B-1",
      bet: "Separate writer draft lifetime from map selection state",
      defaultRejected: "16-hook-bag WorkspaceLayout pass-through",
      killSignal: "Dirty writer draft lost across route switch",
      unprovedCoupling: "Whether all 32 workspace groups must share writerTripId mount lifetime",
      status: "validated",
    },
    ctx,
    store,
  );
  assert.equal(unprovedValidation.ok, false);
  assert.match(unprovedValidation.error, /oracleUsed/);

  const activeBet = executeIntentBet(
    {
      id: "B-1",
      bet: "Separate writer draft lifetime from map selection state",
      defaultRejected: "16-hook-bag WorkspaceLayout pass-through",
      killSignal: "Dirty writer draft lost across route switch",
      unprovedCoupling: "Whether all 32 workspace groups must share writerTripId mount lifetime",
    },
    ctx,
    store,
  );
  assert.equal(activeBet.ok, true);
  assert.equal(activeBet.bet.unprovedCoupling, "Whether all 32 workspace groups must share writerTripId mount lifetime");

  // intent.disagree without chosen stays neutral ("") instead of silently defaulting to optionA
  const dis = executeIntentDisagree(
    {
      id: "D-1",
      topic: "Pin hover preview controller lifetime",
      optionA: "Single shared map-wide preview controller",
      optionB: "Per-pin independent preview controller",
    },
    ctx,
    store,
  );
  assert.equal(dis.ok, true);
  assert.equal(dis.disagreement.chosen, "");
  assert.equal(dis.disagreement.resolved, false);

  // Verify [Helper Honesty Contract] in shell/index.ts no longer prompts "almost cut" graveyard
  const shellHandlers = new Map();
  shellExtension({
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    on(ev, fn) {
      const arr = shellHandlers.get(ev) ?? [];
      arr.push(fn);
      shellHandlers.set(ev, arr);
    },
    appendEntry() {},
    getAllTools() { return []; },
    getActiveTools() { return []; },
  });
  const spawnInput = { name: "arch-peer", task: "Design map state split" };
  for (const h of shellHandlers.get("tool_call") ?? []) {
    await h({ toolName: "subagent", toolCallId: "sa-call-1", input: spawnInput }, ctx);
  }
  assert.match(spawnInput.task, /Boldest high-ceiling bet & obstacle solved/);
  assert.ok(!spawnInput.task.includes("almost cut:"), `Defensive 'almost cut' prompt should be removed:\n${spawnInput.task}`);
});

test("3. write({ files }) supports 65-file atomic monolith decomposition batches (up to 120), completion-claim-gate strips Vitest browser URL ports & clears multi-file suites per-file, and money check uses local ±2L window", async () => {
  // 3a. 65-file atomic write batch (WT-6D hit old 24-file cap!)
  const dir = mkdtempSync(join(tmpdir(), "jeito-v6-write65-"));
  try {
    const toolsMap = new Map();
    jeitoCodeweavePiExtension({
      registerTool(def) { toolsMap.set(def.name, def); },
      registerCommand() {},
      registerShortcut() {},
      on() {},
      appendEntry() {},
    });
    const writeTool = toolsMap.get("write");
    const files65 = Array.from({ length: 65 }, (_, i) => ({
      path: `src/features/trip-detail/mod-${i + 1}.ts`,
      content: `export const PART_${i + 1} = ${i + 1};\n`,
    }));
    const wRes = await writeTool.execute("w-65", { cwd: dir, files: files65 }, undefined, undefined, { cwd: dir, toolCallId: "w-65" });
    assert.equal(Boolean(wRes.isError), false, wRes.content?.[0]?.text);
    assert.equal(wRes.structuredContent?.files?.length, 65);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3b. completion-claim-gate: Vitest Browser URL port strip + multi-file && per-file resolution
  const gate = createCompletionClaimGate();
  gate.observeToolResult({
    toolName: "edit",
    input: { input: "[frontend/src/DetailView.tsx#12345678]\nREPLACE 1:\n+export const x = 1;" },
    content: [{ type: "text", text: "[frontend/src/DetailView.tsx#12345678] -> [frontend/src/DetailView.tsx#87654321]" }],
    details: { files: [{ path: "frontend/src/DetailView.tsx", status: "edited" }] },
    isError: false,
  });

  // Vitest Browser stack trace with http://localhost:23316/Users/...
  gate.observeToolResult({
    toolName: "bash",
    input: {
      cwd: "frontend",
      command: "npx vitest run src/__tests__/A.browser.test.tsx && npx vitest run src/__tests__/B.browser.test.tsx",
    },
    content: [
      {
        type: "text",
        text: [
          "FAIL src/__tests__/A.browser.test.tsx",
          "  at http://localhost:23316/Users/apadron/repo/frontend/src/__tests__/A.browser.test.tsx:412:18",
        ].join("\n"),
      },
    ],
    details: { exitCode: 1 },
    isError: true,
  });

  const snapAfterFail = gate.snapshot();
  assert.ok(
    !snapAfterFail.unresolvedFailedTestFiles.some((f) => f.includes("23316/")),
    `Vitest browser port leaked into path: ${JSON.stringify(snapAfterFail.unresolvedFailedTestFiles)}`,
  );
  assert.equal(snapAfterFail.unresolvedBroadSuites.length, 1);

  // Now pass A.browser.test.tsx and B.browser.test.tsx individually (without --grep/-t narrowing)
  gate.observeToolResult({
    toolName: "bash",
    input: { cwd: "frontend", command: "npx vitest run src/__tests__/A.browser.test.tsx" },
    content: [{ type: "text", text: "✓ src/__tests__/A.browser.test.tsx (3 tests)" }],
    details: { exitCode: 0 },
    isError: false,
  });
  // After only A passes, B in the chained command hasn't been verified yet
  assert.equal(gate.snapshot().unresolvedBroadSuites.length, 1);

  gate.observeToolResult({
    toolName: "bash",
    input: { cwd: "frontend", command: "npx vitest run src/__tests__/B.browser.test.tsx" },
    content: [{ type: "text", text: "✓ src/__tests__/B.browser.test.tsx (5 tests)" }],
    details: { exitCode: 0 },
    isError: false,
  });
  const snapAfterBothPass = gate.snapshot();
  assert.equal(snapAfterBothPass.unresolvedFailedTestFiles.length, 0);
  assert.equal(snapAfterBothPass.unresolvedBroadSuites.length, 0, "Chained file list must clear once every constituent test file passes");
  assert.equal(snapAfterBothPass.unresolvedFlakySuites.length, 0);

  // 3c. Money scaling check: distant prop forwarding + layout math = false; local money math = true
  const uiForwardingLines = [
    "export function WorkspaceHeader({ tripCurrency, title }: Props) {",
    "  const label = title.trim();",
    "  const pad = 12;",
    "  const gap = 8;",
    "  const halfWidth = Math.round(panelWidth / 2);",
    "  return <HeaderBadge tripCurrency={tripCurrency} style={{ left: halfWidth }} />;",
    "}",
  ];
  assert.equal(hasMoneyScalingArithmetic(uiForwardingLines), false, "Unchanged prop forwarding + distant layout math must not false-trigger money hook");

  const realMoneyLines = [
    "export function applyFee(amountCents: number, bps: number) {",
    "  return Math.round((amountCents * bps) / 10_000);",
    "}",
  ];
  assert.equal(hasMoneyScalingArithmetic(realMoneyLines), true);
});
