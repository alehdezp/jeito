// In-memory Auto-Parked Patch Draft Store (`patch_draft_N`, max 16 drafts per session).
// When an atomic multi-file `edit` fails preflight or syntax on K < N sections while >= 1 section
// validated cleanly, zero bytes touch disk and all validated sections are parked for 1-call `RESUME`.

import { resolve } from "node:path";
import { canonicalMutationPath, displayPath } from "./path-resolve.ts";

export const MAX_PARKED_DRAFTS_PER_SESSION = 16;
export const MAX_PARKED_SESSIONS = 32;
export const MAX_PARKED_BYTES_PER_SESSION = 16 * 1024 * 1024;

export interface ParkedPatchFile {
  canonicalPath: string;
  absolutePath: string;
  display: string;
  operation: "edit" | "delete" | "move";
  destinationPath?: string;
  destinationDisplay?: string;
  beforeHash: string;
  beforeDigest: string;
  afterNormalized: string;
  rawSectionText: string;
  /** When true (e.g. a file with clean AST rewrites + manual residue), append RESUME hunks instead of replacing parked hunks. */
  mergeWithOverride?: boolean;
}

export interface ParkedPatchDraft {
  id: string;
  sessionId: string;
  cwd: string;
  createdAt: number;
  totalSections: number;
  failedPaths: string[];
  files: ParkedPatchFile[];
}

export interface ParsedResumeDirective {
  draftId: string;
  allowPartial: boolean;
  droppedPaths: string[];
  overrideSections: Array<{ path: string; hash: string; rawText: string }>;
}

