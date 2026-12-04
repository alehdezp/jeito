// Fail-closed <5ms AST import-safety classifier & workspace library discovery for V8 `ws.*`.
// Uses the real TypeScript parser (`ts.createSourceFile`, pure lex+parse — no type-checker)
// to verify zero unguarded top-level side effects (transitively across local relative imports).
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { isSecretWorkspacePath } from "./secret-redactor.ts";

export interface WorkspaceLibViolation {
  file: string;
  line: number;
  reason: string;
  snippet: string;
}

export interface WorkspaceLibInfo {
  stem: string;
  relPath: string;
  absPath: string;
  exports: string[];
  importSafe: boolean;
  reason?: string;
  violation?: WorkspaceLibViolation;
  elapsedMs: number;
}

export interface WorkspaceLibDiscoveryResult {
  cwd: string;
  candidates: WorkspaceLibInfo[];
  safeLibs: WorkspaceLibInfo[];
  unsafeLibs: WorkspaceLibInfo[];
  elapsedMs: number;
}

const SCAN_DIRS = [".", "apply", "scripts", "lib", "src/lib"] as const;
const ALLOWED_EXTS = new Set([".mjs", ".ts", ".js"]);
const DEFAULT_MAX_CANDIDATES = 25;
const MAX_FILE_BYTES = 512 * 1024;

const TEST_FILE_RE = /^(?:test[_.-]|spec[_.-])|\.(?:test|spec)\.[^.]+$/i;
const CONFIG_FILE_RE =
  /^(?:eslint|prettier|vitest|jest|vite|webpack|rollup|babel|postcss|tailwind|tsconfig|jsconfig|next|nuxt|svelte|astro|playwright|cypress|drizzle|prisma|turbo|commitlint|lint-staged|nodemon|tsup|esbuild|biome)(?:\.config)?\.[^.]+$|\.config\.[^.]+$/i;

const PURE_PATH_FNS = new Set([
  "join",
  "resolve",
  "dirname",
  "basename",
  "extname",
  "normalize",
  "relative",
  "format",
  "parse",
  "isAbsolute",
]);
const PURE_URL_FNS = new Set(["fileURLToPath", "pathToFileURL"]);
const PURE_OS_FNS = new Set(["homedir", "tmpdir", "platform", "arch", "type", "release", "endianness"]);

const PURE_GLOBAL_CONSTRUCTORS = new Set([
  "Set",
  "Map",
  "WeakSet",
  "WeakMap",
  "RegExp",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "ArrayBuffer",
  "Error",
  "TypeError",
  "RangeError",
]);

const PURE_GLOBAL_FNS = new Set([
  "Boolean",
  "Number",
  "String",
  "BigInt",
  "Symbol",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURI",
  "encodeURIComponent",
  "decodeURI",
  "decodeURIComponent",
]);

const PURE_STATIC_CALLS: Record<string, Set<string>> = {
  Object: new Set(["freeze", "seal", "create", "fromEntries", "keys", "values", "entries", "is", "hasOwn"]),
  Array: new Set(["from", "isArray", "of"]),
  Math: new Set([
    "abs", "acos", "acosh", "asin", "asinh", "atan", "atan2", "atanh", "cbrt", "ceil", "clz32",
    "cos", "cosh", "exp", "expm1", "floor", "fround", "hypot", "imul", "log", "log10", "log1p",
    "log2", "max", "min", "pow", "round", "sign", "sin", "sinh", "sqrt", "tan", "tanh", "trunc",
  ]),
  Number: new Set(["isFinite", "isInteger", "isNaN", "isSafeInteger", "parseFloat", "parseInt"]),
  String: new Set(["fromCharCode", "fromCodePoint", "raw"]),
  Symbol: new Set(["for", "keyFor"]),
  JSON: new Set(["parse", "stringify"]),
  Buffer: new Set(["from", "alloc", "allocUnsafe", "byteLength", "concat", "isBuffer"]),
};
PURE_STATIC_CALLS.Promise = new Set(["resolve"]);

const PURE_VALUE_METHODS = new Set([
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "split",
  "join",
  "slice",
  "substring",
  "concat",
  "flat",
  "padStart",
  "padEnd",
  "repeat",
  "startsWith",
  "endsWith",
  "includes",
  "indexOf",
  "lastIndexOf",
  "charAt",
  "charCodeAt",
  "toString",
]);

const PURE_CALLBACK_METHODS = new Set(["map", "filter", "flatMap"]);

const PURE_BINARY_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.InstanceOfKeyword,
]);

