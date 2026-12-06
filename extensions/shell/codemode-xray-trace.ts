// Wave I1 — Native TypeScript/JS/ESM & Python Execution Trace + Differential `probe.xray`.
// - Single-input execution trace (<300ms): executedLines (<=120), branches, earlyExit + unreachedLines
//   with skipped IO/helper calls (e.g. skipped readFileSync after early return), fsReads, returnValue/thrownError
// - Two-input differential trace: exact first diverging branch/line/local/return side-by-side
// - Read-only Node `--permission` Worker sandbox (TS/TSX/JS/MJS/CJS + private symbols + @/* aliases + .css stubs)
//   and read-only Python sandbox (`sys.settrace` + `ast`), zero workspace disk writes
// - Secret redaction on all locals, return values, errors, fsReads, and formatted text movie.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import {
  buildVirtualPrivateSymbolModule,
  createAssetStubSource,
  resolveAliasOrExtensionless,
  transpileTsxSource,
} from "./codemode-resilient-loader.ts";
import {
  isDotGitInternalPath,
  isRestrictedReadOnlyContext,
  isSecretWorkspacePath,
  isSensitiveCaptureExpression,
  isSensitiveSystemPath,
  redactSecretsText,
  redactSecretsValue,
  stripAnsiSgr,
} from "./secret-redactor.ts";

export interface XrayTraceStep {
  line: number;
  kind: "enter" | "branch" | "assign" | "call" | "return" | "throw";
  summary: string;
  valuePreview?: string;
  condition?: string;
  branchResult?: boolean;
  variable?: string;
  value?: unknown;
  locals?: Record<string, unknown>;
}

export interface XrayBranchEvent {
  line: number;
  condition: string;
  result: boolean;
  summary: string;
}

export interface XraySkippedCall {
  line: number;
  callee: string;
  snippet: string;
  kind: "fs" | "net" | "db" | "call";
}

export interface XrayEarlyExit {
  line: number;
  kind: "return" | "throw";
  reason?: string;
  unreachedRange: [number, number];
  skippedCalls: XraySkippedCall[];
  summary: string;
}

export interface XrayFsRead {
  path: string;
  method: string;
  line?: number;
}

export interface XrayCaseTrace {
  label?: string;
  args: unknown[];
  executedLines: XrayTraceStep[];
  branches: XrayBranchEvent[];
  earlyExit: XrayEarlyExit | null;
  unreachedLines: number[];
  unreachedRanges: Array<[number, number]>;
  skippedCalls: XraySkippedCall[];
  fsReads: XrayFsRead[];
  returnValue?: unknown;
  threw: boolean;
  thrownError?: { name: string; message: string };
  truncated: boolean;
  totalSteps: number;
}

export interface XrayDivergence {
  diverged: boolean;
  kind: "branch" | "line" | "local" | "return" | "throw" | "none";
  line?: number;
  condition?: string;
  variable?: string;
  leftLabel: string;
  rightLabel: string;
  leftValue?: unknown;
  rightValue?: unknown;
  leftLocals?: Record<string, unknown>;
  rightLocals?: Record<string, unknown>;
  changedLocals?: Array<{ name: string; left: unknown; right: unknown }>;
  summary: string;
}

export interface ProbeExecutionXrayOptions {
  target: string;
  args?: unknown[];
  cases?: Record<string, unknown[]>;
  compareWith?: unknown[];
  labelA?: string;
  labelB?: string;
  cwd?: string;
  timeoutMs?: number;
  restricted?: boolean;
}

export interface ProbeExecutionXrayResult {
  ok: boolean;
  mode: "trace" | "diff";
  language: "ts" | "js" | "python";
  target: string;
  file?: string;
  symbol?: string;
  functionRange?: [number, number];
  // Single-input fields (populated in mode === "trace")
  executedLines?: XrayTraceStep[];
  branches?: XrayBranchEvent[];
  earlyExit?: XrayEarlyExit | null;
  unreachedLines?: number[];
  unreachedRanges?: Array<[number, number]>;
  skippedCalls?: XraySkippedCall[];
  fsReads?: XrayFsRead[];
  returnValue?: unknown;
  threw?: boolean;
  thrownError?: { name: string; message: string };
  truncated?: boolean;
  totalSteps?: number;
  // Differential fields (populated in mode === "diff")
  labels?: [string, string];
  cases?: Record<string, XrayCaseTrace>;
  divergence?: XrayDivergence;
  durationMs: number;
  text: string;
  error?: string;
}

const MAX_TRACE_STEPS = 120;
const DEFAULT_TRACE_TIMEOUT_MS = 5_000;
const MAX_TRACE_TIMEOUT_MS = 15_000;
const WORKER_RPC_SAB_BYTES = 2 * 1024 * 1024;
const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const FS_CALLEE_RE = /(?:^|\.)(?:readFileSync|readFile|openSync|open|readdirSync|readdir|statSync|stat|lstatSync|existsSync|accessSync|createReadStream|writeFileSync|writeFile|read_text|read_bytes)$/;
const NET_CALLEE_RE = /(?:^|\.)(?:fetch|request|axios|got|urlopen|get|post|put|patch|delete)$/;
const DB_CALLEE_RE = /(?:^|\.)(?:query|execute|executemany|prepare|select|insert|update|findOne|findMany|aggregate)$/;

const KNOWN_XRAY_OPT_KEYS = new Set([
  "file", "line", "at", "runCmd", "cmd", "target", "args", "capture", "do",
  "cwd", "timeoutMs", "env", "cases", "compareWith", "labelA", "labelB",
]);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** Normalize positional or object `probe.xray(...)` arguments into a single options object. */
export function normalizeXrayCallArgs(
  first: unknown,
  second?: unknown,
  third?: unknown,
): Record<string, unknown> {
  if (typeof first === "function" || typeof first === "string") {
    const target = typeof first === "function" ? first.toString() : first.trim();
    const extra = isPlainRecord(third) ? { ...third } : {};
    if (Array.isArray(second)) {
      return { target, args: second, ...extra };
    }
    if (isPlainRecord(second)) {
      if (isPlainRecord(second.cases)) {
        return { target, ...second, ...extra };
      }
      const keys = Object.keys(second);
      const hasKnownOpt = keys.some((k) => KNOWN_XRAY_OPT_KEYS.has(k));
      if (!hasKnownOpt && keys.length >= 2 && keys.every((k) => Array.isArray(second[k]))) {
        return { target, cases: second, ...extra };
      }
      if (hasKnownOpt) {
        return { target, ...second, ...extra };
      }
      // Single plain-object argument passed directly (e.g. probe.xray("file.ts::fn", { progressive: true }))
      return { target, args: [second], ...extra };
    }
    if (second !== undefined) {
      return { target, args: [second], ...extra };
    }
    return { target, args: [], ...extra };
  }
  if (isPlainRecord(first)) {
    const out: Record<string, unknown> = { ...first };
    if (typeof out.target === "function") out.target = (out.target as Function).toString();
    return out;
  }
  return {};
}

/** Decide whether a normalized `probe.xray` call should route to execution/diff trace mode vs legacy breakpoint/do() mode. */
export function isExecutionTraceXrayCall(opts: Record<string, unknown>): boolean {
  const hasCases = isPlainRecord(opts.cases) && Object.keys(opts.cases).length >= 2;
  const hasCompareWith = Array.isArray(opts.compareWith);
  if (hasCases || hasCompareWith) return true;
  const hasBreakpoint =
    Boolean(opts.at)
    || opts.line !== undefined
    || Boolean(opts.runCmd)
    || Boolean(opts.cmd)
    || opts.do !== undefined;
  if (hasBreakpoint) return false;
  return typeof opts.target === "string" && opts.target.trim().length > 0;
}

function canonicalDir(p: string): string {
  const resolved = resolve(p);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
  return targetPath === rootPath || targetPath.startsWith(prefix);
}

function resolveTraceTarget(
  rawTarget: string,
  cwd: string,
  restricted = false,
): {
  kind: "js_file" | "js_inline" | "py_file";
  absPath?: string;
  relPath?: string;
  symbol?: string;
  inlineCode?: string;
  language: "ts" | "js" | "python";
} {
  const trimmed = String(rawTarget ?? "").trim();
  if (!trimmed) throw new Error("probe.xray() requires a non-empty target ('path/to/file.ts::symbol' or inline function)");
  const sepIdx = trimmed.lastIndexOf("::");
  if (sepIdx <= 0) {
    // Inline JS/TS function source
    return { kind: "js_inline", inlineCode: trimmed, symbol: "__jeito_inline__", language: "js" };
  }
  const rawFile = trimmed.slice(0, sepIdx).trim();
  const symbol = trimmed.slice(sepIdx + 2).trim();
  if (!rawFile || !symbol) {
    throw new Error(`Invalid probe.xray target '${trimmed}' — expected 'path/to/file.ts::symbol'`);
  }
  const rootCanon = canonicalDir(cwd);
  const candidate = isAbsolute(rawFile) ? resolve(rawFile) : resolve(rootCanon, rawFile);
  if (isSecretWorkspacePath(rawFile) || isSecretWorkspacePath(candidate) || isDotGitInternalPath(rawFile) || isDotGitInternalPath(candidate)) {
    throw new Error(`Refused sensitive file path: ${rawFile}`);
  }
  if (isSensitiveSystemPath(rawFile) || isSensitiveSystemPath(candidate)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawFile}`);
  }
  if (restricted && !isPathWithinRoot(candidate, rootCanon)) {
    throw new Error(`Refused path outside workspace: ${rawFile}`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`Target file not found: ${rawFile}`);
  }
  const realTarget = realpathSync(candidate);
  if (isSecretWorkspacePath(realTarget) || isDotGitInternalPath(realTarget)) {
    throw new Error(`Refused sensitive file path: ${rawFile}`);
  }
  if (isSensitiveSystemPath(realTarget)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawFile}`);
  }
  if (restricted && !isPathWithinRoot(realTarget, rootCanon)) {
    throw new Error(`Refused symlink escaping workspace: ${rawFile}`);
  }
  const relPath = relative(rootCanon, realTarget).replace(/\\/g, "/");
  const ext = extname(realTarget).toLowerCase();
  if (ext === ".py") {
    return { kind: "py_file", absPath: realTarget, relPath, symbol, language: "python" };
  }
  const language: "ts" | "js" = (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") ? "ts" : "js";
  return { kind: "js_file", absPath: realTarget, relPath, symbol, language };
}

