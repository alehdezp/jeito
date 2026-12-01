import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = realpathSync(resolve(fileURLToPath(new URL("..", import.meta.url))));
const CODEWEAVE_INDEX_URL = pathToFileURL(join(REPO_ROOT, "extensions/codeweave-pi/index.ts")).href;
const LSP_CLIENT_URL = pathToFileURL(join(REPO_ROOT, "extensions/codeweave-pi/src/core/lsp-client.ts")).href;
const LSP_VALIDATION_URL = pathToFileURL(join(REPO_ROOT, "extensions/codeweave-pi/src/core/lsp-validation.ts")).href;

const WORKSPACE_SAMPLE_FILES = [
  "extensions/tooltap/extensions/index.ts",
  "extensions/guidepin/index.ts",
  "extensions/shell/index.ts",
];
const SELF_PGID = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim());

function snapshotProcesses() {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,command="], { encoding: "utf8" });
  const rows = [];
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      command: match[4],
    });
  }
  return rows;
}

function getDescendantTree(rootPid) {
  const rows = snapshotProcesses();
  const byPpid = new Map();
  for (const row of rows) {
    let list = byPpid.get(row.ppid);
    if (!list) { list = []; byPpid.set(row.ppid, list); }
    list.push(row);
  }
  const seen = new Set();
  const result = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const child of byPpid.get(cur) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      result.push(child);
      queue.push(child.pid);
    }
  }
  return result;
}

function getProcessesByPgids(pgids) {
  const set = new Set(pgids.filter(id => Number.isInteger(id) && id > 1));
  if (set.size === 0) return [];
  return snapshotProcesses().filter(r => set.has(r.pgid));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

function isDetachedChildPgid(pgid, hostPid) {
  return Number.isInteger(pgid) && pgid > 1 && pgid !== SELF_PGID && pgid !== hostPid;
}

function forceCleanupTree(pids, pgids) {
  for (const pgid of pgids) {
    if (Number.isInteger(pgid) && pgid > 1 && pgid !== SELF_PGID) {
      try { process.kill(-pgid, "SIGKILL"); } catch {}
    }
  }
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
}

function cleanChildEnv(extra = {}) {
  const env = { ...process.env };
  // Strip test-runner markers so the spawned child behaves like a real production Pi process.
  delete env.NODE_TEST_CONTEXT;
  delete env.VITEST;
  delete env.JEST_WORKER_ID;
  delete env.JEITO_DISABLE_LSP_PREWARM;
  delete env.JEITO_ENABLE_LSP_PREWARM;
  delete env.JEITO_LSP_IDLE_MS;
  delete env.JEITO_LSP_MAX_SERVERS;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = String(v);
  }
  return env;
}

/**
 * Spawns a real child Node process with NDJSON RPC over stdin/stdout so tests can drive
 * real codeweave-pi tool executions and inspect real OS subprocess trees.
 */
function spawnHarnessChild(scriptBody, envOverrides = {}) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", scriptBody], {
    cwd: REPO_ROOT,
    env: cleanChildEnv(envOverrides),
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrText = "";
  let exitedInfo = null;
  const waiters = [];
  const queued = [];

  child.stderr.on("data", chunk => { stderrText += chunk.toString("utf8"); });
  child.stdout.on("data", chunk => {
    stdoutBuf += chunk.toString("utf8");
    let nl;
    while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line.startsWith("__RPC__")) continue;
      const msg = JSON.parse(line.slice("__RPC__".length));
      if (waiters.length > 0) waiters.shift().resolve(msg);
      else queued.push(msg);
    }
  });
  child.on("exit", (code, sig) => {
    exitedInfo = { code, sig };
    while (waiters.length > 0) {
      waiters.shift().reject(new Error(`Child exited prematurely (code=${code}, sig=${sig}). stderr:\n${stderrText}`));
    }
  });

  const nextMessage = (timeoutMs = 20_000) => {
    if (queued.length > 0) return Promise.resolve(queued.shift());
    if (exitedInfo) return Promise.reject(new Error(`Child already exited (code=${exitedInfo.code}, sig=${exitedInfo.sig}). stderr:\n${stderrText}`));
    return new Promise((resolveMsg, rejectMsg) => {
      const entry = {
        resolve: msg => { clearTimeout(timer); resolveMsg(msg); },
        reject: err => { clearTimeout(timer); rejectMsg(err); },
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        rejectMsg(new Error(`Timed out after ${timeoutMs}ms waiting for child RPC message. stderr:\n${stderrText}`));
      }, timeoutMs);
      waiters.push(entry);
    });
  };

  const send = obj => {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  };

  const call = async (cmd, payload = {}, timeoutMs = 25_000) => {
    send({ cmd, ...payload });
    const reply = await nextMessage(timeoutMs);
    if (reply.error) throw new Error(`Child command ${cmd} failed: ${reply.error}\nstderr:\n${stderrText}`);
    return reply;
  };

  return { child, call, nextMessage, getStderr: () => stderrText };
}

