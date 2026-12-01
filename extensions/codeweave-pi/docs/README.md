<!--
---
title: "jeito codeweave-pi architecture and canonical documentation entrypoint"
description: "Retrieval-oriented index for architecture, installation, runtime lifecycle, validation tiers, evidence ownership, and current limits."
tags: [jeito-codeweave-pi, architecture, documentation-index, validation, runtime]
created: 2026-07-25
updated: "2026-10-01 11Z"
status: active
owns: "Architecture overview, documentation routing, and cross-reference hub"
audience: agent
code: [src/tools/grep.ts, src/tools/docs-search.ts, src/core/qmd-docs-search.ts]
related: [docs/harness-doctrine.md, docs/automatic-workflow.md, docs/evidence.md, docs/current-truth.md, docs/decisions/README.md]
---
-->

# jeito codeweave-pi: agent entrypoint

Current delivery: a complete prepared Core + QMD package has bounded private installation and loaded-tool proof; Explore, Trace, CRG and Graphify are retired. Later source corrections are not automatically deployed. [Current truth](current-truth.md#active-native-migration) owns the evidence and ordinary-use gaps; historical R-series counts are not present release acceptance. Apple production publication remains separate.

## What this extension is

jeito codeweave-pi is Pi's evidence-acquisition and safe-mutation layer for local projects. It exposes connected code intelligence through ranked `grep`, project documents through `docs_search`, exact live utilities through `ls`, `grep`, and `find`, current-change evidence through `diff`, and hash/provenance-based `read`, `edit`, and `write` operations. Explore and Trace are no longer registered.

It is not a fixed tool router. Agents earn the task boundary by choosing the observation that retires the most consequential uncertainty. Complete current hash-certified source is immediately editable regardless of which tool displayed it or where it lives on the local filesystem; locator-only, stale, transformed, clipped, generated, or historical output is not.

## Read these docs by question

| Question | Canonical owner |
|---|---|
| What exists, how components connect, and where code/tests live | This file and `docs/evidence.md:current-evidence-map#1` |
| Which reasoning and architecture invariants must survive | `docs/harness-doctrine.md:navigation-harness-doctrine#1` |
| What happens at startup, query, edit, reconciliation, and shutdown | `docs/automatic-workflow.md:implemented-runtime-flows#1` |
| How to install, configure, repair, or migrate safely | `docs/setup.md:setup-health-repair-and-migration#1` and the `navigation-setup` skill |
| What is implemented, limited, or admissible future work | `docs/current-truth.md:current-truth-and-future-work#1` |
| How to run focused contracts, bounded natural-use tool checks, or release validation | `docs/evaluation-workflow.md:agent-evaluation-workflow#1` |
| How to operate tools and construct precise calls | Registered descriptions, schemas and prompt guidelines; shipped `docs/setup.md` owns setup/verification. The exhaustive cross-layer audit is `docs/tool-operating-reference.md` in a source checkout, not the prepared package. |
| How normal tool output should render | `docs/ui-rendering.md:tool-output-ui-rendering#1` |
| What upstream behavior was verified | `docs/upstream/` digests |
| Why settled decisions were made (rejected alternatives, trade-offs) | `docs/decisions/README.md:decision-register#1` |

## Documentation cross-reference map

```text
README.md:jeito-codeweave-pi#1  (package entry)
  ↓
docs/README.md:jeito-codeweave-pi-agent-entrypoint#1  (this hub)
  ├─→ docs/harness-doctrine.md:navigation-harness-doctrine#1  (invariants, product reasoning)
  │     └─→ docs/decisions/proof-preserving-mutation.md:proof-preserving-source-authority-and-the-salvage-edit-engine#1  (mutation rationale)
  ├─→ docs/automatic-workflow.md:implemented-runtime-flows#1  (lifecycle flows)
│     ├─→ docs/decisions/r5-crg-clean-break.md:r5-crg-clean-break-stock-plus-one-watchdaemon-patch#1  (historical CRG delivery record)
  │     └─→ docs/decisions/pi-nav-owned-backend.md:owned-pi-nav-backend-as-an-in-process-n-api-addon#1  (native bridge)
  ├─→ docs/evidence.md:current-evidence-map#1  (behavior → code map)
  │     └─→ docs/decisions/README.md:decision-register#1  (all decision records)
  ├─→ docs/current-truth.md:current-truth-and-future-work#1  (current state + limits)
  ├─→ docs/setup.md:setup-health-repair-and-migration#1  (operator procedures)
  ├─→ docs/evaluation-workflow.md:agent-evaluation-workflow#1  (tool checks + release routing)
  ├─→ docs/tool-operating-reference.md:jeito-codeweave-pi-tool-operating-reference-and-coverage-audit#1  (tool surface)
  ├─→ docs/ui-rendering.md:tool-output-ui-rendering#1  (display contract)
  └─→ docs/management.md:documentation-ownership-and-maintenance#1  (ownership + schema)

native/pi-nav/ARCHITECTURE.md  (backend design owner — file-level)
  └─→ docs/upstream/pi-nav-native-contracts.md  (external runtime contracts)

docs/upstream/  (evidence digests — file-level neighbors)
  ├─→ crg-official-docs-digest.md  (historical CRG upstream digest)
  ├─→ graphify-official-docs-digest.md  (historical Graphify upstream digest; retired lane)
  └─→ pi-nav-native-contracts.md
```

Every doc carries frontmatter with `owns`, `audience`, `code` (implementation owners as `path::symbol`), and `related` (section-precise read-selectors). Frontmatter gives cold readers context and a structured manifest; the reliable relationships come from inline body links and `path::symbol` references, not frontmatter values. The schema and cross-reference format are defined in `docs/management.md:documentation-ownership-and-maintenance/frontmatter-schema#2`.

`management.md` governs consolidation. New redesign logs or parallel architecture documents are not created.

## Architecture at a glance

```text
user task
  -> prepared evidence
       [Graphify map retired: requests refused, stores untouched]
       grep ranked ----------- indexed code identity and connected relationships
       docs_search ----------- lifecycle-owned QMD section index
                               FTS5 always; compatible zembed-1/voyage vectors
                               and zerank-2/rerank-2 only when semantic-ready
  -> exact live evidence
       ls + grep + find ------ bundled pi-nav
       read Markdown --------- pi-nav live structure/owner resolution
       diff ------------------ Git/pi-nav current changes
  -> source authority
       current-byte validation + snapshot store
  -> edit/write
       natural hashed mutation + advisory syntax/LSP checks
  -> lifecycle propagation
      indexed code maintenance, QMD incremental section reconciliation,
      persisted health/audit
```

QMD is the only persisted documentation retrieval index. pi-nav is the only live Markdown parser and owner resolver. `docs_search` returns ranked current section leads; `read` owns outline, section, range, subtree, and editable current source. The capability routing is `docs/harness-doctrine.md:navigation-harness-doctrine/evidence-capabilities-not-routes#2`; the behavior→code map is `docs/evidence.md:current-evidence-map#1`; the lifecycle flows are `docs/automatic-workflow.md:implemented-runtime-flows#1`.

## Public evidence responsibilities

This table is a quick responsibility map. Each tool's registered description, schema and prompt guidelines own its operating manual. A source checkout also contains `docs/tool-operating-reference.md`, the exhaustive feature/parameter inventory and coverage audit; that expanded audit document is not shipped in the prepared package.

| Tool | Owns | Does not prove |
|---|---|---|
| `grep` ranked | Code owner candidates, callers/callees, File dependencies and test-source leads with provenance | Complete runtime flow, test execution, or source absent outside the request |
| `docs_search` | Ranked project Markdown section leads | Live section bytes, code relations, or runtime behavior |
| `read` | Live text/Markdown structure plus mutation authority | Hidden relationships or impact |
| `ls` / `grep` matches / `find` | Exact directory, occurrence, and path evidence | Meaning or architecture |
| `diff` | Current patch/range evidence | Intent or tested correctness |
| `edit` / `write` | Controlled mutation and exact post-mutation authority | Broad readiness |
| `lsp_validate` / `CHECK LSP` | Scoped semantic diagnostics | Runtime behavior or tests |
| `bash` / `jobs` | Focused execution and process lifecycle | Untested behavior |

Prepared collection paging preserves request/root/generation identity. Proof covers only displayed current rows. For a source-checkout coverage audit, use `docs/tool-operating-reference.md:jeito-codeweave-pi-tool-operating-reference-and-coverage-audit/how-to-audit-tool-coverage#2`. The shipped evidence map is `docs/evidence.md:current-evidence-map/public-prepared-tools#2`.

## Non-negotiable invariants

The full invariant set is owned by [`harness-doctrine.md`](harness-doctrine.md). The one-sentence essence: preserve native evidence faithfully, never mutate or index at query time, keep QMD the sole persisted docs index with pi-nav the sole live Markdown parser, derive edit authority from complete current source rather than tool identity, and ship every public capability with an operational bridge from uncertainty to a concrete call. The invariants are `docs/harness-doctrine.md:navigation-harness-doctrine#1`; the operational bridge is `docs/harness-doctrine.md:navigation-harness-doctrine/operational-literacy-bridges-reasoning-into-tool-calls#2`.

## Current baseline and boundaries

- Bundled pi-nav supplies exact utilities and live Markdown structure with current-byte hashes.
- The owned QMD runtime supplies local FTS5/sqlite-vec storage and bounded provider inference (`zembed-1`/`zerank-2` or `voyage-code-3`/`rerank-2`) when configured; lexical retrieval remains available without provider credentials.
- `code_context` remains internal and unregistered.
- APPEND/doctrine own durable evidence reasoning; registered descriptions/schemas own current forms and limits. Ranked `grep` offers connected code/document understanding, and `docs_search` owns written project evidence. Explore/Trace are retired. Focused contracts and bounded natural-use functionality checks are separate; broad agent-choice scoring is not a release gate (`docs/evaluation-workflow.md:agent-evaluation-workflow#1`).
- Multi-file mutation is atomic per physical file, not filesystem-wide.
- Graphify cross-domain maps are retired. A retired map/path/explain or provision request is refused without adopting, migrating, refreshing, rebuilding or deleting existing stores; older graphify-out and retired-store corpus exclusions persist.
- Apple production publication remains deferred. Current verified status is `docs/current-truth.md:current-truth-and-future-work/implemented#2`; limitations are `docs/current-truth.md:current-truth-and-future-work/known-limitations#2`.
- The working tree contains an intentional large redesign; preserve unrelated changes and inspect scoped diffs before overlapping edits.