function classifyCallKind(callee: string): XraySkippedCall["kind"] {
  if (FS_CALLEE_RE.test(callee)) return "fs";
  if (NET_CALLEE_RE.test(callee)) return "net";
  if (DB_CALLEE_RE.test(callee)) return "db";
  return "call";
}

function collectBindingNames(binding: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(binding)) {
    if (VALID_IDENT_RE.test(binding.text)) out.push(binding.text);
    return;
  }
  if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

type FunctionLikeTarget =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration;

function findTargetFunctionNode(sf: ts.SourceFile, symbol: string): FunctionLikeTarget | null {
  const dotIdx = symbol.indexOf(".");
  const className = dotIdx > 0 ? symbol.slice(0, dotIdx) : null;
  const methodName = dotIdx > 0 ? symbol.slice(dotIdx + 1) : symbol;

  let found: FunctionLikeTarget | null = null;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (!className) {
      if (ts.isFunctionDeclaration(node) && node.body) {
        if (node.name?.text === symbol) {
          found = node;
          return;
        }
        if (symbol === "default" && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
          found = node;
          return;
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === symbol && node.initializer) {
        const init = unwrapExpr(node.initializer);
        if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && init.body) {
          found = init;
          return;
        }
      }
      if (symbol === "default" && ts.isExportAssignment(node)) {
        const expr = unwrapExpr(node.expression);
        if ((ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) && expr.body) {
          found = expr;
          return;
        }
      }
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === symbol) {
        const init = unwrapExpr(node.initializer);
        if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && init.body) {
          found = init;
          return;
        }
      }
      if (ts.isMethodDeclaration(node) && node.body && ts.isIdentifier(node.name) && node.name.text === symbol) {
        found = node;
        return;
      }
    } else if (ts.isClassDeclaration(node) && node.name?.text === className) {
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.body && ts.isIdentifier(member.name) && member.name.text === methodName) {
          found = member;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function scriptKindForPath(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

export interface InstrumentedFunctionInfo {
  instrumentedSource: string;
  fnStartLine: number;
  fnEndLine: number;
  statementLines: number[];
  staticCalls: XraySkippedCall[];
  paramNames: string[];
}

function isNestedFunctionOrClass(node: ts.Node, rootFn: FunctionLikeTarget): boolean {
  if (node === rootFn) return false;
  return (
    ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isClassDeclaration(node)
    || ts.isClassExpression(node)
    || ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
  );
}

const ASSIGN_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

function isSimpleSafeLhs(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) return true;
  if (ts.isPropertyAccessExpression(expr)) return isSimpleSafeLhs(expr.expression);
  return false;
}

/** Instrument a single TS/TSX/JS/MJS/CJS function via TypeScript AST while preserving exact original 1-based line numbers. */
export function instrumentFunctionForXray(
  source: string,
  filePath: string,
  symbol: string,
): InstrumentedFunctionInfo {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKindForPath(filePath));
  const fnNode = findTargetFunctionNode(sf, symbol);
  if (!fnNode || !fnNode.body) {
    throw new Error(`Function symbol '${symbol}' not found in ${filePath}`);
  }

  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const textOf = (node: ts.Node): string => source.slice(node.getStart(sf), node.getEnd());
  const compactOf = (node: ts.Node): string => textOf(node).replace(/\s+/g, " ").trim().slice(0, 96);

  const fnStartLine = lineOf(fnNode.getStart(sf));
  const fnEndLine = lineOf(fnNode.getEnd());

  // 1. Collect static executable statement lines & static calls inside fnNode.body (excluding nested functions)
  const statementLineSet = new Set<number>();
  const staticCalls: XraySkippedCall[] = [];
  const collectStatic = (node: ts.Node) => {
    if (isNestedFunctionOrClass(node, fnNode)) return;
    if (
      ts.isStatement(node)
      && !ts.isBlock(node)
      && !ts.isEmptyStatement(node)
      && !ts.isFunctionDeclaration(node)
    ) {
      statementLineSet.add(lineOf(node.getStart(sf)));
    }
    if (ts.isCallExpression(node)) {
      const line = lineOf(node.getStart(sf));
      const callee = compactOf(node.expression);
      const snippet = compactOf(node);
      staticCalls.push({ line, callee, snippet, kind: classifyCallKind(callee) });
    }
    ts.forEachChild(node, collectStatic);
  };
  collectStatic(fnNode.body);
  const statementLines = [...statementLineSet].sort((a, b) => a - b);

  // 2. Recursive AST source-slicing rewriter (zero byte-offset collisions, exact original 1-based line numbers!)
  const paramNames: string[] = [];
  for (const param of fnNode.parameters) {
    collectBindingNames(param.name, paramNames);
  }
  const scopeStack: Set<string>[] = [new Set(paramNames)];

  const getVisibleLocals = (): string[] => {
    const out = new Set<string>();
    for (const s of scopeStack) {
      for (const name of s) out.add(name);
    }
    return [...out].slice(0, 24);
  };

  const buildLocalsThunk = (names: string[]): string => {
    if (names.length === 0) return "undefined";
    const entries = names.map((n) => `try{_l[${JSON.stringify(n)}]=${n};}catch{}`).join("");
    return `(()=>{const _l={};${entries}return _l;})`;
  };

  const rewriteNodeSlice = (node: ts.Node, replacements: Array<{ start: number; end: number; text: string }>): string => {
    const baseStart = node.getStart(sf);
    const baseEnd = node.getEnd();
    if (replacements.length === 0) return source.slice(baseStart, baseEnd);
    replacements.sort((a, b) => a.start - b.start);
    let out = "";
    let cursor = baseStart;
    for (const r of replacements) {
      if (r.start < cursor) continue;
      out += source.slice(cursor, r.start) + r.text;
      cursor = r.end;
    }
    out += source.slice(cursor, baseEnd);
    return out;
  };

  const rewriteExpr = (expr: ts.Expression): string => {
    if (isNestedFunctionOrClass(expr, fnNode)) return textOf(expr);
    if (ts.isConditionalExpression(expr)) {
      const line = lineOf(expr.getStart(sf));
      const condText = compactOf(expr.condition);
      const thunk = buildLocalsThunk(getVisibleLocals());
      return `(__jx.b(${line},${JSON.stringify(condText)},(${rewriteExpr(expr.condition)}),${thunk})?(${rewriteExpr(expr.whenTrue)}):(${rewriteExpr(expr.whenFalse)}))`;
    }
    if (ts.isParenthesizedExpression(expr)) {
      return `(${rewriteExpr(expr.expression)})`;
    }
    if (ts.isAwaitExpression(expr)) {
      return `await ${rewriteExpr(expr.expression)}`;
    }
    if (ts.isBinaryExpression(expr)) {
      const reps: Array<{ start: number; end: number; text: string }> = [
        { start: expr.left.getStart(sf), end: expr.left.getEnd(), text: rewriteExpr(expr.left) },
        { start: expr.right.getStart(sf), end: expr.right.getEnd(), text: rewriteExpr(expr.right) },
      ];
      return rewriteNodeSlice(expr, reps);
    }
    if (ts.isCallExpression(expr)) {
      const reps: Array<{ start: number; end: number; text: string }> = [];
      for (const arg of expr.arguments) {
        const rw = rewriteExpr(arg);
        if (rw !== textOf(arg)) reps.push({ start: arg.getStart(sf), end: arg.getEnd(), text: rw });
      }
      return rewriteNodeSlice(expr, reps);
    }
    if (ts.isArrayLiteralExpression(expr)) {
      const reps: Array<{ start: number; end: number; text: string }> = [];
      for (const el of expr.elements) {
        const rw = rewriteExpr(el);
        if (rw !== textOf(el)) reps.push({ start: el.getStart(sf), end: el.getEnd(), text: rw });
      }
      return rewriteNodeSlice(expr, reps);
    }
    if (ts.isObjectLiteralExpression(expr)) {
      const reps: Array<{ start: number; end: number; text: string }> = [];
      for (const prop of expr.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const rw = rewriteExpr(prop.initializer);
          if (rw !== textOf(prop.initializer)) {
            reps.push({ start: prop.initializer.getStart(sf), end: prop.initializer.getEnd(), text: rw });
          }
        } else if (ts.isSpreadAssignment(prop)) {
          const rw = rewriteExpr(prop.expression);
          if (rw !== textOf(prop.expression)) {
            reps.push({ start: prop.expression.getStart(sf), end: prop.expression.getEnd(), text: rw });
          }
        }
      }
      return rewriteNodeSlice(expr, reps);
    }
    return textOf(expr);
  };

  const rewriteBlockStatements = (stmts: ts.NodeArray<ts.Statement>, extraInitialNames: string[] = []): string => {
    scopeStack.push(new Set(extraInitialNames));
    try {
      const parts: string[] = [];
      for (const stmt of stmts) {
        parts.push(rewriteStatement(stmt));
      }
      return parts.join("\n");
    } finally {
      scopeStack.pop();
    }
  };

  const ensureBlockWrapped = (stmt: ts.Statement): string => {
    if (ts.isBlock(stmt)) return rewriteStatement(stmt);
    return `{ ${rewriteStatement(stmt)} }`;
  };

  const rewriteStatement = (stmt: ts.Statement): string => {
    if (isNestedFunctionOrClass(stmt, fnNode)) return textOf(stmt);
    const line = lineOf(stmt.getStart(sf));
    const curLocals = getVisibleLocals();

    if (ts.isBlock(stmt)) {
      return `{\n${rewriteBlockStatements(stmt.statements)}\n}`;
    }

    if (ts.isIfStatement(stmt)) {
      const condText = compactOf(stmt.expression);
      const rwCond = rewriteExpr(stmt.expression);
      const thunk = buildLocalsThunk(curLocals);
      const rwThen = ensureBlockWrapped(stmt.thenStatement);
      let out = `if (__jx.b(${line},${JSON.stringify(condText)},(${rwCond}),${thunk})) ${rwThen}`;
      if (stmt.elseStatement) {
        const rwElse = ts.isIfStatement(stmt.elseStatement)
          ? rewriteStatement(stmt.elseStatement)
          : ensureBlockWrapped(stmt.elseStatement);
        out += ` else ${rwElse}`;
      }
      return out;
    }

    if (ts.isReturnStatement(stmt)) {
      const thunk = buildLocalsThunk(curLocals);
      if (stmt.expression) {
        const rwExpr = rewriteExpr(stmt.expression);
        return `return __jx.r(${line},(${rwExpr}),${thunk});`;
      }
      return `return __jx.r(${line},undefined,${thunk});`;
    }

    if (ts.isThrowStatement(stmt)) {
      const thunk = buildLocalsThunk(curLocals);
      const rwExpr = rewriteExpr(stmt.expression);
      return `throw __jx.t(${line},(${rwExpr}),${thunk});`;
    }

    if (ts.isVariableStatement(stmt)) {
      const reps: Array<{ start: number; end: number; text: string }> = [];
      const declaredNames: string[] = [];
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, declaredNames);
        if (decl.initializer) {
          const rw = rewriteExpr(decl.initializer);
          if (rw !== textOf(decl.initializer)) {
            reps.push({ start: decl.initializer.getStart(sf), end: decl.initializer.getEnd(), text: rw });
          }
        }
      }
      const declSrc = rewriteNodeSlice(stmt, reps);
      const topScope = scopeStack[scopeStack.length - 1]!;
      for (const n of declaredNames) topScope.add(n);
      const thunkAfter = buildLocalsThunk(getVisibleLocals());
      const hooks = declaredNames
        .slice(0, 4)
        .map((n) => `try{__jx.a(${line},${JSON.stringify(n)},${n},${thunkAfter});}catch{}`)
        .join(" ");
      return hooks ? `${declSrc}\n${hooks}` : declSrc;
    }

    if (ts.isExpressionStatement(stmt)) {
      const expr = stmt.expression;
      const rw = rewriteExpr(expr);
      const thunk = buildLocalsThunk(curLocals);
      if (ts.isBinaryExpression(expr) && ASSIGN_OPS.has(expr.operatorToken.kind)) {
        const lhsText = compactOf(expr.left);
        if (isSimpleSafeLhs(expr.left)) {
          return `${rw};\ntry{__jx.a(${line},${JSON.stringify(lhsText)},(${lhsText}),${thunk});}catch{}`;
        }
        return `${rw};\n__jx.a(${line},${JSON.stringify(lhsText)},undefined,${thunk});`;
      }
      const innerCall = ts.isAwaitExpression(expr) ? expr.expression : expr;
      if (ts.isCallExpression(innerCall)) {
        const callSnippet = compactOf(innerCall);
        return `__jx.c(${line},${JSON.stringify(callSnippet)},${thunk});\n${rw};`;
      }
      return `${rw};`;
    }

    if (ts.isSwitchStatement(stmt)) {
      const exprText = compactOf(stmt.expression);
      const rwExpr = rewriteExpr(stmt.expression);
      const thunk = buildLocalsThunk(curLocals);
      const clauses = stmt.caseBlock.clauses.map((clause) => {
        const cLine = lineOf(clause.getStart(sf));
        const head = ts.isCaseClause(clause)
          ? `case ${textOf(clause.expression)}:`
          : "default:";
        const label = ts.isCaseClause(clause)
          ? `case ${compactOf(clause.expression)}`
          : "default";
        const body = rewriteBlockStatements(clause.statements);
        return `${head}\n__jx.sc(${cLine},${JSON.stringify(label)},${buildLocalsThunk(getVisibleLocals())});\n${body}`;
      });
      return `switch (__jx.sw(${line},${JSON.stringify(exprText)},(${rwExpr}),${thunk})) {\n${clauses.join("\n")}\n}`;
    }

    if (ts.isForStatement(stmt)) {
      const loopNames: string[] = [];
      if (stmt.initializer && ts.isVariableDeclarationList(stmt.initializer)) {
        for (const d of stmt.initializer.declarations) collectBindingNames(d.name, loopNames);
      }
      scopeStack.push(new Set(loopNames));
      try {
        const initTxt = stmt.initializer ? textOf(stmt.initializer) : "";
        const condTxt = stmt.condition ? textOf(stmt.condition) : "";
        const incTxt = stmt.incrementor ? textOf(stmt.incrementor) : "";
        return `for (${initTxt}; ${condTxt}; ${incTxt}) ${ensureBlockWrapped(stmt.statement)}`;
      } finally {
        scopeStack.pop();
      }
    }

    if (ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) {
      const loopNames: string[] = [];
      if (ts.isVariableDeclarationList(stmt.initializer)) {
        for (const d of stmt.initializer.declarations) collectBindingNames(d.name, loopNames);
      }
      scopeStack.push(new Set(loopNames));
      try {
        const kw = ts.isForOfStatement(stmt) ? "of" : "in";
        const awaitKw = ts.isForOfStatement(stmt) && stmt.awaitModifier ? "await " : "";
        return `for ${awaitKw}(${textOf(stmt.initializer)} ${kw} ${rewriteExpr(stmt.expression)}) ${ensureBlockWrapped(stmt.statement)}`;
      } finally {
        scopeStack.pop();
      }
    }

    if (ts.isWhileStatement(stmt)) {
      return `while (${textOf(stmt.expression)}) ${ensureBlockWrapped(stmt.statement)}`;
    }

    if (ts.isDoStatement(stmt)) {
      return `do ${ensureBlockWrapped(stmt.statement)} while (${textOf(stmt.expression)});`;
    }

    if (ts.isTryStatement(stmt)) {
      const rwTry = rewriteStatement(stmt.tryBlock);
      let rwCatch = "";
      if (stmt.catchClause) {
        const catchNames: string[] = [];
        if (stmt.catchClause.variableDeclaration) {
          collectBindingNames(stmt.catchClause.variableDeclaration.name, catchNames);
        }
        const catchHead = stmt.catchClause.variableDeclaration
          ? `catch (${textOf(stmt.catchClause.variableDeclaration)})`
          : "catch";
        rwCatch = ` ${catchHead} {\n${rewriteBlockStatements(stmt.catchClause.block.statements, catchNames)}\n}`;
      }
      const rwFinally = stmt.finallyBlock ? ` finally ${rewriteStatement(stmt.finallyBlock)}` : "";
      return `try ${rwTry}${rwCatch}${rwFinally}`;
    }

    return textOf(stmt);
  };

  let rewrittenBody: string;
  const entryThunk = buildLocalsThunk(paramNames);
  if (ts.isBlock(fnNode.body)) {
    const inner = rewriteBlockStatements(fnNode.body.statements);
    rewrittenBody = `{\nconst __jx = globalThis.__jeitoXrayRt;\n__jx.enter(${fnStartLine},${entryThunk});\n${inner}\n}`;
  } else {
    const exprLine = lineOf(fnNode.body.getStart(sf));
    const rwExpr = rewriteExpr(fnNode.body);
    rewrittenBody = `{\nconst __jx = globalThis.__jeitoXrayRt;\n__jx.enter(${fnStartLine},${entryThunk});\nreturn __jx.r(${exprLine},(${rwExpr}),${entryThunk});\n}`;
  }

  const bodyStart = fnNode.body.getStart(sf);
  const bodyEnd = fnNode.body.getEnd();
  const instrumentedSource = source.slice(0, bodyStart) + rewrittenBody + source.slice(bodyEnd);

  return {
    instrumentedSource,
    fnStartLine,
    fnEndLine,
    statementLines,
    staticCalls,
    paramNames,
  };
}

