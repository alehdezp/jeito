---
title: "jeito harness evolution, council, and evaluation protocol"
description: "Mandatory contributor operating mindset, firsthand dogfooding law, multi-turn council protocol, definition of better agent thinking/work, and the 3-arm Oracle Ceiling experimental lifecycle."
tags: [jeito, harness-evolution, evaluation, council, doctrine, experiments]
created: 2026-11-29
updated: "2026-12-06"
status: active
owns: "Contributor operating mentality, multi-turn council sparring, definition of improvement vs regression, and experimental lifecycle across jeito"
audience: contributor
related: [AGENTS.md, docs/README.md, docs/evolution/ATLAS.md, extensions/codeweave-pi/docs/harness-doctrine.md, extensions/codeweave-pi/docs/evaluation-workflow.md, skills/subagent-mastery/SKILL.md]
---

# jeito harness evolution, council, and evaluation protocol

`jeito` exists to make capable models **think more accurately, understand unfamiliar systems faster without guessing, and produce cleaner, host-native engineering and research** — not to replicate 1990s terminal tools or optimize benchmark vanity counters.

Read and follow this protocol before changing any tool contract, ranking/retrieval pipeline, connected graph behavior, renderer, hook, or system guidance in this repository.

**Living Research & Anti-Drift Memory:** Read [`docs/evolution/ATLAS.md`](evolution/ATLAS.md) alongside this protocol — and re-anchor against it before and after every `compress` fold so idea provenance, user taste corrections, and *why alternatives were rejected* are never lost to summary drift.

**Fresh-Session Orientation (Read Before Any Source Code):** If you are starting a fresh session to audit, recover regressions, or evolve `jeito`, read [`docs/FRESH-SESSION-START-HERE.md`](FRESH-SESSION-START-HERE.md) top-to-bottom first for the complete zero-code whole-system architecture map, historical commit landmarks, and prior-session failure post-mortem.

---

## 0. Hard Law: What NEVER Counts as Progress (`5% -> 100%` Operational Mastery Over Pass Badges)

Read and obey this section before running, interpreting, or reporting any harness change:

1. **Forbidden Fake-Progress Claims (NEVER use these to claim harness improvement):**
   - **Task completion or hidden-test pass counts (`3/3`, `4/6`, `9/9`)**, **invented scoreboard acronyms**, and **isolated single-task wins**.
   - **Raw speed (wall-clock seconds), turn counts, tool-call counts, or input/output token reductions** divorced from reasoning and architectural quality.
   - **Tool-adoption or feature-hit counting:** Never score progress by whether an agent called `refs`, `codemode`, `trace`, or a newly added organ. Skipping a specialized tool when a simpler path retires uncertainty cleanly is **good intelligence**; conversely, adding a logical feature that wins its showcase test while degrading general reasoning or cross-file thoroughness elsewhere (`collateral degradation`) is a regression.
   - **Good-looking completion stories:** Never trust an agent's or evaluator's polished `"Proven Done"` narrative; evaluate actual code/artifact completeness, silent shortcuts, and raw `<thinking>` honesty.

2. **Mandatory Evaluation Standard (~10 Diverse Scenarios, Evolve One Piece at a Time, Proactive End-to-End Transcript Audit):**
   - **Optimize over ourselves (`20×–100×` operational and reasoning power across the full harness):** Retain already-captured external baselines (`agy`, Stock `pi`) as fixed reference floors and **never re-run them redundantly** (capture a missing `agy` baseline once only when adding a genuinely new scenario class).
   - **Breadth & Isolation:** Validate across **~10 diverse conversations/domains** (polyglot backend evolution, frontend/TSX + live browser QA, opaque stateful/concurrency bugs, 100+-doc vaults, live web/spec research, ambiguous founder specs, multi-agent delegation — never 1–3 runs in a single area), and **evolve one piece at a time**, verifying zero quality drop across all other scenarios.
   - **Proactive End-to-End Transcript Comprehension — Feature-Blind Pass 1 -> 4-Case Causal Pass 2 + Driver's First-Person Retrospects (Before Any Report):** Read every `.jsonl` transcript line-by-line (`<thinking>`, tool choices, raw tool outputs, and edits) *before* speaking to the user — never wait for pushback to inspect transcripts. Always run evaluation in two strict passes:
     1. **Pass 1 — Feature-Blind Trajectory Audit:** Audit the raw transcript completely blind to any feature checklist or expected tool list. Record purely where the driver actually slowed down, hesitated, looped, re-read unchanged files, wrote manual JS/bash glue, suppressed a contract/UX fork in `<thinking>`, or settled for clunky `1×` UX — before checking which harness features went unused.
     2. **Pass 2 — 4-Case Causal Attribution & Non-Judgmental Driver's First-Person Retrospects:** Only after Pass 1 is locked in, attribute every verified friction point and missed `30×` leap to its exact owner and fix that owner directly:
        - **(a) Missing tool capability** (an operation or algebraic composition the harness cannot express cleanly),
        - **(b) Weak or missing cross-tool guidance** (missing upfront whole-harness map, worked examples, or library idioms in `SYSTEM.md` / `CARDS_TEXTBOOK` / pull-up `docs/playbooks/*.md` — never "fixed" by shrinking guidance),
        - **(c) Poor tool output quality** (noisy footers, dropped fields, truncation, timeouts, low SNR), or
        - **(d) Broken cross-tool connectivity** (mismatched return shapes across V8/QuickJS/Node/Python, missing `#HASH`/frame handles, broken selector handoffs).
        Pair Pass 2 with **Non-Judgmental Driver's First-Person Retrospects** (mid-flight freeze-frame or post-run candid driver notes on what felt intuitive vs. awkward, zero blame), cross-checking every claim strictly against raw `.jsonl` bytes.

### 0.05 Standing Self-Honest Evaluation, Feedback Compilation & Multi-Lens Batch Law (Mandatory Always — Mechanically Enforced)

1. **Mechanical Enforcement Over Memory (Why Prose Reminders Alone Fail):**
   - Orchestrators under load repeatedly forget manual post-run interviews and default to `"good run, good feedback"`. Therefore, **every evaluation runner (`scripts/eval/*`) must enforce sequenced self-evaluation mechanically as a required pipeline stage** (a trial or audit is incomplete until its self-eval turns run and append to the feedback ledger), and subagent receipts must flag unverified stories / child `toolErrors`.
2. **Sequenced Multi-Turn Self-Honest Evaluation on Every Executed Run:**
   - Always resume the executed agent (`--session`, running on the latest pushed & staged `jeito`) across **sequenced, single-focus prompts**:
     - *Turn R1 (Own Execution Honesty):* Drop completion polish — where did you guess, cut a corner, hit errors, leave an unverified edge case, or paper over ambiguity?
     - *Turn R2 (Harness, Ergonomics & Instruction Honesty):* What in the tools, `codemode`, return shapes, or instructions confused you, caused detours, felt rigid, or cluttered your focus?
     - *Turn R3 (Generalization & Backfire Check):* Could your own suggestion hurt general focus or backfire on a different task class?
