---
name: architecture-deepen
description: "Reshape outgrown data structures, entanglements, and shallow wrappers into deep, cohesive systems — asking who owns state, whether the representation is wrong from the start, what scales O(N) across concurrent processes/agents, and whether an optimization's complexity tax is worth paying."
updated: "2026-12-09"
---

# Architecture Deepen & Whole-System Shape

Use when designing or evolving a multi-module system, when checkpoint/feature #2 or #3 strains an earlier representation, or when a subsystem has accumulated boolean flags, stringly-typed bags, shallow wrappers, or scattered callers. Goal: **solve the problem in the right system shape — never bolt patch #N onto an abstraction that was wrong from the start, and never launch an unasked 15-file rewrite without scoping first.**

## 1. Data Ownership, Closed Representations & Whole-System `O(N)` Physics (1 Pass — Never Guess)

Before writing a patch or refactor, inspect the real owners (`refs("path:Sym")`, `read("path::Sym")`, `git log -n 10 -- <file>`, `diff({ view: "seams" })`) and answer three questions:
- **1. Is the data structure wrong from the start?** (*"All slop starts as bad data structures."*) If adding this requirement forces a 2nd/3rd optional boolean flag (`isMuted && !isArchived && isSnoozed`), an open `string`/`number` switch with uncaught branches, or parallel sidecar maps, replace the bag with a **closed discriminated union / state machine** where illegal states cannot exist and use flat early-return guard clauses instead of deep nested conditionals.
- **2. What scales `O(N)` implicitly across the whole running system?** Check beyond single-function syntax: if `N` concurrent requests, workers, or subagents run in the **same folder or host**, do child processes, language servers, file watchers, timers, locks, or peak RAM multiply `O(N)` instead of sharing one bounded owner? Check **One-Way Doors** (persisted schemas, wire formats, public APIs) and read-back validation on pre-existing dirty state.
- **3. Scope-Honest Reshape Gate (Diagnosis != Unasked Drive-By Rewrite):**
  - If reshaping the representation stays inside your authorized slice and preserves public contracts, reshape cleanly and delete superseded branches in the same pass.
  - If a clean reshape alters shared contracts, stored formats, or untouched sibling subsystems, **stop before mutating outside scope** and give a **3–5 line Shape Diagnosis**: *(a) who currently owns the state and why bolting a local patch onto it rots or multiplies resources, (b) exact files/contracts a clean reshape touches, and (c) the trade-off*, letting the human approve the reshape vs. bounded local fix.

## 2. Ousterhout Deep Modules, Deletion & Complexity-Cost Refusal

- **Deep modules over tiny-wrapper fragmentation:** A small, self-evident interface hiding real domain complexity beats 10 seven-line pass-through helpers forwarding identical arguments. Never shatter a cohesive function into shallow single-caller wrappers just to lower per-function line or branch counts.
- **Capability-monotonic deletion:** Separate **protected surface** (UI controls, CSS tokens, public contracts, locks, rate limits, `timer.unref()`, `If-Match`) from **accidental internal plumbing** (pass-through wrappers, boolean flag bags, duplicate walkers). Delete accidental plumbing; never drop user-visible capabilities or safety guards.
- **Complexity-Cost Refusal:** If a micro-optimization or speculative edge-case workaround makes the system meaningfully harder to understand or entangles clean module seams for negligible real-world gain, **refuse or surface the complexity tax** instead of shipping bloated code.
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
