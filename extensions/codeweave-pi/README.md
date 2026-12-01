<!--
---
title: "codeweave-pi — evidence and safe mutation for Pi"
description: "Prepared project navigation, exact live source authority, hash-guided mutation, diagnostics, and extension-owned local runtimes."
tags: [jeito, codeweave-pi, navigation, evidence, mutation]
created: 2026-07-25
status: pre-release
owns: "The approachable codeweave-pi package entrypoint"
audience: mixed
related: [docs/README.md, docs/setup.md, docs/current-truth.md, AGENTS.md]
updated: "2026-11-28"
---
-->
# codeweave-pi

codeweave-pi gives Pi an evidence-first way to understand and change a local project. Ranked Grep and `refs` locate code owners and structural relationships; owned `node:sqlite` FTS5 BM25F `docs_search` retrieves project documentation with zero API keys and zero GGUF downloads; current source bytes and hashes authorize safe mutation. A search hit alone is not edit authority.

## What it provides

| Need | Tools |
|---|---|
| Code ownership, callers/callees, file dependencies and test-source candidates | `grep`, `refs` |
| Project documentation retrieval (owned `node:sqlite` FTS5 BM25F + optional `model2vec` / `System One`) | `docs_search` |
| Exact paths, text, symbols, source, and changes | `ls`, `find`, `grep`, `read`, `diff` |
| Hash/provenance-guided mutation | `edit`, `write` |
| Scoped diagnostics | `lsp_validate`, `CHECK LSP` in `edit` |

Prepared Core and owned `node:sqlite` docs lanes preserve ranking, relationship provenance, generation identity and omissions. Exact tools query the live tree. Complete current source can become edit authority; stale, clipped, transformed, or locator-only output cannot. Explore and Trace are no longer registered. Retired Graphify stores remain untouched; older graphify-out and retired-store corpus exclusions persist.

## Why it is unusual

- **Capability selection, not a fixed route:** use the observation that retires the real uncertainty instead of forcing every task through one search workflow.
- **Proof-preserving edits:** the edit engine carries current-byte hashes and seen-line provenance through replace/delete/insert operations, stale recovery, file moves, and optional language-server checks.
- **Local project ownership:** `pi-nav` handles live source, structural `refs`, and optional `model2vec` local semantic embeddings; CodeGraph supplies incremental code relationships through ranked Grep; owned `node:sqlite` FTS5 BM25F handles zero-key `docs_search` with optional cached `System One` (`OPENROUTER_API_KEY` / `JEITO_S1_MODEL`). Graphify cross-domain maps and the Explore/Trace public wrappers are retired. Queries do not index or repair.
- **Runtime boundary:** runtime dependencies are minimal (`diff`, `js-tiktoken`, `yaml`) with zero mandatory GGUF model downloads and no `node-llama-cpp` or Python runtime. Precompiled, path-scrubbed `pi-nav` binaries ship for `darwin-arm64` (Apple Silicon macOS); Intel macOS (`darwin-x64`) and Linux (`linux-arm64` / `linux-x64`) build cleanly from shipped Rust source with `cargo` via `npm --prefix extensions/codeweave-pi run pi-nav:build`.

## Install from a checkout

codeweave-pi is pre-release. The current V5 path needs Pi `>=1.5.0` (`1.6+` recommended), Node `22.19+` within `22.x` or Node `24+`, npm, and Git. Node 23 lacks required built-in `node:sqlite` APIs. Local BM25F `docs_search` works offline with zero API keys and zero GGUF downloads; optional cached `System One` semantic ranking uses `OPENROUTER_API_KEY` / `JEITO_S1_MODEL` when configured. No Python runtime is required; the former optional Graphify provision is retired.

```bash
# Monorepo checkout — this alias exists only at the suite root:
cd /absolute/path/to/jeito
npm run install:codeweave-pi

# Prepared standalone package — from the extracted extension root:
node scripts/install-from-checkout.mjs
```

For a prepared checkout, the installer verifies the `pi-nav` / Core payload before registering (`diff`, `js-tiktoken`, `yaml` runtime dependencies only — no GGUF model downloads or `node-llama-cpp` setup). Keep the registered checkout at the same path and restart Pi. Do not also register the aggregate package.

Eligible projects use policy-approved automatic Core and owned `node:sqlite` docs preparation. Use `/skill:deep-navigation-onboard` for provider changes or `/skill:navigation-setup` for project overrides. Legacy Graphify setup and `npm run nav:provision:legacy` are retired: a retired request is refused without preparing a runtime, and existing stores are not migrated or adopted.

For the complete suite from a future immutable Git ref, follow the repository [installation guide](../../docs/getting-started.md).

## Status and boundaries

codeweave-pi is pre-release. Earlier private Darwin ARM64 prepared-package installation evidence does not establish a public Git release, another machine or platform, or adoption by a running process. CRG and Graphify are retired; their historical receipts do not establish the current package, and existing user stores remain untouched. [`docs/setup.md`](docs/setup.md) owns the current setup and version-switch procedure; [`docs/current-truth.md`](docs/current-truth.md) owns implementation limits; the root [publication-readiness register](../../docs/publication-readiness.md) owns unresolved release gaps.

## Documentation

- [`docs/README.md`](docs/README.md) — route any architecture, operation, or contributor question.
- [`docs/setup.md`](docs/setup.md) — install, onboard, configure, repair, update, and remove.
- [`docs/tool-operating-reference.md`](docs/tool-operating-reference.md) — complete public tool contract.
- [`docs/decisions/README.md`](docs/decisions/README.md) — accepted and provisional reasoning.
- [`AGENTS.md`](AGENTS.md) — codeweave-pi contributor invariants.
- [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) — backend provenance and attribution.

## Focused verification

```bash
npm run validate:inner --workspace @alehdezp/codeweave-pi
```

Use the validation matrix in [`docs/evaluation-workflow.md`](docs/evaluation-workflow.md) for QMD, platform, installed-runtime, or release claims. A local source suite does not prove a managed Git installation or another operating system.