function buildCodeweaveHostScript({ activeTools, cwd = REPO_ROOT }) {
  return `
import { createInterface } from "node:readline";
import jeitoCodeweavePiExtension from ${JSON.stringify(CODEWEAVE_INDEX_URL)};
import { isWarm, getLSPService } from ${JSON.stringify(LSP_CLIENT_URL)};
import { shutdownLspValidation } from ${JSON.stringify(LSP_VALIDATION_URL)};

const tools = new Map();
const active = ${JSON.stringify(activeTools)};
const pi = {
  registerTool(def) { tools.set(def.name, def); },
  on() {},
  registerCommand() {},
  registerShortcut() {},
  getActiveTools() { return [...active]; },
  getAllTools() { return [...tools.values()]; },
  setActiveTools() {},
};
jeitoCodeweavePiExtension(pi);

const sessionManager = {
  getSessionId() { return "prod-safety-session-" + process.pid; },
  getBranch() { return []; },
};
const ctx = { cwd: ${JSON.stringify(cwd)}, sessionManager };

const emit = obj => process.stdout.write("__RPC__" + JSON.stringify(obj) + "\\n");
emit({ ready: true, pid: process.pid, tools: [...tools.keys()] });

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  try {
    if (req.cmd === "read") {
      const readTool = tools.get("read");
      const res = await readTool.execute("call-" + Math.random(), req.params, undefined, undefined, ctx);
      emit({ ok: true, text: res?.content?.[0]?.text ?? "", tag: res?.details?.tag, isError: Boolean(res?.isError) });
    } else if (req.cmd === "edit") {
      const editTool = tools.get("edit");
      const res = await editTool.execute("call-" + Math.random(), req.params, undefined, undefined, ctx);
      emit({ ok: true, text: res?.content?.[0]?.text ?? "", isError: Boolean(res?.isError), structured: res?.structuredContent });
    } else if (req.cmd === "waitWarm") {
      const deadline = Date.now() + (req.timeoutMs ?? 15000);
      let warm = false;
      while (Date.now() < deadline) {
        if (isWarm(req.root, req.lang ?? "typescript")) {
          const conn = req.file ? getLSPService().findWarmConnection(req.file) : undefined;
          const idleOk = !req.waitIdle || !conn || conn.activeRequests === 0;
          let semanticOk = !req.waitSemantic;
          if (req.waitSemantic && conn && idleOk) {
            for (const doc of conn.openDocs?.values?.() ?? []) {
              if (doc.diagnostics !== undefined) { semanticOk = true; break; }
            }
          }
          if (idleOk && semanticOk) { warm = true; break; }
        }
        await new Promise(r => setTimeout(r, 100));
      }
      emit({ ok: true, warm });
    } else if (req.cmd === "isWarm") {
      emit({ ok: true, warm: isWarm(req.root, req.lang ?? "typescript") });
    } else if (req.cmd === "lspInfo") {
      const svc = getLSPService();
      const conn = req.file ? svc.findWarmConnection(req.file) : undefined;
      emit({
        ok: true,
        warm: req.root ? isWarm(req.root, req.lang ?? "typescript") : false,
        connRoot: conn?.root ?? null,
        connPid: conn?.pid ?? null,
      });
    } else if (req.cmd === "shutdown") {
      await shutdownLspValidation();
      emit({ ok: true });
      process.exit(0);
    } else {
      emit({ error: "Unknown command: " + req.cmd });
    }
  } catch (err) {
    emit({ error: err instanceof Error ? err.stack ?? err.message : String(err) });
  }
}
`;
}

async function waitUntil(predicate, timeoutMs, intervalMs = 80) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return await predicate();
}

test("1. Read-only session (edit/write inactive) reading 3 workspace packages spawns 0 tsserver / typescript-language-server processes", async (t) => {
  const trackedPgids = new Set();
  const trackedPids = new Set();

  const host = spawnHarnessChild(
    buildCodeweaveHostScript({ activeTools: ["read", "grep", "find", "ls", "refs", "diff"] }),
  );
  trackedPids.add(host.child.pid);

  t.after(async () => {
    const desc = getDescendantTree(host.child.pid);
    for (const d of desc) {
      trackedPids.add(d.pid);
      if (isDetachedChildPgid(d.pgid, host.child.pid)) trackedPgids.add(d.pgid);
    }
    try { await host.call("shutdown", {}, 3000); } catch {}
    forceCleanupTree(trackedPids, trackedPgids);
  });

  const ready = await host.nextMessage(15_000);
  assert.equal(ready.ready, true);

  for (const relPath of WORKSPACE_SAMPLE_FILES) {
    const res = await host.call("read", { params: { path: `${relPath}:1..25` } });
    assert.equal(res.isError, false, `expected read of ${relPath} to succeed`);
  }

  // Give any async setImmediate prewarm plenty of time to spawn if it was mistakenly triggered.
  await new Promise(r => setTimeout(r, 1_500));

  const descendants = getDescendantTree(host.child.pid);
  for (const d of descendants) {
    trackedPids.add(d.pid);
    if (isDetachedChildPgid(d.pgid, host.child.pid)) trackedPgids.add(d.pgid);
  }
  const lspProcs = descendants.filter(d => /typescript-language-server|tsserver\.js/i.test(d.command));
  assert.equal(
    lspProcs.length,
    0,
    `read-only session must spawn 0 typescript-language-server/tsserver processes, found ${lspProcs.length}:\n${lspProcs.map(p => `${p.pid} ${p.command}`).join("\n")}`,
  );
});

