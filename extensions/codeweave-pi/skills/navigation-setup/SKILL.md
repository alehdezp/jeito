---
name: navigation-setup
description: Prepare, freshen, repair, or migrate jeito-codeweave-pi after explicit approval. Use for Core, QMD, root/scope, worker, and prepared-artifact readiness; use navigation-debug first for read-only diagnosis.
disable-model-invocation: true
updated: "2026-10-02 15Z"
---

# Navigation Setup

Use this skill only after the user approves changing setup state. For a foreign-repository symptom, begin with `navigation-debug`; diagnosis is read-only, setup is not.

`/navigation-setup` is a read-only asset-status command, not a project configurator. This skill owns guided preparation after approval; distinguish package verification, Core refresh and Docs preparation rather than treating any one as whole-project readiness.

## Non-negotiable boundaries

- Query-time navigation never builds or installs runtimes, prepares or repairs indexes, embeds repository nodes, acquires models, or changes indexed content. Policy-permitted query embedding and reranking may use an already verified semantic lane; respect its reported provider, privacy and fallback status. See `docs/automatic-workflow.md` → Navigation query.
- SQLite query coordination files are not index maintenance. Do not infer permission to repair or refresh from their presence.
- Do not inspect, request, print, or configure API keys.
- Do not silently reduce configured AI-summary or embedding quality to make a lane appear ready.
- Do not automatically delete, rebuild, or migrate an index.
- Do not broad-scan a project root when a configured owned scope exists.
- Do not use shell/lexical fallback as a substitute for a broken prepared lane.
- Prepared docs artifacts and state remain under setup-owned `.pi/navigation/**`; the indexed Core store is machine-side under `storage.indexRoot`, and bundled pi-nav is shipped code, not prepared state. Retired Graphify stores are left untouched—never adopted, migrated, refreshed or deleted.
- Complete live hash-certified source can authorize edits; setup readiness does not make an edit appropriate.
- `.pi/navigation/ignore` is user-controlled search policy. Never create or edit it automatically; diagnose the effective layers, preview exact denials/re-inclusions and obtain approval for the contents. It layers over Git rules; it does not replace them.

## Approval levels

| Level | Examples | Approval required |
|---|---|---|
| Read-only diagnosis | doctor, audit, dry-run, artifact/process/lock inspection | no additional setup approval |
| Non-destructive preparation | first local lane setup, incremental freshen, worker restart | explicit user approval |
| Provider-quality work | configured embeddings/summaries | explicit user approval and existing configured provider policy |
| Destructive migration | index quarantine, scope replacement, deleting old artifacts | explicit approval after a written plan |

If provider capability is unavailable, report the blocker. Do not configure credentials or substitute a weaker provider/model.

## Workflow

### 1. Establish identity and a dry-run

From the jeito-codeweave-pi extension root:

```bash
npm run nav:doctor -- --path /absolute/project --json
npm run nav:prepare -- --path /absolute/project --dry-run --json
npm run nav:audit -- --path /absolute/project --json
```

Prove:

- resolved nested project root;
- `.pi-navigation.json` and state paths;
- configured include/owned docs scope;
- lane status, backend command, artifact path, health, locks, and proposed writes;
- whether the request is setup, repair, or destructive migration.

A passed process exit is not readiness. A path supplied by the user is not proof of the selected root.

### 2. Preview provider-capable work before approval

Before any preparation that can embed or rerank, resolve the provider that the command will actually use. An `auto` policy is not a preview: resolve it to the selected provider before execution.

Show one bounded preview containing:

- selected provider and whether the selection came from an explicit project override or configured `auto` policy;
- locality and `contentLeavesMachine` from `src/core/provider-registry.ts`;
- exact embedding and reranking model names;
- required credential names and presence only—never values;
- expected project writes and artifact paths from the dry-run;
- whether the action is local-only, cloud inference, or provider-cost work.

Obtain explicit approval for that exact provider/model/write set before execution. If the selected provider cannot be resolved, its credential is absent, or policy blocks it, stop with the configured-quality blocker. Do not silently choose another provider, switch to lexical/local mode, or execute `auto` and disclose the provider afterward.

### 3. Choose the smallest approved action


