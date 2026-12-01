import type { NavigationAutomationConfig } from "./navigation-automation-config.ts";

export type ProviderCapability = "embedding";
export type ProviderLocality = "cloud" | "local" | "openai-compatible";
export type ProviderPolicy = "allowed" | "ask_first" | "blocked";

export interface ProviderRecord {
  id: string;
  displayName: string;
  aliases: string[];
  capabilities: ProviderCapability[];
  locality: ProviderLocality;
  contentLeavesMachine: boolean;
  requiredEnv: string[];
  optionalEnv: string[];
  mayDownloadModels: boolean;
  cacheLocations: string[];
  backends: string[];
  /** Advisory catalog of known embedding models. Never a gate: unlisted strings pass through. */
  models?: string[];
  evidence: string[];
  undo: string[];
}

export interface ProviderPolicyDecision {
  provider: string;
  canonicalProvider: string;
  capability: ProviderCapability;
  policy: ProviderPolicy;
  reasons: string[];
  requiredEnv: string[];
  missingEnv: string[];
  contentLeavesMachine: boolean;
  mayDownloadModels: boolean;
}

export interface ProviderPolicyOptions {
  config?: NavigationAutomationConfig;
  provider?: string;
  capability: ProviderCapability;
  env?: Record<string, string | undefined>;
  requireEnv?: boolean;
}

export const PROVIDER_REGISTRY: ProviderRecord[] = [
  {
    id: "voyage",
    displayName: "Voyage AI",
    aliases: ["voyage", "voyageai", "voyage-ai"],
    capabilities: ["embedding"],
    locality: "openai-compatible",
    contentLeavesMachine: true,
    requiredEnv: ["VOYAGE_API_KEY"],
    optionalEnv: ["VOYAGE_EMBEDDING_MODEL", "OPENAI_BASE_URL", "OPENAI_EMBEDDING_MODEL"],
    mayDownloadModels: false,
    cacheLocations: [],
    backends: ["qmd"],
    models: ["voyage-4-large", "voyage-4", "voyage-code-3"],
    evidence: ["Optional external embedding provider configuration when explicitly selected."],
    undo: ["remove VOYAGE_API_KEY from environment", "disable providers.allowCloud/providers.allowEmbeddings in ~/.pi/agent/navigation.yaml"],
  },
  {
    id: "zeroentropy",
    displayName: "ZeroEntropy",
    aliases: ["zeroentropy", "zero-entropy", "zero_entropy"],
    capabilities: ["embedding"],
    locality: "cloud",
    contentLeavesMachine: true,
    requiredEnv: ["ZEROENTROPY_API_KEY"],
    optionalEnv: ["ZEROENTROPY_EMBEDDING_MODEL"],
    mayDownloadModels: false,
    cacheLocations: [],
    backends: ["qmd"],
    evidence: ["Optional external embedding/reranking provider configuration when explicitly selected."],
    undo: ["remove ZEROENTROPY_API_KEY from environment", "disable providers.allowCloud/providers.allowEmbeddings in ~/.pi/agent/navigation.yaml"],
  },
  {
    id: "openrouter",
    displayName: "OpenRouter",
    aliases: ["openrouter", "open-router"],
    capabilities: ["embedding"],
    locality: "cloud",
    contentLeavesMachine: true,
    requiredEnv: ["OPENROUTER_API_KEY"],
    optionalEnv: [],
    mayDownloadModels: false,
    cacheLocations: [],
    backends: ["qmd"],
    models: ["liquid/d1.2"],
    evidence: ["OpenRouter System One (liquid/d1.2) provides optional cached document reranking via /api/v1/systemone while section storage and FTS5/model2vec vectors stay local in node:sqlite."],
    undo: ["remove OPENROUTER_API_KEY from environment", "set PI_OFFLINE=1", "disable providers.allowCloud in ~/.pi/agent/navigation.yaml"],
  },
];

export function listProviderRecords(): ProviderRecord[] {
  return PROVIDER_REGISTRY.map(record => structuredClone(record));
}

export function providerRecord(provider: string): ProviderRecord | undefined {
  const canonical = canonicalProviderId(provider);
  const record = PROVIDER_REGISTRY.find(item => item.id === canonical);
  return record ? structuredClone(record) : undefined;
}

export function canonicalProviderId(provider: string | undefined): string | undefined {
  const normalized = normalizeProvider(provider);
  if (!normalized) return undefined;
  return PROVIDER_REGISTRY.find(record => record.id === normalized || record.aliases.map(normalizeProvider).includes(normalized))?.id;
}


export function decideProviderPolicy(options: ProviderPolicyOptions): ProviderPolicyDecision {
  const config = options.config;
  const provider = options.provider ?? defaultProviderForCapability(config, options.capability);
  const canonical = canonicalProviderId(provider);
  const reasons: string[] = [];
  if (!provider || !canonical) {
    return {
      provider: provider ?? "",
      canonicalProvider: canonical ?? "",
      capability: options.capability,
      policy: "ask_first",
      reasons: [provider ? `unknown provider: ${provider}` : `no ${options.capability} provider configured`],
      requiredEnv: [],
      missingEnv: [],
      contentLeavesMachine: false,
      mayDownloadModels: false,
    };
  }
  const record = PROVIDER_REGISTRY.find(item => item.id === canonical)!;
  if (!record.capabilities.includes(options.capability)) reasons.push(`${record.id} does not support ${options.capability}`);
  const allowed = config?.providers.allowed ?? [];
  if (allowed.length > 0 && !allowed.map(item => canonicalProviderId(item) ?? normalizeProvider(item)).includes(canonical)) reasons.push(`${record.id} is not listed in providers.allowed`);
  if (options.capability === "embedding" && !config?.providers.allowEmbeddings) reasons.push("providers.allowEmbeddings is false");
  if (record.contentLeavesMachine && !config?.providers.allowCloud) reasons.push(`${record.id} may send repository content to a cloud provider and providers.allowCloud is false`);
  if (record.mayDownloadModels && !config?.providers.allowLocalModelDownloads) reasons.push(`${record.id} may download local models and providers.allowLocalModelDownloads is false`);
  const env = options.env ?? process.env;
  const requiredEnv = requiredEnvForProvider(record, config);
  const missingEnv = options.requireEnv === false ? [] : requiredEnv.filter(name => !env[name]);
  if (missingEnv.length > 0) reasons.push(`missing required env vars: ${missingEnv.join(", ")}`);
  const policy: ProviderPolicy = reasons.length === 0 ? "allowed" : reasons.some(reason => /does not support|not listed/.test(reason)) ? "blocked" : "ask_first";
  return {
    provider,
    canonicalProvider: canonical,
    capability: options.capability,
    policy,
    reasons,
    requiredEnv,
    missingEnv,
    contentLeavesMachine: record.contentLeavesMachine,
    mayDownloadModels: record.mayDownloadModels,
  };
}

function requiredEnvForProvider(record: ProviderRecord, config: NavigationAutomationConfig | undefined): string[] {
  const configuredApiKeyEnv = config?.providers.openaiCompatible?.[record.id]?.apiKeyEnv?.trim();
  if (configuredApiKeyEnv) return [configuredApiKeyEnv];
  return record.requiredEnv;
}

function defaultProviderForCapability(config: NavigationAutomationConfig | undefined, _capability: ProviderCapability): string | undefined {
  return config?.providers.defaultEmbeddingProvider;
}

function normalizeProvider(provider: string | undefined): string {
  return (provider ?? "").trim().toLowerCase().replace(/_/g, "-");
}
