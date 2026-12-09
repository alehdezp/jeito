import { createHash } from "node:crypto";
import { normalizeForSnapshot } from "./text-normalize.ts";
export const PUBLIC_HASH_LENGTH = 8;

export interface SnapshotBlock {
  start: number;
  end: number;
  kind: "function" | "class" | "interface" | "type" | "const" | "heading";
  label: string;
  parser?: "pi-nav-native" | "tree-sitter-wasm" | "deterministic-local";
  grammar?: string;
  grammarVersion?: string;
}

export interface Snapshot {
  canonicalPath: string;
  text: string;
  tag: string;
  digest: string;
  recordedAt: number;
  byteLength: number;
  /** 1-indexed complete source lines actually shown under this file hash. */
  seenLines?: Set<number>;
  /** 1-indexed lines that were ellipsis-clipped in compact search output and not yet read verbatim. */
  clippedLines?: Set<number>;
  /** Exact high-confidence structural spans minted by the read that produced this snapshot. */
  blocks?: SnapshotBlock[];
}

export function computeDigest(text: string): string {
  return createHash("sha256").update(normalizeForSnapshot(text)).digest("hex").toUpperCase();
}

export function computeTag(text: string): string {
  return computeDigest(text).slice(0, PUBLIC_HASH_LENGTH);
}

interface SnapshotAuthority {
  ranges?: [number, number][];
  clipped?: number[];
  blocks?: SnapshotBlock[];
}

export class SnapshotStore {
  #versions = new Map<string, Snapshot[]>();
  #maxVersionsPerPath: number;
  #maxPaths: number;
  #maxBytes: number;
  #maxAuthorityBytes: number;
  // Text is expensive; evicting it must not discard the authority earned by
  // delivered rows. Compact receipts share the existing byte budget, no disk.
  // Tiny non-evicted ledger of ellipsis-clipped line numbers per (path, digest) so
  // memory-pressure snapshot text eviction never silently unlocks clipped-line edits.
  #clipped = new Map<string, Set<number>>();
  #authority = new Map<string, string>();
  #authorityBytes = 0;
  // Tracks snapshots already merged with cold session-branch authority so sparse
  // post-resume `grep`/`refs` snapshots can still re-earn earlier full-file
  // write/read authority once per session/branch epoch.
  #reearned = new WeakSet<Snapshot>();
  // Tracks canonical paths created or edited by the current session so unique
  // `REPLACE MATCH:` edits with a matching `[path#HASH]` never pay a bureaucratic
  // unseen-line re-read tax on self-authored files.
  #sessionAuthored = new Map<string, Set<string>>();

  constructor(options: { maxVersionsPerPath?: number; maxPaths?: number; maxBytes?: number; maxAuthorityBytes?: number } = {}) {
    this.#maxVersionsPerPath = options.maxVersionsPerPath ?? 3;
    this.#maxPaths = options.maxPaths ?? 200;
    this.#maxBytes = options.maxBytes ?? snapshotByteLimit();
    this.#maxAuthorityBytes = options.maxAuthorityBytes ?? Math.min(this.#maxBytes, 16 * 1024 * 1024);
  }

  record(
    canonicalPath: string,
    text: string,
    seenLines?: Iterable<number>,
    blocks?: Iterable<SnapshotBlock>,
    clippedLines?: Iterable<number>,
  ): Snapshot {
    return this.#recordImpl(canonicalPath, text, seenLines, blocks, clippedLines, false);
  }

