// Pure codemode source pre-processing shared by the Shell adapter and its tests:
// whole-block fence stripping, // @patch cm-N[#HASH] expansion against saved cells, and
// the numbered failure excerpt. No session or process state lives here.
import { createHash } from "node:crypto";

const PATCH_DIRECTIVE = /^[ \t]*\/\/[ \t]*@patch(?:[ \t]+(_last|last|cm-[A-Za-z0-9][A-Za-z0-9._-]*))?(?:[ \t]*#([0-9A-Fa-f]{6,16}))?[ \t]*(?:\r?\n|$)/;
const OPTIONS_LINE = /^[ \t]*\/\/ @options:/;
const FENCED_BLOCK = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/;
const REPLACE_LINE = /^[ \t]*REPLACE[ \t]+(\d+)(?:[ \t]*(?:\.\.|-)[ \t]*(\d+))?[ \t]*:[ \t]*$/;
const REPLACE_MATCH_LINE = /^[ \t]*REPLACE[ \t]+MATCH[ \t]*:[ \t]*$/;
const DELETE_LINE = /^[ \t]*DELETE[ \t]+(\d+)(?:[ \t]*(?:\.\.|-)[ \t]*(\d+))?[ \t]*(?::[ \t]*)?$/;
const INSERT_LINE = /^[ \t]*INSERT[ \t]+(BEFORE|AFTER)[ \t]+(\d+)[ \t]*:[ \t]*$/;
const DIRECTIVE_HEADER = /^[ \t]*(?:REPLACE|DELETE|INSERT)[ \t]+/;
const ERROR_LINE = /(?:(?:codemode\.js|<input>):(\d+)|\bopened at line (\d+)\b|cm-exec-[^:\s)]+:(\d+)|File "[^"]*cm-exec-[^"]+\.py", line (\d+))/;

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
  return match?.[2] ? match[2].toUpperCase() : null;
}

function formatPatchErrorContext(cellId: string, cellLines: string[], actualHash: string, focusLine?: number): string {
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
  if (typeof code !== "string") return code;
  const directive = PATCH_DIRECTIVE.exec(code);
  if (!directive) return code;
  const rawId = directive[1];
  const cellId = !rawId || rawId === "last" ? "_last" : rawId;
  const expectedHash = directive[2]?.toUpperCase();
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
  return mergePatchCell(cellId, cell, body);
}
/** Apply raw patch hunks (REPLACE MATCH: / REPLACE N..M: / INSERT / DELETE) directly to a named source string. */
export function applyCodemodePatchBody(label: string, cell: string, body: string): string {
  return mergePatchCell(label, cell, body);
}

function mergePatchCell(cellId: string, cell: string, body: string): string {
  const lines = String(cell).split(/\r?\n/);
  const bodyLines = String(body).split(/\r?\n/);
  const savedHasOptions = OPTIONS_LINE.test(lines[0] ?? "");
  const hasOverride = bodyLines.length > 0 && OPTIONS_LINE.test(bodyLines[0]);
  const hunks = parsePatchHunks(cellId, hasOverride ? bodyLines.slice(1) : bodyLines, lines);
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
    if (savedHasOptions) merged[0] = bodyLines[0];
    else {
      if (OPTIONS_LINE.test(merged[0] ?? "")) {
        throw new Error(`Cannot combine // @options override with a patch hunk that inserts // @options: on line 1 of ${cellId}`);
      }
      merged.unshift(bodyLines[0]);
    }
  }
  const jsLines = OPTIONS_LINE.test(merged[0] ?? "") ? merged.slice(1) : merged;
  if (jsLines.every(line => line.trim() === "")) throw new Error(`The patch to ${cellId} left no JavaScript lines; keep or replace at least one line`);
  return merged.join("\n");
}