// ---------------------------------------------------------------------------
// Read-only Node `--permission` Worker for TS/TSX/JS/MJS/CJS Execution X-Ray
// ---------------------------------------------------------------------------

const XRAY_JS_WORKER_SCRIPT = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const nodeModule = require("node:module");
const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const { dirname, extname } = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");

const {
  sab,
  mode,
  code,
  absPath,
  symbol,
  isCjs,
  cases,
  maxSteps,
} = workerData;

const origReadFileSync = fs.readFileSync.bind(fs);
const origReadFile = fs.readFile.bind(fs);
const origOpenSync = fs.openSync.bind(fs);
const origCreateReadStream = fs.createReadStream.bind(fs);
const origPromisesReadFile = fsPromises.readFile.bind(fsPromises);

const rpcCtrl = new Int32Array(sab, 0, 2);
const rpcBuf = new Uint8Array(sab, 8);
const dec = new TextDecoder();

function hostRpc(op, payload) {
  Atomics.store(rpcCtrl, 0, 0);
  parentPort.postMessage({ __rpc: true, op, ...payload });
  Atomics.wait(rpcCtrl, 0, 0);
  const status = Atomics.load(rpcCtrl, 0);
  const byteLen = Atomics.load(rpcCtrl, 1);
  const parsed = JSON.parse(dec.decode(rpcBuf.subarray(0, byteLen)));
  if (status === 2) throw new Error(parsed.error || ("host rpc failed: " + op));
  return parsed.value;
}

