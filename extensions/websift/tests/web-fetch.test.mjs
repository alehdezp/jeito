// Schema v2 (grill rounds 1-6, 2026-08-07): one required parameter (urls), four optional
// (mode, objective, query_terms, wait); tolerance doctrine — every combination resolves
// with a transparent note, the only hard errors are empty calls and un-inferable modes.
// Content is always shown (full <= 5K, smart view beyond); query_terms adds ranked
// snippets with read ranges (5 single / 3 per source / 2 per crawled page); the LLM fires
// only on mode:"llm_answer" or the single-URL no-quality-match rescue. Crawl enforces
// local scope, dedupe, cap-before-cache, identical-job reuse, and shutdown abort.
import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decodeGeneric } from "@blackwell-systems/gcf";
import { ProviderError } from "../src/failures.ts";
import { __setDestinationLookupForTest } from "../src/destination-policy.ts";
import { AdapterRegistry } from "../src/registry.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { resetRoutingState } from "../src/routing.ts";
import { __setLlmAnswerGenerationForTest, registerWebFetch } from "../src/tools/web-fetch.ts";
import { createWebclawAdapter } from "../src/adapters/webclaw.ts";
import { Check } from "typebox/value";
import { __setLlmKeyForTest, __setWebclawSpawnForTest, __setWebclawVersionForTest, parseLlmOutput } from "../src/webclaw-spawn.ts";
import { crawlScope, createCrawlJobManager, createLlmAnswerJobManager, parseCrawlFormat, formatCrawlJob, MAX_RETAINED_CRAWL_JOBS, MAX_RETAINED_CRAWL_BYTES } from "../src/crawl-jobs.ts";
import { cacheRoot, estimateTokens, smartView, writeCache, MAX_CRAWL_BYTES } from "../src/fetch-cache.ts";
import { renderWebFetchResult, resetDisplayDensityForTests, cycleDensity } from "../src/ui/tui-render.ts";
import { summaryPathFor, writeSummary } from "../src/summary-file.ts";
import { __setS1ApiKeyForTest, __setS1FetchForTest, clearSystemOneRescueCache, DEFAULT_S1_MODEL } from "../src/s1-rescue.ts";

__setDestinationLookupForTest(async () => [{ address: "8.8.8.8", family: 4 }]);
__setWebclawVersionForTest(async () => "webclaw 0.6.16");
__setLlmAnswerGenerationForTest(false);
test.after(() => { __setDestinationLookupForTest(undefined); __setWebclawVersionForTest(undefined); });

function fetchAdapter(id = "webclaw", behavior = () => [{ url: "https://example.com/demo", title: "Demo", content: "# Demo\n\n## Alpha\n\nalpha text\n", contentType: "text/markdown" }]) {
  return {
    capability: { id, operations: ["fetch"], credentials: [], strengths: [id], returns: ["content"], timeoutMs: 1000, concurrency: 1, fallbackEligible: true, provenance: "test" },
    async fetch(intent) {
      const values = behavior(intent);
      if (values && typeof values.then === "function") return values;
      if (values && values.failureClass) throw new ProviderError(values.failureClass, values.message);
      return values;
    },
  };
}

function setup(adapters, cwd = process.cwd()) {
  const tools = [];
  const events = {};
  const pi = { registerTool(tool) { tools.push(tool); }, appendEntry() {}, on(event, handler) { const previous = events[event]; events[event] = (...args) => { previous?.(...args); return handler(...args); }; } };
  registerWebFetch(pi, new AdapterRegistry(adapters));
  const ctx = { cwd, sessionManager: { getBranch: () => [] } };
  return { tool: tools[0], ctx, events };
}

function seedRetainedSummary(cwd, url, objective, queryTerms, answer = "EXACT_RETAINED_ANSWER") {
  const entry = writeCache({ canonicalUrl: url, sourceUrl: url, provider: "fixture", fetchMode: "page", extract: "llm", title: "Demo", body: "# Demo\n\ncurrent page bytes" }, cacheRoot(cwd));
  const summary = writeSummary(entry.path, { body: answer, model: "fixture-model", objective, queryTerms });
  return { entry, summary };
}
function decodeEmbeddedGcf(text) {
  const start = text.indexOf("GCF profile=generic");
  assert.ok(start >= 0, "expected embedded GCF output");
  return decodeGeneric(text.slice(start));
}

function llmPage(url, title, body, description) {
  return `> URL: ${url}\n> Title: ${title}${description ? `\n> Description: ${description}` : ""}\n\n${body}`;
}

