---
title: "jeito codeweave-pi tool operating reference and coverage audit"
description: "Exhaustive inventory of jeito codeweave-pi tools plus the APPEND-owned jeito Shell execution surface, with optimal call construction and coverage auditing."
tags: [jeito-codeweave-pi, jeito-shell, tool-reference, operational-literacy, call-construction, coverage-audit]
created: 2026-07-25
updated: "2026-11-02 13Z"
status: active
owns: "Exhaustive public tool features, parameters, and optimal call construction"
audience: agent
code: [src/tools/docs-search.ts, src/tools/grep.ts, src/tools/find.ts, src/tools/ls.ts, src/tools/read.ts, src/core/source-selector.ts, src/core/frontmatter-relationships.ts, src/tools/diff.ts]
related: [docs/README.md, docs/harness-doctrine.md, docs/evidence.md]
---

# jeito codeweave-pi tool operating reference and coverage audit

This document inventories every public jeito-codeweave-pi tool and every public parameter currently registered by `index.ts`. It is the expanded review source for checking that public descriptions, parameters, promptGuidelines, tests, and live evaluation expose the real product rather than a remembered subset. Per-tool operating manuals live in each tool's registered description, parameters, and promptGuidelines; APPEND keeps only cross-tool doctrine.

Scope: the nine registered extension tools—`docs_search`, `grep`, `find`, `ls`, `read`, `diff`, `lsp_validate`, `edit`, `write`—plus host execution tools `bash`/`jobs`, because APPEND composes them with project evidence. Explore and Trace are retired and not registered. Optional web, research, orchestration, session-memory, and skill-specific tools belong to their own schemas/skills.

Durable responsibility: exhaustive public feature/parameter inventory, implementation-derived optimal call construction, and cross-layer coverage audit. Merge or delete this document only if another canonical owner can preserve the complete per-tool inventory and the schema-to-doc drift test without reducing reviewability.

Maintenance enforcement: `~/.pi/agent/skills/op-edit-system-prompt/SKILL.md` requires this inventory and implementation-derived query audit whenever `APPEND_SYSTEM.md` tool guidance changes; `docs/harness-doctrine.md` owns the corresponding product invariant and layered ownership boundary.

## How to audit tool coverage

For every tool, verify five layers:

1. **Intent:** the tool's description says which uncertainty the tool owns.
2. **Construction:** the tool's parameters explain optimal query/target/mode construction.
3. **Leverage:** advanced modes and every public parameter are discoverable.
4. **Interpretation:** result identity, diagnostics, omissions, authority, and continuation are explained.
5. **Adaptation:** the tool's promptGuidelines explain refinement, re-anchoring, continuation, evidence-class transition, and stop.
The operational-literacy bridge this audit checks is `docs/harness-doctrine.md:navigation-harness-doctrine/operational-literacy-bridges-reasoning-into-tool-calls#2`; focused contract and bounded natural-use functionality checks are owned by `docs/evaluation-workflow.md:agent-evaluation-workflow#1`. This inventory does not score agent tool choice.

Coverage labels in this document:

- **APPEND covered:** cross-tool doctrine in APPEND covers the feature's strategy; per-tool text covers its construction.
- **Schema covered:** public description/parameter text exposes the executable mechanic.
- **Test covered:** focused automated evidence exercises or locks the contract.
- **Loaded functionality:** an actual loaded call may establish that specific tool behavior; an SDK call with inference stubbed is not a model-driven call. This is not an agent-performance or release score.
- **Reference only:** observable parser tolerance or recovery exists, but the tool's canonical text teaches the safer canonical form.

Automated audit: run `node --test tests/v3-tool-operating-reference.test.mjs` to compare this document with registered schemas and doctrine. Run `PI_APPEND_SYSTEM_PATH="$HOME/.pi/agent/APPEND_SYSTEM.md" PI_APPEND_MAINTAINER_SKILL_PATH="$HOME/.pi/agent/skills/op-edit-system-prompt/SKILL.md" node --test tests/v3-tool-operating-reference.test.mjs` to additionally verify every registered parameter/consequential bridge in the host prompt and the maintenance workflow that prevents regression.

Global continuation rule: when output returns `next_page`, preserve tool mode, identity/query, scope/root, limit, and generation. Restart at page 1 if generation changes. Global batching rule: batch only independent items whose results are all required regardless of earlier results.

Confidence rule: registered prepared tools are normal callable evidence capabilities. Call the owning tool whenever its evidence class matters; do not preflight or speculate about readiness, indexing, freshness, or backend health. Interpret an actual diagnostic only after the call and only for that returned claim. Lexical or otherwise reduced modes still return useful prepared evidence and do not lower confidence in later calls.

