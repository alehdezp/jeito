// Self-Falsifying Architectural Promises (`Wave D2`).
// - Loads `.pi-navigation.json` `"promises": [{ id, forbidImportFrom, toPattern, rationale }]`
// - Auto-detects built-in `store`/`core` -> `.tsx` UI layering rule ONLY when baseline `HEAD`
//   has 0 violations (zero false positives on legacy repos!)
// - Proves every active Promise non-vacuous by evaluating a synthetic 1-edge violation in memory;
//   vacuous rules are flagged `[VACUOUS PROMISE]` instead of silently passing.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { CODE_EDGE_EXTS, isTestLikePath, JS_TS_EXTS } from "./edges-footer.ts";
import { collectWorkspaceCodeFiles } from "./graph-primitives.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { stripCommentsOnly } from "./source-mask.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";

const execFileP = promisify(execFile);
const MAX_PROMISE_FILE_BYTES = 512 * 1024;
const JS_RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export const VACUOUS_PROMISE_BADGE = "[VACUOUS PROMISE]";

export interface ArchitecturalPromiseRule {
  id: string;
  forbidImportFrom: string;
  toPattern: string;
  rationale: string;
  source: "config" | "builtin";
}

export interface ArchitecturalPromiseViolation {
  promiseId: string;
  from: string;
  to: string;
  line: number;
  specifier: string;
  rationale: string;
  source: "config" | "builtin";
}

export interface EvaluatedPromiseStatus {
  id: string;
  source: "config" | "builtin";
  forbidImportFrom: string;
  toPattern: string;
  rationale: string;
  nonVacuous: boolean;
  vacuous: boolean;
  vacuityReason?: string;
  syntheticEdge?: string;
  violationCount: number;
}

export interface ArchitecturalPromisesResult {
  ok: boolean;
  status: "clean" | "violations" | "vacuous_warnings";
  activePromises: EvaluatedPromiseStatus[];
  violations: ArchitecturalPromiseViolation[];
  vacuousPromises: EvaluatedPromiseStatus[];
  skippedBuiltin?: {
    id: string;
    reason: string;
    baselineViolations?: number;
  };
  elapsedMs: number;
}

export interface EvaluateArchitecturalPromisesOptions {
  root: string;
  /** Optional in-memory content overrides (`null` = deleted tombstone). */
  overrides?: Record<string, string | null>;
  /** Optional staged/index file set for pure staged audits (never leaks unstaged worktree files). */
  allowedFiles?: ReadonlySet<string>;
  /** Optional pre-loaded file contents (e.g. staged git blobs) keyed by repo-relative path. */
  fileContents?: ReadonlyMap<string, string>;
  /** Optional extra rules (merged with `.pi-navigation.json` rules). */
  extraRules?: Array<Omit<ArchitecturalPromiseRule, "source">>;
  /** Disable built-in store/core -> .tsx layering auto-detection if desired. */
  includeBuiltin?: boolean;
  signal?: AbortSignal;
}

interface ExtractedImportEdge {
  from: string;
  to: string;
  line: number;
  specifier: string;
  isRelative: boolean;
}

function normRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Expand a single `{a,b,c}` brace group recursively (bounded to 16 expansions). */
function expandSimpleBraces(pattern: string): string[] {
  const m = /\{([^{}]+)\}/.exec(pattern);
  if (!m) return [pattern];
  const parts = m[1]!.split(",").map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return [pattern];
  const out: string[] = [];
  for (const part of parts) {
    const next = pattern.slice(0, m.index) + part + pattern.slice(m.index + m[0].length);
    for (const expanded of expandSimpleBraces(next)) {
      out.push(expanded);
      if (out.length >= 16) return out;
    }
  }
  return out;
}

const MAX_PROMISE_PATTERN_LENGTH = 256;

type GlobToken =
  | { kind: "globstar_dir" }
  | { kind: "globstar" }
  | { kind: "star" }
  | { kind: "qmark" }
  | { kind: "lit"; ch: string };