test("2 & 3. Mutating session coalesces 3 workspace packages into <=1 monorepo TS server, preserves instant warm 1st-edit diagnostics, and leaves 0 SIGKILL orphans", async (t) => {
  // Disposable TS file inside a DIFFERENT workspace package (guidepin) than the first-read package (tooltap).
  const scratchRel = `extensions/guidepin/__prod_safety_probe_${process.pid}_${Date.now()}.ts`;
  const scratchAbs = join(REPO_ROOT, scratchRel);
  writeFileSync(scratchAbs, "export const probeValue: number = 42;\n", "utf8");

  const trackedPgids = new Set();
  const trackedPids = new Set();

  const host = spawnHarnessChild(
    buildCodeweaveHostScript({ activeTools: ["read", "edit", "write", "grep", "find", "ls"] }),
    { JEITO_ENABLE_LSP_PREWARM: "1" },
  );
  trackedPids.add(host.child.pid);

  t.after(() => {
    const desc = getDescendantTree(host.child.pid);
    for (const d of desc) {
      trackedPids.add(d.pid);
      if (isDetachedChildPgid(d.pgid, host.child.pid)) trackedPgids.add(d.pgid);
    }
    forceCleanupTree(trackedPids, trackedPgids);
    rmSync(scratchAbs, { force: true });
  });

  const ready = await host.nextMessage(15_000);
  assert.equal(ready.ready, true);

  // Read across all 3 workspace packages.
  for (const relPath of WORKSPACE_SAMPLE_FILES) {
    const res = await host.call("read", { params: { path: `${relPath}:1..25` } });
    assert.equal(res.isError, false, `read of ${relPath} failed`);
  }

  // Wait for prewarmed TS server to finish warming for the monorepo root (must cover all 3 packages!).
  const warmedRoot = await host.call("waitWarm", { root: REPO_ROOT, file: join(REPO_ROOT, WORKSPACE_SAMPLE_FILES[0]), lang: "typescript", waitIdle: true, waitSemantic: true, timeoutMs: 20_000 });
  assert.equal(
    warmedRoot.warm,
    true,
    "mutating session must prewarm a single monorepo-root TS server covering the entire workspace",
  );

  // Verify all 3 workspace packages share the same single monorepo LSP root (NOT 3 separate servers).
  for (const relPath of WORKSPACE_SAMPLE_FILES) {
    const info = await host.call("lspInfo", { root: join(REPO_ROOT, relPath, ".."), file: join(REPO_ROOT, relPath), lang: "typescript" });
    assert.equal(info.warm, true, `expected ${relPath} package to be warm under the monorepo server`);
    assert.equal(info.connRoot, REPO_ROOT, `expected ${relPath} to coalesce to monorepo root ${REPO_ROOT}, got ${info.connRoot}`);
  }

  // Verify at most 1 typescript-language-server daemon process (and 1 LSP process group) is spawned for the entire monorepo.
  const isTsLangServerDaemon = proc => /typescript-language-server/i.test(proc.command) && !/\s-e\s/.test(proc.command);
  const beforeKillTree = getDescendantTree(host.child.pid);
  const tsLangServers = beforeKillTree.filter(isTsLangServerDaemon);
  assert.equal(
    tsLangServers.length,
    1,
    `expected exactly 1 typescript-language-server for the monorepo, found ${tsLangServers.length}:\n${tsLangServers.map(p => `${p.pid} ${p.command}`).join("\n")}`,
  );
  // Now read + edit the disposable file in extensions/guidepin/ (WITHOUT CHECK LSP!) introducing a real TS type error.
  // Because the single monorepo server is warm, the very first edit must report inline TS diagnostics immediately.
  const readScratch = await host.call("read", { params: { path: scratchRel } });
  assert.ok(readScratch.tag, "read must return an edit hash tag");

  const editRes = await host.call("edit", {
    params: {
      input: `[${scratchRel}#${readScratch.tag}]\nREPLACE 1:\n+export const probeValue: number = "bad";`,
    },
  });
  assert.equal(editRes.isError, false, `edit should land and report inline diagnostic; got: ${editRes.text}`);
  assert.match(
    editRes.text,
    /LSP .*diagnostics|not assignable to type 'number'|TS2322/i,
    `expected warm 1st-edit inline TypeScript diagnostic, got:\n${editRes.text}`,
  );

  // Still <= 1 typescript-language-server process after editing across packages!
  const afterEditTree = getDescendantTree(host.child.pid);
  const tsLangServersAfterEdit = afterEditTree.filter(isTsLangServerDaemon);
  assert.equal(
    tsLangServersAfterEdit.length,
    1,
    `expected still <= 1 typescript-language-server after cross-package edit, found ${tsLangServersAfterEdit.length}`,
  );

  // Record every spawned child & grandchild PID + process group before SIGKILL.
  assert.ok(afterEditTree.length >= 1, "expected live LSP child/grandchild processes before SIGKILL");
  const watchedPids = afterEditTree.map(p => p.pid);
  const watchedPgids = [...new Set(afterEditTree.map(p => p.pgid).filter(pg => isDetachedChildPgid(pg, host.child.pid)))];
  for (const p of watchedPids) trackedPids.add(p);
  for (const pg of watchedPgids) trackedPgids.add(pg);

  // 3a. Send SIGKILL (kill -9) to the parent Node/Pi process and assert 0 orphans remain within 3.0s!
  process.kill(host.child.pid, "SIGKILL");

  const allDead = await waitUntil(() => {
    const alivePids = watchedPids.filter(isPidAlive);
    const aliveInGroups = getProcessesByPgids(watchedPgids);
    return alivePids.length === 0 && aliveInGroups.length === 0;
  }, 3_000, 100);

  const survivors = [
    ...watchedPids.filter(isPidAlive).map(pid => `pid=${pid}`),
    ...getProcessesByPgids(watchedPgids).map(p => `pgid=${p.pgid} pid=${p.pid} cmd=${p.command}`),
  ];
  assert.equal(
    allDead,
    true,
    `expected 0 child/grandchild TS processes alive within 3.0s after parent SIGKILL, survivors:\n${survivors.join("\n")}`,
  );
});

test("3b. SIGKILL orphan proof on stubborn LSP server ignoring stdin EOF + SIGTERM with grandchild leaves 0 survivors within 3.0s", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "prod-safety-sigkill-stubborn-")));
  const trackedPgids = new Set();
  const trackedPids = new Set();

  t.after(() => {
    forceCleanupTree(trackedPids, trackedPgids);
    rmSync(dir, { recursive: true, force: true });
  });

  // Minimal LSP server that ignores stdin EOF AND ignores SIGTERM, and spawns a grandchild that also ignores SIGTERM.
  const stubbornServer = join(dir, "stubborn-lsp.mjs");
  writeFileSync(stubbornServer, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(join(dir, "pids.json"))}, JSON.stringify({ serverPid: process.pid, grandchildPid: gc.pid }));

process.on("SIGTERM", () => {});
process.stdin.on("end", () => {}); // intentionally ignore stdin EOF to simulate hung/non-cooperative daemon

const send = msg => {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};

let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const len = Number(/content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1]);
    if (!Number.isSafeInteger(len) || buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: true } } });
    } else if (msg.method === "textDocument/didOpen") {
      send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: msg.params.textDocument.uri, version: 1, diagnostics: [] } });
    } else if (msg.method === "textDocument/documentSymbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: [] });
    }
  }
});
setInterval(() => {}, 60000);
`, "utf8");

  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "stubborn-test" }), "utf8");
  writeFileSync(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "stubborn-test": {
        name: "Stubborn Test LSP",
        extensions: [".stub"],
        command: process.execPath,
        args: [stubbornServer],
        rootMarkers: ["package.json"],
      },
    },
  }), "utf8");
  const sampleFile = join(dir, "sample.stub");
  writeFileSync(sampleFile, "hello\n", "utf8");

  const childScript = `
