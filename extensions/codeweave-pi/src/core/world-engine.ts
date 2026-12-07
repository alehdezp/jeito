// Shared `World Engine` O(1) Copy-on-Write Sandboxes + Parallel Multiverse `world.shootout` (`Wave D1`).
// Re-exports all CoW sandbox primitives (`forkWorld`, `runInWorld`, `cleanupWorld`, etc.)
// and implements deterministic parallel plan shootouts comparing:
//   { testsPassed, brokenCallers, promiseViolations, diffLines, survivingMutants }

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type * as TypeScriptModule from "typescript";
import { findAffectedTests, type AffectedTestTarget } from "./affected-tests.ts";
import { evaluateArchitecturalPromises, type ArchitecturalPromiseViolation } from "./architectural-promises.ts";
import { runDiffMutants, type SurvivingMutant } from "./diff-mutants.ts";
import type { RecoverEditAuthority } from "./patch-apply.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { graphQueryWithPiNav, graphSyncWithPiNav } from "./pi-nav-native.ts";
import { stripCommentsOnly } from "./source-mask.ts";
import { detectProjectRoot } from "./project-root.ts";
import { resolveGitDirFast } from "./project-profile.ts";
import type { ShadowBrokenCaller } from "./shadow-workspace.ts";
import {
  cleanupWorld,
  forkWorld,
  MAX_WORLD_RUN_TIMEOUT_MS,
  runInWorld,
  type WorldCloneMethod,
  type WorldPlanInput,
} from "./world-sandbox.ts";
const execFileP = promisify(execFile);

export {
  assertContainedWorldPath,
  cleanupAllWorlds,
  cleanupSessionWorlds,
  cleanupWorld,
  DEFAULT_WORLD_TTL_MS,
  forkWorld,
  getWorldHandle,
  MAX_WORLD_RUN_TIMEOUT_MS,
  reapExpiredWorlds,
  runInWorld,
  worldsBaseDir,
  type AppliedWorldFile,
  type ForkWorldResult,
  type RunInWorldResult,
  type WorldCleanupResult,
  type WorldCloneMethod,
  type WorldHandle,
  type WorldPlanInput,
} from "./world-sandbox.ts";

export interface WorldSurfacePlumbingMetrics {
  surfaceDrops: string[];
  netProdLocDelta: number;
  netBranchDelta: number;
  netOptionalFlagDelta: number;
  plumbingDelta: number;
}

export interface WorldShootoutPlanResult {
  name: string;
  ok: boolean;
  testsPassed: boolean | null;
  testExitCode: number | null;
  testCommand?: string;
  testOutput?: string;
  prodContractFailures: number;
  brokenTestMocks: number;
  brokenCallers: number;
  brokenCallerDetails: ShadowBrokenCaller[];
  promiseViolations: number;
  promiseViolationDetails: ArchitecturalPromiseViolation[];
  diffLines: number;
  netProdLocDelta: number;
  plumbingDelta: number;
  surfaceDrops: string[];
  warnings: string[];
  survivingMutants: number;
  survivingMutantDetails: SurvivingMutant[];
  cloneMethod?: WorldCloneMethod;
  worldId?: string;
  elapsedMs: number;
  error?: string;
}

export interface WorldShootoutResult {
  ok: boolean;
  status: "ready" | "error";
  plans: Record<string, WorldShootoutPlanResult>;
  matrix: WorldShootoutPlanResult[];
  recommended?: string;
  elapsedMs: number;
  text: string;
  error?: string;
}

export interface WorldShootoutOptions {
  cwd: string;
  plans: Record<string, WorldPlanInput>;
  testCmd?: string;
  sessionId?: string;
  timeoutMs?: number;
  runMutants?: boolean;
  keepWorlds?: boolean;
  signal?: AbortSignal;
  recoverAuthority?: RecoverEditAuthority;
}

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.[A-Za-z0-9]+$|(?:^|\/)test_[^/]+\.py$/i;

const JS_TS_SURFACE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const UI_OR_STYLE_EXT_RE = /\.(?:tsx|jsx|html|vue|svelte|css|scss|less)$/;
const ZERO_CSS_VALUE_RE = /^0(?:px|rem|em|%)?$/i;

const requireTsWorld = createRequire(import.meta.url);
let cachedTsWorld: typeof TypeScriptModule | null | undefined;
function loadTsWorld(): typeof TypeScriptModule | null {
  if (cachedTsWorld !== undefined) return cachedTsWorld;
  try {
    cachedTsWorld = requireTsWorld("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTsWorld = null;
  }
  return cachedTsWorld;
}

const PROTECTED_SAFETY_GUARDS: Array<{ label: string; re: RegExp }> = [
  { label: "timer.unref()", re: /\.unref\s*\?\.\s*\(|\.unref\s*\(/g },
  { label: "rate-limit/cooldown guard", re: /\b(?:rateLimit|rate_limit|cooldown|throttle|retryAfter|maxAttempts|topFitBypass)\b/g },
  { label: "lock/idempotency/If-Match guard", re: /\b(?:If-Match|idempotency|acquireLock|withLock|mutex|semaphore)\b/gi },
];

const CSS_TOKEN_DEF_RE = /(--(?:radius|color|space|font|shadow|border|z)-[A-Za-z0-9_-]+)\s*:\s*([^;\n}]+)/g;
const CSS_TOKEN_REF_RE = /(--(?:radius|color|space|font|shadow|border|z)-[A-Za-z0-9_-]+)/g;
const BRANCH_TOKEN_RE = /\b(?:if|else\s+if|switch|case|catch)\b|\?\?|\|\|/g;
const OPTIONAL_FLAG_OR_SHIM_RE = /\b(?:is|has|should|skip|allow|disable|enable|use|legacy|fallback|force)[A-Z][A-Za-z0-9_]*\?\s*:\s*boolean\b|\?\.\s*\([^)]*\)\s*\?\?/g;
const INTERACTIVE_OPEN_TAG_RE = /<(button|input|select|textarea|form)\b([^>]*)>/gi;

function countMatches(text: string, re: RegExp): number {
  let n = 0;
  re.lastIndex = 0;
  while (re.exec(text) !== null) n++;
  return n;
}

function hasMatch(text: string, re: RegExp): boolean {
  re.lastIndex = 0;
  return re.test(text);
}

function blankPreservingNewlines(raw: string): string {
  return raw.replace(/[^\r\n]/g, " ");
}

function stripCommentsForSurface(text: string, ext: string): string {
  if (!text) return "";
  let out = text;
  if (ext === ".html" || ext === ".vue" || ext === ".svelte" || ext === ".tsx" || ext === ".jsx") {
    out = out.replace(/<!--[\s\S]*?-->/g, blankPreservingNewlines);
    out = out.replace(/\{\/\*[\s\S]*?\*\/\}/g, blankPreservingNewlines);
  }
  return stripCommentsOnly(out, ext);
}

function escapeRegExpLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Remove unreferenced, non-exported local helper functions from comment-stripped source so
 * deleting dead helpers (e.g. `_unusedRetryHelper`) never triggers false guard/control drop penalties.
 */
function stripDeadLocalFunctions(commentFree: string, ext: string): string {
  if (!commentFree) return "";
  let current = commentFree;

  if (JS_TS_SURFACE_EXTS.has(ext)) {
    const ts = loadTsWorld();
    if (ts) {
      const scriptKind = ext === ".tsx"
        ? ts.ScriptKind.TSX
        : ext === ".jsx"
          ? ts.ScriptKind.JSX
          : ext === ".ts" || ext === ".mts" || ext === ".cts"
            ? ts.ScriptKind.TS
            : ts.ScriptKind.JS;
      for (let pass = 0; pass < 3; pass++) {
        const sf = ts.createSourceFile(`surface${ext}`, current, ts.ScriptTarget.Latest, true, scriptKind);
        const deadSpans: Array<[number, number]> = [];
        for (const stmt of sf.statements) {
          const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
          if (mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword)) {
            continue;
          }
          let fnName: string | undefined;
          if (ts.isFunctionDeclaration(stmt) && stmt.name?.text) {
            fnName = stmt.name.text;
          } else if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
            const decl = stmt.declarationList.declarations[0]!;
            if (
              ts.isIdentifier(decl.name)
              && decl.initializer
              && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
            ) {
              fnName = decl.name.text;
            }
          }
          if (!fnName) continue;
          const start = stmt.getStart(sf);
          const end = stmt.getEnd();
          const outside = `${current.slice(0, start)} ${current.slice(end)}`;
          const refRe = new RegExp(`\\b${escapeRegExpLiteral(fnName)}\\b`);
          if (!refRe.test(outside)) {
            deadSpans.push([start, end]);
          }
        }
        if (deadSpans.length === 0) break;
        // Blank dead spans from end to start to keep offsets intact
        deadSpans.sort((a, b) => b[0] - a[0]);
        for (const [start, end] of deadSpans) {
          current = current.slice(0, start) + blankPreservingNewlines(current.slice(start, end)) + current.slice(end);
        }
      }
      return current;
    }
  }

  if (ext === ".py") {
    for (let pass = 0; pass < 3; pass++) {
      const lines = current.split("\n");
      const deadRanges: Array<[number, number]> = [];
      for (let i = 0; i < lines.length; i++) {
        const m = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(lines[i]!);
        if (!m) continue;
        const fnName = m[1]!;
        if (fnName.startsWith("test_") || (fnName.startsWith("__") && fnName.endsWith("__"))) continue;
        // Skip decorated top-level functions (e.g. `@app.route`, `@pytest.fixture`)
        let prev = i - 1;
        while (prev >= 0 && lines[prev]!.trim() === "") prev--;
        if (prev >= 0 && lines[prev]!.trimStart().startsWith("@")) continue;
        let end = i + 1;
        while (end < lines.length) {
          const ln = lines[end]!;
          if (ln.trim() !== "" && !/^[ \t]/.test(ln)) break;
          end++;
        }
        const outside = [...lines.slice(0, i), ...lines.slice(end)].join("\n");
        if (!new RegExp(`\\b${escapeRegExpLiteral(fnName)}\\b`).test(outside)) {
          deadRanges.push([i, end]);
        }
        i = end - 1;
      }
      if (deadRanges.length === 0) break;
      for (const [s, e] of deadRanges) {
        for (let k = s; k < e; k++) lines[k] = "";
      }
      current = lines.join("\n");
    }
  }

  return current;
}

function extractAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]{1,80})"|'([^']{1,80})'|\\{\\s*([A-Za-z0-9_$.-]+)\\s*\\})`, "i");
  const m = re.exec(attrs);
  const val = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
  return val || undefined;
}

/**
 * Extract the set of unique interactive control identities (`tag:idOrLabel`) so deduplicating two
 * identical `<button>Save</button>` branches into one shared component produces 0 false drop penalty,
 * while actually deleting a distinct control still triggers `[UNREQUESTED CAPABILITY/GUARD DROP]`.
 */
function collectInteractiveControls(cleanText: string, out: Map<string, string>): void {
  INTERACTIVE_OPEN_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INTERACTIVE_OPEN_TAG_RE.exec(cleanText)) !== null) {
    const tag = m[1]!.toLowerCase();
    const attrs = m[2] ?? "";
    const isSelfClosing = /\/\s*$/.test(attrs);
    let innerLabel: string | undefined;
    if (!isSelfClosing && tag !== "input") {
      const afterIdx = m.index + m[0].length;
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const tail = cleanText.slice(afterIdx, afterIdx + 400);
      const cm = closeRe.exec(tail);
      if (cm) {
        const rawInner = tail.slice(0, cm.index)
          .replace(/<[^>]+>/g, " ")
          .replace(/\{[^}]*\}/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        if (rawInner) innerLabel = rawInner.slice(0, 64);
      }
    }
    const ident =
      extractAttr(attrs, "id")
      ?? extractAttr(attrs, "data-testid")
      ?? extractAttr(attrs, "aria-label")
      ?? extractAttr(attrs, "name")
      ?? innerLabel
      ?? extractAttr(attrs, "placeholder")
      ?? extractAttr(attrs, "onclick")
      ?? extractAttr(attrs, "action")
      ?? extractAttr(attrs, "type")
      ?? "control";
    const normIdent = ident.toLowerCase().replace(/\s+/g, " ").trim();
    const key = `${tag}:${normIdent}`;
    if (!out.has(key)) {
      out.set(key, normIdent === "control" ? `<${tag}>` : `<${tag}> (${ident})`);
    }
  }
}

function collectCssTokens(
  cleanText: string,
  defs: Map<string, Set<string>>,
  refs: Set<string>,
): void {
  CSS_TOKEN_DEF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CSS_TOKEN_DEF_RE.exec(cleanText)) !== null) {
    const tok = m[1]!;
    const val = m[2]!.trim();
    refs.add(tok);
    let set = defs.get(tok);
    if (!set) { set = new Set(); defs.set(tok, set); }
    set.add(val);
  }
  CSS_TOKEN_REF_RE.lastIndex = 0;
  while ((m = CSS_TOKEN_REF_RE.exec(cleanText)) !== null) {
    refs.add(m[1]!);
  }
}

function countNonBlankLines(text: string): number {
  if (!text) return 0;
  let n = 0;
  for (const l of text.split("\n")) {
    if (l.trim().length > 0) n++;
  }
  return n;
}

/**
 * Decompose file edits into Protected Surface (`Σ_surface`: interactive UI control identities,
 * CSS custom-property tokens with non-zero values, and live reachable operational/safety guard kinds)
 * vs Accidental Plumbing (`Π_plumbing`: net prod LOC, branches, optional flags/shims).
 *
 * Strips comments & dead unreferenced local functions before counting, and aggregates `Σ_surface`
 * across the whole plan's file set so deleting comments/dead helpers, deduplicating identical UI
 * branches, or moving CSS tokens/guards across files gets 0 false penalty!
 */
export function analyzeSurfaceAndPlumbing(
  pairs: ReadonlyArray<{ relPath: string; beforeText: string; afterText: string }>,
): WorldSurfacePlumbingMetrics {
  const surfaceDrops: string[] = [];
  let netProdLocDelta = 0;
  let netBranchDelta = 0;
  let netOptionalFlagDelta = 0;

  const beforeControls = new Map<string, string>();
  const afterControls = new Map<string, string>();
  const beforeCssDefs = new Map<string, Set<string>>();
  const afterCssDefs = new Map<string, Set<string>>();
  const beforeCssTokens = new Set<string>();
  const afterCssTokens = new Set<string>();
  const beforeGuardKinds = new Set<string>();
  const afterGuardKinds = new Set<string>();

  for (const { relPath, beforeText, afterText } of pairs) {
    if (TEST_FILE_RE.test(relPath)) continue;
    const ext = extname(relPath).toLowerCase();
    const isUiOrStyle = UI_OR_STYLE_EXT_RE.test(ext);

    const beforeCommentFree = stripCommentsForSurface(beforeText, ext);
    const afterCommentFree = stripCommentsForSurface(afterText, ext);
    const beforeLive = stripDeadLocalFunctions(beforeCommentFree, ext);
    const afterLive = stripDeadLocalFunctions(afterCommentFree, ext);

    // 1. Aggregate Protected Surface (Σ_surface) across the whole plan's file set
    if (isUiOrStyle) {
      collectInteractiveControls(beforeLive, beforeControls);
      collectInteractiveControls(afterLive, afterControls);
      collectCssTokens(beforeCommentFree, beforeCssDefs, beforeCssTokens);
      collectCssTokens(afterCommentFree, afterCssDefs, afterCssTokens);
    }

    for (const guard of PROTECTED_SAFETY_GUARDS) {
      if (hasMatch(beforeLive, guard.re)) beforeGuardKinds.add(guard.label);
      if (hasMatch(afterLive, guard.re)) afterGuardKinds.add(guard.label);
    }

    // 2. Accidental Plumbing (Π_plumbing) delta
    netProdLocDelta += countNonBlankLines(afterText) - countNonBlankLines(beforeText);
    netBranchDelta += countMatches(afterCommentFree, BRANCH_TOKEN_RE) - countMatches(beforeCommentFree, BRANCH_TOKEN_RE);
    netOptionalFlagDelta += countMatches(afterCommentFree, OPTIONAL_FLAG_OR_SHIM_RE) - countMatches(beforeCommentFree, OPTIONAL_FLAG_OR_SHIM_RE);
  }

  // Compare aggregated whole-plan Σ_surface sets
  for (const [key, label] of beforeControls.entries()) {
    if (!afterControls.has(key)) {
      surfaceDrops.push(`dropped ${label}`);
    }
  }
  for (const tok of beforeCssTokens) {
    if (!afterCssTokens.has(tok)) {
      surfaceDrops.push(`dropped CSS token ${tok}`);
    } else {
      const bVals = beforeCssDefs.get(tok);
      const aVals = afterCssDefs.get(tok);
      if (bVals && bVals.size > 0 && aVals && aVals.size > 0) {
        const hadNonZero = [...bVals].some(v => !ZERO_CSS_VALUE_RE.test(v));
        const allZeroAfter = [...aVals].every(v => ZERO_CSS_VALUE_RE.test(v));
        if (hadNonZero && allZeroAfter) {
          const firstBefore = [...bVals].find(v => !ZERO_CSS_VALUE_RE.test(v)) ?? [...bVals][0]!;
          const firstAfter = [...aVals][0]!;
          surfaceDrops.push(`zeroed CSS token ${tok} (${firstBefore} -> ${firstAfter})`);
        }
      }
    }
  }
  for (const guardLabel of beforeGuardKinds) {
    if (!afterGuardKinds.has(guardLabel)) {
      surfaceDrops.push(`dropped ${guardLabel}`);
    }
  }

  // Never reward deleting branches/guards (`if`/`catch`/`??`); only penalize net branch accretion.
  const plumbingDelta = netProdLocDelta + Math.max(0, netBranchDelta) * 4 + netOptionalFlagDelta * 12;
  return {
    surfaceDrops,
    netProdLocDelta,
    netBranchDelta,
    netOptionalFlagDelta,
    plumbingDelta,
  };
}

const MOCK_FAILURE_SIGNAL_RE = /\b(?:vi\.fn|jest\.fn|vi\.mock|jest\.mock|toHaveBeenCalled(?:Times|With)?|mockReturnValue|mockImplementation|spy|MockFunction)\b/i;
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

