---
title: "Install, verify, and repair jeito-codeweave-pi runtimes"
description: "V5 Core and owned node:sqlite FTS5 BM25F docs installation, optional pi-nav model2vec / System One semantics, retired CRG/Graphify refusal, runtime checks, and unchanged existing-store boundaries."
tags: [jeito-codeweave-pi, setup, pi-install, sqlite-bm25f, owned-runtime, recovery]
created: 2026-07-25
updated: "2026-11-28"
status: active
owns: "Installation, verification, repair, and safe migration procedures"
audience: operator
code: [scripts/install-from-checkout.mjs, scripts/local-release.mjs, scripts/navigation-prepare.mjs, scripts/navigation-doctor.mjs, src/core/navigation-setup-planner.ts]
related: [docs/automatic-workflow.md, docs/current-truth.md, docs/decisions/r5-crg-clean-break.md]
---

# Setup, health, repair, and migration

This is the operator-facing source of truth. The current V5 default is Core (`pi-nav`, structural `refs`, and CodeGraph maintenance) plus the owned `node:sqlite` FTS5 BM25F documentation engine (`docs_search`) with zero GGUF downloads, optional `pi-nav` `model2vec` local embeddings, and optional cached `System One` (`OPENROUTER_API_KEY` / `JEITO_S1_MODEL`). Runtime dependencies are minimal (`diff`, `js-tiktoken`, `yaml`). `npm run install:codeweave-pi` owns standalone checkout bootstrap; npm owns dependency preparation. CRG and the Graphify Python backend are retired. Normal Pi startup and navigation queries never install or repair runtimes. `/skill:deep-navigation-onboard` configures private provider preferences; `/skill:navigation-setup` handles explicit project choices.

**Delivery status:** the source setup/package owners verify the Core `pi-nav` payload (`node scripts/pi-nav-build.mjs check-core --json`). Prebuilt, path-scrubbed `pi-nav` binaries ship for `darwin-arm64` (Apple Silicon macOS); Intel macOS and Linux hosts build locally from shipped Rust source with `cargo` via `npm --prefix extensions/codeweave-pi run pi-nav:build` (`postinstall` emits this instruction without failing `npm install`). Source and disposable checks do not establish cross-machine release acceptance.

No `node-llama-cpp` binary or local GGUF model download is required or installed. Owned `node:sqlite` FTS5 BM25F indexing runs directly on Node `22.19+` (`22.x`) or `24+` with zero API keys.

## State and ownership

| Path | Purpose |
|---|---|
| `~/.pi/agent/navigation.yaml` | Private global automation/provider preferences; never print secret values |
| `<installed-extension>/node_modules/` | Minimal runtime dependencies only (`diff`, `js-tiktoken`, `yaml`) — no `node-llama-cpp` and no local GGUF model cache |
| `<installed-extension>/.runtime/` | Retired Graphify venv is not provisioned (formerly created by `npm run nav:provision:legacy`) |
| `<installed-extension>/.runtime/.ready` | Not produced: the retired Graphify import/version and CLI checks never run |
| `<installed-extension>/native/analysis/runtime/` | Package-owned CodeGraph maintenance/kernel/workers, WASM grammars and pinned local code model |
| `<root>/.pi-navigation.json` | Per-project lane configuration and owned scope |
| `<root>/.pi/navigation/state.json` | Persisted lane/worker/refresh health |
| `<root>/.pi/navigation/qmd/` | Lifecycle-owned `node:sqlite` FTS5 BM25F documentation section index (and optional `model2vec` / cloud vectors when enabled) |
| `<root>/.pi/navigation/graphify/` | Retired Graphify artifacts, left untouched and never refreshed |
| `<root>/.pi/navigation/transactions/` | Per-lane cross-process transaction records |
| `~/.pi/navigation/projects/<slug>-<hash>/setup.log.jsonl` | Setup/freshen audit evidence (external store; zero writes into clean target repos) |
Retired CRG stores and configuration (for example a pre-existing `<root>/.code-review-graph/`) are left in place: they are never read, adopted, migrated, or deleted.

The bundled defaults enable policy-approved automatic Core and owned `node:sqlite` docs preparation. The Graphify lane is retired: its requests are refused and its existing stores are left untouched. Explicit host preferences remain host-owned; existing files and stores are not replaced. Missing cloud credentials keep zero-key local BM25F `docs_search` (and optional `pi-nav` `model2vec` when present) working out of the box; startup never installs packages or downloads GGUF models.

Project identity is the nearest valid nested root, including `.git` and `.pi-navigation.json` boundaries. Never inherit a configured parent merely because it is nearby.
The backend health map behind these paths is `docs/evidence.md:current-evidence-map/lifecycle-and-backend-health#2`.

## Normal lifecycle

