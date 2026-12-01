---
title: "jeito density levels and unified tool-card contract"
description: "The reference for adding a jeito-rendered tool card: density levels, ensure/bind/frame pattern, block contract, host-owned spacing, and the matrix acceptance test."
tags: [jeito, tui, density, tool-cards, unified-block, host-boundary]
created: 2026-08-25
updated: "2026-10-05 12Z"
status: active
owns: "Density level system, unified card pattern, block render contract, and host-owned leading spacing"
audience: contributor
code:
  [
    src/core/tui-render.ts,
    ../shell/index.ts,
    ../tooltap/extensions/index.ts,
    ../websift/src/ui/tui-render.ts,
  ]
related:
  [
    docs/ui-rendering.md,
    ../../tests/jeito-density-matrix.test.mjs,
    ../../.pi/goals/single-line-ultra-cards/goal.md,
  ]
---

# Density levels and the unified tool-card contract

This document supersedes the density/card sections of `docs/ui-rendering.md`, which
keeps visual style, color decisions, and the model/TUI output-quality contract. If
this file and `ui-rendering.md` disagree about density or card structure, this file wins.

## The four density levels

One shared global, one shortcut, everywhere:

| Level       | Budget (content lines) | Card shape                                                        |
| ----------- | ---------------------- | ----------------------------------------------------------------- |
| `ultra`     | 1                      | single status line, no frame                                      |
| `condensed` | 8                      | `╭── title` + up to 6 priority-selected body rows + `╰── label` carrying any UI-omission indicator (=8 total) |
| `normal`    | 30                     | same shape, larger body budget (top + 28 body + footer)           |
| `extended`  | 120                    | same shape, effectively full body (top + 118 body + footer)       |

- State lives on `globalThis[Symbol.for("pi.agent.jeitoDensity.v1")]` as `{ level }`;
  index into `["ultra","condensed","normal","extended"]`. **Default is `condensed` (level 1)** —
  new sessions start there unless the host already has shared density state.
- Every surface reads the same symbol via its own local `currentDensity()` /
  `cycleDensity()` / `resetDisplayDensityForTests()`. Never import these across
  extension packages — each surface keeps its own copy (repo ownership rule), but they
  must agree on the level mapping and default.
- **Ctrl+U** cycles the level. It is registered exactly once, in
  `extensions/codeweave-pi/index.ts` (`jeitoCodeweavePiExtension`), which calls
  `cycleDensity()` then `appendEntry(...)` to force a TUI reflow. No other surface may
  register it.
- Density is **read inside `render()` on every call**. Never bake it into a field at
  construction time, or Ctrl+U stops reflowing already-mounted cards.
- Pi's `ctx.expanded` (Ctrl+O) is ignored by every jeito renderer. `isExpanded()`
  means exactly `currentDensity() === "extended"`.
- **Separator preference**: `wantsLeadingSpacer()` is `currentDensity() !== "ultra"`.
  This component metadata does not override installed Pi's separator policy; see
  Host-owned leading spacing below. The card itself adds no blank padding.

## Canonical pattern: adding a rendered tool

Three moving parts per surface plus one shared state slot. codeweave-pi
(`src/core/tui-render.ts`) is the reference implementation; shell/tooltap/websift mirror it.

```ts
// 1) renderCall — create or refresh THE card for this tool execution.
export function renderFooCall(args: any, theme: ThemeLike, context: any = {}): any {
  const title = /* icon + bold tool name + accent detail */;
  const w = widthOf(undefined, context);
  const card = ensureFooCard(context, "foo", theme, w, title);
  if (card) return card;                 // <- the unified card IS the call component
  return new TextBlock(frameTop(title, w)); // legacy fallback when ctx.state is absent
}

// 2) renderResult — bind FIRST LINE, build body, hand to framed().
export function renderFooResult(result: any, options: any, theme: ThemeLike, context: any = {}): any {
  bindFooResultCard(context);            // MUST be the first statement
  rememberDensity?.(theme, options, context);
  const status = frameStatus(result, options, context);   // always define before use
  const width = widthOf(options, context);
  return framed(buildBodyLines(result, theme), fooLabel(result, theme), status, theme, width, "foo");
}
```

```ts
// 3) framed() routes into the active card and returns a ZERO-LINE stub when bound:
function framed(lines, label, status, theme, width, tool, maxLines): any {
  const block = new FooDensityBlock(lines, label, status, theme, width, tool, maxLines);
  const card = activeFooCard;
  activeFooCard = undefined;
  if (card) {
    card.receiveBlock(block);
    return { render: () => [], invalidate() {}, wantsLeadingSpacer: () => card.wantsLeadingSpacer() };
  }
  return block;                          // standalone path (tests, no-state callers)
}
```

