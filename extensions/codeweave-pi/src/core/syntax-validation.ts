import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { diffArrays } from "diff";
import { detectProjectRoot } from "./project-root.ts";
import { resolveSyntaxDiagnostics, structuralLanguage, type StructuralSyntaxResult, type SyntaxDiagnostic } from "./structural-block-resolver.ts";
import { splitLogicalLines } from "./text-normalize.ts";

const DISPLAY_LIMIT = 5;
const DETAIL_MAX_CHARS = 80;
export const SYNTAX_PARSE_BUDGET_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SYNTAX_PARSE_TIMEOUT_MS = 4_000;
const SCOPED_FALLBACK_WINDOW_RADIUS = 250;
const DIAGNOSTICS_CACHE_LIMIT = 8;
const diagnosticsCache: { resolver: SyntaxDiagnosticsResolver; key: string; diagnostics: SyntaxDiagnostic[] }[] = [];
export interface ChangedOutputSpan {
  beforeStart: number;
  beforeEnd: number;
  afterStart: number;
  afterEnd: number;
}

export interface SyntaxDiagnosticDiff {
  unabsorbed: SyntaxDiagnostic[];
  attributable: SyntaxDiagnostic[];
  changedSpans: ChangedOutputSpan[];
}
export interface SyntaxValidationNote {
  status: "worsened" | "unavailable";
  text: string;
  diagnostics: SyntaxDiagnostic[];
  newlyIntroduced?: number;
  attributable?: SyntaxDiagnostic[];
}

export type SyntaxDiagnosticsResolver = (input: { path: string; text: string; timeoutMs?: number; signal?: AbortSignal }) => Promise<StructuralSyntaxResult | undefined>;
export async function resolveCachedSyntaxDiagnostics(input: {
  path: string;
  text: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  resolveDiagnostics?: SyntaxDiagnosticsResolver;
}): Promise<SyntaxDiagnostic[] | undefined> {
  const language = structuralLanguage(input.path);
  if (!language) return undefined;
  if (Buffer.byteLength(input.text, "utf8") > SYNTAX_PARSE_BUDGET_BYTES) return undefined;
  const resolver = input.resolveDiagnostics ?? resolveSyntaxDiagnostics;
  // Keyed by language, not path: resolvers parse by grammar, so equal text in one language yields equal diagnostics.
  const cacheKey = `${language}:${createHash("sha256").update(input.text).digest("hex")}`;
  const cached = diagnosticsCache.find(entry => entry.resolver === resolver && entry.key === cacheKey);
  if (cached) return cached.diagnostics.map(diagnostic => ({ ...diagnostic }));
  const result = await resolver({ path: input.path, text: input.text, timeoutMs: input.timeoutMs, signal: input.signal });
  if (!result || input.signal?.aborted) return undefined;
  diagnosticsCache.push({ resolver, key: cacheKey, diagnostics: result.diagnostics.map(diagnostic => ({ ...diagnostic })) });
  if (diagnosticsCache.length > DIAGNOSTICS_CACHE_LIMIT) diagnosticsCache.shift();
  return result.diagnostics.map(diagnostic => ({ ...diagnostic }));
}

const STDIN_SYNTAX_TIMEOUT_MS = 2_000;

