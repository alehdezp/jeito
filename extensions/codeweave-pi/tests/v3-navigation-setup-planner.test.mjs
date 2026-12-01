import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import {
  DEFAULT_NAVIGATION_AUTOMATION_CONFIG,
  FULL_STACK_NAVIGATION_AUTOMATION_CONFIG,
  mergeAutomationConfig,
} from "../src/core/navigation-automation-config.ts";
import { preflightNavigationTarget } from "../src/core/navigation-preflight.ts";
import { planNavigationSetup } from "../src/core/navigation-setup-planner.ts";

async function fixture() {
  return mkdtemp(join(tmpdir(), "pi-nav-setup-plan-"));
}

async function touch(path, content = "x") {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

function byBackend(plan, backend) {
  return plan.actions.find(action => action.backend === backend);
}

test("setup planner makes verified local lanes automatic under default auto-local config", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  await touch(join(root, "docs", "overview.md"), "# Overview\n");
  const preflight = await preflightNavigationTarget(root);
  const config = DEFAULT_NAVIGATION_AUTOMATION_CONFIG;
  const plan = planNavigationSetup(preflight, config, {
    query: "Help me understand this repo",
    installedBackends: { qmd: true },
    env: {},
  });

  assert.equal(plan.policy, "auto");
  assert.equal(byBackend(plan, "qmd").modeName, "hybridDocs");
  assert.equal(byBackend(plan, "qmd").policy, "auto");
  assert.equal(byBackend(plan, "qmd").scope, "docs");
  assert.deepEqual(byBackend(plan, "qmd").backendCommand, byBackend(plan, "qmd").command);
  assert.ok(plan.nextMessages.some(message => /Can run automatically/.test(message)));
});


test("setup planner points docs lane at root README instead of generic source scope", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);

  const plan = planNavigationSetup(preflight, DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    query: "Help me understand this repo",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: {},
  });
  const docs = byBackend(plan, "qmd");

  assert.equal(plan.scopePlan.selectedScopes[0], "src", "generic code scope should still be source-oriented");
  assert.equal(docs.policy, "auto");
  assert.equal(docs.modeName, "hybridDocs");
  assert.equal(docs.scope, ".");
  assert.deepEqual(docs.command.slice(0, 5), ["node", "scripts/navigation-freshen.mjs", "docs", "--path", preflight.root]);
  assert.equal(docs.backendCommand[docs.backendCommand.indexOf("--path") + 1], preflight.root);
  assert.doesNotMatch(JSON.stringify(docs.command), /--scope","src|--scope src/, "docs lane must not inherit source-only scope");
});

test("setup planner confirmation prompt names scope writes risks gates undo and retry", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);
  const config = mergeAutomationConfig(FULL_STACK_NAVIGATION_AUTOMATION_CONFIG, {
    providers: { defaultLLMProvider: "openai", defaultEmbeddingProvider: "openai" },
  });

  const plan = planNavigationSetup(preflight, config, {
    fullStack: true,
    installedBackends: { qmd: true },
    requestedBackends: ["qmd"],
    env: { OPENAI_API_KEY: "set", ZEROENTROPY_API_KEY: "set" },
  });

  assert.equal(typeof plan.confirmationPrompt, "string");
  assert.match(plan.confirmationPrompt, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), plan.confirmationPrompt);
  assert.match(plan.confirmationPrompt, /Scope:/);
  assert.match(plan.confirmationPrompt, /Expected writes:/);
  assert.match(plan.confirmationPrompt, /Audit log: .*setup\.log\.jsonl/);
  assert.match(plan.confirmationPrompt, /Provider\/model\/network risk:/);
  assert.match(plan.confirmationPrompt, /openai|provider|model|network/i);
  assert.match(plan.confirmationPrompt, /Quality gates:/);
  assert.match(plan.confirmationPrompt, /Undo\/retry:/);
});

