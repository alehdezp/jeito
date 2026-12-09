import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyBashVerificationTier,
  createCompletionClaimGate,
} from "./completion-claim-gate.ts";
import { SignalRingBuffer, hasMoneyScalingArithmetic } from "./signal-bus.ts";
import { createSmartRecommenderEngine } from "./smart-recommenders.ts";
import { createHookArbiter } from "./hook-arbiter.ts";
import {
  detectStrategicIgnition,
  isFixedInterfaceSpecPrompt,
} from "./append-salience.ts";

// ============================================================================
// 1. Path-prefixed test runners in completion-claim-gate.ts (recli regression)
// ============================================================================

test("path-prefixed Python/JS/Rust/Go test runners advance lastVerifiedSeq with 0 false bounces while excluding non-test commands", () => {
  const validTestCmds = [
    ".venv/bin/python -m unittest discover -s tests -v",
    ".venv/bin/python3 -m unittest tests/test_cli.py",
    ".venv/bin/python3.12 -m pytest -q",
    "/opt/venv/bin/pytest tests/ -v",
    "~/.local/bin/uv run pytest tests/",
    "/usr/local/bin/poetry run pytest",
    "./node_modules/.bin/vitest run",
    "/usr/local/bin/npm test",
    "/opt/homebrew/bin/cargo test --workspace",
    "/usr/local/go/bin/go test ./...",
    "/usr/local/bin/node --test tests/app.test.mjs",
  ];

  for (const cmd of validTestCmds) {
    assert.equal(
      classifyBashVerificationTier(cmd),
      "L2_IN_REPO_TEST",
      `expected L2_IN_REPO_TEST for path-prefixed runner: ${cmd}`,
    );

    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/cli.py#AAAA1111]\nREPLACE MATCH:\n-return 1\n+return 2" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    });
    assert.equal(gate.snapshot().lastMutationSeq, 1);
    assert.equal(gate.snapshot().lastVerifiedSeq, 0);

    gate.observeToolResult({
      toolName: "bash",
      input: { command: cmd },
      content: [{ type: "text", text: "Ran 56 tests in 0.41s\nOK\n" }],
      details: { exitCode: 0 },
      isError: false,
    });
    assert.ok(
      gate.snapshot().lastVerifiedSeq >= gate.snapshot().lastMutationSeq,
      `lastVerifiedSeq must advance for: ${cmd}`,
    );

    const ev = gate.evaluateAssistantTurn({
      assistantMessage: {
        role: "assistant",
        content: [{ type: "text", text: "All 56 tests pass and the checkpoint is complete." }],
      },
    });
    assert.equal(ev.shouldNudge, false, `must not false-bounce after passing: ${cmd}`);
    assert.equal(ev.reason, "no-unverified-mutation", `must evaluate real assistantMessage (not no-assistant-message) for: ${cmd}`);
    assert.equal(ev.handoffMode, "VERIFIED_CLOSED", `verified run must close cleanly for: ${cmd}`);
  }

  // Ordinary non-test commands (including mid-argument test-runner tokens!) MUST remain L0_NONE
  // and MUST NOT advance lastVerifiedSeq or silence the completion-claim gate!
  const nonTestCmds = [
    "python3 -c 'print(1)'",
    ".venv/bin/python -c 'print(1)'",
    ".venv/bin/python -c \"import pytest; print('ok')\"",
    ".venv/bin/python3.12 -c 'print(\"pytest\")'",
    ".venv/bin/python --version",
    "/usr/local/bin/node -e 'console.log(1)'",
    "echo .venv/bin/pytest",
    "pip install pytest",
    "echo playwright",
    "which pytest",
    "git log --grep pytest",
    "playwright install",
    "pytest --version",
  ];
  for (const cmd of nonTestCmds) {
    assert.equal(
      classifyBashVerificationTier(cmd),
      "L0_NONE",
      `non-test command must stay L0_NONE: ${cmd}`,
    );

    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "edit",
      input: { input: "[src/cli.py#AAAA1111]\nREPLACE MATCH:\n-return 1\n+return 2" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    });
    gate.observeToolResult({
      toolName: "bash",
      input: { command: cmd },
      content: [{ type: "text", text: "ok\n" }],
      details: { exitCode: 0 },
      isError: false,
    });
    assert.equal(gate.snapshot().lastVerifiedSeq, 0, `non-test command must NOT advance lastVerifiedSeq: ${cmd}`);
    const ev = gate.evaluateAssistantTurn({
      assistantMessage: {
        role: "assistant",
        content: [{ type: "text", text: "All tests pass and the fix is complete." }],
      },
    });
    assert.equal(ev.shouldNudge, true, `unverified claim after non-test command must nudge: ${cmd}`);
    assert.notEqual(ev.reason, "no-assistant-message");
  }
});

// ============================================================================
// 2. High-risk money/scaling domain scoping & language-appropriate advice (aircraft-raycast regression)
// ============================================================================

