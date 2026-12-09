---
name: architecture-deepen
description: "Reshape outgrown data structures, entanglements, and shallow wrappers into deep, cohesive systems — asking who owns state, whether the representation is wrong from the start, what scales O(N) across concurrent processes/agents, and whether an optimization's complexity tax is worth paying."
updated: "2026-12-09"
---

# Architecture Deepen & Whole-System Shape

Use when designing or evolving a multi-module system, when checkpoint/feature #2 or #3 strains an earlier representation, or when a subsystem has accumulated boolean flags, stringly-typed bags, shallow wrappers, or scattered callers. Goal: **solve the problem in the right system shape — never bolt patch #N onto an abstraction that was wrong from the start, and never launch an unasked 15-file rewrite without scoping first.**

## 1. Data Ownership, Closed Representations & Whole-System `O(N)` Physics (1 Pass — Never Guess)

Before writing a patch or refactor, inspect the real owners (`refs("path:Sym")`, `read("path::Sym")`, `git log -n 10 -- <file>`, `diff({ view: "seams" })`) and check two things:
- **1. Orthogonal Closed Representations Over Boolean Bags:** (*"All slop starts as bad data structures."*) If a domain models lifecycle or visibility via loose boolean flags (`isDraft`, `isEscalated`, `isSnoozed`, `isResolved`) or open `string`/`number` switches, separate independent axes into **orthogonal closed state machines / discriminated unions** (e.g., operational `status` distinct from `publication` visibility) where contradictory states cannot exist, and use flat early-return guard clauses.
- **2. Whole-System `O(N)` Process, Timer & Read-Back Physics:** Check beyond single-function syntax: ensure concurrent requests, SSE streams, workers, or subagents sharing a folder/host do not multiply child processes, language servers, watchers, or leaked `setInterval` timers `O(N)`, and validate/repair dirty or truncated persisted state on startup read-back.

## 2. Ousterhout Deep Modules & Capability-Monotonic Deletion

- **Deep modules over tiny-wrapper fragmentation:** A small, self-evident interface hiding real domain complexity beats 10 seven-line pass-through helpers forwarding identical arguments. Never shatter a cohesive function into shallow single-caller wrappers just to lower per-function line counts.
- **Capability-monotonic deletion:** Separate **protected surface** (UI controls, CSS tokens, public contracts, locks, rate limits, `timer.unref()`, `If-Match`) from **accidental internal plumbing** (pass-through wrappers, boolean flag bags, duplicate walkers). Delete accidental plumbing; never drop user-visible capabilities or safety guards.
- **Codebase & Instruction De-Bloating (Defeating Additive Cowardice):** Models default to keeping old layers, compatibility shims, unused flags, and duplicate docs "just in case." When asked to optimize, simplify, or remove bloat:
  1. **Prove live reachability first:** Use `refs`, `grep`, `git log`, and existing tests (or a cold agent file-walk for instruction trees) to separate actually-used contracts from dead/redundant layers.
  2. **Lock real behavioral promises before cutting:** Ensure black-box behavioral tests cover the real user/caller contract (without mocking internal helpers you are about to delete).
  3. **Delete decisively in one coherent pass:** Collapse pass-through adapters, merge duplicate authorities into one clear owner, and delete dead flags/helpers/docs completely instead of settling for timid 10-line cosmetic tidy-ups.
## 3. 2-way dialectical CoW contrast (`subagent` / `tx.fork`)

On consequential module boundaries, do not settle for your first clean-looking design. Run a **2-way dialectical contrast** (parallel read-only subagents via `subagent` in Herdr Pi or `mcp__t3-code__delegate_task` in T3 Code — never async Herdr wakeups inside T3 — or `tx.fork` CoW shootout):

1. **Agent α — Surface-Locked Plumbing Collapser:** Aggressively shrinks internal flags, branches, pass-through wrappers, and single-use indirection while strictly preserving 100% of user-visible UI controls, CSS tokens, and operational guards. Shows exact signatures and deleted plumbing.
2. **Agent β — Contention & Invariant Realist:** Attacks Agent α's design across shared SQLite/locks/timers/wire seams, concurrency/retry races, error propagation, and caller invariants — surfacing every second-order breakage α would trigger under real load.

Give both agents the same Turn-1 blast-radius map, the locked surface inventory, and explicit **Drift Traps** (no speculative future backends, no `?.() ?? fallback` production pollution for lazy test mocks, no new files unless they delete more plumbing than they add).

Synthesize the surviving minimal design that passes β's contention attacks while keeping α's plumbing compression. Present `➡️ Recommendation A vs. B` with a concrete witness before mutating when external contracts or user-facing flows change.

## 4. Surgical execution & mechanical boundary check

Implement the chosen design atomically:
- Collapse superseded wrappers, dead flags, and mock-heavy wiring tests in the same edit pass.
- Prefer explicit composition and discriminated unions over boolean-prop soup.
- Verify mechanically before claiming readiness:
  - zero LSP / typecheck errors on all touched files and callers;
  - zero new circular dependencies (`refs({ target, cycles: true })`);
  - `diff({ view: "seams" })` confirms zero `[split-brain-impl]` or `[UNREQUESTED CAPABILITY/GUARD DROP]` regressions;
  - focused behavioral tests cover public contracts and real failure modes.

## 5. Counterfactual `TRIM` check (before claiming done)

Before declaring a multi-turn refactor complete, run a fast counterfactual `TRIM` pass over your diff:
- Inspect every added hunk, helper, flag, and fallback branch: *"If this hunk or helper were dropped or inlined right now, which real test or invariant would fail?"*
- Prune exploratory scaffolding, dead debug flags, and single-use wrappers that merely shifted complexity sideways (`E10_inlined` check) instead of removing it.
- Report any intentional limits plainly with exact `path:line` evidence and proof level (`L1`/`L2`/`L3`).
