// Decision protected: V5 Iteration 8A Logical Section Engine — table-safe & fence-safe
// sub-splitting, ATX H1-H6 + setext heading recognition, conservative deterministic chrome
// classification with immutable cache preservation, compact liquid/d1.2 payloads with
// adaptive relevance + neighbor continuity selection, and query-selective verbatim section
// delivery across both substantial <5K and >5K pages with lossless cache-line footers.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry } from "../src/registry.ts";
import { __setDestinationLookupForTest } from "../src/destination-policy.ts";
import { __setWebclawVersionForTest } from "../src/webclaw-spawn.ts";
import { registerWebFetch } from "../src/tools/web-fetch.ts";
import { estimateTokens } from "../src/fetch-cache.ts";
import {
  headingNav,
  queryMatchesChrome,
  splitRankedUnits,
  SUB_CHARS,
} from "../src/section-rank.ts";
import {
  __setS1ApiKeyForTest,
  __setS1FetchForTest,
  clearSystemOneRescueCache,
  DEFAULT_S1_MODEL,
  runSystemOnePageRescue,
  selectAdaptiveUnits,
} from "../src/s1-rescue.ts";

__setDestinationLookupForTest(async () => [{ address: "8.8.8.8", family: 4 }]);
__setWebclawVersionForTest(async () => "webclaw 0.6.16");
test.after(() => {
  __setDestinationLookupForTest(undefined);
  __setWebclawVersionForTest(undefined);
});

function setup(content, url = "https://example.com/guide", title = "Guide") {
  const tools = [];
  const pi = {
    registerTool(tool) { tools.push(tool); },
    appendEntry() {},
    on() {},
  };
  const adapter = {
    capability: {
      id: "webclaw",
      operations: ["fetch"],
      credentials: [],
      strengths: ["webclaw"],
      returns: ["content"],
      timeoutMs: 1000,
      concurrency: 1,
      fallbackEligible: true,
      provenance: "test",
    },
    async fetch(intent) {
      return [{ url: intent.url ?? url, title, content, contentType: "text/markdown" }];
    },
  };
  registerWebFetch(pi, new AdapterRegistry([adapter]));
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-lse-"));
  const ctx = { cwd, sessionManager: { getBranch: () => [] } };
  return { tool: tools[0], ctx, cwd };
}

test("splitRankedUnits and headingNav recognize ATX H1-H6 and setext ===/--- headings outside code fences", () => {
  const body = [
    "Main Title",
    "==========",
    "",
    "Root overview text.",
    "",
    "Configuration",
    "-------------",
    "",
    "```md",
    "Fake Setext",
    "-----------",
    "###### Fake H6 Inside Fence",
    "```",
    "",
    "---",
    "",
    "###### Deep Option Detail",
    "",
    "Set maxRetries to 4 for deterministic backoff.",
  ].join("\n");

  const nav = headingNav(body, 6);
  assert.deepEqual(nav, [
    { level: 1, text: "Main Title", line: 1 },
    { level: 2, text: "Configuration", line: 6 },
    { level: 6, text: "Deep Option Detail", line: 17 },
  ]);

  const units = splitRankedUnits(body);
  assert.deepEqual(
    units.map((u) => ({ heading: u.heading, headingLine: u.headingLine })),
    [
      { heading: "Main Title", headingLine: 1 },
      { heading: "Configuration", headingLine: 6 },
      { heading: "Deep Option Detail", headingLine: 17 },
    ],
  );
  const bodyLines = body.split("\n");
  for (const u of units) {
    assert.equal(u.text, bodyLines.slice(u.startLine - 1, u.endLine).join("\n").trim());
  }
});

