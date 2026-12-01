// Dedicated Search API only: never request bundled fetches or dispatch a browser agent.
// The one-request boundary and native contract are documented in docs/upstreams/tinyfish.md.
import { classifyHttpFailure, mapFetchFailure, ProviderError, redactCredential } from "../failures.ts";
import type { Adapter, OpContext, SearchIntent, SearchResultList, TinyFishEnvelope } from "../types.ts";

const SEARCH_URL = "https://api.search.tinyfish.ai";

export function createTinyFishAdapter(fetchImpl: typeof fetch = fetch): Adapter {
  return {
    capability: {
      id: "tinyfish", operations: ["search"], credentials: ["TINYFISH_API_KEY"],
      strengths: ["general"], returns: ["leads"], timeoutMs: 20_000, concurrency: 3,
      fallbackEligible: false, provenance: "docs/upstreams/tinyfish.md",
    },
    async search(intent: SearchIntent, ctx: OpContext): Promise<SearchResultList> {
      const query = intent.query.trim();
      if (!query || query.length > 2000) throw new ProviderError("invalid_input", "TinyFish query must contain 1–2000 characters");
      const warnings: string[] = [];
      const country = intent.tinyfish?.country;
      const location = country === undefined ? undefined : country.trim().toUpperCase();
      if (location !== undefined && !/^[A-Z]{2}$/.test(location)) throw new ProviderError("invalid_input", "TinyFish country must be a two-letter code such as us, gb, or in");
      if (location !== undefined && location !== country) warnings.push(`TinyFish country normalized ${JSON.stringify(country)} -> ${JSON.stringify(location)}`);
      const recencyMinutes = intent.tinyfish?.recencyMinutes;
      if (recencyMinutes !== undefined && (!Number.isInteger(recencyMinutes) || recencyMinutes < 1 || recencyMinutes > 5_256_000)) throw new ProviderError("invalid_input", "TinyFish freshness window must be an integer from 1 to 5256000 minutes");
      if (ctx.signal?.aborted) throw new ProviderError("aborted", "TinyFish search aborted");
      if (!ctx.credential) throw new ProviderError("missing_credential", "TINYFISH_API_KEY is not set");

      const url = new URL(SEARCH_URL);
      url.searchParams.set("query", query);
      url.searchParams.set("domain_type", "web");
      url.searchParams.set("page", "0");
      if (location) url.searchParams.set("location", location);
      if (recencyMinutes !== undefined) url.searchParams.set("recency_minutes", String(recencyMinutes));
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1, ctx.timeoutMs));
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
      let data: Record<string, unknown>;
      try {
        const response = await fetchImpl(url.href, { method: "GET", headers: { "X-API-Key": ctx.credential }, signal, redirect: "error" });
        if (response.status === 402) throw new ProviderError("quota", "TinyFish daily free Search allowance or wallet credits exhausted", undefined, "Wait for the TinyFish daily allowance reset at 00:00 UTC; no retry or other provider was called.");
        if (response.status === 403) throw new ProviderError("policy", "TinyFish upstream service forbids this search");
        if (!response.ok) throw classifyHttpFailure(response.status, response.headers.get("retry-after"));
        const raw = await response.text();
        try {
          const parsed: unknown = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as Record<string, unknown>).results)) throw new Error("shape");
          // Canonicalize first so Unicode-escaped provider echoes cannot bypass credential redaction.
          const safeRaw = JSON.stringify(parsed).split(JSON.stringify(ctx.credential).slice(1, -1)).join("[redacted]");
          data = JSON.parse(safeRaw) as Record<string, unknown>;
        } catch {
          throw new ProviderError("unavailable", "TinyFish response must be a JSON object with a results array");
        }
      } catch (error) {
        const failure = ctx.signal?.aborted ? new ProviderError("aborted", "TinyFish search aborted") : timedOut ? new ProviderError("timeout", "TinyFish search timed out") : mapFetchFailure(error, ctx.signal);
        throw redactCredential(failure, ctx.credential);
      } finally {
        clearTimeout(timer);
      }

      const rows = data.results as unknown[];
      const output: SearchResultList = [];
      const limit = Math.max(1, Math.min(10, Number.isFinite(intent.count) ? Math.floor(intent.count) : 10));
      let malformed = 0;
      for (const value of rows) {
        if (!value || typeof value !== "object" || Array.isArray(value)) { malformed += 1; continue; }
        const row = value as Record<string, unknown>;
        let leadUrl: URL;
        try { leadUrl = new URL(typeof row.url === "string" ? row.url : ""); } catch { malformed += 1; continue; }
        if (!/^https?:$/.test(leadUrl.protocol)) { malformed += 1; continue; }
        output.push({
          title: typeof row.title === "string" ? row.title : row.url as string,
          url: row.url as string, snippet: typeof row.snippet === "string" ? row.snippet : "",
          ...(typeof row.date === "string" ? { publishedAt: row.date } : {}),
          sourceType: "web", tinyfishResult: row,
        });
        if (output.length === limit) break;
      }
      if (rows.length && !output.length) throw new ProviderError("unavailable", "TinyFish returned results but no valid HTTP(S) leads");
      if (malformed) warnings.push(`TinyFish skipped ${malformed} malformed lead(s)`);
      const { results: _rows, ...native } = data;
      const envelope: TinyFishEnvelope = {
        effective: { query, limit, page: 0, domainType: "web", ...(location ? { location } : {}), ...(recencyMinutes !== undefined ? { recencyMinutes } : {}) },
        native, warnings,
      };
      if (output[0]) output[0].tinyfish = envelope;
      else output.tinyfish = envelope;
      return output;
    },
  };
}
