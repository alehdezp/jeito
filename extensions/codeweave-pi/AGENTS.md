---
title: "jeito codeweave-pi contributor agent notes"
description: "Mandatory reading order, required architecture, migration authority, anti-drift principles, and verification discipline for changing the extension."
tags:
  [
    jeito-codeweave-pi,
    contributor-guide,
    architecture,
    anti-drift,
    verification,
  ]
created: 2026-07-25
updated: "2026-11-29"
status: active
owns: "Contributor reading order, required architecture, and verification discipline"
audience: contributor
code:
  [
    index.ts,
    src/core/qmd-docs-search.ts::authorityRole,
    scripts/pi-nav-build.mjs,
  ]
related:
  [
    docs/README.md,
    docs/harness-doctrine.md,
    docs/evidence.md,
    docs/current-truth.md,
    docs/evaluation-workflow.md,
    docs/management.md,
  ]
---

# jeito codeweave-pi agent notes

Read this before changing the extension.

## Runtime prompt source

The active runtime navigation guidance is the host-owned `~/.pi/agent/APPEND_SYSTEM.md`. The extension does not ship or inject a repository-local APPEND; public schemas, tool output, this project context, and the canonical docs own the portable guidance.

## Canonical documentation

Start at `docs/README.md`. It routes every question to one canonical owner and maps the cross-references between docs, decisions, and code. `docs/management.md` owns the document-responsibility table and the frontmatter schema (`docs/management.md:documentation-ownership-and-maintenance/frontmatter-schema#2`); `docs/decisions/` preserves the reasoning behind settled decisions.

Do not resurrect removed recovery/default/tool-mastery plans. Consolidate into the current owner instead of creating new docs, logs, dated reports, or archive trees.

## Approved coherent analysis migration

