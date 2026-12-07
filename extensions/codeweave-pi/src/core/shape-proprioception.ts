// Universal `<12ms` AST/structural `[shape]` proprioception for `edit` and `write` (`>=350L`).
// Detects:
//   1. Deep control-flow nesting (`maxNesting >= 4` with `Δlines >= +40`) on session-created or `+120L` session-grown files
//   2. Normalized `>=8`-line imperative statement-block clones (`>=3` disjoint duplicated spans, ignoring declarative object/array literal tables)
//   3. Natural module split-seams attached only when a `>=350L` file already triggers (1) or (2)
// Strict Silence Invariant: emits 0 lines on untouched brownfield files, small edits, flat exhaustive switch/match dispatch,
// declarative tables, or edits that reduce complexity.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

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
  parentClass?: string;
}

export interface ClassMetric {
  name: string;
  startLine: number;
  endLine: number;
  lines: number;
  methods: FunctionMetric[];
  maxMethodCC: number;
  maxMethodName?: string;
  totalCC: number;
  isTopLevel: boolean;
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

export interface ClassMethodGroup {
  label: string;
  methods: string[];
  lines: number;
  sharedAttrs: string[];
}

export interface ClassMethodSplitSeam {
  className: string;
  classLines: number;
  methodCount: number;
  groups: ClassMethodGroup[];
  crossEdges: number;
  cliReassurance: string;
}

export interface FileShapeMetrics {
  language: "python" | "js_ts" | "rust" | "go" | "other";
  totalLines: number;
  functions: FunctionMetric[];
  classes: ClassMetric[];
  maxFnLoc: number;
  maxFnName?: string;
  maxClassLoc: number;
  maxClassName?: string;
  maxCC: number;
  maxCCName?: string;
  clones: CloneCluster[];
  totalCloneSpans: number;
  splitSeam?: SplitSeamProposal;
  classSplitSeam?: ClassMethodSplitSeam;
}

export const SUPPORTED_SHAPE_EXTS = new Set([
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
  if (lang === "rust") {
    // Discount flat 1-level match arms (`=>`); count match expressions and nested control-flow branches.
    const rustBranchRe = /\b(?:if|for|while|loop|match)\b|&&|\|\|/g;
    while (rustBranchRe.exec(maskedBody) !== null) cc++;
    return cc;
  }
  // Discount flat 1-level `switch` `case` arms; count `switch` itself plus nested branching.
  const branchRe = /\b(?:if|for|while|switch|catch)\b|&&|\|\||\?(?!\.)/g;
  while (branchRe.exec(maskedBody) !== null) cc++;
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
    let flatMatchIndent: number | undefined;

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
      if (flatMatchIndent !== undefined && ind <= flatMatchIndent && !/^case\b/.test(trimmedMasked)) {
        flatMatchIndent = undefined;
      }
      if (/^match\b/.test(trimmedMasked) && nestStack.length === 0) {
        flatMatchIndent = ind;
        continue;
      }
      if (/^case\b/.test(trimmedMasked) && flatMatchIndent !== undefined && nestStack.length === 0) {
        continue;
      }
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

const CONTROL_FLOW_BRACE_RE = /\b(?:if|else|for|while|do|try|catch|finally|loop)\b/;
const FLAT_DISPATCH_BRACE_RE = /\b(?:switch|match)\b/;

function findMatchingBraceLine(maskedLines: string[], startLineIdx: number): { endIdx: number; maxNesting: number } | undefined {
  let opened = false;
  let parenDepth = 0;
  const braceKinds: Array<"root" | "control" | "flat_dispatch" | "data"> = [];
  let controlDepth = 0;
  let maxControlDepth = 0;
  const maxScan = Math.min(maskedLines.length, startLineIdx + 2_500);
  for (let i = startLineIdx; i < maxScan; i++) {
    const ln = maskedLines[i]!;
    let segStart = 0;
    for (let j = 0; j < ln.length; j++) {
      const ch = ln[j]!;
      if (!opened) {
        if (ch === "(") { parenDepth++; continue; }
        if (ch === ")") { parenDepth = Math.max(0, parenDepth - 1); continue; }
        if (parenDepth > 0) continue;
      }
      if (ch === "{") {
        if (!opened) {
          opened = true;
          braceKinds.push("root");
        } else {
          let headerPrefix = ln.slice(segStart, j).trim();
          if (!headerPrefix && i > startLineIdx) {
            for (let k = i - 1; k >= startLineIdx; k--) {
              const prevTrim = maskedLines[k]!.trim();
              if (prevTrim) {
                headerPrefix = prevTrim;
                break;
              }
            }
          }
          const topKind = braceKinds[braceKinds.length - 1];
          if (FLAT_DISPATCH_BRACE_RE.test(headerPrefix)) {
            if (controlDepth === 0) {
              braceKinds.push("flat_dispatch");
            } else {
              braceKinds.push("control");
              controlDepth++;
              if (controlDepth > maxControlDepth) maxControlDepth = controlDepth;
            }
          } else if (CONTROL_FLOW_BRACE_RE.test(headerPrefix)) {
            braceKinds.push("control");
            controlDepth++;
            if (controlDepth > maxControlDepth) maxControlDepth = controlDepth;
          } else if (topKind === "flat_dispatch" && (/\b(?:case|default)\b/.test(headerPrefix) || headerPrefix.includes("=>"))) {
            braceKinds.push("data");
          } else {
            braceKinds.push("data");
          }
        }
        segStart = j + 1;
      } else if (ch === "}") {
        const popped = braceKinds.pop();
        if (popped === "control") {
          controlDepth = Math.max(0, controlDepth - 1);
        }
        segStart = j + 1;
        if (opened && braceKinds.length === 0) {
          return { endIdx: i, maxNesting: maxControlDepth };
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

function extractPythonClasses(
  maskedLines: string[],
  rawLines: string[],
  functions: FunctionMetric[],
): ClassMetric[] {
  const classes: ClassMetric[] = [];
  const classRe = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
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
    const m = classRe.exec(maskedLines[i]!);
    if (!m) continue;
    const baseIndent = indentOf(m[1]!);
    const name = m[2]!;
    let endIdx = i;
    for (let j = i + 1; j < maskedLines.length; j++) {
      const ml = maskedLines[j]!;
      const rl = rawLines[j]!;
      const trimmedMasked = ml.trim();
      const trimmedRaw = rl.trim();
      if (!trimmedRaw || trimmedRaw.startsWith("#")) continue;
      if (!trimmedMasked) {
        if (indentOf(rl) > baseIndent) endIdx = j;
        continue;
      }
      const ind = indentOf(ml);
      if (ind <= baseIndent && !trimmedMasked.startsWith(")") && !trimmedMasked.startsWith("]") && !trimmedMasked.startsWith("}")) {
        break;
      }
      endIdx = j;
    }
    const startLine = i + 1;
    const endLine = endIdx + 1;
    const inside = functions.filter(f => f.startLine > startLine && f.endLine <= endLine);
    let methodIndent = Infinity;
    for (const f of inside) {
      const ind = indentOf(maskedLines[f.startLine - 1] ?? "");
      if (ind > baseIndent && ind < methodIndent) methodIndent = ind;
    }
    const methods = inside.filter(f => indentOf(maskedLines[f.startLine - 1] ?? "") === methodIndent);
    let maxMethodCC = 1;
    let maxMethodName: string | undefined;
    let totalCC = 0;
    for (const meth of methods) {
      meth.parentClass = name;
      totalCC += meth.cc;
      if (meth.cc >= maxMethodCC) {
        maxMethodCC = meth.cc;
        maxMethodName = meth.name;
      }
    }
    classes.push({
      name,
      startLine,
      endLine,
      lines: endLine - startLine + 1,
      methods,
      maxMethodCC,
      maxMethodName,
      totalCC,
      isTopLevel: baseIndent === 0,
    });
  }
  return classes;
}

function extractBraceLanguageClasses(
  maskedLines: string[],
  lang: "js_ts" | "rust" | "go",
  functions: FunctionMetric[],
): ClassMetric[] {
  if (lang === "go") return [];
  const classes: ClassMetric[] = [];
  const classRe = lang === "rust"
    ? /^(\s*)impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/
    : /^(\s*)(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
  let braceDepth = 0;
  for (let i = 0; i < maskedLines.length; i++) {
    const ln = maskedLines[i]!;
    const depthAtStart = braceDepth;
    const m = classRe.exec(ln);
    if (m?.[2]) {
      const span = findMatchingBraceLine(maskedLines, i);
      if (span && span.endIdx >= i) {
        const startLine = i + 1;
        const endLine = span.endIdx + 1;
        const inside = functions.filter(f => f.startLine > startLine && f.endLine <= endLine);
        const methods = inside.filter(f =>
          !inside.some(other => other !== f && other.startLine < f.startLine && other.endLine >= f.endLine),
        );
        let maxMethodCC = 1;
        let maxMethodName: string | undefined;
        let totalCC = 0;
        for (const meth of methods) {
          meth.parentClass = m[2];
          totalCC += meth.cc;
          if (meth.cc >= maxMethodCC) {
            maxMethodCC = meth.cc;
            maxMethodName = meth.name;
          }
        }
        classes.push({
          name: m[2],
          startLine,
          endLine,
          lines: endLine - startLine + 1,
          methods,
          maxMethodCC,
          maxMethodName,
          totalCC,
          isTopLevel: depthAtStart === 0,
        });
      }
    }
    for (let j = 0; j < ln.length; j++) {
      if (ln[j] === "{") braceDepth++;
      else if (ln[j] === "}") braceDepth = Math.max(0, braceDepth - 1);
    }
  }
  return classes;
}

const DECLARATIVE_KV_ENTRY_RE = /^(?:['"`][^'"`]+['"`]|[A-Za-z_$][A-Za-z0-9_$]*|\[[^\]]+\])\s*:(?!:)/;
const IMPERATIVE_CONTROL_OR_MUTATION_RE =
  /^(?:if|elif|else|for|while|try|except|catch|finally|with|throw|raise|await|const|let|var|break|continue|switch|match|do)\b|(?<![=!<>])=(?![=>])|[+\-*/%&|^]=|\+\+|--/;
const IMPERATIVE_LINE_RE =
  /^(?:if|elif|else|for|while|try|except|catch|finally|with|throw|raise|await|const|let|var|return|yield|break|continue|switch|match|do)\b|(?<![=!<>])=(?![=>])|[+\-*/%&|^]=|\+\+|--|\(/;

function classifyStatementLine(raw: string): { isImperative: boolean; hasControlOrMutation: boolean } {
  const trimmed = raw.trim();
  // Ignore declarative object/dict/struct literal key-value entries (e.g. `category: "lifecycle",` or `kind: (ev) => ({`),
  // while keeping Python type-annotated assignments (`x: int = 0`) and `case`/`default` labels distinct.
  if (
    DECLARATIVE_KV_ENTRY_RE.test(trimmed)
    && !/^(?:case|default)\b/.test(trimmed)
    && !/(?<![=!<>])=(?![=>])/.test(trimmed)
  ) {
    return { isImperative: false, hasControlOrMutation: false };
  }
  // Ignore bare declarative array/literal elements ending with a comma (`"foo",`, `{ a: 1 },`, `["x"],`)
  if (
    trimmed.endsWith(",")
    && !/^(?:if|elif|else|for|while|try|except|catch|finally|with|throw|raise|await|const|let|var|return|yield)\b/.test(trimmed)
    && !/(?<![=!<>])=(?![=>])/.test(trimmed)
  ) {
    return { isImperative: false, hasControlOrMutation: false };
  }
  const hasControlOrMutation = IMPERATIVE_CONTROL_OR_MUTATION_RE.test(trimmed);
  const isImperative = hasControlOrMutation || IMPERATIVE_LINE_RE.test(trimmed);
  return { isImperative, hasControlOrMutation };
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

/** Rolling-hash normalized imperative statement-block clone detector (`>=8` logical lines, `>=3` disjoint spans; ignores declarative object/array literal tables). */
export function detectNormalizedBlockClones(maskedLines: string[], rawLines: string[]): CloneCluster[] {
  const stmtLines: Array<{ lineNum: number; norm: string; isImperative: boolean; hasControlOrMutation: boolean }> = [];
  for (let i = 0; i < maskedLines.length; i++) {
    // Use maskedLines to avoid comments/strings leaking, fallback to rawLines when line had string literals
    const ml = maskedLines[i]!.trim();
    if (!ml) continue;
    const rawLine = rawLines[i] ?? "";
    const norm = normalizeStatementLine(rawLine);
    if (norm) {
      const cls = classifyStatementLine(rawLine);
      stmtLines.push({ lineNum: i + 1, norm, ...cls });
    }
  }
  if (stmtLines.length < CLONE_WINDOW_LINES * 3) return [];

  const buckets = new Map<string, number[]>();
  for (let i = 0; i <= stmtLines.length - CLONE_WINDOW_LINES; i++) {
    const slice = stmtLines.slice(i, i + CLONE_WINDOW_LINES);
    // Skip low-entropy windows (e.g. 8 identical `$I = $N` lines or repeated boilerplate)
    const distinctLines = new Set(slice.map(s => s.norm));
    if (distinctLines.size < 3) continue;
    // Skip declarative object/array literal tables: require mostly imperative statements + real control flow or mutation
    const imperativeCount = slice.filter(s => s.isImperative).length;
    const controlOrMutationCount = slice.filter(s => s.hasControlOrMutation).length;
    if (imperativeCount < 5 || controlOrMutationCount < 2) continue;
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
    : (["main", "cli", "index", "app"].includes(stem.toLowerCase()) ? "core" : "helpers");
  const filename = ["main", "cli", "index"].includes(stem.toLowerCase()) && suffix !== "helpers"
    ? `${suffix}${ext}`
    : `${stem}${sep}${suffix}${ext}`;
  return dir === "." ? filename : join(dir, filename).replace(/\\/g, "/");
}

const ENTRYPOINT_FN_NAMES = new Set([
  "main",
  "run_cli",
  "runcli",
  "cli_main",
  "climain",
  "app_main",
  "appmain",
  "entrypoint",
  "entry_point",
  "start_cli",
  "startcli",
  "execute_cli",
  "executecli",
  "parse_and_run",
]);

function isEntrypointFunctionName(name: string, displayPath: string): boolean {
  const lower = name.trim().toLowerCase();
  if (ENTRYPOINT_FN_NAMES.has(lower)) return true;
  const stem = basename(displayPath, extname(displayPath)).toLowerCase();
  if ((stem === "main" || stem === "cli") && (lower === "run" || lower === "cli")) return true;
  return false;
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
  let namesA = bestA.sort((a, b) => a - b).map(i => uniqueTop[i]!.name);
  let namesB = bestB.sort((a, b) => a - b).map(i => uniqueTop[i]!.name);
  const aHasEntry = namesA.some(n => isEntrypointFunctionName(n, displayPath));
  const bHasEntry = namesB.some(n => isEntrypointFunctionName(n, displayPath));
  // Never suggest extracting `main`, `run_cli`, or entrypoint functions into `*-helpers.*`!
  if (bHasEntry && !aHasEntry) {
    [namesA, namesB] = [namesB, namesA];
  } else if (bHasEntry) {
    const keptEntrypoints = namesB.filter(n => isEntrypointFunctionName(n, displayPath));
    namesB = namesB.filter(n => !isEntrypointFunctionName(n, displayPath));
    namesA = [...namesA, ...keptEntrypoints];
  }
  if (namesB.length < 2) return undefined;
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

const LIFECYCLE_METHOD_NAMES = new Set([
  "__init__", "__post_init__", "__repr__", "__str__", "__eq__", "__hash__", "__len__", "__iter__",
  "__enter__", "__exit__", "constructor", "new", "default",
]);

const GENERIC_METHOD_TOKENS = new Set([
  "get", "set", "has", "is", "do", "run", "make", "build", "handle", "process", "check",
  "helper", "util", "utils", "impl", "internal", "item", "node", "value", "data", "info",
  "from", "into", "with", "for", "and", "the", "all", "one", "try", "add", "update", "create",
]);

export function buildCliEntrypointReassurance(displayPath: string, lang: FileShapeMetrics["language"]): string {
  const normalized = displayPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.includes("/")) return "";
  const base = basename(normalized);
  const ext = extname(base);
  const stem = basename(base, ext) || "pkg";
  if (lang === "python") {
    return `Keeping ${base} as a thin CLI entrypoint importing sibling modules (${stem}/*.py) preserves "python ${base}" 100%`;
  }
  if (lang === "js_ts") {
    return `Keeping ${base} as a thin entrypoint importing sibling modules (${stem}/*${ext}) preserves CLI and caller imports 100%`;
  }
  return `Keeping ${base} as a thin coordinator importing sibling modules preserves callers 100%`;
}

/**
 * Drop nested functions strictly contained inside a higher-or-equal-CC outer function
 * in the same file so top-CC tables spotlight distinct hotspots instead of inner closures.
 */
export function dedupeNestedFunctions<T extends { startLine: number; endLine: number; cc: number; lines: number }>(
  fns: readonly T[],
): T[] {
  const ordered = [...fns].sort(
    (a, b) => b.cc - a.cc || b.lines - a.lines || a.startLine - b.startLine,
  );
  const kept: T[] = [];
  for (const cand of ordered) {
    const contained = kept.some(
      outer => cand.startLine >= outer.startLine && cand.endLine <= outer.endLine,
    );
    if (!contained) kept.push(cand);
  }
  return kept;
}

function normalizeDomainToken(tok: string): string {
  if (tok === "attrs" || tok === "attributes" || tok === "attribute") return "attr";
  if (tok.length > 4 && tok.endsWith("ies")) return `${tok.slice(0, -3)}y`;
  if (tok.length > 4 && tok.endsWith("es") && /(?:sh|ch|x|z|s)es$/.test(tok)) return tok.slice(0, -2);
  if (tok.length > 4 && tok.endsWith("s") && !tok.endsWith("ss") && !tok.endsWith("us") && !tok.endsWith("is")) {
    return tok.slice(0, -1);
  }
  return tok;
}

function tokenizeIdentifier(name: string): string[] {
  return name
    .replace(/^_+/, "")
    .split(/(?=[A-Z])|_/)
    .map(w => w.toLowerCase())
    .filter(w => w.length >= 2);
}

function inferMethodGroupLabel(
  methods: FunctionMetric[],
  exclusiveAttrs: string[],
  usedLabels: Set<string>,
): string {
  const tokenFreq = new Map<string, number>();
  const pairFreq = new Map<string, number>();
  for (const m of methods) {
    const toks = tokenizeIdentifier(m.name);
    const uniqueToks = new Set(toks);
    for (const t of uniqueToks) {
      const weight = GENERIC_METHOD_TOKENS.has(t) ? 0.3 : 1;
      tokenFreq.set(t, (tokenFreq.get(t) ?? 0) + weight);
    }
    if (toks.length >= 2) {
      const pair = `${toks[0]}_${toks[1]}`;
      pairFreq.set(pair, (pairFreq.get(pair) ?? 0) + 1);
    }
  }
  for (const attr of exclusiveAttrs) {
    for (const t of new Set(tokenizeIdentifier(attr))) {
      if (!GENERIC_METHOD_TOKENS.has(t) && t.length >= 3) {
        tokenFreq.set(t, (tokenFreq.get(t) ?? 0) + 0.8);
      }
    }
  }
  const topPair = [...pairFreq.entries()].sort((a, b) => b[1] - a[1])[0];
  let candidate: string | undefined;
  if (topPair && topPair[1] >= Math.max(2, Math.ceil(methods.length * 0.5))) {
    candidate = topPair[0];
  } else {
    const ranked = [...tokenFreq.entries()]
      .filter(([tok]) => tok.length >= 3)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (ranked.length >= 2 && ranked[1]![1] >= Math.max(1.5, ranked[0]![1] * 0.55)) {
      const first = ranked[0]![0];
      const second = ranked[1]![0];
      candidate = !GENERIC_METHOD_TOKENS.has(first) && !GENERIC_METHOD_TOKENS.has(second)
        ? `${first}_${second}`
        : (!GENERIC_METHOD_TOKENS.has(first) ? first : second);
    } else if (ranked.length >= 1) {
      candidate = ranked[0]![0];
    }
  }
  if (!candidate) {
    candidate = methods[0]?.name.replace(/^_+/, "") || "group";
  }
  let finalLabel = candidate;
  let suffix = 2;
  while (usedLabels.has(finalLabel)) {
    finalLabel = `${candidate}_${suffix++}`;
  }
  usedLabels.add(finalLabel);
  return finalLabel;
}

/**
 * Cluster methods inside giant classes (`>=300L`) using `self.<method>` / `this.<method>` calls
 * and non-ubiquitous `self.<attr>` / `this.<attr>` shared-field adjacency.
 */
function detectClassMethodSplitSeam(
  displayPath: string,
  classes: ClassMetric[],
  lang: FileShapeMetrics["language"],
): ClassMethodSplitSeam | undefined {
  const giantClasses = classes
    .filter(c => c.lines >= 300)
    .sort((a, b) => b.lines - a.lines);
  if (giantClasses.length === 0) return undefined;

  const recvPrefix = lang === "js_ts" ? "this" : "(?:self|cls)";
  const callRe = new RegExp(`\\b${recvPrefix}\\.([A-Za-z_$][A-Za-z0-9_$]*)\\s*\\(`, "g");
  const attrRe = new RegExp(`\\b${recvPrefix}\\.([A-Za-z_$][A-Za-z0-9_$]*)\\b(?!\\s*\\()`, "g");

  for (const cls of giantClasses) {
    const seen = new Set<string>();
    const clusterable: FunctionMetric[] = [];
    for (const meth of cls.methods) {
      if (LIFECYCLE_METHOD_NAMES.has(meth.name) || seen.has(meth.name)) continue;
      seen.add(meth.name);
      clusterable.push(meth);
    }
    const n = clusterable.length;
    if (n < 4 || n > 120) continue;

    const idxByName = new Map<string, number>();
    for (let i = 0; i < n; i++) idxByName.set(clusterable[i]!.name, i);

    const adj: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
    const attrsByMethod: Set<string>[] = Array.from({ length: n }, () => new Set<string>());
    const attrDocFreq = new Map<string, number>();

    for (let i = 0; i < n; i++) {
      const body = clusterable[i]!.bodyText;
      callRe.lastIndex = 0;
      let cm: RegExpExecArray | null;
      while ((cm = callRe.exec(body)) !== null) {
        const target = idxByName.get(cm[1]!);
        if (target !== undefined && target !== i) {
          adj[i]!.add(target);
          adj[target]!.add(i);
        }
      }
      attrRe.lastIndex = 0;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(body)) !== null) {
        const attr = am[1]!;
        if (idxByName.has(attr) || CONTROL_FLOW_KEYWORDS.has(attr)) continue;
        attrsByMethod[i]!.add(attr);
      }
      for (const attr of attrsByMethod[i]!) {
        attrDocFreq.set(attr, (attrDocFreq.get(attr) ?? 0) + 1);
      }
    }

    // Filter out ubiquitous hub attributes (>60% of methods) so shared config/errors don't glue subsystems into one clique.
    const maxAttrDf = Math.max(2, Math.floor(n * 0.6));
    const cohesiveAttrs = new Set<string>();
    for (const [attr, df] of attrDocFreq.entries()) {
      if (df >= 2 && df <= maxAttrDf) cohesiveAttrs.add(attr);
    }

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        for (const attr of attrsByMethod[i]!) {
          if (cohesiveAttrs.has(attr) && attrsByMethod[j]!.has(attr)) {
            adj[i]!.add(j);
            adj[j]!.add(i);
            break;
          }
        }
      }
    }

    // Step 1: Connected components (can cleanly reveal 2 or 3 disjoint subsystems!)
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

    let groupsIdx: number[][] | undefined;
    let bestCut = Infinity;

    const nonTrivialComps = components
      .filter(c => c.length >= 2)
      .sort((a, b) => b.length - a.length);
    if (nonTrivialComps.length >= 2) {
      groupsIdx = nonTrivialComps.slice(0, 3);
      bestCut = 0;
    } else if (components.length >= 2) {
      const sortedComps = [...components].sort((a, b) => b.length - a.length);
      const sideA: number[] = [];
      const sideB: number[] = [];
      for (const comp of sortedComps) {
        if (sideA.length <= sideB.length) sideA.push(...comp);
        else sideB.push(...comp);
      }
      if (sideA.length >= 2 && sideB.length >= 2) {
        groupsIdx = [sideA, sideB];
        bestCut = 0;
      }
    }

    // Step 2: Balanced 2-way min-cut when components have sparse cross-calls
    if (!groupsIdx) {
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
      let bestA: number[] | undefined;
      let bestB: number[] | undefined;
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
      const maxAllowedCut = Math.max(3, Math.floor(n * 0.2));
      if (bestA && bestB && bestCut <= maxAllowedCut && bestA.length >= 2 && bestB.length >= 2) {
        groupsIdx = [bestA, bestB];
      }
    }

    // Step 3: When mutual helper calls exceed 0.2n, cluster by method verb/noun prefix + non-ubiquitous fields
    if (!groupsIdx) {
      const methodDomainTokens: Set<string>[] = [];
      const methodLeadToken: (string | undefined)[] = [];
      const keyMembers = new Map<string, number[]>();
      for (let i = 0; i < n; i++) {
        const rawToks = tokenizeIdentifier(clusterable[i]!.name);
        const domainSet = new Set<string>();
        let lead: string | undefined;
        for (const t of rawToks) {
          if (t.length < 3 || GENERIC_METHOD_TOKENS.has(t)) continue;
          const norm = normalizeDomainToken(t);
          if (!lead) lead = norm;
          domainSet.add(norm);
        }
        methodLeadToken.push(lead);
        methodDomainTokens.push(domainSet);
        const keysForMethod = new Set<string>();
        for (const tok of domainSet) keysForMethod.add(`tok:${tok}`);
        for (const attr of attrsByMethod[i]!) {
          if (cohesiveAttrs.has(attr)) keysForMethod.add(`attr:${attr}`);
        }
        for (const key of keysForMethod) {
          let arr = keyMembers.get(key);
          if (!arr) { arr = []; keyMembers.set(key, arr); }
          arr.push(i);
        }
      }

      const maxKeyDf = Math.max(2, Math.floor(n * 0.6));
      const candidateKeys = [...keyMembers.entries()]
        .filter(([, members]) => members.length >= 2 && members.length <= maxKeyDf);

      const pairSim = (i: number, j: number): number => {
        let score = 0;
        if (methodLeadToken[i] && methodLeadToken[i] === methodLeadToken[j]) score += 2.5;
        let sharedToks = 0;
        for (const tok of methodDomainTokens[i]!) {
          if (methodDomainTokens[j]!.has(tok)) sharedToks++;
        }
        score += Math.min(3, sharedToks * 1.5);
        for (const attr of attrsByMethod[i]!) {
          if (cohesiveAttrs.has(attr) && attrsByMethod[j]!.has(attr)) {
            score += 2.5;
            break;
          }
        }
        if (adj[i]!.has(j)) score += 0.5;
        return score;
      };

      const assigned = new Array<boolean>(n).fill(false);
      const selectedClusters: number[][] = [];
      for (let round = 0; round < 3; round++) {
        let bestKey: { members: number[]; weight: number } | undefined;
        for (const [key, members] of candidateKeys) {
          const free = members.filter(idx => !assigned[idx]);
          if (free.length < 2) continue;
          const freeLines = free.reduce((acc, idx) => acc + clusterable[idx]!.lines, 0);
          const attrBonus = key.startsWith("attr:") ? 1.15 : 1.0;
          const weight = freeLines * attrBonus + free.length * 12;
          if (!bestKey || weight > bestKey.weight) {
            bestKey = { members: free, weight };
          }
        }
        if (!bestKey) break;
        for (const idx of bestKey.members) assigned[idx] = true;
        selectedClusters.push([...bestKey.members]);
      }

      if (selectedClusters.length >= 2) {
        // Fold remaining unassigned methods into their highest-affinity cluster when affinity > 0
        for (let i = 0; i < n; i++) {
          if (assigned[i]) continue;
          let bestCluster = -1;
          let bestAvg = 0;
          for (let c = 0; c < selectedClusters.length; c++) {
            const members = selectedClusters[c]!;
            let sum = 0;
            for (const m of members) sum += pairSim(i, m);
            const avg = sum / members.length;
            if (avg > bestAvg) {
              bestAvg = avg;
              bestCluster = c;
            }
          }
          if (bestCluster >= 0 && bestAvg > 0) {
            selectedClusters[bestCluster]!.push(i);
            assigned[i] = true;
          }
        }

        const clusterOf = new Map<number, number>();
        for (let c = 0; c < selectedClusters.length; c++) {
          for (const idx of selectedClusters[c]!) clusterOf.set(idx, c);
        }
        let crossEdges = 0;
        for (let u = 0; u < n; u++) {
          const cu = clusterOf.get(u);
          if (cu === undefined) continue;
          for (const v of adj[u]!) {
            if (v <= u) continue;
            const cv = clusterOf.get(v);
            if (cv !== undefined && cv !== cu) crossEdges++;
          }
        }
        groupsIdx = selectedClusters;
        bestCut = crossEdges;
      }
    }

    if (!groupsIdx || groupsIdx.length < 2) continue;

    const usedLabels = new Set<string>();
    const groups: ClassMethodGroup[] = groupsIdx.map(indices => {
      const sortedIdx = [...indices].sort((a, b) => a - b);
      const methods = sortedIdx.map(i => clusterable[i]!);
      const groupAttrCounts = new Map<string, number>();
      for (const i of sortedIdx) {
        for (const a of attrsByMethod[i]!) {
          if (cohesiveAttrs.has(a)) groupAttrCounts.set(a, (groupAttrCounts.get(a) ?? 0) + 1);
        }
      }
      const sharedAttrs = [...groupAttrCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([a]) => a);
      const label = inferMethodGroupLabel(methods, sharedAttrs, usedLabels);
      const lines = methods.reduce((acc, m) => acc + m.lines, 0);
      return {
        label,
        methods: methods.map(m => m.name),
        lines,
        sharedAttrs,
      };
    });

    return {
      className: cls.name,
      classLines: cls.lines,
      methodCount: cls.methods.length,
      groups,
      crossEdges: bestCut,
      cliReassurance: buildCliEntrypointReassurance(displayPath, lang),
    };
  }
  return undefined;
}

/** Compute fast (`<12ms`) structural metrics for a source file. */
export function analyzeFileShape(filePath: string, text: string, displayPath = filePath): FileShapeMetrics {
  const lang = detectShapeLanguage(filePath);
  const rawLines = text.split(/\r?\n/);
  const totalLines = rawLines.length;
  if (lang === "other" || totalLines === 0) {
    return {
      language: lang,
      totalLines,
      functions: [],
      classes: [],
      maxFnLoc: 0,
      maxClassLoc: 0,
      maxCC: 0,
      clones: [],
      totalCloneSpans: 0,
    };
  }

  const maskedText = maskSourceByLang(filePath, text, lang);
  const maskedLines = maskedText.split("\n");
  const functions = lang === "python"
    ? extractPythonFunctions(maskedLines, rawLines)
    : extractBraceLanguageFunctions(maskedLines, lang);
  const classes = lang === "python"
    ? extractPythonClasses(maskedLines, rawLines, functions)
    : extractBraceLanguageClasses(maskedLines, lang, functions);

  let maxFnLoc = 0;
  let maxFnName: string | undefined;
  let maxCC = 0;
  let maxCCName: string | undefined;
  for (const fn of functions) {
    if (fn.lines > maxFnLoc) { maxFnLoc = fn.lines; maxFnName = fn.name; }
    if (fn.cc > maxCC) { maxCC = fn.cc; maxCCName = fn.name; }
  }
  let maxClassLoc = 0;
  let maxClassName: string | undefined;
  for (const cls of classes) {
    if (cls.lines > maxClassLoc) { maxClassLoc = cls.lines; maxClassName = cls.name; }
  }

  const clones = detectNormalizedBlockClones(maskedLines, rawLines);
  const totalCloneSpans = clones.reduce((acc, c) => acc + c.count, 0);
  const splitSeam = totalLines >= 350
    ? detectNaturalSplitSeam(displayPath, maskedText, functions, lang)
    : undefined;
  const classSplitSeam = maxClassLoc >= 300
    ? detectClassMethodSplitSeam(displayPath, classes, lang)
    : undefined;

  return {
    language: lang,
    totalLines,
    functions,
    classes,
    maxFnLoc,
    maxFnName,
    maxClassLoc,
    maxClassName,
    maxCC,
    maxCCName,
    clones,
    totalCloneSpans,
    splitSeam,
    classSplitSeam,
  };
}

interface SessionShapeOrigin {
  createdInSession: boolean;
  initialLines: number;
}

const MAX_SHAPE_SESSION_ORIGINS = 512;
const SHAPE_WRITE_MIN_LINES = 350;
const SHAPE_SESSION_GROWTH_MIN_LINES = 120;
const SHAPE_DEEP_NESTING_MIN_DEPTH = 4;
const SHAPE_DEEP_NESTING_MIN_DELTA_LINES = 40;
const sessionShapeOrigins = new Map<string, SessionShapeOrigin>();

export function resetShapeSessionTracking(sessionId?: string): void {
  if (!sessionId) {
    sessionShapeOrigins.clear();
    return;
  }
  const prefix = `${String(sessionId)}\0`;
  for (const key of [...sessionShapeOrigins.keys()]) {
    if (key.startsWith(prefix)) sessionShapeOrigins.delete(key);
  }
}

function recordOrGetSessionOrigin(
  sessionId: string | undefined,
  filePath: string,
  mode: "edit" | "write",
  beforeLines: number,
): SessionShapeOrigin {
  let canonPath = resolve(filePath);
  try {
    if (existsSync(canonPath)) canonPath = realpathSync(canonPath);
  } catch {}
  const key = `${String(sessionId || "default")}\0${canonPath}`;
  const existing = sessionShapeOrigins.get(key);
  if (existing) return existing;
  if (sessionShapeOrigins.size >= MAX_SHAPE_SESSION_ORIGINS) {
    const oldest = sessionShapeOrigins.keys().next().value;
    if (oldest !== undefined) sessionShapeOrigins.delete(oldest);
  }
  const createdInSession = mode === "write" && beforeLines === 0;
  const origin: SessionShapeOrigin = {
    createdInSession,
    initialLines: createdInSession ? 0 : beforeLines,
  };
  sessionShapeOrigins.set(key, origin);
  return origin;
}

/**
 * In-trajectory `[shape]` Proprioception for `edit` & `write` (`>=350L`).
 * Strict Silence Invariant: fires ONLY when a session-created (`>=350L`) or `+120L` session-grown
 * file develops deep nesting (`maxNesting >= 4` with `Δlines >= +40`) or `>=3` imperative
 * statement-block clones. Stays silent on untouched brownfield files, small bugfixes, flat
 * exhaustive `switch`/`match` dispatch, declarative tables, or complexity-reducing edits.
 */
export function checkShapeProprioceptionNote(params: {
  filePath: string;
  display: string;
  beforeText: string;
  afterText: string;
  mode: "edit" | "write";
  sessionId?: string;
}): string | undefined {
  const { filePath, display, beforeText, afterText, mode, sessionId } = params;
  if (!afterText || beforeText === afterText) return undefined;
  const ext = extname(filePath).toLowerCase();
  if (!SUPPORTED_SHAPE_EXTS.has(ext) || isTestLikePath(filePath)) return undefined;

  const afterLines = afterText.split(/\r?\n/).length;
  const beforeLines = beforeText ? beforeText.split(/\r?\n/).length : 0;
  const origin = recordOrGetSessionOrigin(sessionId, filePath, mode, beforeLines);
  const sessionAddedLines = Math.max(0, afterLines - origin.initialLines);
  const isSessionCreated = origin.createdInSession || (mode === "write" && beforeLines === 0);
  const isSessionGrown = sessionAddedLines >= SHAPE_SESSION_GROWTH_MIN_LINES;

  // Restore write minimum floor to >=350L; never fire on untouched brownfield files without >=120L session growth.
  if (mode === "write" && afterLines < SHAPE_WRITE_MIN_LINES) return undefined;
  if (!isSessionCreated && !isSessionGrown) return undefined;

  const after = analyzeFileShape(filePath, afterText, display);
  const before = beforeText ? analyzeFileShape(filePath, beforeText, display) : undefined;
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

  // 1. Deep control-flow nesting (`maxNesting >= 4` with `Δlines >= +40`)
  if (before) {
    const beforeByName = new Map<string, FunctionMetric>();
    for (const f of before.functions) {
      const key = f.parentClass ? `${f.parentClass}.${f.name}` : f.name;
      const prev = beforeByName.get(key);
      if (!prev || f.lines > prev.lines) beforeByName.set(key, f);
    }
    const deepGrown: FunctionMetric[] = [];
    for (const fn of after.functions) {
      if (fn.maxNesting < SHAPE_DEEP_NESTING_MIN_DEPTH) continue;
      const key = fn.parentClass ? `${fn.parentClass}.${fn.name}` : fn.name;
      const prev = beforeByName.get(key);
      const dLines = fn.lines - (prev?.lines ?? 0);
      if (
        dLines >= SHAPE_DEEP_NESTING_MIN_DELTA_LINES
        || (addedLines >= SHAPE_DEEP_NESTING_MIN_DELTA_LINES && fn.lines >= SHAPE_DEEP_NESTING_MIN_DELTA_LINES && (dLines > 0 || fn.maxNesting > (prev?.maxNesting ?? 0)))
      ) {
        deepGrown.push(fn);
      }
    }
    if (deepGrown.length > 0) {
      deepGrown.sort((a, b) => b.maxNesting - a.maxNesting || b.lines - a.lines);
      const top = deepGrown[0]!;
      const label = top.parentClass ? `${top.parentClass}.${top.name}` : top.name;
      findings.push(`deep nesting: ${label} (${top.lines}L, depth=${top.maxNesting})`);
    }
  } else {
    const deepFns = after.functions
      .filter(f => f.maxNesting >= SHAPE_DEEP_NESTING_MIN_DEPTH && f.lines >= SHAPE_DEEP_NESTING_MIN_DELTA_LINES)
      .sort((a, b) => b.maxNesting - a.maxNesting || b.lines - a.lines);
    if (deepFns.length > 0) {
      const top = deepFns[0]!;
      const label = top.parentClass ? `${top.parentClass}.${top.name}` : top.name;
      findings.push(`deep nesting: ${label} (${top.lines}L, depth=${top.maxNesting})`);
    }
  }

  // 2. Normalized imperative statement-block clones (`>=3` duplicated >=8-line imperative blocks)
  const beforeCloneCount = before?.totalCloneSpans ?? 0;
  const cloneGrew = after.totalCloneSpans > beforeCloneCount;
  if (after.clones.length > 0 && ((mode === "write" && beforeLines === 0) || cloneGrew)) {
    const c = after.clones[0]!;
    const spansText = c.spans.slice(0, 4).map(s => `L${s.startLine}..L${s.endLine}`).join(", ");
    const more = c.spans.length > 4 ? ` (+${c.spans.length - 4})` : "";
    findings.push(`${c.count} duplicated >=8L blocks (${spansText}${more})`);
  }

  // Fire ONLY when deep nesting or imperative statement-block clones actually triggered!
  if (findings.length === 0) return undefined;

  // 3. Attach split-seam guidance only when (1) or (2) already fired on a >=350L file
  let emittedCliReassurance = false;
  if (afterLines >= SHAPE_WRITE_MIN_LINES && after.classSplitSeam) {
    const cs = after.classSplitSeam;
    const groupSummary = cs.groups
      .map(g => `${g.label} (${g.methods.length}m, ${g.lines}L: [${g.methods.slice(0, 4).join(", ")}${g.methods.length > 4 ? `, +${g.methods.length - 4}` : ""}])`)
      .join(" vs ");
    const cliSuffix = cs.cliReassurance ? ` — ${cs.cliReassurance}` : "";
    findings.push(
      `class ${cs.className} (${cs.classLines}L, ${cs.methodCount} methods) split seams (${cs.crossEdges} cross-edge${cs.crossEdges === 1 ? "" : "s"}): ${groupSummary}${cliSuffix}`,
    );
    if (cs.cliReassurance) emittedCliReassurance = true;
  } else if (afterLines >= SHAPE_WRITE_MIN_LINES && after.splitSeam) {
    const s = after.splitSeam;
    const fmtCluster = (names: string[]) =>
      names.length > 5 ? `[${names.slice(0, 5).join(", ")}, +${names.length - 5}]` : `[${names.join(", ")}]`;
    const cliReassurance = !emittedCliReassurance && after.language === "python"
      ? buildCliEntrypointReassurance(display, after.language)
      : "";
    const cliNote = cliReassurance ? ` — ${cliReassurance}` : "";
    findings.push(
      `split seam (${s.crossEdges} cross-edge${s.crossEdges === 1 ? "" : "s"}): cluster A: ${fmtCluster(s.clusterA)} · cluster B: ${fmtCluster(s.clusterB)} -> ${s.extractCommand}${cliNote}`,
    );
  }

  return `[shape] ${display} (${afterLines}L): ${findings.join(" | ")}`;
}

export interface ShapeHealthDiffOptions {
  /** Per-file 1-based inclusive edited line spans in the new/working-tree file. */
  modifiedLineRangesByFile?: Map<string, Array<{ start: number; end: number }>>;
  /** Per-file baseline text prior to the diff, used to confirm growth vs pre-existing untouched symbols. */
  beforeTextByFile?: Map<string, string>;
  /** Newly created or untracked files where every symbol is newly introduced. */
  newFiles?: Set<string>;
}

function spanOverlapsAny(start: number, end: number, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
  for (const r of ranges) {
    if (start <= r.end && end >= r.start) return true;
  }
  return false;
}

/**
 * 1-line structural health summary for `diff({ view: "summary" })` across changed production code files.
 * When `options` supplies edited line ranges / baseline text, strictly measures ONLY functions/classes
 * whose span overlapped edited lines AND grew (never firing alarms on pre-existing untouched legacy functions).
 */
export function summarizeChangedFilesShapeHealth(
  root: string,
  changedPaths: string[],
  options?: ShapeHealthDiffOptions,
): string | undefined {
  const prodCode = changedPaths
    .filter(p => SUPPORTED_SHAPE_EXTS.has(extname(p).toLowerCase()) && !isTestLikePath(p))
    .slice(0, 20);
  if (prodCode.length === 0) return undefined;

  const scopedToModified = Boolean(options?.modifiedLineRangesByFile || options?.beforeTextByFile || options?.newFiles);

  let maxFnLoc = 0;
  let maxFnLabel = "";
  let maxCC = 0;
  let maxCCLabel = "";
  let totalClones = 0;
  let measuredUnits = 0;

  for (const rel of prodCode) {
    const abs = join(root, rel);
    try {
      if (!existsSync(abs)) continue;
      const st = statSync(abs);
      if (!st.isFile() || st.size > 300 * 1024) continue;
      const text = readFileSync(abs, "utf8");
      const m = analyzeFileShape(abs, text, rel);

      if (!scopedToModified || options?.newFiles?.has(rel)) {
        if (m.functions.length > 0 || m.totalCloneSpans > 0) measuredUnits++;
        if (m.maxFnLoc > maxFnLoc) {
          maxFnLoc = m.maxFnLoc;
          maxFnLabel = m.maxFnName ? `${basename(rel)}::${m.maxFnName}` : basename(rel);
        }
        if (m.maxCC > maxCC) {
          maxCC = m.maxCC;
          maxCCLabel = m.maxCCName ? `${basename(rel)}::${m.maxCCName}` : basename(rel);
        }
        totalClones += m.totalCloneSpans;
        continue;
      }

      const ranges = options?.modifiedLineRangesByFile?.get(rel) ?? [];
      if (ranges.length === 0) continue;

      const beforeText = options?.beforeTextByFile?.get(rel);
      const before = typeof beforeText === "string" && beforeText.length > 0
        ? analyzeFileShape(abs, beforeText, rel)
        : undefined;
      const beforeByKey = new Map<string, FunctionMetric[]>();
      if (before) {
        for (const bf of before.functions) {
          const key = bf.parentClass ? `${bf.parentClass}.${bf.name}` : bf.name;
          let list = beforeByKey.get(key);
          if (!list) { list = []; beforeByKey.set(key, list); }
          list.push(bf);
        }
      }

      for (const fn of m.functions) {
        if (!spanOverlapsAny(fn.startLine, fn.endLine, ranges)) continue;
        const key = fn.parentClass ? `${fn.parentClass}.${fn.name}` : fn.name;
        const prevList = beforeByKey.get(key);
        let prev: FunctionMetric | undefined;
        if (prevList && prevList.length > 0) {
          prev = prevList.reduce((best, cur) =>
            Math.abs(cur.startLine - fn.startLine) < Math.abs(best.startLine - fn.startLine) ? cur : best,
          );
        }
        const grew = !prev || fn.lines > prev.lines || fn.cc > prev.cc;
        if (!grew) continue;
        measuredUnits++;
        const displaySym = fn.parentClass ? `${basename(rel)}::${fn.parentClass}.${fn.name}` : `${basename(rel)}::${fn.name}`;
        if (fn.lines > maxFnLoc) {
          maxFnLoc = fn.lines;
          maxFnLabel = displaySym;
        }
        if (fn.cc > maxCC) {
          maxCC = fn.cc;
          maxCCLabel = displaySym;
        }
      }

      // Count only clone clusters overlapping edited lines when clone count actually grew
      const beforeClones = before?.totalCloneSpans ?? 0;
      if (m.totalCloneSpans > beforeClones) {
        let touchedCloneSpans = 0;
        for (const c of m.clones) {
          if (c.spans.some(s => spanOverlapsAny(s.startLine, s.endLine, ranges))) {
            touchedCloneSpans += c.count;
          }
        }
        if (touchedCloneSpans > 0) {
          totalClones += touchedCloneSpans;
          measuredUnits++;
        }
      }
    } catch {}
  }

  if (measuredUnits === 0) return undefined;
  const hot = maxFnLoc >= 80 || maxCC >= 16 || totalClones >= 3;
  const locTag = maxFnLabel ? `${maxFnLoc}L (${maxFnLabel})` : `${maxFnLoc}L`;
  const ccTag = maxCCLabel ? `${maxCC} (${maxCCLabel})` : `${maxCC}`;
  return `Shape health: ${hot ? "⚠ " : ""}max fn ${locTag} · max CC ${ccTag} · ${totalClones} clone${totalClones === 1 ? "" : "s"}`;
}
