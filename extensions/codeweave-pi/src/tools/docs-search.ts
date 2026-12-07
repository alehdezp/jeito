import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import { harnessEnvelope, referenceTokenCount } from "../core/harness-result.ts";
import { validateFrontmatterRelationships } from "../core/frontmatter-relationships.ts";
import { cloneMarkdownFrontmatterExposureState, commitMarkdownFrontmatterExposure, createMarkdownFrontmatterExposureState, MARKDOWN_FRONTMATTER_BUDGET, selectMarkdownFrontmatter, type MarkdownFrontmatterExposureState, type MarkdownFrontmatterStatus } from "../core/markdown-frontmatter.ts";
import { rejectObsoleteNavigationParams } from "../core/navigation-clean.ts";
import { DANGEROUS_SCAN_ROOT_ERROR, hasInRepoNavigationState, isDangerousScanRoot } from "../core/navigation-config.ts";
import { canonicalExistingPath, expandTilde } from "../core/path-resolve.ts";
import { resolveToolCwd } from "../core/path-resolve.ts";
import { detectProjectRoot } from "../core/project-root.ts";
import { compileGlobPattern, defaultDocsCacheDbPath, filterDocsNoiseTail, formatCanonicalDocsReadSelector, formatUntrustedWebBadge, isPathInside, isWebCacheDocPath, isWebCacheScope } from "../core/docs-engine.ts";
import { resolveAutoDocsContext, resolveProjectDocsContext, searchDocsWithQmd } from "../core/qmd-docs-search.ts";
import { formatHeader, intervalsFromLineNumbers } from "../core/read-renderer.ts";
import { computeTag, snapshots } from "../core/snapshot-store.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "../core/text-normalize.ts";
import { renderDocsSearchCall, renderDocsSearchResult } from "../core/tui-render.ts";
import { S } from "../core/schema.ts";
import { asToolCallValidationError, boundedInvalidToolCallResult, ToolCallValidationError } from "../core/tool-call-contract.ts";
import { DOCS_SEARCH_OUTPUT_SCHEMA, structuredDocsSearchError, structuredDocsSearchResult, validationIssue } from "../core/structured-output.ts";
import { normalizeDocsSearchArgs } from "../core/intent-normalizer.ts";
import { buildDocsClaimsLedger, formatDocsClaimsLedger } from "../core/docs-claims-view.ts";
import { DOCS_NOISE_DIR_NAMES, extractDocFrontmatterSummary, extractDocStatusMetadata, isIndexableDocPath, type DocFrontmatterSummary } from "../core/docs-primitives.ts";
import { resolveSeenSessionId } from "../core/session-seen-ledger.ts";
import { primeSubfolderConventions } from "../core/subfolder-conventions.ts";


function normalizeDocsSearchWithExtras(raw: unknown): unknown {
  const normalized = normalizeDocsSearchArgs(raw);
  if (
    raw && typeof raw === "object" && !Array.isArray(raw)
    && normalized && typeof normalized === "object" && !Array.isArray(normalized)
  ) {
    const src = raw as Record<string, unknown>;
    const dst = { ...(normalized as Record<string, unknown>) };
    if (Array.isArray(src.queries)) {
      const cleaned = src.queries
        .filter((item): item is string => typeof item === "string")
        .map(item => item.trim())
        .filter(Boolean);
      if (cleaned.length > 0) {
        dst.queries = cleaned;
        if (typeof src.query !== "string" || !src.query.trim()) {
          delete dst.query;
        }
      }
    }
    return dst;
  }
  return normalized;
}

export const docsSearchParams = S.object({
  query: S.string("What to ask, in the project's own vocabulary — a concept, decision phrase, config key, or design term. Required unless queries[] is supplied."),
  queries: S.array(S.string(), "Optional batch of queries to execute in one call and merge/deduplicate hits with unified supersession closure."),
  path: S.string("Optional exact doc file (.md/.mdx/.txt) to search within — a hard filter after retrieval."),
  glob: S.string("Optional file pattern like docs/**/*.{md,mdx,txt} or negative exclusion like !catalog/** — a post-filter."),
  scope: S.string("Which project's docs to search. Defaults to the project you're in; in a monorepo each extension owns its own docs."),
  cwd: S.string("Optional working directory (alias for scope, or base for relative scope/path)."),
  includeWebCache: S.boolean("Include session-cached .cache/web/ research pages (default false for local workspace queries; set true or scope: '.cache/web' to search cached web pages)."),
  page: S.number("Which page, 1-based; the result says when a next page exists."),
  limit: S.number("Results per page, 1-50, default 20."),
  view: S.string("Optional view mode: 'default' (ranked section hits) or 'claims' (structured Claims Ledger grouping active normative claims, superseded/historical claims, untrusted web claims, and cross-doc conflicts)."),
}, []);
const CODEMODE_DOCS_REPLY_TOKENS = 64_000;

