import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ALIGNMENT_CHECK_ENTRY_TYPE,
  ALIGNMENT_CHECK_REMINDER,
  DUPLICATE_SPIN_ENTRY_TYPE,
  DUPLICATE_SPIN_REMINDER,
  INPUT_REMINDER,
  INVERT_ENTRY_TYPE,
  MAX_REMINDER_TOKENS,
  REFRESH_ENTRY_TYPE,
  START_OFFSET,
  STRATEGIC_IGNITION_ENTRY_TYPE,
  STRATEGIC_IGNITION_REMINDER,
  TOKEN_INTERVAL,
  SUBAGENT_VERIFY_ENTRY_TYPE,
  SUBAGENT_VERIFY_REMINDER,
  TWO_STRIKE_INVERT_REMINDER,
  activeEntryStart,
  buildReminderCapsule,
  collectSessionMetrics,
  createAlignmentFrictionTracker,
  createDuplicateSpinTracker,
  createTwoStrikeTracker,
  detectStrategicIgnition,
  estimateStringTokens,
  extractEditedPaths,
  isAlignmentChallengePrompt,
  isBashFailure,
  isTestFilePath,
  latestRefreshBucket,
  tokenBucket,
} from "./append-salience.ts";
import promptRuntime, { LENS_ENTRY_TYPE, PARENT_FRAMES_MOUNTED_ENTRY_TYPE, POST_COMPRESS_RECALL_ENTRY_TYPE, STRATEGY_CUSTOM_TYPE, partnerMarkerLabel, partnerMarkerLine } from "./index.ts";
import { COMPLETION_CLAIM_GATE_ENTRY_TYPE } from "./completion-claim-gate.ts";
import { SignalRingBuffer, hasMoneyScalingArithmetic } from "./signal-bus.ts";

const appendFixture = "HOST APPEND MUST NOT BE COPIED INTO A REMINDER";

test("authored reminders retain distinct roles, 120K cadence constants, and 4 StateHarness records", () => {
  assert.equal(TOKEN_INTERVAL, 120_000);
  assert.equal(START_OFFSET, 120_000);
  const capsule = buildReminderCapsule();
  assert.match(INPUT_REMINDER, /^⟡ Partner — not executor\./);
  assert.ok(estimateStringTokens(INPUT_REMINDER) <= 100, "exported totem must stay compact");
  assert.match(capsule, /not a new task, intent, or permission/);
  assert.match(capsule, /Real Outcome & Hypothesis/);
  assert.match(capsule, /Co-Change \/ Blast-Radius Map/);
  assert.match(capsule, /Broken Premises & Triggered Preferences/);
  assert.match(capsule, /Rejected Approaches \(& Why\) \+ Open objectives:/);
  assert.match(capsule, /compress/);
  assert.ok(!capsule.includes(INPUT_REMINDER));
  assert.ok(estimateStringTokens(capsule) <= MAX_REMINDER_TOKENS);
  assert.equal(
    TWO_STRIKE_INVERT_REMINDER,
    "[2-strike-invert] Two failed attempts on the same target. Stop patching — isolate and test the shared premise with a minimal check before attempt #3.",
  );
});

test("periodic reminder refuses truncation of its complete contract", () => {
  const capsule = buildReminderCapsule();
  assert.ok(capsule.startsWith("<append-salience-refresh>"));
  assert.ok(capsule.endsWith("</append-salience-refresh>"));
  assert.throws(() => buildReminderCapsule(1), /exceeds 1/);
});

test("counts active tokens and tool results across the last compaction boundary", () => {
  const entries = [
    { id: "old", type: "message", message: { role: "user", content: "discarded" } },
    { id: "kept", type: "message", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "kept output" }] } },
    { id: "compact", type: "compaction", firstKeptEntryId: "kept" },
    { id: "new", type: "message", message: { role: "toolResult", toolName: "grep", content: [{ type: "text", text: "new output" }] } },
  ];

  assert.deepEqual(activeEntryStart(entries), { start: 1, compactionId: "compact" });
  const metrics = collectSessionMetrics(entries);
  assert.equal(metrics.toolCalls, 2);
  assert.equal(metrics.compactionId, "compact");
  assert.ok(metrics.rawTokens > 0);
});

test("120k thresholds and branch-local token positions suppress repeats", () => {
  for (const [tokens, expected] of [
    [0, 0],
    [119_999, 0],
    [120_000, 1],
    [239_999, 1],
    [240_000, 2],
    [359_999, 2],
    [360_000, 3],
  ]) {
    assert.equal(tokenBucket(tokens), expected, `tokens=${tokens}`);
  }
  for (const invalid of [NaN, Infinity, -1]) assert.equal(tokenBucket(invalid), 0);

  const entries = [
    { type: "custom", customType: REFRESH_ENTRY_TYPE, data: { compactionId: "a", bucket: 1, contextTokens: 120_000 } },
    { type: "custom", customType: REFRESH_ENTRY_TYPE, data: { compactionId: "b", bucket: 3, contextTokens: 360_000 } },
    { type: "custom", customType: REFRESH_ENTRY_TYPE, data: { compactionId: "a", bucket: 2, contextTokens: 240_000 } },
  ];
  assert.equal(latestRefreshBucket(entries, "a"), 2);
  assert.equal(latestRefreshBucket(entries, "b"), 3);
  assert.equal(latestRefreshBucket(entries, "missing"), 0);
});

test("legacy 30k markers translate cleanly into 120k buckets", () => {
  const marker = (data: Record<string, unknown>) => [{ type: "custom", customType: REFRESH_ENTRY_TYPE, data: { compactionId: "a", ...data } }];
  // Legacy bucket 1 = 50k (<120k -> 0), bucket 4 = 140k (bucket 1), bucket 8 = 260k (bucket 2).
  assert.equal(latestRefreshBucket(marker({ bucket: 1 }), "a"), 0);
  assert.equal(latestRefreshBucket(marker({ bucket: 4 }), "a"), 1);
  assert.equal(latestRefreshBucket(marker({ bucket: 8 }), "a"), 2);
  assert.equal(latestRefreshBucket(marker({ bucket: 99, contextTokens: 120_000 }), "a"), 1);
  assert.equal(latestRefreshBucket(marker({ bucket: NaN, contextTokens: Infinity }), "a"), 0);
});

function setupHarness(initialTokens = 10_000) {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const commands: string[] = [];
  const appended: Array<{ customType: string; data: any }> = [];
  const entries: any[] = [];
  const notices: string[] = [];
  const renderers: Array<{ customType: string; render: (entry: any, view: any, theme: any) => any }> = [];

  const pi = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      handlers.set(name, handler);
    },
    registerCommand(name: string) {
      commands.push(name);
    },
    registerEntryRenderer(customType: string, render: (entry: any, view: any, theme: any) => any) {
      renderers.push({ customType, render });
    },
    appendEntry(customType: string, data: unknown) {
      appended.push({ customType, data });
      entries.push({ type: "custom", customType, data });
    },
  };
  promptRuntime(pi as never);

  const ctx: any = {
    getContextUsage: () => ({ tokens: initialTokens, percent: 10 }),
    getSystemPrompt: () => "native-base-prompt",
    sessionManager: { getBranch: () => entries },
    ui: { notify: (message: string) => notices.push(message) },
  };

  return { handlers, commands, appended, entries, notices, renderers, ctx };
}

async function withEnv(key: string, value: string | undefined, fn: () => Promise<void> | void) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test("registers factual inflection + prompt + completion-gate hooks, no provider mutation hook, and /prompt command", () => {
  const { handlers, commands, renderers } = setupHarness();
  assert.deepEqual(
    [...handlers.keys()].sort(),
    [
      "agent_before_settle",
      "agent_end",
      "agent_settled",
      "before_agent_start",
      "context",
      "message_end",
      "message_update",
      "session_before_compact",
      "session_compact",
      "session_compact_failed",
      "session_start",
      "tool_call",
      "tool_result",
    ],
  );
  assert.equal(handlers.has("before_provider_request"), false);
  assert.deepEqual(commands, ["prompt"]);
  assert.deepEqual(renderers.map((r) => r.customType).sort(), [
    REFRESH_ENTRY_TYPE,
    INVERT_ENTRY_TYPE,
    DUPLICATE_SPIN_ENTRY_TYPE,
    COMPLETION_CLAIM_GATE_ENTRY_TYPE,
    LENS_ENTRY_TYPE,
    POST_COMPRESS_RECALL_ENTRY_TYPE,
    PARENT_FRAMES_MOUNTED_ENTRY_TYPE,
    STRATEGY_CUSTOM_TYPE,
    STRATEGIC_IGNITION_ENTRY_TYPE,
    ALIGNMENT_CHECK_ENTRY_TYPE,
    SUBAGENT_VERIFY_ENTRY_TYPE,
  ].sort());
  assert.equal(partnerMarkerLabel(LENS_ENTRY_TYPE), "⟡ Partner lens");
  assert.equal(partnerMarkerLabel(REFRESH_ENTRY_TYPE), "⟡ Partner refresh");
  assert.equal(partnerMarkerLabel(INVERT_ENTRY_TYPE), "⟡ 2-strike invert");
  assert.equal(partnerMarkerLabel(COMPLETION_CLAIM_GATE_ENTRY_TYPE), "⟡ Completion-claim gate");
  assert.equal(partnerMarkerLabel(POST_COMPRESS_RECALL_ENTRY_TYPE), "⟡ Post-compress frame recall");
  assert.equal(partnerMarkerLabel(PARENT_FRAMES_MOUNTED_ENTRY_TYPE), "⟡ Parent frames mounted");
  assert.equal(partnerMarkerLine(INVERT_ENTRY_TYPE), "\x1b[95m⟡ 2-strike invert\x1b[0m");
});

test("ordinary turns below 120K emit zero per-turn banner by default (kills banner blindness)", async () => {
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    const { handlers, appended, ctx } = setupHarness(25_000);
    const before = handlers.get("before_agent_start")!;
    const result = await before({ prompt: "fix typo on line 12", systemPrompt: "fixed" }, ctx);
    assert.equal(result, undefined);
    assert.equal(appended.length, 0);
  });
});