const SECTION_HEADER_LINE_RE = /^\[([^#\]\r\n]+)#([0-9A-Fa-f]{8})\]\s*$/;
const RESUME_LINE_RE = /^(?:RESUME\s+(patch_draft_\d+)\s*:?|\[(patch_draft_\d+)\])\s*$/i;
const DROP_LINE_RE = /^DROP\s+(.+?)\s*$/i;
const ALLOW_PARTIAL_LINE_RE = /^ALLOW\s+PARTIAL\s*$/i;

interface SessionDraftBucket {
  nextId: number;
  drafts: Map<string, ParkedPatchDraft>;
  draftBytes: Map<string, number>;
  totalBytes: number;
}

function estimateDraftBytes(draft: ParkedPatchDraft): number {
  let bytes = 0;
  for (const fp of draft.failedPaths) bytes += Buffer.byteLength(fp, "utf8");
  for (const f of draft.files) {
    bytes += Buffer.byteLength(f.canonicalPath, "utf8");
    bytes += Buffer.byteLength(f.absolutePath, "utf8");
    bytes += Buffer.byteLength(f.display, "utf8");
    bytes += Buffer.byteLength(f.afterNormalized, "utf8");
    bytes += Buffer.byteLength(f.rawSectionText, "utf8");
  }
  return bytes;
}

export class ParkedPatchStore {
  private readonly sessions = new Map<string, SessionDraftBucket>();

  private bucket(sessionId: string): SessionDraftBucket {
    const key = sessionId.trim() || "__default__";
    let existing = this.sessions.get(key);
    if (!existing) {
      while (this.sessions.size >= MAX_PARKED_SESSIONS) {
        const oldestSession = this.sessions.keys().next().value;
        if (oldestSession === undefined) break;
        this.sessions.delete(oldestSession);
      }
      existing = { nextId: 1, drafts: new Map(), draftBytes: new Map(), totalBytes: 0 };
      this.sessions.set(key, existing);
    } else {
      // Refresh LRU position
      this.sessions.delete(key);
      this.sessions.set(key, existing);
    }
    return existing;
  }

  private evictDraft(bucket: SessionDraftBucket, draftId: string): boolean {
    const removed = bucket.drafts.delete(draftId);
    const sz = bucket.draftBytes.get(draftId) ?? 0;
    bucket.draftBytes.delete(draftId);
    if (removed) {
      bucket.totalBytes = Math.max(0, bucket.totalBytes - sz);
    }
    return removed;
  }

  park(input: {
    sessionId: string;
    cwd: string;
    totalSections: number;
    failedPaths: string[];
    files: ParkedPatchFile[];
  }): ParkedPatchDraft {
    const bucket = this.bucket(input.sessionId);
    const id = `patch_draft_${bucket.nextId++}`;
    const draft: ParkedPatchDraft = {
      id,
      sessionId: input.sessionId.trim() || "__default__",
      cwd: input.cwd,
      createdAt: Date.now(),
      totalSections: input.totalSections,
      failedPaths: [...input.failedPaths],
      files: input.files.map(f => ({ ...f })),
    };
    let draftSize = estimateDraftBytes(draft);
    if (draftSize > MAX_PARKED_BYTES_PER_SESSION) {
      // Drop redundant `afterNormalized` payload first (`mergeResumedPatch` uses `rawSectionText`).
      for (const f of draft.files) f.afterNormalized = "";
      draftSize = estimateDraftBytes(draft);
    }
    while (
      bucket.drafts.size >= MAX_PARKED_DRAFTS_PER_SESSION
      || (bucket.drafts.size > 0 && bucket.totalBytes + draftSize > MAX_PARKED_BYTES_PER_SESSION)
    ) {
      const oldestKey = bucket.drafts.keys().next().value;
      if (oldestKey === undefined) break;
      this.evictDraft(bucket, oldestKey);
    }
    if (draftSize <= MAX_PARKED_BYTES_PER_SESSION) {
      bucket.drafts.set(id, draft);
      bucket.draftBytes.set(id, draftSize);
      bucket.totalBytes += draftSize;
    }
    return draft;
  }

  get(sessionId: string, draftId: string): ParkedPatchDraft | undefined {
    const key = sessionId.trim() || "__default__";
    const normId = draftId.trim().toLowerCase();
    const bucket = this.sessions.get(key);
    if (!bucket) return undefined;
    // Refresh session LRU on read
    this.sessions.delete(key);
    this.sessions.set(key, bucket);
    const found = bucket.drafts.get(normId);
    if (found) {
      // Refresh draft LRU on read
      bucket.drafts.delete(normId);
      bucket.drafts.set(normId, found);
    }
    return found;
  }

  delete(sessionId: string, draftId: string): boolean {
    const key = sessionId.trim() || "__default__";
    const normId = draftId.trim().toLowerCase();
    const bucket = this.sessions.get(key);
    if (!bucket) return false;
    return this.evictDraft(bucket, normId);
  }

  sessionBytes(sessionId: string): number {
    const key = sessionId.trim() || "__default__";
    return this.sessions.get(key)?.totalBytes ?? 0;
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  list(sessionId: string): ParkedPatchDraft[] {
    const key = sessionId.trim() || "__default__";
    const bucket = this.sessions.get(key);
    return bucket ? [...bucket.drafts.values()] : [];
  }

  clear(sessionId?: string): void {
    if (sessionId !== undefined) {
      this.sessions.delete(sessionId.trim() || "__default__");
    } else {
      this.sessions.clear();
    }
  }
}

export const parkedPatchStore = new ParkedPatchStore();

/**
 * Split raw patch text by `[path#HASH]` section headers and index each section's exact raw slice
 * by its 1-based `headerLine` (matching `PatchSection.headerLine` from `patch-parser.ts`).
 */
export function extractRawSectionsByHeaderLine(patchText: string): Map<number, string> {
  const lines = patchText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (SECTION_HEADER_LINE_RE.test(lines[i]!)) {
      starts.push(i);
    }
  }
  const map = new Map<number, string>();
  for (let idx = 0; idx < starts.length; idx++) {
    const startIdx = starts[idx]!;
    const endIdx = idx + 1 < starts.length ? starts[idx + 1]! : lines.length;
    const slice = lines.slice(startIdx, endIdx).join("\n").trimEnd();
    map.set(startIdx + 1, slice);
  }
  return map;
}

function cleanDropTarget(raw: string): string {
  let s = raw.trim();
  if ((s.startsWith("[") && s.endsWith("]")) || (s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  // Allow optional `#HASH` suffix in `DROP [src/foo.ts#A1B2C3D4]`
  const hashIdx = s.lastIndexOf("#");
  if (hashIdx > 0 && /^[0-9A-Fa-f]{6,16}$/.test(s.slice(hashIdx + 1))) {
    s = s.slice(0, hashIdx).trim();
  }
  return s;
}

/**
 * Parse a leading `RESUME patch_draft_N` or `[patch_draft_N]` directive (plus optional
 * `DROP <path>`, `ALLOW PARTIAL`, and newly supplied `[path#HASH]` replacement/new sections).
 * Returns `undefined` for ordinary non-resume edit programs.
 */
export function parseResumePatchInput(rawInput: string): ParsedResumeDirective | undefined {
  const lines = rawInput.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let firstNonEmpty = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim().length > 0) {
      firstNonEmpty = i;
      break;
    }
  }
  if (firstNonEmpty < 0) return undefined;
  const resumeMatch = RESUME_LINE_RE.exec(lines[firstNonEmpty]!.trim());
  if (!resumeMatch) return undefined;

  const draftId = (resumeMatch[1] ?? resumeMatch[2] ?? "").toLowerCase();
  let allowPartial = false;
  const droppedPaths: string[] = [];
  const overrideSections: Array<{ path: string; hash: string; rawText: string }> = [];

  let currentSection: { path: string; hash: string; lines: string[] } | undefined;
  const flushCurrent = () => {
    if (!currentSection) return;
    overrideSections.push({
      path: currentSection.path,
      hash: currentSection.hash,
      rawText: currentSection.lines.join("\n").trimEnd(),
    });
    currentSection = undefined;
  };

  for (let i = firstNonEmpty + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const headerMatch = SECTION_HEADER_LINE_RE.exec(line);
    if (headerMatch) {
      flushCurrent();
      currentSection = {
        path: headerMatch[1]!.trim(),
        hash: headerMatch[2]!.toUpperCase(),
        lines: [line],
      };
      continue;
    }
    if (!currentSection) {
      if (!trimmed) continue;
      if (ALLOW_PARTIAL_LINE_RE.test(trimmed)) {
        allowPartial = true;
        continue;
      }
      const dropMatch = DROP_LINE_RE.exec(trimmed);
      if (dropMatch?.[1]) {
        const cleaned = cleanDropTarget(dropMatch[1]);
        if (cleaned) droppedPaths.push(cleaned);
        continue;
      }
      throw new Error(
        `Edit rejected: unexpected line ${i + 1} after RESUME ${draftId} ("${trimmed.slice(0, 80)}"). Expected DROP <path>, ALLOW PARTIAL, or a [path#HASH] section.`,
      );
    } else {
      // Allow trailing `DROP <path>` only outside section bodies; inside a section body it's a literal edit line unless top-level.
      currentSection.lines.push(line);
    }
  }
  flushCurrent();

  return { draftId, allowPartial, droppedPaths, overrideSections };
}

function resolveKeyCandidates(cwd: string, rawPath: string): Set<string> {
  const keys = new Set<string>();
  const norm = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  keys.add(norm);
  const abs = resolve(cwd, rawPath);
  keys.add(abs);
  try {
    keys.add(canonicalMutationPath(abs));
  } catch {}
  return keys;
}

function parkedMatchesCandidates(file: ParkedPatchFile, cwd: string, candidates: Set<string>): boolean {
  const fileNorm = file.display.replace(/\\/g, "/").replace(/^\.\//, "");
  if (candidates.has(file.canonicalPath) || candidates.has(file.absolutePath) || candidates.has(fileNorm)) {
    return true;
  }
  const relFromCwd = displayPath(cwd, file.absolutePath).replace(/\\/g, "/").replace(/^\.\//, "");
  return candidates.has(relFromCwd);
}

function rewriteSectionHeaderForCwd(file: ParkedPatchFile, cwd: string, draftCwd: string): string {
  if (resolve(cwd) === resolve(draftCwd)) return file.rawSectionText;
  const newDisp = displayPath(cwd, file.absolutePath);
  const nlIdx = file.rawSectionText.indexOf("\n");
  const newHeader = `[${newDisp}#${file.beforeHash}]`;
  return nlIdx >= 0 ? `${newHeader}${file.rawSectionText.slice(nlIdx)}` : newHeader;
}

/**
 * Merge a `RESUME patch_draft_N` input over the parked validated sections.
 * Parked sections are preserved in order, `DROP <path>` removes matching parked sections,
 * and newly supplied `[path#HASH]` sections replace matching parked entries or append cleanly.
 */
export function mergeResumedPatch(
  draft: ParkedPatchDraft,
  parsed: ParsedResumeDirective,
  cwd: string,
): { mergedPatch: string; keptParkedCount: number; updatedCount: number; droppedCount: number } {
  const dropKeySets = parsed.droppedPaths.map(p => resolveKeyCandidates(cwd, p));
  const overrideKeySets = parsed.overrideSections.map(sec => ({
    sec,
    keys: resolveKeyCandidates(cwd, sec.path),
    consumed: false,
  }));

  const mergedParts: string[] = [];
  if (parsed.allowPartial) mergedParts.push("ALLOW PARTIAL");

  let keptParkedCount = 0;
  let droppedCount = 0;
  let updatedCount = 0;

  for (const parked of draft.files) {
    const isDropped = dropKeySets.some(keys => parkedMatchesCandidates(parked, cwd, keys));
    if (isDropped) {
      droppedCount++;
      continue;
    }
    const replacement = overrideKeySets.find(o => !o.consumed && parkedMatchesCandidates(parked, cwd, o.keys));
    if (replacement) {
      replacement.consumed = true;
      if (parked.mergeWithOverride) {
        const baseSection = rewriteSectionHeaderForCwd(parked, cwd, draft.cwd);
        const nlIdx = replacement.sec.rawText.indexOf("\n");
        const overrideBody = nlIdx >= 0 ? replacement.sec.rawText.slice(nlIdx + 1).trim() : "";
        if (overrideBody) {
          mergedParts.push(`${baseSection}\n${overrideBody}`);
        } else {
          mergedParts.push(baseSection);
        }
      } else {
        mergedParts.push(replacement.sec.rawText);
      }
      updatedCount++;
      continue;
    }
    mergedParts.push(rewriteSectionHeaderForCwd(parked, cwd, draft.cwd));
    keptParkedCount++;
  }

  for (const item of overrideKeySets) {
    if (item.consumed) continue;
    mergedParts.push(item.sec.rawText);
    updatedCount++;
  }

  const sectionCount = keptParkedCount + updatedCount;
  if (sectionCount === 0) {
    throw new Error(`Edit rejected: resuming ${draft.id} left 0 sections to apply (dropped=${droppedCount}); no files were written.`);
  }

  return {
    mergedPatch: mergedParts.join("\n\n"),
    keptParkedCount,
    updatedCount,
    droppedCount,
  };
}

export function formatParkedDraftBanner(draft: ParkedPatchDraft): string {
  const exampleFailed = draft.failedPaths[0] ?? "fixed-file.ts";
  return `[0 files written · ${draft.files.length}/${draft.totalSections} valid section${draft.files.length === 1 ? "" : "s"} parked as ${draft.id} — retry passing ONLY the fixed section(s) prefixed with RESUME ${draft.id} (or edit("[${draft.id}]\\n[${exampleFailed}#HASH]..."))]`;
}
