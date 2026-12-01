import { existsSync, readFileSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve, dirname } from "node:path";
import { homedir } from "node:os";

import type { AutomationPolicyInput } from "./backend-registry.ts";
import { readFriendlyNavigationYaml } from "./navigation-friendly-yaml.ts";
import { DEFAULT_EMBEDDING_PROVIDER, DEFAULT_LLM_PROVIDER } from "./navigation-defaults.ts";
// Re-export for existing importers that expect these from this module.
export { DEFAULT_EMBEDDING_MODEL_OPENAI, DEFAULT_EMBEDDING_MODEL_VOYAGE, DEFAULT_LLM_PROVIDER, DEFAULT_LLM_MODEL_OPENAI, DEFAULT_EMBEDDING_PROVIDER } from "./navigation-defaults.ts";

export type AutomationMode = "auto-local" | "aggressive" | "guided" | "disabled";
export type StopRefreshMode = "off" | "enabled-local-only" | "aggressive";
export type MonorepoMode = "infer-from-query" | "ask-or-infer-from-query" | "ask" | "whole-repo";

export interface OpenAICompatibleProviderConfig {
  baseUrl?: string;
  model?: string;
  apiKeyEnv?: string;
}

export interface NavigationAutomationConfig {
  version: 1;
  automation: {
    mode: AutomationMode;
    autoPrepareOnSessionStart: boolean | "detect-only" | "quick-local";
    autoPrepareOnFirstBroadRequest: boolean;
    autoRefreshOnStop: StopRefreshMode;
    startupAutoPrepareBudgetMs: number;
    startupAutoPrepareActionTimeoutMs: number;
  };
  installs: {
    allowNetworkInstalls: boolean;
    allowedInstallers: string[];
    requireConfirmationForShellPipes: boolean;
  };
  providers: {
    allowCloud: boolean;
    allowed: string[];
    defaultEmbeddingProvider?: string;
    secondaryEmbeddingProvider?: string;
    defaultLLMProvider?: string;
    allowEmbeddings: boolean;
    allowLLM: boolean;
    allowLocalModelDownloads: boolean;
    openaiCompatible?: Record<string, OpenAICompatibleProviderConfig>;
  };
  storage: {
    indexRoot: string;
    projectStateDir: string;
    allowVisibleProjectDirs: boolean;
    allowBackendNativeDirs: boolean;
  };
  scoping: {
    maxAutoFiles: number;
    maxAutoBytes: number;
    monorepoMode: MonorepoMode;
    defaultIgnoresProfile: string;
  };
  backends: Record<string, any>;
}

export interface LoadedAutomationConfig {
  path?: string;
  exists: boolean;
  config: NavigationAutomationConfig;
  diagnostics: string[];
  /** Failed parsing/loading, not a non-fatal in-memory migration notice. */
  loadFailed?: true;
  /** Private provider env vars derived from ~/.pi/agent/navigation.yaml. Never render these values. */
  providerEnv?: Record<string, string>;
}

export interface LoadAutomationConfigOptions {
  path?: string;
  env?: Record<string, string | undefined>;
  home?: string;
}


export const DEFAULT_NAVIGATION_AUTOMATION_CONFIG: NavigationAutomationConfig = {
  version: 1,
  automation: {
    mode: "aggressive",
    autoPrepareOnSessionStart: true,
    autoPrepareOnFirstBroadRequest: true,
    autoRefreshOnStop: "aggressive",
    startupAutoPrepareBudgetMs: 20 * 60_000,
    startupAutoPrepareActionTimeoutMs: 20 * 60_000,
  },
  installs: {
    allowNetworkInstalls: true,
    allowedInstallers: ["pip", "npm", "cargo"],
    requireConfirmationForShellPipes: true,
  },
  providers: {
    // Credentials remain host-owned; missing keys degrade prepared semantic lanes without affecting exact tools.
    allowCloud: true,
    allowed: ["openai", "voyage", "zeroentropy", "openrouter", "google", "anthropic", "openai-compatible", "deepseek", "kimi", "ollama", "sentence-transformers"],
    defaultEmbeddingProvider: "openai",
    secondaryEmbeddingProvider: "voyage",
    defaultLLMProvider: "deepseek",
    allowEmbeddings: true,
    allowLLM: true,
    allowLocalModelDownloads: true,
    openaiCompatible: {
      voyage: { baseUrl: "https://api.voyageai.com/v1", model: "voyage-4-large", apiKeyEnv: "VOYAGE_API_KEY" },
    },
  },
  storage: {
    indexRoot: "~/.pi/navigation/indexes",
    projectStateDir: ".pi/navigation",
    allowVisibleProjectDirs: true,
    allowBackendNativeDirs: true,
  },
  scoping: {
    maxAutoFiles: 50_000,
    maxAutoBytes: 1_000_000_000,
    monorepoMode: "ask-or-infer-from-query",
    defaultIgnoresProfile: "enterprise",
  },
  // Core consent remains host-owned. Only QMD is a prepared backend.
  backends: {
    architecture: {},
    docs: { primary: "qmd", mode: "hybridDocs", embeddings: "auto", embeddingProvider: "auto", aiSummaries: "auto", summarizerProvider: "deepseek", agentStopFreshen: "safe-scoped", maxAutomaticFiles: 300 },
  },
};

// Historical full-stack callers now receive the same Core + QMD baseline.
export const FULL_STACK_NAVIGATION_AUTOMATION_CONFIG: NavigationAutomationConfig = DEFAULT_NAVIGATION_AUTOMATION_CONFIG;