async function runStdinSyntaxCheck(
  command: string,
  args: string[],
  stdinText: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stderr: string; available: boolean }> {
  return new Promise(resolvePromise => {
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (res: { ok: boolean; stderr: string; available: boolean }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(res);
    };
    const onAbort = () => {
      try { child?.kill("SIGKILL"); } catch {}
      finish({ ok: true, stderr: "", available: false });
    };
    const timer = setTimeout(() => {
      try { child?.kill("SIGKILL"); } catch {}
      finish({ ok: true, stderr: "", available: false });
    }, STDIN_SYNTAX_TIMEOUT_MS);
    timer.unref?.();
    if (signal?.aborted) {
      finish({ ok: true, stderr: "", available: false });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      child = spawn(command, args, { stdio: ["pipe", "ignore", "pipe"] });
    } catch {
      finish({ ok: true, stderr: "", available: false });
      return;
    }
    child.on("error", () => finish({ ok: true, stderr: "", available: false }));
    child.stderr?.on("data", chunk => {
      if (stderr.length < 4096) stderr += String(chunk);
    });
    child.on("close", code => {
      finish({ ok: code === 0, stderr: stderr.trim(), available: true });
    });
    child.stdin?.on("error", () => {});
    try {
      child.stdin?.end(stdinText, "utf8");
    } catch {
      finish({ ok: true, stderr: "", available: false });
    }
  });
}

