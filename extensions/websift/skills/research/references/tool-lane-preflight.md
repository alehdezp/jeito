---
title: "Research tool and source-lane preflight"
description: "Choose a callable method for a named evidence gap and preserve availability, provider, billing, and source boundaries."
tags: [jeito-websift, research, tool-selection, provider-specialists, evidence-lanes]
created: 2026-07-31
updated: "2026-10-14 21Z"
status: active
---

# Tool and source-lane preflight

Use when the required method is unfamiliar, unavailable, or not exposed. Ordinary known-source reading does not require a preflight ceremony.

## Check the actual callable surface

Websift registers ten tools: `web_search`, `web_fetch`, `web_answer`, `web_lookup`, `context7`, and five specialists: `web_search_exa`, `web_search_x`, `web_search_tavily`, `web_answer_exa`, `web_answer_linkup`. Host policy controls which are active; standalone installations may differ from aggregate startup.

Choose a method because its evidence surface could resolve a named question. If inactive and the host exposes `tools`, request its exact name and inspect the enabled schema. Failed discovery does not prove installation state: retain the diagnostic and report only what it establishes.

Internal operations are not activation targets: Exa Contents/Similar/Research, Tavily full Crawl/Research/usage and query-guided Extract, Linkup structured Search/Research/balance, and xAI model/video controls. Do not invent public equivalents.

## Choose by evidence need

| Need | Method or source | Important limit |
|---|---|---|
| Unknown primary URL | TinyFish `web_search` with discriminating terms, supported site constraints and suitable freshness | One request, no retry or fallback; default 30 days can hide older/undated content |
| Unfamiliar concept/candidate | `web_search_exa` with relevant native controls | Adjacency still needs a hard-fit check |
| First-hand X evidence | `web_search_x` with appropriate dates/provenance | Synthesis and citation presence do not verify the post's claim |
| Regional or independent-guide gap | `web_search_tavily` | Public fields are query and optional full-name country |
| Known relationship or explicit-none scaffold | `web_answer_exa` | Verify decisive fields against primary evidence |
| Official-domain/date orientation | `web_answer_linkup` | Passage omission is not page-level absence |
| Known primary source | `web_fetch` | Inspect target content, cache context, and per-source status |
| Versioned library contract | `context7` and upstream source | Match the pinned version; do not invent fast/responseType fields |
| Skill/package candidates | `web_lookup` catalogs | Metadata supports catalog facts, not implementation quality |
| Mechanism/release/registry facts | Repository/source or registry access | Recorded popularity does not establish active use |
| Site structure | `web_fetch` map, then selected-page fetch or scoped crawl | Map links are discovery, not body evidence |
| Transport/access diagnosis | Available shell HTTP tools | Status or a login shell does not establish semantic content |

Provider choices remain scenario-scoped; [playbook](./web-tools-playbook.md) retains accepted recipes.

## Keep states distinct

Differentiate inactive, policy-excluded, missing configuration, unavailable installation, bad parameters, provider failure, successful zero results, adjacent leads, and useful evidence. Do not infer one from another.

A user-named method or source is a constraint. If unavailable, disclose the exact limitation; obtain a scope decision only when substitution materially changes the requested work.

Keep attempts and costs visible. Do not automatically add billable retries or switch providers. Retry only when there is a supported correction and authorization covers the operation.

## Repair the right cause

- Exact primary URL found: read it.
- Adjacent results: change mechanism/vocabulary/source surface.
- Zero results: consider terminology, indexing, time bounds, or overconstraint; choose a diagnostic mutation.
- Weak passage matches: inspect cached context or revise terms before refreshing.
- Shell/block content: find an accessible primary route; retain the access limitation.
- API failure: inspect the actual diagnostic and supported schema. Do not suggest count/depth knobs absent from that tool.
- Runtime/setup failure: use the extension's setup/doctor owner. Research does not authorize downloads, upgrades, host edits, or process changes.
- Repeated same evidence: close the branch unless another method can resolve a material gap.

Preflight is complete when the method, supported parameters, expected evidence, and material failure consequence are understood. Report limitations that affect the answer; do not print an inventory or receipt for every routine call.
