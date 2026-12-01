import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Bounded immutable-release contract: prepared Core+QMD archive install,
// update, rollback, and removal over LOCAL-PATH registration. Source-only
// journey definition — this test NEVER executes unless explicitly authorized,
// and it never builds, signs, installs Python/CRG, downloads models, runs npm,
// touches real stores/hosts, or opens any network socket.
//
// Local-path registration (`pi install <absolute directory>`) only records the
// directory in settings and serves it in place: there is no managed clone, no
// lifecycle scripts, and no copy. That is exactly what this journey proves —
// the sealed publisher artifact is verified and served from immutable
// directories, and `pi remove` only unregisters.
//
// Future invocation (deliberate release acceptance only):
//   PI_NAV_TEST_INSTALL=1 PI_NAV_RELEASE_ARCHIVE=/abs/prepared-core-qmd.tgz \
//     node --test extensions/codeweave-pi/tests/v3-release-local-install.test.mjs
// Optional second payload for the update leg:
//   PI_NAV_RELEASE_UPDATE_ARCHIVE=/abs/prepared-core-qmd-b.tgz
// Without it, B reuses A's archive: the journey then proves
// relocation/re-registration across immutable directories, NOT
// cross-binary-version compatibility.
// Prerequisites: supported Darwin/Linux ARM64 host, `pi` + `tar` on PATH, and a
// prepared Core + owned docs-engine archive. Zero GGUF model downloads, terms
// acceptance, registry network, or npm cache is used or inferred.
const supported = ["darwin", "linux"].includes(process.platform) && process.arch === "arm64";
const installAuthorized = process.env.PI_NAV_TEST_INSTALL === "1" && Boolean(process.env.PI_NAV_RELEASE_ARCHIVE);

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 20 * 60_000, ...options });
}

async function sha256File(file) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}

// Verify every supplied digest sidecar (<archive>.sha256, .sha512) against the
// archive bytes. Unknown sidecars are reported, never silently accepted.
async function verifySuppliedArchive(archiveInput, t, label) {
  const archive = path.resolve(archiveInput);
  assert.equal(existsSync(archive), true, `${label} release archive is missing: ${archive}`);
  const siblings = await readdir(path.dirname(archive));
  const sidecars = siblings.filter(name => name.startsWith(`${path.basename(archive)}.`));
  let verified = false;
  for (const name of sidecars) {
    const algorithm = /^sha(256|512)$/.exec(name.slice(path.basename(archive).length + 1))?.[1];
    if (!algorithm) {
      t.diagnostic(`${label} sidecar ${name} is present but has no verifier in this journey`);
      continue;
    }
    const expected = (await readFile(path.join(path.dirname(archive), name), "utf8")).trim().split(/\s+/)[0];
    const digest = createHash(`sha${algorithm}`);
    for await (const chunk of createReadStream(archive)) digest.update(chunk);
    assert.equal(digest.digest("hex"), expected, `${label} archive must match its .sha${algorithm} sidecar`);
    verified = true;
  }
  if (!verified) t.diagnostic(`${label}: no verifiable digest sidecar; the operator handoff is the integrity precondition`);
  return archive;
}

