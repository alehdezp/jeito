import assert from "node:assert/strict";
import test from "node:test";

import stallGuard, {
  CONTINUATION_CONTINUE_PROMPT,
  EMPTY_THINKING_CONTINUE_PROMPT,
  LENGTH_SPIRAL_CONTINUE_PROMPT,
  MANUAL_RETRY_CONTINUE_PROMPT,
  MAX_CONSECUTIVE_CONTINUATIONS,
  MAX_CONSECUTIVE_EMPTY_THINKING_STOPS,
  MAX_CONSECUTIVE_LENGTH_SPIRALS,
  MAX_CONSECUTIVE_PARTIAL_LENGTH,
  MAX_CONSECUTIVE_RESUMES,
  PARTIAL_LENGTH_CONTINUE_PROMPT,
  STALL_CONTINUE_PROMPT,
  THINKING_DEGENERATE_CLAUSE_MIN_CHARS,
  THINKING_DEGENERATE_CLAUSE_MIN_REPEATS,
  THINKING_DEGENERATE_CLAUSE_MIN_WORDS,
  THINKING_SPIRAL_CONTINUE_PROMPT,
  THINKING_SPIRAL_RUNAWAY_CHARS,
  THINKING_SPIRAL_RUNAWAY_MS,
  classifyStalledTurn,
  countDegenerateClauseRepeats,
  isReadOnlyToolProfile,
  newestAssistantTimestamp,
} from "./index.ts";
const STALL_ERROR =
  "Request was aborted\n\n[stall-watchdog-retry] provider returned error; treating stalled provider stream as retryable.";

function stallMessage(timestamp = 1000) {
  return {
    role: "assistant",
    content: [{ type: "thinking", thinking: "**Drafting root AGENT**" }],
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "gpt-6-astra",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    stopReason: "error",
    errorMessage: STALL_ERROR,
    timestamp,
  };
}

function progressMessage(timestamp = 2000) {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "gpt-6-astra",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
    stopReason: "toolUse",
    timestamp,
  };
}

function userAbortMessage(timestamp = 3000) {
  return {
    role: "assistant",
    content: [{ type: "thinking", thinking: "partial" }],
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "gpt-6-astra",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    stopReason: "aborted",
    errorMessage: "Request was aborted",
    timestamp,
  };
}

function userMessage() {
  return { role: "user", content: "continue", timestamp: 4000 };
}

function makeApi({ initialThinkingLevel = "high", activeTools } = {}) {
  const sent = [];
  const handlers = {};
  const commands = {};
  let thinkingLevel = initialThinkingLevel;
  const thinkingLevelChanges = [];
  const api = {
    on(event, handler) {
      handlers[event] = handler;
    },
    registerCommand(name, spec) {
      commands[name] = spec;
    },
    sendUserMessage(content, options) {
      sent.push({ content, options });
    },
    getThinkingLevel() {
      return thinkingLevel;
    },
    setThinkingLevel(level) {
      thinkingLevel = level;
      thinkingLevelChanges.push(level);
    },
  };
  if (activeTools !== undefined) {
    api.getActiveTools = () => activeTools;
  }
  return {
    sent,
    handlers,
    commands,
    thinkingLevelChanges,
    getThinkingLevel: () => thinkingLevel,
    api,
  };
}

/** Entries are in getBranch() path order: the system prompt first, the newest entry last. */
function makeCtx(messages, notifications = [], abortCalls = []) {
  return {
    abort() {
      abortCalls.push(Date.now());
    },
    sessionManager: {
      getBranch: () => messages.map((message) => ({ type: "message", message })),
    },
    ui: {
      notify(message, kind) {
        notifications.push({ message, kind });
      },
    },
  };
}

function settleOn(handlers, ctx, lastMessage) {
  handlers.agent_start?.({}, ctx);
  handlers.agent_end?.({ messages: [lastMessage] }, ctx);
  handlers.agent_settled?.({}, ctx);
}

test("classifies a watchdog-tagged stall as a stall", () => {
  assert.equal(classifyStalledTurn(stallMessage()), "stall");
});

test("never classifies a user abort as a stall", () => {
  assert.equal(classifyStalledTurn(userAbortMessage()), "progress");
});

test("classifies a completed turn as progress", () => {
  assert.equal(classifyStalledTurn(progressMessage()), "progress");
});

test("classifies a missing message as none", () => {
  assert.equal(classifyStalledTurn(undefined), "none");
});

test("newest assistant timestamp ignores trailing non-message entries", () => {
  const branch = [
    { type: "message", message: progressMessage(1000) },
    { type: "message", message: stallMessage(1234) },
    { type: "custom", customType: "harness-partner-lens" },
  ];
  assert.equal(newestAssistantTimestamp(branch), 1234);
});

test("newest assistant timestamp is undefined when a user message is last", () => {
  const branch = [
    { type: "message", message: stallMessage(1000) },
    { type: "message", message: userMessage() },
  ];
  assert.equal(newestAssistantTimestamp(branch), undefined);
});

// A real branch opens with the system prompt, so a helper that stops at the first
// non-assistant message returns undefined and the guard never resumes.
test("newest assistant timestamp resolves on a branch that opens with system and user messages", () => {
  const branch = [
    { type: "session", id: "session-1" },
    { type: "message", message: { role: "system", content: "You are Pi.", timestamp: 900 } },
    { type: "message", message: { role: "user", content: "do the thing", timestamp: 950 } },
    { type: "message", message: stallMessage(1234) },
  ];
  assert.equal(newestAssistantTimestamp(branch), 1234);
});

test("settling on a stalled turn resumes the session once", () => {
  const { sent, handlers, api } = makeApi();
  const stall = stallMessage();
  const ctx = makeCtx([stall]);
  stallGuard(api);
  settleOn(handlers, ctx, stall);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, STALL_CONTINUE_PROMPT);
  assert.equal(sent[0].options.deliverAs, "followUp");
});

