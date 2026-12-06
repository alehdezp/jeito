import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCodemodeAdapter, registerShellBridgeOps } from "./codemode-adapter.ts";
import { createTomlCstDocument } from "./v8-config-cst.ts";
import { runLabBisect } from "./v8-lab-ops.ts";
import { createPatchFactory, patchOverlayRegistry } from "./v8-patch-object.ts";
import { V8ReplClient } from "./v8-repl-client.ts";
import { runGlobalSql, runSqlOnResult } from "./v8-sql-engine.ts";
import { applySafeTwinOverlayEntry, runShellWithGroupTimeout } from "./v8-trace-engine.ts";
import { getOrCreateLabWorkspace, resetLab } from "./lab-workspace.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createV8Harness(cwd, sessionDir, extraToolExec) {
  const readCalls = [];
  const editCalls = [];
  const writeCalls = [];
  registerShellBridgeOps({ fallbackSessionKey: `w25b-${Date.now()}` });
  const replClients = [];

  const native = {
    name: "codemode",
    label: "codemode",
    description: "native",
    parameters: { type: "object", properties: { code: { type: "string" } } },
    async execute() {
      return { content: [{ type: "text", text: "quickjs" }], details: {} };
    },
  };
  const session = {
    async executeCodemode(_opts, _sig, fn) {
      return await fn(new AbortController().signal, () => {});
    },
    saveCodemodeCell() {},
  };
  const adapter = createCodemodeAdapter(native, session, {
    storeBaseDir: sessionDir,
    fallbackSessionKey: `w25b-sess-${Date.now()}`,
    getReplClient(_ctx, opts) {
      let existing = replClients.find((c) => c.__key === opts.cwd);
      if (!existing) {
        existing = new V8ReplClient({ cwd: opts.cwd, sessionDir });
        existing.__key = opts.cwd;
        replClients.push(existing);
      }
      return existing;
    },
  });

  const ctx = {
    cwd,
    toolCallId: `tc-${Math.random().toString(36).slice(2, 8)}`,
    tools: [
      { name: "read" },
      { name: "edit" },
      { name: "write" },
      { name: "bash" },
      { name: "lsp_validate" },
      { name: "codemode" },
    ],
    sessionManager: {
      getSessionId: () => `w25b-sid-${cwd}`,
      getBranch: () => [],
    },
    retainToolCalls: () => ({
      signal: new AbortController().signal,
      release: async () => {},
      collectUnreported: (u) => ({ usage: u }),
    }),
    async executeTool(name, args) {
      if (extraToolExec) {
        const custom = await extraToolExec(name, args);
        if (custom !== undefined) return custom;
      }
      if (name === "read") {
        readCalls.push(args);
        const rawPath = String(args?.path ?? "");
        const bare = rawPath.split(":")[0];
        const abs = join(cwd, bare);
        if (!existsSync(abs)) {
          return {
            isError: true,
            result: {
              content: [{ type: "text", text: `ENOENT: ${bare}` }],
              structuredContent: { ok: false, error: `ENOENT: ${bare}` },
              details: {},
              isError: true,
            },
          };
        }
        const isBinary = /\.(?:db|sqlite|sqlite3)$/i.test(bare);
        if (isBinary) {
          return {
            isError: false,
            result: {
              content: [{ type: "text", text: `[${bare}#BIN00001] (binary SQLite database)` }],
              structuredContent: { ok: true, path: bare, hash: "BIN00001", status: "binary", text: "(binary)" },
              details: { hash: "BIN00001" },
            },
          };
        }
        const rawText = readFileSync(abs, "utf8");
        return {
          isError: false,
          result: {
            content: [{ type: "text", text: `[${bare}#ABCD1234]\n${rawText}` }],
            structuredContent: { ok: true, path: bare, hash: "ABCD1234", rawText, text: rawText },
            details: { hash: "ABCD1234" },
          },
        };
      }
      if (name === "write") {
        writeCalls.push(args);
        const abs = join(cwd, String(args?.path ?? ""));
        writeFileSync(abs, String(args?.content ?? ""), "utf8");
        return {
          isError: false,
          result: {
            content: [{ type: "text", text: `wrote ${args?.path}` }],
            structuredContent: { ok: true, path: args?.path, hash: "W1234567" },
            details: {},
          },
        };
      }
      if (name === "edit") {
        editCalls.push(args);
        return {
          isError: false,
          result: {
            content: [{ type: "text", text: "edit ok" }],
            structuredContent: { ok: true, status: "success", files: [] },
            details: {},
          },
        };
      }
      return {
        isError: false,
        result: { content: [{ type: "text", text: "{}" }], structuredContent: { ok: true }, details: {} },
      };
    },
  };

  const dispose = async () => {
    for (const c of replClients) {
      try { await c.dispose(); } catch {}
    }
    replClients.length = 0;
  };
  return { adapter, ctx, readCalls, editCalls, writeCalls, dispose };
}

