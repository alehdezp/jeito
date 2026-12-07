import { diffArrays } from "diff";
import { referenceTokenCount, MAX_MODEL_TEXT_BYTES, MAX_MODEL_DETAILS_BYTES } from "./harness-result.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

export const MUTATION_TEXT_BYTES = MAX_MODEL_TEXT_BYTES;
export const MUTATION_DETAILS_BYTES = MAX_MODEL_DETAILS_BYTES;
export const MUTATION_TEXT_TOKENS = 12_000;

export type PhysicalEffect = "landed" | "unchanged-at-preparation" | "not-landed" | "restored-after-failure" | "final-state-unconfirmed";
export interface MutationConfirmation {
  snapshot: "recorded" | "invalidated" | "unconfirmed" | "not-requested";
  syntax: string;
  lsp: string;
  refresh: string;
  presentation: "recorded" | "unconfirmed" | "not-requested";
}
export interface MutationChange {
  status: "accepted" | "repaired" | "skipped" | "held" | "rejected";
  application: "applied" | "prepared-only" | "unchanged" | "held" | "rejected" | "unconfirmed";
  operationLine: number;
  reason?: string;
  warning?: string;
  island?: { sectionIndex: number; operationIndex: number; inputOrder: number; operationLine: number; islandIndex: number; islandLineage: number[]; executionId: string; sourceStartIndex: number; sourceEndIndex: number };
  coordinates?: { start: number; end: number }[];
}
export interface DeltaGroup {
  oldStart: number;
  newStart: number;
  oldRows: string[];
  newRows: string[];
  /** managed/mixed/uncertain remain reserved schema values; current producers use authored. */
  attribution: "authored" | "managed" | "mixed" | "uncertain";
}
/** Net alignment groups answer "what differs between captured before/final";
 * writtenRows answer "which final rows the applied operation actually wrote".
 * Net alignment is not operation identity: duplicate occurrences may align to
 * different occurrences than the operation touched. Both streams are retained
 * and counted separately. */
export interface MutationDelta {
  comparison: "complete" | "aborted" | "failed";
  basis: "captured-before/final";
  reason?: string;
  added?: number;
  removed?: number;
  totalGroups?: number;
  retainedGroups: number;
  omittedGroups?: number;
  retention: "complete" | "bounded" | "unavailable";
  groups: DeltaGroup[];
  writtenRows: { line: number; text: string }[];
  writtenBasis?: "operation/final-content";
  writtenTotal?: number;
  writtenRetained: number;
  writtenOmitted?: number;
  writtenRetention: "complete" | "bounded" | "unavailable";
  writtenReason?: string;
}
export interface ByteFacts {
  length: number;
  bom: boolean;
  eol: { lf: number; crlf: number; cr: number };
  eofNewline: boolean;
  lossy: boolean;
}
export interface MutationFile {
  path: string;
  destination?: string;
  operation: "edit" | "write" | "create" | "delete" | "move" | "section";
  effect: PhysicalEffect;
  status: "landed" | "skipped" | "failed" | "cancelled";
  confirmation: MutationConfirmation;
  changes: MutationChange[];
  hash?: string;
  /** Full digest behind `hash`; cold recovery keys on it. */
  digest?: string;
  /** Content tag the landed line edit applied to; its islands and coordinates
   * move rows known under this tag to `hash`. */
  beforeHash?: string;
  beforeDigest?: string;
  /** Rows this receipt showed completely (or wrote), per content version. */
  seen?: SeenRows[];
  message?: string;
  phase?: string;
  reason?: string;
  bytes?: { changed: boolean; before: ByteFacts; after: ByteFacts };
  delta?: MutationDelta;
}
export interface MutationDetails {
  schemaVersion: 1;
  status: "success" | "partial" | "error";
  files: MutationFile[];
  changedPaths: string[];
  refreshPaths: string[];
  residuals: { ordinal: number; path: string; operationLine: number; reason: "unseen" | "stale" }[];
  retry: { available: boolean; count: number };
  cancelled?: boolean;
  parkedDraftId?: string;
  parkedCount?: number;
  resumedDraftId?: string;
  lspClean?: boolean;
  residue?: Array<{ path: string; hash: string; line: number; endLine: number; kind: string; shape: string; callText: string }>;
}
export interface MutationResult { text: string; details: MutationDetails }
export interface SeenRows { tag: string; digest: string; intervals: { start: number; end: number }[] }
/** One applied island in persisted form: a 0-based half-open source interval
 * and the number of final rows it wrote (the length of its coordinates). */