test("settling resumes a stall recorded on a branch that opens with the system prompt", () => {
  const { sent, handlers, api } = makeApi();
  const stall = stallMessage();
  const ctx = makeCtx([
    { role: "system", content: "You are Pi.", timestamp: 900 },
    { role: "user", content: "do the thing", timestamp: 950 },
    stall,
  ]);
  stallGuard(api);
  settleOn(handlers, ctx, stall);
  assert.equal(sent.length, 1);
});

test("does not resume when the session already moved past the stall", () => {
  const { sent, handlers, api } = makeApi();
  const stall = stallMessage();
  const ctx = makeCtx([stall, userMessage()]);
  stallGuard(api);
  settleOn(handlers, ctx, stall);
  assert.equal(sent.length, 0);
});

test("does not resume an untagged abort", () => {
  const { sent, handlers, api } = makeApi();
  const aborted = userAbortMessage();
  const ctx = makeCtx([aborted]);
  stallGuard(api);
  settleOn(handlers, ctx, aborted);
  assert.equal(sent.length, 0);
});

test("stops after the cap and warns once instead of looping", () => {
  const { sent, handlers, api } = makeApi();
  const stall = stallMessage();
  const notifications = [];
  const ctx = makeCtx([stall], notifications);
  stallGuard(api);
  for (let i = 0; i < MAX_CONSECUTIVE_RESUMES + 2; i += 1) {
    settleOn(handlers, ctx, stall);
  }
  assert.equal(sent.length, MAX_CONSECUTIVE_RESUMES);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].kind, "warning");
});

test("progress resets the resume bound", () => {
  const { sent, handlers, api } = makeApi();
  const stall = stallMessage();
  const progress = progressMessage();
  const ctx = makeCtx([stall]);
  stallGuard(api);
  for (let i = 0; i < MAX_CONSECUTIVE_RESUMES; i += 1) {
    settleOn(handlers, ctx, stall);
  }
  assert.equal(sent.length, MAX_CONSECUTIVE_RESUMES);
  settleOn(handlers, ctx, progress);
  assert.equal(sent.length, MAX_CONSECUTIVE_RESUMES);
  settleOn(handlers, ctx, stall);
  assert.equal(sent.length, MAX_CONSECUTIVE_RESUMES + 1);
});

test("input from a human resets the resume bound", () => {
  const { sent, handlers, api } = makeApi();
  const stall = stallMessage();
  const ctx = makeCtx([stall]);
  stallGuard(api);
  for (let i = 0; i < MAX_CONSECUTIVE_RESUMES; i += 1) {
    settleOn(handlers, ctx, stall);
  }
  handlers.input?.({ type: "input", text: "continue", source: "interactive" }, ctx);
  settleOn(handlers, ctx, stall);
  assert.equal(sent.length, MAX_CONSECUTIVE_RESUMES + 1);
});

test("our own continuation does not reset the resume bound", () => {
  const { sent, handlers, api } = makeApi();
  const stall = stallMessage();
  const ctx = makeCtx([stall]);
  stallGuard(api);
  for (let i = 0; i < MAX_CONSECUTIVE_RESUMES; i += 1) {
    settleOn(handlers, ctx, stall);
    handlers.input?.({ type: "input", text: STALL_CONTINUE_PROMPT, source: "extension" }, ctx);
  }
  settleOn(handlers, ctx, stall);
  assert.equal(sent.length, MAX_CONSECUTIVE_RESUMES);
});

test("a new session resets the resume bound", () => {
  const { sent, handlers, api } = makeApi();
  const stall = stallMessage();
  const ctx = makeCtx([stall]);
  stallGuard(api);
  for (let i = 0; i < MAX_CONSECUTIVE_RESUMES; i += 1) {
    settleOn(handlers, ctx, stall);
  }
  handlers.session_start?.({}, ctx);
  settleOn(handlers, ctx, stall);
  assert.equal(sent.length, MAX_CONSECUTIVE_RESUMES + 1);
});

test("breaks runaway stopReason:length thinking spirals on both internal retry (before_agent_start) and settled fallback", () => {
  const { sent, handlers, api } = makeApi();
  stallGuard(api);
  const lengthSpiral = {
    role: "assistant",
    content: [{ type: "thinking", thinking: "x".repeat(5000) }],
    stopReason: "length",
    timestamp: 5000,
  };
  assert.equal(classifyStalledTurn(lengthSpiral), "length_spiral");
  // A truncated turn that ALREADY emitted a toolCall is normal progress, not a pure thinking spiral.
  assert.equal(
    classifyStalledTurn({
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }],
      stopReason: "length",
      timestamp: 5001,
    }),
    "progress",
  );

  // Path 1a: Real Pi internal `isRecoverableLength` -> `agent.continue()` fires `context` (NOT `before_agent_start`)
  handlers.turn_end?.({ message: lengthSpiral });
  const ctxOut = handlers.context?.({
    type: "context",
    messages: [{ role: "user", content: [{ type: "text", text: "debug window" }], timestamp: 1 }],
  });
  assert.ok(ctxOut?.messages, "context hook must return updated messages");
  assert.match(JSON.stringify(ctxOut.messages), /\[stall-guard: output-limit recovery\]/);
  assert.equal(handlers.context?.({ type: "context", messages: ctxOut.messages }), undefined);

  // Path 1b: Fallback if `before_agent_start` fires first
  handlers.turn_end?.({ message: lengthSpiral });
  const injected = handlers.before_agent_start?.({});
  assert.equal(injected?.message?.content, LENGTH_SPIRAL_CONTINUE_PROMPT);
  assert.equal(handlers.before_agent_start?.({}), undefined);
  // Path 2: After Pi's 1-retry cap exhausts, agent_settled resumes bounded to MAX_CONSECUTIVE_LENGTH_SPIRALS
  const notifications = [];
  const ctx = makeCtx([lengthSpiral], notifications);
  for (let i = 0; i < MAX_CONSECUTIVE_LENGTH_SPIRALS + 2; i += 1) {
    settleOn(handlers, ctx, lengthSpiral);
    handlers.input?.({ type: "input", text: LENGTH_SPIRAL_CONTINUE_PROMPT, source: "extension" }, ctx);
  }
  assert.equal(sent.length, MAX_CONSECUTIVE_LENGTH_SPIRALS);
  assert.equal(sent[0].content, LENGTH_SPIRAL_CONTINUE_PROMPT);
  assert.equal(notifications.length, 1);
});