function tokenizeGlob(rawGlob: string): GlobToken[] {
  // Collapse runs of 3+ stars into `**` and repeated `**/**/` into `**/`
  let glob = rawGlob.replace(/\*{3,}/g, "**");
  while (glob.includes("**/**/")) {
    glob = glob.replace("**/**/", "**/");
  }
  glob = glob.replace(/\*\*\/\*\*$/g, "**");

  const tokens: GlobToken[] = [];
  const pushToken = (tok: GlobToken) => {
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === tok.kind && (tok.kind === "star" || tok.kind === "globstar" || tok.kind === "globstar_dir")) {
      return;
    }
    if (prev && prev.kind === "globstar" && tok.kind === "star") return;
    if (prev && prev.kind === "star" && tok.kind === "globstar") {
      tokens[tokens.length - 1] = tok;
      return;
    }
    tokens.push(tok);
  };

  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          pushToken({ kind: "globstar_dir" });
          i += 2;
        } else {
          pushToken({ kind: "globstar" });
          i += 1;
        }
      } else {
        pushToken({ kind: "star" });
      }
    } else if (ch === "?") {
      pushToken({ kind: "qmark" });
    } else {
      pushToken({ kind: "lit", ch });
    }
  }
  return tokens;
}

/** Non-backtracking O(N*M) DP glob matcher (0 V8 RegExp backtracking / ReDoS). */
function matchGlobTokens(tokens: readonly GlobToken[], candidate: string): boolean {
  const n = candidate.length;
  let dp = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  dp[0] = 1;

  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t]!;
    next.fill(0);
    if (tok.kind === "lit") {
      const ch = tok.ch;
      for (let j = 0; j < n; j++) {
        if (dp[j] && candidate[j] === ch) next[j + 1] = 1;
      }
    } else if (tok.kind === "qmark") {
      for (let j = 0; j < n; j++) {
        if (dp[j] && candidate[j] !== "/") next[j + 1] = 1;
      }
    } else if (tok.kind === "star") {
      for (let j = 0; j <= n; j++) {
        if (dp[j] || (j > 0 && next[j - 1] && candidate[j - 1] !== "/")) {
          next[j] = 1;
        }
      }
    } else if (tok.kind === "globstar") {
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) seen = 1;
        if (seen) next[j] = 1;
      }
    } else {
      // `globstar_dir` (`**/`): matches 0 chars OR any prefix ending at `/`
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) {
          next[j] = 1;
          seen = 1;
        }
        if (seen && j > 0 && candidate[j - 1] === "/") {
          next[j] = 1;
        }
      }
    }
    const tmp = dp;
    dp = next;
    next = tmp;
  }

  return dp[n] === 1;
}

/** Compile a glob / directory-prefix pattern into a non-backtracking O(N*M) POSIX path matcher. */
export function compilePromisePattern(rawPattern: string): ((relPath: string) => boolean) | null {
  const trimmed = String(rawPattern ?? "").trim();
  if (!trimmed || trimmed.length > MAX_PROMISE_PATTERN_LENGTH) return null;
  // Normalize directory prefix shorthand like `src/store/` -> `src/store/**`
  const normalized = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  const variants = expandSimpleBraces(normalized).map(v => (v.endsWith("/") ? `${v}**` : v));

  const compiled: GlobToken[][] = [];
  for (const glob of variants) {
    if (!glob || glob.length > MAX_PROMISE_PATTERN_LENGTH) return null;
    compiled.push(tokenizeGlob(glob));
  }
  if (compiled.length === 0) return null;
  return (candidate: string) => {
    const norm = normRel(candidate);
    return compiled.some(tokens => matchGlobTokens(tokens, norm));
  };
}

/** True when a `toPattern` looks like a workspace path/extension glob rather than a bare external package name. */
function isWorkspacePathPattern(pattern: string): boolean {
  const p = pattern.trim();
  return p.includes("/") || p.startsWith(".") || /\*\.[a-z0-9]+$/i.test(p) || /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|go|rs|py)$/i.test(p);
}

