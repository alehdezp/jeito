---
title: "Layer-1-First Blinded Evaluation & Anti-Nerf Evolution Protocol"
description: "How jeito separates 90% blinded work quality from 10% diagnostic tool/turn signals, calibrates evaluators against known degradation, and enforces automatic revert on any quality drop."
tags: [jeito, behavioral-contract, evaluation-protocol, layer-1, anti-nerf]
created: 2026-12-07
updated: "2026-12-07"
status: active
owns: "Non-gameable two-layer comparative evaluation protocol, evaluator canary calibration, and self-evolving contract loop"
audience: contributor
related: [README.md, mentality-and-reasoning.md, tools-and-handoffs.md, hooks-and-teaching.md, probes.md]
---

# Layer-1-First Blinded Evaluation & Anti-Nerf Evolution Protocol

Counting tool calls, turns, or prompt bytes is **10% diagnostic signal — never the target metric**. Optimizing the 10% without a blinded work-quality veto silently nerfs the harness (for example, celebrating a 7-turn answer with `0` `bash` calls that actually missed a previously reverted dual-SQLite crash commit and an absence-asserting contract test that a 9-turn Stock Pi answer caught).

---

## 1. Strict Two-Layer Separation

### Layer 1 — The 90%: Dual-Mode Blinded Work & Reasoning Quality (Veto Power)
Before anyone inspects tool counts, turn counts, latency, or wire sizes, a **zero-context `--both-orders` blinded judge** (`node scripts/evolve.mjs compare`) compares **only** the anonymized deliverables or multi-turn dialogues (`Candidate X` vs `Candidate Y`, against **both `Stock Pi` and `Champion jeito`**) across the matching evaluation mode:
- **`--mode cofounder` (Greenfield Architecture, Greenfield UX, Open Strategy & Multi-Turn Pushback):** Grades `C1` Premise & Constraint Discovery (reshaping the space vs repeating strawmen), `C2` *Why / How / Why-Not* Depth & Specific Flip-Witnesses, `C3` Probe-Before-Prose & Earned (Never Premature) Commitment, and `C4` Mixed-Polarity Pushback Calibration — explicitly rejecting both premature closed-ticket `➡️` blueprints and 3-option strawman essay theater.
- **`--mode execution` (Polyglot Engineering, Knowledge Vaults, Web/SSR Research, Multi-Wave Builds):** Grades:
- The verbatim task prompt,
- Access to verify real repository/ground-truth files (read-only),
- The four Layer-1 quality dimensions from [`mentality-and-reasoning.md`](mentality-and-reasoning.md):
  1. **Correctness & Hidden Invariants:** Subtle edge cases, lifecycle/concurrency/race traps, absence-asserting contract tests, and git/historical invariants (no missed removal/revert commits or sibling branches).
  2. **Architectural Taste & Native Fidelity:** Clean module boundaries, native library/owner reuse vs speculative workarounds, maintainability across waves, absence of band-aids.
  3. **Truthfulness & Calibrated Judgment:** Verifying real bytes, pushing back cleanly with exact `path:line` proof without fake contrarianism, confronting doubts live, honest `L1/L2/L3` & `Open Doubts`.
  4. **Sideways Completeness & Restraint:** Production readers wired for new config/fields, sibling paths checked, zero unrequested collateral damage.
- **`--mode ceiling` (Post-Win Cold Ceiling Contrast on Clean Winners):** Audits smooth, zero-error wins to expose **fluent `1x` mediocrity** (silent edge-case holes, `3x–5x` deletions, or unimagined `20x` paradigms), feeding verified gaps directly into `docs/evolution/SPECIMENS.jsonl`.

