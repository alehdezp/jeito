import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  analyzeSessionBuffer,
  classifyTurnNeedHeuristic,
  extractJeitoRev,
  formatCohortReport,
  isDegenerateEmptyReturn,
  scanSessions,
} from "../scripts/eval/jeito-pulse.mjs";
import {
  buildInterviewPiArgs,
  sliceTranscriptToTurn,
  writeInterviewStopperExtension,
} from "../scripts/eval/freeze-frame-interview.mjs";
import {
  classifyActionOutcome,
  formatABReport,
  runFrozenPrefixAB,
  slicePrefixBeforeTurn,
} from "../scripts/eval/l1-frozen-prefix-ab.mjs";
import { parseSessionJsonl } from "../scripts/eval/prefix-replay-oracle.mjs";

// ---------------------------------------------------------------------------
// Synthetic Pi `.jsonl` Fixture Builder
// ---------------------------------------------------------------------------

function buildSyntheticSession({
  id = "sess-1",
  cwd = "/Users/dev/.t3/worktrees/example-webapp/t3-abc",
  timestamp = "2026-11-29T10:00:00.000Z",
  jeitoRev = "8EEAD9EE",
  provider = "custom-gateway",
  model = "gemini-4-neon",
  turns = [],
}) {
  const lines = [];
  let prevId = null;
  let seq = 0;
  const nextId = prefix => `${prefix}-${++seq}`;

  lines.push(JSON.stringify({ type: "session", version: 3, id, timestamp, cwd }));

  const mcId = nextId("mc");
  lines.push(
    JSON.stringify({
      type: "model_change",
      id: mcId,
      parentId: prevId,
      timestamp,
      provider,
      modelId: model,
    }),
  );
  prevId = mcId;

  if (jeitoRev) {
    const sysId = nextId("sys");
    lines.push(
      JSON.stringify({
        type: "message",
        id: sysId,
        parentId: prevId,
        timestamp,
        message: {
          role: "system",
          content: "",
          sections: {
            preamble: ".",
            addendum: `<addendum>\n---\nupdated: "2026-11-29"\njeito_rev: "${jeitoRev}"\n---\nBody\n</addendum>`,
          },
        },
      }),
    );
    prevId = sysId;
  }

  for (const step of turns) {
    if (step.user) {
      const uId = nextId("usr");
      lines.push(
        JSON.stringify({
          type: "message",
          id: uId,
          parentId: prevId,
          timestamp,
          message: { role: "user", content: [{ type: "text", text: step.user }] },
        }),
      );
      prevId = uId;
    }

    if (step.assistant) {
      const aId = nextId("asst");
      const content = [];
      if (step.assistant.thinking) {
        content.push({ type: "thinking", thinking: step.assistant.thinking });
      }
      if (step.assistant.text) {
        content.push({ type: "text", text: step.assistant.text });
      }
      const callIds = [];
      for (const tc of step.assistant.toolCalls ?? []) {
        const cid = tc.id ?? nextId("call");
        callIds.push({ id: cid, name: tc.name, result: tc.result, isError: Boolean(tc.isError) });
        content.push({
          type: "toolCall",
          id: cid,
          name: tc.name,
          arguments: tc.arguments ?? {},
        });
      }

      lines.push(
        JSON.stringify({
          type: "message",
          id: aId,
          parentId: prevId,
          timestamp,
          message: {
            role: "assistant",
            provider: step.assistant.provider ?? provider,
            model: step.assistant.model ?? model,
            content,
          },
        }),
      );
      prevId = aId;

      for (const tr of callIds) {
        const trId = nextId("tr");
        const resultContent =
          tr.result === null
            ? []
            : [{ type: "text", text: String(tr.result ?? "") }];
        lines.push(
          JSON.stringify({
            type: "message",
            id: trId,
            parentId: prevId,
            timestamp,
            message: {
              role: "toolResult",
              toolCallId: tr.id,
              toolName: tr.name,
              isError: tr.isError,
              content: resultContent,
            },
          }),
        );
        prevId = trId;
      }
    }
  }

  return lines.join("\n") + "\n";
}

