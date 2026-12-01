import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { prepareNavigation, renderText } from "../scripts/navigation-prepare.mjs";

async function fixture() {
  return mkdtemp(join(tmpdir(), "pi-nav-prepare-"));
}

async function touch(path, content = "x") {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}


async function fakeBin(root, name) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const file = join(bin, name);
  await writeFile(file, "#!/usr/bin/env sh\nexit 0\n");
  await chmod(file, 0o755);
  return bin;
}





test("navigation prepare dry-run plans without writing audit log", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  const result = await prepareNavigation(["--path", root, "--backend", "qmd"], { env: { PATH: process.env.PATH } });
  assert.equal(result.mode, "dry-run");
  assert.equal(result.dryRun, true);
  assert.equal(result.root, await realpath(root));
  assert.equal(result.plan.actions.length, 1);
  assert.equal(result.plan.actions[0].backend, "qmd");
  assert.equal(existsSync(join(root, ".pi", "navigation-setup.log.jsonl")), false);
});

test("navigation prepare rejects the obsolete Tilth backend without creating setup state", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  await assert.rejects(
    () => prepareNavigation(["--path", root, "--auto", "--backend", "tilth"], { env: { PATH: process.env.PATH } }),
    /unknown backend: tilth/i,
  );
  assert.equal(existsSync(join(root, ".pi", "navigation-setup.log.jsonl")), false);
});




test("navigation prepare CLI emits JSON dry-run output", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  const run = spawnSync(process.execPath, ["scripts/navigation-prepare.mjs", "--path", root, "--dry-run", "--backend", "qmd", "--json"], {
    cwd: new URL("..", import.meta.url).pathname,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.mode, "dry-run");
  assert.equal(parsed.root, await realpath(root));
  assert.equal(parsed.plan.actions[0].backend, "qmd");
});

test("navigation prepare dry-run does not substitute project include for an explicit sibling path", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  const configuredScope = "agent/extensions/codeweave-pi";
  const requestedScope = "agent/extensions/time-context";
  await touch(join(root, configuredScope, "README.md"), "# Configured scope\n");
  await touch(join(root, requestedScope, "README.md"), "# Explicitly requested sibling scope\n");
  await touch(join(root, ".pi-navigation.json"), JSON.stringify({
    scope: { include: [configuredScope] },
  }));
  const result = await prepareNavigation(["--path", join(root, requestedScope), "--dry-run", "--backend", "qmd"], { env: { PATH: process.env.PATH ?? "" } });
  const action = result.plan.actions.find(item => item.backend === "qmd");
  assert.ok(action, JSON.stringify(result.plan.actions, null, 2));
  assert.equal(result.root, await realpath(root));
  assert.equal(result.plan.scopePlan.mode, "guided");
  assert.deepEqual(result.plan.scopePlan.selectedScopes, [requestedScope]);
  assert.match(result.plan.scopePlan.reason, /outside project scope override/);
  assert.equal(action.scope, requestedScope);
  assert.notEqual(action.policy, "blocked");
  assert.notEqual(action.command.indexOf("--scope"), -1, JSON.stringify(action.command));
  assert.equal(action.command[action.command.indexOf("--scope") + 1], requestedScope);
  assert.ok(!action.command.includes(configuredScope), JSON.stringify(action.command));
});








test("navigation prepare rejects the retired CRG backend and still plans QMD", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "README.md"), "# Overview\n\nretired backend contract\n");
  await assert.rejects(
    () => prepareNavigation(["--path", root, "--auto", "--backend", "crg"], { env: { PATH: process.env.PATH ?? "" } }),
    error => /crg/i.test(error.message) && /unknown backend|retired/i.test(error.message),
  );
  assert.equal(existsSync(join(root, ".pi")), false, "a retired backend must be rejected before any setup state exists");

  const result = await prepareNavigation(["--path", root, "--dry-run", "--backend", "qmd"],
    { env: { PATH: process.env.PATH ?? "" } });
  assert.equal(result.plan.actions.some(item => item.backend === "crg"), false);
  assert.equal(result.plan.actions[0].backend, "qmd", JSON.stringify(result.plan.actions, null, 2));
  assert.match(result.plan.actions[0].command.join(" "), /navigation-freshen\.mjs docs/);
});


test("navigation prepare never plans the retired CRG backend in a non-git folder without explicit project settings", async () => {
  const root = await fixture();
  await touch(join(root, "src", "main.ts"), "export function main() { return 1; }\n");
  const result = await prepareNavigation(["--path", root, "--dry-run", "--trigger", "session_start"], { env: { PATH: process.env.PATH ?? "" } });
  assert.deepEqual(result.plan.actions.filter(item => item.backend === "crg"), [], JSON.stringify(result.plan.actions, null, 2));
  assert.ok(result.plan.actions.every(item => item.backend === "qmd"),
    JSON.stringify(result.plan.actions.map(item => item.backend)));
  assert.equal(existsSync(join(root, ".pi", "navigation", "crg")), false);
});





test("navigation prepare CLI text includes controlled setup confirmation prompt", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, "src", "main.ts"), "export {};\n");
  const run = spawnSync(process.execPath, ["scripts/navigation-prepare.mjs", "--path", root, "--dry-run", "--backend", "qmd"], {
    cwd: new URL("..", import.meta.url).pathname,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Confirm navigation setup before anything is written/);
  assert.match(run.stdout, /Scope:/);
  assert.match(run.stdout, /Expected writes:/);
  assert.match(run.stdout, /Audit log: .*setup\.log\.jsonl/);
  assert.match(run.stdout, /Provider\/model\/network risk:/);
  assert.match(run.stdout, /Quality gates:/);
  assert.match(run.stdout, /Undo\/retry:/);
});

test("navigation prepare honors project scope and automation overrides", async () => {
  const root = await fixture();
  await mkdir(join(root, ".git"));
  await touch(join(root, ".pi-navigation.json"), JSON.stringify({
    scope: { include: ["packages/core"], exclude: ["fixtures/noisy"] },
    automation: { allowAutoPrepare: false },
  }));
  await touch(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  await touch(join(root, "packages", "core", "package.json"), JSON.stringify({ name: "core" }));
  await touch(join(root, "packages", "core", "src", "main.ts"), "export {};\n");
  await touch(join(root, "packages", "api", "package.json"), JSON.stringify({ name: "api" }));
  await touch(join(root, "packages", "api", "src", "server.ts"), "export {};\n");
  const result = await prepareNavigation(["--path", root, "--dry-run", "--backend", "qmd", "--query", "Help me understand this repo"], { env: { PATH: process.env.PATH ?? "" } });
  assert.deepEqual(result.config.projectScope.include, ["packages/core"]);
  assert.deepEqual(result.config.projectScope.exclude, ["fixtures/noisy"]);
  assert.equal(result.config.allowAutoPrepare, false);
  assert.deepEqual(result.plan.scopePlan.selectedScopes, ["packages/core"]);
  assert.equal(result.plan.actions[0].policy, "guided");
  assert.ok(result.plan.actions[0].reasons.some(reason => /disables automatic prepare/.test(reason)));
});

test("package scripts expose nav:prepare", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["nav:prepare"], "node scripts/navigation-prepare.mjs");
});
