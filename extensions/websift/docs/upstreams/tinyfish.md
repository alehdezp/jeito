---
title: "TinyFish Search API contract and websift mapping"
description: "Official TinyFish Search request, credential, result and failure semantics used by the TinyFish-only web_search tool."
tags: [websift, tinyfish, search, provenance, credentials]
status: active
owns: "TinyFish Search adapter provenance and public mapping"
audience: contributor
code: [src/adapters/tinyfish.ts::createTinyFishAdapter, src/tools/web-search.ts::registerWebSearch]
related: [docs/upstreams/README.md, docs/adr/0001-product-and-evidence/0003-core-search-and-provider-specialists.md]
created: 2026-10-14
updated: "2026-10-14 20Z"
---

# TinyFish Search API contract and websift mapping

## Official source and selected scope

Reviewed the official [Search overview](https://docs.tinyfish.ai/search-api/index.md), [Search reference](https://docs.tinyfish.ai/search-api/reference.md), [Search endpoint reference](https://docs.tinyfish.ai/api-reference/search-the-web.md), and [live OpenAPI](https://agent.tinyfish.ai/v1/openapi/search) on 2026-10-14. The contract is direct HTTP; no SDK or upstream source was copied.

The owner selected TinyFish exclusively for `web_search`, not a cross-provider quality winner. `src/adapters/tinyfish.ts::createTinyFishAdapter` makes one `GET https://api.search.tinyfish.ai` request with `X-API-Key`, using `TINYFISH_API_KEY` or the existing configured credential precedence in `src/config.ts::resolveCredential`. Redirects are refused so authentication cannot travel to another endpoint.

Only the dedicated web Search API is used. Browser agents, Research, news/academic/other verticals, reranking, pagination beyond page zero, and bundled `fetch=true` retrieval are not public `web_search` behavior. Serper remains an internal adapter but is neither the public tool's route nor its fallback.

## Query, freshness and country mapping

`web_search` retains only `query`, optional `freshness`, and optional `country`; it returns at most ten unfetched HTTP(S) leads.

- Query: trimmed, 1–2000 characters. The provider documents `site:` and `-site:`; Google-specific operators are not promised equivalent behavior.
- Freshness: `hour=60`, `day=1440`, `week=10080`, `month=43200` (default, 30 days), `year=525600` (365 days) in `recency_minutes`; `all` omits the filter. Retrieval recency is not proof of source publication time.
- Country: a two-letter code normalized to uppercase `location`. TinyFish auto-selects a paired result language from location; omitted locale defaults to US/en. This differs from Serper's ranking-only `gl` semantics. Location is not evidence of source origin.
- Request always selects `domain_type=web` and `page=0`. No provider/count/depth parameter or hidden billable retry exists.

Native result rows are retained in `SearchResult.tinyfishResult`; the top-level response and effective request are retained in `TinyFishEnvelope` and `details.tinyfish`. Successful nonempty output uses GCF. Empty results are successful scoped outcomes with recovery guidance, not absence proof. Malformed JSON/envelopes or a nonempty response containing no valid leads are failures rather than silent empty searches.

## Quota, cancellation and secrets

Official pricing states 12,000 free Search requests daily, reset at 00:00 UTC; usage beyond that requires wallet credits. `402` is quota/credits exhaustion, `403` is upstream policy, `429` is rate limiting (preserving `Retry-After`), and `401` is authentication. The adapter never tops up or retries automatically. Provider failure bodies are not surfaced.

Caller cancellation and a bounded timeout cover request/body acquisition. Resolved credentials are redacted from successful JSON echoes, mapped error messages and recovery advice. Missing credentials and invalid input fail before a network request.

## Proof and limits

`tests/web-search.test.mjs` owns the closed public schema, exact request mapping, ten-lead evidence boundary, empty results, and no-retry/no-Serper promise. `tests/adapters/tinyfish.test.mjs` owns malformed responses, failure classes and cancellation; `tests/no-secret.test.mjs` owns credential exclusion. Setup uses one explicit direct liveness request in `src/provider-control.ts::runLivenessProbe`; startup performs no network request.

A fresh process executed the registered `web_search` with the existing credential on 2026-10-14: one TinyFish GET, ten leads including the canonical TinyFish docs, no bundled fetch, no other provider, no credential in output. This proves the configured credential and exposed Search contract work, not comparative search quality or activation inside an already-running Pi process. Reload/restart Pi to pick up changed extension source.