test("smart view preserves complete navigation and spends the 2K budget on top-of-section excerpts", () => {
  const body = ["# Demo", ...Array.from({ length: 30 }, (_, index) => `## Section ${index + 1}\nFACT_${index + 1} ${"detail ".repeat(80)}\n### Child ${index + 1}\nCHILD_${index + 1} ${"context ".repeat(40)}`)].join("\n\n");
  const view = smartView({ title: "Demo", url: "https://example.com/demo", path: "/tmp/demo.md", status: "fresh", tokens: estimateTokens(body), body, bodyStartLine: 2 });
  assert.ok(Math.ceil(view.length / 4) <= 2_000);
  assert.match(view, /## Section 1/);
  assert.match(view, /FACT_1/);
  assert.match(view, /## Section 30/);
  assert.match(view, /### Child 30/);
  assert.doesNotMatch(view, /CHILD_30/, "the 2K budget spends on top-of-section excerpts, not deep content");
});

test("web_fetch exposes structured JSON pages as lossless GCF", async () => {
  const structured = { items: [{ id: 1, label: "one" }], meta: { current: true } };
  const adapter = fetchAdapter("webclaw", (intent) => [{ url: intent.url, title: "JSON API", content: JSON.stringify(structured), contentType: "application/json" }]);
  const { tool, ctx } = setup([adapter]);
  const result = await tool.execute("id", { urls: "https://example.com/data.json" }, undefined, undefined, ctx);
  assert.deepEqual(decodeGeneric(result.content[0].text).records[0].data, structured);
});

test("web_fetch attributes redirected evidence to the effective URL and keeps requested cache identity", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-redirect-attribution-"));
  const requested = "https://example.com/start";
  const effective = "https://cdn.example.com/final";
  const adapter = fetchAdapter("webclaw", () => [{ url: effective, title: "Final", content: "# Final\n\nredirected body", contentType: "text/markdown" }]);
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: requested }, undefined, undefined, ctx);
    assert.match(result.content[0].text, /Source: https:\/\/cdn\.example\.com\/final/);
    assert.match(result.content[0].text, /Requested: https:\/\/example\.com\/start/);
    assert.deepEqual(result.details.sources[0], { url: effective, requestedUrl: requested, title: "Final", passage: "# Final\n\nredirected body", fetched: true, evidenceStatus: "fetched", provider: "webclaw" });
    const cached = readFileSync(result.details.cache[0].path, "utf8");
    assert.match(cached, /source_url: https:\/\/cdn\.example\.com\/final/);
    assert.match(cached, /canonical_url: https:\/\/example\.com\/start/);
    const reused = await tool.execute("id-2", { urls: requested }, undefined, undefined, ctx);
    assert.match(reused.content[0].text, /Source: https:\/\/cdn\.example\.com\/final/);
    assert.match(reused.content[0].text, /Requested: https:\/\/example\.com\/start/);
    assert.equal(reused.details.sources[0].url, effective);
    assert.equal(reused.details.sources[0].requestedUrl, requested);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch map deduplicates and caps before writing the scoped cache", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-map-"));
  const spawnCalls = [];
  __setWebclawSpawnForTest(async (args) => {
    spawnCalls.push(args);
    const urls = [...Array.from({ length: 30 }, (_, index) => `https://example.com/docs/p-${index}`), "https://example.com/docs/p-0", "https://example.com/docs/deeper/child", "https://example.com/docs2/outside", "https://other.example/outside"].join("\n");
    return { ok: true, ms: 10, stdout: `${urls}\n`, stderr: "discovered URLs\n" };
  });
  try {
    const { tool, ctx } = setup([fetchAdapter("tavily", async () => { throw new ProviderError("network", "must not be called"); })], cwd);
    const result = await tool.execute("id", { urls: "https://example.com/docs/*", mode: "map" }, undefined, undefined, ctx);
    assert.equal(spawnCalls.length, 1);
    assert.ok(spawnCalls[0].includes("--map"));
    const output = decodeEmbeddedGcf(result.content[0].text);
    assert.equal(output.totalRecords, 25, "siteMapCap applies after dedupe and scope filtering");
    assert.ok(output.records.every((record) => /^https:\/\/example\.com\/docs\/p-\d+$/.test(record.url)));
    const cached = readFileSync(result.details.cache[0].path, "utf8");
    assert.equal((cached.match(/^https:\/\//gm) ?? []).length, 25, "only bounded rows are cached");
    assert.doesNotMatch(cached, /p-25|deeper\/child|docs2\/outside/);
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch map distinguishes literal prefixes, one-segment globs, recursive globs, and exclusions", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-map-scope-"));
  const rows = ["https://example.com/docs", "https://example.com/docs/", "https://example.com/docs/a", "https://example.com/docs/a/b", "https://example.com/docs/private/x", "https://example.com/docs2/x", "https://example.com/docs/a", "https://other.example/docs/a"].join("\n");
  __setWebclawSpawnForTest(async () => ({ ok: true, ms: 5, stdout: `${rows}\n`, stderr: "" }));
  try {
    const { tool, ctx } = setup([fetchAdapter()], cwd);
    const call = async (urls) => tool.execute("id", { urls, mode: "map" }, undefined, undefined, ctx);
    const literal = await call("https://example.com/docs/");
    const one = await call("https://example.com/docs/*");
    const recursive = await call("https://example.com/docs/**");
    const excluded = await call("https://example.com/+[docs/**]-[docs/private/**]");
    assert.deepEqual(decodeEmbeddedGcf(literal.content[0].text).records.map((record) => record.url), ["https://example.com/docs", "https://example.com/docs/", "https://example.com/docs/a", "https://example.com/docs/a/b", "https://example.com/docs/private/x"]);
    assert.deepEqual(decodeEmbeddedGcf(one.content[0].text).records.map((record) => record.url), ["https://example.com/docs/", "https://example.com/docs/a"]);
    assert.deepEqual(decodeEmbeddedGcf(recursive.content[0].text).records.map((record) => record.url), ["https://example.com/docs/", "https://example.com/docs/a", "https://example.com/docs/a/b", "https://example.com/docs/private/x"]);
    assert.deepEqual(decodeEmbeddedGcf(excluded.content[0].text).records.map((record) => record.url), ["https://example.com/docs/", "https://example.com/docs/a", "https://example.com/docs/a/b"]);
    assert.equal(new Set([literal, one, recursive, excluded].map((result) => result.details.cache[0].path)).size, 4, "each requested scope has a separate cache identity");
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});


test("web_fetch map survives hostile spawn output without leaking TypeErrors", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-map-hostile-"));
  try {
    const undefinedStdout = async () => ({ ok: true, ms: 5, stdout: undefined, stderr: "ok" });
    __setWebclawSpawnForTest(undefinedStdout);
    const { tool, ctx } = setup([fetchAdapter()], cwd);
    const empty = await tool.execute("id", { urls: "https://example.com", mode: "map" }, undefined, undefined, ctx);
    assert.doesNotThrow(() => JSON.stringify(empty), "undefined stdout must not crash map");
    assert.match(empty.content[0].text, /Map returned no valid same-origin URLs inside the requested scope/, "clean scoped failure, not a TypeError");
    __setWebclawSpawnForTest(async () => ({ ok: true, ms: 5, stdout: "\u001b[2mWARN\u001b[0m page failed url=https://x/a depth=2 error=boom\nhttps://example.com/a\nhttps://example.com/b\n", stderr: "warns" }));
    const ansi = await tool.execute("id", { urls: "https://example.com", mode: "map" }, undefined, undefined, ctx);
    const decoded = decodeEmbeddedGcf(ansi.content[0].text);
    assert.equal(decoded.totalRecords, 2, "ANSI/junk rows are ignored; real URLs survive");
    assert.ok(decoded.records.every((record) => record.url.startsWith("https://example.com/")), "no junk rows leak into the map");
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch map keeps valid URLs when webclaw exits non-zero with partial stdout", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-map-partial-"));
  __setWebclawSpawnForTest(async () => ({ ok: false, ms: 500, stdout: "https://example.com/a\nhttps://example.com/b\nhttps://example.com/cut", stderr: "Fetched 2 URLs (2 ok, 0 errors) in 0.3s\n", code: 1 }));
  try {
    const { tool, ctx } = setup([fetchAdapter()], cwd);
    const result = await tool.execute("id", { urls: "https://example.com", mode: "map" }, undefined, undefined, ctx);
    const decoded = decodeEmbeddedGcf(result.content[0].text);
    assert.equal(decoded.totalRecords, 2, "exit 1 with valid stdout must not discard the URLs");
    assert.match(result.content[0].text, /output incomplete/, "the partial nature is reported");
    assert.equal(result.details.status, "partial");
    assert.match(result.details.cache[0].note, /output incomplete/);
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch map with a live onUpdate emits progress without crashing and reports the cap", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-map-onupdate-"));
  __setWebclawSpawnForTest(async () => {
    const urls = [...Array.from({ length: 30 }, (_, index) => `https://example.com/docs/p-${index}`)].join("\n");
    return { ok: true, ms: 10, stdout: `${urls}\n`, stderr: "discovered 30 URLs\n" };
  });
  try {
    const { tool, ctx } = setup([fetchAdapter()], cwd);
    const updates = [];
    const result = await tool.execute("id", { urls: "https://example.com/docs/*", mode: "map" }, undefined, (update) => updates.push(update), ctx);
    assert.ok(updates.length >= 1, "progress updates are emitted with a live onUpdate");
    assert.match(result.content[0].text, /showing and caching 25 \(siteMapCap/, "cap truncation is reported, not silent");
    assert.equal(result.details.operation, "map", "details carry the mode that ran");
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});
test("web_fetch routes map shorthand only when mode is omitted", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-map-shorthand-"));
  const spawnCalls = [];
  __setWebclawSpawnForTest(async (args) => {
    spawnCalls.push(args);
    return { ok: true, ms: 10, stdout: ["https://example.com/docs/a", "https://example.com/docs/b", "https://other.example/x"].join("\n") + "\n", stderr: "" };
  });
  try {
    const { tool, ctx } = setup([fetchAdapter()], cwd);
    const shorthand = await tool.execute("id", { urls: "https://example.com/docs/*" }, undefined, undefined, ctx);
    assert.match(shorthand.content[0].text, /normalized to map/);
    assert.match(shorthand.content[0].text, /https:\/\/example\.com\/docs\/a/);
    assert.doesNotMatch(shorthand.content[0].text, /other\.example/);
    const explicitPage = await tool.execute("id", { urls: "https://example.com/docs/*", mode: "page" }, undefined, undefined, ctx);
    assert.match(explicitPage.content[0].text, /Alpha/);
    assert.equal(spawnCalls.length, 1, "explicit page mode never spawns a map");
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch smart-saves large pages, reuses cache, and always prints the cache path", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  let calls = 0;
  const body = Array.from({ length: 30 }, (_, index) => `## Section ${index}\n${`detail-${index} `.repeat(90)}`).join("\n") + "\nUNSEEN_FULL_TAIL";
  const adapter = fetchAdapter("webclaw", () => { calls++; return [{ url: "https://example.com/large", title: "Large page", content: body, contentType: "text/markdown" }]; });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const first = await tool.execute("id", { urls: "https://example.com/large" }, undefined, undefined, ctx);
    assert.equal(calls, 1);
    assert.match(first.content[0].text, /## Section 0 \(cache line/, "pages over 5K get the smart view");
    assert.match(first.content[0].text, /fresh fetch/, "a new snapshot identifies its network origin");
    assert.doesNotMatch(first.content[0].text, /UNSEEN_FULL_TAIL/, "the tail is not in the smart view");
    const cachePath = first.details.cache[0].path;
    assert.ok(cachePath, "cache path is always printed");
    assert.equal(readFileSync(cachePath, "utf8").includes("UNSEEN_FULL_TAIL"), true, "the full body is on disk");
    const second = await tool.execute("id", { urls: "https://example.com/large" }, undefined, undefined, ctx);
    assert.equal(calls, 1, "exact cache hit");
    assert.match(second.content[0].text, /cache hit — download to refresh/);
    assert.match(second.content[0].text, /fetched \d{4}-\d{2}-\d{2}/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch query_terms on a small page returns the full page with focus markers and read ranges", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  const body = "# Demo\n\n## Alpha section\n\nalpha detail text\n\n## Beta section\n\nbeta detail text with UNIQUE_FACT\n";
  const adapter = fetchAdapter("webclaw", () => [{ url: "https://example.com/demo", title: "Demo", content: body, contentType: "text/markdown" }]);
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: "https://example.com/demo", query_terms: "unique fact" }, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, undefined);
    const text = result.content[0].text;
    assert.match(text, /Focus \(query "unique fact"\)/);
    const focusRange = /★ focus #1 — read lines (\d+)-(\d+)/.exec(text);
    assert.ok(focusRange, "focus marker carries a dereferenceable cache range");
    const cacheLines = readFileSync(result.details.cache[0].path, "utf8").split("\n");
    const focusedCacheText = cacheLines.slice(Number(focusRange[1]) - 1, Number(focusRange[2])).join("\n");
    assert.match(focusedCacheText, /UNIQUE_FACT/, "the printed range resolves to the labelled cached passage");
    assert.match(text, /UNIQUE_FACT/, "the full page content is still shown (ranking is an addition)");
    assert.match(text, /alpha detail text/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch query_terms on a page over 5K returns ranked snippets with ranges plus the smart view", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  const filler = "plain text without matches ".repeat(1400); // ~30K chars ≈ 7.6K tokens > 5K
  const body = `# Big\n\n## Token section\n\n${filler}\ntoken refresh detail here\n\n## Other section\n\n${filler}\n`;
  const adapter = fetchAdapter("webclaw", () => [{ url: "https://example.com/big", title: "Big", content: body, contentType: "text/markdown" }]);
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: "https://example.com/big", query_terms: "token refresh" }, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, undefined);
    const text = result.content[0].text;
    assert.match(text, /### Token section \(score \d+\.\d+ · read lines \d+-\d+\)/, "snippet block carries the read range");
    assert.match(text, /token refresh detail here/);
    assert.match(text, /## Other section \(cache line/, "the pi-nav smart view follows the ranking");
    assert.doesNotMatch(text, /★ focus/, "no full-page focus markers beyond 5K");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch query_terms returns a not-found note on small pages and never triggers the LLM", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  const adapter = fetchAdapter("webclaw", () => [{ url: "https://example.com/demo", title: "Demo", content: "# Demo\n\n## Alpha\n\nalpha beta gamma\n", contentType: "text/markdown" }]);
  let llmCalls = 0;
  __setWebclawSpawnForTest(async (args) => { llmCalls++; return { ok: true, ms: 10, stdout: "should not fire", stderr: "" }; });
  __setLlmKeyForTest("test-key");
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: "https://example.com/demo", query_terms: "quantum entanglement" }, undefined, undefined, ctx);
    assert.match(result.content[0].text, /No section matched any query term/);
    assert.match(result.content[0].text, /Cache: /);
    assert.equal(llmCalls, 0, "the fallback fires only on pages over 5K");
  } finally {
    __setWebclawSpawnForTest(undefined);
    __setLlmKeyForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch single-URL no-quality-match rescue fires lossless System One only on pages over 5K", async () => {
  clearSystemOneRescueCache();
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  const filler = "unrelated vocabulary ".repeat(1800); // ~39K chars ≈ 9.8K tokens > 5K
  const body = `# Big page\n\n## Session Lifecycle\n\nCredentials rotate every 900 seconds via silent renewal.\n\n## Background\n\n${filler}\n`;
  const adapter = fetchAdapter("webclaw", () => [{ url: "https://example.com/big", title: "Big", content: body, contentType: "text/markdown" }]);
  __setS1ApiKeyForTest("test-or-key");
  let s1Calls = 0;
  let webclawSpawns = 0;
  __setWebclawSpawnForTest(async () => { webclawSpawns++; throw new Error("automatic rescue must not spawn webclaw"); });
  __setS1FetchForTest(async (_url, init) => {
    s1Calls++;
    const payload = JSON.parse(String(init?.body ?? "{}"));
    const answers = { page_type: { type: "choice", choice: "answers_query" }, prompt_injection: { type: "noul", noul: 0.01 } };
    for (const [key, unit] of Object.entries(payload.state.units)) {
      answers[key] = { type: "noul", noul: unit.heading === "Session Lifecycle" ? 0.92 : 0.05 };
    }
    return new Response(JSON.stringify({ model: DEFAULT_S1_MODEL, answers, usage: { input_tokens: 300, output_tokens: 12, cost: 0.00001 } }), { status: 200, headers: { "content-type": "application/json" } });
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: "https://example.com/big", query_terms: "token refresh", objective: "Where are token refreshes explained?" }, undefined, undefined, ctx);
    assert.match(result.content[0].text, /No section matched any query term/, "the deterministic verdict stays first");
    assert.match(result.content[0].text, /System One lossless rescue/);
    assert.match(result.content[0].text, /Credentials rotate every 900 seconds via silent renewal/);
    assert.equal(s1Calls, 1);
    assert.equal(webclawSpawns, 0, "automatic rescue must never re-fetch the URL via webclaw");
    const receipt = result.details.generations[0];
    assert.equal(receipt.status, "ok");
    assert.equal(receipt.provider, "openrouter");
    assert.equal(receipt.model, DEFAULT_S1_MODEL);
    assert.equal(receipt.input.kind, "cached_snapshot");
    assert.equal(receipt.input.sameSnapshot, true);
    assert.equal(receipt.input.unitsSkipped, 0);
    assert.match(receipt.input.retainedContentHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(receipt.usage, { inputTokens: 300, outputTokens: 12, totalTokens: 312 });
    assert.equal(receipt.reportedCostUsd, 0.00001);
    assert.equal(result.details.attempts.length, 1, "rescue is a separate receipt, not another extraction attempt");
    clearSystemOneRescueCache();
    __setS1ApiKeyForTest("");
    const skipped = await tool.execute("skip", { urls: "https://example.com/big", query_terms: "token refresh" }, undefined, undefined, ctx);
    assert.equal(skipped.details.generations[0].status, "skipped");
    assert.equal(skipped.details.generations[0].failureClass, "missing_credential");
    assert.equal(s1Calls, 1);
    clearSystemOneRescueCache();
    __setS1ApiKeyForTest("test-or-key");
    __setS1FetchForTest(async () => { s1Calls++; throw new Error("provider error echoing test-or-key"); });
    const failed = await tool.execute("failed", { urls: "https://example.com/big", query_terms: "token refresh" }, undefined, undefined, ctx);
    assert.equal(failed.details.sources[0].fetched, true, "rescue failure preserves fetched evidence");
    assert.equal(failed.details.generations[0].status, "failed");
    assert.match(failed.content[0].text, /System One rescue failed/);
    assert.doesNotMatch(JSON.stringify(failed), /test-or-key/);
    writeCache({ canonicalUrl: "https://example.com/big", sourceUrl: "https://example.com/big", provider: "fixture", fetchMode: "page", extract: "llm", title: "Strong", body: `# Big\n\n## Token refresh\n\nToken refresh uses rotation.\n\n## Other\n\n${filler}` }, cacheRoot(cwd));
    const matched = await tool.execute("match", { urls: "https://example.com/big", query_terms: "token refresh" }, undefined, undefined, ctx);
    assert.equal(s1Calls, 2, "strong lexical matches do not trigger System One rescue");
    assert.deepEqual(matched.details.generations, []);
  } finally {
    clearSystemOneRescueCache();
    __setWebclawSpawnForTest(undefined);
    __setS1FetchForTest(undefined);
    __setS1ApiKeyForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch multi-source query_terms orders by relevance and shows file handles for no-match sources", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  const adapter = fetchAdapter("webclaw", (intent) => {
    if (intent.url === "https://example.com/strong") return [{ url: intent.url, title: "Strong", content: "# S\n\n## Auth tokens\n\ntoken refresh rotation details here\n", contentType: "text/markdown" }];
    if (intent.url === "https://example.com/weak") return [{ url: intent.url, title: "Weak", content: "# W\n\ntoken mention only\n", contentType: "text/markdown" }];
    return [{ url: intent.url, title: "None", content: "# N\n\nnothing about the topic\n", contentType: "text/markdown" }];
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: ["https://example.com/weak", "https://example.com/strong", "https://example.com/none"], query_terms: "token refresh" }, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, undefined);
    const text = result.content[0].text;
    assert.ok(text.indexOf("https://example.com/strong") < text.indexOf("https://example.com/weak"), "best match first");
    assert.ok(text.indexOf("https://example.com/weak") < text.indexOf("https://example.com/none"), "no-match sources last");
    assert.match(text, /3 sources requested · 3 succeeded · 0 failed/);
    assert.match(text, /None \(https:\/\/example\.com\/none\) -> .* — no quality match \(best score \d+\.\d+\); read or grep the file/);
    assert.match(text, /top-3 of \d+ units/, "multi-source ranking uses 3 per source");
    assert.match(text, /### Auth tokens \(score \d+\.\d+ · read lines \d+-\d+\)/, "compact card plus ranked snippet with read range on batch sources");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch download always refreshes, preserves created, and redacts URL secrets", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  let calls = 0;
  const adapter = fetchAdapter("webclaw", () => { calls++; return [{ url: "https://example.com/data", title: "Data", content: `# Body\nversion ${calls}`, contentType: "text/markdown" }]; });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const url = "https://user:pass@example.com/data?token=hunter2&client_secret=deeper&x=1";
    const downloaded = await tool.execute("id", { urls: url, mode: "download" }, undefined, undefined, ctx);
    const cachePath = downloaded.details.cache[0].path;
    const first = readFileSync(cachePath, "utf8");
    const created = /^created: (.+)$/m.exec(first)?.[1];
    assert.ok(created);
    assert.doesNotMatch(first, /user:pass|hunter2|deeper/);
    assert.match(first, /token=%5Bredacted%5D.*client_secret=%5Bredacted%5D/);
    assert.doesNotMatch(cachePath, /hunter2/);
    assert.equal(statSync(cachePath).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(cachePath)).mode & 0o777, 0o700);
    assert.match(downloaded.content[0].text, /version 1/, "download shows the per-source content view");
    await new Promise((resolve) => setTimeout(resolve, 5));

    const refreshed = await tool.execute("id", { urls: url, mode: ["download", "refresh"] }, undefined, undefined, ctx);
    const second = readFileSync(cachePath, "utf8");
    assert.equal(calls, 2, "download always fetches fresh even on a cache hit");
    assert.match(refreshed.content[0].text, /merged into download/);
    assert.equal(/^created: (.+)$/m.exec(second)?.[1], created);
    assert.notEqual(/^updated: (.+)$/m.exec(second)?.[1], /^updated: (.+)$/m.exec(first)?.[1]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch crawl starts one scoped job, rejects off-scope output, and bypasses fetch providers", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-crawl-public-"));
  let spawnCalls = 0;
  let providerCalls = 0;
  __setWebclawSpawnForTest(async () => {
    spawnCalls += 1;
    return { ok: true, ms: 1, stderr: "", code: 0, stdout: [
      "> URL: https://example.com/docs/a\n> TITLE: A\n\n# A\nbody",
      "> URL: https://example.com/\n> TITLE: Root\n\n# Root\nbody",
    ].join("\n---\n") };
  });
  const adapter = fetchAdapter("webclaw", (intent) => { providerCalls += 1; return [{ url: intent.url, title: "Page", content: "# Page\nbody", contentType: "text/markdown" }]; });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: "https://example.com/docs/*", mode: "crawl", wait: 1 }, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, undefined);
    assert.equal(result.details.operation, "crawl");
    assert.equal(result.details.crawlStatus, "completed");
    assert.match(result.content[0].text, /1 page\(s\)/);
    assert.match(result.content[0].text, /https:\/\/example\.com\/docs\/a/);
    assert.doesNotMatch(result.content[0].text, /\(https:\/\/example\.com\/\)/);
    assert.match(result.content[0].text, /1 off-scope.*rejected locally/);
    assert.equal(spawnCalls, 1);
    assert.equal(providerCalls, 0);
    assert.equal(existsSync(join(cwd, ".cache", "web")), true);
    const next = await tool.execute("next", { urls: "https://example.com/next" }, undefined, undefined, ctx);
    assert.equal(providerCalls, 1);
    assert.doesNotMatch(next.content[0].text, /crawl:1 completed/, "a start+wait completion is not delivered twice");
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("crawl format parses brackets, bare globs, bare-path subtrees, recursion, and exclusions", () => {
  const bracketed = parseCrawlFormat("https://example.org/+[test/*,other/*/*]-[thispathistoignore/,this_onetoo/]");
  assert.deepEqual(bracketed, { seed: "https://example.org", include: ["test/*", "other/*/*"], exclude: ["thispathistoignore/", "this_onetoo/"], depth: 2 });
  assert.deepEqual(parseCrawlFormat("https://example.org/*"), { seed: "https://example.org", include: ["/*"], exclude: [], depth: 1 });
  assert.deepEqual(parseCrawlFormat("https://example.org/*/*"), { seed: "https://example.org", include: ["/*/*"], exclude: [], depth: 2 });
  assert.deepEqual(parseCrawlFormat("https://example.org/**"), { seed: "https://example.org", include: ["/**"], exclude: [], depth: 25 });
  assert.deepEqual(parseCrawlFormat("https://example.org/test/*"), { seed: "https://example.org", include: ["/test/*"], exclude: [], depth: 1 });
  assert.deepEqual(parseCrawlFormat("https://example.org/*-[c/*]"), { seed: "https://example.org", include: ["/*"], exclude: ["c/*"], depth: 1 });
  assert.deepEqual(parseCrawlFormat("https://example.org/test/*-[c/*]"), { seed: "https://example.org", include: ["/test/*"], exclude: ["c/*"], depth: 1 });
  assert.equal(parseCrawlFormat("https://example.org/test"), undefined, "bare paths are page URLs until mode:\"crawl\"");
  assert.deepEqual(crawlScope("https://example.org/"), { seed: "https://example.org", include: ["/*"], exclude: [], depth: 1 });
  assert.deepEqual(crawlScope("https://example.org/test/*-[private/**]"), { seed: "https://example.org/test", include: ["/test/*"], exclude: ["private/**"], depth: 1 });
  assert.deepEqual(crawlScope("https://example.org/test"), { seed: "https://example.org/test", include: ["/test/*"], exclude: [], depth: 1 });
  assert.deepEqual(crawlScope("https://example.org/test/*"), { seed: "https://example.org/test", include: ["/test/*"], exclude: [], depth: 1 });
});

