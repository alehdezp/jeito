import assert from "node:assert/strict";
import { execFileSync, execSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  BUILTIN_SERVERS,
  isWarm,
  resolveServerLaunchPlan,
  shutdownAllLspServices,
  shutdownTurnScopedLspServices,
} from "../src/core/lsp-client.ts";
import { prewarmLspForFile } from "../src/core/lsp-validation.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { acquireKernelFileLock } from "../src/core/pi-nav-native.ts";
import { computeTag } from "../src/core/snapshot-store.ts";
import { registerLspValidateTool } from "../src/tools/lsp-validate.ts";

test("resolveServerLaunchPlan honors polyglot budgets and tsconfig references[] compatibility", () => {
  const tsSpec = BUILTIN_SERVERS.find(s => s.id === "typescript");
  const pySpec = BUILTIN_SERVERS.find(s => s.id === "python");
  const goSpec = BUILTIN_SERVERS.find(s => s.id === "go");
  const rsSpec = BUILTIN_SERVERS.find(s => s.id === "rust");
  const cppSpec = BUILTIN_SERVERS.find(s => s.id === "clangd");
  assert.ok(tsSpec && pySpec && goSpec && rsSpec && cppSpec);

  // Polyglot multi-agent budgets are encoded directly in BUILTIN_SERVERS:
  assert.equal(goSpec.commands[0]?.env?.({ root: "/tmp", pid: 1 })?.GOMEMLIMIT, process.env.GOMEMLIMIT ?? "1024MiB");
  assert.equal(goSpec.commands[0]?.env?.({ root: "/tmp", pid: 1 })?.GOMAXPROCS, process.env.GOMAXPROCS ?? "2");
  assert.equal(rsSpec.commands[0]?.env?.({ root: "/tmp", pid: 1 })?.RAYON_NUM_THREADS, process.env.RAYON_NUM_THREADS ?? "2");
  assert.equal(rsSpec.commands[0]?.env?.({ root: "/tmp", pid: 1 })?.CARGO_BUILD_JOBS, process.env.CARGO_BUILD_JOBS ?? "2");
  assert.deepEqual(cppSpec.commands[0]?.args, ["--background-index=false", "-j=2"]);

  // Vite-style solution tsconfig with baseUrl inside referenced tsconfig.app.json must fall back off tsrs:
  const dir = mkdtempSync(join(tmpdir(), "jeito-tsconfig-refs-"));
  try {
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ files: [], references: [{ path: "./tsconfig.app.json" }] }));
    writeFileSync(join(dir, "tsconfig.app.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", target: "ES2022", moduleResolution: "Bundler" } }));
    const plan = resolveServerLaunchPlan(tsSpec, dir, dir);
    if (plan) {
      assert.notEqual(plan.command, "tsrs", "referenced tsconfig.app.json with baseUrl must NOT select TS7 tsrs");
      assert.equal(plan.lifecycle, "idle-pooled");
    }

    // Explicit pyrightconfig.json must keep Python on pyright rather than overriding with ty/pyrefly:
    writeFileSync(join(dir, "pyrightconfig.json"), "{}\n");
    const pyPlan = resolveServerLaunchPlan(pySpec, dir, dir);
    if (pyPlan) {
      assert.notEqual(pyPlan.command, "ty", "pyrightconfig.json must opt out of ty override");
      assert.notEqual(pyPlan.command, "pyrefly", "pyrightconfig.json must opt out of pyrefly override");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("turn-scoped native tsrs & ty: 0 MB on read() prewarm, Turn-1 inline edit() errors, 0 surviving procs on turn end", async (t) => {
  const tsSpec = BUILTIN_SERVERS.find(s => s.id === "typescript");
  const pySpec = BUILTIN_SERVERS.find(s => s.id === "python");
  const tsDir = mkdtempSync(join(tmpdir(), "jeito-turn-ts-"));
  const pyDir = mkdtempSync(join(tmpdir(), "jeito-turn-py-"));
  try {
    writeFileSync(join(tsDir, "tsconfig.json"), JSON.stringify({
      compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true },
    }));
    const tsPlan = tsSpec ? resolveServerLaunchPlan(tsSpec, tsDir, tsDir) : undefined;
    if (tsPlan?.command === "tsrs") {
      const tsFile = join(tsDir, "demo.ts");
      const tsInit = "export const count: number = 1;\n";
      writeFileSync(tsFile, tsInit);
      prewarmLspForFile(tsFile, tsDir, { hasSession: true, canMutate: true });
      await new Promise(r => setTimeout(r, 80));
      assert.equal(isWarm(tsDir, "typescript"), false, "read() prewarm must stay 0 MB for turn-scoped tsrs");

      const tsEdit = await applyPatch({
        cwd: tsDir,
        patch: `[demo.ts#${computeTag(tsInit)}]\nREPLACE MATCH:\n-export const count: number = 1;\n+export const count: number = "broken";\n`,
      });
      assert.match(tsEdit.text, /not assignable/i, "Turn-1 edit() must catch body-level TS error inline");
      await shutdownTurnScopedLspServices();
      assert.equal(isWarm(tsDir, "typescript"), false, "shutdownTurnScopedLspServices must drop tsrs to 0 MB");
    }

    writeFileSync(join(pyDir, "pyproject.toml"), "[project]\nname = \"demo\"\nrequires-python = \">=3.12\"\n");
    const pyPlan = pySpec ? resolveServerLaunchPlan(pySpec, pyDir, pyDir) : undefined;
    if (pyPlan?.command === "ty") {
      const pyFile = join(pyDir, "demo.py");
      const pyInit = "def score() -> int:\n    return 1\n";
      writeFileSync(pyFile, pyInit);
      prewarmLspForFile(pyFile, pyDir, { hasSession: true, canMutate: true });
      await new Promise(r => setTimeout(r, 80));
      assert.equal(isWarm(pyDir, "python"), false, "read() prewarm must stay 0 MB for turn-scoped ty");

      const pyEdit = await applyPatch({
        cwd: pyDir,
        patch: `[demo.py#${computeTag(pyInit)}]\nREPLACE MATCH:\n-    return 1\n+    return "wrong"\n`,
      });
      assert.match(pyEdit.text, /Return type|expected `int`/i, "Turn-1 edit() must catch Python return-type error inline");
      await shutdownTurnScopedLspServices();
      assert.equal(isWarm(pyDir, "python"), false, "shutdownTurnScopedLspServices must drop ty to 0 MB");
    }

    if (tsPlan?.command !== "tsrs" && pyPlan?.command !== "ty") {
      t.skip("neither global tsrs nor global ty installed on host");
    }
  } finally {
    await shutdownAllLspServices().catch(() => {});
    rmSync(tsDir, { recursive: true, force: true });
    rmSync(pyDir, { recursive: true, force: true });
  }
});