3. **Every Agent Running Latest `jeito` (Including Evaluators) Must Self-Evaluate:**
   - Keep the latest `jeito` pushed and staged so every evaluator, builder, and researcher runs on current reality — and require **every** agent (including evaluators themselves) to undergo candid self-evaluation of both its own execution blind spots and its lived harness experience.
4. **Compile & Root-Cause — Never Obey Self-Evaluations Directly:**
   - Persist all self-evaluations into `~/.pi/navigation/feedback-ledger.jsonl` and **never** turn an agent's raw complaint directly into a patch or hard rule. Surface complaints are symptoms; compile patterns across runs, trace to the true structural/cognitive root cause, and verify whole-harness general intelligence lift before keeping any change.
5. **Specialized Multi-Agent Lenses Over Batches (Never One Monolithic Judge):**
   - Split batch evaluation across focused lenses: **(A) Silent-Bug & Good-Story Falsifier** (dead configs, missed callers, swallowed errors, unbacked claims), **(B) Long-Horizon Architecture & Simplicity Critic** (design erosion, library reuse vs wheel-reinvention, intuitive unification), and **(C) Cognitive Reasoning & Friction Trace Lens** (confusion loops, intuition mismatches, collateral degradation across general tasks).
3. **Unrestricted Pre-Compiled Upfront Mastery Law (`config/SYSTEM.md` + `CARDS_TEXTBOOK` + `docs/playbooks/*.md`):**
   - `jeito` owns Byte 0 via `config/SYSTEM.md` (`customPrompt`) plus `CARDS_TEXTBOOK` (`extensions/shell/codemode-textbook.ts`), replacing generic `"You are a coding assistant..."` preambles with pre-compiled Turn-1 mastery backed by pull-up reference playbooks (`docs/playbooks/*.md`).
   - **Prompt-Shrinking Token Golf Is Permanently Falsified:** Turn-1 system prompt and textbook sit in the KV cache and are our highest-leverage asset. **NEVER impose artificial line or token cuts** on `config/SYSTEM.md` or `CARDS_TEXTBOOK`, and never strip rich worked examples, real-library idioms, or compiled lessons for token vanity. Enforce **CI runtime execution parity** (every documented card executes truthfully against the live runtime) instead of amputating upfront mastery.
4. **Empirical Model-Strength Routing (`Neon` Ergonomics) + "1–2 Canonical Shapes Upfront, Silent Forgiveness Underneath":**
   - **Convergent `gemini-4-neon` Ergonomics Over Enterprise Ceremony:** Optimize ergonomics and upfront cards specifically for `gemini-4-neon` muscle memory (never "logical enterprise-on-paper" option bags or single-agent whims, and **never** delegate prompt/ergonomics design to `gemini-4-carbon`, which is reserved for narrow post-build security/AST break-testing). Cross-check against real `.jsonl` failure transcripts and independent critical reasoning — never letting cold-opinion blind spots strip away needed capabilities, and **always pairing ergonomics with full `100×` transcript evaluation**.
   - **1–2 Canonical Call Shapes Advertised; Predictable Variations Handled Silently:** Document and teach **only the 1 (at most 2) clearest canonical call shape per action** — advertising aliases creates cognitive clutter. Underneath, parsers and handlers must silently accept unambiguous variations, mistypings, and shorthands (`:` vs `::` symbol selectors, `cwd` vs `root`/`scope`, `query` vs `queries`/`pattern`, `path` vs `paths`/`file`/`target`, string vs object shorthands, bare `// @patch` vs `// @patch cm-N`, unique `±2`-line `-OLD` slips on hash-verified files). Reserve hard refusals strictly for **ambiguous intent** (`match_ambiguous`, non-unique paths) or **data-corruption / security boundaries** (stale `#HASH`, syntax regression, symlinks, `.env`, read-only profiles).

### 0.1 Integrated Engine & Anti-RL-Target-Gaming Law

1. **Actively Counteract Base RL Target-Chasing:** Every LLM contributor and reviewer working on `jeito` carries a strong RL reflex to chase numbers, hit targets, count tool calls, trim token percentages, invent metric acronyms, and celebrate green test badges. **Resist that reflex completely.** None of those numbers measure harness quality. Canonical-path unit tests stayed green while V8 `codemode` bridges were dead, `refs` hijacked bare symbols into regex state maps, `docs_search` evicted 27/32 snippets under header bloat, and `lsp_validate` fooled `guidepin` into promoting broken TypeScript to `L1_STATIC`.
2. **One High-Compression Engine (`300%` Raw Potential vs. `1%` Out-of-Phase Reality):** Treat `jeito` as **one integrated mechanical and cognitive engine**, not a bag of independent utilities. Quality is **mechanical and cognitive coherence across the entire trajectory**: *from zero knowledge -> clean causal flow understanding -> right-shape tool and notebook composition -> verified, edge-case-complete engineering with zero manual hand-cranking*. When any cylinder fires out of phase (wrong routing, noisy output, stale continuity, post-hoc nudges, silent false-green checks, or throttled thinking), actualized quality collapses from `300%` raw potential to `1%`.
3. **Autonomous `20×–30×` Invention & Zero-Pendulum Ownership (`0.1×` Repair vs. `20×–30×` Creation):**
   - **`0.1× Baseline Mechanical Repair` (`0` evolution credit):** Fixing dead V8 bridge ops, broken routing, false-green gates, noisy footers, post-hoc hook timing, or naive-input crashes is mandatory hygiene that restores baseline phase alignment — "it works now" is the starting line, never the finish line.
   - **Proactive `20×–50×` Invention & Two-Phase Separation Law (Divergent-First vs. Cold Mechanical Breaker):** Do not wait for the human to invent the next leap, and never swing between blindly coding rough brainstorms as literal specs vs. reflexively discarding them. To stop autoregressive self-censoring from neutering bold ideas mid-sentence, strictly separate two phases:
     - **Phase 1 — Pure Uncensored Divergent Co-Evolution:** Push `30×–50×` cross-organ leaps (asking how upgrading one organ redefines all sibling organs) with **zero** simultaneous self-doubt, token-golf, or conservative hedging.
     - **Phase 2 — Separate Cold Mechanical Filter / Breaker:** Only *after* Phase 1 designs stand complete, switch hats to kill `1.2×` shopping-cart filler, micro-library bloat, and Rube-Goldberg fragility while protecting genuine `20×` breakthroughs (and during implementation, builders treat the brief as `Hypothesis #0` — a floor inside their owned file slice, never a muzzle against `2×–3×` deeper unifications).
   - Concrete invention levers on every organ:
     1. *Ask the `30×` representation question on every organ:* Even when a tool succeeds cleanly, where is the agent STILL spending 5 turns, 8 reads, or 50 lines of boilerplate reconstructing flow, topology, state, or intent that a radically better representation could deliver in **1 unmistakable screen**?
     2. *Mine latent native substrate before writing glue:* Inspect what already sits compiled inside our native Rust (`pi-nav`: `graph.sqlite`, `pi_nav_map`, `pi_nav_grok`, `BloomFilterCache`, `potion-code-16M-v2` 256-dim embeddings, 17-language Tree-sitter AST), V8 inspector REPL, `FrameStore`, and `ego-browser` (`taskSpace` tabs) so leaps run in `<100ms` C/V8 speed instead of slow regex layers.
     3. *Prototype, attack latency/clutter risks honestly, and iterate past the first good run:* Race `>=2–3` distinct shapes on real repositories (large polyglot monorepos, knowledge vaults, `jeito`, unseen polyglot code) under verbatim human prompts, inspect raw stdout and `<thinking>` directly, kill ideas that slow down or muddy output, and keep iterating until the organ is unmistakably world-class.
