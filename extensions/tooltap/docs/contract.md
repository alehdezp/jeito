---
title: "tooltap extension contract"
description: "Binding one-control contract for Pi 1.5+ zero-patch tool surfaces, model-epoch rebasing, native append vs gateway hiddenDeclarations, and 1-step/2-step execution."
tags: [tooltap, tools, provider-routing, gateway, cache-stability]
created: 2026-07-10
updated: "2026-11-30 00Z"
status: active
owns: "Binding additional-tool policy, one-control route execution, restoration, and cache-safety boundary"
audience: contributor
---

# tooltap extension contract

This document is binding. If code, configuration, tests, or provider behavior differs, treat that as a bug until the owner deliberately changes this contract.

## North star

A fresh agent encounters one coherent control (`tools`), reaches the right additional capability, learns the minimum real contract, and executes correctly without learning internal route names. Additional tool schemas and instructions stay out of startup context because they are often unnecessary, and gateway provider tool bytes stay frozen within a model epoch. Zero Pi `dist/` monkey-patches are used.

## One public control

tooltap registers exactly one model-facing control named `tools` with:
- `exposure: "model-only"`
- `executionMode: "sequential"`
- `renderShell: "self"`, `renderCall: renderToolsCall`, `renderResult: renderToolsResult`
- Uniform schema across all routes: `{ request: string, arguments?: Record<string, unknown> }` (`additionalProperties: false`). In discovery/enablement mode (`arguments === undefined`), `prepareArguments` also normalizes `{ requests: string[] }` (or array `request`) into a comma-separated `request` string without altering the frozen JSON schema.
- `reachesTools(args)` returning `[exact.name]` when `args.request` matches a currently registered tool name, all exact matched tool names across a comma/semicolon-separated (or normalized `requests[]`) batch when `arguments === undefined` and every selector matches a registered tool, or `"all"` otherwise so Pi waits for connecting MCP servers.