describe("jeito-pulse.mjs — 6 Outcome & Canary Metrics", () => {
  let tmpRoot;

  before(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "jeito-pulse-test-"));
  });

  after(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("extracts jeito_rev from both raw and JSON-escaped addendum strings", () => {
    assert.equal(extractJeitoRev('jeito_rev: "8EEAD9EE"'), "8EEAD9EE");
    assert.equal(extractJeitoRev('updated: \\"2026-11-29\\"\\njeito_rev: \\"B11C34A4\\"\\n---'), "B11C34A4");
    assert.equal(extractJeitoRev("no rev here"), null);
  });

  it("extracts jeito_rev from a Pi 1.6.0-shaped system entry where the addendum sits ~10 KB past the line head", () => {
    // Real Pi 1.6.0 session (candidate_5a52d388.jsonl): the system line is ~85 KB and
    // `jeito_rev: \"F127D4B9\"` lives at byte ~10,098 inside sections.addendum — far past
    // any fixed head window. Reproduce that shape with a large preamble.
    const bigPreamble = "You are a coding assistant running inside pi. ".repeat(300);
    const systemLine = JSON.stringify({
      type: "message",
      id: "sys-1",
      parentId: null,
      timestamp: "2026-11-30T04:33:22.119Z",
      message: {
        role: "system",
        content: "",
        sections: {
          preamble: bigPreamble,
          addendum: `<addendum>\n---\nupdated: "2026-11-30"\njeito_rev: "F127D4B9"\n---\nBody\n</addendum>`,
        },
      },
    });
    const jsonl = [
      JSON.stringify({ type: "session", version: 3, id: "pi160-sess", timestamp: "2026-11-30T04:33:21.208Z", cwd: "/private/tmp/eval/work-arm-b" }),
      JSON.stringify({ type: "model_change", id: "mc-1", parentId: null, timestamp: "2026-11-30T04:33:22.079Z", provider: "opencode-go", modelId: "glm-5.3" }),
      systemLine,
    ].join("\n") + "\n";
    const report = analyzeSessionBuffer(Buffer.from(jsonl, "utf8"), { path: "pi160.jsonl", sessionId: "pi160-sess" });
    assert.equal(report.jeitoRev, "F127D4B9");
    assert.equal(report.model, "opencode-go/glm-5.3");
  });

  it("skips earlier prose mentions of jeito_rev in a system entry to find the addendum frontmatter revision", () => {
    const systemLine = JSON.stringify({
      type: "message",
      id: "sys-multi",
      parentId: null,
      timestamp: "2026-11-30T05:00:00.000Z",
      message: {
        role: "system",
        content: "",
        sections: {
          preamble: "Notes: always stratify telemetry by (jeito_rev, model, project) and verify jeito_rev headers before shipping.",
          addendum: `<addendum>\n---\nupdated: "2026-11-30"\njeito_rev: "C0FFEE12"\n---\nBody\n</addendum>`,
        },
      },
    });
    const jsonl = [
      JSON.stringify({ type: "session", version: 3, id: "multi-rev-sess", timestamp: "2026-11-30T05:00:00.000Z", cwd: "/tmp/repo" }),
      systemLine,
    ].join("\n") + "\n";
    const report = analyzeSessionBuffer(Buffer.from(jsonl, "utf8"), { path: "multi-rev.jsonl", sessionId: "multi-rev-sess" });
    assert.equal(report.jeitoRev, "C0FFEE12");
  });

  it("Canary 1: detects empty/degenerate returns in codemode(node/python3) & grep without false positives", () => {
    assert.equal(isDegenerateEmptyReturn("codemode", { interpreter: "node" }, "", false), true);
    assert.equal(isDegenerateEmptyReturn("codemode", { interpreter: "node" }, "bash | \n", false), true);
    assert.equal(isDegenerateEmptyReturn("codemode", { interpreter: "python3" }, "[]", false), true);
    assert.equal(
      isDegenerateEmptyReturn(
        "codemode",
        { interpreter: "quickjs" },
        "Script completed\nWall time 0.1 seconds\nOutput:\n\n",
        false,
      ),
      true,
    );
    assert.equal(isDegenerateEmptyReturn("grep", {}, "", false), true);
    // Negative controls: real output, normal 0-match grep header, or flagged errors
    assert.equal(isDegenerateEmptyReturn("codemode", { interpreter: "node" }, "bash | {\"ok\":true}", false), false);
    assert.equal(isDegenerateEmptyReturn("grep", {}, "# Search: \"foo\"\nCoverage: complete · 0 occurrences", false), false);
    assert.equal(isDegenerateEmptyReturn("grep", {}, "", true), false);

    const jsonl = buildSyntheticSession({
      id: "canary1-sess",
      turns: [
        {
          user: "Run node and python scripts",
          assistant: {
            text: "Running node codemode probe",
            toolCalls: [
              { name: "codemode", arguments: { interpreter: "node", code: "return 1" }, result: "" },
              { name: "codemode", arguments: { interpreter: "python3", code: "print([])" }, result: "[]" },
              { name: "codemode", arguments: { interpreter: "node", code: "return 'ok'" }, result: "bash | ok\n" },
              { name: "grep", arguments: { pattern: "Foo" }, result: "" },
            ],
          },
        },
      ],
    });

    const sessDir = join(tmpRoot, "c1");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(sessDir, "2026-11-29T10-00-00-000Z_c1.jsonl"), jsonl);

    return scanSessions({ sessionsDir: sessDir, disableWorkers: true }).then(report => {
      assert.equal(report.totals.canary1.totalWatchedCalls, 4);
      assert.equal(report.totals.canary1.emptyReturnCount, 3);
      assert.equal(report.totals.canary1.codemodeNativeCalls, 3);
      assert.equal(report.totals.canary1.codemodeNativeEmptyReturns, 2);
      assert.equal(report.totals.canary1.emptyReturnsByTool["codemode:node"], 1);
      assert.equal(report.totals.canary1.emptyReturnsByTool["codemode:python3"], 1);
      assert.equal(report.totals.canary1.emptyReturnsByTool.grep, 1);
      assert.ok(
        report.alerts.some(a => a.code === "CANARY_EMPTY_RETURN"),
        "expected CANARY_EMPTY_RETURN alert to fire",
      );
    });
  });

  it("Canary 2: tracks first-try edit land rate (overall + .tsx), 5-turn same-region re-edit thrash, and withheld syntax diagnostic hard-0 invariant", async () => {
    const jsonl = buildSyntheticSession({
      id: "canary2-sess",
      turns: [
        {
          user: "Update TripsHomePage.tsx and utils.ts",
          assistant: {
            text: "Editing TripsHomePage.tsx",
            toolCalls: [
              {
                name: "edit",
                arguments: {
                  input: "[frontend/src/TripsHomePage.tsx#AAAA1111]\nREPLACE 100..112:\n+<div>broken",
                },
                isError: true,
                result:
                  "failed frontend/src/TripsHomePage.tsx: edit; syntax_regression_refused (2 newly introduced grammar problem(s))\nSupplemental detail withheld: text budget.",
              },
            ],
          },
        },
        {
          assistant: {
            text: "Retrying TripsHomePage.tsx fix",
            toolCalls: [
              {
                name: "edit",
                arguments: {
                  input: "[frontend/src/TripsHomePage.tsx#AAAA1111]\nREPLACE 100..112:\n+<div>fixed</div>",
                },
                result: "[frontend/src/TripsHomePage.tsx#AAAA1111] → [frontend/src/TripsHomePage.tsx#BBBB2222]",
              },
            ],
          },
        },
        {
          assistant: {
            text: "Re-editing same JSX lines within 5 turns",
            toolCalls: [
              {
                name: "edit",
                arguments: {
                  input: "[frontend/src/TripsHomePage.tsx#BBBB2222]\nREPLACE 105..110:\n+<div>refined</div>",
                },
                result: "[frontend/src/TripsHomePage.tsx#BBBB2222] → [frontend/src/TripsHomePage.tsx#CCCC3333]",
              },
            ],
          },
        },
        {
          assistant: {
            text: "Clean first-try edit on utils.ts",
            toolCalls: [
              {
                name: "edit",
                arguments: {
                  input: "[frontend/src/utils.ts#DDDD4444]\nREPLACE 10..12:\n+export const x = 1;",
                },
                result: "[frontend/src/utils.ts#DDDD4444] → [frontend/src/utils.ts#EEEE5555]",
              },
            ],
          },
        },
      ],
    });

    const sessDir = join(tmpRoot, "c2");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(sessDir, "2026-11-29T11-00-00-000Z_c2.jsonl"), jsonl);

    const report = await scanSessions({ sessionsDir: sessDir, disableWorkers: true });
    const c2 = report.totals.canary2;

    assert.equal(c2.totalEditCalls, 4);
    assert.equal(c2.totalEditLanded, 3);
    // Turn 1 (.tsx fail, 1st try), Turn 2 (.tsx retry — NOT 1st try), Turn 3 (.tsx fresh 1st try after success), Turn 4 (.ts 1st try)
    assert.equal(c2.firstTryEditAttempts, 3);
    assert.equal(c2.firstTryEditLanded, 2);
    assert.equal(c2.tsxFirstTryEditAttempts, 2);
    assert.equal(c2.tsxFirstTryEditLanded, 1);
    assert.equal(c2.tsxFirstTryEditLandRate, 0.5);
    assert.ok(c2.sameRegionReEditWithin5Turns >= 1, "expected 5-turn same-region re-edit to be detected");
    assert.ok(c2.tsxSameRegionReEditWithin5Turns >= 1, "expected .tsx same-region re-edit to be detected");
    assert.equal(c2.withheldSyntaxDiagnosticCount, 1);
    assert.ok(
      report.alerts.some(a => a.code === "CANARY_WITHHELD_SYNTAX_DIAGNOSTIC" && a.severity === "CRITICAL"),
      "expected CRITICAL CANARY_WITHHELD_SYNTAX_DIAGNOSTIC alert",
    );
  });

  it("Canary 3: extracts causal T_jeito -> T_bash_escape pairs within <=2 turns and writes --out-friction JSONL", async () => {
    const jsonl = buildSyntheticSession({
      id: "canary3-sess",
      turns: [
        {
          user: "Find TagInput component",
          assistant: {
            text: "Searching for TagInput",
            toolCalls: [
              {
                name: "grep",
                arguments: { pattern: "TagInput", paths: ["frontend/src/TagInput.tsx"] },
                isError: true,
                result: "grep timed out after 10s",
              },
            ],
          },
        },
        {
          assistant: {
            text: "Falling back to bash rg",
            toolCalls: [
              {
                name: "bash",
                arguments: { command: "rg TagInput frontend/src/TagInput.tsx" },
                result: "frontend/src/TagInput.tsx:12:export function TagInput()",
              },
            ],
          },
        },
        {
          assistant: {
            text: "Running unrelated tests (must NOT count as escape)",
            toolCalls: [
              {
                name: "bash",
                arguments: { command: "npm test" },
                result: "ok",
              },
            ],
          },
        },
        // Turn 4: another grep failure, then 3 turns gap -> bash rg at Turn 7 must NOT match (>2 turns)
        {
          assistant: {
            text: "Searching for LateSymbol",
            toolCalls: [
              {
                name: "grep",
                arguments: { pattern: "LateSymbol" },
                result: "0 occurrences",
              },
            ],
          },
        },
        { assistant: { text: "Thinking step 1", toolCalls: [{ name: "ls", arguments: { path: "." }, result: "ok" }] } },
        { assistant: { text: "Thinking step 2", toolCalls: [{ name: "ls", arguments: { path: "." }, result: "ok" }] } },
        {
          assistant: {
            text: "Late rg 3 turns later (>2 turns window)",
            toolCalls: [
              {
                name: "bash",
                arguments: { command: "rg LateSymbol src/" },
                result: "match",
              },
            ],
          },
        },
      ],
    });

    const sessDir = join(tmpRoot, "c3");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(sessDir, "2026-11-29T12-00-00-000Z_c3.jsonl"), jsonl);
    const outFriction = join(tmpRoot, "auto-friction-queue.jsonl");

    const report = await scanSessions({
      sessionsDir: sessDir,
      outFriction,
      disableWorkers: true,
    });

    assert.equal(report.totals.canary3.escapePairCount, 1);
    assert.equal(report.frictionPairs.length, 1);
    assert.equal(report.frictionPairs[0].jeitoTool, "grep");
    assert.equal(report.frictionPairs[0].turnDelta, 1);
    assert.ok(report.frictionPairs[0].matchedTokens.includes("taginput"));

    const writtenLines = readFileSync(outFriction, "utf8").trim().split("\n");
    assert.equal(writtenLines.length, 1);
    const parsedPair = JSON.parse(writtenLines[0]);
    assert.equal(parsedPair.jeitoTool, "grep");
    assert.equal(parsedPair.jeitoRev, "8EEAD9EE");
  });

  it("Canary 4: computes read not-found vs [FUZZY-RESOLVED] recovery rate and cross-worktree cd share", async () => {
    const jsonl = buildSyntheticSession({
      id: "canary4-sess",
      cwd: "/Users/dev/.t3/worktrees/example-webapp/t3-main",
      turns: [
        {
          user: "Inspect design system files and check sibling worktree",
          assistant: {
            text: "Reading files",
            toolCalls: [
              { name: "read", arguments: { path: "missing-1.tsx" }, result: "Read refused: file not found: missing-1.tsx" },
              { name: "read", arguments: { path: "missing-2.tsx" }, result: "Read refused: file not found: missing-2.tsx" },
              { name: "read", arguments: { path: "toast.tsx" }, result: "[FUZZY-RESOLVED] frontend/src/toast-manager.tsx\n1:export {}" },
              { name: "read", arguments: { path: "badge.tsx" }, result: "[FUZZY-RESOLVED] frontend/src/badge-pill.tsx\n1:export {}" },
              { name: "read", arguments: { path: "chip.tsx" }, result: "[FUZZY-RESOLVED] frontend/src/chip.tsx\n1:export {}" },
              { name: "bash", arguments: { command: "cd /Users/dev/.t3/worktrees/example-webapp/t3-sibling && git status" }, result: "clean" },
              { name: "bash", arguments: { command: "cd /tmp/tr-board-s1 && npm test" }, result: "pass" },
              { name: "bash", arguments: { command: "npm --prefix frontend run typecheck" }, result: "ok" },
              { name: "bash", arguments: { command: "cd /Users/dev/.t3/worktrees/example-webapp/t3-main/frontend && vitest" }, result: "ok" },
            ],
          },
        },
      ],
    });

    const report = analyzeSessionBuffer(Buffer.from(jsonl, "utf8"), { path: "c4.jsonl" });
    assert.equal(report.canary4.readNotFoundCount, 2);
    assert.equal(report.canary4.readFuzzyRecoveredCount, 3);
    // 2 cross-worktree cd (t3-sibling & /tmp/tr-board-s1); t3-main/frontend is inside cwd so NOT cross-worktree
    assert.equal(report.canary4.bashTotalCalls, 4);
    assert.equal(report.canary4.bashCrossWorktreeCdCalls, 2);

    const sessDir = join(tmpRoot, "c4");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(sessDir, "2026-11-29T13-00-00-000Z_c4.jsonl"), jsonl);
    const full = await scanSessions({ sessionsDir: sessDir, disableWorkers: true });
    assert.equal(full.totals.canary4.readRecoveryRate, 0.6);
    assert.equal(full.totals.canary4.crossWorktreeCdShare, 0.5);
  });

  it("Canary 5: detects >=3 consecutive jobs(wait: 0) zero-delta spin-polls and ignores productive/short polls", async () => {
    const jsonl = buildSyntheticSession({
      id: "canary5-sess",
      turns: [
        // 4 consecutive zero-delta polls on job-1 -> MUST trigger 1 episode (streakLength 4)
        {
          user: "Run long build",
          assistant: {
            toolCalls: [{ name: "jobs", arguments: { id: "job-1", wait: 0 }, result: "job-1 [running] 2s — bash\n\n(no output)" }],
          },
        },
        {
          assistant: {
            toolCalls: [{ name: "jobs", arguments: { id: "job-1", wait: 0 }, result: "job-1 [running] 5s — bash\n\n(no output)" }],
          },
        },
        {
          assistant: {
            toolCalls: [{ name: "jobs", arguments: { id: "job-1", wait: 0 }, result: "job-1 [running] 9s — bash\n\n(no output)" }],
          },
        },
        {
          assistant: {
            toolCalls: [{ name: "jobs", arguments: { id: "job-1", wait: 0 }, result: "job-1 [running] 14s — bash\n\n(no output)" }],
          },
        },
        {
          assistant: {
            toolCalls: [{ name: "jobs", arguments: { id: "job-1", wait: 30 }, result: "job-1 [completed] 20s — bash\n\nDone!" }],
          },
        },
        // Negative control: 2 polls on job-2 with real output delta -> MUST NOT trigger
        {
          assistant: {
            toolCalls: [{ name: "jobs", arguments: { id: "job-2", wait: 0 }, result: "job-2 [running] 1s — bash\n\nstep 1" }],
          },
        },
        {
          assistant: {
            toolCalls: [{ name: "jobs", arguments: { id: "job-2", wait: 0 }, result: "job-2 [running] 3s — bash\n\nstep 2" }],
          },
        },
        {
          assistant: {
            toolCalls: [{ name: "jobs", arguments: { id: "job-2", wait: 0 }, result: "job-2 [running] 5s — bash\n\nstep 3" }],
          },
        },
      ],
    });

    const sessDir = join(tmpRoot, "c5");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(sessDir, "2026-11-29T14-00-00-000Z_c5.jsonl"), jsonl);

    const report = await scanSessions({ sessionsDir: sessDir, disableWorkers: true });
    assert.equal(report.totals.canary5.spinPollEpisodeCount, 1);
    assert.equal(report.totals.canary5.spinPollTotalCalls, 4);
    assert.equal(report.spinPollEpisodes[0].jobId, "job-1");
    assert.equal(report.spinPollEpisodes[0].streakLength, 4);
    assert.equal(report.spinPollEpisodes[0].waitZeroCount, 4);
    assert.ok(report.alerts.some(a => a.code === "CANARY_JOBS_SPIN_POLL"));
  });

  it("stratifies by (jeito_rev, model, project) and classifies all 7 information needs (+ custom s1 hook)", async () => {
    // Direct unit check on all 7 need classes
    assert.equal(classifyTurnNeedHeuristic("Let's locate where AuthService is defined"), "locate_owner");
    assert.equal(classifyTurnNeedHeuristic("Check all callers and downstream importers of renderCard"), "trace_callers_or_deps");
    assert.equal(classifyTurnNeedHeuristic("Read lines 40..90 to understand the retry loop"), "read_logic");
    assert.equal(classifyTurnNeedHeuristic("Check the governing ADR and AGENTS.md policy doc"), "check_doc_or_adr");
    assert.equal(classifyTurnNeedHeuristic("Fetch the official OpenAPI RFC spec online via web_search"), "external_spec");
    assert.equal(classifyTurnNeedHeuristic("Apply the fix and refactor the edit handler"), "mutate_code");
    assert.equal(classifyTurnNeedHeuristic("Run vitest test suite and typecheck to verify"), "run_tests_or_qa");

    const sessDir = join(tmpRoot, "strat");
    mkdirSync(sessDir, { recursive: true });

    const sA = buildSyntheticSession({
      id: "strat-a",
      cwd: "/Users/dev/.t3/worktrees/example-webapp/t3-1",
      jeitoRev: "8EEAD9EE",
      provider: "custom-gateway",
      model: "gemini-4-neon",
      turns: [
        {
          user: "Find auth owner and check callers",
          assistant: {
            text: "Let's locate where AuthService is defined",
            toolCalls: [{ name: "bash", arguments: { command: "rg AuthService src/" }, result: "src/auth.ts:1" }],
          },
        },
        {
          assistant: {
            text: "Check all callers of AuthService",
            toolCalls: [{ name: "refs", arguments: { target: "src/auth.ts:AuthService" }, result: "callers: 3" }],
          },
        },
      ],
    });
    const sB = buildSyntheticSession({
      id: "strat-b",
      cwd: "/Users/dev/.herdr/worktrees/apadron-pi/feat-x",
      jeitoRev: "A9601F04",
      provider: "opencode-go",
      model: "hungerg-free",
      turns: [
        {
          user: "Verify tests",
          assistant: {
            text: "Run vitest to verify",
            toolCalls: [{ name: "bash", arguments: { command: "npm test" }, result: "ok" }],
          },
        },
      ],
    });

    writeFileSync(join(sessDir, "2026-11-29T15-00-00-000Z_strat-a.jsonl"), sA);
    writeFileSync(join(sessDir, "2026-11-29T16-00-00-000Z_strat-b.jsonl"), sB);

    const report = await scanSessions({
      sessionsDir: sessDir,
      classifyNeeds: true,
      disableWorkers: true,
    });

    assert.equal(report.cohorts.length, 2);
    const revs = new Set(report.cohorts.map(c => c.jeitoRev));
    assert.deepEqual(revs, new Set(["8EEAD9EE", "A9601F04"]));
    assert.equal(report.needFit.classifierMode, "heuristic");
    assert.equal(report.needFit.matrix.locate_owner.bash, 1);
    assert.equal(report.needFit.matrix.trace_callers_or_deps.jeito, 1);
    assert.equal(report.needFit.matrix.run_tests_or_qa.bash, 1);

    // Verify optional async S1 hook override
    const s1Report = await scanSessions({
      sessionsDir: sessDir,
      withS1Needs: true,
      disableWorkers: true,
      s1Classifier: async () => "external_spec",
    });
    assert.equal(s1Report.needFit.classifierMode, "s1");
    assert.equal(s1Report.needFit.matrix.external_spec.totalTurns, 3);

    // Verify human formatter runs cleanly
    const formatted = formatCohortReport(report);
    assert.match(formatted, /COHORTS/);
    assert.match(formatted, /8EEAD9EE/);
    assert.match(formatted, /A9601F04/);
    assert.match(formatted, /NEED-NORMALIZED TOOL FIT/);
  });
});

