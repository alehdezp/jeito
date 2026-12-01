import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildPiSup } from "./scripts/build-pi-sup.mjs";
import idleHibernate, {
  PRE_HIBERNATE_HOOKS_KEY,
  SHELL_ACTIVE_JOBS_KEY,
  SUPERVISOR_PID_KEY,
  TIMER_KEY,
  UNSUB_INPUT_KEY,
  getActiveShellJobCount,
  readSupervisorPid,
  resolveSupervisorBinary,
  runPreHibernateHooks,
} from "./index.ts";

function resetGlobals() {
  const g = globalThis as Record<symbol, unknown>;
  const t = g[TIMER_KEY] as ReturnType<typeof setInterval> | undefined;
  if (t) clearInterval(t);
  delete g[TIMER_KEY];
  delete g[UNSUB_INPUT_KEY];
  delete g[SUPERVISOR_PID_KEY];
  delete g[SHELL_ACTIVE_JOBS_KEY];
  delete g[PRE_HIBERNATE_HOOKS_KEY];
}

function makeFakeApi() {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const commands: Record<string, { description: string; handler: (...args: any[]) => any }> = {};
  const api: any = {
    on(event: string, fn: (...args: any[]) => any) {
      handlers[event] = fn;
    },
    registerCommand(name: string, spec: { description: string; handler: (...args: any[]) => any }) {
      commands[name] = spec;
    },
  };
  return { api, handlers, commands };
}

test("fast-exits with 0 timers and 0 commands when not under pi-sup or when ppid mismatches supervisor PID", () => {
  resetGlobals();
  // 1. Plain environment (no PI_HIBERNATE_SUPERVISOR_PID)
  {
    const { api, handlers, commands } = makeFakeApi();
    idleHibernate(api, { env: {}, ppid: 5000 });
    assert.equal(Object.keys(handlers).length, 0);
    assert.equal(Object.keys(commands).length, 0);
  }

  // 2. Leaked PI_HIBERNATE_SUPERVISOR_PID in grandchild (ppid !== supervisorPid)
  {
    resetGlobals();
    const env: NodeJS.ProcessEnv = {
      PI_HIBERNATE_SUPERVISOR_PID: "4242",
      HERDR_ENV: "1",
      HERDR_SOCKET_PATH: "/tmp/herdr.sock",
      HERDR_PANE_ID: "pane-1",
    };
    const { api, handlers, commands } = makeFakeApi();
    idleHibernate(api, { env, ppid: 9999 });
    assert.equal(env.PI_HIBERNATE_SUPERVISOR_PID, undefined, "must still scrub leaked env var");
    assert.equal(Object.keys(handlers).length, 0, "mismatched ppid must never arm hibernation");
    assert.equal(Object.keys(commands).length, 0);
  }

  // 3. Exact ppid match succeeds
  {
    resetGlobals();
    const env: NodeJS.ProcessEnv = { PI_HIBERNATE_SUPERVISOR_PID: "4242" };
    assert.equal(readSupervisorPid(env, 4242), "4242");
    assert.equal(env.PI_HIBERNATE_SUPERVISOR_PID, undefined);
  }
  resetGlobals();
});

