import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { buildProjectMap } from "../src/core/frozen-project-map.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import {
  deduplicateFolderInstructionsText,
  primeSubfolderConventions,
  resetSubfolderConventionState,
} from "../src/core/subfolder-conventions.ts";
import { executeWrite } from "../src/core/write-core.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { registerFindTool } from "../src/tools/find.ts";
import { registerLsTool } from "../src/tools/ls.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { parsePromptSections } from "../../guidepin/prompt-sections.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(tool) { tools.set(tool.name, tool); },
    on() {},
    appendEntry() {},
    getActiveTools() { return [...tools.keys()]; },
    getAllTools() { return [...tools.values()]; },
  };
}

function makeCtx(cwd, sessionId) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
      getCwd: () => cwd,
    },
  };
}

function seedFrameDb(framesRoot, sessionId, records, parentSessionId) {
  const dir = join(framesRoot, sessionId);
  const blobsDir = join(dir, "blobs");
  mkdirSync(blobsDir, { recursive: true });
  const dbPath = join(dir, "frames.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS frames (
      canonical_id TEXT PRIMARY KEY,
      aliases TEXT NOT NULL,
      kind TEXT NOT NULL,
      trust TEXT NOT NULL,
      storage TEXT NOT NULL,
      blob_path TEXT,
      external_path TEXT,
      snapshot_path TEXT,
      format TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      lines INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      created_ms INTEGER NOT NULL,
      tool TEXT,
      slug TEXT,
      run_seq INTEGER,
      preview TEXT NOT NULL DEFAULT '',
      truncated INTEGER NOT NULL DEFAULT 0,
      is_error INTEGER NOT NULL DEFAULT 0,
      cmd_family TEXT,
      cwd TEXT,
      failure_keys TEXT,
      secret_redacted INTEGER NOT NULL DEFAULT 0,
      turn INTEGER,
      meta_json TEXT NOT NULL
    );
  `);
  if (parentSessionId) {
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('parentSessionId', ?)").run(parentSessionId);
  }
  const stmt = db.prepare(`
    INSERT INTO frames (
      canonical_id, aliases, kind, trust, storage, blob_path, format, bytes, lines, sha256,
      created_at, created_ms, preview, meta_json
    ) VALUES (?, ?, ?, 'tool', 'blob', ?, ?, ?, ?, '', ?, ?, '', ?)
  `);
  let seq = 1;
  for (const rec of records) {
    const ext = rec.format === "json" ? ".json" : ".md";
    const blobPath = join(blobsDir, `${rec.canonicalId.replace(/[^A-Za-z0-9._-]/g, "_")}${ext}`);
    writeFileSync(blobPath, rec.content, "utf8");
    const meta = {
      canonicalId: rec.canonicalId,
      id: rec.canonicalId,
      aliases: rec.aliases ?? [],
      kind: rec.kind ?? "tool",
      trust: "tool",
      storage: "blob",
      blobPath,
      format: rec.format ?? "text",
      bytes: Buffer.byteLength(rec.content, "utf8"),
      createdAt: new Date().toISOString(),
    };
    stmt.run(
      rec.canonicalId,
      JSON.stringify(rec.aliases ?? []),
      rec.kind ?? "tool",
      blobPath,
      rec.format ?? "text",
      meta.bytes,
      rec.content.split("\n").length,
      meta.createdAt,
      Date.now() + seq++,
      JSON.stringify(meta),
    );
  }
  db.close();
}

// ============================================================================
// 1. Read Saved Frame & Subagent Handles Directly (`sa:`, `ev_`, `frame:`)
// ============================================================================
test("1. read supports saved FrameStore URIs (sa:, ev_, frame:, parent:) with slices, Markdown sections, grep, JSON filters, and NO edit #HASH", async (t) => {
  const repo = makeTempDir("v88-frames-repo-");
  const navHome = makeTempDir("v88-frames-home-");
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  t.after(() => {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    snapshots.clear();
    rmSync(repo, { recursive: true, force: true });
    rmSync(navHome, { recursive: true, force: true });
  });

  const framesRoot = join(navHome, "frames");
  const parentSess = "v88_parent_sess";
  const childSess = "v88_child_sess";

  const scoutReport = [
    "# Scout Report",
    "",
    "## Part 1",
    "Line 4 summary alpha",
    "Line 5 summary beta",
    "",
    "## Part 2",
    "Blocker: missing auth guard on /admin",
    "Detail: middleware skips token check",
    "Action: add verifySession before handler",
    "",
    "## Part 3",
    "All clear on billing routes.",
  ].join("\n") + "\n";

  const evPayload = JSON.stringify({
    id: "ev_a1b2",
    createdAt: new Date().toISOString(),
    bytes: 400,
    data: {
      rows: [
        { id: 1, status: "ok", msg: "healthy", extra: "ignore-1" },
        { id: 2, status: "error", msg: "db timeout", extra: "ignore-2" },
        { id: 3, status: "ok", msg: "ready", extra: "ignore-3" },
        { id: 4, status: "error", msg: "invalid jwt", extra: "ignore-4" },
      ],
    },
  });

  seedFrameDb(framesRoot, parentSess, [
    {
      canonicalId: "sa:parent-note#1",
      aliases: ["sa:parent-note"],
      kind: "subagent",
      format: "text",
      content: "# Parent Findings\nParent invariant: zero cross-tenant leaks.\n",
    },
  ]);

  seedFrameDb(framesRoot, childSess, [
    {
      canonicalId: "sa:scout#1",
      aliases: ["sa:scout", "sa:last"],
      kind: "subagent",
      format: "text",
      content: scoutReport,
    },
    {
      canonicalId: "ev_a1b2",
      aliases: [],
      kind: "evidence",
      format: "json",
      content: evPayload,
    },
  ], parentSess);

  // Also create a real local file starting with `ev_` to ensure disk files ALWAYS take precedence
  writeFileSync(join(repo, "ev_local.txt"), "disk file line 1\ndisk file line 2\n");

  const pi = makeFakePi();
  registerReadTool(pi);
  const readTool = pi.tools.get("read");
  const ctx = makeCtx(repo, childSess);

  // 1a. Line slice on sa:scout
  const sliceRes = await readTool.execute("f1", { path: "sa:scout:7..10" }, undefined, undefined, ctx);
  assert.equal(sliceRes.isError, undefined);
  const sliceTxt = sliceRes.content[0].text;
  assert.match(sliceTxt, /no edit hash/);
  assert.doesNotMatch(sliceTxt, /#[0-9A-F]{8}\]/, "frame read must NOT mint an edit #HASH");
  assert.match(sliceTxt, /7:## Part 2/);
  assert.match(sliceTxt, /8:Blocker: missing auth guard/);
  assert.equal(sliceRes.structuredContent.hash, undefined);

  // 1b. Markdown section selector on sa:scout
  const secRes = await readTool.execute("f2", { path: "sa:scout::part-2#2" }, undefined, undefined, ctx);
  assert.equal(secRes.isError, undefined);
  const secTxt = secRes.content[0].text;
  assert.match(secTxt, /7:## Part 2/);
  assert.match(secTxt, /10:Action: add verifySession/);
  assert.doesNotMatch(secTxt, /All clear on billing routes/);

  // 1c. Regex/literal grep on sa:scout
  const grepRes = await readTool.execute("f3", { path: "sa:scout", grep: "Blocker", context: 1 }, undefined, undefined, ctx);
  assert.equal(grepRes.isError, undefined);
  const grepTxt = grepRes.content[0].text;
  assert.match(grepTxt, /1 match/);
  assert.match(grepTxt, /Within: ## Part 2/);
  assert.match(grepTxt, /8:Blocker: missing auth guard/);
  assert.doesNotMatch(grepTxt, /#[0-9A-F]{8}\]/);

  // 1d. JSON table/row predicate + column projection on ev_a1b2
  const jsonRes = await readTool.execute("f4", { path: "ev_a1b2::rows[status=error]{id,msg}" }, undefined, undefined, ctx);
  assert.equal(jsonRes.isError, undefined);
  const jsonTxt = jsonRes.content[0].text;
  assert.match(jsonTxt, /2\/2 rows \(of 4\)/);
  assert.match(jsonTxt, /2 \| db timeout/);
  assert.match(jsonTxt, /4 \| invalid jwt/);
  assert.doesNotMatch(jsonTxt, /healthy|ignore-2/);

  // 1e. Parent frame dir read-only resolution via `frame:parent:sa:parent-note`
  const parentRes = await readTool.execute("f5", { path: "frame:parent:sa:parent-note" }, undefined, undefined, ctx);
  assert.equal(parentRes.isError, undefined);
  assert.match(parentRes.content[0].text, /Parent invariant: zero cross-tenant leaks/);
  assert.doesNotMatch(parentRes.content[0].text, /#[0-9A-F]{8}\]/);

  // 1f. Real local disk file named `ev_local.txt` still resolves to disk with edit #HASH
  const localRes = await readTool.execute("f6", { path: "ev_local.txt" }, undefined, undefined, ctx);
  assert.equal(localRes.isError, undefined);
  assert.match(localRes.content[0].text, /\[ev_local\.txt#[0-9A-F]{8}\]/);
});

// ============================================================================
// 2. `:skeleton` / `::skeleton` API & Control-Flow View
// ============================================================================
test("2. read('file.ts:skeleton') collapses a dense multi-hundred-line file into compact signatures, 1-line docs, control-flow headers, and :start..end anchors with #HASH", async (t) => {
  const repo = makeTempDir("v88-skeleton-");
  t.after(() => {
    snapshots.clear();
    rmSync(repo, { recursive: true, force: true });
  });

  const filler = (prefix, n) => Array.from({ length: n }, (_, i) => `  const ${prefix}_${i} = ${i} * 2;`).join("\n");
  const bigTs = [
    `import { readFileSync } from "node:fs";`,
    `import { join } from "node:path";`,
    ``,
    `/** Compute net order total in integer cents. */`,
    `export function computeNetTotal(subtotalCents: number, discountBps: number): number {`,
    `  if (subtotalCents < 0) {`,
    `    throw new RangeError("subtotal must be non-negative");`,
    `  }`,
    filler("a", 80),
    `  return Math.max(0, subtotalCents - Math.round((subtotalCents * discountBps) / 10000));`,
    `}`,
    ``,
    `/** Order checkout orchestrator. */`,
    `export class OrderService {`,
    `  /** Validate and finalize an order payload. */`,
    `  async submit(orderId: string, cents: number): Promise<{ ok: boolean; id: string }> {`,
    `    if (!orderId) {`,
    `      throw new Error("missing orderId");`,
    `    }`,
    filler("b", 120),
    `    return { ok: true, id: orderId };`,
    `  }`,
    `}`,
  ].join("\n") + "\n";

  writeFileSync(join(repo, "order.ts"), bigTs);

  const pi = makeFakePi();
  registerReadTool(pi);
  const readTool = pi.tools.get("read");
  const ctx = makeCtx(repo, "v88-skel-sess");

  const res = await readTool.execute("s1", { path: "order.ts:skeleton" }, undefined, undefined, ctx);
  assert.equal(res.isError, undefined);
  const txt = res.content[0].text;
  assert.match(txt, /^\[order\.ts#[0-9A-F]{8}\]/, "skeleton must carry [path#HASH]");
  assert.match(txt, /Imports \(2 · :1\.\.2\): node:fs, node:path/);
  assert.match(txt, /Compute net order total in integer cents/);
  assert.match(txt, /export function computeNetTotal\(subtotalCents: number, discountBps: number\): number/);
  assert.match(txt, /throw new RangeError/);
  assert.match(txt, /export class OrderService/);
  assert.match(txt, /async submit\(orderId: string, cents: number\): Promise<\{ ok: boolean; id: string \}>/);
  assert.match(txt, /\[:\d+\.\.\d+\]/, "skeleton must attach :start..end anchors");
  assert.doesNotMatch(txt, /const a_40 =/, "dense interior statements must be collapsed");
  assert.ok(Buffer.byteLength(txt, "utf8") < 4096, `expected compact skeleton, got ${Buffer.byteLength(txt, "utf8")}B`);
});

// ============================================================================
// 3. Unambiguous `symbols?: string[]` + 16-File Batch `<=40 KB` Budgeting
// ============================================================================
test("3. read({ path, symbols: ['fnA', 'ClassB.methodC'] }) avoids comma-splitting AND 16-file batch stays <=42 KB with ZERO dropped files", async (t) => {
  const repo = makeTempDir("v88-batch-");
  t.after(() => {
    snapshots.clear();
    rmSync(repo, { recursive: true, force: true });
  });

  writeFileSync(
    join(repo, "multi.ts"),
    [
      `export function fnA(x: number): number {`,
      `  return x + 1;`,
      `}`,
      ``,
      `export function unusedMiddle(): string {`,
      `  return "SHOULD_NOT_BE_SHOWN";`,
      `}`,
      ``,
      `export class ClassB {`,
      `  methodC(name: string): string {`,
      `    return \`hello:\${name}\`;`,
      `  }`,
      `}`,
    ].join("\n") + "\n",
  );

  // Create 16 files (~4.5 KB each = ~72 KB combined, exceeding the 40 KB shared batch budget)
  const paths16 = [];
  for (let i = 1; i <= 16; i++) {
    const fname = `mod_${String(i).padStart(2, "0")}.ts`;
    paths16.push(fname);
    const body = [
      `export function handler_${i}(input: string): string {`,
      ...Array.from({ length: 95 }, (_, j) => `  const step_${i}_${j} = "${"x".repeat(25)}_${j}";`),
      `  return input + step_${i}_0;`,
      `}`,
    ].join("\n") + "\n";
    writeFileSync(join(repo, fname), body);
  }

  const pi = makeFakePi();
  registerReadTool(pi);
  const readTool = pi.tools.get("read");
  const ctx = makeCtx(repo, "v88-batch-sess");

  // 3a. Unambiguous symbols[] with dotted ClassB.methodC
  const symRes = await readTool.execute("sym1", { path: "multi.ts", symbols: ["fnA", "ClassB.methodC"] }, undefined, undefined, ctx);
  assert.equal(symRes.isError, undefined);
  const symTxt = symRes.content[0].text;
  assert.match(symTxt, /export function fnA/);
  assert.match(symTxt, /methodC\(name: string\): string/);
  assert.doesNotMatch(symTxt, /SHOULD_NOT_BE_SHOWN/);

  // 3b. 16-file batch stays <=42 KB and drops ZERO files
  const batchRes = await readTool.execute("batch16", { paths: paths16 }, undefined, undefined, ctx);
  assert.equal(batchRes.isError, undefined);
  const batchTxt = batchRes.content[0].text;
  const totalBytes = Buffer.byteLength(batchTxt, "utf8");
  assert.ok(totalBytes <= 42 * 1024, `16-file batch must stay <=42 KB (got ${totalBytes} bytes)`);
  assert.equal(batchRes.details.counts.omitted, 0, "zero requested files may be omitted");
  for (const fname of paths16) {
    assert.ok(batchTxt.includes(fname), `expected ${fname} present in batch output`);
  }
  assert.match(batchTxt, /outlined for 40 KB batch budget/, "overflow files must degrade cleanly to compact outlines");
  assert.match(batchTxt, /Continue: read\("mod_16\.ts:1\.\.\d+"\)/, "degraded files must provide exact :start..end continuation");
});

