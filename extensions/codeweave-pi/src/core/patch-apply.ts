import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { diffArrays } from "diff";
import type * as TypeScriptModule from "typescript";
import { withLocalFileMutationQueues } from "./mutation-queue.ts";
import { displayPath, resolvePath, canonicalMutationPath } from "./path-resolve.ts";
import { ensureLabPathMaterialized } from "./lab-workspace.ts";
import { type ConcreteHunk, type Hunk, parsePatch, type PatchSection, type PatchSectionFailure } from "./patch-parser.ts";
import { delimiterImbalance, isStructuralBoundary, repairConcreteHunks } from "./edit-repair.ts";
import { applyTargetIslands, compileTarget, compileTextTarget, targetIslandToHunk, type TargetIsland } from "./edit-target.ts";
import { recordNoChangeAttempt, resetNoChangeAttempts } from "./edit-retry.ts";
import { formatHeader } from "./read-renderer.ts";
import { computeDigest, computeTag, type Snapshot, type SnapshotBlock, snapshots } from "./snapshot-store.ts";
import { extractBlockSymbolInfo, matchSymbolInBlocks, resolveStructuralBlocks, structuralLanguage, type SyntaxDiagnostic } from "./structural-block-resolver.ts";
import { assertTextLike, detectLineEnding, joinLogicalLines, normalizeToLF, restoreLineEndings, splitLogicalLines, stripBom } from "./text-normalize.ts";
import { getLspLifecycleForFile, isWarm, primaryServerId, syncWarmDocuments, type LspDiagnostic } from "./lsp-client.ts";
import { computeSignatureCascade, diffExportedSignatures, extractNewWarmLspErrors, type WarmLspConsumerError } from "./signature-cascade.ts";
import { peekWarmDiagnostics, queryWarmCodeActions, validateLspPaths, type LspFileResult, type LspValidationResult } from "./lsp-validation.ts";
import { callAnalysisNavigation } from "./pi-nav-native.ts";
import { areCompatibleCodeLanguages, CODE_EDGE_EXTS, findDirectImportersFast, findReverseMarkdownDocs, isTestLikePath, toDisplayRel } from "./edges-footer.ts";
import { detectProjectRoot } from "./project-root.ts";
import { changedOutputRange, diffSyntaxDiagnostics, resolveCachedSyntaxDiagnostics, validateLandedSyntax, type SyntaxDiagnosticsResolver, type SyntaxValidationNote } from "./syntax-validation.ts";
import { referenceTokenCount } from "./harness-result.ts";
import { composeMutationText, fits, withTextBudgetNote, MUTATION_REPLY_TOKENS, MUTATION_WARNING } from "./write-core.ts";
import { capturedBytes, capturedDelta, displayRows, fitMutationDetails, mutationConfirmation, reserveMutationResult, boundedReason, shiftRows, type MutationResult, type MutationFile, type MutationDetails, type MutationDelta, type PhysicalEffect, type MutationConfirmation } from "./mutation-result.ts";
import { computeInlineEditGuardrailNotes } from "./edit-guardrails.ts";
import { getSessionSeenLedger, invalidateSeenFileAcrossSessions } from "./session-seen-ledger.ts";
import {
  extractRawSectionsByHeaderLine,
  formatParkedDraftBanner,
  mergeResumedPatch,
  parkedPatchStore,
  parseResumePatchInput,
  type ParkedPatchDraft,
  type ParkedPatchFile,
} from "./parked-patch-store.ts";
import { expandAstRelationalPatch } from "./ast-relational-edit.ts";
const WARM_LSP_DEADLINE_MS = 500;
const TURN_SCOPED_COLD_LSP_DEADLINE_MS = 1_500;
const QUICKFIX_DEADLINE_MS = 250;
const IMPACT_HINT_DEADLINE_MS = 120;
const GIT_COCHANGE_TTL_MS = 60_000;
const MISMATCH_WINDOW_RADIUS = 5;
const MISMATCH_MAX_LINES = 24;
const MISMATCH_MAX_COLS = 160;
const execFileP = promisify(execFile);
const extendedAttributePresence = new Map<string, boolean>();
const gitCochangeCache = new Map<string, { at: number; pairs: Map<string, Map<string, number>> }>();
const CODE_IMPACT_EXTS = CODE_EDGE_EXTS;

const EXPORTED_DECLARATION_RE = new RegExp(
  [
    "^\\s*export\\s+(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|const|let|var|enum)\\b",
    "^\\s*pub(?:\\s*\\([^)]*\\))?\\s+(?:async\\s+)?(?:unsafe\\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\\b",
    "^(?:async\\s+)?def\\s+",
    "^func\\s+(?:\\([^)]+\\)\\s*)?[A-Z]\\w*",
    "^type\\s+[A-Z]\\w*\\b",
  ].join("|"),
);

type LspValidator = (input: { cwd: string; paths: string[]; root?: string; signal?: AbortSignal; deadlineMs?: number }) => Promise<LspValidationResult>;
type BeforeDiagnosticsPeeker = (cwd: string, filePaths: string[]) => Promise<Map<string, LspDiagnostic[]>>;
type QuickfixQuery = (cwd: string, filePath: string, range: LspDiagnostic["range"], diagnostics: LspDiagnostic[], deadlineMs?: number) => Promise<string | undefined>;
type ImpactHintComputer = (cwd: string, filePath: string, display: string, signal?: AbortSignal, options?: { exportedChanged?: boolean }) => Promise<string | undefined>;
export type ChangeOutcome =
  | { status: "accepted"; island: TargetIsland; hunk: ConcreteHunk }
  | { status: "repaired"; island: TargetIsland; hunk: ConcreteHunk; warning: string }
  | { status: "skipped"; reason: "no_change"; operationLine: number }
  | { status: "rejected"; reason: "bounds" | "conflict" | "repair_ambiguous"; operationLine: number; island?: TargetIsland; detail: string };

interface PreparedSection {
  section: PatchSection;
  operation: "edit" | "delete" | "move";
  absolutePath: string;
  canonicalPath: string;
  display: string;
  destinationPath?: string;
  destinationDisplay?: string;
  beforeNormalized: string;
  beforeRaw: string;
  beforeBytes: Buffer;
  finalBytes?: Buffer;
  /** Encoded-final text (bytes decoded, BOM/line-ending convention of
   * afterNormalized): the single owner for snapshots, hashes and delivered
   * rows. Equals afterNormalized except where Node replaced lone surrogates. */
  finalText?: string;
  effect?: PhysicalEffect;
  confirmation?: MutationConfirmation;
  failure?: { phase: string; reason: string };
  beforeDigest: string;
  sourceIdentity: string;
  afterNormalized: string;
  beforeBlocks?: SnapshotBlock[];
  afterBlocks?: SnapshotBlock[];
  resolvedTargets?: TargetIsland[];
  warnings: string[];
  bom: string;
  lineEnding: "\n" | "\r\n";
  mode: number;
  sessionKey: string;
  outcomes: ChangeOutcome[];
}

interface StagedSection {
  item: PreparedSection;
  temporaryPath: string;
  backupPath: string;
  persisted: string;
  temporaryPresent: boolean;
  backupPresent: boolean;
  preserveBackup?: boolean;
}

export interface FileOutcome {
  path: string;
  status: "landed" | "skipped" | "failed" | "cancelled";
  operation?: "edit" | "delete" | "move";
  changes: ChangeOutcome[];
  message?: string;
  item?: PreparedSection;
}

export type ApplyPatchResult = MutationResult;

interface SectionApplyFailure { path: string; text: string }

export type RecoverEditAuthority = (canonicalPath: string, text: string) => { lines: Iterable<number>; blocks?: SnapshotBlock[] } | undefined;

export interface DryRunPreparedFile {
  canonicalPath: string;
  absolutePath: string;
  display: string;
  operation: "edit" | "delete" | "move";
  destinationPath?: string;
  destinationDisplay?: string;
  beforeHash: string;
  beforeDigest: string;
  beforeBytes: Buffer;
  beforeNormalized: string;
  afterNormalized: string;
  finalText: string;
  finalBytes: Buffer;
  touchedRanges: Array<[number, number]>;
  syntaxOk: boolean;
  syntaxMessage?: string;
  syntaxNewErrorCount: number;
}

export interface PreparePatchDryRunResult {
  ok: boolean;
  files: DryRunPreparedFile[];
  failures: Array<{ path: string; message: string }>;
  syntaxErrors: Array<{ path: string; message: string; newErrors: number }>;
}

function touchedLineRangesFromOutcomes(outcomes: ChangeOutcome[], beforeText: string, afterText: string): Array<[number, number]> {
  const shift = editShift(acceptedTargets(outcomes));
  const ranges: Array<[number, number]> = [];
  for (const writtenGroup of shift.written) {
    for (const r of writtenGroup) {
      if (r.start >= 1 && r.end >= r.start) ranges.push([r.start, r.end]);
    }
  }
  if (ranges.length === 0 && beforeText !== afterText) {
    const changed = changedOutputRange(beforeText, afterText);
    if (changed.start >= 1 && changed.end >= changed.start) {
      ranges.push([changed.start, changed.end]);
    }
  }
  return ranges;
}