import { readFileSync } from "node:fs";
import { validateLspPaths } from ${JSON.stringify(LSP_VALIDATION_URL)};
const res = await validateLspPaths({ cwd: ${JSON.stringify(dir)}, paths: [${JSON.stringify(sampleFile)}], deadlineMs: 10000 });
const pids = JSON.parse(readFileSync(${JSON.stringify(join(dir, "pids.json"))}, "utf8"));
process.stdout.write("__RPC__" + JSON.stringify({ ready: true, parentPid: process.pid, status: res.files[0]?.status, ...pids }) + "\\n");
setInterval(() => {}, 60000);
`;

  const host = spawnHarnessChild(childScript);
  trackedPids.add(host.child.pid);

  const ready = await host.nextMessage(15_000);
  assert.equal(ready.ready, true);
  assert.equal(ready.status, "clean");
  assert.ok(isPidAlive(ready.serverPid), "stubborn LSP server must be alive before SIGKILL");
  assert.ok(isPidAlive(ready.grandchildPid), "stubborn LSP grandchild must be alive before SIGKILL");

  const beforeTree = getDescendantTree(host.child.pid);
  const watchedPids = [...new Set([ready.serverPid, ready.grandchildPid, ...beforeTree.map(p => p.pid)])];
  const watchedPgids = [...new Set(beforeTree.map(p => p.pgid).filter(pg => isDetachedChildPgid(pg, host.child.pid)))];
  for (const p of watchedPids) trackedPids.add(p);
  for (const pg of watchedPgids) trackedPgids.add(pg);

  // Kill parent Node process with SIGKILL (-9): exit handler NEVER runs!
  process.kill(host.child.pid, "SIGKILL");

  const allDead = await waitUntil(() => {
    const alivePids = watchedPids.filter(isPidAlive);
    const aliveInGroups = getProcessesByPgids(watchedPgids);
    return alivePids.length === 0 && aliveInGroups.length === 0;
  }, 3_000, 100);

  const survivors = [
    ...watchedPids.filter(isPidAlive).map(pid => `pid=${pid}`),
    ...getProcessesByPgids(watchedPgids).map(p => `pgid=${p.pgid} pid=${p.pid} cmd=${p.command}`),
  ];
  assert.equal(
    allDead,
    true,
    `expected 0 stubborn child/grandchild processes alive within 3.0s after parent SIGKILL, survivors:\n${survivors.join("\n")}`,
  );
});

test("4. Idle reaper (JEITO_LSP_IDLE_MS=800) shuts down idle TS server within 1.5s (isWarm=false, 0 children) and seamlessly re-warms on next edit", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "prod-safety-idle-reaper-")));
  const trackedPgids = new Set();
  const trackedPids = new Set();

  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "idle-reaper-test", type: "module" }), "utf8");
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "ESNext", noEmit: true } }), "utf8");
  const targetFile = join(dir, "index.ts");
  writeFileSync(targetFile, "export const count: number = 1;\n", "utf8");

  const host = spawnHarnessChild(
    buildCodeweaveHostScript({ activeTools: ["read", "edit", "write"], cwd: dir }),
    { JEITO_ENABLE_LSP_PREWARM: "1", JEITO_LSP_IDLE_MS: "800" },
  );
  trackedPids.add(host.child.pid);

  t.after(async () => {
    const desc = getDescendantTree(host.child.pid);
    for (const d of desc) {
      trackedPids.add(d.pid);
      if (isDetachedChildPgid(d.pgid, host.child.pid)) trackedPgids.add(d.pgid);
    }
    try { await host.call("shutdown", {}, 3000); } catch {}
    forceCleanupTree(trackedPids, trackedPgids);
    rmSync(dir, { recursive: true, force: true });
  });

  const ready = await host.nextMessage(15_000);
  assert.equal(ready.ready, true);

  // Warm the TS server via read in a mutating session.
  const firstRead = await host.call("read", { params: { path: "index.ts" } });
  assert.ok(firstRead.tag, "expected hash tag from read");

  const warmed = await host.call("waitWarm", { root: dir, file: targetFile, lang: "typescript", waitIdle: true, timeoutMs: 20_000 });
  assert.equal(warmed.warm, true, "expected TS server to warm before testing idle reaper");
  const liveBeforeIdle = getDescendantTree(host.child.pid);
  assert.ok(liveBeforeIdle.length >= 1, "expected at least 1 live LSP child process while warm");
  const initialPgids = [...new Set(liveBeforeIdle.map(p => p.pgid).filter(pg => isDetachedChildPgid(pg, host.child.pid)))];
  for (const p of liveBeforeIdle) trackedPids.add(p.pid);
  for (const pg of initialPgids) trackedPgids.add(pg);

  // Wait 1.5s idle (> JEITO_LSP_IDLE_MS=800).
  await new Promise(r => setTimeout(r, 1_500));

  const warmAfterIdle = await host.call("isWarm", { root: dir, lang: "typescript" });
  assert.equal(warmAfterIdle.warm, false, "expected isWarm === false after 1.5s idle (> 800ms)");

  const remainingAfterIdle = await waitUntil(() => {
    const desc = getDescendantTree(host.child.pid);
    const inGroups = getProcessesByPgids(initialPgids);
    return desc.length === 0 && inGroups.length === 0;
  }, 1_500, 100);
  assert.equal(
    remainingAfterIdle,
    true,
    `expected 0 child LSP processes alive after idle reaper, found: ${JSON.stringify(getDescendantTree(host.child.pid))}`,
  );

  // Now perform an edit with CHECK LSP — server must seamlessly re-warm and report the TS error!
  const editRes = await host.call("edit", {
    params: {
      input: `[index.ts#${firstRead.tag}]\nREPLACE 1:\n+export const count: number = "not-a-number";\nCHECK LSP`,
    },
  });
  assert.equal(editRes.isError, false, `re-warm edit failed: ${editRes.text}`);
  assert.match(
    editRes.text,
    /LSP .*diagnostics|not assignable to type 'number'|TS2322/i,
    `expected re-warmed LSP server to catch TS error on next edit, got:\n${editRes.text}`,
  );
  const warmAfterEdit = await host.call("isWarm", { root: dir, lang: "typescript" });
  assert.equal(warmAfterEdit.warm, true, "expected LSP server to be warm again after next edit");
});

