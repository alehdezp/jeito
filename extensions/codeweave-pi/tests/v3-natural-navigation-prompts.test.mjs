import assert from "node:assert/strict";
import test from "node:test";

import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import jeitoCodeweavePiExtension from "../index.ts";
import { callTool, makePi, registerCleanPi, tempProject } from "./_clean-navigation-helper.mjs";

test("natural docs prompt is represented by docs search and fails closed when unprepared", async () => {
  const pi = registerCleanPi();
  const cwd = await tempProject("pi-natural-clean-docs-");
  const text = await callTool(pi, cwd, "docs_search", { query: "setup docs", scope: cwd });
  assert.match(text, /UNAVAILABLE: Docs search is not enabled/);
  assert.doesNotMatch(text, /grep|find|fallback result/i);
});

test("natural edit-tag questions remain proof/edit-boundary concerns for read", async () => {
  const pi = registerCleanPi();
  const fields = Object.keys(pi.tool("read").parameters.properties).sort();
  assert.deepEqual(fields, ["path", "paths"]);
});

test("read-only tool results cannot bypass suppression at the docs cadence", async (t) => {
  const cwd = await tempProject("pi-cadence-suppression-");
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".git"));
  const config = join(cwd, "automation.json");
  await writeFile(config, JSON.stringify({ automation: { mode: "aggressive" } }));
  const overrides = { PI_NAV_AUTOMATION_CONFIG: config, PI_NAV_NO_AUTO_SETUP: "0", PI_NAV_READ_ONLY: "0", PI_JEITO_HOST_PATCH: "off" };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const launches = t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    child.unref = () => queueMicrotask(() => child.emit("close", 0));
    return child;
  });
  syncBuiltinESMExports();
  const hooks = new Map();
  const pi = makePi();
  pi.on = (name, handler) => hooks.set(name, handler);
  jeitoCodeweavePiExtension(pi);
  const result = hooks.get("tool_result");
  for (let i = 0; i < 10; i++) await result({ toolName: "grep" }, { cwd, readOnly: true });
  assert.equal(launches.mock.callCount(), 0);
  await assert.rejects(access(join(cwd, ".pi")), { code: "ENOENT" });
  // Positive control: the same cadence still starts permitted work, but never a real child here.
  for (let i = 0; i < 10; i++) await result({ toolName: "grep" }, { cwd });
  assert.equal(launches.mock.callCount(), 1);
});
