import assert from "node:assert/strict";
import test from "node:test";
import codeweave from "../extensions/codeweave-pi/index.ts";
import websift from "../extensions/websift/index.ts";

function describeObjectFieldsDepth1(schema) {
  if (!schema || typeof schema !== "object" || schema.type !== "object" || !schema.properties) return undefined;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return `{ ${Object.keys(schema.properties).map(key => `${key}${required.has(key) ? "" : "?"}`).join(", ")} }`;
}

test("all codeweave-pi and websift tools declare flat outputSchema within tooltap's 280-char inline cap", () => {
  const tools = [];
  const mockPi = {
    registerTool(tool) { tools.push(tool); },
    registerCommand() {},
    registerEntryRenderer() {},
    on() {},
    getActiveTools() { return []; },
    setActiveTools() {},
    appendEntry() {},
  };
  codeweave(mockPi);
  websift(mockPi);
  assert.equal(tools.length, 20);
  for (const tool of tools) {
    assert.ok(tool.outputSchema, `${tool.name} must declare outputSchema`);
    assert.equal(tool.outputSchema.type, "object", `${tool.name} outputSchema must be flat object`);
    assert.equal(tool.outputSchema.additionalProperties, false, `${tool.name} outputSchema must set additionalProperties:false`);
    assert.equal(tool.outputSchema.anyOf, undefined, `${tool.name} must not use root anyOf`);
    const blurb = describeObjectFieldsDepth1(tool.outputSchema);
    assert.ok(blurb && blurb.length <= 280, `${tool.name} depth-1 blurb exceeds 280 chars (${blurb?.length}): ${blurb}`);
  }
});
