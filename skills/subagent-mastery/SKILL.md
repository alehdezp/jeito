---
name: subagent-mastery
description: "Coordinate host-agnostic persistent teammates (challenger, zone-<area>, research-lead), maintain versioned TeammateCapsule state in LEDGER.md, apply child-context role slimming, and recover continuity honestly across Herdr and T3 Code."
disable-model-invocation: false
---

# Host-Agnostic Persistent Teammates & Continuity

Stop spawning disposable cold-start strangers on every turn of a hard, multi-round undertaking. Treat delegation as a deliberate architectural choice between **inline work**, **1–2 persistent teammates**, and **cold zero-context judges**.

## 1. Choose the Right Execution Shape

| Shape | When to use it | When NOT to use it |
|---|---|---|
| **Inline** | The Resume Test passes (`prompt + git diff` is enough to resume cleanly), or the slice is a focused 1–3 file change provable in one bounded pass. | Multi-subsystem work with parallel write zones, heavy multi-turn design debate, or independent adversarial verification. |
| **1–2 Persistent Teammates** | At the start of a multi-round, multi-checkpoint, or multi-subsystem undertaking where shared memory across turns compounds quality. | Trivial one-shot edits where handoff overhead outweighs the work. |
| **Cold Zero-Context Spawn** | **Strictly** for blind Goldfish verification (`$egm-review` / cross-family adversarial audit that must not inherit your confirmation bias) or stateless embarrassingly parallel sweeps. | Ongoing feature design or iterative implementation where forgetting prior rejected premises causes regression loops. |

### Core Persistent Teammate Roles

Establish only the roles the undertaking genuinely requires (typically 1–2):

1. **`challenger`** — Sincere multi-turn logical sparring partner. Pushes back on weak premises, hidden races, second-order seams, and surface patches without seeking agreement. Never agrees out of politeness; challenges across checkpoints.
2. **`zone-<area>`** — Cohesive subsystem owner (e.g., `zone-shell`, `zone-storage`, `zone-websift-release`). Owns one strict, disjoint file/directory boundary across iterations and checkpoints so context compounds instead of resetting.
3. **`research-lead`** — Owns external specifications, versioned library docs, live web/X retrieval, and URL-provenance verification across turns.

### The Logical Sparring Pair (Major Architecture, Stack & Research Calls)

On open greenfield UX/product/architecture framing, tech-stack selection, hard multi-module plans, irreversible contracts, or 2-strike deadlocks where a single solo `<thinking>` stream risks rationalizing its first plausible `WHY`, open a **Flexible Multi-Turn Brainstorm Council** using `jeito`'s built-in persistent roles (`council-inventor` + `council-skeptic`, registered universally via the `jeito` role pack):

1. **Wave 1 — Blind Incompatible-Constraint Divergence:** Spawn `subagent({ name: "inv", agent: "council-inventor", persistent: true, fork: false, task })` and `subagent({ name: "skep", agent: "council-skeptic", persistent: true, fork: false, task })` in parallel with raw user intent and hard constraints (**zero parent sales pitch**).
2. **Wave 2+ — Uncounted Collision & Slogan-Smell Squeeze (Never Settle on Wave 1!):** Cross-examine their replies via parallel `subagent_send` (forbidding middle-splitting compromise). Whenever a `WHY` sounds crisp yet lacks a concrete `HOW`, trace one ugly concrete case (`state + concurrent/offline event / user pivot / failure -> outcome`) and poke back in cheap `<=250`-word turns — **never counting rounds** and **never delegating primary judgment** — until every surviving option names its exact **`HOW` (`trigger + input + output + failure boundary`)**, discarded rivals (`✕`) are explicit, and genuinely open founder trade-offs (`⑂`) remain transparent.

## 2. Host Adapters (Match the Loaded Runtime)

Inspect the active session's registered tools before calling any delegation API. Never assume tool names from another host or spawn raw nested `pi` CLI processes to fake missing delegation tools.

### Herdr (`pi-herdr-agents`)

