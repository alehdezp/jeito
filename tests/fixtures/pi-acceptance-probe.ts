// Explicitly load with pi -e in a disposable Herdr pane. This is not a suite resource.
// Registered-tool calls below do not prove provider dispatch or editor interaction.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const checkout = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
const textOf = (result: any) => result.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");

function runtimeIdentity() {
  const entry = realpathSync(process.argv[1]);
  let directory = dirname(entry);
  while (true) {
    const manifest = join(directory, "package.json");
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      if (pkg.name === "@earendil-works/pi-coding-agent") return { version: pkg.version, entry, node: process.version, pid: process.pid };
    }
    const parent = dirname(directory);
    assert.notEqual(parent, directory, "Cannot identify the running Pi SDK from process.argv[1]");
    directory = parent;
  }
}

export default function piAcceptanceProbe(pi: ExtensionAPI) {
  let running = false;
  pi.registerCommand("jeito-acceptance", {
    description: "Run explicit local acceptance checks against loaded jeito tools; no provider request.",
    handler: async (args, ctx) => {
      assert.equal(running, false, "An acceptance probe is already running");
      running = true;
      const receipt: any = { status: "running", scope: "direct registered-tool execution; provider and TUI interaction not exercised", operatorStage: args.trim() || "unlabeled" };
      const pendingJobs = new Set<string>();
      let fixture: string | undefined;
      const failures: string[] = [];
      const registry = pi as ExtensionAPI & { getRegisteredTool?: (name: string) => any };
      const invoke = async (name: string, params: any, allowError = false) => {
        const tool = registry.getRegisteredTool?.(name);
        assert.equal(typeof tool?.execute, "function", `Loaded runtime has no executable ${name}`);
        const result = await tool.execute(`jeito-acceptance-${randomUUID()}`, params, allowError ? undefined : ctx.signal, undefined, ctx);
        if (name === "bash" && result.details?.jobId) pendingJobs.add(result.details.jobId);
        if (name === "jobs" && ["completed", "failed"].includes(result.details?.status) && !result.details.retainedDescendants) pendingJobs.delete(params.id);
        assert.ok(allowError || !result.isError, `${name} returned an error: ${textOf(result)}`);
        return result;
      };
      try {
        assert.equal(ctx.mode, "tui", "Run this probe in an actual interactive Pi session through Herdr");
        assert.ok(ctx.isIdle(), "Acceptance needs an idle disposable session");
        assert.equal(typeof registry.getRegisteredTool, "function", "Runtime lacks registered-tool lookup");
        receipt.runtime = runtimeIdentity();
        receipt.model = { provider: ctx.model?.provider, api: ctx.model?.api, id: ctx.model?.id };
        const inventory = pi.getAllTools();
        const owners: Record<string, string> = {};
        for (const [name, expected] of Object.entries({ bash: "extensions/shell/index.ts", jobs: "extensions/shell/index.ts", tools: "extensions/tooltap/extensions/index.ts" })) {
          const info = inventory.find(tool => tool.name === name);
          assert.ok(info?.sourceInfo?.path, `${name} has no loaded source path`);
          owners[name] = realpathSync(info.sourceInfo.path);
          assert.equal(owners[name], realpathSync(resolve(checkout, expected)), `${name} is loaded from another checkout`);
        }
        const docsInfo = inventory.find(tool => tool.name === "pi_docs");
        assert.ok(docsInfo?.sourceInfo?.path, "pi_docs must have a real loaded owner");
        owners.pi_docs = realpathSync(docsInfo.sourceInfo.path);
        receipt.owners = owners;
        const control = registry.getRegisteredTool!("tools");
        assert.deepEqual(Object.keys(control.parameters.properties).sort(), ["request"], "This acceptance check requires the native request-only control contract");
        if (pi.getActiveTools().includes("pi_docs")) {
          receipt.nativeEnablement = { status: "not exercised", reason: "pi_docs already active; schema alone cannot distinguish native from direct routing" };
        } else {
          const enabled = await invoke("tools", { request: "pi_docs" });
          assert.equal(enabled.details?.strategy, "native", "Expected native enablement, not direct or gateway routing");
          assert.ok(enabled.details.enabled.includes("pi_docs"));
          assert.ok(pi.getActiveTools().includes("pi_docs"));
          receipt.nativeEnablement = { status: "passed", strategy: enabled.details.strategy, route: enabled.details.route };
        }
        const docs = await invoke("pi_docs", {});
        assert.match(textOf(docs), /\.md\b/, "pi_docs did not return a Markdown documentation inventory");
        receipt.piDocs = { status: "passed", textBytes: Buffer.byteLength(textOf(docs)) };

        fixture = mkdtempSync(join(tmpdir(), "jeito-pi-acceptance-"));
        const release = join(fixture, "release"), script = join(fixture, "split.mjs");
        writeFileSync(script, `import fs from "node:fs"; process.stdout.write("ER"); const timer=setInterval(() => { if(fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.stdout.write("ROR: acceptance\\nERROR final line"); } }, 20);`, { mode: 0o600 });
        const split = await invoke("bash", { command: `${quote(process.execPath)} ${quote(script)}`, raw: true, background: true });
        const splitId = split.details.jobId;
        const partialDeadline = Date.now() + 5_000;
        let partial;
        do {
          partial = await invoke("jobs", { id: splitId, delta: true, filter: "ERROR" });
          if (partial.details.capturedBytes > 0) break;
          assert.ok(Date.now() < partialDeadline, "Shell never captured the initial split-line bytes");
          await pause(100);
        } while (true);
        assert.equal(partial.details.status, "running");
        assert.equal(partial.details.capturedBytes, 2);
        assert.equal(partial.details.pendingLineBytes, 2);
        assert.equal(partial.details.snapshotEnd, 0);
        writeFileSync(release, "continue", { mode: 0o600 });
        const finished = await invoke("jobs", { id: splitId, wait: 5, delta: true, filter: "ERROR" });
        assert.equal(finished.details.status, "completed");
        assert.match(textOf(finished), /ERROR: acceptance\nERROR final line/);
        assert.equal(finished.details.pendingLineBytes, 0);
        assert.equal(finished.details.snapshotEnd, Buffer.byteLength("ERROR: acceptance\nERROR final line"));
        receipt.splitLine = { status: "passed", initialBytes: 2, initialCursor: 0, finalCursor: finished.details.snapshotEnd };

        const slow = await invoke("bash", { command: `printf '%s\\n' ${quote("a".repeat(30) + "!")}`, raw: true, background: true });
        const slowId = slow.details.jobId;
        const settled = await invoke("jobs", { id: slowId, wait: 5 }); // No delta cursor consumed.
        assert.equal(settled.details.status, "completed");
        let beats = 0, failure: unknown;
        const heartbeat = setInterval(() => beats++, 20), began = Date.now();
        try { await invoke("jobs", { id: slowId, delta: true, filter: "^(a+)+$" }); }
        catch (error) { failure = error; }
        finally { clearInterval(heartbeat); }
        const durationMs = Date.now() - began;
        assert.ok(failure instanceof Error, "Pathological regex did not reject");
        assert.match(failure.message, /timed out.*cursor unchanged/);
        assert.ok(durationMs < 3_000 && beats >= 5, "Regex budget failed or blocked the Pi event loop");
        const retry = await invoke("jobs", { id: slowId, delta: true, filter: "!$" });
        assert.match(textOf(retry), /a{30}!/);
        assert.equal(retry.details.snapshotStart, 0);
        assert.equal(retry.details.snapshotEnd, 32);
        receipt.regex = { status: "passed", durationMs, heartbeatTicks: beats, retryStart: 0, retryEnd: 32 };
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      } finally {
        for (const id of pendingJobs) {
          try {
            const signalled = await invoke("jobs", { id, signal: "term" }, true);
            assert.ok(!signalled.isError, `Failed to terminate probe job ${id}`);
            const stopped = await invoke("jobs", { id, wait: 2 }, true);
            assert.ok(["completed", "failed"].includes(stopped.details?.status) && !stopped.details.retainedDescendants, `Probe job ${id} still owns running work`);
          } catch (error) { failures.push(`Cleanup ${id}: ${error instanceof Error ? error.message : String(error)}`); }
        }
        if (fixture && !pendingJobs.size) {
          try { rmSync(fixture, { recursive: true, force: true }); }
          catch (error) { failures.push(`Probe file cleanup: ${error instanceof Error ? error.message : String(error)}`); }
        }
        running = false;
      }
      receipt.status = failures.length ? "failed" : "passed";
      receipt.cleanup = { status: pendingJobs.size || (fixture && existsSync(fixture)) ? "failed" : "passed", pendingJobs: [...pendingJobs], probeFilesRemoved: !fixture || !existsSync(fixture), ...(fixture && existsSync(fixture) ? { retainedProbeFiles: fixture } : {}), retainedShellLogs: "owned by Pi until session shutdown" };
      if (failures.length) receipt.errors = failures;
      pi.sendMessage({ customType: "jeito-acceptance", content: JSON.stringify(receipt, null, 2), display: true }, { triggerTurn: false });
      if (failures.length) throw new Error(`jeito acceptance failed: ${failures.join("; ")}`);
    },
  });
}