test("crawl worker enforces local scope, dedupe, cap, and shutdown abort before cache writes", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-crawl-worker-"));
  const events = {};
  const pi = { on(event, handler) { events[event] = handler; } };
  let spawnCalls = 0;
  const page = (url, title = url) => `> URL: ${url}\n> TITLE: ${title}\n\n# ${title}\nbody`;
  const stdout = [
    page("https://example.com/docs/a"),
    page("https://example.com/docs/a", "duplicate"),
    page("https://example.com/docs/b"),
    page("https://example.com/docs/c"),
    page("https://example.com/docs/private/secret"),
    page("https://other.example/docs/off-origin"),
    "# missing URL header\nbody",
  ].join("\n---\n");
  const manager = createCrawlJobManager(pi, async () => {
    spawnCalls += 1;
    return { ok: true, ms: 1, stdout, stderr: "", code: 0 };
  });
  const request = {
    seed: "https://example.com/docs",
    include: ["/docs/**"],
    exclude: ["/docs/private/**"],
    depth: 25,
    maxPages: 2,
    root: cacheRoot(cwd),
    destinationPolicy: { allowPrivateHosts: [] },
  };
  try {
    const job = manager.start(request);
    assert.equal(manager.start(request).id, job.id, "identical running crawls share one subprocess");
    await manager.wait(job, 1);
    assert.equal(job.status, "completed", job.error);
    assert.equal(spawnCalls, 1);
    assert.deepEqual(job.pages.map((entry) => entry.url), ["https://example.com/docs/a", "https://example.com/docs/b"]);
    assert.match(job.note, /page\(s\) rejected locally/);
    assert.equal(job.pages.every((entry) => existsSync(entry.path)), true);
    assert.equal(manager.pendingCompletions()[0].id, job.id);

    let aborted = false;
    const blocking = createCrawlJobManager(pi, async (_args, options) => new Promise((resolve) => {
      options.signal.addEventListener("abort", () => {
        aborted = true;
        resolve({ ok: false, ms: 1, stdout: "", stderr: "aborted", code: 1 });
      }, { once: true });
    }));

    const otherScope = manager.start({ ...request, include: ["/other/**"] });
    await manager.wait(otherScope, 1);
    assert.notEqual(otherScope.manifestPath, job.manifestPath, "crawl manifests are keyed by the full requested scope");

    let releaseLookup;
    let markLookupStarted;
    const lookupStarted = new Promise((resolve) => { markLookupStarted = resolve; });
    __setDestinationLookupForTest(async () => {
      markLookupStarted();
      await new Promise((resolve) => { releaseLookup = resolve; });
      return [{ address: "8.8.8.8", family: 4 }];
    });
    const finalizing = createCrawlJobManager(pi, async () => ({ ok: true, ms: 1, stdout: page("https://example.com/docs/late"), stderr: "", code: 0 }));
    const late = finalizing.start({ ...request, maxPages: 1 });
    await lookupStarted;
    finalizing.stopAll();
    releaseLookup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(late.status, "cancelled");
    assert.equal(late.pages, undefined, "shutdown during finalization cannot publish or cache a completed job");
    __setDestinationLookupForTest(async () => [{ address: "8.8.8.8", family: 4 }]);
    const pending = blocking.start({ ...request, seed: "https://example.com/other", include: ["/other/**"] });
    blocking.stopAll();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(aborted, true);
    assert.equal(pending.status, "cancelled");
  } finally {
    __setDestinationLookupForTest(async () => [{ address: "8.8.8.8", family: 4 }]);
    rmSync(cwd, { recursive: true, force: true });
  }
});


test("web_fetch crawl handle mixed with URLs is ignored and the URLs are fetched", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  const called = [];
  const adapter = fetchAdapter("webclaw", (intent) => {
    called.push(intent.url);
    return [{ url: intent.url, title: intent.url, content: `# ${intent.url}\n\nbody`, contentType: "text/markdown" }];
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: ["crawl:99", "https://example.com/a"] }, undefined, undefined, ctx);
    assert.deepEqual(called, ["https://example.com/a"]);
    assert.match(result.content[0].text, /crawl handle crawl:99 ignored in a batch/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});


