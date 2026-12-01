import {
  JEITO_DENSITY_BUDGETS,
  fitOmissionFooter,
  footerOmissionTiers,
  nextDensityReveals,
  selectCardRows,
  splitPhysicalLines,
  type JeitoCardRow,
  type JeitoDensity,
  type JeitoRowSelection,
} from "./jeito-card-layout.ts";

const CONTROL_NAME = "tools";
const UI_MAX_LINES = JEITO_DENSITY_BUDGETS.normal;
const UI_EXTENDED_LINES = JEITO_DENSITY_BUDGETS.extended;

const JEITO_DENSITY_KEY = Symbol.for("pi.agent.jeitoDensity.v1");
const JEITO_DENSITY_STATE: { level: number } = (() => {
  const g = globalThis as unknown as Record<PropertyKey, { level: number } | undefined>;
  return (g[JEITO_DENSITY_KEY] ??= { level: 1 });
})();

export function currentDensity(): JeitoDensity {
  return (["ultra", "condensed", "normal", "extended"] as const)[JEITO_DENSITY_STATE.level] ?? "condensed";
}

export function cycleDensity(): JeitoDensity {
  JEITO_DENSITY_STATE.level = (JEITO_DENSITY_STATE.level + 1) % 4;
  return currentDensity();
}

export function resetDisplayDensityForTests(): void {
  JEITO_DENSITY_STATE.level = 0;
}

const UI_RST = "\x1b[0m";
const UI_ANSI_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;
const UI_ANSI_AT_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/y;
const UI_TAB_STOP = 8;
const UI_TOOL_COLOR = "\x1b[38;2;180;190;254m";
const UI_THEME_COLORS: Record<string, string> = {
  toolTitle: "\x1b[38;2;205;214;244m",
  accent: "\x1b[38;2;137;220;235m",
  success: "\x1b[38;2;166;227;161m",
  warning: "\x1b[38;2;249;226;175m",
  error: "\x1b[38;2;243;139;168m",
  muted: "\x1b[38;2;166;173;200m",
};
const UI_BOLD = "\x1b[1m";

export type ThemeLike = { fg?: (style: string, text: string) => string; bold?: (text: string) => string };

export interface RenderCardComponent {
  render(width?: number): string[];
  invalidate(): void;
  wantsLeadingSpacer?(): boolean;
  setText?(text: string): void;
  revision?: number;
  block?: StowDensityBlock;
}

// Kept package-local for standalone installation; the fleet lifecycle tests cover this contract.
export abstract class CachedBlock {
  private frame: { width: number | undefined; density: string; childRevision: number; lines: string[] } | undefined;
  revision = 0;
  protected childRevision(): number { return 0; }
  invalidate(): void { this.frame = undefined; this.revision++; }
  render(width?: number): string[] {
    const density = currentDensity();
    const childRevision = this.childRevision();
    if (
      this.frame &&
      this.frame.width === width &&
      this.frame.density === density &&
      this.frame.childRevision === childRevision
    ) {
      return this.frame.lines;
    }
    const lines = this.renderLines(width);
    this.frame = { width, density, childRevision, lines };
    return lines;
  }
  protected abstract renderLines(width?: number): string[];
}

export class TextBlock extends CachedBlock {
  text: string;
  constructor(text = "") { super(); this.text = text; }
  setText(text: string): void { if (text !== this.text) { this.text = text; this.invalidate(); } }
  wantsLeadingSpacer(): boolean { return currentDensity() !== "ultra"; }
  protected renderLines(width?: number): string[] {
    return capUi(this.text.split("\n").map(line => clampUi(line, width)), width);
  }
}

export function normalizeUiWidth(width: unknown, fallback = 100): number {
  return typeof width === "number" && Number.isFinite(width) && width > 0 ? Math.floor(width) : fallback;
}

export function stripUiAnsi(text: string): string {
  return String(text ?? "").replace(UI_ANSI_RE, "");
}

function uiCharWidth(code: number): number {
  if (code === 0 || code < 32 || (code >= 0x7f && code < 0xa0)) return 0;
  if (code === 0x200d || code === 0xfe0e || code === 0xfe0f) return 0;
  if (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  ) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff)
  ) return 2;
  return 1;
}