export function registerDocsSearchTool(
  pi: ExtensionAPI,
  frontmatterExposureState: MarkdownFrontmatterExposureState = createMarkdownFrontmatterExposureState(),
  options: { isCodemodeCall?: (toolCallId: string) => boolean } = {},
): void {
  pi.registerTool({
    name: "docs_search",
    label: "docs_search",
    renderShell: "self",
    renderCall: renderDocsSearchCall as any,
    renderResult: renderDocsSearchResult as any,
    description: "Search documentation, ADRs, notes, and transcripts by meaning or topic across Markdown (.md/.mdx), plain-text notes (.txt), and .cache/web/ — returning 3–4 line inline excerpts, exact L<start>..L<end> line ranges, and verbatim selector strings. Supports batch `queries[]`, `glob: \"!catalog/**\"`, and `view: 'claims'` (active vs superseded ledger); returns transitive supersession metadata (`closureComplete`, `supersededBy`, `corpus.exhaustiveLiteralZero`). Example: docs_search({queries:['RFC-204','SLA'], glob:'!catalog/**', view:'claims'}). Next step is read({path:\"<read_selector>\"}) — use the hit's read_selector verbatim, e.g. read({path:\"docs/harness-doctrine.md::navigation-harness-doctrine/evidence-capabilities-not-routes#2\"}) or line range read({path:\"notes/call.txt:1..48\"}).",
    promptGuidelines: ["Each hit's read_selector is verbatim read input — e.g. read({path:\"docs/harness-doctrine.md::navigation-harness-doctrine/evidence-capabilities-not-routes#2\"}) or line range read({path:\"notes/call.txt:1..48\"}) — copy it, don't rebuild the slug."],
    parameters: docsSearchParams,
    outputSchema: DOCS_SEARCH_OUTPUT_SCHEMA as any,
    prepareArguments(args: unknown) { return normalizeDocsSearchWithExtras(args) as any; },
    async execute(toolCallId, rawParams: any, signal, onUpdate, ctx) {
      const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
      const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
      const replyMaxTokens = inCodemode ? CODEMODE_DOCS_REPLY_TOKENS : 4_000;
      const params: any = normalizeDocsSearchWithExtras(rawParams);
      let query: string;
      let batchQueries: string[] = [];
      let limit: number;
      let page: number;
      let request: ReturnType<typeof requestPresentation>;
      try {
        rejectObsoleteNavigationParams("docs_search", params, ["query", "queries", "path", "glob", "scope", "cwd", "includeWebCache", "page", "limit", "view"]);
        if (params.queries !== undefined) {
          if (!Array.isArray(params.queries) || params.queries.some((q: unknown) => typeof q !== "string")) {
            throw new ToolCallValidationError("docs_search queries must be an array of non-empty strings.", { received: params.queries });
          }
          batchQueries = [...new Set(params.queries.map((q: string) => q.trim()).filter(Boolean))];
        }
        const singleQuery = typeof params.query === "string" ? params.query.trim() : "";
        if (singleQuery && !batchQueries.includes(singleQuery)) {
          batchQueries = [singleQuery, ...batchQueries];
        }
        query = singleQuery || batchQueries.join(" | ");
        if (!query || batchQueries.length === 0) throw new ToolCallValidationError("docs_search query (or non-empty queries[]) is required.", { received: params.query ?? params.queries });
        const rawView = params.view === undefined ? "default" : String(params.view).trim().toLowerCase();
        if (rawView !== "default" && rawView !== "claims") {
          throw new ToolCallValidationError(`docs_search view must be 'default' or 'claims' (received '${rawView}').`, { received: params.view });
        }
        params.view = rawView;
        limit = normalizeInteger(params.limit, 20, 50, "limit");
        page = normalizeInteger(params.page, 1, Number.MAX_SAFE_INTEGER, "page");
        request = requestPresentation(params, query, page, limit);
      } catch (error) {
        const invalid = boundedInvalidToolCallResult("docs_search", asToolCallValidationError(error, { accepted: ["{query:'project concept'}", "{query:'config key', path:'docs/setup.md'}", "{query:'timeout rules', view:'claims'}"], received: params }));
        return { ...invalid, structuredContent: structuredDocsSearchError(validationIssue(invalid)) };
      }
      const hasExplicitCwd = typeof params.cwd === "string" && params.cwd.trim().length > 0;
      const hasExplicitScope = typeof params.scope === "string" && params.scope.trim().length > 0;
      const hasExplicitPath = typeof params.path === "string" && params.path.trim().length > 0;
      // Auto-infer external repo git root (or non-git parent folder) when absolute/`~` path/scope is outside cwd without explicit cwd.
      const inferredExternalRoot = (() => {
        if (hasExplicitCwd) return undefined;
        const rawCandidate = hasExplicitScope
          ? String(params.scope).trim()
          : (hasExplicitPath ? String(params.path).trim() : "");
        if (!rawCandidate || (!rawCandidate.startsWith("/") && !rawCandidate.startsWith("~"))) return undefined;
        const expanded = expandTilde(rawCandidate);
        if (!isAbsolute(expanded)) return undefined;
        const canonBase = (() => { try { return realpathSync(ctx.cwd); } catch { return resolve(ctx.cwd); } })();
        const baseProj = (() => { try { return realpathSync(detectProjectRoot(canonBase).root); } catch { return canonBase; } })();
        const canonCand = (() => { try { return realpathSync(expanded); } catch { return resolve(expanded); } })();
        if (isPathInside(canonBase, canonCand) || isPathInside(baseProj, canonCand)) return undefined;
        let anchorDir = canonCand;
        try {
          if (existsSync(canonCand) && !statSync(canonCand).isDirectory()) anchorDir = dirname(canonCand);
          else if (!existsSync(canonCand)) anchorDir = dirname(canonCand);
        } catch {
          anchorDir = dirname(canonCand);
        }
        const det = detectProjectRoot(anchorDir);
        return isDangerousScanRoot(det.root) && !isDangerousScanRoot(anchorDir) ? anchorDir : det.root;
      })();
      const effectiveCwd = hasExplicitCwd
        ? resolveToolCwd(ctx.cwd, String(params.cwd).trim(), ctx).effectiveCwd
        : (inferredExternalRoot ?? ctx.cwd);
      const hasEffectiveScope = hasExplicitScope || hasExplicitCwd || Boolean(inferredExternalRoot);
      const rawScope = resolve(effectiveCwd, hasExplicitScope ? expandTilde(String(params.scope).trim()) : ".");
      const requestedScope = (() => { try { return realpathSync(rawScope); } catch { return rawScope; } })();
      const canonicalCwd = (() => { try { return realpathSync(effectiveCwd); } catch { return resolve(effectiveCwd); } })();
      const detected = detectProjectRoot(rawScope);
      // Avoid a dotfiles `.git` at $HOME swallowing a normal non-dangerous folder under $HOME.
      const root = isDangerousScanRoot(detected.root) && !isDangerousScanRoot(requestedScope)
        ? requestedScope
        : detected.root;
      const canonicalRoot = (() => { try { return realpathSync(root); } catch { return resolve(root); } })();
      const isNestedPackageCwd = !hasEffectiveScope
        && canonicalCwd !== canonicalRoot
        && isPathInside(canonicalRoot, canonicalCwd)
        && existsSync(join(canonicalCwd, "package.json"));
      const targetDocsRoot = hasEffectiveScope
        ? (isPathInside(canonicalRoot, requestedScope) && existsSync(requestedScope) && statSync(requestedScope).isDirectory()
            ? requestedScope
            : canonicalRoot)
        : (isNestedPackageCwd ? canonicalCwd : canonicalRoot);
      const effectiveTarget = hasEffectiveScope ? requestedScope : (isNestedPackageCwd ? canonicalCwd : root);
      // Smart dangerous-root guard (< 2 ms): refuse unbounded scans on system/home roots.
      if (isDangerousScanRoot(effectiveTarget) && !hasExplicitPath) {
        return unavailable(
          query,
          request,
          DANGEROUS_SCAN_ROOT_ERROR,
          "Refused unbounded scan on system/home directory.",
          "dangerous_scan_root",
        );
      }
      const explicitWebCache = hasExplicitScope && isPathInside(root, requestedScope) && isWebCacheScope(root, requestedScope) && existsSync(requestedScope) && statSync(requestedScope).isDirectory();
      onUpdate?.(result(`Docs search: ${queryLabel(query)}\nStatus: searching Markdown sections (auto-indexing if needed).`, {
        status: "success",
        summary: "Searching Markdown sections.",
        details: { presentation: { ...request, phase: "searching", status: "pending", items: [] } },
      }));
      const noAutoSetup = /^(1|true|yes)$/i.test(String(process.env.PI_NAV_NO_AUTO_SETUP ?? ""));
      let docsContext: Awaited<ReturnType<typeof resolveProjectDocsContext>>;
      let autoIndexIfMissing = false;
      if (explicitWebCache) {
        const relScope = relative(root, requestedScope).replace(/\\/g, "/");
        const repo = `web-cache/${relScope}`;
        docsContext = {
          status: "ready",
          projectRoot: root,
          docsRoot: requestedScope,
          options: {
            root: requestedScope,
            projectRoot: root,
            indexPath: defaultDocsCacheDbPath(root, repo),
            repo,
          },
        };
        try { const { syncQmdDocs } = await import("../core/qmd-docs-search.ts"); await syncQmdDocs({ ...docsContext.options, signal }); } catch {}
      } else {
        docsContext = isNestedPackageCwd
          ? await resolveProjectDocsContext(canonicalCwd)
          : await resolveProjectDocsContext(root);
        if (
          isNestedPackageCwd &&
          docsContext.status === "unavailable" &&
          docsContext.reason === "docs_lane_disabled" &&
          !docsContext.explicitlyDisabled
        ) {
          const rootContext = await resolveProjectDocsContext(root);
          if (rootContext.status === "unavailable" && rootContext.explicitlyDisabled) {
            docsContext = rootContext;
          } else if (rootContext.status === "ready" && existsSync(rootContext.options.indexPath) && statSync(rootContext.options.indexPath).isFile()) {
            docsContext = rootContext;
          }
        }
        const readyIndexMissing = docsContext.status === "ready"
          && (!existsSync(docsContext.options.indexPath) || statSync(docsContext.options.indexPath).isDirectory());
        if (
          !noAutoSetup &&
          (
            (docsContext.status === "unavailable" && docsContext.reason === "docs_lane_disabled" && !docsContext.explicitlyDisabled)
            || (readyIndexMissing && (isNestedPackageCwd || (hasEffectiveScope && targetDocsRoot !== canonicalRoot)))
          )
        ) {
          docsContext = resolveAutoDocsContext(root, targetDocsRoot, process.env);
          autoIndexIfMissing = true;
        } else if (docsContext.status === "ready" && !noAutoSetup) {
          // D4: Allow auto-indexing when externalized docs.sqlite is missing, uninitialized, or empty.
          autoIndexIfMissing = true;
        }
      }
      if (docsContext.status === "unavailable") return unavailable(query, request, docsContext.message, docsContext.summary, docsContext.reason);
      const docsRoot = docsContext.docsRoot;
      const canonicalDocsRoot = (() => { try { return realpathSync(docsRoot); } catch { return resolve(docsRoot); } })();
      const scopePrefix = targetDocsRoot !== canonicalDocsRoot && isPathInside(canonicalDocsRoot, targetDocsRoot)
        ? relative(canonicalDocsRoot, targetDocsRoot).replace(/\\/g, "/").replace(/\/+$/, "")
        : undefined;
      const exactPath = normalizePathFilter(params.path, docsRoot, canonicalCwd);
      const globPath = normalizeGlobFilter(params.glob, docsRoot, canonicalCwd);
      const effectiveGlobForSearch = globPath ?? (scopePrefix ? `${scopePrefix}/**` : undefined);
      const includeWebCache = typeof params.includeWebCache === "boolean"
        ? params.includeWebCache
        : explicitWebCache
          || (Boolean(exactPath) && isWebCacheDocPath(exactPath))
          || (Boolean(globPath) && globPath.includes(".cache/web"));
      let searched: any;
      try {
        const baseSearchOpts = {
          ...docsContext.options,
          pathHints: [exactPath, effectiveGlobForSearch].filter((value): value is string => typeof value === "string" && Boolean(value.trim())),
          pathFilter: exactPath,
          globFilter: effectiveGlobForSearch,
          includeWebCache,
          autoIndexIfMissing,
          priorityCapOnGiant: autoIndexIfMissing,
          signal,
        };
        if (batchQueries.length <= 1) {
          searched = await searchDocsWithQmd(batchQueries[0]!, baseSearchOpts);
        } else {
          // Run first query (which handles any one-time auto-index creation), then remaining in parallel
          // using Promise.allSettled so 1 query failure never kills sibling queries!
          const allRes: any[] = [];
          const batchErrors: unknown[] = [];
          let firstIndexed = false;
          try {
            allRes.push(await searchDocsWithQmd(batchQueries[0]!, baseSearchOpts));
            firstIndexed = true;
          } catch (err) {
            batchErrors.push(err);
          }
          const restSettled = await Promise.allSettled(
            batchQueries.slice(1).map((q, i) =>
              searchDocsWithQmd(q, { ...baseSearchOpts, autoIndexIfMissing: !firstIndexed && i === 0 ? autoIndexIfMissing : false }),
            ),
          );
          for (const outcome of restSettled) {
            if (outcome.status === "fulfilled") allRes.push(outcome.value);
            else batchErrors.push(outcome.reason);
          }
          if (allRes.length === 0) {
            throw batchErrors[0] ?? new Error("All batch docs_search queries failed.");
          }
          const primaryRes = allRes[0]!;
          const mergedByKey = new Map<string, any>();
          let totalLatency = 0;
          let anySaturated = false;
          for (let qi = 0; qi < allRes.length; qi++) {
            const res = allRes[qi];
            totalLatency += Number(res?.latency_ms ?? 0);
            if (res?.candidate_window?.saturated) anySaturated = true;
            for (const row of (res?.results ?? [])) {
              const k = `${String(row?.doc_path ?? "")}::${String(row?.selector ?? row?.section_id ?? "")}`;
              const score = Number(row?.project_navigation?.qmd?.final_score ?? 0);
              const prev = mergedByKey.get(k);
              if (!prev || score > Number(prev?.project_navigation?.qmd?.final_score ?? -Infinity)) {
                mergedByKey.set(k, row);
              }
            }
          }
          const mergedResults = [...mergedByKey.values()].sort(
            (a, b) => Number(b?.project_navigation?.qmd?.final_score ?? 0) - Number(a?.project_navigation?.qmd?.final_score ?? 0),
          );
          searched = {
            ...primaryRes,
            results: mergedResults,
            latency_ms: totalLatency,
            candidate_window: {
              ...(primaryRes?.candidate_window ?? {}),
              returned: mergedResults.length,
              saturated: anySaturated,
            },
          };
        }
      } catch (error) {
        const reason = safeReason(error);
        return result(`ERROR: document search failed.\nReason: ${reason}`, {
          status: "error",
          summary: "Document search failed.",
          details: { presentation: { ...request, phase: "complete", status: "error", semantic: { status: "unknown" }, diagnostics: [reason], items: [] } },
          structuredContent: structuredDocsSearchError(reason, page, 1),
        });
      }
      const matchesPath = pathFilter(exactPath, globPath);
      const matchesScopePrefix = (docPath: string) => !scopePrefix || docPath === scopePrefix || docPath.startsWith(`${scopePrefix}/`);
      const start = (page - 1) * limit;
      const pathFiltered = (searched.results ?? []).filter((item: any) => {
        const docPath = String(item.doc_path ?? "");
        return matchesScopePrefix(docPath) && matchesPath(docPath);
      });
      const tailFiltered = filterDocsNoiseTail(query, pathFiltered);
      const filtered = applyPerDocDiversityCap(tailFiltered, 2, 3);
      const rows = filtered.slice(start, start + limit);
      const totalPages = Math.max(1, Math.ceil(filtered.length / limit));
      const pageWindowBase = { path: "results", page, page_size: limit, returned_count: rows.length, total_count: filtered.length, total_pages: totalPages, omitted_before: Math.min(start, filtered.length), omitted_after: Math.max(0, filtered.length - start - rows.length), complete: page >= totalPages, ...(page < totalPages ? { next_page: page + 1 } : {}) };
      const hasMoreAnswerable = page < totalPages && filtered.slice(start + limit).some((item: any) => item?.project_navigation?.qmd?.answerability?.status === "answer_bearing");
      const pageWindow = { ...pageWindowBase, ...(semanticReady => semanticReady ? { has_more_answerable: hasMoreAnswerable } : {})(searched.semantic?.status === "ready") };
      const items = rows.map((item: any, index: number) => docsPresentationItem(item, start + index + 1, canonicalDocsRoot, canonicalCwd));
      const frontmatter = await attachFirstMarkdownFrontmatter(items, canonicalCwd, root, frontmatterExposureState, signal);
      const semantic = searched.semantic ?? { status: "unknown" };
      const reason = searched.reason ?? semantic.reason;
      const omissions = searched.omissions ?? { count: 0, paths: [] };
      const status = String(searched.status ?? "unavailable");
      // Piece 1B: Corpus coverage + structured frontmatter headers + bidirectional supersession/wikilink closure.
      const vaultAnalysis = analyzeDocsCorpusAndClosure({
        canonicalDocsRoot,
        canonicalCwd,
        scopePrefix,
        exactPath,
        globPath,
        includeWebCache,
        matchedItems: items,
        queries: batchQueries,
      });
      // When literal absence is proved across all in-scope docs AND every returned hit is a weak semantic lead (0 answer-bearing),
      // clear weak-lead noise so negative proofs return clean 0 hits instead of 15 irrelevant docs + bogus conflicts!
      const answerBearingCount = Number(searched.answerability?.answer_bearing_count ?? 0);
      const allWeakLeads = items.length > 0 && answerBearingCount === 0 && items.every((it: any) => it.answerability?.status === "weak_lead");
      if (vaultAnalysis.corpus.exhaustiveLiteralZero && allWeakLeads) {
        items.length = 0;
        rows.length = 0;
        vaultAnalysis.closureItems.length = 0;
        vaultAnalysis.corpus.matchedDocs = 0;
        vaultAnalysis.citedPathsMissing.length = 0;
        vaultAnalysis.citedPathsChecked = 0;
      }
      for (const closureItem of vaultAnalysis.closureItems) {
        items.push(closureItem);
      }
      // `exhaustiveLiteralZero` must ONLY be true when zero hits remain (`never` alongside active hits!).
      if (items.length > 0) {
        vaultAnalysis.corpus.exhaustiveLiteralZero = false;
      }
      const supersededByPath = new Map<string, string>();
      const supersededByStatusPaths = new Set<string>();
      const headMetaCache = new Map<string, ReturnType<typeof extractDocStatusMetadata>>();
      for (const item of items) {
        const docFm = vaultAnalysis.frontmatterByPath.get(item.path) ?? (() => {
          try {
            const absDoc = resolve(canonicalCwd, item.path);
            if (existsSync(absDoc)) return extractDocFrontmatterSummary(readFileSync(absDoc, "utf8").slice(0, 2400));
          } catch {}
          try {
            const absDoc = resolve(canonicalDocsRoot, item.path);
            if (existsSync(absDoc)) return extractDocFrontmatterSummary(readFileSync(absDoc, "utf8").slice(0, 2400));
          } catch {}
          return undefined;
        })();
        if (docFm) item.frontmatterMeta = docFm;
        let meta = headMetaCache.get(item.path);
        if (!meta) {
          const fm = item.frontmatter?.text ?? "";
          meta = extractDocStatusMetadata(fm);
          if (!meta.superseded && !meta.nonCurrentRole) {
            try {
              const absDoc = existsSync(resolve(canonicalCwd, item.path))
                ? resolve(canonicalCwd, item.path)
                : resolve(canonicalDocsRoot, item.path);
              if (existsSync(absDoc)) {
                const head = readFileSync(absDoc, "utf8").slice(0, 2000);
                meta = extractDocStatusMetadata(head);
              }
            } catch {}
          }
          headMetaCache.set(item.path, meta);
        }
        const graphSupersededBy = vaultAnalysis.supersededByMap.get(item.path);
        const effectiveSupersededBy = graphSupersededBy ?? docFm?.supersededBy[0] ?? meta.supersededBy;
        if (meta.superseded || item.authorityRole === "superseded" || Boolean(effectiveSupersededBy) || docFm?.status === "superseded") {
          supersededByStatusPaths.add(item.path);
          item.superseded = true;
          item.current = false;
          item.authorityRole = "superseded";
          if (effectiveSupersededBy) {
            supersededByPath.set(item.path, effectiveSupersededBy);
            item.supersededBy = effectiveSupersededBy;
          }
        } else if (meta.nonCurrentRole) {
          item.current = false;
          item.authorityRole = meta.nonCurrentRole;
        }
      }
      const asksHistorical = /\b(?:superseded|deprecated|historical|archive|archived|retired|obsolete)\b/i.test(query);
      if (!asksHistorical && supersededByStatusPaths.size > 0 && items.length > 1) {
        // Demote superseded docs below active docs while preserving relative order inside each group
        items.sort((a: any, b: any) => {
          const aSup = a.superseded === true ? 1 : 0;
          const bSup = b.superseded === true ? 1 : 0;
          if (aSup !== bSup) return aSup - bSup;
          return a.rank - b.rank;
        });
        for (let i = 0; i < items.length; i++) {
          items[i]!.rank = start + i + 1;
        }
      }
      const ambientLedger = items.length > 0 ? buildDocsClaimsLedger(query, items, canonicalDocsRoot) : undefined;
      const supersededPaths = new Set([
        ...supersededByStatusPaths,
        ...(ambientLedger?.supersededHistorical ?? []).map(s => s.path),
      ]);
      for (const item of items) {
        if (supersededPaths.has(item.path)) {
          item.current = false;
          if (item.authorityRole === "superseded" || supersededByStatusPaths.has(item.path) || supersededByPath.has(item.path)) {
            item.superseded = true;
          }
        }
      }
      const ambientConflicts = (ambientLedger?.conflicts ?? []).slice(0, 3);
      const conflictAlertLines = ambientConflicts.map(
        c => `[CONFLICT] ${c.reason}: ${c.claimA.readSelector} vs ${c.claimB.readSelector}`,
      );
      const seededWinnerReceipts: string[] = [];
      const seededWinnerCanon = new Set<string>();
      for (const supWinner of supersededByPath.values()) {
        if (seededWinnerReceipts.length >= 4) break;
        const absCandidates = [resolve(canonicalCwd, supWinner), resolve(canonicalDocsRoot, supWinner)];
        const absWinner = absCandidates.find(c => existsSync(c));
        if (!absWinner) continue;
        try {
          const st = statSync(absWinner);
          if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
          const canonWinner = canonicalExistingPath(absWinner);
          if (seededWinnerCanon.has(canonWinner)) continue;
          seededWinnerCanon.add(canonWinner);
          const rawWinner = readFileSync(canonWinner, "utf8");
          const normWinner = normalizeToLF(stripBom(rawWinner).text);
          const lineCount = splitLogicalLines(normWinner).lines.length;
          const snap = snapshots.record(canonWinner, normWinner, lineCount > 0 ? Array.from({ length: Math.min(lineCount, 40) }, (_, i) => i + 1) : []);
          const dispWinner = relative(canonicalCwd, canonWinner).replace(/\\/g, "/") || supWinner;
          seededWinnerReceipts.push(`${dispWinner}#${snap.tag}`);
        } catch {}
      }
      const closureHeaderLine = `[Closure: complete=${vaultAnalysis.closureComplete} · superseded=${supersededByStatusPaths.size}${seededWinnerReceipts.length > 0 ? ` · winners seeded: ${seededWinnerReceipts.join(", ")}` : ""}${vaultAnalysis.corpus.exhaustiveLiteralZero ? " · exhaustiveLiteralZero=true" : ""}]`;
      const formatFrontmatterHeaderBadge = (fm: DocFrontmatterSummary | undefined): string => {
        if (!fm) return "";
        const parts: string[] = [];
        if (fm.status) parts.push(`status=${fm.status}`);
        if (fm.owns) parts.push(`owns=${JSON.stringify(fm.owns.slice(0, 60))}`);
        if (fm.supersedes.length > 0) parts.push(`supersedes=${fm.supersedes.join(",")}`);
        if (fm.supersededBy.length > 0) parts.push(`superseded_by=${fm.supersededBy.join(",")}`);
        if (fm.amends.length > 0) parts.push(`amends=${fm.amends.join(",")}`);
        if (fm.updated) parts.push(`updated=${fm.updated}`);
        return parts.length > 0 ? ` [${parts.join(" · ")}]` : "";
      };
      const linesFor = () => items.map((item: any, index: number) => {
        const isLargeWeakNoise = vaultAnalysis.corpus.totalDocsInScope >= 500
          && (searched.answerability?.answer_bearing_count ?? 0) === 0
          && (
            searched.answerability?.status === "weak_leads_only"
            || items.every((it: any) => !Number.isFinite(it.finalScore) || it.finalScore < 0.15)
          );
        if (isLargeWeakNoise && index >= 3) return "";
        const range = item.startLine && item.endLine ? ` · L${item.startLine}..${item.endLine}` : "";
        const supTarget = supersededByPath.get(item.path);
        const supBadge = supTarget
          ? `[SUPERSEDED BY ${supTarget}] `
          : supersededPaths.has(item.path)
            ? "[SUPERSEDED] "
            : item.frontmatterMeta?.status?.toLowerCase() === "active" && item.current !== false
              ? "[ACTIVE] "
              : "";
        const closureBadge = item.closureVia ? `[CLOSURE · ${item.closureVia}] ` : "";
        const badgePrefix = `${supBadge}${closureBadge}${item.untrustedBadge ? `${item.untrustedBadge} ` : ""}`;
        const fmHeader = formatFrontmatterHeaderBadge(item.frontmatterMeta);
        const sourceTag = item.sourceUrl ? ` · source=${item.sourceUrl}` : "";
        const fetchedTag = item.fetchedAt ? ` · fetched=${String(item.fetchedAt).slice(0, 10)}` : "";
        const score = Number.isFinite(item.finalScore) ? ` · score=${item.finalScore.toFixed(4)} (retrieval=${item.retrievalScore.toFixed(4)}, title=${signed(item.titlePrior)}, authority=${signed(item.authorityPrior)})` : "";
        const weakReasons = Array.isArray(item.answerability?.reasons) ? item.answerability.reasons : [];
        const weak = item.answerability?.status === "weak_lead"
          && !(Number.isFinite(item.finalScore) && item.finalScore >= 0.5 && weakReasons.every((r: string) => r === "low_reranker_signal"));
        const strength = weak ? ` · weak lead (${weakReasons.join(", ") || "retrieval signal"})` : "";
        const rawSnippet = item.untrustedBadge && typeof item.snippet === "string" && item.snippet.startsWith(item.untrustedBadge)
          ? item.snippet.slice(item.untrustedBadge.length).trim()
          : String(item.snippet ?? "");
        const snippetLines = !isLargeWeakNoise && index < 12 && rawSnippet
          ? rawSnippet.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 4)
          : [];
        const preview = snippetLines.length ? `\n${snippetLines.map(line => `   │ ${line}`).join("\n")}` : "";
        const lead = `${item.rank}. ${badgePrefix}${item.readSelector}${range}${fmHeader}${sourceTag}${fetchedTag}${strength}${score}${preview}`;
        return !isLargeWeakNoise && item.frontmatter?.text ? `${lead}\n${item.frontmatter.text}` : lead;
      }).filter(Boolean);
      const mode = semantic.status === "ready" ? "hybrid" : "lexical";
      const ranking = mode === "hybrid"
        ? "lexical + vector + reranker + title/authority priors"
        : "lexical ranking + title/authority priors";
      const latency = Number.isFinite(Number(searched.latency_ms)) ? `${Number(searched.latency_ms)}ms` : "unknown";
      const modeLine = status === "unavailable"
        ? `Search result: unavailable for this request${reason ? ` · reason=${safeReason(reason)}` : ""}`
        : `Search mode: ${mode} · current document-section evidence active`;
      const initialSnippetCount = items.filter((item: any) => item.snippet).length;
      const compose = () => {
        const lines = linesFor();
        const shown = items.filter((item: any) => item.frontmatter?.text && item.frontmatter.status === "full").length;
        const summaries = items.filter((item: any) => item.frontmatter?.text && item.frontmatter.status === "summary").length;
        const deferred = items.filter((item: any) => item.frontmatter?.status === "deferred").length;
        const budgetOmitted = items.filter((item: any) => item.frontmatter?.status === "omitted").length;
        const snippetsOmitted = initialSnippetCount - items.filter((item: any) => item.snippet).length;
        const totalCoverageDenom = Math.max(filtered.length, items.length);
        const closureCount = vaultAnalysis.closureItems.length;
        const nonDocSummary = vaultAnalysis.corpus.nonDocFilesInScope.total > 0
          ? ` · nonDocFiles=${vaultAnalysis.corpus.nonDocFilesInScope.total}`
          : "";
        const answerabilityTag = semantic.status === "ready"
          ? ` · ${searched.answerability?.answer_bearing_count ?? 0} answer-bearing${(searched.answerability?.weak_lead_count ?? 0) > 0 ? `/${searched.answerability.weak_lead_count} weak` : ""}${searched.answerability?.status === "weak_leads_only" ? " (weak only)" : ""}${page < totalPages && hasMoreAnswerable ? " · more on next page" : ""}`
          : "";
        const fmTag = (shown || summaries || deferred || budgetOmitted)
          ? ` · fm=${shown}f/${summaries}s${deferred ? `/${deferred}d` : ""}${budgetOmitted ? `/${budgetOmitted}o` : ""}`
          : "";
        const headerLine1 = status === "unavailable"
          ? `Docs search: ${queryLabel(query)} · unavailable${reason ? ` (${safeReason(reason)})` : ""} · ${items.length}/${totalCoverageDenom} · page ${page}/${totalPages}`
          : `Docs search: ${queryLabel(query)} · ${mode} · ${items.length}/${totalCoverageDenom}${closureCount > 0 ? ` (+${closureCount} closure)` : ""} · page ${page}/${totalPages}${pageWindow.omitted_before || pageWindow.omitted_after ? ` · omitted=${pageWindow.omitted_before}/${pageWindow.omitted_after}` : ""}${answerabilityTag} · ${latency}`;
        const headerLine2 = `Corpus: ${vaultAnalysis.corpus.matchedDocs}/${vaultAnalysis.corpus.totalDocsInScope} docs${vaultAnalysis.corpus.excludedByGlob > 0 ? ` · excludedByGlob=${vaultAnalysis.corpus.excludedByGlob}` : ""}${nonDocSummary}${vaultAnalysis.corpus.hiddenDocsSkipped && vaultAnalysis.corpus.hiddenDocsSkipped.count > 0 ? ` · hiddenDocsSkipped=${vaultAnalysis.corpus.hiddenDocsSkipped.count}` : ""} · [closure_complete: ${vaultAnalysis.closureComplete}]${supersededByStatusPaths.size > 0 ? ` · superseded=${supersededByStatusPaths.size}` : ""}${seededWinnerReceipts.length > 0 ? ` · winners=${seededWinnerReceipts.join(", ")}` : ""}${vaultAnalysis.corpus.exhaustiveLiteralZero ? " · exhaustiveLiteralZero=true" : ""}${fmTag}`;
        const isLargeWeakNoise = vaultAnalysis.corpus.totalDocsInScope >= 500
          && (searched.answerability?.answer_bearing_count ?? 0) === 0
          && items.length > 0
          && (
            searched.answerability?.status === "weak_leads_only"
            || items.every((it: any) => !Number.isFinite(it.finalScore) || it.finalScore < 0.15)
          );
        return [
          headerLine1,
          headerLine2,
          ...(isLargeWeakNoise ? [`[weak-leads-only · 0 answer-bearing across ${vaultAnalysis.corpus.totalDocsInScope} docs (showing top ${Math.min(3, items.length)} of ${items.length} weak leads; omitted ${Math.max(0, items.length - 3)} low-signal rows)]`] : []),
          ...(!isLargeWeakNoise && vaultAnalysis.citedPathsMissing.length > 0 ? [`[CITED_PATHS_MISSING] ${vaultAnalysis.citedPathsMissing.slice(0, 5).join(", ")}${vaultAnalysis.citedPathsMissing.length > 5 ? ` (+${vaultAnalysis.citedPathsMissing.length - 5} more)` : ""}`] : []),
          ...(typeof searched.auto_narrowed_note === "string" && searched.auto_narrowed_note ? [`Scope note: ${searched.auto_narrowed_note}`] : []),
          ...(Number(omissions.count ?? 0) ? [`Selector omissions: ${omissions.count} · ${omissions.paths.map((item: any) => `${item.path} (${item.reason})`).join(", ")}`] : []),
          ...(snippetsOmitted ? [`Snippets: omitted for reply budget=${snippetsOmitted} (read selectors retained)`] : []),
          ...(!isLargeWeakNoise && conflictAlertLines.length > 0 ? conflictAlertLines : []),
          "",
          ...(lines.length ? lines : [filtered.length === 0 && (searched.results?.length ?? 0) > 0 && (params.path || params.glob) ? "No current matching Markdown sections survived the requested path/glob filter." : "No current matching Markdown sections."]),
        ].join("\n");
      };
      // Fit the *existing* numbered page, never a shorter page with its old next_page.
      // Frontmatter and previews are optional whole units; selectors/ranks are not.
      let text = compose();
      for (const item of [...items].reverse()) {
        if (replyFits(text, replyMaxTokens)) break;
        if (!item.frontmatter?.text) continue;
        item.frontmatter = { status: "omitted" satisfies MarkdownFrontmatterStatus };
        text = compose();
      }
      for (const item of [...items].reverse()) {
        if (replyFits(text, replyMaxTokens)) break;
        if (!item.snippet) continue;
        item.snippet = "";
        text = compose();
      }
      if (!replyFits(text, replyMaxTokens)) return incompleteDocsPage(request, pageWindow, semantic, searched);
      const isClaimsView = params.view === "claims";
      const claimsLedger = isClaimsView ? buildDocsClaimsLedger(query, items, canonicalDocsRoot) : undefined;
      if (claimsLedger) {
        const footer = `\n\n${modeLine} · returned=${rows.length} · page ${page}/${totalPages}`;
        const tiers = [
          { maxConflicts: claimsLedger.conflicts.length, maxActive: 12, maxSuperseded: 8, maxWeb: 8, maxClaimChars: 260, closureHeader: closureHeaderLine },
          { maxConflicts: 8, maxActive: 8, maxSuperseded: 4, maxWeb: 4, maxClaimChars: 180, closureHeader: closureHeaderLine },
          { maxConflicts: 4, maxActive: 5, maxSuperseded: 2, maxWeb: 2, maxClaimChars: 120, closureHeader: closureHeaderLine },
          { maxConflicts: 2, maxActive: 3, maxSuperseded: 0, maxWeb: 0, maxClaimChars: 90, closureHeader: closureHeaderLine },
          { maxConflicts: 1, maxActive: 1, maxSuperseded: 0, maxWeb: 0, maxClaimChars: 60, closureHeader: closureHeaderLine },
        ];
        let fittedClaims = `${formatDocsClaimsLedger(claimsLedger, tiers[0])}${footer}`;
        for (const tier of tiers) {
          fittedClaims = `${formatDocsClaimsLedger(claimsLedger, tier)}${footer}`;
          if (replyFits(fittedClaims, replyMaxTokens)) break;
        }
        if (!replyFits(fittedClaims, replyMaxTokens)) {
          const maxChars = Math.max(200, replyMaxTokens * 3);
          fittedClaims = `${fittedClaims.slice(0, maxChars)}\n…[claims ledger truncated for reply budget]`;
        }
        text = fittedClaims;
      }
      const weakPageOnlyEarly = items.length > 0 && (
        items.every((item: any) => item.answerability?.status === "weak_lead")
        || (searched.answerability?.status === "weak_leads_only" && (searched.answerability?.answer_bearing_count ?? 0) === 0)
      );
      if (!inCodemode && items.length > 0 && !weakPageOnlyEarly) {
        try {
          const sid = resolveSeenSessionId(ctx);
          const blocks: string[] = [];
          for (const it of items.slice(0, 6)) {
            const p = String(it?.path ?? "");
            if (!p) continue;
            const primed = await primeSubfolderConventions({ sessionId: sid, cwd: canonicalCwd, targetPath: p, projectRoot: root, signal });
            if (primed?.text) blocks.push(primed.text);
            if (blocks.length >= 2) break;
          }
          if (blocks.length > 0) {
            const candidate = `${text}\n\n${blocks.join("\n\n")}`;
            if (replyFits(candidate, replyMaxTokens)) text = candidate;
          }
        } catch {}
      }
      const weakPageOnly = items.length > 0 && items.every((item: any) => item.answerability?.status === "weak_lead");
      const envelopeStatus = status === "unavailable" || weakPageOnly || Number(omissions.count ?? 0) > 0 ? "warning" : "success";
      const seen = commitDocsFrontmatter(frontmatter.pending.filter(item => items.find((shown: any) => shown.path === item.path)?.frontmatter?.status !== "omitted"), frontmatterExposureState);
      // A8: Never claim complete:true when the candidate retrieval window was saturated.
      const effectiveComplete = pageWindow.complete && !Boolean(searched.candidate_window?.saturated);
      const baseStructured = structuredDocsSearchResult({
        status: envelopeStatus,
        complete: effectiveComplete,
        page,
        totalPages,
        items,
        ...(ambientConflicts.length > 0 ? { conflicts: ambientConflicts } : {}),
        closureComplete: vaultAnalysis.closureComplete,
        corpus: vaultAnalysis.corpus as unknown as Record<string, unknown>,
        citedPathsMissing: vaultAnalysis.citedPathsMissing,
        ...(batchQueries.length > 1 ? { queries: batchQueries } : {}),
        ...(status === "unavailable" && reason ? { error: safeReason(reason) } : {}),
      });
      return result(text, {
        status: envelopeStatus,
        summary: rows.length ? weakPageOnly ? `Returned ${rows.length} current weak document section lead(s); no answer-bearing match is claimed.` : `Returned ${rows.length} current document section lead(s).` : "No current document section leads matched.",
        details: {
          search: { ...searched, results: rows.map((row: any, index: number) => items[index]?.snippet ? row : { ...row, project_navigation: { ...row.project_navigation, qmd: { ...row.project_navigation?.qmd, snippet: "" } } }) },
          presentation: {
            ...request,
            phase: "complete",
            status,
            provider: searched.provider,
            semantic,
            generation: searched.generation,
            privacy: searched.privacy,
            latencyMs: searched.latency_ms,
            health: searched.health,
            ranking: { mode: semantic.status === "ready" ? "hybrid" : "lexical", embeddingModel: searched.embedding_model, rerankerModel: searched.reranker_model, currentSelectors: true },
            counts: { candidates: searched.candidate_window?.returned ?? searched.results?.length ?? 0, filtered: filtered.length, returned: rows.length },
            candidateWindow: searched.candidate_window,
            answerability: searched.answerability ? { ...searched.answerability, ...(semantic.status === "ready" && page < totalPages ? { has_more_answerable: hasMoreAnswerable } : {}) } : searched.answerability,
            has_more_answerable: semantic.status === "ready" && page < totalPages ? hasMoreAnswerable : undefined,
            omissions,
            diagnostics: reason ? [safeReason(reason)] : [],
            items,
            pageWindows: [pageWindow],
          },
          project_navigation: { page_windows: [pageWindow] },
          ...(claimsLedger ? { claimsLedger } : {}),
          ...(seen.length ? { seen } : {}),
        },
        structuredContent: {
          ...baseStructured,
          ...(isClaimsView ? { view: "claims" as const, claimsLedger } : {}),
        },
        maxTokens: replyMaxTokens,
      });
    },
  });
}