const TAP_SUMMARY_FAIL_RE = /^\s*(?:ℹ|#)\s+fail\s+(\d+)\s*$/m;
const JEST_VITEST_FAIL_RE = /\bTests:?\s+(\d+)\s+failed\b/i;
const PYTEST_FAIL_RE = /=+\s+.*?(\d+)\s+failed\b.*?=+/i;
const TAP_FAILING_HEADER_RE = /^\s*✖\s+failing tests:\s*$/i;

/** Separate real production contract failures from brittle `vi.fn()`/`jest.mock()` mock-only test failures. */
export function classifyTestFailureOutput(
  testsPassed: boolean | null,
  output: string | undefined,
): { prodContractFailures: number; brokenTestMocks: number } {
  if (testsPassed !== false) return { prodContractFailures: 0, brokenTestMocks: 0 };
  const text = stripAnsi(String(output ?? ""));
  const lines = text.split("\n");
  let mockSignals = 0;
  let prodTestHeaders = 0;
  let prodErrorLines = 0;
  for (const line of lines) {
    if (TAP_FAILING_HEADER_RE.test(line)) continue;
    const isFailLine = /(?:FAIL|AssertionError|Expected:|Received:|✖|×|Error:|TypeError:|ReferenceError:)/.test(line);
    if (!isFailLine && !MOCK_FAILURE_SIGNAL_RE.test(line)) continue;
    if (MOCK_FAILURE_SIGNAL_RE.test(line)) {
      mockSignals++;
    } else if (isFailLine) {
      if (/^\s*(?:FAIL\b|FAILED\b|✖\s+\S|×\s+\S|not ok\s+\d+)/.test(line)) {
        prodTestHeaders++;
      } else {
        prodErrorLines++;
      }
    }
  }
  const summaryMatch = TAP_SUMMARY_FAIL_RE.exec(text)
    ?? JEST_VITEST_FAIL_RE.exec(text)
    ?? PYTEST_FAIL_RE.exec(text);
  const summaryFailed = summaryMatch ? Number(summaryMatch[1]) : 0;
  const prodCount = summaryFailed > 0
    ? summaryFailed
    : (prodTestHeaders > 0 ? prodTestHeaders : (prodErrorLines > 0 ? 1 : 0));

  if (mockSignals > 0 && prodCount === 0) {
    return { prodContractFailures: 0, brokenTestMocks: Math.max(1, mockSignals) };
  }
  if (mockSignals > 0 && prodCount > 0) {
    // Check if the failure block is purely an assertion on a mock spy (e.g. `AssertionError: expected spy to be called`)
    const nonMockProdFail = lines.some(
      l => /(?:AssertionError|TypeError|RangeError|ReferenceError)/.test(l) && !MOCK_FAILURE_SIGNAL_RE.test(l),
    );
    if (!nonMockProdFail) {
      return { prodContractFailures: 0, brokenTestMocks: Math.max(1, summaryFailed || mockSignals) };
    }
    return { prodContractFailures: Math.max(1, prodCount), brokenTestMocks: mockSignals };
  }
  return { prodContractFailures: Math.max(1, prodCount), brokenTestMocks: 0 };
}

export function planPenaltyScore(p: WorldShootoutPlanResult): number {
  if (!p.ok) return 1_000_000;
  let score = 0;
  if (p.testsPassed === false) {
    if (p.prodContractFailures === 0 && p.brokenTestMocks > 0) {
      score += 15_000 + p.brokenTestMocks * 500;
    } else {
      score += 100_000 + p.prodContractFailures * 1_000;
    }
  } else if (p.testsPassed === null) {
    score += 500;
  }
  // Hard anti-bulldozer floor: unauthorized Σ_surface drop gets +50,000 per drop & ZERO deletion credit!
  if (p.surfaceDrops.length > 0) {
    score += p.surfaceDrops.length * 50_000;
  } else {
    // Capability-monotonic plumbing compression: reward net plumbing/branch reduction, penalize accretion
    score += Math.max(-400, Math.min(400, p.plumbingDelta * 5));
  }
  score += p.brokenCallers * 1_000;
  score += p.promiseViolations * 800;
  score += p.survivingMutants * 150;
  return score;
}

function formatShootoutMatrix(
  matrix: readonly WorldShootoutPlanResult[],
  recommended: string | undefined,
  elapsedMs: number,
): string {
  const lines: string[] = [
    `[World Shootout — ${matrix.length} CoW world(s) in parallel · ${elapsedMs.toFixed(0)}ms]`,
  ];
  const colW = Math.min(28, Math.max(8, ...matrix.map(r => r.name.length + 2)));
  lines.push(`  ${"Plan".padEnd(colW)} | Tests     | ProdFail | MockFail | SurfaceDrops | ΔPlumb | BrokenCallers | Mutants`);
  lines.push(`  ${"-".repeat(colW)}-+-----------+----------+----------+--------------+--------+---------------+--------`);
  for (const r of matrix) {
    const label = `${r.name}${r.name === recommended ? " ★" : ""}`.slice(0, colW).padEnd(colW);
    const testsLbl = !r.ok
      ? "ERR"
      : r.testsPassed === true
        ? "PASS"
        : r.testsPassed === false
          ? (r.prodContractFailures === 0 && r.brokenTestMocks > 0 ? "MOCK-FAIL" : "FAIL")
          : "NONE";
    const plumbStr = r.plumbingDelta > 0 ? `+${r.plumbingDelta}` : String(r.plumbingDelta);
    lines.push(
      `  ${label} | ${testsLbl.padStart(9)} | ${String(r.prodContractFailures).padStart(8)} | ${String(r.brokenTestMocks).padStart(8)} | ${String(r.surfaceDrops.length).padStart(12)} | ${plumbStr.padStart(6)} | ${String(r.brokenCallers).padStart(13)} | ${String(r.survivingMutants).padStart(7)}`,
    );
  }
  for (const r of matrix) {
    for (const w of r.warnings) {
      lines.push(`  ! ${r.name}: ${w}`);
    }
  }
  lines.push(recommended ? `Recommended: ${recommended}` : "Recommended: none (no clean passing plan)");
  return lines.join("\n");
}
/**
 * Run candidate plans side-by-side in parallel CoW worlds against real `affected_tests`
 * (or explicit `testCmd`, jailed with `NO_NETWORK` & `<=30s` timeout), returning a
 * deterministic comparison matrix: `{ testsPassed, brokenCallers, promiseViolations, diffLines, survivingMutants }`.
 */
export async function shootoutWorlds(options: WorldShootoutOptions): Promise<WorldShootoutResult> {
  const started = performance.now();
  const planEntries = Object.entries(options.plans ?? {}).filter(([, v]) =>
    (typeof v === "string" && v.trim().length > 0)
    || (Boolean(v) && typeof v === "object" && !Array.isArray(v)),
  );
  if (planEntries.length === 0) {
    return {
      ok: false,
      status: "error",
      plans: {},
      matrix: [],
      elapsedMs: Number((performance.now() - started).toFixed(2)),
      text: "world.shootout requires at least one named plan (e.g. { plans: { planA, planB } }).",
      error: "world.shootout requires at least one named plan.",
    };
  }

  const rawCwd = resolve(options.cwd);
  const canonCwd = (() => {
    try { return existsSync(rawCwd) ? canonicalExistingPath(rawCwd) : rawCwd; } catch { return rawCwd; }
  })();
  const detectedRoot = detectProjectRoot(canonCwd).root;
  const canonRoot = (() => {
    try { return existsSync(detectedRoot) ? canonicalExistingPath(detectedRoot) : detectedRoot; } catch { return detectedRoot; }
  })();

  // Ensure native graph is warm once up front (non-blocking if already warm) so parallel seam_audit calls are accurate
  const probe = await graphQueryWithPiNav({
    root: canonRoot,
    op: "reach",
    from: ".",
    cycles: false,
    timeoutMs: 120,
    signal: options.signal,
  }).catch(() => undefined);
  if (!probe || probe.ready === false) {
    await graphSyncWithPiNav({ root: canonRoot, timeoutMs: 2_500, signal: options.signal }).catch(() => undefined);
  }

  const perRunTimeout = Math.max(
    500,
    Math.min(
      MAX_WORLD_RUN_TIMEOUT_MS,
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
        ? Math.trunc(options.timeoutMs)
        : 20_000,
    ),
  );
  const explicitTestCmd = typeof options.testCmd === "string" && options.testCmd.trim()
    ? options.testCmd.trim()
    : undefined;

  const evaluateOnePlan = async ([name, plan]: [string, WorldPlanInput]): Promise<WorldShootoutPlanResult> => {
    const planStart = performance.now();
    const forked = await forkWorld({
      cwd: canonCwd,
      sessionId: options.sessionId ? `${options.sessionId}-${name}` : `shootout-${name}`,
      plan,
      signal: options.signal,
      recoverAuthority: options.recoverAuthority,
    });

    if (!forked.ok || !forked.world) {
      return {
        name,
        ok: false,
        testsPassed: false,
        testExitCode: null,
        prodContractFailures: 0,
        brokenTestMocks: 0,
        brokenCallers: 0,
        brokenCallerDetails: [],
        promiseViolations: 0,
        promiseViolationDetails: [],
        diffLines: 0,
        netProdLocDelta: 0,
        plumbingDelta: 0,
        surfaceDrops: [],
        warnings: [],
        survivingMutants: 0,
        survivingMutantDetails: [],
        elapsedMs: Number((performance.now() - planStart).toFixed(2)),
        error: forked.error ?? "Failed to fork/apply candidate plan.",
      };
    }
    const world = forked.world;
    try {
      // Translate cwd-relative overrides to projectRoot-relative overrides for `pi-nav` & `affected_tests`
      const cwdToRootPrefix = relative(canonRoot, canonCwd).replace(/\\/g, "/");
      const toRootRel = (cwdRel: string): string => {
        if (!cwdToRootPrefix || cwdToRootPrefix === "." || cwdToRootPrefix.startsWith("..")) return cwdRel;
        return `${cwdToRootPrefix}/${cwdRel}`;
      };

      const rootOverrides: Record<string, string | null> = {};
      const changedFiles: Array<{ path: string; status: string; ranges?: Array<[number, number]> }> = [];
      const affectedTargets: AffectedTestTarget[] = [];

      for (const f of forked.appliedFiles) {
        const rootRel = toRootRel(f.relPath);
        rootOverrides[rootRel] = forked.overrides[f.relPath] ?? null;
        changedFiles.push({
          path: rootRel,
          status: f.operation === "delete" ? "D" : "M",
          ...(f.touchedRanges.length > 0 ? { ranges: f.touchedRanges } : {}),
        });
        affectedTargets.push({
          path: f.relPath,
          ...(f.touchedRanges.length > 0 ? { ranges: f.touchedRanges } : {}),
        });
      }

      // Resolve test command (explicit `testCmd` or reverse-graph `affected_tests`)
      let testCommand = explicitTestCmd;
      if (!testCommand && affectedTargets.length > 0) {
        const affected = await findAffectedTests({
          cwd: canonCwd,
          targets: affectedTargets,
          overrides: rootOverrides,
          syncIfCold: false,
          signal: options.signal,
        }).catch(() => undefined);
        if (affected?.command) testCommand = affected.command;
      }

      // Run tests in CoW world + seam_audit + architectural promises in parallel!
      const [runRes, seamRes, promisesRes] = await Promise.all([
        testCommand
          ? runInWorld({
            worldId: world.id,
            command: testCommand,
            timeoutMs: perRunTimeout,
            signal: options.signal,
          })
          : Promise.resolve(undefined),
        changedFiles.length > 0
          ? graphQueryWithPiNav<{ brokenCallers?: ShadowBrokenCaller[] }>({
            root: canonRoot,
            op: "seam_audit",
            changedFiles,
            overrides: rootOverrides,
            timeoutMs: 250,
            signal: options.signal,
          }).catch(() => undefined)
          : Promise.resolve(undefined),
        evaluateArchitecturalPromises({
          root: canonCwd,
          overrides: forked.overrides,
          signal: options.signal,
        }).catch(() => undefined),
      ]);

      const testsPassed: boolean | null = runRes ? runRes.exitCode === 0 : null;
      const testExitCode: number | null = runRes ? runRes.exitCode : null;
      const { prodContractFailures, brokenTestMocks } = classifyTestFailureOutput(testsPassed, runRes?.output);
      const brokenCallerDetails = Array.isArray(seamRes?.brokenCallers) ? seamRes!.brokenCallers : [];
      const promiseViolationDetails = promisesRes?.violations ?? [];

      // Compute capability-monotonic Σ_surface vs Π_plumbing metrics across touched files
      const beforeAfterPairs: Array<{ relPath: string; beforeText: string; afterText: string }> = [];
      for (const f of forked.appliedFiles) {
        const origAbs = resolve(canonCwd, f.relPath);
        let beforeText = "";
        try {
          if (existsSync(origAbs) && statSync(origAbs).isFile()) {
            beforeText = readFileSync(origAbs, "utf8");
          }
        } catch {}
        const afterText = forked.overrides[f.relPath] ?? "";
        beforeAfterPairs.push({ relPath: f.relPath, beforeText, afterText });
      }
      const surfaceMetrics = analyzeSurfaceAndPlumbing(beforeAfterPairs);
      const warnings: string[] = [];
      if (surfaceMetrics.surfaceDrops.length > 0) {
        warnings.push(`[UNREQUESTED CAPABILITY/GUARD DROP] ${surfaceMetrics.surfaceDrops.join("; ")}`);
      }

      // Optional fast mutant pass ONLY when tests passed and caller didn't opt out
      let survivingMutantDetails: SurvivingMutant[] = [];
      if (testsPassed === true && options.runMutants !== false && testCommand && affectedTargets.length > 0) {
        const mutRes = await runDiffMutants({
          cwd: canonCwd,
          targets: affectedTargets,
          testCmd: testCommand,
          baseOverrides: forked.overrides,
          maxMutants: 4,
          maxSurvivors: 3,
          timeoutMs: 2_000,
          sessionId: options.sessionId,
          signal: options.signal,
        }).catch(() => undefined);
        if (mutRes?.survivingMutants) {
          survivingMutantDetails = mutRes.survivingMutants;
        }
      }

      const cleanOutput = runRes?.output ? stripAnsi(runRes.output) : undefined;
      const trimmedOutput = cleanOutput
        ? (cleanOutput.length > 1500 ? `${cleanOutput.slice(0, 1500)}\n…[truncated]` : cleanOutput)
        : undefined;

      return {
        name,
        ok: true,
        testsPassed,
        testExitCode,
        ...(testCommand ? { testCommand } : {}),
        ...(trimmedOutput ? { testOutput: trimmedOutput } : {}),
        prodContractFailures,
        brokenTestMocks,
        brokenCallers: brokenCallerDetails.length,
        brokenCallerDetails,
        promiseViolations: promiseViolationDetails.length,
        promiseViolationDetails,
        diffLines: forked.diffLines,
        netProdLocDelta: surfaceMetrics.netProdLocDelta,
        plumbingDelta: surfaceMetrics.plumbingDelta,
        surfaceDrops: surfaceMetrics.surfaceDrops,
        warnings,
        survivingMutants: survivingMutantDetails.length,
        survivingMutantDetails,
        cloneMethod: world.cloneMethod,
        ...(options.keepWorlds ? { worldId: world.id } : {}),
        elapsedMs: Number((performance.now() - planStart).toFixed(2)),
      };
    } finally {
      if (!options.keepWorlds) {
        cleanupWorld(world.id);
      }
    }
  };

  // Run ALL candidate plans in parallel across independent CoW worlds!
  const fullMatrix = await Promise.all(planEntries.map(evaluateOnePlan));
  const plans: Record<string, WorldShootoutPlanResult> = {};
  for (const row of fullMatrix) plans[row.name] = row;
  // Keep compact non-duplicated summary rows in `matrix` (bulky `testOutput` and detail arrays live once in `plans[name]`)
  const matrix = fullMatrix.map(row => ({
    ...row,
    testOutput: undefined,
    brokenCallerDetails: [],
    promiseViolationDetails: [],
    survivingMutantDetails: [],
  }));

  const ranked = [...fullMatrix].sort((a, b) =>
    planPenaltyScore(a) - planPenaltyScore(b) || a.name.localeCompare(b.name),
  );
  const best = ranked[0];
  const recommended = best && best.ok && best.testsPassed !== false && best.surfaceDrops.length === 0
    ? best.name
    : undefined;
  const elapsedMs = Number((performance.now() - started).toFixed(2));

  return {
    ok: fullMatrix.some(r => r.ok),
    status: fullMatrix.some(r => r.ok) ? "ready" : "error",
    plans,
    matrix,
    ...(recommended ? { recommended } : {}),
    elapsedMs,
    text: formatShootoutMatrix(fullMatrix, recommended, elapsedMs),
  };
}

// ============================================================================
// Wave E1: Ephemeral CoW `probeTestInWorld` (`<3s`, `0` workspace dirt)
// ============================================================================

export interface WorldProbeTestOptions {
  cwd: string;
  code: string;
  near?: string;
  baseDiff?: boolean;
  runner?: "vitest" | "jest" | "node" | "pytest" | "go" | "cargo" | "auto" | "custom" | (string & {});
  command?: string;
  timeoutMs?: number;
  nodeLoaderUrl?: string;
  sessionId?: string;
  signal?: AbortSignal;
}

export interface HeadEquivalenceReceipt {
  headSha: string;
  verifiedFiles: string[];
  headExitCode: number | null;
  worktreeExitCode: number | null;
  matchesFailure: boolean;
}

export interface WorldProbeTestRun {
  ok: boolean;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  elapsedMs: number;
  output: string;
}

export interface WorldProbeTestResult {
  ok: boolean;
  status: "passed" | "failed" | "skipped_cold_build" | "error";
  runner?: string;
  command?: string;
  probeFile?: string;
  subCwd?: string;
  worktree?: WorldProbeTestRun;
  head?: WorldProbeTestRun;
  headEquivalence?: HeadEquivalenceReceipt;
  discriminating?: boolean;
  verdict?: "fail_before_fix" | "non_discriminating" | "worktree_failed" | "worktree_passed";
  warning?: string;
  elapsedMs: number;
  text: string;
  error?: string;
}

function probeShellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const PROBE_JSX_EXT_OR_SYNTAX_RE = /\.(?:tsx|jsx)\b|<[A-Z][A-Za-z0-9]*[\s/>]/;
const PROBE_SCAN_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", ".next", ".nuxt", "coverage", ".venv", "venv"]);

function resolveWorldProbeNodeLoaderUrl(explicitUrl?: string): string | undefined {
  if (typeof explicitUrl === "string" && explicitUrl.trim()) return explicitUrl.trim();
  try {
    const siblingRegister = resolve(dirname(fileURLToPath(import.meta.url)), "../../../shell/codemode-resilient-register.ts");
    if (existsSync(siblingRegister)) return pathToFileURL(siblingRegister).href;
  } catch {}
  return undefined;
}

function repoHasJsxFilesBounded(rootDir: string, maxDepth = 3, maxEntries = 200): boolean {
  let seen = 0;
  const walk = (dir: string, depth: number): boolean => {
    if (depth > maxDepth || seen >= maxEntries) return false;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const ent of ents) {
      if (++seen > maxEntries) return false;
      if (ent.name.startsWith(".") || PROBE_SCAN_SKIP_DIRS.has(ent.name)) continue;
      if (ent.isFile() && /\.(?:tsx|jsx)$/i.test(ent.name)) return true;
      if (ent.isDirectory() && depth < maxDepth && walk(join(dir, ent.name), depth + 1)) return true;
    }
    return false;
  };
  return walk(rootDir, 0);
}