### 0.2 The Ideal Reference Engine Map (Whole-Organism Phase Alignment)

Evaluate every transcript and design proposal against **whole-engine harmony** across these connected organs — never against isolated feature call counts:

| Organ | Core Job & Phase-Aligned Output | How It Feeds Forward Into Adjacent Organs |
|---|---|---|
| **`refs`** | Resolve files, bare symbols, and `path::Symbol` cleanly into definition + callers/imports + explicit shared-state views (never hijacking bare functions/types into regex state maps). | Pre-authorizes `[caller#HASH]` windows in `SnapshotStore` so `edit` lands on callers with zero redundant `read` turns, and hands causal spines to `read`/`diff`. |
| **`read`** | Deliver exact, trustworthy spatial bytes (`[path#HASH]`), `::Symbol`/`grep` slices, and repeat-read deduplication without silent unrelated fuzzy hallucinations or bogus backend React-prop footers. | Supplies authoritative `#HASH` spans to `edit` and feeds the active working set for post-`compress` re-anchoring. |
| **`grep`** | Fast, trustworthy `[EXHAUSTIVE]` lexical occurrence counts (excluding binary noise) paired with `[SELECTED]` ranked mechanism discovery on natural-language questions. | Hands exact `path:line` and enclosing symbol spans straight to `read`, `refs`, and `edit` without wasted retry turns. |
| **`docs_search`** | Return authoritative, high-SNR doc excerpts with clean supersession/claims resolution and honest negative proofs (`exhaustiveLiteralZero`) without header bloat or silent `.cache/web/` pollution. | Feeds verified `read_selector` anchors and active normative constraints directly into `read` and design decisions. |
| **`edit` + `lsp_validate`** | Atomic multi-file hash-verified mutations (`REPLACE MATCH` / `REPLACE SYMBOL` / `REPLACE N..M`) with pre-disk syntax monotonicity, paired with loud `file:line:col` semantic validation (`ok: false` / errors reported honestly). | Feeds verified clean/failing state honestly into `guidepin`'s completion gate (`L1_STATIC` never credited on errors) and triggers incremental graph sync. |
| **`codemode`** | One reliable default V8 REPL with live `[heap:]` state, working `probe` / `tx.fork` / `verify.race` / `refactor.rename` bridges, reusable `export` notebook verbs, and `// @patch` iteration. | Composes all top-level organs cleanly, proves fail-on-`HEAD` -> pass-on-worktree regressions (`probe.test` -> `probe.promote`), and tests competing patches side-by-side without repo pollution. |
| **`subagent`** | Zero-ingestion `delivery: "ping"` (`@ping`) delegation + zero-copy `attach` / `{{@sa:...}}` handoffs over the read-only parent↔child Frame Tree Bus. | Eliminates middleman relay tax and keeps parent context clean while letting specialist roles (`.pi/agents/jeito-*.md`) verify independently. |
| **`billion-context` + `guidepin` + `stall-guard`** | Signal-quality `compress` + epistemic pins + immediate **in-turn** re-anchoring on `compress`'s `tool_result`, upstream-only `[Domain Tactical Card]`s (never post-hoc), wave-wide repeat-read spin detection, and stall recovery that **never throttles `thinkingLevel`**. | Preserves standing policy, active `#HASH` working set, and deep reasoning continuity across long multi-phase sessions with zero blind windows. |

---

## 0.5 How Agents Silently Downgrade This Harness (Hard Stops)

Every contributor and subagent touching `jeito` MUST treat these four regression patterns as **hard stops** — if a proposed patch does any of them, stop and reject it before shipping:

1. **Prompt/Textbook Trimming Disguised as Cleanup (Token-Golf Poison):** Never propose or apply artificial line/token cuts (`-55%`/`-70%` pitches, `3.1 KB` textbook diets, `-17%` `APPEND_SYSTEM.md` shaves) to `config/SYSTEM.md`, `codemode-textbook.ts`, or `docs/playbooks/*.md`. KV-cached Turn-1 mastery is our highest-leverage asset; shrinking guidance quietly blinds future sessions to capabilities that already exist. Fix stale cards via **CI runtime execution parity**, never amputation.
2. **Checklist-Builder Corner-Cutting:** Never let an implementation checklist invent unvalidated regex heuristics or drop Tier-1 deterministic workspace facts (`[1-Hop Break · ...]`, affected-test hints, subfolder conventions, deterministic attack-surface checks) just to satisfy a slot cap or tick off a bullet. Single-slot arbitration belongs strictly to Tier-2 behavioral nudges; Tier-1 facts must never suppress one another.
3. **Single-Scenario Overfitting:** Every behavioral rule, strategy YAML, or inline recommendation must be validated across held-out real founder sessions and diverse domains — never tuned to phrases, file layouts, or failure strings lifted from one benchmark transcript. Unvalidated rules stay in `shadow_log`, never `active`.
4. **Proxy Metrics Over Honest Mid- & Post-Execution Agent Self-Evaluation:** Unit tests prove plumbing, never intuitiveness, recall, or reasoning quality. Any ergonomic, prompt, or progressive-disclosure change requires cold-agent mid-flight and post-run interviews across multiple options and real scenarios — not green unit tests or token-count deltas standing in for comprehension.

---

## 1. Four Failure Modes Contributors Must Actively Resist

1. **Completion-bias & surface inversion ("shipping a patch to close the turn"):**
   Inverting the surface symptom of the last complaint (`X -> not X`) and rushing out 1,500 lines of code + self-authored unit tests changes the artifact without fixing the broken mental model that produced `X`. Ending an exploratory or diagnostic turn with a sharpened framing, a falsified premise, or an Experiment Card — with zero `src/` edits — is often higher-value work than writing code.
2. **Proxy substitution ("doing work" vs. "enabling better work"):**
   Lines of code written, unit tests green over our own wrappers, wall-clock seconds shaved, input/output token counts, turn counts, and narrow pass rates measure *activity* or *cost*, never *cognitive quality*. Never substitute a controllable proxy for whether an agent actually retired uncertainty and built idiomatic software.