function requestPresentation(params: any, query: string, page: number, limit: number) {
  return {
    kind: "docs-search",
    query,
    filters: { path: typeof params.path === "string" ? params.path : undefined, glob: typeof params.glob === "string" ? params.glob : undefined, scope: typeof params.scope === "string" ? params.scope : undefined },
    page,
    limit,
  };
}

function unavailable(query: string, request: any, message: string, summary: string, reason: string) {
  return result(`UNAVAILABLE: ${message}\nQuery: ${JSON.stringify(query)}\nRetrieval was not attempted.`, {
    status: "warning",
    summary,
    details: { presentation: { ...request, phase: "complete", status: "unavailable", semantic: { status: "unavailable", reason }, diagnostics: [reason], counts: { candidates: 0, filtered: 0, returned: 0 }, items: [], pageWindows: [{ path: "results", page: request.page, page_size: request.limit, returned_count: 0, total_count: 0, total_pages: 1, omitted_before: 0, omitted_after: 0, complete: true }] } },
    structuredContent: structuredDocsSearchError(reason || message, request.page, 1),
  });
}

function toCwdRelativeDocPath(docPath: string, docsRoot?: string, cwd?: string): string {
  if (!docPath || !docsRoot || !cwd) return docPath;
  const absDoc = resolve(docsRoot, docPath);
  const rel = relative(cwd, absDoc).replace(/\\/g, "/");
  return rel || docPath;
}

