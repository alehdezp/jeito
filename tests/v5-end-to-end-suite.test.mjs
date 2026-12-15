import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function loadPiSdk() {
  const tryEntry = async (entryPath) => {
    if (!entryPath || !existsSync(entryPath)) return null;
    try {
      const mod = await import(pathToFileURL(entryPath).href);
      return typeof mod?.createCodemodeExtension === "function" ? mod : null;
    } catch {
      return null;
    }
  };
  if (process.env.PI_PACKAGE_ROOT) {
    const fromEnv = await tryEntry(join(process.env.PI_PACKAGE_ROOT, "dist", "index.js"));
    if (fromEnv) return fromEnv;
  }
  try {
    const resolvedUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
    const mod = await import(resolvedUrl);
    if (typeof mod?.createCodemodeExtension === "function") return mod;
  } catch {}
  const nodeGlobalEntry = resolve(
    dirname(process.execPath),
    "..",
    "lib",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "index.js",
  );
  const fromNodeGlobal = await tryEntry(nodeGlobalEntry);
  if (fromNodeGlobal) return fromNodeGlobal;
  return await import("@earendil-works/pi-coding-agent");
}

const piSdk = await loadPiSdk();
const { default: tooltap } = await import("../extensions/tooltap/extensions/index.ts");
const { default: shellExtension } = await import("../extensions/shell/index.ts");
const { default: codeweavePiExtension } = await import("../extensions/codeweave-pi/index.ts");
const {
  LEAN_CTX_VERSION,
  leanCtxPaths,
  leanCtxTarget,
  setLeanCtxRuntimeRootForTests,
} = await import("../extensions/shell/lean-ctx-runtime.mjs");

// Provision an isolated fake LeanCTX runtime so shellExtension loads cleanly in fresh worktrees.
const FAKE_SHELL_ROOT = mkdtempSync(join(tmpdir(), "jeito-v5-e2e-leanctx-"));
{
  const paths = leanCtxPaths(FAKE_SHELL_ROOT);
  mkdirSync(paths.root, { recursive: true });
  const fakeBin = "#!/bin/sh\nexit 0\n";
  writeFileSync(paths.binary, fakeBin);
  chmodSync(paths.binary, 0o755);
  const sha = createHash("sha256").update(fakeBin).digest("hex");
  writeFileSync(paths.ready, JSON.stringify({
    version: LEAN_CTX_VERSION,
    target: leanCtxTarget(),
    binarySha256: sha,
  }));
  setLeanCtxRuntimeRootForTests(FAKE_SHELL_ROOT);
}
after(() => {
  setLeanCtxRuntimeRootForTests(undefined);
  rmSync(FAKE_SHELL_ROOT, { recursive: true, force: true });
});
const { default: websiftExtension } = await import("../extensions/websift/index.ts");
const {
  captureNativeCodemode,
  createCodemodeAdapter,
  getCodemodeBridge,
} = await import("../extensions/shell/codemode-adapter.ts");
const { snapshots } = await import("../extensions/codeweave-pi/src/core/snapshot-store.ts");
const {
  FROZEN_MAP_MAX_TOKENS,
  FrozenProjectMapManager,
  buildProjectMap,
  resolveProjectLibDir,
} = await import("../extensions/codeweave-pi/src/core/frozen-project-map.ts");
const {
  hydrateBashStackTrace,
  resolveProjectProfile,
} = await import("../extensions/codeweave-pi/src/core/project-profile.ts");