function normalizeUiControls(text: unknown): string {
  let out = "";
  let column = 0;
  const input = String(text ?? "");
  for (let index = 0; index < input.length;) {
    UI_ANSI_AT_RE.lastIndex = index;
    const ansi = UI_ANSI_AT_RE.exec(input);
    if (ansi) { out += ansi[0]; index = UI_ANSI_AT_RE.lastIndex; continue; }
    const code = input.codePointAt(index) ?? 0;
    const char = String.fromCodePoint(code);
    index += char.length;
    if (char === "\t") {
      const spaces = UI_TAB_STOP - (column % UI_TAB_STOP || 0);
      out += " ".repeat(spaces);
      column += spaces;
      continue;
    }
    if (code < 32 || (code >= 0x7f && code < 0xa0)) {
      out += " ";
      column += 1;
      continue;
    }
    out += char;
    column += uiCharWidth(code);
  }
  return out;
}

export function uiWidth(text: unknown): number {
  let width = 0;
  for (const ch of stripUiAnsi(normalizeUiControls(text))) width += uiCharWidth(ch.codePointAt(0) ?? 0);
  return width;
}

export function truncateUiAnsi(text: unknown, width: number): string {
  if (width <= 1) return "…";
  let out = "";
  let used = 0;
  let sawAnsi = false;
  const input = normalizeUiControls(text);
  for (let index = 0; index < input.length;) {
    UI_ANSI_AT_RE.lastIndex = index;
    const ansi = UI_ANSI_AT_RE.exec(input);
    if (ansi) { out += ansi[0]; sawAnsi = true; index = UI_ANSI_AT_RE.lastIndex; continue; }
    const code = input.codePointAt(index) ?? 0;
    const char = String.fromCodePoint(code);
    const next = uiCharWidth(code);
    if (used + next + 1 > width) break;
    out += char;
    used += next;
    index += char.length;
  }
  return `${out}${sawAnsi ? UI_RST : ""}…`;
}

export function clampUi(text: unknown, width?: number): string {
  const w = normalizeUiWidth(width);
  const safe = normalizeUiControls(text);
  return uiWidth(safe) <= w ? safe : truncateUiAnsi(safe, w);
}

function capUi(lines: string[], width?: number, maxLines = UI_MAX_LINES, theme?: ThemeLike): string[] {
  if (lines.length <= maxLines) return lines;
  const bottom = lines[lines.length - 1] || "";
  const hasBottom = stripUiAnsi(bottom).startsWith("╰");
  const head = hasBottom ? lines.slice(0, -1) : lines;
  const rows: JeitoCardRow[] = head.map((text, index) => ({ id: `c${index}`, order: index, priority: 0, text }));
  const selection = selectCardRows(rows, Math.max(0, maxLines - 1));
  const visible = selection.visible.map(row => row.text);
  // Density-blind safety cap: no Ctrl+U — this path has no next-density reveal.
  const indicator = `… UI ${maxLines}-line cap`;
  if (hasBottom) {
    const room = Math.max(1, normalizeUiWidth(width) - 6);
    const available = room - uiWidth(indicator);
    const clipped = available >= 8 ? clampUi(bottom, available) : clampUi(bottom, room);
    return [
      ...visible,
      uiWidth(clipped) + uiWidth(indicator) <= room ? `${clipped}${themeFg(theme, "muted", indicator)}` : clipped,
    ];
  }
  const room = Math.max(1, normalizeUiWidth(width) - 5);
  return [...visible, `${toolColor("│")} ${themeFg(theme, "muted", indicator)}`].map(line => clampUi(line, room));
}

