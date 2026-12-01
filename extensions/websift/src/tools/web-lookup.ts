// M3 (2026-08-23): web_lookup narrowed to catalog discovery (SkillsMP + pi-packages).
// Official version-pinned library documentation moved to the dedicated `context7` tool.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { renderWebLookupCall, renderWebLookupResult } from "../ui/tui-render.ts";
import { loadConfig } from "../config.ts";
import { ProviderError, recoveryAdvice } from "../failures.ts";
import { AdapterRegistry } from "../registry.ts";
import { runWithFallback } from "../routing.ts";
import type { Attempt, LookupIntent, LookupResult, LookupResultList, SkillsMpRateLimits, Source, ToolDetails } from "../types.ts";
import { cacheRoot } from "../fetch-cache.ts";
import { encodeGcfRecords } from "../gcf.ts";
import { LOOKUP_OUTPUT_SCHEMA, structuredLookupError, structuredLookupSuccess } from "../structured-output.ts";
import { normalizeWebLookupArgs } from "../core/intent-normalizer.ts";

const parameters = Type.Object({
  source: Type.Optional(Type.Union(
    [Type.Literal("skillsmp"), Type.Literal("pi-packages")],
    { description: "Required catalog choice: skillsmp for reusable agent skills; pi-packages for Pi extensions published on npm. Missing or unknown source is rejected before any provider call." },
  )),
  query: Type.Optional(Type.String({ minLength: 1, description: "Required catalog search terms for the missing capability or mechanism. If results miss, diagnose terminology and applied filters; change the dimension likely responsible." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, description: "Results per page — skillsmp ≤100 (default 20) · pi-packages ≤20 (default 5). Tune up for surveys, down for targeted picks." })),
  page: Type.Optional(Type.Integer({ minimum: 1, description: "1-based page, default 1. Keep query and limit stable when continuing; pi-packages maps it to the npm offset (page - 1) × limit." })),
  sortBy: Type.Optional(Type.Union([Type.Literal("stars"), Type.Literal("recent")], { description: "skillsmp: stars for recorded popularity or recent for update ordering. Neither establishes maintenance quality, active use, or safety." })),
  category: Type.Optional(Type.String({ description: "skillsmp category slug (data-ai, devops) — narrows the firehose to your domain." })),
  occupation: Type.Optional(Type.String({ description: "skillsmp SOC occupation slug (software-developers)." })),
  language: Type.Optional(Type.String({ description: "skillsmp content-language ISO code (en, zh, ja; mul mixed, und undetermined)." })),
}, { description: "Discover reusable agent skills (source: skillsmp) or npm packages tagged pi-package (source: pi-packages). Required source/query are checked before dispatch. For versioned library documentation use context7.", additionalProperties: false });

/** Normalize once before request construction; never infer a missing catalog. */
function normalizeLookup(raw: Record<string, unknown>): { intent: LookupIntent; warnings: string[] } {
  const source = raw.source;
  if (source !== "skillsmp" && source !== "pi-packages") {
    throw new ProviderError("invalid_input", 'Choose source: "skillsmp" or "pi-packages".');
  }
  if (typeof raw.query !== "string" || !raw.query.trim()) {
    throw new ProviderError("invalid_input", "query must be a nonblank catalog search string.");
  }
  const warnings: string[] = [];
  const integer = (name: "page" | "limit", fallback: number, maximum: number): number => {
    const value = raw[name];
    if (value === undefined) return fallback;
    const converted = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
    if (typeof converted !== "number" || !Number.isSafeInteger(converted) || converted < 1 || converted > maximum) {
      throw new ProviderError("invalid_input", `${name} must be an integer between 1 and ${maximum} for ${source}.`);
    }
    if (typeof value === "string") warnings.push(`${name}: numeric string normalized to ${converted}`);
    return converted;
  };
  const limit = integer("limit", source === "skillsmp" ? 20 : 5, source === "skillsmp" ? 100 : 20);
  const page = integer("page", 1, Number.MAX_SAFE_INTEGER);
  if (source === "pi-packages" && !Number.isSafeInteger((page - 1) * limit)) {
    throw new ProviderError("invalid_input", "page and limit produce an unsafe pagination offset.");
  }
  const intent: LookupIntent = { operation: "lookup", source, provider: source, query: raw.query.trim(), page, limit };
  const owned = new Set(source === "skillsmp"
    ? ["source", "query", "limit", "page", "sortBy", "category", "occupation", "language"]
    : ["source", "query", "limit", "page"]);
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined && !owned.has(key)) warnings.push(`${key} is not used by ${source} — ignored`);
  }
  if (source === "skillsmp") {
    if (raw.sortBy !== undefined && raw.sortBy !== "stars" && raw.sortBy !== "recent") {
      throw new ProviderError("invalid_input", "sortBy must be stars or recent.");
    }
    intent.sortBy = raw.sortBy ?? "stars";
    for (const key of ["category", "occupation", "language"] as const) {
      const value = raw[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || !value.trim()) {
        throw new ProviderError("invalid_input", `${key} must be a nonblank string when supplied.`);
      }
      intent[key] = value.trim();
    }
  }
  return { intent, warnings };
}

function formatCatalogLeads(results: LookupResult[], inlineChars: number, intent: LookupIntent, notes: string[]): string {
  const withRecency = results.map((result) => {
    const updated = result.metadata?.updatedAt;
    if (typeof updated !== "string" || !result.description) return result;
    return { ...result, description: `${result.description} · updated ${updated}` };
  });
  results = withRecency;
  return encodeGcfRecords(results, {
    maxChars: inlineChars,
    comments: ["Catalog records are discovery leads; inspect the linked source before relying on quality, safety, or maintenance claims.", "Next: web_fetch the top URL for README/license/maintenance before install.", ...notes],
    metadata: { evidenceStatus: "catalog", source: intent.source, page: intent.page, limit: intent.limit },
  });
}

