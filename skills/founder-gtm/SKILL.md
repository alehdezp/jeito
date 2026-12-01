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

## Step 1. Repo & notes-grounded `.agents/product-marketing.md`

Before writing a single headline, run 1 `codemode` perception pass across real product evidence:
- Inspect actual code capabilities, recent `git log` diffs, pricing/billing/limit configs, and README/docs.
- Search founder, sales, and customer `.md`/`.txt` notes via `docs_search` or `survey.corpus` (`read` exact sections) to capture verbatim buyer language and recurring objections.

Create or update `.agents/product-marketing.md` (confirm before overwriting existing user-authored positioning) with six tight sections:
1. **ICP & Switching Trigger:** exact buyer role, broken current workflow, and the concrete event that makes them look for a switch.
2. **Real Outcome:** measurable before → after change in the buyer's workflow (not an internal feature inventory).
3. **Differentiating Mechanism:** how the code/architecture actually produces that outcome, anchored to real `path:line` or diff proof.
4. **Non-Goals & Anti-ICP:** who this product intentionally does *not* serve and why.
5. **Founder Voice:** direct tone, domain vocabulary, banned phrases, and verbatim customer phrasings worth reusing.
6. **2×2 Strategic Tension Map:** two honest category tradeoff axes showing where incumbents cluster and why our wedge is structurally hard for them to copy.

## Step 2. Evidence-anchored competitor teardown

Research real alternatives via `web_search` across three lanes, then read primary bytes via `web_fetch` (using `focus` / `query_terms` on large pages — never treat search snippets as facts):
- `lane: "web"`: official homepages, pricing tables, limits, docs, and changelogs.
- `lane: "semantic"` (Exa): deep technical comparisons, architecture posts, and category alternatives.
- `lane: "x"`: practitioner complaints, migration threads, and unfiltered launch reactions.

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
