import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  groupsFor,
  loadPolicy,
  matchesPattern,
  parsePolicy,
  parsePolicyText,
  resolveConfiguredRoute,
  saveToolAccessUpdates,
  syncNewToolsAtSessionStart,
  toolPolicy,
  withPolicyLock,
  type PolicyState,
} from "./extensions/policy.ts";
import {
  buildControlDescription,
  effectiveDiscoveryText,
  isTrustedToolSource,
  selectTools,
} from "./extensions/discovery.ts";
import {
  cycleDensity,
  renderToolsCall,
  renderToolsResult,
  resetDisplayDensityForTests,
} from "./extensions/render.ts";
import {
  ToolsManagerModel,
  wrapAutocompleteProviderWithHashToolSupport,
} from "./extensions/manager.ts";

const state = (...texts: string[]): PolicyState => ({ layers: texts.map((text, i) => ({ scope: i === 0 ? "global" : "project", path: `layer-${i}`, text, policy: parsePolicyText(text) })) });
const tools = [
  { name: "read", description: "Read files" },
  { name: "web_search", description: "Search public pages" },
  { name: "web_fetch", description: "Read a known page" },
  { name: "hidden_exact", description: "SPECIAL SECRET SEARCH TERMS" },
  { name: "denied", description: "SPECIAL SECRET SEARCH TERMS" },
  { name: "tools", description: "Find tools" },
  { name: "tool_search", description: "Find tools" },
];
const base = `defaults: { access: on-demand }
tools:
  read: { access: always }
  hidden_exact: { access: only-name }
  denied: { access: disabled }
groups:
  web: { tools: [web_search, web_fetch, web_search, denied, not_installed], useWhen: discover sources, notWhen: local files }
  read: { tools: [web_fetch] }
  research: { tools: [web_search, hidden_exact] }
`;

test("all four access values and absent defaults are explicit, without legacy interpretation", () => {
  for (const access of ["always", "on-demand", "only-name", "disabled"] as const) {
    assert.equal(toolPolicy(state(`defaults: { access: ${access} }`), "anything").access, access);
  }
  assert.equal(toolPolicy(state(""), "anything").access, "on-demand");
  const legacy = parsePolicy({ policy: { startup: ["read"] } });
  assert.equal(legacy.isLegacyShape, true);
  assert.equal(legacy.tools.read.access, "always");
  const unknownLegacy = parsePolicy({ policy: { startup: ["read"], unknownTier: ["read"] } });
  assert.equal(unknownLegacy.tools.read.access, "always");
  assert.ok(unknownLegacy.warnings?.some(w => /unknownTier/.test(w)));
  const unknownToolKey = parsePolicy({ tools: { read: { access: "always", show: "always" } } });
  assert.equal(unknownToolKey.tools.read.access, "always");
  assert.ok(unknownToolKey.warnings?.some(w => /show/.test(w)));
  const unknownRootKey = parsePolicy({ customFutureKnob: true, tools: { read: { access: "always" } } });
  assert.equal(unknownRootKey.tools.read.access, "always");
  assert.ok(unknownRootKey.warnings?.some(w => /customFutureKnob/.test(w)));
});

test("global/project inheritance is per field, with exact overrides after server patterns", () => {
  const policy = state(`defaults: { access: only-name }
tools:
  'mcp__server__*': { access: disabled, useWhen: source guidance, notWhen: unrelated work }
  mcp__server__read: { access: always, description: effective description, promptSnippet: effective snippet, promptGuidelines: [effective guideline], label: friendly }
`, `tools:
  'mcp__server__*': { access: on-demand }
  mcp__server__read: { useWhen: project guidance }
`);
  assert.deepEqual(toolPolicy(policy, "mcp__server__read"), {
    access: "on-demand", useWhen: "project guidance", notWhen: "unrelated work", description: "effective description", promptSnippet: "effective snippet", promptGuidelines: ["effective guideline"], label: "friendly",
  });
  assert.equal(toolPolicy(policy, "mcp__server__other").access, "on-demand");
  assert.equal(toolPolicy(policy, "other").access, "only-name");
  assert.equal(toolPolicy(state("defaults: { access: disabled }", "defaults: { access: always }"), "other").access, "disabled");
});

test("project defaults cannot reopen inherited denials or replace the global fallback", () => {
  const global = "defaults: { access: only-name }\ntools: { read: { access: disabled }, 'mcp__server__*': { access: disabled } }\n";
  const project = "defaults: { access: on-demand }\ntools: { mcp__server__read: { useWhen: project guidance } }\n";
  const policy = state(global, project);
  assert.equal(toolPolicy(policy, "read").access, "disabled");
  assert.equal(toolPolicy(policy, "mcp__server__read").access, "disabled");
  assert.equal(toolPolicy(policy, "unlisted").access, "only-name");
  assert.equal(toolPolicy(state(global, "tools: { read: { access: on-demand } }"), "read").access, "on-demand");
  assert.equal(toolPolicy(state(global, "tools: { 'mcp__server__*': { access: on-demand } }"), "mcp__server__read").access, "on-demand");
});

test("pattern specificity does not depend on authored order; metacharacters remain literal", () => {
  const entries = ["  '*': { access: disabled }", "  'mcp__server__*': { access: only-name }", "  mcp__server__read: { access: always }"];
  for (const lines of [entries, [...entries].reverse()]) assert.equal(toolPolicy(state(`tools:\n${lines.join("\n")}\n`), "mcp__server__read").access, "always");
  assert(matchesPattern("mcp.a+[b]__*", "mcp.a+[b]__read"));
  assert(!matchesPattern("mcp.a+[b]__*", "mcpXaaab__read"));
  assert(!matchesPattern("mcp__server__*", "other_mcp__server__read"));
});

test("malformed permission or structure fails closed and parser diagnostics never echo values", () => {
  const secret = "private-sentinel-do-not-echo";
  for (const text of [
    "null", "defaults: null", "tools: null", "groups: null",
    `defaults: { access: ${secret} }`, "defaults: []", "tools: []", "groups: []",
    `tools: { read: { access: ${secret} } }`, "tools: { read: always }",
    "tools: { read: { promptGuidelines: string } }", "groups: { bad: { tools: [null] } }",
    "groups: { bad: { tools: [''] } }", "diagnostics: yes", "tools: {read: {}, read: {}}", `[${secret}`,
  ]) assert.throws(() => parsePolicyText(text), error => error instanceof Error && !error.message.includes(secret));
  const invalid = { ...state(base), error: "invalid" };
  assert.equal(toolPolicy(invalid, "read").access, "disabled");
  assert.deepEqual(groupsFor(invalid), {});
  assert.deepEqual(selectTools("research", tools, invalid).names, []);
});