async function runV8(adapter, ctx, id, code) {
  return await adapter.execute(id, { code, interpreter: "v8" }, undefined, undefined, ctx);
}

// ============================================================================
// 1. Stale-Base Conflict Detection (`p.commit()` + `.yaml().save()`) + LRU Cap
// ============================================================================
test("Wave 2.5B #1: p.commit() & .yaml().save() refuse concurrent edits unless { force: true }, and patchOverlayRegistry caps at <= 64", async (t) => {
  const work = makeTempDir("jeito-w25b-stale-");
  const sessionDir = makeTempDir("jeito-w25b-stale-sess-");
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  // 1a. LiveV8Patch direct conflict detection (existing file + concurrent new file + force: true)
  const targetFile = join(work, "src.ts");
  writeFileSync(targetFile, "export const a = 1;\nexport const b = 2;\n", "utf8");

  const factory = createPatchFactory({
    getCwd: () => work,
    isReadOnly: () => false,
    isSecretPath: () => false,
    invokeHostTool: async (tool, args) => {
      if (tool === "fs.writeBatchAtomic") {
        const payload = Array.isArray(args) ? args[0] : args;
        for (const ed of payload.edits ?? []) {
          writeFileSync(join(work, ed.path), ed.after, "utf8");
        }
        return { ok: true, files: (payload.edits ?? []).map((e) => ({ path: e.path, status: "edited" })) };
      }
      if (tool === "write") {
        writeFileSync(join(work, args.path), args.content, "utf8");
        return { ok: true, path: args.path };
      }
      throw new Error(`not registered: ${tool}`);
    },
    importInPatch: async () => ({}),
  });

  const p = factory("stale-test");
  await p.replaceFile("src.ts", "export const a = 10;\nexport const b = 2;\n");

  // Simulate concurrent edit to another line in src.ts on disk before commit!
  writeFileSync(targetFile, "export const a = 1;\nexport const b = 999;\n", "utf8");

  await assert.rejects(
    () => p.commit(),
    (err) => {
      assert.match(err.message, /stale base|concurrent edit/i);
      assert.equal(err.conflict, true);
      return true;
    },
    "p.commit() must refuse concurrent edit without { force: true }",
  );
  // Real file must remain untouched!
  assert.equal(readFileSync(targetFile, "utf8"), "export const a = 1;\nexport const b = 999;\n");

  // With { force: true }, commit succeeds cleanly
  const forcedRes = await p.commit({ force: true });
  assert.equal(forcedRes.ok, true);
  assert.equal(readFileSync(targetFile, "utf8"), "export const a = 10;\nexport const b = 2;\n");

  // Concurrent creation of a new file is also refused unless { force: true }
  const pNew = factory("new-file-conflict");
  await pNew.replaceFile("fresh.ts", "export const x = 1;\n");
  writeFileSync(join(work, "fresh.ts"), "export const x = 42;\n", "utf8");
  await assert.rejects(
    () => pNew.commit(),
    /already exists|concurrent creation/i,
    "p.commit() must refuse creating a file that appeared concurrently",
  );
  assert.equal(readFileSync(join(work, "fresh.ts"), "utf8"), "export const x = 42;\n");
  await pNew.commit({ force: true });
  assert.equal(readFileSync(join(work, "fresh.ts"), "utf8"), "export const x = 1;\n");

  // 1b. patchOverlayRegistry LRU cap <= 64
  for (let i = 0; i < 80; i++) {
    factory(`lru-${i}`);
  }
  assert.ok(
    patchOverlayRegistry.size <= 64,
    `patchOverlayRegistry must stay <= 64 entries, got ${patchOverlayRegistry.size}`,
  );

  // 1c. End-to-end `.yaml().save()` inside V8 REPL detects concurrent edit & honors { force: true }
  const yamlPath = join(work, "config.yaml");
  writeFileSync(yamlPath, "# keep comment\nreplicas: 2\nregion: us-east\n", "utf8");
  const { adapter, ctx, dispose } = createV8Harness(work, sessionDir);
  t.after(dispose);

  const r1 = await runV8(
    adapter,
    ctx,
    "w25b-yaml-1",
    `
const doc = (await read("config.yaml")).yaml();
doc.set("replicas", 5);
return { original: doc.originalText, pending: doc.toString() };
`,
  );
  assert.equal(r1.isError, false, r1.content[0].text);

  // Concurrent external edit to config.yaml between read and save!
  writeFileSync(yamlPath, "# keep comment\nreplicas: 2\nregion: eu-west\n", "utf8");

  const r2 = await runV8(
    adapter,
    ctx,
    "w25b-yaml-2",
    `
let conflictErr = null;
try {
  await doc.save();
} catch (e) {
  conflictErr = e.message;
}
const afterRefusal = readFileSync("config.yaml", "utf8");
const forced = await doc.save({ force: true });
const afterForce = readFileSync("config.yaml", "utf8");
// Second sequential save after successful save must NOT falsely trigger conflict!
doc.set("replicas", 7);
const secondSave = await doc.save();
return { conflictErr, afterRefusal, forcedOk: forced.ok, afterForce, secondSaveOk: secondSave.ok };
`,
  );
  assert.equal(r2.isError, false, r2.content[0].text);
  const out = r2.structuredContent.value;
  assert.match(String(out.conflictErr), /stale base|concurrent edit/i);
  assert.match(out.afterRefusal, /region: eu-west/, "refused save must not clobber concurrent edit");
  assert.equal(out.forcedOk, true);
  assert.match(out.afterForce, /replicas: 5/);
  assert.match(out.afterForce, /# keep comment/);
  assert.equal(out.secondSaveOk, true);
  assert.match(readFileSync(yamlPath, "utf8"), /replicas: 7/);
});

// ============================================================================
// 2. TOML `[[array_of_tables]]` Indexed `.set("bin.0.name", ...)` vs `bin.1.name`
// ============================================================================
test("Wave 2.5B #2: TOML [[bin]] indexed .set('bin.0.name') vs 'bin.1.name', key insert, delete, and nested [[products.variants]] preserve all comments", () => {
  const rawToml = [
    "# Cargo manifest header",
    "[package]",
    'name = "demo"',
    "",
    "# First binary",
    "[[bin]]",
    'name = "alpha" # primary CLI',
    'path = "src/alpha.rs"',
    "",
    "# Second binary",
    "[[bin]]",
    'name = "beta" # secondary worker',
    'path = "src/beta.rs"',
    "doc = false",
    "",
    "[[products]]",
    'name = "hammer"',
    "[[products.variants]]",
    'sku = "h-1"',
    "[[products.variants]]",
    'sku = "h-2"',
    "",
  ].join("\n");

  const doc = createTomlCstDocument(rawToml);
  assert.equal(doc.get("bin.0.name"), "alpha");
  assert.equal(doc.get("bin.1.name"), "beta");
  assert.equal(doc.get("products.0.variants.1.sku"), "h-2");

  doc.set("bin.0.name", "alpha-cli");
  doc.set("bin.1.name", "beta-worker");
  doc.set("bin.0.edition", "2024");
  doc.delete("bin.1.doc");
  doc.set("products.0.variants.1.sku", "h-2-pro");

  const next = doc.toString();
  assert.equal(doc.get("bin.0.name"), "alpha-cli");
  assert.equal(doc.get("bin.1.name"), "beta-worker");
  assert.equal(doc.get("bin.0.edition"), "2024");
  assert.equal(doc.get("bin.1.edition"), undefined);
  assert.equal(doc.get("bin.1.doc"), undefined);
  assert.equal(doc.get("products.0.variants.0.sku"), "h-1");
  assert.equal(doc.get("products.0.variants.1.sku"), "h-2-pro");

  // All operational comments preserved verbatim!
  assert.match(next, /# Cargo manifest header/);
  assert.match(next, /# First binary/);
  assert.match(next, /name = "alpha-cli" # primary CLI/);
  assert.match(next, /# Second binary/);
  assert.match(next, /name = "beta-worker" # secondary worker/);
});

// ============================================================================
// 3. `?rev=@lab` ESM Cache Busting + `/tmp` Symlink `?rev=HEAD` on Deleted Files
// ============================================================================
test("Wave 2.5B #3: ?rev=@lab busts ESM cache on edit AND import('./deleted.ts?rev=HEAD') works under /tmp symlink", async (t) => {
  // Deliberately create repo under literal `/tmp/...` (symlink to `/private/tmp` on macOS!)
  const repoParent = existsSync("/tmp") ? "/tmp" : tmpdir();
  const repoDir = mkdtempSync(join(repoParent, "jeito-w25b-world-"));
  const sessionDir = makeTempDir("jeito-w25b-world-sess-");
  const labSessionId = `w25b-lab-${Date.now()}`;
  let repl;
  t.after(async () => {
    try { await repl?.close(); } catch {}
    try { resetLab({ baseCwd: repoDir, sessionId: labSessionId, branch: "default" }); } catch {}
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  writeFileSync(join(repoDir, "calc.ts"), "export const version = 1;\nexport function compute(x: number) { return x + version; }\n", "utf8");
  writeFileSync(join(repoDir, "deleted.ts"), "export const ghost = 'from-HEAD-42';\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  // Delete `deleted.ts` on disk so it ONLY exists in git HEAD!
  rmSync(join(repoDir, "deleted.ts"), { force: true });
  assert.equal(existsSync(join(repoDir, "deleted.ts")), false);

  // Create @lab workspace and edit calc.ts inside @lab
  const lab = getOrCreateLabWorkspace(repoDir, labSessionId, "default");
  writeFileSync(join(lab.labRoot, "calc.ts"), "export const version = 100;\nexport function compute(x: number) { return x + version; }\n", "utf8");

  repl = new V8ReplClient({
    cwd: repoDir,
    sessionDir,
  });
  repl.setToolHandler(async (tool) => {
    if (tool === "lab.list") {
      return { ok: true, value: { labs: [{ branch: "default", labRoot: lab.labRoot }] } };
    }
    return { ok: false, error: `unhandled ${tool}` };
  });

  // First import of ?rev=@lab and deleted.ts?rev=HEAD
  const e1 = await repl.eval(`
    const labMod1 = await import("./calc.ts?rev=@lab");
    const headDeleted = await import("./deleted.ts?rev=HEAD");
    return { v1: labMod1.compute(5), ghost: headDeleted.ghost };
  `, { cwd: repoDir, sessionSnapshot: { labRoots: { default: lab.labRoot } } });
  assert.equal(e1.ok, true, e1.stack || e1.error);
  assert.equal(e1.value.v1, 105);
  assert.equal(e1.value.ghost, "from-HEAD-42");

  // Now edit calc.ts INSIDE @lab -> next import("./calc.ts?rev=@lab") MUST bust ESM cache immediately!
  writeFileSync(join(lab.labRoot, "calc.ts"), "export const version = 200;\nexport function compute(x: number) { return x + version; }\n", "utf8");

  const e2 = await repl.eval(`
    const labMod2 = await import("./calc.ts?rev=@lab");
    return { v2: labMod2.compute(5) };
  `, { cwd: repoDir, sessionSnapshot: { labRoots: { default: lab.labRoot } } });
  assert.equal(e2.ok, true, e2.stack || e2.error);
  assert.equal(e2.value.v2, 205, "re-importing ?rev=@lab after editing @lab must immediately return fresh v2");
});

// ============================================================================
// 4. Temp Twin Symlink Safety, Process-Group Timeout Cleanup, & Bounded maxProbes
// ============================================================================
test("Wave 2.5B #4: twin overlay never corrupts symlinked node_modules, timed-out spawns kill grandchild process groups, and runLabBisect enforces maxProbes", async (t) => {
  const work = makeTempDir("jeito-w25b-twin-");
  const twinDir = makeTempDir("jeito-w25b-twin-dir-");
  const siblingEvilDir = `${twinDir}evil`;
  const bisectRepo = makeTempDir("jeito-w25b-bisect-");
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(twinDir, { recursive: true, force: true });
    rmSync(siblingEvilDir, { recursive: true, force: true });
    rmSync(bisectRepo, { recursive: true, force: true });
  });

  // 4a. Twin overlay touching node_modules/pkg/index.js must de-symlink and NEVER mutate real node_modules
  const realNmPkg = join(work, "node_modules", "pkg");
  const realNmOther = join(work, "node_modules", "other");
  mkdirSync(realNmPkg, { recursive: true });
  mkdirSync(realNmOther, { recursive: true });
  writeFileSync(join(realNmPkg, "index.js"), "module.exports = 'REAL';\n", "utf8");
  writeFileSync(join(realNmOther, "index.js"), "module.exports = 'OTHER';\n", "utf8");
  symlinkSync(join(work, "node_modules"), join(twinDir, "node_modules"), "dir");

  const okWrite = applySafeTwinOverlayEntry(twinDir, "node_modules/pkg/index.js", "module.exports = 'TWIN';\n");
  assert.equal(okWrite, true);
  assert.equal(readFileSync(join(twinDir, "node_modules", "pkg", "index.js"), "utf8"), "module.exports = 'TWIN';\n");
  assert.equal(readFileSync(join(realNmPkg, "index.js"), "utf8"), "module.exports = 'REAL';\n", "real node_modules MUST be untouched!");
  assert.equal(lstatSync(join(twinDir, "node_modules")).isSymbolicLink(), false, "twin node_modules parent must be materialized as real dir");
  assert.equal(readFileSync(join(twinDir, "node_modules", "other", "index.js"), "utf8"), "module.exports = 'OTHER';\n", "untouched sibling packages remain resolvable");

  // Prefix-collision escape (`../<twinBasename>evil/pwn.js`) MUST be rejected!
  mkdirSync(siblingEvilDir, { recursive: true });
  const escaped = applySafeTwinOverlayEntry(twinDir, `../${siblingEvilDir.split("/").pop()}/pwn.js`, "evil");
  assert.equal(escaped, false);
  assert.equal(existsSync(join(siblingEvilDir, "pwn.js")), false);

  // 4b. Process-group timeout kills grandchild process cleanly (zero orphans!)
  const pidFile = join(work, "grandchild.pid");
  const timedRes = await runShellWithGroupTimeout({
    command: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
    cwd: work,
    timeoutMs: 200,
  });
  assert.equal(timedRes.ok, false);
  assert.equal(timedRes.timedOut, true);
  await new Promise((r) => setTimeout(r, 350));
  if (existsSync(pidFile)) {
    const gcPid = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(gcPid) && gcPid > 0) {
      let alive = true;
      try {
        process.kill(gcPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `grandchild PID ${gcPid} must be terminated when process group times out`);
    }
  }

  // 4c. Bounded maxProbes in runLabBisect
  const linesGood = Array.from({ length: 10 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  const linesBad = Array.from({ length: 10 }, (_, i) => `export const v${i} = ${i + 100};`).join("\n") + "\n";
  writeFileSync(join(bisectRepo, "vals.mjs"), linesGood, "utf8");
  execFileSync("git", ["init", "-q"], { cwd: bisectRepo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: bisectRepo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: bisectRepo });
  execFileSync("git", ["add", "."], { cwd: bisectRepo });
  execFileSync("git", ["commit", "-q", "-m", "good"], { cwd: bisectRepo });

  // Create 8 separate non-adjacent hunk changes so ddmin would take >4 probes without cap
  const separateGood = Array.from({ length: 24 }, (_, i) => `export const k${i} = ${i};`).join("\n") + "\n";
  writeFileSync(join(bisectRepo, "vals.mjs"), separateGood, "utf8");
  execFileSync("git", ["add", "."], { cwd: bisectRepo });
  execFileSync("git", ["commit", "-q", "-m", "baseline-24"], { cwd: bisectRepo });

  const separateBad = Array.from({ length: 24 }, (_, i) =>
    i % 3 === 0 ? `export const k${i} = ${i + 500};` : `export const k${i} = ${i};`,
  ).join("\n") + "\n";
  writeFileSync(join(bisectRepo, "vals.mjs"), separateBad, "utf8");

  const bisectRes = await runLabBisect({
    baseCwd: bisectRepo,
    sessionId: `w25b-bisect-${Date.now()}`,
    good: "HEAD",
    bad: "current",
    check: `node -e "import('./vals.mjs').then(m => { if (m.k12 >= 500 && m.k18 >= 500) process.exit(1); })"`,
    maxProbes: 4,
  });
  assert.equal(bisectRes.ok, true);
  assert.ok(bisectRes.probesRun <= 4, `expected probesRun <= 4, got ${bisectRes.probesRun}`);
  assert.equal(bisectRes.maxProbes, 4);
  assert.equal(bisectRes.budgetExhausted, true);
});

// ============================================================================
// 5. `sql()` Direct SQLite `.db`/`.sqlite` Querying (Wide Open: EXPLAIN, PRAGMA, ATTACH, TEMP)
// ============================================================================
test("Wave 2.5B #5: sql() directly queries .sqlite/.db files with EXPLAIN QUERY PLAN, PRAGMA table_info, ATTACH DATABASE, and CREATE TEMP TABLE wide-open", (t) => {
  const work = makeTempDir("jeito-w25b-sql-");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  mkdirSync(join(work, "data"), { recursive: true });
  const dbPath = join(work, "data", "events.db");
  const w = new DatabaseSync(dbPath);
  w.exec(`
    CREATE TABLE events (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, created_at INTEGER NOT NULL, kind TEXT);
    INSERT INTO events (tenant_id, created_at, kind) VALUES
      ('acme', 100, 'login'),
      ('acme', 200, 'purchase'),
      ('beta', 150, 'login');
  `);
  w.close();

  const ctx = { cwd: work };

  // 5a. FROM 'data/events.db' with EXPLAIN QUERY PLAN + bind params
  const eqp1 = runGlobalSql(
    "EXPLAIN QUERY PLAN SELECT * FROM 'data/events.db' WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 10",
    ["acme"],
    undefined,
    ctx,
  );
  const details1 = eqp1.map((r) => String(r.detail)).join(" | ");
  assert.match(details1, /SCAN\s+(?:\w+\.)?events/i);
  assert.match(details1, /USE TEMP B-TREE FOR ORDER BY/i);

  // 5b. 2-arg sql("data/events.db", "PRAGMA table_info(events)")
  const cols = runGlobalSql("data/events.db", "PRAGMA table_info(events)", undefined, ctx);
  assert.deepEqual(
    cols.map((c) => c.name),
    ["id", "tenant_id", "created_at", "kind"],
  );

  // 5c. Multi-statement ATTACH DATABASE + EXPLAIN QUERY PLAN
  const eqpAttach = runGlobalSql(
    "ATTACH DATABASE 'data/events.db' AS db; EXPLAIN QUERY PLAN SELECT * FROM db.events WHERE tenant_id = 'acme' ORDER BY created_at DESC",
    undefined,
    undefined,
    ctx,
  );
  assert.match(eqpAttach.map((r) => String(r.detail)).join(" | "), /SCAN\s+(?:db\.)?events/i);

  // 5d. Multi-statement CREATE TEMP TABLE wide-open
  const tempRows = runGlobalSql(
    "CREATE TEMP TABLE scratch (n INT); INSERT INTO scratch VALUES (7), (35); SELECT SUM(n) AS total FROM scratch",
    undefined,
    undefined,
    ctx,
  );
  assert.equal(tempRows[0].total, 42);

  // 5e. `(await read("data/events.db")).sql(...)` envelope support
  const readEnvelope = { ok: true, path: "data/events.db", status: "binary", text: "(binary)" };
  const fromRead = runSqlOnResult(
    readEnvelope,
    "SELECT tenant_id, COUNT(*) AS cnt FROM events GROUP BY tenant_id ORDER BY cnt DESC",
    undefined,
    ctx,
  );
  assert.equal(fromRead[0].tenant_id, "acme");
  assert.equal(fromRead[0].cnt, 2);
});

// ============================================================================
// 6. [B2a] `subCallVerifyOk`, [B3] `probe.promote({ append: true })`, [B6] `fs.rm` + zero `[reuse: fs preloaded]`
// ============================================================================
test("Wave 2.5B #6: [B2a] subCallVerifyOk, [B3] probe.promote({ append: true }) import merge + hint, [B6] unrestricted fs.rm & 0 [reuse: fs preloaded] noise", async (t) => {
  const work = makeTempDir("jeito-w25b-b2b3b6-");
  const sessionDir = makeTempDir("jeito-w25b-b2b3b6-sess-");
  const outsideTmp = makeTempDir("jeito-w25b-outside-");
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
    rmSync(outsideTmp, { recursive: true, force: true });
  });

  writeFileSync(
    join(work, "math.mjs"),
    "export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a * b; }\n",
    "utf8",
  );
  writeFileSync(
    join(work, "math.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add } from "./math.mjs";',
      "",
      'test("add works", () => {',
      "  assert.equal(add(2, 3), 5);",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  const { adapter, ctx, dispose } = createV8Harness(work, sessionDir);
  t.after(dispose);

  // [B2a-1]: passing sh("node --test math.test.mjs") emits details.subCallVerifyOk = true
  const vShPass = await runV8(
    adapter,
    ctx,
    "b2a-sh-pass",
    'const r = await sh("node --test math.test.mjs"); return r.exitCode;',
  );
  assert.equal(vShPass.isError, false, vShPass.content[0].text);
  assert.equal(vShPass.details.subCallVerifyOk, true);

  // [B2a-2]: non-verification sh("echo ok") must NOT emit subCallVerifyOk
  const vShNonVerify = await runV8(
    adapter,
    ctx,
    "b2a-sh-echo",
    'const r = await sh("echo ok"); return r.exitCode;',
  );
  assert.equal(vShNonVerify.isError, false);
  assert.equal(vShNonVerify.details.subCallVerifyOk, undefined);

  // [B2a-3]: passing sh("node --test") FOLLOWED BY write() resets subCallVerifyOk!
  const vShThenMutate = await runV8(
    adapter,
    ctx,
    "b2a-sh-then-write",
    `
await sh("node --test math.test.mjs");
await write("scratch.txt", "changed");
return "done";
`,
  );
  assert.equal(vShThenMutate.isError, false);
  assert.equal(vShThenMutate.details.subCallVerifyOk, undefined, "post-verify mutation must clear subCallVerifyOk");

  // [B2a-4]: passing probe.test({ id: "mul-check" }) emits subCallVerifyOk = true
  const vProbePass = await runV8(
    adapter,
    ctx,
    "b2a-probe-pass",
    `
const spec = \`
import test from "node:test";
import assert from "node:assert/strict";
import { add, mul } from "./math.mjs";
import { basename } from "node:path";

test("mul works", () => {
  assert.equal(mul(3, 4), 12);
  assert.equal(add(1, 1), 2);
  assert.equal(basename("/a/b.ts"), "b.ts");
});
\`;
return await probe.test(spec, { id: "mul-check", near: "math.mjs" });
`,
  );
  assert.equal(vProbePass.isError, false, vProbePass.content[0].text);
  assert.equal(vProbePass.details.subCallVerifyOk, true);

  // [B3-1]: probe.promote onto existing math.test.mjs WITHOUT overwrite/append hints { append: true }
  const vPromoteRefused = await runV8(
    adapter,
    ctx,
    "b3-promote-refused",
    `
let errMsg = "";
try {
  const r = await probe.promote("mul-check", "math.test.mjs");
  if (r && r.ok === false) errMsg = r.error;
} catch (e) {
  errMsg = e.message;
}
return { errMsg };
`,
  );
  assert.equal(vPromoteRefused.isError, false);
  assert.match(String(vPromoteRefused.structuredContent.value.errMsg), /append:\s*true/);

  // [B3-2]: probe.promote with { append: true } merges non-duplicate imports & appends suite cleanly!
  const vPromoteAppend = await runV8(
    adapter,
    ctx,
    "b3-promote-append",
    `return await probe.promote("mul-check", "math.test.mjs", { append: true });`,
  );
  assert.equal(vPromoteAppend.isError, false, vPromoteAppend.content[0].text);
  const promVal = vPromoteAppend.structuredContent.value;
  assert.equal(promVal.ok, true);
  assert.equal(promVal.mode, "appended");
  assert.match(String(promVal.hash), /^[0-9A-F]{6,16}$/);

  const mergedTestSrc = readFileSync(join(work, "math.test.mjs"), "utf8");
  assert.equal((mergedTestSrc.match(/from "node:test"/g) ?? []).length, 1, "must not duplicate node:test import");
  assert.equal((mergedTestSrc.match(/from "node:assert\/strict"/g) ?? []).length, 1, "must not duplicate assert import");
  assert.match(mergedTestSrc, /import\s+\{\s*add,\s*mul\s*\}\s+from\s+"\.\/math\.mjs"/, "named imports from same module must merge cleanly");
  assert.match(mergedTestSrc, /import\s+\{\s*basename\s*\}\s+from\s+"node:path"/, "new import must be inserted");
  assert.match(mergedTestSrc, /test\("add works"/);
  assert.match(mergedTestSrc, /test\("mul works"/);

  // Merged test file MUST execute cleanly under real `node --test`!
  execFileSync(process.execPath, ["--test", join(work, "math.test.mjs")], { cwd: work, stdio: "pipe" });

  // [B6-1]: Unrestricted fs.rm removes both workspace relative path AND outside /tmp path!
  const outsideFile = join(outsideTmp, "temp-copy.db");
  writeFileSync(outsideFile, "sqlite-copy", "utf8");
  writeFileSync(join(work, "scratch.txt"), "remove-me", "utf8");

  const vFsRm = await runV8(
    adapter,
    ctx,
    "b6-fs-rm",
    `
const r1 = await fs.rm("scratch.txt");
const r2 = await fs.rm(${JSON.stringify(outsideFile)}, { force: true });
return { r1Ok: r1.ok, r2Ok: r2.ok };
`,
  );
  assert.equal(vFsRm.isError, false, vFsRm.content[0].text);
  assert.equal(existsSync(join(work, "scratch.txt")), false);
  assert.equal(existsSync(outsideFile), false, "fs.rm must work unrestricted on /tmp paths like normal Node fs/promises");

  // [B6-2]: `import { readFileSync } from "node:fs"` must NOT emit `[reuse: fs preloaded ...]`!
  const vNoReuseNoise = await runV8(
    adapter,
    ctx,
    "b6-no-fs-preloaded",
    `
import { readFileSync } from "node:fs";
const txt = readFileSync("math.mjs", "utf8");
return txt.length;
`,
  );
  assert.equal(vNoReuseNoise.isError, false, vNoReuseNoise.content[0].text);
  const fullText = vNoReuseNoise.content.map((b) => b.text).join("\n");
  assert.doesNotMatch(fullText, /reuse:\s*.*fs\s+preloaded/i, "must NEVER emit [reuse: fs preloaded] on node:fs import");
  assert.equal(vNoReuseNoise.details.reuseHint, undefined);

  // [B2a-5]: passing verify.perturb emits details.subCallVerifyOk = true
  const vPerturbPass = await runV8(
    adapter,
    ctx,
    "b2a-perturb-pass",
    `return await verify.perturb({ files: ["math.mjs"], sweeps: ["decimal"] });`,
  );
  assert.equal(vPerturbPass.isError, false, vPerturbPass.content[0].text);
  assert.equal(vPerturbPass.details.subCallVerifyOk, true);
});
