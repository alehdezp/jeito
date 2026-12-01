import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runRealBackendMatrix } from "../scripts/navigation-real-smoke.mjs";
import { CORE_CMUX_PROBES, planCmuxBehaviorSuite, selectedProbes } from "../scripts/navigation-cmux-behavior-suite.mjs";
import { analyzeTranscript, assertTranscript } from "../scripts/navigation-cmux-onboarding-smoke.mjs";

test("real backend matrix dry-runs representative repos without mutation", async () => {
  const result = await runRealBackendMatrix({ fixture: "synthetic", env: { PATH: "" } });

  assert.equal(result.status, "warning");
  assert.equal(result.fixtures.length, 5);
  assert.deepEqual(result.fixtures.map(item => item.name), ["tiny-code", "docs-only", "source-only", "monorepo", "noisy-generated"]);
  assert.equal(result.fixtures.reduce((sum, item) => sum + item.dry_run_mutations, 0), 0);
  assert.equal(result.backends.length, 1);
  assert.deepEqual(result.backends.map(row => row.backend), ["qmd"]);
  assert.equal(result.backends.every(row => row.local_smoke.status === "skipped"), true);
  assert.equal(result.offline.network_installs, "not allowed");
  assert.ok(result.recovery.stop_conditions.includes("network/cloud/model download would be required"));
});


test("cmux behavior suite has focused core probes and a no-provider plan-only mode", () => {
  const plan = planCmuxBehaviorSuite({ probe: "all", provider: "deepseek", model: "deepseek-v4-flash" });
  assert.equal(plan.status, "planned");
  assert.equal(plan.probeCount, 4);
  assert.equal(CORE_CMUX_PROBES.length, 4);
  assert.ok(plan.probes.some(probe => /where should I start/i.test(probe.prompt) && probe.expectTool === "find"));
  assert.ok(plan.probes.some(probe => /Find the docs/i.test(probe.prompt) && probe.expectTool === "docs_search"));
  assert.ok(plan.probes.some(probe => /What calls registerGrepTool/i.test(probe.prompt) && probe.expectTool === "grep"));
  assert.ok(plan.probes.some(probe => /What changed/i.test(probe.prompt) && probe.expectTool === "diff"));
  assert.ok(/provider\/API|approval/i.test(plan.approvalNeeded));
  assert.equal(selectedProbes("setup-docs")[0].id, "setup-docs");
});

test("cmux transcript checks require tool output and catch command-like forbidden tools", () => {
  const root = "/tmp/pi-nav-fixture";
  const prompt = "Find the docs about navigation setup.";
  const base = `\n pi v0.79.10\n ctrl+c twice to exit\n${root}\n${prompt}\n\n docs_search\n`;

  const promptOnly = assertTranscript(base, root, prompt, { expectTool: "docs_search", expectPattern: "Docs search|Navigation Setup" });
  assert.equal(promptOnly.find(check => check.id === "expected-tool-docs_search")?.ok, true);
  assert.equal(promptOnly.find(check => check.id === "expected-output-pattern")?.ok, false, "expected output must not match the prompt text before tool results arrive");

  const withResult = `${base}\nDocs search\n\nResults\n- Navigation Setup — skills/navigation-setup/SKILL.md\n`;
  const resultChecks = assertTranscript(withResult, root, prompt, { expectTool: "docs_search", expectPattern: "Docs search|Navigation Setup" });
  assert.equal(resultChecks.find(check => check.id === "expected-output-pattern")?.ok, true);

  const broadPrompt = "What is this project and where should I start?";
  const withFallback = `\n pi v0.79.10\n ctrl+c twice to exit\n${root}\n${broadPrompt}\n\n find\nPath search:\nCandidate files\n- src/server.ts:1-80\n\n explore\n`;
  const fallbackChecks = assertTranscript(withFallback, root, broadPrompt, { expectTool: "find", expectPattern: "Path search", forbidTools: "explore" });
  assert.equal(fallbackChecks.find(check => check.id === "forbid-tool-explore")?.ok, false, "retired tool invocation must fail");

  const currentPrompt = "Use the jeito-codeweave-pi operational contract.";
  const currentOutput = `\n pi v0.79.10\n ctrl+c twice to exit\n${root}\n${currentPrompt}\n\n grep\nSearch: ownership\n1. index.ts:1-80\n2. src/tools/grep.ts:1-80\n`;
  const currentChecks = assertTranscript(currentOutput, root, currentPrompt, { fixture: "current", expectTool: "grep", expectPattern: "Search:", forbidTools: "explore,trace" });
  assert.equal(currentChecks.find(check => check.id === "prepared-code-output-not-empty")?.ok, true, "current fixture should accept Grep code candidates");

  const feedbackPrompt = "Now debug the navigation experience you just had";
  const combinedWithFeedbackFind = `${currentOutput}\n${feedbackPrompt}\nThe feedback phase may mention command text like find register*Tool in ., but first-answer checks should ignore it.\n`;
  const firstAnswerChecks = assertTranscript(combinedWithFeedbackFind, root, currentPrompt, { fixture: "current", expectTool: "grep", expectPattern: "Search:", forbidTools: "explore,trace,find", untilPrompt: feedbackPrompt });
  assert.equal(firstAnswerChecks.find(check => check.id === "forbid-tool-find")?.ok, true, "feedback-phase find prose must not fail first-answer forbidden-tool checks");
  const firstAnswerAnalysis = analyzeTranscript(combinedWithFeedbackFind, currentPrompt, { expectTool: "grep", untilPrompt: feedbackPrompt });
  assert.deepEqual(firstAnswerAnalysis.toolInvocations.map(item => item.tool), ["grep"]);

  const analysis = analyzeTranscript(withResult, prompt, { expectTool: "docs_search" });
  assert.deepEqual(analysis.toolInvocations.map(item => item.tool), ["docs_search"]);
  assert.equal(analysis.rawParamVisibility, "not_visible");
  assert.ok(analysis.limitations.some(item => /raw JSON\/tool-call params/.test(item)));

  const withParams = `${base}\n{ "action": "search", "query": "setup", "OPENAI_API_KEY": "secret-value" }\nDocs search\n`;
  const paramAnalysis = analyzeTranscript(withParams, prompt, { expectTool: "docs_search" });
  assert.equal(paramAnalysis.rawParamVisibility, "visible");
  assert.match(paramAnalysis.rawParamSnippets[0].text, /OPENAI_API_KEY":\s*"?<redacted>/);
});

test("package scripts expose navigation smoke commands", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["nav:real-smoke"], "node scripts/navigation-real-smoke.mjs");
  assert.equal(pkg.scripts["nav:loaded-runtime-smoke"], "node scripts/navigation-loaded-runtime-smoke.mjs");
  assert.equal(pkg.scripts["nav:cmux-onboarding-smoke"], "node scripts/navigation-cmux-onboarding-smoke.mjs");
  assert.equal(pkg.scripts["nav:cmux-suite"], "node scripts/navigation-cmux-behavior-suite.mjs");
});
