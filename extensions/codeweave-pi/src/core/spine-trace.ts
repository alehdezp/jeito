// Loop A: Clue -> Execution Spine & AST Variable/Prop Value-Trace (`DECL -> WRITE -> DERIVE -> GUARD -> SINK`).
// Produces contiguous numbered `[path#HASH]` islands (merge gap <=3L, ±2 context lines, explicit
// `… (+K unseen lines: A..B) …` separators), cross-referenced against `SessionSeenLedger`
// (`↳ live [path#HASH:A..B]`), and seeded into `SnapshotStore` with exact island `seenLines`.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type * as TypeScriptModule from "typescript";

import { isTestLikePath } from "./edges-footer.ts";
import {
  findSameFileSymbolCallers,
  graphCallers,
  resolveEffectiveProjectRoot,
} from "./graph-primitives.ts";
import { canonicalExistingPath, displayPath } from "./path-resolve.ts";
import { callPiNav } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { formatHeader, formatNumberedLines, type Interval } from "./read-renderer.ts";
import { getSessionSeenLedger, type SessionSeenLedger } from "./session-seen-ledger.ts";
import { computeDigest, computeTag, snapshots, type SnapshotBlock } from "./snapshot-store.ts";
import { blankOutStringsAndComments } from "./source-mask.ts";
import { extractBlockSymbolInfo, resolveStructuralBlocks } from "./structural-block-resolver.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";
import type { SeenAuthorityRecord } from "./connected-slice.ts";

const execFileP = promisify(execFile);
const requireTs = createRequire(import.meta.url);
let cachedTypeScript: typeof TypeScriptModule | null | undefined;

function loadTypeScript(): typeof TypeScriptModule | null {
  if (cachedTypeScript !== undefined) return cachedTypeScript;
  try {
    cachedTypeScript = requireTs("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTypeScript = null;
  }
  return cachedTypeScript;
}

const JS_TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const RG_CODE_GLOB = "*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py,pyi,rs,go,rb,java,kt,swift,c,cc,cpp,h,hpp,cs,php,vue,svelte}";
const RG_EXCLUDE_GLOB = "!**/{node_modules,.git,dist,build,.next,.nuxt,out,coverage,target,.venv,venv,__pycache__,.turbo,.cache}/**";
const CODE_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|pyi|rs|go|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|vue|svelte)$/i;
const SCRIPT_OR_BENCH_RE = /(?:^|\/)(?:bench(?:marks?)?|evals?|fixtures?|examples?)(?:\/|$)/i;
const CLUE_STOP_WORDS = new Set([
  "a", "an", "the", "to", "in", "on", "of", "for", "and", "or", "is", "are", "was", "were",
  "be", "been", "with", "from", "by", "at", "as", "it", "its", "this", "that", "into",
  "how", "does", "what", "where", "when", "why", "which", "who", "do", "not", "no", "can",
  "after", "before", "another", "other", "start", "starts", "started", "work", "working",
  "get", "gets", "getting", "got", "add", "added", "adding", "know", "knows", "still",
  "happen", "happens", "happened", "make", "makes", "made", "use", "used", "using",
  "harness", "system", "codebase", "project", "application", "repo", "repository",
]);

export type TraceTag = "ENTRY" | "DECL" | "WRITE" | "DERIVE" | "GUARD" | "SINK" | "CLUE" | "FEEDER" | "CALLER";

const TAG_ORDER: Record<TraceTag, number> = {
  FEEDER: 0,
  CALLER: 1,
  ENTRY: 2,
  DECL: 3,
  WRITE: 4,
  DERIVE: 5,
  GUARD: 6,
  CLUE: 7,
  SINK: 8,
};

export interface TraceHit {
  line: number;
  tags: TraceTag[];
  contextBefore?: number;
  contextAfter?: number;
  priority?: number;
}

export interface RenderedIsland {
  start: number;
  end: number;
  tags: TraceTag[];
  elided: boolean;
  text: string;
}

export interface ContiguousIslandsResult {
  canonicalPath: string;
  displayPath: string;
  hash: string;
  digest: string;
  islands: RenderedIsland[];
  seenLines: number[];
  intervals: Interval[];
  text: string;
}

export interface PropFeeder {
  path: string;
  line: number;
  expr: string;
  preview: string;
  isTest: boolean;
}

export interface SpineCandidateContinuation {
  owner: string;
  path: string;
  symbol?: string;
  hash?: string;
  startLine: number;
  endLine: number;
  matchedTokens: string[];
  score: number;
  next: {
    tool: "read";
    args: { path: string };
  };
}

