// Pure codemode source pre-processing shared by the Shell adapter and its tests:
// whole-block fence stripping, // @patch cm-N[#HASH] expansion against saved cells, and
// the numbered failure excerpt. No session or process state lives here.
import { createHash } from "node:crypto";
import ts from "typescript";
import { transpileCodemodeRawLiterals } from "./codemode-raw-literals.ts";

const PATCH_DIRECTIVE = /^[ \t]*\/\/[ \t]*@patch(?:[ \t]+(_last|last|cm-[A-Za-z0-9][A-Za-z0-9._-]*))?(?:[ \t]*:(\d+(?:(?:\.\.|-)\d+)?(?:,\d+(?:(?:\.\.|-)\d+)?)*))?(?:[ \t]*#([0-9A-Fa-f]{6,16}))?[ \t]*(?:\r?\n|$)/;
const INCLUDE_DIRECTIVE_LINE = /^[ \t]*\/\/[ \t]*@include[ \t]+(_last|last|cm-[A-Za-z0-9][A-Za-z0-9._-]*)(?::(\d+(?:(?:\.\.|-)\d+)?(?:,\d+(?:(?:\.\.|-)\d+)?)*))?[ \t]*$/;
const OPTIONS_LINE = /^[ \t]*\/\/ @options:/;
const FENCED_BLOCK = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/;
const REPLACE_LINE = /^[ \t]*REPLACE[ \t]+(\d+)(?:[ \t]*(?:\.\.|-)[ \t]*(\d+))?[ \t]*:[ \t]*$/;
const REPLACE_MATCH_LINE = /^[ \t]*REPLACE[ \t]+MATCH[ \t]*:[ \t]*$/;
const DELETE_LINE = /^[ \t]*DELETE[ \t]+(\d+)(?:[ \t]*(?:\.\.|-)[ \t]*(\d+))?[ \t]*(?::[ \t]*)?$/;
const INSERT_LINE = /^[ \t]*INSERT[ \t]+(BEFORE|AFTER)[ \t]+(\d+)[ \t]*:[ \t]*$/;
const DIRECTIVE_HEADER = /^[ \t]*(?:REPLACE|DELETE|INSERT)[ \t]+/;
const ERROR_LINE = /(?:(?:codemode\.js|<input>):(\d+)|\bopened at line (\d+)\b|cm-exec-[^:\s)]+:(\d+)|\bcm-[A-Za-z0-9._-]+\.(?:ts|js|mjs):(\d+)|File "[^"]*cm-exec-[^"]+\.py", line (\d+))/;

type PatchHunk =
  | { op: "replace" | "delete"; start: number; end: number; rows?: string[] }
  | { op: "insert"; side: "before" | "after"; at: number; rows: string[] };

