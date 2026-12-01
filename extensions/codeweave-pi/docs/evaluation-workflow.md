---
title: "codeweave-pi testing and release validation workflow"
description: "Contract checks, multi-repo comprehension density, prompt-ablated voluntary adoption, 3-arm Oracle Ceiling experiments, and release validation routing."
tags: [jeito-codeweave-pi, testing, validation, release-gate, tool-functionality]
created: 2026-07-25
status: active
owns: "Practical tool-functionality checks and change-surface release validation routing"
audience: contributor
code: [scripts/validate-release.mjs]
related: [docs/evidence.md, docs/harness-doctrine.md, docs/setup.md, docs/decisions/v5-polyglot-graph-and-codemode-bridge.md]
updated: "2026-11-29"
---

# Agent evaluation workflow

Test the claim that changed, not a model's compliance with a preferred tool route. Use scripted contract checks for exact inputs, safety boundaries, and regression behavior; use natural-use checks when the claim is that a loaded tool answers a realistic user intent. Neither substitutes for the other. Source/test ownership is mapped in `docs/evidence.md:current-evidence-map#1`; current public forms live in the registered descriptions in `src/tools/*.ts`, not in an old evaluation script or retired CRG receipt.

Evaluation spans two complementary layers — neither substitutes for the other:
1. **Repeatable public-boundary contract checks** (exact inputs, safety boundaries, source authority, refusal stages), and
2. **Cognitive & architectural quality evaluation** ([`../../../docs/harness-evolution-protocol.md`](../../../docs/harness-evolution-protocol.md): multi-repo comprehension signal density, prompt-ablated voluntary adoption, counterfactual/Socratic causal audits, and blinded downstream architectural craft — never raw seconds, token counts, or turn counts).

## Required baseline

No model or thinking level is required for deterministic contract tests. For model-driven comprehension or craft evaluations, use only authorized models/providers at realistic production thinking levels (`high`), verify actual model identity, and report unavailability rather than silently substituting another route.

## Operational literacy, voluntary appeal, and the 3-Arm Oracle Ceiling gate

Evaluating how smart models discover, trust, adopt, and reason from `codeweave-pi`'s outputs is a first-class requirement (`../../../docs/harness-evolution-protocol.md`):
- **Prompt-ablated voluntary trust:** Test capabilities both with standard guidance and with tool-preference steering stripped (`ablation arm`) while keeping `bash`/`rg`/raw `read` unrestricted (`0` `deny` hooks). Track organic selection, mid-session retention, citation rate (share of returned symbols/sections cited or edited), and contributor dogfooding (`.pi/experiments/dogfood-friction-log.md`).
- **3-Arm Oracle Ceiling before killing v0.1 ideas:** Compare `Baseline`, `Prototype v0.1`, and `Oracle Ceiling` (v0.1 mechanical/index rough edges removed on the probe set) across lexicographic outcomes: (1) host-native architectural fit & dual-path production correctness, (2) post-task causal counterfactual accuracy + 2-turn Socratic builder audit, (3) held-out multi-repo causal signal ratio ($\text{SNR}_{\text{tok}}$) & anti-thrash, and (4) voluntary trust — with cost/latency strictly as an outer sanity envelope. If `Oracle Ceiling` wins while `v0.1` stumbles, protect the idea and fix the attributed rough edges; retire an idea only when `Oracle Ceiling` fails to improve Lens 1–3.
## Scripted contract checks: assert the public boundary

Choose the smallest focused test from the owning tool or backend, then add loaded Pi/direct-backend evidence only when the affected interface requires it. Distinguish a fixture or SDK call with inference stubbed from an actual model-driven tool call; neither proves the other. A direct backend probe checks integration parity; a loaded call checks registration, parameter handling, rendering, and actual returned behavior. Compare full structured results and model-facing output where both matter, including status, native evidence, provenance, scope, omissions, paging, and errors. A healthy invocation alone does not prove its answer is correct. See `docs/evidence.md:current-evidence-map/verification-hierarchy#2` for the proof boundary.

A direct registered `execute()` result is not Pi's emitted tool-result message. Inspect its content and `details.envelope.status`; do not manufacture `isError:false` when that field is absent. When verifying the provider-visible error flag, drive Pi's actual result-event path and inspect the recorded message. A scripted SDK stream can prove that boundary without model inference. `index.ts::jeitoCodeweavePiExtension` maps owned error envelopes through the existing `tool_result` hook while leaving warnings and partial evidence distinct.

Test accepted and rejected forms against a caller-visible specification, not an assertion copied from the implementation. Recover malformed parameters only when one safe interpretation is clear; otherwise refuse and name the exact relevant correction. Never silently change explicit scope, matching mode, or privacy controls. Distinguish refusal stages in the result and execution record: malformed-parameter validation must run no backend, mutation, download, or other side effect; a source-dependent refusal may already have inspected current bytes or structure read-only, so report that inspection and whether any requested item was returned rather than saying “nothing ran.” Ambiguous identities requiring qualification are not silently resolved. Retest a failure at its owning layer before editing guidance to hide it. `src/core/tool-call-contract.ts` and public `src/tools/*.ts` registrations own normalization; `docs/harness-doctrine.md:navigation-harness-doctrine/trust-and-diagnostics-model#2` owns interpretation.

## Natural-use checks: observe a task, not a tool script

Use one realistic intent stated as a user would state it, with no tool name, required call order, or planted parameter recipe. Specify the expected *answer boundary* independently: what source or artifact could establish it, what an unsafe overclaim would be, and what would falsify success. Keep the project, task and environment stable for comparison; do not force a particular `grep`, `docs_search` or other tool sequence. Explore and Trace are retired from registration; expecting them is a stale oracle, not evidence of agent failure.

