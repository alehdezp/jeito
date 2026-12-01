import { join } from "node:path";
import {
  ACCESS,
  groupsFor,
  isAccess,
  loadPolicy,
  matchesPattern,
  saveToolAccessUpdates,
  toolPolicy,
  type Access,
  type GroupPolicy,
  type PolicyLayer,
  type PolicyState,
  type SavePolicyResult,
  type ToolAccessUpdate,
} from "./policy.ts";
import { themeBold, themeFg, truncateUiAnsi, uiWidth, type ThemeLike } from "./render.ts";

export interface ManagedToolInput {
  name: string;
  description?: string;
  source?: string;
  scope?: string;
  installed?: boolean;
  groups?: readonly string[];
  baselineActive?: boolean;
  lateEnabled?: boolean;
}

export type ScopeOverrideStatus = "inherited" | "overridden" | "pending-set" | "pending-remove";
export type AccessEffectTiming = "immediate" | "next-session";

export interface ToolsManagerRow {
  name: string;
  description: string;
  source: string;
  scope: string;
  installed: boolean;
  groups: string[];
  baselineActive: boolean;
  lateEnabled: boolean;
  effectiveAccess: Access;
  inheritedAccess: Access;
  globalAccess: Access;
  projectAccess?: Access;
  hasExplicitGlobal: boolean;
  hasExplicitProject: boolean;
  overrideStatus: ScopeOverrideStatus;
  pendingValue?: Access | null;
  effectTiming: AccessEffectTiming;
  effectLabel: string;
}

export interface ToolsManagerSnapshot {
  policyState: PolicyState;
  tools: readonly ManagedToolInput[];
  agentDir: string;
  cwd: string;
  trusted: boolean;
  routeStrategy?: "native" | "gateway";
}

export interface BulkApplyResult {
  access: Access;
  applied: string[];
  skippedAbsent: string[];
}

export interface ManagerSaveOutcome {
  ok: boolean;
  results: SavePolicyResult[];
  error?: string;
}

export interface ManagerDependencies extends ToolsManagerSnapshot {
  onPolicySaved?: (nextState: PolicyState, results: SavePolicyResult[]) => void | Promise<void>;
}

const NEXT_ACCESS: Record<Access, Access> = {
  always: "on-demand",
  "on-demand": "only-name",
  "only-name": "disabled",
  disabled: "always",
};

export function accessEffectTiming(access: Access): AccessEffectTiming {
  return access === "always" ? "next-session" : "immediate";
}

export function accessEffectLabel(access: Access): string {
  return access === "always" ? "next session (baseline)" : "immediate on save";
}

interface ParsedFilter {
  extTerms: string[];
  accessTerms: string[];
  showTerms: string[];
  groupTerms: string[];
  textTerms: string[];
}

function parseSearchFilter(query: string): ParsedFilter {
  const filter: ParsedFilter = {
    extTerms: [],
    accessTerms: [],
    showTerms: [],
    groupTerms: [],
    textTerms: [],
  };
  for (const rawToken of query.trim().split(/\s+/).filter(Boolean)) {
    const token = rawToken.toLowerCase();
    if (token.startsWith("ext:") || token.startsWith("source:")) {
      const val = token.slice(token.indexOf(":") + 1);
      if (val) filter.extTerms.push(val);
    } else if (token.startsWith("access:")) {
      const val = token.slice(7);
      if (val) filter.accessTerms.push(val);
    } else if (token.startsWith("show:")) {
      const val = token.slice(5);
      if (val) filter.showTerms.push(val);
    } else if (token.startsWith("group:")) {
      const val = token.slice(6);
      if (val) filter.groupTerms.push(val);
    } else {
      filter.textTerms.push(token);
    }
  }
  return filter;
}

/**
 * Pure, headless state & logic model for the `/tools` manager.
 * Drives both interactive TUI rendering and deterministic unit tests.
 */
export class ToolsManagerModel {
  private policyState: PolicyState;
  private readonly rawTools: readonly ManagedToolInput[];
  private readonly agentDir: string;
  private readonly cwd: string;
  readonly trusted: boolean;
  readonly routeStrategy: "native" | "gateway";

  activeScope: "global" | "project" = "global";
  query = "";
  selectedIndex = 0;
  statusMessage = "";

  private readonly pendingGlobal = new Map<string, Access | null>();
  private readonly pendingProject = new Map<string, Access | null>();

  constructor(snapshot: ToolsManagerSnapshot) {
    this.policyState = snapshot.policyState;
    this.rawTools = snapshot.tools;
    this.agentDir = snapshot.agentDir;
    this.cwd = snapshot.cwd;
    this.trusted = snapshot.trusted;
    this.routeStrategy = snapshot.routeStrategy ?? "gateway";
  }

  get globalPath(): string {
    return join(this.agentDir, "tool.yaml");
  }

  get projectPath(): string {
    return join(this.cwd, ".pi", "tool.yaml");
  }

  get activePath(): string {
    return this.activeScope === "global" ? this.globalPath : this.projectPath;
  }

  get canEditActiveScope(): boolean {
    return this.activeScope === "global" || this.trusted;
  }

