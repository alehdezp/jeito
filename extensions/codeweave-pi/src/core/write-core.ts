import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { withLocalFileMutationQueue } from "./mutation-queue.ts";
import { canonicalMutationPath, displayPath, resolvePath } from "./path-resolve.ts";
import { formatHeader, formatNumberedLines } from "./read-renderer.ts";
import { computeDigest, computeTag, snapshots, type SnapshotBlock } from "./snapshot-store.ts";
import { assertTextLike, normalizeForSnapshot, splitLogicalLines } from "./text-normalize.ts";
import { validateLandedSyntax, type SyntaxDiagnosticsResolver } from "./syntax-validation.ts";
import { extractBlockSymbolInfo, resolveStructuralBlocks } from "./structural-block-resolver.ts";
import { referenceTokenCount } from "./harness-result.ts";
import { invalidateCorpusCache } from "./navigation-corpus-policy.ts";
import { capturedBytes, capturedDelta, displayRows, fitMutationDetails, mutationConfirmation, reserveMutationResult, boundedReason, MUTATION_TEXT_BYTES, MUTATION_TEXT_TOKENS, type MutationResult, type MutationDetails, type MutationDelta, type MutationFile } from "./mutation-result.ts";
import { computeInlineWriteGuardrailNotes } from "./edit-guardrails.ts";

export const MUTATION_REPLY_TOKENS = MUTATION_TEXT_TOKENS;
export const MUTATION_WARNING = "WARNING: phase=post-land category=qmd_refresh; navigation refresh failed or pending. Diagnostic explanation omitted; inspect navigation setup if it persists.";
/** The minimum is protected. Only the optional preview/explanation may be dropped. */
export function composeMutationText(minimum: string, optional = "", limit = MUTATION_REPLY_TOKENS - 100): string {
  if (referenceTokenCount(minimum) > limit) throw new Error("internal_mutation_receipt_overflow: mandatory landed outcome cannot be withheld; inspect affected paths.");
  if (Buffer.byteLength(minimum, "utf8") > MUTATION_TEXT_BYTES) throw new Error("internal_mutation_text_reservation_failed");
  return optional && fits(minimum, optional, limit) ? `${minimum}\n\n${optional}` : minimum;
}
/** Whether an optional supplement fits beside the minimum under the same
 * ceilings composeMutationText applies, so callers can fit parts greedily. */
export function fits(minimum: string, optional: string, limit = MUTATION_REPLY_TOKENS - 100): boolean {
  if (Buffer.byteLength(optional, "utf8") > 48_000) return false;
  const full = `${minimum}\n\n${optional}`;
  return Buffer.byteLength(full, "utf8") <= MUTATION_TEXT_BYTES && referenceTokenCount(full) <= limit;
}

export function appendMutationWarning(text: string, warning?: string, category: "qmd_refresh" = "qmd_refresh"): string {
  if (!warning) return text;
  // The landed receipt is mandatory. If the fixed advisory cannot fit the
  // model-text ceilings, keep the receipt instead of throwing after the
  // effect: the wrapper records the same condition structurally in
  // confirmation.refresh immediately afterwards.
  try {
    return composeMutationText(`${text}\n\n${MUTATION_WARNING}`, `Diagnostic excerpt: ${warning}`, MUTATION_REPLY_TOKENS);
  } catch {
    return text;
  }
}
/** Disclose a dropped optional supplement without risking the receipt: the
 * note itself stays under the same 128-KiB model-text ceiling. */
export function withTextBudgetNote(text: string, withheld: boolean): string {
  const note = "\nSupplemental detail withheld: text budget.";
  if (!withheld) return text;
  return Buffer.byteLength(text, "utf8") + Buffer.byteLength(note, "utf8") <= MUTATION_TEXT_BYTES ? `${text}${note}` : text;
}
function receiptCannotFit(): Error {
  return new Error("Write refused: receipt_cannot_fit; no files were written. Split the write into smaller targeted edits or shorten the path.");
}

const WRITE_OUTLINE_MIN_LINES = 60;
const WRITE_PREVIEW_LINES = 40;
const WRITE_OUTLINE_MAX_SYMBOLS = 16;