  #recordImpl(
    canonicalPath: string,
    text: string,
    seenLines?: Iterable<number>,
    blocks?: Iterable<SnapshotBlock>,
    clippedLines?: Iterable<number>,
    isRestore = false,
  ): Snapshot {
    const normalized = normalizeForSnapshot(text);
    const digest = computeDigest(normalized);
    // Eight public hex digits reduce cross-path collision risk while the full
    // digest + exact text remain the authoritative internal identity.
    const tag = digest.slice(0, PUBLIC_HASH_LENGTH);
    const byteLength = Buffer.byteLength(normalized, "utf8");
    const history = this.#versions.get(canonicalPath) ?? [];
    const existing = history.find(s => s.digest === digest && s.text === normalized);
    const snapshot: Snapshot = existing ?? { canonicalPath, text: normalized, tag, digest, recordedAt: Date.now(), byteLength };
    const retained = !existing && this.#authority.get(`${canonicalPath}\0${digest}`);
    if (retained) {
      const receipt: SnapshotAuthority = JSON.parse(retained);
      if (receipt.ranges) {
        snapshot.seenLines = new Set<number>();
        for (const [start, end] of receipt.ranges) for (let line = start; line <= end; line++) snapshot.seenLines.add(line);
      }
      if (receipt.clipped?.length) {
        snapshot.clippedLines = new Set<number>(receipt.clipped);
      }
      snapshot.blocks = receipt.blocks;
    }
    // An existing or retained snapshot with `seenLines === undefined` already has
    // full-file authority; later sparse reads/greps must never narrow it to a subset.
    const hadFullAuthority = Boolean((existing || retained) && snapshot.seenLines === undefined);
    snapshot.recordedAt = Date.now();
    snapshot.byteLength = byteLength;
    const clipKey = `${canonicalPath}\0${digest}`;
    if (!isRestore && seenLines === undefined && clippedLines === undefined) {
      snapshot.seenLines = undefined;
      snapshot.clippedLines?.clear();
      this.#clipped.delete(clipKey);
    }
    if (!hadFullAuthority) {
      mergeSeenLines(snapshot, seenLines);
    } else if (seenLines !== undefined && snapshot.clippedLines?.size) {
      for (const ln of seenLines) {
        if (Number.isInteger(ln) && ln >= 1) snapshot.clippedLines.delete(ln);
      }
    }
    if (seenLines !== undefined) {
      const pinned = this.#clipped.get(clipKey);
      if (pinned) {
        for (const ln of snapshot.seenLines ?? seenLines) pinned.delete(ln);
        if (pinned.size === 0) this.#clipped.delete(clipKey);
      }
    }
    mergeClippedLines(snapshot, clippedLines);
    if (snapshot.clippedLines?.size) {
      let pinned = this.#clipped.get(clipKey);
      if (!pinned) {
        pinned = new Set<number>();
        this.#clipped.set(clipKey, pinned);
      }
      for (const ln of snapshot.clippedLines) pinned.add(ln);
    }
    const activePinned = this.#clipped.get(clipKey);
    if (activePinned?.size) {
      snapshot.clippedLines = new Set<number>(activePinned);
    }
    mergeBlocks(snapshot, blocks);
    this.#rememberAuthority(snapshot);
    this.#versions.set(canonicalPath, [snapshot, ...history.filter(s => s !== snapshot)].slice(0, this.#maxVersionsPerPath));
    while (this.#versions.size > this.#maxPaths) {
      const oldest = this.#versions.keys().next().value;
      if (!oldest) break;
      this.#versions.delete(oldest);
    }
    this.#evictToByteLimit();
    return snapshot;
  }
  restore(canonicalPath: string, text: string): Snapshot | undefined {
    const digest = computeDigest(text);
    const key = `${canonicalPath}\0${digest}`;
    if (!this.#authority.has(key) && !this.#clipped.has(key)) return undefined;
    return this.#recordImpl(canonicalPath, text, undefined, undefined, undefined, true);
  }

  #rememberAuthority(snapshot: Snapshot): void {
    const key = `${snapshot.canonicalPath}\0${snapshot.digest}`;
    const ranges: [number, number][] | undefined = snapshot.seenLines === undefined ? undefined : [];
    for (const line of [...(snapshot.seenLines ?? [])].sort((a, b) => a - b)) {
      const last = ranges!.at(-1);
      if (last && line === last[1] + 1) last[1] = line;
      else ranges!.push([line, line]);
    }
    const clipped = snapshot.clippedLines?.size ? [...snapshot.clippedLines].sort((a, b) => a - b) : undefined;
    const encoded = JSON.stringify({ ranges, ...(clipped ? { clipped } : {}), blocks: snapshot.blocks } satisfies SnapshotAuthority);
    const previous = this.#authority.get(key);
    if (previous) this.#authorityBytes -= Buffer.byteLength(key) + Buffer.byteLength(previous);
    this.#authority.delete(key);
    this.#authority.set(key, encoded);
    this.#authorityBytes += Buffer.byteLength(key) + Buffer.byteLength(encoded);
    while (this.#authorityBytes > this.#maxAuthorityBytes && this.#authority.size) {
      const oldest = this.#authority.keys().next().value!;
      this.#authorityBytes -= Buffer.byteLength(oldest) + Buffer.byteLength(this.#authority.get(oldest)!);
      this.#authority.delete(oldest);
    }
  }

  recordTrustedProof(
    canonicalPath: string,
    rawText: string,
    rawDigest: string,
    seenLines?: Iterable<number>,
    blocks?: Iterable<SnapshotBlock>,
    clippedLines?: Iterable<number>,
  ): Snapshot {
    const observedRawDigest = createHash("sha256").update(rawText).digest("hex").toUpperCase();
    if (observedRawDigest !== rawDigest.toUpperCase()) {
      throw new Error(`Native source proof digest mismatch for ${canonicalPath}`);
    }
    return this.record(canonicalPath, rawText, seenLines, blocks, clippedLines);
  }


  clippedLinesFor(canonicalPath: string, textOrDigest: string, isDigest = false): ReadonlySet<number> | undefined {
    const digest = isDigest ? textOrDigest.toUpperCase() : computeDigest(normalizeForSnapshot(textOrDigest));
    const pinned = this.#clipped.get(`${canonicalPath}\0${digest}`);
    if (pinned?.size) return pinned;
    const snap = (this.#versions.get(canonicalPath) ?? []).find(s => s.digest === digest);
    return snap?.clippedLines?.size ? snap.clippedLines : undefined;
  }

  byTag(canonicalPath: string, tag: string): Snapshot | undefined {
    const matches = (this.#versions.get(canonicalPath) ?? []).filter(s => s.tag === tag.toUpperCase());
    return matches.length === 1 ? matches[0] : undefined;
  }

  byContent(canonicalPath: string, text: string): Snapshot | undefined {
    const normalized = normalizeForSnapshot(text);
    return (this.#versions.get(canonicalPath) ?? []).find(s => s.text === normalized);
  }

  findByTag(tag: string): Snapshot[] {
    const matches: Snapshot[] = [];
    for (const history of this.#versions.values()) {
      for (const snapshot of history) if (snapshot.tag === tag.toUpperCase()) matches.push(snapshot);
    }
    return matches;
  }

  recordSeenLines(canonicalPath: string, tag: string, lines: Iterable<number>): void {
    const snapshot = this.byTag(canonicalPath, tag);
    if (snapshot) {
      if (snapshot.seenLines !== undefined) {
        mergeSeenLines(snapshot, lines);
      } else if (snapshot.clippedLines?.size) {
        for (const line of lines) {
          if (Number.isInteger(line) && line >= 1) snapshot.clippedLines.delete(line);
        }
      }
      const pinned = this.#clipped.get(`${snapshot.canonicalPath}\0${snapshot.digest}`);
      if (pinned) {
        for (const line of lines) pinned.delete(line);
        if (pinned.size === 0) this.#clipped.delete(`${snapshot.canonicalPath}\0${snapshot.digest}`);
      }
      this.#rememberAuthority(snapshot);
    }
  }

  head(canonicalPath: string): Snapshot | undefined {
    return this.#versions.get(canonicalPath)?.[0];
  }

  invalidate(canonicalPath: string): void {
    this.#versions.delete(canonicalPath);
    for (const [key, encoded] of this.#authority) {
      if (!key.startsWith(`${canonicalPath}\0`)) continue;
      this.#authorityBytes -= Buffer.byteLength(key) + Buffer.byteLength(encoded);
      this.#authority.delete(key);
    }
    for (const key of this.#clipped.keys()) {
      if (key.startsWith(`${canonicalPath}\0`)) this.#clipped.delete(key);
    }
    for (const set of this.#sessionAuthored.values()) {
      set.delete(canonicalPath);
    }
  }

  relocate(oldCanonicalPath: string, newCanonicalPath: string, digest: string): boolean {
    const source = this.#versions.get(oldCanonicalPath) ?? [];
    const matches = source.filter(snapshot => snapshot.digest === digest);
    if (matches.length !== 1 || (this.#versions.get(newCanonicalPath)?.length ?? 0) > 0) return false;
    const snapshot = matches[0]!;
    const authoredSessions: string[] = [];
    for (const [sess, set] of this.#sessionAuthored.entries()) {
      if (set.has(oldCanonicalPath)) authoredSessions.push(sess);
    }
    this.invalidate(oldCanonicalPath);
    snapshot.canonicalPath = newCanonicalPath;
    this.#versions.set(newCanonicalPath, [snapshot]);
    this.#rememberAuthority(snapshot);
    for (const sess of authoredSessions) {
      this.markSessionAuthored(newCanonicalPath, sess === "__default__" ? undefined : sess);
    }
    return true;
  }

  markSessionAuthored(canonicalPath: string, sessionId?: string): void {
    const key = sessionId && sessionId.trim() ? sessionId.trim() : "__default__";
    let set = this.#sessionAuthored.get(key);
    if (!set) {
      if (this.#sessionAuthored.size >= 64) {
        const oldest = this.#sessionAuthored.keys().next().value;
        if (oldest) this.#sessionAuthored.delete(oldest);
      }
      set = new Set<string>();
      this.#sessionAuthored.set(key, set);
    }
    set.add(canonicalPath);
  }

  isSessionAuthored(canonicalPath: string, sessionId?: string): boolean {
    const key = sessionId && sessionId.trim() ? sessionId.trim() : "__default__";
    return this.#sessionAuthored.get(key)?.has(canonicalPath) === true;
  }

  listSessionAuthored(sessionId?: string): string[] {
    const key = sessionId && sessionId.trim() ? sessionId.trim() : "__default__";
    const primary = this.#sessionAuthored.get(key);
    const fallback = key !== "__default__" ? this.#sessionAuthored.get("__default__") : undefined;
    const out = new Set<string>();
    if (primary) for (const p of primary) out.add(p);
    if (fallback) for (const p of fallback) out.add(p);
    return [...out];
  }

  totalBytes(): number {
    let total = 0;
    for (const history of this.#versions.values()) for (const snapshot of history) total += snapshot.byteLength ?? Buffer.byteLength(snapshot.text, "utf8");
    return total;
  }

  // A session switch or /tree move changes which conversation the agent is in.
  // Seen rows belong to that conversation, so drop them; cached text stays for
  // old-hash remaps, and edit replays the active branch once to re-earn authority.
  forgetAuthority(): void {
    for (const history of this.#versions.values()) for (const snapshot of history) {
      snapshot.seenLines = new Set(); // undefined would mean the whole file
      snapshot.blocks = undefined;
      snapshot.clippedLines = undefined;
    }
    this.#reearned = new WeakSet<Snapshot>();
    this.#authority.clear();
    this.#authorityBytes = 0;
    this.#clipped.clear();
    this.#sessionAuthored.clear();
  }

  /** Grants replayed session-branch rows to a snapshot not yet merged in this epoch; true when merged. */
  reearn(snapshot: Snapshot, recover: (text: string) => { lines: Iterable<number>; blocks?: SnapshotBlock[] } | undefined): boolean {
    if (this.#reearned.has(snapshot)) return false;
    this.#reearned.add(snapshot);
    const recovered = recover(snapshot.text);
    if (!recovered) return false;
    if (snapshot.seenLines !== undefined) {
      mergeSeenLines(snapshot, recovered.lines);
    } else if (recovered.lines !== undefined && snapshot.clippedLines?.size) {
      for (const line of recovered.lines) {
        if (Number.isInteger(line) && line >= 1) snapshot.clippedLines.delete(line);
      }
    }
    if (recovered.lines !== undefined) {
      const clipKey = `${snapshot.canonicalPath}\0${snapshot.digest}`;
      const pinned = this.#clipped.get(clipKey);
      if (pinned) {
        for (const line of recovered.lines) pinned.delete(line);
        if (pinned.size === 0) this.#clipped.delete(clipKey);
      }
    }
    mergeBlocks(snapshot, recovered.blocks);
    this.#rememberAuthority(snapshot);
    return true;
  }

  clear(): void {
    this.#versions.clear();
    this.#authority.clear();
    this.#authorityBytes = 0;
    this.#clipped.clear();
    this.#reearned = new WeakSet<Snapshot>();
    this.#sessionAuthored.clear();
  }

  #evictToByteLimit(): void {
    while (this.#versions.size > 1 && this.totalBytes() > this.#maxBytes) {
      const oldestPath = this.#versions.keys().next().value;
      if (!oldestPath) break;
      const history = this.#versions.get(oldestPath) ?? [];
      if (history.length > 1) this.#versions.set(oldestPath, history.slice(0, -1));
      else this.#versions.delete(oldestPath);
    }
  }
}

function mergeSeenLines(snapshot: Snapshot, lines: Iterable<number> | undefined): void {
  if (lines === undefined) return;
  snapshot.seenLines ??= new Set<number>();
  for (const line of lines) {
    if (Number.isInteger(line) && line >= 1) {
      snapshot.seenLines.add(line);
      snapshot.clippedLines?.delete(line);
    }
  }
}

function mergeClippedLines(snapshot: Snapshot, lines: Iterable<number> | undefined): void {
  if (lines === undefined) return;
  for (const line of lines) {
    if (!Number.isInteger(line) || line < 1) continue;
    if (snapshot.seenLines?.has(line)) continue;
    snapshot.clippedLines ??= new Set<number>();
    snapshot.clippedLines.add(line);
  }
}

function mergeBlocks(snapshot: Snapshot, blocks: Iterable<SnapshotBlock> | undefined): void {
  if (blocks === undefined) return;
  const byIdentity = new Map((snapshot.blocks ?? []).map(block => [`${block.start}:${block.end}:${block.kind}:${block.label}`, block]));
  for (const block of blocks) {
    if (!Number.isInteger(block.start) || !Number.isInteger(block.end) || block.start < 1 || block.end <= block.start) continue;
    byIdentity.set(`${block.start}:${block.end}:${block.kind}:${block.label}`, { ...block });
  }
  snapshot.blocks = [...byIdentity.values()].sort((a, b) => a.start - b.start || a.end - b.end || a.label.localeCompare(b.label));
}

function snapshotByteLimit(): number {
  const raw = String(process.env.PI_NAV_SNAPSHOT_MAX_BYTES ?? "").trim();
  const value = raw ? Number(raw) : 32 * 1024 * 1024;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 32 * 1024 * 1024;
}

export const snapshots = new SnapshotStore();