Why this shape: Pi's `ToolExecutionComponent.updateDisplay()` rebuilds its container
and re-invokes the hooks when tool display state changes. Both hooks receive the same
`ToolRenderContext.state`; keeping the card at `state.card` preserves component identity
and its cached frame across ordinary redraws. `refreshCall` and `receiveBlock` invalidate
that frame when the hooks deliver changes. The zero-line stub prevents a second card.
Capture its owning card locally, then clear the temporary result pointer; a later tool
must not change which component an earlier stub references.

Register the tool with `renderShell: "self"` plus both hooks. A tool registered without
them falls back to Pi's unframed default Box — that is how `web_fetch` ended up outside
the frame once; don't repeat it.

## Block contracts

### The unified card (`*UnifiedBlock`)

One class per surface. Required surface:

- ctor `(tool, theme, width, title[, target])`; `refreshCall(...)` updates those fields.
- `wantsLeadingSpacer(): boolean` → `currentDensity() !== "ultra"`; retained component
  metadata, subject to the host-owned spacing boundary below.
- `receiveBlock(block)` stores the result-side density block and invalidates the card;
  `setText()` is a compatibility no-op on the unified container only.
- `invalidate()` clears the cached frame and invalidates the child. It never requests
  a redraw. Child `setText()`/`invalidate()` advance a revision checked by the parent.
- The package-local `CachedBlock` retains only the last width/density/child-revision
  frame. `render()` reads density before lookup; `renderLines()` owns the uncached
  presentation. Treat returned arrays and stored body inputs as immutable; use setters
  or replacement blocks for changes. No global live-component registry is needed.
- `render(width): string[]`:

| state      | ultra                          | condensed / normal / extended                                  |
| ---------- | ------------------------------ | --------------------------------------------------------------- |
| no block   | `… tool` (pending glyph line)  | `frameTop(title)` + supplied Shell command rows when present + `frameBottom("… pending tool")` |
| has block  | single glyph line (below)      | `[frameTop(title), ...bodyBlock.render(w)]` capped               |