function cloneSafe(v, depth = 0) {
  if (v === null || v === undefined || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") return Number.isNaN(v) ? "NaN" : (Object.is(v, -0) ? -0 : (Number.isFinite(v) ? v : String(v)));
  if (typeof v === "bigint") return v.toString() + "n";
  if (v instanceof Error) return { name: v.name, message: v.message };
  if (v instanceof Date) return v.toISOString();
  if (depth >= 3) return String(v);
  if (Array.isArray(v)) return v.slice(0, 32).map((x) => cloneSafe(x, depth + 1));
  if (typeof v === "object") {
    const out = {};
    const entries = Object.entries(v).slice(0, 24);
    for (const [k, val] of entries) out[k] = cloneSafe(val, depth + 1);
    return out;
  }
  return typeof v === "function" ? "[Function " + (v.name || "anonymous") + "]" : String(v);
}

function previewValue(v) {
  try {
    const c = cloneSafe(v);
    const s = typeof c === "string" ? JSON.stringify(c) : JSON.stringify(c);
    if (typeof s !== "string") return String(c).slice(0, 80);
    return s.length > 80 ? s.slice(0, 77) + "..." : s;
  } catch {
    return String(v).slice(0, 80);
  }
}

let activeTrace = null;
let traceActive = false;

function recordFsRead(method, target) {
  if (!traceActive || !activeTrace) return;
  let pathStr = "";
  try {
    if (typeof target === "string") pathStr = target;
    else if (target instanceof URL) pathStr = fileURLToPath(target);
    else if (Buffer.isBuffer(target)) pathStr = target.toString("utf8");
    else return;
  } catch {
    pathStr = String(target);
  }
  if (!pathStr) return;
  if (activeTrace.fsReads.length < 64) {
    activeTrace.fsReads.push({ path: pathStr, method, line: activeTrace.lastLine || undefined });
  }
}

// Hook fs reads (both CJS and ESM via syncBuiltinESMExports)
fs.readFileSync = function (p, ...rest) {
  recordFsRead("readFileSync", p);
  return origReadFileSync(p, ...rest);
};
fs.readFile = function (p, ...rest) {
  recordFsRead("readFile", p);
  return origReadFile(p, ...rest);
};
fs.openSync = function (p, ...rest) {
  recordFsRead("openSync", p);
  return origOpenSync(p, ...rest);
};
fs.createReadStream = function (p, ...rest) {
  recordFsRead("createReadStream", p);
  return origCreateReadStream(p, ...rest);
};
fs.promises.readFile = function (p, ...rest) {
  recordFsRead("promises.readFile", p);
  return origPromisesReadFile(p, ...rest);
};
fsPromises.readFile = fs.promises.readFile;
if (typeof nodeModule.syncBuiltinESMExports === "function") {
  try { nodeModule.syncBuiltinESMExports(); } catch {}
}

function createTraceState() {
  return {
    steps: [],
    branches: [],
    executedLineSet: new Set(),
    fsReads: [],
    totalSteps: 0,
    truncated: false,
    lastLine: 0,
    lastBranch: null,
    exitEvent: null,
    switchExpr: null,
  };
}

function pushStep(step, isExit = false) {
  if (!activeTrace) return;
  activeTrace.lastLine = step.line;
  activeTrace.executedLineSet.add(step.line);
  activeTrace.totalSteps++;
  if (activeTrace.steps.length < maxSteps) {
    activeTrace.steps.push(step);
  } else {
    activeTrace.truncated = true;
    if (isExit) {
      activeTrace.steps[activeTrace.steps.length - 1] = step;
    }
  }
}

function safeLocals(fn) {
  if (typeof fn !== "function") return undefined;
  try {
    return cloneSafe(fn());
  } catch {
    return undefined;
  }
}

globalThis.__jeitoXrayRt = {
  enter(line, localsFn) {
    if (!traceActive || !activeTrace) return;
    const locals = safeLocals(localsFn);
    pushStep({
      line,
      kind: "enter",
      summary: "enter(" + Object.keys(locals || {}).join(", ") + ")",
      locals,
    });
  },
  b(line, condText, val, localsFn) {
    if (traceActive && activeTrace) {
      const res = Boolean(val);
      const locals = safeLocals(localsFn);
      const summary = condText + " -> " + String(res);
      activeTrace.lastBranch = { line, condition: condText, result: res };
      if (activeTrace.branches.length < maxSteps) {
        activeTrace.branches.push({ line, condition: condText, result: res, summary });
      }
      pushStep({
        line,
        kind: "branch",
        condition: condText,
        branchResult: res,
        summary,
        valuePreview: String(res),
        locals,
      });
    }
    return val;
  },
  sw(line, exprText, val, localsFn) {
    if (traceActive && activeTrace) {
      activeTrace.switchExpr = { line, exprText, val: cloneSafe(val) };
      pushStep({
        line,
        kind: "branch",
        condition: "switch (" + exprText + ")",
        summary: "switch (" + exprText + ") = " + previewValue(val),
        valuePreview: previewValue(val),
        locals: safeLocals(localsFn),
      });
    }
    return val;
  },
  sc(line, caseLabel, localsFn) {
    if (traceActive && activeTrace) {
      const cond = activeTrace.switchExpr ? activeTrace.switchExpr.exprText + " === " + caseLabel : caseLabel;
      if (activeTrace.branches.length < maxSteps) {
        activeTrace.branches.push({ line, condition: cond, result: true, summary: caseLabel + " -> matched" });
      }
      pushStep({
        line,
        kind: "branch",
        condition: cond,
        branchResult: true,
        summary: caseLabel + " -> matched",
        valuePreview: "true",
        locals: safeLocals(localsFn),
      });
    }
  },
  a(line, varName, val, localsFn) {
    if (traceActive && activeTrace) {
      pushStep({
        line,
        kind: "assign",
        variable: varName,
        value: cloneSafe(val),
        summary: varName + " = " + previewValue(val),
        valuePreview: previewValue(val),
        locals: safeLocals(localsFn),
      });
    }
  },
  c(line, callText, localsFn) {
    if (traceActive && activeTrace) {
      pushStep({
        line,
        kind: "call",
        summary: callText,
        locals: safeLocals(localsFn),
      });
    }
  },
  r(line, val, localsFn) {
    if (traceActive && activeTrace) {
      const cloned = cloneSafe(val);
      const prev = previewValue(val);
      activeTrace.exitEvent = {
        line,
        kind: "return",
        reason: activeTrace.lastBranch ? (activeTrace.lastBranch.condition + " -> " + activeTrace.lastBranch.result) : undefined,
      };
      pushStep({
        line,
        kind: "return",
        value: cloned,
        summary: "return " + prev,
        valuePreview: prev,
        locals: safeLocals(localsFn),
      }, true);
    }
    return val;
  },
  t(line, err, localsFn) {
    if (traceActive && activeTrace) {
      const name = err && typeof err === "object" && typeof err.name === "string" ? err.name : "Error";
      const msg = err && typeof err === "object" && typeof err.message === "string" ? err.message : String(err);
      activeTrace.exitEvent = {
        line,
        kind: "throw",
        reason: activeTrace.lastBranch ? (activeTrace.lastBranch.condition + " -> " + activeTrace.lastBranch.result) : undefined,
      };
      pushStep({
        line,
        kind: "throw",
        summary: "throw " + name + ": " + msg.slice(0, 80),
        valuePreview: name + ": " + msg.slice(0, 60),
        locals: safeLocals(localsFn),
      }, true);
    }
    return err;
  },
};

const TARGET_URL = "jeito-xray://target/" + encodeURIComponent(absPath || "inline.mjs");
const STYLE_EXTS = new Set([".css", ".scss", ".sass", ".less", ".styl"]);
const BINARY_EXTS = new Set([".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".avif", ".woff", ".woff2", ".ttf", ".eot", ".otf", ".mp4", ".webm", ".mp3", ".wav", ".pdf", ".wasm"]);

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === TARGET_URL) return { url: specifier, shortCircuit: true };
      if (context.parentURL === TARGET_URL && absPath) {
        const realParent = pathToFileURL(absPath).href;
        try {
          return nextResolve(specifier, { ...context, parentURL: realParent });
        } catch (err) {
          const resolved = hostRpc("resolveAlias", { specifier, parentDir: dirname(absPath) });
          if (resolved) return { url: pathToFileURL(resolved).href, shortCircuit: true };
          throw err;
        }
      }
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (context.parentURL && context.parentURL.startsWith("file:")) {
          const resolved = hostRpc("resolveAlias", { specifier, parentDir: dirname(fileURLToPath(context.parentURL)) });
          if (resolved) return { url: pathToFileURL(resolved).href, shortCircuit: true };
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url === TARGET_URL) return { format: "module", source: code, shortCircuit: true };
      if (url.startsWith("file:")) {
        const fp = fileURLToPath(url.split(/[?#]/)[0]);
        const ext = extname(fp).toLowerCase();
        if (STYLE_EXTS.has(ext) || BINARY_EXTS.has(ext)) {
          return { format: "module", source: hostRpc("assetStub", { filePath: fp }), shortCircuit: true };
        }
        if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".jsx") {
          const raw = origReadFileSync(fp, "utf8");
          const out = hostRpc("transpile", { source: raw, filePath: fp });
          return { format: "module", source: out, shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });
}

function resolveTargetFn(mod, sym, isInline) {
  if (isInline) {
    if (typeof mod.default === "function") return mod.default;
    for (const v of Object.values(mod)) if (typeof v === "function") return v;
    return null;
  }
  if (typeof mod.__jeito_probe_target__ === "function") return mod.__jeito_probe_target__;
  if (sym && typeof mod[sym] === "function") return mod[sym];
  if (typeof mod.default === "function") return mod.default;
  if (sym && sym.includes(".")) {
    const [cls, meth] = sym.split(".");
    const C = mod[cls];
    if (C && C.prototype && typeof C.prototype[meth] === "function") return C.prototype[meth];
    if (C && typeof C[meth] === "function") return C[meth];
  }
  return null;
}

(async () => {
  try {
    let fn = null;
    if (isCjs && absPath) {
      const cjsReq = nodeModule.createRequire(absPath);
      const cjsMod = { exports: {} };
      const wrapper = new Function("require", "exports", "module", "__filename", "__dirname", code + "\nreturn typeof " + symbol + " === 'function' ? " + symbol + " : undefined;");
      const localSym = wrapper(cjsReq, cjsMod.exports, cjsMod, absPath, dirname(absPath));
      fn = (typeof cjsMod.exports?.[symbol] === "function" ? cjsMod.exports[symbol] : null)
        || (typeof cjsMod.exports === "function" ? cjsMod.exports : null)
        || (typeof localSym === "function" ? localSym : null);
    } else {
      const mod = await import(TARGET_URL);
      fn = resolveTargetFn(mod, symbol, mode === "js_inline");
    }
    if (typeof fn !== "function") {
      throw new Error("Target '" + (symbol || "inline") + "' is not a callable function");
    }

    const outCases = [];
    for (const c of cases) {
      activeTrace = createTraceState();
      traceActive = true;
      let returnValue = undefined;
      let threw = false;
      let thrownError = undefined;
      try {
        const res = await fn(...(Array.isArray(c.args) ? c.args : [c.args]));
        returnValue = cloneSafe(res);
      } catch (err) {
        threw = true;
        const name = err && typeof err === "object" && typeof err.name === "string" ? err.name : "Error";
        const message = err && typeof err === "object" && typeof err.message === "string" ? err.message : String(err);
        thrownError = { name, message };
      } finally {
        traceActive = false;
      }
      outCases.push({
        label: c.label,
        args: cloneSafe(c.args),
        steps: activeTrace.steps,
        branches: activeTrace.branches,
        executedLineNumbers: [...activeTrace.executedLineSet].sort((a, b) => a - b),
        exitEvent: activeTrace.exitEvent,
        fsReads: activeTrace.fsReads,
        returnValue,
        threw,
        ...(thrownError ? { thrownError } : {}),
        truncated: activeTrace.truncated,
        totalSteps: activeTrace.totalSteps,
      });
    }

    parentPort.postMessage({ __done: true, ok: true, cases: outCases });
  } catch (err) {
    parentPort.postMessage({ __done: true, ok: false, error: err && err.message ? err.message : String(err) });
  }
})();
`;

function runXrayJsWorker(
  cwd: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<any> {
  const sab = new SharedArrayBuffer(WORKER_RPC_SAB_BYTES);
  const rpcCtrl = new Int32Array(sab, 0, 2);
  const rpcBuf = new Uint8Array(sab, 8);
  const enc = new TextEncoder();

  const cwdResolved = resolve(cwd);
  const cwdReal = canonicalDir(cwd);
  const nodeExecDir = canonicalDir(dirname(process.execPath));
  const readAllowDirs = new Set<string>([cwdResolved, cwdReal, nodeExecDir]);
  let curDir = cwdReal;
  for (let up = 0; up < 6; up++) {
    const nm = join(curDir, "node_modules");
    if (existsSync(nm)) {
      readAllowDirs.add(nm);
      readAllowDirs.add(canonicalDir(nm));
    }
    const parent = dirname(curDir);
    if (!parent || parent === curDir) break;
    curDir = parent;
  }
  const stripFlags = process.execArgv.filter(
    (f) => f === "--experimental-strip-types" || f === "--no-experimental-strip-types",
  );
  const workerExecArgv: string[] = ["--no-warnings", ...stripFlags, "--permission"];
  for (const dir of readAllowDirs) {
    workerExecArgv.push(`--allow-fs-read=${dir}`, `--allow-fs-read=${join(dir, "*")}`);
  }

  return new Promise((resolvePromise) => {
    let settled = false;
    const worker = new Worker(XRAY_JS_WORKER_SCRIPT, {
      eval: true,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH ?? "",
        HOME: tmpdir(),
      },
      execArgv: workerExecArgv,
      workerData: { ...payload, sab },
    });

    const finish = (res: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      worker.terminate().catch(() => {});
      resolvePromise(res);
    };

    const onAbort = () => finish({ ok: false, error: "probe.xray aborted" });
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish({ ok: false, error: `probe.xray timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    worker.on("message", (msg: any) => {
      if (msg && msg.__rpc) {
        let status = 1;
        let body: string;
        try {
          if (msg.op === "resolveAlias") {
            const resolved = resolveAliasOrExtensionless(String(msg.specifier ?? ""), String(msg.parentDir ?? cwdReal));
            body = JSON.stringify({ value: resolved });
          } else if (msg.op === "transpile") {
            const out = transpileTsxSource(String(msg.source ?? ""), String(msg.filePath ?? "mod.ts"));
            body = JSON.stringify({ value: out });
          } else if (msg.op === "assetStub") {
            const stub = createAssetStubSource(String(msg.filePath ?? "asset.css"));
            body = JSON.stringify({ value: stub });
          } else {
            status = 2;
            body = JSON.stringify({ error: `Unknown rpc op: ${msg.op}` });
          }
        } catch (err) {
          status = 2;
          body = JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
        }
        const encoded = enc.encode(body);
        if (encoded.byteLength > rpcBuf.byteLength) {
          status = 2;
          const errEnc = enc.encode(JSON.stringify({ error: "RPC response exceeded buffer" }));
          rpcBuf.set(errEnc, 0);
          Atomics.store(rpcCtrl, 1, errEnc.byteLength);
        } else {
          rpcBuf.set(encoded, 0);
          Atomics.store(rpcCtrl, 1, encoded.byteLength);
        }
        Atomics.store(rpcCtrl, 0, status);
        Atomics.notify(rpcCtrl, 0, 1);
        return;
      }
      if (msg && msg.__done) {
        finish(msg);
      }
    });

    worker.once("error", (err) => finish({ ok: false, error: err.message }));
    worker.once("exit", (code) => {
      if (!settled) finish({ ok: false, error: `probe.xray worker exited unexpectedly (code ${code})` });
    });
  });
}

// ---------------------------------------------------------------------------
// Python Read-Only Execution & Differential X-Ray (`sys.settrace` + `ast`)
// ---------------------------------------------------------------------------

const XRAY_PYTHON_TRACE_SCRIPT = [
  "import ast, builtins, importlib.util, io, json, os, pathlib, sys",
  "payload = json.loads(sys.stdin.read())",
  "cwd = payload['cwd']",
  "abs_path = payload['absPath']",
  "symbol = payload['symbol']",
  "cases = payload['cases']",
  "max_steps = int(payload.get('maxSteps', 120))",
  "if cwd not in sys.path: sys.path.insert(0, cwd)",
  "parent_dir = os.path.dirname(abs_path)",
  "if parent_dir and parent_dir not in sys.path: sys.path.insert(0, parent_dir)",
  "with open(abs_path, 'r', encoding='utf-8') as _f: src = _f.read()",
  "src_lines = src.splitlines()",
  "tree = ast.parse(src, filename=abs_path)",
  "fn_node = None",
  "for node in ast.walk(tree):",
  "    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == symbol:",
  "        fn_node = node; break",
  "if fn_node is None:",
  "    print(json.dumps({'ok': False, 'error': f\"Function symbol '{symbol}' not found in {abs_path}\"}))",
  "    sys.exit(0)",
  "fn_start = fn_node.lineno",
  "fn_end = getattr(fn_node, 'end_lineno', fn_start)",
  "stmt_lines = set()",
  "if_map = {}",
  "assign_lines = {}",
  "return_lines = set()",
  "raise_lines = set()",
  "static_calls = []",
  "def _unparse(n):",
  "    try: return ast.unparse(n)[:96]",
  "    except Exception: return ''",
  "def _walk_body(nodes):",
  "    for st in nodes:",
  "        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): continue",
  "        stmt_lines.add(st.lineno)",
  "        if isinstance(st, ast.If):",
  "            body_lines = set()",
  "            for b in st.body:",
  "                for sub in ast.walk(b):",
  "                    if hasattr(sub, 'lineno'): body_lines.add(sub.lineno)",
  "            if_map[st.lineno] = {'cond': _unparse(st.test), 'body_lines': body_lines}",
  "            _walk_body(st.body); _walk_body(st.orelse)",
  "        elif isinstance(st, (ast.For, ast.AsyncFor, ast.While)):",
  "            _walk_body(st.body); _walk_body(st.orelse)",
  "        elif isinstance(st, ast.Try):",
  "            _walk_body(st.body); _walk_body(st.orelse); _walk_body(st.finalbody)",
  "            for h in st.handlers: _walk_body(h.body)",
  "        elif isinstance(st, ast.With):",
  "            _walk_body(st.body)",
  "        elif isinstance(st, ast.Assign):",
  "            assign_lines[st.lineno] = ', '.join(_unparse(t) for t in st.targets)",
  "        elif isinstance(st, ast.AnnAssign):",
  "            assign_lines[st.lineno] = _unparse(st.target)",
  "        elif isinstance(st, ast.AugAssign):",
  "            assign_lines[st.lineno] = _unparse(st.target)",
  "        elif isinstance(st, ast.Return):",
  "            return_lines.add(st.lineno)",
  "        elif isinstance(st, ast.Raise):",
  "            raise_lines.add(st.lineno)",
  "        for sub in ast.walk(st):",
  "            if isinstance(sub, ast.Call) and hasattr(sub, 'lineno'):",
  "                callee = _unparse(sub.func)",
  "                static_calls.append({'line': sub.lineno, 'callee': callee, 'snippet': _unparse(sub)})",
  "_walk_body(fn_node.body)",
  "def _safe(v, d=0):",
  "    if v is None or isinstance(v, (bool, int, str)): return v",
  "    if isinstance(v, float): return str(v) if (v != v or v == float('inf') or v == float('-inf')) else v",
  "    if d >= 3: return repr(v)[:80]",
  "    if isinstance(v, (list, tuple)): return [_safe(x, d+1) for x in v[:32]]",
  "    if isinstance(v, dict): return {str(k): _safe(val, d+1) for k, val in list(v.items())[:24]}",
  "    return repr(v)[:80]",
  "def _prev(v):",
  "    try: s = json.dumps(_safe(v))",
  "    except Exception: s = repr(v)",
  "    return s if len(s) <= 80 else s[:77] + '...'",
  "spec = importlib.util.spec_from_file_location('__jeito_xray_mod__', abs_path)",
  "mod = importlib.util.module_from_spec(spec)",
  "spec.loader.exec_module(mod)",
  "fn = getattr(mod, symbol, None)",
  "if not callable(fn):",
  "    print(json.dumps({'ok': False, 'error': f\"Target '{symbol}' is not callable\"}))",
  "    sys.exit(0)",
  "orig_open = builtins.open",
  "orig_read_text = pathlib.Path.read_text",
  "orig_read_bytes = pathlib.Path.read_bytes",
  "active = {'on': False, 'reads': [], 'last_line': 0}",
  "def _hook_open(file, *a, **kw):",
  "    if active['on'] and len(active['reads']) < 64:",
  "        active['reads'].append({'path': str(file), 'method': 'open', 'line': active['last_line'] or None})",
  "    return orig_open(file, *a, **kw)",
  "def _hook_read_text(self, *a, **kw):",
  "    if active['on'] and len(active['reads']) < 64:",
  "        active['reads'].append({'path': str(self), 'method': 'Path.read_text', 'line': active['last_line'] or None})",
  "    return orig_read_text(self, *a, **kw)",
  "def _hook_read_bytes(self, *a, **kw):",
  "    if active['on'] and len(active['reads']) < 64:",
  "        active['reads'].append({'path': str(self), 'method': 'Path.read_bytes', 'line': active['last_line'] or None})",
  "    return orig_read_bytes(self, *a, **kw)",
  "builtins.open = _hook_open",
  "pathlib.Path.read_text = _hook_read_text",
  "pathlib.Path.read_bytes = _hook_read_bytes",
  "out_cases = []",
  "target_code = fn.__code__",
  "for c in cases:",
  "    steps = []",
  "    branches = []",
  "    exec_lines = set()",
  "    total_steps = [0]",
  "    truncated = [False]",
  "    pending_if = [None]",
  "    pending_assign = [None]",
  "    last_branch = [None]",
  "    exit_event = [None]",
  "    active['reads'] = []",
  "    active['last_line'] = fn_start",
  "    def _push(st, is_exit=False):",
  "        total_steps[0] += 1",
  "        if len(steps) < max_steps: steps.append(st)",
  "        else:",
  "            truncated[0] = True",
  "            if is_exit: steps[-1] = st",
  "    def _flush_pending_assign(frame):",
  "        if pending_assign[0] is not None:",
  "            pl, pname = pending_assign[0]",
  "            pending_assign[0] = None",
  "            locs = {k: _safe(v) for k, v in frame.f_locals.items() if not k.startswith('__')}",
  "            val = locs.get(pname)",
  "            _push({'line': pl, 'kind': 'assign', 'variable': pname, 'value': val, 'summary': f'{pname} = {_prev(val)}', 'valuePreview': _prev(val), 'locals': locs})",
  "    def _tracer(frame, event, arg):",
  "        if frame.f_code is not target_code: return None",
  "        ln = frame.f_lineno",
  "        active['last_line'] = ln",
  "        locs = {k: _safe(v) for k, v in frame.f_locals.items() if not k.startswith('__')}",
  "        if event == 'call':",
  "            exec_lines.add(ln)",
  "            _push({'line': ln, 'kind': 'enter', 'summary': 'enter(' + ', '.join(locs.keys()) + ')', 'locals': locs})",
  "            return _tracer",
  "        if event == 'line':",
  "            _flush_pending_assign(frame)",
  "            if pending_if[0] is not None:",
  "                if_ln, info, if_locs = pending_if[0]",
  "                pending_if[0] = None",
  "                res = ln in info['body_lines']",
  "                summary = f\"{info['cond']} -> {str(res).lower()}\"",
  "                last_branch[0] = {'line': if_ln, 'condition': info['cond'], 'result': res}",
  "                if len(branches) < max_steps: branches.append({'line': if_ln, 'condition': info['cond'], 'result': res, 'summary': summary})",
  "                _push({'line': if_ln, 'kind': 'branch', 'condition': info['cond'], 'branchResult': res, 'summary': summary, 'valuePreview': str(res).lower(), 'locals': if_locs})",
  "            exec_lines.add(ln)",
  "            if ln in if_map:",
  "                pending_if[0] = (ln, if_map[ln], locs)",
  "            elif ln in assign_lines:",
  "                pending_assign[0] = (ln, assign_lines[ln])",
  "            elif ln not in return_lines and ln not in raise_lines:",
  "                line_txt = src_lines[ln - 1].strip()[:96] if 1 <= ln <= len(src_lines) else f'L{ln}'",
  "                _push({'line': ln, 'kind': 'call', 'summary': line_txt, 'locals': locs})",
  "            return _tracer",
  "        if event == 'return':",
  "            _flush_pending_assign(frame)",
  "            if pending_if[0] is not None:",
  "                if_ln, info, if_locs = pending_if[0]",
  "                pending_if[0] = None",
  "                summary = f\"{info['cond']} -> false\"",
  "                last_branch[0] = {'line': if_ln, 'condition': info['cond'], 'result': False}",
  "                if len(branches) < max_steps: branches.append({'line': if_ln, 'condition': info['cond'], 'result': False, 'summary': summary})",
  "                _push({'line': if_ln, 'kind': 'branch', 'condition': info['cond'], 'branchResult': False, 'summary': summary, 'valuePreview': 'false', 'locals': if_locs})",
  "            exec_lines.add(ln)",
  "            if exit_event[0] is None:",
  "                exit_event[0] = {'line': ln, 'kind': 'return', 'reason': (last_branch[0]['condition'] + ' -> ' + str(last_branch[0]['result']).lower()) if last_branch[0] else None}",
  "            _push({'line': ln, 'kind': 'return', 'value': _safe(arg), 'summary': 'return ' + _prev(arg), 'valuePreview': _prev(arg), 'locals': locs}, True)",
  "            return None",
  "        if event == 'exception':",
  "            exc_type, exc_val, _ = arg",
  "            exec_lines.add(ln)",
  "            exit_event[0] = {'line': ln, 'kind': 'throw', 'reason': (last_branch[0]['condition'] + ' -> ' + str(last_branch[0]['result']).lower()) if last_branch[0] else None}",
  "            _push({'line': ln, 'kind': 'throw', 'summary': f'raise {exc_type.__name__}: {str(exc_val)[:80]}', 'valuePreview': f'{exc_type.__name__}: {str(exc_val)[:60]}', 'locals': locs}, True)",
  "            return _tracer",
  "        return _tracer",
  "    active['on'] = True",
  "    ret_val = None; threw = False; thrown_err = None",
  "    sys.settrace(_tracer)",
  "    try:",
  "        a = c['args'] if isinstance(c['args'], list) else [c['args']]",
  "        ret_val = _safe(fn(*a))",
  "    except Exception as ex:",
  "        threw = True; thrown_err = {'name': type(ex).__name__, 'message': str(ex)}",
  "    finally:",
  "        sys.settrace(None)",
  "        active['on'] = False",
  "    out_cases.append({",
  "        'label': c.get('label'), 'args': _safe(c['args']), 'steps': steps, 'branches': branches,",
  "        'executedLineNumbers': sorted(exec_lines), 'exitEvent': exit_event[0], 'fsReads': list(active['reads']),",
  "        'returnValue': ret_val, 'threw': threw, **({'thrownError': thrown_err} if thrown_err else {}),",
  "        'truncated': truncated[0], 'totalSteps': total_steps[0]",
  "    })",
  "param_names = [a.arg for a in (getattr(fn_node.args, 'posonlyargs', []) + fn_node.args.args)]",
  "print(json.dumps({'ok': True, 'fnStartLine': fn_start, 'fnEndLine': fn_end, 'statementLines': sorted(stmt_lines), 'staticCalls': static_calls, 'paramNames': param_names, 'cases': out_cases}))",
].join("\n");

function resolvePythonBin(cwd: string): string {
  const venvPy = join(cwd, ".venv", "bin", "python3");
  if (existsSync(venvPy)) return venvPy;
  return "python3";
}

function escapeSbplString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildDarwinReadOnlySandboxProfile(cwdCanon: string): string {
  return [
    "(version 1)",
    "(allow default)",
    `(deny file-write* (subpath "${escapeSbplString(cwdCanon)}"))`,
    `(deny file-write* (literal "${escapeSbplString(cwdCanon)}"))`,
    "(deny network*)",
  ].join("\n");
}

function runXrayPythonSubprocess(
  cwd: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<any> {
  const cwdCanon = canonicalDir(cwd);
  const pyBin = resolvePythonBin(cwdCanon);
  const useSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
  const bin = useSandbox ? "/usr/bin/sandbox-exec" : pyBin;
  const args = useSandbox
    ? ["-p", buildDarwinReadOnlySandboxProfile(cwdCanon), pyBin, "-I", "-c", XRAY_PYTHON_TRACE_SCRIPT]
    : ["-I", "-c", XRAY_PYTHON_TRACE_SCRIPT];

  return new Promise((resolvePromise) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, {
        cwd: cwdCanon,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: tmpdir(),
          PYTHONNOUSERSITE: "1",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      });
    } catch (err) {
      resolvePromise({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };

    const finish = (res: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(res);
    };

    const onAbort = () => { killTree(); finish({ ok: false, error: "probe.xray aborted" }); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killTree();
      finish({ ok: false, error: `probe.xray timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 1024 * 1024) stderr += String(chunk);
    });
    child.once("error", (err) => finish({ ok: false, error: err.message }));
    child.once("close", (code) => {
      const trimmed = stdout.trim();
      const lastLine = trimmed.split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
      if (lastLine) {
        try {
          finish(JSON.parse(lastLine));
          return;
        } catch {}
      }
      finish({ ok: false, error: stripAnsiSgr(stderr.trim()) || `Python probe.xray exited with code ${code}` });
    });

    try {
      child.stdin?.end(JSON.stringify(payload), "utf8");
    } catch {}
  });
}

// ---------------------------------------------------------------------------
// Redaction, Early-Exit / Unreached Analysis, Differential Divergence & Formatting
// ---------------------------------------------------------------------------

function redactLocalsMap(locals: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!locals || typeof locals !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(locals)) {
    if (isSensitiveCaptureExpression(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactSecretsValue(v);
    }
  }
  return out;
}

function compactLineRanges(lines: number[]): Array<[number, number]> {
  if (lines.length === 0) return [];
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  let start = sorted[0]!;
  let prev = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    if (cur <= prev + 1) {
      prev = cur;
    } else {
      ranges.push([start, prev]);
      start = cur;
      prev = cur;
    }
  }
  ranges.push([start, prev]);
  return ranges;
}

function buildCaseTrace(
  raw: any,
  statementLines: number[],
  staticCalls: XraySkippedCall[],
  fnEndLine: number,
  cwdCanon: string,
  paramNames: string[] = [],
): XrayCaseTrace {
  const executedSet = new Set<number>(Array.isArray(raw.executedLineNumbers) ? raw.executedLineNumbers : []);

  const steps: XrayTraceStep[] = (Array.isArray(raw.steps) ? raw.steps : []).map((st: any) => {
    const varName = typeof st.variable === "string" ? st.variable : undefined;
    const isSensitiveVar = varName ? isSensitiveCaptureExpression(varName) : false;
    const value = isSensitiveVar ? "[REDACTED]" : (st.value !== undefined ? redactSecretsValue(st.value) : undefined);
    const valuePreview = isSensitiveVar
      ? "[REDACTED]"
      : (typeof st.valuePreview === "string" ? redactSecretsText(st.valuePreview) : undefined);
    const summary = isSensitiveVar && varName
      ? `${varName} = [REDACTED]`
      : redactSecretsText(String(st.summary ?? ""));
    const locals = redactLocalsMap(st.locals);
    return {
      line: Number(st.line) || 0,
      kind: st.kind ?? "call",
      summary,
      ...(valuePreview !== undefined ? { valuePreview } : {}),
      ...(typeof st.condition === "string" ? { condition: redactSecretsText(st.condition) } : {}),
      ...(typeof st.branchResult === "boolean" ? { branchResult: st.branchResult } : {}),
      ...(varName ? { variable: varName } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(locals ? { locals } : {}),
    };
  });

  const branches: XrayBranchEvent[] = (Array.isArray(raw.branches) ? raw.branches : []).map((b: any) => ({
    line: Number(b.line) || 0,
    condition: redactSecretsText(String(b.condition ?? "")),
    result: Boolean(b.result),
    summary: redactSecretsText(String(b.summary ?? "")),
  }));

  const fsReads: XrayFsRead[] = (Array.isArray(raw.fsReads) ? raw.fsReads : []).map((r: any) => {
    let displayPath = String(r.path ?? "");
    if (isAbsolute(displayPath)) {
      let canonRead = displayPath;
      try { canonRead = realpathSync(displayPath); } catch {}
      if (isPathWithinRoot(canonRead, cwdCanon)) {
        displayPath = relative(cwdCanon, canonRead).replace(/\\/g, "/");
      }
    }
    return {
      path: redactSecretsText(displayPath),
      method: String(r.method ?? "readFile"),
      ...(typeof r.line === "number" && r.line > 0 ? { line: r.line } : {}),
    };
  });

  // Unreached lines & early-exit detection
  const exitEvent = raw.exitEvent && typeof raw.exitEvent === "object"
    ? (raw.exitEvent as { line: number; kind: "return" | "throw"; reason?: string })
    : null;

  let unreachedLines: number[] = [];
  let earlyExit: XrayEarlyExit | null = null;

  if (exitEvent && exitEvent.line > 0) {
    const afterExitStmts = statementLines.filter((ln) => ln > exitEvent.line && !executedSet.has(ln));
    if (afterExitStmts.length > 0) {
      unreachedLines = afterExitStmts;
      const rangeStart = afterExitStmts[0]!;
      const rangeEnd = Math.max(afterExitStmts[afterExitStmts.length - 1]!, fnEndLine > rangeStart ? fnEndLine - 1 : rangeStart);
      const skippedInBlock = staticCalls
        .filter((c) => c.line > exitEvent.line && !executedSet.has(c.line))
        .map((c) => ({
          ...c,
          callee: redactSecretsText(c.callee),
          snippet: redactSecretsText(c.snippet),
        }));
      // Prioritize fs/net/db calls first in the summary callout
      const priorityCall = skippedInBlock.find((c) => c.kind === "fs" || c.kind === "net" || c.kind === "db") ?? skippedInBlock[0];
      const callout = priorityCall
        ? ` — skipped ${priorityCall.snippet} at L${priorityCall.line}`
        : "";
      const summary = `UNREACHED L${rangeStart}..L${rangeEnd} after early ${exitEvent.kind} at L${exitEvent.line}${callout}`;
      earlyExit = {
        line: exitEvent.line,
        kind: exitEvent.kind,
        ...(exitEvent.reason ? { reason: redactSecretsText(exitEvent.reason) } : {}),
        unreachedRange: [rangeStart, rangeEnd],
        skippedCalls: skippedInBlock,
        summary,
      };
    }
  }

  // Fallback unreached lines if no early exit (e.g. untaken branch statements)
  if (unreachedLines.length === 0) {
    unreachedLines = statementLines.filter((ln) => !executedSet.has(ln));
  }
  const unreachedRanges = compactLineRanges(unreachedLines);
  const skippedCalls = earlyExit
    ? earlyExit.skippedCalls
    : staticCalls
        .filter((c) => !executedSet.has(c.line))
        .map((c) => ({ ...c, callee: redactSecretsText(c.callee), snippet: redactSecretsText(c.snippet) }));

  const rawArgs = Array.isArray(raw.args) ? raw.args : [];
  const safeArgs = rawArgs.map((arg: unknown, idx: number) => {
    const pName = paramNames[idx];
    if (pName && isSensitiveCaptureExpression(pName)) return "[REDACTED]";
    return redactSecretsValue(arg);
  });
  return {
    ...(raw.label ? { label: String(raw.label) } : {}),
    args: safeArgs,
    executedLines: steps,
    branches,
    earlyExit,
    unreachedLines,
    unreachedRanges,
    skippedCalls,
    fsReads,
    ...(raw.threw ? {} : { returnValue: redactSecretsValue(raw.returnValue) }),
    threw: Boolean(raw.threw),
    ...(raw.thrownError
      ? {
          thrownError: {
            name: redactSecretsText(String(raw.thrownError.name ?? "Error")),
            message: redactSecretsText(String(raw.thrownError.message ?? "")),
          },
        }
      : {}),
    truncated: Boolean(raw.truncated),
    totalSteps: Number(raw.totalSteps) || steps.length,
  };
}

function stableJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function diffLocals(
  left?: Record<string, unknown>,
  right?: Record<string, unknown>,
): Array<{ name: string; left: unknown; right: unknown }> {
  const keys = new Set<string>([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
  const out: Array<{ name: string; left: unknown; right: unknown }> = [];
  for (const k of keys) {
    const lv = left?.[k];
    const rv = right?.[k];
    if (stableJson(lv) !== stableJson(rv)) {
      out.push({ name: k, left: lv, right: rv });
    }
  }
  return out;
}

export function computeTraceDivergence(
  leftLabel: string,
  left: XrayCaseTrace,
  rightLabel: string,
  right: XrayCaseTrace,
): XrayDivergence {
  const maxIdx = Math.max(left.executedLines.length, right.executedLines.length);

  // 1. First scan branches & control-flow steps in lockstep to catch the exact first branch flip!
  for (let i = 0; i < maxIdx; i++) {
    const a = left.executedLines[i];
    const b = right.executedLines[i];
    if (!a || !b) {
      const present = a ?? b;
      return {
        diverged: true,
        kind: "line",
        line: present?.line,
        leftLabel,
        rightLabel,
        leftValue: a ? `L${a.line}: ${a.summary}` : "<ended>",
        rightValue: b ? `L${b.line}: ${b.summary}` : "<ended>",
        leftLocals: a?.locals,
        rightLocals: b?.locals,
        changedLocals: diffLocals(a?.locals, b?.locals),
        summary: `Diverged at step ${i + 1}: ${leftLabel}=${a ? `L${a.line}` : "ended"} vs ${rightLabel}=${b ? `L${b.line}` : "ended"}`,
      };
    }

    if (a.line === b.line && a.kind === "branch" && b.kind === "branch" && a.branchResult !== b.branchResult) {
      const changed = diffLocals(a.locals, b.locals);
      const localNote = changed.length > 0
        ? ` | ${changed.slice(0, 4).map((c) => `${c.name}: ${stableJson(c.left)} vs ${stableJson(c.right)}`).join(", ")}`
        : "";
      return {
        diverged: true,
        kind: "branch",
        line: a.line,
        condition: a.condition,
        leftLabel,
        rightLabel,
        leftValue: a.branchResult,
        rightValue: b.branchResult,
        leftLocals: a.locals,
        rightLocals: b.locals,
        changedLocals: changed,
        summary: `L${a.line}: if (${a.condition ?? a.summary}) -> ${leftLabel}: ${a.branchResult} vs ${rightLabel}: ${b.branchResult}${localNote}`,
      };
    }

    if (a.line !== b.line) {
      const changed = diffLocals(a.locals, b.locals);
      return {
        diverged: true,
        kind: "line",
        line: Math.min(a.line, b.line),
        leftLabel,
        rightLabel,
        leftValue: `L${a.line}: ${a.summary}`,
        rightValue: `L${b.line}: ${b.summary}`,
        leftLocals: a.locals,
        rightLocals: b.locals,
        changedLocals: changed,
        summary: `Control-flow diverged: ${leftLabel} executed L${a.line} (${a.summary}) vs ${rightLabel} executed L${b.line} (${b.summary})`,
      };
    }
  }

  // 2. Same control-flow path — check first differing assignment/local variable
  for (let i = 0; i < Math.min(left.executedLines.length, right.executedLines.length); i++) {
    const a = left.executedLines[i]!;
    const b = right.executedLines[i]!;
    if (a.kind === "assign" && b.kind === "assign" && a.variable === b.variable && stableJson(a.value) !== stableJson(b.value)) {
      return {
        diverged: true,
        kind: "local",
        line: a.line,
        variable: a.variable,
        leftLabel,
        rightLabel,
        leftValue: a.value,
        rightValue: b.value,
        leftLocals: a.locals,
        rightLocals: b.locals,
        changedLocals: diffLocals(a.locals, b.locals),
        summary: `L${a.line}: local '${a.variable}' diverged -> ${leftLabel}: ${stableJson(a.value)} vs ${rightLabel}: ${stableJson(b.value)}`,
      };
    }
  }

  // 3. Return / throw divergence
  if (left.threw !== right.threw || stableJson(left.thrownError) !== stableJson(right.thrownError)) {
    const lExit = left.executedLines[left.executedLines.length - 1];
    return {
      diverged: true,
      kind: "throw",
      line: lExit?.line,
      leftLabel,
      rightLabel,
      leftValue: left.threw ? left.thrownError : left.returnValue,
      rightValue: right.threw ? right.thrownError : right.returnValue,
      summary: `Outcome diverged -> ${leftLabel}: ${left.threw ? `threw ${left.thrownError?.name}: ${left.thrownError?.message}` : stableJson(left.returnValue)} vs ${rightLabel}: ${right.threw ? `threw ${right.thrownError?.name}: ${right.thrownError?.message}` : stableJson(right.returnValue)}`,
    };
  }
  if (stableJson(left.returnValue) !== stableJson(right.returnValue)) {
    const lExit = left.executedLines[left.executedLines.length - 1];
    return {
      diverged: true,
      kind: "return",
      line: lExit?.line,
      leftLabel,
      rightLabel,
      leftValue: left.returnValue,
      rightValue: right.returnValue,
      summary: `Return value diverged at L${lExit?.line ?? "?"} -> ${leftLabel}: ${stableJson(left.returnValue)} vs ${rightLabel}: ${stableJson(right.returnValue)}`,
    };
  }

  return {
    diverged: false,
    kind: "none",
    leftLabel,
    rightLabel,
    leftValue: left.returnValue,
    rightValue: right.returnValue,
    summary: `No divergence: ${leftLabel} and ${rightLabel} followed identical branches and returned ${stableJson(left.returnValue)}`,
  };
}

function formatSingleTraceMovie(
  target: string,
  fnRange: [number, number],
  trace: XrayCaseTrace,
  durationMs: number,
): string {
  const lines: string[] = [
    `[probe.xray] ${target} (L${fnRange[0]}..L${fnRange[1]}, ${trace.totalSteps} steps${trace.truncated ? " [capped 120]" : ""}, ${durationMs}ms)`,
  ];
  for (const st of trace.executedLines.slice(0, 40)) {
    const tag = st.kind === "branch"
      ? "BRANCH"
      : st.kind === "return"
        ? "RETURN"
        : st.kind === "throw"
          ? "THROW "
          : st.kind === "assign"
            ? "ASSIGN"
            : st.kind === "enter"
              ? "ENTER "
              : "CALL  ";
    lines.push(`  L${st.line} [${tag}] ${st.summary}`);
  }
  if (trace.executedLines.length > 40) {
    lines.push(`  ... (${trace.executedLines.length - 40} more steps)`);
  }
  if (trace.earlyExit) {
    lines.push(`⚠️ ${trace.earlyExit.summary}`);
  } else if (trace.unreachedRanges.length > 0) {
    lines.push(`  Unreached: ${trace.unreachedRanges.map(([a, b]) => (a === b ? `L${a}` : `L${a}..L${b}`)).join(", ")}`);
  }
  if (trace.fsReads.length > 0) {
    lines.push(`  fsReads (${trace.fsReads.length}): ${trace.fsReads.map((r) => `${r.method}("${r.path}")`).join(", ")}`);
  }
  if (trace.threw) {
    lines.push(`  Thrown: ${trace.thrownError?.name}: ${trace.thrownError?.message}`);
  } else {
    lines.push(`  Return: ${stableJson(trace.returnValue)}`);
  }
  return redactSecretsText(lines.join("\n"));
}

function formatDiffTraceMovie(
  target: string,
  fnRange: [number, number],
  leftLabel: string,
  left: XrayCaseTrace,
  rightLabel: string,
  right: XrayCaseTrace,
  div: XrayDivergence,
  durationMs: number,
): string {
  const lines: string[] = [
    `[probe.xray diff] ${target} (L${fnRange[0]}..L${fnRange[1]}, ${leftLabel} vs ${rightLabel}, ${durationMs}ms)`,
    div.diverged ? `⚡ FIRST DIVERGENCE: ${div.summary}` : `✅ ${div.summary}`,
  ];
  if (div.changedLocals && div.changedLocals.length > 0) {
    lines.push("  Locals at divergence:");
    for (const c of div.changedLocals.slice(0, 6)) {
      lines.push(`    - ${c.name}: ${leftLabel}=${stableJson(c.left)} | ${rightLabel}=${stableJson(c.right)}`);
    }
  }
  lines.push(`  ${leftLabel} -> ${left.threw ? `THREW ${left.thrownError?.name}: ${left.thrownError?.message}` : `return ${stableJson(left.returnValue)}`}${left.earlyExit ? ` (${left.earlyExit.summary})` : ""}`);
  lines.push(`  ${rightLabel} -> ${right.threw ? `THREW ${right.thrownError?.name}: ${right.thrownError?.message}` : `return ${stableJson(right.returnValue)}`}${right.earlyExit ? ` (${right.earlyExit.summary})` : ""}`);
  return redactSecretsText(lines.join("\n"));
}

// ---------------------------------------------------------------------------
// Main Entrypoint: Single-Input & Differential Execution X-Ray
// ---------------------------------------------------------------------------

export async function runExecutionXray(
  opts: ProbeExecutionXrayOptions,
  signal?: AbortSignal,
): Promise<ProbeExecutionXrayResult> {
  const started = performance.now();
  const cwd = resolve(opts.cwd || process.cwd());
  const cwdCanon = canonicalDir(cwd);
  const timeoutMs = Math.max(250, Math.min(MAX_TRACE_TIMEOUT_MS, Math.floor(Number(opts.timeoutMs) || DEFAULT_TRACE_TIMEOUT_MS)));

  // Determine single vs differential cases
  const caseList: Array<{ label: string; args: unknown[] }> = [];
  let isDiff = false;
  if (isPlainRecord(opts.cases) && Object.keys(opts.cases).length >= 2) {
    const entries = Object.entries(opts.cases).slice(0, 2);
    for (const [label, rawArgs] of entries) {
      caseList.push({ label, args: Array.isArray(rawArgs) ? rawArgs : [rawArgs] });
    }
    isDiff = true;
  } else if (Array.isArray(opts.compareWith)) {
    const labelA = String(opts.labelA ?? "baseline").trim() || "baseline";
    const labelB = String(opts.labelB ?? "compare").trim() || "compare";
    caseList.push({ label: labelA, args: Array.isArray(opts.args) ? opts.args : (opts.args !== undefined ? [opts.args] : []) });
    caseList.push({ label: labelB, args: opts.compareWith });
    isDiff = true;
  } else {
    caseList.push({ label: "run", args: Array.isArray(opts.args) ? opts.args : (opts.args !== undefined ? [opts.args] : []) });
  }

  const mode: "trace" | "diff" = isDiff ? "diff" : "trace";
  const makeFail = (error: string, language: "ts" | "js" | "python" = "ts"): ProbeExecutionXrayResult => ({
    ok: false,
    mode,
    language,
    target: String(opts.target ?? ""),
    durationMs: Number((performance.now() - started).toFixed(2)),
    text: `[probe.xray] failed: ${redactSecretsText(error)}`,
    error: redactSecretsText(error),
  });

  let resolved: ReturnType<typeof resolveTraceTarget>;
  try {
    resolved = resolveTraceTarget(opts.target, cwdCanon, isRestrictedReadOnlyContext(opts));
  } catch (err) {
    return makeFail(err instanceof Error ? err.message : String(err));
  }

  let fnStartLine = 1;
  let fnEndLine = 1;
  let statementLines: number[] = [];
  let staticCalls: XraySkippedCall[] = [];
  let paramNames: string[] = [];
  let rawCases: any[] = [];
  if (resolved.kind === "py_file") {
    const pyRes = await runXrayPythonSubprocess(
      cwdCanon,
      {
        cwd: cwdCanon,
        absPath: resolved.absPath!,
        symbol: resolved.symbol!,
        cases: caseList,
        maxSteps: MAX_TRACE_STEPS,
      },
      timeoutMs,
      signal,
    );
    if (!pyRes || pyRes.ok !== true) {
      return makeFail(pyRes?.error || "Python execution xray failed", "python");
    }
    fnStartLine = Number(pyRes.fnStartLine) || 1;
    fnEndLine = Number(pyRes.fnEndLine) || fnStartLine;
    statementLines = Array.isArray(pyRes.statementLines) ? pyRes.statementLines : [];
    staticCalls = (Array.isArray(pyRes.staticCalls) ? pyRes.staticCalls : []).map((c: any) => ({
      line: Number(c.line) || 0,
      callee: String(c.callee ?? ""),
      snippet: String(c.snippet ?? ""),
      kind: classifyCallKind(String(c.callee ?? "")),
    }));
    paramNames = Array.isArray(pyRes.paramNames) ? pyRes.paramNames.map(String) : [];
    rawCases = Array.isArray(pyRes.cases) ? pyRes.cases : [];
  } else {
    let source: string;
    let virtualPath: string;
    let isCjs = false;
    let symbol = resolved.symbol!;

    if (resolved.kind === "js_inline") {
      const inline = resolved.inlineCode!.trim();
      if (/^(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/.test(inline)) {
        const m = inline.match(/^(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
        symbol = m?.[1] ?? "__jeito_inline__";
        source = `${inline}\nexport default ${symbol};\n`;
      } else {
        symbol = "__jeito_inline__";
        source = `const __jeito_inline__ = (${inline});\nexport default __jeito_inline__;\n`;
      }
      virtualPath = join(cwdCanon, "__jeito_xray_inline__.ts");
    } else {
      source = readFileSync(resolved.absPath!, "utf8");
      virtualPath = resolved.absPath!;
      isCjs = extname(resolved.absPath!).toLowerCase() === ".cjs";
    }

    let inst: InstrumentedFunctionInfo;
    try {
      inst = instrumentFunctionForXray(source, virtualPath, symbol);
    } catch (err) {
      return makeFail(err instanceof Error ? err.message : String(err), resolved.language);
    }
    fnStartLine = inst.fnStartLine;
    fnEndLine = inst.fnEndLine;
    statementLines = inst.statementLines;
    staticCalls = inst.staticCalls;
    paramNames = inst.paramNames;
    let workerCode: string;
    if (isCjs) {
      workerCode = inst.instrumentedSource;
    } else if (resolved.kind === "js_inline") {
      workerCode = transpileTsxSource(inst.instrumentedSource, virtualPath);
    } else {
      const exportSym = symbol.includes(".") ? symbol.split(".")[0]! : symbol;
      workerCode = VALID_IDENT_RE.test(exportSym)
        ? buildVirtualPrivateSymbolModule(inst.instrumentedSource, virtualPath, exportSym)
        : transpileTsxSource(inst.instrumentedSource, virtualPath);
    }

    const jsRes = await runXrayJsWorker(
      cwd,
      {
        mode: resolved.kind,
        code: workerCode,
        absPath: resolved.absPath ?? null,
        symbol,
        isCjs,
        cases: caseList,
        maxSteps: MAX_TRACE_STEPS,
      },
      timeoutMs,
      signal,
    );
    if (!jsRes || jsRes.ok !== true) {
      return makeFail(jsRes?.error || "JS/TS execution xray failed", resolved.language);
    }
    rawCases = Array.isArray(jsRes.cases) ? jsRes.cases : [];
  }

  const durationMs = Number((performance.now() - started).toFixed(2));
  const fnRange: [number, number] = [fnStartLine, fnEndLine];
  const displayTarget = resolved.relPath ? `${resolved.relPath}::${resolved.symbol}` : String(opts.target);

  if (!isDiff) {
    const trace = buildCaseTrace(rawCases[0] ?? {}, statementLines, staticCalls, fnEndLine, cwdCanon, paramNames);
    const text = formatSingleTraceMovie(displayTarget, fnRange, trace, durationMs);
    return {
      ok: true,
      mode: "trace",
      language: resolved.language,
      target: displayTarget,
      ...(resolved.relPath ? { file: resolved.relPath } : {}),
      ...(resolved.symbol ? { symbol: resolved.symbol } : {}),
      functionRange: fnRange,
      executedLines: trace.executedLines,
      branches: trace.branches,
      earlyExit: trace.earlyExit,
      unreachedLines: trace.unreachedLines,
      unreachedRanges: trace.unreachedRanges,
      skippedCalls: trace.skippedCalls,
      fsReads: trace.fsReads,
      ...(trace.threw ? {} : { returnValue: trace.returnValue }),
      threw: trace.threw,
      ...(trace.thrownError ? { thrownError: trace.thrownError } : {}),
      truncated: trace.truncated,
      totalSteps: trace.totalSteps,
      durationMs,
      text,
    };
  }

  const leftLabel = caseList[0]!.label;
  const rightLabel = caseList[1]!.label;
  const leftTrace = buildCaseTrace(rawCases[0] ?? { label: leftLabel }, statementLines, staticCalls, fnEndLine, cwdCanon, paramNames);
  const rightTrace = buildCaseTrace(rawCases[1] ?? { label: rightLabel }, statementLines, staticCalls, fnEndLine, cwdCanon, paramNames);
  const divergence = computeTraceDivergence(leftLabel, leftTrace, rightLabel, rightTrace);
  const text = formatDiffTraceMovie(displayTarget, fnRange, leftLabel, leftTrace, rightLabel, rightTrace, divergence, durationMs);

  return {
    ok: true,
    mode: "diff",
    language: resolved.language,
    target: displayTarget,
    ...(resolved.relPath ? { file: resolved.relPath } : {}),
    ...(resolved.symbol ? { symbol: resolved.symbol } : {}),
    functionRange: fnRange,
    labels: [leftLabel, rightLabel],
    cases: {
      [leftLabel]: leftTrace,
      [rightLabel]: rightTrace,
    },
    divergence,
    durationMs,
    text,
  };
}
