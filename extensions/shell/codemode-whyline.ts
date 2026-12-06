// Flying-Car Zone 1 — Interrogative Causal Whyline + Tier-1 Predicate-Flipping do() + Pre-Failure Discriminator.
// Unifies 3 interrogative causal modes (plus xray passthrough via runProbeWhy):
//   Mode A — whyDidnt ({ didnt, cmd }): Ko & Myers exhaustive 3-class answer (FALSE_PROPOSITION / DOMINATING_GATE / UNWIRED)
//            with Tier-1 1-bit predicate-flip counterfactual verification (JEITO_FLIP_BRANCH).
//   Mode B — whyDid ({ cmd, baseRef | passCmd }): Stratified 3-Tier Causal Chain (Tier-1 1-bit predicate flip,
//            Tier-2 isTransplantSafe pure-value gate, Tier-3 opaque shape diff — zero object-identity corruption).
//   Mode C — compare ({ compare: [exprA, exprB], at, target?, scenarios? }): Pre-failure asymmetric witness synthesis
//            for both TS/JS (via codemode-diff-semantics.ts Worker) and Python 3 (fast subprocess evaluator).
// Zero workspace disk writes: all instrumentation hooks, traces, and CoW worlds live strictly under os.tmpdir().

import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import {
  formatValueWithSignZero,
  generateAsymmetricWitnessSeeds,
  runDiffSemantics,
} from "./codemode-diff-semantics.ts";
import { transpileTsxSource } from "./codemode-resilient-loader.ts";
import { runProbeXray, type ProbeXrayOptions, type ProbeXrayResult } from "./codemode-xray.ts";
import {
  isSecretWorkspacePath,
  isDotGitInternalPath,
  isRestrictedReadOnlyContext,
  isSensitiveSystemPath,
  isSensitiveKeyName,
  redactSecretsText,
  redactSecretsValue,
  stripAnsiSgr,
} from "./secret-redactor.ts";

export type WhylineMode = "whyDidnt" | "whyDid" | "compare" | "xray";
export type WhyDidntClassification = "FALSE_PROPOSITION" | "DOMINATING_GATE" | "UNWIRED";

export interface OpaqueValueDescriptor {
  __opaque: true;
  tier: 3;
  ctor: string;
  size?: number;
  scalarKeys?: Record<string, string | number | boolean | null>;
}

export interface WhylineBranchEvent {
  kind: "branch";
  id: string;
  file: string;
  line: number;
  hitIndex: number;
  expr: string;
  taken: boolean;
  origTaken: boolean;
  flipped: boolean;
  fn: string;
}

export interface WhylineEnterEvent {
  kind: "fn_enter";
  fnId: string;
  fnName: string;
  file: string;
  line: number;
  callerFn: string;
}

export interface WhylineReturnEvent {
  kind: "fn_ret";
  fnId: string;
  fnName: string;
  file: string;
  line: number;
  hitIndex: number;
  tier: 2 | 3;
  transplantSafe: boolean;
  value?: unknown;
  shape?: OpaqueValueDescriptor;
  callerFn: string;
}

export interface WhylineFileReadEvent {
  kind: "file_read";
  path: string;
  relPath: string;
  fn: string;
  preview?: string;
}

export interface WhylineLineHitEvent {
  kind: "line_hit";
  id: string;
  file: string;
  line: number;
  fn: string;
}

export type WhylineTraceEvent =
  | WhylineBranchEvent
  | WhylineEnterEvent
  | WhylineReturnEvent
  | WhylineFileReadEvent
  | WhylineLineHitEvent;

export interface WhylineInput {
  // Mode A: whyDidnt
  didnt?: string;
  // Mode A & B: command to execute
  cmd?: string;
  // Mode B: whyDid comparison baseline
  baseRef?: string;
  targetRef?: string;
  passCmd?: string;
  maxFlipTrials?: number;
  // Mode C: pre-failure hypothesis discrimination
  compare?: [string, string];
  at?: string;
  target?: string;
  scenarios?: unknown[];
  // Mode D: xray passthrough fields (for unified runProbeWhy)
  file?: string;
  line?: number;
  capture?: string[];
  do?: Record<string, string> | string;
  runCmd?: string;
  args?: unknown[];
  // Shared
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
  restricted?: boolean;
}

export interface WhylineContextOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
  restricted?: boolean;
}

export interface DominatingGateProof {
  file: string;
  line: number;
  expr: string;
  taken: boolean;
  flippedTo: boolean;
  enclosingFn: string;
  verified: boolean;
  reached: boolean;
  flipExitCode?: number | null;
}

export interface ProvenCausalLink {
  tier: 1 | 2;
  kind: "PREDICATE_FLIP" | "RETURN_TRANSPLANT";
  file: string;
  line: number;
  fn: string;
  expr?: string;
  hitIndex: number;
  passValue: unknown;
  failValue: unknown;
  intervention: string;
  verified: true;
  summary: string;
}

export interface OpaqueShapeDiff {
  tier: 3;
  file: string;
  line: number;
  fn: string;
  hitIndex: number;
  passShape: OpaqueValueDescriptor;
  failShape: OpaqueValueDescriptor;
  note: string;
}

export interface CompareWitness {
  args: unknown[];
  namedArgs: Record<string, unknown>;
  aExpr: string;
  bExpr: string;
  aResult: { threw: boolean; value?: unknown; error?: string; display: string };
  bResult: { threw: boolean; value?: unknown; error?: string; display: string };
  summary: string;
}

export interface WhylineResult {
  ok: boolean;
  mode: WhylineMode;
  // Mode A: whyDidnt
  classification?: WhyDidntClassification;
  didnt?: string;
  called?: number;
  readCount?: number;
  returned?: unknown;
  returns?: unknown[];
  callerFn?: string;
  downstream?: string;
  dominatingGate?: DominatingGateProof;
  enclosingFn?: string;
  targetLocation?: { file: string; line: number };
  // Mode B: whyDid
  status?: "PROVEN" | "UNPROVEN" | "ALREADY_PASSING" | "BASE_ALSO_FAILING";
  baseRef?: string;
  targetRef?: string;
  passExitCode?: number | null;
  failExitCode?: number | null;
  divergingBranches?: number;
  trialsRun?: number;
  provenLinks?: ProvenCausalLink[];
  opaqueDiffs?: OpaqueShapeDiff[];
  // Mode C: compare
  equivalent?: boolean;
  target?: string;
  testedCount?: number;
  witness?: CompareWitness;
  // Mode D: xray passthrough
  xray?: ProbeXrayResult;
  // Shared
  summary: string;
  durationMs: number;
  error?: string;
}

interface StaticFunctionMeta {
  fnId: string;
  name: string;
  file: string;
  startLine: number;
  endLine: number;
}

interface StaticBranchMeta {
  branchId: string;
  file: string;
  line: number;
  expr: string;
  enclosingFnId: string;
  enclosingFnName: string;
  hasEarlyExit: boolean;
  thenStartLine: number;
  thenEndLine: number;
  elseStartLine?: number;
  elseEndLine?: number;
}

interface StaticStringRef {
  text: string;
  file: string;
  line: number;
  enclosingFnId: string;
  enclosingFnName: string;
}

interface StaticCallSite {
  calleeName: string;
  file: string;
  line: number;
  enclosingFnId: string;
  enclosingFnName: string;
}

