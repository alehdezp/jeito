---
title: "Six decisions worth making"
description: "Product choices with explicit recommendations, counterarguments, and small deciding experiments."
created: 2026-09-28
status: proposal
owns: "Dated options for maintainer judgment; no packaging or policy change is authorized here"
---

# Six decisions worth making

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

My recommendation is to make the product easier to adopt and easier to support before expanding its architecture. Lead with a useful selected extension, prove one Tooltap compatibility profile, and fix the request/output defects in the component briefs.

The uncomfortable conclusion is that some of the most sophisticated machinery currently asks for more trust than its evidence earns. Draft Lift's provider-body mirroring has a reproduced correctness failure without a demonstrated cache benefit. Guidepin's recurring reminders have delivery proof but no established improvement in judgment. Multiple Tooltap routes have different capability requirements. These deserve different decisions; they are not all broken features.

The cards below are choices. Benefits marked as hypotheses remain unmeasured. Each includes a reason the recommendation could be wrong.

## 1. Lead with a useful collection; let the complete harness earn its distribution promise

**Recommendation — bold:** introduce jeito as a collection of Pi extensions that work together. Make one selected-extension journey the first installation example. Keep the aggregate as the complete, opinionated configuration, with its readiness stated precisely.

**Basis.** [The manifest](../../../package.json) aggregates eight extensions. [Getting started](../../../docs/getting-started.md) already has selected-workspace preparation, while the full bare-clone route depends on Codeweave Core delivery. Guidepin is deliberately suite-only. This is an existing product seam.

**Expected benefit.** A reader can try a capability without adopting every native runtime and workflow assumption. This is an adoption hypothesis; no new-user session was completed in this assessment.

**Strongest objection.** Integration is the project's identity. A collection-first pitch can make it look like miscellaneous utilities and undersell shared UI, source authority, and deferred tools.

**Smallest move.** Trial selected-extension onboarding while retaining the coherent-harness identity; a full collection-first repositioning remains the bolder alternative. Change the route and explanation using the existing prepared-checkout path. Do not introduce profiles, new repositories, another installer, or an npm publishing commitment to make this experiment possible. The [installation brief](installation-and-publication.md) specifies the current route and its prerequisites.

**What would change my mind.** A fresh reader understands the aggregate's prerequisites and reaches first use more reliably than through selection, or users consistently need the combined behavior immediately. Observe one representative task through each candidate route in owned Herdr sessions; document confusion and missing prerequisites.

**Cost and reversibility.** Low for presentation. Actual changes to aggregate membership are separate migration decisions. Preserve the active native delivery undertaking.

## 2. Support one identified Pi capability profile first

**Recommendation — strong:** make one concrete Pi/runtime combination the supported Tooltap route. Keep other routes available with qualified status until equivalent evidence exists. Favor the current gateway contract when it can be proved on the chosen runtime.

