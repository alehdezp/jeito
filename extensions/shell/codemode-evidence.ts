// Session-scoped 42KB (~10.5K-token) ACP-safe structural Evidence packer, durable FrameStore (~/.pi/navigation/frames/<sessionId>/),
// unforgeable subagent host receipts, and upgraded spill.* store for jeito codemode.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { isSecretWorkspacePath, redactSecretsText, redactSecretsValue } from "./secret-redactor.ts";
import { parseDataSelector, sliceAndProject } from "./shape-projector.ts";
import { formatCommandFamilyDeltaHeader } from "./shell-output.mjs";

export const CODEMODE_MAX_OUTPUT_TOKENS = 10_500;
export const CODEMODE_MAX_OUTPUT_BYTES = 42_000;
export const CODEMODE_QUICKJS_INTERNAL_MAX_TOKENS = 64_000;

/** Resolve active byte ceiling (honoring JEITO_CODEMODE_MAX_BYTES env override for tests/diagnostics). */
export function getCodemodeMaxOutputBytes(): number {
  const raw = process.env.JEITO_CODEMODE_MAX_BYTES;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1024) return Math.floor(parsed);
  }
  return CODEMODE_MAX_OUTPUT_BYTES;
}

export function getCodemodeMaxOutputTokens(): number {
  return Math.floor(getCodemodeMaxOutputBytes() / 4);
}
export interface EvidenceMeta {
  id: string;
  path: string;
  kind: "json" | "text";
  bytes: number;
  tokens: number;
  complete: boolean;
  createdAt: string;
  label?: string;
  summary?: string;
  keys?: string[];
  _keyBytes?: Record<string, number>;
  _keyCounts?: Record<string, string>;
  length?: number;
}

interface EvidenceEnvelope extends EvidenceMeta {
  data: unknown;
}

function sanitizeSessionKey(raw: string): string {
  const clean = String(raw || "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return clean || `sess_${randomUUID().slice(0, 12)}`;
}

export function formatEvidenceSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

export function hasNestedIncomplete(value: unknown, depth = 0, seen = new WeakSet<object>()): boolean {
  if (depth > 8 || !value || typeof value !== "object") return false;
  if (seen.has(value as object)) return false;
  seen.add(value as object);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasNestedIncomplete(value[i], depth + 1, seen)) return true;
    }
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (rec.complete === false) return true;
  for (const v of Object.values(rec)) {
    if (hasNestedIncomplete(v, depth + 1, seen)) return true;
  }
  return false;
}

function safeJsonLength(value: unknown): number {
  try {
    const s = JSON.stringify(value);
    return typeof s === "string" ? Buffer.byteLength(s, "utf8") : 0;
  } catch {
    return 0;
  }
}

const READ_HEADER_LINE_RE = /^\[[^\]\n]+#[0-9A-Fa-f]{6,16}\]$/;
const NUMBERED_SOURCE_LINE_RE = /^(\d+):/;
const EOF_AFTER_LINE_RE = /^EOF after (\d+)\b/;
const EOF_COLON_LINE_RE = /^EOF:\s*line\s+(\d+)\b/;
const EOF_BARE_LINE_RE = /^EOF\s*$/;
const CODEMODE_TEXT_SECTION_HEADER_RE = /^==> text (\d+)\/(\d+) <==\r?$/;

export interface CodemodeTextSection {
  index: number;
  total: number;
  label: string;
  sectionKey?: string;
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
  text: string;
}

export interface SectionOmissionContext {
  omittedStart: number;
  omittedEnd: number;
  omittedIndices: number[];
  keptHead: CodemodeTextSection[];
  keptTail: CodemodeTextSection[];
  sections: CodemodeTextSection[];
  evId?: string;
}

function extractSectionKeyFromBodyLines(lines: string[]): string | undefined {
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(t);
    if (heading) {
      const clean = heading[1]!.replace(/\s+#*$/, "").trim();
      return clean ? clean.slice(0, 64) : undefined;
    }
    const bracket = /^\[([^\n#\]]+)(?:#[0-9A-Fa-f]{6,16})?\]$/.exec(t);
    if (bracket && bracket[1]?.trim()) {
      return bracket[1].trim().slice(0, 64);
    }
    const labeled = /^([A-Za-z0-9_./-]{2,64})\s*[:=]/.exec(t);
    if (labeled && labeled[1]) {
      return labeled[1];
    }
    return undefined;
  }
  return undefined;
}

export function parseCodemodeTextSections(raw: string): { prefix: string; sections: CodemodeTextSection[] } {
  const sections: CodemodeTextSection[] = [];
  const rawLines = raw.split("\n");
  let offset = 0;
  let firstHeaderLine = -1;
  let currentLines: string[] = [];
  let currentMeta: { index: number; total: number; label: string; startByte: number; startLine: number } | undefined;

  const finalizeSection = (endByte: number) => {
    if (!currentMeta) return;
    let trimmedLen = currentLines.length;
    while (trimmedLen > 1 && currentLines[trimmedLen - 1] === "") trimmedLen--;
    const trimmedLines = currentLines.slice(0, trimmedLen);
    const sectionKey = extractSectionKeyFromBodyLines(trimmedLines);
    sections.push({
      ...currentMeta,
      ...(sectionKey ? { sectionKey } : {}),
      endLine: currentMeta.startLine + Math.max(0, trimmedLines.length - 1),
      endByte,
      text: trimmedLines.join("\n"),
    });
  };

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const match = CODEMODE_TEXT_SECTION_HEADER_RE.exec(line);
    if (match) {
      if (firstHeaderLine < 0) firstHeaderLine = i;
      if (currentMeta) finalizeSection(offset);
      currentMeta = {
        index: Number(match[1]),
        total: Number(match[2]),
        label: `${match[1]}/${match[2]}`,
        startByte: offset,
        startLine: i + 1,
      };
      currentLines = [line];
    } else if (currentMeta) {
      currentLines.push(line);
    }
    offset += Buffer.byteLength(rawLine, "utf8") + (i + 1 < rawLines.length ? 1 : 0);
  }
  if (currentMeta) finalizeSection(offset);
  const prefix = firstHeaderLine > 0
    ? rawLines.slice(0, firstHeaderLine).map(l => (l.endsWith("\r") ? l.slice(0, -1) : l)).join("\n")
    : "";
  return { prefix, sections };
}

export function formatSectionOmissionMarker(omittedStart: number, omittedEnd: number, evId?: string): string {
  return evId
    ? `[sections ${omittedStart}..${omittedEnd} omitted — full output in ${evId}]`
    : `[sections ${omittedStart}..${omittedEnd} omitted]`;
}

/**
 * Truncate multi-section `==> text K/M <==` codemode output cleanly at whole section
 * boundaries so no section is ever spliced mid-line into a later section without its header.
 * Returns `null` when `text` has fewer than 2 `==> text K/M <==` sections.
 */
export function truncateSectionedTextToBytes(
  text: string,
  maxBytes: number,
  options: {
    evId?: string;
    buildOmissionBlock?: (ctx: SectionOmissionContext) => string;
  } = {},
): string | null {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const { prefix, sections } = parseCodemodeTextSections(text);
  if (sections.length < 2) return null;

  const prefixLead = prefix ? `${prefix.replace(/\n+$/, "")}\n` : "";
  const buildBlock = (hc: number, tc: number): string => {
    const keptHead = sections.slice(0, hc);
    const keptTail = tc > 0 ? sections.slice(sections.length - tc) : [];
    const omitted = sections.slice(hc, sections.length - tc);
    const omittedStart = omitted[0]?.index ?? hc + 1;
    const omittedEnd = omitted[omitted.length - 1]?.index ?? sections.length - tc;
    const omittedIndices = omitted.map(s => s.index);
    const block = options.buildOmissionBlock
      ? options.buildOmissionBlock({
        omittedStart,
        omittedEnd,
        omittedIndices,
        keptHead,
        keptTail,
        sections,
        evId: options.evId,
      })
      : formatSectionOmissionMarker(omittedStart, omittedEnd, options.evId);
    const parts: string[] = [];
    if (keptHead.length > 0) parts.push(keptHead.map(s => s.text).join("\n"));
    parts.push(block);
    if (keptTail.length > 0) parts.push(keptTail.map(s => s.text).join("\n"));
    return `${prefixLead}${parts.join("\n\n")}`;
  };

  const fits = (hc: number, tc: number): boolean => Buffer.byteLength(buildBlock(hc, tc), "utf8") <= maxBytes;

  let headCount = 0;
  let tailCount = 0;
  if (fits(1, 1)) {
    headCount = 1;
    tailCount = 1;
    const headTarget = Math.floor(maxBytes * 0.68);
    while (headCount + tailCount < sections.length) {
      const nextHeadBytes = Buffer.byteLength(prefixLead, "utf8")
        + sections.slice(0, headCount + 1).reduce((sum, s) => sum + Buffer.byteLength(s.text, "utf8") + 1, 0);
      if (nextHeadBytes > headTarget || !fits(headCount + 1, tailCount)) break;
      headCount++;
    }
    while (headCount + tailCount < sections.length && fits(headCount, tailCount + 1)) {
      tailCount++;
    }
    while (headCount + tailCount < sections.length && fits(headCount + 1, tailCount)) {
      headCount++;
    }
    return buildBlock(headCount, tailCount);
  }

  if (fits(1, 0)) {
    headCount = 1;
    while (headCount < sections.length - 1 && fits(headCount + 1, 0)) {
      headCount++;
    }
    return buildBlock(headCount, 0);
  }

  // Even section 1 alone exceeds the budget: keep section 1's header intact, truncate only section 1's body,
  // and clearly mark sections 2..M omitted so we never splice into a later section.
  const first = sections[0]!;
  const nlIdx = first.text.indexOf("\n");
  const firstHeader = nlIdx >= 0 ? first.text.slice(0, nlIdx) : first.text;
  const firstBody = nlIdx >= 0 ? first.text.slice(nlIdx + 1) : "";
  const omitted = sections.slice(1);
  const omittedStart = omitted[0]!.index;
  const omittedEnd = omitted[omitted.length - 1]!.index;
  const block = options.buildOmissionBlock
    ? options.buildOmissionBlock({
      omittedStart,
      omittedEnd,
      omittedIndices: omitted.map(s => s.index),
      keptHead: [first],
      keptTail: [],
      sections,
      evId: options.evId,
    })
    : formatSectionOmissionMarker(omittedStart, omittedEnd, options.evId);
  const shellOverhead = Buffer.byteLength(`${prefixLead}${firstHeader}\n\n\n${block}`, "utf8");
  const bodyBudget = maxBytes - shellOverhead;
  if (bodyBudget >= 64 && firstBody) {
    const truncatedBody = truncateStringToBytes(firstBody, bodyBudget);
    return `${prefixLead}${firstHeader}\n${truncatedBody}\n\n${block}`;
  }
  const minimal = `${prefixLead}${block}`;
  return Buffer.byteLength(minimal, "utf8") <= maxBytes ? minimal : `${prefixLead}${formatSectionOmissionMarker(1, sections.length, options.evId)}`;
}

function detectNumberedSource(lines: string[]): { firstLine: number; sliceEndLine: number; eofTotal?: number } | null {
  if (lines.length < 2) return null;
  let startIdx = 0;
  if (READ_HEADER_LINE_RE.test(lines[0]!)) {
    if (!NUMBERED_SOURCE_LINE_RE.test(lines[1]!)) return null;
    startIdx = 1;
  } else {
    let numbered = 0;
    const sampleEnd = Math.min(lines.length, 6);
    for (let i = 0; i < sampleEnd; i++) {
      if (NUMBERED_SOURCE_LINE_RE.test(lines[i]!)) numbered++;
    }
    if (numbered < 2 || !NUMBERED_SOURCE_LINE_RE.test(lines[0]!)) return null;
  }
  const firstMatch = NUMBERED_SOURCE_LINE_RE.exec(lines[startIdx]!);
  const firstLine = firstMatch ? Number(firstMatch[1]) : 0;
  let sliceEndLine = 0;
  let lastNumIdx = -1;
  for (let i = lines.length - 1; i >= startIdx; i--) {
    const m = NUMBERED_SOURCE_LINE_RE.exec(lines[i]!);
    if (m) {
      sliceEndLine = Number(m[1]);
      lastNumIdx = i;
      break;
    }
  }
  if (!Number.isFinite(sliceEndLine) || sliceEndLine <= 0) return null;

  let eofTotal: number | undefined;
  for (let i = lastNumIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const afterMatch = EOF_AFTER_LINE_RE.exec(trimmed);
    if (afterMatch) {
      const n = Number(afterMatch[1]);
      if (Number.isFinite(n) && n > 0) eofTotal = n;
      break;
    }
    const colonMatch = EOF_COLON_LINE_RE.exec(trimmed);
    if (colonMatch) {
      const n = Number(colonMatch[1]);
      if (Number.isFinite(n) && n > 0) eofTotal = n;
      break;
    }
    if (EOF_BARE_LINE_RE.test(trimmed) && firstLine === 1) {
      eofTotal = sliceEndLine;
      break;
    }
  }
  return { firstLine, sliceEndLine, ...(eofTotal !== undefined ? { eofTotal } : {}) };
}

export function truncateStringToBytes(text: string, maxBytes: number, evId?: string): string {
  const total = Buffer.byteLength(text, "utf8");
  if (total <= maxBytes) return text;
  const sectioned = truncateSectionedTextToBytes(text, maxBytes, evId ? { evId } : undefined);
  if (sectioned !== null) return sectioned;
  const lines = text.split(/\r?\n/);
  const numbered = detectNumberedSource(lines);
  if (numbered) {
    const { sliceEndLine, eofTotal } = numbered;
    const hasTrueTotal = eofTotal !== undefined && eofTotal > 0;
    const boundLine = hasTrueTotal ? eofTotal : sliceEndLine;
    const maxStamp = hasTrueTotal
      ? `\n…[TRUNCATED AT LINE ${boundLine} OF ${boundLine} — lines ${boundLine + 1}..${boundLine} NOT SHOWN; read ranged slice or spill.slice]…`
      : `\n…[TRUNCATED AFTER LINE ${boundLine} — slice lines ${boundLine + 1}..${boundLine} NOT SHOWN; read ranged slice or spill.slice]…`;
    const stampReserve = Buffer.byteLength(maxStamp, "utf8");
    if (maxBytes > stampReserve + 16) {
      const kept: string[] = [];
      let usedBytes = 0;
      let lastLine = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const pieceBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
        if (usedBytes + pieceBytes + stampReserve > maxBytes) break;
        kept.push(line);
        usedBytes += pieceBytes;
        const m = NUMBERED_SOURCE_LINE_RE.exec(line);
        if (m) lastLine = Number(m[1]);
      }
      if (lastLine > 0 && lastLine < boundLine) {
        const stamp = hasTrueTotal
          ? `\n…[TRUNCATED AT LINE ${lastLine} OF ${eofTotal} — lines ${lastLine + 1}..${eofTotal} NOT SHOWN; read ranged slice or spill.slice]…`
          : `\n…[TRUNCATED AFTER LINE ${lastLine} — slice lines ${lastLine + 1}..${sliceEndLine} NOT SHOWN; read ranged slice or spill.slice]…`;
        return `${kept.join("\n")}${stamp}`;
      }
    }
  }
  const note = `…[truncated ${total - maxBytes} bytes]…`;
  const budget = Math.max(32, maxBytes - Buffer.byteLength(note, "utf8"));
  const headBytes = Math.floor(budget * 0.7);
  const tailBytes = budget - headBytes;
  const buf = Buffer.from(text, "utf8");
  let end = headBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  let start = buf.length - tailBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return `${buf.subarray(0, end).toString("utf8")}${note}${buf.subarray(start).toString("utf8")}`;
}

function packArrayItems(items: unknown[], maxBytes: number): { kept: unknown[]; omitted: number; truncated: boolean } {
  const kept: unknown[] = [];
  let used = 2; // []
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemBytes = safeJsonLength(item) + (kept.length > 0 ? 1 : 0);
    if (used + itemBytes <= maxBytes) {
      kept.push(item);
      used += itemBytes;
      continue;
    }
    if (kept.length === 0 && maxBytes >= 128) {
      const packedItem = packValueInternal(item, Math.max(64, maxBytes - 16)).value;
      const packedBytes = safeJsonLength(packedItem);
      if (used + packedBytes <= maxBytes) {
        kept.push(packedItem);
        used += packedBytes;
      }
    }
    return { kept, omitted: items.length - kept.length, truncated: true };
  }
  return { kept, omitted: 0, truncated: false };
}

function packValueInternal(value: unknown, maxBytes: number): { value: unknown; truncated: boolean; complete: boolean } {
  const nestedIncomplete = hasNestedIncomplete(value);
  const currentBytes = safeJsonLength(value);
  if (currentBytes <= maxBytes) {
    if (nestedIncomplete && value && typeof value === "object") {
      if (Array.isArray(value)) {
        const wrapped = { items: value, complete: false };
        if (safeJsonLength(wrapped) <= maxBytes) {
          return { value: wrapped, truncated: false, complete: false };
        }
      } else {
        const rec = value as Record<string, unknown>;
        if (rec.complete !== false) {
          return { value: { ...rec, complete: false }, truncated: false, complete: false };
        }
        return { value, truncated: false, complete: false };
      }
    } else {
      return { value, truncated: false, complete: !nestedIncomplete };
    }
  }

  if (typeof value === "string") {
    return { value: truncateStringToBytes(value, maxBytes), truncated: true, complete: false };
  }

  if (Array.isArray(value)) {
    const reserve = 160;
    const { kept, omitted } = packArrayItems(value, Math.max(128, maxBytes - reserve));
    return {
      value: {
        items: kept,
        totalItems: value.length,
        shownItems: kept.length,
        omittedItems: omitted,
        omittedCount: omitted,
        complete: false,
      },
      truncated: true,
      complete: false,
    };
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    const small: Array<[string, unknown, number]> = [];
    const large: Array<[string, unknown, number]> = [];
    const rawKeySizes: Array<[string, number]> = [];
    for (const [k, v] of entries) {
      const valBytes = safeJsonLength(v);
      if (k !== "_keyBytes") rawKeySizes.push([k, valBytes]);
      const sz = valBytes + Buffer.byteLength(JSON.stringify(k), "utf8") + 4;
      if (sz <= 512 && (typeof v !== "object" || v === null)) small.push([k, v, sz]);
      else large.push([k, v, sz]);
    }
    rawKeySizes.sort((a, b) => b[1] - a[1]);
    const keyBytes: Record<string, number> = Object.fromEntries(rawKeySizes.slice(0, 30));

    const reserve = 240;
    const keyBytesReserve = Math.min(safeJsonLength(keyBytes) + 16, Math.floor(maxBytes * 0.25));
    let remaining = Math.max(256, maxBytes - reserve - keyBytesReserve);
    const omittedKeys: string[] = [];
    const packedMeta: Record<string, unknown> = {};
    for (const [k, v, sz] of small) {
      if (sz <= remaining) {
        out[k] = v;
        remaining -= sz;
      } else {
        omittedKeys.push(k);
      }
    }

    // Sort smaller non-scalar entries first so compact metadata objects stay intact.
    large.sort((a, b) => a[2] - b[2]);
    for (let i = 0; i < large.length; i++) {
      const [k, v, sz] = large[i]!;
      const leftCount = large.length - i;
      const keyOverhead = Buffer.byteLength(JSON.stringify(k), "utf8") + 4;
      if (sz <= remaining) {
        out[k] = v;
        remaining -= sz;
        continue;
      }
      const share = Math.floor((remaining - keyOverhead) / Math.max(1, leftCount));
      if (share < 96) {
        omittedKeys.push(k);
        continue;
      }
      if (Array.isArray(v)) {
        const res = packArrayItems(v, share);
        out[k] = res.kept;
        if (res.truncated) {
          packedMeta[k] = { shown: res.kept.length, total: v.length, omitted: res.omitted };
        }
        remaining -= safeJsonLength(res.kept) + keyOverhead;
      } else if (typeof v === "string") {
        const cut = truncateStringToBytes(v, share);
        out[k] = cut;
        packedMeta[k] = { truncated: true, originalBytes: Buffer.byteLength(v, "utf8") };
        remaining -= safeJsonLength(cut) + keyOverhead;
      } else if (v && typeof v === "object") {
        const sub = packValueInternal(v, share);
        out[k] = sub.value;
        if (sub.truncated) packedMeta[k] = { truncated: true };
        remaining -= safeJsonLength(sub.value) + keyOverhead;
      } else {
        omittedKeys.push(k);
      }
    }

    out.complete = false;
    if (Object.keys(packedMeta).length > 0) out._packed = packedMeta;
    if (omittedKeys.length > 0) out._omittedKeys = omittedKeys;
    if (Object.keys(keyBytes).length > 0 && !Object.prototype.hasOwnProperty.call(out, "_keyBytes")) {
      out._keyBytes = keyBytes;
    }

    // Final hard guard: trim largest array or drop largest non-essential key if still slightly over budget.
    while (safeJsonLength(out) > maxBytes) {
      const candidateKeys = Object.keys(out).filter(k => k !== "complete" && k !== "_packed" && k !== "_omittedKeys" && k !== "_keyBytes");
      if (candidateKeys.length === 0) {
        const kb = out._keyBytes as Record<string, number> | undefined;
        if (kb && typeof kb === "object") {
          const kbEntries = Object.entries(kb);
          if (kbEntries.length > 3) {
            out._keyBytes = Object.fromEntries(kbEntries.slice(0, Math.max(3, Math.floor(kbEntries.length / 2))));
            continue;
          }
        }
        break;
      }
      candidateKeys.sort((a, b) => safeJsonLength(out[b]) - safeJsonLength(out[a]));
      const biggest = candidateKeys[0]!;
      const val = out[biggest];
      if (Array.isArray(val) && val.length > 1) {
        const nextLen = Math.max(1, Math.floor(val.length * 0.7));
        const origTotal = (packedMeta[biggest] as any)?.total ?? val.length;
        out[biggest] = val.slice(0, nextLen);
        packedMeta[biggest] = { shown: nextLen, total: origTotal, omitted: origTotal - nextLen };
        out._packed = packedMeta;
      } else {
        delete out[biggest];
        omittedKeys.push(biggest);
        out._omittedKeys = omittedKeys;
      }
    }
    return { value: out, truncated: true, complete: false };
  }

  return { value, truncated: false, complete: !nestedIncomplete };
}

/** Structurally pack any JSON value to <= maxTokens (~maxTokens * 4 bytes) along array/object boundaries, never mid-JSON. */
export function packValue<T = unknown>(value: T, maxTokens = getCodemodeMaxOutputTokens()): T {
  const budgetTokens = typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
    ? Math.floor(maxTokens)
    : getCodemodeMaxOutputTokens();
  return packValueInternal(value, budgetTokens * 4).value as T;
}

const EXPLICIT_RANGE_OR_SYMBOL_PATH_RE = /(?::\d+(?:\.\.|-|\+)\d*|::[^\s:]+|:full\b)(?::raw)?$/i;
const TOP_LEVEL_SYMBOL_OR_HEADING_RE = /^(?:[ ]{0,2}(?:export\s+(?:default\s+)?(?:declare\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|impl|mod|type|const)|fn|struct|impl|trait|def|func|package|module|namespace)\b|#{1,4}\s+\S|  "[^"]+"\s*:)/;
const PROJECT_READ_OVERFLOW_CHARS = 3_000;
const PROJECT_OUTLINE_MAX_LINES = 25;
const PROJECT_ARRAY_THRESHOLD = 20;

function extractReadObjectHash(obj: Record<string, unknown>): string {
  if (typeof obj.hash === "string" && obj.hash.trim()) return obj.hash.trim();
  if (typeof obj.text === "string") {
    const m = /^\[[^\n#\]]+#([0-9A-Fa-f]{6,16})\]/.exec(obj.text);
    if (m && m[1]) return m[1];
  }
  return "";
}

function isReadResultObject(value: unknown): value is Record<string, unknown> & { path: string; text: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.path !== "string" || !rec.path.trim() || typeof rec.text !== "string") return false;
  return Boolean(extractReadObjectHash(rec) || rec.ok === true || "summarized" in rec);
}

function isExplicitRangeOrSymbolRead(obj: Record<string, unknown> & { path: string }): boolean {
  if (EXPLICIT_RANGE_OR_SYMBOL_PATH_RE.test(obj.path)) return true;
  if (obj.explicitFull === true || obj.mode === "full") return true;
  if (obj.range !== undefined || obj.symbol !== undefined || obj.section !== undefined) return true;
  return false;
}

function extractProjectedOutlineLines(text: string): string[] {
  const rawLines = text.split("\n");
  const contentLines: string[] = [];
  const matched: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (i === 0 && READ_HEADER_LINE_RE.test(line)) continue;
    if (!line.trim()) continue;
    contentLines.push(line);
    const numMatch = NUMBERED_SOURCE_LINE_RE.exec(line);
    const body = numMatch ? line.slice(numMatch[0].length) : line;
    if (TOP_LEVEL_SYMBOL_OR_HEADING_RE.test(body)) {
      matched.push(line.length > 160 ? `${line.slice(0, 157)}…` : line);
      if (matched.length >= PROJECT_OUTLINE_MAX_LINES) break;
    }
  }
  if (matched.length >= 3) return matched.slice(0, PROJECT_OUTLINE_MAX_LINES);
  // Fallback for prose/data files with few top-level declarations: keep first 12 + last 3 non-empty lines.
  const fallback: string[] = [];
  const seen = new Set<string>();
  const add = (l: string) => {
    const clipped = l.length > 160 ? `${l.slice(0, 157)}…` : l;
    if (!seen.has(clipped)) {
      seen.add(clipped);
      fallback.push(clipped);
    }
  };
  for (const l of matched) add(l);
  for (const l of contentLines.slice(0, 12)) {
    if (fallback.length >= PROJECT_OUTLINE_MAX_LINES) break;
    add(l);
  }
  if (contentLines.length > 15 && fallback.length < PROJECT_OUTLINE_MAX_LINES) {
    for (const l of contentLines.slice(-3)) {
      if (fallback.length >= PROJECT_OUTLINE_MAX_LINES) break;
      add(l);
    }
  }
  return fallback.slice(0, PROJECT_OUTLINE_MAX_LINES);
}

function stripCyclesOnly(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (seen.has(value as object)) return "[Circular]";
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripCyclesOnly(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = stripCyclesOnly(v, seen);
    }
    return out;
  } finally {
    seen.delete(value as object);
  }
}

function projectReturnRecursive(
  value: unknown,
  evId: string,
  depth: number,
  seen: WeakSet<object>,
): { value: unknown; didProject: boolean } {
  if (value === null || value === undefined || typeof value !== "object") {
    return { value, didProject: false };
  }
  if (seen.has(value as object)) {
    return { value: "[Circular]", didProject: false };
  }
  if (depth > 8) {
    return { value: stripCyclesOnly(value, seen), didProject: false };
  }
  seen.add(value as object);
  try {
    if (isReadResultObject(value)) {
      if (value.text.length <= PROJECT_READ_OVERFLOW_CHARS || isExplicitRangeOrSymbolRead(value)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
          out[k] = stripCyclesOnly(v, seen);
        }
        return { value: out, didProject: false };
      }
      const hash = extractReadObjectHash(value) || "UNKNOWN";
      const outlineLines = extractProjectedOutlineLines(value.text);
      const header = `[PROJECTED outline of ${value.path}#${hash} · full in ${evId}]`;
      const projectedText = outlineLines.length > 0 ? `${header}\n${outlineLines.join("\n")}` : header;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (k === "rawText" || k === "text") continue;
        out[k] = projectReturnRecursive(v, evId, depth + 1, seen).value;
      }
      out.hash = hash;
      out.text = projectedText;
      out.full = false;
      out.complete = false;
      out.summarized = true;
      out.projected = "outline";
      out.authority = "outline_only";
      out.fullIn = evId;
      return { value: out, didProject: true };
    }

    if (Array.isArray(value)) {
      const containsReadObjects = value.some((item) => isReadResultObject(item));
      if (containsReadObjects) {
        let anyProjected = false;
        const mapped = value.map((item) => {
          const r = projectReturnRecursive(item, evId, depth + 1, seen);
          if (r.didProject) anyProjected = true;
          return r.value;
        });
        return { value: mapped, didProject: anyProjected };
      }
      if (value.length > PROJECT_ARRAY_THRESHOLD) {
        return {
          value: {
            __projectedArray: true,
            totalCount: value.length,
            head: value.slice(0, 5).map((item) => projectReturnRecursive(item, evId, depth + 1, seen).value),
            tail: value.slice(-3).map((item) => projectReturnRecursive(item, evId, depth + 1, seen).value),
            fullIn: evId,
          },
          didProject: true,
        };
      }
      let anyProjected = false;
      const mapped = value.map((item) => {
        const r = projectReturnRecursive(item, evId, depth + 1, seen);
        if (r.didProject) anyProjected = true;
        return r.value;
      });
      return { value: mapped, didProject: anyProjected };
    }

    let anyProjected = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const r = projectReturnRecursive(v, evId, depth + 1, seen);
      if (r.didProject) anyProjected = true;
      out[k] = r.value;
    }
    if (anyProjected && out.complete !== false) {
      out.complete = false;
    }
    return { value: out, didProject: anyProjected };
  } finally {
    seen.delete(value as object);
  }
}

