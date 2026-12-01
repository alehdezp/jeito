---
title: "Maintainable implementation plan"
description: "Replace faulty execution models, improve output and guidance, and retire weak tests as part of each change."
created: 2026-09-28
status: focused-live-checks-passed
owns: "Proposed implementation sequence and decisions for the assessed extensions"
---

# Maintainable implementation plan

## Outcome and review boundary

Make the suite behave predictably, explain its results clearly, and become easier to change. Replace a flawed responsibility or state model when that removes the cause of several failures. Delete the superseded implementation and its obsolete tests in the same work package.

The initial September 28 approval covered **waves 1, 2 and 4**, with wave 3 held until prompt assembly was inspected. Later approvals covered repository guidance refinement, research-skill rewriting, and Tooltap runtime repair and activation. This document preserves the original design; the initial hold does not override those later decisions. Current startup/deferred policy stays as selected by the user; applying host defaults, further root README wording, and new product-policy choices remain separate.

[The component briefs](README.md#assessment-briefs) supply evidence; this plan now owns the proposed sequence. [Test strategy](test-strategy.md) owns the concrete proof replacement and pruning choices. These are dated proposals; landed behavior belongs in existing package contracts.

Implementation receipts and their limits are in [implementation results](implementation-results.md). The sequence below is the dated design, not a list of unfinished tasks. Later source changes and bounded Herdr checks must be read alongside it; agent outcome quality and comprehensive interaction acceptance are not established.

## Design rules for the work

- **Begin with the desired operation.** Describe the inputs, permitted effects, progress, final outcome and resource lifetime. Compare that simple design with today's implementation.
- **Replace complete broken paths.** One owner should prepare a rewrite, own a process, interpret policy, or capture a source. Avoid leaving two implementations that must be kept in sync.
- **Preserve useful capability deliberately.** Keep public tool names, source authority, meaningful provider controls, recovery access and existing user data. Historical implementation shape has no preservation entitlement.
- **Separate operation from presentation.** Model content, human cards and saved evidence should agree on facts, while each presents the appropriate detail.
- **Use the host's public interfaces.** Delegate provider transport and editor composition to Pi where its supported API suffices. Add local code for a demonstrated extension responsibility.
- **Delete as part of completion.** Remove abandoned branches, obsolete fixtures, unused imports/types and duplicate guidance after checking consumers. Avoid a second permanent compatibility implementation without an actual consumer.
- **Measure a relevant cost.** Use a bounded representative workload to decide resource/performance changes. No new benchmark service or numerical improvement promise is needed.

An implementation unit is complete when its operation works through the public boundary, its failure remains visible, its resources settle, and the superseded owner is gone. Passing a large test count cannot substitute.

## Wave 1 — replace faulty request, process and policy ownership

These three packages can be developed in parallel with separate file owners. Draft Lift's final context/declaration proof depends on Tooltap's effective history projection; resolve that interface together before acceptance. One coordinator integrates shared UI or root-file changes.

### 1. Draft Lift: one rewrite operation

**Replace:** the direct and comparison request paths, whole-body provider mirroring, separate cancellation/error handling, and retry re-entry through the user cooldown.

**Keep:** conversation-aware rewriting, templates, feedback, comparison, registered/native provider selection, explicit editor application and public commands.

Create one operation with a captured draft/session/model/context, an owned cancellation controller, one provider resolver, progress, and one terminal result. The direct command awaits it; the comparison view observes it. UI code does not construct a second request. A small request owner and review owner are sufficient; a general provider framework is unnecessary.

Delete speculative main-body mirroring. Keep only supported SDK session/cache options and necessary provider metadata. A unique new instruction must survive the *final* request for both `input` and `messages` shapes.

Resolve the supported context-projection boundary before finalizing request construction. `buildSessionContext()` plus `convertToLlm()` is not necessarily the main request's effective context: Tooltap transforms historical tool messages and rebases them across epochs. Reuse a supported projection or a narrowly owned existing transformation where required; do not replay lifecycle hooks ad hoc or restore payload mirroring. Final integration must cover Tooltap restoration and epoch changes with history/declarations that remain compatible.

**Selected request design:** keep Pi's native, active-context representation and necessary existing tool declarations; remove body mirroring. The rewrite never executes a returned tool call. Historical tool observations must survive, including citations, file locators, errors, images and user corrections. [Claude's documented tool results](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls) must remain associated with their tool-use messages. A declaration-free request would need additional provider/history proof or a deliberate context projection; that extra transformation is not selected here.

