// `S1` Diff-Scoped Adversarial Mutants (`Wave D1+D2` + `Wave G1` Semantic Twins & Pytest Zygote).
// - Inspects `git diff HEAD` on modified code lines ONLY (skipping comments/strings via AST/mask).
// - Synthesizes up to 6 high-value boundary/logic/semantic-twin (`sibling_field`) mutants.
// - Runs each mutant in an isolated CoW `world` against Tier-1 `affected_tests` (`<=4s` total cap),
//   using an ephemeral Unix `os.fork()` Python `pytest` zygote for Python targets,
//   classifying compile/type errors as `stillborn` (never `killed`), and surfacing at most 3 survivors.

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type * as TypeScriptModule from "typescript";

import { findAffectedTests, synthesizeTestRunnerCommand, type AffectedTestTarget } from "./affected-tests.ts";
import { CODE_EDGE_EXTS, isTestLikePath, JS_TS_EXTS } from "./edges-footer.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { blankOutStringsAndComments } from "./source-mask.ts";
import { parsePytestCommand, PytestZygote } from "./pytest-zygote.ts";
import {
  isStillbornExecutionOutput,
  synthesizeJsTsTwinMutants,
  synthesizePolyglotTwinMutants,
} from "./semantic-twins.ts";
import { validateLandedSyntax } from "./syntax-validation.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";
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

const MAX_MUTANTS_DEFAULT = 16;
const MAX_TWIN_MUTANTS_DEFAULT = 3;
const MAX_SURVIVING_MUTANTS = 3;
const DEFAULT_MUTANTS_BUDGET_MS = 2_000;
const DEFAULT_PYTEST_MUTANTS_BUDGET_MS = 6_000;
const MAX_SOURCE_FILE_BYTES = 512 * 1024;

export type MutantKind =
  | "boundary"
  | "equality"
  | "arithmetic"
  | "math_fn"
  | "logic"
  | "off_by_one"
  | "boolean"
  | "sibling_field"
  | "catch_fallback";

export interface SynthesizedMutant {
  file: string;
  line: number;
  kind: MutantKind;
  priority: number;
  original: string;
  mutated: string;
  mutatedContent: string;
  twinFrom?: string;
  twinTo?: string;
  mutatedField?: string;
  twinScore?: number;
}

export interface SurvivingMutant {
  file: string;
  line: number;
  kind: MutantKind;
  original: string;
  mutated: string;
  twinFrom?: string;
  twinTo?: string;
  reason: "all affected tests still passed";
}

export interface UnconstrainedSpecChoice {
  file: string;
  line: number;
  kind: MutantKind;
  original: string;
  mutated: string;
  twinFrom?: string;
  twinTo?: string;
  selfAuthoredTestFiles: string[];
  message: string;
}

export interface DiffMutantsResult {
  ok: boolean;
  status: "clean" | "survivors_found" | "no_affected_tests" | "no_mutants" | "baseline_failing" | "skipped_slow_suite" | "error";
  mutantsSynthesized: number;
  mutantsTested: number;
  killedCount: number;
  killed: number;
  survived: number;
  stillbornCount: number;
  survivingMutants: SurvivingMutant[];
  survivors: SurvivingMutant[];
  selfAuthoredTestFiles?: string[];
  unconstrainedSpecChoices?: UnconstrainedSpecChoice[];
  affectedTestCommand?: string;
  usedPytestZygote?: boolean;
  timedOut: boolean;
  elapsedMs: number;
  text: string;
  error?: string;
}
export interface RunDiffMutantsOptions {
  cwd: string;
  /** Optional explicit modified targets (`{ path, ranges }`); defaults to `git diff HEAD`. */
  targets?: AffectedTestTarget[];
  /** Optional explicit test command (overrides `affected_tests` command synthesis). */
  testCmd?: string;
  /** Optional base overrides (e.g. candidate plan edits in `world.shootout`). */
  baseOverrides?: Record<string, string | null>;
  maxMutants?: number;
  maxSurvivors?: number;
  timeoutMs?: number;
  sessionId?: string;
  signal?: AbortSignal;
}

function normRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

async function resolveGitRepoRoot(cwd: string, signal?: AbortSignal): Promise<string> {
  try {
    const { stdout } = await execFileP("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 256 * 1024,
      signal,
    });
    const raw = String(stdout ?? "").trim();
    if (raw) {
      try { return canonicalExistingPath(raw); } catch { return resolve(raw); }
    }
  } catch {}
  return cwd;
}

/** Convert a repo-root-relative (or absolute) path to a path relative to `canonCwd`, or `null` if outside `canonCwd`. */
function toCwdRel(repoRelOrAbs: string, repoRoot: string, canonCwd: string): string | null {
  const clean = normRel(repoRelOrAbs);
  if (!clean) return null;
  const abs = isAbsolute(clean) ? resolve(clean) : resolve(repoRoot, clean);
  const rel = normRel(relative(canonCwd, abs));
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
  return rel;
}

/** Convert a `baseDir`-relative (or absolute) path to a repo-root-relative path for `git HEAD:<rel>` queries. */
function toRepoRel(pathRelOrAbs: string, baseDir: string, repoRoot: string): string {
  const clean = normRel(pathRelOrAbs);
  if (!clean) return "";
  const abs = isAbsolute(clean) ? resolve(clean) : resolve(baseDir, clean);
  const rel = normRel(relative(repoRoot, abs));
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return clean;
  return rel;
}

/** Collect modified line ranges from `git diff HEAD --unified=0 --no-color` (covers both staged & unstaged). */
export async function collectGitDiffHeadModifiedLines(
  cwd: string,
  signal?: AbortSignal,
  resolvedRepoRoot?: string,
): Promise<Map<string, Set<number>>> {
  const canonCwd = (() => {
    try { return canonicalExistingPath(cwd); } catch { return resolve(cwd); }
  })();
  const repoRoot = resolvedRepoRoot ?? await resolveGitRepoRoot(canonCwd, signal);
  const result = new Map<string, Set<number>>();
  const parseDiff = (stdout: string) => {
    let currentFile: string | undefined;
    let currentNewLine = 0;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("+++ ")) {
        const dest = line.slice(4).trim();
        if (dest === "/dev/null") {
          currentFile = undefined;
        } else {
          const repoRel = normRel(dest.startsWith("b/") ? dest.slice(2) : dest);
          currentFile = toCwdRel(repoRel, repoRoot, canonCwd) ?? undefined;
        }
        continue;
      }
      if (currentFile && line.startsWith("@@ ")) {
        const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (m) {
          currentNewLine = Math.max(1, Number(m[1]));
        }
        continue;
      }
      if (!currentFile || currentNewLine <= 0) continue;
      if (line.startsWith("+") && !line.startsWith("+++")) {
        let set = result.get(currentFile);
        if (!set) { set = new Set(); result.set(currentFile, set); }
        set.add(currentNewLine);
        currentNewLine++;
      } else if (line.startsWith(" ")) {
        currentNewLine++;
      }
    }
  };

  try {
    const { stdout } = await execFileP("git", ["-c", "core.quotePath=false", "diff", "HEAD", "--unified=0", "--no-color", "--no-ext-diff"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 4 * 1024 * 1024,
      signal,
    });
    parseDiff(stdout);
  } catch {
    // Unborn HEAD fallback: try unstaged + staged diff
    for (const extra of [[], ["--cached"]]) {
      try {
        const { stdout } = await execFileP("git", ["-c", "core.quotePath=false", "diff", ...extra, "--unified=0", "--no-color", "--no-ext-diff"], {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: 2_000,
          maxBuffer: 4 * 1024 * 1024,
          signal,
        });
        parseDiff(stdout);
      } catch {}
    }
  }

  // Enumerate untracked new code files too so brand-new files get mutated alongside `git diff HEAD`!
  try {
    const { stdout: untrackedOut } = await execFileP(
      "git",
      ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024,
        signal,
      },
    );
    for (const rawRel of untrackedOut.split("\0").filter(Boolean)) {
      const repoRel = normRel(rawRel);
      const cwdRel = toCwdRel(repoRel, repoRoot, canonCwd);
      if (!cwdRel || result.has(cwdRel) || isTestLikePath(cwdRel)) continue;
      const ext = extname(cwdRel).toLowerCase();
      if (!CODE_EDGE_EXTS.has(ext)) continue;
      try {
        const abs = resolve(repoRoot, repoRel);
        const st = statSync(abs);
        if (!st.isFile() || st.size > MAX_SOURCE_FILE_BYTES) continue;
        const lineCount = Math.min(500, readFileSync(abs, "utf8").split("\n").length);
        const set = new Set<number>();
        for (let i = 1; i <= lineCount; i++) set.add(i);
        if (set.size > 0) result.set(cwdRel, set);
      } catch {}
    }
  } catch {}

  return result;
}

function rangesToLineSet(ranges?: Array<[number, number]>, totalLines?: number): Set<number> {
  const set = new Set<number>();
  if (!ranges || ranges.length === 0) {
    const max = Math.min(totalLines ?? 0, 500);
    for (let i = 1; i <= max; i++) set.add(i);
    return set;
  }
  for (const [start, end] of ranges) {
    const lo = Math.max(1, Math.trunc(start));
    const hi = Math.max(lo, Math.trunc(end));
    for (let i = lo; i <= hi; i++) set.add(i);
  }
  return set;
}

