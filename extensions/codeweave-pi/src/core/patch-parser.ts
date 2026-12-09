export type ConcreteHunk =
  | { kind: "replace"; start: number; end: number; body: string[]; expectedOldLines?: string[]; line: number }
  | { kind: "delete"; start: number; end: number; line: number }
  | { kind: "insert"; position: "before" | "after"; lineNumber: number; body: string[]; line: number }
  | { kind: "insert"; position: "head" | "tail"; body: string[]; line: number };

export type Hunk = ConcreteHunk
  | { kind: "block_replace"; anchor: number; body: string[]; line: number }
  | { kind: "block_delete"; anchor: number; line: number }
  | { kind: "block_insert_before"; anchor: number; body: string[]; line: number }
  | { kind: "block_insert_after"; anchor: number; body: string[]; line: number }
  | { kind: "symbol_replace"; symbol: string; body: string[]; line: number }
  | { kind: "body_replace"; symbol: string; body: string[]; line: number }
  | { kind: "symbol_delete"; symbol: string; line: number }
  | { kind: "symbol_insert"; position: "before" | "after"; symbol: string; body: string[]; line: number }
  | { kind: "match_replace"; oldLines: string[]; body: string[]; line: number };
export type FileOperation =
  | { kind: "delete_file"; line: number }
  | { kind: "move_file"; destination: string; line: number };

export interface PatchSection {
  path: string;
  tag: string;
  hunks: Hunk[];
  fileOperation?: FileOperation;
  checkLsp?: boolean;
  allowSyntax?: boolean;
  headerLine: number;
  warnings: string[];
}

export interface PatchSectionFailure {
  path: string;
  tag: string;
  headerLine: number;
  inputOrder: number;
  message: string;
}

export interface ParsedPatch {
  sections: PatchSection[];
  failures: PatchSectionFailure[];
  allowPartial?: boolean;
}