  get dirtyCount(): number {
    return this.pendingGlobal.size + this.pendingProject.size;
  }

  get activeScopeDirtyCount(): number {
    return this.activePendingMap().size;
  }

  private activePendingMap(): Map<string, Access | null> {
    return this.activeScope === "global" ? this.pendingGlobal : this.pendingProject;
  }

  private layerFor(scope: "global" | "project"): PolicyLayer | undefined {
    return this.policyState.layers.find(layer => layer.scope === scope);
  }

  private computeAccessWithPending(name: string): {
    effectiveAccess: Access;
    globalAccess: Access;
    projectAccess?: Access;
    inheritedAccess: Access;
    hasExplicitGlobal: boolean;
    hasExplicitProject: boolean;
  } {
    const globalLayer = this.layerFor("global");
    const projectLayer = this.layerFor("project");
    const baseDefault: Access = globalLayer?.policy.defaults.access ?? "on-demand";

    // Global wildcard patterns (excluding exact)
    let globalPatternAccess: Access = baseDefault;
    if (globalLayer) {
      const patterns = Object.entries(globalLayer.policy.tools).filter(([k]) => k.includes("*") && matchesPattern(k, name));
      patterns.sort(([a], [b]) => a.replaceAll("*", "").length - b.replaceAll("*", "").length || a.localeCompare(b));
      for (const [, entry] of patterns) {
        if (entry.access) globalPatternAccess = entry.access;
      }
    }

    const hasExplicitGlobal = Boolean(globalLayer && Object.hasOwn(globalLayer.policy.tools, name));
    const pendingG = this.pendingGlobal.get(name);
    let globalAccess = globalPatternAccess;
    if (pendingG === null) {
      globalAccess = globalPatternAccess;
    } else if (pendingG !== undefined) {
      globalAccess = pendingG;
    } else if (hasExplicitGlobal && globalLayer!.policy.tools[name].access) {
      globalAccess = globalLayer!.policy.tools[name].access!;
    }

    // Project layer (only when trusted)
    let projectPatternAccess = globalAccess;
    if (this.trusted && projectLayer) {
      const patterns = Object.entries(projectLayer.policy.tools).filter(([k]) => k.includes("*") && matchesPattern(k, name));
      patterns.sort(([a], [b]) => a.replaceAll("*", "").length - b.replaceAll("*", "").length || a.localeCompare(b));
      for (const [, entry] of patterns) {
        if (entry.access) projectPatternAccess = entry.access;
      }
    }

    const hasExplicitProject = Boolean(this.trusted && projectLayer && Object.hasOwn(projectLayer.policy.tools, name));
    const pendingP = this.pendingProject.get(name);
    let projectAccess: Access | undefined;
    let effectiveAccess = projectPatternAccess;

    if (this.trusted) {
      if (pendingP === null) {
        projectAccess = undefined;
        effectiveAccess = projectPatternAccess;
      } else if (pendingP !== undefined) {
        projectAccess = pendingP;
        effectiveAccess = pendingP;
      } else if (hasExplicitProject && projectLayer!.policy.tools[name].access) {
        projectAccess = projectLayer!.policy.tools[name].access!;
        effectiveAccess = projectAccess;
      }
    }

    const inheritedAccess = this.activeScope === "global" ? globalPatternAccess : globalAccess;

    return {
      effectiveAccess,
      globalAccess,
      projectAccess,
      inheritedAccess,
      hasExplicitGlobal,
      hasExplicitProject,
    };
  }

  get allRows(): ToolsManagerRow[] {
    const groups = groupsFor(this.policyState);
    const toolToGroups = new Map<string, Set<string>>();
    for (const [groupName, group] of Object.entries(groups)) {
      for (const member of group.tools) {
        const set = toolToGroups.get(member) ?? new Set<string>();
        set.add(groupName);
        toolToGroups.set(member, set);
      }
    }

    const byName = new Map<string, ManagedToolInput>();
    for (const tool of this.rawTools) {
      if (!tool.name || tool.name === "tools" || tool.name === "tool_search") continue;
      byName.set(tool.name, { ...tool, installed: tool.installed !== false });
    }

    // Include exact non-wildcard tool entries from tool.yaml that are not currently installed
    for (const layer of this.policyState.layers) {
      for (const name of Object.keys(layer.policy.tools)) {
        if (name.includes("*") || name === "tools" || name === "tool_search") continue;
        if (!byName.has(name)) {
          byName.set(name, {
            name,
            description: layer.policy.tools[name].useWhen ?? layer.policy.tools[name].description ?? "(not currently installed)",
            source: layer.scope,
            scope: layer.scope,
            installed: false,
          });
        }
      }
    }

    const rows: ToolsManagerRow[] = [];
    const activePending = this.activePendingMap();

    for (const tool of byName.values()) {
      const accessInfo = this.computeAccessWithPending(tool.name);
      const pendingValue = activePending.get(tool.name);
      const hasExplicitInActive =
        this.activeScope === "global" ? accessInfo.hasExplicitGlobal : accessInfo.hasExplicitProject;

      let overrideStatus: ScopeOverrideStatus = "inherited";
      if (pendingValue === null) overrideStatus = "pending-remove";
      else if (pendingValue !== undefined) overrideStatus = "pending-set";
      else if (hasExplicitInActive) overrideStatus = "overridden";

      const combinedGroups = new Set<string>([
        ...(tool.groups ?? []),
        ...(toolToGroups.get(tool.name) ?? []),
      ]);

      rows.push({
        name: tool.name,
        description: tool.description ?? "",
        source: tool.source ?? "",
        scope: tool.scope ?? "",
        installed: tool.installed !== false,
        groups: [...combinedGroups].sort((a, b) => a.localeCompare(b)),
        baselineActive: Boolean(tool.baselineActive),
        lateEnabled: Boolean(tool.lateEnabled),
        effectiveAccess: accessInfo.effectiveAccess,
        inheritedAccess: accessInfo.inheritedAccess,
        globalAccess: accessInfo.globalAccess,
        projectAccess: accessInfo.projectAccess,
        hasExplicitGlobal: accessInfo.hasExplicitGlobal,
        hasExplicitProject: accessInfo.hasExplicitProject,
        overrideStatus,
        pendingValue,
        effectTiming: accessEffectTiming(accessInfo.effectiveAccess),
        effectLabel: accessEffectLabel(accessInfo.effectiveAccess),
      });
    }

    return rows.sort((a, b) => Number(b.installed) - Number(a.installed) || a.name.localeCompare(b.name));
  }

