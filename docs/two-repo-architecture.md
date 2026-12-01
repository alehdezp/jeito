---
title: "Ecosystem Architecture: Single Front Door (alehdezp/jeito) + Companion Forks"
description: "Clean 1-front-door MIT architecture for alehdezp/jeito plus isolated companion forks (billion-context, optional pi-antigravity and delta-pi) with zero node_modules patches."
tags: [jeito, architecture, distribution, companion-forks]
created: 2026-11-28
updated: "2026-12-01"
status: active
owns: "Repository boundary and overlay contract between alehdezp/jeito and optional companion forks"
audience: contributor
related: [README.md, docs/getting-started.md, docs/recommendations.md, config/kit/kit.yaml, config/kit/APPEND.kit-sections.md]
---

# Ecosystem Architecture: One MIT Front Door (`alehdezp/jeito`) + Companion Forks

`alehdezp/jeito` is the **single public MIT front door** for all 10 first-party extensions (including zero-cost `idle-hibernate` + `pi-sup`), the portable [`bin/pi`](../bin/pi) launcher, first-party workflow skills (`jeito-setup`, `jeito-upstream-sync`, `port-session-to-t3`, `continue-session-in-worktree`, `subagent-mastery`, `founder-gtm`, `architecture-deepen`), and declarative companion overlays (`config/kit/kit.yaml`). Separate repositories exist ONLY where a hard upstream-rebase or license boundary demands one.

## Ownership Split

| Surface | `alehdezp/jeito` (Public MIT Front Door) | Isolated Companion Forks (Only When Hard Boundaries Require) |
|---|---|---|
| **Extensions** | All 10 MIT first-party extensions (`shell` + self-expiring `context-usage-guard`, `tooltap`, `draft-lift`, `guidepin`, `websift`, `codeweave-pi`, `fff-search`, `stall-guard`, `blocklist`, `idle-hibernate`) + standalone `context-diagnostics` | **`alehdezp/billion-context`** (MIT TypeScript fork of `ranxianglei/billion-context`, distributed via prebuilt `.tgz` release), optional **`alehdezp/pi-antigravity`** (zero-secret Antigravity provider & multi-account pool), & optional **`alehdezp/delta-pi`** (AGPL-3.0 copyleft quarantine until upstreamed) |
| **Launcher & Sync** | Portable [`bin/pi`](../bin/pi) (non-TTY login-shell env hydration + V8 memory flags + `pi-sup`), `scripts/jeito-doctor.mjs`, and `scripts/upstream-sync.mjs` (status/fetch/rebase-check/test/APFS-canary/rollback) | Zero `node_modules/` binary or bundle patches across any repo |
| **System prompt** | Provider-neutral [`config/SYSTEM.md`](../config/SYSTEM.md) + [`config/APPEND_SYSTEM.md`](../config/APPEND_SYSTEM.md) + optional `<!-- section: kit:* -->` overlay in [`config/kit/APPEND.kit-sections.md`](../config/kit/APPEND.kit-sections.md) | Host-owned `<!-- section: user:model-routing -->` and `<!-- section: user:platform -->` under `~/.pi/agent/APPEND_SYSTEM.md` |
| **Tool policy** | Portable [`config/tool.yaml`](../config/tool.yaml) + declarative [`config/kit/kit.yaml`](../config/kit/kit.yaml) | Optional stock npm companions (`pi-herdr-agents`, `pi-cache-optimizer`, `pi-context-view`, `pi-debugger`) installed independently |
| **Skills** | Top-level `./skills/` (`jeito-setup`, `jeito-upstream-sync`, `port-session-to-t3`, `continue-session-in-worktree`, `subagent-mastery`, `founder-gtm`, `architecture-deepen`) + `./extensions/*/skills` | Optional third-party skill packs (`google/elephant-goldfish-model` `egm-*` skills) synced via `scripts/upstream-sync.mjs` |
| **Personal/host prefs** | **Never committed** (enforced by `scripts/smoke-clean-install.mjs` + `gitleaks`) | Kept strictly in host-owned `~/.pi/agent/` |

## Zero Second Merge Engine

`extensions/guidepin/prompt-sections.ts::parsePromptSections` and `diffPromptSections` already parse arbitrary `<!-- section: <id> -->` blocks and treat any non-upstream section ID (`user:*`, `kit:*`) as locally owned without triggering upstream drift alerts.

Keeping opt-in companion specs and `scripts/upstream-sync.mjs` under one MIT front door eliminates cross-repo drift while letting external users stay on **Core Standalone** with zero third-party installs, or opt into **T3 + Terminal Power** or **Full Cofounder Replica** via `/skill:jeito-setup`.
