// 4-Signal Smart Recommender Engine for guidepin (`Behavior × Context × Absence × Stakes`).
// Every recommender requires all 4 conjunction signals, carries a pre-computed actionable payoff,
// fires only at decision boundaries, decays after 1 fire via HookArbiter, and emits 0 tokens on
// clean surgical runs.

import {
  type HookArbiter,
  type HookCandidate,
  type HookDecision,
} from "./hook-arbiter.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type {
  AdHocParseSignal,
  BlindGuessLoopSignal,
  ConfigAddedKeySignal,
  CoordinatorCohesionSignal,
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
  | "smart:structured-query"
  | "coordinator-cohesion"
  | "orphan-config-key"
  | "tool-escape-redirect";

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
  if (!/\.(?:[cm]?[jt]sx?)$/i.test(loop.file)) {
    return `Isolate the failing assumption first: inspect \`git diff HEAD -- ${loop.file}\` or run a minimal 5-line repro against ${JSON.stringify(loop.failingTestCmd)} before patching again.`;
  }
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
  // Never misfire on nested multi-block chat session transcripts or evolution JSONL ledgers.
  if (
    /\.jsonl$/i.test(target) &&
    /(?:\/sessions\/|transcript|judge-session|feedback-ledger|SPECIMENS|LINEAGE|__stock|__jeito|__e2a|__18c|__223|__d9)/i.test(target)
  ) {
    return null;
  }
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

function buildCoordinatorCohesionCandidate(
  snap: SignalSnapshot,
): { candidate: HookCandidate; signals: SmartRecommenderFired["signals"] } | null {
  const target: CoordinatorCohesionSignal | null = snap.coordinatorCohesionTarget;
  if (!target) return null;
  if (snap.lastToolName !== "edit" && snap.lastToolName !== "write") return null;
  if (snap.lastToolIsError) return null;

  const detail =
    target.shapeDuplicateBlocks >= 3
      ? `with ${target.shapeDuplicateBlocks} duplicated >=8L blocks`
      : `+${Math.max(target.netAddedThisEdit, target.sessionNetLinesAdded)}L across ${target.editCount} edits in session`;
  const text = [
    `[coordinator-cohesion] Coordinator ${target.file} is now ${target.totalLines}L (${detail}).`,
    `Extracting a cohesive sibling module/helper is in-scope maintenance, not scope creep — split before appending more branches.`,
  ].join("\n");

  return {
    candidate: {
      id: "coordinator-cohesion",
      tier: 1,
      phase: "tool_result",
      confidence: 0.96,
      priority: 36,
      dedupeKey: "coordinator-cohesion",
      targetHash: normalizePath(target.file),
      text,
      customType: SMART_RECOMMENDER_ENTRY_TYPE,
    },
    signals: {
      behavior:
        target.reason === "shape_duplicates"
          ? `${target.shapeDuplicateBlocks} duplicated >=8L blocks reported by [shape]`
          : `added ${target.netAddedThisEdit} net lines (${target.sessionNetLinesAdded}L total) across ${target.editCount} edits`,
      context: `production coordinator ${target.file} (${target.totalLines}L > 600L)`,
      absence: "not yet split into a cohesive sibling module/helper",
      stakes: "multi-wave god-file creep and rising branch entanglement",
    },
  };
}

function buildToolEscapeRedirectCandidate(
  snap: SignalSnapshot,
): { candidate: HookCandidate; signals: SmartRecommenderFired["signals"] } | null {
  if (snap.lastToolName !== "bash") return null;
  if (snap.consecutiveBashSearchEscapeCount < 3) return null;

  const count = snap.consecutiveBashSearchEscapeCount;
  const text = `[tool-escape-redirect] ${count} consecutive bash grep/rg calls — use grep({ patterns, expandTests: true }) or refs("path::Symbol" | "dir/") for structured matches + pre-authorized #HASH windows.`;

  return {
    candidate: {
      id: "tool-escape-redirect",
      tier: 1,
      phase: "tool_result",
      confidence: 0.95,
      priority: 32,
      dedupeKey: "tool-escape-redirect",
      targetHash: "session",
      text,
      customType: SMART_RECOMMENDER_ENTRY_TYPE,
    },
    signals: {
      behavior: `${count} consecutive bash git grep / rg invocations`,
      context: "non-test repository search in bash",
      absence: "jeito grep() / refs() not used across streak",
      stakes: "losing AST scoping, test expansion, and #HASH edit authority",
    },
  };
}

