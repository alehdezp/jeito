// Universal `<12ms` AST/structural `[shape]` proprioception for `edit`, `write` (>300L), and `diff({ view: "summary" })`.
// Detects:
//   1. Per-function growth & branching (`>=80L` or `CC >= 16` with `ΔCC >= +3` or `Δlines >= +25`)
//   2. Normalized `>=8`-line block clones (`>=3` disjoint duplicated spans with exact `L<start>..L<end>`)
//   3. Natural module split-seams on `>=350L` files (`>=2` low-coupling clusters with `<=2` cross-edges + 1-line `refactor.extract(...)`)
// Strict Silence Invariant: emits 0 lines on clean files, small bugfixes (<=15 added lines not crossing CC>=16 / >=3 clones),
// or edits that reduce complexity.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

import { isTestLikePath } from "./edges-footer.ts";
import { blankOutStringsAndComments } from "./source-mask.ts";

export interface FunctionMetric {
  name: string;
  startLine: number;
  endLine: number;
  lines: number;
  cc: number;
  maxNesting: number;
  isTopLevel: boolean;
  bodyText: string;
}

export interface CloneCluster {
  count: number;
  spans: Array<{ startLine: number; endLine: number }>;
}

export interface SplitSeamProposal {
  clusterA: string[];
  clusterB: string[];
  crossEdges: number;
  suggestedTarget: string;
  extractCommand: string;
}

export interface FileShapeMetrics {
  language: "python" | "js_ts" | "rust" | "go" | "other";
  totalLines: number;
  functions: FunctionMetric[];
  maxFnLoc: number;
  maxFnName?: string;
  maxCC: number;
  maxCCName?: string;
  clones: CloneCluster[];
  totalCloneSpans: number;
  splitSeam?: SplitSeamProposal;
}

const SUPPORTED_SHAPE_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".pyi", ".rs", ".go",
]);

const CONTROL_FLOW_KEYWORDS = new Set([
  "if", "else", "elif", "for", "while", "switch", "case", "match", "catch", "except",
  "try", "finally", "do", "with", "return", "throw", "raise", "yield", "await", "async",
  "def", "fn", "func", "function", "class", "struct", "enum", "trait", "impl", "interface",
  "type", "const", "let", "var", "mut", "pub", "export", "import", "from", "as", "in",
  "of", "is", "not", "and", "or", "new", "delete", "typeof", "void", "break", "continue",
  "pass", "lambda", "defer", "go", "select", "chan", "true", "false", "null", "undefined",
  "True", "False", "None", "self", "this", "super", "Ok", "Err", "Some",
]);

const NON_FUNC_HEADERS = new Set([
  "if", "else", "for", "while", "switch", "catch", "try", "finally", "do", "with",
  "return", "throw", "new", "typeof", "delete", "void", "case", "default", "match", "select",
]);

function detectShapeLanguage(filePath: string): FileShapeMetrics["language"] {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".py" || ext === ".pyi") return "python";
  if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) return "js_ts";
  if (ext === ".rs") return "rust";
  if (ext === ".go") return "go";
  return "other";
}

