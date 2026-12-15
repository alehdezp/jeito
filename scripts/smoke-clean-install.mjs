#!/usr/bin/env node
/**
 * Clean-machine external-user smoke gate for jeito.
 * 1. Zero Personal Leak Audit across all tracked non-test repo files.
 * 2. Headless clean-room extension load (9/9 suite extensions), session_start, and live execution of
 *    read, grep, refs, zero-key local BM25F docs_search, edit, and codemode Pipe.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BINARY_EXTS = new Set([".node", ".wasm", ".png", ".jpg", ".jpeg", ".gif", ".ico", ".sqlite", ".db", ".gz", ".tgz", ".zip", ".pdf"]);
const POLICY_FORBIDDEN_LITERALS = [
  "LOCAL-MAC-CONTEXT",
  "opencode-go/hungerg-free",
  ["anti", "gravity/gemini-4-neon"].join(""),
  ["v1", "internal"].join(""),
  ["cloudcode", "-pa"].join(""),
];

// SHA-256 digests (lowercased tokens) of maintainer-specific private handles so the
// public repository never embeds plaintext private emails, hostnames, or home paths.
const PRIVATE_TOKEN_SHA256 = new Set([
  "8366007d686ac71c530e45725c8ac115b28dbffaff959083d21382908a259fb8",
  "f9469aca6029420192d79bbf1df230f9501ba07aea6438f221a0a156ac9bac0a",
  "46fc313bd09e7959f936ad0c34db41afe7df0ec806b2dca22527e35f2d2514d9",
]);

function buildDynamicHostLiterals() {
  const literals = new Set();
  const home = homedir();
  if (home && home.length > 4 && !/^\/(?:root|home\/runner|tmp)\b/.test(home)) {
    literals.add(home);
  }
  try {
    const user = userInfo().username;
    if (user && user.length >= 3 && !["root", "runner", "user", "node", "ubuntu", "vscode"].includes(user.toLowerCase())) {
      literals.add(`/Users/${user}`);
      literals.add(`/home/${user}`);
    }
  } catch {
    // Containers without /etc/passwd entries may throw from userInfo(); skip safely.
  }
  return [...literals];
}

const EXCLUDED_AUDIT_PATTERNS = [
  /(^|\/)tests\//,
  /\.(test|spec)\.[^.]+$/i,
  /^extensions\/codeweave-pi\/native\/pi-nav\/src\/install\.rs$/,
  /(^|\/)CHANGELOG\.md$/i,
  /(^|\/)docs\/decisions\//,
  /(^|\/)docs\/adr\//,
  /(^|\/)docs\/model-verification-/,
  /^\.pi\/goals\//,
  /^scripts\/smoke-clean-install\.mjs$/,
  /(^|\/)vendor\//,
];

function listRepoFiles() {
  const gitRes = spawnSync("git", ["ls-files", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (gitRes.status === 0 && gitRes.stdout) {
    return gitRes.stdout.split("\0").filter(Boolean).map((rel) => ({
      full: join(REPO_ROOT, rel),
      rel: rel.replace(/\\/g, "/"),
    }));
  }
  const files = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push({ full, rel: relative(REPO_ROOT, full).replace(/\\/g, "/") });
      }
    }
  };
  walk(REPO_ROOT);
  return files;
}

function collectAuditFiles() {
  const files = [];
  for (const item of listRepoFiles()) {
    const { full, rel } = item;
    if (EXCLUDED_AUDIT_PATTERNS.some((re) => re.test(rel))) continue;
    if (BINARY_EXTS.has(extname(rel).toLowerCase())) continue;
    if (!existsSync(full)) continue;
    try {
      const st = statSync(full);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
    } catch {
      continue;
    }
    files.push(item);
  }
  return files;
}

export function runPersonalLeakAudit() {
  const findings = [];
  const files = collectAuditFiles();
  const dynamicLiterals = buildDynamicHostLiterals();
  const tokenRe = /\/(?:Users|home)\/[A-Za-z0-9._-]+|[A-Za-z0-9][A-Za-z0-9_-]{5,}/g;
  for (const { full, rel } of files) {
    const raw = readFileSync(full, "utf8");
    if (raw.includes("\0")) continue;
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const pat of POLICY_FORBIDDEN_LITERALS) {
        if (line.includes(pat)) findings.push(`${rel}:${i + 1} contains policy-forbidden literal "${pat}"`);
      }
      for (const hostLit of dynamicLiterals) {
        if (line.includes(hostLit)) findings.push(`${rel}:${i + 1} contains host-local path/user literal`);
      }
      for (const token of line.match(tokenRe) ?? []) {
        const digest = createHash("sha256").update(token.toLowerCase()).digest("hex");
        if (PRIVATE_TOKEN_SHA256.has(digest)) {
          findings.push(`${rel}:${i + 1} matched private-handle digest ${digest.slice(0, 12)}`);
        }
      }
      if (rel.startsWith(".pi/agents/") && new RegExp(`^model:\\s*(?:${["anti", "gravity"].join("")}|opencode-go)/`, "i").test(line)) {
        findings.push(`${rel}:${i + 1} hardcodes personal provider model "${line.trim()}"`);
      }
    }
  }
  return { scannedFiles: files.length, findings };
}

async function loadPiSdk() {
  const tryEntry = async (entryPath) => {
    if (!entryPath || !existsSync(entryPath)) return null;
    try {
      const mod = await import(pathToFileURL(entryPath).href);
      return typeof mod?.createCodemodeExtension === "function" ? mod : null;
    } catch { return null; }
  };
  if (process.env.PI_PACKAGE_ROOT) {
    const m = await tryEntry(join(process.env.PI_PACKAGE_ROOT, "dist", "index.js"));
    if (m) return m;
  }
  try {
    const m = await import(import.meta.resolve("@earendil-works/pi-coding-agent"));
    if (typeof m?.createCodemodeExtension === "function") return m;
  } catch {}
  const globalEntry = resolve(dirname(process.execPath), "..", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  const fromGlobal = await tryEntry(globalEntry);
  if (fromGlobal) return fromGlobal;
  const which = spawnSync(process.platform === "win32" ? "where" : "which", ["pi"], { encoding: "utf8" });
  const piBin = which.status === 0 ? which.stdout.trim().split(/\r?\n/)[0]?.trim() : "";
  if (piBin && existsSync(piBin)) {
    let cur = dirname(realpathSync(piBin));
    for (let d = 0; d < 8; d++) {
      const m = await tryEntry(join(cur, "dist", "index.js"));
      if (m) return m;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return await import("@earendil-works/pi-coding-agent");
}

function runGit(cwd, args) {
  const res = spawnSync("git", args, {
    cwd, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "External User", GIT_AUTHOR_EMAIL: "user@example.com", GIT_COMMITTER_NAME: "External User", GIT_COMMITTER_EMAIL: "user@example.com" },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
}

export async function runCleanRoomHarnessSmoke() {
  const tmpRoot = mkdtempSync(join(tmpdir(), "jeito-clean-smoke-"));
  const cleanHome = join(tmpRoot, "home");
  const cleanAgentDir = join(tmpRoot, "pi-agent");
  const cleanRepo = join(tmpRoot, "sample-repo");
  const fakeLeanCtx = join(tmpRoot, "leanctx");
  mkdirSync(cleanHome, { recursive: true });
  mkdirSync(cleanAgentDir, { recursive: true });
  mkdirSync(join(cleanRepo, "src"), { recursive: true });
  mkdirSync(join(cleanRepo, "docs"), { recursive: true });

  // Strip provider/personal env vars and isolate HOME + PI_CODING_AGENT_DIR before importing extensions.
  const prevEnv = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (new RegExp(`^(OPENROUTER|OPENCODE|${["ANTI", "GRAVITY"].join("")}|HERDR|BILLION|T3_PI_|EXA_API|TAVILY_API|SERPER_API|LINKUP_API|FIRECRAWL_API|OPENAI_API|ANTHROPIC_API|GEMINI_API)`, "i").test(key)) {
      delete process.env[key];
    }
  }
  process.env.HOME = cleanHome;
  process.env.PI_CODING_AGENT_DIR = cleanAgentDir;
  process.env.XDG_CONFIG_HOME = join(cleanHome, ".config");
  process.env.XDG_CACHE_HOME = join(cleanHome, ".cache");
  if (!process.env.NODE_TEST_CONTEXT) process.env.NODE_TEST_CONTEXT = "smoke-clean-install";

  let setLeanCtxRuntimeRootForTests;
  try {
    writeFileSync(join(cleanRepo, "src", "math.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
    writeFileSync(join(cleanRepo, "src", "app.ts"), 'import { add } from "./math.ts";\nexport function total(): number {\n  return add(2, 3);\n}\n');
    writeFileSync(join(cleanRepo, "docs", "architecture.md"), "# Architecture\n\nZero-key local BM25F sentinel: `bm25f-zero-key-sentinel`.\nThe `add` helper lives in `src/math.ts`.\n");
    runGit(cleanRepo, ["init", "-q"]);
    runGit(cleanRepo, ["add", "-A"]);
    runGit(cleanRepo, ["commit", "-q", "-m", "initial commit"]);

    const [
      piSdk,
      { default: tooltap },
      { default: shellExt },
      { default: codeweaveExt },
      { default: websiftExt },
      { default: guidepinExt },
      { default: draftLiftExt },
      { default: stallGuardExt },
      { default: blocklistExt },
      { default: fffSearchExt },
      { default: idleHibernateExt },
      leanCtxMod,
      { captureNativeCodemode, createCodemodeAdapter },
    ] = await Promise.all([
      loadPiSdk(),
      import("../extensions/tooltap/extensions/index.ts"),
      import("../extensions/shell/index.ts"),
      import("../extensions/codeweave-pi/index.ts"),
      import("../extensions/websift/index.ts"),
      import("../extensions/guidepin/index.ts"),
      import("../extensions/draft-lift/index.ts"),
      import("../extensions/stall-guard/index.ts"),
      import("../extensions/blocklist/index.ts"),
      import("../extensions/fff-search/index.ts"),
      import("../extensions/idle-hibernate/index.ts"),
      import("../extensions/shell/lean-ctx-runtime.mjs"),
      import("../extensions/shell/codemode-adapter.ts"),
    ]);
    setLeanCtxRuntimeRootForTests = leanCtxMod.setLeanCtxRuntimeRootForTests;
    const lcPaths = leanCtxMod.leanCtxPaths(fakeLeanCtx);
    mkdirSync(lcPaths.root, { recursive: true });
    const fakeBin = "#!/bin/sh\nexit 0\n";
    writeFileSync(lcPaths.binary, fakeBin);
    chmodSync(lcPaths.binary, 0o755);
    writeFileSync(lcPaths.ready, JSON.stringify({
      version: leanCtxMod.LEAN_CTX_VERSION,
      target: leanCtxMod.leanCtxTarget(),
      binarySha256: createHash("sha256").update(fakeBin).digest("hex"),
    }));
    setLeanCtxRuntimeRootForTests(fakeLeanCtx);

    const registry = new Map();
    const handlers = new Map();
    const entries = [];
    let active = [];
    let seq = 0;
    const pi = {
      getSettings: () => ({ codemode: { mode: "on" } }),
      on: (ev, fn) => { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); return () => {}; },
      registerTool: (def) => registry.set(def.name, def),
      registerCommand() {}, registerEntryRenderer() {}, registerMessageRenderer() {}, registerShortcut() {}, registerFlag() {},
      getAllTools: () => [...registry.values()],
      getActiveTools: () => [...active],
      getPendingNamespaces: () => [],
      setActiveTools: (names) => { active = [...new Set(names)]; },
      appendEntry: (type, data) => entries.push({ type: "custom", customType: type, data }),
      sendMessage() {},
      events: { on: () => () => {}, emit() {} },
    };

    tooltap(pi, { cwd: cleanRepo, projectTrusted: false, userConfigOverride: { notifyOnSessionStart: false, diagnostics: false } });
    shellExt(pi);
    codeweaveExt(pi);
    websiftExt(pi);
    guidepinExt(pi);
    draftLiftExt(pi);
    stallGuardExt(pi);
    blocklistExt(pi);
    fffSearchExt(pi);
    idleHibernateExt(pi);
    const emit = async (ev, payload, ctx) => {
      let last;
      for (const fn of handlers.get(ev) ?? []) {
        const out = await fn(payload, ctx);
        if (out !== undefined) last = out;
      }
      return last;
    };
    const sessionId = "clean-smoke-session";
    const cells = new Map();
    const session = {
      executeCodemode: (_p, _s, exec) => exec(new AbortController().signal, () => {}),
      getCodemodeCell: (id) => cells.get(id),
      saveCodemodeCell: (code) => { const id = `cm-${cells.size + 1}`; cells.set(id, code); return id; },
    };
    const native = captureNativeCodemode(pi, piSdk.createCodemodeExtension());
    const codemodeAdapter = createCodemodeAdapter(native, session, { sessionKey: sessionId });

    const makeCtx = () => {
      const signal = new AbortController().signal;
      const callableNames = ["__jeito_rt", "read", "edit", "write", "grep", "refs", "find", "ls", "docs_search", "diff", "bash", "jobs"];
      const callableTools = callableNames.map(n => registry.get(n)).filter(Boolean);
      const ctx = {
        cwd: cleanRepo, hasUI: false, toolCallId: `smoke_${++seq}`,
        retainToolCalls: () => ({ signal, collectUnreported: u => ({ usage: u }), release: async () => {} }),
        tools: callableTools, getCallableTools: () => callableTools,
        sessionManager: { getSessionId: () => sessionId, getCwd: () => cleanRepo, getBranch: () => [...entries], appendCustomEntry: (t, d) => pi.appendEntry(t, d) },
        modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined, find: () => undefined, getApiKeyAndHeaders: async () => ({ ok: false, error: "no-auth" }), getProvider: () => undefined },
        async executeTool(name, args, opts = {}) {
          const target = registry.get(name);
          const id = `nested_${++seq}`;
          await emit("tool_call", { toolName: name, toolCallId: id, parentToolCallId: ctx.toolCallId, input: args }, ctx);
          const res = await target.execute(id, args, opts.signal, opts.onUpdate, ctx);
          const merged = await emit("tool_result", { toolName: name, toolCallId: id, parentToolCallId: ctx.toolCallId, input: args, content: res?.content, details: res?.details, structuredContent: res?.structuredContent, isError: Boolean(res?.isError) }, ctx);
          const finalRes = merged ? { ...res, ...merged } : res;
          return { toolCall: { type: "toolCall", id, name, arguments: args }, result: finalRes, isError: Boolean(finalRes?.isError) };
        },
      };
      return ctx;
    };

    const callTool = async (name, args) => {
      const tool = registry.get(name);
      assert.ok(tool, `expected tool "${name}" to be registered`);
      const ctx = makeCtx();
      const id = ctx.toolCallId;
      await emit("tool_call", { toolName: name, toolCallId: id, input: args }, ctx);
      const res = await tool.execute(id, args, new AbortController().signal, undefined, ctx);
      const merged = await emit("tool_result", { toolName: name, toolCallId: id, input: args, content: res?.content, details: res?.details, structuredContent: res?.structuredContent, isError: Boolean(res?.isError) }, ctx);
      const finalRes = merged ? { ...res, ...merged } : res;
      assert.ok(!finalRes?.isError, `${name} returned error: ${JSON.stringify(finalRes?.content)}`);
      return finalRes;
    };

    const textOf = (res) => (res?.content ?? []).map(c => c?.text ?? "").join("\n");
    await emit("session_start", { reason: "startup" }, makeCtx());

    const readRes = await callTool("read", { path: "src/math.ts" });
    const hashMatch = textOf(readRes).match(/\[src\/math\.ts#([0-9A-F]{8})\]/i);
    assert.ok(hashMatch, `read did not emit edit hash: ${textOf(readRes)}`);

    const grepRes = await callTool("grep", { pattern: "add" });
    assert.match(textOf(grepRes), /src\/math\.ts/);
    assert.match(textOf(grepRes), /src\/app\.ts/);

    const refsRes = await callTool("refs", { target: "src/app.ts" });
    assert.match(textOf(refsRes), /src\/math\.ts/);

    const docsRes = await callTool("docs_search", { query: "bm25f-zero-key-sentinel" });
    assert.match(textOf(docsRes), /docs\/architecture\.md/);

    await callTool("edit", { input: `[src/math.ts#${hashMatch[1]}]\nREPLACE 2..2:\n+  return a + b + 0;` });
    assert.match(readFileSync(join(cleanRepo, "src", "math.ts"), "utf8"), /return a \+ b \+ 0;/);

    const cmCtx = makeCtx();
    const cmRes = await codemodeAdapter.execute(
      cmCtx.toolCallId,
      { code: 'const r = await read("src/math.ts"); const g = await grep("add").groupBy("path").take(5); return { ok: r.ok, hash: r.hash, groups: g };' },
      new AbortController().signal,
      undefined,
      cmCtx,
    );
    assert.ok(!cmRes?.isError, `codemode failed: ${textOf(cmRes)}`);
    assert.match(textOf(cmRes), /src\/math\.ts/);

    return { extensionsLoaded: 10, toolsRegistered: registry.size, toolsVerified: ["read", "grep", "refs", "docs_search", "edit", "codemode"] };
  } finally {
    if (setLeanCtxRuntimeRootForTests) setLeanCtxRuntimeRootForTests(undefined);
    for (const k of Object.keys(process.env)) { if (!(k in prevEnv)) delete process.env[k]; }
    Object.assign(process.env, prevEnv);
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const leak = runPersonalLeakAudit();
  console.log(`[smoke:leak-audit] scanned ${leak.scannedFiles} non-test repo files; findings=${leak.findings.length}`);
  for (const finding of leak.findings) console.error(`  LEAK: ${finding}`);

  const harness = await runCleanRoomHarnessSmoke();
  console.log(`[smoke:clean-room] loaded ${harness.extensionsLoaded} extensions (${harness.toolsRegistered} tools); verified=${harness.toolsVerified.join(",")}`);

  if (leak.findings.length > 0) process.exit(1);
}
