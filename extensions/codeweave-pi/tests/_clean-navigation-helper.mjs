import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import jeitoCodeweavePiExtension from "../index.ts";

export function makePi() {
  const tools = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    on() {},
    getActiveTools() { return []; },
    setActiveTools() {},
    tool(name) { const tool = tools.get(name); assert.ok(tool, `missing tool ${name}`); return tool; },
    tools,
  };
}

export function registerCleanPi() {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  return pi;
}

export async function tempProject(prefix = "pi-nav-clean-") {
  const cwd = await mkdtemp(join(tmpdir(), prefix));
  await writeFile(join(cwd, "README.md"), "# Fixture\n");
  return cwd;
}

export async function callTool(pi, cwd, name, params = {}) {
  const result = await pi.tool(name).execute(`test-${name}`, params, undefined, undefined, { cwd });
  return result.content.map(part => part.type === "text" ? part.text : "").join("\n");
}
