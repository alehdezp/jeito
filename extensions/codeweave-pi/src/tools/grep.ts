import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harnessEnvelope, MAX_MODEL_DETAILS_BYTES, MAX_MODEL_TEXT_BYTES, nativeToolResult, referenceTokenCount as grepTokenCount } from "../core/harness-result.ts";
import { prepareExactLeads, prepareSourceAuthority } from "../core/source-authority.ts";
import { formatHeader, formatNumberedLines, intervalsFromLineNumbers } from "../core/read-renderer.ts";
import { computeTag, snapshots } from "../core/snapshot-store.ts";
import { resolveStructuralBlocks } from "../core/structural-block-resolver.ts";
import { nativeSourceEvidence, nativeRecords } from "../core/pi-nav-evidence.ts";
import { astGrepWithPiNav, callPiNav, callAnalysisNavigation, graphQueryWithPiNav, graphSyncWithPiNav, isSafeGraphSyncRoot, rankedCursorDescriptor, scheduleBackgroundGraphWarmup, validateRankedCorpus, MAX_SOURCE_PROOF_FILES, MAX_SOURCE_PROOF_FILE_BYTES, type AnalysisProject, type NativeOutput, type NativeSourceSnapshot, type PiNavCaller } from "../core/pi-nav-native.ts";
import { canonicalProjectPath, detectNearestPackageRoot, detectProjectRoot, isUnsafePreparationRoot } from "../core/project-root.ts";
import { rejectObsoleteNavigationParams, resultText } from "../core/navigation-clean.ts";
import { renderGrepCall, renderGrepResult } from "../core/tui-render.ts";
import { S } from "../core/schema.ts";
import { asToolCallValidationError, boundedInvalidToolCallResult, normalizedEnum, normalizedInteger, ToolCallValidationError, withToolCallNormalizations } from "../core/tool-call-contract.ts";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { HIGH_PRIORITY_CODE_DIRS, LOW_PRIORITY_DIRS, isTestLikePath } from "../core/edges-footer.ts";
import { enumerateNavigationCorpus } from "../core/navigation-corpus-policy.ts";
import { createMarkdownFrontmatterExposureState, extractMarkdownFrontmatterRelationships, MARKDOWN_FRONTMATTER_BUDGET, selectMarkdownFrontmatter } from "../core/markdown-frontmatter.ts";
import { resolveAuthoredDocumentationReference } from "../core/frontmatter-relationships.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "../core/text-normalize.ts";
import { resolveAutoDocsContext, resolveProjectDocsContext, searchDocsWithQmd } from "../core/qmd-docs-search.ts";
import { expandTilde } from "../core/path-resolve.ts";
import { resolveToolCwd } from "../core/path-resolve.ts";
import { blendPositionAwareRrf, computePositionAwareRrf, ensureDocsSchema, formatUntrustedWebBadge, isWebCacheDocPath, openDocsDatabase, persistS1CacheRows, readWebCacheSidecarMeta, rerankCandidatesWithSystemOne, type S1RerankCandidate } from "../core/docs-engine.ts";
import { projectNavigationCodeS1CacheDbPath, projectNavigationGraphDbPath } from "../core/navigation-config.ts";
import { structuredMatchContext } from "../core/structured-match-context.ts";
import { planSourceReference } from "../core/source-selector.ts";
import { extractGrepMatches, GREP_OUTPUT_SCHEMA, recordLastStructuredResult, structuredGrepError, structuredGrepMatches, structuredGrepRanked, validationIssue, type GrepConceptLead, type GrepConnections, type GrepFileMeta, type GrepRankedTarget } from "../core/structured-output.ts";
import { attachGitHeadShiftNotice } from "../core/git-head-guard.ts";
import { normalizeGrepArgs } from "../core/intent-normalizer.ts";
import { evaluateExpectation } from "../core/expect-check.ts";
import { getSessionSeenLedger, resolveSeenSessionId, type SessionSeenLedger } from "../core/session-seen-ledger.ts";
import {
  condenseMatchesTextToTokenBudget,
  consumeBucketCursorPage,
  formatRoleBucketedMatches,
  isBucketCursor,
  type GrepRoleFileMeta,
} from "../core/grep-role-buckets.ts";
const GREP_MAX_TOKENS = 4_000;
const CODEMODE_GREP_MAX_TOKENS = 64_000;
const NATIVE_RANKED_ALLOWANCE_MAX = 4_000;
const clampRankedRenderAllowance = (value: number): number =>
  Math.max(1, Math.min(NATIVE_RANKED_ALLOWANCE_MAX, Math.trunc(Number.isFinite(value) ? value : NATIVE_RANKED_ALLOWANCE_MAX)));
// Native allocation feedback only; final Ranked chargeable text is counted below.
const MATCHES_RENDER_BYTES = 16_000;

const SYNTAXES = new Set(["auto", "literal", "regex", "symbol"]);
const OUTPUTS = new Set(["ranked", "matches"]);
const CASES = new Set(["smart", "sensitive", "insensitive"]);
const VISIBILITIES = new Set(["project", "all"]);
const FOCUS_EVIDENCE = ["callers", "callees", "uses", "implementations", "documentation"];
const CONNECTIONS_STOP_IDENTIFIERS = new Set(["get", "set", "run", "map", "log", "err", "res", "req", "ctx", "val", "key", "str", "num", "obj", "arr", "fn", "cb", "id"]);
const INITIAL_FIELDS = ["pattern", "patterns", "ast", "query", "target", "paths", "cwd", "syntax", "output", "case", "glob", "visibility", "contextLines", "focus", "expand", "expandTests", "expect", "maxEntries"];
const MAX_GREP_BATCH_PATTERNS = 12;
const CONTINUATION_FIELDS = ["cursor", "contextLines", "expand", "expect"];
// DeepSeek/Kimi-class upstreams (including opencode Zen Go gateways) require
// function parameters to have a top-level object schema. A root-level anyOf
// makes every request fail with a 400 before the model runs, so initial-search
// and cursor-continuation fields share one object schema. Execution checks any
// repeated request fields against retained metadata before continuing.
// mirroring the read.ts path/paths pattern.
export const grepParams = {
  ...S.object({
    pattern: S.string("Discover code by behavior or inspect a name. Optional with target; when both are supplied, retain this question while selecting target."),
    patterns: S.array(S.string(), "Optional batch of up to 12 independent exact/regex patterns instead of pattern; runs bounded parallel searches and returns per-pattern hit counts and matches."),
    ast: S.string("Optional 17-language structural AST pattern with $VAR, $$$ARGS, and $_ metavariables (e.g. 'applyDiscount($A, $$$B)'). Seeds SnapshotStore #HASHes and returns captures."),
    target: S.string("Known code: preferably file:symbol (file::symbol also accepted), a bare existing file path for file inspection, or a bare/qualified name. No pattern or paths required for standalone inspection."),
    paths: S.union([S.string(), S.array(S.string())], "Where to search: one file/directory for ranked, ordered exact targets for matches (each gets its own status line, zeros included). Omit to search the whole project root. Wildcards don't go here — use glob. ~ and ../ resolve."),
    cwd: S.string("Optional working directory to resolve relative paths against (defaults to session cwd)."),
    syntax: S.string("literal = exact text (grep -F); regex = intentional pattern syntax; symbol = exact name inspection (ranked only). auto (default) respects the output and query shape: ranked questions, lowercase concepts, and identifier pipes use behavior discovery; clear names use exact symbol inspection. Explicit syntax always wins; the result reports what ran."),
    output: S.string("ranked = deep comprehension: rich live cards for an exact symbol or behavior-ranked declarations. matches = exhaustive occurrence audit with exact lines, hierarchy, counts, and cursor pages. Choose matches when every textual occurrence matters; ranked when deciding what code owns or implements something."),
    focus: S.union([S.array(S.string()), S.string(), S.object({
      target: S.string("Compatibility target spelling; prefer top-level target."),
      evidence: S.union([S.array(S.string()), S.string()]),
    }, [])], "Optional evidence priorities: ['callers','callees','uses','implementations','documentation']. Omit or use [] for the connected answer. Scalar and old nested forms are normalized; categories share one reply budget and do not discard other useful evidence."),
    case: S.string("smart (default) follows casing; sensitive = plain grep; insensitive = grep -i."),
    visibility: S.string("project (default, respects the project's ignore rules) or all (configurable ignores disabled while safety exclusions remain). Use all only when ignored content is itself the claim, or to confirm a project-scoped zero wasn't filter-caused."),
    glob: S.union([S.string(), S.array(S.string())], "Optional include/exclude glob filtering for directory candidates; exact files bypass it. Wildcards belong here, not in paths."),
    contextLines: S.number("lines around each hit, like grep -C NUM — matches only, 0-10."),
    expand: S.boolean("Optional (matches): inline the complete numbered enclosing function/section [start..end] for small hits so you can edit immediately without a follow-up read."),
    expandTests: S.boolean("Optional (matches): true to show test-file matches inline; false to collapse tests; omitted auto-expands tests when total matches <= 80 and rendered text fits <= 24 KB."),
    cursor: S.string("Continue the original ranked investigation or matches audit; cursor alone is canonical. Repeated ranked question, target, focus or scope fields are accepted only when retained metadata proves them unchanged. Other restrictions or changed inputs require a separate call without cursor. Matches alone accepts a contextLines override."),
  }, []),
};

// Optional clean 8-param occurrence grep schema used when JEITO_SPLIT_REFS=1
// (structural imports/callers/docs/bridge/coupling move to the dedicated `refs` tool).
const LEGACY_GREP_ARGS = Symbol.for("jeito.grep.legacyArgs.v1");
export const splitGrepParams = {
  ...S.object({
    pattern: S.string("Exact text/regex pattern OR natural-language mechanism question (auto-routes to [SELECTED] ranked structural code+doc neighborhood when literal search finds 0 matches, or directly with output:'ranked')."),
    patterns: S.array(S.string(), "Optional batch of up to 12 independent exact/regex patterns instead of pattern; runs bounded parallel searches and returns per-pattern hit counts and matches."),
    ast: S.string("Optional 17-language structural AST pattern with $VAR, $$$ARGS, and $_ metavariables (e.g. 'applyDiscount($A, $$$B)'). Seeds SnapshotStore #HASHes and returns captures."),
    paths: S.union([S.string(), S.array(S.string())], "Optional file or directory path(s) to constrain the search. Omit to search the whole project root."),
    cwd: S.string("Optional working directory to resolve relative paths against (defaults to session cwd)."),
    glob: S.union([S.string(), S.array(S.string())], "Optional include/exclude glob filter (e.g. 'src/**/*.ts', '!*.test.ts')."),
    syntax: S.string("auto (default), literal (exact text, grep -F), or regex."),
    output: S.string("matches (default, exact literal/regex occurrence lines) or ranked (conceptual/behavior code discovery across unfamiliar repos)."),
    case: S.string("smart (default) follows casing; sensitive = exact case; insensitive = grep -i."),
    visibility: S.string("project (default, respects ignore rules) or all (disables configurable ignores while keeping safety exclusions)."),
    contextLines: S.number("Lines of surrounding context around each match (0-10)."),
    expand: S.boolean("Optional (matches): inline the complete numbered enclosing function/section [start..end] for small hits so you can edit immediately without a follow-up read."),
    expandTests: S.boolean("Optional (matches): true to show test-file matches inline; false to collapse tests; omitted auto-expands tests when total matches <= 80 and rendered text fits <= 24 KB."),
    cursor: S.string("Continue a paged grep result; cursor alone is canonical."),
  }, []),
};

