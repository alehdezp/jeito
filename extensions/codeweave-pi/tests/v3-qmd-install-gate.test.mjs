import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const extensionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const supportedTarget = (process.platform === "darwin" || process.platform === "linux") && process.arch === "arm64";

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "docs-install-gate-"));
  const extension = path.join(root, "extensions", "codeweave-pi");
  const scripts = path.join(extension, "scripts");
  const core = path.join(extension, "src", "core");
  await Promise.all([mkdir(scripts, { recursive: true }), mkdir(core, { recursive: true })]);
  await mkdir(path.join(extension, "native/pi-nav"), { recursive: true });
  await writeFile(path.join(extension, "native/pi-nav/Cargo.toml"), "# source-checkout marker\n");
  await Promise.all([
    copyFile(path.join(extensionRoot, "scripts", "install-from-checkout.mjs"), path.join(scripts, "install-from-checkout.mjs")),
    writeFile(path.join(extension, "package.json"), '{"type":"module"}\n'),
    writeFile(path.join(core, "docs-engine.ts"), "// owned zero-GGUF docs engine marker\n"),
  ]);
  const preloader = path.join(root, "intercept.mjs");
  await writeFile(preloader, `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { appendFileSync } from 'node:fs';
    if (process.env.QMD_TEST_NODE_VERSION) Object.defineProperty(process.versions, 'node', { value: process.env.QMD_TEST_NODE_VERSION });
    childProcess.spawnSync = (command, args) => {
      appendFileSync(process.env.QMD_TEST_CALLS, JSON.stringify({op:'spawn', command, args}) + '\\n');
      const allowed = command === 'pi' && (args[0] === '--version' || args[0] === 'install')
        || command === 'npm' && args[0] === 'ci'
        || command === process.execPath && args[0] === 'scripts/pi-nav-build.mjs';
      if (!allowed) throw Error('unintercepted installer command: ' + command + ' ' + args);
      if (command === 'pi' && args[0] === '--version') return {status:0, stdout:'pi 0.87.1', stderr:''};
      if (args[0] === 'scripts/pi-nav-build.mjs' && process.env.QMD_TEST_FAIL_CORE === '1')
        return {status:1, stdout:'', stderr:'release manifest mismatch'};
      return {status:0, stdout:'', stderr:''};
    };
    syncBuiltinESMExports();
  `);
  return { root, extension, preloader, log: path.join(root, "calls.jsonl") };
}

async function calls(log) {
  return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
}

test("checkout installer verifies Core runtime without GGUF/llama.cpp and blocks Pi registration on failure", { skip: !supportedTarget }, async () => {
  const f = await fixture();
  try {
    for (const failed of [false, true]) {
      await writeFile(f.log, "");
      const result = spawnSync(process.execPath, ["--import", f.preloader, path.join(f.extension, "scripts", "install-from-checkout.mjs")], {
        encoding: "utf8",
        env: { ...process.env, QMD_TEST_CALLS: f.log, QMD_TEST_FAIL_CORE: failed ? "1" : "0" },
      });
      const names = (await calls(f.log)).map(event =>
        event.args?.[0] === "--version" ? "pi-version"
          : event.args?.[0] === "ci" ? "npm-ci"
            : event.args?.[0] === "install" ? "pi-install"
              : event.args?.[0]);
      assert.deepEqual(names, ["pi-version", "npm-ci", "scripts/pi-nav-build.mjs", ...(failed ? [] : ["pi-install"])]);
      assert.equal(result.status, failed ? 1 : 0, result.stderr);
      if (failed) assert.match(result.stderr, /release manifest mismatch/);
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("prepared installation preserves the sealed tree and never repairs a failed Core check", { skip: !supportedTarget }, async () => {
  const f = await fixture();
  try {
    await rm(path.join(f.extension, "native/pi-nav/Cargo.toml"));
    await writeFile(path.join(f.extension, "RELEASE-MANIFEST.json"), "{}\n");
    for (const failed of [false, true]) {
      await writeFile(f.log, "");
      const result = spawnSync(process.execPath, ["--import", f.preloader, path.join(f.extension, "scripts/install-from-checkout.mjs")], {
        encoding: "utf8",
        env: { ...process.env, QMD_TEST_CALLS: f.log, QMD_TEST_FAIL_CORE: failed ? "1" : "0" },
      });
      const events = await calls(f.log);
      assert.equal(events.some(event => event.command === "npm"), false, "prepared dependencies must remain sealed");
      assert.deepEqual(events.filter(event => event.command === process.execPath).map(event => event.args[0]), ["scripts/pi-nav-build.mjs"]);
      assert.equal(events.some(event => event.command === "pi" && event.args[0] === "install"), !failed);
      assert.equal(result.status, failed ? 1 : 0, result.stderr);
    }
    await rm(path.join(f.extension, "RELEASE-MANIFEST.json"));
    await writeFile(f.log, "");
    const missing = spawnSync(process.execPath, ["--import", f.preloader, path.join(f.extension, "scripts/install-from-checkout.mjs")], {
      encoding: "utf8",
      env: { ...process.env, QMD_TEST_CALLS: f.log },
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing RELEASE-MANIFEST/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("checkout installer rejects unsupported Node lines before running any command", { skip: !supportedTarget }, async () => {
  const f = await fixture();
  try {
    for (const version of ["23.0.0", "23.11.0", "22.18.0", "22.19.0", "24.0.0"]) {
      await writeFile(f.log, "");
      const result = spawnSync(process.execPath, ["--import", f.preloader, path.join(f.extension, "scripts", "install-from-checkout.mjs")], {
        encoding: "utf8",
        env: { ...process.env, QMD_TEST_CALLS: f.log, QMD_TEST_NODE_VERSION: version },
      });
      const supported = version === "22.19.0" || version === "24.0.0";
      assert.equal(result.status, supported ? 0 : 1, `${version}: ${result.stderr}`);
      if (!supported) {
        assert.match(result.stderr, /Node 22\.19\+ \(22\.x\) or 24\+/);
        assert.equal(await readFile(f.log, "utf8"), "", "no npm, Pi or runtime command may run");
      }
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("codeweave-pi package.json purges GGUF/SQLite/glob deps and keeps only diff, js-tiktoken, yaml", async () => {
  const pkg = JSON.parse(await readFile(path.join(extensionRoot, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["diff", "js-tiktoken", "yaml"]);
  for (const purged of ["node-llama-cpp", "sqlite-vec", "fast-glob", "picomatch", "better-sqlite3", "@types/better-sqlite3"]) {
    assert.equal(pkg.dependencies[purged], undefined, `${purged} must be removed from dependencies`);
    assert.equal(pkg.devDependencies?.[purged], undefined, `${purged} must be removed from devDependencies`);
  }
  assert.equal(pkg.engines.node, ">=22.19.0 <23 || >=24");
});
