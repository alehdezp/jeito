---
name: cmux-harness-evaluation
description: "Evaluate jeito-codeweave-pi and harness organs through live retained Pi sessions and scripts/evolve.mjs multi-lens audits (replacing legacy Graphify/DRA scorecards)."
disable-model-invocation: true
updated: "2026-12-09"
---

# Live Session & Multi-Lens Harness Evaluation

Use this skill for behavioral evidence, not vanity token/turn scorecards. Unit tests prove local contracts; a fresh retained Pi session + `node scripts/evolve.mjs` (`inspect`, `audit-organs`, `diff-runs`, `compare`, `genesis-audit`, `chaos-audit`, `reflect`) closes claims about tool choice, output truthfulness, whole-system shape, and UX.

## Baseline

- Use a normal session-enabled Pi launch with the current session model and thinking profile (do not force `low thinking` shortcuts that distort real reasoning behavior).
- **Mandatory session retention:** Never use `--no-session`. Retain every JSONL session transcript for full turn-by-turn (`Turn 1 -> Turn N`) inspection via `node scripts/evolve.mjs inspect <session.jsonl>`.
- Never inspect, print, or expose API keys or `.env*` secrets.
- Compare against **both** bare `Stock Pi` and the current `Champion jeito` commit under `--both-orders` blind judging (`scripts/eval/blind-quality-compare.mjs` across `execution`, `cofounder`, `genesis`, `continuity`, and `ceiling` modes) — never promote on unverified metric counters or single-order runs.

1. State the user task, clue, and uncertainty that could change the answer.
2. Start one fresh cmux/Pi session and record workspace/surface, repository root, prompt, model/thinking, extension revision, and expected evidence tier.
3. Observe the first tool, exact rendered parameters/normalization, native rows/diagnostics, and agent interpretation.
4. Judge whether the tool actually matched the uncertainty—not whether it appeared in a transcript.
5. Retest only the concrete failure after its smallest corrective change.

## Required observations

### Navigation

- Does the agent earn a boundary when related docs/tests/config/flows could matter?
- Does it use evidence capabilities rather than fixed tool chains?
- Does it inspect `Search:`/`Pattern:`, qualified target, graph starts, diff source, diagnostics, and omissions?
- Does it preserve native ranks, relationships, provenance, and health limitations in its answer?
- Does it stop when another observation cannot change the claim?

### Source authority and mutation

- Does the agent distinguish complete hash-certified live rows from locators?
- When authority is sufficient and the boundary is earned, does it avoid redundant read/search/diff confirmation?
- Does it use an eight-hex hash and natural operations?
- Does unseen/stale recovery fail or recover conservatively?
- Does it use the edit result’s fresh hash, operation ledger and applicable old-row shift rules for continuation?

### Lifecycle and performance

- Does startup remain responsive without duplicate/full-stack pre-prompt work?
- Are worker/prepare processes background-prioritized and cleaned at shutdown?
- Does a docs query avoid visible UI/event-loop blocking?
- Does the agent interpret pending refresh as pending rather than absence?

## Execution & capture discipline

- Keep the execution shell/pane alive after Pi exits so fast failures remain observable.
- Capture full session JSONL plus complete scrollback; a tail can omit the actual answer or early tool abandonment.
- Run one isolated scenario per workspace/worktree.
- For long probes, use `bash({background:true})` and `jobs({id,wait,delta,filter})` rather than sleeping blindly.
- Record and clean up only project-owned panes, worktrees, and process groups.
## Failure classification

Classify the first real blocker before proposing a fix:

- agent boundary/evidence misuse;
- schema or parameter wording;
- renderer/native-output loss;
- stale mounted extension;
- Core, QMD, or bundled `pi-nav` native integration/health (legacy Graphify is retired);
- lifecycle/process/performance;
- backend/provider limitation;
- cmux/runtime capture limitation.

Use `navigation-debug` for foreign-repository diagnosis. A backend defect is not an APPEND workaround; a one-repo observation is not a global contract.

## Regression card

```text
title:
user task / expected evidence tier:
repository and resolved root:
prompt and session baseline:
tools and rendered parameters:
native output / diagnostics / authority state:
agent interpretation and outcome:
classification:
smallest correct owner and fix:
focused regression:
live retest result:
limitations and redactions:
```

## Completion

Do not report a broad UX/release claim from an automated capture alone. Preserve evidence under `.tmp/manual-cmux/`; merge only durable behavior into `docs/evidence.md`, `docs/evaluation-workflow.md`, the owning skill, schema, or implementation.