export interface ShiftIsland { sourceStartIndex: number; sourceEndIndex: number; written: number }
/** The one old-row → final-row mapping. Islands arrive in input order; at the
 * same source point insertions precede a consumer and input order breaks
 * ties, matching `applyTargetSplices`. `row` returns undefined for a consumed
 * row; `written[i]` and `at[i]` give island i's final ranges and the final row
 * at its splice point (a deletion's gap). */
export function shiftRows(islands: readonly ShiftIsland[]): { row(old: number): number | undefined; written: { start: number; end: number }[][]; at: number[] } {
  const consumer = (island: ShiftIsland) => Number(island.sourceEndIndex > island.sourceStartIndex);
  const order = islands.map((island, index) => ({ island, index })).sort((a, b) => a.island.sourceStartIndex - b.island.sourceStartIndex || consumer(a.island) - consumer(b.island) || a.index - b.index);
  const written: { start: number; end: number }[][] = islands.map(() => []);
  const at: number[] = islands.map(() => 0);
  let delta = 0;
  for (const { island, index } of order) {
    at[index] = island.sourceStartIndex + delta + 1;
    if (island.written) written[index]!.push({ start: island.sourceStartIndex + delta + 1, end: island.sourceStartIndex + delta + island.written });
    delta += island.written - (island.sourceEndIndex - island.sourceStartIndex);
  }
  return {
    written, at,
    row(old: number) {
      let shift = 0;
      for (const { island } of order) {
        if (old > island.sourceStartIndex && old <= island.sourceEndIndex) return undefined;
        if (island.sourceEndIndex < old) shift += island.written - (island.sourceEndIndex - island.sourceStartIndex);
      }
      return old + shift;
    },
  };
}
/** The one display basis for final-content rows: BOM stripped, CR/CRLF
 * folded to LF, trailing spaces preserved. Net groups, written rows and
 * coordinates all number rows here, derived from the encoded buffers rather
 * than any pre-encoding string. */
export function displayRows(bytes: Buffer): string[] {
  return splitLogicalLines(normalizeToLF(stripBom(bytes.toString("utf8")).text)).lines;
}
export const mutationConfirmation = (): MutationConfirmation => ({ snapshot: "not-requested", syntax: "not-requested", lsp: "not-requested", refresh: "not-requested", presentation: "not-requested" });
export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
export function boundedReason(value: unknown): string { return String(value).slice(0, 160); }
export function reserveMutationResult(text: string, details: MutationDetails): void {
  // 100 tokens/512 text bytes and 1 KiB JSON remain for fixed wrapper warnings.
  if (Buffer.byteLength(text, "utf8") > MUTATION_TEXT_BYTES - 512 || referenceTokenCount(text) > MUTATION_TEXT_TOKENS - 100 || jsonBytes(details) > MUTATION_DETAILS_BYTES - 1024) {
    throw new Error("receipt_cannot_fit; no files were written. Split the invocation by file or operation.");
  }
}
export function byteFacts(bytes: Buffer): ByteFacts {
  const text = bytes.toString("utf8");
  const crlf = (text.match(/\r\n/g) ?? []).length;
  return { length: bytes.length, bom: bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191])),
    eol: { crlf, lf: (text.match(/\n/g) ?? []).length - crlf, cr: (text.match(/\r/g) ?? []).length - crlf },
    eofNewline: text.endsWith("\n") || text.endsWith("\r"), lossy: !Buffer.from(text).equals(bytes) };
}
export function capturedBytes(before: Buffer, after: Buffer) {
  return { changed: !before.equals(after), before: byteFacts(before), after: byteFacts(after) };
}
/** Finite advisory policy: 2 MiB combined UTF-8 bytes, 40,000 combined rows,
 * 4,096 edit distance, 50 ms library search timeout. These gates bound alignment
 * preprocessing, not capture, snapshots or serialization.
 * The policy admits measured 39,900-row tiny changes, but makes expensive churn
 * advisory-unknown rather than delaying the mandatory physical outcome further.
 * Timeout is NOT a hard whole-stage deadline. Trailing spaces stay in rows;
 * BOM/EOL/EOF/lossy decoding remain independent byte facts. Whole candidate
 * groups/written rows share the existing 256-KiB structured ceiling before the
 * whole-result fair fitter. No smaller per-row byte cap or configurable knobs.
 */