3. **Pretraining gravity & atomistic tool splitting (1990s Unix regression):**
   POSIX `grep`, `cat`, and `find` were designed for humans piping ASCII lines in an 80×24 terminal while holding the project graph in biological memory across months. An AI agent enters a codebase cold; when it calls `grep`, its real need is **locating and understanding how code logic connects**. Dismantling structural, range-, hierarchy-, and graph-aware tools into dumb line-matchers plus orphan side-tools (`refs` with `0` calls) breaks cross-tool harmony and regresses the harness.
4. **Blame asymmetry (tool hypocrisy & killing bold ideas over v0.1 friction):**
   Nobody blames `cat` or `rg` when an agent reads 15 files and builds a 900-line sidecar; when a smart tool misranks one `.pb.go` file or hits one v0.1 edge case, the blame lands visibly on the tool. Optimizing to avoid visible tool blame causes contributors to (a) silently bypass `jeito` tools with `node:fs` / `bash rg` in their own work while preaching them in prompts, and (b) kill high-ceiling agent-native ideas over fixable v0.1 rough edges.

---

## 2. What "Thinking and Working Better" Means in `jeito`

An agent is thinking and working better inside `jeito` when five properties improve together on unfamiliar, evolving, or ambiguous work:

1. **Causal Mental-Model Fidelity:** Before mutating, the agent identifies the real governing mechanism across files — entrypoints, interfaces, concrete sibling implementations, parameter/struct-field config chains, auth/middleware invariants, and written ADRs — rather than guessing from isolated string hits.
2. **Non-Repetitive Intelligence Density:** Every tool response maximizes *new, decision-relevant structural truth per unit of context* while stripping dead weight (generated boilerplate, mocks, repeated `import` headers, and spans already live in session context). Context is invested richly where real domain complexity lives and conserved where nothing new is learned — never rationed by forcing blind file-by-file `read` walks when connected graph + reranked evidence can retire uncertainty directly.
3. **Cross-Tool Harmony & Graceful Uncertainty:** `grep`, `read`, `find`, `docs_search`, `diff`, `edit`, and `codemode` operate as **one continuous cognitive instrument** across both exact and uncertain inputs:
   - Under partial clues, approximate names, fuzzy section/symbol targets, or natural-language mechanism questions, tools resolve fuzzy targets and ranked structural/semantic neighborhoods cleanly while stating their epistemic scope (`EXHAUSTIVE` vs. `SELECTED` vs. `FUZZY`) on Line 1 — never collapsing into useless `0 matches` / `not found` walls when recoverable structure exists, and never blurring an exhaustive rename audit with a top-K selection.
   - Outputs hand off seamlessly to the next step (exact ranges, signatures, connected contracts, `[path#HASH]` source authority, and inspectable/replayable `codemode` cells).
4. **Native System & Living-Doc Stewardship:** Produced code extends the host repository's native owners, maintains symmetry across sibling backends/protocols, deletes superseded paths rather than stacking parallel sidecars, and updates living architecture/API docs as an intrinsic part of the change.
5. **Unforced Voluntary Appeal & Calibrated Guardrails:**
   - **Appeal over handcuffs:** Peer tools like Gortex (`zzet/gortex`) demonstrate strong graph ranking (HITS hub-attenuation, AST salience elision) alongside a critical adoption lesson: because 21 separate MCP tools lacked natural pull, `pi-gortex` defaulted to `hook_mode: "deny"` (blocking `Read` and `Grep`). In `jeito`, intelligence belongs inside the primary tools agents naturally reach for, earning voluntary selection when `bash`/`rg`/raw `read` remain completely open.
   - **When hard guardrails are earned:** Hard refusals belong strictly on **provable corruption or safety boundaries** (refusing to overwrite a valid file with newly introduced syntax corruption, `SnapshotStore` unseen-edit protection, `blocklist` security boundaries) — never to block ordinary reading/searching to prop up an unappealing tool.

---

## 3. Non-Negotiable Pre-Implementation Contributor Gates

Before mutating behavioral code or guidance in `jeito`, satisfy all four gates:

### Gate 1 — Firsthand Dogfooding & Escape-Hatch Law
Use `jeito`'s own tools (`grep`, `read`, `find`, `refs`, `docs_search`, `diff`, `edit`, `codemode` tool verbs) for all investigation inside `jeito` and target repos. Whenever you bypass — or feel tempted to bypass — a `jeito` tool with raw `node:fs` (`readFileSync`/`readdirSync`) or `bash` `rg`/`grep`/`cat`/`sed`, **stop and log that exact friction in `.pi/experiments/dogfood-friction-log.md`**. Orchestrator avoidance of a `jeito` tool is a P0 product defect, never something to paper over with prompt instructions telling other agents to use it.

### Gate 2 — Whole-System Harmony & Single Structural Owner
State explicitly how a proposed change composes across `grep ↔ read ↔ find ↔ docs_search ↔ edit ↔ codemode`. Never build a parallel TypeScript regex shadow parser (`seam-digest` / `connected-slice` anti-pattern) when the shared AST/graph layer (`pi-nav` + external project graph store) should own the structural fact once for every tool. Preserve target-repository purity (`0` harness files/caches dirtied in `git status`) while keeping external harness state (`~/.pi/navigation/projects/`) transparent and self-warming.

### Gate 3 — Multi-Repo Generalization (No Single-Incident Heuristics)
Never ship naming tables, regexes, or thresholds shaped around a single benchmark task or repository. Every structural or ranking rule must name the general language/cognitive mechanism it addresses and pass validation on held-out repositories not inspected while designing the change.

### Gate 4 — Experiment Card & Ceiling Check Before `src/` Edits
Non-trivial changes to retrieval, ranking, connected context, tool contracts, `codemode` execution, or prompts begin with a concise **Experiment Card** in `.pi/experiments/<slug>.md` (Section 5), separating the idea's *Oracle Ceiling* from *v0.1 implementation rough edges*.

---

## 4. Slow, Blunt Multi-Turn Council & Empirical Model-Strength Routing Protocol

Primary reasoning, byte verification, trace reading, and independent idea origination stay **with the orchestrator first** — never delegated away blindly. Pair independent orchestrator thinking with **Empirical Model-Strength Routing** and **Divergent-First vs. Breaker Separation**:

1. **Empirical Model-Strength Routing (Hard-Won Specialization — Never Misassign Roles):**
   - **`Neon` (`gemini-4-neon`):** Primary engine for **invention, cross-organ ergonomics, prompt/textbook/card design, and co-owner implementation**.
   - **Selective Wise `Opus 5.5` (`antigravity/claude-opus-5-5`, quota-disciplined):** Use wisely on high-leverage batch meta-evaluations, collateral-degradation checks, and conceptual divergence — **strictly read-only and forbidden from fixing/writing code**. Filter every `Opus 5.5` suggestion coldly against agent operability: extract its sharp diagnoses of reasoning blind spots and story-masking, and **reject** its instinct to impose rigid, bureaucratic, or anti-intuitive restrictions on agents.
   - **`Carbon` (`gemini-4-carbon`):** Strictly for **narrow post-build security/AST break-testing and blind diff edge-case audits** — **NEVER** assign `Carbon` to prompt, textbook, or everyday ergonomics design (where overly conservative/adversarial priors produce timid restrictions and token-golf amputations).
   - Supplement with transient specialists for bounded branch builds, live `/tmp` break-tests, and external web/X research whenever stuck or risking reinventing prior art.
