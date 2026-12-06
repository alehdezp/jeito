// Unified public web_search across four explicit one-attempt lanes (default: web/TinyFish).
// Freshness defaults to "all" so canonical sources older than 30 days are never silently dropped.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import pLimit from "p-limit";
import { renderWebSearchCall, renderWebSearchResult } from "../ui/tui-render.ts";
import { isValidCalendarDate } from "../adapters/xsearch.ts";
import { loadConfig } from "../config.ts";
import { ProviderError, recoveryAdvice } from "../failures.ts";
import { encodeGcfRecords } from "../gcf.ts";
import { detailsForSearch, formatSearch } from "../output.ts";
import { AdapterRegistry } from "../registry.ts";
import { runWithFallback } from "../routing.ts";
import type { Adapter, Attempt, SearchIntent, SearchResultList, ToolDetails } from "../types.ts";
import { SEARCH_OUTPUT_SCHEMA, structuredSearchError, structuredSearchSuccess } from "../structured-output.ts";
import { normalizeWebSearchArgs } from "../core/intent-normalizer.ts";
import { createTopicHistory, evaluatePrimarySourceEscalation } from "../primary-source.ts";

const FRESHNESS_VALUES = ["hour", "day", "week", "month", "year", "all"] as const;
/** TinyFish accepts a relative freshness window in minutes, not Google tbs syntax. */
const FRESHNESS_MINUTES: Record<(typeof FRESHNESS_VALUES)[number], number | undefined> = {
  hour: 60, day: 1440, week: 10080, month: 43200, year: 525600, all: undefined,
};
const FRESHNESS_DAYS: Record<(typeof FRESHNESS_VALUES)[number], number | undefined> = {
  hour: 1, day: 1, week: 7, month: 30, year: 365, all: undefined,
};
const LANES = ["web", "semantic", "x", "tavily"] as const;
type SearchLane = (typeof LANES)[number];
const LANE_PROVIDER: Record<SearchLane, "tinyfish" | "exa" | "xsearch" | "tavily"> = {
  web: "tinyfish",
  semantic: "exa",
  x: "xsearch",
  tavily: "tavily",
};
const EXA_SEARCH_TYPES = [
  "keyword", "neural", "auto", "hybrid", "fast", "instant", "deep-lite", "deep", "deep-reasoning",
] as const;
const EXA_CATEGORIES = [
  "company", "publication", "news", "personal site", "financial report", "people",
] as const;

export interface WebSearchAdapters {
  tinyfish?: Adapter;
  exa?: Adapter;
  tavily?: Adapter;
  xsearch?: Adapter;
}

const parameters = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, description: "Terms that discriminate the unresolved question: a mechanism, identity, error string, or version. On lane:'web', TinyFish supports site:<domain> and -site:<domain> in the query. No regex support." })),
  queries: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { minItems: 1, maxItems: 4, description: "Optional batch of 2–4 independent queries executed concurrently (bounded concurrency) on the same lane with URL deduplication." })),
  lane: Type.Optional(Type.Union(LANES.map((value) => Type.Literal(value)), { description: "Search lane: web (default, TinyFish general web) · semantic (Exa neural/hybrid/keyword + category/domain/date filters; alias: exa) · x (first-hand X/Twitter posts via xAI x_search; aliases: social, twitter) · tavily (alternative general/regional web lane). Single explicit dispatch with no hidden cross-provider fallback." })),
  freshness: Type.Optional(Type.Union(FRESHNESS_VALUES.map((value) => Type.Literal(value)), { description: "Relative freshness window: hour · day · week · month (30 days) · year (365 days) · all (default, no relative filter). TinyFish receives recency_minutes; semantic maps relative freshness to publishedWithinDays when fromDate/toDate are omitted. Check source dates and versions." })),
  country: Type.Optional(Type.String({ minLength: 1, description: "Region hint: two-letter ISO country code (us, gb, in…) for lane:'web' (TinyFish location), or full country name (e.g. 'india') for lane:'tavily'." })),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Returned lead count for lane:'semantic' or lane:'x' (1–20, default 10)." })),
  searchType: Type.Optional(Type.Union(EXA_SEARCH_TYPES.map((value) => Type.Literal(value)), { description: "Exa retrieval mode for lane:'semantic' (default: auto). Use keyword for exact identities; neural/hybrid/deep for concept expansion." })),
  category: Type.Optional(Type.Union(EXA_CATEGORIES.map((value) => Type.Literal(value)), { description: "Exa source-category focus for lane:'semantic'. company/people cannot combine with date bounds or excludeDomains." })),
  includeDomains: Type.Optional(Type.Array(Type.String(), { description: "Only consider these domains (lane:'semantic')." })),
  excludeDomains: Type.Optional(Type.Array(Type.String(), { description: "Exclude these domains (lane:'semantic'; incompatible with company/people categories)." })),
  fromDate: Type.Optional(Type.String({ description: "Inclusive YYYY-MM-DD lower bound (lane:'semantic' or lane:'x')." })),
  toDate: Type.Optional(Type.String({ description: "Inclusive YYYY-MM-DD upper bound (lane:'semantic' or lane:'x')." })),
  includeText: Type.Optional(Type.String({ description: "Require one phrase of at most five words in result text (lane:'semantic')." })),
  handles: Type.Optional(Type.Array(Type.String(), { maxItems: 20, description: "Only consider posts from these X handles (lane:'x'; alias: allowedHandles). Mutually exclusive with excludeHandles." })),
  excludeHandles: Type.Optional(Type.Array(Type.String(), { maxItems: 20, description: "Exclude posts from these X handles (lane:'x'; alias: excludedHandles). Mutually exclusive with handles." })),
  parallelToolCalls: Type.Optional(Type.Boolean({ description: "Allow parallel upstream x_search calls on lane:'x' (default: false for bounded work and cleaner chronology)." })),
}, { additionalProperties: false });

