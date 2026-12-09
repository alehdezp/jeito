---
name: research
description: "Investigate consequential source-dependent questions, comparisons with hard constraints, conflicting evidence, or external-knowledge gaps that require iterative discovery and verification. Use ordinary tools for a known URL, a contained fact check, or routine versioned documentation."
disable-model-invocation: false
updated: "2026-10-14 21Z"
---

# Research

Research should change what you know and what you do next. Maintain the questions that could change the answer; use each result to resolve, revise, split, or discard them. Continue while consequential uncertainty has a productive next action. Tool counts and provider variety do not establish completeness.

## Frame the decision

Identify the requested result, hard constraints, relevant baseline, and version/date/platform. Distinguish requirements from preferences. For “better,” name what must improve and what regressions would disqualify it. Ask only when missing information would materially change the work; otherwise proceed with the available context.

A candidate failing a hard requirement cannot become an exact-fit recommendation. It may still provide vocabulary, references, or a useful alternative to discuss. Do not silently relax the user's constraints.

W3/W4 denotes investigation depth, not a fixed tool sequence. Choose depth from stakes, uncertainty, source conflicts, and dependencies. A request for “latest” or a specialist tool does not by itself require every research lane.

## Keep an evolving set of questions

Start with the uncertainties that determine the result. For each active question, know:

- what evidence would resolve it or falsify the current answer;
- where that evidence is likely to exist;
- what is already established, contradicted, or missing;
- the next action and what its possible outcomes would change.

Use a short internal working set for contained work. For substantial or resumable work, keep this state in the existing research objective. Do not publish a tree, journal, or per-call explanation unless it helps the user.

Dependencies matter: establish a candidate's required capability before spending time comparing its polish. Parallel independent questions may proceed together; dependent questions wait for the evidence they need.

## Run the adaptive loop

1. **Choose the question.** Prioritize an unresolved issue that could change eligibility, implementation, recommendation, or confidence.
2. **Choose the operation.** Read a known decisive URL directly. Search when the source is unknown. Use versioned docs, source/registry access, social evidence, or a specialist only when its distinct surface serves the question.
3. **Construct the call.** Use discriminating terminology and supported parameters. `web_search` defaults to `freshness: "all"` (no hidden 30-day cutoff): on fast-moving AI, web-stack, competitor, or market landscapes, pass `freshness: "week"` or `"month"` explicitly alongside historical baselines so 1–2 year old PageRank classics do not masquerade as "latest."
4. **Inspect the receipt and sources.** Separate successful zero results, missing capability, provider failure, truncation, and inaccessible content. Read the decisive source and its caveats. A provider answer is a proposed synthesis to check.
5. **Update the questions.** Confirm or reject an assumption; follow a consequential reference; split a broad question; reconcile a contradiction; or remove a branch that cannot change the result.
6. **Choose again.** Continue, change terminology/source/method, read a deeper passage, resolve a local applicability check, or close. The next action should follow from the evidence.

A rejection does not automatically demand another search. Repeated irrelevant hits should change the discriminator or source surface; a branch that is already resolved should close. A promising answer does not justify stopping while a consequential dependency remains untested.

Read [search-steering](./references/search-steering.md) when retrieval is returning adjacent results. [Methodology](./methodology.md) gives worked trajectories.

## Select sources deliberately

| Uncertainty | Useful evidence |
|---|---|
| Documented API or version support | Versioned official docs, source, release notes |
| Candidate existence and mechanism fit | Primary repository, implementation, registry metadata |
| Practical failure or operational cost | Reproducible cases, issues, independent use, relevant criticism |
| Research result or claimed superiority | Study methods, baseline, measured outcomes, limitations |
| Current practitioner experience or trend | Dated first-hand accounts and their underlying artifacts |
| Comparison | Evidence for each hard requirement and the dimensions that decide between survivors |

These are choices, not mandatory lanes. Criticism deserves attention when it could overturn a recommendation. Social discussion is useful for practitioner evidence, not a compulsory step for every library lookup.

