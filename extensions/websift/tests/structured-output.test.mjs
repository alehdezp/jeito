import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import extension from "../index.ts";
import { AdapterRegistry } from "../src/registry.ts";
import { registerWebSearch } from "../src/tools/web-search.ts";
import { registerWebLookup } from "../src/tools/web-lookup.ts";
import { registerWebFetch } from "../src/tools/web-fetch.ts";
import { registerWebAnswer } from "../src/tools/web-answer.ts";
import { registerContext7 } from "../src/tools/context7-tool.ts";

const isolatedConfig = mkdtempSync(join(tmpdir(), "jeito-websift-structured-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = isolatedConfig;
writeFileSync(join(isolatedConfig, "web.yaml"), "providers:\n  skillsmp:\n    apiKey: test-key\n", { mode: 0o600 });
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(isolatedConfig, { recursive: true, force: true });
});

function describeObjectFieldsDepth1(schema) {
  if (!schema || typeof schema !== "object" || schema.type !== "object" || !schema.properties) return undefined;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return `{ ${Object.keys(schema.properties).map((k) => `${k}${required.has(k) ? "" : "?"}`).join(", ")} }`;
}

test("all ten websift tools declare flat outputSchema within tooltap 160-char cap", () => {
  const tools = [];
  const events = new EventEmitter();
  extension({ registerTool(tool) { tools.push(tool); }, registerCommand() {}, on: events.on.bind(events) });
  assert.equal(tools.length, 10);
  for (const tool of tools) {
    assert.ok(tool.outputSchema, `${tool.name} must declare outputSchema`);
    assert.equal(tool.outputSchema.type, "object", `${tool.name} outputSchema must be a flat object`);
    assert.equal(tool.outputSchema.additionalProperties, false, `${tool.name} outputSchema must set additionalProperties:false`);
    assert.equal(tool.outputSchema.anyOf, undefined, `${tool.name} must not use root anyOf`);
    const blurb = describeObjectFieldsDepth1(tool.outputSchema);
    assert.ok(blurb && blurb.length <= 160, `${tool.name} blurb exceeds 160 chars: ${blurb}`);
  }
});

test("web_search returns typed structuredContent on success and error", async () => {
  const tools = [];
  const registry = new AdapterRegistry([{
    capability: { id: "tinyfish", operations: ["search"], credentials: [], strengths: ["tinyfish"], returns: ["results"], timeoutMs: 1000, concurrency: 1, fallbackEligible: false, provenance: "test" },
    async search() { return [{ url: "https://example.com/a", title: "Example A", snippet: "hit", publishedAt: "2026-11-20" }]; },
  }]);
  registerWebSearch({ registerTool(t) { tools.push(t); } }, registry);

  const ok = await tools[0].execute("s1", { query: "test" });
  assert.equal(ok.structuredContent.status, "success");
  assert.equal(ok.structuredContent.complete, true);
  assert.deepEqual(ok.structuredContent.results, [{ url: "https://example.com/a", title: "Example A", snippet: "hit", date: "2026-11-20" }]);

  const bad = await tools[0].execute("s2", { query: "" });
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent.status, "error");
  assert.deepEqual(bad.structuredContent.results, []);
  assert.match(bad.structuredContent.error, /invalid_input/);
});

test("web_lookup, web_answer, context7, and web_fetch emit structuredContent on success and error", async () => {
  const lookupTools = [];
  registerWebLookup({ registerTool(t) { lookupTools.push(t); } }, new AdapterRegistry([{
    capability: { id: "skillsmp", operations: ["lookup"], credentials: [], strengths: ["skillsmp"], returns: ["content"], timeoutMs: 1000, concurrency: 1, fallbackEligible: false, provenance: "test" },
    async lookup() { return [{ title: "Skill A", url: "https://example.com/skill", description: "desc", metadata: { version: "1.0.0" } }]; },
  }]));
  const lOk = await lookupTools[0].execute("l1", { source: "skillsmp", query: "codemode" });
  assert.equal(lOk.structuredContent.status, "success");
  assert.equal(lOk.structuredContent.results[0].title, "Skill A");
  const lErr = await lookupTools[0].execute("l2", { source: "bogus", query: "x" });
  assert.equal(lErr.isError, true);
  assert.equal(lErr.structuredContent.status, "error");
  const answerTools = [];
  registerWebAnswer({ registerTool(t) { answerTools.push(t); } }, new AdapterRegistry([{
    capability: { id: "exa", operations: ["answer"], credentials: [], strengths: ["exa"], returns: ["answer"], timeoutMs: 1000, concurrency: 1, fallbackEligible: false, provenance: "test" },
    async answer() { return { answer: "42", sources: [{ url: "https://example.com", title: "Ex", fetched: false, evidenceStatus: "lead", provider: "exa" }] }; },
  }]));
  const aOk = await answerTools[0].execute("a1", { question: "what?" });
  assert.equal(aOk.structuredContent.status, "success");
  assert.equal(aOk.structuredContent.answer, "42");
  assert.deepEqual(aOk.structuredContent.citations, [{ url: "https://example.com", title: "Ex" }]);
  const aErr = await answerTools[0].execute("a2", { question: "" });
  assert.equal(aErr.isError, true);
  assert.equal(aErr.structuredContent.status, "error");
  const c7Tools = [];
  registerContext7({ registerTool(t) { c7Tools.push(t); }, appendEntry() {} }, new AdapterRegistry([{
    capability: { id: "context7", operations: ["lookup"], credentials: [], strengths: ["context7"], returns: ["content"], timeoutMs: 1000, concurrency: 1, fallbackEligible: false, provenance: "test" },
    async lookup() { return [{ title: "Zod", content: "docs body", metadata: { docsPath: "/tmp/zod.txt", id: "/colinhacks/zod" } }]; },
  }]));
  const cOk = await c7Tools[0].execute("c1", { libraryId: "/colinhacks/zod" });
  assert.equal(cOk.structuredContent.status, "success");
  assert.equal(cOk.structuredContent.docsPath, "/tmp/zod.txt");
  assert.equal(cOk.structuredContent.records[0].id, "/colinhacks/zod");
  const cErr = await c7Tools[0].execute("c2", { library: "zod" });
  assert.equal(cErr.isError, true);
  assert.equal(cErr.structuredContent.status, "error");
  const fetchTools = [];
  registerWebFetch({ registerTool(t) { fetchTools.push(t); }, appendEntry() {}, on() {} }, new AdapterRegistry([]));
  const fErr = await fetchTools[0].execute("f1", { urls: "", wait: 99 }, undefined, undefined, { cwd: isolatedConfig });
  assert.equal(fErr.isError, true);
  assert.equal(fErr.structuredContent.status, "error");
  assert.ok(fErr.structuredContent.error);
});
