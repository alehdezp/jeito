import assert from "node:assert/strict";
import test from "node:test";

import { canonicalProviderId, decideProviderPolicy, listProviderRecords, providerRecord } from "../src/core/provider-registry.ts";
import { DEFAULT_NAVIGATION_AUTOMATION_CONFIG, mergeAutomationConfig } from "../src/core/navigation-automation-config.ts";

test("provider registry describes only the remaining QMD embedding providers", () => {
  const records = listProviderRecords();
  assert.deepEqual(records.map(record => record.id).sort(), ["openrouter", "voyage", "zeroentropy"]);
  for (const record of records) {
    assert.deepEqual(record.backends, ["qmd"]);
    assert.deepEqual(record.capabilities, ["embedding"]);
    assert.ok(record.evidence.length && record.undo.length);
  }
  assert.equal(canonicalProviderId("voyage-ai"), "voyage");
  assert.equal(providerRecord("voyage-ai")?.requiredEnv[0], "VOYAGE_API_KEY");
  assert.equal(providerRecord("open-router")?.requiredEnv[0], "OPENROUTER_API_KEY");
  assert.equal(providerRecord("deepseek"), undefined);
  assert.deepEqual(providerRecord("openrouter")?.models, ["liquid/d1.2"]);
});

test("QMD provider policy exposes cloud and credential gates without values", () => {
  const allowed = decideProviderPolicy({ config: DEFAULT_NAVIGATION_AUTOMATION_CONFIG, provider: "voyage", capability: "embedding", env: { VOYAGE_API_KEY: "secret" } });
  assert.equal(allowed.policy, "allowed");
  assert.equal(allowed.contentLeavesMachine, true);
  assert.deepEqual(allowed.missingEnv, []);
  assert.equal(allowed.reasons.join(" ").includes("secret"), false);

  const missing = decideProviderPolicy({ config: DEFAULT_NAVIGATION_AUTOMATION_CONFIG, provider: "zeroentropy", capability: "embedding", env: {} });
  assert.equal(missing.policy, "ask_first");
  assert.deepEqual(missing.missingEnv, ["ZEROENTROPY_API_KEY"]);
  assert.equal(decideProviderPolicy({ config: DEFAULT_NAVIGATION_AUTOMATION_CONFIG, provider: "voyage", capability: "embedding", env: {}, requireEnv: false }).policy, "allowed");

  const locked = mergeAutomationConfig(DEFAULT_NAVIGATION_AUTOMATION_CONFIG, { providers: { allowCloud: false, allowed: ["zeroentropy"] } });
  const denied = decideProviderPolicy({ config: locked, provider: "voyage", capability: "embedding", env: { VOYAGE_API_KEY: "secret" } });
  assert.equal(denied.policy, "blocked");
  assert.ok(denied.reasons.some(reason => /not listed/.test(reason)));
});