test("kernel flock via pi-nav serializes 2-process same-folder edit() and releases instantaneously on SIGKILL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-flock-topob-"));
  const lockPath = join(dir, "sigkill.lock");
  try {
    // 1. Prove native pi-nav kernel flock is loaded and releases immediately on child SIGKILL:
    const probe = await acquireKernelFileLock(lockPath, 500);
    assert.ok(probe && probe.acquired, "native pi-nav acquireKernelFileLock must be active");
    probe.release();

    const holder = spawn(process.execPath, [
      "--no-warnings",
      "--experimental-transform-types",
      "--input-type=module",
      "-e",
      `import { acquireKernelFileLock } from "./src/core/pi-nav-native.ts";
       const l = await acquireKernelFileLock(process.argv[1], 2000);
       if (!l?.acquired) process.exit(2);
       console.log("LOCKED");
       setInterval(() => {}, 10000);`,
      lockPath,
    ], { cwd: join(import.meta.dirname, "..") });

    await new Promise((resolve, reject) => {
      holder.stdout.on("data", d => { if (String(d).includes("LOCKED")) resolve(); });
      holder.on("exit", code => reject(new Error(`holder exited early: ${code}`)));
    });

    const contended = await acquireKernelFileLock(lockPath, 50);
    assert.equal(contended?.acquired, false, "contended lock must block while live process holds flock");

    const tKill = performance.now();
    process.kill(holder.pid, "SIGKILL");
    await new Promise(resolve => holder.once("exit", resolve));
    const reacquired = await acquireKernelFileLock(lockPath, 500);
    const dt = performance.now() - tKill;
    assert.equal(reacquired?.acquired, true, "kernel must release flock instantaneously after holder SIGKILL");
    assert.ok(dt < 500, `expected instant kernel release, got ${dt}ms`);
    reacquired.release();

    // 2. Prove 2 separate OS processes racing on the exact same file produce 1 clean land + 1 clean stale-hash fail:
    const sharedFile = join(dir, "shared.ts");
    const init = "export const v = 0;\n";
    writeFileSync(sharedFile, init);
    const tag = computeTag(init);

    const runWriter = (val) => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [
        "--no-warnings",
        "--experimental-transform-types",
        "--input-type=module",
        "-e",
        `import { applyPatch } from "./src/core/patch-apply.ts";
         const [cwd, tag, val] = process.argv.slice(1);
         const res = await applyPatch({
           cwd,
           isLspWarm: () => false,
           patch: \`[shared.ts#\${tag}]\\nREPLACE MATCH:\\n-export const v = 0;\\n+export const v = \${val};\\n\`,
         });
         console.log(JSON.stringify({ status: res.details?.status, fileStatus: res.details?.files?.[0]?.status }));`,
        dir,
        tag,
        val,
      ], { cwd: join(import.meta.dirname, "..") });
      let out = "", err = "";
      p.stdout.on("data", d => { out += d; });
      p.stderr.on("data", d => { err += d; });
      p.on("close", code => {
        if (code !== 0) return reject(new Error(`writer exit ${code}: ${err}`));
        resolve(JSON.parse(out.trim().split("\n").pop()));
      });
    });

    const [r1, r2] = await Promise.all([runWriter("1"), runWriter("2")]);
    assert.equal([r1, r2].filter(r => r.status === "success" && r.fileStatus === "landed").length, 1);
    assert.equal([r1, r2].filter(r => r.status === "error" && r.fileStatus === "failed").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Topology-B zero-arg lsp_validate({}) scopes to session-authored files and reports skipped outside-session dirty files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-topob-lsp-test-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
      compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true },
    }));
    const fileA = join(dir, "agentA.ts");
    const fileB = join(dir, "agentB.ts");
    const initA = "export const okA: number = 1;\n";
    writeFileSync(fileA, initA);
    writeFileSync(fileB, "export const brokenB: number = \"agent-b-wip\";\n");

    const ed = await applyPatch({
      cwd: dir,
      sessionId: "sess-topob-a",
      isLspWarm: () => false,
      patch: `[agentA.ts#${computeTag(initA)}]\nREPLACE MATCH:\n-export const okA: number = 1;\n+export const okA: number = 42;\n`,
    });
    assert.equal(ed.details?.status, "success");

    let capturedTool;
    registerLspValidateTool({ registerTool(def) { capturedTool = def; } });
    const res = await capturedTool.execute("tc-topob", {}, undefined, undefined, {
      cwd: dir,
      sessionManager: { getSessionId: () => "sess-topob-a" },
    });
    const text = res.content.map(c => c.text).join("\n");
    assert.equal(res.structuredContent?.clean, true);
    assert.equal(res.structuredContent?.checked, 1);
    assert.match(text, /skipped 1 outside-session dirty git file/i);
  } finally {
    await shutdownAllLspServices().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
