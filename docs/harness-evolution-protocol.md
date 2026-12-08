---
title: "jeito 20x harness evolution system"
description: "Plain-English, anti-gaming evolution system and executable workbench (scripts/evolve.mjs) governing how jeito discovers 20x–30x leaps, avoids two weeks of regression traps, and verifies real work quality across greenfield co-founder reasoning and polyglot execution."
tags: [jeito, harness-evolution, evaluation, cofounder, council, lineage]
created: 2026-11-29
updated: "2026-12-08"
status: active
owns: "Contributor evolution mentality, executable scripts/evolve.mjs loop, dual-mode blind judging (cofounder + execution + ceiling), anti-hotfix/anti-laundering locks, and lineage memory"
audience: contributor
related: [FOUNDER-VISION-AND-MISTAKES-PLAYBOOK.md, behavioral-contract/README.md, evolution/ATLAS.md]
---

# `jeito` 20x Harness Evolution System

`jeito` is one connected cognitive and execution organism — built primarily for **open-ended greenfield projects, greenfield UX, architecture, deep research, browser/company workflows, and polyglot engineering** where the agent acts as a **20x–30x co-founder**, never a ticket-closing assistant.

Over two weeks (`301` founder prompts), well-intentioned evolution sessions repeatedly took **one step forward and three steps back**. Prose rules alone did not stop those regressions; **mechanical incentives and executable workflow** do. Every contributor and subagent evolving `jeito` operates through **`node scripts/evolve.mjs`** under the invariants below.

---

## 1. Seven Two-Week Evolution Mistakes — And Their Mechanical Locks

1. **Feature-Install -> Proxy-Metric -> Victory Claim:**
   Building `+126,000` lines of new tools or hooks and declaring success from workflow-coached prompts, tool-adoption percentages, turn counts, or wire-byte reductions (`0%` cold organic usage on half the additions).
   - *Lock:* **Zero tool-adoption scoring.** Prompts are 100% natural user asks (never coaching tool names). Every change is evaluated on **actual work and reasoning quality** via the 4-Cell Causal Matrix (`USED_QUALITY_UP`, `USED_QUALITY_FLAT_OR_DOWN` [active poison], `UNUSED_QUALITY_UP_OR_STRONG` [healthy restraint], `UNUSED_QUALITY_GAP`).
2. **`n = 1` Failure Panic -> Hotfix, Regex Hook, or Prompt Answer-Stuffing:**
   Treating every single probabilistic miss in one run as an order to add a `guidepin` regex hook, an `edit` nanny block, or semantically laundered benchmark answers inside `config/SYSTEM.md`.
   - *Lock:* `evolve.mjs specimen cluster` holds single behavioral observations in **`PARKED_LOG_ONLY`**. `evolve.mjs gate` hard-fences `--tier 0.1x` strictly to deterministic runtime/byte defects with unit tests (**forbidding any `config/SYSTEM.md`, `APPEND_SYSTEM.md`, `codemode-textbook.ts`, `docs/behavioral-contract/*`, or `extensions/guidepin/*` touch**), scans prompt/hook diffs for benchmark tokens and laundered answer keys, and requires an **unseen holdout task** whenever prompt/manual/hook files change.
3. **Multi-Layer Soup & Blind 180° Pendulum Swings:**
   Chopping `SYSTEM.md` (`67 KB -> 21 KB`), filtering `codemode-textbook.ts`, adding `guidepin` hooks, and altering `read`/`grep`/`refs` in one un-isolated batch — making regressions impossible to attribute and triggering wild 180° reversals next session.
   - *Lock:* `evolve.mjs gate` blocks multi-extension + prompt soup. Always isolate **subtraction of noise** in its own step *before* testing **one cohesive vertical hypothesis** (`1` mechanism across its owning tool + schema/card + `<=5` manual lines), followed by a **post-win subtraction check** removing any non-load-bearing prompt/hook piece before merge.
4. **Cross-Session Amnesia & Dead Stepping Stones on `main`:**
   Forgetting why load-bearing guards exist (e.g. same-PID N-API `SIGBUS`), re-trying already falsified ideas after `compress`, or merging half-baked organs onto `main` as "stepping stones."
   - *Lock:* `docs/evolution/LINEAGE.jsonl` (`evolve.mjs lineage`) records `PROMOTED`, `STEPPING_STONE_BRANCH` (**strictly an off-`main` git branch/SHA — zero unproved code on `main`**), and `KILLED_VERIFIED` with exact causal proof.