type Params = {
  query?: string;
  queries?: string[];
  lane?: SearchLane;
  freshness?: (typeof FRESHNESS_VALUES)[number];
  country?: string;
  count?: number;
  searchType?: (typeof EXA_SEARCH_TYPES)[number];
  category?: (typeof EXA_CATEGORIES)[number];
  includeDomains?: string[];
  excludeDomains?: string[];
  fromDate?: string;
  toDate?: string;
  includeText?: string;
  handles?: string[];
  excludeHandles?: string[];
  parallelToolCalls?: boolean;
};

function validateDates(start: string | undefined, end: string | undefined, label: string): void {
  for (const [field, value] of [["fromDate", start], ["toDate", end]] as const) {
    if (value !== undefined && !isValidCalendarDate(value)) {
      throw new ProviderError("invalid_input", `${label} ${field} must be a valid YYYY-MM-DD calendar date`);
    }
  }
  if (start && end && start > end) {
    throw new ProviderError("invalid_input", `${label} fromDate must not be after toDate`);
  }
}

function resolveRegistry(registryOrAdapters: AdapterRegistry | WebSearchAdapters): AdapterRegistry {
  if (registryOrAdapters instanceof AdapterRegistry) return registryOrAdapters;
  const adapters = [
    registryOrAdapters.tinyfish,
    registryOrAdapters.exa,
    registryOrAdapters.tavily,
    registryOrAdapters.xsearch,
  ].filter((adapter): adapter is Adapter => Boolean(adapter));
  return new AdapterRegistry(adapters);
}

