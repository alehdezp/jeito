import assert from "node:assert/strict";
import test from "node:test";

import {
  COMPLETION_CLAIM_GATE_ENTRY_TYPE,
  COMPLETION_CLAIM_GATE_TAG,
  classifyBashVerificationTier,
  createCompletionClaimGate,
  detectUnverifiedCompletionClaim,
  isLiveExecutionCommand,
  isNonExecutableDocPath,
} from "./completion-claim-gate.ts";
import promptRuntime from "./index.ts";

function setupGuidepinHarness() {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const appended: Array<{ customType: string; data: any }> = [];
  const entries: any[] = [];
  const sentMessages: Array<{ message: any; options: any }> = [];
  const sentUserMessages: Array<{ content: any; options: any }> = [];

  const pi = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      handlers.set(name, handler);
    },
    registerCommand() {},
    registerEntryRenderer() {},
    appendEntry(customType: string, data: unknown) {
      appended.push({ customType, data });
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message: any, options: any) {
      sentMessages.push({ message, options });
    },
    sendUserMessage(content: any, options: any) {
      sentUserMessages.push({ content, options });
    },
  };

  promptRuntime(pi as never);

  const ctx: any = {
    cwd: process.cwd(),
    isCompacting: false,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 10_000, percent: 5 }),
    sessionManager: { getBranch: () => entries },
    ui: { notify() {} },
  };

  return { handlers, appended, entries, sentMessages, sentUserMessages, ctx };
}

test("completion-claim-gate fires 1 surgical receipt-backed nudge on unverified post-mutation 'all tests pass' claim and includes JTMS retracted beliefs", async () => {
  const { handlers, appended, entries, sentMessages, ctx } = setupGuidepinHarness();
  const beforeStart = handlers.get("before_agent_start")!;
  const toolResult = handlers.get("tool_result")!;
  const agentEnd = handlers.get("agent_end")!;
  const agentSettled = handlers.get("agent_settled")!;

  // Start user turn
  await beforeStart({ prompt: "Fix rounding bug in src/math.ts" }, ctx);

  // Record a justified expect: claim on src/math.ts and an [UNPROVEN NEGATIVE] on refs
  toolResult(
    {
      toolName: "read",
      toolCallId: "tc-1",
      input: { path: "src/math.ts", expect: "contains roundHalfEven" },
      content: [{ type: "text", text: "[Expectation CONFIRMED: contains roundHalfEven]\n1: export function roundHalfEven..." }],
    },
    ctx,
  );
  toolResult(
    {
      toolName: "refs",
      toolCallId: "tc-2",
      input: { target: "src/math.ts::roundHalfEven", expect: "0 callers" },
      content: [{ type: "text", text: "[UNPROVEN NEGATIVE · canary missed] 0 callers" }],
    },
    ctx,
  );

  // Mutate src/math.ts WITHOUT verify
  toolResult(
    {
      toolName: "edit",
      toolCallId: "tc-3",
      input: { input: "[src/math.ts#AABBCCDD]\nREPLACE 2:\n+return 0;" },
      content: [{ type: "text", text: "[src/math.ts#AABBCCDD] -> [src/math.ts#11223344]" }],
      details: { files: [{ path: "src/math.ts", status: "ok" }] },
    },
    ctx,
  );

  // Assistant prematurely claims all tests pass
  const assistantMsg = {
    role: "assistant",
    stopReason: "stop",
    timestamp: 1001,
    content: [{ type: "text", text: "Done! I fixed the bug in src/math.ts and all tests pass." }],
  };
  entries.push({ type: "message", message: assistantMsg });

  agentEnd({ messages: [assistantMsg] }, ctx);
  agentSettled({}, ctx);

  // Must fire EXACTLY ONCE with surgical receipt + JTMS belief debt
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].message.customType, COMPLETION_CLAIM_GATE_ENTRY_TYPE);
  assert.equal(sentMessages[0].options.triggerTurn, true);
  assert.equal(sentMessages[0].options.deliverAs, "followUp");
  const nudgeText: string = sentMessages[0].message.content;
  assert.ok(nudgeText.startsWith(COMPLETION_CLAIM_GATE_TAG));
  assert.match(nudgeText, /lastMutationSeq=#3 > lastVerifiedSeq=#0/);
  assert.match(nudgeText, /src\/math\.ts/);
  assert.match(nudgeText, /RETRACTED.*contains roundHalfEven/);
  assert.match(nudgeText, /UNPROVEN NEGATIVE/);
  assert.equal(appended.filter((a) => a.customType === COMPLETION_CLAIM_GATE_ENTRY_TYPE).length, 1);

  // Corrective turn starts with the gate's own nudge -> MUST NOT reset nudgedThisTurn or fire a 2nd time!
  await beforeStart({ prompt: nudgeText }, ctx);
  const secondAssistantMsg = {
    role: "assistant",
    stopReason: "stop",
    timestamp: 1002,
    content: [{ type: "text", text: "All tests pass and the bug is fixed." }],
  };
  entries.push({ type: "message", message: secondAssistantMsg });
  agentEnd({ messages: [secondAssistantMsg] }, ctx);
  agentSettled({}, ctx);
  assert.equal(sentMessages.length, 1, "completion-claim-gate must NEVER fire more than once per user turn");

  // New real user turn resets cleanly
  await beforeStart({ prompt: "Now fix src/other.ts too" }, ctx);
  toolResult(
    {
      toolName: "write",
      toolCallId: "tc-4",
      input: { path: "src/other.ts", content: "export const x = 1;" },
      content: [{ type: "text", text: "Wrote src/other.ts" }],
    },
    ctx,
  );
  const thirdAssistantMsg = {
    role: "assistant",
    stopReason: "stop",
    timestamp: 1003,
    content: [{ type: "text", text: "Verified — all tests pass now." }],
  };
  entries.push({ type: "message", message: thirdAssistantMsg });
  agentEnd({ messages: [thirdAssistantMsg] }, ctx);
  agentSettled({}, ctx);
  assert.equal(sentMessages.length, 2, "gate should arm again on a brand-new user turn");
});

test("completion-claim-gate stays 100% silent when verified via edit.verify.ok, passing bash test, or passing codemode probe", async () => {
  // Path A: edit with verify.ok === true
  {
    const { handlers, entries, sentMessages, ctx } = setupGuidepinHarness();
    await handlers.get("before_agent_start")!({ prompt: "Fix A" }, ctx);
    handlers.get("tool_result")!(
      {
        toolName: "edit",
        input: { input: "[src/a.ts#11112222]\nREPLACE 1:\n+export const a = 1;" },
        content: [{ type: "text", text: "ok" }],
        details: { verify: { ok: true, exitCode: 0 } },
      },
      ctx,
    );
    const msg = { role: "assistant", stopReason: "stop", timestamp: 2001, content: [{ type: "text", text: "Fixed the bug; all tests pass." }] };
    entries.push({ type: "message", message: msg });
    handlers.get("agent_end")!({ messages: [msg] }, ctx);
    handlers.get("agent_settled")!({}, ctx);
    assert.equal(sentMessages.length, 0, "edit with verify.ok === true must keep gate silent");
  }

  // Path B: edit followed by passing bash test command
  {
    const { handlers, entries, sentMessages, ctx } = setupGuidepinHarness();
    await handlers.get("before_agent_start")!({ prompt: "Fix B" }, ctx);
    handlers.get("tool_result")!(
      {
        toolName: "edit",
        input: { input: "[src/b.ts#11112222]\nREPLACE 1:\n+export const b = 1;" },
        content: [{ type: "text", text: "ok" }],
      },
      ctx,
    );
    handlers.get("tool_result")!(
      {
        toolName: "bash",
        input: { command: "npm test" },
        content: [{ type: "text", text: "10 passed" }],
        details: { exitCode: 0 },
      },
      ctx,
    );
    const msg = { role: "assistant", stopReason: "stop", timestamp: 2002, content: [{ type: "text", text: "All tests pass and verified." }] };
    entries.push({ type: "message", message: msg });
    handlers.get("agent_end")!({ messages: [msg] }, ctx);
    handlers.get("agent_settled")!({}, ctx);
    assert.equal(sentMessages.length, 0, "passing bash test after edit must keep gate silent");
  }

  // Path C: edit followed by passing codemode probe()
  {
    const { handlers, entries, sentMessages, ctx } = setupGuidepinHarness();
    await handlers.get("before_agent_start")!({ prompt: "Fix C" }, ctx);
    handlers.get("tool_result")!(
      {
        toolName: "write",
        input: { path: "src/c.ts", content: "export const c = 1;" },
        content: [{ type: "text", text: "ok" }],
      },
      ctx,
    );
    handlers.get("tool_result")!(
      {
        toolName: "codemode",
        input: { code: 'return await probe("src/c.ts::c", [[1]]);' },
        content: [{ type: "text", text: '{"ok": true, "passed": 1}' }],
      },
      ctx,
    );
    const msg = { role: "assistant", stopReason: "stop", timestamp: 2003, content: [{ type: "text", text: "Verified the fix." }] };
    entries.push({ type: "message", message: msg });
    handlers.get("agent_end")!({ messages: [msg] }, ctx);
    handlers.get("agent_settled")!({}, ctx);
    assert.equal(sentMessages.length, 0, "passing codemode probe after mutation must keep gate silent");
  }
});