Ultra line grammar (all clamped via the surface's ANSI-safe clamp):
`glyph bold(tool) [accent(target)] · muted(metric) [· muted(diagnostic)]`.
The target and metric receive separate width budgets so a long query cannot erase status
evidence at narrow widths. Mutation tools remove duplicated action/path prose and put the
edit-authority hash before lower-priority counts. On warning/error/partial, surface the
first matching reason line from the body (codeweave-pi's regex is the reference). Deduplicate
before composing: strip the status glyph, the tool name, and the target/detail from the
result label before it becomes the metric (codeweave-pi `ultraLine`, shell `ultraMetric`,
tooltap/websift `plainLabel` slices are the four references) — a metric that repeats the target
wastes the narrow budget and reads as duplication.

### The density block (`*DensityBlock`)

Owns body shaping for standalone/fallback use and supplies the body under wider levels.

- Total rendered budgets are fleet-wide and exact: `condensed → 8`, `normal → 30`, `extended → 120`; the header and footer count toward them.
- `ultra` branch retained: footer-only (this is what no-state callers see).
- Overflow belongs on the existing footer line: `… UI truncated to N lines · Ctrl+U to show`, degrading to compact cap indicators when width binds, never a muted body row or a second notice row. The expand hint appears only when the next density's selection actually reveals retained evidence; extended says `… UI N-line limit` because Ctrl+U wraps to ultra. Width budgeting must reserve the indicator and preserve status, outcome and critical identity before optional metadata. All four extension layout owners—codeweave-pi, websift, Shell and tooltap—now use the canonical selection core and this footer contract. This is source implementation, not proof of a host-loaded renderer.
- Must expose getters used by the unified card: `labelText`, `blockStatus`,
  `bodyLines` (codeweave-pi also `budget`). websift's block grew these after the matrix caught
  their absence — copy them when porting.
- Inherits the same bounded cache as the unified card; `setText()` invalidates it.
  Theme refresh may reuse the same theme object, so object identity alone is insufficient:
  honor Pi invalidation and hook refreshes, including rebuilding preformatted ANSI text.
- Codeweave `structuredFindPreview`, `structuredMatchesPreview`, `structuredDocsPreview`, `structuredDiffPreview` and prepared-Diff projections retain eligible delivered rows for render-time selection. Their overflow/mounted variants are covered in `tests/v3-core.test.mjs`; the root matrix owns fleet geometry and lifecycle. Producer omissions and intentional eligibility policies remain separate from UI truncation, and source certification never depends on displayed rows.

### Mutation result cards (edit/write) and the shared layout core

- `renderEditResult`/`renderWriteResult` extract schemaVersion1 `details` once per result hook into semantic rows plus footer tokens (`tui-render.ts::mutationCardModel`); `render(width)` performs all density/width selection. Cycling density or width never re-invokes the result hook, and `setText` on a result block drops back to plain line mode.
- Row eligibility is layered on priority: exceptions and file identity at every density, authored changes and deletion rows next, managed metadata (legacy receipts only; current edit/write emit none) after them, and unchanged context only at normal/extended (`MutationRow.rank`). Selection is a stable priority prefix that owns group-heading dependency costs independently of heading sort position — every heading of a selected body's group is pulled in and charged, visible evidence nests across densities, headings are never orphaned, a later cheap row is never backfilled past unselected higher-priority rows, and the visible physical sum never exceeds the budget. The root matrix test proves these properties on the sh-18 and sh-22 shapes.
- Footer tokens greedily fit at the real width. An indivisible compact physical-state summary leads with the unconfirmed-file count and `rows unconfirmed` when present; the whole outcome and other file/change count units remain retained tokens, followed by hash identity, omission/continuation and optional metrics/path. A long optional token may be skipped so a later useful short token still fits. Width growth restores retained outcome information; extraction never discards it using a fixed width. In ultra, critical counts and `rows unconfirmed` lead ahead of hash/path. Counts come from the whole outcome, not the visible slice; missing comparisons contribute no ±counts, whole ±line totals are withheld while any final state is unknown, byte-only changes are labelled explicitly, noop says `unchanged`, and byte-identical landings retain their declared `created`/`overwritten` outcome.
- Persisted details that claim `schemaVersion1` but fail the renderer's structural boundary (`tui-render.ts::isMutationDetails`, covering the consumed files/changes/delta/spans fields) render the conservative outcome-text view labelled `unknown data` at every density and width — no counts are ever mixed from malformed fields; receipts that do not claim schemaVersion1 keep the `legacy` marker. Error-without-DTO previews (`tui-render.ts::previewBody`) retain every available row until `render(width)` and announce truncation only through the footer indicator — never a baked body notice.
- The canonical pure source is `shared/jeito-card-layout.ts` (`JEITO_DENSITY_BUDGETS`, `selectCardRows`, `selectFooterTokens`, `nextDensityReveals`, `splitPhysicalLines`, `physicalLineCount`, `footerOmissionTiers`, `fitOmissionFooter`), zero imports. Common omission helpers return uncolored head/suffix; each surface owns theme/chrome and mandatory-token preallocation. Four byte-identical extension shipping copies live at codeweave-pi `src/core/jeito-card-layout.ts`, websift `src/ui/jeito-card-layout.ts`, Shell `jeito-card-layout.ts` and tooltap `extensions/jeito-card-layout.ts`: five physical files including the canonical source. Edit only the canonical source, then copy byte-for-byte. `tests/jeito-density-matrix.test.mjs` asserts identity, standalone load, local renderer imports and budget agreement, plus all four package paths via `npm pack --dry-run`. Package/source proof does not establish installed or host-loaded adoption.

### Color contract (so condensed/ultra never look bland)

- **Frame chrome** (`╭──`, `│`, `╰──`):
  - codeweave-pi / tooltap / web: tool-colored (`toolBorder`/`toolColor`) so each tool keeps its identity (read=blue, bash=yellow etc.) — status is shown by the glyph + footer label.
  - Shell `bash`/`jobs`: **must be status-colored** via `statusBorder` on **all three parts** (top `╭──`, side `│`, bottom `╰──`): `success` → green, `error` → red, `warning` → yellow. Leaving the top in tool yellow while the sides are red was the live bug in your screenshot.
- **Ultra single line** must carry **hierarchy**: status-colored glyph (`fg(statusColor)`), bold tool (`bold`), `·` and metric in `muted`, target/detail in `accent`, diagnostic in `muted`. With the numeric test theme this means ≥2 SGR escapes on the line; the matrix asserts it. A plain white line is a regression.
- **Condensed/normal/extended body** must keep the same hierarchy: tool title via `toolTitle` (bold + toolTitle color + accent detail), body rows via `highlightReadCodeBlock`/`tintOutputLine` where applicable, and the `│` rail (tool-colored for codeweave-pi/websift/tooltap, status-colored for bash/jobs). If `condensed` looks “bland” (all white), the `toolTitle`/`accent`/`muted` wrappers were dropped.
### Hard rules (each one was a live crash)

1. `render()` **always returns `string[]`**, never `undefined`, never empty for a done
   card. Guard every delegated call: `(block as any)?.render?.(w) ?? []`.
2. Use THIS file's strip/clamp helpers (`stripUiAnsi` vs `stripAnsi` differ per surface —
   wrong-name crashes are `ReferenceError`s mid-frame).
3. When refactoring a renderer, diff its locals against the original before landing —
   dropped `const status` / `const executed` locals were two separate incidents.
4. Define helpers before the classes that close over them, and keep exactly one
   definition of `framed()`/`frame()` per surface (a duplicate silently re-binds nothing).
5. Every registered jeito tool sets `renderShell: "self"` + `renderCall` +
   `renderResult`. No exceptions.

## Host-owned leading spacing

jeito uses Pi's supported `renderShell: "self"`, `renderCall`, and `renderResult` interface. Registration does not rewrite installed Pi, create host backups, or require an environment flag to prevent those writes. The former automatic leading-spacer patch was removed because dependency mutation during startup is incompatible with portable, predictable installation.

The inspected Pi renderer prepends one blank line to nonempty self-rendered content; its public tool definition offers no leading-spacer control. That separator belongs to the host. jeito's own frame adds no padding, and the existing rich evidence, density levels and shortcuts remain unchanged. Already-patched host installations are not automatically restored; host restoration is a separate explicitly authorized operation.

The density-matrix registration test uses a disposable imitation host and verifies unchanged bytes and no backup files without a disabling environment flag. The remaining matrix verifies the existing card output. This proves source registration safety and renderer contracts, not the appearance of every Pi release.

## Verification — visual review first, semantic gate second

`tests/jeito-ui-catalog.mjs` is the realistic fixture inventory for every registered
jeito renderer. It covers pending, success, failure, and overflow where applicable at
56, 88, and 120 columns. Add a tool there in the same change that registers its renderer:
append the name to `EXPECTED_TOOLS` and give it one `TOOL_CASES` entry whose success
fixture uses the renderer's native structured details (typed rows under
`details.native`/the tool's own details shape), not prose shaped like the output. A
text-only fixture renders an empty condensed/normal body with a misleading footer — the
grep success fixture did exactly that until it was replaced with native match and
source-row data. Give the overflow fixture tool-specific body rows (`overflowResult`)
and, when overflowing requires a path or payload argument, tool-specific arguments
(`argsForScenario`).

```bash
npm run test:ui        # semantic gate (matrix); root `verify` runs it first
npm run ui:gallery     # interactive review
npm run ui:gallery -- --tool job-done --scenario failure --all --width 88
```

Arrow keys move through tools/scenarios; `u` cycles density, `w` cycles width, and `a`
compares all four modes. The gallery flags line-budget, width, ultra-frame, missing-
frame, and omission-rail violations inline — an omission row that loses the card's rail
color, or whose message is not muted, is a warning. Review hierarchy, useful-first
evidence, honest truncation, and failure actionability; it is deliberately not a
snapshot approval tool.

`tests/jeito-density-matrix.test.mjs` is the fast semantic gate, run as
`npm run test:ui`. It derives expected coverage from actual `registerTool` calls and
asserts that set equals the catalog's `EXPECTED_TOOLS` in both directions, so a
registered renderer without a catalog case fails the inventory test. Role assertions
run against the numeric per-role test theme (`ROLE_CODES`/`ROLE_THEME`); review new
cases with that theme, not a cosmetic one. It renders every available scenario at
narrow and normal widths and checks:

- one frameless ultra line versus complete framed cards at wider densities;
- exact 1/8/30/120 budgets and ANSI-safe width;
- status, tool, accent-target, and muted-metric color roles;
- zero-line result stubs after call/result joining;
- progressively revealed overflow evidence, honest hidden notes, and omission rails that retain the surrounding card color while their text stays muted;
- completed-job failure actionability and the host spacer cycle `false,true,true,true`.
- cached frame reuse and invalidation through streamed results, child text, call/theme
  refreshes, width changes, all four densities, and no-state fallbacks.

For rendering cost and remaining host work, use [the performance guide](ui-rendering.md#rendering-cost-and-future-work).

The gate protects user-facing meaning without freezing exact prose. codeweave-pi's focused
`tests/v3-core.test.mjs` still owns typed evidence projections; shell, web, and tooltap keep
their package tests. None alone substitutes for running the visual gallery.
