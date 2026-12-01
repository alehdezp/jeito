// Canonical jeito card layout core — selection, budget and footer prioritization.
//
// This file is the sole maintenance owner. Each package ships a byte-identical
// shipping copy inside its own included paths and imports only its local copy:
//   extensions/codeweave-pi/src/core/jeito-card-layout.ts   (codeweave-pi)
//   extensions/tooltap/extensions/jeito-card-layout.ts      (tooltap, P3)
//   extensions/websift/src/ui/jeito-card-layout.ts          (websift, P3)
//   extensions/shell/jeito-card-layout.ts                   (Shell, P3)
// A root contract test rejects drift between this source and every copy.
//
// Zero imports by design: every surface injects its own width measurement and
// clamping. Theme, frame rails, ANSI and icons stay local to each surface.
// No config, cache, store, generator or runtime dependency lives here.

/** Fleet-wide total card line budgets, including header and footer lines.
 * Standalone blocks have no header line; unified call+result cards count theirs. */
export type JeitoDensity = "ultra" | "condensed" | "normal" | "extended";
export const JEITO_DENSITY_BUDGETS: Readonly<Record<JeitoDensity, number>> = {
  ultra: 1,
  condensed: 8,
  normal: 30,
  extended: 120,
};

export interface JeitoCardRow {
  /** Stable identity; equal ids across re-extractions mean the same evidence. */
  id: string;
  /** Chronological display key. Selection order and display order are separate. */
  order: number;
  /** Selection tier: lower priority claims budget first. */
  priority: number;
  /** Logical text; may embed newlines and control characters. */
  text: string;
  /** Dependency group (typically a file identity). */
  group?: string;
  /** Marks the group identity row: emitted only with >=1 selected body row. */
  heading?: boolean;
}

export interface JeitoRowSelection {
  /** Selected rows in display (chronological) order. */
  visible: JeitoCardRow[];
  visibleIds: string[];
  hiddenCount: number;
  /** Physical terminal lines occupied by the selection. */
  selectedLines: number;
  hiddenLines: number;
}

/** Split logical text into physical terminal lines. One logical row is never
 * assumed to be one physical line: CR, CRLF and LF each end a line. Remaining
 * control characters are left for the surface's per-line clamp to escape. */
export function splitPhysicalLines(text: string): string[] {
  if (text === "") return [""];
  return text.split(/\r\n|\n|\r/);
}

export function physicalLineCount(text: string): number {
  return splitPhysicalLines(text).length;
}

/** Longest priority-prefix of BODY rows that fits `lineBudget` physical
 * lines, with group-heading dependency owned independently of heading sort
 * position: selecting any grouped body pulls in EVERY heading row of its
 * group (duplicates included) and charges all of their lines, so a visible
 * grouped body always carries its identity and the returned selection never
 * exceeds the budget. Headings are emitted only while their group has a
 * visible body (never orphaned); a heading-only group never renders. The
 * visible set nests monotonically with the budget — a property of this
 * charged prefix cut, NOT of priority ordering alone: a greedy "skip what
 * does not fit, keep cheaper later rows" scan is not monotone and must not
 * replace this rule. Selection follows priority; display stays chronological. */
export function selectCardRows(rows: readonly JeitoCardRow[], lineBudget: number): JeitoRowSelection {
  const budget = Math.max(0, Math.floor(lineBudget));
  const sorted = rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => left.row.priority - right.row.priority || left.row.order - right.row.order || left.index - right.index)
    .map(entry => entry.row);
  const headingRows = new Map<string, JeitoCardRow[]>();
  sorted.forEach(row => {
    if (row.heading && row.group !== undefined) {
      const existing = headingRows.get(row.group);
      if (existing) existing.push(row);
      else headingRows.set(row.group, [row]);
    }
  });
  const bodies: JeitoCardRow[] = [];
  const headings: JeitoCardRow[] = [];
  const activeGroups = new Set<string>();
  let usedLines = 0;
  for (const row of sorted) {
    if (row.heading) continue;
    const dependencies = row.group !== undefined && !activeGroups.has(row.group)
      ? headingRows.get(row.group) ?? [] : [];
    const cost = physicalLineCount(row.text)
      + dependencies.reduce((sum, heading) => sum + physicalLineCount(heading.text), 0);
    // Every body costs at least one line; a later prefix can never fit after
    // this one fails. The positive comparison also fails closed on NaN.
    if (!(usedLines + cost <= budget)) break;
    usedLines += cost;
    bodies.push(row);
    headings.push(...dependencies);
    if (row.group !== undefined) activeGroups.add(row.group);
  }
  // Keep body-before-heading tie order from the original selector.
  const visible = [...bodies, ...headings];
  visible.sort((left, right) => left.order - right.order);
  const visibleIds = new Set<string>();
  let selectedLines = 0;
  for (const row of visible) {
    visibleIds.add(row.id);
    selectedLines += physicalLineCount(row.text);
  }
  let hiddenCount = 0;
  let hiddenLines = 0;
  for (const row of rows) {
    if (visibleIds.has(row.id)) continue;
    hiddenCount++;
    hiddenLines += physicalLineCount(row.text);
  }
  return { visible, visibleIds: visible.map(row => row.id), hiddenCount, selectedLines, hiddenLines };
}