const DEGENERATE_CLAUSE =
  "We must re-verify the exact boundary condition before emitting any output here.";

function makeAnalyticalSelfCorrectionText(count = 12) {
  const phrases = [
    "Wait, no — let me check the invariant across module boundaries carefully. ",
    "Actually, wait — the cache key includes the epoch revision so stale entries cannot collide. ",
    "Let me re-read the exact caller contract before proposing a structural refactor. ",
    "On second thought, unifying the retry budget removes an entire class of races. ",
    "Let me recalculate the p99 latency bound under 4 concurrent writers. ",
  ];
  let out = "";
  for (let i = 0; i < count; i += 1) {
    out += `${phrases[i % phrases.length]}Step ${i} considers unique constraint #${i * 17}.\n`;
  }
  return out;
}

function makeDegenerateSuffix(repeats = THINKING_DEGENERATE_CLAUSE_MIN_REPEATS, clause = DEGENERATE_CLAUSE) {
  return Array.from({ length: repeats }, () => clause).join("\n");
}

function streamDegenerateLoop(
  handlers,
  ctx,
  advanceClock,
  chars = THINKING_SPIRAL_RUNAWAY_CHARS,
  ms = THINKING_SPIRAL_RUNAWAY_MS,
  repeats = THINKING_DEGENERATE_CLAUSE_MIN_REPEATS,
  clause = DEGENERATE_CLAUSE,
) {
  handlers.agent_start?.({}, ctx);
  handlers.turn_start?.({}, ctx);
  handlers.message_start?.({ message: { role: "assistant" } }, ctx);
  handlers.message_update?.({ assistantMessageEvent: { type: "thinking_start" } }, ctx);
  const suffix = makeDegenerateSuffix(repeats, clause);
  const bodyLen = Math.max(100, chars - suffix.length);
  // First thinking_delta anchors firstThinkingAt
  handlers.message_update?.(
    { assistantMessageEvent: { type: "thinking_delta", delta: `${"x".repeat(bodyLen)}\n` } },
    ctx,
  );
  advanceClock(ms);
  handlers.message_update?.(
    { assistantMessageEvent: { type: "thinking_delta", delta: suffix } },
    ctx,
  );
}

test("Piece A: deep analytical reasoning with self-correction phrases (90s/36K and even 250s/110K) is NEVER aborted and NEVER downgrades thinkingLevel", () => {
  assert.equal(THINKING_DEGENERATE_CLAUSE_MIN_CHARS, 45);
  assert.equal(THINKING_DEGENERATE_CLAUSE_MIN_WORDS, 7);
  assert.equal(THINKING_DEGENERATE_CLAUSE_MIN_REPEATS, 5);
  assert.equal(
    countDegenerateClauseRepeats(
      "Wait, no. Actually, wait. Let me re-read. On second thought, let me recalculate.",
    ),
    0,
  );

  let clock = 1_000_000;
  const { handlers, thinkingLevelChanges, getThinkingLevel, api } = makeApi({
    initialThinkingLevel: "high",
    activeTools: ["read", "edit", "bash"],
  });
  stallGuard(api, { now: () => clock });
  const abortCalls = [];
  const ctx = makeCtx([], [], abortCalls);

  handlers.agent_start?.({}, ctx);
  handlers.turn_start?.({}, ctx);
  handlers.message_start?.({ message: { role: "assistant" } }, ctx);
  handlers.message_update?.({ assistantMessageEvent: { type: "thinking_start" } }, ctx);

  // 45,000 chars over 120s with 15 analytical self-correction pivots -> NEVER aborted!
  for (let i = 0; i < 30; i += 1) {
    handlers.message_update?.(
      { assistantMessageEvent: { type: "thinking_delta", delta: `Chunk ${i}: ${"a".repeat(1_400)}\n` } },
      ctx,
    );
    clock += 4_000;
  }
  handlers.message_update?.(
    { assistantMessageEvent: { type: "thinking_delta", delta: makeAnalyticalSelfCorrectionText(15) } },
    ctx,
  );
  assert.equal(abortCalls.length, 0, "90s-120s deep reasoning with analytical pivots must NEVER abort");

  // Push past 110,000 chars and 260s with heavy analytical self-correction -> STILL NEVER aborted!
  clock += 140_000;
  handlers.message_update?.(
    {
      assistantMessageEvent: {
        type: "thinking_delta",
        delta: "b".repeat(65_000) + makeAnalyticalSelfCorrectionText(20),
      },
    },
    ctx,
  );
  assert.equal(abortCalls.length, 0, "110K-char / 260s non-repeating analytical thinking must NEVER abort");
  assert.deepEqual(thinkingLevelChanges, [], "setThinkingLevel must NEVER be called");
  assert.equal(getThinkingLevel(), "high");
});

