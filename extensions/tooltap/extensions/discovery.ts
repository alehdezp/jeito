import { groupsFor, toolPolicy, type PolicyState } from "./policy.ts";

export interface DiscoverableTool {
  name: string;
  description: string;
  parameters?: unknown;
  exposure?: string;
  namespace?: { name: string; description?: string };
  sourceInfo?: { source?: string; scope?: string; path?: string };
  /** Set by the caller from trusted loader provenance, never from tool-authored prose. */
  trustedDescription?: boolean;
}

export interface Selection {
  names: string[];
  suggestions: { name: string; useWhen: string; notWhen?: string }[];
  reason?: string;
}

export interface ControlDescriptionOptions {
  tools: readonly DiscoverableTool[];
  baselineActive: readonly string[];
  policy: PolicyState;
  intro?: string;
  showActiveTools?: boolean;
  showDiscoverableTools?: boolean;
}

export const DEFAULT_CONTROL_INTRO =
  "Additional tools are available on demand. They are omitted initially only to keep the model's callable schema surface focused—not because they are unsafe or discouraged. Use this control whenever a useful capability may exist: request an exact tool, a configured group, or describe what you need.";

export const normalizeSelector = (value: string): string => value.normalize("NFKC").trim().toLowerCase();

const STOP = new Set(
  "a an and another by call description enabled find for hidden load name need not of or please search the to tool tools use".split(" "),
);

const terms = (value: string): string[] =>
  normalizeSelector(value)
    .split(/[^a-z0-9_.:-]+/)
    .filter(term => term && !STOP.has(term));

function parameterPropertyTerms(parameters: unknown): string {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return "";
  const props = (parameters as Record<string, unknown>).properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return "";
  return Object.keys(props)
    .map(key => `${key} ${key.replace(/[_-]+/g, " ")}`)
    .join(" ");
}

export function matchesTrustedSource(source: string, pattern: string): boolean {
  if (source === pattern) return true;
  if (pattern.endsWith("/")) {
    return source.startsWith(pattern) || source.startsWith(`npm:${pattern}`);
  }
  return false;
}

export function isTrustedToolSource(tool: DiscoverableTool, state: PolicyState): boolean {
  if (state.error) return false;
  if (tool.trustedDescription === true) return true;
  const source = tool.sourceInfo?.source;
  if (!source) return false;
  return state.layers.some(layer =>
    layer.policy.trustedDescriptionSources.some(pattern => matchesTrustedSource(source, pattern)),
  );
}

/**
 * Returns the effective discovery text for a tool:
 * - explicit `useWhen` (+ `Avoid when: <notWhen>` if present)
 * - explicit `description`
 * - full `tool.description.trim()` when source is trusted (preserving `Pro:` examples & sibling disambiguation)
 * - concise first line otherwise
 */
export function effectiveDiscoveryText(tool: DiscoverableTool, state: PolicyState): string {
  if (state.error) return "";
  const entry = toolPolicy(state, tool.name);
  if (entry.useWhen) {
    return entry.notWhen ? `${entry.useWhen} Avoid when: ${entry.notWhen}` : entry.useWhen;
  }
  if (entry.description) return entry.description;
  if (isTrustedToolSource(tool, state)) return tool.description.trim();
  return tool.description.trim().split(/\r?\n/)[0]?.trim() ?? "";
}

function hasExactDiscoveryOverride(state: PolicyState, name: string): boolean {
  return state.layers.some(
    layer => Object.hasOwn(layer.policy.tools, name)
      && Boolean(layer.policy.tools[name].useWhen || layer.policy.tools[name].description),
  );
}

