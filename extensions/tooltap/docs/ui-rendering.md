---
title: "tooltap one-control UI rendering"
description: "UI-only density, frame, color, and width contract for the public tools control and /tools manager."
tags: [tooltap, tools, ui-rendering, tui]
created: 2026-07-26
updated: "2026-11-18 17Z"
status: active
owns: "tools call/result UI rendering contract for tooltap"
audience: contributor
related: [contract.md, adr/0010-configured-cache-safe-routing.md]
---

# One-control UI rendering

This is UI-only. `extensions/index.ts` registers `tools` with `renderShell: "self"` and imports `renderToolsCall`, `renderToolsResult`, and `resetDisplayDensityForTests` from `extensions/render.ts`. Renderer edits must not change routing, enablement, permission, selector policy, or execution.

## What it does

The [fleet density/card contract](../../codeweave-pi/docs/density-card-contract.md) owns shared rendering rules; this page owns the `tools`-specific wiring below:

- open-right rounded frame (`╭──`, `│`, `╰──`);
- shared `Symbol.for("pi.agent.jeitoDensity.v1")` density read live on every render;
- exact `ultra` 1-line, `condensed` 8-line, `normal` 30-line and `extended` 120-line budgets, including header and footer;
- colored frame/title/accent and success/warning/error status icons;
- enablement labels such as `tools +N` and execution labels such as `tools → exact_name`;
- ANSI-safe width clamping and truncation;
- UI omission only in the existing footer, with indicator width reserved before optional label metadata (`Ctrl+U` appears only when the next density reveals retained rows, never at `extended`).

## Code map

- `extensions/jeito-card-layout.ts` ships byte-identically from [`shared/jeito-card-layout.ts`](../../../shared/jeito-card-layout.ts). `extensions/index.ts` re-exports `JEITO_DENSITY_BUDGETS` verbatim `from "./jeito-card-layout.ts"`.
- `extensions/render.ts` owns `CachedBlock`, `TextBlock`, `StowDensityBlock`, `StowUnifiedBlock`, ANSI/width handling, `renderToolsCall`, and `renderToolsResult`.
- `extensions/manager.ts` owns the interactive `/tools` policy manager TUI and `#`/`##` autocomplete provider wrapper.
- `extensions/index.ts` wires `renderShell: "self"`, `renderToolsCall`, `renderToolsResult`, and propagates error status via `tool_result` when `details.tooltapIsError === true` so failed cards keep rich details and `✗` icons.

## Verification

Run `npm run verify --workspace @alehdezp/tooltap` and `npm run test:ui` from the repository root. `tests/jeito-density-matrix.test.mjs` owns mounted-card lifecycle, widths 56/88/120, footer-only omission, local-copy identity, and package inclusion.
