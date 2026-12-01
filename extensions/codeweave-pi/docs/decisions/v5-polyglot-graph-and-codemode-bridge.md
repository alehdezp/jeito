<!--
---
title: "V5 polyglot workspace graph, atomic edit syntax guard, and codemode bridge"
description: "Why atomic Tree-sitter syntax-rollback in edit, package-qualified polyglot graphs with honest completeness, zero-disk external state, and verify.closeout won on measured benchmark evidence—and why hazard lenses, exploration_paralysis, silent grep rerouting, and 3 GB GGUF QMD were retired."
tags: [jeito-codeweave-pi, decisions, adr, polyglot, syntax-guard, codemode-bridge, evaluation]
created: 2026-11-28
updated: "2026-11-28"
status: active
owns: "Measured V5.10 architectural choices and retired mechanisms across codeweave-pi"
audience: contributor
code: [src/core/patch-apply.ts, src/core/syntax-validation.ts, src/core/graph-primitives.ts, src/core/edges-footer.ts, src/core/epistemic-verify.ts, native/pi-nav/src/read/resolver.rs]
related: [docs/current-truth.md, docs/harness-doctrine.md, docs/evaluation-workflow.md]
---
-->

# V5 polyglot workspace graph, atomic edit syntax guard, and codemode bridge

## Context

Round-1 Frontier multi-checkpoint benchmarks (`FLIPT-EVOLVE-3C` on a multi-language Go/TS/Proto repository and `OFREP-2026-LIVE-SPEC` on live specification compliance) paired with Two-Stage Anti-Sycophancy Self-Autopsies produced byte-verified failure transcripts for every major turn sink and false positive in `codeweave-pi`.

## What won on measured evidence

1. **Atomic Tree-sitter syntax-regression rollback guard in `edit` (`src/core/patch-apply.ts`, `src/core/syntax-validation.ts`) + `90s` `verify` timeout (`src/tools/edit.ts`):**
   - Inclusive `REPLACE N..M:` off-by-1 line math clipped line `M+1` six times in `FLIPT-EVOLVE-3C`. Previously `patch-apply.ts` detected the newly introduced Tree-sitter syntax regression *after* writing the corrupted bytes to disk, invalidating `#HASH` and running `edit.verify` (`go test -race`) against broken syntax.
   - Refusing newly worsened grammar errors atomically *before* touching disk preserves disk bytes and `[path#CURRENT_HASH]`, skips wasted compiler runs, and returns both the proposed syntax error excerpt and the untouched current disk window `[minTouched - 3 .. maxTouched + 5]` for an immediate 1-turn retry (with explicit `ALLOW SYNTAX` / `FORCE SYNTAX` or `JEITO_ALLOW_BROKEN_SYNTAX=1` escape hatches).
   - Raising `EDIT_VERIFY_TIMEOUT_MS` from `30s` to `90s` prevents false timeouts on cold Go CGO `-race` and Rust `cargo test` builds.
2. **Package-alias-qualified polyglot `WorkspaceGraph` & honest `completeness` (`native/pi-nav/src/read/resolver.rs`, `src/core/graph-primitives.ts`, `src/core/edges-footer.ts`, `src/tools/refs.ts`):**
   - Naive basename and unqualified identifier scans polluted `refs("internal/server/evaluation/server.go:New")` with 42 unrelated callers (`errors.New`, `sdk.New`), mapped Go package imports to alphabetically-first `list.go` instead of defining `storage.go`, and flagged Python `server.py` as a dependent of Go `server.go`.
   - Zero-config manifest + AST resolution for Go (`go.mod` multi-file declaration maps + same-package siblings + `interface`↔`struct` impl discovery), Rust (`Cargo.toml` workspace members + `mod`/`use`), Python (`pyproject.toml`/`src/` + multi-line Tree-sitter imports), C/C++ (`#include` + `include/` + `compile_commands.json`), JVM (`package`/`import` + `src/main/{java,kotlin,scala}`), and `.proto`/`.sql` `ffi_wire` + `codegen_twin` detection eliminates cross-ecosystem pollution.
   - Package-alias-qualified caller matching (`evaluation.New` matches; `errors.New` and `sdk.New` are rejected), ecosystem-scoped `[impact]`/`unreadDependents`, and explicit `completeness: "exact" | "conventional" | "heuristic" | "unsupported"` prevent unsupported grammars from pretending `callers: [], complete: true`.
3. **Zero-disk external project state (`~/.pi/navigation/projects/`), pure `.json`/`.yaml` caching, and `42 KB` structural `spill.*`:**
   - Keeping SQLite docs indexes, `lib.*` project lenses, and caches outside target repositories keeps `git status` clean across worktrees and ephemeral benchmark repos without per-repo bootstrap ceremony.
   - Bounded structural spilling along array/object boundaries preserves large JSON/code payloads without mid-object truncation.
4. **Normative ADR Clause Co-Location + `docs_search` dirty `.md` overlay + `verify.closeout()`:**
   - Co-locating up to 3 session-deduped normative ADR lines (`MUST` / `NEVER` / `WITHOUT` / `INVARIANT`, `<=120` tokens) on `read`/`code.slice` prevents silent constraint drift without requiring a separate doc-reading turn.
   - Overlaying uncommitted `.md`/`.mdx`/`.txt` files in `docs_search` ensures edited specs and ADRs are immediately searchable before commit.
   - `verify.closeout()` runs deterministic pre-delivery checks over `git diff HEAD`: unmodified callers, dead unexported local symbol residue (catching unused helpers like `(*Server).variant`), warm LSP errors, test slop audit, and contradicted doc claims.
5. **First-class `grep` `expand` and `output: "ranked"` with deterministic `matches` default:**
   - Plain `grep({ pattern })` remains 100% deterministic occurrence `matches`, while restoring `expand: true` (inline enclosing block) and explicit `output: "ranked"` (conceptual/behavior discovery across unfamiliar repos) removes forced extra `read` turns.

## What failed and was retired

- **Static AST Hazard Lenses:** Generated noisy speculative warnings disconnected from the actual edit goal; replaced by concrete Normative ADR Co-Location and `verify.closeout()`.
- **Turn-count `exploration_paralysis` scolding (`src/core/behavior-coach.ts`):** Fired false-positive interruptions during legitimate multi-file architectural investigations on unfamiliar codebases; retired permanently.
- **Silent 4-word `grep` rerouting:** Silently rewriting literal occurrence queries into ranked behavior searches violated caller intent and broke exhaustive audits; replaced by explicit `output: "ranked"` with deterministic `output: "matches"` default.
- **`3 GB` GGUF QMD runtime (`native/qmd/` + `node-llama-cpp`):** Imposed heavy acquisition/storage overhead and fragile native container builds; replaced by `node:sqlite` FTS5 + bundled `pi-nav` model2vec + Position-Aware RRF + optional cached System One reranking.
- **`HELD: unseen` edit lockouts:** Forced redundant full-file re-reads when hash-verified bytes were already proved; replaced by hash-matching disk authority + atomic syntax-rollback protection.
- **`idea-vault` / `heretic` detour surfaces:** Added ceremony and context bloat without improving engineering outcomes; retired.