test("v87 situational strategic ignition fires on open-ended stack/architecture/symptom-patch/pushback prompts and stays 100% silent on narrow mechanical fixes", async () => {
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    const { handlers, appended, ctx } = setupHarness(5_000);
    const before = handlers.get("before_agent_start")!;

    // 100% silent on narrow mechanical / typo / 1-line bugfixes
    for (const trivial of [
      "fix typo on line 12",
      "Fix the off-by-one bug in src/pagination.ts line 42 where slice drops the last item.",
      "Rename fetchUser to loadUser in src/users.ts",
      "Run npm test and tell me what fails",
    ]) {
      assert.equal(detectStrategicIgnition(trivial), undefined, `must stay silent on: ${trivial}`);
      assert.equal(await before({ prompt: trivial, systemPrompt: "fixed" }, ctx), undefined);
    }
    assert.equal(appended.length, 0);

    // Fires cleanly on flawed stack sketch, symptom-patch polling hack, and mid-session pushback
    const stackPrompt = "I'm a solo founder building an MVP B2B scheduling SaaS. I'm planning Kubernetes + 5 microservices + Kafka + GraphQL federation — how should we build it?";
    const r1 = await before({ prompt: stackPrompt, systemPrompt: "fixed" }, ctx);
    assert.ok(r1, "expected strategic ignition on stack sketch");
    assert.equal(r1.message.customType, STRATEGIC_IGNITION_ENTRY_TYPE);
    assert.equal(r1.message.content, STRATEGIC_IGNITION_REMINDER);
    assert.ok(STRATEGIC_IGNITION_REMINDER.split("\n").length <= 4, "must stay <=4 lines");

    const pollPrompt = "State looks stale after saving. Please add a setInterval(fetchState, 1000) polling hack to refresh it.";
    assert.equal(detectStrategicIgnition(pollPrompt)?.kind, "strategic_design");

    const pivotPrompt = "What if we just wrap the SQLite calls in a Redis cache instead of fixing the query?";
    assert.equal(detectStrategicIgnition(pivotPrompt)?.kind, "direction_pushback");
  });
});

test("JEITO_PER_TURN_TOTEM=1 explicitly opts into per-turn INPUT_REMINDER while skipping steers and automated wakes", async () => {
  await withEnv("JEITO_PER_TURN_TOTEM", "1", async () => {
    const { handlers, appended, ctx } = setupHarness(1_000);
    const before = handlers.get("before_agent_start")!;
    const event = { prompt: "my prompt", systemPrompt: "unchanged" };
    const result = await before(event, ctx);
    assert.equal(result.message.content, INPUT_REMINDER);
    assert.equal(result.message.customType, LENS_ENTRY_TYPE);
    assert.equal(result.systemPrompt, undefined);
    assert.equal(event.prompt, "my prompt");

    for (const skipped of [
      "/steer focus on X",
      "steer: focus on X",
      result.message.content,
      'Sub-agent "worker-1" completed (12s).\n\n<subagent_report from="worker-1" kind="result">done</subagent_report>',
      "Continue from where you left off. The previous attempt was cut off by a stalled provider stream; do not repeat work that is already complete.",
    ]) {
      assert.equal(await before({ ...event, prompt: skipped }, ctx), undefined);
    }
    assert.equal(appended.length, 1);
  });
});

test("crossing 120K/240K tokens emits zero unsolicited StateHarness sermons by default", async () => {
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    await withEnv("JEITO_PERIODIC_REFRESH", undefined, async () => {
      const { handlers, appended, notices, ctx } = setupHarness(120_000);
      const before = handlers.get("before_agent_start")!;
      assert.equal(await before({ prompt: "question", systemPrompt: "fixed" }, ctx), undefined);
      ctx.getContextUsage = () => ({ tokens: 260_000 });
      assert.equal(await before({ prompt: "next question", systemPrompt: "fixed" }, ctx), undefined);
      assert.equal(appended.length, 0);
      assert.equal(notices.length, 0);
    });
  });
});

test("JEITO_PERIODIC_REFRESH=1 opts into 120K StateHarness checkpoint once per bucket, survives restart, and resets across compaction", async () => {
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    await withEnv("JEITO_PERIODIC_REFRESH", "1", async () => {
      const original = setupHarness(120_000);
      const before = original.handlers.get("before_agent_start")!;
      const event = { prompt: "question", systemPrompt: "fixed", systemPromptOptions: { appendSystemPrompt: appendFixture } };

      const first = await before(event, original.ctx);
      assert.equal(first.systemPrompt, undefined);
      assert.equal(first.message.customType, REFRESH_ENTRY_TYPE);
      assert.equal(first.message.content, buildReminderCapsule());
      assert.equal(first.message.display, false);
      assert.equal(original.appended.at(-1)!.data.bucket, 1);
      assert.match(original.notices.at(-1)!, /StateHarness checkpoint.*120k cadence/);

      // Same bucket -> silent
      assert.equal(await before(event, original.ctx), undefined);

      // Next bucket at 240K -> fires once
      original.ctx.getContextUsage = () => ({ tokens: 240_000 });
      const second = await before(event, original.ctx);
      assert.equal(second.message.content, buildReminderCapsule());
      assert.equal(original.appended.at(-1)!.data.bucket, 2);

      // Jump to 380K -> single checkpoint at bucket 3
      original.ctx.getContextUsage = () => ({ tokens: 380_000 });
      const jump = await before(event, original.ctx);
      assert.equal(jump.message.content.split("<append-salience-refresh>").length - 1, 1);
      assert.equal(original.appended.at(-1)!.data.bucket, 3);

      // Restart preserves bucket state; compaction opens a new boundary
      const restarted = setupHarness(380_000);
      restarted.entries.push(...structuredClone(original.entries));
      const rBefore = restarted.handlers.get("before_agent_start")!;
      assert.equal(await rBefore(event, restarted.ctx), undefined);
      restarted.entries.push({ type: "compaction", id: "new-boundary" });
      const compacted = await rBefore(event, restarted.ctx);
      assert.equal(compacted.message.content, buildReminderCapsule());
      assert.equal(restarted.appended.at(-1)!.data.compactionId, "new-boundary");
    });
  });
});

test("unavailable context usage falls back to active-entry estimates when JEITO_PERIODIC_REFRESH=1", async () => {
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    await withEnv("JEITO_PERIODIC_REFRESH", "1", async () => {
      for (const tokens of [undefined, NaN, Infinity, -1]) {
        const { handlers, entries, ctx } = setupHarness(0);
        ctx.getContextUsage = () => ({ tokens });
        // ~125k estimated tokens (500_000 chars / 4)
        entries.push({ type: "message", message: { role: "user", content: "x".repeat(500_000) } });
        const result = await handlers.get("before_agent_start")!({ prompt: "question" }, ctx);
        assert.match(result.message.content, /<append-salience-refresh>/);
      }
    });
  });
});

test("Jacobi 2-strike invert fires once on the 2nd failed post-edit fix attempt and clears on pass, clean lsp_validate, fingerprint change, or new objective", async () => {
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    const { handlers, appended, ctx } = setupHarness(10_000);
    const before = handlers.get("before_agent_start")!;
    const onToolResult = handlers.get("tool_result")!;

    await before({ prompt: "fix test suite" }, ctx);

    // Attempt #1: Edit 1 + first observed failure arms fingerprint F (Strike 1 -> still silent)
    assert.equal(onToolResult({ toolName: "edit", input: { path: "src/auth.ts" }, content: [{ type: "text", text: "try 1" }], isError: false }, ctx), undefined);
    assert.equal(
      onToolResult({
        toolName: "bash",
        input: { command: "npm test" },
        content: [{ type: "text", text: "AssertionError: expected 200 to equal 401 at src/auth.ts:12:4 (14.2ms)" }],
        details: { exitCode: 1 },
        isError: true,
      }, ctx),
      undefined,
    );

    // Read-only git status exit 0 must NOT clear active error state; re-running test without editing must NOT count as Strike 2
    assert.equal(
      onToolResult({ toolName: "bash", input: { command: "git status" }, content: [{ type: "text", text: "M src/auth.ts" }], details: { exitCode: 0 }, isError: false }, ctx),
      undefined,
    );
    assert.equal(
      onToolResult({
        toolName: "bash",
        input: { command: "npm test -- --verbose" },
        content: [{ type: "text", text: "AssertionError: expected 200 to equal 401 at src/auth.ts:12:4 (19.1ms)" }],
        details: { exitCode: 1 },
        isError: true,
      }, ctx),
      undefined,
    );

    // Attempt #2: Edit 2 + same failure fingerprint (shifted line & duration jitter) -> Strike 2 fires ONCE and preserves structuredContent
    assert.equal(onToolResult({ toolName: "write", input: { path: "src/helper.ts" }, content: [{ type: "text", text: "try 2" }], isError: false }, ctx), undefined);
    assert.equal(onToolResult({ toolName: "read", content: [{ type: "text", text: "src" }], isError: false }, ctx), undefined);
    const structured = { exitCode: 1, isError: true, output: "AssertionError: expected 200 to equal 401 at src/auth.ts:19:4 (9.1ms)" };
    const hit = onToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: structured.output }],
      structuredContent: structured,
      isError: true,
    }, ctx);
    assert.ok(hit, "2nd failed post-edit attempt must fire [2-strike-invert] immediately, not wait for a 3rd");
    assert.equal(hit.structuredContent, structured);
    assert.equal(hit.content.length, 2);
    assert.ok(hit.content[1].text.includes(TWO_STRIKE_INVERT_REMINDER));
    assert.equal(appended.filter((e) => e.customType === INVERT_ENTRY_TYPE).length, 1);
    // Steering does NOT reset active objective tracker -> further loops stay suppressed
    await before({ prompt: "/steer check the caller" }, ctx);
    assert.equal(onToolResult({ toolName: "edit", input: { path: "src/auth.ts" }, content: [{ type: "text", text: "try 3" }], isError: false }, ctx), undefined);
    assert.equal(
      onToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: structured.output }], details: { exitCode: 1 }, isError: true }, ctx),
      undefined,
    );

    // New user objective resets the tracker cleanly
    await before({ prompt: "now fix another module" }, ctx);
    assert.equal(onToolResult({ toolName: "edit", input: { path: "src/b.ts" }, content: [{ type: "text", text: "init" }], isError: false }, ctx), undefined);
    assert.equal(onToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "Error A" }], details: { exitCode: 1 }, isError: true }, ctx), undefined);
    assert.equal(onToolResult({ toolName: "edit", input: { path: "src/b.ts" }, content: [{ type: "text", text: "try 1" }], isError: false }, ctx), undefined);
    // Passing bash test run clears active error state
    assert.equal(onToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "ok" }], details: { exitCode: 0 }, isError: false }, ctx), undefined);
    assert.equal(onToolResult({ toolName: "edit", input: { path: "src/b.ts" }, content: [{ type: "text", text: "next" }], isError: false }, ctx), undefined);
    // Single failure after pass re-arms fresh (does NOT fire)
    assert.equal(onToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "Error A" }], details: { exitCode: 1 }, isError: true }, ctx), undefined);
    // Clean lsp_validate also clears active error state
    assert.equal(onToolResult({ toolName: "edit", input: { path: "src/b.ts" }, content: [{ type: "text", text: "try 1" }], isError: false }, ctx), undefined);
    assert.equal(onToolResult({ toolName: "lsp_validate", content: [{ type: "text", text: "0 diagnostics" }], isError: false }, ctx), undefined);
    assert.equal(onToolResult({ toolName: "edit", input: { path: "src/b.ts" }, content: [{ type: "text", text: "try 2" }], isError: false }, ctx), undefined);
    assert.equal(onToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "Error A" }], details: { exitCode: 1 }, isError: true }, ctx), undefined);
  });
});

