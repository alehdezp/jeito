import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { withLocalFileMutationQueue } from "./mutation-queue.ts";
import { canonicalExistingPath, canonicalMutationPath, displayPath, resolvePath } from "./path-resolve.ts";
import { ensureLabPathMaterialized } from "./lab-workspace.ts";
import { formatHeader, formatNumberedLines } from "./read-renderer.ts";
import { computeDigest, computeTag, snapshots, type SnapshotBlock } from "./snapshot-store.ts";
import { assertTextLike, normalizeForSnapshot, normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";
import { validateLandedSyntax, type SyntaxDiagnosticsResolver } from "./syntax-validation.ts";
import { extractBlockSymbolInfo, resolveStructuralBlocks } from "./structural-block-resolver.ts";
import { referenceTokenCount } from "./harness-result.ts";
import { invalidateCorpusCache } from "./navigation-corpus-policy.ts";
import { capturedBytes, capturedDelta, displayRows, fitMutationDetails, mutationConfirmation, reserveMutationResult, boundedReason, MUTATION_TEXT_BYTES, MUTATION_TEXT_TOKENS, type MutationResult, type MutationDetails, type MutationDelta, type MutationFile } from "./mutation-result.ts";
import { computeInlineWriteGuardrailNotes } from "./edit-guardrails.ts";
import { analyzeFileShape } from "./shape-proprioception.ts";
import { CODE_EDGE_EXTS, isTestLikePath, toDisplayRel } from "./edges-footer.ts";
import { graphQueryWithPiNav } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { getSessionSeenLedger } from "./session-seen-ledger.ts";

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
const WRITE_FULL_SPAN_MAP_MIN_LINES = 350;
const WRITE_PREVIEW_LINES = 40;
const WRITE_OUTLINE_MAX_SYMBOLS = 16;

function formatWriteOutline(
  filePath: string,
  lines: readonly string[],
  blocks: readonly SnapshotBlock[] | undefined,
  fullText: string,
): string {
  if (lines.length <= WRITE_OUTLINE_MIN_LINES) return "";

  // For >350L files, ALWAYS emit an un-truncated top-level class/function span map sorted by size
  // so giant classes/functions are never hidden behind `+N more symbols` ("output-length amnesia").
  if (lines.length > WRITE_FULL_SPAN_MAP_MIN_LINES) {
    const shape = analyzeFileShape(filePath, fullText);
    const spanEntries: Array<{ sortLines: number; startLine: number; row: string }> = [];
    for (const cls of shape.classes) {
      if (!cls.isTopLevel) continue;
      spanEntries.push({
        sortLines: cls.lines,
        startLine: cls.startLine,
        row: `class ${cls.name} L${cls.startLine}..L${cls.endLine} [${cls.lines}L, CC=${cls.maxMethodCC}, ${cls.methods.length} method${cls.methods.length === 1 ? "" : "s"}]`,
      });
    }
    for (const fn of shape.functions) {
      if (!fn.isTopLevel) continue;
      spanEntries.push({
        sortLines: fn.lines,
        startLine: fn.startLine,
        row: `fn ${fn.name} L${fn.startLine}..L${fn.endLine} [${fn.lines}L, CC=${fn.cc}]`,
      });
    }
    if (spanEntries.length > 0) {
      spanEntries.sort((a, b) => b.sortLines - a.sortLines || a.startLine - b.startLine);
      // Always show EVERY class and every >=20L top-level function un-truncated; cap only tiny <20L helper floods
      // so write receipts stay compact even on 500-one-liner generated files while never hiding giant classes/functions.
      const significant = spanEntries.filter(e => e.row.startsWith("class ") || e.sortLines >= 20);
      const tiny = spanEntries.filter(e => !e.row.startsWith("class ") && e.sortLines < 20);
      const shownTiny = tiny.slice(0, 24);
      const omittedTiny = tiny.length - shownTiny.length;
      const rows = [
        "[outline]",
        `EOF: line ${lines.length} (top-level class/function span map sorted by size — ${spanEntries.length} top-level symbol${spanEntries.length === 1 ? "" : "s"})`,
        ...significant.map(e => e.row),
        ...shownTiny.map(e => e.row),
      ];
      if (omittedTiny > 0) {
        rows.push(`… (+${omittedTiny} tiny <20L top-level symbol${omittedTiny === 1 ? "" : "s"})`);
      }
      return rows.join("\n");
    }
    if (blocks?.length) {
      const infos = extractBlockSymbolInfo(blocks, lines).filter(info => !info.parent);
      if (infos.length > 0) {
        infos.sort((a, b) => (b.block.end - b.block.start) - (a.block.end - a.block.start) || a.block.start - b.block.start);
        return [
          "[outline]",
          `EOF: line ${lines.length}`,
          ...infos.map(info => `${info.qualifiedName}  L${info.block.start}..L${info.block.end} [${info.block.end - info.block.start + 1}L]`),
        ].join("\n");
      }
    }
  }

  if (!blocks?.length) return "";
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

const GENERIC_HELPER_NAMES = new Set(["index", "main", "types", "config", "utils", "parse", "run", "handler"]);

function extractSpecificMultiWordExports(sourceText: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const declRe = /^\s*(?:export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var)|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type)|(?:async\s+)?def|class|func\s+(?:\([^)]+\)\s*)?)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(sourceText)) !== null) {
    const name = m[1] ?? "";
    if (name.length < 10 || seen.has(name)) continue;
    const lower = name.toLowerCase();
    if (GENERIC_HELPER_NAMES.has(lower)) continue;
    const isMultiWord = /[a-z][A-Z]/.test(name) || /[A-Za-z0-9]_[A-Za-z0-9]/.test(name);
    if (!isMultiWord) continue;
    seen.add(name);
    found.push(name);
    if (found.length >= 3) break;
  }
  return found;
}