/**
 * Structure-aware return overflow projector invoked inside `enforceCodemodeOutputCap`:
 * - Keeps explicit ranged/symbol `read` results and small items verbatim.
 * - Projects overflow bare whole-file `read` objects (`text.length > 3_000`) into compact
 *   `[PROJECTED outline of <path>#<HASH> · full in <ev_id>]` headers + <=25 top-level symbol/heading lines.
 * - Projects oversized non-read arrays (`length > 20`) into `{ __projectedArray: true, totalCount, head, tail, fullIn }`.
 */
export function __jeito_project_return<T = unknown>(value: T, evId: string): T {
  return projectReturnRecursive(value, evId, 0, new WeakSet<object>()).value as T;
}
export const projectCodemodeReturn = __jeito_project_return;

export function formatEvidenceManifest(
  meta: EvidenceMeta,
  complete: boolean,
  options: { hasBridge?: boolean } = {},
): string {
  const size = formatEvidenceSize(meta.bytes);
  const readHint = options.hasBridge === false ? ` | read("${meta.path}:1..80")` : "";
  const hint = meta.kind === "json"
    ? meta.keys?.length
      ? `spill.get("${meta.id}", "$keys") | spill.get("${meta.id}", "${meta.keys[0]}[0..20]")${readHint}`
      : `spill.get("${meta.id}", "[0..20]") | spill.get("${meta.id}", "$keys")${readHint}`
    : `spill.slice("${meta.id}", 1, 80) | spill.search("${meta.id}", "pattern")${readHint}`;
  const kbEntries = meta._keyBytes ? Object.entries(meta._keyBytes) : [];
  const keyBytesLine = kbEntries.length > 0
    ? `_keyBytes: ${kbEntries.slice(0, 8).map(([k, b]) => {
        const countInfo = meta._keyCounts?.[k];
        return countInfo ? `${k}=${b}B(${countInfo})` : `${k}=${b}B`;
      }).join(", ")}${kbEntries.length > 8 ? ` (+${kbEntries.length - 8} more)` : ""}`
    : undefined;
  return [
    `[evidence: ${meta.id} | ${size} (~${meta.tokens} tok) | complete: ${complete} | file: ${meta.path}]`,
    ...(keyBytesLine ? [keyBytesLine] : []),
    `Inspect: ${hint}`,
    `Search:  spill.search("${meta.id}", "pattern") | spill.slice("${meta.id}", 1, 80)${readHint}`,
  ].join("\n");
}

type PathToken =
  | { kind: "keys" }
  | { kind: "prop"; name: string }
  | { kind: "index"; index: number }
  | { kind: "slice"; start?: number; end?: number };

function parseEvidencePath(expr: string): PathToken[] {
  const trimmed = String(expr || "").trim();
  if (!trimmed || trimmed === "$") return [];
  if (trimmed === "$keys") return [{ kind: "keys" }];
  const tokens: PathToken[] = [];
  let i = 0;
  if (trimmed.startsWith("$.")) i = 2;
  else if (trimmed.startsWith("$[")) i = 1;
  while (i < trimmed.length) {
    if (trimmed[i] === ".") { i++; continue; }
    if (trimmed[i] === "[") {
      const close = trimmed.indexOf("]", i + 1);
      if (close < 0) throw new Error(`Unclosed bracket in evidence path: ${expr}`);
      const inner = trimmed.slice(i + 1, close).trim();
      const range = /^(-?\d*)\s*(?:\.\.|:)\s*(-?\d*)$/.exec(inner);
      if (range) {
        const start = range[1] !== "" ? Number(range[1]) : undefined;
        const end = range[2] !== "" ? Number(range[2]) : undefined;
        tokens.push({ kind: "slice", start, end });
      } else if (/^-?\d+$/.test(inner)) {
        tokens.push({ kind: "index", index: Number(inner) });
      } else {
        const unquoted = inner.replace(/^["']|["']$/g, "");
        tokens.push(unquoted === "$keys" ? { kind: "keys" } : { kind: "prop", name: unquoted });
      }
      i = close + 1;
      continue;
    }
    let end = i;
    while (end < trimmed.length && trimmed[end] !== "." && trimmed[end] !== "[") end++;
    const seg = trimmed.slice(i, end);
    if (seg === "$keys") tokens.push({ kind: "keys" });
    else if (seg) tokens.push({ kind: "prop", name: seg });
    i = end;
  }
  return tokens;
}

export function queryEvidencePath(data: unknown, pathExpr?: string): unknown {
  if (!pathExpr || !String(pathExpr).trim() || String(pathExpr).trim() === "$") return data;
  const trimmedExpr = String(pathExpr).trim();
  // Wire Layer-C predicate & column-projection selectors (e.g. `rows[status=error]{id,msg}`, `::items[price>10]{name}`)
  const hasPredicateOrProjection =
    trimmedExpr.startsWith("::")
    || /\{[^}]+\}/.test(trimmedExpr)
    || /\[[^\]]*(?:!=|>=|<=|~=|~|==|=|>|<)[^\]]*\]/.test(trimmedExpr);
  if (hasPredicateOrProjection) {
    const parsedSel = parseDataSelector(trimmedExpr);
    if (parsedSel) {
      const projected = sliceAndProject(data, trimmedExpr, {
        maxRows: 500,
        blobThresholdBytes: 1_000_000,
      });
      return projected.rows;
    }
  }
  const tokens = parseEvidencePath(pathExpr);
  let cur: any = data;
  let mapped = false;
  for (const tok of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (tok.kind === "keys") {
      if (Array.isArray(cur)) {
        const first = cur[0];
        return {
          type: "array",
          length: cur.length,
          sampleKeys: first && typeof first === "object" && !Array.isArray(first) ? Object.keys(first) : undefined,
        };
      }
      if (typeof cur === "object") return Object.keys(cur);
      return [];
    }
    if (tok.kind === "prop") {
      if (mapped && Array.isArray(cur)) {
        cur = cur.map(item => (item && typeof item === "object" ? item[tok.name] : undefined));
      } else {
        cur = typeof cur === "object" ? cur[tok.name] : undefined;
      }
      continue;
    }
    if (tok.kind === "index") {
      if (!Array.isArray(cur)) return undefined;
      const idx = tok.index < 0 ? cur.length + tok.index : tok.index;
      cur = cur[idx];
      mapped = false;
      continue;
    }
    if (tok.kind === "slice") {
      if (!Array.isArray(cur)) return undefined;
      const start = tok.start ?? 0;
      const endExclusive = tok.end === undefined
        ? undefined
        : tok.end < 0
          ? cur.length + tok.end + 1
          : tok.end + 1;
      cur = cur.slice(start, endExclusive);
      mapped = true;
    }
  }
  return cur;
}

export type FrameTrust = "user" | "tool" | "subagent" | "untrusted_web";
export type FrameKind = "prompt" | "tool" | "subagent" | "evidence";

export interface HostReceipt {
  status: "verified" | "partial" | "aborted" | "failed";
  note?: string;
  exitCode?: number;
  model?: string;
  gitSha?: string;
  diffStat?: string;
  mutatedFiles: string[];
  filesRead?: number;
  diffs?: number;
  toolErrors: number;
  nonZeroBashExits: Array<{ seq: number; cmd: string; exitCode: number }>;
  testsObserved: { passed: number; failed: number; lastExitCode: number | null };
  claimMismatch?: string;
}

export interface MarkdownTableSpan {
  startLine: number;
  endLine: number;
  rowCount: number;
  columns: number;
  headerPreview?: string;
}

export interface MarkdownSectionSpan {
  level: number;
  heading: string;
  startLine: number;
  endLine: number;
  tables: MarkdownTableSpan[];
}

export interface MarkdownSectionIndex {
  totalLines: number;
  sections: MarkdownSectionSpan[];
  tables: MarkdownTableSpan[];
  hasBriefTag: boolean;
  hasDoubtsSection: boolean;
}

export interface FrameMeta {
  canonicalId: string;
  aliases: string[];
  kind: FrameKind;
  trust: FrameTrust;
  storage: "blob" | "external_path" | "tombstone";
  blobPath?: string;
  externalPath?: string;
  snapshotPath?: string;
  format: "text" | "json";
  bytes: number;
  lines?: number;
  totalLines?: number;
  headEndLine?: number;
  tailStartLine?: number;
  sha256: string;
  createdAt: string;
  tool?: string;
  slug?: string;
  runSeq?: number;
  preview: string;
  truncated?: boolean;
  isError?: boolean;
  cmdFamily?: string;
  cwd?: string;
  failureKeys?: string[];
  secretRedacted?: boolean;
  turn?: number;
  fileHashes?: Record<string, string>;
  receipt?: HostReceipt;
  sectionIndex?: MarkdownSectionIndex;
  inputHash?: string;
  inputBlobPath?: string;
  structuredBlobPath?: string;
  hasStructuredJson?: boolean;
  // EvidenceMeta compatibility fields
  id?: string;
  path?: string;
  tokens?: number;
  complete?: boolean;
  label?: string;
  keys?: string[];
  _keyBytes?: Record<string, number>;
  _keyCounts?: Record<string, string>;
  length?: number;
}

export interface FramePin {
  id: number;
  kind: string;
  frameId?: string;
  summary: string;
  createdAt: number;
  source?: "self" | "parent";
}

export interface CommandFamilyDelta {
  prevFrameId: string;
  cmdFamily: string;
  cwd: string;
  resolved: string[];
  newFailures: string[];
  persistent: Array<{ key: string; failCount: number; totalRuns: number }>;
  header: string;
}

export interface CrossFrameSearchHit {
  id: string;
  canonicalId: string;
  source: "self" | "parent";
  depth: number;
  tool?: string;
  aliases: string[];
  createdAt: string;
  matchCount: number;
  matches: Array<{ line: number; text: string }>;
}

export interface CrossFrameSearchResult {
  ok: true;
  mode: "cross_frame";
  pattern: string;
  scope: "session" | "tree";
  totalMatches: number;
  hits: CrossFrameSearchHit[];
  matches: Array<{ id: string; source: "self" | "parent"; tool?: string; line: number; text: string }>;
  timedOut?: boolean;
}

export interface ParsedFrameHandle {
  handle: string;
  selector?: string;
  section?: string;
  sectionKey?: string;
  lineRange?: { start: number; end: number };
}

const FRAME_HANDLE_RE = /^(?:parent:)?(?:prompt:(?:last|\d+)|sa:(?:last|[a-z0-9_-]{1,40}(?:#\d+)?)|last:[a-zA-Z0-9_:-]{1,64}|ev_[a-zA-Z0-9_-]{4,32}|tool:\d+|cm:(?:last|[A-Za-z0-9._-]{1,64})|sh:(?:last|[A-Za-z0-9._-]{1,64})|draft:(?:last|[A-Za-z0-9._-]{1,64})|web:(?:last|\d+)|probe:[A-Za-z0-9._-]{1,64})$/;
const MAX_INLINE_STRUCTURED_BYTES = 256 * 1024;
const MAX_INLINE_INPUT_BYTES = 256 * 1024;
const MAX_DIRECT_READ_BYTES = 4 * 1024 * 1024;       // stream line-by-line / snapshot cap at 4 MB
const SNAPSHOT_HALF_BYTES = 2 * 1024 * 1024 - 2048;  // 2 MB head + 2 MB tail when >4 MB (with headroom)
const MAX_FTS_CONTENT_BYTES = 4 * 1024 * 1024 + 65_536; // bound FTS5 indexed text without re-slicing 4 MB snapshots
const MAX_BLOB_BYTES = 16 * 1024 * 1024;             // cap copied blobs at 16 MB
const MAX_SPILL_GET_BYTES = 40_000;                  // prevent double-spills on spill.get
const DEFAULT_SESSION_QUOTA_BYTES = 256 * 1024 * 1024; // 256 MB per session
const DEFAULT_GC_TTL_DAYS = 14;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ANCESTOR_DEPTH = 4;
const ACTIVE_PARENT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const ACP_TAG_RE = /<acp\b[^>]*>m\d+<\/acp>\s?/gi;

export function stripAcpTags(text: string): string {
  return String(text ?? "").replace(ACP_TAG_RE, "");
}

export function defaultFramesStateHome(): string {
  const envOverride = process.env.JEITO_NAVIGATION_HOME?.trim();
  if (envOverride) return envOverride;
  return join(homedir(), ".pi", "navigation");
}

export function slugifyAgentName(name: string): string {
  return String(name || "agent")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "agent";
}

export function neutralizeFrameTags(text: string): string {
  return String(text ?? "").replace(/<(\/?referenced_frame)\b/gi, "&lt;$1");
}

function splitLogicalLines(text: string): string[] {
  const s = String(text ?? "");
  if (!s) return [];
  const lines = s.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function advanceFenceState(
  line: string,
  state: { inFence: boolean; fenceChar: string; fenceLen: number },
): boolean {
  const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!fenceMatch) return false;
  const marker = fenceMatch[1]!;
  const rest = fenceMatch[2] ?? "";
  if (!state.inFence) {
    if (marker[0] === "`" && rest.includes("`")) return false;
    state.inFence = true;
    state.fenceChar = marker[0]!;
    state.fenceLen = marker.length;
    return true;
  }
  if (marker[0] === state.fenceChar && marker.length >= state.fenceLen && /^\s*$/.test(rest)) {
    state.inFence = false;
    state.fenceChar = "";
    state.fenceLen = 0;
    return true;
  }
  return false;
}

export function parseFrameHandle(raw: string): ParsedFrameHandle | undefined {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return undefined;
  const noAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  let handle = noAt;
  let selector: string | undefined;
  let section: string | undefined;
  let sectionKey: string | undefined;
  let lineRange: { start: number; end: number } | undefined;

  const secIdx = noAt.indexOf("::");
  if (secIdx > 0) {
    handle = noAt.slice(0, secIdx);
    selector = noAt.slice(secIdx);
    section = noAt.slice(secIdx + 2).trim();
  } else {
    const rangeMatch = /:L?(\d+)(\.\.|-|\+)(?:L?(\d+))?$/i.exec(noAt);
    if (rangeMatch && rangeMatch.index > 0) {
      handle = noAt.slice(0, rangeMatch.index);
      selector = rangeMatch[0];
      const start = Math.max(1, Number(rangeMatch[1]));
      const op = rangeMatch[2]!;
      const rawEnd = rangeMatch[3] ? Number(rangeMatch[3]) : undefined;
      const end = op === "+"
        ? start + Math.max(0, (rawEnd ?? 80) - 1)
        : (rawEnd !== undefined && rawEnd >= start ? rawEnd : start + 199);
      lineRange = { start, end };
    } else {
      const evSecMatch = /^((?:parent:)?ev_[a-zA-Z0-9_-]{4,32}):([^\s:][^\n]*)$/.exec(noAt);
      if (evSecMatch) {
        handle = evSecMatch[1]!;
        sectionKey = evSecMatch[2]!.trim();
        selector = `:${sectionKey}`;
      }
    }
  }
  if (!FRAME_HANDLE_RE.test(handle)) return undefined;
  return {
    handle,
    ...(selector ? { selector } : {}),
    ...(section ? { section } : {}),
    ...(sectionKey ? { sectionKey } : {}),
    ...(lineRange ? { lineRange } : {}),
  };
}

function slugifyHeading(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function extractMarkdownSection(
  rawText: string,
  sectionSelector: string,
): { found: boolean; startLine: number; endLine: number; text: string } {
  const selRaw = String(sectionSelector ?? "").trim();
  if (!selRaw) return { found: false, startLine: 1, endLine: 1, text: "" };
  const levelMatch = /#([1-6])$/.exec(selRaw);
  const targetLevel = levelMatch ? Number(levelMatch[1]) : undefined;
  const pathSpec = (levelMatch ? selRaw.slice(0, levelMatch.index) : selRaw).toLowerCase().trim();
  const wantSegments = pathSpec.split("/").map((s) => slugifyHeading(s)).filter(Boolean);
  if (wantSegments.length === 0) return { found: false, startLine: 1, endLine: 1, text: "" };
  const wantLeaf = wantSegments[wantSegments.length - 1]!;

  const lines = splitLogicalLines(rawText);
  const stack: Array<{ level: number; slug: string }> = [];
  const fenceState = { inFence: false, fenceChar: "", fenceLen: 0 };
  let matchStart = -1;
  let matchLevel = 0;
  let matchEnd = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (advanceFenceState(line, fenceState)) continue;
    if (fenceState.inFence) continue;
    const hm = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (!hm) continue;
    const lvl = hm[1]!.length;
    const slug = slugifyHeading(hm[2]!);
    if (matchStart >= 0 && lvl <= matchLevel) {
      matchEnd = i;
      break;
    }
    while (stack.length > 0 && stack[stack.length - 1]!.level >= lvl) stack.pop();
    stack.push({ level: lvl, slug });
    if (matchStart < 0) {
      const levelOk = targetLevel === undefined || lvl === targetLevel;
      if (!levelOk || slug !== wantLeaf) continue;
      const stackSlugs = stack.map((s) => s.slug);
      const suffixMatch = wantSegments.length <= stackSlugs.length
        && wantSegments.every((seg, idx) => stackSlugs[stackSlugs.length - wantSegments.length + idx] === seg);
      if (suffixMatch) {
        matchStart = i;
        matchLevel = lvl;
      }
    }
  }

  if (matchStart < 0) return { found: false, startLine: 1, endLine: 1, text: "" };
  const sliced = lines.slice(matchStart, matchEnd);
  const text = sliced.map((l, idx) => `${matchStart + idx + 1}: ${l}`).join("\n");
  return { found: true, startLine: matchStart + 1, endLine: matchEnd, text };
}

export function gcExpiredFrameSessions(
  stateHome = defaultFramesStateHome(),
  maxAgeDays = DEFAULT_GC_TTL_DAYS,
): { removed: string[] } {
  const framesRoot = join(stateHome, "frames");
  const removed: string[] = [];
  if (!existsSync(framesRoot)) return { removed };
  const cutoff = Date.now() - Math.max(1, maxAgeDays) * 24 * 60 * 60 * 1000;
  try {
    for (const entry of readdirSync(framesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "active-parents") continue;
      const full = join(framesRoot, entry.name);
      try {
        const st = statSync(full);
        if (st.mtimeMs < cutoff) {
          rmSync(full, { recursive: true, force: true });
          removed.push(entry.name);
        }
      } catch {}
    }
  } catch {}
  return { removed };
}

function buildSnippetWindow(line: string, matchIdx: number, matchLen: number, maxChars = 300): string {
  if (line.length <= maxChars) return line;
  const safeLen = Math.min(Math.max(1, matchLen), maxChars - 2);
  const ctxBudget = Math.max(0, maxChars - safeLen - 2);
  const before = Math.floor(ctxBudget / 2);
  let start = Math.max(0, matchIdx - before);
  let end = start + (maxChars - 2);
  if (end > line.length) {
    end = line.length;
    start = Math.max(0, end - (maxChars - 2));
  }
  const lead = start > 0 ? "…" : "";
  const trail = end < line.length ? "…" : "";
  const sliceBudget = maxChars - lead.length - trail.length;
  return `${lead}${line.slice(start, start + sliceBudget)}${trail}`;
}

function alignUtf8StartBuf(buf: Buffer): Buffer {
  let off = 0;
  while (off < Math.min(3, buf.length) && (buf[off]! & 0xc0) === 0x80) off++;
  return off > 0 ? buf.subarray(off) : buf;
}

function alignUtf8EndBuf(buf: Buffer): Buffer {
  if (!buf.length) return buf;
  let lead = buf.length - 1;
  while (lead > 0 && (buf[lead]! & 0xc0) === 0x80 && buf.length - lead <= 3) lead--;
  const b = buf[lead]!;
  const need = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 1;
  return lead + need > buf.length ? buf.subarray(0, lead) : buf;
}

function isPathInsideDir(filePath: string, dirPath: string): boolean {
  if (!filePath || !dirPath) return false;
  const fileCands: string[] = [];
  const dirCands: string[] = [];
  try { fileCands.push(resolve(filePath)); } catch {}
  try { fileCands.push(realpathSync(filePath)); } catch {}
  try { dirCands.push(resolve(dirPath)); } catch {}
  try { dirCands.push(realpathSync(dirPath)); } catch {}
  for (const f of fileCands) {
    for (const d of dirCands) {
      const prefix = d.endsWith(sep) ? d : `${d}${sep}`;
      if (f === d || f.startsWith(prefix)) return true;
    }
  }
  return false;
}

export function isEphemeralTmpPath(filePath: string, cwd?: string): boolean {
  if (!filePath) return false;
  const normalized = filePath.replace(/\\/g, "/");
  if (normalized.includes("/jeito-shell-")) return true;
  const effectiveCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : process.cwd();
  if (effectiveCwd && isPathInsideDir(filePath, effectiveCwd)) {
    return false;
  }
  const candidates: string[] = [];
  try { candidates.push(resolve(filePath)); } catch {}
  try { candidates.push(realpathSync(filePath)); } catch {}
  const tmpRoots = new Set<string>(["/tmp", "/private/tmp"]);
  try { tmpRoots.add(resolve(tmpdir())); } catch {}
  try { tmpRoots.add(realpathSync(tmpdir())); } catch {}
  for (const cand of candidates) {
    for (const root of tmpRoots) {
      const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
      if (cand === root || cand.startsWith(prefix)) return true;
    }
  }
  return false;
}

function countNewlinesInRange(fd: number, startOffset: number, endOffset: number): { newlines: number; lastByte: number } {
  const chunkSize = 65_536;
  const buf = Buffer.allocUnsafe(chunkSize);
  let pos = Math.max(0, startOffset);
  const limit = Math.max(pos, endOffset);
  let newlines = 0;
  let lastByte = -1;
  while (pos < limit) {
    const toRead = Math.min(chunkSize, limit - pos);
    const n = readSync(fd, buf, 0, toRead, pos);
    if (n <= 0) break;
    for (let i = 0; i < n; i++) {
      if (buf[i] === 0x0a) newlines++;
    }
    lastByte = buf[n - 1]!;
    pos += n;
  }
  return { newlines, lastByte };
}

function readBoundedTextFromFile(
  srcPath: string,
  maxBytes = MAX_DIRECT_READ_BYTES,
  opts: { credentialFile?: boolean } = {},
): {
  text: string;
  bytes: number;
  lines: number;
  totalLines?: number;
  headEndLine?: number;
  tailStartLine?: number;
  truncated: boolean;
  secretRedacted: boolean;
} {
  let fd: number | undefined;
  try {
    const openFd = openSync(srcPath, "r");
    fd = openFd;
    const size = fstatSizeSafe(openFd, srcPath);
    let rawText = "";
    let truncated = false;
    let totalLines: number | undefined;
    let headEndLine: number | undefined;
    let tailStartLine: number | undefined;
    if (size <= maxBytes) {
      const buf = Buffer.alloc(size);
      let off = 0;
      while (off < size) {
        const n = readSync(openFd, buf, off, size - off, off);
        if (!n) break;
        off += n;
      }
      rawText = buf.subarray(0, off).toString("utf8");
      const stripped = stripAcpTags(rawText);
      const redacted = redactSecretsText(stripped, { credentialFile: Boolean(opts.credentialFile) });
      const secretRedacted = redacted !== stripped;
      const bytes = Buffer.byteLength(redacted, "utf8");
      const lines = redacted ? redacted.split(/\r?\n/).length : 0;
      return { text: redacted, bytes, lines, truncated: false, secretRedacted };
    } else {
      truncated = true;
      const sepReserve = 256;
      const half = Math.max(1024, Math.min(SNAPSHOT_HALF_BYTES, Math.floor((maxBytes - sepReserve) / 2)));
      const headBuf = Buffer.alloc(half);
      let hOff = 0;
      while (hOff < half) {
        const n = readSync(openFd, headBuf, hOff, half - hOff, hOff);
        if (!n) break;
        hOff += n;
      }
      const rawHeadStr = alignUtf8EndBuf(headBuf.subarray(0, hOff)).toString("utf8");
      const lastHeadNl = rawHeadStr.lastIndexOf("\n");
      let headClean: string;
      let headByteEnd: number;
      if (lastHeadNl >= 0) {
        headClean = rawHeadStr.slice(0, lastHeadNl).replace(/\r$/, "");
        headByteEnd = Buffer.byteLength(rawHeadStr.slice(0, lastHeadNl + 1), "utf8");
      } else {
        headClean = rawHeadStr.replace(/\r$/, "");
        headByteEnd = Buffer.byteLength(rawHeadStr, "utf8");
      }
      const headLinesArr = headClean ? headClean.split(/\r?\n/) : [""];
      headEndLine = headLinesArr.length;

      const tailStart = Math.max(headByteEnd, size - half);
      const tailLen = size - tailStart;
      const tailBuf = Buffer.alloc(tailLen);
      let tOff = 0;
      while (tOff < tailLen) {
        const n = readSync(openFd, tailBuf, tOff, tailLen - tOff, tailStart + tOff);
        if (!n) break;
        tOff += n;
      }
      const alignedTail = alignUtf8StartBuf(tailBuf.subarray(0, tOff));
      const utf8Skip = tOff - alignedTail.length;
      const tailAlignedOffset = tailStart + utf8Skip;
      const rawTailStr = alignedTail.toString("utf8");
      const firstTailNl = tailAlignedOffset > 0 ? rawTailStr.indexOf("\n") : -1;
      let tailClean: string;
      let tailByteStart: number;
      if (tailAlignedOffset > 0 && firstTailNl >= 0) {
        tailClean = rawTailStr.slice(firstTailNl + 1);
        tailByteStart = tailAlignedOffset + Buffer.byteLength(rawTailStr.slice(0, firstTailNl + 1), "utf8");
      } else {
        tailClean = rawTailStr;
        tailByteStart = tailAlignedOffset;
      }
      // Strip a single trailing newline so tail line splitting matches readline 1:1
      if (tailClean.endsWith("\n")) {
        tailClean = tailClean.slice(0, -1).replace(/\r$/, "");
      }
      const beforeTail = countNewlinesInRange(openFd, 0, tailByteStart);
      const inTail = countNewlinesInRange(openFd, tailByteStart, size);
      const totalNl = beforeTail.newlines + inTail.newlines;
      const finalByte = inTail.lastByte >= 0 ? inTail.lastByte : beforeTail.lastByte;
      totalLines = size === 0 ? 0 : totalNl + (finalByte === 0x0a ? 0 : 1);
      tailStartLine = Math.min(totalLines, beforeTail.newlines + 1);
      const omittedBytes = Math.max(0, tailByteStart - headByteEnd);
      const omittedFrom = headEndLine + 1;
      const omittedTo = Math.max(omittedFrom, tailStartLine - 1);

      const headStripped = stripAcpTags(headClean);
      const headRedacted = redactSecretsText(headStripped, { credentialFile: Boolean(opts.credentialFile) });
      const tailStripped = stripAcpTags(tailClean);
      const tailRedacted = redactSecretsText(tailStripped, { credentialFile: Boolean(opts.credentialFile) });
      const secretRedacted = headRedacted !== headStripped || tailRedacted !== tailStripped;
      const marker = `...[middle omitted: ${omittedBytes} bytes, lines ${omittedFrom}..${omittedTo}]...`;
      rawText = tailRedacted
        ? `${headRedacted}\n${marker}\n${tailRedacted}`
        : `${headRedacted}\n${marker}`;
      const bytes = Buffer.byteLength(rawText, "utf8");
      return {
        text: rawText,
        bytes,
        lines: totalLines,
        totalLines,
        headEndLine,
        tailStartLine,
        truncated,
        secretRedacted,
      };
    }
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

function mapSnapshotIndexToOriginalLine(snapIdx: number, meta: FrameMeta): number | null {
  if (
    typeof meta.headEndLine === "number"
    && typeof meta.tailStartLine === "number"
    && meta.headEndLine > 0
    && meta.tailStartLine > meta.headEndLine
  ) {
    if (snapIdx < meta.headEndLine) return snapIdx + 1;
    if (snapIdx === meta.headEndLine) return null;
    return meta.tailStartLine + (snapIdx - (meta.headEndLine + 1));
  }
  return snapIdx + 1;
}

export function isPotentiallyBacktrackingRegex(pattern: string): boolean {
  if (!pattern) return false;
  // Backreferences or lookarounds can cause exponential backtracking
  if (/\\[1-9]/.test(pattern) || /\(\?[=!<]/.test(pattern)) return true;
  // Walk pattern ignoring escaped chars and character classes [...] to detect nested quantifiers
  let inClass = false;
  const groupHasQuantOrAlt: boolean[] = [];
  let topLevelQuantCount = 0;
  let prevWasWildcardQuant = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      groupHasQuantOrAlt.push(false);
      continue;
    }
    if (ch === ")") {
      const hadInner = groupHasQuantOrAlt.pop() ?? false;
      const next = pattern[i + 1];
      const quantifiedGroup = next === "+" || next === "*" || next === "{";
      if (quantifiedGroup && hadInner) return true;
      if ((quantifiedGroup || hadInner) && groupHasQuantOrAlt.length > 0) {
        groupHasQuantOrAlt[groupHasQuantOrAlt.length - 1] = true;
      }
      continue;
    }
    if (ch === "|") {
      if (groupHasQuantOrAlt.length > 0) {
        groupHasQuantOrAlt[groupHasQuantOrAlt.length - 1] = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      if (groupHasQuantOrAlt.length > 0) {
        groupHasQuantOrAlt[groupHasQuantOrAlt.length - 1] = true;
      }
      topLevelQuantCount++;
      const prev = i > 0 ? pattern[i - 1] : "";
      if (prev === "." && (ch === "*" || ch === "+")) {
        if (prevWasWildcardQuant) return true;
        prevWasWildcardQuant = true;
      }
      if (topLevelQuantCount >= 2) return true;
    }
  }
  return false;
}

const REGEX_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { lines, pattern, flags, limit, maxSnippetChars } = workerData;
function snippet(line, idx, len, maxChars) {
  if (line.length <= maxChars) return line;
  const half = Math.floor((maxChars - Math.min(len, 60)) / 2);
  const start = Math.max(0, idx - half);
  const end = Math.min(line.length, start + maxChars);
  return (start > 0 ? "…" : "") + line.slice(start, end) + (end < line.length ? "…" : "");
}
let re;
try { re = new RegExp(pattern, flags); } catch { parentPort.postMessage({ matches: [], totalMatches: 0 }); process.exit(0); }
const matches = [];
let totalMatches = 0;
for (let i = 0; i < lines.length; i++) {
  const item = lines[i];
  const m = re.exec(item.text);
  if (!m) continue;
  totalMatches++;
  if (matches.length < limit) {
    const len = Math.max(1, m[0].length);
    matches.push({ line: item.line, idx: m.index, len, text: snippet(item.text, m.index, len, maxSnippetChars), snapIdx: item.snapIdx });
  }
}
parentPort.postMessage({ matches, totalMatches });
`;

async function runBoundedRegexWorker(
  lines: Array<{ line: number; text: string; snapIdx?: number }>,
  pattern: string,
  flags: string,
  opts: { limit: number; maxSnippetChars: number; timeoutMs: number },
): Promise<{
  matches: Array<{ line: number; idx: number; len: number; text: string; snapIdx?: number }>;
  totalMatches: number;
  timedOut: boolean;
}> {
  const timeoutMs = Math.max(25, Math.min(2000, Math.floor(opts.timeoutMs)));
  if (lines.length === 0) return { matches: [], totalMatches: 0, timedOut: false };
  return await new Promise((resolvePromise) => {
    let settled = false;
    let terminating = false;
    const worker = new Worker(REGEX_WORKER_SOURCE, {
      eval: true,
      workerData: {
        lines,
        pattern,
        flags,
        limit: opts.limit,
        maxSnippetChars: opts.maxSnippetChars,
      },
    });
    const finish = (res: {
      matches: Array<{ line: number; idx: number; len: number; text: string; snapIdx?: number }>;
      totalMatches: number;
      timedOut: boolean;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(res);
    };
    const terminateAndFinish = (res: {
      matches: Array<{ line: number; idx: number; len: number; text: string; snapIdx?: number }>;
      totalMatches: number;
      timedOut: boolean;
    }) => {
      if (terminating || settled) return;
      terminating = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {}).finally(() => finish(res));
    };
    const timer = setTimeout(() => {
      terminateAndFinish({ matches: [], totalMatches: 0, timedOut: true });
    }, timeoutMs);
    if (typeof (timer as any).unref === "function") (timer as any).unref();
    worker.once("message", (msg: any) => {
      terminateAndFinish({
        matches: Array.isArray(msg?.matches) ? msg.matches : [],
        totalMatches: typeof msg?.totalMatches === "number" ? msg.totalMatches : 0,
        timedOut: false,
      });
    });
    worker.once("error", () => {
      terminateAndFinish({ matches: [], totalMatches: 0, timedOut: false });
    });
    worker.once("exit", () => {
      if (terminating) return;
      finish({ matches: [], totalMatches: 0, timedOut: false });
    });
  });
}

function fstatSizeSafe(fd: number, fallbackPath: string): number {
  try {
    return statSync(fallbackPath).size;
  } catch {
    void fd;
    return 0;
  }
}

function tryChmod600(filePath: string): void {
  try {
    if (existsSync(filePath)) chmodSync(filePath, 0o600);
  } catch {}
}

function canonicalCwdSafe(cwd?: string): string {
  const raw = typeof cwd === "string" && cwd.trim() ? cwd.trim() : process.cwd();
  try { return realpathSync(raw); } catch { return resolve(raw); }
}

const gitCommonDirCache = new Map<string, string | null>();
function resolveGitCommonDirSafe(cwd?: string): string | undefined {
  const dir = canonicalCwdSafe(cwd);
  if (gitCommonDirCache.has(dir)) return gitCommonDirCache.get(dir) ?? undefined;
  try {
    const out = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) { gitCommonDirCache.set(dir, null); return undefined; }
    const resolved = isAbsolute(out) ? out : resolve(dir, out);
    let canonical = resolved;
    try { canonical = realpathSync(resolved); } catch {}
    gitCommonDirCache.set(dir, canonical);
    return canonical;
  } catch {
    gitCommonDirCache.set(dir, null);
    return undefined;
  }
}

function resolveGitHeadShaSafe(cwd?: string): string | undefined {
  const dir = canonicalCwdSafe(cwd);
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{7,40}$/i.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

function hashPointerKey(val: string): string {
  return createHash("sha256").update(val).digest("hex").slice(0, 16);
}

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function readParentSessionIdFromJsonl(sessionFile?: string): string | undefined {
  if (!sessionFile || !existsSync(sessionFile)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(sessionFile, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return undefined;
    const firstLine = buf.subarray(0, n).toString("utf8").split(/\r?\n/, 1)[0]?.trim();
    if (!firstLine) return undefined;
    const parsed = JSON.parse(firstLine);
    const rawParent = parsed?.parentSessionId ?? parsed?.parentSession;
    if (typeof rawParent === "string" && rawParent.trim()) {
      const trimmed = rawParent.trim();
      // If parentSession is a file path to a .jsonl, try reading its header id or basename
      if (trimmed.endsWith(".jsonl") && existsSync(trimmed)) {
        try {
          const pLine = readFileSync(trimmed, "utf8").split(/\r?\n/, 1)[0]?.trim();
          if (pLine) {
            const pHeader = JSON.parse(pLine);
            if (typeof pHeader?.id === "string" && pHeader.id.trim()) return sanitizeSessionKey(pHeader.id.trim());
          }
        } catch {}
        const base = trimmed.split(/[\\/]/).pop()?.replace(/\.jsonl$/i, "") ?? "";
        const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
        if (uuidMatch?.[1]) return sanitizeSessionKey(uuidMatch[1]);
        if (base) return sanitizeSessionKey(base);
      }
      return sanitizeSessionKey(trimmed);
    }
  } catch {} finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
  return undefined;
}

const FRAMES_TRIGRAM_MAX_BYTES = 512 * 1024;
const FRAMES_SEARCH_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can",
  "could", "did", "do", "does", "for", "from", "had", "has", "have", "how",
  "if", "in", "into", "is", "it", "its", "just", "may", "might", "more",
  "most", "no", "nor", "not", "of", "on", "or", "our", "out", "over",
  "should", "so", "some", "such", "than", "that", "the", "their", "them",
  "then", "there", "these", "they", "this", "those", "through", "to", "too",
  "under", "up", "very", "was", "we", "were", "what", "when", "where",
  "which", "while", "who", "whom", "why", "will", "with", "would", "you", "your",
]);

function stemSimpleEnglish(word: string): string {
  const w = word.toLowerCase();
  if (w.length <= 3) return w;
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("ing") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ed") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("es") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 3) return w.slice(0, -1);
  return w;
}

interface TieredFtsPlan {
  phraseQuery: string | null;
  andQuery: string | null;
  orQuery: string | null;
  trigramQuery: string | null;
  contentTokens: string[];
  stems: string[];
}

function buildTieredFts5Plan(rawPattern: string, isRegexMode: boolean): TieredFtsPlan {
  const s = String(rawPattern ?? "").trim();
  if (!s) {
    return { phraseQuery: null, andQuery: null, orQuery: null, trigramQuery: null, contentTokens: [], stems: [] };
  }
  // Pure alternation like `FAIL|Error:` -> safe OR query
  if (isRegexMode && s.includes("|") && !/[?*+\\[\]{}()^$]/.test(s)) {
    const branches = s.split("|").map((b) => b.trim()).filter(Boolean);
    const branchQueries: string[] = [];
    const allTokens: string[] = [];
    for (const branch of branches.slice(0, 8)) {
      const toks = [...branch.matchAll(/[A-Za-z0-9_]{2,}/g)].map((m) => m[0]!);
      if (toks.length === 0) {
        return { phraseQuery: null, andQuery: null, orQuery: null, trigramQuery: null, contentTokens: [], stems: [] };
      }
      allTokens.push(...toks);
      branchQueries.push(toks.slice(0, 4).map((t) => `"${t.replace(/"/g, '""')}"*`).join(" AND "));
    }
    const combined = branchQueries.length > 0 ? branchQueries.map((q) => `(${q})`).join(" OR ") : null;
    const uniq = [...new Set(allTokens.map((t) => t.toLowerCase()))];
    return {
      phraseQuery: null,
      andQuery: combined,
      orQuery: null,
      trigramQuery: null,
      contentTokens: uniq,
      stems: [...new Set(uniq.map(stemSimpleEnglish))],
    };
  }
  // If genuine regex metacharacters with quantifiers/escapes/char-classes are active, let fallback scan handle accurately
  if (isRegexMode && /[?*+\\[\]{}|]/.test(s)) {
    return { phraseQuery: null, andQuery: null, orQuery: null, trigramQuery: null, contentTokens: [], stems: [] };
  }
  const rawTokens: string[] = [];
  const seenRaw = new Set<string>();
  for (const m of s.matchAll(/[A-Za-z0-9_]{2,}/g)) {
    const tok = m[0]!;
    const lower = tok.toLowerCase();
    if (seenRaw.has(lower)) continue;
    seenRaw.add(lower);
    rawTokens.push(tok);
    if (rawTokens.length >= 12) break;
  }
  const nonStop = rawTokens.filter((t) => !FRAMES_SEARCH_STOPWORDS.has(t.toLowerCase()));
  const effective = (nonStop.length > 0 ? nonStop : rawTokens).slice(0, 8);
  const quoted = effective.map((t) => `"${t.replace(/"/g, '""')}"*`);
  const phraseQuery = rawTokens.length >= 2 && !isRegexMode
    ? `"${s.replace(/"/g, '""')}"`
    : null;
  const andQuery = quoted.length > 0 ? quoted.join(" AND ") : null;
  const orQuery = quoted.length >= 2 ? quoted.join(" OR ") : null;
  const trigramQuery = !isRegexMode && s.length >= 3
    ? `"${s.replace(/"/g, '""')}"`
    : null;
  const lowerContent = effective.map((t) => t.toLowerCase());
  return {
    phraseQuery,
    andQuery,
    orQuery,
    trigramQuery,
    contentTokens: lowerContent,
    stems: [...new Set(lowerContent.map(stemSimpleEnglish))],
  };
}