test("Wave H1: prefill wait before first thinking_delta does NOT count toward thinkingElapsedMs", () => {
  let clock = 1_500_000;
  const { handlers, api } = makeApi({ initialThinkingLevel: "high", activeTools: ["read", "edit"] });
  stallGuard(api, { now: () => clock });
  const abortCalls = [];
  const ctx = makeCtx([], [], abortCalls);

  handlers.agent_start?.({}, ctx);
  handlers.turn_start?.({}, ctx);
  handlers.message_start?.({ message: { role: "assistant" } }, ctx);
  handlers.message_update?.({ assistantMessageEvent: { type: "thinking_start" } }, ctx);

  // Simulate 300s TTFT prefill latency BEFORE the first thinking_delta arrives!
  clock += 300_000;

  // First thinking_delta arrives with 98K chars + 6 verbatim repeats: thinkingElapsedMs is 0ms, NOT 300,000ms!
  handlers.message_update?.(
    { assistantMessageEvent: { type: "thinking_delta", delta: "x".repeat(98_000) + makeDegenerateSuffix(6) } },
    ctx,
  );
  assert.equal(abortCalls.length, 0, "prefill wait before first thinking_delta must NOT trigger abort");

  // 239s after first thinking_delta -> still under 240s threshold
  clock += THINKING_SPIRAL_RUNAWAY_MS - 1_000;
  handlers.message_update?.(
    { assistantMessageEvent: { type: "thinking_delta", delta: `\n${DEGENERATE_CLAUSE}` } },
    ctx,
  );
  assert.equal(abortCalls.length, 0, "239s after first thinking_delta must still not abort");

  // 240s after first thinking_delta -> NOW triggers degenerate loop valve!
  clock += 1_000;
  handlers.message_update?.(
    { assistantMessageEvent: { type: "thinking_delta", delta: `\n${DEGENERATE_CLAUSE}` } },
    ctx,
  );
  assert.equal(
    abortCalls.length,
    1,
    "240s after first thinking_delta with >=96K chars and >=5 verbatim clause repeats must abort",
  );
});

test("Wave H1: read-only / co-thinking sessions (no edit & no write) disable mid-stream thinking aborts completely and prompts never mention bash", () => {
  assert.equal(isReadOnlyToolProfile(["read", "grep", "refs", "docs_search"]), true);
  assert.equal(isReadOnlyToolProfile(["read", "edit"]), false);
  assert.equal(isReadOnlyToolProfile(["read", "write"]), false);
  assert.equal(isReadOnlyToolProfile(undefined), false);
  assert.equal(/\bbash\b/i.test(THINKING_SPIRAL_CONTINUE_PROMPT), false, "recovery prompt must not mention bash");
  assert.equal(/\bbash\b/i.test(LENGTH_SPIRAL_CONTINUE_PROMPT), false, "length recovery prompt must not mention bash");

  // Read-only session via pi.getActiveTools()
  {
    let clock = 1_800_000;
    const { handlers, api } = makeApi({ initialThinkingLevel: "high", activeTools: ["read", "grep", "refs"] });
    stallGuard(api, { now: () => clock });
    const abortCalls = [];
    const ctx = makeCtx([], [], abortCalls);

    streamDegenerateLoop(handlers, ctx, (dt) => { clock += dt; }, THINKING_SPIRAL_RUNAWAY_CHARS + 10_000, THINKING_SPIRAL_RUNAWAY_MS + 10_000, 8);
    assert.equal(abortCalls.length, 0, "read-only session must NEVER mid-stream abort deep reasoning");
  }

  // Read-only session via before_agent_start systemPromptOptions.selectedTools
  {
    let clock = 1_900_000;
    const { handlers, api } = makeApi({ initialThinkingLevel: "high" });
    stallGuard(api, { now: () => clock });
    const abortCalls = [];
    const ctx = makeCtx([], [], abortCalls);
    handlers.before_agent_start?.({ systemPromptOptions: { selectedTools: ["read", "grep", "docs_search"] } }, ctx);

    streamDegenerateLoop(handlers, ctx, (dt) => { clock += dt; }, THINKING_SPIRAL_RUNAWAY_CHARS + 5_000, THINKING_SPIRAL_RUNAWAY_MS + 5_000, 8);
    assert.equal(abortCalls.length, 0, "read-only selectedTools profile must NEVER mid-stream abort");
  }
});