  get filteredRows(): ToolsManagerRow[] {
    const filter = parseSearchFilter(this.query);
    return this.allRows.filter(row => {
      for (const ext of filter.extTerms) {
        if (!row.source.toLowerCase().includes(ext)) return false;
      }
      for (const acc of filter.accessTerms) {
        if (acc === "dirty") {
          if (row.pendingValue === undefined) return false;
        } else if (row.effectiveAccess !== acc) {
          return false;
        }
      }
      for (const show of filter.showTerms) {
        if (show === "installed" && !row.installed) return false;
        if ((show === "absent" || show === "missing") && row.installed) return false;
        if ((show === "overridden" || show === "overrides") && row.overrideStatus === "inherited") return false;
        if (show === "dirty" && row.pendingValue === undefined) return false;
        if (show === "active" && !row.baselineActive && !row.lateEnabled) return false;
      }
      for (const grp of filter.groupTerms) {
        if (!row.groups.some(g => g.toLowerCase().includes(grp))) return false;
      }
      for (const term of filter.textTerms) {
        const hay = `${row.name} ${row.description} ${row.source} ${row.groups.join(" ")}`.toLowerCase();
        if (!hay.includes(term)) return false;
      }
      return true;
    });
  }

  get selectedRow(): ToolsManagerRow | undefined {
    const rows = this.filteredRows;
    if (!rows.length) return undefined;
    const clamped = Math.max(0, Math.min(this.selectedIndex, rows.length - 1));
    return rows[clamped];
  }

  setQuery(query: string): void {
    this.query = query;
    this.clampSelection();
  }

  moveSelection(delta: number): void {
    const rows = this.filteredRows;
    if (!rows.length) {
      this.selectedIndex = 0;
      return;
    }
    this.selectedIndex = Math.max(0, Math.min(rows.length - 1, this.selectedIndex + delta));
  }

  selectIndex(index: number): void {
    this.selectedIndex = index;
    this.clampSelection();
  }

  private clampSelection(): void {
    const len = this.filteredRows.length;
    if (!len) this.selectedIndex = 0;
    else this.selectedIndex = Math.max(0, Math.min(len - 1, this.selectedIndex));
  }

  toggleScope(): "global" | "project" {
    this.activeScope = this.activeScope === "global" ? "project" : "global";
    this.statusMessage = this.activeScope === "project" && !this.trusted
      ? "Project scope (read-only: workspace is untrusted)"
      : `Editing ${this.activeScope} scope`;
    return this.activeScope;
  }

  setAccess(name: string, access: Access): boolean {
    if (!this.canEditActiveScope) {
      this.statusMessage = "Cannot edit untrusted project tool.yaml";
      return false;
    }
    const row = this.allRows.find(r => r.name === name);
    if (!row) return false;
    const map = this.activePendingMap();
    const layer = this.layerFor(this.activeScope);
    const savedAccess = layer && Object.hasOwn(layer.policy.tools, name)
      ? layer.policy.tools[name].access
      : undefined;
    if (savedAccess === access) {
      map.delete(name);
    } else {
      map.set(name, access);
    }
    this.statusMessage = `${name} → ${access} (${accessEffectLabel(access)})`;
    return true;
  }

  cycleAccess(name?: string): Access | undefined {
    const target = name ? this.allRows.find(r => r.name === name) : this.selectedRow;
    if (!target) return undefined;
    const next = NEXT_ACCESS[target.effectiveAccess];
    if (!this.setAccess(target.name, next)) return undefined;
    return next;
  }