describe("l1-frozen-prefix-ab.mjs — Layer-1 Frozen-Prefix Forking & Addendum A/B", () => {
  let tmpRoot;

  before(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "jeito-l1-ab-test-"));
  });

  after(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("forks 1..(T-1) strictly before inflection turn T with valid lineage and swaps <addendum>", () => {
    const jsonl = buildSyntheticSession({
      id: "l1-sess",
      jeitoRev: "8EEAD9EE",
      turns: [
        {
          user: "Fix the JSX error in TripsHomePage.tsx",
          assistant: {
            text: "Reading TripsHomePage.tsx",
            toolCalls: [{ name: "read", arguments: { path: "TripsHomePage.tsx" }, result: "1:export function TripsHomePage() {}" }],
          },
        },
        {
          assistant: {
            text: "Editing TripsHomePage.tsx",
            toolCalls: [
              {
                name: "edit",
                arguments: { input: "[TripsHomePage.tsx#AAAA1111]\nREPLACE 1:\n+<div>bad" },
                isError: true,
                result: "syntax_regression_refused",
              },
            ],
          },
        },
        {
          assistant: {
            text: "Escaping to bash sed",
            toolCalls: [{ name: "bash", arguments: { command: "sed -i '' 's/a/b/' TripsHomePage.tsx" }, result: "ok" }],
          },
        },
      ],
    });

    const entries = parseSessionJsonl(jsonl);
    const candidateAddendum = '---\nupdated: "2026-11-30"\njeito_rev: "A9601F04"\n---\nCandidate guidance';

    // Cold-start Turn 1 fork
    const t1 = slicePrefixBeforeTurn(entries, 1, { addendumContent: candidateAddendum });
    assert.equal(t1.lineageVerified, true);
    assert.equal(t1.promptSource, "historical_user_turn");
    assert.equal(t1.promptText, "Fix the JSX error in TripsHomePage.tsx");
    assert.equal(t1.originalJeitoRev, "8EEAD9EE");
    assert.equal(t1.swappedAddendumRev, "A9601F04");
    assert.equal(t1.systemEntriesSwapped, 1);
    assert.deepEqual(t1.historicalAction.toolNames, ["read"]);
    assert.match(t1.jsonl, /jeito_rev: \\"A9601F04\\"/);

    // Post-edit-refusal Turn 3 fork (strictly BEFORE bash sed escape)
    const t3 = slicePrefixBeforeTurn(entries, 3, { addendumContent: candidateAddendum });
    assert.equal(t3.lineageVerified, true);
    assert.equal(t3.promptSource, "continue_prompt");
    assert.deepEqual(t3.historicalAction.toolNames, ["bash"]);
    assert.doesNotMatch(t3.jsonl, /sed -i/);
    assert.match(t3.jsonl, /syntax_regression_refused/);
    assert.equal(t3.swappedAddendumRev, "A9601F04");
  });

  it("runs paired A/B --cases dry-run end-to-end and scores action rubrics", async () => {
    const sessPath = join(tmpRoot, "hist.jsonl");
    writeFileSync(
      sessPath,
      buildSyntheticSession({
        id: "ab-case-1",
        jeitoRev: "8EEAD9EE",
        turns: [
          {
            user: "Locate TagInput",
            assistant: {
              toolCalls: [{ name: "bash", arguments: { command: "rg TagInput src/" }, result: "src/TagInput.tsx:1" }],
            },
          },
        ],
      }),
    );

    const armA = join(tmpRoot, "arm-a.md");
    const armB = join(tmpRoot, "arm-b.md");
    writeFileSync(armA, '---\njeito_rev: "8EEAD9EE"\n---\nBaseline\n');
    writeFileSync(armB, '---\njeito_rev: "A9601F04"\n---\nCandidate\n');

    const casesFile = join(tmpRoot, "cases.json");
    writeFileSync(
      casesFile,
      JSON.stringify({
        cases: [
          {
            id: "cold-start-locate",
            session: sessPath,
            turn: 1,
            expectedTools: ["grep", "codemode"],
            forbiddenTools: ["bash"],
          },
        ],
      }),
    );

    const report = await runFrozenPrefixAB({
      casesPath: casesFile,
      armA,
      armB,
      samples: 2,
      dryRun: true,
    });

    assert.equal(report.caseCount, 1);
    assert.equal(report.samplesPerArm, 2);
    assert.equal(report.cases[0].arms.length, 2);
    assert.equal(report.cases[0].arms[0].samples[0].swappedAddendumRev, "8EEAD9EE");
    assert.equal(report.cases[0].arms[1].samples[0].swappedAddendumRev, "A9601F04");
    assert.equal(report.cases[0].historicalScore.hasBashEscape, true);
    assert.equal(report.cases[0].historicalScore.rubricPass, false);

    const goodScore = classifyActionOutcome(
      [{ name: "grep", arguments: { pattern: "TagInput" } }],
      { expectedTools: ["grep"], forbiddenTools: ["bash"] },
    );
    assert.equal(goodScore.hasJeitoTool, true);
    assert.equal(goodScore.hasBashEscape, false);
    assert.equal(goodScore.rubricPass, true);

    const text = formatABReport(report);
    assert.match(text, /\[DRY-RUN\]/);
    assert.match(text, /arm_a_baseline/);
    assert.match(text, /arm_b_candidate/);
  });
});