| Trigger | Behavior |
|---|---|
| npm package install | Installs minimal runtime dependencies (`diff`, `js-tiktoken`, `yaml`). No `node-llama-cpp`, no global QMD command, and no GGUF model downloads. |
| npm `postinstall` | Runs `pi-nav-build.mjs check-core --json` against shipped `pi-nav` / Core assets only. It never downloads models and never provisions Python. |
| `/navigation-setup` | Reports Core asset presence and verification commands without installing or preparing anything; presence is not a successful runtime verification. |
| `session_start` | Selects eligible unowned projects for policy-approved Core maintenance; retired CRG stores are neither ownership evidence nor a refusal reason and are never adopted or migrated. Missing assets remain explicit, with no repair or migration. |
| first broad request | Reuses startup/root coordination and starts only work not already scheduled. |
| `before_agent_start` | No synchronous docs mutation; queries use the current verified stores. |
| every 10 completed tool calls | Detached QMD reconciliation only; the retired Graphify checkpoint is never scheduled. Queries do not perform preparation. |
| Markdown `edit`/`write`/delete/move | Enqueues exact changed paths through the existing per-root lane; QMD replaces only changed section documents and vectors. |
| `docs_search` query | Searches prepared QMD and verifies returned selectors against current pi-nav structure; query time never indexes or repairs. |
| `session_shutdown` | Waits for queued QMD mutation work; no Graphify refresh runs (retired). Read-only/no-setup policy suppresses heavy refresh. |
| `lsp_validate` / edit `CHECK LSP` | Starts or reuses only requested files' primary language servers through the first-party LSP client (`src/core/lsp-client.ts`). |

There is no heavy `agent_end` refresh.
These triggers realize the implemented runtime flows (`docs/automatic-workflow.md:implemented-runtime-flows#1`).

## Backend expectations

### QMD documentation lane