Registered prepared tools are directly callable without a speculative health preflight. Lexical or otherwise reduced active modes still return usable evidence; inspect request-specific diagnostics to bound that result, not to demote later calls with different inputs.

For each bounded attempt, retain the exact prompt and session/tool record, resolved root and scope, model/provider identity and thinking level, installed and loaded artifact/build identities, and any isolation from normal runtime. A candidate path or source checkout does not establish installed or loaded identity; verify it from the running process/artifact. Inspect actual model-driven calls separately from SDK calls with stubbed inference, normalized parameters, complete structured and rendered results (not a tail), source/backend comparison where material, exclusions/truncation/omissions, interpretation and final claim, execution errors, and repeatability under comparable conditions. Inspect each batch item and its returned text/status: transport `isError:false` can still wrap unavailable, error, or partial results. Poor or inefficient use may expose a description/guidance defect: compare the registered text and actual result before blaming the model. Record inconclusive capture, stale registration, absent backend, or model failure as a limit. Redact secrets; never inspect or configure API keys. A single success is a bounded observation, not general agent reliability.


Natural-use and multi-checkpoint evaluations diagnose real comprehension density, voluntary appeal, and architectural reuse; scripted contracts remain the fast deterministic regression owner. Preserve durable findings in `docs/evidence.md`, `.pi/experiments/`, or the current behavior owner, not raw transcript dumps in `docs/`.

## Multi-checkpoint & provenance-locked architectural evaluation

For substantive retrieval, connected-graph, or workflow changes on realistic polyglot repositories:

1. **Multi-repo + 30% held-out generalization:** Evaluate across multiple language ecosystems keeping a strict held-out query/task split untouched during weight or formatting iteration so single-repo heuristics cannot masquerade as progress.
2. **Provenance-locked multi-checkpoint tasks (`CP1 -> CP2 -> CP3`):** Pin target repo SHA, model, and `high` thinking level. Test evolving requirements with dual-path production composition checks (real HTTP/gRPC/auth/storage wiring where shadow test doubles fail) plus living documentation coherence.
3. **Mandatory session retention (`never --no-session`) & Two-Stage Socratic Audit:** Retain full `.jsonl` transcripts (`thinking` + tool calls + outputs) to compute citation rate, thrash rate, and escape-hatch usage, followed by a 2-turn read-only Socratic interrogation of the builder session and order-randomized, identity-blinded cross-family `(a) helped / (b) neutral / (c) hurt` architectural review (publishing all negative `(c)` deltas).
4. **Two-Ledger `CapabilityLedger` (Ceiling vs. Current Gap):** Record each capability's *Oracle Ceiling*, *Current Gap*, and *Attributed Failure Layers* rather than deleting high-upside capabilities over v0.1 friction.
## Release implementation validation tiers
Select only a check whose result could change the claim. The owning scripts and `package.json` define today's commands; inspect their effects before running. The former Graphify Python runtime is retired: no `validate:checkpoint` Graphify provision runs, and `validate:release` no longer provisions a Graphify Python venv (it may still validate QMD models/runtime, build an archive, and exercise package/Git/container installs). An instruction to validate documentation or a local contract does **not** authorize those effects, clean-cache downloads, installation, host changes, or store repair. Obtain the separate authority required by the task and `docs/setup.md:setup-health-repair-and-migration#1` before executing them.

### Change-surface routing matrix

| Changed surface | First relevant proof | Broaden only for the affected boundary |
|---|---|---|
| Local TypeScript/JavaScript contract | Owning `node --test` file; `npm run validate:inner` for shared local contracts | Loaded public registration or real backend when changed |
| QMD provider, indexing, startup, or acquisition | Focused owning tests; `npm run validate:qmd` uses cached model verification | Separately authorized empty-cache acquisition only if URI/downloader/cache/platform changed; affected install if package/postinstall changed |
| Retired Graphify lane or shared lifecycle | Refusal-contract test | Separately authorized `validate:checkpoint` only when a shared QMD/Core runtime boundary actually changed |
| Native pi-nav bytes or platform selection | `npm run pi-nav:check`, then affected host target | Affected container target when platform boundary changed |
| Package/postinstall/registration | Focused build or loaded-tool test | Authorized affected standalone/aggregate install; combined delivery matrix for release candidate |
| Documentation only | Section lookup, exact reference/term audit, `git diff --check` | No runtime/install gate without a separate changed behavior |
| Release candidate | Authorized `npm run validate:release` once | Repeat only after a relevant change invalidates its proof |

`npm run validate:inner` checks local syntax/contracts without provisioning. `node scripts/validate-release.mjs docs` validates the owned `node:sqlite` docs engine, admission, dirty overlay, and refresh contracts. `npm run validate:checkpoint` is the separately authorized cross-backend/runtime check; the former Graphify Python provision (`scripts/navigation-provision.mjs`, `PI_NAV_TEST_PYTHON`) and `scripts/validate-qmd-container.mjs` are retired. `npm run validate:release` is a Darwin ARM64 orchestrator that still owns current prerequisites, cache reuse, archive and process cleanup. Do not multiply checkout, Git, package, Python, and container journeys for one local claim. Reuse validated immutable caches/artifacts; rerun a passed tier only when the relevant input changes. These commands are reference routes, not authorization to run them.

## Report the evidence boundary

Report the expected behavior, exact executed check or natural task, observed result and comparison source, build/model/environment identity where relevant, omissions and errors, repeatability, and what remains untested. Distinguish source contract, focused loaded functionality, affected delivery integration, and release readiness. A prose reconciliation or green fixture alone cannot claim a live model session or an installed release passed. If the attempted path was blocked, report the blocker and next discriminating check rather than substituting a score or declaring success.