export interface SpineTraceResult {
  ok: boolean;
  kind: "clue_spine" | "value_trace";
  query: string;
  rareAnchorMatched?: boolean;
  candidates?: SpineCandidateContinuation[];
  anchor?: {
    path: string;
    canonicalPath: string;
    symbol?: string;
    bindingKind?: "state" | "local" | "prop" | "param" | "field";
    setter?: string;
    startLine: number;
    endLine: number;
    hash: string;
  };
  flowHeader: string;
  feeders?: PropFeeder[];
  islands: Array<{ path: string; hash: string; start: number; end: number; tags: TraceTag[]; elided: boolean }>;
  seen: SeenAuthorityRecord[];
  text: string;
  complete: boolean;
  error?: string;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readNormalizedFile(canonicalPath: string): { normalized: string; lines: string[]; digest: string; tag: string } | undefined {
  try {
    const st = statSync(canonicalPath);
    if (!st.isFile() || st.size === 0 || st.size > 1_500_000) return undefined;
    const raw = readFileSync(canonicalPath, "utf8");
    const normalized = normalizeToLF(stripBom(raw).text);
    return {
      normalized,
      lines: splitLogicalLines(normalized).lines,
      digest: computeDigest(normalized),
      tag: computeTag(normalized),
    };
  } catch {
    return undefined;
  }
}

function sortUniqueTags(tags: Iterable<TraceTag>): TraceTag[] {
  return [...new Set(tags)].sort((a, b) => (TAG_ORDER[a] ?? 99) - (TAG_ORDER[b] ?? 99));
}

function formatTagBanner(tags: readonly TraceTag[]): string {
  if (tags.length === 0) return "";
  if (tags.length === 1) return `[${tags[0]}]`;
  return `[${tags.join(" -> ")}]`;
}

/**
 * Merges trace hits into contiguous numbered `[path#HASH]` islands (`mergeGap <= 3L`, `±2` context),
 * emits explicit `… (+K unseen lines: A..B) …` separators, cross-checks `SessionSeenLedger` for
 * `↳ live [path#HASH:A..B]` dedupe, and seeds exact island `seenLines` into `SnapshotStore`.
 */
export async function renderContiguousIslands(params: {
  canonicalPath: string;
  display: string;
  normalized: string;
  lines: readonly string[];
  digest: string;
  tag: string;
  hits: readonly TraceHit[];
  ledger: SessionSeenLedger;
  seen: SeenAuthorityRecord[];
  mergeGap?: number;
  defaultContext?: number;
  maxIslands?: number;
  maxTotalLines?: number;
  signal?: AbortSignal;
}): Promise<ContiguousIslandsResult> {
  const totalLines = params.lines.length;
  const mergeGap = params.mergeGap ?? 3;
  const defaultContext = params.defaultContext ?? 2;
  const maxIslands = params.maxIslands ?? 8;
  const maxTotalLines = params.maxTotalLines ?? 120;

  type RawWin = { start: number; end: number; tags: Set<TraceTag>; priority: number };
  const rawWins: RawWin[] = [];
  for (const hit of params.hits) {
    if (!Number.isInteger(hit.line) || hit.line < 1 || hit.line > totalLines) continue;
    const cb = hit.contextBefore ?? defaultContext;
    const ca = hit.contextAfter ?? defaultContext;
    rawWins.push({
      start: Math.max(1, hit.line - cb),
      end: Math.min(totalLines, hit.line + ca),
      tags: new Set(hit.tags),
      priority: hit.priority ?? 1,
    });
  }
  rawWins.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: RawWin[] = [];
  for (const w of rawWins) {
    const prev = merged.at(-1);
    if (prev && w.start <= prev.end + 1 + mergeGap) {
      prev.end = Math.max(prev.end, w.end);
      for (const t of w.tags) prev.tags.add(t);
      prev.priority = Math.max(prev.priority, w.priority);
    } else {
      merged.push({ start: w.start, end: w.end, tags: new Set(w.tags), priority: w.priority });
    }
  }

  // Cap islands/lines while always preserving highest-priority anchors (ENTRY/DECL/CLUE/WRITE/SINK)
  let selected = merged;
  if (selected.length > maxIslands) {
    // Guarantee coverage of essential flow roles (DECL, WRITE, GUARD, terminal SINK) before filling remaining slots!
    const pickedIndices = new Set<number>();
    const pickFirstWith = (tag: TraceTag) => {
      const idx = selected.findIndex((w, i) => !pickedIndices.has(i) && w.tags.has(tag));
      if (idx >= 0) pickedIndices.add(idx);
    };
    const pickLastWith = (tag: TraceTag) => {
      for (let i = selected.length - 1; i >= 0; i--) {
        if (!pickedIndices.has(i) && selected[i]!.tags.has(tag)) {
          pickedIndices.add(i);
          return;
        }
      }
    };
    pickFirstWith("ENTRY");
    pickFirstWith("DECL");
    pickFirstWith("WRITE");
    pickFirstWith("GUARD");
    pickLastWith("SINK");
    const remaining = selected
      .map((w, idx) => {
        const roleBonus = (w.tags.has("DECL") ? 6 : 0)
          + (w.tags.has("WRITE") ? 5 : 0)
          + (w.tags.has("GUARD") ? 4 : 0)
          + (w.tags.has("SINK") ? 4 : 0)
          + (w.tags.has("CLUE") ? 5 : 0);
        return { w, idx, rank: w.priority * 2 + roleBonus };
      })
      .filter(x => !pickedIndices.has(x.idx))
      .sort((a, b) => b.rank - a.rank || a.idx - b.idx);
    for (const item of remaining) {
      if (pickedIndices.size >= maxIslands) break;
      pickedIndices.add(item.idx);
    }
    selected = [...pickedIndices].sort((a, b) => a - b).map(i => selected[i]!);
  }

  const bounded: RawWin[] = [];
  let lineBudgetUsed = 0;
  for (const w of selected) {
    const spanLen = w.end - w.start + 1;
    if (bounded.length > 0 && lineBudgetUsed + spanLen > maxTotalLines) {
      // If high-priority (e.g. SINK/WRITE/CLUE), shrink to tight 5-line window instead of dropping
      if (w.priority >= 3 && lineBudgetUsed + 5 <= maxTotalLines + 15) {
        const mid = Math.floor((w.start + w.end) / 2);
        const s = Math.max(w.start, mid - 2);
        const e = Math.min(w.end, mid + 2);
        bounded.push({ start: s, end: e, tags: w.tags, priority: w.priority });
        lineBudgetUsed += e - s + 1;
      }
      continue;
    }
    bounded.push(w);
    lineBudgetUsed += spanLen;
  }

  const structural = await resolveStructuralBlocks({
    path: params.canonicalPath,
    text: params.normalized,
    timeoutMs: 350,
    signal: params.signal,
  }).catch(() => undefined);

  const islands: RenderedIsland[] = [];
  const exactSeenLines: number[] = [];
  const seenSet = new Set<number>();
  const intervals: Interval[] = [];
  const outParts: string[] = [formatHeader(params.display, params.tag)];

  for (let i = 0; i < bounded.length; i++) {
    const w = bounded[i]!;
    if (i > 0) {
      const prev = bounded[i - 1]!;
      const gapStart = prev.end + 1;
      const gapEnd = w.start - 1;
      if (gapEnd >= gapStart) {
        const gapCount = gapEnd - gapStart + 1;
        outParts.push(`… (+${gapCount} unseen line${gapCount === 1 ? "" : "s"}: ${gapStart}..${gapEnd}) …`);
      }
    }
    const tags = sortUniqueTags(w.tags);
    const tagBanner = formatTagBanner(tags);
    const seenCheck = params.ledger.checkNeighbor({
      canonicalPath: params.canonicalPath,
      digest: params.digest,
      start: w.start,
      end: w.end,
      fresh: false,
      dedupe: "session",
    });

    for (let ln = w.start; ln <= w.end; ln++) {
      if (!seenSet.has(ln)) {
        seenSet.add(ln);
        exactSeenLines.push(ln);
      }
    }
    intervals.push({ start: w.start, end: w.end });

    if (seenCheck.elide) {
      const liveRef = `↳ live [${params.display}#${params.tag}:${w.start}..${w.end}]`;
      const line = tagBanner ? `${tagBanner} ${liveRef}` : liveRef;
      outParts.push(line);
      islands.push({ start: w.start, end: w.end, tags, elided: true, text: line });
    } else {
      const rangeTag = w.start === w.end ? `L${w.start}` : `L${w.start}..${w.end}`;
      const header = tagBanner ? `── ${tagBanner} ${rangeTag} ──` : "";
      const numbered = formatNumberedLines(params.lines.slice(w.start - 1, w.end), w.start);
      const blockText = header ? `${header}\n${numbered}` : numbered;
      outParts.push(blockText);
      islands.push({ start: w.start, end: w.end, tags, elided: false, text: blockText });
    }
  }

  exactSeenLines.sort((a, b) => a - b);
  const coveredBlocks: SnapshotBlock[] = (structural?.blocks ?? []).filter(b => {
    for (let ln = b.start; ln <= b.end; ln++) {
      if (!seenSet.has(ln)) return false;
    }
    return true;
  });

  // Seed SnapshotStore with ONLY the exact island seenLines (unseen gaps stay guarded!)
  const snap = snapshots.record(
    params.canonicalPath,
    params.normalized,
    exactSeenLines,
    coveredBlocks.length > 0 ? coveredBlocks : undefined,
  );
  const fullDelivered = exactSeenLines.length >= totalLines && totalLines > 0;
  params.ledger.record({
    canonicalPath: params.canonicalPath,
    displayPath: params.display,
    digest: params.digest,
    tag: snap.tag,
    intervals,
    fullDelivered,
    lineCount: totalLines,
  });
  params.seen.push({
    path: params.display,
    canonicalPath: params.canonicalPath,
    tag: snap.tag,
    digest: params.digest,
    intervals,
    ...(coveredBlocks.length > 0 ? { blocks: coveredBlocks } : {}),
  });

  return {
    canonicalPath: params.canonicalPath,
    displayPath: params.display,
    hash: snap.tag,
    digest: params.digest,
    islands,
    seenLines: exactSeenLines,
    intervals,
    text: outParts.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// Fast bounded ripgrep helpers
// ---------------------------------------------------------------------------

interface RgHit {
  path: string;
  line: number;
  text: string;
}

async function runRgCodeSearch(params: {
  projectRoot: string;
  pattern: string;
  fixed?: boolean;
  ignoreCase?: boolean;
  maxCountPerFile?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<RgHit[]> {
  const args = [
    "-n",
    "--no-heading",
    "--color=never",
    "--no-messages",
    "--glob",
    RG_CODE_GLOB,
    "--glob",
    RG_EXCLUDE_GLOB,
  ];
  if (params.fixed) args.push("-F");
  if (params.ignoreCase) args.push("-i");
  if (params.maxCountPerFile) args.push("-m", String(params.maxCountPerFile));
  args.push("-e", params.pattern, "--", params.projectRoot);
  try {
    const { stdout } = await execFileP("rg", args, {
      timeout: params.timeoutMs ?? 1_600,
      maxBuffer: 2 * 1024 * 1024,
      signal: params.signal,
    });
    const out: RgHit[] = [];
    for (const raw of String(stdout ?? "").split(/\r?\n/)) {
      if (!raw) continue;
      const m = /^(.+?):(\d+):(.*)$/.exec(raw);
      if (!m) continue;
      out.push({ path: m[1]!, line: Number(m[2]!), text: m[3]! });
    }
    return out;
  } catch (err: any) {
    if (err?.code === 1 && !err?.killed && !err?.signal) return [];
    return [];
  }
}

function tokenizeClue(clue: string): string[] {
  const raw = clue
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9_]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(t => t.length >= 2 && !CLUE_STOP_WORDS.has(t));
  return [...new Set(raw)];
}

function isStringLiteralLine(text: string, needle: string): boolean {
  const lowText = text.toLowerCase();
  const idx = lowText.indexOf(needle.toLowerCase());
  if (idx < 0) return false;
  const before = text.slice(0, idx);
  const singleQuotes = (before.match(/'/g) ?? []).length;
  const doubleQuotes = (before.match(/"/g) ?? []).length;
  const backticks = (before.match(/`/g) ?? []).length;
  return singleQuotes % 2 === 1 || doubleQuotes % 2 === 1 || backticks % 2 === 1;
}

function pathTierScore(relPath: string): number {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  if (isTestLikePath(norm)) return -8;
  if (SCRIPT_OR_BENCH_RE.test(norm)) return -4;
  if (/(?:^|\/)scripts?\//.test(norm)) return -1;
  if (/(?:^|\/)(?:src|app|backend|frontend|lib|pkg|internal|core|server|client|api|extensions|packages|crates|services|cmd)\//.test(norm)) return 6;
  return 2;
}

function findEnclosingBlock(
  blocks: readonly SnapshotBlock[],
  lines: readonly string[],
  targetLine: number,
): { name: string; qualifiedName: string; kind: string; start: number; end: number } | undefined {
  const infos = extractBlockSymbolInfo(blocks, lines as string[]);
  const containing = infos
    .filter(info => info.block.start <= targetLine && info.block.end >= targetLine)
    .sort((a, b) => (a.block.end - a.block.start) - (b.block.end - b.block.start));
  const best = containing[0];
  if (best) {
    return {
      name: best.name,
      qualifiedName: best.qualifiedName,
      kind: best.block.kind,
      start: best.block.start,
      end: best.block.end,
    };
  }
  // Fallback for Python/TS indentation or top-level def scan above targetLine
  for (let i = Math.min(targetLine - 1, lines.length - 1); i >= Math.max(0, targetLine - 220); i--) {
    const ln = lines[i]!;
    const pyDef = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(ln);
    if (pyDef?.[1]) {
      let end = targetLine;
      for (let j = i + 1; j < lines.length; j++) {
        const cur = lines[j]!;
        if (cur.trim() && !/^\s/.test(cur) && !cur.trim().startsWith("#")) {
          end = j;
          break;
        }
        end = j + 1;
      }
      return { name: pyDef[1], qualifiedName: pyDef[1], kind: "function", start: i + 1, end };
    }
    const tsFn = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(ln);
    if (tsFn?.[1]) {
      return { name: tsFn[1], qualifiedName: tsFn[1], kind: "function", start: i + 1, end: Math.min(lines.length, targetLine + 30) };
    }
  }
  return undefined;
}

function findSameFileCliOrRouteEntry(lines: readonly string[], symName: string, excludeStart: number, excludeEnd: number): { line: number; label: string } | undefined {
  const esc = escapeRe(symName);
  const patterns: Array<{ re: RegExp; label: (m: RegExpExecArray) => string }> = [
    { re: new RegExp(`set_defaults\\([^)]*func\\s*=\\s*${esc}\\b`), label: () => `CLI(${symName})` },
    { re: new RegExp(`add_parser\\(\\s*["']${esc}["']`), label: () => `CLI(${symName})` },
    { re: new RegExp(`["']${esc}["']\\s*:\\s*${esc}\\b`), label: () => `dispatch(${symName})` },
    { re: new RegExp(`\\b(?:app|router|cli|server|subparsers|cmd)\\.(?:get|post|put|patch|delete|use|command|add_parser)\\([^\\n]*\\b${esc}\\b`), label: () => `route(${symName})` },
  ];
  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    if (ln >= excludeStart && ln <= excludeEnd) continue;
    const text = lines[i]!;
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    for (const p of patterns) {
      const m = p.re.exec(text);
      if (m) return { line: ln, label: p.label(m) };
    }
    // Multi-line CLI/subcommand registration: `"share",\n  share,`
    if (new RegExp(`^["']${esc}["']\\s*,?$`).test(trimmed)) {
      const next = (lines[i + 1] ?? "").trim();
      if (new RegExp(`^${esc}\\b\\s*[,)]`).test(next)) {
        return { line: ln, label: `CLI(${symName})` };
      }
    }
  }
  return undefined;
}

function summarizeGuardCondition(trimmed: string, isPy: boolean): string {
  let cond = "";
  if (isPy) {
    const m = /^(?:if|elif)\s+(.+?):\s*(?:#.*)?$/.exec(trimmed);
    cond = m?.[1] ?? trimmed.replace(/^(?:if|elif)\s+/, "");
  } else {
    const m = /^(?:if|else\s+if|switch)\s*\((.+)/.exec(trimmed);
    if (m?.[1]) {
      let depth = 1;
      let endIdx = 0;
      for (let i = 0; i < m[1].length; i++) {
        const ch = m[1][i];
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) { endIdx = i; break; }
        }
      }
      cond = endIdx > 0 ? m[1].slice(0, endIdx) : m[1];
    }
  }
  cond = cond.replace(/\s+/g, " ").trim();
  // If the condition is a function call with long arguments (e.g. `not _verify_identity(f"http://...")`), keep the clean callee predicate
  const callPred = /^(not\s+|!)?([A-Za-z_][A-Za-z0-9_.]*)\s*\(/.exec(cond);
  if (callPred?.[2] && cond.length > 26) {
    const neg = callPred[1] ? (callPred[1].startsWith("not") ? "not " : "!") : "";
    return `${neg}${callPred[2]}()`;
  }
  return cond.length > 30 ? `${cond.slice(0, 27).trimEnd()}…` : (cond || "guard");
}

function extractIntraFunctionMilestones(params: {
  lines: readonly string[];
  start: number;
  end: number;
  clueLines: ReadonlySet<number>;
  ext: string;
}): {
  guardLines: Array<{ line: number; label: string }>;
  sinkLines: Array<{ line: number; label: string }>;
} {
  const guardLines: Array<{ line: number; label: string }> = [];
  const sinkLines: Array<{ line: number; label: string }> = [];
  const isPy = params.ext === ".py" || params.ext === ".pyi";

  for (let ln = params.start + 1; ln <= params.end; ln++) {
    const raw = params.lines[ln - 1] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

    const isGuard = isPy
      ? /^(?:if|elif)\s+/.test(trimmed)
      : /^(?:if|else\s+if|switch)\s*\(/.test(trimmed);
    const isThrowOrRaise = isPy
      ? /^raise\b/.test(trimmed)
      : /^throw\b/.test(trimmed);
    const isReturn = /^return\b/.test(trimmed);
    const isPersistOrEffect = /\b(?:\.save\(|\.write_text\(|setQueryParams\(|setSearchParams\(|navigate\(|fetch\(|subprocess\.Popen\(|execFile|spawn\()/.test(trimmed);

    if (isGuard) {
      // Check if this guard raises/throws/returns within the next 4 lines OR sits near a clue line
      const lookahead = params.lines.slice(ln, Math.min(params.end, ln + 4)).join("\n");
      const guardThrows = isPy ? /\braise\b/.test(lookahead) : /\bthrow\b|\breturn\b/.test(lookahead);
      const nearClue = [...params.clueLines].some(cl => Math.abs(cl - ln) <= 5);
      if (guardThrows || nearClue) {
        const cond = summarizeGuardCondition(trimmed, isPy);
        guardLines.push({ line: ln, label: cond });
      }
    }
    if (isThrowOrRaise) {
      const errMatch = /(?:raise|throw)\s+(?:new\s+)?([A-Za-z_][A-Za-z0-9_.]*)/.exec(trimmed);
      sinkLines.push({ line: ln, label: errMatch?.[1] ? `${isPy ? "raise" : "throw"} ${errMatch[1]}` : (isPy ? "raise" : "throw") });
    } else if (isPersistOrEffect) {
      const callMatch = /([A-Za-z_][A-Za-z0-9_.]*)\s*\(/.exec(trimmed);
      sinkLines.push({ line: ln, label: callMatch?.[1] ? `${callMatch[1]}()` : "sink" });
    } else if (isReturn && ln >= params.end - 18) {
      sinkLines.push({ line: ln, label: "return" });
    }
  }
  return { guardLines, sinkLines };
}

// ---------------------------------------------------------------------------
// 1. Multi-Word Clue / Error / Feature Phrase -> Execution Spine
// ---------------------------------------------------------------------------

export async function buildClueSpineTrace(request: {
  query: string;
  cwd: string;
  limit?: number;
  sessionId?: string;
  branchEntries?: readonly any[];
  signal?: AbortSignal;
}): Promise<SpineTraceResult> {
  const cwd = (() => { try { return canonicalExistingPath(request.cwd); } catch { return request.cwd; } })();
  const projectRoot = detectProjectRoot(cwd).root;
  const query = request.query.trim();
  const tokens = tokenizeClue(query);
  const ledger = getSessionSeenLedger(request.sessionId);
  if (request.branchEntries) ledger.syncBranchCompressMarker(request.branchEntries);

  // Parallel Signal A (exact phrase rg) + Signal B (pi-nav ranked BM25F)
  const [exactHits, piNavRanked] = await Promise.all([
    runRgCodeSearch({
      projectRoot,
      pattern: query,
      fixed: true,
      ignoreCase: true,
      maxCountPerFile: 6,
      signal: request.signal,
      timeoutMs: 1_500,
    }),
    callPiNav({
      root: projectRoot,
      operation: "pi_nav_search",
      args: { pattern: query, output: "ranked", visibility: "project" },
      timeoutMs: 1_400,
      signal: request.signal,
    }).catch(() => undefined),
  ]);

  interface FileCandidate {
    absPath: string;
    relPath: string;
    score: number;
    peakWeight: number;
    isTest: boolean;
    hitLines: Array<{ line: number; text: string; weight: number }>;
    symbolHint?: string;
  }
  const byFile = new Map<string, FileCandidate>();

  const isImportOrReexportLine = (lineText: string): boolean => {
    const t = lineText.trim();
    if (!t) return false;
    return /^(?:import\b|export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\b|from\s+\S+\s+import\b|use\s+[A-Za-z0-9_:]+\s*;)/.test(t);
  };

  const addCandidateHit = (absPath: string, line: number, text: string, weight: number, symbolHint?: string) => {
    if (!CODE_SOURCE_EXT_RE.test(absPath)) return;
    let canon = absPath;
    try { canon = canonicalExistingPath(absPath); } catch {}
    const rel = displayPath(cwd, canon);
    const isTestFile = isTestLikePath(rel);
    const importScaled = isImportOrReexportLine(text) ? Math.max(0.5, weight * 0.15) : weight;
    const effectiveWeight = isTestFile ? importScaled * 0.28 : importScaled;
    let cand = byFile.get(canon);
    if (!cand) {
      cand = {
        absPath: canon,
        relPath: rel,
        score: pathTierScore(rel),
        peakWeight: 0,
        isTest: isTestFile,
        hitLines: [],
      };
      byFile.set(canon, cand);
    }
    if (!cand.hitLines.some(h => h.line === line)) {
      cand.hitLines.push({ line, text, weight: effectiveWeight });
      // Diminishing returns for additional hits in the same file so 5 test assertions never beat 1 prod owner!
      if (effectiveWeight > cand.peakWeight) {
        cand.score += (effectiveWeight - cand.peakWeight) + (cand.hitLines.length > 1 ? 3 : 0);
        cand.peakWeight = effectiveWeight;
      } else if (cand.hitLines.length <= 4) {
        cand.score += isImportOrReexportLine(text) ? 0.45 : (isTestFile ? 0.8 : 3);
      }
    }
    if (symbolHint && !cand.symbolHint) cand.symbolHint = symbolHint;
  };

  for (const h of exactHits) {
    const abs = isAbsolute(h.path) ? h.path : resolve(projectRoot, h.path);
    const inStr = isStringLiteralLine(h.text, query);
    addCandidateHit(abs, h.line, h.text, inStr ? 34 : 22);
  }
  const prodExactHits = exactHits.filter((h) => !isTestLikePath(h.path));

  // Incorporate pi-nav ranked targets if present
  const rankedTargets = Array.isArray(piNavRanked?.structured?.data?.targets)
    ? (piNavRanked!.structured!.data!.targets as any[])
    : [];
  const isNaturalQuestion = tokens.length >= 3 && /\s/.test(query);
  const bm25Scale = prodExactHits.length > 0 ? 1 : (isNaturalQuestion ? 0.35 : 1);
  for (let idx = 0; idx < Math.min(rankedTargets.length, 6); idx++) {
    const t = rankedTargets[idx];
    const p = String(t?.path ?? "").trim();
    const ln = Number(t?.line ?? 0);
    if (!p || ln < 1) continue;
    const abs = isAbsolute(p) ? p : resolve(projectRoot, p);
    addCandidateHit(abs, ln, String(t?.symbol ?? ""), Math.max(2, (14 - idx * 2) * bm25Scale), typeof t?.symbol === "string" ? t.symbol : undefined);
  }

  // If exact phrase missed (feature phrase like "inside a trip choices URL sync"), score multi-token co-occurrence!
  let rareAnchorMatched = prodExactHits.length > 0;
  const tokenIdfMap = new Map<string, number>();
  const matcherByTok = new Map<string, RegExp>();
  if (prodExactHits.length === 0 && tokens.length >= 2) {
    // One canonical probe per query concept (no stem double-counting!), matching inflections
    // and optional hyphenation on `re*` compounds (`rerun` <-> `re-run`, `reopen` <-> `re-open`).
    const probeSpecs = [...tokens]
      .sort((a, b) => b.length - a.length)
      .slice(0, 6)
      .map((tok) => {
        const stem = tok.replace(/(?:ing|ed|es|s)$/, "");
        const root = stem.length >= 4 ? stem : tok;
        const reHyphen = /^re[a-z]{3,}$/.test(tok) ? `re-?${escapeRe(tok.slice(2))}` : null;
        const parts = [...new Set([escapeRe(tok), escapeRe(root), ...(reHyphen ? [reHyphen] : [])])];
        const rgPat = parts.length === 1 ? parts[0]! : `(?:${parts.join("|")})`;
        const matcher = new RegExp(rgPat, "i");
        return { tok, rgPat, fixed: parts.length === 1 && !reHyphen, matcher };
      });
    const probeTokens = probeSpecs.map((s) => s.tok);
    for (const s of probeSpecs) matcherByTok.set(s.tok, s.matcher);
    const tokenHitsList = await Promise.all(
      probeSpecs.map(({ tok, rgPat, fixed }) =>
        runRgCodeSearch({
          projectRoot,
          pattern: rgPat,
          fixed,
          ignoreCase: true,
          maxCountPerFile: 45,
          signal: request.signal,
          timeoutMs: 1_200,
        }).then(hits => ({ tok, hits })),
      ),
    );
    for (const { tok, hits } of tokenHitsList) {
      const prodFilesForTok = new Set(
        hits
          .map((h) => h.path)
          .filter((p) => CODE_SOURCE_EXT_RE.test(p) && !isTestLikePath(p)),
      ).size;
      const idf = prodFilesForTok > 0 ? 16 / Math.log2(2 + prodFilesForTok) : 0;
      tokenIdfMap.set(tok, idf);
      if (prodFilesForTok > 0 && prodFilesForTok <= 35) rareAnchorMatched = true;
    }
    const fileTokenSets = new Map<string, Set<string>>();
    const fileHitBuffer = new Map<string, Array<{ line: number; text: string; tok: string }>>();
    for (const { tok, hits } of tokenHitsList) {
      for (const h of hits) {
        if (!CODE_SOURCE_EXT_RE.test(h.path)) continue;
        const abs = isAbsolute(h.path) ? h.path : resolve(projectRoot, h.path);
        let canon = abs;
        try { canon = canonicalExistingPath(abs); } catch {}
        let tset = fileTokenSets.get(canon);
        if (!tset) { tset = new Set(); fileTokenSets.set(canon, tset); }
        tset.add(tok);
        let buf = fileHitBuffer.get(canon);
        if (!buf) { buf = []; fileHitBuffer.set(canon, buf); }
        buf.push({ line: h.line, text: h.text, tok });
      }
    }
    // Feed rarest-token co-occurrence lines into fileHitBuffer so large 2,500L+ files where
    // frequent words saturated `-m 45` early still get their co-occurring lines evaluated cleanly!
    const sortedByRarity = [...probeTokens]
      .filter((t) => (tokenIdfMap.get(t) ?? 0) > 0)
      .sort((a, b) => (tokenIdfMap.get(b) ?? 0) - (tokenIdfMap.get(a) ?? 0));
    if (sortedByRarity.length >= 2) {
      const rarest = sortedByRarity[0]!;
      const rarestPat = probeSpecs.find((s) => s.tok === rarest)?.rgPat ?? escapeRe(rarest);
      const peers = sortedByRarity
        .slice(1, 5)
        .map((t) => probeSpecs.find((s) => s.tok === t)?.rgPat ?? escapeRe(t))
        .join("|");
      const rareRe = `${rarestPat}.{0,65}(?:${peers})|(?:${peers}).{0,65}${rarestPat}`;
      const coHits = await runRgCodeSearch({
        projectRoot,
        pattern: rareRe,
        fixed: false,
        ignoreCase: true,
        maxCountPerFile: 12,
        signal: request.signal,
        timeoutMs: 1_000,
      });
      for (const ch of coHits) {
        if (!CODE_SOURCE_EXT_RE.test(ch.path)) continue;
        const abs = isAbsolute(ch.path) ? ch.path : resolve(projectRoot, ch.path);
        let canon = abs;
        try { canon = canonicalExistingPath(abs); } catch {}
        let tset = fileTokenSets.get(canon);
        if (!tset) { tset = new Set(); fileTokenSets.set(canon, tset); }
        let buf = fileHitBuffer.get(canon);
        if (!buf) { buf = []; fileHitBuffer.set(canon, buf); }
        for (const pt of probeTokens) {
          if (matcherByTok.get(pt)?.test(ch.text)) {
            tset.add(pt);
            buf.push({ line: ch.line, text: ch.text, tok: pt });
          }
        }
      }
    }
    for (const [canon, tset] of fileTokenSets) {
      const rel = displayPath(cwd, canon);
      const relLow = rel.toLowerCase();
      let pathBonus = 0;
      for (const tok of probeTokens) {
        if (matcherByTok.get(tok)?.test(relLow)) {
          tset.add(tok);
          const tokIdf = tokenIdfMap.get(tok) ?? 3;
          pathBonus += Math.min(8, tokIdf * 0.75);
        }
      }
      const idfSum = [...tset].reduce((acc, t) => acc + (tokenIdfMap.get(t) ?? 3), 0);
      if (tset.size < Math.min(2, tokens.length) && idfSum < 9) continue;
      const buf = fileHitBuffer.get(canon) ?? [];
      // Compute tight +-40-line locality window bonus so 3 query concepts inside ONE function
      // decisively beat 3 concepts scattered 5,000 lines apart in a giant file!
      // Pick lines that match the most tokens or sit closest to other matched tokens
      // Penalize import/reexport lines (0.15x) so logic bodies always beat top-of-file imports.
      const scoredLines = buf
        .map(b => {
          let lineIdf = 0;
          let declOrMutBonus = 0;
          for (const t of probeTokens) {
            if (matcherByTok.get(t)?.test(b.text)) {
              const w = tokenIdfMap.get(t) ?? 3;
              lineIdf += w;
              if (
                w >= 4.5
                && new RegExp(`\\b(?:const|let|var|function|export\\s+function)\\s+\\w*${escapeRe(t)}\\w*|\\b\\w*${escapeRe(t)}\\w*\\.(?:push|set|delete|add|clear)\\s*\\(`, "i").test(b.text)
              ) {
                declOrMutBonus += w * 1.4;
              }
            }
          }
          const nearbyToks = new Set<string>();
          for (const other of buf) {
            if (Math.abs(other.line - b.line) <= 40) nearbyToks.add(other.tok);
          }
          const localityIdf = [...nearbyToks].reduce((acc, t) => acc + (tokenIdfMap.get(t) ?? 2.5), 0);
          const base = idfSum * 0.9 + tset.size * 3.5 + localityIdf * 1.45 + lineIdf * 1.35 + declOrMutBonus + pathBonus;
          const weight = isImportOrReexportLine(b.text) ? Math.max(0.5, base * 0.15) : base;
          return { ...b, weight };
        })
        .sort((a, b) => b.weight - a.weight || a.line - b.line);
      const nonImportLines = scoredLines.filter(sl => !isImportOrReexportLine(sl.text));
      const pickedLines = nonImportLines.length > 0 ? nonImportLines.slice(0, 5) : scoredLines.slice(0, 4);
      for (const sl of pickedLines) {
        addCandidateHit(canon, sl.line, sl.text, sl.weight);
      }
    }
  }

  const allCandidates = [...byFile.values()].sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  const prodCandidates = allCandidates.filter(c => !c.isTest);
  const rankedFiles = prodCandidates.length > 0
    ? [...prodCandidates, ...allCandidates.filter(c => c.isTest)]
    : allCandidates;
  if (rankedFiles.length === 0) {
    return {
      ok: false,
      kind: "clue_spine",
      query,
      flowHeader: "",
      islands: [],
      seen: [],
      text: `[refs: ${query}]\nClue not found in project code: '${query}'. Try a narrower error substring, symbol name, or docs_search for documentation.`,
      complete: true,
      error: `Clue not found: '${query}'`,
    };
  }

  const primary = rankedFiles[0]!;
  const meta = readNormalizedFile(primary.absPath);
  if (!meta || meta.lines.length === 0) {
    return {
      ok: false,
      kind: "clue_spine",
      query,
      flowHeader: "",
      islands: [],
      seen: [],
      text: `[refs: ${query}]\nUnable to read matched anchor file: ${primary.relPath}`,
      complete: false,
      error: `Unable to read ${primary.relPath}`,
    };
  }

  const structural = await resolveStructuralBlocks({
    path: primary.absPath,
    text: meta.normalized,
    timeoutMs: 1_200,
    signal: request.signal,
  }).catch(() => undefined);

  // Scan `meta.lines` for logic-body lines matching query tokens whenever ripgrep only captured imports
  // or to enrich multi-point state/handler logic islands (e.g. `showEliminated`, `eliminatedSlots`, `onEliminateOption`).
  const stemTokens = tokens.map(t => t.replace(/(?:ed|ing|es|s)$/, "")).filter(t => t.length >= 3);
  const bodyLogicHits: Array<{ line: number; text: string; score: number }> = [];
  for (let li = 0; li < meta.lines.length; li++) {
    const lineText = meta.lines[li]!;
    const trimmedLine = lineText.trim();
    if (!trimmedLine || isImportOrReexportLine(lineText)) continue;
    if (/^(?:\/\/|\/\*|\*|#)/.test(trimmedLine)) continue;
    const low = trimmedLine.toLowerCase();
    let score = 0;
    let distinct = 0;
    for (let ti = 0; ti < tokens.length; ti++) {
      const tok = tokens[ti]!;
      const stem = stemTokens[ti];
      if (low.includes(tok)) {
        score += tok.length >= 6 ? 6 : 4;
        distinct++;
      } else if (stem && stem.length >= 4 && low.includes(stem)) {
        score += 3;
        distinct++;
      }
    }
    if (distinct === 0) continue;
    if (/\b(?:useState|useMemo|useCallback|useEffect|useLayoutEffect|const\s+\[|function\s+|=>|on[A-Z]\w*)\b/.test(trimmedLine)) {
      score += 4;
    }
    if (distinct >= 2) score += 6;
    bodyLogicHits.push({ line: li + 1, text: trimmedLine, score });
  }
  bodyLogicHits.sort((a, b) => b.score - a.score || a.line - b.line);
  for (const bh of bodyLogicHits.slice(0, 6)) {
    if (!primary.hitLines.some(h => h.line === bh.line)) {
      primary.hitLines.push({ line: bh.line, text: bh.text, weight: bh.score + 10 });
    }
  }

  primary.hitLines.sort((a, b) => {
    const aImp = isImportOrReexportLine(a.text) ? 1 : 0;
    const bImp = isImportOrReexportLine(b.text) ? 1 : 0;
    return aImp - bImp || b.weight - a.weight || a.line - b.line;
  });
  const primaryHitLine = primary.hitLines[0]!.line;
  const anchorBlock = findEnclosingBlock(structural?.blocks ?? [], meta.lines, primaryHitLine);
  const symName = anchorBlock?.name ?? primary.symbolHint;
  const symStart = anchorBlock?.start ?? Math.max(1, primaryHitLine - 15);
  const symEnd = anchorBlock?.end ?? Math.min(meta.lines.length, primaryHitLine + 15);
  const ext = extname(primary.absPath).toLowerCase();

  // Upstream caller / CLI entry discovery
  const proofRoot = resolveEffectiveProjectRoot(cwd, primary.absPath);
  const [extCallers, sameFileCallers] = symName
    ? await Promise.all([
        graphCallers(`${primary.relPath}::${symName}`, { cwd, limit: 8, signal: request.signal }).catch(() => undefined),
        findSameFileSymbolCallers(primary.absPath, symName, { projectRoot: proofRoot, signal: request.signal }).catch(() => []),
      ])
    : [undefined, []];

  const cliEntry = symName ? findSameFileCliOrRouteEntry(meta.lines, symName, symStart, symEnd) : undefined;
  const anchorStem = basename(primary.absPath, ext).toLowerCase();
  const rawProdExtCallers = (extCallers?.ok ? extCallers.items : []).filter(c => !isTestLikePath(c.path));
  // Filter out unrelated cross-file identifier collisions (e.g. generic Python `share` in files that never import `dev.py`)
  const prodExtCallers = rawProdExtCallers.filter(c => {
    if (!symName || symName.length > 10 || ext !== ".py") return true;
    try {
      const callerAbs = resolve(cwd, c.path);
      const callerSrc = readFileSync(callerAbs, "utf8");
      return callerSrc.toLowerCase().includes(anchorStem);
    } catch {
      return false;
    }
  });

  const nonImpClues = primary.hitLines.filter(h => !isImportOrReexportLine(h.text) && h.line >= symStart && h.line <= symEnd);
  const cluePool = nonImpClues.length > 0
    ? nonImpClues
    : primary.hitLines.filter(h => h.line >= symStart && h.line <= symEnd);
  const clueLineSet = new Set(cluePool.slice(0, 5).map(h => h.line));
  if (clueLineSet.size === 0) clueLineSet.add(primaryHitLine);

  const milestones = extractIntraFunctionMilestones({
    lines: meta.lines,
    start: symStart,
    end: symEnd,
    clueLines: clueLineSet,
    ext,
  });

  // Build 1-line Execution Flow Header: CLI/Caller -> Entry Fn -> Guards -> Sink
  const entryHop = cliEntry
    ? `${cliEntry.label} (${primary.relPath}:L${cliEntry.line})`
    : prodExtCallers.length > 0
      ? `${prodExtCallers[0]!.path}:${prodExtCallers[0]!.line}${prodExtCallers[0]!.symbol ? ` (${prodExtCallers[0]!.symbol})` : ""}${prodExtCallers.length > 1 ? ` (+${prodExtCallers.length - 1})` : ""}`
      : sameFileCallers.length > 0
        ? `${primary.relPath}:L${sameFileCallers[0]!.line}${sameFileCallers.length > 1 ? ` (+${sameFileCallers.length - 1})` : ""}`
        : undefined;

  const fnHop = symName
    ? `${symName}() [${primary.relPath}:L${symStart}..${symEnd}]`
    : `${primary.relPath}:L${primaryHitLine}`;

  const guardLabels = [...new Set(milestones.guardLines.map(g => g.label))].slice(0, 2);
  const sinkLabels = [...new Set(milestones.sinkLines.map(s => s.label))].slice(0, 2);
  const flowParts: string[] = [];
  if (entryHop) flowParts.push(entryHop);
  flowParts.push(fnHop);
  if (guardLabels.length > 0) flowParts.push(`guards (${guardLabels.join("; ")})`);
  if (sinkLabels.length > 0) flowParts.push(sinkLabels.join(" / "));
  const flowHeader = `Flow: ${flowParts.join(" -> ")}`;

  // Assemble trace hits inside the anchor symbol (+ same-file CLI wiring if any)
  const hits: TraceHit[] = [];
  if (anchorBlock) {
    hits.push({ line: symStart, tags: ["ENTRY"], contextBefore: 0, contextAfter: 3, priority: 4 });
  }
  for (const cl of clueLineSet) {
    const isNearGuard = milestones.guardLines.some(g => Math.abs(g.line - cl) <= 4);
    const isNearSink = milestones.sinkLines.some(s => Math.abs(s.line - cl) <= 3);
    const tags: TraceTag[] = [];
    if (isNearGuard) tags.push("GUARD");
    tags.push("CLUE");
    if (isNearSink) tags.push("SINK");
    hits.push({ line: cl, tags, contextBefore: 3, contextAfter: 3, priority: 5 });
  }
  // Include up to 2 key upstream guards inside the function
  for (const g of milestones.guardLines.slice(0, 2)) {
    if (![...clueLineSet].some(cl => Math.abs(cl - g.line) <= 4)) {
      hits.push({ line: g.line, tags: ["GUARD"], contextBefore: 1, contextAfter: 3, priority: 2 });
    }
  }
  // Include terminal sink if distinct from clue
  const finalSink = milestones.sinkLines.at(-1);
  if (finalSink && ![...clueLineSet].some(cl => Math.abs(cl - finalSink.line) <= 5)) {
    hits.push({ line: finalSink.line, tags: ["SINK"], contextBefore: 2, contextAfter: 2, priority: 3 });
  }
  // Include same-file CLI registration line if close/useful
  if (cliEntry) {
    hits.push({ line: cliEntry.line, tags: ["CALLER"], contextBefore: 1, contextAfter: 2, priority: 2 });
  }

  const seen: SeenAuthorityRecord[] = [];
  const rendered = await renderContiguousIslands({
    canonicalPath: primary.absPath,
    display: primary.relPath,
    normalized: meta.normalized,
    lines: meta.lines,
    digest: meta.digest,
    tag: meta.tag,
    hits,
    ledger,
    seen,
    mergeGap: 3,
    defaultContext: 2,
    maxIslands: 6,
    maxTotalLines: 100,
    signal: request.signal,
  });

  const outLines: string[] = [
    `[refs: "${query}" → ${primary.relPath}${symName ? `::${symName}` : ""} @ L${primaryHitLine} | clue-spine]`,
    flowHeader,
  ];
  if (prodExtCallers.length > 0) {
    outLines.push(
      `Callers (${prodExtCallers.length} prod): ${prodExtCallers.slice(0, 4).map(c => `${c.path}:${c.line}${c.symbol ? ` (${c.symbol})` : ""}`).join(", ")}${prodExtCallers.length > 4 ? ` (+${prodExtCallers.length - 4} more)` : ""}`,
    );
  }
  outLines.push("", rendered.text);

  // Mention secondary clue matches concisely if any other prod file matched strongly
  const otherMatches = rankedFiles.slice(1, 4).filter(f => f.score >= primary.score * 0.55);
  if (otherMatches.length > 0) {
    outLines.push(
      "",
      "Related clue hits:",
      ...otherMatches.map(f => {
        const bestHit = [...f.hitLines].sort((a, b) => {
          const aImp = isImportOrReexportLine(a.text) ? 1 : 0;
          const bImp = isImportOrReexportLine(b.text) ? 1 : 0;
          return aImp - bImp || b.weight - a.weight || a.line - b.line;
        })[0];
        const ln = bestHit?.line ?? 1;
        const snip = (bestHit?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 90);
        return `  - ${f.relPath}:${ln}${snip ? ` — ${snip}` : ""}`;
      }),
    );
  }
  outLines.push(
    `[SnapshotStore: ${primary.relPath}#${rendered.hash} ready (${rendered.seenLines.length} visible lines across ${rendered.islands.length} island${rendered.islands.length === 1 ? "" : "s"}; unseen gaps guarded)]`,
  );

  const candidates: SpineCandidateContinuation[] = rankedFiles.slice(0, 4).map((cand, idx) => {
    const bestHit = [...cand.hitLines].sort((a, b) => {
      const aImp = isImportOrReexportLine(a.text) ? 1 : 0;
      const bImp = isImportOrReexportLine(b.text) ? 1 : 0;
      return aImp - bImp || b.weight - a.weight || a.line - b.line;
    })[0];
    const ln = idx === 0 ? primaryHitLine : (bestHit?.line ?? 1);
    const sLn = idx === 0 ? symStart : Math.max(1, ln - 25);
    const eLn = idx === 0 ? symEnd : ln + 45;
    const matchedTokens = tokens.filter((t) => {
      const rx = matcherByTok.get(t);
      if (rx) {
        return rx.test(cand.relPath) || cand.hitLines.some((h) => rx.test(h.text));
      }
      const low = t.toLowerCase();
      return cand.relPath.toLowerCase().includes(low) || cand.hitLines.some((h) => h.text.toLowerCase().includes(low));
    });
    const sym = idx === 0 ? symName : cand.symbolHint;
    const readStart = eLn - sLn > 160 ? Math.max(sLn, Math.min(ln - 60, eLn - 160)) : sLn;
    const readEnd = Math.min(eLn, readStart + 160);
    return {
      owner: sym ? `${cand.relPath}::${sym}` : `${cand.relPath}:${ln}`,
      path: cand.relPath,
      ...(sym ? { symbol: sym } : {}),
      ...(idx === 0 ? { hash: rendered.hash } : {}),
      startLine: sLn,
      endLine: eLn,
      matchedTokens,
      score: Number(cand.score.toFixed(2)),
      next: {
        tool: "read" as const,
        args: { path: `${cand.relPath}:${readStart}..${readEnd}` },
      },
    };
  });

  return {
    ok: true,
    kind: "clue_spine",
    query,
    rareAnchorMatched,
    candidates,
    anchor: {
      path: primary.relPath,
      canonicalPath: primary.absPath,
      ...(symName ? { symbol: symName } : {}),
      startLine: symStart,
      endLine: symEnd,
      hash: rendered.hash,
    },
    flowHeader,
    islands: rendered.islands.map(isl => ({
      path: primary.relPath,
      hash: rendered.hash,
      start: isl.start,
      end: isl.end,
      tags: isl.tags,
      elided: isl.elided,
    })),
    seen,
    text: outLines.join("\n"),
    complete: true,
  };
}

// ---------------------------------------------------------------------------
// 2. AST Variable / State / Prop Value-Trace (`DECL -> WRITE -> DERIVE -> GUARD -> SINK`)
// ---------------------------------------------------------------------------

interface AstTraceHit {
  line: number;
  tag: TraceTag;
  priority: number;
}

interface AstValueAnalysis {
  found: boolean;
  isCallableMethod?: boolean;
  bindingKind?: "state" | "local" | "prop" | "param" | "field";
  ownerName?: string;
  ownerStart: number;
  ownerEnd: number;
  declLine: number;
  setterName?: string;
  hits: AstTraceHit[];
}

function lineOfPos(sf: TypeScriptModule.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function spanOfNode(sf: TypeScriptModule.SourceFile, node: TypeScriptModule.Node): { start: number; end: number } {
  const s = node.getStart(sf);
  const e = Math.max(s, node.getEnd() - 1);
  return { start: lineOfPos(sf, s), end: lineOfPos(sf, e) };
}

function unwrapExpr(ts: typeof TypeScriptModule, expr: TypeScriptModule.Expression): TypeScriptModule.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
    || ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

const MUTATING_METHODS = new Set([
  "push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin",
  "set", "add", "delete", "clear", "append",
]);

function classifyJsTsUsage(
  ts: typeof TypeScriptModule,
  ident: TypeScriptModule.Identifier,
  isSetter: boolean,
): TraceTag[] {
  if (isSetter) return ["WRITE"];
  const tags = new Set<TraceTag>();

  let cur: TypeScriptModule.Node = ident;
  let depth = 0;
  while (cur.parent && depth < 14) {
    const p = cur.parent;
    depth++;

    // Direct write: `x = ...`, `x += ...`, `x++`, `++x`, `x.push(...)`
    if (ts.isBinaryExpression(p) && p.left === cur && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      tags.add("WRITE");
    }
    if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) {
      tags.add("WRITE");
    }
    if (ts.isPropertyAccessExpression(p) && p.expression === cur && MUTATING_METHODS.has(p.name.text) && p.parent && ts.isCallExpression(p.parent) && p.parent.expression === p) {
      tags.add("WRITE");
    }

    // Guards: `if (cond)`, `cond ? a : b`, `switch (cond)`, `while (cond)`, `cond && ...`
    if (ts.isIfStatement(p) && p.expression === cur) tags.add("GUARD");
    if (ts.isConditionalExpression(p) && p.condition === cur) tags.add("GUARD");
    if (ts.isSwitchStatement(p) && p.expression === cur) tags.add("GUARD");
    if (ts.isWhileStatement(p) && p.expression === cur) tags.add("GUARD");
    if (ts.isBinaryExpression(p) && (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || p.operatorToken.kind === ts.SyntaxKind.BarBarToken) && p.left === cur) {
      // Short-circuit guard (e.g. `config.legacyParams && ...`, `showEliminated && <...>`)
      if (
        p.parent && (
          ts.isIfStatement(p.parent)
          || ts.isJsxExpression(p.parent)
          || ts.isExpressionStatement(p.parent)
        )
      ) {
        tags.add("GUARD");
      }
    }

    // Sinks: JSX expressions/attributes, return/throw, side-effect calls
    if (ts.isJsxExpression(p) || ts.isJsxAttribute(p)) tags.add("SINK");
    if (ts.isReturnStatement(p)) {
      // Only treat as SINK when not solely inside a `useMemo(() => ...)` / `const x = ...` deriver
      let insideDerive = false;
      let up: TypeScriptModule.Node | undefined = p.parent;
      while (up) {
        if (ts.isVariableDeclaration(up)) { insideDerive = true; break; }
        if (ts.isFunctionDeclaration(up) || ts.isMethodDeclaration(up)) break;
        up = up.parent;
      }
      if (!insideDerive) tags.add("SINK");
    }
    if (ts.isThrowStatement(p)) tags.add("SINK");

    // Derive: inside `const derived = useMemo(...)` or `const derived = expr`
    if (ts.isVariableDeclaration(p) && p.initializer && cur === p.initializer) {
      tags.add("DERIVE");
    }
    if (ts.isCallExpression(p)) {
      const calleeText = p.expression.getText();
      if (/\b(?:useMemo|useCallback)\b/.test(calleeText)) {
        tags.add("DERIVE");
      } else if (/\b(?:useEffect|useLayoutEffect)\b/.test(calleeText)) {
        if (tags.size === 0) tags.add("SINK");
      } else if (p.arguments.some(arg => arg === cur) && /^(?:set[A-Z]|navigate|fetch|console\.|on[A-Z]|emit|dispatch|save|write|send)/.test(calleeText)) {
        tags.add("SINK");
      }
    }

    // Stop walking past enclosing statement/function boundaries
    if (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isClassDeclaration(p) || ts.isSourceFile(p)) {
      break;
    }
    cur = p;
  }

  if (tags.size === 0) tags.add("SINK");
  return sortUniqueTags(tags);
}

function isIdentifierValueReference(ts: typeof TypeScriptModule, node: TypeScriptModule.Identifier): boolean {
  const p = node.parent;
  if (!p) return false;
  // Skip property name in `obj.prop` (unless it's the base `obj`)
  if (ts.isPropertyAccessExpression(p) && p.name === node) return false;
  // Skip non-shorthand object property key `{ key: value }`
  if (ts.isPropertyAssignment(p) && p.name === node) return false;
  // Skip JSX attribute name `<Tag prop={val} />`
  if (ts.isJsxAttribute(p) && p.name === node) return false;
  // Skip type-only positions
  if (ts.isTypeReferenceNode(p) || ts.isPropertySignature(p) || ts.isTypeParameterDeclaration(p)) return false;
  // Skip import/export specifiers
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
  // Skip binding declarations themselves (handled separately as DECL)
  if (ts.isVariableDeclaration(p) && p.name === node) return false;
  if (ts.isBindingElement(p) && (p.name === node || p.propertyName === node)) return false;
  if (ts.isParameter(p) && p.name === node) return false;
  if (ts.isFunctionDeclaration(p) && p.name === node) return false;
  if (ts.isMethodDeclaration(p) && p.name === node) return false;
  return true;
}

function findBindingInBindingName(
  ts: typeof TypeScriptModule,
  sf: TypeScriptModule.SourceFile,
  name: TypeScriptModule.BindingName,
  targetName: string,
  initializer?: TypeScriptModule.Expression,
): { line: number; bindingKind: "state" | "local" | "prop" | "param"; setterName?: string } | undefined {
  if (ts.isIdentifier(name)) {
    if (name.text === targetName) {
      return { line: lineOfPos(sf, name.getStart(sf)), bindingKind: "local" };
    }
    return undefined;
  }
  if (ts.isArrayBindingPattern(name)) {
    const elems = name.elements;
    for (let i = 0; i < elems.length; i++) {
      const el = elems[i]!;
      if (ts.isBindingElement(el) && ts.isIdentifier(el.name) && el.name.text === targetName) {
        let setterName: string | undefined;
        let isStateHook = false;
        if (initializer && ts.isCallExpression(unwrapExpr(ts, initializer))) {
          const callee = unwrapExpr(ts, initializer) as TypeScriptModule.CallExpression;
          const calleeName = callee.expression.getText(sf);
          if (/\b(?:useState|useQueryState|useReducer)\b/.test(calleeName)) {
            isStateHook = true;
            const second = elems[i + 1];
            if (second && ts.isBindingElement(second) && ts.isIdentifier(second.name)) {
              setterName = second.name.text;
            }
          }
        }
        return {
          line: lineOfPos(sf, el.name.getStart(sf)),
          bindingKind: isStateHook ? "state" : "local",
          ...(setterName ? { setterName } : {}),
        };
      }
    }
    return undefined;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isIdentifier(el.name) && el.name.text === targetName) {
        return { line: lineOfPos(sf, el.name.getStart(sf)), bindingKind: "local" };
      }
      if (el.propertyName && ts.isIdentifier(el.propertyName) && el.propertyName.text === targetName && ts.isIdentifier(el.name)) {
        return { line: lineOfPos(sf, el.name.getStart(sf)), bindingKind: "local" };
      }
    }
  }
  return undefined;
}

export function analyzeJsTsValueAst(params: {
  filePath: string;
  sourceText: string;
  varName: string;
  ownerName?: string;
}): AstValueAnalysis {
  const ts = loadTypeScript();
  if (!ts) return { found: false, ownerStart: 1, ownerEnd: 1, declLine: 1, hits: [] };
  const ext = extname(params.filePath).toLowerCase();
  const scriptKind = ext === ".tsx"
    ? ts.ScriptKind.TSX
    : (ext === ".ts" || ext === ".mts" || ext === ".cts")
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JSX;
  const sf = ts.createSourceFile(params.filePath, params.sourceText, ts.ScriptTarget.Latest, true, scriptKind);

  // Locate target owner node if ownerName is specified (e.g. OptionSwitcher.config or Interface.field)
  let scopeNode: TypeScriptModule.Node | undefined;
  let resolvedOwnerName = params.ownerName;
  let declLine = 0;
  let bindingKind: AstValueAnalysis["bindingKind"];
  let setterName: string | undefined;

  const inspectCallableNode = (
    fnNode: TypeScriptModule.FunctionLikeDeclarationBase,
    name: string,
  ): boolean => {
    // 1. Check parameters (including destructured props `({ config }: Props)`)
    for (const param of fnNode.parameters) {
      if (ts.isIdentifier(param.name) && param.name.text === params.varName) {
        scopeNode = fnNode;
        resolvedOwnerName = name;
        declLine = lineOfPos(sf, param.name.getStart(sf));
        bindingKind = "param";
        return true;
      }
      if (ts.isObjectBindingPattern(param.name)) {
        for (const el of param.name.elements) {
          const matchesLocal = ts.isIdentifier(el.name) && el.name.text === params.varName;
          const matchesProp = el.propertyName && ts.isIdentifier(el.propertyName) && el.propertyName.text === params.varName;
          if (matchesLocal || matchesProp) {
            scopeNode = fnNode;
            resolvedOwnerName = name;
            declLine = lineOfPos(sf, el.getStart(sf));
            bindingKind = /^[A-Z]/.test(name) ? "prop" : "param";
            return true;
          }
        }
      }
    }
    // 2. Check local variable declarations inside the function body
    if (fnNode.body) {
      let foundLocal = false;
      const walkBody = (n: TypeScriptModule.Node) => {
        if (foundLocal) return;
        if (ts.isVariableDeclaration(n)) {
          const hit = findBindingInBindingName(ts, sf, n.name, params.varName, n.initializer);
          if (hit) {
            scopeNode = fnNode;
            resolvedOwnerName = name;
            declLine = hit.line;
            bindingKind = hit.bindingKind;
            setterName = hit.setterName;
            foundLocal = true;
            return;
          }
        }
        ts.forEachChild(n, walkBody);
      };
      walkBody(fnNode.body);
      if (foundLocal) return true;
    }
    return false;
  };

  const inspectOwnerByName = (targetOwner: string): AstValueAnalysis | undefined => {
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === targetOwner) {
        if (inspectCallableNode(stmt, targetOwner)) return undefined;
      }
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === targetOwner && decl.initializer) {
            const u = unwrapExpr(ts, decl.initializer);
            if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
              if (inspectCallableNode(u, targetOwner)) return undefined;
            }
          }
        }
      }
      if (ts.isClassDeclaration(stmt) && stmt.name?.text === targetOwner) {
        for (const member of stmt.members) {
          const mName = member.name && ts.isIdentifier(member.name) ? member.name.text : undefined;
          if (mName !== params.varName) continue;
          const isMethod = ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member);
          if (isMethod) {
            const sp = spanOfNode(sf, member);
            return { found: true, isCallableMethod: true, ownerName: targetOwner, ownerStart: sp.start, ownerEnd: sp.end, declLine: sp.start, hits: [] };
          }
          if (ts.isPropertyDeclaration(member)) {
            scopeNode = stmt;
            resolvedOwnerName = targetOwner;
            declLine = lineOfPos(sf, member.getStart(sf));
            bindingKind = "field";
            return undefined;
          }
        }
      }
      if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === targetOwner) {
        for (const member of stmt.members) {
          const mName = member.name && ts.isIdentifier(member.name) ? member.name.text : undefined;
          if (mName === params.varName) {
            scopeNode = sf;
            resolvedOwnerName = targetOwner;
            declLine = lineOfPos(sf, member.getStart(sf));
            bindingKind = "field";
            return undefined;
          }
        }
      }
      if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === targetOwner && ts.isTypeLiteralNode(stmt.type)) {
        for (const member of stmt.type.members) {
          const mName = member.name && ts.isIdentifier(member.name) ? member.name.text : undefined;
          if (mName === params.varName) {
            scopeNode = sf;
            resolvedOwnerName = targetOwner;
            declLine = lineOfPos(sf, member.getStart(sf));
            bindingKind = "field";
            return undefined;
          }
        }
      }
    }
    return undefined;
  };

  if (params.ownerName) {
    const early = inspectOwnerByName(params.ownerName);
    if (early) return early;
  } else {
    // ALL module-level exported `export const/let/var` bindings (and top-level bindings re-exported
    // via `export { Name }`) — including React contexts (`export const FooContext = createContext(...)`),
    // arrow components, stores, and constants — are cross-file exported symbols, NOT local-only value-trace variables!
    const namedReexports = new Set<string>();
    for (const stmt of sf.statements) {
      if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          namedReexports.add((el.propertyName ?? el.name).text);
        }
      }
    }
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt)) {
        const hasExport = Boolean(stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === params.varName && (hasExport || namedReexports.has(params.varName))) {
            const sp = spanOfNode(sf, stmt);
            return { found: true, isCallableMethod: true, ownerName: params.varName, ownerStart: sp.start, ownerEnd: sp.end, declLine: sp.start, hits: [] };
          }
        }
      }
    }
    // Search all top-level functions / components first
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        if (inspectCallableNode(stmt, stmt.name.text)) break;
      } else if (ts.isVariableStatement(stmt)) {
        let matched = false;
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const u = unwrapExpr(ts, decl.initializer);
            if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
              if (inspectCallableNode(u, decl.name.text)) { matched = true; break; }
            }
          }
        }
        if (matched) break;
      }
    }
    // Fallback: file-level variable or class/interface member
    if (!scopeNode) {
      const walkAny = (n: TypeScriptModule.Node) => {
        if (scopeNode) return;
        if (ts.isVariableDeclaration(n)) {
          const hit = findBindingInBindingName(ts, sf, n.name, params.varName, n.initializer);
          if (hit) {
            scopeNode = sf;
            declLine = hit.line;
            bindingKind = hit.bindingKind;
            setterName = hit.setterName;
            return;
          }
        }
        ts.forEachChild(n, walkAny);
      };
      walkAny(sf);
    }
  }

  if (!scopeNode || declLine < 1) {
    return { found: false, ownerStart: 1, ownerEnd: 1, declLine: 1, hits: [] };
  }

  const ownerSpan = spanOfNode(sf, scopeNode);
  const hits: AstTraceHit[] = [{ line: declLine, tag: "DECL", priority: 5 }];

  // Walk scopeNode collecting all def-use references to varName (and paired setterName)
  const walkUses = (node: TypeScriptModule.Node) => {
    // Respect inner parameter shadowing on nested functions
    if (node !== scopeNode && (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node))) {
      const shadows = node.parameters.some(
        p => (ts.isIdentifier(p.name) && p.name.text === params.varName),
      );
      if (shadows) return;
    }

    if (ts.isIdentifier(node)) {
      const text = node.text;
      if (text === params.varName && isIdentifierValueReference(ts, node)) {
        const ln = lineOfPos(sf, node.getStart(sf));
        if (ln !== declLine) {
          const tags = classifyJsTsUsage(ts, node, false);
          for (const t of tags) {
            const pri = t === "WRITE" ? 5 : t === "GUARD" ? 4 : t === "DERIVE" ? 4 : 3;
            hits.push({ line: ln, tag: t, priority: pri });
          }
        }
      } else if (setterName && text === setterName && isIdentifierValueReference(ts, node)) {
        const ln = lineOfPos(sf, node.getStart(sf));
        if (ln !== declLine) {
          hits.push({ line: ln, tag: "WRITE", priority: 5 });
        }
      } else if (bindingKind === "field" && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node && text === params.varName) {
        const ln = lineOfPos(sf, node.getStart(sf));
        if (ln !== declLine) {
          const tags = classifyJsTsUsage(ts, node, false);
          for (const t of tags) hits.push({ line: ln, tag: t, priority: 3 });
        }
      }
    }
    ts.forEachChild(node, walkUses);
  };
  walkUses(scopeNode);

  return {
    found: true,
    bindingKind,
    ownerName: resolvedOwnerName,
    ownerStart: ownerSpan.start,
    ownerEnd: ownerSpan.end,
    declLine,
    ...(setterName ? { setterName } : {}),
    hits,
  };
}

function analyzeGenericValueTrace(params: {
  sourceText: string;
  lines: readonly string[];
  ext: string;
  varName: string;
  ownerName?: string;
  blocks: readonly SnapshotBlock[];
}): AstValueAnalysis {
  const masked = blankOutStringsAndComments(params.sourceText, params.ext);
  const maskedLines = splitLogicalLines(masked).lines;
  const esc = escapeRe(params.varName);
  const identRe = new RegExp(`\\b${esc}\\b`);

  let start = 1;
  let end = params.lines.length;
  let resolvedOwner = params.ownerName;
  if (params.ownerName) {
    const infos = extractBlockSymbolInfo(params.blocks, params.lines as string[]);
    const match = infos.find(i => i.name === params.ownerName || i.qualifiedName === params.ownerName);
    if (match) {
      start = match.block.start;
      end = match.block.end;
      resolvedOwner = match.name;
    }
  }

  let declLine = 0;
  const hits: AstTraceHit[] = [];
  const assignRe = new RegExp(`\\b${esc}\\s*(?::[^=]+)?=(?!=)|\\b${esc}\\s*(?:\\+=|-=|\\*=|/=)`);
  const guardRe = new RegExp(`(?:^|\\s)(?:if|elif|while|match|switch)\\b.*\\b${esc}\\b|\\b${esc}\\s*\\?`);
  const sinkRe = new RegExp(`\\b(?:return|raise|throw|yield)\\b.*\\b${esc}\\b`);

  for (let ln = start; ln <= end; ln++) {
    const mLine = maskedLines[ln - 1] ?? "";
    if (!identRe.test(mLine)) continue;
    // Never misclassify a function/method/class/struct/trait declaration as a local variable binding!
    if (new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:export\\s+)?(?:async\\s+)?(?:def|fn|func(?:\\s*\\([^)]*\\))?|function\\*?|class|struct|trait|enum|interface|type)\\s+${esc}\\b`).test(mLine)) {
      return { found: false, ownerStart: 1, ownerEnd: 1, declLine: 1, hits: [] };
    }
    if (declLine === 0) {
      declLine = ln;
      hits.push({ line: ln, tag: "DECL", priority: 5 });
      continue;
    }
    if (assignRe.test(mLine)) hits.push({ line: ln, tag: "WRITE", priority: 5 });
    else if (guardRe.test(mLine)) hits.push({ line: ln, tag: "GUARD", priority: 4 });
    else if (sinkRe.test(mLine)) hits.push({ line: ln, tag: "SINK", priority: 4 });
    else hits.push({ line: ln, tag: "DERIVE", priority: 3 });
  }

  if (declLine === 0) return { found: false, ownerStart: 1, ownerEnd: 1, declLine: 1, hits: [] };
  return {
    found: true,
    bindingKind: "local",
    ownerName: resolvedOwner,
    ownerStart: start,
    ownerEnd: end,
    declLine,
    hits,
  };
}

function extractPropExpressionAtLine(lines: readonly string[], startIdx: number, propName: string): string {
  const chunk = lines.slice(startIdx, Math.min(lines.length, startIdx + 6)).join(" ").replace(/\s+/g, " ");
  const esc = escapeRe(propName);
  // JSX attribute: `config={AVATAR_STACK_OPTIONS}` or `config="foo"`
  const jsxBraced = new RegExp(`\\b${esc}\\s*=\\s*\\{([^}]{1,80})\\}`).exec(chunk);
  if (jsxBraced?.[1]) return `${propName}={${jsxBraced[1].trim()}}`;
  const jsxStr = new RegExp(`\\b${esc}\\s*=\\s*["']([^"']{1,60})["']`).exec(chunk);
  if (jsxStr?.[1]) return `${propName}="${jsxStr[1]}"`;
  // Object property: `config: value`
  const objProp = new RegExp(`\\b${esc}\\s*:\\s*([^,}\\n]{1,60})`).exec(chunk);
  if (objProp?.[1]) return `${propName}: ${objProp[1].trim()}`;
  return (lines[startIdx] ?? "").trim().slice(0, 80);
}

async function findPropFeeders(params: {
  ownerName: string;
  propName: string;
  ownerCanonicalPath: string;
  cwd: string;
  projectRoot: string;
  signal?: AbortSignal;
}): Promise<PropFeeder[]> {
  const escOwner = escapeRe(params.ownerName);
  const pattern = `<${escOwner}\\b|\\b${escOwner}\\s*\\(`;
  const rgHits = await runRgCodeSearch({
    projectRoot: params.projectRoot,
    pattern,
    fixed: false,
    ignoreCase: false,
    maxCountPerFile: 4,
    signal: params.signal,
    timeoutMs: 1_400,
  });

  const feeders: PropFeeder[] = [];
  const seenKey = new Set<string>();
  for (const h of rgHits) {
    const abs = isAbsolute(h.path) ? h.path : resolve(params.projectRoot, h.path);
    let canon = abs;
    try { canon = canonicalExistingPath(abs); } catch {}
    if (canon === params.ownerCanonicalPath) continue;
    const rel = displayPath(params.cwd, canon);
    const key = `${rel}:${h.line}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);

    // Skip comment lines (e.g. `{/* Unscaled toolbar host for OptionSwitcher (...) */}` or `// OptionSwitcher(...)`)
    const trimmedHit = h.text.trim();
    if (
      trimmedHit.startsWith("//")
      || trimmedHit.startsWith("/*")
      || trimmedHit.startsWith("{/*")
      || trimmedHit.startsWith("*")
      || trimmedHit.startsWith("#")
    ) {
      continue;
    }
    const maskedHit = blankOutStringsAndComments(h.text, extname(canon).toLowerCase());
    if (!new RegExp(`<${escapeRe(params.ownerName)}\\b|\\b${escapeRe(params.ownerName)}\\s*\\(`).test(maskedHit)) {
      continue;
    }

    let expr = h.text.trim().slice(0, 80);
    try {
      const raw = readFileSync(canon, "utf8");
      const fileLines = raw.replace(/\r\n?/g, "\n").split("\n");
      expr = extractPropExpressionAtLine(fileLines, Math.max(0, h.line - 1), params.propName);
    } catch {}

    feeders.push({
      path: rel,
      line: h.line,
      expr,
      preview: h.text.trim().slice(0, 100),
      isTest: isTestLikePath(rel),
    });
  }

  feeders.sort((a, b) => Number(a.isTest) - Number(b.isTest) || a.path.localeCompare(b.path) || a.line - b.line);
  return feeders;
}

