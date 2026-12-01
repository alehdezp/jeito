
export type NavigationBackendId = "qmd";
export type NavigationBackendLane = "docs";
export type SetupPolicy = "safe_auto" | "auto_logged" | "ask_first" | "never_auto";
export type EvidenceStatus = "verified" | "provisional";
export type RuntimeClass = "fast" | "medium" | "slow" | "unknown";
export type PreferredIndexLocation = "target" | "global-cache" | "configurable";
export type IndexKind = "code" | "docs" | "config" | "mixed";

export interface BackendEvidence { docs: string[]; commandHelp: string[]; smokeLogs: string[]; lastVerifiedAt: string; status: EvidenceStatus; gaps?: string[]; }
export interface BackendInstallCapability { commands: string[]; writesGlobal: string[]; writesProject: string[]; networkRequired: boolean; modelDownloads: boolean; cloudPossible: boolean; defaultPolicy: SetupPolicy; notes: string[]; }
export interface BackendPrepareMode { command: string[]; writes: string[]; indexes: IndexKind; localOnly: boolean; usesLLM: boolean; usesEmbeddings: boolean; providers: string[]; deterministic: boolean; defaultScopes: string[]; expectedRuntimeClass: RuntimeClass; defaultPolicy: SetupPolicy; qualityGates: string[]; notes: string[]; }
export interface BackendDefaults { recommendedMode: string; autoWhenGloballyAllowed: boolean; requiresScopePreflight: boolean; preferredIndexLocation: PreferredIndexLocation; }
export interface BackendCapability { id: NavigationBackendId; name: string; lane: NavigationBackendLane; userPurpose: string; evidence: BackendEvidence; install: BackendInstallCapability; prepareModes: Record<string, BackendPrepareMode>; defaults: BackendDefaults; undo: string[]; }
export interface AutomationPolicyInput { allowNetworkInstalls?: boolean; allowCloud?: boolean; allowEmbeddings?: boolean; allowLLM?: boolean; allowLocalModelDownloads?: boolean; allowVisibleProjectDirs?: boolean; allowUnverifiedBackends?: boolean; }
export interface AutomationDecision { policy: SetupPolicy; reasons: string[]; }

export const BACKEND_CAPABILITIES: Record<NavigationBackendId, BackendCapability> = {
  qmd: {
    id: "qmd",
    name: "Owned Markdown Sections (node:sqlite FTS5 + pi-nav + S1)",
    lane: "docs",
    userPurpose: "Zero-GGUF local Markdown-section FTS5/vector retrieval with optional cached System One reranking and current pi-nav selector handoffs.",
    evidence: {
      docs: ["docs/evidence.md"],
      commandHelp: ["owned node:sqlite FTS5 + pi-nav model2vec + OpenRouter System One runtime; lifecycle-owned section projection through pi-nav"],
      smokeLogs: ["focused pi-nav section projection, FTS5/vector/Position-Aware RRF/S1 rerank, stale-selector, admission, and incremental refresh tests"],
      lastVerifiedAt: "2026-11-23",
      status: "verified",
      gaps: ["Local model2vec vectors activate when pi-nav semantic assets are present; OpenRouter System One (liquid/d1.2) reranking is an optional cached cloud enhancement that degrades cleanly offline."],
    },
    install: { commands: [], writesGlobal: ["~/.cache/jeito/codeweave-pi/docs-index/*.sqlite"], writesProject: [".pi/navigation/state.json"], networkRequired: false, modelDownloads: false, cloudPossible: true, defaultPolicy: "auto_logged", notes: ["Zero external native dependencies: uses Node built-in node:sqlite FTS5 and pi-nav model2vec.", "No GGUF downloads or node-llama-cpp runtime required."] },
    prepareModes: {
      hybridDocs: { command: ["node", "scripts/navigation-freshen.mjs", "docs", "--path", "<root>"], writes: [".pi/navigation/state.json", ".pi-navigation.json docs lane"], indexes: "docs", localOnly: false, usesLLM: false, usesEmbeddings: true, providers: ["local", "openrouter"], deterministic: false, defaultScopes: ["**/*.md"], expectedRuntimeClass: "fast", defaultPolicy: "auto_logged", qualityGates: ["pi-nav section projection succeeds", "FTS5 probe succeeds", "current selector resolves through read"], notes: ["Uses Node built-in node:sqlite FTS5 + pi-nav model2vec locally, with optional cached OpenRouter System One (liquid/d1.2) reranking. Current bytes and hierarchy remain pi-nav/read authority."] },
      lexicalDocs: { command: ["node", "scripts/navigation-freshen.mjs", "docs", "--path", "<root>"], writes: [".pi/navigation/state.json", ".pi-navigation.json docs lane"], indexes: "docs", localOnly: true, usesLLM: false, usesEmbeddings: false, providers: [], deterministic: true, defaultScopes: ["**/*.md"], expectedRuntimeClass: "fast", defaultPolicy: "auto_logged", qualityGates: ["pi-nav section projection succeeds", "FTS5 probe succeeds", "current selector resolves through read"], notes: ["Credential-free offline lexical FTS5 mode always works with zero external setup."] },
    },
    defaults: { recommendedMode: "hybridDocs", autoWhenGloballyAllowed: true, requiresScopePreflight: true, preferredIndexLocation: "target" },
    undo: ["Set docs.enabled=false in .pi-navigation.json", "Remove cached index under ~/.cache/jeito/codeweave-pi/docs-index/"],
  },
};