/** Resolve intent, not permission: the execution guard must recheck policy at the target. */
export function selectTools(request: string, tools: readonly DiscoverableTool[], policy: PolicyState): Selection {
  const groups = groupsFor(policy);
  const selector = normalizeSelector(request);
  const available = tools.filter(
    tool => tool.name !== "tools" && tool.name !== "tool_search" && toolPolicy(policy, tool.name).access !== "disabled",
  );
  const byName = new Map(available.map(tool => [tool.name, tool]));
  const expand = (name: string): Selection => ({
    names: [...new Set(groups[name].tools)].filter(tool => byName.has(tool)),
    suggestions: [],
  });

  const qualified = /^(tool|group):(.+)$/i.exec(request.trim());
  if (qualified) {
    const name = qualified[2];
    if (qualified[1].toLowerCase() === "tool") return { names: byName.has(name) ? [name] : [], suggestions: [] };
    return Object.hasOwn(groups, name) ? expand(name) : { names: [], suggestions: [] };
  }

  const exact = available.filter(tool => normalizeSelector(tool.name) === selector);
  const exactGroups = Object.keys(groups).filter(name => normalizeSelector(name) === selector);
  if (exact.length + exactGroups.length > 1) {
    return {
      names: [],
      suggestions: [],
      reason: "Ambiguous tool/group identity; use tool:<canonical name> or group:<canonical name>.",
    };
  }
  if (exact.length) return { names: [exact[0].name], suggestions: [] };
  if (exactGroups.length) return expand(exactGroups[0]);

  const eligible = available.filter(tool => toolPolicy(policy, tool.name).access === "on-demand");
  const words = selector.split(/[^a-z0-9_.:-]+/);
  const named = eligible.filter(tool => words.includes(normalizeSelector(tool.name)));

  const suggestion = (tool: DiscoverableTool) => {
    const entry = toolPolicy(policy, tool.name);
    const fallbackText = isTrustedToolSource(tool, policy)
      ? tool.description.trim()
      : tool.description.trim().split(/\r?\n/)[0]?.trim() ?? "";
    return {
      name: tool.name,
      useWhen: entry.useWhen ?? entry.description ?? fallbackText,
      ...(entry.notWhen !== undefined ? { notWhen: entry.notWhen } : {}),
    };
  };

  if (named.length === 1) return { names: [named[0].name], suggestions: [] };
  if (named.length > 1) return { names: [], suggestions: named.slice(0, 3).map(suggestion) };

  // Additive BM25 indexing: name (both raw and _/- split) + useWhen + notWhen + description + parameter property names.
  // Adding a concise useWhen enriches discovery rather than erasing tool.description.
  const documents = eligible.map(tool => {
    const entry = toolPolicy(policy, tool.name);
    const indexText = [
      tool.name,
      tool.name.replace(/[_-]+/g, " "),
      entry.useWhen ?? "",
      entry.notWhen ?? "",
      entry.description ?? "",
      tool.description,
      parameterPropertyTerms(tool.parameters),
    ].join(" ");
    return { tool, words: terms(indexText) };
  });

  const query = [...new Set(terms(request))];
  const average = Math.max(1, documents.reduce((sum, doc) => sum + doc.words.length, 0) / (documents.length || 1));
  const frequency = new Map(query.map(term => [term, documents.filter(doc => doc.words.includes(term)).length]));

  const ranked = documents
    .map(doc => {
      let score = 0;
      for (const term of query) {
        const count = doc.words.filter(word => word === term).length;
        const containing = frequency.get(term) ?? 0;
        if (count) {
          score +=
            (Math.log(1 + (documents.length - containing + 0.5) / (containing + 0.5)) * count * 2.2) /
            (count + 1.2 * (0.25 + (0.75 * doc.words.length) / average));
        }
      }
      return { tool: doc.tool, score };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));

  const [first, second] = ranked;
  const firstEntry = first ? toolPolicy(policy, first.tool.name) : undefined;
  const curated = Boolean(
    first && firstEntry && (firstEntry.useWhen || firstEntry.description || isTrustedToolSource(first.tool, policy)),
  );
  if (first && curated && first.score >= 1.5 && (!second || first.score / second.score >= 1.8)) {
    return { names: [first.tool.name], suggestions: [] };
  }
  return { names: [], suggestions: ranked.slice(0, 3).map(item => suggestion(item.tool)) };
}

function orderComparator(orderList: readonly string[]) {
  const rank = new Map(orderList.map((name, idx) => [name, idx]));
  return (a: string, b: string): number => {
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.localeCompare(b);
  };
}

/**
 * Deterministic, epoch-stable description for the single `tools` control.
 * Collapses un-overridden `mcp__<server>__*` tools into one line per server,
 * excludes `disabled`/`only-name`/`unlisted`, and avoids internal route jargon.
 */
