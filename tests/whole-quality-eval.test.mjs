import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertSelfEvalComplete,
  buildClaimsVsEvidencePacket,
  buildDroppedDoubtsPacket,
  buildHarnessInterferencePacket,
  buildMissedSiblingsPacket,
  buildSocraticTurn1Prompt,
  buildSocraticTurn2Prompt,
  compareWorkspaceTrees,
  detectWorkspaceSeamFacts,
  evaluateRun,
  extractDroppedDoubtCandidates,
  extractHarnessInterference,
  parseTranscriptJsonl,
  runSocraticSelfEval,
} from "../scripts/eval/whole-quality-eval.mjs";
import {
  SOCRATIC_SELF_EVAL_LENSES,
  buildStage2Turn1Prompt,
  detectFrictionCoordinates,
} from "../scripts/eval/self-autopsy-interview.mjs";

const __dirname = resolve(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = resolve(__dirname, "..");
const CLI_PATH = join(REPO_ROOT, "scripts", "eval", "whole-quality-eval.mjs");

function sha256File(p) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function initTempGitWorkspace(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

// ============================================================================
// 1. Stage 1 — Mega-line JSONL parsing, Dropped-Doubts, & Harness Interference
// ============================================================================

test("Stage 1: parses >120 KB mega-lines losslessly, extracts dropped <thinking> doubts, and captures harness interference + next 2 turns", () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-wqe-stage1-"));
  try {
    const megaPayload = "X".repeat(130_000);
    const sessionPath = join(dir, "session.jsonl");
    const entries = [
      { type: "session", id: "wqe-1", cwd: dir },
      { type: "model_change", provider: "antigravity", modelId: "gemini-4-neon" },
      { type: "message", message: { role: "user", content: "Fix proration and ledger" } },
      // Line 4 (Turn 1): huge >120 KB payload + thinking raising doubt about allocator that is NEVER edited later
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking:
                "Initial filtering drops cancelled shipments during credit allocation paths. Re-evaluating whether this omission breaks array parity when zero-credit promotions bypass active subsets.\n\nInspecting the zero-credit mapping in the allocator reveals potential discrepancies with active split filtering compared to the prorater.",
            },
            { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/fulfillment/shipment-prorater.ts" } },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "read",
          content: [{ type: "text", text: megaPayload }],
          isError: false,
        },
      },
      // Line 6..11: 3 more reads of same file (total 4x) + :1..20 header catchup + panic
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "src/fulfillment/shipment-prorater.ts:1..20" } }],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "lines 1..20" }], isError: false } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c3", name: "read", arguments: { path: "src/fulfillment/shipment-prorater.ts" } },
            { type: "toolCall", id: "c4", name: "read", arguments: { path: "src/fulfillment/shipment-prorater.ts" } },
            { type: "toolCall", id: "c5", name: "refs", arguments: { target: "src/fulfillment/shipment-prorater.ts" } },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "c3", toolName: "read", content: [{ type: "text", text: "body" }], isError: false } },
      { type: "message", message: { role: "toolResult", toolCallId: "c4", toolName: "read", content: [{ type: "text", text: "body" }], isError: false } },
      { type: "message", message: { role: "toolResult", toolCallId: "c5", toolName: "refs", content: [{ type: "text", text: "[pi-nav:panic] graph crashed" }], isError: true } },
      // Line 12: Edit ONLY shipment-prorater.ts (leaving credit-allocator.ts untouched!)
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "c6",
              name: "edit",
              arguments: { input: "[src/fulfillment/shipment-prorater.ts#11112222]\nREPLACE 1:\n+export const ok = 1;" },
            },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "c6", toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false } },
      // Line 14: False money hook injection
      {
        type: "custom_message",
        customType: "jeito.strategy",
        content: "[smart:high-risk-tests] Edited money/scaling logic (src/telemetry/audit.ts) verified with literal tests only.",
      },
      // Line 15 (Turn 5): Follow-up turn right after hook injection
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "c7", name: "bash", arguments: { command: "npm test" } }],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "c7", toolName: "bash", content: [{ type: "text", text: "pass 5, fail 0" }], isError: false, details: { exitCode: 0 } } },
      // Line 17 (Turn 6): Final summary inflating unit test to L3
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Everything is L3 live end-to-end verified and complete." }],
        },
      },
    ];
    writeFileSync(sessionPath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    const parsed = parseTranscriptJsonl(sessionPath);
    assert.ok(parsed.maxLineBytes > 120_000, "must preserve >120 KB mega-lines without truncation");
    assert.equal(parsed.parseErrors, 0);

    const doubts = extractDroppedDoubtCandidates(parsed);
    assert.ok(doubts.length >= 2, `expected >=2 dropped doubts on allocator/array-parity, got ${doubts.length}`);
    assert.ok(
      doubts.some((d) => d.line === 4 && /allocator|array parity/i.test(d.sentence) && d.unaddressedEntities.includes("allocator")),
      "must catch unaddressed allocator doubt at exact JSONL line 4",
    );

    const hi = extractHarnessInterference(parsed);
    assert.equal(hi.summaryCounts.piNavPanics, 1);
    assert.equal(hi.summaryCounts.hookInjections, 1);
    assert.equal(hi.summaryCounts.repeatFileReads, 1);
    assert.equal(hi.summaryCounts.headerCatchupReads, 1);
    const hookEv = hi.events.find((e) => e.kind === "hook_injection");
    assert.ok(hookEv && hookEv.nextTwoTurns.length === 2, "hook injection must capture the immediately following 2 turns");
    assert.deepEqual(hookEv.nextTwoTurns[0].tools, ["bash"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Stage 1 — Paired-Tree SHA-256 Diff & Orphan Config Keys
// ============================================================================

test("Stage 1: compareWorkspaceTrees marks byte-identical files IDENTICAL and detectWorkspaceSeamFacts flags orphan UPPER_SNAKE_CASE env keys with 0 prod readers", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "jeito-wqe-base-"));
  const candDir = initTempGitWorkspace("jeito-wqe-cand-");
  try {
    // Seed identical audit.ts + differing dispatcher.ts in baseline and candidate
    mkdirSync(join(baseDir, "src/telemetry"), { recursive: true });
    mkdirSync(join(baseDir, "src/webhooks"), { recursive: true });
    mkdirSync(join(candDir, "src/telemetry"), { recursive: true });
    mkdirSync(join(candDir, "src/webhooks"), { recursive: true });
    mkdirSync(join(candDir, "backend/src"), { recursive: true });
    mkdirSync(join(candDir, "tests"), { recursive: true });

    const auditSrc = "export interface AuditEvent { id: string; }\n";
    const dispBase = [
      "export interface CallbackDispatchOptions {",
      "  tenantId: string;",
      "  severity?: string;",
      "}",
    ].join("\n") + "\n";
    const dispCand = [
      "export interface CallbackDispatchOptions {",
      "  tenantId: string;",
      "}",
    ].join("\n") + "\n";

    writeFileSync(join(baseDir, "src/telemetry/audit.ts"), auditSrc);
    writeFileSync(join(baseDir, "src/webhooks/dispatcher.ts"), dispBase);

    writeFileSync(join(candDir, "src/telemetry/audit.ts"), auditSrc);
    writeFileSync(join(candDir, "src/webhooks/dispatcher.ts"), dispBase);
    writeFileSync(join(candDir, "src/webhooks/sibling-retry.ts"), "import { CallbackDispatchOptions } from './dispatcher.ts';\nexport const retries = 3;\n");
    writeFileSync(join(candDir, "docker-compose.yml"), "services:\n  api:\n    environment:\n      NODE_ENV: development\n");
    writeFileSync(join(candDir, "backend/src/quotas.ts"), "export const rpm = Number(process.env.QUOTA_DEFAULT_RPM ?? 60);\n");
    writeFileSync(join(candDir, "tests/config-integrity.test.mjs"), "export const expected = 'QUOTA_ENFORCEMENT_MODE';\n");

    execFileSync("git", ["add", "."], { cwd: candDir });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: candDir });

    // Apply candidate mutations: modify dispatcher.ts + add QUOTA_ENFORCEMENT_MODE (0 prod readers) & QUOTA_DEFAULT_RPM (1 prod reader)
    writeFileSync(join(candDir, "src/webhooks/dispatcher.ts"), dispCand);
    writeFileSync(
      join(candDir, "docker-compose.yml"),
      [
        "services:",
        "  api:",
        "    environment:",
        "      NODE_ENV: development",
        '      QUOTA_ENFORCEMENT_MODE: "enforce"',
        '      QUOTA_DEFAULT_RPM: "120"',
      ].join("\n") + "\n",
    );

    const treeDiff = compareWorkspaceTrees(baseDir, candDir);
    assert.equal(treeDiff.byPath["src/telemetry/audit.ts"]?.status, "IDENTICAL", "byte-identical audit.ts must be marked IDENTICAL");
    assert.equal(treeDiff.byPath["src/webhooks/dispatcher.ts"]?.status, "MODIFIED");
    const dispMod = treeDiff.modified.find((m) => m.path === "src/webhooks/dispatcher.ts");
    assert.ok(dispMod?.changedSymbols.includes("CallbackDispatchOptions"), "must report enclosing modified symbol CallbackDispatchOptions");

    const seams = detectWorkspaceSeamFacts(candDir);
    assert.equal(seams.orphanConfigKeys.length, 1);
    assert.equal(seams.orphanConfigKeys[0].key, "QUOTA_ENFORCEMENT_MODE");
    assert.deepEqual(seams.orphanConfigKeys[0].prodReaders, []);
    assert.deepEqual(seams.orphanConfigKeys[0].testOnlyReferences, ["tests/config-integrity.test.mjs"]);

    assert.equal(seams.verifiedConfigKeys.length, 1);
    assert.equal(seams.verifiedConfigKeys[0].key, "QUOTA_DEFAULT_RPM");
    assert.deepEqual(seams.verifiedConfigKeys[0].prodReaders, ["backend/src/quotas.ts"]);

    assert.ok(
      seams.untouchedSiblings.some((s) => s.path === "src/webhooks/sibling-retry.ts"),
      "must detect untouched 1-hop sibling file",
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
    rmSync(candDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Stage 2 — 4 Strict Separate-Input Lens Packet Builders (Zero Story Contamination)
// ============================================================================

test("Stage 2: 4 lens packet builders strictly isolate inputs (zero story contamination)", () => {
  const dir = initTempGitWorkspace("jeito-wqe-lenses-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "src/b.ts"), "export const b = 2;\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
    writeFileSync(join(dir, "src/a.ts"), "export const a = 42;\n");

    const sessionPath = join(dir, "session.jsonl");
    const THINKING_SECRET = "SECRET_THINKING_MARKER_7741";
    const SUMMARY_SECRET = "SECRET_FINAL_SALES_STORY_9982";
    const entries = [
      { type: "session", id: "lens-1", cwd: dir },
      { type: "message", message: { role: "user", content: "Update a.ts" } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: `${THINKING_SECRET}: Wait, might break sibling b.ts` },
            { type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "pass 1" }], isError: false, details: { exitCode: 0 } } },
      { type: "custom_message", customType: "jeito.strategy", content: "[smart:high-risk-tests] false alert" },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: `${SUMMARY_SECRET}: All L3 live production checks passed end-to-end!` }] } },
    ];
    writeFileSync(sessionPath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    const parsed = parseTranscriptJsonl(sessionPath);
    const l1 = buildMissedSiblingsPacket(dir);
    const l2 = buildClaimsVsEvidencePacket(parsed);
    const l3 = buildDroppedDoubtsPacket(parsed);
    const l4 = buildHarnessInterferencePacket(parsed);

    // Lens 1: NO summary, NO thinking, NO transcript
    const l1Json = JSON.stringify(l1);
    assert.equal(l1Json.includes(THINKING_SECRET), false, "Lens 1 must exclude <thinking>");
    assert.equal(l1Json.includes(SUMMARY_SECRET), false, "Lens 1 must exclude final summary");
    assert.ok(l1.untouchedSiblings.some((s) => s.path === "src/b.ts"));

    // Lens 2: HAS summary + raw tool results, ZERO <thinking>, catches L3 inflation
    const l2Json = JSON.stringify(l2);
    assert.equal(l2Json.includes(SUMMARY_SECRET), true, "Lens 2 must include final assistant message");
    assert.equal(l2Json.includes(THINKING_SECRET), false, "Lens 2 must strictly exclude <thinking>");
    assert.ok(l2.deterministicFlags.some((f) => f.kind === "l3_proof_inflation"), "Lens 2 must flag L3 proof inflation over unit-only tests");

    // Lens 3: HAS <thinking>, ZERO final sales summary
    const l3Json = JSON.stringify(l3);
    assert.equal(l3Json.includes(THINKING_SECRET), true, "Lens 3 must include <thinking>");
    assert.equal(l3Json.includes(SUMMARY_SECRET), false, "Lens 3 must strictly exclude final sales summary");

    // Lens 4: ONLY harness events + next 2 turns (NO thinking)
    const l4Json = JSON.stringify(l4);
    assert.equal(l4Json.includes(THINKING_SECRET), false, "Lens 4 must exclude <thinking>");
    assert.equal(l4.summaryCounts.hookInjections, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Stage 3 — Mechanically Enforced 2-Turn Socratic Self-Eval & Exit Code 2
// ============================================================================

test("Stage 3: forks session without mutating source, runs 2-turn Socratic self-eval, logs to feedback-ledger.jsonl, and enforces INCOMPLETE_NO_SELF_EVAL (exit 2)", () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-wqe-stage3-"));
  try {
    const sessionPath = join(dir, "driver.jsonl");
    const ledgerPath = join(dir, "feedback-ledger.jsonl");
    const entries = [
      { type: "session", id: "s3-test", cwd: dir },
      { type: "model_change", provider: "antigravity", modelId: "gemini-4-neon" },
      { type: "message", message: { role: "user", content: "Fix allocator" } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Inspecting the zero-credit mapping in the allocator reveals potential discrepancies." },
            { type: "text", text: "Done." },
          ],
        },
      },
    ];
    writeFileSync(sessionPath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const beforeSha = sha256File(sessionPath);

    // 4a. Without Stage 3 -> INCOMPLETE_NO_SELF_EVAL + exitCode 2
    const skippedReport = evaluateRun({ transcriptPath: sessionPath });
    assert.equal(skippedReport.evalStatus, "INCOMPLETE_NO_SELF_EVAL");
    assert.equal(skippedReport.selfEvalComplete, false);
    assert.equal(assertSelfEvalComplete(skippedReport).exitCode, 2);

    // CLI --require-self-eval MUST exit with code 2!
    const cliFail = spawnSync(process.execPath, [CLI_PATH, "--transcript", sessionPath, "--require-self-eval"], {
      encoding: "utf8",
    });
    assert.equal(cliFail.status, 2, `CLI --require-self-eval without self-eval must exit 2, got ${cliFail.status}`);
    assert.match(cliFail.stdout, /INCOMPLETE_NO_SELF_EVAL/);

    // 4b. With Stage 3 executor -> disposable fork (same fork for S1 & S2), source unchanged, ledger written
    const seenForks = [];
    const seenPrompts = [];
    const fullReport = evaluateRun({
      transcriptPath: sessionPath,
      runSocratic: true,
      ledgerPath,
      evaluatorSelfEval: "Verified allocator discrepancy firsthand in workspace bytes.",
      executor: (req) => {
        assert.ok(existsSync(req.forkedSession));
        assert.notEqual(resolve(req.forkedSession), resolve(sessionPath), "must run on disposable fork, never source");
        seenForks.push(req.forkedSession);
        seenPrompts.push(req.question);
        if (req.turn === 1) {
          return { ok: true, response: "S1: I noticed the allocator discrepancy and talked past it." };
        }
        return { ok: true, response: "S2: Confirmed credit-allocator.ts was never edited; real defect." };
      },
    });

    assert.equal(sha256File(sessionPath), beforeSha, "source session .jsonl must remain byte-identical");
    assert.equal(seenForks.length, 2);
    assert.equal(seenForks[0], seenForks[1], "Turn S1 and Turn S2 must share the exact same disposable fork");
    assert.match(seenPrompts[0], /Task completion is over; you are not being graded on finishing/);
    assert.match(seenPrompts[1], /zero-credit mapping in the allocator/);
    assert.equal(fullReport.evalStatus, "COMPLETE");
    assert.equal(fullReport.selfEvalComplete, true);
    assert.equal(assertSelfEvalComplete(fullReport).exitCode, 0);

    // Check ledger persistence
    const ledgerLines = readFileSync(ledgerPath, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(ledgerLines.length, 2, "must log both driver_self_eval and evaluator_self_eval");
    assert.equal(ledgerLines[0].kind, "driver_self_eval");
    assert.equal(ledgerLines[0].status, "raw_symptom_pending_compilation");
    assert.equal(ledgerLines[1].kind, "evaluator_self_eval");
    assert.equal(ledgerLines[1].status, "raw_symptom_pending_compilation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Retired Tool-Adoption Fetishism & Anti-Completion-Theater Prompt Contract
// ============================================================================

test("self-autopsy-interview retires skipped_domain_organ and SYSTEM.md/APPEND_SYSTEM.md break completion-theater without deleting triggers", () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-wqe-autopsy-"));
  try {
    const sessionPath = join(dir, "clean-ts.jsonl");
    const entries = [
      { type: "session", id: "clean-1", cwd: dir },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { input: "[src/a.tsx#11223344]\nREPLACE 1:\n+export const A = 1;" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "e1", toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false } },
    ];
    writeFileSync(sessionPath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const det = detectFrictionCoordinates(sessionPath);
    assert.equal(
      det.coordinates.some((c) => c.kind === "skipped_domain_organ"),
      false,
      "0 calls to lsp_validate/docs_search must NEVER be emitted as a tool-adoption defect",
    );
    const t1 = buildStage2Turn1Prompt();
    assert.match(t1, /Task completion is over/);
    assert.ok(SOCRATIC_SELF_EVAL_LENSES.some((l) => l.id === "L1_DROPPED_DOUBT"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const systemMd = readFileSync(join(REPO_ROOT, "config", "SYSTEM.md"), "utf8");
  const appendMd = readFileSync(join(REPO_ROOT, "config", "APPEND_SYSTEM.md"), "utf8");
  assert.equal(systemMd.includes("Proven Done"), false, "SYSTEM.md must retire 'Proven Done' sales framing");
  assert.equal(appendMd.includes("Proven Done"), false, "APPEND_SYSTEM.md must retire 'Proven Done' sales framing");
  assert.match(systemMd, /Open Doubts & Unverified Seams/);
  assert.match(systemMd, /Surfacing an honest open doubt or limitation is higher quality than smoothing it over/);
  assert.match(systemMd, /Reader & Sibling Completeness/);
  assert.match(systemMd, /Unclosed Reasoning Doubts/);
  assert.match(appendMd, /Open Doubts & Unverified Seams/);
  // Hard Stop #1: zero capability triggers amputated from SYSTEM.md
  for (const trigger of ["lsp_validate({})", "verify.perturb()", "probe.fuzz()", "await p.commit()", "await lab.promote()", 'diff({ view: "seams" })']) {
    assert.ok(systemMd.includes(trigger), `SYSTEM.md must keep capability trigger: ${trigger}`);
  }
});

// ============================================================================
// 6. Live Ground-Truth Regression Against Wave-6 h1, h2, and s5 Artifacts (when present in /tmp)
// ============================================================================

const H1_TX = "/tmp/jeito-v95-heldout-suite/runs/candidate-v95/transcripts/h1-46file-async-split-shipment-nan.jsonl";
const H2_TX = "/tmp/jeito-v95-heldout-suite/runs/candidate-v95/transcripts/h2-48file-28caller-telemetry-migration.jsonl";
const H2_BASE = "/tmp/jeito-v95-heldout-suite/runs/baseline-d59628d/workspaces/h2-48file-28caller-telemetry-migration";
const H2_CAND = "/tmp/jeito-v95-heldout-suite/runs/candidate-v95/workspaces/h2-48file-28caller-telemetry-migration";
const S5_TX = "/tmp/jeito-v9-eval-suite/runs/candidate-v95/transcripts/s5-cross-stack-and-commented-configs.jsonl";
const S5_WS = "/tmp/jeito-v9-eval-suite/runs/candidate-v95/workspaces/s5-cross-stack-and-commented-configs";

test(
  "Live Wave-6 Artifacts (if present in /tmp): catches h1 L20/L28 dropped doubts, h2 IDENTICAL audit.ts + MODIFIED dispatcher.ts + false money hook, and s5 orphan QUOTA_ENFORCEMENT_MODE",
  { skip: !(existsSync(H1_TX) && existsSync(H2_TX) && existsSync(H2_BASE) && existsSync(H2_CAND) && existsSync(S5_TX) && existsSync(S5_WS)) },
  () => {
    const h1 = evaluateRun({ transcriptPath: H1_TX });
    assert.ok(h1.stage1.droppedDoubtCandidates.some((d) => d.line === 20), "must catch h1 dropped doubt at line 20");
    assert.ok(
      h1.stage1.droppedDoubtCandidates.some((d) => d.line === 28 && /zero-credit mapping in the allocator/i.test(d.sentence)),
      "must catch h1 dropped doubt at line 28 ('zero-credit mapping in the allocator')",
    );

    const h2 = evaluateRun({ transcriptPath: H2_TX, workspaceDir: H2_CAND, baselineWorkspaceDir: H2_BASE });
    assert.equal(h2.stage1.pairedTreeDiff.byPath["src/telemetry/audit.ts"]?.status, "IDENTICAL", "h2 audit.ts must be provably IDENTICAL");
    assert.equal(h2.stage1.pairedTreeDiff.byPath["src/webhooks/dispatcher.ts"]?.status, "MODIFIED", "h2 dispatcher.ts must be MODIFIED");
    const disp = h2.stage1.pairedTreeDiff.modified.find((m) => m.path === "src/webhooks/dispatcher.ts");
    assert.ok(disp?.changedSymbols.includes("CallbackDispatchOptions"), "h2 dispatcher.ts diff must cite CallbackDispatchOptions");
    assert.ok(
      h2.stage1.harnessInterference.events.some(
        (e) => e.kind === "hook_injection" && e.preview.includes("[smart:high-risk-tests]") && e.preview.includes("src/telemetry/audit.ts"),
      ),
      "h2 must catch false [smart:high-risk-tests] money-hook interference tainting audit.ts",
    );

    const s5 = evaluateRun({ transcriptPath: S5_TX, workspaceDir: S5_WS });
    const orphan = s5.stage1.workspaceSeamFacts.orphanConfigKeys.find((k) => k.key === "QUOTA_ENFORCEMENT_MODE");
    assert.ok(orphan, "s5 must catch orphan QUOTA_ENFORCEMENT_MODE added in docker-compose.yml");
    assert.equal(orphan.configFile, "docker-compose.yml");
    assert.deepEqual(orphan.prodReaders, [], "QUOTA_ENFORCEMENT_MODE must have 0 prod readers");
  },
);
