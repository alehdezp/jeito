import assert from "node:assert/strict";
import test from "node:test";

import { buildEnhancementInstruction } from "./instruction.ts";
import { enhancementOverlay } from "./index.ts";

test("comparison redraws on progress without a cosmetic timer", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let component, listener, renders = 0, unsubscribed = false;
  const operation = {
    capture: { model: { id: "test-model" }, reasoning: "off" },
    progress: { thinking: "", text: "" },
    subscribe(callback) { listener = callback; callback(this); return () => { unsubscribed = true; }; },
  };
  const tui = { terminal: { rows: 40, columns: 100 }, requestRender() { renders++; } };
  const theme = { fg: (_role, text) => text, bold: text => text };
  const ctx = { ui: { custom(factory) { component = factory(tui, theme, {}, () => {}); return Promise.resolve({}); } } };
  await enhancementOverlay("Original draft", ctx, {}, { owns: () => false }, () => operation);
  const initialRenders = renders;
  assert.match(component.render(100).join("\n"), /… enhancing/);
  t.mock.timers.tick(800);
  assert.equal(renders, initialRenders, "waiting alone must not redraw the transcript");
  operation.progress.thinking = "New progress";
  listener(operation);
  assert.ok(renders > initialRenders, "real progress must request a redraw");
  assert.match(component.render(100).join("\n"), /New progress/);
  operation.outcome = { ok: true, text: "New candidate", usage: { cacheRead: 0 } };
  listener(operation);
  assert.match(component.render(100).join("\n"), /New candidate/);
  component.dispose();
  assert.equal(unsubscribed, true);
  const disposedRenders = renders;
  listener(operation);
  assert.equal(renders, disposedRenders, "disposed overlays ignore late updates");
});

test("enhancement instruction carries the intent-preservation and safe-expansion contract", () => {
  const instruction = buildEnhancementInstruction("fix this bug");
  assert.match(instruction, /Read the conversation as an exchange/);
  assert.match(instruction, /assistant wording is never user intent by itself/);
  assert.match(instruction, /Interpretation may connect explicit material; it may not create/);
  assert.match(instruction, /Do not call tools, search, explore, or read anything outside/);
  assert.match(instruction, /Improve and expand the draft when a safe addition/);
  assert.match(instruction, /smallest focused check needed to verify it/);
  assert.match(instruction, /prevent a predictable execution error without changing the requested outcome/);
  assert.match(instruction, /Remove anything speculative, disproportionate, ceremonial, or likely to become work of its own/);
  assert.match(instruction, /Preserve exploratory uncertainty and tentative hypotheses/);
  assert.match(instruction, /keep it framed as a hypothesis for the agent to verify first/);
  assert.match(instruction, /\[\[REWRITE\]\] and \[\[\/REWRITE\]\]/);
  assert.match(instruction, /fix this bug/);
});

test("adds private generation discipline only for GPT-5.6 Sol", () => {
  const sol = buildEnhancementInstruction("fix this bug", undefined, undefined, "gpt-5.6-sol");
  const casedSol = buildEnhancementInstruction("fix this bug", undefined, undefined, "GPT-5.6-SOL");
  const other = buildEnhancementInstruction("fix this bug", undefined, undefined, "gpt-5.6-terra");
  assert.match(sol, /this governs the rewrite operation only; do not include it in the rewritten prompt/);
  assert.match(sol, /smallest direct behavior check over a broad test program/);
  assert.match(sol, /Supporting structure must help communicate the requested outcome; it must not replace it/);
  assert.match(sol, /do not add another pass, polish cycle, self-review, validation, or proof/);
  assert.doesNotMatch(sol, /GPT-5\.6 SOL:/);
  assert.match(casedSol, /ADDITIONAL GENERATION GUIDANCE/);
  assert.doesNotMatch(other, /ADDITIONAL GENERATION GUIDANCE/);
});

test("revision feedback is a constrained delta", () => {
  const instruction = buildEnhancementInstruction("fix this bug", {
    previousCandidate: "Fix the login bug.",
    userFeedback: "Keep it shorter.",
  });
  assert.match(instruction, /apply the user's feedback as a constrained delta/);
  assert.match(instruction, /preserve every untouched intent invariant/);
  assert.match(instruction, /Keep it shorter/);
});