export async function formatPostEditSymbolSpanMap(
  canonicalPath: string,
  afterText: string,
  touchedRanges: Array<[number, number]>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted || !structuralLanguage(canonicalPath)) return undefined;
  const ext = extname(canonicalPath).toLowerCase();
  if (ext === ".md" || ext === ".mdx" || ext === ".markdown") return undefined;
  const resolved = await resolveStructuralBlocks({ path: canonicalPath, text: afterText, timeoutMs: 800, signal }).catch(() => undefined);
  const { lines } = splitLogicalLines(afterText);
  const infos = extractBlockSymbolInfo(resolved?.blocks ?? [], lines);
  const symbols = infos.length > 0 ? infos : matchSymbolInBlocks("", resolved?.blocks ?? [], lines, canonicalPath).available;
  if (symbols.length === 0) return undefined;

  const distanceToTouched = (start: number, end: number): number => {
    if (touchedRanges.length === 0) return start;
    let best = Number.POSITIVE_INFINITY;
    for (const [a, b] of touchedRanges) {
      if (start <= b && end >= a) return 0;
      const d = end < a ? a - end : start - b;
      if (d < best) best = d;
    }
    return best;
  };

  const seen = new Set<string>();
  const deduped = symbols.filter(info => {
    const key = `${info.qualifiedName}@${info.block.start}:${info.block.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const picked = [...deduped]
    .sort((a, b) =>
      distanceToTouched(a.block.start, a.block.end) - distanceToTouched(b.block.start, b.block.end)
      || a.block.start - b.block.start,
    )
    .slice(0, 10)
    .sort((a, b) => a.block.start - b.block.start || a.block.end - b.block.end);
  if (picked.length === 0) return undefined;
  return `[Symbols: ${picked.map(info => `${info.qualifiedName} ${info.block.start}..${info.block.end}`).join(" · ")}]`;
}

export async function preparePatchDryRun(params: {
  cwd: string;
  patch: string;
  signal?: AbortSignal;
  syntaxResolver?: SyntaxDiagnosticsResolver;
  recoverAuthority?: RecoverEditAuthority;
}): Promise<PreparePatchDryRunResult> {
  let parsed;
  try {
    parsed = parsePatch(params.patch);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      files: [],
      failures: [{ path: "(patch)", message: `Edit rejected: syntax_error; no files were written.\n${message}` }],
      syntaxErrors: [],
    };
  }
  let prepared: PreparedSection[] = [];
  const sectionFailures: SectionApplyFailure[] = parsed.failures.map(failure => ({ path: failure.path, text: renderParsedSectionFailure(failure) }));
  for (const section of parsed.sections) {
    try {
      prepared.push(await prepareSection(params.cwd, section, params.signal, params.recoverAuthority, params.syntaxResolver));
    } catch (error) {
      sectionFailures.push({ path: section.path, text: sectionFailureText(section.headerLine, error instanceof Error ? error.message : String(error)) });
    }
  }
  prepared = combinePreparedSections(prepared, sectionFailures);
  try {
    assertUniqueMutationPaths(prepared);
  } catch (error) {
    sectionFailures.push({ path: "(conflict)", message: error instanceof Error ? error.message : String(error) } as any);
    return {
      ok: false,
      files: [],
      failures: sectionFailures.map(f => ({ path: f.path, message: (f as any).message ?? f.text })),
      syntaxErrors: [],
    };
  }
  const files: DryRunPreparedFile[] = [];
  const syntaxErrors: Array<{ path: string; message: string; newErrors: number }> = [];
  for (const item of prepared) {
    const afterText = item.operation === "move" ? item.beforeNormalized : item.afterNormalized;
    const persisted = item.operation === "delete"
      ? ""
      : `${item.bom}${item.lineEnding === "\r\n" ? afterText.replace(/\n/g, "\r\n") : afterText}`;
    const finalBytes = item.operation === "delete" ? Buffer.alloc(0) : Buffer.from(persisted, "utf8");
    const touchedRanges = item.operation === "edit"
      ? touchedLineRangesFromOutcomes(item.outcomes, item.beforeNormalized, afterText)
      : [];
    let syntaxOk = true;
    let syntaxMessage: string | undefined;
    let syntaxNewErrorCount = 0;
    if (item.operation === "edit" && item.beforeNormalized !== item.afterNormalized && !item.section.allowSyntax) {
      const gate = await validateLandedSyntax({
        path: item.canonicalPath,
        before: item.beforeNormalized,
        after: item.afterNormalized,
        signal: params.signal,
        resolveDiagnostics: params.syntaxResolver,
        mode: "gate",
      });
      if (gate?.status === "worsened") {
        syntaxOk = false;
        syntaxNewErrorCount = gate.newlyIntroduced ?? Math.max(1, gate.diagnostics.length);
        syntaxMessage = gate.text;
        syntaxErrors.push({ path: item.display, message: gate.text, newErrors: syntaxNewErrorCount });
      }
    }
    files.push({
      canonicalPath: item.canonicalPath,
      absolutePath: item.absolutePath,
      display: item.display,
      operation: item.operation,
      ...(item.destinationPath ? { destinationPath: item.destinationPath } : {}),
      ...(item.destinationDisplay ? { destinationDisplay: item.destinationDisplay } : {}),
      beforeHash: computeTag(item.beforeNormalized),
      beforeDigest: item.beforeDigest,
      beforeBytes: item.beforeBytes,
      beforeNormalized: item.beforeNormalized,
      afterNormalized: afterText,
      finalText: afterText,
      finalBytes,
      touchedRanges,
      syntaxOk,
      ...(syntaxMessage ? { syntaxMessage } : {}),
      syntaxNewErrorCount,
    });
  }
  return {
    ok: sectionFailures.length === 0 && syntaxErrors.length === 0,
    files,
    failures: sectionFailures.map(f => ({ path: f.path, message: f.text })),
    syntaxErrors,
  };
}
export function isLspWarmForPath(cwd: string, filePath: string): boolean {
  const serverId = primaryServerId(filePath);
  if (!serverId) return false;
  return isWarm(dirname(filePath), serverId) || isWarm(cwd, serverId);
}

function selectAutoInlineLspTargets(
  prepared: ReadonlyArray<PreparedSection>,
  fileOutcomes: ReadonlyArray<FileOutcome>,
  cwd: string,
  explicitIsWarm: ((cwd: string, filePath: string) => boolean) | undefined,
  isWarmFn: (cwd: string, filePath: string) => boolean,
): { items: PreparedSection[]; deadlineMs: number } {
  const items: PreparedSection[] = [];
  let anyColdTurnScoped = false;
  for (const item of prepared) {
    if (item.section.checkLsp || item.operation === "delete") continue;
    if (!fileOutcomes.some(file => file.item === item && file.status === "landed")) continue;
    const target = item.destinationPath ?? item.absolutePath;
    if (isWarmFn(cwd, target)) {
      items.push(item);
      continue;
    }
    if (explicitIsWarm === undefined && getLspLifecycleForFile(target, cwd) === "turn-scoped") {
      anyColdTurnScoped = true;
      items.push(item);
    }
  }
  return {
    items,
    deadlineMs: anyColdTurnScoped ? TURN_SCOPED_COLD_LSP_DEADLINE_MS : WARM_LSP_DEADLINE_MS,
  };
}

export async function applyPatch(params: {
  cwd: string;
  patch: string;
  signal?: AbortSignal;
  sessionId?: string;
  checkLsp?: boolean;
  syntaxResolver?: SyntaxDiagnosticsResolver;
  lspValidator?: LspValidator;
  isLspWarm?: (cwd: string, filePath: string) => boolean;
  peekBeforeDiagnostics?: BeforeDiagnosticsPeeker;
  queryQuickfix?: QuickfixQuery;
  computeImpactHint?: ImpactHintComputer;
  recoverAuthority?: RecoverEditAuthority;
}): Promise<ApplyPatchResult> {
  const isWarmFn = params.isLspWarm ?? isLspWarmForPath;
  const effectiveSessionId = (params.sessionId && params.sessionId.trim()) ? params.sessionId.trim() : params.cwd;
  let effectivePatch = params.patch;
  let resumedMeta: { draftId: string; keptParkedCount: number; updatedCount: number; droppedCount: number } | undefined;
  const resumeDirective = parseResumePatchInput(params.patch);
  if (resumeDirective) {
    const existingDraft = parkedPatchStore.get(effectiveSessionId, resumeDirective.draftId);
    if (!existingDraft) {
      throw new Error(`Edit rejected: unknown or expired parked draft '${resumeDirective.draftId}'; no files were written.`);
    }
    const merged = mergeResumedPatch(existingDraft, resumeDirective, params.cwd);
    effectivePatch = merged.mergedPatch;
    resumedMeta = {
      draftId: existingDraft.id,
      keptParkedCount: merged.keptParkedCount,
      updatedCount: merged.updatedCount,
      droppedCount: merged.droppedCount,
    };
  }
  const astExpansion = await expandAstRelationalPatch({
    cwd: params.cwd,
    patch: effectivePatch,
    sessionId: effectiveSessionId,
    signal: params.signal,
  });
  if (astExpansion.kind === "residue_parked") {
    const details: MutationDetails = {
      schemaVersion: 1,
      status: "error",
      files: [],
      changedPaths: [],
      refreshPaths: [],
      residuals: [],
      retry: { available: true, count: 0 },
      parkedDraftId: astExpansion.draft.id,
      parkedCount: astExpansion.draft.files.length,
      residue: astExpansion.residues.map(r => ({
        path: r.path,
        hash: r.hash,
        line: r.line,
        endLine: r.endLine,
        kind: r.kind,
        shape: r.shape,
        callText: r.callText,
      })),
    };
    return { text: astExpansion.text, details: fitMutationDetails(details) };
  }
  if (astExpansion.kind === "expanded") {
    effectivePatch = astExpansion.expandedPatch;
  }
  let parsed;
  try {
    parsed = parsePatch(effectivePatch);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Edit rejected: syntax_error; no files were written.\n${message}`);
  }
  if (params.checkLsp) {
    for (const section of parsed.sections) {
      if (section.fileOperation?.kind !== "delete_file") {
        section.checkLsp = true;
      }
    }
  }

  let prepared: PreparedSection[] = [];
  const sectionFailures: SectionApplyFailure[] = parsed.failures.map(failure => ({ path: failure.path, text: renderParsedSectionFailure(failure) }));
  for (const section of parsed.sections) {
    try {
      prepared.push(await prepareSection(params.cwd, section, params.signal, params.recoverAuthority, params.syntaxResolver, params.sessionId));
    } catch (error) {
      sectionFailures.push({ path: section.path, text: sectionFailureText(section.headerLine, error instanceof Error ? error.message : String(error)) });
    }
  }
  prepared = combinePreparedSections(prepared, sectionFailures);
  reserveEditReceipt(prepared, sectionFailures, params.cwd, isWarmFn);
  assertUniqueMutationPaths(prepared);

  const actionable = prepared.filter(item => item.operation !== "edit" || item.beforeNormalized !== item.afterNormalized);
  const unchanged = prepared.filter(item => item.operation === "edit" && item.beforeNormalized === item.afterNormalized);
  const fileOutcomes: FileOutcome[] = [];
  const keptUnchanged: PreparedSection[] = [];
  for (const item of unchanged) {
    if (item.outcomes.length > 0 && item.outcomes.every(outcome => outcome.status === "skipped")) {
      const attempts = recordNoChangeAttempt(item.sessionKey, item.canonicalPath);
      if (attempts >= 3) {
        fileOutcomes.push({
          path: item.display,
          status: "failed",
          operation: item.operation,
          changes: item.outcomes,
          message: sectionFailureText(
            item.section.headerLine,
            `Edit rejected: repeated_no_change; ${item.display} already matches the requested target. Stop retrying the same operation and use the fresh source coordinates if another change is needed.`,
          ),
          item,
        });
        continue;
      }
    }
    keptUnchanged.push(item);
    fileOutcomes.push({ path: item.display, status: "skipped", operation: item.operation, changes: item.outcomes, item });
  }
  fileOutcomes.push(...sectionFailures.map(failure => ({ path: failure.path, status: "failed" as const, changes: [], message: failure.text })));
  const previews: { item: PreparedSection; text: string }[] = [];
  const syntaxRefusalParts: string[] = [];
  const validationParts: string[] = [];
  const validationRows: string[] = [];
  const changedPaths: string[] = [];
  let cancelled = false;
  let parkedDraft: ParkedPatchDraft | undefined;

  // Capture warm pre-edit diagnostics BEFORE writing to disk (0 ms when cold; <= 150 ms when warm),
  // plus up to 3 warm 1-hop prod importers when an exported declaration changes (Wave E1).
  let beforeDiagsByPath = new Map<string, LspDiagnostic[]>();
  const warmImportersByEditedPath = new Map<string, string[]>();
  if (actionable.length > 0 && !params.signal?.aborted) {
    const beforeContentByPath = new Map<string, string>();
    const warmBeforePaths: string[] = [];
    const seenWarmBefore = new Set<string>();
    const pushWarmPath = (p: string) => {
      if (!seenWarmBefore.has(p)) {
        seenWarmBefore.add(p);
        warmBeforePaths.push(p);
      }
    };
    for (const item of actionable) {
      if (item.operation === "delete") continue;
      const targetPath = item.destinationPath ?? item.absolutePath;
      if (!isWarmFn(params.cwd, targetPath)) continue;
      if (!beforeContentByPath.has(targetPath)) {
        beforeContentByPath.set(targetPath, item.beforeNormalized);
        pushWarmPath(targetPath);
      }
      if (
        item.operation === "edit"
        && CODE_IMPACT_EXTS.has(extname(targetPath).toLowerCase())
        && diffExportedSignatures(targetPath, item.beforeNormalized, item.afterNormalized).kind === "breaking"
      ) {
        try {
          const projectRoot = detectProjectRoot(targetPath).root;
          const importers = findDirectImportersFast(params.cwd, targetPath, projectRoot, { deadlineMs: 20 });
          const warmImporters: string[] = [];
          for (const rel of importers) {
            const abs = resolve(params.cwd, rel);
            if (abs === targetPath) continue;
            if (!isWarmFn(params.cwd, abs)) continue;
            warmImporters.push(abs);
            pushWarmPath(abs);
            if (warmImporters.length >= 3) break;
          }
          if (warmImporters.length > 0) {
            warmImportersByEditedPath.set(targetPath, warmImporters);
          }
        } catch {}
      }
    }
    if (warmBeforePaths.length > 0) {
      const peeker = params.peekBeforeDiagnostics
        ?? ((cwd: string, filePaths: string[]) => peekWarmDiagnostics(cwd, filePaths, {
          isLspWarm: isWarmFn,
          signal: params.signal,
          contentByPath: beforeContentByPath,
        }));
      beforeDiagsByPath = await peeker(params.cwd, warmBeforePaths).catch(() => new Map<string, LspDiagnostic[]>());
    }
  }
  if (actionable.length > 0) {
    await withLocalFileMutationQueues(mutationPaths(actionable), async () => {
      const staged: StagedSection[] = [];
      const preCheckedSyntax = new Map<PreparedSection, { note?: SyntaxValidationNote; afterText: string }>();
      if (!params.signal?.aborted) {
        for (const item of actionable) {
          try {
            await revalidatePrepared([item], "before staging");
            const allowBrokenSyntax = Boolean(item.section.allowSyntax) || process.env.JEITO_ALLOW_BROKEN_SYNTAX === "1";
            if (item.operation === "edit" && !allowBrokenSyntax) {
              let gate: SyntaxValidationNote | undefined;
              let gateThrew = false;
              try {
                gate = await validateLandedSyntax({
                  path: item.destinationPath ?? item.absolutePath,
                  before: item.beforeNormalized,
                  after: item.afterNormalized,
                  signal: params.signal,
                  resolveDiagnostics: params.syntaxResolver,
                  mode: "gate",
                });
              } catch {
                gateThrew = true;
              }
              if (!gateThrew) {
                preCheckedSyntax.set(item, { note: gate, afterText: item.afterNormalized });
              }
              if (gate?.status === "worsened") {
                item.effect = "not-landed";
                item.confirmation = mutationConfirmation();
                item.confirmation.syntax = "worsened";
                item.failure = { phase: "syntax_guard", reason: "syntax_regression_refused" };
                const isolation = await isolateSyntaxCulprits(item, gate, params.syntaxResolver, params.signal);
                const refusal = renderSyntaxRefusalDetails(item, gate, isolation);
                fileOutcomes.push({
                  path: item.display,
                  status: "failed",
                  operation: item.operation,
                  changes: item.outcomes,
                  message: refusal.summary,
                  item,
                });
                syntaxRefusalParts.push(refusal.detail);
                continue;
              }
            }
            staged.push(...await stagePrepared([item]));
          } catch (error) {
            item.failure ??= { phase: "preparation", reason: "preparation_failed" };
            fileOutcomes.push({ path: item.display, status: "failed", operation: item.operation, changes: item.outcomes, message: error instanceof Error ? error.message : String(error), item });
          }
        }
      }
      if (params.signal?.aborted) {
        cancelled = true;
        await cleanupStaged(staged);
        for (const item of actionable.filter(candidate => !fileOutcomes.some(outcome => outcome.item === candidate))) {
          fileOutcomes.push({ path: item.display, status: "cancelled", operation: item.operation, changes: item.outcomes, message: "Cancelled before file landing.", item });
        }
        return;
      }
      const allowPartial = parsed.allowPartial === true;
      const isMultiSectionBatch = (parsed.sections.length + parsed.failures.length) > 1;
      const batchHasFailure =
        sectionFailures.length > 0
        || syntaxRefusalParts.length > 0
        || fileOutcomes.some(outcome => outcome.status === "failed")
        || (isMultiSectionBatch && actionable.some(item => item.outcomes.some(change => change.status === "rejected")));
      if (batchHasFailure && !allowPartial && staged.length > 0) {
        await cleanupStaged(staged);
        const validStaged: StagedSection[] = [];
        for (const entry of staged) {
          entry.item.effect = "not-landed";
          entry.item.confirmation = mutationConfirmation();
          const hasOwnRejectedHunk = entry.item.outcomes.some(change => change.status === "rejected");
          if (hasOwnRejectedHunk) {
            entry.item.failure = { phase: "preflight", reason: "hunk_rejected" };
            fileOutcomes.push({
              path: entry.item.display,
              status: "failed",
              operation: entry.item.operation,
              changes: entry.item.outcomes,
              message: "hunk_rejected (atomic batch aborted; disk untouched)",
              item: entry.item,
            });
          } else {
            validStaged.push(entry);
            entry.item.failure = { phase: "atomic_batch", reason: "aborted_atomic" };
            fileOutcomes.push({
              path: entry.item.display,
              status: "cancelled",
              operation: entry.item.operation,
              changes: entry.item.outcomes,
              message: "aborted_atomic (hunks valid — ready to re-submit once failing section is fixed)",
              item: entry.item,
            });
          }
        }
        const totalSections = parsed.sections.length + parsed.failures.length;
        if (isMultiSectionBatch && validStaged.length > 0 && validStaged.length < totalSections) {
          const rawByHeader = extractRawSectionsByHeaderLine(effectivePatch);
          const parkedFiles: ParkedPatchFile[] = [];
          for (const entry of validStaged) {
            const item = entry.item;
            const matchingRawSlices: string[] = [];
            for (const sec of parsed.sections) {
              try {
                if (canonicalMutationPath(resolvePath(params.cwd, sec.path)) === item.canonicalPath) {
                  const slice = rawByHeader.get(sec.headerLine);
                  if (slice) matchingRawSlices.push(slice);
                }
              } catch {}
            }
            const rawText = matchingRawSlices.length > 0
              ? matchingRawSlices.join("\n\n")
              : rawByHeader.get(item.section.headerLine);
            if (!rawText) continue;
            parkedFiles.push({
              canonicalPath: item.canonicalPath,
              absolutePath: item.absolutePath,
              display: item.display,
              operation: item.operation,
              ...(item.destinationPath ? { destinationPath: item.destinationPath } : {}),
              ...(item.destinationDisplay ? { destinationDisplay: item.destinationDisplay } : {}),
              beforeHash: computeTag(item.beforeNormalized),
              beforeDigest: item.beforeDigest,
              afterNormalized: item.afterNormalized,
              rawSectionText: rawText,
            });
          }
          if (parkedFiles.length > 0) {
            const failedPaths = [
              ...sectionFailures.map(f => f.path),
              ...fileOutcomes.filter(o => o.status === "failed").map(o => o.path),
            ].filter((p, idx, arr) => Boolean(p) && arr.indexOf(p) === idx);
            parkedDraft = parkedPatchStore.park({
              sessionId: effectiveSessionId,
              cwd: params.cwd,
              totalSections,
              failedPaths,
              files: parkedFiles,
            });
          }
        }
        return;
      }
      for (let index = 0; index < staged.length; index++) {
        const entry = staged[index]!;
        if (params.signal?.aborted) {
          cancelled = true;
          for (const remaining of staged.slice(index)) fileOutcomes.push({ path: remaining.item.display, status: "cancelled", operation: remaining.item.operation, changes: remaining.item.outcomes, message: "Cancelled before this file landed.", item: remaining.item });
          await cleanupStaged(staged.slice(index));
          break;
        }
        try {
          await revalidatePrepared([entry.item], "after staging");
          const committed = await commitStaged([entry], params.signal, params.sessionId);
          previews.push({ item: entry.item, text: committed });
          changedPaths.push(...landedPaths(entry.item));
          fileOutcomes.push({
            path: entry.item.display,
            status: "landed",
            operation: entry.item.operation,
            changes: entry.item.outcomes,
            item: entry.item,
            ...(entry.item.confirmation?.snapshot === "unconfirmed"
              ? { message: "post_commit_snapshot_unconfirmed" }
              : entry.item.confirmation?.presentation === "unconfirmed"
                ? { message: "post_commit_presentation_unconfirmed" }
                : {}),
          });
          if (entry.item.operation !== "delete") {
            try {
              const finalAfter = entry.item.finalText ?? entry.item.afterNormalized;
              const cachedPreCheck = preCheckedSyntax.get(entry.item);
              const syntax = cachedPreCheck && cachedPreCheck.afterText === finalAfter
                ? cachedPreCheck.note
                : await validateLandedSyntax({
                    path: entry.item.destinationPath ?? entry.item.absolutePath,
                    before: entry.item.operation === "move" ? entry.item.afterNormalized : entry.item.beforeNormalized,
                    after: finalAfter,
                    signal: params.signal,
                    resolveDiagnostics: params.syntaxResolver,
                  });
              entry.item.confirmation!.syntax = syntax?.status ?? "unavailable";
              if (syntax) {
                const [summary, ...diagnostics] = syntax.text.split("\n");
                validationRows.push(summary!);
                if (diagnostics.length) validationParts.push(diagnostics.join("\n"));
              }
            } catch {
              entry.item.confirmation!.syntax = "unconfirmed";
              validationRows.push(`Syntax ${entry.item.display}: threw after landing; diagnostics unavailable (phase=post-land, category=syntax_validation).`);
            }
          }
        } catch (error) {
          entry.item.failure ??= { phase: "precommit", reason: "revalidation_failed" };
          fileOutcomes.push({ path: entry.item.display, status: "failed", operation: entry.item.operation, changes: entry.item.outcomes, message: error instanceof Error ? error.message : String(error), item: entry.item });
        } finally {
          await cleanupStaged([entry]);
          if (entry.item.operation === "delete" && entry.item.effect === "landed") {
            await pruneEmptyParentDirs(dirname(entry.item.canonicalPath), params.cwd).catch(() => {});
          }
        }
      }
    });
  }

  const quickfixFn: QuickfixQuery = params.queryQuickfix
    ?? ((cwd, filePath, range, diagnostics, deadlineMs) => queryWarmCodeActions(cwd, filePath, range, diagnostics, deadlineMs, params.signal));

  // Multi-file LSP batch sync: notify warm language servers of ALL landed files in the batch
  // BEFORE querying per-file diagnostics so cross-file signature changes resolve atomically.
  if (!params.signal?.aborted) {
    const landedForLsp = prepared.filter(item =>
      fileOutcomes.some(file => file.item === item && file.status === "landed")
      && isWarmFn(params.cwd, item.destinationPath ?? item.absolutePath),
    );
    if (landedForLsp.length > 1) {
      const batchDocs = await Promise.all(landedForLsp.map(async item => {
        const filePath = item.destinationPath ?? item.absolutePath;
        if (item.operation === "delete") return { filePath, content: null as string | null };
        const fallback = item.operation === "move" ? item.beforeNormalized : (item.finalText ?? item.afterNormalized);
        const content = await readFile(filePath, "utf8").catch(() => fallback);
        return { filePath, content };
      }));
      await syncWarmDocuments(params.cwd, batchDocs, { signal: params.signal }).catch(() => {});
    }
  }

  // Explicit CHECK LSP: full cold-start + validation up to default deadline (30s).
  const lspRequested = prepared.filter(item => item.section.checkLsp);
  if (lspRequested.length > 0) {
    const landed = lspRequested.filter(item => fileOutcomes.some(file => file.item === item && file.status === "landed"));
    for (const item of lspRequested.filter(candidate => !landed.includes(candidate))) validationRows.push(`LSP ${item.display}: skipped; file did not land.`);
    if (landed.length > 0) {
      try {
        const paths = [...new Set(landed.map(item => item.destinationPath ?? item.absolutePath))];
        const lsp = await (params.lspValidator ?? validateLspPaths)({ cwd: params.cwd, root: params.cwd, paths, signal: params.signal });
        for (const path of paths) {
          const file = lsp.files.find(result => result.path === path);
          const item = landed.find(candidate => (candidate.destinationPath ?? candidate.absolutePath) === path)!;
          await recordLspOutcome({
            cwd: params.cwd,
            item,
            path,
            file,
            beforeDiags: beforeDiagsByPath.get(path),
            allowQuickfix: Boolean(params.queryQuickfix) || isWarmFn(params.cwd, path),
            quickfixFn,
            warmAuto: false,
            validationRows,
            validationParts,
          });
        }
      } catch {
        for (const item of landed) {
          item.confirmation!.lsp = "unconfirmed";
          validationRows.push(`LSP ${item.destinationDisplay ?? item.display}: threw after landing; diagnostics unavailable (phase=post-land, category=lsp_validation).`);
        }
      }
    }
  }

  // Automatic inline LSP: check landed code files whenever their server is already warm
  // OR uses a fast turn-scoped native backend (tsrs / ty / pyrefly / zls) that boots inline.
  let warmLspConsumerErrors: WarmLspConsumerError[] = [];
  const autoInline = selectAutoInlineLspTargets(prepared, fileOutcomes, params.cwd, params.isLspWarm, isWarmFn);
  const warmAutoItems = autoInline.items;
  if (warmAutoItems.length > 0 && !params.signal?.aborted) {
    try {
      const editedPaths = [...new Set(warmAutoItems.map(item => item.destinationPath ?? item.absolutePath))];
      const editedSet = new Set(editedPaths);
      const importerPaths: string[] = [];
      for (const ep of editedPaths) {
        for (const imp of warmImportersByEditedPath.get(ep) ?? []) {
          if (!editedSet.has(imp) && !importerPaths.includes(imp) && importerPaths.length < 3) {
            importerPaths.push(imp);
          }
        }
      }
      const allWarmPaths = [...editedPaths, ...importerPaths];
      const lsp = await (params.lspValidator ?? validateLspPaths)({ cwd: params.cwd, root: params.cwd, paths: allWarmPaths, signal: params.signal, deadlineMs: autoInline.deadlineMs });
      for (const path of editedPaths) {
        const file = lsp.files.find(result => result.path === path);
        const item = warmAutoItems.find(candidate => (candidate.destinationPath ?? candidate.absolutePath) === path)!;
        await recordLspOutcome({
          cwd: params.cwd,
          item,
          path,
          file,
          beforeDiags: beforeDiagsByPath.get(path),
          allowQuickfix: true,
          quickfixFn,
          warmAuto: true,
          validationRows,
          validationParts,
        });
      }
      if (importerPaths.length > 0) {
        warmLspConsumerErrors = extractNewWarmLspErrors({
          cwd: params.cwd,
          importerPaths,
          lspFiles: lsp.files,
          beforeDiagsByPath,
          canonicalFn: canonicalMutationPath,
        });
      }
    } catch {
      for (const item of warmAutoItems) item.confirmation!.lsp = "unconfirmed";
    }
  }

  // Unified AST-driven signature cascade (`0ms` body edits, `<35ms` breaking signature/prop/type edits)
  // + high-risk file class notes + post-edit symbol span map.
  if (previews.length > 0 && !params.signal?.aborted) {
    const customImpactFn = params.computeImpactHint;
    let consumedWarmLspErrors = false;
    const batchEditedPaths = new Set<string>();
    for (const preview of previews) {
      batchEditedPaths.add(canonicalMutationPath(preview.item.destinationPath ?? preview.item.absolutePath));
    }
    for (const outcome of fileOutcomes) {
      if (outcome.status !== "landed" || !outcome.item) continue;
      batchEditedPaths.add(canonicalMutationPath(outcome.item.canonicalPath));
      if (outcome.item.destinationPath) {
        batchEditedPaths.add(canonicalMutationPath(outcome.item.destinationPath));
      }
    }
    await Promise.all(previews.map(async preview => {
      const item = preview.item;
      if (item.operation !== "edit") return;
      const targetPath = item.destinationPath ?? item.absolutePath;
      const targetCanon = canonicalMutationPath(targetPath);
      const afterText = item.finalText ?? item.afterNormalized;
      const touchedRanges = touchedLineRangesFromOutcomes(item.outcomes, item.beforeNormalized, afterText);
      const [notes, symbolMap] = await Promise.all([
        computeHighRiskEditNotes(params.cwd, targetPath, item.display, item.beforeNormalized, afterText, params.sessionId).catch(() => [] as string[]),
        formatPostEditSymbolSpanMap(item.destinationPath ?? item.canonicalPath, afterText, touchedRanges, params.signal).catch(() => undefined),
      ]);
      let hint: string | undefined;
      if (CODE_IMPACT_EXTS.has(extname(targetPath).toLowerCase())) {
        if (customImpactFn) {
          const exportedChanged = didEditTouchExportedDeclaration(item.beforeNormalized, afterText, item.outcomes);
          hint = await customImpactFn(params.cwd, targetPath, item.display, params.signal, { exportedChanged }).catch(() => undefined);
        } else {
          const relevantWarmErrors = !consumedWarmLspErrors
            ? warmLspConsumerErrors.filter(e => e.canonicalPath !== targetCanon && !batchEditedPaths.has(e.canonicalPath))
            : [];
          if (relevantWarmErrors.length > 0) consumedWarmLspErrors = true;
          const cascade = await computeSignatureCascade({
            cwd: params.cwd,
            absolutePath: targetPath,
            canonicalPath: targetCanon,
            display: item.display,
            beforeText: item.beforeNormalized,
            afterText,
            warmLspErrors: relevantWarmErrors,
            batchEditedPaths,
            signal: params.signal,
            sessionId: params.sessionId,
          }).catch(() => undefined);
          if (cascade?.packetText) {
            if (cascade.packetText.includes("[1-Hop Break")) {
              validationParts.push(cascade.packetText);
            } else {
              hint = cascade.packetText;
            }
          }
        }
      }
      const extras = [...(symbolMap ? [symbolMap] : []), ...(hint ? [hint] : []), ...notes];
      if (extras.length > 0) preview.text = `${preview.text}\n${extras.join("\n")}`;
    }));
  }

  const hasAttention = cancelled || fileOutcomes.some(file => file.status === "failed" || file.status === "cancelled" || file.message === "post_commit_snapshot_unconfirmed" || file.changes.some(change => change.status === "rejected"));
  const paths = [...new Set(changedPaths)];
  previews.push(...keptUnchanged.map(item => ({ item, text: renderUnchangedResult(item) })).filter(preview => preview.text));
  // EXP-05 Irrecoverability Priority: deduplicated/compacted diagnostics (syntax/LSP)
  // MUST pack ahead of self-echo previews so agents are never blinded by `text budget`.
  const compactedValidation = validationParts
    .map(raw => compactDiagnosticBlock(raw))
    .filter(entry => entry.text.length > 0);
  const nonEmptySyntaxRefusals = syntaxRefusalParts.filter(part => part.length > 0);
  let text: string;
  if (nonEmptySyntaxRefusals.length > 0) {
    // Piece 1B: Un-Truncatable Top-of-Card Syntax Diagnostic Budget.
    // Reserve up to 1,200 tokens at the VERY TOP (ahead of renderEditReceipt hunk-echo tables)
    // so 20+ hunk batches NEVER clip or withhold the culprit hunk, error line, >>> proposed window, or [path#HASH].
    const topCard = packTopSyntaxRefusalCard(nonEmptySyntaxRefusals, 1_200);
    const otherParts: Array<{ item?: PreparedSection; text: string; isValidation: boolean }> = [
      ...compactedValidation.map(entry => ({ text: entry.text, isValidation: true })),
      ...previews.map(preview => ({ item: preview.item, text: preview.text, isValidation: false })),
    ];
    const receiptFull = renderEditReceipt(fileOutcomes, validationRows, new Set(previews.map(preview => preview.item)));
    const receiptCompact = fits(topCard, receiptFull)
      ? receiptFull
      : renderEditReceipt(fileOutcomes, validationRows, new Set(previews.map(preview => preview.item)), false, 6);
    const baseWithTop = fits(topCard, receiptCompact)
      ? `${topCard}\n\n${receiptCompact}`
      : topCard;
    const included: typeof otherParts = [];
    let anyWithheld = compactedValidation.some(entry => entry.truncated);
    for (const part of otherParts) {
      const candidate = [...included, part].map(entry => entry.text).join("\n\n");
      if (fits(baseWithTop, candidate)) {
        included.push(part);
      } else if (part.isValidation) {
        const trimmed = truncateDiagnosticToFit(baseWithTop, included.map(entry => entry.text), part.text);
        if (trimmed) included.push({ ...part, text: trimmed });
        anyWithheld = true;
      } else {
        anyWithheld = true;
      }
    }
    const shownItems = new Set(included.filter(entry => entry.item).map(entry => entry.item!));
    const finalReceipt = fits(topCard, renderEditReceipt(fileOutcomes, validationRows, new Set(previews.map(preview => preview.item).filter(item => !shownItems.has(item)))))
      ? renderEditReceipt(fileOutcomes, validationRows, new Set(previews.map(preview => preview.item).filter(item => !shownItems.has(item))))
      : receiptCompact;
    const finalMinimum = fits(topCard, finalReceipt) ? `${topCard}\n\n${finalReceipt}` : topCard;
    const composed = composeMutationText(finalMinimum, included.map(entry => entry.text).join("\n\n"));
    text = withTextBudgetNote(composed, anyWithheld || included.length < otherParts.length);
  } else {
    const parts: Array<{ item?: PreparedSection; text: string; isValidation: boolean }> = [
      ...compactedValidation.map(entry => ({ text: entry.text, isValidation: true })),
      ...previews.map(preview => ({ item: preview.item, text: preview.text, isValidation: false })),
    ];
    const included: typeof parts = [];
    let anyWithheld = compactedValidation.some(entry => entry.truncated);
    const worst = renderEditReceipt(fileOutcomes, validationRows, new Set(previews.map(preview => preview.item)));
    for (const part of parts) {
      const candidate = [...included, part].map(entry => entry.text).join("\n\n");
      if (fits(worst, candidate)) {
        included.push(part);
      } else if (part.isValidation) {
        // Truncate diagnostic tail rather than dropping diagnostics all-or-nothing.
        const trimmed = truncateDiagnosticToFit(worst, included.map(entry => entry.text), part.text);
        if (trimmed) {
          included.push({ ...part, text: trimmed });
        }
        anyWithheld = true;
      } else {
        anyWithheld = true;
      }
    }
    const shownItems = new Set(included.filter(entry => entry.item).map(entry => entry.item!));
    const minimum = renderEditReceipt(fileOutcomes, validationRows, new Set(previews.map(preview => preview.item).filter(item => !shownItems.has(item))));
    const composed = composeMutationText(minimum, included.map(entry => entry.text).join("\n\n"));
    text = withTextBudgetNote(composed, anyWithheld || included.length < parts.length);
  }
  const compactFiles = projectMutationFiles(fileOutcomes, true);

  if (parkedDraft) {
    const parkBanner = formatParkedDraftBanner(parkedDraft);
    text = `${parkBanner}\n\n${text}`;
  } else if (resumedMeta && paths.length > 0) {
    parkedPatchStore.delete(effectiveSessionId, resumedMeta.draftId);
    const dropPart = resumedMeta.droppedCount > 0 ? `, ${resumedMeta.droppedCount} dropped` : "";
    const resumeBanner = `[Resumed ${resumedMeta.draftId} · ${resumedMeta.keptParkedCount} parked + ${resumedMeta.updatedCount} updated section(s) committed${dropPart}]`;
    text = `${resumeBanner}\n${text}`;
  }
  // Record full post-mutation row authority (1..lineCount) on every landed edit/move receipt.
  compactFiles.forEach((file, index) => {
    const outcome = fileOutcomes[index]!;
    const item = outcome.item;
    if (!item || outcome.status !== "landed" || file.confirmation.snapshot !== "recorded") return;
    if (item.operation === "edit" || item.operation === "move") {
      const landedText = item.operation === "move" ? item.beforeNormalized : (item.finalText ?? item.afterNormalized);
      const lineCount = splitLogicalLines(landedText).lines.length;
      const tag = computeTag(landedText);
      const digest = computeDigest(landedText);
      file.seen = [{ tag, digest, intervals: lineCount > 0 ? [{ start: 1, end: lineCount }] : [] }];
    }
  });

  const details: MutationDetails = {
    schemaVersion: 1,
    status: hasAttention ? (paths.length ? "partial" : "error") : "success",
    files: compactFiles,
    changedPaths: paths,
    refreshPaths: paths,
    residuals: [],
    retry: { available: false, count: 0 },
    ...(cancelled ? { cancelled: true } : {}),
    ...(parkedDraft ? { parkedDraftId: parkedDraft.id, parkedCount: parkedDraft.files.length } : {}),
    ...(resumedMeta && paths.length > 0 ? { resumedDraftId: resumedMeta.draftId } : {}),
    ...(lspRequested.length > 0 && (() => {
      const explicitLanded = lspRequested.filter(item => fileOutcomes.some(file => file.item === item && file.status === "landed"));
      return explicitLanded.length > 0 && explicitLanded.every(item => item.confirmation?.lsp === "clean");
    })() ? { lspClean: true } : {}),
  };
  return { text, details: fitMutationDetails(details) };
}

function compactDiagnosticBlock(rawText: string, maxDistinct = 15, maxBytes = 12_000): { text: string; truncated: boolean } {
  const rawLines = rawText.replace(/\r\n?/g, "\n").split("\n").map(line => line.trimEnd()).filter(line => line.length > 0);
  if (rawLines.length === 0) return { text: "", truncated: false };
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const line of rawLines) {
    const prev = counts.get(line) ?? 0;
    if (prev === 0) order.push(line);
    counts.set(line, prev + 1);
  }
  const out: string[] = [];
  let truncated = false;
  let distinctIncluded = 0;
  let usedBytes = 0;
  for (const line of order) {
    const count = counts.get(line)!;
    const isHeader = count === 1 && distinctIncluded === 0 && /:\s*$/.test(line);
    if (!isHeader && distinctIncluded >= maxDistinct) {
      truncated = true;
      break;
    }
    const formatted = count > 1 ? `${count}× ${line}` : line;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
    if (out.length > 0 && usedBytes + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    out.push(formatted);
    usedBytes += lineBytes;
    if (!isHeader) distinctIncluded++;
  }
  if (truncated) {
    const omitted = Math.max(0, order.length - out.length);
    if (omitted > 0) out.push(`… (+${omitted} more distinct diagnostic line(s) omitted)`);
  }
  return { text: out.join("\n"), truncated };
}

function truncateDiagnosticToFit(worst: string, existingTexts: string[], blockText: string): string | undefined {
  const lines = blockText.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const trial = [...existingTexts, [...kept, line, "… (diagnostics truncated to text budget)"].join("\n")].join("\n\n");
    if (!fits(worst, trial)) break;
    kept.push(line);
  }
  if (kept.length === 0) return undefined;
  return [...kept, "… (diagnostics truncated to text budget)"].join("\n");
}

function lspDiagKey(diagnostic: { severity?: number; message?: string; code?: unknown }): string {
  return `${diagnostic.code ?? ""}:${diagnostic.severity ?? ""}:${diagnostic.message ?? ""}`;
}

function diffLspDiagnostics(
  before: LspDiagnostic[],
  after: LspDiagnostic[],
): { introduced: LspDiagnostic[]; resolvedCount: number; preExistingCount: number } {
  const remaining = new Map<string, number>();
  for (const diag of before) {
    const key = lspDiagKey(diag);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const introduced: LspDiagnostic[] = [];
  let preExistingCount = 0;
  for (const diag of after) {
    const key = lspDiagKey(diag);
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      remaining.set(key, count - 1);
      preExistingCount++;
    } else {
      introduced.push(diag);
    }
  }
  let resolvedCount = 0;
  for (const count of remaining.values()) resolvedCount += count;
  return { introduced, resolvedCount, preExistingCount };
}

async function recordLspOutcome(input: {
  cwd: string;
  item: PreparedSection;
  path: string;
  file: LspFileResult | undefined;
  beforeDiags: LspDiagnostic[] | undefined;
  allowQuickfix: boolean;
  quickfixFn: QuickfixQuery;
  warmAuto: boolean;
  validationRows: string[];
  validationParts: string[];
}): Promise<void> {
  const { cwd, item, path, file, beforeDiags, allowQuickfix, quickfixFn, warmAuto, validationRows, validationParts } = input;
  const display = item.destinationDisplay ?? item.display;
  const status = ["diagnostics", "clean", "unconfirmed", "unsupported", "unavailable", "skipped"].includes(file?.status ?? "") ? file!.status : "unconfirmed";
  item.confirmation!.lsp = status;
  const after = (file?.diagnostics ?? []) as LspDiagnostic[];

  const formatWithQuickfix = async (diags: LspDiagnostic[]): Promise<string[]> => {
    const fixes = allowQuickfix
      ? await Promise.all(diags.slice(0, 3).map(d => quickfixFn(cwd, path, d.range, [d], QUICKFIX_DEADLINE_MS).catch(() => undefined)))
      : [];
    return diags.map((diag, idx) => formatLspDiagnostic(display, diag, fixes[idx]));
  };

  if (beforeDiags !== undefined && (status === "diagnostics" || status === "clean")) {
    const { introduced, resolvedCount, preExistingCount } = diffLspDiagnostics(beforeDiags, after);
    const resolvedPart = resolvedCount > 0 ? `✓ ${resolvedCount} error(s) resolved` : "";
    const prePart = preExistingCount > 0 ? ` (${preExistingCount} pre-existing unchanged)` : "";
    if (introduced.length > 0) {
      validationRows.push(`LSP ${display}: diagnostics; ${introduced.length} new error(s)${resolvedPart ? `, ${resolvedPart}` : ""}${prePart}.`);
      const formatted = await formatWithQuickfix(introduced);
      const detailLines = [file?.note, ...formatted].filter(Boolean);
      if (detailLines.length) validationParts.push(detailLines.join("\n"));
    } else if (resolvedCount > 0) {
      validationRows.push(`LSP ${display}: ${resolvedPart}${prePart}.`);
    } else if (preExistingCount > 0) {
      validationRows.push(`LSP ${display}: diagnostics; 0 new${prePart}.`);
    } else if (!warmAuto) {
      validationRows.push(`LSP ${display}: clean (0 errors).`);
    }
    return;
  }

  if (warmAuto) {
    if (status === "diagnostics" && after.length > 0) {
      validationRows.push(`LSP ${display}: diagnostics; ${after.length} diagnostic(s).`);
      const formatted = await formatWithQuickfix(after);
      validationParts.push(formatted.join("\n"));
    }
    return;
  }

  if (status === "clean") {
    validationRows.push(`LSP ${display}: clean (0 errors).`);
  } else {
    validationRows.push(`LSP ${display}: ${status}${status === "diagnostics" ? `; ${after.length} diagnostic(s)` : ""}.`);
  }
  if (status !== "clean" && file) {
    const formatted = status === "diagnostics" && after.length > 0 ? await formatWithQuickfix(after) : [];
    const detailLines = [file.note, ...formatted].filter(Boolean);
    if (detailLines.length) validationParts.push(detailLines.join("\n"));
  }
}