- **Spawn a persistent teammate:** Call `subagent` with `persistent: true` (and `isolation: "worktree"` for code writers so each writer owns a clean branch/worktree from committed `HEAD`).
- **Continue across turns:** Send follow-ups, peer findings, and concrete byte pushback to the live teammate via `subagent_send`.
- **Reopen after pane exit:** Use `subagent_resume({ sessionPath, message })` to continue a persisted session file in a new pane. `subagent_resume` does **not** reattach a deleted worktree — state the current worktree path, branch, and `TeammateCapsule` explicitly in `message`.

### T3 Code (`mcp__t3-code__delegate_task`)

- **Discover once:** Call `orchestrator_capabilities` once per session to confirm available runtimes, models, and isolation modes.
- **Delegate & argue across turns:** Call `mcp__t3-code__delegate_task` (`isolation: "worktree"` for code writers) and continue across 2–4 short turns via `t3_thread_send` / the returned thread handle rather than prompt-and-forget.
- **Hard RPC guard:** **Never** launch async Herdr `subagent` background wakeups inside a T3 RPC thread — unsolicited post-turn wakeups trip T3's `PI_UNSOLICITED_ACTIVITY_ERROR` guard.

## 3. Versioned `TeammateCapsule` in `LEDGER.md`

Runtime handles expire; sessions move across worktrees or hosts (Herdr ↔ T3 Code). Persist one compact, versioned `TeammateCapsule` per active teammate inside your undertaking's shared `LEDGER.md` (or `.pi/goals/<intent>/LEDGER.md`) so any replacement or resumed teammate recovers real state without re-discovering dead-ends:

```yaml
# TeammateCapsule v1
role: zone-websift-release # challenger | zone-<area> | research-lead
zone:
  write:
    - extensions/websift/**
    - extensions/guidepin/**
  readOnly:
    - extensions/codeweave-pi/**
hypothesis: >
  Direct SSRF-guarded HTTP fast-path for application/json and YAML/OpenAPI specs
  prevents HTML readability mangling and preserves lossless .cache/web/ retention.
acceptedFacts:
  - "extensions/websift/tests/web-fetch.test.mjs:81 expects lossless GCF for <=5K JSON."
  - "encodeGcfRecords drops single records >inlineChars into omittedRecords: 1."
rejectedApproaches:
  - "Global HEAD probe before every webclaw call — breaks offline spawn-mocked unit tests."
openQuestions:
  - "Should download mode summarize large YAML specs using the same OpenAPI path index?"
sourceGeneration: "git:6893163c"
continuityHandle: "herdr:pane-3 / session:/path/to/session.jsonl" # optional; advisory only
```

### Keep Four Identities Separate

1. **Continuity handle:** Host-specific runtime ID (Herdr pane/agent ID or T3 thread handle). Advisory only; expiry does not erase work.
2. **Transcript:** Read-only output log for auditing. Never treat a transcript as a live resumable process.
3. **Persisted session:** Session `.jsonl` file reopenable via `subagent_resume` (or host thread resume), which may mint a new runtime handle.
4. **Durable `TeammateCapsule` (`LEDGER.md`):** Host-agnostic, version-stamped truth (`sourceGeneration` + accepted facts + rejected approaches). Survives handle expiry, worktree moves, and Herdr ↔ T3 host switches.

When recovering from an expired handle, seed the replacement with the latest `TeammateCapsule`, bump `sourceGeneration` to current `HEAD`, and explicitly disclose the continuity break.

## 4. Child-Context Role Slimming & Verbatim Handoffs

Bounded child spawns degrade when flooded with parent-only orchestration rituals, unrelated subsystem docs, or vague paraphrased asks. Slim the child's context deliberately while preserving exact intent:

1. **Verbatim user prompt:** Include the user's exact request — never a smoothed paraphrase that drops taste, urgency, or hard constraints.
2. **Active `TeammateCapsule`:** Pass the role's current `hypothesis`, `acceptedFacts`, `rejectedApproaches`, and `openQuestions`.
3. **Exact disjoint zone boundary:** Name exact writable paths and explicit forbidden paths (`Do NOT touch ...`) so parallel zone writers never collide.
4. **Relevant ADR clauses only:** Include only the 2–4 normative ADR/contract rules that govern this zone — not unrelated repo manuals.
5. **Role tool allowlist & Anti-Lenses:** Specify the tools appropriate for the role (e.g., read-only tools for `challenger` / blind Goldfish judge) and explicit **Drift Traps** (how NOT to think: e.g., *"Do not soften pushback to seek consensus; do not mock internal collaborators"*).
6. **Strip parent-only blocks:** Do not forward parent orchestration policies, unrelated sibling plans, or multi-session bookkeeping instructions to bounded workers.

### 6-Archetype Parent Prompting Matrix (Avoid Conclusion Leaks & Table Chopping)

Match your delegation prompt to the task archetype and pass zero-copy handles (`attach: ["prompt:last", "sa:builder"]` or `{{@sa:<slug>:L1..L60}}`) instead of pasting 100 lines of prose:

| Archetype | Must Include | Must Omit | Expected Return Shape |
|---|---|---|---|
| **Brainstorm / Invention** | Goal + hard constraints + *"treat sketch as Hypothesis #0; propose 2–3 competing mechanisms incl. subtraction"* | Preferred winner or premature file lists | Full mockups in `sa:<slug>` + `<=25L` `<brief>` naming boldest bet, kill-test & **Open Doubts** |
| **Deep Research** | Exact decision to unblock, date/scope bounds, primary-source bar | Leading thesis (*"find proof that X wins"*) | Evidence matrix + `<=25L` `<brief>` separating verified facts from gaps/conflicts |
| **Red-Team / Break** | Target artifact/diff handle (`{{@sa:...}}` / `diff:HEAD`) + invariants to break | Author rationale or *"check if this looks good"* | Repro table + `<=25L` `<brief>` ranked by severity + non-issues |
| **Architecture Proposal** | Non-negotiable constraints, seam boundaries, `>=2` competing options | Pre-baked file list or single-option framing | Option/seam matrix + `<=25L` `<brief>` with recommendation + falsifier |
| **Implementation** | Exact disjoint file scope, acceptance command, *"STOP on public contract fork"* | Unrelated history or 100L pasted diffs | Changed files + `L1/L2/L3` proof + `<=25L` `<brief>` naming **Open Doubts / Fragile Seams** |
| **Blind Validation** | Verbatim user prompt (`{{@prompt:last}}`) + target artifact/diff ONLY | Parent hypotheses, builder commentary, prior reviews | Pass/fail verdict per requirement + exact `path:line` defects (`<=25L` `<brief>`) |

### Zero-Burn Return Envelope & One-Shot Session Inspection

- **Auto-fold `>3.5 KB` inline replies:** Long inline `subagent_result` messages are saved intact at `sa:<slug>.md` and auto-folded into: (1) extracted `<brief>` (or table-safe lead summary `<=30L`, never slicing inside Markdown tables), (2) an intact **Section & Table Line-Map** (`read("sa:<slug>:Lstart..Lend")` / `{{@sa:<slug>:Lstart..Lend}}`), and (3) a **3-State Host Verification Receipt** (`[holds]` / `[does not hold]` / `[UNVERIFIED]` + `⚠ Note` if a report omitted Doubts/Fragile Seams).
- **One-shot early-framing check (never a poll loop):** For a long-running (`>60s`) child, use `sessions.peek(nameOrPath)` in `codemode` (`<15ms` 64 KB-tail check returning `{ status, elapsedSec, lastTool, mutatedFiles, recentThinkingSummary, recentErrors }`). Use `sessions.xray(nameOrPath)` post-run for clean 1-call extraction of `<thinking>` shifts, omitted caveats, tool errors, and mutated files.

## 5. Multi-Turn Cross-Examination, Zero-Praise Sparring & Independent Breaking