  /**
   * Bulk-apply `access` (or selected row's current effectiveAccess) to all listed
   * installed tools matching the active filter, skipping not-installed (`!installed`) rows.
   */
  bulkApplyAccess(access?: Access): BulkApplyResult {
    const targetAccess = access ?? this.selectedRow?.effectiveAccess ?? "on-demand";
    const applied: string[] = [];
    const skippedAbsent: string[] = [];
    if (!this.canEditActiveScope) {
      this.statusMessage = "Cannot edit untrusted project tool.yaml";
      return { access: targetAccess, applied, skippedAbsent };
    }
    for (const row of this.filteredRows) {
      if (!row.installed) {
        skippedAbsent.push(row.name);
        continue;
      }
      if (this.setAccess(row.name, targetAccess)) applied.push(row.name);
    }
    this.statusMessage = `Bulk applied ${targetAccess} to ${applied.length} installed tool(s)`
      + (skippedAbsent.length ? ` (skipped ${skippedAbsent.length} not-installed)` : "")
      + ` — ${accessEffectLabel(targetAccess)}`;
    return { access: targetAccess, applied, skippedAbsent };
  }

  /**
   * Clear override or mark absent line for removal (`Ctrl+X`).
   */
  clearOrMarkRemove(name?: string): boolean {
    if (!this.canEditActiveScope) {
      this.statusMessage = "Cannot edit untrusted project tool.yaml";
      return false;
    }
    const target = name ? this.allRows.find(r => r.name === name) : this.selectedRow;
    if (!target) return false;
    const map = this.activePendingMap();
    const layer = this.layerFor(this.activeScope);
    const existsInFile = Boolean(layer && Object.hasOwn(layer.policy.tools, target.name));

    if (!existsInFile) {
      map.delete(target.name);
      this.statusMessage = `Reverted staged change for ${target.name}`;
      return true;
    }
    if (map.get(target.name) === null) {
      map.delete(target.name);
      this.statusMessage = `Unmarked removal for ${target.name}`;
    } else {
      map.set(target.name, null);
      this.statusMessage = target.installed
        ? `Marked ${target.name} override for removal (${this.activeScope})`
        : `Marked absent tool ${target.name} line for removal`;
    }
    return true;
  }

  pendingSummary(): {
    total: number;
    immediateCount: number;
    nextSessionCount: number;
    removalCount: number;
    summaryText: string;
  } {
    let immediateCount = 0;
    let nextSessionCount = 0;
    let removalCount = 0;

    for (const map of [this.pendingGlobal, this.pendingProject]) {
      for (const val of map.values()) {
        if (val === null) removalCount++;
        else if (val === "always") nextSessionCount++;
        else if (val !== undefined) immediateCount++;
      }
    }
    const total = immediateCount + nextSessionCount + removalCount;
    const parts: string[] = [];
    if (immediateCount) parts.push(`${immediateCount} immediate (disabled/on-demand/only-name)`);
    if (nextSessionCount) parts.push(`${nextSessionCount} next-session (always)`);
    if (removalCount) parts.push(`${removalCount} removal(s)`);
    return {
      total,
      immediateCount,
      nextSessionCount,
      removalCount,
      summaryText: parts.join(" • ") || "No unsaved changes",
    };
  }

  async save(options?: { timeoutMs?: number; retryMs?: number }): Promise<ManagerSaveOutcome> {
    const results: SavePolicyResult[] = [];
    const buildUpdates = (map: Map<string, Access | null>, scope: "global" | "project"): ToolAccessUpdate[] => {
      const layer = this.layerFor(scope);
      const out: ToolAccessUpdate[] = [];
      for (const [name, value] of map.entries()) {
        if (value === null) {
          const isAbsent = !this.rawTools.some(t => t.name === name && t.installed !== false);
          const hasOnlyAccess = Boolean(
            layer && Object.hasOwn(layer.policy.tools, name)
            && Object.keys(layer.policy.tools[name]).every(k => k === "access"),
          );
          out.push({ name, remove: isAbsent || hasOnlyAccess });
        } else if (value !== undefined) {
          out.push({ name, access: value });
        }
      }
      return out;
    };

    if (this.pendingProject.size && !this.trusted) {
      return { ok: false, results, error: "Cannot save to untrusted project .pi/tool.yaml" };
    }

    if (this.pendingGlobal.size) {
      const res = await saveToolAccessUpdates(this.globalPath, buildUpdates(this.pendingGlobal, "global"), options);
      results.push(res);
      if (!res.ok) {
        this.statusMessage = res.error ?? "Failed saving global tool.yaml";
        return { ok: false, results, error: res.error };
      }
      this.pendingGlobal.clear();
    }

    if (this.pendingProject.size && this.trusted) {
      const res = await saveToolAccessUpdates(this.projectPath, buildUpdates(this.pendingProject, "project"), options);
      results.push(res);
      if (!res.ok) {
        this.statusMessage = res.error ?? "Failed saving project .pi/tool.yaml";
        return { ok: false, results, error: res.error };
      }
      this.pendingProject.clear();
    }

    this.policyState = loadPolicy(this.agentDir, this.cwd, this.trusted, undefined, { suiteFallback: true });
    this.statusMessage = "Saved policy updates";
    return { ok: true, results };
  }

