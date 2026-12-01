<!--
---
title: "tooltap — additional tools without rewriting the starting prompt"
description: "Discover and enable Pi tools on demand via Pi 1.5+ native loadout hooks, gateway execution, and model-epoch rebasing with zero Pi dist/ patches."
tags: [jeito, tooltap, tool-loading, cache-stability]
created: 2026-07-26
updated: "2026-11-18 17Z"
status: pre-release
owns: "The approachable tooltap package entrypoint"
audience: mixed
related: [docs/README.md, docs/contract.md, docs/real-world-verification.md]
---
-->
# tooltap

![Tooltap — tools when you need them.](docs/images/v2-banner.svg)

Loading every available tool at startup spends context before the agent knows which ones it needs. Changing the beginning of the prompt or early tool declarations to add a tool later can also invalidate the prefix a provider has cached.

**tooltap keeps the start small without making later tools unusable.** Its single stable `tools` control (`exposure: "model-only"`) separates discovery, permission, contract delivery, and execution on stock Pi 1.5+ with zero `dist/` monkey-patches.

## Native append or gateway `hiddenDeclarations` — selected automatically

| Execution route | How late-enabled tools work | When selected |
| --- | --- | --- |
| `native` | Enabled tools enter `visibleDeclared` so Pi appends mid-conversation tool declarations natively at the tail; the model calls them directly by exact name. | Auto-selected when the active model's Pi `compat` supports mid-conversation tool append (`anthropic-messages`, `openai-responses`, `openai-codex-responses`, `azure-openai-responses`, `openai-completions`), or when `routing.native` matches a capable model. |
| `gateway` | `prepareLoadout({ hiddenDeclarations })` freezes `tools[]`, `<tools>`, and `<rules>` within the epoch while keeping enabled tools callable via `ctx.executeTool()` and `codemode`. | Auto-selected everywhere else (DeepSeek, GLM, Kimi, custom gateways, or misconfigured `native` models lacking compat support). |

Within one provider/API/model epoch, `tools.description` and baseline declarations stay frozen—even when late tools enable or async MCP servers connect. A genuine `model_select` switch promotes previously enabled eligible tools into `epochBaseline` for the new model's starting surface.

## One-step exact execution and two-step discovery

The single `tools` control accepts `{ request: string, arguments?: Record<string, unknown> }`:

- **Two-step discovery (`request` only):** Resolves exact tool names, configured groups, or additive BM25 capability search. Returns complete tool contracts (`description`, `useWhen`/`notWhen`, `parameters`, `promptSnippet`, `promptGuidelines`) when decisive, or up to three ranked candidates without mutating permissions.
- **One-step exact execution (`request` + `arguments`):** Resolves an exact registered tool name, auto-enables it if needed (unless `disabled` or `model-only`), and runs `ctx.executeTool(name, args, { signal, onUpdate })` so `tool_call`, `tool_result`, cancellation, streaming updates, and rich error details behave identically to direct calls.

## Access policy and `/tools` manager

Configure `~/.pi/agent/tool.yaml` (and trusted workspace `.pi/tool.yaml` layers) with four explicit access tiers:

- `always` — declared with full schema at session start (`baselineDeclared`).
- `on-demand` — omitted at startup; discoverable via `tools`, enabled per epoch.
- `only-name` — omitted from catalog and fuzzy search; enabled by exact name, `##tool`, `/tool`, or group.
- `disabled` — blocked across discovery, activation, restoration, and execution.

Run `/tools` to open the interactive policy manager (or `/tools <name> <access> [--project]`). Edits to `disabled`, `on-demand`, and `only-name` take effect immediately in memory without mutating `baselineDeclared`; `always` takes effect at the next session or model switch. `/tool`, `##tool`, and `#group` shortcuts feed the same policy and epoch state.

## Runtime requirements and installation

Requires Node.js `>=22.19.0` and `@earendil-works/pi-coding-agent` `>=1.5.0` (no Pi `dist/` patches required).

```bash
cd /absolute/path/to/jeito
npm install --omit=dev \
  --workspace @alehdezp/tooltap \
  --include-workspace-root=false
pi install "$PWD/extensions/tooltap"
```

## Verification

```bash
npm run verify --workspace @alehdezp/tooltap
```

This runs strict TypeScript typechecking, `test-harness.ts`, `policy.test.ts`, and `npm pack --dry-run`. See [live verification](docs/real-world-verification.md) for end-to-end provider checks.