interface PureImportAliases {
  pathFns: Map<string, string>; // localName -> canonical path fn
  urlFns: Map<string, string>;  // localName -> canonical url fn
  osFns: Map<string, string>;   // localName -> canonical os fn
  pathNamespaces: Set<string>;
  urlNamespaces: Set<string>;
  osNamespaces: Set<string>;
}

interface SingleFileAnalysis {
  absPath: string;
  mtimeMs: number;
  size: number;
  exports: string[];
  hasStarExport: boolean;
  starExportSpecs: string[];
  relativeImports: Array<{ specifier: string; line: number; snippet: string }>;
  ownViolation?: WorkspaceLibViolation;
}

const SINGLE_FILE_CACHE = new Map<string, SingleFileAnalysis>();

function unwrapParensAndTypes(node: ts.Expression): ts.Expression {
  let cur = node;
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

function getLineAndSnippet(sf: ts.SourceFile, node: ts.Node): { line: number; snippet: string } {
  const pos = node.getStart(sf, false);
  const { line } = sf.getLineAndCharacterOfPosition(pos);
  const lineStarts = sf.getLineStarts();
  const start = lineStarts[line] ?? 0;
  const end = line + 1 < lineStarts.length ? lineStarts[line + 1]! : sf.text.length;
  const rawLine = sf.text.slice(start, end).replace(/[\r\n]+$/, "").trim();
  const snippet = rawLine.length > 140 ? `${rawLine.slice(0, 137)}...` : rawLine;
  return { line: line + 1, snippet };
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === kind));
}

function collectBindingNames(name: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(el.name, out);
      }
    }
  }
}

function isImportMetaProp(expr: ts.Expression, propName: string): boolean {
  const e = unwrapParensAndTypes(expr);
  return (
    ts.isPropertyAccessExpression(e)
    && ts.isMetaProperty(e.expression)
    && e.expression.keywordToken === ts.SyntaxKind.ImportKeyword
    && e.expression.name.text === "meta"
    && e.name.text === propName
  );
}

function isProcessArgv1(expr: ts.Expression): boolean {
  const e = unwrapParensAndTypes(expr);
  if (!ts.isElementAccessExpression(e)) return false;
  const arg = unwrapParensAndTypes(e.argumentExpression);
  if (!ts.isNumericLiteral(arg) || arg.text !== "1") return false;
  const target = unwrapParensAndTypes(e.expression);
  return (
    ts.isPropertyAccessExpression(target)
    && ts.isIdentifier(target.expression)
    && target.expression.text === "process"
    && target.name.text === "argv"
  );
}

function isPureImportCall(
  expr: ts.CallExpression,
  aliases: PureImportAliases,
): { family: "path" | "url" | "os"; fn: string } | null {
  const callee = unwrapParensAndTypes(expr.expression);
  if (ts.isIdentifier(callee)) {
    const p = aliases.pathFns.get(callee.text);
    if (p) return { family: "path", fn: p };
    const u = aliases.urlFns.get(callee.text);
    if (u) return { family: "url", fn: u };
    const o = aliases.osFns.get(callee.text);
    if (o) return { family: "os", fn: o };
    return null;
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    const ns = callee.expression.text;
    const fn = callee.name.text;
    if (aliases.pathNamespaces.has(ns) && PURE_PATH_FNS.has(fn)) return { family: "path", fn };
    if (aliases.urlNamespaces.has(ns) && PURE_URL_FNS.has(fn)) return { family: "url", fn };
    if (aliases.osNamespaces.has(ns) && PURE_OS_FNS.has(fn)) return { family: "os", fn };
  }
  return null;
}

function isArgv1PathExpr(expr: ts.Expression, aliases: PureImportAliases): boolean {
  const e = unwrapParensAndTypes(expr);
  if (isProcessArgv1(e)) return true;
  if (ts.isCallExpression(e) && e.arguments.length === 1) {
    const pureCall = isPureImportCall(e, aliases);
    if (pureCall && pureCall.family === "path" && (pureCall.fn === "resolve" || pureCall.fn === "normalize")) {
      return isArgv1PathExpr(e.arguments[0]!, aliases);
    }
    const callee = unwrapParensAndTypes(e.expression);
    if (ts.isIdentifier(callee) && callee.text === "String") {
      return isArgv1PathExpr(e.arguments[0]!, aliases);
    }
  }
  return false;
}