function git(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function createFullSuiteHarness(cwd, sessionId) {
  const registry = new Map();
  const handlers = new Map();
  const commands = new Map();
  const entries = [];
  let active = [];
  let callSeq = 0;

  const pi = {
    getSettings: () => ({ codemode: { mode: "on" } }),
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => handlers.set(event, (handlers.get(event) ?? []).filter(h => h !== handler));
    },
    registerTool(def) { registry.set(def.name, def); },
    registerCommand(name, cmd) { commands.set(name, cmd); },
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getAllTools: () => [...registry.values()],
    getActiveTools: () => [...active],
    getPendingNamespaces: () => [],
    setActiveTools(names) { active = [...new Set(names)]; },
    appendEntry(type, data) { entries.push({ type: "custom", customType: type, data }); },
    sendMessage() {},
    events: { on: () => () => {} },
    _registry: registry,
    _handlers: handlers,
    _commands: commands,
    _entries: entries,
  };

  // Load all 4 extensions together: tooltap + shell + codeweave-pi + websift!
  tooltap(pi, { cwd, projectTrusted: false, userConfigOverride: { notifyOnSessionStart: false, diagnostics: false } });
  shellExtension(pi);
  codeweavePiExtension(pi);
  websiftExtension(pi);

  const cells = new Map();
  const session = {
    executeCodemode: (_params, _signal, executor) => executor(new AbortController().signal, () => {}),
    getCodemodeCell: id => cells.get(id),
    saveCodemodeCell: code => {
      const id = `cm-${cells.size + 1}`;
      cells.set(id, code);
      return id;
    },
  };
  const native = captureNativeCodemode(pi, piSdk.createCodemodeExtension());
  const codemodeAdapter = createCodemodeAdapter(native, session, { sessionKey: sessionId });

  const emitEvent = async (eventName, eventObj, ctx) => {
    let last;
    for (const h of handlers.get(eventName) ?? []) {
      const res = await h(eventObj, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  };

  const makeCtx = (overrides = {}) => {
    const signal = new AbortController().signal;
    const callableNames = ["__jeito_rt", "read", "edit", "write", "grep", "find", "ls", "docs_search", "diff", "bash", "jobs", "web_search", "web_fetch"];
    const callableTools = callableNames.map(n => registry.get(n)).filter(Boolean);
    const ctx = {
      cwd,
      hasUI: false,
      toolCallId: `cm_root_${++callSeq}`,
      retainToolCalls: () => ({
        signal,
        collectUnreported: baseUsage => ({ usage: baseUsage }),
        release: async () => {},
      }),
      tools: callableTools,
      getCallableTools: () => callableTools,
      sessionManager: {
        getSessionId: () => sessionId,
        getCwd: () => cwd,
        getBranch: () => [...entries],
        appendCustomEntry: (type, data) => pi.appendEntry(type, data),
      },
      modelRegistry: {
        getModelsOfType: () => [],
        getAvailableOfType: async () => [],
        getModelOfType: () => undefined,
        find: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: false, error: "no-auth" }),
        getProvider: () => undefined,
      },
      async executeTool(name, args, opts = {}) {
        const target = registry.get(name);
        const nestedId = `nested_${++callSeq}`;
        const parentToolCallId = ctx.toolCallId;
        if (!target) {
          return {
            toolCall: { type: "toolCall", id: nestedId, name, arguments: args },
            result: { content: [{ type: "text", text: `Unknown tool ${name}` }], details: {} },
            isError: true,
          };
        }
        // Fire tool_call and tool_result hooks with parentToolCallId just like real Pi!
        await emitEvent("tool_call", { toolName: name, toolCallId: nestedId, parentToolCallId, input: args }, ctx);
        const result = await target.execute(nestedId, args, opts.signal, opts.onUpdate, ctx);
        const merged = await emitEvent("tool_result", {
          toolName: name,
          toolCallId: nestedId,
          parentToolCallId,
          input: args,
          content: result?.content,
          details: result?.details,
          structuredContent: result?.structuredContent,
          isError: Boolean(result?.isError),
        }, ctx);
        const finalResult = merged ? { ...result, ...merged } : result;
        return {
          toolCall: { type: "toolCall", id: nestedId, name, arguments: args },
          result: finalResult,
          isError: Boolean(finalResult?.isError),
        };
      },
      ...overrides,
    };
    return ctx;
  };

  async function runCodemode(code, ctxOverrides = {}) {
    const ctx = makeCtx(ctxOverrides);
    const rootId = ctx.toolCallId;
    await emitEvent("tool_call", { toolName: "codemode", toolCallId: rootId, input: { code } }, ctx);
    const res = await codemodeAdapter.execute(rootId, { code }, new AbortController().signal, undefined, ctx);
    const hookRes = await emitEvent("tool_result", {
      toolName: "codemode",
      toolCallId: rootId,
      input: { code },
      content: res?.content,
      details: res?.details,
      structuredContent: res?.structuredContent,
      isError: Boolean(res?.isError),
    }, ctx);
    const finalRes = hookRes ? { ...res, ...hookRes } : res;
    // Record toolResult on session branch so replayBranch can recover cold edit authority!
    entries.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "codemode",
        toolCallId: rootId,
        isError: Boolean(finalRes?.isError),
        details: finalRes?.details,
      },
    });
    return { result: finalRes, ctx };
  }

  return { pi, registry, handlers, entries, emitEvent, makeCtx, runCodemode };
}

// ---------------------------------------------------------------------------
// 1. Full-Suite QuickJS: code.slice -> immediate REPLACE N..M: tools.edit
//    on an imported workspace package file + cold replayBranch recovery
// ---------------------------------------------------------------------------
test("E2E QuickJS: code.slice -> immediate REPLACE N..M: tools.edit on workspace package import + cold replayBranch", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const root = mkdtempSync(join(tmpdir(), "jeito-v5-e2e-slice-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "packages", "shared-types", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "app", "src"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });
  mkdirSync(join(root, "node_modules", "@fixture"), { recursive: true });
  symlinkSync(join(root, "packages", "shared-types"), join(root, "node_modules", "@fixture", "shared-types"), "dir");

  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "fixture-monorepo",
    private: true,
    workspaces: ["packages/*"],
  }, null, 2));
  writeFileSync(join(root, "packages", "shared-types", "package.json"), JSON.stringify({
    name: "@fixture/shared-types",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./src/index.ts" },
  }, null, 2));
  writeFileSync(join(root, "packages", "shared-types", "src", "index.ts"), [
    "export interface AuthSession {",
    "  userId: string;",
    "  role: 'admin' | 'member';",
    "}",
    "export const SESSION_TTL_SEC = 3600;",
    "",
  ].join("\n"));
  writeFileSync(join(root, "packages", "app", "src", "helper.ts"), [
    "export function formatUser(id: string): string {",
    "  return `user:${id}`;",
    "}",
    "",
  ].join("\n"));
  writeFileSync(join(root, "packages", "app", "src", "entry.ts"), [
    'import { type AuthSession, SESSION_TTL_SEC } from "@fixture/shared-types";',
    'import { formatUser } from "./helper.ts";',
    "",
    "export function describeSession(s: AuthSession): string {",
    "  return `${formatUser(s.userId)}:${SESSION_TTL_SEC}`;",
    "}",
    "",
  ].join("\n"));
  git(root, ["init", "-q"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "init"]);
  const suite = createFullSuiteHarness(root, "e2e-slice-session");
  await suite.emitEvent("session_start", { readOnly: true }, suite.makeCtx());
  assert.ok(suite.registry.has("read") && suite.registry.has("edit"), "codeweave-pi tools registered");
  assert.ok(suite.registry.has("bash") && suite.registry.has("__jeito_rt"), "shell tools registered");
  assert.ok(suite.registry.has("web_search") && suite.registry.has("web_fetch"), "websift tools registered");
  assert.ok(suite.registry.has("tools"), "tooltap control registered");

  // 1a. Inside QuickJS: call code.slice on entry.ts and IMMEDIATELY edit the imported @fixture/shared-types file!
  const { result: cmRes } = await suite.runCodemode(`
    const slice = await code.slice("packages/app/src/entry.ts", { callers: true });
    const sharedImp = slice.imports.find(i => i.path.includes("shared-types"));
    const helperImp = slice.imports.find(i => i.path.includes("helper.ts"));
    if (!sharedImp?.hash) throw new Error("Missing workspace package import in code.slice: " + JSON.stringify(slice.imports));
    const editRes = await tools.edit({
      input: "[" + sharedImp.path + "#" + sharedImp.hash + "]\\nREPLACE 5:\\n+export const SESSION_TTL_SEC = 7200;",
    });
    return {
      ok: slice.ok,
      sharedPath: sharedImp.path,
      sharedHash: sharedImp.hash,
      helperPath: helperImp?.path,
      helperHash: helperImp?.hash,
      editStatus: editRes?.status,
    };
  `);

  const cmText = cmRes.content?.map(c => c.text).join("\n") ?? "";
  assert.equal(Boolean(cmRes.isError), false, `QuickJS code.slice + edit failed: ${cmText}`);
  assert.match(cmText, /SESSION_TTL_SEC|landed|shared-types/);
  const updatedShared = readFileSync(join(root, "packages", "shared-types", "src", "index.ts"), "utf8");
  assert.match(updatedShared, /export const SESSION_TTL_SEC = 7200;/, "Immediate edit on imported workspace package file must land on disk");

  // 1b. Cold replayBranch recovery: forget in-memory SnapshotStore authority, then edit helper.ts using hash from code.slice!
  assert.ok(Array.isArray(cmRes.details?.codeweaveAuthority), "codemode tool_result must carry codeweaveAuthority");
  assert.ok(
    cmRes.details.codeweaveAuthority.some(rec => rec.toolName === "__jeito_rt" && Array.isArray(rec.details?.seen) && rec.details.seen.length >= 2),
    "codeweaveAuthority must preserve __jeito_rt details.seen for all delivered connected files",
  );
  const helperSeen = cmRes.details.codeweaveAuthority
    .filter(r => r.toolName === "__jeito_rt")
    .flatMap(r => r.details.seen)
    .find(s => String(s.path).includes("helper.ts"));
  assert.ok(helperSeen?.tag, "helper.ts must be in __jeito_rt details.seen");

  snapshots.forgetAuthority();
  const editTool = suite.registry.get("edit");
  const nextTurnEdit = await editTool.execute(
    "cold_edit_1",
    { input: `[${helperSeen.path}#${helperSeen.tag}]\nREPLACE 2:\n+  return \`u:\${id}\`;` },
    undefined,
    undefined,
    suite.makeCtx(),
  );
  assert.equal(Boolean(nextTurnEdit.isError), false, `Cold replayBranch edit failed: ${nextTurnEdit.content?.[0]?.text}`);
  assert.match(readFileSync(join(root, "packages", "app", "src", "helper.ts"), "utf8"), /return `u:\$\{id\}`;/);
});

