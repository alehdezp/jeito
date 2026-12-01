// Protect the public promise: one TinyFish request, never Serper/fallback, useful lead-only receipts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeGeneric } from "@blackwell-systems/gcf";
import { Check } from "typebox/value";
import { createTinyFishAdapter } from "../src/adapters/tinyfish.ts";
import { ProviderError } from "../src/failures.ts";
import { AdapterRegistry } from "../src/registry.ts";
import { registerWebSearch } from "../src/tools/web-search.ts";

function setup(fetchImpl) {
  let tool;
  let siblingCalls = 0;
  const registry = new AdapterRegistry([
    createTinyFishAdapter(fetchImpl),
    ...["serper", "exa"].map((id) => ({
      capability: { id, operations: ["search"], credentials: [], strengths: ["general"], returns: ["leads"], timeoutMs: 1000, concurrency: 1, fallbackEligible: true, provenance: "test" },
      async search() { siblingCalls += 1; throw new Error("wrong provider"); },
    })),
  ]);
  registerWebSearch({ registerTool(value) { tool = value; } }, registry);
  return { tool, siblingCalls: () => siblingCalls };
}

async function isolated(fn) {
  const saved = Object.fromEntries(["PI_CODING_AGENT_DIR", "TINYFISH_API_KEY"].map((name) => [name, process.env[name]]));
  const dir = mkdtempSync(join(tmpdir(), "tinyfish-search-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.TINYFISH_API_KEY = "test-search-credential";
  try { await fn(); } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    rmSync(dir, { recursive: true, force: true });
  }
}

const payload = { query: "q", results: Array.from({ length: 12 }, (_, i) => ({ title: `lead ${i}`, url: `https://example.com/${i}`, snippet: "candidate", position: i + 1, site_name: "example.com" })), total_results: 12, page: 0 };

test("web_search sends one TinyFish GET with native country/freshness and returns at most ten unfetched leads", () => isolated(async () => {
  const requests = [];
  const { tool, siblingCalls } = setup(async (url, init) => { requests.push({ url: new URL(url), init }); return Response.json(payload); });
  assert.ok(Object.keys(tool.parameters.properties).includes("query"));
  assert.ok(Object.keys(tool.parameters.properties).includes("lane"));
  assert.ok(Object.keys(tool.parameters.properties).includes("freshness"));
  assert.ok(Object.keys(tool.parameters.properties).includes("country"));
  assert.equal(tool.parameters.additionalProperties, false);
  assert.equal(Check(tool.parameters, { query: "q", provider: "serper" }), false);
  assert.equal(Check(tool.parameters, { query: "q", freshness: "week", country: "us" }), true);
  const result = await tool.execute("test", { query: "  q  ", country: "gb" });
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.origin, "https://api.search.tinyfish.ai");
  assert.equal(requests[0].init.method, "GET");
  assert.equal(requests[0].init.headers["X-API-Key"], "test-search-credential");
  assert.equal(requests[0].init.redirect, "error");
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), { query: "q", domain_type: "web", page: "0", location: "GB" });
  assert.equal(result.details.provider, "tinyfish");
  assert.equal(result.details.attempts.length, 1);
  assert.equal(result.details.fallbackOccurred, false);
  assert.equal(result.details.freshness, "all");
  assert.equal(result.details.resultCount, 10);
  assert.ok(result.details.sources.every((source) => source.provider === "tinyfish" && source.evidenceStatus === "lead" && !source.fetched));
  assert.equal(result.details.tinyfish.native.total_results, 12);
  assert.equal(result.details.results[0].tinyfishResult.site_name, "example.com");
  const decoded = decodeGeneric(result.content[0].text);
  assert.equal(decoded.evidenceStatus, "lead");
  assert.equal(decoded.records[0].tinyfish.effective.location, "GB");
  assert.equal(decoded.records[0].tinyfishResult.site_name, "example.com");
  assert.equal(decoded.freshness, "all");
  assert.equal(siblingCalls(), 0);
}));

test("every public freshness maps to minutes; all omits the time constraint and locale stays absent", () => isolated(async () => {
  const observed = [];
  const { tool } = setup(async (url) => { observed.push(new URL(url)); return Response.json({ query: "q", results: [], total_results: 0, page: 0 }); });
  for (const [freshness, minutes] of Object.entries({ hour: "60", day: "1440", week: "10080", month: "43200", year: "525600", all: null })) {
    const result = await tool.execute("test", { query: "q", freshness });
    assert.ok(!result.isError);
    assert.equal(observed.at(-1).searchParams.get("recency_minutes"), minutes);
    assert.equal(observed.at(-1).searchParams.has("location"), false);
    assert.equal(result.details.tinyfish.native.total_results, 0);
    const decoded = decodeGeneric(result.content[0].text);
    assert.equal(decoded.records.length, 0);
    assert.equal(decoded.freshness, freshness);
    assert.equal(decoded.tinyfish.native.total_results, 0);
    assert.match(result.content[0].text, /0 results/);
    assert.equal(result.details.recovery.retryable, true);
  }
}));

test("quota, rate-limit, network and malformed responses never retry TinyFish or invoke Serper/siblings", () => isolated(async () => {
  for (const response of [() => new Response("quota", { status: 402 }), () => new Response("limited", { status: 429 }), () => { throw new ProviderError("network", "offline"); }, () => Response.json({ results: "bad" })]) {
    let calls = 0;
    const { tool, siblingCalls } = setup(async () => { calls += 1; return response(); });
    const result = await tool.execute("test", { query: "q" });
    assert.equal(result.isError, true);
    assert.equal(result.details.provider, "tinyfish");
    assert.equal(result.details.attempts.length, 1);
    assert.equal(result.details.fallbackOccurred, false);
    assert.equal(calls, 1);
    assert.equal(siblingCalls(), 0);
  }
}));

test("blank/oversized query, inherited freshness keys, malformed country and missing credentials fail without a request", () => isolated(async () => {
  let calls = 0;
  const { tool, siblingCalls } = setup(async () => { calls += 1; throw new Error("must not dispatch"); });
  for (const params of [{}, { query: "  " }, { query: "q".repeat(2001) }, { query: "q", freshness: "toString" }, { query: "q", country: "Spain" }]) {
    const result = await tool.execute("test", params);
    assert.equal(result.isError, true);
    assert.equal(result.details.failureClass, "invalid_input");
  }
  delete process.env.TINYFISH_API_KEY;
  const missing = await tool.execute("test", { query: "q" });
  assert.equal(missing.details.failureClass, "missing_credential");
  assert.match(missing.content[0].text, /TINYFISH_API_KEY/);
  assert.equal(calls, 0);
  assert.equal(siblingCalls(), 0);
}));