- The owned `node:sqlite` docs engine is the only persisted docs retrieval index. It stores `pi-nav`-projected Markdown section documents in one SQLite database using FTS5 BM25F, with optional `pi-nav` `model2vec` local vectors or optional cached `System One` (`OPENROUTER_API_KEY` / `JEITO_S1_MODEL`) / configured cloud rerankers.
- `pi-nav` is the only live Markdown parser. The docs index never persists a second hierarchy manifest, raw Markdown cache, summaries, or tags/reference extraction.
- Normal lifecycle reconciliation scans current eligible Markdown, computes current section identities/hashes, deletes stale section records, and upserts changed sections into `node:sqlite` FTS5 (and updates optional semantic vectors only when configured).
- Lexical BM25F search is always available out of the box with zero API keys and zero GGUF downloads. Hybrid semantic ranking is optional and uses `pi-nav` `model2vec`, cached `System One` (`OPENROUTER_API_KEY` / `JEITO_S1_MODEL`), or an explicitly selected cloud provider; [provider selection below](#select-qmd-semantic-inference) owns the current defaults. Cloud modes send section/query text for inference but do not upload a managed corpus.
- Exact Pi Markdown mutations enqueue affected paths through the existing per-root transaction and coalescing owner. External changes are discovered by lifecycle reconciliation; there is no docs filesystem watcher.
- `docs_search` is read-only. It returns compact current section selectors after source-hash and pi-nav structure checks. `read` owns outline, section, range, subtree, and editable current bytes.
- Automatic lifecycle never deletes or force-rebuilds user data. Failure remains explicit in config/state/doctor output; repair is an approved setup action, never a query side effect. The runtime docs-retrieval contracts are `docs/evidence.md:current-evidence-map/documentation-retrieval-and-live-markdown#2`.

#### Select QMD semantic inference

Owned `node:sqlite` FTS5 BM25F lexical search works immediately with zero API keys and zero model downloads. Optional semantic enrichment supports:

1. **Zero-key local BM25F + optional `pi-nav` `model2vec` (default):** credential-free, private, and requires zero GGUF downloads (`node-llama-cpp` and external 928 MiB GGUF caches are removed in V5).
2. **Optional cached `System One` (`OPENROUTER_API_KEY` / `JEITO_S1_MODEL`):** opt-in semantic ranking/triage via OpenRouter with local result caching. Setup never asks for, prints, or writes the key.
3. **ZeroEntropy:** optional already-configured `ZEROENTROPY_API_KEY` for `zembed-1` and `zerank-2` cloud inference. Setup never asks for, prints, or writes the key.
4. **Voyage:** optional already-configured `VOYAGE_API_KEY` (`voyage-4-large` and `rerank-2.5`). Read the effective model/dimension identity from configuration and receipts; do not infer an existing index's identity from a new default. Setup never asks for, prints, or writes the key.
5. **Lexical only:** pure `node:sqlite` FTS5 BM25F with no external model or provider work.

`/navigation-setup` reports asset presence and verification commands; it does not configure a project or provider. The guided [navigation-setup workflow](../skills/navigation-setup/SKILL.md#2-preview-provider-capable-work-before-approval) owns provider preview: resolve `auto` before execution, disclose locality and whether content leaves the machine, and obtain approval for the actual provider/model/write set. Never execute `auto` first or silently substitute a different provider.

An explicit project override is optional:

```bash
npm run nav:freshen -- docs --path /absolute/project --docs-provider local
npm run nav:freshen -- docs --path /absolute/project --docs-provider zeroentropy
npm run nav:freshen -- docs --path /absolute/project --docs-provider voyage
npm run nav:freshen -- docs --path /absolute/project --docs-provider openrouter
npm run nav:freshen -- docs --path /absolute/project --docs-provider lexical
```

The choice persists as `backends.docs.embeddingProvider` in `<root>/.pi-navigation.json`. `docs_search` never downloads models or installs native dependencies at query time.

### Core code navigation and local semantics

`native/analysis/maintenance.ts::maintainAdmittedProject` reuses CodeGraph initialization and incremental sync. The ordinary lifecycle in `index.ts::registerCandidateAnalysisLifecycle` owns automatic admission, scheduling and writer selection; queries only consume admitted ready evidence or useful live source. A session's local busy/failure outcome does not determine whether another session has since published a ready shared index. A stored `failed` record retains no cause; `building` alone distinguishes neither a live writer nor an interrupted run. Neither permits automatic recovery, reset or adoption of legacy stores.

`scripts/pi-nav-build.mjs::checkCore` checks the required `pi-nav` / maintenance payload and grammars, loads the adjacent kernel/bundle, and exercises the native code encoder when present. No per-project model path or GGUF downloader is needed.

**Explicit Core refresh is privately operator-proved, not adopted into installed B.** `scripts/navigation-freshen.mjs::freshenCode` exposes the `code --path <root> --json` action. A source-matched Darwin ARM64 candidate passed real CLI-to-registered-reader checks for initialization, unchanged refresh, edits, rename/removal and exclusions; Node22.19 reopening and malformed-ready refusal were exercised. Compatibility now precedes `building` publication under writer ownership; refusal preserves protected data/status while allowing SQLite coordination bookkeeping. During refresh, readers retain current live source without borrowing the unavailable indexed run, then consume the newly published ready run. This is not permission to use an old installed command against unsafe stores, adopt the candidate or recover a failed store. [Current delivery and ordinary-use limits](current-truth.md#current-delivery-and-ordinary-use-limits) owns proof scope; package verification and actual-root readiness remain separate. [Automatic lifecycle](automatic-workflow.md#indexed-lifecycle--ordinary-startup) owns root admission, consent and scope limits.

#### Activate a bounded project without Git

Git is not required: an existing package manifest can already establish a bounded root. For an unmarked folder, use `navigation-setup` to select the exact root and preview its code/docs scope, automatic-work settings, storage and provider policy. Do not run `git init` just to enable indexing, create an empty marker as a consent shortcut, or overwrite an existing opt-out.

After approval, the existing `.pi-navigation.json` is the activation/configuration owner. For a **new, code-only** project, this example explicitly excludes one generated directory and prevents automatic docs preparation; replace that exclusion with the actual approved project-relative paths:

```json
{
  "architecture": { "enabled": true, "autoPrepare": true },
  "scope": { "include": ["."], "exclude": ["generated"] },
  "docs": { "enabled": false, "autoPrepare": false }
}
```

Start Pi in the selected root with the prepared package present. Existing machine startup permission, hard disables and resource limits still govern Core; the project file does not override them. Inspect actual indexed-run evidence before claiming the graph is ready. Keeping automatic work disabled is valid; the locally implemented `code` action above still needs real operator acceptance and is not recovery permission. The installed predecessor and source candidate must not be described as the same capability.

Docs are a separate choice. Before enabling them, preview `npm run nav:prepare -- --path /absolute/project --dry-run --json` from the extension root and resolve the actual provider; `auto` is not a local-only promise. This dry-run plans QMD, **not Core readiness**, and a missing package can independently make its plan non-automatic. Root admission and code-corpus policy are source/dry-run checked; this recipe is not a new end-to-end non-Git maintenance or every-provider proof.

### Retired CRG (historical)

- CRG is not a supported route. Its runtime module, adapter, capability-registry entry, setup routing, and bundled `native/crg` source are retired. `npm run nav:provision` runs `node scripts/pi-nav-build.mjs check-core --json`; it never provisions Python or downloads GGUF models.
- Existing CRG stores, bindings, and configuration are never read, adopted, migrated, or deleted. A present `.code-review-graph/graph.db` is not current lane health, and repairing it is not codeweave-pi setup work.
- The clean-break delivery record is historical reasoning only: `docs/decisions/r5-crg-clean-break.md:r5-crg-clean-break-stock-plus-one-watchdaemon-patch#1`.

### Graphify (retired)

- Graphify cross-domain maps and public Explore/Trace are retired. The wrappers are not registered, so former map/path/explain calls cannot execute; Graphify CLI lane requests are diagnosed as retired without changing state. Python/Graphify absence is not a setup gap.
- Nothing provisions, updates, refreshes or repairs a Graphify runtime or graph; `npm run nav:provision:legacy` is not run, no `.runtime` venv is produced, and global Graphify and `GRAPHIFY_BIN` are ignored.
- Existing Graphify stores stay byte-identical and are never adopted, migrated, refreshed or deleted. Legacy graph/preferences are diagnosed as refused.
- `GRAPH_REPORT.md`, `cluster-only`, deep extraction, and provider-rich rebuild commands are retired; they are not run and recommend no provider.
- Older graphify-out and retired-store corpus exclusions persist so old stores never become searchable source.
The retired Graphify lifecycle record is `docs/automatic-workflow.md:implemented-runtime-flows/10-core-graphify-and-bundled-pi-nav-lifecycle/graphify#3`.

### Bundled pi-nav

- `ls`, grep/find, smart read and structural diff load a precompiled N-API addon from the extension package. Ranked Grep additionally uses indexed Core when eligible. `native/pi-nav/artifacts.json` supplies supported target/path declarations only. The build/package owner verifies staged-file checksums against `RELEASE-MANIFEST.json`; live addon build-info checks establish version/target/capability compatibility, not cryptographic authenticity.
- Precompiled `pi-nav` release targets ship for `darwin-arm64` (Apple Silicon macOS). On Intel macOS (`darwin-x64`) and Linux (`linux-arm64` / `linux-x64`), build locally from shipped Rust source with a Rust/`cargo` toolchain via `npm --prefix extensions/codeweave-pi run pi-nav:build`. Windows remains unverified.
- On `darwin-arm64`, users do not need to compile `pi-nav`. Cargo, `npm run pi-nav:build`, signing, and package assembly are contributor/release-CI responsibilities (or the explicit local-build path on Linux / `x86_64`).
- There is no prepared pi-nav lane, PATH fallback, runtime downloader, or hot repair from a query.
- Never substitute Unix grep/find/fd/rg semantics inside public tools.
The in-process addon decision is `docs/decisions/pi-nav-owned-backend.md:owned-pi-nav-backend-as-an-in-process-n-api-addon#1`; the pi-nav lifecycle flow is `docs/automatic-workflow.md:implemented-runtime-flows/10-core-graphify-and-bundled-pi-nav-lifecycle/bundled-pi-nav#3`.

### Syntax and LSP validation

- Post-commit syntax diagnostics reuse the supervised structural worker and bundled grammars only; there is no grammar downloader or delimiter fallback. They never block or roll back write/edit. Unsupported code-like extensions, failures/cancellation, and before/after content above 2 MiB report unavailable; extensionless/`.txt`/`.log` stay silent.
- `lsp_validate` is explicit and scoped to requested files/directories (maximum 100). It launches or reuses only the requested files' primary language servers via first-party `src/core/lsp-client.ts` and `src/core/lsp-validation.ts`, and never auto-installs binaries, formats, autofixes, runs auxiliary scanners, or scans the project unless `paths:["."]` is explicitly requested.
- `CHECK LSP` inside an edit section runs once for that final landed canonical file. Missing/unlanded files are skipped; empty unconfirmed results are never called clean. After changing extension registration, reload/restart Pi and directly verify `lsp_validate`; current source registration alone is not loaded-tool proof.
- Closure fixtures prove deterministic diagnostics/clean/unconfirmed/unavailable/failure states, two-phase push settling, per-server serialization, cross-server concurrency, deadline/cancellation (`$/cancelRequest`), package/loose/Deno/monorepo roots, process-group shutdown/reaping, bounded progress, process-global shutdown/reset, and fresh AgentSession standalone/inline execution after reload. Ordinary tests use deterministic local stdio servers and never install or download.

#### Language server discovery, roots, and diagnostics

`src/core/lsp-client.ts` owns language server lifecycle, stdio JSON-RPC 2.0 transport, root detection, stderr capture, and built-in primary server specs (`typescript-language-server` preferring local `node_modules/.bin`, `rust-analyzer`, `pyright-langserver`/`pylsp`, and `gopls`); `src/core/lsp-validation.ts` owns scoped orchestration, deadline/cancellation bounds, and result rendering.

- **Discovery and overrides:** Built-in specs resolve existing binaries from local `node_modules/.bin` (TypeScript) or `PATH`; no binaries are downloaded or installed automatically. Workspaces may declare custom stdio servers in `.pi/lsp.json` (or legacy `.pi-lens/lsp.json`).
- **Root detection:** Roots resolve file-relative, not cwd-relative — walking up from the file's directory to the nearest project marker (`package.json`, `tsconfig.json`, lockfiles, `Cargo.toml`, `pyproject.toml`, `go.work`/`go.mod`), honoring exclusions (such as `deno.json`/`deno.jsonc` for TypeScript), and falling back to the file's directory for loose files.
- **Direct stderr diagnostics:** `src/core/lsp-client.ts` retains the trailing 4 KiB of each server's `stderr` directly in memory and surfaces spawn/exit errors and captured stderr inline in the per-file `unavailable` note and harness envelope. There is no external session log file to inspect.

#### Broken proxy shims

A **broken proxy shim** — a dispatcher binary present on `PATH` that exits immediately because its underlying toolchain component is not installed (for example, rustup's `~/.cargo/bin/rust-analyzer` proxy exiting with `Unknown binary 'rust-analyzer' in official toolchain`) — spawns and terminates immediately with a non-zero exit code.

- **Diagnosis:** Read the per-file `unavailable` note returned by `lsp_validate`, which includes the exit code and the trailing captured `stderr` directly. Confirm by running the server binary with `--version`; if it reports a missing toolchain component, install that component from the upstream toolchain and rerun `lsp_validate`.

## Install, update, and repair codeweave-pi

Default prerequisites: Pi `>=1.5.0` (`1.6+` recommended), Node `22.19+` within `22.x` or Node `24+`, npm, and Git. Node 23 lacks required built-in `node:sqlite` APIs; Node 22 remains supported with its built-in SQLite module. No `node-llama-cpp`, no GGUF model downloads, and no Python runtime are required.

```bash
# Complete jeito suite only after an immutable ref and the prepared Core payload are published:
pi install git:github.com/alehdezp/jeito@<immutable-ref>

# codeweave-pi only from a cloned jeito checkout with publisher-prepared Core assets:
git clone git@github.com:alehdezp/jeito.git jeito
cd jeito
npm run install:codeweave-pi
```

For a local path, Pi only records the source; it does not run npm lifecycle scripts. A source checkout runs a frozen production npm install inside `extensions/codeweave-pi` (`diff`, `js-tiktoken`, `yaml` only), with workspace resolution disabled. A prepared archive instead retains its sealed dependency tree: run `node scripts/install-from-checkout.mjs` from the extracted extension root, and the installer verifies `RELEASE-MANIFEST.json` without reinstalling dependencies. A damaged prepared package fails closed; restore the publisher artifact rather than deleting its manifest or running npm over it. Postinstall runs `pi-nav-build.mjs check --json` and never downloads models. Keep the registered directory at the same path.

Sealed-archive verification checks the complete manifest inventory, exercises the addon, CLI and code model, and loads the maintenance runtime. It does not require `readelf`, `otool`, `file` or `codesign` on the consumer. The publisher audits architecture, linkage, deployment floors and applicable signatures before sealing; unsealed/source checks retain those developer-tool audits. This does not relax binary compatibility or supply missing system libraries: Linux's mandatory QMD library prerequisites are recorded in [requirements.md](requirements.md).

Prepared standalone archives use local-path registration, not Pi-managed Git installation. Pi's Git installer reruns npm lifecycle scripts, which can rewrite sealed dependency bytes; the release manifest correctly refuses that changed tree. A standalone Git/npm publication channel remains a separate delivery decision, not an implied capability of this archive.

### Zero-key docs index and optional semantic providers

V5 replaces the legacy `node-llama-cpp` / 928 MiB GGUF download flow (`scripts/qmd-model-provision.mjs` is removed) with the owned `node:sqlite` FTS5 BM25F docs engine:

```bash
cd "<installed-extension-root>"   # extensions/codeweave-pi itself, not the suite root
npm run nav:provision             # runs node scripts/pi-nav-build.mjs check-core --json
npm run nav:doctor -- --path /absolute/project --json
```

- `docs_search` works offline out of the box using `node:sqlite` FTS5 BM25F with zero API keys and zero model downloads.
- Optional local semantic embeddings use `pi-nav` `model2vec` when bundled; optional cached `System One` ranking uses `OPENROUTER_API_KEY` (and optional `JEITO_S1_MODEL`) when configured in your environment.
- Project prepare/freshen and all queries never download GGUF models or mutate package state.

### Stage, verify, and adopt a prepared version

Keep editable development source separate from installed runtimes. Keep runnable owner A unchanged, and stage complete version B at a different, stable path. Staging and read-only verification require no process stops. Pi's local registration references that path; it does not copy the package.

1. **Verify B before switching.** From its extension root, run `node scripts/pi-nav-build.mjs check-core --json` and `npm run validate:inner`. All must pass before activation. These checks do not register B or manufacture missing Core assets. Do not run the installer yet: it also registers the package.
2. **Preview the sole effective owner and its scope.** Inspect `pi list`, user and consumer-project settings, automatic discovery and aggregate filters. Back up affected configuration and obtain explicit activation approval; change it only through supported Pi controls. An auto-discovered checkout can load with no `packages` entry; `pi remove` alone cannot exclude it. Either switch the whole aggregate or use `pi config` to disable only its overlapping Codeweave resources before selecting standalone B. Preserve unrelated resources and whether registration is user-global or project-local. In a suite checkout, `skills/jeito-setup/SKILL.md`, “Move, update, or switch the effective owner,” owns the shared transaction procedure.
3. **Coordinate activation and adoption.** Remove or exclude A, then register B, allowing no startup or reload between commands. For **user-global** registration, use `node scripts/install-from-checkout.mjs` from standalone B, or `npm run install:codeweave-pi` from its suite root. This installer repeats readiness gates and adds B; it never removes A and accepts no scope flag. Do not follow it with a second `pi install`. For **project-local** registration, finish step 1 separately, then use `pi remove <A> -l --approve` and `pi install <B> -l --approve` from the same approved consumer project; do not use the global-only installer. Registration is not atomic. Fully restart adopting processes: same-path reload retains the native handle, and fresh-process adoption is the verified operating procedure for A/B switches. Quiesce old-version writers to a shared project store before enabling new-version maintenance; concurrent old/new maintenance is not proved. An addon-mapping snapshot is not a complete consumer inventory.
4. **Verify the fresh process, then retain rollback.** Confirm the resolved extension and native paths belong to B and exercise the actual registered tools, including the changed native contract and any claimed hybrid documentation mode. Registration success or a package receipt alone does not prove adoption. If activation fails, remove/exclude B and restore retained, verified A through the same procedure. Keep stores unchanged; package rollback does not roll back project data.

**Shortcut for a development checkout.** `npm run release:local -- --activate` (from `extensions/codeweave-pi`) performs steps 1–3 for user-global registration: it builds the analysis runtime from the active release's grammars and code model, packages a development archive, extracts it to `~/.local/share/jeito/codeweave-pi/releases/<name>`, runs the three step-1 checks, backs up `settings.json`, swaps the registration, and refuses if anything other than the codeweave-pi entry changed. Omit `--activate` to stage and verify only. Add `--prune` to delete older releases except the new and previous ones; a release whose native addon a running Pi process still maps is kept. It does not compile Rust (run `npm run pi-nav:build` first when native sources changed; the script warns when they are newer than the addon), and step 4 still applies after restart.

Inventory actual resource paths on both sides, not a remembered resource count. If an existing development skill remains intentionally owned by the aggregate, disable its duplicate in B before adoption rather than silently moving or duplicating it.

An in-place update remains a controlled alternative only after all consumers of that tree stop. For a development checkout, select the intended source revision, prepare matching source and artifacts together, then restart and verify; Pi package update does not update local source paths. A pinned Git ref is not version-isolated storage: Pi-managed Git updates reset, clean and reinstall in one host/repository-keyed directory. Remote standalone delivery still needs a separately selected channel; Pi Git sources cannot address a monorepo subdirectory.
This realizes the package-installation flow (`docs/automatic-workflow.md:implemented-runtime-flows/1-package-installation-and-folder-startup#2`).

After restart, eligible projects use existing automatic preparation policy. Verified local models make local inference available; they do not override an existing `auto` or cloud-provider selection. Choose local explicitly for a local-only witness and record any project override. Use `/skill:deep-navigation-onboard` for deliberate provider changes and `/skill:navigation-setup` for explicit project overrides; neither is a mandatory per-project Core database/model-path configuration step.

### Verify the actual loaded runtime

Run `/navigation-setup` in the adopting session to identify its extension root and read-only verification commands. In a registered SDK check, inspect each tool's `sourceInfo.path`; in that same process, `process.report.getReport().sharedObjects` identifies mapped native paths. An external check can inspect a verified Pi PID with `lsof -p <pid>` on macOS or `/proc/<pid>/maps` on Linux. Do not confuse a child verifier's PID or mapped paths with the interactive session's. File hashes on disk alone do not establish the bytes already mapped by a long-running process.

Exercise the changed behavior in that process against known, current consumer source. For the FILE/focus regression, use a bare-file Grep target and a question plus `file:symbol` target with `focus:['callees']`. Check FILE interpretation, the focused owner and callee source outside its body, numbered source rows and their authority receipts—not just tool names or a successful return. For hybrid documentation readiness, require the registered `docs_search` reply to identify hybrid mode and the selected local inference policy; a lexical-only response is not that proof. Report limitations instead of hiding them to meet a text budget.

| Evidence | What it establishes |
|---|---|
| Source checks | Current source contracts and focused behavior; not compiled or loaded identity. |
| Build checks | A candidate's compiled inputs and capabilities; not installation. |
| Package checks | The complete prepared inventory and integrity; not every individual lane's health or process adoption. |
| Isolated installation | Registration and actual tool behavior from that payload in its tested fresh processes and platform. |
| Live operation | The intended session loaded the selected owner and passed the relevant source-backed tool checks. |

Keep platform, Node/Pi versions, package identity, tested project and actual registered outputs with the receipt. An A → B → A test using fresh children proves switching and rollback in those children, not uninterrupted service or safe mixed-version writers. Do not broaden private Darwin ARM64 evidence into Linux or public-release acceptance.

### Verify Core

`/navigation-setup` reports the exact installed path and a read-only verification command; it does not run setup. From that package root, use `node scripts/pi-nav-build.mjs check-core --json` (equivalently `npm run nav:provision`) to verify Core. Neither checks whether a project's code index is ready, and neither needs a Pi stop. Missing Core assets require a complete prepared package through the staged-update flow (or `npm run pi-nav:build` on `x86_64`), never an in-place repair of a loaded runtime. The former Graphify provisioning step and GGUF model provisioner remain retired.

Provider/model/API configuration remains private in `~/.pi/agent/navigation.yaml`. Backend child environments receive only admitted values, and diagnostics redact secrets.

### Contributor native rebuild and runtime reconciliation

This is the editable-source workflow, not a requirement for ordinary users receiving precompiled artifacts. A Pi restart reloads extension source but **does not compile changed Rust**. A successful `pi-nav:check` proves artifact compatibility and smoke behavior; without a matching source/build record it does not prove that the binary contains the latest source changes. The package version alone is not a freshness check.

The owned `node:sqlite` FTS5 BM25F docs engine lives directly in `extensions/codeweave-pi/src/` with zero external `node-llama-cpp` or GGUF runtime to compile or bundle.

`[pi-nav:incompatible_addon] ... lacks matches_corpus_v1` or `ranked_file_v1` identifies a missing native contract, not a formatting error in the request. Package version/API equality and reload do not prove that capability exists. Verify `getBuildInfo().capabilities` on the actual artifact, deliver a complete matching package through the approved A/B flow, fully restart adopters, and repeat the failed request. Never bypass admission, substitute an unrestricted scanner or copy only a newer addon into an otherwise unverified package.

Grep startup checks the **loaded addon** against `src/core/pi-nav-native.ts::PI_NAV_GREP_CAPABILITIES` without creating project sessions or scanning source. An incompatibility is reported to the operator and to prompts using Grep; unrelated tools are not disabled. `scripts/pi-nav-build.mjs::inspectAddonAndSmoke` uses the same base/Grep capability contract and runs registered directory Matches, an independent-child exclusion, a policy-aware census and a conflicting-query refusal before accepting a build/package. These checks detect feature skew even when package and API versions agree. They never compile or repair during queries/startup. An already-stale source identity still requires restart before this check, rather than loading more changed code into the old process. A stopped-Pi offline rebuild of the matching addon/CLI followed by a live `output:"matches"` call and a refused conflicting `pattern`+`query` pair confirmed this Grep gate in the current checkout on 2026-09-21; that is one machine's post-rebuild evidence, not a fresh-install or cross-machine result.

When source changes introduce native requirements, develop them in the unregistered candidate described below, then deliver matching source and native artifacts together through the existing build/package owner. Editing the active checkout's TypeScript and testing a newer addon only in `.tmp` leaves the installed tool broken; a candidate receipt is not a deployment receipt. After deployment, a full process restart is required: extension reload refreshes TypeScript, but codeweave-pi's native session cache and Node's loaded addon remain process-owned. The builder's per-file atomic rename avoids truncating a mapped binary; it does not hot-activate the new addon or make the pair replacement transactional.

1. Run `jeito-setup` registration inspection first. Preserve the existing aggregate or standalone owner; do not register a second codeweave-pi copy to repair native code. Keep host configuration and project preparation separate.
2. Ensure the checkout's declared development dependencies and Rust/C toolchain are prepared. Use the owning npm lifecycle if dependencies are missing; do not install an arbitrary global/latest build helper. Stop every Pi process using this checkout before changing its installed addon/CLI, not just the conversation requesting the build.
3. From the monorepo root, run the same owner commands on either supported platform:

   ```sh
   npm run pi-nav:build --workspace @alehdezp/codeweave-pi &&
   npm run pi-nav:check --workspace @alehdezp/codeweave-pi -- --json
   ```

   Build failure stops the sequence: do not register, activate, or claim freshness. The script builds and checks addon and CLI candidates before per-file replacement. macOS checks architecture, relocatable/system dependencies, deployment floor and development signature. Linux checks architecture, runtime paths and the glibc 2.28 ceiling; use a compatible build environment rather than relaxing that ceiling. Current supported targets are Darwin ARM64 and Linux ARM64—not every macOS/Linux architecture or libc.
4. Restart Pi in the intended consumer project and resume the conversation. Verify registration/resource identity and exercise representative actual tools against known source. Keep package compatibility, changed-behavior proof and loaded-process proof separate. These commands do not activate A1, choose a provider, prepare project indexes or establish production release readiness.

When Pi must remain running, a contributor may build a candidate in a separate **unregistered source snapshot**, with output paths confined there, using the same build/check script. Record source identity and verify that installed artifacts remain unchanged. This is candidate proof only, not installation or activation; a dependency-linked candidate also does not prove a clean-machine installation. Prefer prepared A/B delivery for adoption. The stopped-process rebuild above is a development reconciliation alternative, not the ordinary-user update procedure.

The Core payload additionally needs the maintained analysis build, existing CodeGraph WASM grammars and the pinned local code model. `analysis-build --output-dir <isolated-directory> --maintenance-grammars <canonical-existing-directory> --semantic-model <canonical-existing-directory>` stages those inputs without downloading them. `analysis-candidate.mjs --build` accepts the same asset inputs on first assembly and reuses its candidate assets afterward; its final `check-core` is still isolated evidence. `pi-nav-build.mjs::copyPackageSources` includes these runtime assets, and `packageRelease` checks Core both before and after copying. Publisher dependency staging, signing and installed journeys remain separately authorized release work.

## Diagnostics and guided project preparation

`/navigation-setup` reports asset presence and the stopped-Pi Core/QMD verification command. It never installs or prepares a project. Use the `navigation-debug` skill for project root, lane/provider policy and artifact diagnosis. The retired Graphify `.ready`/CLI checks never run and certify nothing.

## Repair decision tree

1. **Wrong root/scope**: stop. Correct nested-root identity or owned include roots before indexing.
2. **Missing runtime assets**: obtain the complete prepared Core package, then verify it. A missing optional Graphify executable is retired, not repaired; no provision step runs. Never add a global/PATH fallback.
3. **Indexed code lane unavailable**: distinguish a local preparation attempt from shared index readiness. `check-core` verifies the packaged runtime and encoder, not a project's store; inspect the project's `maintenance-status.json` and a registered query's validated `indexedRunId` separately using `navigation-debug`. Local busy/unavailable plus a successful query against the ready shared run needs no store repair. If the shared store itself remains `building` or `failed`, preserve it and diagnose the interrupted maintenance; automatic recovery is not implemented, and resetting or rebuilding an existing store requires a separately approved recovery plan. Retired CRG stores are never consulted, adopted or repaired as setup work.
4. **Graphify (retired)**: not a repair surface. A retired map/path/explain or provision request is refused without modifying existing stores; no refresh, deep repair or reconstruction is performed.
5. **Docs index pending or stale**: inspect `nav:doctor`, selected provider, source/index identity, and lifecycle audit. Owned `node:sqlite` FTS5 BM25F needs no GGUF downloads; if an optional cloud provider (`OPENROUTER_API_KEY`, `ZEROENTROPY_API_KEY`, or `VOYAGE_API_KEY`) is unavailable, lexical BM25F remains ready. Do not delete the index automatically.
6. **Provider unavailable**: lexical mode may remain ready; hybrid mode reports pending vectors rather than silently claiming semantic readiness. Never substitute ZeroEntropy for local mode or download local models for `auto`.
7. **Public query failure with a healthy index**: compare direct backend output and current pi-nav structure before changing setup.

Docs health is the QMD index identity, section/source hash coverage, and pending-embedding count. A Git-dirty repository alone does not make docs stale.
The lifecycle setup-repair flow is `docs/automatic-workflow.md:implemented-runtime-flows/12-setup-repair-and-destructive-boundaries#2`; current limitations are `docs/current-truth.md:current-truth-and-future-work/known-limitations#2`.

## Docs migration and cleanup

The clean break uses QMD only:

1. Run normal docs freshen into the configured `.pi/navigation/qmd` index.
2. Require current root/index identity, expected section count, and truthful lexical/hybrid health.
3. Confirm `.pi-navigation.json` contains the QMD docs backend and no obsolete query command or transport.
4. Exercise `docs_search`, then use `read` for one returned section and verify current source authority.
5. Leave old user-owned backend directories untouched; jeito-codeweave-pi does not delete them automatically.

Retired Graphify destructive migrations do not run; store quarantine/deletion is out of scope for the retired lane.

## Readiness verification
These checks correspond to the release validation tiers (`docs/evaluation-workflow.md:agent-evaluation-workflow/release-implementation-validation-tiers#2`).

### Docs

- `node scripts/pi-nav-build.mjs check-core --json` verifies Core and `node --experimental-strip-types --test tests/v3-qmd-database.test.mjs tests/v3-qmd-docs-search.test.mjs` verifies the owned `node:sqlite` FTS5 BM25F docs engine with zero downloads;
- repo/root/QMD-index identity matches config;
- owned paths do not cross nested project or internal-cache boundaries;
- exact mutation and external lifecycle reconciliation update only changed section identities;
- no-change reconciliation performs no provider work;
- lexical readiness works without credentials; hybrid readiness requires zero pending embeddings;
- `docs_search` reports QMD engine/model/privacy/freshness diagnostics and does not synchronously parse or rebuild the corpus;
- every returned selector is checked against current pi-nav Markdown structure and source hash;
- `read` opens the selector concisely and preserves ordinary current-byte edit authority.

### Graphify (retired)

- the retired lane is diagnosed as refused: no graph path resolution, generation verification, source-drift refresh, publication, or `GRAPH_REPORT.md` maintenance is performed;
- older graphify-out and retired-store corpus exclusions persist so old stores never become searchable source;
- no query-time provider/deep extraction occurs for the retired lane and no store is modified.

### Public contract

- schemas expose current fields only;
- native relationships/ranks/scores/diagnostics survive rendering;
- query-time calls start no index preparation/repair, runtime installation/build or model acquisition; policy-permitted query embedding/reranking uses verified semantic assets and reports provider/privacy status;
- exact live rows may certify hash authority; locators do not;
- read/edit use eight-hex hashes and natural operations.
Edit authority is `docs/harness-doctrine.md:navigation-harness-doctrine/source-and-mutation-authority#2`; native-output survival is `docs/harness-doctrine.md:navigation-harness-doctrine/native-output-doctrine#2`.

## Focused verification

For runtime/setup changes, start with the owning boundary and then the affected lifecycle:

```bash
node --test --test-concurrency=1 tests/v3-navigation-provision.test.mjs tests/v3-backend-registry.test.mjs
npm run validate:checkpoint
PI_NAV_TEST_PYTHON=/absolute/python3 npm run validate:release
```

`tests/v3-pi-nav-package.test.mjs` keeps archive/install verification opt-in: `PI_NAV_TEST_PACKAGE=1` permits archive construction and isolated Pi lifecycle checks; `PI_NAV_RELEASE_ARCHIVE` selects an existing archive for those checks. Neither belongs to a source-only verification run. `PI_NAV_TEST_CORE_RUNTIME=/absolute/sealed/runtime` independently enables byte-exact Core staging and the mocked dependency-failure/signing boundary without installation or deployment. Skipped archive checks are not release acceptance.

Escalate only when the changed contract justifies it and the command's provisioning/install effects are authorized. Loaded Pi execution can establish the specific runtime/tool behavior exercised; no model is required for release. Bounded natural-use checks follow task-specific authorization and `docs/evaluation-workflow.md:agent-evaluation-workflow/required-baseline#2`. Never inspect or configure API keys.