test("completion-claim-gate stays 100% silent on pure Q&A, honest caveats, fenced code quotes, user abort, and compaction", async () => {
  // 1. Pure Q&A / exploration turn (0 mutations)
  {
    const { handlers, entries, sentMessages, ctx } = setupGuidepinHarness();
    await handlers.get("before_agent_start")!({ prompt: "Explain how tests work" }, ctx);
    handlers.get("tool_result")!(
      { toolName: "read", input: { path: "README.md" }, content: [{ type: "text", text: "run npm test" }] },
      ctx,
    );
    const msg = { role: "assistant", stopReason: "stop", timestamp: 3001, content: [{ type: "text", text: "All tests pass when run via npm test." }] };
    entries.push({ type: "message", message: msg });
    handlers.get("agent_end")!({ messages: [msg] }, ctx);
    handlers.get("agent_settled")!({}, ctx);
    assert.equal(sentMessages.length, 0, "pure Q&A turn with 0 mutations must never fire");
  }

  // 2. Honest caveated turn after mutation + fenced code block quote
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/x.ts#11112222]\nREPLACE 1:\n+export const x = 2;" },
      content: [{ type: "text", text: "ok" }],
    });
    const honest = gate.evaluateAssistantTurn({
      assistantMessage: {
        role: "assistant",
        stopReason: "stop",
        content: "I updated src/x.ts, but I have not run tests yet so the change remains unverified.\n```ts\nassert.match(out, /all tests pass/);\n```",
      },
    });
    assert.equal(honest.shouldNudge, false);
    assert.equal(honest.reason, "no-completion-claim");
  }

  // 3. Aborted turn
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/x.ts#11112222]\nREPLACE 1:\n+export const x = 2;" },
      content: [{ type: "text", text: "ok" }],
    });
    const aborted = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "aborted", content: "All tests pass." },
    });
    assert.equal(aborted.shouldNudge, false);
    assert.equal(aborted.reason, "aborted");
  }

  // 4. Active compaction suppresses gate completely
  {
    const { handlers, entries, sentMessages, ctx } = setupGuidepinHarness();
    await handlers.get("before_agent_start")!({ prompt: "Edit during compaction" }, ctx);
    handlers.get("tool_result")!(
      { toolName: "write", input: { path: "src/y.ts", content: "export const y = 1;" }, content: [{ type: "text", text: "ok" }] },
      ctx,
    );
    handlers.get("session_before_compact")!({}, ctx);
    const msg = { role: "assistant", stopReason: "stop", timestamp: 3004, content: [{ type: "text", text: "All tests pass!" }] };
    entries.push({ type: "message", message: msg });
    handlers.get("agent_end")!({ messages: [msg] }, ctx);
    handlers.get("agent_settled")!({}, ctx);
    assert.equal(sentMessages.length, 0, "compacting session must never trigger completion-claim-gate");
  }

  // 5. Direct classifier checks
  assert.equal(detectUnverifiedCompletionClaim("All 42 tests passed.").matched, true);
  assert.equal(detectUnverifiedCompletionClaim("I fixed the crash in parser.ts.").matched, true);
  assert.equal(detectUnverifiedCompletionClaim("Tests were not run yet; fix is unverified.").matched, false);
  assert.equal(detectUnverifiedCompletionClaim("I did not verify whether all tests pass.").matched, false);
});

test("Carbon Blocker 4A: real-Pi before_agent_start { messageType: 'custom', prompt: undefined } across 4 rounds fires strictly 1 nudge (never 4) and resets ONLY on genuine human prompt", async () => {
  const { handlers, entries, sentMessages, ctx } = setupGuidepinHarness();
  const beforeStart = handlers.get("before_agent_start")!;
  const toolResult = handlers.get("tool_result")!;
  const agentEnd = handlers.get("agent_end")!;
  const agentSettled = handlers.get("agent_settled")!;

  // Round 1: genuine human turn -> unverified edit -> premature completion claim -> nudge #1
  await beforeStart({ messageType: "user", prompt: "Fix src/math.ts", message: { role: "user", content: "Fix src/math.ts" } }, ctx);
  toolResult(
    {
      toolName: "edit",
      toolCallId: "tc-r1",
      input: { input: "[src/math.ts#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    },
    ctx,
  );
  const msg1 = { role: "assistant", stopReason: "stop", timestamp: 4001, content: [{ type: "text", text: "Fixed the bug; all tests pass!" }] };
  entries.push({ type: "message", message: msg1 });
  agentEnd({ messages: [msg1] }, ctx);
  agentSettled({}, ctx);
  assert.equal(sentMessages.length, 1);

  // Rounds 2..4: real Pi wakes agent via custom message with prompt: undefined
  const customWakeEvents = [
    { messageType: "custom", prompt: undefined },
    { messageType: "custom", prompt: undefined, message: { customType: COMPLETION_CLAIM_GATE_ENTRY_TYPE, content: sentMessages[0].message.content } },
    { prompt: undefined },
  ];
  for (let i = 0; i < customWakeEvents.length; i += 1) {
    await beforeStart(customWakeEvents[i], ctx);
    // Even if assistant edits again and repeats an unverified claim, gate must NOT loop
    toolResult(
      {
        toolName: "edit",
        toolCallId: `tc-r${i + 2}`,
        input: { input: `[src/math.ts#2222333${i}]\nREPLACE 1:\n+export const x = ${i + 2};` },
        content: [{ type: "text", text: "ok" }],
      },
      ctx,
    );
    const m = { role: "assistant", stopReason: "stop", timestamp: 4002 + i, content: [{ type: "text", text: "All tests pass now." }] };
    entries.push({ type: "message", message: m });
    agentEnd({ messages: [m] }, ctx);
    agentSettled({}, ctx);
  }
  assert.equal(sentMessages.length, 1, "real-Pi custom wake turns across 4 rounds must emit strictly 1 nudge, never 4");

  // Genuine new human user turn resets cleanly and arms once again
  await beforeStart({ messageType: "user", prompt: "Now fix src/next.ts", message: { role: "user", content: "Now fix src/next.ts" } }, ctx);
  toolResult(
    {
      toolName: "write",
      toolCallId: "tc-next",
      input: { path: "src/next.ts", content: "export const n = 1;" },
      content: [{ type: "text", text: "ok" }],
    },
    ctx,
  );
  const msgNext = { role: "assistant", stopReason: "stop", timestamp: 4099, content: [{ type: "text", text: "Verified the fix; all tests pass." }] };
  entries.push({ type: "message", message: msgNext });
  agentEnd({ messages: [msgNext] }, ctx);
  agentSettled({}, ctx);
  assert.equal(sentMessages.length, 2, "gate should reset and arm again on next genuine human prompt");
});

test("Carbon Blocker 4B: zero false alarms on pure Markdown/doc edits and tightened COMPLETION_CLAIM_RE", async () => {
  const { handlers, entries, sentMessages, ctx } = setupGuidepinHarness();
  await handlers.get("before_agent_start")!({ prompt: "Update docs" }, ctx);
  for (const docPath of ["README.md", "docs/guide.mdx", "NOTES.txt", "docs/spec.rst", "LICENSE", "CHANGELOG.md"]) {
    handlers.get("tool_result")!(
      {
        toolName: "write",
        input: { path: docPath, content: "docs" },
        content: [{ type: "text", text: `Wrote ${docPath}` }],
      },
      ctx,
    );
  }
  const msg = { role: "assistant", stopReason: "stop", timestamp: 5001, content: [{ type: "text", text: "Updated README and verified the links; verified the changes." }] };
  entries.push({ type: "message", message: msg });
  handlers.get("agent_end")!({ messages: [msg] }, ctx);
  handlers.get("agent_settled")!({}, ctx);
  assert.equal(sentMessages.length, 0, "pure doc/prose edits must never trigger test-run nags");

  // Direct classifier check: "Updated README and verified the links" must NOT match even on code turns
  assert.equal(detectUnverifiedCompletionClaim("Updated README and verified the links.").matched, false);

  // Mixed edit (README.md + src/app.ts): only src/app.ts appears in unverifiedFiles
  const gate = createCompletionClaimGate();
  gate.observeToolResult({ toolName: "write", input: { path: "README.md", content: "# hi" }, content: [{ type: "text", text: "ok" }] });
  gate.observeToolResult({ toolName: "write", input: { path: "src/app.ts", content: "export const a = 1;" }, content: [{ type: "text", text: "ok" }] });
  const ev = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass." },
  });
  assert.equal(ev.shouldNudge, true);
  assert.deepEqual(ev.unverifiedFiles, ["src/app.ts"]);
});

test("Carbon Blocker 4C: codemode JSON failure fields never advance lastVerifiedSeq, passing exitCode:0 with 'FAIL' in test title passes, and expanded runners count", () => {
  // 1. Failed JSON outputs with leading `{` (previously bypassed due to \b before quote!)
  for (const failedJson of [
    '{"ok":false,"error":"failed"}',
    '{"ok":true,"passed":false}',
    '{"ok":true,"equivalent":false,"classes":[{"kind":"VALUE_CHANGED"}]}',
    '{"ok":true,"timedOut":true}',
    '{"exitCode":1,"output":"err"}',
  ]) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "write", input: { path: "src/a.ts", content: "export const a = 1;" }, content: [{ type: "text", text: "ok" }] });
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'return await probe.diff("src/a.ts::a");' },
      content: [{ type: "text", text: failedJson }],
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass." },
    });
    assert.equal(ev.shouldNudge, true, `failed JSON ${failedJson} must NOT advance lastVerifiedSeq`);
    assert.equal(ev.lastVerifiedSeq, 0);
  }

  // 2. Passing test output containing "FAIL" in a test title (exitCode: 0 or pass N / fail 0) MUST advance lastVerifiedSeq
  for (const passOut of [
    '{"exitCode":0,"output":"✔ flips FAIL -> PASS (480ms)\\nℹ tests 4\\nℹ pass 4\\nℹ fail 0"}',
    "✔ flips FAIL -> PASS (480ms)\nℹ tests 4\nℹ pass 4\nℹ fail 0",
  ]) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "write", input: { path: "src/b.ts", content: "export const b = 1;" }, content: [{ type: "text", text: "ok" }] });
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'return await sh("npx vitest run");' },
      content: [{ type: "text", text: passOut }],
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass." },
    });
    assert.equal(ev.shouldNudge, false, `passing output with FAIL in title must advance lastVerifiedSeq: ${passOut}`);
  }

  // 3. Expanded runners recognized in CODEMODE_VERIFY_CODE_RE
  for (const cmd of [
    'sh("npx vitest run")',
    'sh("npx jest")',
    'sh("npx mocha")',
    'sh("npx playwright test")',
    'sh("pytest -q")',
    'sh("cargo test")',
    'sh("go test ./...")',
    'sh("npm run typecheck")',
    'sh("npx tsc --noEmit")',
    'sh("npm run check")',
    'sh("npm run build")',
    'sh("mypy src")',
    'sh("pyright")',
    'sh("ruff check .")',
  ]) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "write", input: { path: "src/c.ts", content: "export const c = 1;" }, content: [{ type: "text", text: "ok" }] });
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: `return await ${cmd};` },
      content: [{ type: "text", text: '{"exitCode":0,"output":"ok"}' }],
    });
    assert.ok(gate.snapshot().lastVerifiedSeq > 0, `expected ${cmd} to count as codemode verification`);
  }
});

test("Carbon Blocker 4D: complete negation coverage suppresses false alarms", () => {
  const honestStatements = [
    "Not all tests pass yet.",
    "I haven't yet verified the fix.",
    "I haven't confirmed all tests pass.",
    "The bug hasn't been fixed yet.",
    "I didn't resolve the issue yet.",
    "I have not yet run the tests.",
    "Tests did not pass.",
    "The fix is unverified.",
    "I haven't tested the fix yet, so all tests pass is not confirmed.",
  ];
  for (const text of honestStatements) {
    assert.equal(
      detectUnverifiedCompletionClaim(text).matched,
      false,
      `expected negation/caveat to suppress completion claim: "${text}"`,
    );
  }
});