function rewriteReadSelectorForCwd(selector: string, rawDocPath: string, cwdDocPath: string): string {
  if (!selector || !rawDocPath || rawDocPath === cwdDocPath) return selector;
  if (selector === rawDocPath) return cwdDocPath;
  if (selector.startsWith(`${rawDocPath}:`)) {
    return `${cwdDocPath}${selector.slice(rawDocPath.length)}`;
  }
  return selector;
}

function docsPresentationItem(item: any, rank: number, docsRoot?: string, cwd?: string) {
  const qmd = item?.project_navigation?.qmd ?? {};
  const rawDocPath = String(item?.doc_path ?? "");
  const cwdPath = toCwdRelativeDocPath(rawDocPath, docsRoot, cwd);
  const rawReadSelector = String(qmd.read_selector ?? item?.section_id ?? "");
  const readSelector = formatCanonicalDocsReadSelector(rewriteReadSelectorForCwd(rawReadSelector, rawDocPath, cwdPath), cwdPath);
  const ref = rewriteReadSelectorForCwd(String(item?.section_id ?? ""), rawDocPath, cwdPath);
  const sourceUrl = item?.source_url || qmd.source_url ? String(item?.source_url ?? qmd.source_url) : undefined;
  const fetchedAt = item?.fetched_at || qmd.fetched_at ? String(item?.fetched_at ?? qmd.fetched_at) : undefined;
  const isWebCache = item?.origin === "web_cache"
    || qmd.origin === "web_cache"
    || Boolean(item?.untrusted_web)
    || isWebCacheDocPath(cwdPath)
    || isWebCacheDocPath(rawDocPath);
  const untrustedBadge = isWebCache
    ? String(item?.untrusted_badge ?? qmd.untrusted_badge ?? formatUntrustedWebBadge(sourceUrl, cwdPath))
    : undefined;
  const rawSnippet = String(qmd.snippet ?? "").trim();
  const snippet = untrustedBadge && rawSnippet && !rawSnippet.startsWith("[untrusted web")
    ? `${untrustedBadge} ${rawSnippet}`
    : untrustedBadge && !rawSnippet
      ? untrustedBadge
      : rawSnippet;
  const authorityRole = isWebCache
    ? "untrusted_web"
    : String(item?.authority_role ?? item?.project_navigation?.docs_authority_role ?? "supporting_documentation");
  return {
    rank,
    retrievalRank: Number(qmd.rank ?? rank),
    label: String(item?.title ?? item?.selector ?? "Untitled section"),
    path: cwdPath,
    ref,
    readSelector,
    startLine: Number(item?.start_line ?? 0),
    endLine: Number(item?.end_line ?? 0),
    level: Number(item?.level ?? 0),
    authorityRole,
    current: !isWebCache && !["historical", "historical_plan", "implementation_or_historical_plan", "deprecated", "superseded"].includes(authorityRole),
    origin: isWebCache ? ("web_cache" as const) : ("workspace" as const),
    ...(untrustedBadge ? { untrustedBadge } : {}),
    snippet,
    retrievalScore: Number(qmd.qmd_score),
    nativeScore: Number(qmd.native_score),
    authorityPrior: Number(qmd.authority_prior),
    titlePrior: Number(qmd.title_prior),
    finalScore: Number(qmd.final_score),
    answerability: qmd.answerability,
    contentHash: String(item?.content_hash ?? ""),
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(fetchedAt ? { fetchedAt } : {}),
    explain: qmd.explain,
  };
}