function resolvePythonSyntaxCandidates(filePath: string, cwd?: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushIfExists = (binPath: string) => {
    if (seen.has(binPath)) return;
    if (existsSync(binPath)) {
      seen.add(binPath);
      candidates.push(binPath);
    }
  };

  try {
    const absFile = resolve(cwd ?? process.cwd(), filePath);
    const fileDir = dirname(absFile);
    const projectRoot = detectProjectRoot(fileDir).root;
    pushIfExists(join(projectRoot, ".venv", "bin", "python3"));
    // Also walk up from the file directory in case a nested package owns its own `.venv`
    let cur = fileDir;
    for (let depth = 0; depth < 8; depth++) {
      pushIfExists(join(cur, ".venv", "bin", "python3"));
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {}

  if (cwd) {
    pushIfExists(join(resolve(cwd), ".venv", "bin", "python3"));
  }
  pushIfExists(join(process.cwd(), ".venv", "bin", "python3"));
  pushIfExists("/opt/homebrew/bin/python3");
  pushIfExists("/usr/local/bin/python3");
  if (!seen.has("python3")) {
    seen.add("python3");
    candidates.push("python3");
  }
  return candidates;
}

async function runNativeLanguageSyntaxGate(input: {
  path: string;
  cwd?: string;
  before: string;
  after: string;
  isGate: boolean;
  signal?: AbortSignal;
}): Promise<SyntaxValidationNote | undefined> {
  const ext = extname(input.path).toLowerCase();
  if (ext === ".py" || ext === ".pyi") {
    // Single-process stdin check (0 __pycache__ written, strictly monotonic: only refuses when `before` parses cleanly).
    // Enforces `sys.version_info >= (3, 10)` so macOS `/usr/bin/python3` 3.9.6 never falsely rejects Python 3.10+ `match`/`case`!
    const pyScript = [
      "import ast,sys",
      "if sys.version_info<(3,10):",
      " sys.stderr.write('PY_TOO_OLD\\n')",
      " sys.exit(2)",
      "raw=sys.stdin.read()",
      "nl=raw.find('\\n')",
      "n=int(raw[:nl])",
      "after=raw[nl+1:nl+1+n]",
      "before=raw[nl+1+n:]",
      "try:",
      " ast.parse(after)",
      "except SyntaxError as e:",
      " try:",
      "  ast.parse(before)",
      " except SyntaxError:",
      "  sys.exit(0)",
      " sys.stderr.write(f'{type(e).__name__}:{e.lineno or 1}:{e.offset or 1}:{e.msg}\\n')",
      " sys.exit(1)",
    ].join("\n");
    const payload = `${Array.from(input.after).length}\n${input.after}${input.before}`;
    const pyBins = resolvePythonSyntaxCandidates(input.path, input.cwd);
    let afterRes: { ok: boolean; stderr: string; available: boolean } | undefined;
    for (const pyBin of pyBins) {
      const res = await runStdinSyntaxCheck(pyBin, ["-I", "-S", "-c", pyScript], payload, input.signal);
      if (!res.available) continue;
      if (!res.ok && res.stderr.split("\n")[0]?.trim() === "PY_TOO_OLD") continue;
      afterRes = res;
      break;
    }
    if (!afterRes || !afterRes.available || afterRes.ok) return undefined;
    const firstLine = afterRes.stderr.split("\n")[0] ?? "SyntaxError:1:1:invalid syntax";
    const m = /^([A-Za-z_][A-Za-z0-9_]*):(\d+):(\d+):(.*)$/.exec(firstLine);
    const errType = m?.[1] || "SyntaxError";
    const line = Math.max(1, Number(m?.[2] ?? 1));
    const column = Math.max(1, Number(m?.[3] ?? 1));
    const msg = (m?.[4] || firstLine).trim();
    const diag: SyntaxDiagnostic & { message?: string } = {
      kind: "ERROR",
      nodeType: errType,
      line,
      column,
      endLine: line,
      endColumn: column + 1,
      message: `${errType}: ${msg}`,
    };
    const row = `  ${input.path}:${line}:${column} ${errType} (${msg})`;
    return {
      status: "worsened",
      text: input.isGate
        ? `Syntax check refused edit (1 newly introduced Python ${errType}):\n${row}`
        : `Syntax check found 1 newly introduced Python ${errType}; the mutation remains landed:\n${row}`,
      diagnostics: [diag],
      newlyIntroduced: 1,
      attributable: [diag],
    };
  }
  if (ext === ".go") {
    const afterRes = await runStdinSyntaxCheck("gofmt", ["-e"], input.after, input.signal);
    if (!afterRes.available || afterRes.ok) return undefined;
    const beforeRes = await runStdinSyntaxCheck("gofmt", ["-e"], input.before, input.signal);
    if (!beforeRes.available || !beforeRes.ok) return undefined;
    const firstLine = afterRes.stderr.split("\n").find(l => l.trim().length > 0) ?? "<standard input>:1:1: syntax error";
    const m = /:(\d+):(\d+):\s*(.*)$/.exec(firstLine);
    const line = Math.max(1, Number(m?.[1] ?? 1));
    const column = Math.max(1, Number(m?.[2] ?? 1));
    const msg = (m?.[3] || firstLine).trim();
    const diag: SyntaxDiagnostic & { message?: string } = {
      kind: "ERROR",
      nodeType: "GoSyntaxError",
      line,
      column,
      endLine: line,
      endColumn: column + 1,
      message: msg,
    };
    const row = `  ${input.path}:${line}:${column} ERROR (${msg})`;
    return {
      status: "worsened",
      text: input.isGate
        ? `Syntax check refused edit (1 newly introduced Go syntax error):\n${row}`
        : `Syntax check found 1 newly introduced Go syntax error; the mutation remains landed:\n${row}`,
      diagnostics: [diag],
      newlyIntroduced: 1,
      attributable: [diag],
    };
  }
  return undefined;
}
/** Advisory post-commit (default) or pre-commit gate syntax comparison. */
export async function validateLandedSyntax(input: {
  path: string;
  cwd?: string;
  before: string;
  after: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  resolveDiagnostics?: SyntaxDiagnosticsResolver;
  mode?: "advisory" | "gate";
}): Promise<SyntaxValidationNote | undefined> {
  if (input.before === input.after) return undefined;
  const language = structuralLanguage(input.path);
  if (!language) return undefined;
  const isGate = input.mode === "gate";
  if (input.signal?.aborted) {
    return {
      status: "unavailable",
      text: isGate ? "Syntax check cancelled before landing." : "Syntax check cancelled after the mutation landed.",
      diagnostics: [],
    };
  }
  const byteLength = Math.max(Buffer.byteLength(input.before, "utf8"), Buffer.byteLength(input.after, "utf8"));
  if (byteLength > SYNTAX_PARSE_BUDGET_BYTES) {
    return {
      status: "unavailable",
      text: `Syntax check unavailable: ${byteLength} bytes exceeds the bounded ${SYNTAX_PARSE_BUDGET_BYTES}-byte parse budget; the mutation remains landed.`,
      diagnostics: [],
    };
  }

  const effectiveTimeoutMs = input.timeoutMs ?? DEFAULT_SYNTAX_PARSE_TIMEOUT_MS;
  const [before, after] = await Promise.all([
    resolveCachedSyntaxDiagnostics({
      path: input.path,
      text: input.before,
      timeoutMs: effectiveTimeoutMs,
      signal: input.signal,
      resolveDiagnostics: input.resolveDiagnostics,
    }),
    resolveCachedSyntaxDiagnostics({
      path: input.path,
      text: input.after,
      timeoutMs: effectiveTimeoutMs,
      signal: input.signal,
      resolveDiagnostics: input.resolveDiagnostics,
    }),
  ]);
  if (input.signal?.aborted) {
    return {
      status: "unavailable",
      text: isGate ? "Syntax check cancelled before landing." : "Syntax check cancelled after the mutation landed.",
      diagnostics: [],
    };
  }
  if (before && !after) {
    // `before` parsed cleanly/successfully while `after` timed out (typically an unclosed delimiter
    // triggering catastrophic GLR error recovery across thousands of lines). Never fail open:
    // first probe a scoped ±250-line window around the edited hunk for exact line diagnostics,
    // and otherwise refuse with an explicit catastrophic-parse-timeout diagnostic.
    const changedRange = changedOutputRange(input.before, input.after);
    const beforeLines = splitLogicalLines(input.before).lines;
    const afterLines = splitLogicalLines(input.after).lines;
    const winStart = Math.max(1, changedRange.start - SCOPED_FALLBACK_WINDOW_RADIUS);
    const winEndBefore = Math.min(beforeLines.length, changedRange.end + SCOPED_FALLBACK_WINDOW_RADIUS);
    const winEndAfter = Math.min(afterLines.length, changedRange.end + SCOPED_FALLBACK_WINDOW_RADIUS);
    if (afterLines.length > SCOPED_FALLBACK_WINDOW_RADIUS * 2) {
      const beforeWin = beforeLines.slice(winStart - 1, winEndBefore).join("\n");
      const afterWin = afterLines.slice(winStart - 1, winEndAfter).join("\n");
      const [scopedBefore, scopedAfter] = await Promise.all([
        resolveCachedSyntaxDiagnostics({
          path: input.path,
          text: beforeWin,
          timeoutMs: effectiveTimeoutMs,
          signal: input.signal,
          resolveDiagnostics: input.resolveDiagnostics,
        }),
        resolveCachedSyntaxDiagnostics({
          path: input.path,
          text: afterWin,
          timeoutMs: effectiveTimeoutMs,
          signal: input.signal,
          resolveDiagnostics: input.resolveDiagnostics,
        }),
      ]);
      if (scopedBefore && scopedAfter) {
        const scopedDiff = diffSyntaxDiagnostics(beforeWin, afterWin, scopedBefore, scopedAfter);
        if (scopedDiff.unabsorbed.length > 0) {
          const shift = (d: SyntaxDiagnostic): SyntaxDiagnostic => ({
            ...d,
            line: d.line + winStart - 1,
            endLine: d.endLine + winStart - 1,
          });
          const shiftedAfter = scopedAfter.map(shift);
          const shiftedPool = (scopedBefore.length === 0 ? scopedDiff.unabsorbed : scopedDiff.attributable.length ? scopedDiff.attributable : scopedDiff.unabsorbed).map(shift);
          const shown = shiftedPool.slice(0, DISPLAY_LIMIT);
          const rows = shown.map(diagnostic => `  ${input.path}:${diagnostic.line}:${diagnostic.column} ${diagnostic.kind}${diagnostic.kind === "MISSING" ? ` ${diagnostic.nodeType}` : ""}`);
          const omitted = Math.max(0, shiftedPool.length - shown.length);
          return {
            status: "worsened",
            text: isGate
              ? `Syntax check refused edit (${scopedDiff.unabsorbed.length} newly introduced grammar problem(s) in scoped window after full-file parse timeout):\n${rows.join("\n")}${omitted ? `\n  … ${omitted} more` : ""}`
              : `Syntax check found ${scopedDiff.unabsorbed.length} newly introduced grammar problem(s) in scoped window after full-file parse timeout; the mutation remains landed:\n${rows.join("\n")}${omitted ? `\n  … ${omitted} more` : ""}`,
            diagnostics: shiftedAfter,
            newlyIntroduced: scopedDiff.unabsorbed.length,
            attributable: shown,
          };
        }
      }
    }
    const timeoutDiag: SyntaxDiagnostic = {
      line: Math.max(1, changedRange.start),
      column: 1,
      endLine: Math.max(1, changedRange.end),
      endColumn: 2,
      kind: "ERROR",
      nodeType: "PARSE_TIMEOUT",
    };
    return {
      status: "worsened",
      text: isGate
        ? `Syntax check refused edit: unclosed delimiter / catastrophic parse recovery triggered timeout around edited hunk (${input.path}:${timeoutDiag.line}; before parsed cleanly, after exceeded ${effectiveTimeoutMs}ms parse deadline).`
        : `Syntax check detected catastrophic parse recovery timeout after edit (${input.path}:${timeoutDiag.line}; before parsed cleanly, after exceeded ${effectiveTimeoutMs}ms parse deadline); the mutation remains landed.`,
      diagnostics: [timeoutDiag],
      newlyIntroduced: 1,
      attributable: [timeoutDiag],
    };
  }
  if (!before || !after) {
    return {
      status: "unavailable",
      text: `Syntax check unavailable for ${language} (worker timeout or grammar load failure); the mutation remains landed.`,
      diagnostics: [],
    };
  }
  const diff = diffSyntaxDiagnostics(input.before, input.after, before, after);
  if (diff.unabsorbed.length === 0) {
    // Wave E1: Pre-disk <25ms native stdin parser gate for Python (`IndentationError`) & Go (`gofmt -e`).
    if (!input.resolveDiagnostics) {
      const nativeNote = await runNativeLanguageSyntaxGate({
        path: input.path,
        cwd: input.cwd,
        before: input.before,
        after: input.after,
        isGate,
        signal: input.signal,
      });
      if (nativeNote) return nativeNote;
    }
    return undefined;
  }
  const newlyIntroduced = diff.unabsorbed.length;
  if (before.length > 0 && diff.attributable.length === 0) {
    const shownOutside = diff.unabsorbed.slice(0, DISPLAY_LIMIT);
    const countClause = after.length > before.length
      ? `syntax problems increased from ${before.length} to ${after.length}`
      : `${newlyIntroduced} newly introduced grammar problem(s)`;
    return {
      status: "worsened",
      text: isGate
        ? `Syntax check refused edit: ${countClause} (outside changed range).`
        : `Syntax problems ${after.length > before.length ? `increased from ${before.length} to ${after.length}` : `introduced ${newlyIntroduced} new issue(s)`}, but none intersect the changed output range; the mutation remains landed.`,
      diagnostics: after,
      newlyIntroduced,
      attributable: shownOutside,
    };
  }
  const pool = before.length === 0 ? diff.unabsorbed : diff.attributable;
  const shown = pool.slice(0, DISPLAY_LIMIT);
  const rows = shown.map(diagnostic => `  ${input.path}:${diagnostic.line}:${diagnostic.column} ${diagnostic.kind}${diagnostic.kind === "MISSING" ? ` ${diagnostic.nodeType}` : ""}`);
  const omitted = Math.max(0, pool.length - shown.length);
  return {
    status: "worsened",
    text: isGate
      ? `Syntax check refused edit (${newlyIntroduced} newly introduced or worsened grammar problem(s)):\n${rows.join("\n")}${omitted ? `\n  … ${omitted} more` : ""}`
      : `Syntax check found ${newlyIntroduced} newly introduced or worsened grammar problem(s); the mutation remains landed:\n${rows.join("\n")}${omitted ? `\n  … ${omitted} more` : ""}`,
    diagnostics: after,
    newlyIntroduced,
    attributable: shown,
  };
}

function diagnosticKey(diagnostic: SyntaxDiagnostic, lines: readonly string[]): string {
  const rawMessage = (diagnostic as SyntaxDiagnostic & { message?: string }).message;
  let normalizedMessage: string;
  if (typeof rawMessage === "string" && rawMessage.trim().length > 0) {
    normalizedMessage = rawMessage.trim().replace(/\s+/g, " ").slice(0, DETAIL_MAX_CHARS);
  } else if (diagnostic.kind === "MISSING") {
    normalizedMessage = diagnostic.nodeType;
  } else {
    const sourceLine = lines[diagnostic.line - 1] ?? "";
    normalizedMessage = sourceLine.trim().replace(/\s+/g, " ").slice(0, DETAIL_MAX_CHARS);
  }
  return `${diagnostic.kind}\0${diagnostic.nodeType}\0${normalizedMessage}`;
}

interface DiffSegment {
  kind: "equal" | "changed" | "transposed";
  beforeStart: number;
  beforeEnd: number;
  beforeCount: number;
  afterStart: number;
  afterEnd: number;
  afterCount: number;
}

function overlapsRange(diagnostic: SyntaxDiagnostic, start: number, end: number, pad = 2): boolean {
  return diagnostic.endLine >= start - pad && diagnostic.line <= end + pad;
}

function buildDiffSegments(
  beforeText: string,
  afterText: string,
  beforeLines: readonly string[],
  afterLines: readonly string[],
  afterDiagnostics: readonly SyntaxDiagnostic[],
): DiffSegment[] {
  if (beforeText === afterText) {
    if (beforeLines.length === 0) return [];
    return [{
      kind: "equal",
      beforeStart: 1,
      beforeEnd: beforeLines.length,
      beforeCount: beforeLines.length,
      afterStart: 1,
      afterEnd: afterLines.length,
      afterCount: afterLines.length,
    }];
  }

  const chunks = diffArrays([...beforeLines], [...afterLines]);
  const segments: DiffSegment[] = [];
  let bLine = 1;
  let aLine = 1;
  let index = 0;
  while (index < chunks.length) {
    const chunk = chunks[index]!;
    if (!chunk.added && !chunk.removed) {
      const len = chunk.value.length;
      if (len > 0) {
        segments.push({
          kind: "equal",
          beforeStart: bLine,
          beforeEnd: bLine + len - 1,
          beforeCount: len,
          afterStart: aLine,
          afterEnd: aLine + len - 1,
          afterCount: len,
        });
        bLine += len;
        aLine += len;
      }
      index++;
      continue;
    }
    const bStart = bLine;
    const aStart = aLine;
    let bCount = 0;
    let aCount = 0;
    while (index < chunks.length && (chunks[index]!.added || chunks[index]!.removed)) {
      const cur = chunks[index]!;
      if (cur.removed) {
        bCount += cur.value.length;
        bLine += cur.value.length;
      }
      if (cur.added) {
        aCount += cur.value.length;
        aLine += cur.value.length;
      }
      index++;
    }
    segments.push({
      kind: "changed",
      beforeStart: bStart,
      beforeEnd: bStart + bCount - 1,
      beforeCount: bCount,
      afterStart: aStart,
      afterEnd: aStart + aCount - 1,
      afterCount: aCount,
    });
  }

  // Detect spurious LCS transposition matches where fixing line N and re-authoring
  // identical broken text on adjacent line N+1 (or N-1) causes diffArrays to emit
  // [added, equal(brokenLine), removed] (or [removed, equal(brokenLine), added]).
  // Only demote when every line in the equal slice is covered by a local after-diagnostic
  // (zero clean surviving anchor lines) and the flanking edits shift across it.
  const allLinesCoveredByLocalAfterDiag = (start: number, end: number): boolean => {
    if (afterDiagnostics.length === 0 || end < start) return false;
    for (let line = start; line <= end; line++) {
      if (!afterDiagnostics.some(d => d.line >= start && d.line <= end && d.line <= line && line <= d.endLine)) {
        return false;
      }
    }
    return true;
  };

  for (let i = 1; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (seg.kind !== "equal") continue;
    const prev = segments[i - 1]!;
    const next = segments[i + 1]!;
    if (prev.kind !== "changed" || next.kind !== "changed") continue;
    const prevNet = prev.afterCount - prev.beforeCount;
    const nextNet = next.afterCount - next.beforeCount;
    const isShiftSandwich =
      prevNet * nextNet < 0
      || (prev.beforeCount === 0 && prev.afterCount > 0 && next.beforeCount > 0)
      || (prev.beforeCount > 0 && prev.afterCount === 0 && next.afterCount > 0);
    if (isShiftSandwich && allLinesCoveredByLocalAfterDiag(seg.afterStart, seg.afterEnd)) {
      seg.kind = "transposed";
    }
  }

  return segments;
}

function spansFromSegments(
  beforeText: string,
  afterText: string,
  beforeLines: readonly string[],
  afterLines: readonly string[],
  segments: readonly DiffSegment[],
): ChangedOutputSpan[] {
  if (beforeText === afterText) return [];
  const spans: ChangedOutputSpan[] = [];
  let index = 0;
  while (index < segments.length) {
    if (segments[index]!.kind === "equal") {
      index++;
      continue;
    }
    const first = segments[index]!;
    const bStart = first.beforeStart;
    const aStart = first.afterStart;
    let bCount = 0;
    let aCount = 0;
    while (index < segments.length && segments[index]!.kind !== "equal") {
      bCount += segments[index]!.beforeCount;
      aCount += segments[index]!.afterCount;
      index++;
    }
    spans.push({
      beforeStart: bCount > 0 ? bStart : Math.max(1, bStart - 1),
      beforeEnd: bCount > 0 ? bStart + bCount - 1 : Math.min(Math.max(1, beforeLines.length), bStart),
      afterStart: aCount > 0 ? aStart : Math.max(1, aStart - 1),
      afterEnd: aCount > 0 ? aStart + aCount - 1 : Math.min(Math.max(1, afterLines.length), aStart),
    });
  }
  if (spans.length === 0) {
    const range = changedOutputRange(beforeText, afterText);
    spans.push({ beforeStart: range.start, beforeEnd: range.end, afterStart: range.start, afterEnd: range.end });
  }
  return spans;
}

/**
 * Line-preserving diagnostic diff:
 * - Pre-existing errors absorb post-edit errors ONLY on unchanged surviving lines
 *   (mapped 1:1 through `diffArrays` equal hunks, accounting for line shifts) OR on
 *   lines inside a changed hunk that are verbatim identical to a pre-existing error
 *   line in that exact same hunk.
 * - A post-edit error on a newly authored `+` line (or a broken line re-authored onto
 *   an adjacent replaced line) is never absorbed by a fixed/deleted pre-existing error.
 */
export function diffSyntaxDiagnostics(
  beforeText: string,
  afterText: string,
  before: readonly SyntaxDiagnostic[],
  after: readonly SyntaxDiagnostic[],
): SyntaxDiagnosticDiff {
  const beforeLines = splitLogicalLines(beforeText).lines;
  const afterLines = splitLogicalLines(afterText).lines;
  const segments = buildDiffSegments(beforeText, afterText, beforeLines, afterLines, after);
  const changedSpans = spansFromSegments(beforeText, afterText, beforeLines, afterLines, segments);

  const survivingBeforeLines = new Set<number>();
  const afterLineToBeforeLine = new Map<number, number>();
  const beforeLineToHunk = new Map<number, number>();
  const afterLineToHunk = new Map<number, number>();

  let hunkIndex = 0;
  for (const seg of segments) {
    if (seg.kind === "equal") {
      for (let offset = 0; offset < seg.afterCount; offset++) {
        const b = seg.beforeStart + offset;
        const a = seg.afterStart + offset;
        survivingBeforeLines.add(b);
        afterLineToBeforeLine.set(a, b);
      }
    } else if (seg.kind === "changed") {
      const idx = hunkIndex++;
      for (let b = seg.beforeStart; b <= seg.beforeEnd; b++) {
        beforeLineToHunk.set(b, idx);
      }
      for (let a = seg.afterStart; a <= seg.afterEnd; a++) {
        afterLineToHunk.set(a, idx);
      }
    }
    // "transposed" segments are intentionally excluded from both surviving and hunk absorption pools.
  }

  const survivingBeforeCounts = new Map<string, number>();
  const hunkBeforeCounts = new Map<string, number>();
  for (const diagnostic of before) {
    const key = diagnosticKey(diagnostic, beforeLines);
    if (survivingBeforeLines.has(diagnostic.line) || diagnostic.line > beforeLines.length) {
      const slot = `${diagnostic.line}\0${key}`;
      survivingBeforeCounts.set(slot, (survivingBeforeCounts.get(slot) ?? 0) + 1);
      continue;
    }
    const hunk = beforeLineToHunk.get(diagnostic.line);
    if (hunk !== undefined) {
      const exactLine = beforeLines[diagnostic.line - 1] ?? "";
      const slot = `${hunk}\0${exactLine}\0${key}`;
      hunkBeforeCounts.set(slot, (hunkBeforeCounts.get(slot) ?? 0) + 1);
    }
  }

  const eofShift = afterLines.length - beforeLines.length;
  const unabsorbed: SyntaxDiagnostic[] = [];
  const attributable: SyntaxDiagnostic[] = [];
  for (const diagnostic of after) {
    const key = diagnosticKey(diagnostic, afterLines);
    const mappedBeforeLine = afterLineToBeforeLine.get(diagnostic.line)
      ?? (diagnostic.line > afterLines.length ? diagnostic.line - eofShift : undefined);
    if (mappedBeforeLine !== undefined) {
      const slot = `${mappedBeforeLine}\0${key}`;
      const count = survivingBeforeCounts.get(slot) ?? 0;
      if (count > 0) {
        survivingBeforeCounts.set(slot, count - 1);
        continue;
      }
    } else {
      const hunk = afterLineToHunk.get(diagnostic.line);
      if (hunk !== undefined) {
        const exactLine = afterLines[diagnostic.line - 1] ?? "";
        const slot = `${hunk}\0${exactLine}\0${key}`;
        const count = hunkBeforeCounts.get(slot) ?? 0;
        if (count > 0) {
          hunkBeforeCounts.set(slot, count - 1);
          continue;
        }
      }
    }
    unabsorbed.push(diagnostic);
    if (changedSpans.some(span => overlapsRange(diagnostic, span.afterStart, span.afterEnd, 2))) {
      attributable.push(diagnostic);
    }
  }

  return { unabsorbed, attributable, changedSpans };
}

export function changedOutputRange(before: string, after: string): { start: number; end: number } {
  const left = splitLogicalLines(before).lines;
  const right = splitLogicalLines(after).lines;
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  let suffix = 0;
  while (suffix < left.length - prefix && suffix < right.length - prefix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix++;
  return { start: prefix + 1, end: Math.max(prefix + 1, right.length - suffix) };
}