5. **Closed-Ticket Benchmark Blindness (Punishing Greenfield Co-Founder Reasoning):**
   Grading every run like a single-turn Jira ticket, training agents (and `SYSTEM.md`) to rush toward one authoritative `"➡️ Recommendation"` instead of reasoning openly through *why, how, and why-not-the-other* across plausible designs before commitment is earned.
   - *Lock:* `evolve.mjs compare` runs **both** `--mode cofounder` (multi-turn greenfield architecture/UX/strategy & mixed-polarity pushback, explicitly penalizing both premature single-solution rushing *and* 3-option strawman essay-padding) and `--mode execution` (technical accuracy, deep-module simplicity, honest open doubts, sideways completeness).
6. **Friction-Only Mining (Blindness to "Fluent `1x` Mediocrity") & Driver-Confession Misuse:**
   Looking only at tool errors misses smooth 3-turn runs that glide into mediocre `1x` textbook designs without conceiving a `20x` approach; conversely, taking revived-driver `--session` confessions as literal prompt/code patch orders leaks task specifics.
   - *Lock:* Run `evolve.mjs compare --mode ceiling` (**Reality-Anchored Post-Win Cold Ceiling Contrast** — strictly disqualifying synthetic toy V8 scripts that re-encode prose assumptions) on clean winning runs to expose real-repo bugs, `3x–5x` deletions, and missed `20x–40x` paradigms as `ceiling_mediocrity` specimens. Stamp all revived-driver `--session` interviews **`[UNVERIFIED DRIVER LEAD — NEVER COPY TASK DETAILS INTO PROMPTS]`**.
7. **Writer-Context Self-Confirmation & Delegation Drift:**
   Even with zero tool friction, an agent whose implementation already sits in context tests happy-path neighbors (`"-5"`) and dodges falsifiers (`"-5d"`) to end the turn green; and delegating primary thinking to cold subagents drags ambitious `20x` goals back to `1x` averages.
   - *Lock:* Keep primary thinking 100% with the lead co-founder mind. Use **persistent single-question `gemini-4-neon` council sparring** (never packing 3 huge questions into one turn, which hits 30K-thinking `MALFORMED_RESPONSE` loops; never calling `subagent_done({})`, which truncates pre-tool analysis) strictly to **attack** hypotheses. Break writer-context self-confirmation via **Pre-Code Boundary Locking** or an **Implementation-Blind Spec Breaker** (generating adversarial inputs from the spec + public signature while hiding implementation bytes).
