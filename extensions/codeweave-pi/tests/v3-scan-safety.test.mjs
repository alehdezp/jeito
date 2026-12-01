import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";

function makePi() {
  const tools = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    on() {},
    getActiveTools() { return []; },
    setActiveTools() {},
    tool(name) { const tool = tools.get(name); assert.ok(tool, `missing ${name}`); return tool; },
  };
}

async function call(pi, cwd, name, params) {
  const result = await pi.tool(name).execute(`scan-${name}`, params, undefined, undefined, { cwd });
  return result.content.map(part => part.type === "text" ? part.text : "").join("\n");
}


test("clean-break navigation rejects retired tool routes and old selector fields", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "pi-nav-scan-clean-"));
  await writeFile(join(cwd, "README.md"), "# Fixture\n");

  assert.throws(() => pi.tool("explore"), /missing explore/);
  assert.throws(() => pi.tool("trace"), /missing trace/);
  const text = await call(pi, cwd, "grep", { pattern: "overview", view: "map", relation: "path" });
  assert.match(text, /INVALID CALL: grep[\s\S]*nothing ran/i);
  assert.doesNotMatch(text, /README\.md|Graph map:|NODE |EDGE /);
});

test("public documentation boundary exposes docs_search without legacy actions", () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const tool = pi.tool("docs_search");
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["glob", "limit", "page", "path", "query", "scope"]);
  assert.equal(Object.hasOwn(tool.parameters.properties, "action"), false);
  assert.throws(() => pi.tool("docs"), /missing docs/);
});

test("retired Graphify store survives absent Explore/Trace routes", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "pi-nav-graph-clean-"));
  const graphPath = join(cwd, ".pi", "navigation", "graphify", "graphify-out", "graph.json");
  await mkdir(join(cwd, ".pi", "navigation", "graphify", "graphify-out"), { recursive: true });
  await writeFile(graphPath, "{}\n");
  assert.throws(() => pi.tool("trace"), /missing trace/);
  assert.throws(() => pi.tool("explore"), /missing explore/);
  assert.equal(await readFile(graphPath, "utf8"), "{}\n");
});

test("ranked Grep retains caller evidence when CRG is unavailable", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "pi-nav-native-clean-"));
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "src", "main.ts"), "export function main() {}\n");
  await writeFile(join(cwd, "src", "entry.ts"), "import { main } from './main.js';\nmain();\n");

  const text = await call(pi, cwd, "grep", { target: "src/main.ts::main", focus: ["callers"] });
  assert.match(text, /main|src\/entry\.ts/);
  assert.doesNotMatch(text, /INVALID CALL/);
});
