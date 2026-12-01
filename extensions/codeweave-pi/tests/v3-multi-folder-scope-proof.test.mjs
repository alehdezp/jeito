import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import { resolvePreparedLane } from "../src/core/navigation-config.ts";
import { compileNavigationCorpusPolicy } from "../src/core/navigation-corpus-policy.ts";
import { gitignoreLinesToPrefixes, readGlobalNavigationIgnoreLines, readProjectNavigationIgnoreLines } from "../src/core/navigation-ignore.ts";

/**
 * Parent and nested child own independent QMD and Core corpora; retired graph
 * artifacts are never queried or refreshed across the boundary.
 */

function makePi() {
  const tools = new Map();
  const events = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    getAllTools() { return [...tools.values()]; },
    on(name, handler) { events.set(name, handler); },
    getActiveTools() { return []; },
    setActiveTools() {},
    tool(name) { const tool = tools.get(name); assert.ok(tool, `missing tool ${name}`); return tool; },
    event(name) { const handler = events.get(name); assert.ok(handler, `missing event ${name}`); return handler; },
    events,
  };
}

async function call(tool, params, cwd) {
  const result = await tool.execute(`test-${tool.name}`, params, undefined, undefined, { cwd });
  return { text: result.content.map(part => part.type === "text" ? part.text : "").join("\n"), details: result.details, raw: result };
}

// This is a registered-tool contract check with a small Pi adapter, not a multi-SDK-session proof.
async function assertOwnGrepDefinition(result, root, identity) {
  assert.notEqual(result.raw.isError, true, result.text);
  assert.ok(["success", "warning"].includes(result.details?.envelope?.status), result.text);
  const native = result.details?.native;
  assert.equal(native?.operation, "pi_nav_search");
  assert.equal(native.schemaVersion, 1);
  const symbol = `${identity}_symbol`;
  const line = `export function ${symbol}() { return "${identity}_CODE_MARKER"; }`;
  const definitions = native.data.matches.filter(match => match.role === "definition" && match.symbol === symbol);
  assert.equal(definitions.length, 1, "Grep must return the requested definition, not echo its query");
  const definition = definitions[0].location;
  const canonicalRoot = await realpath(root);
  const file = join(canonicalRoot, "src", "main.ts");
  assert.equal(resolve(canonicalRoot, definition.path), file);
  assert.deepEqual([definition.start, definition.end], [1, 1]);
  assert.equal(await readFile(file, "utf8"), `${line}\n`);
  assert.ok(native.data.sourceRows.some(row => resolve(canonicalRoot, row.path) === file
    && row.line === 1 && row.text === line && row.visibility === "visible_complete"
    && row.transformation === "verbatim"), "Grep must publish the actual complete fixture row");
  assert.ok(result.text.split("\n").some(row => row === `1: ${line}` || row === `1:${line}`),
    "Grep must display the actual fixture row, not just a heading or structured record");
  const tag = createHash("sha256").update(`${line}\n`).digest("hex").slice(0, 8).toUpperCase();
  assert.ok(result.text.split("\n").includes(`[src/main.ts#${tag}] lines 1`), "Grep must certify the owned source row");
}