8. **Token-Driven Jargon Compression & Single-Lens Evaluation Drift:**
   Compressing mid-inquiry into SHA/file-ticket shorthand (or auto-rehydrating stale `goal.md` files chopped after YAML frontmatter with code `#HASH`es on top) strips away founder taste and pulls the post-compress agent into narrow bug-patching; similarly, evaluating a candidate through one binary pass/fail badge misses confounded variables and silent organ lies.
   - *Lock:* **Intent-Driven Compression & 4-Lens Co-Evolution:** Never compress mid-inquiry if sharpness drops. Post-compress rehydration places the **Chronological Verbatim Human-Intent Spine** above any code `#HASH`es. Every evolution cycle runs **4 orthogonal lenses** (`audit-organs` zero-LLM organ-lie & continuity auditor; 3-way `diff-runs` Sight-vs-Closure attribution; `--both-orders` `compare` across `cofounder | continuity | execution | ceiling` where `1-1 ORDER-SPLIT = PARITY_WITHIN_NOISE`; and `lineage meta` tracking how the framework's own lenses evolve).

---

## 2. The Unified Executable Workbench (`node scripts/evolve.mjs`)

Do not add standalone ad-hoc scripts under `scripts/eval/`. All inspection, specimen clustering, integrity gating, fast wind-tunnel replays, blind judging, and lineage tracking run through `scripts/evolve.mjs`:

```bash
# 1. Read a complete T1..TN cognitive trace (0 middle turns skipped, full <thinking> + toolResults + spotlight pins)
node scripts/evolve.mjs inspect /path/to/session.jsonl
# Optional: run a non-leading revived-driver interview on a disposable temp fork:
node scripts/evolve.mjs inspect /path/to/session.jsonl --interview

# 2. Log lived friction, driver leads, 0.1x bugs, or post-win ceiling gaps — and check n>=2 clusters
node scripts/evolve.mjs specimen cluster

# 3. Deterministic Organ-Truthfulness & Continuity Audit + 3-Way Ancestral Trajectory Diff
node scripts/evolve.mjs audit-organs /path/to/session.jsonl --cwd /path/to/repo
node scripts/evolve.mjs diff-runs --stock /path/to/stock.jsonl --champion /path/to/champ.jsonl --candidate /path/to/cand.jsonl --cwd /path/to/repo

# 4. Run the mechanical pre-eval gate (0.1x prompt fence, semantic-laundering scan, unseen-holdout & soup check)
node scripts/evolve.mjs gate --base HEAD --tier vertical --hypothesis-id EXP-001 --holdout-task GF-01

# 4. Fast Wind-Tunnel Replay (<60s): T0 cold-start takeoff OR T_pivot real-noise mid-run inflection
node scripts/evolve.mjs windtunnel --entry pivot --session /path/to/real.jsonl --turn 5 --draws 3 ...

# 5. Mandatory --both-orders Blind Comparison (against BOTH Stock Pi and Champion jeito)
node scripts/evolve.mjs compare --mode cofounder --cwd /path/to/repo \
  --arm-a-label stock --arm-a-session /path/to/stock.jsonl \
  --arm-b-label candidate --arm-b-session /path/to/cand.jsonl \
  --out /private/tmp/evolve-cofounder-ab

node scripts/evolve.mjs compare --mode execution --cwd /path/to/repo \
  --arm-a-label champion --arm-a-session /path/to/champ.jsonl --arm-a-workspace /path/to/ws-champ \
  --arm-b-label candidate --arm-b-session /path/to/cand.jsonl --arm-b-workspace /path/to/ws-cand \
  --out /private/tmp/evolve-exec-ab

# Post-Win Cold Ceiling Contrast on a clean winner (exposes fluent 1x mediocrity -> SPECIMENS.jsonl)
node scripts/evolve.mjs compare --mode ceiling --cwd /path/to/repo \
  --arm-a-label candidate --arm-a-session /path/to/cand.jsonl --arm-a-workspace /path/to/ws-cand \
  --out /private/tmp/evolve-ceiling

# 6. Verify and record durable lineage (0 unproved stepping stones on main)
node scripts/evolve.mjs lineage verify
```

---

## 3. Anti-Option-Hiding & Transparent Communication Contract

Across all non-trivial design, diagnosis, research, and evolution work (both lead agent and subagents):

- **Earn commitment (`➡️`) — never force it early:** On greenfield architecture, UX, product strategy, or unresolved causal diagnoses, reason openly through **why, how, and why-not-the-other** across genuinely viable paths, test cheaply verifiable facts immediately (`probe-before-prose`), and hold commitment open where real product or trade-off forks remain. Commit crisply (`➡️`) once evidence or explicit scope settles the fork.
- **Show discarded rivals (`✕`) with honest tags:** Never silently prune viable alternatives inside `<thinking>`. List non-trivial rejected options with exact reason tags:
  - `[VERIFIED: path:line or probe]` — disproven by concrete bytes or execution,
  - `[ASSUMED: falsifier]` — plausible rival deprioritized under an explicit assumption that could flip,
  - `[CLUNKY-V0.1: function preserved via X]` — rough form rejected while preserving its underlying job more simply.
- **Name open forks & weak spots (`⑂`):** State concrete flip-witnesses (*"If workload X has Y, this design breaks and we should flip to B"*) — never generic clichés (*"adds complexity"*).
- **Top-of-`<brief>` self-honesty & lived harness friction:** Subagent reports `>3 KB` must place `Open Doubts / Fragile Seams` and `Lived Harness Friction` inside the top `<=25`-line `<brief>` so host auto-folding never buries them.

---

## 4. Strict Model-Strength Routing

1. **`antigravity/gemini-4-neon` (`high` thinking):** Default mind for all exploration, transcript reading, co-founder council sparring, UX/manual synthesis, invention, and implementation.
2. **`antigravity/gemini-4-carbon` (`high` thinking):** Strictly for `--both-orders` blind quality judging (`execution`, `cofounder`, `ceiling`) and narrow post-build AST/edge-case `/tmp` break-testing — **never** prompt, manual, or everyday UX authoring.
3. **`antigravity/claude-opus-5-5` (`high` thinking, optional & strictly zero-code / `tools: ""`):** Plain-English whole-system behavioral critique only; strip out risk-averse pushback that dilutes `20x–30x` ambition.
4. **Hard ban:** Never use `argon`, `hydrogen`, `hungerg-free`, `commandcode/*`, or paused/capped `opencode-go/*`.