// ---------------------------------------------------------------------------
// 2. Full-Suite QuickJS: docs.matrix + verify.claims + verify.goldfish
// ---------------------------------------------------------------------------
test("E2E QuickJS: docs.matrix (string & questions[]) and verify.claims end-to-end (verify.goldfish retired)", async (t) => {
  if (typeof piSdk?.createCodemodeExtension !== "function") return t.skip("Requires Pi >= 1.5 createCodemodeExtension");
  const root = mkdtempSync(join(tmpdir(), "jeito-v5-e2e-epistemic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "epistemic-fixture",
    version: "2.4.0",
    dependencies: { yaml: "^2.9.0" },
  }, null, 2));
  writeFileSync(join(root, "src", "auth.ts"), "export function verifyToken(raw: string): boolean { return raw.length > 0; }\n");
  writeFileSync(join(root, "docs", "policy.md"), [
    "# Auth Policy",
    "",
    "## Token Limits",
    "",
    "Tokens are valid for 60 minutes.",
    "",
  ].join("\n"));
  git(root, ["init", "-q"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "init"]);

  // Dirty working-tree doc edit (uncommitted) + dirty source change for goldfish!
  writeFileSync(join(root, "docs", "draft.md"), [
    "# Draft Policy",
    "",
    "## Token Limits",
    "",
    "Tokens are valid for 15 minutes and must never exceed 15 minutes.",
    "",
  ].join("\n"));
  writeFileSync(join(root, "src", "auth.ts"), "export function verifyToken(raw: string): boolean { return raw.trim().length > 0; }\n");

  const suite = createFullSuiteHarness(root, "e2e-epistemic-session");

  const { result: cmRes } = await suite.runCodemode(`
    const [matrixArr, claimsRes, gfRemoved] = await Promise.all([
      docs.matrix(["Token Limits", "Auth Policy"], { scope: "docs", detectContradictions: false }),
      verify.claims([
        "\`src/auth.ts::verifyToken\` [Token Limits](docs/policy.md#token-limits)",
        "\`src/does-not-exist.ts\`",
      ]),
      verify.goldfish(),
    ]);
    return {
      matrixOk: matrixArr.ok,
      questionCount: matrixArr.questions?.length,
      dirtyCount: matrixArr.dirtyOverlayPaths?.length,
      claimsOk: claimsRes.ok,
      claimsStatuses: claimsRes.results?.map(r => r.status),
      goldfishOk: gfRemoved?.ok,
    };
  `);

  const outText = cmRes.content?.map(c => c.text).join("\n") ?? "";
  assert.equal(Boolean(cmRes.isError), false, `QuickJS epistemic suite failed: ${outText}`);
  const jsonMatch = outText.match(/\{[\s\S]*\}/);
  assert.ok(jsonMatch, `Expected JSON output from codemode:\n${outText}`);
  const parsed = JSON.parse(jsonMatch[0]);
  assert.equal(parsed.matrixOk, true);
  assert.equal(parsed.questionCount, 2, "docs.matrix(string[]) must preserve both questions");
  assert.ok(parsed.dirtyCount >= 1, "docs.matrix must include dirty docs/draft.md overlay");
  assert.equal(parsed.claimsOk, true);
  assert.deepEqual(parsed.claimsStatuses, ["verified", "contradicted"]);
  assert.equal(parsed.goldfishOk, false, "verify.goldfish op must stay unregistered");
});