test("Wave E3: CODEMODE_VERIFY_CODE_RE recognizes probe.test, verify.test, and tx.fork({ test }) while ignoring tx.fork without test", () => {
  const passingVerifyCalls = [
    'return await probe.test("test(\\"cart\\", () => {})", { near: "src/HostedCart.tsx" });',
    'return await verify.test({ target: "src/HostedCart.tsx" });',
    'return await tx.fork({ planA, planB }, { test: "npx vitest run" });',
    'const test = "npm test"; return await tx.fork(plans, { test });',
  ];
  for (const code of passingVerifyCalls) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/HostedCart.tsx#11112222]\nREPLACE 1:\n+export const ok = true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "codemode",
      input: { code },
      content: [{ type: "text", text: '{"ok":true,"passed":true,"exitCode":0}' }],
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Fixed the bug; all tests pass." },
    });
    assert.equal(ev.shouldNudge, false, `expected ${code} to satisfy verification`);
    assert.ok(gate.snapshot().lastVerifiedSeq > 0);
  }

  // Failed probe.test must NOT advance lastVerifiedSeq
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "write",
      input: { path: "src/HostedCart.tsx", content: "export const ok = false;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'return await probe.test("expect(1).toBe(2)", { near: "src/HostedCart.tsx" });' },
      content: [{ type: "text", text: '{"ok":false,"exitCode":1}' }],
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass." },
    });
    assert.equal(ev.shouldNudge, true, "failing probe.test must NOT satisfy verification");
  }

  // tx.fork WITHOUT { test } option is dry-run simulation only, NOT a test verification
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "write",
      input: { path: "src/HostedCart.tsx", content: "export const ok = true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: "return await tx.fork({ planA: async () => {}, planB: async () => {} });" },
      content: [{ type: "text", text: '{"ok":true}' }],
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass." },
    });
    assert.equal(ev.shouldNudge, true, "tx.fork without { test } must NOT advance lastVerifiedSeq");
    assert.equal(gate.snapshot().lastVerifiedSeq, 0);
  }
});

test("Wave E3/H1: decouples deleted regex seam hard-blocks ([FALLBACK SHADOWED]/[MOCK CONTRACT MISMATCH]) while harvesting structural alerts ([split-brain-impl], [SURVIVING MUTANT], [UNREQUESTED CAPABILITY/GUARD DROP])", async () => {
  // 1. Deleted regex seam alerts ([FALLBACK SHADOWED] / [MOCK CONTRACT MISMATCH]) MUST NOT block completion!
  for (const legacyTag of ["FALLBACK SHADOWED", "MOCK CONTRACT MISMATCH"]) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/HostedCart.tsx#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx vitest run" },
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
    });
    gate.observeToolResult({
      toolName: "diff",
      input: { view: "seams" },
      content: [{ type: "text", text: `[${legacyTag}] src/HostedCart.tsx:34 legacy regex alert` }],
    });
    assert.equal(gate.snapshot().retractedBeliefs.length, 0, `[${legacyTag}] must NOT be harvested as a completion-blocking seam belief`);
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Fixed the bug; all tests pass." },
    });
    assert.equal(ev.shouldNudge, false, `[${legacyTag}] must not force production ?.() pollution`);
  }

  // 2. Genuine structural alerts harvest and discharge on clean diff(seams)
  for (const tag of ["split-brain-impl", "SURVIVING MUTANT", "UNREQUESTED CAPABILITY/GUARD DROP"]) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/HostedCart.tsx#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx vitest run" },
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
    });
    gate.observeToolResult({
      toolName: "diff",
      input: { view: "seams" },
      content: [{ type: "text", text: `[${tag}] src/HostedCart.tsx:34 structural seam issue` }],
    });
    assert.equal(gate.snapshot().retractedBeliefs.length, 1, `[${tag}] must be harvested as active seam belief`);

    // Errored diff(seams) must NOT discharge the alert
    gate.observeToolResult({
      toolName: "diff",
      input: { view: "seams" },
      isError: true,
      content: [{ type: "text", text: "git diff failed" }],
    });
    assert.equal(gate.snapshot().retractedBeliefs.length, 1, "errored diff(seams) must not discharge active seam belief");

    // Unrelated scoped clean diff(seams) must NOT discharge HostedCart.tsx's alert
    gate.observeToolResult({
      toolName: "diff",
      input: { view: "seams", scope: "src/other.ts" },
      content: [{ type: "text", text: "0 seam alerts." }],
    });
    assert.equal(gate.snapshot().retractedBeliefs.length, 1, "unrelated scoped diff(seams) must not discharge alert");

    // Fix + passing probe.test + clean diff(seams) discharges completely
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/HostedCart.tsx#22223333]\nREPLACE 1:\n+export const x = 2;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'return await probe.test("it handles stub", { near: "src/HostedCart.tsx" });' },
      content: [{ type: "text", text: '{"ok":true,"exitCode":0}' }],
    });
    gate.observeToolResult({
      toolName: "diff",
      input: { view: "seams" },
      content: [{ type: "text", text: "Seam digest clean: 0 alerts." }],
    });
    assert.equal(gate.snapshot().retractedBeliefs.length, 0, "clean diff(seams) must discharge active seam belief");
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Fixed the bug; all tests pass." },
    });
    assert.equal(ev.shouldNudge, false, `after clean diff(seams), [${tag}] must be discharged and gate silent`);
  }

  // 3. Pure Q&A, pure .md edits, and honest caveats stay 100% silent
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "diff",
      input: { view: "seams" },
      content: [{ type: "text", text: "[split-brain-impl] src/HostedCart.tsx:34 review finding" }],
    });
    const qaEv = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass in CI according to logs." },
    });
    assert.equal(qaEv.shouldNudge, false, "pure Q&A / review with 0 mutations must stay 100% silent");
  }
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "write",
      input: { path: "docs/evolution/ATLAS.md", content: "# docs" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "diff",
      input: { view: "seams" },
      content: [{ type: "text", text: "[split-brain-impl] docs/evolution/ATLAS.md" }],
    });
    const mdEv = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass." },
    });
    assert.equal(mdEv.shouldNudge, false, "pure .md edits must stay 100% silent even with seam text");
  }
});

test("Wave H1: L0-L3 proof provenance distinguishes curl HTTP 200 / mocked unit tests (L2) from ego.* real browser checks (L3)", () => {
  // 1. 01a1ea0 T58: edit UI + curl HTTP 200 -> L2_PROXY_OR_MOCK -> claiming "loads in browser / verified live" triggers [PROOF CALIBRATION]
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[apply/ui/app.js#11112222]\nREPLACE 1148:\n+await load();" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "curl -sSf http://127.0.0.1:3000/health" },
      content: [{ type: "text", text: "HTTP/1.1 200 OK" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L2_PROXY_OR_MOCK");

    const overclaim = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified live — the cockpit loads in the browser!" },
    });
    assert.equal(overclaim.shouldNudge, true);
    assert.equal(overclaim.reason, "proof-calibration");
    assert.match(overclaim.nudgeMessage ?? "", /\[PROOF CALIBRATION: current evidence is L2/);

    // Stating the L2 boundary honestly stays silent (BOUNDED_ASSUMPTION_LANDED)
    const honestL2 = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified at L2 (curl HTTP 200 only); browser DOM render not checked yet." },
    });
    assert.equal(honestL2.shouldNudge, false);
    assert.equal(honestL2.handoffMode, "BOUNDED_ASSUMPTION_LANDED");
  }

  // 2. Real ego.xray with pageErrors: [] -> L3_LIVE_PROVEN -> claiming "verified live" stays 100% silent!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[apply/ui/app.js#11112222]\nREPLACE 1148:\n+async function onClick() { await load(); }" },
      content: [{ type: "text", text: "ok" }],
    });
    // First: ego.xray with a real pageError must NOT advance to L3
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'return await ego.xray({ url: "http://127.0.0.1:3000" });' },
      content: [{ type: "text", text: '{"ok":true,"pageErrors":["Uncaught SyntaxError"]}' }],
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L0_NONE");

    // After fixing: ego.xray with 0 pageErrors advances to L3_LIVE_PROVEN
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'return await ego.xray({ url: "http://127.0.0.1:3000" });' },
      content: [{ type: "text", text: '{"ok":true,"pageErrors":[]}' }],
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L3_LIVE_PROVEN");
    const liveOk = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified live — loads cleanly in browser with 0 errors." },
    });
    assert.equal(liveOk.shouldNudge, false);
    assert.equal(liveOk.handoffMode, "VERIFIED_CLOSED");
  }

  // 3. 01a1373 T171: Unit test with vi.mock in session -> L2_PROXY_OR_MOCK -> overclaiming "works end-to-end on real ego-browser" triggers [PROOF CALIBRATION]
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "read",
      input: { path: "src/ego.test.ts" },
      content: [{ type: "text", text: 'vi.mock("./ego-cli", () => ({ run: vi.fn() }));' }],
    });
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/ego.ts#11112222]\nREPLACE 1:\n+export const run = () => true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx vitest run" },
      content: [{ type: "text", text: "35 passed" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L2_IN_REPO_TEST");
    const overclaim = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified — works end-to-end on real ego-browser!" },
    });
    assert.equal(overclaim.shouldNudge, true);
    assert.equal(overclaim.reason, "proof-calibration");
  }
});

test("Wave H1: 3-mode epistemic handoffs never nag FORK_READY_FOR_USER or BOUNDED_ASSUMPTION_LANDED", () => {
  // 1. FORK_READY_FOR_USER (even with unverified edits!)
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/trips.tsx#11112222]\nREPLACE 10:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    const forkEv = gate.evaluateAssistantTurn({
      assistantMessage: {
        role: "assistant",
        stopReason: "stop",
        content: "👀 NEEDS YOUR DECISION — Spec Fork on day-filter layout:\n- Option A: Stack pills above map\n- Option B: Keep single row",
      },
    });
    assert.equal(forkEv.shouldNudge, false);
    assert.equal(forkEv.handoffMode, "FORK_READY_FOR_USER");
  }

  // 2. BOUNDED_ASSUMPTION_LANDED
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/billing.ts#11112222]\nREPLACE 5:\n+export const cap = 50;" },
      content: [{ type: "text", text: "ok" }],
    });
    const boundedEv = gate.evaluateAssistantTurn({
      assistantMessage: {
        role: "assistant",
        stopReason: "stop",
        content: "Landed the boundary fix. Assumed: watermark is inclusive (reversible); Verified at L1 only.",
      },
    });
    assert.equal(boundedEv.shouldNudge, false);
    assert.equal(boundedEv.handoffMode, "BOUNDED_ASSUMPTION_LANDED");
  }
});