function parsePatchHunks(cellId: string, lines: string[], cellLines: string[]): PatchHunk[] {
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
        if (!sawMinus && !sawSpaceContext) break;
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
          const nextIsSameHunkPlus = nextLine.startsWith("+") && (sawMinus || sawSpaceContext);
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
      throw new Error(`REPLACE MATCH: in ${cellId} requires at least one - line`);
    }
    const matches: number[] = [];
    for (let i = 0; i <= cellLines.length - oldLines.length; i++) {
      let matched = true;
      for (let j = 0; j < oldLines.length; j++) {
        if (cellLines[i + j] !== oldLines[j]) {
          matched = false;
          break;
        }
      }
      if (matched) matches.push(i + 1);
    }
    const actualHash = computeCellHash(cellLines.join("\n"));
    if (matches.length === 0) {
      const focus = guessClosestLineForText(oldLines[0] ?? "", cellLines);
      const ctx = formatPatchErrorContext(cellId, cellLines, actualHash, focus);
      throw new Error(`REPLACE MATCH: block not found in ${cellId} (first line: ${JSON.stringify(oldLines[0])})\n${ctx}`);
    }
    if (matches.length > 1) {
      const ctx = formatPatchErrorContext(cellId, cellLines, actualHash, matches[0]);
      throw new Error(`REPLACE MATCH: block matched ${matches.length} locations in ${cellId} (lines ${matches.join(", ")}); add more surrounding - lines or use REPLACE N..M:\n${ctx}`);
    }
    const start = matches[0]!;
    return { op: "replace", start, end: start + oldLines.length - 1, rows: newLines };
  };
  const range = (match: RegExpExecArray): { start: number; end: number } => {
    const start = Number(match[1]), end = match[2] !== undefined ? Number(match[2]) : start;
    if (end < start) throw new Error(`Invalid range ${start}..${end}: the end line must not precede the start`);
    checkBounds(cellId, start, cellLines);
    checkBounds(cellId, end, cellLines);
    return { start, end };
  };
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim() === "") { index++; continue; }
    const replace = REPLACE_LINE.exec(line);
    if (replace) { index++; const { start, end } = range(replace); hunks.push({ op: "replace", start, end, rows: collectRows() }); continue; }
    if (REPLACE_MATCH_LINE.test(line)) { index++; hunks.push(parseMatchHunk(true)); continue; }
    if (line.startsWith("-")) { hunks.push(parseMatchHunk(false)); continue; }
    const remove = DELETE_LINE.exec(line);
    if (remove) { index++; const { start, end } = range(remove); hunks.push({ op: "delete", start, end }); continue; }
    const insert = INSERT_LINE.exec(line);
    if (insert) {
      index++;
      const at = Number(insert[2]);
      checkBounds(cellId, at, cellLines);
      const rows = collectRows();
      if (!rows.length) throw new Error(`INSERT ${insert[1]} ${at}: requires at least one + row`);
      hunks.push({ op: "insert", side: insert[1].toLowerCase() as "before" | "after", at, rows });
      continue;
    }
    throw new Error(`Unrecognized patch directive: ${JSON.stringify(line)}; use REPLACE N..M:, REPLACE MATCH:, -OLD/+NEW, DELETE N..M, or INSERT BEFORE|AFTER N: with + rows`);
  }
  validateHunks(cellId, hunks);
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

function validateHunks(cellId: string, hunks: PatchHunk[]) {
  const ranges = hunks.filter(hunk => hunk.op !== "insert").sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].start <= ranges[i - 1].end) throw new Error(`Overlapping patch hunks in ${cellId}: lines ${ranges[i - 1].start}..${ranges[i - 1].end} and ${ranges[i].start}..${ranges[i].end}`);
  }
  for (const hunk of hunks) {
    if (hunk.op !== "insert") continue;
    for (const range of ranges) {
      if (hunk.at >= range.start && hunk.at <= range.end) throw new Error(`Overlapping patch hunks in ${cellId}: INSERT ${hunk.side.toUpperCase()} ${hunk.at} touches lines ${range.start}..${range.end}`);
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

/** The compact repair footer appended to a failed codemode result's content. */
export function buildFailureFooter(cellId: string, savedCode: string, errorText: string): string {
  const lines = String(savedCode).split(/\r?\n/);
  const matched = ERROR_LINE.exec(String(errorText ?? ""));
  const matchedGroup = matched ? matched.slice(1).find((g) => g !== undefined) : undefined;
  const errorLine = matchedGroup !== undefined ? Number(matchedGroup) : undefined;
  const inBounds = errorLine !== undefined && errorLine >= 1 && errorLine <= lines.length;
  const parts: string[] = [];
  if (inBounds) {
    const from = Math.max(1, errorLine - 3), to = Math.min(lines.length, errorLine + 3);
    const rows: string[] = [];
    for (let i = from; i <= to; i++) rows.push(`${i === errorLine ? ">" : " "} ${i}: ${clipExcerpt(lines[i - 1])}`);
    parts.push(rows.join("\n"));
  } else if (lines.length <= 45) {
    const rows: string[] = [];
    for (let i = 1; i <= lines.length; i++) rows.push(`  ${i}: ${clipExcerpt(lines[i - 1])}`);
    parts.push(rows.join("\n"));
  }
  parts.push(`Saved failed script as ${cellId} (${lines.length} line${lines.length === 1 ? "" : "s"}). Patch without rewriting:\n// @patch ${cellId}\nREPLACE ${inBounds ? errorLine : 1}:\n+<fixed line>`);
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