/** Synthesize a plausible bare external package specifier matching an external `toPattern` (e.g. `react`, `@mui/*`). */
function synthesizeExternalPackageSpecifier(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (!trimmed || isWorkspacePathPattern(trimmed)) return null;
  if (/[^A-Za-z0-9_@/*.-]/.test(trimmed)) return null;
  const candidate = trimmed.replace(/\*\*/g, "sub").replace(/\*/g, "mod").replace(/\?/g, "x");
  return candidate || null;
}

function parseConfiguredPromisesJson(rawText: string): ArchitecturalPromiseRule[] {
  try {
    const raw = JSON.parse(rawText);
    if (!Array.isArray(raw?.promises)) return [];
    const out: ArchitecturalPromiseRule[] = [];
    for (let idx = 0; idx < raw.promises.length; idx++) {
      const item = raw.promises[idx];
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `promise-${idx + 1}`;
      const forbidImportFrom = typeof item.forbidImportFrom === "string" ? item.forbidImportFrom.trim() : "";
      const toPattern = typeof item.toPattern === "string" ? item.toPattern.trim() : "";
      const rationale = typeof item.rationale === "string" && item.rationale.trim()
        ? item.rationale.trim()
        : `Forbidden import from ${forbidImportFrom || "(empty)"} to ${toPattern || "(empty)"}`;
      out.push({ id, forbidImportFrom, toPattern, rationale, source: "config" });
    }
    return out;
  } catch {
    return [];
  }
}

async function readGitStagedBlob(
  canonRoot: string,
  rel: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileP("git", ["show", `:${normRel(rel)}`], {
      cwd: canonRoot,
      encoding: "utf8",
      timeout: 1_500,
      maxBuffer: MAX_PROMISE_FILE_BYTES * 2,
      signal,
    });
    if (Buffer.byteLength(stdout, "utf8") > MAX_PROMISE_FILE_BYTES) return undefined;
    return stdout;
  } catch {
    return undefined;
  }
}

/** Load configured `"promises"` from `<root>/.pi-navigation.json`. */
export function loadConfiguredPromises(root: string): ArchitecturalPromiseRule[] {
  const cfgPath = join(root, ".pi-navigation.json");
  if (!existsSync(cfgPath)) return [];
  try {
    return parseConfiguredPromisesJson(readFileSync(cfgPath, "utf8"));
  } catch {
    return [];
  }
}

function resolveRelativeTargetRel(
  fromRel: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
  canonRoot: string,
  allowDiskFallback = true,
): string {
  const fromDir = posix.dirname(normRel(fromRel));
  const joined = posix.normalize(fromDir === "." ? specifier : posix.join(fromDir, specifier));
  const clean = joined.replace(/^\.\//, "");
  if (knownFiles.has(clean)) return clean;

  // Try exact file with known extensions or stripping .js/.jsx -> .ts/.tsx (ESM TS convention)
  const ext = posix.extname(clean).toLowerCase();
  const stem = ext ? clean.slice(0, -ext.length) : clean;
  const candidates: string[] = [clean];
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  } else if (ext === ".jsx") {
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  }
  if (!ext) {
    for (const tryExt of JS_RESOLVE_EXTS) candidates.push(`${clean}${tryExt}`);
    for (const tryExt of JS_RESOLVE_EXTS) candidates.push(`${clean}/index${tryExt}`);
  }
  for (const cand of candidates) {
    if (knownFiles.has(cand)) return cand;
  }
  if (allowDiskFallback) {
    for (const cand of candidates) {
      try {
        if (existsSync(resolve(canonRoot, cand))) return cand;
      } catch {}
    }
  }
  return clean;
}

function resolveAliasTargetRel(
  specifier: string,
  knownFiles: ReadonlySet<string>,
  canonRoot: string,
  allowDiskFallback = true,
): string | undefined {
  if (specifier.startsWith("@/")) {
    const rest = specifier.slice(2);
    for (const prefix of ["src/", ""]) {
      const candidate = resolveRelativeTargetRel(".__root__", `./${prefix}${rest}`, knownFiles, canonRoot, allowDiskFallback);
      if (knownFiles.has(candidate) || (allowDiskFallback && existsSync(resolve(canonRoot, candidate)))) {
        return candidate;
      }
    }
  }
  return undefined;
}

