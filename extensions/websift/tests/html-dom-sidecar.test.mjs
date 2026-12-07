// Stage 1D: Lossless .html cache sidecars + linkedom DOM/CSS $() query seam (html-dom.ts).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { createHtmlQueryHandle } from "../index.ts";
import { createWebclawAdapter } from "../src/adapters/webclaw.ts";
import { __setDestinationLookupForTest } from "../src/destination-policy.ts";
import { cacheRoot, htmlSidecarPath, MAX_HTML_SIDECAR_BYTES, readCache, writeCache } from "../src/fetch-cache.ts";
import { AdapterRegistry } from "../src/registry.ts";
import { FETCH_OUTPUT_SCHEMA } from "../src/structured-output.ts";
import { registerWebFetch } from "../src/tools/web-fetch.ts";
import { __setWebclawSpawnForTest, __setWebclawVersionForTest } from "../src/webclaw-spawn.ts";

const COMPLEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Acme Cloud Pricing &amp; API Limits</title>
  <meta property="og:title" content="Acme Cloud Pricing">
  <meta property="og:type" content="website">
  <meta property="og:image" content="https://acme.example/og.png">
  <meta name="twitter:card" content="summary_large_image">
  <style>.hidden { display: none; }</style>
  <script type="application/ld+json; charset=utf-8">
    {
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "Organization", "name": "Acme Cloud" },
        { "@type": "Product", "name": "Acme Pro", "offers": { "@type": "Offer", "price": "29", "priceCurrency": "USD" } }
      ]
    }
  </script>
  <script type="application/ld+json">
    <!--
    [
      { "@type": "FAQPage", "name": "Pricing FAQ" },
      { "@type": "BreadcrumbList", "numberOfItems": 2 }
    ]
    -->
  </script>
  <script type="application/ld+json">{ invalid json, </script>
</head>
<body>
  <main data-section="pricing" data-currency="USD">
    <h1>Acme Cloud Pricing</h1>
    <p class="echo">Echo token: supersecret9876</p>
    <table id="pricing-matrix">
      <caption>2026 Tier Comparison</caption>
      <thead>
        <tr>
          <th rowspan="2">Plan</th>
          <th colspan="2">Pricing</th>
          <th rowspan="2">Limits</th>
        </tr>
        <tr>
          <th>Monthly</th>
          <th>Annual</th>
        </tr>
      </thead>
      <tfoot>
        <tr><td colspan="4">All prices exclude VAT</td></tr>
      </tfoot>
      <tbody>
        <tr data-tier="starter">
          <td rowspan="2">Starter<br><span>Team</span></td>
          <td>$0</td>
          <td>$0</td>
          <td>10k req/day<table class="nested-note"><tr><td>inner-a</td><td>inner-b</td></tr></table></td>
        </tr>
        <tr data-tier="starter-addon">
          <td>+$10</td>
          <td>+$96</td>
          <td>100k req/day</td>
        </tr>
        <tr data-tier="pro">
          <td>Pro</td>
          <td>$29</td>
          <td>$290</td>
          <td>Unlimited</td>
        </tr>
      </tbody>
    </table>

    <table id="no-thead">
      <tr><th></th><th>Score</th><th>Score</th></tr>
      <tr><td>Alpha</td><td>95</td><td>98</td></tr>
    </table>

    <table id="headerless">
      <tr><td>k1</td><td>v1</td></tr>
      <tr><td>k2</td><td>v2</td></tr>
    </table>

    <table id="adversarial-span">
      <tr><th colspan="999999">Huge</th></tr>
      <tr><td rowspan="999999">Safe</td></tr>
    </table>

    <svg id="chart" viewBox="0 0 200 100" data-chart="latency">
      <g class="series" data-name="p99">
        <rect x="0" y="10" width="50" height="20"/>
        <text x="55" y="25">42ms</text>
      </g>
    </svg>
    <pre><code>line 1\n  line 2</code></pre>
  </main>
  <script>window.__BOOT__ = "should-not-leak-into-body-text";</script>
</body>
</html>`;

test("createHtmlQueryHandle supports jQuery-familiar $(), multi-row colspan/rowspan tables, JSON-LD, OG meta, and inline SVG", () => {
  const $ = createHtmlQueryHandle(COMPLEX_HTML);

  // Core selection primitives: length, iterator, map, filter, attr, attrs, html, text
  const ogTags = $('meta[property^="og:"]');
  assert.equal(ogTags.length, 3);
  const iterated = [];
  for (const el of ogTags) iterated.push([el.attr("property"), el.attr("content")]);
  assert.deepEqual(iterated, [
    ["og:title", "Acme Cloud Pricing"],
    ["og:type", "website"],
    ["og:image", "https://acme.example/og.png"],
  ]);
  assert.deepEqual(ogTags.map((el) => el.attr("property")), ["og:title", "og:type", "og:image"]);
  assert.equal(ogTags.filter((el) => el.attr("property") === "og:image").attr("content"), "https://acme.example/og.png");
  assert.equal(ogTags.filter('[property="og:type"]').attr("content"), "website");
  assert.deepEqual($("main").attrs(), { "data-section": "pricing", "data-currency": "USD" });
  assert.equal($.title(), "Acme Cloud Pricing & API Limits");
  assert.equal($.meta()["twitter:card"], "summary_large_image");
  assert.match($("h1").html(), /^Acme Cloud Pricing$/);
  assert.equal($("pre code").text(), "line 1\n  line 2");
  // Visible text skips inline <script>/<style> noise while explicit script selection preserves it.
  assert.ok(!$("body").text().includes("should-not-leak-into-body-text"));
  assert.ok($("body > script").text().includes("should-not-leak-into-body-text"));

  // Complex multi-row colspan + rowspan + tfoot-before-tbody + nested table isolation
  const [pricing] = $("#pricing-matrix").table();
  assert.ok(pricing);
  assert.equal(pricing.caption, "2026 Tier Comparison");
  assert.deepEqual(pricing.headers, ["Plan", "Pricing / Monthly", "Pricing / Annual", "Limits"]);
  assert.deepEqual(pricing.rows, [
    ["Starter Team", "$0", "$0", "10k req/day inner-a inner-b"],
    ["Starter Team", "+$10", "+$96", "100k req/day"],
    ["Pro", "$29", "$290", "Unlimited"],
    ["All prices exclude VAT", "All prices exclude VAT", "All prices exclude VAT", "All prices exclude VAT"],
  ]);
  assert.deepEqual(pricing.objects[2], {
    Plan: "Pro",
    "Pricing / Monthly": "$29",
    "Pricing / Annual": "$290",
    Limits: "Unlimited",
  });

  // Table without <thead> (leading all-<th> row), blank header fallback, duplicate header disambiguation
  const [noThead] = $("#no-thead").table();
  assert.deepEqual(noThead.headers, ["col_1", "Score", "Score_2"]);
  assert.deepEqual(noThead.objects, [{ col_1: "Alpha", Score: "95", Score_2: "98" }]);

  // Headerless table preserves rows honestly without fabricated headers
  const [headerless] = $("#headerless").table();
  assert.deepEqual(headerless.headers, []);
  assert.deepEqual(headerless.rows, [["k1", "v1"], ["k2", "v2"]]);
  assert.deepEqual(headerless.objects, []);

  // Adversarial huge colspan/rowspan is clamped safely without OOM
  const [safeSpan] = $("#adversarial-span").table();
  assert.equal(safeSpan.headers.length, 64);
  assert.equal(safeSpan.rows.length, 1);

  // JSON-LD extraction handles charset parameter, @graph, arrays, comments, and skips broken JSON
  const ld = $.jsonLd();
  assert.equal(ld.length, 3);
  assert.equal(ld[0]["@graph"][1].name, "Acme Pro");
  assert.equal(ld[1]["@type"], "FAQPage");
  assert.equal(ld[2]["@type"], "BreadcrumbList");
  assert.deepEqual($('script[type^="application/ld+json"]').jsonLd(), ld);

  // Inline SVG attributes & text
  assert.deepEqual($("#chart rect").attrs(), { x: "0", y: "10", width: "50", height: "20" });
  assert.equal($("#chart text").text(), "42ms");
});

test("createHtmlQueryHandle handles standalone SVG, RSS/Atom XML, HTML fragments, and empty input", () => {
  const $svg = createHtmlQueryHandle('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><g id="icon"><circle cx="32" cy="32" r="24" fill="#09f"/><text y="36">OK</text></g></svg>');
  assert.equal($svg("svg").attr("viewBox"), "0 0 64 64");
  assert.deepEqual($svg("circle").attrs(), { cx: "32", cy: "32", r: "24", fill: "#09f" });
  assert.equal($svg("g#icon text").text(), "OK");

  const $rss = createHtmlQueryHandle('<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Changelog</title><item><title>v2.0</title><link>https://acme.example/v2</link></item></channel></rss>');
  assert.equal($rss("channel > title").text(), "Changelog");
  assert.equal($rss("item link").text(), "https://acme.example/v2");

  const $frag = createHtmlQueryHandle('<div class="card" data-id="7"><span>Hi</span></div>');
  assert.equal($frag(".card").attr("data-id"), "7");
  assert.equal($frag(".card").text(), "Hi");

  const $empty = createHtmlQueryHandle("");
  assert.equal($empty("div").length, 0);
  assert.equal($empty("div").text(), "");
  assert.equal($empty("div").html(), "");
  assert.deepEqual($empty.table(), []);
  assert.deepEqual($empty.jsonLd(), []);
});

test("L3 live web_fetch persists secret-redacted .html sidecar, exposes htmlCachePath on fresh+cache-hit, guards integrity, and cleans stale sidecars", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-html-l3-"));
  let serverMode = "html";
  const server = createServer((_req, res) => {
    if (serverMode === "json") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, tier: "pro" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(COMPLEX_HTML);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  try {
    const tools = [];
    registerWebFetch({ registerTool(t) { tools.push(t); }, appendEntry() {}, on() {} }, new AdapterRegistry([createWebclawAdapter()]));
    const webFetch = tools[0];
    assert.ok(FETCH_OUTPUT_SCHEMA.properties.pages.items.properties.htmlCachePath);

    const url = `http://127.0.0.1:${address.port}/pricing?api_key=supersecret9876`;
    const fresh = await webFetch.execute("l3-fresh", { urls: url }, undefined, undefined, { cwd });
    assert.equal(fresh.isError, undefined, fresh.content[0].text);
    const page = fresh.structuredContent.pages[0];
    assert.ok(page.cachePath && page.cachePath.endsWith(".md"));
    assert.ok(page.htmlCachePath && page.htmlCachePath.endsWith(".html"));
    assert.equal(page.htmlCachePath, htmlSidecarPath(page.cachePath));
    assert.equal(basename(page.htmlCachePath, ".html"), basename(page.cachePath, ".md"));
    assert.equal(statSync(page.htmlCachePath).mode & 0o777, 0o600);
    assert.match(fresh.content[0].text, new RegExp(`HTML: ${page.htmlCachePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

    // Lossless DOM query over the persisted .html sidecar + secret redaction check
    const persistedHtml = readFileSync(page.htmlCachePath, "utf8");
    assert.ok(!persistedHtml.includes("supersecret9876"), "URL-carried secret must be redacted from .html sidecar");
    assert.ok(persistedHtml.includes("[redacted]"));
    const $disk = createHtmlQueryHandle(persistedHtml);
    assert.equal($disk("#pricing-matrix").table()[0].objects[2]["Pricing / Monthly"], "$29");
    assert.equal($disk.jsonLd().length, 3);
    assert.equal($disk.meta()["og:title"], "Acme Cloud Pricing");

    // Cache hit preserves htmlCachePath after hash verification
    const hit = await webFetch.execute("l3-hit", { urls: url }, undefined, undefined, { cwd });
    assert.equal(hit.structuredContent.pages[0].htmlCachePath, page.htmlCachePath);

    // Tampering with .html invalidates the sidecar pointer cleanly without breaking .md cache reads
    writeFileSync(page.htmlCachePath, persistedHtml + "<!-- tampered -->");
    const tampered = await webFetch.execute("l3-tampered", { urls: url }, undefined, undefined, { cwd });
    assert.equal(tampered.structuredContent.pages[0].cachePath, page.cachePath);
    assert.equal(tampered.structuredContent.pages[0].htmlCachePath, undefined);

    // Refreshing to a non-HTML JSON response removes the stale .html sidecar
    serverMode = "json";
    const refreshed = await webFetch.execute("l3-json", { urls: url, mode: "download" }, undefined, undefined, { cwd });
    assert.ok(refreshed.structuredContent.pages[0].cachePath.endsWith(".json"));
    assert.equal(refreshed.structuredContent.pages[0].htmlCachePath, undefined);
    assert.equal(existsSync(page.htmlCachePath), false, "stale .html sidecar must be unlinked on non-HTML refresh");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("writeCache enforces the 8 MB HTML sidecar cap cleanly without breaking Markdown caching", () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-html-cap-"));
  try {
    const root = cacheRoot(cwd);
    const oversized = `<html><body>${"a".repeat(MAX_HTML_SIDECAR_BYTES + 128)}</body></html>`;
    const entry = writeCache({
      canonicalUrl: "https://example.com/huge",
      sourceUrl: "https://example.com/huge",
      provider: "webclaw",
      fetchMode: "page",
      extract: "llm",
      title: "Huge Page",
      body: "# Huge Page\n\nSummary body.",
      rawHtml: oversized,
    }, root);
    assert.equal(entry.htmlPath, undefined, "oversized HTML must not be persisted");
    assert.equal(existsSync(htmlSidecarPath(entry.path)), false);
    assert.equal(readCache("https://example.com/huge", "llm", root)?.htmlPath, undefined);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("webclaw public lane captures rawHtml in parallel when fetchImpl is present and degrades gracefully on non-HTML or 403", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-html-public-"));
  __setDestinationLookupForTest(async () => [{ address: "93.184.216.34", family: 4 }]);
  __setWebclawVersionForTest(async () => "webclaw 0.7.5");
  __setWebclawSpawnForTest(async (args) => ({
    ok: true,
    ms: 10,
    stdout: `> URL: ${args[0]}\n> Title: Public Pricing\n\n# Public Pricing\n\n${"Markdown prose ".repeat(20)}`,
    stderr: "",
  }));
  const fetchImpl = async (input) => {
    const href = String(input);
    if (href.includes("/ok")) {
      return new Response(COMPLEX_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (href.includes("/forbidden")) {
      return new Response("blocked", { status: 403, headers: { "content-type": "text/html" } });
    }
    return new Response("plain", { status: 200, headers: { "content-type": "text/plain" } });
  };
  try {
    const tools = [];
    registerWebFetch({ registerTool(t) { tools.push(t); }, appendEntry() {}, on() {} }, new AdapterRegistry([createWebclawAdapter({ fetchImpl })]));
    const webFetch = tools[0];

    const okRes = await webFetch.execute("pub-ok", { urls: "https://example.com/ok" }, undefined, undefined, { cwd });
    assert.equal(okRes.isError, undefined);
    const okHtml = okRes.structuredContent.pages[0].htmlCachePath;
    assert.ok(okHtml && existsSync(okHtml));
    assert.match(okRes.content[0].text, /DOM:\s+5 table\(s\),\s+3 JSON-LD block\(s\)\s*->\s*wf\.tables\(\)\s*\/\s*wf\.jsonLd\(\)/);
    assert.equal(createHtmlQueryHandle(readFileSync(okHtml, "utf8"))("#pricing-matrix").table()[0].headers[1], "Pricing / Monthly");

    const blockedRes = await webFetch.execute("pub-403", { urls: "https://example.com/forbidden" }, undefined, undefined, { cwd });
    assert.equal(blockedRes.isError, undefined, "403 on sidecar must not fail web_fetch");
    assert.equal(blockedRes.structuredContent.pages[0].htmlCachePath, undefined);

    const plainRes = await webFetch.execute("pub-plain", { urls: "https://example.com/plain" }, undefined, undefined, { cwd });
    assert.equal(plainRes.isError, undefined);
    assert.equal(plainRes.structuredContent.pages[0].htmlCachePath, undefined);
  } finally {
    __setDestinationLookupForTest(undefined);
    __setWebclawVersionForTest(undefined);
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1-11b: webclaw directBytes enforces Content-Length precheck and streaming getReader() byte cap BEFORE buffering", async () => {
  __setDestinationLookupForTest(async () => [{ address: "93.184.216.34", family: 4 }]);
  try {
    // 1. Content-Length precheck cancels stream before reading body
    let precheckCancelled = false;
    const adapterPrecheck = createWebclawAdapter({
      responseBytes: 1024,
      fetchImpl: async () => {
        const body = new ReadableStream({
          pull() {},
          cancel() { precheckCancelled = true; },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json", "content-length": "5000" },
        });
      },
    });
    await assert.rejects(
      () => adapterPrecheck.fetch({ urls: ["https://direct-cap-test.example.invalid/huge.json"] }, { timeoutMs: 2_000 }),
      /responseBytes cap/i,
    );
    assert.equal(precheckCancelled, true, "oversized Content-Length must cancel body stream before buffering");

    // 2. Chunked stream without Content-Length aborts as soon as streamed bytes exceed responseBytes
    let chunksPulled = 0;
    let streamCancelled = false;
    const adapterStream = createWebclawAdapter({
      responseBytes: 1024,
      fetchImpl: async () => {
        const body = new ReadableStream({
          pull(controller) {
            chunksPulled += 1;
            controller.enqueue(new Uint8Array(600).fill(65));
          },
          cancel() { streamCancelled = true; },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await assert.rejects(
      () => adapterStream.fetch({ urls: ["https://direct-cap-test.example.invalid/chunked-huge.json"] }, { timeoutMs: 2_000 }),
      /responseBytes cap/i,
    );
    assert.equal(streamCancelled, true, "chunked stream exceeding responseBytes must cancel reader immediately");
    assert.ok(chunksPulled <= 3, `must stop pulling chunks immediately past cap (pulled ${chunksPulled})`);
  } finally {
    __setDestinationLookupForTest(undefined);
  }
});

test("HtmlQueryHandle.hydration() extracts __NEXT_DATA__, application/json, __NUXT__/__NUXT_DATA__, and Next.js __next_f flight chunks + surfaces hydration cue in web_fetch sidecars", async () => {
  const ssrHtml = `<!doctype html>
<html>
<head>
  <title>SSR Shop</title>
  <script type="application/ld+json">{"@type":"WebPage","name":"SSR Shop"}</script>
  <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"sku":"PRO-42","price":2900}},"page":"/pricing"}</script>
  <script id="boot-config" type="application/json">{"region":"eu-west","flags":{"ssr":true}}</script>
  <script id="__NUXT_DATA__" type="application/json">[{"user":"ada"},1]</script>
  <script>window.__NUXT__ = {"state":{"cartCount":3},"serverRendered":true};</script>
  <script>self.__next_f=self.__next_f||[];self.__next_f.push([1,"1:{\\"tier\\":\\"enterprise\\",\\"seats\\":50}\\n2:[\\"$\\",\\"section\\",null,{\\"title\\":\\"Enterprise\\"}]\\n"]);</script>
  <script>self.__next_f.push([1,"{\\"directJson\\":true,\\"limit\\":1000}"]);</script>
</head>
<body><h1>SSR Shop</h1></body>
</html>`;

  const $ = createHtmlQueryHandle(ssrHtml);
  const blocks = $.hydration();
  assert.equal(blocks.length, 6, `expected 6 hydration blocks, got ${JSON.stringify(blocks)}`);
  assert.equal(blocks[0].kind, "next_data");
  assert.equal(blocks[0].id, "__NEXT_DATA__");
  assert.equal(blocks[0].data.props.pageProps.sku, "PRO-42");

  assert.equal(blocks[1].kind, "application_json");
  assert.equal(blocks[1].id, "boot-config");
  assert.equal(blocks[1].data.region, "eu-west");

  assert.equal(blocks[2].kind, "nuxt");
  assert.equal(blocks[2].id, "__NUXT_DATA__");
  assert.deepEqual(blocks[2].data, [{ user: "ada" }, 1]);

  assert.equal(blocks[3].kind, "nuxt");
  assert.equal(blocks[3].data.state.cartCount, 3);

  assert.equal(blocks[4].kind, "next_flight");
  assert.equal(blocks[4].data["1"].tier, "enterprise");
  assert.equal(blocks[4].data["2"][3].title, "Enterprise");

  assert.equal(blocks[5].kind, "next_flight");
  assert.equal(blocks[5].data.directJson, true);

  // Must NOT duplicate JSON-LD inside hydration()
  assert.ok(blocks.every((b) => b.data?.["@type"] !== "WebPage"));

  // Verify web_fetch sidecar metadata + DOM cue surfaces available hydration blocks
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-hydration-"));
  __setDestinationLookupForTest(async () => [{ address: "93.184.216.34", family: 4 }]);
  __setWebclawVersionForTest(async () => "webclaw 0.7.5");
  __setWebclawSpawnForTest(async (args) => ({
    ok: true,
    ms: 10,
    stdout: `> URL: ${args[0]}\n> Title: SSR Shop\n\n# SSR Shop\n\nRendered content.`,
    stderr: "",
  }));
  const fetchImpl = async () => new Response(ssrHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  try {
    const tools = [];
    registerWebFetch({ registerTool(t) { tools.push(t); }, appendEntry() {}, on() {} }, new AdapterRegistry([createWebclawAdapter({ fetchImpl })]));
    const res = await tools[0].execute("ssr-1", { urls: "https://example.com/ssr" }, undefined, undefined, { cwd });
    assert.equal(res.isError, undefined);
    assert.match(res.content[0].text, /6 hydration block\(s\) \[next_data, application_json, nuxt, next_flight\].*wf\.hydration\(\)/);
    const cacheFile = res.structuredContent.pages[0].cachePath;
    const metaJson = JSON.parse(readFileSync(`${cacheFile}.meta.json`, "utf8"));
    assert.equal(metaJson.hydrationCount, 6);
    assert.deepEqual(metaJson.hydrationKinds, ["next_data", "application_json", "nuxt", "next_flight"]);
  } finally {
    __setDestinationLookupForTest(undefined);
    __setWebclawVersionForTest(undefined);
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});