function isMetaFilePathExpr(expr: ts.Expression, aliases: PureImportAliases): boolean {
  const e = unwrapParensAndTypes(expr);
  if (isImportMetaProp(e, "filename")) return true;
  if (ts.isCallExpression(e) && e.arguments.length === 1) {
    const pureCall = isPureImportCall(e, aliases);
    if (pureCall && pureCall.family === "url" && pureCall.fn === "fileURLToPath") {
      return isImportMetaProp(e.arguments[0]!, "url");
    }
    if (pureCall && pureCall.family === "path" && (pureCall.fn === "resolve" || pureCall.fn === "normalize")) {
      return isMetaFilePathExpr(e.arguments[0]!, aliases);
    }
  }
  return false;
}

function isArgv1FileUrlExpr(expr: ts.Expression, aliases: PureImportAliases): boolean {
  const e = unwrapParensAndTypes(expr);
  if (ts.isPropertyAccessExpression(e) && e.name.text === "href") {
    const base = unwrapParensAndTypes(e.expression);
    if (ts.isCallExpression(base) && base.arguments.length === 1) {
      const pureCall = isPureImportCall(base, aliases);
      if (pureCall && pureCall.family === "url" && pureCall.fn === "pathToFileURL") {
        return isArgv1PathExpr(base.arguments[0]!, aliases);
      }
    }
  }
  if (ts.isCallExpression(e) && e.arguments.length === 1) {
    const callee = unwrapParensAndTypes(e.expression);
    if (ts.isIdentifier(callee) && callee.text === "String") {
      const inner = unwrapParensAndTypes(e.arguments[0]!);
      if (ts.isCallExpression(inner) && inner.arguments.length === 1) {
        const pureCall = isPureImportCall(inner, aliases);
        if (pureCall && pureCall.family === "url" && pureCall.fn === "pathToFileURL") {
          return isArgv1PathExpr(inner.arguments[0]!, aliases);
        }
      }
    }
  }
  return false;
}

function isPureClassLike(node: ts.ClassLikeDeclaration, aliases: PureImportAliases): boolean {
  const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
  if (decorators && decorators.length > 0) return false;
  if (node.heritageClauses) {
    for (const hc of node.heritageClauses) {
      if (hc.token === ts.SyntaxKind.ExtendsKeyword) {
        for (const t of hc.types) {
          if (!isPureExpr(t.expression, aliases)) return false;
        }
      }
    }
  }
  for (const member of node.members) {
    const mDecs = ts.canHaveDecorators(member) ? ts.getDecorators(member) : undefined;
    if (mDecs && mDecs.length > 0) return false;
    if (ts.isClassStaticBlockDeclaration(member)) return false;
    if (ts.isPropertyDeclaration(member) && hasModifier(member, ts.SyntaxKind.StaticKeyword)) {
      if (member.initializer && !isPureExpr(member.initializer, aliases)) return false;
    }
  }
  return true;
}