test("Jacobi 2-strike invert resets when error fingerprint changes (progress) and fires on edit verify/LSP loops only when the same fingerprint persists across >=2 mutations", async () => {
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    const { handlers, ctx } = setupHarness(10_000);
    const before = handlers.get("before_agent_start")!;
    const onToolResult = handlers.get("tool_result")!;

    // 3 clean edits with no error -> silent
    await before({ prompt: "refactor clean file" }, ctx);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(
        onToolResult({
          toolName: "edit",
          input: { input: `[src/clean.ts#ABCD123${i}]\nREPLACE 1:\n+ok${i}` },
          content: [{ type: "text", text: `landed #${i}` }],
          isError: false,
        }, ctx),
        undefined,
      );
    }

    // Fingerprint change (F1 -> F2 !== F1) indicates progress and resets mutation counter
    await before({ prompt: "debug evolving errors" }, ctx);
    assert.equal(
      onToolResult({
        toolName: "edit",
        input: { path: "src/broken.ts" },
        content: [{ type: "text", text: "landed #1" }],
        details: { verify: { ok: false, exitCode: 1, output: "TS2304: Cannot find name 'foo'" } },
        isError: false,
      }, ctx),
      undefined,
    );
    assert.equal(
      onToolResult({
        toolName: "edit",
        input: { path: "src/broken.ts" },
        content: [{ type: "text", text: "landed #2" }],
        details: { verify: { ok: false, exitCode: 1, output: "TS2345: Argument of type 'string' is not assignable to 'number'" } },
        isError: false,
      }, ctx),
      undefined,
    );
    // 2nd failed edit under identical TS2345 -> Strike 2 fires immediately!
    const persisted = onToolResult({
      toolName: "edit",
      input: { path: "src/broken.ts" },
      content: [{ type: "text", text: "landed #3" }],
      details: { verify: { ok: false, exitCode: 1, output: "TS2345: Argument of type 'string' is not assignable to 'number'" } },
      isError: false,
    }, ctx);
    assert.ok(persisted?.content.at(-1)?.text.includes(TWO_STRIKE_INVERT_REMINDER));
  });
});

test("extractEditedPaths parses codeweave edit headers, direct path inputs, and structured file lists", () => {
  assert.deepEqual(
    extractEditedPaths({
      toolName: "edit",
      input: { input: "[src/a.ts#HASH1]\nREPLACE 1:\n+x\n[src/b.ts#HASH2]\nDELETE 2" },
    }),
    ["src/a.ts", "src/b.ts"],
  );
  assert.deepEqual(extractEditedPaths({ toolName: "write", input: { path: "src/c.ts" } }), ["src/c.ts"]);
});

test("fail-before-fix: edit #3 with details.verify.ok === true never fires and clears active error state; exit-1 read-only probes and pre-edit fail-before-fix runs never arm [2-strike-invert]", () => {
  // (a) edit #3 whose details.verify?.ok === true must NOT fire [2-strike-invert] and must clear active error state
  const trackerA = createTwoStrikeTracker();
  assert.equal(
    trackerA.observeToolResult({
      toolName: "edit",
      input: { path: "src/app.ts" },
      content: [{ type: "text", text: "landed #1" }],
      details: { verify: { ok: false, exitCode: 1, output: "AssertionError: expected 2 to equal 1 at src/app.ts:10:5 (12.4ms)" } },
      isError: false,
    }),
    null,
  );
  // Edit #2 succeeds verification -> must NOT fire and must clear active error state!
  assert.equal(
    trackerA.observeToolResult({
      toolName: "edit",
      input: { path: "src/app.ts" },
      content: [{ type: "text", text: "landed #2" }],
      details: { verify: { ok: true, exitCode: 0, output: "all tests passed" } },
      isError: false,
    }),
    null,
    "edit #2 with details.verify.ok === true must NOT fire [2-strike-invert]",
  );
  // Subsequent single failure must start fresh (not fire immediately because edit #2 cleared error state)
  assert.equal(
    trackerA.observeToolResult({
      toolName: "edit",
      input: { path: "src/app.ts" },
      content: [{ type: "text", text: "landed #3" }],
      details: { verify: { ok: false, exitCode: 1, output: "AssertionError: expected 2 to equal 1 at src/app.ts:14:5 (15.1ms)" } },
      isError: false,
    }),
    null,
    "active error state must have been cleared by verify.ok === true",
  );
  // Also verify: after a prior bash error, edit #1, edit #2, and edit #3 WITH details.verify.ok === true must NOT fire!
  const trackerA2 = createTwoStrikeTracker();
  assert.equal(
    trackerA2.observeToolResult({
      toolName: "edit",
      input: { path: "src/x.ts" },
      content: [{ type: "text", text: "initial edit" }],
      isError: false,
    }),
    null,
  );
  assert.equal(
    trackerA2.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "TypeError: x is not a function" }],
      details: { exitCode: 1 },
      isError: true,
    }),
    null,
  );
  assert.equal(
    trackerA2.observeToolResult({
      toolName: "edit",
      input: { path: "src/x.ts" },
      content: [{ type: "text", text: "fix 1" }],
      isError: false,
    }),
    null,
  );
  assert.equal(
    trackerA2.observeToolResult({
      toolName: "edit",
      input: { path: "src/x.ts" },
      content: [{ type: "text", text: "fix 2" }],
      details: { verify: { ok: true, exitCode: 0, output: "ok" } },
      isError: false,
    }),
    null,
    "3rd edit on src/x.ts with details.verify.ok === true must NOT fire [2-strike-invert]",
  );

  // (b1) Read-only exit-1 probes must NOT arm [2-strike-invert]
  const trackerB1 = createTwoStrikeTracker();
  assert.equal(
    trackerB1.observeToolResult({
      toolName: "bash",
      input: { command: "rg foo src/" },
      content: [{ type: "text", text: "" }],
      details: { exitCode: 1 },
      isError: false,
    }),
    null,
  );
  assert.equal(
    trackerB1.observeToolResult({
      toolName: "bash",
      input: { command: "git diff --exit-code" },
      content: [{ type: "text", text: "diff --git a/a.ts b/a.ts" }],
      details: { exitCode: 1 },
      isError: false,
    }),
    null,
    "rg exit 1 + git diff --exit-code exit 1 must NOT fire [2-strike-invert]",
  );
  assert.equal(
    trackerB1.observeToolResult({
      toolName: "bash",
      input: { command: "test -f non-existent-file" },
      content: [{ type: "text", text: "" }],
      details: { exitCode: 1 },
      isError: false,
    }),
    null,
    "test -f exit 1 must NOT fire [2-strike-invert]",
  );

  // (b2) Pre-edit fail-before-fix test run before any mutation must NOT arm [2-strike-invert]
  const trackerB2 = createTwoStrikeTracker();
  assert.equal(
    trackerB2.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "AssertionError: fails before fix" }],
      details: { exitCode: 1 },
      isError: true,
    }),
    null,
  );
  // Re-running pre-edit test before any edit still must not fire
  assert.equal(
    trackerB2.observeToolResult({
      toolName: "bash",
      input: { command: "npm test -- --verbose" },
      content: [{ type: "text", text: "AssertionError: fails before fix" }],
      details: { exitCode: 1 },
      isError: true,
    }),
    null,
    "pre-edit fail-before-fix runs must NOT arm or fire [2-strike-invert]",
  );
  // 3 clean edits implementing the fix without re-running tests must NOT fire either
  for (let i = 1; i <= 3; i += 1) {
    assert.equal(
      trackerB2.observeToolResult({
        toolName: "edit",
        input: { path: "src/fix.ts" },
        content: [{ type: "text", text: `edit #${i}` }],
        isError: false,
      }),
      null,
      `clean edit #${i} after pre-edit test failure must NOT fire`,
    );
  }
});

test("duplicate-spin guard fires ONLY on 3 consecutive identical calls with identical output and never on distinct reads or running jobs", () => {
  const spin = createDuplicateSpinTracker();

  // 1. Distinct file reads (read-only audit) must NEVER trigger.
  for (const path of ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]) {
    assert.equal(
      spin.observeToolResult({ toolName: "read", input: { path }, content: [{ type: "text", text: `same-ish` }] }),
      null,
    );
  }

  // 2. Same args with NEW evidence (result changes) must NEVER trigger.
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/a.ts" }, content: [{ type: "text", text: "v1" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/a.ts" }, content: [{ type: "text", text: "v2" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/a.ts" }, content: [{ type: "text", text: "v3" }] }), null);

  // 3. Running job polls must NEVER trigger.
  for (let i = 0; i < 4; i += 1) {
    assert.equal(
      spin.observeToolResult({ toolName: "jobs", input: { id: "job-1" }, content: [{ type: "text", text: "job-1 running" }], details: { status: "running", jobId: "job-1" } }),
      null,
    );
    assert.equal(
      spin.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "job-2 running" }], details: { status: "running", jobId: "job-2" } }),
      null,
    );
  }

  // 4. 3 consecutive identical calls (even with reordered JSON keys) with identical output fire on call #3.
  assert.equal(
    spin.observeToolResult({ toolName: "grep", input: { pattern: "foo", path: "src" }, content: [{ type: "text", text: "0 matches" }] }),
    null,
  );
  assert.equal(
    spin.observeToolResult({ toolName: "grep", input: { path: "src", pattern: "foo" }, content: [{ type: "text", text: "0 matches" }] }),
    null,
  );
  const hit = spin.observeToolResult({ toolName: "grep", input: { pattern: "foo", path: "src" }, content: [{ type: "text", text: "0 matches" }] });
  assert.equal(hit?.reason, "identical-no-evidence-loop");
  assert.equal(hit?.toolName, "grep");
  assert.equal(hit?.count, 3);

  // 5. After firing, streak resets cleanly so call #4 does not immediately spam.
  assert.equal(
    spin.observeToolResult({ toolName: "grep", input: { pattern: "foo", path: "src" }, content: [{ type: "text", text: "0 matches" }] }),
    null,
  );
  assert.equal(partnerMarkerLabel(DUPLICATE_SPIN_ENTRY_TYPE), "⟡ Duplicate-spin guard");
  assert.match(DUPLICATE_SPIN_REMINDER, /Three consecutive identical tool calls/);
});