test("web_fetch llm_answer reuses only an exact retained summary without credentials or new work", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-llm-retained-"));
  const url = "https://example.com/demo";
  let spawnCalls = 0;
  let providerCalls = 0;
  __setLlmKeyForTest(undefined);
  __setWebclawSpawnForTest(async () => { spawnCalls += 1; throw new Error("LLM spawn must remain unreachable"); });
  const adapter = fetchAdapter("webclaw", () => { providerCalls += 1; throw new Error("page fetch must remain unreachable"); });
  try {
    const { entry, summary } = seedRetainedSummary(cwd, url, "What is the answer?", "alpha");
    const legacyPath = `${entry.path}.summary.md`;
    renameSync(summary.path, legacyPath);
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: url, mode: "llm_answer", objective: "What is the answer?", query_terms: "alpha" }, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, undefined);
    assert.equal(result.details.provider, "local-summary");
    assert.equal(result.details.cached, true);
    assert.deepEqual(result.details.attempts, []);
    assert.deepEqual(result.details.summary, [{ url, path: legacyPath }]);
    assert.equal(spawnCalls, 0);
    assert.equal(providerCalls, 0);
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch llm_answer blocks missing, intent-mismatched, and stale summaries before new work", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-llm-blocked-"));
  const retainedUrl = "https://example.com/retained";
  const missingUrl = "https://example.com/missing";
  let spawnCalls = 0;
  let providerCalls = 0;
  __setWebclawSpawnForTest(async () => { spawnCalls += 1; throw new Error("LLM spawn must remain unreachable"); });
  const adapter = fetchAdapter("webclaw", () => { providerCalls += 1; throw new Error("page fetch must remain unreachable"); });
  try {
    const { entry, summary } = seedRetainedSummary(cwd, retainedUrl, "q", undefined, "RETAINED_Q");
    const { tool, ctx } = setup([adapter], cwd);
    const partial = await tool.execute("partial", { urls: [retainedUrl, missingUrl], mode: "llm_answer", objective: "q" }, undefined, undefined, ctx);
    assert.equal(partial.details.failureClass, undefined);
    assert.match(partial.content[0].text, /1 retained answer\(s\) reused · 1 generation blocked/);
    assert.match(partial.content[0].text, /RETAINED_Q/);

    const intentMismatch = await tool.execute("intent", { urls: retainedUrl, mode: "llm_answer", objective: "different" }, undefined, undefined, ctx);
    assert.equal(intentMismatch.details.failureClass, "policy");

    writeCache({ canonicalUrl: retainedUrl, sourceUrl: retainedUrl, provider: "fixture", fetchMode: "download", extract: "llm", title: "Demo", body: "# Demo\n\nchanged page bytes" }, cacheRoot(cwd));
    const stale = await tool.execute("stale", { urls: retainedUrl, mode: "llm_answer", objective: "q" }, undefined, undefined, ctx);
    assert.equal(stale.details.failureClass, "policy");
    assert.doesNotMatch(stale.content[0].text, /RETAINED_Q/);
    assert.equal(readFileSync(summary.path, "utf8").includes("content_hash:"), true);
    assert.equal(spawnCalls, 0);
    assert.equal(providerCalls, 0);
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch llm_answer deduplicates async generation, retains separate immutable intents, waits, and reports completion once", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-llm-async-"));
  const url = "https://example.com/async";
  let spawnCalls = 0;
  let providerCalls = 0;
  const modelArgs = [];
  __setLlmAnswerGenerationForTest(true);
  __setLlmKeyForTest("test-key");
  __setWebclawSpawnForTest(async (args) => {
    spawnCalls += 1;
    modelArgs.push([...args]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return args.join(" ").includes("Return ONLY a JSON object")
      ? { ok: true, ms: 20, stdout: '{"Alpha":"summary"}', stderr: "", code: 0 }
      : { ok: true, ms: 20, stdout: "ASYNC_ANSWER", stderr: "", code: 0 };
  });
  const adapter = fetchAdapter("webclaw", (intent) => {
    providerCalls += 1;
    return [{ url: intent.url, title: "Async", content: "# Async\n\n## Alpha\n\nsource bytes", contentType: "text/markdown" }];
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const first = await tool.execute("first", { urls: url, mode: "llm_answer", objective: "answer it" }, undefined, undefined, ctx);
    const duplicate = await tool.execute("duplicate", { urls: url, mode: "llm_answer", objective: "answer it" }, undefined, undefined, ctx);
    assert.match(first.content[0].text, /1 generating/);
    assert.match(duplicate.content[0].text, /1 generating/);
    assert.equal(providerCalls, 1, "the duplicate reuses the page cache");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(spawnCalls, 2, "one summary and one answer call run for the shared job");
    assert.equal(modelArgs.every((args) => args[0] === "--file" && !args.includes(url)), true, "the model reads exact retained cache bytes instead of refetching the URL");

    __setLlmKeyForTest(undefined);
    const retained = await tool.execute("retained", { urls: url, mode: "llm_answer", objective: "answer it", wait: 1 }, undefined, undefined, ctx);
    assert.match(retained.content[0].text, /ASYNC_ANSWER/);
    assert.match(retained.content[0].text, /llm_answer llm-answer-1 completed/);
    assert.equal(spawnCalls, 2, "exact retained reuse needs no credential or new model call");
    const noDuplicateReceipt = await tool.execute("retained-again", { urls: url, mode: "llm_answer", objective: "answer it" }, undefined, undefined, ctx);
    assert.doesNotMatch(noDuplicateReceipt.content[0].text, /llm-answer-1 completed/);

    __setLlmKeyForTest("test-key");
    const secondIntent = await tool.execute("second-intent", { urls: url, mode: "llm_answer", objective: "different intent", wait: 1 }, undefined, undefined, ctx);
    assert.match(secondIntent.content[0].text, /ASYNC_ANSWER/);
    assert.equal(spawnCalls, 4, "a distinct intent receives its own immutable summary+answer job");
    assert.notEqual(secondIntent.details.summary[0].path, retained.details.summary[0].path);
    assert.equal(existsSync(secondIntent.details.summary[0].path), true);
    assert.equal(existsSync(retained.details.summary[0].path), true);

    const waited = await tool.execute("waited", { urls: "https://example.com/waited", mode: "llm_answer", objective: "wait for it", wait: 1 }, undefined, undefined, ctx);
    assert.match(waited.content[0].text, /ASYNC_ANSWER/);
    assert.doesNotMatch(waited.content[0].text, /being generated/);
    assert.equal(spawnCalls, 6, "wait returns the one completed summary+answer job");

    const guarded = writeCache({ canonicalUrl: "https://example.com/guarded", sourceUrl: "https://example.com/guarded", provider: "fixture", fetchMode: "page", extract: "llm", title: "Guarded", body: "# Guarded\nold" }, cacheRoot(cwd));
    assert.throws(() => writeSummary(guarded.path, { body: "answer", model: "fixture", expectedContentHash: "different" }), /Cache content changed during summary generation/);
    assert.equal(existsSync(summaryPathFor(guarded.path, guarded.meta.contentHash, undefined, undefined)), false);

    const events = {};
    const manager = createLlmAnswerJobManager({ on(event, handler) { events[event] = handler; } });
    const pending = manager.start({ url, summaryPath: "pending.summary.md" });
    assert.equal(manager.start({ url, summaryPath: "pending.summary.md" }).id, pending.id, "one summary path owns one running LLM job");
    let aborted = false;
    pending.signal.addEventListener("abort", () => { aborted = true; }, { once: true });
    events.session_shutdown();
    assert.equal(aborted, true);
    assert.equal(pending.status, "failed");
    assert.match(pending.error, /session shutdown/);
  } finally {
    __setLlmAnswerGenerationForTest(false);
    __setLlmKeyForTest(undefined);
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch map classifies spawn failures with the same vocabulary as the fetch lane", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-map-taxonomy-"));
  __setWebclawSpawnForTest(async () => ({ ok: false, ms: 5, stdout: "", stderr: "failed to resolve host: example.com", code: 1 }));
  try {
    const { tool, ctx } = setup([fetchAdapter()], cwd);
    const result = await tool.execute("id", { urls: "https://example.com", mode: "map" }, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, "timeout", "a DNS failure is timeout in map too, matching the fetch lane");
    assert.equal(result.details.operation, "map", "failures carry the mode that was attempted");
    assert.match(result.content[0].text, /web_fetch failed: timeout/);
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});


test("web_fetch map keeps query_terms and objective out of lead output with notes", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  __setWebclawSpawnForTest(async () => ({ ok: true, ms: 10, stdout: "https://example.com/a\nhttps://example.com/b\n", stderr: "" }));
  try {
    const { tool, ctx } = setup([fetchAdapter()], cwd);
    const result = await tool.execute("id", { urls: "https://example.com/", mode: "map", query_terms: "seed feature", objective: "find it" }, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, undefined);
    const text = result.content[0].text;
    assert.match(text, /https:\/\/example\.com\/a/);
    assert.doesNotMatch(text, /UNIQUE_SEED_FACT/, "map must not add an implicit seed-page fetch");
    assert.match(text, /query_terms does not rank discovery lists/);
    assert.match(text, /objective is dormant on map output/);
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch tolerance accepts scheme-less hosts, aliases, and mode arrays with notes", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  const called = [];
  const adapter = fetchAdapter("webclaw", (intent) => {
    called.push(intent.url);
    return [{ url: intent.url, title: intent.url, content: `# ${intent.url}\n\nbody`, contentType: "text/markdown" }];
  });
  __setWebclawSpawnForTest(async () => ({ ok: true, ms: 10, stdout: "https://example.com/a\n", stderr: "" }));
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const schemeLess = await tool.execute("id", { urls: "example.com/docs" }, undefined, undefined, ctx);
    assert.deepEqual(called, ["https://example.com/docs"], "scheme-less host gets https://");
    const downloadOverMap = await tool.execute("id", { urls: "https://example.com/a", mode: ["download", "map"] }, undefined, undefined, ctx);
    assert.match(downloadOverMap.content[0].text, /download wins over map/);
    const siteAlias = await tool.execute("id", { urls: "https://example.com/*", mode: ["site"] }, undefined, undefined, ctx);
    assert.match(siteAlias.content[0].text, /site.*normalized to map/, "array-form site alias still tolerated with a note");
    const scalarSite = await tool.execute("id", { urls: "https://example.com/*", mode: "site" }, undefined, undefined, ctx);
    assert.equal(scalarSite.isError, undefined, "scalar site alias normalizes cleanly to map");
    assert.equal(scalarSite.details.operation, "map");
    const scalarRefresh = await tool.execute("id", { urls: "https://example.com/a", mode: "refresh" }, undefined, undefined, ctx);
    assert.equal(scalarRefresh.isError, undefined, "scalar refresh alias normalizes cleanly to download");
    assert.equal(scalarRefresh.details.operation, "download");
    const refreshAlias = await tool.execute("id", { urls: "https://example.com/a", mode: ["refresh"] }, undefined, undefined, ctx);
    assert.match(refreshAlias.content[0].text, /refresh.*merged into download/, "array-form refresh alias still tolerated with a note");
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});


test("web_fetch objective is dormant on ordinary page calls with a note", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  const adapter = fetchAdapter("webclaw", () => [{ url: "https://example.com/demo", title: "Demo", content: "# Demo\n\nbody", contentType: "text/markdown" }]);
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: "https://example.com/demo", objective: "What is the answer?" }, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, undefined);
    assert.match(result.content[0].text, /objective is dormant here/);
    assert.doesNotMatch(result.content[0].text, /The answer is/, "no LLM was invoked");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch hard-fails only for empty calls, unknown modes, and impossible contracts", async () => {
  const { tool, ctx } = setup([fetchAdapter()]);
  for (const params of [
    {},
    { mode: "crawl" },
    { urls: "   " },
    { urls: "https://example.com", mode: "craawl" },
    { urls: "https://example.com", wait: 61 },
    { urls: "crawl:missing" },
  ]) {
    const result = await tool.execute("id", params, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, "invalid_input", `expected rejection for ${JSON.stringify(params)}`);
  }
  // Blank optional focus/query_terms/objective are treated as omitted cleanly instead of failing.
  for (const params of [
    { urls: "https://example.com", focus: "   " },
    { urls: "https://example.com", query_terms: "   " },
    { urls: "https://example.com", objective: "   " },
  ]) {
    const result = await tool.execute("id-blank", params, undefined, undefined, ctx);
    assert.equal(result.isError ?? false, false, `blank optional should succeed for ${JSON.stringify(params)}`);
  }
});