// Sealed-payload shape: the prepared extension root ships its manifest, Core
// kernel, and maintenance worker, and never ships retired/optional payloads.
function assertPreparedPayloadShape(dir, label) {
  assert.equal(existsSync(path.join(dir, "RELEASE-MANIFEST.json")), true, `${label} must ship its release manifest`);
  assert.equal(existsSync(path.join(dir, "native", "pi-nav", "artifacts.json")), true, `${label} must ship pi-nav artifacts manifest`);
  assert.equal(existsSync(path.join(dir, "native", "analysis")), false, `${label}: retired native/analysis must not ship`);
  assert.equal(existsSync(path.join(dir, "native", "crg")), false, `${label}: retired CRG source must not ship`);
  assert.equal(existsSync(path.join(dir, ".runtime")), false, `${label}: default payload must not provision optional Python`);
  assert.equal(existsSync(path.join(dir, "node_modules", "better-sqlite3")), false, `${label}: retired native binding must not ship`);
  assert.equal(existsSync(path.join(dir, "node_modules", "@napi-rs", "cli")), false, `${label}: build-only native toolchain must not ship`);
  assert.equal(existsSync(path.join(dir, "src", "core", "docs-engine.ts")), true, `${label} must ship the owned docs engine`);
  assert.equal(existsSync(path.join(dir, "native", "qmd")), false, `${label}: retired vendored QMD runtime must not ship`);
  assert.equal(existsSync(path.join(dir, "node_modules", "node-llama-cpp")), false, `${label}: retired GGUF runtime must not ship`);
  assert.equal(existsSync(path.join(dir, "node_modules", "fast-glob")), false, `${label}: pruned fast-glob must not ship`);
}

// The owned node:sqlite docs engine uses Node's built-in SQLite + pi-nav model2vec
// with zero external GGUF caches or downloads.

// Bounded SDK witness, executed in a CHILD with a private environment so the
// parent process never reads host HOME/config/auth and never loads native
// modules it cannot unload before update. Load the registered directory's
// actual package registration, with an offline ModelRuntime stub and direct
// listing and literal matching with executed-addon identity. No model calls.
// The child exits before the next leg.
const CHILD_WITNESS = /* js */`
import assert from "node:assert/strict";
import net from "node:net";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const { INSTALLED_ROOT, PROJECT, AGENT_DIR, HOME_DIR, PI_DIST } = process.env;
process.env.HOME = HOME_DIR;
let networkAttempts = 0;
globalThis.fetch = () => { networkAttempts++; throw Error("network denied"); };
net.Socket.prototype.connect = function () { networkAttempts++; throw Error("network denied"); };
const sdk = await import(pathToFileURL(PI_DIST + "/index.js").href);
const settingsManager = sdk.SettingsManager.create(PROJECT, AGENT_DIR);
const loader = new sdk.DefaultResourceLoader({ cwd: PROJECT, agentDir: AGENT_DIR, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
const modelRuntime = await sdk.ModelRuntime.create({ authPath: PROJECT + "/absent-auth.json", modelsPath: null, modelsStorePath: AGENT_DIR + "/models", refreshOnCreate: false, allowModelNetwork: false });
modelRuntime.hasConfiguredAuth = () => true;
const model = { id: "stub", name: "Stub (never inferred)", provider: "probe", api: "openai-completions", baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 100 };
const { session } = await sdk.createAgentSession({ cwd: PROJECT, agentDir: AGENT_DIR, model, modelRuntime, settingsManager, resourceLoader: loader, noTools: "builtin", tools: ["ls", "grep"] });
session.agent.prompt = async () => { throw Error("Model-agent inference must not run"); };
try {
  assert.ok(session.getToolDefinition("ls"), "registered extension must serve its tools");
  const loadedSource = session.getAllTools().find(tool => tool.name === "ls")?.sourceInfo?.path;
  assert.ok(loadedSource, "tool must report its owning source");
  const { realpath: realpathSync } = await import("node:fs/promises");
  assert.equal(await realpathSync(loadedSource), await realpathSync(INSTALLED_ROOT + "/index.ts"), "served tools must come from the registered release copy");
  const result = await session.getToolDefinition("ls").execute("release-ls", { path: "src", view: "list", visibility: "project", sort: "path" }, undefined, undefined, { cwd: PROJECT, mode: "print", hasUI: false, ui: { notify() {} } });
  const text = result.content.map(part => part.text ?? "").join("\\n");
  assert.match(text, /alpha\\.ts/, "registered tools must read current consumer source");
  const matched = await session.getToolDefinition("grep").execute("release-grep", { pattern: "alpha", syntax: "literal", output: "matches", paths: "src/alpha.ts" }, undefined, undefined, { cwd: PROJECT, mode: "print", hasUI: false, ui: { notify() {} } });
  assert.match(matched.content.map(part => part.text ?? "").join("\\n"), /export const alpha = 1;/);
  const nativeRoot = await realpathSync(INSTALLED_ROOT) + "/native/pi-nav/native/";
  const nativePath = Object.keys(createRequire(import.meta.url).cache).find(file => file.startsWith(nativeRoot) && file.endsWith(".node"));
  assert.ok(nativePath, "registered matching must load this artifact's native addon");
  const nativeSha256 = createHash("sha256").update(readFileSync(nativePath)).digest("hex");
  assert.equal(networkAttempts, 0);
  console.log(JSON.stringify({ ok: true, loadedSource, nativePath, nativeSha256, nodeVersion: process.versions.node, networkAttempts }));
} finally { session.dispose(); }
`;

