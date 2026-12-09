---
name: founder-gtm
description: Grounded founder positioning, competitor teardown, and proof-first messaging built from repo code, customer notes, and dated primary web/X evidence — strictly separating observed facts from inferences with zero AI-marketing fluff.
updated: "2026-11-24 15Z"
---

# Founder GTM — Grounded Positioning & Proof-First Messaging

Use when sharpening product positioning, tearing down competitors, writing landing-page copy, or drafting `ship-post` / release updates. Every word must survive inspection by a skeptical technical buyer.

## Non-negotiable anti-slop rules

- **Zero unproved adjectives:** ban empty superlatives (*revolutionary, seamless, game-changing, next-gen, enterprise-grade, blazing-fast, 10x*) unless backed by a measured number and method.
- **Zero fabricated proof:** never invent customer quotes, benchmarks, pricing tiers, adoption counts, or compliance badges (SOC2, HIPAA, ISO 27001, GDPR-certified). If a claim is not in verified repo bytes, customer notes, or a dated primary URL, cut it.
- **Facts vs. inferences:** always separate what was directly observed from strategic hypotheses.
- **Human voice, no em-dash overuse:** Write like a sharp human operator: zero AI tells, zero stock filler, and no em-dash ('—') overuse in landing pages, emails, or launch posts.

## Step 1. Grounded Buyer & Mechanism Framing (Greenfield OR Existing Repo — Zero Unrequested `.md` Files)

Before writing a single headline, ground positioning in real evidence — **never** create unrequested Markdown brief files on disk unless the user explicitly asks to save one:
- **Existing product/repo:** Inspect actual code capabilities, recent `git log` diffs, pricing/limit configs, and founder/customer notes (`docs_search` / `read`) for verbatim buyer language.
- **Zero-to-one greenfield company/product:** Anchor in live competitor pricing/limits, recent market shifts (`freshness: "month"` / `"week"`), verbatim practitioner complaints (`lane: "x"` / forums), and externally-priced unit-economics cliffs (`codemode`).

Establish six causal elements directly in your reasoning (or in `intent.bet(...)` for live greenfield bets):
1. **ICP & Switching Trigger:** exact buyer role, broken current workflow, and the concrete event that forces a switch.
2. **Real Outcome:** measurable before -> after change in the buyer's day (never an internal feature list).
3. **Differentiating Mechanism & Decision Diff:** how our system produces that outcome, naming which standard incumbent/textbook default we rejected and why.
4. **Non-Goals & Anti-ICP:** who this product intentionally refuses to serve and why.
5. **Founder Voice:** direct human operator tone, domain vocabulary, banned AI clichés, and verbatim buyer phrasings.
6. **2×2 Category Tension:** two honest tradeoff axes showing why incumbents are structurally trapped away from our wedge.

## Step 2. Recent-Regime (`7–30d`) Competitor Teardown & Precondition Check

Research real alternatives via `web_search` (`web_search` defaults to `freshness: "all"`, so pass `freshness: "month"` or `"week"` explicitly for current pricing, launches, and fast-moving AI/web categories!), then read primary bytes via `web_fetch` (`.tables()`, `focus` / `query_terms` — never treat search snippets as facts):
- `lane: "web"` (`freshness: "month"` / `"all"`): official homepages, pricing tables, plan limits, docs, and recent changelogs.
- `lane: "semantic"` (Exa): deep technical teardowns, architecture posts, and category alternatives.
- `lane: "x"` (`freshness: "month"`): practitioner complaints, migration threads, and unfiltered buyer reactions.

Apply a **Two-Way Precondition Check** to any competitor pattern or growth playbook before copying or rejecting it (checking whether its buyer ACV, channel, latency, or model-cost regime actually matches ours).
Present findings in two strictly separated blocks:
- **Observed Facts (`URL + YYYY-MM-DD`):** exact pricing, plan limits, shipped capabilities, and verbatim practitioner complaints with links.
- **Inferences:** positioning gaps, pricing vulnerabilities, and wedge hypotheses — explicitly marked as unproved interpretations.

## Step 3. 3-lens positioning stress test & proof-grounded copy

Stress-test the core message through three lenses (run sequentially, or fan out 3 parallel read-only subagents on high-stakes launches):
1. **April Dunford (Category & Competitive Alternatives):** What would the buyer do if we vanished? Which unique attributes deliver concrete value in a market frame that makes our advantage obvious?
2. **Byron Sharp (Mental Availability & Distinctiveness):** What 1–2 unmistakable category entry points and distinctive cues make us easy to recall and impossible to confuse with incumbents?
3. **David Ogilvy (Proof-First Specificity):** Replace every abstract benefit with a concrete mechanism, measured latency/cost number, real diff, screenshot, or verbatim user quote.

Translate the surviving angle into concrete landing-page sections, changelog copy, or `ship-post` drafts anchored to shipped diffs and measured behavior.

## Final `SatisFix` proof audit

Before handing off copy or positioning, audit every claim line by line:
- Does every capability match current shipped code (not roadmap)?
- Does every competitor statement cite a dated primary URL?
- Are inferences, tradeoffs, and open positioning choices (`➡️ Option A vs. B`) explicitly surfaced without hidden compromises?