function isPureExpr(node: ts.Expression, aliases: PureImportAliases): boolean {
  const e = unwrapParensAndTypes(node);

  // Literals & primitives
  if (
    ts.isStringLiteral(e)
    || ts.isNoSubstitutionTemplateLiteral(e)
    || ts.isNumericLiteral(e)
    || ts.isBigIntLiteral(e)
    || ts.isRegularExpressionLiteral(e)
    || e.kind === ts.SyntaxKind.TrueKeyword
    || e.kind === ts.SyntaxKind.FalseKeyword
    || e.kind === ts.SyntaxKind.NullKeyword
    || e.kind === ts.SyntaxKind.ThisKeyword
  ) {
    return true;
  }

  // Identifiers (constants, imported references, undefined, NaN, Infinity)
  if (ts.isIdentifier(e)) return true;

  // Meta property (import.meta)
  if (ts.isMetaProperty(e)) return true;

  // Function & arrow expressions (do not execute at import time)
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return true;

  // Class expressions (only if no static blocks / impure static fields)
  if (ts.isClassExpression(e)) return isPureClassLike(e, aliases);

  // Template literals
  if (ts.isTemplateExpression(e)) {
    return e.templateSpans.every((span) => isPureExpr(span.expression, aliases));
  }

  // Array literals
  if (ts.isArrayLiteralExpression(e)) {
    return e.elements.every((el) => {
      if (ts.isOmittedExpression(el)) return true;
      if (ts.isSpreadElement(el)) return isPureExpr(el.expression, aliases);
      return isPureExpr(el, aliases);
    });
  }

  // Object literals
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.every((prop) => {
      if (ts.isShorthandPropertyAssignment(prop)) return true;
      if (ts.isSpreadAssignment(prop)) return isPureExpr(prop.expression, aliases);
      if (ts.isPropertyAssignment(prop)) {
        if (ts.isComputedPropertyName(prop.name) && !isPureExpr(prop.name.expression, aliases)) return false;
        return isPureExpr(prop.initializer, aliases);
      }
      if (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
        if (ts.isComputedPropertyName(prop.name) && !isPureExpr(prop.name.expression, aliases)) return false;
        return true;
      }
      return false;
    });
  }

  // Prefix unary (reject ++ / -- mutation)
  if (ts.isPrefixUnaryExpression(e)) {
    if (e.operator === ts.SyntaxKind.PlusPlusToken || e.operator === ts.SyntaxKind.MinusMinusToken) return false;
    return isPureExpr(e.operand, aliases);
  }
  if (ts.isTypeOfExpression(e) || ts.isVoidExpression(e)) {
    return isPureExpr(e.expression, aliases);
  }

  // Binary expressions (strictly non-mutating ops)
  if (ts.isBinaryExpression(e)) {
    if (!PURE_BINARY_OPS.has(e.operatorToken.kind)) return false;
    return isPureExpr(e.left, aliases) && isPureExpr(e.right, aliases);
  }

  // Ternary
  if (ts.isConditionalExpression(e)) {
    return isPureExpr(e.condition, aliases) && isPureExpr(e.whenTrue, aliases) && isPureExpr(e.whenFalse, aliases);
  }

  // Property / Element read (e.g., process.env.FOO, import.meta.url, obj.prop, arr[0])
  if (ts.isPropertyAccessExpression(e)) {
    return isPureExpr(e.expression, aliases);
  }
  if (ts.isElementAccessExpression(e)) {
    return isPureExpr(e.expression, aliases) && isPureExpr(e.argumentExpression, aliases);
  }

  // `new` expressions: strictly whitelisted pure built-in constructors
  if (ts.isNewExpression(e)) {
    const callee = unwrapParensAndTypes(e.expression);
    if (!ts.isIdentifier(callee) || !PURE_GLOBAL_CONSTRUCTORS.has(callee.text)) return false;
    return (e.arguments ?? []).every((a) =>
      ts.isSpreadElement(a) ? isPureExpr(a.expression, aliases) : isPureExpr(a, aliases),
    );
  }

  // Call expressions: strictly fail-closed whitelist
  if (ts.isCallExpression(e)) {
    const argsOk = e.arguments.every((a) =>
      ts.isSpreadElement(a) ? isPureExpr(a.expression, aliases) : isPureExpr(a, aliases),
    );
    if (!argsOk) return false;

    // 1. Whitelisted pure node:path / node:url / node:os helpers
    if (isPureImportCall(e, aliases)) return true;

    const callee = unwrapParensAndTypes(e.expression);
    // 2. Whitelisted pure global functions
    if (ts.isIdentifier(callee) && PURE_GLOBAL_FNS.has(callee.text)) return true;

    // 3. Whitelisted pure static methods (Object.freeze, Math.max, Array.from, JSON.parse, Buffer.from, etc.)
    if (ts.isPropertyAccessExpression(callee)) {
      const recv = unwrapParensAndTypes(callee.expression);
      const method = callee.name.text;
      if (ts.isIdentifier(recv)) {
        const staticSet = PURE_STATIC_CALLS[recv.text];
        if (staticSet?.has(method)) return true;
      }
      // 4. Whitelisted pure value methods on pure receivers (e.g. "a,b".split(","), lines.join("\n"))
      if (PURE_VALUE_METHODS.has(method) && isPureExpr(recv, aliases)) {
        return true;
      }
      // 5. Whitelisted pure array transforms with a single pure concise-body arrow callback (e.g. arr.map(([k]) => k))
      if (
        PURE_CALLBACK_METHODS.has(method)
        && e.arguments.length === 1
        && isPureExpr(recv, aliases)
      ) {
        const cb = unwrapParensAndTypes(e.arguments[0]!);
        if (ts.isArrowFunction(cb) && !ts.isBlock(cb.body) && isPureExpr(cb.body, aliases)) {
          return true;
        }
      }
    }
    return false;
  }

  // Everything else (AwaitExpression, YieldExpression, DeleteExpression, PostfixUnary, TaggedTemplate, etc.): fail closed!
  return false;
}