export async function buildValueTrace(request: {
  rawTarget: string;
  canonicalPath: string;
  displayPath: string;
  varName: string;
  ownerName?: string;
  cwd: string;
  limit?: number;
  sessionId?: string;
  branchEntries?: readonly any[];
  signal?: AbortSignal;
}): Promise<SpineTraceResult | { isCallableMethod: true }> {
  const cwd = (() => { try { return canonicalExistingPath(request.cwd); } catch { return request.cwd; } })();
  const projectRoot = detectProjectRoot(cwd).root;
  const meta = readNormalizedFile(request.canonicalPath);
  if (!meta || meta.lines.length === 0) {
    return {
      ok: false,
      kind: "value_trace",
      query: request.rawTarget,
      flowHeader: "",
      islands: [],
      seen: [],
      text: `[refs: ${request.rawTarget}]\nUnable to read ${request.displayPath}`,
      complete: false,
      error: `Unable to read ${request.displayPath}`,
    };
  }

  const ext = extname(request.canonicalPath).toLowerCase();
  let analysis: AstValueAnalysis;
  if (JS_TS_EXTS.has(ext)) {
    analysis = analyzeJsTsValueAst({
      filePath: request.canonicalPath,
      sourceText: meta.normalized,
      varName: request.varName,
      ownerName: request.ownerName,
    });
  } else {
    const structural = await resolveStructuralBlocks({
      path: request.canonicalPath,
      text: meta.normalized,
      timeoutMs: 800,
      signal: request.signal,
    }).catch(() => undefined);
    analysis = analyzeGenericValueTrace({
      sourceText: meta.normalized,
      lines: meta.lines,
      ext,
      varName: request.varName,
      ownerName: request.ownerName,
      blocks: structural?.blocks ?? [],
    });
  }

  if (analysis.isCallableMethod) {
    return { isCallableMethod: true };
  }
  if (!analysis.found) {
    return {
      ok: false,
      kind: "value_trace",
      query: request.rawTarget,
      flowHeader: "",
      islands: [],
      seen: [],
      text: `[refs: ${request.rawTarget}]\nVariable/prop '${request.varName}' not found in ${request.displayPath}.`,
      complete: true,
      error: `Variable/prop '${request.varName}' not found in ${request.displayPath}`,
    };
  }

  // Discover cross-file JSX/call-site feeders when tracing a component prop / param / field
  let feeders: PropFeeder[] = [];
  if (
    analysis.ownerName
    && (analysis.bindingKind === "prop" || analysis.bindingKind === "param" || analysis.bindingKind === "field")
  ) {
    feeders = await findPropFeeders({
      ownerName: analysis.ownerName,
      propName: request.varName,
      ownerCanonicalPath: request.canonicalPath,
      cwd,
      projectRoot,
      signal: request.signal,
    });
  }

  // Group AST hits by line so multi-role lines combine tags (e.g. [GUARD -> SINK])
  const hitsByLine = new Map<number, { tags: Set<TraceTag>; priority: number }>();
  for (const h of analysis.hits) {
    let entry = hitsByLine.get(h.line);
    if (!entry) {
      entry = { tags: new Set(), priority: h.priority };
      hitsByLine.set(h.line, entry);
    }
    entry.tags.add(h.tag);
    entry.priority = Math.max(entry.priority, h.priority);
  }
  const traceHits: TraceHit[] = [...hitsByLine.entries()].map(([line, info]) => ({
    line,
    tags: sortUniqueTags(info.tags),
    contextBefore: 2,
    contextAfter: 2,
    priority: info.priority,
  }));

  const ledger = getSessionSeenLedger(request.sessionId);
  if (request.branchEntries) ledger.syncBranchCompressMarker(request.branchEntries);
  const seen: SeenAuthorityRecord[] = [];

  const rendered = await renderContiguousIslands({
    canonicalPath: request.canonicalPath,
    display: request.displayPath,
    normalized: meta.normalized,
    lines: meta.lines,
    digest: meta.digest,
    tag: meta.tag,
    hits: traceHits,
    ledger,
    seen,
    mergeGap: 3,
    defaultContext: 2,
    maxIslands: 8,
    maxTotalLines: 120,
    signal: request.signal,
  });

  // Build crisp 1-line Value Flow Summary: [Feeders ->] DECL -> WRITE -> DERIVE -> GUARD -> SINK
  const linesForStage = (stage: TraceTag): number[] =>
    [...hitsByLine.entries()]
      .filter(([, info]) => info.tags.has(stage))
      .map(([ln]) => ln)
      .sort((a, b) => a - b);

  const fmtStage = (stage: TraceTag): string | undefined => {
    const lns = linesForStage(stage);
    if (lns.length === 0) return undefined;
    const shown = lns.slice(0, 4).map(l => `L${l}`).join(",");
    return `${stage} (${shown}${lns.length > 4 ? `+${lns.length - 4}` : ""})`;
  };

  const prodFeeders = feeders.filter(f => !f.isTest);
  const testFeeders = feeders.filter(f => f.isTest);
  const flowSegments: string[] = [];
  if (prodFeeders.length > 0) {
    flowSegments.push(`FEEDERS (${prodFeeders.length} prod)`);
  }
  for (const stage of ["DECL", "WRITE", "DERIVE", "GUARD", "SINK"] as const) {
    const seg = fmtStage(stage);
    if (seg) flowSegments.push(seg);
  }
  const flowHeader = `Flow: ${flowSegments.join(" -> ")}`;

  const kindDesc = analysis.bindingKind === "state"
    ? `state: ${request.varName}${analysis.setterName ? ` / ${analysis.setterName}` : ""}`
    : `${analysis.bindingKind ?? "local"}: ${request.varName}`;
  const ownerLabel = analysis.ownerName
    ? `${request.displayPath}::${analysis.ownerName}`
    : request.displayPath;

  const outLines: string[] = [
    `[refs: ${request.rawTarget} → ${ownerLabel} (${kindDesc}) | value-trace]`,
    flowHeader,
  ];

  if (feeders.length > 0) {
    const cap = Math.min(request.limit ?? 8, 6);
    const shownFeeders = (prodFeeders.length > 0 ? prodFeeders : feeders).slice(0, cap);
    outLines.push(
      `Prop Feeders (${prodFeeders.length} prod${testFeeders.length > 0 ? `, ${testFeeders.length} test` : ""}):`,
      ...shownFeeders.map(f => `  - ${f.path}:${f.line} — ${f.expr}`),
    );
    if (prodFeeders.length > shownFeeders.length) {
      outLines.push(`  (+${prodFeeders.length - shownFeeders.length} more prod feeders)`);
    }
  }

  outLines.push("", rendered.text);
  outLines.push(
    `[SnapshotStore: ${request.displayPath}#${rendered.hash} ready (${rendered.seenLines.length} visible lines across ${rendered.islands.length} island${rendered.islands.length === 1 ? "" : "s"}; unseen gaps guarded)]`,
  );

  return {
    ok: true,
    kind: "value_trace",
    query: request.rawTarget,
    anchor: {
      path: request.displayPath,
      canonicalPath: request.canonicalPath,
      symbol: analysis.ownerName ?? request.varName,
      bindingKind: analysis.bindingKind,
      ...(analysis.setterName ? { setter: analysis.setterName } : {}),
      startLine: analysis.ownerStart,
      endLine: analysis.ownerEnd,
      hash: rendered.hash,
    },
    flowHeader,
    ...(feeders.length > 0 ? { feeders: feeders.slice(0, 15) } : {}),
    islands: rendered.islands.map(isl => ({
      path: request.displayPath,
      hash: rendered.hash,
      start: isl.start,
      end: isl.end,
      tags: isl.tags,
      elided: isl.elided,
    })),
    seen,
    text: outLines.join("\n"),
    complete: true,
  };
}

