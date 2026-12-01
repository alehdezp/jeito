// Repo-Level Behavioral Diff (`diff({ view: "behavior" })`) — Wave F2.
// Compares `HEAD` (or base ref) vs Worktree (or staged/target ref) inside parallel
// shallow-CoW `world-sandbox` worlds (`sandbox-exec` + Node `--permission` read-only
// protection + `NO_NETWORK`), probing pure TS/JS/Python exports with AST-mined literal
// call-site seeds + boundary inputs (`Object.is` `-0/+0`, throw-class diffs, return-shape
// diffs, `ddmin` minimal counterexample) AND Tier-1 `affected-tests` (`<=3s` budget).

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, extname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type * as TypeScriptModule from "typescript";

import { findAffectedTests, synthesizeTestRunnerCommand, type AffectedTestEntry, type AffectedTestTarget } from "./affected-tests.ts";
import { findDirectImportersFast, findSiblingTestFile, isTestLikePath, JS_TS_EXTS } from "./edges-footer.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { detectProjectRoot } from "./project-root.ts";
import { redactJson, redactText } from "./redaction.ts";
import { cleanupWorld, forkWorld, runInWorld } from "./world-sandbox.ts";

const execFileP = promisify(execFile);
const requireTs = createRequire(import.meta.url);
let cachedTs: typeof TypeScriptModule | null | undefined;

function loadTypeScript(): typeof TypeScriptModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = requireTs("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

const MAX_FILES_TO_PROBE = 8;
const MAX_EXPORTS_TOTAL = 16;
const MAX_SEEDS_PER_EXPORT = 24;
const MAX_SOURCE_BYTES = 512 * 1024;
const DEFAULT_TEST_BUDGET_MS = 8_000;
const PROBE_RUN_TIMEOUT_MS = 4_000;

const SIDE_EFFECT_IMPORT_RE = /(?:^|['"`])(?:node:)?(?:fs|fs\/promises|child_process|http|https|http2|net|tls|dgram|cluster|worker_threads|sqlite|readline|tty|v8|inspector)(?:['"`]|\/|$)/;
const SIDE_EFFECT_CALL_RE = /\b(?:writeFileSync|writeFile|appendFileSync|unlinkSync|rmSync|rmdirSync|mkdirSync|spawn|spawnSync|execFile|execFileSync|execSync|fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|document\.(?:body|querySelector|getElementById|createElement)|window\.(?:location|open|fetch)|process\.exit|process\.kill)\b/;
const REACT_UI_RE = /\b(?:useState|useEffect|useContext|useReducer|useRef|useLayoutEffect|createRoot|hydrateRoot|ReactDOM)\b|<[A-Z][A-Za-z0-9_]*[\s/>]/;
const PY_SIDE_EFFECT_RE = /^\s*(?:import|from)\s+(?:os|subprocess|shutil|socket|http|urllib|requests|sqlite3|pathlib)\b/m;

export interface BehavioralDiffOptions {
  root: string;
  source?: string;
  scope?: string;
  includeUntracked?: boolean;
  testBudgetMs?: number;
  sessionId?: string;
  signal?: AbortSignal;
}

export interface BehavioralSeedDelta {
  file: string;
  exportName: string;
  language: "js_ts" | "python";
  kind: "value_delta" | "return_shape_delta" | "neg_zero_shift" | "throw_regression" | "throw_fixed" | "throw_class_delta" | "export_removed";
  severity: "verified_delta" | "regression" | "collateral_shift";
  input: string;
  minimalInput?: string;
  headOutcome: string;
  worktreeOutcome: string;
  source: "ast_seed" | "boundary";
}

export interface BehavioralSkippedModule {
  file: string;
  reason: "side_effectful" | "ui_module" | "unprobeable_syntax" | "stateful_class" | "non_code";
  detail: string;
  coveredByTier1Tests: boolean;
}

export interface BehavioralTestComparison {
  command?: string;
  runner?: string;
  tests: string[];
  headPassed: boolean | null;
  worktreePassed: boolean | null;
  headExitCode: number | null;
  worktreeExitCode: number | null;
  timedOut: boolean;
  verdict: "no_tests" | "regression" | "fixed" | "still_passing" | "still_failing" | "timed_out";
  headOutput?: string;
  worktreeOutput?: string;
}

export interface BehavioralDiffData {
  changedFiles: string[];
  probedExports: Array<{ file: string; exportName: string; language: "js_ts" | "python"; seedCount: number }>;
  verifiedDeltas: BehavioralSeedDelta[];
  regressions: BehavioralSeedDelta[];
  collateralShifts: BehavioralSeedDelta[];
  skippedModules: BehavioralSkippedModule[];
  tier1Tests: BehavioralTestComparison;
  elapsedMs: number;
  complete: boolean;
}

export interface BehavioralDiffResult {
  ok: boolean;
  status: "success" | "warning" | "error";
  changed: string[];
  untrackedFiles: string[];
  behavior: BehavioralDiffData;
  complete: boolean;
  text: string;
  error?: string;
}

interface ExportTarget {
  file: string;
  exportName: string;
  language: "js_ts" | "python";
  arity: number;
  startLine: number;
  endLine: number;
  seeds: Array<{ args: unknown[]; source: "ast_seed" | "boundary" }>;
}

interface EncodedOutcome {
  ok: boolean;
  missing?: boolean;
  valueRepr?: string;
  valueType?: string;
  shape?: string;
  isNegZero?: boolean;
  isNaN?: boolean;
  canonical?: string;
  errorName?: string;
  errorMessage?: string;
}

interface ChangedFileInfo {
  path: string;
  status: string;
  untracked?: boolean;
  ranges: Array<[number, number]>;
}

function encodeArgForTransport(val: unknown): unknown {
  if (val === undefined) return { __jtag: "undefined" };
  if (typeof val === "number") {
    if (Object.is(val, -0)) return { __jtag: "-0" };
    if (Number.isNaN(val)) return { __jtag: "NaN" };
    if (val === Infinity) return { __jtag: "Infinity" };
    if (val === -Infinity) return { __jtag: "-Infinity" };
    return val;
  }
  if (Array.isArray(val)) return val.map(encodeArgForTransport);
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) out[k] = encodeArgForTransport(v);
    return out;
  }
  return val;
}

function formatArgRepr(val: unknown): string {
  if (val === undefined) return "undefined";
  if (val === null) return "null";
  if (typeof val === "number") {
    if (Object.is(val, -0)) return "-0";
    if (Number.isNaN(val)) return "NaN";
    return String(val);
  }
  if (typeof val === "string") return JSON.stringify(val);
  if (typeof val === "boolean") return String(val);
  if (Array.isArray(val)) return `[${val.map(formatArgRepr).join(", ")}]`;
  if (typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>)
      .slice(0, 6)
      .map(([k, v]) => `${k}: ${formatArgRepr(v)}`);
    return `{${entries.join(", ")}}`;
  }
  return String(val);
}

function formatArgsTuple(args: unknown[]): string {
  return `(${args.map(formatArgRepr).join(", ")})`;
}

async function execGit(cwd: string, args: string[], timeoutMs = 4_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileP("git", args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (err: any) {
    return { ok: false, stdout: String(err?.stdout ?? ""), stderr: String(err?.stderr ?? err?.message ?? "") };
  }
}

const SAFE_GIT_REV_PART_RE = /^[A-Za-z0-9_./~^@{}:-]+$/;

export function validateBehavioralDiffSource(
  source: string | undefined,
): { ok: true; source?: string } | { ok: false; error: string } {
  if (source === undefined) return { ok: true, source: undefined };
  const raw = String(source);
  if (/[\0\r\n]/.test(raw)) {
    return { ok: false, error: "invalid_git_source: source must not contain NUL or newline characters." };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "uncommitted" || trimmed === "staged") {
    return { ok: true, source: trimmed || undefined };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: `invalid_git_source: source '${trimmed}' must not start with '-'.` };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: `invalid_git_source: source '${trimmed}' must not contain whitespace.` };
  }
  if (trimmed.startsWith(":") || trimmed.includes("://") || trimmed.includes("\\")) {
    return { ok: false, error: `invalid_git_source: unsafe git revision '${trimmed}'.` };
  }
  const rangeParts = trimmed.split(/\.{2,3}/);
  if (rangeParts.length > 2 || rangeParts.every(p => !p)) {
    return { ok: false, error: `invalid_git_source: invalid git revision range '${trimmed}'.` };
  }
  for (const part of rangeParts) {
    if (!part) continue;
    if (part.startsWith("-") || part.startsWith("/") || part.endsWith("/") || part.includes("//") || !SAFE_GIT_REV_PART_RE.test(part)) {
      return { ok: false, error: `invalid_git_source: invalid git revision '${trimmed}'.` };
    }
  }
  return { ok: true, source: trimmed };
}

async function readGitRefFile(repoRoot: string, ref: string, relPath: string): Promise<string | null> {
  const res = await execGit(repoRoot, ["show", "--end-of-options", `${ref}:${relPath}`], 3_000);
  return res.ok ? res.stdout : null;
}

async function readGitIndexFile(repoRoot: string, relPath: string): Promise<string | null> {
  const res = await execGit(repoRoot, ["show", "--end-of-options", `:${relPath}`], 3_000);
  return res.ok ? res.stdout : null;
}