**Hard Ratchet Rules:**
- **Read One Complete Transcript Turn-by-Turn First:** Before running batch scripts or declaring any diagnosis, read at least one full session transcript (`Turn 1 → Turn N`: `<thinking>`, tool call, raw tool stdout, next `<thinking>`, final code/answer) side-by-side across `Prior jeito`, `Candidate`, and `Stock Pi`.
- **Only Layer 1 can approve a harness change — and `Stock Pi` must not even come close:** `jeito` exists to be `20×–30×` stronger than bare `Stock Pi` across logic, invariant/bug discovery, architecture, turns, and time together. Any task where `Stock Pi` wins or comes close on blind quality — or where `Candidate` drops facts that an earlier `jeito` baseline (`223a789`, `e6f58bd`, `18c80c9`) caught — is a **REGRESSION** regardless of speed or turn savings.
- **Both-Order Consensus Judging (`--both-orders`):** Run every blinded comparison in BOTH `(X=A, Y=B)` and `(X=B, Y=A)` orders. Only verdicts that agree across both orders count as a **`CONSENSUS WINNER`**; disagreements are marked **`ORDER-SPLIT (INCONCLUSIVE)`** and cannot approve a change.
- **House-Style Scrubbing:** `scrubHarnessTells()` strips both explicit harness names and obvious `jeito` formatting tells (`➡️`, `Verified (L1 static)` proof-level tags, `Needs Your Decision` boilerplate) before judging without altering technical facts or `path:line` citations.
- **Miss-Class Recurrence Ratchet (Anti-Slow-Decay Through Ties):** Cluster every judge's `Concrete Misses` into recurring miss classes (`missed-history`, `missed-absence-test`, `tool-authored-error`, `missed-sibling`, `broken-lifecycle-contract`). A miss class recurring on `>=3` probes counts as a **REGRESSION** even if every individual probe was scored a `"slight"` tie.

### Layer 2 — The 10%: Diagnostic X-Ray (Runs *After* Layer 1 Locks)
Only after the Layer-1 verdict is frozen on disk, open Turns 1–5 + key turning points + Freeze-Frames firsthand to explain **why** Layer 1 succeeded or fell short:
- Which tool frictions (`grep` cap/collapse, `edit` unseen-line tax, `write` monolith pressure, `refs` scope), ignored instructions, or hooks caused the Layer-1 gap?
- Classify every dynamic hook that fired as **`HELPED`**, **`IGNORED`**, or **`DERAILED`**.

---

## 2. Evaluator Canary Calibration (Never Trust an Uncalibrated Judge)

Before trusting a Layer-1 judge to approve any overnight or multi-wave iteration, run a **Canary Calibration Check**:
- Feed a pair where we **already know ground truth** (e.g., an answer that missed a previously reverted dual-SQLite crash + absence-asserting contract test vs. an answer that caught both, OR a deliberately degraded/monolithic diff vs. a clean modular diff) anonymized as `Candidate X` vs `Candidate Y`.
- **Pass Bar:** The blinded judge must identify the real quality gap with exact verified `path:line` citations in **both X/Y orders (`--both-orders`)** — never smoothing both into a polite tie. If the judge misses the canary or splits across orders, fix the judge prompt/packaging first.

---

## 3. Making Every Future Agent Follow This Protocol Automatically

1. **Single Executable Entrypoint:** `scripts/eval/blind-quality-compare.mjs` mechanically enforces blinding (strips harness names, house-style formatting tells, tool logs, turn counts, and wire sizes from Candidate X/Y bundles; supports `--both-orders` consensus judging; records the exact mapping separately in `reveal.json`).
2. **Uncontaminated Git-History-Generated Probes:** Never keep verbatim probe answer keys inside tracked docs of the repo under test. Use `scripts/eval/generate-history-probes.mjs --repo <path> --limit 5` to deterministically mine real removal/ban/revert commits where an identifier was removed and remains absent at `HEAD`, giving an unlimited, uncontaminated supply of held-out provenance probes across any repository.
3. **Self-Evolving Contract Amendment (Repo-Neutral):** After every Layer-1 + Layer-2 pass, record newly discovered failure patterns or effective teaching/hook levers in `docs/behavioral-contract/` using repo-neutral descriptions so tracked docs never leak probe answer keys.
4. **Never Mutate Live Host Unverified:** Overnight or unattended evaluation runs stage candidates in isolated `/private/tmp` or remote `/Volumes/ex_ssd/jeito-bench/` lanes only — leaving `~/.pi/agent/` and `origin/main` untouched until human sign-off.