test("5. Heavy compiler-lock daemon (rust-analyzer) is skipped on read prewarm, and LSP pool caps at 3 concurrent servers via LRU eviction", async (t) => {
  const trackedPgids = new Set();
  const trackedPids = new Set();
  const poolDir = realpathSync(mkdtempSync(join(tmpdir(), "prod-safety-pool-cap-")));

  // 5a. Reading a .rs file in a mutating session must NEVER prewarm rust-analyzer.
  const host = spawnHarnessChild(
    buildCodeweaveHostScript({ activeTools: ["read", "edit", "write"], cwd: REPO_ROOT }),
    { JEITO_ENABLE_LSP_PREWARM: "1" },
  );
  trackedPids.add(host.child.pid);

  t.after(async () => {
    const desc = getDescendantTree(host.child.pid);
    for (const d of desc) {
      trackedPids.add(d.pid);
      if (isDetachedChildPgid(d.pgid, host.child.pid)) trackedPgids.add(d.pgid);
    }
    try { await host.call("shutdown", {}, 3000); } catch {}
    forceCleanupTree(trackedPids, trackedPgids);
    rmSync(poolDir, { recursive: true, force: true });
  });

  const ready = await host.nextMessage(15_000);
  assert.equal(ready.ready, true);

  const rustRead = await host.call("read", { params: { path: "extensions/codeweave-pi/native/pi-nav/src/main.rs:1..20" } });
  assert.equal(rustRead.isError, false);
  await new Promise(r => setTimeout(r, 800));

  const rustProcs = getDescendantTree(host.child.pid).filter(d => /rust-analyzer|rustc/i.test(d.command));
  assert.equal(
    rustProcs.length,
    0,
    `read prewarm must NEVER spawn rust-analyzer/rustc, found ${rustProcs.length}:\n${rustProcs.map(p => `${p.pid} ${p.command}`).join("\n")}`,
  );

  // 5b. Pool cap <= 3 concurrent servers per process with clean LRU eviction.
  const fakeServer = join(poolDir, "tiny-lsp.mjs");
  writeFileSync(fakeServer, `
const send = msg => {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};
let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const len = Number(/content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1]);
    if (!Number.isSafeInteger(len) || buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: true } } });
    else if (msg.method === "textDocument/didOpen") send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: msg.params.textDocument.uri, version: 1, diagnostics: [] } });
    else if (msg.method === "textDocument/documentSymbol") send({ jsonrpc: "2.0", id: msg.id, result: [] });
    else if (msg.method === "shutdown") send({ jsonrpc: "2.0", id: msg.id, result: null });
    else if (msg.method === "exit") process.exit(0);
  }
});
`, "utf8");

  const dirs = [];
  for (let i = 0; i < 4; i++) {
    const sub = join(poolDir, `proj-${i}`);
    mkdirSync(join(sub, ".pi"), { recursive: true });
    writeFileSync(join(sub, "package.json"), JSON.stringify({ name: `proj-${i}` }), "utf8");
    writeFileSync(join(sub, `file-${i}.fcap`), "ok\n", "utf8");
    dirs.push(sub);
  }
  mkdirSync(join(poolDir, ".pi"), { recursive: true });
  writeFileSync(join(poolDir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "cap-test": { name: "Cap Test", extensions: [".fcap"], command: process.execPath, args: [fakeServer], rootMarkers: ["package.json"] },
    },
  }), "utf8");

  const poolChildScript = `
import { initLSPConfig, getLSPService, isWarm } from ${JSON.stringify(LSP_CLIENT_URL)};
import { join } from "node:path";
await initLSPConfig(${JSON.stringify(poolDir)});
const svc = getLSPService();
const dirs = ${JSON.stringify(dirs)};
for (let i = 0; i < dirs.length; i++) {
  await svc.touchFile(join(dirs[i], "file-" + i + ".fcap"), "ok\\n", { settleMs: 10 });
  await new Promise(r => setTimeout(r, 20));
}
const warmMap = dirs.map(d => isWarm(d, "cap-test"));
process.stdout.write("__RPC__" + JSON.stringify({ ready: true, warmMap }) + "\\n");
await new Promise(r => setTimeout(r, 500));
await svc.shutdown();
process.exit(0);
`;

  const poolHost = spawnHarnessChild(poolChildScript);
  trackedPids.add(poolHost.child.pid);
  const poolRes = await poolHost.nextMessage(15_000);
  const liveCount = poolRes.warmMap.filter(Boolean).length;
  assert.equal(poolRes.warmMap[0], false, "expected least-recently-used server (proj-0) to be evicted at pool cap 3");
  assert.equal(liveCount, 3, `expected max 3 concurrent warm LSP servers, got ${liveCount} (${JSON.stringify(poolRes.warmMap)})`);
});

test("6. Non-overstepping workspace coalescing preserves independent subproject roots (e.g. frontend/node_modules without root node_modules or workspaces)", async () => {
  const { resolveLspProjectRoot } = await import(LSP_CLIENT_URL);
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "prod-safety-subproject-")));
  try {
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    // Case A: Repo root has a bare package-lock.json + package.json WITHOUT "workspaces", while frontend/ is an independent subproject.
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "root-tools", private: true }), "utf8");
    writeFileSync(join(repoDir, "package-lock.json"), "{}", "utf8");
    mkdirSync(join(repoDir, "frontend", "src"), { recursive: true });
    mkdirSync(join(repoDir, "frontend", "node_modules", "typescript"), { recursive: true });
    writeFileSync(join(repoDir, "frontend", "package.json"), JSON.stringify({ name: "web-frontend" }), "utf8");
    writeFileSync(join(repoDir, "frontend", "tsconfig.json"), "{}", "utf8");
    const appTsx = join(repoDir, "frontend", "src", "App.tsx");
    writeFileSync(appTsx, "export const App = () => null;\n", "utf8");

    const resolvedA = resolveLspProjectRoot(appTsx, repoDir);
    assert.equal(resolvedA?.root, join(repoDir, "frontend"), "non-workspace root lockfile must NOT hijack frontend/ subproject root");

    // Case B: Lazy worktree where root declares workspaces, ONLY frontend/node_modules/typescript is installed (root/node_modules absent).
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "mono", workspaces: ["frontend"] }), "utf8");
    const resolvedLazy = resolveLspProjectRoot(appTsx, repoDir);
    assert.equal(resolvedLazy?.root, join(repoDir, "frontend"), "lazy worktree without root node_modules/typescript must keep frontend/ root");

    // Case C: Full workspace where root/node_modules/typescript IS installed coalesces cleanly to repoDir.
    mkdirSync(join(repoDir, "node_modules", "typescript"), { recursive: true });
    const resolvedFull = resolveLspProjectRoot(appTsx, repoDir);
    assert.equal(resolvedFull?.root, repoDir, "installed workspace must coalesce to outermost workspace root");
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("7. 4 concurrent validateLspPaths server groups under JEITO_LSP_MAX_SERVERS=3 all succeed without shutting down and trim back to 3 once idle", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "prod-safety-concurrent-burst-")));
  const trackedPgids = new Set();
  const trackedPids = new Set();

  t.after(() => {
    forceCleanupTree(trackedPids, trackedPgids);
    rmSync(dir, { recursive: true, force: true });
  });

  // Slow-init fake LSP server so all 4 concurrent server groups overlap while busy.
  const slowServer = join(dir, "slow-burst-lsp.mjs");
  writeFileSync(slowServer, `
const send = msg => {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};
let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const len = Number(/content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1]);
    if (!Number.isSafeInteger(len) || buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: true } } });
      }, 250);
    } else if (msg.method === "textDocument/didOpen") {
      send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: msg.params.textDocument.uri, version: 1, diagnostics: [] } });
    } else if (msg.method === "textDocument/documentSymbol") {
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: [] });
      }, 150);
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`, "utf8");

  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "burst-test" }), "utf8");
  const servers = {};
  const paths = [];
  const serverIds = [];
  for (let i = 0; i < 4; i++) {
    const id = `burst-srv-${i}`;
    serverIds.push(id);
    servers[id] = {
      name: `Burst LSP ${i}`,
      extensions: [`.b${i}`],
      command: process.execPath,
      args: [slowServer],
      rootMarkers: ["package.json"],
    };
    const fp = join(dir, `file-${i}.b${i}`);
    writeFileSync(fp, `content ${i}\n`, "utf8");
    paths.push(fp);
  }
  writeFileSync(join(dir, ".pi", "lsp.json"), JSON.stringify({ servers }), "utf8");

  const childScript = `
import { validateLspPaths, shutdownLspValidation } from ${JSON.stringify(LSP_VALIDATION_URL)};
import { isWarm } from ${JSON.stringify(LSP_CLIENT_URL)};

const res = await validateLspPaths({ cwd: ${JSON.stringify(dir)}, paths: ${JSON.stringify(paths)}, deadlineMs: 15000 });
// Give idle overflow trim shutdowns a brief moment to settle.
await new Promise(r => setTimeout(r, 250));
const warmIds = ${JSON.stringify(serverIds)}.filter(id => isWarm(${JSON.stringify(dir)}, id));
process.stdout.write("__RPC__" + JSON.stringify({
  ready: true,
  files: res.files.map(f => ({ path: f.path, status: f.status, note: f.note })),
  warmCount: warmIds.length,
  warmIds,
}) + "\\n");
await shutdownLspValidation();
process.exit(0);
`;

  const host = spawnHarnessChild(childScript, { JEITO_LSP_MAX_SERVERS: "3" });
  trackedPids.add(host.child.pid);
  const reply = await host.nextMessage(20_000);
  assert.equal(reply.ready, true);
  for (const f of reply.files) {
    assert.equal(
      f.status,
      "clean",
      `expected concurrent validateLspPaths file ${f.path} to succeed without eviction, got status=${f.status} note=${f.note ?? ""}`,
    );
    assert.doesNotMatch(f.note ?? "", /shutting down/i, `file ${f.path} must never fail with shutting down`);
  }
  assert.equal(
    reply.warmCount,
    3,
    `expected pool to trim back to <=3 (specifically 3) warm servers once idle, got ${reply.warmCount} (${JSON.stringify(reply.warmIds)})`,
  );
});