test("the old full-stack option continues to plan QMD rich docs only", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);
  const config = mergeAutomationConfig(FULL_STACK_NAVIGATION_AUTOMATION_CONFIG, {
    providers: { defaultLLMProvider: "openai", defaultEmbeddingProvider: "openai" },
  });
  const plan = planNavigationSetup(preflight, config, {
    fullStack: true,
    installedBackends: { qmd: true },
    env: { OPENAI_API_KEY: "set", ZEROENTROPY_API_KEY: "set", DEEPSEEK_API_KEY: "set" },
  });

  const docs = byBackend(plan, "qmd");
  assert.equal(docs.modeName, "hybridDocs");
  assert.equal(docs.policy, "auto");
  assert.deepEqual(docs.command.slice(0, 4), ["node", "scripts/navigation-freshen.mjs", "docs", "--path"]);
  assert.deepEqual(docs.backendCommand, docs.command, "direct MCP setup must be represented by its real lifecycle command rather than a fabricated shell tools/call command");
  assert.equal(docs.backendCommand.includes("tools/call:index_local"), false);
  assert.ok(docs.providers.includes("zeroentropy"));


});

test("setup planner supports docs embeddings without LLM summaries", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);
  const config = mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    automation: { mode: "aggressive", autoRefreshOnStop: "aggressive" },
    providers: { allowCloud: true, allowEmbeddings: true, allowLLM: false, defaultEmbeddingProvider: "openai" },
    backends: { docs: { mode: "hybridDocs", embeddingProvider: "zeroentropy", aiSummaries: false } },
  });

  const plan = planNavigationSetup(preflight, config, {
    trigger: "stop_refresh",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: { OPENAI_API_KEY: "set", ZEROENTROPY_API_KEY: "set" },
  });

  const docs = byBackend(plan, "qmd");
  assert.equal(docs.modeName, "hybridDocs");
  assert.equal(docs.policy, "auto", JSON.stringify(docs.reasons));
  assert.deepEqual(docs.backendCommand, docs.command);
  assert.equal(docs.providers.includes("zeroentropy"), true);
});

test("session lifecycle automatically degrades QMD preparation to lexical when semantic provider policy rejects ZeroEntropy", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);
  const config = mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    automation: { mode: "aggressive" },
    providers: { allowCloud: true, allowEmbeddings: true, allowed: ["openai"] },
    backends: { docs: { mode: "hybridDocs", embeddingProvider: "zeroentropy" } },
  });

  const plan = planNavigationSetup(preflight, config, {
    trigger: "session_start",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: { ZEROENTROPY_API_KEY: "present-but-disallowed" },
  });
  const docs = byBackend(plan, "qmd");
  assert.equal(docs.modeName, "lexicalDocs");
  assert.equal(docs.policy, "auto", JSON.stringify(docs.reasons));
  assert.deepEqual(docs.providers, []);
  assert.deepEqual(docs.command.slice(docs.command.indexOf("--use-embeddings"), docs.command.indexOf("--use-embeddings") + 2), ["--use-embeddings", "false"]);
});

test("manual keyless QMD setup uses the models installed with codeweave-pi without a download prompt", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);
  const plan = planNavigationSetup(preflight, DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    trigger: "manual_prepare",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: {},
  });
  const docs = byBackend(plan, "qmd");
  assert.equal(docs.policy, "auto");
  assert.deepEqual(docs.providers, ["local"]);
  assert.deepEqual(docs.command.slice(docs.command.indexOf("--docs-provider"), docs.command.indexOf("--docs-provider") + 2), ["--docs-provider", "local"]);
  assert.doesNotMatch(plan.confirmationPrompt, /928 MiB|model download/i);
  assert.match(docs.reasons.join(" "), /verified local embedding and reranker models/i);
});

