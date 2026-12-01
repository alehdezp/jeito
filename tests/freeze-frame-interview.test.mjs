import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildInterviewPiArgs,
  inferModelFromTranscript,
  inferModelFromTranscriptLines,
  resolveInterviewAgentDir,
  sliceTranscriptToTurn,
} from "../scripts/eval/freeze-frame-interview.mjs";

test("freeze-frame-interview auto-infers provider/model from last assistant message or model_change entry", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-ffi-model-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Assistant message with separate provider + model fields
  const session1 = join(dir, "assistant.jsonl");
  writeFileSync(
    session1,
    [
      JSON.stringify({ type: "session", id: "s1" }),
      JSON.stringify({ type: "model_change", provider: "opencode-go", modelId: "glm-5.3" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
      JSON.stringify({ type: "message", message: { role: "assistant", provider: "custom-gateway", model: "gemini-4-neon", content: [] } }),
    ].join("\n") + "\n",
    "utf8",
  );
  assert.equal(inferModelFromTranscript(session1), "custom-gateway/gemini-4-neon");

  // 2. Fallback to model_change when no assistant message carries model metadata
  const session2 = join(dir, "model-change-only.jsonl");
  writeFileSync(
    session2,
    [
      JSON.stringify({ type: "session", id: "s2" }),
      JSON.stringify({ type: "model_change", provider: "custom-gateway", modelId: "gemini-4-hydrogen" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "start" }] } }),
    ].join("\n") + "\n",
    "utf8",
  );
  assert.equal(inferModelFromTranscript(session2), "custom-gateway/gemini-4-hydrogen");

  // 3. Turn-sliced transcript picks the model active at that turn (not a later model switch)
  const session3 = join(dir, "multi-turn-switch.jsonl");
  writeFileSync(
    session3,
    [
      JSON.stringify({ type: "session", id: "s3" }),
      JSON.stringify({ type: "model_change", provider: "custom-gateway", modelId: "gemini-4-neon" }),
      JSON.stringify({ type: "message", message: { role: "assistant", provider: "custom-gateway", model: "gemini-4-neon", content: [] } }),
      JSON.stringify({ type: "model_change", provider: "opencode-go", modelId: "glm-5.3" }),
      JSON.stringify({ type: "message", message: { role: "assistant", provider: "opencode-go", model: "glm-5.3", content: [] } }),
    ].join("\n") + "\n",
    "utf8",
  );
  const turn1 = sliceTranscriptToTurn(session3, { turn: 1 });
  assert.equal(inferModelFromTranscriptLines(turn1.slicedLines), "custom-gateway/gemini-4-neon");
  assert.equal(inferModelFromTranscript(session3), "opencode-go/glm-5.3");

  // 4. buildInterviewPiArgs includes --model when inferred
  const args = buildInterviewPiArgs({
    forkedSession: session1,
    question: "why?",
    model: inferModelFromTranscript(session1),
  });
  const mIdx = args.indexOf("--model");
  assert.ok(mIdx >= 0 && args[mIdx + 1] === "custom-gateway/gemini-4-neon");
});

test("freeze-frame-interview realpathSyncs --agent-dir when it exists so symlinked /tmp dirs stay canonical", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-ffi-agentdir-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const realAgent = join(dir, "real-agent");
  const linkAgent = join(dir, "link-agent");
  mkdirSync(realAgent, { recursive: true });
  symlinkSync(realAgent, linkAgent);

  assert.equal(resolveInterviewAgentDir(linkAgent), realpathSync(realAgent));
  assert.equal(resolveInterviewAgentDir(""), "");
});