| Problem | Correct action |
|---|---|
| Missing Core maintenance/code-semantic payload | obtain the complete prepared codeweave-pi package through the approved staged-update flow; from its root, verify with `node scripts/pi-nav-build.mjs check-core --json`. This is Core-only verification, not project-index preparation; `nav:provision` additionally invokes QMD model setup |
| Missing former optional Graphify runtime | none: Graphify provision is retired and the request is refused without installing or repairing anything; no global backend or PATH fallback is ever added |
| Missing local lane/config | approved scoped prepare |
| Indexed code lane unavailable or refused | verify the package with `node scripts/pi-nav-build.mjs check-core --json`, then inspect automatic consent, bounded root/scope and `maintenance-status.json` under `storage.indexRoot/codegraph/<root-hash>`. A recorded failure retains no cause; a building marker does not establish a live worker or interruption. Neither authorizes reset or recovery |
| QMD lane transaction/vector-health failure | inspect the per-root transaction, QMD index identity, selected `local`/`zeroentropy`/`voyage`/`openrouter`/`lexical` provider, pending embeddings, cached local models, and current pi-nav projection; preserve current data and do not add a broker, daemon, or global QMD install |
| Wrong docs corpus or obsolete config | correct QMD root/index ownership and remove obsolete query command/transport fields; never auto-delete old user-owned data |
| Graphify legacy graph | treat as retired and untouched: diagnose the refusal only; do not rebuild, repair or refresh the old store |
| Bundled pi-nav artifact missing/incompatible | obtain a complete matching prepared package; contributors build an isolated successor under `docs/setup.md` → Contributor native rebuild and runtime reconciliation. Never overwrite a loaded runtime or add a PATH fallback |
| Stale configured backend command after checkout move | inspect doctor `commandIdentity.configured`, `effective`, and `staleConfiguredIgnored`; preview the exact lane-specific freshen that rewrites only the owned command fields to the currently loaded extension paths, execute only after approval, then rerun doctor |
| Exact search is noisy under repository Git ignores | inspect the effective policy and exact-tool result; propose only the necessary `.pi/navigation/ignore` changes, explaining their layering and any `!` re-inclusions before approval |
| Provider unavailable | report configured-quality blocker; do not change credentials/model/provider |

Use only flags the command actually documents. Prefer a scoped lane action to full-stack work.

When doctor reports a stale configured QMD command that was safely ignored, do not edit `.pi-navigation.json` directly. Show configured versus effective paths, preview the exact docs-lane `nav:freshen` command when supported, obtain approval, then freshen only `docs`. The owning freshen path preserves the selected project root/scope and rewrites its command to the loaded extension-owned runtime. Re-run doctor and require `configured === effective`; never search for or reactivate the former checkout.

### 4. Lane contracts

#### QMD docs lane

- QMD is the only persisted docs retrieval index; bundled pi-nav projects current Markdown sections and remains the live hierarchy/read owner.
- The owned QMD fork and `node-llama-cpp` platform runtime install and verify with codeweave-pi through npm. The embedding/reranker pair installs only through explicit setup with terms acceptance, never through npm, projects, or queries. Never install or invoke a global `qmd` command.
- Exact Pi Markdown mutations enqueue changed or missing paths. Session start, every-ten-tool cadence, manual freshen, and shutdown waiting use the same per-root transaction/coalescing owner.
- Reconciliation deletes stale selectors, upserts changed section documents, and embeds only changed content. A no-change pass performs no provider work.
- Lexical readiness requires no credentials. Hybrid readiness uses the installed local QMD models or configured ZeroEntropy/Voyage/OpenRouter inference and requires zero pending vectors; never silently claim semantic readiness.
- `docs_search` never starts indexing, model acquisition, native builds, or repair. Local query inference opens only installed models with downloads/builds disabled. Returned selectors are checked against current pi-nav structure and opened through `read` for current authority.
- No filesystem watcher, broker, MCP session, raw Markdown cache, summaries, second hierarchy manifest, or managed corpus upload is part of the docs lane.
- Old user-owned backend data is reported only; cleanup is manual and explicitly approved.


#### QMD semantic provider override