export interface InstrumentedWhylineFile {
  relFile: string;
  absPath: string;
  code: string;
  format: "module" | "commonjs";
  functions: StaticFunctionMeta[];
  branches: StaticBranchMeta[];
  stringRefs: StaticStringRef[];
  callSites: StaticCallSite[];
}

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FLIP_TRIALS = 6;
const MAX_INSTRUMENTED_FILES = 60;
const MAX_FILE_BYTES = 256 * 1024;
const SKIP_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".cache",
]);
const JS_TS_EXTS = new Set([".ts", ".mts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
const PY_CMD_RE = /(?:^|[\s;|&])(?:python3?|pytest|uv\s+run\s+(?:python3?|pytest))\b/;

// ---------------------------------------------------------------------------
// Tier-2 Pure-Value Gate & Tier-3 Opaque Descriptor
// ---------------------------------------------------------------------------

export function isTransplantSafe(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): boolean {
  if (
    value === null
    || value === undefined
    || typeof value === "boolean"
    || typeof value === "string"
    || typeof value === "number"
    || typeof value === "bigint"
  ) {
    return true;
  }
  if (typeof value === "function" || typeof value === "symbol") return false;
  if (typeof value !== "object") return false;
  if (depth >= 6) return false;
  if (seen.has(value as object)) return false;
  seen.add(value as object);

  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    if (value.length > 64) return false;
    for (let i = 0; i < value.length; i++) {
      if (!isTransplantSafe(value[i], depth + 1, seen)) return false;
    }
    return true;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // Class instance, Map, Set, Date, RegExp, Error, Buffer, TypedArray, Promise, etc.
    return false;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length > 48) return false;
  for (const k of keys) {
    if (!isTransplantSafe((value as Record<string, unknown>)[k], depth + 1, seen)) {
      return false;
    }
  }
  return true;
}

export function describeOpaqueValue(value: unknown): OpaqueValueDescriptor {
  if (typeof value === "function") {
    return {
      __opaque: true,
      tier: 3,
      ctor: `Function(${value.name || "anonymous"})`,
    };
  }
  if (typeof value === "symbol") {
    return { __opaque: true, tier: 3, ctor: "Symbol" };
  }
  if (!value || typeof value !== "object") {
    return { __opaque: true, tier: 3, ctor: typeof value };
  }
  const obj = value as Record<string, unknown>;
  let ctor = "Object";
  try {
    const c = (obj as { constructor?: { name?: string } }).constructor;
    if (c && typeof c.name === "string" && c.name) ctor = c.name;
    else if (Object.getPrototypeOf(obj) === null) ctor = "Object(null)";
  } catch {}

  let size: number | undefined;
  try {
    if (typeof (obj as { size?: unknown }).size === "number") size = (obj as { size: number }).size;
    else if (typeof (obj as { length?: unknown }).length === "number") size = (obj as { length: number }).length;
    else if (typeof (obj as { byteLength?: unknown }).byteLength === "number") size = (obj as { byteLength: number }).byteLength;
  } catch {}

  const scalarKeys: Record<string, string | number | boolean | null> = {};
  let keyCount = 0;
  try {
    for (const k of Object.keys(obj)) {
      if (keyCount >= 8) break;
      const v = obj[k];
      if (v === null || typeof v === "boolean" || typeof v === "number") {
        scalarKeys[k] = v;
        keyCount += 1;
      } else if (typeof v === "string") {
        scalarKeys[k] = isSensitiveKeyName(k) ? "[REDACTED]" : redactSecretsText(v.slice(0, 64));
        keyCount += 1;
      }
    }
  } catch {}

  return {
    __opaque: true,
    tier: 3,
    ctor,
    ...(size !== undefined ? { size } : {}),
    ...(keyCount > 0 ? { scalarKeys } : {}),
  };
}

// ---------------------------------------------------------------------------
// Path Containment & CoW Sandbox Helpers
// ---------------------------------------------------------------------------

function canonicalDir(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isPathInside(targetPath: string, rootPath: string): boolean {
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
  return targetPath === rootPath || targetPath.startsWith(prefix);
}

function assertContainedFile(rawPath: string, cwdReal: string, restricted = false): string {
  if (isSecretWorkspacePath(rawPath) || isDotGitInternalPath(rawPath)) {
    throw new Error(`Refused secret/credential file: ${rawPath}`);
  }
  if (isSensitiveSystemPath(rawPath)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawPath}`);
  }
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwdReal, rawPath);
  if (isSecretWorkspacePath(abs) || isDotGitInternalPath(abs)) {
    throw new Error(`Refused secret/credential file: ${rawPath}`);
  }
  if (isSensitiveSystemPath(abs)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawPath}`);
  }
  if (!existsSync(abs)) {
    if (restricted && !isPathInside(abs, cwdReal)) {
      throw new Error(`Refused path outside workspace: ${rawPath}`);
    }
    throw new Error(`File not found: ${rawPath}`);
  }
  const real = realpathSync(abs);
  if (isSecretWorkspacePath(real) || isDotGitInternalPath(real)) {
    throw new Error(`Refused secret/credential file: ${rawPath}`);
  }
  if (isSensitiveSystemPath(real)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawPath}`);
  }
  if (restricted && !isPathInside(real, cwdReal)) {
    throw new Error(`Refused path outside workspace: ${rawPath}`);
  }
  return real;
}

function parseAtSpec(at?: string): { file?: string; line?: number } {
  if (typeof at !== "string" || !at.trim()) return {};
  const trimmed = at.trim();
  const m = trimmed.match(/^(.+):(\d+)(?::\d+)?$/);
  if (!m) return { file: trimmed };
  return { file: m[1]!.trim(), line: Number(m[2]) };
}

function parseTargetSpec(target?: string): { file?: string; symbol?: string } {
  if (typeof target !== "string" || !target.trim()) return {};
  const trimmed = target.trim();
  const idx = trimmed.lastIndexOf("::");
  if (idx <= 0 || idx === trimmed.length - 2) return {};
  return { file: trimmed.slice(0, idx).trim(), symbol: trimmed.slice(idx + 2).trim() };
}

function normalizeSlash(p: string): string {
  return p.split(sep).join("/");
}

function copyTreeCoW(srcDir: string, dstDir: string, depth = 0): void {
  mkdirSync(dstDir, { recursive: true });
  let entries;
  try {
    entries = readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const name = entry.name;
    const srcPath = join(srcDir, name);
    const dstPath = join(dstDir, name);
    if (SKIP_SCAN_DIRS.has(name)) {
      if ((name === "node_modules" || name === ".venv" || name === "venv") && !existsSync(dstPath)) {
        try {
          symlinkSync(srcPath, dstPath, "dir");
        } catch {}
      }
      continue;
    }
    try {
      const lst = lstatSync(srcPath);
      if (lst.isSymbolicLink()) {
        try {
          const target = realpathSync(srcPath);
          symlinkSync(target, dstPath);
        } catch {}
        continue;
      }
      if (lst.isDirectory()) {
        if (depth < 8) copyTreeCoW(srcPath, dstPath, depth + 1);
      } else if (lst.isFile()) {
        cpSync(srcPath, dstPath, { force: true });
      }
    } catch {}
  }
}

function getGitModifiedFiles(cwdReal: string, baseRef: string, targetRef?: string): string[] {
  try {
    const diffArgs = targetRef ? ["diff", "--name-only", baseRef, targetRef] : ["diff", "--name-only", baseRef];
    const raw = execFileSync("git", diffArgs, {
      cwd: cwdReal,
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function applyGitBaseOverlay(worldDir: string, cwdReal: string, baseRef: string, relFiles: string[]): boolean {
  let appliedAny = false;
  for (const rel of relFiles) {
    try {
      const content = execFileSync("git", ["show", `${baseRef}:${rel}`], {
        cwd: cwdReal,
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const dst = join(worldDir, rel);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, content);
      appliedAny = true;
    } catch {
      try {
        const dst = join(worldDir, rel);
        if (existsSync(dst)) {
          rmSync(dst, { force: true });
          appliedAny = true;
        }
      } catch {}
    }
  }
  return appliedAny;
}

// ---------------------------------------------------------------------------
// Workspace File Scoping (2-Hop Call Graph, Never node_modules)
// ---------------------------------------------------------------------------

function walkWorkspaceFiles(rootReal: string, maxFiles = 300, exts: Set<string> = JS_TS_EXTS): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (found.length >= maxFiles || depth > 8) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= maxFiles) return;
      if (SKIP_SCAN_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (isSecretWorkspacePath(full)) continue;
      try {
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) {
          visit(full, depth + 1);
        } else if (lst.isFile() && exts.has(extname(entry.name).toLowerCase())) {
          if (lst.size <= MAX_FILE_BYTES) found.push(full);
        }
      } catch {}
    }
  };
  visit(rootReal, 0);
  return found;
}

function extractRelativeImportTargets(source: string, absFile: string, allSet: Set<string>): string[] {
  const dir = dirname(absFile);
  const targets: string[] = [];
  const re = /(?:from\s+|import\s*\(|require\s*\()\s*["'](\.[^"']+)["']/g;
  for (const m of source.matchAll(re)) {
    const spec = m[1]!;
    const base = resolve(dir, spec);
    const candidates = [
      base,
      `${base}.ts`, `${base}.mts`, `${base}.tsx`,
      `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.jsx`,
      join(base, "index.ts"), join(base, "index.js"), join(base, "index.mjs"),
    ];
    for (const c of candidates) {
      if (allSet.has(c)) {
        targets.push(c);
        break;
      }
    }
  }
  return targets;
}

function discoverScopedWorkspaceFiles(
  cwdReal: string,
  seedHints: { cmd?: string; didnt?: string; modifiedRelFiles?: string[] },
): string[] {
  const all = walkWorkspaceFiles(cwdReal, 300, JS_TS_EXTS);
  if (all.length <= 40) return all;

  const allSet = new Set(all);
  const seeds = new Set<string>();

  if (seedHints.modifiedRelFiles) {
    for (const rel of seedHints.modifiedRelFiles) {
      const abs = resolve(cwdReal, rel);
      if (allSet.has(abs)) seeds.add(abs);
    }
  }

  if (seedHints.cmd) {
    for (const tok of seedHints.cmd.match(/[A-Za-z0-9_./\\-]+\.(?:ts|mts|tsx|js|mjs|cjs|jsx)/g) ?? []) {
      const abs = resolve(cwdReal, tok);
      if (allSet.has(abs)) seeds.add(abs);
    }
  }

  if (seedHints.didnt) {
    const cleanDidnt = seedHints.didnt.split(":")[0]!;
    const didntBase = basename(cleanDidnt);
    for (const f of all) {
      const rel = normalizeSlash(relative(cwdReal, f));
      if (rel === cleanDidnt || rel.endsWith(`/${cleanDidnt}`)) {
        seeds.add(f);
        continue;
      }
      try {
        const txt = readFileSync(f, "utf8");
        if (txt.includes(cleanDidnt) || (didntBase.length >= 4 && txt.includes(didntBase))) {
          seeds.add(f);
        }
      } catch {}
    }
  }

  if (seeds.size === 0) {
    return all.slice(0, MAX_INSTRUMENTED_FILES);
  }

  // Build adjacency for 2-hop expansion
  const adj = new Map<string, Set<string>>();
  for (const f of all) {
    try {
      const src = readFileSync(f, "utf8");
      const deps = extractRelativeImportTargets(src, f, allSet);
      for (const d of deps) {
        if (!adj.has(f)) adj.set(f, new Set());
        adj.get(f)!.add(d);
        if (!adj.has(d)) adj.set(d, new Set());
        adj.get(d)!.add(f);
      }
    } catch {}
  }

  const visited = new Set<string>(seeds);
  let frontier = Array.from(seeds);
  for (let hop = 0; hop < 2 && visited.size < MAX_INSTRUMENTED_FILES; hop++) {
    const next: string[] = [];
    for (const f of frontier) {
      for (const nb of adj.get(f) ?? []) {
        if (!visited.has(nb) && visited.size < MAX_INSTRUMENTED_FILES) {
          visited.add(nb);
          next.push(nb);
        }
      }
    }
    frontier = next;
  }
  return Array.from(visited);
}

// ---------------------------------------------------------------------------
// In-Memory AST Instrumentation (Tier-1 __jeito_br + Tier-2/3 __jeito_ret)
// ---------------------------------------------------------------------------

interface WrapEdit {
  id: number;
  start: number;
  end: number;
  open: string;
  close: string;
}

function applyNestedWraps(source: string, wraps: WrapEdit[]): string {
  if (wraps.length === 0) return source;
  interface Boundary {
    pos: number;
    isClose: boolean;
    span: number;
    id: number;
    text: string;
  }
  const boundaries: Boundary[] = [];
  for (const w of wraps) {
    const span = w.end - w.start;
    if (w.open) {
      boundaries.push({ pos: w.start, isClose: false, span, id: w.id, text: w.open });
    }
    if (w.close) {
      boundaries.push({ pos: w.end, isClose: true, span, id: w.id, text: w.close });
    }
  }
  boundaries.sort((a, b) => {
    if (a.pos !== b.pos) return a.pos - b.pos;
    // Closes emit BEFORE opens at the exact same offset (sibling spans [10,20] & [20,30])
    if (a.isClose !== b.isClose) return a.isClose ? -1 : 1;
    if (!a.isClose) {
      // Opens: wider span wraps narrower span
      if (a.span !== b.span) return b.span - a.span;
      return a.id - b.id;
    }
    // Closes: narrower span closes before wider span
    if (a.span !== b.span) return a.span - b.span;
    return b.id - a.id;
  });

  let out = "";
  let cursor = 0;
  for (const b of boundaries) {
    if (b.pos > cursor) {
      out += source.slice(cursor, b.pos);
      cursor = b.pos;
    }
    out += b.text;
  }
  if (cursor < source.length) out += source.slice(cursor);
  return out;
}

function statementHasEarlyExit(stmt: ts.Statement): boolean {
  let found = false;
  const walk = (n: ts.Node) => {
    if (found) return;
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) || ts.isThrowStatement(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(stmt);
  return found;
}

function blockContainsSuperCall(block: ts.Block): boolean {
  let found = false;
  const walk = (n: ts.Node) => {
    if (found) return;
    if (ts.isFunctionLike(n)) return;
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.SuperKeyword) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(block);
  return found;
}

function detectJsModuleFormat(absPath: string, source: string): "module" | "commonjs" {
  const ext = extname(absPath).toLowerCase();
  if (ext === ".cjs") return "commonjs";
  if (ext === ".mjs" || ext === ".ts" || ext === ".mts" || ext === ".tsx" || ext === ".jsx") return "module";
  // Check nearest package.json for .js
  let dir = dirname(absPath);
  for (let i = 0; i < 6; i++) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (pkg && pkg.type === "module") return "module";
        if (pkg && pkg.type === "commonjs") return "commonjs";
      } catch {}
      break;
    }
    const parent = dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  if (/^\s*(?:import\s+|export\s+)/m.test(source)) return "module";
  return "commonjs";
}

export function instrumentWhylineSource(
  source: string,
  relFile: string,
  absPath: string,
  opts: { targetLine?: number } = {},
): InstrumentedWhylineFile {
  const normFile = normalizeSlash(relFile);
  const ext = extname(absPath).toLowerCase();
  const format = detectJsModuleFormat(absPath, source);
  const sf = ts.createSourceFile(absPath, source, ts.ScriptTarget.ESNext, true);

  const functions: StaticFunctionMeta[] = [];
  const branches: StaticBranchMeta[] = [];
  const stringRefs: StaticStringRef[] = [];
  const callSites: StaticCallSite[] = [];
  const wraps: WrapEdit[] = [];
  let nextWrapId = 1;
  let injectedTargetLine = false;

  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;

  interface FnFrame {
    fnId: string;
    name: string;
    isConstructor: boolean;
    isGenerator: boolean;
  }
  const fnStack: FnFrame[] = [{ fnId: `${normFile}:1:<module>`, name: "<module>", isConstructor: false, isGenerator: false }];

  const inferFnName = (node: ts.FunctionLikeDeclarationBase): string => {
    if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
    if (ts.isFunctionExpression(node) && node.name) return node.name.text;
    if (ts.isMethodDeclaration(node)) {
      const mName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "method";
      const parent = node.parent;
      if ((ts.isClassDeclaration(parent) || ts.isClassExpression(parent)) && parent.name) {
        return `${parent.name.text}.${mName}`;
      }
      return mName;
    }
    if (ts.isConstructorDeclaration(node)) {
      const parent = node.parent;
      if ((ts.isClassDeclaration(parent) || ts.isClassExpression(parent)) && parent.name) {
        return `${parent.name.text}.constructor`;
      }
      return "constructor";
    }
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
    if (ts.isPropertyAssignment(parent) && (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name))) {
      return parent.name.text;
    }
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(parent.left)) {
      return parent.left.text;
    }
    if (ts.isExportAssignment(parent)) return "default";
    return `<anon@${lineOf(node.getStart(sf))}>`;
  };

  const addWrap = (start: number, end: number, open: string, close: string) => {
    wraps.push({ id: nextWrapId++, start, end, open, close });
  };

  const visit = (node: ts.Node) => {
    // Target line probe injection (for `whyDidnt` with "file:line")
    if (
      opts.targetLine
      && !injectedTargetLine
      && ts.isStatement(node)
      && !ts.isBlock(node)
      && !ts.isFunctionDeclaration(node)
      && !ts.isClassDeclaration(node)
      && !ts.isImportDeclaration(node)
    ) {
      const sLine = lineOf(node.getStart(sf));
      const eLine = lineOf(node.getEnd());
      if (sLine <= opts.targetLine && opts.targetLine <= eLine) {
        const parent = node.parent;
        if (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent)) {
          injectedTargetLine = true;
          const lineId = `${normFile}:${opts.targetLine}`;
          addWrap(
            node.getStart(sf),
            node.getStart(sf),
            `globalThis.__jeito_line&&globalThis.__jeito_line(${JSON.stringify(lineId)},${JSON.stringify(normFile)},${opts.targetLine});`,
            "",
          );
        }
      }
    }

    // Function declarations / expressions / arrows / methods
    if (
      ts.isFunctionDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isMethodDeclaration(node)
      || ts.isConstructorDeclaration(node)
    ) {
      if (!node.body) return;
      const startLine = lineOf(node.getStart(sf));
      const endLine = lineOf(node.getEnd());
      const name = inferFnName(node);
      const fnId = `${normFile}:${startLine}:${name}`;
      const isConstructor = ts.isConstructorDeclaration(node);
      const isGenerator = Boolean(node.asteriskToken);

      functions.push({ fnId, name, file: normFile, startLine, endLine });

      if (ts.isBlock(node.body)) {
        const skipEnter = isGenerator || (isConstructor && blockContainsSuperCall(node.body));
        if (!skipEnter) {
          const openBraceEnd = node.body.getStart(sf) + 1;
          const closeBraceStart = node.body.getEnd() - 1;
          addWrap(
            openBraceEnd,
            closeBraceStart,
            `globalThis.__jeito_enter&&globalThis.__jeito_enter(${JSON.stringify(fnId)},${JSON.stringify(name)},${JSON.stringify(normFile)},${startLine});try{`,
            `}finally{globalThis.__jeito_exit&&globalThis.__jeito_exit(${JSON.stringify(fnId)});}`,
          );
        }
      } else {
        // Concise arrow expression body `const f = (x) => expr` -> block with enter/ret/exit
        const bStart = node.body.getStart(sf);
        const bEnd = node.body.getEnd();
        addWrap(
          bStart,
          bEnd,
          `{globalThis.__jeito_enter&&globalThis.__jeito_enter(${JSON.stringify(fnId)},${JSON.stringify(name)},${JSON.stringify(normFile)},${startLine});try{return globalThis.__jeito_ret?globalThis.__jeito_ret(${JSON.stringify(fnId)},${JSON.stringify(name)},${JSON.stringify(normFile)},${startLine},(`,
          `)):undefined;}finally{globalThis.__jeito_exit&&globalThis.__jeito_exit(${JSON.stringify(fnId)});}}`,
        );
      }

      fnStack.push({ fnId, name, isConstructor, isGenerator });
      ts.forEachChild(node.body, visit);
      fnStack.pop();
      return;
    }

    const curFn = fnStack[fnStack.length - 1]!;

    // Return statements (Tier-2/3 return recorder + Tier-2 pure-value override)
    if (ts.isReturnStatement(node) && !curFn.isConstructor && !curFn.isGenerator) {
      const retLine = lineOf(node.getStart(sf));
      if (node.expression) {
        const eStart = node.expression.getStart(sf);
        const eEnd = node.expression.getEnd();
        addWrap(
          eStart,
          eEnd,
          `(globalThis.__jeito_ret?globalThis.__jeito_ret(${JSON.stringify(curFn.fnId)},${JSON.stringify(curFn.name)},${JSON.stringify(normFile)},${retLine},(`,
          `)):undefined)`,
        );
      } else {
        const retStart = node.getStart(sf);
        addWrap(
          retStart,
          retStart,
          `globalThis.__jeito_ret&&globalThis.__jeito_ret(${JSON.stringify(curFn.fnId)},${JSON.stringify(curFn.name)},${JSON.stringify(normFile)},${retLine},undefined);`,
          "",
        );
      }
    }

    // Tier-1 Branch predicate wrapping: `if (cond)`
    if (ts.isIfStatement(node)) {
      const exprStart = node.expression.getStart(sf);
      const exprEnd = node.expression.getEnd();
      const brLine = lineOf(exprStart);
      const branchId = `${normFile}:${brLine}`;
      const exprText = node.expression.getText(sf).replace(/\s+/g, " ").slice(0, 120);
      branches.push({
        branchId,
        file: normFile,
        line: brLine,
        expr: exprText,
        enclosingFnId: curFn.fnId,
        enclosingFnName: curFn.name,
        hasEarlyExit: statementHasEarlyExit(node.thenStatement),
        thenStartLine: lineOf(node.thenStatement.getStart(sf)),
        thenEndLine: lineOf(node.thenStatement.getEnd()),
        ...(node.elseStatement
          ? {
              elseStartLine: lineOf(node.elseStatement.getStart(sf)),
              elseEndLine: lineOf(node.elseStatement.getEnd()),
            }
          : {}),
      });
      addWrap(
        exprStart,
        exprEnd,
        `(globalThis.__jeito_br?globalThis.__jeito_br(${JSON.stringify(branchId)},${JSON.stringify(normFile)},${brLine},(`,
        `),${JSON.stringify(exprText)}):false)`,
      );
    }

    // Tier-1 Branch predicate wrapping: `cond ? a : b`
    if (ts.isConditionalExpression(node)) {
      const exprStart = node.condition.getStart(sf);
      const exprEnd = node.condition.getEnd();
      const brLine = lineOf(exprStart);
      const branchId = `${normFile}:${brLine}`;
      const exprText = node.condition.getText(sf).replace(/\s+/g, " ").slice(0, 120);
      branches.push({
        branchId,
        file: normFile,
        line: brLine,
        expr: exprText,
        enclosingFnId: curFn.fnId,
        enclosingFnName: curFn.name,
        hasEarlyExit: false,
        thenStartLine: lineOf(node.whenTrue.getStart(sf)),
        thenEndLine: lineOf(node.whenTrue.getEnd()),
        elseStartLine: lineOf(node.whenFalse.getStart(sf)),
        elseEndLine: lineOf(node.whenFalse.getEnd()),
      });
      addWrap(
        exprStart,
        exprEnd,
        `(globalThis.__jeito_br?globalThis.__jeito_br(${JSON.stringify(branchId)},${JSON.stringify(normFile)},${brLine},(`,
        `),${JSON.stringify(exprText)}):false)`,
      );
    }

    // Static string/template literal refs (for locating file paths like "me/writing/answers-guide.md")
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.text.length >= 2 && node.text.length <= 256) {
        stringRefs.push({
          text: node.text,
          file: normFile,
          line: lineOf(node.getStart(sf)),
          enclosingFnId: curFn.fnId,
          enclosingFnName: curFn.name,
        });
      }
    } else if (ts.isTemplateExpression(node)) {
      const rawText = node.getText(sf).slice(1, -1);
      if (rawText.length >= 2 && rawText.length <= 256) {
        stringRefs.push({
          text: rawText,
          file: normFile,
          line: lineOf(node.getStart(sf)),
          enclosingFnId: curFn.fnId,
          enclosingFnName: curFn.name,
        });
      }
    }

    // Static call sites (for locating gated function calls like `extractVerificationCode(...)`)
    if (ts.isCallExpression(node)) {
      let calleeName = "";
      if (ts.isIdentifier(node.expression)) calleeName = node.expression.text;
      else if (ts.isPropertyAccessExpression(node.expression)) calleeName = node.expression.name.text;
      if (calleeName) {
        callSites.push({
          calleeName,
          file: normFile,
          line: lineOf(node.getStart(sf)),
          enclosingFnId: curFn.fnId,
          enclosingFnName: curFn.name,
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  let instrumented = applyNestedWraps(source, wraps);

  if (ext === ".tsx" || ext === ".jsx") {
    instrumented = transpileTsxSource(instrumented, absPath);
  } else if (ext === ".ts" || ext === ".mts") {
    const res = ts.transpileModule(instrumented, {
      fileName: absPath,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        sourceMap: false,
        inlineSourceMap: false,
      },
      reportDiagnostics: false,
    });
    instrumented = res.outputText;
  }

  return {
    relFile: normFile,
    absPath,
    code: instrumented,
    format,
    functions,
    branches,
    stringRefs,
    callSites,
  };
}

// ---------------------------------------------------------------------------
// Preload Hooks (Node 24 registerHooks + fs read hooks; Python sitecustomize)
// ---------------------------------------------------------------------------

function writeNodeWhylineHook(
  tempDir: string,
  tag: string,
  cwdReal: string,
  instrumentedFiles: InstrumentedWhylineFile[],
): string {
  const hookDir = join(tempDir, "__hooks");
  mkdirSync(hookDir, { recursive: true });
  const manifest: Record<string, { codePath: string; format: "module" | "commonjs" }> = {};
  let idx = 0;
  for (const file of instrumentedFiles) {
    const ext = file.format === "commonjs" ? ".cjs" : ".mjs";
    const codePath = join(hookDir, `wl-${tag}-${idx++}${ext}`);
    writeFileSync(codePath, file.code, { encoding: "utf8", mode: 0o600 });
    const real = canonicalDir(file.absPath);
    manifest[real] = { codePath, format: file.format };
  }
  const manifestPath = join(hookDir, `wl-manifest-${tag}.json`);
  writeFileSync(manifestPath, JSON.stringify(manifest), { encoding: "utf8", mode: 0o600 });

  const hookPath = join(hookDir, `wl-hook-${tag}.mjs`);
  const hookSource = [
    `import * as nodeModule from "node:module";`,
    `import * as fsMod from "node:fs";`,
    `import * as fspMod from "node:fs/promises";`,
    `import { fileURLToPath } from "node:url";`,
    `import { isAbsolute, relative, resolve, sep } from "node:path";`,
    `const CWD_REAL = ${JSON.stringify(cwdReal)};`,
    `const HOOK_DIR = ${JSON.stringify(canonicalDir(hookDir))};`,
    `const MANIFEST_PATH = ${JSON.stringify(manifestPath)};`,
    `const fsDefault = fsMod.default || fsMod;`,
    `const fspDefault = fspMod.default || fspMod;`,
    `const origReadFileSync = fsDefault.readFileSync.bind(fsDefault);`,
    `const origReadFile = fsDefault.readFile.bind(fsDefault);`,
    `const origFspReadFile = fspDefault.readFile.bind(fspDefault);`,
    `const origAppendFileSync = fsDefault.appendFileSync.bind(fsDefault);`,
    `const origRealpathSync = fsDefault.realpathSync.bind(fsDefault);`,
    `const MANIFEST = JSON.parse(origReadFileSync(MANIFEST_PATH, "utf8"));`,
    `const TRACE_FILE = process.env.JEITO_WHYLINE_TRACE || "";`,
    `const MAX_EVENTS = 8000;`,
    `const events = [];`,
    `const callStack = ["<module>"];`,
    `const branchHits = new Map();`,
    `const retHits = new Map();`,
    `function parseFlipRules(raw) {`,
    `  const rules = [];`,
    `  if (!raw) return rules;`,
    `  for (const part of String(raw).split(",")) {`,
    `    const trimmed = part.trim();`,
    `    if (!trimmed) continue;`,
    `    const eq = trimmed.lastIndexOf("=");`,
    `    if (eq <= 0) continue;`,
    `    const lhs = trimmed.slice(0, eq).trim();`,
    `    const rhs = trimmed.slice(eq + 1).trim();`,
    `    const val = rhs === "true" || rhs === "1";`,
    `    const hash = lhs.lastIndexOf("#");`,
    `    if (hash > 0) {`,
    `      rules.push({ branchId: lhs.slice(0, hash), hitIndex: Number(lhs.slice(hash + 1)), value: val });`,
    `    } else {`,
    `      rules.push({ branchId: lhs, hitIndex: null, value: val });`,
    `    }`,
    `  }`,
    `  return rules;`,
    `}`,
    `function parseRetOverrides(raw) {`,
    `  if (!raw) return [];`,
    `  try {`,
    `    const parsed = JSON.parse(raw);`,
    `    return Array.isArray(parsed) ? parsed : [parsed];`,
    `  } catch { return []; }`,
    `}`,
    `const FLIP_RULES = parseFlipRules(process.env.JEITO_FLIP_BRANCH);`,
    `const RET_OVERRIDES = parseRetOverrides(process.env.JEITO_OVERRIDE_RET);`,
    `function isSafe(v, d = 0, seen = new WeakSet()) {`,
    `  if (v === null || v === undefined || typeof v === "boolean" || typeof v === "string" || typeof v === "number" || typeof v === "bigint") return true;`,
    `  if (typeof v !== "object") return false;`,
    `  if (d >= 5 || seen.has(v)) return false;`,
    `  seen.add(v);`,
    `  if (Array.isArray(v)) {`,
    `    if (Object.getPrototypeOf(v) !== Array.prototype || v.length > 64) return false;`,
    `    for (let i = 0; i < v.length; i++) if (!isSafe(v[i], d + 1, seen)) return false;`,
    `    return true;`,
    `  }`,
    `  const p = Object.getPrototypeOf(v);`,
    `  if (p !== Object.prototype && p !== null) return false;`,
    `  if (Object.getOwnPropertySymbols(v).length > 0) return false;`,
    `  const ks = Object.keys(v);`,
    `  if (ks.length > 48) return false;`,
    `  for (const k of ks) if (!isSafe(v[k], d + 1, seen)) return false;`,
    `  return true;`,
    `}`,
    `function serSafe(v, d = 0) {`,
    `  if (v === null || v === undefined || typeof v === "boolean") return v;`,
    `  if (typeof v === "number") return Object.is(v, -0) ? "-0" : (Number.isFinite(v) ? v : String(v));`,
    `  if (typeof v === "bigint") return v.toString() + "n";`,
    `  if (typeof v === "string") return v.length > 256 ? v.slice(0, 256) + "..." : v;`,
    `  if (d >= 4) return Array.isArray(v) ? "[Array]" : "[Object]";`,
    `  if (Array.isArray(v)) return v.slice(0, 16).map((x) => serSafe(x, d + 1));`,
    `  const o = {}; let n = 0;`,
    `  for (const k of Object.keys(v)) { if (n++ >= 16) break; o[k] = serSafe(v[k], d + 1); }`,
    `  return o;`,
    `}`,
    `function describeOpaque(v) {`,
    `  if (typeof v === "function") return { __opaque: true, tier: 3, ctor: "Function(" + (v.name || "anonymous") + ")" };`,
    `  if (!v || typeof v !== "object") return { __opaque: true, tier: 3, ctor: typeof v };`,
    `  let ctor = "Object";`,
    `  try { if (v.constructor && v.constructor.name) ctor = v.constructor.name; } catch {}`,
    `  let size;`,
    `  try { if (typeof v.size === "number") size = v.size; else if (typeof v.length === "number") size = v.length; } catch {}`,
    `  const scalarKeys = {}; let kc = 0;`,
    `  try { for (const k of Object.keys(v)) { if (kc >= 8) break; const x = v[k]; if (x === null || typeof x === "boolean" || typeof x === "number" || typeof x === "string") { scalarKeys[k] = typeof x === "string" ? x.slice(0, 64) : x; kc++; } } } catch {}`,
    `  return { __opaque: true, tier: 3, ctor, ...(size !== undefined ? { size } : {}), ...(kc > 0 ? { scalarKeys } : {}) };`,
    `}`,
    `globalThis.__jeito_enter = (fnId, fnName, file, line) => {`,
    `  const callerFn = callStack[callStack.length - 1] || "<module>";`,
    `  callStack.push(fnName);`,
    `  if (events.length < MAX_EVENTS) events.push({ kind: "fn_enter", fnId, fnName, file, line, callerFn });`,
    `};`,
    `globalThis.__jeito_exit = () => { if (callStack.length > 1) callStack.pop(); };`,
    `globalThis.__jeito_line = (id, file, line) => {`,
    `  if (events.length < MAX_EVENTS) events.push({ kind: "line_hit", id, file, line, fn: callStack[callStack.length - 1] || "<module>" });`,
    `};`,
    `globalThis.__jeito_br = (branchId, file, line, cond, expr) => {`,
    `  const hitIndex = branchHits.get(branchId) || 0;`,
    `  branchHits.set(branchId, hitIndex + 1);`,
    `  const origTaken = Boolean(cond);`,
    `  let taken = origTaken;`,
    `  for (const r of FLIP_RULES) {`,
    `    if (r.branchId === branchId && (r.hitIndex === null || r.hitIndex === hitIndex)) { taken = r.value; break; }`,
    `  }`,
    `  if (events.length < MAX_EVENTS && hitIndex < 64) {`,
    `    events.push({ kind: "branch", id: branchId, file, line, hitIndex, expr, taken, origTaken, flipped: taken !== origTaken, fn: callStack[callStack.length - 1] || "<module>" });`,
    `  }`,
    `  return taken;`,
    `};`,
    `globalThis.__jeito_ret = (fnId, fnName, file, line, val) => {`,
    `  const hitIndex = retHits.get(fnId) || 0;`,
    `  retHits.set(fnId, hitIndex + 1);`,
    `  const callerFn = callStack.length >= 2 ? callStack[callStack.length - 2] : "<module>";`,
    `  const safe = isSafe(val);`,
    `  if (events.length < MAX_EVENTS && hitIndex < 64) {`,
    `    if (safe) {`,
    `      events.push({ kind: "fn_ret", fnId, fnName, file, line, hitIndex, tier: 2, transplantSafe: true, value: serSafe(val), callerFn });`,
    `    } else {`,
    `      events.push({ kind: "fn_ret", fnId, fnName, file, line, hitIndex, tier: 3, transplantSafe: false, shape: describeOpaque(val), callerFn });`,
    `    }`,
    `  }`,
    `  if (safe && RET_OVERRIDES.length > 0) {`,
    `    for (const ov of RET_OVERRIDES) {`,
    `      if (ov && (ov.fnId === fnId || ov.fnName === fnName) && (ov.hitIndex === null || ov.hitIndex === undefined || ov.hitIndex === hitIndex)) {`,
    `        if (isSafe(ov.value)) return ov.value;`,
    `      }`,
    `    }`,
    `  }`,
    `  return val;`,
    `};`,
    `function toNormPath(raw) {`,
    `  try {`,
    `    if (raw instanceof URL) return fileURLToPath(raw);`,
    `    if (Buffer.isBuffer(raw)) return raw.toString("utf8");`,
    `    if (typeof raw === "string") return raw;`,
    `  } catch {}`,
    `  return null;`,
    `}`,
    `function recordFileRead(rawPath, result) {`,
    `  const pStr = toNormPath(rawPath);`,
    `  if (!pStr) return;`,
    `  const abs = isAbsolute(pStr) ? resolve(pStr) : resolve(process.cwd(), pStr);`,
    `  let real = abs;`,
    `  try { real = origRealpathSync(abs); } catch {}`,
    `  if (real === HOOK_DIR || real.startsWith(HOOK_DIR + sep) || (TRACE_FILE && real === TRACE_FILE)) return;`,
    `  const rel = real.startsWith(CWD_REAL + sep) ? relative(CWD_REAL, real).split(sep).join("/") : pStr.split(sep).join("/");`,
    `  let preview;`,
    `  try {`,
    `    if (typeof result === "string") preview = result.slice(0, 160);`,
    `    else if (Buffer.isBuffer(result)) preview = result.subarray(0, 160).toString("utf8");`,
    `  } catch {}`,
    `  if (events.length < MAX_EVENTS) {`,
    `    events.push({ kind: "file_read", path: pStr.split(sep).join("/"), relPath: rel, fn: callStack[callStack.length - 1] || "<module>", ...(preview !== undefined ? { preview } : {}) });`,
    `  }`,
    `}`,
    `fsDefault.readFileSync = function(p, ...rest) {`,
    `  const res = origReadFileSync(p, ...rest);`,
    `  recordFileRead(p, res);`,
    `  return res;`,
    `};`,
    `fsDefault.readFile = function(p, ...rest) {`,
    `  const cb = rest[rest.length - 1];`,
    `  if (typeof cb === "function") {`,
    `    const wrapped = function(err, data) { if (!err) recordFileRead(p, data); return cb.apply(this, arguments); };`,
    `    return origReadFile(p, ...rest.slice(0, -1), wrapped);`,
    `  }`,
    `  return origReadFile(p, ...rest);`,
    `};`,
    `fspDefault.readFile = async function(p, ...rest) {`,
    `  const res = await origFspReadFile(p, ...rest);`,
    `  recordFileRead(p, res);`,
    `  return res;`,
    `};`,
    `if (typeof nodeModule.syncBuiltinESMExports === "function") {`,
    `  try { nodeModule.syncBuiltinESMExports(); } catch {}`,
    `}`,
    `if (typeof nodeModule.registerHooks === "function") {`,
    `  nodeModule.registerHooks({`,
    `    load(url, context, nextLoad) {`,
    `      if (url && url.startsWith("file:")) {`,
    `        try {`,
    `          const cleanPath = fileURLToPath(url.split(/[?#]/)[0]);`,
    `          let real = cleanPath;`,
    `          try { real = origRealpathSync(cleanPath); } catch {}`,
    `          const entry = MANIFEST[real];`,
    `          if (entry) {`,
    `            return { format: entry.format, source: origReadFileSync(entry.codePath, "utf8"), shortCircuit: true };`,
    `          }`,
    `        } catch {}`,
    `      }`,
    `      return nextLoad(url, context);`,
    `    },`,
    `  });`,
    `}`,
    `let flushed = false;`,
    `function flushTrace() {`,
    `  if (flushed || !TRACE_FILE) return;`,
    `  flushed = true;`,
    `  try { origAppendFileSync(TRACE_FILE, JSON.stringify({ pid: process.pid, events }) + "\\n", "utf8"); } catch {}`,
    `}`,
    `process.on("exit", flushTrace);`,
  ].join("\n");

  writeFileSync(hookPath, hookSource, { encoding: "utf8", mode: 0o600 });
  return hookPath;
}

function writePythonWhylineSiteCustomize(tempDir: string, cwdReal: string): string {
  const pyDir = join(tempDir, "pyhook");
  mkdirSync(pyDir, { recursive: true });
  const scPath = join(pyDir, "sitecustomize.py");
  const script = [
    "import atexit, builtins, json, os, pathlib, sys",
    `CWD_REAL = os.path.realpath(${JSON.stringify(cwdReal)})`,
    `TEMP_DIR = os.path.realpath(${JSON.stringify(canonicalDir(tempDir))})`,
    "TRACE_FILE = os.environ.get('JEITO_WHYLINE_TRACE', '')",
    "EVENTS = []",
    "MAX_EVENTS = 8000",
    "CALL_STACK = ['<module>']",
    "_orig_open = builtins.open",
    "def _norm_rel(p):",
    "    try:",
    "        rp = os.path.realpath(os.fspath(p))",
    "        if rp == TEMP_DIR or rp.startswith(TEMP_DIR + os.sep):",
    "            return None",
    "        if rp.startswith(CWD_REAL + os.sep):",
    "            return os.path.relpath(rp, CWD_REAL).replace(os.sep, '/')",
    "        return str(p).replace(os.sep, '/')",
    "    except Exception:",
    "        return None",
    "def _wrapped_open(file, mode='r', *args, **kwargs):",
    "    f = _orig_open(file, mode, *args, **kwargs)",
    "    if 'r' in str(mode) or mode == '':",
    "        rel = _norm_rel(file)",
    "        if rel is not None and len(EVENTS) < MAX_EVENTS:",
    "            EVENTS.append({'kind': 'file_read', 'path': str(file).replace(os.sep, '/'), 'relPath': rel, 'fn': CALL_STACK[-1]})",
    "    return f",
    "builtins.open = _wrapped_open",
    "def _ser(v):",
    "    if v is None or isinstance(v, (bool, int, float)):",
    "        return v",
    "    if isinstance(v, str):",
    "        return v[:256]",
    "    if isinstance(v, (list, tuple)):",
    "        return [_ser(x) for x in v[:16]]",
    "    if isinstance(v, dict):",
    "        return {str(k): _ser(val) for k, val in list(v.items())[:16]}",
    "    return repr(v)[:160]",
    "def _tracer(frame, event, arg):",
    "    fn_file = frame.f_code.co_filename",
    "    if not fn_file:",
    "        return None",
    "    try:",
    "        rp = os.path.realpath(fn_file)",
    "    except Exception:",
    "        return None",
    "    if not (rp == CWD_REAL or rp.startswith(CWD_REAL + os.sep)):",
    "        return None",
    "    if 'site-packages' in rp or '.venv' in rp:",
    "        return None",
    "    rel = os.path.relpath(rp, CWD_REAL).replace(os.sep, '/')",
    "    fn_name = frame.f_code.co_name",
    "    if event == 'call':",
    "        caller = CALL_STACK[-1] if CALL_STACK else '<module>'",
    "        CALL_STACK.append(fn_name)",
    "        if len(EVENTS) < MAX_EVENTS:",
    "            EVENTS.append({'kind': 'fn_enter', 'fnId': f'{rel}:{frame.f_code.co_firstlineno}:{fn_name}', 'fnName': fn_name, 'file': rel, 'line': frame.f_code.co_firstlineno, 'callerFn': caller})",
    "        return _tracer",
    "    if event == 'line':",
    "        if len(EVENTS) < MAX_EVENTS:",
    "            EVENTS.append({'kind': 'line_hit', 'id': f'{rel}:{frame.f_lineno}', 'file': rel, 'line': frame.f_lineno, 'fn': fn_name})",
    "        return _tracer",
    "    if event == 'return':",
    "        caller = CALL_STACK[-2] if len(CALL_STACK) >= 2 else '<module>'",
    "        if len(EVENTS) < MAX_EVENTS:",
    "            EVENTS.append({'kind': 'fn_ret', 'fnId': f'{rel}:{frame.f_code.co_firstlineno}:{fn_name}', 'fnName': fn_name, 'file': rel, 'line': frame.f_lineno, 'hitIndex': 0, 'tier': 2, 'transplantSafe': True, 'value': _ser(arg), 'callerFn': caller})",
    "        if len(CALL_STACK) > 1:",
    "            CALL_STACK.pop()",
    "    return _tracer",
    "sys.settrace(_tracer)",
    "def _flush():",
    "    sys.settrace(None)",
    "    if not TRACE_FILE:",
    "        return",
    "    try:",
    "        with _orig_open(TRACE_FILE, 'a', encoding='utf-8') as fh:",
    "            fh.write(json.dumps({'pid': os.getpid(), 'events': EVENTS}) + '\\n')",
    "    except Exception:",
    "        pass",
    "atexit.register(_flush)",
  ].join("\n");
  writeFileSync(scPath, script, { encoding: "utf8", mode: 0o600 });
  return pyDir;
}

// ---------------------------------------------------------------------------
// Subprocess Runner & Trace Loader
// ---------------------------------------------------------------------------

interface InstrumentedRunResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  events: WhylineTraceEvent[];
  spawnError?: string;
}

function loadTraceEvents(traceFile: string): WhylineTraceEvent[] {
  if (!existsSync(traceFile)) return [];
  const all: WhylineTraceEvent[] = [];
  try {
    const raw = readFileSync(traceFile, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && Array.isArray(parsed.events)) {
          for (const ev of parsed.events) all.push(ev);
        }
      } catch {}
    }
  } catch {}
  return all;
}

async function runInstrumentedCommand(opts: {
  cmd: string;
  cwd: string;
  traceFile: string;
  hookPath?: string;
  pyHookDir?: string;
  flipBranch?: string;
  overrideRet?: string;
  timeoutMs: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<InstrumentedRunResult> {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(opts.env ?? {}),
    JEITO_WHYLINE_TRACE: opts.traceFile,
  };

  if (opts.hookPath) {
    const hookUrl = pathToFileURL(opts.hookPath).href;
    const existing = String(childEnv.NODE_OPTIONS ?? "").trim();
    const flag = `--import=${hookUrl}`;
    childEnv.NODE_OPTIONS = existing ? `${existing} ${flag}` : flag;
  }
  if (opts.pyHookDir) {
    const sepChar = process.platform === "win32" ? ";" : ":";
    const existingPy = String(childEnv.PYTHONPATH ?? "").trim();
    childEnv.PYTHONPATH = existingPy ? `${opts.pyHookDir}${sepChar}${existingPy}` : opts.pyHookDir;
  }
  if (opts.flipBranch) {
    childEnv.JEITO_FLIP_BRANCH = opts.flipBranch;
  } else {
    delete childEnv.JEITO_FLIP_BRANCH;
  }
  if (opts.overrideRet) {
    childEnv.JEITO_OVERRIDE_RET = opts.overrideRet;
  } else {
    delete childEnv.JEITO_OVERRIDE_RET;
  }

  const command = process.platform === "win32" ? (process.env.COMSPEC || "cmd.exe") : "/bin/sh";
  const spawnArgs = process.platform === "win32" ? ["/d", "/s", "/c", opts.cmd] : ["-c", opts.cmd];

  const proc = await new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError?: string }>((resolveRun) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const maxBuf = 256 * 1024;
    let child: ReturnType<typeof spawn>;

    try {
      child = spawn(command, spawnArgs, {
        cwd: opts.cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolveRun({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };

    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolveRun({ exitCode: code, stdout, stderr, timedOut, ...(spawnError ? { spawnError } : {}) });
    };

    const onAbort = () => { timedOut = true; killTree(); finish(null, "whyline aborted"); };
    if (opts.signal?.aborted) { onAbort(); return; }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      finish(null, `whyline command timed out after ${opts.timeoutMs}ms`);
    }, opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length >= maxBuf) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdout += stdout.length + s.length > maxBuf ? s.slice(0, maxBuf - stdout.length) : s;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= maxBuf) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderr += stderr.length + s.length > maxBuf ? s.slice(0, maxBuf - stderr.length) : s;
    });

    child.once("error", (err) => finish(null, err.message));
    child.once("close", (code) => finish(code));
  });

  const events = loadTraceEvents(opts.traceFile);
  return {
    exitCode: proc.exitCode,
    timedOut: proc.timedOut,
    stdout: redactSecretsText(stripAnsiSgr(proc.stdout)),
    stderr: redactSecretsText(stripAnsiSgr(proc.stderr)),
    events,
    ...(proc.spawnError ? { spawnError: redactSecretsText(proc.spawnError) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Mode A — whyDidnt (Ko & Myers Exhaustive 3-Class Classifier)
// ---------------------------------------------------------------------------

type DidntTargetKind =
  | { kind: "fileLine"; file: string; line: number }
  | { kind: "fileSymbol"; file: string; symbol: string }
  | { kind: "filePath"; path: string; base: string }
  | { kind: "symbol"; symbol: string };

function classifyDidntTarget(raw: string): DidntTargetKind {
  const trimmed = raw.trim();
  const symMatch = parseTargetSpec(trimmed);
  if (symMatch.file && symMatch.symbol) {
    return { kind: "fileSymbol", file: normalizeSlash(symMatch.file), symbol: symMatch.symbol };
  }
  const lineMatch = trimmed.match(/^(.+):(\d+)$/);
  if (lineMatch) {
    return { kind: "fileLine", file: normalizeSlash(lineMatch[1]!.trim()), line: Number(lineMatch[2]) };
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || /\.[A-Za-z0-9]{1,8}$/.test(trimmed)) {
    const norm = normalizeSlash(trimmed);
    return { kind: "filePath", path: norm, base: basename(norm) };
  }
  return { kind: "symbol", symbol: trimmed };
}

function matchesFilePath(candidate: string, targetPath: string, targetBase: string): boolean {
  const norm = normalizeSlash(candidate);
  if (norm === targetPath || norm.endsWith(`/${targetPath}`)) return true;
  if (targetPath === targetBase && basename(norm) === targetBase) return true;
  return false;
}

function matchesSymbolName(fnName: string, targetSym: string): boolean {
  return fnName === targetSym || fnName.endsWith(`.${targetSym}`);
}

function checkTargetExecutedInTrace(
  target: DidntTargetKind,
  events: WhylineTraceEvent[],
): {
  hit: boolean;
  called: number;
  readCount: number;
  returns: unknown[];
  callerFn?: string;
  downstream?: string;
  preview?: string;
} {
  if (target.kind === "filePath") {
    const reads = events.filter(
      (e): e is WhylineFileReadEvent => e.kind === "file_read" && (
        matchesFilePath(e.relPath, target.path, target.base)
        || matchesFilePath(e.path, target.path, target.base)
      ),
    );
    if (reads.length === 0) return { hit: false, called: 0, readCount: 0, returns: [] };
    const last = reads[reads.length - 1]!;
    return {
      hit: true,
      called: reads.length,
      readCount: reads.length,
      returns: reads.map((r) => redactSecretsText(r.preview ?? "")),
      callerFn: last.fn,
      preview: last.preview !== undefined ? redactSecretsText(last.preview) : undefined,
    };
  }

  if (target.kind === "fileLine") {
    const hits = events.filter((e) => {
      if (e.kind === "line_hit" && matchesFilePath(e.file, target.file, basename(target.file)) && e.line === target.line) return true;
      if (e.kind === "branch" && matchesFilePath(e.file, target.file, basename(target.file)) && e.line === target.line) return true;
      if (e.kind === "fn_enter" && matchesFilePath(e.file, target.file, basename(target.file)) && e.line === target.line) return true;
      return false;
    });
    if (hits.length === 0) return { hit: false, called: 0, readCount: 0, returns: [] };
    const last = hits[hits.length - 1]!;
    const callerFn = last.kind === "fn_enter" ? last.callerFn : (last as WhylineBranchEvent | WhylineLineHitEvent).fn;
    return { hit: true, called: hits.length, readCount: 0, returns: [], callerFn };
  }

  const targetSym = target.kind === "fileSymbol" ? target.symbol : target.symbol;
  const targetFile = target.kind === "fileSymbol" ? target.file : undefined;
  const enters = events.filter((e): e is WhylineEnterEvent =>
    e.kind === "fn_enter"
    && matchesSymbolName(e.fnName, targetSym)
    && (!targetFile || matchesFilePath(e.file, targetFile, basename(targetFile))),
  );
  const rets = events.filter((e): e is WhylineReturnEvent =>
    e.kind === "fn_ret"
    && matchesSymbolName(e.fnName, targetSym)
    && (!targetFile || matchesFilePath(e.file, targetFile, basename(targetFile))),
  );

  if (enters.length === 0 && rets.length === 0) {
    return { hit: false, called: 0, readCount: 0, returns: [] };
  }

  const returnValues = rets.map((r) =>
    r.tier === 2 ? redactSecretsValue(r.value) : redactSecretsValue(r.shape),
  );
  const callerFn = rets[0]?.callerFn ?? enters[0]?.callerFn ?? "<module>";

  // Trace downstream: did callerFn return something different (e.g. dropped/discarded the return value)?
  let downstream: string | undefined;
  const lastRetIdx = rets.length > 0 ? events.indexOf(rets[rets.length - 1]!) : -1;
  if (lastRetIdx >= 0 && callerFn && callerFn !== "<module>") {
    const callerRet = events.slice(lastRetIdx + 1).find(
      (e): e is WhylineReturnEvent => e.kind === "fn_ret" && matchesSymbolName(e.fnName, callerFn),
    );
    if (callerRet) {
      const callerVal = callerRet.tier === 2 ? redactSecretsValue(callerRet.value) : redactSecretsValue(callerRet.shape);
      const lastTargetVal = returnValues[returnValues.length - 1];
      const targetStr = formatValueWithSignZero(lastTargetVal);
      const callerStr = formatValueWithSignZero(callerVal);
      if (callerVal === null || callerVal === undefined || !callerStr.includes(typeof lastTargetVal === "string" ? lastTargetVal : targetStr)) {
        downstream = `caller ${callerFn} (${callerRet.file}:${callerRet.line}) subsequently returned ${callerStr} (did not propagate ${targetStr})`;
      } else {
        downstream = `caller ${callerFn} (${callerRet.file}:${callerRet.line}) returned ${callerStr}`;
      }
    }
  }

  return {
    hit: true,
    called: Math.max(enters.length, rets.length),
    readCount: 0,
    returns: returnValues,
    callerFn,
    downstream,
  };
}

interface StaticTargetSite {
  file: string;
  line: number;
  enclosingFnId: string;
  enclosingFnName: string;
  branchesInEnclosing: StaticBranchMeta[];
}

function findStaticTargetSitesJs(
  target: DidntTargetKind,
  instrumented: InstrumentedWhylineFile[],
): StaticTargetSite[] {
  const sites: StaticTargetSite[] = [];
  for (const f of instrumented) {
    if (target.kind === "filePath") {
      for (const sr of f.stringRefs) {
        if (sr.text === target.path || sr.text.endsWith(`/${target.path}`) || (target.base.length >= 4 && sr.text.includes(target.base))) {
          sites.push({
            file: f.relFile,
            line: sr.line,
            enclosingFnId: sr.enclosingFnId,
            enclosingFnName: sr.enclosingFnName,
            branchesInEnclosing: f.branches.filter((b) => b.enclosingFnId === sr.enclosingFnId),
          });
        }
      }
    } else if (target.kind === "fileLine") {
      if (matchesFilePath(f.relFile, target.file, basename(target.file))) {
        const enclosing = f.functions.find((fn) => fn.startLine <= target.line && target.line <= fn.endLine);
        const fnId = enclosing?.fnId ?? `${f.relFile}:1:<module>`;
        const fnName = enclosing?.name ?? "<module>";
        sites.push({
          file: f.relFile,
          line: target.line,
          enclosingFnId: fnId,
          enclosingFnName: fnName,
          branchesInEnclosing: f.branches.filter((b) => b.enclosingFnId === fnId),
        });
      }
    } else {
      const sym = target.symbol;
      const targetFile = target.kind === "fileSymbol" ? target.file : undefined;
      // First check call sites calling `sym` inside caller functions!
      for (const cs of f.callSites) {
        if (cs.calleeName === sym) {
          sites.push({
            file: f.relFile,
            line: cs.line,
            enclosingFnId: cs.enclosingFnId,
            enclosingFnName: cs.enclosingFnName,
            branchesInEnclosing: f.branches.filter((b) => b.enclosingFnId === cs.enclosingFnId),
          });
        }
      }
      // Also record declaration itself (for UNWIRED reporting)
      if (!targetFile || matchesFilePath(f.relFile, targetFile, basename(targetFile))) {
        for (const fn of f.functions) {
          if (matchesSymbolName(fn.name, sym)) {
            sites.push({
              file: f.relFile,
              line: fn.startLine,
              enclosingFnId: fn.fnId,
              enclosingFnName: fn.name,
              branchesInEnclosing: f.branches.filter((b) => b.enclosingFnId === fn.fnId),
            });
          }
        }
      }
    }
  }
  return sites;
}

function findStaticPythonGate(
  cwdReal: string,
  target: DidntTargetKind,
  events: WhylineTraceEvent[],
): {
  classification: WhyDidntClassification;
  enclosingFn?: string;
  targetLocation?: { file: string; line: number };
  gate?: { file: string; line: number; expr: string; taken: boolean; enclosingFn: string };
} {
  const pyFiles = walkWorkspaceFiles(cwdReal, 100, new Set([".py"]));
  const enteredFns = new Set(
    events.filter((e): e is WhylineEnterEvent => e.kind === "fn_enter").map((e) => `${e.file}:${e.fnName}`),
  );
  const hitLines = new Set(
    events.filter((e): e is WhylineLineHitEvent => e.kind === "line_hit").map((e) => `${e.file}:${e.line}`),
  );

  for (const abs of pyFiles) {
    const rel = normalizeSlash(relative(cwdReal, abs));
    const lines = readFileSync(abs, "utf8").split(/\r?\n/);
    let targetLine = -1;
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!;
      if (target.kind === "filePath" && (text.includes(target.path) || (target.base.length >= 4 && text.includes(target.base)))) {
        targetLine = i + 1;
        break;
      }
      if (target.kind === "fileLine" && matchesFilePath(rel, target.file, basename(target.file))) {
        targetLine = target.line;
        break;
      }
      if ((target.kind === "symbol" || target.kind === "fileSymbol") && new RegExp(`\\b${target.symbol}\\s*\\(`).test(text)) {
        if (!/^\s*def\s+/.test(text)) {
          targetLine = i + 1;
          break;
        }
      }
    }
    if (targetLine <= 0) continue;

    // Scan upward to find enclosing `def`
    let defLine = 1;
    let fnName = "<module>";
    for (let i = targetLine - 1; i >= 0; i--) {
      const m = lines[i]!.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (m) {
        defLine = i + 1;
        fnName = m[2]!;
        break;
      }
    }
    if (!enteredFns.has(`${rel}:${fnName}`)) {
      return { classification: "UNWIRED", enclosingFn: fnName, targetLocation: { file: rel, line: targetLine } };
    }
    // Find nearest executed `if ...:` line between defLine and targetLine
    for (let ln = targetLine - 1; ln > defLine; ln--) {
      const rawLine = lines[ln - 1] ?? "";
      const ifMatch = rawLine.match(/^\s*(?:el)?if\s+(.+?):\s*(?:#.*)?$/);
      if (ifMatch && hitLines.has(`${rel}:${ln}`)) {
        const nextLineHit = hitLines.has(`${rel}:${ln + 1}`);
        return {
          classification: "DOMINATING_GATE",
          enclosingFn: fnName,
          targetLocation: { file: rel, line: targetLine },
          gate: {
            file: rel,
            line: ln,
            expr: ifMatch[1]!.trim(),
            taken: nextLineHit,
            enclosingFn: fnName,
          },
        };
      }
    }
    return { classification: "UNWIRED", enclosingFn: fnName, targetLocation: { file: rel, line: targetLine } };
  }
  return { classification: "UNWIRED" };
}

async function runWhyDidntMode(
  didnt: string,
  cmd: string,
  cwdReal: string,
  timeoutMs: number,
  env?: Record<string, string>,
  signal?: AbortSignal,
): Promise<WhylineResult> {
  const started = performance.now();
  const target = classifyDidntTarget(didnt);
  if (target.kind === "filePath" && isSecretWorkspacePath(target.path)) {
    return {
      ok: false,
      mode: "whyDidnt",
      didnt,
      summary: `Refused secret/credential file: ${didnt}`,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: `Refused secret/credential file: ${didnt}`,
    };
  }

  const tempDir = mkdtempSync(join(tmpdir(), "jeito-whyline-didnt-"));
  try {
    const isPyCmd = PY_CMD_RE.test(cmd) || (target.kind === "fileLine" && target.file.endsWith(".py"));
    const scopedFiles = discoverScopedWorkspaceFiles(cwdReal, { cmd, didnt });
    const instrumented: InstrumentedWhylineFile[] = [];
    for (const abs of scopedFiles) {
      try {
        const rel = normalizeSlash(relative(cwdReal, abs));
        const src = readFileSync(abs, "utf8");
        const targetLine = target.kind === "fileLine" && matchesFilePath(rel, target.file, basename(target.file))
          ? target.line
          : undefined;
        instrumented.push(instrumentWhylineSource(src, rel, abs, { targetLine }));
      } catch {}
    }

    const hookPath = instrumented.length > 0 ? writeNodeWhylineHook(tempDir, "base", cwdReal, instrumented) : undefined;
    const pyHookDir = isPyCmd ? writePythonWhylineSiteCustomize(tempDir, cwdReal) : undefined;
    const baseTraceFile = join(tempDir, "trace-base.jsonl");

    const baseRun = await runInstrumentedCommand({
      cmd,
      cwd: cwdReal,
      traceFile: baseTraceFile,
      hookPath,
      pyHookDir,
      timeoutMs,
      env,
      signal,
    });

    if (baseRun.spawnError && baseRun.events.length === 0) {
      return {
        ok: false,
        mode: "whyDidnt",
        didnt,
        summary: baseRun.spawnError,
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: baseRun.spawnError,
      };
    }

    // Class 1: FALSE_PROPOSITION — target actually executed or was read!
    const execCheck = checkTargetExecutedInTrace(target, baseRun.events);
    if (execCheck.hit) {
      const lastRet = execCheck.returns.length > 0 ? execCheck.returns[execCheck.returns.length - 1] : undefined;
      const summaryParts = [
        `[FALSE_PROPOSITION] '${didnt}' DID execute`,
        target.kind === "filePath"
          ? `(read ${execCheck.readCount}x by ${execCheck.callerFn ?? "<module>"})`
          : `(called ${execCheck.called}x${lastRet !== undefined ? `, returned ${formatValueWithSignZero(lastRet)}` : ""})`,
      ];
      if (execCheck.downstream) summaryParts.push(`— ${execCheck.downstream}`);
      return {
        ok: true,
        mode: "whyDidnt",
        classification: "FALSE_PROPOSITION",
        didnt,
        called: execCheck.called,
        ...(target.kind === "filePath" ? { readCount: execCheck.readCount } : {}),
        ...(lastRet !== undefined ? { returned: lastRet } : {}),
        ...(execCheck.returns.length > 0 ? { returns: execCheck.returns } : {}),
        ...(execCheck.callerFn ? { callerFn: execCheck.callerFn } : {}),
        ...(execCheck.downstream ? { downstream: execCheck.downstream } : {}),
        summary: summaryParts.join(" "),
        durationMs: Number((performance.now() - started).toFixed(2)),
      };
    }

    // Python path for non-hit static gate detection
    if (isPyCmd) {
      const pyRes = findStaticPythonGate(cwdReal, target, baseRun.events);
      if (pyRes.classification === "DOMINATING_GATE" && pyRes.gate) {
        const g = pyRes.gate;
        const gateObj: DominatingGateProof = {
          file: g.file,
          line: g.line,
          expr: g.expr,
          taken: g.taken,
          flippedTo: !g.taken,
          enclosingFn: g.enclosingFn,
          verified: false,
          reached: false,
        };
        return {
          ok: true,
          mode: "whyDidnt",
          classification: "DOMINATING_GATE",
          didnt,
          dominatingGate: gateObj,
          enclosingFn: g.enclosingFn,
          ...(pyRes.targetLocation ? { targetLocation: pyRes.targetLocation } : {}),
          summary: `[DOMINATING_GATE] '${didnt}' skipped inside ${g.enclosingFn} after ${g.file}:${g.line} (if ${g.expr}: taken=${g.taken})`,
          durationMs: Number((performance.now() - started).toFixed(2)),
        };
      }
      return {
        ok: true,
        mode: "whyDidnt",
        classification: "UNWIRED",
        didnt,
        ...(pyRes.enclosingFn ? { enclosingFn: pyRes.enclosingFn } : {}),
        ...(pyRes.targetLocation ? { targetLocation: pyRes.targetLocation } : {}),
        summary: `[UNWIRED] '${didnt}' had 0 dynamic entries in enclosing function ${pyRes.enclosingFn ?? "<unknown>"}`,
        durationMs: Number((performance.now() - started).toFixed(2)),
      };
    }

    // Class 2 vs Class 3 (JS/TS): locate static target sites & check if enclosing function was entered
    const staticSites = findStaticTargetSitesJs(target, instrumented);
    const enteredFnIds = new Set(
      baseRun.events.filter((e): e is WhylineEnterEvent => e.kind === "fn_enter").map((e) => e.fnId),
    );
    const enteredFnNames = new Set(
      baseRun.events.filter((e): e is WhylineEnterEvent => e.kind === "fn_enter").map((e) => e.fnName),
    );

    const reachedSites = staticSites.filter(
      (s) => s.enclosingFnName === "<module>" || enteredFnIds.has(s.enclosingFnId) || enteredFnNames.has(s.enclosingFnName),
    );

    if (reachedSites.length === 0) {
      const firstSite = staticSites[0];
      return {
        ok: true,
        mode: "whyDidnt",
        classification: "UNWIRED",
        didnt,
        ...(firstSite ? { enclosingFn: firstSite.enclosingFnName, targetLocation: { file: firstSite.file, line: firstSite.line } } : {}),
        summary: firstSite
          ? `[UNWIRED] '${didnt}' at ${firstSite.file}:${firstSite.line} inside ${firstSite.enclosingFnName} had 0 dynamic entries`
          : `[UNWIRED] '${didnt}' had 0 dynamic executions and no reachable static reference`,
        durationMs: Number((performance.now() - started).toFixed(2)),
      };
    }

    // Collect candidate dominating branches inside reached enclosing functions
    interface GateCandidate {
      site: StaticTargetSite;
      ev: WhylineBranchEvent;
      meta?: StaticBranchMeta;
      score: number;
    }
    const candidates: GateCandidate[] = [];
    const seenGate = new Set<string>();
    const dynBranches = baseRun.events.filter((e): e is WhylineBranchEvent => e.kind === "branch");

    for (const site of reachedSites) {
      const metaByLine = new Map<number, StaticBranchMeta>();
      for (const m of site.branchesInEnclosing) metaByLine.set(m.line, m);

      for (const ev of dynBranches) {
        if (ev.file !== site.file) continue;
        if (site.enclosingFnName !== "<module>" && !matchesSymbolName(ev.fn, site.enclosingFnName)) continue;
        if (ev.line > site.line) continue;
        const gKey = `${ev.id}:${ev.taken}`;
        if (seenGate.has(gKey)) continue;
        seenGate.add(gKey);

        const meta = metaByLine.get(ev.line);
        let score = 0;
        if (meta) {
          // Direct AST enclosing branch whose untaken arm contains targetLine
          const inThen = site.line >= meta.thenStartLine && site.line <= meta.thenEndLine;
          const inElse = meta.elseStartLine !== undefined && meta.elseEndLine !== undefined
            && site.line >= meta.elseStartLine && site.line <= meta.elseEndLine;
          if ((inThen && !ev.taken) || (inElse && ev.taken)) {
            score += 100;
          }
          // Early return/throw guard executed BEFORE targetLine
          if (meta.hasEarlyExit && ev.taken && ev.line < site.line) {
            score += 90;
          }
        }
        // Prefer closest preceding branch
        score += Math.max(0, 50 - Math.min(50, site.line - ev.line));
        candidates.push({ site, ev, meta, score });
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    if (candidates.length === 0) {
      const s = reachedSites[0]!;
      return {
        ok: true,
        mode: "whyDidnt",
        classification: "UNWIRED",
        didnt,
        enclosingFn: s.enclosingFnName,
        targetLocation: { file: s.file, line: s.line },
        summary: `[UNWIRED] '${didnt}' at ${s.file}:${s.line} was never reached inside ${s.enclosingFnName} (no dominating branch found)`,
        durationMs: Number((performance.now() - started).toFixed(2)),
      };
    }

    // Verify top candidate gate(s) via 1-bit Tier-1 predicate flip in isolated CoW world!
    const flipWorld = join(tempDir, "flip-world");
    copyTreeCoW(cwdReal, flipWorld);
    const flipWorldReal = canonicalDir(flipWorld);
    const flipInstrumented: InstrumentedWhylineFile[] = [];
    for (const orig of instrumented) {
      const absInWorld = join(flipWorldReal, orig.relFile);
      if (existsSync(absInWorld)) {
        flipInstrumented.push({ ...orig, absPath: absInWorld });
      }
    }
    const flipHookPath = writeNodeWhylineHook(tempDir, "flip", flipWorldReal, flipInstrumented);

    const topCands = candidates.slice(0, 3);
    let chosen: { cand: GateCandidate; reached: boolean; flipExitCode: number | null } | null = null;

    for (let i = 0; i < topCands.length; i++) {
      const cand = topCands[i]!;
      const flippedTo = !cand.ev.taken;
      const flipTrace = join(tempDir, `trace-flip-${i}.jsonl`);
      const flipRun = await runInstrumentedCommand({
        cmd,
        cwd: flipWorldReal,
        traceFile: flipTrace,
        hookPath: flipHookPath,
        flipBranch: `${cand.ev.id}=${flippedTo}`,
        timeoutMs,
        env,
        signal,
      });
      const flipCheck = checkTargetExecutedInTrace(target, flipRun.events);
      if (flipCheck.hit) {
        chosen = { cand, reached: true, flipExitCode: flipRun.exitCode };
        break;
      }
      if (!chosen) {
        chosen = { cand, reached: false, flipExitCode: flipRun.exitCode };
      }
    }

    const best = chosen!;
    const gate: DominatingGateProof = {
      file: best.cand.ev.file,
      line: best.cand.ev.line,
      expr: best.cand.ev.expr,
      taken: best.cand.ev.taken,
      flippedTo: !best.cand.ev.taken,
      enclosingFn: best.cand.site.enclosingFnName,
      verified: best.reached,
      reached: best.reached,
      flipExitCode: best.flipExitCode,
    };

    return {
      ok: true,
      mode: "whyDidnt",
      classification: "DOMINATING_GATE",
      didnt,
      enclosingFn: best.cand.site.enclosingFnName,
      targetLocation: { file: best.cand.site.file, line: best.cand.site.line },
      dominatingGate: gate,
      summary: `[DOMINATING_GATE] '${didnt}' blocked by ${gate.file}:${gate.line} (if (${gate.expr}) taken=${gate.taken}) in ${gate.enclosingFn} | do(branch=${gate.flippedTo}) => reached=${gate.reached}`,
      durationMs: Number((performance.now() - started).toFixed(2)),
    };
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Mode B — whyDid (Stratified 3-Tier Causal Chain, Predicate-Flipping First)
// ---------------------------------------------------------------------------

interface FlipCandidate {
  branchId: string;
  file: string;
  line: number;
  fn: string;
  expr: string;
  hitIndex: number | null; // null means flip all hits at branchId
  passTaken: boolean;
  failTaken: boolean;
  targetBool: boolean;
  priority: 1 | 2 | 3;
}

function alignDivergingBranches(
  passEvents: WhylineTraceEvent[],
  failEvents: WhylineTraceEvent[],
  modifiedFiles: Set<string>,
  maxCandidates: number,
): FlipCandidate[] {
  const passBranches = passEvents.filter((e): e is WhylineBranchEvent => e.kind === "branch");
  const failBranches = failEvents.filter((e): e is WhylineBranchEvent => e.kind === "branch");

  const passByExact = new Map<string, WhylineBranchEvent>();
  const passByFnHit = new Map<string, WhylineBranchEvent[]>();
  for (const pb of passBranches) {
    passByExact.set(`${pb.file}:${pb.line}#${pb.hitIndex}`, pb);
    const fk = `${pb.file}::${pb.fn}`;
    if (!passByFnHit.has(fk)) passByFnHit.set(fk, []);
    passByFnHit.get(fk)!.push(pb);
  }

  const cands: FlipCandidate[] = [];
  const seen = new Set<string>();
  const pushCand = (c: FlipCandidate) => {
    const key = `${c.branchId}#${c.hitIndex === null ? "*" : c.hitIndex}=${c.targetBool}`;
    if (seen.has(key)) return;
    seen.add(key);
    cands.push(c);
  };

  // Level 1: exact (file, line, hitIndex) boolean divergence
  for (const fb of failBranches) {
    const exact = passByExact.get(`${fb.file}:${fb.line}#${fb.hitIndex}`);
    if (exact && exact.taken !== fb.taken) {
      pushCand({
        branchId: fb.id,
        file: fb.file,
        line: fb.line,
        fn: fb.fn,
        expr: fb.expr,
        hitIndex: fb.hitIndex,
        passTaken: exact.taken,
        failTaken: fb.taken,
        targetBool: exact.taken,
        priority: 1,
      });
    }
  }

  // Level 2: same (file, fn) positional branch alignment (handles shifted lines or edited conditions!)
  const failByFn = new Map<string, WhylineBranchEvent[]>();
  for (const fb of failBranches) {
    const fk = `${fb.file}::${fb.fn}`;
    if (!failByFn.has(fk)) failByFn.set(fk, []);
    failByFn.get(fk)!.push(fb);
  }
  for (const [fk, fList] of failByFn.entries()) {
    const pList = passByFnHit.get(fk) ?? [];
    const n = Math.min(fList.length, pList.length);
    for (let i = 0; i < n; i++) {
      const fb = fList[i]!;
      const pb = pList[i]!;
      if (pb.taken !== fb.taken) {
        pushCand({
          branchId: fb.id,
          file: fb.file,
          line: fb.line,
          fn: fb.fn,
          expr: fb.expr,
          hitIndex: fb.hitIndex,
          passTaken: pb.taken,
          failTaken: fb.taken,
          targetBool: pb.taken,
          priority: 2,
        });
      }
    }
  }

  // Level 3: newly added or unmatched branches in modified files
  for (const fb of failBranches) {
    if (modifiedFiles.has(fb.file) || modifiedFiles.size === 0) {
      pushCand({
        branchId: fb.id,
        file: fb.file,
        line: fb.line,
        fn: fb.fn,
        expr: fb.expr,
        hitIndex: fb.hitIndex,
        passTaken: !fb.taken,
        failTaken: fb.taken,
        targetBool: !fb.taken,
        priority: 3,
      });
    }
  }

  // Prioritize modified-file divergences first, then exact/positional divergence priority before speculative Level-3
  cands.sort((a, b) => {
    const am = modifiedFiles.has(a.file) ? 0 : 1;
    const bm = modifiedFiles.has(b.file) ? 0 : 1;
    if (am !== bm) return am - bm;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.line - b.line;
  });

  // Also add whole-site flips for branches hit >1 times if slots remain
  const hitCounts = new Map<string, number>();
  for (const fb of failBranches) hitCounts.set(fb.id, (hitCounts.get(fb.id) || 0) + 1);
  const finalCands: FlipCandidate[] = [];
  for (const c of cands) {
    if (finalCands.length >= maxCandidates) break;
    finalCands.push(c);
    if ((hitCounts.get(c.branchId) || 0) > 1 && finalCands.length < maxCandidates) {
      finalCands.push({ ...c, hitIndex: null });
    }
  }
  return finalCands.slice(0, maxCandidates);
}

function collectOpaqueShapeDiffs(
  passEvents: WhylineTraceEvent[],
  failEvents: WhylineTraceEvent[],
): OpaqueShapeDiff[] {
  const passMap = new Map<string, WhylineReturnEvent>();
  for (const e of passEvents) {
    if (e.kind === "fn_ret" && e.tier === 3 && e.shape) {
      passMap.set(`${e.file}::${e.fnName}#${e.hitIndex}`, e);
    }
  }
  const diffs: OpaqueShapeDiff[] = [];
  for (const e of failEvents) {
    if (e.kind === "fn_ret" && e.tier === 3 && e.shape) {
      const p = passMap.get(`${e.file}::${e.fnName}#${e.hitIndex}`);
      if (!p || !p.shape) continue;
      const pStr = JSON.stringify(p.shape);
      const fStr = JSON.stringify(e.shape);
      if (pStr !== fStr) {
        diffs.push({
          tier: 3,
          file: e.file,
          line: e.line,
          fn: e.fnName,
          hitIndex: e.hitIndex,
          passShape: p.shape,
          failShape: e.shape,
          note: `Tier-3 opaque ${e.shape.ctor} NOT serialized/transplanted (preserving live prototype/identity)`,
        });
      }
    }
  }
  return diffs;
}

async function runWhyDidMode(
  cmd: string,
  cwdReal: string,
  opts: { baseRef?: string; targetRef?: string; passCmd?: string; maxFlipTrials?: number; timeoutMs: number; env?: Record<string, string>; signal?: AbortSignal },
): Promise<WhylineResult> {
  const started = performance.now();
  const baseRef = typeof opts.baseRef === "string" && opts.baseRef.trim() ? opts.baseRef.trim() : "HEAD";
  const targetRef = typeof opts.targetRef === "string" && opts.targetRef.trim() ? opts.targetRef.trim() : undefined;
  const maxTrials = Math.max(1, Math.min(8, Math.floor(Number(opts.maxFlipTrials) || DEFAULT_MAX_FLIP_TRIALS)));
  const tempDir = mkdtempSync(join(tmpdir(), "jeito-whyline-did-"));

  try {
    const modifiedRelFiles = opts.passCmd && !opts.baseRef && !targetRef ? [] : getGitModifiedFiles(cwdReal, baseRef, targetRef);
    const modifiedSet = new Set(modifiedRelFiles.map(normalizeSlash));

    // Create failWorld (worktree or targetRef snapshot) and passWorld (baseRef or passCmd snapshot)
    const failWorld = join(tempDir, "world-fail");
    const passWorld = join(tempDir, "world-pass");
    copyTreeCoW(cwdReal, failWorld);
    copyTreeCoW(cwdReal, passWorld);
    const failWorldReal = canonicalDir(failWorld);
    const passWorldReal = canonicalDir(passWorld);

    if (!opts.passCmd || opts.baseRef) {
      applyGitBaseOverlay(passWorldReal, cwdReal, baseRef, modifiedRelFiles);
    }
    if (targetRef) {
      applyGitBaseOverlay(failWorldReal, cwdReal, targetRef, modifiedRelFiles);
    }

    const failScoped = discoverScopedWorkspaceFiles(failWorldReal, { cmd, modifiedRelFiles });
    const passScoped = discoverScopedWorkspaceFiles(passWorldReal, { cmd: opts.passCmd ?? cmd, modifiedRelFiles });

    const failInst: InstrumentedWhylineFile[] = [];
    for (const abs of failScoped) {
      try {
        const rel = normalizeSlash(relative(failWorldReal, abs));
        failInst.push(instrumentWhylineSource(readFileSync(abs, "utf8"), rel, abs));
      } catch {}
    }
    const passInst: InstrumentedWhylineFile[] = [];
    for (const abs of passScoped) {
      try {
        const rel = normalizeSlash(relative(passWorldReal, abs));
        passInst.push(instrumentWhylineSource(readFileSync(abs, "utf8"), rel, abs));
      } catch {}
    }

    const failHook = writeNodeWhylineHook(tempDir, "fail", failWorldReal, failInst);
    const passHook = writeNodeWhylineHook(tempDir, "pass", passWorldReal, passInst);

    const [passRun, failRun] = await Promise.all([
      runInstrumentedCommand({
        cmd: opts.passCmd ?? cmd,
        cwd: passWorldReal,
        traceFile: join(tempDir, "trace-pass.jsonl"),
        hookPath: passHook,
        timeoutMs: opts.timeoutMs,
        env: opts.env,
        signal: opts.signal,
      }),
      runInstrumentedCommand({
        cmd,
        cwd: failWorldReal,
        traceFile: join(tempDir, "trace-fail.jsonl"),
        hookPath: failHook,
        timeoutMs: opts.timeoutMs,
        env: opts.env,
        signal: opts.signal,
      }),
    ]);

    if (failRun.exitCode === 0 && !failRun.timedOut) {
      return {
        ok: true,
        mode: "whyDid",
        status: "ALREADY_PASSING",
        baseRef,
        ...(targetRef ? { targetRef } : {}),
        passExitCode: passRun.exitCode,
        failExitCode: failRun.exitCode,
        divergingBranches: 0,
        trialsRun: 0,
        provenLinks: [],
        opaqueDiffs: [],
        summary: `Command already passes in ${targetRef ? `targetRef '${targetRef}'` : "current worktree"} (exitCode=0); no failure to explain.`,
        durationMs: Number((performance.now() - started).toFixed(2)),
      };
    }

    if (passRun.exitCode !== 0 || passRun.timedOut) {
      return {
        ok: false,
        mode: "whyDid",
        status: "BASE_ALSO_FAILING",
        baseRef,
        ...(targetRef ? { targetRef } : {}),
        passExitCode: passRun.exitCode,
        failExitCode: failRun.exitCode,
        divergingBranches: 0,
        trialsRun: 0,
        provenLinks: [],
        opaqueDiffs: [],
        summary: `Baseline (${opts.passCmd ? "passCmd" : baseRef}) also failed (exitCode=${passRun.exitCode}); cannot isolate regression.`,
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: passRun.stderr || passRun.spawnError || `Baseline exited with code ${passRun.exitCode}`,
      };
    }

    // Tier-3 opaque shape diffs (logged, never serialized/transplanted)
    const opaqueDiffs = collectOpaqueShapeDiffs(passRun.events, failRun.events);

    // Tier-1 (Primary): Align diverging branches & run up to K <= 6 parallel CoW 1-bit predicate-flip trials!
    const flipCandidates = alignDivergingBranches(passRun.events, failRun.events, modifiedSet, maxTrials);
    const provenLinks: ProvenCausalLink[] = [];
    let trialsRun = 0;

    if (flipCandidates.length > 0) {
      const trialResults = await Promise.all(
        flipCandidates.map(async (cand, idx) => {
          const trialWorld = join(tempDir, `trial-t1-${idx}`);
          copyTreeCoW(failWorldReal, trialWorld);
          const trialReal = canonicalDir(trialWorld);
          const trialInst = failInst
            .map((f) => ({ ...f, absPath: join(trialReal, f.relFile) }))
            .filter((f) => existsSync(f.absPath));
          const trialHook = writeNodeWhylineHook(tempDir, `t1-${idx}`, trialReal, trialInst);
          const flipSpec = cand.hitIndex === null
            ? `${cand.branchId}=${cand.targetBool}`
            : `${cand.branchId}#${cand.hitIndex}=${cand.targetBool}`;
          const res = await runInstrumentedCommand({
            cmd,
            cwd: trialReal,
            traceFile: join(tempDir, `trace-t1-${idx}.jsonl`),
            hookPath: trialHook,
            flipBranch: flipSpec,
            timeoutMs: opts.timeoutMs,
            env: opts.env,
            signal: opts.signal,
          });
          return { cand, flipSpec, res };
        }),
      );
      trialsRun += trialResults.length;

      for (const { cand, flipSpec, res } of trialResults) {
        if (res.exitCode === 0 && !res.timedOut) {
          const summary = `[WHYLINE PROVEN] ${cand.file}:${cand.line} (if (${cand.expr})) flipped ${cand.passTaken}->${cand.failTaken} | do(branch=${cand.targetBool}) => PASS (verified in CoW)`;
          provenLinks.push({
            tier: 1,
            kind: "PREDICATE_FLIP",
            file: cand.file,
            line: cand.line,
            fn: cand.fn,
            expr: cand.expr,
            hitIndex: cand.hitIndex ?? -1,
            passValue: cand.passTaken,
            failValue: cand.failTaken,
            intervention: `JEITO_FLIP_BRANCH=${flipSpec}`,
            verified: true,
            summary,
          });
        }
      }
    }

    // Tier-2 (Secondary): Strict isTransplantSafe pure return-value override ONLY if Tier-1 had 0 proven links
    if (provenLinks.length === 0) {
      const passRets = new Map<string, WhylineReturnEvent>();
      for (const e of passRun.events) {
        if (e.kind === "fn_ret" && e.tier === 2 && e.transplantSafe) {
          passRets.set(`${e.file}::${e.fnName}#${e.hitIndex}`, e);
        }
      }
      const tier2Cands: Array<{ passEv: WhylineReturnEvent; failEv: WhylineReturnEvent }> = [];
      for (const e of failRun.events) {
        if (e.kind === "fn_ret" && e.tier === 2 && e.transplantSafe) {
          const p = passRets.get(`${e.file}::${e.fnName}#${e.hitIndex}`);
          if (p && JSON.stringify(p.value) !== JSON.stringify(e.value)) {
            tier2Cands.push({ passEv: p, failEv: e });
            if (tier2Cands.length >= 3) break;
          }
        }
      }

      if (tier2Cands.length > 0) {
        const t2Results = await Promise.all(
          tier2Cands.map(async ({ passEv, failEv }, idx) => {
            const trialWorld = join(tempDir, `trial-t2-${idx}`);
            copyTreeCoW(failWorldReal, trialWorld);
            const trialReal = canonicalDir(trialWorld);
            const trialInst = failInst
              .map((f) => ({ ...f, absPath: join(trialReal, f.relFile) }))
              .filter((f) => existsSync(f.absPath));
            const trialHook = writeNodeWhylineHook(tempDir, `t2-${idx}`, trialReal, trialInst);
            const ovJson = JSON.stringify([{ fnId: failEv.fnId, fnName: failEv.fnName, hitIndex: failEv.hitIndex, value: passEv.value }]);
            const res = await runInstrumentedCommand({
              cmd,
              cwd: trialReal,
              traceFile: join(tempDir, `trace-t2-${idx}.jsonl`),
              hookPath: trialHook,
              overrideRet: ovJson,
              timeoutMs: opts.timeoutMs,
              env: opts.env,
              signal: opts.signal,
            });
            return { passEv, failEv, res };
          }),
        );
        trialsRun += t2Results.length;

        for (const { passEv, failEv, res } of t2Results) {
          if (res.exitCode === 0 && !res.timedOut) {
            const pv = redactSecretsValue(passEv.value);
            const fv = redactSecretsValue(failEv.value);
            const summary = `[WHYLINE PROVEN T2] ${failEv.file}:${failEv.line} ${failEv.fnName}() returned ${formatValueWithSignZero(fv)} instead of ${formatValueWithSignZero(pv)} | do(ret=${formatValueWithSignZero(pv)}) => PASS (verified in CoW)`;
            provenLinks.push({
              tier: 2,
              kind: "RETURN_TRANSPLANT",
              file: failEv.file,
              line: failEv.line,
              fn: failEv.fnName,
              hitIndex: failEv.hitIndex,
              passValue: pv,
              failValue: fv,
              intervention: `do(${failEv.fnName}#${failEv.hitIndex}=${formatValueWithSignZero(pv)})`,
              verified: true,
              summary,
            });
          }
        }
      }
    }

    const status = provenLinks.length > 0 ? "PROVEN" : "UNPROVEN";
    const summary = provenLinks.length > 0
      ? provenLinks.map((l) => l.summary).join("\n")
      : `Tested ${trialsRun} CoW counterfactual trial(s) across ${flipCandidates.length} diverging branch(es); no single intervention flipped FAIL -> PASS.`;

    return {
      ok: true,
      mode: "whyDid",
      status,
      baseRef,
      ...(targetRef ? { targetRef } : {}),
      passExitCode: passRun.exitCode,
      failExitCode: failRun.exitCode,
      divergingBranches: flipCandidates.length,
      trialsRun,
      provenLinks,
      opaqueDiffs,
      summary,
      durationMs: Number((performance.now() - started).toFixed(2)),
    };
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Mode C — Pre-Failure Hypothesis Comparison (`compare: [exprA, exprB]`)
// ---------------------------------------------------------------------------

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildWhitespaceFlexibleRegex(expr: string): RegExp {
  const tokens = expr.trim().split(/\s+/).filter(Boolean);
  return new RegExp(tokens.map(escapeRegex).join("\\s+"));
}

function substituteExpressionAtLine(
  source: string,
  lineNumber: number,
  exprA: string,
  exprB: string,
): { sourceA: string; sourceB: string } {
  const lines = source.split(/\r?\n/);
  const idx = lineNumber - 1;
  if (idx < 0 || idx >= lines.length) {
    throw new Error(`Line ${lineNumber} out of range (file has ${lines.length} lines)`);
  }
  const targetLine = lines[idx]!;
  const aTrim = exprA.trim();
  const bTrim = exprB.trim();

  let lineA = targetLine;
  let lineB = targetLine;

  const reA = buildWhitespaceFlexibleRegex(aTrim);
  const reB = buildWhitespaceFlexibleRegex(bTrim);

  if (targetLine.includes(aTrim)) {
    lineA = targetLine;
    lineB = targetLine.replace(aTrim, bTrim);
  } else if (reA.test(targetLine)) {
    lineA = targetLine;
    lineB = targetLine.replace(reA, bTrim);
  } else if (targetLine.includes(bTrim)) {
    lineB = targetLine;
    lineA = targetLine.replace(bTrim, aTrim);
  } else if (reB.test(targetLine)) {
    lineB = targetLine;
    lineA = targetLine.replace(reB, aTrim);
  } else if (/^(\s*return\s+)(.+?)(;?\s*)$/.test(targetLine)) {
    const m = targetLine.match(/^(\s*return\s+)(.+?)(;?\s*)$/)!;
    lineA = `${m[1]}${aTrim}${m[3]}`;
    lineB = `${m[1]}${bTrim}${m[3]}`;
  } else if (/^(\s*(?:(?:export\s+)?(?:const|let|var)\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s*(?::[^=]+)?=\s*)(.+?)(;?\s*)$/.test(targetLine)) {
    const m = targetLine.match(/^(\s*(?:(?:export\s+)?(?:const|let|var)\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s*(?::[^=]+)?=\s*)(.+?)(;?\s*)$/)!;
    lineA = `${m[1]}${aTrim}${m[3]}`;
    lineB = `${m[1]}${bTrim}${m[3]}`;
  } else if (/^(\s*if\s*\()(.+)(\)\s*\{?\s*)$/.test(targetLine)) {
    const m = targetLine.match(/^(\s*if\s*\()(.+)(\)\s*\{?\s*)$/)!;
    lineA = `${m[1]}${aTrim}${m[3]}`;
    lineB = `${m[1]}${bTrim}${m[3]}`;
  } else if (/^(\s*if\s+)(.+?)(:\s*)$/.test(targetLine)) {
    const m = targetLine.match(/^(\s*if\s+)(.+?)(:\s*)$/)!;
    lineA = `${m[1]}${aTrim}${m[3]}`;
    lineB = `${m[1]}${bTrim}${m[3]}`;
  } else {
    const indent = targetLine.match(/^\s*/)?.[0] ?? "";
    lineA = `${indent}${aTrim}`;
    lineB = `${indent}${bTrim}`;
  }

  const linesA = lines.slice();
  const linesB = lines.slice();
  linesA[idx] = lineA;
  linesB[idx] = lineB;
  return { sourceA: linesA.join("\n"), sourceB: linesB.join("\n") };
}

function inferEnclosingTsSymbolAndParams(
  source: string,
  filePath: string,
  lineNumber: number,
  explicitSymbol?: string,
): { symbol: string; paramNames: string[]; isDestructuredSingleObject: boolean } {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.ESNext, true);
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  interface Candidate {
    name: string;
    params: ts.NodeArray<ts.ParameterDeclaration>;
    span: number;
  }
  let best: Candidate | null = null;
  let explicitMatch: Candidate | null = null;

  const consider = (name: string, node: ts.FunctionLikeDeclarationBase, outerNode: ts.Node) => {
    const sLine = lineOf(outerNode.getStart(sf));
    const eLine = lineOf(outerNode.getEnd());
    const cand: Candidate = { name, params: node.parameters, span: eLine - sLine };
    if (explicitSymbol && name === explicitSymbol) explicitMatch = cand;
    if (sLine <= lineNumber && lineNumber <= eLine) {
      if (!best || cand.span <= best.span) best = cand;
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      consider(node.name.text, node, node);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
        consider(node.name.text, node.initializer, node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const chosen = (explicitMatch ?? best) as Candidate | null;
  if (!chosen) {
    throw new Error(`Could not find enclosing function at ${filePath}:${lineNumber}`);
  }

  const isDestructuredSingleObject = chosen.params.length === 1 && ts.isObjectBindingPattern(chosen.params[0]!.name);
  const paramNames: string[] = [];
  if (isDestructuredSingleObject) {
    const pat = chosen.params[0]!.name as ts.ObjectBindingPattern;
    for (const el of pat.elements) {
      if (ts.isIdentifier(el.name)) paramNames.push(el.name.text);
    }
  } else {
    for (let i = 0; i < chosen.params.length; i++) {
      const p = chosen.params[i]!;
      paramNames.push(ts.isIdentifier(p.name) ? p.name.text : `arg${i}`);
    }
  }

  return { symbol: chosen.name, paramNames, isDestructuredSingleObject };
}

function inferEnclosingPythonSymbolAndParams(
  source: string,
  lineNumber: number,
  explicitSymbol?: string,
): { symbol: string; paramNames: string[] } {
  const lines = source.split(/\r?\n/);
  const parseDefParams = (rawParams: string): string[] => {
    const names: string[] = [];
    for (const part of rawParams.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed === "/" || trimmed === "*") continue;
      const clean = trimmed.replace(/^\*+/, "").split(/[=:]/)[0]!.trim();
      if (!clean || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) continue;
      if (names.length === 0 && (clean === "self" || clean === "cls")) continue;
      names.push(clean);
    }
    return names;
  };

  if (explicitSymbol) {
    const re = new RegExp(`^\\s*(?:async\\s+)?def\\s+${escapeRegex(explicitSymbol)}\\s*\\(([^)]*)\\)`, "m");
    const m = source.match(re);
    if (m) return { symbol: explicitSymbol, paramNames: parseDefParams(m[1] ?? "") };
  }

  const targetIndent = (lines[lineNumber - 1] ?? "").match(/^(\s*)/)?.[1]?.length ?? 0;
  for (let i = Math.min(lineNumber - 1, lines.length - 1); i >= 0; i--) {
    const m = lines[i]!.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/);
    if (m && (m[1]!.length < targetIndent || i === lineNumber - 1)) {
      return { symbol: m[2]!, paramNames: parseDefParams(m[3] ?? "") };
    }
  }
  throw new Error(`Could not find enclosing Python def at line ${lineNumber}`);
}

const PYTHON_COMPARE_RUNNER = [
  "import json, sys, types",
  "payload = json.loads(sys.stdin.read())",
  "src_a = payload['sourceA']",
  "src_b = payload['sourceB']",
  "sym = payload['symbol']",
  "seeds = payload['seeds']",
  "class _AttrDict(dict):",
  "    def __getattr__(self, k):",
  "        try:",
  "            return self[k]",
  "        except KeyError:",
  "            raise AttributeError(k)",
  "def _wrap(v):",
  "    if isinstance(v, dict):",
  "        return _AttrDict({k: _wrap(val) for k, val in v.items()})",
  "    if isinstance(v, list):",
  "        return [_wrap(x) for x in v]",
  "    return v",
  "def _unwrap(v):",
  "    if isinstance(v, dict):",
  "        return {k: _unwrap(val) for k, val in v.items()}",
  "    if isinstance(v, list):",
  "        return [_unwrap(x) for x in v]",
  "    return v",
  "def _load_fn(src, name):",
  "    mod = types.ModuleType(name)",
  "    exec(compile(src, f'<{name}>', 'exec'), mod.__dict__)",
  "    fn = mod.__dict__.get(sym)",
  "    if not callable(fn):",
  "        raise RuntimeError(f'Python symbol {sym!r} is not callable')",
  "    return fn",
  "fn_a = _load_fn(src_a, 'variant_a')",
  "fn_b = _load_fn(src_b, 'variant_b')",
  "def _eval_one(fn, args):",
  "    try:",
  "        val = fn(*[_wrap(x) for x in args])",
  "        return {'threw': False, 'value': _unwrap(val), 'display': repr(val)}",
  "    except Exception as exc:",
  "        return {'threw': True, 'error': f'{type(exc).__name__}: {exc}', 'display': f'THROW {type(exc).__name__}: {exc}'}",
  "def _differs(ra, rb):",
  "    if ra['threw'] != rb['threw']:",
  "        return True",
  "    if ra['threw']:",
  "        return ra['error'] != rb['error']",
  "    va, vb = ra['value'], rb['value']",
  "    if type(va) is bool or type(vb) is bool:",
  "        return (type(va) is not type(vb)) or (va != vb)",
  "    return va != vb",
  "def _shrink_val(v):",
  "    cands = []",
  "    if isinstance(v, bool) or v is None:",
  "        return cands",
  "    if isinstance(v, (int, float)):",
  "        if v != 0: cands.append(0)",
  "        if abs(v) > 1: cands.append(int(v // 2) if isinstance(v, int) else v / 2.0)",
  "        if v > 1: cands.append(v - 1)",
  "        if v < -1: cands.append(v + 1)",
  "        return cands",
  "    if isinstance(v, str) and len(v) > 1:",
  "        cands.extend(['', v[:1]])",
  "        return cands",
  "    if isinstance(v, dict):",
  "        for k in list(v.keys()):",
  "            for sub in _shrink_val(v[k])[:3]:",
  "                cp = dict(v); cp[k] = sub; cands.append(cp)",
  "        return cands",
  "    return cands",
  "tested = 0",
  "found = None",
  "for args in seeds:",
  "    tested += 1",
  "    ra = _eval_one(fn_a, args)",
  "    rb = _eval_one(fn_b, args)",
  "    if _differs(ra, rb):",
  "        found = (args, ra, rb)",
  "        break",
  "if found is not None:",
  "    best_args, best_a, best_b = found",
  "    for _ in range(16):",
  "        improved = False",
  "        for idx in range(len(best_args)):",
  "            for cand in _shrink_val(best_args[idx]):",
  "                nxt = list(best_args); nxt[idx] = cand",
  "                ra = _eval_one(fn_a, nxt)",
  "                rb = _eval_one(fn_b, nxt)",
  "                if _differs(ra, rb):",
  "                    best_args, best_a, best_b = nxt, ra, rb",
  "                    improved = True",
  "                    break",
  "            if improved:",
  "                break",
  "        if not improved:",
  "            break",
  "    print(json.dumps({'ok': True, 'equivalent': False, 'testedCount': tested, 'args': best_args, 'aResult': best_a, 'bResult': best_b}))",
  "else:",
  "    print(json.dumps({'ok': True, 'equivalent': True, 'testedCount': tested}))",
].join("\n");

async function runPythonCompareWitness(opts: {
  sourceA: string;
  sourceB: string;
  symbol: string;
  seeds: unknown[][];
  cwdReal: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  equivalent: boolean;
  testedCount: number;
  args?: unknown[];
  aResult?: { threw: boolean; value?: unknown; error?: string; display: string };
  bResult?: { threw: boolean; value?: unknown; error?: string; display: string };
  error?: string;
}> {
  const payload = JSON.stringify({
    sourceA: opts.sourceA,
    sourceB: opts.sourceB,
    symbol: opts.symbol,
    seeds: opts.seeds,
  });

  return await new Promise((resolveRun) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;

    const pyBin = existsSync(join(opts.cwdReal, ".venv/bin/python3"))
      ? join(opts.cwdReal, ".venv/bin/python3")
      : "python3";

    try {
      child = spawn(pyBin, ["-I", "-c", PYTHON_COMPARE_RUNNER], {
        cwd: opts.cwdReal,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: tmpdir(),
          PYTHONNOUSERSITE: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolveRun({ ok: false, equivalent: false, testedCount: 0, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };

    const finish = (res: {
      ok: boolean;
      equivalent: boolean;
      testedCount: number;
      args?: unknown[];
      aResult?: { threw: boolean; value?: unknown; error?: string; display: string };
      bResult?: { threw: boolean; value?: unknown; error?: string; display: string };
      error?: string;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolveRun(res);
    };

    const onAbort = () => { killTree(); finish({ ok: false, equivalent: false, testedCount: 0, error: "compare aborted" }); };
    if (opts.signal?.aborted) { onAbort(); return; }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killTree();
      finish({ ok: false, equivalent: false, testedCount: 0, error: `Python compare timed out after ${opts.timeoutMs}ms` });
    }, opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (d: Buffer | string) => { stdout += typeof d === "string" ? d : d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer | string) => { stderr += typeof d === "string" ? d : d.toString("utf8"); });
    child.once("error", (err) => finish({ ok: false, equivalent: false, testedCount: 0, error: err.message }));
    child.once("close", (code) => {
      if (code !== 0) {
        finish({ ok: false, equivalent: false, testedCount: 0, error: redactSecretsText(stderr.trim() || `python exited with code ${code}`) });
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        finish(parsed);
      } catch (err) {
        finish({ ok: false, equivalent: false, testedCount: 0, error: `Failed to parse Python witness output: ${err instanceof Error ? err.message : String(err)}` });
      }
    });

    try {
      child.stdin?.end(payload, "utf8");
    } catch {}
  });
}

function buildNamedArgs(
  args: unknown[],
  paramNames: string[],
  isDestructuredSingleObject: boolean,
): Record<string, unknown> {
  if (isDestructuredSingleObject && args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
    return redactSecretsValue(args[0] as Record<string, unknown>);
  }
  const out: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    const key = paramNames[i] ?? `arg${i}`;
    out[key] = redactSecretsValue(args[i]);
  }
  return out;
}

async function runCompareMode(
  compare: [string, string],
  cwdReal: string,
  opts: { at?: string; target?: string; scenarios?: unknown[]; timeoutMs: number; signal?: AbortSignal; restricted?: boolean },
): Promise<WhylineResult> {
  const started = performance.now();
  const [exprA, exprB] = compare;
  if (typeof exprA !== "string" || typeof exprB !== "string" || !exprA.trim() || !exprB.trim()) {
    return {
      ok: false,
      mode: "compare",
      summary: "compare requires two non-empty expressions [exprA, exprB]",
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: "compare requires two non-empty expressions [exprA, exprB]",
    };
  }

  const parsedAt = parseAtSpec(opts.at);
  const parsedTarget = parseTargetSpec(opts.target);
  const rawFile = parsedAt.file ?? parsedTarget.file;
  if (!rawFile) {
    return {
      ok: false,
      mode: "compare",
      summary: "compare requires `at: \"file:line\"` or `target: \"file::fn\"`",
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: "compare requires `at: \"file:line\"` or `target: \"file::fn\"`",
    };
  }

  let absPath: string;
  try {
    absPath = assertContainedFile(rawFile, cwdReal, opts.restricted === true);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode: "compare",
      summary: msg,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: msg,
    };
  }

  const relPath = normalizeSlash(relative(cwdReal, absPath));
  const origSource = readFileSync(absPath, "utf8");
  const isPython = absPath.toLowerCase().endsWith(".py");

  // Resolve target line (if `at` omitted, locate line containing exprA or exprB)
  let lineNum = parsedAt.line;
  if (!lineNum) {
    const lines = origSource.split(/\r?\n/);
    const idx = lines.findIndex((l) => l.includes(exprA.trim()) || l.includes(exprB.trim()));
    if (idx < 0) {
      const msg = `Could not find '${exprA}' or '${exprB}' in ${relPath}; pass at: "${relPath}:<line>"`;
      return {
        ok: false,
        mode: "compare",
        summary: msg,
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: msg,
      };
    }
    lineNum = idx + 1;
  }

  let sourceA: string;
  let sourceB: string;
  try {
    const sub = substituteExpressionAtLine(origSource, lineNum, exprA, exprB);
    sourceA = sub.sourceA;
    sourceB = sub.sourceB;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode: "compare",
      summary: msg,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: msg,
    };
  }

  if (isPython) {
    let symbol: string;
    let paramNames: string[];
    try {
      const pyMeta = inferEnclosingPythonSymbolAndParams(origSource, lineNum, parsedTarget.symbol);
      symbol = pyMeta.symbol;
      paramNames = pyMeta.paramNames;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        mode: "compare",
        summary: msg,
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: msg,
      };
    }

    const asymSeeds = generateAsymmetricWitnessSeeds(sourceA, sourceB, paramNames, {
      symbol,
      fileName: absPath,
      maxSeeds: 128,
    });
    const callerSeeds: unknown[][] = Array.isArray(opts.scenarios)
      ? opts.scenarios.map((s) => (Array.isArray(s) ? s : [s]))
      : [];
    const seeds = [...callerSeeds, ...asymSeeds];
    if (seeds.length === 0) {
      seeds.push(paramNames.map(() => 0));
    }

    const pyRun = await runPythonCompareWitness({
      sourceA,
      sourceB,
      symbol,
      seeds,
      cwdReal,
      timeoutMs: Math.min(opts.timeoutMs, 3_000),
      signal: opts.signal,
    });

    if (!pyRun.ok) {
      return {
        ok: false,
        mode: "compare",
        target: `${relPath}::${symbol}`,
        summary: pyRun.error ?? "Python witness comparison failed",
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: pyRun.error,
      };
    }

    if (pyRun.equivalent || !pyRun.args || !pyRun.aResult || !pyRun.bResult) {
      return {
        ok: true,
        mode: "compare",
        target: `${relPath}::${symbol}`,
        equivalent: true,
        testedCount: pyRun.testedCount,
        summary: `Equivalent across ${pyRun.testedCount} asymmetric witness seed(s) for ${relPath}::${symbol}`,
        durationMs: Number((performance.now() - started).toFixed(2)),
      };
    }

    const namedArgs = buildNamedArgs(pyRun.args, paramNames, false);
    const aRes = {
      threw: pyRun.aResult.threw,
      ...(pyRun.aResult.value !== undefined ? { value: redactSecretsValue(pyRun.aResult.value) } : {}),
      ...(pyRun.aResult.error ? { error: redactSecretsText(pyRun.aResult.error) } : {}),
      display: redactSecretsText(pyRun.aResult.display),
    };
    const bRes = {
      threw: pyRun.bResult.threw,
      ...(pyRun.bResult.value !== undefined ? { value: redactSecretsValue(pyRun.bResult.value) } : {}),
      ...(pyRun.bResult.error ? { error: redactSecretsText(pyRun.bResult.error) } : {}),
      display: redactSecretsText(pyRun.bResult.display),
    };
    const wSummary = `[WITNESS x*] ${formatValueWithSignZero(namedArgs)} => A(${exprA}): ${aRes.display} | B(${exprB}): ${bRes.display}`;
    return {
      ok: true,
      mode: "compare",
      target: `${relPath}::${symbol}`,
      equivalent: false,
      testedCount: pyRun.testedCount,
      witness: {
        args: redactSecretsValue(pyRun.args),
        namedArgs,
        aExpr: exprA,
        bExpr: exprB,
        aResult: aRes,
        bResult: bRes,
        summary: wSummary,
      },
      summary: wSummary,
      durationMs: Number((performance.now() - started).toFixed(2)),
    };
  }

  // TS / JS path via codemode-diff-semantics.ts Worker
  let symbol: string;
  let paramNames: string[];
  let isDestructuredSingleObject: boolean;
  try {
    const tsMeta = inferEnclosingTsSymbolAndParams(origSource, absPath, lineNum, parsedTarget.symbol);
    symbol = tsMeta.symbol;
    paramNames = tsMeta.paramNames;
    isDestructuredSingleObject = tsMeta.isDestructuredSingleObject;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode: "compare",
      summary: msg,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: msg,
    };
  }

  const asymSeeds = generateAsymmetricWitnessSeeds(sourceA, sourceB, paramNames, {
    symbol,
    fileName: absPath,
    maxSeeds: 128,
  });
  const callerSeeds: unknown[][] = Array.isArray(opts.scenarios)
    ? opts.scenarios.map((s) => (Array.isArray(s) ? s : [s]))
    : [];
  const combinedSeeds = [...callerSeeds, ...asymSeeds];

  const diffRes = await runDiffSemantics(`${relPath}::${symbol}`, {
    cwd: cwdReal,
    beforeSource: sourceA,
    afterSource: sourceB,
    inputs: combinedSeeds,
    spread: true,
    timeoutMs: Math.max(300, Math.min(opts.timeoutMs, 1_500)),
    maxInputs: Math.max(128, combinedSeeds.length),
  });

  if (!diffRes.ok) {
    return {
      ok: false,
      mode: "compare",
      target: `${relPath}::${symbol}`,
      summary: diffRes.summary,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: diffRes.error ?? diffRes.summary,
    };
  }

  if (diffRes.equivalent || diffRes.classes.length === 0) {
    return {
      ok: true,
      mode: "compare",
      target: `${relPath}::${symbol}`,
      equivalent: true,
      testedCount: diffRes.testedCount,
      summary: `Equivalent across ${diffRes.testedCount} asymmetric & boundary input(s) for ${relPath}::${symbol}`,
      durationMs: Number((performance.now() - started).toFixed(2)),
    };
  }

  const firstCls = diffRes.classes[0]!;
  const namedArgs = buildNamedArgs(firstCls.minInput, paramNames, isDestructuredSingleObject);
  const aRes = {
    threw: firstCls.before.threw,
    ...(firstCls.before.value !== undefined ? { value: firstCls.before.value } : {}),
    ...(firstCls.before.errorMessage ? { error: `${firstCls.before.errorName ?? "Error"}: ${firstCls.before.errorMessage}` } : {}),
    display: firstCls.before.display,
  };
  const bRes = {
    threw: firstCls.after.threw,
    ...(firstCls.after.value !== undefined ? { value: firstCls.after.value } : {}),
    ...(firstCls.after.errorMessage ? { error: `${firstCls.after.errorName ?? "Error"}: ${firstCls.after.errorMessage}` } : {}),
    display: firstCls.after.display,
  };
  const wSummary = `[WITNESS x*] ${formatValueWithSignZero(namedArgs)} => A(${exprA}): ${aRes.display} | B(${exprB}): ${bRes.display}`;

  return {
    ok: true,
    mode: "compare",
    target: `${relPath}::${symbol}`,
    equivalent: false,
    testedCount: diffRes.testedCount,
    witness: {
      args: firstCls.minInput,
      namedArgs,
      aExpr: exprA,
      bExpr: exprB,
      aResult: aRes,
      bResult: bRes,
      summary: wSummary,
    },
    summary: wSummary,
    durationMs: Number((performance.now() - started).toFixed(2)),
  };
}

// ---------------------------------------------------------------------------
// Unified Entrypoint: runWhyline (and runProbeWhy alias)
// ---------------------------------------------------------------------------

export async function runWhyline(
  input: WhylineInput,
  ctxOpts: WhylineContextOptions = {},
): Promise<WhylineResult> {
  const started = performance.now();
  const rawCwd = input.cwd ?? ctxOpts.cwd ?? process.cwd();
  const cwdReal = canonicalDir(rawCwd);
  const restricted = isRestrictedReadOnlyContext({
    restricted: input.restricted ?? ctxOpts.restricted,
  });
  const timeoutMs = Math.max(
    250,
    Math.min(MAX_TIMEOUT_MS, Math.floor(Number(input.timeoutMs ?? ctxOpts.timeoutMs) || DEFAULT_TIMEOUT_MS)),
  );
  const env = { ...(ctxOpts.env ?? {}), ...(input.env ?? {}) };
  const signal = input.signal ?? ctxOpts.signal;

  if (!existsSync(cwdReal) || !statSync(cwdReal).isDirectory()) {
    const msg = `Working directory does not exist: ${rawCwd}`;
    return {
      ok: false,
      mode: "whyDid",
      summary: msg,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: msg,
    };
  }

  // Mode C: Pre-failure hypothesis discrimination (`compare: [exprA, exprB]`)
  if (Array.isArray(input.compare) && input.compare.length === 2) {
    return runCompareMode(input.compare, cwdReal, {
      at: input.at,
      target: input.target,
      scenarios: input.scenarios,
      timeoutMs,
      signal,
      restricted,
    });
  }

  // Mode A: Ko & Myers exhaustive 3-class `whyDidnt`
  if (typeof input.didnt === "string" && input.didnt.trim()) {
    const cmd = String(input.cmd ?? input.runCmd ?? "").trim();
    if (!cmd) {
      const msg = "whyDidnt mode requires `cmd` to execute";
      return {
        ok: false,
        mode: "whyDidnt",
        didnt: input.didnt,
        summary: msg,
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: msg,
      };
    }
    return runWhyDidntMode(input.didnt.trim(), cmd, cwdReal, timeoutMs, env, signal);
  }

  // Mode D (unified `probe.why` 4th overload): explicit `at` + (`capture`/`do` or `cmd`/`runCmd`) delegates to `runProbeXray`
  if ((input.at || (input.file && input.line)) && (input.capture || input.do || input.cmd || input.runCmd)) {
    const xrayOpts: ProbeXrayOptions = {
      at: input.at,
      file: input.file,
      line: input.line,
      capture: input.capture,
      do: input.do,
      runCmd: input.runCmd ?? input.cmd,
      target: input.target,
      args: input.args,
      cwd: cwdReal,
      timeoutMs,
      env,
      restricted,
    };
    const xr = await runProbeXray(xrayOpts, signal);
    return {
      ok: xr.ok,
      mode: "xray",
      xray: xr,
      summary: xr.causalProof,
      durationMs: Number((performance.now() - started).toFixed(2)),
      ...(xr.error ? { error: xr.error } : {}),
    };
  }

  // Mode B: Stratified 3-tier causal chain `whyDid`
  const cmd = String(input.cmd ?? input.runCmd ?? "").trim();
  if (!cmd) {
    const msg = "runWhyline requires one of: { didnt, cmd }, { cmd, baseRef? | passCmd? }, { compare: [exprA, exprB], at }, or { at, capture, do }";
    return {
      ok: false,
      mode: "whyDid",
      summary: msg,
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: msg,
    };
  }

  return runWhyDidMode(cmd, cwdReal, {
    baseRef: input.baseRef,
    targetRef: input.targetRef,
    passCmd: input.passCmd,
    maxFlipTrials: input.maxFlipTrials,
    timeoutMs,
    env,
    signal,
  });
}

export const runProbeWhy = runWhyline;