/** Extract outgoing import edges from a single source file (comments stripped so commented imports never fire). */
export function extractFileImportEdges(
  fromRel: string,
  sourceText: string,
  knownFiles: ReadonlySet<string>,
  canonRoot: string,
  allowDiskFallback = true,
): ExtractedImportEdge[] {
  const normFrom = normRel(fromRel);
  const ext = extname(normFrom).toLowerCase();
  const normalized = normalizeToLF(stripBom(sourceText).text);
  const commentFree = stripCommentsOnly(normalized, ext);
  const edges: ExtractedImportEdge[] = [];

  const lineNumberAt = (offset: number): number => {
    let line = 1;
    for (let i = 0; i < offset && i < commentFree.length; i++) {
      if (commentFree.charCodeAt(i) === 10) line++;
    }
    return line;
  };

  if (JS_TS_EXTS.has(ext)) {
    const specRe = /(?:(?:import|export)\s+(?:type\s+)?(?:[\s\S]{0,400}?\bfrom\s+)?|import\s*\(\s*|require\s*\(\s*)['"]([^'"\n]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = specRe.exec(commentFree)) !== null) {
      const specifier = m[1]!;
      const line = lineNumberAt(m.index);
      const isRelative = specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..";
      let resolved = specifier;
      if (isRelative) {
        resolved = resolveRelativeTargetRel(normFrom, specifier, knownFiles, canonRoot, allowDiskFallback);
      } else {
        const aliased = resolveAliasTargetRel(specifier, knownFiles, canonRoot, allowDiskFallback);
        if (aliased) resolved = aliased;
      }
      edges.push({ from: normFrom, to: resolved, line, specifier, isRelative });
    }
    return edges;
  }

  if (ext === ".py" || ext === ".pyi") {
    const lines = commentFree.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const fromM = /^\s*from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z0-9_.]+)\s+import\b/.exec(line);
      if (fromM) {
        const spec = fromM[1]!;
        const target = spec.replace(/^\.+/, "").replace(/\./g, "/") + ".py";
        edges.push({ from: normFrom, to: knownFiles.has(target) ? target : spec, line: i + 1, specifier: spec, isRelative: spec.startsWith(".") });
        continue;
      }
      const impM = /^\s*import\s+([A-Za-z0-9_.]+)/.exec(line);
      if (impM) {
        const spec = impM[1]!;
        const target = spec.replace(/\./g, "/") + ".py";
        edges.push({ from: normFrom, to: knownFiles.has(target) ? target : spec, line: i + 1, specifier: spec, isRelative: false });
      }
    }
    return edges;
  }

  if (ext === ".go") {
    const goImpRe = /"([^"\n]+)"/g;
    const lines = commentFree.split("\n");
    let inImportBlock = false;
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i]!.trim();
      if (/^import\s*\(/.test(t)) { inImportBlock = !t.includes(")"); continue; }
      if (inImportBlock && t.startsWith(")")) { inImportBlock = false; continue; }
      if (inImportBlock || /^import\s+/.test(t)) {
        goImpRe.lastIndex = 0;
        const m = goImpRe.exec(t);
        if (m?.[1]) {
          edges.push({ from: normFrom, to: m[1], line: i + 1, specifier: m[1], isRelative: false });
        }
      }
    }
    return edges;
  }

  if (ext === ".rs") {
    const lines = commentFree.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;\n]+);/.exec(lines[i]!);
      if (m?.[1]) {
        const spec = m[1].trim();
        edges.push({ from: normFrom, to: spec, line: i + 1, specifier: spec, isRelative: spec.startsWith("super::") || spec.startsWith("self::") });
      }
    }
  }

  return edges;
}