`tools.description` is computed via `buildControlDescription` at `session_start`, `session_tree`, and genuine `model_select` epoch switches (before the epoch's first turn starts), and is never rebuilt mid-epoch when late tools enable or async MCP servers connect.

## Selector resolution and discovery

Tool names and configured group names share one normalized namespace:
1. Exact unique tool or configured group identifier (including `tool:<name>` / `group:<name>`).
2. Additive BM25 capability search (`selectTools`) over policy-eligible `on-demand` tools' names, `useWhen`, `notWhen`, `description`, and parameter property names.

Fuzzy selection auto-enables one tool only when it clears the score/ratio threshold and its discovery text has an explicit authority: host-authored `useWhen`/`description`, or the registered source description when `sourceInfo.source` is listed in `trustedDescriptionSources`. Otherwise it returns up to three ranked suggestions without mutating permissions. `only-name` and `disabled` tools never enter fuzzy suggestions.

Startup normalized collisions block enablement while keeping `tools` registered. Late colliding registrations are quarantined with a diagnostic. If another extension owns `tools`, its registration remains intact and tooltap diagnoses the conflict.

## Model epochs and route selection

`resolveEffectiveRoute(policyState, model)` determines `native` vs `gateway`:
- `modelSupportsNativeAppend(model)` checks Pi 1.5+ compat flags:
  - `anthropic-messages`: `supportsMidConvoSystemMessages === true && supportsMidConvoToolChanges === true`
  - `openai-responses` / `openai-codex-responses` / `azure-openai-responses`: `supportsMidConvoSystemMessages === true && (supportsAdditionalTools === true || supportsToolSearch === true)`
  - `openai-completions`: `supportsMidConvoSystemMessages === true && supportsMidConvoToolAdditions === true`
- Configured `routing.gateway` forces `gateway`. Configured `routing.native` uses `native` only when `modelSupportsNativeAppend(model)` is `true`, otherwise falling back safely to `gateway`. Unconfigured models auto-select `native` when capable, else `gateway`.

`prepareLoadout(loadout)` owns model-facing visibility:
- `visibleDeclared = { "tools", ...baselineDeclared, ...epochBaseline, ...emittedNative, ...(native ? epochLate : []) }`
- `hiddenDeclarations`: every tool in `loadout.declared` not in `visibleDeclared`.
  - On `gateway`, `epochLate` and un-enabled late-registered tools stay out of `tools[]`, `<tools>`, and `<rules>` while remaining callable through `ctx.executeTool()` and `codemode`.
  - On `native`, newly declared `epochLate` tools enter `emittedNative` so mid-session `/tools` disables block via `tool_call` without retroactively emitting `toolsRemoved`.
- `descriptions`: emitted only for visible declared tools with an explicit policy `description` override, preserving `codemode`'s `\n\nCodemode: \`tools.${id}(args)\` resolves to ${outputDesc}.` suffix when `codemode` is in `loadout.declared` and the tool is callable.

A genuine `model_select` identity change (`provider`, `api`, `id`) promotes all non-disabled `unlocked` tools into `epochBaseline`, clears `epochLate`, `emittedNative`, and `staleContracts`, recomputes `frozenControlDescription`, updates `pi.setActiveTools`, and persists `tooltap-enabled-v2`. Same-model reselects preserve the current epoch.

## 1-step execution, 2-step discovery, and `tool_call` guard

- **2-step (`arguments === undefined`):** Resolves `request` (including comma- or semicolon-separated tool/group selector batches and `requests: [...]` arrays normalized by `prepareArguments`), enables missing eligible tools in one call while keeping gateway `tools[]` byte-identical, delivers combined contracts (`description`, `useWhen`/`notWhen`, `parameters`, `promptSnippet`, `promptGuidelines`), and gives route-appropriate next-step guidance.
- **1-step (`arguments !== undefined`):** Strictly single-target. Resolves one exact registered non-group tool name (stripping optional `tool:`), rejects `disabled` and `model-only` targets, auto-enables if not yet active/unlocked, and executes via `await ctx.executeTool(target.name, params.arguments, { signal, onUpdate })`. Errors preserve `isError: true` and rich `details` through `tool_result` (`details.tooltapIsError === true`), appending the target contract when validation fails.
- **`tool_call` guard:** Allows `tools`; blocks `tool_search`, `disabled`, quarantined, and un-enabled tools with explicit guidance.

## Policy, markers, compaction, and `draft-lift` projection

- Four access tiers (`always`, `on-demand`, `only-name`, `disabled`) plus `unlisted: true`, `useWhen`, `notWhen`, `description`, `promptSnippet`, `promptGuidelines`, `label`. Both modern (`defaults`, `tools`, `groups`) and legacy (`policy:`, `toolOverrides`, etc.) shapes are supported; malformed policy fails closed. Untrusted workspaces ignore `.pi/tool.yaml`.
- `/tools` saves policy updates atomically via `manager.ts` and reloads `policyState` in memory via `onPolicySaved`: `disabled`, `on-demand`, and `only-name` apply immediately while `always` applies next session without mutating `baselineDeclared`.
- `before_agent_start` captures `systemPromptOptions.toolSnippets` / `toolGuidelines`, applies baseline policy overrides, and activates missing/stale `#group` or `##tool` markers (reference-only when already enabled and not stale).
- `session_compact` marks `epochLate` tools in `staleContracts` for one-time refresh on the next request or marker.
- `session_start` and `session_tree` reconstruct branch state from `tooltap-enabled-v2` / `tooltap-enabled-v1` and transcript `system.toolsAdded`.
- `context_with_system` projects `epochBaseline` onto `messages[0].toolsAdded` cleanly and idempotently.
- `tooltap:project-context:v1` filters `hiddenDeclarations` out of `request.tools`, applies effective `prepareLoadout` descriptions + `Codemode:` suffix, and projects `epochBaseline` onto `messages[0].toolsAdded` so `draft-lift` shares the main session's prompt prefix.

## Required direct checks

Run `npm run verify --workspace @alehdezp/tooltap` and `npm run test:ui` from the repository root.
