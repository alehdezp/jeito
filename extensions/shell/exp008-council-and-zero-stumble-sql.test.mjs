import assert from "node:assert/strict";
import test from "node:test";

import { executeIntentPoke, executeIntentSpar, extractSessionIntentSpine } from "./codemode-council.ts";
import { attachSqlDecorator, decorateRawOutputResult } from "./v8-tool-decorators.ts";

test("1. Zero-stumble SQL & data handles expose .columns / .schema and suggest closest column on Wall-01 style miss", () => {
  const jsonlBody = [
    JSON.stringify({ lineSeq: 1, ts: "2026-11-18T14:00:00Z", event: "workspace_init", workspaceId: "ws-acme" }),
    JSON.stringify({ lineSeq: 2, ts: "2026-11-18T14:01:00Z", event: "usage_recorded", workspaceId: "ws-acme" }),
  ].join("\n");

  const readObj = decorateRawOutputResult({
    ok: true,
    path: "data/incident.jsonl",
    rawText: jsonlBody,
    text: jsonlBody,
  });

  assert.deepEqual(readObj.columns, ["lineSeq", "ts", "event", "workspaceId"]);
  assert.equal(readObj.schema.length, 4);

  assert.throws(
    () => readObj.sql("SELECT kind, COUNT(*) FROM t GROUP BY kind"),
    /Did you mean "event"\?/,
  );

  const rows = attachSqlDecorator([{ id: 1, event_type: "charge", amount_micros: 100 }]);
  assert.deepEqual(rows.columns, ["id", "event_type", "amount_micros"]);
});

test("2. extractSessionIntentSpine preserves chronological human prompts while filtering automated wakes and <acp> tags", () => {
  const mockCtx = {
    sessionManager: {
      getEntries() {
        return [
          { type: "message", message: { role: "user", content: "<acp tokens=\"10\">m00001</acp>\nBuild local-first workspace without paid SaaS." } },
          { type: "message", message: { role: "user", content: "[Zoom-Out Check] Goal is sacred..." } },
          { type: "message", message: { role: "user", content: "Persistent specialist \"council\" completed task 123\n<subagent_report from=\"x\">ok</subagent_report>" } },
          { type: "message", message: { role: "user", content: "[smart:high-risk-tests] Edited stateful..." } },
          { type: "message", message: { role: "user", content: "<acp tokens=\"12\">m00019</acp>\nKeep recordLegacyUsage() backward-compatible and quarantine revoked offline approvals." } },
        ];
      },
    },
  };

  const spine = extractSessionIntentSpine(mockCtx);
  assert.equal(spine.count, 2);
  assert.match(spine.text, /\[Human #1\]: Build local-first workspace without paid SaaS\./);
  assert.match(spine.text, /\[Human #2\]: Keep recordLegacyUsage\(\) backward-compatible/);
  assert.equal(spine.text.includes("Zoom-Out Check"), false);
  assert.equal(spine.text.includes("subagent_report"), false);
  assert.equal(spine.text.includes("m00001"), false);
});

test("3. council.spar enforces Think-First myHypothesis (>=120ch), routes myHypothesis asymmetrically (Peer A blind, Peer B targeted), and supports council.poke", async () => {
  const backing = new Map();
  const store = {
    get: (k) => (backing.has(k) ? JSON.parse(backing.get(k)) : undefined),
    set: (k, v) => { backing.set(k, JSON.stringify(v)); },
  };
  const seenPrompts = [];
  const mockCtx = {
    sessionManager: {
      getEntries() {
        return [
          { type: "message", message: { role: "user", content: "Zero new SQLite tables; multi-workspace safe." } },
        ];
      },
    },
  };

  const mockResponder = async (role, wave, prompt) => {
    seenPrompts.push({ role, wave, prompt });
    return `${role}-w${wave}: concrete HOW verified`;
  };

  // Stub / premature offloading (<120ch myHypothesis) is rejected cleanly
  const stubRes = await executeIntentSpar({ question: "Design sync", myHypothesis: "short stub" }, mockCtx, store);
  assert.equal(stubRes.ok, false);
  assert.match(String(stubRes.error), /myHypothesis/);

  const sparRes = await executeIntentSpar(
    {
      question: "How should we design offline approval idempotency?",
      myHypothesis:
        "Thesis: composite (scopeId, requestId) unique key on existing table with append-only revision check; Assumptions: single writer per node; Top doubt: pre-existing unmigrated rows with duplicate keys.",
      context: "workspaces table has multiple workspace_id rows",
      _mockResponder: mockResponder,
    },
    mockCtx,
    store,
  );

  assert.equal(sparRes.ok, true);
  assert.equal(sparRes.id, "spar-1");
  assert.equal(sparRes.rounds, 1);
  assert.equal(sparRes.intentAnchorsUsed, 1);
  assert.equal(seenPrompts.length, 2);
  assert.ok(seenPrompts[0].prompt.includes("Zero new SQLite tables; multi-workspace safe."));
  const invPrompt = seenPrompts.find((p) => p.role === "inventor").prompt;
  const skepPrompt = seenPrompts.find((p) => p.role === "skeptic").prompt;
  assert.equal(invPrompt.includes("LEAD MIND'S INITIAL HYPOTHESIS"), false, "Peer A must remain blind/unanchored to myHypothesis");
  assert.equal(skepPrompt.includes("LEAD MIND'S INITIAL HYPOTHESIS"), true, "Peer B must receive myHypothesis to attack omitted layers");

  const pokeRes = await executeIntentPoke(
    {
      challenge: "What happens when opening a pre-upgrade DB that already has duplicate keys?",
      _mockResponder: mockResponder,
    },
    mockCtx,
    store,
  );
  assert.equal(pokeRes.ok, true);
  assert.equal(pokeRes.id, "spar-1");
  assert.equal(pokeRes.rounds, 2);
  assert.match(String(pokeRes.inventor), /inventor-w2/);
  assert.match(String(pokeRes.skeptic), /skeptic-w2/);
});
