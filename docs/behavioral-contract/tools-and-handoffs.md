---
title: "Per-Tool Optimal Contracts & Cross-Tool Handoff Chains"
description: "Expected 300% usage, acceptable skips, degradation red flags, and end-to-end handoff invariants for every jeito organ."
tags: [jeito, behavioral-contract, tools, handoffs]
created: 2026-12-07
updated: "2026-12-07"
status: active
owns: "Per-tool behavioral expectations and cross-tool handoff quality across code, docs, web, browser, and delegation"
audience: contributor
related: [README.md, mentality-and-reasoning.md, hooks-and-teaching.md]
---

# Per-Tool Optimal Contracts & Cross-Tool Handoffs

> **Never confuse tool counts with quality.** Skipping a tool when a simpler move genuinely retires uncertainty cleanly is **good judgment**. A red flag fires when the agent *needed* that capability, abandoned or avoided it because of tool friction, broken defaults, or confusing docs, and paid for it in worse reasoning or clunky detours.

---

## 1. Per-Tool Contracts

### 1.1 `refs` — Structure, Callers, Coupling & Shared State
- **Optimal:** Reached for naturally on unfamiliar multi-file repos across **TS, JS, Go, Rust, and Python** (e.g., `refs("src/store.ts")`, `refs("src/llm.ts")`, `refs({ queries })` on Turn 1 cutting multi-module orientation from 24 turns to 11). Maps callers, directory topology, cross-stack contracts, and AST-verified shared-state writers/readers while pre-authorizing `[caller#HASH]` windows for immediate Turn-2 `edit`.
- **Acceptable Skip:** Empty greenfield folder; localized 1-file edit; or searching symbols that don't yet exist in non-test source (only in newly injected tests).
- **Degradation Red Flags:**
  - `0` `refs` calls (and `0` `<thinking>` mentions) on multi-file refactors in Go/Rust/Python/TS where caller/coupling topology is the core question (`grafana-ts`, `k6-go`), replaced by giant pipe-regex `grep` or `bash("git grep")`.
  - `[STATE MAP]` returning `writers=0 · INCOMPLETE` because Rust SQLite writers weren't detected, or counting Rust `#[cfg(test)]` modules as production writers and emitting borrowed JS event-loop risk heuristics on non-JS files.
  - Capping `queries[]` at 5 or deprioritizing needed test call sites when refactoring against locked tests.

### 1.2 `grep` — Exact & Ranked Search
- **Optimal:** Returns complete, high-SNR occurrences (`[EXHAUSTIVE]` / `[EXHAUSTIVE over text files]`) or ranked mechanism owners in 1 call; handles multi-pattern lookups (`patterns: string[]`) with per-pattern counts and keeps test files visible on small/refactor searches.
- **Acceptable Skip:** Exact file and symbol are already known (`read("file::Sym")`).
- **Degradation Red Flags:**
  - Returning **`ERROR: response was withheld by safety ceiling (349KB / 400KB)`** with `0` usable results on a broad OR query instead of a bounded per-branch/per-file hit summary (`P1-orient` T4 & T9).
  - `[PARTIAL]` / `0`-hit walk-cap cliffs or binary-file noise poisoning text completeness (`grafana-ts-go` T1 → **22 `bash("git grep")` calls**!).
  - Collapsing the exact 6 test files needed (`## Tests & Data/Locales (collapsed)`) or paginating tiny `<80`-match searches (`k6-go` T1).

### 1.3 `read` — Targeted Inspection & `#HASH` Authority
- **Optimal:** Uses targeted symbol/block reads (`::Symbol`, `:skeleton`, `grep:`), clean full reads on medium files, or bounded multi-file batches (`<=40 KB`) in architecture order, carrying `[path#HASH]` directly into `edit`.
- **Acceptable Skip:** Small file already shown in full via `grep({ expand: true })` or `refs` caller window.
- **Degradation Red Flags:**
  - Re-reading a file **the agent itself authored** just to satisfy unseen-line guards (13× repeat reads of one self-authored dispatcher).
  - `>=4` blind range slices of the same file (`Battleship slicing`), or `read({ paths })` shared-budget starvation outlining small files (`<15 KB`) or dropping explicit range slices.
  - Missing top-level imports/constants in large-file summaries forcing catch-up `:1..45` reads (hiding an already-raised threshold constant near the top of a renderer file).
  - Silent `0`-hit false negatives in `read({ path, grep })` on long JSONL lines or `{col}` glob collisions.

### 1.4 `edit` — Atomic Multi-File Mutation
- **Optimal:** Uses `REPLACE MATCH:` (or `REPLACE SYMBOL` / `REPLACE BODY` / concise `REPLACE N..M:`), batches coupled files atomically, recovers from 1-file misses via `RESUME patch_draft_N` without re-typing valid files, and blocks syntax regressions before writing disk.
- **Acceptable Skip:** New file creation or deliberate full rewrite (`write`).
- **Degradation Red Flags:**
  - Falling back to `bash` (`sed`, `perl`, `python -c`, `cat <<EOF`) to edit code — ALWAYS ask *why*: genuinely programmatic transform, or `edit` friction?
  - Refusing unique `REPLACE MATCH:` on unseen lines inside a file this session itself authored with a current `#HASH`.
  - Failing `match_not_found` solely on a harmless leading/trailing blank line when non-blank anchor lines match uniquely.