test("loading does not create or change any files; untrusted project content is not consumed", () => {
  const dir = mkdtempSync(join(tmpdir(), "tooltap-policy-"));
  const agent = join(dir, "agent"), project = join(dir, "project");
  mkdirSync(agent); mkdirSync(join(project, ".pi"), { recursive: true });
  const globalPath = join(agent, "tool.yaml"), projectPath = join(project, ".pi", "tool.yaml");
  try {
    assert.deepEqual(loadPolicy(agent, project, true), { layers: [] });
    assert.deepEqual(readdirSync(agent), []);
    const globalText = "# handwritten\r\ndefaults: { access: disabled }\r\n";
    writeFileSync(globalPath, globalText);
    writeFileSync(projectPath, "INVALID: [private-sentinel");
    assert.equal(toolPolicy(loadPolicy(agent, project, false), "read").access, "disabled");
    assert.equal(loadPolicy(agent, project, false).error, undefined);
    assert(loadPolicy(agent, project, true).error);
    writeFileSync(projectPath, "tools: { read: { access: always } }\n");
    assert.equal(toolPolicy(loadPolicy(agent, project, true), "read").access, "always");
    assert.equal(toolPolicy(loadPolicy(agent, project, false), "read").access, "disabled");
    assert.equal(readFileSync(globalPath, "utf8"), globalText);
    assert.equal(readFileSync(projectPath, "utf8"), "tools: { read: { access: always } }\n");
    assert.deepEqual(readdirSync(agent), ["tool.yaml"]);
    rmSync(globalPath); mkdirSync(globalPath);
    assert(loadPolicy(agent, project, true).error, "Unreadable layer must not fall back to permissive project");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("overlapping groups remain separate; a project group overrides instead of merging stale members", () => {
  const policy = state(base, "groups: { web: { tools: [web_fetch], useWhen: project web } }");
  assert.deepEqual(groupsFor(policy).web, { tools: ["web_fetch"], useWhen: "project web" });
  assert.deepEqual(selectTools("web", tools, policy).names, ["web_fetch"]);
  assert.deepEqual(selectTools("research", tools, policy).names, ["web_search", "hidden_exact"]);
  assert.deepEqual(selectTools("web", tools, state(base)).names, ["web_search", "web_fetch"]);
});

test("exact names and groups beat discovery; ambiguity grants nothing and qualification resolves it", () => {
  const policy = state(base);
  assert.deepEqual(selectTools("web_search", tools, policy).names, ["web_search"]);
  assert.deepEqual(selectTools("WEB_SEARCH", tools, policy).names, ["web_search"]);
  assert.deepEqual(selectTools("read", tools, policy).names, []);
  assert.match(selectTools("read", tools, policy).reason!, /Ambiguous/);
  assert.deepEqual(selectTools("tool:read", tools, policy).names, ["read"]);
  assert.deepEqual(selectTools("group:read", tools, policy).names, ["web_fetch"]);
  assert.deepEqual(selectTools("please use web_search", tools, policy).names, ["web_search"]);
  assert.deepEqual(selectTools("use web_search or web_fetch", tools, policy).names, []);
});

test("only-name permits exact selection, not fuzzy discovery; disabled/control names never select", () => {
  const policy = state(base);
  assert.deepEqual(selectTools("hidden_exact", tools, policy).names, ["hidden_exact"]);
  assert.deepEqual(selectTools("tool:hidden_exact", tools, policy).names, ["hidden_exact"]);
  for (const query of ["SPECIAL SECRET SEARCH TERMS", "please use hidden_exact", "denied", "tool:denied", "tool:tools", "tool:tool_search"]) {
    const selection = selectTools(query, tools, policy);
    assert.deepEqual(selection.names, []);
    assert(!selection.suggestions.some(tool => ["hidden_exact", "denied", "tools", "tool_search"].includes(tool.name)));
  }
});

test("prototype-like tool/group names are data, not inherited permissions", () => {
  const policy = state("tools: { __proto__: { access: always } }\ngroups: { constructor: { tools: [__proto__] } }\n");
  assert.equal(toolPolicy(policy, "toString").access, "on-demand");
  assert.equal(toolPolicy(policy, "__proto__").access, "always");
  assert.deepEqual(selectTools("group:constructor", [{ name: "__proto__", description: "safe" }], policy).names, ["__proto__"]);
  assert.deepEqual(selectTools("group:toString", tools, policy).names, []);
});

test("discriminating useWhen permits fuzzy selection; ties and untrusted prose do not", () => {
  const catalog = [
    { name: "alpha", description: "Export lunar weather observations" },
    { name: "beta", description: "Rotate account credentials" },
    { name: "gamma", description: "Read project files" },
    { name: "delta", description: "Render images" },
  ];
  const query = "lunar weather observations";
  const uncurated = selectTools(query, catalog, state(""));
  assert.deepEqual(uncurated.names, []);
  assert.equal(uncurated.suggestions[0].name, "alpha");
  const curated = state("tools: { alpha: { useWhen: Export lunar weather observations, notWhen: terrestrial forecasts } }");
  const before = JSON.stringify(curated);
  assert.deepEqual(selectTools(query, catalog, curated).names, ["alpha"]);
  assert.equal(JSON.stringify(curated), before, "selection never grants or mutates policy");
  const tied = state("tools: { alpha: { useWhen: lunar weather observations, notWhen: terrestrial forecasts }, beta: { useWhen: lunar weather observations } }");
  const result = selectTools(query, catalog, tied);
  assert.deepEqual(result.names, []);
  assert.equal(result.suggestions.find(tool => tool.name === "alpha")?.notWhen, "terrestrial forecasts");
  assert(result.suggestions.length <= 3);
});

test("effective descriptions participate in discovery; trusted-source selection is explicit", () => {
  const catalog = [
    { name: "alpha", description: "Generic function" },
    { name: "beta", description: "Rotate credentials" },
    { name: "gamma", description: "Read files" },
  ];
  const custom = state("tools: { alpha: { description: Export lunar weather observations } }");
  assert.deepEqual(selectTools("lunar weather observations", catalog, custom).names, ["alpha"]);
  const sourced = [{ name: "alpha", description: "Export lunar weather observations", trustedDescription: true }, ...catalog.slice(1)];
  assert.deepEqual(selectTools("lunar weather observations", sourced, state("")).names, ["alpha"]);
  const weak = state("tools: { alpha: { useWhen: moon } }");
  assert.deepEqual(selectTools("moon moon moon moon moon moon moon", catalog.slice(0, 1), weak).names, []);
});

test("a missing global file does not turn project defaults into global defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "tooltap-project-only-"));
  const agent = join(dir, "agent"), project = join(dir, "project");
  mkdirSync(agent); mkdirSync(join(project, ".pi"), { recursive: true });
  const path = join(project, ".pi", "tool.yaml");
  const text = "defaults: { access: always }\ntools: { read: { access: disabled } }\n";
  try {
    writeFileSync(path, text);
    const loaded = loadPolicy(agent, project, true);
    assert.deepEqual(loaded.layers.map(layer => layer.scope), ["project"]);
    assert.equal(toolPolicy(loaded, "read").access, "disabled");
    assert.equal(toolPolicy(loaded, "unlisted").access, "on-demand");
    assert.deepEqual(readdirSync(agent), []);
    assert.equal(readFileSync(path, "utf8"), text);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("legacy policy normalization, precedence, routing specificity, and real host/config tool.yaml files", () => {
  const normalized = parsePolicy({
    policy: {
      core: ["read", "shared_override"],
      startup: ["grep"],
      explicitOnly: ["pi_version", "shared_override"],
      excluded: ["search", "shared_override"],
      unlisted: ["quiet_tool"],
      order: ["read", "grep"],
    },
    groups: {
      "pi-runtime": { description: "Inspect Pi runtime", tools: ["pi_version"] },
      empty_placeholder: null,
    },
    toolOverrides: {
      grep: { manifestBlurb: "Search codebase text", promptGuidelines: ["Prefer grep over rg"] },
    },
    routing: {
      native: ["gpt-^"],
      direct: ["deepseek-^"],
      proxy: ["kimi-k3", "openai-codex/gpt-5.3", "conflict-model"],
    },
    logPayloads: true,
    proxyNormalize: true,
    trustedDescriptionSources: ["extensions/apadron-pi"],
  });
  assert.equal(normalized.isLegacyShape, true);
  assert.equal(normalized.diagnostics, true);
  assert.equal(normalized.tools.read.access, "always");
  assert.equal(normalized.tools.pi_version.access, "only-name");
  assert.equal(normalized.tools.shared_override.access, "disabled", "excluded must win over explicitOnly/core");
  assert.equal(normalized.tools.quiet_tool.unlisted, true);
  assert.equal(normalized.tools.grep.useWhen, "Search codebase text");
  assert.deepEqual(normalized.groups["pi-runtime"], { tools: ["pi_version"], useWhen: "Inspect Pi runtime" });
  assert.equal("empty_placeholder" in normalized.groups, false);

  const pState: PolicyState = {
    layers: [{
      scope: "global",
      path: "<mem>",
      text: "",
      policy: parsePolicy({
        routing: {
          native: ["gpt-^", "conflict-model"],
          gateway: ["openai/gpt-5-mini", "conflict-model"],
          proxy: ["kimi-k3"],
        },
      }),
    }],
  };
  assert.equal(resolveConfiguredRoute(pState, { provider: "openai", id: "gpt-5.4" }), "native");
  assert.equal(resolveConfiguredRoute(pState, { provider: "openai", id: "gpt-5-mini" }), "gateway");
  assert.equal(resolveConfiguredRoute(pState, { provider: "moonshot", id: "kimi-k3" }), "gateway");
  assert.equal(resolveConfiguredRoute(pState, { provider: "unknown", id: "other" }), undefined);
  const warnings: string[] = [];
  assert.equal(resolveConfiguredRoute(pState, { provider: "any", id: "conflict-model" }, warnings), "gateway");
  assert.equal(warnings.length, 1);

  // in-memory override in loadPolicy touches no disk
  const overrideLoaded = loadPolicy("/nonexistent-agent", "/nonexistent-cwd", false, { policy: { core: ["read"] } });
  assert.equal(overrideLoaded.error, undefined);
  assert.equal(toolPolicy(overrideLoaded, "read").access, "always");

  // Read-only verification against real repo config/tool.yaml
  const repoConfigPath = resolve(import.meta.dirname, "../../config/tool.yaml");
  const repoConfig = parsePolicyText(readFileSync(repoConfigPath, "utf8"));
  assert.equal(repoConfig.isLegacyShape, true);
  assert.equal(repoConfig.diagnostics, false, "logPayloads must default to false to avoid per-turn full-payload cloning");
  assert.equal(repoConfig.tools.read.access, "always");
  for (const coupled of [
    "context7",
    "compress",
    "search_context",
    "decompress",
    "acp_status",
    "subagent",
    "subagent_send",
    "subagent_stop",
    "subagent_resume",
  ]) {
    assert.equal(repoConfig.tools[coupled]?.access, "always", `${coupled} must be in startup coupled workflow set`);
  }
  assert.equal(repoConfig.tools.caller_ping?.access, "always", "caller_ping must be in core so child subagents injected at startup can always call it directly");
  assert.equal(repoConfig.tools.subagent_done?.access, "always", "subagent_done must be in core so child subagents injected at startup can always call it directly");
  assert.ok(repoConfig.order.includes("subagent_done"), "policy.order must include subagent_done");
  assert.ok(repoConfig.order.includes("caller_ping"), "policy.order must include caller_ping");
  assert.deepEqual(repoConfig.groups["library-docs"]?.tools, ["context7"]);
  for (const verb of ["subagent", "subagent_send", "subagent_stop", "subagent_resume", "subagent_interrupt", "subagent_cancel", "subagents_list", "worktree_list", "worktree_remove"]) {
    assert.ok(repoConfig.groups.orchestration?.tools.includes(verb), `groups.orchestration must include ${verb}`);
  }
  for (const blurbTool of ["subagent_send", "subagent_stop", "subagent_resume", "subagent_cancel", "worktree_list", "worktree_remove"]) {
    assert.ok(repoConfig.tools[blurbTool]?.useWhen, `toolOverrides must include manifestBlurb for ${blurbTool}`);
  }
  assert.equal(repoConfig.tools.bash?.description, undefined, "config/tool.yaml must not override extensions/shell bash.description");
  assert.ok(repoConfig.tools.bash?.useWhen, "config/tool.yaml toolOverrides.bash must preserve manifestBlurb");
  assert.equal(repoConfig.tools.pi_version.access, "only-name");
  assert.equal(repoConfig.tools.search.access, "disabled");
  assert.equal(repoConfig.trustedDescriptionSources.includes("extensions/apadron-pi"), false, "trustedDescriptionSources must not include maintainer-specific extensions/apadron-pi");
  for (const src of ["@alehdezp/", "extensions/codeweave-pi", "extensions/websift", "extensions/shell", "extensions/guidepin", "extensions/draft-lift"]) {
    assert.ok(repoConfig.trustedDescriptionSources.includes(src), `trustedDescriptionSources must include ${src}`);
  }
  assert.equal(repoConfig.tools.lsp_validate?.access, "always", "v8 promotes lsp_validate({}) to always for immediate 1-hop post-edit verification");
  for (const specialist of ["web_search_exa", "web_search_x", "web_search_tavily", "web_answer_exa", "web_answer_linkup"]) {
    assert.equal(repoConfig.tools[specialist]?.unlisted, true, `${specialist} must be unlisted in config/tool.yaml`);
  }
  if (repoConfig.tools.herdr_workflow?.useWhen) {
    assert.equal(repoConfig.tools.herdr_workflow.useWhen.includes("Herdr"), true);
  }
  if (repoConfig.groups["pi-runtime"]?.useWhen) {
    assert.equal(repoConfig.groups["pi-runtime"].useWhen.includes("Pi version"), true);
  }
  const repoState: PolicyState = { layers: [{ scope: "global", path: repoConfigPath, text: "", policy: repoConfig }] };
  assert.equal(resolveConfiguredRoute(repoState, { provider: "custom-gateway", id: "gemini-4-neon" }), "gateway");
  assert.equal(resolveConfiguredRoute(repoState, { provider: "openai", id: "gpt-5.6" }), "native");
  assert.equal(resolveConfiguredRoute(repoState, { provider: "moonshot", id: "kimi-k3" }), "gateway");
  assert.equal(resolveConfiguredRoute(repoState, { provider: "anthropic", id: "claude-sonnet-4-6" }), "gateway");
});

test("discovery restores trustedDescriptionSources, full multi-line Pro: examples, additive BM25, and MCP collapse", () => {
  const policy = state(`trustedDescriptionSources: [extensions/apadron-pi, "@alehdezp/", extensions/websift]
tools:
  read: { access: always }
  only_name_tool: { access: only-name }
  disabled_tool: { access: disabled }
  unlisted_tool: { access: on-demand, unlisted: true }
  enrich_tool: { access: on-demand, useWhen: Search project docs }
  mcp__tinyfish__special: { access: on-demand, useWhen: Special browser override for auth flows }
groups:
  pi-runtime: { tools: [only_name_tool], useWhen: Pi version and diagnostics }
`);
  const trustedTool = {
    name: "web_search",
    description: "Find public web leads.\nPro: web_search({ query: 'Sessa 2604', freshness: 'month' })\nUse web_fetch for known URLs.",
    sourceInfo: { source: "extensions/apadron-pi", scope: "user" },
  };
  const untrustedTool = {
    name: "foreign_tool",
    description: "First line summary.\nSecond line with extra prose.",
    sourceInfo: { source: "npm:foreign", scope: "user" },
  };
  const scopedTrusted = {
    name: "context7",
    description: "Retrieve library documentation.\nPro: context7({ library: 'zod', query: 'email' })",
    sourceInfo: { source: "npm:@alehdezp/websift", scope: "user" },
  };
  const directScopedTrusted = {
    name: "websift_direct",
    description: "Direct scoped package.\nPro: direct()",
    sourceInfo: { source: "@alehdezp/codeweave-pi", scope: "user" },
  };
  const spoofedPrefix = {
    name: "spoofed_tool",
    description: "First line.\nSecond line.",
    sourceInfo: { source: "@alehdezp-evil/pkg", scope: "user" },
  };
  assert.equal(isTrustedToolSource(trustedTool, policy), true);
  assert.equal(isTrustedToolSource(scopedTrusted, policy), true);
  assert.equal(isTrustedToolSource(directScopedTrusted, policy), true);
  assert.equal(isTrustedToolSource(spoofedPrefix, policy), false);
  assert.equal(isTrustedToolSource(untrustedTool, policy), false);
  assert.match(effectiveDiscoveryText(trustedTool, policy), /Pro: web_search/);
  assert.match(effectiveDiscoveryText(scopedTrusted, policy), /Pro: context7/);
  assert.equal(effectiveDiscoveryText(untrustedTool, policy), "First line summary.");

  // Additive BM25: concise useWhen enriches rather than erasing description + parameter property names
  const enrichedCatalog = [
    {
      name: "enrich_tool",
      description: "Query semantic vector index over markdown architecture guides.",
      parameters: { type: "object", properties: { vault_selector: { type: "string" } } },
      sourceInfo: { source: "extensions/apadron-pi" },
    },
    { name: "other_tool", description: "Manage timers", sourceInfo: { source: "extensions/apadron-pi" } },
    { name: "third_tool", description: "Format code files", sourceInfo: { source: "extensions/apadron-pi" } },
    { name: "fourth_tool", description: "Render preview charts", sourceInfo: { source: "extensions/apadron-pi" } },
  ];
  assert.deepEqual(selectTools("semantic vector architecture", enrichedCatalog, policy).names, ["enrich_tool"]);
  assert.deepEqual(selectTools("vault selector", enrichedCatalog, policy).names, ["enrich_tool"]);

  // Build 38 un-overridden mcp__tinyfish__* tools + 1 overridden mcp__tinyfish__special
  const mcpTools = Array.from({ length: 38 }, (_, i) => ({
    name: `mcp__tinyfish__op_${String(i + 1).padStart(2, "0")}`,
    description: `TinyFish operation ${i + 1}`,
    namespace: { name: "tinyfish", description: "Browser automation and web scraping server" },
  }));
  const allTools = [
    { name: "read", description: "Read files" },
    { name: "only_name_tool", description: "Secret only-name tool" },
    { name: "disabled_tool", description: "Disabled tool" },
    { name: "unlisted_tool", description: "Unlisted tool" },
    { name: "tools", description: "Control" },
    { name: "tool_search", description: "Legacy control" },
    trustedTool,
    { name: "mcp__tinyfish__special", description: "Raw tinyfish special" },
    ...mcpTools,
  ];
  const desc1 = buildControlDescription({ tools: allTools, baselineActive: ["read"], policy });
  const desc2 = buildControlDescription({ tools: [...allTools].reverse(), baselineActive: ["read"], policy });
  assert.equal(desc1, desc2, "buildControlDescription must be deterministic regardless of input tool order");
  assert.match(desc1, /Already directly enabled and callable: read\./);
  assert.match(desc1, /mcp__tinyfish \(38 tools\): Browser automation and web scraping server — request an exact tool name, server pattern, or capability/);
  assert.match(desc1, /mcp__tinyfish__special: Special browser override for auth flows/);
  assert.match(desc1, /Pro: web_search/);
  assert.doesNotMatch(desc1, /only_name_tool:/);
  assert.doesNotMatch(desc1, /disabled_tool/);
  assert.doesNotMatch(desc1, /unlisted_tool/);
  assert.doesNotMatch(desc1, /\b(proxy|gateway|epoch|hiddenDeclarations)\b/i);
});

test("syncNewToolsAtSessionStart and saveToolAccessUpdates preserve bytes, comments, CRLF, patterns, and legacy files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tooltap-sync-"));
  const agent = join(dir, "agent");
  const project = join(dir, "project");
  mkdirSync(agent);
  mkdirSync(join(project, ".pi"), { recursive: true });
  try {
    const globalPath = join(agent, "tool.yaml");
    const projectPath = join(project, ".pi", "tool.yaml");
    const globalInitial = "# global header\r\ndefaults: { access: on-demand }\r\ntools:\r\n  # keep comment\r\n  read: { access: always }\r\n  'mcp__srv__*': { access: disabled }\r\n";
    writeFileSync(globalPath, globalInitial);
    const loaded = loadPolicy(agent, project, true);

    const syncRes = await syncNewToolsAtSessionStart(agent, project, true, loaded, [
      { name: "read", sourceInfo: { scope: "user" } },
      { name: "mcp__srv__open", sourceInfo: { scope: "user" } },
      { name: "fresh_user_tool", sourceInfo: { scope: "user" } },
      { name: "fresh_project_tool", sourceInfo: { scope: "project" } },
      { name: "temp_tool", sourceInfo: { scope: "temporary" } },
      { name: "unscoped_tool" },
      { name: "tools", sourceInfo: { scope: "user" } },
      { name: "tool_search", sourceInfo: { scope: "user" } },
    ]);
    assert.deepEqual(syncRes.addedGlobal, ["fresh_user_tool"]);
    assert.deepEqual(syncRes.addedProject, ["fresh_project_tool"]);
    const globalAfter = readFileSync(globalPath, "utf8");
    assert(globalAfter.includes("# global header\r\n"));
    assert(globalAfter.includes("# keep comment\r\n"));
    assert(globalAfter.includes("fresh_user_tool: { access: on-demand }"));
    assert(!globalAfter.includes("mcp__srv__open"));
    assert(!globalAfter.includes("temp_tool"));
    assert(!globalAfter.includes("unscoped_tool"));

    // Save updates + removals
    const saveRes = await saveToolAccessUpdates(globalPath, [
      { name: "fresh_user_tool", access: "disabled" },
      { name: "read", remove: true },
    ]);
    assert.equal(saveRes.ok, true);
    const afterSave = readFileSync(globalPath, "utf8");
    assert(afterSave.includes("fresh_user_tool: { access: disabled }"));
    assert(!afterSave.includes("read:"));
    assert(afterSave.includes("# keep comment\r\n"));

    // Legacy policy: file must never be auto-appended
    const legacyDir = join(dir, "legacy");
    mkdirSync(legacyDir);
    const legacyPath = join(legacyDir, "tool.yaml");
    const legacyContent = "policy:\n  core: [read]\n";
    writeFileSync(legacyPath, legacyContent);
    const legacyState = loadPolicy(legacyDir, project, false);
    const legacySync = await syncNewToolsAtSessionStart(legacyDir, project, false, legacyState, [
      { name: "new_tool", sourceInfo: { scope: "user" } },
    ]);
    assert.equal(legacySync.skippedLegacyGlobal, true);
    assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

    // Untrusted project must never be written
    const untrustedProject = join(dir, "untrusted");
    mkdirSync(join(untrustedProject, ".pi"), { recursive: true });
    await syncNewToolsAtSessionStart(agent, untrustedProject, false, loadPolicy(agent, untrustedProject, false), [
      { name: "sneaky_tool", sourceInfo: { scope: "project" } },
    ]);
    assert.equal(existsSync(join(untrustedProject, ".pi", "tool.yaml")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("multi-process lock contention never deletes a live owner's lock and recovers dead-PID stale locks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tooltap-lock-"));
  const targetPath = join(dir, "tool.yaml");
  const lockPath = `${targetPath}.lock`;
  writeFileSync(targetPath, "defaults: { access: on-demand }\ntools:\n  read: { access: always }\n");
  const policyUrl = pathToFileURL(resolve(fileURLToPath(new URL("./extensions/policy.ts", import.meta.url)))).href;

  try {
    // 1. Real child process acquires lock and holds it for 250ms
    const holderScript = `
      import { withPolicyLock } from ${JSON.stringify(policyUrl)};
      await withPolicyLock(${JSON.stringify(targetPath)}, async () => {
        process.stdout.write("LOCKED\\n");
        await new Promise(r => setTimeout(r, 250));
      }, { timeoutMs: 2000 });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", holderScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = "";
      child.stdout.on("data", chunk => {
        buf += String(chunk);
        if (buf.includes("LOCKED")) resolveReady();
      });
      child.on("error", rejectReady);
      child.on("exit", code => { if (!buf.includes("LOCKED")) rejectReady(new Error(`child exited ${code}`)); });
    });

    const liveLockBefore = readFileSync(lockPath, "utf8");
    const parsedLive = JSON.parse(liveLockBefore) as { pid: number; token: string };
    assert.equal(parsedLive.pid, child.pid);

    // Contender timing out after 70ms must fail with contention and NEVER unlink live owner's lock
    const contended = await saveToolAccessUpdates(targetPath, [{ name: "read", access: "disabled" }], {
      timeoutMs: 70,
      retryMs: 15,
    });
    assert.equal(contended.ok, false);
    assert.match(contended.error ?? "", /locked/i);
    assert.equal(readFileSync(lockPath, "utf8"), liveLockBefore, "contender must never delete live owner's lock");

    // Auto-sync under contention skips quietly without throwing
    const syncSkipped = await syncNewToolsAtSessionStart(dir, dir, false, loadPolicy(dir, dir, false), [
      { name: "extra", sourceInfo: { scope: "user" } },
    ]);
    assert.equal(syncSkipped.skippedContended, true);

    await new Promise<void>(resolveExit => child.on("exit", () => resolveExit()));
    assert.equal(existsSync(lockPath), false, "owner must release its lock on exit");

    // Contender succeeds once lock is free
    const afterRelease = await saveToolAccessUpdates(targetPath, [{ name: "read", access: "disabled" }]);
    assert.equal(afterRelease.ok, true);
    assert.equal(toolPolicy(loadPolicy(dir, dir, false), "read").access, "disabled");

    // 2. Dead-PID stale lock recovery (spawn an exited process to guarantee ESRCH dead PID)
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert(dead.pid && dead.pid > 0);
    writeFileSync(lockPath, JSON.stringify({ pid: dead.pid, token: "dead-token", createdAt: new Date(0).toISOString() }));
    const recovered = await saveToolAccessUpdates(targetPath, [{ name: "read", access: "always" }]);
    assert.equal(recovered.ok, true);
    assert.equal(toolPolicy(loadPolicy(dir, dir, false), "read").access, "always");
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("render module shares live Symbol.for('pi.agent.jeitoDensity.v1') and ToolsManagerModel + #/## autocomplete work headless", async () => {
  // Render density checks
  resetDisplayDensityForTests();
  const ctx = { width: 80, state: {} };
  const card = renderToolsCall({ request: "context7" }, undefined, ctx);
  renderToolsResult(
    { content: [{ type: "text", text: Array.from({ length: 25 }, (_, i) => `row ${i + 1}`).join("\n") }], details: { enabled: ["context7"] } },
    { width: 80 },
    undefined,
    ctx,
  );
  assert.equal(card.render(80).length, 1, "ultra density renders 1 line");
  cycleDensity(); // condensed
  assert.equal(card.render(80).length, 8, "condensed density uses 8-line budget");
  cycleDensity(); // normal
  assert.ok(card.render(80).length > 8 && card.render(80).length <= 30, "normal density reveals more rows");
  resetDisplayDensityForTests();

  // Headless ToolsManagerModel
  const dir = mkdtempSync(join(tmpdir(), "tooltap-mgr-"));
  const agent = join(dir, "agent");
  const project = join(dir, "project");
  mkdirSync(agent);
  mkdirSync(join(project, ".pi"), { recursive: true });
  try {
    writeFileSync(join(agent, "tool.yaml"), "defaults: { access: on-demand }\ntools:\n  read: { access: always }\n  stale_absent: { access: only-name }\n");
    writeFileSync(join(project, ".pi", "tool.yaml"), "tools:\n  web_search: { access: disabled }\n");
    const pState = loadPolicy(agent, project, true);
    const model = new ToolsManagerModel({
      policyState: pState,
      tools: [
        { name: "read", description: "Read files", source: "codeweave-pi", baselineActive: true },
        { name: "web_search", description: "Web search", source: "websift" },
        { name: "bash", description: "Run shell", source: "shell" },
      ],
      agentDir: agent,
      cwd: project,
      trusted: true,
    });

    // Filter checks
    model.setQuery("ext:websift");
    assert.deepEqual(model.filteredRows.map(r => r.name), ["web_search"]);
    model.setQuery("show:absent");
    assert.deepEqual(model.filteredRows.map(r => r.name), ["stale_absent"]);
    model.setQuery("access:always");
    assert.deepEqual(model.filteredRows.map(r => r.name), ["read"]);

    // Cycle Tab on bash: on-demand -> only-name -> disabled -> always
    model.setQuery("bash");
    assert.equal(model.selectedRow?.effectiveAccess, "on-demand");
    assert.equal(model.cycleAccess(), "only-name");
    assert.equal(model.selectedRow?.effectTiming, "immediate");
    assert.equal(model.cycleAccess(), "disabled");
    assert.equal(model.cycleAccess(), "always");
    assert.equal(model.selectedRow?.effectTiming, "next-session");
    assert.equal(model.dirtyCount, 1);

    // Bulk apply skips not-installed (stale_absent)
    model.setQuery("");
    const bulk = model.bulkApplyAccess("only-name");
    assert.deepEqual(bulk.applied.sort(), ["bash", "read", "web_search"]);
    assert.deepEqual(bulk.skippedAbsent, ["stale_absent"]);

    // Scope toggle shows project vs global override
    assert.equal(model.toggleScope(), "project");
    const wsRow = model.allRows.find(r => r.name === "web_search")!;
    assert.equal(wsRow.overrideStatus, "overridden");
    assert.equal(wsRow.inheritedAccess, "only-name");

    // Clear / mark absent for removal (Ctrl+X)
    assert.equal(model.toggleScope(), "global");
    model.clearOrMarkRemove("stale_absent");
    assert.match(model.pendingSummary().summaryText, /removal/);

    const saved = await model.save();
    assert.equal(saved.ok, true);
    assert.equal(model.dirtyCount, 0);
    const reloaded = loadPolicy(agent, project, true);
    assert.equal(Object.hasOwn(reloaded.layers[0].policy.tools, "stale_absent"), false);
    assert.equal(toolPolicy(reloaded, "bash").access, "only-name");

    // #group and ##tool autocomplete directly from catalog (no /tool fallback)
    let calledBaseProvider = false;
    const baseProvider = {
      getSuggestions() { calledBaseProvider = true; return null; },
      applyCompletion(lines: string[], line: number, col: number) { return { lines, cursorLine: line, cursorCol: col }; },
    };
    const wrapped = wrapAutocompleteProviderWithHashToolSupport(
      baseProvider,
      () => ({ "web-stack": { tools: ["web_search"], useWhen: "Web research stack" } }),
      () => [
        { name: "web_search", description: "Search web", access: "on-demand" },
        { name: "blocked_tool", description: "Blocked", access: "disabled" },
      ],
      () => new Set<string>(),
    );
    const hashSuggestions = await wrapped.getSuggestions(["check #web"], 0, 10);
    assert.equal(calledBaseProvider, false, "must autocomplete directly from catalog without delegating to /tool");
    assert.deepEqual(hashSuggestions?.items.map(i => i.value), ["web-stack", "web_search"]);
    const toolOnly = await wrapped.getSuggestions(["run ##"], 0, 6);
    assert.deepEqual(toolOnly?.items.map(i => i.value), ["web_search"]);
    const completed = wrapped.applyCompletion(["run ##web"], 0, 9, toolOnly!.items[0], "##web");
    assert.equal(completed.lines[0], "run ##web_search ");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fresh agentDir without tool.yaml loads read-only suite config/tool.yaml with coupled startup workflow tools active on Turn 1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tooltap-suite-fallback-"));
  const agent = join(dir, "agent");
  const project = join(dir, "project");
  mkdirSync(agent, { recursive: true });
  mkdirSync(project, { recursive: true });
  const prevDisable = process.env.TOOLTAP_DISABLE_SUITE_FALLBACK;
  delete process.env.TOOLTAP_DISABLE_SUITE_FALLBACK;
  try {
    // 1. Policy layer loads suite config/tool.yaml read-only and never creates agent/tool.yaml
    const fallbackState = loadPolicy(agent, project, false, undefined, { suiteFallback: true });
    assert.equal(fallbackState.error, undefined);
    assert.equal(fallbackState.layers.length, 1);
    assert.equal(fallbackState.layers[0].scope, "global");
    assert.equal(fallbackState.layers[0].isSuiteDefault, true);
    assert.equal(toolPolicy(fallbackState, "codemode").access, "always");
    assert.equal(toolPolicy(fallbackState, "read").access, "always");
    assert.equal(toolPolicy(fallbackState, "context7").access, "always");
    assert.equal(toolPolicy(fallbackState, "decompress").access, "always");
    assert.equal(toolPolicy(fallbackState, "acp_status").access, "always");
    assert.equal(toolPolicy(fallbackState, "subagent_send").access, "always");
    assert.equal(toolPolicy(fallbackState, "web_answer").access, "on-demand");
    assert.deepEqual(readdirSync(agent), []);

    // 2. TOOLTAP_DISABLE_SUITE_FALLBACK=1 disables the suite fallback cleanly
    process.env.TOOLTAP_DISABLE_SUITE_FALLBACK = "1";
    assert.deepEqual(loadPolicy(agent, project, false, undefined, { suiteFallback: true }), { layers: [] });
    delete process.env.TOOLTAP_DISABLE_SUITE_FALLBACK;

    // 3. Full tooltapExtension startup with zero tool.yaml activates coupled startup tools on Turn 1
    //    without writing a stub tool.yaml to agentDir (even when user-scoped tools are registered).
    const { default: tooltapExtension } = await import("./extensions/index.ts");
    const expectedStartup = [
      "codemode",
      "read",
      "edit",
      "write",
      "grep",
      "refs",
      "ls",
      "find",
      "docs_search",
      "diff",
      "bash",
      "jobs",
      "web_search",
      "web_fetch",
      "context7",
      "compress",
      "search_context",
      "decompress",
      "acp_status",
      "subagent",
      "subagent_send",
      "subagent_stop",
      "subagent_resume",
      "tools",
    ];
    const registry = new Map<string, any>();
    for (const name of expectedStartup.filter(n => n !== "tools")) {
      registry.set(name, {
        name,
        label: name,
        description: `${name} tool`,
        parameters: { type: "object", properties: {} },
        ...(name === "codemode" ? { exposure: "model-only" } : {}),
        sourceInfo: { scope: "user", source: "jeito" },
      });
    }
    for (const extra of ["web_answer", "web_lookup"]) {
      registry.set(extra, {
        name: extra,
        label: extra,
        description: `${extra} on-demand tool`,
        parameters: { type: "object", properties: {} },
        sourceInfo: { scope: "user", source: "jeito" },
      });
    }
    let activeTools: string[] = [];
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const pi: any = {
      on: (event: string, fn: (event: any, ctx: any) => any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), fn]);
        return () => {};
      },
      registerTool: (def: any) => { registry.set(def.name, def); },
      registerCommand() {},
      getAllTools: () => [...registry.values()],
      getActiveTools: () => [...activeTools],
      setActiveTools: (names: string[]) => { activeTools = [...names]; },
      appendEntry() {},
      sendMessage() {},
      events: { on: () => () => {} },
    };

    tooltapExtension(pi, { agentDir: agent, cwd: project, projectTrusted: false });
    const ctx: any = {
      cwd: project,
      hasUI: false,
      model: { provider: "google", api: "google-generative-ai", id: "gemini-4-flash" },
      isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => "fresh-install-session", getBranch: () => [] },
    };
    for (const fn of handlers.get("session_start") ?? []) {
      await fn({ reason: "startup" }, ctx);
    }

    assert.deepEqual(activeTools, expectedStartup);
    assert.equal(activeTools.includes("web_answer"), false, "on-demand tools must remain deferred");
    assert.equal(activeTools.includes("web_lookup"), false, "on-demand tools must remain deferred");
    assert.deepEqual(readdirSync(agent), [], "session_start must stay read-only and never write stub tool.yaml");

    // codemode must not be blocked on Turn 1 tool_call
    for (const fn of handlers.get("tool_call") ?? []) {
      const res = await fn({ toolName: "codemode" }, ctx);
      assert.equal(res?.block, undefined, "codemode must be allowed on Turn 1");
    }
    assert.equal(activeTools.includes("subagent_done"), false, "unregistered subagent_done adds zero parent startup tools");
    assert.equal(activeTools.includes("caller_ping"), false, "unregistered caller_ping adds zero parent startup tools");

    // Child subagent session: when pi-herdr-agents registers subagent_done & caller_ping at startup,
    // both are active on Turn 1 and execute unblocked.
    for (const childTool of ["subagent_done", "caller_ping"]) {
      registry.set(childTool, {
        name: childTool,
        label: childTool,
        description: `Child subagent ${childTool}`,
        parameters: { type: "object", properties: {} },
        sourceInfo: { scope: "user", source: "pi-herdr-agents" },
      });
    }
    for (const fn of handlers.get("session_start") ?? []) {
      await fn({ reason: "startup" }, ctx);
    }
    assert.ok(activeTools.includes("subagent_done"), "child subagent subagent_done must be active on Turn 1");
    assert.ok(activeTools.includes("caller_ping"), "child subagent caller_ping must be active on Turn 1");
    for (const childTool of ["subagent_done", "caller_ping"]) {
      for (const fn of handlers.get("tool_call") ?? []) {
        const res = await fn({ toolName: childTool }, ctx);
        assert.equal(res?.block, undefined, `child subagent ${childTool} must execute unblocked on Turn 1`);
      }
    }
  } finally {
    if (prevDisable === undefined) delete process.env.TOOLTAP_DISABLE_SUITE_FALLBACK;
    else process.env.TOOLTAP_DISABLE_SUITE_FALLBACK = prevDisable;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proxy-injected wire tools absent from pi.getAllTools() execute unblocked unless disabled/excluded; late-registered always tools never mutate mid-epoch tools[]", async () => {
  const { default: tooltapExtension } = await import("./extensions/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "tooltap-wire-late-"));
  const agent = join(dir, "agent");
  const project = join(dir, "project");
  mkdirSync(agent, { recursive: true });
  mkdirSync(project, { recursive: true });
  try {
    const registry = new Map<string, any>();
    registry.set("read", {
      name: "read",
      label: "read",
      description: "Read files",
      parameters: { type: "object", properties: {} },
    });
    registry.set("deferred_tool", {
      name: "deferred_tool",
      label: "deferred_tool",
      description: "On-demand registered tool",
      parameters: { type: "object", properties: {} },
    });

    let activeTools: string[] = [];
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const pi: any = {
      on: (event: string, fn: (event: any, ctx: any) => any) => {
        handlers.set(event, [...(handlers.get(event) ?? []), fn]);
        return () => {};
      },
      registerTool: (def: any) => { registry.set(def.name, def); },
      registerCommand() {},
      getAllTools: () => [...registry.values()],
      getActiveTools: () => [...activeTools],
      setActiveTools: (names: string[]) => { activeTools = [...names]; },
      appendEntry() {},
      sendMessage() {},
      events: { on: () => () => {} },
    };

    tooltapExtension(pi, {
      agentDir: agent,
      cwd: project,
      projectTrusted: false,
      userConfigOverride: {
        defaults: { access: "on-demand" },
        tools: {
          read: { access: "always" },
          READ: { access: "always" },
          late_pre_epoch: { access: "always" },
          late_mid_epoch: { access: "always" },
          excluded_wire: { access: "disabled" },
        },
        routing: { proxy: ["gemini-4^"] },
        notifyOnSessionStart: false,
      },
    });

    const ctx: any = {
      cwd: project,
      hasUI: false,
      model: { provider: "google", api: "google-generative-ai", id: "gemini-4-neon" },
      isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => "wire-late-session", getBranch: () => [] },
    };

    const runToolCall = async (toolName: string) => {
      for (const fn of handlers.get("tool_call") ?? []) {
        const res = await fn({ type: "tool_call", toolName }, ctx);
        if (res?.block) return res;
      }
      return undefined;
    };

    const visibleDeclaredNames = () => {
      const toolsDef = registry.get("tools");
      const declared = activeTools.map(name => registry.get(name)).filter(Boolean);
      const loadout = {
        declared,
        callable: [...registry.values()],
        registered: [...registry.values()],
        getExposure: (name: string) => registry.get(name)?.exposure ?? "direct",
        getNamespace: (name: string) => registry.get(name)?.namespace,
        getPromptGuidelines: () => [],
      };
      const changes = toolsDef.prepareLoadout(loadout);
      const hidden = new Set(changes?.hiddenDeclarations ?? []);
      return declared.filter(t => !hidden.has(t.name)).map(t => t.name);
    };

    for (const fn of handlers.get("session_start") ?? []) {
      await fn({ reason: "startup" }, ctx);
    }

    // (a) Proxy-injected wire tool `compress` absent from pi.getAllTools() executes unblocked
    assert.equal(registry.has("compress"), false);
    assert.equal((await runToolCall("compress"))?.block, undefined, "proxy-injected wire tool `compress` must execute unblocked");
    // Registered on-demand tool is still blocked before enablement
    assert.equal((await runToolCall("deferred_tool"))?.block, true, "registered on-demand tool must remain blocked until enabled");
    // Excluded wire tool absent from pi.getAllTools() is STILL blocked
    assert.equal(registry.has("excluded_wire"), false);
    assert.equal((await runToolCall("excluded_wire"))?.block, true, "disabled/excluded wire tool must still be blocked");

    // Pre-epoch late-registered `always` tool is admitted to baselineDeclared before Turn 1
    pi.registerTool({
      name: "late_pre_epoch",
      label: "late_pre_epoch",
      description: "Pre-epoch always tool",
      parameters: { type: "object", properties: {} },
    });
    for (const fn of handlers.get("before_agent_start") ?? []) {
      await fn({ prompt: "turn 1" }, ctx);
    }
    const turn1Visible = visibleDeclaredNames();
    assert.ok(turn1Visible.includes("late_pre_epoch"), "pre-epoch late-registered always tool should join baselineDeclared");
    assert.equal((await runToolCall("late_pre_epoch"))?.block, undefined);

    // (b) Mid-epoch late-registered `always` tool executes unblocked WITHOUT mutating mid-epoch visible tools[]
    pi.registerTool({
      name: "late_mid_epoch",
      label: "late_mid_epoch",
      description: "Mid-epoch always tool",
      parameters: { type: "object", properties: {} },
    });
    // Even if host appends it to activeTools, prepareLoadout must keep mid-epoch tools[] byte-identical!
    pi.setActiveTools([...activeTools, "late_mid_epoch"]);
    assert.equal((await runToolCall("late_mid_epoch"))?.block, undefined, "mid-epoch late-registered always tool must execute unblocked");
    assert.deepEqual(visibleDeclaredNames(), turn1Visible, "mid-epoch tools[] must stay byte-identical");

    // (c) Late-registered `always` tool that collides with an existing selector is quarantined and STILL blocked
    pi.registerTool({
      name: "READ",
      label: "READ",
      description: "Colliding late tool",
      parameters: { type: "object", properties: {} },
    });
    const quarantined = await runToolCall("READ");
    assert.equal(quarantined?.block, true, "quarantined late-registered always tool must still be blocked");
    assert.match(quarantined?.reason ?? "", /quarantined/i);
    assert.deepEqual(visibleDeclaredNames(), turn1Visible, "quarantined tool must never mutate mid-epoch tools[]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fail-before-fix: mid-epoch /tools always stays blocked until next epoch; mid-epoch defaultActive:false always tool executes via tools() without mutating gateway/native tools[]; /tool & ##marker refresh late registrations", async () => {
  const { default: tooltapExtension } = await import("./extensions/index.ts");

  for (const routeMode of ["gateway", "native"] as const) {
    const dir = mkdtempSync(join(tmpdir(), `tooltap-blockers-${routeMode}-`));
    const agent = join(dir, "agent");
    const project = join(dir, "project");
    mkdirSync(agent, { recursive: true });
    mkdirSync(project, { recursive: true });
    try {
      writeFileSync(
        join(agent, "tool.yaml"),
        [
          "defaults: { access: on-demand }",
          "tools:",
          "  read: { access: always }",
          "  write: { access: always }",
          "  late_inactive: { access: always }",
          "  late_marker_always: { access: always }",
          "  READ: { access: always }",
          "  WRITE: { access: always }",
          routeMode === "native"
            ? "routing:\n  native: [gpt-^]"
            : "routing:\n  proxy: [gemini-4^]",
          "notifyOnSessionStart: false",
        ].join("\n") + "\n",
      );

      const registry = new Map<string, any>();
      const addTool = (name: string, executeImpl?: () => Promise<any>) => {
        registry.set(name, {
          name,
          label: name,
          description: `Tool ${name}`,
          parameters: { type: "object", properties: {} },
          execute: executeImpl ?? (async () => ({ content: [{ type: "text", text: `ok:${name}` }], details: {} })),
        });
      };
      addTool("read");
      addTool("write");
      addTool("deferred_tool");
      addTool("extra_on_demand");

      let activeTools: string[] = [];
      const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
      const commands = new Map<string, any>();
      const entries: Array<{ customType: string; data: any }> = [];
      const pi: any = {
        on: (event: string, fn: (event: any, ctx: any) => any) => {
          handlers.set(event, [...(handlers.get(event) ?? []), fn]);
          return () => {};
        },
        registerTool: (def: any) => { registry.set(def.name, def); },
        registerCommand: (name: string, def: any) => { commands.set(name, def); },
        getAllTools: () => [...registry.values()],
        getActiveTools: () => [...activeTools],
        setActiveTools: (names: string[]) => { activeTools = [...names]; },
        appendEntry: (customType: string, data: any) => { entries.push({ customType, data }); },
        sendMessage() {},
        events: { on: () => () => {} },
      };

      tooltapExtension(pi, {
        agentDir: agent,
        cwd: project,
        projectTrusted: false,
      });

      const model = routeMode === "native"
        ? {
            provider: "openai-codex",
            api: "openai-codex-responses",
            id: "gpt-5.6-luna",
            compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
          }
        : {
            provider: "google",
            api: "google-generative-ai",
            id: "gemini-4-neon",
          };

      const runToolCall = async (toolName: string, parentToolCallId?: string) => {
        for (const fn of handlers.get("tool_call") ?? []) {
          const res = await fn({ type: "tool_call", toolName, parentToolCallId }, ctx);
          if (res?.block) return res;
        }
        return undefined;
      };

      const ctx: any = {
        cwd: project,
        hasUI: false,
        model,
        isProjectTrusted: () => false,
        sessionManager: {
          getSessionId: () => `blockers-${routeMode}`,
          getBranch: () => entries.map(e => ({ type: "custom", customType: e.customType, data: e.data })),
        },
        ui: { notify() {}, setStatus() {} },
        // Simulates real Pi 1.5 executeTool: refuses direct tools that are not in pi.getActiveTools()!
        async executeTool(name: string, args: Record<string, unknown>) {
          const def = registry.get(name);
          if (!def) {
            return { result: { content: [{ type: "text", text: `Tool ${name} not found` }], details: {} }, isError: true };
          }
          if (!activeTools.includes(name)) {
            return { result: { content: [{ type: "text", text: `direct tool is inactive: ${name}` }], details: {} }, isError: true };
          }
          const blocked = await runToolCall(name, "parent-tools");
          if (blocked?.block) {
            return { result: { content: [{ type: "text", text: blocked.reason }], details: {} }, isError: true };
          }
          const res = await def.execute("call-nested", args, undefined, undefined, ctx);
          return { result: res, isError: Boolean(res?.isError) };
        },
      };

      const visibleDeclaredNames = () => {
        const toolsDef = registry.get("tools");
        const declared = activeTools.map(name => registry.get(name)).filter(Boolean);
        const loadout = {
          declared,
          callable: declared,
          registered: [...registry.values()],
          getExposure: (name: string) => registry.get(name)?.exposure ?? "direct",
          getNamespace: (name: string) => registry.get(name)?.namespace,
          getPromptGuidelines: () => [],
        };
        const changes = toolsDef.prepareLoadout(loadout);
        const hidden = new Set(changes?.hiddenDeclarations ?? []);
        return declared.filter(t => !hidden.has(t.name)).map(t => t.name);
      };

      for (const fn of handlers.get("session_start") ?? []) {
        await fn({ reason: "startup" }, ctx);
      }
      for (const fn of handlers.get("before_agent_start") ?? []) {
        await fn({ prompt: "turn 1" }, ctx);
      }
      const turn1Visible = visibleDeclaredNames();

      // Blocker #1: /tools deferred_tool always mid-epoch must NOT bypass tool_call in current epoch
      await commands.get("tools").handler("deferred_tool always", ctx);
      assert.equal(
        (await runToolCall("deferred_tool"))?.block,
        true,
        `${routeMode}: /tools deferred_tool always mid-epoch must remain blocked in tool_call until enabled or next epoch`,
      );
      assert.deepEqual(visibleDeclaredNames(), turn1Visible, `${routeMode}: /tools always must not mutate mid-epoch tools[]`);

      // Blocker #2: mid-epoch late-registered `always` tool with defaultActive:false (NOT in activeTools)
      // must execute cleanly via tools({ request: "late_inactive", arguments: {} }) AND keep tools[] byte-identical
      addTool("late_inactive");
      assert.equal(activeTools.includes("late_inactive"), false, "simulates defaultActive: false");
      const execResult = await registry.get("tools").execute(
        "call-late-inactive",
        { request: "late_inactive", arguments: {} },
        undefined,
        undefined,
        ctx,
      );
      assert.notEqual(
        execResult?.details?.tooltapIsError,
        true,
        `${routeMode}: tools({ request: 'late_inactive', arguments: {} }) must not fail with direct tool is inactive: ${JSON.stringify(execResult?.content)}`,
      );
      assert.equal(execResult?.content?.[0]?.text, "ok:late_inactive");
      assert.ok(activeTools.includes("late_inactive"), `${routeMode}: late_inactive must be added to activeTools`);
      assert.deepEqual(
        visibleDeclaredNames(),
        turn1Visible,
        `${routeMode}: mid-epoch late_inactive must remain in hiddenDeclarations so tools[] stays 100% byte-identical`,
      );
      assert.equal((await runToolCall("late_inactive"))?.block, undefined, `${routeMode}: direct call to late_inactive must also succeed`);

      // Seam: /tool and ##marker must call refreshLateRegisteredTools() before resolving selectors
      addTool("READ"); // collides with `read`
      for (const fn of handlers.get("before_agent_start") ?? []) {
        await fn({ prompt: "please run ##READ now" }, ctx);
      }
      assert.equal(activeTools.includes("READ"), false, `${routeMode}: ##marker must quarantine colliding late tool READ`);
      assert.equal((await runToolCall("READ"))?.block, true, `${routeMode}: colliding late tool READ must stay blocked after ##READ`);

      addTool("WRITE"); // collides with `write`
      await commands.get("tool").handler("WRITE", ctx);
      assert.equal(activeTools.includes("WRITE"), false, `${routeMode}: /tool must quarantine colliding late tool WRITE`);
      assert.equal((await runToolCall("WRITE"))?.block, true, `${routeMode}: colliding late tool WRITE must stay blocked after /tool WRITE`);

      // /tool on a freshly registered mid-epoch defaultActive:false always tool activates it cleanly without mutating tools[]
      addTool("late_marker_always");
      assert.equal(activeTools.includes("late_marker_always"), false);
      await commands.get("tool").handler("late_marker_always", ctx);
      assert.ok(activeTools.includes("late_marker_always"), `${routeMode}: /tool must refresh and activate late_marker_always`);
      assert.deepEqual(visibleDeclaredNames(), turn1Visible, `${routeMode}: late_marker_always must stay hidden mid-epoch`);

      // Enabling an ordinary on-demand tool persists valid v2 state (midEpochLateAlways must NOT corrupt v2 completeness!)
      await registry.get("tools").execute("call-extra", { request: "extra_on_demand" }, undefined, undefined, ctx);
      const latestV2 = [...entries].reverse().find(e => e.customType === "tooltap-enabled-v2")?.data;
      assert.ok(latestV2, "tooltap-enabled-v2 entry must exist");
      for (const name of latestV2.unlocked) {
        assert.ok(
          latestV2.epochBaseline.includes(name) || latestV2.epochLate.includes(name),
          `${routeMode}: persisted v2 unlocked tool ${name} must belong to epochBaseline or epochLate`,
        );
      }

      // Next genuine model epoch promotes late_inactive and deferred_tool (saved as always) into baselineDeclared
      const nextModel = { provider: "anthropic", api: "anthropic-messages", id: "claude-next-epoch" };
      ctx.model = nextModel;
      for (const fn of handlers.get("model_select") ?? []) {
        await fn({ model: nextModel }, ctx);
      }
      const nextEpochVisible = visibleDeclaredNames();
      assert.ok(nextEpochVisible.includes("late_inactive"), `${routeMode}: late_inactive promotes into baseline on next model epoch`);
      assert.ok(nextEpochVisible.includes("deferred_tool"), `${routeMode}: /tools deferred_tool always applies on next model epoch`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("multi-tool comma/semicolon and requests[] batch enablement works in 1 call while preserving gateway tools[] byte-stability and reachesTools", async () => {
  const { default: tooltapExtension } = await import("./extensions/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "tooltap-batch-enable-"));
  const agent = join(dir, "agent");
  const project = join(dir, "project");
  mkdirSync(agent, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(agent, "tool.yaml"),
    [
      "defaults: { access: on-demand }",
      "tools:",
      "  read: { access: always }",
      "  disabled_tool: { access: disabled }",
      "groups:",
      "  pair-group:",
      "    useWhen: Pair group for batch test",
      "    tools: [tool_c, tool_d]",
      "routing:",
      "  gateway: [gemini-^]",
      "",
    ].join("\n"),
  );

  try {
    const handlers = new Map<string, Function[]>();
    const registry = new Map<string, any>();
    let activeTools: string[] = [];

    const addTool = (name: string, description: string, prop: string) => {
      registry.set(name, {
        name,
        label: name,
        description,
        parameters: { type: "object", properties: { [prop]: { type: "string" } }, additionalProperties: false },
        exposure: "direct",
        execute: async () => ({ content: [{ type: "text", text: `ok:${name}` }], details: {} }),
      });
    };
    addTool("read", "Read files.", "path");
    addTool("tool_a", "Alpha tool.", "alphaId");
    addTool("tool_b", "Beta tool.", "betaId");
    addTool("tool_c", "Gamma tool.", "gammaId");
    addTool("tool_d", "Delta tool.", "deltaId");
    addTool("disabled_tool", "Disabled tool.", "noop");

    const pi: any = {
      on: (event: string, fn: Function) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
      registerTool: (def: any) => { registry.set(def.name, def); },
      registerCommand() {},
      getAllTools: () => [...registry.values()],
      getActiveTools: () => [...activeTools],
      setActiveTools: (names: string[]) => { activeTools = [...new Set(names)]; },
      appendEntry() {},
      sendMessage() {},
      events: { on: () => () => {} },
    };

    tooltapExtension(pi, { agentDir: agent, cwd: project, projectTrusted: false });
    const model = { provider: "google", api: "google-generative-ai", id: "gemini-4-neon" };
    const ctx: any = {
      cwd: project,
      hasUI: false,
      model,
      isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => "batch-gw", getBranch: () => [] },
      ui: { notify() {}, setStatus() {} },
      async executeTool(name: string, args: Record<string, unknown>) {
        const def = registry.get(name);
        const res = await def.execute("nested", args, undefined, undefined, ctx);
        return { result: res, isError: Boolean(res?.isError) };
      },
    };

    for (const fn of handlers.get("session_start") ?? []) await fn({ reason: "startup" }, ctx);

    const toolsDef = registry.get("tools");
    const visibleToolsBytes = () => {
      const declared = activeTools.map(name => registry.get(name)).filter(Boolean);
      const changes = toolsDef.prepareLoadout({
        declared,
        callable: declared,
        registered: [...registry.values()],
        getExposure: (name: string) => registry.get(name)?.exposure ?? "direct",
        getNamespace: (name: string) => registry.get(name)?.namespace,
        getPromptGuidelines: () => [],
      });
      const hidden = new Set(changes?.hiddenDeclarations ?? []);
      return JSON.stringify(
        declared
          .filter(t => !hidden.has(t.name))
          .map(t => ({ name: t.name, description: changes?.descriptions?.[t.name] ?? t.description, parameters: t.parameters })),
      );
    };

    const baselineBytes = visibleToolsBytes();
    assert.deepEqual(Object.keys(toolsDef.parameters.properties), ["request", "arguments"]);

    // 1. Comma-separated batch enablement
    assert.deepEqual(toolsDef.reachesTools({ request: "tool_a, tool_b" }), ["tool_a", "tool_b"]);
    const res1 = await toolsDef.execute("c1", { request: "tool_a, tool_b" }, undefined, undefined, ctx);
    assert.deepEqual(res1.details.enabled, ["tool_a", "tool_b"]);
    assert.ok(res1.content[0].text.includes("alphaId") && res1.content[0].text.includes("betaId"));
    assert.equal(visibleToolsBytes(), baselineBytes, "gateway tools[] bytes must remain identical after comma batch");

    // 2. requests[] normalized by prepareArguments (including group expansion)
    const prep2 = toolsDef.prepareArguments({ requests: ["tool_a", "pair-group"] });
    assert.deepEqual(prep2, { request: "tool_a, pair-group" });
    assert.equal(toolsDef.reachesTools({ requests: ["tool_a", "pair-group"] }), "all");
    assert.deepEqual(toolsDef.reachesTools({ requests: ["tool_c", "tool_d"] }), ["tool_c", "tool_d"]);
    const res2 = await toolsDef.execute("c2", prep2, undefined, undefined, ctx);
    assert.deepEqual(res2.details.enabled, ["tool_c", "tool_d"]);
    assert.deepEqual(res2.details.alreadyActive, ["tool_a"]);
    assert.deepEqual(res2.details.groups, ["pair-group"]);
    assert.ok(res2.content[0].text.includes("gammaId") && res2.content[0].text.includes("deltaId"));
    assert.equal(visibleToolsBytes(), baselineBytes, "gateway tools[] bytes must remain identical after requests[] batch");

    // 3. Direct execute with arguments stays strictly single-target
    const res3 = await toolsDef.execute("c3", { request: "tool_a, tool_b", arguments: {} }, undefined, undefined, ctx);
    assert.equal(res3.details.tooltapIsError, true);
    assert.equal(visibleToolsBytes(), baselineBytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
