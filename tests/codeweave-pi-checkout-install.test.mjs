import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const suiteRoot = path.resolve(new URL("..", import.meta.url).pathname);
const supported = ["darwin", "linux"].includes(process.platform) && process.arch === "arm64";
// Consume the same explicitly prepared artifact as the local-path journey, never the
// protected checkout's potentially mismatched source/runtime pair.
const installAuthorized = process.env.PI_NAV_TEST_INSTALL === "1" && Boolean(process.env.PI_NAV_RELEASE_ARCHIVE);

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 20 * 60_000, ...options });
}


// Model-cache seeding lives in the shared QA fixture helper (clone/copy only,
// never acquisition or terms inference). Explicit PI_NAV_TEST_QMD_CACHE is used
// verbatim or fails outright; otherwise the owned default from the copied
// extension's own model-assets module applies. The legacy cache is not consulted.

test("prepared checkout installs Core plus local QMD without Python and registers only codeweave-pi", { skip: !supported || !installAuthorized }, async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "codeweave-pi-checkout-install-"));
  if (!process.env.PI_NAV_KEEP_RELEASE_FIXTURE) t.after(() => rm(temp, { recursive: true, force: true }));
  else console.error(`checkout install fixture retained at ${temp}`);

  const checkout = path.join(temp, "checkout");
  const extension = path.join(checkout, "extensions", "codeweave-pi");
  await mkdir(path.dirname(extension), { recursive: true });
  const archive = path.resolve(process.env.PI_NAV_RELEASE_ARCHIVE);
  assert.equal(existsSync(archive), true, `prepared release archive is missing: ${archive}`);
  const extracted = path.join(temp, "archive");
  await mkdir(extracted);
  const unpacked = run("tar", ["-xzf", archive, "-C", extracted]);
  assert.equal(unpacked.status, 0, unpacked.stderr || unpacked.stdout);
  await rename(path.join(extracted, "jeito-codeweave-pi"), extension);
  assert.equal(existsSync(path.join(extension, "RELEASE-MANIFEST.json")), true, "checkout fixture requires a matched prepared payload");
  await cp(path.join(suiteRoot, "package.json"), path.join(checkout, "package.json"));

  const home = path.join(temp, "home");
  const agentDir = path.join(home, "agent");
  const project = path.join(temp, "consumer");
  const modelCache = path.join(home, ".cache", "jeito", "codeweave-pi", "qmd-models");
  const assets = await import(pathToFileURL(path.join(extension, "native/qmd/runtime/model-assets.js")));
  const { seedValidatedModelCache } = await import("../extensions/codeweave-pi/tests/fixtures/seed-validated-models.mjs");
  const explicitCache = process.env.PI_NAV_TEST_QMD_CACHE;
  try {
    await seedValidatedModelCache({ assets, sourceDir: explicitCache ?? assets.QMD_MODEL_CACHE_DIR, targetDir: modelCache });
  } catch (error) {
    throw new Error(`${explicitCache ? "PI_NAV_TEST_QMD_CACHE is set but unusable" : "no verified host QMD model bytes found"}: ${error instanceof Error ? error.message : error}`);
  }
  const decoys = path.join(temp, "decoys");
  await mkdir(project);
  await mkdir(path.join(project, ".git"));
  await writeFile(path.join(project, "README.md"), "# Installed codeweave-pi\n\nautomatic local semantic readiness\n");
  await mkdir(path.join(project, "src"));
  // Source-only consumer fixture: the witness inspects this contract; it never
  // calls these functions or writes through the fixture's writeFileSync.
  await writeFile(path.join(project, "src", "document.ts"), [
    'import { writeFileSync } from "node:fs";',
    '',
    'export function validateDocument(text: string): void {',
    '  if (!text.trim()) throw new Error("empty document");',
    '}',
    '',
    'export function writeDocument(destination: string, text: string): string {',
    '  writeFileSync(destination, text);',
    '  try {',
    '    validateDocument(text);',
    '  } catch {',
    '    return "written; validation failed";',
    '  }',
    '  return "written and validated";',
    '}',
    '',
  ].join("\n"));
  await mkdir(decoys);
  const forbiddenCommands = ["python", "python3", "pip", "pip3", "code-review-graph", "graphify", "qmd", "readelf", "file", "otool", "codesign"];
  for (const backend of forbiddenCommands) {
    const file = path.join(decoys, backend);
    await writeFile(file, `#!/bin/sh\ntouch ${JSON.stringify(path.join(temp, `${backend}.used`))}\nexit 99\n`);
    await chmod(file, 0o755);
  }
  const npmCache = path.join(temp, "npm-cache");
  if (process.env.PI_NAV_TEST_NPM_CACHE) {
    await cp(path.join(process.env.PI_NAV_TEST_NPM_CACHE, "_cacache"), path.join(npmCache, "_cacache"),
      { recursive: true, mode: constants.COPYFILE_FICLONE, errorOnExist: true, force: false });
  }


  const pi = run("which", ["pi"]).stdout.trim();
  const env = {
    ...process.env,
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    npm_config_cache: npmCache,
    npm_config_userconfig: path.join(home, ".npmrc"),
    npm_config_globalconfig: path.join(home, "global.npmrc"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    PATH: [decoys, path.dirname(process.execPath), path.dirname(pi), "/usr/bin", "/bin"].join(path.delimiter),
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") || key.startsWith("PI_NAV_") || key.startsWith("QMD_")) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  delete env.PI_NAV_PYTHON;
  delete env.ZEROENTROPY_API_KEY;
  delete env.VOYAGE_API_KEY;
  delete env.OPENROUTER_API_KEY;
  assert.equal(run("node", ["-p", "process.versions.node"], { cwd: project, env }).stdout.trim(), process.versions.node,
    "installer shebangs must use the Node version selected for this test");
  const installed = run("npm", ["run", "install:codeweave-pi"], { cwd: checkout, env });
  assert.equal(installed.status, 0, installed.stderr || installed.stdout);
  assert.match(installed.stdout, /Core and both pinned QMD models passed verification/);
  assert.match(installed.stdout, /Graphify maps and path\/explain are retired; existing stores are not migrated or deleted/);

  assert.equal(existsSync(path.join(checkout, "node_modules")), false, "root workspace must not be installed");
  for (const required of [
    "native/analysis/runtime/codegraph-kernel.node",
    "native/analysis/runtime/core.cjs",
    "native/analysis/runtime/schema.sql",
    "native/analysis/runtime/maintenance.cjs",
    "native/analysis/runtime/parse-worker.js",
    "native/analysis/runtime/store-worker.js",
    "native/analysis/runtime/maintenance-schema.sql",
    "native/analysis/runtime/package.json",
    "native/analysis/runtime/semantic-model/config.json",
    "native/analysis/runtime/semantic-model/tokenizer.json",
    "native/analysis/runtime/semantic-model/model.safetensors",
    "node_modules/node-llama-cpp/package.json",
    "native/qmd/runtime/index.js",
    "skills/deep-navigation-onboard/SKILL.md",
    "skills/navigation-setup/SKILL.md",
  ]) assert.equal(existsSync(path.join(extension, required)), true, `missing ${required}`);
  assert.equal(existsSync(path.join(extension, ".runtime")), false, "default install must not provision optional Python");
  const modelFiles = await readdir(modelCache);
  assert.equal(modelFiles.some(file => file.includes("embeddinggemma-300M-Q8_0.gguf")), true);
  assert.equal(modelFiles.some(file => file.includes("qwen3-reranker-0.6b-q8_0.gguf")), true);

  const settings = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
  assert.equal(settings.packages.length, 1);
  const configuredSource = typeof settings.packages[0] === "string" ? settings.packages[0] : settings.packages[0].source;
  assert.equal(await realpath(path.resolve(agentDir, configuredSource)), await realpath(extension));

  const prepared = run(process.execPath, ["scripts/navigation-freshen.mjs", "docs", "--path", project, "--json"], { cwd: extension, env });
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout);
  const preparedReport = JSON.parse(prepared.stdout.trim());
  assert.equal(preparedReport.qmd.status, "ready", prepared.stdout);
  assert.equal(preparedReport.qmd.semantic_provider, "local", prepared.stdout);

  const piPackageRoot = path.dirname(path.dirname(path.dirname(await realpath(pi))));
  assert.equal(JSON.parse(await readFile(path.join(piPackageRoot, "package.json"), "utf8")).name,
    "@earendil-works/pi-coding-agent", "SDK must resolve from the installed Pi package root");
  // The SDK must inherit the same private HOME/config as the installer, not
  // initialize a model registry or native singleton in the test runner's host.
  // A file entrypoint keeps --input-type out of node-llama-cpp's inherited fork args.
  const witnessPath = path.join(temp, "installed-docs-witness.mjs");
  await writeFile(witnessPath, `
    import assert from "node:assert/strict";
    import { spawnSync } from "node:child_process";
    import { createHash } from "node:crypto";
    import net from "node:net";
    import { readFile, realpath } from "node:fs/promises";
    import { pathToFileURL } from "node:url";
    const { PROJECT, AGENT_DIR, INSTALLED_ROOT, PI_DIST } = process.env;
    assert.equal(process.env.HOME, process.env.HOME_DIR);
    assert.equal(process.env.PI_CODING_AGENT_DIR, AGENT_DIR);
    let networkAttempts = 0;
    const deny = () => { networkAttempts++; throw Error("network denied"); };
    globalThis.fetch = deny;
    net.Socket.prototype.connect = deny;
    const sdk = await import(pathToFileURL(PI_DIST + "/index.js").href);
    const settingsManager = sdk.SettingsManager.create(PROJECT, AGENT_DIR);
    const loader = new sdk.DefaultResourceLoader({ cwd: PROJECT, agentDir: AGENT_DIR, settingsManager,
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const modelRuntime = await sdk.ModelRuntime.create({ authPath: AGENT_DIR + "/absent-auth.json", modelsPath: null,
      modelsStorePath: AGENT_DIR + "/models", refreshOnCreate: false, allowModelNetwork: false });
    modelRuntime.hasConfiguredAuth = () => true;
    const model = { id: "stub", name: "No agent inference", provider: "probe", api: "openai-completions",
      baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 100 };
    const { session } = await sdk.createAgentSession({ cwd: PROJECT, agentDir: AGENT_DIR, model, modelRuntime,
      settingsManager, resourceLoader: loader, noTools: "builtin",
      sessionManager: sdk.SessionManager.inMemory(PROJECT) });
    session.agent.prompt = async () => { throw Error("Agent inference must not run"); };
    const errors = [];
    await session.bindExtensions({ mode: "rpc", onError: error => errors.push(String(error.message)) });
    const runtime = new sdk.AgentSessionRuntime(session, { cwd: PROJECT, agentDir: AGENT_DIR },
      async () => { throw Error("No replacement requested"); });
    try {
      const publicTools = session.agent.state.tools.map(tool => tool.name).sort();
      assert.deepEqual(publicTools, ["diff", "docs_search", "edit", "find", "grep", "ls", "lsp_validate", "read", "refs", "write"],
        "prepared package must register the final surface without Explore or Trace");
      const tool = session.getToolDefinition("docs_search");
      assert.ok(tool);
      const loadedSource = session.getAllTools().find(tool => tool.name === "docs_search")?.sourceInfo?.path;
      assert.equal(await realpath(loadedSource), await realpath(INSTALLED_ROOT + "/index.ts"));
      for (const name of publicTools) {
        const source = session.getAllTools().find(tool => tool.name === name)?.sourceInfo?.path;
        assert.equal(await realpath(source), await realpath(INSTALLED_ROOT + "/index.ts"), "tool must originate in the installed payload: " + name);
      }
      const occurrence = await session.getToolDefinition("grep").execute("checkout-live-source",
        { pattern: "automatic local semantic readiness", paths: "README.md", syntax: "literal", output: "matches" },
        undefined, undefined, { cwd: PROJECT, mode: "print", hasUI: false, ui: { notify() {} } });
      assert.match(occurrence.content.map(part => part.text ?? "").join("\\n"), /^3: automatic local semantic readiness$/m);
      // Registration and literal Matches alone accepted a source/new-native skew.
      // Exercise the two real contracts that failed in the reloaded installation.
      const fileAnswer = await session.getToolDefinition("grep").execute("checkout-file-subject",
        { target: "src/document.ts" }, undefined, undefined,
        { cwd: PROJECT, mode: "print", hasUI: false, ui: { notify() {} } });
      const fileText = fileAnswer.content.map(part => part.text ?? "").join("\\n");
      assert.notEqual(fileAnswer.details.envelope.status, "error", fileText);
      assert.equal(fileAnswer.details.native.data.kind, "file", fileText);
      assert.match(fileText, /Ranked file inspection/);
      assert.match(fileText, /validateDocument/);
      assert.match(fileText, /writeDocument/);
      const questionAnswer = await session.getToolDefinition("grep").execute("checkout-question-focus",
        { target: "src/document.ts:writeDocument",
          pattern: "what happens if validation throws after the file is written?", focus: ["callees"] },
        undefined, undefined, { cwd: PROJECT, mode: "print", hasUI: false, ui: { notify() {} } });
      const questionText = questionAnswer.content.map(part => part.text ?? "").join("\\n");
      assert.notEqual(questionAnswer.details.envelope.status, "error", questionText);
      assert.equal(questionAnswer.details.native.data.focus.status, "ok", questionText);
      assert.deepEqual(questionAnswer.details.native.data.focus.evidence, ["callees"]);
      assert.ok(questionText.includes('writeFileSync(destination, text)'), questionText);
      assert.ok(questionText.includes('return "written; validation failed"'), questionText);
      assert.equal(questionAnswer.details.native.data.query, "what happens if validation throws after the file is written?");
      assert.ok(questionText.includes("export function validateDocument(text: string): void {"),
        "callee declaration outside the target must be shown: " + questionText);
      assert.match(questionText, /binding unverified/);
      const sourceLines = (await readFile(PROJECT + "/src/document.ts", "utf8")).split("\\n");
      for (const [answer, answerText] of [[fileAnswer, fileText], [questionAnswer, questionText]]) {
        const authority = answer.details.envelope.artifacts.find(value => value.startsWith("[src/document.ts#") && value.endsWith("]"));
        assert.ok(authority && answerText.includes(authority), "shown source needs an authority receipt: " + answerText);
        if (answer === questionAnswer) {
          const footer = answerText.split("\\n").find(line => line.startsWith(authority + " lines "));
          assert.ok(footer, "callee signature needs a source certificate: " + answerText);
          const certifiedRows = new Set(footer.slice((authority + " lines ").length).split(",").flatMap(range => {
            const [start, end = start] = range.split("-").map(Number);
            return Array.from({ length: end - start + 1 }, (_, offset) => start + offset);
          }));
          assert.ok(certifiedRows.has(3), "callee signature needs line-3 authority: " + answerText);
          for (const row of [3, 4, 5].filter(row => certifiedRows.has(row))) {
            // A declaration range header displays its start row, not its whole range.
            const shown = answerText.split("\\n").map(line => /^\\s*(?:([1-9]\\d*)|\\[([1-9]\\d*)-[1-9]\\d*\\]):(.*)$/.exec(line))
              .filter(match => match && Number(match[1] ?? match[2]) === row).map(match => match[3]);
            assert.ok(shown.some(line => line === sourceLines[row-1] || line === " " + sourceLines[row-1]), "certified callee row must actually be displayed: " + answerText);
          }
        }
        for (const row of answer === fileAnswer ? [4, 8, 12] : [8, 12]) {
          const prefix = row + ":";
          const shown = answerText.split("\\n").filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length));
          assert.ok(shown.some(line => line === sourceLines[row - 1] || line === " " + sourceLines[row - 1]),
            "expected current source row " + row + ": " + answerText);
        }
      }
      // Exercise changed maintenance from the installed layout, then require the
      // already-running registered reader to consume that exact publication.
      const refreshed = spawnSync(process.execPath,
        [INSTALLED_ROOT + "/scripts/navigation-freshen.mjs", "code", "--path", PROJECT, "--json"],
        { cwd: INSTALLED_ROOT, env: process.env, encoding: "utf8", timeout: 150_000, maxBuffer: 16 * 1024 * 1024 });
      assert.equal(refreshed.status, 0, refreshed.stderr || refreshed.stdout);
      const coreReport = JSON.parse(refreshed.stdout.trim());
      assert.equal(coreReport.status, "success", refreshed.stdout);
      const publication = coreReport.diagnostics.find(value => value.startsWith("code_maintenance_run="));
      assert.ok(publication, "installed Core CLI must identify its published run");
      const publishedRun = publication.slice("code_maintenance_run=".length);
      const indexed = await session.getToolDefinition("grep").execute("checkout-published-core",
        { target: "src/document.ts:writeDocument" }, undefined, undefined,
        { cwd: PROJECT, mode: "print", hasUI: false, ui: { notify() {} } });
      const indexedText = indexed.content.map(part => part.text ?? "").join("\\n");
      assert.notEqual(indexed.details.envelope.status, "error", indexedText);
      assert.equal(indexed.details.native.data.analysis?.indexedRunId, publishedRun, "installed reader must use this consumer's published Core run");
      assert.ok(indexedText.includes('writeFileSync(destination, text)') && indexedText.includes('return "written; validation failed"'), indexedText);
      const searched = await tool.execute("checkout-local-docs", { query: "automatic local semantic readiness", scope: PROJECT },
        undefined, undefined, { cwd: PROJECT, mode: "print", hasUI: false, ui: { notify() {} } });
      const text = searched.content.map(part => part.text ?? "").join("\\n");
      assert.match(text, /Search mode: hybrid/);
      assert.match(text, /privacy=local_index_local_inference/);
      // docs_search returns ranked section evidence; numbered mutation authority
      // belongs to Read. Require the answer-bearing result, not the query echo.
      assert.match(text, /^1\\. README\\.md:installed-codeweave-pi#1 · L1-3$/m);
      assert.match(text, /^\\s+automatic local semantic readiness · score=/m);
      const nativePath = await realpath(INSTALLED_ROOT + "/native/pi-nav/native/pi_nav."
        + process.platform + "-" + process.arch + ".node");
      const loadedNativePaths = process.report.getReport().sharedObjects.filter(value => /pi_nav.*[.]node$/.test(value));
      assert.deepEqual(await Promise.all(loadedNativePaths.map(value => realpath(value))), [nativePath],
        "the fresh process must map exactly the installed payload's native addon");
      const nativeSha256 = createHash("sha256").update(await readFile(nativePath)).digest("hex");
      console.log(JSON.stringify({ loadedSource, nativePath, nativeSha256, publicTools, liveGrepSource: true, liveGrepFile: true,
        fileText, questionText, focus: questionAnswer.details.native.data.focus,
        installedCorePublication: publishedRun, indexedText,
        liveGrepQuestionFocus: true, nodeVersion: process.versions.node, text, agentInference: false, localQmdInference: true }));
    } finally { await runtime.dispose(); session.dispose(); }
    assert.deepEqual(errors, []);
    assert.equal(networkAttempts, 0);
  `);
  const witness = run(process.execPath, [witnessPath], { cwd: project, env: { ...env, PI_NAV_NO_AUTO_SETUP: "1", PROJECT: project,
    HOME_DIR: home, AGENT_DIR: agentDir, INSTALLED_ROOT: extension, PI_DIST: path.join(piPackageRoot, "dist") } });
  assert.equal(witness.status, 0, witness.stderr || witness.stdout);
  for (const command of forbiddenCommands) assert.equal(existsSync(path.join(temp, `${command}.used`)), false,
    `installation and local QMD must not invoke ${command}`);
  t.diagnostic(witness.stdout.trim());
});
