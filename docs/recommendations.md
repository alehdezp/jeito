---
title: "jeito third-party package recommendations and rejection record"
description: "Independent third-party packages and skills recommended for the Full Cofounder Stack, optional provider/terminal packs, and the durable rejection record."
tags: [jeito, recommendations, third-party, catalog, decisions, rejection-record]
created: 2026-07-28
updated: "2026-12-01"
status: active
owns: "Third-party recommendation catalog and rejection record"
audience: mixed
related: [README.md, AGENTS.md, docs/getting-started.md, THIRD_PARTY_NOTICES.md]
---

# jeito third-party recommendations

`jeito` Core works standalone on stock Pi with any provider and zero third-party packages (see [Install jeito](getting-started.md)). First-party extensions own the harness core: evidence and navigation (`extensions/codeweave-pi`), shell and `codemode` (`extensions/shell`), cache-safe tool discovery (`extensions/tooltap`), web research (`extensions/websift`), prompt enhancement (`extensions/draft-lift`), partner-salience reminders (`extensions/guidepin`), stalled-stream recovery (`extensions/stall-guard`), URL/argument blocking (`extensions/blocklist`), and file search (`extensions/fff-search`).

Every recommendation below is an **independent third-party Pi package or external skill**. `jeito` never imports, vendors, patches, re-exports, or auto-installs third-party code (see [`../AGENTS.md`](../AGENTS.md)). Install only what you want independently (`pi install npm:<name>` or the skill's own install path); `pi update --extensions` owns package updates. Declining any or all recommendations is a healthy state and produces no warning.

## Selection principles: why this stack and not others

- **First-party owns the core.** Code navigation, hash-authorized editing, zero-key local BM25F `docs_search`, shell/codemode pipelines, web search/fetch, cache-safe tool routing, and stalled-stream continuation are owned by `jeito`. Third-party packages duplicating those are rejected as redundant.
- **Third-party fills the gaps the suite deliberately leaves open:** long-session context compression/hygiene, transient provider retry backoff, prompt-cache/context-window visibility, multi-agent orchestration hosts, zero-context external design review, and optional provider/terminal/theme packs.
- **Providers and hosts are conditional.** Provider kits and terminal-multiplexer tools are recommended only for users running that provider or host — never forced on everyone.
- **Keep the optional list deliberate.** If we cannot state plainly what a package does and why someone would choose it, leave it out.

## Core Companion Stack (Full Cofounder Experience)

These independent third-party packages and skills pair with `jeito` Core for **Track 2 — Full Cofounder Stack** in [Install jeito](getting-started.md). None are bundled or auto-installed by `jeito`.

| Package / Tool | What it does | Why it is recommended |
|---|---|---|
| `billion-context` | Adds `compress`, `search_context`, `acp_status`, `decompress`, `acp_read_original_image`, and `[bili]` image downscaling for long-horizon context management. | Pairs directly with `config/APPEND_SYSTEM.md`'s `<!-- section: context-hygiene -->` section and `config/tool.yaml`'s `context-hygiene` group. Install upstream `pi install npm:billion-context` (`https://github.com/ranxianglei/billion-context`), or the prebuilt release `.tgz` from `alehdezp/billion-context` for multi-pane SQLite hardening and extended Gemini gateway compatibility. |
| `ego-browser` | Live Chromium browser CLI for visual QA, responsive/mobile viewport checks, `page.audit()`, `page.styles()`, `visualDiff`, and `captureStrip` via `codemode`'s `ego.*` bridge. | Detected dynamically by `extensions/shell`: when installed on PATH (or via `JEITO_EGO_BIN`), `codemode` exposes the complete `ego.*` textbook cards and inline screenshot forwarding; when absent on standalone installs, `codemode` replaces those cards with a 2-line optional note (zero nerf when installed, zero noise when absent). |
| `pi-cache-optimizer` | Improves provider-side KV/prompt cache hit rates, adds OpenAI-compatible `prompt_cache_key` support, warns on proxy cache-routing gaps, and surfaces footer cache stats. | Direct token-cost and latency visibility/savings on every session; low-risk and best-effort. |
| `pi-context-view` | Inspects active context-window usage and token breakdown inside Pi. | Pairs with `pi-cache-optimizer` and `billion-context` so context pressure is visible before quality degrades. |
| `OPENROUTER_API_KEY` *(optional env)* | Enables fast `s1.{filter,rank,bool}` System One semantic triage (override model/endpoint via `JEITO_S1_MODEL` / `JEITO_S1_ENDPOINT`). | Completely optional — when unset, `s1.*` falls back cleanly offline and all 10 first-party extensions operate with zero API keys. |

Install independently as desired:

```bash
pi install npm:billion-context@https://github.com/alehdezp/billion-context/releases/download/v0.1.218-jeito.1/billion-context-0.1.218-jeito.1.tgz
pi install npm:pi-cache-optimizer
pi install npm:pi-context-view
```

> **Why `@monotykamary/pi-retry` is no longer recommended on Pi `1.7+`:** Pi `1.7+` includes native message-free transient retry (`retry` in `settings.json`) that emits native `auto_retry_start`/`auto_retry_end` events required by T3 Code, and `extensions/stall-guard` covers partial-output `length` continuations, empty thinking-only `stop` nudges, and `/retry` with zero prototype monkey-patching.

> **Note on `billion-context`:** Install upstream via `pi install npm:billion-context` ([`ranxianglei/billion-context`](https://github.com/ranxianglei/billion-context)), or install the prebuilt release tarball (`pi install npm:billion-context@https://github.com/alehdezp/billion-context/releases/download/<tag>/billion-context-<ver>.tgz`) for multi-pane SQLite hardening and extended Gemini gateway compatibility rather than vendoring patches into `jeito`. Set `"compaction": { "enabled": false }` in `~/.pi/agent/settings.json` when `billion-context` is active. If you choose not to install `billion-context`, you may omit `<!-- section: context-hygiene -->` from `~/.pi/agent/APPEND_SYSTEM.md` during `/skill:jeito-setup`.

### Orchestration Host (pick your environment)

Pick the delegation host that matches how you run Pi — do not mix async Herdr background wakeups inside a T3 RPC thread:

- **T3 Code desktop (`mcp__t3-code__delegate_task`):** Works automatically via `tooltap` MCP discovery with no extra Pi package required. Preferred when working inside T3 Code desktop threads with isolated worktrees.
- **`npm:pi-herdr-agents`:** Terminal-multiplexer subagent panes (`subagent`, `subagent_resume`, `subagent_send`) and managed git worktrees inside Herdr. Preferred for terminal-first multi-agent workflows:
  ```bash
  pi install npm:pi-herdr-agents
  ```

### Zero-Context Design & Implementation Review Skill

- **`google/elephant-goldfish-model` (`egm` skill: `$egm-review` / `$egm-drift-report`):** Independent zero-context adversarial review lenses (`zoom_out`, `inventive_catalyst`, `design_critic`, `implementation_readiness`, `codebase_details`). Recommended in place of any hardcoded in-process diff reviewer so design and implementation audits run with a genuinely clean context and your own chosen models. Install independently:
  ```bash
  git clone https://github.com/google/elephant-goldfish-model
  # Symlink or copy skills/egm-* into ~/.pi/agent/skills/ (or ~/.agents/skills/):
  ln -s "$PWD/elephant-goldfish-model/skills"/egm-* ~/.pi/agent/skills/
  ```

### Zero-Bloat JS/TS Runtime & Browser Debugging Companions

When debugging live JS/TS services or browser flows, attach to warm external runtimes instead of keeping a stateful persistent Node REPL inside `codemode`. A persistent Node ESM process pins stale module graphs across edits, masking import/init bugs and leaking state; keeping `codemode` execution ephemeral while attaching read-only/targeted inspectors to the real external debuggee or browser target preserves edit-to-test truth with zero baseline prompt bloat:

| Package / Tool | What it does | Why it is recommended |
|---|---|---|
| `pi-debugger` (`npm:pi-debugger`) | Zero-dependency V8 Inspector + DAP runtime debugger with conditional `debug_probe` breakpoint capture. | Configure as **codemode-only** (`access: codemode` in `tool.yaml`) so it adds **0 baseline prompt tokens** while giving live stack/variable capture on external Node/TS targets without restarting or polluting `codemode` with a stale ESM cache. |
| `@narumitw/pi-chrome-devtools` (`npm:@narumitw/pi-chrome-devtools`) | Codemode-discoverable Chrome DevTools Protocol (CDP) inspector for live console logs, network requests, and DOM/runtime truth. | Pairs cleanly alongside `ego-browser` when you need raw CDP console/network evidence from a warm external browser target without bloating baseline tool schemas. |

Install independently when needed:

```bash
pi install npm:pi-debugger
pi install npm:@narumitw/pi-chrome-devtools
```

## Optional Provider, Terminal & Theme Packs

Install only when matching your provider, terminal, or editor preferences. Silent otherwise.

| Package / Pack | What it does | Condition |
|---|---|---|
| `pi-opencode-go-kit` | Quota-safe rotation and Gemini dispatch for OpenCode Go routes. | User routes models through OpenCode Go. |
| Herdr idle-pane hibernation | Suspends idle Herdr terminal panes to reclaim resources during long multi-agent sessions. | User runs multi-pane Herdr sessions. |
| `npm:pi-theme-picker` | Interactive Pi theme selection UI. | User wants interactive theme switching. |
| `npm:@victor-software-house/pi-curated-themes` | Curated collection of Pi color themes; pairs with `pi-theme-picker`. | User wants a curated theme pack. |
| `npm:pi-skillrefs` | Adds `$skill` autocomplete in the editor and injects referenced skill bodies as visible turn context. | User wants inline `$skill` expansion. |
| `pi-alibaba-models` | Registers Alibaba/Qwen model definitions. | User runs an Alibaba/Qwen provider. |
| `pi-clinepass-provider` | Provider routing through Clinepass. | User routes through Clinepass. |
| `@estebanforge/pi-glm-tweaks` | Tuning tweaks for GLM models. | User runs GLM models. |

## Opt-in behavior layers & extension authoring

These are opinionated or specialist packages — opt-in only, never default.

| Package | What it does | Why opt-in only |
|---|---|---|
| `@dietrichgebert/ponytail` | Injects a "lazy senior developer / YAGNI ladder" system-prompt layer biasing toward minimal changes. | Reshapes agent behavior globally — an opinion the user must explicitly choose. |
| `@gaodes/pi-dev-kit` | Pi extension-authoring toolkit (`pi_version`, `pi_docs`, `pi_changelog`, `pi_ext_benchmark`, `loaded_tools`, `/tools`, `pi-extension` skill). | Useful only when developing Pi packages/extensions, not for ordinary end-users. |

## Ignored / rejected packages — do not re-litigate

This is the durable rejection record. Packages below were evaluated and deliberately excluded. Do not re-recommend, re-install, or re-open these without new evidence; a future session reading this section should treat the decision as closed.

| Package | Verdict | Reason |
|---|---|---|
| `@narumitw/pi-retry` | Superseded | Older Pi `<1.0` retry package; replaced by `@monotykamary/pi-retry` in the Core Companion Stack above. |
| `@tintinweb/pi-subagents` | Superseded | Replaced by environment-matched orchestration hosts (T3 Code desktop `mcp__t3-code__delegate_task` or `npm:pi-herdr-agents`). |
| `@capyup/pi-exa` | Reject | Web search is owned by first-party `extensions/websift`. Redundant. |
| `@weihan28/pi-tavily` | Reject | Same — superseded by `extensions/websift`. |
| `@aliou/pi-linkup` | Reject | Same — third web-search provider already dropped. |
| `@pi-lab/xsearch` | Reject | Niche X/Twitter search; not day-to-day. |
| `pi-web-access` | Reject | First-party `extensions/websift` owns web access. |
| `@dreki-gg/pi-context7` | Reject | Library-docs lookup already has the dedicated first-party `context7` tool in `extensions/websift`. Redundant. |
| `pi-package-search` | Reject | Pi-package discovery is already provided by first-party `web_lookup` in `extensions/websift`. Redundant. |
| `@juicesharp/rpiv-ask-user-question` | Reject | Overlaps Pi's built-in steering / ask-user flow. |
| `@juicesharp/rpiv-todo` | Reject | Removed. Note: this provided the `todo` task-list tool; removing it drops that tool. |
| `@narumitw/pi-goal` | Reject | `/goal` autonomous loop removed. |
| `@ogulcancelik/pi-herdr` | Reject | Superseded by `npm:pi-herdr-agents` for users choosing Herdr orchestration. |
| `harpy-theme` | Reject | Redundant with `pi-curated-themes` and `pi-theme-picker`. |
| `pi-terminal-theme` | Reject | Same — redundant theme pack. |
| `@tifan/pi-rename` | Reject | Unneeded; no clear day-to-day role. |
| `@mrclrchtr/supi-context` | Reject | Unknown surface; no justifiable default role. |
| `pi-prompt-control` | Reject | Unknown surface; no justifiable default role. |
| `@diegopetrucci/pi-context-inspector` | Reject | Development-only context debugging; superseded by `pi-context-view` for end-users. |