function isInsideTypeContext(ts: typeof TypeScriptModule, node: TypeScriptModule.Node): boolean {
  let cur: TypeScriptModule.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isTypeNode(cur)
      || ts.isTypeAliasDeclaration(cur)
      || ts.isInterfaceDeclaration(cur)
      || ts.isImportDeclaration(cur)
      || ts.isExportDeclaration(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isConditionOrLogicBoolean(ts: typeof TypeScriptModule, node: TypeScriptModule.Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (
    ts.isIfStatement(parent)
    || ts.isConditionalExpression(parent)
    || ts.isWhileStatement(parent)
    || ts.isDoStatement(parent)
    || ts.isBinaryExpression(parent)
    || ts.isPrefixUnaryExpression(parent)
    || ts.isReturnStatement(parent)
    || ts.isArrowFunction(parent)
    || ts.isVariableDeclaration(parent)
  ) {
    return true;
  }
  if (ts.isPropertyAssignment(parent)) {
    let cur: TypeScriptModule.Node | undefined = parent.parent;
    while (cur) {
      if (ts.isCatchClause(cur) || ts.isReturnStatement(cur)) return true;
      if (ts.isFunctionLike(cur)) break;
      cur = cur.parent;
    }
  }
  return false;
}

function synthesizeJsTsMutantsForFile(
  relPath: string,
  sourceText: string,
  modifiedLines: ReadonlySet<number>,
): SynthesizedMutant[] {
  const ts = loadTypeScript();
  if (!ts) return [];
  const ext = extname(relPath).toLowerCase();
  const scriptKind = ext === ".tsx"
    ? ts.ScriptKind.TSX
    : ext === ".jsx"
      ? ts.ScriptKind.JSX
      : (ext === ".ts" || ext === ".mts" || ext === ".cts")
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;

  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const lines = sourceText.split("\n");
  const candidates: SynthesizedMutant[] = [];
  const seenMutantKeys = new Set<string>();
  const isJsx = ext === ".tsx" || ext === ".jsx";
  const transpileOpts: TypeScriptModule.TranspileOptions = {
    fileName: relPath,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      ...(isJsx ? { jsx: ts.JsxEmit.React } : {}),
      allowJs: true,
    },
  };
  const stripTypeScriptTypesFn = (
    nodeModule as {
      stripTypeScriptTypes?: (code: string, options?: { mode?: "strip" | "transform" }) => string;
    }
  ).stripTypeScriptTypes;
  const passesStripSyntaxCheck = (code: string): boolean => {
    if (typeof stripTypeScriptTypesFn !== "function") return true;
    try {
      stripTypeScriptTypesFn(code, { mode: "transform" });
      return true;
    } catch (err) {
      const errCode = (err as { code?: string } | null)?.code;
      if (errCode === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return true;
      return false;
    }
  };
  const baselineTranspile = ts.transpileModule(sourceText, transpileOpts);
  const baselineHasTsDiags = (baselineTranspile.diagnostics?.length ?? 0) > 0;
  const baselineStripOk = passesStripSyntaxCheck(isJsx ? baselineTranspile.outputText : sourceText);
  const isMutantSyntaxValid = (mutatedContent: string): boolean => {
    const tr = ts.transpileModule(mutatedContent, transpileOpts);
    if (!baselineHasTsDiags && (tr.diagnostics?.length ?? 0) > 0) return false;
    if (baselineStripOk && !passesStripSyntaxCheck(isJsx ? tr.outputText : mutatedContent)) return false;
    return true;
  };

  const pushMutant = (
    start: number,
    end: number,
    replacement: string,
    kind: MutantKind,
    priority: number,
    forceInclude = false,
  ) => {
    const lineNo = sf.getLineAndCharacterOfPosition(start).line + 1;
    if (!forceInclude && !modifiedLines.has(lineNo)) return;
    const mutatedContent = sourceText.slice(0, start) + replacement + sourceText.slice(end);
    const mutatedLines = mutatedContent.split("\n");
    const origLine = (lines[lineNo - 1] ?? "").trim();
    const mutLine = (mutatedLines[lineNo - 1] ?? "").trim();
    if (!origLine || origLine === mutLine) return;
    const dedupeKey = `${lineNo}:${mutLine}`;
    if (seenMutantKeys.has(dedupeKey)) return;
    if (!isMutantSyntaxValid(mutatedContent)) return;
    seenMutantKeys.add(dedupeKey);
    candidates.push({
      file: relPath,
      line: lineNo,
      kind,
      priority,
      original: origLine,
      mutated: mutLine,
      mutatedContent,
    });
  };

  const isNullishOrLogicalBin = (n: TypeScriptModule.Node | undefined): boolean =>
    Boolean(
      n
      && ts.isBinaryExpression(n)
      && (
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || n.operatorToken.kind === ts.SyntaxKind.BarBarToken
      ),
    );

  const isStringLikeExpr = (expr: TypeScriptModule.Expression): boolean =>
    ts.isStringLiteral(expr)
    || ts.isNoSubstitutionTemplateLiteral(expr)
    || ts.isTemplateExpression(expr);

  const MATH_METHOD_SWAPS: Record<string, { to: string; priority: number }> = {
    max: { to: "min", priority: 92 },
    min: { to: "max", priority: 92 },
    floor: { to: "ceil", priority: 90 },
    ceil: { to: "floor", priority: 90 },
    round: { to: "floor", priority: 90 },
    trunc: { to: "round", priority: 86 },
  };

  const visit = (node: TypeScriptModule.Node) => {
    if (ts.isBinaryExpression(node) && !isInsideTypeContext(ts, node)) {
      const opKind = node.operatorToken.kind;
      const opStart = node.operatorToken.getStart(sf);
      const opEnd = node.operatorToken.getEnd();

      if (opKind === ts.SyntaxKind.GreaterThanEqualsToken) {
        pushMutant(opStart, opEnd, ">", "boundary", 100);
      } else if (opKind === ts.SyntaxKind.GreaterThanToken) {
        pushMutant(opStart, opEnd, ">=", "boundary", 100);
      } else if (opKind === ts.SyntaxKind.LessThanEqualsToken) {
        pushMutant(opStart, opEnd, "<", "boundary", 100);
      } else if (opKind === ts.SyntaxKind.LessThanToken) {
        pushMutant(opStart, opEnd, "<=", "boundary", 100);
      } else if (opKind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
        pushMutant(opStart, opEnd, "!==", "equality", 90);
      } else if (opKind === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        pushMutant(opStart, opEnd, "===", "equality", 90);
      } else if (opKind === ts.SyntaxKind.EqualsEqualsToken) {
        pushMutant(opStart, opEnd, "!=", "equality", 88);
      } else if (opKind === ts.SyntaxKind.ExclamationEqualsToken) {
        pushMutant(opStart, opEnd, "==", "equality", 88);
      } else if (opKind === ts.SyntaxKind.AsteriskToken) {
        pushMutant(opStart, opEnd, "/", "arithmetic", 88);
      } else if (opKind === ts.SyntaxKind.SlashToken) {
        pushMutant(opStart, opEnd, "*", "arithmetic", 88);
      } else if (opKind === ts.SyntaxKind.PercentToken) {
        pushMutant(opStart, opEnd, "*", "arithmetic", 82);
      } else if (opKind === ts.SyntaxKind.MinusToken) {
        pushMutant(opStart, opEnd, "+", "arithmetic", 88);
        if (ts.isNumericLiteral(node.right) && node.right.text === "1") {
          pushMutant(node.right.getStart(sf), node.right.getEnd(), "0", "off_by_one", 80);
        }
      } else if (opKind === ts.SyntaxKind.PlusToken) {
        if (!isStringLikeExpr(node.left) && !isStringLikeExpr(node.right)) {
          pushMutant(opStart, opEnd, "-", "arithmetic", 88);
        }
        if (ts.isNumericLiteral(node.right)) {
          if (node.right.text === "1") {
            pushMutant(node.right.getStart(sf), node.right.getEnd(), "0", "off_by_one", 80);
          } else if (node.right.text === "0") {
            pushMutant(node.right.getStart(sf), node.right.getEnd(), "1", "off_by_one", 75);
          }
        }
      } else if (opKind === ts.SyntaxKind.AmpersandAmpersandToken) {
        pushMutant(opStart, opEnd, "||", "logic", 94);
      } else if (opKind === ts.SyntaxKind.BarBarToken) {
        pushMutant(opStart, opEnd, "&&", "logic", 94);
      } else if (opKind === ts.SyntaxKind.QuestionQuestionToken) {
        const needsParens =
          isNullishOrLogicalBin(node.parent)
          || isNullishOrLogicalBin(node.left)
          || isNullishOrLogicalBin(node.right);
        if (needsParens) {
          const leftRaw = sourceText.slice(node.left.getStart(sf), node.left.getEnd());
          const rightRaw = sourceText.slice(node.right.getStart(sf), node.right.getEnd());
          const leftExpr = isNullishOrLogicalBin(node.left) ? `(${leftRaw})` : leftRaw;
          const rightExpr = isNullishOrLogicalBin(node.right) ? `(${rightRaw})` : rightRaw;
          pushMutant(node.getStart(sf), node.getEnd(), `(${leftExpr} || ${rightExpr})`, "logic", 82);
        } else {
          pushMutant(opStart, opEnd, "||", "logic", 82);
        }
      }
    } else if (ts.isCatchClause(node) && !isInsideTypeContext(ts, node)) {
      const catchStartLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const catchEndLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      let overlapsModified = false;
      for (let ln = catchStartLine; ln <= catchEndLine; ln++) {
        if (modifiedLines.has(ln)) {
          overlapsModified = true;
          break;
        }
      }
      if (overlapsModified) {
        const fallbackReturns: TypeScriptModule.ReturnStatement[] = [];
        const throwStmts: TypeScriptModule.ThrowStatement[] = [];
        const scanCatch = (child: TypeScriptModule.Node) => {
          if (ts.isFunctionLike(child)) return;
          if (ts.isReturnStatement(child)) {
            const expr = child.expression;
            if (
              !expr
              || ts.isObjectLiteralExpression(expr)
              || ts.isArrayLiteralExpression(expr)
              || expr.kind === ts.SyntaxKind.NullKeyword
              || expr.kind === ts.SyntaxKind.FalseKeyword
              || expr.kind === ts.SyntaxKind.TrueKeyword
              || ts.isNumericLiteral(expr)
              || ts.isStringLiteral(expr)
              || (ts.isIdentifier(expr) && expr.text === "undefined")
            ) {
              fallbackReturns.push(child);
            }
          } else if (ts.isThrowStatement(child)) {
            throwStmts.push(child);
          }
          ts.forEachChild(child, scanCatch);
        };
        scanCatch(node.block);
        const catchText = sourceText.slice(node.block.getStart(sf), node.block.getEnd());
        const checksEnoent = /\bENOENT\b/.test(catchText);
        if (fallbackReturns.length > 0 && !checksEnoent && throwStmts.length === 0) {
          // Mutant 1 (A4 catch-swallow detector): inject non-ENOENT rethrow guard.
          // Survives whenever tests only cover happy-path + ENOENT and never test non-ENOENT error preservation!
          const blockOpenAfter = node.block.getStart(sf) + 1;
          if (node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)) {
            const v = node.variableDeclaration.name.text;
            pushMutant(
              blockOpenAfter,
              blockOpenAfter,
              ` if (!(typeof ${v} === "object" && ${v} !== null && "code" in ${v} && ${v}.code === "ENOENT")) throw ${v};`,
              "catch_fallback",
              98,
              true,
            );
          } else {
            pushMutant(
              node.getStart(sf),
              blockOpenAfter,
              `catch (__jeitoErr) { if (!(typeof __jeitoErr === "object" && __jeitoErr !== null && "code" in __jeitoErr && __jeitoErr.code === "ENOENT")) throw __jeitoErr;`,
              "catch_fallback",
              98,
              true,
            );
          }
          // Mutant 2: unconditionally throw instead of returning fallback (catches completely untested catch clauses).
          const firstRet = fallbackReturns[0]!;
          pushMutant(
            firstRet.getStart(sf),
            firstRet.getEnd(),
            `throw new Error("__jeito_catch_fallback__");`,
            "catch_fallback",
            93,
            true,
          );
        } else if (checksEnoent && throwStmts.length > 0) {
          // Guarded catch that checks ENOENT and rethrows: swallow the throw with fallback to verify non-ENOENT tests!
          const firstThrow = throwStmts[0]!;
          const fallbackText = fallbackReturns[0]
            ? sourceText.slice(fallbackReturns[0].getStart(sf), fallbackReturns[0].getEnd())
            : "{}";
          pushMutant(
            firstThrow.getStart(sf),
            firstThrow.getEnd(),
            fallbackText,
            "catch_fallback",
            96,
            true,
          );
        }
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === "Math"
      && !isInsideTypeContext(ts, node)
    ) {
      const methodName = node.expression.name.text;
      const swap = MATH_METHOD_SWAPS[methodName];
      if (swap) {
        pushMutant(node.expression.name.getStart(sf), node.expression.name.getEnd(), swap.to, "math_fn", swap.priority);
      }
    } else if (ts.isConditionalExpression(node) && !isInsideTypeContext(ts, node)) {
      const tStart = node.whenTrue.getStart(sf);
      const tEnd = node.whenTrue.getEnd();
      const fStart = node.whenFalse.getStart(sf);
      const fEnd = node.whenFalse.getEnd();
      const tText = sourceText.slice(tStart, tEnd);
      const fText = sourceText.slice(fStart, fEnd);
      if (tText !== fText && tText.length <= 48 && fText.length <= 48 && !tText.includes("\n") && !fText.includes("\n")) {
        const swapped = `${fText}${sourceText.slice(tEnd, fStart)}${tText}`;
        pushMutant(tStart, fEnd, swapped, "logic", 84);
      }
    } else if (
      (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
      && !isInsideTypeContext(ts, node)
      && isConditionOrLogicBoolean(ts, node)
    ) {
      const replacement = node.kind === ts.SyntaxKind.TrueKeyword ? "false" : "true";
      pushMutant(node.getStart(sf), node.getEnd(), replacement, "boolean", 70);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return candidates;
}

const GENERIC_MUTATION_RULES: Array<{ re: RegExp; replace: string; kind: MutantKind; priority: number }> = [
  { re: />=/g, replace: ">", kind: "boundary", priority: 100 },
  { re: /<=/g, replace: "<", kind: "boundary", priority: 100 },
  { re: /(?<![=!<>-])>(?![=>])/g, replace: ">=", kind: "boundary", priority: 98 },
  { re: /(?<![=!<-])<(?![=<])/g, replace: "<=", kind: "boundary", priority: 98 },
  { re: /\bMath\.max\b/g, replace: "Math.min", kind: "math_fn", priority: 92 },
  { re: /\bMath\.min\b/g, replace: "Math.max", kind: "math_fn", priority: 92 },
  { re: /\bMath\.floor\b/g, replace: "Math.ceil", kind: "math_fn", priority: 90 },
  { re: /\bMath\.ceil\b/g, replace: "Math.floor", kind: "math_fn", priority: 90 },
  { re: /\bMath\.round\b/g, replace: "Math.floor", kind: "math_fn", priority: 90 },
  { re: /===/g, replace: "!==", kind: "equality", priority: 90 },
  { re: /!==/g, replace: "===", kind: "equality", priority: 90 },
  { re: /(?<![=!])==(?!=)/g, replace: "!=", kind: "equality", priority: 88 },
  { re: /!=(?!=)/g, replace: "==", kind: "equality", priority: 88 },
  { re: /(?<=\w\s)\*(?=\s[\w(])/g, replace: "/", kind: "arithmetic", priority: 88 },
  { re: /(?<=\w\s)\/(?=\s[\w(])/g, replace: "*", kind: "arithmetic", priority: 88 },
  { re: /(?<=\w\s)-(?=\s[\w(])/g, replace: "+", kind: "arithmetic", priority: 86 },
  { re: /(?<=\w\s)\+(?=\s[\w(])/g, replace: "-", kind: "arithmetic", priority: 86 },
  { re: /&&/g, replace: "||", kind: "logic", priority: 85 },
  { re: /\|\|/g, replace: "&&", kind: "logic", priority: 85 },
  { re: /\+\s*1\b/g, replace: "+ 0", kind: "off_by_one", priority: 80 },
  { re: /\+\s*0\b/g, replace: "+ 1", kind: "off_by_one", priority: 75 },
  { re: /\btrue\b/g, replace: "false", kind: "boolean", priority: 70 },
  { re: /\bfalse\b/g, replace: "true", kind: "boolean", priority: 70 },
  { re: /\bTrue\b/g, replace: "False", kind: "boolean", priority: 70 },
  { re: /\bFalse\b/g, replace: "True", kind: "boolean", priority: 70 },
];

async function synthesizeMaskedMutantsForFile(
  relPath: string,
  absPath: string,
  sourceText: string,
  modifiedLines: ReadonlySet<number>,
  signal?: AbortSignal,
): Promise<SynthesizedMutant[]> {
  const ext = extname(relPath).toLowerCase();
  const masked = blankOutStringsAndComments(sourceText, ext);
  const rawLines = sourceText.split("\n");
  const maskedLines = masked.split("\n");
  const candidates: SynthesizedMutant[] = [];

  for (const lineNo of modifiedLines) {
    const idx = lineNo - 1;
    const rawLine = rawLines[idx];
    const maskedLine = maskedLines[idx];
    if (!rawLine || !maskedLine) continue;
    for (const rule of GENERIC_MUTATION_RULES) {
      rule.re.lastIndex = 0;
      const m = rule.re.exec(maskedLine);
      if (!m) continue;
      const newLine = rawLine.slice(0, m.index) + rule.replace + rawLine.slice(m.index + m[0].length);
      if (newLine === rawLine) continue;
      const nextLines = [...rawLines];
      nextLines[idx] = newLine;
      const mutatedContent = nextLines.join("\n");
      // Validate with Tree-sitter syntax gate so we never emit broken generics/syntax
      const gate = await validateLandedSyntax({
        path: absPath,
        before: sourceText,
        after: mutatedContent,
        signal,
        mode: "gate",
      }).catch(() => undefined);
      if (gate?.status === "worsened") continue;
      candidates.push({
        file: relPath,
        line: lineNo,
        kind: rule.kind,
        priority: rule.priority,
        original: rawLine.trim(),
        mutated: newLine.trim(),
        mutatedContent,
      });
    }
  }
  return candidates;
}

/** Synthesize up to `maxMutants` high-value mutants across modified code lines (diversified by file & line). */
export async function synthesizeMutantsForChanges(params: {
  root: string;
  modifiedByFile: Map<string, Set<number>>;
  baseOverrides?: Record<string, string | null>;
  maxMutants?: number;
  signal?: AbortSignal;
}): Promise<SynthesizedMutant[]> {
  const maxMutants = Math.max(1, Math.min(24, Math.trunc(params.maxMutants ?? MAX_MUTANTS_DEFAULT)));
  const allCandidates: SynthesizedMutant[] = [];

  for (const [rawRel, lineSet] of params.modifiedByFile.entries()) {
    if (params.signal?.aborted) break;
    const rel = normRel(rawRel);
    if (!rel || isTestLikePath(rel) || lineSet.size === 0) continue;
    const ext = extname(rel).toLowerCase();
    if (!CODE_EDGE_EXTS.has(ext)) continue;

    let rawText: string | undefined;
    const absPath = resolve(params.root, rel);
    if (params.baseOverrides && Object.prototype.hasOwnProperty.call(params.baseOverrides, rel)) {
      const ov = params.baseOverrides[rel];
      if (ov === null) continue;
      rawText = ov;
    } else if (existsSync(absPath)) {
      try {
        const st = statSync(absPath);
        if (!st.isFile() || st.size > MAX_SOURCE_FILE_BYTES) continue;
        rawText = readFileSync(absPath, "utf8");
      } catch {
        continue;
      }
    }
    if (!rawText) continue;
    const normalized = normalizeToLF(stripBom(rawText).text);

    if (JS_TS_EXTS.has(ext)) {
      allCandidates.push(...synthesizeJsTsMutantsForFile(rel, normalized, lineSet));
      const twins = await synthesizeJsTsTwinMutants({
        root: params.root,
        relPath: rel,
        sourceText: normalized,
        modifiedLines: lineSet,
        baseOverrides: params.baseOverrides,
        signal: params.signal,
      });
      for (const tw of twins) {
        allCandidates.push({
          file: tw.file,
          line: tw.line,
          kind: "sibling_field",
          priority: tw.priority,
          original: tw.original,
          mutated: tw.mutated,
          mutatedContent: tw.mutatedContent,
          twinFrom: tw.twinFrom,
          twinTo: tw.twinTo,
          mutatedField: tw.mutatedField,
          twinScore: tw.score,
        });
      }
    } else {
      allCandidates.push(...(await synthesizeMaskedMutantsForFile(rel, absPath, normalized, lineSet, params.signal)));
      const twins = await synthesizePolyglotTwinMutants({
        root: params.root,
        relPath: rel,
        absPath,
        sourceText: normalized,
        modifiedLines: lineSet,
        baseOverrides: params.baseOverrides,
        signal: params.signal,
      });
      for (const tw of twins) {
        allCandidates.push({
          file: tw.file,
          line: tw.line,
          kind: "sibling_field",
          priority: tw.priority,
          original: tw.original,
          mutated: tw.mutated,
          mutatedContent: tw.mutatedContent,
          twinFrom: tw.twinFrom,
          twinTo: tw.twinTo,
          mutatedField: tw.mutatedField,
          twinScore: tw.score,
        });
      }
    }
  }

  // Sort by priority desc, then twinScore desc, then deterministic file/line order;
  // cap `sibling_field` twins at MAX_TWIN_MUTANTS_DEFAULT (3) within maxMutants.
  allCandidates.sort((a, b) =>
    b.priority - a.priority
    || (b.twinScore ?? 0) - (a.twinScore ?? 0)
    || a.file.localeCompare(b.file)
    || a.line - b.line
    || a.mutated.localeCompare(b.mutated),
  );

  const maxTwins = Math.min(MAX_TWIN_MUTANTS_DEFAULT, maxMutants);
  const selected: SynthesizedMutant[] = [];
  const usedLineKeys = new Set<string>();
  const deferred: SynthesizedMutant[] = [];
  let twinCount = 0;

  const trySelect = (cand: SynthesizedMutant): boolean => {
    if (selected.length >= maxMutants) return false;
    if (cand.kind === "sibling_field") {
      if (twinCount >= maxTwins) return false;
      twinCount++;
    }
    selected.push(cand);
    return true;
  };

  for (const cand of allCandidates) {
    const key = `${cand.file}:${cand.line}:${cand.kind === "sibling_field" ? "twin" : "op"}`;
    if (!usedLineKeys.has(key)) {
      usedLineKeys.add(key);
      trySelect(cand);
      if (selected.length >= maxMutants) return selected;
    } else {
      deferred.push(cand);
    }
  }
  for (const cand of deferred) {
    if (selected.length >= maxMutants) break;
    trySelect(cand);
  }
  return selected;
}

function formatMutantsText(res: Omit<DiffMutantsResult, "text" | "killed" | "survived" | "survivors">): string {
  if (res.status === "no_affected_tests") {
    return `[verify.mutants] skipped (no_affected_tests · ${res.elapsedMs.toFixed(0)}ms)`;
  }
  if (res.status === "no_mutants") {
    return `[verify.mutants] no mutable code changes in diff (${res.elapsedMs.toFixed(0)}ms)`;
  }
  if (res.status === "baseline_failing") {
    return `[verify.mutants] baseline_failing: ${res.error ?? "Baseline affected tests failed before mutation testing"}`;
  }
  if (res.status === "skipped_slow_suite") {
    return `[verify.mutants] skipped_slow_suite: ${res.error ?? "Baseline test suite timed out; skipped mutation testing"}`;
  }
  if (res.status === "error") {
    return `[verify.mutants] error: ${res.error ?? "unknown error"}`;
  }
  const stillbornTag = res.stillbornCount > 0 ? ` · ${res.stillbornCount} stillborn` : "";
  const unc = res.unconstrainedSpecChoices ?? [];
  const header = `[verify.mutants] ${res.survivingMutants.length} surviving / ${res.mutantsTested} tested (${res.killedCount} killed${stillbornTag}${unc.length > 0 ? ` · ${unc.length} unconstrained spec choice(s)` : ""} · ${res.elapsedMs.toFixed(0)}ms${res.timedOut ? " · capped" : ""})`;
  if (res.survivingMutants.length === 0 && unc.length === 0) return header;
  const lines = [header];
  for (const s of res.survivingMutants) {
    if (s.kind === "sibling_field") {
      const from = s.twinFrom ?? s.original;
      const to = s.twinTo ?? s.mutated;
      lines.push(`  - [SURVIVING SEMANTIC TWIN] ${s.file}:${s.line} (sibling_field): \`${from}\` -> \`${to}\` — all affected tests still passed (tests never separate \`${from}\` from \`${to}\`, likely degenerate A == B inputs).`);
    } else {
      lines.push(`  - [SURVIVING MUTANT] ${s.file}:${s.line} (${s.kind}): \`${s.original}\` -> \`${s.mutated}\` (${s.reason})`);
    }
  }
  for (const u of unc) {
    lines.push(`  - ${u.message}`);
  }
  return lines.join("\n");
}
/** Fast single-process detection of test files added or modified in current uncommitted diff (cwd-relative). */
async function detectSelfAuthoredTestPathsFast(
  canonCwd: string,
  repoRoot: string,
  baseOverrides?: Record<string, string | null>,
  signal?: AbortSignal,
): Promise<string[]> {
  const touched = new Set<string>();
  if (baseOverrides) {
    for (const rel of Object.keys(baseOverrides)) {
      const norm = normRel(rel);
      if (norm && isTestLikePath(norm)) touched.add(norm);
    }
  }
  try {
    const { stdout } = await execFileP(
      "git",
      ["-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all"],
      { cwd: repoRoot, timeout: 3_000, maxBuffer: 512 * 1024, signal },
    );
    for (const line of String(stdout ?? "").split("\n")) {
      if (line.length < 4) continue;
      let rawPath = line.slice(3).trim();
      if (rawPath.includes(" -> ")) rawPath = rawPath.split(" -> ").pop()!.trim();
      rawPath = rawPath.replace(/^"|"$/g, "");
      const cwdRel = toCwdRel(rawPath, repoRoot, canonCwd);
      if (cwdRel && isTestLikePath(cwdRel)) touched.add(cwdRel);
    }
  } catch {}
  return [...touched].sort();
}

async function loadHeadTestOverrides(
  canonCwd: string,
  repoRoot: string,
  selfAuthoredTestFiles: readonly string[],
  signal?: AbortSignal,
): Promise<{
  headTestOverrides: Record<string, string | null>;
  newlyAddedTestFiles: Set<string>;
  newlyAddedRepoRels: Set<string>;
}> {
  const headTestOverrides: Record<string, string | null> = {};
  const newlyAddedTestFiles = new Set<string>();
  const newlyAddedRepoRels = new Set<string>();
  await Promise.all(selfAuthoredTestFiles.map(async (cwdRel) => {
    const repoRel = toRepoRel(cwdRel, canonCwd, repoRoot);
    try {
      const { stdout } = await execFileP("git", ["show", `HEAD:${repoRel}`], {
        cwd: repoRoot,
        timeout: 2_500,
        maxBuffer: 2 * 1024 * 1024,
        signal,
      });
      headTestOverrides[cwdRel] = String(stdout ?? "");
    } catch {
      headTestOverrides[cwdRel] = null;
      newlyAddedTestFiles.add(cwdRel);
      newlyAddedRepoRels.add(repoRel);
    }
  }));
  return { headTestOverrides, newlyAddedTestFiles, newlyAddedRepoRels };
}

function testFileMentionsAnyTarget(cwd: string, testRel: string, targets: readonly AffectedTestTarget[]): boolean {
  try {
    const abs = resolve(cwd, testRel);
    if (!existsSync(abs) || statSync(abs).size > MAX_SOURCE_FILE_BYTES) return false;
    const txt = readFileSync(abs, "utf8");
    for (const t of targets) {
      const stem = t.path.replace(/\\/g, "/").split("/").pop()?.replace(/\.[^.]+$/, "");
      if (stem && stem.length >= 2 && txt.includes(stem)) return true;
    }
  } catch {}
  return false;
}

/** Tokenize a shell command string preserving quoted arguments for accurate test-arg matching. */
function tokenizeShellCommand(cmd: string): string[] {
  const tokens: string[] = [];
  const re = /'[^']*'|"[^"]*"|\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) {
    tokens.push(m[0]!);
  }
  return tokens;
}

/** Resolve `pnpm --filter <pkg>` / `--prefix <dir>` / `--cwd <dir>` base directory for package-relative test args. */
function resolveCommandBaseDir(
  tokens: readonly string[],
  canonCwd: string,
  repoRoot: string,
): string {
  let filterArg: string | undefined;
  let explicitDirArg: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!.replace(/^["']|["']$/g, "");
    if ((tok === "--filter" || tok === "-F") && i + 1 < tokens.length) {
      filterArg = tokens[i + 1]!.replace(/^["']|["']$/g, "");
      break;
    }
    if (tok.startsWith("--filter=")) {
      filterArg = tok.slice("--filter=".length).replace(/^["']|["']$/g, "");
      break;
    }
    if ((tok === "--prefix" || tok === "--cwd" || tok === "--dir" || tok === "-C") && i + 1 < tokens.length) {
      explicitDirArg = tokens[i + 1]!.replace(/^["']|["']$/g, "");
      break;
    }
    if (tok.startsWith("--prefix=") || tok.startsWith("--dir=")) {
      explicitDirArg = tok.slice(tok.indexOf("=") + 1).replace(/^["']|["']$/g, "");
      break;
    }
  }

  if (explicitDirArg) {
    const cand = resolve(canonCwd, explicitDirArg);
    if (existsSync(cand)) {
      try { return canonicalExistingPath(cand); } catch { return cand; }
    }
  }

  if (filterArg) {
    const stripped = filterArg.replace(/^\.{3}|^\^/, "").replace(/\.{3}$/, "").replace(/^\{|\}$/g, "");
    // Direct directory selector (e.g. `./packages/app` or `packages/app`)
    for (const base of [canonCwd, repoRoot]) {
      const cand = resolve(base, stripped);
      if (existsSync(cand)) {
        try {
          if (statSync(cand).isDirectory()) return canonicalExistingPath(cand);
        } catch {}
      }
    }
    // Package name lookup across workspace containers & `pnpm-workspace.yaml` globs
    const candidateParentDirs = new Set<string>([repoRoot]);
    const defaultContainers = ["packages", "apps", "extensions", "libs", "services", "crates", "workspaces"];
    for (const c of defaultContainers) {
      const d = join(repoRoot, c);
      if (existsSync(d)) candidateParentDirs.add(d);
    }
    try {
      const wsYaml = join(repoRoot, "pnpm-workspace.yaml");
      if (existsSync(wsYaml)) {
        const raw = readFileSync(wsYaml, "utf8");
        for (const m of raw.matchAll(/^\s*-\s*['"]?([^'"\n#]+?)['"]?\s*$/gm)) {
          const pat = m[1]!.trim().replace(/\/\*+$/, "").replace(/^\.\//, "");
          if (!pat || pat.startsWith("!")) continue;
          const d = resolve(repoRoot, pat);
          if (existsSync(d)) candidateParentDirs.add(d);
        }
      }
    } catch {}
    for (const parent of candidateParentDirs) {
      // Check parent itself
      try {
        const pj = join(parent, "package.json");
        if (existsSync(pj) && JSON.parse(readFileSync(pj, "utf8"))?.name === stripped) {
          return canonicalExistingPath(parent);
        }
      } catch {}
      // Check immediate children of container dir
      try {
        for (const ent of readdirSync(parent, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith(".") || ent.name === "node_modules") continue;
          const childDir = join(parent, ent.name);
          const pj = join(childDir, "package.json");
          if (!existsSync(pj)) continue;
          try {
            if (JSON.parse(readFileSync(pj, "utf8"))?.name === stripped) {
              return canonicalExistingPath(childDir);
            }
          } catch {}
        }
      } catch {}
    }
  }

  return canonCwd;
}

function buildHeadOracleTestCommand(
  originalCmd: string,
  newlyAddedRepoRels: ReadonlySet<string>,
  canonCwd: string,
  repoRoot: string,
): { cmd?: string; pytestArgs?: string[] } {
  if (newlyAddedRepoRels.size === 0) {
    const p = parsePytestCommand(originalCmd, canonCwd);
    return { cmd: originalCmd, ...(p ? { pytestArgs: p.pytestArgs } : {}) };
  }

  const tokens = tokenizeShellCommand(originalCmd.trim());
  const cmdBaseDir = resolveCommandBaseDir(tokens, canonCwd, repoRoot);
  const kept: string[] = [];
  let removedAny = false;
  for (const tok of tokens) {
    const cleanTok = tok.replace(/^["']|["']$/g, "");
    const normTok = normRel(cleanTok);
    const repoFromCmdBase = toRepoRel(cleanTok, cmdBaseDir, repoRoot);
    const repoFromCwd = toRepoRel(cleanTok, canonCwd, repoRoot);
    if (
      newlyAddedRepoRels.has(normTok)
      || newlyAddedRepoRels.has(repoFromCmdBase)
      || newlyAddedRepoRels.has(repoFromCwd)
    ) {
      removedAny = true;
      continue;
    }
    kept.push(tok);
  }

  if (!removedAny) {
    // Command runs test discovery (e.g. `pytest -q`, `npm test`, `vitest run`) — removing the file in CoW world suffices!
    const p = parsePytestCommand(originalCmd, canonCwd);
    return { cmd: originalCmd, ...(p ? { pytestArgs: p.pytestArgs } : {}) };
  }

  // Strictly require at least one pre-existing test arg to remain — NEVER fall back to arbitrary `git ls-files` tests!
  const hasRemainingTestArg = kept.some(t => isTestLikePath(normRel(t.replace(/^["']|["']$/g, ""))));
  if (!hasRemainingTestArg) return {};

  const cmd = kept.join(" ");
  const p = parsePytestCommand(cmd, canonCwd);
  return { cmd, ...(p ? { pytestArgs: p.pytestArgs } : {}) };
}

/** Extract enclosing function/method symbol name at 1-based `line` AND all declared symbol names in a file. */
function inspectEnclosingAndDeclaredSymbols(
  sourceText: string,
  ext: string,
  targetLine?: number,
): { enclosingSymbol?: string; declaredSymbols: Set<string> } {
  const declaredSymbols = new Set<string>();
  let enclosingSymbol: string | undefined;

  if (JS_TS_EXTS.has(ext)) {
    const ts = loadTypeScript();
    if (ts) {
      const scriptKind = ext === ".tsx"
        ? ts.ScriptKind.TSX
        : ext === ".jsx"
          ? ts.ScriptKind.JSX
          : ext === ".ts" || ext === ".mts" || ext === ".cts"
            ? ts.ScriptKind.TS
            : ts.ScriptKind.JS;
      const sf = ts.createSourceFile(`head-check${ext}`, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
      const targetOffset = targetLine !== undefined
        ? sf.getPositionOfLineAndCharacter(Math.max(0, Math.min(targetLine - 1, sf.getLineStarts().length - 1)), 0)
        : -1;

      const visit = (node: TypeScriptModule.Node, classCtx?: string): void => {
        let symName: string | undefined;
        let nextClass = classCtx;
        if (ts.isClassDeclaration(node) && node.name?.text) {
          nextClass = node.name.text;
          declaredSymbols.add(nextClass);
        } else if (ts.isFunctionDeclaration(node) && node.name?.text) {
          symName = node.name.text;
        } else if (
          (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))
          && node.name
        ) {
          const raw = node.name.getText(sf).replace(/^["']|["']$/g, "");
          if (raw) {
            symName = classCtx ? `${classCtx}.${raw}` : raw;
            declaredSymbols.add(raw);
          }
        } else if (ts.isConstructorDeclaration(node) && classCtx) {
          symName = `${classCtx}.constructor`;
        } else if (
          ts.isVariableDeclaration(node)
          && ts.isIdentifier(node.name)
          && node.initializer
          && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
        ) {
          symName = node.name.text;
        }
        if (symName) {
          declaredSymbols.add(symName);
          if (targetLine !== undefined) {
            const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
            if (targetLine >= startLine && targetLine <= endLine) {
              enclosingSymbol = symName;
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, nextClass));
      };
      void targetOffset;
      visit(sf);
      return { enclosingSymbol, declaredSymbols };
    }
  }

  const lines = sourceText.split("\n");
  if (ext === ".py") {
    const defs: Array<{ name: string; line: number; indent: number }> = [];
    for (let i = 0; i < lines.length; i++) {
      const m = /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(lines[i]!);
      if (m) {
        const indent = m[1]!.replace(/\t/g, "    ").length;
        const name = m[2]!;
        declaredSymbols.add(name);
        defs.push({ name, line: i + 1, indent });
      }
    }
    if (targetLine !== undefined && targetLine >= 1 && targetLine <= lines.length) {
      const rawTarget = lines[targetLine - 1]!;
      const targetIndent = (rawTarget.match(/^[ \t]*/) ?? [""])[0]!.replace(/\t/g, "    ").length;
      for (let i = defs.length - 1; i >= 0; i--) {
        const d = defs[i]!;
        if (d.line > targetLine) continue;
        if (d.line === targetLine || d.indent < targetIndent) {
          // Verify no non-blank line at <= d.indent appeared between d.line and targetLine
          let broken = false;
          for (let ln = d.line + 1; ln < targetLine; ln++) {
            const text = lines[ln - 1]!;
            if (!text.trim() || text.trimStart().startsWith("#")) continue;
            const ind = (text.match(/^[ \t]*/) ?? [""])[0]!.replace(/\t/g, "    ").length;
            if (ind <= d.indent) { broken = true; break; }
          }
          if (!broken) {
            enclosingSymbol = d.name;
            break;
          }
        }
      }
    }
    return { enclosingSymbol, declaredSymbols };
  }

  // Rust / Go / C-like fallback
  const fnRe = ext === ".rs"
    ? /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/
    : ext === ".go"
      ? /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/
      : /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/;
  for (let i = 0; i < lines.length; i++) {
    const m = fnRe.exec(lines[i]!);
    if (m?.[1]) {
      declaredSymbols.add(m[1]);
      if (targetLine !== undefined && i + 1 <= targetLine) {
        enclosingSymbol = m[1];
      }
    }
  }
  return { enclosingSymbol, declaredSymbols };
}

/**
 * Gate (a): verify `mutant.file` existed at `HEAD` (`git cat-file -e HEAD:<rel>`) AND that the
 * modified line overlaps a symbol/function that already existed at `HEAD` (never a greenfield function!).
 */
async function verifyMutantExistedAtHead(params: {
  repoRoot: string;
  repoRel: string;
  currentSource: string;
  line: number;
  ext: string;
  headSourceCache: Map<string, string | null>;
  signal?: AbortSignal;
}): Promise<boolean> {
  const { repoRoot, repoRel, currentSource, line, ext, headSourceCache, signal } = params;
  let headText = headSourceCache.get(repoRel);
  if (headText === undefined) {
    try {
      // Single git process: checks HEAD:<repoRel> existence (like `cat-file -e`) and returns bytes in one call.
      const { stdout } = await execFileP("git", ["cat-file", "-p", `HEAD:${repoRel}`], {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 2_500,
        maxBuffer: 2 * 1024 * 1024,
        signal,
      });
      headText = normalizeToLF(stripBom(String(stdout ?? "")).text);
    } catch {
      headText = null;
    }
    headSourceCache.set(repoRel, headText);
  }
  if (headText === null) return false;

  const curInfo = inspectEnclosingAndDeclaredSymbols(currentSource, ext, line);
  if (curInfo.enclosingSymbol) {
    const headInfo = inspectEnclosingAndDeclaredSymbols(headText, ext);
    if (headInfo.declaredSymbols.has(curInfo.enclosingSymbol)) return true;
    // Also match method basename if class name changed or unqualified
    const shortName = curInfo.enclosingSymbol.includes(".")
      ? curInfo.enclosingSymbol.split(".").pop()!
      : curInfo.enclosingSymbol;
    return headInfo.declaredSymbols.has(shortName);
  }
  // Top-level code in an existing HEAD file: let Gate (c) runtime coverage witness prove execution.
  return headText.trim().length > 0;
}

/**
 * Gate (c): Synthesize a 1-line Runtime Coverage Witness throw-trap at `line` (`throw new Error("__jeito_cov__")`
 * / `raise RuntimeError("__jeito_cov__")` / `panic!("__jeito_cov__")`) that preserves valid syntax so running
 * `headOracle` proves whether `HEAD`'s pre-existing tests actually execute that exact line at runtime!
 */
function isJsTsSyntaxClean(sourceText: string, ext: string): boolean {
  const ts = loadTypeScript();
  if (!ts) return true;
  const scriptKind = ext === ".tsx"
    ? ts.ScriptKind.TSX
    : ext === ".jsx"
      ? ts.ScriptKind.JSX
      : ext === ".ts" || ext === ".mts" || ext === ".cts"
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(`cov${ext}`, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const diags = (sf as { parseDiagnostics?: unknown[] }).parseDiagnostics;
  return !Array.isArray(diags) || diags.length === 0;
}

function synthesizeCoverageThrowTrap(sourceText: string, line: number, ext: string): string | null {
  const lines = sourceText.split("\n");
  if (line < 1 || line > lines.length) return null;

  if (JS_TS_EXTS.has(ext)) {
    const ts = loadTypeScript();
    if (ts) {
      const scriptKind = ext === ".tsx"
        ? ts.ScriptKind.TSX
        : ext === ".jsx"
          ? ts.ScriptKind.JSX
          : ext === ".ts" || ext === ".mts" || ext === ".cts"
            ? ts.ScriptKind.TS
            : ts.ScriptKind.JS;
      const sf = ts.createSourceFile(`cov${ext}`, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
      // If target line is inside a concise arrow function body (`() => expr`), replace the arrow body
      // so the trap fires ONLY when the arrow is called (never on module import!).
      let conciseArrowBody: { start: number; end: number } | undefined;
      const findArrow = (node: TypeScriptModule.Node): void => {
        if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
          const bStart = sf.getLineAndCharacterOfPosition(node.body.getStart(sf)).line + 1;
          const bEnd = sf.getLineAndCharacterOfPosition(node.body.getEnd()).line + 1;
          if (line >= bStart && line <= bEnd) {
            conciseArrowBody = { start: node.body.getStart(sf), end: node.body.getEnd() };
          }
        }
        ts.forEachChild(node, findArrow);
      };
      findArrow(sf);
      if (conciseArrowBody) {
        const cand = `${sourceText.slice(0, conciseArrowBody.start)}{ throw new Error("__jeito_cov__"); }${sourceText.slice(conciseArrowBody.end)}`;
        if (isJsTsSyntaxClean(cand, ext)) return cand;
      }
    }

    const rawLine = lines[line - 1]!;
    const trimmed = rawLine.trimStart();
    if (/^else\s+if\s*\(/.test(trimmed)) {
      const mutated = lines.slice();
      mutated[line - 1] = rawLine.replace(/else\s+if\s*\(/, 'else if ((() => { throw new Error("__jeito_cov__"); })(), ');
      const cand = mutated.join("\n");
      if (isJsTsSyntaxClean(cand, ext)) return cand;
    }
    // Walk back out of open parentheses/brackets to the statement start line
    let insertIdx = line - 1;
    while (insertIdx > 0) {
      const prevTrim = lines[insertIdx - 1]!.trimEnd();
      if (/[(\[,?:+\-*/&|=]$/.test(prevTrim) && !prevTrim.endsWith("=>") && !prevTrim.endsWith("{") && !prevTrim.endsWith(";")) {
        insertIdx--;
        continue;
      }
      break;
    }
    const indent = (lines[insertIdx]!.match(/^[ \t]*/) ?? [""])[0]!;
    const mutated = lines.slice();
    mutated.splice(insertIdx, 0, `${indent}if (Boolean(1)) throw new Error("__jeito_cov__");`);
    const cand = mutated.join("\n");
    if (isJsTsSyntaxClean(cand, ext)) return cand;
    return null;
  }

  if (ext === ".py") {
    const rawLine = lines[line - 1]!;
    const trimmed = rawLine.trimStart();
    if (/\blambda\b[^:]*:/.test(trimmed)) {
      const mutated = lines.slice();
      mutated[line - 1] = rawLine.replace(/(\blambda\b[^:]*:).*/, '$1 (_ for _ in ()).throw(RuntimeError("__jeito_cov__"))');
      return mutated.join("\n");
    }
    if (/^(?:async\s+)?def\s+[^:]+:\s*\S/.test(trimmed)) {
      const mutated = lines.slice();
      mutated[line - 1] = rawLine.replace(/^([ \t]*(?:async\s+)?def\s+[^:]+:).*/, '$1 raise RuntimeError("__jeito_cov__")');
      return mutated.join("\n");
    }
    if (/^elif\s+/.test(trimmed)) {
      const mutated = lines.slice();
      mutated[line - 1] = rawLine.replace(/^([ \t]*elif\s+)/, `$1exec('raise RuntimeError("__jeito_cov__")') or `);
      return mutated.join("\n");
    }
    // Walk back out of open parens/brackets or trailing `\` continuations to find statement start
    let insertIdx = line - 1;
    while (insertIdx > 0) {
      const prev = lines[insertIdx - 1]!;
      if (prev.trimEnd().endsWith("\\")) {
        insertIdx--;
        continue;
      }
      // Count unmatched opening brackets from nearest def/class/block header down to insertIdx
      let openDepth = 0;
      for (let k = Math.max(0, insertIdx - 20); k < insertIdx; k++) {
        for (const ch of lines[k]!) {
          if (ch === "(" || ch === "[" || ch === "{") openDepth++;
          else if (ch === ")" || ch === "]" || ch === "}") openDepth = Math.max(0, openDepth - 1);
        }
      }
      if (openDepth > 0) {
        insertIdx--;
        continue;
      }
      break;
    }
    const indent = (lines[insertIdx]!.match(/^[ \t]*/) ?? [""])[0]!;
    const mutated = lines.slice();
    mutated.splice(insertIdx, 0, `${indent}raise RuntimeError("__jeito_cov__")`);
    return mutated.join("\n");
  }

  if (ext === ".rs") {
    const rawLine = lines[line - 1]!;
    const trimmed = rawLine.trimStart();
    if (/^else\s+if\s+/.test(trimmed)) {
      const mutated = lines.slice();
      mutated[line - 1] = rawLine.replace(/^([ \t]*else\s+if\s+)/, '$1{ panic!("__jeito_cov__"); } && ');
      return mutated.join("\n");
    }
    const indent = (rawLine.match(/^[ \t]*/) ?? [""])[0]!;
    const mutated = lines.slice();
    mutated.splice(line - 1, 0, `${indent}if true { panic!("__jeito_cov__"); }`);
    return mutated.join("\n");
  }

  if (ext === ".go") {
    const rawLine = lines[line - 1]!;
    const indent = (rawLine.match(/^[ \t]*/) ?? [""])[0]!;
    const mutated = lines.slice();
    mutated.splice(line - 1, 0, `${indent}if true { panic("__jeito_cov__") }`);
    return mutated.join("\n");
  }

  return null;
}

/** Run diff-scoped adversarial mutants in isolated CoW worlds against Tier-1 `affected_tests`. */
function finalizeMutantsResult(
  base: Omit<DiffMutantsResult, "text" | "killed" | "survived" | "survivors">,
): DiffMutantsResult {
  return {
    ...base,
    killed: base.killedCount,
    survived: base.survivingMutants.length,
    survivors: base.survivingMutants,
    text: formatMutantsText(base),
  };
}

export async function runDiffMutants(options: RunDiffMutantsOptions): Promise<DiffMutantsResult> {
  const started = performance.now();
  const maxMutants = Math.max(1, Math.min(24, Math.trunc(options.maxMutants ?? MAX_MUTANTS_DEFAULT)));
  const maxSurvivors = Math.max(1, Math.min(6, Math.trunc(options.maxSurvivors ?? MAX_SURVIVING_MUTANTS)));

  const canonCwd = (() => {
    try { return canonicalExistingPath(options.cwd); } catch { return resolve(options.cwd); }
  })();
  // Eagerly start ephemeral `os.fork()` pytest zygote BEFORE `resolveGitRepoRoot` + `git diff`
  // so Python/pytest pre-import overlaps completely with git inspection & mutant synthesis!
  const explicitTestCmd = typeof options.testCmd === "string" && options.testCmd.trim() ? options.testCmd.trim() : undefined;
  let parsedPytest = explicitTestCmd ? parsePytestCommand(explicitTestCmd, canonCwd) : null;
  const defaultBudget = parsedPytest ? DEFAULT_PYTEST_MUTANTS_BUDGET_MS : DEFAULT_MUTANTS_BUDGET_MS;
  const budgetMs = Math.max(500, Math.min(15_000, Math.trunc(options.timeoutMs ?? defaultBudget)));
  const deadline = started + budgetMs;
  let eagerZygotePromise: Promise<PytestZygote | null> | null = parsedPytest
    ? PytestZygote.start({
      pythonBin: parsedPytest.pythonBin,
      sourceRoot: canonCwd,
      startupTimeoutMs: Math.max(500, Math.min(2_500, budgetMs - 500)),
      signal: options.signal,
    })
    : null;
  const cleanupEagerZygote = () => {
    if (!eagerZygotePromise) return;
    const p = eagerZygotePromise;
    eagerZygotePromise = null;
    p.then((z) => z?.close(), () => {});
  };
  const repoRoot = await resolveGitRepoRoot(canonCwd, options.signal);

  // 1. Collect modified lines per file (from explicit `targets` or `git diff HEAD`)
  const modifiedByFile = new Map<string, Set<number>>();
  const affectedTargets: AffectedTestTarget[] = [];

  if (Array.isArray(options.targets) && options.targets.length > 0) {
    for (const t of options.targets) {
      const rawNorm = normRel(t.path);
      let rel = rawNorm;
      if (
        rel
        && !(options.baseOverrides && Object.prototype.hasOwnProperty.call(options.baseOverrides, rel))
        && !existsSync(resolve(canonCwd, rel))
        && existsSync(resolve(repoRoot, rel))
      ) {
        const converted = toCwdRel(rel, repoRoot, canonCwd);
        if (converted) rel = converted;
      }
      if (!rel || isTestLikePath(rel)) continue;
      let totalLines = 200;
      const ov = options.baseOverrides?.[rel];
      if (typeof ov === "string") {
        totalLines = ov.split("\n").length;
      } else {
        try {
          const abs = resolve(canonCwd, rel);
          if (existsSync(abs) && statSync(abs).size <= MAX_SOURCE_FILE_BYTES) {
            totalLines = readFileSync(abs, "utf8").split("\n").length;
          }
        } catch {}
      }
      const lineSet = rangesToLineSet(t.ranges, totalLines);
      if (lineSet.size > 0) {
        modifiedByFile.set(rel, lineSet);
        affectedTargets.push({ path: rel, ...(t.ranges?.length ? { ranges: t.ranges } : {}) });
      }
    }
  } else {
    const gitLines = await collectGitDiffHeadModifiedLines(canonCwd, options.signal, repoRoot);
    for (const [rel, lines] of gitLines.entries()) {
      if (isTestLikePath(rel) || lines.size === 0) continue;
      modifiedByFile.set(rel, lines);
      const sorted = [...lines].sort((a, b) => a - b);
      affectedTargets.push({ path: rel, ranges: [[sorted[0]!, sorted[sorted.length - 1]!]] });
    }
  }
  if (modifiedByFile.size === 0) {
    cleanupEagerZygote();
    return finalizeMutantsResult({
      ok: true,
      status: "no_mutants" as const,
      mutantsSynthesized: 0,
      mutantsTested: 0,
      killedCount: 0,
      stillbornCount: 0,
      survivingMutants: [],
      timedOut: false,
      elapsedMs: Number((performance.now() - started).toFixed(2)),
    });
  }

  // 2. Synthesize up to 6 high-value mutants (including up to 3 `sibling_field` twins) on modified code lines ONLY
  const mutants = await synthesizeMutantsForChanges({
    root: canonCwd,
    modifiedByFile,
    baseOverrides: options.baseOverrides,
    maxMutants,
    signal: options.signal,
  });

  if (mutants.length === 0) {
    cleanupEagerZygote();
    return finalizeMutantsResult({
      ok: true,
      status: "no_mutants" as const,
      mutantsSynthesized: 0,
      mutantsTested: 0,
      killedCount: 0,
      stillbornCount: 0,
      survivingMutants: [],
      timedOut: false,
      elapsedMs: Number((performance.now() - started).toFixed(2)),
    });
  }

  // 2b & 3. Run single-process self-authored test check in parallel with Tier-1 `affected_tests` discovery!
  let testCmd = typeof options.testCmd === "string" && options.testCmd.trim() ? options.testCmd.trim() : undefined;
  const [selfAuthoredTestFiles, affected] = await Promise.all([
    detectSelfAuthoredTestPathsFast(canonCwd, repoRoot, options.baseOverrides, options.signal),
    !testCmd
      ? findAffectedTests({
        cwd: canonCwd,
        targets: affectedTargets,
        overrides: options.baseOverrides,
        signal: options.signal,
      })
      : Promise.resolve(undefined),
  ]);
  if (!testCmd && affected) {
    const chosenEntries = affected.tier1.length > 0
      ? [...affected.tier1]
      : affected.tier2.length > 0
        ? [...affected.tier2]
        : [];
    // Include newly-added/modified self-authored tests ONLY if they actually reference a modified target!
    const hasPyTarget = affectedTargets.some(t => t.path.endsWith(".py"));
    const hasJsTarget = affectedTargets.some(t => JS_TS_EXTS.has(extname(t.path).toLowerCase()));
    const chosenPaths = new Set(chosenEntries.map(e => normRel(e.path)));
    for (const sat of selfAuthoredTestFiles) {
      const matchesLang = (hasPyTarget && sat.endsWith(".py")) || (hasJsTarget && JS_TS_EXTS.has(extname(sat).toLowerCase()));
      const satProjectRel = normRel(relative(affected.projectRoot, resolve(canonCwd, sat)));
      const entryPath = satProjectRel && !satProjectRel.startsWith("..") ? satProjectRel : sat;
      if (matchesLang && !chosenPaths.has(entryPath) && testFileMentionsAnyTarget(canonCwd, sat, affectedTargets)) {
        chosenPaths.add(entryPath);
        chosenEntries.push({ path: entryPath, tier: 1, hops: 0, reason: "self_authored_test" });
      }
    }
    if (chosenEntries.length > 0) {
      testCmd = synthesizeTestRunnerCommand(canonCwd, affected.projectRoot, chosenEntries).command;
    } else if (affected.command) {
      testCmd = affected.command;
    }
  }
  if (!testCmd) {
    cleanupEagerZygote();
    return finalizeMutantsResult({
      ok: true,
      status: "no_affected_tests" as const,
      mutantsSynthesized: mutants.length,
      mutantsTested: 0,
      killedCount: 0,
      stillbornCount: 0,
      survivingMutants: [],
      ...(selfAuthoredTestFiles.length > 0 ? { selfAuthoredTestFiles } : {}),
      timedOut: false,
      elapsedMs: Number((performance.now() - started).toFixed(2)),
    });
  }
  // 3a. Await eager (or start) ephemeral `os.fork()` Python `pytest` Zygote alongside baseline CoW world fork!
  if (!parsedPytest) {
    parsedPytest = parsePytestCommand(testCmd, canonCwd);
  }
  const bootRemaining = Math.max(400, Math.min(2_500, Math.floor(deadline - performance.now())));
  const zygoteStartPromise = eagerZygotePromise ?? (
    parsedPytest
      ? PytestZygote.start({
        pythonBin: parsedPytest.pythonBin,
        sourceRoot: canonCwd,
        startupTimeoutMs: bootRemaining,
        signal: options.signal,
      })
      : Promise.resolve(null)
  );
  eagerZygotePromise = null;
  const [startedZygote, baselineFork] = await Promise.all([
    zygoteStartPromise,
    forkWorld({
      cwd: canonCwd,
      sessionId: options.sessionId ? `${options.sessionId}-mut-base` : "mut-base",
      ...(options.baseOverrides ? { files: options.baseOverrides } : {}),
      signal: options.signal,
    }),
  ]);
  let zygote: PytestZygote | null = startedZygote;
  const usedPytestZygote = Boolean(zygote);

  const execInWorld = async (worldId: string, worldPath: string, timeoutMs: number): Promise<{ exitCode: number | null; timedOut: boolean; output: string }> => {
    if (zygote && parsedPytest) {
      try {
        return await zygote.run({
          worldPath,
          args: parsedPytest.pytestArgs,
          timeoutMs,
          signal: options.signal,
        });
      } catch {
        // Fall back to direct `runInWorld` if zygote exited unexpectedly
        zygote.close();
        zygote = null;
      }
    }
    const res = await runInWorld({
      worldId,
      command: testCmd!,
      timeoutMs,
      signal: options.signal,
    });
    return { exitCode: res.exitCode, timedOut: res.timedOut, output: res.output };
  };

  try {
    // 3b. Baseline preflight: run `testCmd` ONCE in a CoW world before mutating so a broken baseline
    //     is NEVER falsely counted as "killed" (`ok: true, status: "clean"`).
    if (!baselineFork.ok || !baselineFork.world) {
      return finalizeMutantsResult({
        ok: false,
        status: "error" as const,
        mutantsSynthesized: mutants.length,
        mutantsTested: 0,
        killedCount: 0,
        stillbornCount: 0,
        survivingMutants: [],
        affectedTestCommand: testCmd,
        usedPytestZygote,
        timedOut: false,
        elapsedMs: Number((performance.now() - started).toFixed(2)),
        error: baselineFork.error ?? "Failed to fork baseline world before mutation testing",
      });
    }
    try {
      const baselineRemaining = Math.max(250, Math.floor(deadline - performance.now()));
      const baselineRun = await execInWorld(baselineFork.world.id, baselineFork.world.worldPath, baselineRemaining);
      if (baselineRun.timedOut) {
        return finalizeMutantsResult({
          ok: false,
          status: "skipped_slow_suite" as const,
          mutantsSynthesized: mutants.length,
          mutantsTested: 0,
          killedCount: 0,
          stillbornCount: 0,
          survivingMutants: [],
          affectedTestCommand: testCmd,
          usedPytestZygote,
          timedOut: true,
          elapsedMs: Number((performance.now() - started).toFixed(2)),
          error: "Baseline test suite timed out; skipped mutation testing",
        });
      }
      if (baselineRun.exitCode !== 0) {
        return finalizeMutantsResult({
          ok: false,
          status: "baseline_failing" as const,
          mutantsSynthesized: mutants.length,
          mutantsTested: 0,
          killedCount: 0,
          stillbornCount: 0,
          survivingMutants: [],
          affectedTestCommand: testCmd,
          usedPytestZygote,
          timedOut: false,
          elapsedMs: Number((performance.now() - started).toFixed(2)),
          error: "Baseline affected tests failed before mutation testing",
        });
      }
    } finally {
      cleanupWorld(baselineFork.world.id, usedPytestZygote ? { skipProcessSweep: true } : undefined);
    }

    // 4. Execute each mutant in an isolated CoW world within the <=4s total cap!
    const survivingMutants: SurvivingMutant[] = [];
    const killedSpecMutants: SynthesizedMutant[] = [];
    let mutantsTested = 0;
    let killedCount = 0;
    let stillbornCount = 0;
    let timedOut = false;

    // Overlap CoW world forks with serialized zygote execution so `forkWorld` never blocks the critical path.
    const CONCURRENCY = Math.min(4, mutants.length);
    let nextIdx = 0;

    const runWorker = async () => {
      while (true) {
        if (options.signal?.aborted) break;
        if (survivingMutants.length >= maxSurvivors) break;
        const remaining = deadline - performance.now();
        if (remaining <= 120) {
          timedOut = true;
          break;
        }
        const idx = nextIdx++;
        if (idx >= mutants.length) break;
        const mutant = mutants[idx]!;

        const worldFiles: Record<string, string | null> = {
          ...(options.baseOverrides ?? {}),
          [mutant.file]: mutant.mutatedContent,
        };
        const forked = await forkWorld({
          cwd: canonCwd,
          sessionId: options.sessionId ? `${options.sessionId}-mut` : "mut",
          files: worldFiles,
          signal: options.signal,
        });
        if (!forked.ok || !forked.world) continue;

        try {
          const runRemaining = Math.max(150, Math.floor(deadline - performance.now()));
          if (runRemaining <= 150) {
            timedOut = true;
            break;
          }
          const runRes = await execInWorld(forked.world.id, forked.world.worldPath, runRemaining);
          if (runRes.timedOut) {
            timedOut = true;
            continue;
          }
          if (runRes.exitCode === 0) {
            mutantsTested++;
            if (survivingMutants.length < maxSurvivors) {
              survivingMutants.push({
                file: mutant.file,
                line: mutant.line,
                kind: mutant.kind,
                original: mutant.original,
                mutated: mutant.mutated,
                ...(mutant.twinFrom ? { twinFrom: mutant.twinFrom } : {}),
                ...(mutant.twinTo ? { twinTo: mutant.twinTo } : {}),
                reason: "all affected tests still passed",
              });
            }
          } else if (isStillbornExecutionOutput(runRes.output, mutant.mutatedField)) {
            stillbornCount++;
          } else {
            mutantsTested++;
            killedCount++;
            if (
              selfAuthoredTestFiles.length > 0
              && (mutant.kind === "sibling_field" || mutant.kind === "boundary")
            ) {
              killedSpecMutants.push(mutant);
            }
          }
        } finally {
          cleanupWorld(forked.world.id, usedPytestZygote ? { skipProcessSweep: true } : undefined);
        }
      }
    };

    await Promise.all(Array.from({ length: CONCURRENCY }, () => runWorker()));

    // 4b. Wave H4 Self-Authored Oracle Cross-Check (`[UNCONSTRAINED SPEC CHOICE (SELF-AUTHORED ORACLE ONLY)]`):
    //     Strictly gated on ALL THREE witnesses so greenfield files/functions NEVER false-positive:
    //     (a) `mutant.file` existed at `HEAD` (`git cat-file -e HEAD:<rel>`) AND the modified line overlaps
    //         a symbol/function that already existed at `HEAD` (not a newly added greenfield function),
    //     (b) pre-existing `affected.tier1`/`tier2` is non-empty AFTER excluding `newlyAddedTestFiles`
    //         (and `buildHeadOracleTestCommand` has NO `git ls-files` fallback!), AND
    //     (c) Runtime Coverage Witness: injecting a 1-line throw-trap (`__jeito_cov__`) at `mutant.file:mutant.line`
    //         MUST fail `headOracle` — if `headOracle` still passes when that line throws, `HEAD` has 0% runtime coverage!
    const unconstrainedSpecChoices: UnconstrainedSpecChoice[] = [];
    if (
      selfAuthoredTestFiles.length > 0
      && killedSpecMutants.length > 0
      && !options.signal?.aborted
      && (deadline - performance.now()) > 180
    ) {
      const sortedCandidates = [...killedSpecMutants].sort((a, b) =>
        (a.kind === "sibling_field" ? 0 : 1) - (b.kind === "sibling_field" ? 0 : 1)
        || b.priority - a.priority,
      );
      const headSourceCache = new Map<string, string | null>();
      const uniqueCandRepoRels = [...new Set(sortedCandidates.slice(0, 4).map(c => toRepoRel(c.file, canonCwd, repoRoot)))];
      const [{ headTestOverrides, newlyAddedRepoRels }] = await Promise.all([
        loadHeadTestOverrides(canonCwd, repoRoot, selfAuthoredTestFiles, options.signal),
        Promise.all(uniqueCandRepoRels.map(async (repoRel) => {
          try {
            const { stdout } = await execFileP("git", ["cat-file", "-p", `HEAD:${repoRel}`], {
              cwd: repoRoot,
              encoding: "utf8",
              timeout: 2_500,
              maxBuffer: 2 * 1024 * 1024,
              signal: options.signal,
            });
            headSourceCache.set(repoRel, normalizeToLF(stripBom(String(stdout ?? "")).text));
          } catch {
            headSourceCache.set(repoRel, null);
          }
        })),
      ]);
      // Gate (b): when reverse-graph `affected` was computed, require at least one pre-existing tier1/tier2 test!
      const hasPreExistingAffected = !affected || [...affected.tier1, ...affected.tier2].some((e) => {
        const entryRepoRel = toRepoRel(e.path, affected.projectRoot, repoRoot);
        return !newlyAddedRepoRels.has(entryRepoRel);
      });
      const headOracle = hasPreExistingAffected
        ? buildHeadOracleTestCommand(testCmd, newlyAddedRepoRels, canonCwd, repoRoot)
        : {};

      if (headOracle.cmd && (deadline - performance.now()) > 150) {
        // Gate (a): keep ONLY mutants whose file AND enclosing symbol already existed at `HEAD`!
        const eligible: Array<{ mutant: SynthesizedMutant; covTrapContent: string | null }> = [];
        for (const cand of sortedCandidates) {
          if (eligible.length >= 2) break;
          const ext = extname(cand.file).toLowerCase();
          const ov = options.baseOverrides?.[cand.file];
          let curSource = typeof ov === "string" ? ov : undefined;
          if (curSource === undefined) {
            try {
              curSource = readFileSync(resolve(canonCwd, cand.file), "utf8");
            } catch {
              continue;
            }
          }
          const normalizedCur = normalizeToLF(stripBom(curSource).text);
          const repoRel = toRepoRel(cand.file, canonCwd, repoRoot);
          const existedAtHead = await verifyMutantExistedAtHead({
            repoRoot,
            repoRel,
            currentSource: normalizedCur,
            line: cand.line,
            ext,
            headSourceCache,
            signal: options.signal,
          });
          if (!existedAtHead) continue;
          const covTrapContent = synthesizeCoverageThrowTrap(normalizedCur, cand.line, ext);
          if (!covTrapContent) continue;
          eligible.push({ mutant: cand, covTrapContent });
        }
        if (eligible.length > 0 && (deadline - performance.now()) > 150) {
          const execHeadOracle = async (
            worldId: string,
            worldPath: string,
            timeoutMs: number,
          ): Promise<{ exitCode: number | null; timedOut: boolean; output: string }> => {
            if (zygote && headOracle.pytestArgs) {
              try {
                return await zygote.run({
                  worldPath,
                  args: headOracle.pytestArgs,
                  timeoutMs,
                  signal: options.signal,
                });
              } catch {
                zygote.close();
                zygote = null;
              }
            }
            const r = await runInWorld({ worldId, command: headOracle.cmd!, timeoutMs, signal: options.signal });
            return { exitCode: r.exitCode, timedOut: r.timedOut, output: r.output };
          };

          if (zygote && headOracle.pytestArgs) {
            // Serialized `os.fork()` pytest zygote: reuse ONE single CoW world across head-base,
            // head-mutant, and throw-trap coverage witness via 0.1ms in-place file swaps (0 extra CoW forks!).
            const headWorld = await forkWorld({
              cwd: canonCwd,
              sessionId: options.sessionId ? `${options.sessionId}-head-oracle` : "head-oracle",
              files: { ...(options.baseOverrides ?? {}), ...headTestOverrides },
              signal: options.signal,
            });
            if (headWorld.ok && headWorld.world) {
              try {
                const remBase = Math.max(200, Math.floor(deadline - performance.now()));
                const baseRes = await execHeadOracle(headWorld.world.id, headWorld.world.worldPath, remBase);
                const headPassesEdit = !baseRes.timedOut && baseRes.exitCode === 0;
                if (headPassesEdit) {
                  const origByFile = new Map<string, string>();
                  const covFiredByLineKey = new Map<string, boolean>();
                  for (const { mutant, covTrapContent } of eligible) {
                    if (options.signal?.aborted) break;
                    const rem = Math.floor(deadline - performance.now());
                    if (rem <= 150) break;
                    const targetAbs = resolve(headWorld.world.worldPath, mutant.file);
                    if (!origByFile.has(mutant.file)) {
                      try { origByFile.set(mutant.file, readFileSync(targetAbs, "utf8")); } catch { continue; }
                    }
                    try {
                      writeFileSync(targetAbs, mutant.mutatedContent, "utf8");
                      const mutRes = await execHeadOracle(headWorld.world.id, headWorld.world.worldPath, Math.max(200, rem));
                      if (!mutRes.timedOut && mutRes.exitCode === 0 && covTrapContent) {
                        const lineKey = `${mutant.file}:${mutant.line}`;
                        let covFired = covFiredByLineKey.get(lineKey);
                        if (covFired === undefined) {
                          const covRem = Math.floor(deadline - performance.now());
                          if (covRem <= 150) break;
                          writeFileSync(targetAbs, covTrapContent, "utf8");
                          const covRes = await execHeadOracle(headWorld.world.id, headWorld.world.worldPath, Math.max(200, covRem));
                          covFired = !covRes.timedOut
                            && covRes.exitCode !== 0
                            && (covRes.output.includes("__jeito_cov__") || !isStillbornExecutionOutput(covRes.output));
                          covFiredByLineKey.set(lineKey, covFired);
                        }
                        if (covFired) {
                          unconstrainedSpecChoices.push({
                            file: mutant.file,
                            line: mutant.line,
                            kind: mutant.kind,
                            original: mutant.original,
                            mutated: mutant.mutated,
                            ...(mutant.twinFrom ? { twinFrom: mutant.twinFrom } : {}),
                            ...(mutant.twinTo ? { twinTo: mutant.twinTo } : {}),
                            selfAuthoredTestFiles,
                            message: `[UNCONSTRAINED SPEC CHOICE (SELF-AUTHORED ORACLE ONLY)] ${mutant.file}:${mutant.line}: HEAD tests pass BOTH your edit and semantic neighbor \`${mutant.mutated}\` — only your newly-added test distinguishes them. Verify against spec or surface this fork to the user.`,
                          });
                        }
                      }
                    } finally {
                      const orig = origByFile.get(mutant.file);
                      if (orig !== undefined) {
                        try { writeFileSync(targetAbs, orig, "utf8"); } catch {}
                      }
                    }
                  }
                }
              } finally {
                cleanupWorld(headWorld.world.id, { skipProcessSweep: true });
              }
            }
          } else {
            const [headBaseWorld, ...headMutWorlds] = await Promise.all([
              forkWorld({
                cwd: canonCwd,
                sessionId: options.sessionId ? `${options.sessionId}-head-oracle` : "head-oracle",
                files: { ...(options.baseOverrides ?? {}), ...headTestOverrides },
                signal: options.signal,
              }),
              ...eligible.map((item, idx) =>
                forkWorld({
                  cwd: canonCwd,
                  sessionId: options.sessionId ? `${options.sessionId}-head-twin-${idx}` : `head-twin-${idx}`,
                  files: {
                    ...(options.baseOverrides ?? {}),
                    ...headTestOverrides,
                    [item.mutant.file]: item.mutant.mutatedContent,
                  },
                  signal: options.signal,
                }),
              ),
            ]);

            try {
              const headRem = Math.max(200, Math.floor(deadline - performance.now()));
              const [baseRes, ...mutResults] = await Promise.all([
                headBaseWorld.ok && headBaseWorld.world
                  ? execHeadOracle(headBaseWorld.world.id, headBaseWorld.world.worldPath, headRem)
                  : Promise.resolve(null),
                ...eligible.map((_, idx) => {
                  const mw = headMutWorlds[idx];
                  return mw?.ok && mw.world
                    ? execHeadOracle(mw.world.id, mw.world.worldPath, headRem)
                    : Promise.resolve(null);
                }),
              ]);
              const headPassesEdit = Boolean(baseRes && !baseRes.timedOut && baseRes.exitCode === 0);

              if (headPassesEdit) {
                const survivingIndices: number[] = [];
                for (let i = 0; i < eligible.length; i++) {
                  const mr = mutResults[i];
                  if (mr && !mr.timedOut && mr.exitCode === 0 && headMutWorlds[i]?.ok && headMutWorlds[i]?.world && eligible[i]?.covTrapContent) {
                    survivingIndices.push(i);
                  }
                }
                // Gate (c): Runtime Coverage Witness — deduplicated by `file:line`, overwrite `mutant.file` in-place
                // inside an isolated CoW world with the 1-line `__jeito_cov__` throw-trap (0 extra CoW fork!)!
                const covRem = Math.floor(deadline - performance.now());
                if (survivingIndices.length > 0 && covRem > 150 && !options.signal?.aborted) {
                  const repIndexByLineKey = new Map<string, number>();
                  for (const i of survivingIndices) {
                    const m = eligible[i]!.mutant;
                    const key = `${m.file}:${m.line}`;
                    if (!repIndexByLineKey.has(key)) repIndexByLineKey.set(key, i);
                  }
                  const covFiredByLineKey = new Map<string, boolean>();
                  await Promise.all(
                    [...repIndexByLineKey.entries()].map(async ([lineKey, i]) => {
                      const { mutant, covTrapContent } = eligible[i]!;
                      const mw = headMutWorlds[i]!;
                      try {
                        writeFileSync(resolve(mw.world!.worldPath, mutant.file), covTrapContent!, "utf8");
                      } catch {
                        covFiredByLineKey.set(lineKey, false);
                        return;
                      }
                      const covRes = await execHeadOracle(mw.world!.id, mw.world!.worldPath, Math.max(200, covRem));
                      const fired = !covRes.timedOut
                        && covRes.exitCode !== 0
                        && (covRes.output.includes("__jeito_cov__") || !isStillbornExecutionOutput(covRes.output));
                      covFiredByLineKey.set(lineKey, fired);
                    }),
                  );
                  for (const i of survivingIndices) {
                    const mutant = eligible[i]!.mutant;
                    const lineKey = `${mutant.file}:${mutant.line}`;
                    if (covFiredByLineKey.get(lineKey)) {
                      unconstrainedSpecChoices.push({
                        file: mutant.file,
                        line: mutant.line,
                        kind: mutant.kind,
                        original: mutant.original,
                        mutated: mutant.mutated,
                        ...(mutant.twinFrom ? { twinFrom: mutant.twinFrom } : {}),
                        ...(mutant.twinTo ? { twinTo: mutant.twinTo } : {}),
                        selfAuthoredTestFiles,
                        message: `[UNCONSTRAINED SPEC CHOICE (SELF-AUTHORED ORACLE ONLY)] ${mutant.file}:${mutant.line}: HEAD tests pass BOTH your edit and semantic neighbor \`${mutant.mutated}\` — only your newly-added test distinguishes them. Verify against spec or surface this fork to the user.`,
                      });
                    }
                  }
                }
              }
            } finally {
              if (headBaseWorld.ok && headBaseWorld.world) {
                cleanupWorld(headBaseWorld.world.id, usedPytestZygote ? { skipProcessSweep: true } : undefined);
              }
              for (const mw of headMutWorlds) {
                if (mw?.ok && mw.world) {
                  cleanupWorld(mw.world.id, usedPytestZygote ? { skipProcessSweep: true } : undefined);
                }
              }
            }
          }
        }
      }
    }
    const status: DiffMutantsResult["status"] = survivingMutants.length > 0 ? "survivors_found" : "clean";
    return finalizeMutantsResult({
      ok: survivingMutants.length === 0,
      status,
      mutantsSynthesized: mutants.length,
      mutantsTested,
      killedCount,
      stillbornCount,
      survivingMutants,
      ...(selfAuthoredTestFiles.length > 0 ? { selfAuthoredTestFiles } : {}),
      ...(unconstrainedSpecChoices.length > 0 ? { unconstrainedSpecChoices } : {}),
      affectedTestCommand: testCmd,
      usedPytestZygote,
      timedOut,
      elapsedMs: Number((performance.now() - started).toFixed(2)),
    });
  } finally {
    zygote?.close();
  }
}