export function registerGrepTool(
  pi: ExtensionAPI,
  options: { callNative?: PiNavCaller; analysisProject?: AnalysisProject; isCodemodeCall?: (toolCallId: string) => boolean; splitRefs?: boolean } = {},
): void {
  const splitRefsMode = options.splitRefs ?? (process.env.JEITO_SPLIT_REFS !== "0");
  const baseCall = options.callNative ?? callPiNav;
  // Explicit callers retain ownership of their transport. Ordinary registration
  // resolves existing indexed context without activation or per-project paths.
  const callNative: PiNavCaller = options.analysisProject
    ? request => callAnalysisNavigation(request, options.analysisProject, baseCall)
    : options.callNative ?? (request => callAnalysisNavigation(request));
  pi.registerTool({
    name: "grep",
    label: "grep",
    renderShell: "self",
    renderCall: renderGrepCall as any,
    renderResult: renderGrepResult as any,
    description: splitRefsMode
      ? "Search code and docs by exact text/regex ([EXHAUSTIVE] occurrence counts, AST scopes, definitions-first ordering), 17-language structural AST pattern (`ast: 'fn($A, $$$B)'` with `$VAR`/`$$$ARGS`/`$_` captures + SnapshotStore `#HASH`es), OR natural-language mechanism question -> [SELECTED] ranked structural code+doc neighborhood. Pass `expand: true` for inline `#HASH` enclosing blocks ready to edit, or `output: 'ranked'` for ranked structural owners. Use `refs` for structural imports, callers, docs, causal bridge paths, and implicit couplings. Example: grep({ ast: 'applyDiscount($A, $$$B)' }) or grep({ pattern: 'applyDiscount', expand: true })."
      : "Search code or inspect symbol blast radius. Two core uses: (1) grep({ pattern }) — default output:'ranked' discovers behavior/declarations; output:'matches' audits exhaustive text/regex lines with AST scopes and Connections: (definitions, callers, callees); (2) grep({ target: 'file.ts:Symbol', focus: ['callers','callees','documentation'] }) for targeted blast-radius inspection (a bare file path inspects that file). Paths are optional, explicit literal/regex wins, and cursor alone continues paged results.",
    promptGuidelines: splitRefsMode
      ? ["Use grep({ pattern, paths, glob, syntax, case, visibility, contextLines, expand }) for fast occurrence auditing, output:'ranked' for conceptual discovery across unfamiliar repos, and cursor alone for continuation. Use refs({ target }) for imports, callers, docs, bridge paths, and implicit couplings."]
      : ["Use grep({ pattern }) for discovery/matches and grep({ target: 'file.ts:Symbol', focus: ['callers','callees','documentation'] }) for blast-radius inspection; either is a complete request. Focus is an optional list, not a separate search per category. Paths constrain targets, not permitted same-project connections. Use output:'matches' for exhaustive auditing and cursor alone for continuation."],
    parameters: splitRefsMode ? splitGrepParams : grepParams,
    outputSchema: GREP_OUTPUT_SCHEMA as any,
    prepareArguments(args: unknown) {
      const out = normalizeGrepArgs(args) as any;
      if (out && typeof out === "object" && !Array.isArray(out)) {
        if (typeof out.ast === "string") {
          out.ast = out.ast.trim();
        }
        if (out.query !== undefined) {
          if (out.pattern === undefined) {
            out.pattern = out.query;
            delete out.query;
          } else if (out.pattern === out.query) {
            delete out.query;
          }
        }
        // Strip legacy/unadvertised keys before Ajv's additionalProperties:false check
        // while preserving runtime tolerance in executeGrep.
        const legacy: Record<string, unknown> = {};
        let hasLegacy = false;
        const legacyKeys = splitRefsMode ? (["target", "focus", "expect", "maxEntries"] as const) : (["expect", "maxEntries"] as const);
        for (const key of legacyKeys) {
          if (key in out) {
            legacy[key] = out[key];
            delete out[key];
            hasLegacy = true;
          }
        }
        if (hasLegacy) {
          Object.defineProperty(out, LEGACY_GREP_ARGS, {
            value: legacy,
            enumerable: false,
            configurable: true,
          });
        }
      }
      return out;
    },
    execute: async function executeGrep(toolCallId, rawParams: any, signal, _onUpdate, ctx) {
      const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
      const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
      const maxTokens = inCodemode ? CODEMODE_GREP_MAX_TOKENS : GREP_MAX_TOKENS;
      const stashedLegacy = rawParams && typeof rawParams === "object" ? (rawParams as any)[LEGACY_GREP_ARGS] : undefined;
      const mergedRawParams = stashedLegacy && typeof stashedLegacy === "object"
        ? { ...stashedLegacy, ...rawParams }
        : rawParams;
      let params: any = normalizeGrepArgs(mergedRawParams);
      const rawAstPattern = typeof mergedRawParams?.ast === "string"
        ? mergedRawParams.ast.trim()
        : (typeof params?.ast === "string" ? params.ast.trim() : "");
      if (rawAstPattern && typeof params === "object" && params !== null) {
        params = { ...params, ast: rawAstPattern };
      }
      const deadline = performance.now() + 25_000;
      const remainingBudget = () => {
        signal?.throwIfAborted();
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) throw new Error("[pi-nav:deadline] grep request deadline exceeded");
        return remaining;
      };
      // Search, queue wait and follow-up proof calls share one cooperative budget.
      // The native bridge still owns its queue/cancellation; this never races abandoned native work.
      const callWithinDeadline: PiNavCaller = async request => {
        const output = await callNative({ ...request, timeoutMs: Math.min(request.timeoutMs ?? 25_000, remainingBudget()) });
        remainingBudget();
        return output;
      };
      if (!options.callNative) {
        (callWithinDeadline as unknown as { __isDefaultPiNavCaller: boolean }).__isDefaultPiNavCaller = true;
      }
      const normalizations: string[] = [];
      let root: string;
      let nativeArgs: Record<string, unknown>;
      let route: string;
      let authoredPattern = "";
      // A fit retry may validate retained document bytes, but must not rerun retrieval.
      let documentationSearch: Promise<any> | undefined;
      const searchDocumentation = (sourceRoot: string, query: string, docsSignal: AbortSignal) => documentationSearch ??= (async () => {
        const context = await resolveProjectDocsContext(sourceRoot);
        if (context.status !== "ready") return { status: "unavailable", reason: context.reason, results: [] };
        const docsRoot = await realpath(context.docsRoot);
        const admittedRoot = await realpath(sourceRoot);
        const local = relative(admittedRoot, docsRoot);
        if (local === ".." || local.startsWith("../") || isAbsolute(local)) return { status: "unavailable", reason: "documentation root is outside the admitted project", results: [] };
        const found = await searchDocsWithQmd(query, { ...context.options, signal: docsSignal, callNative: callWithinDeadline });
        return { ...found, results: (found.results ?? []).map((item: any) => ({ ...item, doc_path: resolve(docsRoot, item.doc_path) })) };
      })();
      let resolvedSyntax = "";
      let requestedExpand: boolean | undefined;
      let requestedExpandTests: boolean | undefined;
      const explicitOutputParam = rawParams?.output !== undefined && rawParams?.output !== null;
      const explicitLiteralOrRegexParam = rawParams?.syntax === "literal" || rawParams?.syntax === "regex";
      const explicitVisibilityParam = rawParams?.visibility !== undefined && rawParams?.visibility !== null;
      let autoRankedFromZeroMatches = false;
      let autoRankedQuestion = false;
      let explicitWebCacheTarget = false;
      let continuation = typeof params.cursor === "string";
      let cursorMetadataInspected = false;
      route = continuation ? "continuation" : "ranked";
      try {
        try {
          rejectObsoleteNavigationParams("grep", params, continuation ? [...INITIAL_FIELDS, ...CONTINUATION_FIELDS] : INITIAL_FIELDS);
          if (params.cwd !== undefined && typeof params.cwd !== "string") {
            throw new ToolCallValidationError("grep cwd must be a directory string.", { received: params.cwd });
          }
          const effectiveCwd = typeof params.cwd === "string" && params.cwd.trim()
            ? resolveToolCwd(ctx.cwd, params.cwd.trim(), ctx).effectiveCwd
            : ctx.cwd;
          const hasExplicitCwd = typeof params.cwd === "string" && params.cwd.trim().length > 0;
          if (params.expandTests !== undefined && typeof params.expandTests !== "boolean") {
            throw new ToolCallValidationError("grep expandTests must be a boolean.", { received: params.expandTests });
          }
          requestedExpandTests = typeof params.expandTests === "boolean" ? params.expandTests : undefined;
          if (!continuation && params.patterns !== undefined) {
            if (!Array.isArray(params.patterns) || params.patterns.length === 0) {
              throw new ToolCallValidationError("grep patterns must be a non-empty array of non-empty strings (up to 12).", { received: params.patterns });
            }
            if (typeof params.pattern === "string" && params.pattern.trim()) {
              throw new ToolCallValidationError("grep requires either pattern or patterns, never both.", { received: { pattern: params.pattern, patterns: params.patterns } });
            }
            if (rawAstPattern) {
              throw new ToolCallValidationError("grep patterns cannot be combined with ast.", { received: { ast: rawAstPattern, patterns: params.patterns } });
            }
            const cleanedPatterns: string[] = [];
            const seenPats = new Set<string>();
            for (const item of params.patterns) {
              if (typeof item !== "string" || !item.trim()) {
                throw new ToolCallValidationError("grep patterns must contain only non-empty strings.", { received: params.patterns });
              }
              const trimmed = item.trim();
              if (!seenPats.has(trimmed)) {
                seenPats.add(trimmed);
                cleanedPatterns.push(trimmed);
              }
            }
            if (cleanedPatterns.length > MAX_GREP_BATCH_PATTERNS) {
              throw new ToolCallValidationError(`grep patterns accepts at most ${MAX_GREP_BATCH_PATTERNS} unique patterns per call (got ${cleanedPatterns.length}).`, { received: params.patterns });
            }
            if (cleanedPatterns.length === 1) {
              params = { ...params, pattern: cleanedPatterns[0] };
              delete params.patterns;
            } else {
              const baseSubParams: Record<string, unknown> = { ...params };
              delete baseSubParams.patterns;
              delete baseSubParams.pattern;
              if (baseSubParams.output === undefined) baseSubParams.output = "matches";
              const subResults: Array<{ pattern: string; reply: any }> = new Array(cleanedPatterns.length);
              const concurrency = Math.min(4, cleanedPatterns.length);
              let nextIdx = 0;
              await Promise.all(Array.from({ length: concurrency }, async () => {
                while (true) {
                  const idx = nextIdx++;
                  if (idx >= cleanedPatterns.length) break;
                  const pat = cleanedPatterns[idx]!;
                  const subReply = await executeGrep(
                    `${toolCallId}-p${idx}`,
                    { ...baseSubParams, pattern: pat },
                    signal,
                    _onUpdate,
                    ctx,
                  );
                  subResults[idx] = { pattern: pat, reply: subReply };
                }
              }));
              const perPatternSummary: Array<{ pattern: string; totalMatches: number; complete: boolean; files: number; cursor?: string }> = [];
              const combinedMatches: any[] = [];
              const combinedGroupsByPath = new Map<string, { path: string; matchCount: number; matches: Array<{ line: number; text: string }> }>();
              let allComplete = true;
              let totalAllMatches = 0;
              for (const entry of subResults) {
                const sc = entry.reply?.structuredContent ?? {};
                const subMatches = Array.isArray(sc.matches) ? sc.matches : [];
                const subGroups = Array.isArray(sc.groups) ? sc.groups : [];
                const subTotal = typeof sc.totalMatches === "number" ? sc.totalMatches : subMatches.length;
                const subComplete = Boolean(sc.complete) && sc.status !== "error";
                if (!subComplete) allComplete = false;
                totalAllMatches += subTotal;
                perPatternSummary.push({
                  pattern: entry.pattern,
                  totalMatches: subTotal,
                  complete: subComplete,
                  files: subGroups.length || new Set(subMatches.map((m: any) => m.path)).size,
                  ...(typeof sc.cursor === "string" && sc.cursor ? { cursor: sc.cursor } : {}),
                });
                for (const m of subMatches) {
                  if (combinedMatches.length < 400) combinedMatches.push(m);
                  const mp = String(m.path ?? "");
                  if (!mp) continue;
                  let g = combinedGroupsByPath.get(mp);
                  if (!g) { g = { path: mp, matchCount: 0, matches: [] }; combinedGroupsByPath.set(mp, g); }
                  if (!g.matches.some(existing => existing.line === m.line && existing.text === m.text)) {
                    g.matches.push({ line: Number(m.line ?? 0), text: String(m.text ?? "") });
                    g.matchCount = g.matches.length;
                  }
                }
              }
              const countLine = `Pattern counts: ${perPatternSummary.map(p => `${JSON.stringify(p.pattern)}=${p.totalMatches}`).join(" · ")}`;
              const headerLine = `# Batch Search (${cleanedPatterns.length} patterns) · [${allComplete ? "EXHAUSTIVE" : "SELECTED"}]`;
              const perPatternMaxChars = Math.max(400, Math.floor((Math.min(maxTokens, 4_000) * 3.1) / cleanedPatterns.length));
              const bodyParts: string[] = [headerLine, countLine];
              for (let i = 0; i < subResults.length; i++) {
                const { pattern: pat, reply } = subResults[i]!;
                const summary = perPatternSummary[i]!;
                const rawSubText = String(reply?.content?.[0]?.text ?? "").trim();
                const strippedBody = rawSubText
                  .split("\n")
                  .filter(line => !line.startsWith("# Search:") && !line.startsWith("Filter:"))
                  .join("\n")
                  .trim();
                if (summary.totalMatches === 0) {
                  bodyParts.push(`## Pattern: ${JSON.stringify(pat)} (0 matches)`);
                } else {
                  const clipped = strippedBody.length > perPatternMaxChars
                    ? `${strippedBody.slice(0, perPatternMaxChars).trimEnd()}\n… (clipped for batch budget; run grep({ pattern: ${JSON.stringify(pat)} }) for full hits)`
                    : strippedBody;
                  bodyParts.push(`## Pattern: ${JSON.stringify(pat)} (${summary.totalMatches} match${summary.totalMatches === 1 ? "" : "es"}, ${summary.files} file${summary.files === 1 ? "" : "s"})\n${clipped}`);
                }
              }
              let combinedText = bodyParts.join("\n\n");
              if (grepTokenCount(combinedText) > maxTokens) {
                const compactParts: string[] = [headerLine, countLine];
                for (let i = 0; i < subResults.length; i++) {
                  const { pattern: pat, reply } = subResults[i]!;
                  const summary = perPatternSummary[i]!;
                  const sc = reply?.structuredContent ?? {};
                  const subMatches = Array.isArray(sc.matches) ? sc.matches : [];
                  const topLines = subMatches.slice(0, 6).map((m: any) => `  - ${m.path}:${m.line}: ${String(m.text ?? "").trim().slice(0, 110)}`);
                  compactParts.push(
                    topLines.length > 0
                      ? `## Pattern: ${JSON.stringify(pat)} (${summary.totalMatches} matches, ${summary.files} files)\n${topLines.join("\n")}`
                      : `## Pattern: ${JSON.stringify(pat)} (0 matches)`,
                  );
                }
                combinedText = compactParts.join("\n\n");
                allComplete = false;
              }
              const batchStructured = {
                ok: true,
                status: allComplete ? ("success" as const) : ("warning" as const),
                mode: "matches" as const,
                complete: allComplete,
                text: combinedText,
                matches: combinedMatches,
                totalMatches: totalAllMatches,
                groups: [...combinedGroupsByPath.values()],
                patterns: perPatternSummary,
              };
              const batchReply = {
                content: [{ type: "text" as const, text: combinedText }],
                details: {
                  status: batchStructured.status,
                  envelope: harnessEnvelope({
                    status: batchStructured.status,
                    summary: `Batch grep across ${cleanedPatterns.length} patterns (${totalAllMatches} total matches).`,
                    next_actions: [],
                    artifacts: [],
                  }),
                },
                structuredContent: batchStructured,
              };
              recordLastStructuredResult("grep", rawParams, batchReply.structuredContent, params);
              return batchReply;
            }
          }
          if (continuation) {
            const rawCursorStr = typeof params.cursor === "string" ? params.cursor.trim() : "";
            if (isBucketCursor(rawCursorStr)) {
              const page = consumeBucketCursorPage(rawCursorStr);
              if (!page.ok) {
                const errMsg = page.error ?? "[pi-nav:domain] cursor is unknown, expired, or evicted; restart the search";
                return {
                  ...resultText(errMsg, harnessEnvelope({ status: "error", summary: errMsg, next_actions: ["Restart grep without cursor."], artifacts: [] })),
                  structuredContent: structuredGrepError("matches", errMsg),
                };
              }
              const parsedMatches = extractGrepMatches(page.text);
              const bucketGroupsMap = new Map<string, { path: string; matchCount: number; matches: Array<{ line: number; text: string }> }>();
              for (const m of parsedMatches) {
                if (!m.path) continue;
                let g = bucketGroupsMap.get(m.path);
                if (!g) {
                  g = { path: m.path, matchCount: 0, matches: [] };
                  bucketGroupsMap.set(m.path, g);
                }
                g.matches.push({ line: m.line, text: m.text });
                g.matchCount = g.matches.length;
              }
              for (const p of page.returnedPaths) {
                if (p && !bucketGroupsMap.has(p)) {
                  bucketGroupsMap.set(p, { path: p, matchCount: 0, matches: [] });
                }
              }
              const structured = structuredGrepMatches({
                status: "success",
                complete: page.complete,
                text: page.text,
                nativeData: {
                  query: page.query,
                  ...(page.nextCursor ? { cursor: page.nextCursor } : {}),
                  groups: [...bucketGroupsMap.values()],
                  matches: parsedMatches,
                },
                nativeTotal: page.totalMatches,
                effectiveSyntax: "literal",
              });
              const reply = {
                content: [{ type: "text" as const, text: page.text }],
                details: {
                  status: "success",
                  envelope: harnessEnvelope({
                    status: "success",
                    summary: page.complete ? "Expanded final collapsed grep page." : "Expanded collapsed grep page.",
                    next_actions: page.nextCursor ? [`Continue with grep({ cursor: ${JSON.stringify(page.nextCursor)} })`] : [],
                    artifacts: [],
                  }),
                },
                structuredContent: structured,
              };
              recordLastStructuredResult("grep", rawParams, reply.structuredContent, params);
              return reply;
            }
            const selected = await normalizeGrepContinuation(params, effectiveCwd, normalizations, async request => {
              cursorMetadataInspected = true;
              return callWithinDeadline(request);
            }, signal);
            params = selected.params;
            continuation = selected.kind === "continue";
            route = continuation ? "continuation" : "ranked";
          }
          const normalizedRequest = continuation ? { params, targetFile: undefined, focus: undefined } : await normalizeGrepRequest(params, effectiveCwd, normalizations, splitRefsMode);
          params = normalizedRequest.params;
          const paths = params.paths;
          validatePaths(paths);
          const resolvedPaths = resolveGrepPaths(paths, effectiveCwd);
          // Root follows the selected location, including out-of-project paths;
          // selectors resolve against effective cwd, not the detected project root.
          const firstPath = Array.isArray(resolvedPaths) ? resolvedPaths[0] : resolvedPaths;
          const rootSeed = firstPath ?? normalizedRequest.targetFile ?? effectiveCwd;
          const detectedRoot = detectProjectRoot(rootSeed).root;
          const rootSeedDir = (() => {
            try {
              if (existsSync(rootSeed) && statSync(rootSeed).isFile()) return dirname(rootSeed);
            } catch {}
            return rootSeed;
          })();
          root = isUnsafePreparationRoot(detectedRoot) && !isUnsafePreparationRoot(rootSeedDir)
            ? rootSeedDir
            : detectedRoot;
          const canonicalRoot = canonicalProjectPath(root);
          const canonicalEffectiveCwd = canonicalProjectPath(effectiveCwd);
          const effectiveResolvedPaths = resolvedPaths !== undefined
            ? resolvedPaths
            : (hasExplicitCwd && !normalizedRequest.targetFile && canonicalEffectiveCwd !== canonicalRoot
                ? canonicalEffectiveCwd
                : undefined);
          const rawPathList = Array.isArray(paths) ? paths : typeof paths === "string" ? [paths] : [];
          const resolvedPathList = Array.isArray(resolvedPaths) ? resolvedPaths : resolvedPaths ? [resolvedPaths] : [];
          explicitWebCacheTarget = rawPathList.some(p => isWebCacheDocPath(String(p)))
            || resolvedPathList.some(p => {
              const canonicalTarget = canonicalProjectPath(p);
              const rel = relative(canonicalRoot, canonicalTarget).replace(/\\/g, "/");
              return isWebCacheDocPath(rel) || isWebCacheDocPath(canonicalTarget) || isWebCacheDocPath(p);
            });
          if (!continuation && !firstPath && !normalizedRequest.targetFile && isUnsafePreparationRoot(effectiveCwd)) {
            const msg = `Refused unbounded grep scan on broad system/home directory (${effectiveCwd}). Pass explicit paths or run inside a project directory.`;
            return { ...resultText(msg, harnessEnvelope({ status: "error", summary: msg, next_actions: ["Pass paths:'<subdir>' or paths:['<file>']."], artifacts: [] })), structuredContent: structuredGrepError("ranked", msg) };
          }
          if (params.expand !== undefined && typeof params.expand !== "boolean") {
            throw new ToolCallValidationError("grep expand must be a boolean.", { received: params.expand });
          }
          requestedExpand = typeof params.expand === "boolean" ? params.expand : undefined;
          const clampedContextLines = typeof params.contextLines === "number" && Number.isFinite(params.contextLines)
            ? Math.max(0, Math.min(10, Math.trunc(params.contextLines)))
            : params.contextLines;
          const contextLines = clampedContextLines === undefined ? undefined : normalizedInteger(clampedContextLines, "grep contextLines", 0, 0, 10, normalizations);
          if (continuation) {
            const cursor = String(params.cursor ?? "").trim();
            if (!cursor) throw new ToolCallValidationError("grep cursor must not be empty.", { received: params.cursor });
            nativeArgs = compact({ cursor, contextLines });
            route = "continuation";
          } else if (rawAstPattern) {
            // Stage 2A: 17-language native Tree-sitter structural AST pattern search (`grep({ ast })`)
            const astLimit = typeof params.maxEntries === "number" && Number.isFinite(params.maxEntries)
              ? Math.max(1, Math.min(1_000, Math.trunc(params.maxEntries)))
              : (inCodemode ? 500 : 120);
            const astRes = await astGrepWithPiNav({
              root: canonicalRoot,
              pattern: rawAstPattern,
              paths: effectiveResolvedPaths,
              glob: params.glob,
              limit: astLimit,
              signal,
              callNative: callWithinDeadline,
            });
            const matchesList = Array.isArray(astRes?.matches) ? astRes.matches : [];
            const hashByFile = new Map<string, { hash: string; fileLines: number; canonicalPath: string }>();
            const linesByFile = new Map<string, number[]>();
            for (const m of matchesList) {
              const arr = linesByFile.get(m.file) ?? [];
              for (let ln = m.startLine; ln <= m.endLine; ln++) arr.push(ln);
              linesByFile.set(m.file, arr);
            }
            for (const [relFile, matchedLines] of linesByFile.entries()) {
              try {
                const absFile = isAbsolute(relFile) ? relFile : resolve(canonicalRoot, relFile);
                const canonFile = await realpath(absFile).catch(() => absFile);
                const rawText = readFileSync(canonFile, "utf8");
                const normalized = normalizeToLF(stripBom(rawText).text);
                const fileLines = splitLogicalLines(normalized).lines.length;
                const hash = computeTag(normalized);
                snapshots.record(canonFile, normalized, matchedLines);
                hashByFile.set(relFile, { hash, fileLines, canonicalPath: canonFile });
              } catch {}
            }
            const groupsMap = new Map<string, { path: string; hash?: string; fileLines?: number; matches: Array<{ line: number; text: string }> }>();
            const structuredMatches = matchesList.map(m => {
              const meta = hashByFile.get(m.file);
              const dispPath = (() => {
                try {
                  const abs = isAbsolute(m.file) ? m.file : resolve(canonicalRoot, m.file);
                  const rel = relative(effectiveCwd, abs).replace(/\\/g, "/");
                  return rel && !rel.startsWith("..") ? rel : m.file;
                } catch {
                  return m.file;
                }
              })();
              let grp = groupsMap.get(dispPath);
              if (!grp) {
                grp = {
                  path: dispPath,
                  ...(meta?.hash ? { hash: meta.hash } : {}),
                  ...(meta?.fileLines ? { fileLines: meta.fileLines } : {}),
                  matches: [],
                };
                groupsMap.set(dispPath, grp);
              }
              const firstLinePreview = m.text.split("\n")[0]!.trim();
              grp.matches.push({ line: m.startLine, text: firstLinePreview });
              return {
                path: dispPath,
                line: m.startLine,
                startLine: m.startLine,
                endLine: m.endLine,
                startByte: m.startByte,
                endByte: m.endByte,
                ...(meta?.hash ? { hash: meta.hash } : {}),
                kind: m.kind,
                text: m.text,
                captures: m.captures ?? {},
              };
            });
            const complete = Boolean(astRes?.complete ?? !astRes?.truncated);
            const totalMatches = Number(astRes?.totalMatches ?? structuredMatches.length);
            const badge = complete ? "[EXHAUSTIVE]" : `[TRUNCATED · ${structuredMatches.length}/${totalMatches}]`;
            const textLines: string[] = [
              `# AST Search: ${JSON.stringify(rawAstPattern)} · ${badge} · ${totalMatches} match${totalMatches === 1 ? "" : "es"} across ${groupsMap.size} file${groupsMap.size === 1 ? "" : "s"} (${astRes?.filesScanned ?? 0} scanned)`,
            ];
            if (structuredMatches.length === 0) {
              textLines.push("No structural AST matches found.");
            } else {
              const byFile = new Map<string, typeof structuredMatches>();
              for (const sm of structuredMatches) {
                const list = byFile.get(sm.path) ?? [];
                list.push(sm);
                byFile.set(sm.path, list);
              }
              for (const [dispPath, fileHits] of byFile.entries()) {
                const hashTag = fileHits[0]?.hash ? `#${fileHits[0].hash}` : "";
                textLines.push("", `### [${dispPath}${hashTag}] (${fileHits.length} match${fileHits.length === 1 ? "" : "es"})`);
                for (const hit of fileHits.slice(0, 25)) {
                  const rangeTag = hit.endLine > hit.startLine ? `L${hit.startLine}..${hit.endLine}` : `L${hit.startLine}`;
                  const snippet = hit.text.replace(/\s+/g, " ").trim().slice(0, 140);
                  const capEntries = Object.entries(hit.captures ?? {})
                    .map(([k, v]: [string, any]) => `${v?.isMulti ? "$$$" : "$"}${k}=${JSON.stringify(String(v?.text ?? "").slice(0, 48))}`);
                  const capSuffix = capEntries.length > 0 ? `  [${capEntries.join(", ")}]` : "";
                  textLines.push(`  ${rangeTag}: ${snippet}${capSuffix}`);
                }
                if (fileHits.length > 25) {
                  textLines.push(`  … (+${fileHits.length - 25} more matches in ${dispPath})`);
                }
              }
            }
            const renderedText = textLines.join("\n");
            const structuredContent = {
              ok: true,
              status: "success" as const,
              mode: "ast" as const,
              syntax: "ast",
              effectiveSyntax: "ast",
              complete,
              text: renderedText,
              matches: structuredMatches,
              totalMatches,
              groups: [...groupsMap.values()],
            };
            const reply = {
              content: [{ type: "text" as const, text: renderedText }],
              details: {
                status: "success",
                mode: "ast",
                envelope: harnessEnvelope({
                  status: "success",
                  summary: `AST search matched ${totalMatches} site(s) across ${groupsMap.size} file(s).`,
                  next_actions: [],
                  artifacts: [],
                }),
              },
              structuredContent,
            };
            recordLastStructuredResult("grep", rawParams, structuredContent, params);
            return reply;
          } else {
            const pattern = String(params.pattern ?? "");
            if (!pattern) throw new ToolCallValidationError("grep pattern is required and must not be empty.", { received: params.pattern });
            authoredPattern = pattern;
            const syntax = normalizedEnum(params.syntax ?? "auto", "grep syntax", [...SYNTAXES], normalizations);
            resolvedSyntax = syntax;
            const isDirectQuestion = !explicitOutputParam
              && syntax === "auto"
              && !params.target
              && !params.focus
              && isClearQuestionQuery(pattern);
            if (isDirectQuestion) autoRankedQuestion = true;
            const defaultOutput = splitRefsMode && !params.target && !params.focus && params.syntax !== "symbol" && !isDirectQuestion ? "matches" : "ranked";
            const resolvedOutputInput = isDirectQuestion ? "ranked" : (params.output ?? defaultOutput);
            const output = normalizedEnum(resolvedOutputInput, "grep output", [...OUTPUTS], normalizations);
            const caseMode = normalizedEnum(params.case ?? "smart", "grep case", [...CASES], normalizations);
            const visibility = normalizedEnum(params.visibility ?? "project", "grep visibility", [...VISIBILITIES], normalizations);
            if (output === "matches" && syntax === "symbol") throw new ToolCallValidationError("grep syntax:'symbol' is valid only with output:'ranked'.", { guidance: ["Use syntax:'literal' or 'regex' for deterministic matches output."] });
            if (output === "ranked" && contextLines !== undefined) throw new ToolCallValidationError("grep contextLines is valid only with output:'matches'.", { guidance: ["Remove contextLines or switch explicitly to output:'matches'."] });
            const focus = normalizedRequest.focus;
            if (focus && ["literal", "regex"].includes(syntax)) throw new ToolCallValidationError("grep focus selects a symbol or behavior target; it cannot override explicit literal or regex matching.");
            if (output === "matches") {
              nativeArgs = compact({ pattern, paths: effectiveResolvedPaths, syntax, output, case: caseMode, glob: params.glob, visibility, contextLines });
            } else {
              const rankedPath = rankedScope(effectiveResolvedPaths);
              const subject = (normalizedRequest as { fileSubject?: { path: string; question?: string; syntax: "auto" | "symbol" } }).fileSubject;
              if (subject) {
                const fileScope = rankedPath ?? subject.path;
                nativeArgs = compact({ query: pattern, kind: "file", scope: fileScope, glob: params.glob, case: caseMode, visibility, expand: 2, focus, fileSubject: compact({ path: subject.path, question: subject.question, syntax: subject.syntax }) });
              } else {
                const nativeRankedQuery = syntax === "auto" && isNaturalLanguageFallbackQuery(pattern)
                  ? pattern.replace(/[.]+/g, " ").replace(/\s+/g, " ").trim()
                  : pattern;
                nativeArgs = compact({ query: nativeRankedQuery, kind: syntax === "literal" ? "content" : syntax, scope: rankedPath, glob: params.glob, case: caseMode, visibility, expand: 2, focus });
              }
            }
            route = output;
          }
        } catch (error) {
          if (continuation && !(error instanceof ToolCallValidationError)) throw error;
          const errorMode: "matches" | "ranked" = params?.output === "matches" ? "matches" : "ranked";
          if (cursorMetadataInspected && error instanceof ToolCallValidationError) {
            const invalid = boundedInvalidToolCallResult("grep", new ToolCallValidationError(error.message, {
              guidance: ["Continue with cursor alone, or send the complete intended request separately without cursor."],
            }), "metadata-only");
            return { ...invalid, structuredContent: structuredGrepError(errorMode, validationIssue(invalid)) };
          }
          const specific = error instanceof ToolCallValidationError && error.details.guidance.length > 0;
          const invalid = boundedInvalidToolCallResult("grep", asToolCallValidationError(error, {
            ...(!specific ? {
              accepted: ["known code: {target:'src/a.ts:Name'}", "discovery: {pattern:'original question'}", "focused: {pattern:'original question', target:'src/a.ts:Name', focus:['callers','documentation']}", "audit: {pattern:'text', paths:['src/a.ts','src/b.ts'], output:'matches'}", "continuation: {cursor:'grep-…'}"],
              guidance: ["Use output:'matches' for multiple targets; ranked accepts one path.", "Use glob for wildcard filtering and keep visibility:'project' unless ignored content is the claim."],
            } : {}),
            received: params,
          }));
          return { ...invalid, structuredContent: structuredGrepError(errorMode, validationIssue(invalid)) };
        }

        const useWideCompactPool = route === "ranked"
          && !continuation
          && !nativeArgs.focus
          && requestedExpand !== true
          && !options.callNative
          && !["literal", "regex"].includes(resolvedSyntax)
          && isNaturalLanguageFallbackQuery(authoredPattern);
        if (route === "ranked" && !["literal", "regex"].includes(resolvedSyntax) && !useWideCompactPool
          || continuation && String(nativeArgs.cursor).startsWith("grep-ranked-")) {
          nativeArgs = { ...nativeArgs, retainRankedRender: true, rankedRenderAllowance: clampRankedRenderAllowance(maxTokens) };
        } else if (route === "matches" || continuation && String(nativeArgs.cursor).startsWith("grep-")) {
          nativeArgs = { ...nativeArgs, retainMatchesRender: true };
        }
        let output: NativeOutput;
        let liveAstFallbackNotice = "";
        const fallbackSymbol = route === "ranked" && !continuation
          ? extractFallbackSymbolName(nativeArgs, authoredPattern)
          : undefined;
        const runIdentifierMatchesFallback = async (symbolName: string): Promise<NativeOutput> => {
          const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const fallbackPaths = typeof nativeArgs.scope === "string" ? nativeArgs.scope : root;
          const fallbackArgs = compact({
            pattern: `\\b${escaped}\\b`,
            paths: fallbackPaths,
            syntax: "regex",
            output: "matches",
            case: "sensitive",
            glob: nativeArgs.glob,
            visibility: nativeArgs.visibility,
            retainMatchesRender: true,
          });
          route = "matches";
          resolvedSyntax = "regex";
          authoredPattern = fallbackArgs.pattern as string;
          nativeArgs = fallbackArgs;
          liveAstFallbackNotice = `Note: unindexed live AST caller walk exceeded budget; showing fast identifier matches for \`${symbolName}\` with enclosing AST scopes.`;
          return callWithinDeadline({
            root,
            operation: "pi_nav_search",
            args: nativeArgs,
            timeoutMs: Math.min(10_000, remainingBudget()),
            signal,
          });
        };
        const runIndexedRankedFallback = async (
          queryText: string,
          overrideArgs?: Record<string, unknown>,
        ): Promise<NativeOutput | undefined> => {
          const effectiveArgs = overrideArgs ?? nativeArgs;
          const STOP = new Set([
            "how", "does", "what", "where", "when", "why", "which", "who", "the", "and", "for", "with",
            "from", "that", "this", "into", "are", "is", "in", "on", "of", "to", "a", "an", "by", "or",
            "as", "at", "be", "it", "not", "but", "can", "if", "do", "work", "works", "used", "use",
            "using", "code", "file", "files", "function", "method", "class", "handle", "handles",
          ]);
          const splitIdent = (raw: string): string[] => raw
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
            .replace(/[^A-Za-z0-9]+/g, " ")
            .toLowerCase()
            .split(/\s+/)
            .filter(t => t.length >= 2 && !STOP.has(t));
          const rawWords = queryText.match(/[A-Za-z0-9_.-]+/g) ?? [];
          const termSet = new Set<string>();
          const exactIdentifiers = new Set<string>();
          for (const w of rawWords) {
            const low = w.toLowerCase();
            if (w.length >= 4 && /[A-Z_]/.test(w)) exactIdentifiers.add(low);
            for (const tok of splitIdent(w)) termSet.add(tok);
          }
          const terms = [...termSet];
          if (terms.length === 0) return undefined;
          const wantsTestsOrScripts = terms.some(t => ["test", "tests", "spec", "benchmark", "script", "scripts", "eval"].includes(t));
          const lowPriDirs = new Set([...LOW_PRIORITY_DIRS, "eval", "evals", "fixtures"]);

          let canonicalRoot = root;
          try { canonicalRoot = await realpath(detectProjectRoot(root).root); } catch {}

          const collectScopeEntries = (source: Record<string, unknown>): string[] => {
            if (typeof source.scope === "string" && source.scope.trim()) return [source.scope.trim()];
            if (typeof source.paths === "string" && source.paths.trim()) return [source.paths.trim()];
            if (Array.isArray(source.paths)) {
              return source.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map(p => p.trim());
            }
            return [];
          };
          const rawScopeList = collectScopeEntries(effectiveArgs).length > 0
            ? collectScopeEntries(effectiveArgs)
            : collectScopeEntries(nativeArgs);
          const hasExplicitScope = rawScopeList.length > 0;
          let coversWholeRepo = false;
          const scopePrefixes: string[] = [];
          for (const rawTarget of rawScopeList) {
            let resolvedTarget = resolve(root, rawTarget);
            try { resolvedTarget = await realpath(resolvedTarget); } catch {}
            const relScope = relative(canonicalRoot, resolvedTarget).replace(/\\/g, "/").replace(/\/+$/, "");
            if (relScope === "" || relScope === ".") {
              coversWholeRepo = true;
            } else if (!relScope.startsWith("..") && !isAbsolute(relScope)) {
              scopePrefixes.push(relScope);
            }
          }
          const matchesScope = (fp: string): boolean => {
            if (!hasExplicitScope || coversWholeRepo) return true;
            const norm = fp.replace(/\\/g, "/").replace(/^\.\//, "");
            return scopePrefixes.some(prefix => norm === prefix || norm.startsWith(`${prefix}/`));
          };
          const effectiveGlob = effectiveArgs.glob ?? nativeArgs.glob ?? params.glob;
          const globFilter = compileGrepGlobFilter(effectiveGlob);

          type ScoredHit = {
            filePath: string;
            kind: string;
            name: string;
            signature: string;
            startLine: number;
            endLine: number;
            score: number;
          };
          const scored: ScoredHit[] = [];
          let usedGraphSqlite = false;

          if (!hasExplicitScope || coversWholeRepo || scopePrefixes.length > 0) {
            try {
              const nativeRanked = await graphQueryWithPiNav<{
                items?: Array<{
                  filePath?: string;
                  kind?: string;
                  name?: string;
                  signature?: string;
                  startLine?: number;
                  endLine?: number;
                  score?: number;
                }>;
              }>({
                root: canonicalRoot,
                op: "ranked_nodes",
                limit: 120,
                extraArgs: {
                  scopePrefixes: (!hasExplicitScope || coversWholeRepo) ? [] : scopePrefixes,
                  terms,
                  exactIdentifiers: [...exactIdentifiers],
                  wantsTestsOrScripts,
                },
                timeoutMs: 1_200,
                signal,
              });
              if (nativeRanked?.ready && Array.isArray(nativeRanked.items)) {
                usedGraphSqlite = true;
                for (const row of nativeRanked.items) {
                  const fp = String(row.filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
                  const name = String(row.name ?? "");
                  if (!fp || !name) continue;
                  if (!matchesScope(fp)) continue;
                  if (globFilter && !globFilter(fp)) continue;
                  scored.push({
                    filePath: fp,
                    kind: String(row.kind ?? "symbol"),
                    name,
                    signature: String(row.signature ?? ""),
                    startLine: Math.max(1, Number(row.startLine ?? 1)),
                    endLine: Math.max(1, Number(row.endLine ?? row.startLine ?? 1)),
                    score: Number(row.score ?? 0),
                  });
                }
              } else {
                scheduleBackgroundGraphWarmup(canonicalRoot);
              }
            } catch {
              // Fall through to definitions-first matches fallback below.
            }
          } else {
            scheduleBackgroundGraphWarmup(canonicalRoot);
          }

          scored.sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath) || a.startLine - b.startLine);
          const topHits: ScoredHit[] = [];
          const perFile = new Map<string, number>();
          const seenSpan = new Set<string>();
          for (const item of scored) {
            const n = perFile.get(item.filePath) ?? 0;
            if (n >= 2) continue;
            const key = `${item.filePath}:${item.startLine}:${item.name}`;
            if (seenSpan.has(key)) continue;
            seenSpan.add(key);
            perFile.set(item.filePath, n + 1);
            topHits.push(item);
            if (topHits.length >= 8) break;
          }

          // If graph.sqlite was cold, yielded <3 hits, or missed an explicit exact identifier (e.g. unindexed large file), blend fast definitions-first matches!
          const missedExactIdents = [...exactIdentifiers].filter(
            id => !topHits.some(h => h.name.toLowerCase() === id),
          );
          if (topHits.length < 3 || missedExactIdents.length > 0) {
            const probeTerms = missedExactIdents.length > 0 && topHits.length >= 3
              ? missedExactIdents.slice(0, 3)
              : [...exactIdentifiers, ...terms.sort((a, b) => b.length - a.length)].slice(0, 3);
            if (probeTerms.length > 0) {
              try {
                const escapedPat = probeTerms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
                const fallbackProbePaths = rawScopeList.length === 1
                  ? rawScopeList[0]
                  : rawScopeList.length > 1
                    ? rawScopeList
                    : root;
                const mOut = await callWithinDeadline({
                  root,
                  operation: "pi_nav_search",
                  args: compact({
                    pattern: escapedPat,
                    paths: fallbackProbePaths,
                    syntax: "regex",
                    output: "matches",
                    case: "insensitive",
                    glob: effectiveGlob,
                    visibility: effectiveArgs.visibility ?? nativeArgs.visibility,
                  }),
                  timeoutMs: Math.min(1_200, remainingBudget()),
                  signal,
                });
                const rawGroups = Array.isArray(mOut?.structured?.data?.groups) ? (mOut.structured.data.groups as any[]) : [];
                const rows = Array.isArray(mOut?.structured?.data?.matches)
                  ? (mOut.structured.data.matches as any[])
                  : rawGroups.flatMap(g => (Array.isArray(g?.matches) ? g.matches.map((m: any) => ({ ...m, path: m?.path ?? g?.path })) : []));
                const defRe = /^\s*(?:export\s+)?(?:async\s+)?(?:function\*?|class|interface|type|const|fn|def|func|struct|trait)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
                const exactBoostHits: ScoredHit[] = [];
                for (const m of rows) {
                  const fp = String(m?.path ?? "");
                  const ln = Number(m?.line ?? 0);
                  const txt = String(m?.text ?? "").trim();
                  if (!fp || ln < 1) continue;
                  const dm = defRe.exec(txt);
                  const isExactIdentDef = Boolean(dm?.[1] && exactIdentifiers.has(dm[1].toLowerCase()));
                  if (!dm?.[1] && !isExactIdentDef && topHits.length >= 5) continue;
                  const name = dm?.[1] ?? String(m?.symbol ?? probeTerms[0]);
                  const relFp = (isAbsolute(fp) ? relative(canonicalRoot, fp) : fp).replace(/\\/g, "/").replace(/^\.\//, "");
                  if (!matchesScope(relFp)) continue;
                  if (globFilter && !globFilter(relFp)) continue;
                  if ((perFile.get(relFp) ?? 0) >= 2) continue;
                  perFile.set(relFp, (perFile.get(relFp) ?? 0) + 1);
                  const hitItem: ScoredHit = {
                    filePath: relFp,
                    kind: dm ? "declaration" : "match",
                    name,
                    signature: txt.slice(0, 120),
                    startLine: ln,
                    endLine: ln,
                    score: isExactIdentDef ? 60 : (dm ? 12 : 6),
                  };
                  if (isExactIdentDef) {
                    exactBoostHits.push(hitItem);
                  } else if (topHits.length < 8) {
                    topHits.push(hitItem);
                  }
                  if (topHits.length + exactBoostHits.length >= 10) break;
                }
                if (exactBoostHits.length > 0) {
                  topHits.unshift(...exactBoostHits);
                  if (topHits.length > 8) topHits.length = 8;
                }
              } catch {}
            }
          }

          if (topHits.length === 0) {
            if ((hasExplicitScope || Boolean(globFilter)) && usedGraphSqlite) {
              return {
                text: `# Ranked Search: ${JSON.stringify(queryText)} · [SELECTED · indexed graph.sqlite BM25F]\nNo matching symbols within requested scope/glob.`,
                sourceRoot: canonicalRoot,
                sourceSnapshots: [],
                structured: {
                  schemaVersion: 1,
                  operation: "pi_nav_search",
                  data: {
                    mode: "ranked",
                    kind: "auto",
                    query: queryText,
                    matches: [],
                    sourceRows: [],
                  },
                  completeness: {
                    complete: false,
                    returned: 0,
                    total: 0,
                    reason: "indexed_fallback",
                  },
                  diagnostics: ["Unindexed live AST walk bypassed via indexed graph.sqlite BM25F fallback (0 matches inside requested scope/glob)."],
                },
              };
            }
            return undefined;
          }
          const snapshotsByCanon = new Map<string, NativeSourceSnapshot>();
          const sourceRows: Array<{ path: string; line: number; text: string; visibility: string; transformation: string }> = [];
          const matchesData: Array<Record<string, unknown>> = [];
          const renderedBlocks: string[] = [
            `# Ranked Search: ${JSON.stringify(queryText)} · [SELECTED · ${usedGraphSqlite ? "indexed graph.sqlite BM25F" : "fast definitions-first fallback"}]`,
          ];

          for (const hit of topHits) {
            const abs = resolve(canonicalRoot, hit.filePath);
            let canon: string;
            try {
              canon = await realpath(abs);
              const relCheck = relative(canonicalRoot, canon);
              if (relCheck.startsWith("..") || isAbsolute(relCheck)) continue;
              const st = statSync(canon);
              if (!st.isFile() || st.size > MAX_SOURCE_PROOF_FILE_BYTES) continue;
            } catch {
              continue;
            }
            let snap = snapshotsByCanon.get(canon);
            if (!snap) {
              try {
                const raw = readFileSync(canon, "utf8");
                const stripped = stripBom(raw);
                const lineEnding: "lf" | "crlf" = /\r\n/.test(stripped.text) ? "crlf" : "lf";
                const norm = normalizeToLF(stripped.text);
                snap = {
                  canonicalPath: canon,
                  text: norm,
                  rawDigest: createHash("sha256").update(raw, "utf8").digest("hex").toUpperCase(),
                  lineEnding,
                  bom: stripped.bom,
                };
                snapshotsByCanon.set(canon, snap);
              } catch {
                continue;
              }
            }
            const fileLines = splitLogicalLines(snap.text).lines;
            const tag = computeTag(snap.text);
            const sLine = Math.max(1, Math.min(fileLines.length, hit.startLine));
            const eLine = Math.max(sLine, Math.min(fileLines.length, Math.min(hit.endLine, sLine + 3)));
            renderedBlocks.push(`\n### [${hit.filePath}#${tag}] ${hit.kind} ${hit.name} (${hit.filePath}:${hit.startLine}..${hit.endLine})`);
            for (let ln = sLine; ln <= eLine; ln++) {
              const lineText = fileLines[ln - 1] ?? "";
              renderedBlocks.push(`${ln}: ${lineText}`);
              sourceRows.push({
                path: canon,
                line: ln,
                text: lineText,
                visibility: "visible_complete",
                transformation: "verbatim",
              });
            }
            matchesData.push({
              path: hit.filePath,
              line: hit.startLine,
              endLine: hit.endLine,
              symbol: hit.name,
              kind: hit.kind,
              score: Math.round(hit.score * 100) / 100,
              text: hit.signature.slice(0, 140),
            });
          }

          if (matchesData.length === 0) return undefined;
          return {
            text: renderedBlocks.join("\n"),
            sourceRoot: canonicalRoot,
            sourceSnapshots: [...snapshotsByCanon.values()],
            structured: {
              schemaVersion: 1,
              operation: "pi_nav_search",
              data: {
                mode: "ranked",
                kind: "auto",
                query: queryText,
                matches: matchesData,
                sourceRows,
              },
              completeness: {
                complete: false,
                returned: matchesData.length,
                total: Math.max(matchesData.length, scored.length),
                reason: "indexed_fallback",
              },
              diagnostics: [
                usedGraphSqlite
                  ? "Unindexed live AST walk bypassed via indexed graph.sqlite BM25F fallback."
                  : "Unindexed live AST walk bypassed via fast definitions-first fallback (background graph warmup scheduled).",
              ],
            },
          };
        };
        try {
          output = await callWithinDeadline({
            root,
            operation: "pi_nav_search",
            args: nativeArgs,
            timeoutMs: 25_000,
            signal,
          });
          // When syntax:"auto" ran as regex with 0 matches and pi-nav ALREADY proved literalHintCount > 0 (e.g. "res.content[0]"),
          // return the literal matches directly in this same call instead of throwing them away!
          if (
            route === "matches"
            && !continuation
            && !explicitLiteralOrRegexParam
            && Number(output.structured.completeness?.returned ?? 0) === 0
            && Number(output.structured.data?.literalHintCount ?? 0) > 0
          ) {
            const autoLitArgs = { ...nativeArgs, syntax: "literal" };
            try {
              const litOut = await callWithinDeadline({
                root,
                operation: "pi_nav_search",
                args: autoLitArgs,
                timeoutMs: Math.min(12_000, remainingBudget()),
                signal,
              });
              if (litOut && Number(litOut.structured.completeness?.returned ?? 0) > 0) {
                output = {
                  ...litOut,
                  text: litOut.text.replace(/^Resolved:\s*literal\b/m, "Resolved: auto→literal (0 regex matches)"),
                };
                nativeArgs = autoLitArgs;
                resolvedSyntax = "literal";
              }
            } catch {}
          }
          if (
            route === "matches"
            && !continuation
            && explicitWebCacheTarget
            && !explicitVisibilityParam
            && Number(output.structured.completeness?.returned ?? 0) === 0
          ) {
            // Rust `pi-nav` natively enforces `.pi-navigation.json` `scope.exclude`
            // under `visibility: "all"`, so retry directly on the explicit `.cache/web`
            // targets when `.cache/` is suppressed by global ignore or `.git/info/exclude`.
            const webFallbackArgs = {
              ...nativeArgs,
              visibility: "all",
            };
            try {
              const webOut = await callWithinDeadline({
                root,
                operation: "pi_nav_search",
                args: webFallbackArgs,
                timeoutMs: Math.min(12_000, remainingBudget()),
                signal,
              });
              output = webOut;
              nativeArgs = webFallbackArgs;
            } catch {
              // Fail open to original project-scoped output if fallback fails.
            }
          }
          // Wave 8 Pre-Truncation Collection: when matches paginated early due to alphabetical order
          // or giant locale/test files, drain up to 10 pages (<350ms, <=160 files) from the already-spooled
          // native dataset BEFORE role-bucketing so definitions & core callers never get stranded behind page 1!
          if (
            route === "matches"
            && !continuation
            && !options.callNative
            && requestedExpand !== true
            && nativeArgs.contextLines === undefined
            && typeof output.structured.data?.cursor === "string"
            && output.structured.data.cursor.length > 0
            && !(await hasExplicitFileTargetsOnly(nativeArgs.paths))
          ) {
            const drainStart = performance.now();
            const MAX_DRAIN_PAGES = 10;
            const MAX_DRAIN_MS = 350;
            const MAX_DRAIN_FILES = 160;
            const MAX_DRAIN_BYTES = 320_000;
            const splitPage = (txt: string) => {
              const rows = txt.split("\n");
              const firstSec = rows.findIndex(r => r.startsWith("### "));
              if (firstSec < 0) return { preamble: rows, body: [] as string[], footer: [] as string[] };
              let footerIdx = rows.length;
              for (let i = firstSec + 1; i < rows.length; i++) {
                if (MATCHES_FOOTER_START_RE.test(rows[i]!)) { footerIdx = i; break; }
              }
              return {
                preamble: rows.slice(0, firstSec),
                body: rows.slice(firstSec, footerIdx),
                footer: rows.slice(footerIdx),
              };
            };
            const firstParts = splitPage(output.text);
            const mergedBodyParts: string[] = [firstParts.body.join("\n").trimEnd()];
            let finalFooter = firstParts.footer;
            const mergedGroups = [...nativeRecords(output.structured.data.groups)];
            const mergedMatches = [...nativeRecords(output.structured.data.matches)];
            const mergedSourceRows = [...nativeRecords(output.structured.data.sourceRows)];
            const snapByCanon = new Map<string, NativeSourceSnapshot>();
            for (const snap of output.sourceSnapshots ?? []) snapByCanon.set(snap.canonicalPath, snap);
            const seenFiles = new Set<string>(mergedGroups.map(g => String(g.path ?? "")).filter(Boolean));
            let mergedReturned = Number(output.structured.completeness?.returned ?? 0);
            let nextCursor: string | undefined = String(output.structured.data.cursor);
            let mergedBytes = Buffer.byteLength(output.text, "utf8");
            let drainedAny = false;

            for (let pageIdx = 0; pageIdx < MAX_DRAIN_PAGES && nextCursor; pageIdx++) {
              if (performance.now() - drainStart > MAX_DRAIN_MS) break;
              if (seenFiles.size >= MAX_DRAIN_FILES || mergedBytes >= MAX_DRAIN_BYTES) break;
              try {
                const nextOut = await callWithinDeadline({
                  root: output.sourceRoot ?? root,
                  operation: "pi_nav_search",
                  args: { cursor: nextCursor },
                  timeoutMs: Math.min(200, remainingBudget()),
                  signal,
                });
                const parts = splitPage(nextOut.text);
                const bodyText = parts.body.join("\n").trim();
                if (bodyText) {
                  mergedBodyParts.push(bodyText);
                  mergedBytes += Buffer.byteLength(bodyText, "utf8");
                }
                finalFooter = parts.footer;
                for (const g of nativeRecords(nextOut.structured.data.groups)) {
                  mergedGroups.push(g);
                  if (typeof g.path === "string" && g.path) seenFiles.add(g.path);
                }
                for (const m of nativeRecords(nextOut.structured.data.matches)) mergedMatches.push(m);
                for (const r of nativeRecords(nextOut.structured.data.sourceRows)) mergedSourceRows.push(r);
                for (const snap of nextOut.sourceSnapshots ?? []) {
                  if (!snapByCanon.has(snap.canonicalPath)) snapByCanon.set(snap.canonicalPath, snap);
                }
                mergedReturned += Number(nextOut.structured.completeness?.returned ?? 0);
                const nc = nextOut.structured.data?.cursor;
                nextCursor = typeof nc === "string" && nc.length > 0 ? nc : undefined;
                drainedAny = true;
              } catch {
                break;
              }
            }

            if (drainedAny) {
              const nextCoverage = output.structured.data?.coverage && typeof output.structured.data.coverage === "object"
                ? { ...(output.structured.data.coverage as Record<string, unknown>), more: Boolean(nextCursor) }
                : undefined;
              const mergedData: Record<string, unknown> = {
                ...output.structured.data,
                groups: mergedGroups,
                matches: mergedMatches,
                sourceRows: mergedSourceRows,
                ...(nextCoverage ? { coverage: nextCoverage } : {}),
              };
              if (nextCursor) mergedData.cursor = nextCursor;
              else delete mergedData.cursor;
              output = {
                ...output,
                matchesRenderCursor: undefined,
                text: [
                  firstParts.preamble.join("\n").trimEnd(),
                  ...mergedBodyParts.filter(Boolean),
                  finalFooter.join("\n").trimStart(),
                ].filter(Boolean).join("\n\n"),
                sourceSnapshots: [...snapByCanon.values()],
                structured: {
                  ...output.structured,
                  data: mergedData,
                  completeness: {
                    ...output.structured.completeness,
                    returned: mergedReturned,
                    complete: !nextCursor && (output.structured.completeness?.complete !== false || nextCoverage?.complete !== false),
                  },
                },
              };
            }
          }
          if (
            fallbackSymbol
            && Number(output.structured.completeness?.returned ?? 0) === 0
            && output.structured.completeness?.complete === false
            && String(output.structured.completeness?.reason ?? "") === "timeout"
          ) {
            output = await runIdentifierMatchesFallback(fallbackSymbol);
          } else if (
            route === "matches"
            && !continuation
            && !explicitOutputParam
            && !explicitLiteralOrRegexParam
            && Number(output.structured.completeness?.returned ?? 0) === 0
            && isNaturalLanguageFallbackQuery(authoredPattern)
          ) {
            const multiPathMatches = Array.isArray(nativeArgs.paths) && nativeArgs.paths.length > 1;
            const rankedFallbackArgs = compact({
              query: authoredPattern.replace(/[.]+/g, " ").replace(/\s+/g, " ").trim(),
              kind: "auto",
              scope: multiPathMatches ? undefined : rankedScope(nativeArgs.paths),
              ...(multiPathMatches ? { paths: nativeArgs.paths } : {}),
              glob: nativeArgs.glob,
              case: nativeArgs.case,
              visibility: nativeArgs.visibility,
              expand: 2,
              ...(requestedExpand === true || Boolean(options.callNative)
                ? { retainRankedRender: true, rankedRenderAllowance: clampRankedRenderAllowance(maxTokens) }
                : {}),
            });
            try {
              const rankedOut = multiPathMatches
                ? await runIndexedRankedFallback(authoredPattern, rankedFallbackArgs)
                : await callWithinDeadline({
                    root,
                    operation: "pi_nav_search",
                    args: rankedFallbackArgs,
                    timeoutMs: Math.min(12_000, remainingBudget()),
                    signal,
                  });
              if (rankedOut && Number(rankedOut.structured.completeness?.returned ?? 0) > 0) {
                output = rankedOut;
                route = "ranked";
                nativeArgs = rankedFallbackArgs;
                autoRankedFromZeroMatches = true;
              }
            } catch (rankedFallbackErr) {
              const msg = rankedFallbackErr instanceof Error ? rankedFallbackErr.message : String(rankedFallbackErr);
              if (/\[pi-nav:(?:live_ast_too_large|live_ast_budget|deadline)\]/i.test(msg)) {
                const idxOut = await runIndexedRankedFallback(authoredPattern, rankedFallbackArgs);
                if (idxOut && Number(idxOut.structured.completeness?.returned ?? 0) > 0) {
                  output = idxOut;
                  route = "ranked";
                  nativeArgs = rankedFallbackArgs;
                  autoRankedFromZeroMatches = true;
                }
              }
            }
          }
        } catch (primaryError) {
          const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
          const isLiveAstBail = /\[pi-nav:(?:live_ast_too_large|live_ast_budget)\]/i.test(primaryMsg)
            || (/\[pi-nav:deadline\]/i.test(primaryMsg) && deadline - performance.now() > 250);
          if (fallbackSymbol && isLiveAstBail) {
            output = await runIdentifierMatchesFallback(fallbackSymbol);
          } else if (route === "ranked" && !continuation && isLiveAstBail && authoredPattern.trim()) {
            const idxOut = await runIndexedRankedFallback(authoredPattern, nativeArgs);
            if (!idxOut) throw primaryError;
            output = idxOut;
          } else {
            throw primaryError;
          }
        }
        if (continuation) {
          route = output.structured.data.mode === "ranked" ? "ranked" : "matches";
          authoredPattern = String(output.structured.data.query ?? "");
        }
        const explicitFilesOnly = route === "matches" ? await hasExplicitFileTargetsOnly(nativeArgs.paths) : false;
        const explicitFileTargets = route === "matches" ? await collectExplicitFileTargets(nativeArgs.paths, output.sourceRoot) : new Set<string>();
        const singleExplicitFile = route === "matches" ? await isSingleExplicitFileScope(nativeArgs.paths) : false;
        const hasRealSession = Boolean((ctx as any)?.sessionManager);
        const seenLedger = hasRealSession ? getSessionSeenLedger(resolveSeenSessionId(ctx)) : undefined;
        const branchEntries = (ctx as any)?.sessionManager?.getBranch?.();
        if (seenLedger && branchEntries) seenLedger.syncBranchCompressMarker(branchEntries);
        const allowSeenGrepElision = Boolean(
          seenLedger
          && !inCodemode
          && !continuation
          && route === "matches"
          && !singleExplicitFile
          && requestedExpand !== true,
        );
        // Rows the delivered page credited, persisted for edit's cold recovery.
        let credited: Array<{ canonicalPath?: string; tag: string; digest?: string; intervals: Array<{ start: number; end: number }> }> = [];
        let nearSymbolsChecked = false;
        let nearSymbolsHint = "";
        let appliedConceptLeads: GrepConceptLead[] | undefined;
        let connectionsChecked = false;
        let connectionsFooter = "";
        let resolvedConnections: GrepConnections | undefined;
        let appliedConnections: GrepConnections | undefined;
        let latestFileMeta: Map<string, GrepFileMeta> | undefined;
        let latestRankedTargets: GrepRankedTarget[] | undefined;
        let latestSourceRoot = root;
        let appliedBucketCursor: string | undefined;
        const finish = async (output: NativeOutput, preparedUnavailable = false) => {
          const admittedOutput = output;
          if (route === "matches" && !explicitWebCacheTarget) {
            output = stripWebCacheFromMatchesOutput(output, output.sourceRoot ?? root);
          }
          const matchingSpans = nativeRecords(output.structured.data._matchingSourceSpans);
          const { _matchingSourceSpans: _privateAccounting, ...publicData } = output.structured.data;
          output = { ...output, structured: { ...output.structured, data: publicData } };
          await validateRankedCorpus(admittedOutput, callWithinDeadline, { signal, timeoutMs: remainingBudget() });
          const proofCall: PiNavCaller = async request => {
            await validateRankedCorpus(admittedOutput, callWithinDeadline, { signal, timeoutMs: remainingBudget() });
            return callWithinDeadline({ ...request, root: admittedOutput.sourceRoot ?? root,
              args: { ...request.args, ...(admittedOutput.corpusAdmission ? { corpusAdmission: admittedOutput.corpusAdmission } : {}) } });
          };
          remainingBudget();
          if (preparedUnavailable) {
            const diagnostic = "Prepared connections unavailable: the enriched response was withheld by bounded fitting or the output safety boundary; this result uses the saved live navigation only.";
            const { analysis: _analysis, ...data } = output.structured.data;
            output = { ...output, text: `${output.text}\n${diagnostic}`, structured: {
              ...output.structured, data, diagnostics: [...output.structured.diagnostics, diagnostic],
            } };
          }
          // Preview proof/footer first: an oversized attempt earns no source authority.
          const sourceRoot = output.sourceRoot ?? root;
          latestSourceRoot = sourceRoot;
          const evidence = nativeSourceEvidence(output.structured, { capability: "grep", backend: "pi-nav", route });
          const effectiveCwd = typeof params.cwd === "string" && params.cwd.trim()
            ? resolveToolCwd(ctx.cwd, params.cwd.trim(), ctx).effectiveCwd
            : ctx.cwd;
          const authority = await prepareSourceAuthority({
            cwd: effectiveCwd, nativeText: output.text,
            evidence: evidence.map(item => ({ ...item, path: resolve(sourceRoot, item.path) })),
            sourceSnapshots: output.sourceSnapshots, signal, callNative: proofCall,
          });
          const count = (text: string) => grepTokenCount(route === "ranked" ? rankedChargeableText({ text,
            nativeText: output.text, sourceRoot, spans: matchingSpans, matches: nativeRecords(publicData.matches),
            authorities: authority.authorities, sourceSnapshots: authority.sourceSnapshots }) : text);
          let authorityText = authority.text;
          if (route === "ranked" && !authority.complete) {
            const { cursor, completedGroups: _completed, remainingGroups: _remaining, ...data } = output.structured.data;
            // Remove only the generated navigation receipt, never source text.
            authorityText = authorityText.split("\n").filter(line => line !== `More: cursor ${cursor}`
              && !/^\d+ retained source\/evidence group\(s\) remain; compact locators are not completed rich evidence\.$/.test(line)).join("\n");
            const diagnostic = "Continuation withheld: required source verification is incomplete. Independently certified rows remain usable; unverified context earns no continuation credit. Read the unverified ranges before restarting the original investigation.";
            authorityText += `\n${diagnostic}`;
            output = { ...output, structured: { ...output.structured, data: { ...data, cursorUnavailable: diagnostic },
              completeness: { ...output.structured.completeness, complete: false, reason: "error" },
              diagnostics: [...output.structured.diagnostics, diagnostic] } };
          }
          const completeness = output.structured.completeness ?? {};
          const returned = Number(completeness.returned ?? 0);
          const coverage = output.structured.data?.coverage as Record<string, unknown> | undefined;
          const fileMeta = new Map<string, GrepFileMeta>();
          const roleFileMeta = new Map<string, GrepRoleFileMeta>();
          for (const auth of authority.authorities) {
            const snap = authority.sourceSnapshots.find(item => item.canonicalPath === auth.evidence.canonicalPath);
            const snapLines = snap ? splitLogicalLines(normalizeToLF(stripBom(snap.text).text)).lines : undefined;
            const fileLines = snapLines?.length;
            const meta: GrepFileMeta = { hash: auth.tag, ...(fileLines !== undefined ? { fileLines } : {}), ...(snapLines ? { lines: snapLines } : {}) };
            const roleMeta: GrepRoleFileMeta = {
              ...meta,
              canonicalPath: auth.evidence.canonicalPath,
              ...(snap?.text !== undefined ? { rawText: snap.text } : {}),
            };
            fileMeta.set(auth.path, meta);
            fileMeta.set(compactGrepPath(auth.evidence.canonicalPath, sourceRoot), meta);
            roleFileMeta.set(auth.path, roleMeta);
            roleFileMeta.set(compactGrepPath(auth.evidence.canonicalPath, sourceRoot), roleMeta);
            for (const group of nativeRecords(output.structured.data.groups)) {
              if (typeof group.path === "string" && [auth.evidence.path, auth.evidence.canonicalPath].includes(resolve(sourceRoot, group.path))) {
                fileMeta.set(group.path, meta);
                roleFileMeta.set(group.path, roleMeta);
              }
            }
          }
          latestFileMeta = fileMeta;
          let usedCompactRanked = false;
          const compactRankedCredits: Array<{ canonicalPath: string; text: string; rawDigest: string; tag: string; digest: string; lines: Set<number> }> = [];
          const binarySkipInfo = route === "matches" && !explicitFilesOnly
            ? inspectBinaryOnlySkipped(output.structured.data, sourceRoot, explicitFileTargets)
            : { onlyBinarySkipped: false, binaryAssetSkippedCount: 0, totalSkippedCount: 0 };
          const binaryOnlySkipped = binarySkipInfo.onlyBinarySkipped;
          const isMatchesComplete = route === "matches"
            && (coverage?.complete !== false || binaryOnlySkipped)
            && (completeness.complete !== false || binaryOnlySkipped)
            && !Boolean(coverage?.more)
            && !output.structured.data?.cursor;
          if (binaryOnlySkipped) {
            authorityText = authorityText
              .split("\n")
              .filter(line => {
                if (/^Exceptional:\s+/.test(line) && isExpectedBinarySkipLine(line)) return false;
                if (/^…\s+\d+\s+more skipped\/unreadable file outcomes omitted\b/.test(line.trim())) return false;
                if (/^Partial coverage; scoped absence not established\.$/.test(line.trim())) return false;
                return true;
              })
              .map(line => {
                if (/^Coverage:\s+partial\b/.test(line)) {
                  const suffix = binarySkipInfo.binaryAssetSkippedCount > 0
                    ? ` (${binarySkipInfo.binaryAssetSkippedCount} binary skipped)`
                    : "";
                  return line.replace(/^Coverage:\s+partial\b/, `Coverage: complete${suffix}`);
                }
                if (/^Target:\s+(.+?)\s+·\s+Partial\s+·\s+(\d+\s+occurrences?)\s+·\s+(.*)$/.test(line) && isExpectedBinarySkipTargetLine(line)) {
                  const suffix = binarySkipInfo.binaryAssetSkippedCount > 0
                    ? ` · ${binarySkipInfo.binaryAssetSkippedCount} binary skipped`
                    : "";
                  return line.replace(/^Target:\s+(.+?)\s+·\s+Partial\s+·\s+(\d+\s+occurrences?).*$/, `Target: $1 · Searched · $2${suffix}`);
                }
                return line;
              })
              .join("\n");
          }
          let baseText = "";
          if (
            route === "ranked"
            && !continuation
            && !nativeArgs.focus
            && String(output.structured.data.kind ?? "") === "fuzzy"
            && requestedExpand !== true
            && authority.complete
            && !options.callNative
          ) {
            const compactRanked = await buildCompactRankedNeighborhood({
              structured: output.structured,
              sourceRoot,
              scope: String(nativeArgs.scope ?? output.structured.data.scope ?? sourceRoot),
              pattern: authoredPattern,
              autoRankedFromZeroMatches,
              autoRankedQuestion,
              sourceSnapshots: authority.sourceSnapshots,
              remainingBudgetMs: Math.max(0, deadline - performance.now()),
              signal,
              fetchAspectMatches: async (aspectQuery: string, aspectTimeoutMs: number) => {
                const aspectOut = await callWithinDeadline({
                  root: sourceRoot,
                  operation: "pi_nav_search",
                  args: compact({
                    query: aspectQuery,
                    scope: nativeArgs.scope,
                    glob: nativeArgs.glob,
                    visibility: nativeArgs.visibility,
                    output: "ranked",
                  }),
                  timeoutMs: aspectTimeoutMs,
                });
                return nativeRecords(aspectOut.structured?.data?.matches);
              },
            });
            if (compactRanked) {
              baseText = compactRanked.text;
              compactRankedCredits.push(...compactRanked.credits);
              latestRankedTargets = compactRanked.targets;
              usedCompactRanked = true;
            }
          }
          if (!usedCompactRanked) {
            baseText = route === "ranked"
              ? renderRankedGrepEvidence(output.structured, sourceRoot, authoredPattern, resolvedGrepInterpretation(output.text, resolvedSyntax), String(nativeArgs.scope ?? output.structured.data.scope ?? sourceRoot), authorityText)
              : condenseMatchesWireText(clarifyMatchesCoverage(authorityText, coverage), sourceRoot, fileMeta, isMatchesComplete, binarySkipInfo.binaryAssetSkippedCount);
          }
          let collapsedTailPaths = new Set<string>();
          appliedBucketCursor = undefined;
          if (!usedCompactRanked && route === "matches" && !continuation && !explicitFilesOnly && returned > 0) {
            const nativeTailCursor = typeof output.structured.data?.cursor === "string" && output.structured.data.cursor
              ? output.structured.data.cursor
              : undefined;
            const bucketed = requestedExpand !== true && nativeArgs.contextLines === undefined
              ? await formatRoleBucketedMatches({
                text: baseText,
                query: authoredPattern,
                sourceRoot,
                fileMeta: roleFileMeta,
                nativeTailCursor,
                isNativeComplete: isMatchesComplete,
                maxTokens: Math.max(800, maxTokens - 350),
                countTokens: count,
                signal,
                expandTests: requestedExpandTests,
              })
              : undefined;
            if (bucketed) {
              baseText = bucketed.text;
              collapsedTailPaths = bucketed.collapsedPaths;
              appliedBucketCursor = bucketed.bucketCursor;
            } else {
              const reordered = reorderMatchesFileSections(baseText, authoredPattern, {
                collapseTestTail: !isMatchesComplete,
              });
              baseText = reordered.text;
              collapsedTailPaths = reordered.collapsedPaths;
            }
          }
          const isCollapsedTailAuth = (authPath: string, canonPath: string): boolean => {
            if (collapsedTailPaths.size === 0) return false;
            if (collapsedTailPaths.has(authPath)) return true;
            const rel = compactGrepPath(canonPath, sourceRoot);
            return collapsedTailPaths.has(rel);
          };
          let collapsedSeenPaths = new Set<string>();
          if (allowSeenGrepElision && seenLedger && returned > 0) {
            const collapsed = collapseSeenMatchesText({
              text: baseText,
              nativeData: output.structured.data,
              sourceRoot,
              authorities: authority.authorities,
              seenLedger,
            });
            baseText = collapsed.text;
            collapsedSeenPaths = collapsed.collapsedCanonicalPaths;
          }
          if (route === "matches" && returned === 0) {
            // A correct zero needs no source-handoff jargon — pure subtraction.
            baseText = baseText.split("\n").filter(line => !line.startsWith("Source handoff:")).join("\n");
          }
          if (
            route === "matches"
            && !continuation
            && returned > 0
            && (!isMatchesComplete || Boolean(appliedBucketCursor))
            && splitTopLevelRegexBranches(authoredPattern).length >= 2
          ) {
            const liveBranchCounts = computeBranchHitCounts(
              authoredPattern,
              output.structured.data,
              output.text,
              params.case === "insensitive",
            );
            if (liveBranchCounts) {
              (output.structured.data as Record<string, unknown>).branchCounts = liveBranchCounts;
              const parts = Object.entries(liveBranchCounts).map(([b, c]) => `${JSON.stringify(b)}: ${c.toLocaleString("en-US")}`);
              const branchLine = `Branch hit counts (sampled): ${parts.join(" · ")}`;
              const lines = baseText.split("\n");
              if (lines[0]?.startsWith("# Search:")) {
                lines.splice(1, 0, branchLine);
                baseText = lines.join("\n");
              } else {
                baseText = `${branchLine}\n${baseText}`;
              }
            }
          }
          if (liveAstFallbackNotice) {
            const withNotice = `${liveAstFallbackNotice}\n${baseText}`;
            if (count(withNotice) <= maxTokens) baseText = withNotice;
          }
          const publicBaseText = baseText;
          const fallbackLeads = route === "ranked"
            ? eligibleExactLineLeads(output.structured, output.text, String(nativeArgs.kind ?? "auto"), evidence)
            : [];
          const exactProof = fallbackLeads.length
            ? await prepareExactLeads({ cwd: effectiveCwd, nativeText: publicBaseText,
              leads: fallbackLeads.map(lead => ({ ...lead, path: resolve(sourceRoot, lead.path) })),
              signal, callNative: proofCall })
            : { text: publicBaseText, promoted: false, artifacts: [] as string[], reason: undefined, commit: () => {} };
          const fileInspection = output.structured.data.kind === "file";
          const hasReturnedEvidence = returned > 0 || fileInspection
            && (Number(output.structured.data.fileFactsReturned) > 0 || Number(output.structured.data.indexedFileFactsReturned) > 0);
          const coverageComplete = (coverage?.complete !== false && completeness.complete !== false) || binaryOnlySkipped;
          const total = Number.isFinite(Number(completeness.total)) ? Number(completeness.total) : undefined;
          const replacementComplete = route === "matches"
            ? coverageComplete && !Boolean(coverage?.more)
            : coverageComplete && (total === undefined || returned >= total);
          const literalRegexTokenZero = returned === 0
            && (resolvedSyntax === "literal" || /Resolved:\s*literal\b/i.test(output.text))
            && regexLookingToken(authoredPattern);
          const literalHintCount = Number(output.structured.data?.literalHintCount ?? 0);
          const isConceptualQuery = isMultiWordConceptualQuery(authoredPattern);
          if (
            route === "matches"
            && returned === 0
            && !continuation
            && !literalRegexTokenZero
            && literalHintCount === 0
            && !nearSymbolsChecked
            && (isConceptualQuery || (authoredPattern.trim().length >= 3 && /[A-Za-z_][A-Za-z0-9_.-]{2,}/.test(authoredPattern)))
          ) {
            nearSymbolsChecked = true;
            try {
              const rawPaths = nativeArgs.paths;
              const nearScope = typeof rawPaths === "string"
                ? rawPaths
                : Array.isArray(rawPaths) && rawPaths.length === 1 && typeof rawPaths[0] === "string"
                  ? rawPaths[0]
                  : undefined;
              const nearBudget = Math.min(500, remainingBudget());
              const nearQuery = authoredPattern
                .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
                .replace(/[^A-Za-z0-9]+/g, " ")
                .trim()
                .toLowerCase();
              if (nearBudget > 20 && nearQuery.length >= 3) {
                const near = await callWithinDeadline({
                  root: sourceRoot,
                  operation: "pi_nav_search",
                  args: compact({
                    query: nearQuery,
                    kind: "auto",
                    scope: nearScope,
                    visibility: nativeArgs.visibility,
                    expand: 0,
                  }),
                  timeoutMs: nearBudget,
                  signal,
                  precomputedAdmission: admittedOutput.corpusAdmission,
                  liveOnly: true,
                });
                const nearRows = nativeRecords(near.structured?.data?.matches);
                if (isConceptualQuery) {
                  const leads: GrepConceptLead[] = [];
                  const seenLeads = new Set<string>();
                  for (const row of nearRows) {
                    const loc = row.location as Record<string, unknown> | undefined;
                    const p = compactGrepPath(String(loc?.path ?? row.path ?? ""), sourceRoot);
                    const start = Number(loc?.start ?? row.start ?? 1);
                    const symbol = String(row.symbol ?? row.name ?? loc?.label ?? "").trim() || undefined;
                    if (!p || !Number.isFinite(start) || start < 1) continue;
                    const key = `${p}:${start}:${symbol ?? ""}`;
                    if (seenLeads.has(key)) continue;
                    seenLeads.add(key);
                    const rawPreview = String(row.preview ?? row.snippet ?? row.excerpt ?? "").trim();
                    const preview = rawPreview
                      ? rawPreview.slice(0, 120)
                      : await readLinePreview(resolve(sourceRoot, p), start, symbol ?? p);
                    leads.push({
                      path: p,
                      ...(symbol ? { symbol } : {}),
                      line: start,
                      preview,
                    });
                    if (leads.length >= 5) break;
                  }
                  if (leads.length) {
                    appliedConceptLeads = leads;
                    const lines = leads.map(lead =>
                      `- ${lead.path}:${lead.line}${lead.symbol ? ` (${lead.symbol})` : ""} — ${lead.preview}`
                    );
                    nearSymbolsHint = `\n\nRelated code/docs by concept (0 literal matches):\n${lines.join("\n")}`;
                  }
                } else {
                  const hints: string[] = [];
                  const seenHints = new Set<string>();
                  for (const row of nearRows) {
                    const loc = row.location as Record<string, unknown> | undefined;
                    const srcId = row.sourceIdentity as Record<string, unknown> | undefined;
                    const p = compactGrepPath(String(loc?.path ?? row.path ?? ""), sourceRoot);
                    const start = Number(loc?.start ?? row.start ?? 0);
                    const end = Number(loc?.end ?? row.end ?? start);
                    const rawKind = String(row.kind ?? srcId?.syntaxKind ?? row.role ?? loc?.role ?? "symbol");
                    const kind = rawKind.replace(/_(?:definition|declaration|item|statement)$/i, "");
                    const name = String(row.symbol ?? row.name ?? loc?.label ?? "");
                    if (!p || !Number.isFinite(start) || start < 1 || !name) continue;
                    const key = `${p}:${start}:${name}`;
                    if (seenHints.has(key)) continue;
                    seenHints.add(key);
                    const range = end > start ? `${start}..${end}` : `${start}`;
                    hints.push(`- ${p}:${range} ${kind} ${name}`);
                    if (hints.length >= 3) break;
                  }
                  if (hints.length) nearSymbolsHint = `\n\nNear symbols:\n${hints.join("\n")}`;
                }
              }
            } catch {
              // Best-effort discovery hint never fails a primary zero-match audit.
            }
          }
          if (
            (route === "matches" || route === "ranked")
            && !explicitFilesOnly
            && !continuation
            && returned > 0
            && returned <= 25
            && !connectionsChecked
            && /^[A-Za-z_][A-Za-z0-9_]{2,}$/.test(authoredPattern)
            && !CONNECTIONS_STOP_IDENTIFIERS.has(authoredPattern.toLowerCase())
          ) {
            connectionsChecked = true;
            try {
              const globList = typeof nativeArgs.glob === "string"
                ? [nativeArgs.glob]
                : Array.isArray(nativeArgs.glob)
                  ? nativeArgs.glob.filter((item): item is string => typeof item === "string" && item.length > 0)
                  : [];
              const globMatch = (relPath: string): boolean => {
                if (globList.length === 0) return true;
                const norm = relPath.replace(/\\/g, "/");
                const base = norm.includes("/") ? norm.slice(norm.lastIndexOf("/") + 1) : norm;
                return globList.some(rawPattern => {
                  const pattern = rawPattern.replace(/\\/g, "/").replace(/^\.\//, "");
                  const target = pattern.includes("/") ? norm : base;
                  return globPatternToRegExp(pattern).test(target);
                });
              };
              const rawPaths = nativeArgs.paths;
              let singleScope: string | undefined;
              if (typeof rawPaths === "string") {
                try { if ((await stat(rawPaths)).isDirectory()) singleScope = rawPaths; } catch {}
              } else if (Array.isArray(rawPaths) && rawPaths.length === 1 && typeof rawPaths[0] === "string") {
                try { if ((await stat(rawPaths[0])).isDirectory()) singleScope = rawPaths[0]; } catch {}
              }
              const connBudget = Math.min(500, remainingBudget());
              if (connBudget > 20) {
                const symOut = await callWithinDeadline({
                  root: sourceRoot,
                  operation: "pi_nav_search",
                  args: compact({
                    query: authoredPattern,
                    kind: "symbol",
                    scope: singleScope,
                    glob: nativeArgs.glob,
                    visibility: nativeArgs.visibility,
                    expand: 0,
                  }),
                  timeoutMs: connBudget,
                  signal,
                  precomputedAdmission: admittedOutput.corpusAdmission,
                  liveOnly: true,
                });
                const symRows = nativeRecords(symOut.structured?.data?.matches);
                const definitions: string[] = [];
                const defFiles: string[] = [];
                const seenDefs = new Set<string>();
                for (const row of symRows) {
                  const role = String(row.role ?? (row.location as any)?.role ?? "");
                  if (role !== "definition") continue;
                  const loc = row.location as Record<string, unknown> | undefined;
                  const srcId = row.sourceIdentity as Record<string, unknown> | undefined;
                  const p = compactGrepPath(String(loc?.path ?? row.path ?? ""), sourceRoot);
                  const start = Number(loc?.start ?? row.start ?? 0);
                  const end = Number(loc?.end ?? row.end ?? start);
                  const rawKind = String(row.kind ?? srcId?.syntaxKind ?? "symbol");
                  const kind = rawKind.replace(/_(?:definition|declaration|item|statement)$/i, "");
                  const name = String(row.symbol ?? row.name ?? loc?.label ?? "");
                  if (!p || !Number.isFinite(start) || start < 1 || !name) continue;
                  if (!globMatch(p)) continue;
                  if (name !== authoredPattern && !name.endsWith(`::${authoredPattern}`) && !name.endsWith(`.${authoredPattern}`)) continue;
                  const key = `${p}:${start}:${name}`;
                  if (seenDefs.has(key)) continue;
                  seenDefs.add(key);
                  const range = end > start ? `${start}..${end}` : `${start}`;
                  definitions.push(`${p}:${range} ${kind} ${name}`);
                  if (!defFiles.includes(p)) defFiles.push(p);
                  if (definitions.length >= 3) break;
                }
                if (definitions.length > 0) {
                  const callers: string[] = [];
                  let testCallerCount = 0;
                  const seenCallers = new Set<string>();
                  const callees: string[] = [];
                  const seenCallees = new Set<string>();
                  const isTestPath = (p: string) => /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:\.|_)(?:test|spec)\.[^.]+$|_test\.go$/i.test(p);
                  for (const defFile of defFiles.slice(0, 2)) {
                    const depsBudget = Math.min(500, remainingBudget());
                    if (depsBudget <= 15) break;
                    try {
                      const depsOut = await callWithinDeadline({
                        root: sourceRoot,
                        operation: "pi_nav_deps",
                        args: compact({
                          path: resolve(sourceRoot, defFile),
                          scope: singleScope ?? sourceRoot,
                          visibility: nativeArgs.visibility,
                          ...(symOut.corpusAdmission ? { corpusAdmission: symOut.corpusAdmission } : {}),
                        }),
                        timeoutMs: depsBudget,
                        signal,
                        precomputedAdmission: symOut.corpusAdmission ?? admittedOutput.corpusAdmission,
                      });
                      const rels = nativeRecords(depsOut.structured?.data?.relationships);
                      for (const rel of rels) {
                        const from = rel.from as Record<string, unknown> | undefined;
                        const to = rel.to as Record<string, unknown> | undefined;
                        const fromPath = compactGrepPath(String(from?.path ?? ""), sourceRoot);
                        const toPath = to ? compactGrepPath(String(to.path ?? ""), sourceRoot) : "";
                        const sym = typeof rel.symbol === "string" ? rel.symbol : "";
                        if (toPath === defFile && fromPath && fromPath !== defFile) {
                          if (!globMatch(fromPath)) continue;
                          if (sym && sym !== authoredPattern && !sym.endsWith(`::${authoredPattern}`) && !sym.endsWith(`.${authoredPattern}`)) continue;
                          const line = Number(from?.start ?? 0);
                          const callerFn = typeof from?.label === "string" && from.label.trim() ? from.label.trim() : "";
                          const cKey = `${fromPath}:${line}:${callerFn}`;
                          if (seenCallers.has(cKey)) continue;
                          seenCallers.add(cKey);
                          if (isTestPath(fromPath)) {
                            testCallerCount += 1;
                          } else if (callers.length < 5) {
                            const locStr = line >= 1 ? `${fromPath}:${line}` : fromPath;
                            callers.push(callerFn ? `${locStr} (in ${callerFn})` : locStr);
                          }
                        } else if (fromPath === defFile && toPath && toPath !== defFile && rel.kind !== "external") {
                          if (!globMatch(toPath)) continue;
                          const entry = sym ? `${sym} (${toPath})` : toPath;
                          if (!seenCallees.has(entry) && callees.length < 4) {
                            seenCallees.add(entry);
                            callees.push(entry);
                          }
                        }
                      }
                    } catch {
                      // Best-effort per-file deps enrichment never fails primary matches.
                    }
                  }
                  if (callers.length === 0 && testCallerCount === 0) {
                    for (const row of symRows) {
                      const role = String(row.role ?? (row.location as any)?.role ?? "");
                      if (role === "definition") continue;
                      const loc = row.location as Record<string, unknown> | undefined;
                      const p = compactGrepPath(String(loc?.path ?? row.path ?? ""), sourceRoot);
                      const line = Number(loc?.start ?? row.start ?? 0);
                      if (!p || defFiles.includes(p) || !globMatch(p)) continue;
                      const cKey = `${p}:${line}`;
                      if (seenCallers.has(cKey)) continue;
                      seenCallers.add(cKey);
                      if (isTestPath(p)) {
                        testCallerCount += 1;
                      } else if (callers.length < 5) {
                        callers.push(line >= 1 ? `${p}:${line}` : p);
                      }
                    }
                  }
                  // Also enrich Connections callers from warm `graph.sqlite` (e.g. Rust `enum_variant` `State::SubmoduleShort`!).
                  if (callers.length === 0 && testCallerCount === 0 && remainingBudget() > 35) {
                    for (const defFile of defFiles.slice(0, 2)) {
                      const gRes = await graphQueryWithPiNav<{
                        found?: boolean;
                        callers?: Array<{ path: string; line: number; symbol?: string | null; role?: string }>;
                      }>({
                        root: sourceRoot,
                        op: "refs",
                        target: `${defFile}:${authoredPattern}`,
                        limit: 15,
                        onePerFile: true,
                        timeoutMs: Math.min(120, remainingBudget()),
                        signal,
                      }).catch(() => undefined);
                      if (!gRes?.ready || !gRes.found) continue;
                      for (const c of gRes.callers ?? []) {
                        if (!c.path || defFiles.includes(c.path) || !globMatch(c.path)) continue;
                        const line = Number(c.line ?? 0);
                        const callerFn = typeof c.symbol === "string" && c.symbol.trim() ? c.symbol.trim() : "";
                        const cKey = `${c.path}:${line}:${callerFn}`;
                        if (seenCallers.has(cKey)) continue;
                        seenCallers.add(cKey);
                        if (c.role === "test" || c.role === "mock" || isTestPath(c.path)) {
                          testCallerCount += 1;
                        } else if (callers.length < 5) {
                          const locStr = line >= 1 ? `${c.path}:${line}` : c.path;
                          callers.push(callerFn ? `${locStr} (in ${callerFn})` : locStr);
                        }
                      }
                    }
                  }
                  if (callers.length > 0 || testCallerCount > 0 || callees.length > 0) {
                    const footerLines = [`Connections:`, `  @def ${definitions.join(", ")}`];
                    if (callers.length > 0 || testCallerCount > 0) {
                      const parts = [...callers];
                      if (testCallerCount > 0) parts.push(`+${testCallerCount} test${testCallerCount === 1 ? "" : "s"}`);
                      footerLines.push(`  callers: ${parts.join(", ")}`);
                    }
                    if (callees.length > 0) {
                      footerLines.push(`  callees: ${callees.join(", ")}`);
                    }
                    connectionsFooter = `\n\n${footerLines.join("\n")}`;
                    resolvedConnections = compact({
                      definitions,
                      callers: callers.length > 0 || testCallerCount > 0
                        ? [...callers, ...(testCallerCount > 0 ? [`+${testCallerCount} test${testCallerCount === 1 ? "" : "s"}`] : [])]
                        : undefined,
                      callees: callees.length > 0 ? callees : undefined,
                    }) as GrepConnections;
                  }
                }
              }
            } catch {
              // Best-effort Connections block never fails a primary matches audit.
            }
          }
          const interpretation = route === "ranked" && !authority.complete
            ? "" // The specific certification diagnostic above already explains this refusal.
            : route === "ranked" && !coverageComplete
              ? output.structured.data.cursor
                ? "\n\nPartial ranked page; continue with cursor."
                : "\n\nPartial ranked result; scoped absence not established."
              : literalRegexTokenZero
            ? `\n\nLiteral-pattern guidance: ${JSON.stringify(authoredPattern)} ran as Resolved: literal; retry once with syntax:'regex' if regex was intended (do not repeat the literal zero).`
            : !hasReturnedEvidence && route === "ranked"
              ? `\n\n0 ranked matches in filtered scope.`
              : !coverageComplete
                ? `\n\nPartial coverage; scoped absence not established.`
                : route === "ranked" && total !== undefined && returned < total
                  ? output.structured.data.cursor
                    ? "\n\nPartial ranked page; continue with cursor."
                    : `\n\nPartial: ${total - returned} more result(s) omitted.`
                  : "";
          const visibilityGuidance = !hasReturnedEvidence
            && replacementComplete
            && String(nativeArgs.visibility ?? output.structured.data.visibility ?? (output.structured.data.resolved as any)?.visibility ?? "project") === "project"
            ? `\n\nIgnored scope excluded. Retry explicitly with visibility:'all' only if ignored content is relevant.`
            : "";
          let largeFileReadHandoff = "";
          if (route === "matches" && !continuation && authoredPattern.trim()) {
            const matchGroups = nativeRecords(output.structured.data.groups);
            const countsByPath = new Map<string, number>();
            for (const g of matchGroups) {
              const gPath = typeof g.path === "string" ? g.path : "";
              if (!gPath) continue;
              const gMatches = nativeRecords(g.matches);
              const gCount = typeof g.matchCount === "number" ? g.matchCount : gMatches.length;
              countsByPath.set(gPath, (countsByPath.get(gPath) ?? 0) + Math.max(1, gCount));
            }
            const handoffs: string[] = [];
            for (const [gPath, totalInFile] of countsByPath.entries()) {
              if (totalInFile < 5) continue;
              const meta = fileMeta.get(gPath) ?? fileMeta.get(compactGrepPath(resolve(sourceRoot, gPath), sourceRoot));
              if (meta?.fileLines && meta.fileLines > 400) {
                const cleanPat = authoredPattern.replace(/\//g, "\\/").slice(0, 80);
                handoffs.push(`-> read(${JSON.stringify(`${gPath}?/${cleanPat}/`)})`);
                if (handoffs.length >= 2) break;
              }
            }
            // Surface a compact 1-line `-> Flow: refs("<symbolOrState>")` pull hint when grep lands on
            // React/module state hooks or exported hooks/functions/components so agents pull `refs` directly!
            const patternFlowSym = extractFlowSymbolFromPattern(authoredPattern);
            let flowPullTarget: string | undefined;
            for (const g of matchGroups) {
              if (flowPullTarget) break;
              const gMatches = nativeRecords(g.matches);
              for (const m of gMatches) {
                const lineTxt = typeof m.text === "string" ? m.text : "";
                const stateM = /\b(?:const|let)\s+\[\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*,\s*set[A-Z][a-zA-Z0-9_$]*\s*\]\s*=\s*use(?:State|QueryState)\b/.exec(lineTxt);
                if (stateM?.[1]) {
                  const cand = stateM[1];
                  const candLower = cand.toLowerCase();
                  const isGenericState = GENERIC_FLOW_STATE_NAMES.has(candLower);
                  if (patternFlowSym && candLower !== patternFlowSym.toLowerCase()) {
                    flowPullTarget = patternFlowSym;
                    break;
                  }
                  if (!isGenericState || authoredPattern.trim() === cand) {
                    flowPullTarget = cand;
                    break;
                  }
                }
                const expHookM = /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\s+|const\s+)(use[A-Z][A-Za-z0-9_$]*)\b/.exec(lineTxt);
                if (expHookM?.[1]) { flowPullTarget = expHookM[1]; break; }
              }
            }
            if (flowPullTarget) {
              handoffs.push(`-> Flow: refs(${JSON.stringify(flowPullTarget)})`);
            }
            if (handoffs.length > 0) {
              largeFileReadHandoff = `\n${handoffs.join("\n")}`;
            }
          }
          let text = `${exactProof.text}${nearSymbolsHint}${largeFileReadHandoff}${interpretation}${visibilityGuidance}`.replace(/\n{3,}/g, "\n\n");
          const expandedCredits: Array<{ canonicalPath: string; text: string; rawDigest: string; tag: string; digest: string; lines: Set<number> }> = [...compactRankedCredits];
          if (route === "matches" && returned > 0 && requestedExpand !== false) {
            const groups = nativeRecords(output.structured.data.groups);
            const explicitExpand = requestedExpand === true;
            const scopeHintEligible = !explicitExpand && !continuation && nativeArgs.contextLines === undefined && groups.length >= 1 && groups.length <= 3;
            if (explicitExpand || scopeHintEligible) {
              const maxSpan = explicitExpand ? 60 : 35;
              const maxGroups = explicitExpand ? 4 : 3;
              const seenScopes = new Set<string>();
              const blocksToRender: Array<{
                header: string;
                body: string;
                scopeRef: string;
                canonicalPath: string;
                snapText: string;
                rawDigest: string;
                tag: string;
                digest: string;
                start: number;
                end: number;
              }> = [];
              for (const group of groups) {
                if (blocksToRender.length >= maxGroups) break;
                if (typeof group.path !== "string") continue;
                const resolvedGroupPath = resolve(sourceRoot, group.path);
                const auth = authority.authorities.find(item =>
                  item.evidence.path === resolvedGroupPath || item.evidence.canonicalPath === resolvedGroupPath,
                );
                if (!auth) continue;
                if (!explicitExpand && collapsedSeenPaths.has(auth.evidence.canonicalPath)) continue;
                const snap = authority.sourceSnapshots.find(item => item.canonicalPath === auth.evidence.canonicalPath);
                if (!snap) continue;
                const normalizedSource = normalizeToLF(stripBom(snap.text).text);
                const fileLines = splitLogicalLines(normalizedSource).lines;
                const matchesArr = nativeRecords(group.matches);
                let owner = (group.owner ?? matchesArr[0]?.owner) as Record<string, unknown> | undefined;
                let start = Number(owner?.start ?? 0);
                let end = Number(owner?.end ?? 0);
                let kind = typeof owner?.kind === "string" ? owner.kind : "";
                let name = typeof owner?.name === "string" ? owner.name : "";
                if ((!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > fileLines.length) && explicitExpand) {
                  const firstLine = Number(matchesArr[0]?.line ?? 0);
                  if (Number.isInteger(firstLine) && firstLine >= 1 && firstLine <= fileLines.length) {
                    const structural = await resolveStructuralBlocks({
                      path: auth.evidence.canonicalPath,
                      text: normalizedSource,
                      timeoutMs: Math.min(250, remainingBudget()),
                      signal,
                    }).catch(() => undefined);
                    const enclosing = (structural?.blocks ?? [])
                      .filter(b => b.start <= firstLine && b.end >= firstLine && (b.end - b.start + 1) <= maxSpan)
                      .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
                    if (enclosing) {
                      start = enclosing.start;
                      end = enclosing.end;
                      kind = enclosing.kind;
                      name = enclosing.label;
                    }
                  }
                }
                if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > fileLines.length) continue;
                const span = end - start + 1;
                if (span > maxSpan) continue;
                const scopeKey = `${auth.evidence.canonicalPath}:${start}:${end}`;
                if (seenScopes.has(scopeKey)) continue;
                seenScopes.add(scopeKey);
                if (!explicitExpand) {
                  const shownSet = new Set(auth.lines);
                  let addsLines = false;
                  for (let ln = start; ln <= end; ln++) {
                    if (!shownSet.has(ln)) { addsLines = true; break; }
                  }
                  if (!addsLines) continue;
                }
                const label = [kind, name].filter(Boolean).join(" ");
                const scopeSuffix = label ? ` (lines ${start}..${end} · ${label})` : ` (lines ${start}..${end})`;
                const header = `${formatHeader(auth.path, auth.tag)}${scopeSuffix}`;
                const body = formatNumberedLines(fileLines.slice(start - 1, end), start);
                blocksToRender.push({
                  header,
                  body,
                  scopeRef: `${auth.path}:${start}..${end} ${formatHeader(auth.path, auth.tag)}`,
                  canonicalPath: auth.evidence.canonicalPath,
                  snapText: snap.text,
                  rawDigest: snap.rawDigest,
                  tag: auth.tag,
                  digest: auth.evidence.wholeFileDigest ?? "",
                  start,
                  end,
                });
              }
              if (explicitExpand) {
                const includedBlocks: string[] = [];
                for (const block of blocksToRender) {
                  const nextBlocks = [...includedBlocks, `${block.header}\n${block.body}`];
                  const section = `\n\nExpanded enclosing scopes (edit-ready):\n${nextBlocks.join("\n\n")}`;
                  if (count(`${text}${section}`) <= maxTokens) {
                    includedBlocks.push(`${block.header}\n${block.body}`);
                    let entry = expandedCredits.find(item => item.canonicalPath === block.canonicalPath);
                    if (!entry) {
                      entry = {
                        canonicalPath: block.canonicalPath,
                        text: block.snapText,
                        rawDigest: block.rawDigest,
                        tag: block.tag,
                        digest: block.digest,
                        lines: new Set<number>(),
                      };
                      expandedCredits.push(entry);
                    }
                    for (let ln = block.start; ln <= block.end; ln++) entry.lines.add(ln);
                  }
                }
                if (includedBlocks.length > 0) {
                  text = `${text}\n\nExpanded enclosing scopes (edit-ready):\n${includedBlocks.join("\n\n")}`;
                }
              } else if (blocksToRender.length > 0) {
                const hintLine = `\nRead/edit scope: ${blocksToRender.map(b => b.scopeRef).join(", ")}`;
                if (count(`${text}${hintLine}`) <= maxTokens) {
                  text = `${text}${hintLine}`;
                }
              }
            }
          }
          appliedConnections = undefined;
          if (connectionsFooter && count(`${text}${connectionsFooter}`) <= maxTokens) {
            text = `${text}${connectionsFooter}`;
            appliedConnections = resolvedConnections;
          }
          // Concise <=2-line ambient `[Graph]` footer on single-identifier `grep("SymbolName")`
          // surfacing runtime prod callers (highlighting barrel/re-export/value-ref callers literal
          // grep missed!) + interface implementations from warm `graph.sqlite`.
          const graphPatternSymbol = extractFlowSymbolFromPattern(authoredPattern);
          if (
            route === "matches"
            && !continuation
            && !explicitFilesOnly
            && returned > 0
            && Boolean(graphPatternSymbol)
            && remainingBudget() > 40
          ) {
            try {
              const graphSym = graphPatternSymbol!;
              const groups = nativeRecords(output.structured.data.groups);
              const matchedRelPaths = new Set<string>();
              const defCandidates: string[] = [];
              const fallbackCandidates: string[] = [];
              const isTestFile = (p: string) => /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:\.|_)(?:test|spec)\.[^.]+$|_test\.go$/i.test(p);
              const escPat = graphSym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const defLineRe = new RegExp(
                `(?:^|[;{\\s])(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:async\\s+)?(?:pub(?:\\([^)]*\\))?\\s+)?(?:`
                + `(?:function\\s*\\*?|class|interface|type|struct|trait|enum|fn|def|func)\\s+${escPat}\\b`
                + `|(?:const|let|var)\\s+${escPat}\\b\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:\\(|function\\b)`
                + `)`,
              );
              for (const g of groups) {
                if (typeof g.path !== "string") continue;
                const rel = compactGrepPath(g.path, sourceRoot);
                if (!rel) continue;
                matchedRelPaths.add(rel);
                if (isTestFile(rel)) continue;
                const ownerName = typeof (g.owner as any)?.name === "string" ? String((g.owner as any).name) : "";
                const matchesArr = nativeRecords(g.matches);
                const hasDefLine = ownerName === graphSym
                  || matchesArr.some(m => typeof m.text === "string" && defLineRe.test(m.text));
                if (hasDefLine && !defCandidates.includes(rel)) defCandidates.push(rel);
                else if (!fallbackCandidates.includes(rel)) fallbackCandidates.push(rel);
              }
              const probeFiles = [...defCandidates, ...fallbackCandidates].slice(0, 6);
              let cachedRepoFiles: number | undefined;
              if (probeFiles.length > 0 && isSafeGraphSyncRoot(sourceRoot) && remainingBudget() > 60) {
                const st0 = await graphSyncWithPiNav({ root: sourceRoot, statusOnly: true, timeoutMs: 40, signal }).catch(() => undefined);
                cachedRepoFiles = st0 && "files" in st0 && typeof st0.files === "number" ? st0.files : 0;
                if (cachedRepoFiles === 0 && remainingBudget() > 250 && !signal?.aborted) {
                  const synced = await graphSyncWithPiNav({ root: sourceRoot, timeoutMs: Math.min(1_500, remainingBudget() - 80), signal }).catch(() => undefined);
                  cachedRepoFiles = synced && "totalFiles" in synced && typeof synced.totalFiles === "number"
                    ? synced.totalFiles
                    : synced && "files" in synced && typeof synced.files === "number"
                      ? synced.files
                      : 0;
                }
              }
              const runtimeCallers: Array<{ path: string; line: number; edgeKind: string; missed: boolean }> = [];
              const seenCallerKeys = new Set<string>();
              const implList: Array<{ path: string; symbol: string; line: number }> = [];
              const seenImplKeys = new Set<string>();
              let totalGraphCallers = 0;
              let primaryHubRel: string | undefined;
              let bestCallers = 0;
              for (const probeRel of probeFiles) {
                const budget = Math.min(120, remainingBudget());
                if (budget <= 20) break;
                const gRes = await graphQueryWithPiNav<{
                  found?: boolean;
                  callers?: Array<{ path: string; line: number; role?: string; edgeKind?: string }>;
                  totalCallers?: number;
                  implements?: Array<{ direction?: string; path: string; symbol?: string | null; line?: number }>;
                }>({
                  root: sourceRoot,
                  op: "refs",
                  target: `${probeRel}:${graphSym}`,
                  limit: 15,
                  onePerFile: true,
                  runtimeOnly: true,
                  timeoutMs: budget,
                  signal,
                });
                if (!gRes?.ready || !gRes.found) continue;
                let fileProdCallers = 0;
                for (const c of (gRes.callers ?? [])) {
                  if (!c.path || c.path === probeRel) continue;
                  const ek = String(c.edgeKind ?? "calls");
                  if (ek === "type_import" || ek === "type_reexport" || ek === "type_ref") continue;
                  if (c.role && c.role !== "prod") continue;
                  if (isTestFile(c.path)) continue;
                  fileProdCallers++;
                  const cKey = `${c.path}:${c.line}`;
                  if (seenCallerKeys.has(cKey)) continue;
                  seenCallerKeys.add(cKey);
                  runtimeCallers.push({
                    path: c.path,
                    line: Number(c.line ?? 0),
                    edgeKind: ek,
                    missed: !matchedRelPaths.has(c.path),
                  });
                }
                const fileEffectiveCallers = fileProdCallers > 0
                  ? Math.max(fileProdCallers, typeof gRes.totalCallers === "number" ? gRes.totalCallers : 0)
                  : 0;
                if (fileEffectiveCallers > bestCallers) {
                  bestCallers = fileEffectiveCallers;
                  primaryHubRel = probeRel;
                }
                if (fileEffectiveCallers > totalGraphCallers) {
                  totalGraphCallers = fileEffectiveCallers;
                }
                let fileImpls = 0;
                for (const imp of (gRes.implements ?? [])) {
                  if (!imp.path) continue;
                  fileImpls++;
                  const sym = String(imp.symbol ?? "").trim();
                  const iKey = `${imp.path}:${sym}:${imp.line ?? 0}`;
                  if (seenImplKeys.has(iKey)) continue;
                  seenImplKeys.add(iKey);
                  implList.push({ path: imp.path, symbol: sym, line: Number(imp.line ?? 0) });
                }
                if (!primaryHubRel && fileImpls >= 2) {
                  primaryHubRel = probeRel;
                }
              }
              runtimeCallers.sort((a, b) =>
                Number(b.missed) - Number(a.missed)
                || Number(b.edgeKind === "value_ref" || b.edgeKind === "reexports") - Number(a.edgeKind === "value_ref" || a.edgeKind === "reexports")
                || a.path.localeCompare(b.path),
              );
              const graphLines: string[] = [];
              if (runtimeCallers.length > 0) {
                const shown = runtimeCallers.slice(0, 4).map(c => {
                  const loc = c.line > 0 ? `${c.path}:${c.line}` : c.path;
                  if (c.missed) return `${loc} [${c.edgeKind}, missed by literal grep]`;
                  if (c.edgeKind === "value_ref" || c.edgeKind === "reexports") return `${loc} [${c.edgeKind}]`;
                  return loc;
                });
                const more = runtimeCallers.length > 4 ? ` (+${runtimeCallers.length - 4} more)` : "";
                graphLines.push(`[Graph] ${graphSym} prod callers (${runtimeCallers.length}): ${shown.join(", ")}${more}`);
              }
              if (implList.length > 0) {
                const shownImpls = implList.slice(0, 4).map(imp => {
                  const loc = imp.line > 0 ? `${imp.path}:${imp.line}` : imp.path;
                  return imp.symbol ? `${imp.symbol} (${loc})` : loc;
                });
                const moreImpls = implList.length > 4 ? ` (+${implList.length - 4} more)` : "";
                graphLines.push(`[Graph] ${graphSym} implementations (${implList.length}): ${shownImpls.join(", ")}${moreImpls}`);
              }
              // Precision Blast-Radius Hub Cue: strictly on multi-file repos (>20 files) with real non-trivial fan-out
              // exceeding inline matches (`prodCallers >= 3 || siblingImpls >= 2`) — 0 cues on leaf helpers or <=20-file repos.
              const effectiveProdCallers = Math.max(runtimeCallers.length, totalGraphCallers);
              const hasUnshownFanOut = runtimeCallers.some(c => c.missed) || effectiveProdCallers > matchedRelPaths.size || implList.length >= 2;
              if (primaryHubRel && (effectiveProdCallers >= 3 || implList.length >= 2) && hasUnshownFanOut && remainingBudget() > 25) {
                let repoFiles = cachedRepoFiles;
                if (repoFiles === undefined) {
                  const st = await graphSyncWithPiNav({ root: sourceRoot, statusOnly: true, timeoutMs: 25, signal }).catch(() => undefined);
                  repoFiles = st && "files" in st && typeof st.files === "number" ? st.files : 0;
                }
                if (repoFiles > 20) {
                  const cueParts: string[] = [];
                  if (effectiveProdCallers >= 3) cueParts.push(`${effectiveProdCallers} callers`);
                  if (implList.length >= 2) cueParts.push(`${implList.length} peers`);
                  if (cueParts.length > 0) {
                    graphLines.push(`[Graph: ${cueParts.join(", ")} -> Flow: refs(${JSON.stringify(`${primaryHubRel}::${graphSym}`)})]`);
                  }
                }
              }
              if (graphLines.length > 0) {
                const graphFooter = `\n\n${graphLines.slice(0, 3).join("\n")}`;
                if (count(`${text}${graphFooter}`) <= maxTokens) {
                  text = `${text}${graphFooter}`;
                }
              }
            } catch {
              // Best-effort ambient [Graph] footer never blocks or fails grep.
            }
          }
          const status = coverageComplete && (returned > 0 || replacementComplete) ? "success" : "warning";
          const artifacts = [...authority.authorities.map(item => `[${item.path}#${item.tag}]`), ...exactProof.artifacts];
          remainingBudget();
          const envelope = harnessEnvelope({
            status,
            summary: fileInspection
              ? replacementComplete ? "File inspection returned its bounded source evidence." : "File inspection is partial; retained evidence and coverage limits remain explicit."
              : returned > 0
                ? replacementComplete ? "Exact search completed." : "Exact search returned a stable page with continuation or bounded omissions."
                : replacementComplete ? "Exact search completed with zero matches in its reported scope." : "Exact search returned no complete replacement set.",
            next_actions: literalRegexTokenZero ? ["If regex semantics were intended, retry once with syntax:'regex'; otherwise keep the literal zero as executed evidence."] : [],
            artifacts: [...new Set(artifacts)],
            diagnostics: [...(output.structured.diagnostics ?? []), ...(literalRegexTokenZero ? ["literal_zero_contains_regex_looking_tokens"] : []), ...(exactProof.reason ? [`source_proof=${exactProof.reason}`] : [])],
          });
          const rankedDocsEligible = !preparedUnavailable && !continuation && route === "ranked"
            && !["literal", "regex"].includes(resolvedSyntax)
            && nativeArgs.visibility !== "all"
            && !(Array.isArray(nativeArgs.glob) ? nativeArgs.glob.length : nativeArgs.glob)
            && ["symbol", "fuzzy", "file"].includes(String(output.structured.data.kind));
          const attach = rankedDocsEligible && !usedCompactRanked;
          // For natural-language `ranked` queries rendered via `usedCompactRanked`, blend 0–2
          // relevance-gated QMD doc/ADR sections (never forcing low-similarity noise, never
          // touching `[EXHAUSTIVE]` `matches`).
          if (rankedDocsEligible && usedCompactRanked && authoredPattern.trim().length >= 3 && remainingBudget() > 150) {
            try {
              const noAutoSetup = /^(1|true|yes)$/i.test(String(process.env.PI_NAV_NO_AUTO_SETUP ?? ""));
              let docsCtx = await resolveProjectDocsContext(sourceRoot);
              let autoIndexIfMissing = false;
              if (docsCtx.status === "unavailable" && docsCtx.reason === "docs_lane_disabled" && !docsCtx.explicitlyDisabled && !noAutoSetup) {
                docsCtx = resolveAutoDocsContext(sourceRoot, sourceRoot, process.env);
                autoIndexIfMissing = true;
              } else if (docsCtx.status === "ready" && !noAutoSetup) {
                autoIndexIfMissing = true;
              }
              if (docsCtx.status === "ready") {
                const docsBudget = Math.min(1_500, Math.floor(remainingBudget() / 2));
                const docsSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(Math.max(100, docsBudget))]);
                const qmdOut = await searchDocsWithQmd(authoredPattern, {
                  ...docsCtx.options,
                  autoIndexIfMissing,
                  limit: 6,
                  signal: docsSignal,
                  callNative: callWithinDeadline,
                }).catch(() => undefined);
                const STOP_WORDS = new Set([
                  "the", "and", "for", "with", "how", "does", "from", "that", "this", "what",
                  "where", "when", "into", "are", "not", "can", "use", "used", "using", "why",
                  "about", "which", "there", "their", "have", "has", "been", "being", "will",
                ]);
                const queryTokens = [...new Set(
                  authoredPattern
                    .toLowerCase()
                    .split(/[^a-z0-9_]+/)
                    .filter(tok => tok.length >= 3 && !STOP_WORDS.has(tok)),
                )];
                const alreadyShown = new Set(compactRankedCredits.map(c => c.canonicalPath));
                const selectedDocs: Array<{ selector: string; lineRange: string; snippet: string; badge?: string }> = [];
                const seenDocPaths = new Set<string>();
                for (const item of (qmdOut?.results ?? []) as Array<any>) {
                  if (selectedDocs.length >= 2) break;
                  const rawDocPath = String(item?.doc_path ?? "");
                  if (!rawDocPath) continue;
                  const absDoc = resolve(docsCtx.docsRoot, rawDocPath);
                  if (alreadyShown.has(absDoc)) continue;
                  const relDoc = compactGrepPath(absDoc, sourceRoot);
                  if (seenDocPaths.has(relDoc)) continue;
                  const isMetaDoc = /(?:^|\/)(?:AGENTS|CONTRIBUTING|CHANGELOG|CODE_OF_CONDUCT|SECURITY|LICENSE)\.md$/i.test(relDoc);
                  if (isMetaDoc && !authoredPattern.toLowerCase().includes(relDoc.split("/").pop()!.replace(/\.md$/i, "").toLowerCase())) {
                    continue;
                  }
                  const snippetRaw = String(item?.project_navigation?.qmd?.snippet ?? item?.snippet ?? "").replace(/\s+/g, " ").trim();
                  const titleRaw = String(item?.title ?? "").trim();
                  const selectorRaw = String(item?.selector ?? "");
                  const haystack = `${relDoc} ${titleRaw} ${selectorRaw} ${snippetRaw}`.toLowerCase();
                  let matchedTokens = 0;
                  for (const tok of queryTokens) {
                    const stem = tok.length >= 6 ? tok.slice(0, 5) : tok;
                    if (haystack.includes(tok) || haystack.includes(stem)) matchedTokens++;
                  }
                  const coverage = queryTokens.length > 0 ? matchedTokens / queryTokens.length : 0;
                  const score = Number(item?.score ?? item?.project_navigation?.qmd?.score ?? 0);
                  const isAdrOrDesign = /(?:^|\/)(?:adr|decisions?|architecture|rfcs?|design)\//i.test(relDoc) || /adr/i.test(relDoc);
                  const passesGate = queryTokens.length === 0
                    ? score >= 0.5
                    : (matchedTokens >= 2 || (queryTokens.length <= 2 && matchedTokens >= 1) || (isAdrOrDesign && matchedTokens >= 1 && score >= 0.3))
                      && coverage >= 0.25;
                  if (!passesGate) continue;
                  if (!snippetRaw && !titleRaw) continue;
                  seenDocPaths.add(relDoc);
                  const startLine = Number(item?.start_line ?? 0);
                  const endLine = Number(item?.end_line ?? startLine);
                  const readSel = selectorRaw && selectorRaw !== "@preamble"
                    ? `${relDoc}::${selectorRaw}`
                    : startLine > 0 ? `${relDoc}:${startLine}..${Math.max(startLine, endLine)}` : relDoc;
                  const lineRange = startLine > 0 ? `L${startLine}..L${Math.max(startLine, endLine)}` : "";
                  const preview = (snippetRaw || titleRaw).slice(0, 180);
                  const isWebHit = item?.origin === "web_cache"
                    || item?.project_navigation?.qmd?.origin === "web_cache"
                    || Boolean(item?.untrusted_web)
                    || isWebCacheDocPath(relDoc);
                  const badge = isWebHit
                    ? String(item?.untrusted_badge ?? item?.project_navigation?.qmd?.untrusted_badge ?? formatUntrustedWebBadge(item?.source_url ?? item?.project_navigation?.qmd?.source_url, relDoc))
                    : undefined;
                  selectedDocs.push({ selector: readSel, lineRange, snippet: preview, ...(badge ? { badge } : {}) });
                }
                if (selectedDocs.length > 0) {
                  const docLines = [
                    "Docs / ADRs (QMD · relevance-gated):",
                    ...selectedDocs.map(d => `- ${d.badge ? `${d.badge} ` : ""}${d.selector}${d.lineRange ? ` (${d.lineRange})` : ""}: ${d.snippet}`),
                  ];
                  const docsBlock = `\n\n${docLines.join("\n")}`;
                  if (count(`${text}${docsBlock}`) <= maxTokens) {
                    text = `${text}${docsBlock}`;
                  }
                }
              }
            } catch {
              // Best-effort QMD doc blending never blocks or fails ranked grep.
            }
          }
          // All model-facing additions, including input repairs, precede the exact count.
          const normalized = withToolCallNormalizations({ content: [{ type: "text", text }], details: {} as Record<string, unknown> }, normalizations, true);
          const baselineText = normalized.content[0]!.text;
          const safeStructuredForBaseline = compactNativeStructuredForResult(output.structured);
          let baseline = nativeToolResult(baselineText, safeStructuredForBaseline, envelope, normalized.details);
          if (route === "matches" && baseline.details.envelope.status === "error") {
            const summaryFallback = buildOversizedMatchesSummaryFallback({
              pattern: authoredPattern,
              rawText: output.text,
              nativeData: output.structured.data,
              sourceRoot,
              maxTokens,
              countTokens: count,
              caseInsensitive: params.case === "insensitive",
              cursor: appliedBucketCursor ?? (typeof output.structured.data?.cursor === "string" ? output.structured.data.cursor : undefined),
            });
            if (summaryFallback) {
              const fbStructured = compactNativeStructuredForResult({
                ...output.structured,
                data: {
                  ...output.structured.data,
                  groups: summaryFallback.groups,
                  matches: summaryFallback.matches,
                  branchCounts: summaryFallback.branchCounts,
                  ...(summaryFallback.cursor ? { cursor: summaryFallback.cursor } : {}),
                },
                completeness: { ...output.structured.completeness, complete: false, reason: "budget" },
              });
              baseline = nativeToolResult(
                summaryFallback.text,
                fbStructured,
                harnessEnvelope({
                  status: "warning",
                  summary: `Exact search exceeded output safety ceiling; returning bounded [SELECTED] per-file${summaryFallback.branchCounts ? " & per-branch" : ""} summary.`,
                  next_actions: ["Narrow by branch, paths, or glob."],
                  artifacts: [],
                  diagnostics: [...(output.structured.diagnostics ?? []), "matches_safety_ceiling_summary"],
                }),
                normalized.details,
              );
            }
          }
          let result = baseline;
          const keyContext: string[] = [];
          if (route === "matches" && baseline.details.envelope.status !== "error") {
            for (const certified of authority.authorities) {
              const source = authority.sourceSnapshots.find(item => item.canonicalPath === certified.evidence.canonicalPath);
              if (!source) continue;
              const rows = nativeRecords(output.structured.data.groups)
                .filter(group => typeof group.path === "string" && [certified.evidence.path, certified.evidence.canonicalPath].includes(resolve(sourceRoot, group.path)))
                .flatMap(group => nativeRecords(group.matches))
                .flatMap(row => typeof row.text === "string" && !row.textClipped && certified.evidence.rows.some(shown => shown.line === row.line && shown.text === row.text)
                  ? [{ line: Number(row.line), text: row.text, spans: nativeRecords(row.spans).flatMap(span =>
                    typeof span.startByte === "number" && typeof span.endByte === "number" ? [{ startByte: span.startByte, endByte: span.endByte }] : []) }] : []);
              const labels = structuredMatchContext(source.text, extname(source.canonicalPath), rows);
              if (labels.length) keyContext.push(`${JSON.stringify(certified.path)}\n${labels.map(label => `  L${label.line}: ${label.path}`).join("\n")}`);
            }
            if (keyContext.length) {
              result = nativeToolResult(`${baselineText}\n\nSyntactic key context (matched rows only; aliases not expanded)\n${keyContext.join("\n")}`,
                safeStructuredForBaseline, envelope, normalized.details);
              if (result.details.envelope.status === "error") result = nativeToolResult(`${baselineText}\n\nStructured key context withheld by the output byte guard; exact matches retained.`, safeStructuredForBaseline, envelope, normalized.details);
            }
          }
          let commitAttachment: (() => void) | undefined;
          let requiredTokens: number | undefined;
          if (attach && baseline.details.envelope.status !== "error") {
            const optionalBudget = Math.floor(Math.max(0, deadline - performance.now()) / 2);
            const attachment = await capturedGrepReference({ ...output, sourceRoot }, { root: sourceRoot }, evidence, callWithinDeadline, optionalBudget, signal,
              docsSignal => searchDocumentation(sourceRoot, authoredPattern, docsSignal));
            const nativeFocus = output.structured.data.focus as Record<string, any> | undefined;
            const requestedEvidence = (nativeArgs.focus as { evidence?: string | string[] } | undefined)?.evidence;
            const documentationRequested = (Array.isArray(requestedEvidence) ? requestedEvidence : [requestedEvidence]).includes("documentation");
            let delivered = false;
            let withoutReceipt: ReturnType<typeof nativeToolResult> | undefined;
            for (const variant of attachment.fallbacks ? [attachment, ...attachment.fallbacks] : [attachment]) {
              const variantStructured = variant.kind && nativeFocus ? { ...safeStructuredForBaseline, data: { ...safeStructuredForBaseline.data,
                focus: { ...nativeFocus, evidenceStatus: { ...nativeFocus.evidenceStatus,
                  documentation: variant.kind === "association" ? "source-verified authored association; prose unverified" : "source-verified document lead; code association unverified" } } } } : safeStructuredForBaseline;
              const variantBaseline = variant.kind ? baselineText.split("\n").filter(line => !line.startsWith("Requested documentation evidence unavailable:")).join("\n") : baselineText;
              const variantText = `${variantBaseline}\n\n${variant.text}`;
              const raw = nativeToolResult(variantText, variantStructured, envelope, normalized.details);
              const rawTokens = count(variantText);
              if (documentationRequested && variant === attachment && variant.kind === "association" && rawTokens > maxTokens) {
                requiredTokens = rawTokens;
              }
              if (raw.details.envelope.status === "error" || rawTokens > maxTokens) continue;
              // Keep it only if no independently certified variant fits.
              withoutReceipt = raw;
              if (variant.evidence.length) {
                try {
                  const prepared = await prepareSourceAuthority({ cwd: effectiveCwd, nativeText: "", evidence: variant.evidence,
                    sourceSnapshots: variant.sourceSnapshots, signal: variant.signal,
                    callNative: async () => { throw new Error("Captured authored-reference certification cannot fetch source proof"); } });
                  const certified = nativeToolResult(`${raw.content[0].text}${prepared.text}`, variantStructured, envelope, normalized.details);
                  if (documentationRequested && variant === attachment && count(certified.content.map(part => part.text).join("\n")) > maxTokens) {
                    requiredTokens = count(certified.content.map(part => part.text).join("\n"));
                  }
                  if (certified.details.envelope.status !== "error" && count(certified.content.map(part => part.text).join("\n")) <= maxTokens) {
                    result = certified;
                    commitAttachment = prepared.commit;
                    delivered = true;
                    break;
                  }
                } catch {
                  // Captured evidence remains useful without an edit-authority receipt.
                }
              }
              if (!variant.evidence.length) { result = raw; delivered = true; break; }
            }
            if (!delivered) {
              const limited = nativeToolResult(`${baselineText}\n\nDocumentation attachment withheld by the final output allowance; no documentation rows credited.`, safeStructuredForBaseline, envelope, normalized.details);
              result = withoutReceipt ?? (limited.details.envelope.status === "error" ? baseline : limited);
            }
          }
          const commitBaseline = async () => {
            await validateRankedCorpus(admittedOutput, callWithinDeadline, { signal, timeoutMs: remainingBudget() });
            remainingBudget();
            if (!usedCompactRanked) {
              if (collapsedTailPaths.size === 0) {
                authority.commit();
              } else {
                for (const item of authority.authorities) {
                  if (isCollapsedTailAuth(item.path, item.evidence.canonicalPath)) continue;
                  const snap = authority.sourceSnapshots.find(s => s.canonicalPath === item.evidence.canonicalPath);
                  if (snap) snapshots.recordTrustedProof(item.evidence.canonicalPath, snap.text, snap.rawDigest, item.lines);
                }
              }
            }
            exactProof.commit();
            for (const exp of expandedCredits) {
              snapshots.recordTrustedProof(exp.canonicalPath, exp.text, exp.rawDigest, exp.lines, undefined, exp.clippedLines);
            }
            const mergedByPath = new Map<string, { canonicalPath?: string; tag: string; digest?: string; lines: Set<number> }>();
            const addCredit = (canonicalPath: string | undefined, tag: string, digest: string | undefined, lines: Iterable<number>) => {
              const key = `${canonicalPath ?? ""}\0${tag}`;
              let existing = mergedByPath.get(key);
              if (!existing) {
                existing = { canonicalPath, tag, digest, lines: new Set<number>() };
                mergedByPath.set(key, existing);
              }
              for (const ln of lines) existing.lines.add(ln);
            };
            if (!usedCompactRanked) {
              for (const item of authority.authorities) {
                if (isCollapsedTailAuth(item.path, item.evidence.canonicalPath)) continue;
                addCredit(item.evidence.canonicalPath, item.tag, item.evidence.wholeFileDigest, item.lines);
              }
            }
            for (const exp of expandedCredits) addCredit(exp.canonicalPath, exp.tag, exp.digest, exp.lines);
            for (const item of exactProof.seen ?? []) addCredit(item.canonicalPath, item.tag, item.digest, item.lines);
            credited = [...mergedByPath.values()].map(item => ({
              canonicalPath: item.canonicalPath,
              tag: item.tag,
              digest: item.digest,
              intervals: intervalsFromLineNumbers([...item.lines].sort((a, b) => a - b)),
            }));
          };
          const withoutOptionalContext = attach || keyContext.length ? nativeToolResult(`${baselineText}\n\n${attach
            ? "Documentation attachment not delivered within this reply's allowance. Use docs_search with the original question; the code cursor does not page this attachment."
            : "Structured key context withheld within this reply's allowance; exact matches retained."}`,
            safeStructuredForBaseline, { ...envelope, status: "warning" }, normalized.details) : undefined;
          return { result, count, requiredTokens, withoutOptionalContext, commitBaseline, commit: async () => {
            await commitBaseline();
            try { commitAttachment?.(); } catch { /* Optional authority never enlarges the checked reply. */ }
          }, condenseMeta: route === "matches" ? {
            baseText: baselineText,
            sourceRoot,
            roleFileMeta,
            nativeTailCursor: typeof output.structured.data?.cursor === "string" && output.structured.data.cursor
              ? output.structured.data.cursor
              : undefined,
            isMatchesComplete,
            output,
            authority,
            normalizedDetails: normalized.details,
            envelope,
          } : undefined };
        };
        const fit = async (initial: NativeOutput, preparedUnavailable = false) => {
          let candidate = initial;
          const matches = route === "matches";
          let allowance = matches ? (inCodemode ? 256_000 : MATCHES_RENDER_BYTES) : clampRankedRenderAllowance(maxTokens);
          const origin = matches ? initial.matchesRenderCursor : initial.rankedRenderCursor;
          const preparationDiagnostics = initial.structured.diagnostics.filter(diagnostic => diagnostic.startsWith("Prepared connections unavailable:"));
          let codeOnly: { result: ReturnType<typeof nativeToolResult>; commit: () => Promise<void> } | undefined;
          let fittingAttachment: typeof codeOnly;
          const maxRefits = matches ? 8 : 1;
          let lastOverBudget: { result: ReturnType<typeof nativeToolResult>; count: (text: string) => number } | undefined;
          let lastOverBudgetMatches: {
            count: (text: string) => number;
            condenseMeta: NonNullable<Awaited<ReturnType<typeof finish>>["condenseMeta"]>;
          } | undefined;
          for (let attempt = 0; attempt <= maxRefits; attempt++) {
            // A refused private projection is not a zero-hit result or delivered
            // source-free evidence, and says nothing about the normal page allowance.
            const boundedWithheld = !matches && !!origin && candidate.rankedRenderCursor === origin
              && !!candidate.rankedRenderUnavailable && candidate.structured.completeness?.complete === false
              && candidate.structured.completeness.reason === "budget" && candidate.structured.completeness.returned === 0
              && candidate.structured.data.cursor == null && nativeRecords(candidate.structured.data.sourceRows).length === 0
              && nativeRecords(candidate.structured.data.matches).length === 0
              && !candidate.structured.data.fileFactsReturned && !candidate.structured.data.indexedFileFactsReturned;
            const prepared = await finish(candidate, preparedUnavailable);
            const tokens = Math.max(prepared.count(prepared.result.content.map(part => part.text).join("\n")), prepared.requiredTokens ?? 0);
            remainingBudget();
            if (!boundedWithheld && prepared.withoutOptionalContext && prepared.withoutOptionalContext.details.envelope.status !== "error"
              && prepared.count(prepared.withoutOptionalContext.content.map(part => part.text).join("\n")) <= maxTokens) {
              // Keep the richest fitting code fallback if requested documentation cannot fit.
              codeOnly ??= { result: prepared.withoutOptionalContext, commit: prepared.commitBaseline };
            }
            if (prepared.requiredTokens && prepared.result.details.envelope.status !== "error"
              && prepared.count(prepared.result.content.map(part => part.text).join("\n")) <= maxTokens) {
              fittingAttachment ??= { result: prepared.result, commit: prepared.commit };
            }
            if (tokens <= maxTokens) {
              if (boundedWithheld && (fittingAttachment || codeOnly)) {
                const fallback = (fittingAttachment ?? codeOnly)!;
                await fallback.commit(); return { result: fallback.result, boundedWithheld: false };
              }
              // finish's error result is an output-byte guard, not a safety refusal;
              // admission, source, origin and deadline exceptions still propagate.
              const outputWithheld = prepared.result.details.envelope.status === "error";
              if (!boundedWithheld && !outputWithheld) await prepared.commit();
              return { result: prepared.result, boundedWithheld: boundedWithheld || outputWithheld };
            }
            if (!matches && !boundedWithheld && prepared.result.details.envelope.status !== "error") {
              lastOverBudget = { result: prepared.result, count: prepared.count };
            }
            if (matches && !boundedWithheld && prepared.condenseMeta && prepared.result.details.envelope.status !== "error") {
              lastOverBudgetMatches = { count: prepared.count, condenseMeta: prepared.condenseMeta };
            }
            if (!origin || allowance === 1 || attempt === maxRefits) break;
            const usedAllowance = matches ? Math.min(allowance, Buffer.byteLength(candidate.text, "utf8")) : allowance;
            const targetTokens = matches ? maxTokens - 64 : Math.max(800, maxTokens - 1_500);
            allowance = Math.max(1, Math.min(allowance - 1, Math.floor(usedAllowance * targetTokens / tokens)));
            candidate = await callWithinDeadline({ root: initial.sourceRoot ?? root, operation: "pi_nav_search",
              args: matches ? { renderMatches: origin, matchesRenderBytes: allowance }
                : { renderRanked: origin, rankedRenderAllowance: clampRankedRenderAllowance(allowance),
                  ...(initial.corpusAdmission ? { corpusAdmission: initial.corpusAdmission } : {}) },
              signal, precomputedAdmission: initial.corpusAdmission });
            if ((matches ? candidate.matchesRenderCursor : candidate.rankedRenderCursor) !== origin) {
              throw new Error(`[pi-nav:malformed_output] ${route} fitting changed its original progress handle`);
            }
            // A render-only retry cannot rediscover why preparation failed.
            // Keep that reason, not just the cursor's generic live-only notice.
            if (preparationDiagnostics.length && !candidate.structured.data.analysis) {
              const generic = "Prepared connections unavailable in this retained live capture; no new search or enrichment was run.";
              const missing = preparationDiagnostics.filter(diagnostic => !candidate.structured.diagnostics.includes(diagnostic));
              // Preserve the output's non-enumerable admission guards.
              candidate.text = [...candidate.text.split("\n").filter(line => line !== generic), ...missing].join("\n");
              candidate.structured = { ...candidate.structured, diagnostics: [...candidate.structured.diagnostics.filter(diagnostic => diagnostic !== generic), ...missing] };
            }
          }
          if (fittingAttachment) { await fittingAttachment.commit(); return { result: fittingAttachment.result, boundedWithheld: false }; }
          if (codeOnly) { await codeOnly.commit(); return { result: codeOnly.result, boundedWithheld: false }; }
          // After at most 1 native refit in ranked mode, deterministically truncate
          // trailing lines/sections when still moderately over the 4,000-token cap
          // (only when no liveFallback is waiting and real ranked output exists).
          if (!matches && origin && !output.liveFallback && lastOverBudget) {
            const truncated = truncateRankedTextToBudget(
              lastOverBudget.result.content.map(part => part.text).join("\n"),
              lastOverBudget.count,
              maxTokens,
            );
            if (truncated !== undefined) {
              const boundedResult = {
                ...lastOverBudget.result,
                content: [{ type: "text" as const, text: truncated }],
              };
              return { result: boundedResult, boundedWithheld: false };
            }
          }
          // Adaptive matches condensing: NEVER throw away real matches on the whole-reply token ceiling!
          // Preserves fail-closed behavior for opaque/unparseable payloads with 0 file groups.
          if (matches && lastOverBudgetMatches) {
            const meta = lastOverBudgetMatches.condenseMeta;
            const condensed = condenseMatchesTextToTokenBudget({
              text: meta.baseText,
              query: authoredPattern,
              sourceRoot: meta.sourceRoot,
              fileMeta: meta.roleFileMeta,
              nativeTailCursor: meta.nativeTailCursor,
              isNativeComplete: meta.isMatchesComplete,
              maxTokens,
              countTokens: lastOverBudgetMatches.count,
            });
            if (condensed && lastOverBudgetMatches.count(condensed.text) <= maxTokens) {
              appliedBucketCursor = condensed.bucketCursor;
              const shownCredit: Array<{ canonicalPath?: string; tag: string; digest?: string; intervals: Array<{ start: number; end: number }> }> = [];
              for (const [relPath, lineNums] of condensed.shownLinesByPath) {
                if (lineNums.length === 0) continue;
                const item = meta.authority.authorities.find(a =>
                  a.path === relPath || (a.evidence.canonicalPath ? compactGrepPath(a.evidence.canonicalPath, meta.sourceRoot) === relPath : false),
                );
                const canonPath = item?.evidence.canonicalPath;
                if (!item || !canonPath) continue;
                const snap = meta.authority.sourceSnapshots.find(s => s.canonicalPath === canonPath);
                if (snap) {
                  snapshots.recordTrustedProof(canonPath, snap.text, snap.rawDigest, lineNums);
                  shownCredit.push({
                    canonicalPath: canonPath,
                    tag: item.tag,
                    digest: item.evidence.wholeFileDigest,
                    intervals: intervalsFromLineNumbers([...new Set(lineNums)].sort((a, b) => a - b)),
                  });
                }
              }
              credited = shownCredit;
              const condensedStructured = {
                ...meta.output.structured,
                data: {
                  ...meta.output.structured.data,
                  ...(condensed.bucketCursor ? { cursor: condensed.bucketCursor } : {}),
                },
                completeness: {
                  ...meta.output.structured.completeness,
                  complete: false,
                },
              };
              const condensedResult = nativeToolResult(
                condensed.text,
                compactNativeStructuredForResult(condensedStructured),
                harnessEnvelope({
                  status: "warning",
                  summary: `Exact search condensed to fit ${maxTokens.toLocaleString("en-US")}-token ceiling (${condensed.shownFiles}/${condensed.totalFiles} files shown; continuation cursor attached).`,
                  next_actions: condensed.bucketCursor ? [`Continue with grep({ cursor: ${JSON.stringify(condensed.bucketCursor)} }) to inspect remaining files.`] : [],
                  artifacts: [],
                  diagnostics: [...(meta.output.structured.diagnostics ?? []), "matches_adaptively_condensed"],
                }),
                meta.normalizedDetails,
              );
              return { result: condensedResult, boundedWithheld: false };
            }
          }
          if (matches) {
            const summaryFallback = buildOversizedMatchesSummaryFallback({
              pattern: authoredPattern,
              rawText: candidate.text,
              nativeData: candidate.structured.data,
              sourceRoot: candidate.sourceRoot ?? root,
              maxTokens,
              countTokens: grepTokenCount,
              caseInsensitive: params.case === "insensitive",
              cursor: appliedBucketCursor ?? (typeof candidate.structured.data?.cursor === "string" ? candidate.structured.data.cursor : undefined),
            });
            if (summaryFallback) {
              const fbStructured = compactNativeStructuredForResult({
                ...candidate.structured,
                data: {
                  ...candidate.structured.data,
                  groups: summaryFallback.groups,
                  matches: summaryFallback.matches,
                  branchCounts: summaryFallback.branchCounts,
                  ...(summaryFallback.cursor ? { cursor: summaryFallback.cursor } : {}),
                },
                completeness: { ...candidate.structured.completeness, complete: false, reason: "budget" },
              });
              return {
                boundedWithheld: false,
                result: nativeToolResult(
                  summaryFallback.text,
                  fbStructured,
                  harnessEnvelope({
                    status: "warning",
                    summary: `Exact search exceeded output ceiling; returning bounded [SELECTED] per-file${summaryFallback.branchCounts ? " & per-branch" : ""} summary.`,
                    next_actions: ["Narrow by branch, paths, or glob."],
                    artifacts: [],
                    diagnostics: [...(candidate.structured.diagnostics ?? []), "matches_safety_ceiling_summary"],
                  }),
                ),
              };
            }
          }
          const fitting = origin ? "Retained rendering reached its bounded fitting limit."
            : "No eligible retained rendering was available; no render-only retry was dispatched.";
          const guidance = matches ? "Restart the same audit in smaller path batches; the visible target ledger cannot be hidden to make it fit."
            : ["literal", "regex"].includes(resolvedSyntax)
              ? "Use output:'matches' for an exhaustive literal/regex audit, or narrow the requested path."
              : "Restart the original question with a more precise target or scope.";
          const label = matches ? "Matches" : "Ranked";
          return { boundedWithheld: true, result: nativeToolResult(`${label} output incomplete: the fully composed page could not be delivered within the 4,000-reference-token ${matches ? "whole-reply" : "chargeable-text"} ceiling. ${fitting} No source rows or continuation progress from the withheld output were credited. ${guidance} No recollection was performed.`,
            { schemaVersion: 1, operation: "pi_nav_search", data: {}, diagnostics: [], completeness: { complete: false, reason: "budget", returned: 0 } },
            harnessEnvelope({ status: "error", summary: `${label} fitting could not deliver a bounded page.`, next_actions: [], artifacts: [] })) };
        };
        let fitted = await fit(output);
        if (output.liveFallback && fitted.boundedWithheld) fitted = await fit(output.liveFallback, true);
        if (credited.length) Object.assign(fitted.result.details, { seen: credited });
        if (
          route === "ranked"
          && !continuation
          && rawParams?.output === undefined
          && rawParams?.target === undefined
          && resolvedSyntax !== "symbol"
          && String(fitted.result.content?.[0]?.text ?? "").includes("No additional coherent ranked source group fits")
        ) {
          return executeGrep(toolCallId, { ...(rawParams && typeof rawParams === "object" ? rawParams : {}), output: "matches" }, signal, _onUpdate, ctx);
        }
        const mode: "matches" | "ranked" = route === "matches" ? "matches" : "ranked";
        const envStatus = fitted.result.details?.envelope?.status;
        const finalText = String(fitted.result.content?.[0]?.text ?? "");
        let structuredContent;
        if (fitted.boundedWithheld || envStatus === "error") {
          structuredContent = structuredGrepError(mode, finalText);
        } else {
          const nativeStructured = fitted.result.details?.native;
          const nativeData = nativeStructured?.data ?? {};
          const completeness = nativeStructured?.completeness ?? {};
          const coverage = nativeData?.coverage as Record<string, unknown> | undefined;
          const binaryOnlySkippedFinal = mode === "matches"
            && !explicitFilesOnly
            && inspectBinaryOnlySkipped(nativeData, latestSourceRoot, explicitFileTargets).onlyBinarySkipped;
          const coverageComplete = (coverage?.complete !== false && completeness.complete !== false) || binaryOnlySkippedFinal;
          const cursor = appliedBucketCursor ?? (typeof nativeData?.cursor === "string" && nativeData.cursor ? nativeData.cursor : undefined);
          const effectiveNativeData = appliedBucketCursor ? { ...nativeData, cursor: appliedBucketCursor } : nativeData;
          const total = Number.isFinite(Number(completeness.total)) ? Number(completeness.total) : undefined;
          const returned = Number(completeness.returned ?? 0);
          const complete = mode === "matches"
            ? coverageComplete && !Boolean(coverage?.more) && !cursor
            : coverageComplete && !cursor && (total === undefined || returned >= total);
          const status: "success" | "warning" = envStatus === "warning" ? "warning" : "success";
          const inferredMatchSyntax = ((): "literal" | "regex" => {
            const nativeSyn = typeof nativeData?.resolvedSyntax === "string"
              ? nativeData.resolvedSyntax
              : typeof nativeData?.syntax === "string"
                ? nativeData.syntax
                : undefined;
            if (nativeSyn === "regex" || nativeSyn === "literal") return nativeSyn;
            const hdrMatch = /^[^\n]*Resolved:\s*(?:auto→)?(literal|regex)\b/m.exec(finalText);
            if (hdrMatch?.[1] === "regex" || hdrMatch?.[1] === "literal") return hdrMatch[1];
            return resolvedSyntax === "regex" ? "regex" : "literal";
          })();
          const softMaxMatches = typeof params?.maxEntries === "number" && Number.isFinite(params.maxEntries) && params.maxEntries >= 1
            ? Math.trunc(params.maxEntries)
            : undefined;
          const effectiveMaxMatches = softMaxMatches !== undefined
            ? (inCodemode ? Math.min(400, softMaxMatches) : softMaxMatches)
            : (inCodemode ? 400 : undefined);
          structuredContent = mode === "matches"
            ? structuredGrepMatches({
              status,
              complete,
              text: finalText,
              nativeData: effectiveNativeData,
              fileMeta: latestFileMeta,
              connections: appliedConnections,
              conceptLeads: appliedConceptLeads,
              maxMatches: effectiveMaxMatches,
              maxTextChars: inCodemode ? 8_000 : undefined,
              nativeTotal: total,
              effectiveSyntax: inferredMatchSyntax,
            })
            : structuredGrepRanked({
              status,
              complete,
              text: finalText,
              nativeData,
              rankedTargets: latestRankedTargets,
              connections: appliedConnections,
              conceptLeads: appliedConceptLeads,
              root: latestSourceRoot,
              cursor,
            });
          if (
            mode === "matches"
            && structuredContent
            && effectiveNativeData?.branchCounts
            && typeof effectiveNativeData.branchCounts === "object"
          ) {
            (structuredContent as any).branchCounts = effectiveNativeData.branchCounts;
          }
          if (
            softMaxMatches !== undefined
            && mode === "matches"
            && structuredContent
            && "matches" in structuredContent
            && Array.isArray((structuredContent as any).matches)
            && typeof (structuredContent as any).totalMatches === "number"
            && (structuredContent as any).totalMatches > softMaxMatches
          ) {
            (structuredContent as any).complete = false;
          }
        }
        const expectExpr = typeof params?.expect === "string" && params.expect.trim() ? params.expect.trim() : undefined;
        let finalResultObj = fitted.result;
        if (expectExpr) {
          const totalMatches = typeof (structuredContent as any)?.totalMatches === "number"
            ? (structuredContent as any).totalMatches
            : Array.isArray((structuredContent as any)?.matches)
              ? (structuredContent as any).matches.length
              : 0;
          const evalRes = evaluateExpectation(expectExpr, {
            tool: "grep",
            text: finalText,
            totalMatches,
          });
          finalResultObj = {
            ...fitted.result,
            content: [{ type: "text" as const, text: `${evalRes.badge}\n${finalText}` }],
          };
          structuredContent = {
            ...(structuredContent as any),
            expectation: {
              expr: evalRes.expr,
              matched: evalRes.matched,
              ...(evalRes.unverified ? { unverified: true } : {}),
              summary: evalRes.summary,
            },
          };
        }
        const finalReply = attachGitHeadShiftNotice({ ...finalResultObj, structuredContent }, root, maxTokens);
        recordLastStructuredResult("grep", rawParams, finalReply.structuredContent, params);
        return finalReply;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (
          route === "matches"
          && !continuation
          && /response_too_large/i.test(reason)
          && splitTopLevelRegexBranches(authoredPattern).length >= 2
        ) {
          const branches = splitTopLevelRegexBranches(authoredPattern).slice(0, MAX_GREP_BATCH_PATTERNS);
          const subParams: Record<string, unknown> = { ...params, patterns: branches };
          delete subParams.pattern;
          return executeGrep(`${toolCallId}-branches`, subParams, signal, _onUpdate, ctx);
        }
        const capGuidance = /response_too_large/i.test(reason)
          ? route === "matches"
            ? "\nAudit incomplete: no exact result page was delivered. Retry the cursor with contextLines:0, or restart the same audit in smaller path batches. A ranked overview cannot replace exhaustive matches."
            : route === "continuation" ? "\nNo continuation page was delivered."
              : "\nNo ranked page was delivered; see the output safety limitation above."
          : "";
        const label = route === "matches" ? "exact search" : route === "continuation" ? "search continuation" : "ranked search";
        const envelope = harnessEnvelope({ status: "error", summary: `${label} failed; no result page delivered.`, next_actions: ["Use navigation-debug if this failure is unexpected."], artifacts: [] });
        const errorResult = nativeToolResult(`ERROR: ${label} failed.\nReason: ${reason}${capGuidance}\nNo result page was delivered. No external scanner, command, PATH, or build fallback was used.`,
          { schemaVersion: 1, operation: "pi_nav_search", data: {}, completeness: { complete: false, returned: 0 }, diagnostics: [] }, envelope);
        const errorMode: "matches" | "ranked" = route === "matches" ? "matches" : "ranked";
        const finalError = grepTokenCount(errorResult.content[0].text) <= maxTokens ? errorResult
          : resultText(`ERROR: ${label} failed. The detailed diagnostic was withheld because it exceeds the 4,000-reference-token reply ceiling. No result page or continuation progress was delivered. No external scanner, command, PATH, or build fallback was used.`, envelope);
        return { ...finalError, structuredContent: structuredGrepError(errorMode, reason) };
      }
    },
  });
}