function parseUnifiedDiffHunks(diffText: string): Map<string, Array<[number, number]>> {
  const byFile = new Map<string, Array<[number, number]>>();
  let currentFile = "";
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      if (!byFile.has(currentFile)) byFile.set(currentFile, []);
    } else if (line.startsWith("@@ ") && currentFile) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (m) {
        const start = Number(m[1]);
        const count = m[2] !== undefined ? Number(m[2]) : 1;
        const end = count <= 0 ? start : start + count - 1;
        byFile.get(currentFile)!.push([start, end]);
      }
    }
  }
  return byFile;
}

async function collectChangedFiles(
  repoRoot: string,
  source: string | undefined,
  scope: string | undefined,
  includeUntracked: boolean,
): Promise<{ files: ChangedFileInfo[]; untracked: string[]; baseRef: string; afterMode: "worktree" | "staged" | "ref"; afterRef?: string }> {
  const validated = validateBehavioralDiffSource(source);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const cleanSource = validated.source;
  if (scope !== undefined && /[\0\r\n]/.test(scope)) {
    throw new Error("invalid_git_scope: scope must not contain NUL or newline characters.");
  }

  const isUncommitted = !cleanSource || cleanSource === "uncommitted";
  const isStaged = cleanSource === "staged";
  let baseRef = "HEAD";
  let afterMode: "worktree" | "staged" | "ref" = isStaged ? "staged" : "worktree";
  let afterRef: string | undefined;

  const pathSpecArgs = scope ? ["--", scope] : ["--"];
  const scopeArgs = scope ? ["--", scope] : [];
  let diffArgs: string[];
  if (isUncommitted) {
    diffArgs = ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "HEAD", "-U0", ...pathSpecArgs];
  } else if (isStaged) {
    diffArgs = ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--cached", "-U0", ...pathSpecArgs];
  } else if (cleanSource.includes("..")) {
    const parts = cleanSource.split(/\.{2,3}/);
    baseRef = parts[0] || "HEAD";
    afterRef = parts[1] || "HEAD";
    afterMode = "ref";
    diffArgs = ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "-U0", "--end-of-options", cleanSource, ...pathSpecArgs];
  } else {
    baseRef = cleanSource;
    diffArgs = ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "-U0", "--end-of-options", cleanSource, ...pathSpecArgs];
  }

  const nameStatusArgs = isUncommitted
    ? ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "HEAD", "--name-status", ...pathSpecArgs]
    : isStaged
      ? ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--cached", "--name-status", ...pathSpecArgs]
      : ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--name-status", "--end-of-options", cleanSource, ...pathSpecArgs];

  const [nsRes, u0Res, untrackedRes] = await Promise.all([
    execGit(repoRoot, nameStatusArgs),
    execGit(repoRoot, diffArgs),
    isUncommitted && includeUntracked
      ? execGit(repoRoot, ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", ...scopeArgs])
      : Promise.resolve({ ok: true, stdout: "", stderr: "" }),
  ]);

  const hunksByFile = u0Res.ok ? parseUnifiedDiffHunks(u0Res.stdout) : new Map<string, Array<[number, number]>>();
  const files: ChangedFileInfo[] = [];
  const seen = new Set<string>();

  if (nsRes.ok) {
    for (const line of nsRes.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const cols = trimmed.split("\t");
      const status = cols[0] ?? "M";
      const filePath = (status.startsWith("R") || status.startsWith("C")) ? (cols[2] ?? cols[1] ?? "") : (cols[1] ?? "");
      if (!filePath || seen.has(filePath)) continue;
      seen.add(filePath);
      files.push({ path: filePath, status: status[0] ?? "M", ranges: hunksByFile.get(filePath) ?? [] });
    }
  }

  const untracked: string[] = [];
  if (isUncommitted && includeUntracked && untrackedRes.ok) {
    for (const line of untrackedRes.stdout.split("\n")) {
      const p = line.trim();
      if (!p) continue;
      untracked.push(p);
      if (!seen.has(p)) {
        seen.add(p);
        files.push({ path: p, status: "?", untracked: true, ranges: [[1, 10_000]] });
      }
    }
  }

  return { files, untracked, baseRef, afterMode, afterRef };
}

function classifySideEffects(relPath: string, content: string): { skip: boolean; reason?: BehavioralSkippedModule["reason"]; detail?: string } {
  const ext = extname(relPath).toLowerCase();
  if (ext === ".tsx" || ext === ".jsx") {
    if (REACT_UI_RE.test(content)) {
      return { skip: true, reason: "ui_module", detail: "React/JSX UI component module" };
    }
  }
  if (ext === ".py") {
    if (PY_SIDE_EFFECT_RE.test(content)) {
      return { skip: true, reason: "side_effectful", detail: "imports OS/IO/subprocess Python module" };
    }
    return { skip: false };
  }
  if (JS_TS_EXTS.has(ext)) {
    const importMatches = content.matchAll(/(?:import|export)\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"\n]+)['"]|require\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g);
    for (const m of importMatches) {
      const spec = m[1] || m[2] || "";
      if (SIDE_EFFECT_IMPORT_RE.test(spec)) {
        return { skip: true, reason: "side_effectful", detail: `imports side-effectful module '${spec}'` };
      }
    }
    if (SIDE_EFFECT_CALL_RE.test(content)) {
      return { skip: true, reason: "side_effectful", detail: "invokes filesystem, process, network, or DOM side effects" };
    }
    return { skip: false };
  }
  return { skip: true, reason: "non_code", detail: `unsupported extension '${ext || "none"}'` };
}

function spansOverlap(aStart: number, aEnd: number, ranges: Array<[number, number]>): boolean {
  if (ranges.length === 0) return true;
  return ranges.some(([rStart, rEnd]) => aStart <= rEnd && aEnd >= rStart);
}

interface ExtractedExportInfo {
  name: string;
  arity: number;
  startLine: number;
  endLine: number;
  changed: boolean;
}

interface ExtractedExportsReport {
  exports: ExtractedExportInfo[];
  statefulClasses: string[];
}

function extractJsTsExports(
  relPath: string,
  content: string,
  changedRanges: Array<[number, number]>,
): ExtractedExportsReport {
  const ts = loadTypeScript();
  const out: ExtractedExportInfo[] = [];
  const statefulClasses: string[] = [];
  if (!ts) {
    // Fallback regex if typescript is somehow unavailable
    const re = /export\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)/g;
    for (const m of content.matchAll(re)) {
      const name = m[1]!;
      const params = (m[2] ?? "").trim();
      const arity = params ? params.split(",").filter(Boolean).length : 0;
      const line = content.slice(0, m.index ?? 0).split("\n").length;
      out.push({ name, arity, startLine: line, endLine: line + 10, changed: spansOverlap(line, line + 10, changedRanges) });
    }
    return { exports: out, statefulClasses };
  }

  const kind = relPath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : relPath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : relPath.endsWith(".js") || relPath.endsWith(".mjs") || relPath.endsWith(".cjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, kind);

  const hasModifier = (node: TypeScriptModule.Node, kindToFind: TypeScriptModule.SyntaxKind): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return Boolean(mods?.some(m => m.kind === kindToFind));
  };

  for (const stmt of sf.statements) {
    const startLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
    const changed = spansOverlap(startLine, endLine, changedRanges);

    if (ts.isFunctionDeclaration(stmt) && stmt.name && hasModifier(stmt, ts.SyntaxKind.ExportKeyword) && stmt.body) {
      out.push({ name: stmt.name.text, arity: stmt.parameters.length, startLine, endLine, changed });
    } else if (ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          out.push({ name: decl.name.text, arity: decl.initializer.parameters.length, startLine, endLine, changed });
        }
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
      const clsName = stmt.name.text;
      let requiredCtorParams = 0;
      for (const member of stmt.members) {
        if (ts.isConstructorDeclaration(member)) {
          requiredCtorParams = member.parameters.filter(p => !p.questionToken && !p.initializer && !p.dotDotDotToken).length;
          break;
        }
      }
      let sawStatefulInstanceMethod = false;
      for (const member of stmt.members) {
        if (!ts.isMethodDeclaration(member) || !member.body) continue;
        if (hasModifier(member, ts.SyntaxKind.PrivateKeyword) || hasModifier(member, ts.SyntaxKind.ProtectedKeyword)) continue;
        if (!ts.isIdentifier(member.name)) continue;
        const mName = member.name.text;
        if (mName.startsWith("_")) continue;
        const isStatic = hasModifier(member, ts.SyntaxKind.StaticKeyword);
        const mStart = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
        const mEnd = sf.getLineAndCharacterOfPosition(member.getEnd()).line + 1;
        const mChanged = spansOverlap(mStart, mEnd, changedRanges);
        if (isStatic || requiredCtorParams === 0) {
          out.push({
            name: `${clsName}.${mName}`,
            arity: member.parameters.length,
            startLine: mStart,
            endLine: mEnd,
            changed: mChanged,
          });
        } else if (mChanged || changed) {
          sawStatefulInstanceMethod = true;
        }
      }
      if (sawStatefulInstanceMethod) {
        statefulClasses.push(clsName);
      }
    }
  }

  const changedOnly = out.filter(e => e.changed);
  return { exports: changedOnly.length > 0 ? changedOnly : out, statefulClasses };
}

