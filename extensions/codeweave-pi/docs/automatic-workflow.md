---
title: "Implemented jeito-codeweave-pi installation and runtime flows"
description: "Source-backed installation and runtime flows, including query purity, session-scoped Markdown frontmatter, mutation, recovery, and shutdown."
tags: [jeito-codeweave-pi, lifecycle, postinstall, qmd-local-models, frontmatter, runtime-provisioning, query-purity]
created: 2026-07-25
updated: "2026-11-02 13Z"
status: active
owns: "End-to-end lifecycle: installation, startup, query, mutation, reconciliation, shutdown"
audience: contributor
code: [index.ts, src/core/navigation-setup-planner.ts, src/core/qmd-docs-refresh.ts, src/core/markdown-frontmatter.ts, src/core/source-selector.ts, src/core/frontmatter-relationships.ts, src/tools/docs-search.ts, src/core/read-renderer.ts, src/core/patch-apply.ts]
related: [docs/setup.md, docs/evidence.md, docs/decisions/r5-crg-clean-break.md, docs/decisions/pi-nav-owned-backend.md]
---

# Implemented runtime flows

This document owns the current source lifecycle. Ordinary registration selects indexed Core maintenance on eligible projects without adopting retired stores. QMD remains independent; Graphify requests are retired and modify no retained store. [Current truth](current-truth.md#active-native-migration) separates installed delivery from later source-only changes; [setup](setup.md) owns approved activation and repair, and [evidence](evidence.md) maps behavior to its owners.

## Indexed lifecycle — ordinary startup

The default `index.ts` extension registers `registerCandidateAnalysisLifecycle` before its other lifecycle handlers, so the indexed owner reserves the process-local code writer first. The exported hook also supports isolated development proofs; ordinary registration needs no injected project, native caller or maintainer. Retired CRG bindings and stores are not consulted for ownership and cannot acquire a code writer through later mutation. No project database/model configuration or public tool is added.

The hook reuses `resolvePreparationRoot`, `planNavigationScope`, the code corpus census and `native-maintenance.ts::createAnalysisLifecycle`. The shipped defaults are `automation.mode: aggressive` and `autoPrepareOnSessionStart: true`; existing machine, host/prompt, project/backend and scope prohibitions still govern. Initial denial or missing packaged assets leaves ownership unchanged. Once selected, process-local ownership remains reserved after revocation so later hooks cannot take over. The supervised `analysis-maintenance-worker.mjs` child owns initialization, the shared writer lock and CodeGraph incremental maintenance; no daemon or second index is added. A `busy` worker receipt means lock contention. A stored `building` marker cannot establish whether a worker is alive; `failed` retains no cause. These states are refused without automatic recovery. Readers independently admit the shared ready store, which may have been published by another session.

`index.ts::registerCandidateAnalysisLifecycle` forwards the validated census directories to the existing lifecycle before maintenance. Shallow watches subscribe only to those directories, close retired subscriptions and request a coalesced full reconciliation on external edits; no donor watcher or second scheduler is started. Events during maintenance normally queue a follow-up, but a `busy` result retires the pending hint and reports the lifecycle unavailable; there is no autonomous busy retry. The next agent-turn checkpoint or another admitted event can request reconciliation. `automaticPreparationAllowed` rechecks current permission on watcher activity so external revocation closes subscriptions before more maintenance; shutdown aborts and awaits work. Watches are hints, not current-content or privacy proof: turn checkpoints still reconcile and query-time guards remain independent. Writes inside an existing unwatched `.pi`/excluded subtree do not create work, though creating/removing the directory entry can trigger its admitted parent's shallow watch.

Bounded registered Pi SDK witnesses establish startup/external-edit maintenance, shared reads after rename and useful live fallback, not universal freshness or efficiency. In one three-session 96-file copy, initial maintenance took 29.7 seconds; subsequent unchanged completed workers took 1.35–1.42 seconds and reported zero file/node deltas, with two contenders returning busy. All three readers consumed the refreshed shared run. The aggregate probe failed its teardown harness, so clean whole-process exit remains unproved. Worker CPU and semantic re-embedding were not measured. [Current truth](current-truth.md#active-native-migration) distinguishes these candidate results from installed delivery; earlier Explore/Trace lifecycle receipts are historical.

### Ordinary startup preserves ownership and consent

Code-owner selection is not preparation consent. Initial refusal leaves a root unselected; after selection, revocation keeps the reservation so a queued refresh cannot resume prepared work. No branch retains Python readiness checks or legacy configuration seeding: indexed Core checks its packaged maintenance assets instead, QMD selection is independent of Python/code asset readiness and does not seed host configuration, and the Graphify lane is retired: its requests are refused and no graph shutdown refresh runs.

The indexed hook requires `automation.mode: aggressive` and `autoPrepareOnSessionStart: true`, then honors host/read-only and prompt suppression, explicit project/backend disables, and root/scope admission. `detect-only`, `quick-local`, guided and disabled settings do not grant that permission. Generic `architecture.enabled/autoPrepare: false` and `backends.crg.enabled: false` remain automatic-preparation prohibitions, not disposable predecessor configuration. `autoRefreshOnStop` belongs to QMD's stop-refresh path; Core shutdown closes watches, aborts and awaits work rather than starting a fresh Core pass.

Focused tests exercise the complete ordinary handler chain: host/prompt prohibitions stay latched across later events, guided mode and missing assets do not launch code maintenance, and retired CRG bindings/configuration remain unchanged and are never adopted. Only explicit input/prompt fields can revoke consent; returned tool text cannot. A separate launch-only QMD test verifies backend selection without executing preparation or model work. The ordinary-entrypoint proof above does not certify package provisioning, installation, real-Pi activation or all repository/language behavior.

Automatic QMD maintenance does not grant model acquisition: `qmd-docs-search.ts::qmdInference` requires an explicit manual-maintenance allowance, and read-only queries override it. `navigation-freshen.mjs::freshenDocsUnlocked` grants it only for manual entry, `manual_prepare` or `manual_freshen`; interrupted-download recovery belongs to the explicit model provisioner, never to freshen. Startup, broad-request, stop/cadence and mutation work use installed assets. `qmd-docs-refresh.ts::refresh` passes the owning project root separately from the docs subfolder so exact mutation paths cannot bypass parent exclusions. Model provisioning remains owned by `scripts/qmd-model-provision.mjs`, not a new startup installer.

### Automatic detection keeps one bounded project identity

`src/core/project-root.ts::detectProjectRoot` owns the identity used by admission, lifecycle, preflight and queries. A Git repository at home must not hide a nearer manifest project: when the encompassing root is unsafe for preparation, detection selects the nearer package before any caller discards the starting folder. Ordinary bounded monorepo roots keep their existing precedence.

This recovery never crosses an explicit `.pi-navigation.json` boundary or promotes a manifest through a directory excluded by `navigation-value-policy.ts::VALUE_EXCLUDE_DIR_NAMES`. A name such as `archive` may hold a real project, but manifest promotion there is intentionally conservative; an explicit project boundary disambiguates it. Home itself remains ineligible. `resolvePreparationRoot` validates the same selected root rather than privately selecting a different one. Root detection does not grant consent, override corpus exclusions or relax current-source checks.

`resolvePreparationRoot` admits a validated Git worktree, a bounded manifest project (Git is not required), or a valid explicit `.pi-navigation.json`; an unmarked folder remains live-only until its root is selected. Home, its ancestors and the system temporary directory are refused. A marker establishes identity, not network permission or a reason to override opt-outs. [Project activation](setup.md#activate-a-bounded-project-without-git) owns the manual non-Git procedure.

Core preparation currently takes the owning root with exclusions. A narrower `architecture.root` or `scope.include` is refused rather than silently widened. Use the existing `scope.exclude` paths and ignore policy; do not treat a Grep `paths` filter as an index-size limit. The native bounded census (`native/pi-nav/src/walk.rs::builder_with_policy`) prunes independent child `.git`/`.pi-navigation.json` projects, generated state and excluded branches. Selecting a genuine child project changes the graph boundary; it is not cross-project graph federation. File/byte budgets can require guided scope selection. Arbitrary narrow-include Core preparation remains unsupported, not a reason to add another scheduler.

## 1. Package installation and folder startup

```text
cloned-suite `npm run install:codeweave-pi`
  -> verify Pi/Node/platform prerequisites
  -> run frozen production npm install inside extensions/codeweave-pi with workspaces disabled
       install owned QMD dependencies and node-llama-cpp locally; no root/sibling install or global QMD command
  -> postinstall verifies the shipped Core maintenance/code-semantic payload only; no Python is installed and no models are downloaded
  -> explicit QMD model setup (selected flow, never postinstall): pinned embedding/reranker pair plus terms acceptance, SHA-256/size verified
       run one embedding and reranking inference smoke with downloads disabled
       the former optional Graphify runtime stays retired: `npm run nav:provision:legacy` is not run and no `.runtime` venv is prepared
  -> verify the Core payload, the pin-verified QMD model pair, and run the QMD in-memory SQLite/FTS/vector and no-download inference-runtime checks
  -> register the absolute extension checkout with `pi install` only after every check passes

Pi Git package installation runs the same npm/postinstall runtime lifecycle in Pi's managed clone.

Pi loads extension
  -> registers public tools, informational /navigation-setup, and lifecycle hooks
  -> indexed lifecycle checks consent, root/scope, ownership and packaged assets
       eligible unowned root -> supervised CodeGraph maintenance in private machine storage
       denial/missing assets -> no code writer, installer or repair; prepared queries keep live source
  -> policy-approved detached QMD preparation uses existing docs assets independently
       trigger records suppress detected duplicate launches; the per-root Docs transaction serializes reconciliation, and contenders may wait and reconcile again
       provider policy reuses persisted local/ZeroEntropy/Voyage/lexical choice
       pi-nav projects admitted current Markdown sections into QMD
  -> the Graphify lane is retired and refused; retired CRG stores are never adopted, migrated or deleted

No startup or query/tool execution invokes npm, pip, Python dependency installation, repair, or global backend command resolution.
```

Owners:

- checkout bootstrap: `scripts/install-from-checkout.mjs`; no optional Graphify Python runtime is provisioned (retired); cached-only QMD probe: `scripts/qmd-local-runtime-smoke.mjs`;
- extension-relative readiness: `src/core/owned-runtime.ts`;
- root/setup gating and hooks: `index.ts` (`detectProjectRoot`, lifecycle locks, `startBackgroundPrepare`, extension registration);
- setup policy: `src/core/navigation-setup-planner.ts`, `src/core/navigation-automation-config.ts`;
- prepare/freshen execution: `scripts/navigation-prepare.mjs`, `scripts/navigation-freshen.mjs`;
- lane readiness: `src/core/navigation-config.ts`.

Failure boundaries:

- no optional Graphify runtime is provisioned (retired); a Core verification failure prevents registration;
- ambiguous or unsafe project scope fails guided/blocked rather than broad-indexing;
- a launch record indicates preparation activity, not exclusive writer ownership or backend readiness;
- query tools fail closed only when their required artifact is absent, unreadable, unsafe, or unqueryable;
- startup never waits for installation or provider-heavy full-stack work. The retired CRG installation baseline is historical: `docs/decisions/r5-crg-clean-break.md:r5-crg-clean-break-stock-plus-one-watchdaemon-patch/decision#2`.

## 2. Navigation query

```text
tool call
  -> public schema validation rejects obsolete/unsupported fields
  -> resolveNavigationScope / resolveRequiredLane
  -> call the owned backend or exact utility
  -> preserve native relationships/ranks/scores/diagnostics and additive intelligence; docs_search uses the lifecycle-prepared QMD section index
  -> for prepared collections, apply tool-owned stable page windows with request/root/generation identity
  -> select visible-page source candidates and run the shared current-byte authority coordinator
  -> compact with local GCF-style rendering; repeat summaries are omitted explicitly on continuation pages
  -> return evidence + artifacts/diagnostics/omissions/next_page
  -> never start indexing/setup/model acquisition/repository-node provider work; docs_search uses FTS5 in every ready lane, attempts bounded query embedding/reranking only for a lifecycle-verified local, ZeroEntropy, Voyage, or explicit OpenRouter semantic lane, and falls back read-only to FTS5 if inference fails. Local query inference opens only cached GGUF files with downloads and native builds disabled
```
The capability routing behind this query flow is `docs/harness-doctrine.md:navigation-harness-doctrine/evidence-capabilities-not-routes#2`; the tool surface is inventoried in `docs/tool-operating-reference.md:jeito-codeweave-pi-tool-operating-reference-and-coverage-audit#1`.

Owners:

- public tools: `src/tools/{docs-search,ls,grep,find,diff}.ts`; internal synthesis owner: `src/tools/context.ts`;
- common shaping/paging: `src/core/navigation-clean.ts`, `src/core/gcformat.ts`;
- lane resolution/health: `src/core/navigation-config.ts`;
- UI summaries: `src/core/tui-render.ts` (page/editable counts are presentation only).

Backend boundaries:

- Graphify map/path/explain and public Explore/Trace are retired. They are not registered; existing graph stores are neither adopted nor migrated, refreshed or deleted.
- Ranked Grep obtains live evidence first, then enriches eligible discovery or exact-target requests from indexed Core under the existing admission fence. Typed relationships, file dependencies and test-source candidates retain direction, provenance, completeness and source-hash limits; a candidate does not prove execution or coverage. Diff planning retains `pi-nav-native.ts::callIndexedGraphNavigation` and `indexedGraphEvidence` independently. The [native architecture contract](../native/pi-nav/ARCHITECTURE.md) owns admission and projection limits (legacy `native/analysis/README.md` was retired in V5).
- Grep owns implementation discovery and focused connections through `pattern`, exact `target` and optional `focus`; it never silently interprets a retired Explore or Trace parameter shape. `code_context` remains internal.
- `docs_search` queries the local QMD section index. Exact plus bounded relaxed FTS5 queries are available after lexical preparation. A semantically ready lane adds compatible vectors and reranks a bounded set using its selected local, ZeroEntropy, Voyage or explicit OpenRouter provider. [Setup](setup.md#select-qmd-semantic-inference) owns model defaults; receipts report the effective provider/model identity. Answerability signals distinguish useful candidates from weak leads, which remain visible without claiming an answer. Inference failure falls back to read-only lexical retrieval. Current-authority priors are disabled for explicit plan/history queries. Selectors are checked against live pi-nav structure/source hashes; generation, latency, privacy, filtering, paging and omissions stay visible. No managed corpus is uploaded; `read` owns live Markdown content and hierarchy.
- ls/grep/find query the live tree in process. The maintained selected-analysis candidate obtains live ranked output before admission and reuses an eligible private collection for enrichment; otherwise the existing fresh enriched search remains available. Failed resume preserves the baseline without recollection. The [native ranked collection contract](../native/pi-nav/ARCHITECTURE.md#ranked-collection-survives-optional-enrichment) owns source checks and limits; this is not installed activation or public ranked continuation.
- diff combines exact Git/pi-nav change evidence with constrained review synthesis.

## 3. Unified source authority

```text
native/prepared result identifies complete displayed rows or an exact bounded range
  -> pi-nav returns operation-local sourceSnapshots, or the coordinator calls hidden pi_nav_source_proof
  -> source-authority.ts validates canonical confinement, raw digest, BOM/line endings, and exact rows/ranges
  -> TypeScript normalizes the proven text and records only visible_complete + verbatim lines
  -> SnapshotStore mints the current whole-file edit identity and seen-line authority
  -> the tool preserves native text as the byte-identical prefix and appends compact [path#HASH] proof
```

Owners: `native/pi-nav/src/source_proof.rs`, `native/pi-nav/src/napi.rs`, `src/core/source-authority.ts`, `src/core/live-source-evidence.ts`, and `src/core/snapshot-store.ts`.

Typed pi-nav read/search outputs carry hidden operation-local snapshots. Exact visible prepared-code rows and live Markdown reads use the same coordinator. Snapshot text never enters model content, structured metadata, or persisted native details. Explicit local paths may cross the session root; complete current rows from those paths use the same source-authority contract. Hidden, clipped, transformed, inferred, stale, mismatched, broad, or over-budget claims remain locators. Page-selected exact proof is bounded to 5 canonical files, 12 ranges, 400 lines, and 96 KiB. The governing doctrine is `docs/harness-doctrine.md:navigation-harness-doctrine/source-and-mutation-authority#2`; the rationale is `docs/decisions/proof-preserving-mutation.md:proof-preserving-source-authority-and-the-salvage-edit-engine/part-a-unified-source-authority#2`; the evidence map is `docs/evidence.md:current-evidence-map/exact-live-utilities-and-source-authority#2`.

## 4. Read → edit → continuation

```text
read selector
  -> source-selector separates the exact file from `:`/`::` code-symbol, Markdown-section, line-range, and mixed chunks
  -> exact file bytes are normalized; pi-nav resolves exact code symbols and returns a source hash checked against those bytes
  -> missing, ambiguous, stale, unsupported, over-budget, or escaping selectors fail closed before authority is minted
  -> on a Markdown file's first session exposure, numbered frontmatter rows attach within the metadata budget; visible `code`/`related` values run through the same selector resolver without reading targets into context
  -> raw branch: original text is extracted without a hash, snapshot, injected metadata, or edit authority
  -> numbered branch: structural summary or exact numbered source is rendered; :full requests the complete numbered file within existing limits
  -> structural-block-resolver certifies displayed complete constructs
  -> SnapshotStore records digest, eight-hex hash, seen lines, blocks

edit input
  -> patch-parser isolates trusted [path#HASH] sections and parses natural operations, RETRY, and CHECK LSP
  -> if full text was evicted, restore compact full-digest row/block authority; the public wrapper can also recover complete numbered rows or validated raw ranges from active-branch read results, and numbered rows from confirmed edit/write results
  -> an unknown hash alone provides no row authority; normal held-row disclosure and safe salvage remain available
  -> edit-target compiles authored hunks into desired states and conservative change islands
  -> deterministic repair and stale recovery run without bypassing seen-line provenance
  -> accepted/repaired islands continue; held/rejected islands become typed outcomes and bounded residuals
  -> mutation queue locks canonical paths; each file stages, revalidates, and lands atomically
  -> later file failure/cancellation preserves exact earlier landed results; no cross-file rollback
  -> fresh snapshots retain only justified seen lines/blocks
  -> bundled-only syntax validation runs once after each final landed supported code path, reports only newly introduced/worsened grammar failures, and returns unavailable above the 256-KiB before/after budget
  -> optional CHECK LSP validates the final landed canonical file through the primary server
  -> return fresh hashes, compact context, warnings, diffs, coordinates, outcomes, and retry guidance
```

Core owners:

- read/selectors: `src/core/read-renderer.ts`, `src/core/summary-renderer.ts`, `src/core/summary-normalize.ts`;
- snapshots: `src/core/snapshot-store.ts`;
- grammar: `src/core/patch-parser.ts`;
- apply/landing: `src/core/patch-apply.ts`, `src/core/edit-target.ts`, `src/core/edit-retry.ts`, `src/core/mutation-queue.ts`;
- recovery/repair: `src/core/edit-recovery.ts`, `src/core/edit-recovery-worker.ts`, `src/core/edit-repair.ts`;
- blocks/syntax: `src/core/structural-block-resolver.ts`, `src/core/syntax-validation.ts`, `scripts/structural-block-worker.mjs`;
- LSP: `src/core/lsp-validation.ts`, `src/tools/lsp-validate.ts`;
- public wrappers: `src/tools/read.ts`, `edit.ts`, `write.ts`.

Continuation rule: inspect the per-operation ledger and its final-coordinate previews, applying the last applicable old-row shift rule to known unchanged rows. Earlier tags with their original coordinates may recover unchanged anchors. Do not automatically reread or diff unless required rows were not established or a broader change question remains. Mutation invariants are `docs/harness-doctrine.md:navigation-harness-doctrine/mutation-doctrine#2`.

Cache eviction controls memory, not permission. After restart or reload, `src/tools/edit.ts::recoverDisplayedRows` rebuilds authority from structured active-branch result details: complete displayed rows and authored rows carried through confirmed edits and moves. Digest-less legacy reads require a reread. Hidden deltas, coordinates, hashes and long-row markers alone grant no authority; compaction does not itself revoke earlier observations.

## 5. Stale edit recovery

```text
hash no longer matches current bytes
  -> locate exact historical snapshot; unknown/ambiguous hash fails closed
  -> validate recovery budgets/deadline/cancellation
  -> try exact-context merge with fuzz 0
  -> else try unchanged-anchor uniform line remap
  -> else try guarded same-session replay
  -> reject changed, deleted, duplicate-ambiguous, or non-uniform anchors
  -> carry provenance only for unchanged rows still valid at current coordinates
  -> authored rows + displayed post-edit context become seen
```

Large files dispatch to a worker. Head/tail-only insertion drift has a separately bounded path. Recovery does not grant whole-file authority. Recovery mechanics are `docs/tool-operating-reference.md:jeito-codeweave-pi-tool-operating-reference-and-coverage-audit/edit/repair-stale-handling-and-retry#3`; the mutation doctrine is `docs/harness-doctrine.md:navigation-harness-doctrine/mutation-doctrine#2`.

## 6. Structural blocks

At read time, `resolveStructuralBlocks` sends supported code/Markdown to one cached low-priority `web-tree-sitter` worker. Certified spans are filtered to blocks whose boundaries were completely displayed, then stored with the snapshot.

At mutation time, `REPLACE/DELETE/INSERT ... BLOCK AT` resolves only stored metadata. No parser, navigation backend, or provider is called. Missing/ambiguous certification returns `block_unavailable` and writes nothing. Certified-block operations are `docs/tool-operating-reference.md:jeito-codeweave-pi-tool-operating-reference-and-coverage-audit/edit/certified-structural-operations#3`; the certified-block rationale is `docs/decisions/proof-preserving-mutation.md:proof-preserving-source-authority-and-the-salvage-edit-engine/part-b-salvage-edit-engine/failure-boundaries#3`.

Supported grammars: TypeScript, TSX, JavaScript, Python, Go, Rust, Java, Kotlin, Markdown.

## 7. File operations and independent atomic landing

`DELETE FILE` and `MOVE FILE TO` require the exact current hash; stale recovery is forbidden. The engine rejects directories, symlink sources, root escapes, existing destinations, case-fold collisions, and mixed file/content operations for one source.

Content replacement stages a same-directory temporary file, preserves mode and macOS xattrs when present, revalidates the source, then renames atomically. Ordered locks prevent deadlock. Files land independently: a later file failure or cancellation does not roll back an earlier successful file, while staging/commit recovery remains local to the active file and reports exact outcomes. The `write`/whole-file surface is `docs/tool-operating-reference.md:jeito-codeweave-pi-tool-operating-reference-and-coverage-audit/write#2`; atomicity doctrine is `docs/harness-doctrine.md:navigation-harness-doctrine/mutation-doctrine#2`.

## 8. Document mutation and reconciliation

### Exact Pi mutation

```text
edit/write/delete/move completes
  -> public wrapper extracts affected Markdown paths
  -> scheduleQmdDocsRefresh(trigger=edit|write, exact paths)
  -> acquire the existing per-root docs transaction
  -> pi-nav projects current sections for changed files
  -> QMD deletes stale selectors, upserts changed section documents,
       and embeds changed content only through the persisted local, ZeroEntropy, or Voyage provider;
       a lexical lane never upgrades itself into provider work or model acquisition
  -> mutation authority remains independent of background refresh status
```

### External change discovery

```text
session-start / every-ten-tool / manual freshen
  -> acquire one per-root docs transaction
  -> discover eligible current Markdown through pi-nav project visibility (custom navigation ignore when configured, otherwise Git ignores)
  -> pi-nav projects byte-correct section selectors, ranges, hierarchy, and source hash
  -> QMD removes stale section identities, upserts changed sections, and publishes a generation bound to source fingerprints plus projection format
  -> persist lexical readiness independently from vector/provider/reranker health and record the admitted semantic provider

edit/write/delete/move
  -> enqueue exact paths through the same owner
  -> coalesce overlapping requests and wait during shutdown
  -> reconcile changed or missing Markdown identities incrementally
```

Every-ten-tool cadence coalesces a canonical detached QMD-only reconciliation request. [`index.ts`](../index.ts)::`startDocsCadence` constructs that fixed-purpose request; `handoffPendingCadence` owns its bounded deferred handoff. Both require the servicing session's continuing consent. Other immediate launches keep their own options and may service later cadence through their live consent callback; exported callers cannot establish deferred intent. Refusal or failed handoff preserves intent where possible and reports “service not established” through existing warning/audit surfaces; enqueue or launch acceptance does not establish successful source coverage. The exact-path mutation refresh queue in `src/core/qmd-docs-refresh.ts` remains separate and is awaited at shutdown.

Owners:

- refresh queue, path filtering, and shutdown waiting: `src/core/qmd-docs-refresh.ts`;
- section projection and QMD reconciliation: `src/core/qmd-docs-search.ts`;
- lifecycle transaction/state: `scripts/navigation-freshen.mjs` and existing lane-transaction owners;
- live Markdown parsing: bundled pi-nav.

Package postinstall never acquires QMD models: it verifies the shipped Core payload only. The explicit model provisioner (`scripts/qmd-model-provision.mjs` owns its description) is the sole acquisition owner — it transfers the pinned 318 MiB embedding and 610 MiB reranker GGUF files (972744128 bytes measured) only after explicit terms acceptance, verifies SHA-256/size identity, and reuses valid cached files offline. Project setup selects local, ZeroEntropy, Voyage, or lexical behavior without reacquiring models. codeweave-pi omits QMD's optional 1.19 GiB query-expansion model because structured docs retrieval never calls it.

There is no docs broker, MCP session, filesystem watcher, hierarchy cache, copied-store rollback, summary layer, or query-time repair. The runtime docs-retrieval contracts are `docs/evidence.md:current-evidence-map/documentation-retrieval-and-live-markdown#2`; query-time purity is `docs/harness-doctrine.md:navigation-harness-doctrine/query-time-purity-and-lifecycle-ownership#2`.

## 9. Docs query coordination

`docs_search` reads the current QMD index immediately. It never schedules indexing or waits for background refresh. Returned section selectors are projected against current pi-nav Markdown structure and rejected when source hashes disagree. Each returned `.md` file's first appearance in the extension session may attach exact numbered YAML frontmatter under the same source-authority contract as `read`, regardless of ranking score. Subsequent `docs_search` or `read` appearances omit unchanged frontmatter; a frontmatter digest change makes it eligible again. Ranked section snippets remain prepared evidence. `read` resolves a selected section again from current bytes and supplies any additional source authority. The retrieval contracts are `docs/evidence.md:current-evidence-map/documentation-retrieval-and-live-markdown#2`; the frontmatter schema is `docs/management.md:documentation-ownership-and-maintenance/frontmatter-schema#2`.

## 10. Core, Graphify, and bundled pi-nav lifecycle
The backend lifecycle map is `docs/evidence.md:current-evidence-map/lifecycle-and-backend-health#2`; operator expectations are `docs/setup.md:setup-health-repair-and-migration/backend-expectations#2`.

### Core

- `index.ts::registerCandidateAnalysisLifecycle` owns admission, scheduling and writer selection for the package-owned indexed code graph. Queries read ready evidence only and never prepare, build or repair it;
- Historically, `native/analysis/maintenance.ts::maintainAdmittedProject` ran inside the supervised maintenance child; V5 consolidated indexing into the native `pi-nav` `graph.sqlite` backend ([`../native/pi-nav/ARCHITECTURE.md`](../native/pi-nav/ARCHITECTURE.md));
- `scripts/pi-nav-build.mjs::checkCore` verifies the required maintenance payload and grammars, loads the adjacent kernel/bundle, and exercises the packaged code encoder. The package-relative `semantic-model` assets are distinct from QMD's GGUF cache, and there is no per-project model path or downloader;
- an explicit `architecture.enabled/autoPrepare: false` or `backends.crg.enabled: false` remains an honored prohibition of automatic code preparation rather than disposable predecessor configuration;
- failed or interrupted maintenance leaves indexed relations unavailable; automatic recovery is not implemented. Independent live Grep and Git evidence remain separate capabilities, not a promise of a fallback inside every prepared query;
- retired CRG bindings and stores are never read, adopted, migrated or deleted. They neither prove nor block code ownership, and independent Core coexists with them.
The retired CRG delivery record is historical reasoning only: `docs/decisions/r5-crg-clean-break.md:r5-crg-clean-break-stock-plus-one-watchdaemon-patch/decision#2`; the current Core owner contract is `docs/setup.md:setup-health-repair-and-migration/backend-expectations/core-code-navigation-and-local-semantics#3`.

### Graphify

- the Graphify lane is retired: map/path/explain and Graphify CLI requests are refused without preparing, refreshing, adopting, migrating or deleting a store;
- legacy Graphify preferences are diagnosed as refused and left byte-identical; no Python runtime, provision or refresh is ever scheduled;
- older graphify-out and retired-store corpus exclusions persist so old stores never become searchable source.

The observed Graphify shrink-failure record is historical reasoning for the retired lane, retained as evidence only; it does not authorize restoring any Graphify runtime, refresh or store operation.

Upstream Graphify behavior is `docs/upstream/graphify-official-docs-digest.md:graphify-official-docs-digest#1`.
### Bundled pi-nav

- `ls`, grep/find, smart read and structural diff use the archive-owned N-API addon;
- no prepared index, setup lane, command lookup, PATH fallback, provider, or query-time process is involved;
- canonical-root sessions are reused per Pi process and calls are FIFO per root; cancellation and deadlines remain cooperative;
- exact utility semantics remain distinct: `ls` observes directory shape, grep searches content, and find discovers paths.
The in-process addon lifecycle and rationale are `docs/decisions/pi-nav-owned-backend.md:owned-pi-nav-backend-as-an-in-process-n-api-addon#1`.

## 11. Shutdown and process cleanup

```text
session_shutdown
  -> always shutdownQmdDocsRefreshes
       await queued/coalesced docs reconciliation
  -> always shutdownStructuralBlockResolver
       terminate parser worker
  -> (retired Graphify stop refresh: none, the lane is retired)
  -> when PI_NAV_NO_AUTO_SETUP / read-only host policy applies: no heavy stop refresh
```

There is no heavy `agent_end` refresh. Orphaned refresh/parser processes are defects; diagnose process ownership and lane transaction tokens before killing unrelated processes. The normal lifecycle is `docs/setup.md:setup-health-repair-and-migration/normal-lifecycle#2`.

## 12. Setup, repair, and destructive boundaries

Query-time failure must not trigger repair. `/navigation-setup` reports installed runtime status and read-only Core/QMD verification commands; it executes no setup and requires no blanket Pi stop. The [setup workflow](setup.md#repair-decision-tree) owns approved changes:

- stage and verify a complete replacement package when required runtime assets are missing;
- initial docs preparation and targeted freshen (not a Core CLI or failed-store recovery route);
- provider/config changes;
- scope migration;
- index quarantine/restore/delete.

Destructive actions require explicit approval, a dry-run or exact plan, rollback material, and post-action verification. Automatic lifecycle never deletes or force-rebuilds an index.
Destructive boundaries and current limitations are `docs/current-truth.md:current-truth-and-future-work/known-limitations#2`.