  getPolicyState(): PolicyState {
    return this.policyState;
  }
}

// ─── Interactive TUI Component (Zero External Dependencies) ─────────────────

function padRightVisible(text: string, width: number): string {
  const w = uiWidth(text);
  if (w >= width) return truncateUiAnsi(text, width);
  return text + " ".repeat(width - w);
}

function accessBadge(access: Access, theme?: ThemeLike): string {
  const style =
    access === "always" ? "success"
      : access === "on-demand" ? "accent"
        : access === "only-name" ? "warning"
          : "error";
  return themeFg(theme, style, padRightVisible(access, 10));
}

function parseManagerKey(data: string):
  | "up" | "down" | "pageUp" | "pageDown" | "tab"
  | "ctrl+a" | "ctrl+x" | "ctrl+s" | "ctrl+t"
  | "enter" | "escape" | "backspace"
  | { char: string } | "ignore" {
  if (data === "\x1b[A" || data === "\x1bOA") return "up";
  if (data === "\x1b[B" || data === "\x1bOB") return "down";
  if (data === "\x1b[5~") return "pageUp";
  if (data === "\x1b[6~") return "pageDown";
  if (data === "\t" || data === "\x1b[9;1u") return "tab";
  if (data === "\x01" || data === "\x1b[97;5u") return "ctrl+a";
  if (data === "\x18" || data === "\x1b[120;5u") return "ctrl+x";
  if (data === "\x13" || data === "\x1b[115;5u") return "ctrl+s";
  if (data === "\x14" || data === "\x1b[116;5u") return "ctrl+t";
  if (data === "\r" || data === "\n" || data === "\x1b[13;1u") return "enter";
  if (data === "\x1b" || data === "\x1b[27;1u") return "escape";
  if (data === "\x7f" || data === "\b" || data === "\x1b[127;1u") return "backspace";
  if (data.length >= 1 && !data.startsWith("\x1b") && data.charCodeAt(0) >= 32) {
    return { char: data };
  }
  return "ignore";
}

export class ToolsManagerComponent {
  readonly model: ToolsManagerModel;
  private readonly tui: { requestRender?: () => void };
  private readonly theme: ThemeLike | undefined;
  private readonly onClose: (saved: boolean, results: SavePolicyResult[]) => void;
  private readonly onPolicySaved?: (nextState: PolicyState, results: SavePolicyResult[]) => void | Promise<void>;
  private saving = false;

  constructor(
    model: ToolsManagerModel,
    tui: { requestRender?: () => void },
    theme: ThemeLike | undefined,
    onClose: (saved: boolean, results: SavePolicyResult[]) => void,
    onPolicySaved?: (nextState: PolicyState, results: SavePolicyResult[]) => void | Promise<void>,
  ) {
    this.model = model;
    this.tui = tui;
    this.theme = theme;
    this.onClose = onClose;
    this.onPolicySaved = onPolicySaved;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const w = Math.max(40, Math.floor(width || 88));
    const rows = this.model.filteredRows;
    const summary = this.model.pendingSummary();

    const scopeLabel = this.model.activeScope === "project" && !this.model.trusted
      ? "project (read-only)"
      : this.model.activeScope;

    const header = truncateUiAnsi(
      `${themeFg(this.theme, "toolTitle", themeBold(this.theme, "ToolTap Manager"))}  `
      + `${themeFg(this.theme, "accent", `[scope: ${scopeLabel}]`)}  `
      + `${themeFg(this.theme, summary.total ? "warning" : "muted", `dirty: ${summary.total}`)}  `
      + `${themeFg(this.theme, "muted", `route: ${this.model.routeStrategy}`)}`,
      w,
    );

    const searchLine = truncateUiAnsi(
      `${themeFg(this.theme, "muted", "Filter:")} ${this.model.query}${themeFg(this.theme, "accent", "▏")}  `
      + `${themeFg(this.theme, "muted", "(ext: access: show: group:)")}`,
      w,
    );

    const divider = themeFg(this.theme, "muted", "─".repeat(Math.min(w, 120)));

    const maxVisible = 14;
    const totalRows = rows.length;
    const selIdx = Math.max(0, Math.min(this.model.selectedIndex, Math.max(0, totalRows - 1)));
    const startIdx = Math.max(0, Math.min(selIdx - Math.floor(maxVisible / 2), Math.max(0, totalRows - maxVisible)));
    const visible = rows.slice(startIdx, startIdx + maxVisible);

    const listLines: string[] = [];
    if (!visible.length) {
      listLines.push(truncateUiAnsi(themeFg(this.theme, "muted", "  No tools match the current filter."), w));
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = startIdx + i;
        const row = visible[i];
        const isSel = idx === selIdx;
        const cursor = isSel ? themeFg(this.theme, "accent", "▸") : " ";
        const namePart = padRightVisible(
          row.installed ? row.name : `${row.name} [absent]`,
          26,
        );
        const badge = accessBadge(row.effectiveAccess, this.theme);
        const statusTag =
          row.overrideStatus === "pending-remove" ? themeFg(this.theme, "error", "×remove")
            : row.overrideStatus === "pending-set" ? themeFg(this.theme, "warning", "*staged")
              : row.overrideStatus === "overridden" ? themeFg(this.theme, "accent", "overridden")
                : themeFg(this.theme, "muted", "inherited");
        const timingTag = row.effectTiming === "next-session"
          ? themeFg(this.theme, "warning", "next-session")
          : themeFg(this.theme, "muted", "immediate");
        const srcTag = row.source ? themeFg(this.theme, "muted", row.source) : "";
        listLines.push(truncateUiAnsi(
          `${cursor} ${isSel ? themeBold(this.theme, namePart) : namePart} ${badge} ${padRightVisible(statusTag, 11)} ${padRightVisible(timingTag, 13)} ${srcTag}`,
          w,
        ));
      }
    }