function parsePythonParamList(rawParamBlock: string): Array<{ name: string; hasDefault: boolean; isVarArg: boolean }> {
  const out: Array<{ name: string; hasDefault: boolean; isVarArg: boolean }> = [];
  let depth = 0;
  let cur = "";
  const parts: string[] = [];
  for (const ch of rawParamBlock) {
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  for (const raw of parts) {
    const p = raw.trim();
    if (!p || p === "/" || p === "*") continue;
    const isVarArg = p.startsWith("*");
    const hasDefault = p.includes("=");
    const namePart = p.replace(/^\*+/, "").split(/[=:]/)[0]?.trim() ?? "";
    if (namePart) out.push({ name: namePart, hasDefault, isVarArg });
  }
  return out;
}

function extractPythonExports(
  content: string,
  changedRanges: Array<[number, number]>,
): ExtractedExportsReport {
  const lines = content.split("\n");
  const defs: ExtractedExportInfo[] = [];
  const statefulClasses: string[] = [];

  // Helper to parse a possibly multiline `def name(...):` starting at `startIdx`
  const readDefSignature = (startIdx: number): { name: string; paramsRaw: string; sigEndIdx: number } | undefined => {
    const m = /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(lines[startIdx]!);
    if (!m) return undefined;
    const name = m[1]!;
    let buf = lines[startIdx]!.slice(m[0].length);
    let depth = 1;
    let sigEndIdx = startIdx;
    let collected = "";
    const scanChunk = (chunk: string): boolean => {
      for (let k = 0; k < chunk.length; k++) {
        const ch = chunk[k]!;
        if (ch === "#") break;
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) {
            collected += chunk.slice(0, k);
            return true;
          }
        }
      }
      collected += chunk + "\n";
      return false;
    };
    if (!scanChunk(buf)) {
      for (let j = startIdx + 1; j < Math.min(lines.length, startIdx + 20); j++) {
        sigEndIdx = j;
        if (scanChunk(lines[j]!)) break;
      }
    }
    if (depth !== 0) return undefined;
    return { name, paramsRaw: collected, sigEndIdx };
  };

  // Track top-level classes and their methods
  interface PyClassCtx {
    name: string;
    indent: number;
    startLine: number;
    endLine: number;
    requiredInitParams: number;
    methods: Array<{ name: string; arity: number; startLine: number; endLine: number; isStaticOrClass: boolean; changed: boolean }>;
  }

  let activeClass: PyClassCtx | undefined;
  const classes: PyClassCtx[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;

    if (activeClass && indent <= activeClass.indent && !trimmed.startsWith("@")) {
      activeClass = undefined;
    }

    const clsMatch = /^class\s+([A-Za-z][A-Za-z0-9_]*)\b/.exec(line);
    if (clsMatch && indent === 0) {
      let endLine = i + 1;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]!;
        if (l.trim() && !/^\s/.test(l)) break;
        endLine = j + 1;
      }
      activeClass = {
        name: clsMatch[1]!,
        indent: 0,
        startLine: i + 1,
        endLine,
        requiredInitParams: 0,
        methods: [],
      };
      classes.push(activeClass);
      continue;
    }

    // Top-level `def`
    if (indent === 0 && /^(?:async\s+)?def\s+/.test(line)) {
      const sig = readDefSignature(i);
      if (!sig) continue;
      const startLine = i + 1;
      let endLine = sig.sigEndIdx + 1;
      for (let j = sig.sigEndIdx + 1; j < lines.length; j++) {
        const l = lines[j]!;
        if (l.trim() && !/^\s/.test(l)) break;
        endLine = j + 1;
      }
      if (!sig.name.startsWith("_")) {
        const params = parsePythonParamList(sig.paramsRaw).filter(p => !p.isVarArg);
        defs.push({
          name: sig.name,
          arity: params.length,
          startLine,
          endLine,
          changed: spansOverlap(startLine, endLine, changedRanges),
        });
      }
      i = sig.sigEndIdx;
      continue;
    }

    // Class method `def`
    if (activeClass && indent > activeClass.indent && /^\s+(?:async\s+)?def\s+/.test(line)) {
      const sig = readDefSignature(i);
      if (!sig) continue;
      const startLine = i + 1;
      let endLine = sig.sigEndIdx + 1;
      for (let j = sig.sigEndIdx + 1; j < lines.length; j++) {
        const l = lines[j]!;
        const lTrim = l.trim();
        if (lTrim && !lTrim.startsWith("#") && (l.length - l.trimStart().length) <= indent) break;
        endLine = j + 1;
      }
      const params = parsePythonParamList(sig.paramsRaw);
      // Inspect preceding decorator lines (`@staticmethod` / `@classmethod`)
      let isStaticOrClass = false;
      for (let d = i - 1; d >= Math.max(0, i - 4); d--) {
        const dt = lines[d]!.trim();
        if (!dt) continue;
        if (dt.startsWith("@staticmethod") || dt.startsWith("@classmethod")) {
          isStaticOrClass = true;
          break;
        }
        if (!dt.startsWith("@")) break;
      }
      if (sig.name === "__init__") {
        const nonSelf = params.filter((p, idx) => !(idx === 0 && p.name === "self"));
        activeClass.requiredInitParams = nonSelf.filter(p => !p.hasDefault && !p.isVarArg).length;
      } else if (!sig.name.startsWith("_")) {
        const effectiveParams = params.filter((p, idx) => !(idx === 0 && (p.name === "self" || p.name === "cls")) && !p.isVarArg);
        activeClass.methods.push({
          name: sig.name,
          arity: effectiveParams.length,
          startLine,
          endLine,
          isStaticOrClass,
          changed: spansOverlap(startLine, endLine, changedRanges),
        });
      }
      i = sig.sigEndIdx;
    }
  }

  for (const cls of classes) {
    let hasUnprobeableChanged = false;
    for (const m of cls.methods) {
      if (m.isStaticOrClass || cls.requiredInitParams === 0) {
        defs.push({
          name: `${cls.name}.${m.name}`,
          arity: m.arity,
          startLine: m.startLine,
          endLine: m.endLine,
          changed: m.changed,
        });
      } else if (m.changed || spansOverlap(cls.startLine, cls.endLine, changedRanges)) {
        hasUnprobeableChanged = true;
      }
    }
    if (hasUnprobeableChanged) {
      statefulClasses.push(cls.name);
    }
  }

  const changedOnly = defs.filter(d => d.changed);
  return { exports: changedOnly.length > 0 ? changedOnly : defs, statefulClasses };
}

function extractLiteralValueFromTsNode(ts: typeof TypeScriptModule, node: TypeScriptModule.Expression): { ok: true; value: unknown } | { ok: false } {
  if (ts.isNumericLiteral(node)) return { ok: true, value: Number(node.text) };
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { ok: true, value: node.text };
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { ok: true, value: true };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { ok: true, value: false };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { ok: true, value: null };
  if (ts.isIdentifier(node)) {
    if (node.text === "undefined") return { ok: true, value: undefined };
    if (node.text === "NaN") return { ok: true, value: NaN };
    if (node.text === "Infinity") return { ok: true, value: Infinity };
    return { ok: false };
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const inner = extractLiteralValueFromTsNode(ts, node.operand);
    if (inner.ok && typeof inner.value === "number") return { ok: true, value: -inner.value };
    return { ok: false };
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.PlusToken) {
    const inner = extractLiteralValueFromTsNode(ts, node.operand);
    if (inner.ok && typeof inner.value === "number") return { ok: true, value: +inner.value };
    return { ok: false };
  }
  if (ts.isArrayLiteralExpression(node) && node.elements.length <= 8) {
    const arr: unknown[] = [];
    for (const el of node.elements) {
      if (ts.isSpreadElement(el)) return { ok: false };
      const parsed = extractLiteralValueFromTsNode(ts, el);
      if (!parsed.ok) return { ok: false };
      arr.push(parsed.value);
    }
    return { ok: true, value: arr };
  }
  if (ts.isObjectLiteralExpression(node) && node.properties.length <= 6) {
    const obj: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) return { ok: false };
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name) ? prop.name.text : undefined;
      if (!key) return { ok: false };
      const parsed = extractLiteralValueFromTsNode(ts, prop.initializer);
      if (!parsed.ok) return { ok: false };
      obj[key] = parsed.value;
    }
    return { ok: true, value: obj };
  }
  return { ok: false };
}

