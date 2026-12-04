// Session-scoped seen ledger for auto-expanded neighbor elision in connected context slicing.
// Invariant: NEVER elides explicitly requested primary files/ranges; elides ONLY auto-expanded
// neighbors (types, callers, tests, docs) whose exact (canonicalPath, digest, interval) is
// already live in the uncompressed session context. Clears on file mutation, compress,
// session_compact, /tree, /reload, or git HEAD shift; bypassed by fresh:true or dedupe:"none".

import type { Interval } from "./read-renderer.ts";
import { mergeSourceIntervals } from "./source-selector.ts";

export interface SeenLedgerEntry {
  canonicalPath: string;
  displayPath: string;
  digest: string;
  tag: string;
  intervals: Interval[];
  fullDelivered: boolean;
  lastFullTurn?: number;
  lastFullLineCount?: number;
  outlineDelivered?: boolean;
  lastOutlineTurn?: number;
  lastOutlineLineCount?: number;
  recordedAt: number;
}

export type NeighborKind = "types" | "callers" | "tests" | "docs";

export function formatSeenPointer(displayPath: string, tag: string, start: number, end: number): string {
  const range = start === end ? `L${start}` : `L${start}..L${end}`;
  return `[already in context: ${displayPath}#${tag}:${range}]`;
}

export class SessionSeenLedger {
  #entries = new Map<string, SeenLedgerEntry>();
  #gitHead: string | undefined;
  #lastCompressMarker = "none";
  #turnCounter = 0;

  currentTurn(): number {
    return this.#turnCounter;
  }

  advanceTurn(branchEntries?: readonly any[]): number {
    if (Array.isArray(branchEntries) && branchEntries.length > 0) {
      const branchTurn = branchEntries.filter(
        e => e && e.type === "message" && e.message?.role === "assistant",
      ).length + 1;
      if (branchTurn > this.#turnCounter) {
        this.#turnCounter = branchTurn;
        return this.#turnCounter;
      }
    }
    this.#turnCounter += 1;
    return this.#turnCounter;
  }

  record(input: {
    canonicalPath: string;
    displayPath: string;
    digest: string;
    tag: string;
    intervals: readonly Interval[];
    fullDelivered?: boolean;
    outlineDelivered?: boolean;
    lineCount?: number;
    turn?: number;
  }): void {
    if (!input.canonicalPath || !input.digest || !input.tag) return;
    const validIntervals = (input.intervals ?? []).filter(
      iv => Number.isInteger(iv.start) && Number.isInteger(iv.end) && iv.start >= 1 && iv.end >= iv.start,
    );
    if (!validIntervals.length && !input.fullDelivered && !input.outlineDelivered) return;
    const turn = typeof input.turn === "number" && Number.isFinite(input.turn)
      ? Math.max(1, Math.trunc(input.turn))
      : Math.max(1, this.#turnCounter || 1);
    if (turn > this.#turnCounter) this.#turnCounter = turn;
    const existing = this.#entries.get(input.canonicalPath);
    if (existing && existing.digest === input.digest) {
      existing.intervals = mergeSourceIntervals([...existing.intervals, ...validIntervals]);
      if (input.fullDelivered) {
        existing.fullDelivered = true;
        existing.lastFullTurn = turn;
        if (typeof input.lineCount === "number") existing.lastFullLineCount = input.lineCount;
      }
      if (input.outlineDelivered) {
        existing.outlineDelivered = true;
        existing.lastOutlineTurn = turn;
        if (typeof input.lineCount === "number") existing.lastOutlineLineCount = input.lineCount;
      }
      existing.displayPath = input.displayPath || existing.displayPath;
      existing.recordedAt = Date.now();
      return;
    }
    this.#entries.set(input.canonicalPath, {
      canonicalPath: input.canonicalPath,
      displayPath: input.displayPath || input.canonicalPath,
      digest: input.digest,
      tag: input.tag,
      intervals: mergeSourceIntervals(validIntervals),
      fullDelivered: Boolean(input.fullDelivered),
      ...(input.fullDelivered ? { lastFullTurn: turn } : {}),
      ...(typeof input.lineCount === "number" ? { lastFullLineCount: input.lineCount } : {}),
      ...(input.outlineDelivered ? {
        outlineDelivered: true,
        lastOutlineTurn: turn,
        ...(typeof input.lineCount === "number" ? { lastOutlineLineCount: input.lineCount } : {}),
      } : {}),
      recordedAt: Date.now(),
    });
  }

  /**
   * Recency-bounded repeat full-file dedupe: returns elide=true when the exact unchanged file
   * was already delivered in full within the last `maxTurnsAgo` turns (default 8) in the current
   * uncompressed branch, unless bypassed by `fresh: true` or `dedupe: "none"`.
   */
  checkRecentFullRead(input: {
    canonicalPath: string;
    digest: string;
    fresh?: boolean;
    dedupe?: "session" | "none";
    maxTurnsAgo?: number;
    currentTurn?: number;
  }): { elide: boolean; sinceTurn?: number; tag?: string; displayPath?: string; lineCount?: number } {
    if (input.fresh === true || input.dedupe === "none") return { elide: false };
    const entry = this.#entries.get(input.canonicalPath);
    if (!entry || entry.digest !== input.digest || !entry.fullDelivered || entry.lastFullTurn === undefined) {
      return { elide: false };
    }
    const nowTurn = typeof input.currentTurn === "number" ? input.currentTurn : this.#turnCounter;
    const maxAgo = input.maxTurnsAgo ?? 8;
    if (nowTurn - entry.lastFullTurn > maxAgo) {
      return { elide: false };
    }
    return {
      elide: true,
      sinceTurn: entry.lastFullTurn,
      tag: entry.tag,
      displayPath: entry.displayPath,
      lineCount: entry.lastFullLineCount,
    };
  }