## Text-reply limits and Ranked source accounting

Maintained source uses the pinned `o200k_base` reference counter in `src/core/harness-result.ts::referenceTokenCount`. Most tools count the complete composed text; Ranked Grep counts the chargeable representation described below. Request budgets do not override these ceilings. These are source contracts, not proof that an older loaded process has the changes; provider-specific request transformations, host-side details and images are outside this text count. Image behavior is unchanged.

| Reply | Reference-token ceiling |
|---|---:|
| Ranked Grep: chargeable text, excluding eligible matching-card source | 4,000 |
| Matches Grep, docs search, find, ls, LSP validation, edit and write: complete text | 4,000 |
| Text Read and selected paired/source Diff views | 8,000 |

`src/tools/grep.ts::rankedChargeableText` excludes only complete verbatim source bytes of the selected matching function/class/type cards, validated against current source identity and the surviving display occurrence. Structurally owned prefixes/members can qualify; supporting caller/callee code, documents, gutters, captions, warnings and certificates remain charged. Clipped, stale, transformed or duplicate source earns no exemption. The counter tokenizes the single retained representation once; it does not subtract independently counted source tokens. Native allocation uses the corresponding source-role estimate. Existing source/transport limits remain, so free accounting is not unlimited source expansion or lower total model cost. [Current truth](current-truth.md#additional-bounded-migration-evidence) records the bounded private-candidate proof and its explanatory limits.

Each composer fits whole evidence units and reports withheld material; an omission is not a zero result, clean diagnostic verdict or delivered source. Read commits only displayed source groups. Edit commits preview authority only for rows present in the fitted receipt; an omitted held preview cannot authorize a later edit. Narrow the request or follow an explicitly returned continuation/read selector when an indivisible unit cannot fit.

`src/core/patch-apply.ts::reserveEditReceipt` and `src/core/write-core.ts::executeWrite` reserve mandatory mutation outcomes before mutation, including parent-directory creation by Write. An invocation whose mandatory receipt cannot fit is refused untouched rather than partly applied without a report. For executed mutations, every landed/held/failed outcome remains visible; optional previews and diagnostic prose may be withheld. A validation failure after landing is advisory and does not relabel the physical change as failed. Inspect the recorded failure phase and any explicitly unconfirmed filesystem state.

Focused proof lives in `tests/v3-grep-cap-fallback.test.mjs`, `tests/v3-multi-file-read.test.mjs`, `tests/v3-mutation-receipt-guard.test.mjs`, `tests/v3-docs-reply-guard.test.mjs`, `tests/v3-discovery-reply-guard.test.mjs` and `tests/v3-lsp-reply-guard.test.mjs`; these boundary tests do not establish deployment or all provider transports.

## Code and relationship questions through Grep

Grep owns discovery, exact symbols, connected code and documentation evidence. Use `pattern` for unknown ownership; use an exact `target` for a known symbol or file. `focus:["callers"]`, `focus:["callees"]`, `focus:["uses"]`, `focus:["implementations"]`, or `focus:["documentation"]` prioritizes evidence without hiding other useful connections. For FILE dependencies use the exact file `target` and inspect its typed imports and reverse dependency view. For tests, inspect test-source matches and provenance; a candidate is not proof of coverage. The complete parameter and continuation contract is in [Grep](#grep).

`explore` and `trace` are not registered. Do not send their former `view`, `operation`, `anchor`, `relation`, `targets`, `to`, `depth` or `page` shapes to Grep; its `pattern`, `target`, `focus`, `output` and `cursor` have their own semantics. Retired Graphify map/path/explain requests have no replacement map backend; Graphify stores remain untouched and excluded from the searchable corpus.

## `docs_search`

Code owners: `src/tools/docs-search.ts`, `src/core/qmd-docs-search.ts`.
The docs-retrieval contracts are `docs/evidence.md:current-evidence-map/documentation-retrieval-and-live-markdown#2`; the runtime docs-query flow is `docs/automatic-workflow.md:implemented-runtime-flows/9-docs-query-coordination#2`.

### `docs_search` parameters

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `query` | Required project concept/phrase/config key/design term. | Covered |
| `path` | Exact Markdown file; retrieval hint and hard post-filter. | Covered |
| `glob` | Markdown family; retrieval hint and hard post-filter. | Covered |
| `scope` | Resolves project/docs root. | Covered |
| `page` | One-based page after current-path filtering. | Covered |
| `limit` | Page size; default 20, capped at 50. | Covered |

### Optimal document-search query construction

When the exact heading is known, use it verbatim: exact title equality receives the strongest title prior. Otherwise front-load 4–6 distinctive project terms likely to occur in headings/body. Good terms combine:

- component or feature name;
- decision/constraint phrase;
- exact config key or callable;
- lifecycle/status/setup/policy wording.

One query drives every active ranking path: lexical retrieval keeps at most the first six unique meaningful terms and, for four or more terms, builds relaxed three-term combinations; semantic ranking embeds and reranks the full query. Put discriminating terms early, preserve exact technical spelling, and state important distinctions or negation explicitly.

Words such as `plan`, `planned`, `history`, `historical`, `roadmap`, `future`, `phase`, and `workstream` intentionally disable the ordinary current-authority preference. Include them only when historical/planned material is wanted.

`path`/`glob` are not merely ranking hints: results are hard-filtered afterward. Premature filtering can hide the governing document. Inspect ranking mode, retrieval/rerank/title/authority contributions, answerability, candidate-window saturation, currentness omissions, privacy, generation, and pages. Answer-bearing leads may support the returned section claim; weak leads are refinement candidates, not answers, and remain visible under warning status so a low score cannot masquerade as universal absence. Read the returned selector for current bytes.

Coverage: **APPEND covered with implementation-derived query and answerability inspection strategy; schema/result text distinguishes answer-bearing and weak leads; document ranking/currentness/weak-lead tests present.**

## `grep`

Code owners: `src/tools/grep.ts` normalizes requests and composes the final answer; `native/pi-nav/src/ops/search.rs` owns native search. These parameters describe maintained source, not an activation receipt. Use the schema actually exposed by the running tool and matching native assets; [current truth](current-truth.md) distinguishes development from installed readiness.

Grep is a first-class high-power discovery tool and the connected-code evidence owner. Use ranked mode for implementation candidates, exact `target` for qualified identities or File dependencies, and `focus` when one relationship family changes the answer. Matches mode audits literal occurrences. Indexed edges carry provenance and completeness, not runtime invocation, executed test coverage, semantic intent or universal absence.

### `grep` parameters

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `pattern` | Discovery question or text/symbol/regex query. Optional with `target`; when both are supplied, preserve the question while selecting that target. Omit for cursor continuation. | Source updated |
| `target` | Prefer `file:symbol` or `file::symbol`; bare/qualified names select exact declarations and retain ambiguity rather than guessing. Scope is optional. | Source updated |
| `focus` | Ordered priorities: `callers`, `callees`, `uses`, `implementations`, `documentation`. Canonical form is a list; scalar and legacy `{target,evidence}` forms remain compatible. Omission or `[]` keeps the ordinary connected answer. Priorities do not delete other useful evidence. | Source updated |
| `query` | Compatibility alias for `pattern`; conflicting values are refused. Prefer `pattern` in new requests. | Source updated |
| `paths` | Defaults to project root. Ranked accepts one exact file/directory; matches accepts one or ordered multiple exact targets. | Covered |
| `syntax` | `auto` default, `literal`, `regex`, or ranked-only `symbol`; explicit syntax wins. | Covered |
| `output` | `ranked` default for rich structural discovery or `matches` for deterministic occurrences. | Covered |
| `case` | `smart` default, `sensitive`, or `insensitive`. | Covered |
| `glob` | Include/exclude wildcard filtering; exact files bypass it and wildcards do not belong in `paths`. | Covered |
| `visibility` | `project` default; `all` disables configurable ignores but retains safety exclusions. | Covered |
| `contextLines` | Matches-only integer 0–10; ranked already has owner context. | Covered |
| `cursor` | Continue the retained ranked answer or matches audit without changing its request. Use alone; matches additionally permits `contextLines`. | Source updated |

### Ranked grep

Use one file/directory scope for definitions, usages, owner/section context, bounded source, coverage, and possible current source authority. `syntax:"symbol"` is useful for identifier discovery. `syntax:"literal"` is strongest for known phrases. Ranked output is often the optimal first observation for known vocabulary, including implementation discovery; ranking does not prove semantic ownership.

For known code, `target:"src/worker.ts:Worker.flush", focus:["callers","documentation"]` avoids inventing a discovery question. Add `pattern` when a question should remain in view. Explicit literal/regex or matches requests retain their text-matching semantics. QMD document sections are source-checked leads; similarity is not a code binding, and an authored association does not prove the prose. Optional documentation must fit the Ranked chargeable-text allowance and must not erase independently useful code evidence.

Separate Grep calls redisplay source rather than suppressing it based on session history. Cross-query shortening is deferred: supported Pi signals do not prove that an earlier row survived request transformations and remains available to the agent. Retained cursors preserve the original query's evidence/progress; they are not proof of cross-query delivery.

### Deterministic matches grep

Use one or multiple ordered exact targets for exact spans, counts, replacement audits, per-target zeros, and immutable continuation. Prefer literal; use regex only intentionally. `contextLines` changes lexical display, not structural completeness. A complete zero is bounded by paths, glob, visibility, syntax, case, and source state; it never automatically widens visibility. Retry explicitly with `visibility:"all"` only when ignored content matters.

When output returns `More: cursor …`, continue with only the cursor and optional context. Unknown/expired/evicted cursors fail closed; restart the original request rather than broadening it.

Coverage: **APPEND exhaustively covered; schema covered; cursor/zero/authority/invalid-call tests present; direct current-session use observed.**

## `find`

Code owner: `src/tools/find.ts`.

### `find` parameters

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `pattern` | One path fragment or glob. Mutually exclusive with `patterns`. | Covered |
| `patterns` | Small independent batch; every outcome remains visible. | Covered |
| `scope` | Discovery directory; defaults to cwd. | Covered |
| `type` | `any` default, `file`, or `directory`. | Covered |
| `visibility` | `project` default or `all`; project uses the configured navigation override, otherwise Git ignores. | Covered |
| `sort` | `mtime` default for recent activity or `path` for stable hierarchy. | Covered |
| `budget` | Token budget; defaults to the capped native budget. Increase only after explicit truncation. | Covered |

Find returns candidate paths and size hints, never content or meaning. It is not an exact known-path stat API. Each batched pattern has an independent zero/completeness outcome. A project zero never automatically widens visibility; retry explicitly with `visibility:"all"` only when ignored content matters.

Coverage: **APPEND covered; schema covered; batched-outcome and invalid-call tests present.**

## `ls`

Code owner: `src/tools/ls.ts`.

### `ls` parameters

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `path` | One directory; defaults to cwd. | Covered |
| `view` | `list` default for immediate children or `tree` for hierarchy. | Covered |
| `depth` | Tree-only depth 1–8, default 2. | Covered |
| `glob` | One optional naming slice. | Covered |
| `visibility` | `project` default or `all`; project uses the configured navigation override, otherwise Git ignores. | Covered |
| `sort` | Selectable `mtime`/`path`; list defaults to mtime and tree to path. | Covered |
| `budget` | Token budget; defaults to the capped native budget. Increase only after truncation. | Covered |

Use list for neighbor metadata, tree when hierarchy changes the investigation boundary. Directory shape does not prove behavior or ownership.

Coverage: **APPEND covered; schema covered; field-combination tests present.**

## `read`

Code owners: `src/tools/read.ts`, `src/core/read-renderer.ts`.
Read authority is `docs/harness-doctrine.md:navigation-harness-doctrine/source-and-mutation-authority#2`; the unified-source-authority flow is `docs/automatic-workflow.md:implemented-runtime-flows/3-unified-source-authority#2`.

### `read` parameters

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `path` | One known local, absolute, or parent-relative file with optional selectors; may be combined with `paths`. | Covered |
| `paths` | Ordered batch of 1–8 known-file selectors; each string is capped at 4096 characters. | Covered |

### Single-file advanced selectors

One `path` can select an exact code symbol (`src/foo.ts:validateInput` or `src/foo.ts::validateInput`), a Markdown section (`docs/setup.md::setup/install/#2`), line ranges, or a comma-separated combination (`src/foo.ts::validateInput,220..240`). Single and double colon separators are equivalent for existing selectors; `:full` is the explicit whole-file form and `::full` remains a symbol selector. The slash before a Markdown `#LEVEL` is optional. Supported range forms are `:START`, `:START..END` (`:START-END` also accepted), `:START+COUNT`, and `:START-`. `:full` returns complete numbered text under the existing read limits, including empty files. If it cannot fit, the response explicitly says the file was not delivered and provides an affordable existing outline when available. Bare paths retain automatic small-file source and large-file smart summaries. Code-symbol lookup is exact and fails closed on missing, ambiguous, stale, unsupported, or oversized results.

Use distant ranges when they answer one question. Large files may return a structural summary rather than arbitrary leading bytes; follow exact ranges or certified blocks from that summary.

`:raw` returns original text without numbering, banners, metadata, hashes, or edit authority. Alone it extracts the whole file; appended to selectors it extracts the selected source. Original BOM, whitespace and newline terminators are preserved; disjoint selections concatenate their original spans in file order. Oversized or unsafe single-file raw extraction fails rather than returning a diagnostic as successful source. Use a single-file raw request for an exact codemode payload; multi-file batches retain their combined-response separators and explicit failure/omission reports.

### Multi-file read

`read({paths:[...]})` is a first-class operation, not repeated single reads. Use it for up to eight independently known files when every result is needed regardless of siblings. It preserves order and per-file:

- canonical identity;
- selector(s) and merged requests;
- shown/error/omitted status;
- completeness and omission reason;
- current hash and seen-line authority.

Do not batch speculative files whose first result could change later targets. `path` and `paths` may be combined; the expanded total is limited to eight requests.

### Read authority and structural blocks

Displayed complete numbered source rows become mutation authority under the returned `[path#HASH]`. Full numbered reads authorize every displayed row; targeted reads authorize only their displayed rows. Raw extraction neither creates authority nor recovers it from legacy receipts. Earlier numbered observations remain usable after a raw read. Summaries may contain certified exact source rows; outlines, transformed snippets, stale content, and path-only entries do not authorize omitted source. Structural blocks certified at read time authorize `BLOCK AT` edit operations; parser/backend work never runs during mutation.

Coverage: **APPEND prominently covers single-file distant selectors and multi-file read; schema covered; batch/selector/hash/block tests present.**

## `diff`

Code owner: `src/tools/diff.ts`.
Change evidence is governed by `docs/harness-doctrine.md:navigation-harness-doctrine/evidence-capabilities-not-routes#2`.

### `diff` parameters

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `root` | Repository/direct-comparison base; defaults to session cwd and does not change cwd. | Covered |
| `source` | Omit/`uncommitted` for unstaged tracked work, `staged` for index-only, or use one Git ref/range. | Covered |
| `scope` | Repository-relative file/directory filter, including deleted/ref-only paths. | Covered |
| `a` | First direct-comparison file; requires `b`. | Covered |
| `b` | Second direct-comparison file; requires `a`. | Covered |
| `view` | Repository default: `review` (paired changes before available connected context). Explicit `summary`, `patch`, `structure`, and `impact` retain their meanings. Direct a/b still defaults to `summary`; review/impact are unsupported there. | Covered |
| `search` | Review/default: case-insensitive substring selection across changed units' before/after names, paths and changed text. Structure retains its symbol filter. Unavailable selection is not a zero match or an unfiltered fallback. | Covered |
| `expand` | Non-negative context lines for direct a/b summary/patch only. | Covered |
| `budget` | Positive approximate character cap. Review fits whole paired units before optional support under this cap and an independent 8,000-reference-token ceiling; omitted units remain explicit. | Covered |

Repository evidence never merges staged and unstaged sources. Untracked files are excluded from tracked change units. Repository default/review preserves paired before/after source without requiring a graph; missing transport may retain exact Git patch evidence unless a requested search cannot be honored. Indexed explanatory source requires compatible comparison identity and verified current bytes; staged/revision comparisons withhold incompatible current consumers. Legacy graph planning remains explicitly advisory. Comparison rows alone confer no current edit authority. Explicit summary reports untracked files without treating them as tracked changes. Direct a/b is byte-first and never invents text for binaries.

Coverage: **Focused source tests cover default/review selection, explicit views, direct default, independent-evidence preservation, whole-unit fitting and source-authority boundaries. Installed/real-Pi acceptance is separate.**

## `lsp_validate`

Code owner: `src/tools/lsp-validate.ts`.

### `lsp_validate` parameters

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `paths` | Required file/directory scalar or ordered array. | Covered |
| `root` | Workspace/config root; defaults to cwd and is not a subtree filter. | Covered |
| `limit` | Resolved-file limit 1–100, default/hard maximum 100; errors instead of truncating. | Covered |
| `includeWarnings` | `false` default reports errors; `true` also includes severity-2 warnings. | Covered |

Prefer changed owners and direct consumers after a coherent edit. Use a directory only when all resolved files share the contract; `.` is deliberate project-wide validation. Clean, diagnostics, unsupported, timeout, skipped, and unconfirmed are distinct. LSP does not prove formatting, tests, build, or runtime.

Coverage: **APPEND covered; description/schema covered; focused and loaded tests present.**

## `edit`

Code owners: `src/tools/edit.ts`, `src/core/patch-parser.ts`, `src/core/patch-apply.ts`, `src/core/edit-retry.ts`, snapshot/repair/mutation queue owners.
The mutation doctrine is `docs/harness-doctrine.md:navigation-harness-doctrine/mutation-doctrine#2`; the read→edit flow is `docs/automatic-workflow.md:implemented-runtime-flows/4-read-edit-continuation#2`.

### `edit` parameter

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `input` | One hash-anchored single- or multi-file edit program, or an explicitly offered retry command. | Covered |

### Multi-file edit

One `edit` call can contain multiple `[PATH#HASH]` sections and multiple operations per file. All coordinates refer to the original snapshot, so earlier operations do not renumber later ones. Duplicate same-path sections may be composed in input order when they share one source identity.

Each physical file stages/revalidates/lands atomically, but the whole request is not filesystem-wide atomic. Earlier files can remain landed when a later file fails or cancellation occurs. Inspect every per-file outcome: landed, failed, cancelled, skipped, accepted, repaired, held, or rejected.

For parsed operations, the result begins with a per-file old-to-new hash ledger and an outcome per authored operation, followed by bounded change-centred previews. For example, a captured edit reported `REPLACE 2..3 → 2..4; old 4+ shifted +1` and `REPLACE 15 → 16`. For a known unchanged old row R, apply the last shift rule whose old threshold N is at most R; old tags with their original coordinates may also recover unchanged anchors. A preview row `2| (600 chars not shown)` is a length marker, not a complete row or authority. Omission lines and `EOF after N` are not source rows. Rows the caller authored stay editable under the new tag even when the preview omits them or shows only a length marker; the authority comes from the authored operation, not the marker. Clean syntax and LSP checks print nothing.

Held and rejected operations remain visible in the ledger. A captured partial edit reported `REPLACE 15 → HELD: unseen` and offered `RETRY 1: REPLACE 15 in held.txt (unseen)`; retry only when offered. A stale hold can display current rows under the current tag, which authorize a corrected retry without another read. `isError` is set only when nothing landed.

### Canonical line operations

- `REPLACE N:` or `REPLACE N..M:` followed by `+TEXT` rows.
- `DELETE N` or `DELETE N..M`.

For line ranges, `N-M` is also accepted as input.
- `INSERT BEFORE N:`, `INSERT AFTER N:`, `INSERT AT START:`, or `INSERT AT END:` followed by `+TEXT` rows.

### Certified structural operations

- `REPLACE BLOCK AT N:` plus `+TEXT`.
- `DELETE BLOCK AT N`.
- `INSERT AFTER BLOCK AT N:` plus `+TEXT`.

Use only when the current hashed read certified exactly one structural block beginning at N. Missing/ambiguous blocks fail closed; use a concrete range instead.

### Whole-file operations

`DELETE FILE` and `MOVE FILE TO destination` must be the sole operation under that file header. A move preserves current content but changes path-sensitive evidence; rediscover/re-anchor when later relationships depend on path.

### Inline and automatic validation

`CHECK LSP` can appear in each file section. It runs only for corresponding landed files. Every supported landed edit also runs bounded syntax validation automatically and reports newly introduced/worsened grammar failures; syntax feedback is not a full build/test. Edits change only the rows the caller authored; Markdown frontmatter, including `updated`/`created`, is ordinary text. The returned hash and the coordinates of landed operations reflect the final content; edit results no longer return a diff, and optional previews, deltas, and diagnostics follow the [mutation result contract](#mutation-result-contract-schemaversion-1) below.

### Repair, stale handling, and retry

The edit engine can accept exact operations, conservatively repair safe anchors, hold unseen/stale operations, reject bounds/conflicts/ambiguous repair, and return fresh per-file context. Partial success can retain exact residuals:

- `RETRY` when exactly one residual remains;
- `RETRY N` for one selected residual;
- `RETRY ALL` for all retained residuals.

Retry is session-local and valid only when prior output explicitly offered it. External change may make a retry stale. Repeated no-change attempts are stopped.

### Parser tolerance marked reference-only

The parser can accept some body rows without canonical `+` and can normalize pasted `LINE:TEXT` rows, emitting warnings. Author body rows as `+TEXT`, including a literal row beginning `[` as `+[…]`; `-` body rows are invalid. `*** Abort` anywhere rejects the whole input; `*** End Patch` must be last, apart from whitespace.

Coverage: **APPEND prominently covers multi-file edit, every canonical operation, block edits, inline LSP, per-file atomicity, partial outcomes, retry, and fresh continuation. Schema covered. Existing hashline/block/retry/loaded-LSP tests execute these features.**

## `write`

Code owners: `src/tools/write.ts`, `src/core/write-core.ts`.
The mutation doctrine is `docs/harness-doctrine.md:navigation-harness-doctrine/mutation-doctrine#2`.

### `write` parameters

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `path` | Target path; parent directories are created. | Covered |
| `content` | Complete UTF-8 text; empty string is valid, NUL/binary-like content refused. | Covered |
| `overwrite` | Omit for create; must be exactly `true` for intentional whole-file replacement. | Covered |

Existing files refuse accidental overwrite. Target directories are refused. Creation/overwrite returns a fresh hash, a bounded preview only when it fits the model-text budget, a byte count, and bounded automatic syntax validation. Use read+edit for targeted existing-file changes.

Written bytes are exactly the supplied `content`, Markdown included: write adds no frontmatter, timestamps or README wrapper, and frontmatter the caller supplies lands verbatim.

Coverage: **APPEND covered; schema covered; write refusal/hash/syntax tests present.**

## Mutation result contract (schemaVersion 1)

Code owners: `src/core/mutation-result.ts::{MutationDetails, MutationFile, MutationChange, MutationDelta}`, produced by `src/core/patch-apply.ts::applyPatch` and `src/core/write-core.ts::executeWrite` through the registered `edit` and `write` wrappers; `tests/v3-mutation-receipt-guard.test.mjs` owns the focused contract proof. The TypeScript types are the schema source — this section states meaning, not a field-by-field copy.

- **Model text vs persisted details.** The returned `content` text is the model contract, bounded to 4,000 reference tokens and 128 KiB (`src/core/write-core.ts::composeMutationText`), reserved before any effect by `src/core/mutation-result.ts::reserveMutationResult` and `src/core/patch-apply.ts::reserveEditReceipt`, so an invocation whose mandatory receipt cannot fit is refused untouched. The structured `details` (256 KiB structured ceiling) are persisted logs/UI data; a host retaining them in memory does not make them provider-wire visible, and neither surface is by itself "universally hidden" or "model-visible".
- **Physical effect, confirmation, application are separate.** `MutationFile.effect` is the physical state (`landed`, `unchanged-at-preparation`, `not-landed`, `restored-after-failure`, `final-state-unconfirmed`); `confirmation` records snapshot/syntax/LSP/refresh/presentation advisories independently; `MutationChange.application` states whether the operation reached final content (`applied` versus `prepared-only`/`unconfirmed`). A validation or advisory failure after landing never relabels a landed physical change as failed.
- **Coordinates are final-content facts for applied operations only.** `MutationChange.coordinates` are emitted only when the operation applied; prepared, restored, or unconfirmed results carry no coordinates instead of presenting prepared-target rows as current. All row numbers share `src/core/mutation-result.ts::displayRows`: rows are derived from the encoded final bytes with BOM stripped, CR/CRLF folded to LF and trailing spaces preserved, so net groups, written rows and coordinates agree for CR-only, CRLF and BOM input. Snapshots, hashes and delivered rows read the encoded bytes too, so content Node re-encoded on write (a lone surrogate becomes U+FFFD) never reappears as persisted evidence.
- **Captured delta vs operation evidence.** `MutationDelta` with `basis: "captured-before/final"` is one complete net alignment of captured before/final rows; net alignment is not operation identity — duplicate occurrences can align to different occurrences. `writtenRows` with `writtenBasis: "operation/final-content"` are the final rows the applied operation actually wrote. Each stream keeps its own retention state, retained/omitted counts, and reason (`whole-result/group-byte-budget`, `whole-result/byte-budget`, `no-written-rows`, alignment limits, or a failed comparison), so sampling or byte bounds are reported honestly instead of folded into the net groups.
- **Bounded retention with an independent check.** Evidence is fair-fitted per file under the structured ceiling by `src/core/mutation-result.ts::fitMutationDetails`, which verifies its own serialized-size accounting; mandatory physical/confirmation facts are never the material that gets trimmed.
- **Source authority stays separate.** Complete model-visible rows and rows authored by the agent can establish authority; a hash, clipped marker, omitted row, hidden delta or coordinate alone cannot. On restart or reload, structured result details rebuild supported authority through confirmed edits and moves; digest-less legacy reads require a reread. Compaction alone does not revoke authority.

Coverage: **Schema and omission-wording assertions live in `tests/v3-mutation-receipt-guard.test.mjs` (`boundedMutation` plus the coordinates/written-row cases); boundary tests do not establish deployment or all provider transports.**

## `bash` and `jobs`

jeito Shell registers these first-party tools under `extensions/shell`; codeweave-pi does not own their implementation, but this reference audits the runtime execution surface taught by APPEND.

### `bash` parameters and features

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `command` | Fresh command/script. | Covered |
| `id` | Saved `sh-N` cell or clone form. | Covered |
| `action` | `run`, `show`, `clone`, `list`; valid combinations are schema-owned. | Covered |
| `background` | Start a non-gating process as an owned background job while independent authorized work continues. | Covered |
| `wait` | Soft foreground wait; never kills. | Covered |
| `raw` | Bypass LeanCTX for exact uncompressed capture. Oversized model-facing text remains a bounded preview with the exact session-log path. | Covered |

Every non-raw command uses extension-owned LeanCTX output handling. The runtime protects verbatim or passthrough output when fidelity requires it and applies command-aware compression otherwise. Raw and non-raw capture both use the same recoverable model-view boundary: small output stays inline; oversized output reports omitted bytes and the exact session-local log path in provider-visible content. Multiline commands become reusable scratch cells; rerun unchanged cells, inspect uncertain content, and clone separately named variants instead of reconstructing long commands.

### `jobs` parameters and features

| Parameter | Meaning and optimal use | APPEND |
|---|---|---|
| `id` | Specific job; omit to list active jobs. | Covered |
| `wait` | Poll for bounded time. | Covered |
| `delta` | Return only unread output; a bounded preview advances to the reported snapshot end and names the log that retains omitted bytes. | Covered |
| `filter` | Regex-filter the complete requested snapshot while bounding matching output and retaining the complete unfiltered log path. | Covered |
| `lines` | Return only the final positive-integer number of lines after delta/filter selection; the byte bound and exact-log recovery remain authoritative. | Covered |
| `signal` | `term`, `kill`, `stop`, `cont` for whole process group. | Covered |

Every background process remains owned until exit or deliberate control. Poll before the first dependent action or claim. For repeated polls, combine a useful `wait` with `delta`; add `filter` for named evidence and `lines` when only recent progress or the terminal summary matters. `lines` stays optional because the byte bound already protects context and a fixed default could hide useful short output. When a preview marker reports omitted bytes, inspect the named log before making a claim that depends on them; a later delta does not replay bytes skipped by an earlier bounded delta. A command proves only the state it exercised, and concurrent changes to exercised inputs or shared state make that proof stale.

## Current coverage gaps and review checklist
This checklist operationalizes the operational-literacy bridge (`docs/harness-doctrine.md:navigation-harness-doctrine/operational-literacy-bridges-reasoning-into-tool-calls#2`).

- [x] Every parameter of all nine registered jeito-codeweave-pi tools appears in this document.
- [x] Every parameter appears in APPEND strategy/operation guidance.
- [x] Code semantic-search query construction and connected evidence reflect current Grep ranked behavior.
- [x] Code ownership, callers/callees, File dependencies and test-source forms are documented through Grep without a mandatory call sequence or quota.
- [x] Graphify map/path/explain and Explore/Trace public wrappers are retired without modifying existing stores.
- [x] Retired tool-only rendering and routing guidance is removed.
- [x] Document query construction reflects exact-title prior, first-six lexical terms, relaxed combinations, semantic full-query reranking, authority intent, path hints, and hard filters.
- [x] Grep ranked/matches/case/context/glob/visibility/cursor/source-authority behavior is explicit.
- [x] Multi-file read and multi-file edit are prominent first-class capabilities.
- [x] Edit line/block/whole-file/LSP/repair/retry/syntax/continuation behavior is explicit.
- [x] APPEND, doctrine, maintainer skill, public prepared-tool descriptions, startup guidance, and normal output present Grep and docs search as directly callable without speculative readiness/indexing/freshness gates.
- [x] Lexical code/docs modes render as successful prepared evidence; actual failure/zero/ambiguity/omission diagnostics remain request-specific.
- [x] Grep's current connected focus and exact target fields have separate focused coverage.
- [x] Registered numeric limits/defaults and structural array/string bounds are checked against each parameter's reference row.
Follow the current task's authorized model/provider and verify the actual identity; no model is required for release, and one authorization grants no standing permission. This parameter inventory and its focused schema-drift test do not assess agent adherence or task performance. Bounded functionality checks are owned by `docs/evaluation-workflow.md:agent-evaluation-workflow#1`, not by a model scorecard.