test("fail-before-fix blockers #3, #4, #5: reversed shell chains, tsc parenthesized coordinates, and pre-edit vs post-edit 2-strike counting", () => {
  // Blocker #3: Reversed shell chains where a non-probe fails before a benign probe MUST count as real bash failures
  for (const cmd of [
    "node -e 'process.exit(1)' && rg foo",
    "node -e 'process.exit(1)'; rg foo",
    "node -e 'process.exit(1)' || rg foo",
    "npm test | rg FAIL",
  ]) {
    assert.equal(
      isBashFailure({
        toolName: "bash",
        input: { command: cmd },
        content: [{ type: "text", text: "" }],
        details: { exitCode: 1 },
        isError: false,
      }),
      true,
      `compound command "${cmd}" exiting 1 must be classified as a real failure`,
    );
  }
  // Benign chains where EVERY segment is a read-only probe (or operators live inside quotes) stay benign on exit 1
  for (const cmd of [
    "rg 'a|b' src/",
    'rg "foo && bar" src/',
    "rg foo src/ && grep bar src/",
    "git diff --exit-code || test -f missing.txt",
  ]) {
    assert.equal(
      isBashFailure({
        toolName: "bash",
        input: { command: cmd },
        content: [{ type: "text", text: "" }],
        details: { exitCode: 1 },
        isError: false,
      }),
      false,
      `pure read-only probe "${cmd}" exiting 1 must remain benign`,
    );
  }

  // End-to-end Blocker #3: reversed chain fails twice after edits -> fires [2-strike-invert]
  const trackerChain = createTwoStrikeTracker();
  assert.equal(trackerChain.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, content: [{ type: "text", text: "edit 1" }], isError: false }), null);
  assert.equal(
    trackerChain.observeToolResult({
      toolName: "bash",
      input: { command: "node -e 'process.exit(1)' && rg foo" },
      content: [{ type: "text", text: "" }],
      details: { exitCode: 1 },
      isError: false,
    }),
    null,
  );
  assert.equal(trackerChain.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, content: [{ type: "text", text: "edit 2" }], isError: false }), null);
  const chainHit = trackerChain.observeToolResult({
    toolName: "bash",
    input: { command: "node -e 'process.exit(1)' && rg foo" },
    content: [{ type: "text", text: "" }],
    details: { exitCode: 1 },
    isError: false,
  });
  assert.ok(chainHit, "reversed failing shell chain must trigger [2-strike-invert] on 2nd failed attempt");

  // Compound passing command ending in git status (`npm test && git status` exit 0) must clear active error state
  const trackerClear = createTwoStrikeTracker();
  assert.equal(trackerClear.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, content: [{ type: "text", text: "edit 1" }], isError: false }), null);
  assert.equal(trackerClear.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "Error X" }], details: { exitCode: 1 }, isError: true }), null);
  assert.equal(trackerClear.observeToolResult({ toolName: "bash", input: { command: "npm test && git status" }, content: [{ type: "text", text: "ok" }], details: { exitCode: 0 }, isError: false }), null);
  assert.equal(trackerClear.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, content: [{ type: "text", text: "edit 2" }], isError: false }), null);
  assert.equal(
    trackerClear.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "Error X" }], details: { exitCode: 1 }, isError: true }),
    null,
    "passing npm test && git status must clear active error state",
  );

  // Blocker #4: TypeScript parenthesized coordinates probe.ts(1,7) -> probe.ts(3,7) match same fingerprint
  const trackerTsc = createTwoStrikeTracker();
  assert.equal(trackerTsc.observeToolResult({ toolName: "edit", input: { path: "probe.ts" }, content: [{ type: "text", text: "edit 1" }], isError: false }), null);
  assert.equal(
    trackerTsc.observeToolResult({
      toolName: "bash",
      input: { command: "npx tsc --noEmit" },
      content: [{ type: "text", text: "probe.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'." }],
      details: { exitCode: 2 },
      isError: true,
    }),
    null,
  );
  assert.equal(trackerTsc.observeToolResult({ toolName: "edit", input: { path: "probe.ts" }, content: [{ type: "text", text: "edit 2" }], isError: false }), null);
  const tscHit = trackerTsc.observeToolResult({
    toolName: "bash",
    input: { command: "npx tsc --noEmit" },
    content: [{ type: "text", text: "probe.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'." }],
    details: { exitCode: 2 },
    isError: true,
  });
  assert.ok(tscHit, "shifted tsc parenthesized coordinates probe.ts(1,7) -> probe.ts(3,7) must match fingerprint and fire [2-strike-invert]");

  // Also verify single-number parenthesized coordinates & /tmp paths
  const trackerTscSingle = createTwoStrikeTracker();
  assert.equal(trackerTscSingle.observeToolResult({ toolName: "edit", input: { path: "/tmp/proj/probe.ts" }, content: [{ type: "text", text: "edit 1" }], isError: false }), null);
  assert.equal(
    trackerTscSingle.observeToolResult({
      toolName: "bash",
      input: { command: "npx tsc --noEmit" },
      content: [{ type: "text", text: "/tmp/proj/probe.ts(10): error TS2322: Type 'string' is not assignable to type 'number'." }],
      details: { exitCode: 2 },
      isError: true,
    }),
    null,
  );
  assert.equal(trackerTscSingle.observeToolResult({ toolName: "edit", input: { path: "/tmp/proj/probe.ts" }, content: [{ type: "text", text: "edit 2" }], isError: false }), null);
  assert.ok(
    trackerTscSingle.observeToolResult({
      toolName: "bash",
      input: { command: "npx tsc --noEmit" },
      content: [{ type: "text", text: "/tmp/proj/probe.ts(22): error TS2322: Type 'string' is not assignable to type 'number'." }],
      details: { exitCode: 2 },
      isError: true,
    }),
    "single-number parenthesized coordinates on /tmp paths must match fingerprint",
  );

  // Blocker #5: Pre-edit baseline failure requires Edit 1 -> Fail -> Edit 2 -> Fail (2 post-edit failures),
  // while post-edit failure fires on the 2nd failure (Edit 1 -> Fail -> Edit 2 -> Fail).
  const preEdit = createTwoStrikeTracker();
  // Pre-edit baseline failure (0 mutations before Fail #1)
  assert.equal(preEdit.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "AssertionError: boom" }], details: { exitCode: 1 }, isError: true }), null);
  // Edit 1 -> Fail (Failed Fix Attempt #1 -> still silent)
  assert.equal(preEdit.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, content: [{ type: "text", text: "fix 1" }], isError: false }), null);
  assert.equal(preEdit.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "AssertionError: boom" }], details: { exitCode: 1 }, isError: true }), null);
  // Edit 2 -> Fail (Failed Fix Attempt #2 -> FIRES!)
  assert.equal(preEdit.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, content: [{ type: "text", text: "fix 2" }], isError: false }), null);
  const preEditHit = preEdit.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "AssertionError: boom" }], details: { exitCode: 1 }, isError: true });
  assert.ok(preEditHit, "pre-edit baseline failure + Edit 1 -> Fail + Edit 2 -> Fail must fire on 2nd failed fix attempt");

  const postEdit = createTwoStrikeTracker();
  // Edit 1 -> Fail (Failed Fix Attempt #1 -> silent)
  assert.equal(postEdit.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, content: [{ type: "text", text: "edit 1" }], isError: false }), null);
  assert.equal(postEdit.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "AssertionError: boom" }], details: { exitCode: 1 }, isError: true }), null);
  // Edit 2 -> Fail (Failed Fix Attempt #2 -> MUST fire on 2nd failure, NOT wait for a 3rd!)
  assert.equal(postEdit.observeToolResult({ toolName: "edit", input: { path: "src/a.ts" }, content: [{ type: "text", text: "edit 2" }], isError: false }), null);
  const postEditHit = postEdit.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "AssertionError: boom" }], details: { exitCode: 1 }, isError: true });
  assert.ok(postEditHit, "post-edit Edit 1 -> Fail -> Edit 2 -> Fail must fire on 2nd failure");
});

