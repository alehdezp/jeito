---
name: cmux-harness-evaluation
description: Evaluate jeito-codeweave-pi or another AI/tool harness through fresh cmux/Pi sessions. Use for live tool-choice, output-interpretation, authority, lifecycle, and UX claims after source and focused-test evidence exists.
disable-model-invocation: true
updated: "2026-11-28"
---

# V5 Harness Evaluation (Frontier Multi-Checkpoint & Live Session Checks)

Use this skill for behavioral evidence, not scorecards. Automated suites and unit tests support a claim; a fresh visible agent session closes claims about tool choice, output interpretation, or UX.

## Baseline

- Use a normal session-enabled Pi launch matching the real production model and thinking profile (do not force `low thinking`).
- **Mandatory session retention:** Never use `--no-session`. Retain every JSONL session transcript for deterministic byte-level post-run autopsy.
- Never inspect, configure, or request API keys.
- If that route cannot answer a tiny prompt, capture the runtime blocker and stop. Do not substitute a provider/model.

## V5 Frontier multi-checkpoint & provenance-locked workflow

1. **Provenance-locked multi-checkpoint setup:** Pin repository commit SHA, workspace root, model/provider, thinking profile, and loaded extension build identity across multi-checkpoint evolutions (CP1 → CP2 → CP3).
2. **Two-Stage Anti-Sycophancy Self-Autopsy:**
   - *Stage 1 (blind extraction):* Audit the retained session JSONL for exact turn sinks, tool abandonments, clipped edits, false-positive callers, and wasted compiler runs.
   - *Stage 2 (byte verification):* Verify every hypothesized harness flaw against live source bytes before designing a fix.
3. **`CapabilityLedger` & DRA Necessity:** Record measured wins, false positives, and abandonment rates per capability. Apply DRA Necessity (keep or add only capabilities that measurably reduce real defects/turns; delete noisy ceremonies like `exploration_paralysis` or silent query rerouting).
## Evaluate one realistic task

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
- Core, Graphify, QMD, or bundled pi-nav integration/health;
- source authority or edit engine;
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