Local semantic QMD is the keyless default once its models are explicitly set up. First acquisition needs one-time explicit terms acceptance at setup time — never silently during project setup, and never inferred from project activity. When the project has no explicit provider, lifecycle preparation uses an allowed configured cloud credential in order—ZeroEntropy, then Voyage—and otherwise uses local inference automatically:
1. **Local QMD models (default):** no API key and no corpus leaves the machine. The models arrive only through explicit setup with terms acceptance (see `docs/setup.md`); the installed embedding/reranker cache is 928 MiB measured. codeweave-pi omits QMD's unused 1.19 GiB query-expansion model.
2. **ZeroEntropy:** use only when `ZEROENTROPY_API_KEY` is already configured. QMD uses `zembed-1` plus `zerank-2`; do not request, inspect, or write the key.
3. **Voyage:** use only when `VOYAGE_API_KEY` is already configured. QMD uses `voyage-4-large` plus `rerank-2.5` (override via `voyage.embedding_model` in navigation.yaml); corpus leaves the machine. Do not request, inspect, or write the key.
4. **OpenRouter:** explicit opt-in only with `OPENROUTER_API_KEY`. QMD uses `nvidia/nemotron-3-embed-1b:free` plus `nvidia/llama-nemotron-rerank-vl-1b-v2:free`; the provider owns free availability and rate limits. Do not make it an `auto` candidate without benchmark evidence.
5. **Lexical only:** FTS5/BM25 with no provider call.

An explicit project override still requires previewing scope, writes, and privacy:

```bash
npm run nav:freshen -- docs --path /absolute/project --docs-provider local
npm run nav:freshen -- docs --path /absolute/project --docs-provider zeroentropy
npm run nav:freshen -- docs --path /absolute/project --docs-provider voyage
npm run nav:freshen -- docs --path /absolute/project --docs-provider openrouter
npm run nav:freshen -- docs --path /absolute/project --docs-provider lexical
```

The selected provider persists in `<root>/.pi-navigation.json`. Later lifecycle refreshes reuse it; `auto` uses an allowed configured ZeroEntropy or Voyage key and otherwise the installed local models. OpenRouter remains explicit opt-in.

#### Core (indexed code lane)

- The complete prepared package owns the Core maintenance runtime, grammars and local code model. Missing assets require package delivery, not project setup or a query-time build.
- `index.ts::registerCandidateAnalysisLifecycle` owns automatic admission, scheduling and writer selection. Machine aggressive/startup permission and project/backend opt-outs still govern; root admission alone is not consent. `docs/automatic-workflow.md` → Indexed lifecycle — ordinary startup owns the exact gates and scope limits.
- The store is machine-side: `<storage.indexRoot>/codegraph/<root-hash>` (default index root `~/.pi/navigation/indexes`), with `maintenance-status.json` as its status artifact. No per-project database/model path is needed.
- After explicit approval, verify that the selected installed package contains the current `code` action, then run `npm run nav:freshen -- code --path /absolute/project --json` from that package's root. `scripts/navigation-freshen.mjs::freshenCode` owns this one-shot Core refresh for an absent/empty store or a compatible ready store, including when automatic preparation is off. Hard disables and root/scope restrictions still apply; do not widen scope or change automatic-work settings to make it run. Source implementation and private operator proof do not establish which version the host loaded; [setup guidance](../../docs/setup.md#core-code-navigation-and-local-semantics) owns the delivery distinction.
- `nav:prepare` remains Docs preparation, not a Core refresh or code-index health check. Failed, building, foreign or incompatible Core stores are refused, not recovered. Preserve refused stores; recovery requires a separate decision. Judge prepared availability from an admitted shared query, not only a session's last local maintenance outcome; live source can remain useful without a ready index.
- Retired CRG artifacts, bindings and stores are never read, adopted, migrated or deleted, and they are never repaired as setup work.
- Ranked `grep` with an exact `target` or discovery `pattern` and optional `focus` queries existing Core evidence only. Use the returned source and diagnostics; never prepare on query time.

#### Graphify (retired)

- Graphify cross-domain maps are retired. map/path/explain and Graphify CLI requests are refused without adopting, migrating, deleting, refreshing or rebuilding existing stores.
- No setup command provisions the former Python runtime or updates the graph; such a request is diagnosed as refused with no state change.
- Older graphify-out and retired-store corpus exclusions persist so old stores never become searchable source.
#### Bundled pi-nav (not a prepared lane)

- `ls`, `find`, `grep`, smart read and structural diff load the archive-owned addon directly; Grep may enrich ranked answers from the separate prepared Core index.
- It has no setup action, index state, command lookup, PATH fallback, provider, or migration from obsolete configurations.
- Default `visibility:"project"` layers navigation ignore rules over applicable Git ignore rules and the built-in floor. Explicit project `!` rules can re-include ordinary ignored files, not bypass hard corpus/ownership boundaries. See `native/pi-nav/src/walk.rs::builder_with_policy`.
- `visibility:"all"` disables configurable ignore files but retains root/symlink/cycle, `.git` internals, query-state, deadline, and cancellation safety.
- Exact file targets bypass ignore selection and report that fact; they still obey confinement, regular-file, text/binary, read, and deadline rules.
- Setup may suggest a custom ignore after diagnosis. Creation or editing is a separate explicitly approved mutation; it is never part of automatic prepare, freshen, doctor, or a query.