    const selected = this.model.selectedRow;
    const detailLine = selected
      ? truncateUiAnsi(
        `${themeFg(this.theme, "toolTitle", selected.name)}: `
        + `effective=${selected.effectiveAccess} (${selected.effectLabel}) · `
        + `inherited=${selected.inheritedAccess}`
        + (selected.groups.length ? ` · groups=[${selected.groups.join(",")}]` : ""),
        w,
      )
      : truncateUiAnsi(themeFg(this.theme, "muted", "No tool selected."), w);

    const pendingLine = truncateUiAnsi(
      `${themeFg(this.theme, summary.total ? "warning" : "muted", summary.summaryText)}`
      + (this.model.statusMessage ? `  |  ${this.model.statusMessage}` : ""),
      w,
    );

    const helpLine = truncateUiAnsi(
      themeFg(
        this.theme,
        "muted",
        "↑↓ move · Tab cycle · Ctrl+A bulk(installed) · Ctrl+X clear/rm · Ctrl+T scope · Ctrl+S save · Esc close",
      ),
      w,
    );

    return [header, searchLine, divider, ...listLines, divider, detailLine, pendingLine, helpLine];
  }

  handleInput(data: string): void {
    if (this.saving) return;
    const key = parseManagerKey(data);
    if (key === "ignore") return;

    if (key === "up") this.model.moveSelection(-1);
    else if (key === "down") this.model.moveSelection(1);
    else if (key === "pageUp") this.model.moveSelection(-8);
    else if (key === "pageDown") this.model.moveSelection(8);
    else if (key === "tab") this.model.cycleAccess();
    else if (key === "ctrl+a") this.model.bulkApplyAccess();
    else if (key === "ctrl+x") this.model.clearOrMarkRemove();
    else if (key === "ctrl+t") this.model.toggleScope();
    else if (key === "backspace") this.model.setQuery(this.model.query.slice(0, -1));
    else if (key === "escape") {
      if (this.model.query) {
        this.model.setQuery("");
      } else {
        this.onClose(false, []);
        return;
      }
    } else if (key === "ctrl+s" || key === "enter") {
      if (this.model.dirtyCount === 0 && key === "enter") {
        this.onClose(false, []);
        return;
      }
      this.saving = true;
      void this.model.save().then(async outcome => {
        this.saving = false;
        if (outcome.ok) {
          await this.onPolicySaved?.(this.model.getPolicyState(), outcome.results);
          if (key === "enter") {
            this.onClose(true, outcome.results);
            return;
          }
        }
        this.tui.requestRender?.();
      });
      return;
    } else if (typeof key === "object" && "char" in key) {
      this.model.setQuery(this.model.query + key.char);
    }

    this.tui.requestRender?.();
  }
}

export interface OpenToolsManagerResult {
  saved: boolean;
  results: SavePolicyResult[];
  model: ToolsManagerModel;
}

export async function openToolsManager(
  ctx: {
    hasUI?: boolean;
    ui?: {
      custom?: <T>(
        factory: (
          tui: { requestRender?: () => void },
          theme: ThemeLike | undefined,
          keybindings: unknown,
          done: (result: T) => void,
        ) => { render(width: number): string[]; handleInput(data: string): void; invalidate(): void },
      ) => Promise<T>;
      notify?: (message: string, kind?: "info" | "warning" | "error") => void;
    };
  },
  deps: ManagerDependencies,
): Promise<OpenToolsManagerResult> {
  const model = new ToolsManagerModel(deps);
  if (!ctx?.ui?.custom) {
    return { saved: false, results: [], model };
  }
  const closed = await ctx.ui.custom<{ saved: boolean; results: SavePolicyResult[] }>((tui, theme, _kb, done) =>
    new ToolsManagerComponent(
      model,
      tui,
      theme,
      (saved, results) => done({ saved, results }),
      deps.onPolicySaved,
    ),
  );
  return { saved: closed?.saved ?? false, results: closed?.results ?? [], model };
}

// ─── /tools & /tool Command Handlers + # / ## Autocomplete ──────────────────