function isCliGuardExpr(
  node: ts.Expression,
  aliases: PureImportAliases,
  cliGuardBindings: Set<string>,
): boolean {
  const e = unwrapParensAndTypes(node);

  // 1. import.meta.main
  if (isImportMetaProp(e, "main")) return true;

  // 2. Const binding already proven to be a strict CLI guard
  if (ts.isIdentifier(e) && cliGuardBindings.has(e.text)) return true;

  // 3. Boolean(guard) or !!guard
  if (ts.isCallExpression(e) && e.arguments.length === 1) {
    const callee = unwrapParensAndTypes(e.expression);
    if (ts.isIdentifier(callee) && callee.text === "Boolean") {
      return isCliGuardExpr(e.arguments[0]!, aliases, cliGuardBindings);
    }
  }
  if (
    ts.isPrefixUnaryExpression(e)
    && e.operator === ts.SyntaxKind.ExclamationToken
    && ts.isPrefixUnaryExpression(unwrapParensAndTypes(e.operand))
    && (unwrapParensAndTypes(e.operand) as ts.PrefixUnaryExpression).operator === ts.SyntaxKind.ExclamationToken
  ) {
    return isCliGuardExpr((unwrapParensAndTypes(e.operand) as ts.PrefixUnaryExpression).operand, aliases, cliGuardBindings);
  }

  // 4. Strict equality checks:
  //    process.argv[1] === fileURLToPath(import.meta.url)
  //    resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  //    import.meta.url === pathToFileURL(resolve(process.argv[1])).href
  if (ts.isBinaryExpression(e)) {
    const op = e.operatorToken.kind;
    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) {
      const l = e.left;
      const r = e.right;
      if (
        (isArgv1PathExpr(l, aliases) && isMetaFilePathExpr(r, aliases))
        || (isMetaFilePathExpr(l, aliases) && isArgv1PathExpr(r, aliases))
      ) {
        return true;
      }
      if (
        (isImportMetaProp(l, "url") && isArgv1FileUrlExpr(r, aliases))
        || (isArgv1FileUrlExpr(l, aliases) && isImportMetaProp(r, "url"))
      ) {
        return true;
      }
    }
    // 5. Conjunction: `process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)`
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      if (isPureExpr(e.left, aliases) && isCliGuardExpr(e.right, aliases, cliGuardBindings)) return true;
      if (isCliGuardExpr(e.left, aliases, cliGuardBindings) && isPureExpr(e.right, aliases)) return true;
    }
  }

  return false;
}

