// 1:1 line-preserving JS/TS state-machine lexer for codemode raw string literals:
//   r'''...''', r"""...""", r#+'''...'''#+, r#+"""..."""#+
// Tracks comments, strings, regex literals (with division disambiguation), and
// template literals with nested ${ ... } brace-depth stacks.

const REGEX_AFTER_KEYWORDS = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "yield", "await",
  "in", "instanceof", "of", "new", "else", "do", "export", "default",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

type TokenKind =
  | "start"
  | "punct_expr"
  | "punct_close"
  | "punct_control_close"
  | "dot"
  | "ident"
  | "keyword_expr"
  | "keyword_control"
  | "value";

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 0x80;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c >= 0x80;
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function canRegexFollow(kind: TokenKind): boolean {
  return kind === "start" || kind === "punct_expr" || kind === "punct_control_close" || kind === "keyword_expr" || kind === "keyword_control";
}

function normalizeRawBody(rawBody: string): string {
  // Empty multiline literal with closing delimiter on its own line (optional horizontal indent).
  if (/^\r?\n[ \t]*$/.test(rawBody)) return "";
  let body = rawBody;
  // Strip at most one immediate \r?\n right after the opening delimiter.
  if (body.startsWith("\r\n")) body = body.slice(2);
  else if (body.startsWith("\n")) body = body.slice(1);
  // Strip at most one \r?\n[ \t]* immediately preceding a closing delimiter on its own line.
  // Never auto-dedent interior body lines.
  const trailing = /\r?\n[ \t]*$/.exec(body);
  if (trailing) body = body.slice(0, trailing.index);
  return body;
}

function countLineTerminators(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\r") {
      count++;
      if (text[i + 1] === "\n") i++;
    } else if (ch === "\n") {
      count++;
    }
  }
  return count;
}

interface RawLiteralOpen {
  quote: "'" | '"';
  hashCount: number;
  bodyStart: number;
  closingDelim: string;
}

function matchRawLiteralOpen(code: string, pos: number): RawLiteralOpen | undefined {
  if (code[pos] !== "r") return undefined;
  let j = pos + 1;
  while (j < code.length && code[j] === "#") j++;
  const hashCount = j - (pos + 1);
  const q = code[j];
  if ((q === "'" || q === '"') && code[j + 1] === q && code[j + 2] === q) {
    return {
      quote: q,
      hashCount,
      bodyStart: j + 3,
      closingDelim: q.repeat(3) + "#".repeat(hashCount),
    };
  }
  return undefined;
}

/**
 * Transpile raw string literals (`r'''...'''`, `r"""..."""`, `r#+'''...'''#+`, `r#+"""..."""#+`)
 * into standard JS JSON string literals with exact 1:1 line-number preservation.
 */
