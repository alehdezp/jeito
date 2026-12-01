import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { installLeanCtx, publishRuntime } from "./scripts/install-lean-ctx.mjs";
import { inspectLeanCtxRuntime, leanCtxEnv, LEAN_CTX_VERSION, leanCtxTarget } from "./lean-ctx-runtime.mjs";

function fixtureArchive(root) {
  const source = join(root, "archive-source");
  mkdirSync(source, { recursive: true });
  const binary = join(source, "lean-ctx");
  writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${root}/invocations"\nif [ "$1" = "--version" ]; then echo "lean-ctx ${LEAN_CTX_VERSION}"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "set" ] && [ "$3" = "tee_mode" ] && [ "$4" = "always" ]; then\n  [ "\${LEAN_CTX_TEST_FAIL_TEE:-0}" = "1" ] && exit 9\n  touch "$LEAN_CTX_CONFIG_DIR/config.toml"\n  awk 'BEGIN { done=0 } /^tee_mode[[:space:]]*=/ { print "tee_mode = \\"always\\""; done=1; next } { print } END { if (!done) print "tee_mode = \\"always\\"" }' "$LEAN_CTX_CONFIG_DIR/config.toml" > "$LEAN_CTX_CONFIG_DIR/config.tmp" && mv "$LEAN_CTX_CONFIG_DIR/config.tmp" "$LEAN_CTX_CONFIG_DIR/config.toml"\n  exit $?\nfi\nexit 2\n`);
  chmodSync(binary, 0o755);
  const archive = join(root, "lean-ctx-test.tar.gz");
  const packed = spawnSync("tar", ["-czf", archive, "-C", source, "lean-ctx"], { encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  return { archive, sha256: createHash("sha256").update(readFileSync(archive)).digest("hex") };
}

test("contained installer publishes a verified extension-local runtime without onboarding", async () => {
  const temp = mkdtempSync(join(tmpdir(), "shell-lean-ctx-install-"));
  try {
    const extensionRoot = join(temp, "extension");
    mkdirSync(extensionRoot);
    const fixture = fixtureArchive(temp);
    const target = leanCtxTarget();
    const result = await installLeanCtx({ extensionRoot, target, artifact: { file: "lean-ctx-test.tar.gz", sha256: fixture.sha256 }, archivePath: fixture.archive });
    assert.equal(result.ok, true);
    assert.deepEqual(readdirSync(extensionRoot).sort(), [".runtime"]);
    assert.equal(inspectLeanCtxRuntime(extensionRoot).ok, true);
    chmodSync(join(extensionRoot, ".runtime", "lean-ctx"), 0o644);
    assert.match(inspectLeanCtxRuntime(extensionRoot).reason, /not executable/);
    const installer = readFileSync(new URL("./scripts/install-lean-ctx.mjs", import.meta.url), "utf8");
    assert.doesNotMatch(installer, /["'`]\s*(?:onboard|setup|wrap)\b/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("contained installer rejects an unpinned archive without publishing readiness", async () => {
  const temp = mkdtempSync(join(tmpdir(), "shell-lean-ctx-reject-"));
  try {
    const extensionRoot = join(temp, "extension");
    mkdirSync(extensionRoot);
    const fixture = fixtureArchive(temp);
    await assert.rejects(() => installLeanCtx({ extensionRoot, artifact: { file: "lean-ctx-test.tar.gz", sha256: "0".repeat(64) }, archivePath: fixture.archive }), /checksum mismatch/);
    assert.equal(inspectLeanCtxRuntime(extensionRoot).ok, false);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});


test("preparation failure preserves the previous runtime and successful replacement retires it", async () => {
  const temp = mkdtempSync(join(tmpdir(), "shell-lean-ctx-replacement-"));
  try {
    const extensionRoot = join(temp, "extension");
    mkdirSync(join(extensionRoot, ".runtime"), { recursive: true });
    writeFileSync(join(extensionRoot, ".runtime", "previous"), "recoverable predecessor");
    const fixture = fixtureArchive(temp);
    await assert.rejects(() => installLeanCtx({ extensionRoot, artifact: { file: "candidate.tar.gz", sha256: "0".repeat(64) }, archivePath: fixture.archive }), /checksum mismatch/);
    assert.equal(readFileSync(join(extensionRoot, ".runtime", "previous"), "utf8"), "recoverable predecessor");
    await installLeanCtx({ extensionRoot, artifact: { file: "candidate.tar.gz", sha256: fixture.sha256 }, archivePath: fixture.archive });
    assert.equal(inspectLeanCtxRuntime(extensionRoot).ok, true);
    assert.deepEqual(readdirSync(extensionRoot), [".runtime"]);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("verified 3.9.12 upgrades without reuse and snapshots symlinked config before setting tee", async () => {
  const temp = mkdtempSync(join(tmpdir(), "shell-lean-ctx-upgrade-"));
  const originalFetch = globalThis.fetch;
  try {
    const extensionRoot = join(temp, "extension"), runtime = join(extensionRoot, ".runtime");
    mkdirSync(join(runtime, "data"), { recursive: true });
    const oldBinary = join(runtime, "lean-ctx");
    writeFileSync(oldBinary, "#!/bin/sh\necho 'lean-ctx 3.9.12'\n"); chmodSync(oldBinary, 0o755);
    const externalConfig = join(temp, "outside-config.toml");
    writeFileSync(externalConfig, 'tee_mode = "highcompression"\n[secret_detection]\nenabled = true\ncustom_patterns = ["PRIVATE-TEST-SENTINEL"]\n');
    symlinkSync(externalConfig, join(runtime, "data", "config.toml"));
    writeFileSync(join(runtime, ".ready"), `${JSON.stringify({ version: "3.9.12", target: leanCtxTarget(), binarySha256: createHash("sha256").update(readFileSync(oldBinary)).digest("hex") })}\n`);
    assert.equal(inspectLeanCtxRuntime(extensionRoot).ok, true);
    const fixture = fixtureArchive(temp), bytes = readFileSync(fixture.archive);
    globalThis.fetch = async () => new Response(bytes);
    process.env.LEAN_CTX_TEST_FAIL_TEE = "1";
    try {
      await assert.rejects(() => installLeanCtx({ extensionRoot, artifact: { file: "candidate.tar.gz", sha256: fixture.sha256 } }), error => {
        assert.match(error.message, /tee configuration failed \(exit 9\)/);
        assert.doesNotMatch(error.message, /PRIVATE-TEST-SENTINEL/);
        return true;
      });
    }
    finally { delete process.env.LEAN_CTX_TEST_FAIL_TEE; }
    assert.equal(inspectLeanCtxRuntime(extensionRoot).version, "3.9.12");
    assert.equal(lstatSync(join(runtime, "data", "config.toml")).isSymbolicLink(), true);
    assert.match(readFileSync(externalConfig, "utf8"), /highcompression/);
    await installLeanCtx({ extensionRoot, artifact: { file: "candidate.tar.gz", sha256: fixture.sha256 } });
    assert.equal(inspectLeanCtxRuntime(extensionRoot).version, LEAN_CTX_VERSION);
    assert.equal(lstatSync(join(runtime, "data", "config.toml")).isSymbolicLink(), false);
    const preparedConfig = readFileSync(join(runtime, "data", "config.toml"), "utf8");
    assert.match(preparedConfig, /tee_mode = "always"/);
    assert.match(preparedConfig, /PRIVATE-TEST-SENTINEL/);
    assert.match(readFileSync(externalConfig, "utf8"), /tee_mode = "highcompression"/);
    assert.doesNotMatch(readFileSync(join(temp, "invocations"), "utf8"), /PRIVATE-TEST-SENTINEL/);
  } finally { globalThis.fetch = originalFetch; delete process.env.LEAN_CTX_TEST_FAIL_TEE; rmSync(temp, { recursive: true, force: true }); }
});

test("current runtime is reused without invoking config setter or writing live config", async () => {
  const temp = mkdtempSync(join(tmpdir(), "shell-lean-ctx-reuse-"));
  const originalFetch = globalThis.fetch;
  try {
    const extensionRoot = join(temp, "extension"), runtime = join(extensionRoot, ".runtime");
    mkdirSync(join(runtime, "data"), { recursive: true });
    const binary = join(runtime, "lean-ctx");
    writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${temp}/live-invocations"\nif [ "$1" = "--version" ]; then echo "lean-ctx ${LEAN_CTX_VERSION}"; fi\n`); chmodSync(binary, 0o755);
    writeFileSync(join(runtime, "data", "config.toml"), 'tee_mode = "failures"\n');
    const before = readFileSync(join(runtime, "data", "config.toml"), "utf8");
    writeFileSync(join(runtime, ".ready"), `${JSON.stringify({ version: LEAN_CTX_VERSION, target: leanCtxTarget(), binarySha256: createHash("sha256").update(readFileSync(binary)).digest("hex") })}\n`);
    globalThis.fetch = async () => { throw new Error("fetch must not run for current runtime"); };
    const result = await installLeanCtx({ extensionRoot });
    assert.equal(result.reused, true);
    assert.equal(readFileSync(join(runtime, "data", "config.toml"), "utf8"), before);
    assert.equal(existsSync(join(temp, "live-invocations")), false);
  } finally { globalThis.fetch = originalFetch; rmSync(temp, { recursive: true, force: true }); }
});

test("publication failure restores its predecessor; a failed restore keeps a named recovery copy", () => {
  for (const failRestore of [false, true]) {
    const temp = mkdtempSync(join(tmpdir(), "shell-lean-ctx-rollback-"));
    try {
      const destination = join(temp, ".runtime"), candidate = join(temp, "candidate");
      mkdirSync(destination); mkdirSync(candidate);
      writeFileSync(join(destination, "identity"), "previous");
      writeFileSync(join(candidate, "identity"), "candidate");
      let calls = 0;
      assert.throws(() => publishRuntime(candidate, destination, {
        rename(from, to) {
          calls++;
          if (calls === 2 || (failRestore && calls === 3)) throw new Error("fixture publication failure");
          return renameSync(from, to);
        },
      }), failRestore ? /previous runtime retained at/ : /fixture publication failure/);
      assert.equal(readFileSync(join(candidate, "identity"), "utf8"), "candidate");
      const previous = failRestore ? join(temp, readdirSync(temp).find(name => name.startsWith(".runtime-previous-"))) : destination;
      assert.equal(readFileSync(join(previous, "identity"), "utf8"), "previous");
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
});

test("target selection covers the supported standalone package platforms", () => {
  assert.equal(leanCtxTarget("darwin", "arm64"), "aarch64-apple-darwin");
  assert.equal(leanCtxTarget("darwin", "x64"), "x86_64-apple-darwin");
  assert.equal(leanCtxTarget("linux", "arm64", "2.38"), "aarch64-unknown-linux-gnu");
  assert.equal(leanCtxTarget("linux", "x64", undefined), "x86_64-unknown-linux-musl");
  assert.throws(() => leanCtxTarget("win32", "x64"), /supports macOS and Linux/);
});

test("LeanCTX execution stays inside the extension and preserves bash job ownership", () => {
  const env = leanCtxEnv({ root: "/extension/.runtime" }, { HOME: "/user" });
  assert.equal(env.HOME, "/user");
  assert.equal(env.LEAN_CTX_CONFIG_DIR, "/extension/.runtime/data");
  assert.equal(env.LEAN_CTX_DATA_DIR, "/extension/.runtime/data");
  assert.equal(env.LEAN_CTX_STATE_DIR, "/extension/.runtime/data");
  assert.equal(env.LEAN_CTX_CACHE_DIR, "/extension/.runtime/data");
  assert.equal(env.LEAN_CTX_SHELL_SECURITY, "off");
  assert.equal(env.LEAN_CTX_SHELL_TIMEOUT_MS, "604800000");
});