**Basis.** [Tooltap's implementation](../../../extensions/tooltap/extensions/index.ts) selects native, direct, or gateway according to different capabilities. Even gateway needs `getRegisteredTool`; a numeric peer floor does not prove that API exists or executes the intended loaded target. The local CLI and imported SDK also resolve to different versions, as recorded in [verification](verification.md).

**Expected benefit.** Installation and support become explainable. There are fewer combinations of permission, restoration, provider serialization, runtime patching, and error handling to promise at once.

**Strongest objection.** Provider diversity is part of Tooltap's value. Native deferred tooling may become the best integration, and direct routing may already serve a real consumer.

**Smallest move.** Narrow the support statement and acceptance matrix before deleting any adapter. Record exact capabilities and adaptation status. For gateway, establish byte-identical serialized declarations within one provider/API/model epoch, absent late target schema, and successful wrapper execution together. A genuinely new epoch can rebase under the existing contract.

**What would change my mind.** Identified consumers and complete loaded-session receipts for the other routes. Keep those receipts specific; model names and passing fixtures alone cannot substitute.

**Cost and reversibility.** Moderate proof work; low source change initially. Never advertise gateway as stock-Pi compatible merely because it is the default. Native parity must be demonstrated before retiring a compatibility layer. Route runtime preparation and recovery through the existing setup owner.

## 3. Make reminder delivery an explicit operating choice

**Recommendation — experiment:** keep the goal-management skill and append-only reminder implementation. Offer a simple enable/pause choice for future delivery, with inspectable reminder text.

**Basis.** [Guidepin's README](../../../extensions/guidepin/README.md) describes input reminders, periodic refreshes at 50k-token boundaries, hidden ordinary-display text, and accumulated context cost. It explicitly does not claim established adherence benefits.

**Expected benefit.** Users can understand and choose the intervention. The goal skill can remain useful even when a particular session does not need repeated reminders.

**Strongest objection.** The suite is intentionally opinionated. Users may disable the intervention that prevents a long task drifting, then judge the resulting behavior as a harness failure.

**Smallest move.** One delivery switch and one inspection route. Avoid a reminder scheduling language, multiple personalities, or a new state machine. Pausing affects future messages; it does not rewrite prior history.

**What would change my mind.** Bounded tasks showing a specific, repeated correction attributable to reminders with an acceptable cost. Compare one intent-change task and one continuation task with delivery enabled/paused; inspect actual inserted bytes, timing, and the next agent action. Do not infer universal benefit from two examples.

**Cost and reversibility.** Small implementation but a real product-policy choice. Keep the current behavior selectable and preserve user-instruction priority. Removing Guidepin entirely is not justified by the current evidence.

## 4. Make startup visibility compete for its recurring cost

**Recommendation — measure first:** trial deferring `web_answer` and `web_lookup`, while preserving discoverability and public names. Do not reduce every schema at once.

**Basis.** [Versioned tool policy](../../../config/tool.yaml), lines 14–38, lists five core and fourteen startup names, including four Websift tools. These are configured names, not proof that every one is available or serialized in every session. Available startup tools add their schemas.

**Expected benefit.** Less repeated input and fewer initial choices in coding sessions.

**Strongest objection.** Deferral may add an activation turn, hide the right capability, or create a routing failure. Saving declarations can increase total tokens or reduce quality.

**Smallest move.** Compare the assembled declarations under the current and trial policies. Then run one coding and one research task with the same identified setup. Count missed capabilities and activation detours alongside bytes and reference-token counts. Measure actual requests; YAML size is not the metric.

**What would change my mind.** Frequent immediate use, worse choice quality, or extra turns that outweigh the declaration cost. In that case retain startup visibility and improve descriptions.

**Cost and reversibility.** Low for a versioned-policy experiment. Applying it to the user's host still belongs to the existing preview, backup, confirmation, and restart flow. Gateway declaration stability within an epoch remains mandatory.

## 5. Keep Websift's specialist tools and retained evidence

**Recommendation — conservative:** improve discovery descriptions before attempting one universal web tool.

**Basis.** [Websift](../../../extensions/websift/README.md) distinguishes lexical discovery, generated answers, retrieval, lookup, and provider-specific controls. Retained source material supports inspection after compact results. Tooltap already offers deferred visibility.

**Benefit.** Tool intent and evidence rights remain legible. A generated answer and a retrieved source do not silently become interchangeable.

**Strongest objection.** Ten tools can overwhelm a standalone session. Similar names may still lead an agent to the wrong method even when each implementation is sound.

**Smallest move.** Give an agent three distinct needs using only the registered descriptions: a known page, a constrained candidate search, and versioned documentation. Inspect choices, arguments, and avoidable calls. Rewrite descriptions where they misdirect. Preserve the provider controls that actually change retrieval.

**What would change my mind.** Persistent selection ambiguity after concise description repairs, especially without Tooltap. Then consider grouping a specific overlapping pair with a migration path. Tool count alone does not justify breaking all names.

**Cost and reversibility.** Small for description repair, high for a consolidated API. Keep source identity when reducing retained memory; replacing old crawl bodies with mutable cache paths can silently change historical evidence.

## 6. Treat Stall Guard as a named compatibility integration

**Recommendation — clarify now; decide inclusion after one real integration check.** Keep the recovery code, name its watchdog dependency, and consider optional placement if the aggregate mostly loads it dormant.

**Basis.** [Stall Guard](../../../extensions/stall-guard/README.md) says it does not detect stalls. It reacts to a particular external watchdog signal. [The aggregate](../../../package.json) loads it by default.

**Expected benefit.** Users can tell which component detects the failure and which continues work. Custom fixes can remain useful without carrying an unexplained universal product promise.

**Strongest objection.** Dormant loading may cost little. Recovery is valuable precisely when a user would not remember to install it, and removing it from the aggregate could quietly reduce reliability.

**Smallest move.** Prove one tagged stall, one explicit user abort, and one stale event using the named watchdog/Pi combination. Preserve the resume bound, progress reset, and stale-turn protection. Improve placement and wording before deciding whether to change the manifest.

**What would change my mind.** Evidence that the supported baseline still needs it often and it safely resolves those failures. That supports keeping the current default with better explanation.

**Cost and reversibility.** Low documentation cost; a manifest change needs migration guidance. Deleting the implementation or rewriting its history is unwarranted.

## Suggested decision order

Choose the adoption route and support profile first: **1 → 2**. Repair the confirmed component defects in parallel where ownership permits. Run the small startup-visibility experiment next. Keep the specialist tools. Defer reminder and Stall Guard membership changes until their particular interaction evidence exists.

A decision to keep a feature is a useful outcome. The aim is a product whose behavior, cost, and support boundaries can be explained honestly.