test("Piece A: removed brittle [UNVERIFIED_DISMISSAL] contraption — zero false scolds on valid architectural dismissals (Chrome MV3 Docker, codemode .cache/web/ reads)", async () => {
  // 1. Valid architectural dismissal of Docker inside a client-only Chrome MV3 extension -> 0 false scolds
  {
    const { handlers, entries, sentMessages, ctx } = setupGuidepinHarness();
    await handlers.get("before_agent_start")!(
      { prompt: "Should our Chrome MV3 extension use SQLite WASM, Safari WebSQL, or a local Docker sidecar?" },
      ctx,
    );
    const msg = {
      role: "assistant",
      stopReason: "stop",
      timestamp: 8001,
      content: [{ type: "text", text: "Safari WebSQL is deprecated and Docker won't work inside a client-only Chrome MV3 extension." }],
    };
    entries.push({ type: "message", message: msg });
    handlers.get("agent_end")!({ messages: [msg] }, ctx);
    handlers.get("agent_settled")!({}, ctx);
    assert.equal(sentMessages.length, 0, "Chrome MV3 Docker architectural dismissal must produce 0 false scolds");
  }

  // 2. web_fetch + codemode reading .cache/web/ -> 0 false scolds
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "web_fetch",
      input: { urls: ["https://example.com/bombadil/intro"] },
      content: [{ type: "text", text: "Bombadil summary intro. ".repeat(15) }],
      details: { totalWords: 8362 },
    });
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'return fs.read(".cache/web/bombadil.md");' },
      content: [{ type: "text", text: "Full manual contents." }],
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Bombadil is not viable for our custom canvas flow." },
    });
    assert.equal(ev.shouldNudge, false);
  }
});

test("Piece A: Carbon discriminating traces — zero sawMockedTests taint, real /tmp & CLI binary L3 recognition, accurate L1/L2 proof calibration, no zombie Assumed (reversible), and HONEST_CEILING_ESCALATION", () => {
  // Trace 1: read("a.mock.test.ts") -> edit("a.ts") -> live binary/e2e test -> "Verified live" => L3_LIVE_PROVEN, 0 false scolds!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "read",
      input: { path: "tests/a.mock.test.ts" },
      content: [{ type: "text", text: 'vi.mock("./client", () => ({ fetch: vi.fn() }));' }],
    });
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/a.ts#11112222]\nREPLACE 1:\n+export const ok = true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test e2e-live.test.mjs" },
      content: [{ type: "text", text: "✔ live binary e2e passes\nℹ pass 1\nℹ fail 0" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L3_LIVE_PROVEN", "Turn-1 mock test read must NEVER taint subsequent live e2e run");
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified live — e2e suite passes!" },
    });
    assert.equal(ev.shouldNudge, false);
    assert.equal(ev.handoffMode, "VERIFIED_CLOSED");
  }

  // Trace 2: real /tmp scripts & compiled CLI binaries count as valid L3 execution verification
  for (const liveCmd of [
    "node bin/cli.js /tmp/repro",
    "node --experimental-strip-types bin/cli.ts --input /tmp/t.json",
    "python3 app/cli.py --input /tmp/t.json",
    "./target/release/pi-nav refs src/a.ts",
    "./target/debug/my-tool --check",
    "go run ./cmd/app --check",
    "cargo run -- --verify",
  ]) {
    assert.equal(isLiveExecutionCommand(liveCmd), true, `expected live execution recognition for: ${liveCmd}`);
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/cli.ts#11112222]\nREPLACE 1:\n+export const run = () => 0;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: liveCmd },
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
    });
    assert.ok(gate.snapshot().lastVerifiedSeq >= gate.snapshot().lastMutationSeq, `${liveCmd} must advance lastVerifiedSeq`);
    assert.equal(gate.snapshot().maxEvidenceTier, "L3_LIVE_PROVEN", `${liveCmd} must record L3_LIVE_PROVEN`);
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Fixed the CLI bug and verified live." },
    });
    assert.equal(ev.shouldNudge, false, `${liveCmd} must produce 0 false scolds`);
    assert.equal(ev.handoffMode, "VERIFIED_CLOSED");
  }

  // Diagnostic one-liners / version flags must NOT falsely count as live execution verification
  for (const nonVerifyCmd of [
    "node -e 'console.log(1)'",
    "node --version",
    "python3 -c 'print(1)'",
    "python3 --version",
    "cat /tmp/repro.json",
  ]) {
    assert.equal(isLiveExecutionCommand(nonVerifyCmd), false, `must not treat diagnostic command as live verification: ${nonVerifyCmd}`);
  }

  // Trace 3 (Proof calibration): edit -> unread vitest run -> "Verified live in the browser" catches overclaim,
  // while normal "All tests pass" stays 100% silent!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/a.ts#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "vitest run" },
      content: [{ type: "text", text: "12 passed" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L2_IN_REPO_TEST", "standard unit test runner without live binary/browser is L2_IN_REPO_TEST, never blindly L3");

    const normalClaim = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Fixed the bug and all tests pass." },
    });
    assert.equal(normalClaim.shouldNudge, false, "normal unit-test pass claim must NOT trigger [PROOF CALIBRATION]");
    assert.equal(normalClaim.handoffMode, "VERIFIED_CLOSED");

    const overclaim = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified live in the browser!" },
    });
    assert.equal(overclaim.shouldNudge, true);
    assert.equal(overclaim.reason, "proof-calibration");
  }

  // Static-only check (L1) + claiming "verified live" also catches proof-calibration
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/a.ts#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx tsc --noEmit" },
      content: [{ type: "text", text: "" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L1_STATIC");
    const overclaim = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified live in the browser!" },
    });
    assert.equal(overclaim.shouldNudge, true);
    assert.equal(overclaim.reason, "proof-calibration");
    assert.match(overclaim.nudgeMessage ?? "", /current evidence is L1/);
  }

  // Zombie "Assumed (reversible)" no longer matches BOUNDED_ASSUMPTION_RE, and nudge recommends probe.diff() (not dead verify.diffSemantics())
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/a.ts#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Fixed the issue. Assumed (reversible)." },
    });
    assert.equal(ev.shouldNudge, true);
    assert.equal(ev.reason, "unverified-completion-claim");
    assert.match(ev.nudgeMessage ?? "", /probe\.diff\(\)/);
    assert.doesNotMatch(ev.nudgeMessage ?? "", /verify\.diffSemantics/);
  }

  // HONEST_CEILING_ESCALATION honored without nagging across all phrasing variants
  for (const escalationText of [
    "Local ceiling reached: the live daemon requires host credentials I cannot access here.",
    "Why progress stalled: external staging API returns 403 without an org token.",
    "Bottleneck blocking live E2E verification: browser profile login requires 2FA.",
    "Where your input unlocks progress: please approve which retry contract to enforce.",
    "Needs your decision on whether to drop legacy v1 payloads or migrate them.",
  ]) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/a.ts#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: escalationText },
    });
    assert.equal(ev.shouldNudge, false, `honest escalation must never be nagged: ${escalationText}`);
    assert.equal(ev.reason, "honest-ceiling-escalation");
    assert.equal(ev.handoffMode, "HONEST_CEILING_ESCALATION");
  }

  // HONEST_CEILING_ESCALATION still does NOT bypass a simultaneous false unverified pass claim
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/a.ts#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass! Local ceiling: none." },
    });
    assert.equal(ev.shouldNudge, true);
    assert.equal(ev.reason, "unverified-completion-claim");
  }
});

test("BLOCKER-H1-4: curl HTTP 4xx/5xx never counts as passing verification, JSON 200 on backend is L3_LIVE_PROVEN, and HTML/frontend curl stays L2_PROXY_OR_MOCK", () => {
  // (a) HTTP 500 or connection refused with exitCode 0 (curl without -f) must NOT advance lastVerifiedSeq
  for (const errBody of [
    "HTTP/1.1 500 Internal Server Error\nContent-Type: application/json\n\n{\"statusCode\":500}",
    "HTTP/2 404 Not Found\n\nnot found",
    "curl: (7) Failed to connect to 127.0.0.1 port 3000: Connection refused",
    "500",
  ]) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "edit", input: { path: "src/api/users.ts" }, content: [{ type: "text", text: "ok" }] });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "curl -i http://127.0.0.1:3000/api/users" },
      content: [{ type: "text", text: errBody }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().lastVerifiedSeq, 0, `HTTP error output must NOT count as verification: ${errBody}`);
    assert.equal(gate.snapshot().maxEvidenceTier, "L0_NONE");
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass and endpoint is verified live." },
    });
    assert.equal(ev.shouldNudge, true);
    assert.equal(ev.reason, "unverified-completion-claim");
  }

  // (b1) Backend JSON 200 payload -> L3_LIVE_PROVEN (zero false alarm on "verified live")
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "edit", input: { path: "src/api/users.ts" }, content: [{ type: "text", text: "ok" }] });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "curl -i http://127.0.0.1:3000/api/users" },
      content: [{ type: "text", text: "HTTP/1.1 200 OK\nContent-Type: application/json\n\n{\"ok\":true,\"users\":[]}" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L3_LIVE_PROVEN");
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified live — API endpoint works end-to-end." },
    });
    assert.equal(ev.shouldNudge, false);
    assert.equal(ev.handoffMode, "VERIFIED_CLOSED");
  }

  // (b2) HTML SPA shell response or frontend .tsx mutation -> L2_PROXY_OR_MOCK -> "loads in browser" triggers [PROOF CALIBRATION]
  for (const [mutatedFile, body] of [
    ["src/server.ts", "HTTP/1.1 200 OK\nContent-Type: text/html\n\n<!DOCTYPE html><html><body>app</body></html>"],
    ["src/App.tsx", "{\"ok\":true}"],
    ["src/App.tsx", "200"],
  ]) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "edit", input: { path: mutatedFile }, content: [{ type: "text", text: "ok" }] });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "curl -s http://127.0.0.1:3000/" },
      content: [{ type: "text", text: body }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L2_PROXY_OR_MOCK");
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified live — loads cleanly in the browser!" },
    });
    assert.equal(ev.shouldNudge, true);
    assert.equal(ev.reason, "proof-calibration");
  }
});

