import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolvePreparedLane } from "../src/core/navigation-config.ts";
import { loadNavigationAutomationConfig } from "../src/core/navigation-automation-config.ts";
import { freshenGraph } from "../scripts/navigation-freshen.mjs";
import { cleanNavigation } from "../scripts/navigation-clean.mjs";
import { prepareNavigation } from "../scripts/navigation-prepare.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-nav-retired-"));
  await mkdir(join(root, ".pi", "navigation", "graphify", "graphify-out"), { recursive: true });
  const graph = join(root, ".pi", "navigation", "graphify", "graphify-out", "graph.json");
  const state = join(root, ".pi", "navigation", "state.json");
  const config = join(root, ".pi-navigation.json");
  await writeFile(graph, '{"nodes":[{"id":"existing"}]}\n');
  await writeFile(state, JSON.stringify({ indexes: { graph: { enabled: true, graphPath: ".pi/navigation/graphify/graphify-out/graph.json" } } }) + "\n");
  await writeFile(config, JSON.stringify({ graph: { enabled: true, graphPath: ".pi/navigation/graphify/graphify-out/graph.json" } }) + "\n");
  return { root, graph, state, config };
}


const cwd = new URL("..", import.meta.url).pathname;

test("legacy graph configuration is refusal-only; docs policy remains selectable and stores byte-identical", async () => {
  const { root, graph, state, config } = await fixture();
  const host = join(root, "navigation.json");
  await writeFile(host, '{"backends":{"graph":{"primary":"graphify"},"docs":{"primary":"qmd"}}}\n');
  const before = await Promise.all([graph, state, config, host].map(path => readFile(path)));
  const loaded = loadNavigationAutomationConfig({ path: host, home: root, env: {} });
  assert.ok(loaded.diagnostics.some(item => /retired Graphify/.test(item)));
  assert.equal(loaded.config.backends.graph, undefined);
  assert.equal(loaded.config.backends.docs.primary, "qmd");
  const lane = await resolvePreparedLane(root, "graph");
  assert.equal(lane.ok, false);
  assert.match(lane.reason, /retired/i);
  assert.throws(() => freshenGraph(root), /retired/i);
  await assert.rejects(prepareNavigation(["--path", root, "--backend", "graphify", "--auto"]), /retired/i);
  for (const lane of ["graph", "all", "state"]) await assert.rejects(cleanNavigation(["--path", root, "--lane", lane, "--apply"]), /retired or unknown cleanup lane/);
  const cli = spawnSync(process.execPath, ["scripts/navigation-freshen.mjs", "graph", "--path", root], { cwd, encoding: "utf8" });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /retired/i);
  const after = await Promise.all([graph, state, config, host].map(path => readFile(path)));
  for (let i = 0; i < before.length; i++) assert.deepEqual(after[i], before[i]);
});
