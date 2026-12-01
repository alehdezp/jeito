// Unified web_search lanes: web (TinyFish, default freshness:"all"), semantic/exa, x/social/twitter, tavily,
// backward-compatible adapter bags, and eval-footnote cleanup in specialist tool descriptions.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Check } from "typebox/value";
import { AdapterRegistry } from "../src/registry.ts";
import { registerWebSearch } from "../src/tools/web-search.ts";
import { registerWebSearchSpecialists } from "../src/tools/web-search-specialists.ts";
import { registerWebAnswerSpecialists } from "../src/tools/web-answer-specialists.ts";
import { normalizeWebSearchArgs } from "../src/core/intent-normalizer.ts";

async function isolated(fn) {
  const saved = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "jeito-web-search-lanes-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

function fakeAdapter(id, handler, extra = {}) {
  return {
    capability: {
      id,
      operations: ["search"],
      credentials: [],
      strengths: id === "xsearch" ? ["social"] : ["general"],
      returns: ["leads"],
      filters: id === "xsearch" ? ["recency"] : ["recency", "domains"],
      timeoutMs: 1000,
      concurrency: 1,
      fallbackEligible: false,
      provenance: "test",
      ...extra,
    },
    async search(intent) {
      return handler(intent);
    },
  };
}

test("web_search dispatches all four lanes with normalizer aliases and freshness:'all' default", () => isolated(async () => {
  const seen = {};
  let tool;
  registerWebSearch({ registerTool(t) { tool = t; } }, {
    tinyfish: fakeAdapter("tinyfish", (intent) => {
      seen.tinyfish = intent;
      return [{ title: "Web result", url: "https://example.com/web", snippet: "web lead" }];
    }),
    exa: fakeAdapter("exa", (intent) => {
      seen.exa = intent;
      return [{ title: "Semantic paper", url: "https://arxiv.org/abs/2601.00001", snippet: "exa lead", exa: { reportedCostUsd: 0.004 } }];
    }),
    xsearch: fakeAdapter("xsearch", (intent) => {
      seen.xsearch = intent;
      return [{ title: "X post", url: "https://x.com/builder/status/1", snippet: "launch post", sourceType: "social", xsearch: { model: "grok", usage: { totalTokens: 80, xSearchCalls: 1 } } }];
    }),
    tavily: fakeAdapter("tavily", (intent) => {
      seen.tavily = intent;
      return [{ title: "Regional guide", url: "https://example.in/guide", snippet: "tavily lead", tavily: { usageCredits: 1 } }];
    }),
  });

  // 1. Default web lane uses freshness: "all" (recencyMinutes undefined)
  const webRes = await tool.execute("web", { query: "canonical architecture guide" });
  assert.equal(webRes.isError, undefined, webRes.content[0].text);
  assert.equal(webRes.details.provider, "tinyfish");
  assert.equal(webRes.details.freshness, "all");
  assert.equal(seen.tinyfish.tinyfish.recencyMinutes, undefined);

  // 2. Semantic lane + alias "exa" + date/domain/category/searchType/includeText/count
  const normExa = normalizeWebSearchArgs({
    q: "vector quantization",
    lane: "exa",
    category: "publication",
    searchType: "hybrid",
    includeDomains: ["arxiv.org"],
    excludeDomains: ["medium.com"],
    startPublishedDate: "2026-01-01",
    endPublishedDate: "2026-06-01",
    includeText: "binary quantization",
    count: 5,
  });
  assert.equal(Check(tool.parameters, normExa), true);
  assert.equal(normExa.lane, "semantic");
  const semRes = await tool.execute("sem", normExa);
  assert.equal(semRes.isError, undefined, semRes.content[0].text);
  assert.equal(semRes.details.provider, "exa");
  assert.equal(semRes.details.reportedCostUsd, 0.004);
  assert.equal(seen.exa.provider, "exa");
  assert.equal(seen.exa.count, 5);
  assert.equal(seen.exa.exa.category, "publication");
  assert.equal(seen.exa.exa.searchType, "hybrid");
  assert.equal(seen.exa.exa.includeText, "binary quantization");
  assert.deepEqual(seen.exa.domains, { include: ["arxiv.org"], exclude: ["medium.com"] });
  assert.deepEqual(seen.exa.recency, { from: "2026-01-01", to: "2026-06-01" });

  // 3. X lane + aliases "social" / "twitter" + allowedHandles/excludedHandles + default parallelToolCalls: false
  const normX = normalizeWebSearchArgs({
    query: "release announcement",
    lane: "twitter",
    allowedHandles: ["builder"],
    excludedHandles: ["spam"],
    fromDate: "2026-07-01",
    toDate: "2026-07-15",
    count: 4,
  });
  assert.equal(Check(tool.parameters, normX), true);
  assert.equal(normX.lane, "x");
  assert.equal(normalizeWebSearchArgs({ query: "q", lane: "social" }).lane, "x");
  const xRes = await tool.execute("x", normX);
  assert.equal(xRes.isError, undefined, xRes.content[0].text);
  assert.equal(xRes.details.provider, "xsearch");
  assert.equal(seen.xsearch.kind, "social");
  assert.equal(seen.xsearch.count, 4);
  assert.deepEqual(seen.xsearch.xsearch, {
    allowedHandles: ["builder"],
    excludedHandles: ["spam"],
    parallelToolCalls: false,
  });
  assert.deepEqual(seen.xsearch.recency, { from: "2026-07-01", to: "2026-07-15" });

  // 4. Tavily lane with country
  const tavRes = await tool.execute("tav", { query: "regional safety standard", lane: "tavily", country: "india" });
  assert.equal(tavRes.isError, undefined, tavRes.content[0].text);
  assert.equal(tavRes.details.provider, "tavily");
  assert.equal(tavRes.details.reportedUsageCredits, 1);
  assert.deepEqual(seen.tavily.tavily, { searchDepth: "basic", country: "india" });
}));

test("registerWebSearch(pi, { tinyfish }) stays backward compatible and fails cleanly on unconfigured lanes", () => isolated(async () => {
  let tool;
  registerWebSearch({ registerTool(t) { tool = t; } }, {
    tinyfish: fakeAdapter("tinyfish", () => [{ title: "Only TinyFish", url: "https://example.com", snippet: "ok" }]),
  });

  const ok = await tool.execute("ok", { query: "test" });
  assert.equal(ok.isError, undefined);
  assert.equal(ok.details.provider, "tinyfish");

  for (const lane of ["semantic", "x", "tavily"]) {
    const missing = await tool.execute(`missing-${lane}`, { query: "test", lane });
    assert.equal(missing.isError, true);
    assert.equal(missing.details.failureClass, "unavailable");
    assert.match(missing.content[0].text, /not configured/i);
  }
}));

test("specialist tool descriptions contain no internal eval footnotes", () => {
  const tools = [];
  const pi = { registerTool(t) { tools.push(t); } };
  const registry = new AdapterRegistry([]);
  registerWebSearchSpecialists(pi, registry);
  registerWebAnswerSpecialists(pi, registry);
  assert.equal(tools.length, 5);
  for (const tool of tools) {
    const serialized = JSON.stringify({ description: tool.description, parameters: tool.parameters, promptSnippet: tool.promptSnippet, promptGuidelines: tool.promptGuidelines });
    assert.doesNotMatch(serialized, /LU09|LU17|Sessa 2604\.18580|Toka 2606\.01974|14,586 tokens/, `${tool.name} must not leak internal eval footnotes`);
  }
});
