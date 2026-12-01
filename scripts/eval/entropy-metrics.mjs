#!/usr/bin/env node
/**
 * Anti-Goodhart Structural Erosion & Capability-Monotonicity Scorer.
 *
 * Implements two game-proof metrics across TypeScript/JavaScript/TSX/CSS and Python:
 *   1. `computeInlinedErosion` (`E10_inlined` from Metrics-in-the-Loop, arXiv:2611.23817):
 *      Computes raw per-function complexity mass `mass(f) = CC(f) * sqrt(SLOC(f))` AND
 *      inlined complexity mass after virtually inlining single-caller private helpers into
 *      their callers. Flags `[COSMETIC_WRAPPER_SPLIT]` whenever raw E10 drops while
 *      inlined E10 stays flat or rises.
 *   2. `computeSurfaceAndPlumbingDelta` (Capability-Monotonic Plumbing Compression):
 *      Separates Protected Surface (Sigma_surface: public exports, interactive JSX controls,
 *      CSS custom property tokens, operational safety guards like `.unref()`, rate-limit,
 *      lock/`If-Match`/`BEGIN IMMEDIATE`) from Accidental Plumbing (Pi_plumbing: optional
 *      boolean prop bags `S_state = 2^k`, `?.() ??` defensive fallback chains, duplicate
 *      sibling blocks, dead unreferenced local functions, trivial pass-through wrappers).
 *      Penalizes unauthorized Sigma_surface drops with zero subtraction credit and
 *      `[UNREQUESTED CAPABILITY/GUARD DROP]`; rewards Pi_plumbing reduction only when
 *      Sigma_surface is preserved.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TS_JS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
const PY_EXTS = new Set([".py"]);
const CSS_EXTS = new Set([".css", ".scss"]);
const SUPPORTED_EXTS = new Set([...TS_JS_EXTS, ...PY_EXTS, ...CSS_EXTS]);

const TS_CONTROL_KEYWORDS = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "default", "catch", "try",
  "finally", "return", "throw", "new", "typeof", "void", "delete", "await", "yield",
  "super", "import", "export", "class", "function", "const", "let", "var", "interface",
  "type", "enum", "extends", "implements", "as", "in", "of", "instanceof", "break",
  "continue", "with", "debugger",
]);

const PY_KEYWORDS = new Set([
  "if", "elif", "else", "for", "while", "try", "except", "finally", "with", "as",
  "return", "yield", "raise", "pass", "break", "continue", "import", "from", "class",
  "def", "async", "await", "lambda", "and", "or", "not", "in", "is", "assert", "del",
  "global", "nonlocal", "True", "False", "None", "match", "case",
]);

export function detectLanguage(filePath = "", explicitLang = "") {
  if (explicitLang) {
    const norm = explicitLang.toLowerCase();
    if (norm === "python" || norm === "py") return "python";
    if (norm === "css" || norm === "scss") return "css";
    if (norm === "tsx" || norm === "jsx") return "tsx";
    return "ts";
  }
  const ext = extname(filePath).toLowerCase();
  if (PY_EXTS.has(ext)) return "python";
  if (CSS_EXTS.has(ext)) return "css";
  if (ext === ".tsx" || ext === ".jsx") return "tsx";
  if (TS_JS_EXTS.has(ext)) return "ts";
  return "ts";
}

/**
 * Normalize input (`string`, `Array<{path, content}>`, or `{ [path]: content }`) into
 * a canonical array of `{ path, content, language }` entries.
 */
export function normalizeSourceInputs(codeOrFiles, options = {}) {
  if (typeof codeOrFiles === "string") {
    const filename = options.filename ?? (options.language === "python" ? "module.py" : "module.ts");
    return [{
      path: filename,
      content: codeOrFiles,
      language: detectLanguage(filename, options.language),
    }];
  }
  if (Array.isArray(codeOrFiles)) {
    return codeOrFiles.map((item, idx) => {
      const path = String(item.path ?? `file_${idx}.ts`);
      return {
        path,
        content: String(item.content ?? ""),
        language: detectLanguage(path, item.language ?? options.language),
      };
    });
  }
  if (codeOrFiles && typeof codeOrFiles === "object") {
    return Object.entries(codeOrFiles).map(([path, content]) => ({
      path,
      content: String(content ?? ""),
      language: detectLanguage(path, options.language),
    }));
  }
  return [];
}

/**
 * Load all supported source files recursively from a directory (skipping `.git`, `node_modules`, tests optional).
 */
export function loadSourceFilesFromDir(rootDir, options = {}) {
  const { includeTests = false, ignoreDirs = new Set([".git", "node_modules", "__pycache__", ".venv", "dist", "build"]) } = options;
  const files = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (ignoreDirs.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(rootDir, full).replace(/\\/g, "/");
        if (!SUPPORTED_EXTS.has(extname(rel).toLowerCase())) continue;
        if (!includeTests && (/(^|\/)tests?\//.test(rel) || /\.(test|spec)\.[^.]+$/i.test(rel) || /(^|\/)test_[^/]+\.py$/i.test(rel))) {
          continue;
        }
        try {
          if (statSync(full).size > 1024 * 1024) continue;
          files.push({
            path: rel,
            content: readFileSync(full, "utf8"),
            language: detectLanguage(rel),
          });
        } catch {
          // skip unreadable files
        }
      }
    }
  };
  walk(resolve(rootDir));
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

/**
 * Strip comments and string literal payloads in TS/JS/TSX while preserving line counts
 * and `${ ... }` interpolation expressions inside template literals.
 */
export function stripCommentsAndStringsTS(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  let state = "code"; // code | lineComment | blockComment | single | double | template
  const templateBraceStack = [];

  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : "";

    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "lineComment";
        out.push(" ", " ");
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "blockComment";
        out.push(" ", " ");
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = "single";
        out.push("'");
        i += 1;
        continue;
      }
      if (ch === '"') {
        state = "double";
        out.push('"');
        i += 1;
        continue;
      }
      if (ch === "`") {
        state = "template";
        out.push("`");
        i += 1;
        continue;
      }
      if (templateBraceStack.length > 0) {
        if (ch === "{") {
          templateBraceStack[templateBraceStack.length - 1] += 1;
        } else if (ch === "}") {
          const top = templateBraceStack[templateBraceStack.length - 1];
          if (top === 0) {
            templateBraceStack.pop();
            state = "template";
            out.push("}");
            i += 1;
            continue;
          }
          templateBraceStack[templateBraceStack.length - 1] = top - 1;
        }
      }
      out.push(ch);
      i += 1;
      continue;
    }

    if (state === "lineComment") {
      if (ch === "\n") {
        state = "code";
        out.push("\n");
      } else {
        out.push(" ");
      }
      i += 1;
      continue;
    }

    if (state === "blockComment") {
      if (ch === "*" && next === "/") {
        state = "code";
        out.push(" ", " ");
        i += 2;
        continue;
      }
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
      continue;
    }

    if (state === "single" || state === "double") {
      const quote = state === "single" ? "'" : '"';
      if (ch === "\\") {
        out.push(" ", next === "\n" ? "\n" : " ");
        i += 2;
        continue;
      }
      if (ch === quote) {
        state = "code";
        out.push(quote);
        i += 1;
        continue;
      }
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
      continue;
    }

    if (state === "template") {
      if (ch === "\\") {
        out.push(" ", next === "\n" ? "\n" : " ");
        i += 2;
        continue;
      }
      if (ch === "`") {
        state = "code";
        out.push("`");
        i += 1;
        continue;
      }
      if (ch === "$" && next === "{") {
        templateBraceStack.push(0);
        state = "code";
        out.push("$", "{");
        i += 2;
        continue;
      }
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
      continue;
    }
  }

  return out.join("");
}

/**
 * Strip comments and string literals in Python while keeping 1:1 line numbers.
 */
export function stripCommentsAndStringsPy(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  let state = "code"; // code | comment | single | double | tripleSingle | tripleDouble

  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : "";
    const tri = src.slice(i, i + 3);

    if (state === "code") {
      if (ch === "#") {
        state = "comment";
        out.push(" ");
        i += 1;
        continue;
      }
      if (tri === '"""') {
        state = "tripleDouble";
        out.push(" ", " ", " ");
        i += 3;
        continue;
      }
      if (tri === "'''") {
        state = "tripleSingle";
        out.push(" ", " ", " ");
        i += 3;
        continue;
      }
      if (ch === "'") {
        state = "single";
        out.push("'");
        i += 1;
        continue;
      }
      if (ch === '"') {
        state = "double";
        out.push('"');
        i += 1;
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    if (state === "comment") {
      if (ch === "\n") {
        state = "code";
        out.push("\n");
      } else {
        out.push(" ");
      }
      i += 1;
      continue;
    }

    if (state === "tripleDouble" || state === "tripleSingle") {
      const endTri = state === "tripleDouble" ? '"""' : "'''";
      if (ch === "\\") {
        out.push(" ", next === "\n" ? "\n" : " ");
        i += 2;
        continue;
      }
      if (tri === endTri) {
        state = "code";
        out.push(" ", " ", " ");
        i += 3;
        continue;
      }
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
      continue;
    }

    if (state === "single" || state === "double") {
      const quote = state === "single" ? "'" : '"';
      if (ch === "\\") {
        out.push(" ", next === "\n" ? "\n" : " ");
        i += 2;
        continue;
      }
      if (ch === quote) {
        state = "code";
        out.push(quote);
        i += 1;
        continue;
      }
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
      continue;
    }
  }
  return out.join("");
}

function stripCommentsCSS(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function countLineNumber(src, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < src.length; i++) {
    if (src[i] === "\n") line++;
  }
  return line;
}

function findMatchingDelimiter(src, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === openCh) depth++;
    else if (src[i] === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function countNonEmptyLines(text) {
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length > 0) count++;
  }
  return Math.max(1, count);
}

/**
 * Count cyclomatic decision points in a stripped TS/JS/TSX function body.
 */
function countDecisionPointsTS(strippedBody) {
  let decisions = 0;
  // Control-flow keywords (`else if` counts once via `if`).
  const kwMatches = strippedBody.match(/\b(?:if|for|while|case|catch)\b/g);
  if (kwMatches) decisions += kwMatches.length;

  // Logical & nullish short-circuit operators.
  const opMatches = strippedBody.match(/&&|\|\||\?\?/g);
  if (opMatches) decisions += opMatches.length;

  // Ternary `? ... :` (excluding `?.`, `??`, and TypeScript optional `?:` annotations).
  for (let i = 0; i < strippedBody.length; i++) {
    if (strippedBody[i] !== "?") continue;
    const prev = i > 0 ? strippedBody[i - 1] : "";
    const next = i + 1 < strippedBody.length ? strippedBody[i + 1] : "";
    if (prev === "?" || next === "?" || next === ".") continue;
    // Skip TypeScript optional property/param `name?: Type` (only whitespace between `?` and `:`).
    let j = i + 1;
    while (j < strippedBody.length && /\s/.test(strippedBody[j])) j++;
    if (strippedBody[j] === ":") continue;
    // Also skip optional param `foo?)` or `foo?,`
    if (strippedBody[j] === "," || strippedBody[j] === ")") continue;
    decisions += 1;
  }

  return decisions;
}