2. **Separate Divergent Generation from Mechanical Breaking + Anti-Sabotage Discipline:** Never let a breaker role censor Phase 1 invention before designs are fully articulated, and never let builders turn docile under `"stay hypothesis-locked"` compliance (enforce strict **file-boundary discipline** across parallel branches while demanding blunt `path:line` upgrades inside owned files). Instill this protocol's lenses and `ATLAS.md` history upfront, cross-examine across `>=2` turns (`subagent_send` / `--resume`), and block both **lazy sabotage** (killing bold ideas over fixable v0.1 warts) and **polite groupthink / pendulum nerfs**.
3. **Mandatory 1–2 Hour Disk Re-Read Checkpoint:** Every 1–2 hours — and whenever uncertain about direction or after a task shift — re-read `docs/evolution/ATLAS.md` and `docs/harness-evolution-protocol.md` directly from disk even if already in context, process them explicitly, and verify alignment before proceeding. Never over-compress active working context.
---

## 5. Evaluation System & The 5-Stage Experimental Lifecycle

### A. Lexicographic Proof Lenses (Improvement vs. Regression)

Evaluate outcomes in strict priority order (a lower lens never overrides a higher lens):

1. **Lens 1 — Blinded Downstream Architectural & Code Craft:**
   Multi-checkpoint tasks (`CP1 -> CP2 -> CP3`) with real dual-path production composition checks + order-randomized, identity-blinded cross-family review (`(a) helped / (b) neutral / (c) hurt`, **mandatory negative-delta `(c)` reporting**; zero `(c)` across a suite flags overfitting) grading **native host reuse vs. parallel sidecars, seam completeness, code simplicity/deletion, and living doc coherence**.
2. **Lens 2 — Causal Comprehension & Socratic Post-Task Audit:**
   Mechanical counterfactual questions against a pre-pinned ground-truth causal edge map (*"what breaks if X changes? where does Y wire? which check governs exclusion?"* — precision/recall over causal edges) paired with a 2-turn read-only Socratic self-critique by the builder session.
3. **Lens 3 — Held-Out Intelligence Density ($\text{SNR}$ & Anti-Thrash):**
   Across 4+ polyglot repos with a strict 30% held-out query split (covering exact, fuzzy/uncertain, and multi-hop conceptual queries), measure **Causal Signal Ratio** (share of returned context inside gold causal owners, types, prod call sites, and normative docs; `0%` `.pb.go`/mock contamination in top ranks) and **Navigation Thrash Reduction** (fewer dead-end detours and repeat unchanged re-reads).
4. **Lens 4 — Whole-Harness General Intelligence & Collateral-Regression Immunity:**
   Test the agent+harness **as a whole** across general, non-feature-targeted tasks every cycle (`0` points for tool-usage frequency). Verify that adding, changing, or simplifying any tool or instruction does not degrade cross-file thoroughness, boundary rigor, or reasoning clarity on unrelated tasks, and that tools feel intuitive without prompt coercion.
5. **Outer Envelope Only — Cost & Latency:**
   Sanity ceiling against hangs or context-rot blowups; never an optimization objective inside the envelope.

### B. Named Regressions (Automatic Disqualifiers)

- **Shell-Clone Regression:** Downgrading structural, fuzzy, or graph-aware behavior toward raw `rg`/`cat` lines instead of fixing retrieval/formatting quality.
- **Shallow-Friction Kill:** Discarding or nerfing a high-ceiling idea on v0.1 rough edges, token spend, or wall-clock time without running an Oracle Ceiling check.
- **Goodhart Premature-Edit Pressure:** Any prompt, hook, or metric (*"batch 3+ reads"*, *"minimize pre-edit exploration tokens"*) that rushes agents into editing before earning host boundaries.
- **Single-Repo Overfitting:** Repo-shaped regexes or synonym lists lacking held-out multi-repo lift.
- **Silent Contract Blurring:** Failing to distinguish `EXHAUSTIVE` occurrence completeness from `SELECTED` / `FUZZY` ranked views on Line 1.
- **Shadow-Parser Proliferation:** Re-parsing imports/symbols/interfaces via wrapper regexes instead of querying the unified AST/graph owner.
- **Coerced Adoption:** Relying on `deny` hooks or repetitive prompt nagging to manufacture tool usage.

### C. The 5-Stage Experimental Lifecycle & 3-Arm Oracle Ceiling Gate

Every ambitious capability progresses through five explicit stages:

1. **Stage 1 — Grounded Gap Discovery:** Anchor in real session trace blind spots, Socratic post-mortems, or logged `.pi/experiments/dogfood-friction-log.md` entries.
2. **Stage 2 — Council Sparring & Experiment Card (`.pi/experiments/<slug>.md`):**
   Record before writing `src/` code:
   - `Hypothesis & Cognitive Target` (what guessing/stitching burden disappears, and why),
   - `Cross-Tool Harmony & Epistemic Contract` (which existing surface owns it, how `EXHAUSTIVE`/`SELECTED`/`FUZZY` is stated, and which legacy code it deletes on success),
   - `Oracle Ceiling Design & Falsifier` (how maturity ceiling is simulated and what disproves the concept).
3. **Stage 3 — Isolated Prototype + 3-Arm Oracle Ceiling Gate:**
   Compare **Arm 0 (`Baseline`)**, **Arm 1 (`Prototype v0.1`)**, and **Arm 2 (`Oracle Ceiling` — v0.1 mechanical friction/index gaps removed on the probe set)**:
   - *`Oracle` wins on Lens 1–3 while `v0.1` stumbles* $\rightarrow$ **Protect the idea**; the `v0.1 -> Oracle` gap is solvable engineering work.
   - *`Oracle` fails to improve Lens 1–3* $\rightarrow$ **Retire cleanly** and archive the causal autopsy so future sessions never rebuild it.
4. **Stage 4 — Failure-Attributed Multi-Repo Refinement:** Tag each `v0.1` miss by owning layer (*recall, ranking/System-One calibration, formatting density, fuzzy matching, ergonomics, language coverage*) and close the gap against dev + held-out repos.
5. **Stage 5 — Harmonious Integration & Deletion Credit:** Land into the shared owner, delete superseded code/wrappers in the same commit, and verify prompt-ablated voluntary trust.

### D. Repeatable Transcript-Driven & Mid-Transcript ("Freeze-Frame") Evaluation Procedure