function scriptKindForPath(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return ts.ScriptKind.TS;
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function analyzeSingleFile(absPath: string, relForReport: string): SingleFileAnalysis {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(absPath);
  } catch (err) {
    return {
      absPath,
      mtimeMs: 0,
      size: 0,
      exports: [],
      hasStarExport: false,
      starExportSpecs: [],
      relativeImports: [],
      ownViolation: {
        file: relForReport,
        line: 1,
        reason: `Unreadable file: ${err instanceof Error ? err.message : String(err)}`,
        snippet: "",
      },
    };
  }
  const cached = SINGLE_FILE_CACHE.get(absPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached;
  }
  if (st.size > MAX_FILE_BYTES) {
    const res: SingleFileAnalysis = {
      absPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      exports: [],
      hasStarExport: false,
      starExportSpecs: [],
      relativeImports: [],
      ownViolation: {
        file: relForReport,
        line: 1,
        reason: `File exceeds ${Math.round(MAX_FILE_BYTES / 1024)}KB import-safety inspection cap`,
        snippet: "",
      },
    };
    SINGLE_FILE_CACHE.set(absPath, res);
    return res;
  }

  const source = readFileSync(absPath, "utf8");
  const sf = ts.createSourceFile(absPath, source, ts.ScriptTarget.Latest, true, scriptKindForPath(absPath));
  const parseDiags = (sf as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics;
  if (Array.isArray(parseDiags) && parseDiags.length > 0) {
    const d = parseDiags[0]!;
    const pos = typeof d.start === "number" ? d.start : 0;
    const { line } = sf.getLineAndCharacterOfPosition(pos);
    const res: SingleFileAnalysis = {
      absPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      exports: [],
      hasStarExport: false,
      starExportSpecs: [],
      relativeImports: [],
      ownViolation: {
        file: relForReport,
        line: line + 1,
        reason: `Syntax error: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
        snippet: (source.split(/\r?\n/)[line] ?? "").trim().slice(0, 140),
      },
    };
    SINGLE_FILE_CACHE.set(absPath, res);
    return res;
  }

  const aliases: PureImportAliases = {
    pathFns: new Map(),
    urlFns: new Map(),
    osFns: new Map(),
    pathNamespaces: new Set(),
    urlNamespaces: new Set(),
    osNamespaces: new Set(),
  };
  const cliGuardBindings = new Set<string>();
  const exportsList: string[] = [];
  const relativeImports: Array<{ specifier: string; line: number; snippet: string }> = [];
  const starExportSpecs: string[] = [];
  let hasStarExport = false;
  let ownViolation: WorkspaceLibViolation | undefined;

  const failAt = (node: ts.Node, reason: string) => {
    if (ownViolation) return;
    const { line, snippet } = getLineAndSnippet(sf, node);
    ownViolation = { file: relForReport, line, reason, snippet };
  };

  for (const stmt of sf.statements) {
    // 1. Imports
    if (ts.isImportDeclaration(stmt)) {
      const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";
      if (!stmt.importClause) {
        failAt(stmt, `Unguarded side-effect import "${spec}"`);
        break;
      }
      if (stmt.importClause.isTypeOnly) continue;

      const canonicalMod = spec.startsWith("node:") ? spec.slice(5) : spec;
      const registerBuiltin = (family: "path" | "url" | "os", pureSet: Set<string>) => {
        const clause = stmt.importClause!;
        if (clause.name) {
          if (family === "path") aliases.pathNamespaces.add(clause.name.text);
          else if (family === "url") aliases.urlNamespaces.add(clause.name.text);
          else aliases.osNamespaces.add(clause.name.text);
        }
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) {
          if (family === "path") aliases.pathNamespaces.add(nb.name.text);
          else if (family === "url") aliases.urlNamespaces.add(nb.name.text);
          else aliases.osNamespaces.add(nb.name.text);
        } else if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            if (el.isTypeOnly) continue;
            const orig = (el.propertyName ?? el.name).text;
            const local = el.name.text;
            if (!pureSet.has(orig)) continue;
            if (family === "path") aliases.pathFns.set(local, orig);
            else if (family === "url") aliases.urlFns.set(local, orig);
            else aliases.osFns.set(local, orig);
          }
        }
      };

      if (canonicalMod === "path" || canonicalMod === "path/posix" || canonicalMod === "path/win32") {
        registerBuiltin("path", PURE_PATH_FNS);
      } else if (canonicalMod === "url") {
        registerBuiltin("url", PURE_URL_FNS);
      } else if (canonicalMod === "os") {
        registerBuiltin("os", PURE_OS_FNS);
      } else if (spec.startsWith("./") || spec.startsWith("../")) {
        const { line, snippet } = getLineAndSnippet(sf, stmt);
        relativeImports.push({ specifier: spec, line, snippet });
      }
      continue;
    }

    // 2. Re-exports & export lists
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      const spec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";
      if (spec && (spec.startsWith("./") || spec.startsWith("../"))) {
        const { line, snippet } = getLineAndSnippet(sf, stmt);
        relativeImports.push({ specifier: spec, line, snippet });
      }
      if (!stmt.exportClause) {
        hasStarExport = true;
        if (spec) starExportSpecs.push(spec);
      } else if (ts.isNamespaceExport(stmt.exportClause)) {
        exportsList.push(stmt.exportClause.name.text);
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (!el.isTypeOnly) exportsList.push(el.name.text);
        }
      }
      continue;
    }

    // 3. Type-only / empty declarations
    if (
      ts.isInterfaceDeclaration(stmt)
      || ts.isTypeAliasDeclaration(stmt)
      || ts.isEmptyStatement(stmt)
    ) {
      continue;
    }

    // 4. Function declarations (always import-safe)
    if (ts.isFunctionDeclaration(stmt)) {
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) {
          exportsList.push(stmt.name?.text ?? "default");
        } else if (stmt.name) {
          exportsList.push(stmt.name.text);
        }
      }
      continue;
    }

    // 5. Class declarations
    if (ts.isClassDeclaration(stmt)) {
      if (!isPureClassLike(stmt, aliases)) {
        failAt(stmt, `Class "${stmt.name?.text ?? "anonymous"}" has non-pure static initializer, static block, or decorator`);
        break;
      }
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        if (hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)) {
          exportsList.push(stmt.name?.text ?? "default");
        } else if (stmt.name) {
          exportsList.push(stmt.name.text);
        }
      }
      continue;
    }

    // 6. Enum declarations
    if (ts.isEnumDeclaration(stmt)) {
      const ok = stmt.members.every((m) => !m.initializer || isPureExpr(m.initializer, aliases));
      if (!ok) {
        failAt(stmt, `Enum "${stmt.name.text}" has non-pure member initializer`);
        break;
      }
      if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        exportsList.push(stmt.name.text);
      }
      continue;
    }

    // 7. Default export assignment
    if (ts.isExportAssignment(stmt)) {
      if (!isPureExpr(stmt.expression, aliases)) {
        failAt(stmt, "Top-level default export has non-pure expression");
        break;
      }
      exportsList.push("default");
      continue;
    }

    // 8. Variable declarations (const / let / var)
    if (ts.isVariableStatement(stmt)) {
      const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
      const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      let failed = false;
      for (const decl of stmt.declarationList.declarations) {
        if (decl.initializer) {
          if (!isPureExpr(decl.initializer, aliases)) {
            const nameText = ts.isIdentifier(decl.name) ? decl.name.text : "binding";
            failAt(decl, `Top-level initializer for "${nameText}" is not statically import-safe`);
            failed = true;
            break;
          }
          if (isConst && ts.isIdentifier(decl.name) && isCliGuardExpr(decl.initializer, aliases, cliGuardBindings)) {
            cliGuardBindings.add(decl.name.text);
          }
        }
        if (isExported) {
          collectBindingNames(decl.name, exportsList);
        }
      }
      if (failed) break;
      continue;
    }

    // 9. CLI entry guard: strictly `if (import.meta.main)` or `process.argv[1] === fileURLToPath(import.meta.url)` (NO else!)
    if (ts.isIfStatement(stmt)) {
      if (!stmt.elseStatement && isCliGuardExpr(stmt.expression, aliases, cliGuardBindings)) {
        continue;
      }
      failAt(
        stmt,
        stmt.elseStatement
          ? "Top-level `if ... else` executes `else` branch on import"
          : "Unguarded top-level `if` statement (only `import.meta.main` or `process.argv[1] === fileURLToPath(import.meta.url)` CLI guards are import-safe)",
      );
      break;
    }

    // 10. Fail closed on ANY other top-level executable statement
    failAt(stmt, `Unguarded top-level statement (${ts.SyntaxKind[stmt.kind]})`);
    break;
  }

  const uniqueExports = [...new Set(exportsList)];
  const analysis: SingleFileAnalysis = {
    absPath,
    mtimeMs: st.mtimeMs,
    size: st.size,
    exports: uniqueExports,
    hasStarExport,
    starExportSpecs,
    relativeImports,
    ...(ownViolation ? { ownViolation } : {}),
  };
  SINGLE_FILE_CACHE.set(absPath, analysis);
  return analysis;
}

function resolveRelativeImportPath(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}.mts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.mjs"),
    join(base, "index.js"),
  ];
  // Handle TS `.js` specifier mapping to `.ts`
  if (specifier.endsWith(".js")) {
    candidates.splice(1, 0, `${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`);
  }
  for (const c of candidates) {
    try {
      if (existsSync(c) && statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

export function classifyModuleImportSafety(
  filePath: string,
  opts: { cwd?: string; visiting?: Set<string>; requireExports?: boolean } = {},
): WorkspaceLibInfo {
  const startedAt = performance.now();
  const absPath = resolve(filePath);
  const baseCwd = opts.cwd ? resolve(opts.cwd) : dirname(absPath);
  const relPath = relative(baseCwd, absPath).replace(/\\/g, "/") || basename(absPath);
  const stem = basename(absPath, extname(absPath));
  const requireExports = opts.requireExports !== false;

  if (isSecretWorkspacePath(relPath) || isSecretWorkspacePath(absPath)) {
    return {
      stem,
      relPath,
      absPath,
      exports: [],
      importSafe: false,
      reason: "Secret workspace path refused",
      violation: { file: relPath, line: 1, reason: "Secret workspace path refused", snippet: "" },
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }

  const visiting = opts.visiting ?? new Set<string>();
  const analysis = analyzeSingleFile(absPath, relPath);

  if (analysis.ownViolation) {
    return {
      stem,
      relPath,
      absPath,
      exports: analysis.exports,
      importSafe: false,
      reason: `${analysis.ownViolation.reason} at ${analysis.ownViolation.file}:${analysis.ownViolation.line}`,
      violation: analysis.ownViolation,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }

  // Transitive check across local relative imports
  visiting.add(absPath);
  const mergedExports = new Set<string>(analysis.exports);
  for (const imp of analysis.relativeImports) {
    const depAbs = resolveRelativeImportPath(absPath, imp.specifier);
    if (!depAbs) {
      // Allow `.json` imports cleanly; fail closed on unresolved code imports
      if (imp.specifier.endsWith(".json")) continue;
      const violation: WorkspaceLibViolation = {
        file: relPath,
        line: imp.line,
        reason: `Unresolved local relative import "${imp.specifier}"`,
        snippet: imp.snippet,
      };
      return {
        stem,
        relPath,
        absPath,
        exports: [...mergedExports],
        importSafe: false,
        reason: `${violation.reason} at ${violation.file}:${violation.line}`,
        violation,
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      };
    }
    if (extname(depAbs).toLowerCase() === ".json") continue;
    if (visiting.has(depAbs)) continue;

    const depRes = classifyModuleImportSafety(depAbs, {
      cwd: baseCwd,
      visiting,
      requireExports: false,
    });
    if (!depRes.importSafe) {
      const v = depRes.violation ?? {
        file: depRes.relPath,
        line: 1,
        reason: depRes.reason ?? "Transitive dependency not import-safe",
        snippet: "",
      };
      return {
        stem,
        relPath,
        absPath,
        exports: [...mergedExports],
        importSafe: false,
        reason: `Transitive import "${imp.specifier}" is not import-safe: ${v.reason} at ${v.file}:${v.line}`,
        violation: v,
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      };
    }
    if (analysis.starExportSpecs.includes(imp.specifier)) {
      for (const expName of depRes.exports) mergedExports.add(expName);
    }
  }

  const finalExports = [...mergedExports];
  if (requireExports && finalExports.length === 0) {
    return {
      stem,
      relPath,
      absPath,
      exports: finalExports,
      importSafe: false,
      reason: `Module ${relPath} has no runtime exports`,
      violation: { file: relPath, line: 1, reason: "Module has no runtime exports", snippet: "" },
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }

  return {
    stem,
    relPath,
    absPath,
    exports: finalExports,
    importSafe: true,
    elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
  };
}

export function discoverWorkspaceLibs(
  cwd: string,
  opts: { maxCandidates?: number } = {},
): WorkspaceLibDiscoveryResult {
  const startedAt = performance.now();
  const root = resolve(cwd);
  const maxCandidates = Math.max(1, Math.min(100, opts.maxCandidates ?? DEFAULT_MAX_CANDIDATES));
  const candidateFiles: Array<{ absPath: string; relPath: string; stem: string }> = [];
  const seenStems = new Set<string>();

  for (const relDir of SCAN_DIRS) {
    if (candidateFiles.length >= maxCandidates) break;
    const dirAbs = relDir === "." ? root : join(root, relDir);
    if (!existsSync(dirAbs)) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    const sorted = entries
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of sorted) {
      if (candidateFiles.length >= maxCandidates) break;
      const name = ent.name;
      if (name.endsWith(".d.ts")) continue;
      const ext = extname(name).toLowerCase();
      if (!ALLOWED_EXTS.has(ext)) continue;
      if (TEST_FILE_RE.test(name) || CONFIG_FILE_RE.test(name)) continue;
      const stem = basename(name, ext);
      if (!stem || seenStems.has(stem)) continue;
      const relPath = relDir === "." ? name : `${relDir}/${name}`;
      if (isSecretWorkspacePath(relPath)) continue;
      seenStems.add(stem);
      candidateFiles.push({ absPath: join(dirAbs, name), relPath, stem });
    }
  }

  const candidates: WorkspaceLibInfo[] = [];
  const safeLibs: WorkspaceLibInfo[] = [];
  const unsafeLibs: WorkspaceLibInfo[] = [];
  for (const item of candidateFiles) {
    const info = classifyModuleImportSafety(item.absPath, { cwd: root, requireExports: true });
    candidates.push(info);
    if (info.importSafe) safeLibs.push(info);
    else unsafeLibs.push(info);
  }

  return {
    cwd: root,
    candidates,
    safeLibs,
    unsafeLibs,
    elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
  };
}

export function formatWorkspaceLibsHint(
  cwd: string,
  opts: { maxModules?: number; maxExportsPerModule?: number } = {},
): string | undefined {
  const maxModules = opts.maxModules ?? 6;
  const maxExportsPerModule = opts.maxExportsPerModule ?? 4;
  const discovered = discoverWorkspaceLibs(cwd);
  const validSafe = discovered.safeLibs.filter((lib) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(lib.stem));
  if (validSafe.length === 0) return undefined;

  const shown = validSafe.slice(0, maxModules).map((lib) => {
    const expShown = lib.exports.slice(0, maxExportsPerModule);
    const expTail = lib.exports.length > maxExportsPerModule ? ", ..." : "";
    return `ws.${lib.stem} (${expShown.join(", ")}${expTail})`;
  });
  const more = validSafe.length > maxModules ? `, +${validSafe.length - maxModules} more` : "";
  return `[Workspace libs: ${shown.join(", ")}${more}]`;
}