**Selected operation behavior:** one active rewrite per editor context. A repeated identical invocation while pending observes the existing operation; a deliberate new invocation supersedes and cancels the obsolete operation. Replace the clock-based cooldown/retry loop with this ownership rule. An explicit retry after a terminal failure is a new operation. Empty output, an unexpected tool call, authentication failure and cancellation retain their specific causes and preserve the draft; no automatic identical replay or fictitious no-tools fallback is selected. Update the recovery promise accordingly. Operation identity includes session, draft, template/feedback, provider/model and captured conversation revision. Only the current owner may publish progress, apply a candidate or clear pending state; an older cancellation/finalizer must not clear its successor. Exercise that supersession race directly.

**Proposed editor behavior:** a session change prevents automatic application; changed editor text leaves the candidate available for deliberate review. Revert should undo this operation's accepted replacement without silently replacing unrelated later work.

**Owners:** `extensions/draft-lift/index.ts`, a small proposed request/review module split, `index.test.mjs`, README. Exact filenames follow the settled responsibilities.

**Done when:** both interfaces use the same lifecycle; sentinels reach final payloads; cancellation reaches the side request; errors retain their causes; a late result cannot change another draft/session.

### 2. Shell: one owner for processes and retained output

**Replace:** module-global mutable execution state, shared scratch cleanup, delayed process inventory, disconnected wait races, and separate create/clone retention logic.

One loaded instance owns its directory, children, saved cells, counters, cursors and timers. Track children immediately. Exposing a public job ID is separate from owning the process.

Define cancellation explicitly: cancel a running foreground operation; cancel a polling wait without killing an intentionally detached job; preserve background work after soft-wait expiry. Establish session-switch/reload behavior against Pi's real lifecycle before assigning termination to those events.

Keep trustworthy process-group ownership through TERM/KILL escalation. Test the parent-exits/child-survives case; rediscovery after reparenting or a stale PID list is inadequate.

Use one capture record for retained bytes, capture completeness, exit outcome and recovery path. Foreground, poll and completion views consume it. Capture failure must settle into an honest outcome instead of escaping a stream callback. Preserve UTF-8, delta cursors, raw/compressed distinctions and access to early failures outside a tail.

**Owners:** `extensions/shell/index.ts`, proposed instance/output owners where useful, current tests and README.

**Done when:** two instances are independent; cancellation and shutdown settle owned work; create/clone obey one policy; log failure and omitted data remain recoverable or explicitly unavailable.

### 3. Tooltap: one policy and activation authority

**Replace:** configuration failure becoming empty permission sets and route-specific ordering that publishes permission before runtime acceptance.

Configuration returns an explicit absent/valid/invalid result. One policy state governs startup, restoration, model changes, markers, commands and ordinary enablement. On fresh invalid policy, retain a useful diagnostic control and refuse unproved policy-derived activation. A previously valid in-memory policy may be retained only with explicit reporting; no new persistent policy cache.

Compute a proposed activation, obtain the route's acceptance, then publish permission. Handle persistence failure honestly. This does not require a transaction framework across undocumented host internals.

Keep the epoch and trust contract: within a provider/API/model epoch, gateway-late enablement leaves serialized declarations byte-identical, keeps the target schema absent, and executes through `tools`. Policy repair must not silently promote gateway targets or mutate that declaration contract. Select recovery at the existing new-session/restart boundary: report that requirement clearly, and do not manufacture a model epoch or add configuration hot reload to make a repair take effect.

Derive visible success/failure from Pi's actual render context plus the operation result, including partial activation. Preserve Pi-owned attachments. Remove duplicated auditing while retaining the documented retrospective dump behavior.