function makeRelativeImportSpecifier(fromRel: string, toRel: string): string {
  const fromDir = posix.dirname(normRel(fromRel));
  let rel = posix.relative(fromDir === "." ? "" : fromDir, normRel(toRel));
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

function synthesizeViolationSource(fromRel: string, toTarget: string, isExternal: boolean): { source: string; specifier: string } {
  const ext = extname(fromRel).toLowerCase();
  const specifier = isExternal ? toTarget : makeRelativeImportSpecifier(fromRel, toTarget);
  if (JS_TS_EXTS.has(ext) || !ext) {
    return {
      specifier,
      source: `import * as __jeitoPromiseSynthetic from ${JSON.stringify(specifier)};\nexport const __syntheticRef = __jeitoPromiseSynthetic;\n`,
    };
  }
  if (ext === ".py" || ext === ".pyi") {
    const mod = toTarget.replace(/\.pyi?$/, "").replace(/\//g, ".");
    return { specifier: mod, source: `import ${mod}\n` };
  }
  if (ext === ".go") {
    return { specifier: toTarget, source: `package probe\nimport ${JSON.stringify(toTarget)}\n` };
  }
  if (ext === ".rs") {
    return { specifier: toTarget, source: `use ${toTarget};\n` };
  }
  return { specifier, source: `import ${JSON.stringify(specifier)};\n` };
}

function evaluateRuleAgainstEdges(
  rule: ArchitecturalPromiseRule,
  fromMatcher: (p: string) => boolean,
  toMatcher: (p: string) => boolean,
  edges: readonly ExtractedImportEdge[],
): ArchitecturalPromiseViolation[] {
  const violations: ArchitecturalPromiseViolation[] = [];
  for (const edge of edges) {
    if (!fromMatcher(edge.from)) continue;
    if (toMatcher(edge.to) || toMatcher(edge.specifier)) {
      violations.push({
        promiseId: rule.id,
        from: edge.from,
        to: edge.to,
        line: edge.line,
        specifier: edge.specifier,
        rationale: rule.rationale,
        source: rule.source,
      });
    }
  }
  return violations;
}

/** Non-Vacuity Self-Falsification Proof: test the rule against a synthetic 1-edge violation in memory. */
function provePromiseNonVacuous(
  rule: ArchitecturalPromiseRule,
  allFiles: readonly string[],
  knownFileSet: ReadonlySet<string>,
  canonRoot: string,
  allowDiskFallback = true,
): { nonVacuous: boolean; reason?: string; syntheticEdge?: string } {
  const fromMatcher = compilePromisePattern(rule.forbidImportFrom);
  if (!fromMatcher) {
    return { nonVacuous: false, reason: `invalid or empty forbidImportFrom pattern (${JSON.stringify(rule.forbidImportFrom)})` };
  }
  const toMatcher = compilePromisePattern(rule.toPattern);
  if (!toMatcher) {
    return { nonVacuous: false, reason: `invalid or empty toPattern (${JSON.stringify(rule.toPattern)})` };
  }

  const ruleTargetsTests = /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(rule.forbidImportFrom)
    || /\.(?:test|spec)\./i.test(rule.forbidImportFrom);
  const matchingFrom = allFiles.filter(f =>
    (ruleTargetsTests || !isTestLikePath(f))
    && (rule.source !== "builtin" || !TSX_UI_FILE_RE.test(f))
    && fromMatcher(f),
  );
  if (matchingFrom.length === 0) {
    return { nonVacuous: false, reason: `forbidImportFrom '${rule.forbidImportFrom}' matched 0 workspace code files` };
  }

  const sampleFrom = matchingFrom[0]!;
  const matchingTo = allFiles.filter(f => f !== sampleFrom && toMatcher(f));
  let sampleTo: string | undefined = matchingTo[0];
  let isExternal = false;

  if (!sampleTo) {
    if (!isWorkspacePathPattern(rule.toPattern)) {
      const extPkg = synthesizeExternalPackageSpecifier(rule.toPattern);
      if (extPkg && toMatcher(extPkg)) {
        sampleTo = extPkg;
        isExternal = true;
      }
    }
  }
  if (!sampleTo) {
    return { nonVacuous: false, reason: `toPattern '${rule.toPattern}' matched 0 workspace targets` };
  }

  const { source } = synthesizeViolationSource(sampleFrom, sampleTo, isExternal);
  const syntheticKnown = new Set(knownFileSet);
  if (!isExternal) syntheticKnown.add(sampleTo);
  const syntheticEdges = extractFileImportEdges(sampleFrom, source, syntheticKnown, canonRoot, allowDiskFallback);
  const syntheticViolations = evaluateRuleAgainstEdges(rule, fromMatcher, toMatcher, syntheticEdges);

  if (syntheticViolations.length === 0) {
    return {
      nonVacuous: false,
      reason: `synthetic 1-edge probe (${sampleFrom} -> ${sampleTo}) produced 0 violations`,
    };
  }
  return {
    nonVacuous: true,
    syntheticEdge: `${sampleFrom} -> ${sampleTo}`,
  };
}

const BUILTIN_STORE_CORE_TSX_RULE: ArchitecturalPromiseRule = {
  id: "builtin:store-core-no-tsx-ui-import",
  forbidImportFrom: "**/{store,stores,core}/**",
  toPattern: "**/*.tsx",
  rationale: "Pure store/core modules must not import .tsx UI components.",
  source: "builtin",
};

const STORE_CORE_DIR_RE = /(?:^|\/)(?:store|stores|core)\//i;
const TSX_UI_FILE_RE = /\.tsx$/i;

async function readHeadFilesAndCountBuiltinViolations(
  canonRoot: string,
  builtinRule: ArchitecturalPromiseRule,
  signal?: AbortSignal,
): Promise<{ hasHead: boolean; baselineViolations: number }> {
  try {
    await execFileP("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: canonRoot,
      encoding: "utf8",
      timeout: 1_500,
      signal,
    });
  } catch {
    return { hasHead: false, baselineViolations: 0 };
  }

  let headFiles: string[] = [];
  try {
    const { stdout } = await execFileP("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
      cwd: canonRoot,
      encoding: "utf8",
      timeout: 2_500,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    });
    headFiles = stdout.split("\0").filter(Boolean).map(normRel);
  } catch {
    return { hasHead: false, baselineViolations: 0 };
  }

  const headFileSet = new Set(headFiles);
  const fromMatcher = compilePromisePattern(builtinRule.forbidImportFrom)!;
  const toMatcher = compilePromisePattern(builtinRule.toPattern)!;
  const candidateStoreCore = headFiles.filter(f =>
    !isTestLikePath(f)
    && CODE_EDGE_EXTS.has(extname(f).toLowerCase())
    && !TSX_UI_FILE_RE.test(f)
    && fromMatcher(f),
  );

  // Determine which tracked files differ from HEAD so unchanged files can be read directly from disk (fast!).
  const dirtyFiles = new Set<string>();
  try {
    const { stdout } = await execFileP("git", ["diff", "--name-only", "-z", "HEAD"], {
      cwd: canonRoot,
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    });
    for (const f of stdout.split("\0").filter(Boolean)) dirtyFiles.add(normRel(f));
  } catch {}

  let baselineViolations = 0;
  for (const rel of candidateStoreCore) {
    if (signal?.aborted) break;
    let content: string | undefined;
    if (dirtyFiles.has(rel)) {
      try {
        const { stdout } = await execFileP("git", ["show", `HEAD:${rel}`], {
          cwd: canonRoot,
          encoding: "utf8",
          timeout: 1_500,
          maxBuffer: MAX_PROMISE_FILE_BYTES * 2,
          signal,
        });
        content = stdout;
      } catch {
        continue;
      }
    } else {
      try {
        const abs = resolve(canonRoot, rel);
        if (existsSync(abs) && statSync(abs).size <= MAX_PROMISE_FILE_BYTES) {
          content = readFileSync(abs, "utf8");
        }
      } catch {
        continue;
      }
    }
    if (!content) continue;
    const edges = extractFileImportEdges(rel, content, headFileSet, canonRoot, false);
    const hits = evaluateRuleAgainstEdges(builtinRule, fromMatcher, toMatcher, edges);
    baselineViolations += hits.length;
    if (baselineViolations > 0) break; // early-exit: any baseline violation disables built-in
  }

  return { hasHead: true, baselineViolations };
}

