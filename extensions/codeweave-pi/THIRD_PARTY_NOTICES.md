---
title: "Third-party notices for jeito codeweave-pi"
description: "Licenses and provenance for oh-my-pi hashline, pi-tree-sitter, npm runtime dependencies, and pi-nav Rust crates adapted or used by codeweave-pi."
tags: [jeito-codeweave-pi, third-party-notices, licensing, provenance]
created: 2026-07-25
updated: "2026-12-01"
status: active
owns: "Third-party license and provenance index for jeito codeweave-pi"
audience: contributor
related: [../../THIRD_PARTY_NOTICES.md, native/pi-nav/UPSTREAM.md]
---
# Third-party notices

## oh-my-pi hashline

jeito codeweave-pi adapts selected editing algorithms and regression ideas from
[oh-my-pi](https://github.com/can1357/oh-my-pi), pinned for this work at commit
`e8d0a93db61e756361aad84d4bcbc2dd2db88973`.

Upstream package: `@oh-my-pi/hashline` 16.3.15  
Copyright: Can Boluk and contributors  
License: MIT

Pinned source map:

- `packages/hashline/src/recovery.ts` — exact-context recovery, unchanged-line remapping, and guarded session replay.
- `packages/hashline/src/apply.ts` — replacement-boundary, structural-closer, delimiter-balance, JSX, and landing repairs.
- `packages/hashline/src/snapshots.ts` — snapshot identity, seen-line attachment, path lookup, and relocation semantics.
- `packages/hashline/src/block.ts` — block-resolution seam and fail-closed block behavior.
- `packages/hashline/src/messages.ts` — recovery/repair diagnostic intent.
- `packages/coding-agent/src/edit/hashline/block-resolver.ts` — content-keyed tree-sitter resolver caching pattern.

The original MIT license is available in the pinned checkout at
`oh-my-pi-upstream/LICENSE`. jeito codeweave-pi retains its natural edit language,
Node runtime, stricter seen-line provenance, and active-file recovery/revalidation
model; it does not claim an unmodified upstream integration.

Departure from upstream recovery: unchanged-line remapping accepts anchors
that share a zero offset. Upstream `recovery.ts:290-293` refuses that case;
codeweave-pi accepts it so an older hash still targets rows that a later change
did not move.

## pi-tree-sitter validation subset

The post-commit syntax diagnostic collector adapts the validation-only
`ERROR`/`MISSING` tree traversal and bounded-reporting behavior from
[pi-tree-sitter](https://github.com/mkokic/pi-tree-sitter), npm version 0.2.2,
gitHead `9e38589c0a75fd6bfd90e2a3a7b93dc8937e08b4`.

Copyright: Marko Kocic and contributors  
License: Eclipse Public License 2.0

Only the small diagnostic-collection behavior is adapted. jeito codeweave-pi
reuses its existing supervised worker, bundled grammars, cancellation, and
post-commit advisory semantics; it does not import pi-tree-sitter's extension
hook, pre-write gate, delimiter fallback, downloader, or edit schema. The EPL
2.0 license is reproduced at `vendor/pi-tree-sitter/LICENSE`.

## Runtime npm dependencies

`extensions/codeweave-pi/package.json` declares three production JavaScript dependencies:

- `diff` (`9.0.0`, BSD-3-Clause) — line and structured diff computation.
- `js-tiktoken` (`1.0.21`, MIT) — deterministic `o200k_base` reference token accounting.
- `yaml` (`2.9.0`, ISC) — frontmatter and configuration parsing.

Earlier V3/V4 dependencies (`pi-lens`, the vendored `@tobilu/qmd` fork, `node-llama-cpp`, and mandatory Gemma/Qwen GGUF weights) were removed in V5. `docs_search` now runs zero-key local BM25F/FTS5 retrieval over Node's built-in `node:sqlite`.

## Native `pi-nav` Rust crate dependencies

The in-process N-API addon and CLI under [`native/pi-nav/`](native/pi-nav/UPSTREAM.md) are compiled from Rust source (`native/pi-nav/Cargo.toml`) using open-source crates including:

- **Tree-sitter & language grammars** (`tree-sitter`, `tree-sitter-{rust,javascript,typescript,python,go,java,c,cpp,ruby,php,scala,c-sharp,swift,kotlin-ng,elixir,bash,md}`) — MIT / Apache-2.0.
- **ripgrep search & walker libraries** (`grep-matcher`, `grep-regex`, `grep-searcher`, `ignore`, `globset`, `regex-syntax`, `memchr`) — Unlicense / MIT.
- **Bundled SQLite & module resolution** (`rusqlite` with bundled SQLite — MIT / Public Domain; `oxc_resolver` — MIT; `napi` / `napi-derive` — MIT).
- **Optional local semantic inference** (`model2vec-rs` `0.2.1`, local-only feature — MIT).

See [`native/pi-nav/UPSTREAM.md`](native/pi-nav/UPSTREAM.md) and [`native/pi-nav/Cargo.toml`](native/pi-nav/Cargo.toml) for complete upstream provenance and pinned crate versions.