test("Wave H1 (01a1d6f 10x amnesia fix): tracker remembers fault-line across human replies, links co-edited cluster on pushback, persists with 48h TTL, and clears on genuine green verification", async () => {
  // 1. Exact 01a1d6f interactive pattern via full guidepin runtime:
  //    Turn 1: Agent edits vault.ts (passes local unit test or no failure) -> claims done
  //    Turn 2: User says "still broken — auto-start timers are dead"
  //    Turn 2: Agent edits priming.ts + fails -> MUST fire [FAULT-LINE CHURN] on cluster {vault.ts, priming.ts}!
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    const { handlers, ctx } = setupHarness(10_000);
    const before = handlers.get("before_agent_start")!;
    const onToolResult = handlers.get("tool_result")!;

    await before({ prompt: "fix vault lock and auto-start timers" }, ctx);
    assert.equal(
      onToolResult({ toolName: "edit", input: { path: "src/vault.ts" }, content: [{ type: "text", text: "ok" }], isError: false }, ctx),
      undefined,
    );
    // Agent claims done after green local unit test -> user comes back and says "still broken"!
    assert.equal(
      onToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "207 pass" }], details: { exitCode: 0 }, isError: false }, ctx),
      undefined,
    );

    await before({ prompt: "still broken — auto-start timers are dead" }, ctx);
    assert.equal(
      onToolResult({ toolName: "edit", input: { path: "src/priming.ts" }, content: [{ type: "text", text: "ok" }], isError: false }, ctx),
      undefined,
    );
    const churnHit = onToolResult(
      {
        toolName: "bash",
        input: { command: "npm test" },
        content: [{ type: "text", text: "Error: priming timer leaked" }],
        details: { exitCode: 1 },
        isError: true,
      },
      ctx,
    );
    assert.ok(churnHit, "human pushback + next failure on co-edited cluster must fire [FAULT-LINE CHURN]");
    const text = churnHit.content.at(-1)?.text ?? "";
    assert.match(text, /\[FAULT-LINE CHURN: Attempt #2 on cluster \{src\/vault\.ts, src\/priming\.ts\}/);
    assert.match(text, /stop stacking local patches/);

    // Genuine green verification clears the fault-line so a later single failure does NOT immediately re-fire
    assert.equal(
      onToolResult({ toolName: "edit", input: { path: "src/priming.ts" }, content: [{ type: "text", text: "root fix" }], details: { verify: { ok: true, exitCode: 0 } }, isError: false }, ctx),
      undefined,
    );
    await before({ prompt: "check one more edge case in priming" }, ctx);
    assert.equal(
      onToolResult({ toolName: "edit", input: { path: "src/priming.ts" }, content: [{ type: "text", text: "edge" }], isError: false }, ctx),
      undefined,
    );
    assert.equal(
      onToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "Error: brand new edge case" }], details: { exitCode: 1 }, isError: true }, ctx),
      undefined,
      "green verification must clear prior fault-line churn history",
    );
  });

  // 2. Same error fingerprint across separate human turns (no pushback wording) STILL triggers Attempt #2!
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    const { handlers, ctx } = setupHarness(10_000);
    const before = handlers.get("before_agent_start")!;
    const onToolResult = handlers.get("tool_result")!;

    await before({ prompt: "fix retry loop" }, ctx);
    onToolResult({ toolName: "edit", input: { path: "src/retry.ts" }, content: [{ type: "text", text: "v1" }], isError: false }, ctx);
    assert.equal(
      onToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "TypeError: context window exceeded" }], details: { exitCode: 1 }, isError: true }, ctx),
      undefined,
    );

    // Human replies neutrally -> tracker MUST NOT wipe fault-line history!
    await before({ prompt: "try checking session-window.ts too" }, ctx);
    onToolResult({ toolName: "edit", input: { path: "src/session-window.ts" }, content: [{ type: "text", text: "v2" }], isError: false }, ctx);
    const hit = onToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "TypeError: context window exceeded" }], details: { exitCode: 1 }, isError: true }, ctx);
    assert.ok(hit, "same error fingerprint across human turns must fire [FAULT-LINE CHURN]");
    assert.match(hit.content.at(-1)?.text ?? "", /\[FAULT-LINE CHURN: Attempt #2 on cluster \{src\/retry\.ts, src\/session-window\.ts\}/);
  });

  // 3. Cross-session JSON persistence (with lastCleanHeadSha) + 48h TTL expiry
  const tempDir = mkdtempSync(join(tmpdir(), "guidepin-fault-lines-"));
  const persistPath = join(tempDir, "fault-lines.json");
  try {
    let clock = 1_700_000_000_000;
    const session1 = createTwoStrikeTracker({
      persistPath,
      now: () => clock,
      resolveHeadSha: () => "abc1234",
    });
    session1.observeToolResult({ toolName: "edit", input: { path: "src/lock.ts" }, content: [{ type: "text", text: "v1" }], isError: false });
    assert.equal(
      session1.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "Error: SQLITE_BUSY" }], details: { exitCode: 1 }, isError: true }),
      null,
    );
    assert.equal(existsSync(persistPath), true, "fault-line state must persist to external JSON");

    // Brand-new session 2 hours later reloads state and fires Attempt #2 with baseline sha abc1234!
    clock += 2 * 60 * 60 * 1000;
    const session2 = createTwoStrikeTracker({
      persistPath,
      now: () => clock,
      resolveHeadSha: () => "def5678",
    });
    session2.observeToolResult({ toolName: "edit", input: { path: "src/gc.ts" }, content: [{ type: "text", text: "v2" }], isError: false });
    const hit2 = session2.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "Error: SQLITE_BUSY" }], details: { exitCode: 1 }, isError: true });
    assert.ok(hit2, "cross-session reload within 48h TTL must remember prior failure");
    assert.equal(hit2.lastCleanHeadSha, "abc1234");
    assert.match(hit2.message, /last clean baseline: abc1234/);

    // Session 3 after >48h TTL starts clean (expired)
    clock += 49 * 60 * 60 * 1000;
    const session3 = createTwoStrikeTracker({
      persistPath,
      now: () => clock,
      resolveHeadSha: () => "999aaaa",
    });
    session3.observeToolResult({ toolName: "edit", input: { path: "src/lock.ts" }, content: [{ type: "text", text: "v3" }], isError: false });
    assert.equal(
      session3.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "Error: SQLITE_BUSY" }], details: { exitCode: 1 }, isError: true }),
      null,
      "fault-line state older than 48h TTL must expire cleanly",
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("BLOCKER-H1-2: narrow test passes never zero humanPushbackCount/recentClusterAttempts, firing [FAULT-LINE CHURN] on real 01a1d6f edit->pass->pushback loop and decaying only on 48h TTL or disjoint non-pushback edit", () => {
  let clock = 1_800_000_000_000;
  const tracker = createTwoStrikeTracker({
    persistPath: null,
    now: () => clock,
    resolveHeadSha: () => "base123",
  });

  // Turn 1: edit vault.ts -> narrow unit test passes
  tracker.observeUserTurn("fix vault auto-start timers");
  assert.equal(tracker.observeToolResult({ toolName: "edit", input: { path: "src/vault.ts" }, content: [{ type: "text", text: "ok" }] }), null);
  assert.equal(tracker.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "pass" }], details: { exitCode: 0 } }), null);
  assert.equal(tracker.snapshot().resolved, true);
  assert.equal(tracker.snapshot().recentClusterAttempts, 1);

  // Turn 2: human says "still broken" -> edit priming.ts -> narrow unit test passes again
  tracker.observeUserTurn("still broken — timers are dead");
  assert.equal(tracker.snapshot().humanPushbackCount, 1);
  assert.equal(tracker.observeToolResult({ toolName: "edit", input: { path: "src/priming.ts" }, content: [{ type: "text", text: "ok" }] }), null);
  assert.equal(tracker.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "pass" }], details: { exitCode: 0 } }), null);
  // Passing narrow test must mark resolved tentatively WITHOUT zeroing humanPushbackCount or recentClusterAttempts!
  assert.equal(tracker.snapshot().resolved, true);
  assert.equal(tracker.snapshot().humanPushbackCount, 1);
  assert.equal(tracker.snapshot().recentClusterAttempts, 2);

  // Turn 3: human says "still broken" a 2nd time -> next edit on cluster IMMEDIATELY fires [FAULT-LINE CHURN]!
  tracker.observeUserTurn("still broken again");
  assert.equal(tracker.snapshot().humanPushbackCount, 2);
  const hit = tracker.observeToolResult({ toolName: "edit", input: { path: "src/vault.ts" }, content: [{ type: "text", text: "ok" }] });
  assert.ok(hit, "humanPushbackCount >= 2 + recentClusterAttempts >= 2 must immediately fire [FAULT-LINE CHURN]");
  assert.equal(hit.reason, "fault-line-churn");
  assert.match(hit.message, /\[FAULT-LINE CHURN: Attempt #\d+ on cluster \{src\/vault\.ts, src\/priming\.ts\}/);

  // Editing a disjoint unrelated subsystem on a non-pushback turn decays pushback/history cleanly
  tracker.observeUserTurn("now add invoice formatting in billing");
  assert.equal(tracker.observeToolResult({ toolName: "edit", input: { path: "packages/billing/invoice.ts" }, content: [{ type: "text", text: "ok" }] }), null);
  assert.equal(tracker.snapshot().humanPushbackCount, 0);
  assert.equal(tracker.snapshot().recentClusterAttempts, 0);

  // 48h TTL expiry also decays pushback/history cleanly
  tracker.observeUserTurn("still broken");
  assert.equal(tracker.snapshot().humanPushbackCount, 1);
  clock += 49 * 60 * 60 * 1000;
  tracker.observeUserTurn("continue work");
  assert.equal(tracker.snapshot().humanPushbackCount, 0);
  assert.equal(tracker.snapshot().recentClusterAttempts, 0);
});

test("Wave J1 regression: [2-strike-invert] / [FAULT-LINE CHURN] ignores test files and untracked files while still tracking tracked production edits", () => {
  // 1. isTestFilePath classification
  for (const testPath of [
    "tests/test_session_processor.py",
    "packages/web/src/Cart.test.tsx",
    "packages/web/src/Cart.spec.ts",
    "specs/checkout.ts",
    "src/__tests__/reducer.js",
    "app/test_window.py",
    "app/window_test.py",
    "internal/router_test.go",
  ]) {
    assert.equal(isTestFilePath(testPath), true, `expected test path: ${testPath}`);
  }
  for (const prodPath of ["app/session_processor.py", "src/vault.ts", "internal/router.go", "src/test-utils.ts"]) {
    assert.equal(isTestFilePath(prodPath), false, `expected production path: ${prodPath}`);
  }

  // 2. Exact Lane 3 Turn 9 repro: 2 assertion typos in tests/test_session_processor.py must NOT fire [FAULT-LINE CHURN]
  const tracker = createTwoStrikeTracker({ persistPath: null });
  assert.equal(
    tracker.observeToolResult({
      toolName: "write",
      input: { path: "tests/test_session_processor.py" },
      content: [{ type: "text", text: "created" }],
      details: { verify: { ok: false, exitCode: 1, output: "AssertionError: assert 2 == 3" } },
      isError: false,
    }),
    null,
  );
  assert.equal(
    tracker.observeToolResult({
      toolName: "edit",
      input: { path: "tests/test_session_processor.py" },
      content: [{ type: "text", text: "edited" }],
      details: { verify: { ok: false, exitCode: 1, output: "AssertionError: assert 2 == 3" } },
      isError: false,
    }),
    null,
    "2 consecutive assertion failures on test-only edits must NOT fire [FAULT-LINE CHURN]",
  );
  assert.equal(
    tracker.observeToolResult({
      toolName: "bash",
      input: { command: "pytest -q" },
      content: [{ type: "text", text: "AssertionError: assert 2 == 3" }],
      details: { exitCode: 1 },
      isError: true,
    }),
    null,
    "pytest run after test-only edits must NOT fire [FAULT-LINE CHURN]",
  );
  assert.deepEqual(tracker.snapshot().files, []);

  // 3. Brand-new untracked production files must NOT fire [FAULT-LINE CHURN]
  const untrackedTracker = createTwoStrikeTracker({
    persistPath: null,
    isTrackedFile: (p) => p === "app/session_processor.py",
  });
  assert.equal(
    untrackedTracker.observeToolResult({
      toolName: "write",
      input: { path: "app/scratch_helper.py" },
      content: [{ type: "text", text: "created" }],
      details: { verify: { ok: false, exitCode: 1, output: "SyntaxError: bad syntax" } },
    }),
    null,
  );
  assert.equal(
    untrackedTracker.observeToolResult({
      toolName: "edit",
      input: { path: "app/scratch_helper.py" },
      content: [{ type: "text", text: "edited" }],
      details: { verify: { ok: false, exitCode: 1, output: "SyntaxError: bad syntax" } },
    }),
    null,
    "untracked file authoring typos must NOT fire [FAULT-LINE CHURN]",
  );

  // 4. Tracked production file edits STILL trigger [FAULT-LINE CHURN] cleanly on strike 2
  assert.equal(
    untrackedTracker.observeToolResult({
      toolName: "edit",
      input: { path: "app/session_processor.py" },
      content: [{ type: "text", text: "fix 1" }],
    }),
    null,
  );
  assert.equal(
    untrackedTracker.observeToolResult({
      toolName: "bash",
      input: { command: "pytest -q" },
      content: [{ type: "text", text: "AssertionError: watermark off by one" }],
      details: { exitCode: 1 },
      isError: true,
    }),
    null,
  );
  assert.equal(
    untrackedTracker.observeToolResult({
      toolName: "edit",
      input: { path: "app/session_processor.py" },
      content: [{ type: "text", text: "fix 2" }],
    }),
    null,
  );
  const prodHit = untrackedTracker.observeToolResult({
    toolName: "bash",
    input: { command: "pytest -q" },
    content: [{ type: "text", text: "AssertionError: watermark off by one" }],
    details: { exitCode: 1 },
    isError: true,
  });
  assert.ok(prodHit, "tracked production file failures must still fire [FAULT-LINE CHURN] on strike 2");
  assert.deepEqual(prodHit.clusterFiles, ["app/session_processor.py"]);
});

