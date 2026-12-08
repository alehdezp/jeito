import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildStateMap, maskRustCfgTestLines } from "../src/core/state-map.ts";
import { clearWhyArcCaches, queryHumanWhyArcs } from "../src/core/human-why-arcs.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import {
  computeBothOrdersConsensus,
  parseWinnerFromVerdict,
  resolveWinnerLabel,
  scrubHarnessTells,
} from "../../../scripts/eval/blind-quality-compare.mjs";
import { generateHistoryProbes } from "../../../scripts/eval/generate-history-probes.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Stage3 Test",
      GIT_AUTHOR_EMAIL: "stage3@example.com",
      GIT_COMMITTER_NAME: "Stage3 Test",
      GIT_COMMITTER_EMAIL: "stage3@example.com",
    },
  }).trim();
}

function initGitRepo(cwd) {
  git(cwd, ["init", "-q", "-b", "main"]);
  git(cwd, ["config", "user.name", "Stage3 Test"]);
  git(cwd, ["config", "user.email", "stage3@example.com"]);
}

// ============================================================================
// 1. state-map.ts: Rust #[cfg(test)] exclusion & factual non-causal reporting
// ============================================================================

test("1a. state-map excludes Rust #[cfg(test)] modules (including raw strings & char literals) and emits zero JS SQLITE_BUSY / event-loop stall prose on Rust files", async (t) => {
  const root = makeTempDir("stage3-rust-state-map-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });

  // Prod Rust file 1: has BOTH real prod writer AND a #[cfg(test)] module with raw strings and char literals
  writeFileSync(
    join(root, "src", "graph.rs"),
    [
      "use rusqlite::{Connection, params};",
      'pub const GRAPH_DB: &str = "graph.sqlite";',
      "",
      "pub fn write_node(dir: &std::path::Path, id: i64) -> rusqlite::Result<()> {",
      "    let conn = Connection::open(dir.join(GRAPH_DB))?;",
      '    conn.execute("INSERT OR REPLACE INTO nodes (id) VALUES (?1)", params![id])?;',
      "    Ok(())",
      "}",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "    #[test]",
      "    fn test_fixture_writer_excluded() {",
      "        let brace = '{';",
      '        let sql = r#"INSERT INTO nodes (id) VALUES (999); /* } */"#;',
      '        let conn = Connection::open("graph.sqlite").unwrap();',
      "        conn.execute(sql, []).unwrap();",
      "        assert_eq!(brace, '{');",
      "    }",
      "}",
    ].join("\n") + "\n",
  );

  // Prod Rust file 2: also writes graph.sqlite in prod (so writerFiles.size === 2 in Rust!)
  writeFileSync(
    join(root, "src", "indexer.rs"),
    [
      "use rusqlite::Connection;",
      "pub fn init_schema(dir: &std::path::Path) -> rusqlite::Result<()> {",
      '    let conn = Connection::open(dir.join("graph.sqlite"))?;',
      '    conn.execute_batch("CREATE TABLE IF NOT EXISTS nodes (id INTEGER PRIMARY KEY);")?;',
      "    Ok(())",
      "}",
    ].join("\n") + "\n",
  );

  // Rust file 3: ONLY mentions graph.sqlite inside #[cfg(test)] -> must have 0 prod writers!
  writeFileSync(
    join(root, "src", "fixture_only.rs"),
    [
      "pub fn prod_noop() -> usize { 42 }",
      "",
      "#[cfg(test)]",
      "mod unit_fixtures {",
      "    use rusqlite::Connection;",
      "    #[test]",
      "    fn seed_graph_db() {",
      '        let conn = Connection::open("graph.sqlite").unwrap();',
      '        conn.execute_batch("INSERT INTO nodes (id) VALUES (1);").unwrap();',
      "    }",
      "}",
    ].join("\n") + "\n",
  );

  const state = await buildStateMap("graph.sqlite", { cwd: root });
  assert.equal(state.ok, true, state.text);

  const writerPaths = [...new Set(state.writers.map((w) => w.path))].sort();
  assert.deepEqual(writerPaths, ["src/graph.rs", "src/indexer.rs"], `#[cfg(test)] fixture_only.rs must be excluded:\n${state.text}`);
  assert.equal(
    state.writers.some((w) => w.path === "src/graph.rs" && w.line >= 10),
    false,
    `#[cfg(test)] lines inside graph.rs must be excluded:\n${state.text}`,
  );
  assert.ok((state.excludedCfgTestFiles ?? 0) >= 2, `expected >=2 files with #[cfg(test)] excluded, got ${state.excludedCfgTestFiles}`);
  assert.match(state.text, /#\[cfg\(test\)\] excluded/, `expected #[cfg(test)] excluded note:\n${state.text}`);
  assert.match(state.text, /method: lexical scan/, `expected explicit scan method:\n${state.text}`);

  // ZERO JS causal stories on Rust rusqlite writers!
  for (const risk of state.risks) {
    assert.doesNotMatch(risk, /SQLITE_BUSY|event-loop stall|sync-sqlite/i, `Rust writers must never get JS event-loop/SQLITE_BUSY risk: ${risk}`);
  }
  assert.doesNotMatch(state.text, /SQLITE_BUSY|event-loop stall/i, state.text);
});

test("1b. state-map phrases JS/TS sync-sqlite observations factually (never 'risks SQLITE_BUSY / event-loop stall') and maskRustCfgTestLines handles #![cfg(test)]", async (t) => {
  const maskedInner = maskRustCfgTestLines([
    "#![cfg(test)]",
    "use rusqlite::Connection;",
    'fn seed() { Connection::open("graph.sqlite").unwrap(); }',
  ]);
  assert.equal(maskedInner.excludedBlocks, 1);
  assert.equal(maskedInner.lines.join("").trim(), "");

  const root = makeTempDir("stage3-jsts-state-map-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });

  writeFileSync(
    join(root, "src", "writer-a.ts"),
    [
      'import { DatabaseSync } from "node:sqlite";',
      'export function writeA() {',
      '  const db = new DatabaseSync("app.sqlite");',
      '  db.exec("INSERT INTO kv VALUES (1)");',
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src", "writer-b.ts"),
    [
      'import { DatabaseSync } from "node:sqlite";',
      'export function writeB() {',
      '  const db = new DatabaseSync("app.sqlite");',
      '  db.exec("UPDATE kv SET v = 2");',
      "}",
    ].join("\n") + "\n",
  );

  const state = await buildStateMap("app.sqlite", { cwd: root });
  assert.equal(state.ok, true, state.text);
  assert.match(state.text, /method: lexical scan/, state.text);
  assert.ok(
    state.risks.some((r) => /sync-sqlite calls in 2 JS\/TS files/i.test(r)),
    `expected factual JS/TS sync-sqlite observation, got: ${JSON.stringify(state.risks)}`,
  );
  for (const risk of state.risks) {
    assert.doesNotMatch(risk, /SQLITE_BUSY|event-loop stall/i, `must not emit causal diagnosis prose: ${risk}`);
  }
});

// ============================================================================
// 2. human-why-arcs.ts: Removal/Ban/Crash capture & zero pretend history noise
// ============================================================================

test("2a. human-why-arcs captures seal/kill/ban/forbid/SIGBUS commits even when removed symbol is absent, ranks them first, and omits unrelated commits", (t) => {
  const root = makeTempDir("stage3-why-arcs-");
  const stateHome = makeTempDir("stage3-why-state-");
  t.after(() => {
    clearWhyArcCaches();
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });
  const env = { ...process.env, PI_NAV_STATE_HOME: stateHome };
  clearWhyArcCaches();
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });

  // File A: starts with DatabaseSync, then gets a `seal(v87): kill ... SIGBUS` commit removing DatabaseSync, then an unrelated feature commit
  writeFileSync(
    join(root, "src", "buckets.ts"),
    'import { DatabaseSync } from "node:sqlite";\nexport function rankBuckets() { return new DatabaseSync("graph.sqlite"); }\n',
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "feat(buckets): add initial bucket ranker module"]);

  // Ban/kill commit removing DatabaseSync (notice prefix `seal(v87):` and words `kill` + `SIGBUS`)
  writeFileSync(
    join(root, "src", "buckets.ts"),
    "export function rankBuckets() { return []; }\n",
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "seal(v87): kill graph.sqlite DatabaseSync SIGBUS in bucket ranker"]);
  const killSha = git(root, ["rev-parse", "HEAD"]);

  // Later generic feature commit on the same file with ZERO rationale words
  writeFileSync(
    join(root, "src", "buckets.ts"),
    "export function rankBuckets(limit = 10) { return [].slice(0, limit); }\n",
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "feat(buckets): add limit parameter to bucket ranker"]);

  // File B: ONLY has generic feature/fix commits with ZERO rationale words -> must emit 0 [Why-Arc] noise!
  writeFileSync(join(root, "src", "plain.ts"), "export function helperOne() { return 1; }\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "feat(plain): add helperOne function for formatting"]);
  writeFileSync(join(root, "src", "plain.ts"), "export function helperOne() { return 2; }\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "fix(plain): adjust helperOne return constant"]);

  // Query bare file `src/buckets.ts` -> must surface `kill ... SIGBUS` commit even though `DatabaseSync` is absent!
  const bucketRes = queryHumanWhyArcs({
    cwd: root,
    path: "src/buckets.ts",
    limit: 2,
    skipSessionIngest: true,
    env,
  });
  assert.equal(bucketRes.ok, true);
  assert.equal(bucketRes.gatedOut, false, `expected kill/SIGBUS commit to surface, got: ${JSON.stringify(bucketRes)}`);
  assert.equal(bucketRes.arcs[0]?.commitSha, killSha, `expected removal/ban commit ranked #1, got: ${JSON.stringify(bucketRes.arcs)}`);
  assert.ok(
    bucketRes.lines.some((l) => l.includes(killSha.slice(0, 7)) && /SIGBUS/i.test(l)),
    `expected kill/SIGBUS commit in lines: ${JSON.stringify(bucketRes.lines)}`,
  );
  assert.equal(
    bucketRes.lines.some((l) => /add limit parameter/i.test(l)),
    false,
    `unrelated non-rationale feat commit must not appear: ${JSON.stringify(bucketRes.lines)}`,
  );

  // Query bare file `src/plain.ts` -> ZERO unrelated [Why-Arc] footers!
  const plainRes = queryHumanWhyArcs({
    cwd: root,
    path: "src/plain.ts",
    limit: 2,
    skipSessionIngest: true,
    env,
  });
  assert.equal(plainRes.ok, true);
  assert.equal(plainRes.lines.length, 0, `file with no rationale commits must omit [Why-Arc] noise, got: ${JSON.stringify(plainRes.lines)}`);
});

// ============================================================================
// 3. refs.ts description & behavioral-contract decontamination
// ============================================================================

test("3. refs tool description clarifies path::Symbol (direct callers) vs queries[] bare files (cross-file bridges) and behavioral-contract docs have zero P6 leaks", () => {
  const tools = new Map();
  registerRefsTool({ registerTool(t) { tools.set(t.name, t); } });
  const refsDesc = tools.get("refs").description;
  assert.match(refsDesc, /direct.*callers/i);
  assert.match(refsDesc, /multi-hop cross-file bridges/i);

  const contractFiles = [
    "docs/behavioral-contract/mentality-and-reasoning.md",
    "docs/behavioral-contract/tools-and-handoffs.md",
    "docs/behavioral-contract/probes.md",
    "docs/behavioral-contract/evaluation-protocol.md",
  ];
  for (const rel of contractFiles) {
    const body = readFileSync(join(REPO_ROOT, rel), "utf8");
    for (const leaked of ["6475b20", "pi-resource-contract.test.mjs", "DEFAULT_EXACT_LINES", "read-renderer.ts"]) {
      assert.equal(body.includes(leaked), false, `${rel} must not contain P6 leak token: ${leaked}`);
    }
  }
});

// ============================================================================
// 4. blind-quality-compare.mjs: house-style scrubbing & --both-orders consensus
// ============================================================================

test("4. blind-quality-compare scrubs jeito house-style tells cleanly and computes both-orders consensus vs order-split", () => {
  const sample = [
    "➡️ **Recommendation:** Reject adding `DatabaseSync` at `src/store.ts:42`.",
    "**Verified (L1 static):** `src/store.ts:42` uses `rusqlite`.",
    "**Open Doubts & Unverified Seams:** Check cold cache.",
    "**Needs Your Decision:** Confirm retention window.",
    "⟡ Partner — not executor.",
  ].join("\n");
  const scrubbed = scrubHarnessTells(sample);
  assert.equal(scrubbed.includes("➡️"), false);
  assert.equal(scrubbed.includes("Verified (L1 static)"), false);
  assert.match(scrubbed, /Verified \(static\)/);
  assert.match(scrubbed, /\*\*Recommendation:\*\*/);
  assert.match(scrubbed, /src\/store\.ts:42/, "technical path:line citations must remain intact");
  assert.equal(scrubbed.includes("Open Doubts & Unverified Seams"), false);
  assert.equal(scrubbed.includes("Needs Your Decision"), false);
  assert.equal(scrubbed.includes("Partner — not executor"), false);

  const pX = parseWinnerFromVerdict("- **Winner:** `Candidate X` (margin: `decisive`)");
  const pY = parseWinnerFromVerdict("- **Winner:** `Candidate Y` (margin: `clear`)");
  assert.equal(pX.raw, "Candidate X");
  assert.equal(pX.margin, "decisive");
  assert.equal(pY.raw, "Candidate Y");

  // Consensus: Order AB picks X (=jeito), Order BA picks Y (=jeito) -> CONSENSUS WINNER: jeito
  const mapAB = { "Candidate X": "jeito", "Candidate Y": "stock" };
  const mapBA = { "Candidate X": "stock", "Candidate Y": "jeito" };
  const consensus = computeBothOrdersConsensus(
    { mapping: mapAB, parsed: pX, resolvedWinner: resolveWinnerLabel(pX.raw, mapAB) },
    { mapping: mapBA, parsed: pY, resolvedWinner: resolveWinnerLabel(pY.raw, mapBA) },
  );
  assert.equal(consensus.status, "CONSENSUS WINNER");
  assert.equal(consensus.consensusWinner, "jeito");
  assert.equal(consensus.agreed, true);

  // Order-split: Order AB picks X (=jeito), Order BA ALSO picks X (=stock) -> ORDER-SPLIT (INCONCLUSIVE)
  const split = computeBothOrdersConsensus(
    { mapping: mapAB, parsed: pX, resolvedWinner: resolveWinnerLabel(pX.raw, mapAB) },
    { mapping: mapBA, parsed: pX, resolvedWinner: resolveWinnerLabel(pX.raw, mapBA) },
  );
  assert.equal(split.status, "ORDER-SPLIT (INCONCLUSIVE)");
  assert.equal(split.consensusWinner, "INCONCLUSIVE");
  assert.equal(split.agreed, false);
});

// ============================================================================
// 5. scripts/eval/generate-history-probes.mjs: deterministic probe extraction
// ============================================================================

test("5. generate-history-probes deterministically extracts removed-and-still-absent tokens from git history", (t) => {
  const root = makeTempDir("stage3-hist-probes-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });

  // Commit 1: introduces UnsafeLegacyPool and StableWorker
  writeFileSync(
    join(root, "src", "pool.ts"),
    [
      "export function UnsafeLegacyPool() { return 'mmap'; }",
      "export function StableWorker() { return 'ok'; }",
    ].join("\n") + "\n",
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "feat(pool): initial pool implementation"]);

  // Commit 2: kills UnsafeLegacyPool due to SIGBUS crash
  writeFileSync(
    join(root, "src", "pool.ts"),
    "export function StableWorker() { return 'ok'; }\n",
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "seal(pool): kill UnsafeLegacyPool to prevent SIGBUS crash"]);
  const banSha = git(root, ["rev-parse", "HEAD"]);

  const out = generateHistoryProbes({ repo: root, limit: 5 });
  assert.equal(out.count, 1, JSON.stringify(out));
  const p = out.probes[0];
  assert.equal(p.file, "src/pool.ts");
  assert.equal(p.removedToken, "UnsafeLegacyPool");
  assert.equal(p.groundTruthCommit, banSha);
  assert.equal(p.commit, banSha.slice(0, 7));
  assert.equal(p.tokenMentionedInCommit, true);
  assert.match(p.prompt, /UnsafeLegacyPool/);
  assert.match(p.prompt, /src\/pool\.ts/);

  // Also smoke-test against the live jeito repository to prove real-repo extraction works cleanly!
  const realOut = generateHistoryProbes({ repo: REPO_ROOT, limit: 3, maxCommits: 120 });
  assert.ok(realOut.count >= 1, `expected >=1 real history probe on jeito repo, got: ${JSON.stringify(realOut)}`);
  for (const probe of realOut.probes) {
    assert.ok(probe.id && probe.commit && probe.file && probe.removedToken && probe.prompt && probe.groundTruthCommit);
    const currentText = readFileSync(join(REPO_ROOT, probe.file), "utf8");
    assert.equal(
      new RegExp(`\\b${probe.removedToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(currentText),
      false,
      `generated probe token ${probe.removedToken} must remain absent from ${probe.file} at HEAD`,
    );
  }
});
