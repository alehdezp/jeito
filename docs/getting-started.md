---
title: "Install jeito"
description: "Two-track setup (jeito Core vs. Full Cofounder Stack), checkout preparation order, registration, host-owned prompt sections, and remaining public delivery requirements."
tags: [jeito, installation, git, pi, setup, two-track]
created: 2026-08-28
updated: "2026-12-01"
status: pre-release
owns: "jeito installation, update, and registration entry paths"
audience: user
related: [README.md, docs/recommendations.md, skills/jeito-setup/SKILL.md, extensions/codeweave-pi/docs/setup.md]
---

# Install jeito

`jeito` is developed as a Git repository. Packages remain `"private": true` on npm, and a public immutable-ref Git release has not yet been proved (see the [publication register](publication-readiness.md)). npm prepares dependencies and extension-owned runtimes; Pi registers the prepared package. A failed preparation must never be followed by registration.

## Requirements

- Node.js `22.19+` within `22.x`, or `24+` (Node 23 lacks SQLite APIs required by Codeweave)
- npm
- Pi `>=1.5.0` / `1.6+` recommended for full V5 `codemode` and native runtime support (minimum peer floor is declared in [`package.json`](../package.json))
- Git
- Additional platform or credential requirements named by any selected extension README

`codeweave-pi` ships prebuilt, path-scrubbed native `pi-nav` binaries for **macOS Apple Silicon (`darwin-arm64`)**; read its [package entrypoint](../extensions/codeweave-pi/README.md) before selecting it. On Intel macOS (`darwin-x64`) or Linux (`linux-arm64` / `linux-x64`), `npm install --omit=dev` succeeds cleanly and prints the one-line local Rust build command (`cargo` prerequisite): `npm --prefix extensions/codeweave-pi run pi-nav:build`. Its runtime dependencies are minimal (`diff`, `js-tiktoken`, `yaml`) — local BM25F `docs_search` works out of the box with zero API keys and no mandatory local GGUF model downloads.

### Optional Fast Native LSPs & Multi-Agent Memory Hygiene (Recommended for All Installers)

`codeweave-pi` works out of the box with standard LSPs (`typescript-language-server`, `pyright-langserver`, `gopls`, `rust-analyzer`, `clangd`, `zls`, etc., with built-in multi-agent memory & thread caps). For **10–50× faster** type-checking and **`0 MB` idle LSP RAM** between turns across parallel agents, install the optional global native Rust LSPs:

```bash
npm i -g tsrs       # native Rust TypeScript 7 LSP (auto-used on TS7-compatible repos; auto-falls back to tsserver on baseUrl/legacy TS 5)
uv tool install ty  # Astral native Rust Python LSP (auto-used unless pyrightconfig.json is present; pyrefly is also auto-detected)
```

`node scripts/jeito-doctor.mjs` reports detected native LSPs and fallbacks. To opt out of either native backend at any time, set `JEITO_DISABLE_TSRS_LSP=1` or `JEITO_DISABLE_TY_LSP=1`. When using the portable [`bin/pi`](../bin/pi) launcher for V8 memory caps (`1536 MB` interactive / `1024 MB` subagents), `VITEST_MAX_WORKERS=2`, and `pi-sup` idle hibernation, ensure `~/.pi/agent/bin` precedes `mise`/`nvm` on `PATH` (for Fish: `fish_add_path --move --prepend --path "$HOME/.pi/agent/bin"` after `mise activate`).

## One-Prompt Agent Setup on macOS

If you already use Pi, Claude Code, or Codex, paste this prompt so your agent executes the full macOS install and verification flow safely:

```text
Clone https://github.com/alehdezp/jeito into ~/src/jeito (or git pull if present), run `npm install --omit=dev`, back up `~/.pi/agent/settings.json` and ensure `"codemode": { "mode": "on" }` is set, register the checkout with `pi install "$PWD"` (checking `pi list` for duplicate extension owners first), run `node scripts/jeito-doctor.mjs`, and preview any optional `SYSTEM.md` / `APPEND_SYSTEM.md` / `tool.yaml` updates via `/skill:jeito-setup` before applying them.
```

## Choose your track

`/skill:jeito-setup` guides you through three additive profiles — never forcing companions onto minimal setups:

### Profile 1 — `Core Standalone` (zero third-party packages)

Works on stock Pi (`>=1.5.0` / `1.7+` recommended) with **any** configured provider and **zero** third-party packages required. Installing the suite registers all 10 first-party extensions (`codeweave-pi`, `shell` + `codemode` + self-expiring `context-usage-guard`, `tooltap`, `websift`, `guidepin`, `draft-lift`, `stall-guard`, `blocklist`, `fff-search`, and zero-overhead `idle-hibernate`) with zero-key local BM25F `docs_search`, structural `refs`, hash-authorized `edit`, and cache-safe `tooltap`.

From a prepared checkout:

```bash
cd /absolute/path/to/jeito &&
npm install --omit=dev &&
  pi install "$PWD" &&
  npm run doctor
```

Enable Pi's built-in `codemode` runtime in `~/.pi/agent/settings.json` (stock Pi ships with `codemode` disabled by default):

```json
{
  "codemode": { "mode": "on" }
}
```

Do not also register a contained extension alongside the aggregate. After preparation and registration succeed, restart Pi and run `/skill:jeito-setup` to verify ownership and optionally seed host defaults (`~/.pi/agent/SYSTEM.md`, `~/.pi/agent/APPEND_SYSTEM.md`, and `~/.pi/agent/tool.yaml`). In Track 1 (`jeito` Core), `config/tool.yaml`'s optional `compress` and `subagent` entries are harmlessly ignored by `tooltap` when those Track 2 packages are not installed, and `codemode` dynamically hides `ego.*` browser cards when `ego-browser` is not installed.

### Profile 2 — `T3 + Terminal Power` & Profile 3 — `Full Cofounder Replica`

Builds on Profile 1 by layering independent companions curated in [Third-party recommendations](recommendations.md):
- **Profile 2 (`T3 + Terminal Power`):** Portable [`bin/pi`](../bin/pi) launcher (non-TTY login-shell env hydration for T3 Code across `zsh`/`fish`/`bash` + V8 memory flags + `pi-sup` idle hibernation), Pi `1.7+` native `"retry"` settings (replacing `@monotykamary/pi-retry` cleanly), `billion-context` prebuilt release `.tgz` with `"compaction": { "enabled": false }`, and `/skill:port-session-to-t3` + `/skill:continue-session-in-worktree`.
- **Profile 3 (`Full Cofounder Replica`):** Adds **`ego-browser`** (auto-detected with zero nerf when installed), `pi-cache-optimizer`, `pi-context-view`, `npm:pi-herdr-agents`, optional `OPENROUTER_API_KEY` for fast `s1.{filter,rank,bool}` semantic triage, `google/elephant-goldfish-model` (`egm-*`), and `scripts/upstream-sync.mjs` (`/skill:jeito-upstream-sync`). `jeito` never auto-installs or vendors these; install only the companions you want.

To preview or install the curated companion stack in one opt-in step (preview-only `--dry-run` by default; also configures `billion-context.json` with `pi.subagents.enabled = false` when `pi-herdr-agents` is included so overlapping subagent warnings never fire):

```bash
node scripts/setup-companion-stack.mjs                 # preview only (--dry-run default)
node scripts/setup-companion-stack.mjs --apply         # install companions, egm-* skills & starter model-routing
node scripts/setup-companion-stack.mjs --apply --with-themes --no-herdr
```

#### Upgrade-safe `~/.pi/agent/SYSTEM.md`, `APPEND_SYSTEM.md`, and `tool.yaml` customization

[`config/SYSTEM.md`](../config/SYSTEM.md), [`config/APPEND_SYSTEM.md`](../config/APPEND_SYSTEM.md), and [`config/tool.yaml`](../config/tool.yaml) are versioned, opinionated suite defaults, while active files under `~/.pi/agent/` remain host-owned:

- `config/APPEND_SYSTEM.md` structures upstream guidance with `<!-- section: <id> -->` markers so future `jeito` updates can be diffed cleanly against your host file.
- Add your own provider/model preferences and companion overlays in `<!-- section: user:* -->` or `<!-- section: kit:* -->` blocks (modeled on [`config/user-sections.example.md`](../config/user-sections.example.md)) rather than editing maintainer defaults directly — both `user:*` and `kit:*` blocks stay intact across upstream `jeito` updates for **both** `SYSTEM.md` and `APPEND_SYSTEM.md`.
- Inspect or edit active sections and drift against shipped defaults at any time with `/prompt status`, `/prompt diff`, and `/prompt edit`.
- Long-term zero-loss update command from your checkout:
  ```bash
  git pull && npm install --omit=dev && node scripts/activate-live.mjs --apply --reconcile-append-system
  ```
  (`activate-live.mjs` runs `--dry-run` by default if `--apply` is omitted, creates SHA-256 timestamped backups before mutating host files, and preserves all `user:*` and `kit:*` blocks.)
- Only `/skill:jeito-setup` (or explicit `activate-live.mjs --apply`) proposes seeding or updating `~/.pi/agent/SYSTEM.md`, `~/.pi/agent/APPEND_SYSTEM.md`, or `~/.pi/agent/tool.yaml`, always after preview, timestamped backup, and explicit confirmation. Standalone extensions never apply them.

## Start with one extension

With access to a `jeito` checkout, you can prepare a single workspace — for example, Websift alone:

```bash
cd /absolute/path/to/jeito &&
npm install --omit=dev --workspace @alehdezp/websift --include-workspace-root=false &&
  pi install "$PWD/extensions/websift"
```

Restart Pi and run `/web-doctor` to see which optional providers and extractors are available. The [Websift README](../extensions/websift/README.md#installation-and-first-use) explains prerequisites, possible charges, and `/web-setup`. Do not paste credentials into chat.

Keep the checkout at the registered path. Remove this registration with `pi remove /absolute/path/to/jeito/extensions/websift`; the checkout remains yours.

## Install one extension from a checkout

Pi Git sources cannot target a monorepo subdirectory, so a standalone extension must be installed from a local checkout. `guidepin` is the exception: its resources load only with the complete `jeito` suite.

```bash
cd /absolute/path/to/jeito &&
npm install --omit=dev \
  --workspace <exact-package-name> \
  --include-workspace-root=false &&
  pi install "$PWD/extensions/<directory>"
```

Use the extension README for its exact package name, requirements, and verification command. Do not register the aggregate and a contained extension together: duplicate tool or command names can prevent Pi from loading either copy.

### `codeweave-pi`'s prepared-checkout installer

Two entrypoints, one verifier. From the monorepo root (this alias exists only there):

```bash
cd /absolute/path/to/jeito &&
npm run install:codeweave-pi
```

From a prepared standalone extension root:

```bash
cd /absolute/path/to/jeito-codeweave-pi &&
node scripts/install-from-checkout.mjs
```

Both paths verify the Core payload before running `pi install`; do not run registration a second time. Continue with [`extensions/codeweave-pi/docs/setup.md`](../extensions/codeweave-pi/docs/setup.md); remaining native-artifact and release boundaries are tracked in the [publication register](publication-readiness.md#18-codeweave-pi-core-payload-delivery).

## Project-local registration

Prepare the package in its trusted checkout first, then register it from the consumer project:

```bash
pi install /absolute/path/to/prepared/package -l --approve
```

This writes the consumer project's `.pi/settings.json`; it does not replace npm preparation.

## Future immutable-ref Git distribution

The [publication register](publication-readiness.md) owns the remaining public acquisition and lifecycle proofs. Once an immutable ref is published and verified, Pi can own the managed clone and npm preparation. No placeholder release command is a working public installation path today.

## Update, remove, or recover

Keep editable development source separate from immutable installed packages. For `codeweave-pi`, stage and verify the new immutable directory without touching the current owner, then switch the sole effective owner, restart affected consumers, and retain the old directory for rollback — the full procedure lives in [`extensions/codeweave-pi/docs/setup.md`](../extensions/codeweave-pi/docs/setup.md), and `/skill:jeito-setup` owns ownership discovery, approval, and the registration transaction. A pinned Git ref is not immutable on-disk isolation: Pi-managed Git updates reset, clean, and reinstall dependencies in one host/repository-keyed directory. Use `/skill:jeito-setup` for overlap checks, package removal, and recovery; extension-specific setup stays with the extension's own README or setup skill.