interface PendingDocsFrontmatter {
  path: string;
  canonicalPath: string;
  inspected: boolean;
  normalized?: string;
  seenLines?: number[];
  digest?: string;
}

export async function attachFirstMarkdownFrontmatter(items: any[], docsRoot: string, projectRoot: string, exposureState: MarkdownFrontmatterExposureState, signal?: AbortSignal) {
  const handled = new Set<string>();
  const plannedExposureState = cloneMarkdownFrontmatterExposureState(exposureState);
  const pending: PendingDocsFrontmatter[] = [];
  let shown = 0;
  let summaries = 0;
  let deferred = 0;

  for (const item of items) {
    const docPath = String(item.path ?? "");
    if (!/\.mdx?$/i.test(docPath) || handled.has(docPath)) continue;
    handled.add(docPath);
    if (signal?.aborted) throw new Error("Docs search aborted before frontmatter rendering.");
    try {
      const absolutePath = resolve(docsRoot, docPath);
      const bytes = await readFile(absolutePath);
      if (item.contentHash && createHash("sha256").update(bytes).digest("hex") !== item.contentHash.toLowerCase()) {
        item.frontmatter = { status: "deferred" satisfies MarkdownFrontmatterStatus };
        deferred++;
        continue;
      }
      const canonicalPath = canonicalExistingPath(absolutePath);
      const { text } = stripBom(bytes.toString("utf8"));
      const normalized = normalizeToLF(text);
      const { lines } = splitLogicalLines(normalized);
      const selection = selectMarkdownFrontmatter({ path: docPath, lines, canonicalPath, exposureState: plannedExposureState, maxBytes: MARKDOWN_FRONTMATTER_BUDGET });
      const validation = await validateFrontmatterRelationships({ projectRoot, ownerPath: canonicalPath, relationships: selection.relationships, signal });
      item.frontmatter = { status: selection.status, relationships: validation?.counts };
      if (selection.inspected) commitMarkdownFrontmatterExposure(plannedExposureState, canonicalPath, selection.digest);
      if (selection.text) {
        const tag = computeTag(normalized);
        item.frontmatter.text = [`${formatHeader(docPath, tag)}\n${selection.text}`, validation?.text].filter(Boolean).join("\n\n");
        item.frontmatter.lines = selection.intervals.flatMap(interval => Array.from({ length: interval.end - interval.start + 1 }, (_, index) => interval.start + index));
        if (selection.status === "full") shown++;
        else summaries++;
      } else if (selection.status === "deferred") {
        deferred++;
      }
      pending.push({ path: docPath, canonicalPath, inspected: selection.inspected, digest: selection.digest, normalized: selection.text ? normalized : undefined, seenLines: item.frontmatter.lines });
    } catch (error) {
      if (signal?.aborted) throw error;
      item.frontmatter = { status: "deferred" satisfies MarkdownFrontmatterStatus };
      deferred++;
    }
  }
  return { shown, summaries, deferred, pending };
}

/** Commits shown frontmatter rows; returns them for edit's cold recovery. */
function commitDocsFrontmatter(pending: PendingDocsFrontmatter[], exposureState: MarkdownFrontmatterExposureState): Array<{ canonicalPath: string; tag: string; digest: string; intervals: Array<{ start: number; end: number }> }> {
  const seen = [];
  for (const item of pending) {
    if (item.normalized && item.seenLines?.length) {
      const snapshot = snapshots.record(item.canonicalPath, item.normalized, item.seenLines);
      seen.push({ canonicalPath: item.canonicalPath, tag: snapshot.tag, digest: snapshot.digest, intervals: intervalsFromLineNumbers(item.seenLines) });
    }
    if (item.inspected) commitMarkdownFrontmatterExposure(exposureState, item.canonicalPath, item.digest);
  }
  return seen;
}

function queryLabel(query: string): string {
  return query.length > 512 ? '"<long query omitted from reply; full query used for retrieval>"' : JSON.stringify(query);
}

function replyFits(text: string, maxTokens = 4_000): boolean { return referenceTokenCount(text) <= maxTokens; }