// ---------------------------------------------------------------------------
// Discovery helpers used by `refs.ts` to route local bindings & Component.prop
// ---------------------------------------------------------------------------

export async function findLocalBindingOwnerFile(params: {
  varName: string;
  cwd: string;
  signal?: AbortSignal;
}): Promise<{ canonicalPath: string; displayPath: string } | { ambiguous: Array<{ path: string; line: number; symbol: string; preview: string }> } | undefined> {
  const cwd = (() => { try { return canonicalExistingPath(params.cwd); } catch { return params.cwd; } })();
  const projectRoot = detectProjectRoot(cwd).root;
  const esc = escapeRe(params.varName);
  // Match destructured state/object bindings (`const [x, setX] = useState`, `const { x } =`, `(x:` / `{ x }`)
  const pattern = `(?:const|let|var)\\s*(?:\\[[^\\]]*\\b${esc}\\b|\\{[^}]*\\b${esc}\\b|${esc}\\b)`;
  const hits = await runRgCodeSearch({
    projectRoot,
    pattern,
    fixed: false,
    ignoreCase: false,
    maxCountPerFile: 3,
    signal: params.signal,
    timeoutMs: 1_400,
  });
  if (hits.length === 0) return undefined;

  const byFile = new Map<string, { canonicalPath: string; displayPath: string; line: number; preview: string; score: number }>();
  for (const h of hits) {
    if (!CODE_SOURCE_EXT_RE.test(h.path)) continue;
    const abs = isAbsolute(h.path) ? h.path : resolve(projectRoot, h.path);
    let canon = abs;
    try { canon = canonicalExistingPath(abs); } catch {}
    const rel = displayPath(cwd, canon);
    let score = pathTierScore(rel) + 4;
    if (/\buse(?:State|QueryState|Reducer|Memo|Ref)\b/.test(h.text)) score += 6;
    if (new RegExp(`\\[\\s*${esc}\\s*,`).test(h.text)) score += 4;
    const prev = byFile.get(canon);
    if (!prev || score > prev.score) {
      byFile.set(canon, { canonicalPath: canon, displayPath: rel, line: h.line, preview: h.text.trim(), score });
    }
  }
  const ranked = [...byFile.values()].sort((a, b) => b.score - a.score || a.displayPath.localeCompare(b.displayPath));
  const prod = ranked.filter(c => !isTestLikePath(c.displayPath) && !SCRIPT_OR_BENCH_RE.test(c.displayPath));
  const pool = prod.length > 0 ? prod : ranked;
  if (pool.length === 1) {
    return { canonicalPath: pool[0]!.canonicalPath, displayPath: pool[0]!.displayPath };
  }
  if (pool.length > 1) {
    if (pool[0]!.score >= pool[1]!.score + 4) {
      return { canonicalPath: pool[0]!.canonicalPath, displayPath: pool[0]!.displayPath };
    }
    return {
      ambiguous: pool.slice(0, 10).map(c => ({
        path: c.displayPath,
        line: c.line,
        symbol: params.varName,
        preview: c.preview,
      })),
    };
  }
  return undefined;
}

