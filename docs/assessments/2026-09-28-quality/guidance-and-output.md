---
title: "Guidance and output that earn their space"
description: "Refine research instructions, tool selection, and shared Pi output without replacing their existing owners."
created: 2026-09-28
status: proposal
owns: "Dated refinement brief; source skills and UI contracts remain authoritative"
---

# Guidance and output that earn their space

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

**Recommendation:** repair instructions that demand work unrelated to the question, then improve the information preserved in compact output. Optimize for a correct next decision. Smaller prompts and tidier cards are useful only when they retain that ability.

The current baseline already has valuable rules: keep routine framing internal, ask questions that change action, distinguish evidence from inference, and choose verification proportionate to the claim. Preserve them in [APPEND_SYSTEM.md](../../../config/APPEND_SYSTEM.md). No wholesale prompt rewrite is justified by file length.

## Research: keep rigor, replace compulsory volume

The [research skill](../../../extensions/websift/skills/research/SKILL.md) correctly excludes ordinary known-URL and API lookups. Once activated for W3/W4 research, it combines good discrimination with unconditional work quotas. It requires almost all providers, 12–15 mutated queries, 8–10 primary fetches, three lanes with several rounds each, and spending those budgets before a no-winner conclusion. These are explicit instructions, not an inferred model habit.

That can make a well-supported narrow answer procedurally incomplete. It can also force calls to unavailable or irrelevant providers. This assessment did not measure wasted API charges or agent time; the design problem is that stopping depends on volume even after the remaining uncertainty has been resolved.

Keep exact-fit admission, source reading, negative evidence, version checks, query changes after repeated false positives, and honest no-winner conclusions. Replace the universal quotas with a decision-based contract:

> Name the uncertainty that another search could resolve. Choose a source class capable of resolving it. Continue while the missing evidence could change the answer and the next attempt is justified. Stop with the supported conclusion and explicit limits when additional lanes cannot reasonably change it, or when the agreed scope is exhausted.

A broader comparative investigation can still justify many sources and adversarial search. A primary source can establish a narrow API fact without a social lane. No-winner should mean “no qualifying candidate found within these checked sources and constraints,” unless stronger coverage was actually established. Internet-wide exhaustiveness is not something a query counter proves.

The strongest objection is that removing quotas makes shallow closure easier. Address that by checking the decisive uncertainty and the strongest plausible counterexample before closing. Preserve receipts for consequential rejections; do not require a ledger entry for every irrelevant hit.

### Repair the actual tool route

The same skill says nine tools and activation through `tool_search`; it also routes Context7 through `web_lookup`. Reconcile these statements with [Websift registration](../../../extensions/websift/index.ts) and [Tooltap's stable `tools` control](../../../extensions/tooltap/docs/contract.md). Use the live registered schema for arguments; avoid copying complete schemas into prose. Keep standalone Websift usable: teach the `tools` gateway when installed and the actually registered callable tools otherwise. Repairing the old discovery name must not introduce a mandatory Tooltap dependency.

The proposed skill should teach method selection:

| Need | Choice to explain |
|---|---|
| A known page or primary passage | Retrieve it and retain the source location |
| Candidate discovery | Select the search method whose filters fit the uncertainty |
| Generated orientation | Treat it as provisional, then inspect its cited source |
| Versioned library documentation | Use the registered Context7 capability and explicit version |
| Provider unavailable | State the gap; change method only when the new method still answers the question |

Repair the owning skill, [mini-research](../../../extensions/websift/skills/mini-research/SKILL.md), and their shared references together. Mini-research repeats the old Context7 route. A global search-and-replace would miss the reasoning that assumes the retired surface.

The operational skills need a small adjacent repair. [Setup](../../../extensions/websift/skills/websift-setup/SKILL.md), lines 65–75, repeats `priority.fetch` and includes the retired `native` route. [Maintenance](../../../extensions/websift/skills/websift-maintain/SKILL.md), lines 25–32, instructs the reader to confirm a second fallback attempt for transient failures, even though current search and answer tools intentionally make one attempt. Supply one configuration example that parses through the package's parser and distinguish fetch fallback from single-provider calls. Reuse these owners; do not create another operations guide.

### Acceptance for the instruction change

Use an ordinary versioned API question to verify that the skill stays inactive. Then explicitly invoke it for a bounded source-dependent decision with one decisive source, a multi-constraint comparison that needs another evidence class, and a no-match question with an unavailable provider. These three activated tasks exercise the changed stopping rules. Inspect actual selected calls and conclusions. Success is correct scope, valid tool use, and a justified stop. Do not require the same call count or same path across all three.

These are future acceptance tasks. This pass verified the instruction mismatch; it did not run model conversations through the revised text.

## Compact output: preserve the distinction that changes action

A TUI card and model-visible tool content are separate surfaces. Collapsing a human card does not establish fewer model tokens. A compressed model result does not establish that a person can spot a failed source.

For a representative operation, the first useful view should reveal its outcome, target, decisive evidence, and material incompleteness. Include a recovery action only when one exists and is needed.

Illustrative mixed fetch output:

```text
7/8 pages fetched · 1 failed
✗ example.test/blocked · permission denied
3 additional source rows · expand to inspect
```

This is a design specimen, not an implementation contract. The expansion line becomes valid only when the omitted rows can actually be shown. [Web evidence](web-evidence.md) and [Tooltap](tooltap.md) own the confirmed false-status repairs.

A compact success should not pay for a generic tutorial. A compact error must retain enough identity and cause to choose recovery. Source paths, line ranges, cache identities, and changed-file counts deserve space when they prevent a mistaken next action.

## Strengthen the existing shared gallery

[The shared UI catalog](../../../tests/jeito-ui-catalog.mjs), lines 29–31, already exercises widths and four density budgets. Its geometry tests passed in the first pass while the counterexamples in this packet still failed semantically. Keep that infrastructure and add a few realistic specimens:

- a wrapped error using Pi's actual render-context error channel;
- a mixed fetch batch with a distinct failed and omitted source;
- an expansion that exposes the promised row;
- an attachment whose display remains owned by Pi.

Do not infer an image-display defect from a text-only custom renderer: the inspected Pi host renders image attachments separately.

The source implements `ultra`, `condensed`, `normal`, and `extended`, with default `condensed` and budgets 1/8/30/120. The [shared renderer](../../../extensions/codeweave-pi/src/core/tui-render.ts), lines 88–108, and gallery agree. Some contributor guidance names only three. Reconcile the shared documentation and reusable guidance with the settled owner; preserve `Ctrl+U`, Pi-native `Ctrl+O`, and the shared density symbol. This is a documentation alignment task, coordinated with the active owner.

## Prompt cost and recurring intervention

File size establishes an opportunity to inspect duplication, not model cost or reduced quality. Skills may be inactive; YAML comments may never reach inference. Count the assembled request if the question is recurring input.

[Guidepin](../../../extensions/guidepin/README.md) already admits that reminder benefit is unestablished and context cost accumulates. Keep that honesty. Its append-only persistence and goal-management skill are useful independent properties; neither proves improved judgment. The enable/pause experiment in [decision 3](decisions.md#3-make-reminder-delivery-an-explicit-operating-choice) addresses the delivery choice without discarding the skill or rewriting session history.

The completion criterion for this brief is practical: an agent can choose the right tool and stop for the right reason, while a person can distinguish success, partial evidence, and failure in the compact view. Token reduction remains a measured consequence, not a promised outcome.