export async function evaluateArchitecturalPromises(
  options: EvaluateArchitecturalPromisesOptions,
): Promise<ArchitecturalPromisesResult> {
  const started = performance.now();
  const canonRoot = (() => {
    try { return canonicalExistingPath(options.root); } catch { return resolve(options.root); }
  })();

  // Collect workspace code files (respecting staged `allowedFiles` & virtual `overrides`)
  const allFileSet = new Set<string>();
  if (options.allowedFiles) {
    for (const rel of options.allowedFiles) {
      const n = normRel(rel);
      if (CODE_EDGE_EXTS.has(extname(n).toLowerCase())) allFileSet.add(n);
    }
  } else {
    const scan = collectWorkspaceCodeFiles(canonRoot, 2500, CODE_EDGE_EXTS, {
      maxDirs: 1000,
      deadlineMs: 350,
      signal: options.signal,
    });
    for (const abs of scan.files) {
      const rel = normRel(relative(canonRoot, abs));
      if (rel && !rel.startsWith("..")) allFileSet.add(rel);
    }
  }

  if (options.overrides) {
    for (const [rawPath, content] of Object.entries(options.overrides)) {
      const rel = normRel(rawPath);
      if (content === null) {
        allFileSet.delete(rel);
      } else if (CODE_EDGE_EXTS.has(extname(rel).toLowerCase())) {
        allFileSet.add(rel);
      }
    }
  }

  const allFiles = [...allFileSet].sort();
  const strictSnapshot = Boolean(options.allowedFiles);
  const allowDiskFallback = !strictSnapshot;

  // 1. Load configured promises from `.pi-navigation.json` (+ any extraRules)
  //    When `allowedFiles` is provided (`source: "staged"`), NEVER read unstaged `.pi-navigation.json` from disk!
  let configuredRules: ArchitecturalPromiseRule[] = [];
  if (options.overrides && Object.prototype.hasOwnProperty.call(options.overrides, ".pi-navigation.json")) {
    const ov = options.overrides[".pi-navigation.json"];
    configuredRules = typeof ov === "string" ? parseConfiguredPromisesJson(ov) : [];
  } else if (strictSnapshot) {
    if (options.fileContents?.has(".pi-navigation.json")) {
      configuredRules = parseConfiguredPromisesJson(options.fileContents.get(".pi-navigation.json")!);
    } else if (options.allowedFiles!.has(".pi-navigation.json")) {
      const stagedCfg = await readGitStagedBlob(canonRoot, ".pi-navigation.json", options.signal);
      configuredRules = stagedCfg !== undefined ? parseConfiguredPromisesJson(stagedCfg) : [];
    }
  } else {
    configuredRules = loadConfiguredPromises(canonRoot);
  }
  const rules: ArchitecturalPromiseRule[] = [...configuredRules];
  if (Array.isArray(options.extraRules)) {
    for (const r of options.extraRules) {
      rules.push({ ...r, source: "config" });
    }
  }

  // 2. Built-in auto-detected `store`/`core` -> `.tsx` UI layering promise (strict zero-FP baseline guard!)
  let skippedBuiltin: ArchitecturalPromisesResult["skippedBuiltin"];
  const includeBuiltin = options.includeBuiltin !== false;
  if (includeBuiltin) {
    const hasStoreOrCore = allFiles.some(f => !isTestLikePath(f) && !TSX_UI_FILE_RE.test(f) && STORE_CORE_DIR_RE.test(f));
    const hasTsxUi = allFiles.some(f => !isTestLikePath(f) && TSX_UI_FILE_RE.test(f));
    const alreadyConfigured = rules.some(r => r.id === BUILTIN_STORE_CORE_TSX_RULE.id);
    if (hasStoreOrCore && hasTsxUi && !alreadyConfigured) {
      const baseline = await readHeadFilesAndCountBuiltinViolations(canonRoot, BUILTIN_STORE_CORE_TSX_RULE, options.signal);
      if (baseline.hasHead && baseline.baselineViolations === 0) {
        rules.push(BUILTIN_STORE_CORE_TSX_RULE);
      } else if (baseline.hasHead && baseline.baselineViolations > 0) {
        skippedBuiltin = {
          id: BUILTIN_STORE_CORE_TSX_RULE.id,
          reason: "baseline_has_existing_violations",
          baselineViolations: baseline.baselineViolations,
        };
      } else if (!baseline.hasHead && !strictSnapshot && options.overrides && Object.keys(options.overrides).length > 0) {
        // Non-git workspace with counterfactual overrides: check disk baseline before activating
        const fromMatcher = compilePromisePattern(BUILTIN_STORE_CORE_TSX_RULE.forbidImportFrom)!;
        const toMatcher = compilePromisePattern(BUILTIN_STORE_CORE_TSX_RULE.toPattern)!;
        let diskViolations = 0;
        for (const rel of allFiles) {
          if (isTestLikePath(rel) || TSX_UI_FILE_RE.test(rel) || !fromMatcher(rel)) continue;
          const abs = resolve(canonRoot, rel);
          if (!existsSync(abs)) continue;
          try {
            if (statSync(abs).size > MAX_PROMISE_FILE_BYTES) continue;
            const edges = extractFileImportEdges(rel, readFileSync(abs, "utf8"), allFileSet, canonRoot, allowDiskFallback);
            diskViolations += evaluateRuleAgainstEdges(BUILTIN_STORE_CORE_TSX_RULE, fromMatcher, toMatcher, edges).length;
            if (diskViolations > 0) break;
          } catch {}
        }
        if (diskViolations === 0) {
          rules.push(BUILTIN_STORE_CORE_TSX_RULE);
        } else {
          skippedBuiltin = {
            id: BUILTIN_STORE_CORE_TSX_RULE.id,
            reason: "baseline_has_existing_violations",
            baselineViolations: diskViolations,
          };
        }
      }
    }
  }

  if (rules.length === 0) {
    return {
      ok: true,
      status: "clean",
      activePromises: [],
      violations: [],
      vacuousPromises: [],
      ...(skippedBuiltin ? { skippedBuiltin } : {}),
      elapsedMs: Number((performance.now() - started).toFixed(2)),
    };
  }

  const stagedBlobCache = new Map<string, string | undefined>();
  const readFileText = async (rel: string): Promise<string | undefined> => {
    if (options.overrides && Object.prototype.hasOwnProperty.call(options.overrides, rel)) {
      const ov = options.overrides[rel];
      return ov === null ? undefined : ov;
    }
    if (options.fileContents?.has(rel)) {
      return options.fileContents.get(rel);
    }
    if (strictSnapshot) {
      // Strict staged isolation: NEVER fall back to unstaged `readFileSync` on disk!
      if (!options.allowedFiles!.has(rel)) return undefined;
      if (stagedBlobCache.has(rel)) return stagedBlobCache.get(rel);
      const blob = await readGitStagedBlob(canonRoot, rel, options.signal);
      stagedBlobCache.set(rel, blob);
      return blob;
    }
    try {
      const abs = resolve(canonRoot, rel);
      if (!existsSync(abs)) return undefined;
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_PROMISE_FILE_BYTES) return undefined;
      return readFileSync(abs, "utf8");
    } catch {
      return undefined;
    }
  };

  // Cache extracted edges per source file across rules
  const edgesCache = new Map<string, ExtractedImportEdge[]>();
  const getEdges = async (rel: string): Promise<ExtractedImportEdge[]> => {
    let cached = edgesCache.get(rel);
    if (cached) return cached;
    const text = await readFileText(rel);
    cached = text !== undefined ? extractFileImportEdges(rel, text, allFileSet, canonRoot, allowDiskFallback) : [];
    edgesCache.set(rel, cached);
    return cached;
  };

  const activePromises: EvaluatedPromiseStatus[] = [];
  const vacuousPromises: EvaluatedPromiseStatus[] = [];
  const violations: ArchitecturalPromiseViolation[] = [];

  for (const rule of rules) {
    if (options.signal?.aborted) break;
    const proof = provePromiseNonVacuous(rule, allFiles, allFileSet, canonRoot, allowDiskFallback);
    if (!proof.nonVacuous) {
      const status: EvaluatedPromiseStatus = {
        id: rule.id,
        source: rule.source,
        forbidImportFrom: rule.forbidImportFrom,
        toPattern: rule.toPattern,
        rationale: rule.rationale,
        nonVacuous: false,
        vacuous: true,
        vacuityReason: proof.reason,
        violationCount: 0,
      };
      activePromises.push(status);
      vacuousPromises.push(status);
      continue;
    }

    const fromMatcher = compilePromisePattern(rule.forbidImportFrom)!;
    const toMatcher = compilePromisePattern(rule.toPattern)!;
    const ruleTargetsTests = /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(rule.forbidImportFrom)
      || /\.(?:test|spec)\./i.test(rule.forbidImportFrom);

    let ruleViolations = 0;
    const matchingSources = allFiles.filter(rel =>
      (ruleTargetsTests || !isTestLikePath(rel))
      && (rule.source !== "builtin" || !TSX_UI_FILE_RE.test(rel))
      && fromMatcher(rel),
    );
    // In strict staged mode, prefetch uncached staged blobs in small parallel batches
    if (strictSnapshot) {
      const uncached = matchingSources.filter(rel =>
        !(options.overrides && Object.prototype.hasOwnProperty.call(options.overrides, rel))
        && !options.fileContents?.has(rel)
        && !stagedBlobCache.has(rel),
      );
      for (let i = 0; i < uncached.length; i += 16) {
        if (options.signal?.aborted) break;
        const batch = uncached.slice(i, i + 16);
        const loaded = await Promise.all(batch.map(async rel => ({ rel, text: await readGitStagedBlob(canonRoot, rel, options.signal) })));
        for (const { rel, text } of loaded) stagedBlobCache.set(rel, text);
      }
    }
    for (const rel of matchingSources) {
      const hits = evaluateRuleAgainstEdges(rule, fromMatcher, toMatcher, await getEdges(rel));
      for (const hit of hits) {
        violations.push(hit);
        ruleViolations++;
      }
    }

    activePromises.push({
      id: rule.id,
      source: rule.source,
      forbidImportFrom: rule.forbidImportFrom,
      toPattern: rule.toPattern,
      rationale: rule.rationale,
      nonVacuous: true,
      vacuous: false,
      ...(proof.syntheticEdge ? { syntheticEdge: proof.syntheticEdge } : {}),
      violationCount: ruleViolations,
    });
  }

  const status: ArchitecturalPromisesResult["status"] = violations.length > 0
    ? "violations"
    : vacuousPromises.length > 0
      ? "vacuous_warnings"
      : "clean";

  return {
    ok: violations.length === 0,
    status,
    activePromises,
    violations,
    vacuousPromises,
    ...(skippedBuiltin ? { skippedBuiltin } : {}),
    elapsedMs: Number((performance.now() - started).toFixed(2)),
  };
}