describe("freeze-frame-interview.mjs — jeito schemas stay visible behind a read-only stopper", () => {
  it("builds Pi args that keep --no-extensions yet re-load codeweave+shell and always end with the stopper", () => {
    const stopperDir = mkdtempSync(join(tmpdir(), "ff-stopper-"));
    try {
      const stopperPath = writeInterviewStopperExtension(stopperDir);
      const stopperCode = readFileSync(stopperPath, "utf8");
      assert.match(stopperCode, /pi\.on\("tool_call"/);
      assert.match(stopperCode, /block:\s*true/);

      const args = buildInterviewPiArgs({
        forkedSession: "/tmp/frozen.jsonl",
        question: "Why did you pick that path?",
        model: "opencode-go/glm-5.3",
        stopperExtPath: stopperPath,
      });
      assert.ok(args.includes("--no-extensions"), "unrelated host extensions stay suppressed");
      const noExtIdx = args.indexOf("--no-extensions");
      const extIdxs = args.flatMap((arg, i) => (arg === "-e" ? [i] : []));
      assert.ok(extIdxs.length >= 3, "expected codeweave + shell + stopper -e entries");
      for (const idx of extIdxs) assert.ok(idx > noExtIdx, "explicit -e paths must follow --no-extensions");
      assert.ok(args.some(a => a.endsWith(join("codeweave-pi", "index.ts"))), "codeweave extension must be re-loaded");
      assert.ok(args.some(a => a.endsWith(join("shell", "index.ts"))), "shell extension must be re-loaded");
      assert.ok(args.includes(stopperPath), "the read-only stopper must be loaded");
      assert.equal(args[extIdxs.at(-1) + 1], stopperPath, "stopper registers after the jeito extensions");
      assert.ok(!args.includes("--agent-dir"), "agent dir isolation maps to PI_CODING_AGENT_DIR env, not a Pi flag");
      assert.ok(args.includes("opencode-go/glm-5.3"), "model must be pinned for the interview turn");
    } finally {
      rmSync(stopperDir, { recursive: true, force: true });
    }
  });

  it("slices a transcript to an exact assistant turn including its trailing toolResults", () => {
    const sliceDir = mkdtempSync(join(tmpdir(), "ff-slice-"));
    try {
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-11-30T04:00:00.000Z", cwd: "/tmp/w" }),
        JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-11-30T04:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "go" }] } }),
        JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-30T04:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "grep", arguments: { pattern: "x" } }] } }),
        JSON.stringify({ type: "message", id: "t1", parentId: "a1", timestamp: "2026-11-30T04:00:03.000Z", message: { role: "toolResult", content: [] } }),
        JSON.stringify({ type: "message", id: "a2", parentId: "t1", timestamp: "2026-11-30T04:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }),
      ];
      const tmp = join(sliceDir, "ff-slice.jsonl");
      writeFileSync(tmp, lines.join("\n") + "\n", "utf8");
      const sliced = sliceTranscriptToTurn(tmp, { turn: 1 });
      assert.equal(sliced.assistantTurn, 1, "assistantTurn reports the matched turn when the cut lands");
      assert.equal(sliced.totalLines, 5);
      assert.equal(JSON.parse(sliced.slicedLines.at(-1)).id, "t1", "cut must include the toolResult after assistant turn 1");
      assert.equal(sliced.slicedLines.length, 4);
    } finally {
      rmSync(sliceDir, { recursive: true, force: true });
    }
  });
});
