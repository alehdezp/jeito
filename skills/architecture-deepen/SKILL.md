---
name: architecture-deepen
description: Deepen shallow or entangled modules via churn/coupling scoping, Ousterhout deep-module and deletion tests, 2-way dialectical CoW contrast (Surface-Locked Plumbing Collapser vs. Contention & Invariant Realist), mechanical boundary verification, and a Counterfactual TRIM check.
updated: "2026-11-30 21Z"
---

# Architecture Deepen

Use when a subsystem has accumulated shallow wrappers, scattered callers, boolean-flag drift, or repeated bug fixes across coupled files. Goal: replace leaky indirection with fewer, deeper modules whose callers barely have to think — without bulldozing user-visible capabilities or safety guards.

## 1. Hot-spot scoping (1 `codemode` pass — never guess)

Before proposing any refactor, map the real friction in one `codemode` pass:
- **Churn:** inspect recent commit frequency per file (`git log --since="90 days ago" --name-only --pretty=format:`) to find files edited together repeatedly.
- **Coupling & blast radius:** run `refs("path:Sym")`, `read("path::Sym")`, and `diff({ view: "seams" })` to map every external caller, shared type, re-export seam, and implicit coupling.
- **Lock the preserved surface first:** write down the exact caller-visible contracts, UI controls, CSS tokens, and operational guards (`timer.unref()`, rate limits, locks, `If-Match`) that MUST survive untouched.

## 2. Ousterhout deep-module & capability-monotonic deletion test

Evaluate every file and abstraction inside the hot spot against two rules:
- **Deep module test:** a small, self-evident public surface hiding real complexity (state, retries, parsing, invariants) beats a chain of thin layers that mirror each other's parameters. Pull leaked coordination behind one real owner.
- **Capability-monotonic deletion test:** separate **protected surface** (UI controls, CSS tokens, public contracts, operational/security guards) from **accidental internal plumbing** (pass-through wrappers, compatibility adapters, boolean flag bags, duplicate helpers). Delete only accidental plumbing — never bulldoze working UI or safety guards to shrink LOC.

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