function isNearIdenticalSymbol(a: string, b: string): boolean {
  const na = a.toLowerCase().replace(/_/g, "");
  const nb = b.toLowerCase().replace(/_/g, "");
  if (na === nb) return true;
  const maxLen = Math.max(na.length, nb.length);
  const minLen = Math.min(na.length, nb.length);
  if (maxLen === 0 || minLen / maxLen < 0.8) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  const prev = Array.from({ length: nb.length + 1 }, (_, i) => i);
  const curr = new Array<number>(nb.length + 1);
  for (let i = 1; i <= na.length; i++) {
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= nb.length; j++) {
      const cost = na[i - 1] === nb[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      if (curr[j]! < rowMin) rowMin = curr[j]!;
    }
    if (rowMin > 2) return false;
    for (let j = 0; j <= nb.length; j++) prev[j] = curr[j]!;
  }
  return prev[nb.length]! <= 2;
}

export async function checkDuplicateUnreadExportNote(params: {
  cwd: string;
  canonicalPath: string;
  display: string;
  content: string;
  sessionId?: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  if (params.signal?.aborted) return undefined;
  const ext = extname(params.canonicalPath).toLowerCase();
  if (!CODE_EDGE_EXTS.has(ext) || isTestLikePath(params.display) || isTestLikePath(params.canonicalPath)) {
    return undefined;
  }
  const symbols = extractSpecificMultiWordExports(params.content);
  if (symbols.length === 0) return undefined;

  const projectRoot = detectProjectRoot(params.canonicalPath).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  const seenLedger = getSessionSeenLedger(params.sessionId ?? `cwd:${params.cwd}`);

  for (const sym of symbols) {
    if (params.signal?.aborted) break;
    type CandidateHit = { path: string; line: number; symbol: string };
    const candidates: CandidateHit[] = [];
    try {
      const dym = await graphQueryWithPiNav<{ items?: Array<{ path?: string; line?: number; symbol?: string }> }>({
        root: canonRoot,
        op: "did_you_mean",
        query: sym,
        limit: 5,
        timeoutMs: 30,
        signal: params.signal,
      });
      if (dym?.ready && Array.isArray(dym.items)) {
        for (const it of dym.items) {
          if (it.path && it.symbol) {
            candidates.push({ path: String(it.path), line: Math.max(1, Number(it.line ?? 1)), symbol: String(it.symbol) });
          }
        }
      }
    } catch {}

    if (candidates.length === 0) {
      try {
        const ranked = await graphQueryWithPiNav<{ items?: Array<{ filePath?: string; name?: string; startLine?: number }> }>({
          root: canonRoot,
          op: "ranked_nodes",
          limit: 5,
          extraArgs: { terms: [sym.toLowerCase()], exactIdentifiers: [sym], wantsTestsOrScripts: false },
          timeoutMs: 30,
          signal: params.signal,
        });
        if (ranked?.ready && Array.isArray(ranked.items)) {
          for (const it of ranked.items) {
            if (it.filePath && it.name) {
              candidates.push({ path: String(it.filePath), line: Math.max(1, Number(it.startLine ?? 1)), symbol: String(it.name) });
            }
          }
        }
      } catch {}
    }

    for (const hit of candidates) {
      if (!isNearIdenticalSymbol(sym, hit.symbol)) continue;
      const abs = resolve(canonRoot, hit.path);
      if (!existsSync(abs)) continue;
      let canonHit: string;
      try { canonHit = canonicalExistingPath(abs); } catch { continue; }
      if (canonHit === params.canonicalPath) continue;
      const relHit = toDisplayRel(params.cwd, canonHit);
      if (isTestLikePath(relHit) || isTestLikePath(canonHit)) continue;
      if (seenLedger.has(canonHit) || snapshots.head(canonHit)) continue;
      try {
        const st = statSync(canonHit);
        if (!st.isFile() || st.size > 512 * 1024) continue;
        const raw = readFileSync(canonHit, "utf8");
        const normalized = normalizeToLF(stripBom(raw).text);
        const lines = normalized.split("\n");
        const targetLine = Math.max(1, Math.min(lines.length, hit.line));
        const checkWindow = lines.slice(Math.max(0, targetLine - 2), Math.min(lines.length, targetLine + 2)).join("\n");
        if (!/\b(?:export|pub\b|def\s+[A-Za-z]|func\s+(?:\([^)]+\)\s*)?[A-Z]|module\.exports|exports\.)/.test(checkWindow)) {
          continue;
        }
        const from = Math.max(1, targetLine - 1);
        const to = Math.min(lines.length, targetLine + 1);
        const seenLines: number[] = [];
        for (let ln = from; ln <= to; ln++) seenLines.push(ln);
        const snap = snapshots.record(canonHit, normalized, seenLines);
        return `[Existing helper in unread file — check before duplicating]\n  ${relHit}:${targetLine}#${snap.tag} :: ${hit.symbol} (matches new export ${sym})`;
      } catch {}
    }
  }
  return undefined;
}

