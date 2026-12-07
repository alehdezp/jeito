// 4-Signal Smart Recommender Engine for guidepin (`Behavior × Context × Absence × Stakes`).
// Every recommender requires all 4 conjunction signals, carries a pre-computed actionable payoff,
// fires only at decision boundaries, decays after 1 fire via HookArbiter, and emits 0 tokens on
// clean surgical runs.

import {
  type HookArbiter,
  type HookCandidate,
  type HookDecision,
} from "./hook-arbiter.ts";
import type {
  AdHocParseSignal,
  BlindGuessLoopSignal,
  HighRiskDomainSignal,
  ParkedDraftSignal,
  SignalSnapshot,
} from "./signal-bus.ts";
import type { AssistantMessageLike, CompletionGateEvaluation } from "./completion-claim-gate.ts";

import { STRATEGY_CUSTOM_TYPE } from "./strategy-runtime.ts";

export const SMART_RECOMMENDER_ENTRY_TYPE = STRATEGY_CUSTOM_TYPE;

export type SmartRecommenderId =
  | "smart:resume-draft"
  | "smart:blind-guess-loop"
  | "smart:high-risk-tests"
  | "smart:structured-query";

export interface SmartRecommenderFired {
  id: SmartRecommenderId;
  phase: "tool_result" | "agent_before_settle";
  targetHash: string;
  text: string;
  signals: {
    behavior: string;
    context: string;
    absence: string;
    stakes: string;
  };
}

export interface SmartRecommenderEvalResult {
  fired: SmartRecommenderFired | null;
  decisions: Array<{ id: string; decision: HookDecision }>;
}

const FORK_OR_QUESTION_CLOSEOUT_RE =
  /👀\s*NEEDS\s+(?:YOUR\s+)?DECISION|\bSpec\s+Fork\b|\bOption\s+[A1]\b[\s\S]{0,160}\bOption\s+[B2]\b|\bWhich\s+(?:contract|option|behavior|approach)\b|\bNeeds\s+Your\s+Decision\b/i;

function extractAssistantPlainText(msg?: AssistantMessageLike): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
}

