---
title: "How tooltap makes deferred tools visible and executable"
description: "Operational mental model for Pi 1.5+ prepareLoadout hiddenDeclarations, ctx.executeTool, model epochs, and cache stability."
tags: [tooltap, architecture, provider-tools, model-epochs, gateway, cache-stability]
created: 2026-07-26
updated: "2026-11-18 17Z"
status: active
owns: "The operational mental model connecting tooltap state, provider visibility, and executable tool definitions"
audience: contributor
---

# How tooltap makes deferred tools visible and executable

tooltap keeps most tool schemas out of startup context while exposing one stable `tools` control (`exposure: "model-only"`). On Pi 1.5+, **registered**, **active**, **visible to the provider**, **enabled in the current epoch**, and **callable** are distinct properties—with zero `dist/` monkey-patches.

`docs/contract.md` owns the binding contract; this page explains how the Pi 1.5+ pieces fit together.

## Five tool states in Pi 1.5+

| State | Meaning | Owner / mechanism |
|---|---|---|
| Registered | Pi knows the tool's name, schema, exposure, and `sourceInfo`. | `pi.getAllTools()` |
| Active (`pi.getActiveTools()`) | Included in Pi's active set (`loadout.declared`) and callable via `ctx.executeTool()` / `codemode` when `exposure` allows. | `computeActiveSet()` in `extensions/index.ts` |
| Hidden declaration (`hiddenDeclarations`) | Active and callable via `ctx.executeTool()` / `codemode`, but omitted from `tools[]`, `<tools>`, `<rules>`, and `system.toolsAdded`. | `prepareLoadout` in `extensions/index.ts` |
| Epoch-enabled (`epochBaseline` / `epochLate`) | Permitted by `tool_call` and persisted in `tooltap-enabled-v2`. | `enableTools()`, `beginModelEpoch()`, `tool_call` hook |
| Provider-visible | Included in `visibleDeclared` and serialized to the model. | `prepareLoadout` + `context_with_system` |

## Model epochs and routes

```text
registered tool
   ├─ access: always ───────────────► baselineDeclared ──────► visible full schema
   ├─ model switch (epoch boundary) ─► epochBaseline ─────────► visible full schema
   └─ enabled mid-epoch ─────────────► epochLate ─┬─ native ──► visibleDeclared (tail append) + emittedNative
                                                  └─ gateway ─► hiddenDeclarations + ctx.executeTool / codemode
```

- **Auto-routing:** `modelSupportsNativeAppend(model)` selects `native` when the active model's Pi `compat` supports mid-conversation tool append (`anthropic-messages`, `openai-responses`, `openai-codex-responses`, `azure-openai-responses`, `openai-completions`), and `gateway` otherwise. Explicit `routing.native` on an incapable model falls back safely to `gateway`.
- **Gateway (`hiddenDeclarations`):** `epochLate` tools enter `pi.getActiveTools()` so `ctx.executeTool()` and `codemode` can run them, while `prepareLoadout` puts them (plus any un-enabled late-registered MCP tools) in `hiddenDeclarations`. Neither `tools.description` nor `tools[]` / `<tools>` / `<rules>` changes mid-epoch.
- **Native (`visibleDeclared` + `emittedNative`):** `epochLate` tools stay out of `hiddenDeclarations` so Pi emits native mid-conversation tool additions at the tail. `emittedNative` ensures a mid-session `/tools` disable blocks execution via `tool_call` without retroactively emitting `toolsRemoved`.
- **1-step and 2-step execution:** `tools({ request })` discovers or enables and returns complete contracts (`promptSnippet` and `promptGuidelines` captured from `before_agent_start.systemPromptOptions`). `tools({ request, arguments })` resolves one exact registered tool, auto-enables if needed, and runs `ctx.executeTool(name, args, { signal, onUpdate })`. `model-only` tools cannot run nested through `ctx.executeTool` and surface an explicit diagnostic.

## File ownership inside `extensions/tooltap/`

- `extensions/index.ts` — Pi 1.5+ lifecycle, `prepareLoadout`, `reachesTools`, `ctx.executeTool`, `tool_call` / `tool_result` guards, epoch state, markers, compaction refresh, `context_with_system`, `tooltap:project-context:v1` (`draft-lift` parity), and commands (`/tools`, `/tool`, `/stow-dump-context`).
- `extensions/policy.ts` — modern & legacy `tool.yaml` parsing, layer inheritance, pattern matching, route resolution, lockfile persistence, and session-start discovery sync.
- `extensions/discovery.ts` — additive BM25 capability search, `trustedDescriptionSources`, MCP namespace collapse, and deterministic `buildControlDescription`.
- `extensions/manager.ts` — interactive `/tools` TUI manager and `#` / `##` autocomplete provider wrapper.
- `extensions/render.ts` & `extensions/jeito-card-layout.ts` — shared density-aware TUI cards (`Symbol.for("pi.agent.jeitoDensity.v1")`).