/** Strip one outer fence only when the ENTIRE trimmed code is a single fenced block. */
export function stripOuterFence(code: string): string {
  if (typeof code !== "string") return code;
  const fenced = FENCED_BLOCK.exec(code.trim());
  if (!fenced) return code;
  // Reject multi-block inputs where an inner closing fence sits inside the match.
  if (/^[ \t]*```[ \t]*$/m.test(fenced[1])) return code;
  return fenced[1];
}

/** Deterministic 8-char uppercase hex hash of a saved cell's source bytes. */
export function computeCellHash(code: string): string {
  return createHash("sha256").update(String(code ?? ""), "utf8").digest("hex").slice(0, 8).toUpperCase();
}

/** The cm-N cell id (or "_last" for bare `// @patch` / `// @patch last`) when the code starts with a patch directive, else null. */
export function codemodePatchCellId(code: string): string | null {
  const match = typeof code === "string" ? PATCH_DIRECTIVE.exec(code) : null;
  if (!match) return null;
  const raw = match[1];
  return !raw || raw === "last" ? "_last" : raw;
}

/** Optional expected #HASH suffix on `// @patch cm-N#HASH` (or `// @patch cm-N #HASH`), else null. */
export function codemodePatchExpectedHash(code: string): string | null {
  const match = typeof code === "string" ? PATCH_DIRECTIVE.exec(code) : null;
  return match?.[3] ? match[3].toUpperCase() : null;
}

export interface LineRangeSpan {
  start: number;
  end: number;
}

/** Parse a 1-based range spec like `10..30` or `1..5,10..30` into sorted inclusive spans. */
export function parseLineRangeSpec(spec: string, totalLines: number, label = "cell"): LineRangeSpan[] {
  const parts = String(spec ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error(`Invalid line range spec ${JSON.stringify(spec)} for ${label}`);
  const spans: LineRangeSpan[] = [];
  for (const part of parts) {
    const m = /^(\d+)(?:(?:\.\.|-)(\d+))?$/.exec(part);
    if (!m) throw new Error(`Invalid line range segment ${JSON.stringify(part)} for ${label}`);
    const start = Number(m[1]);
    const rawEnd = m[2] !== undefined ? Number(m[2]) : start;
    if (!Number.isInteger(start) || !Number.isInteger(rawEnd) || start < 1 || start > totalLines || rawEnd < start) {
      throw new Error(`Range ${part} is out of bounds; ${label} has ${totalLines} line${totalLines === 1 ? "" : "s"}`);
    }
    const end = Math.min(rawEnd, totalLines);
    spans.push({ start, end });
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LineRangeSpan[] = [spans[0]!];
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = spans[i]!;
    if (cur.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * SparseCellView preserves exact original 1-based line coordinates across selected line ranges
 * (e.g. `cm-3:10..30` or `cm-3:1..5,10..30`) so REPLACE N:, INSERT AFTER N:, and REPLACE MATCH:
 * all address original line numbers with zero mental offset math.
 */
export class SparseCellView {
  readonly cellId: string;
  readonly fullLines: readonly string[];
  readonly spans: readonly LineRangeSpan[];
  readonly rangeSpec: string;

  constructor(cellId: string, fullLines: readonly string[], spans: readonly LineRangeSpan[]) {
    this.cellId = cellId;
    this.fullLines = fullLines;
    this.spans = spans;
    this.rangeSpec = spans.map((s) => (s.start === s.end ? `${s.start}` : `${s.start}..${s.end}`)).join(",");
  }

  containsLine(line: number): boolean {
    return this.spans.some((s) => line >= s.start && line <= s.end);
  }

  containsRange(start: number, end: number): boolean {
    return this.spans.some((s) => start >= s.start && end <= s.end);
  }

  findMatchLines(oldLines: readonly string[]): number[] {
    const matches: number[] = [];
    for (const span of this.spans) {
      const sliceStartIdx = span.start - 1;
      const sliceEndIdx = span.end - 1;
      for (let i = sliceStartIdx; i <= sliceEndIdx - oldLines.length + 1; i++) {
        let matched = true;
        for (let j = 0; j < oldLines.length; j++) {
          if (this.fullLines[i + j] !== oldLines[j]) {
            matched = false;
            break;
          }
        }
        if (matched) matches.push(i + 1);
      }
    }
    return matches;
  }

  formatContext(actualHash: string, focusLine?: number): string {
    const rows: string[] = [];
    for (const span of this.spans) {
      const from = focusLine !== undefined && focusLine >= span.start && focusLine <= span.end
        ? Math.max(span.start, focusLine - 5)
        : span.start;
      const to = focusLine !== undefined && focusLine >= span.start && focusLine <= span.end
        ? Math.min(span.end, focusLine + 5)
        : Math.min(span.end, span.start + 15);
      for (let i = from; i <= to; i++) {
        rows.push(`${i}: ${clipExcerpt(this.fullLines[i - 1] ?? "")}`);
      }
    }
    return `[${this.cellId}:${this.rangeSpec}#${actualHash}]\n${rows.join("\n")}`;
  }
}

/** Extract parsed JSON from a leading `// @options: {...}` line, if present. */
export function extractCodemodeOptions(code: string): { timeoutMs?: number; raw?: Record<string, unknown> } {
  if (typeof code !== "string") return {};
  const firstLine = code.split(/\r?\n/, 1)[0] ?? "";
  const m = /^[ \t]*\/\/ @options:[ \t]*(\{[^\r\n]*\})[ \t]*$/.exec(firstLine);
  if (!m) return {};
  try {
    const parsed = JSON.parse(m[1]!);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rawMs = (parsed as any).timeout_ms ?? (parsed as any).timeoutMs;
    const timeoutMs = typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0 ? Math.floor(rawMs) : undefined;
    return { ...(timeoutMs !== undefined ? { timeoutMs } : {}), raw: parsed as Record<string, unknown> };
  } catch {
    return {};
  }
}

/** Single-hop expansion of standalone `// @include cm-N[:A..B]` lines inside codemode source. */
export function expandCodemodeIncludes(code: string, getCell: (id: string) => string | undefined): string {
  if (typeof code !== "string" || !code.includes("@include")) return code;
  const lines = code.split(/\r?\n/);
  let changed = false;
  const out: string[] = [];
  for (const line of lines) {
    const m = INCLUDE_DIRECTIVE_LINE.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const rawId = m[1]!;
    const cellId = rawId === "last" ? "_last" : rawId;
    const rangeSpec = m[2];
    const target = getCell?.(cellId);
    if (typeof target !== "string") {
      throw new Error(`Unknown codemode cell ${cellId} in // @include directive`);
    }
    const targetLines = target.split(/\r?\n/);
    if (rangeSpec) {
      const spans = parseLineRangeSpec(rangeSpec, targetLines.length, cellId);
      for (const span of spans) {
        for (let i = span.start; i <= span.end; i++) {
          out.push(targetLines[i - 1]!);
        }
      }
    } else {
      out.push(...targetLines);
    }
    changed = true;
  }
  return changed ? out.join("\n") : code;
}

export interface TouchedPatchHunk {
  op: "replace" | "delete" | "insert";
  start: number;
  end: number;
}

/**
 * Pre-exec JS/TS syntax gate for patched codemode cells (<1ms via TypeScript parser).
 * Leaves the existing saved cell uncorrupted on syntax errors and returns an exact ±5L culprit window.
 */
export function validatePatchedJsTsSyntax(code: string, cellId: string, touchedHunks?: readonly TouchedPatchHunk[]): void {
  const raw = String(code ?? "");
  const rawLines = raw.split(/\r?\n/);
  let transformed: string;
  try {
    transformed = transpileCodemodeRawLiterals(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Syntax error in patched ${cellId}: ${msg}`);
  }
  const checkLines = transformed.split(/\r?\n/).map((line) => {
    if (/^[ \t]*\/\/ @options:/.test(line)) return "";
    if (/^[ \t]*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+["'][^"']+["']|["'][^"']+["'])\s*;?[ \t]*$/.test(line)) {
      return "";
    }
    if (/^[ \t]*export\s+default\b/.test(line)) {
      return line.replace(/^([ \t]*)export\s+default\b/, "$1const __jeito_def__ =");
    }
    if (/^[ \t]*export\s+(?=(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\b)/.test(line)) {
      return line.replace(/^([ \t]*)export\s+/, "$1");
    }
    return line;
  });
  const wrapped = `async function __jeito_syntax_check__() {\n${checkLines.join("\n")}\n}\n`;
  const sf = ts.createSourceFile(`${cellId}.ts`, wrapped, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const parseDiagnostics: readonly ts.DiagnosticWithLocation[] = (sf as any).parseDiagnostics ?? [];
  if (parseDiagnostics.length === 0) return;
  const first = parseDiagnostics[0]!;
  const pos = typeof first.start === "number" ? sf.getLineAndCharacterOfPosition(first.start) : { line: 1, character: 0 };
  const errLine = Math.max(1, Math.min(rawLines.length, pos.line));
  const diagMsg = ts.flattenDiagnosticMessageText(first.messageText, " ");
  const from = Math.max(1, errLine - 5);
  const to = Math.min(rawLines.length, errLine + 5);
  const windowRows: string[] = [];
  for (let i = from; i <= to; i++) {
    windowRows.push(`${i === errLine ? ">" : " "} ${i}: ${clipExcerpt(rawLines[i - 1] ?? "")}`);
  }
  let boundaryBlock = "";
  if (Array.isArray(touchedHunks) && touchedHunks.length > 0) {
    const boundaryLines = new Set<number>();
    const hunkSummaries: string[] = [];
    for (const h of touchedHunks) {
      const s = Math.max(1, Math.min(rawLines.length, h.start));
      const e = Math.max(s, Math.min(rawLines.length, h.end));
      hunkSummaries.push(`${h.op} ${s === e ? `L${s}` : `L${s}..${e}`}`);
      for (const candidate of [s - 1, s, e, e + 1]) {
        if (candidate >= 1 && candidate <= rawLines.length && (candidate < from || candidate > to)) {
          boundaryLines.add(candidate);
        }
      }
    }
    const sorted = [...boundaryLines].sort((a, b) => a - b).slice(0, 12);
    if (sorted.length > 0) {
      const bRows = sorted.map((ln) => `  ${ln}: ${clipExcerpt(rawLines[ln - 1] ?? "")}`);
      boundaryBlock = `\nTouched hunk boundaries (${hunkSummaries.join(", ")}):\n${bRows.join("\n")}`;
    } else if (hunkSummaries.length > 0) {
      boundaryBlock = `\nTouched hunks: ${hunkSummaries.join(", ")}`;
    }
  }
  throw new Error(
    `Pre-exec syntax check rejected patch to ${cellId} (line ${errLine}:${pos.character + 1}): ${diagMsg}\n`
    + `Original ${cellId} was NOT modified. Culprit window (±5L):\n${windowRows.join("\n")}${boundaryBlock}`,
  );
}

export function formatPatchErrorContext(cellId: string, cellLines: string[], actualHash: string, focusLine?: number): string {
  const total = cellLines.length;
  if (total === 0) return `[${cellId}#${actualHash}]\n(empty cell)`;
  const center = focusLine !== undefined && Number.isFinite(focusLine)
    ? Math.max(1, Math.min(total, Math.floor(focusLine)))
    : 1;
  const from = Math.max(1, center - 5);
  const to = Math.min(total, center + 5);
  const rows: string[] = [];
  for (let i = from; i <= to; i++) {
    rows.push(`${i}: ${clipExcerpt(cellLines[i - 1] ?? "")}`);
  }
  return `[${cellId}#${actualHash}]\n${rows.join("\n")}`;
}

function guessClosestLineForText(needle: string, cellLines: string[]): number {
  const trimmed = String(needle ?? "").trim();
  if (!trimmed || cellLines.length === 0) return 1;
  const tokens = trimmed.split(/[^A-Za-z0-9_$]+/).filter((t) => t.length >= 2);
  let bestLine = 1;
  let bestScore = 0;
  for (let i = 0; i < cellLines.length; i++) {
    const line = cellLines[i] ?? "";
    if (line.includes(trimmed)) return i + 1;
    if (tokens.length === 0) continue;
    let score = 0;
    for (const tok of tokens) {
      if (line.includes(tok)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      bestLine = i + 1;
    }
  }
  return bestLine;
}

function guessFocusLineFromBody(body: string, cellLines: string[]): number {
  const lines = String(body ?? "").split(/\r?\n/);
  for (const line of lines) {
    const numMatch = /^[ \t]*(?:REPLACE|DELETE)[ \t]+(\d+)\b|^[ \t]*INSERT[ \t]+(?:BEFORE|AFTER)[ \t]+(\d+)\b/.exec(line);
    if (numMatch) {
      const n = Number(numMatch[1] ?? numMatch[2]);
      if (Number.isFinite(n) && n >= 1) return n;
    }
    if (line.startsWith("-")) {
      return guessClosestLineForText(line.slice(1), cellLines);
    }
  }
  return 1;
}

/**
 * Expand a `// @patch cm-N[#HASH]` (or bare `// @patch` / `// @patch last`) source
 * against its saved cell. Pure lookup: the saved cell is never read-modified-written.
 * Hunks address the cell's original 1-based line numbers, where a line-1 `// @options:`
 * directive counts as line 1 (Pi keeps stack lines 1:1 across it); the patch body's own
 * optional `// @options:` line then overrides or adds line 1 of the result, after the
 * hunks, so it can never shift the numbers the hunks addressed. Unknown cells,
 * stale hashes, and invalid hunks throw synchronously, before execution is admitted.
 */
export function expandCodemodePatch(code: string, getCell: (id: string) => string | undefined): string {
  return expandCodemodePatchWithMeta(code, getCell).code;
}

export function expandCodemodePatchWithMeta(
  code: string,
  getCell: (id: string) => string | undefined,
): { code: string; touchedHunks: TouchedPatchHunk[] } {
  if (typeof code !== "string") return { code, touchedHunks: [] };
  const directive = PATCH_DIRECTIVE.exec(code);
  if (!directive) return { code, touchedHunks: [] };
  const rawId = directive[1];
  const cellId = !rawId || rawId === "last" ? "_last" : rawId;
  const rangeSpec = directive[2];
  const expectedHash = directive[3]?.toUpperCase();
  const cell = getCell?.(cellId);
  if (typeof cell !== "string") throw new Error(`Unknown codemode cell ${cellId}; write the full script instead.`);
  const body = code.slice(directive[0].length);
  if (expectedHash) {
    const actualHash = computeCellHash(cell);
    if (actualHash !== expectedHash && !actualHash.startsWith(expectedHash)) {
      const cellLines = String(cell).split(/\r?\n/);
      const focus = guessFocusLineFromBody(body, cellLines);
      const ctx = formatPatchErrorContext(cellId, cellLines, actualHash, focus);
      throw new Error(`Stale codemode cell hash for ${cellId}: expected #${expectedHash}, actual #${actualHash}.\n${ctx}`);
    }
  }
  const sparseView = rangeSpec
    ? new SparseCellView(cellId, String(cell).split(/\r?\n/), parseLineRangeSpec(rangeSpec, String(cell).split(/\r?\n/).length, cellId))
    : undefined;
  return mergePatchCellWithMeta(cellId, cell, body, sparseView);
}
/** Apply raw patch hunks (REPLACE MATCH: / REPLACE N..M: / INSERT / DELETE) directly to a named source string. */
export function applyCodemodePatchBody(label: string, cell: string, body: string, rangeSpec?: string): string {
  return applyCodemodePatchBodyWithMeta(label, cell, body, rangeSpec).code;
}

/** Apply raw patch hunks directly to a named source string and return touched hunk spans for syntax culprit framing. */
export function applyCodemodePatchBodyWithMeta(
  label: string,
  cell: string,
  body: string,
  rangeSpec?: string,
): { code: string; touchedHunks: TouchedPatchHunk[] } {
  const sparseView = rangeSpec
    ? new SparseCellView(label, String(cell).split(/\r?\n/), parseLineRangeSpec(rangeSpec, String(cell).split(/\r?\n/).length, label))
    : undefined;
  return mergePatchCellWithMeta(label, cell, body, sparseView);
}

function mergePatchCellWithMeta(
  cellId: string,
  cell: string,
  body: string,
  sparseView?: SparseCellView,
): { code: string; touchedHunks: TouchedPatchHunk[] } {
  const lines = String(cell).split(/\r?\n/);
  const bodyLines = String(body).split(/\r?\n/);
  const savedHasOptions = OPTIONS_LINE.test(lines[0] ?? "");
  let optLineIdx = -1;
  for (let i = 0; i < bodyLines.length; i++) {
    if (bodyLines[i]!.trim() === "") continue;
    if (OPTIONS_LINE.test(bodyLines[i]!)) optLineIdx = i;
    break;
  }
  const hasOverride = optLineIdx >= 0;
  const overrideLine = hasOverride ? bodyLines[optLineIdx]! : "";
  const hunkBodyLines = hasOverride ? bodyLines.slice(optLineIdx + 1) : bodyLines;
  const hunks = parsePatchHunks(cellId, hunkBodyLines, lines, sparseView);
  if (savedHasOptions) {
    for (const hunk of hunks) {
      const touchesLine1 = hunk.op === "insert" ? hunk.at === 1 && hunk.side === "before" : hunk.start === 1;
      if (hasOverride && touchesLine1) {
        throw new Error(`Cannot combine // @options override with a patch hunk targeting line 1 of ${cellId}`);
      }
      if (!hasOverride && hunk.op === "insert" && hunk.at === 1 && hunk.side === "before") {
        throw new Error(`Line 1 of ${cellId} is // @options:; use INSERT AFTER 1: or supply a replacement // @options: line`);
      }
    }
  }
  const merged = applyPatchHunks(lines, hunks);
  if (hasOverride) {
    if (savedHasOptions) merged[0] = overrideLine;
    else {
      if (OPTIONS_LINE.test(merged[0] ?? "")) {
        throw new Error(`Cannot combine // @options override with a patch hunk that inserts // @options: on line 1 of ${cellId}`);
      }
      merged.unshift(overrideLine);
    }
  }
  const jsLines = OPTIONS_LINE.test(merged[0] ?? "") ? merged.slice(1) : merged;
  if (jsLines.every(line => line.trim() === "")) throw new Error(`The patch to ${cellId} left no JavaScript lines; keep or replace at least one line`);
  const optShift = hasOverride && !savedHasOptions ? 1 : 0;
  const sortedHunks = [...hunks].sort((a, b) => (a.op === "insert" ? a.at : a.start) - (b.op === "insert" ? b.at : b.start));
  let lineDelta = optShift;
  const touchedHunks: TouchedPatchHunk[] = [];
  for (const h of sortedHunks) {
    if (h.op === "insert") {
      const base = h.side === "before" ? h.at + lineDelta : h.at + lineDelta + 1;
      touchedHunks.push({ op: "insert", start: base, end: base + Math.max(0, h.rows.length - 1) });
      lineDelta += h.rows.length;
    } else if (h.op === "delete") {
      const newPos = Math.max(1, h.start + lineDelta);
      touchedHunks.push({ op: "delete", start: newPos, end: newPos });
      lineDelta -= (h.end - h.start + 1);
    } else {
      const newStart = Math.max(1, h.start + lineDelta);
      const newLen = h.rows?.length ?? 0;
      const newEnd = newLen > 0 ? newStart + newLen - 1 : newStart;
      touchedHunks.push({ op: "replace", start: newStart, end: newEnd });
      lineDelta += newLen - (h.end - h.start + 1);
    }
  }
  return { code: merged.join("\n"), touchedHunks };
}

function parsePatchHunks(cellId: string, lines: string[], cellLines: string[], sparseView?: SparseCellView): PatchHunk[] {
  const lineCount = cellLines.length;
  const hunks: PatchHunk[] = [];
  let index = 0;
  const collectRows = (): string[] => {
    const rows: string[] = [];
    let deferredBlanks = 0;
    while (index < lines.length) {
      const line = lines[index]!;
      if (line.startsWith("+")) {
        for (let b = 0; b < deferredBlanks; b++) rows.push("");
        deferredBlanks = 0;
        rows.push(line.slice(1));
        index++;
        continue;
      }
      if (line.trim() === "") {
        if (rows.length > 0) deferredBlanks++;
        index++;
        continue;
      }
      if (DIRECTIVE_HEADER.test(line)) break;
      for (let b = 0; b < deferredBlanks; b++) rows.push("");
      deferredBlanks = 0;
      rows.push(line);
      index++;
    }
    return rows;
  };
  const parseMatchHunk = (explicitHeader: boolean): PatchHunk => {
    while (index < lines.length && lines[index]!.trim() === "") index++;
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let sawMinus = false;
    let sawPlus = false;
    let sawSpaceContext = false;
    let deferredBlanks = 0;
    let deferredBlanksAreContext = false;
    while (index < lines.length) {
      const l = lines[index]!;
      if (l.startsWith(" ")) {
        if (!explicitHeader && !sawMinus && !sawSpaceContext) break;
        if (DIRECTIVE_HEADER.test(l) && !sawSpaceContext && (sawMinus || sawPlus)) break;
        for (let b = 0; b < deferredBlanks; b++) {
          oldLines.push("");
          newLines.push("");
        }
        deferredBlanks = 0;
        deferredBlanksAreContext = false;
        const ctxLine = l.slice(1);
        oldLines.push(ctxLine);
        newLines.push(ctxLine);
        sawSpaceContext = true;
        index++;
        continue;
      }
      if (l.startsWith("-")) {
        if (!explicitHeader && !sawSpaceContext && sawPlus) break;
        for (let b = 0; b < deferredBlanks; b++) {
          oldLines.push("");
          newLines.push("");
        }
        deferredBlanks = 0;
        deferredBlanksAreContext = false;
        oldLines.push(l.slice(1));
        sawMinus = true;
        index++;
        continue;
      }
      if (l.startsWith("+")) {
        if (!explicitHeader && !sawMinus && !sawSpaceContext) break;
        for (let b = 0; b < deferredBlanks; b++) {
          if (deferredBlanksAreContext) oldLines.push("");
          newLines.push("");
        }
        deferredBlanks = 0;
        deferredBlanksAreContext = false;
        newLines.push(l.slice(1));
        sawPlus = true;
        index++;
        continue;
      }
      if (l === "") {
        // Defer blank lines inside a match hunk only if another -, +, or ' ' row follows
        // inside the SAME hunk (never across directive headers, separate bare hunks, or EOF).
        let look = index + 1;
        while (look < lines.length && lines[look] === "") look++;
        const nextLine = look < lines.length ? lines[look]! : undefined;
        if (nextLine !== undefined) {
          const nextIsSpaceCtx = nextLine.startsWith(" ")
            && (explicitHeader || sawMinus || sawSpaceContext)
            && !(DIRECTIVE_HEADER.test(nextLine) && !sawSpaceContext && (sawMinus || sawPlus));
          const nextIsSameHunkMinus = nextLine.startsWith("-")
            && (explicitHeader || sawSpaceContext || !sawPlus);
          const nextIsSameHunkPlus = nextLine.startsWith("+") && (explicitHeader || sawMinus || sawSpaceContext);
          if (nextIsSpaceCtx || nextIsSameHunkMinus || nextIsSameHunkPlus) {
            if (oldLines.length > 0 || newLines.length > 0) {
              deferredBlanks++;
              if (sawSpaceContext || !sawPlus || nextIsSpaceCtx || nextIsSameHunkMinus) {
                deferredBlanksAreContext = true;
              }
            }
            index++;
            continue;
          }
        }
        break;
      }
      break;
    }
    if (oldLines.length === 0 || (!sawMinus && !sawPlus)) {
      const actualHash = computeCellHash(cellLines.join("\n"));
      const ctx = sparseView ? sparseView.formatContext(actualHash) : formatPatchErrorContext(cellId, cellLines, actualHash, 1);
      throw new Error(`REPLACE MATCH: in ${cellId} requires at least one - or leading-space context line and at least one - or + change line\n${ctx}`);
    }
    const matches: number[] = sparseView
      ? sparseView.findMatchLines(oldLines)
      : (() => {
          const found: number[] = [];
          for (let i = 0; i <= cellLines.length - oldLines.length; i++) {
            let matched = true;
            for (let j = 0; j < oldLines.length; j++) {
              if (cellLines[i + j] !== oldLines[j]) {
                matched = false;
                break;
              }
            }
            if (matched) found.push(i + 1);
          }
          return found;
        })();
    const actualHash = computeCellHash(cellLines.join("\n"));
    if (matches.length === 0) {
      const focus = guessClosestLineForText(oldLines[0] ?? "", cellLines);
      const ctx = sparseView ? sparseView.formatContext(actualHash, focus) : formatPatchErrorContext(cellId, cellLines, actualHash, focus);
      throw new Error(`REPLACE MATCH: block not found in ${cellId}${sparseView ? `:${sparseView.rangeSpec}` : ""} (first line: ${JSON.stringify(oldLines[0])})\n${ctx}`);
    }
    if (matches.length > 1) {
      const ctx = sparseView ? sparseView.formatContext(actualHash, matches[0]) : formatPatchErrorContext(cellId, cellLines, actualHash, matches[0]);
      throw new Error(`REPLACE MATCH: block matched ${matches.length} locations in ${cellId} (lines ${matches.join(", ")}); add more surrounding - lines or use REPLACE N..M:\n${ctx}`);
    }
    const start = matches[0]!;
    return { op: "replace", start, end: start + oldLines.length - 1, rows: newLines };
  };
  const range = (match: RegExpExecArray): { start: number; end: number } => {
    const start = Number(match[1]), end = match[2] !== undefined ? Number(match[2]) : start;
    if (end < start) {
      const actualHash = computeCellHash(cellLines.join("\n"));
      const ctx = sparseView ? sparseView.formatContext(actualHash, start) : formatPatchErrorContext(cellId, cellLines, actualHash, start);
      throw new Error(`Invalid range ${start}..${end}: the end line must not precede the start\n${ctx}`);
    }
    checkBounds(cellId, start, cellLines);
    checkBounds(cellId, end, cellLines);
    if (sparseView && !sparseView.containsRange(start, end)) {
      const actualHash = computeCellHash(cellLines.join("\n"));
      throw new Error(`Line range ${start}..${end} lies outside selected slice ${cellId}:${sparseView.rangeSpec}\n${sparseView.formatContext(actualHash)}`);
    }
    return { start, end };
  };
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim() === "") { index++; continue; }
    const replace = REPLACE_LINE.exec(line);
    if (replace) { index++; const { start, end } = range(replace); hunks.push({ op: "replace", start, end, rows: collectRows() }); continue; }
    if (REPLACE_MATCH_LINE.test(line)) { index++; hunks.push(parseMatchHunk(true)); continue; }
    if (line.startsWith("-")) { hunks.push(parseMatchHunk(false)); continue; }
    if (line.startsWith(" ") && !DIRECTIVE_HEADER.test(line)) {
      let look = index + 1;
      let hasChange = false;
      while (look < lines.length) {
        const probe = lines[look]!;
        if (probe.startsWith("+") || probe.startsWith("-")) { hasChange = true; break; }
        if (probe.startsWith(" ") && !DIRECTIVE_HEADER.test(probe)) { look++; continue; }
        if (probe === "") { look++; continue; }
        break;
      }
      if (hasChange) { hunks.push(parseMatchHunk(true)); continue; }
    }
    const remove = DELETE_LINE.exec(line);
    if (remove) { index++; const { start, end } = range(remove); hunks.push({ op: "delete", start, end }); continue; }
    const insert = INSERT_LINE.exec(line);
    if (insert) {
      index++;
      const at = Number(insert[2]);
      checkBounds(cellId, at, cellLines);
      if (sparseView && !sparseView.containsLine(at)) {
        const actualHash = computeCellHash(cellLines.join("\n"));
        throw new Error(`Line ${at} lies outside selected slice ${cellId}:${sparseView.rangeSpec}\n${sparseView.formatContext(actualHash)}`);
      }
      const rows = collectRows();
      if (!rows.length) {
        const actualHash = computeCellHash(cellLines.join("\n"));
        const ctx = sparseView ? sparseView.formatContext(actualHash, at) : formatPatchErrorContext(cellId, cellLines, actualHash, at);
        throw new Error(`INSERT ${insert[1]} ${at}: requires at least one + row\n${ctx}`);
      }
      hunks.push({ op: "insert", side: insert[1].toLowerCase() as "before" | "after", at, rows });
      continue;
    }
    const actualHash = computeCellHash(cellLines.join("\n"));
    const ctx = sparseView ? sparseView.formatContext(actualHash, 1) : formatPatchErrorContext(cellId, cellLines, actualHash, 1);
    throw new Error(`Unrecognized patch directive: ${JSON.stringify(line)}; use REPLACE N..M:, REPLACE MATCH:, -OLD/+NEW, DELETE N..M, or INSERT BEFORE|AFTER N: with + rows\n${ctx}`);
  }
  validateHunks(cellId, hunks, cellLines, sparseView);
  return hunks;
}

function checkBounds(cellId: string, line: number, cellLines: string[]) {
  const lineCount = cellLines.length;
  if (!Number.isInteger(line) || line < 1 || line > lineCount) {
    const actualHash = computeCellHash(cellLines.join("\n"));
    const ctx = formatPatchErrorContext(cellId, cellLines, actualHash, Math.min(lineCount, Math.max(1, Number.isFinite(line) ? line : 1)));
    throw new Error(`Line ${line} is out of bounds; ${cellId} has ${lineCount} lines\n${ctx}`);
  }
}

function validateHunks(cellId: string, hunks: PatchHunk[], cellLines?: string[], sparseView?: SparseCellView) {
  const ctxSuffix = (focus?: number): string => {
    if (!cellLines || cellLines.length === 0) return "";
    const actualHash = computeCellHash(cellLines.join("\n"));
    return `\n${sparseView ? sparseView.formatContext(actualHash, focus) : formatPatchErrorContext(cellId, cellLines, actualHash, focus)}`;
  };
  const ranges = hunks.filter(hunk => hunk.op !== "insert").sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].start <= ranges[i - 1].end) throw new Error(`Overlapping patch hunks in ${cellId}: lines ${ranges[i - 1].start}..${ranges[i - 1].end} and ${ranges[i].start}..${ranges[i].end}${ctxSuffix(ranges[i].start)}`);
  }
  for (const hunk of hunks) {
    if (hunk.op !== "insert") continue;
    for (const range of ranges) {
      if (hunk.at >= range.start && hunk.at <= range.end) throw new Error(`Overlapping patch hunks in ${cellId}: INSERT ${hunk.side.toUpperCase()} ${hunk.at} touches lines ${range.start}..${range.end}${ctxSuffix(hunk.at)}`);
    }
  }
}

function applyPatchHunks(lines: string[], hunks: PatchHunk[]): string[] {
  const removed = new Array<boolean>(lines.length).fill(false);
  const replacement = new Map<number, string[]>();
  const before = new Map<number, string[]>();
  const after = new Map<number, string[]>();
  for (const hunk of hunks) {
    if (hunk.op === "insert") {
      const map = hunk.side === "before" ? before : after;
      map.set(hunk.at, [...(map.get(hunk.at) ?? []), ...hunk.rows]);
    } else {
      for (let i = hunk.start; i <= hunk.end; i++) removed[i - 1] = true;
      if (hunk.op === "replace") replacement.set(hunk.start, hunk.rows ?? []);
    }
  }
  const merged: string[] = [];
  for (let i = 1; i <= lines.length; i++) {
    merged.push(...(before.get(i) ?? []));
    if (removed[i - 1]) {
      const rows = replacement.get(i);
      if (rows) merged.push(...rows);
    } else merged.push(lines[i - 1]);
    merged.push(...(after.get(i) ?? []));
  }
  return merged;
}

/** Format a bounded 1..K numbered source excerpt of a saved codemode cell for blind-free // @patch iteration. */
export function formatNumberedCellExcerpt(
  cellId: string,
  savedCode: string,
  opts: { maxLines?: number } = {},
): string {
  const lines = String(savedCode ?? "").split(/\r?\n/);
  const maxLines = Math.max(8, Math.min(80, Math.floor(opts.maxLines ?? 40)));
  const hash = computeCellHash(savedCode);
  const rows: string[] = [];
  if (lines.length <= maxLines) {
    for (let i = 1; i <= lines.length; i++) rows.push(`  ${i}: ${clipExcerpt(lines[i - 1] ?? "")}`);
  } else {
    const head = Math.floor(maxLines / 2);
    const tail = maxLines - head;
    for (let i = 1; i <= head; i++) rows.push(`  ${i}: ${clipExcerpt(lines[i - 1] ?? "")}`);
    rows.push(`  … (${lines.length - maxLines} lines omitted) …`);
    for (let i = lines.length - tail + 1; i <= lines.length; i++) rows.push(`  ${i}: ${clipExcerpt(lines[i - 1] ?? "")}`);
  }
  return `[${cellId}#${hash} · ${lines.length}L]\n${rows.join("\n")}`;
}

/** The compact repair footer appended to a failed codemode result's content. */
export function buildFailureFooter(cellId: string, savedCode: string, errorText: string): string {
  const lines = String(savedCode).split(/\r?\n/);
  const matched = ERROR_LINE.exec(String(errorText ?? ""));
  const matchedGroup = matched ? matched.slice(1).find((g) => g !== undefined) : undefined;
  const errorLine = matchedGroup !== undefined ? Number(matchedGroup) : undefined;
  const inBounds = errorLine !== undefined && errorLine >= 1 && errorLine <= lines.length;
  const parts: string[] = [];
  if (inBounds) {
    const from = Math.max(1, errorLine - 4), to = Math.min(lines.length, errorLine + 4);
    const rows: string[] = [];
    for (let i = from; i <= to; i++) rows.push(`${i === errorLine ? ">" : " "} ${i}: ${clipExcerpt(lines[i - 1])}`);
    parts.push(rows.join("\n"));
  } else if (lines.length <= 45) {
    const rows: string[] = [];
    for (let i = 1; i <= lines.length; i++) rows.push(`  ${i}: ${clipExcerpt(lines[i - 1])}`);
    parts.push(rows.join("\n"));
  }
  const patchHint = inBounds
    ? `// @patch ${cellId}\nREPLACE ${errorLine}:\n+<fixed line>`
    : `// @patch ${cellId}\nREPLACE MATCH:\n-<old line>\n+<fixed line>`;
  parts.push(`Saved failed script as ${cellId} (${lines.length} line${lines.length === 1 ? "" : "s"}). Patch without rewriting:\n${patchHint}`);
  parts.push("Note: text() output and completed store() checkpoints above were preserved.");
  return parts.join("\n\n");
}

const ERROR_EXCERPT_LINE_MAX_CHARS = 320;

function clipExcerpt(line: string, maxChars = ERROR_EXCERPT_LINE_MAX_CHARS): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars)}... [${line.length - maxChars} chars clipped]`;
}

const ERROR_STACK_OR_MSG_LINE_RE = /^(?:\s*at\s+|(?:Uncaught\s+)?[A-Z][A-Za-z0-9_]*Error\b:|Traceback\b|File\s+"|Node\.js\s+v\d)/;

/**
 * Clip oversized (>320 char) single-line source excerpts (e.g. minified bundles or 64KB inline strings)
 * in codemode error output while preserving 100% of exception messages and stack frames.
 */
export function clipLongErrorSourceLines(errorText: string, maxChars = ERROR_EXCERPT_LINE_MAX_CHARS): string {
  if (typeof errorText !== "string" || errorText.length <= maxChars) return errorText;
  const lines = errorText.split("\n");
  let changed = false;
  const out = lines.map((line) => {
    if (line.length <= maxChars) return line;
    if (ERROR_STACK_OR_MSG_LINE_RE.test(line)) return line;
    changed = true;
    // Caret underline rows (`     ^^^^`) accompanying an oversized source line
    if (/^[ \t]*\^+[ \t]*$/.test(line)) {
      return `${line.slice(0, Math.min(80, maxChars))}... [${line.length - Math.min(80, maxChars)} chars clipped]`;
    }
    return `${line.slice(0, maxChars)}... [${line.length - maxChars} chars clipped]`;
  });
  return changed ? out.join("\n") : errorText;
}