/** Register the unified public web_search tool across web (TinyFish), semantic (Exa), x (xAI), and tavily lanes. */
export function registerWebSearch(pi: ExtensionAPI, registryOrAdapters: AdapterRegistry | WebSearchAdapters): void {
  const registry = resolveRegistry(registryOrAdapters);
  const topicHistory = createTopicHistory();
  pi.registerTool({
    name: "web_search",
    label: "websift Search",
    description: "Discover public web, semantic (Exa), X/Twitter, or Tavily leads in one explicit dispatch with no hidden retry or provider fallback. Default lane:'web' (TinyFish) with freshness:'all' (no hidden 30-day cutoff). Supports native parallel `queries` (up to 4 concurrent queries with URL dedupe). Use lane:'semantic' for category/domain/neural probes, lane:'x' for first-hand X posts/chronology, and lane:'tavily' for regional/alternative general leads. Example: web_search({ query: 'tokio spawn_blocking', lane: 'web' }) or web_search({ queries: ['query A', 'query B'] }). Read decisive sources with `web_fetch`; use `context7` for library docs, `web_lookup` for skill/package catalogs, and `web_answer` for provisional orientation. Search snippets are leads, not verified claims.",
    parameters,
    outputSchema: SEARCH_OUTPUT_SCHEMA,
    renderShell: "self",
    renderCall: renderWebSearchCall as any,
    renderResult: renderWebSearchResult as any,
    promptSnippet: "Discover web, semantic (Exa), X, or Tavily leads via web_search({query, lane?}) or parallel web_search({queries:[...], lane?}). Prefer context7 for unresolved library APIs and web_lookup for Pi extensions or agent skills.",
    promptGuidelines: ["For unresolved third-party library APIs, prefer context7 with the project's version; if inactive, request it through the available tools control before broad searching. For a new Pi extension or agent-skill capability, check web_lookup for existing ecosystem candidates before designing a custom solution. Choose the lane that matches the evidence gap: web (default, freshness:'all'), semantic (Exa category/domain/neural), x (first-hand X posts with handles/dates), or tavily (regional/alternative general index). For exact specification tables, RFCs, wire/error codes, or CLI/API flags, never rely on search snippets—fetch the verbatim primary source directly with web_fetch({urls, query_terms}). Inspect the applied filters and result quality, then read decisive sources with web_fetch. Zero results do not prove absence: diagnose vocabulary, source constraints, and time bounds before the next call."],
    prepareArguments(args: unknown) { return normalizeWebSearchArgs(args) as Params; },
    async execute(_toolCallId: string, rawParams: Params, signal: AbortSignal | undefined): Promise<{ content: [{ type: "text"; text: string }]; details: ToolDetails; structuredContent: unknown; isError?: boolean }> {
      const config = loadConfig();
      const attempts: Attempt[] = [];
      let query = "";
      let lane: SearchLane = "web";
      let provider: "tinyfish" | "exa" | "xsearch" | "tavily" = "tinyfish";
      try {
        let params: Params;
        try {
          params = normalizeWebSearchArgs(rawParams) as Params;
        } catch (error) {
          throw new ProviderError("invalid_input", error instanceof Error ? error.message : String(error));
        }
        if (params.lane !== undefined) {
          if (!LANES.includes(params.lane)) {
            throw new ProviderError("invalid_input", `lane must be one of: ${LANES.join(", ")}.`);
          }
          lane = params.lane;
        }
        provider = LANE_PROVIDER[lane];
        const batchQueries = Array.isArray(params.queries) && params.queries.length >= 2
          ? params.queries.map(q => String(q ?? "").trim()).filter(Boolean).slice(0, 4)
          : [];
        if (batchQueries.length >= 2) {
          for (const q of batchQueries) {
            if (!q || q.length > 2000) {
              throw new ProviderError("invalid_input", "Each query in queries[] must contain 1–2000 characters.");
            }
          }
          query = batchQueries.join(" | ");
        } else {
          query = params.query?.trim() ?? "";
          if (!query || query.length > 2000) {
            throw new ProviderError("invalid_input", "Query must contain 1–2000 characters — provide query e.g. {query: 'tokio spawn_blocking'}");
          }
        }
        if (params.freshness !== undefined && !FRESHNESS_VALUES.includes(params.freshness)) {
          throw new ProviderError("invalid_input", `freshness must be one of: ${FRESHNESS_VALUES.join(", ")}.`);
        }
        if (!registry.get(provider)) {
          throw new ProviderError("unavailable", `web_search lane "${lane}" requires the ${provider} adapter, which is not configured.`);
        }

        const freshness = params.freshness ?? "all";
        const buildIntentForQuery = (singleQuery: string): SearchIntent => {
          if (lane === "web") {
            const recencyMinutes = FRESHNESS_MINUTES[freshness];
            return {
              operation: "search", query: singleQuery, kind: "general", depth: "standard", strategy: "single",
              provider: "tinyfish", fallbackOnExplicit: false, count: 10,
              tinyfish: { country: params.country, recencyMinutes },
            };
          }
          if (lane === "semantic") {
            validateDates(params.fromDate, params.toDate, "Exa");
            const isEntityCategory = ["company", "people"].includes(params.category ?? "");
            const publishedWithinDays = !params.fromDate && !params.toDate && params.freshness && params.freshness !== "all" && !isEntityCategory
              ? FRESHNESS_DAYS[params.freshness]
              : undefined;
            if (isEntityCategory && (params.fromDate !== undefined || params.toDate !== undefined || Boolean(params.excludeDomains?.length))) {
              throw new ProviderError("invalid_input", "Exa category company/people cannot combine with date bounds or excludeDomains; remove the incompatible filters or choose another category");
            }
            return {
              operation: "search", query: singleQuery, kind: "general", depth: "standard", strategy: "single",
              provider: "exa", fallbackOnExplicit: false, count: params.count ?? 10,
              ...(params.fromDate || params.toDate ? { recency: { from: params.fromDate, to: params.toDate } } : {}),
              ...(params.includeDomains?.length || params.excludeDomains?.length ? { domains: { include: params.includeDomains, exclude: params.excludeDomains } } : {}),
              exa: {
                searchType: params.searchType ?? "auto",
                category: params.category,
                publishedWithinDays,
                includeText: params.includeText,
              },
            };
          }
          if (lane === "x") {
            validateDates(params.fromDate, params.toDate, "X");
            return {
              operation: "search", query: singleQuery, kind: "social", depth: "standard", strategy: "single",
              provider: "xsearch", fallbackOnExplicit: false, count: params.count ?? 10,
              ...(params.fromDate || params.toDate ? { recency: { from: params.fromDate, to: params.toDate } } : {}),
              xsearch: {
                allowedHandles: params.handles,
                excludedHandles: params.excludeHandles,
                parallelToolCalls: params.parallelToolCalls ?? false,
              },
            };
          }
          return {
            operation: "search", query: singleQuery, kind: "general", depth: "standard", strategy: "single",
            provider: "tavily", fallbackOnExplicit: false, count: 10,
            tavily: { searchDepth: "basic", country: params.country },
          };
        };

        if (batchQueries.length >= 2) {
          const intents = batchQueries.map(q => buildIntentForQuery(q));
          const limiter = pLimit(Math.min(4, Math.max(1, config.limits.concurrency)));
          const settled = await Promise.all(intents.map((intentItem, idx) =>
            limiter(async () => {
              try {
                const routedOne = await runWithFallback<SearchResultList>(registry, intentItem, config, {
                  signal, timeoutMs: config.limits.timeoutMs, persist() { },
                });
                return { ok: true as const, query: batchQueries[idx]!, routed: routedOne };
              } catch (err) {
                return { ok: false as const, query: batchQueries[idx]!, error: err };
              }
            }),
          ));
          const okRuns = settled.filter((r): r is Extract<(typeof settled)[number], { ok: true }> => r.ok);
          const failedRuns = settled.filter((r): r is Extract<(typeof settled)[number], { ok: false }> => !r.ok);
          if (okRuns.length === 0) {
            throw failedRuns[0]!.error;
          }
          const allAttempts = okRuns.flatMap(r => r.routed.attempts);
          attempts.push(...allAttempts);
          const mergedList: SearchResultList = [] as SearchResultList;
          const seenUrls = new Set<string>();
          let duplicateCount = 0;
          for (const run of okRuns) {
            for (const item of run.routed.value) {
              const normUrl = String(item.url ?? "").trim().toLowerCase().replace(/\/+$/, "");
              if (normUrl && seenUrls.has(normUrl)) {
                duplicateCount++;
                continue;
              }
              if (normUrl) seenUrls.add(normUrl);
              mergedList.push(item);
            }
          }
          const warnings = [
            ...config.warnings,
            ...failedRuns.map(f => `Query ${JSON.stringify(f.query)} failed: ${f.error instanceof Error ? f.error.message : String(f.error)}`),
          ];
          const details = detailsForSearch(provider, allAttempts, mergedList, warnings);
          details.query = query;
          (details as any).queries = batchQueries;
          if (lane === "web") details.freshness = freshness;
          details.resultCount = mergedList.length;
          const escalation = evaluatePrimarySourceEscalation({
            queries: batchQueries,
            results: mergedList,
            history: topicHistory,
          });
          if (escalation) details.primarySourceEscalation = escalation;
          const batchHeader = `Parallel web_search (${batchQueries.length} queries · ${mergedList.length} unique results${duplicateCount > 0 ? `, ${duplicateCount} duplicate(s) removed` : ""}): ${batchQueries.map(q => JSON.stringify(q)).join(" | ")}`;
          if (!mergedList.length) {
            const text = encodeGcfRecords([], {
              maxChars: config.limits.inlineChars,
              comments: [
                ...(escalation ? escalation.comments : []),
                batchHeader,
                "Search completed: 0 results across all queries.",
              ],
              metadata: { provider, queries: batchQueries, evidenceStatus: "lead", ...(lane === "web" ? { freshness } : { lane }) },
            });
            return { content: [{ type: "text", text }], details, structuredContent: structuredSearchSuccess([]) };
          }
          const bodyText = formatSearch(
            mergedList,
            config.limits.inlineChars,
            lane === "web" ? freshness : undefined,
            escalation ? { extraComments: escalation.comments } : undefined,
          );
          const text = `${batchHeader}\n\n${bodyText}`;
          return { content: [{ type: "text", text }], details, structuredContent: structuredSearchSuccess(mergedList) };
        }

        const intent = buildIntentForQuery(query);
        const routed = await runWithFallback<SearchResultList>(registry, intent, config, {
          signal, timeoutMs: config.limits.timeoutMs, persist() { },
        });
        attempts.push(...routed.attempts);
        const list = routed.value;
        const tinyfishEnv = list.tinyfish ?? list.find((result) => result.tinyfish)?.tinyfish;
        const exaEnv = list.exa ?? list.find((result) => result.exa)?.exa;
        const xsearchEnv = list.xsearch ?? list.find((result) => result.xsearch)?.xsearch;
        const tavilyEnv = list.tavily ?? list.find((result) => result.tavily)?.tavily;
        const warnings = [
          ...config.warnings,
          ...(tinyfishEnv?.warnings ?? []),
          ...(xsearchEnv?.warnings ?? []),
        ];
        const details = detailsForSearch(provider, routed.attempts, list, warnings);
        details.query = query;
        if (lane === "web") details.freshness = freshness;
        details.resultCount = list.length;
        if (tinyfishEnv) details.tinyfish = tinyfishEnv;
        if (exaEnv) {
          if (exaEnv.reportedCostUsd !== undefined) details.reportedCostUsd = exaEnv.reportedCostUsd;
          if (exaEnv.adjudication) details.exaAdjudication = exaEnv.adjudication;
        }
        if (xsearchEnv) details.xsearch = xsearchEnv;
        if (tavilyEnv) {
          details.tavily = tavilyEnv;
          if (tavilyEnv.usageCredits !== undefined) details.reportedUsageCredits = tavilyEnv.usageCredits;
        }

        const escalation = evaluatePrimarySourceEscalation({
          queries: [query],
          results: list,
          history: topicHistory,
        });
        if (escalation) details.primarySourceEscalation = escalation;

        if (!list.length) {
          const action = lane === "x"
            ? "Widen the event window or handle scope once; never repeat unchanged and never infer post existence from this zero."
            : "Check whether vocabulary, source constraints, or the applied time filter hid relevant sources. Change the dimension most likely responsible, or read a known primary URL. Zero results do not establish absence.";
          details.recovery = { retryable: true, action };
          const comments = [
            ...(escalation ? escalation.comments : []),
            lane === "x" ? "Search completed: 0 cited X posts." : "Search completed: 0 results.",
            ...(lane === "x" && xsearchEnv?.synthesis ? [`Provider synthesis: ${xsearchEnv.synthesis.slice(0, 800)}${xsearchEnv.synthesis.length > 800 ? "…" : ""}`] : []),
            `Next: ${action}`,
          ];
          const text = encodeGcfRecords([], {
            maxChars: config.limits.inlineChars,
            comments,
            metadata: {
              provider, query, evidenceStatus: "lead",
              ...(lane === "web" ? { freshness } : { lane }),
              ...(tinyfishEnv ? { tinyfish: tinyfishEnv } : {}),
            },
          });
          return { content: [{ type: "text", text }], details, structuredContent: structuredSearchSuccess([]) };
        }

        let text = formatSearch(
          list,
          config.limits.inlineChars,
          lane === "web" ? freshness : undefined,
          escalation ? { extraComments: escalation.comments } : undefined,
        );
        if (exaEnv?.adjudication && (exaEnv.adjudication.rejected.length > 0 || exaEnv.adjudication.unverifiableCount > 0)) {
          const verdict = exaEnv.adjudication;
          const rejected = verdict.rejected.map((entry) => `${entry.reason} (${entry.count})`).join("; ");
          text += `\n\nExa local adjudication: ${verdict.providerCount} returned, ${verdict.qualifyingCount} qualifying, ${verdict.unverifiableCount} unverifiable${rejected ? `; rejected: ${rejected}` : ""}.`;
        }
        return { content: [{ type: "text", text }], details, structuredContent: structuredSearchSuccess(list) };
      } catch (error) {
        const failure = error instanceof ProviderError ? error : new ProviderError("network", error instanceof Error ? error.message : `${provider} search failed`);
        const failureAttempts = (error as { attempts?: Attempt[] }).attempts ?? attempts;
        const recovery = recoveryAdvice(failure, provider, config, "search");
        const receipt = query ? `\nQuery: ${JSON.stringify(query)}` : "";
        return {
          isError: true,
          content: [{ type: "text", text: `web_search failed: ${failure.failureClass}. ${failure.message}${receipt}\nFix: ${recovery.action}` }],
          details: { provider, attempts: failureAttempts, sources: [], fallbackOccurred: false, cached: false, warnings: config.warnings, failureClass: failure.failureClass, recovery, ...(query ? { query } : {}) },
          structuredContent: structuredSearchError(`${failure.failureClass}: ${failure.message}`),
        };
      }
    },
  } as any);
}