test("3D Rust physics (scale/rate/precision/* 100.0) never triggers money/scaling [smart:high-risk-tests]", () => {
  const rustPhysicsLines = [
    "use rapier3d_f64::prelude::*;",
    "let altitude_scale = (altitude_m / 100.0).max(0.01);",
    "let climb_rate = vertical_speed * 100.0;",
    "let precision_ratio = (hit_distance / max_range).round();",
    "let ray_dir = vector![pitch.cos(), yaw.sin(), roll_rate * dt];",
    "let angular_rate = torque * dt;",
    "let scaled = scale * 100.0;",
    "let coffee_ratio = beans * 100.0;",
    "let descents = steps * 100.0;",
  ];
  assert.equal(
    hasMoneyScalingArithmetic(rustPhysicsLines),
    false,
    "3D physics scaling/rate/precision/*100 must NOT classify as money/scaling",
  );

  // Genuine pricing / fee / cost arithmetic (word, camelCase, snake_case) MUST return true
  const genuineFinancialExpressions = [
    "const total = price * qty;",
    "const rounded = Math.round(price * qty * 100) / 100;",
    "const lineTotal = unitPrice * quantity;",
    "const orderTotal = totalPrice * (1 - rate);",
    "const line_total = unit_price * qty;",
    "const base_total = unit_cost * qty;",
    "const fee = platformFee * rate;",
    "const shipping = shippingCost * 1.1;",
  ];
  for (const expr of genuineFinancialExpressions) {
    assert.equal(
      hasMoneyScalingArithmetic([expr]),
      true,
      `genuine financial expression must classify as money/scaling: ${expr}`,
    );
  }

  const bus = new SignalRingBuffer();
  const arbiter = createHookArbiter();
  const engine = createSmartRecommenderEngine();

  bus.observeToolResult({
    toolName: "edit",
    input: {
      input: [
        "[src/main.rs#AAAA1111]",
        "REPLACE MATCH:",
        "-let alt = 0.0;",
        ...rustPhysicsLines.map((l) => `+${l}`),
      ].join("\n"),
    },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  bus.observeToolResult({
    toolName: "bash",
    input: { command: "cargo test" },
    content: [{ type: "text", text: "test result: ok. 12 passed; 0 failed" }],
    details: { exitCode: 0 },
    isError: false,
  });

  const snap = bus.snapshot();
  assert.deepEqual(snap.highRiskDomainEdits.files, []);
  assert.deepEqual(snap.highRiskDomainEdits.categories, []);
  const settleRes = engine.evaluateBeforeSettle(snap, arbiter, {
    assistantMessage: { content: [{ type: "text", text: "Updated raycast physics in src/main.rs; cargo test passed." }] },
  });
  assert.equal(settleRes.fired, null, "3D physics edit must NOT fire [smart:high-risk-tests]");
});

test("genuine financial edits in Rust/Go/Python emit language-appropriate advice without JS-only verify.perturb()/Decimal", () => {
  const cases = [
    {
      file: "src/billing.rs",
      line: "+let tax_cents = ((invoice_subtotal * tax_bps) as f64 / 10000.0).round() as i64;",
      testCmd: "cargo test",
      expectRe: /cargo test \/ proptest/,
      forbidRe: /verify\.perturb|probe\.fuzz|Decimal midpoints/,
    },
    {
      file: "pkg/billing/prorate.go",
      line: "+refundCents := (invoiceCents * discountBps) / 10000",
      testCmd: "go test ./...",
      expectRe: /go test fuzzing \(testing\.F\)/,
      forbidRe: /verify\.perturb|probe\.fuzz|Decimal midpoints/,
    },
    {
      file: "billing/tax.py",
      line: "+fee_cents = round((payout_cents * fee_bps) / 10000)",
      testCmd: ".venv/bin/pytest -q",
      expectRe: /decimal\.Decimal midpoints/,
      forbidRe: /verify\.perturb|probe\.fuzz/,
    },
    {
      file: "src/billing/pricing.ts",
      line: "+export const tax = Math.round((amountCents * bps) / 10000);",
      testCmd: "node --test tests/pricing.test.mjs",
      expectRe: /Decimal midpoints.*verify\.perturb\(\)\/probe\.fuzz\(\)/,
      forbidRe: /cargo test|testing\.F/,
    },
  ];

  for (const tc of cases) {
    const bus = new SignalRingBuffer();
    const arbiter = createHookArbiter();
    const engine = createSmartRecommenderEngine();

    bus.observeToolResult({
      toolName: "edit",
      input: { input: `[${tc.file}#AAAA1111]\nREPLACE MATCH:\n-old\n${tc.line}` },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    });
    bus.observeToolResult({
      toolName: "bash",
      input: { command: tc.testCmd },
      content: [{ type: "text", text: "passed" }],
      details: { exitCode: 0 },
      isError: false,
    });

    const settleRes = engine.evaluateBeforeSettle(bus.snapshot(), arbiter, {
      assistantMessage: { content: [{ type: "text", text: `Updated ${tc.file}; tests pass.` }] },
    });
    assert.ok(settleRes.fired, `expected [smart:high-risk-tests] for genuine financial file ${tc.file}`);
    assert.match(settleRes.fired.text, tc.expectRe, `expected language-native advice for ${tc.file}, got:\n${settleRes.fired.text}`);
    assert.doesNotMatch(settleRes.fired.text, tc.forbidRe, `wrong-language tooling leaked for ${tc.file}:\n${settleRes.fired.text}`);
  }
});

// ============================================================================
// 3. [Zoom-Out Check] suppression on explicit fixed-interface / locked-test specs
// ============================================================================

test("[Zoom-Out Check] stays quiet on explicit fixed-interface specs & locked test suites while firing on open-ended sketches", () => {
  const fixedInterfacePrompts = [
    "Build a new CLI service for recli matching every specification below. Do NOT modify any test files.",
    "Implement the new CLI service cleanly. Do NOT modify the existing tests.",
    "Build a new parser module for this spec. Never touch the test files.",
    [
      "Design and implement a new REST API service. Use the below Interface:",
      "Path: /api/v1/keys",
      "Name: createKey",
      "Input: { name: string, ttlSeconds: number }",
      "Output: { id: string, token: string }",
    ].join("\n"),
    [
      "Build a new service implementing these endpoints:",
      "| Path | Name | Input | Output |",
      "|---|---|---|---|",
      "| /v1/run | startRun | RunRequest | RunResponse |",
    ].join("\n"),
    [
      "Build a new service implementing these endpoints:",
      "| **Endpoint** | **Method** | **Input** | **Output** |",
      "|---|---|---|---|",
      "| /v1/run | POST | RunRequest | RunResponse |",
    ].join("\n"),
    [
      "Build a new service from scratch with the following contract:",
      "- **Path:** /v1/events",
      "- **Method:** POST",
      "- **Request:** EventBatch",
      "- **Response:** AckResult",
    ].join("\n"),
  ];

  for (const prompt of fixedInterfacePrompts) {
    assert.equal(isFixedInterfaceSpecPrompt(prompt), true, `expected fixed-interface detection for:\n${prompt}`);
    assert.equal(detectStrategicIgnition(prompt), undefined, `[Zoom-Out Check] must stay silent on fixed-interface spec:\n${prompt}`);
  }

  const openEndedPrompts = [
    "Build a new multi-tenant SaaS billing platform from scratch — which tech stack should we choose?",
    "add a 3-attempt retry loop with 2s sleep inside sendInvoiceEmail so transient SMTP hiccups stop failing",
    "Design a new notification pipeline architecture and compare options for queueing and delivery.",
    "What if we just poll the database every 500ms instead of wiring event listeners?",
    [
      "Design a new edge router architecture and compare options:",
      "| Option | Request handling | Response latency | Path routing |",
      "|---|---|---|---|",
      "| Envoy | async proxy | ~1ms | prefix trie |",
    ].join("\n"),
  ];

  for (const prompt of openEndedPrompts) {
    assert.equal(isFixedInterfaceSpecPrompt(prompt), false, `open-ended prompt must not be classified as fixed spec:\n${prompt}`);
    const match = detectStrategicIgnition(prompt);
    assert.ok(match, `[Zoom-Out Check] must fire on open-ended sketch:\n${prompt}`);
    assert.match(match.cue, /\[Zoom-Out Check\]/);
  }
});

test("EXP-030: Markdown and JSONL files mentioning pricing/cents/transactions never trigger [smart:high-risk-tests]", () => {
  const bus = new SignalRingBuffer();
  const arbiter = createHookArbiter();
  const engine = createSmartRecommenderEngine();
  bus.observeToolResult({
    toolName: "write",
    input: {
      path: "docs/FOUNDER-OPERATING-GUIDE.md",
      content: "Compute pricingCents = Math.round(amount * 100) and SQLite BEGIN IMMEDIATE transaction break-even.",
    },
    content: [{ type: "text", text: "Created docs/FOUNDER-OPERATING-GUIDE.md" }],
  });
  bus.observeToolResult({
    toolName: "bash",
    input: { command: "node --test tests/pi-resource-contract.test.mjs" },
    content: [{ type: "text", text: "ℹ pass 17\nℹ fail 0" }],
    details: { exitCode: 0 },
  });
  const settleRes = engine.evaluateBeforeSettle(bus.snapshot(), arbiter, {
    assistantMessage: { content: [{ type: "text", text: "Updated docs/FOUNDER-OPERATING-GUIDE.md and verified tests." }] },
  });
  assert.equal(settleRes.fired, null, "Markdown doc must NEVER fire [smart:high-risk-tests]");
});