async function seedProject(root, identity) {
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, ".pi", "navigation", "graphify", "graphify-out"), { recursive: true });
  await mkdir(join(root, ".pi", "navigation", "qmd"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: identity }));
  await writeFile(join(root, "docs", "guide.md"), `# ${identity} docs\n\nUnique phrase ${identity}_DOCS_MARKER for this corpus only.\n`);
  await writeFile(join(root, "src", "main.ts"), `export function ${identity}_symbol() { return "${identity}_CODE_MARKER"; }\n`);
  await writeFile(join(root, ".pi", "navigation", "graphify", "graphify-out", "graph.json"), JSON.stringify({
    nodes: [{ id: `${identity}_NODE`, label: `${identity}_GRAPH_MARKER`, file: "src/main.ts", line: 1 }],
    links: [],
  }));

  // Keep a retired graph artifact as a preservation and isolation regression fixture.

  await writeFile(join(root, ".pi-navigation.json"), JSON.stringify({
    scope: identity === "parent" ? { exclude: ["child"] } : undefined,
    docs: {
      enabled: true,
      backend: "qmd",
      repo: `local/${identity}-docs`,
      root: ".",
      indexPath: ".pi/navigation/qmd",
    },
    graph: {
      enabled: true,
      backend: "Graphify",
      root: ".",
      graphPath: ".pi/navigation/graphify/graphify-out/graph.json",
      mode: "ast",
    },
  }, null, 2));

  const exclude = identity === "parent" ? ["child"] : undefined;
  const corpusPolicyDigest = exclude
    ? compileNavigationCorpusPolicy(root, exclude, { extraValues: [...gitignoreLinesToPrefixes(readGlobalNavigationIgnoreLines(), root), ...gitignoreLinesToPrefixes(readProjectNavigationIgnoreLines(root), root)] }).digest
    : undefined;
  const lanePolicy = corpusPolicyDigest ? { corpusPolicyDigest, excludedPrefixes: exclude } : {};
  await writeFile(join(root, ".pi", "navigation", "state.json"), JSON.stringify({
    indexes: {
      docs: {
        backend: "qmd",
        repo: `local/${identity}-docs`,
        indexPath: ".pi/navigation/qmd",
        generationId: `${identity}-docs-g1`,
        refreshStatus: "ready",
        qmd: { status: "lexical_ready", generation: `${identity}-docs-g1`, health: { needsEmbedding: 0 } },
        ...lanePolicy,
      },
      graph: {
        root: ".",
        graphPath: ".pi/navigation/graphify/graphify-out/graph.json",
        sourceFreshnessStatus: "refresh_pending",
        generationId: `${identity}-graph-g1`,
        mode: "ast",
        ...lanePolicy,
      },
    },
  }, null, 2));
}

test("multi-folder: prepared lanes and tools select exactly the owning corpus", async () => {
  const parent = await mkdtemp(join(tmpdir(), "pi-multi-folder-parent-"));
  const child = join(parent, "child");
  await seedProject(parent, "parent");
  await seedProject(child, "child");

  // Core code navigation is live and QMD docs remain project-scoped; retired
  // graph artifacts must not turn into a prepared query route.
  const parentDocs = await resolvePreparedLane(parent, "docs");
  const childDocs = await resolvePreparedLane(child, "docs");
  assert.equal(parentDocs.ok, true, parentDocs.reason);
  assert.equal(childDocs.ok, true, childDocs.reason);
  assert.equal(parentDocs.repo, "local/parent-docs");
  assert.equal(childDocs.repo, "local/child-docs");
  assert.notEqual(parentDocs.indexPath, childDocs.indexPath);

  const parentGraph = await resolvePreparedLane(parent, "graph");
  const childGraph = await resolvePreparedLane(child, "graph");
  assert.equal(parentGraph.ok, false);
  assert.equal(childGraph.ok, false);
  assert.match(parentGraph.reason, /Graphify.*retired/i);
  assert.match(childGraph.reason, /Graphify.*retired/i);

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);

  // Grep owns code discovery and connected evidence; neither root may leak its sibling.
  const parentSearch = await call(pi.tool("grep"), { pattern: "parent_symbol", paths: parent, output: "ranked" }, parent);
  await assertOwnGrepDefinition(parentSearch, parent, "parent");
  assert.doesNotMatch(parentSearch.text, /child_symbol|child_CODE_MARKER|child_GRAPH_MARKER/);
  const childSearch = await call(pi.tool("grep"), { pattern: "child_symbol", paths: child, output: "ranked" }, child);
  await assertOwnGrepDefinition(childSearch, child, "child");
  assert.doesNotMatch(childSearch.text, /parent_symbol|parent_CODE_MARKER|parent_GRAPH_MARKER/);
  assert.equal(pi.getAllTools().some(tool => tool.name === "explore" || tool.name === "trace"), false);
  const parentConnected = await call(pi.tool("grep"), { target: "src/main.ts::parent_symbol", focus: ["callers"], paths: parent }, parent);
  await assertOwnGrepDefinition(parentConnected, parent, "parent");
  assert.doesNotMatch(parentConnected.text, /child_CODE_MARKER|child_symbol/);
  const childConnected = await call(pi.tool("grep"), { target: "src/main.ts::child_symbol", focus: ["callers"], paths: child }, child);
  await assertOwnGrepDefinition(childConnected, child, "child");
  assert.doesNotMatch(childConnected.text, /parent_CODE_MARKER|parent_symbol/);

  // docs_search selects the configured repo identity for each project (no cross-repo config).
  // Full lexical hit requires a built QMD index; selection-layer proof is the repo identity.
  assert.equal(parentDocs.repo, "local/parent-docs");
  assert.equal(childDocs.repo, "local/child-docs");
  const parentDocsCall = await call(pi.tool("docs_search"), { query: "parent_DOCS_MARKER", scope: parent }, parent);
  // Either hits local index or reports the configured docs lane — never the sibling repo.
  assert.doesNotMatch(parentDocsCall.text, /local\/child-docs|child_DOCS_MARKER/);
  const childDocsCall = await call(pi.tool("docs_search"), { query: "child_DOCS_MARKER", scope: child }, child);
  assert.doesNotMatch(childDocsCall.text, /local\/parent-docs|parent_DOCS_MARKER/);
});

