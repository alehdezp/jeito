const JS_TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const HASH_COMMENT_EXTS = new Set([".py", ".pyi", ".rb", ".sh", ".bash", ".bats", ".yaml", ".yml", ".ex", ".exs"]);
const NO_SLASH_COMMENT_EXTS = new Set([".py", ".pyi", ".rb", ".sh", ".bash", ".bats", ".ex", ".exs"]);
const TRIPLE_QUOTE_EXTS = new Set([".py", ".pyi", ".kt", ".kts", ".scala", ".sc", ".swift", ".ex", ".exs"]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "case", "throw", "in", "of", "typeof", "void", "delete", "await", "yield", "new", "default",
]);
const BLOCK_PRECEDING_KEYWORDS = new Set(["else", "do", "try", "finally"]);
const CONDITION_PAREN_KEYWORDS = new Set(["if", "while", "for", "with", "catch"]);

type JsPrevToken =
  | "none"
  | "stmt_boundary"
  | "expr_punct"
  | "arrow"
  | "regex_kw"
  | "block_kw"
  | "for_kw"
  | "condition_kw"
  | "cond_close_paren"
  | "other_close_paren"
  | "dot"
  | "ident"
  | "literal"
  | "other";
function blankSpan(out: string[], src: string, start: number, end: number): void {
  for (let k = start; k < end; k++) {
    const c = src[k]!;
    out.push(c === "\n" || c === "\r" ? c : " ");
  }
}

function copySpan(out: string[], src: string, start: number, end: number): void {
  out.push(src.slice(start, end));
}

function canStartJsRegexFromToken(prevToken: JsPrevToken): boolean {
  return (
    prevToken === "none"
    || prevToken === "stmt_boundary"
    || prevToken === "expr_punct"
    || prevToken === "arrow"
    || prevToken === "regex_kw"
    || prevToken === "block_kw"
    || prevToken === "cond_close_paren"
  );
}

function isObjectLiteralBrace(prevToken: JsPrevToken): boolean {
  return prevToken === "expr_punct" || prevToken === "regex_kw";
}
function scanJsRegexEnd(src: string, slashIdx: number): number {
  const len = src.length;
  let i = slashIdx + 1;
  let inClass = false;
  while (i < len) {
    const ch = src[i]!;
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      if (i + 1 < len && src[i + 1] !== "\n" && src[i + 1] !== "\r") {
        i += 2;
        continue;
      }
      return -1;
    }
    if (ch === "[" && !inClass) {
      inClass = true;
      i++;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      i++;
      continue;
    }
    if (ch === "/" && !inClass) {
      i++;
      while (i < len && /[a-z]/i.test(src[i]!)) i++;
      return i;
    }
    i++;
  }
  return -1;
}

function scanRustRawStringEnd(src: string, start: number): number {
  let i = start;
  if (src[i] === "b" && src[i + 1] === "r") i += 2;
  else if (src[i] === "r") i += 1;
  else return -1;
  if (start > 0 && /[A-Za-z0-9_]/.test(src[start - 1]!)) return -1;
  let hashes = 0;
  while (i < src.length && src[i] === "#") {
    hashes++;
    i++;
  }
  if (src[i] !== '"') return -1;
  const closing = `"${"#".repeat(hashes)}`;
  const closeIdx = src.indexOf(closing, i + 1);
  return closeIdx >= 0 ? closeIdx + closing.length : src.length;
}

function scanRustCharLiteralEnd(src: string, start: number): number {
  if (src[start] !== "'") return -1;
  const next = src[start + 1];
  if (!next || next === "\n" || next === "\r") return -1;
  if (next === "\\") {
    let i = start + 2;
    const limit = Math.min(src.length, start + 14);
    while (i < limit) {
      const ch = src[i]!;
      if (ch === "\n" || ch === "\r") return -1;
      if (ch === "'") return i + 1;
      i++;
    }
    return -1;
  }
  if (src[start + 2] === "'") return start + 3;
  return -1;
}