/** A bounded source-validated authored association, optionally discovered through QMD. */
async function capturedGrepReference(
  output: NativeOutput, project: Pick<AnalysisProject, "root">, visible: ReturnType<typeof nativeSourceEvidence>,
  callNative: PiNavCaller, budgetMs: number, parentSignal?: AbortSignal,
  searchDocumentation?: (signal: AbortSignal) => Promise<any>,
): Promise<{ text: string; kind?: "association" | "lead"; evidence: ReturnType<typeof nativeSourceEvidence>; sourceSnapshots: NativeSourceSnapshot[]; signal: AbortSignal;
  fallbacks?: Array<{ text: string; kind: "association"; evidence: ReturnType<typeof nativeSourceEvidence>; sourceSnapshots: NativeSourceSnapshot[]; signal: AbortSignal }> }> {
  const signal = AbortSignal.any([...(parentSignal ? [parentSignal] : []), AbortSignal.timeout(Math.max(1, budgetMs))]);
  const deadline = performance.now() + budgetMs;
  const remaining = () => {
    signal.throwIfAborted();
    const time = Math.floor(deadline - performance.now());
    if (time <= 0) throw new Error("optional documentation deadline exceeded");
    return time;
  };
  let retrievalNote = "QMD retrieval not exercised.";
  const limited = (reason: string) => ({ text: `Authored references limited: ${reason}; not a documentation-absence claim. ${retrievalNote}`, evidence: [], sourceSnapshots: [], signal });
  const call: PiNavCaller = async request => {
    const result = await callNative({ ...request, signal, timeoutMs: Math.min(request.timeoutMs ?? remaining(), remaining()) });
    remaining();
    return result;
  };
  try {
    remaining();
    const root = await realpath(project.root);
    if (await realpath(output.sourceRoot ?? project.root) !== root) return limited("search and candidate project roots differ");
    const local = (path: string) => relative(root, path).replaceAll("\\", "/");
    const inside = (path: string) => { const value = local(path); return value !== "" && value !== ".." && !value.startsWith("../") && !isAbsolute(value); };
    const definitions = new Set<string>();
    const documents = new Set<string>();
    const matches = Array.isArray(output.structured.data.matches) ? output.structured.data.matches : [];
    for (const match of matches as any[]) {
      if (typeof match?.location?.path !== "string") continue;
      const path = resolve(root, match.location.path);
      if (!inside(path)) continue;
      if (/\.md$/i.test(path)) documents.add(path);
      else if (match.role === "definition") definitions.add(path);
    }
    if (!definitions.size) return limited("no code definition was returned");
    const docsCensus = await enumerateNavigationCorpus(root, "docs", call, { signal, timeoutMs: remaining() });
    const codeCensus = await enumerateNavigationCorpus(root, "code", call, { signal, timeoutMs: remaining() });
    const docsAllowed = new Set(docsCensus.files.map(path => resolve(root, path)));
    const codeAllowed = new Set(codeCensus.files.map(path => resolve(root, path)));
    const retrievedSections = new Map<string, { start: number; end: number; selector: string; hash: string; hasExplanation: boolean }>();
    const extraSnapshots: NativeSourceSnapshot[] = [];
    if (searchDocumentation) {
      const found = await searchDocumentation(signal).catch(() => ({ status: "unavailable", reason: "optional QMD query failed", results: [] }));
      remaining();
      retrievalNote = `QMD: ${found.status ?? "unavailable"}; semantics=${found.semantic?.status ?? "unavailable"}; privacy=${found.privacy ?? "local_index"}; generation=${found.generation ?? "unavailable"}; omitted=${Number(found.omissions?.count ?? 0)}. ${found.reason ?? "Similarity supplies leads, not a code binding."}`;
      // Use the bounded retrieved page, not three sections that may all belong
      // to one document. Snapshot admission below preserves the shared file cap.
      for (const item of (found.results ?? []).slice(0, MAX_SOURCE_PROOF_FILES)) {
        const path = resolve(root, String(item.doc_path ?? ""));
        // Keep QMD's ranking, but do not let a metadata-only hit hide an
        // explanatory section of that same document. QMD already strips
        // frontmatter/headings from its display snippet; no second parser.
        const hasExplanation = item.selector !== "@preamble" && Boolean(item.project_navigation?.qmd?.snippet?.trim());
        const previous = retrievedSections.get(path);
        if (previous && (previous.hasExplanation || !hasExplanation)) continue;
        if (!inside(path) || !docsAllowed.has(path) || await realpath(path) !== path) continue;
        if (!Number.isSafeInteger(item.start_line) || !Number.isSafeInteger(item.end_line) || item.start_line < 1 || item.end_line < item.start_line) continue;
        const cached = extraSnapshots.find(source => source.canonicalPath === path);
        const candidates = cached ? [cached] : (await call({ root, operation: "pi_nav_source_proof", args: { paths: [path] } })).sourceSnapshots;
        const snapshot = candidates?.find(source => source.canonicalPath === path && source.rawDigest.toUpperCase() === String(item.content_hash).toUpperCase());
        if (!snapshot) continue;
        documents.add(path);
        if (!cached) extraSnapshots.push(snapshot);
        retrievedSections.set(path, { start: item.start_line, end: item.end_line, selector: `${local(path)}:${item.selector === "@preamble" ? `${item.start_line}..${item.end_line}` : item.selector}`, hash: snapshot.rawDigest, hasExplanation });
      }
    }
    if (!documents.size) return limited("no admitted current documentation candidate");
    const snapshots = new Map<string, NativeSourceSnapshot>();
    const duplicates = new Set<string>();
    for (const source of [...(output.sourceSnapshots ?? []).filter(source => !retrievedSections.has(source.canonicalPath)), ...extraSnapshots].slice(0, MAX_SOURCE_PROOF_FILES)) {
      remaining();
      const path = source.canonicalPath;
      if (!isAbsolute(path) || !inside(path) || (!documents.has(path) && !definitions.has(path))) continue;
      if (snapshots.has(path)) { duplicates.add(path); continue; }
      if (Buffer.byteLength(source.text, "utf8") > MAX_SOURCE_PROOF_FILE_BYTES
        || createHash("sha256").update(source.text).digest("hex").toUpperCase() !== source.rawDigest
        || source.bom !== source.text.startsWith("\ufeff") || source.lineEnding !== (source.text.includes("\r\n") ? "crlf" : "lf")
        || await realpath(path) !== path) continue;
      snapshots.set(path, source);
    }
    for (const path of duplicates) snapshots.delete(path);
    const code = new Map([...snapshots].filter(([path]) => definitions.has(path)));
    const docs = [...snapshots].filter(([path]) => documents.has(path));
    if (!code.size || !docs.length) return limited("required same-output snapshots are missing or invalid");
    let unboundSection: { path: string; snapshot: NativeSourceSnapshot; text: string; rows: ReturnType<typeof nativeSourceEvidence>[number]["rows"] } | undefined;
    let reason = "no verified association within the returned captured candidates";
    let attempts = 0;
    let direct: { text: string; path: string; snapshot: NativeSourceSnapshot; target: NonNullable<Awaited<ReturnType<typeof resolveAuthoredDocumentationReference>>["target"]>; field: "code" | "related" | "markdown"; site: { start: number; end: number }; evidence: ReturnType<typeof nativeSourceEvidence>; sourceSnapshots: NativeSourceSnapshot[] } | undefined;
    const directCandidates: NonNullable<typeof direct>[] = [];
    let bodyDirect: typeof direct;
    let linkNote = "";
    // Cheap eligibility only: the resolver below still owns admission, selectors,
    // source validation and canonical paths. Unrelated links must not consume
    // the bounded validation budget needed by a returned code/companion pair.
    const couldReference = (value: string, owner: string, targets: Iterable<string>) => {
      const base = detectNearestPackageRoot(owner, root);
      const paths = new Set(targets);
      if (paths.has(resolve(base, value.trim()))) return true;
      try {
        const plan = planSourceReference(value.trim());
        return [plan.legacy, ...plan.recovery].some(candidate => paths.has(resolve(base, candidate.filePath)));
      }
      catch { return false; }
    };
    for (const [path, snapshot] of docs) {
      remaining();
      if (!docsAllowed.has(path)) { reason = "returned documentation is not admitted"; continue; }
      const { lines } = splitLogicalLines(normalizeToLF(stripBom(snapshot.text).text));
      const section = retrievedSections.get(path);
      const sectionRows = section && section.end <= lines.length
        ? lines.slice(section.start - 1, section.end).map((text, index) => ({ line: section.start + index, text, visibility: "visible_complete" as const, transformation: "verbatim" as const })) : [];
      const sectionText = sectionRows.map(row => `${row.line}:${row.text}`).join("\n");
      const sectionFits = Buffer.byteLength(sectionText, "utf8") <= MARKDOWN_FRONTMATTER_BUDGET;
      if (!unboundSection && section && sectionFits && sectionRows.length) {
        const text = `QMD document lead: ${section.selector}\nSimilarity is not a code association; authored claims are unverified.\nDocument SHA-256: ${snapshot.rawDigest}\n${sectionText}\n${retrievalNote}`;
        if (Buffer.byteLength(text, "utf8") <= MARKDOWN_FRONTMATTER_BUDGET) unboundSection = { path, snapshot, text, rows: sectionRows };
      }
      for (const authored of extractMarkdownFrontmatterRelationships(lines, path)) {
        remaining();
        if (!couldReference(authored.value, path, code.keys())) continue;
        if (++attempts > MAX_SOURCE_PROOF_FILES) { if (direct) break; return limited("captured-reference inspection bound reached"); }
        const rows = lines.slice(authored.interval.start - 1, authored.interval.end).map((text, index) => ({ line: authored.interval.start + index, text, visibility: "visible_complete" as const, transformation: "verbatim" as const }));
        if (Buffer.byteLength(rows.map(row => `${row.line}:${row.text}`).join("\n"), "utf8") > MARKDOWN_FRONTMATTER_BUDGET) { reason = "complete authored rows exceed the existing frontmatter allowance"; continue; }
        const resolution = await resolveAuthoredDocumentationReference({ projectRoot: root,
          reference: { form: "frontmatter", field: authored.field, value: authored.value,
            site: { path, sourceHash: snapshot.rawDigest, interval: authored.interval, startOffset: authored.startOffset, endOffset: authored.endOffset } },
          signal, callNative: call,
          admit: request => request.role === "document"
            ? request.path === path && docsAllowed.has(request.path) && docsAllowed.has(request.requestedPath)
            : code.has(request.path) && codeAllowed.has(request.path) && codeAllowed.has(request.requestedPath),
        });
        remaining();
        if (resolution.status !== "valid" || !resolution.target) { reason = "authored target was unmatched, excluded or unresolved"; continue; }
        const target = resolution.target;
        if (target.sourceHash.toUpperCase() !== code.get(target.path)?.rawDigest) { reason = "resolved target differs from its returned code snapshot"; continue; }
        if (target.kind === "selection" && !matches.some((match: any) => match.role === "definition"
          && resolve(root, match.location?.path ?? "") === target.path
          && target.intervals.some(interval => interval.start <= Number(match.location?.end ?? match.location?.start) && interval.end >= Number(match.location?.start)))) {
          reason = "authored selector does not select a returned definition";
          continue;
        }
        const alreadyShown = new Map(visible.filter(item => resolve(root, item.path) === path).flatMap(item => item.rows).map(row => [row.line, row]));
        const shownRows = [...new Map([...rows, ...(sectionFits ? sectionRows : [])].map(row => [row.line, row])).values()].sort((a, b) => a.line - b.line);
        const newRows = shownRows.filter(row => {
          const prior = alreadyShown.get(row.line);
          return !prior || prior.text !== row.text || prior.visibility !== "visible_complete" || prior.transformation !== "verbatim";
        });
        const range = `${authored.interval.start}..${authored.interval.end}`;
        const targetLabel = target.kind === "file" ? "File mention" : "Resolved selection in returned file (not graph/symbol binding)";
        const text = ["Authored references in captured source; prose unverified",
          `${local(path)}:${range} · ${authored.field}: ${JSON.stringify(authored.value)}`,
          section ? `Retrieved section: ${section.selector} · ${section.start}..${section.end}${sectionFits ? "" : " (section withheld: use this read selector)"}` : "Captured document candidate",
          `Document SHA-256: ${snapshot.rawDigest}`,
          newRows.length ? newRows.map(row => `${row.line}:${row.text}`).join("\n") : "YAML site already shown in this reply.",
          `${targetLabel}: ${local(target.path)}${target.kind === "selection" ? `:${target.intervals.map(interval => `${interval.start}..${interval.end}`).join(",")}` : ""}`,
          `Target SHA-256: ${target.sourceHash}`,
          `Coverage: first eligible authored association; other associations unassessed. ${retrievalNote}`,
        ].join("\n");
        if (grepTokenCount(text) > GREP_MAX_TOKENS) { reason = "attachment exceeds the reply allowance"; continue; }
        // Keep the first direct association as the fallback, but examine the other
        // bounded returned documents before selecting a complete authored chain.
        const candidate: NonNullable<typeof direct> = { text, path, snapshot, target, field: authored.field, site: authored.interval,
          sourceSnapshots: [snapshot], evidence: newRows.length ? [{ path, rows: newRows, provenance: { capability: "grep", backend: "pi-nav", route: "captured-authored-reference" } }] : [] };
        direct ??= candidate;
        directCandidates.push(candidate);
      }
      // Optional source-only grammar facts are useful only for this current QMD
      // selection. A failed projection cannot demote independent YAML evidence.
      if (section && section.end <= lines.length && attempts < MAX_SOURCE_PROOF_FILES && !bodyDirect) {
        try {
          const projected = await call({ root, operation: "pi_nav_read", args: { path: local(path), markdownStructure: true, includeLinks: true, capturedSource: { text: snapshot.text } } });
          const data = projected.structured?.data as any;
          const file = data?.files?.[0];
          if (data?.basis !== "supplied" || String(data.suppliedSourceHash).toUpperCase() !== snapshot.rawDigest
            || data.path !== local(path) || !Array.isArray(data.files) || data.files.length !== 1
            || file?.path !== local(path) || !Array.isArray(file.links)
            || typeof file.linkCompleteness?.complete !== "boolean" || !Number.isSafeInteger(file.linkCompleteness?.omittedAtLeast) || file.linkCompleteness.omittedAtLeast < 0
            || !Array.isArray(file.linkCompleteness?.limitations)) {
            linkNote = "Markdown link projection did not match captured source; read the retrieved section.";
          } else {
            const bytes = Buffer.from(snapshot.text, "utf8");
            const lineAt = (offset: number) => 1 + bytes.subarray(0, offset).reduce((count, byte) => count + Number(byte === 10), 0);
            const frontmatterEnd = selectMarkdownFrontmatter({ path, lines, canonicalPath: path,
              exposureState: createMarkdownFrontmatterExposureState(), maxBytes: MAX_SOURCE_PROOF_FILE_BYTES }).intervals[0]?.end ?? 0;
            const scopedFacts = (file.links as any[]).filter(fact => Number.isSafeInteger(fact?.startLine) && Number.isSafeInteger(fact?.endLine)
              && fact.startLine > frontmatterEnd && fact.startLine <= section.end && fact.endLine >= section.start);
            const inspected = Math.min(scopedFacts.length, MAX_SOURCE_PROOF_FILES - attempts);
            for (const fact of scopedFacts.slice(0, inspected)) {
              if (++attempts > MAX_SOURCE_PROOF_FILES) break;
              const { startByte, endByte, startLine, endLine } = fact ?? {};
              if (!Number.isSafeInteger(startByte) || !Number.isSafeInteger(endByte) || startByte < 0 || endByte <= startByte || endByte > bytes.length
                || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < section.start || endLine > section.end || endLine < startLine
                || lineAt(startByte) !== startLine || lineAt(endByte - 1) !== endLine) {
                linkNote = "Markdown link site could not be verified; read the retrieved section.";
                continue;
              }
              let siteText: string;
              try { siteText = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(startByte, endByte)); }
              catch { linkNote = "Markdown link byte span is not valid UTF-8; read the retrieved section."; continue; }
              if (fact.status !== "literal" || fact.reason != null || typeof fact.destination !== "string" || !fact.destination
                || !siteText.startsWith("[") || !siteText.endsWith(")") || !siteText.includes(fact.destination)) {
                linkNote = "Markdown link destination requires a supported literal; read the retrieved section.";
                continue;
              }
              const rows = lines.slice(startLine - 1, endLine).map((text, index) => ({ line: startLine + index, text, visibility: "visible_complete" as const, transformation: "verbatim" as const }));
              const resolution = await resolveAuthoredDocumentationReference({ projectRoot: root,
                reference: { form: "markdown", value: fact.destination,
                  site: { path, sourceHash: snapshot.rawDigest, interval: { start: startLine, end: endLine }, startOffset: startByte, endOffset: endByte } },
                signal, callNative: call,
                admit: request => request.role === "document"
                  ? request.path === path && docsAllowed.has(request.path) && docsAllowed.has(request.requestedPath)
                  : code.has(request.path) && codeAllowed.has(request.path) && codeAllowed.has(request.requestedPath),
              });
              remaining();
              const target = resolution.target;
              if (resolution.status !== "valid" || !target) {
                linkNote = "Markdown link target or fragment is not verified; read the retrieved section.";
                continue;
              }
              if (target.sourceHash.toUpperCase() !== code.get(target.path)?.rawDigest
                || (target.kind === "selection" && !matches.some((match: any) => match.role === "definition"
                  && resolve(root, match.location?.path ?? "") === target.path
                  && target.intervals.some(interval => interval.start <= Number(match.location?.end ?? match.location?.start) && interval.end >= Number(match.location?.start))))) {
                linkNote = "Markdown link does not bind returned code; read the retrieved section.";
                continue;
              }
              const alreadyShown = new Map(visible.filter(item => resolve(root, item.path) === path).flatMap(item => item.rows).map(row => [row.line, row]));
              const shownRows = [...new Map([...rows, ...(sectionFits ? sectionRows : [])].map(row => [row.line, row])).values()].sort((a, b) => a.line - b.line);
              const newRows = shownRows.filter(row => {
                const prior = alreadyShown.get(row.line);
                return !prior || prior.text !== row.text || prior.visibility !== "visible_complete" || prior.transformation !== "verbatim";
              });
              const text = ["Authored Markdown link in retrieved section; prose unverified",
                `${local(path)}:${startLine}..${endLine} · Markdown link: ${JSON.stringify(fact.destination)}`,
                `Retrieved section: ${section.selector} · ${section.start}..${section.end}`,
                `Document SHA-256: ${snapshot.rawDigest}`,
                newRows.length ? newRows.map(row => `${row.line}:${row.text}`).join("\n") : "Markdown site already shown in this reply.",
                `File mention: ${local(target.path)}`,
                `Target SHA-256: ${target.sourceHash}`,
                `Coverage: one section-local literal link; other links unassessed. ${retrievalNote}`,
              ].join("\n");
              if (grepTokenCount(text) > GREP_MAX_TOKENS) {
                linkNote = "Markdown link attachment exceeds the allowance; read the retrieved section.";
                continue;
              }
              bodyDirect = { text, path, snapshot, target, field: "markdown", site: { start: startLine, end: endLine },
                sourceSnapshots: [snapshot], evidence: newRows.length ? [{ path, rows: newRows, provenance: { capability: "grep", backend: "pi-nav", route: "captured-authored-reference" } }] : [] };
              break;
            }
            if (!bodyDirect && (file.linkCompleteness.omittedAtLeast > 0 || scopedFacts.length > inspected || (!file.linkCompleteness.complete && !linkNote))) {
              linkNote = "Markdown links are incomplete or bounded; read the retrieved section.";
            }
          }
        } catch {
          linkNote = "Markdown link projection unavailable; read the retrieved section.";
        }
      }
      if (attempts > MAX_SOURCE_PROOF_FILES) break;
    }
    if (direct || bodyDirect) {
      let attachment = (bodyDirect ?? direct)!;
      let chainPrimary: typeof direct | undefined;
      let chainWithheld = false;
      for (const primary of directCandidates) {
        if (primary.field !== "code") continue;
        for (const [path, snapshot] of docs) {
          if (path === primary.path || !docsAllowed.has(path)) continue;
          remaining();
          const { lines } = splitLogicalLines(normalizeToLF(stripBom(snapshot.text).text));
          const section = retrievedSections.get(path);
          const sectionRows = section && section.end <= lines.length
            ? lines.slice(section.start - 1, section.end).map((text, index) => ({ line: section.start + index, text, visibility: "visible_complete" as const, transformation: "verbatim" as const })) : [];
          const sectionFits = Buffer.byteLength(sectionRows.map(row => `${row.line}:${row.text}`).join("\n"), "utf8") <= MARKDOWN_FRONTMATTER_BUDGET;
          for (const authored of extractMarkdownFrontmatterRelationships(lines, path).filter(item => item.field === "related")) {
            remaining();
            if (!couldReference(authored.value, path, [primary.path])) continue;
            if (++attempts > MAX_SOURCE_PROOF_FILES) break;
            const rows = lines.slice(authored.interval.start - 1, authored.interval.end).map((text, index) => ({ line: authored.interval.start + index, text, visibility: "visible_complete" as const, transformation: "verbatim" as const }));
            if (Buffer.byteLength(rows.map(row => `${row.line}:${row.text}`).join("\n"), "utf8") > MARKDOWN_FRONTMATTER_BUDGET) continue;
            const resolution = await resolveAuthoredDocumentationReference({ projectRoot: root,
              reference: { form: "frontmatter", field: "related", value: authored.value,
                site: { path, sourceHash: snapshot.rawDigest, interval: authored.interval, startOffset: authored.startOffset, endOffset: authored.endOffset } },
              signal, callNative: call,
              admit: request => request.role === "document"
                ? request.path === path && docsAllowed.has(request.path) && docsAllowed.has(request.requestedPath)
                : request.path === primary.path && docsAllowed.has(request.path) && docsAllowed.has(request.requestedPath),
            });
            remaining();
            const selected = resolution.target;
            if (resolution.status !== "valid" || !selected || selected.path !== primary.path || selected.sourceHash.toUpperCase() !== primary.snapshot.rawDigest
              || (selected.kind === "selection" && (!retrievedSections.has(primary.path) || selected.intervals.length !== 1
                || selected.intervals[0]!.start !== retrievedSections.get(primary.path)!.start || selected.intervals[0]!.end !== retrievedSections.get(primary.path)!.end))) continue;
            const alreadyShown = new Map(visible.filter(item => resolve(root, item.path) === path).flatMap(item => item.rows).map(row => [row.line, row]));
            const shownRows = [...new Map([...rows, ...(sectionFits ? sectionRows : [])].map(row => [row.line, row])).values()].sort((a, b) => a.line - b.line);
            const newRows = shownRows.filter(row => {
              const prior = alreadyShown.get(row.line);
              return !prior || prior.text !== row.text || prior.visibility !== "visible_complete" || prior.transformation !== "verbatim";
            });
            const text = [
              `Authored chain (prose unverified): ${local(path)}:${authored.interval.start}..${authored.interval.end} related → ${local(primary.path)}:${primary.site.start}..${primary.site.end} code → ${local(primary.target.path)}`,
              `${local(path)}:${authored.interval.start}..${authored.interval.end} · related: ${JSON.stringify(authored.value)}`,
              section ? `Retrieved section: ${section.selector} · ${section.start}..${section.end}${sectionFits ? "" : " (section withheld: use this read selector)"}` : "Captured document candidate",
              `Document SHA-256: ${snapshot.rawDigest}`,
              newRows.length ? newRows.map(row => `${row.line}:${row.text}`).join("\n") : "YAML site already shown in this reply.",
              primary.text.replace("Coverage: first eligible authored association; other associations unassessed.", "Coverage: one admitted companion; other associations unassessed."),
            ].join("\n");
            // The metadata cap governs each authored YAML row, not the composed
            // association. The whole reply is fitted with its code and receipt.
            if (grepTokenCount(text) > GREP_MAX_TOKENS) { chainWithheld = true; continue; }
            attachment = { ...primary, text, sourceSnapshots: [snapshot, primary.snapshot], evidence: [
              ...(newRows.length ? [{ path, rows: newRows, provenance: { capability: "grep", backend: "pi-nav", route: "captured-authored-reference" } }] : []), ...primary.evidence,
            ] };
            chainPrimary = primary;
            break;
          }
          if (chainPrimary || attempts > MAX_SOURCE_PROOF_FILES) break;
        }
        if (chainPrimary || attempts > MAX_SOURCE_PROOF_FILES) break;
      }
      if (chainWithheld && !chainPrimary && direct && !bodyDirect) attachment = { ...direct, text: direct.text.replace(
        "Coverage: first eligible authored association; other associations unassessed.",
        "Coverage: chain withheld (reply allowance); others unassessed.") };
      // The digest covers explicit policy files, not every nested .gitignore.
      const finalDocs = await enumerateNavigationCorpus(root, "docs", call, { signal, timeoutMs: remaining() });
      const finalCode = await enumerateNavigationCorpus(root, "code", call, { signal, timeoutMs: remaining() });
      if (finalDocs.digest !== docsCensus.digest || finalCode.digest !== codeCensus.digest) return limited("admission changed during attachment");
      // A section-local authored code link is stronger evidence for the retrieved
      // passage than a document-wide metadata chain. Keep the chain as fallback.
      const chainAssociation = chainPrimary ? attachment : undefined;
      attachment = bodyDirect ?? attachment;
      const alternatives = [chainAssociation, chainPrimary, direct]
        .filter((candidate): candidate is NonNullable<typeof direct> => Boolean(candidate)
        && !(candidate.path === attachment.path && candidate.site.start === attachment.site.start && candidate.field === attachment.field
          && candidate.sourceSnapshots.length === attachment.sourceSnapshots.length));
      const candidates = [attachment, ...alternatives.filter((candidate, index) => alternatives.findIndex(other => other.path === candidate.path && other.site.start === candidate.site.start && other.field === candidate.field) === index)];
      const current = await call({ root, operation: "pi_nav_source_proof", args: { paths: [...new Set(candidates.flatMap(candidate => candidate.sourceSnapshots.map(source => source.canonicalPath)))] } });
      const verified: typeof candidates = [];
      for (const candidate of candidates) {
        if (!finalCode.files.includes(local(candidate.target.path)) || await realpath(candidate.target.path) !== candidate.target.path) continue;
        let valid = true;
        for (const source of candidate.sourceSnapshots) {
          if (!finalDocs.files.includes(local(source.canonicalPath)) || await realpath(source.canonicalPath) !== source.canonicalPath
            || !current.sourceSnapshots?.some(proof => proof.canonicalPath === source.canonicalPath && proof.rawDigest === source.rawDigest)) { valid = false; break; }
        }
        if (valid) verified.push(candidate);
      }
      const selected = verified[0];
      if (!selected) return limited("document source or admission changed during attachment");
      const preferredChanged = selected !== attachment;
      const changedNotice = "\nCoverage: preferred authored association withheld (source or admission changed).";
      return { text: selected.text + (preferredChanged ? changedNotice : ""), kind: "association", signal,
        sourceSnapshots: selected.sourceSnapshots, evidence: selected.evidence,
        fallbacks: verified.slice(1).map(candidate => ({ text: preferredChanged ? candidate.text + changedNotice : candidate === chainAssociation
          ? `${candidate.text}\nCoverage: section-local body link withheld by reply allowance.` : chainPrimary
          ? candidate.field === "markdown" ? candidate.text.replace(
            "Coverage: one section-local literal link; other links unassessed.",
            "Coverage: section link; complete chain withheld by reply allowance.") : candidate.text.replace(
            "Coverage: first eligible authored association; other associations unassessed.",
            "Coverage: direct only; complete chain withheld by reply allowance.")
          : bodyDirect ? candidate.text.replace(
            "Coverage: first eligible authored association; other associations unassessed.",
            "Coverage: YAML direct; section link withheld by reply allowance.") : candidate.text,
          kind: "association" as const, evidence: candidate.evidence, sourceSnapshots: candidate.sourceSnapshots, signal })) };
    }
    if (unboundSection) {
      const finalDocs = await enumerateNavigationCorpus(root, "docs", call, { signal, timeoutMs: remaining() });
      const proof = await call({ root, operation: "pi_nav_source_proof", args: { paths: [unboundSection.path] } });
      if (finalDocs.digest !== docsCensus.digest || !finalDocs.files.includes(local(unboundSection.path))
        || !proof.sourceSnapshots?.some(source => source.canonicalPath === unboundSection.path && source.rawDigest === unboundSection.snapshot.rawDigest)) return limited("document source or admission changed");
      return { text: `${unboundSection.text}\nCode association unavailable: ${reason}.${linkNote ? ` ${linkNote}` : ""}`, kind: "lead", signal,
        sourceSnapshots: [unboundSection.snapshot], evidence: [{ path: unboundSection.path, rows: unboundSection.rows,
          provenance: { capability: "grep", backend: "qmd", route: "document-section-lead" } }] };
    }
    return limited(linkNote ? `${reason}; ${linkNote}` : reason);
  } catch {
    return limited("admission, captured-source validation or optional deadline unavailable");
  }
}