function footerOmission(
  base: string,
  selection: JeitoRowSelection,
  rows: readonly JeitoCardRow[],
  density: JeitoDensity,
  total: number,
  header: number,
  theme: ThemeLike | undefined,
  width: number,
): string {
  if (selection.hiddenCount === 0) return base;
  const extended = density === "extended";
  const nextTotal = density === "condensed" ? UI_MAX_LINES : UI_EXTENDED_LINES;
  const reveals = !extended && nextDensityReveals(rows, selection, nextTotal - header - 1);
  const tiers = footerOmissionTiers(density, total, reveals);
  const { head, suffix } = fitOmissionFooter(base, tiers, Math.max(1, normalizeUiWidth(width) - 6), uiWidth, clampUi);
  return head + themeFg(theme, "muted", suffix);
}

function toolColor(text: string): string {
  return `${UI_TOOL_COLOR}${text}${UI_RST}`;
}

export function themeFg(theme: ThemeLike | undefined, style: string, text: string): string {
  if (theme?.fg) return theme.fg(style, text);
  const color = UI_THEME_COLORS[style];
  return color ? `${color}${text}${UI_RST}` : text;
}

export function themeBold(theme: ThemeLike | undefined, text: string): string {
  return theme?.bold ? theme.bold(text) : `${UI_BOLD}${text}${UI_RST}`;
}

function ultraHierarchyLine(head: string, target: string, metric: string, theme: ThemeLike | undefined, width: number): string {
  const available = Math.max(0, width - uiWidth(head));
  let targetBudget = target ? Math.max(0, available - 1) : 0;
  if (target && metric) {
    const metricReserve = Math.min(24, Math.max(8, Math.floor(available * 0.38)));
    targetBudget = Math.max(0, available - metricReserve - 4);
  }
  const targetText = targetBudget > 0 ? (uiWidth(target) <= targetBudget ? normalizeUiControls(target) : truncateUiAnsi(target, targetBudget)) : "";
  const targetPart = targetText ? ` ${themeFg(theme, "accent", targetText)}` : "";
  const metricBudget = metric ? Math.max(0, width - uiWidth(head) - uiWidth(targetPart) - 3) : 0;
  const metricText = metricBudget > 0 ? (uiWidth(metric) <= metricBudget ? normalizeUiControls(metric) : truncateUiAnsi(metric, metricBudget)) : "";
  const metricPart = metricText ? `${themeFg(theme, "muted", " · ")}${themeFg(theme, "muted", metricText)}` : "";
  return clampUi(`${head}${targetPart}${metricPart}`, width);
}

function widthOf(options: Record<string, unknown> | undefined, context: Record<string, unknown> | undefined): number {
  return normalizeUiWidth(context?.width ?? options?.width, 100);
}

function textOf(result: { content?: Array<{ type?: string; text?: string }> } | undefined): string {
  return result?.content?.filter(x => x?.type === "text").map(x => x.text || "").join("\n") || "";
}

function frameTop(title: string, width = 100): string {
  const t = clampUi(title, Math.max(1, width - 6));
  return `${toolColor("╭──")} ${t} ${toolColor("─".repeat(Math.max(1, width - uiWidth(t) - 5)))}`;
}

function frameBottom(label: string, width = 100): string {
  const t = clampUi(label, Math.max(1, width - 6));
  return `${toolColor("╰──")} ${t} ${toolColor("─".repeat(Math.max(1, width - uiWidth(t) - 5)))}`;
}

export class StowDensityBlock extends CachedBlock {
  body: string[];
  label: string;
  width: number;
  theme: ThemeLike | undefined;
  embedded = false;

  constructor(body: string[], label: string, width: number, theme?: ThemeLike) {
    super();
    this.body = body;
    this.label = label;
    this.width = width;
    this.theme = theme;
  }

  setText(text: string): void {
    this.body = text.split("\n");
    this.invalidate();
  }

  wantsLeadingSpacer(): boolean {
    return currentDensity() !== "ultra";
  }

  protected renderLines(width?: number): string[] {
    const w = normalizeUiWidth(width ?? this.width, 100);
    const density = currentDensity();
    if (density === "ultra") return [frameBottom(this.label, w)];
    const total = JEITO_DENSITY_BUDGETS[density];
    // A card mounted under an existing call header shares that header's density
    // budget; a standalone card has no header inside the budget.
    const header = this.embedded ? 1 : 0;
    const rows: JeitoCardRow[] = this.body
      .flatMap(line => splitPhysicalLines(line))
      .map((text, index) => ({ id: `row${index}`, order: index, priority: 0, text }));
    const selection = selectCardRows(rows, Math.max(0, total - header - 1));
    const rail = toolColor("│");
    const bodyLines = selection.visible.map(row => `${rail} ${clampUi(row.text, Math.max(1, w - 2))}`);
    const label = footerOmission(this.label, selection, rows, density, total, header, this.theme, w);
    return [...bodyLines, frameBottom(label, w)].map(line => clampUi(line, w));
  }
}

