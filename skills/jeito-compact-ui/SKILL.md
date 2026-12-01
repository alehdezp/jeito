---
name: jeito-compact-ui
description: >-
  Implement maintainable jeito Pi tool rendering with four shared density levels,
  width-safe ANSI, typed evidence and bounded component caching. Ctrl+U cycles
  jeito density; Ctrl+O remains native Pi.
disable-model-invocation: true
---

# jeito compact UI

Use this skill when adding or changing first-party tool-output rendering. Extend the
owning renderer instead of copying a new style framework or an outdated template.

## Read the owners

- `extensions/codeweave-pi/docs/density-card-contract.md` owns density, persistent
  call/result cards, invalidation, host spacing and the fleet acceptance test.
- `extensions/codeweave-pi/docs/ui-rendering.md` owns visual/evidence rules and its
  **Rendering cost and future work** section owns performance guidance.
- Use the implementation in the changed package: Codeweave's
  `src/core/tui-render.ts`, Shell's `index.ts`, Tooltap's `extensions/index.ts`, or
  Websift's `src/ui/tui-render.ts`. Tooltap's own UI document narrows its control chrome.

## Implementation constraints

1. Preserve the tool's execution, schema and model-visible evidence. Rendering is a
   display projection; it cannot invent authority, coverage or successful outcomes.
2. Share `Symbol.for("pi.agent.jeitoDensity.v1")`: `ultra → condensed → normal → extended`,
   with budgets 1/8/30/120 and default `condensed`. Ultra is one frameless status line.
   Read density on every render, including before a cache hit. Ignore Pi's `expanded`
   flag for jeito density. Codeweave owns the single Ctrl+U registration; Ctrl+O stays native.
3. Use `renderShell: "self"`, `renderCall`, `renderResult` and the existing persistent
   `context.state.card` pattern. Result stubs capture their own card; clear temporary
   result pointers after use. The host owns leading spacing; never rewrite installed Pi.
4. Reuse the owner's `CachedBlock`: one most-recent frame per component, invalidated
   by setters, call/result/theme refreshes and child revisions. Return cached arrays
   without mutating them. Theme identity is not a sufficient invalidation signal.
   Keep result data immutable or replace it through an invalidating setter.
5. `render()` and `invalidate()` do no I/O and request no redraw. Use actual state/input
   events and Pi's scheduler. Prefer a static working indicator to a cosmetic timer.
   Never add a global strong-reference registry of live transcript components.
6. Preserve semantic colors, status, hashes, diagnostics, continuation and omission
   markers. Reuse the owner's ANSI/control-safe width helpers and Pi width primitives.
   Font detection is bounded at load time and fails closed. Keep Kitty graphics enabled.
7. Keep standalone package installation working. Do not import sibling extension
   runtimes or pin dependency versions from a documentation snippet. Read package manifests.
8. Host settings belong to the user. Follow the setup owner for configuration changes;
   UI work does not authorize reloading active sessions. Unfocused is not necessarily
   hidden: background rendering needs a real host visibility contract, not a focus hack.

## Verify the changed boundary

Add new rendered tools to `tests/jeito-ui-catalog.mjs`. Run `npm run test:ui`, then the
owning package's focused checks. Exercise persistent cards through result replacement,
width/density changes and theme refreshes, plus no-state rendering. For performance work,
capture before/after with `tests/jeito-render-benchmark.mjs`; distinguish warm redraw cost
from first-render, model execution and terminal CPU.

Use `npm run ui:gallery` for visual changes. Claim live behavior only after checking a
fresh authorized Pi session in the user's selected terminal/multiplexer. Never close or
reload active sessions as an implicit test step. Follow the existing performance guide
for Pi/Herdr and third-party work instead of creating a competing UI guide.
