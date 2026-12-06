// Fail-closed <5ms AST import-safety classifier & workspace library discovery for V8 `ws.*`.
// Uses the real TypeScript parser (`ts.createSourceFile`, pure lex+parse — no type-checker)
// to verify zero unguarded top-level side effects (transitively across local relative imports).
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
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
  signatures: Record<string, string>;
  importSafe: boolean;
  reason?: string;
  violation?: WorkspaceLibViolation;
  source?: "workspace" | "saved_tool";
  doc?: string;
  elapsedMs: number;
}

export interface WorkspaceLibDiscoveryResult {
  cwd: string;
  candidates: WorkspaceLibInfo[];
  safeLibs: WorkspaceLibInfo[];
  unsafeLibs: WorkspaceLibInfo[];
  elapsedMs: number;
}

const SCAN_DIRS = ["lib", "src/lib", "apply", "scripts"] as const;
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
const PURE_FS_PROBE_FNS = new Set(["existsSync", "statSync", "lstatSync"]);
const PURE_FS_READ_FNS = new Set(["readFileSync"]);
const SAFE_STATIC_ASSET_EXT_RE = /\.(?:json|txt|yaml|yml|toml|csv|md)$/i;
const SENSITIVE_ASSET_PATH_RE = /(?:^|\/)(?:\.env(?:\.|$)|[^/]*(?:secret|credential|token|passwd|password|cookie|private[_.-]?key|id_rsa|id_ed25519)[^/]*)/i;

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
  "replace",
  "replaceAll",
  "normalize",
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
  fsProbeFns: Map<string, string>; // localName -> canonical read-only fs probe (existsSync/statSync/lstatSync)
  fsReadFns: Map<string, string>;  // localName -> readFileSync (only allowed on static relative non-secret assets)
  pathNamespaces: Set<string>;
  urlNamespaces: Set<string>;
  osNamespaces: Set<string>;
  fsNamespaces: Set<string>;
  fileDirAbs: string;
}