test("immutable Core+QMD local-path install, update, rollback, and removal keep stores and refuse hidden repair", { skip: !supported || !installAuthorized }, async t => {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "codeweave-pi-local-release-")));
  const home = path.join(temp, "home");
  t.after(async () => {
    if (!process.env.PI_NAV_KEEP_RELEASE_FIXTURE) await rm(temp, { recursive: true, force: true });
    else console.error(`release fixture retained at ${temp}`);
  });

  const archiveA = await verifySuppliedArchive(process.env.PI_NAV_RELEASE_ARCHIVE, t, "payload A");
  const archiveB = process.env.PI_NAV_RELEASE_UPDATE_ARCHIVE
    ? await verifySuppliedArchive(process.env.PI_NAV_RELEASE_UPDATE_ARCHIVE, t, "payload B")
    : archiveA;
  const samePayload = await sha256File(archiveB) === await sha256File(archiveA);

  async function extract(archive, dirname, label) {
    const parent = path.join(temp, dirname);
    await mkdir(parent, { recursive: true });
    assert.equal(run("tar", ["-xzf", archive, "-C", parent]).status, 0, `${label} archive must extract`);
    const root = path.join(parent, "jeito-codeweave-pi");
    assert.equal(existsSync(path.join(root, "package.json")), true, `${label} archive must extract the prepared extension root under jeito-codeweave-pi/`);
    assert.equal(existsSync(path.join(root, ".git")), false, `${label} archive must not carry version-control state`);
    return root;
  }
  const dirA = await extract(archiveA, "payload-a", "payload A");
  const dirB = await extract(archiveB, "payload-b", "payload B");
  assertPreparedPayloadShape(dirA, "payload A");
  assertPreparedPayloadShape(dirB, "payload B");
  const packageA = JSON.parse(await readFile(path.join(dirA, "package.json"), "utf8"));
  const packageB = JSON.parse(await readFile(path.join(dirB, "package.json"), "utf8"));
  if (samePayload) {
    t.diagnostic("payload B reuses payload A's archive: this journey proves relocation/re-registration across immutable directories, NOT cross-binary-version compatibility");
  } else {
    t.diagnostic(`payload B is independently supplied (A package ${packageA.version}, B package ${packageB.version}); acceptance is bounded to this journey's verification legs`);
  }
  const manifestDigestA = await sha256File(path.join(dirA, "RELEASE-MANIFEST.json"));
  const maintenanceDigestA = await sha256File(path.join(dirA, "native", "analysis", "runtime", "maintenance.cjs"));
  const manifestDigestB = await sha256File(path.join(dirB, "RELEASE-MANIFEST.json"));
  const maintenanceDigestB = await sha256File(path.join(dirB, "native", "analysis", "runtime", "maintenance.cjs"));

  const agentDir = path.join(home, "agent");
  const project = path.join(temp, "consumer");
  const decoys = path.join(temp, "decoys");
  await mkdir(path.join(project, "src"), { recursive: true });
  await mkdir(decoys);
  await writeFile(path.join(project, ".pi-navigation.json"), JSON.stringify({ architecture: { enabled: false }, docs: { enabled: false }, graph: { enabled: false } }));
  await writeFile(path.join(project, "src", "alpha.ts"), "export const alpha = 1;\n");
  for (const backend of ["python", "python3", "pip", "pip3", "code-review-graph", "graphify", "qmd"]) {
    const file = path.join(decoys, backend);
    await writeFile(file, `#!/bin/sh\ntouch ${JSON.stringify(path.join(temp, `${backend}.used`))}\nexit 99\n`);
    await chmod(file, 0o755);
  }
  const pi = run("which", ["pi"]).stdout.trim();
  assert.ok(pi, "pi must be on PATH for the release journey");
  const env = {
    ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    PATH: [decoys, path.dirname(process.execPath), path.dirname(pi), "/usr/bin", "/bin"].join(path.delimiter),
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith("PI_NAV_") || key.startsWith("QMD_")) delete env[key];
  }
  delete env.ZEROENTROPY_API_KEY;
  delete env.VOYAGE_API_KEY;
  delete env.OPENROUTER_API_KEY;
  assert.equal(run("node", ["-p", "process.versions.node"], { cwd: project, env }).stdout.trim(), process.versions.node,
    "installer shebangs must use the Node version selected for this test");

  const piPackageRoot = path.dirname(path.dirname(path.dirname(await realpath(pi))));
  assert.equal(JSON.parse(await readFile(path.join(piPackageRoot, "package.json"), "utf8")).name, "@earendil-works/pi-coding-agent", "resolved pi package root must be the installed agent package");
  const piDist = path.join(piPackageRoot, "dist");
  const witness = path.join(temp, "ls-witness.mjs");
  await writeFile(witness, CHILD_WITNESS);

  // Local-path registration records the directory in settings and serves it in
  // place: resolve the single stored entry back through the private agent dir.
  async function registeredRoot() {
    const settings = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
    assert.equal(settings.packages.length, 1, `exactly one package must be registered: ${JSON.stringify(settings.packages)}`);
    const entry = settings.packages[0];
    return realpath(path.resolve(agentDir, typeof entry === "string" ? entry : entry.source));
  }
  function runInstaller(dir) {
    return run(process.execPath, [path.join(dir, "scripts", "install-from-checkout.mjs")], { cwd: project, env });
  }
  async function proveServing(installedDir, label) {
    const witnessEnv = {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache"),
      // Native cursor storage must share this test's private temporary root.
      TMPDIR: temp,
      PI_CODING_AGENT_DIR: agentDir,
      INSTALLED_ROOT: installedDir, PROJECT: project, AGENT_DIR: agentDir, HOME_DIR: home, PI_DIST: piDist,
    };
    const witnessed = run(process.execPath, [witness], { cwd: temp, env: witnessEnv, timeout: 5 * 60_000 });
    assert.equal(witnessed.status, 0, `${label} child SDK witness must exit normally: ${witnessed.stderr || witnessed.stdout}`);
    const line = witnessed.stdout.split("\n").find(candidate => candidate.includes('"ok":true'));
    assert.ok(line, `${label} child SDK witness must report success: ${witnessed.stderr || witnessed.stdout}`);
    const report = JSON.parse(line);
    assert.equal(report.networkAttempts, 0, `${label} witness must attempt zero network access`);
    assert.equal(report.nodeVersion, process.versions.node, `${label} witness must run the selected Node version`);
    assert.equal(await sha256File(report.nativePath), report.nativeSha256, `${label} must identify the executed native bytes`);
    return report.nativeSha256;
  }

  // Register A through the publisher-owned installer: prepared payloads skip
  // npm entirely and verify Core and the owned docs engine first.
  const first = runInstaller(dirA);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.equal(await registeredRoot(), await realpath(dirA), "registration must resolve to the immutable payload A directory");
  assert.equal(existsSync(path.join(dirA, "RELEASE-MANIFEST.json")), true, "registration must not consume the payload manifest");
  for (const backend of ["python", "python3", "pip", "pip3", "code-review-graph", "graphify", "qmd"]) {
    assert.equal(existsSync(path.join(temp, `${backend}.used`)), false, `retired/optional backend must not execute: ${backend}`);
  }
  const servedNativeA = await proveServing(dirA, "payload A");

  const sentinelDir = path.join(project, ".pi", "navigation");
  await mkdir(sentinelDir, { recursive: true });
  await writeFile(path.join(sentinelDir, "release-sentinel.json"), JSON.stringify({ release: "a" }));
  await writeFile(path.join(sentinelDir, "sentinel-data.txt"), "disposable consumer data\n");

  // Withhold-and-refuse legs: move a required file outside the package root,
  // prove the installer refuses without repairing or re-registering, then
  // restore the exact bytes (proved by digest equality).
  const stashDir = path.join(temp, "withheld");
  await mkdir(stashDir, { recursive: true });
  async function withholdRefuseRestore(relative, refusePattern, label) {
    const target = path.join(dirA, relative);
    const before = await sha256File(target);
    const stash = path.join(stashDir, relative.replaceAll("/", "__"));
    await rename(target, stash);
    const refused = runInstaller(dirA);
    const output = `${refused.stdout}\n${refused.stderr}`;
    assert.notEqual(refused.status, 0, `${label}: installer must refuse with ${relative} withheld`);
    assert.match(output, refusePattern, `${label}: refusal must name the withheld requirement: ${output.slice(-2000)}`);
    assert.equal(await registeredRoot(), await realpath(dirA), `${label}: refusal must not change registration`);
    assert.equal(existsSync(target), false, `${label}: refusal must not silently repair the withheld file`);
    await rename(stash, target);
    assert.equal(await sha256File(target), before, `${label}: withheld bytes must restore exactly`);
  }
  await withholdRefuseRestore(
    path.join("native", "analysis", "runtime", "maintenance.cjs"),
    /maintenance\.cjs/,
    "withheld maintenance worker",
  );
  await withholdRefuseRestore("RELEASE-MANIFEST.json", /Missing RELEASE-MANIFEST\.json/, "withheld release manifest");

  // Update leg: fully verify B (Core + owned node:sqlite docs engine) BEFORE
  // removing A's registration, then register B by local path.
  const coreB = run(process.execPath, ["scripts/pi-nav-build.mjs", "check-core", "--json"], { cwd: dirB, env });
  assert.equal(coreB.status, 0, coreB.stderr || coreB.stdout);
  const docsSmokeB = run(process.execPath, ["--input-type=module", "-e", "import { openDocsDatabase } from './src/core/docs-engine.ts'; const db = openDocsDatabase(':memory:'); db.close();"], { cwd: dirB, env });
  assert.equal(docsSmokeB.status, 0, docsSmokeB.stderr || docsSmokeB.stdout);
  const removeA = run(pi, ["remove", dirA], { cwd: project, env });
  assert.equal(removeA.status, 0, removeA.stderr || removeA.stdout);
  const installB = run(pi, ["install", dirB], { cwd: project, env });
  assert.equal(installB.status, 0, installB.stderr || installB.stdout);
  assert.equal(await registeredRoot(), await realpath(dirB), "update must leave B as the sole registration");
  const servedNativeB = await proveServing(dirB, "payload B");
  t.diagnostic(`executed native payloads: A=${servedNativeA}, B=${servedNativeB}; ${servedNativeA === servedNativeB ? "same native bytes" : "distinct native bytes"}`);
  assert.equal(await sha256File(path.join(dirA, "RELEASE-MANIFEST.json")), manifestDigestA, "payload A bytes must be retained after update");

  // Rollback leg: re-verify A, re-register it by local path, and prove a fresh
  // child serves A again.
  const coreAgain = run(process.execPath, ["scripts/pi-nav-build.mjs", "check-core", "--json"], { cwd: dirA, env });
  assert.equal(coreAgain.status, 0, coreAgain.stderr || coreAgain.stdout);
  const removeB = run(pi, ["remove", dirB], { cwd: project, env });
  assert.equal(removeB.status, 0, removeB.stderr || removeB.stdout);
  const installAgain = run(pi, ["install", dirA], { cwd: project, env });
  assert.equal(installAgain.status, 0, installAgain.stderr || installAgain.stdout);
  assert.equal(await registeredRoot(), await realpath(dirA), "rollback must leave A as the sole registration");
  assert.equal(await proveServing(dirA, "rolled-back payload A"), servedNativeA, "rollback must execute the original native bytes");

  // Removal leg: unregistering a local path only drops the settings entry.
  const removed = run(pi, ["remove", dirA], { cwd: project, env });
  assert.equal(removed.status, 0, removed.stderr || removed.stdout);
  assert.deepEqual(JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8")).packages, [], "removal must unregister the package");
  // Project-local adoption uses Pi directly after the same verification gates;
  // the extension installer is intentionally user-global and has no scope flag.
  const localInstall = run(pi, ["install", dirB, "-l", "--approve"], { cwd: project, env });
  assert.equal(localInstall.status, 0, localInstall.stderr || localInstall.stdout);
  const projectSettingsDir = path.join(project, ".pi");
  const localSettings = JSON.parse(await readFile(path.join(projectSettingsDir, "settings.json"), "utf8"));
  assert.equal(localSettings.packages.length, 1);
  const localEntry = localSettings.packages[0];
  assert.equal(await realpath(path.resolve(projectSettingsDir, typeof localEntry === "string" ? localEntry : localEntry.source)), await realpath(dirB));
  assert.deepEqual(JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8")).packages, [],
    "project-local adoption must not add a global package");
  assert.equal(await proveServing(dirB, "project-local payload B"), servedNativeB);
  const localRemove = run(pi, ["remove", dirB, "-l", "--approve"], { cwd: project, env });
  assert.equal(localRemove.status, 0, localRemove.stderr || localRemove.stdout);
  assert.deepEqual(JSON.parse(await readFile(path.join(projectSettingsDir, "settings.json"), "utf8")).packages, []);
  t.diagnostic("project-local registration served B and was removed without adding global ownership");

  assert.equal(JSON.parse(await readFile(path.join(sentinelDir, "release-sentinel.json"), "utf8")).release, "a", "removal must retain the disposable consumer store");
  assert.equal(existsSync(path.join(sentinelDir, "sentinel-data.txt")), true, "removal must retain consumer data");
  assert.equal(existsSync(path.join(project, "src", "alpha.ts")), true, "removal must not touch consumer source");
  assert.equal(await sha256File(path.join(dirA, "RELEASE-MANIFEST.json")), manifestDigestA, "removal must leave payload A bytes unchanged");
  assert.equal(await sha256File(path.join(dirA, "native", "analysis", "runtime", "maintenance.cjs")), maintenanceDigestA, "removal must leave payload A maintenance bytes unchanged");
  assert.equal(await sha256File(path.join(dirB, "RELEASE-MANIFEST.json")), manifestDigestB, "removal must leave payload B bytes unchanged");
  assert.equal(await sha256File(path.join(dirB, "native", "analysis", "runtime", "maintenance.cjs")), maintenanceDigestB, "removal must leave payload B maintenance bytes unchanged");
  assert.equal(existsSync(path.join(dirA, ".git")), false, "local journey must not create managed-clone state in payload A");
  assert.equal(existsSync(path.join(dirB, ".git")), false, "local journey must not create managed-clone state in payload B");
});
