---
title: "Real-world tooltap verification contract"
description: "Deterministic package checks and live Pi 1.5+ verification gates for native and gateway routes."
tags: [tooltap, live-verification, provider-routing, tools]
created: 2026-07-26
updated: "2026-11-18 17Z"
status: active
owns: "Deterministic and live route verification criteria for tooltap"
audience: contributor
---

# Real-world tooltap verification contract

Local tests verify policy, discovery, loadout projection, epoch rebasing, and execution mechanics. Live checks verify end-to-end provider acceptance on a running Pi 1.5+ host.

## Package verification gate

```bash
npm run verify --workspace @alehdezp/tooltap
npm run test:ui
```

`npm run verify --workspace @alehdezp/tooltap` runs:
1. Strict TypeScript check (`tsc --noEmit --strict` across `extensions/*.ts`, `test-harness.ts`, `policy.test.ts`).
2. `test-harness.ts` covering:
   - zero Pi `dist/` monkey-patch APIs (`getRegisteredTool`, `setActiveToolsWithDeferred`, `getDispatchTools`, `setDispatchTools`, `setToolPromptOverrides` absent);
   - `modelSupportsNativeAppend` and `resolveEffectiveRoute` capability gates and safe `gateway` fallback;
   - `prepareLoadout` (`hiddenDeclarations` on gateway, `emittedNative` on native, explicit `descriptions` override + `Codemode:` suffix preservation);
   - `reachesTools` exact match vs `"all"` for connecting MCP servers;
   - `ctx.executeTool` + `tool_result` (`tooltapIsError: true` preserves `isError: true` + rich `details`) and `tool_call` permission guard;
   - 1-step exact auto-enable execution and 2-step discovery + execution (`only-name`, `disabled`, `model-only`);
   - `model_select` epoch rebasing, `context_with_system` projection, `session_tree` / `v2` / `v1` restoration, and `session_compact` refresh;
   - `tooltap:project-context:v1` (`draft-lift` parity), `#`/`##` reference-only vs refresh markers, `/tools`, `/tool`, and `/stow-dump-context`.
3. `policy.test.ts` covering `tool.yaml` parsing, layer precedence, lockfile contention, discovery BM25, MCP collapse, live density rendering, and `ToolsManagerModel`.
4. `npm pack --dry-run` verifying package manifest and file allowlist.

## Live Pi 1.5+ verification criteria

Record `(provider, api, model, pi_version, tooltap_version, route)` for each live check:

### Gateway (`gateway`)
- `tools.description` and ordinary `tools[]` / `<tools>` / `<rules>` stay frozen when `epochLate` tools enable or async MCP servers connect.
- Both 2-step (`tools({ request })` -> `tools({ request, arguments })`) and 1-step (`tools({ request, arguments })`) execute the real target via `ctx.executeTool()` and return real output.
- Enabling a `codemode`-callable tool lets `codemode` scripts invoke `tools.<id>(...)` while un-enabled tools remain blocked by `tool_call`.
- Failed executions display `✗` in the TUI card with preserved `details` and `isError: true`.

### Native (`native`)
- Capable models (`anthropic-messages` with `supportsMidConvoToolChanges`, `openai-responses` / `openai-codex-responses` / `azure-openai-responses` with `supportsAdditionalTools` or `supportsToolSearch`, `openai-completions` with `supportsMidConvoToolAdditions`, all with `supportsMidConvoSystemMessages`) emit newly enabled tools via native tail append without rewriting the prefix.
- Enabled tools execute directly by exact name; disabling one mid-session via `/tools` blocks `tool_call` without retroactively stripping an already-emitted declaration.

### Model-epoch rebasing
- Switching to a different `(provider, api, id)` promotes eligible `unlocked` tools into `epochBaseline`, updates `tools.description` once at the switch boundary, and projects `epochBaseline` onto `messages[0].toolsAdded` via `context_with_system` and `tooltap:project-context:v1`.
