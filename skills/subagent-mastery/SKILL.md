---
name: subagent-mastery
description: "Orchestrate high-altitude cross-family councils (complexity-gated, never default), delta-resumed zone specialists (team.assign + Rot Valve), cold Goldfish breakers, and shared-folder O(N) resource discipline across Herdr and T3 Code without losing Whole-Session intent."
disable-model-invocation: false
updated: "2026-12-09"
---

# Subagent Mastery — Strict Cognitive Altitude, Delta-Resumed Specialists & Zero Intent Drift

Never delegate primary judgment, never run councils by default on routine tasks, and never treat a `<subagent_report>` as founder authority. Separate **four distinct cognitive altitudes**:

## 1. Four Cognitive Altitudes & Shared-Folder `O(N)` Resource Physics

| Altitude | Role & Tools | When to Use | Hard Boundaries |
|---|---|---|---|
| **1. Main Lead (You)** | Full suite | Owns **Whole-Session Mission**, spikes bold theses first, promotes helper *claims* to *decisions* only after byte checks. | Never collapse onto only the last message or domesticate bold ideas into mushy compromises. |
| **2. Complexity-Gated Council** | `council.spar(..., { crossFamily: true })` (`Neon × Opus 5.5`) or `council-inventor` + `council-skeptic` | **Only** when user asks, on post-Goldfish surprises, or when **lock-in is high and no cheap physical oracle settles competing worldviews** (company/product genesis, pre-code UX/stack/data-model bets, regime-shift research, GTM). | Form `>=120`ch `myHypothesis` FIRST. **Strict high altitude:** council peers NEVER bulk-edit repo files or recursively spawn sub-workers (`spawning: false`). |
| **3. Zone Specialists** | `team.assign({ zone, task })` / `subagent_resume` / `subagent_send` | Multi-iteration subsystem implementation (`zone-storage`, `zone-ui`) where deep 15-file mental models compound across turns. | Automatically receives `[External Workspace Delta Since Your Last Turn]` (dirty working-tree hashes) and auto-evicts via the **Rot Valve** after `>=2` failed verifications, `>=3` resumes, or `pivot: true`. |
| **4. Cold Goldfish Breakers** | `subagent({ name: "goldfish-breaker", noIntent: true })` | Blind outcome/contract/UX breaking after implementation (`0` author confirmation bias). | Receives outcome contracts + live app/diff ONLY — never builder excuses. Feed real counterexamples back via `council.reaudit({ builtSummary, counterexample })`. |

- **Shared-Folder `O(N)` Resource Discipline:** Spawning multiple heavy writer/compiler/LSP agents simultaneously inside the **same directory** multiplies language servers, file watchers, CPU, and peak RAM `O(N)`. Use read-only tools for scouts/councils, isolate parallel writers in distinct Git worktrees (`worktree: { branch }`), and prefer resuming 1–2 zone specialists (`team.assign`) over spraying 6 cold processes into one checkout.

## 2. Host Adapters (Match the Loaded Runtime)

Inspect registered tools before calling any delegation API; never spawn raw nested `pi` CLI processes to fake missing orchestration tools.

### Herdr (`pi-herdr-agents`)
- **Persistent or zone-resumed specialist:** Use `team.assign({ zone, task })` in `codemode` (auto-computing `[External Workspace Delta]` and Rot-Valve eviction) or `subagent` (`persistent: true`, `worktree: { branch }` for parallel writers) -> `subagent_send` / `subagent_resume`. Stop finished persistent specialists cleanly via `subagent_stop` so idle timers do not fire after completion.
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
