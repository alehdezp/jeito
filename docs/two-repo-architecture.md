---
title: "Two-Repo Architecture: alehdezp/jeito vs. alehdezp/jeito-kit"
description: "Boundary, ownership, and zero-second-engine overlay contract separating core jeito from the optional Track-2 companion kit."
tags: [jeito, jeito-kit, architecture, distribution, two-track]
created: 2026-11-28
updated: "2026-11-28"
status: active
owns: "Clean repository split and overlay contract between alehdezp/jeito and alehdezp/jeito-kit"
audience: contributor
related: [README.md, docs/getting-started.md, docs/recommendations.md, config/kit/kit.yaml, config/kit/APPEND.kit-sections.md]
---

# Two-Repo Architecture: `alehdezp/jeito` vs. `alehdezp/jeito-kit`

`jeito` separates the **portable core coding harness** from the **opinionated companion stack** so external users can adopt the 9 first-party extensions cleanly on stock Pi with any provider and zero third-party packages, while power users can layer the full Track-2 stack declaratively.

## Ownership Split

| Surface | Repo 1: `alehdezp/jeito` (Core) | Repo 2: `alehdezp/jeito-kit` (Full Stack Overlay) |
|---|---|---|
| **Extensions** | 9 core first-party extensions (`shell`, `tooltap`, `draft-lift`, `guidepin`, `websift`, `codeweave-pi`, `fff-search`, `stall-guard`, `blocklist`) + standalone `context-diagnostics` | Zero duplicated extension code — declares dependency on `alehdezp/jeito` + optional third-party companions (`billion-context`, `pi-herdr-agents`, `opencode-go`) |
| **Diagnostics CLI** | `scripts/jeito-doctor.mjs` (`npm run doctor`) checking Node `>=22.6`, `pi-nav` native binary, LeanCTX runtime, skill conflicts, and optional keys | Optional kit-level checks extending doctor output for companion availability |
| **System prompt** | Provider-neutral [`config/APPEND_SYSTEM.md`](../config/APPEND_SYSTEM.md) with 9 upstream section IDs (`role`..`handoff`) | [`config/kit/APPEND.kit-sections.md`](../config/kit/APPEND.kit-sections.md) using `<!-- section: kit:* -->` appended cleanly via `guidepin`'s existing parser |
| **Tool policy** | Portable [`config/tool.yaml`](../config/tool.yaml) | Declarative overlay additions in [`config/kit/kit.yaml`](../config/kit/kit.yaml) (`compress`, `search_context`, `subagent`, companion groups) |
| **Skills** | Top-level `./skills/` (`jeito-setup`, `subagent-mastery`, `founder-gtm`, `architecture-deepen`, `partner-core`, `jeito-compact-ui`) + `./extensions/*/skills` | Optional third-party skill packs (`google/elephant-goldfish-model` `egm-*` skills) and team/personal workflow packs |
| **Personal/host prefs** | **Never committed** (enforced by `scripts/smoke-clean-install.mjs`) | Host-owned `<!-- section: user:model-routing -->` and `<!-- section: user:platform -->` under `~/.pi/agent/APPEND_SYSTEM.md` |

## Zero Second Merge Engine

`extensions/guidepin/prompt-sections.ts::parsePromptSections` and `diffPromptSections` already parse arbitrary `<!-- section: <id> -->` blocks and treat any non-upstream section ID (`user:*`, `kit:*`) as locally owned without triggering upstream drift alerts.

When extracting `config/kit/` into `alehdezp/jeito-kit`:

1. Keep `alehdezp/jeito` strictly free of companion lockfiles, provider-specific model IDs, or personal host paths.
2. Move `config/kit/kit.yaml`, `config/kit/APPEND.kit-sections.md`, and `scripts/setup-companion-stack.mjs` into `alehdezp/jeito-kit`.
3. Install core via `alehdezp/jeito` (`npm run doctor` green), then opt into Track-2 companions explicitly via `alehdezp/jeito-kit` — appending `kit:*` sections into `~/.pi/agent/APPEND_SYSTEM.md` and leaving `user:*` sections untouched.