/** Metadata proves replay equality, not original filters. A fresh request must
 * supply its own subject and every restriction; it never consumes the old page. */
async function normalizeGrepContinuation(input: any, cwd: string, notices: string[], call: PiNavCaller, signal?: AbortSignal): Promise<
  { kind: "continue"; params: any } | { kind: "fresh"; params: any }
> {
  const repeated = Object.keys(input).filter(key => !CONTINUATION_FIELDS.includes(key));
  if (!repeated.length) return { kind: "continue", params: input };
  const refuse = (reason: string): never => { throw new ToolCallValidationError(`grep cursor ${reason}`, {
    guidance: ["Continue with cursor alone, or send the complete intended request separately without cursor. The retained request was not changed."],
  }); };
  const cursor = input.cursor.trim();
  if (!cursor) return refuse("must not be empty.");
  const { cursor: _oldCursor, ...supplied } = input;
  const complete = await completeGrepFreshRequest(supplied, cwd);
  const fresh = () => {
    notices.push("fresh query from complete supplied request; old cursor not consumed");
    return { kind: "fresh" as const, params: supplied };
  };
  if (!complete && repeated.some(key => ["syntax", "case", "glob"].includes(key))) {
    return refuse("metadata cannot verify repeated syntax, case or glob restrictions.");
  }
  let description: NativeOutput;
  try {
    description = await call({ root: cwd, operation: "pi_nav_grep_cursor_owner", args: { cursor }, signal });
  } catch (error) {
    signal?.throwIfAborted();
    // Only the transport's exact absent-owner error establishes missing metadata.
    if (complete && error instanceof Error && error.message === "[pi-nav:domain] cursor is unknown, expired, or evicted; restart the search") return fresh();
    throw error;
  }
  const owns = description.structured.data.ownsCursor;
  if (typeof owns !== "boolean") throw new Error("[pi-nav:malformed_output] cursor ownership must be a boolean");
  const retained = rankedCursorDescriptor(description);
  if (retained && !owns) throw new Error("[pi-nav:malformed_output] ranked descriptor has no cursor owner");
  if (!owns) return complete ? fresh() : refuse("has no retained ranked request available for comparison.");
  if (!retained) {
    // Matches ownership legitimately has no ranked descriptor. The native
    // ranked cursor prefix, however, asserts a descriptor-bearing ranked owner.
    if (cursor.startsWith("grep-ranked-")) throw new Error("[pi-nav:malformed_output] retained ranked cursor descriptor is missing");
    return refuse("has no retained ranked request available for comparison.");
  }
  const before = retained.focus?.evidence === undefined ? [] : typeof retained.focus.evidence === "string" ? [retained.focus.evidence] : retained.focus.evidence;
  if (complete && (complete.focus?.target !== (retained.focus?.target ?? undefined)
    || JSON.stringify(complete.focus?.evidence ?? []) !== JSON.stringify([...new Set(before)]))) return fresh();
  if (repeated.some(key => ["syntax", "case", "glob"].includes(key))) {
    return refuse("metadata cannot verify repeated syntax, case or glob restrictions.");
  }
  const nested = input.focus && typeof input.focus === "object" && !Array.isArray(input.focus) ? input.focus : undefined;
  const { cursor: _cursor, contextLines: _contextLines, ...request } = input;
  if (request.pattern === undefined && request.query === undefined) request.pattern = retained.query;
  const normalized = await normalizeGrepRequest(request, cwd, notices);
  if (normalized.params.pattern !== retained.query) return refuse("question differs from the retained request.");
  if (normalized.params.output !== "ranked") return refuse("output differs from the retained ranked request.");
  if (normalized.fileSubject) return refuse("metadata cannot verify a repeated file-subject target.");
  if ((input.target !== undefined || nested?.target !== undefined)
    && normalized.focus?.target !== retained.focus?.target) return refuse("target differs from the retained request.");
  if (input.focus !== undefined && (!nested || nested.evidence !== undefined)) {
    const before = retained.focus?.evidence === undefined ? [] : typeof retained.focus.evidence === "string" ? [retained.focus.evidence] : retained.focus.evidence;
    if (JSON.stringify(normalized.focus?.evidence ?? []) !== JSON.stringify(before)) return refuse("focus differs from the retained request.");
  }
  if (input.paths !== undefined) {
    validatePaths(input.paths);
    if (rankedScope(resolveGrepPaths(input.paths, cwd)) !== retained.scope) return refuse("scope differs from the retained request.");
  }
  if (input.visibility !== undefined && normalizedEnum(input.visibility, "grep visibility", [...VISIBILITIES], notices) !== retained.visibility) {
    return refuse("visibility differs from the retained request.");
  }
  notices.push("redundant cursor fields verified against retained request");
  return { kind: "continue", params: { cursor, ...(input.contextLines !== undefined ? { contextLines: input.contextLines } : {}) } };
}