Use the available tool's live schema. `web_search` is one TinyFish-only Search request with no retry or fallback; `web_fetch` reads known URLs and retains content; `context7` resolves library documentation; `web_lookup` discovers skill/package catalogs; `web_answer` gives provisional orientation. Specialists are `web_search_exa`, `web_search_x`, `web_search_tavily`, `web_answer_exa`, and `web_answer_linkup`. For unresolved third-party API questions, check the pinned version and prefer `context7` before broad discovery or guessing. For a new Pi extension or agent-skill capability, check `web_lookup` for existing ecosystem candidates before designing a custom solution. Do not repeat discovery when existing source already resolves the question. If the host exposes `tools`, request any inactive tool, including `context7`, by its exact name. Standalone installations may already expose it. Do not invent activation APIs or silently substitute an unavailable requested method.

[Tool preflight](./references/tool-lane-preflight.md) handles unavailable or unfamiliar methods. Read only the relevant [playbook](./references/web-tools-playbook.md) section; provider diversity is useful only when it exposes a distinct source or failure mode.

## Establish what the evidence supports

Search snippets, rankings, and generated answers are leads. Catalog records can establish their own catalog metadata, not implementation quality. Fetched content establishes what a source says; truth and applicability still require reasoning.

For a decision-driving claim, retain the source, an actual locator when available, version/date, the passage or observation, and why it supports that exact claim. Never invent a locator. Check contradictions and relevant limitations.

One authoritative source can establish its documented contract. General effectiveness, superiority, or contested assertions may need independent corroboration or reproducible evidence. Independence follows provenance and method, not domain count or provider count. Mirrors and summaries of one origin do not provide corroboration.

For studies, benchmarks, and "best-practice" articles (including internal skills or playbooks), run a **Two-Way Precondition & Regime-Transfer Audit**: inspect sample, baseline, publication date, model capability tier, latency/cost envelope, and team scale — explicitly testing *why the source's conclusion might NOT transfer or might degrade performance in our current regime*, while holding stale training-data defaults to the exact same precondition bar.

`web_fetch.query_terms` returns matched passages and cache line ranges. Inspect those ranges or broader context when needed. `objective` does not guide ordinary page ranking; it serves `llm_answer` and the separate large-page rescue. Generated prose remains lossy; cached source content is the locator authority. Fetch errors or no matches are not evidence of absence.

See [evidence and warrants](./references/evidence-and-warrants.md) for source classes and adversarial checks. Use [social and gated sites](./references/social-and-gated-sites.md) when those surfaces matter, and [novelty and superiority](./references/novelty-and-superiority.md) when comparative claims matter.

## Close honestly

Before stopping, review the remaining questions:

- Does each recommendation satisfy the hard requirements with applicable evidence?
- Could an unresolved contradiction, dependency, or failure mode change the result?
- Is another action likely to resolve that uncertainty, rather than repeat the same evidence?
- Are important source classes missing, inaccessible, or outside the authorized scope?

**Answered:** the requested result is supported and no unresolved consequential question has a productive required next action.

**Scoped no-winner:** no inspected candidate meets the requirements; describe the searched scope, failed constraints, evidence gaps, and what could change that conclusion. Search cannot prove global nonexistence. Do not fill requested slots with near misses.

**Blocked or incomplete:** a material question remains but needs access, cost authorization, user input, or unavailable evidence. State what is established and the exact missing dependency. Budget exhaustion limits the investigation; it does not make the answer complete.

Stop unproductive branches, not the whole investigation prematurely. Do not continue merely to reach query, fetch, mutation, or provider quotas. Deliver the answer, its decisive evidence, material limits, and recommendation naturally; avoid dumping the retrieval history.

## Retain useful continuity

For substantial or resumable work, use [folder-system](./references/folder-system.md#canonical-location-and-identity). The default root is `.research/` at the Git project root; an explicitly selected absolute `JEITO_RESEARCH_ROOT` may use an existing independent library. Search by decision and constraints before creating an objective.

- `OBJECTIVE.md`: decision, constraints, success criteria.
- `ACTIVE.md`: current conclusion, unresolved questions, next action, blockers.
- `ROUTES.md`: useful candidates/branches, reasons for rejection or deferral, revisit conditions.
- `FINDINGS.md`: condensed conclusions.
- `EVIDENCE.md`: decision-driving claims and warrants.

Update only truth that changed. Do not record every rejected search hit. Use existing state on continuation; [resume-and-condense](./references/resume-and-condense.md) explains compaction. [Pre-research framing](./references/pre-research-framing.md) helps with ambiguous objectives. Use [multi-agent research](./references/multi-agent-research.md) only when authorized delegation adds independent value.