// ============================================================================
// 4. Compact `write` Receipt (No Body Echo) + Surgical `REPLACE BODY` in `edit`
// ============================================================================
test("4. write emits crisp receipt + [Symbols:] without echoing body, and REPLACE BODY preserves decorators & signatures across TS & Python", async (t) => {
  const repo = makeTempDir("v88-write-body-");
  t.after(() => {
    snapshots.clear();
    rmSync(repo, { recursive: true, force: true });
  });

  const tsSrc = [
    `/** Calculate price with inline object return type. */`,
    `export function calcPrice(cents: number, taxBps: number): { total: number; tax: number } {`,
    `  const tax = Math.round((cents * taxBps) / 10000);`,
    `  return { total: cents + tax, tax };`,
    `}`,
    ``,
    `export class PricingEngine {`,
    `  /** Apply flat discount. */`,
    `  calculate(amount: number): number {`,
    `    return amount - 10;`,
    `  }`,
    `}`,
  ].join("\n") + "\n";

  const writeRes = await executeWrite({ cwd: repo, path: "pricing.ts", content: tsSrc });
  assert.equal(writeRes.details.status, "success");
  assert.match(writeRes.text, /^\[pricing\.ts#[0-9A-F]{8}\] · 12 lines · \d+ bytes · written/);
  assert.match(writeRes.text, /\[Symbols:.*calcPrice 2\.\.5.*PricingEngine\.calculate 9\.\.11/);
  assert.doesNotMatch(writeRes.text, /1:\/\*\* Calculate price/, "write must NOT echo raw numbered file lines back into context");

  const hash1 = writeRes.details.files[0].hash;
  // Surgical REPLACE BODY on standalone function with inline object return type `{ total: number; tax: number }`
  // AND on class method `PricingEngine.calculate` in one atomic edit!
  const editRes = await applyPatch({
    cwd: repo,
    patch: [
      `[pricing.ts#${hash1}]`,
      `REPLACE BODY calcPrice:`,
      `+  const safeTax = Math.max(0, Math.round((cents * taxBps) / 10000));`,
      `+  return { total: cents + safeTax, tax: safeTax };`,
      `REPLACE BODY PricingEngine.calculate:`,
      `+{`,
      `+    return Math.max(0, amount - 25);`,
      `+  }`,
    ].join("\n"),
  });
  assert.equal(editRes.details.status, "success", `REPLACE BODY failed:\n${editRes.text}`);
  const afterTs = readFileSync(join(repo, "pricing.ts"), "utf8");
  assert.match(afterTs, /\/\*\* Calculate price with inline object return type\. \*\//, "JSDoc must be preserved");
  assert.match(afterTs, /export function calcPrice\(cents: number, taxBps: number\): \{ total: number; tax: number \} \{/, "signature + inline object return type must be preserved");
  assert.match(afterTs, /const safeTax = Math\.max/);
  assert.match(afterTs, /calculate\(amount: number\): number \{/);
  assert.match(afterTs, /return Math\.max\(0, amount - 25\);/);

  // Python decorated function REPLACE BODY
  const pySrc = [
    `def decorator(fn):`,
    `    return fn`,
    ``,
    `@decorator`,
    `def compute(x: int) -> int:`,
    `    return x + 1`,
  ].join("\n") + "\n";
  const pyWrite = await executeWrite({ cwd: repo, path: "calc.py", content: pySrc });
  const pyEdit = await applyPatch({
    cwd: repo,
    patch: `[calc.py#${pyWrite.details.files[0].hash}]\nREPLACE BODY compute:\n+    return x * 10`,
  });
  assert.equal(pyEdit.details.status, "success", `Python REPLACE BODY failed:\n${pyEdit.text}`);
  const afterPy = readFileSync(join(repo, "calc.py"), "utf8");
  assert.match(afterPy, /@decorator\ndef compute\(x: int\) -> int:\n    return x \* 10/);
});

// ============================================================================
// 5. Contract-Surface Diff (`diff({ view: "api" })`)
// ============================================================================
test("5. diff({ view: 'api' }) outputs <2 KB contract-surface diff with added/modified exports, config keys, [cosmetic only], and unmodified static callers", async (t) => {
  const repo = makeTempDir("v88-diff-api-");
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
  });
  initGitRepo(repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node --test" } }, null, 2) + "\n");
  writeFileSync(join(repo, "src/pricing.ts"), `export function applyDiscount(cents: number): number {\n  return cents;\n}\n`);
  writeFileSync(join(repo, "src/checkout.ts"), `import { applyDiscount } from "./pricing.ts";\nexport const total = applyDiscount(500);\n`);
  writeFileSync(join(repo, "src/format.ts"), `export function fmt(n: number): string {\n  return String(n);\n}\n`);
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

  // Mutate signature in pricing.ts + add exported interface, add script key in package.json, make cosmetic-only edit in format.ts, leave checkout.ts untouched!
  writeFileSync(
    join(repo, "src/pricing.ts"),
    `export interface DiscountPolicy { maxBps: number }\nexport function applyDiscount(cents: number, bps: number): number {\n  return Math.round(cents * (1 - bps / 10000));\n}\n`,
  );
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node --test", bench: "node bench.mjs" } }, null, 2) + "\n");
  writeFileSync(join(repo, "src/format.ts"), `// cosmetic comment\nexport function fmt(n: number): string {\n  return String(n);\n}\n`);

  const pi = makeFakePi();
  registerDiffTool(pi);
  const diffTool = pi.tools.get("diff");
  const ctx = makeCtx(repo, "v88-diff-api-sess");

  const res = await diffTool.execute("d1", { view: "api" }, undefined, undefined, ctx);
  assert.equal(res.isError, undefined);
  const txt = res.content[0].text;
  assert.ok(Buffer.byteLength(txt, "utf8") <= 2048, `view:'api' must stay <2 KB (got ${Buffer.byteLength(txt, "utf8")}B)`);
  assert.match(txt, /\+ export interface DiscountPolicy/);
  assert.match(txt, /~ applyDiscount:.*->.*bps: number/);
  assert.match(txt, /\+ scripts\.bench: "node bench\.mjs"/);
  assert.match(txt, /src\/format\.ts: \[cosmetic only\]/);
  assert.match(txt, /Unmodified static callers of changed signatures:/);
  assert.match(txt, /applyDiscount \(src\/pricing\.ts\): src\/checkout\.ts/);
});

// ============================================================================
// 6. Small-Repo (`<=15` files) Flat File List in Project Map + `(.git hidden)` in `ls`/`find`
// ============================================================================
test("6. Project Map lists flat files for <=15-file repos (omits for >15) AND ls/find name (.git hidden) instead of opaque '1 excluded'", async (t) => {
  const smallRepo = makeTempDir("v88-small-repo-");
  const bigRepo = makeTempDir("v88-big-repo-");
  t.after(() => {
    rmSync(smallRepo, { recursive: true, force: true });
    rmSync(bigRepo, { recursive: true, force: true });
  });

  initGitRepo(smallRepo);
  mkdirSync(join(smallRepo, "src"), { recursive: true });
  writeFileSync(join(smallRepo, "package.json"), '{"name":"tiny"}\n');
  writeFileSync(join(smallRepo, "README.md"), "# Tiny\n");
  writeFileSync(join(smallRepo, "src/db.ts"), "export const db = 1;\n");
  writeFileSync(join(smallRepo, "src/index.ts"), 'import { db } from "./db.ts";\nexport const x = db;\n');

  const smallMap = buildProjectMap(smallRepo, { skipGitDirty: true });
  assert.ok(smallMap, "small repo must build Project Map");
  assert.match(smallMap.mapText, /- Files \(4\): /);
  for (const rel of ["package.json", "README.md", "src/db.ts", "src/index.ts"]) {
    assert.ok(smallMap.mapText.includes(rel), `Project Map must list ${rel}`);
  }

  initGitRepo(bigRepo);
  mkdirSync(join(bigRepo, "src"), { recursive: true });
  writeFileSync(join(bigRepo, "package.json"), '{"name":"bigger"}\n');
  for (let i = 1; i <= 18; i++) writeFileSync(join(bigRepo, `src/f${i}.ts`), `export const f${i} = ${i};\n`);
  const bigMap = buildProjectMap(bigRepo, { skipGitDirty: true });
  assert.ok(bigMap);
  assert.doesNotMatch(bigMap.mapText, /- Files \(\d+\):/, ">15-file repo must omit flat file list");

  // Live ls & find on smallRepo (which has `.git` as its only excluded entry!)
  const pi = makeFakePi();
  registerLsTool(pi);
  registerFindTool(pi);
  const lsTool = pi.tools.get("ls");
  const findTool = pi.tools.get("find");
  const ctx = makeCtx(smallRepo, "v88-ls-git-sess");

  const lsRes = await lsTool.execute("ls1", { view: "tree" }, undefined, undefined, ctx);
  assert.doesNotMatch(lsRes.content[0].text, /· 1 excluded/, `ls must not print opaque '1 excluded':\n${lsRes.content[0].text}`);
  assert.match(lsRes.content[0].text, /\(\.git hidden\)/);

  const findRes = await findTool.execute("find1", { pattern: "*" }, undefined, undefined, ctx);
  assert.doesNotMatch(findRes.content[0].text, /· 1 excluded/, `find must not print opaque '1 excluded':\n${findRes.content[0].text}`);
  assert.match(findRes.content[0].text, /\(\.git hidden\)/);
});

// ============================================================================
// 7. Zero Duplicate & Zero Off-Scope AGENTS.md Injection + Soul Prompt Checks
// ============================================================================
test("7. Zero duplicate or off-scope AGENTS.md injection on find/read AND SYSTEM.md/APPEND_SYSTEM.md driver refinements + valid jeito_rev", async (t) => {
  const repo = makeTempDir("v88-agents-dedupe-");
  const extRepo = makeTempDir("v88-agents-ext-");
  const sess = "v88-agents-sess";
  const sessExt = "v88-agents-ext-sess";
  t.after(() => {
    resetSubfolderConventionState(sess);
    resetSubfolderConventionState(sessExt);
    snapshots.clear();
    rmSync(repo, { recursive: true, force: true });
    rmSync(extRepo, { recursive: true, force: true });
  });

  // 7a. Scope-gated find: frontend/src/workbench vs unrelated ways-of-working
  initGitRepo(repo);
  mkdirSync(join(repo, "frontend/src/workbench"), { recursive: true });
  mkdirSync(join(repo, "ways-of-working/growing-the-workspace"), { recursive: true });
  writeFileSync(join(repo, "frontend/src/workbench/AGENTS.md"), "# Workbench Rules\nKeep OptionSwitcher pure.\n");
  writeFileSync(join(repo, "frontend/src/workbench/OptionSwitcher.tsx"), "export const OptionSwitcher = () => null;\n");
  writeFileSync(join(repo, "ways-of-working/AGENTS.md"), "# Unrelated Ways Of Working\n");
  writeFileSync(join(repo, "ways-of-working/growing-the-workspace/AGENTS.md"), "# Unrelated Growing Doc\n");
  writeFileSync(join(repo, "ways-of-working/growing-the-workspace/OptionSwitcher-notes.md"), "# Notes\n");

  const pi = makeFakePi();
  registerFindTool(pi);
  const findTool = pi.tools.get("find");
  const ctx = makeCtx(repo, sess);

  const findRes = await findTool.execute("fa1", { pattern: "*OptionSwitcher*" }, undefined, undefined, ctx);
  const findTxt = findRes.content[0].text;
  const wbMatches = findTxt.match(/frontend\/src\/workbench\/AGENTS\.md/g) ?? [];
  assert.equal(wbMatches.length, 1, `workbench AGENTS.md must appear at most once:\n${findTxt}`);
  assert.doesNotMatch(findTxt, /ways-of-working\/.*AGENTS\.md/, `find must NOT inject unrelated ways-of-working AGENTS.md:\n${findTxt}`);

  // 7b. Deduplication when both [Subfolder Conventions] and --- Folder instructions: --- appear
  const doubled = [
    "Result body",
    "",
    "[Subfolder Conventions · frontend/src/workbench/AGENTS.md#AABBCCDD]",
    "1:# Workbench Rules",
    "",
    "--- Folder instructions: frontend/src/workbench/AGENTS.md ---",
    "# Workbench Rules",
  ].join("\n");
  const deduped = deduplicateFolderInstructionsText(doubled, { sessionId: sess, root: repo });
  assert.equal((deduped.match(/frontend\/src\/workbench\/AGENTS\.md/g) ?? []).length, 1);

  // 7c. Repo with `.pi/extensions/read-folder-agents.ts` skips AGENTS.md in primeSubfolderConventions
  initGitRepo(extRepo);
  mkdirSync(join(extRepo, ".pi/extensions"), { recursive: true });
  mkdirSync(join(extRepo, "frontend/src/workbench"), { recursive: true });
  writeFileSync(join(extRepo, ".pi/extensions/read-folder-agents.ts"), 'import { collectFolderAgentsForPaths } from "../../scripts/agents/deliver-folder-agents.mjs";\n');
  writeFileSync(join(extRepo, "frontend/src/workbench/AGENTS.md"), "# Workbench Rules\n");
  writeFileSync(join(extRepo, "frontend/src/workbench/OptionSwitcher.tsx"), "export const x = 1;\n");
  const skipped = await primeSubfolderConventions({
    sessionId: sessExt,
    cwd: extRepo,
    targetPath: join(extRepo, "frontend/src/workbench/OptionSwitcher.tsx"),
    projectRoot: extRepo,
  });
  assert.equal(skipped, undefined, "repos with local read-folder-agents extension must skip AGENTS.md in subfolder-conventions to prevent double printing");

  // 7d. Verify config/SYSTEM.md and config/APPEND_SYSTEM.md driver-retrospect refinements + valid jeito_rev
  const systemMd = readFileSync(new URL("../../../config/SYSTEM.md", import.meta.url), "utf8");
  const appendMd = readFileSync(new URL("../../../config/APPEND_SYSTEM.md", import.meta.url), "utf8");
  assert.doesNotMatch(systemMd, /Subtraction\)?\s+rival/i, "SYSTEM.md must not contain internal 'Subtraction rival' jargon");
  assert.doesNotMatch(appendMd, /subtraction\)\s+rival/i, "APPEND_SYSTEM.md must not contain internal 'subtraction rival' jargon");
  assert.match(systemMd, /Stress-Test Your Own Recommendation/);
  assert.match(systemMd, /<=5` lines[\s\S]*<=15` concise lines/);
  assert.match(appendMd, /<=5` lines[\s\S]*<=15` concise lines/);
  const parsedAppend = parsePromptSections(appendMd);
  assert.equal(parsedAppend.jeitoRev, parsedAppend.bodyRev, "APPEND_SYSTEM.md jeito_rev must match computed bodyRev");
});