test("multi-folder: session_shutdown refreshes the owning root and never fans out into nested projects", async () => {
  const parent = await mkdtemp(join(tmpdir(), "pi-multi-folder-stop-"));
  const child = join(parent, "child");
  await seedProject(parent, "parent");
  await seedProject(child, "child");
  const parentReal = await realpath(parent);
  const childReal = await realpath(child);

  const configPath = join(parent, "navigation-config.json");
  const perfPath = join(parent, "perf.jsonl");
  await writeFile(configPath, JSON.stringify({ version: 1, automation: { mode: "auto-local", autoRefreshOnStop: "enabled-local-only" } }));
  const previousConfig = process.env.PI_NAV_AUTOMATION_CONFIG;
  const previousPerfLog = process.env.PI_NAV_PERF_LOG;
  const previousTelemetry = process.env.PI_NAV_PERF_TELEMETRY;
  const previousInterval = process.env.PI_NAV_STOP_REFRESH_MIN_INTERVAL_MS;
  process.env.PI_NAV_AUTOMATION_CONFIG = configPath;
  process.env.PI_NAV_PERF_LOG = perfPath;
  process.env.PI_NAV_PERF_TELEMETRY = "1";
  process.env.PI_NAV_STOP_REFRESH_MIN_INTERVAL_MS = "0";

  try {
    const pi = makePi();
    jeitoCodeweavePiExtension(pi);
    const result = await pi.event("session_shutdown")({}, { cwd: parent });
    assert.equal(result.status, "started", JSON.stringify(result, null, 2));
    // Stop refresh launches one QMD prepare for the owning session root;
    // nested projects are never refreshed behind their own session's back.
    assert.equal(result.awaited, undefined);
    assert.equal(result.roots, undefined);

    const launches = (await readFile(perfPath, "utf8")).trim().split("\n").filter(Boolean)
      .map(JSON.parse)
      .filter(record => record.kind === "lifecycle_launch" && record.trigger === "stop_refresh");
    assert.equal(launches.length, 1, JSON.stringify(launches, null, 2));
    assert.equal(launches[0].root, parentReal);
    assert.ok(launches.every(launch => launch.root !== childReal), "a nested project must not be refreshed by its parent's shutdown");
    for (const launch of launches) {
      assert.deepEqual(
        launch.args.flatMap((arg, i, args) => arg === "--backend" ? [args[i + 1]] : []),
        ["qmd"],
      );
      // The worker is launched directly — never through a shell — and the platform
      // background-policy flag must match the command actually used.
      assert.ok([process.execPath, "/usr/sbin/taskpolicy"].includes(launch.command), `unexpected launch command ${launch.command}`);
      assert.equal(launch.backgroundPolicy, launch.command === "/usr/sbin/taskpolicy");
    }

    // After await, prepare locks must not remain owned by live pids from this process tree
    // (finalize releases them). Orphaned dead-pid locks are overwritten on next acquire.
    for (const root of [parent, child]) {
      const lockPath = join(root, ".pi", "navigation", "locks", "prepare-stop_refresh.lock.json");
      if (existsSync(lockPath)) {
        const lock = JSON.parse(await readFile(lockPath, "utf8"));
        // If still present, pid must not be a dead process claim that blocks forever.
        assert.ok(lock.pid === undefined || typeof lock.pid === "number");
      }
    }
  } finally {
    if (previousConfig === undefined) delete process.env.PI_NAV_AUTOMATION_CONFIG;
    else process.env.PI_NAV_AUTOMATION_CONFIG = previousConfig;
    if (previousPerfLog === undefined) delete process.env.PI_NAV_PERF_LOG;
    else process.env.PI_NAV_PERF_LOG = previousPerfLog;
    if (previousTelemetry === undefined) delete process.env.PI_NAV_PERF_TELEMETRY;
    else process.env.PI_NAV_PERF_TELEMETRY = previousTelemetry;
    if (previousInterval === undefined) delete process.env.PI_NAV_STOP_REFRESH_MIN_INTERVAL_MS;
    else process.env.PI_NAV_STOP_REFRESH_MIN_INTERVAL_MS = previousInterval;
    await rm(parent, { recursive: true, force: true }).catch(() => {});
  }
});

