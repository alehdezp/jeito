// Wave D3/N1 — Differential Semantic Equivalence Partitioning & ddmin Shrunk Counterexamples.
// Runs f_BEFORE (HEAD or caller-supplied beforeSource) vs f_AFTER (disk or afterSource)
// inside an isolated worker_threads.Worker with hard terminate() timeout (default 250ms),
// mines AST literals + canonical boundaries (256 structured seeds), partitions divergences
// (explicitly catching -0 vs +0 via Object.is), and shrinks 1 minimal counterexample per class (<20ms).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import {
  buildVirtualPrivateSymbolModule,
  createAssetStubSource,
  resolveAliasOrExtensionless,
  resolveExtensionlessFile,
  transpileTsxSource,
} from "./codemode-resilient-loader.ts";
import { isDotGitInternalPath, isRestrictedReadOnlyContext, isSecretWorkspacePath, isSensitiveKeyName, isSensitiveSystemPath, redactSecretsText, redactSecretsValue } from "./secret-redactor.ts";
export type DiffDivergenceKind =
  | "SIGN_ZERO_CHANGED"
  | "VALUE_CHANGED"
  | "NEW_THROW"
  | "FIXED_THROW"
  | "ERROR_CHANGED"
  | "TIMEOUT";

export interface DiffSemanticsOptions {
  beforeSource?: string;
  afterSource?: string;
  baseRef?: string;
  cwd?: string;
  timeoutMs?: number;
  maxInputs?: number;
  shrinkBudgetMs?: number;
  inputs?: unknown[];
  spread?: boolean;
  restricted?: boolean;
}

export interface DiffEquivalenceClass {
  index: number;
  kind: DiffDivergenceKind;
  key: string;
  count: number;
  minInput: unknown[];
  minInputDisplay: string;
  before: {
    threw: boolean;
    errorName?: string;
    errorMessage?: string;
    value?: unknown;
    display: string;
    isNegZero?: boolean;
    timedOut?: boolean;
  };
  after: {
    threw: boolean;
    errorName?: string;
    errorMessage?: string;
    value?: unknown;
    display: string;
    isNegZero?: boolean;
    timedOut?: boolean;
  };
  shrunkSteps: number;
  shrinkMs: number;
  summary: string;
}

export interface DiffSemanticsResult {
  ok: boolean;
  target: string;
  path: string;
  symbol: string;
  baseRef: string;
  equivalent: boolean;
  testedCount: number;
  divergentCount: number;
  timedOut: boolean;
  timeoutSide?: "HEAD" | "NOW" | "LOAD";
  minedLiterals: { numbers: number[]; strings: string[] };
  classes: DiffEquivalenceClass[];
  summary: string;
  durationMs: number;
  error?: string;
}

export interface VerifyDiffSemanticsResult {
  ok: boolean;
  baseRef: string;
  equivalent: boolean;
  checkedCount: number;
  divergentSymbols: number;
  results: DiffSemanticsResult[];
  summary: string;
  durationMs: number;
  error?: string;
}

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const DEFAULT_MAX_INPUTS = 256;
const DEFAULT_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 5_000;
const DEFAULT_SHRINK_BUDGET_MS = 20;

const CANONICAL_NUMBERS: readonly number[] = [
  0,
  -0,
  0.5,
  -0.5,
  1.5,
  2.5,
  -0.4,
  0.4,
  -1.5,
  -2.5,
  1,
  -1,
  2,
  -2,
  10,
  100,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
  NaN,
  Infinity,
  -Infinity,
];

const CANONICAL_STRINGS: readonly string[] = ["", " ", "0", "-0", "a", "abc"];
const CANONICAL_ARRAYS: readonly unknown[][] = [[], [0], [0, 0], [1], [1, 2], [-1, 0, 1], [""]];
const CANONICAL_OBJECTS: readonly Record<string, unknown>[] = [{}, { a: 0 }, { a: 1 }];

type ParamHint = "number" | "string" | "boolean" | "array" | "object" | "unknown";

interface FunctionSigInfo {
  arity: number;
  paramHints: ParamHint[];
  paramNames?: string[];
  destructuredParams?: Array<string[] | null>;
}

export interface AsymmetricWitnessSeedOptions {
  symbol?: string;
  fileName?: string;
  maxSeeds?: number;
}