export function defaultAutomationConfigPath(home = homedir()): string {
  return join(home, ".pi", "navigation", "config.json");
}

export function defaultAgentNavigationConfigPath(home = homedir()): string {
  return join(home, ".pi", "agent", "navigation.yaml");
}

export function loadNavigationAutomationConfig(options: LoadAutomationConfigOptions = {}): LoadedAutomationConfig {
  const env = options.env ?? process.env;
  const configPath = options.path ?? env.PI_NAV_AUTOMATION_CONFIG ?? defaultAgentNavigationConfigPath(options.home);
  if (!existsSync(configPath)) {
    return { path: configPath, exists: false, config: expandAutomationConfigPaths(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, options.home), diagnostics: [] };
  }
  try {
    const loaded = readAutomationConfigFile(configPath);
    const merged = expandAutomationConfigPaths(mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, loaded.config), options.home);
    const migrated = migrateObsoleteDocsAutomation(merged);
    const retired = merged.backends.graph !== undefined && merged.backends.graph !== false
      ? ["backends.graph requests retired Graphify; ignored for execution. Existing stores and host configuration are unchanged."] : [];
    const { graph: _retiredGraph, ...activeBackends } = migrated.config.backends;
    return { path: configPath, exists: true, config: { ...migrated.config, backends: activeBackends }, diagnostics: [...loaded.diagnostics, ...migrated.diagnostics, ...retired], providerEnv: loaded.providerEnv };
  } catch (error: any) {
    return {
      path: configPath,
      exists: true,
      config: expandAutomationConfigPaths(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, options.home),
      loadFailed: true,
      diagnostics: [`navigation automation config error: ${configPath}: ${error?.message ?? error}`],
    };
  }

}
function migrateObsoleteDocsAutomation(config: NavigationAutomationConfig): { config: NavigationAutomationConfig; diagnostics: string[] } {
  const docs = config.backends.docs ?? {};
  if (String(docs.mode ?? "") !== "richDocs") return { config, diagnostics: [] };
  const allowed = [...new Set([...(config.providers.allowed ?? []), "zeroentropy", "openrouter"])];
  return {
    config: mergeAutomationConfig(config, {
      providers: { allowed },
      backends: { docs: { primary: "qmd", mode: "hybridDocs", embeddings: "auto", embeddingProvider: "auto", aiSummaries: false } },
    }),
    diagnostics: ["obsolete docs automation mode richDocs migrated in memory to QMD hybridDocs with local-or-ZeroEntropy inference selection"],
  };
}

export function envWithNavigationProviders(loaded: LoadedAutomationConfig, baseEnv: Record<string, string | undefined> = process.env, home = homedir()): Record<string, string | undefined> {
  const merged = { ...baseEnv, ...(loaded.providerEnv ?? {}) };
  return { ...merged, PATH: navigationBackendPath(merged.PATH, home) };
}


function navigationBackendPath(pathValue: string | undefined, home: string): string | undefined {
  if (pathValue === "") return pathValue;
  const candidates = [
    pathValue,
    dirname(process.execPath),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    join(home, ".local", "bin"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, "bin"),
    join(home, ".cargo", "bin"),
    join(home, "go", "bin"),
  ].flatMap(value => String(value ?? "").split(delimiter)).filter(Boolean);
  const unique = [...new Set(candidates)].filter(existsSync);
  return unique.length ? unique.join(delimiter) : pathValue;
}

function firstExisting(...paths: string[]): string | undefined {
  return paths.find(path => existsSync(path));
}

function readAutomationConfigFile(path: string): { config: any; diagnostics: string[]; providerEnv?: Record<string, string> } {
  const text = readFileSync(path, "utf8");
  if (/\.ya?ml$/i.test(path)) return readFriendlyNavigationYaml(text);
  return { config: JSON.parse(text), diagnostics: [] };
}


export function automationPolicyInput(config: NavigationAutomationConfig): AutomationPolicyInput {
  const disabled = config.automation.mode === "disabled";
  return {
    allowNetworkInstalls: !disabled && config.installs.allowNetworkInstalls,
    allowCloud: !disabled && config.providers.allowCloud,
    allowEmbeddings: !disabled && config.providers.allowEmbeddings,
    allowLLM: !disabled && config.providers.allowLLM,
    allowLocalModelDownloads: !disabled && config.providers.allowLocalModelDownloads,
    allowVisibleProjectDirs: !disabled && config.storage.allowVisibleProjectDirs,
    allowUnverifiedBackends: false,
  };
}

export function mergeAutomationConfig(base: NavigationAutomationConfig, override: any): NavigationAutomationConfig {
  const value = deepMerge(base, override ?? {}) as NavigationAutomationConfig;
  value.version = 1;
  return value;
}

function expandAutomationConfigPaths(config: NavigationAutomationConfig, home = homedir()): NavigationAutomationConfig {
  const clone = structuredClone(config);
  clone.storage.indexRoot = expandPath(clone.storage.indexRoot, home);
  return clone;
}

function expandPath(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return isAbsolute(value) ? value : resolve(value);
}

function deepMerge(base: any, override: any): any {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? structuredClone(base) : structuredClone(override);
  const output: any = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    output[key] = isPlainObject(value) && isPlainObject(output[key]) ? deepMerge(output[key], value) : structuredClone(value);
  }
  return output;
}

function isPlainObject(value: any): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
