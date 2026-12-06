# Research, Knowledge Vaults & ADR Audits Playbook

Executed recipes for 1–2 turn knowledge vault supersession audits, negative-proof completeness checks, parallel multi-lane web research, primary-source caching, and semantic ranking.

---

## 1. Knowledge Vaults & ADR Supersession Audits (1–2 Turns, Zero 24-File Raw Loops)

In repositories with 50–500+ Markdown specs, ADRs, runbooks, or catalogs, **batch your queries and scope exclusions in `docs_search` and keep its closure/coverage fields intact** (never `.map()` hits down to `{ path, title, snippet }` alone — that strips supersession and corpus-coverage proof!).

```ts
// Turn 1: multi-query search excluding noisy catalog trees, keeping full closure & corpus metadata
const res = await docs_search({
  queries: ["RFC-204 authentication token TTL", "incident SLA response window", "legacy webhook deprecation"],
  glob: "!catalog/**",
  limit: 25,
});

// Inspect the authoritative metadata BEFORE reading any full files:
return {
  closureComplete: res.closureComplete,             // true => transitive supersedes/supersededBy chain fully resolved
  corpus: res.corpus,                               // { totalDocsInScope, matchedDocs, excludedByGlob, byTopDir, exhaustiveLiteralZero }
  conflicts: res.conflicts ?? [],                   // cross-doc conflicting claims detected automatically
  hits: res.hits.map((h) => ({
    path: h.path,
    read_selector: h.read_selector,                 // exact range/section selector for follow-up read()
    current: h.current,                             // false if superseded/historical/deprecated
    status: h.status,                               // frontmatter status (e.g. "active", "superseded")
    superseded: h.superseded,
    supersededBy: h.supersededBy,                   // exact successor ADR path/id
    supersedes: h.supersedes,
    amends: h.amends,
    closureVia: h.closureVia,
    snippet: h.snippet,
  })),
};
```

For explicit cross-doc conflict adjudication, request the structured Claims Ledger directly:

```ts
const ledger = await docs_search({
  query: "retry backoff cap and timeout",
  glob: "!catalog/**",
  view: "claims",
});
// -> { closureComplete, corpus, claimsLedger, conflicts, hits }
```

### Negative-Proof Verification (Proving Something Does NOT Exist)

When auditing whether a topic, policy, or deprecated API is absent from a corpus or subdirectory:

```ts
const neg = await docs_search({ query: "webhook-signing-v1", glob: "catalog/**" });
// If neg.hits.length === 0 && neg.corpus?.exhaustiveLiteralZero === true:
//   Exact literal absence across all neg.corpus.totalDocsInScope docs is ALREADY proved — no manual grep loop needed!
```

### Turn 2: Targeted Section Reads & Cited-Path Existence Check

Read only the exact `read_selector` sections of the winning/superseding docs, and verify every cited file path exists on disk in one `fs.statBatch` call:

```ts
const selectors = topHits.map((h) => h.read_selector);
const [sections, stats] = await all([
  read(selectors),
  fs.statBatch(citedRelativePaths),
]);
const missingPaths = stats.filter((s) => !s.exists).map((s) => s.path);
return { sections, missingPaths };
```

When you already know 1–8 specific large spec/ADR files and need every occurrence of a clause or token with enclosing Markdown heading context and `#HASH` edit authority, use `read({ paths, grep, context: 3 })` (or `read("docs/ADR-042.md?/TTL|timeout/")`). On long multi-turn vault audits, preserve pivotal findings across `compress` with `compress({ content, keep: ["mNNNNN"], rehydrate: ["docs/ADR-042.md::decision#2"] })`.

---

## 2. Parallel Multi-Lane External Research (`web_search` + `context7`)

When investigating external APIs, specs, library breaking changes, or recent ecosystem developments, launch independent lanes in parallel in one `codemode` turn:

```ts
const { docs, semantic, social, libDocs } = await all({
  docs:     tools.web_search({ query: "Node 24 --experimental-strip-types module hooks", lane: "web", freshness: "year" }),
  semantic: tools.web_search({ query: "Node.js native TypeScript execution limitations", lane: "semantic", freshness: "year" }),
  social:   tools.web_search({ query: "Node 24 strip-types caveats", lane: "x", freshness: "month" }),
  libDocs:  tools.context7({ library: "vitest", query: "workspace config" }), // versioned library documentation when available
}, { settle: true }); // settle: true prevents one lane error from discarding the other lanes
```

Always check `res.ok` per lane when using `{ settle: true }`, and distinguish primary sources (official docs, RFCs, changelogs, source code) from secondary blog posts.

---

## 3. Fetching & Parsing Primary Sources (`web_fetch` + Raw Cache Paths)

`web_fetch` extracts focused summaries AND saves the raw fetched document under `.cache/web/` (`pages[i].cachePath`):