function maskSourceInternal(
  source: string,
  ext: string,
  options: { maskStrings: boolean; blankTemplateExpressions: boolean },
): string {
  const normExt = ext.toLowerCase();
  const isHashComment = HASH_COMMENT_EXTS.has(normExt);
  const supportsSlashComments = !NO_SLASH_COMMENT_EXTS.has(normExt);
  const supportsTripleQuotes = TRIPLE_QUOTE_EXTS.has(normExt);
  const isGo = normExt === ".go";
  const isRust = normExt === ".rs";
  const isJsTs = !normExt || JS_TS_EXTS.has(normExt);
  const supportsBacktick = isJsTs || isGo || normExt === ".sh" || normExt === ".bash";

  const emitLiteral = options.maskStrings ? blankSpan : copySpan;
  const len = source.length;
  const out: string[] = [];
  // Stack of active JS/TS `${ ... }` template interpolations (tracks brace depth & local paren stack).
  const templateFrames: Array<{ braceDepth: number; parenStack: boolean[]; braceIsObjectStack: boolean[] }> = [];
  const rootParenStack: boolean[] = [];
  const rootBraceIsObjectStack: boolean[] = [];
  let prevToken: JsPrevToken = "none";

  const activeParenStack = (): boolean[] =>
    templateFrames.length > 0 ? templateFrames[templateFrames.length - 1]!.parenStack : rootParenStack;
  const activeBraceStack = (): boolean[] =>
    templateFrames.length > 0 ? templateFrames[templateFrames.length - 1]!.braceIsObjectStack : rootBraceIsObjectStack;
  const isBlankingTemplateExpr = (): boolean =>
    options.maskStrings && options.blankTemplateExpressions && templateFrames.length > 0;
  const emitCodeChar = (c: string): void => {
    out.push(isBlankingTemplateExpr() && c !== "\n" && c !== "\r" ? " " : c);
  };
  const emitCodeSpan = (start: number, end: number): void => {
    if (isBlankingTemplateExpr()) blankSpan(out, source, start, end);
    else copySpan(out, source, start, end);
  };

  let i = 0;
  while (i < len) {
    const ch = source[i]!;

    // 1. Line comments
    if (supportsSlashComments && ch === "/" && source[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < len && source[i] !== "\n" && source[i] !== "\r") i++;
      blankSpan(out, source, start, i);
      continue;
    }
    if (isHashComment && ch === "#") {
      const start = i;
      i++;
      while (i < len && source[i] !== "\n" && source[i] !== "\r") i++;
      blankSpan(out, source, start, i);
      continue;
    }

    // 2. Block comments (/* ... */, nested for Rust)
    if (supportsSlashComments && ch === "/" && source[i + 1] === "*") {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (isRust && source[i] === "/" && source[i + 1] === "*") {
          depth++;
          i += 2;
          continue;
        }
        if (source[i] === "*" && source[i + 1] === "/") {
          depth--;
          i += 2;
          continue;
        }
        i++;
      }
      blankSpan(out, source, start, i);
      continue;
    }

    // 3. Rust raw strings r#"..."# / br#"..."#
    if (isRust && (ch === "r" || ch === "b")) {
      const rawEnd = scanRustRawStringEnd(source, i);
      if (rawEnd > i) {
        emitLiteral(out, source, i, rawEnd);
        i = rawEnd;
        continue;
      }
    }

    // 4. Triple-quoted strings (Python, Kotlin, Scala, Swift, Elixir)
    if (supportsTripleQuotes && (ch === '"' || ch === "'") && source[i + 1] === ch && source[i + 2] === ch) {
      const delim = ch.repeat(3);
      const start = i;
      i += 3;
      while (i < len) {
        if (source[i] === "\\") {
          i += Math.min(2, len - i);
          continue;
        }
        if (source.startsWith(delim, i)) {
          i += 3;
          break;
        }
        i++;
      }
      emitLiteral(out, source, start, i);
      continue;
    }

    // 5. Backtick strings / template literals
    if (supportsBacktick && ch === "`") {
      const start = i;
      i++;
      if (isGo) {
        // Go raw strings have no escape sequences.
        while (i < len && source[i] !== "`") i++;
        if (i < len) i++;
        emitLiteral(out, source, start, i);
        continue;
      }
      if (!isJsTs) {
        while (i < len) {
          if (source[i] === "\\") {
            i += Math.min(2, len - i);
            continue;
          }
          if (source[i] === "`") {
            i++;
            break;
          }
          i++;
        }
        emitLiteral(out, source, start, i);
        continue;
      }
      // JS/TS template literal: always track `${ ... }` interpolations on a stack so nested
      // backticks, strings, regexes, and comments inside `${ ... }` never terminate the outer
      // template early (even when `blankTemplateExpressions` is true).
      let segStart = start;
      let enteredExpr = false;
      while (i < len) {
        if (source[i] === "\\") {
          i += Math.min(2, len - i);
          continue;
        }
        if (source[i] === "`") {
          i++;
          emitLiteral(out, source, segStart, i);
          segStart = -1;
          break;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          emitLiteral(out, source, segStart, i + 2);
          i += 2;
          templateFrames.push({ braceDepth: 0, parenStack: [], braceIsObjectStack: [] });
          prevToken = "expr_punct";
          segStart = -1;
          break;
        }
        i++;
      }
      if (segStart >= 0 && segStart < i) {
        emitLiteral(out, source, segStart, i);
      }
      if (!enteredExpr) prevToken = "literal";
      continue;
    }

    // 6. Resume enclosing JS/TS template literal when `${ ... }` closes
    if (templateFrames.length > 0) {
      const topFrame = templateFrames[templateFrames.length - 1]!;
      if (ch === "{") {
        const isObj = isObjectLiteralBrace(prevToken);
        topFrame.braceDepth++;
        topFrame.braceIsObjectStack.push(isObj);
        emitCodeChar(ch);
        prevToken = isObj ? "expr_punct" : "stmt_boundary";
        i++;
        continue;
      }
      if (ch === "}") {
        if (topFrame.braceDepth > 0) {
          topFrame.braceDepth--;
          const wasObj = topFrame.braceIsObjectStack.pop() ?? false;
          emitCodeChar(ch);
          prevToken = wasObj ? "other" : "stmt_boundary";
          i++;
          continue;
        }
        // Matching closing brace for `${ ... }`: resume scanning enclosing template literal
        templateFrames.pop();
        let segStart = i;
        let enteredExpr = false;
        i++;
        while (i < len) {
          if (source[i] === "\\") {
            i += Math.min(2, len - i);
            continue;
          }
          if (source[i] === "`") {
            i++;
            emitLiteral(out, source, segStart, i);
            segStart = -1;
            break;
          }
          if (source[i] === "$" && source[i + 1] === "{") {
            emitLiteral(out, source, segStart, i + 2);
            i += 2;
            templateFrames.push({ braceDepth: 0, parenStack: [], braceIsObjectStack: [] });
            prevToken = "expr_punct";
            segStart = -1;
            break;
          }
          i++;
        }
        if (segStart >= 0 && segStart < i) {
          emitLiteral(out, source, segStart, i);
        }
        if (!enteredExpr) prevToken = "literal";
        continue;
      }
    }

    // 7. Single-quoted strings / char literals
    if (ch === "'") {
      if (isRust) {
        const charEnd = scanRustCharLiteralEnd(source, i);
        if (charEnd > i) {
          emitLiteral(out, source, i, charEnd);
          i = charEnd;
          continue;
        }
        out.push(ch);
        i++;
        continue;
      }
      const start = i;
      i++;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          i += Math.min(2, len - i);
          continue;
        }
        if (c === "'") {
          i++;
          break;
        }
        if (c === "\n" || c === "\r") break;
        i++;
      }
      emitLiteral(out, source, start, i);
      if (isJsTs) prevToken = "literal";
      continue;
    }

    // 8. Double-quoted strings
    if (ch === '"') {
      const start = i;
      i++;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          i += Math.min(2, len - i);
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        if (!isRust && (c === "\n" || c === "\r")) break;
        i++;
      }
      emitLiteral(out, source, start, i);
      if (isJsTs) prevToken = "literal";
      continue;
    }

    // 9. JS/TS regex literals & token tracking (for `if (ok) /regex/` vs `(a + b) / c`)
    if (isJsTs) {
      if (ch === "/" && source[i + 1] !== "/" && source[i + 1] !== "*" && canStartJsRegexFromToken(prevToken)) {
        const regexEnd = scanJsRegexEnd(source, i);
        if (regexEnd > i) {
          emitLiteral(out, source, i, regexEnd);
          prevToken = "literal";
          i = regexEnd;
          continue;
        }
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        emitCodeChar(ch);
        i++;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const start = i;
        i++;
        while (i < len && /[A-Za-z0-9_$]/.test(source[i]!)) i++;
        const word = source.slice(start, i);
        emitCodeSpan(start, i);
        if (prevToken === "dot") {
          prevToken = "ident";
        } else if (word === "for") {
          prevToken = "for_kw";
        } else if (word === "await" && prevToken === "for_kw") {
          prevToken = "condition_kw";
        } else if (CONDITION_PAREN_KEYWORDS.has(word)) {
          prevToken = "condition_kw";
        } else if (BLOCK_PRECEDING_KEYWORDS.has(word)) {
          prevToken = "block_kw";
        } else if (REGEX_PRECEDING_KEYWORDS.has(word)) {
          prevToken = "regex_kw";
        } else {
          prevToken = "ident";
        }
        continue;
      }
      if (ch === "(") {
        activeParenStack().push(prevToken === "condition_kw" || prevToken === "for_kw");
        emitCodeChar(ch);
        prevToken = "expr_punct";
        i++;
        continue;
      }
      if (ch === ")") {
        const wasCondition = activeParenStack().pop() ?? false;
        emitCodeChar(ch);
        prevToken = wasCondition ? "cond_close_paren" : "other_close_paren";
        i++;
        continue;
      }
      if (ch === ".") {
        emitCodeChar(ch);
        prevToken = "dot";
        i++;
        continue;
      }
      if ((ch === "+" && source[i + 1] === "+") || (ch === "-" && source[i + 1] === "-")) {
        emitCodeSpan(i, i + 2);
        prevToken = "other";
        i += 2;
        continue;
      }
      if (ch === "=" && source[i + 1] === ">") {
        emitCodeSpan(i, i + 2);
        prevToken = "arrow";
        i += 2;
        continue;
      }
      if (ch === "{") {
        const isObj = isObjectLiteralBrace(prevToken);
        activeBraceStack().push(isObj);
        emitCodeChar(ch);
        prevToken = isObj ? "expr_punct" : "stmt_boundary";
        i++;
        continue;
      }
      if (ch === "}") {
        const wasObj = activeBraceStack().pop() ?? false;
        emitCodeChar(ch);
        prevToken = wasObj ? "other" : "stmt_boundary";
        i++;
        continue;
      }
      if (ch === ";") {
        emitCodeChar(ch);
        prevToken = "stmt_boundary";
        i++;
        continue;
      }
      prevToken = "=[,!&|?:~^+-*%<>/".includes(ch) ? "expr_punct" : "other";
      emitCodeChar(ch);
      i++;
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join("");
}

/**
 * Blank out string literals, template literals, regex literals, and line/block comments
 * while preserving line breaks (`\n`/`\r`) 1:1 so every line number matches the original source.
 */
export function blankOutStringsAndComments(
  source: string,
  ext = "",
  options: { blankTemplateExpressions?: boolean } = {},
): string {
  return maskSourceInternal(source, ext, {
    maskStrings: true,
    blankTemplateExpressions: options.blankTemplateExpressions ?? false,
  });
}

/**
 * Strip only comments (`//`, `/* ... *\/`, `#`) while preserving strings/imports and 1:1 line breaks.
 */
export function stripCommentsOnly(source: string, ext = ""): string {
  return maskSourceInternal(source, ext, {
    maskStrings: false,
    blankTemplateExpressions: false,
  });
}