test("table-safe and fence-safe sub-splitting never slices mid-Markdown-table or mid-code-fence and preserves exact 1-based line numbers", () => {
  assert.equal(SUB_CHARS, 2_400);
  const intro = "Introductory specification paragraph explaining rate-limit quotas. ".repeat(14).trim();
  const tableRows = [
    "| Endpoint | Tier | Limit | Burst | Window | Notes |",
    "| --- | --- | --- | --- | --- | --- |",
    ...Array.from({ length: 32 }, (_, i) => `| /v2/resource-${i + 1} | enterprise | ${(i + 1) * 100} | ${(i + 1) * 20} | 60s | TABLE_ROW_MARKER_${i + 1} deterministic quota detail |`),
  ];
  assert.ok(tableRows.join("\n").length > SUB_CHARS, "table fixture must exceed SUB_CHARS to exercise atomic preservation");

  const fenceLines = [
    "```ts",
    ...Array.from({ length: 42 }, (_, i) => `export const CODE_LINE_${i + 1} = "${"v".repeat(52)}"; // fence row ${i + 1}`),
    "```",
  ];
  assert.ok(fenceLines.join("\n").length > SUB_CHARS, "code fence fixture must exceed SUB_CHARS to exercise atomic preservation");

  const body = [
    "# API Limits",
    "",
    "## Quota Matrix",
    "",
    intro,
    "",
    ...tableRows,
    "",
    "Post-table verification summary paragraph.",
    "",
    ...fenceLines,
    "",
    "## Closing",
    "",
    "Final notes.",
  ].join("\n");

  const bodyLines = body.split("\n");
  const units = splitRankedUnits(body);

  // Table must appear intact inside a single unit (never sliced mid-table).
  const tableUnits = units.filter((u) => u.text.includes("TABLE_ROW_MARKER_"));
  assert.equal(tableUnits.length, 1, `expected entire Markdown table in 1 atomic unit, got ${tableUnits.length}`);
  assert.match(tableUnits[0].text, /\| Endpoint \| Tier \| Limit \|/);
  assert.match(tableUnits[0].text, /TABLE_ROW_MARKER_1 /);
  assert.match(tableUnits[0].text, /TABLE_ROW_MARKER_32 /);

  // Code fence must appear intact inside a single unit (never sliced mid-fence).
  const fenceUnits = units.filter((u) => u.text.includes("CODE_LINE_"));
  assert.equal(fenceUnits.length, 1, `expected entire code fence in 1 atomic unit, got ${fenceUnits.length}`);
  assert.ok(fenceUnits[0].text.startsWith("```ts"));
  assert.ok(fenceUnits[0].text.endsWith("```"));
  assert.match(fenceUnits[0].text, /CODE_LINE_1 /);
  assert.match(fenceUnits[0].text, /CODE_LINE_42 /);

  // Every unit's 1-based startLine..endLine slices verbatim from the original body.
  for (const unit of units) {
    const sliced = bodyLines.slice(unit.startLine - 1, unit.endLine).join("\n").trim();
    assert.equal(unit.text, sliced, `exact 1-based slice mismatch on lines ${unit.startLine}-${unit.endLine}`);
  }
});