export function formatValueWithSignZero(value: unknown, depth = 0, explicitPlusZero = false): string {
  if (typeof value === "number") {
    if (Object.is(value, -0)) return "-0";
    if (Object.is(value, 0)) return explicitPlusZero ? "+0" : "0";
    if (Number.isNaN(value)) return "NaN";
    if (value === Infinity) return "Infinity";
    if (value === -Infinity) return "-Infinity";
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return `${value}n`;
  if (depth >= 3) return Array.isArray(value) ? "[...]" : "{...}";
  if (Array.isArray(value)) {
    const items = value.slice(0, 12).map((item) => formatValueWithSignZero(item, depth + 1));
    if (value.length > 12) items.push(`...+${value.length - 12}`);
    return `[${items.join(", ")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 8);
    const body = entries.map(([k, v]) => `${JSON.stringify(k)}: ${formatValueWithSignZero(v, depth + 1)}`);
    return `{${body.join(", ")}}`;
  }
  return String(value);
}

export function mineSourceLiterals(
  beforeSource: string,
  afterSource: string,
  fileName = "module.ts",
): { numbers: number[]; strings: string[] } {
  const numSet = new Map<string, number>();
  const strSet = new Set<string>();

  const addNum = (n: number) => {
    if (!Number.isFinite(n)) return;
    const key = Object.is(n, -0) ? "-0" : String(n);
    if (!numSet.has(key) && numSet.size < 48) {
      numSet.set(key, n);
    }
  };

  const visitSource = (src: string) => {
    if (!src) return;
    let sf: ts.SourceFile;
    try {
      sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.ESNext, true);
    } catch {
      return;
    }

    const walk = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        // Skip module specifiers
        return;
      }
      if (
        ts.isPrefixUnaryExpression(node)
        && node.operator === ts.SyntaxKind.MinusToken
        && ts.isNumericLiteral(node.operand)
      ) {
        const val = -Number(node.operand.text);
        if (Number.isFinite(val)) {
          addNum(val);
          addNum(val - 1);
          addNum(val + 1);
          if (!Number.isInteger(val)) {
            addNum(-val);
          }
        }
        return;
      }
      if (ts.isNumericLiteral(node)) {
        const val = Number(node.text);
        if (Number.isFinite(val)) {
          addNum(val);
          addNum(val - 1);
          addNum(val + 1);
          if (!Number.isInteger(val)) {
            addNum(-val);
          }
        }
        return;
      }
      if (ts.isPropertyAssignment(node)) {
        const keyName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
        if (keyName && isSensitiveKeyName(keyName)) return;
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isSensitiveKeyName(node.name.text)) {
        return;
      }
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const val = node.text;
        if (val.length <= 64 && strSet.size < 24 && redactSecretsText(val) === val) {
          strSet.add(val);
        }
        return;
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
  };

  visitSource(beforeSource);
  visitSource(afterSource);
  return {
    numbers: Array.from(numSet.values()),
    strings: Array.from(strSet.values()),
  };
}

function classifyParamTypeNode(typeNode?: ts.TypeNode): ParamHint {
  if (!typeNode) return "unknown";
  if (typeNode.kind === ts.SyntaxKind.NumberKeyword) return "number";
  if (typeNode.kind === ts.SyntaxKind.StringKeyword) return "string";
  if (typeNode.kind === ts.SyntaxKind.BooleanKeyword) return "boolean";
  if (ts.isArrayTypeNode(typeNode) || ts.isTupleTypeNode(typeNode)) return "array";
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = typeNode.typeName.getText();
    if (name === "Array" || name === "ReadonlyArray") return "array";
    if (name === "Record" || name === "Map" || name === "Set") return "object";
  }
  if (ts.isTypeLiteralNode(typeNode)) return "object";
  if (ts.isUnionTypeNode(typeNode)) {
    for (const member of typeNode.types) {
      const hint = classifyParamTypeNode(member);
      if (hint !== "unknown") return hint;
    }
  }
  return "unknown";
}

function extractParamNamesAndDestructuring(
  params: ts.NodeArray<ts.ParameterDeclaration>,
): { paramHints: ParamHint[]; paramNames: string[]; destructuredParams: Array<string[] | null> } {
  const paramHints: ParamHint[] = [];
  const paramNames: string[] = [];
  const destructuredParams: Array<string[] | null> = [];
  params.forEach((p, idx) => {
    if (ts.isIdentifier(p.name)) {
      paramNames.push(p.name.text);
      destructuredParams.push(null);
      paramHints.push(classifyParamTypeNode(p.type));
    } else if (ts.isObjectBindingPattern(p.name)) {
      const keys: string[] = [];
      for (const el of p.name.elements) {
        if (ts.isIdentifier(el.name)) {
          keys.push(el.name.text);
        }
      }
      paramNames.push(`__destructured_${idx}`);
      destructuredParams.push(keys);
      paramHints.push("object");
    } else {
      paramNames.push(`__param_${idx}`);
      destructuredParams.push(null);
      paramHints.push(classifyParamTypeNode(p.type));
    }
  });
  return { paramHints, paramNames, destructuredParams };
}

function inspectFunctionSignature(source: string, symbol: string, fileName = "module.ts"): FunctionSigInfo {
  try {
    const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true);
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === symbol) {
        const info = extractParamNamesAndDestructuring(stmt.parameters);
        return { arity: stmt.parameters.length, ...info };
      }
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === symbol && decl.initializer) {
            if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
              const info = extractParamNamesAndDestructuring(decl.initializer.parameters);
              return { arity: decl.initializer.parameters.length, ...info };
            }
          }
        }
      }
    }
  } catch {
    // Fall through to default arity
  }
  return { arity: 1, paramHints: ["unknown"] };
}

export function extractExportedFunctionNames(source: string, fileName = "module.ts"): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | undefined) => {
    if (!name || !VALID_IDENT_RE.test(name) || seen.has(name)) return;
    seen.add(name);
    names.push(name);
  };
  try {
    const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true);
    const localFns = new Set<string>();
    const hasExportMod = (node: ts.Node) =>
      ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));

    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        localFns.add(stmt.name.text);
        if (hasExportMod(stmt)) add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        const exp = hasExportMod(stmt);
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name)
            && decl.initializer
            && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
          ) {
            localFns.add(decl.name.text);
            if (exp) add(decl.name.text);
          }
        }
      } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          const localName = (spec.propertyName ?? spec.name).text;
          if (localFns.has(localName)) add(spec.name.text);
        }
      }
    }
  } catch {
    // Ignore parse errors
  }
  return names;
}

function seedKey(args: unknown[]): string {
  return args.map((v) => formatValueWithSignZero(v, 0)).join("\0");
}

function seedsForHint(hint: ParamHint, mined: { numbers: number[]; strings: string[] }): unknown[] {
  const mergedNums: number[] = [];
  const seenNum = new Set<string>();
  const pushNum = (n: number) => {
    const k = Object.is(n, -0) ? "-0" : String(n);
    if (!seenNum.has(k)) {
      seenNum.add(k);
      mergedNums.push(n);
    }
  };
  // Prioritize AST-mined source literals (c, c-1, c+1) ahead of tail canonical numbers
  // so multi-arg (arity >= 2) slices always probe constants mined from the function under test.
  for (const n of mined.numbers.slice(0, 12)) pushNum(n);
  for (const n of CANONICAL_NUMBERS) pushNum(n);
  for (const n of mined.numbers.slice(12)) pushNum(n);

  const mergedStrings = Array.from(new Set([
    ...mined.strings.slice(0, 8),
    ...CANONICAL_STRINGS,
    ...mined.strings.slice(8),
  ]));

  if (hint === "number") return mergedNums;
  if (hint === "string") return mergedStrings;
  if (hint === "boolean") return [true, false];
  if (hint === "array") {
    const extraArrays: unknown[][] = [];
    for (const n of mined.numbers.slice(0, 6)) {
      extraArrays.push([n], [n, 0], [0, n]);
    }
    return [...CANONICAL_ARRAYS, ...extraArrays];
  }
  if (hint === "object") {
    return [...CANONICAL_OBJECTS, ...mined.strings.slice(0, 4).map((s) => ({ [s || "k"]: 0 }))];
  }
  const unknownPool: unknown[] = [];
  const seenUnknown = new Set<string>();
  const pushU = (v: unknown) => {
    const k = formatValueWithSignZero(v, 0);
    if (!seenUnknown.has(k)) {
      seenUnknown.add(k);
      unknownPool.push(v);
    }
  };
  for (const n of mined.numbers.slice(0, 4)) pushU(n);
  for (const n of [0, -0, 1, -1]) pushU(n);
  for (const s of mined.strings.slice(0, 2)) pushU(s);
  for (const s of ["", "a"]) pushU(s);
  for (const a of [[], [0], [0, 0], [1, 2]]) pushU(a);
  pushU({});
  for (const n of mergedNums.slice(0, 20)) pushU(n);
  for (const s of mergedStrings.slice(0, 6)) pushU(s);
  for (const a of CANONICAL_ARRAYS) pushU(a);
  for (const o of CANONICAL_OBJECTS) pushU(o);
  for (const p of [null, undefined, true, false]) pushU(p);
  return unknownPool;
}

export function generateStructuredSeeds(
  sig: FunctionSigInfo,
  mined: { numbers: number[]; strings: string[] },
  opts: { maxInputs?: number; callerInputs?: unknown[]; spread?: boolean } = {},
): unknown[][] {
  const limit = Math.max(1, Math.min(1024, Math.floor(Number(opts.maxInputs) || DEFAULT_MAX_INPUTS)));
  const out: unknown[][] = [];
  const seen = new Set<string>();

  const pushTuple = (tuple: unknown[]) => {
    if (out.length >= limit) return;
    const key = seedKey(tuple);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(tuple);
  };

  if (Array.isArray(opts.callerInputs)) {
    for (const raw of opts.callerInputs) {
      if (Array.isArray(raw) && (opts.spread === true || (opts.spread !== false && sig.arity !== 1))) {
        pushTuple(raw);
      } else if (Array.isArray(raw) && sig.arity === 1 && opts.spread === true) {
        pushTuple(raw);
      } else {
        pushTuple([raw]);
      }
    }
  }

  const arity = Math.max(0, sig.arity);
  if (arity === 0) {
    pushTuple([]);
    return out;
  }

  if (arity === 1) {
    const primary = seedsForHint(sig.paramHints[0] ?? "unknown", mined);
    for (const v of primary) pushTuple([v]);
    // Also add full canonical + mined pool so untyped or union functions get broad coverage
    for (const n of [...CANONICAL_NUMBERS, ...mined.numbers]) pushTuple([n]);
    for (const s of [...CANONICAL_STRINGS, ...mined.strings]) pushTuple([s]);
    for (const a of CANONICAL_ARRAYS) pushTuple([a]);
    for (const o of CANONICAL_OBJECTS) pushTuple([o]);
    for (const p of [null, undefined, true, false]) pushTuple([p]);
    return out;
  }

  if (arity === 2) {
    const p0 = seedsForHint(sig.paramHints[0] ?? "unknown", mined).slice(0, 18);
    const p1 = seedsForHint(sig.paramHints[1] ?? "unknown", mined).slice(0, 14);
    for (const a of p0) {
      for (const b of p1) {
        pushTuple([a, b]);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  // arity >= 3: bounded cartesian of compact per-param pools
  const perParamCap = arity === 3 ? 6 : 4;
  const pools = Array.from({ length: arity }, (_, idx) =>
    seedsForHint(sig.paramHints[idx] ?? "unknown", mined).slice(0, perParamCap),
  );
  const build = (idx: number, acc: unknown[]) => {
    if (out.length >= limit) return;
    if (idx === arity) {
      pushTuple([...acc]);
      return;
    }
    for (const v of pools[idx]!) {
      acc.push(v);
      build(idx + 1, acc);
      acc.pop();
      if (out.length >= limit) return;
    }
  };
  build(0, []);
  return out;
}

interface AsymmetricFieldNode {
  name: string;
  fields: Map<string, AsymmetricFieldNode>;
  numericScore: number;
  booleanScore: number;
  stringScore: number;
  nullableSeen: boolean;
  optionalChainSeen: boolean;
  typeHint: ParamHint;
}

function createFieldNode(name: string, typeHint: ParamHint = "unknown"): AsymmetricFieldNode {
  return {
    name,
    fields: new Map(),
    numericScore: typeHint === "number" ? 4 : 0,
    booleanScore: typeHint === "boolean" ? 4 : 0,
    stringScore: typeHint === "string" ? 4 : 0,
    nullableSeen: false,
    optionalChainSeen: false,
    typeHint,
  };
}

const IGNORED_BUILTIN_PROPS = new Set([
  "length", "map", "filter", "reduce", "forEach", "push", "pop", "slice", "splice",
  "includes", "indexOf", "find", "some", "every", "join", "split", "trim",
  "startsWith", "endsWith", "toLowerCase", "toUpperCase", "replace", "match",
  "toString", "valueOf", "hasOwnProperty",
  // Python built-in dict/list/str methods
  "get", "items", "keys", "values", "append", "extend", "strip", "lower", "upper",
  "startswith", "endswith", "format",
]);

const STRINGY_FIELD_HINT_RE = /(?:^|_)(?:id|key|name|code|slug|token|market|region|locale|country|currency|url|path|email|label|prefix|suffix|type|kind|mode|status|role)(?:$|_)|(?:Id|Key|Name|Code|Slug|Market|Region|Locale|Url|Path)$/;
const NUMERIC_FIELD_HINT_RE = /(?:^|_)(?:start|end|begin|finish|min|max|limit|ttl|age|time|ts|timestamp|watermark|lifetime|duration|timeout|count|size|offset|index|idx|width|height|rate|score|price|amount|total|delta|gap|window|threshold|ms|sec|seconds)(?:$|_)|(?:Start|End|Min|Max|Time|Ms|Count|Size|Limit|Offset|Score|Amount|Total|Watermark|Lifetime)$/;

function looksLikePythonSource(srcA: string, srcB: string, fileName?: string): boolean {
  if (fileName && fileName.toLowerCase().endsWith(".py")) return true;
  const combined = `${srcA}\n${srcB}`;
  if (/^\s*(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/m.test(combined)) return true;
  if (!/\bfunction\b|=>|\bconst\b|\blet\b|\bexport\b/.test(combined) && /\b(?:None|True|False|elif)\b/.test(combined)) {
    return true;
  }
  return false;
}

function extractPythonParamNames(source: string, symbol?: string): string[] {
  const re = symbol
    ? new RegExp(`^\\s*(?:async\\s+)?def\\s+${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(([^)]*)\\)`, "m")
    : /^\s*(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(([^)]*)\)/m;
  const m = source.match(re);
  if (!m || !m[1]) return [];
  const rawParams = m[1]
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const names: string[] = [];
  for (const raw of rawParams) {
    if (raw === "/" || raw === "*") continue;
    const cleaned = raw.replace(/^\*+/, "").split(/[=:]/)[0]!.trim();
    if (!cleaned || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleaned)) continue;
    if (names.length === 0 && (cleaned === "self" || cleaned === "cls")) continue;
    names.push(cleaned);
  }
  return names;
}

function findTsTargetFunctionNode(
  sf: ts.SourceFile,
  symbol?: string,
): ts.FunctionLikeDeclarationBase | null {
  let firstFn: ts.FunctionLikeDeclarationBase | null = null;
  const visit = (node: ts.Node): ts.FunctionLikeDeclarationBase | null => {
    if (ts.isFunctionDeclaration(node)) {
      if (!firstFn) firstFn = node;
      if (symbol && node.name?.text === symbol) return node;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
        if (!firstFn) firstFn = node.initializer;
        if (symbol && node.name.text === symbol) return node.initializer;
      }
    } else if (ts.isMethodDeclaration(node)) {
      if (!firstFn) firstFn = node;
      if (symbol && ts.isIdentifier(node.name) && node.name.text === symbol) return node;
    }
    let found: ts.FunctionLikeDeclarationBase | null = null;
    ts.forEachChild(node, (child) => {
      if (!found) found = visit(child);
    });
    return found;
  };
  return visit(sf) ?? firstFn;
}

function unwindTsPropertyChain(expr: ts.Expression): { parts: string[]; optionalAt: Set<number> } | null {
  const parts: string[] = [];
  const optionalAt = new Set<number>();
  let cur: ts.Expression = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isNonNullExpression(cur) || ts.isAsExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isPropertyAccessExpression(cur)) {
      parts.unshift(cur.name.text);
      if (cur.questionDotToken) optionalAt.add(parts.length); // converted below
      cur = cur.expression;
      continue;
    }
    if (ts.isElementAccessExpression(cur) && cur.argumentExpression && ts.isStringLiteral(cur.argumentExpression)) {
      parts.unshift(cur.argumentExpression.text);
      if (cur.questionDotToken) optionalAt.add(parts.length);
      cur = cur.expression;
      continue;
    }
    if (ts.isIdentifier(cur)) {
      parts.unshift(cur.text);
      break;
    }
    return null;
  }
  // Convert tail-indexed optionalAt into forward parent index
  const normalizedOpt = new Set<number>();
  for (const fromRight of optionalAt) {
    const parentIdx = parts.length - fromRight - 1;
    if (parentIdx >= 0) normalizedOpt.add(parentIdx);
  }
  return { parts, optionalAt: normalizedOpt };
}

function ensureChainInRoot(
  root: AsymmetricFieldNode,
  propParts: string[],
  optionalAt: Set<number>,
  rootOffset: number,
): AsymmetricFieldNode {
  let cur = root;
  if (optionalAt.has(rootOffset)) {
    cur.optionalChainSeen = true;
    cur.nullableSeen = true;
  }
  for (let i = 0; i < propParts.length; i++) {
    const prop = propParts[i]!;
    if (IGNORED_BUILTIN_PROPS.has(prop)) {
      // Record string/array signal on parent without fabricating `.length` as an object field
      if (prop === "trim" || prop === "startsWith" || prop === "endsWith" || prop === "toLowerCase" || prop === "toUpperCase") {
        cur.stringScore += 3;
      }
      break;
    }
    if (cur.typeHint === "array") break;
    let child = cur.fields.get(prop);
    if (!child) {
      child = createFieldNode(prop);
      cur.fields.set(prop, child);
    }
    if (optionalAt.has(rootOffset + 1 + i)) {
      child.optionalChainSeen = true;
      child.nullableSeen = true;
    }
    cur = child;
  }
  return cur;
}

function resolveNodeForChain(
  parts: string[],
  optionalAt: Set<number>,
  rootByIdent: Map<string, { root: AsymmetricFieldNode; prefix: string[] }>,
): AsymmetricFieldNode | null {
  if (parts.length === 0) return null;
  const binding = rootByIdent.get(parts[0]!);
  if (!binding) return null;
  if (binding.prefix.length === 0) {
    return ensureChainInRoot(binding.root, parts.slice(1), optionalAt, 0);
  }
  // Destructured key: parts[0] maps to binding.root.fields[parts[0]]
  const shiftedOpt = new Set<number>();
  for (const idx of optionalAt) shiftedOpt.add(idx + binding.prefix.length);
  return ensureChainInRoot(binding.root, [...binding.prefix, ...parts.slice(1)], shiftedOpt, 0);
}

function analyzeTsSchemas(
  sources: string[],
  rootByIdent: Map<string, { root: AsymmetricFieldNode; prefix: string[] }>,
  symbol: string | undefined,
  fileName: string,
): void {
  const NUMERIC_OPS = new Set([
    ts.SyntaxKind.MinusToken,
    ts.SyntaxKind.AsteriskToken,
    ts.SyntaxKind.SlashToken,
    ts.SyntaxKind.PercentToken,
    ts.SyntaxKind.LessThanToken,
    ts.SyntaxKind.LessThanEqualsToken,
    ts.SyntaxKind.GreaterThanToken,
    ts.SyntaxKind.GreaterThanEqualsToken,
  ]);
  const NULL_CHECK_OPS = new Set([
    ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken,
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ]);

  const markExpr = (expr: ts.Expression, mode: "num" | "numWeak" | "bool" | "nullable" | "fallback") => {
    const chain = unwindTsPropertyChain(expr);
    if (chain) {
      const node = resolveNodeForChain(chain.parts, chain.optionalAt, rootByIdent);
      if (!node) return;
      if (mode === "num") node.numericScore += 3;
      else if (mode === "numWeak") node.numericScore += 1;
      else if (mode === "bool") {
        node.booleanScore += 2;
        node.nullableSeen = true;
      } else if (mode === "nullable") {
        node.nullableSeen = true;
      } else if (mode === "fallback") {
        node.nullableSeen = true;
        node.stringScore += 2;
      }
      return;
    }
    if (ts.isBinaryExpression(expr) && (mode === "num" || mode === "numWeak")) {
      markExpr(expr.left, mode);
      markExpr(expr.right, mode);
    }
  };

  for (const src of sources) {
    if (!src) continue;
    let sf: ts.SourceFile;
    try {
      sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.ESNext, true);
    } catch {
      continue;
    }
    const scopeNode: ts.Node = findTsTargetFunctionNode(sf, symbol) ?? sf;
    const walk = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const chain = unwindTsPropertyChain(node);
        if (chain) {
          resolveNodeForChain(chain.parts, chain.optionalAt, rootByIdent);
        }
      }
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind;
        if (NUMERIC_OPS.has(op)) {
          markExpr(node.left, "num");
          markExpr(node.right, "num");
        } else if (op === ts.SyntaxKind.PlusToken) {
          markExpr(node.left, "numWeak");
          markExpr(node.right, "numWeak");
        } else if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
          markExpr(node.left, "fallback");
          markExpr(node.right, "fallback");
        } else if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
          markExpr(node.left, "bool");
        } else if (NULL_CHECK_OPS.has(op)) {
          const isNullish = (e: ts.Expression) =>
            e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined");
          if (isNullish(node.right)) markExpr(node.left, "nullable");
          if (isNullish(node.left)) markExpr(node.right, "nullable");
        }
      } else if (ts.isIfStatement(node)) {
        markExpr(node.expression, "bool");
      } else if (ts.isConditionalExpression(node)) {
        markExpr(node.condition, "bool");
        markExpr(node.whenTrue, "fallback");
        markExpr(node.whenFalse, "fallback");
      } else if (ts.isPrefixUnaryExpression(node)) {
        if (node.operator === ts.SyntaxKind.ExclamationToken) markExpr(node.operand, "bool");
        if (node.operator === ts.SyntaxKind.MinusToken) markExpr(node.operand, "num");
      }
      ts.forEachChild(node, walk);
    };
    walk(scopeNode);
  }
}

function analyzePythonSchemas(
  sources: string[],
  rootByIdent: Map<string, { root: AsymmetricFieldNode; prefix: string[] }>,
): number[] {
  const minedNums: number[] = [];
  const seenNum = new Set<number>();
  for (const src of sources) {
    if (!src) continue;
    // Strip full-line / inline comments safely for scanning
    const codeOnly = src.replace(/#[^\r\n]*/g, "");
    for (const m of codeOnly.matchAll(/(?<![A-Za-z0-9_])(-?\d+(?:\.\d+)?)(?![A-Za-z0-9_])/g)) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && !seenNum.has(n) && minedNums.length < 24) {
        seenNum.add(n);
        minedNums.push(n);
      }
    }
    // Property chains: a.b or a.b.c
    for (const m of codeOnly.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\b/g)) {
      const parts = m[1]!.split(".");
      resolveNodeForChain(parts, new Set(), rootByIdent);
    }
    // Subscript chains: a["b"] or a['b'] or a.get("b")
    for (const m of codeOnly.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)(?:\[\s*["']([^"']+)["']\s*\]|\.get\(\s*["']([^"']+)["'])/g)) {
      const key = m[2] ?? m[3];
      if (key) resolveNodeForChain([m[1]!, key], new Set(), rootByIdent);
    }
    // Numeric binary ops: lhs (-|*|/|%|<|<=|>|>=) rhs
    const operandPat = "[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)*";
    const numOpRe = new RegExp(`\\b(${operandPat})\\s*(?:<=|>=|<|>|-|\\*|\\/|%)\\s*(${operandPat}|-?\\d+(?:\\.\\d+)?)`, "g");
    for (const m of codeOnly.matchAll(numOpRe)) {
      const lhsNode = resolveNodeForChain(m[1]!.split("."), new Set(), rootByIdent);
      if (lhsNode) lhsNode.numericScore += 3;
      if (m[2] && /^[A-Za-z_]/.test(m[2])) {
        const rhsNode = resolveNodeForChain(m[2].split("."), new Set(), rootByIdent);
        if (rhsNode) rhsNode.numericScore += 3;
      }
    }
    // Guard / nullable ops: `if x`, `not x`, `x is None`, `x or y`
    const guardRe = new RegExp(`(?:\\bif\\s+(?:not\\s+)?|\\bnot\\s+)(${operandPat})\\b`, "g");
    for (const m of codeOnly.matchAll(guardRe)) {
      const node = resolveNodeForChain(m[1]!.split("."), new Set(), rootByIdent);
      if (node) {
        node.booleanScore += 2;
        node.nullableSeen = true;
      }
    }
    const noneRe = new RegExp(`\\b(${operandPat})\\s+is\\s+(?:not\\s+)?None\\b`, "g");
    for (const m of codeOnly.matchAll(noneRe)) {
      const node = resolveNodeForChain(m[1]!.split("."), new Set(), rootByIdent);
      if (node) node.nullableSeen = true;
    }
    const orRe = new RegExp(`\\b(${operandPat})\\s+or\\s+(${operandPat})\\b`, "g");
    for (const m of codeOnly.matchAll(orRe)) {
      const l = resolveNodeForChain(m[1]!.split("."), new Set(), rootByIdent);
      const r = resolveNodeForChain(m[2]!.split("."), new Set(), rootByIdent);
      if (l) { l.nullableSeen = true; l.stringScore += 2; }
      if (r) { r.nullableSeen = true; r.stringScore += 2; }
    }
  }
  return minedNums;
}

function classifyFieldKind(node: AsymmetricFieldNode): "numeric" | "boolean" | "string" | "object" {
  if (node.fields.size > 0) return "object";
  if (node.numericScore > 0 && node.numericScore >= node.stringScore && node.numericScore >= node.booleanScore) {
    return "numeric";
  }
  if (node.typeHint === "boolean" && node.stringScore === 0) return "boolean";
  if (node.stringScore > 0 || node.nullableSeen) return "string";
  if (node.booleanScore > 0) return "boolean";
  if (NUMERIC_FIELD_HINT_RE.test(node.name)) return "numeric";
  if (STRINGY_FIELD_HINT_RE.test(node.name)) return "string";
  return "string";
}

function buildDistinctPresentValue(
  node: AsymmetricFieldNode,
  dimIdx: number,
  numericOrder: number[],
  depth = 0,
): unknown {
  if (node.fields.size > 0 && depth < 4) {
    const obj: Record<string, unknown> = {};
    let childIdx = 0;
    for (const [k, child] of node.fields.entries()) {
      const childKind = classifyFieldKind(child);
      if (childKind === "numeric") {
        obj[k] = numericOrder[childIdx % numericOrder.length]!;
      } else if (childKind === "boolean") {
        obj[k] = childIdx % 2 === 0;
      } else if (childKind === "object") {
        obj[k] = buildDistinctPresentValue(child, dimIdx * 7 + childIdx + 1, numericOrder, depth + 1);
      } else {
        obj[k] = `${k}_${dimIdx}_${childIdx}`;
      }
      childIdx += 1;
    }
    return obj;
  }
  const kind = classifyFieldKind(node);
  if (kind === "numeric") return numericOrder[dimIdx % numericOrder.length]!;
  if (kind === "boolean") return true;
  return `${node.name || "val"}_${dimIdx}`;
}

export function generateAsymmetricWitnessSeeds(
  sourceCodeA: string,
  sourceCodeB: string,
  paramNames?: string[],
  opts: AsymmetricWitnessSeedOptions = {},
): unknown[][] {
  const maxSeeds = Math.max(1, Math.min(256, Math.floor(Number(opts.maxSeeds) || 128)));
  const isPy = looksLikePythonSource(sourceCodeA, sourceCodeB, opts.fileName);
  const fileName = opts.fileName || (isPy ? "module.py" : "module.ts");

  // 1. Determine parameter layout (supports positional, single options object, and destructured object params)
  let roots: AsymmetricFieldNode[] = [];
  const rootByIdent = new Map<string, { root: AsymmetricFieldNode; prefix: string[] }>();

  const tsSig = !isPy ? inspectFunctionSignature(sourceCodeA || sourceCodeB, opts.symbol || "", fileName) : null;
  let detectedTsDestructured: string[] | null = null;
  if (!isPy) {
    try {
      const sf = ts.createSourceFile(fileName, sourceCodeA || sourceCodeB, ts.ScriptTarget.ESNext, true);
      const fnNode = findTsTargetFunctionNode(sf, opts.symbol);
      if (fnNode && fnNode.parameters.length === 1 && ts.isObjectBindingPattern(fnNode.parameters[0]!.name)) {
        detectedTsDestructured = fnNode.parameters[0]!.name.elements
          .map((e) => (ts.isIdentifier(e.name) ? e.name.text : ""))
          .filter(Boolean);
      }
    } catch {}
  }

  if (Array.isArray(paramNames) && paramNames.length > 0) {
    // Check if caller passed the keys of a single destructured TS object param
    if (
      detectedTsDestructured
      && detectedTsDestructured.length > 0
      && paramNames.length === detectedTsDestructured.length
      && paramNames.every((p) => detectedTsDestructured!.includes(p))
    ) {
      const root = createFieldNode("__destructured_0", "object");
      for (const k of paramNames) {
        const child = createFieldNode(k);
        root.fields.set(k, child);
        rootByIdent.set(k, { root, prefix: [k] });
      }
      roots = [root];
    } else {
      roots = paramNames.map((name, idx) => {
        const hint = tsSig?.paramHints[idx] ?? "unknown";
        const node = createFieldNode(name, hint);
        rootByIdent.set(name, { root: node, prefix: [] });
        return node;
      });
    }
  } else if (isPy) {
    const pyNames = extractPythonParamNames(sourceCodeA || sourceCodeB, opts.symbol);
    roots = pyNames.map((name) => {
      const node = createFieldNode(name);
      rootByIdent.set(name, { root: node, prefix: [] });
      return node;
    });
  } else {
    try {
      const sf = ts.createSourceFile(fileName, sourceCodeA || sourceCodeB, ts.ScriptTarget.ESNext, true);
      const fnNode = findTsTargetFunctionNode(sf, opts.symbol);
      if (fnNode && fnNode.parameters.length > 0) {
        const info = extractParamNamesAndDestructuring(fnNode.parameters);
        roots = info.paramNames.map((name, idx) => {
          const hint = info.paramHints[idx] ?? "unknown";
          const node = createFieldNode(name, hint);
          const dKeys = info.destructuredParams[idx];
          if (dKeys && dKeys.length > 0) {
            for (const k of dKeys) {
              const child = createFieldNode(k);
              node.fields.set(k, child);
              rootByIdent.set(k, { root: node, prefix: [k] });
            }
          } else {
            rootByIdent.set(name, { root: node, prefix: [] });
          }
          return node;
        });
      }
    } catch {}
  }

  if (roots.length === 0) return [];

  // 2. Analyze property chains & operator usage across BOTH variants
  let minedNums: number[] = [];
  if (isPy) {
    minedNums = analyzePythonSchemas([sourceCodeA, sourceCodeB], rootByIdent);
  } else {
    analyzeTsSchemas([sourceCodeA, sourceCodeB], rootByIdent, opts.symbol, fileName);
    minedNums = mineSourceLiterals(sourceCodeA, sourceCodeB, fileName).numbers;
  }

  // 3. Determine whether structural asymmetry opportunities exist
  const hasObjectFields = roots.some((r) => r.fields.size > 0);
  const hasMultiGuards = roots.filter((r) => r.nullableSeen || r.booleanScore > 0 || r.stringScore > 0).length >= 2;
  const hasMultiNumerics = roots.filter((r) => classifyFieldKind(r) === "numeric").length >= 2;
  if (!hasObjectFields && !hasMultiGuards && !hasMultiNumerics) {
    return [];
  }

  const out: unknown[][] = [];
  const seen = new Set<string>();
  const pushSeed = (tuple: unknown[]) => {
    if (out.length >= maxSeeds) return;
    const key = seedKey(tuple);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(tuple);
  };

  // 4A. Sibling Numeric Symmetry-Breaking Engine (breaks start === end, min === max, etc.)
  const hasNumericObjects = roots.some((r) =>
    r.fields.size >= 2 && Array.from(r.fields.values()).filter((c) => classifyFieldKind(c) === "numeric").length >= 2,
  );
  const numericScalarIndices = roots
    .map((r, idx) => ({ r, idx }))
    .filter(({ r }) => r.fields.size === 0 && classifyFieldKind(r) === "numeric")
    .map(({ idx }) => idx);

  if (hasNumericObjects || hasMultiNumerics) {
    const numericOrderings: number[][] = [
      [5, 28, 73, 140, 260],
      [28, 5, 140, 73, 260],
      [0, 15, 45, 90, 180],
      [15, 0, 90, 45, 180],
      [1, 10, 25, 60, 120],
      [-10, 12, 35, 80, 150],
    ];
    // Add mined-literal-shifted ordering so hardcoded thresholds (e.g. `>= 3600`) get straddled automatically
    for (const c of minedNums.slice(0, 3)) {
      if (c > 2 && c < 1_000_000) {
        numericOrderings.push([5, 5 + c, 5 + c * 2, 5 + c * 3]);
      }
    }

    const straddleScalarPairs: Array<[number, number]> = [
      [30, 20],
      [20, 10],
      [15, 10],
      [30, 10],
      [10, 5],
      [50, 25],
      [10, 20],
      [5, 15],
    ];
    for (const c of minedNums.slice(0, 3)) {
      if (c > 2 && c < 1_000_000) {
        straddleScalarPairs.push([5 + c + 10, c], [5 + c, Math.floor(c / 2)]);
      }
    }

    for (const ord of numericOrderings) {
      if (numericScalarIndices.length === 0) {
        const tuple = roots.map((r, i) => buildDistinctPresentValue(r, i, ord));
        pushSeed(tuple);
      } else if (numericScalarIndices.length === 1) {
        const sIdx = numericScalarIndices[0]!;
        const candidates = [30, 20, 15, 10, 50, 5, 0, ...minedNums.slice(0, 4).map((c) => 5 + c + 10)];
        for (const sv of candidates) {
          const tuple = roots.map((r, i) => (i === sIdx ? sv : buildDistinctPresentValue(r, i, ord)));
          pushSeed(tuple);
        }
      } else {
        for (const [s0, s1] of straddleScalarPairs) {
          const tuple = roots.map((r, i) => {
            const pos = numericScalarIndices.indexOf(i);
            if (pos === 0) return s0;
            if (pos === 1) return s1;
            if (pos >= 2) return ord[pos % ord.length]!;
            return buildDistinctPresentValue(r, i, ord);
          });
          pushSeed(tuple);
        }
      }
    }
  }

  // 4B. 2^k (k <= 4) Presence x Distinct-String Matrix for Boolean / Nullable / Fallback / Object-Ref Guards
  // Supports BOTH multi-param guards `(persistKey, storedOrderId, order)` AND single-object `{ persistKey, storedOrderId, order }`.
  const singleObjectMode = roots.length === 1 && roots[0]!.fields.size >= 2;
  const dimNodes: Array<{ key: string; node: AsymmetricFieldNode; paramIdx: number }> = singleObjectMode
    ? Array.from(roots[0]!.fields.entries()).map(([k, node]) => ({ key: k, node, paramIdx: 0 }))
    : roots.map((node, idx) => ({ key: node.name, node, paramIdx: idx }));

  // Prioritize guard / nullable / string / optional-chained object dimensions (up to k <= 4 -> 16 combinations)
  const sortedDims = dimNodes
    .slice()
    .sort((a, b) => {
      const score = (n: AsymmetricFieldNode) =>
        (n.nullableSeen ? 6 : 0)
        + (n.optionalChainSeen ? 5 : 0)
        + (n.booleanScore > 0 ? 4 : 0)
        + (n.stringScore > 0 ? 3 : 0)
        + (classifyFieldKind(n) !== "numeric" ? 2 : 0);
      return score(b.node) - score(a.node);
    })
    .slice(0, 4);

  const k = sortedDims.length;
  if (k >= 1) {
    const totalMasks = 1 << k;
    // Order masks so asymmetric mixed-presence combinations (some present, some absent) come FIRST!
    const masks = Array.from({ length: totalMasks }, (_, m) => m).sort((a, b) => {
      const pop = (x: number) => {
        let c = 0;
        let v = x;
        while (v) { c += v & 1; v >>= 1; }
        return c;
      };
      const pa = pop(a);
      const pb = pop(b);
      const aMixed = pa > 0 && pa < k ? 0 : 1;
      const bMixed = pb > 0 && pb < k ? 0 : 1;
      if (aMixed !== bMixed) return aMixed - bMixed;
      return pb - pa;
    });

    const baseNumericOrd = [5, 28, 73, 140];
    const absentFlavors: Array<null | undefined | "" | false> = [null, undefined];
    for (const absentVal of absentFlavors) {
      for (const mask of masks) {
        if (singleObjectMode) {
          const obj: Record<string, unknown> = {};
          // Fill non-selected fields first
          for (const [fk, fnode] of roots[0]!.fields.entries()) {
            obj[fk] = buildDistinctPresentValue(fnode, Object.keys(obj).length + 1, baseNumericOrd);
          }
          for (let bit = 0; bit < k; bit++) {
            const dim = sortedDims[bit]!;
            const present = Boolean(mask & (1 << bit));
            if (present) {
              obj[dim.key] = buildDistinctPresentValue(dim.node, bit, baseNumericOrd);
            } else {
              obj[dim.key] = classifyFieldKind(dim.node) === "boolean" && absentVal === null ? false : absentVal;
            }
          }
          pushSeed([obj]);
        } else {
          const tuple = roots.map((r, i) => buildDistinctPresentValue(r, i, baseNumericOrd));
          for (let bit = 0; bit < k; bit++) {
            const dim = sortedDims[bit]!;
            const present = Boolean(mask & (1 << bit));
            if (present) {
              tuple[dim.paramIdx] = buildDistinctPresentValue(dim.node, bit, baseNumericOrd);
            } else {
              tuple[dim.paramIdx] = classifyFieldKind(dim.node) === "boolean" && absentVal === null ? false : absentVal;
            }
          }
          pushSeed(tuple);
        }
      }
    }

    // Also include empty-string / false variants for nullable string/guard combos
    for (const mask of masks.slice(0, 8)) {
      if (singleObjectMode) {
        const obj: Record<string, unknown> = {};
        for (let bit = 0; bit < k; bit++) {
          const dim = sortedDims[bit]!;
          const present = Boolean(mask & (1 << bit));
          if (present) {
            obj[dim.key] = buildDistinctPresentValue(dim.node, bit, baseNumericOrd);
          } else {
            obj[dim.key] = dim.node.fields.size > 0 ? {} : (classifyFieldKind(dim.node) === "boolean" ? false : "");
          }
        }
        pushSeed([obj]);
      } else {
        const tuple = roots.map((r, i) => buildDistinctPresentValue(r, i, baseNumericOrd));
        for (let bit = 0; bit < k; bit++) {
          const dim = sortedDims[bit]!;
          const present = Boolean(mask & (1 << bit));
          if (!present) {
            tuple[dim.paramIdx] = dim.node.fields.size > 0 ? {} : (classifyFieldKind(dim.node) === "boolean" ? false : "");
          }
        }
        pushSeed(tuple);
      }
    }
  }

  return out;
}

function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
  return targetPath === rootPath || targetPath.startsWith(prefix);
}

function canonicalizeWorkspaceRoot(cwd: string): string {
  const resolved = resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function assertContainedTargetPath(
  rawPath: string,
  resolvedCandidate: string,
  cwd: string,
  restricted = false,
): { absPath: string; fileExists: boolean } {
  const cwdResolved = resolve(cwd);
  const cwdReal = canonicalizeWorkspaceRoot(cwd);
  if (isSecretWorkspacePath(rawPath) || isSecretWorkspacePath(resolvedCandidate) || isDotGitInternalPath(rawPath) || isDotGitInternalPath(resolvedCandidate)) {
    throw new Error(`Refused secret/credential file: ${rawPath}`);
  }
  if (isSensitiveSystemPath(rawPath) || isSensitiveSystemPath(resolvedCandidate)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawPath}`);
  }
  if (existsSync(resolvedCandidate)) {
    const realTarget = realpathSync(resolvedCandidate);
    if (isSecretWorkspacePath(realTarget) || isDotGitInternalPath(realTarget)) {
      throw new Error(`Refused secret/credential file: ${rawPath}`);
    }
    if (isSensitiveSystemPath(realTarget)) {
      throw new Error(`Refused path outside workspace (sensitive system path): ${rawPath}`);
    }
    if (restricted && !isPathWithinRoot(realTarget, cwdReal)) {
      throw new Error(`Refused path outside workspace: ${rawPath}`);
    }
    return { absPath: realTarget, fileExists: true };
  }
  let candidateUnderReal: string;
  if (isPathWithinRoot(resolvedCandidate, cwdReal)) {
    candidateUnderReal = resolvedCandidate;
  } else if (isPathWithinRoot(resolvedCandidate, cwdResolved)) {
    candidateUnderReal = resolve(cwdReal, relative(cwdResolved, resolvedCandidate));
  } else if (restricted) {
    throw new Error(`Refused path outside workspace: ${rawPath}`);
  } else {
    candidateUnderReal = resolvedCandidate;
  }
  let ancestor = dirname(resolvedCandidate);
  while (ancestor && ancestor !== dirname(ancestor) && !existsSync(ancestor)) {
    ancestor = dirname(ancestor);
  }
  if (existsSync(ancestor)) {
    const realAncestor = realpathSync(ancestor);
    if (restricted && !isPathWithinRoot(realAncestor, cwdReal)) {
      throw new Error(`Refused path outside workspace: ${rawPath}`);
    }
    candidateUnderReal = resolve(realAncestor, relative(ancestor, resolvedCandidate));
    if (restricted && !isPathWithinRoot(candidateUnderReal, cwdReal)) {
      throw new Error(`Refused path outside workspace: ${rawPath}`);
    }
  }
  if (isSecretWorkspacePath(candidateUnderReal) || isDotGitInternalPath(candidateUnderReal)) {
    throw new Error(`Refused secret/credential file: ${rawPath}`);
  }
  if (isSensitiveSystemPath(candidateUnderReal)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawPath}`);
  }
  return { absPath: candidateUnderReal, fileExists: false };
}

function parseDiffTarget(
  spec: string,
  cwd: string,
  restricted = false,
): { absPath: string; relPath: string; symbol: string; fileExists: boolean } {
  const raw = String(spec ?? "").trim();
  let sepIdx = raw.lastIndexOf("::");
  let sepLen = 2;
  if (sepIdx <= 0 || sepIdx === raw.length - 2) {
    const singleMatch = /^(.+):([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(raw);
    if (singleMatch && singleMatch[1]!.length > 1) {
      sepIdx = singleMatch[1]!.length;
      sepLen = 1;
    }
  }
  if (sepIdx <= 0 || sepIdx === raw.length - sepLen) {
    throw new Error(`probe.diff() target must have format "path.ts::symbol" (or "path.ts:symbol"), got: ${raw}`);
  }
  const rawPath = raw.slice(0, sepIdx).trim();
  const symbol = raw.slice(sepIdx + sepLen).trim();
  if (!VALID_IDENT_RE.test(symbol)) {
    throw new Error(`Invalid probe.diff symbol name: ${symbol}`);
  }
  const cwdReal = canonicalizeWorkspaceRoot(cwd);
  const absCandidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwdReal, rawPath);
  const resolved = resolveExtensionlessFile(absCandidate) ?? resolveAliasOrExtensionless(rawPath, cwdReal) ?? absCandidate;
  const contained = assertContainedTargetPath(rawPath, resolved, cwdReal, restricted);
  return {
    absPath: contained.absPath,
    relPath: rawPath,
    symbol,
    fileExists: contained.fileExists,
  };
}

function readGitHeadSource(absPath: string, cwd: string, baseRef: string): { ok: true; source: string } | { ok: false; error: string } {
  try {
    const rawRepoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    }).trim();
    const repoRoot = (() => { try { return realpathSync(rawRepoRoot); } catch { return rawRepoRoot; } })();
    const realTarget = (() => { try { return realpathSync(absPath); } catch { return absPath; } })();
    const gitRel = relative(repoRoot, realTarget).split(sep).join("/");
    if (!gitRel || gitRel.startsWith("..")) {
      return { ok: false, error: `File '${absPath}' is outside git repository root '${repoRoot}'` };
    }
    const source = execFileSync("git", ["show", `${baseRef}:${gitRel}`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    });
    return { ok: true, source };
  } catch (err: any) {
    const msg = err?.stderr ? String(err.stderr).trim() : (err instanceof Error ? err.message : String(err));
    return { ok: false, error: `git show ${baseRef} failed: ${msg}` };
  }
}

const WORKER_RPC_SAB_BYTES = 2 * 1024 * 1024;

const DIFF_SEMANTICS_WORKER_SCRIPT = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { registerHooks } = require("node:module");
const { readFileSync } = require("node:fs");
const { dirname, extname } = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { isDeepStrictEqual } = require("node:util");
const { performance } = require("node:perf_hooks");

const {
  sab,
  progressSab,
  beforeCode,
  afterCode,
  absPath,
  symbol,
  seeds,
  shrinkBudgetMs,
} = workerData;

const progress = new Int32Array(progressSab); // [phase: 0=init,1=before,2=after,3=shrink,4=done; inputIdx]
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

const BEFORE_URL = "jeito-diff://before/" + encodeURIComponent(absPath);
const AFTER_URL = "jeito-diff://after/" + encodeURIComponent(absPath);
const STYLE_EXTS = new Set([".css", ".scss", ".sass", ".less", ".styl"]);
const BINARY_EXTS = new Set([".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".avif", ".woff", ".woff2", ".ttf", ".eot", ".otf", ".mp4", ".webm", ".mp3", ".wav", ".pdf", ".wasm"]);

if (typeof registerHooks === "function") {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === BEFORE_URL || specifier === AFTER_URL) {
        return { url: specifier, shortCircuit: true };
      }
      if (context.parentURL === BEFORE_URL || context.parentURL === AFTER_URL) {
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
      if (url === BEFORE_URL) {
        return { format: "module", source: beforeCode, shortCircuit: true };
      }
      if (url === AFTER_URL) {
        return { format: "module", source: afterCode, shortCircuit: true };
      }
      if (url.startsWith("file:")) {
        const fp = fileURLToPath(url.split(/[?#]/)[0]);
        const ext = extname(fp).toLowerCase();
        if (STYLE_EXTS.has(ext) || BINARY_EXTS.has(ext)) {
          return { format: "module", source: hostRpc("assetStub", { filePath: fp }), shortCircuit: true };
        }
        if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".jsx") {
          const raw = readFileSync(fp, "utf8");
          const out = hostRpc("transpile", { source: raw, filePath: fp });
          return { format: "module", source: out, shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });
}

function fmtVal(v, depth = 0, explicitPlusZero = false) {
  if (typeof v === "number") {
    if (Object.is(v, -0)) return "-0";
    if (Object.is(v, 0)) return explicitPlusZero ? "+0" : "0";
    if (Number.isNaN(v)) return "NaN";
    if (v === Infinity) return "Infinity";
    if (v === -Infinity) return "-Infinity";
    return String(v);
  }
  if (typeof v === "string") return JSON.stringify(v);
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "bigint") return v + "n";
  if (depth >= 3) return Array.isArray(v) ? "[...]" : "{...}";
  if (Array.isArray(v)) {
    const items = v.slice(0, 12).map((x) => fmtVal(x, depth + 1, explicitPlusZero));
    if (v.length > 12) items.push("...+" + (v.length - 12));
    return "[" + items.join(", ") + "]";
  }
  if (typeof v === "object") {
    const entries = Object.entries(v).slice(0, 8).map(([k, val]) => JSON.stringify(k) + ": " + fmtVal(val, depth + 1, explicitPlusZero));
    return "{" + entries.join(", ") + "}";
  }
  return String(v);
}

function normalizeZeroDeep(v, seen = new WeakMap()) {
  if (typeof v === "number") return v === 0 ? 0 : v;
  if (!v || typeof v !== "object") return v;
  if (seen.has(v)) return seen.get(v);
  if (Array.isArray(v)) {
    const arr = [];
    seen.set(v, arr);
    for (const item of v) arr.push(normalizeZeroDeep(item, seen));
    return arr;
  }
  const obj = {};
  seen.set(v, obj);
  for (const [k, val] of Object.entries(v)) obj[k] = normalizeZeroDeep(val, seen);
  return obj;
}

function cloneSafe(v, depth = 0) {
  if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "bigint") return v.toString() + "n";
  if (depth >= 4) return fmtVal(v, depth);
  if (Array.isArray(v)) return v.slice(0, 64).map((x) => cloneSafe(x, depth + 1));
  if (typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v).slice(0, 32)) out[k] = cloneSafe(val, depth + 1);
    return out;
  }
  return String(v);
}

function cloneInputArg(v) {
  if (v === null || v === undefined || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(cloneInputArg);
  const o = {};
  for (const [k, val] of Object.entries(v)) o[k] = cloneInputArg(val);
  return o;
}

async function runOne(fn, args, phase, idx) {
  Atomics.store(progress, 0, phase);
  Atomics.store(progress, 1, idx);
  const clonedArgs = args.map(cloneInputArg);
  try {
    const val = await fn(...clonedArgs);
    return {
      threw: false,
      value: val,
      isNegZero: typeof val === "number" && Object.is(val, -0),
      display: fmtVal(val),
    };
  } catch (err) {
    const errorName = err && typeof err === "object" && typeof err.name === "string" ? err.name : "Error";
    const errorMessage = err && typeof err === "object" && typeof err.message === "string" ? err.message : String(err);
    return {
      threw: true,
      errorName,
      errorMessage,
      display: "throws " + errorName + (errorMessage ? ": " + errorMessage : ""),
    };
  }
}

function classifyPair(bRes, aRes) {
  if (!bRes.threw && !aRes.threw) {
    if (Object.is(bRes.value, aRes.value)) return null;
    if (isDeepStrictEqual(bRes.value, aRes.value)) return null;
    if (isDeepStrictEqual(normalizeZeroDeep(bRes.value), normalizeZeroDeep(aRes.value))) {
      return { kind: "SIGN_ZERO_CHANGED", key: "SIGN_ZERO_CHANGED" };
    }
    return { kind: "VALUE_CHANGED", key: "VALUE_CHANGED" };
  }
  if (!bRes.threw && aRes.threw) {
    return { kind: "NEW_THROW", key: "NEW_THROW:" + (aRes.errorName || "Error") };
  }
  if (bRes.threw && !aRes.threw) {
    return { kind: "FIXED_THROW", key: "FIXED_THROW:" + (bRes.errorName || "Error") };
  }
  if (bRes.errorName !== aRes.errorName) {
    return { kind: "ERROR_CHANGED", key: "ERROR_CHANGED:" + bRes.errorName + "->" + aRes.errorName };
  }
  return null;
}

function complexityScore(args) {
  let score = 0;
  const walk = (v) => {
    if (typeof v === "number") {
      if (!Number.isFinite(v)) { score += 50; return; }
      const abs = Math.abs(v);
      score += abs + (Number.isInteger(v) ? 0 : 0.5) + (Object.is(v, -0) ? 0.1 : 0);
      return;
    }
    if (typeof v === "string") { score += v.length * 2; return; }
    if (Array.isArray(v)) { score += 1 + v.length * 2; for (const x of v) walk(x); return; }
    if (v && typeof v === "object") {
      const ks = Object.keys(v);
      score += 1 + ks.length * 3;
      for (const k of ks) walk(v[k]);
      return;
    }
    score += 1;
  };
  for (const a of args) walk(a);
  return score;
}

function shrinkSingleValueCandidates(v) {
  const cands = [];
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return [0, 1, -1];
    if (Object.is(v, 0)) return [];
    if (Object.is(v, -0)) return [0];
    cands.push(0);
    if (v < 0) cands.push(-v);
    const trunc = Math.trunc(v);
    if (trunc !== v) cands.push(trunc);
    if (Math.abs(v) > 1) {
      const half = v > 0 ? Math.floor(v / 2) : Math.ceil(v / 2);
      if (half !== v) cands.push(half);
      const step = v > 0 ? v - 1 : v + 1;
      if (step !== v) cands.push(step);
    } else if (!Number.isInteger(v)) {
      const r1 = Number(v.toFixed(1));
      if (r1 !== v) cands.push(r1);
    }
    return cands;
  }
  if (typeof v === "string") {
    if (v.length === 0) return [];
    cands.push("");
    if (v.length === 1) {
      if (v !== "a") cands.push("a");
      return cands;
    }
    // ddmin chunk removals (n=2, n=4, single-char removals)
    const half = Math.floor(v.length / 2);
    cands.push(v.slice(0, half), v.slice(half));
    for (let i = 0; i < Math.min(v.length, 8); i++) {
      cands.push(v.slice(0, i) + v.slice(i + 1));
    }
    return cands;
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return [];
    cands.push([]);
    if (v.length > 1) {
      const half = Math.floor(v.length / 2);
      cands.push(v.slice(0, half), v.slice(half));
      for (let i = 0; i < Math.min(v.length, 8); i++) {
        cands.push([...v.slice(0, i), ...v.slice(i + 1)]);
      }
    }
    for (let i = 0; i < Math.min(v.length, 6); i++) {
      for (const sub of shrinkSingleValueCandidates(v[i]).slice(0, 4)) {
        const copy = v.slice();
        copy[i] = sub;
        cands.push(copy);
      }
    }
    return cands;
  }
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length === 0) return [];
    cands.push({});
    for (const k of keys.slice(0, 6)) {
      const copy = { ...v };
      delete copy[k];
      cands.push(copy);
    }
    for (const k of keys.slice(0, 4)) {
      for (const sub of shrinkSingleValueCandidates(v[k]).slice(0, 3)) {
        cands.push({ ...v, [k]: sub });
      }
    }
    return cands;
  }
  return [];
}

async function ddminShrink(fnBefore, fnAfter, targetKey, initialArgs, initialBefore, initialAfter, budgetMs) {
  const started = performance.now();
  let bestArgs = initialArgs;
  let bestBefore = initialBefore;
  let bestAfter = initialAfter;
  let bestScore = complexityScore(bestArgs);
  let steps = 0;
  let improved = true;

  while (improved && performance.now() - started < budgetMs && steps < 64) {
    improved = false;
    for (let argIdx = 0; argIdx < bestArgs.length; argIdx++) {
      const candidates = shrinkSingleValueCandidates(bestArgs[argIdx]);
      for (const cand of candidates) {
        if (performance.now() - started >= budgetMs) break;
        const nextArgs = bestArgs.slice();
        nextArgs[argIdx] = cand;
        const nextScore = complexityScore(nextArgs);
        if (nextScore >= bestScore) continue;
        const bRes = await runOne(fnBefore, nextArgs, 3, argIdx);
        const aRes = await runOne(fnAfter, nextArgs, 3, argIdx);
        const cls = classifyPair(bRes, aRes);
        if (cls && cls.key === targetKey) {
          bestArgs = nextArgs;
          bestBefore = bRes;
          bestAfter = aRes;
          bestScore = nextScore;
          steps += 1;
          improved = true;
          break;
        }
      }
      if (improved || performance.now() - started >= budgetMs) break;
    }
  }

  return {
    args: bestArgs,
    before: bestBefore,
    after: bestAfter,
    steps,
    shrinkMs: Number((performance.now() - started).toFixed(2)),
  };
}

(async () => {
  const beforeMod = await import(BEFORE_URL);
  const afterMod = await import(AFTER_URL);

  const fnBefore = Object.prototype.hasOwnProperty.call(beforeMod, "__jeito_probe_target__")
    ? beforeMod.__jeito_probe_target__
    : (Object.prototype.hasOwnProperty.call(beforeMod, symbol) ? beforeMod[symbol] : beforeMod.default);
  const fnAfter = Object.prototype.hasOwnProperty.call(afterMod, "__jeito_probe_target__")
    ? afterMod.__jeito_probe_target__
    : (Object.prototype.hasOwnProperty.call(afterMod, symbol) ? afterMod[symbol] : afterMod.default);

  if (typeof fnBefore !== "function") {
    throw new Error("HEAD symbol '" + symbol + "' is not a callable function (got " + typeof fnBefore + ")");
  }
  if (typeof fnAfter !== "function") {
    throw new Error("NOW symbol '" + symbol + "' is not a callable function (got " + typeof fnAfter + ")");
  }

  parentPort.postMessage({ __ready: true });

  const classMap = new Map();
  let testedCount = 0;
  let divergentCount = 0;

  for (let i = 0; i < seeds.length; i++) {
    const args = seeds[i];
    const bRes = await runOne(fnBefore, args, 1, i);
    const aRes = await runOne(fnAfter, args, 2, i);
    testedCount += 1;
    const cls = classifyPair(bRes, aRes);
    if (!cls) continue;
    divergentCount += 1;
    const existing = classMap.get(cls.key);
    const score = complexityScore(args);
    if (!existing) {
      classMap.set(cls.key, {
        kind: cls.kind,
        key: cls.key,
        count: 1,
        bestArgs: args,
        bestScore: score,
        bestBefore: bRes,
        bestAfter: aRes,
      });
    } else {
      existing.count += 1;
      if (score < existing.bestScore) {
        existing.bestArgs = args;
        existing.bestScore = score;
        existing.bestBefore = bRes;
        existing.bestAfter = aRes;
      }
    }
  }

  const classes = [];
  let classIndex = 1;
  for (const entry of classMap.values()) {
    const shrunk = await ddminShrink(
      fnBefore,
      fnAfter,
      entry.key,
      entry.bestArgs,
      entry.bestBefore,
      entry.bestAfter,
      shrinkBudgetMs,
    );
    const minInputDisplay = fmtVal(shrunk.args);
    const isSignZero = entry.kind === "SIGN_ZERO_CHANGED";
    const beforeOut = {
      threw: shrunk.before.threw,
      ...(shrunk.before.errorName ? { errorName: shrunk.before.errorName } : {}),
      ...(shrunk.before.errorMessage ? { errorMessage: shrunk.before.errorMessage } : {}),
      ...(!shrunk.before.threw ? { value: cloneSafe(shrunk.before.value) } : {}),
      display: !shrunk.before.threw && isSignZero ? fmtVal(shrunk.before.value, 0, true) : shrunk.before.display,
      ...(shrunk.before.isNegZero ? { isNegZero: true } : {}),
    };
    const afterOut = {
      threw: shrunk.after.threw,
      ...(shrunk.after.errorName ? { errorName: shrunk.after.errorName } : {}),
      ...(shrunk.after.errorMessage ? { errorMessage: shrunk.after.errorMessage } : {}),
      ...(!shrunk.after.threw ? { value: cloneSafe(shrunk.after.value) } : {}),
      display: !shrunk.after.threw && isSignZero ? fmtVal(shrunk.after.value, 0, true) : shrunk.after.display,
      ...(shrunk.after.isNegZero ? { isNegZero: true } : {}),
    };
    const summary =
      "Class " + classIndex + " [" + entry.kind + "]: min input " + minInputDisplay +
      " -> HEAD: " + beforeOut.display + " vs NOW: " + afterOut.display +
      " (" + entry.count + " seed" + (entry.count === 1 ? "" : "s") + ")";
    classes.push({
      index: classIndex,
      kind: entry.kind,
      key: entry.key,
      count: entry.count,
      minInput: cloneSafe(shrunk.args),
      minInputDisplay,
      before: beforeOut,
      after: afterOut,
      shrunkSteps: shrunk.steps,
      shrinkMs: shrunk.shrinkMs,
      summary,
    });
    classIndex += 1;
  }

  Atomics.store(progress, 0, 4);
  parentPort.postMessage({ __done: true, testedCount, divergentCount, classes });
})().catch((err) => {
  parentPort.postMessage({ __fatal: err instanceof Error ? err.message : String(err) });
});
`;

export async function runDiffSemantics(
  targetSymbol: string,
  opts: DiffSemanticsOptions = {},
): Promise<DiffSemanticsResult> {
  const started = performance.now();
  const cwd = resolve(opts.cwd || process.cwd());
  const restricted = isRestrictedReadOnlyContext(opts);
  const baseRef = typeof opts.baseRef === "string" && opts.baseRef.trim() ? opts.baseRef.trim() : "HEAD";
  const timeoutMs = Math.max(50, Math.min(MAX_TIMEOUT_MS, Math.floor(Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS)));
  const shrinkBudgetMs = Math.max(5, Math.min(100, Math.floor(Number(opts.shrinkBudgetMs) || DEFAULT_SHRINK_BUDGET_MS)));

  let absPath: string;
  let relPath: string;
  let symbol: string;
  let fileExists: boolean;
  try {
    const parsed = parseDiffTarget(targetSymbol, cwd, restricted);
    absPath = parsed.absPath;
    relPath = parsed.relPath;
    symbol = parsed.symbol;
    fileExists = parsed.fileExists;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      target: String(targetSymbol ?? ""),
      path: "",
      symbol: "",
      baseRef,
      equivalent: false,
      testedCount: 0,
      divergentCount: 0,
      timedOut: false,
      minedLiterals: { numbers: [], strings: [] },
      classes: [],
      summary: msg,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: msg,
    };
  }

  let afterSource: string;
  if (typeof opts.afterSource === "string") {
    afterSource = opts.afterSource;
  } else if (fileExists) {
    afterSource = readFileSync(absPath, "utf8");
  } else {
    const msg = `probe.diff() file not found on disk: ${relPath}`;
    return {
      ok: false,
      target: targetSymbol,
      path: relPath,
      symbol,
      baseRef,
      equivalent: false,
      testedCount: 0,
      divergentCount: 0,
      timedOut: false,
      minedLiterals: { numbers: [], strings: [] },
      classes: [],
      summary: msg,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: msg,
    };
  }

  let beforeSource: string;
  if (typeof opts.beforeSource === "string") {
    beforeSource = opts.beforeSource;
  } else {
    const gitRes = readGitHeadSource(absPath, cwd, baseRef);
    if (!gitRes.ok) {
      return {
        ok: false,
        target: targetSymbol,
        path: relPath,
        symbol,
        baseRef,
        equivalent: false,
        testedCount: 0,
        divergentCount: 0,
        timedOut: false,
        minedLiterals: { numbers: [], strings: [] },
        classes: [],
        summary: gitRes.error,
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: gitRes.error,
      };
    }
    beforeSource = gitRes.source;
  }

  let beforeCode: string;
  let afterCode: string;
  try {
    beforeCode = buildVirtualPrivateSymbolModule(beforeSource, absPath, symbol);
    afterCode = buildVirtualPrivateSymbolModule(afterSource, absPath, symbol);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      target: targetSymbol,
      path: relPath,
      symbol,
      baseRef,
      equivalent: false,
      testedCount: 0,
      divergentCount: 0,
      timedOut: false,
      minedLiterals: { numbers: [], strings: [] },
      classes: [],
      summary: `Failed to compile ${targetSymbol}: ${msg}`,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: msg,
    };
  }

  const minedLiterals = mineSourceLiterals(beforeSource, afterSource, absPath);
  const sigAfter = inspectFunctionSignature(afterSource, symbol, absPath);
  const sigBefore = inspectFunctionSignature(beforeSource, symbol, absPath);
  const effectiveSig: FunctionSigInfo = sigAfter.arity >= sigBefore.arity ? sigAfter : sigBefore;
  const asymmetricSeeds = generateAsymmetricWitnessSeeds(beforeSource, afterSource, undefined, {
    symbol,
    fileName: absPath,
    maxSeeds: 64,
  });
  const baseStructuredSeeds = generateStructuredSeeds(effectiveSig, minedLiterals, {
    maxInputs: opts.maxInputs ?? DEFAULT_MAX_INPUTS,
    callerInputs: opts.inputs,
    spread: opts.spread,
  });
  const seedLimit = Math.max(1, Math.min(1024, Math.floor(Number(opts.maxInputs) || DEFAULT_MAX_INPUTS)));
  const seeds: unknown[][] = [];
  const mergedSeen = new Set<string>();
  const addMergedSeed = (tuple: unknown[]) => {
    if (seeds.length >= seedLimit) return;
    const key = seedKey(tuple);
    if (mergedSeen.has(key)) return;
    mergedSeen.add(key);
    seeds.push(tuple);
  };
  // Keep caller-supplied inputs first, then interleave asymmetric witness seeds + structured boundary seeds
  const callerCount = Array.isArray(opts.inputs) ? opts.inputs.length : 0;
  for (let i = 0; i < Math.min(callerCount, baseStructuredSeeds.length); i++) {
    addMergedSeed(baseStructuredSeeds[i]!);
  }
  const structTail = baseStructuredSeeds.slice(callerCount);
  const maxLen = Math.max(asymmetricSeeds.length, structTail.length);
  for (let i = 0; i < maxLen && seeds.length < seedLimit; i++) {
    if (i < structTail.length) addMergedSeed(structTail[i]!);
    if (i < asymmetricSeeds.length) addMergedSeed(asymmetricSeeds[i]!);
  }

  const sab = new SharedArrayBuffer(8 + WORKER_RPC_SAB_BYTES);
  const rpcCtrl = new Int32Array(sab, 0, 2);
  const rpcPayloadBuf = new Uint8Array(sab, 8);
  const progressSab = new SharedArrayBuffer(16);
  const progressView = new Int32Array(progressSab);

  const workerOutcome = await new Promise<{
    ok: boolean;
    testedCount: number;
    divergentCount: number;
    classes: DiffEquivalenceClass[];
    timedOut: boolean;
    timeoutSide?: "HEAD" | "NOW" | "LOAD";
    timeoutInput?: unknown[];
    error?: string;
  }>((resolveRun) => {
    let settled = false;
    let timedOut = false;

    const cwdReal = canonicalizeWorkspaceRoot(cwd);
    const nodeExecDir = (() => {
      try { return realpathSync(dirname(process.execPath)); } catch { return dirname(process.execPath); }
    })();
    const readAllowDirs = new Set<string>([cwdReal, nodeExecDir]);
    let curDir = cwdReal;
    for (let up = 0; up < 6; up++) {
      const nm = join(curDir, "node_modules");
      if (existsSync(nm)) {
        try { readAllowDirs.add(realpathSync(nm)); } catch { readAllowDirs.add(nm); }
      }
      const parent = dirname(curDir);
      if (!parent || parent === curDir) break;
      curDir = parent;
    }
    const stripFlags = process.execArgv.filter((f) =>
      f === "--experimental-strip-types" || f === "--no-experimental-strip-types"
    );
    const workerExecArgv: string[] = [
      "--no-warnings",
      ...stripFlags,
      "--permission",
    ];
    for (const dir of readAllowDirs) {
      workerExecArgv.push(`--allow-fs-read=${dir}`, `--allow-fs-read=${join(dir, "*")}`);
    }
    const worker = new Worker(DIFF_SEMANTICS_WORKER_SCRIPT, {
      eval: true,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH ?? "",
        HOME: tmpdir(),
      },
      execArgv: workerExecArgv,
      workerData: {
        sab,
        progressSab,
        beforeCode,
        afterCode,
        absPath,
        symbol,
        seeds,
        shrinkBudgetMs,
      },
    });
    const finish = (outcome: {
      ok: boolean;
      testedCount: number;
      divergentCount: number;
      classes: DiffEquivalenceClass[];
      timedOut: boolean;
      timeoutSide?: "HEAD" | "NOW" | "LOAD";
      timeoutInput?: unknown[];
      error?: string;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => {});
      resolveRun(outcome);
    };

    const onTimeout = () => {
      timedOut = true;
      const phase = Atomics.load(progressView, 0);
      const idx = Atomics.load(progressView, 1);
      const side: "HEAD" | "NOW" | "LOAD" = phase === 1 ? "HEAD" : phase === 2 ? "NOW" : "LOAD";
      const input = idx >= 0 && idx < seeds.length ? seeds[idx]! : [];
      const minInputDisplay = formatValueWithSignZero(input);
      const timeoutClass: DiffEquivalenceClass = {
        index: 1,
        kind: "TIMEOUT",
        key: `TIMEOUT:${side}`,
        count: 1,
        minInput: input,
        minInputDisplay,
        before: {
          threw: false,
          timedOut: side === "HEAD" || side === "LOAD",
          display: side === "HEAD" ? `TIMEOUT (>${timeoutMs}ms)` : (side === "LOAD" ? `LOAD TIMEOUT (>${timeoutMs}ms)` : "completed"),
        },
        after: {
          threw: false,
          timedOut: side === "NOW" || side === "LOAD",
          display: side === "NOW" ? `TIMEOUT (>${timeoutMs}ms)` : (side === "LOAD" ? `LOAD TIMEOUT (>${timeoutMs}ms)` : "completed"),
        },
        shrunkSteps: 0,
        shrinkMs: 0,
        summary: `Class 1 [TIMEOUT]: min input ${minInputDisplay} -> ${side} exceeded ${timeoutMs}ms hard limit (terminated)`,
      };
      finish({
        ok: true,
        testedCount: Math.max(0, idx),
        divergentCount: 1,
        classes: [timeoutClass],
        timedOut: true,
        timeoutSide: side,
        timeoutInput: input,
      });
    };

    // Guard total startup+load+run so even top-level infinite loops terminate cleanly <400ms
    let timer = setTimeout(onTimeout, timeoutMs + 100);
    timer.unref?.();

    worker.on("message", (msg: any) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.__ready) {
        clearTimeout(timer);
        timer = setTimeout(onTimeout, timeoutMs);
        timer.unref?.();
        return;
      }
      if (msg.__rpc) {
        let status = 1;
        let outObj: { value?: unknown; error?: string };
        try {
          let value: unknown;
          const allowDirList = Array.from(readAllowDirs);
          const assertRpcReadablePath = (p: string): string => {
            if (isSecretWorkspacePath(p) || isDotGitInternalPath(p)) throw new Error(`Refused secret/credential file: ${p}`);
            if (isSensitiveSystemPath(p)) throw new Error(`Refused path outside workspace (sensitive system path): ${p}`);
            const realP = existsSync(p) ? realpathSync(p) : resolve(p);
            if (isSecretWorkspacePath(realP) || isDotGitInternalPath(realP)) throw new Error(`Refused secret/credential file: ${p}`);
            if (isSensitiveSystemPath(realP)) throw new Error(`Refused path outside workspace (sensitive system path): ${p}`);
            if (restricted && !allowDirList.some((root) => isPathWithinRoot(realP, root))) {
              throw new Error(`Refused path outside workspace: ${p}`);
            }
            return realP;
          };
          if (msg.op === "resolveAlias") {
            const parentDir = assertRpcReadablePath(String(msg.parentDir ?? dirname(absPath)));
            const resolved = resolveAliasOrExtensionless(String(msg.specifier ?? ""), parentDir);
            value = resolved ? assertRpcReadablePath(resolved) : null;
          } else if (msg.op === "assetStub") {
            const fp = assertRpcReadablePath(String(msg.filePath ?? ""));
            value = createAssetStubSource(fp);
          } else if (msg.op === "transpile") {
            const fp = assertRpcReadablePath(String(msg.filePath ?? absPath));
            value = transpileTsxSource(String(msg.source ?? ""), fp);
          }
          outObj = { value };
        } catch (err) {
          status = 2;
          outObj = { error: err instanceof Error ? err.message : String(err) };
        }
        const encoded = Buffer.from(JSON.stringify(outObj), "utf8");
        const len = Math.min(encoded.byteLength, WORKER_RPC_SAB_BYTES);
        rpcPayloadBuf.set(encoded.subarray(0, len), 0);
        Atomics.store(rpcCtrl, 1, len);
        Atomics.store(rpcCtrl, 0, status);
        Atomics.notify(rpcCtrl, 0, 1);
        return;
      }
      if (msg.__done) {
        finish({
          ok: true,
          testedCount: Number(msg.testedCount) || 0,
          divergentCount: Number(msg.divergentCount) || 0,
          classes: Array.isArray(msg.classes) ? msg.classes : [],
          timedOut: false,
        });
        return;
      }
      if (msg.__fatal) {
        finish({
          ok: false,
          testedCount: 0,
          divergentCount: 0,
          classes: [],
          timedOut: false,
          error: String(msg.__fatal),
        });
      }
    });

    worker.on("error", (err) => {
      if (!timedOut) {
        finish({
          ok: false,
          testedCount: 0,
          divergentCount: 0,
          classes: [],
          timedOut: false,
          error: err.message,
        });
      }
    });

    worker.on("exit", (code) => {
      if (!settled && !timedOut) {
        finish({
          ok: false,
          testedCount: 0,
          divergentCount: 0,
          classes: [],
          timedOut: false,
          error: `diff worker exited unexpectedly with code ${code}`,
        });
      }
    });
  });

  const durationMs = Number((performance.now() - started).toFixed(2));
  const redactedClasses = redactSecretsValue(workerOutcome.classes);
  const equivalent = workerOutcome.ok && !workerOutcome.timedOut && redactedClasses.length === 0;
  const summary = !workerOutcome.ok
    ? redactSecretsText(workerOutcome.error || "diffSemantics failed")
    : equivalent
      ? `Equivalent across ${workerOutcome.testedCount} boundary & AST-mined inputs (${durationMs}ms)`
      : redactedClasses.map((c) => c.summary).join("\n");

  return {
    ok: workerOutcome.ok,
    target: targetSymbol,
    path: relPath,
    symbol,
    baseRef,
    equivalent,
    testedCount: workerOutcome.testedCount,
    divergentCount: workerOutcome.divergentCount,
    timedOut: workerOutcome.timedOut,
    ...(workerOutcome.timeoutSide ? { timeoutSide: workerOutcome.timeoutSide } : {}),
    minedLiterals: redactSecretsValue(minedLiterals),
    classes: redactedClasses,
    summary,
    durationMs,
    ...(workerOutcome.error ? { error: redactSecretsText(workerOutcome.error) } : {}),
  };
}