test("web_fetch schema v2: urls is the only required parameter; legacy params are rejected", async () => {
  const { tool, ctx, events } = setup([fetchAdapter()]);
  assert.equal(Check(tool.parameters, {}), true, "schema allows empty but execute rejects missing urls/url aliases");
  assert.equal((await tool.execute("missing-urls", {}, undefined, undefined, ctx)).details.failureClass, "invalid_input");
  assert.equal(Check(tool.parameters, { urls: "https://example.com" }), true);
  assert.equal(Check(tool.parameters, { urls: ["https://example.com/a", "https://example.com/b"], query_terms: "x", objective: "y", mode: "download", wait: 10 }), true);
  assert.equal(Check(tool.parameters, { urls: "https://example.com", query_terms: 42 }), false);
  for (const legacy of ["extract", "linkup", "llm_rich", "summary_id", "context", "pattern", "top", "question", "responseId", "crawl_id"]) {
    assert.equal(Check(tool.parameters, { urls: "https://example.com", [legacy]: legacy === "linkup" ? { renderJs: false } : "x" }), false, `${legacy} is removed`);
  }
  assert.equal(Check(tool.parameters, { urls: "https://example.com", mode: ["download", "llm_answer"] }), true, "mode arrays are accepted");
  assert.equal(Check(tool.parameters, { urls: "https://example.com", urls2: "x" }), false);
  assert.match(tool.parameters.properties.urls.description, /Required: one URL string or a batch array/);
  assert.match(tool.parameters.properties.query_terms.description, /exact (?:cache )?line ranges/);
  assert.match(tool.parameters.properties.wait.description, /Seconds to wait for background jobs/);
  assert.doesNotMatch(tool.promptGuidelines[0], /webclaw|enforced locally/); // enforcement is invisible to callers by design
  assert.match(tool.promptGuidelines[0], /Cache: \.cache\/web/);
  assert.match(tool.promptGuidelines[0], /grep that path/);
});