let activeStowCard: StowUnifiedBlock | undefined;

function bindStowResultCard(ctx: { state?: Record<string, unknown> } | undefined): void {
  const card = ctx?.state?.card;
  activeStowCard = card instanceof StowUnifiedBlock ? card : undefined;
}

function ensureStowCard(
  ctx: { state?: Record<string, unknown> } | undefined,
  width: number,
  title: string,
  theme?: ThemeLike,
): StowUnifiedBlock | undefined {
  const state = ctx?.state;
  if (!state || typeof state !== "object") return undefined;
  if (!state.card || !(state.card instanceof StowUnifiedBlock)) {
    state.card = new StowUnifiedBlock(width, title, theme);
  } else {
    state.card.refreshCall(title, width, theme);
  }
  return state.card as StowUnifiedBlock;
}

export class StowUnifiedBlock extends CachedBlock {
  width: number;
  title: string;
  theme: ThemeLike | undefined;
  block: StowDensityBlock | undefined;

  constructor(width: number, title: string, theme?: ThemeLike) {
    super();
    this.width = width;
    this.title = title;
    this.theme = theme;
  }

  refreshCall(title: string, width: number, theme?: ThemeLike): void {
    this.invalidate();
    this.title = title;
    this.width = width;
    this.theme = theme ?? this.theme;
  }

  wantsLeadingSpacer(): boolean {
    return currentDensity() !== "ultra";
  }

  receiveBlock(block: StowDensityBlock): void {
    this.block = block;
    this.invalidate();
  }

  setText(): void {}

  protected childRevision(): number {
    return this.block?.revision ?? 0;
  }

  invalidate(): void {
    super.invalidate();
    this.block?.invalidate();
  }

  protected renderLines(width?: number): string[] {
    const w = normalizeUiWidth(width ?? this.width, 100);
    const density = currentDensity();
    const block = this.block;
    const plainTitle = stripUiAnsi(this.title).replace(/\s+/g, " ").trim();
    const start = plainTitle.indexOf(CONTROL_NAME);
    const detail = start < 0 ? "" : plainTitle.slice(start + CONTROL_NAME.length).trim();
    const ultraTool = themeFg(this.theme, "toolTitle", themeBold(this.theme, CONTROL_NAME));
    if (!block) {
      if (density === "ultra") {
        return [ultraHierarchyLine(`${themeFg(this.theme, "warning", "…")} ${ultraTool}`, detail, "", this.theme, w)];
      }
      const max = JEITO_DENSITY_BUDGETS[density];
      return capUi(
        [frameTop(this.title, w), frameBottom(`${themeFg(this.theme, "warning", "…")} pending ${CONTROL_NAME}`, w)].map(
          line => clampUi(line, w),
        ),
        w,
        max,
        this.theme,
      );
    }
    if (density === "ultra") {
      const plain = stripUiAnsi(block.label);
      const glyph = plain.match(/^[✓✗…◐⚠]/)?.[0] || "✓";
      const style = glyph === "✗" ? "error" : glyph === "✓" ? "success" : "warning";
      let plainLabel = plain.replace(/^[✓✗…◐⚠]\s*/, "").trim();
      if (plainLabel === CONTROL_NAME) plainLabel = "";
      else if (plainLabel.startsWith(`${CONTROL_NAME} `)) plainLabel = plainLabel.slice(CONTROL_NAME.length + 1).trim();
      plainLabel = plainLabel.replace(/^[\s·•—-]+/u, "");
      const target = detail && !plainLabel.includes(detail) ? detail : "";
      const head = `${themeFg(this.theme, style, glyph)} ${ultraTool}`;
      return [ultraHierarchyLine(head, target, plainLabel, this.theme, w)];
    }
    const top = frameTop(this.title, w);
    const body: string[] = block.render(w);
    const max = JEITO_DENSITY_BUDGETS[density];
    return capUi(
      [top, ...(Array.isArray(body) ? body : [])].join("\n").split("\n").map(line => clampUi(line, w)),
      w,
      max,
      this.theme,
    );
  }
}