interface SingleFileAnalysis {
  absPath: string;
  mtimeMs: number;
  size: number;
  exports: string[];
  signatures: Record<string, string>;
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

function isDirAnchorExpr(expr: ts.Expression, aliases: PureImportAliases): boolean {
  const e = unwrapParensAndTypes(expr);
  if (ts.isIdentifier(e) && (e.text === "__dirname" || e.text === "DIR" || e.text === "__dir")) return true;
  if (isImportMetaProp(e, "dirname")) return true;
  if (ts.isCallExpression(e) && e.arguments.length === 1) {
    const pureCall = isPureImportCall(e, aliases);
    if (pureCall && pureCall.family === "path" && pureCall.fn === "dirname") {
      return isMetaFilePathExpr(e.arguments[0]!, aliases);
    }
  }
  return false;
}

function isSafeRelativeAssetLiteral(raw: string, fileDirAbs: string): boolean {
  const clean = raw.trim();
  if (!clean || clean.startsWith("/") || clean.startsWith("~") || clean.includes("..")) return false;
  if (!SAFE_STATIC_ASSET_EXT_RE.test(clean)) return false;
  if (SENSITIVE_ASSET_PATH_RE.test(clean)) return false;
  const abs = resolve(fileDirAbs, clean);
  if (isSecretWorkspacePath(clean) || isSecretWorkspacePath(abs)) return false;
  return true;
}

function isSafeStaticAssetPathExpr(expr: ts.Expression, aliases: PureImportAliases): boolean {
  const e = unwrapParensAndTypes(expr);
  // Pattern 1: `new URL('./agencies.json', import.meta.url)`
  if (ts.isNewExpression(e)) {
    const callee = unwrapParensAndTypes(e.expression);
    if (
      ts.isIdentifier(callee)
      && callee.text === "URL"
      && (e.arguments?.length ?? 0) === 2
    ) {
      const relArg = unwrapParensAndTypes(e.arguments![0]!);
      const baseArg = unwrapParensAndTypes(e.arguments![1]!);
      if (
        (ts.isStringLiteral(relArg) || ts.isNoSubstitutionTemplateLiteral(relArg))
        && isImportMetaProp(baseArg, "url")
        && isSafeRelativeAssetLiteral(relArg.text, aliases.fileDirAbs)
      ) {
        return true;
      }
    }
    return false;
  }
  // Pattern 2: `join(__dirname, 'agencies.json')` or `resolve(dirname(fileURLToPath(import.meta.url)), './agencies.json')`
  if (ts.isCallExpression(e) && e.arguments.length === 2) {
    const pureCall = isPureImportCall(e, aliases);
    if (pureCall && pureCall.family === "path" && (pureCall.fn === "join" || pureCall.fn === "resolve")) {
      const anchor = e.arguments[0]!;
      const relArg = unwrapParensAndTypes(e.arguments[1]!);
      if (
        isDirAnchorExpr(anchor, aliases)
        && (ts.isStringLiteral(relArg) || ts.isNoSubstitutionTemplateLiteral(relArg))
        && isSafeRelativeAssetLiteral(relArg.text, aliases.fileDirAbs)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isPureImportCall(
  expr: ts.CallExpression,
  aliases: PureImportAliases,
): { family: "path" | "url" | "os" | "fs_probe" | "fs_read"; fn: string } | null {
  const callee = unwrapParensAndTypes(expr.expression);
  if (ts.isIdentifier(callee)) {
    const p = aliases.pathFns.get(callee.text);
    if (p) return { family: "path", fn: p };
    const u = aliases.urlFns.get(callee.text);
    if (u) return { family: "url", fn: u };
    const o = aliases.osFns.get(callee.text);
    if (o) return { family: "os", fn: o };
    const fp = aliases.fsProbeFns.get(callee.text);
    if (fp) return { family: "fs_probe", fn: fp };
    const fr = aliases.fsReadFns.get(callee.text);
    if (fr && expr.arguments.length >= 1 && isSafeStaticAssetPathExpr(expr.arguments[0]!, aliases)) {
      return { family: "fs_read", fn: fr };
    }
    return null;
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    const ns = callee.expression.text;
    const fn = callee.name.text;
    if (aliases.pathNamespaces.has(ns) && PURE_PATH_FNS.has(fn)) return { family: "path", fn };
    if (aliases.urlNamespaces.has(ns) && PURE_URL_FNS.has(fn)) return { family: "url", fn };
    if (aliases.osNamespaces.has(ns) && PURE_OS_FNS.has(fn)) return { family: "os", fn };
    if (aliases.fsNamespaces.has(ns) && PURE_FS_PROBE_FNS.has(fn)) return { family: "fs_probe", fn };
    if (
      aliases.fsNamespaces.has(ns)
      && PURE_FS_READ_FNS.has(fn)
      && expr.arguments.length >= 1
      && isSafeStaticAssetPathExpr(expr.arguments[0]!, aliases)
    ) {
      return { family: "fs_read", fn };
    }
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

const PURE_LOCAL_MUTATION_METHODS = new Set(["set", "add", "push", "unshift", "sort"]);
const MAX_PURE_CALL_DEPTH = 4;

function collectParamNames(fn: ts.FunctionLikeDeclarationBase): Set<string> {
  const names = new Set<string>();
  for (const p of fn.parameters) {
    const list: string[] = [];
    collectBindingNames(p.name, list);
    for (const n of list) names.add(n);
  }
  return names;
}

function isPureLocalStmt(
  stmt: ts.Statement,
  aliases: PureImportAliases,
  pureLocalFns: ReadonlySet<string>,
  localNames: Set<string>,
  depth: number,
): boolean {
  if (depth > MAX_PURE_CALL_DEPTH) return false;
  if (ts.isEmptyStatement(stmt)) return true;
  if (ts.isReturnStatement(stmt)) {
    return !stmt.expression || isPureExpr(stmt.expression, aliases, pureLocalFns, depth);
  }
  if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (decl.initializer && !isPureExpr(decl.initializer, aliases, pureLocalFns, depth)) {
        return false;
      }
      const names: string[] = [];
      collectBindingNames(decl.name, names);
      for (const n of names) localNames.add(n);
    }
    return true;
  }
  if (ts.isBlock(stmt)) {
    const innerLocals = new Set(localNames);
    return stmt.statements.every((s) => isPureLocalStmt(s, aliases, pureLocalFns, innerLocals, depth));
  }
  if (ts.isIfStatement(stmt)) {
    if (!isPureExpr(stmt.expression, aliases, pureLocalFns, depth)) return false;
    if (!isPureLocalStmt(stmt.thenStatement, aliases, pureLocalFns, new Set(localNames), depth)) return false;
    if (stmt.elseStatement && !isPureLocalStmt(stmt.elseStatement, aliases, pureLocalFns, new Set(localNames), depth)) {
      return false;
    }
    return true;
  }
  if (ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) {
    if (ts.isForOfStatement(stmt) && stmt.awaitModifier) return false;
    if (!isPureExpr(stmt.expression, aliases, pureLocalFns, depth)) return false;
    const loopLocals = new Set(localNames);
    if (ts.isVariableDeclarationList(stmt.initializer)) {
      for (const decl of stmt.initializer.declarations) {
        const names: string[] = [];
        collectBindingNames(decl.name, names);
        for (const n of names) loopLocals.add(n);
      }
    } else if (!ts.isIdentifier(stmt.initializer) || !localNames.has(stmt.initializer.text)) {
      return false;
    }
    return isPureLocalStmt(stmt.statement, aliases, pureLocalFns, loopLocals, depth);
  }
  if (ts.isExpressionStatement(stmt)) {
    const ex = unwrapParensAndTypes(stmt.expression);
    // Allow strictly local assignments: `localObj[k] = expr` or `localVar = expr`
    if (ts.isBinaryExpression(ex) && ex.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const lhs = unwrapParensAndTypes(ex.left);
      if (ts.isIdentifier(lhs) && localNames.has(lhs.text)) {
        return isPureExpr(ex.right, aliases, pureLocalFns, depth);
      }
      if (
        (ts.isElementAccessExpression(lhs) || ts.isPropertyAccessExpression(lhs))
        && ts.isIdentifier(unwrapParensAndTypes(lhs.expression))
        && localNames.has((unwrapParensAndTypes(lhs.expression) as ts.Identifier).text)
      ) {
        const keyOk = ts.isElementAccessExpression(lhs)
          ? isPureExpr(lhs.argumentExpression, aliases, pureLocalFns, depth)
          : true;
        return keyOk && isPureExpr(ex.right, aliases, pureLocalFns, depth);
      }
      return false;
    }
    // Allow strictly local collection builder calls: `localMap.set(k, v)`, `localArr.push(v)`, `localSet.add(v)`
    if (ts.isCallExpression(ex)) {
      const callee = unwrapParensAndTypes(ex.expression);
      if (
        ts.isPropertyAccessExpression(callee)
        && PURE_LOCAL_MUTATION_METHODS.has(callee.name.text)
        && ts.isIdentifier(unwrapParensAndTypes(callee.expression))
        && localNames.has((unwrapParensAndTypes(callee.expression) as ts.Identifier).text)
      ) {
        return ex.arguments.every((a) =>
          ts.isSpreadElement(a)
            ? isPureExpr(a.expression, aliases, pureLocalFns, depth)
            : isPureExpr(a, aliases, pureLocalFns, depth),
        );
      }
    }
    return false;
  }
  return false;
}

function isPureFunctionBody(
  body: ts.ConciseBody,
  aliases: PureImportAliases,
  pureLocalFns: ReadonlySet<string>,
  paramNames: Set<string>,
  depth: number,
): boolean {
  if (depth > MAX_PURE_CALL_DEPTH) return false;
  if (!ts.isBlock(body)) {
    return isPureExpr(body, aliases, pureLocalFns, depth);
  }
  const locals = new Set<string>();
  for (const s of body.statements) {
    if (!isPureLocalStmt(s, aliases, pureLocalFns, locals, depth)) return false;
  }
  void paramNames;
  return true;
}

function formatTypeLiteralKeys(typeNode: ts.TypeLiteralNode, allOptional: boolean): string {
  const keys: string[] = [];
  for (const m of typeNode.members) {
    if ((ts.isPropertySignature(m) || ts.isMethodSignature(m)) && m.name) {
      let keyText = "";
      if (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) || ts.isNumericLiteral(m.name)) {
        keyText = m.name.text;
      }
      if (!keyText) continue;
      const opt = allOptional || Boolean(m.questionToken) ? "?" : "";
      keys.push(`${keyText}${opt}`);
      if (keys.length >= 5) break;
    }
  }
  if (keys.length === 0) return "";
  const more = typeNode.members.length > keys.length ? ", ..." : "";
  return `{ ${keys.join(", ")}${more} }`;
}

function formatParamPreview(param: ts.ParameterDeclaration): string {
  const isRest = Boolean(param.dotDotDotToken);
  const isParamOpt = Boolean(param.questionToken || param.initializer);
  if (ts.isObjectBindingPattern(param.name)) {
    const keys: string[] = [];
    for (const el of param.name.elements) {
      if (!ts.isBindingElement(el)) continue;
      if (el.dotDotDotToken && ts.isIdentifier(el.name)) {
        keys.push(`...${el.name.text}`);
      } else {
        const keyNode = el.propertyName ?? el.name;
        let k = "";
        if (ts.isIdentifier(keyNode) || ts.isStringLiteral(keyNode) || ts.isNumericLiteral(keyNode)) {
          k = keyNode.text;
        }
        if (!k) continue;
        const elOpt = Boolean(el.initializer) || isParamOpt;
        keys.push(`${k}${elOpt ? "?" : ""}`);
      }
      if (keys.length >= 5) break;
    }
    if (keys.length === 0) return isParamOpt ? "{}?" : "{}";
    const more = param.name.elements.length > keys.length ? ", ..." : "";
    return `{ ${keys.join(", ")}${more} }`;
  }
  if (ts.isArrayBindingPattern(param.name)) {
    const items: string[] = [];
    for (const el of param.name.elements) {
      if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) {
        items.push(`${el.dotDotDotToken ? "..." : ""}${el.name.text}`);
      }
      if (items.length >= 3) break;
    }
    return `[${items.join(", ")}]${isParamOpt ? "?" : ""}`;
  }
  if (ts.isIdentifier(param.name)) {
    if (param.type && ts.isTypeLiteralNode(param.type)) {
      const lit = formatTypeLiteralKeys(param.type, isParamOpt);
      if (lit) return lit;
    }
    const base = `${isRest ? "..." : ""}${param.name.text}${isParamOpt && !isRest ? "?" : ""}`;
    if (param.type) {
      const typeText = param.type.getText().replace(/\s+/g, " ").trim();
      if (typeText && typeText.length <= 24 && !typeText.includes("\n")) {
        return `${base}: ${typeText}`;
      }
    }
    return base;
  }
  return isParamOpt ? "arg?" : "arg";
}

function formatFunctionSignature(name: string, fn: ts.SignatureDeclarationBase): string {
  const isAsync =
    hasModifier(fn, ts.SyntaxKind.AsyncKeyword)
    || Boolean(
      fn.type
      && ts.isTypeReferenceNode(fn.type)
      && ts.isIdentifier(fn.type.typeName)
      && fn.type.typeName.text === "Promise",
    );
  const params = fn.parameters.slice(0, 4).map((p) => formatParamPreview(p));
  if (fn.parameters.length > 4) params.push("...");
  let inner = params.join(", ");
  if (inner.length > 68) {
    const cut = inner.slice(0, 62);
    const lastComma = cut.lastIndexOf(",");
    let prefix = lastComma >= 16 ? cut.slice(0, lastComma).trimEnd() : cut.trimEnd();
    const openBraces = (prefix.match(/\{/g)?.length ?? 0) - (prefix.match(/\}/g)?.length ?? 0);
    inner = openBraces > 0 ? `${prefix}, ... ${"}".repeat(openBraces)}` : `${prefix}, ...`;
  }
  return `${isAsync ? "async " : ""}${name}(${inner})`;
}

function renameSignaturePrefix(sig: string, newName: string): string {
  const asyncPrefix = sig.startsWith("async ") ? "async " : "";
  const rest = asyncPrefix ? sig.slice(6) : sig;
  const paren = rest.indexOf("(");
  if (paren < 0) return `${asyncPrefix}${newName}`;
  return `${asyncPrefix}${newName}${rest.slice(paren)}`;
}

function isPureExpr(
  node: ts.Expression,
  aliases: PureImportAliases,
  pureLocalFns: ReadonlySet<string> = new Set(),
  depth = 0,
): boolean {
  if (depth > MAX_PURE_CALL_DEPTH) return false;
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
    return e.templateSpans.every((span) => isPureExpr(span.expression, aliases, pureLocalFns, depth));
  }

  // Array literals
  if (ts.isArrayLiteralExpression(e)) {
    return e.elements.every((el) => {
      if (ts.isOmittedExpression(el)) return true;
      if (ts.isSpreadElement(el)) return isPureExpr(el.expression, aliases, pureLocalFns, depth);
      return isPureExpr(el, aliases, pureLocalFns, depth);
    });
  }

  // Object literals
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.every((prop) => {
      if (ts.isShorthandPropertyAssignment(prop)) return true;
      if (ts.isSpreadAssignment(prop)) return isPureExpr(prop.expression, aliases, pureLocalFns, depth);
      if (ts.isPropertyAssignment(prop)) {
        if (ts.isComputedPropertyName(prop.name) && !isPureExpr(prop.name.expression, aliases, pureLocalFns, depth)) return false;
        return isPureExpr(prop.initializer, aliases, pureLocalFns, depth);
      }
      if (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
        if (ts.isComputedPropertyName(prop.name) && !isPureExpr(prop.name.expression, aliases, pureLocalFns, depth)) return false;
        return true;
      }
      return false;
    });
  }

  // Prefix unary (reject ++ / -- mutation)
  if (ts.isPrefixUnaryExpression(e)) {
    if (e.operator === ts.SyntaxKind.PlusPlusToken || e.operator === ts.SyntaxKind.MinusMinusToken) return false;
    return isPureExpr(e.operand, aliases, pureLocalFns, depth);
  }
  if (ts.isTypeOfExpression(e) || ts.isVoidExpression(e)) {
    return isPureExpr(e.expression, aliases, pureLocalFns, depth);
  }

  // Binary expressions (strictly non-mutating ops)
  if (ts.isBinaryExpression(e)) {
    if (!PURE_BINARY_OPS.has(e.operatorToken.kind)) return false;
    return isPureExpr(e.left, aliases, pureLocalFns, depth) && isPureExpr(e.right, aliases, pureLocalFns, depth);
  }

  // Ternary
  if (ts.isConditionalExpression(e)) {
    return isPureExpr(e.condition, aliases, pureLocalFns, depth)
      && isPureExpr(e.whenTrue, aliases, pureLocalFns, depth)
      && isPureExpr(e.whenFalse, aliases, pureLocalFns, depth);
  }

  // Property / Element read (e.g., process.env.FOO, import.meta.url, obj.prop, arr[0])
  if (ts.isPropertyAccessExpression(e)) {
    return isPureExpr(e.expression, aliases, pureLocalFns, depth);
  }
  if (ts.isElementAccessExpression(e)) {
    return isPureExpr(e.expression, aliases, pureLocalFns, depth)
      && isPureExpr(e.argumentExpression, aliases, pureLocalFns, depth);
  }

  // `new` expressions: strictly whitelisted pure built-in constructors
  if (ts.isNewExpression(e)) {
    const callee = unwrapParensAndTypes(e.expression);
    if (!ts.isIdentifier(callee) || !PURE_GLOBAL_CONSTRUCTORS.has(callee.text)) return false;
    return (e.arguments ?? []).every((a) =>
      ts.isSpreadElement(a) ? isPureExpr(a.expression, aliases, pureLocalFns, depth) : isPureExpr(a, aliases, pureLocalFns, depth),
    );
  }

  // Call expressions: strictly fail-closed whitelist
  if (ts.isCallExpression(e)) {
    const argsOk = e.arguments.every((a) =>
      ts.isSpreadElement(a) ? isPureExpr(a.expression, aliases, pureLocalFns, depth) : isPureExpr(a, aliases, pureLocalFns, depth),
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
        // Allow `Object.assign(freshObj, ...pureSources)` ONLY when target is a freshly created object
        // (`{}` or `Object.create(...)`), never mutating an existing global/module object.
        if (recv.text === "Object" && method === "assign" && e.arguments.length >= 1) {
          const target = unwrapParensAndTypes(e.arguments[0]!);
          const isFreshTarget = ts.isObjectLiteralExpression(target)
            || (
              ts.isCallExpression(target)
              && ts.isPropertyAccessExpression(unwrapParensAndTypes(target.expression))
              && ts.isIdentifier((unwrapParensAndTypes(target.expression) as ts.PropertyAccessExpression).expression)
              && ((unwrapParensAndTypes(target.expression) as ts.PropertyAccessExpression).expression as ts.Identifier).text === "Object"
              && (unwrapParensAndTypes(target.expression) as ts.PropertyAccessExpression).name.text === "create"
            );
          if (isFreshTarget) return true;
        }
      }
      // 4. Whitelisted pure value methods on pure receivers (e.g. "a,b".split(","), lines.join("\n"))
      if (PURE_VALUE_METHODS.has(method) && isPureExpr(recv, aliases, pureLocalFns, depth)) {
        return true;
      }
      // 5. Whitelisted pure array transforms with a single pure concise-body arrow or pure fn callback (e.g. arr.map(([k]) => k), arr.filter(Boolean))
      if (
        PURE_CALLBACK_METHODS.has(method)
        && e.arguments.length === 1
        && isPureExpr(recv, aliases, pureLocalFns, depth)
      ) {
        const cb = unwrapParensAndTypes(e.arguments[0]!);
        if (ts.isArrowFunction(cb) && !ts.isBlock(cb.body) && isPureExpr(cb.body, aliases, pureLocalFns, depth + 1)) {
          return true;
        }
        if (ts.isIdentifier(cb) && (PURE_GLOBAL_FNS.has(cb.text) || pureLocalFns.has(cb.text))) {
          return true;
        }
      }
    }
    // 6. Pure same-file helper function calls (body proven free of side effects)
    if (depth < MAX_PURE_CALL_DEPTH && ts.isIdentifier(callee) && pureLocalFns.has(callee.text)) {
      return true;
    }
    // 7. Pure synchronous IIFEs: e.g. `const MAP = (() => ({ ... }))()`
    if (
      depth < MAX_PURE_CALL_DEPTH
      && (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee))
      && !hasModifier(callee, ts.SyntaxKind.AsyncKeyword)
      && !callee.asteriskToken
      && isPureFunctionBody(callee.body, aliases, pureLocalFns, collectParamNames(callee), depth + 1)
    ) {
      return true;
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
      signatures: {},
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
      signatures: {},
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
      signatures: {},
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
    fsProbeFns: new Map(),
    fsReadFns: new Map(),
    pathNamespaces: new Set(),
    urlNamespaces: new Set(),
    osNamespaces: new Set(),
    fsNamespaces: new Set(),
    fileDirAbs: dirname(absPath),
  };
  const cliGuardBindings = new Set<string>();
  const moduleLocalCollections = new Set<string>();
  const exportsList: string[] = [];
  const localSignatures = new Map<string, string>();
  const exportSignatures: Record<string, string> = {};
  const pureLocalFns = new Set<string>();
  const relativeImports: Array<{ specifier: string; line: number; snippet: string }> = [];
  const starExportSpecs: string[] = [];
  let hasStarExport = false;
  let ownViolation: WorkspaceLibViolation | undefined;

