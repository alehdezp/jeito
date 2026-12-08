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

Well-intentioned evolution sessions repeatedly degrade a harness whenever they optimize proxy metrics, hotfix single-run variance, bundle prompt and code edits together, or allow the builder's own context to contaminate evaluation rubrics and fixtures. Prose rules alone do not prevent those regressions; **mechanical incentives, write-separated evaluation, and executable workflow** do. Every contributor and subagent evolving `jeito` operates through **`node scripts/evolve.mjs`**.

---

## 0. The Asymmetric Elephant-Goldfish Membrane (Invention vs. Evaluation)

Self-evolving systems fail in two opposite ways:
- **Conservative Zero-Context Veto (Why Spec-Committee Pipelines Fail):** Giving zero-context reviewers design or YAGNI veto power drags bold `20x–40x` inventions back down to safe `1x` orthodoxy, because a zero-context reviewer lacks the longitudinal *why*.
- **Builder Self-Grading Contamination (Why Single-Context Evolution Fails):** Letting the deep-context builder ("Elephant") author the harness change, the test fixture, and the judge rubric causes unconscious self-grading — teaching house phrases in `config/SYSTEM.md` and grading those exact phrases in `scripts/eval/blind-quality-compare.mjs`, or writing synthetic strawman fixtures tailored to the new code.

`jeito` resolves both via a strict **one-way membrane**:
1. **Longitudinal Elephants Own Invention (Zero Evaluation Write Access):** The lead agent + 2 persistent zero-code `antigravity/gemini-4-neon` council specialists hold longitudinal vision and deep *why* across rounds. They invent mechanisms freely without conservative YAGNI vetoes, **and are mechanically barred (`evolve.mjs gate`) from editing `scripts/eval/blind-quality-compare.mjs` in the same cycle as `config/` or `extensions/`**.
2. **Vocabulary-Neutral, Endogenous Goldfish Test Reality (Zero Design Veto):**
   - Blind judge prompts in `scripts/eval/blind-quality-compare.mjs` contain **zero `jeito` house terminology** (enforced mechanically by `HOUSE_JARGON_BANNED_IN_JUDGE` in `evolve.mjs gate`), scoring strictly on real founder and engineering utility.
   - All comparison arms (**`Stock Pi`** = bare `pi --no-extensions --no-skills`; **`Champion jeito`** = current best promoted commit in `docs/evolution/LINEAGE.jsonl`; **`Candidate`** = current isolated worktree branch) execute **endogenously from Turn 1** under identical model/timeout settings — never fed hand-written intermediate summaries or rigged strawman state.
   - Before promoting a branch, run `node scripts/evolve.mjs goldfish-check --base <champion-sha>` to spawn a pitch-stripped zero-context examiner that checks strictly for vocabulary leakage, de-anonymization tells, rigged fixtures, and cold-reader comprehension gaps.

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
9. **Token/Turn-Count Golf Over Quality & Performative Tool Choreography (Toy-Task Ceiling Compression):**
   Optimizing for lower input/output tokens, fewer turns, or higher "tool adoption %" actively degrades quality — and testing only 15-line toy tasks caps measurable separation at `~1.3x` (or rewards a `45% > 25%` mediocre pairwise win). Having *more* input, `<thinking>`, or output tokens is completely healthy whenever it raises **quality, intelligence, and precision**; lower redundant waste must emerge ONLY as a natural byproduct of precision tools answering `<thinking>` cleanly without retries or throwaway glue scripts, never as a target metric.
   - *Lock:* **Quality-Over-Tokens Symbiosis, Absolute Reality Invariants (`MEDIOCRE_WIN` Guard) & Checkpoint Backtracking:** Never use token/turn/tool counts as promotion gates or tie-breakers (`diff-runs` marks counts strictly `QUALITY_FIRST_DIAGNOSTIC_ONLY`). Evaluate high-ceiling undertakings with `--invariants-cmd "<diff-blind checks>"` on `evolve.mjs compare` so beating `Stock Pi` `2-0` while failing real domain invariants fails closed as `MEDIOCRE_WIN_INVARIANTS_FAILED`, and use `evolve.mjs backtrack <session.jsonl> --before-turn <Tk> --out <fork.jsonl>` to isolate the exact commitment turn `Tk` inside long multi-turn runs.
10. **Concave-Risk Conservatism & Prose-Only Ceiling Complacency:**
   Merging unproved wild bets directly onto `main` caused regressions, which in turn trained future sessions into timid `1.2x` polish; meanwhile, prose-only post-win critiques are easy to admire without fixing, and growing `SYSTEM.md` with prose lessons taxes attention $O(N)$.
   - *Lock:* **The Convex-Risk Engine (`ROUGH_DIAMOND` Quarantine + `break-winner` Executable Winner-Humiliation + `0`-Token Executable Species Memory):** Take bold paradigm swings off-`main`. When a bold bet cracks new invariant classes while losing overall to v0.1 mechanical friction (`CALL1_STUMBLE`), stamp `ROUGH_DIAMOND` (`polishSprint: 1..2`, off-`main`) instead of killing it prematurely — while enforcing the Immutable Champion Ratchet before `main` promotion. Run `evolve.mjs break-winner` on `2-0` winners to synthesize live red-exit repro scripts (`SHADOW_IMPORT_OK` assertion-only gate), and compile solved failure classes into `0`-prompt-token Shadow Executable Lenses (zero regex-on-prose) rather than inflating `SYSTEM.md`.