/** True iff the NEXT budget's own selection actually reveals retained
 * evidence (a visible id that the current selection hides). Never infer this
 * from "hidden > 0" or from density alone: a retained row may exceed every
 * budget, and at extended Ctrl+U wraps back to ultra rather than revealing. */
export function nextDensityReveals(
  rows: readonly JeitoCardRow[],
  current: JeitoRowSelection,
  nextLineBudget: number,
): boolean {
  const next = selectCardRows(rows, nextLineBudget);
  const currentIds = new Set(current.visibleIds);
  return next.visibleIds.some(id => !currentIds.has(id));
}

export interface JeitoFooterToken {
  id: string;
  /** Lower priority is kept first when the footer width budget binds. */
  priority: number;
  text: string;
}

/** Greedy optional-token fit in priority order, skipping oversized tokens so
 * a long path cannot suppress shorter useful metadata. Callers must reserve
 * indispensable state first; this helper does not know token semantics. */
export function selectFooterTokens(
  tokens: readonly JeitoFooterToken[],
  availableWidth: number,
  measure: (text: string) => number,
  separator = " • ",
): { visible: JeitoFooterToken[]; hidden: JeitoFooterToken[] } {
  const ordered = tokens
    .map((token, index) => ({ token, index }))
    .sort((left, right) => left.token.priority - right.token.priority || left.index - right.index)
    .map(entry => entry.token);
  const visible: JeitoFooterToken[] = [];
  let used = 0;
  const hidden: JeitoFooterToken[] = [];
  for (const token of ordered) {
    const cost = measure(token.text) + (visible.length ? measure(separator) : 0);
    if (used + cost <= Math.max(0, Math.floor(availableWidth))) {
      visible.push(token);
      used += cost;
    } else {
      hidden.push(token);
    }
  }
  // Restore chronological/emission order for the visible run.
  const order = new Map(tokens.map((token, index) => [token, index] as const));
  visible.sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
  return { visible, hidden };
}

/** Shared footer-only omission wording. `reveals` comes from the next
 * density's actual selection, never from hiddenCount alone. */
export function footerOmissionTiers(density: JeitoDensity, total: number, reveals: boolean): string[] {
  const extended = density === "extended";
  const expandable = reveals && !extended;
  return [
    extended ? ` — … UI ${total}-line limit`
      : ` — … UI truncated to ${total} lines${expandable ? " · Ctrl+U to show" : ""}`,
    ...(expandable ? [` — … UI ${total}-line cap · Ctrl+U`, ` — … ${total}-line cap · Ctrl+U`] : []),
    ` — … UI ${total}-line ${extended ? "limit" : "cap"}`,
    ` — … ${total}-line ${extended ? "limit" : "cap"}`,
    " — …",
  ];
}

/** Fit an uncolored omission suffix beside a label: reserve the richest
 * notice that leaves a readable label head, then clip its optional tail.
 * Callers own rails, status/color and any mandatory-token preallocation. */
export function fitOmissionFooter(
  label: string, tiers: readonly string[], room: number,
  measure: (text: string) => number, clamp: (text: string, width: number) => string,
): { head: string; suffix: string } {
  for (const suffix of tiers) {
    const available = room - measure(suffix);
    if (available < 8) continue;
    const head = clamp(label, available);
    if (measure(head + suffix) <= room) return { head, suffix };
  }
  return { head: clamp(label, room), suffix: "" };
}