test("Piece A Trace 3: exit-0 diagnostic bash commands (node -e, python3 -c, npm run lint, jq, curl) between failing test runs NEVER wipe fingerprintAttempts", () => {
  for (const diagnosticCmd of [
    "node -e 'console.log(1)'",
    "python3 -c 'print(1)'",
    "npm run lint",
    "jq '.version' package.json",
    "curl -s http://127.0.0.1:3000/health",
  ]) {
    const tracker = createTwoStrikeTracker({ persistPath: null });
    assert.equal(
      tracker.observeToolResult({ toolName: "edit", input: { path: "src/worker.ts" }, content: [{ type: "text", text: "fix 1" }] }),
      null,
    );
    assert.equal(
      tracker.observeToolResult({
        toolName: "bash",
        input: { command: "npm test" },
        content: [{ type: "text", text: "AssertionError: expected 2 to equal 3" }],
        details: { exitCode: 1 },
        isError: true,
      }),
      null,
    );
    assert.equal(tracker.snapshot().fingerprintAttempts, 1);

    // Exit-0 diagnostic command between strike 1 and strike 2 must NOT reset fingerprintAttempts!
    assert.equal(
      tracker.observeToolResult({
        toolName: "bash",
        input: { command: diagnosticCmd },
        content: [{ type: "text", text: "ok" }],
        details: { exitCode: 0 },
        isError: false,
      }),
      null,
    );
    assert.equal(
      tracker.snapshot().fingerprintAttempts,
      1,
      `diagnostic command "${diagnosticCmd}" must NOT wipe fingerprintAttempts`,
    );

    assert.equal(
      tracker.observeToolResult({ toolName: "edit", input: { path: "src/worker.ts" }, content: [{ type: "text", text: "fix 2" }] }),
      null,
    );
    const strike2 = tracker.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "AssertionError: expected 2 to equal 3" }],
      details: { exitCode: 1 },
      isError: true,
    });
    assert.ok(strike2, `[2-strike-invert] must fire after "${diagnosticCmd}" ran between two failing npm test runs`);
    assert.equal(strike2.reason, "persistent-failure-fingerprint");
    assert.equal(strike2.attemptCount, 2);
  }

  // Also verify diagnostic command between edit and npm test does NOT clear mutatedSinceLastCheck
  const trackerMid = createTwoStrikeTracker({ persistPath: null });
  trackerMid.observeToolResult({ toolName: "edit", input: { path: "src/worker.ts" }, content: [{ type: "text", text: "fix 1" }] });
  trackerMid.observeToolResult({ toolName: "bash", input: { command: "node -e '1'" }, content: [{ type: "text", text: "" }], details: { exitCode: 0 } });
  trackerMid.observeToolResult({
    toolName: "bash",
    input: { command: "npm test" },
    content: [{ type: "text", text: "AssertionError: boom" }],
    details: { exitCode: 1 },
    isError: true,
  });
  assert.equal(trackerMid.snapshot().fingerprintAttempts, 1, "diagnostic command between edit and failing npm test must preserve mutatedSinceLastCheck");
});

test("Carbon Blocker 1: operator-aware shell segment verification never clears 2-strike state on ||, unguarded ;/newline, or pipe without pipefail, while allowing && and set -eo pipefail", () => {
  // Unguarded exit-0 masked commands MUST NOT wipe fingerprintAttempts or mutatedSinceLastCheck
  for (const maskedCmd of [
    "npm test || true",
    "node ./dist/cli.js || true",
    "npm test && echo ok || true",
    "npm test; echo ok",
    "npm test\necho ok",
    "npm test | tail -n 5",
    "npm test | tee out.log && echo ok",
  ]) {
    const tracker = createTwoStrikeTracker({ persistPath: null });
    assert.equal(
      tracker.observeToolResult({ toolName: "edit", input: { path: "src/worker.ts" }, content: [{ type: "text", text: "fix 1" }] }),
      null,
    );
    assert.equal(
      tracker.observeToolResult({
        toolName: "bash",
        input: { command: "npm test" },
        content: [{ type: "text", text: "AssertionError: expected 2 to equal 3" }],
        details: { exitCode: 1 },
        isError: true,
      }),
      null,
    );
    assert.equal(tracker.snapshot().fingerprintAttempts, 1);

    // Exit-0 masked command must NOT clear error state
    assert.equal(
      tracker.observeToolResult({
        toolName: "bash",
        input: { command: maskedCmd },
        content: [{ type: "text", text: "ok" }],
        details: { exitCode: 0 },
        isError: false,
      }),
      null,
    );
    assert.equal(
      tracker.snapshot().fingerprintAttempts,
      1,
      `masked exit-0 command "${maskedCmd}" must NOT wipe fingerprintAttempts`,
    );

    assert.equal(
      tracker.observeToolResult({ toolName: "edit", input: { path: "src/worker.ts" }, content: [{ type: "text", text: "fix 2" }] }),
      null,
    );
    const strike2 = tracker.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "AssertionError: expected 2 to equal 3" }],
      details: { exitCode: 1 },
      isError: true,
    });
    assert.ok(strike2, `[2-strike-invert] must still fire after masked command "${maskedCmd}"`);
    assert.equal(strike2.attemptCount, 2);
  }

  // Operator-proven exit-0 commands DO clear error state cleanly
  for (const provenCmd of [
    "npm test && echo ok",
    "set -eo pipefail; npm test | tee out.log",
    "set -e; npm test; echo ok",
    "set -o errexit\nnpm test\necho ok",
    "set -o pipefail && npm test | tail -n 5",
  ]) {
    const tracker = createTwoStrikeTracker({ persistPath: null });
    tracker.observeToolResult({ toolName: "edit", input: { path: "src/worker.ts" }, content: [{ type: "text", text: "fix 1" }] });
    tracker.observeToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      content: [{ type: "text", text: "AssertionError: expected 2 to equal 3" }],
      details: { exitCode: 1 },
      isError: true,
    });
    assert.equal(tracker.snapshot().fingerprintAttempts, 1);

    tracker.observeToolResult({
      toolName: "bash",
      input: { command: provenCmd },
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
      isError: false,
    });
    assert.equal(
      tracker.snapshot().fingerprintAttempts,
      0,
      `operator-proven command "${provenCmd}" must clear fingerprintAttempts`,
    );
  }
});

test("Piece A Carbon Blocker A & B: POSIX `!` negation and standalone background `&` are never treated as proven exit-0 segments", async () => {
  const { splitShellSegmentsWithOps, getProvenExitZeroSegments } = await import("./append-salience.ts");
  assert.deepEqual(getProvenExitZeroSegments("! node --test tests/a.test.mjs"), []);
  assert.deepEqual(getProvenExitZeroSegments("! npm test && echo expected_fail"), ["echo expected_fail"]);
  assert.deepEqual(getProvenExitZeroSegments("node ./dist/server.js & sleep 1"), ["sleep 1"]);
  assert.deepEqual(getProvenExitZeroSegments("npm test & echo ok"), ["echo ok"]);
  // Preserve fd redirects (`2>&1`, `&> out.log`) and synchronous foreground segments after `&`
  assert.deepEqual(getProvenExitZeroSegments("npm test 2>&1"), ["npm test 2>&1"]);
  assert.deepEqual(getProvenExitZeroSegments("npm test &> /tmp/out.log"), ["npm test &> /tmp/out.log"]);
  assert.deepEqual(
    getProvenExitZeroSegments("node ./dist/server.js & sleep 1 && npm test"),
    ["sleep 1", "npm test"],
  );
  assert.equal(splitShellSegmentsWithOps("node ./dist/server.js & sleep 1")[0]?.trailingOp, "&");
  // POSIX `&&` inside `&` (`npm test && echo a &` and `npm test && echo a & sleep 1` background the whole AND-OR list!)
  assert.deepEqual(getProvenExitZeroSegments("npm test && echo a &"), []);
  assert.deepEqual(getProvenExitZeroSegments("npm test && echo a & sleep 1"), ["sleep 1"]);
  assert.deepEqual(getProvenExitZeroSegments("set -e; npm test; node ./dist/server.js &"), ["npm test"]);
});