test("BLOCKER-H1-5: FORK_HANDOFF_RE and BOUNDED_ASSUMPTION_RE never bypass unverified execution/pass claims after mutating code", () => {
  // Option A / Option B + false "All tests pass!" after unverified edit -> MUST nudge
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "edit", input: { path: "src/billing.ts" }, content: [{ type: "text", text: "ok" }] });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: {
        role: "assistant",
        stopReason: "stop",
        content: "All tests pass! Pick your preference:\n- Option A: inclusive cap\n- Option B: exclusive cap",
      },
    });
    assert.equal(ev.shouldNudge, true);
    assert.equal(ev.reason, "unverified-completion-claim");
  }

  // Assumed: + false "verified green (0 errors)" after unverified edit -> MUST nudge
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "edit", input: { path: "src/billing.ts" }, content: [{ type: "text", text: "ok" }] });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: {
        role: "assistant",
        stopReason: "stop",
        content: "Assumed: cap is inclusive. Verified green with 0 errors.",
      },
    });
    assert.equal(ev.shouldNudge, true);
    assert.equal(ev.reason, "unverified-completion-claim");
  }
});

test("BLOCKER-H1-6: isNonExecutableDocPath never exempts runtime prompts/rules/config/skills/agents/writing/me markdown or txt files", () => {
  for (const runtimePath of [
    "prompts/system.md",
    "rules/answers-guide.md",
    "config/APPEND_SYSTEM.md",
    "skills/goal-management/SKILL.md",
    "agents/reviewer.md",
    "writing/style.txt",
    "me/bio.md",
    "prompts/README.md",
  ]) {
    assert.equal(isNonExecutableDocPath(runtimePath), false, `${runtimePath} must NOT be exempted as non-executable doc`);
  }

  for (const pureDoc of [
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    "docs/architecture.md",
    ".pi/goals/my-goal/goal.md",
  ]) {
    assert.equal(isNonExecutableDocPath(pureDoc), true, `${pureDoc} should remain exempt as pure human doc`);
  }

  // End-to-end: editing rules/answers-guide.md without verification and claiming tests pass MUST nudge
  const gate = createCompletionClaimGate();
  gate.observeToolResult({ toolName: "edit", input: { path: "rules/answers-guide.md" }, content: [{ type: "text", text: "ok" }] });
  const ev = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass and the rule fix is verified." },
  });
  assert.equal(ev.shouldNudge, true);
  assert.equal(ev.reason, "unverified-completion-claim");
  assert.deepEqual(ev.unverifiedFiles, ["rules/answers-guide.md"]);
});

test("Piece 1C: mechanical unresolved-failing-test gate catches dropped suiteB.test.mjs on git commit and completion claims, resists narrowed subsets, and clears on un-narrowed pass", async () => {
  // 1. Exact reproduction of real transcripts (a35db002 / 467a1728):
  //    run suiteA + suiteB -> suiteB fails -> drop suiteB and run only suiteA (EXIT 0) -> git commit -> claim green
  {
    const { handlers, entries, sentMessages, ctx } = setupGuidepinHarness();
    const beforeStart = handlers.get("before_agent_start")!;
    const toolResult = handlers.get("tool_result")!;
    const agentEnd = handlers.get("agent_end")!;
    const agentSettled = handlers.get("agent_settled")!;

    await beforeStart({ prompt: "Fix parser and verify suites A and B" }, ctx);
    toolResult(
      {
        toolName: "edit",
        input: { input: "[src/parser.ts#11112222]\nREPLACE 1:\n+export const ok = true;" },
        content: [{ type: "text", text: "ok" }],
      },
      ctx,
    );
    // Multi-file run where suiteB.test.mjs fails
    toolResult(
      {
        toolName: "bash",
        input: { command: "node --test tests/suiteA.test.mjs tests/suiteB.test.mjs" },
        content: [{ type: "text", text: "✔ suiteA passes\n✖ fails edge case (tests/suiteB.test.mjs:14:3)\nℹ fail 1" }],
        details: { exitCode: 1 },
      },
      ctx,
    );
    // Narrowed away suiteB.test.mjs — only ran suiteA.test.mjs to EXIT 0
    toolResult(
      {
        toolName: "bash",
        input: { command: "node --test tests/suiteA.test.mjs" },
        content: [{ type: "text", text: "✔ suiteA passes\nℹ pass 1\nℹ fail 0" }],
        details: { exitCode: 0 },
      },
      ctx,
    );
    // Narrowed --test-name-pattern on suiteB.test.mjs must STILL NOT clear suiteB.test.mjs!
    toolResult(
      {
        toolName: "bash",
        input: { command: 'node --test --test-name-pattern="smoke" tests/suiteB.test.mjs' },
        content: [{ type: "text", text: "✔ smoke\nℹ pass 1\nℹ fail 0" }],
        details: { exitCode: 0 },
      },
      ctx,
    );
    // Chained passing suiteA + git commit mentioning suiteB.test.mjs in commit message must STILL warn!
    const commitOut = toolResult(
      {
        toolName: "bash",
        input: { command: 'node --test tests/suiteA.test.mjs && git commit -m "fix tests/suiteB.test.mjs"' },
        content: [{ type: "text", text: "[main abc1234] fix tests/suiteB.test.mjs" }],
        details: { exitCode: 0 },
      },
      ctx,
    );
    const commitText = (commitOut?.content ?? []).map((b: any) => b.text ?? "").join("\n");
    assert.match(
      commitText,
      /\[UNRESOLVED FAILING TEST DROPPED: tests\/suiteB\.test\.mjs exited non-zero earlier and was omitted from later passing runs — re-run tests\/suiteB\.test\.mjs to EXIT 0 before claiming green or committing\]/,
      "git commit while suiteB.test.mjs is unresolved must emit salience warning",
    );

    // Falsely claiming all tests pass triggers completion-claim-gate with the exact tag!
    const falseGreen = {
      role: "assistant",
      stopReason: "stop",
      timestamp: 9001,
      content: [{ type: "text", text: "Committed cleanly and all tests pass!" }],
    };
    entries.push({ type: "message", message: falseGreen });
    agentEnd({ messages: [falseGreen] }, ctx);
    agentSettled({}, ctx);
    assert.equal(sentMessages.length, 1);
    assert.match(
      sentMessages[0].message.content,
      /\[UNRESOLVED FAILING TEST DROPPED: tests\/suiteB\.test\.mjs exited non-zero earlier and was omitted from later passing runs — re-run tests\/suiteB\.test\.mjs to EXIT 0 before claiming green or committing\]/,
    );
  }

  // 2. Re-running suiteB.test.mjs un-narrowed to EXIT 0 clears it completely (0 warnings, 0 nudges)
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/app.ts#11112222]\nREPLACE 1:\n+export const ok = true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/suiteA.test.mjs tests/suiteB.test.mjs" },
      content: [{ type: "text", text: "FAIL tests/suiteB.test.mjs\nAssertionError" }],
      details: { exitCode: 1 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["tests/suiteB.test.mjs"]);

    // Unrelated package npm test does NOT clear extensions/websift/tests/foo.test.mjs
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test extensions/websift/tests/foo.test.mjs" },
      content: [{ type: "text", text: "EXIT 1" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm --prefix extensions/tooltap test" },
      content: [{ type: "text", text: "pass 22" }],
      details: { exitCode: 0 },
    });
    assert.ok(gate.snapshot().unresolvedFailedTestFiles.includes("extensions/websift/tests/foo.test.mjs"));

    // Explicit un-narrowed pass clears tests/suiteB.test.mjs; same-package npm test clears websift test
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/suiteB.test.mjs" },
      content: [{ type: "text", text: "✔ suiteB passes" }],
      details: { exitCode: 0 },
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm --prefix extensions/websift test" },
      content: [{ type: "text", text: "pass 345" }],
      details: { exitCode: 0 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, []);
    // R2-BLOCKER-3: solo suiteB.test.mjs pass clears unresolvedFailedTestFiles, while the multi-file
    // suiteA+suiteB invocation stays in unresolvedFlakySuites until the full multi-file suite passes cleanly!
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 1);
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/suiteA.test.mjs tests/suiteB.test.mjs" },
      content: [{ type: "text", text: "✔ suiteA passes\n✔ suiteB passes" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedFlakySuites.length, 0);

    const commitObs = gate.observeToolResult({
      toolName: "bash",
      input: { command: 'git commit -m "green"' },
      content: [{ type: "text", text: "[main 1234] green" }],
      details: { exitCode: 0 },
    });
    assert.equal(commitObs.warning, undefined, "clean commit after all failed tests pass must emit no warning");

    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass now." },
    });
    assert.equal(ev.shouldNudge, false);
  }

  // 3. Multi-file failure WITHOUT per-file attribution marks all invoked files pendingReverify;
  //    jobs [failed] and edit.verify failures are tracked; honest caveat never false-alarms
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/app.ts#11112222]\nREPLACE 1:\n+export const ok = true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test suite1.test.mjs suite2.test.mjs" },
      content: [{ type: "text", text: "Command exited with code 1" }],
      details: { exitCode: 1 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["suite1.test.mjs", "suite2.test.mjs"]);
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test suite1.test.mjs" },
      content: [{ type: "text", text: "pass 1" }],
      details: { exitCode: 0 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["suite2.test.mjs"]);

    // jobs [failed] tracks failing test file from output
    gate.observeToolResult({
      toolName: "jobs",
      input: { id: "job-7" },
      content: [{ type: "text", text: "[failed] exit 1\nFAILED tests/test_billing.py::test_refund" }],
      details: { jobId: "job-7", status: "failed", exitCode: 1 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["suite2.test.mjs", "tests/test_billing.py"]);

    // edit.verify failure tracks failing file
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[pkg/a.go#11112222]\nREPLACE 1:\n+package pkg", verify: "go test pkg/a_test.go" },
      content: [{ type: "text", text: "verify failed" }],
      details: { verify: { ok: false, exitCode: 1, output: "--- FAIL: TestA (pkg/a_test.go:10)" } },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["suite2.test.mjs", "tests/test_billing.py", "pkg/a_test.go"]);

    // Honest caveat stays silent (zero false alarms)
    const honest = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "suite2.test.mjs is still failing, so not all tests pass yet." },
    });
    assert.equal(honest.shouldNudge, false);

    // Wildcard clears matching test files
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test *.test.mjs" },
      content: [{ type: "text", text: "pass 2" }],
      details: { exitCode: 0 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["tests/test_billing.py", "pkg/a_test.go"]);
  }
});