**Owners:** `extensions/tooltap/extensions/index.ts`, small policy/result modules if justified, `test-harness.ts`, current contract and setup guidance.

**Done when:** malformed policy cannot grant access through any affected startup/restore/enable route; rejected activation stays rejected; wrapped errors look like errors; the complete gateway contract still holds.

## Wave 2 — coherent evidence, bounded work and host integration

### 4. Websift: one factual result, clear resource ownership

Use existing result types to represent each source's actual outcome. Derive counts, human rows and model metadata from that outcome. Preserve distinct fetched evidence, search leads, cached material and generated interpretation.

Apply density before choosing the final visible projection. Expansion must reveal promised rows or name a real retrieval route. Failure identity/cause and important omissions must survive compact presentation.

Keep the accepted automatic rescue trigger. Add calling guidance and a separate generation receipt, including whether it reread a URL or used an identified retained snapshot. A successful fetch remains usable when generation fails. Do not silently change rescue to opt-in.

Replace synchronous YouTube metadata acquisition with asynchronous, cancellable acquisition. Enforce a real subprocess byte budget and bound completed crawl retention.

Preserve source identity while reducing memory. Start with a documented byte/count budget for retained completed bodies, storing original content hashes beside existing cache paths. Those bodies remain exact snapshots while retained. After eviction, reuse cached content only when its hash matches; otherwise report original content unavailable. A mutable URL path must not silently substitute new bytes. Reuse existing cache and summary identities. Permanent immutable copies are deferred unless a stronger repeat-inspection promise justifies their storage/cleanup cost. Evicting bodies must preserve unreported completion metadata for the existing drain path. Any eventual job-record expiry needs an explicit visible outcome. Validate the hash of the same bytes subsequently ranked/summarized, avoiding a check-then-reread race.

**Owners:** Websift `src/types.ts`, `tools/web-fetch.ts`, `ui/tui-render.ts`, `fetch-cache.ts`, `crawl-jobs.ts`, `webclaw-spawn.ts`, YouTube handler, existing owning tests and docs. Keep this package under one writer.

### 5. FFF and Diagnostics: smaller integrations with real interfaces

For FFF, use composable autocomplete if the selected Pi floor supports the required behavior. Preserve delegated prototype methods, triggers, ranking, selection tracking, explicit-directory completion and fallback. Replace the broader first-party runtime with the completion responsibilities that have real callers. Remove unused grep/pagination/continuation machinery only after that inventory; preserve native dependency code and provenance.

Initialization completing after disposal must destroy its owned result and cannot reactivate the instance. Keep the actual native indexing/watcher tests.

For Diagnostics, use supported active-context projection, distinguish it from event-supplied messages, and report unavailable capture explicitly. Use collision-resistant names and retain private permissions and opt-in automatic capture. A collector and writer suffice.

**Owners:** the two extension entrypoints and their existing runtime/editor/collector/test files. These packages can proceed independently of Websift.

### 6. Make explicit runtime repair recoverable

Within the existing Shell and Tooltap setup owners, prepare a complete successor while retaining a recoverable predecessor. Replace delete-before-publish and partial adaptation paths. Test failure using disposable runtime copies/local fixtures. Startup must continue to avoid installation or repair.

This source work does not activate runtimes or take over Codeweave's approved host switch. Loaded-path proof belongs to the corresponding authorized activation.

## Wave 3 — align tool output, instructions and defaults

### 7. Rewrite guidance around actual decisions

Repair research and mini-research routes, including dedicated Context7 and optional Tooltap discovery. Standalone Websift remains usable. Replace activated W3/W4 compulsory query/provider quotas with evidence-based continuation and stopping; retain exact-fit checks and challenges to premature closure.

Fix the duplicate setup YAML key, obsolete provider route and maintenance advice that incorrectly expects fallback from single-attempt tools.

Keep cross-tool principles in `config/APPEND_SYSTEM.md`; pre-call constraints and field semantics belong in the registered tool contract; deeper optional workflows belong in skills. Verify which fields actually reach each supported request route before relying on deferred guidance fusion.

