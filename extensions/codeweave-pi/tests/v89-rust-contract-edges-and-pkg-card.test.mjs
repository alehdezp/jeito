import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { callPiNav, graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { buildStateMap } from "../src/core/state-map.ts";
import {
  buildCausalNeighborhood,
  buildCompactSymbolConnectedFooter,
  resolveExternalPackageApiCards,
} from "../src/core/connected-slice.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXTENSION_ROOT = resolve(__dirname, "..");
const REPO_ROOT = resolve(EXTENSION_ROOT, "..", "..");

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return realpathSync(dir);
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

test("v89 native @contract edges index & query qp:, storage:, ctx:, env: in <10ms with const folding + incremental sync", async (t) => {
  const root = makeTempDir("v89-contracts-");
  const stateHome = makeTempDir("v89-state-home-");
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  process.env.PI_NAV_STATE_HOME = stateHome;
  t.after(() => {
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  writeFiles(root, {
    "package.json": JSON.stringify({ name: "v89-contract-fixture", version: "1.0.0" }),
    "src/option-context.tsx": [
      "import { createContext, useContext, use } from 'react';",
      "export const StudioOptionDecisionContext = createContext<{ optionId: string } | null>(null);",
      "export function StudioOptionProvider({ children }: { children: unknown }) {",
      "  return <StudioOptionDecisionContext.Provider value={{ optionId: 'a' }}>{children}</StudioOptionDecisionContext.Provider>;",
      "}",
      "export function OptionBadge() {",
      "  const ctx = useContext(StudioOptionDecisionContext);",
      "  return ctx?.optionId ?? null;",
      "}",
      "export function OptionReact19Leaf() {",
      "  const ctx = use(StudioOptionDecisionContext);",
      "  return ctx?.optionId ?? null;",
      "}",
    ].join("\n") + "\n",
    "src/option-controls.tsx": [
      "import { useQueryState, useQueryStates } from 'nuqs';",
      "const KEYS = { option: 'option' } as const;",
      "const AUTH_STORAGE_KEY = 'auth';",
      "export function OptionControls() {",
      "  const [option, setOption] = useQueryState(KEYS.option);",
      "  const [filters] = useQueryStates({ sort: 'asc' });",
      "  const params = new URLSearchParams(window.location.search);",
      "  params.set('option', 'pro');",
      "  localStorage.setItem(AUTH_STORAGE_KEY, 'jwt-123');",
      "  return { option, setOption, filters };",
      "}",
    ].join("\n") + "\n",
    "src/option-reader.ts": [
      "export function readSelectedOption(search: string) {",
      "  const searchParams = new URLSearchParams(search);",
      "  const chosen = searchParams.get('option');",
      "  const token = localStorage.getItem('auth');",
      "  const apiKey = process.env.OPENROUTER_API_KEY;",
      "  return { chosen, token, apiKey };",
      "}",
    ].join("\n") + "\n",
    "src/backend_env.py": [
      "import os",
      "def get_router_key():",
      "    return os.environ.get('OPENROUTER_API_KEY')",
      "def override_router_key(val):",
      "    os.environ['OPENROUTER_API_KEY'] = val",
    ].join("\n") + "\n",
    "src/native_env.rs": [
      "pub fn load_openrouter_key() -> Option<String> {",
      "    std::env::var(\"OPENROUTER_API_KEY\").ok()",
      "}",
    ].join("\n") + "\n",
  });

  const sync = await graphSyncWithPiNav({ root, force: true, timeoutMs: 15_000 });
  assert.equal(sync.ok, true, `graph sync must succeed: ${JSON.stringify(sync)}`);

  // 1. qp:option — writers & readers via native SQLite in <10ms
  const t0 = performance.now();
  const qpMap = await buildStateMap("qp:option", { cwd: root });
  const qpMs = performance.now() - t0;
  assert.equal(qpMap.ok, true);
  assert.equal(qpMap.source, "native-contract-graph");
  assert.equal(qpMap.canonicalContract, "qp:option");
  assert.ok(qpMap.writers.length >= 2, `expected >=2 qp:option writers, got: ${JSON.stringify(qpMap.writers)}`);
  assert.ok(qpMap.readers.length >= 2, `expected >=2 qp:option readers, got: ${JSON.stringify(qpMap.readers)}`);
  assert.ok(qpMs < 50, `warm native qp:option query should stay ultra-fast (got ${qpMs.toFixed(2)}ms)`);

  // Also test raw native op timing directly (<10ms)
  const rawQp = await callPiNav({
    root,
    operation: "pi_nav_graph_query",
    args: { op: "contracts", target: "qp:option" },
    timeoutMs: 2_000,
  });
  const rawQpData = rawQp.structured.data;
  assert.equal(rawQpData.ready, true);
  assert.equal(rawQpData.contractsIndexed, true);
  assert.ok(Number(rawQpData.elapsedMs) < 10, `native SQLite contract lookup must be <10ms, got ${rawQpData.elapsedMs}ms`);

  // Natural alias `?option` resolves identically
  const aliasQp = await buildStateMap("?option", { cwd: root });
  assert.equal(aliasQp.source, "native-contract-graph");
  assert.equal(aliasQp.canonicalContract, "qp:option");
  assert.equal(aliasQp.writers.length, qpMap.writers.length);

  // 2. storage:auth (const-folded AUTH_STORAGE_KEY -> 'auth')
  const stMap = await buildStateMap("storage:auth", { cwd: root });
  assert.equal(stMap.ok, true);
  assert.equal(stMap.source, "native-contract-graph");
  assert.equal(stMap.writers.length, 1);
  assert.equal(stMap.writers[0].path, "src/option-controls.tsx");
  assert.equal(stMap.readers.length, 1);
  assert.equal(stMap.readers[0].path, "src/option-reader.ts");

  // 3. ctx:StudioOptionDecisionContext (createContext + Provider <-> useContext + React 19 use())
  const ctxMap = await buildStateMap("ctx:StudioOptionDecisionContext", { cwd: root });
  assert.equal(ctxMap.ok, true);
  assert.equal(ctxMap.source, "native-contract-graph");
  assert.ok(ctxMap.writers.length >= 2, `expected createContext + Provider writers: ${JSON.stringify(ctxMap.writers)}`);
  assert.equal(ctxMap.readers.length, 2, `expected useContext + use() readers: ${JSON.stringify(ctxMap.readers)}`);

  // 4. env:OPENROUTER_API_KEY across TS + Python + Rust!
  const envMap = await buildStateMap("env:OPENROUTER_API_KEY", { cwd: root });
  assert.equal(envMap.ok, true);
  assert.equal(envMap.source, "native-contract-graph");
  assert.equal(envMap.writers.length, 1, `expected Python os.environ[...] write: ${JSON.stringify(envMap.writers)}`);
  assert.equal(envMap.writers[0].path, "src/backend_env.py");
  assert.equal(envMap.readers.length, 3, `expected TS + Python + Rust readers: ${JSON.stringify(envMap.readers)}`);
  assert.deepEqual(
    envMap.readers.map((r) => r.path).sort(),
    ["src/backend_env.py", "src/native_env.rs", "src/option-reader.ts"],
  );

  // 5. Incremental sync updates @contract edges cleanly when a writer is removed
  writeFileSync(
    join(root, "src/option-controls.tsx"),
    "export function OptionControls() { return null; }\n",
    "utf8",
  );
  await graphSyncWithPiNav({ root, paths: ["src/option-controls.tsx"], timeoutMs: 10_000 });
  const afterInc = await buildStateMap("storage:auth", { cwd: root });
  assert.equal(afterInc.source, "native-contract-graph");
  assert.equal(afterInc.writers.length, 0, "incremental sync must remove deleted storage:auth writer");
  assert.equal(afterInc.readers.length, 1, "incremental sync must preserve untouched storage:auth reader");
});

test("v89 <10ms node_modules .d.ts public API card unwraps barrels, Rollup aliases, and wires into read/refs connected views", async (t) => {
  // Part A: Real workspace node_modules packages (`yaml` barrel + `yaml/util` subpath + `better-result` Rollup .d.mts)
  const yamlOut = await callPiNav({
    root: REPO_ROOT,
    operation: "pi_nav_resolve_declaration",
    args: { package: "yaml", symbols: ["parse", "stringify", "ParseOptions"] },
    timeoutMs: 5_000,
  });
  const yamlData = yamlOut.structured.data;
  assert.equal(yamlData.ok, true, `yaml .d.ts resolution should succeed: ${JSON.stringify(yamlData)}`);
  assert.equal(yamlData.resolvedSymbols.length, 3);
  assert.ok(yamlData.resolvedSymbols.some((s) => s.name === "parse" && s.hops >= 1), "parse must unwrap barrel re-export");
  assert.ok(yamlData.lineCount <= 60, `card must stay <=60 lines (got ${yamlData.lineCount})`);
  assert.match(yamlOut.text, /function parse\(/);

  // Warm second call (OutlineCache hit) must be strictly <10ms!
  const yamlWarm = await callPiNav({
    root: REPO_ROOT,
    operation: "pi_nav_resolve_declaration",
    args: { package: "yaml", symbols: ["parse", "stringify"] },
    timeoutMs: 5_000,
  });
  assert.ok(
    Number(yamlWarm.structured.data.elapsedMs) < 10,
    `warm .d.ts card must resolve in <10ms (got ${yamlWarm.structured.data.elapsedMs}ms)`,
  );

  // Rollup/tsdown bundled `.d.mts` (`better-result`): compact card (not dumping 400+ lines!)
  const brOut = await callPiNav({
    root: REPO_ROOT,
    operation: "pi_nav_resolve_declaration",
    args: { package: "better-result", symbols: ["Panic", "isPanic"] },
    timeoutMs: 5_000,
  });
  const brData = brOut.structured.data;
  assert.equal(brData.ok, true, `better-result .d.mts should resolve: ${JSON.stringify(brData)}`);
  assert.equal(brData.resolvedSymbols.length, 2);
  assert.ok(brData.lineCount <= 30, `class card must stay compact (got ${brData.lineCount} lines)`);
  assert.match(brOut.text, /Unrecoverable error|declare class Panic/);

  // Part B: End-to-end temp React fixture with multi-hop `nuqs` barrel + `@scope/pkg/subpath` wired into
  // `buildCompactSymbolConnectedFooter` (powers `read("file::Sym")`) AND `buildCausalNeighborhood` (powers `refs`)!
  const fixture = makeTempDir("v89-pkg-card-");
  t.after(() => rmSync(fixture, { recursive: true, force: true }));

  writeFiles(fixture, {
    "package.json": JSON.stringify({ name: "v89-pkg-fixture", version: "1.0.0" }),
    "node_modules/nuqs/package.json": JSON.stringify({
      name: "nuqs",
      version: "2.4.1",
      exports: {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.mjs" },
      },
    }),
    "node_modules/nuqs/dist/index.d.ts": "export * from './reexports';\n",
    "node_modules/nuqs/dist/reexports.d.ts": "export { useQueryState, type UseQueryStateOptions } from './hooks/useQueryState';\n",
    "node_modules/nuqs/dist/hooks/useQueryState.d.ts": [
      "/**",
      " * Sync React component state with a URL query parameter.",
      " * @param key Query string key",
      " */",
      "export declare function useQueryState(key: string): [string | null, (value: string | null) => Promise<URLSearchParams>];",
      "export declare function useQueryState<T>(key: string, options: UseQueryStateOptions<T>): [T, (value: T) => Promise<URLSearchParams>];",
      "/** Options for parsing and serializing query state. */",
      "export interface UseQueryStateOptions<T> {",
      "  defaultValue?: T;",
      "  shallow?: boolean;",
      "}",
    ].join("\n") + "\n",
    "node_modules/@acme/router/package.json": JSON.stringify({
      name: "@acme/router",
      version: "3.1.0",
      exports: {
        "./nav": { types: "./dist/nav.d.mts", import: "./dist/nav.mjs" },
      },
    }),
    "node_modules/@acme/router/dist/nav.d.mts": [
      "/** Navigate without triggering a full page reload. */",
      "declare function pushRoute$1(path: string, opts?: { replace?: boolean }): Promise<void>;",
      "export { pushRoute$1 as pushRoute };",
    ].join("\n") + "\n",
    "src/OptionPanel.tsx": [
      "import { useQueryState } from 'nuqs';",
      "import { pushRoute } from '@acme/router/nav';",
      "",
      "export function OptionPanel() {",
      "  const [option, setOption] = useQueryState('option');",
      "  const onSelect = async (next: string) => {",
      "    await setOption(next);",
      "    await pushRoute(`/studio?option=${next}`);",
      "  };",
      "  return { option, onSelect };",
      "}",
    ].join("\n") + "\n",
    "src/StudioPage.tsx": [
      "import { OptionPanel } from './OptionPanel';",
      "export function StudioPage() {",
      "  return OptionPanel();",
      "}",
    ].join("\n") + "\n",
  });

  const panelPath = join(fixture, "src/OptionPanel.tsx");
  const panelSource = [
    "import { useQueryState } from 'nuqs';",
    "import { pushRoute } from '@acme/router/nav';",
    "",
    "export function OptionPanel() {",
    "  const [option, setOption] = useQueryState('option');",
    "  const onSelect = async (next: string) => {",
    "    await setOption(next);",
    "    await pushRoute(`/studio?option=${next}`);",
    "  };",
    "  return { option, onSelect };",
    "}",
  ].join("\n") + "\n";

  // Direct helper check
  const cards = await resolveExternalPackageApiCards({
    canonicalRoot: fixture,
    canonicalPath: panelPath,
    sourceText: panelSource,
    ext: ".tsx",
    usedIdents: new Set(["useQueryState", "pushRoute"]),
  });
  assert.equal(cards.length, 2, `expected 2 external pkg cards: ${JSON.stringify(cards)}`);
  const nuqsCard = cards.find((c) => c.package === "nuqs");
  const acmeCard = cards.find((c) => c.package === "@acme/router/nav");
  assert.ok(nuqsCard && nuqsCard.elapsedMs < 10, `nuqs card must be <10ms: ${JSON.stringify(nuqsCard)}`);
  assert.equal(nuqsCard.resolvedSymbols[0].hops, 2);
  assert.ok(acmeCard && acmeCard.resolvedSymbols[0].name === "pushRoute");

  // `read("src/OptionPanel.tsx::OptionPanel")` [Connected] footer surfaces external library signatures!
  const footer = await buildCompactSymbolConnectedFooter({
    cwd: fixture,
    canonicalPath: panelPath,
    projectRoot: fixture,
    symbolHint: "OptionPanel",
    primaryText: [
      "4:export function OptionPanel() {",
      "5:  const [option, setOption] = useQueryState('option');",
      "6:  const onSelect = async (next: string) => {",
      "7:    await setOption(next);",
      "8:    await pushRoute(`/studio?option=${next}`);",
      "9:  };",
      "10:  return { option, onSelect };",
      "11:}",
    ].join("\n"),
    maxTokens: 240,
    timeoutMs: 1_000,
  });
  assert.ok(footer, "connected footer must be produced");
  assert.match(footer, /pkg: nuqs::useQueryState/, `footer must surface nuqs::useQueryState:\n${footer}`);

  // `refs("src/OptionPanel.tsx::OptionPanel")` neighborhood surfaces External API block + structured externalApis!
  const nb = await buildCausalNeighborhood({
    cwd: fixture,
    target: "src/OptionPanel.tsx::OptionPanel",
  });
  assert.equal(nb.ok, true);
  assert.ok(Array.isArray(nb.externalApis) && nb.externalApis.length === 2, "neighborhood must include externalApis");
  assert.match(nb.text, /--- External API \(nuqs@2\.4\.1\) ---/, `neighborhood must render nuqs API card:\n${nb.text}`);
  assert.match(nb.text, /Sync React component state with a URL query parameter/);
  assert.match(nb.text, /--- External API \(@acme\/router\/nav@3\.1\.0\) ---/);
});

test("v89 live read-only smoke on external polyglot monorepo (if DEMO_MONOREPO_ROOT is configured)", async (t) => {
  const demoMonorepo = process.env.DEMO_MONOREPO_ROOT;
  if (!demoMonorepo || !existsSync(join(demoMonorepo, "pyproject.toml"))) {
    t.skip("DEMO_MONOREPO_ROOT checkout not configured on this host");
    return;
  }
  const stateHome = makeTempDir("v89-mono-state-");
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  process.env.PI_NAV_STATE_HOME = stateHome;
  t.after(() => {
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    rmSync(stateHome, { recursive: true, force: true });
  });

  // Sync a targeted slice of the demo monorepo (read-only on repo; DB stored in isolated temp stateHome)
  const frontendRoot = join(demoMonorepo, "frontend");
  if (!existsSync(join(frontendRoot, "package.json"))) {
    t.skip("DEMO_MONOREPO_ROOT frontend/ not present on this host");
    return;
  }
  const sync = await graphSyncWithPiNav({
    root: frontendRoot,
    force: true,
    timeoutMs: 25_000,
  });
  assert.equal(sync.ok, true, `demo monorepo targeted sync failed: ${JSON.stringify(sync)}`);
  assert.ok(sync.totalFiles > 50, `expected real demo monorepo frontend files indexed (got ${sync.totalFiles})`);

  // Inventory query across all `@contract` namespaces on real production code in <10ms
  const inv = await callPiNav({
    root: frontendRoot,
    operation: "pi_nav_graph_query",
    args: { op: "contracts", target: "*", limit: 25 },
    timeoutMs: 2_000,
  });
  const invData = inv.structured.data;
  assert.equal(invData.ready, true);
  assert.equal(invData.contractsIndexed, true);
  assert.ok(Array.isArray(invData.contracts) && invData.contracts.length > 0, "expected live demo monorepo contracts");
  assert.ok(Number(invData.elapsedMs) < 10, `demo monorepo contract inventory must be <10ms, got ${invData.elapsedMs}ms`);

  // Query one live discovered contract through `buildStateMap` (`native-contract-graph` fast path!)
  const firstContract = invData.contracts[0].contract;
  const liveMap = await buildStateMap(firstContract, { cwd: frontendRoot });
  assert.equal(liveMap.ok, true);
  assert.equal(liveMap.source, "native-contract-graph");
  assert.ok(liveMap.writers.length + liveMap.readers.length > 0);
});