function computeOrderedLineDiff(
  linesA: string[],
  linesB: string[],
): Array<{ kind: "eq" | "del" | "add"; lineA?: number; lineB?: number; text: string }> {
  const m = linesA.length;
  const n = linesB.length;
  const ops: Array<{ kind: "eq" | "del" | "add"; lineA?: number; lineB?: number; text: string }> = [];

  // Exact Myers/LCS DP when bounded (<= 250,000 cells, e.g. 500x500)
  if (m * n <= 250_000) {
    const width = n + 1;
    const dp = new Int32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i--) {
      const ai = linesA[i]!;
      const rowOff = i * width;
      const nextOff = (i + 1) * width;
      for (let j = n - 1; j >= 0; j--) {
        if (ai === linesB[j]) {
          dp[rowOff + j] = dp[nextOff + j + 1]! + 1;
        } else {
          const down = dp[nextOff + j]!;
          const right = dp[rowOff + j + 1]!;
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (linesA[i] === linesB[j]) {
        ops.push({ kind: "eq", lineA: i + 1, lineB: j + 1, text: linesA[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        ops.push({ kind: "del", lineA: i + 1, text: linesA[i]! });
        i++;
      } else {
        ops.push({ kind: "add", lineB: j + 1, text: linesB[j]! });
        j++;
      }
    }
    while (i < m) { ops.push({ kind: "del", lineA: i + 1, text: linesA[i]! }); i++; }
    while (j < n) { ops.push({ kind: "add", lineB: j + 1, text: linesB[j]! }); j++; }
    return ops;
  }

  // Windowed ordered greedy sync for very large inputs
  const LOOK = 32;
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (linesA[i] === linesB[j]) {
      ops.push({ kind: "eq", lineA: i + 1, lineB: j + 1, text: linesA[i]! });
      i++;
      j++;
      continue;
    }
    let bestAi = -1;
    let bestBj = -1;
    let bestDist = Infinity;
    const maxI = Math.min(m, i + LOOK);
    const maxJ = Math.min(n, j + LOOK);
    for (let ii = i; ii < maxI; ii++) {
      for (let jj = j; jj < maxJ; jj++) {
        if (linesA[ii] === linesB[jj]) {
          const dist = (ii - i) + (jj - j);
          if (dist < bestDist) { bestDist = dist; bestAi = ii; bestBj = jj; }
        }
      }
    }
    if (bestAi >= 0 && bestBj >= 0) {
      while (i < bestAi) { ops.push({ kind: "del", lineA: i + 1, text: linesA[i]! }); i++; }
      while (j < bestBj) { ops.push({ kind: "add", lineB: j + 1, text: linesB[j]! }); j++; }
    } else {
      ops.push({ kind: "del", lineA: i + 1, text: linesA[i]! });
      ops.push({ kind: "add", lineB: j + 1, text: linesB[j]! });
      i++;
      j++;
    }
  }
  while (i < m) { ops.push({ kind: "del", lineA: i + 1, text: linesA[i]! }); i++; }
  while (j < n) { ops.push({ kind: "add", lineB: j + 1, text: linesB[j]! }); j++; }
  return ops;
}

interface AncestorHandle {
  depth: number;
  sessionId: string;
  dir: string;
  dbPath: string;
  db: DatabaseSync;
}

interface ResolvedFrameEntry {
  meta: FrameMeta;
  dir: string;
  source: "self" | "parent";
  depth: number;
  db?: DatabaseSync;
}

export class EvidenceStore {
  readonly sessionKey: string;
  readonly stateHome: string;
  readonly dir: string;
  readonly blobsDir: string;
  readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private readonly items = new Map<string, EvidenceMeta>();
  private readonly byId = new Map<string, FrameMeta>();
  private readonly aliasToId = new Map<string, string>();
  private readonly slugCounts = new Map<string, number>();
  private promptSeq = 0;
  private toolSeq = 0;
  private webSeq = 0;
  private shSeq = 0;
  private draftSeq = 0;
  private hydrated = false;
  private readonly quotaBytes: number;
  private parentSessionId?: string;
  private readonly initialCwd?: string;
  private ancestorCache: AncestorHandle[] | null = null;
  private ancestorCacheCheckedAt = 0;
  private turnBoundaryRowId?: number;

  constructor(
    sessionKey?: string,
    stateHome?: string,
    opts?: { quotaBytes?: number; parentSessionId?: string; cwd?: string },
  ) {
    this.sessionKey = sanitizeSessionKey(sessionKey || `sess_${randomUUID().slice(0, 12)}`);
    this.stateHome = stateHome ?? defaultFramesStateHome();
    this.dir = join(this.stateHome, "frames", this.sessionKey);
    this.blobsDir = join(this.dir, "blobs");
    this.dbPath = join(this.dir, "frames.sqlite");
    this.quotaBytes = opts?.quotaBytes ?? DEFAULT_SESSION_QUOTA_BYTES;
    this.initialCwd = opts?.cwd;
    if (opts?.parentSessionId) {
      const cleanParent = sanitizeSessionKey(opts.parentSessionId);
      if (cleanParent && cleanParent !== this.sessionKey) {
        this.parentSessionId = cleanParent;
      }
    }
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
  }

  private ensureDb(): DatabaseSync {
    if (this.db) return this.db;
    this.ensureDir();
    const db = new DatabaseSync(this.dbPath);
    tryChmod600(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS frames (
        canonical_id TEXT PRIMARY KEY,
        aliases TEXT NOT NULL,
        kind TEXT NOT NULL,
        trust TEXT NOT NULL,
        storage TEXT NOT NULL,
        blob_path TEXT,
        external_path TEXT,
        snapshot_path TEXT,
        format TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        lines INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        created_ms INTEGER NOT NULL,
        tool TEXT,
        slug TEXT,
        run_seq INTEGER,
        preview TEXT NOT NULL DEFAULT '',
        truncated INTEGER NOT NULL DEFAULT 0,
        is_error INTEGER NOT NULL DEFAULT 0,
        cmd_family TEXT,
        cwd TEXT,
        failure_keys TEXT,
        secret_redacted INTEGER NOT NULL DEFAULT 0,
        turn INTEGER,
        meta_json TEXT NOT NULL,
        input_text TEXT,
        input_hash TEXT,
        structured_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_frames_created ON frames(created_ms);
      CREATE INDEX IF NOT EXISTS idx_frames_cmd_family ON frames(cmd_family, cwd, created_ms);
      CREATE INDEX IF NOT EXISTS idx_frames_tool ON frames(tool, created_ms);
      CREATE TABLE IF NOT EXISTS pins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        frame_id TEXT,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pins_created ON pins(created_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS frames_fts USING fts5(
        frame_id UNINDEXED,
        tool,
        aliases,
        content,
        tokenize='unicode61'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS frames_fts_porter USING fts5(
        frame_id UNINDEXED,
        tool,
        aliases,
        content,
        tokenize='porter unicode61'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS frames_fts_trigram USING fts5(
        frame_id UNINDEXED,
        tool,
        aliases,
        content,
        tokenize='trigram'
      );
    `);
    // Additive migration for pre-v8 frames.sqlite databases
    for (const colDef of ["input_text TEXT", "input_hash TEXT", "structured_json TEXT"]) {
      try {
        db.exec(`ALTER TABLE frames ADD COLUMN ${colDef}`);
      } catch {}
    }
    tryChmod600(this.dbPath);
    tryChmod600(`${this.dbPath}-wal`);
    tryChmod600(`${this.dbPath}-shm`);
    this.db = db;

    // Record sessionBaseSha once on first open
    try {
      const existingSha = db.prepare("SELECT value FROM meta WHERE key = 'sessionBaseSha'").get() as { value?: string } | undefined;
      if (!existingSha?.value) {
        const sha = resolveGitHeadShaSafe(this.initialCwd);
        if (sha) {
          db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('sessionBaseSha', ?)").run(sha);
        }
      }
      const existingParent = db.prepare("SELECT value FROM meta WHERE key = 'parentSessionId'").get() as { value?: string } | undefined;
      if (this.parentSessionId) {
        if (existingParent?.value !== this.parentSessionId) {
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('parentSessionId', ?)").run(this.parentSessionId);
        }
      } else if (existingParent?.value && existingParent.value !== this.sessionKey) {
        this.parentSessionId = existingParent.value;
      }
    } catch {}

    return db;
  }

  close(): void {
    if (this.ancestorCache) {
      for (const anc of this.ancestorCache) {
        try { anc.db.close(); } catch {}
      }
      this.ancestorCache = null;
    }
    if (this.db) {
      try { this.db.close(); } catch {}
      this.db = null;
    }
    const mapKey = `${this.stateHome}::${this.sessionKey}`;
    if (storesByKey.get(mapKey) === this) {
      storesByKey.delete(mapKey);
    }
  }

  setParentSessionId(parentSessionId?: string): void {
    if (!parentSessionId) return;
    const clean = sanitizeSessionKey(parentSessionId);
    if (!clean || clean === this.sessionKey) return;
    if (this.parentSessionId === clean) return;
    this.parentSessionId = clean;
    this.invalidateAncestors();
    try {
      const db = this.ensureDb();
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('parentSessionId', ?)").run(clean);
    } catch {}
  }

  getParentSessionId(): string | undefined {
    if (!this.parentSessionId && existsSync(this.dbPath)) {
      try {
        const db = this.ensureDb();
        const row = db.prepare("SELECT value FROM meta WHERE key = 'parentSessionId'").get() as { value?: string } | undefined;
        if (row?.value && row.value !== this.sessionKey) {
          this.parentSessionId = row.value;
        }
      } catch {}
    }
    return this.parentSessionId;
  }

  getMaxRowId(): number {
    try {
      const db = this.ensureDb();
      const row = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS maxRowId FROM frames").get() as { maxRowId?: number } | undefined;
      return typeof row?.maxRowId === "number" && Number.isFinite(row.maxRowId) ? row.maxRowId : 0;
    } catch {
      return 0;
    }
  }

  markTurnBoundary(): number {
    const maxRowId = this.getMaxRowId();
    this.turnBoundaryRowId = maxRowId;
    return maxRowId;
  }

  getTurnBoundaryRowId(): number | undefined {
    return this.turnBoundaryRowId;
  }

  clearTurnBoundary(): void {
    this.turnBoundaryRowId = undefined;
  }

  getSessionBaseSha(): string | undefined {
    try {
      const db = this.ensureDb();
      const row = db.prepare("SELECT value FROM meta WHERE key = 'sessionBaseSha'").get() as { value?: string } | undefined;
      return row?.value || undefined;
    } catch {
      return undefined;
    }
  }

  getMeta(key: string): string | undefined {
    if (!key) return undefined;
    try {
      const db = this.ensureDb();
      const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: string } | undefined;
      return typeof row?.value === "string" ? row.value : undefined;
    } catch {
      return undefined;
    }
  }

  setMeta(key: string, value: string): void {
    if (!key) return;
    try {
      const db = this.ensureDb();
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, String(value));
    } catch {}
  }

  deleteMeta(key: string): void {
    if (!key) return;
    try {
      const db = this.ensureDb();
      db.prepare("DELETE FROM meta WHERE key = ?").run(key);
    } catch {}
  }

  /** Persist active-parent pointer files so Herdr/T3 child sessions (including worktrees) auto-mount this store read-only. */
  registerAsActiveParent(cwd?: string): void {
    try {
      this.ensureDb();
      const canonicalCwd = canonicalCwdSafe(cwd ?? this.initialCwd);
      const gitCommonDir = resolveGitCommonDirSafe(canonicalCwd);
      const ptrDir = join(this.stateHome, "frames", "active-parents");
      mkdirSync(ptrDir, { recursive: true, mode: 0o700 });
      const payload = JSON.stringify({
        sessionId: this.sessionKey,
        pid: process.pid,
        cwd: canonicalCwd,
        ...(gitCommonDir ? { gitCommonDir } : {}),
        updatedAt: Date.now(),
      });
      const keys = new Set<string>([hashPointerKey(canonicalCwd)]);
      if (gitCommonDir) keys.add(hashPointerKey(gitCommonDir));
      for (const k of keys) {
        const dst = join(ptrDir, `${k}.json`);
        const tmp = `${dst}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
        writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
        renameSync(tmp, dst);
      }
    } catch {}
  }

  private invalidateAncestors(): void {
    if (this.ancestorCache) {
      for (const anc of this.ancestorCache) {
        try { anc.db.close(); } catch {}
      }
      this.ancestorCache = null;
    }
    this.ancestorCacheCheckedAt = 0;
  }

  private getAncestors(): AncestorHandle[] {
    const parentId = this.getParentSessionId();
    if (!parentId) return [];
    const now = Date.now();
    if (this.ancestorCache && now - this.ancestorCacheCheckedAt < 2000) {
      return this.ancestorCache;
    }
    this.invalidateAncestors();
    const out: AncestorHandle[] = [];
    const visited = new Set<string>([this.sessionKey]);
    let currId: string | undefined = parentId;
    let depth = 1;
    while (currId && depth <= MAX_ANCESTOR_DEPTH) {
      const clean = sanitizeSessionKey(currId);
      if (!clean || visited.has(clean)) break;
      visited.add(clean);
      const pDir = join(this.stateHome, "frames", clean);
      const pDbPath = join(pDir, "frames.sqlite");
      let nextParent: string | undefined;
      if (existsSync(pDbPath)) {
        try {
          const roDb = new DatabaseSync(pDbPath, { readOnly: true });
          try { roDb.exec("PRAGMA busy_timeout = 5000;"); } catch {}
          // Quick integrity sanity check
          roDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='frames'").get();
          out.push({ depth, sessionId: clean, dir: pDir, dbPath: pDbPath, db: roDb });
          try {
            const row = roDb.prepare("SELECT value FROM meta WHERE key = 'parentSessionId'").get() as { value?: string } | undefined;
            if (row?.value && row.value !== clean) nextParent = row.value;
          } catch {}
        } catch {
          // Gracefully skip corrupt/unreadable parent DB
        }
      }
      currId = nextParent;
      depth++;
    }
    this.ancestorCache = out;
    this.ancestorCacheCheckedAt = now;
    return out;
  }

  private ensureHydrated(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    if (!existsSync(this.dbPath)) return;
    try {
      const db = this.ensureDb();
      const rows = db.prepare("SELECT meta_json FROM frames ORDER BY created_ms ASC, rowid ASC").all() as Array<{ meta_json: string }>;
      for (const row of rows) {
        try {
          this.indexInMemory(JSON.parse(row.meta_json) as FrameMeta);
        } catch {}
      }
    } catch {}
  }

  private indexInMemory(meta: FrameMeta): void {
    this.byId.set(meta.canonicalId, meta);
    for (const a of meta.aliases) this.aliasToId.set(a, meta.canonicalId);
    if (meta.kind === "prompt") this.promptSeq = Math.max(this.promptSeq, meta.runSeq ?? 0);
    if (meta.kind === "tool") this.toolSeq = Math.max(this.toolSeq, meta.runSeq ?? 0);
    if (meta.canonicalId.startsWith("web:")) {
      const n = Number(meta.canonicalId.slice(4));
      if (Number.isFinite(n) && n > 0) this.webSeq = Math.max(this.webSeq, n);
    }
    if (meta.canonicalId.startsWith("sh:")) {
      const n = Number(meta.canonicalId.slice(3).replace(/^sh-/, ""));
      if (Number.isFinite(n) && n > 0) this.shSeq = Math.max(this.shSeq, n);
    }
    if (meta.canonicalId.startsWith("draft:")) {
      const n = Number(meta.canonicalId.slice(6).replace(/^call_/, ""));
      if (Number.isFinite(n) && n > 0) this.draftSeq = Math.max(this.draftSeq, n);
    }
    if (meta.kind === "subagent" && meta.slug) {
      this.slugCounts.set(meta.slug, Math.max(this.slugCounts.get(meta.slug) ?? 0, meta.runSeq ?? 0));
    }
    if (meta.kind === "evidence" && meta.id) {
      this.items.set(meta.id, {
        id: meta.id,
        path: meta.blobPath ?? meta.path ?? join(this.dir, `${meta.id}.json`),
        kind: meta.format === "text" ? "text" : "json",
        bytes: meta.bytes,
        tokens: meta.tokens ?? Math.ceil(meta.bytes / 4),
        complete: meta.complete ?? !meta.truncated,
        createdAt: meta.createdAt,
        ...(meta.label ? { label: meta.label } : {}),
        ...(meta.keys ? { keys: meta.keys } : {}),
        ...(meta._keyBytes ? { _keyBytes: meta._keyBytes } : {}),
        ...(meta._keyCounts ? { _keyCounts: meta._keyCounts } : {}),
        ...(meta.length !== undefined ? { length: meta.length } : {}),
      });
    }
  }

  private atomicWriteFile(filename: string, data: string, inBlobsDir = false): string {
    this.ensureDir();
    if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
      throw new Error(`Refused unsafe frame filename: ${filename}`);
    }
    const targetDir = resolve(inBlobsDir ? this.blobsDir : this.dir);
    const dst = resolve(targetDir, filename);
    if (dirname(dst) !== targetDir) {
      throw new Error(`Refused frame path escaping store directory: ${filename}`);
    }
    const tmp = `${dst}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
    writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, dst);
    return dst;
  }

  private commitMeta(
    meta: FrameMeta,
    ftsContent?: string,
    extras?: { inputText?: string | null; inputHash?: string | null; structuredJson?: string | null },
  ): void {
    this.ensureDir();
    const db = this.ensureDb();
    this.indexInMemory(meta);
    const createdMs = Date.parse(meta.createdAt) || Date.now();
    const aliasesJson = JSON.stringify(meta.aliases);
    const failureKeysJson = meta.failureKeys ? JSON.stringify(meta.failureKeys) : null;
    const metaJson = JSON.stringify(meta);
    db.prepare(`
      INSERT OR REPLACE INTO frames (
        canonical_id, aliases, kind, trust, storage, blob_path, external_path, snapshot_path,
        format, bytes, lines, sha256, created_at, created_ms, tool, slug, run_seq, preview,
        truncated, is_error, cmd_family, cwd, failure_keys, secret_redacted, turn, meta_json,
        input_text, input_hash, structured_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      meta.canonicalId,
      aliasesJson,
      meta.kind,
      meta.trust,
      meta.storage,
      meta.blobPath ?? null,
      meta.externalPath ?? null,
      meta.snapshotPath ?? null,
      meta.format,
      meta.bytes,
      meta.lines ?? 0,
      meta.sha256,
      meta.createdAt,
      createdMs,
      meta.tool ?? null,
      meta.slug ?? null,
      meta.runSeq ?? null,
      meta.preview,
      meta.truncated ? 1 : 0,
      meta.isError ? 1 : 0,
      meta.cmdFamily ?? null,
      meta.cwd ?? null,
      failureKeysJson,
      meta.secretRedacted ? 1 : 0,
      meta.turn ?? null,
      metaJson,
      extras?.inputText ?? null,
      extras?.inputHash ?? meta.inputHash ?? null,
      extras?.structuredJson ?? null,
    );

    // Index strictly non-tombstone, redacted content in FTS5
    db.prepare("DELETE FROM frames_fts WHERE frame_id = ?").run(meta.canonicalId);
    try { db.prepare("DELETE FROM frames_fts_porter WHERE frame_id = ?").run(meta.canonicalId); } catch {}
    try { db.prepare("DELETE FROM frames_fts_trigram WHERE frame_id = ?").run(meta.canonicalId); } catch {}
    if (meta.storage !== "tombstone" && typeof ftsContent === "string" && ftsContent.length > 0) {
      let safeContent = redactSecretsText(stripAcpTags(ftsContent));
      const safeBytes = Buffer.byteLength(safeContent, "utf8");
      if (safeBytes > MAX_FTS_CONTENT_BYTES) {
        const halfChars = Math.floor((MAX_FTS_CONTENT_BYTES - 128) / 2);
        safeContent = `${safeContent.slice(0, halfChars)}\n...[middle omitted]...\n${safeContent.slice(-halfChars)}`;
      }
      const toolCol = meta.tool ?? meta.kind;
      const aliasCol = meta.aliases.join(" ");
      db.prepare("INSERT INTO frames_fts (frame_id, tool, aliases, content) VALUES (?, ?, ?, ?)").run(
        meta.canonicalId,
        toolCol,
        aliasCol,
        safeContent,
      );
      try {
        db.prepare("INSERT INTO frames_fts_porter (frame_id, tool, aliases, content) VALUES (?, ?, ?, ?)").run(
          meta.canonicalId,
          toolCol,
          aliasCol,
          safeContent,
        );
      } catch {}
      if (safeBytes <= FRAMES_TRIGRAM_MAX_BYTES) {
        try {
          db.prepare("INSERT INTO frames_fts_trigram (frame_id, tool, aliases, content) VALUES (?, ?, ?, ?)").run(
            meta.canonicalId,
            toolCol,
            aliasCol,
            safeContent,
          );
        } catch {}
      }
    }

    // Auto-pin high-salience handles (ev_xxx spills, web:K fetches, sa:<slug>#N subagents)
    if (meta.storage !== "tombstone") {
      if (meta.kind === "evidence" && meta.canonicalId.startsWith("ev_")) {
        const desc = meta.label ? `${meta.canonicalId} (${meta.label})` : `${meta.canonicalId}: ${meta.preview.slice(0, 100)}`;
        this.insertPinInternal(db, "evidence", meta.canonicalId, desc, createdMs);
      } else if (meta.canonicalId.startsWith("web:")) {
        const desc = meta.label ? `${meta.canonicalId}: ${meta.label}` : `${meta.canonicalId}: ${meta.preview.slice(0, 100)}`;
        this.insertPinInternal(db, "web", meta.canonicalId, desc, createdMs);
      } else if (meta.kind === "subagent") {
        const desc = `${meta.canonicalId}: ${meta.preview.slice(0, 100)}`;
        this.insertPinInternal(db, "subagent", meta.canonicalId, desc, createdMs);
      }
    }

    this.enforceQuota();
  }

  private insertPinInternal(db: DatabaseSync, kind: string, frameId: string | null, rawSummary: string, createdAt = Date.now()): FramePin {
    const summary = redactSecretsText(stripAcpTags(String(rawSummary ?? "").replace(/\s+/g, " ").trim())).slice(0, 300);
    const cleanKind = String(kind || "note").trim().slice(0, 32) || "note";
    const existing = db.prepare(
      "SELECT id, kind, frame_id, summary, created_at FROM pins WHERE kind = ? AND COALESCE(frame_id, '') = COALESCE(?, '') AND summary = ? LIMIT 1",
    ).get(cleanKind, frameId, summary) as { id: number; kind: string; frame_id: string | null; summary: string; created_at: number } | undefined;
    if (existing) {
      return {
        id: Number(existing.id),
        kind: existing.kind,
        ...(existing.frame_id ? { frameId: existing.frame_id } : {}),
        summary: existing.summary,
        createdAt: Number(existing.created_at),
        source: "self",
      };
    }
    const info = db.prepare("INSERT INTO pins (kind, frame_id, summary, created_at) VALUES (?, ?, ?, ?)").run(
      cleanKind,
      frameId,
      summary,
      createdAt,
    );
    return {
      id: Number(info.lastInsertRowid),
      kind: cleanKind,
      ...(frameId ? { frameId } : {}),
      summary,
      createdAt,
      source: "self",
    };
  }

  pin(
    summaryOrFrameId: string,
    opts?: { kind?: string; frameId?: string; summary?: string },
  ): { ok: true; pin: FramePin } {
    this.ensureHydrated();
    const db = this.ensureDb();
    const raw = String(summaryOrFrameId ?? "").trim();
    if (!raw && !opts?.summary) {
      throw new Error("frames.pin requires a non-empty summary or frame handle");
    }
    let frameId: string | null = opts?.frameId ? String(opts.frameId).trim() : null;
    let summary = typeof opts?.summary === "string" && opts.summary.trim() ? opts.summary.trim() : raw;
    let kind = typeof opts?.kind === "string" && opts.kind.trim() ? opts.kind.trim() : "note";

    if (!frameId && parseFrameHandle(raw)) {
      const resolved = this.resolve(raw);
      if (resolved) {
        if (resolved.storage === "tombstone") {
          throw new Error(`Refused to pin secret tombstone frame: ${resolved.canonicalId}`);
        }
        frameId = resolved.canonicalId;
        if (!opts?.summary) {
          summary = `${resolved.canonicalId} (${resolved.tool ?? resolved.kind}): ${resolved.preview.slice(0, 120)}`;
        }
        if (!opts?.kind) {
          kind = resolved.kind === "subagent" ? "subagent" : resolved.canonicalId.startsWith("web:") ? "web" : "evidence";
        }
      }
    }
    const created = this.insertPinInternal(db, kind, frameId, summary, Date.now());
    return { ok: true, pin: created };
  }

  pins(opts: { limit?: number; scope?: "session" | "tree"; kind?: string } = {}): { ok: true; pins: FramePin[] } {
    this.ensureHydrated();
    const limit = Math.max(1, Math.min(100, Math.floor(Number(opts.limit) || 20)));
    const scope = opts.scope === "session" ? "session" : "tree";
    const kindFilter = typeof opts.kind === "string" && opts.kind.trim() ? opts.kind.trim() : undefined;
    const out: FramePin[] = [];

    const readFromDb = (db: DatabaseSync, source: "self" | "parent") => {
      try {
        const rows = kindFilter
          ? db.prepare("SELECT id, kind, frame_id, summary, created_at FROM pins WHERE kind = ? ORDER BY created_at DESC, id DESC LIMIT ?").all(kindFilter, limit)
          : db.prepare("SELECT id, kind, frame_id, summary, created_at FROM pins ORDER BY created_at DESC, id DESC LIMIT ?").all(limit);
        for (const r of rows as Array<{ id: number; kind: string; frame_id: string | null; summary: string; created_at: number }>) {
          out.push({
            id: Number(r.id),
            kind: r.kind,
            ...(r.frame_id ? { frameId: source === "parent" && !r.frame_id.startsWith("ev_") ? `parent:${r.frame_id}` : r.frame_id } : {}),
            summary: redactSecretsText(r.summary),
            createdAt: Number(r.created_at),
            source,
          });
        }
      } catch {}
    };

    if (existsSync(this.dbPath) || this.db) {
      readFromDb(this.ensureDb(), "self");
    }
    if (scope === "tree" && out.length < limit) {
      for (const anc of this.getAncestors()) {
        readFromDb(anc.db, "parent");
        if (out.length >= limit) break;
      }
    }
    return { ok: true, pins: out.slice(0, limit) };
  }

  computeCommandFamilyDelta(
    cmdFamily: string,
    cwd: string,
    currentFrameId: string,
    currentFailureKeys: string[],
  ): CommandFamilyDelta | undefined {
    if (!cmdFamily || !cwd) return undefined;
    try {
      const db = this.ensureDb();
      const rowsDesc = db.prepare(`
        SELECT canonical_id, failure_keys, is_error
        FROM frames
        WHERE cmd_family = ? AND cwd = ? AND canonical_id != ?
        ORDER BY created_ms DESC, rowid DESC
        LIMIT 20
      `).all(cmdFamily, cwd, currentFrameId) as Array<{ canonical_id: string; failure_keys: string | null; is_error: number }>;
      if (rowsDesc.length === 0) return undefined;
      const rows = rowsDesc.reverse();

      const priorRuns = rows.map((r) => {
        let keys: string[] = [];
        try {
          const parsed = r.failure_keys ? JSON.parse(r.failure_keys) : [];
          if (Array.isArray(parsed)) keys = parsed.map(String);
        } catch {}
        return { id: r.canonical_id, keys, isError: Boolean(r.is_error) };
      });
      const prev = priorRuns[priorRuns.length - 1]!;
      const prevSet = new Set(prev.keys);
      const currSet = new Set(currentFailureKeys);

      const resolved = prev.keys.filter((k) => !currSet.has(k));
      const newFailures = currentFailureKeys.filter((k) => !prevSet.has(k));
      const persistentKeys = currentFailureKeys.filter((k) => prevSet.has(k));
      const totalRuns = priorRuns.length + 1;
      const persistent = persistentKeys.map((key) => {
        let failCount = 1; // current run
        for (const run of priorRuns) {
          if (run.keys.includes(key)) failCount++;
        }
        return { key, failCount, totalRuns };
      });

      const header = formatCommandFamilyDeltaHeader({
        prevFrameId: prev.id,
        cmdFamily,
        resolved,
        newFailures,
        persistent,
      });
      return { prevFrameId: prev.id, cmdFamily, cwd, resolved, newFailures, persistent, header };
    } catch {
      return undefined;
    }
  }

  private enforceQuota(): void {
    let totalBytes = 0;
    const blobs: Array<{ meta: FrameMeta; diskPath: string; diskBytes: number }> = [];
    for (const meta of this.byId.values()) {
      const diskPath = meta.blobPath ?? meta.snapshotPath;
      if (diskPath && existsSync(diskPath)) {
        let diskBytes = meta.bytes;
        try { diskBytes = statSync(diskPath).size; } catch {}
        totalBytes += diskBytes;
        blobs.push({ meta, diskPath, diskBytes });
      }
    }
    if (totalBytes <= this.quotaBytes) return;
    const now = Date.now();
    // Evict oldest large (>10 MB) tool/evidence blobs first; protect prompt:* and sa:* newer than 7d.
    const candidates = blobs
      .filter(({ meta: m }) => {
        const age = now - Date.parse(m.createdAt || "1970-01-01");
        if ((m.kind === "prompt" || m.kind === "subagent") && age < SEVEN_DAYS_MS) return false;
        return true;
      })
      .sort((a, b) => {
        const aLarge = a.diskBytes > 10 * 1024 * 1024 ? 0 : 1;
        const bLarge = b.diskBytes > 10 * 1024 * 1024 ? 0 : 1;
        if (aLarge !== bLarge) return aLarge - bLarge;
        return Date.parse(a.meta.createdAt || "0") - Date.parse(b.meta.createdAt || "0");
      });
    const db = this.db;
    for (const { meta: victim, diskPath, diskBytes } of candidates) {
      if (totalBytes <= this.quotaBytes) break;
      try { rmSync(diskPath, { force: true }); } catch {}
      totalBytes -= diskBytes;
      this.byId.delete(victim.canonicalId);
      if (victim.id) this.items.delete(victim.id);
      if (db) {
        try {
          db.prepare("DELETE FROM frames WHERE canonical_id = ?").run(victim.canonicalId);
          db.prepare("DELETE FROM frames_fts WHERE frame_id = ?").run(victim.canonicalId);
          try { db.prepare("DELETE FROM frames_fts_porter WHERE frame_id = ?").run(victim.canonicalId); } catch {}
          try { db.prepare("DELETE FROM frames_fts_trigram WHERE frame_id = ?").run(victim.canonicalId); } catch {}
        } catch {}
      }
    }
  }

  record(
    inputOrHandle:
      | string
      | {
          kind: FrameKind;
          trust: FrameTrust;
          payload?: unknown;
          externalPath?: string;
          sourceWorkspacePath?: string;
          tool?: string;
          name?: string;
          explicitId?: string;
          aliases?: string[];
          label?: string;
          complete?: boolean;
          fileHashes?: Record<string, string>;
          receipt?: HostReceipt;
          isError?: boolean;
          cmdFamily?: string;
          cwd?: string;
          failureKeys?: string[];
          turn?: number;
          inputText?: string;
          inputHash?: string;
          structuredJson?: unknown;
          credentialFile?: boolean;
        },
    legacyOpts?: { tool?: string; text?: string; payload?: unknown; trust?: FrameTrust },
  ): FrameMeta {
    const input = typeof inputOrHandle === "string"
      ? {
          kind: "tool" as FrameKind,
          trust: legacyOpts?.trust ?? ("tool" as FrameTrust),
          tool: legacyOpts?.tool,
          aliases: [inputOrHandle],
          payload: legacyOpts?.payload ?? legacyOpts?.text ?? "",
        }
      : inputOrHandle;

    this.ensureHydrated();
    this.ensureDir();

    let canonicalId: string;
    let aliases: string[] = [];
    let slug: string | undefined;
    let runSeq: number | undefined;

    if (input.kind === "prompt") {
      runSeq = ++this.promptSeq;
      canonicalId = `prompt:${runSeq}`;
      aliases = ["prompt:last"];
    } else if (input.kind === "subagent") {
      slug = slugifyAgentName(input.name ?? "agent");
      runSeq = (this.slugCounts.get(slug) ?? 0) + 1;
      canonicalId = `sa:${slug}#${runSeq}`;
      aliases = [`sa:${slug}`, "sa:last"];
    } else if (input.kind === "evidence") {
      const stripped = typeof input.explicitId === "string" ? input.explicitId.trim().replace(/^@/, "") : "";
      const candidate = stripped ? (stripped.startsWith("ev_") ? stripped : `ev_${stripped}`) : "";
      canonicalId = /^ev_[A-Za-z0-9_-]{1,64}$/.test(candidate)
        ? candidate
        : `ev_${randomUUID().slice(0, 8)}`;
    } else {
      const exp = typeof input.explicitId === "string" ? input.explicitId.trim().replace(/^@/, "") : "";
      if (exp === "web:next") {
        runSeq = ++this.webSeq;
        canonicalId = `web:${runSeq}`;
        aliases = ["web:last", ...(input.tool ? [`last:${input.tool}`] : [])];
      } else if (exp === "sh:next") {
        runSeq = ++this.shSeq;
        canonicalId = `sh:${runSeq}`;
        aliases = ["sh:last", ...(input.tool ? [`last:${input.tool}`] : [])];
      } else if (exp === "draft:next") {
        runSeq = ++this.draftSeq;
        canonicalId = `draft:call_${runSeq}`;
        aliases = ["draft:last"];
      } else if (/^(?:cm:[A-Za-z0-9._-]{1,64}|sh:[A-Za-z0-9._-]{1,64}|draft:[A-Za-z0-9._-]{1,64}|web:\d+|probe:[A-Za-z0-9._-]{1,64})$/.test(exp)) {
        canonicalId = exp;
        if (exp.startsWith("web:")) {
          const n = Number(exp.slice(4));
          if (Number.isFinite(n) && n > 0) this.webSeq = Math.max(this.webSeq, n);
          aliases = ["web:last"];
        } else if (exp.startsWith("cm:")) {
          aliases = ["cm:last"];
        } else if (exp.startsWith("sh:")) {
          const n = Number(exp.slice(3).replace(/^sh-/, ""));
          if (Number.isFinite(n) && n > 0) this.shSeq = Math.max(this.shSeq, n);
          aliases = ["sh:last"];
        } else if (exp.startsWith("draft:")) {
          const n = Number(exp.slice(6).replace(/^call_/, ""));
          if (Number.isFinite(n) && n > 0) this.draftSeq = Math.max(this.draftSeq, n);
          aliases = ["draft:last"];
        } else if (exp.startsWith("probe:")) {
          aliases = ["probe:last"];
        }
        if (input.tool) aliases.push(`last:${input.tool}`);
      } else {
        runSeq = ++this.toolSeq;
        canonicalId = `tool:${runSeq}`;
        if (input.tool) aliases = [`last:${input.tool}`];
      }
    }
    if (Array.isArray(input.aliases)) {
      for (const a of input.aliases) {
        const clean = String(a ?? "").trim();
        if (clean && clean !== canonicalId && !aliases.includes(clean)) aliases.push(clean);
      }
    }

    // Refuse/tombstone secret workspace paths — NEVER persist, snapshot, or index in FTS5!
    if (
      (input.sourceWorkspacePath && isSecretWorkspacePath(input.sourceWorkspacePath))
      || (input.externalPath && isSecretWorkspacePath(input.externalPath))
    ) {
      const meta: FrameMeta = {
        canonicalId,
        aliases,
        kind: input.kind,
        trust: input.trust,
        storage: "tombstone",
        format: "text",
        bytes: 0,
        lines: 0,
        sha256: "",
        createdAt: new Date().toISOString(),
        tool: input.tool,
        slug,
        runSeq,
        preview: "[REDACTED: secret workspace path]",
        secretRedacted: true,
        ...(input.isError ? { isError: true } : {}),
        ...(input.kind === "evidence" ? { id: canonicalId } : {}),
      };
      this.commitMeta(meta, undefined);
      return meta;
    }

    // External path (bash/jobs $TMPDIR logs snapshotted durably into blobs/, non-tmp paths like .cache/web kept zero-copy + indexed in FTS5)
    const rawLabel = input.label ? stripAcpTags(String(input.label)) : undefined;
    const safeLabel = rawLabel ? redactSecretsText(rawLabel) : undefined;
    const labelRedacted = Boolean(rawLabel && safeLabel !== rawLabel);
    const safeFileBaseForExtras = canonicalId.replace(/[^A-Za-z0-9_-]/g, "_");
    let preparedInputText: string | null = null;
    let preparedInputHash: string | undefined = typeof input.inputHash === "string" && input.inputHash.trim()
      ? input.inputHash.trim().toUpperCase()
      : undefined;
    let preparedInputBlobPath: string | undefined;
    if (typeof input.inputText === "string" && input.inputText.length > 0) {
      const cleanIn = redactSecretsText(stripAcpTags(input.inputText));
      if (!preparedInputHash) {
        preparedInputHash = createHash("sha256").update(cleanIn, "utf8").digest("hex").slice(0, 8).toUpperCase();
      }
      if (Buffer.byteLength(cleanIn, "utf8") <= MAX_INLINE_INPUT_BYTES) {
        preparedInputText = cleanIn;
      } else {
        preparedInputBlobPath = this.atomicWriteFile(`${safeFileBaseForExtras}.in.txt`, cleanIn, true);
        preparedInputText = `${cleanIn.slice(0, 4096)}\n…[input stored in blob]`;
      }
    }
    let preparedStructuredJson: string | null = null;
    let preparedStructuredBlobPath: string | undefined;
    if (input.structuredJson !== undefined) {
      try {
        const redactedStruct = redactSecretsValue(input.structuredJson);
        const serialized = stripAcpTags(JSON.stringify(redactedStruct));
        if (typeof serialized === "string" && serialized.length > 0) {
          if (Buffer.byteLength(serialized, "utf8") <= MAX_INLINE_STRUCTURED_BYTES) {
            preparedStructuredJson = serialized;
          } else {
            preparedStructuredBlobPath = this.atomicWriteFile(`${safeFileBaseForExtras}.struct.json`, serialized, true);
          }
        }
      } catch {}
    }
    const hasStructuredJson = Boolean(preparedStructuredJson || preparedStructuredBlobPath);
    const commitExtras = {
      inputText: preparedInputText,
      inputHash: preparedInputHash ?? null,
      structuredJson: preparedStructuredJson,
    };
    const extraMetaFields = {
      ...(preparedInputHash ? { inputHash: preparedInputHash } : {}),
      ...(preparedInputBlobPath ? { inputBlobPath: preparedInputBlobPath } : {}),
      ...(preparedStructuredBlobPath ? { structuredBlobPath: preparedStructuredBlobPath } : {}),
      ...(hasStructuredJson ? { hasStructuredJson: true } : {}),
    };
    const extSize = input.externalPath && existsSync(input.externalPath) ? statSync(input.externalPath).size : -1;
    if (input.externalPath && extSize >= 0 && (extSize > 0 || !input.payload)) {
      const origBytes = extSize;
      const ephemeral = isEphemeralTmpPath(input.externalPath, input.cwd ?? this.initialCwd ?? process.cwd());
      const bounded = readBoundedTextFromFile(input.externalPath, MAX_DIRECT_READ_BYTES, {
        credentialFile: Boolean(input.credentialFile),
      });
      const safeFileBase = canonicalId.replace(/[^A-Za-z0-9_-]/g, "_");

      if ((ephemeral || input.credentialFile) && origBytes <= MAX_DIRECT_READ_BYTES) {
        // Full durable snapshot in blobs/ (0o600) — zero dangling $TMPDIR pointer!
        const snapshotPath = this.atomicWriteFile(`${safeFileBase}.log`, bounded.text, true);
        const sha256 = createHash("sha256").update(bounded.text).digest("hex").slice(0, 16);
        const meta: FrameMeta = {
          canonicalId,
          aliases,
          kind: input.kind,
          trust: input.trust,
          storage: "blob",
          blobPath: snapshotPath,
          snapshotPath,
          path: snapshotPath,
          format: "text",
          bytes: bounded.bytes,
          lines: bounded.lines,
          tokens: Math.ceil(bounded.bytes / 4),
          complete: true,
          sha256,
          createdAt: new Date().toISOString(),
          tool: input.tool,
          slug,
          runSeq,
          preview: bounded.text.replace(/\s+/g, " ").slice(0, 120) || `[snapshot ${formatEvidenceSize(bounded.bytes)}]`,
          ...((bounded.secretRedacted || labelRedacted) ? { secretRedacted: true } : {}),
          ...(input.isError ? { isError: true } : {}),
          ...(input.cmdFamily ? { cmdFamily: input.cmdFamily } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.failureKeys ? { failureKeys: input.failureKeys } : {}),
          ...(input.turn !== undefined ? { turn: input.turn } : {}),
          ...(safeLabel ? { label: safeLabel } : {}),
          ...(input.fileHashes ? { fileHashes: input.fileHashes } : {}),
          ...(input.receipt ? { receipt: input.receipt } : {}),
          ...(input.kind === "evidence" ? { id: canonicalId } : {}),
          ...extraMetaFields,
        };
        this.commitMeta(meta, bounded.text, commitExtras);
        return meta;
      }

      // >4 MB ephemeral log: write bounded 2MB head + 2MB tail snapshot into blobs/ as fallback when $TMPDIR is cleaned,
      // while keeping storage="external_path" (blobPath=undefined) so live streaming on >4 MB logs stays zero-copy!
      let snapshotPath: string | undefined;
      if (ephemeral) {
        snapshotPath = this.atomicWriteFile(`${safeFileBase}.log`, bounded.text, true);
      }
      const meta: FrameMeta = {
        canonicalId,
        aliases,
        kind: input.kind,
        trust: input.trust,
        storage: "external_path",
        externalPath: input.externalPath,
        ...(snapshotPath ? { snapshotPath } : {}),
        path: input.externalPath,
        format: "text",
        bytes: origBytes,
        lines: bounded.totalLines ?? bounded.lines,
        ...(bounded.totalLines !== undefined ? { totalLines: bounded.totalLines } : {}),
        ...(bounded.headEndLine !== undefined ? { headEndLine: bounded.headEndLine } : {}),
        ...(bounded.tailStartLine !== undefined ? { tailStartLine: bounded.tailStartLine } : {}),
        ...(bounded.truncated ? { truncated: true } : {}),
        tokens: Math.ceil(origBytes / 4),
        complete: true,
        sha256: "",
        createdAt: new Date().toISOString(),
        tool: input.tool,
        slug,
        runSeq,
        preview: `[external ${formatEvidenceSize(origBytes)}: ${input.externalPath}]`,
        ...((bounded.secretRedacted || labelRedacted) ? { secretRedacted: true } : {}),
        ...(input.isError ? { isError: true } : {}),
        ...(input.cmdFamily ? { cmdFamily: input.cmdFamily } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.failureKeys ? { failureKeys: input.failureKeys } : {}),
        ...(input.turn !== undefined ? { turn: input.turn } : {}),
        ...(safeLabel ? { label: safeLabel } : {}),
        ...(input.fileHashes ? { fileHashes: input.fileHashes } : {}),
        ...(input.receipt ? { receipt: input.receipt } : {}),
        ...(input.kind === "evidence" ? { id: canonicalId } : {}),
        ...extraMetaFields,
      };
      this.commitMeta(meta, bounded.text, commitExtras);
      return meta;
    }

    const isString = typeof input.payload === "string";
    const preRedactedStr = isString ? stripAcpTags(input.payload as string) : undefined;
    const redacted = isString
      ? redactSecretsText(preRedactedStr!, { credentialFile: Boolean(input.credentialFile) })
      : redactSecretsValue(input.payload);
    let raw = isString ? (redacted as string) : stripAcpTags(JSON.stringify(redacted, null, 2));
    if (typeof raw !== "string") raw = String(raw ?? "");
    const secretRedacted = isString ? (redacted !== preRedactedStr) : false;
    let truncated = false;
    if (Buffer.byteLength(raw, "utf8") > MAX_BLOB_BYTES) {
      let cut = raw.slice(0, MAX_BLOB_BYTES);
      while (Buffer.byteLength(cut, "utf8") > MAX_BLOB_BYTES) {
        cut = cut.slice(0, Math.floor(cut.length * 0.9));
      }
      raw = `${cut}\n…[frame blob capped at 16MB]`;
      truncated = true;
    }

    const bytes = Buffer.byteLength(raw, "utf8");
    const lines = raw ? raw.split(/\r?\n/).length : 0;
    const sha256 = createHash("sha256").update(raw).digest("hex").slice(0, 16);
    const isPlainObj = !isString && redacted && typeof redacted === "object" && !Array.isArray(redacted);
    const keys = isPlainObj ? Object.keys(redacted as Record<string, unknown>).slice(0, 30) : undefined;
    let _keyBytes: Record<string, number> | undefined;
    let _keyCounts: Record<string, string> | undefined;
    if (isPlainObj) {
      const rec = redacted as Record<string, unknown>;
      const pairs = Object.keys(rec).map((k) => [k, safeJsonLength(rec[k])] as const);
      pairs.sort((a, b) => b[1] - a[1]);
      if (pairs.length > 0) {
        const top = pairs.slice(0, 30);
        _keyBytes = Object.fromEntries(top);
        const countEntries: Array<[string, string]> = [];
        for (const [k] of top) {
          const val = rec[k];
          if (Array.isArray(val)) {
            countEntries.push([k, `${val.length} ${val.length === 1 ? "item" : "items"}`]);
          } else if (val && typeof val === "object") {
            const n = Object.keys(val as Record<string, unknown>).length;
            countEntries.push([k, `${n} ${n === 1 ? "key" : "keys"}`]);
          }
        }
        if (countEntries.length > 0) _keyCounts = Object.fromEntries(countEntries);
      }
    }
    const length = Array.isArray(redacted) ? redacted.length : undefined;

    let filename: string;
    if (input.kind === "subagent" && slug && runSeq !== undefined) {
      filename = `sa-${slug}-${runSeq}.md`;
    } else if (input.kind === "evidence") {
      filename = `${canonicalId}.${isString || truncated ? "txt" : "json"}`;
    } else {
      filename = `${canonicalId.replace(/[^A-Za-z0-9_-]/g, "_")}.${isString || truncated ? "txt" : "json"}`;
    }

    const blobPath = this.atomicWriteFile(filename, raw, false);
    if (input.kind === "subagent" && slug) {
      try {
        this.atomicWriteFile(`sa-${slug}.md`, raw, false);
      } catch {}
    }
    const sectionIndex = input.kind === "subagent" ? parseMarkdownSectionAndTableIndex(raw) : undefined;
    const meta: FrameMeta = {
      canonicalId,
      aliases,
      kind: input.kind,
      trust: input.trust,
      storage: "blob",
      blobPath,
      path: blobPath,
      format: isString || truncated ? "text" : "json",
      bytes,
      lines,
      tokens: Math.ceil(bytes / 4),
      complete: (input.complete ?? !hasNestedIncomplete(redacted)) && !truncated,
      sha256,
      createdAt: new Date().toISOString(),
      tool: input.tool,
      slug,
      runSeq,
      preview: raw.replace(/\s+/g, " ").slice(0, 120),
      ...(truncated ? { truncated: true } : {}),
      ...((secretRedacted || labelRedacted) ? { secretRedacted: true } : {}),
      ...(input.isError ? { isError: true } : {}),
      ...(input.cmdFamily ? { cmdFamily: input.cmdFamily } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.failureKeys ? { failureKeys: input.failureKeys } : {}),
      ...(input.turn !== undefined ? { turn: input.turn } : {}),
      ...(safeLabel ? { label: safeLabel } : {}),
      ...(keys ? { keys } : {}),
      ...(_keyBytes ? { _keyBytes } : {}),
      ...(_keyCounts ? { _keyCounts } : {}),
      ...(length !== undefined ? { length } : {}),
      ...(input.fileHashes ? { fileHashes: input.fileHashes } : {}),
      ...(input.receipt ? { receipt: input.receipt } : {}),
      ...(sectionIndex ? { sectionIndex } : {}),
      ...(input.kind === "evidence" ? { id: canonicalId } : {}),
      ...extraMetaFields,
    };
    this.commitMeta(meta, raw, commitExtras);
    return meta;
  }

  put(value: unknown, options: { label?: string; complete?: boolean } = {}): EvidenceMeta {
    const frame = this.record({
      kind: "evidence",
      trust: "tool",
      payload: value,
      label: options.label,
      complete: options.complete,
    });
    const meta: EvidenceMeta = {
      id: frame.canonicalId,
      path: frame.blobPath ?? frame.path ?? join(this.dir, `${frame.canonicalId}.json`),
      kind: frame.format === "text" ? "text" : "json",
      bytes: frame.bytes,
      tokens: frame.tokens ?? Math.ceil(frame.bytes / 4),
      complete: frame.complete ?? !frame.truncated,
      createdAt: frame.createdAt,
      ...(frame.label ? { label: frame.label } : {}),
      ...(frame.keys ? { keys: frame.keys } : {}),
      ...(frame._keyBytes ? { _keyBytes: frame._keyBytes } : {}),
      ...(frame._keyCounts ? { _keyCounts: frame._keyCounts } : {}),
      ...(frame.length !== undefined ? { length: frame.length } : {}),
    };
    this.items.set(meta.id, meta);
    return meta;
  }

  private resolveInAncestorDb(anc: AncestorHandle, handleKey: string): FrameMeta | undefined {
    try {
      const direct = anc.db.prepare("SELECT meta_json FROM frames WHERE canonical_id = ? LIMIT 1").get(handleKey) as { meta_json?: string } | undefined;
      if (direct?.meta_json) return JSON.parse(direct.meta_json) as FrameMeta;
      // Match alias (latest matching frame wins)
      const rows = anc.db.prepare("SELECT meta_json, aliases FROM frames ORDER BY created_ms DESC, rowid DESC LIMIT 500").all() as Array<{ meta_json: string; aliases: string }>;
      for (const row of rows) {
        try {
          const aliases = JSON.parse(row.aliases) as string[];
          if (Array.isArray(aliases) && aliases.includes(handleKey)) {
            return JSON.parse(row.meta_json) as FrameMeta;
          }
        } catch {}
      }
    } catch {}
    return undefined;
  }

  private resolveWithSource(rawHandle: string): ResolvedFrameEntry | undefined {
    this.ensureHydrated();
    const parsed = parseFrameHandle(rawHandle);
    const rawKey = parsed ? parsed.handle : String(rawHandle || "").trim().replace(/^@/, "");
    if (!rawKey) return undefined;

    const explicitParent = rawKey.startsWith("parent:");
    const key = explicitParent ? rawKey.slice("parent:".length) : rawKey;
    if (!key) return undefined;

    if (!explicitParent) {
      const id = this.byId.has(key) ? key : this.aliasToId.get(key);
      if (id) {
        const meta = this.byId.get(id);
        if (meta) return { meta, dir: this.dir, source: "self", depth: 0 };
      }
      // Direct SQLite check in case another handle wrote to same session DB
      if (existsSync(this.dbPath)) {
        try {
          const db = this.ensureDb();
          const row = db.prepare("SELECT meta_json FROM frames WHERE canonical_id = ? LIMIT 1").get(key) as { meta_json?: string } | undefined;
          if (row?.meta_json) {
            const meta = JSON.parse(row.meta_json) as FrameMeta;
            this.indexInMemory(meta);
            return { meta, dir: this.dir, source: "self", depth: 0 };
          }
        } catch {}
      }
      // Legacy ev_ file fallback in own dir
      if (/^ev_[a-zA-Z0-9_-]+$/.test(key)) {
        const jsonPath = join(this.dir, `${key}.json`);
        const txtPath = join(this.dir, `${key}.txt`);
        const file = existsSync(jsonPath) ? jsonPath : existsSync(txtPath) ? txtPath : undefined;
        if (file) {
          const st = statSync(file);
          const meta: FrameMeta = {
            canonicalId: key,
            id: key,
            aliases: [],
            kind: "evidence",
            trust: "tool",
            storage: "blob",
            blobPath: file,
            path: file,
            format: file.endsWith(".json") ? "json" : "text",
            bytes: st.size,
            sha256: "",
            createdAt: st.mtime.toISOString(),
            preview: `[${key}]`,
          };
          this.indexInMemory(meta);
          return { meta, dir: this.dir, source: "self", depth: 0 };
        }
      }
    }

    // Parent tree fallback: STRICTLY for explicit `parent:*` and globally unique `ev_*` IDs (never unprefixed `tool:1`/`prompt:1`/`cm:1`/`web:1`)
    const allowTreeFallback = explicitParent || key.startsWith("ev_");
    if (allowTreeFallback) {
      for (const anc of this.getAncestors()) {
        const meta = this.resolveInAncestorDb(anc, key);
        if (meta) {
          return { meta, dir: anc.dir, source: "parent", depth: anc.depth, db: anc.db };
        }
      }
    }
    return undefined;
  }

  resolve(rawHandle: string): FrameMeta | undefined {
    return this.resolveWithSource(rawHandle)?.meta;
  }

  private resolveSourceFile(meta: FrameMeta): string | undefined {
    if (meta.storage === "tombstone") return undefined;
    if (meta.blobPath && existsSync(meta.blobPath)) return meta.blobPath;
    if (meta.externalPath && existsSync(meta.externalPath)) return meta.externalPath;
    if (meta.snapshotPath && existsSync(meta.snapshotPath)) return meta.snapshotPath;
    return undefined;
  }

  private readSmallFrameData(meta: FrameMeta): { isJson: boolean; data: unknown; rawText: string } {
    if (meta.storage === "tombstone") {
      return { isJson: false, data: "[REDACTED: secret workspace path]", rawText: "[REDACTED: secret workspace path]" };
    }
    const src = this.resolveSourceFile(meta);
    if (!src) throw new Error(`Frame backing file missing for ${meta.canonicalId}`);
    const st = statSync(src);
    if (st.size > MAX_DIRECT_READ_BYTES) {
      throw new Error(
        `Frame ${meta.canonicalId} is ${formatEvidenceSize(st.size)} (>4MB); use spill.slice("${meta.canonicalId}", start, end) or spill.search("${meta.canonicalId}", pattern) for streaming access`,
      );
    }
    const raw = readFileSync(src, "utf8");
    if (meta.format === "json") {
      try {
        const parsed = JSON.parse(raw);
        if (
          parsed
          && typeof parsed === "object"
          && !Array.isArray(parsed)
          && parsed.id === meta.canonicalId
          && "data" in parsed
          && "createdAt" in parsed
          && "bytes" in parsed
        ) {
          const data = redactSecretsValue(parsed.data);
          return { isJson: true, data, rawText: typeof data === "string" ? data : JSON.stringify(data, null, 2) };
        }
        const data = redactSecretsValue(parsed);
        return { isJson: true, data, rawText: typeof data === "string" ? data : JSON.stringify(data, null, 2) };
      } catch {}
    }
    const redacted = redactSecretsText(raw);
    return { isJson: false, data: redacted, rawText: redacted };
  }

  private attachTruncatedSpillPrimitiveGuard(envelope: Record<string, unknown>): Record<string, unknown> {
    Object.defineProperty(envelope, Symbol.toPrimitive, {
      value() {
        const fieldPart = typeof envelope.field === "string" && envelope.field
          ? `'${envelope.field}'`
          : `'${String(envelope.id ?? "ev")}'`;
        const kindWord = envelope.isString ? "string" : "value";
        const sizeLabel = formatEvidenceSize(Number(envelope.totalBytes ?? 0));
        const sliceArg = typeof envelope.field === "string" && envelope.field && envelope.isString
          ? `, '${envelope.field}'`
          : "";
        throw new Error(
          `Spilled ${kindWord} ${fieldPart} is ${sizeLabel} — use spill.slice('${String(envelope.id ?? "")}'${sliceArg}, 1, 80) or spill.search('${String(envelope.id ?? "")}', pat) instead of String(spill.get(...))`,
        );
      },
      enumerable: false,
      configurable: true,
    });
    return envelope;
  }

  get(
    id: string,
    pathExprOrOpts?: string | { raw?: boolean; maxBytes?: number },
    maybeOpts?: { raw?: boolean; maxBytes?: number },
  ): {
    ok: true; id: string; source?: "self" | "parent"; path?: string; value: unknown; truncated?: boolean; totalBytes?: number; hint?: string;
  } {
    const pathExpr = typeof pathExprOrOpts === "string" ? pathExprOrOpts : undefined;
    const opts = typeof pathExprOrOpts === "object" && pathExprOrOpts !== null
      ? pathExprOrOpts
      : (maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {});
    const effectiveMaxBytes = opts.raw === true
      ? MAX_DIRECT_READ_BYTES
      : (typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
        ? Math.min(MAX_DIRECT_READ_BYTES, Math.floor(opts.maxBytes))
        : MAX_SPILL_GET_BYTES);
    const parsedHandle = parseFrameHandle(id);
    const resolved = this.resolveWithSource(parsedHandle?.handle ?? id);
    if (!resolved) throw new Error(`Unknown evidence/frame id: ${String(id)}`);
    const { meta, source } = resolved;
    if (meta.storage === "tombstone") {
      return { ok: true, id: meta.canonicalId, ...(source === "parent" ? { source } : {}), ...(pathExpr ? { path: pathExpr } : {}), value: "[REDACTED: secret workspace path]" };
    }
    const src = this.resolveSourceFile(meta);
    if (!src) throw new Error(`Frame backing file missing: ${meta.canonicalId}`);
    const st = statSync(src);
    if (st.size > MAX_DIRECT_READ_BYTES) {
      let headText = "";
      const fd = openSync(src, "r");
      try {
        const buf = Buffer.alloc(Math.min(MAX_SPILL_GET_BYTES, st.size));
        const n = readSync(fd, buf, 0, buf.length, 0);
        headText = redactSecretsText(buf.subarray(0, n).toString("utf8"));
      } finally {
        closeSync(fd);
      }
      const largeEnvelope = this.attachTruncatedSpillPrimitiveGuard({
        __jeitoSpillTruncated: true,
        truncated: true,
        id: meta.canonicalId,
        ...(pathExpr ? { field: pathExpr } : {}),
        isString: true,
        totalBytes: st.size,
        preview: headText.slice(0, 12_000),
        hint: `Use spill.slice("${meta.canonicalId}", 1, 120) or spill.search("${meta.canonicalId}", pattern)`,
      });
      return {
        ok: true,
        id: meta.canonicalId,
        ...(source === "parent" ? { source } : {}),
        ...(pathExpr ? { path: pathExpr } : {}),
        truncated: true,
        totalBytes: st.size,
        hint: `Frame is ${formatEvidenceSize(st.size)}; use spill.slice("${meta.canonicalId}", start, end) or spill.search("${meta.canonicalId}", pattern)`,
        value: largeEnvelope,
      };
    }

    const loaded = this.readSmallFrameData(meta);
    const rawVal = queryEvidencePath(loaded.data, pathExpr);
    const val = typeof rawVal === "string" ? redactSecretsText(rawVal) : redactSecretsValue(rawVal);
    const serializedBytes = typeof val === "string" ? Buffer.byteLength(val, "utf8") : safeJsonLength(val);
    if (serializedBytes > effectiveMaxBytes) {
      const isStr = typeof val === "string";
      const previewText = isStr
        ? val.slice(0, 12_000)
        : JSON.stringify(packValue(val, Math.floor(MAX_SPILL_GET_BYTES / 8)), null, 2);
      const sliceCall = isStr && pathExpr
        ? `spill.slice("${meta.canonicalId}", ${JSON.stringify(pathExpr)}, 1, 80) or spill.search("${meta.canonicalId}", pattern, { field: ${JSON.stringify(pathExpr)} })`
        : `spill.slice("${meta.canonicalId}", 1, 120) or spill.search("${meta.canonicalId}", pattern)`;
      const truncEnvelope = this.attachTruncatedSpillPrimitiveGuard({
        __jeitoSpillTruncated: true,
        truncated: true,
        id: meta.canonicalId,
        ...(pathExpr ? { field: pathExpr } : {}),
        isString: isStr,
        totalBytes: serializedBytes,
        ...(isStr ? { totalLines: val.split(/\r?\n/).length } : {}),
        preview: previewText,
        hint: `Use ${sliceCall} (or pass { raw: true } / { maxBytes })`,
      });
      return {
        ok: true,
        id: meta.canonicalId,
        ...(source === "parent" ? { source } : {}),
        ...(pathExpr ? { path: pathExpr } : {}),
        truncated: true,
        totalBytes: serializedBytes,
        hint: `Bounded to prevent double-spill (${formatEvidenceSize(serializedBytes)} total); use ${sliceCall}`,
        value: truncEnvelope,
      };
    }
    return { ok: true, id: meta.canonicalId, ...(source === "parent" ? { source } : {}), ...(pathExpr ? { path: pathExpr } : {}), value: val };
  }

  private resolveNamedSectionInFrame(
    loaded: { rawText: string; parsed?: unknown; format: "text" | "json" },
    sectionKey: string,
  ): { matchedKey: string; startLine: number; endLine: number; rawBody: string; bodyOnly: string } | undefined {
    const key = sectionKey.trim();
    if (!key) return undefined;
    const keyLower = key.toLowerCase();
    const { sections } = parseCodemodeTextSections(loaded.rawText);
    if (sections.length > 0) {
      const found = sections.find((s) => s.sectionKey === key || s.label === key || String(s.index) === key)
        ?? sections.find((s) => s.sectionKey?.toLowerCase() === keyLower)
        ?? sections.find((s) => {
          const sk = s.sectionKey?.toLowerCase() ?? "";
          return sk.endsWith(`/${keyLower}`) || sk.startsWith(`${keyLower}.`) || sk.includes(keyLower);
        });
      if (found) {
        const lines = found.text.split("\n");
        const bodyOnly = lines.length > 1 && CODEMODE_TEXT_SECTION_HEADER_RE.test(lines[0]!)
          ? lines.slice(1).join("\n")
          : found.text;
        return {
          matchedKey: found.sectionKey ?? found.label,
          startLine: found.startLine,
          endLine: found.endLine,
          rawBody: found.text,
          bodyOnly,
        };
      }
    }
    if (loaded.format === "json" && loaded.parsed && typeof loaded.parsed === "object" && !Array.isArray(loaded.parsed)) {
      const rec = loaded.parsed as Record<string, unknown>;
      const exact = Object.prototype.hasOwnProperty.call(rec, key)
        ? key
        : Object.keys(rec).find((k) => k.toLowerCase() === keyLower);
      if (exact !== undefined) {
        const val = rec[exact];
        const body = typeof val === "string" ? val : JSON.stringify(val, null, 2);
        const lineCount = body.split(/\r?\n/).length;
        return { matchedKey: exact, startLine: 1, endLine: lineCount, rawBody: body, bodyOnly: body };
      }
    }
    const md = extractMarkdownSection(loaded.rawText, key);
    if (md.found) {
      return { matchedKey: key, startLine: md.startLine, endLine: md.endLine, rawBody: md.text, bodyOnly: md.text };
    }
    return undefined;
  }

  /** Resolve raw (unnumbered, secret-redacted) text for frames.pipe selectors (`cm:4:2..118`, `prompt:last::spec#2`, `ev_xxx:orderContainer`, `probe:cart`). */
  resolveRawText(selector: string): { id: string; text: string; meta: FrameMeta } {
    const parsedHandle = parseFrameHandle(selector);
    const resolved = this.resolveWithSource(parsedHandle?.handle ?? selector);
    if (!resolved) throw new Error(`Unknown evidence/frame id: ${String(selector)}`);
    const { meta } = resolved;
    if (meta.storage === "tombstone") {
      throw new Error(`Refused to pipe secret tombstone frame: ${meta.canonicalId}`);
    }
    const src = this.resolveSourceFile(meta);
    if (!src) throw new Error(`Frame backing file missing: ${meta.canonicalId}`);
    const loaded = this.readSmallFrameData(meta);
    if (parsedHandle?.section) {
      const sec = extractMarkdownSection(loaded.rawText, parsedHandle.section);
      if (!sec.found) throw new Error(`Markdown section '${parsedHandle.section}' not found in ${meta.canonicalId}`);
      return { id: meta.canonicalId, text: redactSecretsText(sec.text), meta };
    }
    if (parsedHandle?.sectionKey) {
      const matched = this.resolveNamedSectionInFrame({ rawText: loaded.rawText, parsed: loaded.data, format: loaded.isJson ? "json" : "text" }, parsedHandle.sectionKey);
      if (!matched) throw new Error(`Section '${parsedHandle.sectionKey}' not found in ${meta.canonicalId}`);
      return { id: meta.canonicalId, text: redactSecretsText(matched.bodyOnly), meta };
    }
    if (parsedHandle?.lineRange) {
      const lines = splitLogicalLines(loaded.rawText);
      const start = Math.max(1, parsedHandle.lineRange.start);
      const end = Math.min(lines.length, Math.max(start, parsedHandle.lineRange.end));
      return { id: meta.canonicalId, text: redactSecretsText(lines.slice(start - 1, end).join("\n")), meta };
    }
    return { id: meta.canonicalId, text: redactSecretsText(loaded.rawText), meta };
  }

  /** Retrieve the exact stored input source/prompt (`input_text`) for a frame (`cm:3.in`, `sh:2.in`, `sa:scout.in`, `draft:last.in`). */
  getFrameInput(handle: string): { ok: true; id: string; text: string; hash?: string; meta: FrameMeta } | { ok: false; error: string } {
    const resolved = this.resolveWithSource(handle);
    if (!resolved) return { ok: false, error: `Unknown frame handle: ${handle}` };
    const { meta, db: ancDb } = resolved;
    if (meta.storage === "tombstone") {
      return { ok: false, error: `Refused to read secret tombstone frame: ${meta.canonicalId}` };
    }
    if (meta.inputBlobPath && existsSync(meta.inputBlobPath)) {
      try {
        const raw = readFileSync(meta.inputBlobPath, "utf8");
        return { ok: true, id: meta.canonicalId, text: redactSecretsText(raw), hash: meta.inputHash, meta };
      } catch {}
    }
    try {
      const db = ancDb ?? this.ensureDb();
      const row = db.prepare("SELECT input_text, input_hash FROM frames WHERE canonical_id = ? LIMIT 1").get(meta.canonicalId) as { input_text?: string | null; input_hash?: string | null } | undefined;
      if (typeof row?.input_text === "string") {
        return { ok: true, id: meta.canonicalId, text: redactSecretsText(row.input_text), hash: row.input_hash ?? meta.inputHash, meta };
      }
    } catch {}
    return { ok: false, error: `Frame ${meta.canonicalId} has no stored input_text` };
  }

  /** Retrieve the stored structured JSON payload (`structured_json` or parsed JSON blob) for a frame (`cm:last.json`, `draft:last`). */
  getFrameStructured(handle: string): { ok: true; id: string; value: unknown; meta: FrameMeta } | { ok: false; error: string } {
    const resolved = this.resolveWithSource(handle);
    if (!resolved) return { ok: false, error: `Unknown frame handle: ${handle}` };
    const { meta, db: ancDb } = resolved;
    if (meta.storage === "tombstone") {
      return { ok: false, error: `Refused to read secret tombstone frame: ${meta.canonicalId}` };
    }
    if (meta.structuredBlobPath && existsSync(meta.structuredBlobPath)) {
      try {
        const parsed = JSON.parse(readFileSync(meta.structuredBlobPath, "utf8"));
        return { ok: true, id: meta.canonicalId, value: parsed, meta };
      } catch {}
    }
    try {
      const db = ancDb ?? this.ensureDb();
      const row = db.prepare("SELECT structured_json FROM frames WHERE canonical_id = ? LIMIT 1").get(meta.canonicalId) as { structured_json?: string | null } | undefined;
      if (typeof row?.structured_json === "string" && row.structured_json.length > 0) {
        return { ok: true, id: meta.canonicalId, value: JSON.parse(row.structured_json), meta };
      }
    } catch {}
    // Fall back to parsing the frame payload if it is valid JSON
    try {
      const loaded = this.readSmallFrameData(meta);
      if (loaded.isJson) return { ok: true, id: meta.canonicalId, value: loaded.data, meta };
      const trimmed = loaded.rawText.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        return { ok: true, id: meta.canonicalId, value: JSON.parse(trimmed), meta };
      }
    } catch {}
    return { ok: false, error: `Frame ${meta.canonicalId} has no structured JSON payload` };
  }

  async slice(
    id: string,
    startLine: number | string = 1,
    endLine?: number,
    fieldEndLine?: number,
  ): Promise<{
    ok: true; id: string; source?: "self" | "parent"; sectionKey?: string; field?: string; startLine: number; endLine: number; totalLines: number; text: string; rawText?: string; truncated?: boolean; streamed?: boolean; meta?: FrameMeta;
  }> {
    const parsedHandle = parseFrameHandle(id);
    const resolved = this.resolveWithSource(parsedHandle?.handle ?? id);
    if (!resolved) throw new Error(`Unknown evidence/frame id: ${String(id)}`);
    const { meta, source } = resolved;
    if (meta.storage === "tombstone") {
      return { ok: true, id: meta.canonicalId, ...(source === "parent" ? { source } : {}), startLine: 1, endLine: 1, totalLines: 1, text: "1: [REDACTED: secret workspace path]", meta };
    }
    const src = this.resolveSourceFile(meta);
    if (!src) throw new Error(`Frame backing file missing: ${meta.canonicalId}`);

    if (parsedHandle?.section) {
      const loaded = this.readSmallFrameData(meta);
      const sec = extractMarkdownSection(loaded.rawText, parsedHandle.section);
      if (!sec.found) {
        throw new Error(`Markdown section '${parsedHandle.section}' not found in ${meta.canonicalId}`);
      }
      return {
        ok: true,
        id: meta.canonicalId,
        ...(source === "parent" ? { source } : {}),
        startLine: sec.startLine,
        endLine: sec.endLine,
        totalLines: loaded.rawText.split(/\r?\n/).length,
        text: redactSecretsText(sec.text),
        meta,
      };
    }

    const namedKey = parsedHandle?.sectionKey
      ?? (typeof startLine === "string" && startLine.trim() && !/^\d+$/.test(startLine.trim()) ? startLine.trim() : undefined);
    if (namedKey) {
      const loaded = this.readSmallFrameData(meta);
      let matched = this.resolveNamedSectionInFrame({ rawText: loaded.rawText, parsed: loaded.data, format: loaded.isJson ? "json" : "text" }, namedKey);
      if (!matched && loaded.isJson) {
        const qVal = queryEvidencePath(loaded.data, namedKey);
        if (qVal !== undefined) {
          const body = typeof qVal === "string" ? qVal : JSON.stringify(qVal, null, 2);
          const lineCount = body.split(/\r?\n/).length;
          matched = { matchedKey: namedKey, startLine: 1, endLine: lineCount, rawBody: body, bodyOnly: body };
        }
      }
      if (!matched) {
        const available = parseCodemodeTextSections(loaded.rawText).sections.map((s) => s.sectionKey ?? s.label).filter(Boolean);
        const hint = available.length > 0 ? ` (available: ${available.slice(0, 10).join(", ")})` : "";
        throw new Error(`Section '${namedKey}' not found in ${meta.canonicalId}${hint}`);
      }
      const secLines = matched.rawBody.split(/\r?\n/);
      const explicitFieldRange =
        typeof startLine === "string"
        && (endLine !== undefined || fieldEndLine !== undefined);
      if (explicitFieldRange) {
        const fStart = Math.max(1, Math.floor(Number(endLine) || 1));
        const fEnd = Math.max(fStart, Math.min(secLines.length, Math.floor(Number(fieldEndLine) || (fStart + 79))));
        if (secLines.length === 0 || fStart > secLines.length) {
          return {
            ok: true,
            id: meta.canonicalId,
            ...(source === "parent" ? { source } : {}),
            sectionKey: matched.matchedKey,
            field: matched.matchedKey,
            startLine: fStart,
            endLine: fStart,
            totalLines: secLines.length,
            text: "",
            rawText: "",
            meta,
          };
        }
        const sliceArr = secLines.slice(fStart - 1, fEnd);
        const numbered = sliceArr.map((l, i) => `${fStart + i}: ${redactSecretsText(l)}`).join("\n");
        return {
          ok: true,
          id: meta.canonicalId,
          ...(source === "parent" ? { source } : {}),
          sectionKey: matched.matchedKey,
          field: matched.matchedKey,
          startLine: fStart,
          endLine: fEnd,
          totalLines: secLines.length,
          text: numbered,
          rawText: redactSecretsText(sliceArr.join("\n")),
          meta,
        };
      }
      const totalLines = loaded.isJson && matched.startLine === 1 ? secLines.length : loaded.rawText.split(/\r?\n/).length;
      if (Buffer.byteLength(matched.rawBody, "utf8") > MAX_SPILL_GET_BYTES) {
        const outRows: string[] = [];
        const rawRows: string[] = [];
        let bytesOut = 0;
        for (let i = 0; i < secLines.length; i++) {
          const safeL = redactSecretsText(secLines[i]!);
          const row = `${matched.startLine + i}: ${safeL}`;
          bytesOut += Buffer.byteLength(row, "utf8") + 1;
          if (bytesOut > MAX_SPILL_GET_BYTES && outRows.length > 0) break;
          outRows.push(row);
          rawRows.push(safeL);
        }
        return {
          ok: true,
          id: meta.canonicalId,
          ...(source === "parent" ? { source } : {}),
          sectionKey: matched.matchedKey,
          field: matched.matchedKey,
          startLine: matched.startLine,
          endLine: matched.startLine + Math.max(0, outRows.length - 1),
          totalLines: secLines.length,
          text: outRows.join("\n"),
          rawText: rawRows.join("\n"),
          truncated: outRows.length < secLines.length,
          meta,
        };
      }
      const numbered = secLines.map((l, i) => `${matched.startLine + i}: ${redactSecretsText(l)}`).join("\n");
      return {
        ok: true,
        id: meta.canonicalId,
        ...(source === "parent" ? { source } : {}),
        sectionKey: matched.matchedKey,
        field: matched.matchedKey,
        startLine: matched.startLine,
        endLine: matched.endLine,
        totalLines,
        text: numbered,
        rawText: redactSecretsText(matched.bodyOnly),
        meta,
      };
    }

    const effStart = parsedHandle?.lineRange?.start ?? Math.max(1, Math.floor(Number(startLine) || 1));
    const effEnd = parsedHandle?.lineRange?.end ?? Math.max(effStart, Math.floor(Number(endLine) || effStart + 79));
    const fileSize = statSync(src).size;

    if (fileSize > MAX_DIRECT_READ_BYTES) {
      const out: string[] = [];
      let lineNo = 0;
      let bytesOut = 0;
      const stream = createReadStream(src, { encoding: "utf8" });
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of rl) {
          lineNo++;
          if (lineNo >= effStart && lineNo <= effEnd) {
            const row = `${lineNo}: ${redactSecretsText(line)}`;
            bytesOut += Buffer.byteLength(row, "utf8") + 1;
            if (bytesOut > MAX_SPILL_GET_BYTES) break;
            out.push(row);
          }
          if (lineNo >= effEnd) {
            rl.close();
            stream.destroy();
            break;
          }
        }
      } finally {
        try { rl.close(); } catch {}
        try { stream.destroy(); } catch {}
      }
      return {
        ok: true,
        id: meta.canonicalId,
        ...(source === "parent" ? { source } : {}),
        startLine: effStart,
        endLine: out.length > 0 ? Math.min(effEnd, lineNo) : effStart,
        totalLines: meta.totalLines ?? meta.lines ?? lineNo,
        text: out.join("\n"),
        streamed: true,
        meta,
      };
    }

    const loaded = this.readSmallFrameData(meta);
    const lines = loaded.rawText.split(/\r?\n/);
    // Wave 7B: 2-arg numeric spill.slice(evId, start, end) on a JSON envelope wrapping a dominant
    // multi-line string leaf (`output`, `stdout`, `stderr`, `text`, etc.) auto-unwraps that leaf
    // so line numbers match the unescaped string instead of the 4-line JSON wrapper!
    if (loaded.isJson && !parsedHandle?.lineRange) {
      let dominantLeaf: { key: string; lines: string[] } | undefined;
      if (typeof loaded.data === "string" && loaded.data.includes("\n")) {
        const leafLines = loaded.data.split(/\r?\n/);
        if (leafLines.length > lines.length) {
          dominantLeaf = { key: "$root", lines: leafLines };
        }
      } else if (loaded.data && typeof loaded.data === "object" && !Array.isArray(loaded.data)) {
        const PRIORITY_KEYS = new Set(["output", "stdout", "stderr", "text", "rawText", "content", "body", "diff", "patch"]);
        let totalStrBytes = 0;
        let best: { key: string; value: string; bytes: number; priority: boolean } | undefined;
        const consider = (k: string, v: unknown, priority: boolean) => {
          if (typeof v !== "string" || !v.includes("\n")) return;
          const b = Buffer.byteLength(v, "utf8");
          totalStrBytes += b;
          if (!best || b > best.bytes || (b === best.bytes && priority && !best.priority)) {
            best = { key: k, value: v, bytes: b, priority };
          }
        };
        for (const [k, v] of Object.entries(loaded.data as Record<string, unknown>)) {
          if (typeof v === "string") {
            consider(k, v, PRIORITY_KEYS.has(k));
          } else if (k === "value" && v && typeof v === "object" && !Array.isArray(v)) {
            for (const [vk, vv] of Object.entries(v as Record<string, unknown>)) {
              if (typeof vv === "string") consider(`value.${vk}`, vv, PRIORITY_KEYS.has(vk));
            }
          }
        }
        if (best && totalStrBytes > 0) {
          const ratio = best.bytes / totalStrBytes;
          if ((best.priority && ratio >= 0.5) || (ratio >= 0.7 && best.bytes >= 256)) {
            const leafLines = best.value.split(/\r?\n/);
            if (leafLines.length > lines.length) {
              dominantLeaf = { key: best.key, lines: leafLines };
            }
          }
        }
      }
      if (dominantLeaf) {
        const leafLines = dominantLeaf.lines;
        if (leafLines.length === 0 || effStart > leafLines.length) {
          const clampedStart = Math.max(1, effStart);
          return {
            ok: true,
            id: meta.canonicalId,
            ...(source === "parent" ? { source } : {}),
            sectionKey: dominantLeaf.key,
            field: dominantLeaf.key,
            startLine: clampedStart,
            endLine: clampedStart,
            totalLines: leafLines.length,
            text: "",
            rawText: "",
            meta,
          };
        }
        const start = Math.max(1, effStart);
        const requestedEnd = Math.max(start, Math.min(leafLines.length, effEnd));
        const outRows: string[] = [];
        const rawRows: string[] = [];
        let bytesOut = 0;
        for (let ln = start; ln <= requestedEnd; ln++) {
          const safeL = redactSecretsText(leafLines[ln - 1]!);
          const row = `${ln}: ${safeL}`;
          bytesOut += Buffer.byteLength(row, "utf8") + 1;
          if (bytesOut > MAX_SPILL_GET_BYTES && outRows.length > 0) break;
          outRows.push(row);
          rawRows.push(safeL);
        }
        const actualEnd = start + Math.max(0, outRows.length - 1);
        return {
          ok: true,
          id: meta.canonicalId,
          ...(source === "parent" ? { source } : {}),
          sectionKey: dominantLeaf.key,
          field: dominantLeaf.key,
          startLine: start,
          endLine: actualEnd,
          totalLines: leafLines.length,
          text: outRows.join("\n"),
          rawText: rawRows.join("\n"),
          ...(actualEnd < requestedEnd ? { truncated: true } : {}),
          meta,
        };
      }
    }
    if (
      typeof meta.headEndLine === "number"
      && typeof meta.tailStartLine === "number"
      && typeof meta.totalLines === "number"
      && meta.headEndLine > 0
      && meta.tailStartLine > meta.headEndLine
      && meta.totalLines >= meta.tailStartLine
    ) {
      const total = meta.totalLines;
      const start = Math.max(1, Math.min(effStart, total));
      const end = Math.max(start, Math.min(effEnd, total));
      const H = meta.headEndLine;
      const T = meta.tailStartLine;
      const outRows: string[] = [];
      const hFrom = start;
      const hTo = Math.min(end, H);
      for (let ln = hFrom; ln <= hTo; ln++) {
        const rawL = lines[ln - 1];
        if (rawL !== undefined) outRows.push(`${ln}: ${redactSecretsText(rawL)}`);
      }
      if (start <= T - 1 && end >= H + 1) {
        const marker = lines[H] ?? `...[middle omitted: lines ${H + 1}..${T - 1}]...`;
        outRows.push(marker);
      }
      const tFrom = Math.max(start, T);
      const tTo = Math.min(end, total);
      for (let ln = tFrom; ln <= tTo; ln++) {
        const rawL = lines[H + 1 + (ln - T)];
        if (rawL !== undefined) outRows.push(`${ln}: ${redactSecretsText(rawL)}`);
      }
      return {
        ok: true,
        id: meta.canonicalId,
        ...(source === "parent" ? { source } : {}),
        startLine: start,
        endLine: end,
        totalLines: total,
        text: outRows.join("\n"),
        meta,
      };
    }
    if (lines.length === 0 || effStart > lines.length) {
      const clampedStart = Math.max(1, effStart);
      return {
        ok: true,
        id: meta.canonicalId,
        ...(source === "parent" ? { source } : {}),
        startLine: clampedStart,
        endLine: clampedStart,
        totalLines: lines.length,
        text: "",
        meta,
      };
    }
    const start = Math.max(1, effStart);
    const end = Math.max(start, Math.min(lines.length, effEnd));
    const text = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${redactSecretsText(l)}`).join("\n");
    return { ok: true, id: meta.canonicalId, ...(source === "parent" ? { source } : {}), startLine: start, endLine: end, totalLines: lines.length, text, meta };
  }

  /**
   * 1-arg handle-free cross-frame FTS5 search (`frames.search("pattern", opts?)`) across self + read-only ancestor DBs.
   * Never throws on hostile FTS5 syntax or broken regex punctuation; excludes secret tombstones strictly.
   */
  async searchAll(
    pattern: string,
    opts: { scope?: "session" | "tree"; tool?: string; limit?: number; caseSensitive?: boolean; literal?: boolean; timeoutMs?: number } = {},
  ): Promise<CrossFrameSearchResult> {
    this.ensureHydrated();
    const MAX_SEARCH_PATTERN_LENGTH = 256;
    const MAX_SNIPPET_CHARS = 300;
    const REGEX_META_RE = /[\\^$.*+?()[\]{}|]/;

    const rawPattern = String(pattern ?? "");
    if (!rawPattern.trim()) throw new Error("frames.search requires a non-empty pattern");
    if (rawPattern.length > MAX_SEARCH_PATTERN_LENGTH) {
      throw new Error(`frames.search pattern exceeds max length (${MAX_SEARCH_PATTERN_LENGTH} chars)`);
    }

    const scope: "session" | "tree" = opts.scope === "session" ? "session" : "tree";
    const toolFilter = typeof opts.tool === "string" && opts.tool.trim() ? opts.tool.trim() : undefined;
    const limit = Math.max(1, Math.min(50, Math.floor(Number(opts.limit) || 10)));
    const caseSensitive = Boolean(opts.caseSensitive);
    const forceLiteral = opts.literal === true;
    const hasMeta = REGEX_META_RE.test(rawPattern);

    let useRegex = !forceLiteral && hasMeta;
    const flags = caseSensitive ? "" : "i";
    let compiledRe: RegExp | undefined;
    if (useRegex) {
      try {
        compiledRe = new RegExp(rawPattern, flags);
      } catch {
        useRegex = false;
      }
    }
    const useWorkerRegex = useRegex && isPotentiallyBacktrackingRegex(rawPattern);
    const timeoutMs = Math.max(25, Math.min(2000, Math.floor(Number(opts.timeoutMs) || (useWorkerRegex ? 150 : 250))));
    const deadline = Date.now() + timeoutMs;
    const needle = caseSensitive ? rawPattern : rawPattern.toLowerCase();
    const ftsPlan = useWorkerRegex
      ? { phraseQuery: null, andQuery: null, orQuery: null, trigramQuery: null, contentTokens: [], stems: [] }
      : buildTieredFts5Plan(rawPattern, useRegex);
    const hasAnyFtsQuery = Boolean(ftsPlan.phraseQuery || ftsPlan.andQuery || ftsPlan.orQuery || ftsPlan.trigramQuery);

    const scoreConceptualLine = (safeLine: string): { score: number; idx: number; len: number } | null => {
      if (ftsPlan.contentTokens.length === 0) return null;
      const hay = safeLine.toLowerCase();
      let matched = 0;
      let firstIdx = -1;
      let firstLen = 1;
      for (let ti = 0; ti < ftsPlan.contentTokens.length; ti++) {
        const tok = ftsPlan.contentTokens[ti]!;
        const stem = ftsPlan.stems[ti] ?? tok;
        let pos = hay.indexOf(tok);
        let len = tok.length;
        if (pos < 0 && stem.length >= 3 && stem !== tok) {
          pos = hay.indexOf(stem);
          len = stem.length;
        }
        if (pos >= 0) {
          matched++;
          if (firstIdx < 0 || pos < firstIdx) {
            firstIdx = pos;
            firstLen = len;
          }
        }
      }
      if (matched === 0) return null;
      return { score: matched / ftsPlan.contentTokens.length, idx: firstIdx, len: firstLen };
    };

    const matchLine = (safeLine: string): { idx: number; len: number } | null => {
      const hay = caseSensitive ? safeLine : safeLine.toLowerCase();
      const litIdx = hay.indexOf(needle);
      if (litIdx >= 0) return { idx: litIdx, len: needle.length };
      if (useRegex && compiledRe && !useWorkerRegex) {
        const m = compiledRe.exec(safeLine);
        if (m) return { idx: m.index, len: Math.max(1, m[0].length) };
      }
      return null;
    };

    const hits: CrossFrameSearchHit[] = [];
    const flatMatches: Array<{ id: string; source: "self" | "parent"; tool?: string; line: number; text: string }> = [];
    let totalMatches = 0;
    let timedOut = false;

    const recordFrameHit = (
      meta: FrameMeta,
      source: "self" | "parent",
      depth: number,
      frameMatchCount: number,
      matchedLines: Array<{ line: number; text: string }>,
    ) => {
      if (frameMatchCount === 0) return;
      totalMatches += frameMatchCount;
      const exposedId = source === "parent" && !meta.canonicalId.startsWith("ev_")
        ? `parent:${meta.canonicalId}`
        : meta.canonicalId;
      hits.push({
        id: exposedId,
        canonicalId: meta.canonicalId,
        source,
        depth,
        ...(meta.tool ? { tool: meta.tool } : {}),
        aliases: meta.aliases,
        createdAt: meta.createdAt,
        matchCount: frameMatchCount,
        matches: matchedLines,
      });
      for (const m of matchedLines) {
        if (flatMatches.length < limit * 3) {
          flatMatches.push({
            id: exposedId,
            source,
            ...(meta.tool ? { tool: meta.tool } : {}),
            line: m.line,
            text: m.text,
          });
        }
      }
    };

    const scanLiveLargeExternalFile = async (
      meta: FrameMeta,
      srcPath: string,
      source: "self" | "parent",
      depth: number,
    ) => {
      const matchedLines: Array<{ line: number; text: string }> = [];
      let frameMatchCount = 0;
      let lineNo = 0;
      const stream = createReadStream(srcPath, { encoding: "utf8" });
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      const workerBatch: Array<{ line: number; text: string }> = [];
      const flushWorkerBatch = async () => {
        if (workerBatch.length === 0) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) { timedOut = true; workerBatch.length = 0; return; }
        const batch = workerBatch.splice(0, workerBatch.length);
        const wRes = await runBoundedRegexWorker(batch, rawPattern, flags, {
          limit: Math.max(1, 5 - matchedLines.length),
          maxSnippetChars: MAX_SNIPPET_CHARS,
          timeoutMs: remaining,
        });
        if (wRes.timedOut) { timedOut = true; return; }
        frameMatchCount += wRes.totalMatches;
        for (const m of wRes.matches) {
          if (matchedLines.length < 5) matchedLines.push({ line: m.line, text: m.text });
        }
      };
      try {
        for await (const rawLine of rl) {
          lineNo++;
          if ((lineNo & 255) === 0 && Date.now() > deadline) {
            timedOut = true;
            break;
          }
          const safeLine = redactSecretsText(rawLine);
          if (useWorkerRegex) {
            workerBatch.push({ line: lineNo, text: safeLine });
            if (workerBatch.length >= 256 || safeLine.length >= 4096) {
              await flushWorkerBatch();
              if (timedOut) break;
            }
          } else {
            const hit = matchLine(safeLine);
            if (!hit) continue;
            frameMatchCount++;
            if (matchedLines.length < 5) {
              matchedLines.push({
                line: lineNo,
                text: buildSnippetWindow(safeLine, hit.idx, hit.len, MAX_SNIPPET_CHARS),
              });
            }
          }
        }
        if (!timedOut && useWorkerRegex) {
          await flushWorkerBatch();
        }
      } finally {
        try { rl.close(); } catch {}
        try { stream.destroy(); } catch {}
      }
      recordFrameHit(meta, source, depth, frameMatchCount, matchedLines);
    };

    const searchOneDb = async (db: DatabaseSync, source: "self" | "parent", depth: number) => {
      if (hits.length >= limit || timedOut) return;
      let candidateIds: string[] | null = null;
      const ftsCandidateSet = new Set<string>();
      if (hasAnyFtsQuery) {
        const RRF_K = 60;
        const rrfScores = new Map<string, number>();
        const runFtsLane = (table: string, query: string | null, weight: number) => {
          if (!query) return;
          try {
            const sql = toolFilter
              ? `SELECT frame_id FROM ${table} WHERE ${table} MATCH ? AND tool = ? ORDER BY bm25(${table}) LIMIT ?`
              : `SELECT frame_id FROM ${table} WHERE ${table} MATCH ? ORDER BY bm25(${table}) LIMIT ?`;
            const rows = (toolFilter
              ? db.prepare(sql).all(query, toolFilter, limit * 4)
              : db.prepare(sql).all(query, limit * 4)) as Array<{ frame_id: string }>;
            for (let rIdx = 0; rIdx < rows.length; rIdx++) {
              const fid = rows[rIdx]!.frame_id;
              rrfScores.set(fid, (rrfScores.get(fid) ?? 0) + weight / (RRF_K + rIdx + 1));
            }
          } catch {}
        };
        // Tiered Porter + Unicode61 (exact phrase > AND > OR BM25) fused with Trigram via RRF
        runFtsLane("frames_fts_porter", ftsPlan.phraseQuery, 2.2);
        runFtsLane("frames_fts", ftsPlan.phraseQuery, 1.8);
        runFtsLane("frames_fts_porter", ftsPlan.andQuery, 1.6);
        runFtsLane("frames_fts", ftsPlan.andQuery, 1.3);
        runFtsLane("frames_fts_trigram", ftsPlan.trigramQuery, 1.9);
        if (ftsPlan.orQuery && rrfScores.size < limit * 2) {
          runFtsLane("frames_fts_porter", ftsPlan.orQuery, 0.9);
          runFtsLane("frames_fts", ftsPlan.orQuery, 0.7);
        }
        if (rrfScores.size > 0) {
          candidateIds = [...rrfScores.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit * 4)
            .map(([fid]) => fid);
          for (const cid of candidateIds) ftsCandidateSet.add(cid);
        } else {
          candidateIds = [];
        }
      }

      const scanFrameRows = async (rows: Array<{ canonical_id: string; meta_json: string; content?: string | null }>) => {
        for (const row of rows) {
          if (hits.length >= limit || timedOut) break;
          if (Date.now() > deadline) { timedOut = true; break; }
          let meta: FrameMeta;
          try { meta = JSON.parse(row.meta_json) as FrameMeta; } catch { continue; }
          if (meta.storage === "tombstone") continue;
          if (toolFilter && meta.tool !== toolFilter && meta.kind !== toolFilter) continue;

          // Stream live >4 MB externalPath when still on disk so middle lines (e.g. MID_MARK_30000) are found at true line numbers!
          if (meta.storage === "external_path" && meta.externalPath && existsSync(meta.externalPath)) {
            let extBytes = 0;
            try { extBytes = statSync(meta.externalPath).size; } catch { extBytes = 0; }
            if (extBytes > MAX_DIRECT_READ_BYTES || meta.truncated) {
              await scanLiveLargeExternalFile(meta, meta.externalPath, source, depth);
              continue;
            }
          }

          let text = typeof row.content === "string" && row.content.length > 0 ? row.content : "";
          if (!text) {
            const src = this.resolveSourceFile(meta);
            if (!src) continue;
            try {
              const st = statSync(src);
              if (st.size <= MAX_DIRECT_READ_BYTES) {
                text = redactSecretsText(readFileSync(src, "utf8"));
              } else if (meta.snapshotPath && existsSync(meta.snapshotPath)) {
                text = redactSecretsText(readFileSync(meta.snapshotPath, "utf8"));
              }
            } catch { continue; }
          }
          if (!text) continue;

          const lines = text.split(/\r?\n/);
          if (useWorkerRegex) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) { timedOut = true; break; }
            const prepared: Array<{ line: number; text: string }> = [];
            for (let i = 0; i < lines.length; i++) {
              const origLine = mapSnapshotIndexToOriginalLine(i, meta);
              if (origLine === null) continue;
              prepared.push({ line: origLine, text: redactSecretsText(lines[i]!) });
            }
            const wRes = await runBoundedRegexWorker(prepared, rawPattern, flags, {
              limit: 5,
              maxSnippetChars: MAX_SNIPPET_CHARS,
              timeoutMs: remaining,
            });
            if (wRes.timedOut) { timedOut = true; break; }
            recordFrameHit(
              meta,
              source,
              depth,
              wRes.totalMatches,
              wRes.matches.map((m) => ({ line: m.line, text: m.text })),
            );
          } else {
            const matchedLines: Array<{ line: number; text: string }> = [];
            let frameMatchCount = 0;
            for (let i = 0; i < lines.length; i++) {
              const origLine = mapSnapshotIndexToOriginalLine(i, meta);
              if (origLine === null) continue;
              const safeLine = redactSecretsText(lines[i]!);
              const hit = matchLine(safeLine);
              if (!hit) continue;
              frameMatchCount++;
              if (matchedLines.length < 5) {
                matchedLines.push({
                  line: origLine,
                  text: buildSnippetWindow(safeLine, hit.idx, hit.len, MAX_SNIPPET_CHARS),
                });
              }
            }
            // Conceptual / Porter-stemmed line fallback when FTS5 (Porter/OR/Trigram) matched the frame
            // but no single line contained the literal multi-word query phrase verbatim.
            if (
              frameMatchCount === 0
              && !forceLiteral
              && !useRegex
              && ftsCandidateSet.has(meta.canonicalId)
              && ftsPlan.contentTokens.length >= 1
            ) {
              const scoredLines: Array<{ line: number; score: number; text: string }> = [];
              for (let i = 0; i < lines.length; i++) {
                const origLine = mapSnapshotIndexToOriginalLine(i, meta);
                if (origLine === null) continue;
                const safeLine = redactSecretsText(lines[i]!);
                const cHit = scoreConceptualLine(safeLine);
                if (!cHit) continue;
                frameMatchCount++;
                scoredLines.push({
                  line: origLine,
                  score: cHit.score,
                  text: buildSnippetWindow(safeLine, cHit.idx, cHit.len, MAX_SNIPPET_CHARS),
                });
              }
              scoredLines.sort((a, b) => b.score - a.score || a.line - b.line);
              for (const sl of scoredLines.slice(0, 5)) {
                matchedLines.push({ line: sl.line, text: sl.text });
              }
            }
            recordFrameHit(meta, source, depth, frameMatchCount, matchedLines);
          }
        }
      };

      const seenInFts = new Set<string>();
      if (candidateIds && candidateIds.length > 0) {
        const loadedRows: Array<{ canonical_id: string; meta_json: string; content?: string | null }> = [];
        const stmt = db.prepare(`
          SELECT f.canonical_id, f.meta_json, ft.content
          FROM frames f
          LEFT JOIN frames_fts ft ON ft.frame_id = f.canonical_id
          WHERE f.canonical_id = ? AND f.storage != 'tombstone'
          LIMIT 1
        `);
        for (const cid of candidateIds) {
          if (seenInFts.has(cid)) continue;
          seenInFts.add(cid);
          try {
            const row = stmt.get(cid) as { canonical_id: string; meta_json: string; content?: string | null } | undefined;
            if (row) loadedRows.push(row);
          } catch {}
        }
        await scanFrameRows(loadedRows);
      }

      // Also stream live >4 MB truncated external frames whose omitted middle is absent from FTS5!
      if (!timedOut && hits.length < limit) {
        try {
          const largeExtRows = toolFilter
            ? db.prepare(`
                SELECT f.canonical_id, f.meta_json, NULL AS content
                FROM frames f
                WHERE f.storage = 'external_path' AND (f.truncated = 1 OR f.bytes > ?) AND (f.tool = ? OR f.kind = ?)
                ORDER BY f.created_ms DESC, f.rowid DESC
                LIMIT 20
              `).all(MAX_DIRECT_READ_BYTES, toolFilter, toolFilter)
            : db.prepare(`
                SELECT f.canonical_id, f.meta_json, NULL AS content
                FROM frames f
                WHERE f.storage = 'external_path' AND (f.truncated = 1 OR f.bytes > ?)
                ORDER BY f.created_ms DESC, f.rowid DESC
                LIMIT 20
              `).all(MAX_DIRECT_READ_BYTES);
          const unseenLarge = (largeExtRows as Array<{ canonical_id: string; meta_json: string; content?: string | null }>)
            .filter((r) => !seenInFts.has(r.canonical_id));
          for (const r of unseenLarge) seenInFts.add(r.canonical_id);
          if (unseenLarge.length > 0) await scanFrameRows(unseenLarge);
        } catch {}
      }

      // Seamless fallback scan if FTS5 yielded 0 verified hits (e.g., infix substring, 1-char tokens, punctuation-only, or regex quantifiers)
      if (!timedOut && (hits.length === 0 || (!hasAnyFtsQuery && hits.length < limit))) {
        try {
          const fallbackRows = toolFilter
            ? db.prepare(`
                SELECT f.canonical_id, f.meta_json, ft.content
                FROM frames f
                LEFT JOIN frames_fts ft ON ft.frame_id = f.canonical_id
                WHERE f.storage != 'tombstone' AND (f.tool = ? OR f.kind = ?)
                ORDER BY f.created_ms DESC, f.rowid DESC
                LIMIT 200
              `).all(toolFilter, toolFilter)
            : db.prepare(`
                SELECT f.canonical_id, f.meta_json, ft.content
                FROM frames f
                LEFT JOIN frames_fts ft ON ft.frame_id = f.canonical_id
                WHERE f.storage != 'tombstone'
                ORDER BY f.created_ms DESC, f.rowid DESC
                LIMIT 200
              `).all();
          const filtered = (fallbackRows as Array<{ canonical_id: string; meta_json: string; content?: string | null }>)
            .filter((r) => !seenInFts.has(r.canonical_id));
          await scanFrameRows(filtered);
        } catch {}
      }
    };

    if (existsSync(this.dbPath) || this.db) {
      await searchOneDb(this.ensureDb(), "self", 0);
    }
    if (!timedOut && scope === "tree" && hits.length < limit) {
      for (const anc of this.getAncestors()) {
        await searchOneDb(anc.db, "parent", anc.depth);
        if (hits.length >= limit || timedOut) break;
      }
    }

    return {
      ok: true,
      mode: "cross_frame",
      pattern: rawPattern,
      scope,
      totalMatches,
      hits,
      matches: flatMatches,
      ...(timedOut ? { timedOut: true } : {}),
    };
  }

  async search(
    idOrPattern: string,
    patternOrOpts?: string | { scope?: "session" | "tree"; tool?: string; limit?: number; caseSensitive?: boolean; literal?: boolean; timeoutMs?: number },
    opts: { limit?: number; caseSensitive?: boolean; context?: number; literal?: boolean; timeoutMs?: number; field?: string } = {},
  ): Promise<any> {
    // 1-arg handle-free cross-frame search overload: frames.search("pattern", opts?)
    if (typeof patternOrOpts !== "string") {
      return this.searchAll(
        idOrPattern,
        patternOrOpts && typeof patternOrOpts === "object" ? patternOrOpts : {},
      );
    }

    // 2-arg single-frame search (100% backward-compatible!)
    const id = idOrPattern;
    const pattern = patternOrOpts;
    const MAX_SEARCH_PATTERN_LENGTH = 256;
    const MAX_SNIPPET_CHARS = 300;
    const REGEX_META_RE = /[\\^$.*+?()[\]{}|]/;

    const rawPattern = String(pattern ?? "");
    if (!rawPattern.trim()) throw new Error("spill.search requires a non-empty pattern");
    if (rawPattern.length > MAX_SEARCH_PATTERN_LENGTH) {
      throw new Error(`spill.search pattern exceeds max length (${MAX_SEARCH_PATTERN_LENGTH} chars)`);
    }

    const parsedHandle = parseFrameHandle(id);
    const resolved = this.resolveWithSource(parsedHandle?.handle ?? id);
    if (!resolved) throw new Error(`Unknown evidence/frame id: ${String(id)}`);
    const { meta } = resolved;
    if (meta.storage === "tombstone") {
      return { ok: true, id: meta.canonicalId, pattern: rawPattern, mode: "literal", totalMatches: 0, matches: [] };
    }
    const src = this.resolveSourceFile(meta);
    if (!src) throw new Error(`Frame backing file missing: ${meta.canonicalId}`);

    const caseSensitive = Boolean(opts.caseSensitive);
    const forceLiteral = opts.literal === true;
    const hasMeta = REGEX_META_RE.test(rawPattern);
    const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit) || 40)));
    const ctxLines = Math.max(0, Math.min(5, Math.floor(Number(opts.context) || 0)));

    let useRegex = !forceLiteral && hasMeta;
    const flags = caseSensitive ? "" : "i";
    let compiledRe: RegExp | undefined;
    if (useRegex) {
      try {
        compiledRe = new RegExp(rawPattern, flags);
      } catch {
        useRegex = false;
      }
    }
    const useWorkerRegex = useRegex && isPotentiallyBacktrackingRegex(rawPattern);
    const timeoutMs = Math.max(25, Math.min(2000, Math.floor(Number(opts.timeoutMs) || (useWorkerRegex ? 150 : 250))));

    const fileSize = statSync(src).size;
    if (fileSize > MAX_DIRECT_READ_BYTES) {
      const matches: Array<{ line: number; text: string; context?: string[] }> = [];
      const needle = caseSensitive ? rawPattern : rawPattern.toLowerCase();
      const deadline = Date.now() + timeoutMs;
      let totalMatches = 0;
      let lineNo = 0;
      let timedOut = false;
      const stream = createReadStream(src, { encoding: "utf8" });
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      const workerBatch: Array<{ line: number; text: string }> = [];
      const flushWorkerBatch = async () => {
        if (workerBatch.length === 0) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) { timedOut = true; workerBatch.length = 0; return; }
        const batch = workerBatch.splice(0, workerBatch.length);
        const wRes = await runBoundedRegexWorker(batch, rawPattern, flags, {
          limit: Math.max(1, limit - matches.length),
          maxSnippetChars: MAX_SNIPPET_CHARS,
          timeoutMs: remaining,
        });
        if (wRes.timedOut) { timedOut = true; return; }
        totalMatches += wRes.totalMatches;
        for (const m of wRes.matches) {
          if (matches.length < limit) matches.push({ line: m.line, text: m.text });
        }
      };
      try {
        for await (const rawLine of rl) {
          lineNo++;
          if ((lineNo & 255) === 0 && Date.now() > deadline) {
            timedOut = true;
            rl.close();
            stream.destroy();
            break;
          }
          // ALWAYS redact secrets BEFORE testing regex/substring matches!
          const safeLine = redactSecretsText(rawLine);
          if (useWorkerRegex) {
            workerBatch.push({ line: lineNo, text: safeLine });
            if (workerBatch.length >= 256 || safeLine.length >= 4096) {
              await flushWorkerBatch();
              if (timedOut || matches.length >= limit) {
                rl.close();
                stream.destroy();
                break;
              }
            }
            continue;
          }
          let matchIdx = -1;
          let matchLen = 1;
          if (useRegex && compiledRe) {
            const m = compiledRe.exec(safeLine);
            if (m) { matchIdx = m.index; matchLen = Math.max(1, m[0].length); }
          } else {
            const hay = caseSensitive ? safeLine : safeLine.toLowerCase();
            matchIdx = hay.indexOf(needle);
            matchLen = needle.length;
          }
          if (matchIdx < 0) continue;
          totalMatches++;
          matches.push({ line: lineNo, text: buildSnippetWindow(safeLine, Math.min(matchIdx, safeLine.length), matchLen, MAX_SNIPPET_CHARS) });
          if (matches.length >= limit) {
            rl.close();
            stream.destroy();
            break;
          }
        }
        if (!timedOut && useWorkerRegex && matches.length < limit) {
          await flushWorkerBatch();
        }
      } finally {
        try { rl.close(); } catch {}
        try { stream.destroy(); } catch {}
      }
      return {
        ok: true,
        id: meta.canonicalId,
        pattern: rawPattern,
        mode: useRegex ? "regex" : "literal",
        totalMatches,
        matches,
        streamed: true,
        ...(timedOut ? { timedOut: true } : {}),
      };
    }

    const loaded = this.readSmallFrameData(meta);
    const needle = caseSensitive ? rawPattern : rawPattern.toLowerCase();
    const deadline = Date.now() + timeoutMs;
    const runLineScan = async (
      lines: string[],
      directField: boolean,
    ): Promise<{ totalMatches: number; matches: Array<{ line: number; text: string; context?: string[] }>; timedOut: boolean }> => {
      const matches: Array<{ line: number; text: string; context?: string[] }> = [];
      let totalMatches = 0;
      let timedOut = false;
      const lineNumFor = (idx: number): number | null => (directField ? idx + 1 : mapSnapshotIndexToOriginalLine(idx, meta));
      if (useWorkerRegex) {
        const prepared: Array<{ line: number; text: string; snapIdx: number }> = [];
        for (let i = 0; i < lines.length; i++) {
          const origLine = lineNumFor(i);
          if (origLine === null) continue;
          prepared.push({ line: origLine, text: redactSecretsText(lines[i]!), snapIdx: i });
        }
        const wRes = await runBoundedRegexWorker(prepared, rawPattern, flags, {
          limit,
          maxSnippetChars: MAX_SNIPPET_CHARS,
          timeoutMs,
        });
        timedOut = wRes.timedOut;
        totalMatches = wRes.totalMatches;
        for (const m of wRes.matches) {
          const entry: { line: number; text: string; context?: string[] } = {
            line: m.line,
            text: m.text,
          };
          if (ctxLines > 0 && typeof m.snapIdx === "number") {
            const i = m.snapIdx;
            const from = Math.max(0, i - ctxLines);
            const to = Math.min(lines.length, i + ctxLines + 1);
            entry.context = lines.slice(from, to).map((l, k) => {
              const ctxLineNo = lineNumFor(from + k) ?? (from + k + 1);
              return `${ctxLineNo}: ${buildSnippetWindow(redactSecretsText(l), k === i - from ? m.idx : 0, k === i - from ? m.len : 1, MAX_SNIPPET_CHARS)}`;
            });
          }
          matches.push(entry);
        }
      } else {
        for (let i = 0; i < lines.length; i++) {
          if ((i & 127) === 0 && Date.now() > deadline) {
            timedOut = true;
            break;
          }
          const origLine = lineNumFor(i);
          if (origLine === null) continue;
          const fullLine = redactSecretsText(lines[i]!);
          let idx = -1;
          let matchLen = 1;
          if (useRegex && compiledRe) {
            const m = compiledRe.exec(fullLine);
            if (m) { idx = m.index; matchLen = Math.max(1, m[0].length); }
          } else {
            const haystack = caseSensitive ? fullLine : fullLine.toLowerCase();
            idx = haystack.indexOf(needle);
            matchLen = needle.length;
          }
          if (idx < 0) continue;
          totalMatches++;
          if (matches.length < limit) {
            const entry: { line: number; text: string; context?: string[] } = {
              line: origLine,
              text: buildSnippetWindow(fullLine, idx, matchLen, MAX_SNIPPET_CHARS),
            };
            if (ctxLines > 0) {
              const from = Math.max(0, i - ctxLines);
              const to = Math.min(lines.length, i + ctxLines + 1);
              entry.context = lines.slice(from, to).map((l, k) => {
                const ctxLineNo = lineNumFor(from + k) ?? (from + k + 1);
                return `${ctxLineNo}: ${buildSnippetWindow(redactSecretsText(l), k === i - from ? idx : 0, k === i - from ? matchLen : 1, MAX_SNIPPET_CHARS)}`;
              });
            }
            matches.push(entry);
          }
        }
      }
      return { totalMatches, matches, timedOut };
    };

    const requestedField = typeof opts.field === "string" && opts.field.trim() ? opts.field.trim() : undefined;
    if (requestedField) {
      const fieldVal = loaded.isJson ? queryEvidencePath(loaded.data, requestedField) : undefined;
      if (fieldVal === undefined) {
        return {
          ok: true,
          id: meta.canonicalId,
          field: requestedField,
          pattern: rawPattern,
          mode: useRegex ? "regex" : "literal",
          totalLines: 0,
          totalMatches: 0,
          matches: [],
        };
      }
      const fieldText = typeof fieldVal === "string" ? fieldVal : JSON.stringify(fieldVal, null, 2);
      const fieldLines = fieldText.split(/\r?\n/);
      const scanned = await runLineScan(fieldLines, true);
      return {
        ok: true,
        id: meta.canonicalId,
        field: requestedField,
        pattern: rawPattern,
        mode: useRegex ? "regex" : "literal",
        totalLines: fieldLines.length,
        totalMatches: scanned.totalMatches,
        matches: scanned.matches,
        ...(scanned.timedOut ? { timedOut: true } : {}),
      };
    }

    // Auto-detect primary multi-line string leaf on JSON command/tool frames (`{ exitCode, output }` etc.)
    if (loaded.isJson && loaded.data && typeof loaded.data === "object" && !Array.isArray(loaded.data)) {
      const detectPrimaryTextLeaf = (obj: Record<string, unknown>, prefix: string): { field: string; text: string } | undefined => {
        if (typeof obj.output === "string" && obj.output.includes("\n")) {
          return { field: `${prefix}output`, text: obj.output };
        }
        if (typeof obj.stdout === "string" && obj.stdout.includes("\n") && obj.stdout.length > 128) {
          return { field: `${prefix}stdout`, text: obj.stdout };
        }
        if (typeof obj.text === "string" && obj.text.includes("\n") && obj.text.length > 512 && Object.keys(obj).length <= 8) {
          return { field: `${prefix}text`, text: obj.text };
        }
        return undefined;
      };
      const topRec = loaded.data as Record<string, unknown>;
      let leaf = detectPrimaryTextLeaf(topRec, "");
      if (!leaf && topRec.value && typeof topRec.value === "object" && !Array.isArray(topRec.value)) {
        leaf = detectPrimaryTextLeaf(topRec.value as Record<string, unknown>, "value.");
      }
      if (leaf) {
        const leafLines = leaf.text.split(/\r?\n/);
        const leafScan = await runLineScan(leafLines, true);
        if (leafScan.totalMatches > 0) {
          return {
            ok: true,
            id: meta.canonicalId,
            field: leaf.field,
            pattern: rawPattern,
            mode: useRegex ? "regex" : "literal",
            totalLines: leafLines.length,
            totalMatches: leafScan.totalMatches,
            matches: leafScan.matches,
            ...(leafScan.timedOut ? { timedOut: true } : {}),
          };
        }
      }
    }

    const lines = loaded.rawText.split(/\r?\n/);
    const scanned = await runLineScan(lines, false);
    return {
      ok: true,
      id: meta.canonicalId,
      pattern: rawPattern,
      mode: useRegex ? "regex" : "literal",
      totalMatches: scanned.totalMatches,
      matches: scanned.matches,
      ...(scanned.timedOut ? { timedOut: true } : {}),
    };
  }

  /** Single-hop frame bundle: supports bundle(handles, opts?) OR bundle(header, handles, opts?). */
  async bundle(
    headerOrHandles: string | string[],
    maybeHandlesOrOpts?: string[] | { maxBytes?: number; maxLinesPerFrame?: number },
    maybeOpts?: { maxBytes?: number; maxLinesPerFrame?: number },
  ): Promise<string> {
    let header = "";
    let handles: string[] = [];
    let opts: { maxBytes?: number; maxLinesPerFrame?: number } = {};
    if (Array.isArray(headerOrHandles)) {
      handles = headerOrHandles.map(String);
      if (maybeHandlesOrOpts && !Array.isArray(maybeHandlesOrOpts) && typeof maybeHandlesOrOpts === "object") {
        opts = maybeHandlesOrOpts;
      }
    } else {
      header = String(headerOrHandles ?? "").trim();
      handles = Array.isArray(maybeHandlesOrOpts) ? maybeHandlesOrOpts.map(String) : [];
      if (maybeOpts && typeof maybeOpts === "object") opts = maybeOpts;
    }

    const cap = Math.min(256 * 1024, Math.max(4096, Math.floor(Number(opts.maxBytes) || 64 * 1024)));
    const maxLines = Math.max(20, Math.min(4000, Math.floor(Number(opts.maxLinesPerFrame) || 2000)));
    const blocks: string[] = [];
    if (header) blocks.push(header);
    let used = header ? Buffer.byteLength(header, "utf8") : 0;

    for (const raw of handles) {
      const parsed = parseFrameHandle(raw);
      if (!parsed) throw new Error(`Invalid frame handle: ${raw}`);
      const meta = this.resolve(parsed.handle);
      if (!meta) throw new Error(`Unknown frame handle: ${parsed.handle}`);
      const remaining = Math.max(0, cap - used);
      if (remaining <= 64) break;
      const sliced = await this.slice(raw, 1, maxLines);
      let safeBody = neutralizeFrameTags(redactSecretsText(sliced.text));
      if (Buffer.byteLength(safeBody, "utf8") > remaining) {
        safeBody = safeBody.slice(0, Math.max(0, remaining - 32)) + "\n…[bundle byte cap]";
      }
      const selAttr = parsed.selector ? ` selector="${parsed.selector.replace(/"/g, "&quot;")}"` : "";
      const shaAttr = meta.sha256 ? ` sha256="${meta.sha256}"` : "";
      const block = `<referenced_frame id="${meta.canonicalId}" trust="${meta.trust}"${selAttr}${shaAttr}>\n${safeBody}\n</referenced_frame>`;
      blocks.push(block);
      used += Buffer.byteLength(block, "utf8") + 2;
      if (used >= cap) break;
    }
    return blocks.join("\n\n");
  }

  async diff(
    idA: string,
    idB: string,
    opts: { maxLines?: number } = {},
  ): Promise<{
    ok: true; idA: string; idB: string; added: number; removed: number; unchanged: number; diff: string; truncated: boolean;
  }> {
    const maxLines = Math.max(20, Math.min(2000, Math.floor(Number(opts.maxLines) || 400)));
    const sliceA = await this.slice(idA, 1, maxLines);
    const sliceB = await this.slice(idB, 1, maxLines);
    const stripNum = (s: string) => s.replace(/^\d+:\s?/, "");
    const linesA = sliceA.text ? sliceA.text.split("\n").map(stripNum) : [];
    const linesB = sliceB.text ? sliceB.text.split("\n").map(stripNum) : [];

    const ops = computeOrderedLineDiff(linesA, linesB);
    const out: string[] = [`--- ${sliceA.id}`, `+++ ${sliceB.id}`];
    let added = 0;
    let removed = 0;
    let unchanged = 0;
    let truncated = false;
    const maxBytes = 32 * 1024;
    let usedBytes = 64;

    for (const op of ops) {
      if (op.kind === "eq") {
        unchanged++;
        continue;
      }
      if (op.kind === "del") {
        removed++;
        const row = `-${op.lineA}: ${redactSecretsText(op.text)}`;
        if (usedBytes + row.length <= maxBytes) { out.push(row); usedBytes += row.length + 1; }
        else truncated = true;
      } else {
        added++;
        const row = `+${op.lineB}: ${redactSecretsText(op.text)}`;
        if (usedBytes + row.length <= maxBytes) { out.push(row); usedBytes += row.length + 1; }
        else truncated = true;
      }
    }
    return {
      ok: true,
      idA: sliceA.id,
      idB: sliceB.id,
      added,
      removed,
      unchanged,
      diff: out.join("\n"),
      truncated,
    };
  }

  extractRankableItems(id: string, opts: { windowLines?: number; maxItems?: number } = {}): {
    ok: true; id: string; items: Array<{ label: string; text: string; value?: unknown }>;
  } {
    const parsedHandle = parseFrameHandle(id);
    const meta = this.resolve(parsedHandle?.handle ?? id);
    if (!meta) throw new Error(`Unknown evidence/frame id: ${String(id)}`);
    const loaded = this.readSmallFrameData(meta);
    const maxItems = Math.max(1, Math.min(200, Math.floor(Number(opts.maxItems) || 60)));
    if (Array.isArray(loaded.data)) {
      return {
        ok: true,
        id: meta.canonicalId,
        items: loaded.data.slice(0, maxItems).map((item, index) => ({
          label: `[${index}]`,
          text: typeof item === "string" ? item : JSON.stringify(item),
          value: item,
        })),
      };
    }
    const win = Math.max(10, Math.floor(Number(opts.windowLines) || 40));
    const lines = loaded.rawText.split(/\r?\n/);
    const items: Array<{ label: string; text: string }> = [];
    for (let start = 0; start < lines.length && items.length < maxItems; start += win) {
      const end = Math.min(lines.length, start + win);
      const text = lines.slice(start, end).join("\n");
      if (text.trim()) items.push({ label: `L${start + 1}..${end}`, text });
    }
    return { ok: true, id: meta.canonicalId, items };
  }

  list(): { ok: true; items: Array<EvidenceMeta & Partial<Omit<FrameMeta, "kind">> & { frameKind?: FrameKind }> } {
    this.ensureHydrated();
    const items: Array<EvidenceMeta & Partial<Omit<FrameMeta, "kind">> & { frameKind?: FrameKind }> = [];
    for (const meta of this.byId.values()) {
      const src = this.resolveSourceFile(meta);
      if (meta.storage !== "tombstone" && !src) continue;
      items.push({
        ...meta,
        id: meta.id ?? meta.canonicalId,
        path: src ?? meta.path ?? "",
        kind: (meta.format === "text" ? "text" : "json") as any,
        frameKind: meta.kind,
        tokens: meta.tokens ?? Math.ceil(meta.bytes / 4),
        complete: meta.complete ?? !meta.truncated,
      } as any);
    }
    return { ok: true, items };
  }
}

