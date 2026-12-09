---
name: mini-research
description: "Resolve a contained source-dependent question through targeted discovery and source reading. Normally answer in chat without research files; escalate when consequential uncertainty requires a broader investigation. Use web_fetch for known URLs and context7 for routine library documentation."
disable-model-invocation: false
updated: "2026-10-14 21Z"
---

# Mini research

Use the same evidence-driven loop as [research](../research/SKILL.md), with a small working set of questions. W1/W2 describes contained work, not a query or source quota.

## Answer the actual question

Identify the fact or uncertainty to resolve and its version/date/platform. Prefer a known authoritative source when it directly answers the question; search only when the source or required passage is unknown.

Before a call, know what it could establish. After the result:

- Read the decisive source, including qualifications and surrounding context.
- Confirm, reject, or narrow the claim.
- Follow a consequential reference or contradiction.
- Choose the next call from what remains unknown.

A successful search is not the answer. Zero results may reflect vocabulary, indexing, access, or filters. Change the relevant dimension rather than repeating the same query or switching providers without a reason.

## Select the operation

- `web_search`: discover URLs through one explicit search dispatch (default `lane: "web"`, `freshness: "all"` — there is **no** automatic 30-day filter). On fast-moving AI, framework, competitor, or market questions, pass `freshness: "week"` or `"month"` explicitly so 1–2 year old SEO pages do not drown recent reality; use `freshness: "all"` when foundational or historical sources matter.
- `web_fetch`: read known sources. `query_terms` adds ranked passages and exact cache ranges; inspect those ranges or broader content as needed. Page mode reuses the saved copy; ordinary-page download refreshes it.
- `context7`: prefer it for unresolved third-party library API questions; match the project's version. If deferred, request its exact name through the available `tools` control.
- `web_lookup`: before designing a new Pi extension or agent skill, discover existing ecosystem candidates. The npm branch is Pi packages, not general dependency search; inspect source before recommending.
- `web_answer`: provisional orientation; verify decisive citations.

Use a specialist when its distinct evidence surface is useful, without automatically turning a contained question into deep research. If it is inactive and the host exposes `tools`, request its exact name and read the live schema. [Tool preflight](../research/references/tool-lane-preflight.md) covers availability and constraints.

## Match support to the claim

Search snippets and generated answers are leads. Fetched content proves what that source says, not automatically that it is true or transfers to our problem.

Check source identity, exact publication date/version, and **Two-Way Regime Transfer**: list the source's load-bearing preconditions (model capability era, scale, latency, cost, user workflow) and test them against our actual constraints — disqualifying 3-month-old best practices *or* 2-year-old training defaults wherever a precondition mismatches. Keep inference distinct from observed source facts.

Use [evidence and warrants](../research/references/evidence-and-warrants.md) when support is ambiguous, and [social and gated sites](../research/references/social-and-gated-sites.md) when those surfaces matter.

## Continue, close, or deepen

Stop when the contained question is supported and no unresolved consequential issue requires another action. Continue while a useful next call could resolve missing support; there is no fixed call ceiling.

Escalate to [research](../research/SKILL.md) when the answer requires a broader set of dependent questions, difficult comparisons, unresolved consequential contradictions, or investigation proportional to high stakes. Carry forward sources and open questions; do not restart or merely announce a handoff. A keyword such as “latest,” use of a specialist, or a request to save the answer does not by itself require escalation.

If evidence is inaccessible or necessary work exceeds authorization, give the supported partial result and the concrete blocker. Do not label it complete.

## Keep output and state small

Answer naturally in chat with decisive sources and material limits. Do not print a per-call ledger or force an Answer/Source/Warrant template.

Remain stateless by default. Save only when requested or useful for continuation, using the shared [folder owner](../research/references/folder-system.md#canonical-location-and-identity). Persistence alone does not change research depth.