function shouldAttachWorldNodeLoader(code: string, probeRelInPkg: string, pkgRoot: string, sourceCanon: string): boolean {
  if (/\.(?:tsx|jsx)$/i.test(probeRelInPkg)) return true;
  if (PROBE_JSX_EXT_OR_SYNTAX_RE.test(code)) return true;
  if (existsSync(join(pkgRoot, "tsconfig.json")) || existsSync(join(sourceCanon, "tsconfig.json"))) return true;
  return repoHasJsxFilesBounded(pkgRoot);
}

function resolveNearestExistingNearDir(nearAbs: string, canonRoot: string): string {
  const root = resolve(canonRoot);
  let cur = existsSync(nearAbs) && statSync(nearAbs).isDirectory()
    ? resolve(nearAbs)
    : dirname(resolve(nearAbs));
  while (cur === root || cur.startsWith(root + sep)) {
    if (existsSync(cur)) {
      try {
        if (statSync(cur).isDirectory()) return cur;
      } catch {}
    }
    if (cur === root) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return root;
}

function detectProbePackageRoot(startAbs: string, canonRoot: string): string {
  let cur = existsSync(startAbs) && statSync(startAbs).isDirectory() ? startAbs : dirname(startAbs);
  const markers = [
    "vitest.config.ts",
    "vitest.config.mts",
    "vitest.config.js",
    "vitest.config.mjs",
    "jest.config.ts",
    "jest.config.js",
    "jest.config.mjs",
    "package.json",
    "pyproject.toml",
    "Cargo.toml",
    "go.mod",
  ];
  while (true) {
    if (markers.some(m => existsSync(join(cur, m)))) {
      return cur;
    }
    if (cur === canonRoot) break;
    const parent = dirname(cur);
    if (parent === cur || !parent.startsWith(canonRoot)) break;
    cur = parent;
  }
  return canonRoot;
}

async function collectGitModifiedTrackedFiles(canonRoot: string): Promise<string[]> {
  try {
    const { stdout } = await execFileP("git", ["diff", "--name-only", "HEAD"], {
      cwd: canonRoot,
      timeout: 1_500,
      maxBuffer: 512 * 1024,
    });
    return [...new Set(
      String(stdout ?? "")
        .split("\n")
        .map(s => s.trim().replace(/\\/g, "/"))
        .filter(Boolean),
    )];
  } catch {
    return [];
  }
}

async function readGitHeadFileBytes(canonRoot: string, relPath: string): Promise<string | null | undefined> {
  try {
    const { stdout } = await execFileP("git", ["show", `HEAD:${relPath}`], {
      cwd: canonRoot,
      timeout: 1_500,
      maxBuffer: 2 * 1024 * 1024,
    });
    return String(stdout ?? "");
  } catch {
    return undefined;
  }
}

function detectProbeLanguageAndFilename(nearRel: string, code: string, runnerHint?: string): { lang: "js" | "py" | "go" | "rs"; fileName: string } {
  const hex = randomBytes(3).toString("hex");
  const ext = extname(nearRel).toLowerCase();
  if (runnerHint === "pytest" || ext === ".py" || ext === ".pyi" || (!ext && /\bdef\s+test_/.test(code))) {
    return { lang: "py", fileName: `test__jeito_probe_${hex}.py` };
  }
  if (runnerHint === "go" || ext === ".go" || (!ext && /\bfunc\s+Test/.test(code))) {
    return { lang: "go", fileName: `jeito_probe_${hex}_test.go` };
  }
  if (runnerHint === "cargo" || ext === ".rs") {
    return { lang: "rs", fileName: `jeito_probe_${hex}.rs` };
  }
  const targetExt = ext === ".tsx" || ext === ".jsx"
    ? ext
    : ext === ".ts" || ext === ".mts" || ext === ".cts"
      ? ".ts"
      : ext === ".mjs" || ext === ".cjs" || ext === ".js"
        ? ext
        : /<[A-Z][A-Za-z0-9]*[\s/>]/.test(code)
          ? ".tsx"
          : ".mjs";
  return { lang: "js", fileName: `__jeito_probe_${hex}.spec${targetExt}` };
}

function applyProbeCommandTemplate(rawTemplate: string, probeRelInPkg: string): string {
  const trimmed = String(rawTemplate ?? "").trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error("probe.test command template must be a non-empty single-line string");
  }
  const quoted = probeShellQuote(probeRelInPkg);
  if (trimmed.includes("{file}")) {
    return trimmed.replace(/\{file\}/g, quoted);
  }
  return `${trimmed} ${quoted}`;
}