test("keyless startup uses setup-verified local QMD with cloud and model downloads forbidden", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);
  const config = mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, { providers: { allowCloud: false, allowLocalModelDownloads: false } });
  const plan = planNavigationSetup(preflight, config, {
    trigger: "session_start",
    startupSafe: true,
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: {},
  });
  const docs = byBackend(plan, "qmd");
  assert.equal(docs.modeName, "hybridDocs");
  assert.equal(docs.policy, "auto", JSON.stringify(docs.reasons));
  assert.deepEqual(docs.providers, ["local"]);
  assert.ok(docs.writes.every(write => !/\.cache|gguf|qmd-models/i.test(write)), "project preparation must not write model assets");
  const disabled = mergeAutomationConfig(config, { providers: { allowEmbeddings: false } });
  const lexical = planNavigationSetup(preflight, disabled, { trigger: "session_start", startupSafe: true, requestedBackends: ["qmd"], installedBackends: { qmd: true }, env: {} });
  assert.equal(byBackend(lexical, "qmd").modeName, "lexicalDocs", "embedding-use prohibition still governs local inference");
  assert.deepEqual(docs.command.slice(docs.command.indexOf("--docs-provider"), docs.command.indexOf("--docs-provider") + 2), ["--docs-provider", "local"]);
});

test("session startup selects Voyage when it is the only configured QMD API credential", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);
  const plan = planNavigationSetup(preflight, DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    trigger: "session_start",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: { VOYAGE_API_KEY: "configured" },
  });
  const docs = byBackend(plan, "qmd");
  assert.equal(docs.modeName, "hybridDocs");
  assert.equal(docs.policy, "auto", JSON.stringify(docs.reasons));
  assert.deepEqual(docs.providers, ["voyage"]);
});

test("persisted OpenRouter QMD choice uses the configured OpenRouter credential", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Demo\n");
  await touch(join(root, ".pi-navigation.json"), JSON.stringify({ docs: { embeddingProvider: "openrouter" } }));
  const preflight = await preflightNavigationTarget(root);
  const plan = planNavigationSetup(preflight, DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    trigger: "session_start",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: { OPENROUTER_API_KEY: "configured" },
  });
  const docs = byBackend(plan, "qmd");
  assert.equal(docs.policy, "auto", JSON.stringify(docs.reasons));
  assert.deepEqual(docs.providers, ["openrouter"]);
  assert.deepEqual(docs.command.slice(docs.command.indexOf("--docs-provider"), docs.command.indexOf("--docs-provider") + 2), ["--docs-provider", "openrouter"]);
});

test("a persisted local QMD choice remains semantic during credential-free lifecycle refresh", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Demo\n");
  await touch(join(root, ".pi-navigation.json"), JSON.stringify({ docs: { embeddingProvider: "local" } }));
  const preflight = await preflightNavigationTarget(root);
  const plan = planNavigationSetup(preflight, DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    trigger: "session_start",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: {},
  });
  const docs = byBackend(plan, "qmd");
  assert.equal(docs.modeName, "hybridDocs");
  assert.equal(docs.policy, "auto", JSON.stringify(docs.reasons));
  assert.deepEqual(docs.providers, ["local"]);
  assert.deepEqual(docs.command.slice(docs.command.indexOf("--docs-provider"), docs.command.indexOf("--docs-provider") + 2), ["--docs-provider", "local"]);
});



test("setup planner uses startup-safe QMD rich docs when LLM summaries are configured", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);
  const config = mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    providers: { defaultEmbeddingProvider: "openai", allowCloud: true, allowEmbeddings: true, allowLLM: true },
    backends: { docs: { mode: "hybridDocs", embeddingProvider: "zeroentropy", aiSummaries: true, summarizerProvider: "openai" } },
  });

  const plan = planNavigationSetup(preflight, config, { requestedBackends: ["qmd"], installedBackends: { qmd: true }, startupSafe: true, env: { OPENAI_API_KEY: "set", ZEROENTROPY_API_KEY: "set" } });
  const docs = byBackend(plan, "qmd");

  assert.equal(docs.modeName, "hybridDocs");
  assert.equal(docs.policy, "auto");
});