  const failAt = (node: ts.Node, reason: string) => {
    if (ownViolation) return;
    const { line, snippet } = getLineAndSnippet(sf, node);
    ownViolation = { file: relForReport, line, reason, snippet };
  };

  // Pre-register pure import aliases & detect pure top-level local helper functions (hoisted `function` & pure `const fn = ...`)
  // so pure top-level initializers calling same-file pure helpers pass fail-closed AST verification.
  const localFnCandidates: Array<{ name: string; fn: ts.FunctionLikeDeclarationBase; body: ts.ConciseBody }> = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
      const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";
      const canonicalMod = spec.startsWith("node:") ? spec.slice(5) : spec;
      const reg = (family: "path" | "url" | "os", pureSet: Set<string>) => {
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
      if (canonicalMod === "path" || canonicalMod === "path/posix" || canonicalMod === "path/win32") reg("path", PURE_PATH_FNS);
      else if (canonicalMod === "url") reg("url", PURE_URL_FNS);
      else if (canonicalMod === "os") reg("os", PURE_OS_FNS);
      else if (canonicalMod === "fs") {
        const clause = stmt.importClause!;
        if (clause.name) aliases.fsNamespaces.add(clause.name.text);
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) {
          aliases.fsNamespaces.add(nb.name.text);
        } else if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            if (el.isTypeOnly) continue;
            const orig = (el.propertyName ?? el.name).text;
            const local = el.name.text;
            if (PURE_FS_PROBE_FNS.has(orig)) aliases.fsProbeFns.set(local, orig);
            else if (PURE_FS_READ_FNS.has(orig)) aliases.fsReadFns.set(local, orig);
          }
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      localSignatures.set(stmt.name.text, formatFunctionSignature(stmt.name.text, stmt));
      if (stmt.body && !hasModifier(stmt, ts.SyntaxKind.AsyncKeyword) && !stmt.asteriskToken) {
        localFnCandidates.push({ name: stmt.name.text, fn: stmt, body: stmt.body });
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const init = unwrapParensAndTypes(decl.initializer);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          localSignatures.set(decl.name.text, formatFunctionSignature(decl.name.text, init));
          if (!hasModifier(init, ts.SyntaxKind.AsyncKeyword) && !init.asteriskToken) {
            localFnCandidates.push({ name: decl.name.text, fn: init, body: init.body });
          }
        }
      }
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    let added = false;
    for (const cand of localFnCandidates) {
      if (pureLocalFns.has(cand.name)) continue;
      if (isPureFunctionBody(cand.body, aliases, pureLocalFns, collectParamNames(cand.fn), 1)) {
        pureLocalFns.add(cand.name);
        added = true;
      }
    }
    if (!added) break;
  }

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
      } else if (canonicalMod === "fs") {
        const clause = stmt.importClause!;
        if (clause.name) aliases.fsNamespaces.add(clause.name.text);
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) {
          aliases.fsNamespaces.add(nb.name.text);
        } else if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            if (el.isTypeOnly) continue;
            const orig = (el.propertyName ?? el.name).text;
            const local = el.name.text;
            if (PURE_FS_PROBE_FNS.has(orig)) aliases.fsProbeFns.set(local, orig);
            else if (PURE_FS_READ_FNS.has(orig)) aliases.fsReadFns.set(local, orig);
          }
        }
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
          if (!el.isTypeOnly) {
            const exportedName = el.name.text;
            const localName = (el.propertyName ?? el.name).text;
            exportsList.push(exportedName);
            const sig = localSignatures.get(localName);
            if (sig) exportSignatures[exportedName] = renameSignaturePrefix(sig, exportedName);
          }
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
          const expName = stmt.name?.text ?? "default";
          exportsList.push(expName);
          exportSignatures[expName] = formatFunctionSignature(expName, stmt);
        } else if (stmt.name) {
          exportsList.push(stmt.name.text);
          exportSignatures[stmt.name.text] = formatFunctionSignature(stmt.name.text, stmt);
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
      const ok = stmt.members.every((m) => !m.initializer || isPureExpr(m.initializer, aliases, pureLocalFns));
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
      if (!isPureExpr(stmt.expression, aliases, pureLocalFns)) {
        failAt(stmt, "Top-level default export has non-pure expression");
        break;
      }
      exportsList.push("default");
      const expInit = unwrapParensAndTypes(stmt.expression);
      if (ts.isArrowFunction(expInit) || ts.isFunctionExpression(expInit)) {
        exportSignatures.default = formatFunctionSignature("default", expInit);
      } else if (ts.isIdentifier(expInit) && localSignatures.has(expInit.text)) {
        exportSignatures.default = renameSignaturePrefix(localSignatures.get(expInit.text)!, "default");
      }
      continue;
    }

    // 8. Variable declarations (const / let / var)
    if (ts.isVariableStatement(stmt)) {
      const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
      const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      let failed = false;
      for (const decl of stmt.declarationList.declarations) {
        if (decl.initializer) {
          if (!isPureExpr(decl.initializer, aliases, pureLocalFns)) {
            const nameText = ts.isIdentifier(decl.name) ? decl.name.text : "binding";
            failAt(decl, `Top-level initializer for "${nameText}" is not statically import-safe`);
            failed = true;
            break;
          }
          if (isConst && ts.isIdentifier(decl.name) && isCliGuardExpr(decl.initializer, aliases, cliGuardBindings)) {
            cliGuardBindings.add(decl.name.text);
          }
          if (ts.isIdentifier(decl.name)) {
            const init = unwrapParensAndTypes(decl.initializer);
            const isFreshLocalCollection = ts.isArrayLiteralExpression(init)
              || ts.isObjectLiteralExpression(init)
              || (
                ts.isNewExpression(init)
                && ts.isIdentifier(unwrapParensAndTypes(init.expression))
                && ((unwrapParensAndTypes(init.expression) as ts.Identifier).text === "Set"
                  || (unwrapParensAndTypes(init.expression) as ts.Identifier).text === "Map")
              );
            if (isFreshLocalCollection) moduleLocalCollections.add(decl.name.text);
          }
        }
        if (isExported) {
          collectBindingNames(decl.name, exportsList);
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const init = unwrapParensAndTypes(decl.initializer);
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              exportSignatures[decl.name.text] = formatFunctionSignature(decl.name.text, init);
            } else if (ts.isIdentifier(init) && localSignatures.has(init.text)) {
              exportSignatures[decl.name.text] = renameSignaturePrefix(localSignatures.get(init.text)!, decl.name.text);
            }
          }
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

    // 9b. Pure top-level `for (const x of pureIter)` populating strictly module-local `Set`/`Map`/`[]`/`{}` constants
    if (ts.isForOfStatement(stmt) && !stmt.awaitModifier && moduleLocalCollections.size > 0) {
      if (isPureLocalStmt(stmt, aliases, pureLocalFns, new Set(moduleLocalCollections), 1)) {
        continue;
      }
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
    signatures: exportSignatures,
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
      signatures: {},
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
      signatures: { ...analysis.signatures },
      importSafe: false,
      reason: `${analysis.ownViolation.reason} at ${analysis.ownViolation.file}:${analysis.ownViolation.line}`,
      violation: analysis.ownViolation,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }

  // Transitive check across local relative imports
  visiting.add(absPath);
  const mergedExports = new Set<string>(analysis.exports);
  const mergedSignatures: Record<string, string> = { ...analysis.signatures };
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
        signatures: mergedSignatures,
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
        signatures: mergedSignatures,
        importSafe: false,
        reason: `Transitive import "${imp.specifier}" is not import-safe: ${v.reason} at ${v.file}:${v.line}`,
        violation: v,
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      };
    }
    if (analysis.starExportSpecs.includes(imp.specifier)) {
      for (const expName of depRes.exports) mergedExports.add(expName);
      for (const [k, sig] of Object.entries(depRes.signatures)) {
        if (!(k in mergedSignatures)) mergedSignatures[k] = sig;
      }
    }
  }

  const finalExports = [...mergedExports];
  if (requireExports && finalExports.length === 0) {
    return {
      stem,
      relPath,
      absPath,
      exports: finalExports,
      signatures: mergedSignatures,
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
    signatures: mergedSignatures,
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

  // Collect per-directory candidate buckets first, then distribute fairly via round-robin
  // so a crowded root directory never starves `./lib/`, `./src/lib/`, `./apply/`, or `./scripts/`.
  const buckets: Array<Array<{ absPath: string; relPath: string; stem: string }>> = [];
  // Priority bucket: zero-repo-pollution saved project tools (`~/.pi/navigation/projects/<slug>-<hash>/tools/*.ts`,
  // keyed by git-common-dir so sibling worktrees share ws.$save helpers on Turn 1, with legacy per-cwd read fallback).
  const toolsDir = projectToolsDir(root);
  const legacyDir = legacyPerCwdToolsDir(root);
  const toolDirsToScan = legacyDir !== toolsDir ? [toolsDir, legacyDir] : [toolsDir];
  const savedToolPaths = new Set<string>();
  const seenToolNames = new Set<string>();
  const toolBucket: Array<{ absPath: string; relPath: string; stem: string }> = [];
  for (const dir of toolDirsToScan) {
    if (!existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const name = ent.name;
        if (name.endsWith(".d.ts")) continue;
        const ext = extname(name).toLowerCase();
        if (!ALLOWED_EXTS.has(ext)) continue;
        const stem = basename(name, ext);
        if (!stem || seenToolNames.has(stem)) continue;
        seenToolNames.add(stem);
        const absPath = join(dir, name);
        savedToolPaths.add(absPath);
        toolBucket.push({ absPath, relPath: `@tools/${name}`, stem });
      }
    } catch {}
  }
  if (toolBucket.length > 0) buckets.push(toolBucket);
  for (const relDir of SCAN_DIRS) {
    const dirAbs = join(root, relDir);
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

    const bucket: Array<{ absPath: string; relPath: string; stem: string }> = [];
    for (const ent of sorted) {
      const name = ent.name;
      if (name.endsWith(".d.ts")) continue;
      const ext = extname(name).toLowerCase();
      if (!ALLOWED_EXTS.has(ext)) continue;
      if (TEST_FILE_RE.test(name) || CONFIG_FILE_RE.test(name)) continue;
      const stem = basename(name, ext);
      if (!stem) continue;
      const relPath = `${relDir}/${name}`;
      if (isSecretWorkspacePath(relPath)) continue;
      bucket.push({ absPath: join(dirAbs, name), relPath, stem });
    }
    if (bucket.length > 0) buckets.push(bucket);
  }

  const cursors = buckets.map(() => 0);
  let progressed = true;
  while (candidateFiles.length < maxCandidates && progressed) {
    progressed = false;
    for (let b = 0; b < buckets.length && candidateFiles.length < maxCandidates; b++) {
      const bucket = buckets[b]!;
      while (cursors[b]! < bucket.length) {
        const item = bucket[cursors[b]!]!;
        cursors[b] = cursors[b]! + 1;
        if (seenStems.has(item.stem)) continue;
        seenStems.add(item.stem);
        candidateFiles.push(item);
        progressed = true;
        break;
      }
    }
  }

  const candidates: WorkspaceLibInfo[] = [];
  const safeLibs: WorkspaceLibInfo[] = [];
  const unsafeLibs: WorkspaceLibInfo[] = [];
  for (const item of candidateFiles) {
    const isSavedTool = savedToolPaths.has(item.absPath);
    const info = classifyModuleImportSafety(item.absPath, {
      cwd: isSavedTool ? toolsDir : root,
      requireExports: true,
    });
    if (isSavedTool) {
      info.source = "saved_tool";
      info.relPath = item.relPath;
      try {
        const head = readFileSync(item.absPath, "utf8").slice(0, 400);
        const docMatch = /^\/\*\*\s*([\s\S]*?)\s*\*\//.exec(head.trim());
        if (docMatch?.[1]) {
          info.doc = docMatch[1].replace(/^\s*\*\s?/gm, "").replace(/\s+/g, " ").trim().slice(0, 140);
        }
      } catch {}
    } else {
      info.source = "workspace";
    }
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
  opts: { maxModules?: number; maxExportsPerModule?: number; savedToolsOnly?: boolean } = {},
): string | undefined {
  const maxModules = opts.maxModules ?? 6;
  const maxExportsPerModule = opts.maxExportsPerModule ?? 4;
  const discovered = discoverWorkspaceLibs(cwd);
  const validSafe = discovered.safeLibs.filter((lib) =>
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(lib.stem)
    && (!opts.savedToolsOnly || lib.source === "saved_tool"),
  );
  if (validSafe.length === 0) return undefined;

  const shown = validSafe.slice(0, maxModules).map((lib) => {
    if (lib.source === "saved_tool" && lib.signatures[lib.stem]) {
      const sig = lib.signatures[lib.stem]!;
      const trimmedSig = sig.replace(/^async\s+/, "");
      const asyncPrefix = sig.startsWith("async ") ? "async " : "";
      const argsPart = trimmedSig.startsWith(lib.stem) ? trimmedSig.slice(lib.stem.length) : `(${trimmedSig})`;
      const docPart = lib.doc ? ` — ${lib.doc}` : "";
      return `${asyncPrefix}ws.${lib.stem}${argsPart}${docPart}`;
    }
    const expShown = lib.exports
      .slice(0, maxExportsPerModule)
      .map((name) => lib.signatures[name] ?? name);
    const expTail = lib.exports.length > maxExportsPerModule ? ", ..." : "";
    return `ws.${lib.stem} (${expShown.join(", ")}${expTail})`;
  });
  const more = validSafe.length > maxModules ? `, +${validSafe.length - maxModules} more` : "";
  return `[Workspace libs: ${shown.join(", ")}${more}]`;
}

const RESERVED_WS_TOOL_NAMES = new Set([
  "$save", "$signatures", "__list", "toString", "valueOf", "constructor",
  "then", "catch", "finally", "toJSON", "inspect", "__proto__", "prototype",
]);

function legacyPerCwdToolsDir(cwd: string): string {
  const rawAbs = resolve(cwd || process.cwd());
  let abs = rawAbs;
  try {
    if (existsSync(rawAbs)) abs = realpathSync(rawAbs);
  } catch {}
  const rawSlug = basename(abs).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const slug = rawSlug || "project";
  const hash12 = createHash("sha256").update(abs).digest("hex").slice(0, 12);
  return join(homedir(), ".pi", "navigation", "projects", `${slug}-${hash12}`, "tools");
}

function hasGitAncestor(dir: string): boolean {
  let cur = dir;
  while (true) {
    if (existsSync(join(cur, ".git"))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/**
 * Resolve zero-repo-pollution project tools directory: `~/.pi/navigation/projects/<slug>-<hash>/tools/`.
 * Uses `git rev-parse --git-common-dir` (matching `codemode-lib.ts`) so helpers saved via `ws.$save`
 * in one worktree are immediately discoverable on Turn 1 in sibling worktrees of the same repo.
 */
export function projectToolsDir(cwd: string): string {
  const rawAbs = resolve(cwd || process.cwd());
  let abs = rawAbs;
  try {
    if (existsSync(rawAbs)) abs = realpathSync(rawAbs);
  } catch {}
  if (existsSync(abs) && hasGitAncestor(abs)) {
    try {
      const rawCommon = execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd: abs,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      }).trim();
      if (rawCommon) {
        const resolvedCommon = resolve(abs, rawCommon);
        const canonicalCommon = existsSync(resolvedCommon) ? realpathSync(resolvedCommon) : resolvedCommon;
        const repoName = basename(dirname(canonicalCommon)) || basename(abs);
        const rawSlug = repoName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
        const slug = rawSlug || "workspace";
        const hash12 = createHash("sha256").update(canonicalCommon).digest("hex").slice(0, 12);
        return join(homedir(), ".pi", "navigation", "projects", `${slug}-${hash12}`, "tools");
      }
    } catch {
      // Fall back to per-cwd directory when git inspection fails.
    }
  }
  return legacyPerCwdToolsDir(abs);
}

function buildSavedToolModuleSource(name: string, fnOrCode: string, doc?: string): string {
  const cleanDoc = typeof doc === "string" ? doc.trim().replace(/\*\//g, "* /") : "";
  const docHeader = cleanDoc ? `/** ${cleanDoc} */\n` : "";
  const trimmed = String(fnOrCode ?? "").trim();
  if (!trimmed) throw new Error("ws.$save requires a non-empty function or module source string");

  // Already a module with export declarations
  if (/^\s*export\s+/m.test(trimmed)) {
    return `${docHeader}${trimmed}\n`;
  }

  // Named or anonymous function declaration / expression: `(async )?function [fnName](...) { ... }`
  const fnMatch = /^(async\s+)?function\s*([A-Za-z_$][\w$]*)?\s*(\([\s\S]*)$/.exec(trimmed);
  if (fnMatch) {
    const asyncPrefix = fnMatch[1] ?? "";
    const origName = fnMatch[2];
    const rest = fnMatch[3]!;
    if (!origName || origName === name) {
      return `${docHeader}export ${asyncPrefix}function ${name}${rest}\nexport default ${name};\n`;
    }
    return `${docHeader}export ${asyncPrefix}function ${origName}${rest}\nexport { ${origName} as ${name} };\nexport default ${origName};\n`;
  }

  // Concise method syntax or arrow function: `(args) => ...` or `async (args) => ...` or `x => ...`
  return `${docHeader}export const ${name} = ${trimmed};\nexport default ${name};\n`;
}

export interface SaveWorkspaceToolResult {
  ok: true;
  name: string;
  path: string;
  toolsDir: string;
  exports: string[];
  signatures: Record<string, string>;
  doc?: string;
}

/**
 * Save a reusable pure/documented helper into `~/.pi/navigation/projects/<slug>-<hash>/tools/<name>.ts`
 * (zero git repo pollution!), verify syntax + import-safety fail-closed, and invalidate discovery cache.
 */
export function saveWorkspaceTool(
  cwd: string,
  name: string,
  fnOrCode: string,
  doc?: string,
): SaveWorkspaceToolResult {
  const cleanName = String(name ?? "").trim();
  if (!/^[A-Za-z_][A-Za-z0-9_$]{0,63}$/.test(cleanName) || RESERVED_WS_TOOL_NAMES.has(cleanName)) {
    throw new Error(`Invalid ws.$save tool name ${JSON.stringify(name)}: must be a valid JS identifier`);
  }
  const source = buildSavedToolModuleSource(cleanName, fnOrCode, doc);
  const toolsDir = projectToolsDir(cwd);
  mkdirSync(toolsDir, { recursive: true, mode: 0o700 });
  const destPath = join(toolsDir, `${cleanName}.ts`);
  const tmpPath = join(toolsDir, `.${cleanName}.${process.pid}.${randomUUID().slice(0, 8)}.tmp.ts`);

  try {
    writeFileSync(tmpPath, source, { encoding: "utf8", mode: 0o600 });
    const check = classifyModuleImportSafety(tmpPath, { cwd: toolsDir, requireExports: true });
    SINGLE_FILE_CACHE.delete(tmpPath);
    if (!check.importSafe) {
      try { rmSync(tmpPath, { force: true }); } catch {}
      throw new Error(`ws.$save("${cleanName}") refused: ${check.reason ?? "module is not import-safe"}`);
    }
    renameSync(tmpPath, destPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }

  SINGLE_FILE_CACHE.delete(destPath);
  const finalInfo = classifyModuleImportSafety(destPath, { cwd: toolsDir, requireExports: true });
  return {
    ok: true,
    name: cleanName,
    path: destPath,
    toolsDir,
    exports: finalInfo.exports,
    signatures: finalInfo.signatures,
    ...(doc && doc.trim() ? { doc: doc.trim() } : {}),
  };
}