function formatLspDiagnostic(
  display: string,
  diagnostic: { severity?: number; message?: string; range?: unknown; source?: string; code?: unknown },
  quickfixTitle?: string,
): string {
  const start = (diagnostic.range as { start?: { line?: number } } | undefined)?.start;
  const line = typeof start?.line === "number" ? `:${start.line + 1}` : "";
  const rawCode = diagnostic.code;
  const codeText = rawCode === undefined || rawCode === null || rawCode === ""
    ? ""
    : diagnostic.source === "typescript" && typeof rawCode === "number"
      ? ` [TS${rawCode}]`
      : ` [${rawCode}]`;
  const fixText = quickfixTitle ? ` · fix: ${quickfixTitle}` : "";
  return `${display}${line}: severity ${diagnostic.severity ?? "?"}${codeText}: ${diagnostic.message ?? "diagnostic"}${fixText}`;
}

async function getGitCochangeTable(cwd: string): Promise<Map<string, Map<string, number>>> {
  const now = Date.now();
  const cached = gitCochangeCache.get(cwd);
  if (cached && now - cached.at <= GIT_COCHANGE_TTL_MS) return cached.pairs;
  const pairs = new Map<string, Map<string, number>>();
  try {
    const { stdout } = await execFileP(
      "git",
      ["log", "-n", "60", "--name-only", "--pretty=format:---"],
      { cwd, timeout: 250, maxBuffer: 512 * 1024 },
    );
    for (const block of stdout.split("---")) {
      const files = [...new Set(block.split(/\r?\n/).map(line => line.trim().replace(/\\/g, "/")).filter(Boolean))];
      if (files.length < 2 || files.length > 25) continue;
      for (let i = 0; i < files.length; i++) {
        const a = files[i]!;
        let map = pairs.get(a);
        if (!map) { map = new Map(); pairs.set(a, map); }
        for (let j = 0; j < files.length; j++) {
          if (i === j) continue;
          const b = files[j]!;
          map.set(b, (map.get(b) ?? 0) + 1);
        }
      }
    }
    gitCochangeCache.set(cwd, { at: now, pairs });
  } catch (err: any) {
    // Cache empty map when not a git repo (exit 128), but never poison cache on a transient timeout.
    if (!err?.killed && err?.code === 128) gitCochangeCache.set(cwd, { at: now, pairs });
  }
  return pairs;
}

export function didEditTouchExportedDeclaration(
  beforeText: string,
  afterText: string,
  outcomes?: readonly ChangeOutcome[],
): boolean {
  const beforeLines = splitLogicalLines(beforeText).lines;
  const applied = (outcomes ?? []).filter(
    (outcome): outcome is Extract<ChangeOutcome, { status: "accepted" | "repaired" }> =>
      outcome.status === "accepted" || outcome.status === "repaired",
  );
  if (applied.length > 0) {
    for (const outcome of applied) {
      const { hunk } = outcome;
      const oldSlice = hunk.kind === "insert"
        ? []
        : beforeLines.slice(Math.max(0, hunk.start - 1), Math.min(beforeLines.length, hunk.end));
      const newSlice = hunk.kind === "delete" ? [] : (hunk.body ?? []);
      let prefix = 0;
      while (prefix < oldSlice.length && prefix < newSlice.length && oldSlice[prefix] === newSlice[prefix]) prefix++;
      let oldEnd = oldSlice.length;
      let newEnd = newSlice.length;
      while (oldEnd > prefix && newEnd > prefix && oldSlice[oldEnd - 1] === newSlice[newEnd - 1]) {
        oldEnd--;
        newEnd--;
      }
      for (let i = prefix; i < oldEnd; i++) {
        if (EXPORTED_DECLARATION_RE.test(oldSlice[i]!)) return true;
      }
      for (let i = prefix; i < newEnd; i++) {
        if (EXPORTED_DECLARATION_RE.test(newSlice[i]!)) return true;
      }
    }
    return false;
  }
  const afterLines = splitLogicalLines(afterText).lines;
  let prefix = 0;
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) prefix++;
  let oldEnd = beforeLines.length;
  let newEnd = afterLines.length;
  while (oldEnd > prefix && newEnd > prefix && beforeLines[oldEnd - 1] === afterLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  for (let i = prefix; i < oldEnd; i++) {
    if (EXPORTED_DECLARATION_RE.test(beforeLines[i]!)) return true;
  }
  for (let i = prefix; i < newEnd; i++) {
    if (EXPORTED_DECLARATION_RE.test(afterLines[i]!)) return true;
  }
  return false;
}

export async function computePostEditImpactHint(
  cwd: string,
  absolutePath: string,
  _display: string,
  signal?: AbortSignal,
  options?: { exportedChanged?: boolean },
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  const relEdited = relative(cwd, absolutePath).replace(/\\/g, "/");
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");
  const editedNorm = norm(relEdited);

  const depsPromise = (async (): Promise<string[]> => {
    const callers = new Set<string>();
    try {
      const fast = findDirectImportersFast(cwd, absolutePath, detectProjectRoot(absolutePath).root, { deadlineMs: 40 });
      for (const importer of fast) callers.add(basename(importer));
    } catch {
      // Best-effort fallback never fails edit.
    }
    return [...callers];
  })();

  const cochangePromise = (async (): Promise<string[]> => {
    const pairs = await getGitCochangeTable(cwd);
    const neighbors = pairs.get(editedNorm);
    if (!neighbors) return [];
    return [...neighbors.entries()]
      .filter(([file, count]) => count >= 2 && (!CODE_EDGE_EXTS.has(extname(file).toLowerCase()) || areCompatibleCodeLanguages(absolutePath, file)))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([file]) => basename(file));
  })();

  let timer: NodeJS.Timeout | undefined;
  const raced = await Promise.race([
    Promise.all([depsPromise, cochangePromise]).then(res => res),
    new Promise<null>(res => { timer = setTimeout(() => res(null), IMPACT_HINT_DEADLINE_MS); timer.unref?.(); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
  if (!raced) return undefined;

  const [dependents, cochanges] = raced;
  const parts: string[] = [];
  if (options?.exportedChanged && dependents.length > 0) {
    const shown = dependents.slice(0, 3).join(", ");
    const extra = dependents.length > 3 ? `, +${dependents.length - 3}` : "";
    parts.push(`exported contract changed — verify callers: ${shown}${extra}`);
  } else if (dependents.length >= 2) {
    const shown = dependents.slice(0, 2).join(", ");
    const extra = dependents.length > 2 ? `, +${dependents.length - 2}` : "";
    parts.push(`${dependents.length} dependents (${shown}${extra})`);
  }
  if (cochanges.length > 0) {
    parts.push(`cochanges: ${cochanges.join(", ")}`);
  }
  return parts.length > 0 ? `  [impact: ${parts.join(" · ")}]` : undefined;
}

const MIGRATION_FILE_RE = /(?:^|\/)migrations?\/.*\.(?:sql|go|ts|js|py)$/i;
const GENERATED_MARKER_RE = /(?:Code generated\b[^\n]*DO NOT EDIT|@generated\b)/i;

async function isPathCommittedInGitHead(cwd: string, absolutePath: string): Promise<boolean> {
  try {
    const top = await execFileP("git", ["rev-parse", "--show-toplevel"], {
      cwd: dirname(absolutePath),
      timeout: 350,
      maxBuffer: 64 * 1024,
    });
    const gitRoot = top.stdout.trim();
    if (!gitRoot) return false;
    const canonRoot = await realpath(gitRoot).catch(() => gitRoot);
    const canonFile = await realpath(absolutePath).catch(() => absolutePath);
    const repoRel = relative(canonRoot, canonFile).replace(/\\/g, "/");
    if (!repoRel || repoRel.startsWith("../")) return false;
    await execFileP("git", ["cat-file", "-e", `HEAD:${repoRel}`], {
      cwd: canonRoot,
      timeout: 350,
      maxBuffer: 64 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

async function computeHighRiskEditNotes(
  cwd: string,
  absolutePath: string,
  display: string,
  beforeText: string,
  afterText: string,
  sessionId?: string,
): Promise<string[]> {
  const notes: string[] = [];
  const normalizedRel = display.replace(/\\/g, "/");
  const normalizedAbs = absolutePath.replace(/\\/g, "/");
  if (MIGRATION_FILE_RE.test(normalizedRel) || MIGRATION_FILE_RE.test(normalizedAbs)) {
    if (await isPathCommittedInGitHead(cwd, absolutePath)) {
      notes.push(`[Note: ${display} already exists in HEAD; editing a committed migration in place will not re-run on already-upgraded databases — verify upgrade behavior from the prior schema.]`);
    }
  }
  const firstFiveBefore = splitLogicalLines(beforeText).lines.slice(0, 5).join("\n");
  const firstFiveAfter = splitLogicalLines(afterText).lines.slice(0, 5).join("\n");
  if (GENERATED_MARKER_RE.test(firstFiveBefore) || GENERATED_MARKER_RE.test(firstFiveAfter)) {
    notes.push(`[Note: ${display} is marked generated; hand edits may be overwritten on regeneration.]`);
  }
  notes.push(...computeInlineEditGuardrailNotes({
    cwd,
    absolutePath,
    display,
    beforeText,
    afterText,
    sessionId,
  }));
  const adrNotes = computeUnreadGoverningAdrNotes({
    cwd,
    absolutePath,
    display,
    sessionId,
  });
  notes.push(...adrNotes);
  return notes;
}

const GOVERNING_ADR_SHOWN_BY_SESSION = new Map<string, Set<string>>();
const NORMATIVE_ADR_LINE_RE = /\b(?:MUST(?:\s+NOT)?|never|invariant|shall\s+not|forbidden|do\s+not\s+ever|required\s+to)\b/i;
const GOVERNING_DOC_PATH_RE = /(?:^|\/)docs\/(?:decisions|adrs?|design|contracts?)\//i;
const ROUTER_DOC_BASENAME_RE = /^(?:agents|readme|claude|contributing)\.md$/i;

export function resetGoverningAdrNotesShown(sessionId?: string): void {
  if (sessionId !== undefined) {
    GOVERNING_ADR_SHOWN_BY_SESSION.delete(sessionId || "__default__");
  } else {
    GOVERNING_ADR_SHOWN_BY_SESSION.clear();
  }
}

function extractNormativeDocLines(rawText: string, maxLines = 2): Array<{ line: number; text: string }> {
  const normalized = normalizeToLF(stripBom(rawText).text);
  const lines = normalized.split("\n");
  let inFrontmatter = lines[0]?.trim() === "---";
  let inFence = false;
  const out: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (inFrontmatter) {
      if (i > 0 && (trimmed === "---" || trimmed === "...")) inFrontmatter = false;
      continue;
    }
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || trimmed.startsWith("#")) continue;
    if (NORMATIVE_ADR_LINE_RE.test(trimmed)) {
      const clean = trimmed.replace(/^[-*]\s+/, "").slice(0, 160);
      out.push({ line: i + 1, text: clean });
      if (out.length >= maxLines) break;
    }
  }
  return out;
}

function computeUnreadGoverningAdrNotes(params: {
  cwd: string;
  absolutePath: string;
  display: string;
  sessionId?: string;
}): string[] {
  if (!CODE_IMPACT_EXTS.has(extname(params.absolutePath).toLowerCase())) return [];
  if (isTestLikePath(params.display) || isTestLikePath(params.absolutePath)) return [];
  let canonCode: string;
  try {
    canonCode = canonicalMutationPath(params.absolutePath);
  } catch {
    return [];
  }
  const projectRoot = detectProjectRoot(canonCode).root;
  const reverseDocs = findReverseMarkdownDocs({
    cwd: params.cwd,
    canonicalPath: canonCode,
    projectRoot,
    includeBacktickCitations: false,
  });
  if (reverseDocs.length === 0) return [];
  const sessKey = (params.sessionId && params.sessionId.trim()) ? params.sessionId.trim() : `cwd:${params.cwd}`;
  const seenLedger = getSessionSeenLedger(params.sessionId ?? sessKey);
  let shownSet = GOVERNING_ADR_SHOWN_BY_SESSION.get(sessKey);
  if (!shownSet) {
    if (GOVERNING_ADR_SHOWN_BY_SESSION.size >= 32) {
      const oldest = GOVERNING_ADR_SHOWN_BY_SESSION.keys().next().value;
      if (oldest !== undefined) GOVERNING_ADR_SHOWN_BY_SESSION.delete(oldest);
    }
    shownSet = new Set<string>();
    GOVERNING_ADR_SHOWN_BY_SESSION.set(sessKey, shownSet);
  }
  const out: string[] = [];
  for (const doc of reverseDocs) {
    if (doc.authorityRole === "historical") continue;
    const base = basename(doc.canonicalPath);
    if (ROUTER_DOC_BASENAME_RE.test(base)) continue;
    const relDoc = toDisplayRel(params.cwd, doc.canonicalPath);
    const isGoverning = doc.linkKind === "frontmatter_code" || doc.authorityRole === "adr" || GOVERNING_DOC_PATH_RE.test(relDoc);
    if (!isGoverning) continue;
    if (seenLedger.has(doc.canonicalPath) || shownSet.has(doc.canonicalPath)) continue;
    try {
      const raw = readFileSync(doc.canonicalPath, "utf8");
      const clauses = extractNormativeDocLines(raw, 2);
      if (clauses.length === 0) continue;
      const normalized = normalizeToLF(stripBom(raw).text);
      const snap = snapshots.record(doc.canonicalPath, normalized, clauses.map(c => c.line));
      shownSet.add(doc.canonicalPath);
      const clauseLines = clauses.map(c => `  L${c.line}: ${c.text}`);
      out.push(`[Governing doc · ${relDoc}#${snap.tag}]\n${clauseLines.join("\n")}`);
      if (out.length >= 2) break;
    } catch {}
  }
  return out;
}

// A conservative byte envelope: each UTF-8 byte requires at most one BPE token.
// Every variable mandatory row is charged before staging. A refusal never silently
// shrinks the requested batch.
function reserveEditReceipt(
  items: PreparedSection[],
  failures: SectionApplyFailure[],
  cwd: string,
  isWarmFn: (cwd: string, filePath: string) => boolean,
): void {
  const hypothetical: FileOutcome[] = items.map(item => ({ path: item.display, operation: item.operation, status: "landed", changes: item.outcomes, message: "post_commit_snapshot_unconfirmed", item }));
  hypothetical.push(...failures.map(failure => ({ path: failure.path, status: "failed" as const, changes: [], message: failure.text })));
  const validation = items.flatMap(item => [
    `Syntax ${item.display}: threw after landing; diagnostics unavailable (phase=post-land, category=syntax_validation).`,
    ...(item.section.checkLsp || (item.operation !== "delete" && isWarmFn(cwd, item.destinationPath ?? item.absolutePath))
      ? [`LSP ${item.destinationDisplay ?? item.display}: diagnostics; 999999999 new error(s), ✓ 999999999 error(s) resolved (999999999 pre-existing unchanged).`]
      : []),
  ]);
  const text = renderEditReceipt(hypothetical, validation, new Set(), true);
  const files = projectMutationFiles(hypothetical, false);
  for (const file of files) {
    file.effect = "final-state-unconfirmed";
    file.message = "\u0001".repeat(160);
    file.phase = "rollback-unconfirmed"; file.reason = "destination_changed_after_preflight";
    file.confirmation = mutationConfirmation();
    for (const change of file.changes) {
      change.application = "prepared-only";
      if (change.island) change.coordinates = Array.from({ length: 4 }, () => ({ start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER }));
    }
    file.delta = { comparison: "complete", basis: "captured-before/final", added: Number.MAX_SAFE_INTEGER, removed: Number.MAX_SAFE_INTEGER, totalGroups: Number.MAX_SAFE_INTEGER, retainedGroups: Number.MAX_SAFE_INTEGER, omittedGroups: Number.MAX_SAFE_INTEGER, retention: "unavailable", reason: "X".repeat(32), groups: [], writtenBasis: "operation/final-content", writtenTotal: Number.MAX_SAFE_INTEGER, writtenRetained: Number.MAX_SAFE_INTEGER, writtenOmitted: Number.MAX_SAFE_INTEGER, writtenRetention: "unavailable", writtenReason: "X".repeat(32), writtenRows: [] } satisfies Required<MutationDelta>;
    file.hash = file.beforeHash = "FFFFFFFF";
    file.digest = file.beforeDigest = "F".repeat(64);
    file.bytes = { changed: false, before: { length: Number.MAX_SAFE_INTEGER, bom: false, eol: { lf: Number.MAX_SAFE_INTEGER, crlf: Number.MAX_SAFE_INTEGER, cr: Number.MAX_SAFE_INTEGER }, eofNewline: false, lossy: false }, after: { length: Number.MAX_SAFE_INTEGER, bom: false, eol: { lf: Number.MAX_SAFE_INTEGER, crlf: Number.MAX_SAFE_INTEGER, cr: Number.MAX_SAFE_INTEGER }, eofNewline: false, lossy: false } };
  }
  try {
    reserveMutationResult(
      `${text}\n${MUTATION_WARNING}\n${items.map(item => `failed ${item.display}: final-state-unconfirmed; restored-after-failure; not-landed; unchanged-at-preparation`).join("\n")}`,
      { schemaVersion: 1, status: "partial", files, changedPaths: items.flatMap(item => landedPaths(item)), refreshPaths: items.flatMap(item => landedPaths(item)), residuals: [], retry: { available: false, count: 0 }, cancelled: true, parkedDraftId: "patch_draft_999", parkedCount: 99, resumedDraftId: "patch_draft_999", lspClean: true, residue: [] } satisfies Required<MutationDetails>,
    );
  } catch {
    throw new Error("Edit rejected: receipt_cannot_fit; no files were written. Split the invocation by file or operation and retry.");
  }
}

interface AuthoredHunkGroup {
  /** 0-based index among active authored hunks (1-based for display: #1, #2, ...). */
  index: number;
  label: string;
  islands: TargetIsland[];
  outcomes: Array<Extract<ChangeOutcome, { status: "accepted" | "repaired" }>>;
  beforeSpan: { start: number; end: number };
  outputSpan: { start: number; end: number };
}

interface CulpritHunkInfo {
  group: AuthoredHunkGroup;
  addedErrors: number;
  firstDiag?: SyntaxDiagnostic;
  proposedLines?: string[];
}

interface SyntaxCulpritIsolation {
  groups: AuthoredHunkGroup[];
  culprits: CulpritHunkInfo[];
  cleanIndices: number[];
}

function formatConcreteHunkLabel(hunk: ConcreteHunk): string {
  if (hunk.kind === "replace") return hunk.start === hunk.end ? `REPLACE ${hunk.start}` : `REPLACE ${hunk.start}..${hunk.end}`;
  if (hunk.kind === "delete") return hunk.start === hunk.end ? `DELETE ${hunk.start}` : `DELETE ${hunk.start}..${hunk.end}`;
  if (hunk.position === "head") return "INSERT AT START";
  if (hunk.position === "tail") return "INSERT AT END";
  return `INSERT ${hunk.position.toUpperCase()} ${"lineNumber" in hunk ? hunk.lineNumber : 1}`;
}

function formatAuthoredHunkLabel(hunk: Hunk | undefined, fallbackOutcomes: ReadonlyArray<Extract<ChangeOutcome, { status: "accepted" | "repaired" }>>): string {
  if (hunk) {
    if (hunk.kind === "replace" || hunk.kind === "delete" || hunk.kind === "insert") return formatConcreteHunkLabel(hunk);
    if (hunk.kind === "block_replace") return `REPLACE BLOCK AT ${hunk.anchor}`;
    if (hunk.kind === "block_delete") return `DELETE BLOCK AT ${hunk.anchor}`;
    if (hunk.kind === "block_insert_before") return `INSERT BEFORE BLOCK AT ${hunk.anchor}`;
    if (hunk.kind === "block_insert_after") return `INSERT AFTER BLOCK AT ${hunk.anchor}`;
    if (hunk.kind === "symbol_replace") return `REPLACE SYMBOL ${hunk.symbol}`;
    if (hunk.kind === "body_replace") return `REPLACE BODY ${hunk.symbol}`;
    if (hunk.kind === "symbol_delete") return `DELETE SYMBOL ${hunk.symbol}`;
    if (hunk.kind === "symbol_insert") return `INSERT ${hunk.position.toUpperCase()} SYMBOL ${hunk.symbol}`;
    if (hunk.kind === "match_replace") return "REPLACE MATCH";
  }
  return formatConcreteHunkLabel(fallbackOutcomes[0]!.hunk);
}

function formatHunkIndexRanges(oneBased: number[]): string {
  if (oneBased.length === 0) return "";
  const sorted = [...new Set(oneBased)].sort((a, b) => a - b);
  const parts: string[] = [];
  let runStart = sorted[0]!;
  let runEnd = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const value = sorted[i]!;
    if (value === runEnd + 1) {
      runEnd = value;
    } else {
      parts.push(runEnd >= runStart + 2 ? `#${runStart}..#${runEnd}` : runEnd === runStart + 1 ? `#${runStart}, #${runEnd}` : `#${runStart}`);
      runStart = value;
      runEnd = value;
    }
  }
  parts.push(runEnd >= runStart + 2 ? `#${runStart}..#${runEnd}` : runEnd === runStart + 1 ? `#${runStart}, #${runEnd}` : `#${runStart}`);
  return parts.join(", ");
}

function clipDiagnosticRow(text: string, maxCols = MISMATCH_MAX_COLS): string {
  return text.length > maxCols ? `${text.slice(0, maxCols - 1)}…` : text;
}

function hunkBeforeSpan(hunk: ConcreteHunk, totalLines: number): { start: number; end: number } {
  const maxLine = Math.max(1, totalLines);
  const clamp = (n: number) => Math.max(1, Math.min(maxLine, n));
  if (hunk.kind === "replace" || hunk.kind === "delete") {
    return { start: clamp(hunk.start), end: clamp(hunk.end) };
  }
  if (hunk.position === "head") return { start: 1, end: 1 };
  if (hunk.position === "tail") return { start: maxLine, end: maxLine };
  const anchor = clamp("lineNumber" in hunk ? hunk.lineNumber : 1);
  return { start: anchor, end: anchor };
}

function groupActiveAuthoredHunks(item: PreparedSection): AuthoredHunkGroup[] {
  const activeOutcomes = item.outcomes.filter(
    (outcome): outcome is Extract<ChangeOutcome, { status: "accepted" | "repaired" }> =>
      outcome.status === "accepted" || outcome.status === "repaired",
  );
  if (activeOutcomes.length === 0) return [];

  // Compute post-edit output span for every island in sorted source order.
  const islandSpans = new Map<TargetIsland, { start: number; end: number }>();
  const sortedIslands = activeOutcomes
    .map(outcome => outcome.island)
    .sort((a, b) => a.sourceStartIndex - b.sourceStartIndex || a.sourceEndIndex - b.sourceEndIndex);
  let delta = 0;
  for (const island of sortedIslands) {
    const outStart = Math.max(1, island.sourceStartIndex + 1 + delta);
    const outEnd = outStart + Math.max(0, island.body.length - 1);
    islandSpans.set(island, { start: outStart, end: outEnd });
    delta += island.body.length - (island.sourceEndIndex - island.sourceStartIndex);
  }

  const totalLines = splitLogicalLines(item.beforeNormalized).lines.length;
  const byKey = new Map<string, Array<Extract<ChangeOutcome, { status: "accepted" | "repaired" }>>>();
  const order: string[] = [];
  for (const outcome of activeOutcomes) {
    const key = `${outcome.island.sectionIndex}:${outcome.island.operationIndex}`;
    const existing = byKey.get(key);
    if (existing) existing.push(outcome);
    else {
      byKey.set(key, [outcome]);
      order.push(key);
    }
  }

  return order.map((key, index) => {
    const groupOutcomes = byKey.get(key)!;
    const firstIsland = groupOutcomes[0]!.island;
    const authoredHunk = firstIsland.sectionIndex === item.section.headerLine
      ? item.section.hunks[firstIsland.operationIndex]
      : undefined;
    const label = formatAuthoredHunkLabel(authoredHunk, groupOutcomes);
    const beforeSpans = groupOutcomes.map(o => hunkBeforeSpan(o.hunk, totalLines));
    const outSpans = groupOutcomes.map(o => islandSpans.get(o.island) ?? { start: 1, end: 1 });
    return {
      index,
      label,
      islands: groupOutcomes.map(o => o.island),
      outcomes: groupOutcomes,
      beforeSpan: {
        start: Math.min(...beforeSpans.map(s => s.start)),
        end: Math.max(...beforeSpans.map(s => s.end)),
      },
      outputSpan: {
        start: Math.min(...outSpans.map(s => s.start)),
        end: Math.max(...outSpans.map(s => s.end)),
      },
    };
  });
}

async function isolateSyntaxCulprits(
  item: PreparedSection,
  gate: SyntaxValidationNote,
  syntaxResolver: SyntaxDiagnosticsResolver | undefined,
  signal: AbortSignal | undefined,
): Promise<SyntaxCulpritIsolation | undefined> {
  const groups = groupActiveAuthoredHunks(item);
  const k = groups.length;
  if (k < 2 || signal?.aborted) return undefined;

  const targetPath = item.destinationPath ?? item.absolutePath;
  const before = item.beforeNormalized;
  const fullAfter = item.afterNormalized;
  const beforeDiags = await resolveCachedSyntaxDiagnostics({
    path: targetPath,
    text: before,
    signal,
    resolveDiagnostics: syntaxResolver,
  });
  if (!beforeDiags || signal?.aborted) return undefined;

  const fullDiff = diffSyntaxDiagnostics(before, fullAfter, beforeDiags, gate.diagnostics);
  const fullNewErrors = Math.max(1, gate.newlyIntroduced ?? fullDiff.unabsorbed.length);
  const fullAfterLines = splitLogicalLines(fullAfter).lines;

  type SubsetEval = { text: string; newErrors: number; attributable: SyntaxDiagnostic[]; unabsorbed: SyntaxDiagnostic[] };
  const evalSubset = async (indices: number[]): Promise<SubsetEval | undefined> => {
    if (indices.length === 0) return { text: before, newErrors: 0, attributable: [], unabsorbed: [] };
    const subsetTargets = indices.flatMap(i => groups[i]!.islands);
    const subsetText = applyTargets(before, subsetTargets);
    const subsetDiags = await resolveCachedSyntaxDiagnostics({
      path: targetPath,
      text: subsetText,
      signal,
      resolveDiagnostics: syntaxResolver,
    });
    if (!subsetDiags || signal?.aborted) return undefined;
    const diff = diffSyntaxDiagnostics(before, subsetText, beforeDiags, subsetDiags);
    return { text: subsetText, newErrors: diff.unabsorbed.length, attributable: diff.attributable, unabsorbed: diff.unabsorbed };
  };

  const allIndices = groups.map((_, i) => i);
  let culpritIndices: number[] = [];
  const onlyMap = new Map<number, SubsetEval>();
  const exceptMap = new Map<number, SubsetEval>();
  if (k <= 10) {
    const [exceptResults, onlyResults] = await Promise.all([
      Promise.all(allIndices.map(i => evalSubset(allIndices.filter(j => j !== i)))),
      Promise.all(allIndices.map(i => evalSubset([i]))),
    ]);
    if (exceptResults.some(r => !r) || onlyResults.some(r => !r)) return undefined;
    for (let i = 0; i < k; i++) {
      exceptMap.set(i, exceptResults[i]!);
      onlyMap.set(i, onlyResults[i]!);
    }
    // 1. Leave-one-out exact isolation: if removing hunk i yields 0 new errors,
    //    hunk i alone explains the failure (preserving valid split-wrapper pairs!).
    const zeroExcept = allIndices.filter(i => exceptMap.get(i)!.newErrors === 0);
    if (zeroExcept.length === 1) {
      culpritIndices = zeroExcept;
    } else if (zeroExcept.length > 1) {
      const soloBroken = zeroExcept.filter(i => onlyMap.get(i)!.newErrors > 0);
      culpritIndices = soloBroken.length > 0 ? soloBroken : zeroExcept;
    } else {
      // 2. Multi-culprit strict error reducers: removing a broken hunk strictly drops error count,
      //    whereas removing one half of a valid split-wrapper pair leaves errors >= fullNewErrors.
      const reducers = allIndices.filter(i => exceptMap.get(i)!.newErrors < fullNewErrors);
      if (reducers.length > 0) {
        culpritIndices = reducers;
      } else {
        // 3. Fallback when errors collapse in count: hunks that break when applied solo.
        const brokenSolo = allIndices.filter(i => onlyMap.get(i)!.newErrors > 0);
        culpritIndices = brokenSolo;
      }
    }
  } else {
    // Bisect for k > 10: isolate up to 3 culprits in O(c log k) syntax parses.
    const found = new Set<number>();
    const bisect = async (cleanFixed: number[], suspects: number[]): Promise<void> => {
      if (suspects.length === 0 || found.size >= 3 || signal?.aborted) return;
      if (suspects.length === 1) {
        const idx = suspects[0]!;
        found.add(idx);
        const solo = await evalSubset([idx]);
        if (solo) onlyMap.set(idx, solo);
        return;
      }
      const mid = Math.floor(suspects.length / 2);
      const left = suspects.slice(0, mid);
      const right = suspects.slice(mid);
      const [leftEval, rightEval] = await Promise.all([
        evalSubset([...cleanFixed, ...left]),
        evalSubset([...cleanFixed, ...right]),
      ]);
      if (!leftEval || !rightEval) return;
      if (leftEval.newErrors === 0) {
        await bisect([...cleanFixed, ...left], right);
      } else if (rightEval.newErrors === 0) {
        await bisect([...cleanFixed, ...right], left);
      } else {
        await bisect(cleanFixed, left);
        await bisect(cleanFixed, right);
      }
    };
    await bisect([], allIndices);
    culpritIndices = [...found].sort((a, b) => a - b);
  }

  if (culpritIndices.length === 0) {
    // Pure interaction fallback: rank hunks by proximity to the first unabsorbed diagnostic.
    const anchorDiag = fullDiff.attributable[0] ?? fullDiff.unabsorbed[0] ?? gate.diagnostics[0];
    if (anchorDiag) {
      const closest = allIndices
        .map(i => {
          const span = groups[i]!.outputSpan;
          const dist = anchorDiag.line < span.start ? span.start - anchorDiag.line : anchorDiag.line > span.end ? anchorDiag.line - span.end : 0;
          return { i, dist };
        })
        .sort((a, b) => a.dist - b.dist || a.i - b.i)
        .slice(0, 3)
        .map(entry => entry.i);
      culpritIndices = closest;
    }
  }

  if (culpritIndices.length === 0) return undefined;
  const culpritSet = new Set(culpritIndices);
  const cleanIndices = allIndices.filter(i => !culpritSet.has(i));
  const culprits: CulpritHunkInfo[] = culpritIndices.map(index => {
    const group = groups[index]!;
    const onlyEval = onlyMap.get(index);
    const exceptEval = exceptMap.get(index);
    const addedErrors = onlyEval && onlyEval.newErrors > 0
      ? onlyEval.newErrors
      : exceptEval && fullNewErrors > exceptEval.newErrors
        ? fullNewErrors - exceptEval.newErrors
        : fullNewErrors;
    const span = group.outputSpan;
    const fullMatchedDiag =
      fullDiff.attributable.find(d => d.endLine >= span.start - 2 && d.line <= span.end + 2)
      ?? fullDiff.unabsorbed.find(d => d.endLine >= span.start - 2 && d.line <= span.end + 2);
    let firstDiag: SyntaxDiagnostic | undefined = fullMatchedDiag;
    let proposedLines: string[] | undefined = fullMatchedDiag ? fullAfterLines : undefined;
    if (!firstDiag && onlyEval) {
      const soloDiag = onlyEval.attributable[0] ?? onlyEval.unabsorbed[0];
      if (soloDiag) {
        firstDiag = soloDiag;
        proposedLines = splitLogicalLines(onlyEval.text).lines;
      }
    }
    if (!firstDiag) {
      firstDiag = gate.attributable?.[0] ?? gate.diagnostics[0];
      proposedLines = fullAfterLines;
    }
    return { group, addedErrors, firstDiag, proposedLines };
  });
  return { groups, culprits, cleanIndices };
}

function packTopSyntaxRefusalCard(refusals: readonly string[], reservedTokens = 1_200): string {
  const ceiling = Math.min(MUTATION_REPLY_TOKENS - 600, Math.max(reservedTokens, 1_200));
  const picked: string[] = [];
  for (const part of refusals) {
    const trial = [...picked, part].join("\n\n");
    if (picked.length === 0) {
      if (referenceTokenCount(trial) <= ceiling) {
        picked.push(part);
      } else {
        // Keep the top lines within the reserved top-of-card budget so the culprit hunk,
        // error message, >>> proposed window, and [path#HASH] anchor survive intact.
        const lines = part.split("\n");
        const kept: string[] = [];
        for (const line of lines) {
          const next = [...kept, line].join("\n");
          if (referenceTokenCount(next) > ceiling) break;
          kept.push(line);
        }
        picked.push(kept.length > 0 ? kept.join("\n") : lines.slice(0, 20).join("\n"));
      }
    } else if (referenceTokenCount(trial) <= ceiling) {
      picked.push(part);
    }
  }
  return picked.join("\n\n");
}

function renderProposedErrorWindow(lines: readonly string[], diag: SyntaxDiagnostic, heading: string): string {
  const pStart = Math.max(1, diag.line - 3);
  const pEnd = Math.min(lines.length, diag.line + 3);
  const out: string[] = [heading];
  for (let ln = pStart; ln <= pEnd; ln++) {
    const marker = ln === diag.line ? ">>> " : "    ";
    out.push(`${marker}${ln}:${clipDiagnosticRow(lines[ln - 1] ?? "")}`);
  }
  return out.join("\n");
}

function renderCompactDiskWindow(
  display: string,
  currentTag: string,
  beforeLines: readonly string[],
  start: number,
  end: number,
  label: string,
  focusLine?: number,
): string {
  const maxLine = beforeLines.length;
  if (maxLine === 0) {
    return `${label} — disk & [${display}#${currentTag}] remain unchanged:\n[${display}#${currentTag}]`;
  }
  const clamp = (n: number) => Math.max(1, Math.min(maxLine, n));
  const cStart = clamp(start);
  const cEnd = clamp(Math.max(start, end));
  const out: string[] = [];
  if (cEnd - cStart <= 12) {
    const wStart = Math.max(1, cStart - 6);
    const wEnd = Math.min(maxLine, cEnd + 6);
    // Cap total lines shown to <= 16 lines around the focus or hunk center
    let finalStart = wStart;
    let finalEnd = wEnd;
    if (finalEnd - finalStart + 1 > 16) {
      const center = focusLine !== undefined ? clamp(focusLine) : Math.floor((cStart + cEnd) / 2);
      finalStart = Math.max(1, center - 6);
      finalEnd = Math.min(maxLine, center + 6);
    }
    out.push(`${label} (${finalStart}..${finalEnd}) — disk & [${display}#${currentTag}] remain unchanged:`);
    out.push(`[${display}#${currentTag}]`);
    for (let ln = finalStart; ln <= finalEnd; ln++) {
      out.push(`${ln}:${clipDiagnosticRow(beforeLines[ln - 1] ?? "")}`);
    }
  } else if (focusLine !== undefined) {
    const center = clamp(focusLine);
    const wStart = Math.max(1, center - 6);
    const wEnd = Math.min(maxLine, center + 6);
    out.push(`${label} (${wStart}..${wEnd}) — disk & [${display}#${currentTag}] remain unchanged:`);
    out.push(`[${display}#${currentTag}]`);
    for (let ln = wStart; ln <= wEnd; ln++) {
      out.push(`${ln}:${clipDiagnosticRow(beforeLines[ln - 1] ?? "")}`);
    }
  } else {
    const topStart = Math.max(1, cStart - 3);
    const topEnd = Math.min(maxLine, cStart + 3);
    const botStart = Math.max(topEnd + 1, cEnd - 3);
    const botEnd = Math.min(maxLine, cEnd + 3);
    out.push(`${label} (${topStart}..${topEnd}, ${botStart}..${botEnd}) — disk & [${display}#${currentTag}] remain unchanged:`);
    out.push(`[${display}#${currentTag}]`);
    for (let ln = topStart; ln <= topEnd; ln++) {
      out.push(`${ln}:${clipDiagnosticRow(beforeLines[ln - 1] ?? "")}`);
    }
    if (botStart > topEnd + 1) out.push("…");
    for (let ln = botStart; ln <= botEnd; ln++) {
      out.push(`${ln}:${clipDiagnosticRow(beforeLines[ln - 1] ?? "")}`);
    }
  }
  return out.join("\n");
}

const STRUCTURAL_BOUNDARY_LINE_RE = /^\s*(?:(?:export\s+|async\s+|default\s+|pub(?:\([^)]*\))?\s+)*(?:function|class|interface|type|def|func|with|impl|struct|enum|trait|mod|describe|it|test)\b|<\/[A-Za-z][A-Za-z0-9._-]*>|[}\])]+[,;]?$)/;