function formatWriteOutline(lines: readonly string[], blocks: readonly SnapshotBlock[] | undefined): string {
  if (lines.length <= WRITE_OUTLINE_MIN_LINES || !blocks?.length) return "";
  const hasBeyondPreview = blocks.some(b => b.start > WRITE_PREVIEW_LINES || b.end > WRITE_PREVIEW_LINES);
  if (!hasBeyondPreview) return "";

  const infos = extractBlockSymbolInfo(blocks, lines);
  const uniqueBySpan = new Map<string, (typeof infos)[number]>();
  for (const info of infos) {
    const key = `${info.block.start}:${info.block.end}`;
    if (!uniqueBySpan.has(key)) uniqueBySpan.set(key, info);
  }
  const unique = [...uniqueBySpan.values()].sort((a, b) => a.block.start - b.block.start || a.block.end - b.block.end);
  if (unique.length === 0) return "";

  let selected = unique;
  if (unique.length > WRITE_OUTLINE_MAX_SYMBOLS) {
    const topLevel = unique.filter(info => !info.parent);
    const nested = unique.filter(info => Boolean(info.parent));
    const picked = new Set<(typeof unique)[number]>();
    for (const item of topLevel) {
      if (picked.size >= WRITE_OUTLINE_MAX_SYMBOLS) break;
      picked.add(item);
    }
    for (const item of nested) {
      if (picked.size >= WRITE_OUTLINE_MAX_SYMBOLS) break;
      picked.add(item);
    }
    selected = [...picked].sort((a, b) => a.block.start - b.block.start || a.block.end - b.block.end);
  }

  const rows = [
    "[outline]",
    `EOF: line ${lines.length}`,
    ...selected.map(info => `${info.qualifiedName}  ${info.block.start}..${info.block.end}`),
  ];
  if (unique.length > selected.length) {
    rows.push(`… (+${unique.length - selected.length} more symbols)`);
  }
  return rows.join("\n");
}