export const FrameStore = EvidenceStore;
export type FrameStore = EvidenceStore;

export function isVerifiedChildSession(
  ctx?: any,
  opts?: { registeredTools?: unknown },
): boolean {
  if (
    Boolean(process.env.JEITO_PARENT_SESSION_ID?.trim())
    || Boolean(process.env.HERDR_AGENT_ID?.trim())
    || Boolean(process.env.PI_SUBAGENT_ID?.trim())
  ) {
    return true;
  }
  if (typeof ctx?.parentSessionId === "string" && ctx.parentSessionId.trim()) return true;
  if (ctx?.isSubagent === true) return true;
  const sessionFile = ctx?.sessionManager?.getSessionFile?.();
  if (typeof sessionFile === "string" && sessionFile.trim() && readParentSessionIdFromJsonl(sessionFile)) {
    return true;
  }
  const toolSources: unknown[] = [
    opts?.registeredTools,
    ctx?.registeredTools,
    ctx?.tools,
    typeof ctx?.getAllTools === "function" ? (() => { try { return ctx.getAllTools(); } catch { return undefined; } })() : undefined,
    typeof ctx?.getActiveTools === "function" ? (() => { try { return ctx.getActiveTools(); } catch { return undefined; } })() : undefined,
    typeof ctx?.pi?.getAllTools === "function" ? (() => { try { return ctx.pi.getAllTools(); } catch { return undefined; } })() : undefined,
  ];
  for (const src of toolSources) {
    if (!src) continue;
    if (Array.isArray(src)) {
      for (const item of src) {
        const name = typeof item === "string" ? item : (item && typeof item === "object" ? (item as any).name : undefined);
        if (name === "caller_ping" || name === "subagent_done") return true;
      }
    } else if (src instanceof Set || src instanceof Map) {
      if (src.has("caller_ping") || src.has("subagent_done")) return true;
    } else if (typeof src === "object") {
      if ("caller_ping" in (src as Record<string, unknown>) || "subagent_done" in (src as Record<string, unknown>)) return true;
    }
  }
  return false;
}

