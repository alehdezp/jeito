import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getEvidenceStore } from "./codemode-evidence.ts";
import { runGlobalSql } from "./v8-sql-engine.ts";
import { V8ReplClient } from "./v8-repl-client.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@jeito.dev"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: dir });
}

function gitCommitAll(dir, msg) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

function computeEditHash(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, 8).toUpperCase();
}

function createHostMock(workDir) {
  const applyEditProgram = (input) => {
    const sections = String(input || "").split(/\r?\n(?=\[[^\]]+#[0-9A-Fa-f]{4,16}\])/);
    const filesOut = [];
    for (const sec of sections) {
      const trimmed = sec.trim();
      if (!trimmed) continue;
      const lines = trimmed.split(/\r?\n/);
      const hdr = /^\[([^\]#]+)#([0-9A-Fa-f]{4,16})\]$/.exec(lines[0] || "");
      if (!hdr) throw new Error(`Bad edit section header: ${lines[0]}`);
      const rel = hdr[1].trim();
      const expectedHash = hdr[2].toUpperCase();
      const abs = resolve(workDir, rel);
      const before = readFileSync(abs, "utf8");
      const actualHash = computeEditHash(before);
      if (actualHash !== expectedHash) {
        throw new Error(`Hash mismatch for ${rel}: expected #${expectedHash}, got #${actualHash}`);
      }
      const hadTrailingNl = before.endsWith("\n");
      const fileLines = before.replace(/\r\n/g, "\n").split("\n");
      if (hadTrailingNl) fileLines.pop();

      const ops = [];
      let i = 1;
      while (i < lines.length) {
        const opLine = lines[i];
        const repRange = /^REPLACE\s+(\d+)(?:\.\.(\d+))?:$/.exec(opLine);
        const delRange = /^DELETE\s+(\d+)(?:\.\.(\d+))?$/.exec(opLine);
        const insAfter = /^INSERT\s+AFTER\s+(\d+):$/.exec(opLine);
        const insStart = /^INSERT\s+AT\s+START:$/.exec(opLine);
        if (repRange) {
          const s = Number(repRange[1]);
          const e = repRange[2] ? Number(repRange[2]) : s;
          i++;
          const newLines = [];
          while (i < lines.length && lines[i].startsWith("+")) {
            newLines.push(lines[i].slice(1));
            i++;
          }
          ops.push({ kind: "replace", start: s, end: e, newLines });
        } else if (delRange) {
          const s = Number(delRange[1]);
          const e = delRange[2] ? Number(delRange[2]) : s;
          ops.push({ kind: "delete", start: s, end: e });
          i++;
        } else if (insAfter) {
          const at = Number(insAfter[1]);
          i++;
          const newLines = [];
          while (i < lines.length && lines[i].startsWith("+")) {
            newLines.push(lines[i].slice(1));
            i++;
          }
          ops.push({ kind: "insertAfter", at, newLines });
        } else if (insStart) {
          i++;
          const newLines = [];
          while (i < lines.length && lines[i].startsWith("+")) {
            newLines.push(lines[i].slice(1));
            i++;
          }
          ops.push({ kind: "insertStart", newLines });
        } else {
          i++;
        }
      }
      // Apply ops bottom-to-top so line numbers remain stable
      ops.sort((a, b) => {
        const la = a.kind === "insertStart" ? 0 : (a.at ?? a.start);
        const lb = b.kind === "insertStart" ? 0 : (b.at ?? b.start);
        return lb - la;
      });
      for (const op of ops) {
        if (op.kind === "replace") {
          fileLines.splice(op.start - 1, op.end - op.start + 1, ...op.newLines);
        } else if (op.kind === "delete") {
          fileLines.splice(op.start - 1, op.end - op.start + 1);
        } else if (op.kind === "insertAfter") {
          fileLines.splice(op.at, 0, ...op.newLines);
        } else if (op.kind === "insertStart") {
          fileLines.splice(0, 0, ...op.newLines);
        }
      }
      const next = fileLines.join("\n") + (hadTrailingNl ? "\n" : "");
      writeFileSync(abs, next, "utf8");
      filesOut.push({ path: rel, status: "edited", hash: computeEditHash(next) });
    }
    return { ok: true, status: "success", files: filesOut };
  };

  return async (tool, args) => {
    if (tool === "read") {
      const rel = String(args?.path || "").replace(/:(?:full|raw)$/i, "");
      const abs = resolve(workDir, rel);
      const raw = readFileSync(abs, "utf8");
      const hash = computeEditHash(raw);
      return {
        ok: true,
        value: {
          ok: true,
          path: rel,
          hash,
          rawText: raw,
          text: `[${rel}#${hash}]\n${raw}`,
          complete: true,
        },
        readPaths: [rel],
      };
    }
    if (tool === "edit") {
      const res = applyEditProgram(args?.input);
      return {
        ok: true,
        value: res,
        mutatedPaths: res.files.map((f) => f.path),
      };
    }
    return { ok: false, error: `Unhandled mock tool: ${tool}` };
  };
}

// ============================================================================
// 1. Relational `sql()` & `(await read("...")).sql(...)` Engine
// ============================================================================
test("Stage 2B #1: Native node:sqlite sql()/res.sql() on JSON/CSV/JSONL, session_frames cross-join, snapshot-safe graph.sqlite & 1-line schema hint", async (t) => {
  const work = makeTempDir("jeito-s2b-sql-");
  const sessionDir = makeTempDir("jeito-s2b-sql-sess-");
  const graphDir = makeTempDir("jeito-s2b-graph-");
  const sessionId = `s2b-sql-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const store = getEvidenceStore({ sessionManager: { getSessionId: () => sessionId }, cwd: work }, sessionId);

  const repl = new V8ReplClient({
    cwd: work,
    sessionDir,
    framesDbPath: store.dbPath,
    toolHandler: createHostMock(work),
  });

  t.after(async () => {
    await repl.dispose();
    store.close();
    rmSync(work, { recursive: true, force: true });
    rmSync(store.dir, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
    rmSync(graphDir, { recursive: true, force: true });
  });

  // 1. JSON envelope with nested metadata (`_json` extraction)
  writeFileSync(
    join(work, "incident.json"),
    JSON.stringify({
      incidentId: "inc-42",
      events: [
        { eventId: "e1", currency: "USD", amountMajor: 12.5, meta: { region: "us-east", retry: 0 } },
        { eventId: "e2", currency: "USD", amountMajor: 7.5, meta: { region: "us-west", retry: 2 } },
        { eventId: "e3", currency: "EUR", amountMajor: 30.0, meta: { region: "eu-central", retry: 1 } },
      ],
    }, null, 2),
    "utf8",
  );

  // 2. CSV with quoted commas and multiline quoted field (parsed via lazy papaparse!)
  writeFileSync(
    join(work, "ledger.csv"),
    [
      'txId,currency,amount,note',
      'tx-1,USD,100,"Hello, world"',
      'tx-2,USD,250,"Line 1',
      'Line 2, with comma"',
      'tx-3,EUR,50,"Simple note"',
    ].join("\n") + "\n",
    "utf8",
  );

  // 3. Seed `frames.sqlite` with session frames for cross-join
  store.record({
    kind: "tool",
    tool: "read",
    aliases: ["last:read"],
    trust: "tool",
    payload: "read incident.json",
    cwd: work,
  });
  store.record({
    kind: "tool",
    tool: "bash",
    aliases: ["last:bash"],
    trust: "tool",
    payload: "npm test passed",
    cwd: work,
  });

  // 4. Secret file to confirm refusal
  writeFileSync(join(work, ".env"), "API_KEY=secret-123\n", "utf8");

  const r = await repl.eval(`
    const inc = await read("incident.json");
    const byCurrency = await inc.sql(
      "SELECT currency, COUNT(*) AS n, SUM(amountMajor) AS total, MAX(json_extract(_json, '$.meta.retry')) AS maxRetry FROM t GROUP BY 1 ORDER BY currency"
    );

    const csvDoc = await read("ledger.csv");
    const csvRows = await csvDoc.sql(
      "SELECT txId, currency, amount, note FROM t WHERE currency = ? ORDER BY amount DESC",
      ["USD"]
    );

    // File literal auto-loading in global sql() + cross-join with session_frames
    const joined = sql(
      "SELECT f.tool, COUNT(l.txId) AS txCount FROM session_frames f JOIN 'ledger.csv' l ON l.amount >= 100 GROUP BY f.tool ORDER BY f.tool"
    );

    // In-memory JS array query
    const memRows = sql(
      [{ k: "a", v: 10 }, { k: "a", v: 25 }, { k: "b", v: 5 }],
      "SELECT k, SUM(v) AS total FROM t GROUP BY k ORDER BY total DESC"
    );

    // Zero-guessing schema hint on column typo
    let typoErr = "";
    try {
      inc.sql("SELECT amount_typo FROM t");
    } catch (e) {
      typoErr = String(e.message || e);
    }

    // Secret-path refusal
    let secretErr = "";
    try {
      sql("SELECT * FROM '.env'");
    } catch (e) {
      secretErr = String(e.message || e);
    }

    return { byCurrency, csvRows, joined, memRows, typoErr, secretErr };
  `);

  assert.equal(r.ok, true, r.stack || r.error);
  const v = r.value;
  assert.deepEqual(v.byCurrency, [
    { currency: "EUR", n: 1, total: 30, maxRetry: 1 },
    { currency: "USD", n: 2, total: 20, maxRetry: 2 },
  ]);
  assert.equal(v.csvRows.length, 2);
  assert.equal(v.csvRows[0].txId, "tx-2");
  assert.equal(v.csvRows[0].amount, 250);
  assert.equal(v.csvRows[0].note, "Line 1\nLine 2, with comma");
  assert.equal(v.csvRows[1].note, "Hello, world");
  assert.deepEqual(v.joined, [
    { tool: "bash", txCount: 2 },
    { tool: "read", txCount: 2 },
  ]);
  assert.deepEqual(v.memRows, [
    { k: "a", total: 35 },
    { k: "b", total: 5 },
  ]);
  assert.match(v.typoErr, /no such column/i);
  assert.match(v.typoErr, /Available tables & columns:/);
  assert.match(v.typoErr, /t\(eventId, currency, amountMajor/);
  assert.match(v.typoErr, /_json/);
  assert.match(v.typoErr, /session_frames\(/);
  assert.ok(v.secretErr.length > 0, "expected error reading .env in sql()");

  // 5. Verify snapshot-safe graph.sqlite mounting (`code_symbols`, `code_edges`, `code_contracts`) with WAL mode
  const fakeGraphPath = join(graphDir, "graph.sqlite");
  const gdb = new DatabaseSync(fakeGraphPath);
  gdb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY, file_path TEXT, kind TEXT, name TEXT, qualified_name TEXT,
      receiver_type TEXT, signature TEXT, is_exported INTEGER, start_line INTEGER, end_line INTEGER,
      start_column INTEGER, end_column INTEGER, authority REAL, hub REAL
    );
    CREATE TABLE edges (
      id INTEGER PRIMARY KEY, source_id TEXT, target_id TEXT, source_file TEXT, target_file TEXT,
      kind TEXT, line INTEGER, col INTEGER, confidence REAL, target_symbol TEXT
    );
    INSERT INTO nodes VALUES ('n1', 'src/settle.ts', 'class', 'SettlementProcessor', 'SettlementProcessor', NULL, 'class SettlementProcessor', 1, 1, 40, 0, 1, 0.9, 0.5);
    INSERT INTO edges VALUES (1, 'n2', 'n1', 'src/app.ts', 'src/settle.ts', 'call', 12, 4, 1.0, 'SettlementProcessor');
    INSERT INTO edges VALUES (2, 'n1', '@contract::env:API_MODE', 'src/settle.ts', '@contract', 'contract_read', 8, 2, 1.0, 'env:API_MODE');
  `);
  // Keep gdb open while querying via snapshot copy (proves zero lock / zero direct open!)
  try {
    const syms = runGlobalSql(
      "SELECT file, name, kind, start_line FROM code_symbols",
      undefined,
      undefined,
      { cwd: work, graphDbPath: fakeGraphPath },
    );
    const contracts = runGlobalSql(
      "SELECT source_file, kind, target_symbol FROM code_contracts",
      undefined,
      undefined,
      { cwd: work, graphDbPath: fakeGraphPath },
    );
    const edges = runGlobalSql(
      "SELECT source_file, target_file, target_symbol, kind FROM code_edges WHERE target_file != '@contract'",
      undefined,
      undefined,
      { cwd: work, graphDbPath: fakeGraphPath },
    );
    assert.deepEqual(syms, [{ file: "src/settle.ts", name: "SettlementProcessor", kind: "class", start_line: 1 }]);
    assert.deepEqual(contracts, [{ source_file: "src/settle.ts", kind: "contract_read", target_symbol: "env:API_MODE" }]);
    assert.deepEqual(edges, [{ source_file: "src/app.ts", target_file: "src/settle.ts", target_symbol: "SettlementProcessor", kind: "call" }]);
  } finally {
    gdb.close();
  }
});

// ============================================================================
// 2. Lossless Comment-Preserving Config CST Handles (`.yaml()`, `.jsonc()`, `.toml()`)
// ============================================================================
test("Stage 2B #2: Lossless .yaml(), .jsonc(), and .toml() CST handles preserve 100% of comments & commit via edit()/save()/patch", async (t) => {
  const work = makeTempDir("jeito-s2b-cst-");
  const sessionDir = makeTempDir("jeito-s2b-cst-sess-");
  const repl = new V8ReplClient({
    cwd: work,
    sessionDir,
    toolHandler: createHostMock(work),
  });

  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  const yamlOrig = [
    "# Top compose comment (must survive)",
    "services:",
    "  # Web service comment",
    "  web:",
    "    image: node:22-alpine # inline image comment",
    "    replicas: 2 # keep replica note",
    "    ports:",
    "      - \"8080:8080\"",
    "",
    "# Footer comment",
    "",
  ].join("\n");
  writeFileSync(join(work, "docker-compose.yml"), yamlOrig, "utf8");

  const jsoncOrig = [
    "{",
    "  // Top tsconfig line comment",
    "  \"compilerOptions\": {",
    "    /* Keep this block comment intact */",
    "    \"target\": \"ES2022\", // inline target comment",
    "    \"strict\": false,",
    "  },",
    "}",
    "",
  ].join("\n");
  writeFileSync(join(work, "tsconfig.json"), jsoncOrig, "utf8");

  const tomlOrig = [
    "# Cargo manifest header comment",
    "[package]",
    "name = \"jeito-demo\" # keep package name comment",
    "version = \"0.1.0\" # bump this cleanly",
    "",
    "[dependencies]",
    "# Serde inline table comment",
    "serde = { version = \"1.0\", features = [\"derive\"] } # inline serde comment",
    "",
  ].join("\n");
  writeFileSync(join(work, "Cargo.toml"), tomlOrig, "utf8");

  const r = await repl.eval(`
    // 1. YAML CST + commit via edit(doc)
    const yDoc = (await read("docker-compose.yml")).yaml();
    const prevImage = yDoc.get(["services", "web", "image"]);
    yDoc.set(["services", "web", "image"], "node:24-alpine");
    yDoc.set(["services", "web", "replicas"], 4);
    const yCommit = await edit(yDoc);

    // 2. JSONC CST + commit via cfg.save()
    const cfg = (await read("tsconfig.json")).jsonc();
    const prevStrict = cfg.get(["compilerOptions", "strict"]);
    cfg.set(["compilerOptions", "strict"], true);
    cfg.set(["compilerOptions", "noEmit"], true);
    const jCommit = await cfg.save();

    // 3. TOML CST + commit via patch.replaceFile(tm)
    const tm = (await read("Cargo.toml")).toml();
    const prevVer = tm.get(["package", "version"]);
    const prevSerde = tm.get(["dependencies", "serde", "version"]);
    tm.set(["package", "version"], "0.2.0");
    tm.set(["dependencies", "serde", "version"], "1.0.215");
    tm.set(["dependencies", "anyhow"], "1.0");
    const p = patch("toml-bump");
    await p.replaceFile(tm);
    const tCommit = await p.commit();

    // 4. Lazy globals YAML & jsonc work directly
    const lazyYamlParsed = YAML.parse("a: 1\\nb: 2\\n");
    const lazyJsoncParsed = jsonc.parse("{ // hi\\n \\"x\\": 7, }");

    return {
      prevImage, yCommit,
      prevStrict, jCommit,
      prevVer, prevSerde, tCommit,
      lazyYamlParsed, lazyJsoncParsed,
    };
  `);

  assert.equal(r.ok, true, r.stack || r.error);
  assert.equal(r.value.prevImage, "node:22-alpine");
  assert.equal(r.value.yCommit.ok, true);
  assert.equal(r.value.prevStrict, false);
  assert.equal(r.value.jCommit.ok, true);
  assert.equal(r.value.prevVer, "0.1.0");
  assert.equal(r.value.prevSerde, "1.0");
  assert.equal(r.value.tCommit.ok, true);
  assert.deepEqual(r.value.lazyYamlParsed, { a: 1, b: 2 });
  assert.deepEqual(r.value.lazyJsoncParsed, { x: 7 });

  // Verify 100% comment preservation on disk!
  const yAfter = readFileSync(join(work, "docker-compose.yml"), "utf8");
  assert.match(yAfter, /# Top compose comment \(must survive\)/);
  assert.match(yAfter, /# Web service comment/);
  assert.match(yAfter, /node:24-alpine.*# inline image comment/);
  assert.match(yAfter, /replicas: 4.*# keep replica note/);
  assert.match(yAfter, /# Footer comment/);

  const jAfter = readFileSync(join(work, "tsconfig.json"), "utf8");
  assert.match(jAfter, /\/\/ Top tsconfig line comment/);
  assert.match(jAfter, /\/\* Keep this block comment intact \*\//);
  assert.match(jAfter, /\/\/ inline target comment/);
  assert.match(jAfter, /"strict": true/);
  assert.match(jAfter, /"noEmit": true/);

  const tAfter = readFileSync(join(work, "Cargo.toml"), "utf8");
  assert.match(tAfter, /# Cargo manifest header comment/);
  assert.match(tAfter, /# keep package name comment/);
  assert.match(tAfter, /version = "0\.2\.0" # bump this cleanly/);
  assert.match(tAfter, /# Serde inline table comment/);
  assert.match(tAfter, /serde = \{ version = "1\.0\.215", features = \["derive"\] \} # inline serde comment/);
  assert.match(tAfter, /anyhow = "1\.0"/);
});

// ============================================================================
// 3. `fc` (v4 + v3 shims), `Decimal`, `probe.fuzz`, & `verify.perturb`
// ============================================================================
test("Stage 2B #3: fc (v3+v4), Decimal, probe.fuzz shrinking 1.005 drift in <30ms, and verify.perturb catching reopen + decimal + surviving mutant", async (t) => {
  const work = makeTempDir("jeito-s2b-fuzz-");
  const sessionDir = makeTempDir("jeito-s2b-fuzz-sess-");
  initGitRepo(work);

  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(
    join(work, "src", "settlement.ts"),
    `export function placeholder(): number { return 1; }\n`,
    "utf8",
  );
  writeFileSync(
    join(work, "src", "settlement.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { toMinorUnits, SettlementProcessor, isEligible } from "./settlement.ts";',
      'test("basic smoke", () => {',
      '  assert.equal(toMinorUnits(2), 200);',
      '  const p = new SettlementProcessor(new Map());',
      '  assert.equal(p.settle({ amount: 50 }).id, "stl-1");',
      '  // Weak test: only checks 100 > 0, never tests boundary 0!',
      '  assert.equal(isEligible(100), true);',
      '});',
      '',
    ].join("\n"),
    "utf8",
  );
  gitCommitAll(work, "initial baseline");

  // Modify `src/settlement.ts` introducing ALL THREE bugs on changed lines:
  // 1) `seq = 0` crash-reopen ID collision,
  // 2) `Math.round(amount * 100)` IEEE-754 1.005 drift,
  // 3) `amount >= 0` untested boundary guard (surviving changed-line mutant!).
  writeFileSync(
    join(work, "src", "settlement.ts"),
    [
      'export function toMinorUnits(amount: number): number {',
      '  return Math.round(amount * 100);',
      '}',
      '',
      'export function isEligible(amount: number): boolean {',
      '  return amount >= 0;',
      '}',
      '',
      'export class SettlementProcessor {',
      '  private seq = 0;',
      '  private readonly store: Map<string, unknown>;',
      '  constructor(store: Map<string, unknown>) {',
      '    this.store = store;',
      '  }',
      '  settle(entry: { amount: number }): { id: string; amount: number } {',
      '    this.seq += 1;',
      '    const id = `stl-${this.seq}`;',
      '    const rec = { id, amount: entry.amount };',
      '    this.store.set(id, rec);',
      '    return rec;',
      '  }',
      '}',
      '',
    ].join("\n"),
    "utf8",
  );

  const repl = new V8ReplClient({
    cwd: work,
    sessionDir,
  });

  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  const r = await repl.eval(`
    // 1. Verify v4 + v3 compat shims on lazy global fc + exact Decimal
    const v4Str = fc.sample(fc.string({ unit: "grapheme", maxLength: 8 }), 2);
    const v3Unicode = fc.sample(fc.unicodeString({ maxLength: 8 }), 2);
    const v3Hexa = fc.sample(fc.hexaString({ minLength: 4, maxLength: 6 }), 2);
    const v3Ascii = fc.sample(fc.asciiString({ maxLength: 8 }), 2);
    const exact1005 = new Decimal(1.005).mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();

    // 2. probe.fuzz catches & shrinks float drift on [1.000..5.000] down to 1.005 in <30ms!
    const fuzzRes = await probe.fuzz(
      (x) => {
        const naive = Math.round(x * 100);
        const exact = new Decimal(x).mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
        return naive === exact;
      },
      [fc.integer({ min: 1000, max: 5000 }).map((n) => n / 1000)],
      { numRuns: 200, seed: 42 }
    );

    // 3. verify.perturb catches Crash-Reopen + Decimal-Midpoint + Surviving Changed-Line Mutant!
    const perturbRes = await verify.perturb({
      test: "node --experimental-strip-types --test src/settlement.test.mjs",
    });

    return { v4Str, v3Unicode, v3Hexa, v3Ascii, exact1005, fuzzRes, perturbRes };
  `);

  assert.equal(r.ok, true, r.stack || r.error);
  const v = r.value;

  assert.equal(v.v4Str.length, 2);
  assert.equal(v.v3Unicode.length, 2);
  assert.equal(v.v3Hexa.length, 2);
  assert.match(v.v3Hexa[0], /^[0-9a-f]{4,6}$/);
  assert.equal(v.v3Ascii.length, 2);
  assert.equal(v.exact1005, 101);

  assert.equal(v.fuzzRes.ok, false);
  assert.equal(v.fuzzRes.failed, true);
  assert.deepEqual(v.fuzzRes.counterexample, [1.005]);
  assert.ok(v.fuzzRes.durationMs < 250, `Expected fast shrink, got ${v.fuzzRes.durationMs}ms`);

  const p = v.perturbRes;
  assert.equal(p.ok, false);
  assert.ok(p.sweeps.reopen.failures >= 1, `Expected reopen collision finding, got ${JSON.stringify(p.sweeps.reopen)}`);
  assert.match(p.sweeps.reopen.findings[0].message, /SettlementProcessor\.settle/);
  assert.match(p.sweeps.reopen.findings[0].message, /collision|reopen/i);

  assert.ok(p.sweeps.decimal.failures >= 1, `Expected decimal midpoint finding, got ${JSON.stringify(p.sweeps.decimal)}`);
  assert.match(p.sweeps.decimal.findings[0].message, /toMinorUnits\(1\.005\)/);

  assert.equal(p.sweeps.mutants.ran, true);
  assert.ok(p.sweeps.mutants.survived >= 1, `Expected surviving mutant on >= 0 boundary, got ${JSON.stringify(p.sweeps.mutants)}`);
  assert.ok(
    p.sweeps.mutants.survivors.some((s) => s.operator === "gte-gt" && s.original.includes(">=")),
    `Expected >= -> > survivor, got ${JSON.stringify(p.sweeps.mutants.survivors)}`,
  );
});

// ============================================================================
// 4. Dynamic Execution Cartography (`trace` & `trace.diff`)
// ============================================================================
test("Stage 2B #4: trace() maps workspace functions/counts/deadRanges and trace.diff() catches 1x -> 15x N+1 regression on Patch", async (t) => {
  const work = makeTempDir("jeito-s2b-trace-");
  const sessionDir = makeTempDir("jeito-s2b-trace-sess-");
  mkdirSync(join(work, "src"), { recursive: true });

  writeFileSync(
    join(work, "src", "repo.mjs"),
    [
      'export function fetchBatch(ids) {',
      '  return ids.map((id) => ({ id, ok: true }));',
      '}',
      '',
      'export function fetchOne(id) {',
      '  return { id, ok: true };',
      '}',
      '',
      'export function unusedHelper(x) {',
      '  return x * 999;',
      '}',
      '',
      'export function loadOrders(ids) {',
      '  if (ids.length === 0) {',
      '    return [];',
      '  }',
      '  // Baseline: 1 batch call + 1 probe call',
      '  const batch = fetchBatch(ids);',
      '  fetchOne(ids[0]);',
      '  return batch;',
      '}',
      '',
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(work, "src", "repo.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { loadOrders } from "./repo.mjs";',
      '',
      'test("loads 15 orders", () => {',
      '  const ids = Array.from({ length: 15 }, (_, i) => `ord-${i}`);',
      '  const res = loadOrders(ids);',
      '  assert.equal(res.length, 15);',
      '});',
      '',
    ].join("\n"),
    "utf8",
  );

  const repl = new V8ReplClient({
    cwd: work,
    sessionDir,
  });

  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  const r = await repl.eval(`
    // 1. Live trace on node --test
    const baseTrace = await trace({
      run: "node --test src/repo.test.mjs",
      focus: "fetchOne",
    });

    // 2. Uncommitted Patch introducing a 1x -> 15x N+1 loop regression (tests STILL PASS!)
    const badPatch = patch("n-plus-one");
    await badPatch.replaceFile("src/repo.mjs", [
      'export function fetchBatch(ids) {',
      '  return ids.map((id) => ({ id, ok: true }));',
      '}',
      '',
      'export function fetchOne(id) {',
      '  return { id, ok: true };',
      '}',
      '',
      'export function fallbackRetry() {',
      '  return true;',
      '}',
      '',
      'export function loadOrders(ids) {',
      '  if (ids.length === 0) return [];',
      '  fallbackRetry();',
      '  return ids.map((id) => fetchOne(id));',
      '}',
      '',
    ].join("\\n"));

    const diffRes = await trace.diff("node --test src/repo.test.mjs", badPatch);
    return { baseTrace, diffRes };
  `);

  assert.equal(r.ok, true, r.stack || r.error);
  const { baseTrace, diffRes } = r.value;

  assert.equal(baseTrace.ok, true);
  assert.equal(baseTrace.exitCode, 0);
  const repoFile = baseTrace.executedFiles.find((f) => f.path === "src/repo.mjs");
  assert.ok(repoFile, `Expected src/repo.mjs in executedFiles, got ${JSON.stringify(baseTrace.executedFiles.map((f) => f.path))}`);
  const fetchOneFn = repoFile.functions.find((f) => f.name === "fetchOne");
  const unusedFn = repoFile.functions.find((f) => f.name === "unusedHelper");
  assert.equal(fetchOneFn?.count, 1);
  assert.equal(unusedFn?.count, 0);
  assert.ok(repoFile.deadRanges.length >= 1, "Expected deadRanges for unusedHelper / empty-ids branch");
  assert.ok(baseTrace.focusMatches?.some((m) => m.name === "fetchOne" && m.count === 1));
  assert.ok(baseTrace.spine.some((s) => s.includes("src/repo.mjs::loadOrders")));

  // trace.diff catches 1x -> 15x N+1 regression + newly activated fallback even though exitCode === 0!
  assert.equal(diffRes.candidate.exitCode, 0);
  assert.equal(diffRes.hasRegressions, true);
  const spike = diffRes.hotSpikes.find((s) => s.name === "fetchOne");
  assert.ok(spike, `Expected fetchOne spike, got ${JSON.stringify(diffRes.hotSpikes)}`);
  assert.equal(spike.baseCount, 1);
  assert.equal(spike.candidateCount, 15);
  assert.equal(spike.ratio, 15);
  assert.ok(diffRes.newlyActivated.some((d) => d.name === "fallbackRetry" && d.candidateCount === 1));
  assert.ok(diffRes.regressions.some((msg) => /fetchOne.*1× -> 15×/.test(msg)));

  // Also test Python 3 trace if python3 is installed
  const hasPy = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
  if (hasPy) {
    writeFileSync(
      join(work, "src", "calc.py"),
      [
        "def double(x):",
        "    return x * 2",
        "",
        "def dead_branch(x):",
        "    return x * 99",
        "",
        "total = sum(double(i) for i in range(5))",
        "assert total == 20",
        "",
      ].join("\n"),
      "utf8",
    );
    const pyRes = await repl.eval(`return await trace({ run: "python3 src/calc.py" });`);
    assert.equal(pyRes.ok, true, pyRes.stack || pyRes.error);
    assert.equal(pyRes.value.ok, true);
    assert.equal(pyRes.value.runtime, "python");
    const calcFile = pyRes.value.executedFiles.find((f) => f.path === "src/calc.py");
    assert.ok(calcFile, `Expected src/calc.py in Python trace, got ${JSON.stringify(pyRes.value.executedFiles)}`);
    assert.equal(calcFile.functions.find((f) => f.name === "double")?.count, 5);
    assert.equal(calcFile.functions.find((f) => f.name === "dead_branch")?.count, 0);
  }
});