export async function isTopLevelStructuralSymbol(canonicalPath: string, symbolName: string, signal?: AbortSignal): Promise<boolean> {
  const meta = readNormalizedFile(canonicalPath);
  if (!meta) return false;
  const esc = escapeRe(symbolName);
  const fnDeclRe = new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:def|fn|func(?:\\s*\\([^)]*\\))?|function\\*?|class|struct|trait|enum|interface|type)\\s+${esc}\\b`, "m");
  if (fnDeclRe.test(meta.normalized)) return true;
  // Recognize top-level exported arrow components, `React.memo(...)`, and `forwardRef(...)` `const` declarations
  // (e.g. `export const SavedGuides = ({ active }) => ...`, `export const SavedGuides = React.memo(...)`).
  const constDeclRe = new RegExp(`^export\\s+(?:default\\s+)?(?:const|let|var)\\s+${esc}\\b[^=]*=\\s*([\\s\\S]{0,220})`, "m");
  const constMatch = constDeclRe.exec(meta.normalized);
  if (constMatch?.[1]) {
    const rhs = constMatch[1];
    if (/(?:=>|\bfunction\b|(?:React\.)?(?:memo|forwardRef)\s*(?:<[^>]*>)?\s*\()/.test(rhs)) {
      return true;
    }
  }
  const structural = await resolveStructuralBlocks({
    path: canonicalPath,
    text: meta.normalized,
    timeoutMs: 800,
    signal,
  }).catch(() => undefined);
  const infos = extractBlockSymbolInfo(structural?.blocks ?? [], meta.lines);
  return infos.some(
    i => i.name === symbolName
      || i.qualifiedName === symbolName
      || i.qualifiedName.endsWith(`.${symbolName}`)
      || i.qualifiedName.endsWith(`::${symbolName}`),
  );
}

// ---------------------------------------------------------------------------
// 3. Implicit Query-Param / Storage / Browser-Global Contract Trace
//    (`refs("?option=")`, `refs("useQueryState('option')")`, `refs("history.replaceState")`)
// ---------------------------------------------------------------------------

export interface ImplicitContractSpec {
  kind: "query_param" | "browser_global" | "testid_literal";
  raw: string;
  key: string;
  label: string;
}

export interface ImplicitContractTraceResult {
  ok: boolean;
  kind: "implicit_contract";
  contract: ImplicitContractSpec;
  writers: Array<{ path: string; line: number; preview: string }>;
  readers: Array<{ path: string; line: number; preview: string }>;
  seen: SeenAuthorityRecord[];
  text: string;
  complete: boolean;
}

const IMPLICIT_BROWSER_GLOBAL_RE = /^(?:window\.)?(?:history\.(?:replaceState|pushState|back|forward|go)|location\.(?:search|hash|href|pathname|assign|replace)|(?:localStorage|sessionStorage)(?:\.[A-Za-z0-9_$-]+)?|document\.cookie|URLSearchParams|BroadcastChannel)$/i;

export function parseImplicitContractQuery(rawTarget: string): ImplicitContractSpec | undefined {
  const trimmed = rawTarget.trim();
  if (!trimmed) return undefined;
  // `?option=` or `?option` or `&option=`
  const qpShort = /^[?&]([A-Za-z_][A-Za-z0-9_.-]*)=?$/.exec(trimmed);
  if (qpShort?.[1]) {
    return {
      kind: "query_param",
      raw: trimmed,
      key: qpShort[1],
      label: `query-param "${qpShort[1]}"`,
    };
  }
  // `useQueryState('option')`, `useQueryStates('option')`, `searchParams.get('option')`, `URLSearchParams('option')`
  const qpHook = /^(?:useQueryStates?|searchParams\.(?:get|set|delete|has)|URLSearchParams)\s*\(\s*['"`]([A-Za-z_][A-Za-z0-9_.-]*)['"`]/.exec(trimmed);
  if (qpHook?.[1]) {
    return {
      kind: "query_param",
      raw: trimmed,
      key: qpHook[1],
      label: `query-param "${qpHook[1]}"`,
    };
  }
  if (IMPLICIT_BROWSER_GLOBAL_RE.test(trimmed)) {
    const cleanKey = trimmed.replace(/^window\./i, "");
    return {
      kind: "browser_global",
      raw: trimmed,
      key: cleanKey,
      label: `browser-global "${cleanKey}"`,
    };
  }
  // Kebab-case DOM/testid/event literals (e.g. `option-eliminate`, `data-testid="option-eliminate"`)
  if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/i.test(trimmed) && trimmed.length >= 4 && trimmed.length <= 80) {
    return {
      kind: "testid_literal",
      raw: trimmed,
      key: trimmed,
      label: `testid/literal "${trimmed}"`,
    };
  }
  return undefined;
}

