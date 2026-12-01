---
title: "Adaptive research worked examples"
description: "Illustrative trajectories showing how source results revise questions, tool choices, and stopping decisions."
tags: [jeito-websift, research, methodology, evidence]
created: 2026-07-31
updated: "2026-09-30 12Z"
status: active
---

# Adaptive research worked examples

[Research](./SKILL.md) owns the operating method. This file illustrates it; [evidence and warrants](./references/evidence-and-warrants.md) owns claim support and [web tools playbook](./references/web-tools-playbook.md) owns provider recipes.

The examples below are synthetic. They demonstrate reasoning, not verified claims about a named product.

## A contained API question

**Request:** Does the project's pinned library support cancelling an in-flight request?

| Observation | What changes | Next action |
|---|---|---|
| The project manifest pins an older release. | “Does the latest library support cancellation?” is the wrong question. | Read version-matched docs or source. |
| Search returns current docs, with no older version. | Current docs cannot establish the pinned contract. The default month filter may have hidden older material. | Use `context7` with an advertised version or search without the relative filter. |
| Versioned docs name an abort signal. | Basic support is established, but the required cancellation stage is unclear. | Read the relevant implementation or example. |
| Source handles abort before dispatch but says nothing about streaming. | Split the question: before dispatch versus during streaming. | Follow the streaming path if that behavior matters to the user. |
| That path establishes cleanup for the requested stage. | The scoped contract is supported. Runtime behavior remains a separate claim. | Answer with the version and limitation; stop if no runtime proof was requested or needed. |

Do not search social platforms or sample providers merely to reach a coverage target. If implementation inspection still leaves a consequential lifecycle uncertainty, continue with the authorized local check or state the missing proof.

## A constrained replacement decision

**Request:** Find a simpler replacement for a local documentation search tool, preserving offline use and exact source locators.

Start with questions that decide eligibility:

- Does the candidate work offline after setup?
- Does it return locators into the actual retained source?
- Is the operating cost and maintenance burden lower than the existing tool?
- What current failure could invalidate the recommendation?

| Result | Revised working set | Next action |
|---|---|---|
| Broad search returns hosted answer engines. | These fail offline use; their vocabulary may identify an underlying local mechanism. | Search that mechanism with an offline discriminator. |
| A registry entry names a local package. | Package existence is supported; capability remains unverified. | Inspect shipped source/docs. |
| The package returns generated summaries without exact locators. | Reject it for this request. More popularity evidence cannot repair the failed requirement. | Follow a useful reference, or close this branch. |
| Another candidate documents both required capabilities. | Investigate actual locator semantics and setup/maintenance burden. | Read implementation and versioned setup; compare with the baseline. |
| An issue reports stale locators after edits. | Split the failure question into fixed/current versus still applicable. | Inspect the affected release and correction. |
| The correction applies only to a newer unsupported platform. | The candidate is not eligible for the current project. | Reject it; continue other productive branches. |

If a survivor qualifies, compare evidence for the dimensions that decide between it and the baseline. A task-scoped source or implementation difference can support a narrow recommendation; it does not prove universal superiority.

If no inspected candidate qualifies, identify the failed requirements and search scope. Missing candidates or inaccessible evidence remain gaps, not proof of global nonexistence.

## A disputed claim

**Request:** Is a new method more reliable than the existing approach?

Read the original evaluation. Separate measured outcomes from the headline: workload, baseline, versions, sample, and limitations. Follow a citation if it supplies the underlying dataset or implementation.

If independent reports disagree, identify whether they tested the same mechanism and conditions. Different workloads may support two scoped conclusions rather than a single winner. If a decisive contradiction remains and the relevant source or reproducible check is available, pursue it.

Provider agreement, different domains, or several agents repeating one paper do not create independent evidence. Close only when the requested conclusion is supported or the remaining dependency is explicitly blocked.

## Retain decisions, not activity

For resumable work, preserve the current question, evidence that changed it, next action, and what would change the conclusion. Use the existing [folder system](./references/folder-system.md#canonical-location-and-identity); do not create a parallel JSON ledger set just because the investigation is deep.

For current-project questions, the project's source, configuration, documentation, and observed behavior remain the applicability authority. Broader external discovery should serve a named local gap.