function incompleteDocsPage(request: ReturnType<typeof requestPresentation>, window: any, semantic: any, searched: any) {
  // The requested page was not delivered. No next_page or source exposure is granted.
  // Restarting at page one with a smaller limit avoids silently skipping members.
  const restart = `Retry docs_search with the same query and scope, page:1, limit:1${request.filters.path ? `, path:${JSON.stringify(request.filters.path)}` : ""}; if its indivisible entry still cannot fit, narrow the query/path to a different section. Do not advance the requested page.`;
  const withheldWindow = { ...window, returned_count: 0, omitted_after: window.omitted_after + window.returned_count, complete: false, next_page: undefined };
  return result(`INCOMPLETE: docs_search page ${window.page} could not fit all ${window.returned_count} ranked entries within 4,000 reference tokens. No page entries or frontmatter were delivered.\nSearch mode: ${semantic.status === "ready" ? "hybrid" : "lexical"} · generation=${safeReason(searched.generation ?? "unknown")} · privacy=${safeReason(searched.privacy ?? "unknown")}\n${restart}`, {
    status: "warning", summary: "Requested document page withheld; no results or source exposure delivered.",
    details: { presentation: { ...request, query: queryLabel(request.query), filters: {}, phase: "complete", status: "incomplete", semantic, generation: searched.generation, privacy: searched.privacy, diagnostics: ["reply_budget"], counts: { candidates: searched.candidate_window?.returned ?? 0, filtered: window.total_count, returned: 0 }, pageWindows: [withheldWindow] }, project_navigation: { page_windows: [withheldWindow] } },
    structuredContent: structuredDocsSearchError(`docs_search page ${window.page} exceeded 4,000 reference tokens and was withheld.`, window.page, window.total_pages),
  });
}