export async function handleToolsCommand(
  args: string,
  ctx: {
    hasUI?: boolean;
    ui?: {
      custom?: Parameters<typeof openToolsManager>[0]["ui"] extends infer U ? U extends { custom?: infer C } ? C : never : never;
      notify?: (message: string, kind?: "info" | "warning" | "error") => void;
    };
  },
  deps: ManagerDependencies,
): Promise<void> {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) {
    if (ctx.ui?.custom) {
      const outcome = await openToolsManager(ctx, deps);
      if (outcome.saved) {
        const count = outcome.results.reduce((sum, r) => sum + r.updated.length + r.removed.length, 0);
        ctx.ui?.notify?.(`tooltap: saved ${count} policy update(s).`, "info");
      }
      return;
    }
    const model = new ToolsManagerModel(deps);
    const counts: Record<Access, number> = { always: 0, "on-demand": 0, "only-name": 0, disabled: 0 };
    for (const row of model.allRows) counts[row.effectiveAccess]++;
    ctx.ui?.notify?.(
      `Tools: ${counts.always} always · ${counts["on-demand"]} on-demand · ${counts["only-name"]} only-name · ${counts.disabled} disabled`,
      "info",
    );
    return;
  }

  const useProject = tokens.includes("--project");
  const positional = tokens.filter(t => t !== "--project");
  const [toolName, rawAccess] = positional;

  if (!toolName) {
    ctx.ui?.notify?.("Usage: /tools [<name> [always|on-demand|only-name|disabled|clear]] [--project]", "warning");
    return;
  }

  if (useProject && !deps.trusted) {
    ctx.ui?.notify?.("tooltap: cannot modify .pi/tool.yaml in an untrusted workspace.", "error");
    return;
  }

  if (!rawAccess) {
    const policy = toolPolicy(deps.policyState, toolName);
    ctx.ui?.notify?.(
      `${toolName}: access=${policy.access} (${accessEffectLabel(policy.access)})`,
      "info",
    );
    return;
  }

  const targetPath = useProject ? join(deps.cwd, ".pi", "tool.yaml") : join(deps.agentDir, "tool.yaml");
  const lower = rawAccess.toLowerCase();
  if (lower === "clear" || lower === "remove") {
    const res = await saveToolAccessUpdates(targetPath, [{ name: toolName, remove: lower === "remove" }]);
    if (!res.ok) {
      ctx.ui?.notify?.(`tooltap: ${res.error ?? "failed to save policy"}`, "error");
      return;
    }
    const nextState = loadPolicy(deps.agentDir, deps.cwd, deps.trusted, undefined, { suiteFallback: true });
    await deps.onPolicySaved?.(nextState, [res]);
    ctx.ui?.notify?.(`tooltap: cleared ${toolName} override in ${useProject ? "project" : "global"} tool.yaml`, "info");
    return;
  }

  if (!isAccess(lower)) {
    ctx.ui?.notify?.(`Invalid access "${rawAccess}". Expected one of: ${ACCESS.join(", ")}, clear, remove.`, "error");
    return;
  }

  const res = await saveToolAccessUpdates(targetPath, [{ name: toolName, access: lower }]);
  if (!res.ok) {
    ctx.ui?.notify?.(`tooltap: ${res.error ?? "failed to save policy"}`, "error");
    return;
  }
  const nextState = loadPolicy(deps.agentDir, deps.cwd, deps.trusted, undefined, { suiteFallback: true });
  await deps.onPolicySaved?.(nextState, [res]);
  ctx.ui?.notify?.(
    `tooltap: set ${toolName} → ${lower} (${accessEffectLabel(lower)})`,
    "info",
  );
}

// ─── #group and ##tool Autocomplete Directly From Catalog ───────────────────

export interface AutocompleteItemLike {
  value: string;
  label?: string;
  detail?: string;
  description?: string;
  _tooltapGroup?: boolean;
  _tooltapEnabled?: boolean;
}

export interface AutocompleteResultLike {
  items: AutocompleteItemLike[];
  prefix: string;
}

export interface AutocompleteProviderLike {
  getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options?: unknown,
  ): Promise<AutocompleteResultLike | null> | AutocompleteResultLike | null;
  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItemLike,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number };
  shouldTriggerFileCompletion?: (lines: string[], cursorLine: number, cursorCol: number) => boolean;
  getForceFileSuggestions?: (lines: string[], cursorLine: number, cursorCol: number) => AutocompleteResultLike | null;
}

export interface AutocompleteToolEntry {
  name: string;
  description?: string;
  access?: Access;
  unlisted?: boolean;
}