test("Piece A: ultra-strict degenerate loop valve (>=96K/240s + >=5 exact verbatim repeats of >=45-char/>=7-word clause) resumes at EXACT same thinkingLevel (setThinkingLevel NEVER called)", async () => {
  // Sub-threshold checks: 4 repeats (<5) or short clause (<45 chars / <7 words) must NEVER abort
  for (const [repeats, clause, label] of [
    [4, DEGENERATE_CLAUSE, "4 repeats (<5) must not abort"],
    [10, "Let me check this again.", "short <45-char/<7-word clause must not abort"],
  ]) {
    let clock = 2_000_000;
    const { handlers, thinkingLevelChanges, api } = makeApi({
      initialThinkingLevel: "high",
      activeTools: ["read", "edit", "bash"],
    });
    stallGuard(api, { now: () => clock });
    const abortCalls = [];
    const ctx = makeCtx([], [], abortCalls);
    streamDegenerateLoop(handlers, ctx, (dt) => { clock += dt; }, THINKING_SPIRAL_RUNAWAY_CHARS + 5_000, THINKING_SPIRAL_RUNAWAY_MS + 10_000, repeats, clause);
    assert.equal(abortCalls.length, 0, label);
    assert.deepEqual(thinkingLevelChanges, []);
  }

  // Exact >=5 verbatim repeats after >=96K/240s aborts and resumes WITHOUT ever touching thinkingLevel!
  let clock = 2_500_000;
  const { sent, handlers, thinkingLevelChanges, getThinkingLevel, api } = makeApi({
    initialThinkingLevel: "xhigh",
    activeTools: ["read", "edit", "bash"],
  });
  stallGuard(api, { now: () => clock });

  const branchMessages = [];
  const notifications = [];
  const abortCalls = [];
  const ctx = makeCtx(branchMessages, notifications, abortCalls);

  const triggerRunaway = async (ts) => {
    streamDegenerateLoop(
      handlers,
      ctx,
      (dt) => { clock += dt; },
      THINKING_SPIRAL_RUNAWAY_CHARS,
      THINKING_SPIRAL_RUNAWAY_MS,
      THINKING_DEGENERATE_CLAUSE_MIN_REPEATS,
    );
    const aborted = userAbortMessage(ts);
    branchMessages.push(aborted);
    handlers.turn_end?.({ message: aborted }, ctx);
    handlers.agent_end?.({ messages: [aborted] }, ctx);
    await handlers.agent_settled?.({}, ctx);
    handlers.input?.({ type: "input", text: THINKING_SPIRAL_CONTINUE_PROMPT, source: "extension" }, ctx);
  };

  // Spiral #1: aborts & resumes, thinkingLevel stays "xhigh" (0 setThinkingLevel calls!)
  await triggerRunaway(10_001);
  assert.equal(abortCalls.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, THINKING_SPIRAL_CONTINUE_PROMPT);
  assert.equal(sent[0].options.deliverAs, "followUp");
  assert.equal(getThinkingLevel(), "xhigh");
  assert.deepEqual(thinkingLevelChanges, [], "setThinkingLevel must NEVER be called on spiral #1");

  // Spiral #2: aborts & resumes, thinkingLevel STILL "xhigh" (0 setThinkingLevel calls!)
  await triggerRunaway(10_002);
  assert.equal(abortCalls.length, 2);
  assert.equal(sent.length, 2);
  assert.equal(getThinkingLevel(), "xhigh");
  assert.deepEqual(thinkingLevelChanges, [], "setThinkingLevel must NEVER be called on spiral #2");

  // Spiral #3: cap MAX_CONSECUTIVE_LENGTH_SPIRALS (2) reached -> must NOT abort a 3rd time!
  streamDegenerateLoop(handlers, ctx, (dt) => { clock += dt; }, THINKING_SPIRAL_RUNAWAY_CHARS + 5_000, THINKING_SPIRAL_RUNAWAY_MS + 10_000, 6);
  assert.equal(abortCalls.length, MAX_CONSECUTIVE_LENGTH_SPIRALS, "must not abort beyond MAX_CONSECUTIVE_LENGTH_SPIRALS");
  assert.equal(getThinkingLevel(), "xhigh");
  assert.deepEqual(thinkingLevelChanges, [], "setThinkingLevel must NEVER be called under any condition");
});

test("Wave H1 safety invariants: human Ctrl+C NEVER auto-resumes, toolCall/text disarms, and Carbon BLOCKER-6 guarantees hold", async () => {
  // 1. Human Ctrl+C (aborted without watchdogAbortPending)
  {
    let clock = 4_000_000;
    const { sent, handlers, getThinkingLevel, api } = makeApi({ initialThinkingLevel: "high" });
    stallGuard(api, { now: () => clock });
    const aborted = userAbortMessage(clock + 10_000);
    const abortCalls = [];
    const ctx = makeCtx([aborted], [], abortCalls);

    handlers.agent_start?.({}, ctx);
    handlers.turn_start?.({}, ctx);
    handlers.message_update?.({ assistantMessageEvent: { type: "thinking_delta", delta: "a".repeat(8_000) } }, ctx);
    clock += 15_000;
    assert.equal(abortCalls.length, 0);
    handlers.turn_end?.({ message: aborted }, ctx);
    handlers.agent_end?.({ messages: [aborted] }, ctx);
    await handlers.agent_settled?.({}, ctx);
    assert.equal(sent.length, 0, "human Ctrl+C must NEVER auto-resume");
    assert.equal(getThinkingLevel(), "high", "human Ctrl+C must NEVER alter thinkingLevel");
  }

  // 2. Turn that emitted a toolCall (or visible text) disarms the watchdog completely
  for (const disarmEvent of [
    { type: "toolcall_start" },
    { type: "text_delta", delta: "Here is the root cause:" },
  ]) {
    let clock = 6_000_000;
    const { handlers, api } = makeApi({ initialThinkingLevel: "high" });
    stallGuard(api, { now: () => clock });
    const abortCalls = [];
    const ctx = makeCtx([], [], abortCalls);

    handlers.agent_start?.({}, ctx);
    handlers.turn_start?.({}, ctx);
    handlers.message_update?.({ assistantMessageEvent: { type: "thinking_delta", delta: "r".repeat(20_000) } }, ctx);
    handlers.message_update?.({ assistantMessageEvent: disarmEvent }, ctx);
    clock += 260_000;
    handlers.message_update?.(
      { assistantMessageEvent: { type: "thinking_delta", delta: "r".repeat(80_000) + makeDegenerateSuffix(8) } },
      ctx,
    );
    assert.equal(abortCalls.length, 0, `disarm event ${disarmEvent.type} must prevent false abort`);
  }

  // 3. Back-to-back turn clears stale watchdogAbortPending so next turn's human Ctrl+C is NEVER auto-resumed
  {
    let clock = 8_000_000;
    const { sent, handlers, api } = makeApi({ initialThinkingLevel: "high" });
    stallGuard(api, { now: () => clock });
    const branchMessages = [];
    const abortCalls = [];
    const ctx = makeCtx(branchMessages, [], abortCalls);

    streamDegenerateLoop(handlers, ctx, (dt) => { clock += dt; });
    assert.equal(abortCalls.length, 1);

    handlers.agent_start?.({}, ctx);
    handlers.turn_start?.({}, ctx);
    const humanAbort = userAbortMessage(clock + 500);
    branchMessages.push(humanAbort);
    handlers.turn_end?.({ message: humanAbort }, ctx);
    handlers.agent_end?.({ messages: [humanAbort] }, ctx);
    await handlers.agent_settled?.({}, ctx);
    assert.equal(sent.length, 0, "stale watchdogAbortPending must NOT leak across turns to auto-resume human Ctrl+C");
  }

  // 4. sendUserMessage throwing rethrows cleanly without ever modifying thinkingLevel
  {
    let clock = 11_000_000;
    const harness = makeApi({ initialThinkingLevel: "high" });
    harness.api.sendUserMessage = () => {
      throw new Error("sendUserMessage transport failed");
    };
    stallGuard(harness.api, { now: () => clock });
    const branchMessages = [];
    const abortCalls = [];
    const ctx = makeCtx(branchMessages, [], abortCalls);

    streamDegenerateLoop(harness.handlers, ctx, (dt) => { clock += dt; });
    const aborted = userAbortMessage(clock + 100);
    branchMessages.push(aborted);
    harness.handlers.turn_end?.({ message: aborted }, ctx);
    harness.handlers.agent_end?.({ messages: [aborted] }, ctx);
    await assert.rejects(
      () => harness.handlers.agent_settled?.({}, ctx),
      /sendUserMessage transport failed/,
    );
    assert.equal(harness.getThinkingLevel(), "high");
    assert.deepEqual(harness.thinkingLevelChanges, []);
  }
});

