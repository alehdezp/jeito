---
title: "Third-party notices for jeito Shell"
description: "Attribution and license boundary for jeito Shell's pinned LeanCTX binary and shell-only integration adapted from pi-lean-ctx."
tags: [jeito-shell, lean-ctx, pi-lean-ctx, apache-2.0, third-party]
created: 2026-07-26
updated: "2026-12-06"
status: active
owns: "LeanCTX Apache 2.0 attribution, shell-only integration boundary, and lazy runtime package notices"
audience: contributor
related: [README.md, ../../THIRD_PARTY_NOTICES.md]
---

# Third-party notices for jeito Shell

## LeanCTX 3.10.5

This extension downloads and executes an unmodified LeanCTX 3.10.5 binary (compatibility floor `3.9.12`) from the official [`yvgude/lean-ctx`](https://github.com/yvgude/lean-ctx/tree/v3.10.5) release. Each supported release archive is pinned by SHA-256 in [`lean-ctx-runtime.mjs`](./lean-ctx-runtime.mjs). The binary is stored inside the installed extension and is invoked only for this extension's `bash` commands.

The shell-only integration adapts these ideas from [`packages/pi-lean-ctx/extensions/index.ts`](https://github.com/yvgude/lean-ctx/blob/v3.10.5/packages/pi-lean-ctx/extensions/index.ts):

- invoke `lean-ctx -c <command>` for compressed shell execution;
- set `LEAN_CTX_COMPRESS=1` and `LEAN_CTX_SAVINGS_FOOTER=always`; and
- provide an explicit raw-output bypass.

The integration deliberately omits LeanCTX onboarding, setup, shell hooks, MCP, memory, proxying, read/search tools, native-tool suppression, and global installation.

LeanCTX is Copyright 2026 Yves Gugger and licensed under the Apache License 2.0. The complete license and upstream attribution notice are included at [`LICENSES/LeanCTX-Apache-2.0.txt`](./LICENSES/LeanCTX-Apache-2.0.txt) and [`LICENSES/LeanCTX-NOTICE.txt`](./LICENSES/LeanCTX-NOTICE.txt).

## Lazy Runtime Dependencies (`package.json`)

The following third-party JavaScript packages are declared in [`package.json`](./package.json) and loaded lazily on first use (zero cold-start cost when unused):

- **`yaml`** (`^2.9.0`, ISC License) — lossless CST YAML parsing and comment-preserving serialization (Copyright Eemeli Aro).
- **`jsonc-parser`** (`^3.3.1`, MIT License) — surgical JSONC parsing and comment-preserving edits (Copyright Microsoft Corporation).
- **`papaparse`** (`^5.5.2`, MIT License) — RFC 4180 CSV/TSV parsing with quoted commas and multiline fields (Copyright Matthew Holt).
- **`fast-check`** (`^4.1.0`, MIT License) — property-based testing and counterexample shrinking (Copyright Nicolas Dubien).
- **`decimal.js`** (`^10.5.0`, MIT License) — arbitrary-precision decimal arithmetic for exact midpoint verification (Copyright Michael McLaughlan).
