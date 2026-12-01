// Deterministic anti-slop test auditors exposed via __jeito_rt (`verify.testAudit` & `verify.failBeforeFix`).

import { execFile, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type TestSlopKind =
  | "uncalled_assertion"
  | "assertion_in_catch_without_guard"
  | "zero_assertion_test"
  | "skipped_or_focused_leftover"
  | "mock_wiring_dominance"
  | "source_scraping_or_eval_sut";

export interface TestSlopFinding {
  path: string;
  line: number;
  kind: TestSlopKind;
  message: string;
}

export interface TestAuditResult {
  ok: boolean;
  clean: boolean;
  filesChecked: number;
  findings: TestSlopFinding[];
  summary: string;
  error?: string;
}

export interface FailBeforeFixOptions {
  testCmd: string;
  testPaths?: string | string[];
  prodPaths?: string | string[];
  timeoutMs?: number;
}

export interface FailBeforeFixResult {
  ok: boolean;
  failedOnHead: boolean;
  headExitCode: number | null;
  headOutputSnippet: string;
  verdict: "PROVEN_BUG_CATCHING" | "TAUTOLOGICAL_PASSED_ON_UNPATCHED_HEAD" | "TIMED_OUT" | "ERROR";
  testPaths?: string[];
  error?: string;
}

export function isTestFilePath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  const base = norm.includes("/") ? norm.slice(norm.lastIndexOf("/") + 1) : norm;
  return (
    /\.(?:test|spec)\.[^/]+$/i.test(base)
    || /^test_[^/]+\.py$/i.test(base)
    || /(?:_test\.(?:go|rs|py)|_spec\.rb)$/i.test(base)
  );
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

/** Replace comment and string interiors with spaces while keeping newlines 1:1 for exact line mapping. */
function stripCommentsAndStrings(source: string, isPython = false): string {
  const out: string[] = [];
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    // Python # line comments
    if (isPython && ch === "#") {
      while (i < n && source[i] !== "\n") { out.push(" "); i++; }
      continue;
    }
    // JS/TS/Go/Rust // line comments
    if (!isPython && ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") { out.push(" "); i++; }
      continue;
    }
    // /* ... */ block comments
    if (!isPython && ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(source[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    // Python triple-quoted strings
    if (isPython && (ch === "\"" || ch === "'") && source[i + 1] === ch && source[i + 2] === ch) {
      const q = ch;
      out.push(q, " ", " ");
      i += 3;
      while (i < n) {
        if (source[i] === "\\" && i + 1 < n) {
          out.push(" ", source[i + 1] === "\n" ? "\n" : " ");
          i += 2;
          continue;
        }
        if (source[i] === q && source[i + 1] === q && source[i + 2] === q) {
          out.push(" ", " ", q);
          i += 3;
          break;
        }
        out.push(source[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    // Single, double, or backtick strings
    if (ch === "'" || ch === "\"" || (!isPython && ch === "`")) {
      const quote = ch;
      out.push(quote);
      i++;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < n) {
          out.push(" ", source[i + 1] === "\n" ? "\n" : " ");
          i += 2;
          continue;
        }
        if (c === quote) {
          out.push(quote);
          i++;
          break;
        }
        out.push(c === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}
/** Strip comments while preserving string/template literals and 1:1 newlines for path analysis. */
function stripCommentsKeepStrings(source: string, isPython = false): string {
  const out: string[] = [];
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (isPython && ch === "#") {
      while (i < n && source[i] !== "\n") { out.push(" "); i++; }
      continue;
    }
    if (!isPython && ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") { out.push(" "); i++; }
      continue;
    }
    if (!isPython && ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(source[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    if (isPython && (ch === "\"" || ch === "'") && source[i + 1] === ch && source[i + 2] === ch) {
      const q = ch;
      out.push(q, q, q);
      i += 3;
      while (i < n) {
        if (source[i] === "\\" && i + 1 < n) {
          out.push(source[i]!, source[i + 1]!);
          i += 2;
          continue;
        }
        if (source[i] === q && source[i + 1] === q && source[i + 2] === q) {
          out.push(q, q, q);
          i += 3;
          break;
        }
        out.push(source[i]!);
        i++;
      }
      continue;
    }
    if (ch === "'" || ch === "\"" || (!isPython && ch === "`")) {
      const quote = ch;
      out.push(quote);
      i++;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < n) {
          out.push(c, source[i + 1]!);
          i += 2;
          continue;
        }
        out.push(c);
        i++;
        if (c === quote) break;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

/**
 * Strip comments and plain string literals while preserving `${...}` template expressions
 * and 1:1 character offsets/newlines so dataflow like `` new Function(`${jsSnippet}\nreturn fn;`) `` stays visible.
 */
function stripCommentsAndPlainStringsKeepTemplateExprs(source: string, isPython = false): string {
  if (isPython) return stripCommentsAndStrings(source, true);
  const out: string[] = [];
  const n = source.length;
  let i = 0;

  const scanSegment = (stopOnCloseBrace: boolean): void => {
    let braceDepth = 0;
    while (i < n) {
      const ch = source[i]!;
      const next = source[i + 1];
      if (stopOnCloseBrace) {
        if (ch === "{") {
          braceDepth++;
          out.push(ch);
          i++;
          continue;
        }
        if (ch === "}") {
          out.push(ch);
          i++;
          if (braceDepth === 0) return;
          braceDepth--;
          continue;
        }
      }
      if (ch === "/" && next === "/") {
        while (i < n && source[i] !== "\n") { out.push(" "); i++; }
        continue;
      }
      if (ch === "/" && next === "*") {
        out.push(" ", " ");
        i += 2;
        while (i < n) {
          if (source[i] === "*" && source[i + 1] === "/") {
            out.push(" ", " ");
            i += 2;
            break;
          }
          out.push(source[i] === "\n" ? "\n" : " ");
          i++;
        }
        continue;
      }
      if (ch === "'" || ch === "\"") {
        const quote = ch;
        out.push(quote);
        i++;
        while (i < n) {
          const c = source[i]!;
          if (c === "\\" && i + 1 < n) {
            out.push(" ", source[i + 1] === "\n" ? "\n" : " ");
            i += 2;
            continue;
          }
          if (c === quote) {
            out.push(quote);
            i++;
            break;
          }
          out.push(c === "\n" ? "\n" : " ");
          i++;
        }
        continue;
      }
      if (ch === "`") {
        out.push("`");
        i++;
        while (i < n) {
          const c = source[i]!;
          if (c === "\\" && i + 1 < n) {
            out.push(" ", source[i + 1] === "\n" ? "\n" : " ");
            i += 2;
            continue;
          }
          if (c === "`") {
            out.push("`");
            i++;
            break;
          }
          if (c === "$" && source[i + 1] === "{") {
            out.push("$", "{");
            i += 2;
            scanSegment(true);
            continue;
          }
          out.push(c === "\n" ? "\n" : " ");
          i++;
        }
        continue;
      }
      out.push(ch);
      i++;
    }
  };

  scanSegment(false);
  return out.join("");
}

function findMatchingDelimRespectingStrings(code: string, openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  const n = code.length;
  for (let i = openIdx; i < n; i++) {
    const ch = code[i]!;
    if (ch === "'" || ch === "\"" || ch === "`") {
      const q = ch;
      i++;
      while (i < n) {
        if (code[i] === "\\" && i + 1 < n) { i += 2; continue; }
        if (code[i] === q) break;
        i++;
      }
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelArgs(argsText: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  const n = argsText.length;
  for (let i = 0; i < n; i++) {
    const ch = argsText[i]!;
    if (ch === "'" || ch === "\"" || ch === "`") {
      const q = ch;
      i++;
      while (i < n) {
        if (argsText[i] === "\\" && i + 1 < n) { i += 2; continue; }
        if (argsText[i] === q) break;
        i++;
      }
      continue;
    }
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(argsText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argsText.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function extractStatementRhs(code: string, startIdx: number): string {
  let depth = 0;
  const n = code.length;
  let i = startIdx;
  while (i < n && (code[i] === " " || code[i] === "\t")) i++;
  const begin = i;
  for (; i < n; i++) {
    const ch = code[i]!;
    if (ch === "'" || ch === "\"" || ch === "`") {
      const q = ch;
      i++;
      while (i < n) {
        if (code[i] === "\\" && i + 1 < n) { i += 2; continue; }
        if (code[i] === q) break;
        i++;
      }
      continue;
    }
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && ch === ";") {
      break;
    } else if (depth === 0 && ch === "\n") {
      const soFar = code.slice(begin, i).trimEnd();
      if (soFar.length > 0 && !/[,(+\-?.:|&]$/.test(soFar)) break;
    }
  }
  return code.slice(begin, i).trim();
}

function findEnclosingBlockEnd(code: string, pos: number): number {
  let depth = 0;
  let openBrace = -1;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = code[i]!;
    if (ch === "}") depth++;
    else if (ch === "{") {
      if (depth === 0) { openBrace = i; break; }
      depth--;
    }
  }
  if (openBrace < 0) return code.length;
  const end = findMatchingDelim(code, openBrace, "{", "}");
  return end >= 0 ? end : code.length;
}

function exprReferencesIdent(expr: string, ident: string): boolean {
  const re = new RegExp(`(?:^|[^A-Za-z0-9_$.])${ident}(?![A-Za-z0-9_$])`);
  return re.test(expr);
}

const PROD_SOURCE_EXT_RE = /\.(?:tsx?|jsx?|mjs|cjs|go|rs|py)\b/i;
const TEMP_OR_FIXTURE_DIR_RE = /\b(?:tmp|temp|tmpdir|tempdir|tmproot|tmpbase|mkdtemp(?:Sync)?|cwd|root|work|workdir|worktree|fixture|fixtures|fixturedir|dir|sandbox|sandboxdir|repo|repodir)\b/i;
const EXPLICIT_PARENT_PROD_TREE_RE = /(?:["'`][^"'`]*\.\.[\\/]+(?:src|frontend[\\/]src|backend[\\/]src|packages[\\/][^"'`]+[\\/]src|extensions[\\/][^"'`]+[\\/]src|lib|app|components)\b|["'`][^"'`]*(?:frontend|backend)[\\/]src[\\/]|["'`]\.\.["'`]\s*,\s*["'`](?:src|frontend|backend|lib|app|components)["'`])/i;
const NON_TAINT_STRING_QUERY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*\s*\.\s*(?:indexOf|lastIndexOf|includes|startsWith|endsWith|search|length|charCodeAt|codePointAt)\b/;
const PATH_HELPER_STOPWORDS = new Set([
  "resolve", "join", "dirname", "basename", "extname", "relative", "normalize",
  "fileURLToPath", "pathToFileURL", "URL", "new", "import", "meta", "url",
  "path", "fs", "promises", "process", "await", "return", "const", "let", "var",
  "true", "false", "null", "undefined", "utf8",
]);

function detectSourceScrapingOrEvalSut(
  relPath: string,
  source: string,
  stripped: string,
  lineStarts: number[],
  totalAssertions: number,
  isPython: boolean,
): TestSlopFinding | undefined {
  if (isPython) return undefined;
  const noComments = stripCommentsKeepStrings(source, false);
  const dataflow = stripCommentsAndPlainStringsKeepTemplateExprs(source, false);
  const fileWritesDynamicFixtures = /\b(?:writeFile(?:Sync)?|mkdtemp(?:Sync)?)\s*\(/.test(stripped);

  // 1. Collect variable declarations with their comment-stripped RHS and block scope.
  interface VarDecl {
    name: string;
    rhsNoComments: string;
    rhsDataflow: string;
    declPos: number;
    scopeEnd: number;
  }
  const varDecls: VarDecl[] = [];
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=\n;]+)?=(?!=|>)/g;
  let dm: RegExpExecArray | null;
  while ((dm = declRe.exec(noComments)) !== null) {
    const name = dm[1]!;
    const rhsStart = dm.index + dm[0].length;
    const rhsNoComments = extractStatementRhs(noComments, rhsStart);
    const rhsDataflow = extractStatementRhs(dataflow, rhsStart);
    const scopeEnd = findEnclosingBlockEnd(stripped, dm.index);
    varDecls.push({ name, rhsNoComments, rhsDataflow, declPos: dm.index, scopeEnd });
  }

  // 2. Collect path variables written via writeFile/writeFileSync so SUT-output reads are excluded.
  const writtenVars = new Set<string>();
  const writeCallRe = /\bwriteFile(?:Sync)?\s*\(/g;
  let wm: RegExpExecArray | null;
  while ((wm = writeCallRe.exec(noComments)) !== null) {
    const openParen = wm.index + wm[0].length - 1;
    const closeParen = findMatchingDelimRespectingStrings(noComments, openParen, "(", ")");
    if (closeParen < 0) continue;
    const firstArg = splitTopLevelArgs(noComments.slice(openParen + 1, closeParen))[0] ?? "";
    for (const idm of firstArg.matchAll(/(?:^|[^A-Za-z0-9_$.])([A-Za-z_$][A-Za-z0-9_$]*)(?![A-Za-z0-9_$])/g)) {
      const id = idm[1]!;
      if (!PATH_HELPER_STOPWORDS.has(id)) writtenVars.add(id);
    }
  }

  const expandPathExpr = (expr: string, atPos: number, depth = 0, seen = new Set<string>()): string => {
    if (depth >= 2) return expr;
    const extras: string[] = [expr];
    for (const idm of expr.matchAll(/(?:^|[^A-Za-z0-9_$.])([A-Za-z_$][A-Za-z0-9_$]*)(?![A-Za-z0-9_$])/g)) {
      const id = idm[1]!;
      if (PATH_HELPER_STOPWORDS.has(id) || seen.has(id)) continue;
      // Pick the nearest in-scope declaration preceding atPos.
      let matched: VarDecl | undefined;
      for (const vd of varDecls) {
        if (vd.name === id && vd.declPos < atPos && atPos <= vd.scopeEnd) {
          matched = vd;
        }
      }
      if (matched) {
        seen.add(id);
        extras.push(expandPathExpr(matched.rhsNoComments, matched.declPos, depth + 1, seen));
      }
    }
    return extras.join(" ");
  };

  const isProdSourceRead = (firstArg: string, atPos: number): boolean => {
    if (!firstArg) return false;
    const expanded = expandPathExpr(firstArg, atPos);
    if (!PROD_SOURCE_EXT_RE.test(expanded)) return false;
    // Exclude paths written to by the test itself.
    for (const idm of firstArg.matchAll(/(?:^|[^A-Za-z0-9_$.])([A-Za-z_$][A-Za-z0-9_$]*)(?![A-Za-z0-9_$])/g)) {
      const id = idm[1]!;
      if (writtenVars.has(id)) return false;
    }
    if (TEMP_OR_FIXTURE_DIR_RE.test(expanded)) return false;
    if (fileWritesDynamicFixtures && !EXPLICIT_PARENT_PROD_TREE_RE.test(expanded)) return false;
    return true;
  };

  // 3. Track bound `const src = [await] readFile[Sync](arg, ...)` variables with their block scopes.
  interface TaintedBinding {
    name: string;
    scopeStart: number;
    scopeEnd: number;
  }
  const taintedBindings: TaintedBinding[] = [];
  const addTainted = (name: string, scopeStart: number, scopeEnd: number): boolean => {
    if (taintedBindings.some(b => b.name === name && b.scopeStart === scopeStart && b.scopeEnd === scopeEnd)) {
      return false;
    }
    taintedBindings.push({ name, scopeStart, scopeEnd });
    return true;
  };

  const boundReadRe = /(?:^|[;\n{(]\s*)(?:(?:const|let|var)\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=\n;]+)?=(?!=|>)\s*(?:\(\s*)?(?:await\s+)?(?:[A-Za-z_$][A-Za-z0-9_$.]*\.)?readFile(?:Sync)?\s*\(/gm;
  let brm: RegExpExecArray | null;
  while ((brm = boundReadRe.exec(noComments)) !== null) {
    const varName = brm[1]!;
    const openParen = brm.index + brm[0].length - 1;
    const closeParen = findMatchingDelimRespectingStrings(noComments, openParen, "(", ")");
    if (closeParen < 0) continue;
    const firstArg = splitTopLevelArgs(noComments.slice(openParen + 1, closeParen))[0] ?? "";
    if (isProdSourceRead(firstArg, brm.index)) {
      addTainted(varName, brm.index, findEnclosingBlockEnd(stripped, brm.index));
    }
  }

  const referencesInScopeTainted = (expr: string, atPos: number): boolean => {
    for (const b of taintedBindings) {
      if (atPos >= b.scopeStart && atPos <= b.scopeEnd && exprReferencesIdent(expr, b.name)) {
        return true;
      }
    }
    return false;
  };

  // Propagate 1..3 hops of derived source text variables (e.g. tsSnippet = source.slice(...); jsSnippet = stripTypeScriptTypes(tsSnippet);)
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const vd of varDecls) {
      if (NON_TAINT_STRING_QUERY_RE.test(vd.rhsDataflow)) continue;
      if (referencesInScopeTainted(vd.rhsDataflow, vd.declPos)) {
        if (addTainted(vd.name, vd.declPos, vd.scopeEnd)) changed = true;
      }
    }
    if (!changed) break;
  }

  // 4. Eval branch: flag ONLY when a bound/derived prod-source var (or inline prod readFile call) flows into new Function / eval / stripTypeScriptTypes.
  const evalCallRe = /\b(?:new\s+Function|eval|stripTypeScriptTypes)\s*\(/g;
  let em: RegExpExecArray | null;
  while ((em = evalCallRe.exec(dataflow)) !== null) {
    const openParen = em.index + em[0].length - 1;
    const closeParen = findMatchingDelim(dataflow, openParen, "(", ")");
    if (closeParen < 0) continue;
    const argsDataflow = dataflow.slice(openParen + 1, closeParen);
    let taintedEval = referencesInScopeTainted(argsDataflow, em.index);
    if (!taintedEval) {
      // Also catch inline `new Function(readFileSync("../src/Foo.tsx", "utf8"))` without an intermediate binding.
      const argsRaw = noComments.slice(openParen + 1, closeParen);
      const inlineReadRe = /\breadFile(?:Sync)?\s*\(/g;
      let irm: RegExpExecArray | null;
      while ((irm = inlineReadRe.exec(argsRaw)) !== null) {
        const irOpen = irm.index + irm[0].length - 1;
        const irClose = findMatchingDelimRespectingStrings(argsRaw, irOpen, "(", ")");
        if (irClose < 0) continue;
        const firstArg = splitTopLevelArgs(argsRaw.slice(irOpen + 1, irClose))[0] ?? "";
        if (isProdSourceRead(firstArg, em.index)) {
          taintedEval = true;
          break;
        }
      }
    }
    if (taintedEval) {
      return {
        path: relPath,
        line: lineNumberAt(lineStarts, em.index),
        kind: "source_scraping_or_eval_sut",
        message: "Test reads production source text and evaluates a sliced copy via new Function / eval / stripTypeScriptTypes — extract pure logic into an importable module and test the real production export directly.",
      };
    }
  }

  // 5. Regex-scrape branch: count ONLY assert.match/doesNotMatch or expect(...).toMatch whose tested subject is a bound prod-source variable.
  if (taintedBindings.length === 0) return undefined;
  let srcRegexAssertions = 0;
  let firstSrcRegexIndex = -1;

  const assertMatchRe = /\bassert\s*\.\s*(?:doesNotMatch|match)\s*\(/g;
  let am: RegExpExecArray | null;
  while ((am = assertMatchRe.exec(dataflow)) !== null) {
    const openParen = am.index + am[0].length - 1;
    const closeParen = findMatchingDelim(dataflow, openParen, "(", ")");
    if (closeParen < 0) continue;
    const subject = splitTopLevelArgs(dataflow.slice(openParen + 1, closeParen))[0] ?? "";
    if (referencesInScopeTainted(subject, am.index)) {
      if (firstSrcRegexIndex < 0) firstSrcRegexIndex = am.index;
      srcRegexAssertions++;
    }
  }

  const expectRe = /\bexpect\s*\(/g;
  let xm: RegExpExecArray | null;
  while ((xm = expectRe.exec(dataflow)) !== null) {
    const openParen = xm.index + xm[0].length - 1;
    const closeParen = findMatchingDelim(dataflow, openParen, "(", ")");
    if (closeParen < 0) continue;
    const tail = dataflow.slice(closeParen + 1);
    if (!/^\s*(?:\.\s*(?:not|resolves|rejects)\s*)*\.\s*toMatch\s*\(/.test(tail)) continue;
    const subject = dataflow.slice(openParen + 1, closeParen).trim();
    if (referencesInScopeTainted(subject, xm.index)) {
      if (firstSrcRegexIndex < 0) firstSrcRegexIndex = xm.index;
      srcRegexAssertions++;
    }
  }

  if (srcRegexAssertions >= 3 && totalAssertions >= 3 && srcRegexAssertions / totalAssertions > 0.5 && firstSrcRegexIndex >= 0) {
    return {
      path: relPath,
      line: lineNumberAt(lineStarts, firstSrcRegexIndex),
      kind: "source_scraping_or_eval_sut",
      message: `Regex assertions over source text dominate (${srcRegexAssertions}/${totalAssertions} > 50%): import and execute real behavioral contracts rather than grepping source files.`,
    };
  }
  return undefined;
}

function findMatchingDelim(code: string, openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const UNCALLED_MATCHER_RE = /\bexpect\s*\([^;\n]*\)\s*(?:\.\s*not\s*)?\.\s*(toBeNull|toBeUndefined|toBeTruthy|toBeFalsy|toBeDefined|toBeNaN|toBeEmpty)\b(?!\s*\()/g;
const SKIP_OR_ONLY_RE = /(?:\.\s*(skip|only)\s*\(|\b(xit|xtest|xdescribe|fit|ftest|fdescribe)\s*\()/g;
const ASSERT_OR_EXPECT_CALL_RE = /\b(?:expect\s*\(|assert(?:\.[A-Za-z_][A-Za-z0-9_]*)?\s*\()/;
const TRY_BLOCK_RE = /\btry\s*\{/g;
const TEST_BLOCK_RE = /(?:^|[^\w.$])(?:test|it)\s*\(/g;
const VERIFIER_OR_ASSERT_RE = /\b(?:assert|expect)(?:\s*\.\s*[A-Za-z0-9_]+)?\s*\(|\b(?:verify|check|validate|assert[A-Z]|expect[A-Z]|should[A-Z]|must[A-Z])[A-Za-z0-9_]*\s*\(/;
const MOCK_WIRING_RE = /\b(?:toHaveBeenCalled(?:Times|With|LastCalledWith|NthCalledWith)?|toBeCalled(?:Times|With)?|spyOn)\s*\(|\b(?:vi|jest)\.mock\s*\(/g;
const BEHAVIORAL_EXPECT_RE = /\bexpect\s*\([^;\n]*\)\s*(?:\.\s*(?:not|resolves|rejects)\s*)*\.\s*(?!(?:toHaveBeenCalled|toBeCalled)\b)[A-Za-z_][A-Za-z0-9_]*\s*\(/g;
const ASSERT_CALL_GLOBAL_RE = /\bassert(?:\.[A-Za-z_][A-Za-z0-9_]*)?\s*\(/g;

export function auditTestSource(relPath: string, source: string): TestSlopFinding[] {
  const isPython = /\.py$/i.test(relPath);
  const stripped = stripCommentsAndStrings(source, isPython);
  const lineStarts = buildLineStarts(source);
  const findings: TestSlopFinding[] = [];

  // 1. uncalled_assertion: expect(x).toBeNull;
  UNCALLED_MATCHER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = UNCALLED_MATCHER_RE.exec(stripped)) !== null) {
    const matcher = m[1] ?? "matcher";
    findings.push({
      path: relPath,
      line: lineNumberAt(lineStarts, m.index),
      kind: "uncalled_assertion",
      message: `Uncalled assertion property '.${matcher}' (missing '()') evaluates to a function reference and passes unconditionally.`,
    });
  }

  // 2. skipped_or_focused_leftover: .skip(, .only(, xit(, xtest(
  SKIP_OR_ONLY_RE.lastIndex = 0;
  while ((m = SKIP_OR_ONLY_RE.exec(stripped)) !== null) {
    const token = m[1] ? `.${m[1]}()` : `${m[2]}()`;
    findings.push({
      path: relPath,
      line: lineNumberAt(lineStarts, m.index),
      kind: "skipped_or_focused_leftover",
      message: `Skipped or focused test modifier '${token}' left in test file.`,
    });
  }

  // 3. assertion_in_catch_without_guard
  const hasGlobalThrowGuard = /\bexpect\s*\.\s*(?:assertions|hasAssertions)\s*\(|\bassert\s*\.\s*(?:rejects|throws)\s*\(/.test(stripped);
  TRY_BLOCK_RE.lastIndex = 0;
  while ((m = TRY_BLOCK_RE.exec(stripped)) !== null) {
    const tryBrace = m.index + m[0].length - 1;
    const tryEnd = findMatchingDelim(stripped, tryBrace, "{", "}");
    if (tryEnd < 0) continue;
    const afterTry = stripped.slice(tryEnd + 1);
    const catchMatch = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(afterTry);
    if (!catchMatch) continue;
    const catchBrace = tryEnd + 1 + catchMatch[0].length - 1;
    const catchEnd = findMatchingDelim(stripped, catchBrace, "{", "}");
    if (catchEnd < 0) continue;
    const tryBody = stripped.slice(tryBrace + 1, tryEnd);
    const catchBody = stripped.slice(catchBrace + 1, catchEnd);
    const catchAssert = ASSERT_OR_EXPECT_CALL_RE.exec(catchBody);
    if (!catchAssert) continue;
    const tryHasFailGuard = /\b(?:assert\.fail|expect\.unreachable|fail)\s*\(|\bthrow\s+/.test(tryBody);
    if (!tryHasFailGuard && !hasGlobalThrowGuard) {
      findings.push({
        path: relPath,
        line: lineNumberAt(lineStarts, catchBrace + 1 + catchAssert.index),
        kind: "assertion_in_catch_without_guard",
        message: "Assertion inside catch block without an unconditional failure guard in try (or expect.assertions / assert.rejects / assert.throws) — passes silently if nothing throws.",
      });
    }
  }

  // 4. zero_assertion_test: test(...) / it(...) block with 0 assert/expect/verifier calls
  TEST_BLOCK_RE.lastIndex = 0;
  while ((m = TEST_BLOCK_RE.exec(stripped)) !== null) {
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingDelim(stripped, openParen, "(", ")");
    if (closeParen < 0) continue;
    const argsSlice = stripped.slice(openParen + 1, closeParen);
    // Find callback body { ... } after '=>' or 'function(...)'.
    const fnMatch = /(?:=>|function\s*(?:[A-Za-z_$][A-Za-z0-9_$]*)?\s*\([^)]*\))\s*\{/.exec(argsSlice);
    if (!fnMatch) continue;
    const bodyOpen = openParen + 1 + fnMatch.index + fnMatch[0].length - 1;
    const bodyClose = findMatchingDelim(stripped, bodyOpen, "{", "}");
    if (bodyClose < 0 || bodyClose > closeParen) continue;
    const body = stripped.slice(bodyOpen + 1, bodyClose);
    if (!VERIFIER_OR_ASSERT_RE.test(body)) {
      findings.push({
        path: relPath,
        line: lineNumberAt(lineStarts, openParen),
        kind: "zero_assertion_test",
        message: "Test block contains 0 assert/expect or verifier helper calls.",
      });
    }
  }

  // 5. mock_wiring_dominance: mockCount / (mockCount + behaviorCount) > 0.6 when total >= 3
  MOCK_WIRING_RE.lastIndex = 0;
  let mockCount = 0;
  let firstMockIndex = -1;
  while ((m = MOCK_WIRING_RE.exec(stripped)) !== null) {
    if (firstMockIndex < 0) firstMockIndex = m.index;
    mockCount++;
  }
  BEHAVIORAL_EXPECT_RE.lastIndex = 0;
  let behaviorCount = 0;
  while (BEHAVIORAL_EXPECT_RE.exec(stripped) !== null) behaviorCount++;
  ASSERT_CALL_GLOBAL_RE.lastIndex = 0;
  while (ASSERT_CALL_GLOBAL_RE.exec(stripped) !== null) behaviorCount++;

  const totalAssertions = mockCount + behaviorCount;
  if (totalAssertions >= 3 && mockCount / totalAssertions > 0.6 && firstMockIndex >= 0) {
    const pct = Math.round((mockCount / totalAssertions) * 100);
    findings.push({
      path: relPath,
      line: lineNumberAt(lineStarts, firstMockIndex),
      kind: "mock_wiring_dominance",
      message: `Mock wiring dominates assertions (${mockCount}/${totalAssertions} = ${pct}% > 60%): pins internal call wiring instead of behavioral outcomes.`,
    });
  }


  // 6. source_scraping_or_eval_sut: binding-scoped dataflow check for eval/stripTypeScriptTypes or regex-scraping dominance over production source
  const sourceScrapeFinding = detectSourceScrapingOrEvalSut(relPath, source, stripped, lineStarts, totalAssertions, isPython);
  if (sourceScrapeFinding) findings.push(sourceScrapeFinding);
  findings.sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
  return findings;
}

async function detectDirtyTestFiles(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.quotePath=false", "status", "--porcelain", "-uall"], {
      cwd,
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const out: string[] = [];
    for (const line of String(stdout ?? "").split("\n")) {
      if (line.length < 4) continue;
      const xy = line.slice(0, 2);
      if (xy.includes("D")) continue;
      let rel = line.slice(3).trim();
      const arrow = rel.indexOf(" -> ");
      if (arrow >= 0) rel = rel.slice(arrow + 4).trim();
      rel = rel.replace(/^"(.*)"$/, "$1");
      if (!rel || !isTestFilePath(rel)) continue;
      out.push(rel);
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}

async function resolveGitRoot(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 3_000 });
    const root = String(stdout ?? "").trim();
    return root || undefined;
  } catch {
    return undefined;
  }
}

export async function auditTestFiles(cwd: string, paths?: string | string[]): Promise<TestAuditResult> {
  const root = cwd || process.cwd();
  const explicitList = Array.isArray(paths)
    ? paths.map(p => String(p ?? "").trim()).filter(Boolean)
    : typeof paths === "string" && paths.trim()
      ? [paths.trim()]
      : [];

  let candidates: Array<{ display: string; abs: string }> = [];
  if (explicitList.length > 0) {
    for (const p of explicitList) {
      const abs = isAbsolute(p) ? p : resolve(root, p);
      const display = relative(root, abs).replace(/\\/g, "/") || p.replace(/\\/g, "/");
      candidates.push({ display, abs });
    }
  } else {
    const gitRoot = (await resolveGitRoot(root)) ?? root;
    const dirty = await detectDirtyTestFiles(gitRoot);
    for (const rel of dirty) {
      const abs = resolve(gitRoot, rel);
      const display = relative(root, abs).replace(/\\/g, "/") || rel;
      candidates.push({ display, abs });
    }
  }

  const findings: TestSlopFinding[] = [];
  let filesChecked = 0;
  for (const { display, abs } of candidates) {
    if (!existsSync(abs)) continue;
    let source: string;
    try {
      source = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    filesChecked++;
    findings.push(...auditTestSource(display, source));
  }

  const clean = findings.length === 0;
  const summary = filesChecked === 0
    ? "No test files found to audit."
    : clean
      ? `Clean: ${filesChecked} test file(s) audited with 0 slop findings.`
      : `Flagged ${findings.length} test-slop finding(s) across ${filesChecked} test file(s).`;

  return { ok: true, clean, filesChecked, findings, summary };
}

function runShellCommandBounded(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_CAPTURE = 128 * 1024;
    const onData = (buf: Buffer) => {
      if (totalBytes >= MAX_CAPTURE) return;
      const take = buf.subarray(0, MAX_CAPTURE - totalBytes);
      chunks.push(take);
      totalBytes += take.length;
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {}
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);
    timer.unref?.();
    child.once("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: 1, output: err.message, timedOut: false });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const combined = Buffer.concat(chunks).toString("utf8").trim();
      resolvePromise({ exitCode: timedOut ? null : code, output: combined, timedOut });
    });
  });
}

export async function verifyFailBeforeFix(
  cwd: string,
  options: FailBeforeFixOptions,
): Promise<FailBeforeFixResult> {
  const testCmd = typeof options?.testCmd === "string" ? options.testCmd.trim() : "";
  if (!testCmd) {
    return {
      ok: false,
      failedOnHead: false,
      headExitCode: null,
      headOutputSnippet: "",
      verdict: "ERROR",
      error: "verify.failBeforeFix requires a non-empty testCmd.",
    };
  }
  let workCwd = cwd || process.cwd();
  try { workCwd = realpathSync(workCwd); } catch {}
  const rawRepoRoot = await resolveGitRoot(workCwd);
  if (!rawRepoRoot) {
    return {
      ok: false,
      failedOnHead: false,
      headExitCode: null,
      headOutputSnippet: "",
      verdict: "ERROR",
      error: `Not inside a Git repository: ${workCwd}`,
    };
  }
  let repoRoot = rawRepoRoot;
  try { repoRoot = realpathSync(rawRepoRoot); } catch {}

  const explicitPaths = Array.isArray(options.testPaths)
    ? options.testPaths.map(p => String(p ?? "").trim()).filter(Boolean)
    : typeof options.testPaths === "string" && options.testPaths.trim()
      ? [options.testPaths.trim()]
      : [];

  let relTestPaths: string[];
  if (explicitPaths.length > 0) {
    relTestPaths = [...new Set(explicitPaths.map(p => {
      const abs = isAbsolute(p) ? p : resolve(workCwd, p);
      return relative(repoRoot, abs).replace(/\\/g, "/");
    }).filter(p => p && !p.startsWith("..")))];
  } else {
    relTestPaths = await detectDirtyTestFiles(repoRoot);
  }

  if (relTestPaths.length === 0) {
    return {
      ok: false,
      failedOnHead: false,
      headExitCode: null,
      headOutputSnippet: "",
      verdict: "ERROR",
      error: "No candidate test files found to copy onto clean HEAD worktree (pass testPaths or modify/create a test file).",
    };
  }

  const timeoutMs = Math.max(1_000, Math.min(60_000, Number(options.timeoutMs) || 15_000));
  const tmpBase = mkdtempSync(join(tmpdir(), "jeito-fail-before-fix-"));
  const tmpDir = join(tmpBase, "wt");
  let worktreeAdded = false;

  try {
    await execFileAsync("git", ["worktree", "add", "--detach", tmpDir, "HEAD"], {
      cwd: repoRoot,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    worktreeAdded = true;
    // Symlink node_modules (repo root + current package subdir if applicable) so tests run without reinstalling.
    const relSubdir = relative(repoRoot, workCwd);
    const linkDirs = ["", ...(relSubdir && !relSubdir.startsWith("..") ? [relSubdir] : [])];
    for (const sub of linkDirs) {
      for (const depDir of ["node_modules", ".venv"]) {
        const srcDep = sub ? join(repoRoot, sub, depDir) : join(repoRoot, depDir);
        const dstDep = sub ? join(tmpDir, sub, depDir) : join(tmpDir, depDir);
        if (existsSync(srcDep) && !existsSync(dstDep)) {
          try {
            mkdirSync(dirname(dstDep), { recursive: true });
            symlinkSync(srcDep, dstDep, "dir");
          } catch {}
        }
      }
    }

    // Copy ONLY the candidate test files onto the clean HEAD worktree (leaving HEAD production code unpatched).
    for (const rel of relTestPaths) {
      const src = join(repoRoot, rel);
      if (!existsSync(src)) continue;
      const dst = join(tmpDir, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }

    const runCwd = relSubdir && !relSubdir.startsWith("..") ? join(tmpDir, relSubdir) : tmpDir;
    const run = await runShellCommandBounded(testCmd, runCwd, timeoutMs);
    const snippet = run.output.length > 1200
      ? `${run.output.slice(0, 600)}\n...[truncated]...\n${run.output.slice(-500)}`
      : run.output;

    if (run.timedOut) {
      return {
        ok: false,
        failedOnHead: false,
        headExitCode: null,
        headOutputSnippet: snippet,
        verdict: "TIMED_OUT",
        testPaths: relTestPaths,
        error: `testCmd timed out after ${timeoutMs}ms on unpatched HEAD worktree.`,
      };
    }

    const failedOnHead = run.exitCode !== 0;
    return {
      ok: true,
      failedOnHead,
      headExitCode: run.exitCode,
      headOutputSnippet: snippet,
      testPaths: relTestPaths,
      verdict: failedOnHead ? "PROVEN_BUG_CATCHING" : "TAUTOLOGICAL_PASSED_ON_UNPATCHED_HEAD",
    };
  } catch (err) {
    return {
      ok: false,
      failedOnHead: false,
      headExitCode: null,
      headOutputSnippet: "",
      verdict: "ERROR",
      testPaths: relTestPaths,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (worktreeAdded) {
      try {
        await execFileAsync("git", ["worktree", "remove", "--force", tmpDir], { cwd: repoRoot, timeout: 10_000 });
      } catch {}
    }
    try {
      rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
  }
}