- **Uncounted cheap multi-turn sparring (never prompt-and-forget, never count rounds):** Even frontier models emit persuasive Turn-1 slogans that hide missing `HOW`s or smuggled premises. Seed brainstorm/review teammates (`council-inventor`, `council-skeptic`, `challenger`) with raw user intent and byte facts rather than your preferred conclusion, treat Wave 1 strictly as an opening hypothesis, and keep poking across as many cheap, focused turns (`subagent_send` / `subagent_resume` / `t3_thread_send`) as needed until every kept `WHY` carries a verified `HOW` that survives ugly edge cases.
- **Subagent claims are untrusted hypotheses, NEVER founder authority (`Honest Counter-Check`):** Standalone design, planning, research, and implementation helpers inherit `[Living Founder Intent]` + `[Helper Honesty Contract]` and end with `### Honest Counter-Check` (*1. Boldest alternative considered / almost cut, 2. Unverified assumption, 3. Break-case that flips this call*). Never adopt a helper's choice blindly as if the user decided it — inspect its `Honest Counter-Check` and challenge thin `why`s or prematurely pruned bold paths via `subagent_send` / `subagent_resume` before locking any decision.
- **Never praise concessions:** Complimenting a teammate for agreeing or conceding lowers next-turn epistemic resistance and trains sycophancy. Acknowledge verified facts neutrally and move straight to the next concrete falsifier or unresolved seam.
- **Symmetric anti-capitulation for bounded helpers:** Caller briefs are hypotheses, not gospel. Instruct helpers to verify every factual premise in real bytes, disagree directly with `path:line` proof when the brief is wrong, and never fold on a byte-verified claim under rhetorical pushback without counter-bytes or a failing probe.
- **Separate check-writing/breaking from building (`arena` or distinct model family):** A builder's first `"done"` is a claim, not proof — never trust `"All verified!"` in a worker summary. Inspect `git status`, `git diff`, and real gate outputs yourself, and use a distinct model family, an `arena` breaker, or a fresh zero-context blind reviewer (`$egm-review` with anonymized diffs, host contracts, and acceptance criteria) who did not author the implementation to write adversarial checks and break weak assumptions.

## 6. Six Real Orchestration Failures to Never Repeat

1. **Leaking Unverified Theories Into Evaluator Prompts:** Passing a suspected defect or preferred root cause into an evaluator/forensics prompt causes the subagent to rationalize a story instead of checking raw bytes (e.g., inventing a causal story for a file that was byte-identical across arms). Pass **only** verbatim task prompts, file paths, and neutral questions.
2. **Skipping Whole-System Challenge Before Dispatching Builders:** Never jump straight from a plausible diagnosis to `jeito-builder`. Run proposed prompt, textbook, hook, or tool changes through `.pi/agents/jeito-system-challenger.md` first to trace whole-ecosystem side effects (what raw bytes get hidden, how stopping depth shifts, whether prior `jeito` baselines regress, and whether bare `Stock Pi` could ever out-read the summary).
3. **Replacing Turn-by-Turn Transcript Reading With Aggregate Counter Scripts:** Subagent summaries and JSON metric tables (`turns`, `toolCounts`, `wireKB`) hide why an agent stopped digging or missed an invariant. Always inspect at least one complete transcript turn-by-turn (`Turn 1 → Turn N`) firsthand.
4. **Trusting Builder `<brief>` Summaries Without Reading `git diff` & Raw Stdout:** A green `<brief>` does not prove whole-system coherence. Inspect the actual `git diff` and execute live naive tool calls yourself before merging.
5. **Changing Multiple Ecosystem Layers Simultaneously Without Isolation:** Cutting `SYSTEM.md`, filtering `codemode-textbook.ts`, adding hooks, and altering `read`/`grep`/`refs` in one un-isolated batch makes it impossible to tell which change helped and which caused a regression. Isolate variables and compare against **both** prior `jeito` checkpoints and `Stock Pi`.
6. **Violating Model-Strength Boundaries:** Keep `antigravity/gemini-4-neon` (`high`) on exploration, invention, UX/prompt synthesis, and implementation; `antigravity/gemini-4-carbon` (`high`) strictly on `--both-orders` blind quality judging and narrow AST/security break-testing; and selective read-only/zero-code `antigravity/claude-opus-5-5` strictly on plain-English whole-system behavioral critique.