test("setup planner first broad request uses local docs mode", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);

  const config = mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    automation: { mode: "aggressive" },
    providers: { defaultEmbeddingProvider: "openai", allowCloud: true, allowEmbeddings: true, allowLLM: true },
    backends: { docs: { mode: "hybridDocs", aiSummaries: false } },
  });
  const plan = planNavigationSetup(preflight, config, {
    trigger: "first_broad_request",
    query: "what is this project about?",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: { OPENAI_API_KEY: "set", ZEROENTROPY_API_KEY: "set" },
  });

  const docs = byBackend(plan, "qmd");
  assert.equal(docs.modeName, "hybridDocs");
  assert.equal(docs.policy, "auto");
  assert.equal(docs.scope, ".");
  assert.ok(docs.reasons.some(reason => /hybridDocs allowed/.test(reason)), JSON.stringify(docs.reasons));
});

test("setup planner allows source-only folders without git markers when scope is clear", async () => {
  const root = await fixture();
  await touch(join(root, "src", "main.ts"), "export {};\n");
  const preflight = await preflightNavigationTarget(root);
  const config = DEFAULT_NAVIGATION_AUTOMATION_CONFIG;

  const plan = planNavigationSetup(preflight, config, {
    trigger: "session_start",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    env: {},
  });

  assert.equal(preflight.rootConfidence, "low");
  assert.equal(plan.scopePlan.mode, "auto");
  assert.equal(plan.scopePlan.selectedScopes[0], "src");
  assert.equal(byBackend(plan, "qmd").backend, "qmd");
});


test("setup planner downgrades ambiguous monorepos until scope is inferred or chosen", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  await touch(join(root, "README.md"), "# Monorepo\n");
  await touch(join(root, "packages", "core", "package.json"), JSON.stringify({ name: "core" }));
  await touch(join(root, "packages", "core", "src", "read.ts"), "export {};\n");
  await touch(join(root, "packages", "api", "package.json"), JSON.stringify({ name: "api" }));
  await touch(join(root, "packages", "api", "src", "server.ts"), "export {};\n");
  const preflight = await preflightNavigationTarget(root);
  const config = DEFAULT_NAVIGATION_AUTOMATION_CONFIG;
  const ambiguous = planNavigationSetup(preflight, config, {
    trigger: "session_start",
    startupSafe: true,
    query: "Help me understand this repo",
    installedBackends: { qmd: true },
    env: {},
  });
  assert.equal(ambiguous.scopePlan.mode, "guided");
  assert.equal(byBackend(ambiguous, "qmd").modeName, "hybridDocs");
  assert.deepEqual(byBackend(ambiguous, "qmd").providers, ["local"]);
  assert.equal(byBackend(ambiguous, "qmd").policy, "auto", "root README docs are safe to index even when monorepo code scope is ambiguous");
  assert.equal(byBackend(ambiguous, "qmd").scope, ".");
  assert.ok(!byBackend(ambiguous, "qmd").reasons.some(reason => /monorepo scope is ambiguous/i.test(reason)));
  const inferred = planNavigationSetup(preflight, config, {
    query: "Where does core file reading start?",
    installedBackends: { qmd: true },
    env: {},
  });
  assert.equal(inferred.scopePlan.mode, "auto");
});


