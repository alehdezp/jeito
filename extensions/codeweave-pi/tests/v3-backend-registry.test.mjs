import assert from "node:assert/strict";
import test from "node:test";

import {
  backendCapability,
  decideAutomationPolicy,
  listBackendCapabilities,
  recommendedPrepareMode,
} from "../src/core/backend-registry.ts";

test("backend capability registry is the clean-break navigation stack", () => {
  const capabilities = listBackendCapabilities();
  assert.deepEqual(capabilities.map(capability => capability.id), ["qmd"]);
  assert.throws(() => backendCapability("graphify"), /retired/i);
  assert.throws(() => backendCapability("crg"), /retired/i);

  for (const capability of capabilities) {
    assert.ok(capability.name, `${capability.id} should have a display name`);
    assert.ok(capability.userPurpose, `${capability.id} should explain user purpose`);
    assert.ok(capability.evidence.docs.length + capability.evidence.commandHelp.length + capability.evidence.smokeLogs.length > 0, `${capability.id} should cite evidence`);
    assert.match(capability.evidence.lastVerifiedAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(capability.prepareModes[capability.defaults.recommendedMode], `${capability.id} recommended mode should exist`);
    assert.ok(capability.undo.length > 0, `${capability.id} should include undo guidance`);
  }
});

test("registry encodes settled lifecycle facts", () => {
  const jdoc = backendCapability("qmd");
  assert.equal(jdoc.defaults.recommendedMode, "hybridDocs");
  assert.equal(jdoc.prepareModes.hybridDocs.usesEmbeddings, true);
  assert.equal(jdoc.prepareModes.hybridDocs.usesLLM, false);
  assert.deepEqual(jdoc.prepareModes.hybridDocs.providers, ["local", "openrouter"]);
  assert.equal(jdoc.prepareModes.lexicalDocs.localOnly, true);
  assert.deepEqual(jdoc.evidence.docs, ["docs/evidence.md"]);
  assert.deepEqual(jdoc.prepareModes.hybridDocs.command.slice(0, 4), ["node", "scripts/navigation-freshen.mjs", "docs", "--path"]);
  assert.equal(jdoc.prepareModes.hybridDocs.command.includes("tools/call:index_local"), false);

});
test("automation decisions gate provider and visible-write risk", () => {
  const allowFullStack = { allowCloud: true, allowEmbeddings: true, allowLLM: true, allowLocalModelDownloads: true, allowVisibleProjectDirs: true };

  assert.equal(decideAutomationPolicy(backendCapability("qmd"), "hybridDocs", allowFullStack).policy, "auto_logged");

  const qmdLocal = decideAutomationPolicy(backendCapability("qmd"), "hybridDocs", {});
  assert.equal(qmdLocal.policy, "ask_first");
  assert.ok(qmdLocal.reasons.some(reason => /visible project/.test(reason)));
  assert.equal(qmdLocal.reasons.some(reason => /allowCloud|allowEmbeddings/.test(reason)), false);

  const retired = decideAutomationPolicy(undefined, "deepExtract", allowFullStack);
  assert.equal(retired.policy, "never_auto");
  assert.match(retired.reasons.join(" "), /retired/i);
});

test("recommended prepare mode is explicit for every backend", () => {
  for (const capability of listBackendCapabilities()) {
    const mode = recommendedPrepareMode(capability);
    assert.equal(mode, capability.prepareModes[capability.defaults.recommendedMode]);
    assert.ok(mode.command.length > 0);
    assert.ok(mode.qualityGates.length > 0);
  }
});
