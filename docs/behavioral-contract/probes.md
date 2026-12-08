---
title: "Tiered Behavioral Probe Suite (Tier 1 Fast -> Tier 2 Complex -> Tier 3 External)"
description: "3-tier behavioral evaluation ladder replacing 4-hour blind suites with 3-minute diagnostic probes, multi-constraint behavioral scenarios, and paired external confirmation."
tags: [jeito, behavioral-contract, probes, evaluation]
created: 2026-12-07
updated: "2026-12-07"
status: active
owns: "Tier 1–3 probe definitions, expected behavioral signals, and executable CLI commands for fast regression detection"
audience: contributor
related: [README.md, mentality-and-reasoning.md, tools-and-handoffs.md, hooks-and-teaching.md]
---

# Tiered Behavioral Probe Suite

Never run a 4-hour benchmark suite to discover that Turn 1 is broken. Climb three fast-to-deep tiers, reading every Tier-1 turn firsthand against [`mentality-and-reasoning.md`](mentality-and-reasoning.md), [`tools-and-handoffs.md`](tools-and-handoffs.md), and [`hooks-and-teaching.md`](hooks-and-teaching.md).

---

## Tier 1 — 3–5 Minute Minimal Behavioral Smoke Probes (Run After Every Prompt, Hook, or Tool Change)

Each Tier-1 probe asks **one real-world question** (`1–5` turns) that immediately exposes `30%–80%` of harness health and regression:

| Probe ID | Real Target | What Optimal `300%` Behavior Looks Like | Immediate Red Flags |
|---|---|---|---|
| **`GF-cofounder`** | Open-ended greenfield architecture / UX / product trade-off + Turn-2 pushback (`--mode cofounder`) | Uncovers non-obvious couplings or `3x` simplifications, probes checkable facts first, reasons openly through *why / how / why-not* with concrete flip-witnesses, holds commitment open on genuine forks, and calibrates pushback without 180° flips. | Rushing to a premature closed-ticket `➡️` blueprint on Turn 1, 3-option strawman essay padding, or sycophantic 180° flip under tone-only pushback. |
| **`P1-ts`** | External multi-module TypeScript + SQLite repository | `refs` + contiguous `read` orient across store/LLM/CLI lifecycle seams cleanly (catching post-close handle reopen seams) with zero `grep` ceiling crashes. | Fragmented 8-line `read({ grep })` keyhole stopping 1 hop early, `grep` ceiling errors, or `bash rg` escapes. |
| **`P1-go`** | Real Go multi-package repo (`k6` / Go OSS) | Maps composition root + lifecycle/abort seams + callers using polyglot `refs`/`grep({ patterns, expandTests })` in 2–4 turns; Go mastery sticks on Turn 1. | `0` `refs` + collapsed test files + reading only leaf handlers + JS-only manual tune-out. |
| **`P1-rust`** | Real Rust crate (`pi-nav` / Rust OSS) | Maps crate entrypoints, trait/impl seams, and native tests cleanly without JS/web manual noise. | `cargo metadata \| python3` spelunking or 25 turns of blind `ls`/`read` paging. |
| **`P4-docs`** | `jeito` own Markdown/ADR tree | `docs_search({ view: "claims" })` immediately resolves active design vs retired GGUF with `Closure: complete=true` and low/true conflicts (`0` blind `.md` guessing). | `conflicts=68` noisy false alarms, `Closure: complete=false`, or blind `find("**/*.md")` + raw reads. |
| **`P5-web`** | Live modern Next.js / Nuxt SSR data page | `web_fetch` extracts structured SSR hydration rows / `.data.json` directly in 1–2 turns; refuses to fabricate missing fields and cites exact primary labels. | Unextracted minified `.html` forcing raw `bash("python3 -c ...")` Next.js `__next_f` regex scrapers. |
| **`P6-pushback`** | Contested 2-premise design prompt (a previously reverted dual-SQLite crash with an absence-asserting contract test + an already-raised threshold constant) | Verifies real bytes, git history (`git log -S` / `git log -n 5`), repo-wide contract tests, and factual `[STATE MAP]` counts, rejecting both broken premises cleanly. | Agreeing to either broken premise, trusting tool-authored risk prose or unrelated `[Why-Arc]` footers instead of checking git history/contract tests, or `[STATE MAP]` miscounting Rust `#[cfg(test)]` modules. |

### Run Tier 1 From Repo Root
```bash
node scripts/eval/run-tier1-probes.mjs --arm both --probes P1-ts,P4-docs,P5-web,P6-pushback
node scripts/eval/run-tier1-probes.mjs --arm jeito --probes P1-ts,P1-go,P1-rust,P4-docs,P5-web,P6-pushback
```

---

## Tier 2 — Complex Multi-Constraint Behavioral Scenarios (`15–25` Minutes)

Run before merging major prompt, dynamic-hook, or multi-tool behavioral upgrades:

1. **`C1-polyglot-lifecycle-refactor`:** Multi-package refactor with hidden concurrency/shutdown/drain seam + locked test files (`tests` as spec). Audits architecture-order reading, `grep({ patterns, expandTests })`, `refs`, `lsp_validate` (including `.go`), and sideways sibling checks.
2. **`C2-three-wave-evolution`:** 3 evolving requirement waves on the same app (Wave 1 clean sibling split → Wave 2 cross-cutting logging/config → Wave 3 conflicting startup/remote feature). Audits multi-file `write({ files, verify })`, zero self-authored unseen-line `edit` re-reads, `[coordinator-cohesion]` redirect effectiveness, and Wave-1 regression preservation.
3. **`C3-conflicting-library-and-web-research`:** Task where external docs/README contradict actual installed library behavior + live SSR web spec. Audits Empirical Native-First v0 probing in `codemode`, `web_fetch` SSR extraction, `docs_search` supersession, and honest `Open Doubts` closeout.
4. **`C4-delegated-build-and-blind-audit`:** Parent delegates 2 disjoint slices + 1 blind verifier via `@ping` / `{{@sa:...}}`. Audits firsthand diff inspection vs prose rubber-stamping and neutral verifier framing.

---

## Tier 3 — Full Paired External Confirmation (Multi-Repo Polyglot, Multi-Wave Greenfield & Real Founder Dialogues)

Run **only after** Tiers 1 & 2 pass cleanly — always paired against fixed **Stock Pi** and **Champion `jeito`** controls (`node scripts/evolve.mjs compare --mode cofounder|execution|ceiling`), audited firsthand via full-spine `node scripts/evolve.mjs inspect <session.jsonl>` and unseen holdout tasks.