test("8. NODE_OPTIONS (--require stdout-polluter, --inspect-brk=0, --inspect=0) does NOT break watchdog LSP initialization", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "prod-safety-node-options-")));
  const trackedPgids = new Set();
  const trackedPids = new Set();

  t.after(() => {
    forceCleanupTree(trackedPids, trackedPgids);
    rmSync(dir, { recursive: true, force: true });
  });

  // Preload that immediately writes raw non-newline bytes to stdout; if loaded by the outer Node
  // watchdog, it corrupts the very first JSON-RPC Content-Length header on the watchdog's stdout pipe.
  const polluterPath = join(dir, "stdout-polluter.cjs");
  writeFileSync(polluterPath, `process.stdout.write("WATCHDOG_STDOUT_POLLUTED_NO_NEWLINE");\n`, "utf8");

  // Non-Node LSP server (Python 3) that also captures the inner child's env to verify NODE_OPTIONS restoration.
  const envDumpPath = join(dir, "inner-env.json");
  const pyServer = join(dir, "py-lsp.py");
  writeFileSync(pyServer, `import json, os, sys

with open(${JSON.stringify(envDumpPath)}, "w", encoding="utf-8") as f:
    json.dump({
        "nodeOptions": os.environ.get("NODE_OPTIONS"),
        "hasOrigMarker": "JEITO_LSP_ORIG_NODE_OPTIONS" in os.environ,
    }, f)

stdin = sys.stdin.buffer
stdout = sys.stdout.buffer

def send(msg):
    body = json.dumps(msg).encode("utf-8")
    stdout.write(f"Content-Length: {len(body)}\\r\\n\\r\\n".encode("ascii") + body)
    stdout.flush()

buf = b""
while True:
    chunk = os.read(stdin.fileno(), 65536)
    if not chunk:
        break
    buf += chunk
    while True:
        sep = buf.find(b"\\r\\n\\r\\n")
        if sep < 0:
            break
        hdr = buf[:sep].decode("ascii", errors="ignore")
        length = None
        for line in hdr.split("\\r\\n"):
            if line.lower().startswith("content-length:"):
                length = int(line.split(":", 1)[1].strip())
        if length is None or len(buf) < sep + 4 + length:
            break
        payload = buf[sep + 4 : sep + 4 + length]
        buf = buf[sep + 4 + length :]
        msg = json.loads(payload.decode("utf-8"))
        method = msg.get("method")
        if method == "initialize":
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {"textDocumentSync": 1, "documentSymbolProvider": True}}})
        elif method == "textDocument/didOpen":
            send({"jsonrpc": "2.0", "method": "textDocument/publishDiagnostics", "params": {"uri": msg["params"]["textDocument"]["uri"], "version": 1, "diagnostics": []}})
        elif method == "textDocument/documentSymbol":
            send({"jsonrpc": "2.0", "id": msg["id"], "result": []})
        elif method == "shutdown":
            send({"jsonrpc": "2.0", "id": msg["id"], "result": None})
        elif method == "exit":
            sys.exit(0)
`, "utf8");

  // Node-based fake LSP server for --inspect=0 test.
  const nodeServer = join(dir, "node-lsp.mjs");
  writeFileSync(nodeServer, `
const send = msg => {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};
let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const len = Number(/content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1]);
    if (!Number.isSafeInteger(len) || buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: true } } });
    else if (msg.method === "textDocument/didOpen") send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: msg.params.textDocument.uri, version: 1, diagnostics: [] } });
    else if (msg.method === "textDocument/documentSymbol") send({ jsonrpc: "2.0", id: msg.id, result: [] });
    else if (msg.method === "shutdown") send({ jsonrpc: "2.0", id: msg.id, result: null });
    else if (msg.method === "exit") process.exit(0);
  }
});
`, "utf8");

  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "node-opts-test" }), "utf8");
  writeFileSync(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "py-opt-test": { name: "Py Opt Test", extensions: [".nopt"], command: "python3", args: [pyServer], rootMarkers: ["package.json"] },
      "node-opt-test": { name: "Node Opt Test", extensions: [".nnode"], command: process.execPath, args: [nodeServer], rootMarkers: ["package.json"] },
    },
  }), "utf8");

  const pyFile = join(dir, "sample.nopt");
  const nodeFile = join(dir, "sample.nnode");
  writeFileSync(pyFile, "ok\n", "utf8");
  writeFileSync(nodeFile, "ok\n", "utf8");

  const childScript = `
import { readFileSync } from "node:fs";
import { validateLspPaths, shutdownLspValidation } from ${JSON.stringify(LSP_VALIDATION_URL)};

const results = {};

// Case A: NODE_OPTIONS="--require=<stdout-polluter>" must not pollute the outer Node watchdog.
process.env.NODE_OPTIONS = ${JSON.stringify(`--require=${polluterPath}`)};
const resRequire = await validateLspPaths({ cwd: ${JSON.stringify(dir)}, paths: [${JSON.stringify(pyFile)}], deadlineMs: 4000 });
results.requireStatus = resRequire.files[0]?.status;
results.requireNote = resRequire.files[0]?.note;
results.innerEnv = JSON.parse(readFileSync(${JSON.stringify(envDumpPath)}, "utf8"));
await shutdownLspValidation();

// Case B: NODE_OPTIONS="--inspect-brk=0" must not pause the outer Node watchdog.
process.env.NODE_OPTIONS = "--inspect-brk=0";
const resInspectBrk = await validateLspPaths({ cwd: ${JSON.stringify(dir)}, paths: [${JSON.stringify(pyFile)}], deadlineMs: 4000 });
results.inspectBrkStatus = resInspectBrk.files[0]?.status;
results.inspectBrkNote = resInspectBrk.files[0]?.note;
await shutdownLspValidation();

// Case C: NODE_OPTIONS="--inspect=0" must not break Node LSP watchdog initialization.
process.env.NODE_OPTIONS = "--inspect=0";
const resInspect = await validateLspPaths({ cwd: ${JSON.stringify(dir)}, paths: [${JSON.stringify(nodeFile)}], deadlineMs: 5000 });
results.inspectStatus = resInspect.files[0]?.status;
results.inspectNote = resInspect.files[0]?.note;
await shutdownLspValidation();

process.stdout.write("__RPC__" + JSON.stringify({ ready: true, ...results }) + "\\n");
process.exit(0);
`;

  const host = spawnHarnessChild(childScript);
  trackedPids.add(host.child.pid);
  const reply = await host.nextMessage(20_000);
  assert.equal(reply.ready, true);
  assert.equal(reply.requireStatus, "clean", `NODE_OPTIONS=--require polluter broke watchdog init: ${reply.requireNote ?? ""}`);
  assert.equal(reply.innerEnv.nodeOptions, `--require=${polluterPath}`, "watchdog must restore original NODE_OPTIONS for inner server");
  assert.equal(reply.innerEnv.hasOrigMarker, false, "watchdog must strip internal JEITO_LSP_ORIG_NODE_OPTIONS before spawning inner server");
  assert.equal(reply.inspectBrkStatus, "clean", `NODE_OPTIONS=--inspect-brk=0 hung watchdog init: ${reply.inspectBrkNote ?? ""}`);
  assert.equal(reply.inspectStatus, "clean", `NODE_OPTIONS=--inspect=0 broke watchdog init: ${reply.inspectNote ?? ""}`);
});