export function discoverParentSessionId(
  selfSessionKey: string,
  stateHome: string,
  ctx?: any,
  opts?: { registeredTools?: unknown },
): string | undefined {
  const selfClean = sanitizeSessionKey(selfSessionKey);
  const validateCandidate = (raw?: string): string | undefined => {
    if (!raw || !raw.trim()) return undefined;
    const clean = sanitizeSessionKey(raw.trim());
    if (!clean || clean === selfClean) return undefined;
    return clean;
  };

  // 1. Explicit context parentSessionId
  const explicit = validateCandidate(ctx?.parentSessionId);
  if (explicit) return explicit;

  // 2. Environment variable (Herdr / T3 propagation)
  const envParent = validateCandidate(process.env.JEITO_PARENT_SESSION_ID);
  if (envParent) return envParent;

  // 3. Session .jsonl header parentSession
  const sessionFile = ctx?.sessionManager?.getSessionFile?.();
  if (typeof sessionFile === "string" && sessionFile.trim()) {
    const fromJsonl = validateCandidate(readParentSessionIdFromJsonl(sessionFile));
    if (fromJsonl) return fromJsonl;
  }

  // 4. Active-parent pointer matching cwd or git common dir — STRICTLY ONLY for verified child sessions!
  // Top-level human sessions in the same repo/worktree MUST NEVER read active-parents/<hash>.json.
  if (!isVerifiedChildSession(ctx, opts)) {
    return undefined;
  }
  const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd.trim() : undefined;
  if (cwd) {
    const ptrDir = join(stateHome, "frames", "active-parents");
    if (existsSync(ptrDir)) {
      const canonicalCwd = canonicalCwdSafe(cwd);
      const gitCommonDir = resolveGitCommonDirSafe(canonicalCwd);
      const candidateFiles = [join(ptrDir, `${hashPointerKey(canonicalCwd)}.json`)];
      if (gitCommonDir) candidateFiles.push(join(ptrDir, `${hashPointerKey(gitCommonDir)}.json`));
      for (const f of candidateFiles) {
        if (!existsSync(f)) continue;
        try {
          const parsed = JSON.parse(readFileSync(f, "utf8")) as { sessionId?: string; pid?: number; updatedAt?: number };
          const cand = validateCandidate(parsed?.sessionId);
          if (!cand) continue;
          const dbPath = join(stateHome, "frames", cand, "frames.sqlite");
          if (!existsSync(dbPath)) continue;
          const recent = typeof parsed.updatedAt === "number" && (Date.now() - parsed.updatedAt) < ACTIVE_PARENT_MAX_AGE_MS;
          if (!isPidAlive(parsed.pid) || !recent) continue;
          return cand;
        } catch {}
      }
    }
  }
  return undefined;
}