function detectBoundaryEatHints(
  beforeLines: readonly string[],
  afterText: string,
  groups: ReadonlyArray<{ label: string; beforeSpan: { start: number; end: number } }>,
): string[] {
  const hints: string[] = [];
  const afterSet = new Set(splitLogicalLines(afterText).lines.map(l => l.trim()));
  const seenLine = new Set<number>();
  for (const g of groups.slice(0, 3)) {
    const edgeLines = [...new Set([g.beforeSpan.start, g.beforeSpan.end])];
    for (const ln of edgeLines) {
      if (seenLine.has(ln) || ln < 1 || ln > beforeLines.length) continue;
      const raw = beforeLines[ln - 1] ?? "";
      const trimmed = raw.trim();
      if (!trimmed || !STRUCTURAL_BOUNDARY_LINE_RE.test(raw)) continue;
      // Flag when a structural opening/closing boundary at the edge of REPLACE N..M was clipped/dropped
      const isClosing = /^[}\])]+[,;]?$/.test(trimmed) || /^<\/[A-Za-z]/.test(trimmed);
      const dropped = isClosing
        ? (beforeLines.filter(l => l.trim() === trimmed).length > splitLogicalLines(afterText).lines.filter(l => l.trim() === trimmed).length)
        : !afterSet.has(trimmed);
      if (dropped) {
        seenLine.add(ln);
        const snippet = trimmed.length > 72 ? `${trimmed.slice(0, 69)}...` : trimmed;
        hints.push(`Boundary-eat hint (${g.label}): clipped boundary line L${ln} \`${snippet}\` — verify whether L${ln} should remain outside the replaced range.`);
      }
    }
  }
  return hints.slice(0, 2);
}
function renderSyntaxRefusalDetails(
  item: PreparedSection,
  gate: SyntaxValidationNote,
  isolation?: SyntaxCulpritIsolation,
): { summary: string; detail: string } {
  const currentTag = computeTag(item.beforeNormalized);
  const count = gate.newlyIntroduced ?? Math.max(1, gate.diagnostics.length);
  const summary = `syntax_regression_refused (${count} newly introduced grammar problem(s); disk & [${item.display}#${currentTag}] untouched; pass ALLOW SYNTAX to bypass)`;
  const ext = extname(item.canonicalPath).toLowerCase();
  const isJsxOrTsx = ext === ".tsx" || ext === ".jsx";
  const hasBareLineReplace = item.section.hunks.some(h => h.kind === "replace");
  const jsxTip = isJsxOrTsx && hasBareLineReplace
    ? "Tip: For .tsx/.jsx edits, prefer REPLACE MATCH: (-OLD / +NEW) or REPLACE SYMBOL <name>: to avoid line-boundary drift."
    : undefined;

  const beforeLines = splitLogicalLines(item.beforeNormalized).lines;
  const afterLines = splitLogicalLines(item.afterNormalized).lines;
  const parts: string[] = [];

  if (isolation && isolation.culprits.length > 0) {
    const culpritList = isolation.culprits
      .map(c => `#${c.group.index + 1} (${c.group.label} — +${c.addedErrors} grammar error${c.addedErrors === 1 ? "" : "s"})`)
      .join(", ");
    const cleanOneBased = isolation.cleanIndices.map(i => i + 1);
    const cleanClause = cleanOneBased.length > 0
      ? `; Hunk${cleanOneBased.length === 1 ? "" : "s"} ${formatHunkIndexRanges(cleanOneBased)} parse${cleanOneBased.length === 1 ? "s" : ""} cleanly.`
      : ".";
    parts.push(`Culprit hunk(s): ${culpritList}${cleanClause}`);
    parts.push(gate.text);
    const eatHints = detectBoundaryEatHints(beforeLines, item.afterNormalized, isolation.culprits.map(c => c.group));
    if (eatHints.length > 0) parts.push(eatHints.join("\n"));

    const shownCulprits = isolation.culprits.slice(0, 2);
    for (const culprit of shownCulprits) {
      const hunkTag = `#${culprit.group.index + 1} (${culprit.group.label})`;
      if (culprit.firstDiag && culprit.proposedLines && culprit.proposedLines.length > 0) {
        parts.push(renderProposedErrorWindow(
          culprit.proposedLines,
          culprit.firstDiag,
          `Proposed result for hunk ${hunkTag} around L${culprit.firstDiag.line}:${culprit.firstDiag.column}:`,
        ));
      }
      const focusDiskLine = culprit.firstDiag
        ? Math.max(culprit.group.beforeSpan.start, Math.min(culprit.group.beforeSpan.end, culprit.firstDiag.line))
        : undefined;
      parts.push(renderCompactDiskWindow(
        item.display,
        currentTag,
        beforeLines,
        culprit.group.beforeSpan.start,
        culprit.group.beforeSpan.end,
        `Untouched current disk around hunk ${hunkTag}`,
        focusDiskLine,
      ));
    }
    if (isolation.culprits.length > shownCulprits.length) {
      parts.push(`… (+${isolation.culprits.length - shownCulprits.length} more culprit hunk(s) omitted; fix the first ${shownCulprits.length} and retry)`);
    }
    if (jsxTip) parts.push(jsxTip);
    return { summary, detail: parts.join("\n\n") };
  }

  const activeGroups = groupActiveAuthoredHunks(item);
  if (activeGroups.length > 0) {
    const culpritLabel = activeGroups.slice(0, 2).map(g => `#${g.index + 1} (${g.label})`).join(", ");
    parts.push(`Culprit hunk(s): ${culpritLabel}.`);
  }
  parts.push(gate.text);
  const firstDiag = gate.attributable?.[0] ?? gate.diagnostics[0];
  if (firstDiag && afterLines.length > 0) {
    parts.push(renderProposedErrorWindow(
      afterLines,
      firstDiag,
      `Proposed result around L${firstDiag.line}:${firstDiag.column}:`,
    ));
  }

  if (activeGroups.length > 0) {
    const eatHints = detectBoundaryEatHints(beforeLines, item.afterNormalized, activeGroups);
    if (eatHints.length > 0) parts.push(eatHints.join("\n"));
    for (const group of activeGroups.slice(0, 2)) {
      const focusDiskLine = firstDiag
        ? Math.max(group.beforeSpan.start, Math.min(group.beforeSpan.end, firstDiag.line))
        : undefined;
      parts.push(renderCompactDiskWindow(
        item.display,
        currentTag,
        beforeLines,
        group.beforeSpan.start,
        group.beforeSpan.end,
        "Untouched current disk lines",
        focusDiskLine,
      ));
    }
  } else {
    const changed = changedOutputRange(item.beforeNormalized, item.afterNormalized);
    parts.push(renderCompactDiskWindow(
      item.display,
      currentTag,
      beforeLines,
      changed.start,
      changed.end,
      "Untouched current disk lines",
      firstDiag?.line,
    ));
  }
  if (jsxTip) parts.push(jsxTip);
  return { summary, detail: parts.join("\n\n") };
}

function renderEditReceipt(files: FileOutcome[], validation: string[], withheld: Set<PreparedSection>, reserve = false, maxLedgerRowsPerFile?: number): string {
  const rows: string[] = [];
  for (const file of files) {
    const item = file.item;
    const operation = file.operation ?? "section";
    const identity = item && file.status === "landed"
      ? item.operation === "delete"
        ? ` source #${item.section.tag} invalidated`
        : item.operation === "move"
          ? ` → [${item.destinationDisplay}#${item.section.tag}] (source invalidated)`
          : ""
      : item && file.status === "skipped"
        ? ` prepared #${computeTag(item.beforeNormalized)} (current state not revalidated)`
        : "";
    const category = item?.effect === "final-state-unconfirmed"
      ? "; phase=rollback-unconfirmed; final state unconfirmed—inspect source/destination"
      : file.message
        ? file.message === "post_commit_snapshot_unconfirmed"
          ? "; phase=post-commit; category=snapshot_unconfirmed; source-row authority unconfirmed—inspect path"
          : file.message === "post_commit_presentation_unconfirmed"
            ? "; phase=post-commit; category=presentation_unconfirmed; snapshot recorded; optional explanation unavailable"
            : `; ${file.message}`
        : "";
    rows.push(item && file.status === "landed" && item.operation === "edit"
      ? `[${item.display}#${computeTag(item.beforeNormalized)}] → [${item.display}#${computeTag(item.finalText ?? item.afterNormalized)}]${category}`
      : item && file.status === "skipped" && item.operation === "edit"
        ? `[${item.display}#${computeTag(item.beforeNormalized)}] not edited (${splitLogicalLines(item.beforeNormalized).lines.length} rows)${category}`
        : `${file.status} ${file.path}: ${operation}${identity}${category}${item?.effect && item.effect !== file.status ? `; physical=${item.effect}` : ""}`);
    if (item && item.operation === "edit") {
      const ledger = editLedger(item, reserve, file.status === "landed");
      if (maxLedgerRowsPerFile !== undefined && ledger.length > maxLedgerRowsPerFile) {
        rows.push(...ledger.slice(0, maxLedgerRowsPerFile));
        rows.push(`  … (+${ledger.length - maxLedgerRowsPerFile} more hunk(s) omitted to preserve syntax diagnostic)`);
      } else {
        rows.push(...ledger);
      }
    }
    if (item && (reserve || withheld.has(item))) rows.push("  preview withheld: text budget");
  }
  rows.push(...validation);
  const landed = files.some(file => file.status === "landed");
  const attention = files.some(file => file.status === "failed" || file.status === "cancelled" || file.changes.some(change => change.status === "rejected"));
  if (attention) rows.push(landed ? "Needs attention: successful files remain landed." : "No changes landed.");
  return rows.join("\n");
}

function brief(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text.replaceAll(/[\r\n]+/g, " "), "utf8");
  if (buffer.length <= maxBytes) return text.replaceAll(/[\r\n]+/g, " ");
  return `${new TextDecoder("utf-8", { fatal: false }).decode(buffer.subarray(0, Math.max(0, maxBytes - 14)))}… [excerpt omitted]`;
}

function renderParsedSectionFailure(failure: PatchSectionFailure): string {
  return sectionFailureText(failure.headerLine, failure.message);
}

function sectionFailureText(headerLine: number, message: string): string {
  const reason = message.replace(/^Edit rejected: /, "");
  return /^(?:Line \d+:|.*\(edit input line \d+\):)/.test(reason) ? reason : `input line ${headerLine}: ${reason}`;
}

function combinePreparedSections(items: PreparedSection[], failures: SectionApplyFailure[]): PreparedSection[] {
  const groups = new Map<string, PreparedSection[]>();
  for (const item of items) {
    const key = item.canonicalPath.toLowerCase();
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const combined: PreparedSection[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      combined.push(group[0]!);
      continue;
    }
    const first = group[0]!;
    if (group.some(item => item.operation !== "edit")) {
      failures.push({ path: first.display, text: `Rejected ${group.length} sections for ${first.display}: whole-file operations cannot be combined with another section for the same path.` });
      continue;
    }
    if (group.some(item => item.beforeDigest !== first.beforeDigest || item.sourceIdentity !== first.sourceIdentity)) {
      failures.push({ path: first.display, text: `Rejected ${group.length} sections for ${first.display}: the file changed while same-path sections were being prepared.` });
      continue;
    }
    const outcomes = rejectTargetConflicts(group.flatMap(item => item.outcomes));
    const targets = acceptedTargets(outcomes);
    const afterNormalized = applyTargets(first.beforeNormalized, targets);
    const shift = editShift(targets);
    const lineCount = splitLogicalLines(first.beforeNormalized).lines.length;
    const section: PatchSection = {
      ...first.section,
      hunks: group.flatMap(item => item.section.hunks),
      checkLsp: group.some(item => item.section.checkLsp),
      allowSyntax: group.some(item => item.section.allowSyntax),
      warnings: group.flatMap(item => item.section.warnings),
    };
    combined.push({
      ...first,
      section,
      afterNormalized,
      afterBlocks: blocksAfterEdit(first.beforeBlocks, shift, lineCount),
      resolvedTargets: targets,
      outcomes,
      warnings: [...group.flatMap(item => item.warnings), `Composed ${group.length} same-path sections in input order under one atomic file replacement.`],
    });
  }
  return combined;
}

function landedPaths(item: PreparedSection): string[] {
  if (item.operation === "move") return [item.display, item.destinationDisplay!];
  return [item.display];
}

async function revalidatePrepared(prepared: PreparedSection[], phase: string): Promise<void> {
  for (const item of prepared) {
    if (await currentFileIdentity(item.canonicalPath) !== item.sourceIdentity) {
      throw new Error(`Edit rejected: changed_after_preflight; ${item.display} changed ${phase}. This file did not land; earlier files may have landed. Re-read the affected range and retry.`);
    }
    if (item.destinationPath && await pathExists(item.destinationPath)) {
      throw new Error(`Edit rejected: destination_changed_after_preflight; ${item.destinationDisplay} appeared ${phase}. This file did not land; earlier files may have landed.`);
    }
  }
}