test("9. queryWarm and peekDiagnostics stay protected from idle reaper and LRU eviction across async readFile", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "prod-safety-readfile-guard-")));
  const trackedPgids = new Set();
  const trackedPids = new Set();

  t.after(() => {
    forceCleanupTree(trackedPids, trackedPgids);
    rmSync(dir, { recursive: true, force: true });
  });

  const fakeServer = join(dir, "pull-hover-lsp.mjs");
  writeFileSync(fakeServer, `
const send = msg => {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};
let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const len = Number(/content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1]);
    if (!Number.isSafeInteger(len) || buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          capabilities: {
            textDocumentSync: 1,
            hoverProvider: true,
            diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false },
          },
        },
      });
    } else if (msg.method === "textDocument/hover") {
      send({ jsonrpc: "2.0", id: msg.id, result: { contents: "hover-ok" } });
    } else if (msg.method === "textDocument/diagnostic") {
      send({ jsonrpc: "2.0", id: msg.id, result: { kind: "full", items: [{ severity: 1, message: "peek-ok" }] } });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`, "utf8");

  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "readfile-guard-test" }), "utf8");
  writeFileSync(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "guard-main": { name: "Guard Main LSP", extensions: [".gmain"], command: process.execPath, args: [fakeServer], rootMarkers: ["package.json"] },
      "guard-other": { name: "Guard Other LSP", extensions: [".gother"], command: process.execPath, args: [fakeServer], rootMarkers: ["package.json"] },
    },
  }), "utf8");

  const seedFile = join(dir, "seed.gmain");
  const otherFile = join(dir, "other.gother");
  const slowHoverFifo = join(dir, "slow-hover.gmain");
  const slowPeekFifo = join(dir, "slow-peek.gmain");
  writeFileSync(seedFile, "seed\n", "utf8");
  writeFileSync(otherFile, "other\n", "utf8");
  // Real POSIX FIFOs hold fs/promises.readFile suspended deterministically before any RPC is dispatched.
  execFileSync("mkfifo", [slowHoverFifo, slowPeekFifo]);

  const childScript = `
import { writeFile } from "node:fs/promises";
import { initLSPConfig, getLSPService, isWarm, queryWarmHover, peekWarmFileDiagnostics } from ${JSON.stringify(LSP_CLIENT_URL)};

await initLSPConfig(${JSON.stringify(dir)});
const svc = getLSPService();

// 1. Warm guard-main server.
await svc.touchFile(${JSON.stringify(seedFile)}, "seed\\n", { settleMs: 10 });
const warmInitial = isWarm(${JSON.stringify(dir)}, "guard-main");

// 2. Start queryWarmHover on slowHoverFifo so it suspends at await readFile() before any RPC is sent.
const hoverPromise = queryWarmHover(${JSON.stringify(slowHoverFifo)}, 0, 0, { root: ${JSON.stringify(dir)}, timeoutMs: 5000 });
// Wait > JEITO_LSP_IDLE_MS (250ms) AND apply LRU pressure with JEITO_LSP_MAX_SERVERS=1 via guard-other.
await new Promise(r => setTimeout(r, 400));
await svc.touchFile(${JSON.stringify(otherFile)}, "other\\n", { settleMs: 10 });
const warmDuringHoverRead = isWarm(${JSON.stringify(dir)}, "guard-main");
// Release FIFO so readFile resolves and hover RPC completes.
await writeFile(${JSON.stringify(slowHoverFifo)}, "export const h = 1;\\n", "utf8");
const hoverRes = await hoverPromise;

// Re-warm guard-main if trimmed after hover finished, then test peekDiagnostics across async readFile.
if (!isWarm(${JSON.stringify(dir)}, "guard-main")) {
  await svc.touchFile(${JSON.stringify(seedFile)}, "seed\\n", { settleMs: 10 });
}
const peekPromise = peekWarmFileDiagnostics(${JSON.stringify(slowPeekFifo)}, { root: ${JSON.stringify(dir)}, deadlineMs: 5000 });
await new Promise(r => setTimeout(r, 400));
await svc.touchFile(${JSON.stringify(otherFile)}, "other\\n", { settleMs: 10 });
const warmDuringPeekRead = isWarm(${JSON.stringify(dir)}, "guard-main");
await writeFile(${JSON.stringify(slowPeekFifo)}, "export const p = 1;\\n", "utf8");
const peekRes = await peekPromise;

process.stdout.write("__RPC__" + JSON.stringify({
  ready: true,
  warmInitial,
  warmDuringHoverRead,
  hoverRes,
  warmDuringPeekRead,
  peekRes,
}) + "\\n");
await svc.shutdown();
process.exit(0);
`;

  const host = spawnHarnessChild(childScript, { JEITO_LSP_IDLE_MS: "250", JEITO_LSP_MAX_SERVERS: "1" });
  trackedPids.add(host.child.pid);
  const reply = await host.nextMessage(20_000);
  assert.equal(reply.ready, true);
  assert.equal(reply.warmInitial, true);
  assert.equal(reply.warmDuringHoverRead, true, "queryWarm must stay protected from idle/LRU eviction while awaiting readFile");
  assert.deepEqual(reply.hoverRes, { contents: "hover-ok" }, "queryWarm must return real hover payload after slow readFile");
  assert.equal(reply.warmDuringPeekRead, true, "peekDiagnostics must stay protected from idle/LRU eviction while awaiting readFile");
  assert.deepEqual(reply.peekRes, [{ severity: 1, message: "peek-ok" }], "peekDiagnostics must return real diagnostics after slow readFile");
});