export function listBackendCapabilities(): BackendCapability[] { return Object.values(BACKEND_CAPABILITIES); }
export function backendCapability(id: NavigationBackendId): BackendCapability { const backend = BACKEND_CAPABILITIES[id]; if (!backend) throw new Error(`Retired or unknown navigation backend ${id}; no provisioning or state change was performed`); return backend; }
export function recommendedPrepareMode(capability: BackendCapability): BackendPrepareMode {
  const mode = capability.prepareModes[capability.defaults.recommendedMode];
  if (!mode) throw new Error(`backend ${capability.id} missing recommended mode ${capability.defaults.recommendedMode}`);
  return mode;
}

export function decideAutomationPolicy(capability: BackendCapability | undefined, modeName: string, policy: AutomationPolicyInput = {}): AutomationDecision {
  if (!capability) return { policy: "never_auto", reasons: ["retired or unknown navigation backend: no setup or state change permitted"] };
  const mode = capability.prepareModes[modeName];
  if (!mode) return { policy: "never_auto", reasons: [`unknown prepare mode ${modeName}`] };
  const reasons: string[] = [];
  let decision: SetupPolicy = mode.defaultPolicy;
  if (mode.defaultPolicy === "never_auto") return { policy: "never_auto", reasons: [`${capability.id}:${modeName} is never automatic`] };
  if (capability.evidence.status !== "verified" && !policy.allowUnverifiedBackends) {
    decision = maxPolicy(decision, "ask_first");
    reasons.push(`${capability.id} capability evidence is provisional`);
  }
  // A mode with a local provider option (e.g. QMD's setup-verified pair) never
  // requires cloud, so cloud/embeddings
  // consent must not block its automatic prepare. Cloud is used only when configured
  // and keyed.
  const hasLocalOption = mode.providers.includes("local") || mode.providers.includes("sentence-transformers");
  if (!mode.localOnly && mode.providers.length && !hasLocalOption && !policy.allowCloud) { decision = maxPolicy(decision, "ask_first"); reasons.push("provider/cloud capability needs global allowCloud policy"); }
  if (mode.usesEmbeddings && !hasLocalOption && !policy.allowEmbeddings) { decision = maxPolicy(decision, "ask_first"); reasons.push("embedding mode needs global allowEmbeddings policy"); }
  if (mode.usesLLM && !policy.allowLLM) { decision = maxPolicy(decision, "ask_first"); reasons.push("LLM mode needs global allowLLM policy"); }
  if (writesVisibleProjectDir(mode) && !policy.allowVisibleProjectDirs) { decision = maxPolicy(decision, "ask_first"); reasons.push("mode writes visible project index/cache directories"); }
  if (!reasons.length) reasons.push(mode.defaultPolicy === "ask_first" ? `${capability.id}:${modeName} requires explicit operator confirmation by backend policy` : `${capability.id}:${modeName} allowed by backend defaults and supplied policy`);
  return { policy: decision, reasons };
}

function writesVisibleProjectDir(mode: BackendPrepareMode): boolean {
  return mode.writes.some(item => /(^|\b)\.pi\/navigation(\b|\/)/.test(item));
}
function maxPolicy(current: SetupPolicy, next: SetupPolicy): SetupPolicy {
  const rank: Record<SetupPolicy, number> = { safe_auto: 0, auto_logged: 1, ask_first: 2, never_auto: 3 };
  return rank[next] > rank[current] ? next : current;
}