  /**
   * Recency-bounded repeat structural-outline dedupe for >400L files: returns elide=true
   * when a bare read already delivered the structural outline for this exact file digest
   * within the last `maxTurnsAgo` turns (default 8) in the current uncompressed branch.
   */
  checkRecentOutlineRead(input: {
    canonicalPath: string;
    digest: string;
    fresh?: boolean;
    dedupe?: "session" | "none";
    maxTurnsAgo?: number;
    currentTurn?: number;
  }): { elide: boolean; sinceTurn?: number; tag?: string; displayPath?: string; lineCount?: number } {
    if (input.fresh === true || input.dedupe === "none") return { elide: false };
    const entry = this.#entries.get(input.canonicalPath);
    if (!entry || entry.digest !== input.digest || !entry.outlineDelivered || entry.lastOutlineTurn === undefined) {
      return { elide: false };
    }
    const nowTurn = typeof input.currentTurn === "number" ? input.currentTurn : this.#turnCounter;
    const maxAgo = input.maxTurnsAgo ?? 8;
    if (nowTurn - entry.lastOutlineTurn > maxAgo) {
      return { elide: false };
    }
    return {
      elide: true,
      sinceTurn: entry.lastOutlineTurn,
      tag: entry.tag,
      displayPath: entry.displayPath,
      lineCount: entry.lastOutlineLineCount,
    };
  }

  /**
   * Check whether an auto-expanded neighbor range is already live in uncompressed context.
   * Callers MUST NEVER invoke this for explicitly requested primary targets.
   */
  checkNeighbor(input: {
    canonicalPath: string;
    digest: string;
    start: number;
    end: number;
    fresh?: boolean;
    dedupe?: "session" | "none";
  }): { elide: boolean; pointer?: string } {
    if (input.fresh === true || input.dedupe === "none") return { elide: false };
    const entry = this.#entries.get(input.canonicalPath);
    if (!entry || entry.digest !== input.digest) return { elide: false };
    const covered = entry.fullDelivered
      || entry.intervals.some(iv => iv.start <= input.start && iv.end >= input.end);
    if (!covered) return { elide: false };
    return {
      elide: true,
      pointer: formatSeenPointer(entry.displayPath, entry.tag, input.start, input.end),
    };
  }

  has(canonicalPath: string): boolean {
    return this.#entries.has(canonicalPath);
  }

  get(canonicalPath: string): SeenLedgerEntry | undefined {
    return this.#entries.get(canonicalPath);
  }

  size(): number {
    return this.#entries.size;
  }

  invalidateFile(canonicalPath: string): void {
    this.#entries.delete(canonicalPath);
  }

  syncGitHead(currentHead: string | undefined): boolean {
    if (!currentHead) return false;
    if (this.#gitHead !== undefined && this.#gitHead !== currentHead) {
      this.#entries.clear();
      this.#gitHead = currentHead;
      return true;
    }
    this.#gitHead = currentHead;
    return false;
  }

  syncBranchCompressMarker(branchEntries?: readonly any[]): boolean {
    if (!Array.isArray(branchEntries) || branchEntries.length === 0) return false;
    let marker = "none";
    for (let i = 0; i < branchEntries.length; i++) {
      const entry = branchEntries[i];
      if (!entry || typeof entry !== "object") continue;
      const isCompaction = entry.type === "compaction";
      const isCompressResult =
        entry.type === "message"
        && entry.message?.role === "toolResult"
        && entry.message?.toolName === "compress";
      const isCompressCall =
        entry.type === "message"
        && entry.message?.role === "assistant"
        && Array.isArray(entry.message?.content)
        && entry.message.content.some((part: any) => part?.type === "toolCall" && part?.name === "compress");
      if (isCompaction || isCompressResult || isCompressCall) {
        marker = `${i}:${String(entry.id ?? "")}`;
      }
    }
    if (marker !== this.#lastCompressMarker) {
      const shifted = marker !== "none";
      this.#lastCompressMarker = marker;
      if (shifted) {
        this.#entries.clear();
        return true;
      }
    }
    return false;
  }

  clear(): void {
    this.#entries.clear();
  }
}

const MAX_SESSIONS = 32;
const ledgers = new Map<string, SessionSeenLedger>();

export function resolveSeenSessionId(ctx?: { cwd?: string; sessionManager?: { getSessionId?: () => string | undefined } }): string {
  const id = ctx?.sessionManager?.getSessionId?.();
  if (typeof id === "string" && id.trim()) return id.trim();
  if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) return `cwd:${ctx.cwd}`;
  return "__default__";
}

export function getSessionSeenLedger(sessionId?: string): SessionSeenLedger {
  const key = (sessionId && sessionId.trim()) ? sessionId.trim() : "__default__";
  let ledger = ledgers.get(key);
  if (!ledger) {
    if (ledgers.size >= MAX_SESSIONS) {
      const oldest = ledgers.keys().next().value;
      if (oldest !== undefined) ledgers.delete(oldest);
    }
    ledger = new SessionSeenLedger();
    ledgers.set(key, ledger);
  }
  return ledger;
}

export function invalidateSeenFileAcrossSessions(canonicalPath: string): void {
  for (const ledger of ledgers.values()) ledger.invalidateFile(canonicalPath);
}

export function clearSessionSeenLedger(sessionId?: string): void {
  if (sessionId !== undefined) {
    ledgers.get(sessionId || "__default__")?.clear();
  } else {
    for (const ledger of ledgers.values()) ledger.clear();
  }
}
