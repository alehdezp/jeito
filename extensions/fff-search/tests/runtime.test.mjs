import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Result } from "better-result";
import { execFileSync } from "node:child_process";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { FffRuntime } from "../src/fff.ts";


test("a finder initialized after disposal is destroyed once and cannot reactivate concurrent callers", async () => {
  let complete, destroys = 0, starts = 0;
  const pending = new Promise(resolve => { complete = resolve; });
  const finder = { destroy() { destroys++; } };
  class DeferredRuntime extends FffRuntime {
    async initialize() { starts++; return pending; }
  }
  const runtime = new DeferredRuntime("/fixture");
  const one = runtime.ensure(), two = runtime.ensure();
  runtime.dispose(); runtime.dispose();
  complete(Result.ok(finder));
  const results = await Promise.all([one, two]);
  assert.ok(results.every(result => result.isErr()));
  assert.equal(starts, 1);
  assert.equal(destroys, 1);
  assert.ok((await runtime.ensure()).isErr());
  assert.equal(starts, 1);
  assert.equal(destroys, 1);
});

test("externally supplied finders keep their owner and warm-up cannot query one after disposal", async () => {
  let complete, destroys = 0, healthChecks = 0, began;
  const started = new Promise(resolve => { began = resolve; });
  const finder = {
    destroy() { destroys++; },
    waitForScan() { began(); return new Promise(resolve => { complete = resolve; }); },
    healthCheck() { healthChecks++; throw new Error("must not inspect a disposed runtime"); },
  };
  const runtime = new FffRuntime("/fixture", { finder });
  const warmed = runtime.warm();
  await started;
  runtime.dispose();
  complete({ ok: true, value: true });
  assert.ok((await warmed).isErr());
  assert.equal(destroys, 0);
  assert.equal(healthChecks, 0);
});

test("autocomplete runtime initializes, searches, tracks selection and disposes with the upgraded engine", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "fff-runtime-test-")));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, ".agent");
	const runtime = new FffRuntime(join(root, "nested"));
	try {
		assert.equal(getAgentDir(), join(root, ".agent"), "test must not write host-owned databases");
		await mkdir(join(root, "nested"));
		execFileSync("git", ["init", "-q", root]);
		await writeFile(join(root, "AutocompleteNeedle.ts"), "export const needle = true;\n");
		const warmed = await runtime.warm(10_000);
		assert.ok(warmed.isOk(), warmed.isErr() ? warmed.error.message : "");
		let found = false;
		for (let attempt = 0; attempt < 100; attempt++) {
			const result = await runtime.searchFileCandidates("AutocompleteNeedle");
			assert.ok(result.isOk(), result.isErr() ? result.error.message : "");
			found = result.value.some(candidate => candidate.item.relativePath === "AutocompleteNeedle.ts" && candidate.insertionPath === "../AutocompleteNeedle.ts");
			if (found) break;
			await delay(100);
		}
		assert.ok(found, "production runtime must return the indexed candidate");
		const tracked = await runtime.trackQuery("AutocompleteNeedle", "../AutocompleteNeedle.ts");
		assert.ok(tracked.isOk(), tracked.isErr() ? tracked.error.message : "");
		const anchored = await runtime.searchFileCandidates("../AutocompleteNeedle");
		assert.ok(anchored.isOk());
		assert.ok(anchored.value.some(candidate => candidate.item.fileName === "AutocompleteNeedle.ts"));
	} finally {
		runtime.dispose();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(root, { recursive: true, force: true });
	}
});

test("already initialized native handles cannot be used after synchronous disposal at an await boundary", async () => {
  for (const operation of [
    runtime => runtime.warm(),
    runtime => runtime.trackQuery("file", "file.ts"),
    runtime => runtime.searchFileCandidates("file"),
  ]) {
    let calls = 0, destroys = 0;
    const finder = {
      destroy() { destroys++; },
      waitForScan() { calls++; throw new Error("late native call"); },
      trackQuery() { calls++; throw new Error("late native call"); },
      fileSearch() { calls++; throw new Error("late native call"); },
    };
    class ReadyRuntime extends FffRuntime { async initialize() { return Result.ok(finder); } }
    const runtime = new ReadyRuntime("/fixture");
    assert.ok((await runtime.ensure()).isOk());
    const pending = operation(runtime);
    runtime.dispose();
    const result = await pending;
    assert.ok(result.isErr());
    assert.match(result.error.message, /disposed/);
    assert.equal(calls, 0);
    assert.equal(destroys, 1);
  }
});