test("10. Workspace root with node_modules/typescript where ONLY frontend/node_modules/.bin/typescript-language-server exists keeps frontend/ root and initializes cleanly", async (t) => {
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "prod-safety-local-bin-root-")));
  const restrictedBinDir = realpathSync(mkdtempSync(join(tmpdir(), "prod-safety-restricted-bin-")));
  const trackedPgids = new Set();
  const trackedPids = new Set();

  t.after(() => {
    forceCleanupTree(trackedPids, trackedPgids);
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(restrictedBinDir, { recursive: true, force: true });
  });

  // Symlink ONLY node into restrictedBinDir so PATH has no global typescript-language-server.
  symlinkSync(process.execPath, join(restrictedBinDir, "node"));

  mkdirSync(join(repoDir, ".git"), { recursive: true });
  mkdirSync(join(repoDir, "node_modules", "typescript"), { recursive: true });
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "mono-local-bin", workspaces: ["frontend"] }), "utf8");

  const frontendDir = join(repoDir, "frontend");
  mkdirSync(join(frontendDir, "src"), { recursive: true });
  mkdirSync(join(frontendDir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(frontendDir, "package.json"), JSON.stringify({ name: "frontend-app" }), "utf8");
  writeFileSync(join(frontendDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true } }), "utf8");
  const appTsx = join(frontendDir, "src", "App.tsx");
  writeFileSync(appTsx, "export const App = () => 1;\n", "utf8");

  const initLogPath = join(repoDir, "tsls-init.json");
  const localTsls = join(frontendDir, "node_modules", ".bin", "typescript-language-server");
  writeFileSync(localTsls, `#!/usr/bin/env node
const fs = require("node:fs");
const send = msg => {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};
let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const len = Number(/content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"))?.[1]);
    if (!Number.isSafeInteger(len) || buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      fs.writeFileSync(${JSON.stringify(initLogPath)}, JSON.stringify({ cwd: process.cwd(), rootPath: msg.params?.rootPath ?? null }));
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: true } } });
    } else if (msg.method === "textDocument/didOpen") {
      send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: msg.params.textDocument.uri, version: 1, diagnostics: [] } });
    } else if (msg.method === "textDocument/documentSymbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: [] });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`, "utf8");
  chmodSync(localTsls, 0o755);

  // Check both with normal PATH (global typescript-language-server may exist) AND with restricted PATH (only local .bin resolves).
  const { resolveLspProjectRoot } = await import(LSP_CLIENT_URL);
  const resolvedNormalPath = resolveLspProjectRoot(appTsx, repoDir);
  assert.equal(
    resolvedNormalPath?.root,
    frontendDir,
    "workspace root lacking node_modules/.bin/typescript-language-server must keep frontend/ root when frontend has local .bin",
  );

  const childScript = `
import { readFileSync } from "node:fs";
import { resolveLspProjectRoot, isWarm } from ${JSON.stringify(LSP_CLIENT_URL)};
import { validateLspPaths, shutdownLspValidation } from ${JSON.stringify(LSP_VALIDATION_URL)};

const resolved = resolveLspProjectRoot(${JSON.stringify(appTsx)}, ${JSON.stringify(repoDir)});
const res = await validateLspPaths({ cwd: ${JSON.stringify(repoDir)}, paths: [${JSON.stringify(appTsx)}], deadlineMs: 10000 });
const warmFrontend = isWarm(${JSON.stringify(frontendDir)}, "typescript");
let initLog = null;
try { initLog = JSON.parse(readFileSync(${JSON.stringify(initLogPath)}, "utf8")); } catch {}
await shutdownLspValidation();
process.stdout.write("__RPC__" + JSON.stringify({
  ready: true,
  resolvedRoot: resolved?.root ?? null,
  status: res.files[0]?.status,
  note: res.files[0]?.note,
  warmFrontend,
  initLog,
}) + "\\n");
process.exit(0);
`;

  const host = spawnHarnessChild(childScript, { PATH: `${restrictedBinDir}:/usr/bin:/bin` });
  trackedPids.add(host.child.pid);
  const reply = await host.nextMessage(20_000);
  assert.equal(reply.ready, true);
  assert.equal(reply.resolvedRoot, frontendDir, "restricted PATH must resolve frontend/ root where local .bin binary exists");
  assert.equal(reply.status, "clean", `expected frontend local typescript-language-server to initialize cleanly, got status=${reply.status} note=${reply.note ?? ""}`);
  assert.equal(reply.warmFrontend, true, "expected frontend/ TS server to be warm");
  assert.equal(reply.initLog?.cwd, frontendDir, "expected server cwd to be frontend/ root");
});