function frame(body: string[], label: string, width = 100, theme?: ThemeLike): RenderCardComponent {
  const prev = activeStowCard;
  activeStowCard = undefined;
  const block = new StowDensityBlock(body, label, width, theme);
  if (prev) {
    block.embedded = true;
    prev.receiveBlock(block);
    return {
      render: () => [],
      invalidate() {},
      wantsLeadingSpacer() { return prev.wantsLeadingSpacer(); },
    };
  }
  return block;
}

function statusIcon(style: "success" | "warning" | "error", theme?: ThemeLike): string {
  const icon = style === "success" ? "✓" : style === "warning" ? "⚠" : "✗";
  return themeFg(theme, style, icon);
}

function truncateSelector(selector: string): string {
  return selector.length > 60 ? `${selector.slice(0, 57)}…` : selector;
}

export function renderToolsCall(
  args: { request?: unknown; requests?: unknown; arguments?: unknown } | undefined,
  theme?: ThemeLike,
  context: Record<string, unknown> = {},
): RenderCardComponent {
  const request = typeof args?.request === "string"
    ? args.request.trim()
    : Array.isArray(args?.requests)
      ? args.requests.filter((item): item is string => typeof item === "string").map(item => item.trim()).filter(Boolean).join(", ")
      : "";
  const executing = args !== undefined && typeof args === "object" && args.arguments !== undefined;
  const detail = !request ? "request" : executing ? `execute ${truncateSelector(request)}` : `enable ${truncateSelector(request)}`;
  const title = `${themeFg(theme, "toolTitle", themeBold(theme, CONTROL_NAME))} ${themeFg(theme, "accent", detail)}`;
  const w = widthOf(undefined, context);
  const card = ensureStowCard(context as { state?: Record<string, unknown> }, w, title, theme);
  if (card) return card;
  return new TextBlock(frameTop(title, w));
}

export function renderToolsResult(
  result: { content?: Array<{ type?: string; text?: string }>; details?: Record<string, unknown>; isError?: boolean } | undefined,
  options: Record<string, unknown> | undefined,
  theme?: ThemeLike,
  context: Record<string, unknown> = {},
): RenderCardComponent {
  bindStowResultCard(context as { state?: Record<string, unknown> });
  const details = result?.details ?? {};
  const executed = typeof details.executedTool === "string" ? details.executedTool : "";
  const enabled = Array.isArray(details.enabled) ? details.enabled : [];
  const failed = Array.isArray(details.activationFailed) ? details.activationFailed : [];
  const already = Array.isArray(details.alreadyActive) ? details.alreadyActive : [];
  const blocked = Array.isArray(details.blocked) ? details.blocked : [];
  const unknown = Array.isArray(details.unknown) ? details.unknown : [];
  const isError = context.isError === true || result?.isError === true;
  const body = textOf(result).split("\n").filter(Boolean);
  if (!body.length) body.push(isError ? "Execution failed." : executed ? "Execution completed." : "Nothing changed.");
  if (executed) {
    return frame(body, `${statusIcon(isError ? "error" : "success", theme)} ${CONTROL_NAME} → ${executed}`, widthOf(options, context), theme);
  }
  const style = isError || failed.length ? "error" : blocked.length || unknown.length || details.persistenceWarning ? "warning" : "success";
  const label = `${statusIcon(style, theme)} ${CONTROL_NAME}${enabled.length ? ` +${enabled.length}` : ""}${failed.length ? ` • ${failed.length} failed` : ""}${already.length ? ` • ${already.length} active` : ""}${blocked.length || unknown.length ? " • warnings" : ""}`;
  return frame(body, label, widthOf(options, context), theme);
}