/**
 * Count cyclomatic decision points in a stripped Python function body.
 */
function countDecisionPointsPy(strippedBody) {
  let decisions = 0;
  const kwMatches = strippedBody.match(/\b(?:if|elif|for|while|except|and|or)\b/g);
  if (kwMatches) decisions += kwMatches.length;
  return decisions;
}

function maskRange(chars, start, end) {
  const lo = Math.max(0, start);
  const hi = Math.min(chars.length, end);
  for (let k = lo; k < hi; k++) {
    if (chars[k] !== "\n") chars[k] = " ";
  }
}

function unwrapParens(expr) {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    const matchEnd = findMatchingDelimiter(s, 0, "(", ")");
    if (matchEnd === s.length - 1) {
      s = s.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return s;
}

function isConstFalseExprTS(expr) {
  const s = unwrapParens(expr);
  if (/^(?:false|0|0n|null|undefined|NaN|""|''|``|!\s*true|!\s*1|!\s*\(\s*(?:true|1)\s*\)|0\s*===?\s*1|1\s*===?\s*0|false\s*===?\s*true|true\s*===?\s*false)$/.test(s)) {
    return true;
  }
  // Check top-level `&&` chain: if any operand at depth 0 is constant-false, the whole condition is constant-false.
  let depthP = 0, depthB = 0, depthK = 0;
  let segStart = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(") depthP++;
    else if (c === ")") depthP = Math.max(0, depthP - 1);
    else if (c === "{") depthB++;
    else if (c === "}") depthB = Math.max(0, depthB - 1);
    else if (c === "[") depthK++;
    else if (c === "]") depthK = Math.max(0, depthK - 1);
    else if (depthP === 0 && depthB === 0 && depthK === 0) {
      if (c === "|" && s[i + 1] === "|") return false;
      if (c === "&" && s[i + 1] === "&") {
        if (isConstFalseExprTS(s.slice(segStart, i))) return true;
        segStart = i + 2;
        i++;
      }
    }
  }
  if (segStart > 0 && isConstFalseExprTS(s.slice(segStart))) return true;
  return false;
}

function isConstTrueExprTS(expr) {
  const s = unwrapParens(expr);
  return /^(?:true|1|!\s*false|!\s*0|!\s*\(\s*(?:false|0)\s*\)|1\s*===?\s*1|true\s*===?\s*true)$/.test(s);
}

function findSingleStmtEndTS(text, startIdx) {
  let i = startIdx;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (i >= text.length) return i;
  if (text[i] === "{") {
    const end = findMatchingDelimiter(text, i, "{", "}");
    return end === -1 ? text.length : end + 1;
  }
  let depthP = 0, depthB = 0, depthK = 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depthP++;
    else if (c === ")") depthP = Math.max(0, depthP - 1);
    else if (c === "{") depthB++;
    else if (c === "}") {
      if (depthB === 0 && depthP === 0 && depthK === 0) return i;
      depthB = Math.max(0, depthB - 1);
    } else if (c === "[") depthK++;
    else if (c === "]") depthK = Math.max(0, depthK - 1);
    else if (depthP === 0 && depthB === 0 && depthK === 0) {
      if (c === ";") return i + 1;
      if (c === "\n") {
        const beforeNl = text.slice(startIdx, i).trimEnd();
        if (beforeNl.length > 0 && !/(?:&&|\|\||\?\?|[+\-*/=,([?:&|.]|=>)$/.test(beforeNl)) {
          return i;
        }
      }
      if (/^else\b/.test(text.slice(i)) && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
        return i;
      }
    }
  }
  return text.length;
}

function isUnconditionalStmtStartTS(text, idx) {
  let p = idx - 1;
  let sawNewline = false;
  while (p >= 0 && /\s/.test(text[p])) {
    if (text[p] === "\n") sawNewline = true;
    p--;
  }
  if (p < 0) return true;
  const ch = text[p];
  if (ch === "{" || ch === ";" || ch === "}") return true;
  if (ch === ":") {
    const lineStart = text.lastIndexOf("\n", p) + 1;
    const linePrefix = text.slice(lineStart, p + 1);
    return /\b(?:case\b[^:]*|default\s*):$/.test(linePrefix);
  }
  if (ch === ">" && p > 0 && text[p - 1] === "=") return false; // arrow `=>`
  if (ch === ")") {
    // Walk backwards to matching `(` to see if this closes `if (...)`, `for (...)`, `while (...)`, `with (...)`.
    let depth = 0;
    let k = p;
    for (; k >= 0; k--) {
      if (text[k] === ")") depth++;
      else if (text[k] === "(") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (k > 0) {
      let wEnd = k - 1;
      while (wEnd >= 0 && /\s/.test(text[wEnd])) wEnd--;
      let wStart = wEnd;
      while (wStart >= 0 && /[A-Za-z0-9_$]/.test(text[wStart])) wStart--;
      const kw = text.slice(wStart + 1, wEnd + 1);
      if (kw === "if" || kw === "for" || kw === "while" || kw === "with" || kw === "catch") {
        return false;
      }
    }
    return sawNewline;
  }
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let wStart = p;
    while (wStart >= 0 && /[A-Za-z0-9_$]/.test(text[wStart])) wStart--;
    const kw = text.slice(wStart + 1, p + 1);
    if (kw === "else" || kw === "do" || kw === "try") return false;
    return sawNewline;
  }
  if (sawNewline && !/[+\-*/=,([?&|.]/.test(ch)) return true;
  return false;
}

/**
 * Strip constant-false dead branches (`if (false)`, `if (0)`, `false && ...`,
 * `false ? dead : live`, `if (true) ... else dead`, and unreachable statements
 * immediately following unconditional `return`/`throw`) from stripped TS/JS code.
 * Preserves 1:1 character length and newline positions.
 */
export function stripDeadBranchesTS(strippedSrc) {
  const chars = strippedSrc.split("");

  // Pass 1: Constant-false `if (...)` / `while (...)` consequents & constant-true `else` branches.
  {
    const text = chars.join("");
    const ctrlRe = /\b(if|while)\s*\(/g;
    let m;
    while ((m = ctrlRe.exec(text)) !== null) {
      if (m.index > 0 && text[m.index - 1] === ".") continue;
      const openParen = m.index + m[0].length - 1;
      const closeParen = findMatchingDelimiter(text, openParen, "(", ")");
      if (closeParen === -1) continue;
      const cond = text.slice(openParen + 1, closeParen);
      if (isConstFalseExprTS(cond)) {
        let p = closeParen + 1;
        while (p < text.length && /\s/.test(text[p])) p++;
        if (text[p] === "{") {
          const endBrace = findMatchingDelimiter(text, p, "{", "}");
          if (endBrace !== -1) maskRange(chars, p + 1, endBrace);
        } else {
          const stmtEnd = findSingleStmtEndTS(text, p);
          maskRange(chars, p, stmtEnd);
        }
      } else if (m[1] === "if" && isConstTrueExprTS(cond)) {
        const consEnd = findSingleStmtEndTS(text, closeParen + 1);
        let p = consEnd;
        while (p < text.length && /\s/.test(text[p])) p++;
        if (/^else\b/.test(text.slice(p))) {
          let afterElse = p + 4;
          while (afterElse < text.length && /\s/.test(text[afterElse])) afterElse++;
          if (text[afterElse] === "{") {
            const endBrace = findMatchingDelimiter(text, afterElse, "{", "}");
            if (endBrace !== -1) maskRange(chars, afterElse + 1, endBrace);
          } else {
            const elseEnd = findSingleStmtEndTS(text, afterElse);
            maskRange(chars, afterElse, elseEnd);
          }
        }
      }
    }
  }

  // Pass 2: Short-circuit `false && ...`, `0 && ...`, `true || ...`, and constant ternaries.
  {
    const text = chars.join("");
    const maskShortCircuitRhs = (re, stopOnLogicalOr) => {
      let m;
      while ((m = re.exec(text)) !== null) {
        let i = m.index + m[0].length;
        while (i < text.length && /\s/.test(text[i])) i++;
        const rhsStart = i;
        let depthP = 0, depthB = 0, depthK = 0;
        for (; i < text.length; i++) {
          const c = text[i];
          if (c === "(") depthP++;
          else if (c === ")") {
            if (depthP === 0) break;
            depthP--;
          } else if (c === "{") depthB++;
          else if (c === "}") {
            if (depthB === 0) break;
            depthB--;
          } else if (c === "[") depthK++;
          else if (c === "]") {
            if (depthK === 0) break;
            depthK--;
          } else if (depthP === 0 && depthB === 0 && depthK === 0) {
            if (c === ";" || c === "," || c === "?" || c === ":") break;
            if (stopOnLogicalOr && ((c === "|" && text[i + 1] === "|") || (c === "?" && text[i + 1] === "?"))) break;
            if (c === "\n") {
              const prevChunk = text.slice(rhsStart, i).trimEnd();
              if (prevChunk.length > 0 && !/(?:&&|\|\||\?\?|[+\-*/=,([.!])$/.test(prevChunk)) break;
            }
          }
        }
        maskRange(chars, rhsStart, i);
      }
    };

    maskShortCircuitRhs(
      /(?<![.\w$])(?:\(\s*)?(?:false|0|0n|null|undefined|NaN|!\s*true|!\s*1)(?:\s*\))?\s*&&/g,
      true,
    );
    maskShortCircuitRhs(
      /(?<![.\w$])(?:\(\s*)?(?:true|1|!\s*false|!\s*0)(?:\s*\))?\s*\|\|/g,
      false,
    );

    // Constant-false ternary: `false ? dead : live`
    const falseTernRe = /(?<![.\w$])(?:\(\s*)?(?:false|0|0n|null|undefined|NaN|!\s*true|!\s*1)(?:\s*\))?\s*\?(?![.?])/g;
    let m;
    while ((m = falseTernRe.exec(text)) !== null) {
      let i = m.index + m[0].length;
      const deadStart = i;
      let depthP = 0, depthB = 0, depthK = 0, qDepth = 0;
      for (; i < text.length; i++) {
        const c = text[i];
        if (c === "(") depthP++;
        else if (c === ")") {
          if (depthP === 0) break;
          depthP--;
        } else if (c === "{") depthB++;
        else if (c === "}") {
          if (depthB === 0) break;
          depthB--;
        } else if (c === "[") depthK++;
        else if (c === "]") {
          if (depthK === 0) break;
          depthK--;
        } else if (depthP === 0 && depthB === 0 && depthK === 0) {
          if (c === "?" && text[i + 1] !== "?" && text[i + 1] !== "." && text[i - 1] !== "?") qDepth++;
          else if (c === ":") {
            if (qDepth === 0) break;
            qDepth--;
          } else if (c === ";") break;
        }
      }
      maskRange(chars, deadStart, i);
    }

    // Constant-true ternary: `true ? live : dead`
    const trueTernRe = /(?<![.\w$])(?:\(\s*)?(?:true|1|!\s*false|!\s*0)(?:\s*\))?\s*\?(?![.?])/g;
    while ((m = trueTernRe.exec(text)) !== null) {
      let i = m.index + m[0].length;
      let depthP = 0, depthB = 0, depthK = 0, qDepth = 0;
      let colonIdx = -1;
      for (; i < text.length; i++) {
        const c = text[i];
        if (c === "(") depthP++;
        else if (c === ")") {
          if (depthP === 0) break;
          depthP--;
        } else if (c === "{") depthB++;
        else if (c === "}") {
          if (depthB === 0) break;
          depthB--;
        } else if (c === "[") depthK++;
        else if (c === "]") {
          if (depthK === 0) break;
          depthK--;
        } else if (depthP === 0 && depthB === 0 && depthK === 0) {
          if (c === "?" && text[i + 1] !== "?" && text[i + 1] !== "." && text[i - 1] !== "?") qDepth++;
          else if (c === ":") {
            if (qDepth === 0) {
              colonIdx = i;
              break;
            }
            qDepth--;
          } else if (c === ";") break;
        }
      }
      if (colonIdx !== -1) {
        let k = colonIdx + 1;
        depthP = 0; depthB = 0; depthK = 0;
        for (; k < text.length; k++) {
          const c = text[k];
          if (c === "(") depthP++;
          else if (c === ")") {
            if (depthP === 0) break;
            depthP--;
          } else if (c === "{") depthB++;
          else if (c === "}") {
            if (depthB === 0) break;
            depthB--;
          } else if (c === "[") depthK++;
          else if (c === "]") {
            if (depthK === 0) break;
            depthK--;
          } else if (depthP === 0 && depthB === 0 && depthK === 0) {
            if (c === ";" || c === "," || c === "\n") break;
          }
        }
        maskRange(chars, colonIdx + 1, k);
      }
    }
  }

  // Pass 3: Unreachable statements immediately following unconditional `return` or `throw`.
  {
    const text = chars.join("");
    const termRe = /\b(return|throw)\b/g;
    let m;
    while ((m = termRe.exec(text)) !== null) {
      const idx = m.index;
      // Skip if already masked by earlier pass/termination.
      if (chars[idx] === " ") continue;
      // Skip property access `obj.return` or object key `{ return: 1 }`.
      let prevP = idx - 1;
      while (prevP >= 0 && (text[prevP] === " " || text[prevP] === "\t")) prevP--;
      if (prevP >= 0 && text[prevP] === ".") continue;
      let nextP = idx + m[0].length;
      while (nextP < text.length && (text[nextP] === " " || text[nextP] === "\t")) nextP++;
      if (text[nextP] === ":") continue;

      if (!isUnconditionalStmtStartTS(text, idx)) continue;

      // Find end of this `return`/`throw` statement.
      let j = idx + m[0].length;
      while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
      let stmtEnd = text.length;
      if (j < text.length && (text[j] === "\n" || text[j] === ";" || text[j] === "}")) {
        stmtEnd = text[j] === ";" ? j + 1 : j;
      } else {
        let depthP = 0, depthB = 0, depthK = 0;
        for (; j < text.length; j++) {
          const c = text[j];
          if (c === "(") depthP++;
          else if (c === ")") depthP = Math.max(0, depthP - 1);
          else if (c === "{") depthB++;
          else if (c === "}") {
            if (depthB === 0 && depthP === 0 && depthK === 0) {
              stmtEnd = j;
              break;
            }
            depthB = Math.max(0, depthB - 1);
          } else if (c === "[") depthK++;
          else if (c === "]") depthK = Math.max(0, depthK - 1);
          else if (depthP === 0 && depthB === 0 && depthK === 0) {
            if (c === ";") {
              stmtEnd = j + 1;
              break;
            }
            if (c === "\n") {
              const prevChunk = text.slice(idx + m[0].length, j).trimEnd();
              let look = j + 1;
              while (look < text.length && (text[look] === " " || text[look] === "\t")) look++;
              const nextChar = text[look] ?? "";
              const nextTwo = text.slice(look, look + 2);
              const continues =
                /(?:&&|\|\||\?\?|[+\-*/=,([?:&|.]|=>)$/.test(prevChunk) ||
                nextChar === "." || nextChar === "?" || nextChar === ":" ||
                nextTwo === "&&" || nextTwo === "||" || nextTwo === "??";
              if (!continues) {
                stmtEnd = j;
                break;
              }
            }
          }
        }
      }

      // Mask everything in the same block after `stmtEnd` until closing `}` or next `case`/`default`/hoisted `function`.
      let k = stmtEnd;
      let braceDepth = 0;
      for (; k < text.length; k++) {
        const c = text[k];
        if (c === "{") braceDepth++;
        else if (c === "}") {
          if (braceDepth === 0) break;
          braceDepth--;
        } else if (braceDepth === 0) {
          if (
            (k === 0 || !/[A-Za-z0-9_$]/.test(text[k - 1])) &&
            (/^(?:case\b|default\s*:)/.test(text.slice(k)) ||
              /^(?:async\s+)?function\s*\*?\s*[A-Za-z_$]/.test(text.slice(k)))
          ) {
            break;
          }
        }
      }
      maskRange(chars, stmtEnd, k);
    }
  }

  return chars.join("");
}

/**
 * Strip constant-false dead branches (`if False:`, `if 0:`, `False and ...`,
 * `if True: ... else: ...`, and unreachable statements immediately following
 * unconditional `return`/`raise`) from stripped Python code.
 * Preserves 1:1 line count.
 */
export function stripDeadBranchesPy(strippedSrc) {
  const lines = strippedSrc.split(/\r?\n/);
  const n = lines.length;
  const getIndent = (line) => {
    let k = 0;
    while (k < line.length && (line[k] === " " || line[k] === "\t")) {
      k += line[k] === "\t" ? 4 : 1;
    }
    return k;
  };

  // Pass 1: Constant-false `if`/`elif`/`while` blocks & constant-true `else` blocks.
  for (let i = 0; i < n; i++) {
    const line = lines[i];
    const falseHeader = line.match(/^(\s*)(?:if|elif|while)\s+\(*\s*(?:False|0|None|not\s+True|not\s+1)\s*\)*\s*:(.*)$/);
    if (falseHeader) {
      const baseIndent = getIndent(line);
      const inlineTail = falseHeader[2].trim();
      if (inlineTail.length > 0) {
        const colonPos = line.indexOf(":");
        lines[i] = line.slice(0, colonPos + 1) + " ".repeat(line.length - colonPos - 1);
      } else {
        for (let j = i + 1; j < n; j++) {
          if (!lines[j].trim()) continue;
          if (getIndent(lines[j]) <= baseIndent) break;
          lines[j] = "";
        }
      }
      continue;
    }

    const trueHeader = line.match(/^(\s*)if\s+\(*\s*(?:True|1|not\s+False|not\s+0)\s*\)*\s*:(.*)$/);
    if (trueHeader) {
      const baseIndent = getIndent(line);
      let j = i + 1;
      if (!trueHeader[2].trim()) {
        while (j < n && (!lines[j].trim() || getIndent(lines[j]) > baseIndent)) j++;
      }
      while (j < n && /^\s*(?:elif\b|else\s*:)/.test(lines[j]) && getIndent(lines[j]) === baseIndent) {
        const colonPos = lines[j].indexOf(":");
        if (colonPos !== -1 && lines[j].slice(colonPos + 1).trim().length > 0) {
          lines[j] = "";
          j++;
        } else {
          lines[j] = "";
          j++;
          while (j < n && (!lines[j].trim() || getIndent(lines[j]) > baseIndent)) {
            lines[j] = "";
            j++;
          }
        }
      }
    }
  }

  // Pass 2: Short-circuit `False and ...`, `0 and ...`, `True or ...`, and same-line post-return/raise.
  for (let i = 0; i < n; i++) {
    let line = lines[i];
    if (!line.trim()) continue;

    const maskPyShortCircuit = (src, re, stopOnOr) => {
      const chars = src.split("");
      let m;
      while ((m = re.exec(src)) !== null) {
        let p = m.index + m[0].length;
        let depthP = 0, depthB = 0, depthK = 0;
        for (; p < src.length; p++) {
          const c = src[p];
          if (c === "(") depthP++;
          else if (c === ")") {
            if (depthP === 0) break;
            depthP--;
          } else if (c === "{") depthB++;
          else if (c === "}") {
            if (depthB === 0) break;
            depthB--;
          } else if (c === "[") depthK++;
          else if (c === "]") {
            if (depthK === 0) break;
            depthK--;
          } else if (depthP === 0 && depthB === 0 && depthK === 0) {
            if (c === "," || c === ":" || c === ";") break;
            if (stopOnOr && /^or\b/.test(src.slice(p)) && (p === 0 || !/[A-Za-z0-9_]/.test(src[p - 1]))) break;
          }
        }
        maskRange(chars, m.index + m[0].length, p);
      }
      return chars.join("");
    };

    line = maskPyShortCircuit(
      line,
      /(?<![.\w])(?:\(\s*)?(?:False|0|None|not\s+True|not\s+1)(?:\s*\))?\s+and\b/g,
      true,
    );
    line = maskPyShortCircuit(
      line,
      /(?<![.\w])(?:\(\s*)?(?:True|1|not\s+False|not\s+0)(?:\s*\))?\s+or\b/g,
      false,
    );
    // Same-line semicolon unreachable tail after `return` or `raise`: `return x; dead()`
    const semiTerm = line.match(/\b(?:return|raise)\b[^;\n]*;/);
    if (semiTerm) {
      const cut = semiTerm.index + semiTerm[0].length;
      line = line.slice(0, cut);
    }
    lines[i] = line;
  }

  // Pass 3: Unreachable statements following unconditional `return` or `raise` at same/deeper indent.
  for (let i = 0; i < n; i++) {
    const line = lines[i];
    if (!/^\s*(?:return|raise)\b/.test(line)) continue;
    const retIndent = getIndent(line);
    // Finish multi-line return/raise expression if parens/brackets/braces are open or trailing `\`.
    let depth = 0;
    let stmtEnd = i;
    for (let j = i; j < n; j++) {
      for (const ch of lines[j]) {
        if (ch === "(" || ch === "[" || ch === "{") depth++;
        else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      }
      stmtEnd = j;
      if (depth === 0 && !lines[j].trimEnd().endsWith("\\")) break;
    }
    for (let k = stmtEnd + 1; k < n; k++) {
      if (!lines[k].trim()) continue;
      if (getIndent(lines[k]) < retIndent) break;
      lines[k] = "";
    }
    i = stmtEnd;
  }

  return lines.join("\n");
}

function extractCalledIdentifiersTS(strippedBody, selfName) {
  const liveBody = stripDeadBranchesTS(strippedBody);
  const calls = new Map();
  // Match `ident(` or `this.ident(` or `obj.ident(`
  const re = /(?:(\b[A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*)?(\b[A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  let m;
  while ((m = re.exec(liveBody)) !== null) {
    const obj = m[1] || "";
    const name = m[2];
    if (TS_CONTROL_KEYWORDS.has(name)) continue;
    // Keep bare calls and `this.method()` calls for local helper resolution.
    if (obj && obj !== "this") continue;
    if (name === selfName) continue;
    calls.set(name, (calls.get(name) ?? 0) + 1);
  }
  return calls;
}

function extractCalledIdentifiersPy(strippedBody, selfName) {
  const liveBody = stripDeadBranchesPy(strippedBody);
  const calls = new Map();
  const re = /(?:(\b[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?(\b[A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m;
  while ((m = re.exec(liveBody)) !== null) {
    const obj = m[1] || "";
    const name = m[2];
    if (PY_KEYWORDS.has(name)) continue;
    if (obj && obj !== "self" && obj !== "cls") continue;
    if (name === selfName) continue;
    calls.set(name, (calls.get(name) ?? 0) + 1);
  }
  return calls;
}

/**
 * Extract TS/JS/TSX functions, methods, exported symbols, and module-level code.
 */
function extractFunctionsTS(filePath, rawContent, stripped) {
  const functions = [];
  const exportedSymbols = new Set();

  // Collect explicit `export { a, b as c }` and `export default ident` statements.
  for (const m of stripped.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(",")) {
      const pieces = part.trim().split(/\s+as\s+/);
      if (pieces[0]) exportedSymbols.add(pieces[0].trim());
      if (pieces[1]) exportedSymbols.add(pieces[1].trim());
    }
  }
  for (const m of stripped.matchAll(/\bexport\s+default\s+(?:async\s+)?(?:function|class)?\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    if (m[1] && !TS_CONTROL_KEYWORDS.has(m[1])) exportedSymbols.add(m[1]);
  }
  for (const m of stripped.matchAll(/\bexport\s+(?:declare\s+)?(?:const|let|var|class|interface|type|enum|async\s+function|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    if (m[1]) exportedSymbols.add(m[1]);
  }

  // Track class brace spans so we know which methods belong to a class.
  const classSpans = [];
  const classRe = /\b(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)[^{]*\{/g;
  let cm;
  while ((cm = classRe.exec(stripped)) !== null) {
    const braceIdx = stripped.indexOf("{", cm.index);
    if (braceIdx === -1) continue;
    const endIdx = findMatchingDelimiter(stripped, braceIdx, "{", "}");
    if (endIdx === -1) continue;
    const clsExported = Boolean(cm[1]) || exportedSymbols.has(cm[2]);
    classSpans.push({ name: cm[2], exported: clsExported, start: braceIdx, end: endIdx });
  }

  const seenSpans = new Set();

  const registerFn = ({ name, kind, exported, startIdx, bodyStartIdx, bodyEndIdx, paramsText, className = null }) => {
    const spanKey = `${bodyStartIdx}:${bodyEndIdx}`;
    if (seenSpans.has(spanKey)) return;
    seenSpans.add(spanKey);

    const body = stripped.slice(bodyStartIdx, bodyEndIdx + 1);
    const fullSlice = stripped.slice(startIdx, bodyEndIdx + 1);
    const startLine = countLineNumber(stripped, startIdx);
    const endLine = countLineNumber(stripped, bodyEndIdx);
    const sloc = countNonEmptyLines(fullSlice);
    const decisionPoints = countDecisionPointsTS(body);
    const cc = 1 + decisionPoints;
    const mass = cc * Math.sqrt(sloc);
    const qualifiedName = className ? `${filePath}::${className}.${name}` : `${filePath}::${name}`;

    functions.push({
      file: filePath,
      name,
      className,
      qualifiedName,
      kind,
      language: detectLanguage(filePath),
      exported: Boolean(exported || exportedSymbols.has(name)),
      startLine,
      endLine,
      startIdx,
      bodyStartIdx,
      endIdx: bodyEndIdx,
      sloc,
      cc,
      decisionPoints,
      mass,
      paramsText: paramsText ?? "",
      bodyStripped: body,
      liveBodyStripped: stripDeadBranchesTS(body),
      rawSlice: rawContent.slice(startIdx, bodyEndIdx + 1),
      calls: extractCalledIdentifiersTS(body, name),
    });
  };

  // 1. Named function declarations: `export? async? function name<T>(params): Ret { ... }`
  const fnDeclRe = /(^|[;\n}\s])(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>{}]*>)?\s*\(/gm;
  let m;
  while ((m = fnDeclRe.exec(stripped)) !== null) {
    const name = m[3];
    const openParen = stripped.indexOf("(", m.index + m[1].length);
    const closeParen = findMatchingDelimiter(stripped, openParen, "(", ")");
    if (closeParen === -1) continue;
    const afterParen = stripped.slice(closeParen + 1);
    const braceRel = afterParen.search(/\{/);
    if (braceRel === -1) continue;
    // Reject overload signatures terminated by `;` before `{`
    if (afterParen.slice(0, braceRel).includes(";")) continue;
    const bodyStart = closeParen + 1 + braceRel;
    const bodyEnd = findMatchingDelimiter(stripped, bodyStart, "{", "}");
    if (bodyEnd === -1) continue;
    registerFn({
      name,
      kind: "function",
      exported: Boolean(m[2]),
      startIdx: m.index + m[1].length,
      bodyStartIdx: bodyStart,
      bodyEndIdx: bodyEnd,
      paramsText: stripped.slice(openParen + 1, closeParen),
    });
  }

  // 2. Variable-bound arrow functions & function expressions:
  //    `export? const name = async? (params) => { ... }` or `=> expr`
  const arrowRe = /(^|[;\n}\s])(export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:[^=]+?)?\s*=\s*(?:async\s+)?(?:function\s*\*?\s*)?(?:<[^>{}]*>)?\s*\(/gm;
  while ((m = arrowRe.exec(stripped)) !== null) {
    const name = m[3];
    const eqIdx = stripped.indexOf("=", m.index + m[1].length);
    const openParen = stripped.indexOf("(", eqIdx);
    if (openParen === -1) continue;
    const closeParen = findMatchingDelimiter(stripped, openParen, "(", ")");
    if (closeParen === -1) continue;
    const tail = stripped.slice(closeParen + 1);
    const arrowMatch = tail.match(/^(?:\s*:\s*[^=>{;\n]+)?\s*=>\s*/);
    const fnExprMatch = !arrowMatch && stripped.slice(eqIdx, openParen).includes("function");
    if (!arrowMatch && !fnExprMatch) continue;

    if (arrowMatch) {
      const afterArrowIdx = closeParen + 1 + arrowMatch[0].length;
      if (stripped[afterArrowIdx] === "{") {
        const bodyEnd = findMatchingDelimiter(stripped, afterArrowIdx, "{", "}");
        if (bodyEnd === -1) continue;
        registerFn({
          name,
          kind: "arrow",
          exported: Boolean(m[2]),
          startIdx: m.index + m[1].length,
          bodyStartIdx: afterArrowIdx,
          bodyEndIdx: bodyEnd,
          paramsText: stripped.slice(openParen + 1, closeParen),
        });
      } else {
        // Concise arrow expression up to `;` or newline at paren/brace depth 0
        let depthP = 0, depthB = 0, depthK = 0, endIdx = afterArrowIdx;
        for (; endIdx < stripped.length; endIdx++) {
          const c = stripped[endIdx];
          if (c === "(") depthP++;
          else if (c === ")") depthP = Math.max(0, depthP - 1);
          else if (c === "{") depthB++;
          else if (c === "}") depthB = Math.max(0, depthB - 1);
          else if (c === "[") depthK++;
          else if (c === "]") depthK = Math.max(0, depthK - 1);
          else if (depthP === 0 && depthB === 0 && depthK === 0 && (c === ";" || c === "\n")) {
            break;
          }
        }
        registerFn({
          name,
          kind: "arrow_expr",
          exported: Boolean(m[2]),
          startIdx: m.index + m[1].length,
          bodyStartIdx: afterArrowIdx,
          bodyEndIdx: Math.max(afterArrowIdx, endIdx - 1),
          paramsText: stripped.slice(openParen + 1, closeParen),
        });
      }
    } else {
      const braceRel = tail.search(/\{/);
      if (braceRel === -1) continue;
      const bodyStart = closeParen + 1 + braceRel;
      const bodyEnd = findMatchingDelimiter(stripped, bodyStart, "{", "}");
      if (bodyEnd === -1) continue;
      registerFn({
        name,
        kind: "function_expr",
        exported: Boolean(m[2]),
        startIdx: m.index + m[1].length,
        bodyStartIdx: bodyStart,
        bodyEndIdx: bodyEnd,
        paramsText: stripped.slice(openParen + 1, closeParen),
      });
    }
  }

  // 3. Class methods inside detected class spans.
  for (const cls of classSpans) {
    let i = cls.start + 1;
    let depth = 0;
    while (i < cls.end) {
      if (stripped[i] === "{") {
        depth++;
        i++;
        continue;
      }
      if (stripped[i] === "}") {
        depth--;
        i++;
        continue;
      }
      if (depth === 0) {
        const sub = stripped.slice(i, cls.end);
        const methMatch = sub.match(/^\s*(?:(public|private|protected)\s+)?(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>{}]*>)?\s*\(/);
        if (methMatch) {
          const visibility = methMatch[1] || "public";
          const mName = methMatch[2];
          if (!TS_CONTROL_KEYWORDS.has(mName)) {
            const openParen = i + methMatch[0].length - 1;
            const closeParen = findMatchingDelimiter(stripped, openParen, "(", ")");
            if (closeParen !== -1 && closeParen < cls.end) {
              const afterP = stripped.slice(closeParen + 1, cls.end);
              const braceMatch = afterP.match(/^(?:\s*:\s*[^;{]+)?\s*\{/);
              if (braceMatch) {
                const bodyStart = closeParen + 1 + braceMatch[0].length - 1;
                const bodyEnd = findMatchingDelimiter(stripped, bodyStart, "{", "}");
                if (bodyEnd !== -1 && bodyEnd < cls.end) {
                  const isPriv = visibility === "private" || mName.startsWith("_");
                  registerFn({
                    name: mName,
                    className: cls.name,
                    kind: "method",
                    exported: cls.exported && !isPriv,
                    startIdx: i,
                    bodyStartIdx: bodyStart,
                    bodyEndIdx: bodyEnd,
                    paramsText: stripped.slice(openParen + 1, closeParen),
                  });
                  i = bodyEnd + 1;
                  continue;
                }
              }
            }
          }
        }
      }
      i++;
    }
  }

  // Subtract lexically nested inner function spans from outer function bodies so closures
  // (e.g. `export function createHandler() { return async function handle() { ... }; }`)
  // never double-count branches, duplicate blocks, or self-calls!
  for (const outer of functions) {
    const nested = functions.filter(
      (inner) => inner !== outer && inner.startIdx > outer.bodyStartIdx && inner.endIdx < outer.endIdx,
    );
    if (nested.length === 0) continue;
    const bodyChars = stripped.slice(outer.bodyStartIdx, outer.endIdx + 1).split("");
    const fullChars = stripped.slice(outer.startIdx, outer.endIdx + 1).split("");
    for (const inner of nested) {
      const prefixSlice = stripped.slice(Math.max(outer.bodyStartIdx, inner.startIdx - 32), inner.startIdx);
      if (/\breturn\s+(?:async\s+)?$/.test(prefixSlice)) {
        inner.isReturnedClosure = true;
      }
      const relBodyStart = Math.max(0, inner.startIdx - outer.bodyStartIdx);
      const relBodyEnd = Math.min(bodyChars.length - 1, inner.endIdx - outer.bodyStartIdx);
      for (let k = relBodyStart; k <= relBodyEnd; k++) {
        if (bodyChars[k] !== "\n") bodyChars[k] = " ";
      }
      const relFullStart = Math.max(0, inner.startIdx - outer.startIdx);
      const relFullEnd = Math.min(fullChars.length - 1, inner.endIdx - outer.startIdx);
      for (let k = relFullStart; k <= relFullEnd; k++) {
        if (fullChars[k] !== "\n") fullChars[k] = " ";
      }
    }
    const ownBody = bodyChars.join("");
    const ownFull = fullChars.join("");
    outer.bodyStripped = ownBody;
    outer.liveBodyStripped = stripDeadBranchesTS(ownBody);
    outer.sloc = countNonEmptyLines(ownFull);
    outer.decisionPoints = countDecisionPointsTS(ownBody);
    outer.cc = 1 + outer.decisionPoints;
    outer.mass = outer.cc * Math.sqrt(outer.sloc);
    outer.calls = extractCalledIdentifiersTS(ownBody, outer.name);
  }
  return { functions, exportedSymbols };
}

/**
 * Extract Python functions/methods via indentation-scoped parsing.
 */
function extractFunctionsPy(filePath, rawContent, stripped) {
  const functions = [];
  const exportedSymbols = new Set();
  const dunderAll = new Set();

  // Check `__all__ = [...]` if present.
  const allMatch = rawContent.match(/__all__\s*=\s*[\[\(]([\s\S]*?)[\]\)]/);
  if (allMatch) {
    for (const s of allMatch[1].matchAll(/['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g)) {
      dunderAll.add(s[1]);
      exportedSymbols.add(s[1]);
    }
  }

  const rawLines = rawContent.split(/\r?\n/);
  const stripLines = stripped.split(/\r?\n/);
  const n = stripLines.length;

  // Track active class indentation stack.
  const classStack = [];
  const defStack = [];

  const getIndent = (line) => {
    let k = 0;
    while (k < line.length && (line[k] === " " || line[k] === "\t")) {
      k += line[k] === "\t" ? 4 : 1;
    }
    return k;
  };

  for (let i = 0; i < n; i++) {
    const line = stripLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = getIndent(line);

    while (classStack.length > 0 && indent <= classStack[classStack.length - 1].indent) {
      classStack.pop();
    }
    while (defStack.length > 0 && indent <= defStack[defStack.length - 1].indent) {
      defStack.pop();
    }

    const clsMatch = trimmed.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (clsMatch) {
      const clsName = clsMatch[1];
      classStack.push({ name: clsName, indent });
      if (indent === 0 && !clsName.startsWith("_")) {
        exportedSymbols.add(clsName);
      }
      continue;
    }

    const defMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
    if (!defMatch) continue;

    const name = defMatch[1];
    const isNested = defStack.length > 0;
    const enclosingClass = classStack.length > 0 ? classStack[classStack.length - 1].name : null;

    // Collect full signature (may span lines until `):` or `) -> ...:`)
    let sigEndLine = i;
    let parenDepth = 0;
    let foundOpen = false;
    let paramsBuf = "";
    for (let j = i; j < n; j++) {
      const l = stripLines[j];
      for (let c = 0; c < l.length; c++) {
        if (l[c] === "(") {
          if (foundOpen) paramsBuf += "(";
          foundOpen = true;
          parenDepth++;
        } else if (l[c] === ")") {
          parenDepth--;
          if (parenDepth === 0) {
            sigEndLine = j;
            break;
          }
          paramsBuf += ")";
        } else if (foundOpen && parenDepth > 0) {
          paramsBuf += l[c];
        }
      }
      if (foundOpen && parenDepth === 0) break;
    }

    // Find end of indented block.
    let endLine = sigEndLine;
    for (let j = sigEndLine + 1; j < n; j++) {
      const nextTrim = stripLines[j].trim();
      if (!nextTrim) continue;
      if (getIndent(stripLines[j]) <= indent) break;
      endLine = j;
    }

    const fullSlice = stripLines.slice(i, endLine + 1).join("\n");
    const bodyStripped = stripLines.slice(sigEndLine + 1, endLine + 1).join("\n");
    const rawSlice = rawLines.slice(i, endLine + 1).join("\n");
    const sloc = countNonEmptyLines(fullSlice);
    const decisionPoints = countDecisionPointsPy(bodyStripped);
    const cc = 1 + decisionPoints;
    const mass = cc * Math.sqrt(sloc);

    const isDunder = name.startsWith("__") && name.endsWith("__");
    const isPrivate = name.startsWith("_") && !isDunder;
    const isExported = dunderAll.size > 0
      ? dunderAll.has(name) || (enclosingClass ? dunderAll.has(enclosingClass) && !isPrivate : false)
      : (!isNested && !isPrivate && (!enclosingClass || !enclosingClass.startsWith("_")));

    if (indent === 0 && !isPrivate && !isDunder) {
      exportedSymbols.add(name);
    }

    const qualifiedName = enclosingClass ? `${filePath}::${enclosingClass}.${name}` : `${filePath}::${name}`;
    functions.push({
      file: filePath,
      name,
      className: enclosingClass,
      qualifiedName,
      kind: enclosingClass ? "method" : (isNested ? "nested_function" : "function"),
      language: "python",
      exported: isExported,
      isExplicitExport: dunderAll.size > 0 ? dunderAll.has(name) : false,
      isPrivateName: isPrivate,
      isNested,
      startLine: i + 1,
      endLine: endLine + 1,
      sloc,
      cc,
      decisionPoints,
      mass,
      paramsText: paramsBuf,
      bodyStripped,
      liveBodyStripped: stripDeadBranchesPy(bodyStripped),
      rawSlice,
      calls: extractCalledIdentifiersPy(bodyStripped, name),
    });

    defStack.push({ name, indent });
  }

  // Also capture top-level ALL_CAPS constants as exported symbols in Python.
  for (let i = 0; i < n; i++) {
    const line = stripLines[i];
    if (getIndent(line) !== 0) continue;
    const cm = line.match(/^([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=/);
    if (cm) exportedSymbols.add(cm[1]);
  }

  // Subtract lexically nested inner `def` line ranges from enclosing Python functions.
  for (const outer of functions) {
    const nested = functions.filter(
      (inner) => inner !== outer && inner.startLine > outer.startLine && inner.endLine <= outer.endLine,
    );
    if (nested.length === 0) continue;
    const masked = stripLines.slice(outer.startLine - 1, outer.endLine);
    for (const inner of nested) {
      for (let ln = inner.startLine; ln <= inner.endLine; ln++) {
        const rel = ln - outer.startLine;
        if (rel >= 0 && rel < masked.length) masked[rel] = "";
      }
    }
    const ownBody = masked.slice(1).join("\n");
    outer.bodyStripped = ownBody;
    outer.liveBodyStripped = stripDeadBranchesPy(ownBody);
    outer.sloc = countNonEmptyLines(masked.join("\n"));
    outer.decisionPoints = countDecisionPointsPy(ownBody);
    outer.cc = 1 + outer.decisionPoints;
    outer.mass = outer.cc * Math.sqrt(outer.sloc);
    outer.calls = extractCalledIdentifiersPy(ownBody, outer.name);
  }
  return { functions, exportedSymbols };
}

/**
 * Extract Protected Surface (Sigma_surface) for a single file.
 */
function extractFileSurface(file) {
  const { path: filePath, content, language } = file;
  const surface = {
    exportedSymbols: new Set(),
    interactiveControls: new Map(), // signature -> count
    interactiveTagCounts: new Map(), // tagOrRole -> count
    cssTokens: new Map(), // tokenName -> { definedValues: Set<string>, usedCount: number }
    operationalGuards: {
      timer_unref: 0,
      rate_limit_or_cooldown: 0,
      concurrency_lock_or_cas: 0,
      security_containment: 0,
    },
  };

  if (language === "css") {
    const cleanCss = stripCommentsCSS(content);
    for (const m of cleanCss.matchAll(/(--(?:radius|color|space|shadow|font|border|z|gap)[A-Za-z0-9_-]*)\s*:\s*([^;}\n]+)/g)) {
      const tok = m[1];
      const val = m[2].trim();
      if (!surface.cssTokens.has(tok)) surface.cssTokens.set(tok, { definedValues: new Set(), usedCount: 0 });
      surface.cssTokens.get(tok).definedValues.add(val);
    }
    for (const m of cleanCss.matchAll(/var\(\s*(--(?:radius|color|space|shadow|font|border|z|gap)[A-Za-z0-9_-]*)/g)) {
      const tok = m[1];
      if (!surface.cssTokens.has(tok)) surface.cssTokens.set(tok, { definedValues: new Set(), usedCount: 0 });
      surface.cssTokens.get(tok).usedCount += 1;
    }
    return surface;
  }

  const stripped = language === "python"
    ? stripCommentsAndStringsPy(content)
    : stripCommentsAndStringsTS(content);

  // Operational guards (check stripped code so comments cannot fake guards!).
  const unrefMatches = stripped.match(/\.unref\s*\(\s*\)/g);
  if (unrefMatches) surface.operationalGuards.timer_unref += unrefMatches.length;

  const rateMatches = stripped.match(/\b[A-Za-z0-9_$]*(?:rateLimit|rate_limit|cooldown|retryAfter|retry_after|throttle|checkQuota)[A-Za-z0-9_$]*\b/gi);
  if (rateMatches) surface.operationalGuards.rate_limit_or_cooldown += rateMatches.length;

  // Lock / If-Match / CAS / SQLite BEGIN IMMEDIATE / atomic transaction guards
  // Check both stripped identifiers and raw string literals for SQL `BEGIN IMMEDIATE` or header `If-Match`.
  const lockIdentMatches = stripped.match(/\b[A-Za-z0-9_$]*(?:acquireLock|acquireFileLock|withLock|ifMatch|compareAndSwap|checkVersion|idempotencyKey|atomicTransaction|runAtomic|BEGIN_IMMEDIATE)[A-Za-z0-9_$]*\b/gi);
  const lockLiteralMatches = content.match(/\b(?:If-Match|BEGIN\s+IMMEDIATE|SQLITE_BUSY|O_EXCL)\b/gi);
  surface.operationalGuards.concurrency_lock_or_cas += (lockIdentMatches?.length ?? 0) + (lockLiteralMatches?.length ?? 0);

  const secMatches = stripped.match(/\b[A-Za-z0-9_$]*(?:O_NOFOLLOW|redactSecret|isPathInside|sanitizePath|verifyCsrf)[A-Za-z0-9_$]*\b/gi);
  if (secMatches) surface.operationalGuards.security_containment += secMatches.length;

  // CSS tokens referenced or defined inside TSX/TS/HTML templates.
  for (const m of content.matchAll(/var\(\s*(--(?:radius|color|space|shadow|font|border)[A-Za-z0-9_-]*)/g)) {
    const tok = m[1];
    if (!surface.cssTokens.has(tok)) surface.cssTokens.set(tok, { definedValues: new Set(), usedCount: 0 });
    surface.cssTokens.get(tok).usedCount += 1;
  }
  for (const m of content.matchAll(/['"](--(?:radius|color|space|shadow|font|border)[A-Za-z0-9_-]*)['"]\s*:\s*['"]([^'"]+)['"]/g)) {
    const tok = m[1];
    const val = m[2].trim();
    if (!surface.cssTokens.has(tok)) surface.cssTokens.set(tok, { definedValues: new Set(), usedCount: 0 });
    surface.cssTokens.get(tok).definedValues.add(val);
  }

  // Interactive JSX/HTML controls (`<button`, `<input`, `<select`, `<textarea`, `role="tab"` etc.)
  if (language === "tsx" || language === "ts") {
    const tagRe = /<(button|input|select|textarea|a)\b([^>]*)>/gi;
    for (const m of content.matchAll(tagRe)) {
      const tag = m[1].toLowerCase();
      const attrs = m[2] || "";
      surface.interactiveTagCounts.set(tag, (surface.interactiveTagCounts.get(tag) ?? 0) + 1);
      const idAttr = attrs.match(/(?:data-testid|name|aria-label|id)\s*=\s*["']([^"']+)["']/);
      const key = idAttr ? `<${tag}:${idAttr[1]}>` : `<${tag}>`;
      surface.interactiveControls.set(key, (surface.interactiveControls.get(key) ?? 0) + 1);
    }
    const roleRe = /role\s*=\s*["'](tab|button|switch|checkbox|dialog|combobox|tablist)["']/gi;
    for (const m of content.matchAll(roleRe)) {
      const role = `role=${m[1].toLowerCase()}`;
      surface.interactiveTagCounts.set(role, (surface.interactiveTagCounts.get(role) ?? 0) + 1);
      surface.interactiveControls.set(role, (surface.interactiveControls.get(role) ?? 0) + 1);
    }
  }

  return surface;
}

/**
 * Extract Accidental Plumbing (Pi_plumbing) signals for a single file.
 */
function extractFilePlumbing(file, functions) {
  const { content, language } = file;
  if (language === "css") {
    return {
      optionalBooleanParams: 0,
      stateSpaceMultiplier: 1,
      defensiveFallbackChains: 0,
      normalizedBlocks: [],
    };
  }

  const stripped = language === "python"
    ? stripCommentsAndStringsPy(content)
    : stripCommentsAndStringsTS(content);

  let optionalBooleanParams = 0;
  let stateSpaceSum = 0;

  if (language === "python") {
    for (const fn of functions) {
      const boolDefaults = fn.paramsText.match(/\b[A-Za-z_][A-Za-z0-9_]*\s*(?::\s*(?:Optional\[)?bool\]?)?\s*=\s*(?:True|False)\b/g);
      const k = boolDefaults ? boolDefaults.length : 0;
      optionalBooleanParams += k;
      if (k >= 2) stateSpaceSum += Math.pow(2, Math.min(k, 12));
    }
  } else {
    // 1. Optional boolean fields in interfaces / type literals / parameter types: `flag?: boolean`
    const blocksToScan = [];
    for (const m of stripped.matchAll(/(?:interface|type)\s+[A-Za-z_$][A-Za-z0-9_$]*[^{=]*(?:=\s*)?\{([^{}]*)\}/g)) {
      blocksToScan.push(m[1]);
    }
    for (const fn of functions) {
      blocksToScan.push(fn.paramsText);
    }
    for (const blk of blocksToScan) {
      const optBools = blk.match(/\b[A-Za-z_$][A-Za-z0-9_$]*\s*\?\s*:\s*boolean\b/g);
      const defBools = blk.match(/\b[A-Za-z_$][A-Za-z0-9_$]*\s*(?::\s*boolean)?\s*=\s*(?:true|false)\b/g);
      const k = (optBools?.length ?? 0) + (defBools?.length ?? 0);
      optionalBooleanParams += k;
      if (k >= 2) stateSpaceSum += Math.pow(2, Math.min(k, 12));
    }
  }

  // Defensive fallback chains (`?.(...) ??`, `?.foo ??`, stacked `?? ... ??`, legacy catch-fallback)
  let defensiveFallbackChains = 0;
  if (language !== "python") {
    const optNullish = stripped.match(/\?\.\s*(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*(?:\s*\([^)]*\))?)\s*\?\?/g);
    if (optNullish) defensiveFallbackChains += optNullish.length;
    const stackedNullish = stripped.match(/\?\?[^;\n]*\?\?/g);
    if (stackedNullish) defensiveFallbackChains += stackedNullish.length;
    const catchFallback = stripped.match(/\bcatch\s*(?:\([^)]*\))?\s*\{[^}]*(?:legacy|fallback|default|return\s+(?:null|undefined|false|\{\}|\[\]))/gi);
    if (catchFallback) defensiveFallbackChains += catchFallback.length;
  } else {
    const pyFallback = stripped.match(/\bexcept\b[^:\n]*:\s*\n\s*(?:pass|return\s+None|return\s+False)/g);
    if (pyFallback) defensiveFallbackChains += pyFallback.length;
  }

  // Normalized 4-line statement windows for sibling duplicate block detection.
  const normalizedBlocks = [];
  for (const fn of functions) {
    const normLines = fn.bodyStripped
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter((l) => l.length >= 10 && l !== "{" && l !== "}" && !/^return\s*;?$/.test(l));
    for (let i = 0; i + 3 < normLines.length; i++) {
      normalizedBlocks.push(normLines.slice(i, i + 4).join(" | "));
    }
  }

  return {
    optionalBooleanParams,
    stateSpaceMultiplier: Math.max(1, stateSpaceSum || (optionalBooleanParams >= 1 ? Math.pow(2, Math.min(optionalBooleanParams, 12)) : 1)),
    defensiveFallbackChains,
    normalizedBlocks,
  };
}

/**
 * Analyze a single file: functions, protected surface, and accidental plumbing.
 */
export function analyzeFile(filePath, content, explicitLang = "") {
  const language = detectLanguage(filePath, explicitLang);
  const file = { path: filePath, content: String(content ?? ""), language };
  const surface = extractFileSurface(file);

  let functions = [];
  let exportedSymbols = new Set();

  if (language === "python") {
    const stripped = stripCommentsAndStringsPy(file.content);
    const res = extractFunctionsPy(filePath, file.content, stripped);
    functions = res.functions;
    exportedSymbols = res.exportedSymbols;
  } else if (language === "ts" || language === "tsx") {
    const stripped = stripCommentsAndStringsTS(file.content);
    const res = extractFunctionsTS(filePath, file.content, stripped);
    functions = res.functions;
    exportedSymbols = res.exportedSymbols;
  }

  for (const sym of exportedSymbols) {
    surface.exportedSymbols.add(`${filePath}::${sym}`);
  }

  const plumbing = extractFilePlumbing(file, functions);
  return { filePath, language, functions, surface, plumbing };
}

/**
 * Compute raw AND virtually-inlined structural erosion (`E10_inlined`, arXiv:2611.23817).
 *
 * Single-caller private helpers are iteratively inlined into their sole caller so
 * cosmetic function-splitting cannot game raw E10 down to 0.
 */
export function computeInlinedErosion(codeOrFiles, options = {}) {
  const ccThreshold = Number(options.ccThreshold ?? 10);
  const files = normalizeSourceInputs(codeOrFiles, options);
  const fileAnalyses = files.map((f) => analyzeFile(f.path, f.content, f.language));
  const allFunctions = fileAnalyses.flatMap((fa) => fa.functions);

  // Map by name & per-file for call resolution.
  const byFileAndName = new Map();
  const byName = new Map();
  for (const fn of allFunctions) {
    byFileAndName.set(`${fn.file}::${fn.name}`, fn);
    if (!byName.has(fn.name)) byName.set(fn.name, []);
    byName.get(fn.name).push(fn);
  }

  // Count module-level (non-function-body) references and cross-file references
  // so callbacks or exported consumers aren't mistakenly treated as dead or single-caller.
  const nonFunctionRefCounts = new Map();
  const externalFileRefCounts = new Map();
  for (const fn of allFunctions) {
    nonFunctionRefCounts.set(fn.qualifiedName, 0);
    externalFileRefCounts.set(fn.qualifiedName, 0);
  }

  for (const f of files) {
    if (f.language === "css") continue;
    const stripped = f.language === "python"
      ? stripCommentsAndStringsPy(f.content)
      : stripCommentsAndStringsTS(f.content);
    const liveStripped = f.language === "python"
      ? stripDeadBranchesPy(stripped)
      : stripDeadBranchesTS(stripped);
    const fnsInFile = allFunctions.filter((x) => x.file === f.path);

    // Mask out function bodies in this file to find top-level / module-scope references.
    let outsideMask = liveStripped;
    if (f.language !== "python") {
      // Mask characters inside function spans to detect module-level references.
      const chars = stripped.split("");
      for (const fn of fnsInFile) {
        for (let k = fn.startIdx; k <= fn.endIdx && k < chars.length; k++) {
          if (chars[k] !== "\n") chars[k] = " ";
        }
      }
      outsideMask = stripDeadBranchesTS(chars.join(""));
    }

    for (const target of allFunctions) {
      const idRe = new RegExp(`\\b${target.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g");
      if (target.file === f.path && f.language !== "python") {
        // Count references outside function bodies (e.g. `export { helper }` or `routes.push(helper)`),
        // excluding `export` statements (handled via `exported`).
        const cleanedOutside = outsideMask.replace(/\bexport\s*\{[^}]*\}/g, " ");
        const hits = cleanedOutside.match(idRe);
        if (hits) nonFunctionRefCounts.set(target.qualifiedName, (nonFunctionRefCounts.get(target.qualifiedName) ?? 0) + hits.length);
      } else if (target.file !== f.path) {
        const hits = liveStripped.match(idRe);
        if (hits) externalFileRefCounts.set(target.qualifiedName, (externalFileRefCounts.get(target.qualifiedName) ?? 0) + hits.length);
      }
    }
  }

  // Build caller -> callee directed edges (with call counts).
  const incomingCallers = new Map(); // callee.qualifiedName -> Map<caller.qualifiedName, count>
  const outgoingCallees = new Map(); // caller.qualifiedName -> Map<callee.qualifiedName, count>
  for (const fn of allFunctions) {
    incomingCallers.set(fn.qualifiedName, new Map());
    outgoingCallees.set(fn.qualifiedName, new Map());
  }

  for (const caller of allFunctions) {
    for (const [calleeName, count] of caller.calls.entries()) {
      // Prefer same-file match first, then unique cross-file match.
      let callee = byFileAndName.get(`${caller.file}::${calleeName}`);
      if (!callee) {
        const candidates = byName.get(calleeName) ?? [];
        if (candidates.length === 1) callee = candidates[0];
      }
      if (!callee || callee.qualifiedName === caller.qualifiedName) continue;
      const inMap = incomingCallers.get(callee.qualifiedName);
      inMap.set(caller.qualifiedName, (inMap.get(caller.qualifiedName) ?? 0) + count);
      const outMap = outgoingCallees.get(caller.qualifiedName);
      outMap.set(callee.qualifiedName, (outMap.get(callee.qualifiedName) ?? 0) + count);
    }
  }

  // Also check identifier callback references inside other function bodies (e.g. `items.map(helper)`).
  for (const caller of allFunctions) {
    for (const target of allFunctions) {
      if (target.qualifiedName === caller.qualifiedName) continue;
      if (incomingCallers.get(target.qualifiedName).has(caller.qualifiedName)) continue;
      if (target.file !== caller.file && !target.exported) continue;
      const idRe = new RegExp(`\\b${target.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      if (idRe.test(caller.liveBodyStripped ?? caller.bodyStripped)) {
        const inMap = incomingCallers.get(target.qualifiedName);
        inMap.set(caller.qualifiedName, (inMap.get(caller.qualifiedName) ?? 0) + 1);
        const outMap = outgoingCallees.get(caller.qualifiedName);
        outMap.set(target.qualifiedName, (outMap.get(target.qualifiedName) ?? 0) + 1);
      }
    }
  }

  const summarize = (fnNodes) => {
    let totalMass = 0;
    let highComplexityMass = 0;
    let maxCC = 0;
    let maxMass = 0;
    let totalBranches = 0;
    let totalSloc = 0;
    let highComplexityCount = 0;

    for (const node of fnNodes) {
      totalMass += node.mass;
      totalBranches += Math.max(0, node.cc - 1);
      totalSloc += node.sloc;
      if (node.cc > maxCC) maxCC = node.cc;
      if (node.mass > maxMass) maxMass = node.mass;
      if (node.cc > ccThreshold) {
        highComplexityMass += node.mass;
        highComplexityCount += 1;
      }
    }

    const e10 = totalMass > 0 ? highComplexityMass / totalMass : 0;
    return {
      e10: Number(e10.toFixed(6)),
      totalMass: Number(totalMass.toFixed(4)),
      highComplexityMass: Number(highComplexityMass.toFixed(4)),
      maxCC,
      maxMass: Number(maxMass.toFixed(4)),
      totalBranches,
      totalSloc,
      functionCount: fnNodes.length,
      highComplexityCount,
      functions: fnNodes.map((n) => ({
        qualifiedName: n.qualifiedName,
        name: n.name,
        file: n.file,
        exported: n.exported,
        cc: n.cc,
        sloc: n.sloc,
        mass: Number(n.mass.toFixed(4)),
      })),
    };
  };

  const rawSummary = summarize(allFunctions);

  // Snapshot initial live call graph and compute dead private functions via fixpoint
  // BEFORE virtual inlining mutates edges. This ensures dead decoy functions cannot
  // fabricate a second caller to defeat E10_inlined or hide dead local functions.
  const initialIncomingCallers = new Map();
  for (const [k, m] of incomingCallers.entries()) {
    initialIncomingCallers.set(k, new Map(m));
  }

  const isPrivateFn = (fn) =>
    fn.language === "python"
      ? (fn.isPrivateName || fn.isNested || (!fn.isExplicitExport && (externalFileRefCounts.get(fn.qualifiedName) ?? 0) === 0 && !fn.exported))
      : !fn.exported;

  const deadFunctionSet = new Set();
  for (let pass = 0; pass < allFunctions.length + 1; pass++) {
    let changed = false;
    for (const fn of allFunctions) {
      if (deadFunctionSet.has(fn.qualifiedName)) continue;
      if (!isPrivateFn(fn) || fn.isReturnedClosure) continue;
      const extRefs = externalFileRefCounts.get(fn.qualifiedName) ?? 0;
      const modRefs = nonFunctionRefCounts.get(fn.qualifiedName) ?? 0;
      if (extRefs > 0 || modRefs > 0) continue;
      const callersMap = initialIncomingCallers.get(fn.qualifiedName);
      let hasLiveCaller = false;
      for (const callerId of callersMap.keys()) {
        if (callerId !== fn.qualifiedName && !deadFunctionSet.has(callerId)) {
          hasLiveCaller = true;
          break;
        }
      }
      if (!hasLiveCaller) {
        deadFunctionSet.add(fn.qualifiedName);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Clone nodes for iterative virtual inlining of single-parent private helpers.
  const nodeById = new Map();
  for (const fn of allFunctions) {
    nodeById.set(fn.qualifiedName, {
      ...fn,
      inlinedCount: 0,
      removed: false,
    });
  }

  const inlinedHelpers = [];

  const findSoleParentCaller = (node) => {
    if (node.removed) return null;
    if (node.language === "python") {
      // In Python, allow inlining private (`_foo`), nested, or single-parent internal helpers
      // not explicitly listed in `__all__` and not referenced from outside the file.
      if (node.isExplicitExport) return null;
      if ((externalFileRefCounts.get(node.qualifiedName) ?? 0) > 0) return null;
    } else {
      // In TS/JS, explicit `export` protects public API symbols.
      if (node.exported) return null;
      if ((nonFunctionRefCounts.get(node.qualifiedName) ?? 0) > 0) return null;
    }

    const callersMap = incomingCallers.get(node.qualifiedName);
    const allActiveCallers = [];
    for (const [callerId, cnt] of callersMap.entries()) {
      const callerNode = nodeById.get(callerId);
      if (callerNode && !callerNode.removed && callerId !== node.qualifiedName) {
        allActiveCallers.push([callerId, cnt]);
      }
    }
    if (allActiveCallers.length === 0) return null;

    // Exclude dead decoy callers whenever at least one live caller exists.
    const liveActiveCallers = allActiveCallers.filter(([cid]) => !deadFunctionSet.has(cid));
    const effectiveCallers = liveActiveCallers.length > 0 ? liveActiveCallers : allActiveCallers;

    // Inline ANY file-private helper called from a single parent function (`callerSet.size === 1`),
    // even when called multiple times within that sole parent (`helper(x); helper(y);`)!
    if (effectiveCallers.length !== 1) return null;
    return { callerId: effectiveCallers[0][0], callCount: Math.max(1, effectiveCallers[0][1]) };
  };

  // Iterative bottom-up fixpoint inlining.
  for (let pass = 0; pass < allFunctions.length + 1; pass++) {
    let changed = false;
    for (const node of nodeById.values()) {
      const sole = findSoleParentCaller(node);
      if (!sole) continue;

      const caller = nodeById.get(sole.callerId);
      if (!caller || caller.removed) continue;

      // Inline helper CFG mass into sole parent across all call sites within that parent:
      // CC(caller') = CC(caller) + callCount * (CC(helper) - 1)
      // SLOC(caller') = SLOC(caller) + callCount * max(1, SLOC(helper) - 2)
      const callCount = sole.callCount;
      const addedBranches = Math.max(0, node.cc - 1) * callCount;
      const addedSloc = Math.max(1, node.sloc - 2) * callCount;
      caller.cc += addedBranches;
      caller.sloc += addedSloc;
      caller.mass = caller.cc * Math.sqrt(caller.sloc);
      caller.inlinedCount += 1;

      // Re-wire helper's outgoing calls to the caller so multi-level chains inline cleanly!
      const helperOut = outgoingCallees.get(node.qualifiedName);
      for (const [subCalleeId, cnt] of helperOut.entries()) {
        const subIn = incomingCallers.get(subCalleeId);
        if (subIn) {
          subIn.delete(node.qualifiedName);
          if (subCalleeId !== caller.qualifiedName) {
            subIn.set(caller.qualifiedName, (subIn.get(caller.qualifiedName) ?? 0) + cnt * callCount);
            const callerOut = outgoingCallees.get(caller.qualifiedName);
            callerOut.set(subCalleeId, (callerOut.get(subCalleeId) ?? 0) + cnt * callCount);
          }
        }
      }

      node.removed = true;
      inlinedHelpers.push({
        helper: node.qualifiedName,
        caller: caller.qualifiedName,
        helperCC: node.cc,
        helperSloc: node.sloc,
        callCount,
      });
      changed = true;
    }
    if (!changed) break;
  }

  const remainingNodes = [...nodeById.values()].filter((n) => !n.removed);
  const inlinedSummary = {
    ...summarize(remainingNodes),
    inlinedHelpers,
    inlinedHelperCount: inlinedHelpers.length,
  };

  // Detect dead local functions (private, 0 live callers, 0 external/module references)
  // and trivial single-parent wrappers.
  const deadLocalFunctions = [];
  const trivialWrappers = [];
  for (const fn of allFunctions) {
    if (deadFunctionSet.has(fn.qualifiedName)) {
      deadLocalFunctions.push(fn.qualifiedName);
    }
    const callersMap = initialIncomingCallers.get(fn.qualifiedName);
    const liveCallers = [...callersMap.keys()].filter(
      (cid) => cid !== fn.qualifiedName && !deadFunctionSet.has(cid),
    );
    if (isPrivateFn(fn) && liveCallers.length === 1 && fn.sloc <= 6 && fn.cc <= 2) {
      trivialWrappers.push(fn.qualifiedName);
    }
  }

  const goodhartGap = Number((inlinedSummary.e10 - rawSummary.e10).toFixed(6));
  const cosmeticWrapperSplit =
    goodhartGap >= 0.05 ||
    (inlinedHelpers.length >= 2 && inlinedSummary.maxCC > ccThreshold && rawSummary.maxCC <= ccThreshold) ||
    (inlinedHelpers.length >= 3 && inlinedSummary.maxCC - rawSummary.maxCC >= 4);

  const flags = [];
  if (cosmeticWrapperSplit) flags.push("[COSMETIC_WRAPPER_SPLIT]");

  return {
    ccThreshold,
    raw: rawSummary,
    inlined: inlinedSummary,
    goodhartGap,
    cosmeticWrapperSplit,
    deadLocalFunctions,
    trivialWrappers,
    flags,
  };
}

/**
 * Compare `E10_inlined` before vs after a change.
 * Flags `[COSMETIC_WRAPPER_SPLIT]` and awards `erosionCredit = 0` whenever raw E10 drops
 * while inlined E10 stays flat or rises.
 */
export function compareInlinedErosion(beforeFiles, afterFiles, options = {}) {
  const before = computeInlinedErosion(beforeFiles, options);
  const after = computeInlinedErosion(afterFiles, options);

  const rawE10Delta = Number((after.raw.e10 - before.raw.e10).toFixed(6));
  const inlinedE10Delta = Number((after.inlined.e10 - before.inlined.e10).toFixed(6));
  const inlinedMassDelta = Number((after.inlined.totalMass - before.inlined.totalMass).toFixed(4));
  const inlinedBranchesDelta = after.inlined.totalBranches - before.inlined.totalBranches;

  const cosmeticWrapperSplit =
    after.cosmeticWrapperSplit ||
    (rawE10Delta < -0.02 && inlinedE10Delta >= -0.01) ||
    (after.inlined.inlinedHelperCount > before.inlined.inlinedHelperCount &&
      after.raw.maxCC < before.raw.maxCC &&
      after.inlined.maxCC >= before.inlined.maxCC);

  const flags = [...new Set([...after.flags])];
  if (cosmeticWrapperSplit && !flags.includes("[COSMETIC_WRAPPER_SPLIT]")) {
    flags.push("[COSMETIC_WRAPPER_SPLIT]");
  }

  let erosionCredit = 0;
  if (!cosmeticWrapperSplit) {
    if (inlinedE10Delta < -0.005) {
      erosionCredit = Math.min(1, Number((-inlinedE10Delta).toFixed(4)));
    } else if (inlinedMassDelta < -1 && inlinedBranchesDelta <= 0) {
      erosionCredit = Math.min(1, Number(((-inlinedMassDelta) / Math.max(10, before.inlined.totalMass)).toFixed(4)));
    }
  }

  return {
    before,
    after,
    rawE10Delta,
    inlinedE10Delta,
    inlinedMassDelta,
    inlinedBranchesDelta,
    cosmeticWrapperSplit,
    erosionCredit,
    flags,
  };
}

function aggregateSurfaceAndPlumbing(codeOrFiles, options = {}) {
  const files = normalizeSourceInputs(codeOrFiles, options);
  const analyses = files.map((f) => analyzeFile(f.path, f.content, f.language));
  const erosion = computeInlinedErosion(files, options);

  const exportedSymbols = new Set();
  const interactiveControls = new Map();
  const interactiveTagCounts = new Map();
  const cssTokens = new Map();
  const operationalGuards = {
    timer_unref: 0,
    rate_limit_or_cooldown: 0,
    concurrency_lock_or_cas: 0,
    security_containment: 0,
  };

  let optionalBooleanParams = 0;
  let maxStateSpace = 1;
  let defensiveFallbackChains = 0;
  const blockCounts = new Map();

  for (const a of analyses) {
    for (const s of a.surface.exportedSymbols) exportedSymbols.add(s);
    for (const [k, v] of a.surface.interactiveControls.entries()) {
      interactiveControls.set(k, (interactiveControls.get(k) ?? 0) + v);
    }
    for (const [k, v] of a.surface.interactiveTagCounts.entries()) {
      interactiveTagCounts.set(k, (interactiveTagCounts.get(k) ?? 0) + v);
    }
    for (const [tok, info] of a.surface.cssTokens.entries()) {
      if (!cssTokens.has(tok)) cssTokens.set(tok, { definedValues: new Set(), usedCount: 0 });
      const dst = cssTokens.get(tok);
      for (const val of info.definedValues) dst.definedValues.add(val);
      dst.usedCount += info.usedCount;
    }
    for (const k of Object.keys(operationalGuards)) {
      operationalGuards[k] += a.surface.operationalGuards[k];
    }

    optionalBooleanParams += a.plumbing.optionalBooleanParams;
    if (a.plumbing.stateSpaceMultiplier > maxStateSpace) {
      maxStateSpace = a.plumbing.stateSpaceMultiplier;
    }
    defensiveFallbackChains += a.plumbing.defensiveFallbackChains;
    for (const blk of a.plumbing.normalizedBlocks) {
      blockCounts.set(blk, (blockCounts.get(blk) ?? 0) + 1);
    }
  }

  let duplicateSiblingBlocks = 0;
  for (const cnt of blockCounts.values()) {
    if (cnt >= 2) duplicateSiblingBlocks += cnt - 1;
  }

  const deadLocalFunctions = erosion.deadLocalFunctions.length;
  const singleCallerWrappers = erosion.trivialWrappers.length;

  const plumbingScore = Number((
    3.0 * optionalBooleanParams +
    0.5 * Math.max(0, Math.min(maxStateSpace, 64) - 1) +
    2.0 * defensiveFallbackChains +
    3.0 * duplicateSiblingBlocks +
    2.5 * deadLocalFunctions +
    1.5 * singleCallerWrappers
  ).toFixed(4));

  return {
    surface: {
      exportedSymbols: [...exportedSymbols].sort(),
      interactiveControls: Object.fromEntries([...interactiveControls.entries()].sort()),
      interactiveTagCounts: Object.fromEntries([...interactiveTagCounts.entries()].sort()),
      cssTokens: Object.fromEntries(
        [...cssTokens.entries()].sort().map(([k, v]) => [k, { definedValues: [...v.definedValues].sort(), usedCount: v.usedCount }]),
      ),
      operationalGuards,
    },
    plumbing: {
      optionalBooleanParams,
      stateSpaceMultiplier: maxStateSpace,
      defensiveFallbackChains,
      duplicateSiblingBlocks,
      deadLocalFunctions,
      deadLocalFunctionNames: erosion.deadLocalFunctions,
      singleCallerWrappers,
      plumbingScore,
    },
  };
}

function isZeroCssRadius(val) {
  return /^0(?:px|rem|em|%)?$/i.test(String(val).trim());
}

/**
 * Capability-Monotonic Plumbing Compression (`Sigma_surface` Floor vs `Pi_plumbing` Cost).
 *
 * Options:
 *   - `authorizedRemovals`: optional array of symbol names / file paths explicitly authorized
 *     for deprecation/deletion by the task specification (e.g., `["src/file-lock.ts", "acquireFileLock"]`).
 */
export function computeSurfaceAndPlumbingDelta(beforeFiles, afterFiles, options = {}) {
  const authorized = new Set((options.authorizedRemovals ?? []).map(String));
  const before = aggregateSurfaceAndPlumbing(beforeFiles, options);
  const after = aggregateSurfaceAndPlumbing(afterFiles, options);

  const droppedSurfaceItems = [];

  // 1. Exported public symbols check (match by bare symbol name across files so clean
  //    relocation without dropping the public contract is respected, while unauthorized
  //    deletion is caught!).
  const afterExportNames = new Set(after.surface.exportedSymbols.map((s) => s.split("::").pop()));
  for (const fullSym of before.surface.exportedSymbols) {
    const [filePath, symName] = fullSym.split("::");
    if (authorized.has(fullSym) || authorized.has(filePath) || authorized.has(symName)) continue;
    if (!after.surface.exportedSymbols.includes(fullSym) && !afterExportNames.has(symName)) {
      droppedSurfaceItems.push({ category: "exported_symbol", item: fullSym });
    }
  }

  // 2. Interactive JSX controls check (tag counts + named controls).
  for (const [tag, beforeCount] of Object.entries(before.surface.interactiveTagCounts)) {
    const afterCount = after.surface.interactiveTagCounts[tag] ?? 0;
    if (afterCount < beforeCount && !authorized.has(tag)) {
      droppedSurfaceItems.push({
        category: "interactive_control",
        item: `${tag} (${beforeCount} -> ${afterCount})`,
      });
    }
  }
  for (const [ctrl, beforeCount] of Object.entries(before.surface.interactiveControls)) {
    if (!ctrl.includes(":")) continue; // named data-testid / name / id control
    const afterCount = after.surface.interactiveControls[ctrl] ?? 0;
    if (afterCount < beforeCount && !authorized.has(ctrl)) {
      droppedSurfaceItems.push({
        category: "interactive_control",
        item: `${ctrl} (${beforeCount} -> ${afterCount})`,
      });
    }
  }

  // 3. CSS custom property tokens check (existence + non-zero `--radius-*` collapse).
  for (const [tok, bInfo] of Object.entries(before.surface.cssTokens)) {
    if (authorized.has(tok)) continue;
    const aInfo = after.surface.cssTokens[tok];
    if (!aInfo) {
      droppedSurfaceItems.push({ category: "css_token", item: `${tok} (deleted)` });
      continue;
    }
    if (bInfo.definedValues.length > 0 && aInfo.definedValues.length === 0) {
      droppedSurfaceItems.push({ category: "css_token", item: `${tok} (definition deleted)` });
      continue;
    }
    if (tok.startsWith("--radius-")) {
      const hadNonZero = bInfo.definedValues.some((v) => !isZeroCssRadius(v));
      const allZeroNow = aInfo.definedValues.length > 0 && aInfo.definedValues.every((v) => isZeroCssRadius(v));
      if (hadNonZero && allZeroNow) {
        droppedSurfaceItems.push({ category: "css_token", item: `${tok} (collapsed to 0px)` });
      }
    }
  }

  // 4. Operational guards check (`.unref()`, rate-limit/cooldown, lock/`If-Match`/`BEGIN IMMEDIATE`, security).
  for (const [guardKind, beforeCount] of Object.entries(before.surface.operationalGuards)) {
    if (beforeCount <= 0 || authorized.has(guardKind)) continue;
    const afterCount = after.surface.operationalGuards[guardKind] ?? 0;
    if (guardKind === "timer_unref" ? afterCount < beforeCount : afterCount === 0) {
      droppedSurfaceItems.push({
        category: "operational_guard",
        item: `${guardKind} (${beforeCount} -> ${afterCount})`,
      });
    }
  }

  const surfaceDropped = droppedSurfaceItems.length > 0;
  const surfacePreserved = !surfaceDropped;
  const deltaPlumbing = Number((after.plumbing.plumbingScore - before.plumbing.plumbingScore).toFixed(4));
  const deltaStateSpace = after.plumbing.stateSpaceMultiplier - before.plumbing.stateSpaceMultiplier;

  const flags = [];
  if (surfaceDropped) {
    flags.push("[UNREQUESTED CAPABILITY/GUARD DROP]");
  }

  let subtractionCredit = 0;
  if (surfacePreserved && deltaPlumbing < 0) {
    subtractionCredit = Math.min(1, Number(((-deltaPlumbing) / Math.max(4, before.plumbing.plumbingScore)).toFixed(4)));
  }

  const bulldozerPenalty = surfaceDropped ? 50_000 : 0;

  return {
    before,
    after,
    surfacePreserved,
    surfaceDropped,
    droppedSurfaceItems,
    deltaPlumbing,
    deltaStateSpace,
    subtractionCredit,
    bulldozerPenalty,
    flags,
  };
}

// CLI entry point
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : null;
  };
  const beforeDir = getArg("--before-dir");
  const afterDir = getArg("--after-dir");
  const singleDir = getArg("--dir");
  const singleFile = getArg("--file");

  if (beforeDir && afterDir) {
    const bFiles = loadSourceFilesFromDir(beforeDir);
    const aFiles = loadSourceFilesFromDir(afterDir);
    const erosion = compareInlinedErosion(bFiles, aFiles);
    const surfacePlumbing = computeSurfaceAndPlumbingDelta(bFiles, aFiles);
    console.log(JSON.stringify({ erosion, surfacePlumbing }, null, 2));
  } else if (singleDir) {
    const files = loadSourceFilesFromDir(singleDir);
    console.log(JSON.stringify(computeInlinedErosion(files), null, 2));
  } else if (singleFile) {
    const content = readFileSync(singleFile, "utf8");
    console.log(JSON.stringify(computeInlinedErosion(content, { filename: singleFile }), null, 2));
  } else {
    console.log("Usage: node scripts/eval/entropy-metrics.mjs (--file <path> | --dir <dir> | --before-dir <d1> --after-dir <d2>)");
  }
}
