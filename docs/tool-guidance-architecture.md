---
title: "Tool guidance architecture"
description: "Where each tool's operating manual lives, how it reaches the model, and the writing rules every tool draft follows."
tags: [tool-guidance, prompt-guidelines, writing-rules, tooltap, codeweave-pi]
created: 2026-08-18
updated: 2026-11-28
status: active
owns: "Tool-guidance authoring contract: source ownership, delivery paths, writing rules, and maintenance flow"
audience: mixed
related: [README.md, extensions/codeweave-pi/docs/tool-operating-reference.md, extensions/websift/docs/adr/0001-product-and-evidence/0005-tool-local-agent-guidance.md]
---

# Tool guidance architecture

Each registered tool owns its description, parameter schema, optional prompt snippet and supplementary guidelines. Pi and Tooltap deliver these through different parts of a request. Write against those actual paths; there is no general description-fusion step.

The specimen list and review sequence below record the August 2026 rollout, not current registration. Explore and Trace were later retired; codeweave-pi's current registered inventory and Grep replacement are in `extensions/codeweave-pi/docs/tool-operating-reference.md`.

## Registered guidance

| Field | Authoring responsibility | Ordinary Pi 0.87 delivery |
| --- | --- | --- |
| `description` | What the tool does, when to choose it, and consequential conditions needed before calling | Provider tool declaration |
| `parameters` | Accepted values, argument relationships and examples that clarify actual use | Provider parameter schema |
| `promptSnippet` | Short capability summary | Generated system prompt's tools section |
| `promptGuidelines` | Supplementary composition, escalation and non-obvious workflow advice | Generated system prompt's rules section |

These fields need not be adjacent. Keep indispensable call constraints in the description or schema. Pi's custom SYSTEM replaces its generated preamble, tool summaries, rules and documentation sections; it does not remove ordinary tool declarations. Tooltap supplies the complete registered usage contract in late-activation results. See [Delivery contract](#delivery-contract) for the route boundary.

## Writing rules

1. **Give each fact a primary owner.** The description explains capability, selection, and consequential pre-call conditions; parameters explain accepted values and relationships; guidelines teach non-obvious composition and recovery. A required call condition must survive any delivery path that omits supplementary guidance.
2. **Distinguish preparation from outcome.** Explain cost, mutation, automatic escalation, version requirements, and evidence limits before they affect a choice. Results report the actual execution, applied controls, omissions, retained evidence, and next useful action. Brief repetition is justified when both decisions need the fact.
3. **Teach the decision.** State when this tool resolves the question and when another tool or existing evidence is more appropriate. Explain recovery when a failure or incomplete result changes the next action; avoid recipes that automatically repeat calls.
4. **Use examples for a demonstrated ambiguity.** A minimal example may clarify syntax; a larger example may teach interacting controls. Neither is mandatory. Do not impose headings, example counts, field formulas, or a minimum length.
5. **Keep claims bounded.** Retrieval freshness, source versions, cache age, partial success, and generated interpretation are meaningful conditions. Describe them precisely when they affect correctness; remove adjectives that merely advertise quality or speed.

## Language and parameter descriptions

Use familiar operations and concrete effects. Prefer behavior over internal implementation names; retain a provider, public tool, or dependency name when it helps select the right capability, construct a valid call, understand cost, or diagnose availability.

A parameter description should explain its meaning, accepted values, default, and consequential interactions that the schema alone cannot express. Include advanced usage only when it teaches a useful distinction. Avoid repeating the tool introduction or promising a benefit that has not been established.

## Drafting and review

Read the registration, validation, execution, and output owners before changing their explanation. Check examples against accepted syntax and relevant source/version constraints. Observe representative execution when the change depends on behavior that inspection cannot establish; use approved live calls only when necessary. Label an example or behavioral claim unexecuted when that is its actual evidence level.

Update source-owned contracts and their current reference together. Reuse an existing owner instead of maintaining a second manual. Current user authorization governs review: consequential contract or behavior changes need a concrete decision; an already authorized accuracy correction does not create another permission round.

Review the assembled guidance for ordinary declarations, generated system sections, custom SYSTEM, and late activation when the affected delivery boundary requires it. Source text alone does not establish which bytes a running session received.

## APPEND boundary

[APPEND_SYSTEM.md](../config/APPEND_SYSTEM.md) owns the shared operating model: intent, authority, judgment, evidence, execution and communication. Its evidence section routes questions to tools; it does not duplicate their parameter manuals. Codeweave's per-field inventory lives in its [maintainer reference](../extensions/codeweave-pi/docs/tool-operating-reference.md).

The repository file is a versioned default, not proof of a host's active prompt. Pi's default discovery selects trusted project APPEND when present, otherwise agent-directory APPEND; it does not concatenate both. Project instructions, skill discovery and custom messages have their own delivery paths.

## Delivery contract

Pi owns ordinary declarations and generated system sections. Tooltap owns discovery, activation contracts and the projection of its historical instructions for the current model epoch.

- Ordinary active tools receive their description and schema in provider declarations. Generated snippets/guidelines follow the selected system-prompt mode.
- Native late tools execute directly through Pi's deferred representation. Their new usage guidance belongs in the activation result, preserving the existing request prefix.
- Gateway late tools execute through `tools`; their target schema remains absent from ordinary declarations and their activation result supplies the contract.
- Tooltap's configured overrides apply to its activation contracts. Delivery of overrides to ordinary startup declarations depends on a supported Pi API; configuration alone is not proof that the running host received them.

