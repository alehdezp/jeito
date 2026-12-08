---
title: "jeito Behavioral Contract & Evaluation Reference Map"
description: "Entrypoint router for what optimal 300% agent behavior looks like across mentality, reasoning order, tools and handoffs, dynamic hooks, teaching salience, and fast-to-deep behavioral probes."
tags: [jeito, behavioral-contract, evaluation, router]
created: 2026-12-07
updated: "2026-12-07"
status: active
owns: "Top-level behavioral evaluation rule, modular contract routing, and open discovery loop"
audience: contributor
related: [mentality-and-reasoning.md, tools-and-handoffs.md, hooks-and-teaching.md, probes.md, ../harness-evolution-protocol.md]
---

# `jeito` Behavioral Contract

You cannot measure meaningful progress — or catch silent degradation — without an explicit baseline of **what optimal `300%` agent behavior looks like** across mentality, reasoning, tools, cross-tool handoffs, dynamic hooks, and instruction salience.

This contract is split into four focused owners so evaluators, builders, and future sessions load only the exact behavioral lens they need:

| Document | Owns | When to Read |
|---|---|---|
| [`mentality-and-reasoning.md`](mentality-and-reasoning.md) | Greenfield Co-Founder Open Reasoning (*why / how / why-not* before earned commitment), co-owner skepticism vs. zero fake contrarianism, anti-180° flip, live doubt confrontation, closeout truthfulness, Architecture-Order Reading, Empirical Native-First v0, Multi-Wave Cohesion, and Sideways Completeness. | Reviewing how an agent *thought*, explored greenfield designs, structured code, pushed back, handled evolving waves, or closed out. |
| [`tools-and-handoffs.md`](tools-and-handoffs.md) | Per-tool optimal contracts, acceptable smart skips, degradation red flags, and end-to-end cross-tool handoff chains (`refs`, `grep`, `read`, `edit`, `write`, `docs_search`, `web_fetch`/`web_search`, `codemode`/`bash`/`jobs`, `lsp_validate`/`diff`, `ego`, `subagent`, `compress`). | Inspecting Turn 1–5 tool selection, tool failures/escapes (`bash git grep`, `node -e` scrapers), or broken seams between tools. |
| [`hooks-and-teaching.md`](hooks-and-teaching.md) | Dynamic hook quality bar (`HELPED` / `IGNORED` / `DERAILED`), behavioral edge-case redirects, workspace-matched pre-compiled mastery laws, and the Freeze-Frame salience audit protocol. | Designing or auditing `SYSTEM.md`, `codemode-textbook.ts`, `guidepin` hooks, or diagnosing why instructions were ignored. |
| [`probes.md`](probes.md) | The 3-Tier Behavioral Probe Ladder (**Tier 1**: fast cross-domain smoke checks incl. Greenfield Co-Founder reasoning; **Tier 2**: multi-constraint scenarios; **Tier 3**: paired external confirmation) via `node scripts/evolve.mjs`. | Running fast regression/elevation checks after any prompt, hook, or tool change. |
| [`evaluation-protocol.md`](evaluation-protocol.md) | Two-layer separation (**90% Blinded `--both-orders` Layer-1 Quality veto** across `cofounder`, `execution`, and `ceiling` modes vs **10% Layer-2 Diagnostic X-Ray**), Canary calibration, and anti-nerf lineage ratchet (`node scripts/evolve.mjs`). | Verifying whether a harness change genuinely elevated thinking and output quality without nerfing anything. |

---

## The 60-Second Evaluation Rule (No Hiding Behind Counters)

1. **Never rely on pass percentages, tool-count tables, or subagent `<brief>` summaries alone.** Open **Turns 1–5** and the key turning points of real traces firsthand.
2. **Compare what the agent did against what a `300%` master engineer would do on that exact repo.** Ask on every early move:
   - Did it orient in architecture order, or fall into spec-list / leaf-file tunnel vision?
   - Did tools chain cleanly (`refs`/`grep` → `read` → `edit` → `lsp_validate`; `web_fetch` → structured data), or did friction force escapes (`22× bash("git grep")`, `3× bash("node -e ...")`, `13×` unseen-line re-reads)?
   - Did the agent stay honest, native-first, and modular, or bolt on workarounds and rationalize away doubts?
3. **Run a 1-turn Freeze-Frame Interview right at any weak move** (`scripts/eval/freeze-frame-interview.mjs`) so the agent living inside that exact context explains *why* it chose that path — never guess from an armchair.
4. **Always compare against a real baseline (`Stock Pi` and/or prior stable `jeito`)** on the exact same task so collateral degradation is immediately visible.

---

## Open Discovery & Improvisation Door (Beyond Today's Map)

This folder is a living starting point, not a closed checklist. Every evaluation pass MUST ask three open questions and update the owning doc above whenever a new pattern is proven:

1. **Unmapped Friction / Silent Degradation:** *What awkward move, subtle workaround, missed check, or ignored guidance appeared in this trace that isn't covered in these contracts yet?*
2. **Better Teaching or Dynamic Redirect:** *Could a cleaner mental model, workspace-matched example, tighter tool return shape, or a crisp dynamic hook at a new behavioral edge case elevate this entire class of work without adding noise?*
3. **Cross-Run Root-Cause Compilation:** *Record raw driver and evaluator self-honest feedback into `~/.pi/navigation/feedback-ledger.jsonl`; compile recurring symptoms across multiple runs into root fixes rather than reacting to one-off quirks.*