export function buildControlDescription(options: ControlDescriptionOptions): string {
  const { tools, baselineActive, policy } = options;
  const globalLayer = policy.layers.find(l => l.scope === "global");
  const orderList = policy.layers.flatMap(l => l.policy.order);
  const cmp = orderComparator(orderList);

  const intro = options.intro ?? globalLayer?.policy.controlIntro ?? DEFAULT_CONTROL_INTRO;
  const showActive = options.showActiveTools ?? globalLayer?.policy.showActiveToolsInManifest ?? true;
  const showDiscoverable = options.showDiscoverableTools ?? globalLayer?.policy.showHiddenToolsInManifest ?? true;

  const baselineSet = new Set(baselineActive);
  const activeNames = [...new Set(baselineActive)]
    .filter(name => {
      if (name === "tools" || name === "tool_search") return false;
      const entry = toolPolicy(policy, name);
      return entry.access !== "disabled" && !entry.unlisted;
    })
    .sort(cmp);

  const discoverable = tools.filter(tool => {
    if (tool.name === "tools" || tool.name === "tool_search") return false;
    if (baselineSet.has(tool.name)) return false;
    const entry = toolPolicy(policy, tool.name);
    return entry.access === "on-demand" && !entry.unlisted;
  });

  const individualLines: { key: string; line: string }[] = [];
  const mcpGroups = new Map<string, DiscoverableTool[]>();

  for (const tool of discoverable) {
    const mcpMatch = /^mcp__(.+?)__/.exec(tool.name);
    if (mcpMatch && !hasExactDiscoveryOverride(policy, tool.name)) {
      const serverName = tool.namespace?.name
        ? (tool.namespace.name.startsWith("mcp__") ? tool.namespace.name : `mcp__${tool.namespace.name}`)
        : `mcp__${mcpMatch[1]}`;
      const list = mcpGroups.get(serverName) ?? [];
      list.push(tool);
      mcpGroups.set(serverName, list);
      continue;
    }
    const text = effectiveDiscoveryText(tool, policy).replace(/\s*\n\s*/g, " ").trim();
    individualLines.push({ key: tool.name, line: `  ${tool.name}: ${text}` });
  }

  for (const [serverKey, groupTools] of mcpGroups.entries()) {
    const sortedMembers = [...groupTools].sort((a, b) => a.name.localeCompare(b.name));
    const nsDesc = sortedMembers.find(t => t.namespace?.description?.trim())?.namespace?.description?.trim();
    const serverPrefix = `${serverKey}__`;
    const sample = sortedMembers
      .slice(0, 3)
      .map(t => (t.name.startsWith(serverPrefix) ? t.name.slice(serverPrefix.length) : t.name))
      .join(", ");
    const summary = nsDesc || `e.g. ${sample}`;
    individualLines.push({
      key: serverKey,
      line: `  ${serverKey} (${sortedMembers.length} tools): ${summary} — request an exact tool name, server pattern, or capability`,
    });
  }

  individualLines.sort((a, b) => cmp(a.key, b.key));

  const groups = groupsFor(policy);
  const groupKeys = Object.keys(groups).sort((a, b) => a.localeCompare(b));

  const parts: string[] = [intro];
  if (showActive && activeNames.length) {
    parts.push(`Already directly enabled and callable: ${activeNames.join(", ")}.`);
  }
  if (showDiscoverable && individualLines.length) {
    parts.push(`Additional tools available on demand:\n${individualLines.map(item => item.line).join("\n")}`);
  }
  if (groupKeys.length) {
    const groupLines = groupKeys.map(name => {
      const group = groups[name];
      const desc = group.useWhen?.trim() || "Configured tool group.";
      const notWhen = group.notWhen?.trim() ? ` (avoid when: ${group.notWhen.trim()})` : "";
      return `  ${name}: ${desc}${notWhen}`;
    });
    parts.push(`Available groups (request by exact group name; members enable together):\n${groupLines.join("\n")}`);
  }

  parts.push([
    "Tools already listed as directly enabled are ordinary tools—call them directly by exact name.",
    "Call `tools({ request })` with an exact tool name, an exact group name, or a concise capability description to enable and inspect full parameter contracts.",
    "When `tools({ request })` enables a tool that is not directly in your tool declarations, execute it with `tools({ request: \"<exact tool name>\", arguments: { ... } })` (or via `codemode` `await tools.<name>(...)` when batching). If you already know one exact tool's complete parameters, you may pass `{ request: \"<exact tool name>\", arguments: { ... } }` directly.",
  ].join("\n"));

  return parts.join("\n\n");
}