test("setup planner respects explicitly requested nested package path", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "package.json"), JSON.stringify({ name: "workspace" }));
  await touch(join(root, "README.md"), "# Workspace\n");
  await touch(join(root, "packages", "core", "package.json"), JSON.stringify({ name: "core" }));
  await touch(join(root, "packages", "core", "README.md"), "# Core\n");
  await touch(join(root, "packages", "core", "src", "main.ts"), "export const core = 1;\n");

  const preflight = await preflightNavigationTarget(join(root, "packages", "core"));
  const config = DEFAULT_NAVIGATION_AUTOMATION_CONFIG;
  const plan = planNavigationSetup(preflight, config, {
    trigger: "session_start",
    startupSafe: true,
    installedBackends: { qmd: true },
  });

  assert.equal(preflight.root, plan.root);
  assert.equal(plan.scopePlan.mode, "auto");
  assert.deepEqual(plan.scopePlan.selectedScopes, ["packages/core"]);
  assert.equal(byBackend(plan, "qmd").scope, ".", "QMD includes the root README unless project docs scope explicitly narrows it");
});
test("setup planner blocks invalid config and asks for missing installs when installs are not allowed", async () => {
  const invalid = await fixture();
  await mkdir(join(invalid, ".git"));
  await touch(join(invalid, ".pi-navigation.json"), "{ nope");
  await touch(join(invalid, "src", "main.ts"), "export {};\n");
  const invalidPlan = planNavigationSetup(await preflightNavigationTarget(invalid), DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    installedBackends: { qmd: true },
    requestedBackends: ["qmd"],
  });
  assert.equal(invalidPlan.scopePlan.mode, "blocked");
  assert.equal(byBackend(invalidPlan, "qmd").policy, "blocked");
  assert.ok(byBackend(invalidPlan, "qmd").reasons.some(reason => /invalid config|Existing \.pi-navigation\.json is invalid/i.test(reason)),
    "the invalid project config, not a machine disable, must be the blocking reason here");

  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  const noNetworkInstalls = mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, { installs: { allowNetworkInstalls: false } });
  const missingInstall = planNavigationSetup(await preflightNavigationTarget(root), noNetworkInstalls, {
    requestedBackends: ["qmd"],
    installedBackends: { qmd: false },
  });
  assert.equal(byBackend(missingInstall, "qmd").policy, "guided");
  assert.ok(byBackend(missingInstall, "qmd").reasons.some(reason => /not installed/.test(reason)));
});

test("setup planner gives explicit project include scope to QMD instead of broad root docs", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Root\n");
  await touch(join(root, "packages", "docs-app", "guide.md"), "# Guide\n");
  const preflight = await preflightNavigationTarget(root);
  const plan = planNavigationSetup(preflight, DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    query: "understand the configured package",
    requestedBackends: ["qmd"],
    installedBackends: { qmd: true },
    projectScope: { include: ["packages/docs-app"], exclude: [] },
  });
  const docs = byBackend(plan, "qmd");
  assert.equal(docs.scope, "packages/docs-app");
  assert.equal(docs.command[docs.command.indexOf("--scope") + 1], "packages/docs-app");
  assert.deepEqual(docs.backendCommand, docs.command);
});


test("setup planner applies machine lane policy before any lane action", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  await touch(join(root, "README.md"), "# Demo\n");
  const preflight = await preflightNavigationTarget(root);
  const options = { installedBackends: { qmd: true }, env: { ZEROENTROPY_API_KEY: "set" } };

  const lean = planNavigationSetup(preflight, DEFAULT_NAVIGATION_AUTOMATION_CONFIG, options);
  assert.equal(byBackend(lean, "qmd").policy, "auto");

  // A machine `architecture` disable is Core code-maintenance consent, not a prepared
  // lane, so it must not block or guide the prepared lanes.
  const architectureOff = mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    backends: {
      architecture: { enabled: false, autoPrepare: false },
      docs: { mode: "hybridDocs" },
    },
  });
  const architectureOffPlan = planNavigationSetup(preflight, architectureOff, options);
  assert.equal(byBackend(architectureOffPlan, "qmd").policy, "auto", "the docs lane must not inherit the architecture disable");

  const docsOff = mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, {
    backends: {
      docs: { enabled: false },
      docs: { enabled: false },
    },
  });
  const docsPlan = planNavigationSetup(preflight, docsOff, options);
  assert.equal(byBackend(docsPlan, "qmd").policy, "blocked");
  assert.ok(byBackend(docsPlan, "qmd").reasons.some(reason => /backends\.docs is false or enabled: false/.test(reason)));
});