async function stagePrepared(prepared: PreparedSection[]): Promise<StagedSection[]> {
  const batchId = `${process.pid}-${randomUUID()}`;
  const staged: StagedSection[] = [];
  try {
    for (let index = 0; index < prepared.length; index++) {
      const item = prepared[index]!;
      item.effect = "not-landed";
      item.confirmation = mutationConfirmation();
      const stem = `.${basename(item.canonicalPath)}.pi-edit-${batchId}-${index}`;
      const temporaryPath = join(dirname(item.canonicalPath), `${stem}.tmp`);
      const backupPath = join(dirname(item.canonicalPath), `${stem}.bak`);
      const persisted = item.operation === "edit" ? item.bom + restoreLineEndings(item.afterNormalized, item.lineEnding) : item.beforeRaw;
      item.finalBytes = item.operation === "edit" ? Buffer.from(persisted) : item.operation === "delete" ? Buffer.alloc(0) : item.beforeBytes;
      const decoded = item.finalBytes.toString("utf8");
      item.finalText = normalizeToLF(item.bom && decoded.startsWith(item.bom) ? decoded.slice(item.bom.length) : decoded);
      const entry: StagedSection = { item, temporaryPath, backupPath, persisted, temporaryPresent: true, backupPresent: false };
      staged.push(entry);
      if (item.operation === "edit") {
        await stageAtomicEdit(item.canonicalPath, temporaryPath, persisted, item.mode);
      } else {
        await writeFile(temporaryPath, item.beforeBytes, { mode: item.mode & 0o777 });
      }
    }
    return staged;
  } catch (error) {
    for (const item of prepared) item.failure = { phase: "staging", reason: "staging_failed" };
    await cleanupStaged(staged);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Edit rejected: staging_failed; this file did not land; earlier files may have landed.\n${message}`);
  }
}

async function pruneEmptyParentDirs(startDir: string, cwdRoot: string): Promise<void> {
  const rootCanon = canonicalMutationPath(resolve(cwdRoot));
  const rootPrefix = rootCanon.endsWith(sep) ? rootCanon : `${rootCanon}${sep}`;
  let cur = canonicalMutationPath(resolve(startDir));
  while (cur !== rootCanon && cur.startsWith(rootPrefix)) {
    if (basename(cur) === ".git") break;
    try {
      await rmdir(cur);
    } catch {
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

async function commitStaged(staged: StagedSection[], signal?: AbortSignal, sessionId?: string): Promise<string> {
  if (staged.length !== 1) throw new Error(`internal_edit_contract: file-local commit expected one staged file, received ${staged.length}`);
  const entry = staged[0]!;
  try {
    if (entry.item.operation === "edit") {
      if ((entry.item.mode & 0o222) === 0) throw new Error(`EACCES: ${entry.item.display} is not writable`);
      try {
        await link(entry.item.canonicalPath, entry.backupPath);
      } catch (linkError: any) {
        if (linkError?.code === "EXDEV" || linkError?.code === "ENOTSUP" || linkError?.code === "EPERM") {
          await copyFile(entry.item.canonicalPath, entry.backupPath);
        } else {
          throw linkError;
        }
      }
      entry.backupPresent = true;
      const backupBytes = await readFile(entry.backupPath);
      if (!backupBytes.equals(entry.item.beforeBytes)) throw new Error(`changed_after_preflight: ${entry.item.display} changed immediately before atomic replacement`);
      await rename(entry.temporaryPath, entry.item.canonicalPath);
      entry.temporaryPresent = false;
    } else if (entry.item.operation === "delete") {
      await unlink(entry.item.canonicalPath);
    } else {
      await rename(entry.item.canonicalPath, entry.item.destinationPath!);
    }
    entry.item.effect = "landed";
  } catch (error) {
    entry.item.failure = { phase: "commit", reason: "commit_failed" };
    try {
      const restored = await rollbackEntry(entry);
      entry.item.effect = restored ? "restored-after-failure" : "not-landed";
    } catch (rollbackError) {
      entry.item.failure = { phase: "rollback", reason: "rollback_incomplete" };
      entry.preserveBackup = true;
      entry.item.effect = "final-state-unconfirmed";
      throw new Error(`Edit failed: rollback_incomplete. Final state unconfirmed; inspect ${entry.item.display} before continuing. Commit category=${error instanceof Error ? error.name : "unknown"}; rollback category=${rollbackError instanceof Error ? rollbackError.name : "unknown"}.`);
    }
    throw new Error(`Edit rejected: commit_failed; ${entry.item.display} was restored and unrelated successful files remain landed. Category=${error instanceof Error ? error.name : "unknown"}.`);
  }

  // Nothing below can undo the physical commit. Snapshot, render and advisory
  // failures must not turn a landed file into a false failed/no-write receipt.
  try {
    resetNoChangeAttempts(entry.item.sessionKey, entry.item.canonicalPath);
    invalidateSeenFileAcrossSessions(entry.item.canonicalPath);
    if (entry.item.destinationPath) invalidateSeenFileAcrossSessions(entry.item.destinationPath);
    if (entry.item.operation === "edit") {
      const finalText = entry.item.finalText ?? entry.item.afterNormalized;
      const finalLineCount = splitLogicalLines(finalText).lines.length;
      const allLines = Array.from({ length: finalLineCount }, (_, index) => index + 1);
      const structural = await resolveStructuralBlocks({ path: entry.item.canonicalPath, text: finalText, timeoutMs: 2_000, signal }).catch(() => undefined);
      const blocks = structural?.blocks ?? entry.item.afterBlocks;
      const snapshot = snapshots.record(entry.item.canonicalPath, finalText, allLines, blocks);
      snapshots.markSessionAuthored(entry.item.canonicalPath, sessionId);
      entry.item.afterBlocks = blocks;
      entry.item.confirmation!.snapshot = "recorded";
      const result = renderEditResult(entry.item, snapshot.tag);
      entry.item.confirmation!.presentation = "recorded";
      return result;
    }
    if (entry.item.operation === "delete") {
      snapshots.invalidate(entry.item.canonicalPath);
      entry.item.confirmation!.snapshot = "invalidated";
      entry.item.confirmation!.presentation = "recorded";
      return `Deleted file ${entry.item.display} (verified hash #${entry.item.section.tag}).`;
    }
    snapshots.invalidate(entry.item.destinationPath!);
    const movedLines = Array.from({ length: splitLogicalLines(entry.item.beforeNormalized).lines.length }, (_, index) => index + 1);
    const structural = await resolveStructuralBlocks({ path: entry.item.destinationPath!, text: entry.item.beforeNormalized, timeoutMs: 2_000, signal }).catch(() => undefined);
    const blocks = structural?.blocks ?? entry.item.afterBlocks;
    if (!snapshots.relocate(entry.item.canonicalPath, entry.item.destinationPath!, entry.item.beforeDigest)) {
      snapshots.invalidate(entry.item.canonicalPath);
      snapshots.record(entry.item.destinationPath!, entry.item.beforeNormalized, movedLines, blocks);
    } else {
      snapshots.record(entry.item.destinationPath!, entry.item.beforeNormalized, movedLines, blocks);
    }
    snapshots.markSessionAuthored(entry.item.destinationPath!, sessionId);
    entry.item.confirmation!.snapshot = "recorded";
    entry.item.confirmation!.presentation = "recorded";
    return `${formatHeader(entry.item.destinationDisplay!, entry.item.section.tag)}\nMoved file ${entry.item.display} to ${entry.item.destinationDisplay}.`;
  } catch {
    entry.item.confirmation!.presentation = "unconfirmed";
    entry.item.failure = { phase: "postcommit", reason: "snapshot_or_presentation_unconfirmed" };
    if (entry.item.confirmation!.snapshot === "not-requested") entry.item.confirmation!.snapshot = "unconfirmed";
    return `Post-commit snapshot/render failed for ${entry.item.display}; filesystem operation landed. ${entry.item.confirmation!.snapshot === "unconfirmed" ? "Source-row authority unconfirmed; inspect the path before another edit." : "Snapshot recorded; optional explanation unavailable."}`;
  }
}

async function rollbackEntry(entry: StagedSection): Promise<boolean> {
  const item = entry.item;
  if (item.operation === "edit") {
    if (await pathExists(item.canonicalPath) && (await readFile(item.canonicalPath)).equals(item.beforeBytes)) return false;
    if (entry.backupPresent && await pathExists(entry.backupPath)) {
      await rename(entry.backupPath, item.canonicalPath);
      entry.backupPresent = false;
      await syncDirectory(dirname(item.canonicalPath));
    } else await writeFile(item.canonicalPath, item.beforeBytes);
    return true;
  }
  if (item.operation === "delete") {
    if (!await pathExists(item.canonicalPath)) { await writeFile(item.canonicalPath, item.beforeBytes, { mode: item.mode & 0o777 }); return true; }
    if (!(await readFile(item.canonicalPath)).equals(item.beforeBytes)) throw new Error("source path contains unexpected bytes during rollback");
    return false;
  }
  const sourceExists = await pathExists(item.canonicalPath);
  const destinationExists = await pathExists(item.destinationPath!);
  if (!sourceExists && destinationExists) { await rename(item.destinationPath!, item.canonicalPath); return true; }
  if (!sourceExists || destinationExists) throw new Error("move rollback found an ambiguous source/destination state");
  return false;
}