function mineAstLiteralSeedsJsTs(
  repoRoot: string,
  targetAbs: string,
  exportNames: Set<string>,
): Map<string, unknown[][]> {
  const result = new Map<string, unknown[][]>();
  const ts = loadTypeScript();
  if (!ts || exportNames.size === 0) return result;

  const scanPaths = new Set<string>([targetAbs]);
  const siblingTest = findSiblingTestFile(repoRoot, targetAbs, repoRoot);
  if (siblingTest) scanPaths.add(resolve(repoRoot, siblingTest));
  const importers = findDirectImportersFast(repoRoot, targetAbs, repoRoot, { deadlineMs: 40 });
  for (const imp of importers.slice(0, 8)) {
    scanPaths.add(resolve(repoRoot, imp));
  }

  for (const absPath of scanPaths) {
    if (!existsSync(absPath)) continue;
    let text: string;
    try {
      const st = statSync(absPath);
      if (!st.isFile() || st.size > MAX_SOURCE_BYTES) continue;
      text = readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    const sf = ts.createSourceFile(absPath, text, ts.ScriptTarget.Latest, false);
    const visit = (node: TypeScriptModule.Node) => {
      if (ts.isCallExpression(node)) {
        const calleeName = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : undefined;
        if (calleeName && exportNames.has(calleeName) && node.arguments.length <= 5) {
          const parsedArgs: unknown[] = [];
          let allLiteral = true;
          for (const arg of node.arguments) {
            const p = extractLiteralValueFromTsNode(ts, arg);
            if (!p.ok) { allLiteral = false; break; }
            parsedArgs.push(p.value);
          }
          if (allLiteral) {
            let list = result.get(calleeName);
            if (!list) { list = []; result.set(calleeName, list); }
            if (list.length < 12) list.push(parsedArgs);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return result;
}

function buildSeedsForExport(
  arity: number,
  astSeeds: unknown[][],
): Array<{ args: unknown[]; source: "ast_seed" | "boundary" }> {
  const out: Array<{ args: unknown[]; source: "ast_seed" | "boundary" }> = [];
  const seen = new Set<string>();
  const add = (args: unknown[], source: "ast_seed" | "boundary") => {
    if (out.length >= MAX_SEEDS_PER_EXPORT) return;
    const key = JSON.stringify(args.map(encodeArgForTransport));
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ args, source });
  };

  // AST-mined literal call-site seeds first (highest signal!)
  for (const s of astSeeds) add(s, "ast_seed");

  // Canonical boundary inputs
  const singleBoundaries: unknown[] = [0, -0, 1, -1, "", " ", null, undefined, [], {}];
  if (arity <= 0) {
    add([], "boundary");
  } else if (arity === 1) {
    for (const v of singleBoundaries) add([v], "boundary");
  } else {
    // 2+ parameters: pair key boundary vectors cleanly
    const pairs: unknown[][] = [
      [0, 0],
      [-0, 0],
      [0, -0],
      [-0, -0],
      [1, 1],
      [1, -1],
      [-1, 1],
      ["", ""],
      [" ", "a"],
      [null, null],
      [undefined, undefined],
      [[], []],
      [{}, {}],
    ];
    for (const pair of pairs) {
      const padded = [...pair];
      while (padded.length < arity) padded.push(0);
      add(padded.slice(0, arity), "boundary");
    }
    // Also test single-argument calls in case trailing parameters are optional
    for (const v of [0, -0, 1, -1, "", null, undefined]) {
      add([v], "boundary");
    }
  }
  return out;
}

function buildNodeProbeHarnessScript(): string {
  return `import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

const planPath = process.argv[2];
const plan = JSON.parse(readFileSync(planPath, "utf8"));

function decodeArg(v) {
  if (v && typeof v === "object" && !Array.isArray(v) && typeof v.__jtag === "string") {
    if (v.__jtag === "undefined") return undefined;
    if (v.__jtag === "-0") return -0;
    if (v.__jtag === "NaN") return NaN;
    if (v.__jtag === "Infinity") return Infinity;
    if (v.__jtag === "-Infinity") return -Infinity;
  }
  if (Array.isArray(v)) return v.map(decodeArg);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = decodeArg(val);
    return out;
  }
  return v;
}

function describeShape(v, depth = 0) {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  const t = typeof v;
  if (t !== "object") return t;
  if (Array.isArray(v)) return \`array(\${v.length})\`;
  if (depth >= 2) return "object";
  const keys = Object.keys(v).sort().slice(0, 8);
  return \`object{\${keys.join(",")}}\`;
}

function encodeVal(v, depth = 0) {
  if (v === undefined) return { __t: "undefined" };
  if (v === null) return null;
  if (typeof v === "number") {
    if (Object.is(v, -0)) return { __t: "-0" };
    if (Number.isNaN(v)) return { __t: "NaN" };
    if (v === Infinity) return { __t: "Infinity" };
    if (v === -Infinity) return { __t: "-Infinity" };
    return v;
  }
  if (typeof v === "bigint") return { __t: "bigint", v: String(v) };
  if (typeof v === "function") return { __t: "function", name: v.name || "anonymous" };
  if (typeof v === "symbol") return { __t: "symbol", v: String(v) };
  if (typeof v !== "object") return v;
  if (depth >= 4) return "[max-depth]";
  if (Array.isArray(v)) return v.slice(0, 32).map(x => encodeVal(x, depth + 1));
  const out = {};
  for (const k of Object.keys(v).sort().slice(0, 24)) {
    out[k] = encodeVal(v[k], depth + 1);
  }
  return out;
}

function reprVal(v) {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "number") {
    if (Object.is(v, -0)) return "-0";
    return String(v);
  }
  if (typeof v === "string") return JSON.stringify(v.slice(0, 120));
  if (typeof v === "bigint") return \`\${v}n\`;
  try {
    const s = JSON.stringify(encodeVal(v));
    return s.length > 160 ? s.slice(0, 157) + "..." : s;
  } catch {
    return String(v).slice(0, 120);
  }
}

const results = {};
const modCache = new Map();

for (const job of plan.jobs) {
  const abs = resolve(process.cwd(), job.file);
  let mod = modCache.get(abs);
  if (mod === undefined) {
    try {
      mod = await import(pathToFileURL(abs).href);
      modCache.set(abs, mod);
    } catch (err) {
      mod = { __importError: err };
      modCache.set(abs, mod);
    }
  }
  const key = \`\${job.file}::\${job.exportName}\`;
  if (mod && mod.__importError) {
    results[key] = job.inputs.map(() => ({
      ok: false,
      errorName: mod.__importError?.name || "ImportError",
      errorMessage: String(mod.__importError?.message || mod.__importError).slice(0, 200),
    }));
    continue;
  }
  let fn;
  let thisArg = undefined;
  if (job.exportName.includes(".")) {
    const [clsName, methodName] = job.exportName.split(".");
    const cls = mod?.[clsName];
    if (typeof cls === "function") {
      if (typeof cls[methodName] === "function") {
        fn = cls[methodName];
        thisArg = cls;
      } else if (typeof cls.prototype?.[methodName] === "function") {
        try {
          thisArg = new cls();
          fn = thisArg[methodName];
        } catch {}
      }
    }
  } else {
    fn = mod?.[job.exportName];
  }
  if (typeof fn !== "function") {
    results[key] = job.inputs.map(() => ({ ok: false, missing: true, errorName: "MissingExport", errorMessage: \`export '\${job.exportName}' is not a function\` }));
    continue;
  }
  const outcomes = [];
  for (const rawArgs of job.inputs) {
    const args = rawArgs.map(decodeArg);
    try {
      let ret = fn.apply(thisArg, args);
      if (ret && typeof ret.then === "function") {
        ret = await Promise.race([
          ret,
          new Promise((_, rej) => setTimeout(() => rej(new Error("AsyncProbeTimeout")), 500)),
        ]);
      }
      const isNegZero = typeof ret === "number" && Object.is(ret, -0);
      const isNaNVal = typeof ret === "number" && Number.isNaN(ret);
      const canonical = JSON.stringify(encodeVal(ret));
      outcomes.push({
        ok: true,
        valueRepr: reprVal(ret),
        valueType: ret === null ? "null" : typeof ret,
        shape: describeShape(ret),
        isNegZero,
        isNaN: isNaNVal,
        canonical,
      });
    } catch (err) {
      outcomes.push({
        ok: false,
        errorName: err?.constructor?.name || err?.name || "Error",
        errorMessage: String(err?.message ?? err).slice(0, 200),
      });
    }
  }
  results[key] = outcomes;
}

process.stdout.write("__JEITO_BDIFF_JSON__" + JSON.stringify(results) + "\\n");
`;
}

function buildPythonProbeHarnessScript(): string {
  return `import importlib.util, json, math, os, sys

plan_path = sys.argv[1]
with open(plan_path, "r", encoding="utf-8") as fh:
    plan = json.load(fh)

def decode_arg(v):
    if isinstance(v, dict) and "__jtag" in v:
        t = v["__jtag"]
        if t == "undefined": return None
        if t == "-0": return -0.0
        if t == "NaN": return float("nan")
        if t == "Infinity": return float("inf")
        if t == "-Infinity": return float("-inf")
    if isinstance(v, list): return [decode_arg(x) for x in v]
    if isinstance(v, dict): return {k: decode_arg(val) for k, val in v.items()}
    return v

def is_neg_zero(v):
    return isinstance(v, float) and v == 0.0 and math.copysign(1.0, v) < 0.0

def encode_val(v, depth=0):
    if v is None: return None
    if isinstance(v, bool): return v
    if isinstance(v, float):
        if is_neg_zero(v): return {"__t": "-0"}
        if math.isnan(v): return {"__t": "NaN"}
        if math.isinf(v): return {"__t": "Infinity" if v > 0 else "-Infinity"}
        return v
    if isinstance(v, (int, str)): return v
    if depth >= 4: return "[max-depth]"
    if isinstance(v, (list, tuple)): return [encode_val(x, depth + 1) for x in v[:32]]
    if isinstance(v, dict): return {str(k): encode_val(v[k], depth + 1) for k in sorted(v.keys(), key=str)[:24]}
    return repr(v)[:120]

def describe_shape(v):
    if v is None: return "null"
    if isinstance(v, bool): return "boolean"
    if isinstance(v, (int, float)): return "number"
    if isinstance(v, str): return "string"
    if isinstance(v, (list, tuple)): return f"array({len(v)})"
    if isinstance(v, dict):
        keys = ",".join(sorted(str(k) for k in v.keys())[:8])
        return f"object{{{keys}}}"
    return type(v).__name__

results = {}
mod_cache = {}
sys.path.insert(0, os.getcwd())

for job in plan["jobs"]:
    abs_path = os.path.abspath(job["file"])
    mod = mod_cache.get(abs_path)
    if mod is None:
        try:
            spec = importlib.util.spec_from_file_location("bdiff_mod", abs_path)
            m = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(m)
            mod = m
        except Exception as exc:
            mod = exc
        mod_cache[abs_path] = mod
    key = f"{job['file']}::{job['exportName']}"
    if isinstance(mod, Exception):
        results[key] = [{"ok": False, "errorName": type(mod).__name__, "errorMessage": str(mod)[:200]} for _ in job["inputs"]]
        continue
    fn = None
    if "." in job["exportName"]:
        cls_name, method_name = job["exportName"].split(".", 1)
        cls_obj = getattr(mod, cls_name, None)
        if cls_obj is not None:
            raw_attr = getattr(cls_obj, method_name, None)
            if callable(raw_attr):
                try:
                    inst = cls_obj()
                    cand = getattr(inst, method_name, None)
                    fn = cand if callable(cand) else raw_attr
                except Exception:
                    fn = raw_attr
    else:
        fn = getattr(mod, job["exportName"], None)
    if not callable(fn):
        results[key] = [{"ok": False, "missing": True, "errorName": "MissingExport", "errorMessage": f"export '{job['exportName']}' is not callable"} for _ in job["inputs"]]
        continue
    outcomes = []
    for raw_args in job["inputs"]:
        args = [decode_arg(a) for a in raw_args]
        try:
            ret = fn(*args)
            negz = is_neg_zero(ret)
            nanv = isinstance(ret, float) and math.isnan(ret)
            outcomes.append({
                "ok": True,
                "valueRepr": "-0" if negz else repr(ret)[:160],
                "valueType": type(ret).__name__,
                "shape": describe_shape(ret),
                "isNegZero": negz,
                "isNaN": nanv,
                "canonical": json.dumps(encode_val(ret), sort_keys=True),
            })
        except Exception as exc:
            outcomes.append({
                "ok": False,
                "errorName": type(exc).__name__,
                "errorMessage": str(exc)[:200],
            })
    results[key] = outcomes

sys.stdout.write("__JEITO_BDIFF_JSON__" + json.dumps(results) + "\\n")
`;
}

function parseProbeJsonOutput(output: string): Record<string, EncodedOutcome[]> | undefined {
  const marker = "__JEITO_BDIFF_JSON__";
  const idx = output.lastIndexOf(marker);
  if (idx < 0) return undefined;
  const line = output.slice(idx + marker.length).split("\n")[0]?.trim();
  if (!line) return undefined;
  try {
    return JSON.parse(line) as Record<string, EncodedOutcome[]>;
  } catch {
    return undefined;
  }
}

function outcomesDiffer(h: EncodedOutcome, w: EncodedOutcome): {
  differs: boolean;
  kind?: BehavioralSeedDelta["kind"];
  severity?: BehavioralSeedDelta["severity"];
} {
  if (h.ok && w.missing) {
    return { differs: true, kind: "export_removed", severity: "regression" };
  }
  if (!h.ok && !w.ok) {
    if (h.missing && w.missing) return { differs: false };
    if (h.errorName !== w.errorName) {
      return { differs: true, kind: "throw_class_delta", severity: "regression" };
    }
    return { differs: false };
  }
  if (h.ok && !w.ok) {
    return { differs: true, kind: "throw_regression", severity: "regression" };
  }
  if (!h.ok && w.ok) {
    // Missing in HEAD (new export) -> don't call it throw_fixed
    if (h.missing) return { differs: false };
    return { differs: true, kind: "throw_fixed", severity: "verified_delta" };
  }
  // Both ok:
  if (h.canonical === w.canonical) return { differs: false };

  // Detect -0 <-> +0 collateral shift (`Object.is` divergence where numeric value is 0 on both sides)
  const hIsZero = h.valueRepr === "0" || h.valueRepr === "-0" || h.isNegZero === true;
  const wIsZero = w.valueRepr === "0" || w.valueRepr === "-0" || w.isNegZero === true;
  if (hIsZero && wIsZero && Boolean(h.isNegZero) !== Boolean(w.isNegZero)) {
    return { differs: true, kind: "neg_zero_shift", severity: "collateral_shift" };
  }
  if (Boolean(h.isNaN) !== Boolean(w.isNaN)) {
    return { differs: true, kind: "return_shape_delta", severity: "collateral_shift" };
  }
  if (h.shape !== w.shape) {
    return { differs: true, kind: "return_shape_delta", severity: "collateral_shift" };
  }
  return { differs: true, kind: "value_delta", severity: "verified_delta" };
}

function generateDdminCandidates(args: unknown[]): unknown[][] {
  const candidates: unknown[][] = [];
  const seen = new Set<string>();
  const add = (next: unknown[]) => {
    const key = JSON.stringify(next.map(encodeArgForTransport));
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(next);
  };

  for (let i = 0; i < args.length; i++) {
    const v = args[i];
    if (typeof v === "string" && v.length > 1) {
      const mid = Math.floor(v.length / 2);
      add([...args.slice(0, i), "", ...args.slice(i + 1)]);
      add([...args.slice(0, i), v.slice(0, mid), ...args.slice(i + 1)]);
      add([...args.slice(0, i), v.slice(mid), ...args.slice(i + 1)]);
      add([...args.slice(0, i), v[0]!, ...args.slice(i + 1)]);
      add([...args.slice(0, i), v[v.length - 1]!, ...args.slice(i + 1)]);
    } else if (Array.isArray(v) && v.length > 1) {
      const mid = Math.floor(v.length / 2);
      add([...args.slice(0, i), [], ...args.slice(i + 1)]);
      add([...args.slice(0, i), v.slice(0, mid), ...args.slice(i + 1)]);
      add([...args.slice(0, i), v.slice(mid), ...args.slice(i + 1)]);
      for (const el of v.slice(0, 4)) {
        add([...args.slice(0, i), [el], ...args.slice(i + 1)]);
      }
    } else if (typeof v === "number" && Number.isFinite(v) && Math.abs(v) > 1) {
      add([...args.slice(0, i), 0, ...args.slice(i + 1)]);
      add([...args.slice(0, i), v < 0 ? -1 : 1, ...args.slice(i + 1)]);
    }
  }
  return candidates.slice(0, 10);
}

function formatOutcome(o: EncodedOutcome): string {
  if (o.ok) return o.valueRepr ?? "undefined";
  if (o.missing) return "missing export";
  return `throws ${o.errorName ?? "Error"}${o.errorMessage ? `(${o.errorMessage.slice(0, 80)})` : ""}`;
}

async function runNodeProbeInWorld(
  worldId: string,
  harnessRel: string,
  planRel: string,
  signal?: AbortSignal,
): Promise<Record<string, EncodedOutcome[]> | undefined> {
  // Defense-in-depth: Node `--permission --allow-fs-read='*'` blocks all fs writes & child_process
  // inside the CoW world in addition to macOS `sandbox-exec` read-only parent protection!
  const permCmd = `node --permission --allow-fs-read='*' ${JSON.stringify(harnessRel)} ${JSON.stringify(planRel)}`;
  let run = await runInWorld({ worldId, command: permCmd, timeoutMs: PROBE_RUN_TIMEOUT_MS, signal });
  let parsed = parseProbeJsonOutput(run.output);
  // Only fall back when Node itself rejects `--permission` as an unknown/bad CLI option;
  // NEVER disable `--permission` on runtime `ERR_ACCESS_DENIED` sandbox blocks!
  if (!parsed && /(?:bad|unknown) option:.*--permission/i.test(run.output) && !/ERR_ACCESS_DENIED/i.test(run.output)) {
    const fallbackCmd = `node ${JSON.stringify(harnessRel)} ${JSON.stringify(planRel)}`;
    run = await runInWorld({ worldId, command: fallbackCmd, timeoutMs: PROBE_RUN_TIMEOUT_MS, signal });
    parsed = parseProbeJsonOutput(run.output);
  }
  return parsed;
}

async function runPythonProbeInWorld(
  worldId: string,
  harnessRel: string,
  planRel: string,
  signal?: AbortSignal,
): Promise<Record<string, EncodedOutcome[]> | undefined> {
  const cmd = `python3 ${JSON.stringify(harnessRel)} ${JSON.stringify(planRel)}`;
  const run = await runInWorld({ worldId, command: cmd, timeoutMs: PROBE_RUN_TIMEOUT_MS, signal });
  return parseProbeJsonOutput(run.output);
}

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function renderBehavioralDiffReport(
  data: BehavioralDiffData,
  sourceLabelText: string,
  baseLabel = "HEAD",
  afterLabel = "WORKTREE",
): string {
  const lines: string[] = [
    `Behavioral diff — ${sourceLabelText} (${data.changedFiles.length} changed file(s), ${data.probedExports.length} export(s) probed · ${data.elapsedMs.toFixed(0)}ms)`,
  ];

  // 1. Verified deltas
  const testFixed = data.tier1Tests.verdict === "fixed";
  if (data.verifiedDeltas.length > 0 || testFixed) {
    lines.push("");
    lines.push("✅ Changed exports with verified deltas:");
    for (const d of data.verifiedDeltas.slice(0, 12)) {
      const inp = d.minimalInput && d.minimalInput !== d.input
        ? `${d.minimalInput} (ddmin from ${d.input})`
        : d.input;
      lines.push(`  - ${d.file}::${d.exportName}${inp}: ${baseLabel} ${d.headOutcome} → ${afterLabel} ${d.worktreeOutcome}`);
    }
    if (testFixed && data.tier1Tests.command) {
      lines.push(`  - Tier-1 tests (${data.tier1Tests.command}): ${baseLabel} FAIL → ${afterLabel} PASS`);
    }
  }

  // 2. Broken existing tests / regressions
  const testRegression = data.tier1Tests.verdict === "regression";
  if (data.regressions.length > 0 || testRegression) {
    lines.push("");
    lines.push("❌ Broken existing tests / regressions:");
    if (testRegression && data.tier1Tests.command) {
      lines.push(`  - Tier-1 test regression (${data.tier1Tests.command}): ${baseLabel} PASS (exit 0) → ${afterLabel} FAIL (exit ${data.tier1Tests.worktreeExitCode ?? "err"})`);
      if (data.tier1Tests.worktreeOutput) {
        const snippet = stripAnsi(data.tier1Tests.worktreeOutput).split("\n").filter(Boolean).slice(-4).join(" | ").slice(0, 220);
        if (snippet) lines.push(`    output: ${snippet}`);
      }
    }
    for (const r of data.regressions.slice(0, 12)) {
      const inp = r.minimalInput && r.minimalInput !== r.input
        ? `${r.minimalInput} (ddmin from ${r.input})`
        : r.input;
      lines.push(`  - [${r.kind}] ${r.file}::${r.exportName}${inp}: ${baseLabel} ${r.headOutcome} → ${afterLabel} ${r.worktreeOutcome}`);
    }
  }

  // 3. Collateral edge-case shifts
  if (data.collateralShifts.length > 0) {
    lines.push("");
    lines.push("⚠ Unrequested collateral edge-case shifts:");
    for (const c of data.collateralShifts.slice(0, 12)) {
      const inp = c.minimalInput && c.minimalInput !== c.input
        ? `${c.minimalInput} (ddmin from ${c.input})`
        : c.input;
      const tag = c.kind === "neg_zero_shift" ? "-0/+0 Object.is shift" : c.kind;
      lines.push(`  - [${tag}] ${c.file}::${c.exportName}${inp}: ${baseLabel} ${c.headOutcome} → ${afterLabel} ${c.worktreeOutcome}`);
    }
  }

  // 4. Tier-1 affected tests status (when not already highlighted above)
  if (data.tier1Tests.verdict === "still_passing") {
    lines.push("");
    lines.push(`✅ Tier-1 affected tests (${data.tier1Tests.tests.length}): PASS on both ${baseLabel} and ${afterLabel} (${data.tier1Tests.command})`);
  } else if (data.tier1Tests.verdict === "still_failing") {
    lines.push("");
    lines.push(`⚠ Tier-1 affected tests (${data.tier1Tests.tests.length}): FAIL on both ${baseLabel} and ${afterLabel} (${data.tier1Tests.command})`);
  } else if (data.tier1Tests.verdict === "timed_out") {
    lines.push("");
    lines.push(`⚠ Tier-1 affected tests timed out within budget (${data.tier1Tests.command ?? "unknown"})`);
  }

  // 5. Skipped side-effectful / UI modules
  if (data.skippedModules.length > 0) {
    lines.push("");
    lines.push("○ Side-effectful / UI modules skipped from direct export probing:");
    for (const s of data.skippedModules.slice(0, 12)) {
      const cov = s.coveredByTier1Tests ? "covered by Tier-1 tests" : "not directly probed";
      lines.push(`  - ${s.file} (${s.reason}: ${s.detail}; ${cov})`);
    }
  }

  if (
    data.verifiedDeltas.length === 0
    && data.regressions.length === 0
    && data.collateralShifts.length === 0
    && data.skippedModules.length === 0
    && data.changedFiles.length === 0
  ) {
    lines.push("No modified files detected for behavioral comparison.");
  } else if (
    data.verifiedDeltas.length === 0
    && data.regressions.length === 0
    && data.collateralShifts.length === 0
    && data.probedExports.length > 0
  ) {
    lines.push("");
    if (data.tier1Tests.verdict === "regression" || data.tier1Tests.verdict === "still_failing") {
      lines.push(`○ Direct seed probing saw no additional deltas across ${data.probedExports.length} probed export(s); see Tier-1 test failure above.`);
    } else {
      lines.push(`✅ All ${data.probedExports.length} probed export(s) produced identical outcomes across ${baseLabel} and ${afterLabel}.`);
    }
  }

  return redactText(lines.join("\n"));
}

export async function computeBehavioralDiff(options: BehavioralDiffOptions): Promise<BehavioralDiffResult> {
  const started = performance.now();
  const emptyTier1: BehavioralTestComparison = {
    tests: [],
    headPassed: null,
    worktreePassed: null,
    headExitCode: null,
    worktreeExitCode: null,
    timedOut: false,
    verdict: "no_tests",
  };
  const srcCheck = validateBehavioralDiffSource(options.source);
  if (!srcCheck.ok) {
    const behavior: BehavioralDiffData = {
      changedFiles: [],
      probedExports: [],
      verifiedDeltas: [],
      regressions: [],
      collateralShifts: [],
      skippedModules: [],
      tier1Tests: emptyTier1,
      elapsedMs: Number((performance.now() - started).toFixed(2)),
      complete: false,
    };
    return {
      ok: false,
      status: "error",
      changed: [],
      behavior,
      complete: false,
      text: `ERROR: ${srcCheck.error}`,
      error: srcCheck.error,
    };
  }

  const rawRoot = resolve(options.root);
  const canonRoot = (() => { try { return canonicalExistingPath(rawRoot); } catch { return rawRoot; } })();
  const repoRoot = detectProjectRoot(canonRoot).root;
  const canonRepoRoot = (() => { try { return canonicalExistingPath(repoRoot); } catch { return repoRoot; } })();

  const testBudgetMs = Math.max(500, Math.min(15_000, options.testBudgetMs ?? DEFAULT_TEST_BUDGET_MS));
  const includeUntracked = options.includeUntracked !== false && (!srcCheck.source || srcCheck.source === "uncommitted");

  const { files: changedInfos, untracked, baseRef, afterMode, afterRef } = await collectChangedFiles(
    canonRepoRoot,
    srcCheck.source,
    options.scope,
    includeUntracked,
  );

  const changedFiles = changedInfos.map(f => f.path);
  if (changedInfos.length === 0) {
    const behavior: BehavioralDiffData = {
      changedFiles: [],
      probedExports: [],
      verifiedDeltas: [],
      regressions: [],
      collateralShifts: [],
      skippedModules: [],
      tier1Tests: emptyTier1,
      elapsedMs: Number((performance.now() - started).toFixed(2)),
      complete: true,
    };
    const text = renderBehavioralDiffReport(behavior, options.source ?? "uncommitted");
    return { ok: true, status: "success", changed: [], untrackedFiles: untracked, behavior, complete: true, text };
  }

  // Discover Tier-1 affected tests (combining graph oracle + direct sibling tests for cold repos)
  const prodTargets: AffectedTestTarget[] = changedInfos
    .filter(f => !isTestLikePath(f.path))
    .map(f => ({ path: f.path, ranges: f.ranges }));

  const affectedRes = await findAffectedTests({
    cwd: canonRepoRoot,
    targets: prodTargets.length > 0 ? prodTargets : changedInfos.map(f => ({ path: f.path, ranges: f.ranges })),
    signal: options.signal,
  }).catch(() => undefined);

  const tier1Entries: AffectedTestEntry[] = [];
  const seenTestPaths = new Set<string>();
  for (const t of affectedRes?.allTests ?? []) {
    if (t.tier <= 2 && !seenTestPaths.has(t.path)) {
      seenTestPaths.add(t.path);
      tier1Entries.push(t);
    }
  }
  // Ensure direct sibling test files are always included even on cold repos without graph.sqlite
  for (const cf of changedInfos) {
    if (isTestLikePath(cf.path)) {
      if (!seenTestPaths.has(cf.path)) {
        seenTestPaths.add(cf.path);
        tier1Entries.push({ path: cf.path, tier: 1, hops: 0, reason: "modified_test_file" });
      }
      continue;
    }
    const abs = resolve(canonRepoRoot, cf.path);
    if (!existsSync(abs)) continue;
    const sib = findSiblingTestFile(canonRepoRoot, abs, canonRepoRoot);
    if (sib) {
      const sibRel = relative(canonRepoRoot, resolve(canonRepoRoot, sib)).replace(/\\/g, "/");
      if (!seenTestPaths.has(sibRel)) {
        seenTestPaths.add(sibRel);
        tier1Entries.push({ path: sibRel, tier: 1, hops: 1, reason: "sibling_test" });
      }
    }
  }
  const synthesized = tier1Entries.length > 0
    ? synthesizeTestRunnerCommand(canonRepoRoot, canonRepoRoot, tier1Entries)
    : {};
  const tier1TestPaths = tier1Entries.map(t => t.path);
  const tier1TestCommand = affectedRes?.command ?? synthesized.command;
  const tier1TestRunner = affectedRes?.runner ?? synthesized.runner;

  // Analyze modified code files for pure exports vs side-effectful / UI modules
  const skippedModules: BehavioralSkippedModule[] = [];
  const exportTargets: ExportTarget[] = [];

  const prodCodeFiles = changedInfos
    .filter(f => f.status !== "D" && !isTestLikePath(f.path))
    .slice(0, MAX_FILES_TO_PROBE);

  for (const cf of prodCodeFiles) {
    const ext = extname(cf.path).toLowerCase();
    const isJsTs = JS_TS_EXTS.has(ext);
    const isPy = ext === ".py";
    if (!isJsTs && !isPy) continue;

    let content: string | null = null;
    if (afterMode === "worktree") {
      const abs = resolve(canonRepoRoot, cf.path);
      if (!existsSync(abs)) continue;
      try {
        const st = statSync(abs);
        if (!st.isFile() || st.size > MAX_SOURCE_BYTES) continue;
        content = readFileSync(abs, "utf8");
      } catch {
        continue;
      }
    } else if (afterMode === "staged") {
      content = await readGitIndexFile(canonRepoRoot, cf.path);
    } else if (afterRef) {
      content = await readGitRefFile(canonRepoRoot, afterRef, cf.path);
    }
    if (content === null) continue;

    const sideEffect = classifySideEffects(cf.path, content);
    if (sideEffect.skip) {
      const sib = findSiblingTestFile(canonRepoRoot, resolve(canonRepoRoot, cf.path), canonRepoRoot);
      const covered = Boolean(
        tier1TestPaths.length > 0
        && (sib && tier1TestPaths.some(p => p.endsWith(basename(sib)))),
      );
      skippedModules.push({
        file: cf.path,
        reason: sideEffect.reason ?? "side_effectful",
        detail: sideEffect.detail ?? "side-effectful module",
        coveredByTier1Tests: covered,
      });
      continue;
    }

    // Also inspect HEAD version exports so removed exports are detected!
    const headContent = cf.untracked ? null : await readGitRefFile(canonRepoRoot, baseRef, cf.path);
    const afterReport = isJsTs
      ? extractJsTsExports(cf.path, content, cf.ranges)
      : extractPythonExports(content, cf.ranges);
    const afterExports = afterReport.exports;
    const headExports = headContent
      ? (isJsTs ? extractJsTsExports(cf.path, headContent, [[1, 100_000]]).exports : extractPythonExports(headContent, [[1, 100_000]]).exports)
      : [];

    const byName = new Map<string, { name: string; arity: number; startLine: number; endLine: number }>();
    for (const e of afterExports) byName.set(e.name, e);
    // Include any export that existed in HEAD and disappeared in Worktree!
    const afterAllNames = new Set(
      (isJsTs ? extractJsTsExports(cf.path, content, [[1, 100_000]]).exports : extractPythonExports(content, [[1, 100_000]]).exports).map(e => e.name),
    );
    for (const he of headExports) {
      if (!afterAllNames.has(he.name) && !byName.has(he.name)) {
        byName.set(he.name, he);
      }
    }

    if (byName.size === 0 && afterReport.statefulClasses.length > 0) {
      const sib = findSiblingTestFile(canonRepoRoot, resolve(canonRepoRoot, cf.path), canonRepoRoot);
      const covered = Boolean(
        tier1TestPaths.length > 0
        && (sib && tier1TestPaths.some(p => p.endsWith(basename(sib)))),
      );
      skippedModules.push({
        file: cf.path,
        reason: "stateful_class",
        detail: `stateful class(es) require constructor arguments: ${afterReport.statefulClasses.join(", ")}`,
        coveredByTier1Tests: covered,
      });
      continue;
    }

    const seedLookupNames = new Set<string>();
    for (const name of byName.keys()) {
      seedLookupNames.add(name);
      if (name.includes(".")) seedLookupNames.add(name.split(".")[1]!);
    }
    const rawMinedSeeds = isJsTs
      ? mineAstLiteralSeedsJsTs(canonRepoRoot, resolve(canonRepoRoot, cf.path), seedLookupNames)
      : new Map<string, unknown[][]>();
    const minedSeeds = new Map<string, unknown[][]>();
    for (const name of byName.keys()) {
      const direct = rawMinedSeeds.get(name) ?? [];
      const methodOnly = name.includes(".") ? (rawMinedSeeds.get(name.split(".")[1]!) ?? []) : [];
      if (direct.length > 0 || methodOnly.length > 0) {
        minedSeeds.set(name, [...direct, ...methodOnly]);
      }
    }

    for (const exp of byName.values()) {
      if (exportTargets.length >= MAX_EXPORTS_TOTAL) break;
      exportTargets.push({
        file: cf.path,
        exportName: exp.name,
        language: isJsTs ? "js_ts" : "python",
        arity: exp.arity,
        startLine: exp.startLine,
        endLine: exp.endLine,
        seeds: buildSeedsForExport(exp.arity, minedSeeds.get(exp.name) ?? []),
      });
    }
  }

  // Prepare CoW world file overlays for HEAD (before) and Worktree/target (after)
  const nonce = randomBytes(4).toString("hex");
  const nodeHarnessRel = `.jeito-bdiff-${nonce}.mjs`;
  const nodePlanRel = `.jeito-bdiff-plan-${nonce}.json`;
  const pyHarnessRel = `.jeito-bdiff-${nonce}.py`;
  const pyPlanRel = `.jeito-bdiff-pyplan-${nonce}.json`;

  const jsJobs = exportTargets.filter(t => t.language === "js_ts");
  const pyJobs = exportTargets.filter(t => t.language === "python");

  const afterFiles: Record<string, string | null> = {};
  const headFiles: Record<string, string | null> = {};

  // Populate HEAD overrides for all changed tracked files (and delete untracked files in HEAD world)
  await Promise.all(
    changedInfos.slice(0, 40).map(async cf => {
      if (cf.untracked || cf.status === "A") {
        headFiles[cf.path] = null;
      } else {
        const baseBytes = await readGitRefFile(canonRepoRoot, baseRef, cf.path);
        headFiles[cf.path] = baseBytes;
      }
      if (afterMode === "staged") {
        const idxBytes = await readGitIndexFile(canonRepoRoot, cf.path);
        afterFiles[cf.path] = idxBytes;
      } else if (afterMode === "ref" && afterRef) {
        if (cf.status === "D") {
          afterFiles[cf.path] = null;
        } else {
          const refBytes = await readGitRefFile(canonRepoRoot, afterRef, cf.path);
          afterFiles[cf.path] = refBytes;
        }
      }
    }),
  );

  if (jsJobs.length > 0) {
    const planJson = JSON.stringify({
      jobs: jsJobs.map(j => ({
        file: j.file,
        exportName: j.exportName,
        inputs: j.seeds.map(s => s.args.map(encodeArgForTransport)),
      })),
    });
    const harnessSrc = buildNodeProbeHarnessScript();
    afterFiles[nodeHarnessRel] = harnessSrc;
    afterFiles[nodePlanRel] = planJson;
    headFiles[nodeHarnessRel] = harnessSrc;
    headFiles[nodePlanRel] = planJson;
  }
  if (pyJobs.length > 0) {
    const pyPlanJson = JSON.stringify({
      jobs: pyJobs.map(j => ({
        file: j.file,
        exportName: j.exportName,
        inputs: j.seeds.map(s => s.args.map(encodeArgForTransport)),
      })),
    });
    const pyHarnessSrc = buildPythonProbeHarnessScript();
    afterFiles[pyHarnessRel] = pyHarnessSrc;
    afterFiles[pyPlanRel] = pyPlanJson;
    headFiles[pyHarnessRel] = pyHarnessSrc;
    headFiles[pyPlanRel] = pyPlanJson;
  }

  let wtWorldId: string | undefined;
  let headWorldId: string | undefined;
  const verifiedDeltas: BehavioralSeedDelta[] = [];
  const regressions: BehavioralSeedDelta[] = [];
  const collateralShifts: BehavioralSeedDelta[] = [];
  let tier1Tests: BehavioralTestComparison = {
    ...emptyTier1,
    command: tier1TestCommand,
    runner: tier1TestRunner,
    tests: tier1TestPaths,
  };
  let complete = true;

  try {
    const needWorlds = jsJobs.length > 0 || pyJobs.length > 0 || Boolean(tier1TestCommand);
    if (needWorlds) {
      const [wtFork, headFork] = await Promise.all([
        forkWorld({ cwd: canonRepoRoot, sessionId: options.sessionId ?? "behavioral-diff", files: afterFiles, signal: options.signal }),
        forkWorld({ cwd: canonRepoRoot, sessionId: options.sessionId ?? "behavioral-diff", files: headFiles, signal: options.signal }),
      ]);
      if (!wtFork.ok || !wtFork.world || !headFork.ok || !headFork.world) {
        complete = false;
      } else {
        wtWorldId = wtFork.world.id;
        headWorldId = headFork.world.id;

        // Run export probes AND Tier-1 affected tests in parallel across HEAD vs Worktree worlds!
        const [
          wtNodeRes,
          headNodeRes,
          wtPyRes,
          headPyRes,
          wtTestRes,
          headTestRes,
        ] = await Promise.all([
          jsJobs.length > 0 ? runNodeProbeInWorld(wtWorldId, nodeHarnessRel, nodePlanRel, options.signal) : Promise.resolve(undefined),
          jsJobs.length > 0 ? runNodeProbeInWorld(headWorldId, nodeHarnessRel, nodePlanRel, options.signal) : Promise.resolve(undefined),
          pyJobs.length > 0 ? runPythonProbeInWorld(wtWorldId, pyHarnessRel, pyPlanRel, options.signal) : Promise.resolve(undefined),
          pyJobs.length > 0 ? runPythonProbeInWorld(headWorldId, pyHarnessRel, pyPlanRel, options.signal) : Promise.resolve(undefined),
          tier1TestCommand ? runInWorld({ worldId: wtWorldId, command: tier1TestCommand, timeoutMs: testBudgetMs, signal: options.signal }) : Promise.resolve(undefined),
          tier1TestCommand ? runInWorld({ worldId: headWorldId, command: tier1TestCommand, timeoutMs: testBudgetMs, signal: options.signal }) : Promise.resolve(undefined),
        ]);

        // Compare Tier-1 affected tests
        if (tier1TestCommand && wtTestRes && headTestRes) {
          const timedOut = wtTestRes.timedOut || headTestRes.timedOut;
          const headPassed = !headTestRes.timedOut && headTestRes.exitCode === 0;
          const worktreePassed = !wtTestRes.timedOut && wtTestRes.exitCode === 0;
          const verdict: BehavioralTestComparison["verdict"] = timedOut
            ? "timed_out"
            : headPassed && !worktreePassed
              ? "regression"
              : !headPassed && worktreePassed
                ? "fixed"
                : headPassed && worktreePassed
                  ? "still_passing"
                  : "still_failing";
          if (timedOut) complete = false;
          tier1Tests = {
            command: tier1TestCommand,
            runner: tier1TestRunner,
            tests: tier1TestPaths,
            headPassed,
            worktreePassed,
            headExitCode: headTestRes.exitCode,
            worktreeExitCode: wtTestRes.exitCode,
            timedOut,
            verdict,
            headOutput: redactText(stripAnsi(headTestRes.output).slice(0, 1500)),
            worktreeOutput: redactText(stripAnsi(wtTestRes.output).slice(0, 1500)),
          };
        }

        // Compare export probe outcomes and collect ddmin shrink jobs
        const allHeadOutcomes: Record<string, EncodedOutcome[]> = { ...(headNodeRes ?? {}), ...(headPyRes ?? {}) };
        const allWtOutcomes: Record<string, EncodedOutcome[]> = { ...(wtNodeRes ?? {}), ...(wtPyRes ?? {}) };

        interface PendingDelta {
          target: ExportTarget;
          seed: { args: unknown[]; source: "ast_seed" | "boundary" };
          delta: BehavioralSeedDelta;
          candidates: unknown[][];
        }
        const pendingDeltas: PendingDelta[] = [];

        for (const target of exportTargets) {
          const key = `${target.file}::${target.exportName}`;
          const hList = allHeadOutcomes[key];
          const wList = allWtOutcomes[key];
          if (!hList || !wList) continue;

          // Keep the shortest already-tested representative per (export, kind) and only ddmin-shrink unseen candidates
          const testedKeySet = new Set(target.seeds.map(s => JSON.stringify(s.args.map(encodeArgForTransport))));
          const bestByKind = new Map<string, PendingDelta>();
          for (let i = 0; i < Math.min(target.seeds.length, hList.length, wList.length); i++) {
            const h = hList[i]!;
            const w = wList[i]!;
            const cmp = outcomesDiffer(h, w);
            if (!cmp.differs || !cmp.kind || !cmp.severity) continue;

            const seed = target.seeds[i]!;
            const inputRepr = redactText(formatArgsTuple(seed.args));
            const existing = bestByKind.get(cmp.kind);
            if (existing && existing.delta.input.length <= inputRepr.length) continue;

            const delta: BehavioralSeedDelta = {
              file: target.file,
              exportName: target.exportName,
              language: target.language,
              kind: cmp.kind,
              severity: cmp.severity,
              input: inputRepr,
              headOutcome: redactText(formatOutcome(h)),
              worktreeOutcome: redactText(formatOutcome(w)),
              source: seed.source,
            };
            const candidates = generateDdminCandidates(seed.args)
              .filter(c => !testedKeySet.has(JSON.stringify(c.map(encodeArgForTransport))));
            bestByKind.set(cmp.kind, { target, seed, delta, candidates });
          }
          for (const item of bestByKind.values()) pendingDeltas.push(item);
        }

        // Optional fast ddmin shrinking pass for complex inputs (reuses existing CoW worlds!)
        const jsShrinkItems = pendingDeltas.filter(p => p.target.language === "js_ts" && p.candidates.length > 0);
        if (jsShrinkItems.length > 0 && !options.signal?.aborted) {
          const shrinkPlanRel = `.jeito-bdiff-ddmin-${nonce}.json`;
          const shrinkPlanJson = JSON.stringify({
            jobs: jsShrinkItems.map((item, idx) => ({
              file: item.target.file,
              exportName: item.target.exportName,
              inputs: item.candidates.map(c => c.map(encodeArgForTransport)),
              _idx: idx,
            })),
          });
          // Write shrink plan into both worlds via tiny node one-liner? Wait: we have worldPath on forks!
          const { writeFileSync } = await import("node:fs");
          writeFileSync(join(wtFork.world.worldPath, shrinkPlanRel), shrinkPlanJson, "utf8");
          writeFileSync(join(headFork.world.worldPath, shrinkPlanRel), shrinkPlanJson, "utf8");
          const [wtShrink, headShrink] = await Promise.all([
            runNodeProbeInWorld(wtWorldId, nodeHarnessRel, shrinkPlanRel, options.signal),
            runNodeProbeInWorld(headWorldId, nodeHarnessRel, shrinkPlanRel, options.signal),
          ]);
          if (wtShrink && headShrink) {
            for (const item of jsShrinkItems) {
              const key = `${item.target.file}::${item.target.exportName}`;
              const hArr = headShrink[key] ?? [];
              const wArr = wtShrink[key] ?? [];
              let bestRepr = item.delta.input;
              for (let cIdx = 0; cIdx < Math.min(item.candidates.length, hArr.length, wArr.length); cIdx++) {
                const cmp = outcomesDiffer(hArr[cIdx]!, wArr[cIdx]!);
                if (cmp.differs && cmp.kind === item.delta.kind) {
                  const candRepr = redactText(formatArgsTuple(item.candidates[cIdx]!));
                  if (candRepr.length < bestRepr.length) {
                    bestRepr = candRepr;
                  }
                }
              }
              if (bestRepr !== item.delta.input) {
                item.delta.minimalInput = bestRepr;
              }
            }
          }
        }

        for (const item of pendingDeltas) {
          if (item.delta.severity === "regression") regressions.push(item.delta);
          else if (item.delta.severity === "collateral_shift") collateralShifts.push(item.delta);
          else verifiedDeltas.push(item.delta);
        }
      }
    }
  } finally {
    try { if (wtWorldId) cleanupWorld(wtWorldId); } catch {}
    try { if (headWorldId) cleanupWorld(headWorldId); } catch {}
  }

  const behavior: BehavioralDiffData = redactJson({
    changedFiles,
    probedExports: exportTargets.map(t => ({
      file: t.file,
      exportName: t.exportName,
      language: t.language,
      seedCount: t.seeds.length,
    })),
    verifiedDeltas,
    regressions,
    collateralShifts,
    skippedModules,
    tier1Tests,
    elapsedMs: Number((performance.now() - started).toFixed(2)),
    complete,
  });

  const baseLabel = baseRef || "HEAD";
  const afterLabel = afterMode === "ref" && afterRef
    ? afterRef
    : afterMode === "staged"
      ? "STAGED"
      : "WORKTREE";
  const text = renderBehavioralDiffReport(behavior, options.source ?? "uncommitted", baseLabel, afterLabel);
  const hasProblems = regressions.length > 0 || collateralShifts.length > 0 || tier1Tests.verdict === "regression" || !complete;
  return {
    ok: true,
    status: hasProblems ? "warning" : "success",
    changed: changedFiles,
    untrackedFiles: untracked,
    behavior,
    complete,
    text,
  };
}