export function capturedDelta(before: Buffer, after: Buffer, writtenRows: MutationDelta["writtenRows"] = []): MutationDelta {
  const result: MutationDelta = { comparison: "aborted", basis: "captured-before/final", retainedGroups: 0, retention: "unavailable", groups: [],
    writtenRows, writtenRetained: 0, writtenRetention: "unavailable" };
  if (writtenRows.length) {
    // Operation/final-content evidence is captured independently of net
    // alignment and handed whole to the fair fitter, which reports exact
    // retained/omitted counts; an empty basis reports why, not a fake zero.
    result.writtenBasis = "operation/final-content";
    result.writtenTotal = writtenRows.length;
    result.writtenRetained = writtenRows.length;
    result.writtenOmitted = 0;
    result.writtenRetention = "complete";
  } else result.writtenReason = "no-written-rows";
  if (before.length + after.length > 2 * 1024 * 1024) { result.reason = "input-byte-budget"; return result; }
  const oldRows = displayRows(before), newRows = displayRows(after);
  if (oldRows.length + newRows.length > 40_000) { result.reason = "input-row-budget"; return result; }
  try {
    const aligned = diffArrays(oldRows, newRows, { maxEditLength: 4096, timeout: 50 });
    if (!aligned) { result.reason = "alignment-budget"; return result; }
    result.comparison = "complete"; result.totalGroups = 0;
    result.added = 0; result.removed = 0;
    let oldStart = 1, newStart = 1, retainedBytes = 0;
    for (let index = 0; index < aligned.length;) {
      const part = aligned[index]!;
      if (!part.added && !part.removed) { oldStart += part.value.length; newStart += part.value.length; index++; continue; }
      const group: DeltaGroup = { oldStart, newStart, oldRows: [], newRows: [], attribution: "authored" };
      while (index < aligned.length && (aligned[index]!.added || aligned[index]!.removed)) {
        const change = aligned[index++]!;
        if (change.removed) { group.oldRows.push(...change.value); oldStart += change.value.length; result.removed += change.value.length; }
        else { group.newRows.push(...change.value); newStart += change.value.length; result.added += change.value.length; }
      }
      result.totalGroups++;
      if ([...group.oldRows, ...group.newRows].reduce((sum, row) => sum + row.length, 0) > MUTATION_DETAILS_BYTES) continue;
      const size = jsonBytes(group);
      if (retainedBytes + size <= MUTATION_DETAILS_BYTES) { result.groups.push(group); retainedBytes += size; }
    }
    result.retainedGroups = result.groups.length;
    result.omittedGroups = result.totalGroups - result.retainedGroups;
    result.retention = result.omittedGroups ? "bounded" : "complete";
    return result;
  } catch {
    result.comparison = "failed"; result.reason = "alignment-threw";
    delete result.added; delete result.removed; delete result.totalGroups; delete result.omittedGroups;
    result.groups = []; result.retainedGroups = 0;
    return result;
  }
}

/** Consumes and repacks the supplied details in place, including candidate
 * row arrays; callers return this object rather than reuse an unfitted copy.
 * Optional persisted/UI rows never grant authority. Text source authority is
 * committed separately by the producer only after its complete receipt fits. */
