<!--
---
title: "jeito: a coding harness that can show its work"
description: "Why I built a Pi extension suite around source evidence, careful edits, controlled context and recoverable execution."
tags: [jeito, pi, extensions, agent-harness]
created: 2026-07-26
status: pre-release
owns: "The public entry point and extension router"
audience: mixed
related: [docs/README.md, docs/getting-started.md, docs/recommendations.md, CONTRIBUTING.md, SECURITY.md]
updated: "2026-12-01"
---
-->

# jeito

![jeito — evidence the next step can use.](docs/images/jeito-banner.svg)

jeito is an evidence-first extension suite for the [Pi coding agent](https://pi.dev/), built and prebuilt first for **macOS Apple Silicon (`darwin-arm64`)** (with clean Rust source builds for Intel macOS and Linux). Instead of forcing models through raw `cat`/`sed`/`rg`/`bash` loops, jeito gives Pi 10 connected first-party extensions: AST symbol `read` + call-graph `refs`, hash-verified atomic `edit` with Tree-sitter rollback and scoped `lsp_validate`, zero-key local BM25F `docs_search`, non-blocking LeanCTX `bash`/`jobs` with QuickJS/Node/Python `codemode`, cache-safe `tooltap`, multi-lane `websift`, indexed `@file` `fff-search`, `draft-lift`, `guidepin`, `stall-guard`, `blocklist`, and `idle-hibernate` (plus portable [`bin/pi`](bin/pi) and session/sync skills).

## One-Prompt Agent Setup on macOS

Paste this into your existing Pi, Claude Code, or Codex session to install and verify `jeito` on macOS without touching unrelated host config:

```text
Clone https://github.com/alehdezp/jeito into ~/src/jeito (or pull if present), run `npm install --omit=dev`, ensure `~/.pi/agent/settings.json` has `"codemode": { "mode": "on" }` (back up first), register the suite with `pi install "$PWD"` (verifying no duplicate extension owners in `pi list`), run `node scripts/jeito-doctor.mjs`, and show me a preview before optionally applying `config/SYSTEM.md`, `config/APPEND_SYSTEM.md`, and `config/tool.yaml` via `/skill:jeito-setup`.
```

Prefer manual commands? See [installation](docs/getting-started.md) (`npm install --omit=dev && pi install "$PWD" && npm run doctor`).

## Standalone Mode vs. Recommended Mac Power Kit

- **Core Standalone (zero API keys, zero third-party companions):** All 10 first-party extensions work out of the box on stock Pi `>=1.5.0` (`1.7+` recommended) with **any** provider (Anthropic Claude, OpenAI GPT, Gemini, OpenRouter, local). `docs_search` runs local `node:sqlite` BM25F offline, `pi-nav` ships prebuilt for `darwin-arm64`, `idle-hibernate` exits in `<0.01ms` outside supervised TUI panes, and optional companion capabilities stay cleanly out of the way when absent.
- **T3 + Terminal Power & Full Cofounder Replica:** Layer independent third-party companions whenever you want them — [`billion-context`](docs/recommendations.md#core-companion-stack-full-cofounder-experience) (long-horizon `compress` / `search_context`), **`ego-browser`** (live Chromium `ego.run` / `page.audit()` / `visualDiff` / `captureStrip`, detected dynamically with zero nerf), [`pi-herdr-agents`](docs/recommendations.md#orchestration-host-pick-your-environment) or T3 Code (multi-agent worktrees + `/skill:port-session-to-t3`), optional `OPENROUTER_API_KEY` (fast `s1.{filter,rank,bool}` semantic triage), plus `pi-cache-optimizer`, `pi-context-view`, and `egm-*` (using Pi `1.7+` native `retry` + `stall-guard` with zero `node_modules` patches). See [third-party recommendations](docs/recommendations.md) and [ecosystem architecture](docs/two-repo-architecture.md).

## Long-Term Zero-Loss Updates & Safe Customization

Host files under `~/.pi/agent/` remain yours across upstream upgrades:

```bash
git pull && npm install --omit=dev && node scripts/activate-live.mjs --apply --reconcile-append-system
```

- Put personal model routing, machine notes, or companion overlays inside `<!-- section: user:* -->` or `<!-- section: kit:* -->` blocks (modeled on [`config/user-sections.example.md`](config/user-sections.example.md)); `activate-live.mjs` and `guidepin` preserve every `user:*` and `kit:*` block verbatim with timestamped backups and rollback.
- Inspect or edit prompt drift anytime inside Pi with `/prompt status`, `/prompt diff`, and `/prompt edit`.
- Customize tool groups or model routing in `~/.pi/agent/tool.yaml` (or project-local `.pi/tool.yaml`). Unlisted Anthropic `claude-*` models and `gpt-*` auto-route to Pi's `native` deferral; `gemini-4^` stays on cache-safe `gateway`.

## Understand the code before changing it

[codeweave-pi](extensions/codeweave-pi/README.md) connects source, relationships and project documentation. Grep can investigate a behavior or inspect a known symbol; Read can expand the source the task needs.

Edits require current source lines the agent has inspected, checked against the file's hash. Grep and Read can both supply those lines. A location or summary alone cannot. If the source changes before an edit, the tool checks the requested change again and reports what needs recovery.

## Keep useful output available

[Shell](extensions/shell/README.md) separates how long a command runs from how long the agent waits. Work can continue in the background, with a bounded preview and a captured log for later inspection. Select uncompressed capture before running commands whose exact output matters.

[websift](extensions/websift/README.md) provides different ways to search, retrieve pages and investigate sources. Retrieved material stays available for a wider reading. Search snippets, generated answers and fetched source retain their different evidence status. Provider requirements and charges are explained alongside setup.

[tooltap](extensions/tooltap/README.md) makes additional tools available through one stable `tools` control. Its gateway keeps tool declarations unchanged as additional tools become available within the same provider/API/model epoch, preserving an opportunity for provider cache reuse. Runtime capabilities determine which execution paths are available.

## Shape the working session

| Extension | What it contributes |
| --- | --- |
| [Draft Lift](extensions/draft-lift/README.md) | Compare a rewritten request before sending it to the working conversation. |
| [Guidepin](extensions/guidepin/README.md) | Append working reminders and supply the suite's goal-management skill. |
| [FFF Search](extensions/fff-search/README.md) | Add indexed `@file` completion to Pi's editor. |
| [Stall Guard](extensions/stall-guard/README.md) | Resume a still-current stalled turn tagged by a separately installed watchdog. |
| [Blocklist](extensions/blocklist/README.md) | Refuse tool calls (`bash`, `edit`, `write`, web, and nested `codemode`) matching configured blocked URL fragments or terms. |
| [Idle Hibernate](extensions/idle-hibernate/README.md) | Cooperatively hibernate unfocused supervised Pi TUI panes (~1 MB RAM) under `pi-sup`, closing warm LSP servers cleanly and waking on focus or keystroke. |

[Context Diagnostics](extensions/context-diagnostics/README.md) is a separate development package for inspecting Pi-assembled state. Its captures can contain private conversation and tool data.

## Explore the implementation

The [documentation index](docs/README.md) routes behavior and design questions to their owners. The [source-authority tests](extensions/codeweave-pi/tests/v3-live-source-authority.test.mjs), [Tooltap contract](extensions/tooltap/docs/contract.md) and [Websift design](extensions/websift/docs/DESIGN.md) show concrete behavior and its limits.

Continue with [installation](docs/getting-started.md), [contribution](CONTRIBUTING.md) or [publication readiness](docs/publication-readiness.md). [Licenses and attribution](THIRD_PARTY_NOTICES.md) and the [security policy](SECURITY.md) describe the corresponding project boundaries.