const MAX_OPEN_EVIDENCE_STORES = 6;
const storesByKey = new Map<string, EvidenceStore>();

function evictOldEvidenceStores(): void {
  while (storesByKey.size > MAX_OPEN_EVIDENCE_STORES) {
    const oldestKey = storesByKey.keys().next().value;
    if (!oldestKey) break;
    const oldest = storesByKey.get(oldestKey);
    storesByKey.delete(oldestKey);
    try { oldest?.close(); } catch {}
  }
}

export function closeEvidenceStore(sessionKey?: string, stateHome?: string): void {
  if (!sessionKey) return;
  const key = sanitizeSessionKey(sessionKey);
  const home = stateHome ?? defaultFramesStateHome();
  const exactKey = `${home}::${key}`;
  const exact = storesByKey.get(exactKey);
  if (exact) {
    storesByKey.delete(exactKey);
    try { exact.close(); } catch {}
    return;
  }
  if (!stateHome) {
    for (const [mk, st] of [...storesByKey.entries()]) {
      if (mk.endsWith(`::${key}`)) {
        storesByKey.delete(mk);
        try { st.close(); } catch {}
      }
    }
  }
}

export function closeAllEvidenceStores(): void {
  for (const st of [...storesByKey.values()]) {
    try { st.close(); } catch {}
  }
  storesByKey.clear();
}