/** Stronger than ordinary initial admission: no defaults, inherited fields or
 * partially understood emphasis may authorize abandoning a retained request. */
async function completeGrepFreshRequest(input: any, cwd: string): Promise<Awaited<ReturnType<typeof normalizeGrepRequest>> | undefined> {
  const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim() && !value.includes("\0");
  const nested = input.focus && typeof input.focus === "object" && !Array.isArray(input.focus) ? input.focus : undefined;
  const rawFocus = nested ? nested.evidence : input.focus;
  const entries = Array.isArray(rawFocus) ? rawFocus : typeof rawFocus === "string" ? rawFocus.split(",") : [];
  const paths = typeof input.paths === "string" ? [input.paths] : input.paths;
  const globs = typeof input.glob === "string" ? [input.glob] : input.glob;
  if (!(nonempty(input.pattern) || nonempty(input.query)) || !nonempty(input.target ?? nested?.target)
    || !Array.isArray(paths) || paths.length !== 1 || !paths.every(nonempty)
    || !Array.isArray(globs) || !globs.length || !globs.every(nonempty)
    || !entries.length || !entries.every(entry => typeof entry === "string" && FOCUS_EVIDENCE.includes(entry.trim().toLowerCase()))
    || ["visibility", "output", "syntax", "case"].some(field => input[field] === undefined)) return undefined;
  const normalized = await normalizeGrepRequest(input, cwd, []);
  if (normalized.params.output !== "ranked" || !["auto", "symbol"].includes(normalized.params.syntax)) return undefined;
  if (input.contextLines !== undefined) throw new ToolCallValidationError("grep contextLines is valid only with output:'matches'.", {
    guidance: ["Remove contextLines or switch explicitly to output:'matches'."],
  });
  validatePaths(input.paths);
  rankedScope(resolveGrepPaths(input.paths, cwd));
  normalizedEnum(input.visibility, "grep visibility", [...VISIBILITIES], []);
  normalizedEnum(input.case, "grep case", [...CASES], []);
  return normalized;
}