Rework `docs/tool-guidance-architecture.md` so historical rollout text cannot act as current implementation authority. Remove categorical wording rules when they conceal source validity, errors or cost. Keep warnings that must be known before an irreversible or paid action. Evaluate examples by whether they teach a real call.

Separate portable suite guidance from host-specific shell/path assumptions. Correct the blanket assertion that users cannot see tool calls or intermediate messages in Pi. Preserve concise progress and self-contained final answers. Remove duplicate instructions and unexplained optional-skill dependencies without deleting baseline behavior.

### 8. Make settings understandable and evidence-driven

Keep versioned defaults separate from live host state. An operator should be able to identify the effective route, startup/discoverable/denied state and invalid policy without seeing secret values. Improve existing status/doctor surfaces where necessary; do not add a new configuration language.

Trial deferring lower-frequency startup tools only against actual serialized requests and representative tasks. Count activation detours and wrong choices alongside saved input. Absence from one host is not sufficient reason to remove a third-party policy entry.

Keep Guidepin's current delivery default during the correctness work. Evaluate a simple pause/inspect choice and actual recurring input before changing cadence. Keep Stall Guard's safeguards and describe its watchdog dependency; change aggregate inclusion only after the supported integration result warrants it.

**Owners:** registered descriptions/guidelines, existing research/setup/maintenance skills, `config/APPEND_SYSTEM.md`, `config/tool.yaml`, existing guidance docs, Guidepin/Stall Guard owners when their bounded decisions are selected. Serialize edits to shared or concurrently owned files.

## Wave 4 — explain and prove the resulting product

Land README/installation refinements against the implemented candidate, not the assessment's old snapshot. Lead with an available selected-extension path, chain preparation success to registration, and describe aggregate readiness separately. Coordinate setup wording with Codeweave's active owner.

Correct diagram arithmetic, image descriptions, illegible essential labels and motion behavior. Preserve useful source art. Retire obsolete campaign navigation and confirmed unused assets through ordinary changes; keep meaningful ADR history.

Run the affected component proof as each unit lands. Then use owned **Herdr** sessions for cancellation, wrapped/mixed failures, expansion, rewrite/editor behavior and FFF coexistence. Record actual loaded identities and inspect both model-visible results and human presentation. The earlier outside-Herdr diagnosis was corrected; focused checks now pass in a genuine sibling pane. The [verification owner](verification.md#live-pi-interaction) records the completed and remaining interaction boundaries.

Do not make live interaction a reason to postpone independent source work. Equally, do not mark the interaction claim complete using fixtures. Broader suites run only when asserting an aggregate integration/release result.

## Integration, deletion and stopping rules

Every work package includes implementation, test replacement/pruning, its current owner documentation, and review. Tests are removed automatically under [the pruning rules](test-strategy.md), without a separate approval for each one.

A reviewer checks the final behavior and whether old paths truly disappeared. Shared UI frame geometry stays in its current owner; extension semantics stay with the extension. Package entrypoints/selected delivery inventories must include any new imported modules. No permanent benchmark, generic job engine, provider framework or configuration framework is selected.

The implementation can adapt module boundaries when source evidence supports a simpler design. A change to public names, provider/cost policy, aggregate membership, live host defaults, or historical data requires an explicit product decision rather than a quiet refactor.

**Protected concurrent work:** Codeweave Rust/native delivery and its now-approved activation remain with the existing undertaking. Do not rebuild loaded binaries, rewrite its source/mutation contracts, prune its tests, or alter its host transition. Coordinate shared renderer/root-test/setup edits before touching them. Existing user stores, caches, credentials and unrelated working-tree changes remain intact.

## First implementation commitment

Start with **Draft Lift's unified request lifecycle** and **Shell's resource owner** in independent package workstreams; Tooltap policy can run alongside them with a separate owner. These changes remove confirmed causes of ordinary failure and establish maintainable boundaries for the output and guidance work that follows.

Completion means the requested behavior has useful proof, obsolete code/tests are removed, current documentation agrees, and remaining live/deployment limits are stated. It does not mean every file was rewritten or that a test-count target was reached.