function normalizePath(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/(?:::|:).*$/, "")
    .replace(/#[^/]+$/, "");
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normalizePath(a);
  const nb = normalizePath(b);
  if (!na || !nb) return false;
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

function formatFileList(files: readonly string[], max = 3): string {
  if (files.length <= max) return files.join(", ");
  return `${files.slice(0, max).join(", ")}, +${files.length - max} more`;
}

/**
 * Build the 1-line pre-wired `trace` / `?rev=HEAD` payoff line for a 2-strike blind guessing loop.
 * Exported so guidepin can either emit it standalone or merge it into a single-slot `[2-strike-invert]` card.
 */
export function formatBlindGuessPayoffLine(loop: BlindGuessLoopSignal): string {
  const relImport = loop.file.startsWith(".") || loop.file.startsWith("/") ? loop.file : `./${loop.file}`;
  return `Next in codemode: await trace({ run: ${JSON.stringify(loop.failingTestCmd)} }) or import(${JSON.stringify(`${relImport}?rev=HEAD`)}).`;
}

function buildResumeDraftCandidate(
  snap: SignalSnapshot,
): { candidate: HookCandidate; signals: SmartRecommenderFired["signals"] } | null {
  const draft: ParkedDraftSignal | null = snap.activeParkedDraft;
  // Signal 1 (Context) & Signal 4 (Stakes): >=2 validated files parked in an active draft
  if (!draft || draft.parkedCount < 2) return null;
  // Signal 2 (Absence): draft has NOT been resumed yet, and current call did not use RESUME
  if (draft.resumed) return null;
  if (snap.lastToolName === "edit" && snap.lastEditUsedResume) return null;
  // Never fire on the exact turn that just parked the draft!
  if (snap.seq <= draft.parkedAtSeq) return null;

  // Signal 3 (Behavior): agent is re-reading already-parked valid files OR issuing a fresh overlapping edit without RESUME
  let overlappingParked: string[] = [];
  let behavior = "";
  if (snap.lastToolName === "read" && snap.lastReadPaths.length > 0) {
    overlappingParked = snap.lastReadPaths.filter((rp) =>
      draft.parkedFiles.some((pf) => pathsOverlap(rp, pf)),
    );
    if (overlappingParked.length > 0) {
      behavior = `re-read parked valid file(s): ${formatFileList(overlappingParked, 2)}`;
    }
  } else if (snap.lastToolName === "edit" && !snap.lastEditUsedResume && snap.lastEditPaths.length > 0) {
    overlappingParked = snap.lastEditPaths.filter((ep) =>
      draft.parkedFiles.some((pf) => pathsOverlap(ep, pf)),
    );
    if (overlappingParked.length > 0) {
      behavior = `fresh overlapping edit without RESUME on ${formatFileList(overlappingParked, 2)}`;
    }
  }

  if (overlappingParked.length === 0) return null;

  const failedLabel = draft.failedFiles.length > 0 ? formatFileList(draft.failedFiles, 2) : "1 section";
  const firstFailed = draft.failedFiles[0] ?? "<failed-file>";
  const text = [
    `[smart:resume-draft] ${draft.draftId} already holds ${draft.parkedCount} valid file(s); only ${failedLabel} failed.`,
    `Use \`RESUME ${draft.draftId}\` with just the fixed [${firstFailed}#HASH] instead of re-reading/re-typing parked files.`,
  ].join("\n");

  return {
    candidate: {
      id: "smart:resume-draft",
      tier: 1,
      phase: "tool_result",
      confidence: 0.97,
      priority: 40,
      dedupeKey: "smart:resume-draft",
      targetHash: draft.draftId,
      text,
      customType: SMART_RECOMMENDER_ENTRY_TYPE,
    },
    signals: {
      behavior,
      context: `${draft.draftId} parked ${draft.parkedCount} valid files (failed: ${failedLabel})`,
      absence: `RESUME ${draft.draftId} not yet used`,
      stakes: `${draft.parkedCount} validated files already saved in draft`,
    },
  };
}

function buildBlindGuessLoopCandidate(
  snap: SignalSnapshot,
): { candidate: HookCandidate; signals: SmartRecommenderFired["signals"] } | null {
  const loop = snap.blindGuessLoopTarget;
  // Signal 1 (Behavior) & Signal 4 (Stakes): >=2 edits to same file interspersed with >=2 failing test runs
  if (!loop || loop.editCount < 2 || loop.failingTestCount < 2) return null;
  // Decision boundary: fire right after a failing test run (not mid-read or on passing run)
  if (!snap.lastToolIsError || (snap.lastToolName !== "bash" && snap.lastToolName !== "codemode")) return null;
  // Signal 2 (Context): observed failing test command + target file
  if (!loop.failingTestCmd || !loop.file) return null;
  // Signal 3 (Absence): zero runtime trace / probe / ?rev= / lab.bisect observations in the loop
  if (loop.runtimeObservations > 0) return null;

  const text = [
    `[smart:blind-guess-loop] ${loop.editCount} edits to ${loop.file} across ${loop.failingTestCount} failing test runs with 0 trace/probe observations.`,
    formatBlindGuessPayoffLine(loop),
  ].join("\n");

  return {
    candidate: {
      id: "smart:blind-guess-loop",
      tier: 1,
      phase: "tool_result",
      confidence: 0.96,
      priority: 38,
      dedupeKey: "smart:blind-guess-loop",
      targetHash: normalizePath(loop.file),
      text,
      customType: SMART_RECOMMENDER_ENTRY_TYPE,
    },
    signals: {
      behavior: `${loop.editCount} edits to ${loop.file} + ${loop.failingTestCount} failing test runs`,
      context: `failing test cmd "${loop.failingTestCmd}"`,
      absence: "0 runtime trace/probe/?rev= observations in loop",
      stakes: "repeated blind edit-fail cycle on same target",
    },
  };
}

function buildStructuredParseCandidate(
  snap: SignalSnapshot,
): { candidate: HookCandidate; signals: SmartRecommenderFired["signals"] } | null {
  const parsed: AdHocParseSignal | null = snap.lastAdHocStructuredParse;
  if (!parsed) return null;
  if (snap.lastToolName !== "bash" && snap.lastToolName !== "codemode") return null;

  const target = parsed.targetPath || `structured.${parsed.format}`;
  const quotedTarget = JSON.stringify(target);
  let text: string;
  if (parsed.format === "html") {
    text = `[smart:structured-query] Tip: extract DOM/tables from ${target} via \`(await read(${quotedTarget})).$("...")\` / \`.tables()\` / \`.jsonLd()\` instead of HTML regex.`;
  } else if (parsed.format === "yaml" || parsed.format === "jsonc" || parsed.format === "toml") {
    text = `[smart:structured-query] Tip: parse/edit ${target} with comment-preserving \`(await read(${quotedTarget})).${parsed.format}()\` instead of manual line/regex parsing.`;
  } else {
    text = `[smart:structured-query] Tip: query ${target} directly via \`(await read(${quotedTarget})).sql("SELECT ...")\` instead of manual split/JSON.parse loops.`;
  }

  return {
    candidate: {
      id: "smart:structured-query",
      tier: 1,
      phase: "tool_result",
      confidence: 0.93,
      priority: 24,
      dedupeKey: "smart:structured-query",
      targetHash: `${parsed.format}:${normalizePath(target)}`,
      text,
      customType: SMART_RECOMMENDER_ENTRY_TYPE,
    },
    signals: {
      behavior: parsed.patternKind,
      context: `${parsed.format.toUpperCase()} data target (${target})`,
      absence: "structured .sql()/.$()/.tables()/.yaml() helper not used",
      stakes: "ad-hoc manual parsing over structured data",
    },
  };
}

function buildHighRiskTestsCandidate(
  snap: SignalSnapshot,
  assistantText: string,
): { candidate: HookCandidate; signals: SmartRecommenderFired["signals"] } | null {
  const hr: HighRiskDomainSignal = snap.highRiskDomainEdits;
  // Signal 1 (Context / Stakes): high-risk money/scaling or stateful store/persistence files edited
  if (hr.files.length === 0 || hr.categories.length === 0) return null;
  // Signal 2 (Behavior): tests ran after the high-risk edit AND assistant is settling (not asking a fork question)
  if (!hr.testsRanAfterEdit) return null;
  if (FORK_OR_QUESTION_CLOSEOUT_RE.test(assistantText)) return null;
  // Signal 3 (Absence): neither verify.perturb, probe.fuzz, fc, Decimal, nor verify.race ran after the edit
  if (hr.adversarialCheckRanAfterEdit) return null;

  const hasMoney = hr.categories.includes("money");
  const hasPersistence = hr.categories.includes("persistence");
  const filesLabel = formatFileList(hr.files, 3);
  const isJsTs = hr.files.some((f) => /\.(?:[cm]?[jt]sx?)$/i.test(f));
  const isRust = !isJsTs && hr.files.some((f) => /\.rs$/i.test(f));
  const isGo = !isJsTs && !isRust && hr.files.some((f) => /\.go$/i.test(f));
  const isPython = !isJsTs && !isRust && !isGo && hr.files.some((f) => /\.py$/i.test(f));

  let text: string;
  if (isJsTs) {
    if (hasMoney && hasPersistence) {
      text = [
        `[smart:high-risk-tests] Edited money/scaling & persistence logic (${filesLabel}) verified with literal tests only.`,
        `Verify real end-to-end invariants & sibling consistency (Decimal midpoints, crash-reopen via verify.perturb()/probe.fuzz()) — skip closing fuzz-count theater.`,
      ].join("\n");
    } else if (hasMoney) {
      text = [
        `[smart:high-risk-tests] Edited money/scaling logic (${filesLabel}) verified with literal tests only.`,
        `Verify real end-to-end invariants & sibling consistency (Decimal midpoints & rounding boundaries via verify.perturb()/probe.fuzz()) — skip closing fuzz-count theater.`,
      ].join("\n");
    } else {
      text = [
        `[smart:high-risk-tests] Edited stateful persistence/concurrency logic (${filesLabel}) verified with literal tests only.`,
        `Verify real end-to-end invariants & sibling consistency (crash-reopen, seq recovery & concurrency via verify.perturb()/probe.fuzz()) — skip closing fuzz-count theater.`,
      ].join("\n");
    }
  } else {
    const domainLabel = hasMoney && hasPersistence
      ? "financial & persistence logic"
      : hasMoney
        ? "financial arithmetic/rounding logic"
        : "stateful persistence/concurrency logic";
    const nativeHint = isRust
      ? (hasMoney && hasPersistence
          ? "integer-unit rounding boundaries, crash-reopen & property tests via cargo test / proptest"
          : hasMoney
            ? "integer-unit rounding boundaries & property tests via cargo test / proptest"
            : "crash-reopen, seq recovery & concurrency tests via cargo test")
      : isGo
        ? (hasMoney && hasPersistence
            ? "rounding boundaries, crash-reopen & go test -race / fuzzing"
            : hasMoney
              ? "rounding boundaries & go test fuzzing (testing.F)"
              : "crash-reopen, seq recovery & go test -race")
        : isPython
          ? (hasMoney && hasPersistence
              ? "decimal.Decimal midpoints, crash-reopen & Hypothesis/boundary tests"
              : hasMoney
                ? "decimal.Decimal midpoints & rounding boundary / Hypothesis tests"
                : "crash-reopen, seq recovery & concurrency boundary tests")
          : "native boundary, rounding & crash-reopen property tests";
    text = [
      `[smart:high-risk-tests] Edited ${domainLabel} (${filesLabel}) verified with literal tests only.`,
      `Verify real end-to-end invariants & sibling consistency (${nativeHint}) — skip closing fuzz-count theater.`,
    ].join("\n");
  }

  const targetHash = `${hr.categories.slice().sort().join("+")}:${hr.files.slice().sort().join(",")}`;
  return {
    candidate: {
      id: "smart:high-risk-tests",
      tier: 2,
      phase: "agent_before_settle",
      confidence: 0.94,
      priority: 35,
      dedupeKey: "smart:high-risk-tests",
      targetHash,
      text,
      customType: SMART_RECOMMENDER_ENTRY_TYPE,
    },
    signals: {
      behavior: "literal tests ran and assistant is settling",
      context: `edited ${hr.categories.join("/")} logic in ${filesLabel}`,
      absence: "no verify.perturb / probe.fuzz / fc / Decimal / verify.race run after edit",
      stakes: "boundary rounding or crash-reopen failure risk",
    },
  };
}

export interface SmartRecommenderEngine {
  evaluateToolResult(
    snap: SignalSnapshot,
    arbiter: HookArbiter,
    opts?: {
      sessionId?: string;
      rawEvent?: Record<string, unknown> | null;
      rawCtx?: Record<string, unknown> | null;
    },
  ): SmartRecommenderEvalResult;

  evaluateBeforeSettle(
    snap: SignalSnapshot,
    arbiter: HookArbiter,
    opts?: {
      sessionId?: string;
      assistantMessage?: AssistantMessageLike;
      completionEval?: CompletionGateEvaluation;
      rawEvent?: Record<string, unknown> | null;
      rawCtx?: Record<string, unknown> | null;
    },
  ): SmartRecommenderEvalResult;

  /**
   * Check whether a blind-guess-loop pre-wired payoff applies on the current failing test run
   * and atomically latch it in HookArbiter so it never double-fires when merged into `[2-strike-invert]`.
   */
  claimBlindGuessPayoffForInvert(
    snap: SignalSnapshot,
    arbiter: HookArbiter,
    opts?: {
      sessionId?: string;
      clusterFiles?: readonly string[];
      rawEvent?: Record<string, unknown> | null;
      rawCtx?: Record<string, unknown> | null;
    },
  ): string | null;
}

export function createSmartRecommenderEngine(): SmartRecommenderEngine {
  return {
    evaluateToolResult(snap, arbiter, opts = {}): SmartRecommenderEvalResult {
      const built = [
        buildResumeDraftCandidate(snap),
        buildBlindGuessLoopCandidate(snap),
        buildStructuredParseCandidate(snap),
      ].filter((x): x is NonNullable<typeof x> => x !== null);

      if (built.length === 0) {
        return { fired: null, decisions: [] };
      }

      const byId = new Map<string, SmartRecommenderFired["signals"]>();
      for (const b of built) byId.set(b.candidate.id, b.signals);

      const { winner, renderedText, decisions } = arbiter.selectToolResultWinner(
        built.map((b) => b.candidate),
        snap.immunity,
        opts.sessionId,
        opts.rawEvent,
        opts.rawCtx,
      );

      if (!winner || !renderedText) {
        return { fired: null, decisions };
      }

      return {
        fired: {
          id: winner.id as SmartRecommenderId,
          phase: "tool_result",
          targetHash: winner.targetHash,
          text: renderedText,
          signals: byId.get(winner.id)!,
        },
        decisions,
      };
    },

    evaluateBeforeSettle(snap, arbiter, opts = {}): SmartRecommenderEvalResult {
      // Never compete with an already-triggered mechanical completion gate or explicit fork/escalation handoff
      if (opts.completionEval?.shouldNudge) {
        return { fired: null, decisions: [] };
      }
      if (
        opts.completionEval?.handoffMode === "FORK_READY_FOR_USER"
        || opts.completionEval?.handoffMode === "HONEST_CEILING_ESCALATION"
      ) {
        return { fired: null, decisions: [] };
      }
      if (arbiter.hasSettledThisTurn(opts.sessionId)) {
        return { fired: null, decisions: [] };
      }

      const assistantText = extractAssistantPlainText(opts.assistantMessage);
      const built = buildHighRiskTestsCandidate(snap, assistantText);
      if (!built) {
        return { fired: null, decisions: [] };
      }

      const decision = arbiter.claimSettleSlot(
        built.candidate,
        snap.immunity,
        opts.sessionId,
        opts.rawEvent,
        opts.rawCtx,
      );
      if (!decision.accepted || !decision.renderedText) {
        return { fired: null, decisions: [{ id: built.candidate.id, decision }] };
      }

      return {
        fired: {
          id: built.candidate.id as SmartRecommenderId,
          phase: "agent_before_settle",
          targetHash: built.candidate.targetHash,
          text: decision.renderedText,
          signals: built.signals,
        },
        decisions: [{ id: built.candidate.id, decision }],
      };
    },

    claimBlindGuessPayoffForInvert(snap, arbiter, opts = {}): string | null {
      const built = buildBlindGuessLoopCandidate(snap);
      // Whenever [2-strike-invert] already fired for a failing cluster, latch every cluster file
      // in HookArbiter so follow-up suppressed steering attempts never fire a second redundant loop cue.
      const filesToLatch = new Set<string>();
      if (built) filesToLatch.add(built.candidate.targetHash);
      for (const cf of opts.clusterFiles ?? []) {
        const norm = normalizePath(cf);
        if (norm) filesToLatch.add(norm);
      }
      let payoff: string | null = null;
      if (built) {
        const decision = arbiter.evaluateToolCandidate(
          built.candidate,
          snap.immunity,
          opts.sessionId,
          opts.rawEvent,
          opts.rawCtx,
        );
        if (decision.accepted && snap.blindGuessLoopTarget) {
          payoff = formatBlindGuessPayoffLine(snap.blindGuessLoopTarget);
        }
      }
      for (const f of filesToLatch) {
        if (!arbiter.isLatched("smart:blind-guess-loop", f, opts.sessionId)) {
          arbiter.evaluateToolCandidate(
            {
              id: "smart:blind-guess-loop",
              tier: 1,
              phase: "tool_result",
              confidence: 0.96,
              priority: 1,
              dedupeKey: "smart:blind-guess-loop",
              targetHash: f,
              text: `[smart:blind-guess-loop] Suppressed (covered by 2-strike invert for ${f}).`,
              customType: SMART_RECOMMENDER_ENTRY_TYPE,
            },
            snap.immunity,
            opts.sessionId,
            opts.rawEvent,
            opts.rawCtx,
          );
        }
      }
      return payoff;
    },
  };
}