export function transpileCodemodeRawLiterals(code: string): string {
  if (typeof code !== "string" || !code.includes("r")) return code;

  const len = code.length;
  let i = 0;
  let line = 1;
  let out = "";
  let prevToken: TokenKind = "start";

  // Stack of `{` brace depths inside active `${ ... }` template interpolations.
  const templateBraceDepths: number[] = [];
  // Stack tracking whether each `(` followed a control keyword (if/while/for/with).
  const parenIsControl: boolean[] = [];
  // Stack tracking whether each non-template `{` opened a statement block (true) vs object literal (false).
  const braceIsBlock: boolean[] = [];

  const advanceNewline = (idx: number): number => {
    if (code[idx] === "\r") {
      line++;
      return code[idx + 1] === "\n" ? 2 : 1;
    }
    if (code[idx] === "\n") {
      line++;
      return 1;
    }
    return 0;
  };

  // Scan template literal text starting immediately after `` ` `` or a closing `}` of `${...}`.
  // Returns the new index in `code`. If it hits `${`, pushes a new interpolation onto
  // `templateBraceDepths` and returns so the main code loop handles the expression.
  const scanTemplateChunk = (startIdx: number): number => {
    let idx = startIdx;
    while (idx < len) {
      const ch = code[idx]!;
      if (ch === "\\") {
        out += ch;
        idx++;
        if (idx < len) {
          const nlStep = advanceNewline(idx);
          if (nlStep > 0) {
            out += code.slice(idx, idx + nlStep);
            idx += nlStep;
          } else {
            out += code[idx]!;
            idx++;
          }
        }
        continue;
      }
      if (ch === "`") {
        out += ch;
        prevToken = "value";
        return idx + 1;
      }
      if (ch === "$" && code[idx + 1] === "{") {
        out += "${";
        templateBraceDepths.push(0);
        prevToken = "punct_expr";
        return idx + 2;
      }
      const nlStep = advanceNewline(idx);
      if (nlStep > 0) {
        out += code.slice(idx, idx + nlStep);
        idx += nlStep;
        continue;
      }
      out += ch;
      idx++;
    }
    // Unterminated template literal: leave as-is for the JS engine to report.
    return idx;
  };

  while (i < len) {
    const ch = code[i]!;

    // Whitespace & line terminators
    if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || ch === "\uFEFF") {
      out += ch;
      i++;
      continue;
    }
    const nlStep = advanceNewline(i);
    if (nlStep > 0) {
      out += code.slice(i, i + nlStep);
      i += nlStep;
      continue;
    }

    // Line comment: // ...
    if (ch === "/" && code[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < len && code[i] !== "\n" && code[i] !== "\r") i++;
      out += code.slice(start, i);
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && code[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < len) {
        if (code[i] === "*" && code[i + 1] === "/") {
          i += 2;
          break;
        }
        const step = advanceNewline(i);
        if (step > 0) i += step;
        else i++;
      }
      out += code.slice(start, i);
      continue;
    }

    // Regex literal vs division operator
    if (ch === "/") {
      if (canRegexFollow(prevToken)) {
        const start = i;
        i++; // consume opening /
        let inCharClass = false;
        while (i < len) {
          const rc = code[i]!;
          if (rc === "\\") {
            i++;
            if (i < len && code[i] !== "\n" && code[i] !== "\r") i++;
            continue;
          }
          if (rc === "\n" || rc === "\r") {
            // Unterminated regex on line; stop here and let JS parser report.
            break;
          }
          if (rc === "[") {
            inCharClass = true;
            i++;
            continue;
          }
          if (rc === "]" && inCharClass) {
            inCharClass = false;
            i++;
            continue;
          }
          if (rc === "/" && !inCharClass) {
            i++;
            while (i < len && isIdentPart(code[i]!)) i++;
            break;
          }
          i++;
        }
        out += code.slice(start, i);
        prevToken = "value";
        continue;
      }
      // Division operator (/ or /=)
      if (code[i + 1] === "=") {
        out += "/=";
        i += 2;
      } else {
        out += "/";
        i++;
      }
      prevToken = "punct_expr";
      continue;
    }

    // Single- or double-quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const sc = code[i]!;
        if (sc === "\\") {
          i++;
          if (i < len) {
            const step = advanceNewline(i);
            i += step > 0 ? step : 1;
          }
          continue;
        }
        if (sc === quote) {
          i++;
          break;
        }
        const step = advanceNewline(i);
        if (step > 0) {
          // Unterminated string at newline; let JS parser report.
          i += step;
          break;
        }
        i++;
      }
      out += code.slice(start, i);
      prevToken = "value";
      continue;
    }

    // Template literal
    if (ch === "`") {
      out += "`";
      i = scanTemplateChunk(i + 1);
      continue;
    }

    // Closing brace: may close a template ${ ... } interpolation!
    if (ch === "}") {
      out += "}";
      i++;
      if (templateBraceDepths.length > 0) {
        const depth = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (depth === 0) {
          templateBraceDepths.pop();
          i = scanTemplateChunk(i);
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
      }
      const wasBlock = braceIsBlock.length > 0 ? braceIsBlock.pop()! : true;
      prevToken = wasBlock ? "punct_expr" : "punct_close";
      continue;
    }

    // Opening brace
    if (ch === "{") {
      out += "{";
      i++;
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]!++;
      }
      // Object literal follows expression-expecting punctuators/keywords; block follows control/ident/start.
      const isBlock = prevToken === "start" || prevToken === "ident" || prevToken === "keyword_control" || prevToken === "punct_control_close" || prevToken === "punct_close";
      braceIsBlock.push(isBlock);
      prevToken = "punct_expr";
      continue;
    }

    // Parentheses (for `if (x) /re/` vs `(a + b) / 2` disambiguation)
    if (ch === "(") {
      out += "(";
      i++;
      parenIsControl.push(prevToken === "keyword_control");
      prevToken = "punct_expr";
      continue;
    }
    if (ch === ")") {
      out += ")";
      i++;
      const wasControl = parenIsControl.length > 0 ? parenIsControl.pop()! : false;
      prevToken = wasControl ? "punct_control_close" : "punct_close";
      continue;
    }
    if (ch === "[") {
      out += "[";
      i++;
      prevToken = "punct_expr";
      continue;
    }
    if (ch === "]") {
      out += "]";
      i++;
      prevToken = "punct_close";
      continue;
    }

    // Dot / optional chaining / spread
    if (ch === ".") {
      if (code[i + 1] === "." && code[i + 2] === ".") {
        out += "...";
        i += 3;
        prevToken = "punct_expr";
        continue;
      }
      if (i + 1 < len && isDigit(code[i + 1]!)) {
        // Fractional numeric literal like .5
        const start = i;
        i++;
        while (i < len && (isIdentPart(code[i]!) || code[i] === ".")) i++;
        out += code.slice(start, i);
        prevToken = "value";
        continue;
      }
      out += ".";
      i++;
      prevToken = "dot";
      continue;
    }

    // Optional chaining ?.
    if (ch === "?" && code[i + 1] === "." && (i + 2 >= len || !isDigit(code[i + 2]!))) {
      out += "?.";
      i += 2;
      prevToken = "dot";
      continue;
    }

    // Numeric literal
    if (isDigit(ch)) {
      const start = i;
      i++;
      while (i < len) {
        const nc = code[i]!;
        if ((nc === "e" || nc === "E") && (code[i + 1] === "+" || code[i + 1] === "-")) {
          i += 2;
          continue;
        }
        if (isIdentPart(nc) || nc === ".") {
          i++;
          continue;
        }
        break;
      }
      out += code.slice(start, i);
      prevToken = "value";
      continue;
    }

    // Identifier, keyword, or raw string literal r'''...''' / r"""...""" / r#+'''...'''#+
    if (isIdentStart(ch)) {
      if (ch === "r" && prevToken !== "dot") {
        const rawOpen = matchRawLiteralOpen(code, i);
        if (rawOpen) {
          const startLine = line;
          const closeIdx = code.indexOf(rawOpen.closingDelim, rawOpen.bodyStart);
          if (closeIdx < 0) {
            throw new SyntaxError(`Unterminated raw literal opened at line ${startLine}`);
          }
          const rawBody = code.slice(rawOpen.bodyStart, closeIdx);
          const newlineCount = countLineTerminators(rawBody);
          line += newlineCount;
          const normalizedBody = normalizeRawBody(rawBody);
          const encoded = JSON.stringify(normalizedBody)
            .replace(/\u2028/g, "\\u2028")
            .replace(/\u2029/g, "\\u2029");
          out += newlineCount > 0 ? `${encoded}/*${"\n".repeat(newlineCount)}*/` : encoded;
          i = closeIdx + rawOpen.closingDelim.length;
          prevToken = "value";
          continue;
        }
      }
      const start = i;
      i++;
      while (i < len && isIdentPart(code[i]!)) i++;
      const word = code.slice(start, i);
      out += word;
      if (prevToken === "dot") {
        prevToken = "ident";
      } else if (CONTROL_PAREN_KEYWORDS.has(word)) {
        prevToken = "keyword_control";
      } else if (REGEX_AFTER_KEYWORDS.has(word)) {
        prevToken = "keyword_expr";
      } else if (word === "true" || word === "false" || word === "null" || word === "this" || word === "super") {
        prevToken = "value";
      } else {
        prevToken = "ident";
      }
      continue;
    }

    // ++ and -- (postfix keeps value/division; prefix expects expression)
    if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
      out += ch + ch;
      i += 2;
      if (prevToken === "ident" || prevToken === "value" || prevToken === "punct_close") {
        prevToken = "value";
      } else {
        prevToken = "punct_expr";
      }
      continue;
    }

    // Arrow =>
    if (ch === "=" && code[i + 1] === ">") {
      out += "=>";
      i += 2;
      prevToken = "punct_expr";
      continue;
    }

    // All other punctuators / operators
    out += ch;
    i++;
    prevToken = "punct_expr";
  }

  return out;
}