export async function executeWrite(params: { cwd: string; path: string; content: string; overwrite?: boolean; signal?: AbortSignal; syntaxResolver?: SyntaxDiagnosticsResolver }): Promise<MutationResult> {
  const absolutePath = resolvePath(params.cwd, params.path);
  const display = displayPath(params.cwd, absolutePath, params.path);
  if (referenceTokenCount(display) > MUTATION_REPLY_TOKENS - 100 || Buffer.byteLength(display, "utf8") > MUTATION_TEXT_BYTES - 512) throw receiptCannotFit();
  if (params.content.includes("\u0000")) throw new Error(`Write refused: ${display} looks like binary content.`);
  return withLocalFileMutationQueue(canonicalMutationPath(absolutePath), async () => {
    const existed = await stat(absolutePath).then(s => {
      if (s.isDirectory()) throw new Error(`Write refused: ${display} is a directory, not a file.`);
      return s.isFile();
    }).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });
    if (existed && params.overwrite !== true) throw new Error(`Write refused: ${display} already exists. No files were written.\nNext: use read plus edit for targeted changes, or retry write with overwrite:true for an intentional whole-file replacement.`);
    const beforeBytes = existed ? await readFile(absolutePath) : Buffer.alloc(0);
    const before = beforeBytes.toString("utf8");
    if (existed) assertTextLike(display, before);
    const afterBytes = Buffer.from(params.content);
    // Snapshots, tags, syntax and previews describe the bytes actually
    // encoded: Node maps a lone surrogate to U+FFFD on the way to disk, so
    // the pre-encoding string must never become persisted evidence.
    const finalText = afterBytes.toString("utf8");
    const byteInfo = capturedBytes(beforeBytes, afterBytes);
    const canonicalPath = canonicalMutationPath(absolutePath);
    const normalized = normalizeForSnapshot(finalText), beforeNormalized = normalizeForSnapshot(before);
    const tag = computeTag(normalized), digest = computeDigest(normalized), header = formatHeader(display, tag);
    const unchanged = existed && beforeBytes.equals(afterBytes);
    const summary = !existed ? `Created ${display} (${afterBytes.length} bytes).` : unchanged ? `Unchanged overwrite ${display} (${afterBytes.length} bytes). No content changes; equality at preparation, no write by this call.` : `Overwrote ${display} (${afterBytes.length} bytes). Raw bytes changed.`;
    const file: MutationFile = { path: display, operation: existed ? "write" : "create", effect: "not-landed", status: "failed", confirmation: mutationConfirmation(), changes: [{ status: "accepted", application: "prepared-only", operationLine: 0 }] };
    const details: MutationResult["details"] = { schemaVersion: 1, status: "error", files: [file], changedPaths: [], refreshPaths: [], residuals: [], retry: { available: false, count: 0 } };
    const minimum = `${header}\n${summary}`;
    try {
      reserveMutationResult(`${minimum}\nWrite failed: phase=filesystem_write category=write_io; final state unconfirmed. Snapshot/authority unconfirmed. Syntax: unavailable after landing. ${MUTATION_WARNING}`, {
        ...details, cancelled: true, changedPaths: [display], refreshPaths: [display],
        files: [{
          ...file,
          changes: [{ ...file.changes[0]!, coordinates: Array.from({ length: 4 }, () => ({ start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER })) }],
          effect: "final-state-unconfirmed", confirmation: mutationConfirmation(), hash: tag, beforeHash: tag, digest, beforeDigest: digest,
          seen: [{ tag, digest, intervals: [{ start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER }] }],
          phase: "filesystem_write", reason: "snapshot_unconfirmed", message: "\u0001".repeat(160), bytes: byteInfo,
          // Exhaustive presence on the serialized witness, not a separate key
          // checklist. Values/cardinalities still need the reservation tests.
          delta: {
            comparison: "complete", basis: "captured-before/final", reason: "X".repeat(32),
            added: Number.MAX_SAFE_INTEGER, removed: Number.MAX_SAFE_INTEGER,
            totalGroups: Number.MAX_SAFE_INTEGER, retainedGroups: Number.MAX_SAFE_INTEGER,
            omittedGroups: Number.MAX_SAFE_INTEGER, retention: "unavailable", groups: [],
            writtenBasis: "operation/final-content", writtenTotal: Number.MAX_SAFE_INTEGER,
            writtenRetained: Number.MAX_SAFE_INTEGER, writtenOmitted: Number.MAX_SAFE_INTEGER,
            writtenRetention: "unavailable", writtenReason: "X".repeat(32), writtenRows: [],
          } satisfies Required<MutationDelta>,
        } satisfies Required<Omit<MutationFile, "destination">>],
      } satisfies Required<MutationDetails>);
    } catch { throw receiptCannotFit(); }
    if (params.signal?.aborted) { file.status = "cancelled"; file.message = "cancelled before write"; details.cancelled = true; return { text: `Write cancelled: ${display}; no file content written.`, details }; }
    if (!unchanged) {
      try { await mkdir(dirname(absolutePath), { recursive: true }); }
      catch (error) { file.phase = "mkdir"; file.reason = "mkdir_failed"; file.message = boundedReason(error instanceof Error ? error.message : error); return { text: `Write failed: ${display}; phase=mkdir category=mkdir_failed; content not written.`, details }; }
      try { await writeFile(absolutePath, afterBytes); }
      catch (error) {
        file.effect = "final-state-unconfirmed"; file.changes[0]!.application = "unconfirmed";
        file.phase = "filesystem_write"; file.reason = "write_io"; file.message = boundedReason(error instanceof Error ? error.message : error);
        return { text: `Write failed: ${display}; phase=filesystem_write category=write_io; final state unconfirmed—inspect the path before continuing.`, details };
      }
    }
    if (!unchanged) {
      invalidateCorpusCache(params.cwd);
      invalidateCorpusCache(absolutePath);
    }
    file.effect = unchanged ? "unchanged-at-preparation" : "landed";
    file.status = unchanged ? "skipped" : "landed";
    file.bytes = byteInfo;
    file.changes[0]!.application = unchanged ? "unchanged" : "applied";
    // An unchanged overwrite performed no write: report no written-row basis
    // rather than presenting requested rows as physical effects.
    const rows = unchanged ? [] : displayRows(afterBytes);
    if (rows.length) file.changes[0]!.coordinates = [{ start: 1, end: rows.length }];
    file.delta = capturedDelta(beforeBytes, afterBytes, rows.map((text, index) => ({ line: index + 1, text })));
    let writtenLines: string[] = [];
    let writtenBlocks: SnapshotBlock[] | undefined;
    try {
      const { lines } = splitLogicalLines(normalized);
      writtenLines = lines;
      const structural = await resolveStructuralBlocks({ path: canonicalPath, text: normalized, timeoutMs: 2_000, signal: params.signal }).catch(() => undefined);
      writtenBlocks = structural?.blocks;
      snapshots.record(canonicalPath, normalized, lines.map((_, index) => index + 1), writtenBlocks);
      file.confirmation.snapshot = "recorded"; file.hash = tag; file.digest = digest;
      file.seen = [{ tag, digest, intervals: lines.length ? [{ start: 1, end: lines.length }] : [] }];
      file.confirmation.presentation = "recorded";
    } catch { file.confirmation.snapshot = "unconfirmed"; file.phase = "postpreparation"; file.reason = "snapshot_unconfirmed"; file.message = "Snapshot recording failed; row authority is unconfirmed. Inspect the path."; }
    let syntaxStatus = "";
    try {
      const syntax = await validateLandedSyntax({ path: absolutePath, before: beforeNormalized, after: normalized, signal: params.signal, resolveDiagnostics: params.syntaxResolver });
      file.confirmation.syntax = syntax?.status ?? "unavailable";
      if (syntax) syntaxStatus = fits(minimum, syntax.text) ? syntax.text : `Syntax: ${syntax.status}; ${syntax.diagnostics.length} diagnostic(s); detail withheld: text budget.`;
    } catch { file.confirmation.syntax = "unconfirmed"; syntaxStatus = "Syntax: threw after landing; diagnostics unavailable (phase=post-land, category=syntax_validation)."; }
    details.status = file.confirmation.snapshot === "unconfirmed" ? "partial" : "success";
    if (!unchanged) details.changedPaths = details.refreshPaths = [display];
    let preview = "";
    let omission: string | undefined;
    const finalLines = writtenLines.length ? writtenLines : splitLogicalLines(normalized).lines;
    if (!existed) { preview = formatNumberedLines(finalLines.slice(0, WRITE_PREVIEW_LINES), 1); if (!preview) omission = "no content rows"; }
    else if (file.delta!.comparison !== "complete") omission = `comparison ${file.delta!.comparison}${file.delta!.reason ? ` (${file.delta!.reason})` : ""}`;
    else {
      const allDeltaLines: string[] = [];
      let totalOld = 0;
      let totalNew = 0;
      for (const group of file.delta!.groups) {
        totalOld += group.oldRows.length;
        totalNew += group.newRows.length;
        allDeltaLines.push(`Net delta at old ${group.oldStart}/new ${group.newStart}:`);
        for (const row of group.oldRows) allDeltaLines.push(`-${row}`);
        for (const row of group.newRows) allDeltaLines.push(`+${row}`);
      }
      if (allDeltaLines.length <= WRITE_PREVIEW_LINES) {
        preview = allDeltaLines.join("\n");
      } else {
        const shown = allDeltaLines.slice(0, WRITE_PREVIEW_LINES);
        const omitted = allDeltaLines.length - shown.length;
        preview = `Overwrite delta summary: -${totalOld}/+${totalNew} lines across ${file.delta!.groups.length} hunk(s) (capped to ${WRITE_PREVIEW_LINES} preview lines):\n${shown.join("\n")}\n... [+${omitted} more delta line${omitted === 1 ? "" : "s"} omitted; full file recorded with #${tag}]`;
      }
    }
    const outline = unchanged ? "" : formatWriteOutline(finalLines, writtenBlocks);
    const guardrailNotes = unchanged
      ? []
      : computeInlineWriteGuardrailNotes({
          cwd: params.cwd,
          absolutePath,
          display,
          beforeText: beforeNormalized,
          afterText: normalized,
        });
    const guardrailText = guardrailNotes.join("\n");
    const landedBase = `${minimum}${syntaxStatus ? `\n${syntaxStatus}` : ""}${file.message ? `\n${file.message}` : ""}${omission ? `\nPreview omitted: ${omission}.` : ""}`;
    const landed = guardrailText && fits(landedBase, guardrailText) ? `${landedBase}\n${guardrailText}` : landedBase;
    const combinedOptional = preview && outline ? `${preview}\n\n${outline}` : (preview || outline);
    const optional = combinedOptional && fits(landed, combinedOptional)
      ? combinedOptional
      : (preview && fits(landed, preview) ? preview : (outline && fits(landed, outline) ? outline : combinedOptional));
    const text = composeMutationText(landed, optional);
    const withheld = Boolean(combinedOptional) && (text === landed || (Boolean(outline) && !text.includes("[outline]")));
    return { text: withTextBudgetNote(text, withheld), details: fitMutationDetails(details) };
  });
}