const ORPHAN_SCAN_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  "dist",
  "build",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "vendor",
  ".cache",
  ".pi",
  "coverage",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
]);
const ORPHAN_PROD_SOURCE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|kts|cs|php|sh|bash|zsh|c|cc|cpp|h|hpp|swift|ex|exs|scala|lua|sql|tf|hcl|nginx|conf)$/i;
const ORPHAN_TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|tests?|specs?|fixtures?|mocks?)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$|^test_[^/]+\.py$/i;
const ORPHAN_SCAN_MAX_FILES = 600;
const ORPHAN_SCAN_MAX_FILE_BYTES = 256 * 1024;
const ORPHAN_KEY_ACKNOWLEDGED_RE = /\b(?:unreferenced|unused|no\s+(?:production\s+)?reader|0\s+readers|not\s+yet\s+wired|open\s+doubts?)\b/i;

export function findOrphanConfigKeysInWorkspace(
  addedConfigKeys: readonly ConfigAddedKeySignal[],
  cwd?: string,
): Array<{ key: string; file: string }> {
  if (!cwd || !addedConfigKeys.length) return [];
  const root = resolve(cwd);
  if (!existsSync(root)) return [];

  const keyToFile = new Map<string, string>();
  const modifiedConfigPaths = new Set<string>();
  for (const entry of addedConfigKeys) {
    const normFile = normalizePath(entry.file);
    if (normFile) modifiedConfigPaths.add(normFile);
    for (const key of entry.keys) {
      if (!keyToFile.has(key)) keyToFile.set(key, entry.file);
    }
  }
  const remaining = new Set(keyToFile.keys());
  if (remaining.size === 0) return [];

  const queue: string[] = [root];
  let scannedSourceFiles = 0;

  while (queue.length > 0 && scannedSourceFiles < ORPHAN_SCAN_MAX_FILES && remaining.size > 0) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (remaining.size === 0 || scannedSourceFiles >= ORPHAN_SCAN_MAX_FILES) break;
      if (ent.isSymbolicLink()) continue;
      const fullPath = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!ORPHAN_SCAN_SKIP_DIRS.has(ent.name)) {
          queue.push(fullPath);
        }
        continue;
      }
      if (!ent.isFile()) continue;
      const rel = normalizePath(relative(root, fullPath));
      if (!rel || modifiedConfigPaths.has(rel)) continue;
      if (ORPHAN_TEST_PATH_RE.test(rel)) continue;
      if (!ORPHAN_PROD_SOURCE_EXT_RE.test(rel)) continue;

      try {
        const st = statSync(fullPath);
        if (st.size > ORPHAN_SCAN_MAX_FILE_BYTES) continue;
        scannedSourceFiles += 1;
        const body = readFileSync(fullPath, "utf8");
        for (const key of [...remaining]) {
          if (body.includes(key) && new RegExp(`\\b${key}\\b`).test(body)) {
            remaining.delete(key);
          }
        }
      } catch {
        continue;
      }
    }
  }

  // Never false-alarm in config-only or empty repos with 0 scanned source files.
  if (scannedSourceFiles === 0) return [];

  return [...remaining]
    .sort()
    .map((key) => ({ key, file: keyToFile.get(key)! }));
}