### 5. Destructive migration

Before quarantining/rebuilding/replacing scope:

1. Capture root, config/state structure, artifact paths/sizes, repo identity, locks/process owners, and current query behavior.
2. Produce an exact dry-run with expected corpus and quality.
3. Get explicit approval.
4. Quarantine by atomic rename; never immediately delete.
5. Build the corrected scoped artifact at existing configured quality.
6. Verify corpus boundaries, vectors/summaries when configured, native query behavior, worker cleanup, and event-loop impact.
7. Keep the quarantine until separate approval for deletion.

## Verification

Run the smallest applicable checks:

```bash
npm run nav:doctor -- --path /absolute/project --json
npm run nav:audit -- --path /absolute/project --json
```

Then verify only expected lanes:

- Core: use ranked `grep` for an owner or exact `target` plus relevant `focus`, File dependencies or test-source candidates. If claiming prepared readiness, require the returned indexed-run evidence as well as current source; a useful live fallback or startup notice alone is insufficient.
- QMD: lexical/hybrid status must match provider and pending-vector reality; verify direct search → current selector → read, then one exact Markdown mutation after queued reconciliation settles.
  - Local mode reports `semantic_provider=local`, the default embedding/reranker identities, `local_index_local_inference`, and zero pending vectors. Verify that a query performs no model download or native build.
  - ZeroEntropy mode reports `semantic_provider=zeroentropy`, `zembed-1`/`zerank-2`, `local_index_cloud_inference`, and zero pending vectors.
  - Voyage mode reports `semantic_provider=voyage`, `voyage-4-large`/`rerank-2.5`, `local_index_cloud_inference`, and zero pending vectors.
  - OpenRouter mode reports `semantic_provider=openrouter`, the two configured NVIDIA model slugs, `local_index_cloud_inference`, and zero pending vectors.
- Graphify: retired; a retired map/path/explain request is refused with no state change (no adopt, migrate, delete, refresh or rebuild).
- Bundled pi-nav: exact `ls`/`find`/`grep` behavior and doctor-reported addon/CLI artifact paths; no prepare action is expected.
- LSP validation: run `lsp_validate` on a representative file for each language in the project. pi-lens owns auto-install, root detection, and the supported-language matrix — consult `node_modules/pi-lens/docs/dependencies.md` for the auto-install/gate policy and `node_modules/pi-lens/docs/language-coverage.md` for the language matrix. If a file reports `unavailable`, follow pi-lens's standard diagnostic procedure from its `docs/usage.md` Troubleshooting: check `~/.pi-lens/sessionstart.log` for `lsp process <server>: closed code=` lines and read the `stderr=` field. A broken proxy shim (binary exists but exits immediately, e.g. a rustup proxy without the component installed) prevents pi-lens's managed fallback — confirm the binary starts with `<server> --version` and install the missing component from the official upstream source if it doesn't. This is user-side toolchain setup, not a jeito-codeweave-pi action.

Check that queries started no setup, indexing, repair, model acquisition or native build. Policy-permitted query embedding/reranking is expected for a verified semantic lane. Validate source claims with complete live rows or `read`; prepared locators alone are not mutation authority.

## Completion report

```text
approved goal and risk level:
resolved root/scope:
commands run and actual writes:
lanes ready / guided / blocked:
quality preserved or explicit provider blocker:
artifact and worker/lock health:
verification evidence:
rollback/quarantine path, if any:
remaining limitation:
```
Note: V5 stores derived project indexes and `lib.*` caches externally under `~/.pi/navigation/projects/` (zero in-repo disk footprint by default), enforces atomic Tree-sitter syntax-rollback in `edit`, provides zero-config polyglot `WorkspaceGraph` resolution with honest `completeness` metadata, co-locates session-deduped normative ADR clauses on `read`/`code.slice`, and exposes `verify.closeout()` in `codemode`.

For model-driven UX claims, match the real production model and thinking profile, never use `--no-session`, and never inspect/configure API keys. See `docs/setup.md` for the detailed operator contract.