export function registerWebLookup(pi: ExtensionAPI, registry: AdapterRegistry): void {
  pi.registerTool({
    name: "web_lookup",
    label: "websift Lookup",
    description: "Find an existing Pi extension or reusable agent skill before building a new harness capability. Use `source: skillsmp` when hunting a reusable skill (agent skill, `category`/`occupation`/`language` narrows it); use `source: pi-packages` for npm packages tagged pi-package; it is not general npm dependency search. For official version-pinned library docs use `context7`, not this tool. Pro: `web_lookup({source:'pi-packages', query:'session history'})` → lead records, then `web_fetch` the top URL to vet README/license before install.",
    parameters,
    outputSchema: LOOKUP_OUTPUT_SCHEMA,
    renderShell: "self",
    renderCall: renderWebLookupCall as any,
    renderResult: renderWebLookupResult as any,
    promptSnippet: "Before building a new Pi extension or agent skill, use web_lookup to discover existing ecosystem candidates; inspect source for fit. It is not general npm search.",
    promptGuidelines: ["Before designing a new Pi extension or agent skill, check whether this ecosystem already supplies the required capability. Skip discovery when an existing known source already resolves the question. Choose mechanism terms and filters relevant to the question, then inspect linked source for exact fit, license, scripts, and maintenance. Catalog metadata is not implementation or safety evidence; stars and update order do not establish quality. A zero only bounds the selected catalog/query: diagnose vocabulary and filters before another call, without silently relaxing hard constraints. Use context7 for library docs and web_search for general discovery."],
    prepareArguments(args: unknown) { return normalizeWebLookupArgs(args) as Record<string, unknown>; },
    async execute(_toolCallId: string, rawParams: Record<string, unknown>, signal: AbortSignal | undefined): Promise<{ content: [{ type: "text"; text: string }]; details: ToolDetails; structuredContent: unknown; isError?: boolean }> {
      const config = loadConfig();
      let provider = "none";
      let warnings = [...config.warnings];
      try {
        let prepared: Record<string, unknown>;
        try {
          prepared = normalizeWebLookupArgs(rawParams) as Record<string, unknown>;
        } catch (error) {
          throw new ProviderError("invalid_input", error instanceof Error ? error.message : String(error));
        }
        const normalized = normalizeLookup(prepared);
        const intent = normalized.intent;
        warnings.push(...normalized.warnings);
        const routed = await runWithFallback<LookupResult[]>(registry, intent, config, {
          signal, timeoutMs: config.limits.timeoutMs, persist() {}, root: cacheRoot(process.cwd()),
        });
        const skillsmp = (routed.value as LookupResultList).skillsmp ?? routed.value[0]?.metadata?.skillsmp as { effective?: Record<string, unknown>; rateLimits?: SkillsMpRateLimits } | undefined;
        const lookupControls = skillsmp?.effective ?? {
          query: intent.query, page: intent.page, limit: intent.limit,
          ...(intent.source === "pi-packages" ? { offset: (intent.page - 1) * intent.limit! } : {}),
        };
        const sources: Source[] = routed.value.map((result) => ({
          url: result.url ?? `${intent.source}:${result.title}`, title: result.title,
          passage: result.description ?? result.content?.slice(0, 500),
          fetched: false, evidenceStatus: "catalog", provider: routed.provider,
        }));
        const details: ToolDetails = {
          provider: routed.provider, attempts: routed.attempts, sources,
          fallbackOccurred: false, cached: false, warnings, query: intent.query,
          resultCount: routed.value.length, records: [...routed.value], evidenceStatus: "catalog",
          lookupControls, ...(skillsmp?.rateLimits ? { rateLimits: skillsmp.rateLimits } : {}),
        };
        if (!routed.value.length) {
          const action = "No records on this catalog page. Check the query, filters, and page before another call; an empty later page does not mean the catalog has no matches.";
          details.recovery = { retryable: true, action };
          return { content: [{ type: "text", text: `Lookup completed: 0 records.\nSource: ${intent.source}\nQuery: ${JSON.stringify(intent.query)}\nPage: ${intent.page}; limit: ${intent.limit}${normalized.warnings.length ? `\nNotes: ${normalized.warnings.join("; ")}` : ""}\nNext: ${action}` }], details, structuredContent: structuredLookupSuccess(intent.source, intent.page ?? 1, []) };
        }
        return { content: [{ type: "text", text: formatCatalogLeads(routed.value, config.limits.inlineChars, intent, normalized.warnings) }], details, structuredContent: structuredLookupSuccess(intent.source, intent.page ?? 1, routed.value) };
      } catch (error) {
        const failure = error instanceof ProviderError ? error : new ProviderError("network", error instanceof Error ? error.message : "Lookup failed");
        const recovery = recoveryAdvice(failure, provider, config);
        const attempts = (error as { attempts?: Attempt[] }).attempts ?? [];
        return {
          isError: true,
          content: [{ type: "text", text: `web_lookup failed: ${failure.failureClass}. ${failure.message}\nFix: ${recovery.action}` }],
          details: { provider, attempts, sources: [], fallbackOccurred: false, cached: false, warnings, failureClass: failure.failureClass, recovery },
          structuredContent: structuredLookupError(provider, `${failure.failureClass}: ${failure.message}`),
        };
      }
    },
  } as any);
}
