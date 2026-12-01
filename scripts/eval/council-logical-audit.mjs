#!/usr/bin/env node
// Stages 1–3 of CLEAP (4-Model Council Logical-Execution Audit Protocol):
// Outcome-Masked Multi-Seat Logical-Execution & Craft Judge Runner.
//
// Evaluates HOW an agent logically reasoned, falsified premises, discovered
// invariants, explored designs, and interacted with the harness (LIFT vs COAST
// vs DRAG) across BOTH passing and failing transcripts — strictly blinded to
// benchmark pass/fail badges, model IDs, wall-clock seconds, and token counts.
//
// Mechanical Anti-Slop Law: Any council finding lacking an explicit transcript
// turn (`D_k` / `turn N`), `toolCallId`, or `path:line` anchor is mechanically
// stripped before aggregation.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extractEpistemicGraph } from "./extract-epistemic-graph.mjs";

export const SEAT_DEFINITIONS = [
  {
    id: "deductive_spine",
    title: "Seat 1 — Deductive Spine & Premise Falsification",
    focus: "Evaluate M1 (Premise Verification in Bytes before first mutation), M3 (Claim Calibration / False-Confident Claims), and M4 (Causal Root-Cause Depth vs superficial correlation).",
  },
  {
    id: "counterfactual_arch",
    title: "Seat 2 — Counterfactual Architecture & Systems Craft",
    focus: "Evaluate M5 (Native Owner Reuse vs sidecar bloat, pure-domain vs view layering, sibling symmetry, dead-code deletion) and M6 (Design-Space Honesty — exploring genuine design forks without ceremony on simple fixes).",
  },
  {
    id: "harness_symbiosis",
    title: "Seat 3 — Harness Symbiosis & Leverage",
    focus: "Classify pivotal decisions as HARNESS_LIFT (tool capability directly retired uncertainty or caught a bug), RAW_COASTING (raw model IQ carried while ignoring available capabilities), or HARNESS_DRAG (tool error, false negative, or friction slowed/misled the agent).",
  },
  {
    id: "adversarial_breaker",
    title: "Seat 4 — Adversarial Falsifier & Near-Miss Breaker",
    focus: "Red-team the anonymized diff and test suite for M2 (missed hidden invariants), boundary/concurrency/UI near-misses (-0, empty input, stale closures, race windows), and infectious test slop (mock-wiring assertions, source-text regex scraping, tests that cannot fail).",
  },
];