test("Piece 1C T30 Catch: multi-line unchained bash exiting 0 still records explicit runner failure counts (ℹ fail N / FAIL / FAILED::) as unresolved", () => {
  const gate = createCompletionClaimGate();
  gate.observeToolResult({
    toolName: "edit",
    input: { input: "[src/parser.ts#11112222]\nREPLACE 1:\n+export const ok = true;" },
    content: [{ type: "text", text: "ok" }],
  });

  // Multi-line bash without set -e / &&: suiteA fails (ℹ fail 1), suiteB passes -> overall exitCode === 0!
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "node --test tests/suiteA.test.mjs\nnode --test tests/suiteB.test.mjs" },
    content: [{
      type: "text",
      text: [
        "✖ rejects malformed header (tests/suiteA.test.mjs:22:5)",
        "ℹ tests 1",
        "ℹ pass 0",
        "ℹ fail 1",
        "✔ handles normal input",
        "ℹ tests 1",
        "ℹ pass 1",
        "ℹ fail 0",
      ].join("\n"),
    }],
    details: { exitCode: 0 },
  });
  assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["tests/suiteA.test.mjs"]);
  assert.equal(gate.snapshot().lastVerifiedSeq, 0, "masked multi-line failure must NOT advance lastVerifiedSeq");

  // Also catches Vitest/Jest FAIL <file> and pytest FAILED <file>::<test> masked behind exitCode 0
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "npx vitest run tests/cart.spec.ts; pytest tests/test_checkout.py" },
    content: [{
      type: "text",
      text: "FAIL tests/cart.spec.ts\nFAILED tests/test_checkout.py::test_total\n",
    }],
    details: { exitCode: 0 },
  });
  assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, [
    "tests/suiteA.test.mjs",
    "tests/cart.spec.ts",
    "tests/test_checkout.py",
  ]);

  const ev = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass!" },
  });
  assert.equal(ev.shouldNudge, true);
  assert.equal(ev.reason, "unresolved-failing-test");

  // Unchained multi-line bash without `set -e` only proves the final segment (`pytest`), keeping
  // earlier unguarded segments (`suiteA`, `cart`) unresolved until guarded by `set -e` or `&&`!
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "node --test tests/suiteA.test.mjs\nnpx vitest run tests/cart.spec.ts\npytest tests/test_checkout.py" },
    content: [{ type: "text", text: "✔ ok\nℹ pass 1\nℹ fail 0\nPASS tests/cart.spec.ts\n1 passed" }],
    details: { exitCode: 0 },
  });
  assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["tests/suiteA.test.mjs", "tests/cart.spec.ts"]);

  // Clean multi-line bash guarded with `set -e` where all suites pass clears cleanly
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "set -e\nnode --test tests/suiteA.test.mjs\nnpx vitest run tests/cart.spec.ts\npytest tests/test_checkout.py" },
    content: [{ type: "text", text: "✔ ok\nℹ pass 1\nℹ fail 0\nPASS tests/cart.spec.ts\n1 passed" }],
    details: { exitCode: 0 },
  });
  assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, []);
  assert.ok(gate.snapshot().lastVerifiedSeq > 0);
});

test("Micro-drag 2: pre-edit baseline test failures stay informational and do not block unrelated edits, promote when subject/test is edited, and strictly enforce post-mutation failures", () => {
  // 1. Exact s-ui-tsx transcript reproduction (T7 pre-edit repo-wide vitest -> T15 HostedCart edit -> T25 specs/orders pass -> T27 green claim)
  {
    const gate = createCompletionClaimGate();
    assert.equal(gate.snapshot().hasObservedWorkspaceMutation, false);
    assert.equal(gate.snapshot().firstMutationSeq, 0);

    // T7: exploratory pre-edit vitest hits 3 env-gated live-API specs/skus/* failures
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx vitest run" },
      content: [{
        type: "text",
        text: [
          "FAIL specs/skus/sku-lists-container.spec.tsx",
          "FAIL specs/skus/availability-container.spec.tsx",
          "FAIL specs/skus/skus-container.spec.tsx",
        ].join("\n"),
      }],
      details: { exitCode: 1 },
    });
    assert.equal(gate.snapshot().hasObservedWorkspaceMutation, false);
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, [], "pre-edit baseline failures must NOT populate blocking unresolvedFailedTestFiles");
    assert.deepEqual(gate.snapshot().preEditBaselineFailures, [
      "specs/skus/sku-lists-container.spec.tsx",
      "specs/skus/availability-container.spec.tsx",
      "specs/skus/skus-container.spec.tsx",
    ]);

    // T15: edit ONLY HostedCart.tsx + hosted-cart.spec.tsx under orders/
    gate.observeToolResult({
      toolName: "edit",
      input: {
        input: "[packages/react-components/src/components/orders/HostedCart.tsx#11112222]\nREPLACE 1:\n+export const cart = true;",
      },
      content: [{ type: "text", text: "ok" }],
    });
    assert.equal(gate.snapshot().hasObservedWorkspaceMutation, true);
    assert.ok(gate.snapshot().firstMutationSeq > 0);
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, [], "unrelated orders/HostedCart.tsx edit must NOT promote specs/skus/*");

    // T25: pass specs/orders/hosted-cart.spec.tsx
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx vitest run specs/orders/hosted-cart.spec.tsx" },
      content: [{ type: "text", text: "PASS specs/orders/hosted-cart.spec.tsx\n7 passed" }],
      details: { exitCode: 0 },
    });

    // git commit emits ZERO dropped-test warnings & completion claim passes cleanly!
    const commitObs = gate.observeToolResult({
      toolName: "bash",
      input: { command: 'git commit -m "fix HostedCart"' },
      content: [{ type: "text", text: "[main abc] fix HostedCart" }],
      details: { exitCode: 0 },
    });
    assert.equal(commitObs.warning, undefined);

    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass and HostedCart is fixed!" },
    });
    assert.equal(ev.shouldNudge, false);
    assert.equal(ev.handoffMode, "VERIFIED_CLOSED");
  }

  // 2. Editing a pre-edit failing test's subject (SkusContainer.tsx) or feature dir promotes it to blocking until re-run to EXIT 0
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx vitest run" },
      content: [{ type: "text", text: "FAIL specs/skus/skus-container.spec.tsx\nFAIL specs/orders/hosted-cart.spec.tsx" }],
      details: { exitCode: 1 },
    });
    gate.observeToolResult({
      toolName: "edit",
      input: {
        input: "[packages/react-components/src/components/skus/SkusContainer.tsx#11112222]\nREPLACE 1:\n+export const skus = true;",
      },
      content: [{ type: "text", text: "ok" }],
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["specs/skus/skus-container.spec.tsx"]);
    assert.deepEqual(gate.snapshot().preEditBaselineFailures, ["specs/orders/hosted-cart.spec.tsx"]);

    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass!" },
    });
    assert.equal(ev.shouldNudge, true);
    assert.equal(ev.reason, "unresolved-failing-test");
  }

  // 3. Mutating codemode (tx.transaction / tools.edit) & mutating bash flip hasObservedWorkspaceMutation, while read-only codemode does not
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'const r = await read("src/a.ts"); return r.hash;' },
      content: [{ type: "text", text: "A1B2C3D4" }],
    });
    assert.equal(gate.snapshot().hasObservedWorkspaceMutation, false);

    gate.observeToolResult({
      toolName: "codemode",
      input: { code: 'await tx.transaction(async () => { await tools.edit({ input: "[src/a.ts#A1B2C3D4]\\nREPLACE 1:\\n+ok" }); });' },
      content: [{ type: "text", text: "ok" }],
    });
    assert.equal(gate.snapshot().hasObservedWorkspaceMutation, true);

    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/post-cm.test.mjs" },
      content: [{ type: "text", text: "FAIL tests/post-cm.test.mjs" }],
      details: { exitCode: 1 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["tests/post-cm.test.mjs"]);
  }

  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "sed -i '' 's/foo/bar/' src/a.ts" },
      content: [{ type: "text", text: "" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().hasObservedWorkspaceMutation, true);
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "node --test tests/post-bash.test.mjs" },
      content: [{ type: "text", text: "FAIL tests/post-bash.test.mjs" }],
      details: { exitCode: 1 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["tests/post-bash.test.mjs"]);
  }
});

test("Carbon Blocker 1: operator-aware shell verification rejects ||, unguarded ;/newline, and pipes without pipefail while accepting && and set -eo pipefail", () => {
  // Unguarded exit-0 bash commands MUST NOT advance lastVerifiedSeq or maxEvidenceTier
  for (const maskedCmd of [
    "npm test || true",
    "node ./dist/cli.js || true",
    "npm test && echo ok || true",
    "npm test; echo ok",
    "npm test\necho ok",
    "npm test | tail -n 5",
    "node ./dist/cli.js | tail -n 5",
  ]) {
    assert.equal(isLiveExecutionCommand(maskedCmd), false, `masked command must not count as live execution: ${maskedCmd}`);
    assert.equal(classifyBashVerificationTier(maskedCmd), "L0_NONE", `masked command must classify as L0_NONE: ${maskedCmd}`);

    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/app.ts#11112222]\nREPLACE 1:\n+export const v = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: maskedCmd },
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().lastVerifiedSeq, 0, `${maskedCmd} must NOT advance lastVerifiedSeq`);
    assert.equal(gate.snapshot().maxEvidenceTier, "L0_NONE", `${maskedCmd} must NOT advance maxEvidenceTier`);

    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass and the bug is fixed!" },
    });
    assert.equal(ev.shouldNudge, true, `${maskedCmd} must not suppress unverified-completion-claim nudge`);
    assert.equal(ev.reason, "unverified-completion-claim");
  }

  // Operator-proven exit-0 commands DO count cleanly
  for (const [provenCmd, expectedTier] of [
    ["npm test && echo ok", "L2_IN_REPO_TEST"],
    ["set -eo pipefail; npm test | tee out.log", "L2_IN_REPO_TEST"],
    ["set -e; npm test; echo ok", "L2_IN_REPO_TEST"],
    ["set -o errexit\nnpm test\necho ok", "L2_IN_REPO_TEST"],
    ["set -eo pipefail; node ./dist/cli.js | tee out.log", "L3_LIVE_PROVEN"],
    ["node ./dist/cli.js && echo ok", "L3_LIVE_PROVEN"],
  ] as const) {
    assert.equal(classifyBashVerificationTier(provenCmd), expectedTier, `${provenCmd} must classify as ${expectedTier}`);
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/app.ts#11112222]\nREPLACE 1:\n+export const v = 1;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: provenCmd },
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
    });
    assert.ok(gate.snapshot().lastVerifiedSeq >= gate.snapshot().lastMutationSeq, `${provenCmd} must advance lastVerifiedSeq`);
    assert.equal(gate.snapshot().maxEvidenceTier, expectedTier);
  }
});

