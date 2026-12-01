---
title: "Pi integration: reliable diagnostics and composable completion"
description: "Bounded fixes and decisions for Context Diagnostics and FFF Search, separating API defects from untested interaction and performance claims."
created: 2026-09-28
status: proposal
owns: "Second-pass Context Diagnostics and FFF Search integration assessment"
---

# Pi integration: reliable diagnostics and composable completion

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

Fix Context Diagnostics before relying on its manual exports: it silently omits the conversation. Keep FFF focused on filename completion, correct how its editor ownership is described, and close its asynchronous disposal gap. Changing the completion API or pruning its inherited runtime should preserve current behavior rather than become a new finder project.

Context Diagnostics belongs outside the aggregate. FFF's optional value is fast indexed filename completion with stock fallback and explicit-directory handling. Neither needs a larger public tool surface. [Verification](verification.md) records dependency identities and executed checks; package inclusion and compatibility choices are collected in [decisions](decisions.md).

## Diagnostics must capture an actual conversation

**Confirmed defect.** [The collector](../../../extensions/context-diagnostics/index.ts), lines 44–47, falls back to `(ctx.sessionManager as any)?.messages`. The real SessionManager does not expose that property. [The existing test](../../../extensions/context-diagnostics/index.test.mjs), line 15, supplies it in a fake context, so its passing result protects a shape the host does not provide.

A first-pass registered-command probe used the repository Pi 0.84.3 in-memory SessionManager with a synthetic user message. Resolved context contained one message; the written dump contained zero. The second pass also inspected the actual PATH Pi 0.87.1 manager: one appended message appeared in the branch and built context, while `"messages" in manager` was false. The latter is a narrow API check, not a complete extension run against that host.

**Bounded change.** Use the supported active-context API for the selected observation point. The read-only interface exposes active entries; do not substitute another undeclared property merely because a concrete runtime currently has it. If capture is unavailable, report that capability as unavailable rather than writing a plausible empty conversation.

Define what the exported field represents. Manual active-session context and the `context` event's supplied messages are different observation points. Neither automatically equals the final provider request after transformations. Label the observation point in the dump and retain the README's existing boundary.

Acceptance should replace the invented fixture with a real in-memory manager or a fixture constrained to the supported public interface. Append one public sentinel user message and an assistant response, then exercise a branch and compaction boundary. Invoke the registered command with a temporary `PI_CODING_AGENT_DIR`; inspect the JSON and remove it afterward. Confirm the selected active context appears, excluded branches do not, and event-supplied messages remain distinguishable. Keep file-mode and label checks.

The filename at lines 60–63 has only second precision, so same-label captures can overwrite within one second. Collision-resistant naming is a small follow-up. Broader retention and file-safety policy should remain explicit development-tool decisions rather than expand this capture repair.

## FFF owns an editor slot today

**Confirmed documentation mismatch; untested coexistence risk.** [The entrypoint](../../../extensions/fff-search/index.ts), line 15, calls `setEditorComponent` with `FffEditor`. [The subclass](../../../extensions/fff-search/src/editor.ts) wraps autocomplete through `setAutocompleteProvider`, but installing that subclass still occupies the custom-editor slot. Describing the integration as provider wrapping without that detail makes coexistence harder to understand.

The installed Pi 0.84.3 host has `addAutocompleteProvider`: it applies wrappers to its default editor and any active custom editor. This supports investigating a smaller integration, and also disproves an automatic assumption that FFF already conflicts with Draft Lift's provider wrapper. No load-order failure was demonstrated.

**Recommended choice.** Prefer a composable provider wrapper if the supported Pi floor supplies all required behavior. Preserve trigger characters, delegated methods, ordinary completion and selection tracking; object spreading a class instance does not necessarily preserve its prototype methods. If a custom editor remains necessary, document its ownership accurately and exercise coexistence before claiming support.

Acceptance includes another custom editor and Draft Lift in both load orders: filename suggestions, templates, ordinary completion, multiline input and paste remain usable. Restrict editor-only native warm-up to an appropriate interactive mode. Actual terminal checks must follow the user's Herdr-only route; source inspection does not substitute for those checks.

## Close lifecycle gaps before pruning

**Source-level race.** In [the runtime](../../../extensions/fff-search/src/fff-runtime.ts), `ensure` awaits initialization at lines 259–266 and then stores the finder. `dispose`, lines 270–279, destroys only the current finder and clears the pending reference. Initialization can subsequently complete and assign a finder to the disposed instance. The entrypoint's identity check suppresses an obsolete notification; it does not dispose that late finder. Native watcher leakage was not measured.

Add a disposal/generation guard that destroys a late owned result and prevents reuse. A delayed initialization fixture should settle after disposal and record exactly one destruction. Preserve externally supplied finder ownership. Then confirm normal initialization, search, selection tracking and shutdown.

The runtime also retains `findFiles`, path resolution, related search, grep and continuation machinery beyond its current completion consumers. These are first-party pruning candidates after an import/caller inventory. Keep the native dependency intact. Remove branches through ordinary commits and preserve useful provenance.

Explicit-directory completion reads, scores and sorts the directory before taking the display limit ([outside-search.ts](../../../extensions/fff-search/src/outside-search.ts), lines 107–125). This establishes work proportional to directory size, not a demonstrated typing problem. Measure a representative large directory before adding caching or another index. Preserve the deliberately narrow one-directory behavior and let stale suggestions settle without replacing newer input.