/** Recover only request shapes whose meaning is explicit; identity and scope stay strict. */
async function normalizeGrepRequest(input: any, cwd: string, notices: string[], splitRefsMode = false): Promise<{
  params: any; targetFile?: string; fileSubject?: { path: string; question?: string; syntax: "auto" | "symbol" }; focus?: { target?: string; evidence?: string[] };
}> {
  const params = { ...input };
  if (typeof params.ast === "string" && params.ast.trim()) {
    return { params: { ...params, ast: params.ast.trim() } };
  }
  if (params.query !== undefined) {
    if (params.pattern !== undefined && params.pattern !== params.query) throw new ToolCallValidationError("grep pattern and query disagree; supply the intended question once.", {
      accepted: ["{pattern:'intended text or question'}"],
      guidance: ["Choose the intended value and supply it as pattern; omit query and keep your other matching and scope options unchanged."],
    });
    params.pattern = params.query;
    delete params.query;
    notices.push("query → pattern");
  }
  const nested = params.focus && typeof params.focus === "object" && !Array.isArray(params.focus) ? params.focus : undefined;
  if (nested) {
    rejectObsoleteNavigationParams("grep focus", nested, ["target", "evidence"]);
    if (params.target !== undefined && nested.target !== undefined && params.target !== nested.target) throw new ToolCallValidationError("grep target and nested focus.target disagree; choose one target.");
    params.target ??= nested.target;
    notices.push("nested focus → target and evidence list");
  }
  for (const field of ["pattern", "target"]) {
    if (params[field] !== undefined && (typeof params[field] !== "string" || !params[field].trim() || params[field].includes("\0"))) {
      throw new ToolCallValidationError(`grep ${field} must be a non-empty string without NUL.`);
    }
  }
  const rawFocus = nested ? nested.evidence : params.focus;
  const entries = rawFocus === undefined ? [] : Array.isArray(rawFocus) ? rawFocus : typeof rawFocus === "string" ? rawFocus.split(",") : undefined;
  if (!entries || entries.some(value => typeof value !== "string")) throw new ToolCallValidationError("grep focus must be evidence names or a list of names.");
  const evidence: string[] = [];
  for (const entry of entries) {
    const value = entry.trim().toLowerCase();
    if (!FOCUS_EVIDENCE.includes(value)) { notices.push(`unknown focus ${JSON.stringify(entry)} was not fulfilled`); continue; }
    if (!evidence.includes(value)) evidence.push(value);
  }
  if (rawFocus !== undefined && JSON.stringify(rawFocus) !== JSON.stringify(evidence)) notices.push(`focus normalized to ${JSON.stringify(evidence)}`);
  const syntax = normalizedEnum(params.syntax ?? "auto", "grep syntax", [...SYNTAXES], notices);
  const implicitMatches = params.output === undefined
    && params.target === undefined
    && params.focus === undefined
    && (params.expand === true || (splitRefsMode && syntax !== "symbol"));
  const defaultOutput = implicitMatches ? "matches" : (params.output ?? "ranked");
  const output = normalizedEnum(defaultOutput, "grep output", [...OUTPUTS], notices);
  params.output = output;
  params.syntax = syntax;
  if (output === "matches" || ["literal", "regex"].includes(syntax)) {
    if (params.focus !== undefined) notices.push("ranked focus not applied to explicit text matching");
    if (params.target !== undefined && params.pattern !== undefined && params.target !== params.pattern) {
      throw new ToolCallValidationError("grep pattern and target disagree for explicit text matching.", {
        guidance: ["For this text search, remove target and any focus.target; preserve every other argument. To inspect code instead, send a separate {target:'…', output:'ranked'} request without pattern or explicit text syntax."],
      });
    }
    if (params.target !== undefined && params.pattern === params.target) notices.push("identical target and pattern kept as explicit text matching");
    if (params.pattern === undefined && params.target !== undefined) {
      params.pattern = params.target;
      notices.push("target text used as the explicit matching pattern");
    }
    return { params };
  }
  let targetFile: string | undefined;
  let fileSubject: { path: string; question?: string; syntax: "auto" | "symbol" } | undefined;
  let target = params.target as string | undefined;
  let targetName = target;
  if (target) {
    const addressed = await grepTargetAddress(target, cwd);
    if (addressed) {
      targetFile = addressed.path;
      targetName = addressed.name;
      target = `${addressed.path}::${addressed.name}`;
    } else {
      // Bare FILE subject: an actual existing regular file (any extension or none,
      // spaces included) routes as private kind:file. File:symbol and qualified
      // symbols already returned above and never reach this branch.
      const candidatePath = resolveGrepTarget(target, cwd);
      const info = await stat(candidatePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      });
      if (info?.isFile()) {
        targetFile = candidatePath;
        const question = params.pattern as string | undefined;
        fileSubject = { path: candidatePath, ...(question !== undefined ? { question } : {}), syntax: syntax as "auto" | "symbol" };
        if (params.pattern === undefined) {
          params.pattern = target;
        }
        target = undefined;
      } else if (/\s/.test(target.trim())) {
        if (params.pattern !== undefined) throw new ToolCallValidationError("grep target must select code when pattern supplies a question; clarify the target.");
        target = undefined;
        notices.push("behavior prose in target used as pattern");
      }
    }
    if (params.pattern === undefined && !fileSubject) {
      params.pattern = targetName;
      if (target && syntax === "auto") params.syntax = "symbol";
    }
  }
  if (!params.pattern) throw new ToolCallValidationError("grep needs a pattern or target; focus alone does not identify a subject.");
  if (fileSubject) {
    return { params, targetFile, fileSubject, ...(evidence.length ? { focus: { evidence } } : {}) };
  }
  return { params, targetFile, ...((target || evidence.length) ? { focus: { ...(target ? { target } : {}), ...(evidence.length ? { evidence } : {}) } } : {}) };
}

/** Split only a recognizable file boundary, never the colons in a qualified name. */
async function grepTargetAddress(target: string, cwd: string): Promise<{ path: string; name: string } | undefined> {
  const candidates: Array<{ path: string; name: string; exists: boolean }> = [];
  for (const match of target.matchAll(/:+/g)) {
    const prefix = target.slice(0, match.index);
    if (!prefix) continue;
    const recognizablePath = /[\\/]/.test(prefix) || /\.(?:[cm]?[jt]sx?|py|rs|go|java|cs|[ch]|cc|cpp|hpp|php|kts?|zig|swift|exs?|rb|md)$/i.test(prefix);
    const name = target.slice(match.index! + match[0].length).trim();
    if (!name) throw new ToolCallValidationError("grep file target is missing its symbol name.");
    const path = resolveGrepTarget(prefix, cwd);
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    // Existing file identity outranks suffix hints: language priorities must
    // not hide native-supported or extensionless files. Keep hints only for
    // missing-file diagnostics, and leave non-file qualified names intact.
    if (!info?.isFile() && !recognizablePath) continue;
    candidates.push({ path, name, exists: Boolean(info?.isFile()) });
  }
  const existing = candidates.filter(candidate => candidate.exists);
  if (existing.length > 1 || (!existing.length && candidates.length > 1)) throw new ToolCallValidationError("grep target has an ambiguous file/symbol separator; use an unambiguous existing file address.");
  return existing[0] ?? candidates[0];
}

function rankedScope(paths: unknown): string | undefined {
  if (paths === undefined) return undefined;
  if (typeof paths === "string") return paths;
  if (Array.isArray(paths) && paths.length === 1) return String(paths[0]);
  if (Array.isArray(paths) && paths.length > 1) {
    throw new ToolCallValidationError("grep output:'ranked' accepts one path, but multiple targets were supplied.", { received: paths, guidance: ["Use output:'matches' for an ordered multi-target audit, or choose one ranked discovery scope."] });
  }
  return undefined;
}

function validatePaths(paths: unknown): void {
  if (paths === undefined || typeof paths === "string" && paths.length > 0) return;
  if (!Array.isArray(paths) || paths.length === 0 || paths.some(path => typeof path !== "string" || !path)) {
    throw new ToolCallValidationError("grep paths must be a non-empty string or array of non-empty strings.", { received: paths });
  }
}
// Resolve user paths (including ../, ~, and in-project relative) against cwd
// before handing them to the native scanner. The native receives `root`
// (detected project root, often an ancestor of cwd) and treats relative paths as
// resolvable against that root, so a raw "../sibling" or "~/x" target escapes
// the wrong base and returns ENOENT. find/ls resolve via resolveNavigationScope
// (same ~ expansion + cwd join); grep keeps the same intent with its own
// multi-target-aware resolver. Existence is the native's job (per-target status).
function resolveGrepTarget(path: string, cwd: string): string {
  if (path.startsWith("~")) return join(homedir(), path.startsWith("~/") ? path.slice(2) : path.slice(1));
  return isAbsolute(path) ? path : resolve(cwd, path);
}
function resolveGrepPaths(paths: unknown, cwd: string): string | string[] | undefined {
  if (paths === undefined) return undefined;
  if (typeof paths === "string") return resolveGrepTarget(paths, cwd);
  if (Array.isArray(paths)) return paths.map((path) => resolveGrepTarget(String(path), cwd));
  return undefined;
}