export function getOpenEvidenceStoreCount(): number {
  return storesByKey.size;
}

export function getEvidenceStore(
  ctx?: any,
  fallbackKey?: string,
  stateHome?: string,
  opts?: { registeredTools?: unknown },
): EvidenceStore {
  const rawKey = ctx?.sessionManager?.getSessionId?.() || fallbackKey || "default";
  const key = sanitizeSessionKey(rawKey);
  const home = stateHome ?? defaultFramesStateHome();
  const mapKey = `${home}::${key}`;
  let store = storesByKey.get(mapKey);
  if (!store) {
    const discoveredParent = discoverParentSessionId(key, home, ctx, opts);
    store = new EvidenceStore(key, home, {
      ...(discoveredParent ? { parentSessionId: discoveredParent } : {}),
      ...(typeof ctx?.cwd === "string" && ctx.cwd.trim() ? { cwd: ctx.cwd } : {}),
    });
    storesByKey.set(mapKey, store);
    evictOldEvidenceStores();
  } else {
    // Refresh LRU order; NEVER mutate an already-opened non-child store's parentSessionId mid-session!
    storesByKey.delete(mapKey);
    storesByKey.set(mapKey, store);
  }
  return store;
}

export const getFrameStore = getEvidenceStore;

/** Resolve real tool/frame summary from a T3 child session's frames.sqlite (read-only) when available. */
export function computeChildFramesHostReceipt(
  parentStore: EvidenceStore,
  hints: { childSessionId?: string; threadId?: string; sinceMs?: number } = {},
): HostReceipt | undefined {
  const framesRoot = join(parentStore.stateHome, "frames");
  if (!existsSync(framesRoot)) return undefined;

  const candidateIds: string[] = [];
  if (hints.childSessionId) candidateIds.push(sanitizeSessionKey(hints.childSessionId));
  if (hints.threadId) candidateIds.push(sanitizeSessionKey(hints.threadId));

  const inspectCandidate = (childId: string, requireParentMatch: boolean): HostReceipt | undefined => {
    if (!childId || childId === parentStore.sessionKey || childId === "active-parents") return undefined;
    const dbPath = join(framesRoot, childId, "frames.sqlite");
    if (!existsSync(dbPath)) return undefined;
    let roDb: DatabaseSync | undefined;
    try {
      if (hints.sinceMs && statSync(dbPath).mtimeMs < hints.sinceMs - 10_000 && requireParentMatch) {
        return undefined;
      }
      roDb = new DatabaseSync(dbPath, { readOnly: true });
      try { roDb.exec("PRAGMA busy_timeout = 5000;"); } catch {}
      if (requireParentMatch) {
        const pRow = roDb.prepare("SELECT value FROM meta WHERE key = 'parentSessionId'").get() as { value?: string } | undefined;
        if (pRow?.value !== parentStore.sessionKey) return undefined;
      }
      const rows = roDb.prepare(`
        SELECT canonical_id, tool, is_error, cmd_family, failure_keys, preview, meta_json
        FROM frames
        ORDER BY created_ms ASC, rowid ASC
        LIMIT 500
      `).all() as Array<{
        canonical_id: string;
        tool: string | null;
        is_error: number;
        cmd_family: string | null;
        failure_keys: string | null;
        preview: string;
        meta_json: string;
      }>;
      if (rows.length === 0) return undefined;
      const mutatedFiles = new Set<string>();
      const filesReadSet = new Set<string>();
      let readCallCount = 0;
      let diffsCount = 0;
      let toolErrors = 0;
      const nonZeroBashExits: Array<{ seq: number; cmd: string; exitCode: number }> = [];
      const testsObserved = { passed: 0, failed: 0, lastExitCode: null as number | null };
      let seq = 0;
      for (const r of rows) {
        seq++;
        if (r.is_error) toolErrors++;
        if (!r.is_error && r.tool === "read") {
          readCallCount++;
          for (const hm of String(r.preview ?? "").matchAll(/\[([^\]#\s]+)#/g)) {
            if (hm[1]) filesReadSet.add(hm[1]);
          }
        }
        if (r.tool === "diff" || ((r.tool === "bash" || r.tool === "jobs") && /\bgit\s+diff\b/i.test(String(r.cmd_family || r.preview || "")))) {
          diffsCount++;
        }
        if (!r.is_error && (r.tool === "edit" || r.tool === "write")) {
          for (const hm of String(r.preview ?? "").matchAll(/\[([^\]#\s]+)#/g)) {
            if (hm[1]) mutatedFiles.add(hm[1]);
          }
        }
        if (r.tool === "bash" || r.tool === "jobs") {
          if (r.is_error) {
            nonZeroBashExits.push({ seq, cmd: r.cmd_family || r.tool, exitCode: 1 });
          }
          if (r.cmd_family) {
            testsObserved.lastExitCode = r.is_error ? 1 : 0;
            if (r.is_error) testsObserved.failed++;
            else testsObserved.passed++;
          }
        }
      }
      const baseRow = roDb.prepare("SELECT value FROM meta WHERE key = 'sessionBaseSha'").get() as { value?: string } | undefined;
      return {
        status: "verified",
        note: `T3 child FrameStore (${childId}, ${rows.length} frame${rows.length === 1 ? "" : "s"})`,
        ...(baseRow?.value ? { gitSha: baseRow.value.slice(0, 7) } : {}),
        mutatedFiles: [...mutatedFiles],
        filesRead: Math.max(filesReadSet.size, readCallCount),
        diffs: diffsCount,
        toolErrors,
        nonZeroBashExits,
        testsObserved,
      };
    } catch {
      return undefined;
    } finally {
      if (roDb) try { roDb.close(); } catch {}
    }
  };

  for (const cid of candidateIds) {
    const found = inspectCandidate(cid, false);
    if (found) return found;
  }
  // Scan frames root for most recently updated child claiming this parentSessionId
  try {
    const entries = readdirSync(framesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== "active-parents" && e.name !== parentStore.sessionKey)
      .map((e) => {
        const dbPath = join(framesRoot, e.name, "frames.sqlite");
        let mtimeMs = 0;
        try { mtimeMs = statSync(dbPath).mtimeMs; } catch {}
        return { name: e.name, mtimeMs };
      })
      .filter((e) => e.mtimeMs > 0)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of entries.slice(0, 12)) {
      const found = inspectCandidate(entry.name, true);
      if (found) return found;
    }
  } catch {}
  return undefined;
}
/** Strict byte-offset-0 `JEITO_ATTACH: h1, h2\n` single-hop frame expansion (never scans mid-body). */
export async function expandByteZeroJeitoAttach(
  text: string,
  store: FrameStore,
  opts?: { maxBytes?: number },
): Promise<{ expanded: boolean; text: string; attachedHandles: string[]; error?: string }> {
  const raw = String(text ?? "");
  const m = /^JEITO_ATTACH:[ \t]*([^\r\n]+)(?:\r?\n|$)/.exec(raw);
  if (!m) return { expanded: false, text: raw, attachedHandles: [] };
  const handles = m[1]!
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (handles.length === 0) return { expanded: false, text: raw, attachedHandles: [] };
  const rest = raw.slice(m[0].length);
  try {
    const bundled = await store.bundle(rest, handles, opts);
    return { expanded: true, text: bundled, attachedHandles: handles };
  } catch (err) {
    return {
      expanded: false,
      text: raw,
      attachedHandles: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const TEST_CMD_RE = /\b(?:pytest|vitest|jest|mocha|rspec|unittest|cargo\s+test|go\s+test|node\s+(?:--[^\s]+\s+)*--test|(?:npm|pnpm|yarn|bun)\s+(?:--prefix\s+\S+\s+)?(?:run\s+)?test\b)/i;
const PASS_CLAIM_RE = /\b(?:all\s+(?:\d+\s+)?tests?\s+pass(?:ed|ing)?|tests?\s+(?:all\s+)?pass(?:ed|ing)|0\s+fail(?:ed|ures?)|build\s+(?:and\s+tests?\s+)?(?:green|pass(?:ed)?)|100%\s+pass(?:ed|ing)?)\b/i;

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && (b as any).type === "text" && typeof (b as any).text === "string") {
      parts.push((b as any).text);
    }
  }
  return parts.join("\n");
}

export interface SubagentReceiptOptions {
  /** Explicit controlled sessions root override for unit tests (never populated from untrusted message text). */
  sessionsDir?: string;
}

export function resolveAllowedSubagentSessionFile(
  sessionFile: string | undefined,
  options: SubagentReceiptOptions = {},
): { ok: true; realPath: string } | { ok: false; reason: string } {
  const raw = typeof sessionFile === "string" ? sessionFile.trim() : "";
  if (!raw || raw.includes("\0") || !existsSync(raw)) {
    return { ok: false, reason: "child sessionFile unavailable" };
  }
  let realFile: string;
  try {
    realFile = realpathSync(raw);
    if (!statSync(realFile).isFile()) {
      return { ok: false, reason: "child sessionFile is not a regular file" };
    }
  } catch {
    return { ok: false, reason: "child sessionFile unavailable" };
  }
  if (isSecretWorkspacePath(realFile)) {
    return { ok: false, reason: "child sessionFile refused (secret path)" };
  }

  const allowedRoots: string[] = [join(homedir(), ".pi", "agent", "sessions")];
  const envAgentDir = String(process.env.PI_CODING_AGENT_DIR ?? "").trim();
  if (envAgentDir && isAbsolute(envAgentDir)) {
    allowedRoots.push(join(envAgentDir, "sessions"));
  }
  if (options.sessionsDir && isAbsolute(options.sessionsDir)) {
    allowedRoots.push(options.sessionsDir);
  }

  for (const root of allowedRoots) {
    if (!existsSync(root)) continue;
    try {
      const realRoot = realpathSync(root);
      const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
      if (realFile.startsWith(prefix)) {
        return { ok: true, realPath: realFile };
      }
    } catch {}
  }
  return { ok: false, reason: "child sessionFile refused (outside allowed sessions dir)" };
}

/** Deterministically compute a 3-line Unforgeable Host Receipt + full un-abbreviated report from a child Pi session .jsonl. */
export function computeSubagentHostReceipt(
  sessionFile: string | undefined,
  reportedText: string,
  fallbackCwd?: string,
  options: SubagentReceiptOptions = {},
  metaHints?: { exitCode?: number; status?: string; isError?: boolean; timedOut?: boolean },
): { fullReportText: string; receipt: HostReceipt; abbreviated: boolean } {
  const safeReported = redactSecretsText(String(reportedText ?? ""));
  // Detect aborted/timed-out/non-zero subagent termination from host details or subagent exit banner
  const exitBannerMatch = /\bexited\s+(\d+)\s*\(([^)]+)\)/i.exec(safeReported);
  const inferredExitCode = typeof metaHints?.exitCode === "number" && Number.isInteger(metaHints.exitCode)
    ? metaHints.exitCode
    : (exitBannerMatch ? Number(exitBannerMatch[1]) : undefined);
  const inferredReason = exitBannerMatch?.[2]?.trim().toLowerCase() ?? "";
  const isAbortedOrTimedOut = Boolean(
    metaHints?.timedOut
    || metaHints?.status === "aborted"
    || metaHints?.status === "timeout"
    || metaHints?.status === "cancelled"
    || inferredExitCode === 143
    || inferredExitCode === 137
    || inferredExitCode === 130
    || /\b(?:timeout|aborted|killed|cancelled)\b/i.test(inferredReason)
    || /Request was aborted/i.test(safeReported),
  );
  const isFailedExit = !isAbortedOrTimedOut && Boolean(
    metaHints?.isError
    || metaHints?.status === "failed"
    || metaHints?.status === "error"
    || (typeof inferredExitCode === "number" && inferredExitCode !== 0),
  );
  const applyExitStatus = (rec: HostReceipt): HostReceipt => {
    if (isAbortedOrTimedOut) {
      const exitNote = typeof inferredExitCode === "number" ? `exit ${inferredExitCode}` : "aborted";
      return {
        ...rec,
        status: "aborted",
        ...(typeof inferredExitCode === "number" ? { exitCode: inferredExitCode } : {}),
        note: rec.note ? `${exitNote}; ${rec.note}` : exitNote,
      };
    }
    if (isFailedExit) {
      const exitNote = typeof inferredExitCode === "number" ? `exit ${inferredExitCode}` : "failed";
      return {
        ...rec,
        status: "failed",
        ...(typeof inferredExitCode === "number" ? { exitCode: inferredExitCode } : {}),
        note: rec.note ? `${exitNote}; ${rec.note}` : exitNote,
      };
    }
    return rec;
  };
  const checked = resolveAllowedSubagentSessionFile(sessionFile, options);
  if (!checked.ok) {
    return {
      fullReportText: safeReported,
      abbreviated: Buffer.byteLength(safeReported, "utf8") > 16_000,
      receipt: applyExitStatus({
        status: "partial",
        note: checked.reason,
        mutatedFiles: [],
        toolErrors: 0,
        nonZeroBashExits: [],
        testsObserved: { passed: 0, failed: 0, lastExitCode: null },
      }),
    };
  }
  const safeSessionFile = checked.realPath;

  let rawJsonl = "";
  try {
    const st = statSync(safeSessionFile);
    const maxTail = 10 * 1024 * 1024;
    if (st.size <= maxTail) {
      rawJsonl = readFileSync(safeSessionFile, "utf8");
    } else {
      const readLen = 4 * 1024 * 1024;
      const fd = openSync(safeSessionFile, "r");
      try {
        const buf = Buffer.alloc(readLen);
        const n = readSync(fd, buf, 0, readLen, st.size - readLen);
        const chunk = buf.subarray(0, n).toString("utf8");
        const firstNl = chunk.indexOf("\n");
        rawJsonl = firstNl >= 0 ? chunk.slice(firstNl + 1) : chunk;
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    return {
      fullReportText: safeReported,
      abbreviated: Buffer.byteLength(safeReported, "utf8") > 16_000,
      receipt: applyExitStatus({
        status: "partial",
        note: "failed reading child sessionFile",
        mutatedFiles: [],
        toolErrors: 0,
        nonZeroBashExits: [],
        testsObserved: { passed: 0, failed: 0, lastExitCode: null },
      }),
    };
  }

  let sessionCwd: string | undefined = fallbackCwd;
  let model: string | undefined;
  let lastAssistantText = "";
  const toolCallsById = new Map<string, { name: string; args: any; seq: number }>();
  const mutatedSet = new Set<string>();
  const readFilesSet = new Set<string>();
  let readCallCount = 0;
  let diffsCount = 0;
  let toolErrors = 0;
  let callSeq = 0;
  const nonZeroBashExits: Array<{ seq: number; cmd: string; exitCode: number }> = [];
  const testsObserved = { passed: 0, failed: 0, lastExitCode: null as number | null };

  for (const rawLine of rawJsonl.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    let entry: any;
    try { entry = JSON.parse(rawLine); } catch { continue; }
    if (entry?.type === "session" && typeof entry.cwd === "string" && entry.cwd) {
      sessionCwd = entry.cwd;
      continue;
    }
    if (entry?.type === "model_change") {
      const prov = typeof entry.provider === "string" ? entry.provider : "";
      const mod = typeof entry.modelId === "string" ? entry.modelId : "";
      if (mod) model = prov ? `${prov}/${mod}` : mod;
      continue;
    }
    if (entry?.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    const role = String(msg.role ?? "");
    if (role === "assistant") {
      const txt = extractTextBlocks(msg.content).trim();
      if (txt) lastAssistantText = txt;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && block.type === "toolCall" && typeof block.name === "string") {
            callSeq++;
            if (typeof block.id === "string") {
              toolCallsById.set(block.id, { name: block.name, args: block.arguments ?? {}, seq: callSeq });
            }
          }
        }
      }
    } else if (role === "toolResult") {
      const callInfo = typeof msg.toolCallId === "string" ? toolCallsById.get(msg.toolCallId) : undefined;
      const toolName = String(msg.toolName ?? callInfo?.name ?? "unknown");
      const resText = extractTextBlocks(msg.content);
      const isErr = Boolean(msg.isError || msg.structuredContent?.ok === false);
      if (isErr) toolErrors++;

      if (!isErr && toolName === "read") {
        readCallCount++;
        if (typeof callInfo?.args?.path === "string" && callInfo.args.path.trim()) {
          readFilesSet.add(callInfo.args.path.trim().split(/[:?#]/, 1)[0]!);
        }
        if (Array.isArray(callInfo?.args?.paths)) {
          for (const p of callInfo.args.paths) {
            if (typeof p === "string" && p.trim()) readFilesSet.add(p.trim().split(/[:?#]/, 1)[0]!);
          }
        }
        for (const hm of resText.matchAll(/\[([^\]#\s]+)#/g)) {
          if (hm[1]) readFilesSet.add(hm[1]);
        }
      }
      if (toolName === "diff") {
        diffsCount++;
      } else if ((toolName === "bash" || toolName === "jobs" || toolName === "sh") && /\bgit\s+diff\b/i.test(String(callInfo?.args?.command ?? callInfo?.args?.cmd ?? ""))) {
        diffsCount++;
      }

      if (!isErr && (toolName === "edit" || toolName === "write")) {
        const scFiles = msg.structuredContent?.files ?? msg.details?.files;
        if (Array.isArray(scFiles)) {
          for (const f of scFiles) {
            if (typeof f?.path === "string" && f.path) mutatedSet.add(f.path);
          }
        }
        if (typeof msg.structuredContent?.path === "string") mutatedSet.add(msg.structuredContent.path);
        if (typeof callInfo?.args?.path === "string") mutatedSet.add(callInfo.args.path);
        if (typeof callInfo?.args?.input === "string") {
          for (const hm of callInfo.args.input.matchAll(/^\[([^\]#\r\n]+)#[^\]]+\]/gm)) {
            if (hm[1]) mutatedSet.add(hm[1].trim());
          }
        }
      }

      if (toolName === "bash" || toolName === "jobs" || toolName === "sh") {
        const directExit = msg.details?.exitCode ?? msg.structuredContent?.exitCode;
        let exitCode: number | undefined;
        if (typeof directExit === "number" && Number.isInteger(directExit)) {
          exitCode = directExit;
        } else {
          const em = /\bEXIT\s+(\d+)\b/.exec(resText);
          if (em) exitCode = Number(em[1]);
          else if (isErr) exitCode = 1;
        }
        const cmdStr = redactSecretsText(String(callInfo?.args?.command ?? callInfo?.args?.cmd ?? "").replace(/\s+/g, " ").trim()).slice(0, 100);
        if (exitCode !== undefined && exitCode !== 0) {
          nonZeroBashExits.push({ seq: callInfo?.seq ?? callSeq, cmd: cmdStr || toolName, exitCode });
        }
        if (cmdStr && TEST_CMD_RE.test(cmdStr) && exitCode !== undefined) {
          testsObserved.lastExitCode = exitCode;
          if (exitCode === 0) testsObserved.passed++;
          else testsObserved.failed++;
        }
      }
    }
  }

  let gitSha: string | undefined;
  let diffStat: string | undefined;
  if (sessionCwd && existsSync(sessionCwd)) {
    try {
      gitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: sessionCwd,
        encoding: "utf8",
        timeout: 1200,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined;
      diffStat = execFileSync("git", ["diff", "--shortstat"], {
        cwd: sessionCwd,
        encoding: "utf8",
        timeout: 1200,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || "clean";
    } catch {}
  }

  const fullReportText = redactSecretsText(lastAssistantText.length > safeReported.length ? lastAssistantText : safeReported);
  const abbreviated =
    lastAssistantText.length > safeReported.length + 64
    || Buffer.byteLength(fullReportText, "utf8") > 16_000
    || /\b(?:abbreviated|truncated\s+at\s+\d+|omitted\s+\d+\s+(?:chars|bytes))\b/i.test(safeReported);

  let claimMismatch: string | undefined;
  if (PASS_CLAIM_RE.test(fullReportText)) {
    if (testsObserved.lastExitCode !== null && testsObserved.lastExitCode !== 0) {
      claimMismatch = `report claims tests passed, but latest test exited ${testsObserved.lastExitCode}`;
    } else if (nonZeroBashExits.length > 0 && testsObserved.passed === 0) {
      const lastFail = nonZeroBashExits[nonZeroBashExits.length - 1]!;
      claimMismatch = `report claims pass/green, but child bash recorded EXIT ${lastFail.exitCode} (${lastFail.cmd})`;
    }
  }

  return {
    fullReportText,
    abbreviated,
    receipt: applyExitStatus({
      status: "verified",
      ...(model ? { model } : {}),
      ...(gitSha ? { gitSha } : {}),
      ...(diffStat ? { diffStat } : {}),
      mutatedFiles: [...mutatedSet],
      filesRead: Math.max(readFilesSet.size, readCallCount),
      diffs: diffsCount,
      toolErrors,
      nonZeroBashExits,
      testsObserved,
      ...(claimMismatch ? { claimMismatch } : {}),
    }),
  };
}

export function isTelemetryUnavailableReceipt(receipt: HostReceipt): boolean {
  return receipt.status === "partial"
    && receipt.mutatedFiles.length === 0
    && receipt.toolErrors === 0
    && receipt.nonZeroBashExits.length === 0
    && receipt.testsObserved.passed === 0
    && receipt.testsObserved.failed === 0
    && receipt.testsObserved.lastExitCode === null;
}

export function formatHostReceiptFooter(
  receipt: HostReceipt,
  meta: FrameMeta,
  opts: { abbreviated?: boolean; includeVerificationState?: boolean; missingDoubtsNote?: boolean; reportText?: string; reportBytes?: number } = {},
): string {
  const shaPart = receipt.gitSha ? `sha=${receipt.gitSha}` : "sha=n/a";
  const diffPart = receipt.diffStat ? `diff=${receipt.diffStat}` : "diff=n/a";
  const mutList = receipt.mutatedFiles.length > 0
    ? `${receipt.mutatedFiles.length} (${receipt.mutatedFiles.slice(0, 5).join(", ")}${receipt.mutatedFiles.length > 5 ? ", …" : ""})`
    : "0";
  const exitList = receipt.nonZeroBashExits.length > 0
    ? `${receipt.nonZeroBashExits.length} (${receipt.nonZeroBashExits.slice(-3).map((e) => `EXIT ${e.exitCode}: ${e.cmd}`).join("; ")})`
    : "0";
  const testPart = `${receipt.testsObserved.passed}pass/${receipt.testsObserved.failed}fail` +
    (receipt.testsObserved.lastExitCode !== null ? ` (lastExit=${receipt.testsObserved.lastExitCode})` : "");
  const aliasSlug = meta.slug ? `sa:${meta.slug}` : meta.canonicalId;
  const telemetryUnavailable = isTelemetryUnavailableReceipt(receipt);
  const effectiveReportBytes = opts.reportBytes
    ?? (typeof opts.reportText === "string" ? Buffer.byteLength(opts.reportText, "utf8") : (typeof meta.bytes === "number" ? meta.bytes : 0));
  const missingSelfEval = opts.missingDoubtsNote === true
    || (typeof opts.reportText === "string" && effectiveReportBytes > 1536 && !hasExplicitSelfEvalOrDoubts(opts.reportText));
  const hasToolErrors = (receipt.toolErrors ?? 0) > 0;
  const needsReview = hasToolErrors || missingSelfEval;
  const warningBanner = needsReview
    ? (missingSelfEval
        ? `[⚠ toolErrors=${receipt.toolErrors} | self-eval or doubts missing — verify raw claims / resume child before trusting]`
        : `[⚠ toolErrors=${receipt.toolErrors} — verify raw claims / resume child before trusting]`)
    : undefined;
  const coveragePrefix = ((receipt.filesRead ?? 0) > 0 || (receipt.diffs ?? 0) > 0)
    ? `filesRead=${receipt.filesRead ?? 0} | diffs=${receipt.diffs ?? 0} | `
    : "";
  const statusPart = receipt.claimMismatch
    ? `⚠ CLAIM MISMATCH: ${receipt.claimMismatch}`
    : receipt.status === "aborted"
      ? `status=aborted${typeof receipt.exitCode === "number" ? ` (exit ${receipt.exitCode})` : ""}`
      : receipt.status === "failed"
        ? `status=failed${typeof receipt.exitCode === "number" ? ` (exit ${receipt.exitCode})` : ""}`
        : needsReview
          ? `status=needs-review (toolErrors=${receipt.toolErrors}${missingSelfEval ? ", missing self-eval/doubts" : ""})`
          : telemetryUnavailable
            ? (opts.abbreviated ? "abbreviated" : "ok")
            : (receipt.status === "partial" && receipt.note ? `partial (${receipt.note})` : "ok");

  const lines = telemetryUnavailable
    ? [
        `[Host receipt: ${opts.abbreviated ? "partial" : "done"} | telemetry=unavailable${receipt.note ? ` (${receipt.note})` : ""}]`,
        `[Host receipt: handle=${meta.canonicalId} (alias ${aliasSlug}, sa:last) | ${statusPart}]`,
      ]
    : [
        `[Host receipt: ${receipt.status} | ${shaPart} | ${diffPart} | mutated=${mutList}]`,
        `[Host receipt: ${coveragePrefix}toolErrors=${receipt.toolErrors} | nonZeroBashExits=${exitList} | tests=${testPart}]`,
        `[Host receipt: handle=${meta.canonicalId} (alias ${aliasSlug}, sa:last) | ${statusPart}]`,
      ];
  if (opts.includeVerificationState) {
    let mutState: string;
    let testState: string;
    let exitState: string;
    if (telemetryUnavailable) {
      mutState = "[UNVERIFIED]";
      testState = "[UNVERIFIED]";
      exitState = "[UNVERIFIED]";
    } else {
      mutState = receipt.status === "aborted" || receipt.status === "failed"
        ? "[does not hold]"
        : "[holds]";
      testState = receipt.claimMismatch || receipt.testsObserved.failed > 0 || (receipt.testsObserved.lastExitCode !== null && receipt.testsObserved.lastExitCode !== 0)
        ? "[does not hold]"
        : (receipt.testsObserved.passed > 0 && receipt.testsObserved.lastExitCode === 0 ? "[holds]" : "[UNVERIFIED]");
      exitState = receipt.nonZeroBashExits.length > 0
        ? "[does not hold]"
        : (receipt.status === "verified" ? "[holds]" : "[UNVERIFIED]");
    }
    lines.push(`[Verification: mutations=${mutState} | tests=${testState} | exits=${exitState}]`);
  }
  if (warningBanner) {
    lines.push(warningBanner);
  }
  lines.push("[Helper claim — NOT founder authority: verify raw claims or challenge weak 'why' before adopting]");
  if (opts.missingDoubtsNote) {
    lines.push("⚠ Note: no explicit Doubts/Fragile-Seams section in report");
  }
  if (opts.abbreviated && meta.blobPath) {
    lines.push(`(Full un-abbreviated report: ${meta.blobPath} | spill.slice("${aliasSlug}", 1, 120))`);
  }
  return lines.join("\n");
}

export const SUBAGENT_AUTO_FOLD_CHARS = 3500;
const MD_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const MD_TABLE_SEP_RE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const DOUBTS_OR_SEAMS_RE = /\b(?:honest\s+counter[- ]check|almost\s+cut|discarded\s+(?:rivals?|options?|paths?)|self[- ]honest|self[- ]eval(?:uation)?|open\s+doubts?|what\s+i\s+did(?:n't|\s+not)\s+do|doubts?|fragile\s+seams?|risks?|caveats?|limitations?|unresolved|rejected\s+shortcuts?|trade-?offs?|weaknesses?|edge[- ]cases?|uncertaint(?:y|ies)|self[- ]retrospect)\b/i;

/** Detect whether a subagent report includes an explicit self-critique / doubts section. */
export function hasExplicitSelfEvalOrDoubts(markdown: string): boolean {
  if (!markdown || typeof markdown !== "string") return false;
  const index = parseMarkdownSectionAndTableIndex(markdown);
  if (index.hasDoubtsSection) return true;
  return /(?:^|\n)\s*(?:[-*]\s*)?(?:#{1,6}\s+|\*\*)?[^\n]*(?:self[- ]honest|self[- ]eval(?:uation)?|open\s+doubts?|what\s+i\s+did(?:n't|\s+not)\s+do|fragile\s+seams?|self[- ]retrospect)[^\n]*/i.test(markdown);
}

/** Parse headings and intact Markdown tables (ignoring fenced code blocks) into a 1-based line-range map. */
export function parseMarkdownSectionAndTableIndex(markdown: string): MarkdownSectionIndex {
  const lines = splitLogicalLines(markdown);
  const totalLines = lines.length;
  const rawHeadings: Array<{ level: number; heading: string; startLine: number }> = [];
  const tables: MarkdownTableSpan[] = [];
  const fenceState = { inFence: false, fenceChar: "", fenceLen: 0 };

  for (let i = 0; i < totalLines; i++) {
    const line = lines[i]!;
    if (advanceFenceState(line, fenceState)) continue;
    if (fenceState.inFence) continue;

    const hm = MD_HEADING_RE.exec(line);
    if (hm) {
      rawHeadings.push({
        level: hm[1]!.length,
        heading: hm[2]!.trim(),
        startLine: i + 1,
      });
      continue;
    }

    // Markdown table: header row containing `|` followed immediately by a separator row
    if (
      i + 1 < totalLines
      && line.includes("|")
      && MD_TABLE_SEP_RE.test(lines[i + 1]!)
    ) {
      const startLine = i + 1;
      const headerCols = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      let endIdx = i + 1;
      let rowCount = 0;
      while (endIdx + 1 < totalLines) {
        const nextLine = lines[endIdx + 1]!;
        if (!nextLine.trim() || !nextLine.includes("|") || /^\s*(`{3,}|~{3,})/.test(nextLine) || MD_HEADING_RE.test(nextLine)) {
          break;
        }
        endIdx++;
        rowCount++;
      }
      tables.push({
        startLine,
        endLine: endIdx + 1,
        rowCount,
        columns: headerCols.length,
        headerPreview: headerCols.slice(0, 4).join(" | ").slice(0, 80),
      });
      i = endIdx;
    }
  }

  const sections: MarkdownSectionSpan[] = rawHeadings.map((h, idx) => {
    let endLine = totalLines;
    for (let j = idx + 1; j < rawHeadings.length; j++) {
      if (rawHeadings[j]!.level <= h.level) {
        endLine = rawHeadings[j]!.startLine - 1;
        break;
      }
    }
    if (endLine < h.startLine) endLine = h.startLine;
    return {
      level: h.level,
      heading: h.heading,
      startLine: h.startLine,
      endLine,
      tables: [],
    };
  });
  // Attach each table strictly to its innermost (most specific) enclosing section
  for (const t of tables) {
    let owner: MarkdownSectionSpan | undefined;
    for (const sec of sections) {
      if (t.startLine >= sec.startLine && t.endLine <= sec.endLine) {
        if (!owner || sec.level >= owner.level || (sec.endLine - sec.startLine) < (owner.endLine - owner.startLine)) {
          owner = sec;
        }
      }
    }
    if (owner) owner.tables.push(t);
  }

  const hasBriefTag = /<brief>[\s\S]*?<\/brief>/i.test(markdown);
  const hasDoubtsSection = sections.some((s) => DOUBTS_OR_SEAMS_RE.test(s.heading))
    || /(?:^|\n)\s*(?:[-*]\s*)?\*\*[^*\n]*(?:doubts?|fragile\s+seams?|risks?|caveats?|limitations?|unresolved|rejected\s+shortcuts?|trade-?offs?|self[- ]retrospect)[^*\n]*\*\*/i.test(markdown);

  return { totalLines, sections, tables, hasBriefTag, hasDoubtsSection };
}

/** Format a compact, line-addressed Section & Table TOC for a saved subagent report. */
export function formatMarkdownSectionToc(index: MarkdownSectionIndex, maxEntries = 18): string {
  const lines: string[] = [];
  const attachedTables = new Set<MarkdownTableSpan>();
  for (const sec of index.sections.slice(0, maxEntries)) {
    const hashes = "#".repeat(Math.min(4, Math.max(1, sec.level)));
    const tableNote = sec.tables.length > 0
      ? " · " + sec.tables.map((t) => `Table (${t.rowCount} rows) [L${t.startLine}..${t.endLine}]`).join(", ")
      : "";
    for (const t of sec.tables) attachedTables.add(t);
    lines.push(`${hashes} ${sec.heading} [L${sec.startLine}..${sec.endLine}]${tableNote}`);
  }
  if (index.sections.length > maxEntries) {
    lines.push(`… (+${index.sections.length - maxEntries} more sections)`);
  }
  const orphanTables = index.tables.filter((t) => !attachedTables.has(t));
  for (const t of orphanTables.slice(0, 6)) {
    lines.push(`Table (${t.rowCount} rows${t.headerPreview ? `: ${t.headerPreview}` : ""}) [L${t.startLine}..${t.endLine}]`);
  }
  return lines.join("\n");
}

/**
 * Extract an intact <=maxLines brief from a subagent report:
 * - Prefers an explicit `<brief>...</brief>` block.
 * - Otherwise builds an intact Lead Summary + Recommendations excerpt.
 * - NEVER slices inside a Markdown table or fenced code block!
 */
export function extractSubagentBrief(
  fullReportText: string,
  aliasSlug: string,
  opts: { maxLines?: number; index?: MarkdownSectionIndex } = {},
): { briefText: string; fromBriefTag: boolean } {
  const maxLines = Math.max(8, Math.min(40, opts.maxLines ?? 30));
  const raw = String(fullReportText ?? "");
  const index = opts.index ?? parseMarkdownSectionAndTableIndex(raw);

  const tableSafeSlice = (text: string, lineCap: number, tableList: MarkdownTableSpan[], lineOffset = 0, charCap = 1800): string => {
    const srcLines = splitLogicalLines(text);
    const out: string[] = [];
    let usedChars = 0;
    const fenceState = { inFence: false, fenceChar: "", fenceLen: 0 };
    let fenceStartOutIdx = -1;
    for (let i = 0; i < srcLines.length; i++) {
      if (out.length >= lineCap || usedChars >= charCap) break;
      const absLine = i + 1 + lineOffset;
      const table = tableList.find((t) => t.startLine === absLine);
      if (table) {
        const tableLen = table.endLine - table.startLine + 1;
        if (tableLen <= 6 && out.length + tableLen <= lineCap) {
          for (let tl = table.startLine; tl <= table.endLine; tl++) {
            const rowStr = srcLines[tl - 1 - lineOffset] ?? "";
            out.push(rowStr);
            usedChars += rowStr.length + 1;
          }
        } else {
          const note = `*(Table (${table.rowCount} rows) at L${table.startLine}..${table.endLine} — pull intact via read("${aliasSlug}:${table.startLine}..${table.endLine}"))*`;
          out.push(note);
          usedChars += note.length + 1;
        }
        i = Math.max(i, table.endLine - 1 - lineOffset);
        continue;
      }
      let line = srcLines[i]!;
      const wasInFence = fenceState.inFence;
      if (advanceFenceState(line, fenceState)) {
        if (!wasInFence && fenceState.inFence) fenceStartOutIdx = out.length;
        else if (wasInFence && !fenceState.inFence) fenceStartOutIdx = -1;
      }
      if (!fenceState.inFence && line.length > 360) {
        line = `${line.slice(0, 357).trimEnd()}…`;
      }
      if (usedChars + line.length + 1 > charCap && out.length > 0) {
        break;
      }
      out.push(line);
      usedChars += line.length + 1;
    }
    if (fenceState.inFence && fenceStartOutIdx >= 0) {
      out.splice(fenceStartOutIdx);
    }
    return out.join("\n").trim();
  };

  // Prefer explicit <brief>...</brief>
  const briefMatch = /<brief>\s*([\s\S]*?)\s*<\/brief>/i.exec(raw);
  if (briefMatch && briefMatch[1] && briefMatch[1].trim()) {
    const inner = briefMatch[1].trim();
    const innerIndex = parseMarkdownSectionAndTableIndex(inner);
    return {
      briefText: tableSafeSlice(inner, maxLines, innerIndex.tables, 0),
      fromBriefTag: true,
    };
  }

  // Otherwise: intact Lead Summary + optional Recommendation/Doubts tail without slicing tables
  const lead = tableSafeSlice(raw, Math.min(maxLines, 22), index.tables, 0);
  const honestySec = [...index.sections].reverse().find((s) =>
    /\b(?:honest\s+counter[- ]check|almost\s+cut|discarded|open\s+doubts?|fragile\s+seams?)\b/i.test(s.heading)
    && s.startLine > 22,
  );
  const recSec = honestySec ?? index.sections.find((s) =>
    /\b(?:recommendation|verdict|conclusion|next\s+step)\b/i.test(s.heading)
    && s.startLine > 22,
  );
  if (recSec) {
    const allLines = splitLogicalLines(raw);
    const recChunk = allLines.slice(recSec.startLine - 1, recSec.endLine).join("\n");
    const remBudget = Math.max(10, maxLines - lead.split(/\r?\n/).length - 1);
    const recSafe = tableSafeSlice(recChunk, remBudget, recSec.tables, recSec.startLine - 1);
    if (recSafe) {
      return { briefText: `${lead}\n\n${recSafe}`, fromBriefTag: false };
    }
  }
  return { briefText: lead, fromBriefTag: false };
}

/** Build the >3.5 KB auto-folded subagent return envelope (zero mid-row chopped tables). */
export function formatFoldedSubagentEnvelope(params: {
  agentName: string;
  fullReportText: string;
  meta: FrameMeta;
  receipt: HostReceipt;
  abbreviated: boolean;
}): string {
  const { agentName, fullReportText, meta, receipt, abbreviated } = params;
  const aliasSlug = meta.slug ? `sa:${meta.slug}` : meta.canonicalId;
  const index = meta.sectionIndex ?? parseMarkdownSectionAndTableIndex(fullReportText);
  const fullBytes = Buffer.byteLength(fullReportText, "utf8");
  const { briefText, fromBriefTag } = extractSubagentBrief(fullReportText, aliasSlug, { maxLines: 30, index });
  const toc = formatMarkdownSectionToc(index);
  const missingDoubtsNote = !index.hasDoubtsSection;
  const footer = formatHostReceiptFooter(receipt, meta, {
    abbreviated,
    includeVerificationState: true,
    missingDoubtsNote,
    reportText: fullReportText,
    reportBytes: fullBytes,
  });

  const parts: string[] = [
    `[Subagent "${agentName}" auto-folded (${formatEvidenceSize(fullBytes)}, ${index.totalLines}L) → saved intact at ${aliasSlug}]`,
    fromBriefTag ? `### Brief (<brief>)\n${briefText}` : `### Lead Summary (intact, <=30L)\n${briefText}`,
  ];
  if (toc) {
    parts.push(
      `### Intact Section & Table Index\n${toc}\nPull any section intact: read("${aliasSlug}:Lstart..Lend") or {{@${aliasSlug}:Lstart..Lend}}`,
    );
  } else {
    parts.push(`Pull full report intact: read("${aliasSlug}:1..120") or {{@${aliasSlug}:1..120}}`);
  }
  parts.push(footer);
  return parts.join("\n\n");
}
