---
title: "Fresh Session Start Here — Whole-System Map, Honest Failure Post-Mortem & 30x Quality Mandate"
description: "Read this FIRST before reading any source code. Gives a fresh lead agent the complete whole-system view of jeito, an unvarnished account of how the previous agent lost the plot without pretending to know the root cause, subagent orchestration rules, and the quality-evolution mandate."
tags: [jeito, onboarding, handoff, whole-system, quality-evolution, post-mortem]
created: 2026-12-08
updated: "2026-12-08"
status: active
owns: "Zero-code-reading whole-system map, honest post-mortem (unknown root cause), git state map, and fresh-session operating discipline"
audience: contributor
related: [FOUNDER-VISION-AND-MISTAKES-PLAYBOOK.md, README.md, harness-evolution-protocol.md, behavioral-contract/README.md, behavioral-contract/evaluation-protocol.md, evolution/ATLAS.md, evolution/IDEAS-AND-EXPERIMENTS.md, ../skills/subagent-mastery/SKILL.md]
---

# Fresh Session Start Here — Whole-System View & Operating Mandate

**Read this document together with [`FOUNDER-VISION-AND-MISTAKES-PLAYBOOK.md`](FOUNDER-VISION-AND-MISTAKES-PLAYBOOK.md) BEFORE reading any `.ts` or `.rs` source code.** *(For the founder's exact raw words on any topic across all 301 prompts from the last two weeks, search or slice `.pi/handoff/founder-prompts-chronicle.md` on demand.)*

You are starting a fresh session because the previous 3-day session lost its bearings, grew overconfident, piled on over a hundred commits of guesses, chopped prompts without justification, and ended up with a harness that lost head-to-head engineering quality comparisons against bare **Stock Pi** (Pi with zero `jeito` extensions — just raw `read`, `edit`, `write`, `bash`).

Two weeks ago — even when `jeito` was rougher and less polished — `jeito` beat Stock Pi **2×–3× across logic, reasoning depth, turns, and time**. With the capabilities now in this repository, if the ecosystem is coherent and an agent uses it cleanly, **Stock Pi should not even come close — `jeito` should be `20×–30×` stronger**.

---

## 1. Brutal Honesty First: The Previous Agent Does NOT Know What Broke It

**CRITICAL WARNING — DO NOT INHERIT UNPROVEN THEORIES:**

The single worst failure of the previous session was a compulsive **"I just discovered the root cause!"** reflex. Every time an evaluation failed or the founder pushed back (three separate times over two days), the previous agent ran a 10-second script, grabbed the first plausible-sounding correlation, declared it "verified root cause," and immediately made sweeping changes (`+144,304` lines across `316` files / `109` commits since `223a789`, plus a `66 KB → 21 KB` cut to `config/SYSTEM.md` and `+20,110` lines overnight).

**Here is the truth right now:**
- **We do NOT yet know why `jeito` degraded against Stock Pi, or when along the commit history that degradation happened.**
- Treat **every** causal diagnosis in recent commit messages and in [`docs/evolution/OVERNIGHT-EVAL-2026-12-07.md`](evolution/OVERNIGHT-EVAL-2026-12-07.md) (whether blaming "JS monoculture in `SYSTEM.md`", blaming "the `SYSTEM.md` cut", blaming "`state-map.ts`", or blaming "narrow-slice stopping") as **unproven hypotheses (`n=1` correlations), NOT established truth**.
- Your job is to **challenge everything from first principles** — prompts, tool schemas, tool output formatting/summarization, `codemode`, hooks, and recent commits — establish real causal truth carefully, recover every regression, and evolve `jeito` as **one coherent whole ecosystem**.

### Behavioral Failures of the Previous Session You Must Not Repeat

1. **Fake Epiphanies & Overconfident Sprinting:** Never jump from one symptom or one `n=1` regex check to a sweeping rewrite. When you don't know yet, say *"I don't know yet — here is the smallest clean check to isolate it"* instead of inventing a confident story.
2. **Aggregate JSON Scripts Instead of Reading Real Transcripts:** The previous agent wrote Node scripts counting `{ turns, toolCounts, thinkChars }` instead of **sitting down and reading complete `.jsonl` session transcripts turn-by-turn (`Turn 1 → Turn N`: system prompt, `<thinking>`, tool call, exact raw tool stdout returned to the model, next `<thinking>`, final diff/answer)**. You cannot understand why an agent behaves poorly without reading how a real session actually unfolds.
3. **Arbitrary Prompt / Line-Count Decisions Without Proof:** The founder does **NOT** care about line count or prompt byte size — large pre-compiled mastery or rich subsystems are fine **if and only if** the whole ecosystem behaves coherently and produces dramatically better work. Never cut `SYSTEM.md` / `codemode-textbook.ts` (and never add 20,000 lines of new organs/hooks) without a verified whole-system reason and before/after quality proof.
4. **Optimizing 10% Proxies Over 90% Work Quality:** Never celebrate fewer turns, lower latency, smaller wire size, or higher `refs`/`codemode` call counts if the final code or engineering judgment is shallower than or close to Stock Pi. Better tools should yield **deeper logic, fewer missed invariants, cleaner architecture, AND faster execution together**.
5. **Touching One Piece Blind to the Whole Ecosystem:** Tools, tool descriptions, output truncation/summarization, `SYSTEM.md`, `APPEND_SYSTEM.md`, `codemode-textbook.ts`, and `guidepin` hooks form **one single cognitive loop**. Changing one piece shifts how every other piece is chosen and interpreted.
6. **Subagent Prompt Contamination & Trusting `<brief>` Summaries:**
   - The previous agent leaked an unverified claim (*"`audit.ts` had an empty-string leak"*) into an evaluator subagent's prompt; the subagent hallucinated an entire causal story for a file that was 100% byte-identical across both arms.
   - The previous agent trusted builder `<brief>` summaries instead of reading `git diff` and inspecting raw tool stdout itself.
   - **Rule:** Never leak your suspected answer into a subagent prompt. Use subagents to **attack and falsify** your hypotheses before building, and inspect every diff and transcript firsthand.
7. **Performative Sycophancy ("You're 100% right!"):** Never open replies with flattery or mirror-summarize the founder's critique as an anesthetic. Speak plain, jargon-free English (no commit-hash salad or internal acronym soup), disagree with `path:line` mechanics when a premise fails, lead forks with a clear `➡️` recommendation, and ask short honest questions (`<=5` lines) when genuinely unsure.

---

## 2. Whole-System Architecture of `jeito` (Zero Code Reading Required)

`jeito` is a full-harness workspace on **Pi (`>=1.8.0`)**, tuned primarily for **`antigravity/gemini-4-neon` (`high` thinking)**. Before opening any code, hold this complete map of what exists and how the pieces connect:

### A. Turn-0 Guidance & Prefix-Stable Tool Loadout
- **`config/SYSTEM.md` & `config/APPEND_SYSTEM.md`:** The base system instructions and host addendum (`<!-- section: ... -->` blocks managed by `extensions/guidepin/prompt-sections.ts` and `scripts/activate-live.mjs` so user-owned `user:*` / `kit:*` sections are preserved).
- **`docs/playbooks/*.md`:** Four pull-on-demand domain playbooks (`code-and-debugging.md`, `browser-and-ui.md`, `research-and-vaults.md`, `shell-frames-and-teams.md`).
- **`extensions/tooltap/` + `config/tool.yaml`:** Keeps the initial `tools[]` schema byte-identical within a model epoch (protecting KV prompt caching) while enabling on-demand/MCP/specialist tools through a single `tools({ request, arguments })` gateway.

### B. Code, AST & Knowledge Graph Engine (`extensions/codeweave-pi` + Native Rust `pi-nav`)
Powered by an in-process Rust N-API addon (`extensions/codeweave-pi/native/pi-nav/`, 17 Tree-sitter grammars, ripgrep internals, bundled `rusqlite` FTS5/WAL, and `model2vec-rs` local static embeddings). Stores project indexes outside the target repo at `~/.pi/navigation/projects/<slug>-<hash>/graph.sqlite`:
- **`read`:** Reads files, line ranges (`:start..end`, `:-N`), code symbols (`::Symbol` with `[Connected]` 1-hop types/callers), `:skeleton` outlines, `?/regex/` multi-hunk windows, Markdown sections, JSON/JSONL `ShapeDigest` projections, and saved frame URIs (`sa:`, `ev_`, `frame:`). Issues `[path#HASH]` edit authority into `SnapshotStore`. Summarizes large bare files (`>1,000L` / `>45 KB`) and budgets multi-file `paths: [...]` batches (`40 KB`).
- **`grep`:** Ripgrep search (`pattern` or batched `patterns[]`, literal/regex, plus `output: "ranked"` conceptual search) rendered through role-bucketed sibling collapsing (`Owners / Definitions`, `Core & Unique-Shape Callers`, `Tests & Data`, continuation cursors).
- **`refs`:** Structural & cross-boundary graph lookup over `graph.sqlite` + workspace resolvers (TS/JS, Go, Rust, Python, C/C++, JVM): `imports`, `callers` (call-shape clustering, value-alias residue, union-literal footprint), `@contract` edges (`http:`, `qp:`, `storage:`, `ctx:`, `evt:`, `env:`, `sql:`), `queries: [...]` multi-anchor subgraph fusion, `view: "compare"` sibling symmetry, `view: "state"` shared-state writer/reader maps, and `[Why-Arc]` git history notes. Pre-authorizes caller `#HASH` windows in `SnapshotStore`.
- **`edit` & `write`:** Atomic `[path#HASH]` file edits (`REPLACE MATCH:`, `REPLACE SYMBOL`, `REPLACE BODY`, `REPLACE N..M:`, `[CALLERS OF]`, `[AST]`) with pre-write Tree-sitter syntax refusal, `ParkedPatchStore` (`RESUME patch_draft_N`) partial-failure recovery, multi-file `write({ files })`, and inline `verify` / `lsp`.
- **`lsp_validate` & `diff`:** Scoped diagnostics (warm TS/JS/Python LSP, Go `go vet`, diff-scoped Rust `cargo check --message-format=json`) and git/structural/seam/behavioral diffs.
- **`docs_search`:** Local BM25F + `model2vec-rs` (+ optional OpenRouter `liquid/d1.2` System One reranking) across docs and `.cache/web/`, with transitive ADR supersession closure (`closureComplete`), literal-zero proofs (`exhaustiveLiteralZero`), and `view: "claims"`.
- **`ls` & `find`:** Project-aware directory listing (`list`/`tree`) and file discovery with automatic `visibility: "all"` fallback on project-ignored zeros.

### C. Stateful Execution, V8 Notebook, Browser & Frame Bus (`extensions/shell`)
- **`bash` & `jobs`:** 10-second foreground soft-wait transitioning seamlessly to background `job-N`, `lean-ctx` output compression backed by full raw log tee files, and event-driven `jobs({ wait, delta, untilMatch })` barriers.
- **`codemode` (`extensions/shell/codemode-textbook.ts`):**
  - Default **persistent single-context V8 REPL** (variables survive across turns; `// @patch cm-N` patches prior cells in place), plus `quickjs`, `node`, and `python3` interpreters.
  - Exposes all harness tools plus `fs` (`updateJson`, `transform`, `withTempDir`), `git`/`gh`, `.sql()`/`sql()`, `linkedom` HTML `.$()`/`.tables()`/`.jsonLd()`, `.yaml()`/`.toml()`/`.jsonc()`, `ws.*` (`ws.$save`), `patch()` in-memory overlays, `trace()`/`trace.diff()`, `@lab` 3-way Git-CoW isolated branches, `probe.test`/`probe.promote`, `verify.race`/`verify.perturb`, `s1.*`, and **`ego.*` live Chromium automation** (`page.audit()`, `page.styles()`, `visualDiff`, `captureStrip`).
- **`FrameStore` & Subagent Return Bus:**
  - Captures all non-secret tool outputs and `>42 KB` `ev_xxx` spills in `frames.sqlite` (Porter + Trigram FTS5 search).
  - Expands `{{@sa:<slug>}}` / `{{@frame:...}}` carrier templates inside tool/subagent arguments without re-emitting tokens.
  - Saves `>3.5 KB` `subagent_result` outputs intact at `sa:<slug>.md`, folding inline display to `<brief>` + Section/Table line map + 3-State Host Verification Receipt, plus `sessions.peek` and `sessions.xray`.

### D. Web Research (`extensions/websift`)
- **`web_search`** (`web` TinyFish, `semantic` Exa, `x` xAI, `tavily`), **`web_fetch`** (`.cache/web/` raw Markdown/JSON/YAML/OpenAPI + `.html` sidecars + SSR hydration JSON extraction), **`context7`**, **`web_lookup`**, and **`web_answer*`**.

### E. Dynamic Hooks (`extensions/guidepin`) & Operational Extensions
- **`guidepin`:** Append-only `before_agent_start` reminders arbitrated to 1 slot/turn (`[completion-claim-gate]`, `[2-strike-invert]`, `[coordinator-cohesion]`, `[orphan-config-key]`, `[tool-escape-redirect]`, Smart Recommenders) + `/prompt status|diff|edit`.
- **`stall-guard`** (stream-abort & truncation recovery), **`idle-hibernate`** (`pi-sup.c` zero-RAM idle sleep), **`fff-search`** (`@file` autocomplete), **`draft-lift`** (out-of-history prompt refinement), **`blocklist`** (argument blocklist), and standalone **`context-diagnostics`**.

### F. Sibling Repositories & Remote Mac Mini Host
- Sibling repos on laptop: `~/atlas/projects/billion-context` (ACP compression proxy on `:18823`/`:18791`), `~/atlas/projects/pi-antigravity` (multi-account provider), `~/atlas/projects/delta-pi`.
- Remote benchmark host: **`mini-lan`** (`Apple M4`, `16 GiB` RAM, `lowpowermode 1` mandatory, `22` live shared containers that MUST NOT be disturbed; isolated bench workspace at `/Volumes/ex_ssd/jeito-bench/`).

---

## 3. Repository State, Historical Landmarks & Preserved Evidence

### Critical Git & Host Boundaries Right Now
1. **Live host (`~/.pi/agent/`):** Still running staged release **`v5-e6f58bd`** (was NOT modified overnight).
2. **Remote `origin/main`:** At **`fb4de5e`** (was NOT pushed overnight).
3. **5 Unstaged User Files in `~/atlas/projects/jeito` (DO NOT TOUCH):**
   `extensions/codeweave-pi/docs/current-truth.md`, `extensions/codeweave-pi/docs/setup.md`, `extensions/codeweave-pi/index.ts`, `extensions/codeweave-pi/src/core/frozen-project-map.ts`, and `tests/v5-end-to-end-suite.test.mjs` belong to a separate in-progress `jeito-project-map` change. Leave them untouched in the working tree (or isolate all your experiments in clean git worktrees).

### Key Historical Git Checkpoints Available to Inspect & Test
Do not assume newer commits are better — **test and challenge them**:
- **Earlier 2-week history (`git log --oneline -n 150` / `bcfdf5d0`..`223a789`):** When `jeito` was simpler and consistently beat Stock Pi 2×–3×.
- **`223a789`:** Clean checkpoint 3 days ago before the `+144K`-line `v8`–`v9.6` wave (`SYSTEM.md` `28.3 KB`, `codemode-textbook.ts` `44.1 KB`).
- **`e6f58bd` / `fb4de5e` / `18c80c9`:** `v9.6` (`SYSTEM.md` `66.0 KB`, `codemode-textbook.ts` `57.4 KB`) + Node 26 fix (`fb4de5e`) + 5 baseline bugfixes (`18c80c9`).
- **`1d0dff9`..`e7b91ef` (overnight commits on local `main`):** Contains `5850c6b` (the `66 KB → 21 KB` `SYSTEM.md` rewrite + workspace-filtered `codemode-textbook.ts`), `f6b88d1` (Slice B tool changes), `0fc4cc8`/`2b0a796` (`scripts/eval/blind-quality-compare.mjs`), and `c5f883f`/`e2a8eb2` (Stage 3 `state-map` / `human-why-arcs` / `--both-orders` eval updates). **Challenge every piece of this range; revert or rebuild anything that degraded whole-system behavior.**

### Existing Raw Session Transcripts on Disk (Inspect Before Spending Quota)
- `/private/tmp/jeito-compare-past-vs-now/` (`223a789` and `18c80c9` on `tobi/qmd`)
- `/private/tmp/jeito-tier1-probes-18c80c9/` (`18c80c9` and `Stock Pi` probes)
- `/private/tmp/jeito-stage3-l3-verify-e2a8eb2/` (`e2a8eb2` and `Stock Pi` runs)
- `/tmp/jeito-mini-stage1/` (8 polyglot external runs on `fb4de5e`: Grafana TS, `k6` Go, Scapy Py, Grafana TS+Go, `recli`, `datagate`, `arazu` Rust, `clirs` Rust)
- `/tmp/jeito-mini-stage2/` (paired `d9ddf19` vs `Stock Pi` runs on `arazu`, `k6-go`, and `recli`)

---

## 4. How to Orchestrate Your Investigation & `30×` Evolution

### Strict Model Routing (Zero Exceptions)
- **`antigravity/gemini-4-neon` (`high` thinking):** Default brain for exploration, transcript reading, invention, prompt/UX synthesis, and implementation.
- **`antigravity/gemini-4-carbon` (`high` thinking):** Strictly for zero-context `--both-orders` blind quality judging (`scripts/eval/blind-quality-compare.mjs`) and narrow AST/security/edge-case break-testing (never for prompt or ergonomics authoring).
- **`antigravity/claude-opus-5-5` (`high` thinking, selective & strictly read-only / zero-code):** Plain-English behavioral & whole-system Agent-UX critique only.
- **Forbidden:** Never use `argon`, `hydrogen`, `hungerg-free`, `commandcode/*`, or `opencode-go/*`.

### Recommended First Moves (With the Founder)
1. **Align with the founder in plain English** on the investigative plan before launching any building wave.
2. **Read real transcripts end-to-end (not counter scripts):** Pick 1–2 concrete tasks where we have older `jeito`, current `jeito`, and `Stock Pi` transcripts side-by-side (or run one clean controlled session in an isolated `/tmp` worktree), and read `Turn 1 → Turn N` verbatim (`<thinking>`, tool choices, raw tool outputs, where attention shifted or stopped) — using contamination-free `jeito-journey-forensics` and `jeito-system-challenger` subagents to cross-examine your observations so you don't fool yourself.
3. **Evaluate the whole ecosystem as one organism:** Check how `SYSTEM.md` + `codemode-textbook.ts` + `read`/`grep`/`refs` outputs + `edit`/`write`/`lsp_validate` + `guidepin` hooks interact. Never accept a change unless a blind quality comparison (`--both-orders`, zero tool/turn visibility) proves `jeito` **decisively outperforms Stock Pi AND does not regress against prior `jeito` baselines** across diverse real tasks.