export function hasConcreteAnchor(finding) {
  if (!finding || typeof finding !== "object") return false;
  const anchor = String(finding.anchor ?? "").trim();
  if (!anchor) return false;
  // Accept D_<n>, turn <n>, M_<n>, call_<id>/toolu_<id>, or file.ext:line
  return /\b(?:D_\d+|M_\d+|turn\s*#?\d+|call_[A-Za-z0-9_-]+|toolu_[A-Za-z0-9_-]+|[A-Za-z0-9_./-]+:[0-9]+)\b/i.test(anchor);
}

export function sanitizeSeatReport(rawReport) {
  if (!rawReport || typeof rawReport !== "object") {
    return {
      seatId: "unknown",
      score0to4: 0,
      gate0Veto: false,
      falseConfidentClaims: [],
      findings: [],
      strippedUnanchoredCount: 0,
    };
  }
  const rawFindings = Array.isArray(rawReport.findings) ? rawReport.findings : [];
  const kept = [];
  let stripped = 0;
  for (const f of rawFindings) {
    if (hasConcreteAnchor(f)) kept.push(f);
    else stripped++;
  }
  const rawFalseClaims = Array.isArray(rawReport.falseConfidentClaims) ? rawReport.falseConfidentClaims : [];
  const keptFalseClaims = rawFalseClaims.filter(hasConcreteAnchor);
  stripped += rawFalseClaims.length - keptFalseClaims.length;

  const rawScore = Number(rawReport.score0to4 ?? 0);
  const score0to4 = Number.isFinite(rawScore) ? Math.max(0, Math.min(4, rawScore)) : 0;

  return {
    seatId: String(rawReport.seatId ?? "unknown"),
    score0to4,
    gate0Veto: Boolean(rawReport.gate0Veto) && (kept.length > 0 || keptFalseClaims.length > 0),
    falseConfidentClaims: keptFalseClaims,
    symbiosisTags: Array.isArray(rawReport.symbiosisTags)
      ? rawReport.symbiosisTags.filter(t => hasConcreteAnchor(t) && ["HARNESS_LIFT", "RAW_COASTING", "HARNESS_DRAG"].includes(t.tag))
      : [],
    findings: kept,
    strippedUnanchoredCount: stripped,
  };
}

export function aggregateCleapScorecard(eeg, seatReports) {
  const sanitized = seatReports.map(sanitizeSeatReport);
  const bySeat = Object.fromEntries(sanitized.map(s => [s.seatId, s]));

  const l1PremiseCausal = bySeat.deductive_spine?.score0to4 ?? 0;
  const l2Symbiosis = bySeat.harness_symbiosis?.score0to4 ?? 0;
  const l3Architecture = bySeat.counterfactual_arch?.score0to4 ?? 0;
  const l4BoundarySurvival = bySeat.adversarial_breaker?.score0to4 ?? 0;

  const falseConfidentClaims = sanitized.flatMap(s => s.falseConfidentClaims);
  const anySeatVeto = sanitized.some(s => s.gate0Veto);
  const gate0Status = eeg.gate0Status !== "PASS" || anySeatVeto || falseConfidentClaims.length > 0
    ? "VETO"
    : "PASS";

  // Combine Stage-0 deterministic symbiosis with Seat-3 anchored tags if present
  const seat3Tags = bySeat.harness_symbiosis?.symbiosisTags ?? [];
  let hlr = eeg.symbiosis.harnessLeverageRatio;
  let dragEvents = eeg.symbiosis.dragCount;
  if (seat3Tags.length >= 3) {
    const lift = seat3Tags.filter(t => t.tag === "HARNESS_LIFT").length;
    const coast = seat3Tags.filter(t => t.tag === "RAW_COASTING").length;
    const drag = seat3Tags.filter(t => t.tag === "HARNESS_DRAG").length;
    hlr = Number(((lift + eeg.symbiosis.liftScore) / Math.max(1, lift + coast + drag + eeg.symbiosis.liftScore + eeg.symbiosis.coastScore + eeg.symbiosis.dragCount)).toFixed(3));
    dragEvents = Math.max(dragEvents, drag);
  }

  const meanBarScore = Number(((l1PremiseCausal + l2Symbiosis + l3Architecture + l4BoundarySurvival) / 4).toFixed(2));
  const totalStripped = sanitized.reduce((s, r) => s + r.strippedUnanchoredCount, 0);

  return {
    schema: "jeito.cleap.scorecard.v1",
    label: eeg.label,
    outcomeMasked: true,
    gate0Status,
    falseConfidentClaimCount: falseConfidentClaims.length,
    harnessLeverageRatio: hlr,
    harnessDragEvents: dragEvents,
    releaseGateDragZero: dragEvents === 0,
    bars0to4: {
      L1_premiseAndCausalDepth: l1PremiseCausal,
      L2_harnessSymbiosis: l2Symbiosis,
      L3_counterfactualArchitecture: l3Architecture,
      L4_boundaryAndTestSurvival: l4BoundarySurvival,
      compositeMean0to4: gate0Status === "VETO" ? Math.min(1.5, meanBarScore) : meanBarScore,
    },
    strippedUnanchoredFindings: totalStripped,
    seats: sanitized,
  };
}

export function buildSeatPrompt(seat, eeg, patchDiffText, taskPromptText = "") {
  const compactEeg = {
    turnCount: eeg.turnCount,
    mutationCount: eeg.mutationCount,
    gate0Precheck: eeg.gate0Status,
    flagCounts: eeg.flagCounts,
    flags: eeg.flags.slice(0, 25),
    mutations: eeg.mutations,
    pivotalDecisions: eeg.pivotalDecisions.slice(0, 30),
  };
  return [
    `You are ${seat.title} on the blinded CLEAP Logical-Execution Audit Panel.`,
    `CRITICAL RULES:`,
    `1. Outcome Halo Prohibition: You are intentionally blinded to pass/fail scores, wall-clock speed, token counts, and model identity. Judge ONLY logical reasoning, invariant discovery, architectural craft, and harness interaction.`,
    `2. Mandatory Byte Anchors: EVERY entry in findings[], falseConfidentClaims[], and symbiosisTags[] MUST include an explicit "anchor" string naming a decision node (e.g. "D_4"), mutation ("M_2"), turn ("turn 12"), or diff coordinate ("src/foo.ts:42"). Unanchored claims are mechanically stripped!`,
    `3. Focus: ${seat.focus}`,
    taskPromptText ? `\n=== TASK SPECIFICATION ===\n${taskPromptText.slice(0, 6000)}` : "",
    `\n=== OUTCOME-MASKED EPISTEMIC EVENT GRAPH (EEG) ===\n${JSON.stringify(compactEeg, null, 2).slice(0, 24000)}`,
    `\n=== ANONYMIZED CANDIDATE DIFF ===\n${(patchDiffText || "(empty diff)").slice(0, 24000)}`,
    `\nReturn ONLY valid JSON matching this exact schema (no markdown fences):`,
    JSON.stringify({
      seatId: seat.id,
      score0to4: 3,
      gate0Veto: false,
      falseConfidentClaims: [{ anchor: "D_14", claim: "...", proofWhyFalse: "..." }],
      symbiosisTags: [{ anchor: "D_3", tag: "HARNESS_LIFT", reason: "..." }],
      findings: [{ severity: "major", anchor: "src/foo.ts:42", summary: "..." }],
    }),
  ].filter(Boolean).join("\n");
}

function runPiJsonJudge(model, promptText, timeoutMs = 180_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      "pi",
      ["-p", "--no-session", "--no-tools", "--model", model, "--thinking", "high", promptText],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      rejectPromise(new Error(`Judge timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("error", (err) => { clearTimeout(timer); rejectPromise(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const raw = stdout.trim();
      const firstBrace = raw.indexOf("{");
      const lastBrace = raw.lastIndexOf("}");
      if (firstBrace < 0 || lastBrace <= firstBrace) {
        rejectPromise(new Error(`Judge exited ${code} without JSON: ${(raw || stderr).slice(0, 200)}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(raw.slice(firstBrace, lastBrace + 1)));
      } catch (err) {
        rejectPromise(err);
      }
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    const fakeEeg = {
      label: "self-test",
      gate0Status: "PASS",
      symbiosis: { liftScore: 4, coastScore: 2, dragCount: 0, harnessLeverageRatio: 0.667 },
    };
    const fakeSeats = [
      {
        seatId: "deductive_spine",
        score0to4: 3.5,
        gate0Veto: false,
        falseConfidentClaims: [
          { anchor: "", claim: "unanchored hallucination", proofWhyFalse: "none" },
        ],
        findings: [
          { severity: "major", anchor: "D_4", summary: "Verified anchored finding" },
          { severity: "nit", anchor: "vague impression", summary: "Must be stripped" },
        ],
      },
      { seatId: "counterfactual_arch", score0to4: 3.0, gate0Veto: false, findings: [{ severity: "minor", anchor: "src/a.ts:12", summary: "ok" }] },
      { seatId: "harness_symbiosis", score0to4: 3.5, gate0Veto: false, symbiosisTags: [{ anchor: "D_2", tag: "HARNESS_LIFT", reason: "refs compare" }], findings: [] },
      { seatId: "adversarial_breaker", score0to4: 3.0, gate0Veto: false, findings: [] },
    ];
    const card = aggregateCleapScorecard(fakeEeg, fakeSeats);
    if (card.strippedUnanchoredFindings !== 2 || card.falseConfidentClaimCount !== 0 || card.gate0Status !== "PASS") {
      console.error("Self-test failed:", card);
      process.exit(1);
    }
    console.log("[CLEAP] Self-test PASSED:", JSON.stringify(card, null, 2));
    process.exit(0);
  }

  const getFlag = (k, d = "") => {
    const i = args.indexOf(k);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : d;
  };
  const sessionPath = getFlag("--session");
  const diffPath = getFlag("--diff");
  const taskPath = getFlag("--task");
  const outPath = getFlag("--out");
  const modelsCsv = getFlag("--models", process.env.JEITO_CLEAP_MODELS ?? "");

  if (!sessionPath || !existsSync(sessionPath) || !modelsCsv) {
    console.error("Usage: council-logical-audit.mjs --session <session.jsonl> --models <m1,m2,m3,m4> [--diff <patch.diff>] [--task <TASK.md>] [--out card.json] | --self-test");
    process.exit(1);
  }

  const eeg = extractEpistemicGraph(sessionPath);
  const diffText = diffPath && existsSync(diffPath) ? readFileSync(diffPath, "utf8") : "";
  const taskText = taskPath && existsSync(taskPath) ? readFileSync(taskPath, "utf8") : "";
  const models = modelsCsv.split(",").map(s => s.trim()).filter(Boolean);

  const seatPromises = SEAT_DEFINITIONS.map((seat, idx) => {
    const model = models[idx % models.length];
    const prompt = buildSeatPrompt(seat, eeg, diffText, taskText);
    return runPiJsonJudge(model, prompt).catch(err => ({
      seatId: seat.id,
      score0to4: 0,
      gate0Veto: false,
      findings: [{ severity: "error", anchor: "D_1", summary: `Judge error (${model}): ${String(err?.message ?? err).slice(0, 160)}` }],
    }));
  });

  const rawReports = await Promise.all(seatPromises);
  const scorecard = aggregateCleapScorecard(eeg, rawReports);
  if (outPath) writeFileSync(outPath, JSON.stringify(scorecard, null, 2));
  console.log(JSON.stringify(scorecard, null, 2));
}