test("BLOCKER-H1-1: isReadOnlyToolProfile treats edit/write/bash as mutating, read-only codemode (without edit/write/bash) as read-only, and ctx.getActiveTools() === [] overrides stale lastSelectedToolNames", () => {
  assert.equal(isReadOnlyToolProfile(["read", "grep", "bash"]), false, "bash is executing/mutating");
  assert.equal(isReadOnlyToolProfile(["read", "grep", "codemode"]), true, "codemode without edit/write/bash is read-only (matching guidepin)");
  assert.equal(isReadOnlyToolProfile(["read", "grep", "codemode", "edit"]), false, "codemode + edit is mutating");
  assert.equal(isReadOnlyToolProfile(["read", "grep", "codemode", "bash"]), false, "codemode + bash is mutating");
  assert.equal(isReadOnlyToolProfile(["read", "grep", "edit"]), false);
  assert.equal(isReadOnlyToolProfile(["read", "grep", "write"]), false);
  assert.equal(isReadOnlyToolProfile(["read", "grep", "Bash"]), false, "case-insensitive mutating check");
  assert.equal(isReadOnlyToolProfile(["read", "grep", "CodeMode"]), true, "case-insensitive read-only codemode check");
  assert.equal(isReadOnlyToolProfile([]), false, "empty tool list is not a read-only profile");
  assert.equal(isReadOnlyToolProfile(["read", "grep", "refs", "docs_search"]), true);

  // Read-only profile with codemode (no edit/write/bash) IS treated as read-only -> exempted from mid-stream thinking abort
  {
    let clock = 12_000_000;
    const { handlers, api } = makeApi({ initialThinkingLevel: "high", activeTools: ["read", "grep", "codemode"] });
    stallGuard(api, { now: () => clock });
    const abortCalls = [];
    const ctx = makeCtx([], [], abortCalls);
    streamDegenerateLoop(handlers, ctx, (dt) => { clock += dt; });
    assert.equal(abortCalls.length, 0, "read-only codemode profile (no edit/write/bash) should be exempted as read-only");
  }

  // Explicit ctx.getActiveTools() === [] overrides stale read-only lastSelectedToolNames
  {
    let clock = 13_000_000;
    const { handlers, api } = makeApi({ initialThinkingLevel: "high" });
    stallGuard(api, { now: () => clock });
    const abortCalls = [];
    const ctx = {
      ...makeCtx([], [], abortCalls),
      getActiveTools: () => [],
    };
    handlers.before_agent_start?.({ systemPromptOptions: { selectedTools: ["read", "grep"] } }, ctx);
    streamDegenerateLoop(handlers, ctx, (dt) => { clock += dt; });
    assert.equal(abortCalls.length, 1, "explicit empty ctx.getActiveTools() must override stale read-only lastSelectedToolNames");
  }

  // Absent ctx.getActiveTools (undefined) still falls back to lastSelectedToolNames
  {
    let clock = 14_000_000;
    const { handlers, api } = makeApi({ initialThinkingLevel: "high" });
    stallGuard(api, { now: () => clock });
    const abortCalls = [];
    const ctx = makeCtx([], [], abortCalls);
    handlers.before_agent_start?.({ systemPromptOptions: { selectedTools: ["read", "grep"] } }, ctx);
    streamDegenerateLoop(handlers, ctx, (dt) => { clock += dt; });
    assert.equal(abortCalls.length, 0, "absent ctx.getActiveTools must fall back to read-only lastSelectedToolNames");
  }
});

test("Micro-drag 4: bounded auto-resume on upstream 'Provider stopped with: CONTINUATION' (<=2 consecutive, resets on tool/text progress, never on Ctrl+C)", () => {
  const continuationMessage = (timestamp = 20_000) => ({
    role: "assistant",
    content: [{ type: "thinking", thinking: "x".repeat(55_000) }],
    stopReason: "error",
    errorMessage: "Provider stopped with: CONTINUATION",
    timestamp,
  });

  assert.equal(classifyStalledTurn(continuationMessage()), "continuation");
  // Human Ctrl+C (stopReason: "aborted") must NEVER classify as continuation even if errorMessage mentions it
  assert.equal(
    classifyStalledTurn({
      role: "assistant",
      content: [{ type: "thinking", thinking: "partial" }],
      stopReason: "aborted",
      errorMessage: "Provider stopped with: CONTINUATION",
      timestamp: 20_001,
    }),
    "progress",
  );
  assert.equal(/\bbash\b/i.test(CONTINUATION_CONTINUE_PROMPT), false);
  assert.match(CONTINUATION_CONTINUE_PROMPT, /Upstream stream hit CONTINUATION limit mid-thought/);

  // Bounded at MAX_CONSECUTIVE_CONTINUATIONS (2), warns once on 3rd consecutive hit
  const { sent, handlers, api } = makeApi();
  stallGuard(api);
  const cont1 = continuationMessage(20_010);
  const notifications = [];
  const ctx = makeCtx([cont1], notifications);

  for (let i = 0; i < MAX_CONSECUTIVE_CONTINUATIONS + 2; i += 1) {
    settleOn(handlers, ctx, cont1);
    handlers.input?.({ type: "input", text: CONTINUATION_CONTINUE_PROMPT, source: "extension" }, ctx);
  }
  assert.equal(MAX_CONSECUTIVE_CONTINUATIONS, 2);
  assert.equal(sent.length, 2, "must cap consecutive CONTINUATION resumes at 2");
  assert.equal(sent[0].content, CONTINUATION_CONTINUE_PROMPT);
  assert.equal(sent[0].options.deliverAs, "followUp");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].kind, "warning");

  // Mid-run toolCall progress on turn_end resets the consecutive CONTINUATION bound!
  handlers.turn_end?.({ message: progressMessage(20_020) }, ctx);
  settleOn(handlers, ctx, cont1);
  assert.equal(sent.length, 3, "toolCall progress on turn_end must reset consecutive CONTINUATION counter");

  // Visible text progress on turn_end also resets the bound!
  handlers.turn_end?.({
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Found root cause in app/merger.py." }],
      stopReason: "stop",
      timestamp: 20_030,
    },
  }, ctx);
  settleOn(handlers, ctx, cont1);
  assert.equal(sent.length, 4, "visible text progress on turn_end must reset consecutive CONTINUATION counter");
});