function buildOrphanConfigKeyCandidate(
  snap: SignalSnapshot,
  assistantText: string,
  cwd?: string,
): { candidate: HookCandidate; signals: SmartRecommenderFired["signals"] } | null {
  if (!snap.addedConfigKeys.length || !cwd) return null;
  if (FORK_OR_QUESTION_CLOSEOUT_RE.test(assistantText)) return null;

  const orphans = findOrphanConfigKeysInWorkspace(snap.addedConfigKeys, cwd);
  if (orphans.length === 0) return null;

  // If assistant explicitly disclosed every orphan key as unreferenced/open doubt, stay quiet.
  if (
    ORPHAN_KEY_ACKNOWLEDGED_RE.test(assistantText)
    && orphans.every((o) => assistantText.includes(o.key))
  ) {
    return null;
  }

  const keyList = formatFileList(orphans.map((o) => `\`${o.key}\``), 3);
  const fileList = formatFileList([...new Set(orphans.map((o) => o.file))], 2);
  const text = [
    `[orphan-config-key] Added config key(s) ${keyList} in ${fileList} with 0 readers in repo source files.`,
    `Wire the production reader/enforcer or remove the unused key (or list it under Open Doubts) before closing.`,
  ].join("\n");

  const targetHash = orphans.map((o) => `${normalizePath(o.file)}:${o.key}`).join(",");
  return {
    candidate: {
      id: "orphan-config-key",
      tier: 2,
      phase: "agent_before_settle",
      confidence: 0.95,
      priority: 45,
      dedupeKey: "orphan-config-key",
      targetHash,
      text,
      customType: SMART_RECOMMENDER_ENTRY_TYPE,
    },
    signals: {
      behavior: "settling after adding new config/env key(s)",
      context: `added ${orphans.map((o) => o.key).join(", ")} in ${fileList}`,
      absence: "0 readers found in production source files",
      stakes: "dead/unwired config key shipped under completion claim",
    },
  };
}
function buildHighRiskTestsCandidate(
  snap: SignalSnapshot,
  assistantText: string,
): { candidate: HookCandidate; signals: SmartRecommenderFired["signals"] } | null {
  const hr: HighRiskDomainSignal = snap.highRiskDomainEdits;
  // Signal 1 (Context / Stakes): high-risk money/scaling or stateful store/persistence files edited
  const codeFiles = hr.files.filter(
    (f) =>
      !/\.(?:md|mdx|txt|rst|json|jsonl|ya?ml|toml|lock|csv)$/i.test(f)
      && !/^(?:\/private\/tmp\/|\/tmp\/|\/var\/folders\/)/.test(f),
  );
  if (codeFiles.length === 0 || hr.categories.length === 0) return null;
  // Signal 2 (Behavior): tests ran after the high-risk edit AND assistant is settling (not asking a fork question)
  if (!hr.testsRanAfterEdit) return null;
  if (FORK_OR_QUESTION_CLOSEOUT_RE.test(assistantText)) return null;
  // Signal 3 (Absence): neither verify.perturb, probe.fuzz, fc, Decimal, nor verify.race ran after the edit
  if (hr.adversarialCheckRanAfterEdit) return null;

  const hasMoney = hr.categories.includes("money");
  const hasPersistence = hr.categories.includes("persistence");
  const filesLabel = formatFileList(codeFiles, 3);
  const isJsTs = codeFiles.some((f) => /\.(?:[cm]?[jt]sx?)$/i.test(f));
  const isRust = !isJsTs && codeFiles.some((f) => /\.rs$/i.test(f));
  const isGo = !isJsTs && !isRust && codeFiles.some((f) => /\.go$/i.test(f));
  const isPython = !isJsTs && !isRust && !isGo && codeFiles.some((f) => /\.py$/i.test(f));

  let text: string;
  if (isJsTs) {
    if (hasMoney && hasPersistence) {
      text = [
        `[smart:high-risk-tests] Edited money/scaling & persistence logic (${filesLabel}) verified with literal tests only.`,
        `Verify real end-to-end invariants & sibling consistency (Decimal midpoints, crash-reopen via verify.perturb()/probe.fuzz()) — skip closing fuzz-count theater, and keep your final user wrap-up complete and self-contained.`,
      ].join("\n");
    } else if (hasMoney) {
      text = [
        `[smart:high-risk-tests] Edited money/scaling logic (${filesLabel}) verified with literal tests only.`,
        `Verify real end-to-end invariants & sibling consistency (Decimal midpoints & rounding boundaries via verify.perturb()/probe.fuzz()) — skip closing fuzz-count theater, and keep your final user wrap-up complete and self-contained.`,
      ].join("\n");
    } else {
      text = [
        `[smart:high-risk-tests] Edited stateful persistence/concurrency logic (${filesLabel}) verified with literal tests only.`,
        `Verify real end-to-end invariants & sibling consistency (crash-reopen, seq recovery & concurrency via verify.perturb()/probe.fuzz()) — skip closing fuzz-count theater, and keep your final user wrap-up complete and self-contained.`,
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
      `Verify real end-to-end invariants & sibling consistency (${nativeHint}) — skip closing fuzz-count theater, and keep your final user wrap-up complete and self-contained.`,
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
      cwd?: string;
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
        buildCoordinatorCohesionCandidate(snap),
        buildToolEscapeRedirectCandidate(snap),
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
      const candidates = [
        buildOrphanConfigKeyCandidate(snap, assistantText, opts.cwd),
        buildHighRiskTestsCandidate(snap, assistantText),
      ]
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => (b.candidate.priority ?? 0) - (a.candidate.priority ?? 0));
      if (candidates.length === 0) {
        return { fired: null, decisions: [] };
      }

      const decisions: Array<{ id: string; decision: HookDecision }> = [];
      for (const built of candidates) {
        const decision = arbiter.claimSettleSlot(
          built.candidate,
          snap.immunity,
          opts.sessionId,
          opts.rawEvent,
          opts.rawCtx,
        );
        decisions.push({ id: built.candidate.id, decision });
        if (decision.accepted && decision.renderedText) {
          return {
            fired: {
              id: built.candidate.id as SmartRecommenderId,
              phase: "agent_before_settle",
              targetHash: built.candidate.targetHash,
              text: decision.renderedText,
              signals: built.signals,
            },
            decisions,
          };
        }
      }

      return { fired: null, decisions };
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