// ---------------------------------------------------------------------------
// 3. Cache-Frozen Turn-1 Project Map (byte-identical across turns + HEAD notice)
//    + Project Profiles & Docker /app/src/foo.ts:12 pathRewrites hydration
// ---------------------------------------------------------------------------
test("Cache-Frozen Turn-1 Project Map is byte-identical across Turn 1 & Turn 2 + container /app/ pathRewrites hydration", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "jeito-v5-frozen-map-"));
  const fakeHome = mkdtempSync(join(tmpdir(), "jeito-v5-home-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });

  // 3a. Skip dangerous roots (~, /, /tmp) and empty non-project dirs
  const emptyDir = mkdtempSync(join(tmpdir(), "jeito-v5-empty-"));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  assert.equal(buildProjectMap(homedir()), undefined, "Must skip ~");
  assert.equal(buildProjectMap("/"), undefined, "Must skip /");
  assert.equal(buildProjectMap(tmpdir()), undefined, "Must skip /tmp");
  assert.equal(buildProjectMap(emptyDir), undefined, "Must skip empty non-project dir");

  // 3b. Build a realistic repo with workspaces, hub imports, governing docs, project lib lens, and user YAML profile
  mkdirSync(join(root, "packages", "core"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });
  mkdirSync(join(root, ".pi", "goals", "v5-launch"), { recursive: true });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "acme-transit", workspaces: ["packages/*"] }, null, 2));
  writeFileSync(join(root, "packages", "core", "package.json"), JSON.stringify({ name: "@acme/core" }));
  writeFileSync(join(root, "AGENTS.md"), "# Agents\n");
  writeFileSync(join(root, "README.md"), "# Acme Transit\n");
  writeFileSync(join(root, "docs", "decisions", "001-cache.md"), "# Cache ADR\n");
  writeFileSync(join(root, ".pi", "goals", "v5-launch", "goal.md"), "# Goal\n");
  writeFileSync(join(root, "src", "hub.ts"), "export const HUB = 1;\n");
  writeFileSync(join(root, "src", "a.ts"), 'import { HUB } from "./hub.ts";\nexport const a = HUB + 1;\n');
  writeFileSync(join(root, "src", "b.ts"), 'import { HUB } from "./hub.ts";\nexport const b = HUB + 2;\n');
  writeFileSync(join(root, "src", "foo.ts"), [
    "export function computeFare(km: number): number {",
    "  if (km < 0) throw new Error('negative km');",
    "  const rate = 2.5;",
    "  return km * rate;",
    "}",
    "",
  ].join("\n"));

  git(root, ["init", "-q"]);
  git(root, ["remote", "add", "origin", "git@github.com:acme-org/acme-transit.git"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "initial commit"]);

  // Saved scope: "project" lib.* lens for this repo
  const libDir = resolveProjectLibDir(realpathSync(root), fakeHome);
  mkdirSync(libDir, { recursive: true });
  writeFileSync(join(libDir, "scanRoutes.json"), JSON.stringify({
    name: "scanRoutes",
    source: "async () => []",
    doc: "Scan HTTP route handlers",
    scope: "project",
    savedAt: "2026-11-26T00:00:00Z",
  }));

  // User YAML project profile matched by git remote slug
  const profilesDir = join(fakeHome, ".config", "jeito", "projects");
  mkdirSync(profilesDir, { recursive: true });
  writeFileSync(join(profilesDir, "acme-transit.yaml"), [
    "name: acme-transit",
    "match:",
    "  remote: acme-org/acme-transit",
    "pathRewrites:",
    "  - from: /app/",
    "    to: <worktree>/",
    "guardrails:",
    "  - Never merge to develop without owner approval.",
    "",
  ].join("\n"));

  const manager = new FrozenProjectMapManager();
  const turn1 = manager.getOrFreeze("sess-frozen-1", root, { homeDir: fakeHome, configDir: profilesDir });
  assert.ok(turn1.frozenText, "Turn 1 must build Project Map");
  assert.ok(turn1.snapshot.tokenCount <= FROZEN_MAP_MAX_TOKENS, `Map tokens ${turn1.snapshot.tokenCount} must be <= ${FROZEN_MAP_MAX_TOKENS}`);
  assert.ok(turn1.snapshot.computedMs < 80, `Map computation ${turn1.snapshot.computedMs}ms must be < 80ms`);
  assert.match(turn1.frozenText, /packages\/core/);
  assert.match(turn1.frozenText, /src\/hub\.ts \(2\)/);
  assert.match(turn1.frozenText, /AGENTS\.md/);
  assert.match(turn1.frozenText, /docs\/decisions\/001-cache\.md/);
  assert.match(turn1.frozenText, /\.pi\/goals\/v5-launch\/goal\.md/);
  assert.match(turn1.frozenText, /scanRoutes/);
  assert.match(turn1.frozenText, /Never merge to develop/);
  assert.equal(turn1.headNotice, undefined);

  // Mutate working tree (new doc + new file) without changing HEAD -> Turn 2 MUST be 100% byte-identical!
  writeFileSync(join(root, "src", "c.ts"), 'import { HUB } from "./hub.ts";\nexport const c = HUB + 3;\n');
  const turn2 = manager.getOrFreeze("sess-frozen-1", root, { homeDir: fakeHome, configDir: profilesDir });
  assert.equal(turn2.frozenText, turn1.frozenText, "Turn 2 frozen Project Map must be 100% byte-identical (0% KV-cache invalidation)");
  assert.equal(turn2.headNotice, undefined);

  // Move git HEAD mid-session -> frozenText STILL byte-identical, emits 1-line tail notice only!
  git(root, ["add", "src/c.ts"]);
  git(root, ["commit", "-q", "-m", "second commit"]);
  const turn3 = manager.getOrFreeze("sess-frozen-1", root, { homeDir: fakeHome, configDir: profilesDir });
  assert.equal(turn3.frozenText, turn1.frozenText, "Even after git HEAD moves, Turn-1 frozen Project Map must stay 100% byte-identical");
  assert.ok(turn3.headNotice && !turn3.headNotice.includes("\n"), `Expected 1-line git HEAD tail notice, got: ${turn3.headNotice}`);
  assert.match(turn3.headNotice, /git HEAD moved/);

  // 3c. Container /app/src/foo.ts:4 pathRewrites hydration via failing bash tool_result -> immediate edit + cold replayBranch!
  const profile = resolveProjectProfile(root, { homeDir: fakeHome, configDir: profilesDir });
  assert.equal(profile.name, "acme-transit");
  const hydrated = hydrateBashStackTrace(
    "FAIL tests/fare.test.ts\nError: expected 10\n    at computeFare (/app/src/foo.ts:4:10)\n",
    root,
    root,
    profile,
  );
  assert.equal(hydrated.annotations.length, 1);
  assert.match(hydrated.annotations[0], /\[src\/foo\.ts#[A-F0-9]{8}\]/);
  assert.match(hydrated.annotations[0], /\(from \/app\/src\/foo\.ts:4\)/);
  assert.equal(hydrated.seen.length, 1);

  // Also test full codeweave-pi tool_result hook on a failing bash call + cold replayBranch edit!
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  const suite = createFullSuiteHarness(root, "e2e-bash-hydrate");
  const bashCtx = suite.makeCtx();
  let hookOut;
  try {
    hookOut = await suite.emitEvent("tool_result", {
      toolName: "bash",
      toolCallId: "bash_fail_1",
      input: { command: "docker compose exec app npm test" },
      content: [{ type: "text", text: "Error: boom\n    at computeFare (/app/src/foo.ts:4:10)" }],
      details: { exitCode: 1 },
      isError: true,
    }, bashCtx);
  } finally {
    process.env.HOME = prevHome;
  }
  assert.ok(hookOut?.content?.some(c => typeof c?.text === "string" && c.text.includes("Stack trace hydrated (edit-ready):")), "Failing bash must append hydrated stack trace");
  assert.ok(hookOut?.details?.seen, "Failing bash must attach details.seen");
  const bashSeen = Array.isArray(hookOut.details.seen) ? hookOut.details.seen[0] : hookOut.details.seen;

  // Record failing bash result onto branch, clear in-memory snapshots, and verify cold replayBranch grants edit authority!
  suite.entries.push({
    type: "message",
    message: {
      role: "toolResult",
      toolName: "bash",
      toolCallId: "bash_fail_1",
      isError: true,
      details: hookOut.details,
    },
  });
  snapshots.forgetAuthority();
  const editRes = await suite.registry.get("edit").execute(
    "fix_from_stack",
    { input: `[${bashSeen.path}#${bashSeen.tag}]\nREPLACE 3:\n+  const rate = 3.0;` },
    undefined,
    undefined,
    suite.makeCtx(),
  );
  assert.equal(Boolean(editRes.isError), false, `Edit from hydrated failing bash stack trace failed: ${editRes.content?.[0]?.text}`);
  assert.match(readFileSync(join(root, "src", "foo.ts"), "utf8"), /const rate = 3\.0;/);

  // Also verify live codeweave-pi before_agent_start hook freezes Turn-1 Project Map identically across Turn 1 & Turn 2!
  const turn1Hook = await suite.emitEvent("before_agent_start", {
    systemPrompt: "BASE_SYSTEM_PROMPT",
    prompt: "inspect computeFare",
    systemPromptOptions: { selectedTools: ["read", "edit", "grep"] },
  }, bashCtx);
  const turn2Hook = await suite.emitEvent("before_agent_start", {
    systemPrompt: "BASE_SYSTEM_PROMPT",
    prompt: "now check tests",
    systemPromptOptions: { selectedTools: ["read", "edit", "grep"] },
  }, bashCtx);
  assert.ok(turn1Hook?.systemPrompt?.includes("## Project Map (frozen Turn-1:"), "before_agent_start must append frozen Turn-1 Project Map");
  assert.equal(turn2Hook?.systemPrompt, turn1Hook?.systemPrompt, "before_agent_start systemPrompt must be 100% byte-identical across turns");

  // BLOCKER 1: .cache/web/, dist/, .pi/navigation/ in failing bash output receive NO #HASH and NO details.seen!
  mkdirSync(join(root, ".cache", "web"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  mkdirSync(join(root, ".pi", "navigation"), { recursive: true });
  writeFileSync(join(root, ".cache", "web", "cached.ts"), "export const cached = 1;\n");
  writeFileSync(join(root, "dist", "bundle.js"), "export const bundled = 1;\n");
  writeFileSync(join(root, ".pi", "navigation", "state.ts"), "export const nav = 1;\n");

  const cacheHydrate = hydrateBashStackTrace(
    [
      "Error: cache error",
      "    at run (.cache/web/cached.ts:1:1)",
      "    at bundle (/app/dist/bundle.js:1:1)",
      "    at state (.pi/navigation/state.ts:1:1)",
    ].join("\n"),
    root,
    root,
    profile,
  );
  assert.deepEqual(cacheHydrate.annotations, [], "Excluded .cache/web/, dist/, .pi/navigation/ paths must never mint #HASH annotations");
  assert.deepEqual(cacheHydrate.seen, [], "Excluded .cache/web/, dist/, .pi/navigation/ paths must never emit details.seen");

  const cacheHookOut = await suite.emitEvent("tool_result", {
    toolName: "bash",
    toolCallId: "bash_fail_cache_1",
    input: { command: "node test.mjs" },
    content: [{ type: "text", text: "Error: boom\n    at cached (.cache/web/cached.ts:1:1)" }],
    details: { exitCode: 1 },
    isError: true,
  }, bashCtx);
  assert.equal(cacheHookOut?.details?.seen, undefined, "Failing bash referencing .cache/web/cached.ts:1:1 must not attach details.seen");
  assert.equal(
    Boolean(cacheHookOut?.content?.some(c => typeof c?.text === "string" && /#[A-F0-9]{8}/.test(c.text))),
    false,
    "Failing bash referencing .cache/web/cached.ts:1:1 must not mint any #HASH",
  );

  // BLOCKER 3: systemPrompt stays 100% byte-identical across turns even when a broad prompt triggers readiness/setup notice!
  const turn3BroadHook = await suite.emitEvent("before_agent_start", {
    systemPrompt: "BASE_SYSTEM_PROMPT",
    prompt: "what is this repo about? read-only, no setup",
    systemPromptOptions: { selectedTools: ["read", "edit", "grep"] },
  }, bashCtx);
  assert.equal(
    turn3BroadHook?.systemPrompt,
    turn1Hook?.systemPrompt,
    "before_agent_start systemPrompt must remain 100% byte-identical even when readiness/setup notices fire mid-session",
  );
  assert.ok(
    turn3BroadHook?.message?.content?.includes("Navigation setup notice:"),
    "Dynamic mid-session readiness/setup notice must route to tail message instead of mutating systemPrompt",
  );

  // IMPORTANT 4: oversized (>64KB) lens JSON files are skipped cleanly by buildProjectMap
  writeFileSync(join(libDir, "oversizedLens.json"), JSON.stringify({
    name: "oversizedLens",
    source: `async () => "${"x".repeat(70 * 1024)}"`,
    doc: "Too big",
  }));
  const boundedMap = buildProjectMap(root, { homeDir: fakeHome, configDir: profilesDir });
  assert.ok(boundedMap, "buildProjectMap must still succeed when an oversized lens file is present");
  assert.equal(boundedMap.projectLenses.some(l => l.name === "oversizedLens"), false, "Lens JSON > 64KB must be skipped");
});

// ---------------------------------------------------------------------------
// 4. scripts/activate-live.mjs: --dry-run, --apply, and --rollback round-trip
//    (STRICTLY against mkdtempSync temp dirs — NEVER touches ~/.pi/agent!)
// ---------------------------------------------------------------------------
test("scripts/activate-live.mjs --dry-run, --apply, and --rollback round-trip byte restoration on isolated temp agent-dir", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-v5-activate-test-"));
  try {
    const fakeAgentDir = join(tempRoot, "agent");
    const fakeReleaseRoot = join(tempRoot, "releases");
    mkdirSync(fakeAgentDir, { recursive: true });

    const origSettings = `${JSON.stringify({
      defaultProvider: "custom-gateway",
      packages: [
        "/Users/example/unrelated-plugin",
        "/Users/example/.pi/agent/extensions/apadron-pi",
      ],
    }, null, 2)}\n`;
    const origAppend = "# Old append system\n";
    const origToolYaml = "routing:\n  native:\n    - gemini-4^\n";
    const origAgentsMd = [
      "# Standing user preferences",
      "",
      "Preserve every word of this user section.",
      "",
      "<!-- lean-ctx-rules -->",
      "<!-- version: 13 -->",
      "OUTPUT STYLE: concise",
      "- 1-sentence explanations max, then code/action",
      "<!-- /lean-ctx-rules -->",
      "",
    ].join("\n");

    writeFileSync(join(fakeAgentDir, "settings.json"), origSettings);
    writeFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), origAppend);
    writeFileSync(join(fakeAgentDir, "tool.yaml"), origToolYaml);
    writeFileSync(join(fakeAgentDir, "AGENTS.md"), origAgentsMd);

    const scriptPath = join(REPO_ROOT, "scripts", "activate-live.mjs");

    // 4a. --dry-run must NOT mutate a single byte!
    const dryRes = spawnSync(
      process.execPath,
      [scriptPath, "--dry-run", "--agent-dir", fakeAgentDir, "--release-root", fakeReleaseRoot, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(dryRes.status, 0, `dry-run failed: ${dryRes.stderr}`);
    const dryPlan = JSON.parse(dryRes.stdout);
    assert.equal(dryPlan.mode, "dry-run");
    assert.equal(readFileSync(join(fakeAgentDir, "settings.json"), "utf8"), origSettings);
    assert.equal(readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"), origAppend);
    assert.equal(readFileSync(join(fakeAgentDir, "tool.yaml"), "utf8"), origToolYaml);
    assert.equal(readFileSync(join(fakeAgentDir, "AGENTS.md"), "utf8"), origAgentsMd);
    assert.equal(existsSync(dryPlan.releaseDir), false, "dry-run must not stage release");
    assert.equal(existsSync(dryPlan.backupDir), false, "dry-run must not create backup");

    // 4b. --apply stages release, backs up all 4 files, reconciles configs, strips lean-ctx-rules only!
    const applyRes = spawnSync(
      process.execPath,
      [scriptPath, "--apply", "--agent-dir", fakeAgentDir, "--release-root", fakeReleaseRoot, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(applyRes.status, 0, `apply failed: ${applyRes.stderr}`);
    const applied = JSON.parse(applyRes.stdout);
    assert.equal(applied.mode, "apply");
    assert.ok(existsSync(join(applied.backupDir, "manifest.json")), "backup manifest must exist");
    const stagedCwDir = join(applied.releaseDir, "extensions", "codeweave-pi");
    assert.ok(existsSync(join(applied.releaseDir, "package.json")), "staged aggregate package.json must exist");
    assert.ok(existsSync(join(stagedCwDir, "package.json")), "staged codeweave-pi package.json must exist");
    assert.ok(existsSync(join(stagedCwDir, "index.ts")), "staged codeweave-pi index.ts must exist");
    assert.ok(existsSync(join(stagedCwDir, "src", "core", "frozen-project-map.ts")), "staged src/ must include V5 modules");
    assert.equal(existsSync(join(stagedCwDir, "native", "analysis")), false, "retired native/analysis must not be staged");
    assert.equal(lstatSync(join(stagedCwDir, "native", "pi-nav")).isSymbolicLink(), false, "staged native/pi-nav must not be a fragile symlink");
    if (existsSync(join(REPO_ROOT, "extensions", "codeweave-pi", "native", "pi-nav", "bin"))) {
      assert.ok(existsSync(join(stagedCwDir, "native", "pi-nav", "bin")), "staged release must include native/pi-nav/bin");
    }

    const nextSettings = JSON.parse(readFileSync(join(fakeAgentDir, "settings.json"), "utf8"));
    assert.equal(nextSettings.defaultProvider, "custom-gateway", "unrelated settings preserved");
    assert.ok(nextSettings.packages.includes("/Users/example/unrelated-plugin"), "unrelated packages preserved");
    assert.ok(!nextSettings.packages.includes("/Users/example/.pi/agent/extensions/apadron-pi"), "stale apadron-pi entry replaced");
    assert.ok(nextSettings.packages.includes(applied.releaseDir), "staged full-suite release registered");
    const editableEntry = nextSettings.packages.find(p => p === REPO_ROOT || (typeof p === "object" && p?.source === REPO_ROOT));
    assert.equal(editableEntry, undefined, "settings.json must point at immutable staged release, not editable repoRoot");
    assert.equal(nextSettings.codemode?.mode, "on", "top-level codemode.mode must be set to on");
    assert.ok(
      Array.isArray(nextSettings.extensions) && nextSettings.extensions.includes("-builtin:codemode"),
      "top-level extensions must preserve -builtin:codemode",
    );

    // Verify Pi's REAL DefaultPackageManager admits all 10 staged extensions from applied.releaseDir with zero duplicates!
    const pmSettings = piSdk.SettingsManager.inMemory({ packages: nextSettings.packages.filter(p => p !== "/Users/example/unrelated-plugin") }, { projectTrusted: false });
    const pm = new piSdk.DefaultPackageManager({ cwd: fakeAgentDir, agentDir: fakeAgentDir, settingsManager: pmSettings });
    const resolved = await pm.resolve();
    const enabledExts = resolved.extensions.filter(e => e.enabled).map(e => e.path);
    const enabledFromStaged = enabledExts.filter(p => p.startsWith(`${applied.releaseDir}/`));
    assert.equal(enabledFromStaged.length, 10, `Pi DefaultPackageManager must admit all 10 staged extensions, got ${JSON.stringify(enabledFromStaged)}`);
    assert.ok(enabledExts.includes(join(stagedCwDir, "index.ts")), "staged codeweave-pi index.ts must be enabled");

    // Verify hoisted runtime deps (yaml, diff, js-tiktoken) are staged AND staged index.ts loads cleanly via Pi's loader!
    for (const dep of ["yaml", "diff", "js-tiktoken"]) {
      assert.ok(existsSync(join(applied.releaseDir, "node_modules", dep, "package.json")), `staged release must bundle ${dep}`);
    }
    await import(`${pathToFileURL(join(stagedCwDir, "src", "core", "navigation-config.ts")).href}?v=${Date.now()}`);
    await import(`${pathToFileURL(join(stagedCwDir, "src", "core", "harness-result.ts")).href}?v=${Date.now()}`);
    const loaded = await piSdk.discoverAndLoadExtensions([join(stagedCwDir, "index.ts")], fakeAgentDir, fakeAgentDir);
    assert.deepEqual(loaded.errors, [], `staged codeweave-pi index.ts load errors: ${JSON.stringify(loaded.errors)}`);
    assert.equal(loaded.extensions.length, 1);
    const stagedTools = [...loaded.extensions[0].tools.keys()];
    assert.ok(stagedTools.includes("read") && stagedTools.includes("edit") && stagedTools.includes("grep"), `staged codeweave-pi must register core tools, got ${JSON.stringify(stagedTools)}`);
    assert.ok(
      ["already-ready", "copied-from-parent-checkout", "staged-from-local-binary"].includes(applied.shellRuntime?.status),
      `expected ready shell LeanCTX runtime, got ${JSON.stringify(applied.shellRuntime)}`,
    );

    const nextAppend = readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8");
    assert.equal(nextAppend, origAppend, "existing user APPEND_SYSTEM.md must be preserved by default");
    const nextToolYaml = readFileSync(join(fakeAgentDir, "tool.yaml"), "utf8");
    assert.equal(nextToolYaml, readFileSync(join(REPO_ROOT, "config", "tool.yaml"), "utf8"));
    assert.match(nextToolYaml, /proxy:[\s\S]*?-\s*gemini-4\^/);

    const nextAgentsMd = readFileSync(join(fakeAgentDir, "AGENTS.md"), "utf8");
    assert.match(nextAgentsMd, /# Standing user preferences/);
    assert.match(nextAgentsMd, /Preserve every word of this user section\./);
    assert.equal(nextAgentsMd.includes("lean-ctx-rules"), false, "stale lean-ctx-rules block must be stripped");
    assert.equal(nextAgentsMd.includes("1-sentence explanations max"), false, "1-sentence explanations max rule must be stripped");

    // 4c. --rollback restores every single backed-up file 100% byte-for-byte!
    const rbRes = spawnSync(
      process.execPath,
      [scriptPath, "--rollback", applied.backupDir, "--agent-dir", fakeAgentDir, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(rbRes.status, 0, `rollback failed: ${rbRes.stderr}`);
    const rolled = JSON.parse(rbRes.stdout);
    assert.equal(rolled.mode, "rollback");
    assert.equal(readFileSync(join(fakeAgentDir, "settings.json"), "utf8"), origSettings);
    assert.equal(readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"), origAppend);
    assert.equal(readFileSync(join(fakeAgentDir, "tool.yaml"), "utf8"), origToolYaml);
    assert.equal(readFileSync(join(fakeAgentDir, "AGENTS.md"), "utf8"), origAgentsMd);

    // 4d. BLOCKER 2: rollback rejects path traversal, symlink backupFile, and corrupt backups during preflight BEFORE mutating any file!
    const applyAgain = spawnSync(
      process.execPath,
      [scriptPath, "--apply", "--agent-dir", fakeAgentDir, "--release-root", fakeReleaseRoot, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(applyAgain.status, 0, `second apply failed: ${applyAgain.stderr}`);
    const applied2 = JSON.parse(applyAgain.stdout);
    const settingsAfterApply = readFileSync(join(fakeAgentDir, "settings.json"), "utf8");
    const toolYamlAfterApply = readFileSync(join(fakeAgentDir, "tool.yaml"), "utf8");

    // Corrupt-backup preflight atomicity: corrupt tool.yaml (3rd file) -> settings.json (1st file) MUST NOT be mutated!
    const corruptBackupDir = join(tempRoot, "corrupt-backup");
    cpSync(applied2.backupDir, corruptBackupDir, { recursive: true });
    writeFileSync(join(corruptBackupDir, "tool.yaml"), "CORRUPTED_BYTES\n");
    const corruptRb = spawnSync(
      process.execPath,
      [scriptPath, "--rollback", corruptBackupDir, "--agent-dir", fakeAgentDir],
      { encoding: "utf8" },
    );
    assert.notEqual(corruptRb.status, 0, "corrupt backup rollback must fail");
    assert.match(corruptRb.stderr, /checksum mismatch/i);
    assert.equal(readFileSync(join(fakeAgentDir, "settings.json"), "utf8"), settingsAfterApply, "Preflight failure must leave settings.json untouched");
    assert.equal(readFileSync(join(fakeAgentDir, "tool.yaml"), "utf8"), toolYamlAfterApply, "Preflight failure must leave tool.yaml untouched");

    // Traversal manifest entry: name = "../escaped.json" must be rejected!
    const traversalBackupDir = join(tempRoot, "traversal-backup");
    cpSync(applied2.backupDir, traversalBackupDir, { recursive: true });
    const travManifest = JSON.parse(readFileSync(join(traversalBackupDir, "manifest.json"), "utf8"));
    travManifest.files[0].name = "../escaped.json";
    writeFileSync(join(traversalBackupDir, "manifest.json"), JSON.stringify(travManifest, null, 2));
    const travRb = spawnSync(
      process.execPath,
      [scriptPath, "--rollback", traversalBackupDir, "--agent-dir", fakeAgentDir],
      { encoding: "utf8" },
    );
    assert.notEqual(travRb.status, 0, "traversal manifest rollback must fail");
    assert.match(travRb.stderr, /allowlist/i);
    assert.equal(existsSync(join(tempRoot, "escaped.json")), false, "traversal target must never be created");

    // Symlink backupFile entry must be rejected!
    const symlinkBackupDir = join(tempRoot, "symlink-backup");
    cpSync(applied2.backupDir, symlinkBackupDir, { recursive: true });
    const outsideSecret = join(tempRoot, "outside-secret.txt");
    writeFileSync(outsideSecret, "SECRET");
    rmSync(join(symlinkBackupDir, "settings.json"));
    symlinkSync(outsideSecret, join(symlinkBackupDir, "settings.json"));
    const symRb = spawnSync(
      process.execPath,
      [scriptPath, "--rollback", symlinkBackupDir, "--agent-dir", fakeAgentDir],
      { encoding: "utf8" },
    );
    assert.notEqual(symRb.status, 0, "symlink backup file rollback must fail");
    assert.match(symRb.stderr, /symlink/i);
    assert.equal(readFileSync(join(fakeAgentDir, "settings.json"), "utf8"), settingsAfterApply, "Symlink refusal must leave settings.json untouched");

    // 4e. IMPORTANT 5: escaping symlink inside staged release sourceDir is refused!
    const fakeRepo = join(tempRoot, "fake-repo");
    mkdirSync(join(fakeRepo, "extensions", "codeweave-pi", "src"), { recursive: true });
    mkdirSync(join(fakeRepo, "config"), { recursive: true });
    writeFileSync(join(fakeRepo, "package.json"), JSON.stringify({ pi: { extensions: ["./extensions/codeweave-pi/index.ts"] } }));
    writeFileSync(join(fakeRepo, "config", "APPEND_SYSTEM.md"), "# append\n");
    writeFileSync(join(fakeRepo, "config", "tool.yaml"), "routing: {}\n");
    writeFileSync(join(fakeRepo, "extensions", "codeweave-pi", "package.json"), JSON.stringify({ name: "cw" }));
    writeFileSync(join(fakeRepo, "extensions", "codeweave-pi", "index.ts"), "export default function() {}\n");
    symlinkSync(outsideSecret, join(fakeRepo, "extensions", "codeweave-pi", "src", "escape.txt"));
    const { applyActivation } = await import("../scripts/activate-live.mjs");
    assert.throws(
      () => applyActivation({ repoRoot: fakeRepo, agentDir: fakeAgentDir, releaseRoot: join(tempRoot, "bad-releases") }),
      /escaping release source root/i,
      "Staging must reject any symlink escaping sourceDir",
    );

    // 4f. Wave 4.1 Item 4: missing shell LeanCTX runtime aborts preflight BEFORE mutating any managed file unless allowed!
    const guardedAgentDir = join(tempRoot, "guarded-agent");
    mkdirSync(guardedAgentDir, { recursive: true });
    const guardedSettings = '{"sentinel":"untouched"}\n';
    writeFileSync(join(guardedAgentDir, "settings.json"), guardedSettings);
    assert.throws(
      () => applyActivation({
        agentDir: guardedAgentDir,
        releaseRoot: join(tempRoot, "guarded-releases"),
        backupRoot: join(tempRoot, "guarded-backups"),
        ensureShellRuntime: () => ({ status: "missing", reason: "lean-ctx binary absent" }),
      }),
      /Preflight failed: shell LeanCTX runtime is missing.*--allow-missing-shell-runtime/i,
      "Missing shell runtime must fail preflight with actionable error",
    );
    assert.equal(
      readFileSync(join(guardedAgentDir, "settings.json"), "utf8"),
      guardedSettings,
      "Preflight failure must NOT mutate settings.json",
    );
    assert.equal(existsSync(join(guardedAgentDir, "APPEND_SYSTEM.md")), false, "Preflight failure must NOT create APPEND_SYSTEM.md");
    assert.equal(existsSync(join(tempRoot, "guarded-backups")), false, "Preflight failure must NOT write backups");

    const overridden = applyActivation({
      agentDir: guardedAgentDir,
      releaseRoot: join(tempRoot, "guarded-releases"),
      backupRoot: join(tempRoot, "guarded-backups"),
      allowMissingShellRuntime: true,
      ensureShellRuntime: () => ({ status: "missing", reason: "lean-ctx binary absent" }),
    });
    assert.equal(overridden.mode, "apply");
    assert.equal(overridden.shellRuntime.status, "missing");
    assert.equal(existsSync(join(guardedAgentDir, "APPEND_SYSTEM.md")), true);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