test("deterministic chrome tagging strips boilerplate from plain fetch with lossless cache-line footer while sparing real technical prose", async () => {
  const body = [
    "[Skip to content](#main)",
    "[Home](https://example.com) | [Docs](https://example.com/docs) | [API](https://example.com/api)",
    "",
    "# HTML Guide",
    "",
    "## Links",
    "",
    "In HTML, the anchor element creates hyperlinks using the href attribute to navigate across documents and fragments.",
    "Always provide descriptive anchor text for screen readers and keyboard navigation.",
    "",
    "## Structured Data",
    "",
    "Rust structs group related fields together with predictable compile-time layout and zero runtime overhead.",
    "",
    "## Sidebar Navigation",
    "",
    "- [Overview](https://example.com/overview)",
    "- [Quickstart](https://example.com/quickstart)",
    "- [CLI Reference](https://example.com/cli)",
    "- [SDKs](https://example.com/sdks)",
    "- [Pricing](https://example.com/pricing)",
    "- [Status](https://example.com/status)",
    "",
    "## Cookie Notice",
    "",
    "We use cookies to personalize ads. Accept all cookies or manage cookie preferences.",
    "",
    "## Links",
    "",
    "- [Home](https://example.com/)",
    "- [Privacy](https://example.com/privacy)",
    "- [Terms](https://example.com/terms)",
    "",
    "## Structured Data",
    "",
    "```json",
    '{"@context":"https://schema.org","@type":"TechArticle","headline":"HTML Guide"}',
    "```",
  ].join("\n");

  const units = splitRankedUnits(body);
  // Pre-H1 skip-to-content preamble -> nav
  assert.equal(units[0].chrome, "nav");
  // Real prose `## Links` and `## Structured Data` -> null (high precision, zero false positives!)
  const realLinks = units.find((u) => u.heading === "Links" && u.text.includes("anchor element"));
  const realStruct = units.find((u) => u.heading === "Structured Data" && u.text.includes("Rust structs"));
  assert.equal(realLinks?.chrome, null, "real prose section about HTML links must NOT be tagged as chrome");
  assert.equal(realStruct?.chrome, null, "real prose section about Rust structs must NOT be tagged as chrome");
  // Nav menu, cookie banner, trailing webclaw Links + Structured Data -> chrome
  const navMenu = units.find((u) => u.heading === "Sidebar Navigation");
  const cookieBanner = units.find((u) => u.heading === "Cookie Notice");
  const trailingLinks = units.find((u) => u.heading === "Links" && u.text.includes("example.com/privacy"));
  const trailingJsonLd = units.find((u) => u.heading === "Structured Data" && u.text.includes("schema.org"));
  assert.equal(navMenu?.chrome, "nav");
  assert.equal(cookieBanner?.chrome, "banner");
  assert.equal(trailingLinks?.chrome, "appendix");
  assert.equal(trailingJsonLd?.chrome, "appendix");

  // Query explicitly asking for JSON-LD / structured data matches the chrome appendix.
  assert.equal(queryMatchesChrome(trailingJsonLd, "structured data json-ld"), true);
  assert.equal(queryMatchesChrome(trailingLinks, "rust struct layout"), false);

  // Plain web_fetch strips chrome from rendered output, preserves exact bytes in .cache/web/...,
  // and prints exact dereferenceable Lstart-end ranges in the footer.
  const { tool, ctx, cwd } = setup(body, "https://example.com/html-guide", "HTML Guide");
  try {
    const res = await tool.execute("plain-chrome", { urls: "https://example.com/html-guide" }, undefined, undefined, ctx);
    assert.equal(res.isError, undefined);
    const rendered = res.content[0].text;
    assert.match(rendered, /anchor element creates hyperlinks/);
    assert.match(rendered, /Rust structs group related fields/);
    assert.doesNotMatch(rendered, /schema\.org/, "trailing JSON-LD boilerplate must be stripped from rendered view");
    assert.doesNotMatch(rendered, /example\.com\/privacy/, "trailing Links boilerplate must be stripped from rendered view");
    assert.doesNotMatch(rendered, /Accept all cookies/, "cookie banner must be stripped from rendered view");
    assert.match(rendered, /Omitted boilerplate \(recoverable from Cache\):/);

    // Immutable Cache Rule: cached file on disk retains 100% of original bytes!
    const cachePath = res.details.cache[0].path;
    const diskText = readFileSync(cachePath, "utf8");
    assert.ok(diskText.includes("schema.org"), "cache file must remain 100% immutable");
    assert.ok(diskText.includes("example.com/privacy"), "cache file must remain 100% immutable");

    // Verify exact 1-based cache line ranges in the footer slice directly back to the boilerplate!
    const diskLines = diskText.split("\n");
    const sdRange = /## Structured Data \(L(\d+)-(\d+)\)/.exec(rendered);
    assert.ok(sdRange, `expected Structured Data cache line range in footer:\n${rendered}`);
    const slicedSd = diskLines.slice(Number(sdRange[1]) - 1, Number(sdRange[2])).join("\n");
    assert.match(slicedSd, /## Structured Data/);
    assert.match(slicedSd, /schema\.org/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("s1-rescue strips chrome before evaluation, uses compact state.rubric+state.intent payload, and applies adaptive neighbor continuity within token budget", async () => {
  clearSystemOneRescueCache();
  const body = [
    "# Engine Docs",
    "",
    "## Background",
    "",
    "Introductory context about the worker pool.",
    "",
    "## Circuit Breaker Explanation",
    "",
    "The circuit breaker opens after 5 consecutive upstream failures and half-opens after 30s.",
    "",
    "## Circuit Breaker Code Example",
    "",
    "```ts",
    "const breaker = new CircuitBreaker({ failureThreshold: 5, resetMs: 30_000 });",
    "```",
    "",
    "## Billing",
    "",
    "Invoices are generated on the first of each month.",
    "",
    "## Links",
    "",
    "- [Home](https://example.com/)",
    "- [Docs](https://example.com/docs)",
    "- [Status](https://example.com/status)",
    "",
    "## Structured Data",
    "",
    '{"@context":"https://schema.org","@type":"TechArticle"}',
  ].join("\n");

  let capturedPayload = null;
  const result = await runSystemOnePageRescue({
    body,
    bodyStartLine: 12,
    cachePath: ".cache/web/example.com/engine.md",
    url: "https://example.com/engine",
    contentHash: "1".repeat(64),
    queryTerms: "breaker threshold",
    objective: "How is the circuit breaker configured?",
    selectionMode: "adaptive",
    maxOutputTokens: 3_500,
    apiKey: "test-s1-key",
    fetchImpl: async (_url, init) => {
      capturedPayload = JSON.parse(String(init?.body ?? "{}"));
      const answers = {
        page_type: { type: "choice", choice: "answers_query" },
        prompt_injection: { type: "noul", noul: 0.01 },
      };
      for (const [k, u] of Object.entries(capturedPayload.state.units)) {
        if (u.heading === "Circuit Breaker Explanation") answers[k] = { type: "noul", noul: 0.91 };
        else if (u.heading === "Circuit Breaker Code Example") answers[k] = { type: "noul", noul: 0.34 }; // direct neighbor >= 0.30 of >= 0.70 anchor!
        else if (u.heading === "Billing") answers[k] = { type: "noul", noul: 0.34 }; // non-neighbor 0.34 must NOT be admitted!
        else answers[k] = { type: "noul", noul: 0.12 };
      }
      return new Response(JSON.stringify({ answers, usage: { input_tokens: 180, output_tokens: 10 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  assert.equal(result.status, "ok");
  assert.ok(capturedPayload, "expected S1 payload to be captured");
  const sentHeadings = Object.values(capturedPayload.state.units).map((u) => u.heading);
  assert.deepEqual(sentHeadings, [
    "Background",
    "Circuit Breaker Explanation",
    "Circuit Breaker Code Example",
    "Billing",
  ], "chrome appendix units must be stripped before S1 evaluation");

  // Compact payload: rubric + intent in state once, crisp 1-line instructions per unit with no per-unit criteria.
  assert.ok(typeof capturedPayload.state.rubric === "string" && capturedPayload.state.rubric.length > 20);
  assert.ok(typeof capturedPayload.state.intent === "string" && capturedPayload.state.intent.includes("breaker threshold"));
  assert.equal(capturedPayload.questions.u0.criteria, undefined, "per-unit redundant criteria must be eliminated");
  assert.ok(capturedPayload.questions.u0.instructions.includes("state.intent"));
  assert.ok(capturedPayload.questions.u0.instructions.length <= 80);

  // Adaptive selection: admits 0.91 anchor + 0.34 direct neighbor in document order, excludes non-neighbor 0.34 Billing.
  assert.deepEqual(
    result.selectedSections.map((s) => s.heading),
    ["Circuit Breaker Explanation", "Circuit Breaker Code Example"],
  );
  assert.equal(result.selectedSections[1].isNeighbor, true);
  assert.match(result.text, /Relevance Index:/);
  assert.match(result.text, /new CircuitBreaker\(\{ failureThreshold: 5, resetMs: 30_000 \}\)/);
  assert.doesNotMatch(result.text, /Invoices are generated/);
  assert.match(result.text, /Omitted sections \(recoverable from Cache: \.cache\/web\/example\.com\/engine\.md\):/);
  assert.match(result.text, /## Billing \(cache line \d+ · L\d+-\d+\)/);
  assert.match(result.text, /## Links \[chrome: appendix\]/);
  assert.match(result.text, /## Structured Data \[chrome: appendix\]/);

  // Token-budget enforcement unit check on selectAdaptiveUnits directly.
  const budgetUnits = Array.from({ length: 6 }, (_, i) => ({
    heading: `Sec ${i}`,
    headingLine: i * 10 + 1,
    startLine: i * 10 + 2,
    endLine: i * 10 + 9,
    text: "word ".repeat(320), // ~400 tokens each
    chrome: null,
  }));
  const scores = new Map(budgetUnits.map((_, i) => [i, 0.95 - i * 0.05]));
  const multi = selectAdaptiveUnits(budgetUnits, scores, 1_200);
  assert.ok(multi.byDocOrder.length >= 2 && multi.byDocOrder.length <= 3, `expected 1,200-token multi-URL cap to admit 2-3 units, got ${multi.byDocOrder.length}`);
});

test("<5K (~2,500 tok, 6 sections) focused fetch prunes off-topic sections, delivers verbatim target section + Omitted cache-line footer", async () => {
  clearSystemOneRescueCache();
  __setS1ApiKeyForTest(""); // offline/no-key: deterministic BM25F path
  const makeFiller = (topic, n = 230) => `${topic} operational commentary and historical narrative. `.repeat(n / 6).trim();
  const body = [
    "# Platform Architecture",
    "",
    "## Billing Overview",
    "",
    makeFiller("billing invoices subscriptions"),
    "",
    "## Regional Failover",
    "",
    makeFiller("regions multi-az clusters"),
    "",
    "## Webhook Signing",
    "",
    "WEBHOOK_SIGNING_SECRET_VERBATIM: Compute HMAC-SHA256 over timestamp + '.' + rawBody using the active key.",
    "Reject deliveries whose timestamp skew exceeds 300 seconds to prevent replay attacks.",
    "During dual-key rotation, verify against both primary and secondary secrets for 24 hours.",
    "",
    "## Telemetry Pipelines",
    "",
    makeFiller("metrics histograms spans"),
    "",
    "## Audit Logging",
    "",
    makeFiller("compliance immutable ledger"),
    "",
    "## Customer Support",
    "",
    makeFiller("tickets sla escalation"),
    "",
    "## Links",
    "",
    "- [Home](https://example.com/)",
    "- [Status](https://example.com/status)",
    "- [Legal](https://example.com/legal)",
  ].join("\n");

  const pageTokens = estimateTokens(body);
  assert.ok(pageTokens >= 1_200 && pageTokens <= 5_000, `expected substantial <5K fixture (1200..5000 tok), got ${pageTokens}`);

  const { tool, ctx, cwd } = setup(body, "https://example.com/architecture", "Platform Architecture");
  try {
    const res = await tool.execute("focused-sub5k", {
      urls: "https://example.com/architecture",
      focus: "webhook signing HMAC replay",
    }, undefined, undefined, ctx);

    assert.equal(res.isError, undefined);
    const text = res.content[0].text;
    assert.match(text, /Relevance Index:/);
    assert.match(text, /WEBHOOK_SIGNING_SECRET_VERBATIM/);
    assert.match(text, /verify against both primary and secondary secrets for 24 hours/);
    // Off-topic sections and trailing chrome must be pruned from the rendered body!
    assert.doesNotMatch(text, /billing invoices subscriptions/);
    assert.doesNotMatch(text, /metrics histograms spans/);
    assert.doesNotMatch(text, /example\.com\/legal/);
    // Rendered token count should be dramatically smaller than the full page.
    assert.ok(estimateTokens(text) < pageTokens * 0.55, `expected selective pruning (<55% of ${pageTokens} tok), got ${estimateTokens(text)} tok`);

    // Lossless Omitted sections footer with exact 1-based cache line ranges verified against disk!
    assert.match(text, /Omitted sections \(recoverable from Cache:/);
    const cacheLines = readFileSync(res.details.cache[0].path, "utf8").split("\n");
    const billingMatch = /## Billing Overview \(cache line \d+ · L(\d+)-(\d+)\)/.exec(text);
    assert.ok(billingMatch, `expected Billing Overview line range in footer:\n${text}`);
    const billingSlice = cacheLines.slice(Number(billingMatch[1]) - 1, Number(billingMatch[2])).join("\n");
    assert.match(billingSlice, /## Billing Overview/);
    assert.match(billingSlice, /billing invoices subscriptions/);
  } finally {
    __setS1ApiKeyForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test(">5K (~8,000 tok) focused fetch delivers full verbatim matching section (including intact table) in Turn 1 with zero forced Turn-2 read", async () => {
  clearSystemOneRescueCache();
  __setS1ApiKeyForTest("");
  const bigSection = (tag) => `${tag} background narrative describing unrelated subsystem invariants and operational history. `.repeat(75).trim();
  const targetTable = [
    "| Error Code | HTTP | Retryable | Action |",
    "| --- | --- | --- | --- |",
    "| E_RATE_BURST | 429 | yes | Back off with jitter using Retry-After |",
    "| E_TOKEN_EXPIRED | 401 | yes | Refresh bearer token via /oauth/token |",
    "| E_QUOTA_HARD | 402 | no | TARGET_TABLE_FINAL_ROW_VERBATIM upgrade plan |",
  ];
  const body = [
    "# Complete Service Manual",
    "",
    "## Chapter 1: Provisioning",
    "",
    bigSection("provisioning"),
    "",
    "## Chapter 2: Storage Engine",
    "",
    bigSection("storage"),
    "",
    "## Chapter 3: Error Recovery Codes",
    "",
    "TARGET_SECTION_LEAD_VERBATIM: Clients must inspect structured error codes before retrying.",
    "",
    ...targetTable,
    "",
    "TARGET_SECTION_TAIL_VERBATIM: Never retry non-idempotent POST writes without an Idempotency-Key header.",
    "",
    "## Chapter 4: Observability",
    "",
    bigSection("observability"),
    "",
    "## Chapter 5: Deployment",
    "",
    bigSection("deployment"),
    "",
    "## Chapter 6: Compliance",
    "",
    bigSection("compliance"),
    "",
    "## Links",
    "",
    "- [Console](https://example.com/console)",
    "- [Support](https://example.com/support)",
  ].join("\n");

  const pageTokens = estimateTokens(body);
  assert.ok(pageTokens > 5_000, `expected >5K page (~8K tok), got ${pageTokens}`);

  const { tool, ctx, cwd } = setup(body, "https://example.com/manual", "Complete Service Manual");
  try {
    const res = await tool.execute("focused-over5k", {
      urls: "https://example.com/manual",
      focus: "error recovery codes E_TOKEN_EXPIRED idempotency",
    }, undefined, undefined, ctx);

    assert.equal(res.isError, undefined);
    const text = res.content[0].text;
    // Full verbatim section delivered in Turn 1 (lead + entire table + tail — NOT a 7-line snippet!).
    assert.match(text, /Relevance Index:/);
    assert.match(text, /### Chapter 3: Error Recovery Codes \(score \d+\.\d+ · read lines \d+-\d+\)/);
    assert.match(text, /TARGET_SECTION_LEAD_VERBATIM/);
    assert.match(text, /E_RATE_BURST/);
    assert.match(text, /TARGET_TABLE_FINAL_ROW_VERBATIM/);
    assert.match(text, /TARGET_SECTION_TAIL_VERBATIM/);
    // Off-topic chapters are omitted, not dumped.
    assert.doesNotMatch(text, /provisioning background narrative/);
    assert.doesNotMatch(text, /compliance background narrative/);
    // Lossless Omitted sections footer covers every omitted chapter + chrome with exact cache lines.
    assert.match(text, /Omitted sections \(recoverable from Cache:/);
    assert.match(text, /## Chapter 1: Provisioning \(cache line \d+ · L\d+-\d+\)/);
    assert.match(text, /## Chapter 6: Compliance \(cache line \d+ · L\d+-\d+\)/);
    assert.match(text, /## Links \[chrome: appendix\]/);

    // Verify exact dereferenceability of the printed read lines range against .cache/web/...
    const cacheLines = readFileSync(res.details.cache[0].path, "utf8").split("\n");
    const readRange = /### Chapter 3: Error Recovery Codes \(score \d+\.\d+ · read lines (\d+)-(\d+)\)/.exec(text);
    assert.ok(readRange);
    const sliced = cacheLines.slice(Number(readRange[1]) - 1, Number(readRange[2])).join("\n");
    assert.match(sliced, /TARGET_SECTION_LEAD_VERBATIM/);
    assert.match(sliced, /TARGET_SECTION_TAIL_VERBATIM/);
  } finally {
    __setS1ApiKeyForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("<5K substantial page with conceptual focus (zero lexical overlap) uses conditional liquid/d1.2 gating when online key is available", async () => {
  clearSystemOneRescueCache();
  __setS1ApiKeyForTest("test-or-key");
  let s1Calls = 0;
  __setS1FetchForTest(async (_url, init) => {
    s1Calls++;
    const payload = JSON.parse(String(init?.body ?? "{}"));
    const answers = {
      page_type: { type: "choice", choice: "answers_query" },
      prompt_injection: { type: "noul", noul: 0.01 },
    };
    for (const [k, u] of Object.entries(payload.state.units)) {
      answers[k] = { type: "noul", noul: u.heading === "Credential Lifecycle" ? 0.94 : 0.03 };
    }
    return new Response(JSON.stringify({ model: DEFAULT_S1_MODEL, answers, usage: { input_tokens: 250, output_tokens: 10 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const pad = (w) => `${w} narrative details about unrelated module internals. `.repeat(35).trim();
  const body = [
    "# Security Manual",
    "",
    "## Network Topology",
    "",
    pad("topology"),
    "",
    "## Credential Lifecycle",
    "",
    "Short-lived signing keys auto-rotate every 15 minutes with a 5-minute grace window.",
    "",
    "## Disk Encryption",
    "",
    pad("encryption"),
    "",
    "## Backup Retention",
    "",
    pad("backups"),
    "",
    "## Incident Runbook",
    "",
    pad("incidents"),
  ].join("\n");

  const tokens = estimateTokens(body);
  assert.ok(tokens >= 1_200 && tokens <= 5_000, `expected 1200..5000 tok, got ${tokens}`);

  const { tool, ctx, cwd } = setup(body, "https://example.com/security", "Security Manual");
  try {
    const res = await tool.execute("sub5k-s1", {
      urls: "https://example.com/security",
      focus: "how frequently do bearer tokens expire",
    }, undefined, undefined, ctx);

    assert.equal(res.isError, undefined);
    assert.equal(s1Calls, 1, "conditional d1.2 should fire on substantial <5K page with zero lexical overlap when online key is present");
    const text = res.content[0].text;
    assert.match(text, /Short-lived signing keys auto-rotate every 15 minutes/);
    assert.doesNotMatch(text, /topology narrative details/);
    // Ensure exactly one Omitted sections footer (no duplicate footers!).
    const omittedMatches = text.match(/Omitted sections \(recoverable from Cache:/g) ?? [];
    assert.equal(omittedMatches.length, 1, "must emit exactly one Omitted sections footer");
  } finally {
    clearSystemOneRescueCache();
    __setS1FetchForTest(undefined);
    __setS1ApiKeyForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test(">5K focused web_fetch preserves intact <=60L RFC ASCII Table 3 and attaches column headers on >60L RFC & Markdown spec tables", async () => {
  clearSystemOneRescueCache();
  __setS1ApiKeyForTest("");
  const pad = (sec) => Array.from({ length: 60 }, (_, i) =>
    `   Section ${sec} background transport rule ${i + 1} covering flow control and pacing windows.`
  ).join("\n\n");

  const rfcTable3 = [
    "   +=============+======================+=======+======+=============+",
    "   | Type        | Frame Type Name      | Def.  | Pkts | Spec        |",
    "   +=============+======================+=======+======+=============+",
    "   | 0x00        | PADDING              | Sec.  | IH01 | NP          |",
    "   |             |                      | 19.1  |      |             |",
    "   +-------------+----------------------+-------+------+-------------+",
    "   | 0x19        | RETIRE_CONNECTION_ID | Sec.  | __01 |             |",
    "   |             |                      | 19.16 |      |             |",
    "   +-------------+----------------------+-------+------+-------------+",
    "   | 0x1a        | PATH_CHALLENGE       | Sec.  | __01 | P           |",
    "   |             |                      | 19.17 |      |             |",
    "   +-------------+----------------------+-------+------+-------------+",
    "   | 0x1b        | PATH_RESPONSE        | Sec.  | ___1 | P           |",
    "   |             |                      | 19.18 |      |             |",
    "   +-------------+----------------------+-------+------+-------------+",
    "",
    "                          Table 3: Frame Types",
  ];

  const mdLargeTable = [
    "| Flag | Default | Scope | Description |",
    "| --- | --- | --- | --- |",
    ...Array.from({ length: 72 }, (_, i) =>
      `| --opt-${String(i + 1).padStart(2, "0")} | false | runtime | ${i === 67 ? "QUIC_ZERO_RTT_GUARD_MARKER strict 0-RTT validation flag" : `Routine transport option number ${i + 1} configuration description`} |`
    ),
  ];

  const rfcBody = [
    "1.  Introduction",
    "",
    pad("1"),
    "",
    "12.  Streams and Frames",
    "",
    pad("12"),
    "",
    "12.5.  Frames and Frame Types",
    "",
    ...rfcTable3,
    "",
    "20.  CLI Flag Matrix",
    "",
    ...mdLargeTable,
    "",
    "21.  Security Considerations",
    "",
    pad("21"),
  ].join("\n");

  assert.ok(estimateTokens(rfcBody) > 5_000, `expected >5K spec fixture, got ${estimateTokens(rfcBody)}`);
  const { tool, ctx, cwd } = setup(rfcBody, "https://www.rfc-editor.org/rfc/rfc9000.txt", "RFC 9000");
  try {
    const resTable3 = await tool.execute("rfc-t3", {
      urls: "https://www.rfc-editor.org/rfc/rfc9000.txt",
      query_terms: "Table 3 Frame Types PATH_CHALLENGE RETIRE_CONNECTION_ID",
    }, undefined, undefined, ctx);
    assert.equal(resTable3.isError, undefined);
    const t3Out = resTable3.content[0].text;
    assert.match(t3Out, /### 12\.5\. Frames and Frame Types/);
    assert.match(t3Out, /\| Type\s+\| Frame Type Name\s+\| Def\.\s+\| Pkts \| Spec/);
    assert.match(t3Out, /\| 0x19\s+\| RETIRE_CONNECTION_ID \| Sec\.\s+\| __01/);
    assert.match(t3Out, /\| 0x1a\s+\| PATH_CHALLENGE\s+\| Sec\.\s+\| __01/);
    assert.match(t3Out, /Table 3: Frame Types/);

    // Late row #68 inside >60-line Markdown table must arrive with column headers attached!
    const resLargeMd = await tool.execute("rfc-md-large", {
      urls: "https://www.rfc-editor.org/rfc/rfc9000.txt",
      query_terms: "QUIC_ZERO_RTT_GUARD_MARKER",
    }, undefined, undefined, ctx);
    assert.equal(resLargeMd.isError, undefined);
    const mdOut = resLargeMd.content[0].text;
    assert.match(mdOut, /\[Table header from L\d+-\d+\]/);
    assert.match(mdOut, /\| Flag \| Default \| Scope \| Description \|/);
    assert.match(mdOut, /QUIC_ZERO_RTT_GUARD_MARKER/);
  } finally {
    __setS1ApiKeyForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  }
});