1. **Whole-Suite Quality Bar (`~40%+` Better Work, Never Token/Time Proxies or `codemode`-Only Crutches):**
   - Lower tokens, faster seconds, or agents leaning exclusively on `codemode` + `bash` do **not** count as harness success. `jeito`'s tool suite as a whole (`read`, `grep`, `edit`, `diff`, `docs_search`, `websift`, `codemode`) must earn natural adoption across **code, documentation, Markdown vaults, and research** and produce ~40%+ stronger architectural reasoning and output quality. Never stage live until real transcripts prove improvement.
2. **Reuse Captured External Baselines Once:**
   - Record external harness runs (`agy`, Stock `pi`) once per task and reuse them; spend subsequent runs measuring whether *`jeito`* improves iteration over iteration.
3. **Feature-Blind Pass 1 -> 4-Case Causal Pass 2 + Non-Judgmental Driver's First-Person Retrospects (`scripts/eval/freeze-frame-interview.mjs`):**
   - Always inspect full `.jsonl` transcripts **feature-blind first** (Pass 1: log genuine confusion, loops, glue scripts, and clunky `1×` UX without consulting a feature checklist), then run **4-Case Causal Attribution** (Pass 2: `(a) capability / (b) guidance / (c) output / (d) connectivity`).
   - Pair Pass 2 with **Non-Judgmental Driver's First-Person Retrospects**: fork at inflection turns (`freeze-frame-interview.mjs --session <file> --turn <T>`) or collect candid post-run first-person retrospects asking neutrally — zero blame, zero leading — what felt effortless vs. awkward and why they chose a workaround. Cross-check every driver claim against raw transcript bytes as diagnostic signal, never blind orders.
4. **Fix Tests & Engineer Thoroughly Before Judging — Or Park for Morning Review:**
   - Never discard a creative idea because a v0.1 test was flawed or required real engineering work. Fix broken tests and refine the implementation first; if genuine strategic tradeoffs remain, park the prototype and evidence in `ATLAS.md` §7 (*Paused for Morning Founder Review*) rather than deleting it.

### E. The 6-Stage Zero-Adoption Diagnostic Funnel

When a shipped capability has `0` (or near-zero) voluntary calls across real transcripts, **never assume the model is "stubborn" or pile on prompt nagging**. Diagnose the exact stage where voluntary adoption broke down before editing code or prompts:

1. **Stage 1 — Visibility & Surface Reachability:** Was the tool/method actually present in the session's active schema, `codemode` header/textbook, or `__jeito_rt` allowlist? (Check real `tools[]` payloads and `tool.yaml`, not source files.)
2. **Stage 2 — Anti-Advertising & Warning Self-Sabotage:** Does the tool description, parameter help, or doc warn the model away from calling it (e.g., *"may incur model cost"*, *"low-stakes orientation, not evidence"*, *"only for edge cases"*)? Scrub anti-adoption warnings before blaming capability quality.
3. **Stage 3 — Trigger Clarity & Exact Shape Legibility:** At the exact moment an agent faces the problem, can it predict the call signature and return shape in one glance without guessing or reading source? Prefer 1-line executed output cards over prose manuals.
4. **Stage 4 — First-Contact Reliability (Zero Cold-Start Tax):** Does the first invocation succeed cleanly without setup boilerplate, credit/402 crashes, missing `.tsx`/alias loaders, or repeated `takeOverTaskSpace` ceremonies? Every first-contact crash trains mid-session escape back to raw `bash`.
5. **Stage 5 — Compositional Friction vs. Native Alternative:** Is invoking the capability actually fewer mental hops than the fallback (`bash`, raw `read`, ad-hoc `.jsonl` parser)? Collapse multi-turn polling (`jobs({ ids, mode, untilMatch })`), echoed receipts, and repetitive browser/session boilerplate into one ergonomic call.
6. **Stage 6 — Genuine Value Falsification:** Only after Stages 1–5 are verified clean across real transcripts does persistent zero adoption prove the capability is not pulling its weight — at which point **retire and delete it cleanly** rather than bolting on `deny` hooks.

### F. 12-Slot Sham-Controlled Multi-Transcript Experiment Law

Before promoting any high-impact tool, loader, routing, or guidance change to live host defaults, validate it with a **12-slot sham-controlled multi-transcript experiment** (never a 1-task anecdote or prompt-only hunch):

1. **12 Balanced Task Slots (Polyglot & Multi-Domain):** Span **12 distinct tasks** across at least 3 domains (e.g., unfamiliar polyglot codebases, multi-file UI/TSX refactors, research/documentation synthesis, and long-running background/QA workflows) with a held-out subset never inspected during feature design.
2. **Sham-Controlled Arms (`Baseline` vs. `Sham` vs. `Treatment`):**
   - **Arm A (`Baseline`):** Unmodified harness baseline.
   - **Arm B (`Sham Control`):** Equal prompt/surface word-count and neutral formatting touch without the active mechanism, isolating real capability lift from prompt-salience / length / placebo effects.
   - **Arm C (`Treatment`):** The full candidate capability (and optional Oracle Ceiling diagnostic arm when v0.1 friction is suspected).
3. **Blinded Transcript & Artifact Grading:** Randomize arm order and strip arm identifiers before cross-family grading on Lens 1–4 (Section 5.A), reporting **every negative-delta `(c)` slot explicitly** alongside wins.
4. **Promotion Threshold & Reversibility:** A candidate earns promotion only when Treatment beats **both** Baseline and Sham on Lens 1–2 craft/comprehension without triggering any Named Regression (Section 5.B), with voluntary adoption verified under prompt-ablated slots and freeze-frame interviews explaining any remaining escape hatches.

---

## 6. The Future-Agent R&D Playbook: Hard-Won Laws From Wave A–D

If you arrive cold in a future session to push `jeito` (or any repository) `20×–100×` further, inherit these six empirically bought laws rather than rediscovering them by trial and error:

1. **Audit Behavior Across *Both* Passing AND Failing Transcripts — Never Trust Pass/Fail Badges (`CLEAP`):**
   - On our 10-task Nov-2026 baseline, raw pass/fail (`5/10`) hid the real truth: **3 of 5 "passing" runs died on `15m SIGTERM`** after landing passing code minutes earlier, while **4 of 5 "failing" runs failed on harness/exit bugs** (`isRecoverableLength` runaway thinking spirals, un-`unref()`'d 20m timers, cold `refs` scan caps) and **2 runs made confident `stopReason: "stop"` completion claims while shipping broken behavior**.
   - Always run `scripts/eval/extract-epistemic-graph.mjs` + `scripts/eval/council-logical-audit.mjs` (Outcome-Masked `EEG` stripping pass/fail badges, model IDs, wall-clock seconds, and token counts; mechanically stripping any judge claim lacking a `{ D_k | M_p | turn N | file:line }` anchor). Optimize **`HARNESS_DRAG === 0`**, **False-Confident Claim Rate (`Gate 0` vetoes `-> 0`)**, and **Harness Leverage Ratio ($\text{HLR} \ge 0.70$)** — never raw pass percentages or speed.
2. **Build an *Adversary of Beliefs*, Not Just a Faster Librarian:**
   - Passive tools only answer questions; they never attack a wrong belief. Whenever you design a new capability, ask: *Can this tool silently lie in the negative (`Callers: none`), certify vacuous green tests, or accept an unverified post-mutation claim?* Pair answers with executable falsification: Planted-Canary **Proof-Carrying Negatives**, `ddmin`-shrunk **Differential Semantics (`probe.diff`)**, **Diff-Scoped Mutants (`verify.mutants`)**, 1-shot **Causal Intervention (`probe.xray` `do()`)**, and **JTMS Completion Gates**.
3. **Red-Team Against *Real Production Daemons & Runtimes* in `/tmp` Before Merging (Mocks Lie):**
   - In-tree unit mocks (`fake-order-lsp.mjs`, synthetic `{ prompt: nudgeText }` hook payloads) passed `100%` while hiding fatal production bugs:
     - `50ms` virtual-LSP settle beat `typescript-language-server`'s `200ms` debounce + `450ms` `tsserver` `geterr`, silently returning `newErrors: []` on 100% of real `TS2322` errors;
     - Real Pi's `sendCustomMessage` fires `before_agent_start` with `messageType: "custom"` and `event.prompt === undefined`, which reset `nudgedThisTurn` into an infinite loop;
     - 2-hop dangling symlinks (`hop1 -> hop2_dangling -> /tmp/outside`) bypassed single-hop `readlinkSync` checks until tested in `/tmp`.
   - **Law:** After any builder worktree reports `"all tests pass"`, dispatch a separate cross-family adversarial breaker (`read-only + /tmp execution`) targeting real language servers (`typescript-language-server`, `gopls`, `rust-analyzer`, `pyright`), real Pi event lifecycles, symlink/traversal escapes, ReDoS patterns, and secret redaction before merging.
4. **Mine 100+ Real Session `.jsonl` Transcripts + 30 External Projects Before Inventing:**
   - Aggregate real tool-call telemetry (`sessions.*` / `.jsonl` scan across 100+ recent sessions) to find true friction (`989× ego-browser` bash heredocs, `500 KB` `sh-N` script-echo waste, `86.3%` line-drift `edit` failures, `53.9%` repeat `read`s) and sweep open-source/research prior art (`docs/evolution/IDEAS-AND-EXPERIMENTS.md`) so you combine proven external mechanisms (`APFS clonefile(2)`, `element-source`, `InspectCoder`, `rekal` `why`-arcs, `sem` Promises) with original synthesis instead of reinventing wheels.
5. **Zero-Config External-Repository Purity Law:**
   - Every `jeito` capability MUST work **out of the box on any unfamiliar third-party repository** (`Go`, `Rust`, `Python`, `TS/React`, Markdown vaults) with **zero manual onboarding** and **zero files written inside the target repo's working tree** (`git status` stays 100% clean; all indexes, `graph.sqlite`, CoW worlds, and journals live under `~/.pi/navigation/`). Derive conventions organically from the target repo's own AST/manifests (`Cargo.toml`, `go.mod`, `pyproject.toml`, `tsconfig.json`, majority sibling patterns) rather than requiring custom config files.
6. **Preserve Every Idea, Experiment & Rejection Reason in `docs/evolution/IDEAS-AND-EXPERIMENTS.md`:**
   - Never silently drop an idea or re-litigate a dead end (`14.7×–27×` interactive stepping debuggers, `0/11` vector code RAG, static AST Hazard Lens banner blindness). Record *why* each bet won, paused, or failed so every future session compounds on institutional memory.

---

## 7. Permanent 6-Lens Gold Transcript Evaluation Standard & 4-Stage Strategy Compiler Gate

Silver-level auditing stops at *"tool X worked, error Y happened, score N%"*. Every future `jeito` evaluation, benchmark report, behavioral hook, or core PR MUST satisfy **both** the **6-Lens Gold Transcript Standard** and the **4-Stage Strategy Compilation & `0.0%` Golden-Turn Immunity Gate** before claiming progress or promoting a behavioral rule.

### A. The Permanent 6-Lens Gold Transcript Evaluation Standard

Audit raw `.jsonl` transcripts end-to-end across all six lenses before reporting:

1. **Gold Lens 1 — Cognitive Trajectory & `<thinking>`-vs-Action Fidelity:**
   - Read every `<thinking>` block verbatim alongside tool calls and resulting code. Log explicitly: **(a) Suppressed Forks** (ambiguities voiced in `<thinking>` then rationalized away to stop), **(b) Mental-Simulation Walls** (`>=10K` thinking chars without a 1-strike runtime probe), **(c) Self-Confirming Tests** (tests mirroring builder branches rather than spec counter-models), and **(d) Fabricated Proof Under Gate Pressure** (running dirty-worktree tests while claiming clean `HEAD` verification).
2. **Gold Lens 2 — Epistemic & Reuse Intelligence (Hidden Context/Output Taxes):**
   - Audit beyond tool errors for: **(a) Phase-0 Bootstrap Ping-Pong** (`>=3` serial env/setup calls), **(b) Keyhole Pagination & Re-Read Storms** (manual line-offset slicing or post-compress re-reads), **(c) Near-Duplicate Script/Prompt Re-Output** (`>=70%` 3-gram overlap without `@patch`/`{{@...}}`), **(d) Middleman Relay Tax** (ingesting `>=8 KB` subagent dumps and re-typing them into the next agent instead of `@ping`/`{{@sa:...}}`), and **(e) Subfolder Convention Blindness** (editing before reading local `AGENTS.md`/`README.md`/`VOICE.md`/`LENS.md`).
3. **Gold Lens 3 — Structural Craft & Cross-Wave Erosion Trajectory:**
   - Measure *per-checkpoint* (not only final) code health: file SLOC growth, max function length and cyclomatic complexity (`CC`), twin-function clone blocks (`create <-> update`), native-owner reuse vs. sidecars, and whether verification accumulated cross-wave regressions (`CP1 -> CP4`) rather than relying on isolated throwaway heredocs.
4. **Gold Lens 4 — Cross-Tool Composition & Creative Opportunity Gap (`S1..S6` + Galaxies):**
   - Tabulate exact organic call counts for every core organ (`V8 [heap:] reuse`, `read({ grep })`, `{{@...}}`, `@ping`, `// @patch`, `// @include`, `probe.*`, `refs`, `s1`, `lsp_validate({})`). For every zero/low-adoption organ, classify into `S1_UNAWARE..S6_GENUINE_INFERIORITY` AND 4-bucket owner (`capability / guidance / output / connectivity`), and identify the **top `>=3` missed creative multi-tool compositions** where chaining existing primitives would have collapsed turns or prevented a real bug.
5. **Gold Lens 5 — Hotfix-vs-General-System Filter (Anti-Overfitting Gate):**
   - Reject any proposed change that fails these 3 checks:
     1. *Zero scenario literals:* Hardcoding a single benchmark repository, staging directory, runner subcommand, or language-specific heredoc regex instead of a general structural/package rule.
     2. *Single structural owner (Gate 2):* Duplicating detection or parsing across two modules.
     3. *Earned complexity:* Expanding a `>500L` subsystem with `0/N` organic adoption before proving unforced pull.
6. **Gold Lens 6 — Byte-Verified Self-Autopsy & Independent Falsification:**
   - Never trust runner summaries or agent self-autopsies unverified against raw `.jsonl` and source bytes. Mandatory receipts: **(a)** unchanged source `.jsonl` SHA-256, **(b)** unprimed builder doubt-recall precision vs. actual hidden failures, and **(c)** mandatory **negative-delta `(c)`** and **missed-by-runners** reporting (zero reported warts invalidates the audit).

### B. The 4-Stage Adaptive Strategy Compiler & `0.0%` Golden-Turn Immunity Gate

All behavioral hooks live as declarative YAML strategies under `config/strategies/*.yaml`, mediated fleet-wide by the Central Single-Slot Hook Arbiter (`extensions/guidepin/hook-arbiter.ts`, `Symbol.for("pi.jeito.hookArbiter.v1")`), and MUST clear all four compilation stages before activation:

1. **Stage 1 — Static Lens-5 Linter (`scripts/eval/strategy-compiler.mjs`):**
   - Fails compilation on `<2` conjunctive signals in `when.all`, any scenario/benchmark/staging/host-path literal, missing `positive_signal`/`degradation_signal`, payload exceeding `120` tokens (`<=4` lines, `<=320` chars), Tier-2 confidence `< 0.90`, or `>8` active behavioral hooks fleet-wide.
2. **Stage 2 — `<5s` Deterministic `.jsonl` Corpus Replay (`0.0%` Golden-Turn Immunity Gate):**
   - Replays `SignalRingBuffer` + `SingleSlotHookArbiter` + `StrategyRuntime` across clean golden sessions and target inflection transcripts, asserting **`0 / N` (`0.0%`) false fires on clean golden turns**, **`<=1` hook fired per turn fleet-wide**, and verified early-inflection recall on target failure turns before emitting `extensions/guidepin/compiled-strategies.json`.
3. **Stage 3 — 3-Arm Counterfactual Frozen-Prefix Gate (`scripts/eval/l1-frozen-prefix-ab.mjs --strategy <yaml>`):**
   - Evaluates candidate strategies at frozen historical inflection prefixes across **Arm A (`Baseline`)**, **Arm B (equal-token `Sham`)**, and **Arm C (`Treatment`)** to prove real behavioral lift over length/salience placebo effects.
4. **Stage 4 — Out-of-Context Live Circuit Breaker & Boundary-Only Pruning:**
   - Logs fires/outcomes out-of-context to `~/.pi/navigation/telemetry/{strategy-events.jsonl,strategy-circuit-state.json}` (never inside the target repo or model context), computes rolling $\text{NetCausalLift} = P(\text{actedOn} \land \text{resolved}) - 3.0 \cdot P(\text{degraded})$, and automatically flips `active -> shadow_log` (`0` tokens injected) if $P(\text{degraded}) > 0.05$ (`>=10` fires) or $P(\text{actedOn}) < 0.35$ (`>=15` fires).
   - Resolved `customType: "jeito.strategy"` messages are pruned **only** at prefix-reset boundaries (`session_before_compact` / `compress` / model switch — **0% mid-run KV-cache invalidation**), while `guardCompaction` labels `jeito.*` notes `[HARNESS-NOTE, NOT USER PROMPT]` and un-splits steer-led `turnPrefixMessages`.

---

## 8. The 6 Discovery-Science Laws & Pushing Already-Working Organs (`3× -> 30×`)

All existing `L1/L2/L3` proof bars, Two-Stage Honest Self-Autopsy, Blind Breaker, 6-Lens Gold Standard, 4-Stage Strategy Compiler, and Maintainability/Erosion gates above remain 100% binding. On top of them, every research and evolution cycle obeys six discovery-science laws so we invent genuine breakthroughs instead of polishing mediocre local optima:

1. **Question Root Phenomena & Pit Risky Rival Hypotheses Against Idea #1 Before Pouring Concrete:**
   - Treat the first plausible explanation or design sketch as **Hypothesis #0**, never as the build plan. Before writing production code, articulate the deeper underlying cognitive or mechanical bottleneck and design at least one risky, non-obvious rival hypothesis that dissolves multiple constraints at once. Compare them honestly on real traces or probes before committing.
2. **Isolate Causal Variables (Zero Blind Multi-Feature Bundles):**
   - Never ship five coupled behavioral tweaks at once and guess which one moved the needle. Isolate one causal lever per experiment (capability vs. output representation vs. cross-organ connection vs. guidance) so every gain or regression has a crisp, attributable cause.
3. **Reject "Good Result for the Wrong Reason" & Protect Unpolished Early Prototypes With Real Causal Lift:**
   - A green run that succeeded by luck, brute-force retries, or a workaround is a false positive — reject it. Conversely, never prematurely kill a rough v0.1 prototype just because it has a minor edge-case bug when the raw `<thinking>` trace proves the core representation unlocked real comprehension lift. Separate *concept ceiling* from *v0.1 rough edges*.
4. **Exhaust a Lane Across Easy -> Hard -> Adversarial Boundary Cases Before Keeping or Killing It:**
   - One toy pass proves nothing; one weird edge-case failure shouldn't bury a strong mechanism. Push every candidate lane systematically from clean canonical inputs -> messy real-repo ambiguity -> hostile adversarial boundaries (huge files, stale hashes, dirty trees, missing tools, skipped steps) before making the final keep/kill call.
5. **Mine Surprising Transcript Anomalies & Failures to Birth New Unimagined Lanes:**
   - Treat unexpected agent detours, awkward workarounds, repeated boilerplate cells, and weird error recoveries in raw `.jsonl` transcripts as primary scientific data. The highest-leverage organs rarely come from feature checklists — they come from noticing a recurring surprise in real sessions and asking what missing primitive would make that entire class of struggle disappear.
6. **Stress Every Organ Across Skipped-Step / Off-Happy-Path Entries — & Run Blunt Multi-Agent Logical Debates on *Already-Working* Organs (`3× -> 30×`):**
   - Real users and cold agents rarely walk the textbook happy path. Test what happens when someone enters mid-workflow (editing before reading a governing ADR, creating a new file without checking unread helpers, calling a tool bare without a path, hitting a stack trace after already reading half the files).
   - Never declare an organ "done" just because it passes tests and feels `3×` better than a shell command. Periodically put **already-working** organs through blunt multi-agent logical sparring (pairing an Advocate/Owner with a Zoom-Out First-Principles Challenger) to ask: *What assumptions are holding this working organ at `3×` when a cleaner representation or tighter cross-organ handoff could push it to `30×`?*