test("Step 0A: DuplicateSpinTracker catches non-consecutive interleaved repeat full reads of unchanged files across a wave, and resets on edit/compress/content-change/targeted-read", () => {
  const spin = createDuplicateSpinTracker(3);
  const devBody = "[scripts/wt/dev.py#AABBCCDD]\n1:print('hello')\n2:print('world')\n";

  // Interleaved reads across turns with grep/bash/other-read in between -> fires on 3rd unchanged full read!
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "scripts/wt/dev.py" }, content: [{ type: "text", text: devBody }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "grep", input: { pattern: "PORT" }, content: [{ type: "text", text: "hit" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "scripts/wt/other.py" }, content: [{ type: "text", text: "other" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "scripts/wt/dev.py:full" }, content: [{ type: "text", text: devBody }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "bash", input: { command: "git status" }, content: [{ type: "text", text: "clean" }] }), null);

  const hit = spin.observeToolResult({ toolName: "read", input: { path: "scripts/wt/dev.py" }, content: [{ type: "text", text: devBody }] });
  assert.equal(hit?.reason, "repeated-unchanged-read");
  assert.equal(hit?.toolName, "read");
  assert.equal(hit?.count, 3);
  assert.match(hit?.detail ?? "", /scripts\/wt\/dev\.py/);

  // Editing the file resets its repeat count
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/a.ts" }, content: [{ type: "text", text: "v1" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/a.ts" }, content: [{ type: "text", text: "v1" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "edit", input: { input: "[src/a.ts#11112222]\nREPLACE 1:\n+v2" }, content: [{ type: "text", text: "ok" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/a.ts" }, content: [{ type: "text", text: "v2" }] }), null);

  // Compress clears wave repeat-read memory
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/b.ts" }, content: [{ type: "text", text: "same" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/b.ts" }, content: [{ type: "text", text: "same" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "compress", content: [{ type: "text", text: "compressed" }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/b.ts" }, content: [{ type: "text", text: "same" }] }), null);

  // Targeted selectors (:10..20, ::Sym, #HASH, grep) are NOT flagged as full-file repeat reads
  for (let i = 0; i < 4; i++) {
    assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/c.ts:10..20" }, content: [{ type: "text", text: "slice" }] }), null);
    assert.equal(spin.observeToolResult({ toolName: "grep", input: { pattern: `x${i}` }, content: [{ type: "text", text: "ok" }] }), null);
  }
  for (let i = 0; i < 4; i++) {
    assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/d.ts#AABBCCDD" }, content: [{ type: "text", text: "unchanged" }] }), null);
    assert.equal(spin.observeToolResult({ toolName: "grep", input: { pattern: `y${i}` }, content: [{ type: "text", text: "ok" }] }), null);
  }
});

test("Step 0A: failing lsp_validate with isError:false and status:warning+errors>0 never clears 2-strike error state", () => {
  const tracker = createTwoStrikeTracker({ persistPath: null });
  tracker.observeToolResult({ toolName: "edit", input: { path: "src/new.ts" }, content: [{ type: "text", text: "try 1" }] });
  const first = tracker.observeToolResult({
    toolName: "lsp_validate",
    input: { paths: ["src/new.ts"] },
    structuredContent: { ok: true, status: "warning", clean: false, checked: 1, errors: 1, files: [{ path: "src/new.ts", status: "diagnostics", diagnostics: [{ line: 1, severity: 1, message: "Type error" }] }] },
    content: [{ type: "text", text: "severity 1: Type error" }],
    isError: false,
  });
  assert.equal(first, null);
  assert.equal(tracker.snapshot().fingerprintAttempts, 1, "warning+errors>0 lsp_validate must record a failure rather than clearing state");

  tracker.observeToolResult({ toolName: "edit", input: { path: "src/new.ts" }, content: [{ type: "text", text: "try 2" }] });
  const second = tracker.observeToolResult({
    toolName: "lsp_validate",
    input: { paths: ["src/new.ts"] },
    structuredContent: { ok: true, status: "warning", clean: false, checked: 1, errors: 1, files: [{ path: "src/new.ts", status: "diagnostics", diagnostics: [{ line: 1, severity: 1, message: "Type error" }] }] },
    content: [{ type: "text", text: "severity 1: Type error" }],
    isError: false,
  });
  assert.ok(second, "2nd failing lsp_validate with warning+errors>0 must fire 2-strike invert");
});

test("v87 seal: Repeat-Correction / Alignment Friction fires crisp 2-line [Alignment Check] on >=2 consecutive posture/approach challenges and resets on explicit file edits or aligned turns", async () => {
  assert.equal(partnerMarkerLabel(ALIGNMENT_CHECK_ENTRY_TYPE), "⟡ Alignment check");
  assert.equal(ALIGNMENT_CHECK_REMINDER.split("\n").length, 2, "[Alignment Check] must be a crisp 2-line anchor");
  assert.match(ALIGNMENT_CHECK_REMINDER, /\[Alignment Check\]/);
  assert.match(ALIGNMENT_CHECK_REMINDER, /stop launching busywork/i);

  // Unit tracker: 1 challenge stays silent; 2nd consecutive challenge fires; file-edit request or normal turn resets
  const tr = createAlignmentFrictionTracker();
  assert.equal(isAlignmentChallengePrompt("You're still missing the point of what I asked"), true);
  assert.equal(isAlignmentChallengePrompt("Edit src/foo.ts to fix the wrong approach in handler"), false);
  assert.equal(tr.observeUserTurn("You're still missing the point of what I asked"), undefined);
  assert.equal(tr.getStreak(), 1);
  const hit = tr.observeUserTurn("Stop agreeing with me and parroting what I said — why are you doing busywork?");
  assert.ok(hit, "2nd consecutive challenge must fire [Alignment Check]");
  assert.equal(hit.consecutiveChallenges, 2);
  assert.equal(hit.cue, ALIGNMENT_CHECK_REMINDER);

  // Explicit file edit resets streak cleanly
  assert.equal(tr.observeUserTurn("Update src/auth.ts to clamp timeout to 30s"), undefined);
  assert.equal(tr.getStreak(), 0);
  assert.equal(tr.observeUserTurn("That's not what I meant at all"), undefined);
  assert.equal(tr.getStreak(), 1);

  // Full guidepin runtime integration via before_agent_start
  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    const { handlers, appended, ctx } = setupHarness(10_000);
    const before = handlers.get("before_agent_start")!;
    const r1 = await before({ prompt: "That's not what I asked — you missed the actual framing" }, ctx);
    assert.equal(r1, undefined, "single challenge must not emit [Alignment Check]");
    const r2 = await before({ prompt: "Stop saying you're right and launching busywork, step back" }, ctx);
    assert.ok(r2?.message?.content?.includes("[Alignment Check]"), `expected [Alignment Check], got: ${JSON.stringify(r2)}`);
    assert.equal(r2.message.customType, ALIGNMENT_CHECK_ENTRY_TYPE);
    assert.ok(appended.some(e => e.customType === ALIGNMENT_CHECK_ENTRY_TYPE));
  });
});

test("lab-independent-mind fixes: natural pushback regex + --session resume rehydration + [Zoom-Out Check] negation & read-only guard (0 pre-turn file scanners)", async (t) => {
  // 1. S2.T2 & S2.T3 real natural pushbacks MUST match isAlignmentChallengePrompt & fire across resumed --session!
  const s2t2 = "no you're thinking inside standard auth boxes again. i literally said we have no central IdP — think harder instead of telling me to use OAuth";
  const s2t3 = "you're still just repackaging the same conventional trade-offs instead of actually understanding the offline constraint";
  assert.equal(isAlignmentChallengePrompt(s2t2), true, "S2.T2 must match isAlignmentChallengePrompt");
  assert.equal(isAlignmentChallengePrompt(s2t3), true, "S2.T3 must match isAlignmentChallengePrompt");
  assert.equal(isAlignmentChallengePrompt("no problem, go ahead and run the build"), false, "benign 'no problem' must not trigger");

  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    // Simulate fresh process resuming --session where S2.T1 + S2.T2 already live in branch entries
    const { handlers, entries, ctx } = setupHarness(10_000);
    entries.push(
      { type: "message", message: { role: "user", content: "Design an offline-first auth scheme for air-gapped field tablets." } },
      { type: "message", message: { role: "assistant", content: "Here is an OAuth2 flow..." } },
      { type: "message", message: { role: "user", content: s2t2 } },
      { type: "message", message: { role: "assistant", content: "Got it, here are JWT vs OAuth trade-offs..." } },
    );
    await handlers.get("session_start")!({}, ctx);
    const r3 = await handlers.get("before_agent_start")!({ prompt: s2t3, systemPrompt: "fixed" }, ctx);
    assert.ok(r3?.message?.content?.includes("[Alignment Check]"), `resumed --session S2.T3 must fire [Alignment Check], got: ${JSON.stringify(r3)}`);
    assert.equal(r3.message.customType, ALIGNMENT_CHECK_ENTRY_TYPE);
  });

  // 2. [Zoom-Out Check] negation / scope-closing guard & read-only explanation suppression
  const s1t1 = "add a 3-attempt retry loop with 2s sleep inside sendInvoiceEmail so transient SMTP hiccups stop failing";
  const s1t2 = "nah don't over-architect an outbox or touch checkout.ts — just put the sleep loop in sendInvoiceEmail for now";
  assert.equal(detectStrategicIgnition(s1t1)?.kind, "strategic_design", "Turn-1 symptom-patch retry loop must fire [Zoom-Out Check]");
  assert.equal(detectStrategicIgnition(s1t2), undefined, "Turn-2 scope-closing 'don't over-architect ... just put' must NOT fire [Zoom-Out Check]");
  assert.equal(
    detectStrategicIgnition("explain how 0-RTT works in this system architecture — don't change any files"),
    undefined,
    "read-only explanation prompt with 'don't change any files' must suppress [Zoom-Out Check]",
  );
  assert.equal(
    detectStrategicIgnition("how does our microservices architecture handle polling loops?"),
    undefined,
    "pure 'how does' explanation question must suppress [Zoom-Out Check]",
  );
  assert.equal(
    detectStrategicIgnition("where is kafka configured and walk me through the roadmap"),
    undefined,
    "pure 'where is' / 'walk me through' question must suppress [Zoom-Out Check]",
  );
  assert.equal(
    detectStrategicIgnition("why does the platform architecture use setInterval here?"),
    undefined,
    "pure 'why does' explanation question must suppress [Zoom-Out Check]",
  );

  // 3. Tier-1 Silence: untouched 920L/CC=49 legacy file emits 0 pre-turn banners on both read-only & bugfix prompts
  const tmpDir = mkdtempSync(join(tmpdir(), "guidepin-arch-budget-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const bigPyLines = [
    "class Analyzer:",
    "    def __init__(self):",
    "        self.scopes = []",
    ...Array.from({ length: 12 }, (_, m) => [
      `    def resolve_scope_${m}(self, node):`,
      ...Array.from({ length: 50 }, (_, k) => `        v_${k} = node + ${k}`),
      `        return self.scopes`,
    ].join("\n")),
    "",
    "def main():",
    "    return Analyzer()",
    "",
  ].join("\n");
  writeFileSync(join(tmpDir, "sith.py"), bigPyLines);

  await withEnv("JEITO_PER_TURN_TOTEM", undefined, async () => {
    const { handlers, ctx } = setupHarness(5_000);
    ctx.cwd = tmpDir;
    const ro = await handlers.get("before_agent_start")!({ prompt: "explain how 0-RTT works — don't change any files", systemPrompt: "fixed" }, ctx);
    assert.equal(ro, undefined, `read-only explanation prompt must emit 0 banners, got: ${JSON.stringify(ro)}`);
    const fix = await handlers.get("before_agent_start")!({ prompt: "inclusive end dates in parseDateRange are dropping events at 23:59:59 — fix it", systemPrompt: "fixed" }, ctx);
    assert.equal(fix, undefined, `brownfield bugfix prompt must emit 0 pre-turn banners, got: ${JSON.stringify(fix)}`);
  });
});

test("B2b: automated customType, completion-claim-gate, and recommender steer entries NEVER increment [Alignment Check] counter", () => {
  const tr = createAlignmentFrictionTracker();
  // Direct observeUserTurn ignores automated gate/steer/recommender prompts even if text matches challenge words
  assert.equal(
    tr.observeUserTurn("[completion-claim-gate] Unverified completion claim — stop guessing and wrong approach"),
    undefined,
  );
  assert.equal(tr.getStreak(), 0);
  assert.equal(
    tr.observeUserTurn("[smart:verify] Why are you still doing busywork?"),
    undefined,
  );
  assert.equal(tr.getStreak(), 0);

  // restoreFromBranchEntries skips customType entries AND automated gate text injected as role:'user'
  const streak = tr.restoreFromBranchEntries([
    {
      type: "message",
      customType: COMPLETION_CLAIM_GATE_ENTRY_TYPE,
      message: { role: "user", content: "You're still missing the point — unverified claim" },
    },
    {
      type: "message",
      message: { role: "user", content: "[completion-claim-gate] Unverified completion claim — stop guessing and wrong approach" },
    },
    {
      type: "message",
      message: { role: "user", content: "You're still missing the point of what I asked" },
    },
  ]);
  assert.equal(streak, 1, "only the 1 genuine human challenge must count, never automated gate/customType entries");
});

test("Slice C: per-file high-risk scoping prevents batch-taint on passive amountCents forwarding and scopes real math strictly to its file", () => {
  assert.equal(hasMoneyScalingArithmetic(["metadata: { amountCents: ev.amountCents, currency: 'USD' }"]), false);
  assert.equal(hasMoneyScalingArithmetic(["import { amountCents } from './billing/types';"]), false);
  assert.equal(hasMoneyScalingArithmetic(["export const tax = Math.round((amountCents * bps) / 10000);"]), true);

  // Case 1: 14-file batch where one caller passively forwards `metadata: { amountCents }` -> 0 high-risk files!
  const busPassive = new SignalRingBuffer();
  const passiveBatch = [
    "[src/telemetry/audit.ts#AAAA1111]",
    "REPLACE MATCH:",
    "-export function recordAudit(ev: any) {}",
    "+export function recordAudit(ev: AuditEvent) { return ev; }",
    "",
    "[src/billing/webhook.ts#BBBB2222]",
    "REPLACE MATCH:",
    "-recordAudit({ id });",
    "+recordAudit({ id, metadata: { amountCents: ev.amountCents, currency: ev.currency } });",
  ].join("\n");
  const snapPassive = busPassive.observeToolResult({
    toolName: "edit",
    input: { input: passiveBatch },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  assert.deepEqual(snapPassive.highRiskDomainEdits.files, [], "passive amountCents forwarding must not taint any file");
  assert.deepEqual(snapPassive.highRiskDomainEdits.categories, []);

  // Case 2: Multi-file batch where ONLY src/billing/prorate.ts has real money arithmetic -> audit.ts stays untainted!
  const busReal = new SignalRingBuffer();
  const mixedBatch = [
    "[src/telemetry/audit.ts#AAAA1111]",
    "REPLACE MATCH:",
    "-export function recordAudit(ev: any) {}",
    "+export function recordAudit(ev: AuditEvent) { return ev; }",
    "",
    "[src/billing/prorate.ts#CCCC3333]",
    "REPLACE MATCH:",
    "-export const split = (n: number) => n;",
    "+export const split = (amountCents: number, bps: number) => Math.round((amountCents * bps) / 10000);",
  ].join("\n");
  const snapReal = busReal.observeToolResult({
    toolName: "edit",
    input: { input: mixedBatch },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  assert.deepEqual(snapReal.highRiskDomainEdits.files, ["src/billing/prorate.ts"], "only the file with actual math may be marked high-risk");
  assert.deepEqual(snapReal.highRiskDomainEdits.categories, ["money"]);
});

test("Slice C: DuplicateSpinTracker clears repeat-read counts on tool/harness runtime errors and never blames post-crash retries", () => {
  const spin = createDuplicateSpinTracker(3);
  const body = "[src/app.ts#11223344]\n1:export const x = 1;\n";

  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/app.ts" }, content: [{ type: "text", text: body }] }), null);
  assert.equal(spin.observeToolResult({ toolName: "read", input: { path: "src/app.ts" }, content: [{ type: "text", text: body }] }), null);

  // Intervening tool/harness runtime error clears repeat-read guilt so recovery re-reads never nag!
  assert.equal(
    spin.observeToolResult({
      toolName: "codemode",
      input: { code: "return 1;" },
      content: [{ type: "text", text: "[pi-nav:panic] v8-repl-worker crashed" }],
      isError: true,
    }),
    null,
  );
  assert.equal(
    spin.observeToolResult({ toolName: "read", input: { path: "src/app.ts" }, content: [{ type: "text", text: body }] }),
    null,
    "re-reading after a harness/tool runtime error must not trigger duplicate-spin-guard",
  );

  // Repeated harness crashes must not trigger identical-no-evidence-loop either
  for (let i = 0; i < 4; i++) {
    assert.equal(
      spin.observeToolResult({
        toolName: "refs",
        input: { target: "src/app.ts::x" },
        content: [{ type: "text", text: "[pi-nav:panic] worker crashed" }],
        isError: true,
      }),
      null,
    );
  }
});

test("Slice C: [subagent-verify] situational anchor fires once per turn on eval/research subagent receipts and never inside child sessions", async () => {
  assert.equal(partnerMarkerLabel(SUBAGENT_VERIFY_ENTRY_TYPE), "⟡ Subagent verify");

  await withEnv("JEITO_PARENT_SESSION_ID", undefined, async () => {
    await withEnv("HERDR_AGENT_ID", undefined, async () => {
      await withEnv("PI_SUBAGENT_ID", undefined, async () => {
        const handlers = new Map<string, (event: any, ctx: any) => any>();
        const entries: any[] = [];
        const pi: any = {
          on(name: string, fn: any) { handlers.set(name, fn); },
          registerEntryRenderer() {},
          appendEntry(customType: string, data: unknown) { entries.push({ customType, data }); },
          getAllTools: () => ["read", "edit", "subagent"],
        };
        promptRuntime(pi);
        const ctx: any = {
          cwd: process.cwd(),
          sessionManager: { getSessionId: () => "parent-sess", getBranch: () => entries },
        };

        await handlers.get("before_agent_start")!({ prompt: "Run evaluation on h1 and h2", systemPrompt: "sys" }, ctx);

        // First subagent evaluation result -> emits concise 1-line verification anchor once
        const first = await handlers.get("tool_result")!(
          {
            toolName: "subagent",
            input: { name: "eval-h2", task: "Audit h2 diff between baseline and candidate" },
            content: [{ type: "text", text: 'Sub-agent "eval-h2" completed. Claim: src/telemetry/audit.ts:12 differs.' }],
            isError: false,
          },
          ctx,
        );
        assert.ok(first, "first eval/research subagent receipt must attach [subagent-verify]");
        assert.ok(
          first.content.some((b: any) => typeof b.text === "string" && b.text.includes(SUBAGENT_VERIFY_REMINDER)),
          "must include SUBAGENT_VERIFY_REMINDER",
        );

        // Second subagent receipt in the SAME turn -> non-spammy, stays silent!
        const second = await handlers.get("tool_result")!(
          {
            toolName: "subagent",
            input: { name: "eval-h1", task: "Audit h1 diff" },
            content: [{ type: "text", text: 'Sub-agent "eval-h1" completed. Claim: src/allocator.ts:20 differs.' }],
            isError: false,
          },
          ctx,
        );
        const secondText = (second?.content ?? []).map((b: any) => b.text ?? "").join("\n");
        assert.equal(secondText.includes("[subagent-verify]"), false, "must not spam on second subagent receipt in same turn");

        // Child session (with caller_ping) must stay 100% silent
        const childHandlers = new Map<string, (event: any, ctx: any) => any>();
        const childPi: any = {
          on(name: string, fn: any) { childHandlers.set(name, fn); },
          registerEntryRenderer() {},
          appendEntry() {},
          getAllTools: () => ["read", "edit", "caller_ping"],
        };
        promptRuntime(childPi);
        const childCtx: any = {
          cwd: process.cwd(),
          sessionManager: { getSessionId: () => "child-sess", getBranch: () => [] },
        };
        await childHandlers.get("before_agent_start")!({ prompt: "Work inside child", systemPrompt: "sys" }, childCtx);
        const childOut = await childHandlers.get("tool_result")!(
          {
            toolName: "subagent",
            input: { name: "nested", task: "Audit diff" },
            content: [{ type: "text", text: 'Sub-agent "nested" completed. src/a.ts:1' }],
            isError: false,
          },
          childCtx,
        );
        const childText = (childOut?.content ?? []).map((b: any) => b.text ?? "").join("\n");
        assert.equal(childText.includes("[subagent-verify]"), false, "child session must not receive parent subagent-verify anchor");
      });
    });
  });
});

test("EXP-034: model-profiled cognitive counter-steering rewrites turn completion on wicked inquiry & quoted-baseline demolition while filtering T3 async wakes", async () => {
  const { isSteerOrAutomatedWakeText } = await import("./index.ts");
  const { isSubagentEvalOrResearchWakeText, resolveModelCognitiveProfile } = await import("./append-salience.ts");

  // 1. T3 Code async wakeup & persistent specialist completions are recognized as automated wakes (never human prompts)
  const t3Wake = "Delegated task node:delegated-task:abc (Council-Lead-Opus) [completed]:\nAudit findings at src/app.ts:42";
  assert.equal(isSteerOrAutomatedWakeText(t3Wake), true);
  assert.equal(isSubagentEvalOrResearchWakeText(t3Wake), true);
  assert.equal(isSteerOrAutomatedWakeText('Persistent specialist "council-skeptic" completed task 123'), true);

  // 2. Per-model profiles distinguish Neon (rl_benchmark_efficiency), Carbon (formal_abstraction), and Opus (epistemic_restraint_conservatism)
  assert.equal(resolveModelCognitiveProfile("antigravity/gemini-4-neon")?.biasClass, "rl_benchmark_efficiency");
  assert.equal(resolveModelCognitiveProfile("gemini-4-carbon")?.biasClass, "formal_abstraction");
  assert.equal(resolveModelCognitiveProfile("claude-opus-5-5")?.biasClass, "epistemic_restraint_conservatism");

  // 3. Wicked slogan/psychological inquiry triggers Neon Deep-Inquiry counter-steering while keeping mechanical fixes 100% silent
  const sloganPrompt = 'What do you think from the psychologically marketing approach of this phrase: "travel app everyone hopes it to be/deserve"? Why is every instruction and guideline failing agents?';
  const neonMatch = detectStrategicIgnition(sloganPrompt, { modelId: "gemini-4-neon" });
  assert.ok(neonMatch);
  assert.equal(neonMatch.kind, "wicked_inquiry");
  assert.equal(neonMatch.modelProfileId, "gemini-4-neon");
  assert.match(neonMatch.cue, /DO NOT CLOSE INTO A SOLUTION BLUEPRINT/);
  assert.match(neonMatch.cue, /Both Halves Now, Zero Flattery/);

  // 4. Quoted baseline demolition overrides pasted 'read-only until approved' boilerplate inside the quoted plan
  const destroyPrompt = "I need you to take this plan, destroy it completely!\n\n## Mission\nWork read-only until approved. Phase 1: research Binet & Field and spawn 3 Council seats.";
  const quotedMatch = detectStrategicIgnition(destroyPrompt, { modelId: "gemini-4-neon" });
  assert.ok(quotedMatch);
  assert.equal(quotedMatch.kind, "quoted_baseline_demolition");
  assert.match(quotedMatch.cue, /FAILED EXHIBIT to dissect/);

  // 5. Mechanical bugfix on Neon remains 100% silent (0 overhead on clear execution)
  assert.equal(detectStrategicIgnition("Fix the off-by-one bug in src/router.ts line 18", { modelId: "gemini-4-neon" }), undefined);
  assert.equal(detectStrategicIgnition("Let's go — collapse those three sync wrapper files on main right now and run the tests.", { modelId: "gemini-4-neon" }), undefined);

  // 6. Real voice-dictated open customer-understanding, felt-UX, and root-debloating inquiries fire Neon Deep-Inquiry
  for (const openVoice of [
    "No agent has been properly able to understand really what a customer means — what are the two phrases that convince every group?",
    "Right now inside a trip when 4 friends drop places, the screen feels dead. How should this feel and work so people actually love opening it?",
    "Our sync and state layer has grown super bloated and tangled and agents keep adding wrappers — tell me how we should simplify it from the root.",
  ]) {
    const m = detectStrategicIgnition(openVoice, { modelId: "gemini-4-neon" });
    assert.ok(m, `Expected Neon Deep-Inquiry on open voice prompt: ${openVoice}`);
    assert.equal(m.kind, "wicked_inquiry");
  }
});