export async function executeWrite(params: { cwd: string; path: string; content: string; overwrite?: boolean; signal?: AbortSignal; syntaxResolver?: SyntaxDiagnosticsResolver; sessionId?: string }): Promise<MutationResult> {
  const absolutePath = resolvePath(params.cwd, params.path);
  ensureLabPathMaterialized(absolutePath);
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
    const preparedLineCount = splitLogicalLines(normalized).lines.length;
    const receiptVerb = !existed ? "written" : unchanged ? "unchanged" : "overwritten";
    const receiptHeader = `${header} · ${preparedLineCount} line${preparedLineCount === 1 ? "" : "s"} · ${afterBytes.length} bytes · ${receiptVerb}`;
    const minimum = `${receiptHeader}\n${summary}`;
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
      snapshots.markSessionAuthored(canonicalPath, params.sessionId);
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
    let omission: string | undefined;
    const finalLines = writtenLines.length ? writtenLines : splitLogicalLines(normalized).lines;
    let preview = "";
    if (existed && !unchanged) {
      if (file.delta!.comparison !== "complete") {
        omission = `comparison ${file.delta!.comparison}${file.delta!.reason ? ` (${file.delta!.reason})` : ""}`;
      } else if (file.delta!.groups.length > 0) {
        let totalOld = 0;
        let totalNew = 0;
        for (const group of file.delta!.groups) {
          totalOld += group.oldRows.length;
          totalNew += group.newRows.length;
        }
        preview = `Overwrite delta: -${totalOld}/+${totalNew} lines across ${file.delta!.groups.length} hunk(s).`;
      }
    }
    const symbolSpanMap = !unchanged && writtenBlocks?.length
      ? (() => {
          const infos = extractBlockSymbolInfo(writtenBlocks, finalLines);
          const seen = new Set<string>();
          const spans: string[] = [];
          for (const info of infos) {
            const key = `${info.block.start}:${info.block.end}`;
            if (seen.has(key)) continue;
            seen.add(key);
            spans.push(`${info.qualifiedName} ${info.block.start}..${info.block.end}`);
          }
          if (spans.length === 0) return "";
          const shown = spans.slice(0, 14).join(" · ");
          const extra = spans.length > 14 ? ` (+${spans.length - 14} more)` : "";
          return `[Symbols: ${shown}${extra}]`;
        })()
      : "";
    const outline = unchanged ? "" : formatWriteOutline(absolutePath, finalLines, writtenBlocks, normalized);
    const guardrailNotes = unchanged
      ? []
      : computeInlineWriteGuardrailNotes({
          cwd: params.cwd,
          absolutePath,
          display,
          beforeText: beforeNormalized,
          afterText: normalized,
          sessionId: params.sessionId,
        });
    if (!existed && !unchanged) {
      const dupNote = await checkDuplicateUnreadExportNote({
        cwd: params.cwd,
        canonicalPath,
        display,
        content: normalized,
        sessionId: params.sessionId,
        signal: params.signal,
      }).catch(() => undefined);
      if (dupNote) guardrailNotes.push(dupNote);
    }
    const guardrailText = guardrailNotes.join("\n");
    const landedBase = `${minimum}${symbolSpanMap ? `\n${symbolSpanMap}` : ""}${syntaxStatus ? `\n${syntaxStatus}` : ""}${file.message ? `\n${file.message}` : ""}${omission ? `\nPreview omitted: ${omission}.` : ""}`;
    const landed = guardrailText && fits(landedBase, guardrailText) ? `${landedBase}\n${guardrailText}` : landedBase;
    const combinedOptional = preview && outline ? `${preview}\n\n${outline}` : (preview || outline);
    const preferOutlineFirst = finalLines.length > WRITE_FULL_SPAN_MAP_MIN_LINES;
    const optional = combinedOptional && fits(landed, combinedOptional)
      ? combinedOptional
      : preferOutlineFirst
        ? (outline && fits(landed, outline) ? outline : (preview && fits(landed, preview) ? preview : combinedOptional))
        : (preview && fits(landed, preview) ? preview : (outline && fits(landed, outline) ? outline : combinedOptional));
    const text = composeMutationText(landed, optional);
    const withheld = Boolean(combinedOptional) && (text === landed || (Boolean(outline) && !text.includes("[outline]")));
    return { text: withTextBudgetNote(text, withheld), details: fitMutationDetails(details) };
  });
}