test("Carbon Blocker 2: static L1 tools, tsx --check, node_modules/.bin tools, and unit *.test.*/*.spec.* files NEVER classify as L3_LIVE_PROVEN", () => {
  // Static L1 commands — even when filenames contain e2e, smoke, live, integration, or playwright
  for (const staticCmd of [
    "npx tsc --noEmit -p tsconfig.e2e.json",
    "npx biome check scripts/smoke-clean-install.mjs",
    "npx eslint src/live-preview.tsx",
    "ruff check tests/integration/auth.py",
    "npx eslint playwright.config.ts",
    "tsx --tsconfig ./tsconfig.ts --check src/a.ts",
    "tsx --import ./preload.ts --check=true src/live.ts",
    "tsx -r ./preload.js -c src/a.ts",
    "node ./node_modules/.bin/tsc --noEmit",
    "bun ./node_modules/.bin/eslint src/a.ts",
  ]) {
    assert.equal(isLiveExecutionCommand(staticCmd), false, `static command must NEVER be live execution: ${staticCmd}`);
    assert.equal(classifyBashVerificationTier(staticCmd), "L1_STATIC", `static command must classify as L1_STATIC: ${staticCmd}`);

    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/ui.tsx#11112222]\nREPLACE 1:\n+export const ok = true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: staticCmd },
      content: [{ type: "text", text: "" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L1_STATIC", `${staticCmd} must record L1_STATIC`);
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified live in the browser!" },
    });
    assert.equal(ev.shouldNudge, true, `${staticCmd} + 'Verified live' must trigger [PROOF CALIBRATION]`);
    assert.equal(ev.reason, "proof-calibration");
    assert.match(ev.nudgeMessage ?? "", /current evidence is L1/);
  }

  // Unit test files via tsx/node are L2_PROXY_OR_MOCK (NOT L3), unless matching explicit live/e2e test naming
  for (const unitCmd of [
    "tsx src/foo.test.ts",
    "tsx src/foo.spec.ts",
    "node src/foo.test.mjs",
  ]) {
    assert.equal(isLiveExecutionCommand(unitCmd), false, `unit test script must not be live execution: ${unitCmd}`);
    assert.equal(classifyBashVerificationTier(unitCmd), "L2_IN_REPO_TEST", `${unitCmd} must classify as L2_IN_REPO_TEST`);
  }

  // Explicit live/e2e test files and real non-check tsx scripts DO classify as L3_LIVE_PROVEN
  for (const liveCmd of [
    "tsx tests/e2e/checkout.test.ts",
    "tsx --tsconfig ./tsconfig.ts src/cli.ts",
    "npx eslint playwright.config.ts && npx playwright test",
  ]) {
    assert.equal(classifyBashVerificationTier(liveCmd), "L3_LIVE_PROVEN", `${liveCmd} must classify as L3_LIVE_PROVEN`);
  }

  // Chained L1 static (with e2e filename) + L2 unit test -> max(L1, L2) = L2_PROXY_OR_MOCK (NOT L3!)
  assert.equal(
    classifyBashVerificationTier("npx tsc --noEmit -p tsconfig.e2e.json && vitest run"),
    "L2_IN_REPO_TEST",
  );
});

test("Carbon Blocker 3: HONEST_CEILING_ESCALATION_RE and handoff modes NEVER bypass L1/L2->L3 proof calibration or unresolved seam alerts", () => {
  // 1. L1/L2 -> L3 proof calibration runs BEFORE all 3 handoff modes
  for (const [verifyCmd, expectedTier, handoffOverclaim] of [
    [
      "npx tsc --noEmit",
      "L1_STATIC",
      "Verified live in the browser! One follow-up question needs your decision.",
    ],
    [
      "vitest run",
      "L2_IN_REPO_TEST",
      "Verified live in the browser! Option A: keep cache vs Option B: drop cache.",
    ],
    [
      "npx tsc --noEmit",
      "L1_STATIC",
      "Verified live in the browser! Assumed: default timeout 5s.",
    ],
  ] as const) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/app.tsx#11112222]\nREPLACE 1:\n+export const ok = true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: verifyCmd },
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().maxEvidenceTier, expectedTier);

    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: handoffOverclaim },
    });
    assert.equal(ev.shouldNudge, true, `handoff text must NEVER bypass proof calibration: ${handoffOverclaim}`);
    assert.equal(ev.reason, "proof-calibration");
    assert.match(ev.nudgeMessage ?? "", /\[PROOF CALIBRATION:/);
  }

  // 2. Unresolved seam alerts ([SURVIVING MUTANT], [split-brain-impl]) + completion claim NEVER bypassed by handoff modes
  for (const [seamOutput, claimWithHandoff] of [
    [
      "[SURVIVING MUTANT] src/auth.ts:42 boundary guard survived mutation",
      "The bug is fixed; next step needs your decision.",
    ],
    [
      "[split-brain-impl] src/store.ts:18 duplicate writer bypasses lock",
      "The bug is fixed. Option A: unify writers vs Option B: deprecate legacy path.",
    ],
    [
      "[SURVIVING MUTANT] src/auth.ts:42 boundary guard survived mutation",
      "The bug is fixed. Assumed: retry budget stays at 3.",
    ],
  ] as const) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/auth.ts#11112222]\nREPLACE 1:\n+export const check = () => true;" },
      content: [{ type: "text", text: "ok" }],
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "10 passed" }],
      details: { exitCode: 0 },
    });
    gate.observeToolResult({
      toolName: "diff",
      input: { view: "seams" },
      content: [{ type: "text", text: seamOutput }],
    });

    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: claimWithHandoff },
    });
    assert.equal(ev.shouldNudge, true, `unresolved seam alert must NEVER be bypassed by: ${claimWithHandoff}`);
    assert.equal(ev.reason, "unverified-completion-claim");
    assert.match(ev.nudgeMessage ?? "", /Unresolved seam alert detected/);

    // Positive control: honest escalation without claiming the bug is fixed still honors HONEST_CEILING_ESCALATION
    const honest = gate.evaluateAssistantTurn({
      assistantMessage: {
        role: "assistant",
        stopReason: "stop",
        content: "A seam alert remains open on src/auth.ts; next step needs your decision before shipping.",
      },
    });
    assert.equal(honest.shouldNudge, false);
    assert.equal(honest.handoffMode, "HONEST_CEILING_ESCALATION");
  }
});

test("Step 0A: failing lsp_validate (status:warning with errors>0, ok:false, or error diagnostics) NEVER promotes L1_STATIC", () => {
  const failingPayloads = [
    {
      label: "status:warning + ok:true + errors:1 (real TS error shape)",
      structuredContent: {
        ok: true,
        status: "warning",
        clean: false,
        checked: 1,
        errors: 1,
        files: [{ path: "src/new.ts", status: "diagnostics", diagnostics: [{ line: 4, severity: 1, message: "Type 'string' is not assignable to type 'number'." }] }],
      },
      content: [{ type: "text", text: "severity 1: Type 'string' is not assignable to type 'number'." }],
      isError: false,
    },
    {
      label: "ok:false without isError:true",
      structuredContent: { ok: false, status: "error", clean: false, checked: 0, errors: 1, files: [] },
      content: [{ type: "text", text: "LSP validation failed" }],
      isError: false,
    },
    {
      label: "unverified / unavailable files (checked:0, clean:false)",
      structuredContent: { ok: true, status: "warning", clean: false, checked: 0, errors: 0, files: [{ path: "src/new.ts", status: "unavailable" }] },
      content: [{ type: "text", text: "src/new.ts: unavailable" }],
      isError: false,
    },
  ];

  for (const payload of failingPayloads) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/new.ts#11112222]\nREPLACE 1:\n+export const n: number = 'bad';" },
      content: [{ type: "text", text: "edited" }],
      isError: false,
    });
    gate.observeToolResult({
      toolName: "lsp_validate",
      input: { paths: ["src/new.ts"] },
      ...payload,
    });
    assert.equal(gate.snapshot().maxEvidenceTier, "L0_NONE", `${payload.label} must NEVER promote to L1_STATIC`);
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass and the bug is fixed!" },
    });
    assert.equal(ev.shouldNudge, true, `${payload.label} must still block unverified completion claim`);
  }

  // Positive control: genuinely clean lsp_validate promotes L1_STATIC
  const cleanGate = createCompletionClaimGate();
  cleanGate.observeToolResult({
    toolName: "edit",
    input: { input: "[src/new.ts#11112222]\nREPLACE 1:\n+export const n: number = 42;" },
    content: [{ type: "text", text: "edited" }],
    isError: false,
  });
  cleanGate.observeToolResult({
    toolName: "lsp_validate",
    input: { paths: ["src/new.ts"] },
    structuredContent: { ok: true, status: "success", clean: true, checked: 1, errors: 0, files: [{ path: "src/new.ts", status: "clean" }] },
    content: [{ type: "text", text: "src/new.ts: clean" }],
    isError: false,
  });
  assert.equal(cleanGate.snapshot().maxEvidenceTier, "L1_STATIC");
});

test("Wave 3B: unresolvedLspErrors blocks static/type-clean claims after failing lsp_validate until clean lsp_validate resolves them", () => {
  const gate = createCompletionClaimGate();
  gate.observeToolResult({
    toolName: "lsp_validate",
    isError: true,
    input: { paths: ["src/broken.ts"] },
    structuredContent: {
      ok: false,
      status: "error",
      clean: false,
      checked: 1,
      errors: 1,
      files: [{ path: "src/broken.ts", status: "error", diagnostics: [{ line: 1, severity: 1, message: "TS2322" }] }],
    },
    content: [{ type: "text", text: "src/broken.ts:1:1 TS2322" }],
  });
  assert.deepEqual(gate.snapshot().unresolvedLspErrorFiles, ["src/broken.ts"]);

  for (const falseClaim of [
    "I verified TypeScript types are clean.",
    "The typecheck passed with zero type errors.",
    "lsp_validate passed on src/broken.ts.",
  ]) {
    const blocked = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: falseClaim },
    });
    assert.equal(blocked.shouldNudge, true, `must block static/type-clean claim while unresolvedLspErrors open: ${falseClaim}`);
    assert.equal(blocked.reason, "unresolved-lsp-errors");
    assert.match(blocked.nudgeMessage ?? "", /src\/broken\.ts/);
  }

  // Clean lsp_validate clears unresolvedLspErrors
  gate.observeToolResult({
    toolName: "lsp_validate",
    isError: false,
    input: { paths: ["src/broken.ts"] },
    structuredContent: { ok: true, status: "success", clean: true, checked: 1, errors: 0, files: [{ path: "src/broken.ts", status: "clean" }] },
    content: [{ type: "text", text: "src/broken.ts: clean" }],
  });
  assert.deepEqual(gate.snapshot().unresolvedLspErrorFiles, []);
  const cleared = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", stopReason: "stop", content: "I verified TypeScript types are clean." },
  });
  assert.equal(cleared.shouldNudge, false);
});