export async function verifyDiffSemantics(
  pathOrTarget?: string,
  opts: DiffSemanticsOptions = {},
): Promise<VerifyDiffSemanticsResult> {
  const started = performance.now();
  const cwd = resolve(opts.cwd || process.cwd());
  const restricted = isRestrictedReadOnlyContext(opts);
  const baseRef = typeof opts.baseRef === "string" && opts.baseRef.trim() ? opts.baseRef.trim() : "HEAD";

  // Case 1: explicit "path::symbol" or "path:symbol"
  if (typeof pathOrTarget === "string" && (pathOrTarget.includes("::") || /^.{2,}:[A-Za-z_$][A-Za-z0-9_$]*$/.test(pathOrTarget.trim()))) {
    const one = await runDiffSemantics(pathOrTarget, { ...opts, cwd, baseRef });
    return {
      ok: one.ok,
      baseRef,
      equivalent: one.equivalent,
      checkedCount: 1,
      divergentSymbols: one.equivalent ? 0 : 1,
      results: [one],
      summary: one.summary,
      durationMs: Number((performance.now() - started).toFixed(2)),
      ...(one.error ? { error: one.error } : {}),
    };
  }

  // Collect candidate files: explicit path or git-modified JS/TS files
  let candidateFiles: string[] = [];
  if (typeof pathOrTarget === "string" && pathOrTarget.trim()) {
    candidateFiles = [pathOrTarget.trim()];
  } else {
    try {
      const out = execFileSync("git", ["diff", "--name-only", baseRef], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
      });
      candidateFiles = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && /\.(?:[cm]?[jt]sx?)$/.test(l) && !/(?:\.test|\.spec)\.[^.]+$/.test(l));
    } catch (err: any) {
      const msg = err?.stderr ? String(err.stderr).trim() : (err instanceof Error ? err.message : String(err));
      return {
        ok: false,
        baseRef,
        equivalent: false,
        checkedCount: 0,
        divergentSymbols: 0,
        results: [],
        summary: `verify.diffSemantics failed to list changed files: ${msg}`,
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: msg,
      };
    }
  }

  const results: DiffSemanticsResult[] = [];
  const explicitPath = typeof pathOrTarget === "string" && pathOrTarget.trim().length > 0;
  for (const rel of candidateFiles.slice(0, 12)) {
    const cwdReal = canonicalizeWorkspaceRoot(cwd);
    const absCandidate = isAbsolute(rel) ? resolve(rel) : resolve(cwdReal, rel);
    const resolvedCandidate = resolveExtensionlessFile(absCandidate) ?? absCandidate;
    let contained: { absPath: string; fileExists: boolean };
    try {
      contained = assertContainedTargetPath(rel, resolvedCandidate, cwdReal, restricted);
    } catch (err) {
      if (explicitPath) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          baseRef,
          equivalent: false,
          checkedCount: 0,
          divergentSymbols: 0,
          results: [],
          summary: msg,
          durationMs: Number((performance.now() - started).toFixed(2)),
          error: msg,
        };
      }
      continue;
    }
    if (!contained.fileExists) continue;
    const abs = contained.absPath;
    const afterSrc = typeof opts.afterSource === "string" ? opts.afterSource : readFileSync(abs, "utf8");
    const beforeRes = typeof opts.beforeSource === "string"
      ? { ok: true as const, source: opts.beforeSource }
      : readGitHeadSource(abs, cwdReal, baseRef);
    if (!beforeRes.ok) continue;

    const afterFns = extractExportedFunctionNames(afterSrc, abs);
    const beforeSet = new Set(extractExportedFunctionNames(beforeRes.source, abs));
    const sharedFns = afterFns.filter((name) => beforeSet.has(name)).slice(0, 8);

    for (const sym of sharedFns) {
      const res = await runDiffSemantics(`${rel}::${sym}`, {
        ...opts,
        cwd,
        baseRef,
        beforeSource: beforeRes.source,
        afterSource: afterSrc,
      });
      results.push(res);
    }
  }

  const divergentSymbols = results.filter((r) => !r.equivalent).length;
  const equivalent = results.every((r) => r.equivalent);
  const durationMs = Number((performance.now() - started).toFixed(2));
  const summary = results.length === 0
    ? `No shared exported functions changed vs ${baseRef}`
    : equivalent
      ? `All ${results.length} symbol(s) semantically equivalent vs ${baseRef} (${durationMs}ms)`
      : results
          .filter((r) => !r.equivalent)
          .map((r) => `[${r.target}]\n${r.summary}`)
          .join("\n\n");

  return {
    ok: results.every((r) => r.ok),
    baseRef,
    equivalent,
    checkedCount: results.length,
    divergentSymbols,
    results,
    summary,
    durationMs,
  };
}