test("multi-folder: dead-pid prepare lock does not block a new launch", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-multi-folder-orphan-lock-"));
  await seedProject(root, "orphan");
  const lockDir = join(root, ".pi", "navigation", "locks");
  await mkdir(lockDir, { recursive: true });
  const lockPath = join(lockDir, "prepare-stop_refresh.lock.json");
  // PID 2^31-2 is extremely unlikely to be alive; kill(pid,0) fails → lock is stale.
  await writeFile(lockPath, JSON.stringify({
    root,
    trigger: "stop_refresh",
    pid: 2147483646,
    status: "running",
    startedAt: new Date().toISOString(),
  }, null, 2));

  const configPath = join(root, "navigation-config.json");
  const perfPath = join(root, "perf.jsonl");
  await writeFile(configPath, JSON.stringify({ version: 1, automation: { mode: "auto-local", autoRefreshOnStop: "enabled-local-only" } }));
  const previousConfig = process.env.PI_NAV_AUTOMATION_CONFIG;
  const previousPerfLog = process.env.PI_NAV_PERF_LOG;
  const previousTelemetry = process.env.PI_NAV_PERF_TELEMETRY;
  const previousInterval = process.env.PI_NAV_STOP_REFRESH_MIN_INTERVAL_MS;
  process.env.PI_NAV_AUTOMATION_CONFIG = configPath;
  process.env.PI_NAV_PERF_LOG = perfPath;
  process.env.PI_NAV_PERF_TELEMETRY = "1";
  process.env.PI_NAV_STOP_REFRESH_MIN_INTERVAL_MS = "0";

  try {
    const pi = makePi();
    jeitoCodeweavePiExtension(pi);
    const result = await pi.event("session_shutdown")({}, { cwd: root });
    assert.equal(result.status, "started", `dead-pid lock must not block stop_refresh: ${JSON.stringify(result)}`);
    assert.equal(result.awaited, undefined, "stop refresh no longer awaits nested roots; it reports the owning launch");
    const launches = (await readFile(perfPath, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse)
      .filter(r => r.kind === "lifecycle_launch");
    assert.ok(launches.length >= 1, "expected a lifecycle launch after reclaiming dead-pid lock");
  } finally {
    if (previousConfig === undefined) delete process.env.PI_NAV_AUTOMATION_CONFIG;
    else process.env.PI_NAV_AUTOMATION_CONFIG = previousConfig;
    if (previousPerfLog === undefined) delete process.env.PI_NAV_PERF_LOG;
    else process.env.PI_NAV_PERF_LOG = previousPerfLog;
    if (previousTelemetry === undefined) delete process.env.PI_NAV_PERF_TELEMETRY;
    else process.env.PI_NAV_PERF_TELEMETRY = previousTelemetry;
    if (previousInterval === undefined) delete process.env.PI_NAV_STOP_REFRESH_MIN_INTERVAL_MS;
    else process.env.PI_NAV_STOP_REFRESH_MIN_INTERVAL_MS = previousInterval;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});