const HASH_TOOL_PREFIX_PATTERN = /(?:^|[\s])(##[A-Za-z0-9_.:-]*|#group[:/][A-Za-z0-9_.:-]*|#tool[:/][A-Za-z0-9_.:-]*|#[A-Za-z0-9_.:-]*)$/;

export function getHashToolPrefix(textBeforeCursor: string): string | undefined {
  return textBeforeCursor.match(HASH_TOOL_PREFIX_PATTERN)?.[1];
}

export function applyHashToolCompletion(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  item: AutocompleteItemLike,
  prefix: string,
): { lines: string[]; cursorLine: number; cursorCol: number } {
  const currentLine = lines[cursorLine] ?? "";
  const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
  const afterCursor = currentLine.slice(cursorCol);
  const newText = item._tooltapGroup
    ? `#${item.value} `
    : prefix.startsWith("##") ? `##${item.value} ` : `#tool:${item.value} `;
  const newLines = [...lines];
  newLines[cursorLine] = `${beforePrefix}${newText}${afterCursor}`;
  return { lines: newLines, cursorLine, cursorCol: beforePrefix.length + newText.length };
}

export function orderHashDiscoveryItems(items: AutocompleteItemLike[]): AutocompleteItemLike[] {
  return [...items].sort((left, right) =>
    Number(Boolean(left._tooltapEnabled)) - Number(Boolean(right._tooltapEnabled))
    || Number(!left._tooltapGroup) - Number(!right._tooltapGroup)
    || left.value.localeCompare(right.value));
}

function firstLineSummary(text: string | undefined): string {
  return (text ?? "").trim().split(/\r?\n/)[0]?.trim().slice(0, 80) ?? "";
}

/**
 * Wrap Pi's editor autocomplete provider so `#group` and `##tool` (plus `#tool:` / `#group:`)
 * autocomplete directly from the ToolTap catalog without depending on a `/tool` command.
 */
export function wrapAutocompleteProviderWithHashToolSupport(
  provider: AutocompleteProviderLike,
  getGroups: () => Record<string, GroupPolicy> = () => ({}),
  getToolsOrEnabled: (() => readonly AutocompleteToolEntry[]) | (() => Set<string>) = () => [],
  maybeGetEnabledNames?: () => Set<string>,
): AutocompleteProviderLike {
  // Support both 4-arg (getGroups, getTools, getEnabledNames) and 3-arg (getGroups, getEnabledNames) callers cleanly.
  const getTools: () => readonly AutocompleteToolEntry[] = maybeGetEnabledNames
    ? (getToolsOrEnabled as () => readonly AutocompleteToolEntry[])
    : () => {
      const val = (getToolsOrEnabled as () => unknown)();
      return Array.isArray(val) ? (val as readonly AutocompleteToolEntry[]) : [];
    };
  const getEnabledNames: () => Set<string> = maybeGetEnabledNames
    ?? (() => {
      const val = (getToolsOrEnabled as () => unknown)();
      return val instanceof Set ? val : new Set<string>();
    });

  return {
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const currentLine = lines[cursorLine] ?? "";
      const textBeforeCursor = currentLine.slice(0, cursorCol);
      const hashPrefix = getHashToolPrefix(textBeforeCursor);
      if (!hashPrefix) return provider.getSuggestions(lines, cursorLine, cursorCol, options);

      const groupMode = hashPrefix.startsWith("#group:") || hashPrefix.startsWith("#group/");
      const toolMode = hashPrefix.startsWith("##") || hashPrefix.startsWith("#tool:") || hashPrefix.startsWith("#tool/");
      const raw = hashPrefix
        .replace(/^##/, "")
        .replace(/^#group[:/]?/, "")
        .replace(/^#tool[:/]?/, "")
        .replace(/^#/, "")
        .toLowerCase();

      const enabledNames = getEnabledNames();
      const groupItems: AutocompleteItemLike[] = Object.entries(getGroups())
        .filter(([name]) => name.toLowerCase().includes(raw))
        .map(([name, group]) => {
          const enabled = group.tools.length > 0 && group.tools.every(tool => enabledNames.has(tool));
          const summary = group.useWhen?.trim() || "Configured tool group.";
          return {
            value: name,
            label: `#${name}`,
            detail: `${enabled ? "Enabled" : "Not enabled"} · ${summary}`,
            _tooltapGroup: true,
            _tooltapEnabled: enabled,
          };
        });

      if (groupMode) {
        return groupItems.length ? { items: orderHashDiscoveryItems(groupItems), prefix: hashPrefix } : null;
      }

      const toolItems: AutocompleteItemLike[] = getTools()
        .filter(tool => {
          if (!tool.name || tool.name === "tools" || tool.name === "tool_search") return false;
          if (tool.access === "disabled") return false;
          if (tool.unlisted && !toolMode) return false;
          return tool.name.toLowerCase().includes(raw);
        })
        .map(tool => {
          const enabled = enabledNames.has(tool.name);
          const blurb = firstLineSummary(tool.description);
          return {
            value: tool.name,
            label: tool.name,
            detail: `${enabled ? "Enabled" : "Not enabled"}${blurb ? ` · ${blurb}` : ""}`,
            _tooltapEnabled: enabled,
          };
        });

      const items = orderHashDiscoveryItems(toolMode ? toolItems : [...groupItems, ...toolItems]);
      return items.length ? { items, prefix: hashPrefix } : null;
    },

    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      if (prefix.startsWith("#")) return applyHashToolCompletion(lines, cursorLine, cursorCol, item, prefix);
      return provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },

    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      const currentLine = lines[cursorLine] ?? "";
      const textBeforeCursor = currentLine.slice(0, cursorCol);
      if (getHashToolPrefix(textBeforeCursor)) return true;
      return provider.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
    },

    getForceFileSuggestions(lines, cursorLine, cursorCol) {
      return provider.getForceFileSuggestions?.(lines, cursorLine, cursorCol) ?? null;
    },
  };
}