test("Minor polish: countDegenerateClauseRepeats also splits semicolon and em-dash run-on repeats", () => {
  const clause = "Wait let me double check the exact token offset calculation again";
  assert.equal(countDegenerateClauseRepeats(Array(5).fill(clause).join("; ")), 5);
  assert.equal(countDegenerateClauseRepeats(Array(5).fill(clause).join(" — ")), 5);
});

test("Phase A: bounded partial-output stopReason:length continuation (max 3, resets on normal stop/toolUse)", () => {
  assert.equal(MAX_CONSECUTIVE_PARTIAL_LENGTH, 3);
  const partialLengthMsg = (timestamp = 30_000) => ({
    role: "assistant",
    content: [{ type: "text", text: "Here is the first half of the analysis..." }],
    stopReason: "length",
    timestamp,
  });
  assert.equal(classifyStalledTurn(partialLengthMsg()), "length_partial");

  const { sent, handlers, api } = makeApi();
  stallGuard(api);
  const msg = partialLengthMsg(30_010);
  const notifications = [];
  const ctx = makeCtx([msg], notifications);

  for (let i = 0; i < MAX_CONSECUTIVE_PARTIAL_LENGTH + 2; i += 1) {
    settleOn(handlers, ctx, msg);
    handlers.input?.({ type: "input", text: PARTIAL_LENGTH_CONTINUE_PROMPT, source: "extension" }, ctx);
  }
  assert.equal(sent.length, 3, "must cap consecutive partial-length continuations at 3");
  assert.equal(sent[0].content, PARTIAL_LENGTH_CONTINUE_PROMPT);
  assert.equal(sent[0].options.deliverAs, "followUp");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].kind, "warning");

  // Normal toolUse progress resets the partial-length bound
  handlers.turn_end?.({ message: progressMessage(30_020) }, ctx);
  settleOn(handlers, ctx, msg);
  assert.equal(sent.length, 4);

  // Normal visible stop resets the partial-length bound
  handlers.turn_end?.({
    message: {
      role: "assistant",
      content: [{ type: "text", text: "All done." }],
      stopReason: "stop",
      timestamp: 30_030,
    },
  }, ctx);
  settleOn(handlers, ctx, msg);
  assert.equal(sent.length, 5);
});

test("Phase A: 1-shot recovery nudge when assistant stops with thinking blocks only (0 text, 0 toolCalls)", () => {
  assert.equal(MAX_CONSECUTIVE_EMPTY_THINKING_STOPS, 1);
  const emptyThinkingMsg = (timestamp = 40_000) => ({
    role: "assistant",
    content: [{ type: "thinking", thinking: "Let me plan the answer carefully..." }],
    stopReason: "stop",
    timestamp,
  });
  assert.equal(classifyStalledTurn(emptyThinkingMsg()), "empty_thinking_stop");
  // Visible text with thinking is normal progress, NEVER empty_thinking_stop
  assert.equal(
    classifyStalledTurn({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan" },
        { type: "text", text: "Final answer." },
      ],
      stopReason: "stop",
      timestamp: 40_001,
    }),
    "progress",
  );

  const { sent, handlers, api } = makeApi();
  stallGuard(api);
  const msg = emptyThinkingMsg(40_010);
  const notifications = [];
  const ctx = makeCtx([msg], notifications);

  // 1st empty thinking stop -> 1-shot nudge
  settleOn(handlers, ctx, msg);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, EMPTY_THINKING_CONTINUE_PROMPT);
  assert.equal(sent[0].options.deliverAs, "followUp");

  // 2nd consecutive empty thinking stop -> stops and warns once (strict 1-shot)
  handlers.input?.({ type: "input", text: EMPTY_THINKING_CONTINUE_PROMPT, source: "extension" }, ctx);
  settleOn(handlers, ctx, msg);
  assert.equal(sent.length, 1);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].kind, "warning");
});