function signed(value: number): string { return Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${value.toFixed(4)}` : "unknown"; }
function safeReason(value: unknown): string {
  const text = String(value instanceof Error ? value.message : value).replace(/(?:ze_|sk-or-)[A-Za-z0-9_-]+/g, "<redacted>").replace(/\s+/g, " ").trim();
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function normalizePathFilter(value: unknown, root: string, cwd?: string): string | undefined {
  let path = String(value ?? "").trim().replace(/\\/g, "/").replace(/:\d+(?:-\d+)?$/, "");
  if (!path) return undefined;
  if (isAbsolute(path)) {
    path = relative(root, path).replace(/\\/g, "/");
  } else if (cwd) {
    const fromCwd = resolve(cwd, path);
    if (isPathInside(root, fromCwd) && existsSync(fromCwd)) {
      path = relative(root, fromCwd).replace(/\\/g, "/");
    }
  }
  return path.replace(/^\.\//, "");
}

function normalizeSingleGlobClause(raw: string, root: string, cwd?: string): string {
  let clause = raw.trim().replace(/\\/g, "/");
  if (!clause) return "";
  const negated = clause.startsWith("!");
  if (negated) clause = clause.slice(1).trim();
  if (!clause) return "";
  if (isAbsolute(clause)) {
    clause = relative(root, clause).replace(/\\/g, "/");
  } else if (cwd && cwd !== root) {
    const rootRel = relative(cwd, root).replace(/\\/g, "/").replace(/\/+$/, "");
    if (rootRel && !rootRel.startsWith("..") && clause.startsWith(`${rootRel}/`)) {
      clause = clause.slice(rootRel.length + 1);
    }
  }
  clause = clause.replace(/^\.\//, "");
  return negated ? `!${clause}` : clause;
}

function normalizeGlobFilter(value: unknown, root: string, cwd?: string): string | undefined {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  const parts: string[] = [];
  let cur = "";
  let braceDepth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "," && braceDepth === 0) {
      const norm = normalizeSingleGlobClause(cur, root, cwd);
      if (norm) parts.push(norm);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const last = normalizeSingleGlobClause(cur, root, cwd);
  if (last) parts.push(last);
  return parts.length > 0 ? parts.join(",") : undefined;
}

interface DocsCorpusCoverage {
  totalDocsInScope: number;
  matchedDocs: number;
  excludedByGlob: number;
  byTopDir: Record<string, number>;
  exhaustiveLiteralZero: boolean;
  nonDocFilesInScope: {
    total: number;
    byExt: Record<string, number>;
    examples: string[];
  };
  citedPathsChecked: number;
  hiddenDocsSkipped?: {
    count: number;
    examples: string[];
  };
}

interface DocsVaultNode {
  relFromDocsRoot: string;
  cwdPath: string;
  absPath: string;
  text: string;
  fm: DocFrontmatterSummary;
  wikiAndRelLinks: string[];
}

const HIDDEN_DOC_SKIP_DIRS = new Set([
  ".git", ".cache", ".pi", ".hg", ".svn", ".venv", ".next", ".nuxt", ".turbo", ".vite",
  ".rustup", ".cargo", ".npm", ".pnpm-store", ".yarn", ".gradle",
  ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox", ".parcel-cache",
]);

function collectScopeDocPaths(
  docsRoot: string,
  scopePrefix: string | undefined,
  includeWebCache: boolean,
  maxFiles = 1_000,
): { relPaths: string[]; nonDocRelPaths: string[]; hiddenDocRelPaths: string[]; capped: boolean } {
  const out: string[] = [];
  const nonDocOut: string[] = [];
  const hiddenDocOut: string[] = [];
  let hiddenScannedEntries = 0;
  const MAX_HIDDEN_SCAN_ENTRIES = 1_500;
  let capped = false;
  const startDir = scopePrefix ? resolve(docsRoot, scopePrefix) : docsRoot;
  const walkHidden = (dir: string, depth: number) => {
    if (depth > 6 || hiddenDocOut.length >= 200 || hiddenScannedEntries >= MAX_HIDDEN_SCAN_ENTRIES) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (hiddenDocOut.length >= 200 || hiddenScannedEntries >= MAX_HIDDEN_SCAN_ENTRIES) return;
      hiddenScannedEntries++;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (DOCS_NOISE_DIR_NAMES.has(name) || HIDDEN_DOC_SKIP_DIRS.has(name)) continue;
        walkHidden(join(dir, name), depth + 1);
      } else if (ent.isFile() && isIndexableDocPath(name)) {
        const abs = join(dir, name);
        const rel = relative(docsRoot, abs).replace(/\\/g, "/");
        if (!includeWebCache && isWebCacheDocPath(rel)) continue;
        hiddenDocOut.push(rel);
      }
    }
  };
  const walk = (dir: string, depth: number) => {
    if (depth > 10) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= maxFiles) { capped = true; return; }
      const name = ent.name;
      if (ent.isDirectory()) {
        if (name === ".cache") {
          if (includeWebCache) walk(join(dir, name), depth + 1);
          continue;
        }
        if (DOCS_NOISE_DIR_NAMES.has(name)) continue;
        if (name.startsWith(".")) {
          if (!HIDDEN_DOC_SKIP_DIRS.has(name)) walkHidden(join(dir, name), depth + 1);
          continue;
        }
        walk(join(dir, name), depth + 1);
      } else if (ent.isFile()) {
        if (name.startsWith(".")) continue;
        const abs = join(dir, name);
        const rel = relative(docsRoot, abs).replace(/\\/g, "/");
        if (!includeWebCache && isWebCacheDocPath(rel)) continue;
        if (isIndexableDocPath(name)) {
          out.push(rel);
        } else if (nonDocOut.length < maxFiles) {
          nonDocOut.push(rel);
        }
      }
    }
  };
  if (existsSync(startDir)) walk(startDir, 0);
  return { relPaths: out, nonDocRelPaths: nonDocOut, hiddenDocRelPaths: hiddenDocOut, capped };
}

const NON_DOC_CONFIG_EXTS = new Set([".yaml", ".yml", ".json", ".toml", ".ini", ".conf", ".xml", ".cfg", ".properties"]);
const CITED_WORKSPACE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|rs|go|java|kt|scala|c|h|cc|cpp|hpp|rb|php|swift|md|mdx|txt|yaml|yml|json|toml|sql|sh|bash|zsh|css|scss|html|xml|proto|graphql|cfg|ini|conf)$/i;
const CITED_PLACEHOLDER_RE = /^(?:path\/to\/|your[-_/]|example\/|foo\/|bar\/|baz\/|tmp\/|var\/|etc\/|usr\/|node_modules\/)/i;

function extractCitedWorkspacePaths(rawText: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const cleaned = raw
      .trim()
      .replace(/^['"`(<[]+|['"`>)\],.;:]+$/g, "")
      .split("#")[0]!
      .split("?")[0]!
      .replace(/:(?:\d+(?:\.\.\d+)?|[A-Za-z_$][A-Za-z0-9_$.]*)$/, "")
      .replace(/^\.\//, "")
      .replace(/\\/g, "/");
    if (!cleaned || cleaned.length < 4 || cleaned.length > 200) return;
    if (cleaned.startsWith("/") || /^(?:https?:|mailto:|tel:|data:|javascript:|ftp:)/i.test(cleaned)) return;
    if (cleaned.startsWith("-") || cleaned.includes("=") || cleaned.startsWith("@")) return;
    if (cleaned.split("/").includes("..")) return;
    if (/(?:^|\/)node_modules\//i.test(cleaned)) return;
    const firstSegment = cleaned.split("/")[0] ?? "";
    if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|io|dev|net|ai|app|gov|edu|co)$/i.test(firstSegment)) return;
    if (!cleaned.includes("/") || /[*?<>{}$|\s]/.test(cleaned)) return;
    if (CITED_PLACEHOLDER_RE.test(cleaned)) return;
    if (!CITED_WORKSPACE_EXT_RE.test(cleaned)) return;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  };
  // Backticked explicit workspace file paths: `src/orders/pricing.ts`, `config/retries.yaml`
  const backtickRe = /`([^`\n]{4,200})`/g;
  let m: RegExpExecArray | null;
  while ((m = backtickRe.exec(rawText)) !== null) {
    const token = m[1]!.trim();
    if (!/\s/.test(token)) push(token);
  }
  // Markdown links to workspace files: [label](relative/path.ext)
  const mdLinkRe = /(?<!!)\[[^\]\n]*\]\(([^)\n]{4,200})\)/g;
  while ((m = mdLinkRe.exec(rawText)) !== null) {
    push(m[1]!.trim().split(/\s+/)[0] ?? "");
  }
  return out;
}

function extractWikiAndRelativeLinks(rawText: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (v: string) => {
    const cleaned = v.split("|")[0]?.split("#")[0]?.trim() ?? "";
    if (!cleaned || /^(?:https?:|mailto:|tel:|data:|javascript:)/i.test(cleaned)) return;
    if (!seen.has(cleaned)) { seen.add(cleaned); out.push(cleaned); }
  };
  const wikiRe = /\[\[([^\]\n]{1,200})\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = wikiRe.exec(rawText)) !== null) push(m[1]!);
  const mdRe = /(?<!!)\[[^\]\n]*\]\(([^)\n]{1,240})\)/g;
  while ((m = mdRe.exec(rawText)) !== null) push(m[1]!.trim().split(/\s+/)[0] ?? "");
  return out;
}

function extractDocTitleAndSnippet(rawText: string, fallbackPath: string): { title: string; snippet: string; lineCount: number } {
  const normalized = normalizeToLF(stripBom(rawText).text);
  const lines = splitLogicalLines(normalized).lines;
  let bodyStart = 0;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < Math.min(lines.length, 120); i++) {
      if (lines[i]!.trim() === "---" || lines[i]!.trim() === "...") { bodyStart = i + 1; break; }
    }
  }
  let title = basename(fallbackPath, extname(fallbackPath));
  const snippetLines: string[] = [];
  for (let i = bodyStart; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed) && title === basename(fallbackPath, extname(fallbackPath))) {
      title = trimmed.replace(/^#{1,6}\s+/, "").trim();
      continue;
    }
    snippetLines.push(trimmed);
    if (snippetLines.length >= 3) break;
  }
  return { title, snippet: snippetLines.join("\n"), lineCount: lines.length };
}

function analyzeDocsCorpusAndClosure(params: {
  canonicalDocsRoot: string;
  canonicalCwd: string;
  scopePrefix?: string;
  exactPath?: string;
  globPath?: string;
  includeWebCache: boolean;
  matchedItems: any[];
  queries: string[];
}): {
  corpus: DocsCorpusCoverage;
  closureComplete: boolean;
  closureItems: any[];
  citedPathsMissing: string[];
  citedPathsChecked: number;
  frontmatterByPath: Map<string, DocFrontmatterSummary>;
  supersededByMap: Map<string, string>;
} {
  const { relPaths, nonDocRelPaths, hiddenDocRelPaths, capped: walkCapped } = collectScopeDocPaths(params.canonicalDocsRoot, params.scopePrefix, params.includeWebCache);
  const matchExactOrGlob = pathFilter(params.exactPath, params.globPath);
  const inScopeRels: string[] = [];
  let excludedByGlob = 0;
  for (const rel of relPaths) {
    if (matchExactOrGlob(rel)) inScopeRels.push(rel);
    else excludedByGlob++;
  }
  const inScopeHiddenDocs = hiddenDocRelPaths.filter(rel => matchExactOrGlob(rel));
  const hiddenDocExamples = inScopeHiddenDocs
    .slice(0, 5)
    .map(rel => toCwdRelativeDocPath(rel, params.canonicalDocsRoot, params.canonicalCwd));
  const inScopeNonDocs: string[] = [];
  const nonDocByExt: Record<string, number> = {};
  for (const rel of nonDocRelPaths) {
    if (!matchExactOrGlob(rel)) continue;
    inScopeNonDocs.push(rel);
    const extKey = extname(rel).toLowerCase() || "(no-ext)";
    nonDocByExt[extKey] = (nonDocByExt[extKey] ?? 0) + 1;
  }
  const configExamples = inScopeNonDocs.filter(rel => NON_DOC_CONFIG_EXTS.has(extname(rel).toLowerCase()));
  const otherExamples = inScopeNonDocs.filter(rel => !NON_DOC_CONFIG_EXTS.has(extname(rel).toLowerCase()));
  const nonDocExamples = [...configExamples, ...otherExamples]
    .slice(0, 5)
    .map(rel => toCwdRelativeDocPath(rel, params.canonicalDocsRoot, params.canonicalCwd));
  const byTopDir: Record<string, number> = {};
  const nodes = new Map<string, DocsVaultNode>();
  const byLowerRel = new Map<string, string>();
  const byLowerBase = new Map<string, string[]>();
  const byLowerStem = new Map<string, string[]>();
  const frontmatterByPath = new Map<string, DocFrontmatterSummary>();

  for (const rel of inScopeRels) {
    const top = rel.includes("/") ? rel.split("/")[0]! : ".";
    byTopDir[top] = (byTopDir[top] ?? 0) + 1;
    const absPath = resolve(params.canonicalDocsRoot, rel);
    const cwdPath = toCwdRelativeDocPath(rel, params.canonicalDocsRoot, params.canonicalCwd);
    let text = "";
    try {
      const st = statSync(absPath);
      if (st.size <= 256 * 1024) text = readFileSync(absPath, "utf8");
      else text = readFileSync(absPath, "utf8").slice(0, 65_536);
    } catch {}
    const fm = extractDocFrontmatterSummary(text.slice(0, 4_096));
    frontmatterByPath.set(cwdPath, fm);
    frontmatterByPath.set(rel, fm);
    const node: DocsVaultNode = {
      relFromDocsRoot: rel,
      cwdPath,
      absPath,
      text,
      fm,
      wikiAndRelLinks: extractWikiAndRelativeLinks(text),
    };
    nodes.set(rel, node);
    byLowerRel.set(rel.toLowerCase(), rel);
    const b = basename(rel).toLowerCase();
    const s = basename(rel, extname(rel)).toLowerCase();
    byLowerBase.set(b, [...(byLowerBase.get(b) ?? []), rel]);
    byLowerStem.set(s, [...(byLowerStem.get(s) ?? []), rel]);
  }

  const resolveTargetRef = (fromRel: string, rawRef: string): string | undefined => {
    const cleaned = rawRef.trim().replace(/\\/g, "/").replace(/^\[\[|\]\]$/g, "").split("|")[0]?.split("#")[0]?.trim() ?? "";
    if (!cleaned) return undefined;
    const low = cleaned.toLowerCase();
    if (byLowerRel.has(low)) return byLowerRel.get(low);
    // Relative to source doc directory
    const fromDir = dirname(fromRel);
    const relCand = (fromDir === "." ? cleaned : join(fromDir, cleaned)).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    if (byLowerRel.has(relCand)) return byLowerRel.get(relCand);
    if (byLowerRel.has(`${relCand}.md`)) return byLowerRel.get(`${relCand}.md`);
    const baseMatches = byLowerBase.get(basename(low));
    if (baseMatches?.length === 1) return baseMatches[0];
    const stemKey = basename(low, extname(low));
    const stemMatches = byLowerStem.get(stemKey);
    if (stemMatches?.length === 1) return stemMatches[0];
    return undefined;
  };

  // Build bidirectional supersession/amendment/wikilink adjacency graph
  const adj = new Map<string, Array<{ targetRel: string; edgeKind: string }>>();
  const supersededByMap = new Map<string, string>();
  const addEdge = (a: string, b: string, kind: string) => {
    if (a === b) return;
    const list = adj.get(a) ?? [];
    if (!list.some(e => e.targetRel === b)) {
      list.push({ targetRel: b, edgeKind: kind });
      adj.set(a, list);
    }
  };

  for (const node of nodes.values()) {
    for (const ref of node.fm.supersededBy) {
      const target = resolveTargetRef(node.relFromDocsRoot, ref);
      const targetLabel = target ? (nodes.get(target)?.cwdPath ?? target) : ref;
      supersededByMap.set(node.cwdPath, targetLabel);
      if (target) {
        addEdge(node.relFromDocsRoot, target, "superseded_by");
        addEdge(target, node.relFromDocsRoot, "supersedes");
      }
    }
    for (const ref of node.fm.supersedes) {
      const target = resolveTargetRef(node.relFromDocsRoot, ref);
      if (target) {
        const targetNode = nodes.get(target);
        if (targetNode) supersededByMap.set(targetNode.cwdPath, node.cwdPath);
        addEdge(node.relFromDocsRoot, target, "supersedes");
        addEdge(target, node.relFromDocsRoot, "superseded_by");
      }
    }
    for (const ref of node.fm.amends) {
      const target = resolveTargetRef(node.relFromDocsRoot, ref);
      if (target) {
        addEdge(node.relFromDocsRoot, target, "amends");
        addEdge(target, node.relFromDocsRoot, "amended_by");
      }
    }
    for (const ref of node.wikiAndRelLinks) {
      const target = resolveTargetRef(node.relFromDocsRoot, ref);
      if (target) {
        addEdge(node.relFromDocsRoot, target, "link");
        addEdge(target, node.relFromDocsRoot, "backlink");
      }
    }
  }

  // Bidirectional BFS closure expansion starting from matched items
  // Require >=2 non-numeric query tokens before single-number matches (e.g. `999`) trigger backlink expansion;
  // always follow explicit normative supersession/amendment edges (`supersedes`, `superseded_by`, `amends`, `amended_by`).
  const nonNumericQueryTokens = [...new Set(
    params.queries
      .flatMap(q => q.toLowerCase().split(/[^a-z0-9]+/))
      .filter(tok => tok.length >= 2 && /[a-z]/.test(tok) && !/^\d+$/.test(tok)),
  )];
  const nodeSupportsBacklinkExpansion = (node: DocsVaultNode | undefined): boolean => {
    if (!node || nonNumericQueryTokens.length < 2) return false;
    const hay = node.text.toLowerCase();
    let matchedNonNumeric = 0;
    for (const tok of nonNumericQueryTokens) {
      if (hay.includes(tok)) {
        matchedNonNumeric++;
        if (matchedNonNumeric >= 2) return true;
      }
    }
    return false;
  };

  const existingCwdPaths = new Set<string>(params.matchedItems.map(item => String(item.path ?? "")));
  const startRels: string[] = [];
  for (const item of params.matchedItems) {
    const p = String(item.path ?? "");
    const byCwd = [...nodes.values()].find(n => n.cwdPath === p || n.relFromDocsRoot === p);
    if (byCwd && !startRels.includes(byCwd.relFromDocsRoot)) startRels.push(byCwd.relFromDocsRoot);
  }

  const visited = new Set<string>(startRels);
  const queue: Array<{ rel: string; depth: number }> = startRels.map(rel => ({ rel, depth: 0 }));
  const closureItems: any[] = [];
  const MAX_CLOSURE_HOPS = 5;
  const MAX_CLOSURE_DOCS = 12;
  let closureCapped = false;
  const isNormativeClosureEdge = (edgeKind: string) =>
    edgeKind === "superseded_by" || edgeKind === "supersedes" || edgeKind === "amends" || edgeKind === "amended_by";

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth >= MAX_CLOSURE_HOPS) {
      if ((adj.get(cur.rel) ?? []).some(e => isNormativeClosureEdge(e.edgeKind) && !visited.has(e.targetRel))) {
        closureCapped = true;
      }
      continue;
    }
    const parentNode = nodes.get(cur.rel);
    // Expand normative supersession/amendment edges BEFORE casual wikilinks so link fan-out
    // never crowds out supersession chains or falsely sets closureComplete = false.
    const orderedEdges = [...(adj.get(cur.rel) ?? [])].sort((a, b) =>
      (isNormativeClosureEdge(b.edgeKind) ? 1 : 0) - (isNormativeClosureEdge(a.edgeKind) ? 1 : 0),
    );
    for (const edge of orderedEdges) {
      if (visited.has(edge.targetRel)) continue;
      if ((edge.edgeKind === "backlink" || edge.edgeKind === "link") && !nodeSupportsBacklinkExpansion(parentNode)) {
        continue;
      }
      if (closureItems.length >= MAX_CLOSURE_DOCS) {
        if (isNormativeClosureEdge(edge.edgeKind)) {
          closureCapped = true;
        }
        break;
      }
      visited.add(edge.targetRel);
      queue.push({ rel: edge.targetRel, depth: cur.depth + 1 });
      const targetNode = nodes.get(edge.targetRel);
      if (!targetNode || existingCwdPaths.has(targetNode.cwdPath)) continue;
      existingCwdPaths.add(targetNode.cwdPath);
      const { title, snippet, lineCount } = extractDocTitleAndSnippet(targetNode.text, targetNode.cwdPath);
      const endLine = Math.min(Math.max(1, lineCount), 40);
      const readSelector = `${targetNode.cwdPath}:1..${endLine}`;
      const supBy = supersededByMap.get(targetNode.cwdPath) ?? targetNode.fm.supersededBy[0];
      const isSup = Boolean(supBy) || targetNode.fm.status === "superseded";
      closureItems.push({
        rank: params.matchedItems.length + closureItems.length + 1,
        retrievalRank: params.matchedItems.length + closureItems.length + 1,
        label: title,
        path: targetNode.cwdPath,
        ref: readSelector,
        readSelector,
        startLine: 1,
        endLine,
        level: 1,
        authorityRole: isSup ? "superseded" : "current_authority",
        current: !isSup,
        ...(isSup ? { superseded: true } : {}),
        ...(supBy ? { supersededBy: supBy } : {}),
        origin: "workspace" as const,
        snippet,
        retrievalScore: Number.NaN,
        nativeScore: Number.NaN,
        authorityPrior: Number.NaN,
        titlePrior: Number.NaN,
        finalScore: Number.NaN,
        contentHash: createHash("sha256").update(targetNode.text, "utf8").digest("hex"),
        frontmatterMeta: targetNode.fm,
        closureVia: `${parentNode?.cwdPath ?? cur.rel} -> ${edge.edgeKind}`,
      });
    }
  }

  // Exhaustive literal zero proof computed on literal presence across ALL in-scope docs BEFORE weak semantic leads mask absence!
  let exhaustiveLiteralZero = false;
  if (!walkCapped) {
    const needles = params.queries.map(q => q.trim().toLowerCase()).filter(Boolean);
    if (needles.length > 0) {
      let anyLiteralMatch = false;
      for (const node of nodes.values()) {
        const hay = node.text.toLowerCase();
        if (needles.some(n => hay.includes(n))) {
          anyLiteralMatch = true;
          break;
        }
      }
      exhaustiveLiteralZero = !anyLiteralMatch;
    }
  }

  const matchedDocs = new Set([
    ...params.matchedItems.map(item => String(item.path ?? "")),
    ...closureItems.map(item => String(item.path ?? "")),
  ].filter(Boolean)).size;

  // Check explicit workspace file paths cited in top <=10 active (non-superseded) returned hits (bounded <=50 checks)
  const citedPathsMissing: string[] = [];
  const seenMissing = new Set<string>();
  let checksPerformed = 0;
  const MAX_CITED_CHECKS = 50;
  const projectRootForCitations = detectProjectRoot(params.canonicalDocsRoot).root;
  const activeTopHits = [...params.matchedItems, ...closureItems]
    .filter(item => {
      const p = String(item?.path ?? "");
      if (!p) return false;
      const fm = frontmatterByPath.get(p);
      const isSup = item?.superseded === true
        || item?.authorityRole === "superseded"
        || supersededByMap.has(p)
        || fm?.status === "superseded";
      return !isSup;
    })
    .slice(0, 10);
  const seenHitPaths = new Set<string>();
  for (const hit of activeTopHits) {
    if (checksPerformed >= MAX_CITED_CHECKS) break;
    const hitPath = String(hit.path ?? "");
    if (!hitPath || seenHitPaths.has(hitPath)) continue;
    seenHitPaths.add(hitPath);
    const node = [...nodes.values()].find(n => n.cwdPath === hitPath || n.relFromDocsRoot === hitPath);
    const hitAbs = node?.absPath ?? resolve(params.canonicalCwd, hitPath);
    let docText = node?.text ?? "";
    if (!docText) {
      try {
        if (existsSync(hitAbs) && statSync(hitAbs).size <= 256 * 1024) docText = readFileSync(hitAbs, "utf8");
      } catch {}
    }
    if (!docText) continue;
    const hitDir = dirname(hitAbs);
    // Resolve nearest package root (package.json / Cargo.toml / pyproject.toml / go.mod) AND parent of docs/ for monorepo relative citations
    const packageAncestors: string[] = [];
    let walkDir = hitDir;
    for (let hop = 0; hop < 8; hop++) {
      const relToRoot = relative(projectRootForCitations, walkDir);
      if (relToRoot.startsWith("..") || isAbsolute(relToRoot)) break;
      if (
        existsSync(join(walkDir, "package.json"))
        || existsSync(join(walkDir, "Cargo.toml"))
        || existsSync(join(walkDir, "pyproject.toml"))
        || existsSync(join(walkDir, "go.mod"))
      ) {
        packageAncestors.push(walkDir);
        break;
      }
      if (basename(walkDir).toLowerCase() === "docs" && dirname(walkDir) !== walkDir) {
        packageAncestors.push(dirname(walkDir));
      }
      const parent = dirname(walkDir);
      if (parent === walkDir) break;
      walkDir = parent;
    }
    const allowedCitationRoots = [...new Set([
      params.canonicalCwd,
      params.canonicalDocsRoot,
      projectRootForCitations,
      ...packageAncestors,
    ].map(r => {
      try { return realpathSync(r); } catch { return resolve(r); }
    }))];
    const isWithinAllowedRoot = (targetAbs: string): boolean => allowedCitationRoots.some(root => {
      const rel = relative(root, targetAbs);
      return !rel.startsWith("..") && !isAbsolute(rel);
    });
    for (const cited of extractCitedWorkspacePaths(docText)) {
      if (checksPerformed >= MAX_CITED_CHECKS) break;
      if (
        cited.startsWith("~/")
        || cited.startsWith(".pi/")
        || /^%[A-Za-z0-9_]+%/.test(cited)
        || /^\$\{?[A-Za-z0-9_]+\}?/.test(cited)
        || /%(?:APPDATA|LOCALAPPDATA|USERPROFILE|HOME|TEMP|TMP)%/i.test(cited)
      ) continue;
      if (seenMissing.has(cited)) continue;
      checksPerformed++;
      const candidates = [
        resolve(hitDir, cited),
        ...packageAncestors.map(anc => resolve(anc, cited)),
        resolve(params.canonicalCwd, cited),
        resolve(params.canonicalDocsRoot, cited),
        resolve(projectRootForCitations, cited),
      ];
      if (!candidates.some(p => {
        try {
          if (!isWithinAllowedRoot(p)) return false;
          if (!existsSync(p)) return false;
          const real = realpathSync(p);
          return isWithinAllowedRoot(real);
        } catch {
          return false;
        }
      })) {
        seenMissing.add(cited);
        citedPathsMissing.push(cited);
      }
    }
  }

  return {
    corpus: {
      totalDocsInScope: inScopeRels.length,
      matchedDocs,
      excludedByGlob,
      byTopDir,
      exhaustiveLiteralZero,
      nonDocFilesInScope: {
        total: inScopeNonDocs.length,
        byExt: nonDocByExt,
        examples: nonDocExamples,
      },
      citedPathsChecked: checksPerformed,
      ...(inScopeHiddenDocs.length > 0
        ? {
            hiddenDocsSkipped: {
              count: inScopeHiddenDocs.length,
              examples: hiddenDocExamples,
            },
          }
        : {}),
    },
    closureComplete: !closureCapped && !walkCapped,
    closureItems,
    citedPathsMissing,
    citedPathsChecked: checksPerformed,
    frontmatterByPath,
    supersededByMap,
  };
}

function pathFilter(pathValue: unknown, globValue: unknown): (path: string) => boolean {
  const exact = String(pathValue ?? "").trim().replace(/^\.\//, "");
  const glob = String(globValue ?? "").trim();
  const matchGlob = glob ? compileGlobPattern(glob) : undefined;
  return path => (!exact || path === exact) && (!matchGlob || matchGlob(path));
}
function applyPerDocDiversityCap<T extends { doc_path?: unknown }>(items: T[], maxPerDoc = 2, minDistinctDocs = 3): T[] {
  const distinct = new Set(items.map(item => String(item.doc_path ?? "")).filter(Boolean));
  if (distinct.size < minDistinctDocs) return items;
  const counts = new Map<string, number>();
  const diverse: T[] = [];
  const overflow: T[] = [];
  for (const item of items) {
    const key = String(item.doc_path ?? "");
    const seen = counts.get(key) ?? 0;
    if (seen < maxPerDoc) {
      counts.set(key, seen + 1);
      diverse.push(item);
    } else {
      overflow.push(item);
    }
  }
  return [...diverse, ...overflow];
}
function normalizeInteger(value: unknown, fallback: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) throw new Error(`docs_search ${label} must be an integer from 1 to ${max}`);
  return number;
}
function result(text: string, input: { status: "success" | "warning" | "error"; summary: string; details?: any; structuredContent?: unknown; maxTokens?: number }) {
  if (!replyFits(text, input.maxTokens ?? 4_000)) {
    return {
      content: [{ type: "text" as const, text: "INCOMPLETE: docs_search reply exceeded 4,000 reference tokens and was withheld. No document page or source authority was delivered. Retry with a shorter query or narrower path/glob, page:1, limit:1; do not advance the previous page." }],
      details: { envelope: harnessEnvelope({ status: input.status === "error" ? "error" : "warning", summary: "Oversized document reply withheld.", next_actions: [], artifacts: [], diagnostics: ["reply_budget"] }), presentation: { kind: "docs-search", phase: "complete", status: "incomplete", page: input.details?.presentation?.page, limit: input.details?.presentation?.limit } },
      structuredContent: structuredDocsSearchError("docs_search reply exceeded 4,000 reference tokens and was withheld.", input.details?.presentation?.page ?? 1, input.details?.presentation?.pageWindows?.[0]?.total_pages ?? 1),
    };
  }
  return {
    content: [{ type: "text" as const, text }],
    details: { ...(input.details ?? {}), envelope: harnessEnvelope({ status: input.status, summary: input.summary, next_actions: [], artifacts: [] }) },
    ...(input.structuredContent !== undefined ? { structuredContent: input.structuredContent } : {}),
  };
}