---

## 2. The Unified Executable Workbench (`node scripts/evolve.mjs`)

Do not add standalone ad-hoc scripts under `scripts/eval/`. Run all evolution work in an isolated Git worktree (`git worktree add ../jeito-evolve -b feat/<name>`) so the primary checkout stays clean:

```bash
# 0. Prepare (or clean before commit) gitignored .runtime / node_modules links in an evolution worktree
node scripts/evolve.mjs worktree prep
node scripts/evolve.mjs worktree clean

# 1. Read a complete T1..TN cognitive trace (0 middle turns skipped, full <thinking> + toolResults + spotlight pins)
node scripts/evolve.mjs inspect /path/to/session.jsonl
# Mandatory post-run 2-Turn Silence-Safe Driver Reflection (even on 2-0 winners!):
# Clones the session, rewards NOTHING_WORTH_CHANGING over filler, never pokes silence, and runs Turn-2 skeptical cross-exam on any 20x proposal:
node scripts/evolve.mjs reflect --session /path/to/session.jsonl --agent-dir /path/to/agent-dir --cwd /path/to/ws

# 2. Log specimens (docs/evolution/SPECIMENS.jsonl) & check cross-domain n>=2 clusters
#    Schema: { kind: "lived_friction"|"driver_lead"|"ceiling_mediocrity"|"0.1x_deterministic_bug", organ, clusterKey, domain, task, evidence, summary }
node scripts/evolve.mjs specimen add --kind lived_friction --organ refs --cluster monolith-callers --domain code --task my-run --summary "..."
node scripts/evolve.mjs specimen cluster

# 3. Deterministic Organ-Truthfulness & Continuity Audit + 3-Way Ancestral Trajectory Diff
node scripts/evolve.mjs audit-organs /path/to/session.jsonl --cwd /path/to/repo
node scripts/evolve.mjs diff-runs --stock /path/to/stock.jsonl --champion /path/to/champ.jsonl --candidate /path/to/cand.jsonl --cwd /path/to/repo

# 4. Pre-eval integrity gate (0.1x fence, write-separation, prompt->judge jargon firewall, laundering & unseen-holdout check)
node scripts/evolve.mjs gate --base HEAD --tier vertical --hypothesis-id EXP-001 --holdout-task unseen-task-id

# 5. Pre-register trial before execution (docs/evolution/ATTEMPTS.jsonl — prevents silent re-roll p-hacking)
node scripts/evolve.mjs preregister --hypothesis-id EXP-001 --tasks taskA,taskB --negative-controls small-fix-control

# 6. Run endogenous T0 trials (Stock Pi = `pi --no-extensions --no-skills`; Candidate = isolated agent dir with worktree package)
node scripts/evolve.mjs windtunnel --entry t0 --arm both --probes P1-ts,P6-pushback --repo /path/to/jeito-evolve --out /private/tmp/trial-out

# 7. Mandatory --both-orders Vocabulary-Neutral Blind Comparison (1-1 ORDER-SPLIT = PARITY_WITHIN_NOISE; 2-0 required)
node scripts/evolve.mjs compare --mode cofounder --cwd /path/to/repo \
  --arm-a-label stock --arm-a-session /path/to/stock.jsonl \
  --arm-b-label candidate --arm-b-session /path/to/cand.jsonl \
  --out /private/tmp/evolve-cofounder-ab

node scripts/evolve.mjs compare --mode continuity --cwd /path/to/repo \
  --arm-a-label stock --arm-a-session /path/to/stock.jsonl \
  --arm-b-label candidate --arm-b-session /path/to/cand.jsonl \
  --out /private/tmp/evolve-continuity-ab

# Reality-anchored Post-Win Ceiling Audit on a 2-0 winner (mines uncaught bugs, deletions & stronger designs -> SPECIMENS.jsonl)
node scripts/evolve.mjs compare --mode ceiling --cwd /path/to/repo \
  --arm-a-label candidate --arm-a-session /path/to/cand.jsonl --arm-a-workspace /path/to/ws-cand \
  --out /private/tmp/evolve-ceiling

# 8. Pitch-stripped Zero-Context Goldfish Cold Check + Lineage Verification (docs/evolution/LINEAGE.jsonl)
#    Lineage schema: { id, baseCommit, candidateRef, branchOrRef?, tier, hypothesis, disposition: "PROMOTED"|"STEPPING_STONE_BRANCH"|"KILLED_VERIFIED"|"BASELINE_RECORD", anchors: { vsStockPi, vsChampionJeito }, fourCell, lensesTriggered?, frameworkUpgrade? }
node scripts/evolve.mjs goldfish-check --base <champion-sha>
node scripts/evolve.mjs lineage verify
node scripts/evolve.mjs lineage meta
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