export function fitMutationDetails(details: MutationDetails): MutationDetails {
  const candidates = details.files.map(file => file.delta ? { groups: file.delta.groups.splice(0), written: file.delta.writtenRows.splice(0) } : { groups: [], written: [] });
  const update = (delta: MutationDelta) => {
    delta.retainedGroups = delta.groups.length;
    if (delta.comparison === "complete") {
      delta.omittedGroups = delta.totalGroups! - delta.retainedGroups;
      delta.retention = delta.omittedGroups ? "bounded" : "complete";
      if (delta.omittedGroups) delta.reason = "whole-result/group-byte-budget";
      else delete delta.reason;
    } else delta.retention = "unavailable";
    if (delta.writtenBasis) {
      delta.writtenRetained = delta.writtenRows.length;
      delta.writtenOmitted = delta.writtenTotal! - delta.writtenRetained;
      delta.writtenRetention = delta.writtenOmitted ? "bounded" : "complete";
      if (delta.writtenOmitted) delta.writtenReason = "whole-result/byte-budget";
      else delete delta.writtenReason;
    }
  };
  for (const file of details.files) if (file.delta) update(file.delta);
  let base = jsonBytes(details);
  // Shown rows only extend cold recovery; dropping them is the safe overflow.
  if (base > MUTATION_DETAILS_BYTES - 1024) { for (const file of details.files) delete file.seen; base = jsonBytes(details); }
  if (base > MUTATION_DETAILS_BYTES - 1024) throw new Error("internal_mutation_details_reservation_failed");
  // Equal per-file byte shares plus round-robin complete groups. A large early
  // file cannot consume the retained evidence allowance of every later file.
  const share = Math.floor((MUTATION_DETAILS_BYTES - 1024 - base) / Math.max(1, candidates.filter(candidate => candidate.groups.length || candidate.written.length).length));
  const used = candidates.map(() => 0);
  let serializedBytes = base;
  const metadataBytes = (delta: MutationDelta) => jsonBytes({ retainedGroups: delta.retainedGroups, omittedGroups: delta.omittedGroups, retention: delta.retention, reason: delta.reason, writtenRetained: delta.writtenRetained, writtenOmitted: delta.writtenOmitted, writtenRetention: delta.writtenRetention, writtenReason: delta.writtenReason });
  const rounds = Math.max(0, ...candidates.map(candidate => Math.max(candidate.groups.length, candidate.written.length)));
  for (let round = 0; round < rounds; round++) for (let index = 0; index < details.files.length; index++) {
    const delta = details.files[index]!.delta;
    if (!delta) continue;
    for (const [kind, value] of [["groups", candidates[index]!.groups[round]], ["writtenRows", candidates[index]!.written[round]]] as const) {
      if (!value) continue;
      // Per-file and whole-result byte shares are already exhausted: skipping
      // here is identical to push-then-pop but avoids serializing candidates
      // that cannot be retained. Exact counts come from update() either way.
      if (used[index]! >= share || serializedBytes >= MUTATION_DETAILS_BYTES - 1024) continue;
      const previousMetadata = metadataBytes(delta);
      const separator = delta[kind].length ? 1 : 0;
      if (kind === "groups") delta.groups.push(value as DeltaGroup);
      else delta.writtenRows.push(value as MutationDelta["writtenRows"][number]);
      update(delta);
      // Actual UTF-8 JSON of the complete candidate plus its array separator
      // and changed completeness fields; avoid quadratic whole-result copies.
      const addedBytes = jsonBytes(value) + separator + metadataBytes(delta) - previousMetadata;
      if (used[index]! + addedBytes > share || serializedBytes + addedBytes > MUTATION_DETAILS_BYTES - 1024) { delta[kind].pop(); update(delta); }
      else { used[index]! += addedBytes; serializedBytes += addedBytes; }
    }
  }
  if (jsonBytes(details) !== serializedBytes) throw new Error("internal_mutation_json_accounting_failed");
  return details;
}