async function cleanupStaged(staged: StagedSection[]): Promise<void> {
  await Promise.all(staged.flatMap(entry => [
    ...(entry.temporaryPresent ? [entry.temporaryPath] : []),
    ...(entry.backupPresent && !entry.preserveBackup ? [entry.backupPath] : []),
  ].map(async path => {
    try { await unlink(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
  })));
}

async function stageAtomicEdit(source: string, destination: string, content: string, mode: number): Promise<void> {
  if (process.platform === "darwin" && await sourceHasExtendedAttributes(source)) {
    await execFileP("/bin/cp", ["-p", source, destination]);
    await chmod(destination, (mode & 0o777) | 0o200);
    await writeFile(destination, content, "utf8");
    await chmod(destination, mode & 0o777);
    return;
  }
  await writeFile(destination, content, { encoding: "utf8", mode: mode & 0o777 });
}

async function sourceHasExtendedAttributes(source: string): Promise<boolean> {
  const cached = extendedAttributePresence.get(source);
  if (cached !== undefined) return cached;
  try {
    const result = await execFileP("/usr/bin/xattr", [source]);
    const present = String(result.stdout ?? "").trim().length > 0;
    extendedAttributePresence.set(source, present);
    return present;
  } catch {
    extendedAttributePresence.set(source, true);
    return true;
  }
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

function reearned<T extends Snapshot | undefined>(snapshot: T, canonicalPath: string, recoverAuthority?: RecoverEditAuthority): T {
  if (snapshot && recoverAuthority) snapshots.reearn(snapshot, text => recoverAuthority(canonicalPath, text));
  return snapshot;
}

async function prepareSection(
  cwd: string,
  section: PatchSection,
  signal?: AbortSignal,
  recoverAuthority?: RecoverEditAuthority,
  syntaxResolver?: SyntaxDiagnosticsResolver,
  sessionId?: string,
): Promise<PreparedSection> {
  let absolutePath = resolvePath(cwd, section.path);
  ensureLabPathMaterialized(absolutePath);
  let pathRecoveryWarning: string | undefined;
  let info;
  try {
    info = await stat(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const recovered = await recoverMissingSectionPath(cwd, section, absolutePath);
    if (!recovered) throw new Error(`Edit rejected: file_not_found; ${section.path}. Use write({ path, content }) to create new files.`);
    absolutePath = recovered;
    info = await stat(absolutePath);
    pathRecoveryWarning = `Recovered missing authored path ${section.path} to ${displayPath(cwd, absolutePath, absolutePath)} by one unique basename + #${section.tag} session snapshot match.`;
  }
  if (info.isDirectory()) throw new Error(`Edit rejected: wrong_file_type; ${section.path} is a directory, not a file.`);
  if (!info.isFile()) throw new Error(`Edit rejected: wrong_file_type; ${section.path} is not a regular file.`);
  if (section.fileOperation && (await lstat(absolutePath)).isSymbolicLink()) throw new Error(`Edit rejected: symlink_source; whole-file operations refuse symlink sources: ${section.path}.`);
  const canonicalPath = canonicalMutationPath(absolutePath);
  const display = displayPath(cwd, absolutePath, section.path);
  const beforeBytes = await readFile(canonicalPath);
  const beforeRaw = beforeBytes.toString("utf8");
  const sourceIdentity = fileIdentity(info);
  assertTextLike(section.path, beforeRaw);
  const { bom, text } = stripBom(beforeRaw);
  const lineEnding = detectLineEnding(text);
  const beforeNormalized = normalizeToLF(text);
  const beforeDigest = computeDigest(beforeNormalized);
  const liveTag = computeTag(beforeNormalized);
  const stored = reearned(snapshots.byTag(canonicalPath, section.tag), canonicalPath, recoverAuthority);
  const warnings: string[] = [...section.warnings, ...(pathRecoveryWarning ? [pathRecoveryWarning] : [])];

  if (section.fileOperation) {
    const projectRoot = await realpath(cwd);
    if (liveTag !== section.tag) {
      throw mismatchError(display, section, liveTag, beforeNormalized, Boolean(stored), "whole-file operations require the exact current hash");
    }
    const existing = reearned(snapshots.byContent(canonicalPath, beforeNormalized) ?? snapshots.restore(canonicalPath, beforeNormalized), canonicalPath, recoverAuthority);
    let destinationPath: string | undefined;
    let destinationDisplay: string | undefined;
    if (section.fileOperation.kind === "move_file") {
      const destination = await prepareMoveDestination(cwd, projectRoot, canonicalPath, section.fileOperation.destination);
      destinationPath = destination.path;
      destinationDisplay = destination.display;
    }
    return {
      section,
      operation: section.fileOperation.kind === "delete_file" ? "delete" : "move",
      absolutePath: canonicalPath,
      canonicalPath,
      display,
      destinationPath,
      destinationDisplay,
      beforeNormalized,
      beforeDigest,
      sourceIdentity,
      afterNormalized: beforeNormalized,
      beforeBlocks: existing?.blocks ? [...existing.blocks] : undefined,
      afterBlocks: existing?.blocks ? [...existing.blocks] : undefined,
      warnings,
      bom,
      lineEnding,
      beforeRaw,
      beforeBytes,
      mode: info.mode,
      sessionKey: cwd,
      outcomes: [],
    };
  }

  let appliedTargets: TargetIsland[] = [];
  let outcomes: ChangeOutcome[] = [];
  let beforeBlocks: SnapshotBlock[] | undefined;

  const assertNoClippedHunkEdits = (clipped: ReadonlySet<number> | undefined, hunks: ConcreteHunk[]) => {
    if (!clipped?.size) return;
    for (const h of hunks) {
      if (h.kind !== "replace" && h.kind !== "delete") continue;
      for (let ln = h.start; ln <= h.end; ln++) {
        if (clipped.has(ln)) {
          const winStart = Math.max(1, h.start - 2);
          const winEnd = h.end + 2;
          throw new Error(
            `Line ${ln} in ${display} was clipped with "…" in compact search output and has not been read verbatim; call read({ path: "${display}:${winStart}..${winEnd}" }) before modifying line ${ln}.`,
          );
        }
      }
    }
  };

  const assertNoUnseenRangeMutation = (
    seenLines: ReadonlySet<number> | undefined,
    totalLines: number,
    hunks: ConcreteHunk[],
    fromMatchReplace?: readonly boolean[],
    allowSessionAuthoredMatchReplace = false,
  ) => {
    if (seenLines === undefined || totalLines <= 0) return;
    let fullFileSeen = seenLines.size >= totalLines;
    if (fullFileSeen) {
      for (let ln = 1; ln <= totalLines; ln++) {
        if (!seenLines.has(ln)) {
          fullFileSeen = false;
          break;
        }
      }
    }
    if (fullFileSeen) return;

    for (let hunkIdx = 0; hunkIdx < hunks.length; hunkIdx++) {
      const h = hunks[hunkIdx]!;
      if (allowSessionAuthoredMatchReplace && fromMatchReplace?.[hunkIdx] === true) {
        continue;
      }
      if (h.kind === "replace" || h.kind === "delete") {
        const spanStart = Math.max(1, h.start);
        const spanEnd = Math.min(totalLines, h.end);
        // Certified structural block operations (`REPLACE BLOCK AT N` / `DELETE BLOCK AT N`)
        // target one AST-certified construct anchored at a seen block header line.
        const isCertifiedBlockOp = section.hunks.some(
          ah => (ah.kind === "block_replace" || ah.kind === "block_delete") && ah.anchor === spanStart,
        );
        if (isCertifiedBlockOp && seenLines.has(spanStart)) {
          continue;
        }
        let firstUnseen: number | undefined;
        let lastUnseen: number | undefined;
        for (let ln = spanStart; ln <= spanEnd; ln++) {
          if (!seenLines.has(ln)) {
            if (firstUnseen === undefined) firstUnseen = ln;
            lastUnseen = ln;
          }
        }
        if (firstUnseen !== undefined && lastUnseen !== undefined) {
          const unseenRange = firstUnseen === lastUnseen ? `${firstUnseen}` : `${firstUnseen}..${lastUnseen}`;
          const readStart = Math.max(1, Math.min(spanStart, firstUnseen) - 2);
          const readEnd = Math.min(totalLines, Math.max(spanEnd, lastUnseen) + 2);
          throw new Error(
            `Refused mutation across unseen lines ${unseenRange} in ${display} — call read("${display}:${readStart}..${readEnd}") or target a visible island.`,
          );
        }
      } else if (h.kind === "insert" && (h.position === "before" || h.position === "after")) {
        if (h.lineNumber >= 1 && h.lineNumber <= totalLines && !seenLines.has(h.lineNumber)) {
          const readStart = Math.max(1, h.lineNumber - 2);
          const readEnd = Math.min(totalLines, h.lineNumber + 2);
          throw new Error(
            `Refused mutation across unseen lines ${h.lineNumber} in ${display} — call read("${display}:${readStart}..${readEnd}") or target a visible island.`,
          );
        }
      }
    }
  };

  if (liveTag === section.tag) {
    // Safe partial-island contract: matching [path#HASH] authorizes edits wholly inside
    // seen lines/islands (or full-file snapshots), refusing mutations across clipped or unseen gaps.
    const existing = reearned(
      snapshots.byContent(canonicalPath, beforeNormalized) ?? snapshots.restore(canonicalPath, beforeNormalized),
      canonicalPath,
      recoverAuthority,
    );
    const resolved = await resolveSectionHunks(section.hunks, beforeNormalized, existing?.blocks, canonicalPath, display, liveTag, signal, true, syntaxResolver);
    assertNoClippedHunkEdits(
      existing?.clippedLines ?? snapshots.clippedLinesFor(canonicalPath, beforeDigest, true),
      resolved.hunks,
    );
    const beforeLineList = splitLogicalLines(beforeNormalized).lines;
    const isSessionAuthored = snapshots.isSessionAuthored(canonicalPath, sessionId);
    assertNoUnseenRangeMutation(existing?.seenLines, beforeLineList.length, resolved.hunks, resolved.fromMatchReplace, isSessionAuthored);
    beforeBlocks = resolved.blocks;
    const repaired = await filterRepairsBySyntaxMonotonicity({
      path: canonicalPath,
      baseText: beforeNormalized,
      resolved: resolved.hunks,
      repaired: repairResolvedHunks(beforeNormalized, resolved.hunks, resolved.skipRepair),
      syntaxResolver,
      signal,
    });
    const preparedTargets = compileCurrentTargetOutcomes(
      section,
      beforeNormalized,
      beforeLineList,
      resolved.hunks,
      repaired.hunks,
      repaired.warningsByOperation,
      repaired.outcomes,
      resolved.snappedNotes,
    );
    outcomes = preparedTargets.outcomes;
    appliedTargets = preparedTargets.targets;
    warnings.push(...resolved.warnings, ...preparedTargets.warnings);
  } else if (stored) {
    // Shifted prior-snapshot recovery: succeeds cleanly ONLY when every target row is
    // unchanged, non-clipped, and non-conflicting on disk; otherwise fails cleanly with [display#CURRENT_TAG].
    const resolved = await resolveSectionHunks(section.hunks, stored.text, stored.blocks, canonicalPath, display, stored.tag, signal);
    assertNoClippedHunkEdits(
      stored.clippedLines ?? snapshots.clippedLinesFor(canonicalPath, stored.digest, true),
      resolved.hunks,
    );
    assertNoUnseenRangeMutation(stored.seenLines, splitLogicalLines(stored.text).lines.length, resolved.hunks);
    const repaired = await filterRepairsBySyntaxMonotonicity({
      path: canonicalPath,
      baseText: stored.text,
      resolved: resolved.hunks,
      repaired: repairResolvedHunks(stored.text, resolved.hunks, resolved.skipRepair),
      syntaxResolver,
      signal,
    });
    const preparedTargets = await compileStaleTargetOutcomes(
      section,
      canonicalPath,
      display,
      stored,
      beforeNormalized,
      liveTag,
      resolved.hunks,
      repaired.hunks,
      repaired.warningsByOperation,
      repaired.outcomes,
    );
    outcomes = preparedTargets.outcomes;
    appliedTargets = preparedTargets.targets;
    warnings.push(...resolved.warnings, ...preparedTargets.warnings);
  } else {
    throw mismatchError(display, section, liveTag, beforeNormalized, false);
  }

  const afterNormalized = applyTargets(beforeNormalized, appliedTargets);
  const shift = editShift(appliedTargets);
  const lineCount = splitLogicalLines(beforeNormalized).lines.length;
  const afterBlocks = liveTag === section.tag ? blocksAfterEdit(beforeBlocks, shift, lineCount) : undefined;
  return {
    section,
    operation: "edit",
    absolutePath: canonicalPath,
    canonicalPath,
    display,
    beforeNormalized,
    beforeDigest,
    sourceIdentity,
    beforeBlocks: liveTag === section.tag && beforeBlocks ? [...beforeBlocks] : undefined,
    afterNormalized,
    afterBlocks,
    resolvedTargets: appliedTargets,
    warnings,
    bom,
    lineEnding,
    beforeRaw,
    beforeBytes,
    mode: info.mode,
    sessionKey: cwd,
    outcomes,
  };
}

async function recoverMissingSectionPath(cwd: string, section: PatchSection, authoredPath: string): Promise<string | undefined> {
  const name = basename(authoredPath);
  const candidates = snapshots.findByTag(section.tag).filter(snapshot => basename(snapshot.canonicalPath) === name);
  if (candidates.length !== 1) return undefined;
  const candidate = candidates[0]!.canonicalPath;
  const root = await realpath(cwd);
  const rel = relative(root, candidate);
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) return undefined;
  const info = await lstat(candidate).catch(() => undefined);
  return info?.isFile() && !info.isSymbolicLink() ? candidate : undefined;
}

interface ResolvedSectionHunks {
  hunks: ConcreteHunk[];
  skipRepair: boolean[];
  fromMatchReplace: boolean[];
  warnings: string[];
  snappedNotes: Map<number, string>;
  blocks?: SnapshotBlock[];
}

function formatAmbiguousMatchContexts(sourceLines: string[], matches: number[], matchLen: number): string {
  const MAX_SITES = 4;
  const shown = matches.slice(0, MAX_SITES);
  const pickNeighbor = (startIdx: number, allStarts: number[]): { lineNum: number; text: string } | undefined => {
    const offsets: number[] = [];
    for (let d = 1; d <= 3; d++) offsets.push(-d, matchLen - 1 + d);
    let fallback: { lineNum: number; text: string } | undefined;
    for (const off of offsets) {
      const idx = startIdx + off;
      if (idx < 0 || idx >= sourceLines.length) continue;
      const trimmed = (sourceLines[idx] ?? "").trim();
      if (!trimmed) continue;
      const candidate = { lineNum: idx + 1, text: clipDiagnosticRow(trimmed, 96) };
      if (!fallback) fallback = candidate;
      const sameElsewhere = allStarts.some(other => {
        if (other === startIdx) return false;
        const oIdx = other + off;
        return oIdx >= 0 && oIdx < sourceLines.length && (sourceLines[oIdx] ?? "").trim() === trimmed;
      });
      if (!sameElsewhere) return candidate;
    }
    return fallback;
  };
  const lines: string[] = [];
  for (const startIdx of shown) {
    const first = startIdx + 1;
    const last = startIdx + matchLen;
    const rangeLabel = first === last ? `L${first}` : `L${first}..${last}`;
    const neighbor = pickNeighbor(startIdx, shown);
    if (neighbor) {
      lines.push(`  ${rangeLabel} (near L${neighbor.lineNum}: ${neighbor.text})`);
    } else {
      lines.push(`  ${rangeLabel}: ${clipDiagnosticRow((sourceLines[startIdx] ?? "").trim(), 96)}`);
    }
  }
  if (matches.length > MAX_SITES) {
    lines.push(`  … (+${matches.length - MAX_SITES} more match site(s))`);
  }
  return lines.length ? `\n${lines.join("\n")}` : "";
}

async function resolveSectionHunks(
  hunks: Hunk[],
  text: string,
  cachedBlocks: SnapshotBlock[] | undefined,
  canonicalPath: string,
  display: string,
  tag: string,
  signal?: AbortSignal,
  allowExpectedOldSnap = false,
  syntaxResolver?: SyntaxDiagnosticsResolver,
): Promise<ResolvedSectionHunks> {
  const resolved: ConcreteHunk[] = [];
  const skipRepair: boolean[] = [];
  const fromMatchReplace: boolean[] = [];
  const warnings: string[] = [];
  const snappedNotes = new Map<number, string>();
  const sourceLines = splitLogicalLines(text).lines;
  let blocks = cachedBlocks ? [...cachedBlocks] : undefined;
  let liveResolved = false;

  for (const hunk of hunks) {
    if (hunk.kind === "replace" || hunk.kind === "delete" || hunk.kind === "insert") {
      if (hunk.kind === "replace" && hunk.expectedOldLines && hunk.expectedOldLines.length > 0) {
        const rangeLabel = hunk.start === hunk.end ? `${hunk.start}` : `${hunk.start}..${hunk.end}`;
        const inBounds = hunk.start >= 1 && hunk.end <= sourceLines.length;
        const actual = inBounds ? sourceLines.slice(hunk.start - 1, hunk.end) : [];
        const matches = inBounds
          && hunk.expectedOldLines.length === actual.length
          && hunk.expectedOldLines.every((expected, idx) => expected.trim() === (actual[idx] ?? "").trim());
        if (!matches) {
          let snapped: { start: number; end: number } | undefined;
          if (allowExpectedOldSnap) {
            const expectedLen = hunk.expectedOldLines.length;
            const statedLen = hunk.end - hunk.start + 1;
            const winStart = Math.max(1, hunk.start - 2);
            const winEnd = Math.min(sourceLines.length, hunk.end + 2);
            if (Math.abs(expectedLen - statedLen) <= 2 && expectedLen <= winEnd - winStart + 1) {
              const candidates: number[] = [];
              for (let candStart = winStart; candStart + expectedLen - 1 <= winEnd; candStart++) {
                let allMatch = true;
                for (let idx = 0; idx < expectedLen; idx++) {
                  if (hunk.expectedOldLines[idx]!.trim() !== (sourceLines[candStart - 1 + idx] ?? "").trim()) {
                    allMatch = false;
                    break;
                  }
                }
                if (allMatch) candidates.push(candStart);
              }
              if (candidates.length === 1) {
                const candStart = candidates[0]!;
                const candEnd = candStart + expectedLen - 1;
                const trialLines = [
                  ...sourceLines.slice(0, candStart - 1),
                  ...hunk.body,
                  ...sourceLines.slice(candEnd),
                ];
                const trialText = joinLogicalLines(trialLines, text.endsWith("\n"));
                const gate = await validateLandedSyntax({
                  path: canonicalPath,
                  before: text,
                  after: trialText,
                  signal,
                  resolveDiagnostics: syntaxResolver,
                  mode: "gate",
                }).catch(() => undefined);
                if (gate?.status !== "worsened") {
                  snapped = { start: candStart, end: candEnd };
                }
              }
            }
          }
          if (snapped) {
            const snapLabel = snapped.start === snapped.end ? `${snapped.start}` : `${snapped.start}..${snapped.end}`;
            const note = `snapped REPLACE ${rangeLabel} to unique -OLD match at ${snapLabel}`;
            snappedNotes.set(resolved.length, note);
            resolved.push({ kind: "replace", start: snapped.start, end: snapped.end, body: [...hunk.body], line: hunk.line });
            skipRepair.push(true);
            continue;
          }
          const wStart = Math.max(1, Math.min(hunk.start, Math.max(1, sourceLines.length)) - 1);
          const wEnd = Math.min(sourceLines.length, Math.max(hunk.end, wStart) + 1);
          const cappedEnd = Math.min(wEnd, wStart + MISMATCH_MAX_LINES - 1);
          const excerpt: string[] = [`[${display}#${tag}]`];
          for (let ln = wStart; ln <= cappedEnd; ln++) {
            excerpt.push(`${ln}:${clipDiagnosticRow(sourceLines[ln - 1] ?? "")}`);
          }
          if (cappedEnd < wEnd) excerpt.push(`… (${wEnd - cappedEnd} more line(s) omitted)`);
          throw new Error(
            `Edit rejected: stale_content_assertion; ${display} (edit input line ${hunk.line}): -OLD rows under REPLACE ${rangeLabel}: did not match current lines ${rangeLabel} in #${tag} (expected ${hunk.expectedOldLines.length} line(s), range has ${actual.length}).\n${excerpt.join("\n")}`,
          );
        }
        resolved.push({ kind: "replace", start: hunk.start, end: hunk.end, body: [...hunk.body], line: hunk.line });
      } else {
        resolved.push(hunk);
      }
      skipRepair.push(false);
      fromMatchReplace.push(false);
      continue;
    }
    if (hunk.kind === "match_replace") {
      let matches = findExactLineMatches(sourceLines, hunk.oldLines);
      let effectiveOldLen = hunk.oldLines.length;
      let effectiveBody = [...hunk.body];
      if (matches.length === 0) {
        const trimmedFallback = findUniqueTrimmedBoundaryLineMatch(sourceLines, hunk.oldLines, hunk.body);
        if (trimmedFallback?.kind === "ambiguous") {
          matches = trimmedFallback.matches;
          effectiveOldLen = trimmedFallback.oldLen;
        } else if (trimmedFallback?.kind === "unique") {
          matches = [trimmedFallback.startIdx];
          effectiveOldLen = trimmedFallback.oldLen;
          effectiveBody = trimmedFallback.body;
        }
      }
      if (matches.length === 0) {
        const nearestHint = formatNearestMatchCandidate(sourceLines, hunk.oldLines);
        throw new Error(`Edit rejected: match_not_found; ${display} (edit input line ${hunk.line}): REPLACE MATCH block did not match any contiguous lines in #${tag}. Check indentation/content or read the target range.${nearestHint}`);
      }
      if (matches.length > 1) {
        const ranges = matches.map(start => {
          const first = start + 1;
          const last = start + effectiveOldLen;
          return first === last ? `${first}` : `${first}..${last}`;
        });
        const firstStart = matches[0]! + 1;
        const firstEnd = firstStart + effectiveOldLen - 1;
        const firstRange = firstStart === firstEnd ? `${firstStart}` : `${firstStart}..${firstEnd}`;
        const siteContext = formatAmbiguousMatchContexts(sourceLines, matches, effectiveOldLen);
        throw new Error(`Edit rejected: match_ambiguous; ${display} (edit input line ${hunk.line}): matched at lines ${ranges.join(" and ")} — add 1–2 surrounding context lines or use REPLACE ${firstRange}:.${siteContext}`);
      }
      const start = matches[0]! + 1;
      const end = start + effectiveOldLen - 1;
      resolved.push(
        effectiveBody.length === 0
          ? { kind: "delete", start, end, line: hunk.line }
          : { kind: "replace", start, end, body: effectiveBody, line: hunk.line },
      );
      skipRepair.push(true);
      fromMatchReplace.push(true);
      continue;
    }

    if (hunk.kind === "symbol_replace" || hunk.kind === "body_replace" || hunk.kind === "symbol_delete" || hunk.kind === "symbol_insert") {
      if (!liveResolved) {
        liveResolved = true;
        const live = await resolveStructuralBlocks({ path: canonicalPath, text, timeoutMs: 2_000, signal }).catch(() => undefined);
        if (live?.blocks?.length) {
          blocks = mergeBlockLists(blocks, live.blocks);
        }
      }
      const { matches, available } = matchSymbolInBlocks(hunk.symbol, blocks ?? [], sourceLines, canonicalPath);
      if (matches.length === 0) {
        const topAvail = available.slice(0, 12).map(info => `${info.qualifiedName} (${info.block.start}..${info.block.end})`).join(", ");
        const availHint = topAvail ? ` Available symbols: ${topAvail}.` : " Use a concrete REPLACE/DELETE range or REPLACE MATCH:.";
        throw new Error(`Edit rejected: symbol_not_found; ${display} hash #${tag} has no symbol matching ${JSON.stringify(hunk.symbol)}.${availHint}`);
      }
      const effectiveMatches = hunk.kind === "body_replace"
        ? filterBodyReplaceCandidates(matches, sourceLines, canonicalPath)
        : matches;
      if (effectiveMatches.length > 1) {
        const candidates = effectiveMatches
          .map(info => `${info.qualifiedName} (${info.block.start}..${info.block.end})`)
          .join("; ");
        const first = effectiveMatches[0]!.block;
        throw new Error(`Edit rejected: symbol_ambiguous; ${display} symbol ${JSON.stringify(hunk.symbol)} matched ${effectiveMatches.length} declarations: ${candidates}. Use BLOCK AT ${first.start} or REPLACE ${first.start}..${first.end}.`);
      }
      const matched = effectiveMatches[0]!;
      const block = matched.block;
      if (hunk.kind === "symbol_replace") {
        resolved.push({ kind: "replace", start: block.start, end: block.end, body: [...hunk.body], line: hunk.line });
      } else if (hunk.kind === "body_replace") {
        const bodyReplacement = resolveSymbolBodyReplacement(sourceLines, block, hunk.body, canonicalPath, display, hunk.symbol);
        resolved.push({ kind: "replace", start: bodyReplacement.start, end: bodyReplacement.end, body: bodyReplacement.lines, line: hunk.line });
      } else if (hunk.kind === "symbol_delete") {
        resolved.push({ kind: "delete", start: block.start, end: block.end, line: hunk.line });
      } else {
        resolved.push({
          kind: "insert",
          position: hunk.position,
          lineNumber: hunk.position === "before" ? block.start : block.end,
          body: [...hunk.body],
          line: hunk.line,
        });
      }
      skipRepair.push(false);
      fromMatchReplace.push(false);
      const operation = hunk.kind === "symbol_replace"
        ? "REPLACE SYMBOL"
        : hunk.kind === "body_replace"
          ? "REPLACE BODY"
        : hunk.kind === "symbol_delete"
          ? "DELETE SYMBOL"
          : hunk.position === "before"
            ? "INSERT BEFORE SYMBOL"
            : "INSERT AFTER SYMBOL";
      warnings.push(`Resolved ${operation} ${hunk.symbol} to original lines ${block.start}..${block.end} (${block.label}).`);
      continue;
    }

    // Structural BLOCK AT N: use cached blocks first, or resolve live via native pi_nav_outline (~0.2ms).
    let matches = (blocks ?? []).filter(block => block.start === hunk.anchor);
    if (matches.length === 0 && !liveResolved) {
      liveResolved = true;
      const live = await resolveStructuralBlocks({ path: canonicalPath, text, timeoutMs: 2_000, signal }).catch(() => undefined);
      if (live?.blocks?.length) {
        blocks = mergeBlockLists(blocks, live.blocks);
        matches = blocks.filter(block => block.start === hunk.anchor);
      }
    }
    if (matches.length === 0) {
      const nearby = extractBlockSymbolInfo(blocks ?? [], sourceLines)
        .sort((a, b) => Math.abs(a.block.start - hunk.anchor) - Math.abs(b.block.start - hunk.anchor))
        .slice(0, 4)
        .map(info => `${info.qualifiedName} (${info.block.start}..${info.block.end})`);
      const nearbyHint = nearby.length ? ` Nearby blocks: ${nearby.join(", ")}.` : "";
      throw new Error(`Edit rejected: block_unavailable; ${display} hash #${tag} has no structural block beginning at line ${hunk.anchor}.${nearbyHint} Use a concrete REPLACE/DELETE range, SYMBOL <name>, or REPLACE MATCH:.`);
    }
    if (matches.length > 1) {
      throw new Error(`Edit rejected: block_ambiguous; ${display} line ${hunk.anchor} maps to ${matches.length} structural spans (${matches.map(block => `${block.start}..${block.end} ${block.label}`).join("; ")}). Use a concrete range.`);
    }
    const block = matches[0]!;
    if (hunk.kind === "block_replace") resolved.push({ kind: "replace", start: block.start, end: block.end, body: [...hunk.body], line: hunk.line });
    else if (hunk.kind === "block_delete") resolved.push({ kind: "delete", start: block.start, end: block.end, line: hunk.line });
    else if (hunk.kind === "block_insert_before") resolved.push({ kind: "insert", position: "before", lineNumber: block.start, body: [...hunk.body], line: hunk.line });
    else resolved.push({ kind: "insert", position: "after", lineNumber: block.end, body: [...hunk.body], line: hunk.line });
    skipRepair.push(false);
    fromMatchReplace.push(false);
    const operation = hunk.kind === "block_replace"
      ? "REPLACE BLOCK AT"
      : hunk.kind === "block_delete"
        ? "DELETE BLOCK AT"
        : hunk.kind === "block_insert_before"
          ? "INSERT BEFORE BLOCK AT"
          : "INSERT AFTER BLOCK AT";
    warnings.push(`Resolved ${operation} ${hunk.anchor} to original lines ${block.start}..${block.end} (${block.label}).`);
  }
  return { hunks: resolved, skipRepair, fromMatchReplace, warnings, snappedNotes, blocks };
}

function findUniqueTrimmedBoundaryLineMatch(
  source: readonly string[],
  oldLines: readonly string[],
  body: readonly string[],
):
  | { kind: "unique"; startIdx: number; oldLen: number; body: string[] }
  | { kind: "ambiguous"; matches: number[]; oldLen: number }
  | undefined {
  if (oldLines.length < 2) return undefined;
  const hasLeadingBlank = oldLines[0]!.trim() === "";
  const hasTrailingBlank = oldLines[oldLines.length - 1]!.trim() === "";
  if (!hasLeadingBlank && !hasTrailingBlank) return undefined;

  const variants: Array<{ trimLead: boolean; trimTrail: boolean }> = [];
  if (hasLeadingBlank) variants.push({ trimLead: true, trimTrail: false });
  if (hasTrailingBlank) variants.push({ trimLead: false, trimTrail: true });
  if (hasLeadingBlank && hasTrailingBlank) variants.push({ trimLead: true, trimTrail: true });

  for (const v of variants) {
    const startSlice = v.trimLead ? 1 : 0;
    const endSlice = v.trimTrail ? oldLines.length - 1 : oldLines.length;
    if (endSlice <= startSlice) continue;
    const trimmedOld = oldLines.slice(startSlice, endSlice);
    if (!trimmedOld.some(l => l.trim().length > 0)) continue;
    const hits = findExactLineMatches(source, trimmedOld);
    if (hits.length === 0) continue;
    if (hits.length > 1) {
      return { kind: "ambiguous", matches: hits, oldLen: trimmedOld.length };
    }
    let nextBody = [...body];
    if (v.trimLead && nextBody.length > 0 && nextBody[0]!.trim() === "") {
      nextBody = nextBody.slice(1);
    }
    if (v.trimTrail && nextBody.length > 0 && nextBody[nextBody.length - 1]!.trim() === "") {
      nextBody = nextBody.slice(0, -1);
    }
    return { kind: "unique", startIdx: hits[0]!, oldLen: trimmedOld.length, body: nextBody };
  }
  return undefined;
}

function findExactLineMatches(source: readonly string[], needle: readonly string[]): number[] {
  const hits: number[] = [];
  if (needle.length === 0 || needle.length > source.length) return hits;
  const maxStart = source.length - needle.length;
  for (let start = 0; start <= maxStart; start++) {
    let ok = true;
    for (let offset = 0; offset < needle.length; offset++) {
      if (source[start + offset] !== needle[offset]) { ok = false; break; }
    }
    if (ok) hits.push(start);
  }
  return hits;
}

const FUZZY_MATCH_MAX_LINES = 12;

function normalizeLineForFuzzy(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function tokenizeLineForFuzzy(line: string): Set<string> {
  const tokens = line.toLowerCase().match(/[a-z0-9_$]+/g);
  return new Set(tokens ?? []);
}

function fuzzyLineSimilarity(a: string, b: string): number {
  if (a === b) return 1.0;
  const ta = a.trim();
  const tb = b.trim();
  if (ta === tb) return ta.length === 0 ? 0.95 : 0.92;
  const na = normalizeLineForFuzzy(a);
  const nb = normalizeLineForFuzzy(b);
  if (na === nb) return 0.88;
  if (na.replace(/['"`]/g, '"') === nb.replace(/['"`]/g, '"')) return 0.85;
  const tokA = tokenizeLineForFuzzy(na);
  const tokB = tokenizeLineForFuzzy(nb);
  if (tokA.size === 0 && tokB.size === 0) return 0;
  let inter = 0;
  for (const t of tokA) if (tokB.has(t)) inter++;
  const union = tokA.size + tokB.size - inter;
  return union > 0 ? (inter / union) * 0.82 : 0;
}

function classifyLineMismatch(actual: string, expected: string): string {
  if (actual.trim() === expected.trim()) return "whitespace/indent differs";
  const na = normalizeLineForFuzzy(actual);
  const nb = normalizeLineForFuzzy(expected);
  if (na === nb) return "spacing differs";
  if (na.replace(/['"`]/g, '"') === nb.replace(/['"`]/g, '"')) return "quote/spacing differs";
  return "content differs";
}

function alignFuzzyWindow(
  windowLines: readonly string[],
  oldLines: readonly string[],
): { score: number; pairs: Array<{ diskIdx: number | null; oldIdx: number | null; sim: number }> } {
  const m = windowLines.length;
  const n = oldLines.length;
  if (m === n) {
    let sum = 0;
    const pairs: Array<{ diskIdx: number | null; oldIdx: number | null; sim: number }> = [];
    for (let i = 0; i < m; i++) {
      const sim = fuzzyLineSimilarity(windowLines[i]!, oldLines[i]!);
      sum += sim;
      pairs.push({ diskIdx: i, oldIdx: i, sim });
    }
    return { score: m > 0 ? sum / m : 0, pairs };
  }
  if (m > 60 || n > 60) {
    const minLen = Math.min(m, n);
    let sum = 0;
    const pairs: Array<{ diskIdx: number | null; oldIdx: number | null; sim: number }> = [];
    for (let i = 0; i < minLen; i++) {
      const sim = fuzzyLineSimilarity(windowLines[i]!, oldLines[i]!);
      sum += sim;
      pairs.push({ diskIdx: i, oldIdx: i, sim });
    }
    return { score: sum / Math.max(m, n), pairs };
  }
  // Monotone DP alignment to detect missing or extra lines inside the block
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const step: Uint8Array[] = Array.from({ length: m + 1 }, () => new Uint8Array(n + 1)); // 1=diag, 2=up(extra disk), 3=left(missing old)
  for (let i = 1; i <= m; i++) step[i]![0] = 2;
  for (let j = 1; j <= n; j++) step[0]![j] = 3;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const diag = dp[i - 1]![j - 1]! + fuzzyLineSimilarity(windowLines[i - 1]!, oldLines[j - 1]!);
      const up = dp[i - 1]![j]!;
      const left = dp[i]![j - 1]!;
      if (diag >= up && diag >= left) {
        dp[i]![j] = diag;
        step[i]![j] = 1;
      } else if (up >= left) {
        dp[i]![j] = up;
        step[i]![j] = 2;
      } else {
        dp[i]![j] = left;
        step[i]![j] = 3;
      }
    }
  }
  const pairs: Array<{ diskIdx: number | null; oldIdx: number | null; sim: number }> = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    const dir = step[i]![j]!;
    if (dir === 1 && i > 0 && j > 0) {
      pairs.push({ diskIdx: i - 1, oldIdx: j - 1, sim: fuzzyLineSimilarity(windowLines[i - 1]!, oldLines[j - 1]!) });
      i--;
      j--;
    } else if (dir === 2 && i > 0) {
      pairs.push({ diskIdx: i - 1, oldIdx: null, sim: 0 });
      i--;
    } else if (j > 0) {
      pairs.push({ diskIdx: null, oldIdx: j - 1, sim: 0 });
      j--;
    } else {
      break;
    }
  }
  pairs.reverse();
  const denom = Math.max(m, n);
  const rawScore = denom > 0 ? dp[m]![n]! / denom : 0;
  const lengthPenalty = 0.03 * Math.abs(m - n);
  return { score: Math.max(0, rawScore - lengthPenalty), pairs };
}

function formatNearestMatchCandidate(sourceLines: readonly string[], oldLines: readonly string[]): string {
  const N = sourceLines.length;
  const M = oldLines.length;
  if (N === 0 || M === 0) return "";

  const normSource = sourceLines.map(normalizeLineForFuzzy);
  const normOld = oldLines.map(normalizeLineForFuzzy);
  const candidateStarts = new Set<number>();

  // Phase 1: anchor on any non-empty normalized line match (including first/last anchors)
  const normIndex = new Map<string, number[]>();
  for (let i = 0; i < N; i++) {
    const key = normSource[i]!;
    if (!key) continue;
    let list = normIndex.get(key);
    if (!list) { list = []; normIndex.set(key, list); }
    if (list.length < 32) list.push(i);
  }
  for (let j = 0; j < M; j++) {
    const key = normOld[j]!;
    if (!key) continue;
    const hits = normIndex.get(key);
    if (!hits) continue;
    for (const idx of hits) {
      candidateStarts.add(Math.max(0, Math.min(N - 1, idx - j)));
    }
  }

  // Phase 2: fallback anchor via highest-similarity single line (handles quote/typo diffs on every line)
  if (candidateStarts.size === 0) {
    let anchorJ = 0;
    for (let j = 1; j < M; j++) {
      if (normOld[j]!.length > normOld[anchorJ]!.length) anchorJ = j;
    }
    if (normOld[anchorJ]!.length > 0) {
      const scored: Array<{ idx: number; sim: number }> = [];
      for (let i = 0; i < N; i++) {
        const sim = fuzzyLineSimilarity(sourceLines[i]!, oldLines[anchorJ]!);
        if (sim >= 0.45) scored.push({ idx: i, sim });
      }
      scored.sort((a, b) => b.sim - a.sim || a.idx - b.idx);
      for (const hit of scored.slice(0, 20)) {
        candidateStarts.add(Math.max(0, Math.min(N - 1, hit.idx - anchorJ)));
      }
    }
  }

  if (candidateStarts.size === 0) return "";

  const tryLengths = M === 1
    ? [1]
    : M <= 60
      ? [...new Set([M, M + 1, Math.max(1, M - 1), M + 2, Math.max(1, M - 2)])]
      : [M];

  let best:
    | { start: number; end: number; score: number; pairs: Array<{ diskIdx: number | null; oldIdx: number | null; sim: number }> }
    | undefined;

  for (const start of candidateStarts) {
    for (const len of tryLengths) {
      if (start + len > N) continue;
      const slice = sourceLines.slice(start, start + len);
      const aligned = alignFuzzyWindow(slice, oldLines);
      if (!best || aligned.score > best.score) {
        best = { start, end: start + len - 1, score: aligned.score, pairs: aligned.pairs };
      }
    }
  }

  const minScore = M === 1 ? 0.5 : 0.45;
  if (!best || best.score < minScore) return "";

  const renderedRows: string[] = [];
  let firstDiffRow = -1;
  for (const pair of best.pairs) {
    if (pair.diskIdx !== null && pair.oldIdx !== null) {
      const ln = best.start + pair.diskIdx + 1;
      const actual = sourceLines[best.start + pair.diskIdx] ?? "";
      const expected = oldLines[pair.oldIdx] ?? "";
      if (actual === expected) {
        renderedRows.push(`    ${ln}:${clipDiagnosticRow(actual)}`);
      } else {
        if (firstDiffRow < 0) firstDiffRow = renderedRows.length;
        const reason = classifyLineMismatch(actual, expected);
        const expPreview = clipDiagnosticRow(expected).slice(0, 72);
        renderedRows.push(`>>> ${ln}:${clipDiagnosticRow(actual)}  // ${reason} (vs -OLD: ${JSON.stringify(expPreview)})`);
      }
    } else if (pair.diskIdx !== null) {
      if (firstDiffRow < 0) firstDiffRow = renderedRows.length;
      const ln = best.start + pair.diskIdx + 1;
      const actual = sourceLines[best.start + pair.diskIdx] ?? "";
      renderedRows.push(`>>> ${ln}:${clipDiagnosticRow(actual)}  // extra line on disk (not in -OLD)`);
    } else if (pair.oldIdx !== null) {
      if (firstDiffRow < 0) firstDiffRow = renderedRows.length;
      const expected = oldLines[pair.oldIdx] ?? "";
      const expPreview = clipDiagnosticRow(expected).slice(0, 80);
      renderedRows.push(`>>> (missing on disk) -OLD: ${JSON.stringify(expPreview)}`);
    }
  }

  let displayRows = renderedRows;
  let omittedCount = 0;
  if (renderedRows.length > FUZZY_MATCH_MAX_LINES) {
    const focus = firstDiffRow >= 0 ? firstDiffRow : 0;
    const maxSlice = FUZZY_MATCH_MAX_LINES - 1;
    const sliceStart = Math.max(0, Math.min(renderedRows.length - maxSlice, focus - 2));
    displayRows = renderedRows.slice(sliceStart, sliceStart + maxSlice);
    omittedCount = renderedRows.length - displayRows.length;
  }

  const startLine = best.start + 1;
  const endLine = best.end + 1;
  const lines = [
    `Nearest candidate at L${startLine}..${endLine}:`,
    ...displayRows,
    ...(omittedCount > 0 ? [`    … (${omittedCount} more line(s) omitted)`] : []),
  ];
  return `\n${lines.join("\n")}`;
}

function mergeBlockLists(existing: SnapshotBlock[] | undefined, incoming: SnapshotBlock[]): SnapshotBlock[] {
  const byId = new Map((existing ?? []).map(block => [`${block.start}:${block.end}:${block.kind}:${block.label}`, block]));
  for (const block of incoming) byId.set(`${block.start}:${block.end}:${block.kind}:${block.label}`, block);
  return [...byId.values()].sort((a, b) => a.start - b.start || a.end - b.end || a.label.localeCompare(b.label));
}

interface RepairedOperations {
  hunks: Array<ConcreteHunk | undefined>;
  warningsByOperation: string[][];
  outcomes: ChangeOutcome[];
}

function repairResolvedHunks(text: string, hunks: ConcreteHunk[], skipRepair: boolean[]): RepairedOperations {
  const repairableIndices = hunks.map((_, index) => index).filter(index => !skipRepair[index]);
  if (repairableIndices.length === 0) {
    return { hunks: [...hunks], warningsByOperation: hunks.map(() => []), outcomes: [] };
  }
  const repairableHunks = repairableIndices.map(index => hunks[index]!);
  try {
    const whole = repairConcreteHunks(text, repairableHunks);
    const outHunks: Array<ConcreteHunk | undefined> = [...hunks];
    const warningsByOperation: string[][] = hunks.map(() => []);
    repairableIndices.forEach((origIndex, pos) => {
      outHunks[origIndex] = whole.hunks[pos];
      warningsByOperation[origIndex] = whole.byHunk[pos] ?? [];
    });
    return { hunks: outHunks, warningsByOperation, outcomes: [] };
  } catch {
    // Fall back to per-operation repair so one ambiguous operation cannot erase valid siblings.
  }
  const repaired: Array<ConcreteHunk | undefined> = [];
  const warningsByOperation: string[][] = [];
  const outcomes: ChangeOutcome[] = [];
  for (let index = 0; index < hunks.length; index++) {
    const hunk = hunks[index]!;
    if (skipRepair[index]) {
      repaired.push(hunk);
      warningsByOperation.push([]);
      continue;
    }
    try {
      const result = repairConcreteHunks(text, [hunk]);
      repaired.push(result.hunks[0]);
      warningsByOperation.push(result.byHunk[0] ?? []);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      repaired.push(undefined);
      warningsByOperation.push([]);
      outcomes.push({ status: "rejected", reason: "repair_ambiguous", operationLine: hunk.line, detail });
    }
  }
  return { hunks: repaired, warningsByOperation, outcomes };
}

async function filterRepairsBySyntaxMonotonicity(input: {
  path: string;
  baseText: string;
  resolved: ConcreteHunk[];
  repaired: RepairedOperations;
  syntaxResolver?: SyntaxDiagnosticsResolver;
  signal?: AbortSignal;
}): Promise<RepairedOperations> {
  const repairedIndices: number[] = [];
  for (let i = 0; i < input.resolved.length; i++) {
    const cand = input.repaired.hunks[i];
    if (cand && !hunksEqual(input.resolved[i], cand)) repairedIndices.push(i);
  }
  if (repairedIndices.length === 0 || !structuralLanguage(input.path) || input.signal?.aborted) {
    return input.repaired;
  }

  const split = splitLogicalLines(input.baseText);
  const sourceLines = split.lines;
  const applyCandidate = (hunks: ReadonlyArray<ConcreteHunk | undefined>): string => {
    const islands: TargetIsland[] = [];
    for (let opIdx = 0; opIdx < hunks.length; opIdx++) {
      const hunk = hunks[opIdx];
      if (!hunk) continue;
      try {
        const compiled = compileTarget(sourceLines, hunk, {
          sectionIndex: 0,
          operationIndex: opIdx,
          inputOrder: hunk.line,
          operationLine: hunk.line,
        });
        islands.push(...compiled.islands);
      } catch {
        // Out-of-bounds hunks are reported later by compileCurrentTargetOutcomes.
      }
    }
    return joinLogicalLines(applyTargetIslands(sourceLines, islands), split.trailingNewline);
  };

  const beforeDiags = await resolveCachedSyntaxDiagnostics({
    path: input.path,
    text: input.baseText,
    signal: input.signal,
    resolveDiagnostics: input.syntaxResolver,
  });

  const chosenHunks: Array<ConcreteHunk | undefined> = input.resolved.map((hunk, i) =>
    input.repaired.hunks[i] === undefined ? undefined : hunk,
  );
  const chosenWarnings: string[][] = input.resolved.map(() => []);

  if (!beforeDiags || input.signal?.aborted) {
    // Syntax oracle unavailable: never accept destructive line removals blindly.
    for (const idx of repairedIndices) {
      const lit = input.resolved[idx]!;
      const cand = input.repaired.hunks[idx]!;
      const isDestructiveRemoval = lit.kind === "replace" && cand.kind === "replace" && cand.body.length < lit.body.length;
      if (!isDestructiveRemoval) {
        chosenHunks[idx] = cand;
        chosenWarnings[idx] = input.repaired.warningsByOperation[idx] ?? [];
      }
    }
    return { hunks: chosenHunks, warningsByOperation: chosenWarnings, outcomes: input.repaired.outcomes };
  }

  for (const idx of repairedIndices) {
    const lit = input.resolved[idx]!;
    const cand = input.repaired.hunks[idx]!;
    const isDestructiveRemoval = lit.kind === "replace" && cand.kind === "replace" && cand.body.length < lit.body.length;
    const isCloserRestore = lit.kind === "replace" && cand.kind === "replace" && cand.body.length > lit.body.length;
    const isInsertShift = lit.kind === "insert" && cand.kind === "insert" && lit.position === "after" && cand.position === "after" && cand.lineNumber !== lit.lineNumber;

    const baseCandidateText = applyCandidate(chosenHunks);
    const trialHunks = chosenHunks.map((h, j) => j === idx ? cand : h);
    const repairedCandidateText = applyCandidate(trialHunks);
    if (baseCandidateText === repairedCandidateText) continue;

    const [baseDiags, candDiags] = await Promise.all([
      resolveCachedSyntaxDiagnostics({ path: input.path, text: baseCandidateText, signal: input.signal, resolveDiagnostics: input.syntaxResolver }),
      resolveCachedSyntaxDiagnostics({ path: input.path, text: repairedCandidateText, signal: input.signal, resolveDiagnostics: input.syntaxResolver }),
    ]);
    if (!baseDiags || !candDiags || input.signal?.aborted) {
      if (!isDestructiveRemoval) {
        chosenHunks[idx] = cand;
        chosenWarnings[idx] = input.repaired.warningsByOperation[idx] ?? [];
      }
      continue;
    }

    const baseErr = diffSyntaxDiagnostics(input.baseText, baseCandidateText, beforeDiags, baseDiags).unabsorbed.length;
    const candErr = diffSyntaxDiagnostics(input.baseText, repairedCandidateText, beforeDiags, candDiags).unabsorbed.length;
    let accept = false;
    if (isDestructiveRemoval) {
      const opWarnings = input.repaired.warningsByOperation[idx] ?? [];
      const pureNonStructuralTwoSidedEcho = opWarnings.length > 0
        && opWarnings.every(w => w === "removed duplicated unchanged boundary lines")
        && lit.kind === "replace"
        && lit.body.length >= 2
        && !isStructuralBoundary(lit.body[0]!)
        && !isStructuralBoundary(lit.body.at(-1)!);
      // Never delete a structural/one-sided boundary line unless it strictly reduces Tree-sitter errors.
      accept = pureNonStructuralTwoSidedEcho ? candErr <= baseErr : candErr < baseErr;
    } else if (isCloserRestore) {
      accept = candErr < baseErr
        || (candErr <= baseErr && delimiterImbalance(splitLogicalLines(repairedCandidateText).lines) < delimiterImbalance(splitLogicalLines(baseCandidateText).lines));
    } else if (isInsertShift) {
      accept = candErr <= baseErr
        && delimiterImbalance(splitLogicalLines(repairedCandidateText).lines) <= delimiterImbalance(splitLogicalLines(baseCandidateText).lines);
    } else {
      accept = candErr <= baseErr;
    }
    if (accept) {
      chosenHunks[idx] = cand;
      chosenWarnings[idx] = input.repaired.warningsByOperation[idx] ?? [];
    }
  }
  return { hunks: chosenHunks, warningsByOperation: chosenWarnings, outcomes: input.repaired.outcomes };
}

interface TargetOutcomePreparation {
  outcomes: ChangeOutcome[];
  targets: TargetIsland[];
  warnings: string[];
}

function compileCurrentTargetOutcomes(
  section: PatchSection,
  beforeNormalized: string,
  source: string[],
  resolved: ConcreteHunk[],
  repaired: Array<ConcreteHunk | undefined>,
  repairWarnings: string[][],
  initialOutcomes: ChangeOutcome[],
  snappedNotes?: ReadonlyMap<number, string>,
): TargetOutcomePreparation {
  const outcomes: ChangeOutcome[] = [...initialOutcomes];
  let phantomDeletes = 0;
  for (let operationIndex = 0; operationIndex < repaired.length; operationIndex++) {
    const hunk = repaired[operationIndex];
    if (!hunk) continue;
    if (beforeNormalized.endsWith("\n") && hunk.kind === "delete" && hunk.start === source.length + 1 && hunk.end === hunk.start) {
      outcomes.push({ status: "skipped", reason: "no_change", operationLine: hunk.line });
      phantomDeletes++;
      continue;
    }
    const origin = { sectionIndex: section.headerLine, operationIndex, inputOrder: hunk.line, operationLine: hunk.line };
    let target;
    try {
      target = compileTarget(source, hunk, origin);
    } catch (error) {
      outcomes.push({ status: "rejected", reason: "bounds", operationLine: hunk.line, detail: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (target.converged) {
      outcomes.push({ status: "skipped", reason: "no_change", operationLine: hunk.line });
      continue;
    }
    const snappedWarning = snappedNotes?.get(operationIndex);
    const wasRepaired = Boolean(snappedWarning) || !hunksEqual(resolved[operationIndex], hunk);
    const combinedWarning = [snappedWarning, ...(repairWarnings[operationIndex] ?? [])].filter(Boolean).join("; ");
    for (const change of target.islands) {
      const concrete = hunk.kind === "insert" ? { ...hunk, body: [...hunk.body] } : targetIslandToHunk(change, source.length);
      outcomes.push(wasRepaired
        ? { status: "repaired", island: change, hunk: concrete, warning: combinedWarning || "The authored replacement was deterministically repaired." }
        : { status: "accepted", island: change, hunk: concrete });
    }
  }
  const conflicted = rejectTargetConflicts(outcomes);
  return {
    outcomes: conflicted,
    targets: acceptedTargets(conflicted),
    warnings: phantomDeletes ? [`Skipped ${phantomDeletes} deletion(s) of the synthetic trailing split row; the real final newline and blank lines are unchanged.`] : [],
  };
}

function summarizeExternalDriftRanges(previousLines: readonly string[], currentLines: readonly string[]): string {
  if (previousLines.length + currentLines.length > 40_000) {
    let start = 0;
    const minLen = Math.min(previousLines.length, currentLines.length);
    while (start < minLen && previousLines[start] === currentLines[start]) start++;
    let prevEnd = previousLines.length - 1;
    let curEnd = currentLines.length - 1;
    while (prevEnd >= start && curEnd >= start && previousLines[prevEnd] === currentLines[curEnd]) {
      prevEnd--;
      curEnd--;
    }
    if (curEnd >= start) {
      const s = start + 1;
      const e = curEnd + 1;
      return `external changes at ${s === e ? `L${s}` : `L${s}..${e}`}`;
    }
    if (prevEnd >= start) {
      const s = start + 1;
      const e = prevEnd + 1;
      return `external changes at deleted old ${s === e ? `L${s}` : `L${s}..${e}`}`;
    }
    return "external changes at trailing newline";
  }
  const chunks = diffArrays([...previousLines], [...currentLines]);
  const ranges: string[] = [];
  let prevLine = 1;
  let curLine = 1;
  for (let i = 0; i < chunks.length; ) {
    const chunk = chunks[i]!;
    if (!chunk.added && !chunk.removed) {
      prevLine += chunk.value.length;
      curLine += chunk.value.length;
      i++;
      continue;
    }
    const prevStart = prevLine;
    const curStart = curLine;
    let removedCount = 0;
    let addedCount = 0;
    while (i < chunks.length && (chunks[i]!.added || chunks[i]!.removed)) {
      const c = chunks[i]!;
      if (c.removed) {
        removedCount += c.value.length;
        prevLine += c.value.length;
      } else if (c.added) {
        addedCount += c.value.length;
        curLine += c.value.length;
      }
      i++;
    }
    if (addedCount > 0) {
      const curEnd = curStart + addedCount - 1;
      ranges.push(curStart === curEnd ? `L${curStart}` : `L${curStart}..${curEnd}`);
    } else if (removedCount > 0) {
      const prevEnd = prevStart + removedCount - 1;
      const oldSpan = prevStart === prevEnd ? `L${prevStart}` : `L${prevStart}..${prevEnd}`;
      const atCur = currentLines.length === 0 ? "file emptied" : curStart > currentLines.length ? "at EOF" : `at L${curStart}`;
      ranges.push(`deleted old ${oldSpan} (${atCur})`);
    }
  }
  if (ranges.length === 0) return "external changes at trailing newline";
  const shown = ranges.slice(0, 6);
  const more = ranges.length > shown.length ? ` (+${ranges.length - shown.length} more)` : "";
  return `external changes at ${shown.join(", ")}${more}`;
}

async function compileStaleTargetOutcomes(
  section: PatchSection,
  canonicalPath: string,
  display: string,
  snapshot: Snapshot,
  currentText: string,
  currentTag: string,
  resolved: ConcreteHunk[],
  repaired: Array<ConcreteHunk | undefined>,
  repairWarnings: string[][],
  initialOutcomes: ChangeOutcome[],
): Promise<TargetOutcomePreparation> {
  const previousLines = splitLogicalLines(snapshot.text).lines;
  const currentLines = splitLogicalLines(currentText).lines;
  const isHeadSnapshot = snapshots.head(canonicalPath) === snapshot;
  const isExternalDrift = isHeadSnapshot || !snapshots.byContent(canonicalPath, currentText);
  if (process.env.JEITO_STRICT_EXTERNAL_HASH === "1" && isExternalDrift) {
    const externalNote = summarizeExternalDriftRanges(previousLines, currentLines);
    throw mismatchError(
      display,
      section,
      currentTag,
      currentText,
      true,
      `[external edit detected under multiplayer strict-hash mode] ${externalNote}`,
    );
  }
  const outcomes: ChangeOutcome[] = [...initialOutcomes];
  const warnings: string[] = [];
  let phantomDeletes = 0;
  const { recoverEditAsync } = await import("./edit-recovery.ts");

  for (let operationIndex = 0; operationIndex < repaired.length; operationIndex++) {
    const authored = repaired[operationIndex];
    if (!authored) continue;
    if (snapshot.text.endsWith("\n") && authored.kind === "delete" && authored.start === previousLines.length + 1 && authored.end === authored.start) {
      outcomes.push({ status: "skipped", reason: "no_change", operationLine: authored.line });
      phantomDeletes++;
      continue;
    }
    const origin = { sectionIndex: section.headerLine, operationIndex, inputOrder: authored.line, operationLine: authored.line };
    let target;
    try {
      target = compileTarget(previousLines, authored, origin);
    } catch (error) {
      outcomes.push({ status: "rejected", reason: "bounds", operationLine: authored.line, detail: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (target.converged) {
      outcomes.push({ status: "skipped", reason: "no_change", operationLine: authored.line });
      continue;
    }
    const wasRepaired = !hunksEqual(resolved[operationIndex], authored);
    for (const change of target.islands) {
      const recovered = await recoverEditAsync({
        previousText: snapshot.text,
        currentText,
        hunks: [targetIslandToHunk(change, previousLines.length)],
        isHeadSnapshot,
      });
      if (!recovered.ok) {
        // Zero HELD/RETRY ceremony: fail cleanly with fresh [display#CURRENT_TAG] + ±5 window.
        throw mismatchError(display, section, currentTag, currentText, true, `${recovered.reason}: ${recovered.detail}`);
      }
      const recoveredLines = splitLogicalLines(recovered.text).lines;
      const recoveredTarget = compileTextTarget(currentLines, recoveredLines, change);
      if (recovered.method === "three_way" && !recoveredTarget.converged) {
        const guardFailure = verifyThreeWayPreImage(previousLines, currentLines, change, recoveredTarget.islands);
        if (guardFailure) {
          throw mismatchError(display, section, currentTag, currentText, true, guardFailure);
        }
      }
      warnings.push(...recovered.warnings);
      if (recoveredTarget.converged) {
        outcomes.push({ status: "skipped", reason: "no_change", operationLine: change.operationLine });
        continue;
      }
      for (const recoveredIsland of recoveredTarget.islands) {
        const concrete = targetIslandToHunk(recoveredIsland, currentLines.length);
        outcomes.push(wasRepaired
          ? { status: "repaired", island: recoveredIsland, hunk: concrete, warning: repairWarnings[operationIndex]?.join("; ") || "The authored replacement was deterministically repaired." }
          : { status: "accepted", island: recoveredIsland, hunk: concrete });
      }
    }
  }
  const conflicted = rejectTargetConflicts(outcomes);
  if (phantomDeletes) warnings.push(`Skipped ${phantomDeletes} deletion(s) of the synthetic trailing split row; the real final newline and blank lines are unchanged.`);
  return { outcomes: conflicted, targets: acceptedTargets(conflicted), warnings };
}

function verifyThreeWayPreImage(
  previousLines: readonly string[],
  currentLines: readonly string[],
  change: TargetIsland,
  recoveredIslands: readonly TargetIsland[],
): string | undefined {
  if (recoveredIslands.length === 0) return undefined;
  if (change.kind !== "insert") {
    const preImage = previousLines.slice(change.sourceStartIndex, change.sourceEndIndex);
    if (preImage.length === 0) return undefined;
    const relStart = Math.min(...recoveredIslands.map(island => island.sourceStartIndex));
    const relEnd = Math.max(...recoveredIslands.map(island => island.sourceEndIndex));
    const currentSlice = currentLines.slice(relStart, relEnd);
    if (currentSlice.length !== preImage.length || !currentSlice.every((line, index) => line === preImage[index])) {
      return "ambiguous_three_way: relocated target rows no longer match the snapshot pre-image";
    }
    const matches = findExactLineMatches(currentLines, preImage);
    if (matches.length !== 1) {
      return `ambiguous_three_way: target pre-image appears ${matches.length} times in current file`;
    }
    return undefined;
  }
  const ctxStart = Math.max(0, change.sourceStartIndex - 1);
  const ctxEnd = Math.min(previousLines.length, change.sourceStartIndex + 1);
  const preContext = previousLines.slice(ctxStart, ctxEnd);
  if (preContext.length === 0) return undefined;
  const relPoint = recoveredIslands[0]!.sourceStartIndex;
  const beforeCount = change.sourceStartIndex - ctxStart;
  const afterCount = ctxEnd - change.sourceStartIndex;
  const currentContext = currentLines.slice(relPoint - beforeCount, relPoint + afterCount);
  if (currentContext.length !== preContext.length || !currentContext.every((line, index) => line === preContext[index])) {
    return "ambiguous_three_way: insertion anchor context no longer matches the snapshot pre-image";
  }
  const matches = findExactLineMatches(currentLines, preContext);
  if (matches.length !== 1) {
    return `ambiguous_three_way: insertion anchor context appears ${matches.length} times in current file`;
  }
  return undefined;
}

function rejectTargetConflicts(outcomes: ChangeOutcome[]): ChangeOutcome[] {
  const candidates = outcomes.flatMap((outcome, index) => outcome.status === "accepted" || outcome.status === "repaired" ? [{ outcome, index }] : []);
  const rejected = new Set<number>();
  for (let left = 0; left < candidates.length; left++) {
    for (let right = left + 1; right < candidates.length; right++) {
      const a = candidates[left]!;
      const b = candidates[right]!;
      if (targetIslandsConflict(a.outcome.island, b.outcome.island)) {
        rejected.add(a.index);
        rejected.add(b.index);
      }
    }
  }
  return outcomes.map((outcome, index) => rejected.has(index) && (outcome.status === "accepted" || outcome.status === "repaired")
    ? { status: "rejected", reason: "conflict", operationLine: outcome.island.operationLine, island: outcome.island, detail: `Input line ${outcome.island.operationLine} conflicts with another resolved change at the same current coordinates.` }
    : outcome);
}

function targetIslandsConflict(left: TargetIsland, right: TargetIsland): boolean {
  if (left.kind === "insert" && right.kind === "insert") return false;
  if (left.kind === "insert") return left.sourceStartIndex > right.sourceStartIndex && left.sourceStartIndex < right.sourceEndIndex;
  if (right.kind === "insert") return right.sourceStartIndex > left.sourceStartIndex && right.sourceStartIndex < left.sourceEndIndex;
  return left.sourceStartIndex < right.sourceEndIndex && right.sourceStartIndex < left.sourceEndIndex;
}

function acceptedTargets(outcomes: ChangeOutcome[]): TargetIsland[] {
  return outcomes.flatMap(outcome => outcome.status === "accepted" || outcome.status === "repaired" ? [outcome.island] : []);
}

function hunksEqual(left: ConcreteHunk | undefined, right: ConcreteHunk): boolean {
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right);
}

async function currentFileIdentity(path: string): Promise<string> {
  return fileIdentity(await stat(path));
}

function fileIdentity(info: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

function hunkAnchorLines(hunks: Hunk[], currentLines: readonly string[] = []): number[] {
  const lines = new Set<number>();
  for (const hunk of hunks) {
    if (hunk.kind === "replace" || hunk.kind === "delete") {
      for (let line = hunk.start; line <= hunk.end; line++) lines.add(line);
    } else if (hunk.kind === "insert") {
      if (hunk.position === "before" || hunk.position === "after") lines.add(hunk.lineNumber);
    } else if (hunk.kind === "match_replace") {
      if (currentLines.length > 0 && hunk.oldLines.length > 0) {
        const full = findExactLineMatches(currentLines, hunk.oldLines);
        if (full.length > 0) {
          for (let offset = 0; offset < hunk.oldLines.length; offset++) lines.add(full[0]! + 1 + offset);
        } else {
          let anchored = false;
          for (const candidate of hunk.oldLines) {
            if (!candidate.trim()) continue;
            const exactIdx = currentLines.indexOf(candidate);
            if (exactIdx >= 0) { lines.add(exactIdx + 1); anchored = true; break; }
          }
          if (!anchored) {
            for (const candidate of hunk.oldLines) {
              const needle = candidate.trim();
              if (!needle) continue;
              const trimmedIdx = currentLines.findIndex(row => row.trim() === needle);
              if (trimmedIdx >= 0) { lines.add(trimmedIdx + 1); break; }
            }
          }
        }
      }
    } else if ("anchor" in hunk && typeof hunk.anchor === "number") {
      lines.add(hunk.anchor);
    }
  }
  return [...lines].sort((a, b) => a - b);
}

function mismatchError(display: string, section: PatchSection, currentTag: string, currentText: string, recognized: boolean, recoveryDetail?: string): Error {
  const lines = splitLogicalLines(currentText).lines;
  const anchors = hunkAnchorLines(section.hunks, lines);
  const contextLines = new Set<number>();
  if (anchors.length > 0) {
    for (const anchor of anchors) {
      const clamped = Math.min(Math.max(1, anchor), Math.max(1, lines.length));
      for (let line = Math.max(1, clamped - MISMATCH_WINDOW_RADIUS); line <= Math.min(lines.length, clamped + MISMATCH_WINDOW_RADIUS); line++) {
        contextLines.add(line);
        if (contextLines.size >= MISMATCH_MAX_LINES) break;
      }
      if (contextLines.size >= MISMATCH_MAX_LINES) break;
    }
  } else {
    for (let line = 1; line <= Math.min(lines.length, MISMATCH_MAX_LINES); line++) contextLines.add(line);
  }
  const sorted = [...contextLines].sort((a, b) => a - b);
  const preview = sorted.map(line => {
    const raw = lines[line - 1] ?? "";
    const shown = raw.length > MISMATCH_MAX_COLS ? `${raw.slice(0, MISMATCH_MAX_COLS)}… (${raw.length} chars)` : raw;
    return `${line}:${shown}`;
  }).join("\n");
  const failureKind = recognized ? "stale_hash" : "unknown_hash";
  const reason = recognized
    ? `the file changed since #${section.tag}${recoveryDetail ? ` (${recoveryDetail})` : ""}`
    : `hash #${section.tag} does not match current file #${currentTag}`;
  return new Error(
    `Edit rejected: ${failureKind}; ${display}: ${reason}.\n[${display}#${currentTag}]\n${preview}\nRetry using [${display}#${currentTag}] and the current line numbers above.`,
  );
}

function applyTargets(text: string, targets: TargetIsland[]): string {
  const split = splitLogicalLines(text);
  return joinLogicalLines(applyTargetIslands(split.lines, targets), split.trailingNewline);
}

type EditShift = ReturnType<typeof shiftRows> & { ordered: TargetIsland[] };

function editShift(targets: readonly TargetIsland[]): EditShift {
  const ordered = [...targets].sort((a, b) => a.inputOrder - b.inputOrder);
  return { ordered, ...shiftRows(ordered.map(change => ({ sourceStartIndex: change.sourceStartIndex, sourceEndIndex: change.sourceEndIndex, written: change.body.length }))) };
}

function rangeRows(range: { start: number; end: number }): number[] {
  return Array.from({ length: range.end - range.start + 1 }, (_, offset) => range.start + offset);
}

export function blocksAfterEdit(blocks: SnapshotBlock[] | undefined, shift: Pick<EditShift, "row">, lineCount: number): SnapshotBlock[] | undefined {
  const remapped = (blocks ?? []).flatMap(block => {
    const start = block.end <= lineCount ? shift.row(block.start) : undefined;
    if (start === undefined) return [];
    for (let line = block.start; line <= block.end; line++) if (shift.row(line) !== start + line - block.start) return [];
    return [{ ...block, start, end: start + block.end - block.start }];
  });
  return remapped.length ? remapped : undefined;
}

function editLedger(item: PreparedSection, reserve: boolean, landed = true, operationLine?: number): string[] {
  const accepted = item.outcomes.filter((outcome): outcome is Extract<ChangeOutcome, { status: "accepted" | "repaired" }> => outcome.status === "accepted" || outcome.status === "repaired");
  const shift = editShift(landed ? accepted.map(outcome => outcome.island) : []);
  const before = splitLogicalLines(item.beforeNormalized).lines.length;
  const final = splitLogicalLines(item.finalText ?? item.afterNormalized).lines.length;
  const wide = "9".repeat(String(before + accepted.reduce((rows, outcome) => rows + outcome.island.body.length, 0) + 8).length);
  const rules: { operationLine: number; line: number; shift: number }[] = [];
  let previousShift = 0;
  const positioned = [...shift.ordered].sort((a, b) => a.sourceEndIndex - b.sourceEndIndex || a.inputOrder - b.inputOrder);
  positioned.forEach((island, index) => {
    const line = island.sourceEndIndex + 1, mapped = line <= before ? shift.row(line) : undefined;
    if (mapped === undefined || positioned[index + 1]?.sourceEndIndex === island.sourceEndIndex) return;
    if (mapped - line !== previousShift) rules.push({ operationLine: island.operationLine, line, shift: mapped - line });
    previousShift = mapped - line;
  });
  const entries = item.section.hunks.filter(hunk => operationLine === undefined || hunk.line === operationLine).map(hunk => {
    const changes = item.outcomes.filter(change => ("island" in change && change.island ? change.island.operationLine : "operationLine" in change ? change.operationLine : 0) === hunk.line);
    const applied = accepted.filter(change => change.island.operationLine === hunk.line);
    const islands = shift.ordered.filter(island => island.operationLine === hunk.line);
    const written = islands.flatMap(island => shift.written[shift.ordered.indexOf(island)]!.flatMap(rangeRows));
    if (landed && applied.length && hunk.kind === "replace" && item.section.tag === computeTag(item.beforeNormalized) && !changes.some(change => change.status === "rejected")) {
      for (let old = hunk.start; old <= hunk.end; old++) { const row = shift.row(old); if (row !== undefined) written.push(row); }
    }
    if (landed && applied.length && (hunk.kind === "replace" || hunk.kind === "block_replace" || hunk.kind === "match_replace") && !changes.some(change => change.status === "rejected") && written.length && (hunk.kind !== "replace" || item.section.tag !== computeTag(item.beforeNormalized))) {
      const rows = splitLogicalLines(item.finalText ?? item.afterNormalized).lines;
      const first = Math.min(...written), last = Math.max(...written);
      const starts: number[] = [];
      for (let start = Math.max(1, last - hunk.body.length + 1); start <= first; start++) {
        if (hunk.body.every((text, index) => rows[start + index - 1] === text)) starts.push(start);
      }
      if (starts.length === 1) written.push(...hunk.body.map((_, index) => starts[0]! + index));
    }
    const source = hunk.kind === "replace" || hunk.kind === "delete"
      ? `${hunk.start}${hunk.end === hunk.start ? "" : `..${hunk.end}`}`
      : "anchor" in hunk
        ? `${hunk.anchor}`
        : "symbol" in hunk
          ? hunk.symbol
          : "lineNumber" in hunk
            ? `${hunk.lineNumber}`
            : "";
    const command = hunk.kind === "replace"
      ? "REPLACE"
      : hunk.kind === "delete"
        ? "DELETE"
        : hunk.kind === "match_replace"
          ? "REPLACE MATCH"
          : hunk.kind === "block_replace"
            ? "REPLACE BLOCK AT"
            : hunk.kind === "block_delete"
              ? "DELETE BLOCK AT"
              : hunk.kind === "block_insert_before"
                ? "INSERT BEFORE BLOCK AT"
                : hunk.kind === "block_insert_after"
                  ? "INSERT AFTER BLOCK AT"
                  : hunk.kind === "symbol_replace"
                    ? "REPLACE SYMBOL"
                    : hunk.kind === "body_replace"
                      ? "REPLACE BODY"
                    : hunk.kind === "symbol_delete"
                      ? "DELETE SYMBOL"
                      : hunk.kind === "symbol_insert"
                        ? (hunk.position === "before" ? "INSERT BEFORE SYMBOL" : "INSERT AFTER SYMBOL")
                        : hunk.position === "head"
                          ? "INSERT AT START"
                          : hunk.position === "tail"
                            ? "INSERT AT END"
                            : `INSERT ${hunk.position.toUpperCase()}`;
    const gap = islands.length
      ? Math.min(...islands.map(island => shift.at[shift.ordered.indexOf(island)]!))
      : "start" in hunk
        ? hunk.start
        : "anchor" in hunk
          ? hunk.anchor
          : "lineNumber" in hunk
            ? hunk.lineNumber
            : hunk.kind === "insert" && hunk.position === "head"
              ? 1
              : before + 1;
    const rejected = changes.find(change => change.status === "rejected");
    const repaired = applied.find(change => change.status === "repaired");
    const status = rejected?.status === "rejected"
      ? `REJECTED: ${brief(rejected.detail, 120)}`
      : changes.every(change => change.status === "skipped")
        ? "unchanged"
        : "prepared-only";
    const target = written.length ? formatLineRanges(written) : gap > final ? "removed at end" : `removed at ${gap}`;
    const reservedTarget = reserve ? [target, formatLineRanges(islands.flatMap(island => shift.written[shift.ordered.indexOf(island)]!.flatMap(rangeRows)))].map(span => span.replace(/\d+/g, wide)).sort((a, b) => b.length - a.length)[0]! : target;
    const note = repaired?.status === "repaired" ? ` (repaired: ${brief(repaired.warning, 90)})` : "";
    return {
      at: written.length ? Math.min(...written) : gap,
      source: islands.length ? Math.min(...islands.map(island => island.sourceStartIndex)) : gap,
      text: `${command}${source ? ` ${source}` : ""} → ${landed && applied.length ? reserve ? `${reservedTarget}; ${status}${note}` : `${target}${note}${rejected ? `; ${status}` : ""}` : status}`,
      rules: reserve ? Array.from({ length: Math.max(1, islands.length) }, () => ({ line: Number(wide), shift: Number(wide) })) : rules.filter(rule => rule.operationLine === hunk.line),
    };
  });
  entries.sort((a, b) => a.at - b.at || a.source - b.source);
  return entries.map(entry => `  ${entry.text}${entry.rules.map(rule => `; old ${rule.line}+ shifted ${rule.shift >= 0 ? "+" : ""}${rule.shift}`).join("")}`);
}

function renderUnchangedResult(item: PreparedSection): string {
  return item.warnings.join("\n");
}

function renderEditResult(item: PreparedSection, tag: string): string {
  const { lines } = splitLogicalLines(item.finalText ?? item.afterNormalized);
  const shift = editShift(acceptedTargets(item.outcomes));
  const changed = new Set(shift.written.flat().flatMap(rangeRows));
  const long = (line: number) => lines[line - 1]!.length > 160;
  const blank = (line: number) => lines[line - 1]!.trim() === "";
  const shown = new Set<number>();
  const context = (from: number, step: number) => {
    const picked: number[] = [];
    for (let line = from; Math.abs(line - from) < 6 && line >= 1 && line <= lines.length && !changed.has(line) && picked.filter(row => !blank(row)).length < 6; line += step) {
      if (!long(line)) picked.push(line);
    }
    while (picked.length && blank(picked.at(-1)!)) picked.pop();
    for (const line of picked) shown.add(line);
  };
  shift.written.forEach((ranges, index) => {
    const gap = shift.at[index]!;
    for (const run of ranges.length ? ranges : [{ start: gap, end: gap - 1 }]) {
      const rows = rangeRows(run);
      for (const line of rows.length <= 6 ? rows : [...rows.slice(0, 2), ...rows.slice(-2)]) shown.add(line);
      context(run.start - 1, -1);
      context(run.end + 1, 1);
    }
  });
  let blanks: number[] = [];
  for (const line of [...[...shown].sort((a, b) => a - b), 0]) {
    if (line && blank(line) && (!blanks.length || blanks.at(-1) === line - 1)) { blanks.push(line); continue; }
    if (blanks.length > 5) for (const row of blanks.slice(2, -2)) shown.delete(row);
    blanks = line && blank(line) ? [line] : [];
  }
  const rows: string[] = [];
  let previous = 0;
  for (const line of [...shown].sort((a, b) => a - b)) {
    if (previous && line > previous + 1) rows.push(line === previous + 2 ? `… line ${previous + 1} omitted …` : `… lines ${previous + 1}..${line - 1} omitted …`);
    const hideLine = changed.has(line) ? lines[line - 1]!.length > 420 : long(line);
    if (hideLine) rows.push(`${line}| (${lines[line - 1]!.length} chars not shown)`);
    else rows.push(`${line}:${lines[line - 1]}`);
    previous = line;
  }
  if (previous === lines.length) rows.push(`EOF after ${lines.length}`);
  const warnings = item.warnings.length ? `\n\nWarnings:\n${item.warnings.join("\n")}` : "";
  return `${formatHeader(item.display, tag)}\n${rows.join("\n")}${warnings}`;
}

function formatLineRanges(lines: number[]): string {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let index = 0; index < sorted.length;) {
    const start = sorted[index]!;
    let end = start;
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) end = sorted[++index]!;
    parts.push(start === end ? `${start}` : `${start}..${end}`);
    index++;
  }
  return parts.join(", ");
}

function mutationPaths(prepared: PreparedSection[]): string[] {
  return prepared.flatMap(item => item.destinationPath ? [item.canonicalPath, item.destinationPath] : [item.canonicalPath]);
}

function assertUniqueMutationPaths(prepared: PreparedSection[]): void {
  const seen = new Map<string, { display: string; line: number }>();
  for (const item of prepared) {
    for (const path of item.destinationPath ? [item.canonicalPath, item.destinationPath] : [item.canonicalPath]) {
      const key = path.toLowerCase();
      const previous = seen.get(key);
      const display = path === item.destinationPath ? item.destinationDisplay : item.display;
      if (previous) throw new Error(`Edit rejected: conflicting_paths; ${display} collides with a path used by ${previous.display} (input line ${previous.line}) and ${item.display} (input line ${item.section.headerLine}). No files were written.`);
      seen.set(key, { display: item.display, line: item.section.headerLine });
    }
  }
}

async function prepareMoveDestination(cwd: string, projectRoot: string, sourcePath: string, requested: string): Promise<{ path: string; display: string }> {
  const unresolved = resolvePath(cwd, requested);
  ensureLabPathMaterialized(unresolved);
  const parent = await realpath(dirname(unresolved)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error(`Edit rejected: destination_parent_missing; parent directory does not exist for ${requested}.`);
    throw error;
  });
  const path = join(parent, basename(unresolved));
  if (sourcePath.toLowerCase() === path.toLowerCase()) throw new Error(`Edit rejected: casefold_collision; source and destination collide after case folding: ${requested}.`);
  if (await pathExists(path)) throw new Error(`Edit rejected: destination_exists; ${requested} already exists.`);
  const folded = basename(path).toLowerCase();
  const collision = (await readdir(parent)).find(name => name.toLowerCase() === folded);
  if (collision) throw new Error(`Edit rejected: casefold_collision; destination ${requested} collides with existing ${collision}.`);
  return { path, display: displayPath(projectRoot, path, requested) };
}

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export async function ensureParent(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
}

function projectMutationFiles(files: FileOutcome[], compare: boolean): MutationFile[] {
  return files.map(file => {
    const item = file.item;
    const accepted = file.changes.filter((change): change is Extract<ChangeOutcome, { status: "accepted" | "repaired" }> => change.status === "accepted" || change.status === "repaired");
    const effect: PhysicalEffect = item?.effect ?? (file.status === "skipped" && file.changes.every(change => change.status === "skipped") ? "unchanged-at-preparation" : "not-landed");
    const confirmation = { ...(item?.confirmation ?? mutationConfirmation()) };
    const result: MutationFile = {
      path: file.path,
      ...(item?.destinationDisplay ? { destination: item.destinationDisplay } : {}),
      operation: file.operation ?? "section",
      effect,
      status: effect === "landed" ? "landed" : file.status,
      confirmation,
      changes: file.changes.map(change => {
        const island = "island" in change ? change.island : undefined;
        const status = change.status;
        const application = status === "accepted" || status === "repaired" ? effect === "landed" ? "applied" : effect === "final-state-unconfirmed" ? "unconfirmed" : "prepared-only" : status === "skipped" ? "unchanged" : status;
        return {
          status,
          application,
          operationLine: island?.operationLine ?? ("operationLine" in change ? change.operationLine : 0),
          ...("reason" in change ? { reason: change.reason } : {}),
          ...(status === "repaired" ? { warning: boundedReason(change.warning) } : {}),
          ...(island ? { island: { sectionIndex: island.sectionIndex, operationIndex: island.operationIndex, inputOrder: island.inputOrder, operationLine: island.operationLine, islandIndex: island.islandIndex, islandLineage: [...island.islandLineage], executionId: island.executionId, sourceStartIndex: island.sourceStartIndex, sourceEndIndex: island.sourceEndIndex } } : {}),
        };
      }),
      ...(file.message ? { message: boundedReason(file.message) } : {}),
    };
    if (item?.failure) { result.phase = item.failure.phase; result.reason = item.failure.reason; }
    if (!item) return result;
    if (confirmation.snapshot === "recorded") { result.hash = computeTag(item.finalText ?? item.afterNormalized); result.digest = computeDigest(item.finalText ?? item.afterNormalized); }
    if (confirmation.snapshot === "recorded" && effect === "landed" && result.operation === "edit") { result.beforeHash = computeTag(item.beforeNormalized); result.beforeDigest = item.beforeDigest; }
    const afterBytes = effect === "landed" ? item.finalBytes! : effect === "unchanged-at-preparation" || effect === "restored-after-failure" ? item.beforeBytes : undefined;
    if (afterBytes) {
      result.bytes = capturedBytes(item.beforeBytes, afterBytes);
      if (compare) {
        const finalRows = displayRows(afterBytes);
        const written: { line: number; text: string }[] = [];
        if (effect === "landed") {
          const shift = editShift(accepted.map(change => change.island));
          for (const change of accepted) {
            const ranges = shift.written[shift.ordered.indexOf(change.island)]!;
            result.changes.find(outcome => outcome.island?.executionId === change.island.executionId)!.coordinates = ranges;
            for (const range of ranges) for (let line = range.start; line <= range.end; line++) if (finalRows[line - 1] !== undefined) written.push({ line, text: finalRows[line - 1]! });
          }
        }
        result.delta = capturedDelta(item.beforeBytes, afterBytes, written);
      }
    }
    return result;
  });
}

function resolveSymbolBodyReplacement(
  sourceLines: readonly string[],
  block: SnapshotBlock,
  replacementBody: readonly string[],
  canonicalPath: string,
  display: string,
  symbolName: string,
): { start: number; end: number; lines: string[] } {
  const isPython = /\.pyi?$/i.test(canonicalPath);
  const declLine = sourceLines[block.start - 1] ?? "";
  const declIndent = /^(\s*)/.exec(declLine)?.[1] ?? "";

  if (isPython) {
    // Find the signature-terminating `:` at balanced paren/bracket/brace depth 0
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let sigEndLine = -1;
    let colonCol = -1;
    for (let ln = block.start; ln <= block.end; ln++) {
      const row = sourceLines[ln - 1] ?? "";
      const trimmed = row.trim();
      if (ln === block.start && trimmed.startsWith("@")) continue;
      if (sigEndLine < 0 && trimmed.startsWith("@") && paren === 0 && bracket === 0 && brace === 0) continue;
      let quote: "'" | '"' | undefined;
      let escaped = false;
      for (let c = 0; c < row.length; c++) {
        const ch = row[c]!;
        if (quote) {
          if (escaped) { escaped = false; continue; }
          if (ch === "\\") { escaped = true; continue; }
          if (ch === quote) quote = undefined;
          continue;
        }
        if (ch === "#") break;
        if (ch === "'" || ch === '"') { quote = ch; continue; }
        if (ch === "(") paren++;
        else if (ch === ")" && paren > 0) paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]" && bracket > 0) bracket--;
        else if (ch === "{") brace++;
        else if (ch === "}" && brace > 0) brace--;
        else if (ch === ":" && paren === 0 && bracket === 0 && brace === 0) {
          sigEndLine = ln;
          colonCol = c;
          break;
        }
      }
      if (sigEndLine > 0) break;
    }
    if (sigEndLine < 0) {
      throw new Error(`Edit rejected: body_not_found; ${display} symbol ${JSON.stringify(symbolName)} (${block.start}..${block.end}) has no Python ':' body boundary. Use REPLACE SYMBOL ${symbolName}: instead.`);
    }
    const sigLineText = sourceLines[sigEndLine - 1] ?? "";
    const afterColon = sigLineText.slice(colonCol + 1).trim();
    const defIndent = /^(\s*)/.exec(sigLineText)?.[1] ?? declIndent;
    const nonEmptyBody = replacementBody.filter(l => l.trim().length > 0);
    const minBodyIndent = nonEmptyBody.reduce((min, l) => {
      const ind = /^(\s*)/.exec(l)?.[1]?.length ?? 0;
      return Math.min(min, ind);
    }, Number.POSITIVE_INFINITY);
    const needsIndent = nonEmptyBody.length > 0 && minBodyIndent <= defIndent.length;
    const formattedBody = replacementBody.map(l => {
      if (l.trim().length === 0) return "";
      return needsIndent ? `${defIndent}    ${l.slice(Math.min(minBodyIndent, l.length))}` : l;
    });
    if (sigEndLine === block.end && afterColon.length > 0) {
      // Single-line `def f(): return 1` -> expand signature line + body
      return {
        start: sigEndLine,
        end: block.end,
        lines: [sigLineText.slice(0, colonCol + 1), ...formattedBody],
      };
    }
    if (sigEndLine >= block.end) {
      return {
        start: sigEndLine,
        end: block.end,
        lines: [sigLineText, ...formattedBody],
      };
    }
    return {
      start: sigEndLine + 1,
      end: block.end,
      lines: formattedBody,
    };
  }

  // Brace-delimited languages: find the exact `{` that pairs with the final closing `}` at `block.end`.
  // This cleanly handles decorators, default object params, and inline TS return types `(): { a: number } {`!
  let matchedOpen: { line: number; col: number } | undefined;
  let matchedClose: { line: number; col: number } | undefined;
  const astBody = findJsTsSymbolBodyRange(sourceLines, block, canonicalPath);
  if (astBody) {
    matchedOpen = astBody.open;
    matchedClose = astBody.close;
  } else {
    const braceStack: Array<{ line: number; col: number }> = [];
    let inBlockComment = false;
    let quote: "'" | '"' | "`" | undefined;
    let escaped = false;
    for (let ln = block.start; ln <= block.end; ln++) {
      const row = sourceLines[ln - 1] ?? "";
      for (let c = 0; c < row.length; c++) {
        const ch = row[c]!;
        const next = row[c + 1];
        if (inBlockComment) {
          if (ch === "*" && next === "/") { inBlockComment = false; c++; }
          continue;
        }
        if (quote) {
          if (escaped) { escaped = false; continue; }
          if (ch === "\\") { escaped = true; continue; }
          if (ch === quote) quote = undefined;
          continue;
        }
        if (ch === "/" && next === "/") break;
        if (ch === "/" && next === "*") { inBlockComment = true; c++; continue; }
        if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
        if (ch === "{") {
          braceStack.push({ line: ln, col: c });
        } else if (ch === "}" && braceStack.length > 0) {
          const opener = braceStack.pop()!;
          if (braceStack.length === 0) {
            matchedOpen = opener;
            matchedClose = { line: ln, col: c };
          }
        }
      }
      if (quote !== "`") { quote = undefined; escaped = false; }
    }
  }
  if (!matchedOpen || !matchedClose) {
    throw new Error(`Edit rejected: body_not_found; ${display} symbol ${JSON.stringify(symbolName)} (${block.start}..${block.end}) has no brace-delimited body. Use REPLACE SYMBOL ${symbolName}: instead.`);
  }

  const openLineText = sourceLines[matchedOpen.line - 1] ?? "";
  const closeLineText = sourceLines[matchedClose.line - 1] ?? "";
  const sigPrefix = openLineText.slice(0, matchedOpen.col);
  const closeSuffix = closeLineText.slice(matchedClose.col + 1);
  const closeIndent = /^(\s*)/.exec(closeLineText)?.[1] ?? declIndent;

  const firstNonEmptyIdx = replacementBody.findIndex(l => l.trim().length > 0);
  let lastNonEmptyIdx = replacementBody.length - 1;
  while (lastNonEmptyIdx > firstNonEmptyIdx && replacementBody[lastNonEmptyIdx]!.trim().length === 0) lastNonEmptyIdx--;
  const trimmedSlice = firstNonEmptyIdx >= 0 ? replacementBody.slice(firstNonEmptyIdx, lastNonEmptyIdx + 1) : [];
  const callerWrappedInBraces = trimmedSlice.length > 0 && isSingleOuterBraceBlock(trimmedSlice, canonicalPath);

  if (callerWrappedInBraces) {
    const slice = trimmedSlice;
    if (slice.length === 1) {
      const joined = `${sigPrefix.trimEnd()} ${slice[0]!.trim()}${closeSuffix}`;
      return { start: matchedOpen.line, end: matchedClose.line, lines: [joined] };
    }
    const firstMerged = `${sigPrefix.trimEnd()} ${slice[0]!.trimStart()}`;
    const lastLineRaw = slice[slice.length - 1]!;
    const lastLine = lastLineRaw.trim() === "}" ? `${closeIndent}}${closeSuffix}` : `${lastLineRaw}${closeSuffix}`;
    return {
      start: matchedOpen.line,
      end: matchedClose.line,
      lines: [firstMerged, ...slice.slice(1, -1), lastLine],
    };
  }

  // Caller provided inner body lines without outer `{` / `}` -> preserve `{` on open line and `}` on close line
  const preservedOpenLine = `${sigPrefix}{`;
  const preservedCloseLine = `${closeIndent}}${closeSuffix}`;
  return {
    start: matchedOpen.line,
    end: matchedClose.line,
    lines: [preservedOpenLine, ...replacementBody, preservedCloseLine],
  };
}

const JS_TS_BODY_EXTS = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
const requirePatchTs = createRequire(import.meta.url);
let cachedPatchTs: typeof TypeScriptModule | null | undefined;

function loadPatchTypeScript(): typeof TypeScriptModule | null {
  if (cachedPatchTs !== undefined) return cachedPatchTs;
  try {
    cachedPatchTs = requirePatchTs("typescript") as typeof TypeScriptModule;
  } catch {
    cachedPatchTs = null;
  }
  return cachedPatchTs;
}

function scriptKindForPath(ts: typeof TypeScriptModule, filePath: string): TypeScriptModule.ScriptKind {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return ts.ScriptKind.TS;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function findJsTsSymbolBodyRange(
  sourceLines: readonly string[],
  block: SnapshotBlock,
  filePath: string,
): { open: { line: number; col: number }; close: { line: number; col: number } } | undefined {
  const ext = extname(filePath).toLowerCase();
  if (!JS_TS_BODY_EXTS.has(ext)) return undefined;
  const ts = loadPatchTypeScript();
  if (!ts) return undefined;
  const sourceText = sourceLines.join("\n");
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKindForPath(ts, filePath));

  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const lcOf = (pos: number) => {
    const lc = sf.getLineAndCharacterOfPosition(pos);
    return { line: lc.line + 1, col: lc.character };
  };

  const nonDecoratorStartLine = (node: TypeScriptModule.Node): number => {
    if (ts.canHaveDecorators(node)) {
      const decs = ts.getDecorators(node);
      if (decs && decs.length > 0) {
        const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
        if (mods && mods.length > 0) return lineOf(mods[0]!.getStart(sf));
        const named = (node as { name?: TypeScriptModule.Node }).name;
        if (named) return lineOf(named.getStart(sf));
      }
    }
    return lineOf(node.getStart(sf));
  };

  const computeOwnerSpan = (node: TypeScriptModule.Node): { fullStart: number; declStart: number; end: number } => {
    let owner: TypeScriptModule.Node = node;
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      let cur = node.parent;
      while (cur) {
        if (
          ts.isParenthesizedExpression(cur)
          || ts.isAsExpression(cur)
          || ts.isSatisfiesExpression(cur)
          || ts.isTypeAssertionExpression(cur)
          || ts.isNonNullExpression(cur)
          || ts.isCallExpression(cur)
        ) {
          owner = cur;
          cur = cur.parent;
          continue;
        }
        if (ts.isVariableDeclaration(cur) || ts.isPropertyDeclaration(cur) || ts.isPropertyAssignment(cur) || ts.isExportAssignment(cur)) {
          owner = cur;
          if (ts.isVariableDeclaration(cur) && cur.parent && ts.isVariableDeclarationList(cur.parent) && cur.parent.declarations.length === 1) {
            owner = cur.parent;
            if (cur.parent.parent && ts.isVariableStatement(cur.parent.parent)) {
              owner = cur.parent.parent;
            }
          }
        }
        break;
      }
    }
    const fullStart = lineOf(owner.getStart(sf));
    const declStart = nonDecoratorStartLine(owner);
    const end = lineOf(Math.max(owner.getStart(sf), owner.getEnd() - 1));
    return { fullStart, declStart, end };
  };

  type BodyCandidate = {
    score: number;
    bodySpanLen: number;
    open: { line: number; col: number };
    close: { line: number; col: number };
  };
  const candidates: BodyCandidate[] = [];

  const visit = (node: TypeScriptModule.Node): void => {
    let body: TypeScriptModule.Block | undefined;
    if (
      (ts.isFunctionDeclaration(node)
        || ts.isMethodDeclaration(node)
        || ts.isConstructorDeclaration(node)
        || ts.isGetAccessorDeclaration(node)
        || ts.isSetAccessorDeclaration(node)
        || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node))
      && node.body
      && ts.isBlock(node.body)
    ) {
      body = node.body;
    }
    if (body) {
      const openPos = body.getStart(sf);
      const closePos = body.getEnd() - 1;
      if (sourceText[openPos] === "{" && sourceText[closePos] === "}") {
        const open = lcOf(openPos);
        const close = lcOf(closePos);
        if (open.line >= block.start && close.line <= block.end) {
          const span = computeOwnerSpan(node);
          const nodeStart = lineOf(node.getStart(sf));
          const nodeDeclStart = nonDecoratorStartLine(node);
          const nodeEnd = lineOf(Math.max(node.getStart(sf), node.getEnd() - 1));
          const exactStart = span.fullStart === block.start
            || span.declStart === block.start
            || nodeStart === block.start
            || nodeDeclStart === block.start;
          const exactEnd = span.end === block.end || nodeEnd === block.end || close.line === block.end;
          const score = (exactStart ? 4 : 0) + (exactEnd ? 4 : 0) + (close.line === block.end ? 1 : 0);
          candidates.push({ score, bodySpanLen: closePos - openPos, open, close });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => b.score - a.score || b.bodySpanLen - a.bodySpanLen || a.open.line - b.open.line);
  return { open: candidates[0]!.open, close: candidates[0]!.close };
}

function isSingleOuterBraceBlock(slice: readonly string[], filePath: string): boolean {
  const joined = slice.join("\n").trim();
  if (!joined.startsWith("{") || !joined.endsWith("}")) return false;
  const ext = extname(filePath).toLowerCase();
  if (JS_TS_BODY_EXTS.has(ext)) {
    const ts = loadPatchTypeScript();
    if (ts) {
      const prefix = "function __jeito_body_check__() ";
      const wrapped = `${prefix}${joined}`;
      const sf = ts.createSourceFile(filePath, wrapped, ts.ScriptTarget.Latest, true, scriptKindForPath(ts, filePath));
      if (sf.statements.length !== 1) return false;
      const stmt = sf.statements[0]!;
      if (!ts.isFunctionDeclaration(stmt) || !stmt.body) return false;
      return stmt.body.getStart(sf) === prefix.length && stmt.body.getEnd() === wrapped.length;
    }
  }
  // Non-JS/TS fallback: verify brace depth remains > 0 from index 0 right up to the final `}`.
  let depth = 0;
  let inBlockComment = false;
  let inLineComment = false;
  let quote: "'" | '"' | "`" | undefined;
  let escaped = false;
  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i]!;
    const next = joined[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") { inBlockComment = false; i++; }
      continue;
    }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "/" && next === "/") { inLineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth < 0) return false;
      if (depth === 0 && i < joined.length - 1) return false;
    }
  }
  return depth === 0;
}

function filterBodyReplaceCandidates<T extends { block: SnapshotBlock }>(
  matches: readonly T[],
  sourceLines: readonly string[],
  filePath: string,
): T[] {
  if (matches.length <= 1) return [...matches];
  const ext = extname(filePath).toLowerCase();
  const isJsTs = JS_TS_BODY_EXTS.has(ext);
  const isPython = /\.pyi?$/i.test(filePath);

  // 1. Filter out bodyless overload signature lines (e.g. TS `function f(x: string): number;`)
  const withBody = matches.filter(info => {
    if (isJsTs) return Boolean(findJsTsSymbolBodyRange(sourceLines, info.block, filePath));
    if (isPython) {
      for (let ln = info.block.start; ln <= info.block.end; ln++) {
        if ((sourceLines[ln - 1] ?? "").includes(":")) return true;
      }
      return false;
    }
    for (let ln = info.block.start; ln <= info.block.end; ln++) {
      if ((sourceLines[ln - 1] ?? "").includes("{")) return true;
    }
    return false;
  });
  const pool = withBody.length > 0 ? withBody : [...matches];
  if (pool.length <= 1) return pool;

  // 2. Deduplicate nested outer/inner spans sharing the same `end` (preferring the declaration span
  //    over an enclosing `@decorator` wrapper span on decorated TS methods).
  const byEnd = new Map<number, T[]>();
  for (const item of pool) {
    const list = byEnd.get(item.block.end);
    if (list) list.push(item);
    else byEnd.set(item.block.end, [item]);
  }
  const deduped: T[] = [];
  for (const group of byEnd.values()) {
    if (group.length === 1) {
      deduped.push(group[0]!);
      continue;
    }
    // Prefer non-decorator declaration span (innermost start that still represents the declaration)
    const sorted = [...group].sort((a, b) => {
      const aDec = /^\s*@/.test(sourceLines[a.block.start - 1] ?? "") ? 1 : 0;
      const bDec = /^\s*@/.test(sourceLines[b.block.start - 1] ?? "") ? 1 : 0;
      if (aDec !== bDec) return aDec - bDec;
      return b.block.start - a.block.start;
    });
    deduped.push(sorted[0]!);
  }
  deduped.sort((a, b) => a.block.start - b.block.start || a.block.end - b.block.end);
  return deduped;
}
