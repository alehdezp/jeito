import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { cleanNavigation } from "../scripts/navigation-clean.mjs";

async function fixture() {
  return mkdtemp(join(tmpdir(), "pi-nav-clean-"));
}

async function touch(file, content = "x") {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function makeRepo() {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, ".pi", "navigation", "state.json"), JSON.stringify({ indexes: { graph: { graphPath: "packages/core/graphify-out/graph.json" } } }));
  await touch(join(root, ".pi", "navigation-setup.log.jsonl"), `${JSON.stringify({ backend: "graphify", lane: "graph", writes: ["packages/core/graphify-out/graph.json"], command: ["graphify", "update", "packages/core"] })}\n`);
  await touch(join(root, ".pi", "navigation", "crg", "graph.db"));
  await touch(join(root, ".pi", "navigation", "qmd", "index.sqlite"), "{}\n");
  await touch(join(root, ".pi-navigation.json"), JSON.stringify({ graph: { enabled: true, graphPath: "packages/core/graphify-out/graph.json" } }));
  await touch(join(root, "packages", "core", "graphify-out", "graph.json"));
  await touch(join(root, "unrecorded", "graphify-out", "graph.json"));
  await touch(join(root, "global-cache", "semble", "index.json"));
  return root;
}

test("navigation clean dry-run lists exact owned artifacts without deleting", async () => {
  const root = await makeRepo();
  const result = await cleanNavigation(["--path", root, "--dry-run"]);
  const paths = result.planned.map(item => item.path).sort();

  assert.equal(result.mode, "dry-run");
  assert.deepEqual(paths, [".pi/navigation/qmd"]);
  assert.equal(existsSync(join(root, "packages", "core", "graphify-out", "graph.json")), true);
  assert.equal(existsSync(join(root, "unrecorded", "graphify-out", "graph.json")), true);
  assert.equal(existsSync(join(root, "global-cache", "semble", "index.json")), true);
});

test("navigation clean apply removes only recorded harness-owned artifacts", async () => {
  const root = await makeRepo();
  const result = await cleanNavigation(["--path", root, "--apply"]);

  assert.equal(result.status, "success");
  assert.equal(existsSync(join(root, ".pi", "navigation", "state.json")), true, "mixed navigation state stays untouched");
  assert.equal(existsSync(join(root, ".pi", "navigation-setup.log.jsonl")), true, "audit removal is a separate explicit lane");
  assert.equal(await readFile(join(root, ".pi", "navigation", "crg", "graph.db"), "utf8"), "x", "retirement never deletes existing code stores");
  assert.equal(existsSync(join(root, ".pi", "navigation", "qmd")), false);
  assert.equal(existsSync(join(root, "packages", "core", "graphify-out")), true);
  assert.equal(existsSync(join(root, "unrecorded", "graphify-out", "graph.json")), true);
  assert.equal(existsSync(join(root, "global-cache", "semble", "index.json")), true);
  assert.equal(existsSync(join(root, ".pi-navigation.json")), true);
});

test("navigation clean refuses graph and all lanes before mutation", async () => {
  const root = await makeRepo();
  for (const lane of ["graph", "all"]) await assert.rejects(cleanNavigation(["--path", root, "--lane", lane, "--apply"]), /retired or unknown cleanup lane/);
  assert.equal(existsSync(join(root, "packages", "core", "graphify-out", "graph.json")), true);
  assert.equal(existsSync(join(root, ".pi", "navigation", "state.json")), true);
});

test("navigation clean cannot remove immutable Graphify generations or current pointers", async () => {
  const root = await makeRepo();
  const generation = join(root, ".pi", "navigation", "graphify", "generations", "verified-one");
  await touch(join(generation, "graph.json"), JSON.stringify({ nodes: [], edges: [] }));
  await touch(join(generation, "manifest.json"), JSON.stringify({}));
  await touch(join(root, ".pi", "navigation", "graphify", "current.json"), JSON.stringify({ id: "verified-one", artifactPath: generation }));
  await assert.rejects(cleanNavigation(["--path", root, "--lane", "graph", "--apply"]), /retired or unknown cleanup lane/);
  assert.equal(existsSync(join(generation, "graph.json")), true);
  assert.equal(existsSync(join(generation, "manifest.json")), true);
  assert.equal(existsSync(join(root, ".pi", "navigation", "graphify", "current.json")), true);
});

test("navigation clean CLI emits JSON and package script exists", async () => {
  const root = await makeRepo();
  const run = spawnSync(process.execPath, ["scripts/navigation-clean.mjs", "--path", root, "--lane", "docs", "--dry-run", "--json"], {
    cwd: new URL("..", import.meta.url).pathname,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.mode, "dry-run");
  assert.deepEqual(parsed.artifacts, [".pi/navigation/qmd"]);

  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["nav:clean"], "node scripts/navigation-clean.mjs");
});

test("retired architecture cleanup is refused before filesystem mutation", async () => {
  const root = await makeRepo();
  await assert.rejects(cleanNavigation(["--path", root, "--lane", "architecture", "--apply"]), /retired or unknown cleanup lane/);
  await assert.rejects(cleanNavigation({ path: root, lane: "architecture", apply: true }), /retired or unknown cleanup lane/);
  assert.equal(await readFile(join(root, ".pi", "navigation", "crg", "graph.db"), "utf8"), "x");
});