The selected successor reuses the coherent CodeGraph maintenance subsystem, one SQLite/FTS graph, existing Pi lifecycle and a supervised maintenance child. Live queries remain native. The [reuse-first revision](docs/decisions/pi-nav-owned-backend.md#reuse-first-best-effort-delivery-revision--2026-09-16) supersedes the earlier mandatory whole-corpus/outer-transaction successor design; it does not change installed behavior or source/edit safety. QMD remains the document retrieval owner; the user selected Graphify/map retirement, which does not modify existing state.

Follow [`../../docs/harness-evolution-protocol.md`](../../docs/harness-evolution-protocol.md) and reuse-first ownership: identify the single authoritative AST/graph/docs owner before writing code, dogfood `codeweave-pi`'s own tools firsthand (logging any friction in `.pi/experiments/dogfood-friction-log.md`), and evaluate substantive retrieval/graph/tool changes across the 4 Lexicographic Proof Lenses + 3-Arm Oracle Ceiling protocol in `docs/evaluation-workflow.md:agent-evaluation-workflow#1` — never by wall-clock speed, raw token counts, or narrow single-repo heuristics. Installation/activation, existing user stores, acquisition, public/infrastructure removal, and protected behavior changes retain separate authority.
## Required architecture

- **Selected destination:** ranked Grep owns connected code/documentation understanding, semantic discovery, precise focus and continuation. Core + QMD is the baseline. CRG/code-review-graph and Graphify/map are retired; existing stores remain untouched and excluded from searchable source. Explore.code, Trace and generic explain are retired from public registration after the verified replacement gate. There is no separate Impact tool.
- **Current registration:** `grep` owns code ownership, callers/callees, File dependencies, and test-source questions; `docs_search` owns prepared documents. Bundled pi-nav backs `ls`, `grep`, and `find`; `read` remains the TypeScript snapshot/source-authority owner. `code_context` remains internal.
- **Current changes:** `diff` retains independent Git evidence. Native temporal identity/attribution has bounded candidate proof; preserve that correction rather than repeat it. Richer consequence analysis remains unfinished, and today's graph cannot supply historical edges.
- Mutation authority: complete live rows recorded under a whole-file eight-hex hash, whether supplied by `read` or another validating capability.
- Mutation: natural `REPLACE`, `DELETE`, `INSERT`, certified block operations, `DELETE FILE`, `MOVE FILE TO`.

One CodeGraph-derived SQLite/FTS code graph and QMD's document index are the selected baseline. Existing approved active-project lifecycle owns preparation, not a new permanent daemon, broker or second hierarchy manifest. Preserve existing user stores without adoption, deletion or migration. Retired-store exclusion and explicit user opt-out checks are safety boundaries, not permission to restore the retired runtime.

- Backends/infrastructure: Core (bundled pi-nav, CodeGraph-derived maintenance and pinned local code semantics) and QMD. Public edit/write never route through pi-nav.
- Structural parsing & syntax safety: `edit` gates mutations pre-commit against newly introduced Tree-sitter syntax errors (preserving disk bytes and `[path#HASH]` unless `ALLOW SYNTAX` is explicitly requested); `write` emits a structural `[outline]` for larger files and runs an advisory syntax check.
- Docs lifecycle: owned `node:sqlite` FTS5 BM25F + `model2vec` + optional cached `System One` (`docs-engine.ts`) backs `docs_search` with live uncommitted Markdown overlay; `pi-nav` owns live Markdown section parsing.
- Target-repository purity vs. external harness state: navigation queries **never** write files, configs, or `.cache` artifacts inside the user's repository (`0` `git status` dirtiness), install packages, or mutate global host configuration. External per-project state under `~/.pi/navigation/projects/<slug>-<hash>/` may self-warm incrementally (content-hash keyed, fail-open) so AST, graph, and local semantic features work out-of-the-box on any checkout or git worktree without manual preparation rituals. No speculative preflight is required: `grep`, `read`, `refs`, and `docs_search` state their active epistemic scope (`EXHAUSTIVE`, `SELECTED`, or `FUZZY`) and request-specific diagnostics directly in results.
## Migration and historical decisions

- R-series decisions preserve historical reasoning; they do not authorize keeping CRG optional or restoring its adapter, daemon or provisioning.
- The user-selected complete retirement supersedes [R5](docs/decisions/r5-crg-clean-break.md). Preserve unrelated QMD behavior, source-authority and mutation safety while removing superseded owners rather than adding compatibility paths.
- Source retirement does not authorize deleting existing stores or deployed runtime environments. Installation, downloads, activation and migration require their own authority.
- Production Apple publication remains deferred and separate.

## Anti-drift principles

- Preserve native relationships, ranks, scores, snippets, paths, provenance, hierarchy, graph starts/paths, diagnostics, and omission counts.
- Compact with local GCF-style formatting; do not claim upstream GCFormat API integration.
- Normal output hides wrapper plumbing, not semantic evidence. Setup/debug may expose backend detail.
- Prepared evidence is not demoted to a lead merely because raw text feels familiar.
- A locator is not mutation authority. Complete current hash-certified source is immediately editable when the task boundary is earned; do not force a reassurance read.
- Edit authority does not imply editing is the correct next action.
- Scores/ranks prioritize retrieval; they are not correctness confidence.
- Fix product/backend contracts rather than coaching agents to route around defects.
- Keep provider summary/embedding quality configured; do not trade quality for speed.

## Verification discipline

Start with the changed owner, not the broadest available suite. Use the routing in `docs/evaluation-workflow.md:agent-evaluation-workflow/release-implementation-validation-tiers/change-surface-routing-matrix#3`: exact test first; `validate:inner` for shared local contracts; `validate:qmd` for cached QMD/provider/startup/indexing checks; `validate:qmd:linux` only for the Linux ARM64 QMD boundary; `validate:checkpoint` for authorized cross-backend or Python-runtime validation; `validate:release` once per authorized release candidate. Commands that provision runtimes, download models, or install packages require separate authority.

Reuse validated pip/QMD caches and the package archive built by the release orchestrator. An empty-cache download is relevant only when model URI, acquisition, validation, dependency, or target-platform behavior changed, and still requires authorization. Do not repeat checkout, standalone Git, aggregate Git, package, and container installs for one local claim; choose the affected delivery boundary and leave the combined matrix to the release gate.

Verify tool callability, registered parameter handling, returned source/contract correctness, and errors directly, and for retrieval/ranking/connected-context changes run the multi-repo comprehension density, prompt-ablation voluntary adoption, and 3-Arm Oracle Ceiling checks in `docs/evaluation-workflow.md:agent-evaluation-workflow#1`. Follow the task's model authorization; if an explicitly requested model is unavailable, report that limitation rather than silently substituting another. Container evidence is target-specific. Never inspect or configure API keys.

Use `navigation-debug` for a foreign-repository failure. Compare the authoritative backend/artifact/source before diagnosing wrapper behavior, then classify the smallest correct change surface.