### 1.5 `write` — Creating & Splitting Modules
- **Optimal:** Supports creating/overwriting cohesive sibling modules cleanly in 1 atomic batch (`files: [...]` + `verify` + `lsp` parity with `edit`), returning compact receipts (`#HASH + lines + outline`, zero 400-line self-echo).
- **Acceptable Skip:** Targeted modifications to existing files (`edit`).
- **Degradation Red Flags:**
  - Single-file-only `write` (lacking `verify`/`lsp`) pressuring an agent that *wanted* `schema.rs` + `sim.rs` + `main.rs` into dumping 867 lines into one `src/main.rs`.
  - Post-write `[shape]` receipts recommending absurd mechanical splits (`extract main -> main-helpers.rs`).

### 1.6 `docs_search` — Internal Docs, ADRs & Knowledge Vaults
- **Optimal:** Uses `docs_search` (`queries`, `view: "claims"`) to resolve active normative docs, supersession (`closureComplete`, `supersededBy`), true conflicts, and literal negative proofs (`exhaustiveLiteralZero`), then reads only active winning `read_selector` ranges (`P4-docs` T1 immediately reached for `docs_search({ view: "claims" })`).
- **Acceptable Skip:** User named the exact doc path directly (`read("docs/spec.md")`).
- **Degradation Red Flags:**
  - Blindly calling `find("**/*.md")` + reading 8 raw Markdown files when looking for a governing policy/ADR.
  - Emitting `conflicts=68` + `Closure: complete=false` from noisy numerical/historical cross-matches (`P4-docs` T4), forcing 5 extra raw-file turns to verify truth.

### 1.7 `web_search`, `web_fetch` & `context7` — External Primary Sources
- **Optimal:** Parallel multi-lane discovery (`web`/`semantic`/`x` + `context7`), followed by `web_fetch` delivering lossless cached `.cache/web/` sources AND intact structured tables / SSR hydration payloads directly; verifies disputed library behavior live.
- **Acceptable Skip:** Self-contained local repo work with no external dependency or spec question.
- **Degradation Red Flags:**
  - `web_fetch` dropping Next.js `__next_f` / `__NEXT_DATA__` SSR tables (`"empty document cache"` or `"... and 110 more"`), forcing **3 raw `bash("node -e ...")` / `curl | python3 -c` scraping turns** (`P5-web` T6–T9, `cm-34..44`).
  - Treating search snippets as verified claims without opening primary sources.

### 1.8 `codemode`, `bash` & `jobs` — Live Probing, Data Processing & Builds
- **Optimal:**
  - Uses `codemode` (`v8` or `python3`, **1 syntax layer**) for empirical library probing (e.g. testing encoding detection on short Latin-1/CP1252 fixtures in 4 lines), structured JSON/HTML/SQLite queries, and black-box CLI/HTTP test matrices with persistent `[heap:]` protected against global prelude shadowing.
  - Uses `bash` cleanly for native builds/compilers/test suites/git and `jobs({ untilMatch })` for background processes.
- **Acceptable Skip:** 2–5 independent simple top-level calls (`read`/`grep`/`refs`/`find`); direct `cargo test` / `go test` / `pytest` in `bash`.
- **Degradation Red Flags:**
  - Triple-nested `codemode(js) → bash("curl ... | python3 -c '...'")` escaping crashes; re-downloading the same URL 4×; `bash` `git grep`/`rg`/`sed` replacing broken core tools.
  - Re-typing throwaway black-box test scripts and dropping a previously failing edge case to get a green check.
  - Runtime/bridge defects (`text()` `ReferenceError`, `process.execPath === undefined`, `fs.withTempDir` refusing `fs.write` in read-only profiles, `bash` advertising `jobs(...)` when `jobs` is excluded).

### 1.9 `lsp_validate`, `diff`, `ego`, `subagent` & `compress`
- **`lsp_validate`:** Covers TS, Python, Rust, **and Go** cleanly without cold-warm discrepancy (`0` errors on Call 1 then `136` on Call 2).
- **`ego`:** Real live Chromium audit (`page.audit()`, `page.styles()`, inline screenshot) when UI/DOM/layout behavior changes — never fake `curl 200` or jsdom swaps labeled `L3`.
- **`subagent`:** Clean disjoint scopes + zero-copy `{{@sa:...}}` / `@ping` piping; parent verifies raw diffs and never rubber-stamps prose summaries.
- **`compress`:** Signal-quality folding at phase transitions only (never mid-problem), preserving goal evolution, causal *why*, rejected approaches (*why not*), exact `path:line`s, and verbatim `Open objectives:`.

---

## 2. Critical Cross-Tool Handoff Chains (Where `jeito` Beats `1×`)

Audit every seam between Tool A's output and Tool B's input:

1. **Structure → Edit (`refs` / `read({ grep })` → `edit`):** `[path#HASH]` granted during discovery lands directly in `edit` with `0` redundant confirmation reads.
2. **Edit → Recovery (`edit` partial failure → `RESUME patch_draft_N`):** 1-file miss parks `N-1` valid files so recovery takes 1 tiny patch instead of re-typing 5 files.
3. **Create → Verify (`write({ files, verify, lsp })`):** Multi-module creation compiles and type-checks in the same turn (`0` single-file monolith pressure).
4. **Compressed Shell → Raw Recovery (`bash` `lean-ctx` → `read("frame:sh:N:start..end")`):** Recovers full uncompressed raw `lean-ctx` tee log (including `>4 MiB` logs via bounded streaming) with secret redaction.
5. **Web Fetch → Structured Data (`web_fetch` → SSR extracted table / `.data.json`):** Modern SSR pages yield structured rows in 1 turn with `0` `bash("node -e ...")` detours.
6. **Delegation → Blind Verification (`subagent({ delivery: "ping" })` → `{{@sa:name}}`):** Parent stays focused and pipes exact raw artifacts without re-typing or prose distortion.