/** Mask Python comments & string/docstring literals while preserving exact 1:1 line count & newlines. */
function maskPythonPreserveLines(text: string): string {
  const out: string[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === "#") {
      while (i < n && text[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = text[i + 1] === ch && text[i + 2] === ch;
      if (triple) {
        out.push(" ", " ", " ");
        i += 3;
        while (i < n) {
          if (text[i] === "\\" && i + 1 < n) {
            out.push(" ", text[i + 1] === "\n" ? "\n" : " ");
            i += 2;
            continue;
          }
          if (text[i] === ch && text[i + 1] === ch && text[i + 2] === ch) {
            out.push(" ", " ", " ");
            i += 3;
            break;
          }
          out.push(text[i] === "\n" ? "\n" : " ");
          i++;
        }
        continue;
      }
      out.push(" ");
      i++;
      while (i < n && text[i] !== "\n") {
        if (text[i] === "\\" && i + 1 < n) {
          out.push(" ", text[i + 1] === "\n" ? "\n" : " ");
          i += 2;
          continue;
        }
        const c = text[i]!;
        out.push(" ");
        i++;
        if (c === ch) break;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function maskSourceByLang(filePath: string, text: string, lang: FileShapeMetrics["language"]): string {
  if (lang === "python") return maskPythonPreserveLines(text);
  return blankOutStringsAndComments(text, extname(filePath).toLowerCase());
}

function computeCyclomaticComplexity(maskedBody: string, lang: FileShapeMetrics["language"]): number {
  let cc = 1;
  if (lang === "python") {
    const pyBranchRe = /\b(?:if|elif|for|while|except|and|or)\b/g;
    while (pyBranchRe.exec(maskedBody) !== null) cc++;
    return cc;
  }
  const branchRe = /\b(?:if|for|while|case|catch)\b|&&|\|\||\?(?!\.)/g;
  while (branchRe.exec(maskedBody) !== null) cc++;
  if (lang === "rust") {
    // Match arms (`=>`) inside match expressions
    const armRe = /=>/g;
    while (armRe.exec(maskedBody) !== null) cc++;
  }
  return cc;
}

function extractPythonFunctions(maskedLines: string[], rawLines: string[]): FunctionMetric[] {
  const fns: FunctionMetric[] = [];
  const defRe = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
  const indentOf = (s: string): number => {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === " ") n++;
      else if (s[i] === "\t") n += 4;
      else break;
    }
    return n;
  };

  for (let i = 0; i < maskedLines.length; i++) {
    const m = defRe.exec(maskedLines[i]!);
    if (!m) continue;
    const baseIndent = indentOf(m[1]!);
    const name = m[2]!;
    let endIdx = i;
    let maxNest = 0;
    const nestStack: number[] = [];

    for (let j = i + 1; j < maskedLines.length; j++) {
      const ml = maskedLines[j]!;
      const rl = rawLines[j]!;
      const trimmedMasked = ml.trim();
      const trimmedRaw = rl.trim();
      if (!trimmedRaw || trimmedRaw.startsWith("#")) continue;
      if (!trimmedMasked) {
        // String/docstring continuation line inside body
        if (indentOf(rl) > baseIndent) endIdx = j;
        continue;
      }
      const ind = indentOf(ml);
      if (ind <= baseIndent && !trimmedMasked.startsWith(")") && !trimmedMasked.startsWith("]") && !trimmedMasked.startsWith("}")) {
        break;
      }
      endIdx = j;
      if (/^(?:if|elif|else|for|while|try|except|finally|with|match|case)\b/.test(trimmedMasked)) {
        while (nestStack.length > 0 && nestStack[nestStack.length - 1]! >= ind) nestStack.pop();
        nestStack.push(ind);
        if (nestStack.length > maxNest) maxNest = nestStack.length;
      }
    }

    const bodySlice = maskedLines.slice(i, endIdx + 1).join("\n");
    fns.push({
      name,
      startLine: i + 1,
      endLine: endIdx + 1,
      lines: endIdx - i + 1,
      cc: computeCyclomaticComplexity(bodySlice, "python"),
      maxNesting: maxNest,
      isTopLevel: baseIndent === 0,
      bodyText: bodySlice,
    });
  }
  return fns;
}

function findMatchingBraceLine(maskedLines: string[], startLineIdx: number): { endIdx: number; maxNesting: number } | undefined {
  let depth = 0;
  let opened = false;
  let maxDepth = 0;
  const maxScan = Math.min(maskedLines.length, startLineIdx + 2_500);
  for (let i = startLineIdx; i < maxScan; i++) {
    const ln = maskedLines[i]!;
    for (let j = 0; j < ln.length; j++) {
      const ch = ln[j]!;
      if (ch === "{") {
        depth++;
        opened = true;
        if (depth > maxDepth) maxDepth = depth;
      } else if (ch === "}") {
        depth--;
        if (opened && depth <= 0) {
          return { endIdx: i, maxNesting: Math.max(0, maxDepth - 1) };
        }
      }
    }
    // Bail if signature line had no opening brace within 12 lines
    if (!opened && i - startLineIdx > 12) return undefined;
  }
  return undefined;
}

function extractBraceLanguageFunctions(maskedLines: string[], lang: "js_ts" | "rust" | "go"): FunctionMetric[] {
  const fns: FunctionMetric[] = [];
  const fnRe = lang === "rust"
    ? /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+\S+\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/
    : lang === "go"
      ? /^(\s*)func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*[([<]/
      : /^(\s*)(?:export\s+(?:default\s+)?)?(?:(?:public|private|protected|static|readonly|override|abstract)\s+)*(?:async\s+)?(?:function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*[<(]|(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\*?|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)|([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^;]*\)\s*(?::[^{;]+)?\{)/;

  let braceDepth = 0;
  for (let i = 0; i < maskedLines.length; i++) {
    const ln = maskedLines[i]!;
    const depthAtLineStart = braceDepth;
    const m = fnRe.exec(ln);
    if (m) {
      const name = m[2] ?? m[3] ?? m[4];
      if (name && !NON_FUNC_HEADERS.has(name)) {
        const span = findMatchingBraceLine(maskedLines, i);
        if (span && span.endIdx >= i) {
          const bodySlice = maskedLines.slice(i, span.endIdx + 1).join("\n");
          const isTopLevel = depthAtLineStart === 0;
          fns.push({
            name,
            startLine: i + 1,
            endLine: span.endIdx + 1,
            lines: span.endIdx - i + 1,
            cc: computeCyclomaticComplexity(bodySlice, lang),
            maxNesting: span.maxNesting,
            isTopLevel,
            bodyText: bodySlice,
          });
        }
      }
    }
    for (let j = 0; j < ln.length; j++) {
      if (ln[j] === "{") braceDepth++;
      else if (ln[j] === "}") braceDepth = Math.max(0, braceDepth - 1);
    }
  }
  return fns;
}

function normalizeStatementLine(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^(?:\/\/|#|\/\*|\*|\*\/)/.test(trimmed)) return undefined;
  if (/^(?:import\b|from\s+\S+\s+import\b|use\s+\S|package\s+\S|export\s+\{)/.test(trimmed)) return undefined;
  // Strip pure structural brace-only lines so clone windows track real statements
  if (/^[\s{}()[\];,]+$/.test(trimmed)) return undefined;
  const norm = trimmed
    .replace(/(['"`])(?:\\.|(?!\1).)*\1/g, "$S")
    .replace(/\b\d+(?:\.\d+)?\b/g, "$N")
    .replace(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g, tok => (CONTROL_FLOW_KEYWORDS.has(tok) ? tok : "$I"))
    .replace(/\s+/g, " ");
  if (norm.length < 4) return undefined;
  return norm;
}

const CLONE_WINDOW_LINES = 8;

/** Rolling-hash normalized block clone detector (`>=8` logical lines, `>=3` disjoint spans). */
export function detectNormalizedBlockClones(maskedLines: string[], rawLines: string[]): CloneCluster[] {
  const stmtLines: Array<{ lineNum: number; norm: string }> = [];
  for (let i = 0; i < maskedLines.length; i++) {
    // Use maskedLines to avoid comments/strings leaking, fallback to rawLines when line had string literals
    const ml = maskedLines[i]!.trim();
    if (!ml) continue;
    const norm = normalizeStatementLine(rawLines[i] ?? "");
    if (norm) stmtLines.push({ lineNum: i + 1, norm });
  }
  if (stmtLines.length < CLONE_WINDOW_LINES * 3) return [];

  const buckets = new Map<string, number[]>();
  for (let i = 0; i <= stmtLines.length - CLONE_WINDOW_LINES; i++) {
    const slice = stmtLines.slice(i, i + CLONE_WINDOW_LINES);
    // Skip low-entropy windows (e.g. 8 identical `$I = $N` lines or repeated boilerplate)
    const distinctLines = new Set(slice.map(s => s.norm));
    if (distinctLines.size < 3) continue;
    const key = createHash("sha1").update(slice.map(s => s.norm).join("\n")).digest("hex").slice(0, 12);
    let list = buckets.get(key);
    if (!list) { list = []; buckets.set(key, list); }
    list.push(i);
  }

  // Extract maximal non-overlapping clone clusters with >= 3 disjoint occurrences
  const rawClusters: CloneCluster[] = [];
  const claimedRanges: Array<{ start: number; end: number }> = [];
  const overlapsClaimed = (start: number, end: number) =>
    claimedRanges.some(r => start <= r.end && end >= r.start);

  const candidateBuckets = [...buckets.values()]
    .filter(indices => indices.length >= 3)
    .sort((a, b) => b.length - a.length || a[0]! - b[0]!);

  for (const indices of candidateBuckets) {
    // Select disjoint occurrences (at least CLONE_WINDOW_LINES statement indices apart)
    const disjoint: number[] = [];
    for (const idx of indices) {
      if (disjoint.length === 0 || idx >= disjoint[disjoint.length - 1]! + CLONE_WINDOW_LINES) {
        disjoint.push(idx);
      }
    }
    if (disjoint.length < 3) continue;

    // Extend each occurrence greedily while all occurrences match line-by-line
    let len = CLONE_WINDOW_LINES;
    while (len < 60) {
      const canExtend = disjoint.every((startIdx, k) => {
        const nextIdx = startIdx + len;
        if (nextIdx >= stmtLines.length) return false;
        if (k + 1 < disjoint.length && nextIdx >= disjoint[k + 1]!) return false;
        return stmtLines[nextIdx]!.norm === stmtLines[disjoint[0]! + len]!.norm;
      });
      if (!canExtend) break;
      len++;
    }

    const spans = disjoint.map(startIdx => ({
      startLine: stmtLines[startIdx]!.lineNum,
      endLine: stmtLines[startIdx + len - 1]!.lineNum,
    }));

    // Skip if already fully covered by a previously recorded maximal clone cluster
    if (spans.every(s => overlapsClaimed(s.startLine, s.endLine))) continue;
    for (const s of spans) claimedRanges.push({ start: s.startLine, end: s.endLine });
    rawClusters.push({ count: spans.length, spans });
    if (rawClusters.length >= 4) break;
  }

  return rawClusters;
}

function suggestExtractedTargetPath(displayPath: string, clusterB: string[]): string {
  const dir = dirname(displayPath);
  const ext = extname(displayPath);
  const stem = basename(displayPath, ext);
  // Look for a shared word prefix in clusterB (e.g. `parse_foo`, `parse_bar` -> `parse`)
  const firstWords = clusterB
    .map(name => name.replace(/^_+/, "").split(/(?=[A-Z])|_/)[0]?.toLowerCase() ?? "")
    .filter(w => w.length >= 3);
  const freq = new Map<string, number>();
  for (const w of firstWords) freq.set(w, (freq.get(w) ?? 0) + 1);
  const topWord = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
  const sep = ext === ".py" ? "_" : "-";
  const suffix = topWord && topWord[1] >= Math.max(2, Math.ceil(clusterB.length / 2)) && topWord[0] !== stem.toLowerCase()
    ? topWord[0]
    : "helpers";
  const filename = `${stem}${sep}${suffix}${ext}`;
  return dir === "." ? filename : join(dir, filename).replace(/\\/g, "/");
}

/** Detect natural module split-seams on `>=350L` files (`>=2` low-coupling clusters with `<=2` cross-edges). */
function detectNaturalSplitSeam(
  displayPath: string,
  maskedText: string,
  functions: FunctionMetric[],
  lang: FileShapeMetrics["language"],
): SplitSeamProposal | undefined {
  const topLevel = functions.filter(f => f.isTopLevel);
  if (topLevel.length < 4) return undefined;

  const uniqueTop: FunctionMetric[] = [];
  const seenNames = new Set<string>();
  for (const fn of topLevel) {
    if (!seenNames.has(fn.name)) {
      seenNames.add(fn.name);
      uniqueTop.push(fn);
    }
  }
  if (uniqueTop.length < 4 || uniqueTop.length > 80) return undefined;

  // Identify module-level globals/constants (lines outside all top-level functions)
  const fnIntervals = uniqueTop.map(f => [f.startLine, f.endLine] as const);
  const inFn = (ln: number) => fnIntervals.some(([s, e]) => ln >= s && ln <= e);
  const moduleGlobals = new Set<string>();
  const maskedLines = maskedText.split("\n");
  for (let i = 0; i < maskedLines.length; i++) {
    if (inFn(i + 1)) continue;
    const line = maskedLines[i]!;
    const gm = lang === "python"
      ? /^([A-Za-z_][A-Za-z0-9_]{2,})\s*(?::[^=]+)?=/.exec(line)
      : /^(?:export\s+)?(?:const|let|var|static)\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\b/.exec(line);
    if (gm?.[1] && !seenNames.has(gm[1]) && !CONTROL_FLOW_KEYWORDS.has(gm[1])) {
      moduleGlobals.add(gm[1]);
    }
  }

  // Build undirected adjacency graph: call edges + shared-global edges
  const n = uniqueTop.length;
  const adj: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  const globalsByFn: Set<string>[] = uniqueTop.map(() => new Set<string>());

  for (let i = 0; i < n; i++) {
    const body = uniqueTop[i]!.bodyText;
    const idents = new Set(body.match(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g) ?? []);
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      if (idents.has(uniqueTop[j]!.name)) {
        adj[i]!.add(j);
        adj[j]!.add(i);
      }
    }
    for (const g of moduleGlobals) {
      if (idents.has(g)) globalsByFn[i]!.add(g);
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (const g of globalsByFn[i]!) {
        if (globalsByFn[j]!.has(g)) {
          adj[i]!.add(j);
          adj[j]!.add(i);
          break;
        }
      }
    }
  }

  // Step 1: Find connected components
  const visited = new Array<boolean>(n).fill(false);
  const components: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const comp: number[] = [];
    const queue = [i];
    visited[i] = true;
    while (queue.length > 0) {
      const u = queue.shift()!;
      comp.push(u);
      for (const v of adj[u]!) {
        if (!visited[v]) { visited[v] = true; queue.push(v); }
      }
    }
    components.push(comp);
  }

  let bestA: number[] | undefined;
  let bestB: number[] | undefined;
  let bestCut = Infinity;

  if (components.length >= 2) {
    // Pack components greedily into two balanced halves (0 cross-edges!)
    const sortedComps = [...components].sort((a, b) => b.length - a.length);
    const sideA: number[] = [];
    const sideB: number[] = [];
    for (const comp of sortedComps) {
      if (sideA.length <= sideB.length) sideA.push(...comp);
      else sideB.push(...comp);
    }
    if (sideA.length >= 2 && sideB.length >= 2) {
      bestA = sideA;
      bestB = sideB;
      bestCut = 0;
    }
  }

  if (bestCut > 0) {
    // Step 2: Deterministic BFS-seeded balanced 2-way min-cut refinement
    const minSide = Math.max(2, Math.floor(n * 0.25));
    const targetHalf = Math.floor(n / 2);
    const countCut = (inB: boolean[]) => {
      let cut = 0;
      for (let u = 0; u < n; u++) {
        if (inB[u]) continue;
        for (const v of adj[u]!) if (inB[v]) cut++;
      }
      return cut;
    };

    for (let seed = 0; seed < Math.min(n, 24); seed++) {
      const inB = new Array<boolean>(n).fill(false);
      const q = [seed];
      inB[seed] = true;
      let bSize = 1;
      while (q.length > 0 && bSize < targetHalf) {
        const u = q.shift()!;
        for (const v of adj[u]!) {
          if (!inB[v] && bSize < targetHalf) {
            inB[v] = true;
            bSize++;
            q.push(v);
          }
        }
      }
      if (bSize < minSide || n - bSize < minSide) continue;
      // Local 1-move greedy improvement
      for (let iter = 0; iter < 12; iter++) {
        let improved = false;
        const curCut = countCut(inB);
        for (let u = 0; u < n; u++) {
          const nextBSize = inB[u] ? bSize - 1 : bSize + 1;
          if (nextBSize < minSide || n - nextBSize < minSide) continue;
          inB[u] = !inB[u];
          const newCut = countCut(inB);
          if (newCut < curCut) {
            bSize = nextBSize;
            improved = true;
            break;
          }
          inB[u] = !inB[u];
        }
        if (!improved) break;
      }
      const cut = countCut(inB);
      if (cut < bestCut) {
        bestCut = cut;
        bestA = [];
        bestB = [];
        for (let u = 0; u < n; u++) {
          if (inB[u]) bestB.push(u);
          else bestA.push(u);
        }
        if (bestCut === 0) break;
      }
    }
  }

  if (!bestA || !bestB || bestCut > 2 || bestA.length < 2 || bestB.length < 2) {
    return undefined;
  }

  // Keep clusterA as the larger/primary group and clusterB as the extractable cluster
  if (bestA.length < bestB.length) {
    [bestA, bestB] = [bestB, bestA];
  }
  const namesA = bestA.sort((a, b) => a - b).map(i => uniqueTop[i]!.name);
  const namesB = bestB.sort((a, b) => a - b).map(i => uniqueTop[i]!.name);
  const suggestedTarget = suggestExtractedTargetPath(displayPath, namesB);
  const extractList = namesB.slice(0, 8).join(",");
  const extractCommand = `refactor.extract({ from: ${JSON.stringify(`${displayPath}::[${extractList}]`)}, to: ${JSON.stringify(suggestedTarget)} })`;

  return {
    clusterA: namesA,
    clusterB: namesB,
    crossEdges: bestCut,
    suggestedTarget,
    extractCommand,
  };
}

/** Compute fast (`<12ms`) structural metrics for a source file. */
export function analyzeFileShape(filePath: string, text: string, displayPath = filePath): FileShapeMetrics {
  const lang = detectShapeLanguage(filePath);
  const rawLines = text.split(/\r?\n/);
  const totalLines = rawLines.length;
  if (lang === "other" || totalLines === 0) {
    return { language: lang, totalLines, functions: [], maxFnLoc: 0, maxCC: 0, clones: [], totalCloneSpans: 0 };
  }

  const maskedText = maskSourceByLang(filePath, text, lang);
  const maskedLines = maskedText.split("\n");
  const functions = lang === "python"
    ? extractPythonFunctions(maskedLines, rawLines)
    : extractBraceLanguageFunctions(maskedLines, lang);

  let maxFnLoc = 0;
  let maxFnName: string | undefined;
  let maxCC = 0;
  let maxCCName: string | undefined;
  for (const fn of functions) {
    if (fn.lines > maxFnLoc) { maxFnLoc = fn.lines; maxFnName = fn.name; }
    if (fn.cc > maxCC) { maxCC = fn.cc; maxCCName = fn.name; }
  }

  const clones = detectNormalizedBlockClones(maskedLines, rawLines);
  const totalCloneSpans = clones.reduce((acc, c) => acc + c.count, 0);
  const splitSeam = totalLines >= 350
    ? detectNaturalSplitSeam(displayPath, maskedText, functions, lang)
    : undefined;

  return {
    language: lang,
    totalLines,
    functions,
    maxFnLoc,
    maxFnName,
    maxCC,
    maxCCName,
    clones,
    totalCloneSpans,
    splitSeam,
  };
}

/**
 * In-trajectory Anti-Slop `[shape]` Proprioception for `edit` & `write` (`>300L`).
 * Strict Silence Invariant: emits `undefined` (`0` lines) on clean files, small bugfixes
 * (`<=15` added lines not crossing `CC >= 16` / `>=3` clones), or edits that reduce complexity.
 */
export function checkShapeProprioceptionNote(params: {
  filePath: string;
  display: string;
  beforeText: string;
  afterText: string;
  mode: "edit" | "write";
}): string | undefined {
  const { filePath, display, beforeText, afterText, mode } = params;
  if (!afterText || beforeText === afterText) return undefined;
  const ext = extname(filePath).toLowerCase();
  if (!SUPPORTED_SHAPE_EXTS.has(ext) || isTestLikePath(filePath)) return undefined;

  const afterLines = afterText.split(/\r?\n/).length;
  // On `write`, only inspect files > 300 lines (or full overwrites of existing files > 300 lines)
  if (mode === "write" && afterLines <= 300) return undefined;

  const after = analyzeFileShape(filePath, afterText, display);
  const before = beforeText ? analyzeFileShape(filePath, beforeText, display) : undefined;
  const beforeLines = before?.totalLines ?? 0;
  const addedLines = Math.max(0, afterLines - beforeLines);

  // Strict silence if edit purely reduced file size AND reduced/preserved maxCC AND reduced/preserved clones
  if (
    mode === "edit"
    && before
    && afterLines < beforeLines
    && after.maxCC <= before.maxCC
    && after.totalCloneSpans <= before.totalCloneSpans
  ) {
    return undefined;
  }

  const findings: string[] = [];

  // 1. Per-function growth & branching
  if (mode === "edit" && before) {
    const beforeByName = new Map<string, FunctionMetric>();
    for (const f of before.functions) {
      const prev = beforeByName.get(f.name);
      if (!prev || f.lines > prev.lines) beforeByName.set(f.name, f);
    }
    const hotGrown: string[] = [];
    for (const fn of after.functions) {
      const prev = beforeByName.get(fn.name);
      const dLines = fn.lines - (prev?.lines ?? 0);
      const dCC = fn.cc - (prev?.cc ?? 1);
      const isHot = fn.lines >= 80 || fn.cc >= 16;
      const activelyGrew = dCC >= 3 || dLines >= 25;
      if (isHot && activelyGrew && (dCC > 0 || dLines > 0)) {
        const prevTag = prev ? `${prev.lines}L/CC=${prev.cc} -> ` : "";
        hotGrown.push(`${fn.name} (${prevTag}${fn.lines}L, CC=${fn.cc}, depth=${fn.maxNesting})`);
      }
    }
    if (hotGrown.length > 0) {
      findings.push(`hot fn grew: ${hotGrown.slice(0, 2).join("; ")}`);
    }
  } else if (mode === "write" && afterLines > 300) {
    const hotFns = after.functions
      .filter(f => f.lines >= 80 || f.cc >= 16)
      .sort((a, b) => b.cc - a.cc || b.lines - a.lines);
    if (hotFns.length > 0) {
      const top = hotFns[0]!;
      findings.push(`hot fn: ${top.name} (${top.lines}L, CC=${top.cc}, depth=${top.maxNesting})`);
    }
  }

  // 2. Normalized block clones (`>=3` duplicated >=8-line blocks)
  const beforeCloneCount = before?.totalCloneSpans ?? 0;
  const cloneGrew = after.totalCloneSpans > beforeCloneCount;
  if (after.clones.length > 0 && (mode === "write" || cloneGrew || addedLines > 15)) {
    const c = after.clones[0]!;
    const spansText = c.spans.slice(0, 4).map(s => `L${s.startLine}..L${s.endLine}`).join(", ");
    const more = c.spans.length > 4 ? ` (+${c.spans.length - 4})` : "";
    findings.push(`${c.count} duplicated >=8L blocks (${spansText}${more})`);
  }

  // 3. Natural module split-seam (`>=350L` files with `>=2` low-coupling clusters, `<=2` cross-edges)
  const allowSeam = afterLines >= 350 && after.splitSeam && (
    mode === "write"
    || findings.length > 0
    || addedLines > 15
  );
  if (allowSeam && after.splitSeam) {
    const s = after.splitSeam;
    const fmtCluster = (names: string[]) =>
      names.length > 5 ? `[${names.slice(0, 5).join(", ")}, +${names.length - 5}]` : `[${names.join(", ")}]`;
    findings.push(
      `split seam (${s.crossEdges} cross-edge${s.crossEdges === 1 ? "" : "s"}): cluster A: ${fmtCluster(s.clusterA)} · cluster B: ${fmtCluster(s.clusterB)} -> ${s.extractCommand}`,
    );
  }

  if (findings.length === 0) return undefined;
  return `[shape] ${display} (${afterLines}L): ${findings.join(" | ")}`;
}

/** 1-line structural health summary for `diff({ view: "summary" })` across changed production code files. */
export function summarizeChangedFilesShapeHealth(root: string, changedPaths: string[]): string | undefined {
  const prodCode = changedPaths
    .filter(p => SUPPORTED_SHAPE_EXTS.has(extname(p).toLowerCase()) && !isTestLikePath(p))
    .slice(0, 20);
  if (prodCode.length === 0) return undefined;

  let maxFnLoc = 0;
  let maxFnLabel = "";
  let maxCC = 0;
  let maxCCLabel = "";
  let totalClones = 0;
  let scanned = 0;

  for (const rel of prodCode) {
    const abs = join(root, rel);
    try {
      if (!existsSync(abs)) continue;
      const st = statSync(abs);
      if (!st.isFile() || st.size > 300 * 1024) continue;
      const text = readFileSync(abs, "utf8");
      const m = analyzeFileShape(abs, text, rel);
      scanned++;
      if (m.maxFnLoc > maxFnLoc) {
        maxFnLoc = m.maxFnLoc;
        maxFnLabel = m.maxFnName ? `${basename(rel)}::${m.maxFnName}` : basename(rel);
      }
      if (m.maxCC > maxCC) {
        maxCC = m.maxCC;
        maxCCLabel = m.maxCCName ? `${basename(rel)}::${m.maxCCName}` : basename(rel);
      }
      totalClones += m.totalCloneSpans;
    } catch {}
  }

  if (scanned === 0) return undefined;
  const hot = maxFnLoc >= 80 || maxCC >= 16 || totalClones >= 3;
  const locTag = maxFnLabel ? `${maxFnLoc}L (${maxFnLabel})` : `${maxFnLoc}L`;
  const ccTag = maxCCLabel ? `${maxCC} (${maxCCLabel})` : `${maxCC}`;
  return `Shape health: ${hot ? "⚠ " : ""}max fn ${locTag} · max CC ${ccTag} · ${totalClones} clone${totalClones === 1 ? "" : "s"}`;
}