const HEADER_RE = /^\[([^#\]\r\n]+)#([0-9A-Fa-f]{8})\]\s*$/;
const REPLACE_BLOCK_RE = /^REPLACE\s+BLOCK\s+AT\s+(\d+)\s*:\s*$/i;
const DELETE_BLOCK_RE = /^DELETE\s+BLOCK\s+AT\s+(\d+)\s*(?::\s*)?$/i;
const INSERT_BEFORE_BLOCK_RE = /^INSERT\s+BEFORE\s+BLOCK\s+AT\s+(\d+)\s*:\s*$/i;
const INSERT_AFTER_BLOCK_RE = /^INSERT\s+AFTER\s+BLOCK\s+AT\s+(\d+)\s*:\s*$/i;
const REPLACE_SYMBOL_RE = /^REPLACE\s+SYMBOL\s+(.+?)\s*:\s*$/i;
const REPLACE_BODY_RE = /^REPLACE\s+BODY\s+(.+?)\s*:\s*$/i;
const DELETE_SYMBOL_RE = /^DELETE\s+SYMBOL\s+(.+?)\s*(?::\s*)?$/i;
const INSERT_SYMBOL_RE = /^INSERT\s+(BEFORE|AFTER)\s+SYMBOL\s+(.+?)\s*:\s*$/i;
const REPLACE_RE = /^REPLACE\s+(\d+)(?:\s*(?:\.\.|-)\s*(\d+))?\s*:\s*$/i;
const DELETE_RE = /^DELETE\s+(\d+)(?:\s*(?:\.\.|-)\s*(\d+))?\s*(?::\s*)?$/i;
const INSERT_ANCHOR_RE = /^INSERT\s+(BEFORE|AFTER)\s+(\d+)\s*:\s*$/i;
const INSERT_EDGE_RE = /^INSERT\s+AT\s+(START|END)\s*:\s*$/i;
const DELETE_FILE_RE = /^DELETE\s+FILE\s*$/i;
const MOVE_FILE_RE = /^MOVE\s+FILE\s+TO\s+(.+?)\s*$/i;
const CHECK_LSP_RE = /^CHECK\s+LSP\s*$/i;
const ALLOW_SYNTAX_RE = /^(?:ALLOW|FORCE)\s+SYNTAX\s*$/i;
const ALLOW_PARTIAL_RE = /^ALLOW\s+PARTIAL\s*$/i;
const REPLACE_MATCH_RE = /^REPLACE\s+MATCH\s*:\s*$/i;
const MATCH_RE = /^MATCH\s*:\s*$/i;
const WITH_RE = /^WITH\s*:\s*$/i;

interface PendingBody {
  section: PatchSection;
  hunk: Exclude<Extract<Hunk, { body: string[] }>, { kind: "match_replace" }>;
  rows: Array<{ text: string; bare: boolean }>;
  oldRows: Array<{ text: string; sourceLine: number }>;
  entries: Array<{ raw: string; text: string; bare: boolean; isMinus: boolean; sourceLine: number }>;
  deferredBlankCount: number;
}

interface PendingMatch {
  section: PatchSection;
  hunk: Extract<Hunk, { kind: "match_replace" }>;
  style: "replace_match" | "match_with";
  phase: "unified" | "match" | "with";
  oldRows: string[];
  newRows: string[];
  oldRawRows: Array<{ text: string; explicit: boolean }>;
  newRawRows: Array<{ text: string; explicit: boolean }>;
  deferredUnifiedBlanks: Array<"bare" | "space">;
  lastUnifiedKind?: "-" | "+" | " ";
  deferredOldBlanks: number;
  deferredNewBlanks: number;
  openedBySeparator?: boolean;
  hasMinusRow?: boolean;
  contextRows?: string[];
  plusOnlyRows?: string[];
  unifiedEntries?: Array<{ kind: "-" | "+" | " "; text: string }>;
}

function parsePatchSection(input: string): ParsedPatch {
  const lines = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const sections: PatchSection[] = [];
  let current: PatchSection | undefined;
  let pending: PendingBody | undefined;
  let pendingMatch: PendingMatch | undefined;

  const isAllPrefixed = (rows: Array<{ text: string; explicit: boolean }>, sigil: string): boolean =>
    rows.some(row => row.explicit || row.text !== "")
    && rows.every(row => (!row.explicit && row.text === "") || row.text.startsWith(sigil));

  const stripPrefix = (rows: Array<{ text: string; explicit: boolean }>, sigil: string): string[] =>
    rows.map(row => row.text.startsWith(sigil) ? row.text.slice(1) : row.text);

  const finishPendingMatch = () => {
    if (!pendingMatch) return;
    if (pendingMatch.style === "replace_match") {
      if (pendingMatch.oldRows.length === 0) {
        if (pendingMatch.openedBySeparator && pendingMatch.newRows.length === 0 && pendingMatch.newRawRows.length === 0) {
          const idx = pendingMatch.section.hunks.lastIndexOf(pendingMatch.hunk);
          if (idx >= 0) pendingMatch.section.hunks.splice(idx, 1);
          pendingMatch = undefined;
          return;
        }
        throw new Error(`Line ${pendingMatch.hunk.line}: REPLACE MATCH requires at least one -OLD row to match.`);
      }
      const resolvedNew = pendingMatch.newRawRows.length > 0
        ? (isAllPrefixed(pendingMatch.newRawRows, "+") ? stripPrefix(pendingMatch.newRawRows, "+") : pendingMatch.newRawRows.map(row => row.text))
        : [];
      if (pendingMatch.phase === "unified" && !pendingMatch.hasMinusRow) {
        const plusRows = (pendingMatch.plusOnlyRows ?? []).filter(r => r.trim().length > 0);
        const ctxRows = (pendingMatch.contextRows ?? []).filter(r => r.trim().length > 0);
        if (plusRows.length === 0 && resolvedNew.length === 0) {
          throw new Error(`Line ${pendingMatch.hunk.line}: REPLACE MATCH has no -OLD or +NEW changes.`);
        }
        // Reject omitted `-` footgun ONLY when a `+` block verbatim re-emits the immediately adjacent
        // contiguous context anchor line as a replacement (e.g. sole `' ' return _plan_internal(...)`
        // immediately followed by `+return _plan_internal(...)`), NEVER when appending a new sibling
        // block/statement that merely reuses boilerplate lines (`useLayoutEffect`, `userEvent.setup()`, `type="button"`, `expect(...)`).
        const entries = pendingMatch.unifiedEntries ?? [];
        const SAME_CONST_LET_RE = /^(\s*)(?:export\s+)?(const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
        for (let ei = 0; ei < entries.length; ei++) {
          if (entries[ei]!.kind !== "+") continue;
          let runEnd = ei;
          while (runEnd + 1 < entries.length && entries[runEnd + 1]!.kind === "+") runEnd++;
          const nonBlankPlus = entries.slice(ei, runEnd + 1).filter(e => e.text.trim().length > 0);
          const prevEntry = ei > 0 ? entries[ei - 1] : undefined;
          const nextEntry = runEnd + 1 < entries.length ? entries[runEnd + 1] : undefined;
          const firstPlus = entries[ei]!;
          const lastPlus = entries[runEnd]!;
          // Immediate verbatim replacement after a contiguous context anchor line (no intervening blank line)
          if (
            prevEntry?.kind === " "
            && prevEntry.text.trim().length >= 12
            && firstPlus.text.trim() === prevEntry.text.trim()
            && (ctxRows.length === 1 || nonBlankPlus.length === 1)
          ) {
            throw new Error(
              `Line ${pendingMatch.hunk.line}: REPLACE MATCH omitted '-' on existing line ${JSON.stringify(prevEntry.text.trim().slice(0, 60))}, which would duplicate it instead of replacing. Prefix removed lines with '-'.`,
            );
          }
          // Adjacent omitted-'-' same-name `const`/`let` redeclaration at the same indentation
          // (e.g. `' ' const x = old()` immediately followed by `+const x = new()`)
          if (prevEntry?.kind === " ") {
            const mPrev = SAME_CONST_LET_RE.exec(prevEntry.text);
            const mPlus = SAME_CONST_LET_RE.exec(firstPlus.text);
            if (mPrev && mPlus && mPrev[1] === mPlus[1] && mPrev[3] === mPlus[3]) {
              throw new Error(
                `Line ${pendingMatch.hunk.line}: REPLACE MATCH omitted '-' on existing line ${JSON.stringify(prevEntry.text.trim().slice(0, 60))}, which would redeclare '${mPrev[3]}' instead of replacing it. Prefix removed lines with '-'.`,
              );
            }
          }
          // Immediate verbatim replacement before a contiguous context anchor line (single-line insertion)
          if (
            nextEntry?.kind === " "
            && nextEntry.text.trim().length >= 12
            && lastPlus.text.trim() === nextEntry.text.trim()
            && nonBlankPlus.length === 1
          ) {
            throw new Error(
              `Line ${pendingMatch.hunk.line}: REPLACE MATCH omitted '-' on existing line ${JSON.stringify(nextEntry.text.trim().slice(0, 60))}, which would duplicate it instead of replacing. Prefix removed lines with '-'.`,
            );
          }
          if (nextEntry?.kind === " " && nonBlankPlus.length === 1) {
            const mNext = SAME_CONST_LET_RE.exec(nextEntry.text);
            const mPlus = SAME_CONST_LET_RE.exec(lastPlus.text);
            if (mNext && mPlus && mNext[1] === mPlus[1] && mNext[3] === mPlus[3]) {
              throw new Error(
                `Line ${pendingMatch.hunk.line}: REPLACE MATCH omitted '-' on existing line ${JSON.stringify(nextEntry.text.trim().slice(0, 60))}, which would redeclare '${mNext[3]}' instead of replacing it. Prefix removed lines with '-'.`,
              );
            }
          }
          // Multi-line block duplication guard: when a multi-line `+` block (>= 2 non-blank lines)
          // has the exact same leading indentation, >= 10-char opening header line, and closing
          // delimiter as the immediately preceding or following multi-line `' '` context block
          // (excluding repeatable test/JSX tag wrappers), the caller omitted `-` on the block.
          if (nonBlankPlus.length >= 2) {
            const REPEATABLE_WRAPPER_RE = /^(?:(?:it|test|describe)\s*\(|<[A-Za-z])/;
            const leadingWs = (s: string) => (/^[ \t]*/.exec(s)?.[0] ?? "");
            const plusFirst = nonBlankPlus[0]!.text;
            const plusLastTrim = nonBlankPlus[nonBlankPlus.length - 1]!.text.trim();
            const plusHeadTrim = plusFirst.trim();
            const checkAdjCtxBlock = (ctxSlice: Array<{ kind: string; text: string }>) => {
              const nonBlankCtx = ctxSlice.filter(e => e.text.trim().length > 0);
              if (nonBlankCtx.length < 2) return;
              const ctxFirst = nonBlankCtx[0]!.text;
              const ctxLastTrim = nonBlankCtx[nonBlankCtx.length - 1]!.text.trim();
              if (
                plusHeadTrim.length >= 10
                && !REPEATABLE_WRAPPER_RE.test(plusHeadTrim)
                && leadingWs(ctxFirst) === leadingWs(plusFirst)
                && ctxFirst.trim() === plusHeadTrim
                && ctxLastTrim.length > 0
                && ctxLastTrim === plusLastTrim
              ) {
                throw new Error(
                  `Line ${pendingMatch.hunk.line}: REPLACE MATCH omitted '-' on multi-line block starting with ${JSON.stringify(plusHeadTrim.slice(0, 60))}, which would duplicate the block instead of replacing it. Prefix removed lines with '-'.`,
                );
              }
            };
            if (ei > 0 && entries[ei - 1]?.kind === " ") {
              let ctxStart = ei - 1;
              while (ctxStart > 0 && entries[ctxStart - 1]?.kind === " ") ctxStart--;
              checkAdjCtxBlock(entries.slice(ctxStart, ei));
            }
            if (runEnd + 1 < entries.length && entries[runEnd + 1]?.kind === " ") {
              let ctxEnd = runEnd + 1;
              while (ctxEnd + 1 < entries.length && entries[ctxEnd + 1]?.kind === " ") ctxEnd++;
              checkAdjCtxBlock(entries.slice(runEnd + 1, ctxEnd + 1));
            }
          }
          ei = runEnd;
        }
        const lastCtxLine = ctxRows[ctxRows.length - 1] ?? "";
        if (
          /^\s*(?:return\b|throw\b|raise\b)/.test(lastCtxLine)
          && plusRows.length > 0
          && pendingMatch.lastUnifiedKind === "+"
        ) {
          const ctxIndent = lastCtxLine.length - lastCtxLine.trimStart().length;
          const firstPlus = plusRows[0]!;
          const plusIndent = firstPlus.length - firstPlus.trimStart().length;
          if (plusIndent >= ctxIndent && !/^\s*(?:[}\])]|#|\/\/|\/\*|else\b|elif\b|except\b|finally\b|catch\b|case\b|default\b)/.test(firstPlus)) {
            throw new Error(
              `Line ${pendingMatch.hunk.line}: REPLACE MATCH omitted '-' on existing '${lastCtxLine.trim().slice(0, 50)}' before '+' lines, which would append unreachable code after return/throw/raise. Prefix the replaced line with '-'.`,
            );
          }
        }
      }
      pendingMatch.hunk.oldLines.push(...pendingMatch.oldRows);
      pendingMatch.hunk.body.push(...pendingMatch.newRows, ...resolvedNew);
      pendingMatch = undefined;
      return;
    }
    if (pendingMatch.oldRawRows.length === 0) {
      throw new Error(`Line ${pendingMatch.hunk.line}: MATCH requires at least one row to match.`);
    }
    if (pendingMatch.phase !== "with") {
      throw new Error(`Line ${pendingMatch.hunk.line}: MATCH requires a WITH: section for replacement rows.`);
    }
    const withAllPlus = pendingMatch.newRawRows.length > 0 && isAllPrefixed(pendingMatch.newRawRows, "+");
    const matchAllPlus = isAllPrefixed(pendingMatch.oldRawRows, "+");
    const matchAllMinus = !matchAllPlus
      && isAllPrefixed(pendingMatch.oldRawRows, "-")
      && (pendingMatch.newRawRows.length === 0 || withAllPlus);
    const resolvedOld = matchAllPlus
      ? stripPrefix(pendingMatch.oldRawRows, "+")
      : matchAllMinus
        ? stripPrefix(pendingMatch.oldRawRows, "-")
        : pendingMatch.oldRawRows.map(row => row.text);
    const resolvedNew = withAllPlus
      ? stripPrefix(pendingMatch.newRawRows, "+")
      : pendingMatch.newRawRows.map(row => row.text);
    pendingMatch.hunk.oldLines.push(...resolvedOld);
    pendingMatch.hunk.body.push(...resolvedNew);
    pendingMatch = undefined;
  };

  const finishPending = () => {
    if (!pending) return;
    const isMarkdownBullet = (rawLine: string): boolean => /^\s*-\s(?!\s)/.test(rawLine);
    if (pending.oldRows.length > 0) {
      const hasPlusRows = pending.rows.some(row => !row.bare);
      if (pending.hunk.kind === "replace" && hasPlusRows) {
        pending.hunk.expectedOldLines = pending.oldRows.map(row => row.text);
      } else if (
        pending.hunk.kind !== "replace"
        || pending.rows.length > 0
        || pending.entries.filter(e => e.isMinus).every(e => isMarkdownBullet(e.raw))
      ) {
        // Forgiving Markdown / unprefixed literal replacement:
        // In INSERT *, REPLACE SYMBOL/BODY/BLOCK, or unprefixed REPLACE N..M: with literal text /
        // Markdown `- item` bullets, preserve `- ...` rows in exact source order as literal text.
        pending.rows = pending.entries.map(e => ({ text: e.isMinus ? e.raw : e.text, bare: e.isMinus ? true : e.bare }));
        pending.oldRows = [];
      } else {
        throw new Error(`Line ${pending.oldRows[0]!.sourceLine}: '-' rows are not valid; the REPLACE range already names removed lines. Prefix a literal Markdown bullet with '+': '+- item'.`);
      }
    }
    if (pending.rows.length === 0) {
      throw new Error(`Line ${pending.hunk.line}: ${hunkName(pending.hunk)} requires at least one +TEXT body row.`);
    }
    const bareRows = pending.rows.filter(row => row.bare);
    const nonBlankBareRows = bareRows.filter(row => row.text.trim().length > 0);
    const stripNumbers = nonBlankBareRows.length > 0 && nonBlankBareRows.every(row => /^\s*\d+:/.test(row.text));
    pending.hunk.body.push(...pending.rows.map(row => stripNumbers && row.bare ? row.text.replace(/^\s*\d+:/, "") : row.text));
    if (bareRows.length > 0) {
      pending.section.warnings.push(stripNumbers
        ? `Normalized ${nonBlankBareRows.length} pasted LINE:TEXT body row(s) under ${hunkName(pending.hunk)} to literal replacement text.`
        : `Accepted ${bareRows.length} body row(s) without the canonical +TEXT prefix under ${hunkName(pending.hunk)}.`);
    }
    pending = undefined;
  };

  for (let index = 0; index < lines.length; index++) {
    const sourceLine = index + 1;
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();

    if (pending) {
      if (raw.startsWith("+")) {
        for (let count = 0; count < pending.deferredBlankCount; count++) {
          pending.rows.push({ text: "", bare: true });
          pending.entries.push({ raw: "", text: "", bare: true, isMinus: false, sourceLine });
        }
        pending.deferredBlankCount = 0;
        pending.rows.push({ text: raw.slice(1), bare: false });
        pending.entries.push({ raw, text: raw.slice(1), bare: false, isMinus: false, sourceLine });
        continue;
      }
      if (pending.hunk.kind === "replace" && raw.startsWith("-")) {
        for (let count = 0; count < pending.deferredBlankCount; count++) {
          pending.entries.push({ raw: "", text: "", bare: true, isMinus: false, sourceLine });
        }
        pending.deferredBlankCount = 0;
        pending.oldRows.push({ text: raw.slice(1), sourceLine });
        pending.entries.push({ raw, text: raw.slice(1), bare: true, isMinus: true, sourceLine });
        continue;
      }
      if (trimmed === "") {
        if (pending.rows.length > 0 || pending.entries.length > 0) pending.deferredBlankCount++;
        continue;
      }
      if (!isHeaderOrOperation(trimmed)) {
        if (isMistypedSectionHeader(trimmed)) {
          throw new Error(`Line ${sourceLine}: expected [PATH#HASH] with the eight-hex hash copied from read/edit output (a literal row starting with [ is written +[…).`);
        }
        for (let count = 0; count < pending.deferredBlankCount; count++) {
          pending.rows.push({ text: "", bare: true });
          pending.entries.push({ raw: "", text: "", bare: true, isMinus: false, sourceLine });
        }
        pending.deferredBlankCount = 0;
        pending.rows.push({ text: raw, bare: true });
        pending.entries.push({ raw, text: raw, bare: true, isMinus: false, sourceLine });
        continue;
      }
      finishPending();
    }
    if (pendingMatch) {
      if (WITH_RE.test(trimmed)) {
        if (pendingMatch.phase === "with") {
          throw new Error(`Line ${sourceLine}: duplicate WITH: inside ${pendingMatch.style === "replace_match" ? "REPLACE MATCH" : "MATCH"}.`);
        }
        pendingMatch.phase = "with";
        pendingMatch.deferredUnifiedBlanks = [];
        pendingMatch.lastUnifiedKind = undefined;
        pendingMatch.deferredOldBlanks = 0;
        continue;
      }
      if (pendingMatch.phase === "unified") {
        const flushUnifiedBlanks = (nextKind: "-" | "+" | " ") => {
          if (pendingMatch!.deferredUnifiedBlanks.length === 0) return;
          const prevKind = pendingMatch!.lastUnifiedKind;
          for (const blankKind of pendingMatch!.deferredUnifiedBlanks) {
            let pushOld = true;
            let pushNew = true;
            if (blankKind === "bare") {
              if (prevKind === "-" && nextKind === "-") {
                // Blank line inside a contiguous -OLD block belongs strictly to oldRows.
                pushNew = false;
              } else if (prevKind === "+" && nextKind === "+") {
                // Bare blank line inside a contiguous +NEW block belongs strictly to newRows.
                // Bare blank lines before `' '` context or `-` old rows act as `" "` blank context
                // so Python/TS edits with unprefixed empty lines between `+NEW` and `' ' context` match cleanly!
                pushOld = false;
              } else if (prevKind === "-" && nextKind === "+") {
                // Bare empty separator line between -OLD and +NEW is visual spacing, not a literal blank line.
                pushOld = false;
                pushNew = false;
              }
            }
            if (pushOld) pendingMatch!.oldRows.push("");
            if (pushNew) pendingMatch!.newRows.push("");
            if (pushOld || pushNew) {
              (pendingMatch!.unifiedEntries ??= []).push({
                kind: pushOld && pushNew ? " " : pushNew ? "+" : "-",
                text: "",
              });
            }
          }
          pendingMatch!.deferredUnifiedBlanks = [];
        };
        if (trimmed === "") {
          if (pendingMatch.oldRows.length > 0 || pendingMatch.newRows.length > 0) {
            pendingMatch.deferredUnifiedBlanks.push(raw.startsWith(" ") ? "space" : "bare");
          }
          continue;
        }
        if (!raw.startsWith(" ") && !raw.startsWith("\t") && !raw.startsWith("-") && !raw.startsWith("+") && /^@@(?:\s.*@@)?\s*$/.test(trimmed)) {
          if (pendingMatch.oldRows.length > 0 || pendingMatch.newRows.length > 0) {
            finishPendingMatch();
            const nextHunk: Extract<Hunk, { kind: "match_replace" }> = { kind: "match_replace", oldLines: [], body: [], line: sourceLine };
            current!.hunks.push(nextHunk);
            pendingMatch = { section: current!, hunk: nextHunk, style: "replace_match", phase: "unified", oldRows: [], newRows: [], oldRawRows: [], newRawRows: [], deferredUnifiedBlanks: [], deferredOldBlanks: 0, deferredNewBlanks: 0, openedBySeparator: true };
          }
          continue;
        }
        if (raw.startsWith("-")) {
          flushUnifiedBlanks("-");
          const bodyText = raw.slice(1);
          pendingMatch.oldRows.push(bodyText);
          (pendingMatch.unifiedEntries ??= []).push({ kind: "-", text: bodyText });
          pendingMatch.hasMinusRow = true;
          pendingMatch.lastUnifiedKind = "-";
          continue;
        }
        if (raw.startsWith("+")) {
          flushUnifiedBlanks("+");
          const bodyText = raw.slice(1);
          pendingMatch.newRows.push(bodyText);
          (pendingMatch.plusOnlyRows ??= []).push(bodyText);
          (pendingMatch.unifiedEntries ??= []).push({ kind: "+", text: bodyText });
          pendingMatch.lastUnifiedKind = "+";
          continue;
        }
        if (raw.startsWith(" ") && !isHeaderOrOperation(trimmed)) {
          flushUnifiedBlanks(" ");
          const contextLine = raw.slice(1);
          pendingMatch.oldRows.push(contextLine);
          pendingMatch.newRows.push(contextLine);
          (pendingMatch.contextRows ??= []).push(contextLine);
          (pendingMatch.unifiedEntries ??= []).push({ kind: " ", text: contextLine });
          pendingMatch.lastUnifiedKind = " ";
          continue;
        }
        if (!isHeaderOrOperation(trimmed)) {
          // Forgiving unified context: treat unprefixed non-directive lines inside REPLACE MATCH: as unchanged context (' ').
          flushUnifiedBlanks(" ");
          pendingMatch.oldRows.push(raw);
          pendingMatch.newRows.push(raw);
          (pendingMatch.contextRows ??= []).push(raw);
          (pendingMatch.unifiedEntries ??= []).push({ kind: " ", text: raw });
          pendingMatch.lastUnifiedKind = " ";
          continue;
        }
        finishPendingMatch();
      } else if (pendingMatch.phase === "match") {
        if (trimmed === "") {
          if (pendingMatch.oldRawRows.length > 0) pendingMatch.deferredOldBlanks++;
          continue;
        }
        if (!isHeaderOrOperation(trimmed)) {
          for (let count = 0; count < pendingMatch.deferredOldBlanks; count++) pendingMatch.oldRawRows.push({ text: "", explicit: false });
          pendingMatch.deferredOldBlanks = 0;
          pendingMatch.oldRawRows.push({ text: raw, explicit: true });
          continue;
        }
        finishPendingMatch();
      } else {
        if (trimmed === "") {
          if (pendingMatch.newRawRows.length > 0) pendingMatch.deferredNewBlanks++;
          continue;
        }
        if (!isHeaderOrOperation(trimmed)) {
          for (let count = 0; count < pendingMatch.deferredNewBlanks; count++) pendingMatch.newRawRows.push({ text: "", explicit: false });
          pendingMatch.deferredNewBlanks = 0;
          pendingMatch.newRawRows.push({ text: raw, explicit: true });
          continue;
        }
        finishPendingMatch();
      }
    }

    if (trimmed === "" || trimmed === "*** Begin Patch") continue;
    if (trimmed === "*** End Patch") break;

    const header = HEADER_RE.exec(trimmed);
    if (header) {
      current = { path: unquotePath(header[1]!.trim()), tag: header[2]!.toUpperCase(), hunks: [], headerLine: sourceLine, warnings: [] };
      sections.push(current);
      continue;
    }
    if (trimmed.startsWith("[")) {
      throw new Error(`Line ${sourceLine}: expected [PATH#HASH] with the eight-hex hash copied from read/edit output.`);
    }
    if (!current) throw new Error(`Line ${sourceLine}: input must begin with [PATH#HASH] from read/edit output.`);

    if (CHECK_LSP_RE.test(trimmed)) {
      current.checkLsp = true;
      continue;
    }
    if (ALLOW_SYNTAX_RE.test(trimmed)) {
      current.allowSyntax = true;
      continue;
    }
    if (ALLOW_PARTIAL_RE.test(trimmed)) {
      continue;
    }
    if (DELETE_FILE_RE.test(trimmed)) {
      setFileOperation(current, { kind: "delete_file", line: sourceLine });
      continue;
    }

    const moveFile = MOVE_FILE_RE.exec(trimmed);
    if (moveFile) {
      const destination = unquotePath(moveFile[1]!.trim());
      if (!destination) throw new Error(`Line ${sourceLine}: MOVE FILE TO requires a destination path.`);
      setFileOperation(current, { kind: "move_file", destination, line: sourceLine });
      continue;
    }

    const replaceBlock = REPLACE_BLOCK_RE.exec(trimmed);
    if (replaceBlock) {
      const anchor = positiveLine(replaceBlock[1], sourceLine);
      const hunk: Hunk = { kind: "block_replace", anchor, body: [], line: sourceLine };
      current.hunks.push(hunk);
      pending = { section: current, hunk, rows: [], oldRows: [], entries: [], deferredBlankCount: 0 };
      continue;
    }

    const deleteBlock = DELETE_BLOCK_RE.exec(trimmed);
    if (deleteBlock) {
      current.hunks.push({ kind: "block_delete", anchor: positiveLine(deleteBlock[1], sourceLine), line: sourceLine });
      continue;
    }

    const insertAfterBlock = INSERT_AFTER_BLOCK_RE.exec(trimmed);
    if (insertAfterBlock) {
      const anchor = positiveLine(insertAfterBlock[1], sourceLine);
      const hunk: Hunk = { kind: "block_insert_after", anchor, body: [], line: sourceLine };
      current.hunks.push(hunk);
      pending = { section: current, hunk, rows: [], oldRows: [], entries: [], deferredBlankCount: 0 };
      continue;
    }

    const insertBeforeBlock = INSERT_BEFORE_BLOCK_RE.exec(trimmed);
    if (insertBeforeBlock) {
      const anchor = positiveLine(insertBeforeBlock[1], sourceLine);
      const hunk: Hunk = { kind: "block_insert_before", anchor, body: [], line: sourceLine };
      current.hunks.push(hunk);
      pending = { section: current, hunk, rows: [], oldRows: [], entries: [], deferredBlankCount: 0 };
      continue;
    }

    const replaceSymbol = REPLACE_SYMBOL_RE.exec(trimmed);
    if (replaceSymbol) {
      const symbol = replaceSymbol[1]!.trim();
      const hunk: Hunk = { kind: "symbol_replace", symbol, body: [], line: sourceLine };
      current.hunks.push(hunk);
      pending = { section: current, hunk, rows: [], oldRows: [], entries: [], deferredBlankCount: 0 };
      continue;
    }

    const replaceBody = REPLACE_BODY_RE.exec(trimmed);
    if (replaceBody) {
      const symbol = replaceBody[1]!.trim();
      const hunk: Hunk = { kind: "body_replace", symbol, body: [], line: sourceLine };
      current.hunks.push(hunk);
      pending = { section: current, hunk, rows: [], oldRows: [], entries: [], deferredBlankCount: 0 };
      continue;
    }
    const deleteSymbol = DELETE_SYMBOL_RE.exec(trimmed);
    if (deleteSymbol) {
      current.hunks.push({ kind: "symbol_delete", symbol: deleteSymbol[1]!.trim(), line: sourceLine });
      continue;
    }

    const insertSymbol = INSERT_SYMBOL_RE.exec(trimmed);
    if (insertSymbol) {
      const position = insertSymbol[1]!.toUpperCase() === "BEFORE" ? "before" : "after";
      const symbol = insertSymbol[2]!.trim();
      const hunk: Hunk = { kind: "symbol_insert", position, symbol, body: [], line: sourceLine };
      current.hunks.push(hunk);
      pending = { section: current, hunk, rows: [], oldRows: [], entries: [], deferredBlankCount: 0 };
      continue;
    }
    if (REPLACE_MATCH_RE.test(trimmed)) {
      const hunk: Extract<Hunk, { kind: "match_replace" }> = { kind: "match_replace", oldLines: [], body: [], line: sourceLine };
      current.hunks.push(hunk);
      pendingMatch = { section: current, hunk, style: "replace_match", phase: "unified", oldRows: [], newRows: [], oldRawRows: [], newRawRows: [], deferredUnifiedBlanks: [], deferredOldBlanks: 0, deferredNewBlanks: 0 };
      continue;
    }

    if (MATCH_RE.test(trimmed)) {
      const hunk: Extract<Hunk, { kind: "match_replace" }> = { kind: "match_replace", oldLines: [], body: [], line: sourceLine };
      current.hunks.push(hunk);
      pendingMatch = { section: current, hunk, style: "match_with", phase: "match", oldRows: [], newRows: [], oldRawRows: [], newRawRows: [], deferredUnifiedBlanks: [], deferredOldBlanks: 0, deferredNewBlanks: 0 };
      continue;
    }

    const replace = REPLACE_RE.exec(trimmed);
    if (replace) {
      const start = Number(replace[1]);
      const end = Number(replace[2] ?? replace[1]);
      const hunk: Hunk = { kind: "replace", start, end, body: [], line: sourceLine };
      validateRange(start, end, sourceLine);
      current.hunks.push(hunk);
      pending = { section: current, hunk, rows: [], oldRows: [], entries: [], deferredBlankCount: 0 };
      continue;
    }

    const deletion = DELETE_RE.exec(trimmed);
    if (deletion) {
      const start = Number(deletion[1]);
      const end = Number(deletion[2] ?? deletion[1]);
      validateRange(start, end, sourceLine);
      current.hunks.push({ kind: "delete", start, end, line: sourceLine });
      continue;
    }

    const insertion = INSERT_ANCHOR_RE.exec(trimmed);
    if (insertion) {
      const lineNumber = Number(insertion[2]);
      if (lineNumber < 1) throw new Error(`Line ${sourceLine}: line number must be positive.`);
      const hunk: Hunk = { kind: "insert", position: insertion[1]!.toUpperCase() === "BEFORE" ? "before" : "after", lineNumber, body: [], line: sourceLine };
      current.hunks.push(hunk);
      pending = { section: current, hunk, rows: [], oldRows: [], entries: [], deferredBlankCount: 0 };
      continue;
    }

    const edge = INSERT_EDGE_RE.exec(trimmed);
    if (edge) {
      const hunk: Hunk = { kind: "insert", position: edge[1]!.toUpperCase() === "START" ? "head" : "tail", body: [], line: sourceLine };
      current.hunks.push(hunk);
      pending = { section: current, hunk, rows: [], oldRows: [], entries: [], deferredBlankCount: 0 };
      continue;
    }

    if (/^(?:SWAP|DEL|INS(?:\.|\s))/i.test(trimmed)) {
      throw new Error(`Line ${sourceLine}: SWAP/DEL/INS syntax is not supported. Use the single canonical REPLACE/DELETE/INSERT language (including BLOCK AT N and SYMBOL <name> on hashed files).`);
    }
    throw new Error(`Line ${sourceLine}: expected REPLACE [MATCH|BLOCK AT|SYMBOL|BODY], MATCH:, DELETE [BLOCK AT|SYMBOL|FILE], INSERT BEFORE|AFTER|AT START|AT END|BEFORE BLOCK AT|AFTER BLOCK AT|BEFORE SYMBOL|AFTER SYMBOL, MOVE FILE TO path, or another [PATH#HASH] header.`);
  }

  finishPending();
  finishPendingMatch();
  if (sections.length === 0) throw new Error("No [PATH#HASH] edit sections found.");
  for (const section of sections) {
    if (section.fileOperation && section.hunks.length > 0) throw new Error(`Line ${section.fileOperation.line}: ${section.fileOperation.kind === "delete_file" ? "DELETE FILE" : "MOVE FILE TO"} must be the only operation under ${section.path}.`);
    if (!section.fileOperation && section.hunks.length === 0 && !section.checkLsp) throw new Error(`Line ${section.headerLine}: file section has no operations.`);
  }
  return { sections, failures: [] };
}

const OUTER_FENCE_RE = /^```[^\n]*\n([\s\S]*?)\n```$/;

function stripOuterPatchFence(normalized: string): string {
  const trimmed = normalized.trim();
  const match = OUTER_FENCE_RE.exec(trimmed);
  if (!match) return normalized;
  if (/^[ \t]*```[ \t]*$/m.test(match[1]!)) return normalized;
  return match[1]!;
}

export function parsePatch(input: string): ParsedPatch {
  const normalized = stripOuterPatchFence(input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
  const lines = normalized.split("\n");
  // Both terminators end the whole input, so honouring them inside one section
  // would silently drop everything the caller wrote after them.
  const abort = lines.findIndex(line => line.trim() === "*** Abort");
  if (abort >= 0) throw new Error(`Line ${abort + 1}: *** Abort rejects the whole input; nothing was written (a literal row is written +*** Abort).`);
  const end = lines.findIndex(line => line.trim() === "*** End Patch");
  const afterEnd = end >= 0 ? lines.findIndex((line, index) => index > end && line.trim() !== "") : -1;
  if (afterEnd >= 0) throw new Error(`Line ${afterEnd + 1}: *** End Patch at line ${end + 1} must be the last non-blank line; content after it would be dropped unapplied.`);
  const headers: Array<{ index: number; path: string; tag: string }> = [];
  for (let index = 0; index < lines.length; index++) {
    const trimmed = (lines[index] ?? "").trim();
    const header = HEADER_RE.exec(trimmed);
    if (header) headers.push({ index, path: unquotePath(header[1]!.trim()), tag: header[2]!.toUpperCase() });
  }
  if (headers.length === 0) return parsePatchSection(normalized);
  let allowPartial = false;
  for (let index = 0; index < headers[0]!.index; index++) {
    const trimmed = (lines[index] ?? "").trim();
    if (ALLOW_PARTIAL_RE.test(trimmed)) {
      allowPartial = true;
      continue;
    }
    if (trimmed && trimmed !== "*** Begin Patch") throw new Error(`Line ${index + 1}: input before the first [PATH#HASH] section is not recognized.`);
  }
  if (!allowPartial && lines.some(line => ALLOW_PARTIAL_RE.test(line.trim()))) {
    allowPartial = true;
  }

  const sections: PatchSection[] = [];
  const failures: PatchSectionFailure[] = [];
  for (let inputOrder = 0; inputOrder < headers.length; inputOrder++) {
    const header = headers[inputOrder]!;
    const end = headers[inputOrder + 1]?.index ?? lines.length;
    const chunk = lines.slice(header.index, end).join("\n");
    try {
      const parsed = parsePatchSection(chunk);
      for (const section of parsed.sections) {
        section.headerLine += header.index;
        for (const hunk of section.hunks) hunk.line += header.index;
        if (section.fileOperation) section.fileOperation.line += header.index;
        sections.push(section);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("expected [PATH#HASH]") && msg.includes("a literal row starting with [")) {
        throw error;
      }
      failures.push({ path: header.path, tag: header.tag, headerLine: header.index + 1, inputOrder, message: msg });
    }
  }
  return { sections, failures, ...(allowPartial ? { allowPartial: true } : {}) };
}

function hunkName(hunk: Exclude<Extract<Hunk, { body: string[] }>, { kind: "match_replace" }>): string {
  if (hunk.kind === "replace") return "REPLACE";
  if (hunk.kind === "block_replace") return "REPLACE BLOCK AT";
  if (hunk.kind === "block_insert_before") return "INSERT BEFORE BLOCK AT";
  if (hunk.kind === "block_insert_after") return "INSERT AFTER BLOCK AT";
  if (hunk.kind === "symbol_replace") return "REPLACE SYMBOL";
  if (hunk.kind === "body_replace") return "REPLACE BODY";
  if (hunk.kind === "symbol_insert") return hunk.position === "before" ? "INSERT BEFORE SYMBOL" : "INSERT AFTER SYMBOL";
  if (hunk.position === "head") return "INSERT AT START";
  if (hunk.position === "tail") return "INSERT AT END";
  return hunk.position === "before" ? "INSERT BEFORE" : "INSERT AFTER";
}

function unquotePath(value: string): string {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) return value.slice(1, -1);
  return value;
}

function isHeaderOrOperation(line: string): boolean {
  return HEADER_RE.test(line) || CHECK_LSP_RE.test(line) || ALLOW_SYNTAX_RE.test(line) || ALLOW_PARTIAL_RE.test(line) || DELETE_FILE_RE.test(line) || MOVE_FILE_RE.test(line) || REPLACE_MATCH_RE.test(line) || MATCH_RE.test(line) || REPLACE_BLOCK_RE.test(line) || DELETE_BLOCK_RE.test(line) || INSERT_BEFORE_BLOCK_RE.test(line) || INSERT_AFTER_BLOCK_RE.test(line) || REPLACE_SYMBOL_RE.test(line) || REPLACE_BODY_RE.test(line) || DELETE_SYMBOL_RE.test(line) || INSERT_SYMBOL_RE.test(line) || REPLACE_RE.test(line) || DELETE_RE.test(line) || INSERT_ANCHOR_RE.test(line) || INSERT_EDGE_RE.test(line) || line === "*** End Patch" || line === "*** Abort";
}

/** A `#` before the first `]` is aimed at a section header (even with trailing
 * text or no `]`), never literal file text: as a body row it would silently move
 * the next operations into the previous file. Other bracketed lines
 * (`[workspace]`, `[link](#anchor)`, `[^1]`) are ordinary TOML/markdown body rows. */
function isAttemptedHeader(line: string): boolean {
  return /^\[[^\]]*#/.test(line);
}

function isMistypedSectionHeader(line: string): boolean {
  return !line.includes("](") && /^\[[^\s#\]]+#[0-9A-Fa-f]{4,12}(?:\](?:\s|$)|$)/.test(line);
}

function positiveLine(value: string | undefined, sourceLine: number): number {
  const line = Number(value);
  if (!Number.isInteger(line) || line < 1) throw new Error(`Line ${sourceLine}: block anchor must be a positive line number.`);
  return line;
}

function validateRange(start: number, end: number, line: number): void {
  if (start < 1 || end < start) throw new Error(`Line ${line}: invalid inclusive range ${start}..${end}.`);
}

function setFileOperation(section: PatchSection, operation: FileOperation): void {
  if (section.fileOperation || section.hunks.length > 0) throw new Error(`Line ${operation.line}: whole-file operation must be the only operation under ${section.path}.`);
  section.fileOperation = operation;
}