The [Tooltap contract](../extensions/tooltap/docs/contract.md) owns these invariants. Its [verification contract](../extensions/tooltap/docs/real-world-verification.md) owns runtime evidence and limitations. A provider-hook snapshot is one observation stage; actual transport capture is needed to rule out later rewriting. The old D9 fusion proposal is historical and is not a current delivery mechanism.

## Length budget

Keep the information needed for correct selection, construction, interpretation, and recovery. Remove repeated explanations and implementation detail that do not change an action. No fixed word cap or mandatory example count applies.

Compare assembled request size when recurring guidance materially expands. Check prefix stability when delivery or activation changes; do not require a provider cache-hit experiment for every prose correction. A shorter prompt is not an improvement if it hides a consequential condition.


## V5 delivery: Empirical Anti-Scarcity, Executed Output Cards & `prepareLoadout`

### Empirical Anti-Scarcity & Executed Output Cards (`01a21429` proof)

Prompt-scarcity heuristics fail when they strip concrete return shapes and multi-tool idioms out of provider declarations. In the V5 `01a21429` ablation benchmark, shrinking tool schemas to ~100-token stubs caused `0` structured harness calls and `+74%` higher session cost (`$0.50` vs `$0.29`) because the model burned extra turns guessing shapes, retrying malformed calls, and falling back to raw shell commands. By contrast, investing cached Turn-1 tokens (`$0.15/M` at a 95% prompt-prefix cache hit rate) in **Pre-Compiled Executed Output Cards + Multi-Tool Playbooks** produced `57` structured inner calls and `-42%` lower total session cost.

Design rule: spend static, cache-amortized Turn-1 tokens on exact executed return shapes, argument idioms, and decision boundaries rather than minimalist stubs that push discovery cost into uncached multi-turn retries.

### `prepareLoadout` Single-Authority Delivery

V5 replaces the historical D9 description-fusion gap with a single-authority `prepareLoadout` composition chain across `tooltap` and `shell`:

- **`tooltap` (`extensions/tooltap/extensions/index.ts`):** Registers its active `tool.yaml` description override resolver on `Symbol.for("pi.agent.tooltap.effectiveDescription.v1")`. During `prepareLoadout(loadout)`, it enforces policy ordering, hides non-visible declarations via `hiddenDeclarations` so gateway-late enablement keeps mid-epoch `tools[]` byte-identical, and skips re-attaching `Codemode:` suffixes whenever native `codemode` (`NATIVE_CODEMODE_PARAMETERS_KEY`) owns them.
- **`shell` (`extensions/shell/codemode-adapter.ts`):** Wraps native `codemode.prepareLoadout(loadout)`, reads `globalThis[Symbol.for("pi.agent.tooltap.effectiveDescription.v1")]`, re-applies each non-codemode tool's `tool.yaml` override while preserving its `\n\nCodemode: ` return-shape card verbatim, and formats `codemode`'s own description with the Pre-Compiled Executed Output Cards via `formatCodemodeDescription(...)`.
- **Invariants preserved:** No duplicated `Codemode:` suffixes, active `tool.yaml` overrides survive native `codemode` loadout composition, and gateway-late tools never mutate the mid-epoch declared `tools[]` prefix.
## Tests that protect this contract

- codeweave-pi: each tool registers at most one non-empty promptGuidelines
  string; a tool may approve with none. No test demands a skeleton, a
  minimum length, or a bridge line — wording is enforced by review, not
  by a robot check.
- The old APPEND-coverage test that demanded every parameter appear
  inside APPEND is deleted — its premise is the rule this doc repeals.
- The schema↔reference drift guard stays.
- Tooltap: capture an actual baseline request, activation continuation, target execution and following user turn. Require guidance to remain available in the activation result, ordinary declarations to preserve the epoch contract, and earlier instructions/input to remain intact. Registry getters and fixed-system serializer fixtures prove narrower boundaries.
- Cover both normal generated instructions and custom SYSTEM behavior when changing prompt delivery. Preserve unrelated instruction changes; do not obtain stable hashes by freezing the whole prompt.

## Review sequence

Historical sequence and approval receipt; no longer a tool-registration list.

The copy-paste trio first (explore.code, trace, diff), then the hard
tools (edit, explore.map, docs_search) before the easy ones — hard
reviews correct the template early, when few specimens exist to
re-check. Each tool lands only after user review of its complete
draft. Complete: all twelve manuals drafted and approved; see
Specimens and status.

## Specimens and status

- First implementation of this pattern anywhere: the web extension
  (ADR-0005).
- First codeweave-pi specimen: grep — code-verified, run, and approved.
- Completed and approved under the four rules: explore.code, trace,
  diff, docs_search, edit, grep, read, find, ls, write (codeweave-pi) and
  bash, jobs (shell).
- Landed 2026-08-20: all twelve registrations updated (descriptions,
  parameters, promptGuidelines — one string per tool; find/ls/write
  approve with none), APPEND restructured to cross-tool doctrine plus
  the claim-class owner map, tests flipped/deleted per Q5, reference
  and ledger updated. See
  `design-sessions/2026-08-20-tool-guidance-move.md`.
- The August rollout left a D9 fusion proof pending. That historical proposal is superseded by the delivery paths above; it is not a requirement to add a fusion mechanism.

## Design-session records

Record consequential design decisions in the affected package's existing decision owner when the rationale is needed for continuation. Preserve alternatives, governing choices, and evidence limits without transcribing the conversation. Routine accuracy edits do not require another design-session document. The August rollout records above remain historical evidence.