test("blocks on active ShellSession jobs, ignores idle LSP children, and invokes preHibernateHooks before ctx.shutdown()", async () => {
  resetGlobals();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jeito-hibernate-test-"));
  const sessionFile = path.join(tmpDir, "session.jsonl");
  fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "s1" }) + "\n");

  try {
    const env: NodeJS.ProcessEnv = {
      PI_HIBERNATE_SUPERVISOR_PID: "7777",
      HERDR_ENV: "1",
      HERDR_SOCKET_PATH: "/tmp/fake-herdr.sock",
      HERDR_PANE_ID: "pane-42",
    };
    const g = globalThis as Record<symbol, unknown>;
    let activeJobs = 2;
    g[SHELL_ACTIVE_JOBS_KEY] = () => activeJobs;

    const hookOrder: string[] = [];
    const hooks = new Set<() => Promise<void>>([
      async () => {
        hookOrder.push("lsp-shutdown");
      },
    ]);
    g[PRE_HIBERNATE_HOOKS_KEY] = hooks;

    const { api, handlers, commands } = makeFakeApi();
    idleHibernate(api, {
      env,
      ppid: 7777,
      stateDir: tmpDir,
      herdrRequest: async (method) => {
        if (method === "pane.get") return { pane: { focused: false, agent_status: "idle" } } as any;
        if (method === "pane.read") return { read: { text: "saved-screen" } } as any;
        return null;
      },
    });

    const notifications: Array<{ msg: string; level: string }> = [];
    const ctx: any = {
      mode: "tui",
      isIdle: () => true,
      hasPendingMessages: () => false,
      ui: {
        getEditorText: () => "",
        notify: (msg: string, level: string) => notifications.push({ msg, level }),
      },
      sessionManager: {
        getSessionFile: () => sessionFile,
        getEntries: () => [{ type: "message", message: { role: "user", content: "hi" } }],
      },
      shutdown: () => {
        hookOrder.push("ctx-shutdown");
      },
    };

    handlers.session_start({}, ctx);

    // 1. Active background shell jobs block hibernation cleanly
    assert.equal(getActiveShellJobCount(), 2);
    await commands.hibernate.handler("", ctx);
    assert.equal(hookOrder.length, 0);
    assert.match(notifications[0]?.msg ?? "", /active background shell jobs \(2\)/);

    // 2. Once shell jobs finish, hibernation runs preHibernateHooks BEFORE ctx.shutdown() and writes .arm/.screen
    activeJobs = 0;
    await commands.hibernate.handler("", ctx);
    assert.deepEqual(hookOrder, ["lsp-shutdown", "ctx-shutdown"]);
    assert.equal(fs.readFileSync(path.join(tmpDir, "7777.arm"), "utf8"), `${sessionFile}\npane-42\n`);
    assert.equal(fs.readFileSync(path.join(tmpDir, "7777.screen"), "utf8"), "saved-screen");

    handlers.session_shutdown?.({}, ctx);
  } finally {
    resetGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runPreHibernateHooks isolates throwing hooks and returns count", async () => {
  resetGlobals();
  const g = globalThis as Record<symbol, unknown>;
  let secondRan = false;
  g[PRE_HIBERNATE_HOOKS_KEY] = new Set([
    () => {
      throw new Error("boom");
    },
    async () => {
      secondRan = true;
    },
  ]);
  const ran = await runPreHibernateHooks(500);
  assert.equal(ran, 2);
  assert.equal(secondRan, true);
  assert.equal(typeof resolveSupervisorBinary("/tmp/home"), "string");
  resetGlobals();
});

test("compiled pi-sup preserves --model, --thinking, and -e flags on wake while stripping duplicate session flags", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX only");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jeito-pisup-test-"));
  const outBin = path.join(tmpDir, "pi-sup");
  try {
    const built = buildPiSup({ outPath: outBin, silent: true });
    if (built.skipped && built.reason === "no-compiler") {
      t.skip("no C compiler present");
      return;
    }
    assert.equal(built.ok, true, `buildPiSup failed: ${built.stderr ?? built.reason}`);

    // Test 1: Preserve --model, --thinking, -e; strip --session <old>, --session=..., -c, -r
    const res = spawnSync(
      outBin,
      [
        "--print-wake-argv",
        "/tmp/new-session.jsonl",
        "/usr/local/bin/node",
        "--memory-saver-mode",
        "/opt/pi/dist/bundle/cli.js",
        "--model",
        "anthropic/claude-sonnet-4-5",
        "--thinking",
        "high",
        "-e",
        "/tmp/custom-ext.ts",
        "--session",
        "/tmp/old-session.jsonl",
        "--session=/tmp/other.jsonl",
        "-c",
        "--resume",
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    const args = res.stdout.trim().split("\n");
    assert.deepEqual(args, [
      "/usr/local/bin/node",
      "--memory-saver-mode",
      "/opt/pi/dist/bundle/cli.js",
      "--model",
      "anthropic/claude-sonnet-4-5",
      "--thinking",
      "high",
      "-e",
      "/tmp/custom-ext.ts",
      "--session",
      "/tmp/new-session.jsonl",
    ]);

    // Test 2: FRESH wake preserves flags without appending --session
    const freshRes = spawnSync(
      outBin,
      [
        "--print-wake-argv",
        "FRESH",
        "/usr/local/bin/node",
        "/opt/pi/dist/bundle/cli.js",
        "--",
        "--model",
        "openai/gpt-5.4",
        "-c",
      ],
      { encoding: "utf8" },
    );
    assert.equal(freshRes.status, 0, freshRes.stderr);
    assert.deepEqual(freshRes.stdout.trim().split("\n"), [
      "/usr/local/bin/node",
      "/opt/pi/dist/bundle/cli.js",
      "--model",
      "openai/gpt-5.4",
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