test("Phase A: /retry slash command retries errored/stalled turns safely and refuses clean completed turns without a note", async () => {
  const { sent, commands, handlers, api } = makeApi();
  stallGuard(api);
  assert.ok(commands.retry, "/retry command must be registered");

  // 1. Clean completed turn with no note -> refuses politely without sending message
  const cleanMsg = {
    role: "assistant",
    content: [{ type: "text", text: "Done." }],
    stopReason: "stop",
    timestamp: 50_001,
  };
  const cleanNotes = [];
  await commands.retry.handler("", { ...makeCtx([cleanMsg], cleanNotes), isIdle: () => true });
  assert.equal(sent.length, 0);
  assert.equal(cleanNotes.length, 1);
  assert.equal(cleanNotes[0].kind, "info");

  // 2. Active run -> refuses while busy
  const busyNotes = [];
  handlers.agent_start?.({}, makeCtx([]));
  await commands.retry.handler("", { ...makeCtx([stallMessage(50_002)], busyNotes), isIdle: () => false });
  assert.equal(sent.length, 0);
  assert.equal(busyNotes.length, 1);
  assert.equal(busyNotes[0].kind, "warning");
  handlers.agent_end?.({ messages: [stallMessage(50_002)] }, makeCtx([stallMessage(50_002)]));

  // 3. Errored assistant turn -> triggers follow-up retry
  const errMsg = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "HTTP 503 Service Unavailable",
    timestamp: 50_003,
  };
  const retryNotes = [];
  await commands.retry.handler("", { ...makeCtx([errMsg], retryNotes), isIdle: () => true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, MANUAL_RETRY_CONTINUE_PROMPT);
  assert.equal(sent[0].options.deliverAs, "followUp");

  // 4. Partial-length turn -> uses PARTIAL_LENGTH_CONTINUE_PROMPT
  const partialMsg = {
    role: "assistant",
    content: [{ type: "text", text: "halfway" }],
    stopReason: "length",
    timestamp: 50_004,
  };
  await commands.retry.handler("", { ...makeCtx([partialMsg], []), isIdle: () => true });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].content, PARTIAL_LENGTH_CONTINUE_PROMPT);
});

test("Step 0A invariant: NO stall-guard recovery path (stall, length_spiral, length_partial, empty_thinking_stop, continuation, thinking_watchdog, /retry) ever downgrades thinkingLevel", async () => {
  const scenarios = [
    ["stall", stallMessage(60_001)],
    ["length_spiral", { role: "assistant", content: [{ type: "thinking", thinking: "deep..." }], stopReason: "length", timestamp: 60_002 }],
    ["length_partial", { role: "assistant", content: [{ type: "text", text: "halfway" }], stopReason: "length", timestamp: 60_003 }],
    ["empty_thinking_stop", { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }], stopReason: "stop", timestamp: 60_004 }],
    ["continuation", { role: "assistant", content: [], stopReason: "error", errorMessage: "Provider stopped with: CONTINUATION", timestamp: 60_005 }],
  ];

  for (const [label, msg] of scenarios) {
    const { sent, handlers, thinkingLevelChanges, getThinkingLevel, api } = makeApi({ initialThinkingLevel: "high" });
    stallGuard(api);
    const ctx = makeCtx([msg]);
    handlers.turn_end?.({ message: msg }, ctx);
    handlers.agent_end?.({ messages: [msg] }, ctx);
    await handlers.agent_settled?.({}, ctx);
    assert.equal(sent.length, 1, `${label} should recover with 1 followUp`);
    assert.equal(getThinkingLevel(), "high", `${label} must preserve thinkingLevel="high"`);
    assert.deepEqual(thinkingLevelChanges, [], `${label} must NEVER call setThinkingLevel`);
  }

  // /retry command also never touches thinkingLevel
  const { commands, thinkingLevelChanges, getThinkingLevel, api } = makeApi({ initialThinkingLevel: "xhigh" });
  stallGuard(api);
  await commands.retry.handler("", { ...makeCtx([stallMessage(60_006)]), isIdle: () => true });
  assert.equal(getThinkingLevel(), "xhigh");
  assert.deepEqual(thinkingLevelChanges, []);
});

test("EXP-026: salvages non-degenerate giant <thinking> traces across MALFORMED_RESPONSE and length_spiral wipes without re-seeding degenerate loops", async () => {
  // 1. Healthy >400ch thinking interrupted by MALFORMED_RESPONSE -> recovers with salvaged head+tail checkpoint
  const richThinking =
    "Step 1: Verified Housecall Pro offline mode is strictly view-only and Open API requires MAX ($329/mo).\n" +
    "Step 2: Checked OpenAI Realtime COGS across 10 techs x 15 min/day = $237/mo vs $29/mo flat plan -> negative gross margin.\n".repeat(4) +
    "Final conclusion before tool call cut off: recommend local IndexedDB audio outbox + $129/$199 shop-band pricing.";
  const malformedMsg = {
    role: "assistant",
    content: [{ type: "thinking", thinking: richThinking }],
    stopReason: "error",
    errorMessage: "Provider stopped with: MALFORMED_RESPONSE",
    timestamp: 70_001,
  };
  const { sent, handlers, api } = makeApi({ initialThinkingLevel: "high" });
  stallGuard(api);
  const ctx = makeCtx([malformedMsg]);
  handlers.turn_end?.({ message: malformedMsg }, ctx);
  handlers.agent_end?.({ messages: [malformedMsg] }, ctx);
  await handlers.agent_settled?.({}, ctx);
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /\[Salvaged reasoning from interrupted turn/);
  assert.match(sent[0].content, /Housecall Pro offline mode/);
  assert.match(sent[0].content, /Final conclusion before tool call cut off/);

  // 2. Degenerate 6x-repeated loop phrase in <thinking> -> NEVER re-seeded into recovery prompt
  const loopPhrase = "We must recalculate the exact same cyclical retry counter from the beginning now.";
  const degenerateMsg = {
    role: "assistant",
    content: [{ type: "thinking", thinking: Array.from({ length: 8 }, () => loopPhrase).join(" ") }],
    stopReason: "length",
    timestamp: 70_002,
  };
  const s2 = makeApi({ initialThinkingLevel: "high" });
  stallGuard(s2.api);
  const ctx2 = makeCtx([degenerateMsg]);
  s2.handlers.turn_end?.({ message: degenerateMsg }, ctx2);
  s2.handlers.agent_end?.({ messages: [degenerateMsg] }, ctx2);
  await s2.handlers.agent_settled?.({}, ctx2);
  assert.equal(s2.sent.length, 1);
  assert.doesNotMatch(s2.sent[0].content, /\[Salvaged reasoning from interrupted turn/);
});