export interface PackageTestRunnerInfo {
  runner: string;
  source: "command_override" | "package_script" | "local_bin" | "ecosystem_fallback";
  scriptName?: "test:run" | "test:unit" | "test";
  scriptText?: string;
  binName?: string;
  binPath?: string;
  subcommandArgs: string[];
  envPrefix: string[];
  command: string;
}

export interface ResolvePackageTestRunnerOptions {
  workspaceRoot?: string;
  lang?: "js" | "py" | "go" | "rs";
  runnerHint?: string;
  command?: string;
}

const PACKAGE_TEST_SCRIPT_KEYS = ["test:run", "test:unit", "test"] as const;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/;
const SHELL_COMPOUND_RE = /(?:&&|\|\||[;|`<>])/;
const WATCH_FLAG_RE = /^(?:-w|--watch(?:=.*)?|--watchAll(?:=.*)?)$/;
const NPM_STUB_TEST_RE = /no test specified/i;

function tokenizeScriptCommand(raw: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i]!;
      } else if (ch === quote) {
        quote = undefined;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function findLocalNodeBin(pkgRoot: string, binName: string, workspaceRoot?: string): string | undefined {
  const cleanBin = basename(binName.replace(/\\/g, "/"));
  if (!cleanBin || cleanBin === "." || cleanBin === "..") return undefined;
  const roots: string[] = [];
  const pushRoot = (dir: string | undefined) => {
    if (!dir) return;
    const abs = resolve(dir);
    if (!roots.includes(abs)) roots.push(abs);
  };
  pushRoot(pkgRoot);
  let cur = resolve(pkgRoot);
  const stop = workspaceRoot ? resolve(workspaceRoot) : undefined;
  for (let i = 0; i < 6; i++) {
    pushRoot(cur);
    if (stop && cur === stop) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    if (stop && !parent.startsWith(stop)) break;
    cur = parent;
  }
  if (stop) pushRoot(stop);
  for (const dir of roots) {
    const cand = join(dir, "node_modules", ".bin", cleanBin);
    if (existsSync(cand)) return cand;
  }
  return undefined;
}

function findPythonVenvBin(pkgRoot: string, workspaceRoot?: string): string | undefined {
  const roots = workspaceRoot && resolve(workspaceRoot) !== resolve(pkgRoot)
    ? [resolve(pkgRoot), resolve(workspaceRoot)]
    : [resolve(pkgRoot)];
  for (const root of roots) {
    for (const rel of [[".venv", "bin", "python"], [".venv", "bin", "python3"], ["venv", "bin", "python"], ["venv", "bin", "python3"]]) {
      const cand = join(root, ...rel);
      if (existsSync(cand)) return cand;
    }
  }
  return undefined;
}

function parseScriptRunnerTokens(rawScript: string): { envPrefix: string[]; binToken: string; subcommandArgs: string[] } | undefined {
  const trimmed = rawScript.trim();
  if (!trimmed || NPM_STUB_TEST_RE.test(trimmed) || SHELL_COMPOUND_RE.test(trimmed)) return undefined;
  const tokens = tokenizeScriptCommand(trimmed);
  if (tokens.length === 0) return undefined;
  const envPrefix: string[] = [];
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!)) {
    envPrefix.push(tokens[idx]!);
    idx++;
  }
  if (idx >= tokens.length) return undefined;
  // Unwrap transparent package-manager exec wrappers (`npx`, `bunx`, `pnpm exec`, `yarn exec`, `npm exec --`)
  const first = tokens[idx]!;
  if ((first === "npx" || first === "bunx") && idx + 1 < tokens.length) {
    idx++;
    if (tokens[idx] === "--no" || tokens[idx] === "--no-install" || tokens[idx] === "--") idx++;
  } else if ((first === "pnpm" || first === "yarn" || first === "npm") && tokens[idx + 1] === "exec" && idx + 2 < tokens.length) {
    idx += 2;
    if (tokens[idx] === "--") idx++;
  }
  if (idx >= tokens.length) return undefined;
  const binToken = tokens[idx]!;
  const subcommandArgs = tokens.slice(idx + 1).filter(arg => !WATCH_FLAG_RE.test(arg));
  return { envPrefix, binToken, subcommandArgs };
}

/**
 * Universal package test-runner resolver.
 * Reads `package.json#scripts["test:run" | "test:unit" | "test"]` and extracts the real
 * local `./node_modules/.bin/<bin>` + subcommand flags for any JS/TS test runner, with
 * standard fallbacks for `vitest`, `jest`, `node --test`, `pytest`, `cargo test`, `go test`,
 * and explicit `command` override.
 */
export function resolvePackageTestRunner(
  pkgRoot: string,
  options: ResolvePackageTestRunnerOptions = {},
): PackageTestRunnerInfo {
  const absPkgRoot = resolve(pkgRoot);
  const workspaceRoot = options.workspaceRoot ? resolve(options.workspaceRoot) : undefined;
  const runnerHint = options.runnerHint && options.runnerHint !== "auto" ? options.runnerHint.trim() : undefined;

  if (typeof options.command === "string" && options.command.trim()) {
    return {
      runner: runnerHint || "custom",
      source: "command_override",
      scriptText: options.command.trim(),
      subcommandArgs: [],
      envPrefix: [],
      command: options.command.trim(),
    };
  }

  // Explicit non-JS language or ecosystem marker checks when lang is explicitly non-JS
  if (options.lang === "py" || runnerHint === "pytest") {
    const foundPy = findPythonVenvBin(absPkgRoot, workspaceRoot);
    const pyBin = foundPy ?? "python3";
    return {
      runner: "pytest",
      source: foundPy ? "local_bin" : "ecosystem_fallback",
      binName: "python3",
      binPath: foundPy,
      subcommandArgs: ["-m", "pytest"],
      envPrefix: [],
      command: `${foundPy ? probeShellQuote(foundPy) : pyBin} -m pytest`,
    };
  }
  if (options.lang === "go" || runnerHint === "go") {
    return {
      runner: "go",
      source: "ecosystem_fallback",
      binName: "go",
      subcommandArgs: ["test"],
      envPrefix: [],
      command: "go test",
    };
  }
  if (options.lang === "rs" || runnerHint === "cargo") {
    return {
      runner: "cargo",
      source: "ecosystem_fallback",
      binName: "cargo",
      subcommandArgs: ["test"],
      envPrefix: [],
      command: "cargo test",
    };
  }

  let pkgJson: Record<string, any> | undefined;
  try {
    const p = join(absPkgRoot, "package.json");
    if (existsSync(p)) pkgJson = JSON.parse(readFileSync(p, "utf8"));
  } catch {}

  const scripts = pkgJson?.scripts && typeof pkgJson.scripts === "object" ? pkgJson.scripts as Record<string, unknown> : {};
  const allDeps = { ...(pkgJson?.dependencies ?? {}), ...(pkgJson?.devDependencies ?? {}) };

  // 1. General package.json script extraction (`test:run` -> `test:unit` -> `test`)
  if (!runnerHint) {
    for (const scriptName of PACKAGE_TEST_SCRIPT_KEYS) {
      const rawScript = typeof scripts[scriptName] === "string" ? String(scripts[scriptName]).trim() : "";
      if (!rawScript) continue;
      const parsed = parseScriptRunnerTokens(rawScript);
      if (!parsed) continue;
      const { envPrefix, binToken, subcommandArgs } = parsed;
      const binBase = basename(binToken.replace(/\\/g, "/"));
      if (binBase === "node") {
        const envStr = envPrefix.length > 0 ? `${envPrefix.join(" ")} ` : "";
        const cmdArgs = subcommandArgs.length > 0 ? subcommandArgs : ["--test"];
        return {
          runner: cmdArgs.includes("--test") ? "node:test" : "node",
          source: "package_script",
          scriptName,
          scriptText: rawScript,
          binName: "node",
          subcommandArgs: cmdArgs,
          envPrefix,
          command: `${envStr}node ${cmdArgs.join(" ")}`.trim(),
        };
      }
      const explicitRelBin = binToken.includes("/") && existsSync(resolve(absPkgRoot, binToken))
        ? resolve(absPkgRoot, binToken)
        : undefined;
      const localBin = explicitRelBin ?? findLocalNodeBin(absPkgRoot, binBase, workspaceRoot);
      if (localBin) {
        const envStr = envPrefix.length > 0 ? `${envPrefix.join(" ")} ` : "";
        const argsStr = subcommandArgs.length > 0 ? ` ${subcommandArgs.join(" ")}` : "";
        return {
          runner: binBase,
          source: "package_script",
          scriptName,
          scriptText: rawScript,
          binName: binBase,
          binPath: localBin,
          subcommandArgs,
          envPrefix,
          command: `${envStr}${probeShellQuote(localBin)}${argsStr}`,
        };
      }
      // Even without local node_modules (e.g. cold worktree), preserve script metadata for known ecosystem binaries
      if (["vitest", "jest", "pytest", "cargo", "go", "bun", "mocha", "ava", "uvu", "tsx"].includes(binBase)) {
        const envStr = envPrefix.length > 0 ? `${envPrefix.join(" ")} ` : "";
        const argsStr = subcommandArgs.length > 0 ? ` ${subcommandArgs.join(" ")}` : "";
        return {
          runner: binBase,
          source: "package_script",
          scriptName,
          scriptText: rawScript,
          binName: binBase,
          subcommandArgs,
          envPrefix,
          command: `${envStr}${binBase}${argsStr}`,
        };
      }
    }
  }

  // 2. Explicit runnerHint targeting a local `./node_modules/.bin/<runnerHint>`
  if (runnerHint && runnerHint !== "node" && runnerHint !== "vitest" && runnerHint !== "jest") {
    const hintedBin = findLocalNodeBin(absPkgRoot, runnerHint, workspaceRoot);
    if (hintedBin) {
      return {
        runner: runnerHint,
        source: "local_bin",
        binName: runnerHint,
        binPath: hintedBin,
        subcommandArgs: [],
        envPrefix: [],
        command: probeShellQuote(hintedBin),
      };
    }
  }

  // 3. Standard JS/TS fallbacks: vitest -> jest -> node --test
  const testScript = typeof scripts.test === "string" ? String(scripts.test) : "";
  const hasVitestConfig = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs"]
    .some(f => existsSync(join(absPkgRoot, f)));
  const foundVitest = findLocalNodeBin(absPkgRoot, "vitest", workspaceRoot);
  if (
    runnerHint === "vitest"
    || (runnerHint !== "node" && runnerHint !== "jest" && foundVitest && (hasVitestConfig || Boolean(allDeps.vitest) || /\bvitest\b/.test(testScript)))
  ) {
    return {
      runner: "vitest",
      source: foundVitest ? "local_bin" : "ecosystem_fallback",
      binName: "vitest",
      binPath: foundVitest,
      subcommandArgs: ["run"],
      envPrefix: [],
      command: `${foundVitest ? probeShellQuote(foundVitest) : "vitest"} run`,
    };
  }

  const foundJest = findLocalNodeBin(absPkgRoot, "jest", workspaceRoot);
  if (
    runnerHint === "jest"
    || (runnerHint !== "node" && foundJest && (Boolean(allDeps.jest) || /\bjest\b/.test(testScript)))
  ) {
    return {
      runner: "jest",
      source: foundJest ? "local_bin" : "ecosystem_fallback",
      binName: "jest",
      binPath: foundJest,
      subcommandArgs: ["--runInBand"],
      envPrefix: [],
      command: `${foundJest ? probeShellQuote(foundJest) : "jest"} --runInBand`,
    };
  }

  // 4. Non-JS ecosystem detection when no package.json exists OR package.json has no scripts.test / JS runner (e.g. polyglot monorepo)
  const noJsTestConfig = !pkgJson || (!testScript && !hasVitestConfig && !allDeps.vitest && !allDeps.jest);
  if (noJsTestConfig && !options.lang && !runnerHint) {
    const pyDir = (existsSync(join(absPkgRoot, "pyproject.toml")) || existsSync(join(absPkgRoot, "pytest.ini")) || existsSync(join(absPkgRoot, "setup.cfg")))
      ? absPkgRoot
      : (existsSync(join(absPkgRoot, "backend", "pyproject.toml")) || existsSync(join(absPkgRoot, "backend", "pytest.ini")))
        ? join(absPkgRoot, "backend")
        : undefined;
    if (pyDir) {
      const foundPy = findPythonVenvBin(pyDir, workspaceRoot ?? absPkgRoot) ?? findPythonVenvBin(absPkgRoot, workspaceRoot);
      const hasUv = existsSync(join(absPkgRoot, "uv.lock")) || existsSync(join(pyDir, "uv.lock"));
      let displayPy = hasUv ? "uv run" : "python3";
      if (foundPy) {
        const relPy = relative(absPkgRoot, foundPy).replace(/\\/g, "/");
        displayPy = relPy && !relPy.startsWith("..") ? relPy : probeShellQuote(foundPy);
      }
      const pyCmd = foundPy ? `${displayPy} -m pytest` : (hasUv ? "uv run pytest" : "python3 -m pytest");
      return {
        runner: "pytest",
        source: foundPy ? "local_bin" : "ecosystem_fallback",
        binName: hasUv && !foundPy ? "uv" : "python3",
        binPath: foundPy,
        subcommandArgs: hasUv && !foundPy ? ["run", "pytest"] : ["-m", "pytest"],
        envPrefix: [],
        command: pyCmd,
      };
    }
    if (existsSync(join(absPkgRoot, "Cargo.toml"))) {
      return { runner: "cargo", source: "ecosystem_fallback", binName: "cargo", subcommandArgs: ["test"], envPrefix: [], command: "cargo test" };
    }
    if (existsSync(join(absPkgRoot, "go.mod"))) {
      return { runner: "go", source: "ecosystem_fallback", binName: "go", subcommandArgs: ["test"], envPrefix: [], command: "go test" };
    }
  }

  const fallbackTsFlag = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types")
    ? "--experimental-transform-types"
    : "--experimental-strip-types";
  return {
    runner: "node:test",
    source: "ecosystem_fallback",
    binName: "node",
    subcommandArgs: ["--no-warnings", fallbackTsFlag, "--test"],
    envPrefix: [],
    command: `node --no-warnings ${fallbackTsFlag} --test`,
  };
}

function resolveProbeRunnerCommand(params: {
  lang: "js" | "py" | "go" | "rs";
  runnerHint?: string;
  command?: string;
  code: string;
  nodeLoaderUrl?: string;
  sourceCanon: string;
  pkgRoot: string;
  probeRelInPkg: string;
  probeRelInWorld: string;
  worldReal: string;
}): { runner: string; command: string; subCwd: string; skipReason?: string } {
  const { lang, runnerHint, command: explicitCommand, sourceCanon, pkgRoot, probeRelInPkg, worldReal } = params;
  const subCwd = relative(sourceCanon, pkgRoot).replace(/\\/g, "/");
  const cacheRoot = join(worldReal, ".jeito-cache");

  if (typeof explicitCommand === "string" && explicitCommand.trim()) {
    return {
      runner: runnerHint && runnerHint !== "auto" ? runnerHint : "custom",
      subCwd,
      command: applyProbeCommandTemplate(explicitCommand, probeRelInPkg),
    };
  }

  if (lang === "py") {
    const foundPy = findPythonVenvBin(pkgRoot, sourceCanon);
    const pyBin = foundPy
      ? probeShellQuote(join(worldReal, relative(sourceCanon, foundPy)))
      : "python3";
    return {
      runner: "pytest",
      subCwd,
      command: `${pyBin} -m pytest -q --tb=short -o cache_dir=${probeShellQuote(join(cacheRoot, "pytest"))} ${probeShellQuote(probeRelInPkg)}`,
    };
  }

  if (lang === "go") {
    const probeDirRel = dirname(params.probeRelInWorld).replace(/\\/g, "/");
    return {
      runner: "go",
      subCwd: probeDirRel === "." ? "" : probeDirRel,
      command: "go test -v -count=1 .",
    };
  }

  if (lang === "rs") {
    if (!existsSync(join(sourceCanon, "target", "debug")) && !existsSync(join(pkgRoot, "target", "debug"))) {
      return {
        runner: "cargo",
        subCwd,
        command: "",
        skipReason: "No warm target/debug cache; run cargo test directly",
      };
    }
    return {
      runner: "cargo",
      subCwd,
      command: `cargo test --test ${probeShellQuote(params.probeRelInPkg.replace(/^tests\//, "").replace(/\.rs$/, ""))}`,
    };
  }

  // JS / TS / JSX / TSX — universal package runner resolution
  const resolved = resolvePackageTestRunner(pkgRoot, { workspaceRoot: sourceCanon, lang, runnerHint });
  const mapBinToWorld = (absBin: string | undefined, fallbackName: string): string => {
    if (!absBin) return fallbackName;
    const relFromSource = relative(sourceCanon, absBin);
    if (relFromSource && !relFromSource.startsWith("..")) {
      return probeShellQuote(join(worldReal, relFromSource));
    }
    return probeShellQuote(absBin);
  };
  const envStr = resolved.envPrefix.length > 0 ? `${resolved.envPrefix.join(" ")} ` : "";

  if (resolved.runner === "vitest") {
    const binInWorld = mapBinToWorld(resolved.binPath, "vitest");
    const extraFlags = resolved.subcommandArgs.filter(a => a !== "run");
    const extraStr = extraFlags.length > 0 ? ` ${extraFlags.map(probeShellQuote).join(" ")}` : "";
    return {
      runner: "vitest",
      subCwd,
      command: `${envStr}${binInWorld} run ${probeShellQuote(probeRelInPkg)} --no-file-parallelism --pool=forks --bail=1 --reporter=verbose${extraStr}`,
    };
  }

  if (resolved.runner === "jest") {
    const binInWorld = mapBinToWorld(resolved.binPath, "jest");
    const extraFlags = resolved.subcommandArgs.filter(a => a !== "--runInBand" && a !== "--runTestsByPath");
    const extraStr = extraFlags.length > 0 ? ` ${extraFlags.map(probeShellQuote).join(" ")}` : "";
    return {
      runner: "jest",
      subCwd,
      command: `${envStr}${binInWorld} --runInBand --cacheDirectory=${probeShellQuote(join(cacheRoot, "jest"))} --runTestsByPath ${probeShellQuote(probeRelInPkg)}${extraStr}`,
    };
  }

  if (resolved.source === "package_script" && resolved.binPath && resolved.runner !== "node:test" && resolved.runner !== "node") {
    const binInWorld = mapBinToWorld(resolved.binPath, resolved.binName ?? resolved.runner);
    const subArgs = resolved.subcommandArgs.map(probeShellQuote).join(" ");
    return {
      runner: resolved.runner,
      subCwd,
      command: `${envStr}${binInWorld}${subArgs ? ` ${subArgs}` : ""} ${probeShellQuote(probeRelInPkg)}`,
    };
  }

  if (resolved.source === "local_bin" && resolved.binPath) {
    const binInWorld = mapBinToWorld(resolved.binPath, resolved.binName ?? resolved.runner);
    const subArgs = resolved.subcommandArgs.map(probeShellQuote).join(" ");
    return {
      runner: resolved.runner,
      subCwd,
      command: `${envStr}${binInWorld}${subArgs ? ` ${subArgs}` : ""} ${probeShellQuote(probeRelInPkg)}`,
    };
  }

  // Also fall back to local vitest on .tsx/.jsx probes when vitest binary is installed
  const foundVitest = runnerHint !== "node" && runnerHint !== "jest" && /\.(?:tsx|jsx)$/.test(probeRelInPkg)
    ? findLocalNodeBin(pkgRoot, "vitest", sourceCanon)
    : undefined;
  if (foundVitest) {
    const binInWorld = mapBinToWorld(foundVitest, "vitest");
    return {
      runner: "vitest",
      subCwd,
      command: `${binInWorld} run ${probeShellQuote(probeRelInPkg)} --no-file-parallelism --pool=forks --bail=1 --reporter=verbose`,
    };
  }

  const loaderUrl = resolveWorldProbeNodeLoaderUrl(params.nodeLoaderUrl);
  const useLoader = Boolean(loaderUrl) && shouldAttachWorldNodeLoader(params.code, probeRelInPkg, pkgRoot, sourceCanon);
  const loaderArg = useLoader && loaderUrl ? ` --import ${probeShellQuote(loaderUrl)}` : "";
  let tsTypeFlag = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types")
    ? "--experimental-transform-types"
    : "--experimental-strip-types";
  if (resolved.subcommandArgs.includes("--experimental-strip-types")) {
    tsTypeFlag = "--experimental-strip-types";
  } else {
    try {
      const pjPath = join(pkgRoot, "package.json");
      if (existsSync(pjPath)) {
        const pj = JSON.parse(readFileSync(pjPath, "utf8"));
        const testScriptStr = String(pj?.scripts?.["test:run"] ?? pj?.scripts?.["test:unit"] ?? pj?.scripts?.test ?? "");
        if (testScriptStr.includes("--experimental-strip-types") && !testScriptStr.includes("--experimental-transform-types")) {
          tsTypeFlag = "--experimental-strip-types";
        }
      }
    } catch {}
  }
  return {
    runner: "node:test",
    subCwd,
    command: `node --no-warnings ${tsTypeFlag}${loaderArg} --test ${probeShellQuote(probeRelInPkg)}`,
  };
}

async function resolveGitHeadSha(canonRoot: string): Promise<string | undefined> {
  const dirs = resolveGitDirFast(canonRoot);
  if (dirs) {
    try {
      const headRaw = readFileSync(join(dirs.gitDir, "HEAD"), "utf8").trim();
      if (headRaw && !headRaw.startsWith("ref:") && /^[0-9a-f]{7,40}$/i.test(headRaw)) return headRaw;
      if (headRaw.startsWith("ref:")) {
        const refName = headRaw.slice(4).trim();
        const loose = join(dirs.commonDir, refName);
        if (existsSync(loose)) {
          const sha = readFileSync(loose, "utf8").trim();
          if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha;
        }
      }
    } catch {}
  }
  try {
    const { stdout } = await execFileP("git", ["rev-parse", "HEAD"], { cwd: canonRoot, timeout: 1_500, maxBuffer: 64 * 1024 });
    const sha = String(stdout ?? "").trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Execute an ephemeral inline probe test inside an isolated shallow-CoW world (`<3s`, `0` git dirt).
 * When `baseDiff: true`, forks a second parallel CoW world with `HEAD` bytes of modified tracked files
 * to prove fail-before-fix (`HEAD: FAIL -> WORKTREE: PASS`).
 */
export async function probeTestInWorld(options: WorldProbeTestOptions): Promise<WorldProbeTestResult> {
  const started = performance.now();
  const code = String(options.code ?? "");
  if (!code.trim()) {
    return {
      ok: false,
      status: "error",
      elapsedMs: 0,
      text: "[world.probeTest] code must be a non-empty test string.",
      error: "code must be a non-empty test string",
    };
  }

  const rawCwd = resolve(options.cwd);
  const sourceCanon = existsSync(rawCwd) ? canonicalExistingPath(rawCwd) : rawCwd;
  const timeoutMs = Math.max(
    1_000,
    Math.min(MAX_WORLD_RUN_TIMEOUT_MS, typeof options.timeoutMs === "number" ? Math.trunc(options.timeoutMs) : 10_000),
  );

  const modifiedTracked = await collectGitModifiedTrackedFiles(sourceCanon);
  let nearRel = options.near ? options.near.replace(/\\/g, "/").replace(/^\.\//, "") : "";
  if (!nearRel && modifiedTracked.length > 0) {
    nearRel = modifiedTracked[0]!;
  }
  const nearAbs = nearRel ? resolve(sourceCanon, nearRel) : sourceCanon;
  const nearDirAbs = resolveNearestExistingNearDir(nearAbs, sourceCanon);
  const pkgRoot = detectProbePackageRoot(nearDirAbs, sourceCanon);

  const { lang, fileName } = detectProbeLanguageAndFilename(nearRel, code, options.runner);
  const probeDirAbs = lang === "rs" ? join(pkgRoot, "tests") : nearDirAbs;
  const probeRelInWorld = relative(sourceCanon, join(probeDirAbs, fileName)).replace(/\\/g, "/");
  const probeRelInPkg = relative(pkgRoot, join(probeDirAbs, fileName)).replace(/\\/g, "/");

  // Pre-check cold Rust build before forking worlds
  if (lang === "rs" && !existsSync(join(sourceCanon, "target", "debug")) && !existsSync(join(pkgRoot, "target", "debug"))) {
    const elapsedMs = Number((performance.now() - started).toFixed(2));
    const msg = "No warm target/debug cache; run cargo test directly";
    return {
      ok: false,
      status: "skipped_cold_build",
      runner: "cargo",
      elapsedMs,
      text: `[world.probeTest] skipped_cold_build: ${msg}`,
      error: msg,
    };
  }

  const wantBaseDiff = options.baseDiff === true && modifiedTracked.length > 0;
  const headFiles: Record<string, string | null> = { [probeRelInWorld]: code };
  const restoredHeadFiles: string[] = [];
  const headShaPromise = options.baseDiff === true ? resolveGitHeadSha(sourceCanon) : Promise.resolve(undefined);
  if (wantBaseDiff) {
    const headPairs = await Promise.all(
      modifiedTracked.slice(0, 24).map(async rel => [rel, await readGitHeadFileBytes(sourceCanon, rel)] as const),
    );
    for (const [rel, content] of headPairs) {
      if (content !== undefined) {
        headFiles[rel] = content;
        restoredHeadFiles.push(rel);
      }
    }
  }
  restoredHeadFiles.sort();

  let wtWorldId: string | undefined;
  let headWorldId: string | undefined;
  try {
    const [wtFork, headFork] = await Promise.all([
      forkWorld({
        cwd: sourceCanon,
        sessionId: options.sessionId ?? "probe-test",
        files: { [probeRelInWorld]: code },
        signal: options.signal,
      }),
      wantBaseDiff
        ? forkWorld({
            cwd: sourceCanon,
            sessionId: options.sessionId ?? "probe-test",
            files: headFiles,
            signal: options.signal,
          })
        : Promise.resolve(undefined),
    ]);

    if (!wtFork.ok || !wtFork.world) {
      const elapsedMs = Number((performance.now() - started).toFixed(2));
      return {
        ok: false,
        status: "error",
        elapsedMs,
        text: `[world.probeTest] world fork failed: ${wtFork.error ?? "unknown"}`,
        error: wtFork.error ?? "world fork failed",
      };
    }
    wtWorldId = wtFork.world.id;
    if (headFork?.ok && headFork.world) headWorldId = headFork.world.id;

    const wtPlan = resolveProbeRunnerCommand({
      lang,
      runnerHint: options.runner,
      command: options.command,
      code,
      nodeLoaderUrl: options.nodeLoaderUrl,
      sourceCanon,
      pkgRoot,
      probeRelInPkg,
      probeRelInWorld,
      worldReal: wtFork.world.worldPath,
    });
    const headPlan = headFork?.ok && headFork.world
      ? resolveProbeRunnerCommand({
          lang,
          runnerHint: options.runner,
          command: options.command,
          code,
          nodeLoaderUrl: options.nodeLoaderUrl,
          sourceCanon,
          pkgRoot,
          probeRelInPkg,
          probeRelInWorld,
          worldReal: headFork.world.worldPath,
        })
      : undefined;

    const [wtRunRaw, headRunRaw] = await Promise.all([
      runInWorld({
        worldId: wtFork.world.id,
        command: wtPlan.command,
        ...(wtPlan.subCwd ? { subCwd: wtPlan.subCwd } : {}),
        timeoutMs,
        signal: options.signal,
      }),
      headFork?.ok && headFork.world && headPlan
        ? runInWorld({
            worldId: headFork.world.id,
            command: headPlan.command,
            ...(headPlan.subCwd ? { subCwd: headPlan.subCwd } : {}),
            timeoutMs,
            signal: options.signal,
          })
        : Promise.resolve(undefined),
    ]);

    const stripProbeAnsi = (s: string) => s.replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, "");
    const trimOut = (s: string) => {
      const clean = stripProbeAnsi(s).trim();
      return clean.length > 2_500 ? `${clean.slice(0, 2_500)}\n…[truncated]` : clean;
    };
    const worktree: WorldProbeTestRun = {
      ok: wtRunRaw.ok,
      passed: wtRunRaw.exitCode === 0 && !wtRunRaw.timedOut,
      exitCode: wtRunRaw.exitCode,
      timedOut: wtRunRaw.timedOut,
      elapsedMs: wtRunRaw.elapsedMs,
      output: trimOut(wtRunRaw.output),
    };
    const head: WorldProbeTestRun | undefined = headRunRaw
      ? {
          ok: headRunRaw.ok,
          passed: headRunRaw.exitCode === 0 && !headRunRaw.timedOut,
          exitCode: headRunRaw.exitCode,
          timedOut: headRunRaw.timedOut,
          elapsedMs: headRunRaw.elapsedMs,
          output: trimOut(headRunRaw.output),
        }
      : undefined;

    let discriminating: boolean | undefined;
    let verdict: WorldProbeTestResult["verdict"];
    let warning: string | undefined;
    if (head) {
      if (!head.passed && worktree.passed) {
        discriminating = true;
        verdict = "fail_before_fix";
      } else if (head.passed && worktree.passed) {
        discriminating = false;
        verdict = "non_discriminating";
        warning = "[NON-DISCRIMINATING PROBE] passed on unpatched HEAD too — check mock/assertion";
      } else {
        discriminating = false;
        verdict = "worktree_failed";
      }
    } else {
      verdict = worktree.passed ? "worktree_passed" : "worktree_failed";
    }

    const elapsedMs = Number((performance.now() - started).toFixed(2));
    const headSha = await headShaPromise;
    const headEquivalence: HeadEquivalenceReceipt | undefined = head && headSha
      ? {
          headSha,
          verifiedFiles: restoredHeadFiles,
          headExitCode: head.exitCode,
          worktreeExitCode: worktree.exitCode,
          matchesFailure: Boolean(!head.passed && !worktree.passed && head.exitCode !== null && worktree.exitCode !== null),
        }
      : undefined;
    const summaryParts = [
      `[world.probeTest · ${wtPlan.runner} · ${elapsedMs.toFixed(0)}ms]`,
      head
        ? `HEAD: ${head.passed ? "PASS" : "FAIL"} (${head.exitCode}) -> WORKTREE: ${worktree.passed ? "PASS" : "FAIL"} (${worktree.exitCode})`
        : `WORKTREE: ${worktree.passed ? "PASS" : "FAIL"} (${worktree.exitCode})`,
      ...(warning ? [warning] : []),
      !worktree.passed && worktree.output ? worktree.output : "",
    ].filter(Boolean);

    return {
      ok: worktree.passed,
      status: worktree.passed ? "passed" : "failed",
      runner: wtPlan.runner,
      command: wtPlan.command,
      probeFile: probeRelInWorld,
      subCwd: wtPlan.subCwd,
      worktree,
      ...(head ? { head } : {}),
      ...(headEquivalence ? { headEquivalence } : {}),
      ...(discriminating !== undefined ? { discriminating } : {}),
      verdict,
      ...(warning ? { warning } : {}),
      elapsedMs,
      text: summaryParts.join("\n"),
    };
  } finally {
    if (wtWorldId) cleanupWorld(wtWorldId);
    if (headWorldId) cleanupWorld(headWorldId);
  }
}

export interface BaselineComparisonOptions {
  cwd: string;
  command?: string;
  near?: string;
  runner?: string;
  timeoutMs?: number;
  sessionId?: string;
  signal?: AbortSignal;
}

export interface BaselineComparisonResult {
  ok: boolean;
  status: "passed" | "failed" | "error";
  command?: string;
  runner?: string;
  subCwd?: string;
  worktree?: WorldProbeTestRun;
  head?: WorldProbeTestRun;
  headEquivalence?: HeadEquivalenceReceipt;
  elapsedMs: number;
  text: string;
  error?: string;
}

/**
 * Run a command or resolved package test runner against both current worktree and clean `HEAD`
 * in parallel CoW worlds, returning a typed `headEquivalence` receipt (`headSha`, `verifiedFiles`,
 * `headExitCode`, `worktreeExitCode`, `matchesFailure`).
 */
export async function runBaselineComparison(options: BaselineComparisonOptions): Promise<BaselineComparisonResult> {
  const started = performance.now();
  const rawCwd = resolve(options.cwd);
  const sourceCanon = existsSync(rawCwd) ? canonicalExistingPath(rawCwd) : rawCwd;
  const timeoutMs = Math.max(
    1_000,
    Math.min(MAX_WORLD_RUN_TIMEOUT_MS, typeof options.timeoutMs === "number" ? Math.trunc(options.timeoutMs) : 15_000),
  );

  const [headSha, modifiedTracked] = await Promise.all([
    resolveGitHeadSha(sourceCanon),
    collectGitModifiedTrackedFiles(sourceCanon),
  ]);
  if (!headSha) {
    const elapsedMs = Number((performance.now() - started).toFixed(2));
    const err = "runBaselineComparison requires a git repository with a valid HEAD commit.";
    return { ok: false, status: "error", elapsedMs, text: `[world.baseline] ${err}`, error: err };
  }

  const nearAbs = options.near ? resolve(sourceCanon, options.near) : sourceCanon;
  const nearDirAbs = resolveNearestExistingNearDir(nearAbs, sourceCanon);
  const pkgRoot = detectProbePackageRoot(nearDirAbs, sourceCanon);
  const subCwd = relative(sourceCanon, pkgRoot).replace(/\\/g, "/");
  const resolvedRunner = resolvePackageTestRunner(pkgRoot, {
    workspaceRoot: sourceCanon,
    runnerHint: options.runner,
    command: options.command,
  });

  const headFiles: Record<string, string | null> = {};
  const verifiedFiles: string[] = [];
  if (modifiedTracked.length > 0) {
    const headPairs = await Promise.all(
      modifiedTracked.slice(0, 64).map(async rel => [rel, await readGitHeadFileBytes(sourceCanon, rel)] as const),
    );
    for (const [rel, content] of headPairs) {
      if (content !== undefined) {
        headFiles[rel] = content;
        verifiedFiles.push(rel);
      }
    }
  }
  verifiedFiles.sort();

  let wtWorldId: string | undefined;
  let headWorldId: string | undefined;
  try {
    const [wtFork, headFork] = await Promise.all([
      forkWorld({ cwd: sourceCanon, sessionId: options.sessionId ?? "baseline-wt", signal: options.signal }),
      forkWorld({ cwd: sourceCanon, sessionId: options.sessionId ?? "baseline-head", files: headFiles, signal: options.signal }),
    ]);
    if (!wtFork.ok || !wtFork.world || !headFork.ok || !headFork.world) {
      const elapsedMs = Number((performance.now() - started).toFixed(2));
      const err = wtFork.error ?? headFork.error ?? "Failed to fork baseline comparison worlds.";
      return { ok: false, status: "error", elapsedMs, text: `[world.baseline] ${err}`, error: err };
    }
    wtWorldId = wtFork.world.id;
    headWorldId = headFork.world.id;

    const remapWorldCmd = (worldReal: string): string => {
      if (options.command) return options.command.trim();
      if (resolvedRunner.binPath) {
        const rel = relative(sourceCanon, resolvedRunner.binPath);
        if (rel && !rel.startsWith("..")) {
          const worldBin = probeShellQuote(join(worldReal, rel));
          const envStr = resolvedRunner.envPrefix.length > 0 ? `${resolvedRunner.envPrefix.join(" ")} ` : "";
          const subStr = resolvedRunner.subcommandArgs.length > 0 ? ` ${resolvedRunner.subcommandArgs.map(probeShellQuote).join(" ")}` : "";
          return `${envStr}${worldBin}${subStr}`;
        }
      }
      return resolvedRunner.command;
    };

    const wtCmd = remapWorldCmd(wtFork.world.worldPath);
    const headCmd = remapWorldCmd(headFork.world.worldPath);
    const [wtRaw, headRaw] = await Promise.all([
      runInWorld({ worldId: wtWorldId, command: wtCmd, ...(subCwd ? { subCwd } : {}), timeoutMs, signal: options.signal }),
      runInWorld({ worldId: headWorldId, command: headCmd, ...(subCwd ? { subCwd } : {}), timeoutMs, signal: options.signal }),
    ]);

    const trimOut = (s: string) => (s.length > 2_500 ? `${s.slice(0, 2_500)}\n…[truncated]` : s);
    const worktree: WorldProbeTestRun = {
      ok: wtRaw.ok,
      passed: wtRaw.exitCode === 0 && !wtRaw.timedOut,
      exitCode: wtRaw.exitCode,
      timedOut: wtRaw.timedOut,
      elapsedMs: wtRaw.elapsedMs,
      output: trimOut(wtRaw.output),
    };
    const head: WorldProbeTestRun = {
      ok: headRaw.ok,
      passed: headRaw.exitCode === 0 && !headRaw.timedOut,
      exitCode: headRaw.exitCode,
      timedOut: headRaw.timedOut,
      elapsedMs: headRaw.elapsedMs,
      output: trimOut(headRaw.output),
    };
    const headEquivalence: HeadEquivalenceReceipt = {
      headSha,
      verifiedFiles,
      headExitCode: head.exitCode,
      worktreeExitCode: worktree.exitCode,
      matchesFailure: Boolean(!head.passed && !worktree.passed && head.exitCode !== null && worktree.exitCode !== null),
    };
    const elapsedMs = Number((performance.now() - started).toFixed(2));
    const text = [
      `[world.baseline · ${resolvedRunner.runner} · ${headSha.slice(0, 8)} · ${elapsedMs.toFixed(0)}ms]`,
      `HEAD: ${head.passed ? "PASS" : "FAIL"} (${head.exitCode}) -> WORKTREE: ${worktree.passed ? "PASS" : "FAIL"} (${worktree.exitCode}) · matchesFailure=${headEquivalence.matchesFailure}`,
    ].join("\n");
    return {
      ok: worktree.passed,
      status: worktree.passed ? "passed" : "failed",
      command: wtCmd,
      runner: resolvedRunner.runner,
      subCwd,
      worktree,
      head,
      headEquivalence,
      elapsedMs,
      text,
    };
  } finally {
    if (wtWorldId) cleanupWorld(wtWorldId);
    if (headWorldId) cleanupWorld(headWorldId);
  }
}
