---
title: "Test replacement and automatic pruning"
description: "Preserve real failure protection while removing duplicated, misleading, and implementation-bound assertions."
created: 2026-09-28
status: applied-with-live-proof-pending
owns: "Test decisions for the maintainable implementation plan"
---

# Test replacement and automatic pruning

The [implementation plan](implementation-plan.md) includes test cleanup in every package change. Remove tests and scaffolding that have no useful remaining job. Replace inaccurate boundaries before relying on their green results.

This applies the existing rule in [APPEND_SYSTEM.md](../../../config/APPEND_SYSTEM.md#verify-by-the-claim) and the accepted [independent-oracle decision](../../design-sessions/2026-08-28-independent-test-oracles-and-performance-scope.md). A new repository-wide testing framework or additional policy layer is unnecessary.

**Origin:** these choices were proposed before implementation, then rechecked against current callers and failure boundaries. The approved code work has applied the pruning rules below; [implementation results](implementation-results.md) records executed proof and remaining live checks. The candidate table preserves the original rationale, not current line numbers or a list of still-open defects.

## Rules for automatic cleanup

For each touched test, name the real failure it protects and the independent expected result. Expectations should come from the caller's promise, a reported failure, an external interface or a trusted specification.

- **Keep** distinct protection for source/evidence integrity, permissions, billing, cancellation, process ownership, real provider dispatch and public syntax.
- **Consolidate** repeated setup and assertions covering the same behavior. Transfer unique edge cases to the remaining owner before removing the duplicate.
- **Replace** invented host interfaces, tests that never reach the failing boundary, and expectations copied from the defective implementation.
- **Delete** obsolete-feature tests, fixture-count checks, wording locks with no contract, empty smoke tests, and unused test-only plumbing after the replacement owner is present.

Deletion is normal work within the approved implementation package; it needs no separate permission round. Do not delete a failing valid test merely to obtain a green run. Do not classify every string check, snapshot or small test as decorative: serialized declaration bytes and public error/evidence labels can be the actual contract.

A useful test survives internal reorganization and fails when its named behavior breaks. Use a targeted negative control when its value is doubtful—for example, a failed tool with a success marker. Do not create a mutation-testing campaign for every branch.

## Concrete changes already supported by inspection

| Owner | Proposed action | Protection that remains |
|---|---|---|
| [Shell tests](../../../extensions/shell/index.test.mjs), “bash result tints error and warning output lines” near line 169 | Delete the misleading standalone smoke. It checks that strings appear, not tint. Fold useful error visibility into the actual outcome test. | Failed output remains visible with the correct semantic state. |
| [Shared UI matrix](../../../tests/jeito-density-matrix.test.mjs), fixed `rendered === 728` near line 120 | Remove the fixture-count assertion. | Renderer inventory, width/density bounds, registration, nonmutation and meaningful status checks stay. |
| Shell density tests and shared UI geometry | Consolidate common frame/line assertions into the shared owner. | Keep unique cycling, host-expansion independence, Unicode/ANSI/tab behavior and completion-message semantics. |
| [Tooltap harness](../../../extensions/tooltap/test-harness.ts), renderer smoke near lines 436–442 | Replace “contains ANSI and target text” with failed-target and mixed-outcome cases using Pi's actual render context. | Target identity and truthful errors across the real interactive and export shapes. |
| [Shared catalog](../../../tests/jeito-ui-catalog.mjs), Tooltap cases near lines 165–169 | Correct the test adapter to pass the host error channel. | Shared cards are exercised with the interface Pi actually calls. |
| [Diagnostics tests](../../../extensions/context-diagnostics/index.test.mjs), fake context near lines 9–16 | Replace invented `sessionManager.messages` with a real public in-memory manager or an interface-constrained fixture. | Active conversation, branch/compaction handling, private files, safe labels and no default automatic capture. |
| [Draft Lift tests](../../../extensions/draft-lift/index.test.mjs), provider function identity cases | Consolidate into a compact precedence table that actually invokes the request path. | Registered provider, native provider and built-in fallback reach the expected fake stream. |
| Draft Lift instruction/feedback prose assertions | Replace redundant full-sentence locks with distinct draft/feedback sentinels in final provider payloads. | Required protocol boundaries and meaningful model-specific inclusion/exclusion stay; instruction delivery is exercised. |
| [Websift registration](../../../extensions/websift/tests/registration.test.mjs), repeated schema and limit cases | Consolidate accepted catalog variants, root-object constraints and invalid-input/zero-call results. | Preserve the flat schema requirement: it protects an actual serving-stack argument-loss problem. |
| Websift registration's old Context7-via-`web_lookup` cases | Retire obsolete route expectations. Use valid catalog inputs for catalog bounds, and the dedicated Context7 boundary for documentation lookup. | A test must fail for the intended reason. Preserve applicable wrong-source diagnostics for current calls. |
| Websift mocked SkillsMP lookup | Supply isolated configuration and an explicit fake credential. | Catalog evidence, controls and rate-limit mapping remain covered without a maintainer account. |
| [Websift secret gate](../../../extensions/websift/tests/no-secret.test.mjs) | Inspect actual outward error messages and returned failure text as well as serialized objects. `JSON.stringify(Error)` can omit the revealing fields. | Credentials remain absent from successful and failed public outputs. |
| [Shell installer test](../../../extensions/shell/install-lean-ctx.test.mjs), source regex rejecting certain command words | Replace incidental source-spelling checks with a disposable binary's recorded invocations and host-state observations. | Preparation does only its promised work; renamed/dynamically composed unwanted commands cannot evade the test. |

Lines identify inspected candidates, not frozen edit instructions. Keep fixture reuse local to a real shared boundary. A large universal test harness would recreate the maintenance problem.

## Proof that earns its place after redesign

### Draft Lift

One registered-operation trajectory can cover the chosen lifecycle with table-driven provider shapes. Inspect the final request, not merely a helper's return value.

Preserve a draft sentinel, a user correction, citation/file location, prior failed tool result and supported image through active-context preparation. Include a compacted/branched history and Tooltap restoration/epoch rebasing. Verify the supported effective-context boundary; raw SessionManager projection is not automatically the final provider context. Exercise direct and comparison entrypoints, cancellation while the main agent is idle, repeated pending invocation, superseding work, session/editor change, feedback and an explicit retry after failure. In a supersession race, the cancelled predecessor cannot publish late output or clear its successor's state.

The proposed design removes automatic replay. Assert that authentication, empty output and unexpected tool calls retain their specific outcomes and do not make hidden provider calls. Preserve actual provider selection. These tests do not prove that a model's rewrite preserves meaning; that remains interaction evidence.

### Shell

Start two disposable instances. Cancel a foreground command, cancel only a job wait, and stop one instance while the other continues. Include a stopped child and a parent that exits before its resistant descendant. Verify process state and file ownership.

Retain the substantive raw-output, early-filter-match, UTF-8 and cursor checks. Inject a capture failure and require honest completeness. Prefer observable completion over arbitrary sleeps. Remove dependence on shared `/tmp/jeito-shell` cleanup; tests should not require stopping unrelated sessions.

### Tooltap

Exercise actual config decoding, startup/restoration and enablement with absent, valid, malformed and scalar input. Make a route setter reject. Permission and output must reflect what actually happened.

Keep declaration-byte stability, absent target schema and successful wrapper execution **together**. Preserve zero underlying calls for invalid arguments. Keep actual serializer tests and generated-prompt tests: they exercise different interfaces despite both comparing strings. Keep patch-drift/syntax rejection before mutation; source transformation is the product at that boundary.

For output, use `context.isError` as supplied by Pi and preserve the export shape. A failed target must remain visibly failed in compact and expanded views. Do not infer attachment failure from a text renderer.

### Websift

Use one mixed-source trajectory to check returned metadata, visible source state, count and expansion. Use existing fetch/cache/job tests for rescue accounting, cancellation, byte limits and inspection after cache refresh or memory eviction.

Keep no-hidden-fallback, zero-call abort/policy rejection, destination checks and credential handling. Keep whole-record output and omission-count assertions: decoding independently supplied records under a tight output budget protects recoverability, even if the old test name says “round-trip.”

### FFF, Diagnostics and companions

Keep FFF's real native initialization/search and file-mutation watcher tests; no redundancy was established. Add a delayed-init/disposal case to the existing owner, then prove editor coexistence through Herdr.

Diagnostics must write the actual selected active context privately and avoid same-label filename collision. Event-supplied messages need their own observation label.

Guidepin's persistence and prefix checks remain valuable even though they do not establish improved judgment. Stall Guard's user-abort, stale-turn and resume-limit cases remain valuable. Changes in their optional product role do not justify deleting these safeguards.

## Execution and completion

For each coherent implementation unit:

1. Agree on the promised behavior and independent expected outcome.
2. Replace the broken owner and inaccurate fixture together.
3. Remove superseded code, assertions and test-only helpers; preserve unique protections.
4. Run the focused owner, relevant type/build check and affected shared consumer checks after the final edit.
5. Inspect the actual failure/result and perform Herdr interaction where the claim needs it.

Broaden to aggregate checks for an aggregate claim. Root/native Codeweave campaigns are not a default prerequisite for unrelated extension fixes. Shared tests must preserve that owner's cases while edits are coordinated.

Report a compact explanation of removed maintenance work and retained failure protection in the change receipt. Avoid a permanent deletion ledger, coverage quota, target test count, or “all green” score. The result should be easier to maintain because fewer tests prove more relevant behavior—not because failures were hidden.