```ts
const wf = await tools.web_fetch({
  urls: [topUrlA, topUrlB],
  focus: "rate limits, pagination cursor fields, error codes",
});
// -> { status, text, pages: [{ url, status, cachePath, title, error }] }

// For exact line citations or structured JSON/YAML/OpenAPI specs, inspect the cached file directly:
const slice = await read(`${wf.pages[0].cachePath}:1..80`);
// Or in interpreter: "node" for large JSON/YAML specs:
// const spec = await fs.readJson(wf.pages[0].cachePath);
```

Never wrap raw JSON/YAML fetched from `.cache/web/` in synthetic Markdown frontmatter or paraphrase exact schema fields from memory — read the exact slice and cite URL + exact field/line.

---

## 4. Semantic Triage & Ranking (`s1.filter` / `s1.rank`)

When narrowing dozens of candidate search hits, issues, or doc excerpts against a concrete rubric:

```ts
const candidates = hits.map((h) => `${h.path}: ${h.snippet}`);

// Keep only items that clearly satisfy a binary criterion
const relevant = await s1.filter(candidates, "Specifies production retry or circuit-breaker limits");

// Rank by rubric and keep top K (automatically falls back to local scoring if classifier is unconfigured)
const ranked = await s1.rank(
  candidates,
  "Authoritative current spec defining token expiration and refresh rotation",
  { topK: 5 },
);
// -> [{ item, score, index }, ...]
```

For large corpora (>42KB), let `codemode` auto-spill to `ev_xxx` and query targeted sections via `spill.search("ev_xxx", "pattern")` or `spill.rank("ev_xxx", "rubric", { topK: 5 })` instead of printing everything into context.

---

## 5. Stack & Architecture Decision Protocol (Beyond Safe Consensus)

When asked to choose a tech stack, database, framework, or system architecture — or when evaluating a proposed design sketch:

1. **Treat the user's goal as sacred and their initial sketch as Hypothesis #0:** Identify the real workload constraints first (team size, latency/throughput budget, deployment reality, data shape, time-to-first-value, operational overhead).
2. **Test a Beyond-Orthodoxy Rival before committing:** Never rubber-stamp an over-engineered buzzword stack (*"K8s + 5 microservices + Kafka for a 1-person MVP"*) OR default lazily to *"everyone uses X"*. Construct at least one genuinely simpler or higher-leverage alternative that dissolves multiple constraints at once.
3. **Ground every claim in concrete mechanics & primary sources:** Use parallel `web_search` (`web`/`semantic`/`x`) + `context7` + `web_fetch` (or a 10-line live benchmark/probe in `codemode`) to verify real limits, breaking changes, and operational costs rather than arguing from stale blog folklore.
4. **Lead with one clear recommendation (`➡️`), never a wishy-washy pros/cons essay:** State plainly what you recommend, *why* Hypothesis #0 breaks or plateaus on concrete mechanics, what existing strengths your recommendation preserves, and the exact scale/requirement trigger (the falsifier) that would flip the call later.

---

## 6. Version-Dated + Live-Executed Research & Premise-Testing Choreography

When sources conflict, when choosing a tech stack on a premise like *"X is too slow"*, or when extracting pricing/spec tables from live web pages:

### A. Test Local Reality Before Web-Searching Opinions
1. Convert any causal claim in the prompt (*"Postgres is slow"*, *"we need Redis"*, *"library X leaks memory"*) into a **falsifiable local measurement**.
2. Measure first: `trace` the slow path, `.sql()` actual row volumes/distributions, `refs` real feature usage, or run two thin prototypes in `@lab:a` vs `@lab:b` (`await lab.compare(["a", "b"], { test })`).
3. Only after local reality is measured, search external options — and stress-test your own counter-recommendation against the repo's real runtime, persistence, and test constraints.

### B. Execute Disputed Library Cases Live (`1 Live Execution > 10 Blog Posts`)
When two docs or web threads disagree about how an installed package behaves, stop reading more blogs and run the 3-line disputed case against the **installed version**:

```ts
// 1. Pin the installed version from package.json / lockfile first
const pkg = (await read("package.json")).json();
const installed = { ...pkg.dependencies, ...pkg.devDependencies };

// 2. Import and execute the exact disputed edge case live in V8 codemode
const lib = await import("disputed-pkg");
const liveResult = lib.parseEdgeCase("2026-02-29T00:00:00Z");
return { version: installed["disputed-pkg"], liveResult };
```

### C. Extract Web Tables & JSON-LD Structurally (Never Paraphrase Tables Into Prose)
`web_fetch` retains lossless `.cache/web/*.html` sidecars attached to its live V8 result and `last.web_fetch`:

```ts
const wf = await tools.web_fetch({ urls: [pricingUrl], focus: "plans, limits, pricing" });
const tables = wf.tables();               // expands rowspan/colspan into structured row objects
const jsonLd = wf.jsonLd();               // extracts <script type="application/ld+json">
const headings = wf.$("h1, h2").map((el) => el.text());
// Or query from zero-wall memory in the next cell without re-fetching:
const cachedTables = last.web_fetch.tables();
```

Tag every external claim in your final synthesis with **(source URL, observed date, library version checked against lockfile)** so stale 2023 blog advice never overrides installed 2026 behavior.