async function hasExplicitFileTargetsOnly(rawPaths: unknown): Promise<boolean> {
  const list = typeof rawPaths === "string"
    ? [rawPaths]
    : Array.isArray(rawPaths)
      ? rawPaths.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
  if (list.length === 0) return false;
  for (const entry of list) {
    try {
      if (!(await stat(entry)).isFile()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function collectExplicitFileTargets(rawPaths: unknown, sourceRoot?: string): Promise<Set<string>> {
  const list = typeof rawPaths === "string"
    ? [rawPaths]
    : Array.isArray(rawPaths)
      ? rawPaths.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
  const targets = new Set<string>();
  if (list.length === 0) return targets;
  let canonRoot = sourceRoot;
  if (sourceRoot) {
    try { canonRoot = await realpath(sourceRoot); } catch {}
  }
  for (const entry of list) {
    try {
      if (!(await stat(entry)).isFile()) continue;
      const normEntry = entry.replace(/\\/g, "/");
      targets.add(normEntry);
      let canonEntry = normEntry;
      try { canonEntry = (await realpath(entry)).replace(/\\/g, "/"); } catch {}
      targets.add(canonEntry);
      if (sourceRoot) {
        const rel = relative(sourceRoot, entry).replace(/\\/g, "/").replace(/^\.\//, "");
        if (rel && !rel.startsWith("../")) targets.add(rel);
      }
      if (canonRoot) {
        const relCanon = relative(canonRoot, canonEntry).replace(/\\/g, "/").replace(/^\.\//, "");
        if (relCanon && !relCanon.startsWith("../")) targets.add(relCanon);
      }
    } catch {}
  }
  return targets;
}

async function isSingleExplicitFileScope(rawPaths: unknown): Promise<boolean> {
  const list = typeof rawPaths === "string"
    ? [rawPaths]
    : Array.isArray(rawPaths)
      ? rawPaths.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
  if (list.length !== 1) return false;
  try {
    return (await stat(list[0]!)).isFile();
  } catch {
    return false;
  }
}

interface SeenCollapsedFileInfo {
  canonicalPath: string;
  displayPath: string;
  tag: string;
  matchCount: number;
  matchLines: number[];
}

function extractMatchesHeaderPath(line: string): string | undefined {
  const hashed = /^### \[([^#\]]+)#[^\]]+\]/.exec(line);
  if (hashed?.[1]) return hashed[1];
  const withRange = /^### ([^:\s]+):\d+(?:\.\.\d+)? \[/.exec(line);
  if (withRange?.[1]) return withRange[1];
  const plain = /^### (.+?) · \d+ match(?:es)?$/.exec(line);
  if (plain?.[1]) return plain[1];
  return undefined;
}

function isMatchBlockBodyLine(line: string): boolean {
  if (line === "") return true;
  if (/^\s*\[\d+\.\.\d+\]:/.test(line)) return true;
  if (/^\s*\d+[:-](?:\s|$)/.test(line)) return true;
  if (/^\s*\[\d+-\d+\][:-](?:\s|$)/.test(line)) return true;
  if (/^\s*(?:--|\.\.\.|…)\s*$/.test(line)) return true;
  return false;
}

function collapseSeenMatchesText(input: {
  text: string;
  nativeData: any;
  sourceRoot: string;
  authorities: Awaited<ReturnType<typeof prepareSourceAuthority>>["authorities"];
  seenLedger: SessionSeenLedger;
}): { text: string; collapsedCanonicalPaths: Set<string> } {
  const { text, nativeData, sourceRoot, authorities, seenLedger } = input;
  const collapsedCanonicalPaths = new Set<string>();
  const matches = extractGrepMatches(nativeData);
  if (matches.length === 0) return { text, collapsedCanonicalPaths };

  // Group matches by resolved file path so multi-scope files collapse cleanly into 1 line.
  const byFile = new Map<string, { rawPaths: Set<string>; lines: number[]; matchCount: number }>();
  for (const m of matches) {
    const absPath = resolve(sourceRoot, m.path);
    const canon = canonicalProjectPath(absPath);
    let rec = byFile.get(canon);
    if (!rec) {
      rec = { rawPaths: new Set<string>(), lines: [], matchCount: 0 };
      byFile.set(canon, rec);
    }
    rec.rawPaths.add(m.path);
    rec.lines.push(m.line);
    rec.matchCount += 1;
  }

  const seenByAlias = new Map<string, SeenCollapsedFileInfo>();
  let matchedFiles = 0;
  let unseenFiles = 0;

  for (const [canonKey, rec] of byFile.entries()) {
    matchedFiles += 1;
    const auth = authorities.find(item =>
      item.evidence.canonicalPath === canonKey
      || canonicalProjectPath(item.evidence.canonicalPath) === canonKey
      || canonicalProjectPath(item.evidence.path) === canonKey
      || rec.rawPaths.has(item.path)
      || rec.rawPaths.has(compactGrepPath(item.evidence.canonicalPath, sourceRoot)),
    );
    const currentDigest = auth?.evidence.wholeFileDigest;
    const entry = auth ? seenLedger.get(auth.evidence.canonicalPath) : undefined;
    if (!auth || !currentDigest || !entry || !entry.fullDelivered || entry.digest !== currentDigest) {
      unseenFiles += 1;
      continue;
    }
    const uniqueLines = [...new Set(rec.lines)].sort((a, b) => a - b);
    const info: SeenCollapsedFileInfo = {
      canonicalPath: auth.evidence.canonicalPath,
      displayPath: auth.path,
      tag: auth.tag,
      matchCount: rec.matchCount,
      matchLines: uniqueLines,
    };
    collapsedCanonicalPaths.add(auth.evidence.canonicalPath);
    const aliases = new Set<string>([
      auth.path,
      auth.evidence.canonicalPath,
      compactGrepPath(auth.evidence.canonicalPath, sourceRoot),
      ...rec.rawPaths,
    ]);
    for (const alias of aliases) seenByAlias.set(alias, info);
  }

  if (collapsedCanonicalPaths.size === 0) {
    return { text, collapsedCanonicalPaths };
  }

  const formatCollapsedLine = (info: SeenCollapsedFileInfo): string => {
    const shown = info.matchLines.slice(0, 12).map(n => `L${n}`).join(", ");
    const extra = info.matchLines.length > 12 ? `, +${info.matchLines.length - 12} more` : "";
    const countLabel = `${info.matchCount} ${info.matchCount === 1 ? "match" : "matches"}`;
    return `[already in context: ${info.displayPath}#${info.tag} — ${countLabel} at ${shown}${extra}]`;
  };

  const lines = text.split("\n");
  const out: string[] = [];
  const emitted = new Set<string>();
  let skippingBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("### ")) {
      skippingBlock = false;
      const headerPath = extractMatchesHeaderPath(line);
      const info = headerPath ? seenByAlias.get(headerPath) : undefined;
      if (info) {
        if (!emitted.has(info.canonicalPath)) {
          emitted.add(info.canonicalPath);
          out.push(formatCollapsedLine(info));
        }
        skippingBlock = true;
        continue;
      }
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      out.push(line);
      continue;
    }
    if (skippingBlock) {
      if (isMatchBlockBodyLine(line)) continue;
      skippingBlock = false;
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
    }
    out.push(line);
  }

  let resultText = out.join("\n").replace(/\n{3,}/g, "\n\n");
  if (matchedFiles > 0 && unseenFiles === 0) {
    const allSeenLine = "All matched files are already in your active context above (0 unseen files matched).";
    const authorityIdx = resultText.indexOf("\n\nLive source authority");
    if (authorityIdx >= 0) {
      resultText = `${resultText.slice(0, authorityIdx)}\n${allSeenLine}${resultText.slice(authorityIdx)}`;
    } else {
      resultText = `${resultText}\n${allSeenLine}`;
    }
  }
  return { text: resultText, collapsedCanonicalPaths };
}

function extractFallbackSymbolName(nativeArgs: Record<string, unknown>, authoredPattern: string): string | undefined {
  const focusTarget = (nativeArgs.focus as { target?: unknown } | undefined)?.target;
  if (typeof focusTarget === "string") {
    const sep = focusTarget.lastIndexOf("::");
    const candidate = (sep >= 0 ? focusTarget.slice(sep + 2) : focusTarget).trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(candidate)) return candidate;
  }
  if (nativeArgs.kind === "symbol" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(authoredPattern.trim())) {
    return authoredPattern.trim();
  }
  return undefined;
}


function eligibleExactLineLeads(structured: any, nativeText: string, kind: string, evidence: ReturnType<typeof nativeSourceEvidence>): any[] {
  const completeness = structured?.completeness ?? {};
  const returned = Number(completeness.returned ?? 0);
  const total = Number.isFinite(Number(completeness.total)) ? Number(completeness.total) : undefined;
  if (completeness.complete === false || completeness.reason === "candidate_cap" || (total !== undefined && returned < total)) return [];
  const alreadyVisible = new Set(evidence.flatMap(item => item.rows.map(row => `${item.path}:${row.line}`)));
  const matches = Array.isArray(structured?.data?.matches) ? structured.data.matches : [];
  const candidates: Array<{ path: string; start: number; end: number; label: string }> = [];
  const observedShapes = new Set<string>();
  for (const match of matches) {
    const location = match?.location;
    const path = typeof location?.path === "string" ? location.path : undefined;
    const start = Number(location?.start);
    const end = Number(location?.end ?? start);
    const role = String(match?.role ?? location?.role ?? "");
    if (!path || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) continue;
    if (alreadyVisible.has(`${path}:${start}`)) continue;
    const signature = kind === "symbol" && /definition|implementation|test/i.test(role) && end - start <= 3;
    const exactLine = (kind === "content" || kind === "regex" || kind === "auto") && start === end;
    if (!signature && !exactLine) continue;
    const escapedPath = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const visible = new RegExp(`${escapedPath}:${start}(?:\\b|-)`).test(nativeText)
      || new RegExp(`\\[${start}\\]`).test(nativeText) && nativeText.includes(path);
    if (!visible) continue;
    observedShapes.add(`${/definition|implementation|test/i.test(role) ? "symbol" : "match"}:${end - start}`);
    candidates.push({ path, start, end, label: `${role || kind} exact search match` });
  }
  const shapes = new Set(candidates.map(item => `${item.start === item.end ? "line" : "signature"}:${item.end - item.start}`));
  return observedShapes.size <= 1 && shapes.size <= 1 ? candidates.slice(0, 8) : [];
}

function renderRankedGrepEvidence(structured: any, root: string, pattern: string, interpretation: string, scope = root, certifiedNativeText?: string): string {
  const data = structured?.data ?? {};
  const matches = Array.isArray(data.matches) ? data.matches : [];
  const completeness = structured?.completeness ?? {};
  const coverage = data.coverage ?? {};
  const returned = Number.isFinite(Number(completeness.returned)) ? Number(completeness.returned) : matches.length;
  const total = Number.isFinite(Number(completeness.total)) ? Number(completeness.total) : undefined;
  const omitted = Number(completeness.omitted ?? 0) || Math.max(0, (total ?? returned) - returned);
  const complete = completeness.complete !== false && coverage.complete !== false && omitted === 0 && (total === undefined || returned >= total);
  const searchKind = String(data.kind ?? "");
  const label = searchKind === "file" ? "Ranked file inspection" : searchKind === "fuzzy" ? "Ranked behavior search" : "Ranked exact search";
  const lines = [
    `${label}: ${JSON.stringify(pattern)}`,
    `Scope: ${compactGrepPath(scope, root)} · Resolved: ${searchKind === "file" ? "file subject" : interpretation || "auto"} · Coverage: ${returned}${total === undefined ? "" : `/${total}`} ${searchKind === "file" ? "code result(s)" : "result(s)"}${searchKind === "file" ? ` · ${Number(data.fileFactsReturned ?? 0)} module site(s) · ${Number(data.indexedFileFactsReturned ?? 0)} indexed cross-file candidate(s)` : ""}${omitted ? ` · ${omitted} omitted` : ""} · ${complete ? "complete" : "partial"}`,
  ];
  if (certifiedNativeText) return [...lines, "", certifiedNativeText].join("\n");
  if (!matches.length) return [...lines, "", "No ranked matches."].join("\n");
  lines.push("", "Definitions and usages");
  for (const [index, match] of matches.slice(0, 12).entries()) {
    const location = match?.location ?? {};
    const path = compactGrepPath(String(location.path ?? match?.path ?? "?"), root);
    const start = Number(location.start ?? match?.start ?? 0) || undefined;
    const end = Number(location.end ?? match?.end ?? start ?? 0) || start;
    const site = `${path}${start ? `:${start}${end && end !== start ? `..${end}` : ""}` : ""}`;
    const name = String(match?.symbol ?? match?.name ?? location.label ?? match?.qualified_name ?? match?.qualifiedName ?? match?.role ?? "match");
    const role = String(match?.role ?? location.role ?? match?.kind ?? "match");
    const qualified = String(match?.qualified_name ?? match?.qualifiedName ?? "");
    const roleText = role === name ? "" : ` · ${role}`;
    lines.push(`${index + 1}. ${name}${roleText} · ${site}${qualified && qualified !== name ? ` · ${compactGrepPath(qualified, root)}` : ""}`);
  }
  if (matches.length > 12) lines.push(`… ${matches.length - 12} more ranked row(s) omitted from public text; structured details retain them.`);
  return lines.join("\n");
}

function renderRankedCertifiedSource(authorities: Array<{ path: string; tag: string; evidence: { rows: Array<{ line: number; text: string }> } }>): string {
  const lines: string[] = [];
  let remaining = 12;
  for (const authority of authorities) {
    const rows = authority.evidence.rows.slice(0, remaining);
    if (!rows.length) continue;
    lines.push("", `[${authority.path}#${authority.tag}]`, ...rows.map(row => `${row.line}:${row.text}`));
    remaining -= rows.length;
    if (remaining === 0) break;
  }
  return lines.length ? `\n\nCertified current source${lines.join("\n")}` : "";
}

function clarifyMatchesCoverage(text: string, coverage: any): string {
  const hasMore = Boolean(coverage?.more) || /^More: cursor\s+/m.test(text);
  if (!hasMore) return text;
  return text.replace(/^Coverage:\s*complete\s*·/m, "Coverage: scan complete · result page incomplete ·");
}

function webCacheBadgeForGrepPath(path: string, sourceRoot: string): string | undefined {
  const compactPath = compactGrepPath(resolve(sourceRoot, path), sourceRoot);
  if (!isWebCacheDocPath(path) && !isWebCacheDocPath(compactPath)) return undefined;
  const sidecar = readWebCacheSidecarMeta(resolve(sourceRoot, path));
  return formatUntrustedWebBadge(sidecar?.sourceUrl, compactPath);
}

function stripWebCacheSectionsFromMatchesText(text: string, sourceRoot: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (/^###\s+/.test(line)) {
      const secPath = extractMatchesSectionPath(line);
      const rel = secPath ? compactGrepPath(resolve(sourceRoot, secPath), sourceRoot) : "";
      skipping = Boolean(secPath && (isWebCacheDocPath(secPath) || isWebCacheDocPath(rel)));
      if (!skipping) out.push(line);
      continue;
    }
    if (skipping && MATCHES_FOOTER_START_RE.test(line)) {
      skipping = false;
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

function stripWebCacheFromMatchesOutput(output: NativeOutput, sourceRoot: string): NativeOutput {
  const data = (output.structured?.data ?? {}) as Record<string, unknown>;
  const rawGroups = Array.isArray(data.groups) ? data.groups : undefined;
  const rawMatches = Array.isArray(data.matches) ? data.matches : undefined;
  const isWebPath = (p: unknown): boolean => {
    if (typeof p !== "string" || !p) return false;
    const rel = compactGrepPath(resolve(sourceRoot, p), sourceRoot);
    return isWebCacheDocPath(p) || isWebCacheDocPath(rel);
  };
  const hasWebGroup = Boolean(rawGroups?.some((g: any) => isWebPath(g?.path)));
  const hasWebMatch = Boolean(rawMatches?.some((m: any) => isWebPath(m?.path)));
  if (!hasWebGroup && !hasWebMatch && !output.text.includes(".cache/web/")) return output;

  const filteredGroups = rawGroups ? rawGroups.filter((g: any) => !isWebPath(g?.path)) : rawGroups;
  const filteredMatches = rawMatches ? rawMatches.filter((m: any) => !isWebPath(m?.path)) : rawMatches;
  const removedCount = (rawGroups ?? [])
    .filter((g: any) => isWebPath(g?.path))
    .reduce((acc: number, g: any) => acc + (Array.isArray(g?.matches) ? g.matches.length : 1), 0);
  const keptCount = filteredGroups
    ? filteredGroups.reduce((acc: number, g: any) => acc + (Array.isArray(g?.matches) ? g.matches.length : 0), 0)
    : filteredMatches
      ? filteredMatches.length
      : Math.max(0, Number(output.structured?.completeness?.returned ?? 0) - removedCount);

  const nextText = stripWebCacheSectionsFromMatchesText(output.text, sourceRoot)
    .replace(/^(Coverage:.*?·\s*)\d+(\s+occurrences?)/m, `$1${keptCount}$2`);
  const prevComp = output.structured.completeness ?? {};
  const nextComp = {
    ...prevComp,
    returned: keptCount,
    ...(typeof prevComp.total === "number" ? { total: Math.max(keptCount, prevComp.total - removedCount) } : {}),
  };
  const nextSnapshots = output.sourceSnapshots?.filter(s => !isWebPath(s.canonicalPath));
  return {
    ...output,
    text: nextText,
    ...(nextSnapshots ? { sourceSnapshots: nextSnapshots } : {}),
    structured: {
      ...output.structured,
      data: {
        ...data,
        ...(filteredGroups !== undefined ? { groups: filteredGroups } : {}),
        ...(filteredMatches !== undefined ? { matches: filteredMatches } : {}),
      },
      completeness: nextComp,
    },
  };
}

const COMPILED_BINARY_ARTIFACT_RE = /(?:^|\/)(?:native\/pi-nav\/bin\/|\.runtime\/|bin\/(?:aarch64|x86_64|arm64|darwin|linux|win32)[^/]*\/)|\.(?:node|dylib|so|wasm|dll|exe|o|a|rlib|pyc|pyo|class|jar)$/i;
const BINARY_IMAGE_OR_ASSET_RE = /\.(?:apng|avif|heic|heif|jxl|png|jpe?g|gif|webp|bmp|ico|tiff?|icns|psd|mp3|mp4|wav|ogg|flac|webm|mov|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|tar|7z|bz2|xz|zst|rar|sqlite3?|db|dmg)$/i;
const GENERIC_FLOW_STATE_NAMES = new Set([
  "length", "size", "count", "index", "value", "values", "data", "state", "props",
  "error", "loading", "open", "text", "name", "item", "items", "list", "result",
  "key", "id", "mode", "status", "type", "flag", "ready", "active", "visible",
]);

function isExpectedBinarySkipPath(pathOrLine: string): boolean {
  if (COMPILED_BINARY_ARTIFACT_RE.test(pathOrLine)) return true;
  const segments = pathOrLine
    .replace(/^Exceptional:\s+/i, "")
    .replace(/^Target:\s+/i, "")
    .split(/\s+·\s+/)
    .flatMap(seg => seg.split(/\s*;\s*/));
  for (const seg of segments) {
    const cleaned = seg.split(/:\s*(?:oversized|binary(?:_nul)?|invalid_utf8)\b/i)[0]?.trim() ?? "";
    if (cleaned && BINARY_IMAGE_OR_ASSET_RE.test(cleaned)) return true;
  }
  return BINARY_IMAGE_OR_ASSET_RE.test(pathOrLine);
}

function isExpectedBinarySkipLine(line: string): boolean {
  if (/·\s*binary(?:_nul)?\s*$/i.test(line.trim())) return true;
  return isExpectedBinarySkipPath(line);
}

function isExpectedBinarySkipTargetLine(line: string): boolean {
  const match = /^Target:\s+.+?\s+·\s+Partial\s+·\s+\d+\s+occurrences?\s+·\s+(.*)$/.exec(line);
  if (!match?.[1]) return false;
  const reasons = match[1].split(/\s*;\s*/).map(s => s.trim()).filter(Boolean);
  if (reasons.length === 0) return false;
  return reasons.every(reason =>
    /:\s*binary(?:_nul)?\s*$/i.test(reason) || isExpectedBinarySkipPath(reason),
  );
}

/**
 * Extract a single clean code identifier from a literal or regex grep pattern
 * (e.g. `"\\.getLength\\("` -> `"getLength"`, `"\\bapplyDiscount\\b"` -> `"applyDiscount"`),
 * returning `undefined` on ambiguous alternations/wildcards or stop identifiers.
 */
export function extractFlowSymbolFromPattern(pattern: string): string | undefined {
  const raw = String(pattern ?? "").trim();
  if (!raw || raw.length > 120) return undefined;
  if (/[|[\]{}*+?]/.test(raw.replace(/\\./g, ""))) return undefined;
  // Strip regex assertions/anchors (`\b`, `\B`, `^`, `$`) before unescaping punctuation (`\.`, `\(`)
  let cleaned = raw
    .replace(/\\[bB]/g, "")
    .replace(/^\^+|\$+$/g, "")
    .replace(/\\([^A-Za-z0-9_])/g, "$1")
    .trim();
  // Strip optional member prefix (`this.`, `self.`, `.`) and call/property suffix (`(`, `()`, `:`, `=`)
  cleaned = cleaned
    .replace(/^(?:this|self)\./, "")
    .replace(/^\.+/, "")
    .replace(/\(\s*\)?\s*$/, "")
    .replace(/[:=]\s*$/, "")
    .trim();
  if (!/^[A-Za-z_$][A-Za-z0-9_$]{2,}$/.test(cleaned)) return undefined;
  if (CONNECTIONS_STOP_IDENTIFIERS.has(cleaned.toLowerCase())) return undefined;
  return cleaned;
}

function inspectBinaryOnlySkipped(
  nativeData: Record<string, unknown> | undefined,
  sourceRoot?: string,
  explicitFileTargets?: ReadonlySet<string>,
): {
  onlyBinarySkipped: boolean;
  binaryAssetSkippedCount: number;
  totalSkippedCount: number;
} {
  const none = { onlyBinarySkipped: false, binaryAssetSkippedCount: 0, totalSkippedCount: 0 };
  if (!nativeData) return none;
  const matchesExplicitFileTarget = (rawPath: string): boolean => {
    if (!explicitFileTargets || explicitFileTargets.size === 0 || !rawPath) return false;
    const norm = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (explicitFileTargets.has(norm)) return true;
    if (sourceRoot) {
      const abs = resolve(sourceRoot, rawPath).replace(/\\/g, "/");
      if (explicitFileTargets.has(abs)) return true;
      const rel = relative(sourceRoot, abs).replace(/\\/g, "/").replace(/^\.\//, "");
      if (rel && explicitFileTargets.has(rel)) return true;
    }
    return false;
  };
  const coverage = nativeData.coverage as Record<string, unknown> | undefined;
  if (coverage?.more || nativeData.cursor) return none;
  if (coverage?.targetsComplete === false || coverage?.nonBinaryIncomplete === true) return none;
  const omittedExceptions = Number(coverage?.omittedExceptions ?? 0);
  const nativeBinarySkipped = typeof coverage?.binarySkipped === "number" && Number.isFinite(coverage.binarySkipped)
    ? coverage.binarySkipped
    : undefined;
  const nativeProvedBinaryOnly =
    coverage?.targetsComplete === true
    && coverage?.nonBinaryIncomplete === false
    && nativeBinarySkipped !== undefined
    && nativeBinarySkipped > 0;
  if (omittedExceptions > 0 && !nativeProvedBinaryOnly) return none;
  const exceptional = Array.isArray(nativeData.exceptions)
    ? nativeData.exceptions
    : (Array.isArray(nativeData.exceptional) ? nativeData.exceptional : []);
  const targets = Array.isArray(nativeData.targets) ? nativeData.targets : [];
  const reasonItems: Array<{ path: string; reason: string }> = [];
  for (const item of exceptional as any[]) {
    const p = String(item?.path ?? "").replace(/\\/g, "/");
    const r = String(item?.reason ?? "oversized");
    if (p) reasonItems.push({ path: p, reason: r });
  }
  for (const row of targets) {
    const outcome = String((row as any)?.outcome ?? (row as any)?.status ?? "").toLowerCase();
    if (outcome === "error") return none;
    const reqPath = String((row as any)?.requested ?? (row as any)?.target ?? (row as any)?.path ?? "");
    if ((outcome === "skipped" || outcome === "partial") && matchesExplicitFileTarget(reqPath)) {
      return none;
    }
    const reasons = Array.isArray((row as any)?.reasons) ? (row as any).reasons.map(String) : [];
    for (const rawReason of reasons) {
      const m = /^(.+?):\s*(oversized|binary(?:_nul)?|invalid_utf8)\b/i.exec(rawReason.trim());
      if (!m) return none;
      reasonItems.push({ path: m[1]!.replace(/\\/g, "/"), reason: m[2]! });
    }
  }
  if (reasonItems.length === 0) {
    if (nativeProvedBinaryOnly && nativeBinarySkipped !== undefined) {
      return {
        onlyBinarySkipped: true,
        binaryAssetSkippedCount: nativeBinarySkipped,
        totalSkippedCount: nativeBinarySkipped,
      };
    }
    return none;
  }
  if (reasonItems.some(item => matchesExplicitFileTarget(item.path))) {
    return none;
  }
  const isBinarySkipItem = (item: { path: string; reason: string }): boolean => {
    if (/^binary(?:_nul)?$/i.test(item.reason)) return true;
    return COMPILED_BINARY_ARTIFACT_RE.test(item.path) || BINARY_IMAGE_OR_ASSET_RE.test(item.path);
  };
  const allExpectedBinary = reasonItems.every(isBinarySkipItem);
  if (!allExpectedBinary) return none;
  const uniqueAll = new Set(reasonItems.map(i => i.path));
  const uniqueBinaryAssets = new Set(
    reasonItems.filter(i => !COMPILED_BINARY_ARTIFACT_RE.test(i.path)).map(i => i.path),
  );
  const totalSkippedCount = Math.max(uniqueAll.size, nativeProvedBinaryOnly ? (nativeBinarySkipped ?? 0) : 0);
  const binaryAssetSkippedCount = omittedExceptions > 0 && nativeProvedBinaryOnly
    ? Math.max(uniqueBinaryAssets.size, nativeBinarySkipped ?? 0)
    : uniqueBinaryAssets.size;
  return {
    onlyBinarySkipped: true,
    binaryAssetSkippedCount,
    totalSkippedCount,
  };
}

const AST_SCOPE_HEADER_RE = /^(\s*)\[(\d+)\.\.(\d+)\]:\s*(function|class|interface|type|enum|const|let|var|variable|method)\s+(.+)$/;

function condenseMatchesWireText(text: string, sourceRoot: string, fileMeta: Map<string, GrepFileMeta>, isExhaustive = true, binaryAssetSkippedCount = 0): string {
  const lines = text.split("\n");
  const out: string[] = [];
  const scopeTag = isExhaustive
    ? (binaryAssetSkippedCount > 0 ? `[EXHAUSTIVE over text files · ${binaryAssetSkippedCount} binary skipped]` : "[EXHAUSTIVE]")
    : "[PARTIAL]";
  let activeMeta: GrepFileMeta | undefined;
  for (const line of lines) {
    if (/^Resolved:\s/.test(line)) {
      const syntaxPart = /^Resolved:\s*([^·]+)/.exec(line)?.[1]?.trim() ?? "literal";
      const caseInsensitive = /\bcase=[^\s·]*insensitive\b/i.test(line);
      const explicitCtx = /\bcontext=explicit\s+C(\d+)/i.exec(line);
      const parts = [scopeTag, `Resolved: ${syntaxPart}`];
      if (caseInsensitive) parts.push("case=insensitive");
      if (explicitCtx) parts.push(`C${explicitCtx[1]}`);
      const resolvedText = parts.join(" · ");
      if (out.length > 0 && /^# Search:\s/.test(out[out.length - 1]!)) {
        out[out.length - 1] = `${out[out.length - 1]} · ${resolvedText}`;
      } else {
        out.push(resolvedText);
      }
      continue;
    }
    if (/^Filter:\s*project\s*·\s*(?:exact files bypass ignore selection or no project ignore file|no project ignore file(?:\s*·\s*0 excluded)?)\s*$/.test(line)) {
      continue;
    }
    if (/^0 matches in \d+ searched files?$/.test(line)) {
      continue;
    }
    const targetMatch = /^Target:\s*(.+?)\s*·\s*(.+)$/.exec(line);
    if (targetMatch) {
      const compactTarget = compactGrepPath(targetMatch[1]!.trim(), sourceRoot);
      const rest = targetMatch[2]!
        .replace(/\s*·\s*explicit ignore bypass\b/gi, "")
        .replace(/\b1 occurrences\b/g, "1 occurrence")
        .trim();
      out.push(`Target: ${compactTarget} · ${rest}`);
      continue;
    }
    const headerWithRange = /^### ([^:\s]+):(\d+(?:\.\.\d+)?) \[(.+)\]$/.exec(line);
    if (headerWithRange) {
      const path = headerWithRange[1]!;
      const meta = fileMeta.get(path);
      activeMeta = meta;
      const webBadge = webCacheBadgeForGrepPath(path, sourceRoot);
      const badgePart = webBadge ? ` ${webBadge}` : "";
      if (meta?.hash) {
        const linesLabel = meta.fileLines !== undefined ? ` (${meta.fileLines}L)` : "";
        out.push(`### [${path}#${meta.hash}]:${headerWithRange[2]}${linesLabel}${badgePart} [${headerWithRange[3]}]`);
        continue;
      }
      if (webBadge) {
        out.push(`### ${path}:${headerWithRange[2]}${badgePart} [${headerWithRange[3]}]`);
        continue;
      }
    }
    const headerPlain = /^### (.+?) · (\d+ match(?:es)?)$/.exec(line);
    if (headerPlain) {
      const path = headerPlain[1]!;
      const meta = fileMeta.get(path);
      activeMeta = meta;
      const webBadge = webCacheBadgeForGrepPath(path, sourceRoot);
      const badgePart = webBadge ? ` ${webBadge}` : "";
      if (meta?.hash) {
        const linesLabel = meta.fileLines !== undefined ? ` (${meta.fileLines}L)` : "";
        out.push(`### [${path}#${meta.hash}]${linesLabel}${badgePart} · ${headerPlain[2]}`);
        continue;
      }
      if (webBadge) {
        out.push(`### ${path}${badgePart} · ${headerPlain[2]}`);
        continue;
      }
    }
    if (activeMeta?.lines) {
      const scopeM = AST_SCOPE_HEADER_RE.exec(line);
      if (scopeM) {
        const startLine = Number(scopeM[2]);
        const srcLine = activeMeta.lines[startLine - 1] ?? "";
        if (/^\s*export\b/.test(srcLine)) {
          out.push(`${scopeM[1]}[${scopeM[2]}..${scopeM[3]}]: export ${scopeM[4]} ${scopeM[5]}`);
          continue;
        }
      }
    }
    if (/^Coverage:\s/.test(line)) {
      const condensed = line
        .replace(/\s*·\s*\d+\s+match lines on this page\b/i, "")
        .replace(/\b1 occurrences\b/, "1 occurrence");
      out.push(condensed);
      continue;
    }
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

const MATCHES_TEST_MOCK_GEN_RE = /(?:^|\/)(?:__tests__|tests?|spec|specs|fixtures?|testdata|mocks?|generated)\/|(?:\.|_)(?:test|spec|mock)\.[^/.]+$|_test\.go$|\.(?:pb\.go|pb\.ts|pb\.js|pb\.rs|gen\.[^/.]+|generated\.[^/.]+)$|_grpc\.pb\.go$|_pb2\.py$|(^|\/)mock_[^/]+$/i;
const MATCHES_DOC_RE = /\.(?:md|mdx|txt|rst|adoc)$/i;
const MATCHES_FOOTER_START_RE = /^(?:Target:|Coverage:|More:|Source handoff:|Live source authority|Connections:|Narrow:|Unsearched:|Note:|---)/;
const MATCHES_DECL_LINE_RE = /^(?:export\s+(?:default\s+)?(?:declare\s+)?|pub(?:\([^)]*\))?\s+|private\s+|public\s+|protected\s+|static\s+|async\s+|unsafe\s+)*(?:function\*?|class|interface|type|enum|struct|trait|fn|def|func(?:\s*\([^)]*\))?|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;

function extractMatchesSectionPath(headerLine: string): string {
  const hashed = /^### \[([^#\]]+)#[A-Fa-f0-9]+\]/.exec(headerLine);
  if (hashed?.[1]) return hashed[1];
  const ranged = /^### ([^:\s]+):\d+/.exec(headerLine);
  if (ranged?.[1]) return ranged[1];
  const plain = /^### (.+?)(?:\s+·\s+\d+\s+match|\s+\[|$)/.exec(headerLine);
  return (plain?.[1] ?? headerLine.slice(4)).trim();
}

function blockHasMatchingAstDecl(blockLines: string[], queryLower: string, queryTokens: string[]): boolean {
  const scopeStarts = new Map<number, string>();
  for (const line of blockLines) {
    const scopeM = /^\s*\[(\d+)\.\.(\d+)\]:\s*(?:export\s+)?(?:function|class|interface|type|enum|struct|trait|const|let|var|def|fn|method|impl|module|variable)\s+([^\s(]+)/.exec(line);
    if (scopeM?.[1] && scopeM[3]) {
      scopeStarts.set(Number(scopeM[1]), scopeM[3].toLowerCase());
    }
    const hitM = /^(\d+):\s*(.*)$/.exec(line);
    if (!hitM?.[1]) continue;
    const lineNum = Number(hitM[1]);
    const codeText = (hitM[2] ?? "").trim();
    const scopeName = scopeStarts.get(lineNum);
    if (scopeName && (
      (queryLower.length >= 2 && scopeName.includes(queryLower))
      || queryTokens.some(tok => scopeName.includes(tok))
    )) {
      return true;
    }
    const declM = MATCHES_DECL_LINE_RE.exec(codeText);
    if (declM?.[1]) {
      const declLower = declM[1].toLowerCase();
      if (
        (queryLower.length >= 2 && declLower.includes(queryLower))
        || queryTokens.some(tok => declLower.includes(tok))
      ) {
        return true;
      }
    }
  }
  return false;
}

const MATCHES_GENERATED_RE = /\.(?:pb\.go|pb\.ts|pb\.js|pb\.rs|gen\.[^/.]+|generated\.[^/.]+)$|_grpc\.pb\.go$|_pb2\.py$|(?:^|\/)generated\//i;
const MATCHES_MOCK_RE = /(?:^|\/)mocks?\/|(?:\.|_)mock\.[^/.]+$|(^|\/)mock_[^/]+$/i;

function collapseMatchesTailGroup(group: { path: string; blocks: string[][] }): string {
  const firstHeader = group.blocks[0]?.[0] ?? `### ${group.path}`;
  const hashed = /^### \[([^#\]]+#[A-Fa-f0-9]+)\]/.exec(firstHeader);
  const label = hashed?.[1] ? `[${hashed[1]}]` : group.path;
  const lineNums: number[] = [];
  const seenLines = new Set<number>();
  for (const blk of group.blocks) {
    for (const row of blk) {
      const m = /^(\d+):/.exec(row);
      if (m?.[1]) {
        const ln = Number(m[1]);
        if (Number.isInteger(ln) && !seenLines.has(ln)) {
          seenLines.add(ln);
          lineNums.push(ln);
        }
      }
    }
  }
  lineNums.sort((a, b) => a - b);
  const kindLabel = MATCHES_GENERATED_RE.test(group.path)
    ? "generated"
    : MATCHES_MOCK_RE.test(group.path)
      ? "mock"
      : "test";
  const count = lineNums.length;
  const shownLines = lineNums.slice(0, 6).map(n => `L${n}`).join(", ");
  const moreTag = lineNums.length > 6 ? `, +${lineNums.length - 6} more` : "";
  const countWord = count === 1 ? "match" : "matches";
  return count > 0
    ? `### ${label} (${count} ${kindLabel} ${countWord} at ${shownLines}${moreTag})`
    : `### ${label} (${kindLabel} matches collapsed)`;
}

function reorderMatchesFileSections(
  text: string,
  query: string,
  options: { collapseTestTail?: boolean } = {},
): { text: string; collapsedPaths: Set<string> } {
  const collapsedPaths = new Set<string>();
  const lines = text.split("\n");
  const firstSectionIdx = lines.findIndex(line => line.startsWith("### "));
  if (firstSectionIdx < 0) return { text, collapsedPaths };
  let footerStartIdx = lines.length;
  for (let i = firstSectionIdx + 1; i < lines.length; i++) {
    if (MATCHES_FOOTER_START_RE.test(lines[i]!)) {
      footerStartIdx = i;
      break;
    }
  }

  const preamble = lines.slice(0, firstSectionIdx);
  while (preamble.length > 0 && preamble[preamble.length - 1] === "") preamble.pop();

  const bodyLines = lines.slice(firstSectionIdx, footerStartIdx);
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") bodyLines.pop();

  const footer = lines.slice(footerStartIdx);

  const rawBlocks: Array<{ path: string; lines: string[] }> = [];
  let current: { path: string; lines: string[] } | undefined;
  for (const line of bodyLines) {
    if (line.startsWith("### ")) {
      if (current) {
        while (current.lines.length > 0 && current.lines[current.lines.length - 1] === "") current.lines.pop();
        rawBlocks.push(current);
      }
      current = { path: extractMatchesSectionPath(line), lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) {
    while (current.lines.length > 0 && current.lines[current.lines.length - 1] === "") current.lines.pop();
    rawBlocks.push(current);
  }

  const fileGroups: Array<{ path: string; blocks: string[][]; originalIndex: number; tier: number }> = [];
  const byPath = new Map<string, { path: string; blocks: string[][]; originalIndex: number; tier: number }>();
  for (const blk of rawBlocks) {
    let group = byPath.get(blk.path);
    if (!group) {
      group = { path: blk.path, blocks: [], originalIndex: fileGroups.length, tier: 1 };
      byPath.set(blk.path, group);
      fileGroups.push(group);
    }
    group.blocks.push(blk.lines);
  }
  if (fileGroups.length < 2) return { text, collapsedPaths };

  const queryLower = query.trim().toLowerCase();
  const queryTokens = queryLower.split(/[^a-z0-9_$]+/).filter(t => t.length >= 2);

  for (const group of fileGroups) {
    if (MATCHES_TEST_MOCK_GEN_RE.test(group.path)) {
      group.tier = 3;
    } else if (MATCHES_DOC_RE.test(group.path)) {
      group.tier = 2;
    } else if (group.blocks.some(b => blockHasMatchingAstDecl(b, queryLower, queryTokens))) {
      group.tier = 0;
    } else {
      group.tier = 1;
    }
  }

  const sorted = [...fileGroups].sort((a, b) => a.tier - b.tier || a.originalIndex - b.originalIndex);
  const hasProdOrDef = sorted.some(g => g.tier === 0 || g.tier === 1);
  const shouldCollapseTail = Boolean(options.collapseTestTail && hasProdOrDef && sorted.some(g => g.tier === 3));
  if (!shouldCollapseTail && sorted.every((g, i) => g === fileGroups[i])) return { text, collapsedPaths };

  const outBlocks: string[] = [];
  if (preamble.length > 0) outBlocks.push(preamble.join("\n"));
  for (const group of sorted) {
    if (shouldCollapseTail && group.tier === 3) {
      collapsedPaths.add(group.path);
      outBlocks.push(collapseMatchesTailGroup(group));
    } else {
      for (const blk of group.blocks) {
        outBlocks.push(blk.join("\n"));
      }
    }
  }
  if (footer.length > 0) {
    const filteredFooter = collapsedPaths.size > 0
      ? footer.filter(line => {
          const authM = /^\[([^#\]]+)#[A-Fa-f0-9]+\]\s+lines\s/.exec(line);
          return !(authM?.[1] && collapsedPaths.has(authM[1]));
        })
      : footer;
    if (filteredFooter.length > 0) outBlocks.push(filteredFooter.join("\n"));
  }
  return { text: outBlocks.join("\n\n"), collapsedPaths };
}

function resolvedGrepInterpretation(nativeText: string, fallback: string): string {
  return nativeText.match(/^Resolved:\s*(.+)$/mi)?.[1]?.trim() || fallback;
}

function compactGrepPath(value: string, root: string): string {
  if (!value) return value;
  const normalized = value.replace(/\\/g, "/");
  const rootNormalized = root.replace(/\\/g, "/").replace(/\/$/, "");
  const canonicalRoot = canonicalProjectPath(root).replace(/\\/g, "/").replace(/\/$/, "");
  const canonicalValue = isAbsolute(value) ? canonicalProjectPath(value).replace(/\\/g, "/") : normalized;
  for (const prefix of new Set([rootNormalized, canonicalRoot])) {
    if (canonicalValue === prefix || normalized === prefix) return ".";
    if (canonicalValue.startsWith(`${prefix}/`)) return canonicalValue.slice(prefix.length + 1);
    if (normalized.startsWith(`${prefix}/`)) return normalized.slice(prefix.length + 1);
  }
  if (isAbsolute(value)) {
    const rel = relative(canonicalRoot, canonicalValue).replace(/\\/g, "/");
    if (rel && !rel.startsWith("../")) return rel;
  }
  return normalized;
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

// Remove only admitted, snapshot-validated source bytes from their surviving
// native display occurrences. Tokenize this representation once: token counts
// are not additive, so subtracting independently tokenized rows is incorrect.
function rankedChargeableText(options: {
  text: string; nativeText: string; sourceRoot: string; spans: Record<string, unknown>[]; matches: Record<string, unknown>[];
  authorities: Awaited<ReturnType<typeof prepareSourceAuthority>>["authorities"]; sourceSnapshots: NativeSourceSnapshot[];
}): string {
  const { text, sourceRoot, matches, authorities, sourceSnapshots } = options;
  let nativeText = options.nativeText, spans = options.spans;
  let origin = text.indexOf(nativeText);
  if (!nativeText || origin !== text.lastIndexOf(nativeText)) return text;
  // The composer can remove these generated notices, never source rows. Map
  // occurrences through exactly those deletions; no fuzzy/source-text matching.
  if (origin < 0) {
    for (const mask of [1, 2, 3]) {
      let oldOffset = 0, newOffset = 0;
      const kept: string[] = [], projected: Record<string, unknown>[] = [];
      for (const line of options.nativeText.split("\n")) {
        const length = Buffer.byteLength(line);
        const remove = mask & 1 && line.startsWith("Requested documentation evidence unavailable:")
          || mask & 2 && (/^More: cursor\s+/.test(line) || /^\d+ retained source\/evidence group\(s\) remain; compact locators are not completed rich evidence\.$/.test(line));
        if (!remove) {
          if (kept.length) newOffset++;
          for (const span of options.spans.filter(span => Number(span.startByte) >= oldOffset && Number(span.endByte) <= oldOffset + length)) {
            projected.push({ ...span, startByte: newOffset + Number(span.startByte) - oldOffset, endByte: newOffset + Number(span.endByte) - oldOffset });
          }
          kept.push(line); newOffset += length;
        }
        oldOffset += length + 1;
      }
      const candidate = kept.join("\n"), found = text.indexOf(candidate);
      if (candidate && found >= 0 && found === text.lastIndexOf(candidate)) {
        nativeText = candidate; spans = projected; origin = found; break;
      }
    }
  }
  if (origin < 0) return text;
  const nativeBytes = Buffer.from(nativeText, "utf8"), bytes = Buffer.from(text, "utf8");
  const prefixBytes = Buffer.byteLength(text.slice(0, origin), "utf8");
  const seen = new Set<string>();
  const removals: Array<{ start: number; end: number }> = [];
  for (const span of [...spans].sort((a, b) => Number(a.startByte) - Number(b.startByte))) {
    if (span.role !== "matching" || typeof span.path !== "string" || typeof span.rawDigest !== "string"
      || ![span.line, span.startByte, span.endByte, span.targetStart, span.targetEnd].every(Number.isSafeInteger)) continue;
    const line = Number(span.line), start = Number(span.startByte), end = Number(span.endByte);
    if (line < 1 || start < 0 || start > end || end > nativeBytes.length
      || Number(span.targetStart) < 1 || Number(span.targetEnd) < Number(span.targetStart)) continue;
    const path = resolve(sourceRoot, span.path);
    const authority = authorities.find(item => item.evidence.canonicalPath === path);
    if (!authority) continue;
    const source = sourceSnapshots.find(item => item.canonicalPath === path && item.rawDigest === span.rawDigest);
    const row = authority.evidence.rows.find(row => row.line === line && row.visibility === "visible_complete" && row.transformation === "verbatim");
    if (!source || !row || !matches.some(match => {
      const location = match.location as Record<string, unknown> | undefined;
      const identity = match.sourceIdentity as Record<string, unknown> | undefined;
      const admittedIdentity = span.sourceIdentity as Record<string, unknown> | undefined;
      if (identity != null) {
        if (typeof identity !== "object" || Array.isArray(identity) || !Number.isSafeInteger(identity.startByte)
          || !Number.isSafeInteger(identity.endByte) || Number(identity.startByte) < 0
          || Number(identity.endByte) <= Number(identity.startByte) || Number(identity.endByte) > Buffer.byteLength(source.text)
          || typeof identity.syntaxKind !== "string" || !identity.syntaxKind || !admittedIdentity
          || ["startByte", "endByte", "syntaxKind"].some(key => identity[key] !== admittedIdentity[key])) return false;
      } else if (admittedIdentity != null) return false;
      return match.role === "definition" && typeof location?.path === "string"
        && canonicalProjectPath(resolve(sourceRoot, location.path)) === path
        && location.start === span.targetStart && location.end === span.targetEnd;
    })) continue;
    const expected = Buffer.from(row.text, "utf8");
    if (end - start !== expected.length || !nativeBytes.subarray(start, end).equals(expected)
      || end < nativeBytes.length && nativeBytes[end] !== 10) continue;
    const lineStart = nativeBytes.lastIndexOf(10, Math.max(0, start - 1)) + 1;
    const gutter = nativeBytes.subarray(lineStart, start).toString("utf8");
    if (gutter !== `${line}: ` && !new RegExp(`^\\[${line}-[0-9]+\\]: $`).test(gutter)) continue;
    const key = `${path}\0${source.rawDigest}\0${line}`;
    if (seen.has(key) || (removals.at(-1)?.end ?? 0) > prefixBytes + start) continue;
    seen.add(key);
    removals.push({ start: prefixBytes + start, end: prefixBytes + end });
  }
  const parts: Buffer[] = [];
  let offset = 0;
  for (const removal of removals) { parts.push(bytes.subarray(offset, removal.start)); offset = removal.end; }
  parts.push(bytes.subarray(offset));
  return Buffer.concat(parts).toString("utf8");
}

function globPatternToRegExp(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 2;
        if (pattern[i] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        i += 1;
        out += "[^/]*";
      }
    } else if (ch === "?") {
      i += 1;
      out += "[^/]";
    } else if (ch === "{") {
      const end = pattern.indexOf("}", i + 1);
      if (end > i) {
        const alts = pattern.slice(i + 1, end).split(",").map(s => s.replace(/[.+^$|()[\]\\]/g, "\\$&"));
        out += `(?:${alts.join("|")})`;
        i = end + 1;
      } else {
        out += "\\{";
        i += 1;
      }
    } else if ("+^$.()|[]\\".includes(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return new RegExp(`${out}$`);
}

function splitGlobPatternSpec(globSpec: unknown): string[] {
  const rawList = typeof globSpec === "string"
    ? [globSpec]
    : Array.isArray(globSpec)
      ? globSpec.filter((item): item is string => typeof item === "string")
      : [];
  const out: string[] = [];
  for (const raw of rawList) {
    let braceDepth = 0;
    let bracketDepth = 0;
    let cur = "";
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!;
      if (ch === "{" && bracketDepth === 0) braceDepth++;
      else if (ch === "}" && bracketDepth === 0 && braceDepth > 0) braceDepth--;
      else if (ch === "[") bracketDepth++;
      else if (ch === "]" && bracketDepth > 0) bracketDepth--;
      if (ch === "," && braceDepth === 0 && bracketDepth === 0) {
        const t = cur.trim();
        if (t) out.push(t);
        cur = "";
        continue;
      }
      cur += ch;
    }
    const tail = cur.trim();
    if (tail) out.push(tail);
  }
  return out;
}

function compileGrepGlobFilter(globSpec: unknown): ((relPath: string) => boolean) | undefined {
  const tokens = splitGlobPatternSpec(globSpec);
  if (tokens.length === 0) return undefined;
  const includes: Array<(norm: string, base: string) => boolean> = [];
  const excludes: Array<(norm: string, base: string) => boolean> = [];
  for (const rawTok of tokens) {
    const isNeg = rawTok.startsWith("!");
    const pat = (isNeg ? rawTok.slice(1) : rawTok).trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!pat) continue;
    const hasSlash = pat.includes("/");
    const re = globPatternToRegExp(pat);
    const matcher = hasSlash
      ? (norm: string, _base: string) => re.test(norm)
      : (norm: string, base: string) => re.test(base) || (isNeg && norm.split("/").some(seg => re.test(seg)));
    if (isNeg) excludes.push(matcher);
    else includes.push(matcher);
  }
  if (includes.length === 0 && excludes.length === 0) return undefined;
  return (relPath: string): boolean => {
    const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    const base = norm.includes("/") ? norm.slice(norm.lastIndexOf("/") + 1) : norm;
    if (includes.length > 0 && !includes.some(fn => fn(norm, base))) return false;
    if (excludes.length > 0 && excludes.some(fn => fn(norm, base))) return false;
    return true;
  };
}

function regexLookingToken(pattern: string): boolean {
  return /(?:\||\(|\[[^\]]*\]|\.\*|\.\+|\{\d+(?:,\d*)?\}|\^|\$)/.test(pattern);
}

function isMultiWordConceptualQuery(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || /[\\^$*+?()[\]{}|]/.test(trimmed)) return false;
  const words = trimmed.split(/\s+/);
  if (words.length < 2 || words.length > 6) return false;
  return words.every(word => /^[A-Za-z0-9_'-]{2,}$/.test(word) && /[A-Za-z]/.test(word));
}

function isNaturalLanguageFallbackQuery(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || /(?:[\\^$*+?()[\]{}|]|\.\*|\.\+)/.test(trimmed)) return false;
  const words = trimmed.split(/\s+/);
  if (words.length < 3) return false;
  return words.every(word => /^[A-Za-z0-9_.'-]+$/.test(word) && /[A-Za-z]/.test(word));
}

const CLEAR_QUESTION_PREFIX_RE = /^(?:how|where|why|what|which|when|who)\s+/i;

/**
 * DF-08: Pre-skip wasted literal scan when `output` is omitted, `syntax` is `"auto"`,
 * and `pattern` is a >=5-word natural-language interrogative question with no regex metacharacters.
 */
function isClearQuestionQuery(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!CLEAR_QUESTION_PREFIX_RE.test(trimmed)) return false;
  const words = trimmed.split(/\s+/);
  if (words.length < 5) return false;
  return isNaturalLanguageFallbackQuery(trimmed);
}

interface CompactRankedCandidate {
  id: number;
  rank: number;
  baseRank: number;
  relPath: string;
  canonicalPath: string;
  symbol: string;
  kind: string;
  start: number;
  end: number;
  tag: string;
  rawText: string;
  rawDigest: string;
  digest: string;
  keyLines: Array<{ line: number; text: string; clipped: boolean }>;
  excerpt: string;
  contentHash: string;
  coveredStems: Set<string>;
  isDoc: boolean;
}

const RANKED_QUERY_STOP_WORDS = new Set([
  "the", "and", "for", "with", "how", "does", "when", "what", "where", "from",
  "that", "this", "into", "during", "over", "under", "about", "between", "through",
  "are", "not", "its", "has", "can", "via", "use", "using", "file", "files",
  "code", "function", "method", "class", "type", "struct",
]);

function lightStemQueryTerm(raw: string): string {
  let s = raw.toLowerCase();
  if (s.length < 4) return s;
  const suffixes = [
    "ations", "ation", "itions", "ition", "izers", "izer", "izing", "ising",
    "izes", "ises", "ize", "ise", "ities", "ity", "ments", "ment",
    "ings", "ing", "ers", "er", "ies", "ied", "ed", "es", "ty", "ly", "s", "e",
  ];
  for (const suf of suffixes) {
    if (s.endsWith(suf) && s.length - suf.length >= 4) {
      s = s.slice(0, -suf.length);
      break;
    }
  }
  return s;
}

interface QueryAspectTerm {
  raw: string;
  stem: string;
}

function extractQueryAspects(pattern: string): QueryAspectTerm[] {
  const rawTokens = pattern
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3 && !RANKED_QUERY_STOP_WORDS.has(t));
  const byStem = new Map<string, QueryAspectTerm>();
  for (const raw of rawTokens) {
    const stem = lightStemQueryTerm(raw);
    if (!byStem.has(stem)) byStem.set(stem, { raw, stem });
  }
  return [...byStem.values()];
}

function extractQueryTermsForSnippet(pattern: string): string[] {
  return extractQueryAspects(pattern).map(a => a.raw);
}

function qualifyCompactSymbolName(
  symbol: string,
  fileLines: string[],
  start: number,
  relPath: string,
): string {
  if (!symbol || symbol.includes(".") || symbol.includes("::")) return symbol;
  const ext = relPath.slice(relPath.lastIndexOf(".")).toLowerCase();
  const lineIdx = Math.max(0, Math.min(fileLines.length - 1, start - 1));
  const firstLine = fileLines[lineIdx] ?? "";
  if (ext === ".go") {
    const header = `${firstLine} ${fileLines[lineIdx + 1] ?? ""}`;
    const m = /^\s*func\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]+\])?\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\b/.exec(header);
    if (m?.[1] && m[2] === symbol) {
      return `${m[1]}.${symbol}`;
    }
  } else if (ext === ".rs") {
    const fnMatch = /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(firstLine);
    if (fnMatch && fnMatch[1]!.length > 0 && fnMatch[2] === symbol) {
      const fnIndent = fnMatch[1]!.length;
      for (let i = lineIdx - 1; i >= Math.max(0, lineIdx - 80); i--) {
        const row = fileLines[i] ?? "";
        const implM = /^(\s*)impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/.exec(row);
        if (implM && implM[1]!.length < fnIndent && implM[2]) {
          return `${implM[2]}::${symbol}`;
        }
      }
    }
  }
  return symbol;
}

function selectCompactKeyLines(
  fileLines: string[],
  start: number,
  end: number,
  queryTerms: string[],
  maxLines = 5,
): Array<{ line: number; text: string; clipped: boolean }> {
  const clampedStart = Math.max(1, Math.min(fileLines.length, start));
  const clampedEnd = Math.max(clampedStart, Math.min(fileLines.length, end));
  const span = clampedEnd - clampedStart + 1;
  const formatVerbatimLine = (raw: string): { text: string; clipped: boolean } => {
    if (raw.length <= 200) return { text: raw, clipped: false };
    return { text: `${raw.slice(0, 199)}…`, clipped: true };
  };
  if (span <= maxLines) {
    const all: Array<{ line: number; text: string; clipped: boolean }> = [];
    for (let ln = clampedStart; ln <= clampedEnd; ln++) {
      const formatted = formatVerbatimLine(fileLines[ln - 1] ?? "");
      all.push({ line: ln, text: formatted.text, clipped: formatted.clipped });
    }
    return all;
  }
  const chosen = new Set<number>([clampedStart]);
  if (clampedStart + 1 <= clampedEnd && (fileLines[clampedStart] ?? "").trim().length > 0) {
    chosen.add(clampedStart + 1);
  }
  const queryStems = queryTerms.map(t => ({ raw: t.toLowerCase(), stem: lightStemQueryTerm(t) }));
  const coveredStems = new Set<string>();
  const markLineStems = (text: string) => {
    const low = text.toLowerCase();
    for (const { raw: term, stem } of queryStems) {
      if (low.includes(term) || (stem.length >= 4 && low.includes(stem))) coveredStems.add(stem);
    }
  };
  for (const ln of chosen) markLineStems(fileLines[ln - 1] ?? "");
  const scored: Array<{ line: number; score: number; matchedStems: string[] }> = [];
  for (let ln = clampedStart + 1; ln <= clampedEnd; ln++) {
    if (chosen.has(ln)) continue;
    const raw = fileLines[ln - 1] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "{" || trimmed === "}") continue;
    const lower = trimmed.toLowerCase();
    let score = 0;
    const matchedStems: string[] = [];
    for (const { raw: term, stem } of queryStems) {
      if (lower.includes(term)) {
        score += 3;
        matchedStems.push(stem);
      } else if (stem.length >= 4 && lower.includes(stem)) {
        score += 2.2;
        matchedStems.push(stem);
      } else if (term.length >= 5 && lower.includes(term.slice(0, Math.max(4, term.length - 2)))) {
        score += 1.2;
        matchedStems.push(stem);
      }
    }
    if (matchedStems.length >= 2) score += matchedStems.length * 1.5;
    if (score > 0) scored.push({ line: ln, score, matchedStems });
  }
  // Greedily prefer lines that cover newly uncovered query terms so excerpts maximize aspect recall.
  const pool = [...scored];
  while (chosen.size < maxLines && pool.length > 0) {
    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const cand = pool[i]!;
      let novel = 0;
      for (const st of cand.matchedStems) if (!coveredStems.has(st)) novel++;
      const val = cand.score + novel * 4.0;
      if (val > bestVal || (val === bestVal && cand.line < pool[bestIdx]!.line)) {
        bestVal = val;
        bestIdx = i;
      }
    }
    const [pick] = pool.splice(bestIdx, 1);
    if (!pick) break;
    chosen.add(pick.line);
    for (const st of pick.matchedStems) coveredStems.add(st);
  }
  for (let ln = clampedStart + 1; ln <= clampedEnd && chosen.size < Math.min(maxLines, 4); ln++) {
    if ((fileLines[ln - 1] ?? "").trim()) chosen.add(ln);
  }
  return [...chosen].sort((a, b) => a - b).map(ln => {
    const formatted = formatVerbatimLine(fileLines[ln - 1] ?? "");
    return { line: ln, text: formatted.text, clipped: formatted.clipped };
  });
}

function computeCoveredAspectStems(
  aspects: QueryAspectTerm[],
  relPath: string,
  symbol: string,
  excerpt: string,
): Set<string> {
  const hay = `${relPath} ${symbol} ${excerpt}`.toLowerCase();
  const covered = new Set<string>();
  for (const aspect of aspects) {
    if (hay.includes(aspect.raw) || (aspect.stem.length >= 4 && hay.includes(aspect.stem))) {
      covered.add(aspect.stem);
    }
  }
  return covered;
}

async function buildCompactRankedNeighborhood(args: {
  structured: any;
  sourceRoot: string;
  scope: string;
  pattern: string;
  autoRankedFromZeroMatches: boolean;
  autoRankedQuestion?: boolean;
  sourceSnapshots: NativeSourceSnapshot[];
  remainingBudgetMs: number;
  signal?: AbortSignal;
  fetchAspectMatches?: (aspectQuery: string, timeoutMs: number) => Promise<Record<string, unknown>[]>;
}): Promise<{
  text: string;
  credits: Array<{ canonicalPath: string; text: string; rawDigest: string; tag: string; digest: string; lines: Set<number> }>;
  targets: GrepRankedTarget[];
} | undefined> {
  const rawMatches = nativeRecords(args.structured?.data?.matches);
  if (rawMatches.length === 0) return undefined;

  const aspects = extractQueryAspects(args.pattern);
  const queryTerms = aspects.map(a => a.raw);
  const snapshotByCanon = new Map<string, NativeSourceSnapshot>();
  for (const snap of args.sourceSnapshots) {
    snapshotByCanon.set(snap.canonicalPath, snap);
  }
  const fileCache = new Map<string, { rawText: string; rawDigest: string; normalized: string; lines: string[]; tag: string; digest: string } | null>();
  const loadFile = (absPath: string) => {
    const canon = canonicalProjectPath(absPath);
    if (fileCache.has(canon)) return { canon, data: fileCache.get(canon)! };
    const snap = snapshotByCanon.get(canon);
    if (snap) {
      const normalized = normalizeToLF(stripBom(snap.text).text);
      const lines = splitLogicalLines(normalized).lines;
      const tag = computeTag(normalized);
      const digest = createHash("sha256").update(normalized).digest("hex");
      const data = { rawText: snap.text, rawDigest: snap.rawDigest, normalized, lines, tag, digest };
      fileCache.set(canon, data);
      return { canon, data };
    }
    try {
      const st = statSync(canon);
      if (!st.isFile() || st.size > 512 * 1024) {
        fileCache.set(canon, null);
        return { canon, data: null };
      }
      const rawText = readFileSync(canon, "utf8");
      const rawDigest = createHash("sha256").update(rawText).digest("hex");
      const normalized = normalizeToLF(stripBom(rawText).text);
      const lines = splitLogicalLines(normalized).lines;
      const tag = computeTag(normalized);
      const digest = createHash("sha256").update(normalized).digest("hex");
      const data = { rawText, rawDigest, normalized, lines, tag, digest };
      fileCache.set(canon, data);
      return { canon, data };
    } catch {
      fileCache.set(canon, null);
      return { canon, data: null };
    }
  };

  const candidates: CompactRankedCandidate[] = [];
  const seenKeys = new Set<string>();
  const rawDistinctFiles = new Set(
    rawMatches.slice(0, 80).map(m => compactGrepPath(String((m.location as any)?.path ?? m.path ?? ""), args.sourceRoot)).filter(Boolean),
  ).size;
  const preS1MaxPerFile = rawDistinctFiles >= 4 ? 2 : 6;
  const preS1FileCounts = new Map<string, number>();

  const pushRawMatch = (match: Record<string, unknown>, maxPerFile: number, baseRankOverride?: number): boolean => {
    const loc = (match.location ?? {}) as Record<string, unknown>;
    const rawPath = String(loc.path ?? match.path ?? "").trim();
    if (!rawPath) return false;
    const absPath = isAbsolute(rawPath) ? rawPath : resolve(args.sourceRoot, rawPath);
    const relPath = compactGrepPath(absPath, args.sourceRoot);
    if ((preS1FileCounts.get(relPath) ?? 0) >= maxPerFile) return false;
    const start = Number(loc.start ?? match.start ?? 0);
    const end = Number(loc.end ?? match.end ?? start);
    const rawSymbol = String(match.symbol ?? match.name ?? loc.label ?? "match").trim();
    const kind = String(match.kind ?? match.role ?? loc.role ?? "symbol").trim();
    if (!Number.isInteger(start) || start < 1) return false;
    const { canon, data } = loadFile(absPath);
    if (!data || start > data.lines.length) return false;
    const symbol = qualifyCompactSymbolName(rawSymbol, data.lines, start, relPath);
    const dedupeKey = `${relPath}:${start}:${rawSymbol}`;
    if (seenKeys.has(dedupeKey)) return false;
    seenKeys.add(dedupeKey);
    const clampedEnd = Number.isInteger(end) && end >= start ? Math.min(data.lines.length, end) : start;
    const isMd = /\.mdx?$/i.test(relPath);
    const keyLines = selectCompactKeyLines(data.lines, start, clampedEnd, queryTerms, isMd ? 3 : 5);
    const excerpt = keyLines.map(r => `${r.line}: ${r.text}`).join("\n").slice(0, 420);
    const spanText = data.lines.slice(start - 1, Math.min(clampedEnd, start + 240)).join("\n");
    const contentHash = createHash("sha256")
      .update(`${relPath}\0${symbol}\0${start}..${clampedEnd}\0${excerpt}`)
      .digest("hex");
    const coveredStems = computeCoveredAspectStems(aspects, relPath, symbol, spanText);
    preS1FileCounts.set(relPath, (preS1FileCounts.get(relPath) ?? 0) + 1);
    const nextRank = candidates.length + 1;
    candidates.push({
      id: nextRank,
      rank: nextRank,
      baseRank: baseRankOverride ?? nextRank,
      relPath,
      canonicalPath: canon,
      symbol,
      kind,
      start,
      end: clampedEnd,
      tag: data.tag,
      rawText: data.rawText,
      rawDigest: data.rawDigest,
      digest: data.digest,
      keyLines,
      excerpt,
      contentHash,
      coveredStems,
      isDoc: isMd,
    });
    return true;
  };

  // Widen candidate pool to top-32 diverse symbols so multi-aspect owners are reachable by S1 + xQuAD.
  for (const match of rawMatches) {
    if (candidates.length >= 32) break;
    pushRawMatch(match, preS1MaxPerFile);
  }
  if (candidates.length === 0) return undefined;

  const primaryCount = candidates.length;
  // xQuAD Sub-Query Aspect Fusion for compound multi-aspect queries (>=4 content terms):
  // When >=2 aspects are absent from top-6 (or >=1 absent / >=3 scarce on long >=6-term queries),
  // run ONE bounded sub-query for the underrepresented aspects and fuse its top owners into the pool.
  if (args.fetchAspectMatches && aspects.length >= 4 && args.remainingBudgetMs > 2_000 && !args.signal?.aborted) {
    const top6 = candidates.slice(0, 6);
    const stemFreqTop6 = new Map<string, number>();
    for (const c of top6) {
      for (const s of c.coveredStems) stemFreqTop6.set(s, (stemFreqTop6.get(s) ?? 0) + 1);
    }
    const uncovered = aspects.filter(a => (stemFreqTop6.get(a.stem) ?? 0) === 0);
    const sparse = aspects
      .filter(a => (stemFreqTop6.get(a.stem) ?? 0) === 1 && a.raw.length >= 5)
      .sort((a, b) => b.raw.length - a.raw.length);
    const anchor = aspects
      .filter(a => (stemFreqTop6.get(a.stem) ?? 0) >= 2 && a.raw.length >= 4)
      .sort((a, b) => (stemFreqTop6.get(a.stem) ?? 0) - (stemFreqTop6.get(b.stem) ?? 0) || b.raw.length - a.raw.length)[0];
    const needsAspectFusion = uncovered.length >= 2 || (aspects.length >= 6 && (uncovered.length >= 1 || sparse.length >= 2));
    if (needsAspectFusion) {
      const subTerms = [
        ...uncovered.slice(0, 3),
        ...sparse.slice(0, 2),
        ...(anchor ? [anchor] : []),
      ].map(a => a.raw).slice(0, 5);
      if (subTerms.length >= 2) {
        try {
          const aspectRaw = await args.fetchAspectMatches(
            subTerms.join(" "),
            Math.min(1_500, Math.max(400, Math.floor(args.remainingBudgetMs - 1_500))),
          );
          let fused = 0;
          for (const m of aspectRaw) {
            if (fused >= 6 || candidates.length >= 30) break;
            // Allow up to 3 entries per file for fused orthogonal aspect functions (e.g. a second
            // handler in the same module that covers uncovered aspects) while capping normal files.
            if (pushRawMatch(m, Math.max(preS1MaxPerFile, 3), 2 + fused)) {
              fused++;
            }
          }
        } catch {
          // Fail open if sub-query times out or errors.
        }
      }
    }
  }

  let scoredPool: Array<{ cand: CompactRankedCandidate; baseNormScore: number }> = candidates.map(c => ({
    cand: c,
    baseNormScore: 1 / (1 + 0.12 * Math.max(0, c.baseRank - 1)),
  }));
  let s1Used = false;
  const s1ApiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (s1ApiKey && process.env.JEITO_CODE_S1 !== "0" && candidates.length >= 2 && args.remainingBudgetMs > 1_500) {
    const dbPath = projectNavigationCodeS1CacheDbPath(args.sourceRoot);
    let db: ReturnType<typeof openDocsDatabase> | undefined;
    try {
      mkdirSync(dirname(dbPath), { recursive: true });
      db = openDocsDatabase(dbPath, { readonly: false, timeoutMs: 800 });
      ensureDocsSchema(db);
      // Pack the 20-candidate S1 batch: always keep top-4 raw lexical leaders (so co-located
      // dual-function owners like `callHook` + `normalizeToolCall` both reach S1), then add
      // file-diverse leaders (1 per distinct file up to 16), then fused aspect owners & tail.
      const s1Pool: CompactRankedCandidate[] = [];
      const s1Ids = new Set<number>();
      const s1Files = new Set<string>();
      for (const c of candidates.slice(0, Math.min(4, primaryCount))) {
        s1Files.add(c.relPath);
        s1Ids.add(c.id);
        s1Pool.push(c);
      }
      for (const c of candidates.slice(0, primaryCount)) {
        if (s1Pool.length >= 16) break;
        if (s1Ids.has(c.id) || s1Files.has(c.relPath)) continue;
        s1Files.add(c.relPath);
        s1Ids.add(c.id);
        s1Pool.push(c);
      }
      const fusedSlice = candidates.slice(primaryCount).filter(c => !s1Ids.has(c.id)).slice(0, 4);
      for (const c of fusedSlice) {
        if (s1Pool.length >= 20) break;
        s1Ids.add(c.id);
        s1Pool.push(c);
      }
      const tailBudget = Math.max(0, 20 - s1Pool.length);
      if (tailBudget > 0) {
        const tailBest = candidates
          .filter(c => !s1Ids.has(c.id))
          .sort((a, b) => b.coveredStems.size - a.coveredStems.size || a.baseRank - b.baseRank)
          .slice(0, tailBudget);
        s1Pool.push(...tailBest);
      }
      const s1Input: S1RerankCandidate[] = s1Pool.map(c => ({
        id: c.id,
        docPath: c.relPath,
        title: c.symbol,
        hierarchy: `${c.relPath}::${c.symbol} (${c.kind})`,
        contentHash: c.contentHash,
        snippet: c.excerpt,
      }));
      const s1Out = await rerankCandidatesWithSystemOne({
        db,
        query: args.pattern,
        candidates: s1Input,
        apiKey: s1ApiKey,
        timeoutMs: Math.min(2_500, Math.max(1_200, Math.floor(args.remainingBudgetMs - 500))),
        signal: args.signal,
      });
      if (s1Out.newCacheRows.length > 0) {
        persistS1CacheRows(dbPath, s1Out.newCacheRows);
      }
      if (s1Out.scores.size > 0) {
        s1Used = true;
        const rrfMap = computePositionAwareRrf([
          { weight: 2, items: candidates.map(c => ({ id: c.id, rawScore: 1 / c.baseRank })) },
        ]);
        const maxRrf = Math.max(1e-9, ...rrfMap.values());
        const rescored = candidates.map(c => {
          const rrfNorm = (rrfMap.get(c.id) ?? 0) / maxRrf;
          const s1 = s1Out.scores.get(c.id);
          let blended = rrfNorm;
          if (s1) {
            const rawBlend = blendPositionAwareRrf(c.baseRank, rrfNorm, s1.relevant);
            blended = s1.relevant < 0.15 ? Math.min(0.20 * rrfNorm, rawBlend) : rawBlend;
          }
          return { cand: c, blended };
        });
        rescored.sort((a, b) => b.blended - a.blended || a.cand.baseRank - b.cand.baseRank);
        const maxBlended = Math.max(1e-9, rescored[0]?.blended ?? 1);
        scoredPool = rescored.map(r => ({
          cand: r.cand,
          baseNormScore: r.blended / maxBlended,
        }));
      }
    } catch {
      // Fail open on timeout, offline, or read-only cache FS.
    } finally {
      try { db?.close(); } catch {}
    }
  }

  // Wave-2 HITS centrality boost (`authority / (1 + hub)`) when `graph.sqlite` is warm (<2ms);
  // cold repos trigger non-blocking background warm-up with zero Turn-1 delay.
  if (scoredPool.length >= 2 && !args.signal?.aborted) {
    try {
      const uniquePaths = [...new Set(scoredPool.map(item => item.cand.relPath))];
      const hitsRes = await graphQueryWithPiNav<{
        scores?: Record<string, { authority: number; hub: number; boost: number; peerIn?: number; peerOut?: number }>;
      }>({
        root: args.sourceRoot,
        op: "hits_scores",
        paths: uniquePaths,
        timeoutMs: 250,
        signal: args.signal,
      });
      if (hitsRes?.ready === false) {
        scheduleBackgroundGraphWarmup(args.sourceRoot);
      } else if (hitsRes?.ready === true && hitsRes.scores && typeof hitsRes.scores === "object") {
        let maxBoost = 0;
        let maxPeerIn = 0;
        for (const item of scoredPool) {
          const entry = hitsRes.scores[item.cand.relPath];
          const b = Number(entry?.boost ?? 0);
          const pin = Number(entry?.peerIn ?? 0);
          if (b > maxBoost) maxBoost = b;
          if (pin > maxPeerIn) maxPeerIn = pin;
        }
        const boostedPeerFiles = new Set<string>();
        scoredPool = scoredPool.map(item => {
          const entry = hitsRes.scores?.[item.cand.relPath];
          const authority = Number(entry?.authority ?? 0);
          const hub = Number(entry?.hub ?? 0);
          const boost = Number(entry?.boost ?? 0);
          const peerIn = Number(entry?.peerIn ?? 0);
          let score = item.baseNormScore;
          if (hub > 3 * authority && authority < 0.01 && peerIn === 0) {
            // Pure dispatch hub with no query-subgraph authority: gentle 0.92x demotion.
            score *= 0.92;
          } else if (maxBoost > 1e-6 && boost > 0 && authority >= 0.01) {
            // Gentle global tie-break up to 1.06x; leaf domain files with authority == 0 stay 1.0x.
            score *= 1.0 + 0.06 * (boost / maxBoost);
          }
          // Kleinberg query-subgraph core authority: reward shared subsystem cores referenced by
          // >=2 other files in this query's own candidate pool (scale-invariant, never hurts leaves).
          // Active orchestrators (`peerOut > 0`) receive full weight; passive type-only leaves get half.
          if (peerIn >= 2 && maxPeerIn >= 2 && !boostedPeerFiles.has(item.cand.relPath)) {
            boostedPeerFiles.add(item.cand.relPath);
            const peerOut = Number(entry?.peerOut ?? 0);
            const ratio = peerIn / maxPeerIn;
            const peerSupport = Math.pow(ratio, 1.5) * (peerIn / (peerIn + 1));
            const weight = peerOut > 0 ? 0.68 : 0.34;
            score += weight * peerSupport;
          }
          return { cand: item.cand, baseNormScore: score };
        });
        scoredPool.sort((a, b) => b.baseNormScore - a.baseNormScore || a.cand.baseRank - b.cand.baseRank);
      }
    } catch {
      // Fail open on cold/missing graph.
    }
  }

  // xQuAD Greedy Marginal Query-Term Coverage + Per-File Diversity over the candidate pool.
  const K = Math.min(6, scoredPool.length);
  const distinctFiles = new Set(scoredPool.map(item => item.cand.relPath)).size;
  const selected: CompactRankedCandidate[] = [];
  const remaining = [...scoredPool];
  const selectedFiles = new Set<string>();
  const coveredSoFar = new Set<string>();

  if (remaining.length > 0) {
    const first = remaining.shift()!;
    selected.push(first.cand);
    selectedFiles.add(first.cand.relPath);
    for (const s of first.cand.coveredStems) coveredSoFar.add(s);
  }

  while (selected.length < K && remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i]!;
      let newlyCovered = 0;
      for (const s of item.cand.coveredStems) {
        if (!coveredSoFar.has(s)) newlyCovered++;
      }
      const newlyCoveredFraction = aspects.length > 0 ? newlyCovered / aspects.length : 0;
      const totalCoveredFraction = aspects.length > 0 ? item.cand.coveredStems.size / aspects.length : 0;
      const sameFileAlreadySelected = selectedFiles.has(item.cand.relPath);
      const isMetaDoc = /(?:^|\/)(?:AGENTS|CONTRIBUTING|CHANGELOG|CODE_OF_CONDUCT|SECURITY)\.md$/i.test(item.cand.relPath);
      const metaDocPenalty = isMetaDoc ? 0.45 : 0;
      const sameFilePenalty = !sameFileAlreadySelected
        ? 0
        : !item.cand.isDoc && newlyCovered > 0
          ? 0.18
          : distinctFiles >= K
            ? 0.55
            : 0.35;
      const marginalScore = item.baseNormScore
        + 0.38 * newlyCoveredFraction
        + 0.24 * totalCoveredFraction
        - sameFilePenalty
        - metaDocPenalty;
      if (marginalScore > bestScore) {
        bestScore = marginalScore;
        bestIdx = i;
      }
    }
    const [chosen] = remaining.splice(bestIdx, 1);
    if (!chosen) break;
    selected.push(chosen.cand);
    selectedFiles.add(chosen.cand.relPath);
    for (const s of chosen.cand.coveredStems) coveredSoFar.add(s);
  }

  const totalFound = Number(args.structured?.completeness?.total ?? rawMatches.length);
  const header1 = args.autoRankedFromZeroMatches
    ? `# Search: ${JSON.stringify(args.pattern)} · [SELECTED · 0 literal matches -> ranked structural neighborhood${s1Used ? " · S1" : ""}]`
    : args.autoRankedQuestion
      ? `# Search: ${JSON.stringify(args.pattern)} · [SELECTED · question -> ranked structural neighborhood${s1Used ? " · S1" : ""}]`
      : `Ranked behavior search: ${JSON.stringify(args.pattern)} · [SELECTED · ranked neighborhood${s1Used ? " · S1" : ""}]`;
  const header2 = `Route: behavior discovery · Scope: ${compactGrepPath(args.scope, args.sourceRoot)} · ${selected.length}/${totalFound} owners`;
  const blocks: string[] = [`${header1}\n${header2}`];
  const creditMap = new Map<string, { canonicalPath: string; text: string; rawDigest: string; tag: string; digest: string; lines: Set<number>; clippedLines: Set<number> }>();

  for (const cand of selected) {
    const rangeTag = cand.end > cand.start ? `:${cand.start}..${cand.end}` : `:${cand.start}`;
    const cardLines: string[] = [`# ${cand.symbol} — ${cand.relPath} #${cand.tag} ${rangeTag}`];
    let prevLine: number | undefined;
    for (const row of cand.keyLines) {
      if (prevLine !== undefined && row.line > prevLine + 1) cardLines.push("…");
      cardLines.push(`${row.line}: ${row.text}`);
      prevLine = row.line;
    }
    blocks.push(cardLines.join("\n"));

    const verbatimLines = cand.keyLines.filter(row => !row.clipped).map(row => row.line);
    const clippedRows = cand.keyLines.filter(row => row.clipped).map(row => row.line);
    if (verbatimLines.length > 0 || clippedRows.length > 0) {
      let credit = creditMap.get(cand.canonicalPath);
      if (!credit) {
        credit = {
          canonicalPath: cand.canonicalPath,
          text: cand.rawText,
          rawDigest: cand.rawDigest,
          tag: cand.tag,
          digest: cand.digest,
          lines: new Set<number>(),
          clippedLines: new Set<number>(),
        };
        creditMap.set(cand.canonicalPath, credit);
      }
      for (const ln of verbatimLines) {
        credit.lines.add(ln);
        credit.clippedLines.delete(ln);
      }
      for (const ln of clippedRows) {
        if (!credit.lines.has(ln)) credit.clippedLines.add(ln);
      }
    }
  }

  return {
    text: blocks.join("\n\n"),
    credits: [...creditMap.values()],
    targets: selected.map((cand): GrepRankedTarget => ({
      path: cand.relPath,
      line: cand.start,
      ...(cand.end >= cand.start ? { endLine: cand.end } : {}),
      ...(cand.symbol ? { symbol: cand.symbol } : {}),
      ...(cand.kind ? { kind: cand.kind } : {}),
      ...(cand.excerpt ? { preview: cand.excerpt.split("\n")[0]!.slice(0, 180) } : {}),
    })),
  };
}

async function readLinePreview(absPath: string, lineNumber: number, fallback: string): Promise<string> {
  try {
    const info = await stat(absPath);
    if (!info.isFile() || info.size > 256 * 1024) return fallback.slice(0, 120);
    const text = await readFile(absPath, "utf8");
    const lines = text.split(/\r?\n/);
    const raw = lines[lineNumber - 1] ?? "";
    const cleaned = raw.trim().replace(/\s+/g, " ");
    return (cleaned || fallback).slice(0, 120);
  } catch {
    return fallback.slice(0, 120);
  }
}

// Internal export for focused unit tests (path resolution contract). Not a public API.
export const __grepInternals = {
  resolveGrepPaths,
  renderRankedGrepEvidence,
  renderRankedCertifiedSource,
  clarifyMatchesCoverage,
  rankedChargeableText,
  splitTopLevelRegexBranches,
  compactNativeStructuredForResult,
  buildOversizedMatchesSummaryFallback,
};

function compactNativeStructuredForResult(structured: NativeOutput["structured"]): NativeOutput["structured"] {
  const softLimit = Math.floor(MAX_MODEL_DETAILS_BYTES * 0.7);
  try {
    if (Buffer.byteLength(JSON.stringify(structured), "utf8") <= softLimit) return structured;
  } catch {
    return structured;
  }
  const rawData = (structured.data ?? {}) as Record<string, unknown>;
  const compactData: Record<string, unknown> = { ...rawData };
  delete compactData.sourceRows;
  if (Array.isArray(compactData.matches) && compactData.matches.length > 60) {
    compactData.matches = compactData.matches.slice(0, 60);
  }
  if (Array.isArray(compactData.groups)) {
    compactData.groups = compactData.groups.slice(0, 160).map((g: any) => ({
      path: String(g?.path ?? ""),
      matchCount: Number(g?.matchCount ?? (Array.isArray(g?.matches) ? g.matches.length : 0)),
      matches: Array.isArray(g?.matches) ? g.matches.slice(0, 2) : [],
    }));
  }
  const firstPass: NativeOutput["structured"] = {
    ...structured,
    data: compactData,
    diagnostics: [...(structured.diagnostics ?? []).slice(0, 16)],
  };
  try {
    if (Buffer.byteLength(JSON.stringify(firstPass), "utf8") <= softLimit) return firstPass;
  } catch {}
  const ultraCompact: Record<string, unknown> = {
    ...(typeof rawData.query === "string" ? { query: rawData.query } : {}),
    ...(typeof rawData.cursor === "string" ? { cursor: rawData.cursor } : {}),
    ...(rawData.coverage ? { coverage: rawData.coverage } : {}),
    ...(rawData.branchCounts ? { branchCounts: rawData.branchCounts } : {}),
    groups: Array.isArray(rawData.groups)
      ? rawData.groups.slice(0, 80).map((g: any) => ({
          path: String(g?.path ?? ""),
          matchCount: Number(g?.matchCount ?? (Array.isArray(g?.matches) ? g.matches.length : 0)),
          matches: [],
        }))
      : [],
  };
  return {
    ...structured,
    data: ultraCompact,
    diagnostics: [...(structured.diagnostics ?? []).slice(0, 8)],
  };
}

function splitTopLevelRegexBranches(pattern: string): string[] {
  let src = pattern.trim();
  if (!src || !src.includes("|")) return [];
  // Unwrap a single outer (...) or (?:...) wrapper if it spans the entire pattern
  while (src.startsWith("(") && src.endsWith(")")) {
    let depth = 0;
    let inClass = false;
    let escaped = false;
    let wrapsAll = true;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i]!;
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (inClass) { if (ch === "]") inClass = false; continue; }
      if (ch === "[") { inClass = true; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < src.length - 1) { wrapsAll = false; break; }
      }
    }
    if (!wrapsAll) break;
    const inner = src.slice(1, -1);
    src = inner.startsWith("?:") ? inner.slice(2) : inner;
  }
  const branches: string[] = [];
  let cur = "";
  let depth = 0;
  let inClass = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (escaped) { cur += ch; escaped = false; continue; }
    if (ch === "\\") { cur += ch; escaped = true; continue; }
    if (inClass) { cur += ch; if (ch === "]") inClass = false; continue; }
    if (ch === "[") { inClass = true; cur += ch; continue; }
    if (ch === "(") { depth++; cur += ch; continue; }
    if (ch === ")") { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === "|" && depth === 0) {
      const trimmed = cur.trim();
      if (trimmed) branches.push(trimmed);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) branches.push(tail);
  return branches.length >= 2 ? branches : [];
}

function computeBranchHitCounts(
  pattern: string,
  nativeData: Record<string, unknown>,
  rawText: string,
  caseInsensitive?: boolean,
): Record<string, number> | undefined {
  const branches = splitTopLevelRegexBranches(pattern);
  if (branches.length < 2) return undefined;
  const rows: Array<{ text: string }> = [];
  for (const g of nativeRecords(nativeData?.groups)) {
    for (const m of nativeRecords(g.matches)) rows.push({ text: String(m.text ?? "") });
  }
  if (rows.length === 0) {
    for (const m of nativeRecords(nativeData?.matches)) rows.push({ text: String(m.text ?? "") });
  }
  if (rows.length === 0 && rawText) {
    for (const m of extractGrepMatches(rawText)) rows.push({ text: m.text });
  }
  if (rows.length === 0) return undefined;
  const counts = new Map<string, number>(branches.map(b => [b, 0]));
  const flags = caseInsensitive ? "i" : "";
  const matchers = branches.map(b => {
    try {
      const re = new RegExp(b, flags);
      return { branch: b, test: (line: string) => re.test(line) };
    } catch {
      const needle = caseInsensitive ? b.toLowerCase() : b;
      return { branch: b, test: (line: string) => (caseInsensitive ? line.toLowerCase() : line).includes(needle) };
    }
  });
  for (const row of rows) {
    for (const m of matchers) {
      if (m.test(row.text)) counts.set(m.branch, (counts.get(m.branch) ?? 0) + 1);
    }
  }
  return Object.fromEntries(
    [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
  );
}

function buildOversizedMatchesSummaryFallback(input: {
  pattern: string;
  rawText: string;
  nativeData: Record<string, unknown>;
  sourceRoot: string;
  maxTokens: number;
  countTokens: (text: string) => number;
  caseInsensitive?: boolean;
  cursor?: string;
}): {
  text: string;
  groups: Array<{ path: string; matchCount: number; matches: Array<{ line: number; text: string }> }>;
  matches: Array<{ path: string; line: number; text: string }>;
  branchCounts?: Record<string, number>;
  cursor?: string;
} | undefined {
  const byFile = new Map<string, { path: string; count: number; samples: Array<{ line: number; text: string }> }>();
  const allRows: Array<{ path: string; line: number; text: string }> = [];
  const seenRow = new Set<string>();
  const normPath = (raw: string): string => {
    if (!raw) return "";
    if (isAbsolute(raw)) {
      const rel = relative(input.sourceRoot, raw).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..")) return rel;
    }
    return raw.replace(/\\/g, "/");
  };
  const addRow = (rawPath: string, line: number, text: string) => {
    const p = normPath(rawPath);
    if (!p) return;
    const key = `${p}:${line}:${text.slice(0, 60)}`;
    if (seenRow.has(key)) return;
    seenRow.add(key);
    let entry = byFile.get(p);
    if (!entry) { entry = { path: p, count: 0, samples: [] }; byFile.set(p, entry); }
    entry.count++;
    const row = { path: p, line, text };
    if (entry.samples.length < 4) entry.samples.push({ line, text });
    allRows.push(row);
  };

  for (const g of nativeRecords(input.nativeData?.groups)) {
    const p = normPath(String(g.path ?? ""));
    if (!p) continue;
    const gMatches = nativeRecords(g.matches);
    let entry = byFile.get(p);
    if (!entry) { entry = { path: p, count: 0, samples: [] }; byFile.set(p, entry); }
    for (const m of gMatches) {
      addRow(p, Number(m.line ?? 0), String(m.text ?? ""));
    }
    const reportedCount = Number(g.matchCount ?? gMatches.length);
    if (Number.isFinite(reportedCount) && reportedCount > entry.count) {
      entry.count = reportedCount;
    }
  }
  for (const m of nativeRecords(input.nativeData?.matches)) {
    addRow(String(m.path ?? ""), Number(m.line ?? 0), String(m.text ?? ""));
  }
  if (byFile.size === 0 && input.rawText) {
    for (const m of extractGrepMatches(input.rawText)) {
      addRow(m.path, m.line, m.text);
    }
  }
  if (byFile.size === 0 && allRows.length === 0) return undefined;

  const branches = splitTopLevelRegexBranches(input.pattern);
  let branchCounts: Record<string, number> | undefined;
  if (branches.length >= 2 && allRows.length > 0) {
    const counts = new Map<string, number>(branches.map(b => [b, 0]));
    const flags = input.caseInsensitive ? "i" : "";
    const matchers = branches.map(b => {
      try {
        const re = new RegExp(b, flags);
        return { branch: b, test: (line: string) => re.test(line) };
      } catch {
        const needle = input.caseInsensitive ? b.toLowerCase() : b;
        return { branch: b, test: (line: string) => (input.caseInsensitive ? line.toLowerCase() : line).includes(needle) };
      }
    });
    for (const row of allRows) {
      for (const m of matchers) {
        if (m.test(row.text)) counts.set(m.branch, (counts.get(m.branch) ?? 0) + 1);
      }
    }
    branchCounts = Object.fromEntries(
      [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    );
  }

  const sortedFiles = [...byFile.values()].sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  const totalHits = sortedFiles.reduce((sum, f) => sum + f.count, 0);
  const lines: string[] = [
    `# Search: ${JSON.stringify(input.pattern)} · [SELECTED] · Resolved: regex (summary fallback — raw results exceeded output ceiling)`,
    `Summary: ${totalHits.toLocaleString("en-US")} hits across ${sortedFiles.length} file(s)`,
  ];
  if (branchCounts) {
    const parts = Object.entries(branchCounts).map(([b, c]) => `${JSON.stringify(b)}: ${c.toLocaleString("en-US")}`);
    lines.push(`Branch hit counts: ${parts.join(" · ")}`);
  }
  lines.push("", `## Per-File Hit Counts (top ${Math.min(25, sortedFiles.length)} of ${sortedFiles.length} files)`);
  for (const f of sortedFiles.slice(0, 25)) {
    lines.push(`- ${f.path} (${f.count} hit${f.count === 1 ? "" : "s"})`);
  }
  if (sortedFiles.length > 25) {
    lines.push(`… +${sortedFiles.length - 25} more file(s)`);
  }

  // Pick sample matches prioritizing concise/surgical files plus top files within token budget
  const sampleMatches: Array<{ path: string; line: number; text: string }> = [];
  const sampleLines: string[] = ["", "## Sample Matches"];
  const samplePool = [
    ...sortedFiles.slice(0, 8),
    ...sortedFiles.slice(-4).filter(f => !sortedFiles.slice(0, 8).includes(f)),
  ];
  const targetTokens = Math.max(400, Math.min(input.maxTokens - 200, 3_200));
  for (const f of samplePool) {
    for (const s of f.samples.slice(0, 2)) {
      const snippet = s.text.trim().replace(/\s+/g, " ").slice(0, 140);
      const candidateLine = `- ${f.path}:${s.line}: ${snippet}`;
      const trial = [...lines, ...sampleLines, candidateLine].join("\n");
      if (input.countTokens(trial) > targetTokens || Buffer.byteLength(trial, "utf8") > MAX_MODEL_TEXT_BYTES - 4_096) break;
      sampleLines.push(candidateLine);
      sampleMatches.push({ path: f.path, line: s.line, text: s.text });
    }
  }
  if (sampleMatches.length > 0) lines.push(...sampleLines);
  if (input.cursor) lines.push("", `More: cursor ${input.cursor}`);
  lines.push("", `Narrow: re-run grep on a narrower branch, paths, or glob (or use patterns: [...] for separate branch results).`);

  const finalText = lines.join("\n");
  return {
    text: finalText,
    groups: sortedFiles.slice(0, 50).map(f => ({
      path: f.path,
      matchCount: f.count,
      matches: f.samples.slice(0, 2),
    })),
    matches: sampleMatches,
    ...(branchCounts ? { branchCounts } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
  };
}

function truncateRankedTextToBudget(text: string, count: (value: string) => number, maxTokens: number): string | undefined {
  const lines = text.split("\n");
  if (lines.length < 4) return undefined;
  const footer = "\n… [truncated to fit 4,000-token ranked ceiling; narrow pattern or paths for full lines]";
  let lo = 1;
  let hi = lines.length - 1;
  let best: string | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = `${lines.slice(0, mid).join("\n")}${footer}`;
    if (count(candidate) <= maxTokens) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}