export async function buildImplicitContractTrace(request: {
  contract: ImplicitContractSpec;
  cwd: string;
  limit?: number;
  sessionId?: string;
  branchEntries?: readonly any[];
  signal?: AbortSignal;
}): Promise<ImplicitContractTraceResult> {
  const cwd = (() => { try { return canonicalExistingPath(request.cwd); } catch { return resolve(request.cwd); } })();
  const projectRoot = detectProjectRoot(cwd).root;
  const ledger: SessionSeenLedger = getSessionSeenLedger(request.sessionId);
  if (request.branchEntries) ledger.syncBranchCompressMarker(request.branchEntries);

  const { contract } = request;
  type ContractHit = { canon: string; rel: string; line: number; text: string; role: "WRITE" | "READ" | "SYNC"; isTest: boolean };
  const hitsByFile = new Map<string, { rel: string; isTest: boolean; items: ContractHit[] }>();

  // Query native SQLite `@contract` graph (`pi_nav_graph_query({ op: "contracts" })`) first (<2ms, const-folded).
  let nativeTarget: string | undefined;
  if (contract.kind === "query_param") {
    nativeTarget = `qp:${contract.key}`;
  } else if (contract.kind === "browser_global") {
    const storageMatch = /^(?:localStorage|sessionStorage)\.(.+)$/i.exec(contract.key);
    if (storageMatch?.[1]) nativeTarget = `storage:${storageMatch[1]}`;
  }
  let usedNativeContracts = false;
  if (nativeTarget) {
    try {
      const nativeOut = await callPiNav({
        root: projectRoot,
        operation: "pi_nav_graph_query",
        args: { op: "contracts", target: nativeTarget, limit: 100, includeTests: false },
        timeoutMs: 1_500,
        signal: request.signal,
      });
      const cand = nativeOut?.structured?.data as {
        ready?: boolean;
        contractsIndexed?: boolean;
        writers?: Array<{ path?: string; line?: number; preview?: string; isTest?: boolean; role?: string }>;
        readers?: Array<{ path?: string; line?: number; preview?: string; isTest?: boolean; role?: string }>;
      } | undefined;
      if (cand?.ready === true && cand?.contractsIndexed === true) {
        const rawWriters = Array.isArray(cand.writers) ? cand.writers : [];
        const rawReaders = Array.isArray(cand.readers) ? cand.readers : [];
        if (rawWriters.length + rawReaders.length > 0) {
          usedNativeContracts = true;
          const addNativeRow = (row: { path?: string; line?: number; preview?: string; isTest?: boolean; role?: string }, kind: "WRITE" | "READ") => {
            const rawPath = String(row.path ?? "").trim();
            if (!rawPath) return;
            const abs = isAbsolute(rawPath) ? rawPath : resolve(projectRoot, rawPath);
            let canon = abs;
            try { canon = canonicalExistingPath(abs); } catch {}
            const rel = displayPath(cwd, canon);
            const line = Math.max(1, Number(row.line ?? 1));
            const isTest = Boolean(row.isTest || row.role === "test" || row.role === "mock" || isTestLikePath(rel));
            const text = String(row.preview ?? "").trim();
            let entry = hitsByFile.get(canon);
            if (!entry) {
              entry = { rel, isTest, items: [] };
              hitsByFile.set(canon, entry);
            }
            const existing = entry.items.find(i => i.line === line);
            if (existing) {
              if (existing.role !== kind) existing.role = "SYNC";
            } else {
              const role: "WRITE" | "READ" | "SYNC" = /useQueryStates?\s*\(/.test(text) ? "SYNC" : kind;
              entry.items.push({ canon, rel, line, text, role, isTest });
            }
          };
          for (const w of rawWriters) addNativeRow(w, "WRITE");
          for (const r of rawReaders) addNativeRow(r, "READ");
        }
      }
    } catch {
      // Fall back to bounded rg scan when native graph is unavailable or cold.
    }
  }

  if (!usedNativeContracts) {
    const escKey = escapeRe(contract.key);
    const searchPattern = contract.kind === "query_param"
      ? `(?:useQueryStates?|searchParams\\.(?:get|set|delete|has|append)|params\\.(?:get|set|delete|has)|query\\.(?:get|set)|[?&]${escKey}=|['"\`]${escKey}['"\`])`
      : contract.kind === "testid_literal"
        ? `['"\`]${escKey}['"\`]|\\bdata-testid\\s*=\\s*['"\`]?${escKey}\\b`
        : escapeRe(contract.key);

    const rawHits = await runRgCodeSearch({
      projectRoot,
      pattern: contract.kind === "query_param"
        ? `['"\`]${escKey}['"\`]|[?&]${escKey}=`
        : contract.kind === "testid_literal"
          ? `['"\`][^'"\`\\n]*${escKey}[^'"\`\\n]*['"\`]|${escKey}`
          : searchPattern,
      fixed: false,
      ignoreCase: false,
      maxCountPerFile: 12,
      signal: request.signal,
      timeoutMs: 2_000,
    });

    const qpContextRe = new RegExp(
      `(?:useQueryStates?|searchParams|URLSearchParams|query|param|href|location|history|replaceState|pushState|router|navigate|link|to=|\\?${escKey}=|&${escKey}=)`,
      "i",
    );
    const writeRe = contract.kind === "query_param"
      ? /(?:replaceState|pushState|\.set\s*\(|\.delete\s*\(|\.append\s*\(|setSearchParams|navigate\s*\(|href\s*=|[?&][^=]+=)/i
      : contract.kind === "testid_literal"
        ? /(?:data-testid\s*=|data-test\s*=|data-cy\s*=|id\s*=|className\s*=|aria-label\s*=|dispatchEvent|emit\s*\()/i
        : /(?:replaceState|pushState|setItem|removeItem|clear\s*\(|dispatchEvent|postMessage|assign\s*\(|replace\s*\(|document\.cookie\s*=)/i;
    const readRe = contract.kind === "query_param"
      ? /(?:useQueryStates?|\.get\s*\(|\.has\s*\(|searchParams|URLSearchParams)/i
      : contract.kind === "testid_literal"
        ? /(?:getByTestId|findByTestId|queryByTestId|getAllByTestId|locator\s*\(|querySelector|\[data-testid|addEventListener|on\s*\()/i
        : /(?:getItem|location\.search|location\.hash|location\.pathname|URLSearchParams|addEventListener|document\.cookie(?!\s*=))/i;

    for (const h of rawHits) {
      if (!CODE_SOURCE_EXT_RE.test(h.path)) continue;
      if (contract.kind === "query_param" && !qpContextRe.test(h.text)) continue;
      const abs = isAbsolute(h.path) ? h.path : resolve(projectRoot, h.path);
      let canon = abs;
      try { canon = canonicalExistingPath(abs); } catch {}
      const rel = displayPath(cwd, canon);
      const isTest = isTestLikePath(rel);
      const isWrite = writeRe.test(h.text);
      const isRead = readRe.test(h.text);
      const role: "WRITE" | "READ" | "SYNC" = (isWrite && isRead) || /useQueryStates?\s*\(/.test(h.text)
        ? "SYNC"
        : isWrite ? "WRITE" : "READ";
      let entry = hitsByFile.get(canon);
      if (!entry) {
        entry = { rel, isTest, items: [] };
        hitsByFile.set(canon, entry);
      }
      if (!entry.items.some(i => i.line === h.line)) {
        entry.items.push({ canon, rel, line: h.line, text: h.text.trim(), role, isTest });
      }
    }
  }

  const allFiles = [...hitsByFile.entries()].sort((a, b) => {
    const aTest = a[1].isTest ? 1 : 0;
    const bTest = b[1].isTest ? 1 : 0;
    return aTest - bTest || b[1].items.length - a[1].items.length || a[1].rel.localeCompare(b[1].rel);
  });
  const prodFiles = allFiles.filter(([, f]) => !f.isTest);
  // For testid/literal contracts, surface both prod definitions (data-testid=...) AND test consumers (getByTestId(...))!
  const chosenFiles = contract.kind === "testid_literal"
    ? allFiles.slice(0, Math.min(request.limit ?? 8, 8))
    : (prodFiles.length > 0 ? prodFiles : allFiles).slice(0, Math.min(request.limit ?? 8, 8));

  const writers: Array<{ path: string; line: number; preview: string }> = [];
  const readers: Array<{ path: string; line: number; preview: string }> = [];
  for (const [, f] of allFiles) {
    if (contract.kind !== "testid_literal" && prodFiles.length > 0 && f.isTest) continue;
    for (const item of f.items) {
      if (item.role === "WRITE" || item.role === "SYNC") {
        writers.push({ path: item.rel, line: item.line, preview: item.text.slice(0, 100) });
      }
      if (item.role === "READ" || item.role === "SYNC") {
        readers.push({ path: item.rel, line: item.line, preview: item.text.slice(0, 100) });
      }
    }
  }

  const seen: SeenAuthorityRecord[] = [];
  const islandBlocks: string[] = [];
  for (const [canon, info] of chosenFiles) {
    const meta = readNormalizedFile(canon);
    if (!meta) continue;
    const traceHits: TraceHit[] = info.items.slice(0, 6).map(item => ({
      line: item.line,
      tags: [item.role === "WRITE" ? "WRITE" : item.role === "SYNC" ? "DERIVE" : "CLUE"],
      contextBefore: 2,
      contextAfter: 2,
      priority: item.role === "WRITE" ? 5 : 4,
    }));
    const rendered = await renderContiguousIslands({
      canonicalPath: canon,
      display: info.rel,
      normalized: meta.normalized,
      lines: meta.lines,
      digest: meta.digest,
      tag: meta.tag,
      hits: traceHits,
      ledger,
      seen,
      mergeGap: 3,
      defaultContext: 2,
      maxIslands: 4,
      maxTotalLines: 32,
      signal: request.signal,
    });
    if (rendered.text) islandBlocks.push(rendered.text);
  }

  const outLines: string[] = [
    `[refs: ${JSON.stringify(contract.raw)} | implicit-contract (${contract.label}) · ${prodFiles.length} prod file(s) (${writers.length} write/sync, ${readers.length} read/sync)]`,
  ];
  if (writers.length > 0) {
    outLines.push(
      `Producers / Writers (${writers.length}):`,
      ...writers.slice(0, 6).map(w => `  - ${w.path}:${w.line} — ${w.preview}`),
    );
  }
  if (readers.length > 0) {
    outLines.push(
      `Readers / Consumers (${readers.length}):`,
      ...readers.slice(0, 6).map(r => `  - ${r.path}:${r.line} — ${r.preview}`),
    );
  }
  if (islandBlocks.length > 0) {
    outLines.push("", "Edit-Ready Islands:", ...islandBlocks);
  } else {
    outLines.push(`No cross-file producers or readers found for ${contract.label}.`);
  }

  return {
    ok: allFiles.length > 0,
    kind: "implicit_contract",
    contract,
    writers: writers.slice(0, 20),
    readers: readers.slice(0, 20),
    seen,
    text: outLines.join("\n"),
    complete: true,
  };
}