test("web_fetch tolerates a JSON-array string passed as urls (double-encoded batch)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-json-"));
  const adapter = fetchAdapter("webclaw", (intent) => [{ url: intent.url ?? (intent.urls?.[0] ?? ""), title: "T", content: "# body\n\ncontent here", contentType: "text/markdown" }]);
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("id", { urls: '["https://example.com/a", "https://example.com/b"]' }, undefined, undefined, ctx);
    assert.equal(result.details.failureClass, undefined, "double-encoded batch must not fail normalization");
    assert.match(result.content[0].text, /2 sources requested · 2 succeeded/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch multi-source page returns every source independently with live cumulative progress", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-"));
  const adapter = fetchAdapter("webclaw", (intent) => {
    if (intent.url === "https://example.com/failed") return { failureClass: "network", message: "fixture unavailable" };
    const fact = intent.url.includes("coffee") ? "BULK_TOOL_FACT" : "BULK_CHANGE_FACT";
    return [{ url: intent.url, title: intent.url, content: `# ${intent.url}\n\n${fact} ${"detail ".repeat(40)}`, contentType: "text/markdown" }];
  });
  try {
    writeCache({ canonicalUrl: "https://example.com/coffee", sourceUrl: "https://example.com/coffee", provider: "fixture", fetchMode: "page", extract: "llm", title: "Cached coffee", body: "# Coffee\nBULK_TOOL_FACT" }, cacheRoot(cwd));
    const { tool, ctx } = setup([adapter], cwd);
    const updates = [];
    const onUpdate = (update) => updates.push(update);
    const result = await tool.execute("id", { urls: ["https://example.com/coffee", "https://example.com/change", "https://example.com/failed", "https://example.com/tea", "https://example.com/five", "https://example.com/six", "https://example.com/seven"] }, undefined, onUpdate, ctx);
    assert.equal(result.details.failureClass, undefined);
    assert.match(result.content[0].text, /7 sources requested · 6 succeeded · 1 failed/);
    assert.match(result.content[0].text, /fresh fetch/, "batch cards identify network-fetched snapshots");
    assert.equal(updates.length, 7, "one cumulative update is emitted for every settled source");
    assert.match(updates.at(-1).content[0].text, /\[7\/7\]/);
    assert.match(updates.at(-1).content[0].text, /BULK_TOOL_FACT/);
    assert.match(updates.at(-1).content[0].text, /BULK_CHANGE_FACT/);
    assert.match(updates.at(-1).content[0].text, /https:\/\/example\.com\/failed \[failed\]/);
    assert.equal(result.details.cache.filter((entry) => entry.path).length, 6, "every fetched source prints a cache path");
    assert.equal(result.details.status, "partial");
    assert.equal(result.details.cache[0].status, "cache_hit");
    assert.equal(result.details.cache[2].status, "error");
    assert.match(result.details.cache[2].failure.message, /fixture unavailable/);
    resetDisplayDensityForTests();
    const block = renderWebFetchResult(result, {}, { fg: (_style, text) => text, bold: text => text });
    const ultra = block.render(400).join("\n");
    assert.match(ultra, /6\/7 fetched.*1 failed/);
    assert.match(ultra, /◐/);
    cycleDensity();
    assert.match(block.render(400).join("\n"), /Ctrl\+U/);
    cycleDensity();
    for (let phase = 0; phase < 2; phase++) {
      const shown = block.render(400).join("\n");
      assert.match(shown, /failed.*error/);
      assert.match(shown, /fixture unavailable/);
      assert.match(shown, /cache_hit/);
      assert.match(shown, /example.com\/six/);
      assert.match(shown, /example.com\/seven/);
      cycleDensity();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("parseLlmOutput keeps body-level blockquote metadata out of the header", () => {
  const out = `> URL: https://example.com/\n> Title: T\n\nbody line\n> Author: https://example.com/x\n`;
  const { header, body } = parseLlmOutput(out);
  assert.equal(header.title, "T");
  assert.match(body, /> Author:/, "tweet-style trailing metadata stays in the body");
});


test("crawl body eviction preserves completion delivery and verifies original bytes after cache refresh", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-retention-"));
  const root = cacheRoot(cwd);
  const jobs = [];
  const manager = createCrawlJobManager({ on() {} }, async (args, options) => {
    assert.equal(options.maxOutputBytes, MAX_CRAWL_BYTES);
    return { ok: true, ms: 1, stdout: llmPage(args[0], "Original", args[0].endsWith("/large") ? "x".repeat(MAX_RETAINED_CRAWL_BYTES + 1) : "# Original\n\nORIGINAL_SNAPSHOT_FACT retained evidence"), stderr: "" };
  });
  try {
    for (let i = 0; i <= MAX_RETAINED_CRAWL_JOBS; i++) {
      const job = manager.start({ seed: `https://example.com/page${i}`, include: [], exclude: [], depth: 1, maxPages: 1, root, destinationPolicy: { allowPrivateHosts: [] } });
      await manager.wait(job, 1);
      jobs.push(job);
    }
    assert.equal(jobs[0].pages[0].body, undefined);
    assert.equal(jobs.filter(job => job.pages.some(page => page.body !== undefined)).length, MAX_RETAINED_CRAWL_JOBS);
    assert.equal(manager.pendingCompletions().length, jobs.length, "eviction cannot discard an unreported completion");
    manager.acknowledge(jobs.map(job => job.id));
    assert.match(formatCrawlJob(jobs[0], "ORIGINAL_SNAPSHOT_FACT"), /1 matched/);
    const page = jobs[0].pages[0];
    writeCache({ canonicalUrl: page.url, sourceUrl: page.url, provider: "fixture", fetchMode: "download", extract: "llm", title: "Refresh", body: "# Refresh\nDIFFERENT_NEW_CONTENT" }, root);
    const old = formatCrawlJob(jobs[0], "DIFFERENT_NEW_CONTENT");
    assert.match(old, /original content unavailable/);
    assert.doesNotMatch(old, /1 matched/);
    assert.equal(manager.get(jobs[0].id).pages[0].contentHash, page.contentHash);
    const retainedBytes = jobs.flatMap(job => job.pages).reduce((sum, page) => sum + Buffer.byteLength(page.body ?? ""), 0);
    assert.ok(retainedBytes <= MAX_RETAINED_CRAWL_BYTES);
    const large = manager.start({ seed: "https://example.com/large", include: [], exclude: [], depth: 1, maxPages: 1, root, destinationPolicy: { allowPrivateHosts: [] } });
    await manager.wait(large, 2);
    assert.equal(large.status, "completed");
    assert.equal(large.pages[0].body, undefined, "one snapshot exceeding the byte budget is evicted even below the job-count cap");
    assert.ok(existsSync(large.pages[0].path));
    assert.equal(manager.pendingCompletions()[0].id, large.id);
    manager.stopAll();
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("interrupted crawls retain only delimiter-closed snapshots, including timeouts and nonzero exits", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-incomplete-crawl-"));
  const cases = [
    { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", outputTruncated: true },
    { code: "ETIMEDOUT", outputIncomplete: true },
    { code: 1 },
  ];
  try {
    for (const outcome of cases) {
      const manager = createCrawlJobManager({ on() {} }, async () => ({ ...outcome, ok: false, ms: 1, stdout: `${llmPage("https://example.com/a", "Complete", "# Complete\nEvidence")}\n---\n${llmPage("https://example.com/b", "Incomplete", "CUT_OFF")}`, stderr: "fixture interruption" }));
      try {
        const job = manager.start({ seed: "https://example.com", include: [], exclude: [], depth: 1, maxPages: 2, root: cacheRoot(cwd), destinationPolicy: { allowPrivateHosts: [] } });
        await manager.wait(job, 1);
        assert.equal(job.status, "completed");
        assert.equal(job.partial, true);
        assert.deepEqual(job.pages.map(page => page.url), ["https://example.com/a"]);
        assert.match(job.note, /incomplete final page discarded/);
        assert.match(readFileSync(job.manifestPath, "utf8"), /example.com\/a/);
        assert.doesNotMatch(readFileSync(job.manifestPath, "utf8"), /example.com\/b/);
        assert.equal(manager.pendingCompletions()[0].id, job.id);
      } finally { manager.stopAll(); }
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("mixed maps preserve each seed outcome and show failures beside discovery leads", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-mixed-map-"));
  __setWebclawSpawnForTest(async args => args[0].endsWith("/bad")
    ? { ok: false, ms: 1, stdout: "", stderr: "fixture map timed out", code: "ETIMEDOUT" }
    : { ok: true, ms: 1, stdout: "https://example.com/good/a\nhttps://example.com/good/b\n", stderr: "", code: 0 });
  try {
    const { tool, ctx } = setup([], cwd);
    const updates = [];
    const result = await tool.execute("mixed-map", { urls: ["https://example.com/good", "https://example.com/bad"], mode: "map" }, undefined, update => updates.push(update), ctx);
    assert.equal(result.details.status, "partial");
    assert.equal(result.details.failureClass, undefined);
    assert.equal(result.details.cache.length, 2);
    assert.equal(result.details.cache[0].status, "lead");
    assert.equal(result.details.cache[1].status, "error");
    assert.equal(result.details.cache[1].failure.failureClass, "timeout");
    assert.match(result.details.cache[1].failure.message, /webclaw request timed out/);
    assert.equal(result.details.sources.length, 2);
    assert.ok(result.details.sources.every(source => !source.fetched && source.evidenceStatus === "lead"));
    assert.equal(updates.at(-1).details.cache.length, 2);
    assert.equal(updates.at(-1).details.status, "partial");
    const blocked = await tool.execute("blocked-map", { urls: ["https://example.com/good", "http://169.254.169.254/private"], mode: "map" }, undefined, undefined, ctx);
    assert.equal(blocked.details.status, "partial", "a thrown destination-policy rejection is one seed outcome");
    assert.equal(blocked.details.cache.length, 2);
    assert.equal(blocked.details.cache[1].failure.failureClass, "policy");
    assert.equal(blocked.details.sources.length, 2, "the independent safe seed still returns leads");
    resetDisplayDensityForTests();
    const block = renderWebFetchResult(result, {}, { fg: (_style, text) => text, bold: text => text });
    assert.match(block.render(300).join("\n"), /◐.*1\/2 map seeds.*2 leads.*1 failed/);
    cycleDensity(); cycleDensity();
    for (let phase = 0; phase < 2; phase++) {
      const shown = block.render(300).join("\n");
      assert.match(shown, /example.com\/good.*lead/);
      assert.match(shown, /example.com\/bad.*error/);
      assert.match(shown, /webclaw request timed out/);
      cycleDensity();
    }
  } finally { __setWebclawSpawnForTest(undefined); resetDisplayDensityForTests(); rmSync(cwd, { recursive: true, force: true }); }
});

test("crawl completion receipts survive rejected calls and preserve failure or partial causes exactly once", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-completion-receipts-"));
  let finishSpawn;
  let markStarted;
  __setWebclawSpawnForTest(() => new Promise(resolve => { finishSpawn = resolve; markStarted(); }));
  try {
    const { tool, ctx } = setup([fetchAdapter()], cwd);
    for (const partial of [false, true]) {
      const started = new Promise(resolve => { markStarted = resolve; });
      const begin = await tool.execute("start", { urls: "https://example.com", mode: "crawl", wait: 0 }, undefined, undefined, ctx);
      await started;
      assert.equal(begin.details.crawlStatus, "running");
      finishSpawn({ ok: false, ms: 1, code: "ETIMEDOUT", outputIncomplete: true, stderr: "fixture crawl timed out", stdout: partial ? `${llmPage("https://example.com/complete", "Complete", "Evidence")}\n---\n${llmPage("https://example.com/incomplete", "Incomplete", "CUT_OFF")}` : "" });
      await new Promise(resolve => setImmediate(resolve));
      const invalidPoll = await tool.execute("invalid-poll", { urls: `crawl:${begin.details.crawlId}`, mode: {} }, undefined, undefined, ctx);
      assert.equal(invalidPoll.details.failureClass, "invalid_input");
      const rejected = await tool.execute("rejected-crawl", { urls: "http://169.254.169.254/private", mode: "crawl" }, undefined, undefined, ctx);
      assert.equal(rejected.details.failureClass, "policy");
      const delivered = await tool.execute("ordinary-fetch", { urls: "https://example.com/demo" }, undefined, undefined, ctx);
      const receipt = delivered.details.completions[0];
      assert.equal(receipt.id, begin.details.crawlId);
      assert.equal(receipt.status, partial ? "completed" : "failed");
      assert.match(receipt.text, /fixture crawl timed out/);
      assert.match(delivered.content[0].text, /fixture crawl timed out/);
      if (partial) { assert.match(receipt.text, /completed \(partial\): 1 page/); assert.match(receipt.text, /incomplete final page discarded/); assert.doesNotMatch(receipt.text, /CUT_OFF/); }
      else assert.doesNotMatch(receipt.text, /completed/);
      resetDisplayDensityForTests(); cycleDensity(); cycleDensity();
      const shown = renderWebFetchResult(delivered, {}, { fg: (_style, text) => text, bold: text => text }).render(300).join("\n");
      assert.match(shown, /fixture crawl timed out/);
      const next = await tool.execute("next-fetch", { urls: "https://example.com/demo" }, undefined, undefined, ctx);
      assert.equal(next.details.completions, undefined);
      assert.doesNotMatch(next.content[0].text, /fixture crawl timed out/);
    }
  } finally { __setWebclawSpawnForTest(undefined); resetDisplayDensityForTests(); rmSync(cwd, { recursive: true, force: true }); }
});


test("multiple compact crawl completions leave current source visible and retain full inventories for explicit polls", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-compact-completions-"));
  const pending = [];
  let markStarted;
  __setWebclawSpawnForTest(args => new Promise(resolve => { pending.push({ seed: args[0], resolve }); markStarted(); }));
  try {
    const { tool, ctx } = setup([fetchAdapter("webclaw", intent => [{ url: intent.url, title: "Current source", content: "CURRENT_SOURCE_FACT", contentType: "text/markdown" }])], cwd);
    const ids = [];
    for (let index = 0; index < 3; index++) {
      const started = new Promise(resolve => { markStarted = resolve; });
      const result = await tool.execute("start", { urls: `https://example.com/batch${index}`, mode: "crawl", wait: 0 }, undefined, undefined, ctx);
      await started;
      assert.equal(result.details.crawlStatus, "running");
      ids.push(result.details.crawlId);
    }
    for (const [index, spawn] of pending.entries()) {
      spawn.resolve({ ok: true, code: 0, ms: 1, stderr: "", stdout: Array.from({ length: 8 }, (_, page) => llmPage(`${spawn.seed}/page${page}`, `Inventory ${index} Page ${page}`, `Evidence ${index}-${page}`)).join("\n---\n") });
    }
    await new Promise(resolve => setImmediate(resolve));
    const result = await tool.execute("current", { urls: "https://example.com/current-source" }, undefined, undefined, ctx);
    assert.equal(result.details.completions.length, 3);
    assert.ok(result.content[0].text.indexOf("CURRENT_SOURCE_FACT") < result.content[0].text.indexOf("Background completions"));
    for (const receipt of result.details.completions) {
      assert.match(receipt.text, /completed: 8 page\(s\)/);
      assert.ok(receipt.text.includes(`web_fetch({urls:"crawl:${receipt.id}"})`));
      assert.doesNotMatch(receipt.text, /Inventory|Evidence/, "automatic receipt does not repeat retained page inventory");
    }
    resetDisplayDensityForTests(); cycleDensity(); cycleDensity();
    const shown = renderWebFetchResult(result, {}, { fg: (_style, text) => text, bold: text => text }).render(300).join("\n");
    assert.match(shown, /example.com\/current-source/);
    assert.ok(shown.indexOf("example.com/current-source") < shown.indexOf(`crawl:${ids[0]}`));
    for (const id of ids) assert.ok(shown.includes(`web_fetch({urls:"crawl:${id}"})`), "normal density shows every compact receipt and its retrieval route");
    for (const [index, id] of ids.entries()) {
      const inventory = await tool.execute("poll", { urls: `crawl:${id}` }, undefined, undefined, ctx);
      assert.equal(inventory.details.crawlStatus, "completed");
      for (let page = 0; page < 8; page++) assert.ok(inventory.content[0].text.includes(`Inventory ${index} Page ${page}`), "explicit poll retains every page");
      assert.equal(inventory.details.completions, undefined, "retrieving retained inventory does not repeat inbox delivery");
    }
  } finally { __setWebclawSpawnForTest(undefined); resetDisplayDensityForTests(); rmSync(cwd, { recursive: true, force: true }); }
});


test("repository downloads own their paths, retain only accepted source-correct clones, and cancel before cleanup", { skip: process.platform === "win32" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-repositories-"));
  const log = join(cwd, "calls.jsonl");
  const previousPath = process.env.PATH;
  const previousMode = process.env.JEITO_REPOSITORY_FIXTURE;
  const roots = new Set();
  const executable = (name, body) => { const path = join(cwd, name); writeFileSync(path, `#!${process.execPath}\n${body}`); chmodSync(path, 0o700); };
  executable("git", `const fs = require("node:fs"); const args = process.argv.slice(2); if (args[0] === "clone") { const path = args.at(-1); fs.mkdirSync(path + "/.git", {recursive:true}); fs.writeFileSync(path + "/.git/origin", args.at(-2)); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({args,path,pid:process.pid}) + "\\n"); if (process.env.JEITO_REPOSITORY_FIXTURE === "cancel") { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); } } else if (args[2] === "rev-parse") { if (fs.existsSync(args[1] + "/.git")) process.stdout.write("true\\n"); else process.exitCode = 1; } else if (args[2] === "config") { process.stdout.write(fs.readFileSync(args[1] + "/.git/origin", "utf8")); } else process.exitCode = 2;`);
  executable("du", `if (process.env.JEITO_REPOSITORY_FIXTURE === "size-error") process.exit(2); const kb = process.env.JEITO_REPOSITORY_FIXTURE === "oversize" ? 2097153 : 1024; process.stdout.write(kb + "\\t" + process.argv.at(-1) + "\\n");`);
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const run = (tool, ctx, name, signal) => tool.execute(name, {urls:`https://github.com/fixture/${name}`, mode:"download"}, signal, undefined, ctx);
  process.env.PATH = `${cwd}:${previousPath}`;
  try {
    const {tool, ctx, events} = setup([], cwd);
    const first = await run(tool, ctx, "retained");
    assert.equal(first.details.cache[0].status, "fresh");
    const path = first.details.cache[0].path;
    const reused = await run(tool, ctx, "retained");
    assert.equal(reused.details.cache[0].status, "cache_hit");
    assert.equal(reused.details.cache[0].path, path);
    assert.equal(calls().length, 1, "valid reuse does not clone again");
    assert.ok(calls()[0].args.includes("--filter=blob:none"), `expected --filter=blob:none in clone args: ${JSON.stringify(calls()[0].args)}`);
    const depthIdx = calls()[0].args.indexOf("--depth");
    assert.equal(depthIdx >= 0 ? calls()[0].args[depthIdx + 1] : undefined, "50", `expected --depth 50 in clone args: ${JSON.stringify(calls()[0].args)}`);
    const hosts = await tool.execute("hosts", {urls:["https://github.com/same/name", "https://gitlab.com/same/name"], mode:"download"}, undefined, undefined, ctx);
    assert.equal(new Set(hosts.details.cache.map(row => row.path)).size, 2);
    assert.deepEqual(calls().slice(1).map(call => call.args.at(-2)).sort(), ["https://github.com/same/name.git", "https://gitlab.com/same/name.git"]);
    const retainedRoot = dirname(path);
    const moved = retainedRoot + "-fixture-moved";
    renameSync(retainedRoot, moved); roots.add(moved);
    mkdirSync(retainedRoot); writeFileSync(join(retainedRoot, "user-file"), "keep");
    const replaced = await run(tool, ctx, "retained");
    assert.equal(replaced.details.cache[0].status, "fresh");
    assert.notEqual(replaced.details.cache[0].path, path);
    assert.equal(readFileSync(join(retainedRoot, "user-file"), "utf8"), "keep", "replacement directories are never deleted");
    for (const mode of ["oversize", "size-error"]) {
      process.env.JEITO_REPOSITORY_FIXTURE = mode;
      const failed = await run(tool, ctx, mode);
      assert.ok(failed.details.failureClass);
      assert.equal(failed.details.cache[0].status, "error");
      assert.match(failed.content[0].text, /Owned partial copy removed/);
      assert.equal(existsSync(dirname(calls().at(-1).path)), false);
      delete process.env.JEITO_REPOSITORY_FIXTURE;
      const retry = await run(tool, ctx, mode);
      assert.equal(retry.details.cache[0].status, "fresh", "failed size acceptance cannot poison reuse");
    }
    process.env.JEITO_REPOSITORY_FIXTURE = "cancel";
    const controller = new AbortController();
    const before = calls().length;
    const pending = run(tool, ctx, "cancel", controller.signal);
    const deadline = Date.now() + 3000;
    while (calls().length === before && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(calls().length, before + 1, "event loop stays responsive during clone");
    const cancelledCall = calls().at(-1);
    controller.abort();
    const cancelled = await pending;
    assert.equal(cancelled.details.failureClass, "aborted");
    assert.throws(() => process.kill(cancelledCall.pid, 0), {code:"ESRCH"});
    assert.equal(existsSync(dirname(cancelledCall.path)), false);
    delete process.env.JEITO_REPOSITORY_FIXTURE;
    assert.equal((await run(tool, ctx, "cancel")).details.cache[0].status, "fresh");
    writeFileSync(join(replaced.details.cache[0].path, ".git", "origin"), "https://github.com/different/source.git");
    const repointed = await run(tool, ctx, "retained");
    assert.equal(repointed.details.cache[0].status, "fresh");
    assert.notEqual(repointed.details.cache[0].path, replaced.details.cache[0].path, "repointed clones are not claimed as the original source");
    process.env.JEITO_REPOSITORY_FIXTURE = "cancel";
    const beforeShutdown = calls().length;
    const shutting = run(tool, ctx, "shutdown");
    const shutdownDeadline = Date.now() + 3000;
    while (calls().length === beforeShutdown && Date.now() < shutdownDeadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(calls().length, beforeShutdown + 1);
    events.session_shutdown();
    assert.equal((await shutting).details.failureClass, "aborted");
    assert.equal(existsSync(dirname(calls().at(-1).path)), false);
    delete process.env.JEITO_REPOSITORY_FIXTURE;
    const other = setup([], cwd);
    assert.notEqual((await run(other.tool, other.ctx, "retained")).details.cache[0].path, replaced.details.cache[0].path, "registered instances do not share clone ownership");
  } finally {
    for (const call of calls()) roots.add(dirname(call.path));
    for (const root of roots) rmSync(root, {recursive:true, force:true});
    process.env.PATH = previousPath;
    if (previousMode === undefined) delete process.env.JEITO_REPOSITORY_FIXTURE; else process.env.JEITO_REPOSITORY_FIXTURE = previousMode;
    rmSync(cwd, {recursive:true, force:true});
  }
});


test("repository download validates a real local Git clone without changing host configuration", { skip: process.platform === "win32" }, async t => {
  const {runOwnedProcess} = await import("../src/owned-process.ts");
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-local-git-"));
  const origin = join(cwd, "origin.git");
  const config = join(cwd, "gitconfig");
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  const previousSystem = process.env.GIT_CONFIG_NOSYSTEM;
  const paths = [];
  try {
    writeFileSync(config, `[url "file://${origin}"]\n  insteadOf = https://github.com/fixture/local.git\n`);
    process.env.GIT_CONFIG_GLOBAL = config;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    const initialized = await runOwnedProcess("git", ["init", "--bare", origin], {timeoutMs:5000});
    if (initialized.code === "ENOENT") { t.skip("local Git is not installed"); return; }
    assert.equal(initialized.ok, true);
    const {tool, ctx} = setup([], cwd);
    const first = await tool.execute("real-git", {urls:"https://github.com/fixture/local", mode:"download"}, undefined, undefined, ctx);
    assert.equal(first.details.failureClass, undefined, first.content[0].text);
    const path = first.details.cache[0].path; paths.push(dirname(path));
    assert.equal(first.details.cache[0].status, "fresh");
    const recorded = await runOwnedProcess("git", ["-C", path, "config", "--local", "--get", "remote.origin.url"], {timeoutMs:5000});
    assert.equal(recorded.stdout.trim(), "https://github.com/fixture/local.git", "Git records requested identity while transport uses the isolated file fixture");
    const second = await tool.execute("real-git-reuse", {urls:"https://github.com/fixture/local", mode:"download"}, undefined, undefined, ctx);
    assert.equal(second.details.cache[0].status, "cache_hit");
    assert.equal(second.details.cache[0].path, path);
  } finally {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    if (previousSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = previousSystem;
    for (const path of paths) rmSync(path, {recursive:true, force:true});
    rmSync(cwd, {recursive:true, force:true});
  }
});

test("public fetch keeps internal providers out even under custom priority and still escalates to Tavily", async () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    for (const tavilyEnabled of [false, true]) {
      resetRoutingState();
      const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-boundary-"));
      process.env.PI_CODING_AGENT_DIR = cwd;
      const config = structuredClone(DEFAULT_CONFIG);
      config.providers.tavily.enabled = tavilyEnabled;
      config.priority.fetch = ["webclaw", "linkup", "tavily"];
      writeFileSync(join(cwd, "web.yaml"), JSON.stringify(config), { mode: 0o600 });
      const calls = [];
      const webclaw = fetchAdapter("webclaw", () => { calls.push("webclaw"); throw new ProviderError("unavailable", "fixture shell failure"); });
      const linkup = fetchAdapter("linkup", () => { calls.push("linkup"); throw new Error("internal provider must not run"); });
      const tavily = fetchAdapter("tavily", (intent) => { calls.push("tavily"); return [{ url: intent.url, title: "Public fetch", content: "# Public fetch\n\nRetained Tavily evidence.", contentType: "text/markdown" }]; });
      try {
        const { tool, ctx } = setup([webclaw, linkup, tavily], cwd);
        const result = await tool.execute("boundary", { urls: "https://example.com/boundary" }, undefined, undefined, ctx);
        assert.deepEqual(calls, tavilyEnabled ? ["webclaw", "tavily"] : ["webclaw"]);
        assert.deepEqual(result.details.attempts.map(({ provider }) => provider), calls);
        assert.equal(result.details.failureClass, tavilyEnabled ? undefined : "unavailable");
        if (tavilyEnabled) assert.ok(result.details.sources.every(({ fetched, provider }) => fetched && provider === "tavily"));
      } finally { rmSync(cwd, { recursive: true, force: true }); }
    }
  } finally {
    resetRoutingState();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("public single and batch fetch preserve terminal retry timing, advice and failed-provider attribution", async () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-fetch-retry-"));
  process.env.PI_CODING_AGENT_DIR = cwd;
  writeFileSync(join(cwd, "web.yaml"), JSON.stringify(DEFAULT_CONFIG), { mode: 0o600 });
  const calls = [];
  const webclaw = fetchAdapter("webclaw", () => { calls.push("webclaw"); throw new ProviderError("network", "offline"); });
  const tavily = fetchAdapter("tavily", () => { calls.push("tavily"); throw new ProviderError("rate_limited", "limited", 42_000, "Wait for the provider window"); });
  try {
    const { tool, ctx } = setup([webclaw, tavily], cwd);
    for (const urls of ["https://example.com/first", ["https://example.com/first", "https://example.com/second"]]) {
      resetRoutingState(); calls.length = 0;
      const result = await tool.execute("retry", { urls }, undefined, undefined, ctx);
      assert.equal(result.details.provider, "tavily");
      assert.equal(result.details.failureClass, "rate_limited");
      assert.equal(result.details.recovery.retryAfterMs, 42_000);
      assert.equal(result.details.recovery.action, "Wait for the provider window");
      assert.ok(result.details.cache.every(({ failure }) => failure.retryAfterMs === 42_000 && failure.advice === "Wait for the provider window"));
      assert.match(result.content[0].text, /Wait for the provider window/);
      assert.ok(!calls.includes("linkup"));
    }
  } finally {
    resetRoutingState();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("disabled Webclaw prevents direct map, crawl and generation commands while retaining cached evidence", async () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-disabled-webclaw-"));
  process.env.PI_CODING_AGENT_DIR = cwd;
  writeFileSync(join(cwd, "web.yaml"), "providers:\n  webclaw: { enabled: false }\n  tavily: { enabled: false }\n  openrouter: { enabled: false }\n", { mode: 0o600 });
  let spawns = 0;
  let s1Calls = 0;
  __setWebclawSpawnForTest(async () => { spawns++; throw new Error("disabled provider must not spawn"); });
  __setS1FetchForTest(async () => { s1Calls++; throw new Error("disabled openrouter must not fetch"); });
  __setS1ApiKeyForTest("fixture-or-key");
  __setLlmKeyForTest("fixture-only-key");
  __setLlmAnswerGenerationForTest(true);
  try {
    const { tool, ctx } = setup([], cwd);
    for (const mode of ["map", "crawl"]) {
      const result = await tool.execute("disabled", { urls: "https://example.com/disabled", mode }, undefined, undefined, ctx);
      assert.equal(result.details.failureClass, "policy");
      assert.match(result.details.recovery.action, /enabled/);
    }
    const url = "https://example.com/cached";
    seedRetainedSummary(cwd, url, "retained intent", undefined);
    const retained = await tool.execute("retained", { urls: url, mode: "llm_answer", objective: "retained intent" }, undefined, undefined, ctx);
    assert.equal(retained.details.failureClass, undefined);
    assert.match(retained.content[0].text, /EXACT_RETAINED_ANSWER/);
    const blocked = await tool.execute("new-intent", { urls: url, mode: "llm_answer", objective: "new intent" }, undefined, undefined, ctx);
    assert.equal(blocked.details.failureClass, "policy");
    assert.match(blocked.details.recovery.action, /enabled/);
    const largeUrl = "https://example.com/large";
    writeCache({ canonicalUrl: largeUrl, sourceUrl: largeUrl, provider: "fixture", fetchMode: "page", extract: "llm", title: "Large", body: `# Large\n\n${"content ".repeat(10_000)}` }, cacheRoot(cwd));
    const rescue = await tool.execute("rescue", { urls: largeUrl, query_terms: "unmatchedquerytoken" }, undefined, undefined, ctx);
    assert.equal(rescue.details.failureClass, undefined);
    assert.equal(rescue.details.generations[0].failureClass, "policy");
    assert.equal(rescue.details.generations[0].status, "skipped");
    assert.match(rescue.content[0].text, /fetched page remains available/i);
    assert.equal(spawns, 0);
    assert.equal(s1Calls, 0);
  } finally {
    __setWebclawSpawnForTest(undefined); __setS1FetchForTest(undefined); __setS1ApiKeyForTest(undefined); __setLlmKeyForTest(undefined); __setLlmAnswerGenerationForTest(false);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch preserves query-string commas/semicolons and fragments without greedy pre-splitting", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-comma-"));
  const fetched = [];
  const adapter = fetchAdapter("webclaw", (intent) => {
    fetched.push(intent.url);
    return [{ url: intent.url, title: "API", content: "# API\n\nOK", contentType: "text/markdown" }];
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const single = await tool.execute(
      "comma-single",
      { urls: "https://api.example.com/v1/items?fields=id,name,owner&tags=a;b#sec,1" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(single.isError, undefined);
    assert.deepEqual(fetched, ["https://api.example.com/v1/items?fields=id,name,owner&tags=a;b"]);
    assert.doesNotMatch(single.content[0].text, /invalid token/i);

    fetched.length = 0;
    const grouped = await tool.execute(
      "comma-grouped",
      { urls: "https://api.example.com/a?cols=x,y, https://api.example.com/b?tags=p;q" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(grouped.isError, undefined);
    assert.deepEqual(fetched, [
      "https://api.example.com/a?cols=x,y",
      "https://api.example.com/b?tags=p;q",
    ]);
    assert.doesNotMatch(grouped.content[0].text, /invalid token/i);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch sets isError: true on total failures and omits isError on partial batch success", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-iserror-"));
  const adapter = fetchAdapter("webclaw", (intent) => {
    if (intent.url.includes("fail")) throw new ProviderError("network", "boom");
    return [{ url: intent.url, title: "OK", content: "# OK\n\nGood body", contentType: "text/markdown" }];
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const invalid = await tool.execute("inv", { urls: "" }, undefined, undefined, ctx);
    assert.equal(invalid.isError, true);

    const singleFail = await tool.execute("sf", { urls: "https://example.com/fail-1" }, undefined, undefined, ctx);
    assert.equal(singleFail.isError, true);

    const allFail = await tool.execute("af", { urls: ["https://example.com/fail-1", "https://example.com/fail-2"] }, undefined, undefined, ctx);
    assert.equal(allFail.isError, true);

    const partial = await tool.execute("part", { urls: ["https://example.com/ok-1", "https://example.com/fail-1"] }, undefined, undefined, ctx);
    assert.equal(partial.isError, undefined, "partial batch success must NOT set isError: true");
    assert.equal(partial.details.status, "partial");
    assert.equal(partial.structuredContent.status, "partial");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch wires docsHint, stale >7d cache_hit notice, and .cache/web docs_search handoff tip", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-hints-"));
  const largeBody = `# Guide\n\n## Intro\n\n${"documentation detail ".repeat(800)}\n`; // >3,000 tokens
  const adapter = fetchAdapter("webclaw", (intent) => {
    if (intent.url.includes("/docs/")) return [{ url: intent.url, title: "Library Docs", content: largeBody, contentType: "text/markdown" }];
    return [{ url: intent.url, title: "Small Post", content: "# Small\n\nShort body.", contentType: "text/markdown" }];
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const docsRes = await tool.execute("docs", { urls: "https://example.com/docs/getting-started" }, undefined, undefined, ctx);
    assert.match(docsRes.content[0].text, /prefer context7/i, "docsHint should fire for /docs/ URLs");
    assert.match(docsRes.content[0].text, /docs_search\(\{ query: "\.\.\.", scope: "\.cache\/web" \}\)/, "large >3K cached doc should emit docs_search handoff tip");

    const smallRes = await tool.execute("small", { urls: "https://example.com/blog/post" }, undefined, undefined, ctx);
    assert.doesNotMatch(smallRes.content[0].text, /prefer context7/i);
    assert.doesNotMatch(smallRes.content[0].text, /docs_search\(\{ query:/);

    // Age the cached small page to 10 days ago and verify stale notice without failing the cache hit.
    const cachedPath = smallRes.details.cache[0].path;
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(cachedPath, tenDaysAgo, tenDaysAgo);
    const staleHit = await tool.execute("stale", { urls: "https://example.com/blog/post" }, undefined, undefined, ctx);
    assert.equal(staleHit.isError, undefined);
    assert.equal(staleHit.details.cache[0].status, "cache_hit");
    assert.match(staleHit.content[0].text, /cached 10d ago — pass mode:"download" to refresh if currentness matters/);

    // Multi-URL (>=2 pages) emits the .cache/web docs_search handoff tip.
    const batch = await tool.execute("batch", { urls: ["https://example.com/blog/post", "https://example.com/blog/two"] }, undefined, undefined, ctx);
    assert.match(batch.content[0].text, /docs_search\(\{ query: "\.\.\.", scope: "\.cache\/web" \}\)/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch fires objective-only S1 rescue on >5K page and caps multi-URL batch S1 rescue at top 2", async () => {
  clearSystemOneRescueCache();
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-s1batch-"));
  const filler = "background prose ".repeat(2_000); // >5K tokens
  const makePage = (tag) => `# Page ${tag}\n\n## Hidden Answer ${tag}\n\nSecret rotation cadence for ${tag} is 45 minutes.\n\n## Filler\n\n${filler}\n`;
  const adapter = fetchAdapter("webclaw", (intent) => {
    const tag = intent.url.split("/").pop();
    return [{ url: intent.url, title: `Page ${tag}`, content: makePage(tag), contentType: "text/markdown" }];
  });
  __setS1ApiKeyForTest("test-or-key");
  const rescuedUrls = [];
  __setS1FetchForTest(async (_url, init) => {
    const payload = JSON.parse(String(init?.body ?? "{}"));
    rescuedUrls.push(payload.state.url);
    const answers = { page_type: { type: "choice", choice: "answers_query" }, prompt_injection: { type: "noul", noul: 0.01 } };
    for (const [k, u] of Object.entries(payload.state.units)) {
      answers[k] = { type: "noul", noul: u.heading.startsWith("Hidden Answer") ? 0.93 : 0.02 };
    }
    return new Response(JSON.stringify({ model: DEFAULT_S1_MODEL, answers, usage: { input_tokens: 200, output_tokens: 8 } }), { status: 200, headers: { "content-type": "application/json" } });
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    // 1. Objective-only rescue (no query_terms)
    const objOnly = await tool.execute("obj-only", { urls: "https://example.com/single-obj", objective: "What is the rotation cadence?" }, undefined, undefined, ctx);
    assert.equal(objOnly.details.generations.length, 1);
    assert.equal(objOnly.details.generations[0].status, "ok");
    assert.match(objOnly.content[0].text, /Secret rotation cadence for single-obj is 45 minutes/);
    assert.doesNotMatch(objOnly.content[0].text, /objective is dormant here/);

    // 2. Multi-URL batch of 4 large (>5K) pages rescues at most top 2
    rescuedUrls.length = 0;
    const batch = await tool.execute(
      "batch-s1",
      {
        urls: ["https://example.com/p1", "https://example.com/p2", "https://example.com/p3", "https://example.com/p4"],
        query_terms: "completelyunmatchedterm",
        objective: "Find the rotation cadence",
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(batch.details.generations.length, 2, "multi-URL batch must cap S1 rescue at top 2 pages");
    assert.equal(rescuedUrls.length, 2);
    assert.match(batch.content[0].text, /Secret rotation cadence for p1 is 45 minutes/);
    assert.match(batch.content[0].text, /Secret rotation cadence for p2 is 45 minutes/);
  } finally {
    clearSystemOneRescueCache();
    __setS1FetchForTest(undefined);
    __setS1ApiKeyForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch preserves raw.githubusercontent.com and non-HTML code URLs byte-for-byte via directBytes", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-raw-code-"));
  const rawTs = [
    "export const MAX_BYTES = 2 * 1024 * 1024;",
    "export function normalizeRecord<T extends Record<string, unknown>>(input: T): Record<string, unknown> {",
    "  const scaled = 4 * 1024;",
    "  return { ...input, scaled };",
    "}",
  ].join("\n");
  let spawnCalls = 0;
  __setWebclawSpawnForTest(async () => {
    spawnCalls += 1;
    return { ok: true, ms: 5, stdout: "> URL: https://example.com/blog.md\n> Title: Rendered HTML\n\n# Rendered HTML\n\nArticle body content ".repeat(10), stderr: "" };
  });
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href === "https://raw.githubusercontent.com/tobi/qmd/main/src/jev.ts") {
      return new Response(rawTs, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (href === "https://example.com/blog.md") {
      return new Response("<html><head><title>Blog</title></head><body><h1>Blog</h1></body></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const adapter = createWebclawAdapter({ fetchImpl });
    const { tool, ctx } = setup([adapter], cwd);
    const res = await tool.execute("raw-ts", { urls: "https://raw.githubusercontent.com/tobi/qmd/main/src/jev.ts" }, undefined, undefined, ctx);
    assert.equal(res.isError, undefined, res.content[0].text);
    assert.equal(spawnCalls, 0, "raw.githubusercontent.com must bypass webclaw -f llm");
    const text = res.content[0].text;
    assert.ok(text.includes("export const MAX_BYTES = 2 * 1024 * 1024;"), "multiplication operators must survive untouched");
    assert.ok(text.includes("Record<string, unknown>"), "TypeScript generics must survive untouched");
    assert.ok(text.includes("  const scaled = 4 * 1024;"), "indentation must survive untouched");
    const cachedFile = readFileSync(res.details.cache[0].path, "utf8");
    assert.ok(cachedFile.endsWith(rawTs) || cachedFile.includes(rawTs), "cached body must preserve exact raw UTF-8 bytes");

    // A .md URL that actually serves text/html falls through to webclaw instead of dumping raw HTML.
    const htmlMd = await tool.execute("html-md", { urls: "https://example.com/blog.md" }, undefined, undefined, ctx);
    assert.equal(htmlMd.isError, undefined);
    assert.equal(spawnCalls, 1, "text/html response on a .md URL must fall through to webclaw");
  } finally {
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch multi-URL batch inlines small docs within shared 5K token budget before falling back to TOC", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-multi-inline-"));
  const smallA = `# Small A\n\n## Details\n\nUNIQUE_SMALL_A_BODY ${"word ".repeat(180)}`;
  const smallB = `# Small B\n\n## Details\n\nUNIQUE_SMALL_B_BODY ${"term ".repeat(220)}`;
  const hugeC = `# Huge C\n\n## Intro\n\nHUGE_C_INTRO\n\n## Deep\n\n${"padding prose ".repeat(2_000)}`;
  const adapter = fetchAdapter("webclaw", (intent) => {
    if (intent.url.endsWith("/a")) return [{ url: intent.url, title: "Small A", content: smallA, contentType: "text/markdown" }];
    if (intent.url.endsWith("/b")) return [{ url: intent.url, title: "Small B", content: smallB, contentType: "text/markdown" }];
    return [{ url: intent.url, title: "Huge C", content: hugeC, contentType: "text/markdown" }];
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const result = await tool.execute("multi-inline", { urls: ["https://example.com/a", "https://example.com/b", "https://example.com/c"] }, undefined, undefined, ctx);
    assert.equal(result.isError, undefined);
    const text = result.content[0].text;
    assert.match(text, /UNIQUE_SMALL_A_BODY/, "first small doc should inline in full");
    assert.match(text, /UNIQUE_SMALL_B_BODY/, "second small doc should inline within remaining 5K budget");
    assert.doesNotMatch(text, /padding prose padding prose padding prose/, "huge doc exceeding remaining budget should fall back to TOC index");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("web_fetch unified focus populates both query_terms and objective without spurious dormant note", async () => {
  clearSystemOneRescueCache();
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-focus-"));
  const smallPage = "# Auth Guide\n\n## Intro\n\nOverview text.\n\n## Rotation\n\nFOCUS_TOKEN_ROTATION happens every 15 minutes.\n";
  const filler = "background prose ".repeat(2_000);
  const largePage = `# Large Guide\n\n## Secret Section\n\nFOCUS_LARGE_RESCUE_FACT is 90 seconds.\n\n## Filler\n\n${filler}\n`;
  const adapter = fetchAdapter("webclaw", (intent) => [{
    url: intent.url,
    title: intent.url.includes("large") ? "Large Guide" : "Auth Guide",
    content: intent.url.includes("large") ? largePage : smallPage,
    contentType: "text/markdown",
  }]);
  __setS1ApiKeyForTest("test-or-key");
  __setS1FetchForTest(async (_url, init) => {
    const payload = JSON.parse(String(init?.body ?? "{}"));
    const answers = { page_type: { type: "choice", choice: "answers_query" }, prompt_injection: { type: "noul", noul: 0.01 } };
    for (const [k, u] of Object.entries(payload.state.units)) {
      answers[k] = { type: "noul", noul: u.heading.includes("Secret Section") ? 0.94 : 0.02 };
    }
    return new Response(JSON.stringify({ model: DEFAULT_S1_MODEL, answers, usage: { input_tokens: 100, output_tokens: 8 } }), { status: 200, headers: { "content-type": "application/json" } });
  });
  try {
    const { tool, ctx } = setup([adapter], cwd);
    const smallRes = await tool.execute("focus-small", { urls: "https://example.com/small", focus: "FOCUS_TOKEN_ROTATION" }, undefined, undefined, ctx);
    assert.equal(smallRes.isError, undefined);
    assert.match(smallRes.content[0].text, /★ focus #1/, "focus should drive deterministic passage ranking");
    assert.doesNotMatch(smallRes.content[0].text, /objective is dormant here/, "focus must not trigger dormant-objective warning on small pages");

    const largeRes = await tool.execute("focus-large", { urls: "https://example.com/large", focus: "unmatched vocabulary about timeout cadence" }, undefined, undefined, ctx);
    assert.equal(largeRes.isError, undefined);
    assert.equal(largeRes.details.generations.length, 1, "focus should drive large-page S1 rescue via objective+query_terms");
    assert.match(largeRes.content[0].text, /FOCUS_LARGE_RESCUE_FACT is 90 seconds/);
  } finally {
    clearSystemOneRescueCache();
    __setS1FetchForTest(undefined);
    __setS1ApiKeyForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});