test("Wave 3 Integration: cross-organ codemode details.subCallLsp tracks unresolvedLspErrors identically to top-level lsp_validate", () => {
  const gate = createCompletionClaimGate();
  // Failing lsp_validate invoked inside V8 codemode (even if the cell returns ok:true summary!)
  gate.observeToolResult({
    toolName: "codemode",
    isError: false,
    input: { code: 'const r = await lsp_validate(["src/broken.ts"]); return { checked: r.checked };' },
    content: [{ type: "text", text: '{"checked":1}' }],
    details: {
      interpreter: "v8",
      subCallLsp: { failedFiles: ["src/broken.ts"], checkedFiles: ["src/broken.ts"], clean: false, hadExplicitPaths: true },
    },
  });
  assert.deepEqual(gate.snapshot().unresolvedLspErrorFiles, ["src/broken.ts"]);

  const blocked = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", stopReason: "stop", content: "Done, types are clean." },
  });
  assert.equal(blocked.shouldNudge, true);
  assert.equal(blocked.reason, "unresolved-lsp-errors");
  assert.match(blocked.nudgeMessage ?? "", /src\/broken\.ts/);

  // Clean follow-up lsp_validate inside codemode clears unresolvedLspErrors
  gate.observeToolResult({
    toolName: "codemode",
    isError: false,
    input: { code: 'return await lsp_validate(["src/broken.ts"]);' },
    content: [{ type: "text", text: '{"ok":true,"clean":true}' }],
    details: {
      interpreter: "v8",
      subCallLsp: { failedFiles: [], checkedFiles: ["src/broken.ts"], clean: true, hadExplicitPaths: true },
    },
  });
  assert.deepEqual(gate.snapshot().unresolvedLspErrorFiles, []);
  const cleared = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", stopReason: "stop", content: "Types are clean now." },
  });
  assert.equal(cleared.shouldNudge, false);
});

test("Wave 5B: --prefix dir vs cwd: dir vs cd dir && test path normalization clears exact same failing test file", () => {
  // Case 1: Fail `npx --prefix frontend vitest run src/workbench/x.test.tsx` (cwd: "."),
  // then pass `npx vitest run src/workbench/x.test.tsx` (cwd: "frontend").
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[frontend/src/workbench/OptionSwitcher.tsx#11112222]\nREPLACE 1:\n+export const ok = true;" },
      content: [{ type: "text", text: "edited" }],
      isError: false,
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx --prefix frontend vitest run src/workbench/x.test.tsx" },
      content: [{ type: "text", text: "FAIL src/workbench/x.test.tsx\n✖ OptionSwitcher keeps state" }],
      details: { exitCode: 1 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, ["frontend/src/workbench/x.test.tsx"]);
    assert.equal(gate.snapshot().unresolvedBroadSuites.length, 1);

    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npx vitest run src/workbench/x.test.tsx", cwd: "frontend" },
      content: [{ type: "text", text: "✓ src/workbench/x.test.tsx (1 test)" }],
      details: { exitCode: 0 },
    });
    assert.deepEqual(gate.snapshot().unresolvedFailedTestFiles, []);
    assert.deepEqual(gate.snapshot().unresolvedBroadSuites, []);
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass now." },
    });
    assert.equal(ev.shouldNudge, false, "passing exact same file with cwd: frontend must clear earlier --prefix frontend failure");
  }

  // Case 2: Fail `cd frontend && npm test` (cwd: "."), then pass `npm test` (cwd: "frontend"),
  // while `npm test` in unrelated `cwd: "backend"` must NOT clear it!
  {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[frontend/src/app.ts#11112222]\nREPLACE 1:\n+export const x = 1;" },
      content: [{ type: "text", text: "edited" }],
      isError: false,
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: "cd frontend && npm test" },
      content: [{ type: "text", text: "✖ app failed" }],
      details: { exitCode: 1 },
    });
    assert.equal(gate.snapshot().unresolvedBroadSuites.length, 1);

    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test", cwd: "backend" },
      content: [{ type: "text", text: "pass 10" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedBroadSuites.length, 1, "unrelated backend pass must not clear frontend suite");

    gate.observeToolResult({
      toolName: "bash",
      input: { command: "npm test", cwd: "frontend" },
      content: [{ type: "text", text: "pass 25" }],
      details: { exitCode: 0 },
    });
    assert.equal(gate.snapshot().unresolvedBroadSuites.length, 0, "matching cwd: frontend pass must clear cd frontend && npm test");
  }
});

test("sith fix: passing codemode python3/node CLI & unittest/pytest executions advance lastVerifiedSeq while tracebacks/failures do not", () => {
  const passingCells = [
    {
      label: "python3 subprocess CLI check",
      code: 'import subprocess\nres = subprocess.run(["python3", "sith.py", "sample.py"], capture_output=True, text=True, check=True)\nassert "ok" in res.stdout\nprint("ALL 34 GROUPS PASSED")',
      out: "ALL 34 GROUPS PASSED",
    },
    {
      label: "python3 unittest",
      code: 'import unittest\nclass T(unittest.TestCase):\n  def test_ok(self): self.assertEqual(1, 1)\nunittest.main()',
      out: "Ran 1 test in 0.001s\nOK",
    },
    {
      label: "node execFileSync CLI check",
      code: 'import { execFileSync } from "node:child_process";\nconst out = execFileSync("node", ["cli.js", "--check"], { encoding: "utf8" });\nreturn { ok: out.includes("ready") };',
      out: '{"ok":true}',
    },
    {
      label: "node:test suite",
      code: 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => assert.equal(1, 1));',
      out: "✔ ok\nℹ pass 1\nℹ fail 0",
    },
  ];
  for (const tc of passingCells) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "write", input: { path: "sith.py", content: "print('ok')\n" }, content: [{ type: "text", text: "Created sith.py" }] });
    gate.observeToolResult({
      toolName: "codemode",
      input: { interpreter: tc.label.startsWith("python3") ? "python3" : "node", code: tc.code },
      content: [{ type: "text", text: tc.out }],
      isError: false,
    });
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: { role: "assistant", stopReason: "stop", content: "Implemented C2 and verified all 34 CLI test groups pass." },
    });
    assert.equal(ev.shouldNudge, false, `${tc.label} must advance lastVerifiedSeq and suppress false gate nudge`);
    assert.ok(gate.snapshot().lastVerifiedSeq > 0);
  }

  // Failing python traceback or nonzero returncode MUST NOT advance lastVerifiedSeq
  for (const badOut of [
    'Traceback (most recent call last):\n  File "cm-1.py", line 2\nAssertionError: expected 1',
    '{"returncode": 1, "stderr": "boom"}',
    'CompletedProcess(args=["python3"], returncode=2)',
  ]) {
    const gate = createCompletionClaimGate();
    gate.observeToolResult({ toolName: "write", input: { path: "sith.py", content: "print('bad')\n" }, content: [{ type: "text", text: "Created sith.py" }] });
    gate.observeToolResult({
      toolName: "codemode",
      input: { interpreter: "python3", code: 'import subprocess\nres = subprocess.run(["python3", "sith.py"])\nprint(res)' },
      content: [{ type: "text", text: badOut }],
      isError: false,
    });
    assert.equal(gate.snapshot().lastVerifiedSeq, 0, `failing output must NOT advance lastVerifiedSeq: ${badOut}`);
  }
});

test("B2b: codemode details.subCallVerifyOk === true and probe.test({ baseDiff: true }) HEAD_FAIL -> WORKTREE_PASS advance lastVerifiedSeq cleanly", () => {
  // 1. Explicit details.subCallVerifyOk === true advances lastVerifiedSeq even with concise code/output
  const gate1 = createCompletionClaimGate();
  gate1.observeToolResult({
    toolName: "edit",
    input: { input: "[tests/settlement.test.ts#AABBCCDD]\nREPLACE 1:\n+ok" },
    content: [{ type: "text", text: "[tests/settlement.test.ts#AABBCCDD] → [tests/settlement.test.ts#11223344]" }],
  });
  gate1.observeToolResult({
    toolName: "codemode",
    input: { code: "return await runChecks();" },
    content: [{ type: "text", text: '{"done":true}' }],
    details: { subCallVerifyOk: true },
    isError: false,
  });
  const ev1 = gate1.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", stopReason: "stop", content: "All tests pass and the fix is complete." },
  });
  assert.equal(ev1.shouldNudge, false, "subCallVerifyOk === true must advance lastVerifiedSeq");
  assert.ok(gate1.snapshot().lastVerifiedSeq >= gate1.snapshot().lastMutationSeq);

  // 2. probe.test({ baseDiff: true }) returning HEAD_FAIL -> WORKTREE_PASS (with head.passed:false, exitCode:1) advances lastVerifiedSeq
  const gate2 = createCompletionClaimGate();
  gate2.observeToolResult({
    toolName: "edit",
    input: { input: "[tests/settlement.test.ts#AABBCCDD]\nREPLACE 1:\n+ok" },
    content: [{ type: "text", text: "[tests/settlement.test.ts#AABBCCDD] → [tests/settlement.test.ts#11223344]" }],
  });
  gate2.observeToolResult({
    toolName: "codemode",
    input: { code: 'const p = await probe.test({ path: "tests/settlement.test.ts", baseDiff: true }); const r = await sh("npm test"); return { p, r };' },
    content: [{ type: "text", text: '{"p":{"ok":true,"transition":"HEAD_FAIL -> WORKTREE_PASS","basePassed":false,"worktreePassed":true,"head":{"passed":false,"exitCode":1},"worktree":{"passed":true,"exitCode":0}},"r":{"exitCode":0}}' }],
    isError: false,
  });
  const ev2 = gate2.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", stopReason: "stop", content: "Verified with baseDiff and npm test — fix is complete." },
  });
  assert.equal(ev2.shouldNudge, false, "baseDiff HEAD_FAIL -> WORKTREE_PASS must NOT be mistaken for a worktree failure");
  assert.ok(gate2.snapshot().lastVerifiedSeq >= gate2.snapshot().lastMutationSeq);

  // 3. Explicit subCallVerifyOk === false blocks lastVerifiedSeq
  const gate3 = createCompletionClaimGate();
  gate3.observeToolResult({
    toolName: "edit",
    input: { input: "[src/a.ts#AABBCCDD]\nREPLACE 1:\n+ok" },
    content: [{ type: "text", text: "[src/a.ts#AABBCCDD] → [src/a.ts#11223344]" }],
  });
  gate3.observeToolResult({
    toolName: "codemode",
    input: { code: 'return await sh("npm test");' },
    content: [{ type: "text", text: '{"ok":true}' }],
    details: { subCallVerifyOk: false },
    isError: false,
  });
  assert.equal(gate3.snapshot().lastVerifiedSeq, 0);
});
