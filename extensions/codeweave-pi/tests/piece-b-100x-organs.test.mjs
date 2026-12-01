// Piece B — 100x Organ Engine Fixes L3 Regression Suite
// Tests all 5 engine fixes end-to-end with zero mocks against real git, real pi-nav, real APFS CoW worlds, and real node:sqlite:
// 1. Complete removal of regex ADR clause scraping (NORMATIVE_CLAUSE_RE / extractNormativeAdrClauses / findGoverningAdrExcerpt)
// 2. refs(view:"state") 2–3 hop modular path/handle tracing + READ_AWAIT_WRITE + Honesty Law
// 3. refs(view:"compare") post-edit barrel edge preservation + CardA..D sibling family + Interfaces header + neighborhood polish
// 4. verify.test({ mutants: true }) expanded arithmetic/math/boundary synthesis + dual schema keys
// 5. intent.why fresh-repo commit+ADR recall & target parsing + tx.fork guard-stripping/TAP/ANSI + diff(behavior) ANSI/complete/HEAD~1..HEAD

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { buildStateMap } from "../src/core/state-map.ts";
import { buildCausalNeighborhood, buildConnectedSlice } from "../src/core/connected-slice.ts";
import { resolveReadEdges, clearEdgesFooterShown, invalidateEdgesCache } from "../src/core/edges-footer.ts";
import { graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { resolveStructuralBlocks } from "../src/core/structural-block-resolver.ts";
import { runDiffMutants, synthesizeMutantsForChanges } from "../src/core/diff-mutants.ts";
import { clearWhyArcCaches, queryAgentAssumptions, queryHumanWhyArcs, recordAgentAssumption, recordHumanWhyArc } from "../src/core/human-why-arcs.ts";
import { normalizeFindArgs, normalizeLsArgs } from "../src/core/intent-normalizer.ts";
import { analyzeSurfaceAndPlumbing, classifyTestFailureOutput, shootoutWorlds } from "../src/core/world-engine.ts";
import { computeBehavioralDiff } from "../src/core/behavioral-diff.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { probeTestInWorld, cleanupSessionWorlds } from "../src/core/world-engine.ts";
import { validateLspPaths, shutdownLspValidation } from "../src/core/lsp-validation.ts";
import { structuredLspResult } from "../src/core/structured-output.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = realpathSync(resolve(THIS_DIR, ".."));

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(root) {
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "test@jeito.local"]);
  git(root, ["config", "user.name", "Jeito Test"]);
}

function makeFakePi() {
  const tools = new Map();
  return {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    registerShortcut() {},
    on() {},
    sendMessage() {},
    tool(name) { return tools.get(name); },
  };
}

// ---------------------------------------------------------------------------
// 1. ADR Regex Clause Scraping 100% Dead (While Passive Docs & Vault Links Live)
// ---------------------------------------------------------------------------
test("1. Kill ADR regex clause scraping completely across src/core while preserving passive docs: links", async (t) => {
  for (const rel of [
    "src/core/doc-code-index.ts",
    "src/core/edges-footer.ts",
    "src/core/connected-slice.ts",
  ]) {
    const src = readFileSync(join(EXT_ROOT, rel), "utf8");
    assert.doesNotMatch(src, /\bNORMATIVE_CLAUSE_RE\b/, `${rel} must not contain NORMATIVE_CLAUSE_RE`);
    assert.doesNotMatch(src, /\bextractNormativeAdrClauses(?:Core)?\b/, `${rel} must not contain extractNormativeAdrClauses`);
    assert.doesNotMatch(src, /\bfindGoverningAdrExcerpt\b/, `${rel} must not contain findGoverningAdrExcerpt`);
  }

  const root = makeTempDir("pieceb-no-adr-scrape-");
  t.after(() => {
    clearEdgesFooterShown();
    invalidateEdgesCache();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "docs", "adr"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "docs", "adr", "0001-strict-auth.md"),
    [
      "---",
      "code: [src/auth.ts]",
      "---",
      "# ADR 0001",
      "Tokens MUST NEVER bypass signature checks.",
      "Callers MUST reject expired tokens immediately.",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "src", "auth.ts"), "export function verifyToken(raw: string): boolean { return raw.startsWith('Bearer '); }\n");
  writeFileSync(join(root, "src", "api.ts"), "import { verifyToken } from './auth.ts';\nexport function handle(h: string) { return verifyToken(h); }\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "init"]);

  const edges = await resolveReadEdges({
    cwd: root,
    canonicalPath: join(root, "src", "auth.ts"),
    projectRoot: root,
    symbolHint: "verifyToken",
  });
  assert.ok(edges, "expected edges");
  assert.ok(edges.docs.includes("docs/adr/0001-strict-auth.md"), `passive docs: link must remain: ${JSON.stringify(edges.docs)}`);
  assert.equal("normativeClauses" in edges, false, "normativeClauses must be removed from resolveReadEdges");

  const slice = await buildConnectedSlice({ cwd: root, spec: "src/auth.ts::verifyToken" });
  assert.equal(slice.ok, true);
  assert.equal("governingAdr" in slice, false, "governingAdr must be removed from buildConnectedSlice");
  assert.equal("normativeClauses" in slice, false, "normativeClauses must be removed from buildConnectedSlice");
  assert.doesNotMatch(slice.text, /Governing ADR|\[ADR\]/);

  const nb = await buildCausalNeighborhood({ cwd: root, target: "src/auth.ts::verifyToken" });
  assert.equal(nb.ok, true);
  assert.equal("governingAdr" in nb, false, "governingAdr must be removed from buildCausalNeighborhood");
  assert.doesNotMatch(nb.text, /Governing ADR|\[ADR\]/);
});

// ---------------------------------------------------------------------------
// 2. refs(view: "state") 2–3 Hop Modular Getters + READ_AWAIT_WRITE + Honesty Law
// ---------------------------------------------------------------------------
test("2. refs(view:'state') traces 2–3 hop path/handle accessors (A4 modular replica), flags READ_AWAIT_WRITE, and enforces Honesty Law", async (t) => {
  const root = makeTempDir("pieceb-state-modular-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src", "db"), { recursive: true });
  mkdirSync(join(root, "src", "ledger"), { recursive: true });
  mkdirSync(join(root, "src", "bookings"), { recursive: true });

  writeFileSync(
    join(root, "src", "config.ts"),
    [
      'import { join } from "node:path";',
      'export function getDataDir(): string { return process.env.DATA_DIR || join(process.cwd(), "data"); }',
      'export function getLedgerDbPath(): string { return join(getDataDir(), "ledger.db"); }',
      'export function getAuditJournalPath(): string { return join(getDataDir(), "audit-journal.json"); }',
      'export function getOrphanStorePath(): string { return join(getDataDir(), "orphan-store.db"); }',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "db", "connection.ts"),
    [
      'import { DatabaseSync } from "node:sqlite";',
      'import { getLedgerDbPath } from "../config.ts";',
      "let cached: DatabaseSync | null = null;",
      "export function getDb(): DatabaseSync {",
      "  const dbPath = getLedgerDbPath();",
      "  if (cached) return cached;",
      "  const db = new DatabaseSync(dbPath);",
      '  db.exec("PRAGMA journal_mode = WAL;");',
      "  cached = db;",
      "  return db;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "ledger", "store.ts"),
    [
      'import { getDb } from "../db/connection.ts";',
      "export function upsertAccount(id: string, bal: number) {",
      "  const db = getDb();",
      '  db.prepare("INSERT OR REPLACE INTO accounts (id, balance_cents) VALUES (?, ?)").run(id, bal);',
      "}",
      "export function getAccount(id: string) {",
      "  const db = getDb();",
      '  return db.prepare("SELECT id, balance_cents FROM accounts WHERE id = ?").get(id);',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "bookings", "inventory.ts"),
    [
      'import { getDb } from "../db/connection.ts";',
      "export function reserveSeats(eventId: string, seats: number) {",
      "  const db = getDb();",
      "  const updated = db",
      "    .prepare(",
      '      "UPDATE events SET seats_remaining = seats_remaining - ? WHERE id = ? RETURNING seats_remaining"',
      "    )",
      "    .get(seats, eventId);",
      "  return updated;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "bookings", "service.ts"),
    [
      'import { getDb } from "../db/connection.ts";',
      "export function recordBooking(id: string) {",
      "  const db = getDb();",
      '  db.prepare("INSERT INTO bookings (id) VALUES (?)").run(id);',
      "}",
      "export function listBookings() {",
      "  const db = getDb();",
      '  return db.prepare("SELECT * FROM bookings").all();',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "ledger", "audit.ts"),
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import { getAuditJournalPath } from "../config.ts";',
      "export async function appendAuditEntry(entry: unknown) {",
      "  const p = getAuditJournalPath();",
      '  const items = JSON.parse(readFileSync(p, "utf8"));',
      "  await Promise.resolve();",
      "  items.push(entry);",
      '  writeFileSync(p, JSON.stringify(items), "utf8");',
      "}",
      "export function compactAuditJournal(journalPath: string, max: number) {",
      '  const items = JSON.parse(readFileSync(journalPath, "utf8"));',
      '  writeFileSync(journalPath, JSON.stringify(items.slice(-max)), "utf8");',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "ledger", "compactor.ts"),
    [
      'import { getAuditJournalPath } from "../config.ts";',
      'import { compactAuditJournal } from "./audit.ts";',
      "export function startCompactor() {",
      "  return setInterval(() => {",
      "    const p = getAuditJournalPath();",
      "    compactAuditJournal(p, 100);",
      "  }, 5000);",
      "}",
      "",
    ].join("\n"),
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "init modular ledger"]);

  const pi = makeFakePi();
  registerRefsTool(pi);
  const refsTool = pi.tool("refs");

  // 2a. ledger.db traced through getLedgerDbPath() -> getDb() -> 3 writer files + readers
  const dbRes = await refsTool.execute("st-ledger", { target: "ledger.db" }, undefined, undefined, { cwd: root });
  const dbState = dbRes.structuredContent.state;
  assert.equal(dbState.ok, true);
  assert.equal(dbState.complete, true, `expected complete=true on resolved ledger.db:\n${dbState.text}`);
  const dbWriterFiles = new Set(dbState.writers.map(w => w.path));
  assert.ok(dbWriterFiles.has("src/ledger/store.ts"), `missing store.ts writer:\n${dbState.text}`);
  assert.ok(dbWriterFiles.has("src/bookings/inventory.ts"), `missing inventory.ts multi-line writer:\n${dbState.text}`);
  assert.ok(dbWriterFiles.has("src/bookings/service.ts"), `missing service.ts writer:\n${dbState.text}`);
  assert.ok(dbState.readers.some(r => r.path === "src/ledger/store.ts"), `missing store.ts reader:\n${dbState.text}`);
  assert.ok(dbState.risks.some(r => /multi-writer/i.test(r)), `expected multi-writer risk: ${JSON.stringify(dbState.risks)}`);

  // 2b. audit-journal.json traced through getAuditJournalPath() -> audit.ts (READ_AWAIT_WRITE) + compactor.ts (timer/interval)
  const ajState = await buildStateMap("audit-journal.json", { cwd: root });
  assert.equal(ajState.ok, true);
  assert.equal(ajState.complete, true, ajState.text);
  assert.ok(ajState.writers.some(w => w.path === "src/ledger/audit.ts"), ajState.text);
  assert.ok(
    ajState.writers.some(w => w.path === "src/ledger/compactor.ts" && w.contexts.includes("timer/interval")),
    `expected compactor.ts timer/interval writer:\n${ajState.text}`,
  );
  assert.ok(
    ajState.risks.some(r => r.includes("READ_AWAIT_WRITE")),
    `expected READ_AWAIT_WRITE TOCTOU risk:\n${JSON.stringify(ajState.risks)}`,
  );

  // 2c. Honesty Law: getter with 0 resolved callers NEVER reports complete: true
  const orphanRes = await refsTool.execute("st-orphan", { target: "orphan-store.db" }, undefined, undefined, { cwd: root });
  assert.equal(orphanRes.structuredContent.complete, false, "unresolved accessor must NEVER return complete: true");
  assert.equal(orphanRes.structuredContent.state.complete, false);
  assert.ok(
    (orphanRes.structuredContent.state.unresolvedAccessors ?? []).some(u => u.includes("getOrphanStorePath")),
    `expected unresolvedAccessors to name getOrphanStorePath: ${JSON.stringify(orphanRes.structuredContent.state)}`,
  );
});

// ---------------------------------------------------------------------------
// 3. refs(view: "compare") Post-Edit Barrel Preservation + CardA..D Sibling Family + Neighborhood Polish
// ---------------------------------------------------------------------------
test("3. refs(view:'compare') preserves barrel prodCallers after edit, discovers CardA..D siblings, fixes Interfaces header, and polishes neighborhood", async (t) => {
  const root = makeTempDir("pieceb-refs-compare-");
  t.after(() => {
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src", "panels"), { recursive: true });
  mkdirSync(join(root, "src", "components"), { recursive: true });
  mkdirSync(join(root, "src", "lonely"), { recursive: true });
  mkdirSync(join(root, "src", "many"), { recursive: true });

  // 3a. A3 barrel topology: App.tsx -> panels/index.ts -> Billing/Members/Security/UsagePanel.tsx
  for (const name of ["BillingPanel", "MembersPanel", "SecurityPanel", "UsagePanel"]) {
    writeFileSync(
      join(root, "src", "panels", `${name}.tsx`),
      [
        `export interface ${name}Props { orgId: string; active: boolean; }`,
        `export function ${name}({ orgId, active }: ${name}Props) {`,
        `  return active ? orgId : "";`,
        "}",
        "",
      ].join("\n"),
    );
  }
  writeFileSync(
    join(root, "src", "panels", "index.ts"),
    [
      'export { BillingPanel } from "./BillingPanel.tsx";',
      'export { MembersPanel } from "./MembersPanel.tsx";',
      'export { SecurityPanel } from "./SecurityPanel.tsx";',
      'export { UsagePanel } from "./UsagePanel.tsx";',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "App.tsx"),
    [
      'import { BillingPanel, MembersPanel, SecurityPanel, UsagePanel } from "./panels";',
      "export function App(orgId: string) {",
      "  return [",
      "    BillingPanel({ orgId, active: true }),",
      "    MembersPanel({ orgId, active: true }),",
      "    SecurityPanel({ orgId, active: true }),",
      "    UsagePanel({ orgId, active: true }),",
      "  ];",
      "}",
      "",
    ].join("\n"),
  );

  // 3b. CardA..D component family (each with distinct CardXProps, no shared local imports for CardA)
  writeFileSync(join(root, "src", "components", "useTelemetry.ts"), "export function useTelemetry(name: string) { return { track(ev: string) { return name + ev; } }; }\n");
  writeFileSync(
    join(root, "src", "components", "CardA.tsx"),
    [
      "export interface CardAProps { title: string; value: string; }",
      "export function CardA({ title, value }: CardAProps) { return `${title}:${value}`; }",
      "",
    ].join("\n"),
  );
  for (const name of ["CardB", "CardC", "CardD"]) {
    writeFileSync(
      join(root, "src", "components", `${name}.tsx`),
      [
        'import { useTelemetry } from "./useTelemetry.ts";',
        `export interface ${name}Props { title: string; value: string; onTrack?: (ev: string) => void; }`,
        `export function ${name}({ title, value, onTrack }: ${name}Props) {`,
        `  const t = useTelemetry("${name}");`,
        `  onTrack?.(t.track("click"));`,
        "  return `${title}:${value}`;",
        "}",
        "",
      ].join("\n"),
    );
  }

  // 3b-ii. Lone file with interface (for Interfaces header check when siblings === 0)
  writeFileSync(
    join(root, "src", "lonely", "Solo.ts"),
    "export interface SoloContract { id: string; }\nexport function useSolo(x: SoloContract) { return x.id; }\n",
  );

  // 3c. 7 prod callers for neighborhood "showing K of N" + interface/type outline kind check
  writeFileSync(
    join(root, "src", "many", "types.ts"),
    [
      "export interface CoreRequest {",
      "  id: string;",
      "  amount: number;",
      "}",
      "export type CoreStatus = {",
      "  ok: boolean;",
      "  code: number;",
      "};",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "many", "core.ts"),
    [
      'import type { CoreRequest, CoreStatus } from "./types.ts";',
      "export function runCore(req: CoreRequest): CoreStatus {",
      "  return { ok: req.amount > 0, code: 200 };",
      "}",
      "",
    ].join("\n"),
  );
  for (let i = 1; i <= 7; i++) {
    writeFileSync(
      join(root, "src", "many", `caller_${i}.ts`),
      `import { runCore } from "./core.ts";\nexport function call${i}() { return runCore({ id: "${i}", amount: ${i} }); }\n`,
    );
  }

  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "init compare fixtures"]);
  await graphSyncWithPiNav({ root, force: true });

  const pi = makeFakePi();
  registerRefsTool(pi);
  const refsTool = pi.tool("refs");

  // Pre-edit compare on BillingPanel
  const beforeCmp = await refsTool.execute("cmp-before", { target: "src/panels/BillingPanel.tsx", view: "compare" }, undefined, undefined, { cwd: root });
  const beforeMembers = beforeCmp.structuredContent.comparison.siblings.find(s => s.path === "src/panels/MembersPanel.tsx");
  assert.ok(beforeMembers, `expected MembersPanel before edit: ${beforeCmp.content[0].text}`);
  assert.equal(beforeMembers.prodCallers, 1, `expected prodCallers=1 before edit: ${JSON.stringify(beforeMembers)}`);
  assert.deepEqual(beforeMembers.outliers, []);

  // Edit MembersPanel.tsx: shift declaration line AND add a new helper symbol (triggers both node_ids_changed and changed_syms!)
  writeFileSync(
    join(root, "src", "panels", "MembersPanel.tsx"),
    [
      "// Refactored panel header comment (shifts MembersPanel startLine!)",
      "function formatOrg(id: string) { return id.trim(); }",
      "export interface MembersPanelProps { orgId: string; active: boolean; }",
      "export function MembersPanel({ orgId, active }: MembersPanelProps) {",
      '  return active ? formatOrg(orgId) : "";',
      "}",
      "",
    ].join("\n"),
  );
  // Incremental targeted sync of ONLY the edited file (exact path triggered by edit tool!)
  await graphSyncWithPiNav({ root, paths: [join(root, "src", "panels", "MembersPanel.tsx")] });

  const afterCmp = await refsTool.execute("cmp-after", { target: "src/panels/BillingPanel.tsx", view: "compare" }, undefined, undefined, { cwd: root });
  const afterMembers = afterCmp.structuredContent.comparison.siblings.find(s => s.path === "src/panels/MembersPanel.tsx");
  assert.ok(afterMembers, `expected MembersPanel after edit: ${afterCmp.content[0].text}`);
  assert.equal(afterMembers.prodCallers, 1, `barrel prodCallers MUST survive post-edit incremental sync:\n${afterCmp.content[0].text}`);
  assert.equal(
    afterMembers.outliers.some(o => /test-only|not co-wired/i.test(o)),
    false,
    `must NOT emit false test-only / not-cowired outlier after edit:\n${afterCmp.content[0].text}`,
  );

  // 3b. CardA..D sibling discovery
  const cardCmp = await refsTool.execute("cmp-cards", { target: "src/components/CardA.tsx", view: "compare" }, undefined, undefined, { cwd: root });
  const cardSibs = cardCmp.structuredContent.comparison.siblings;
  assert.equal(cardSibs.length, 4, `expected 4 CardA..D siblings, got:\n${cardCmp.content[0].text}`);
  const cardA = cardSibs.find(s => s.path === "src/components/CardA.tsx");
  assert.ok(cardA?.outliers.some(o => /onTrack/.test(o)), `expected CardA missing onTrack outlier:\n${cardCmp.content[0].text}`);

  // 3b-ii. Solo file with interface must not contradict comparison.interfaces with "Interfaces: none"
  const soloCmp = await refsTool.execute("cmp-solo", { target: "src/lonely/Solo.ts", view: "compare" }, undefined, undefined, { cwd: root });
  if (soloCmp.structuredContent.comparison.interfaces.length > 0) {
    assert.doesNotMatch(soloCmp.content[0].text, /^Interfaces: none$/m);
  }

  // 3c. Outline kinds: interface_declaration -> "interface", type_alias_declaration -> "type" (never "class")
  const typesText = readFileSync(join(root, "src", "many", "types.ts"), "utf8");
  const blocksRes = await resolveStructuralBlocks({ path: join(root, "src", "many", "types.ts"), text: typesText });
  assert.ok(blocksRes?.blocks?.length >= 2, JSON.stringify(blocksRes));
  const ifaceBlock = blocksRes.blocks.find(b => b.label.includes("CoreRequest"));
  const typeBlock = blocksRes.blocks.find(b => b.label.includes("CoreStatus"));
  assert.equal(ifaceBlock?.kind, "interface", `interface must be kind="interface", got ${JSON.stringify(ifaceBlock)}`);
  assert.equal(typeBlock?.kind, "type", `type alias must be kind="type", got ${JSON.stringify(typeBlock)}`);

  // 3c-ii. Neighborhood deduplicates seen/__seen and prints "showing K of N" when capped
  const nb = await buildCausalNeighborhood({ cwd: root, target: "src/many/core.ts::runCore", limit: 3 });
  assert.equal(nb.ok, true);
  assert.equal("__seen" in nb, false, "CausalNeighborhoodResult must not duplicate __seen");
  assert.ok(nb.seen.length > 0);
  assert.equal(nb.totalCallers, 7);
  assert.match(nb.text, /Callers \(showing \d+ of 7\):/, `expected showing K of 7 header:\n${nb.text}`);
});

// ---------------------------------------------------------------------------
// 4. diff-mutants Expanded Arithmetic / Math / Boundary Synthesis + Dual Schema Keys
// ---------------------------------------------------------------------------
test("4. diff-mutants synthesizes 10+ arithmetic/math/boundary/logic mutants across pricing functions and exposes dual schema keys", async (t) => {
  const root = makeTempDir("pieceb-mutants-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });

  const stageDiscount = [
    "export function applyDiscount(cents: number, rate: number, isVip: boolean): number {",
    "  const raw = isVip && rate > 0 ? Math.floor(cents * (1 - rate)) : cents;",
    "  return Math.max(0, raw - 5);",
    "}",
    "",
  ].join("\n");
  const stageTax = [
    "export function applyTax(cents: number, taxBps: number): number {",
    "  if (cents <= 0 || taxBps === 0) return cents;",
    "  const tax = Math.round((cents * taxBps) / 10000);",
    "  return cents + tax;",
    "}",
    "",
  ].join("\n");

  writeFileSync(join(root, "src", "discount.ts"), "export function applyDiscount(cents: number, _r: number, _v: boolean) { return cents; }\n");
  writeFileSync(join(root, "src", "tax.ts"), "export function applyTax(cents: number, _b: number) { return cents; }\n");
  writeFileSync(
    join(root, "test", "pricing.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { applyDiscount } from "../src/discount.ts";',
      'import { applyTax } from "../src/tax.ts";',
      'test("pricing basics", () => {',
      "  assert.equal(applyDiscount(1000, 0.1, true), 895);",
      "  assert.equal(applyDiscount(1000, 0.1, false), 995);",
      "  assert.equal(applyTax(1000, 2000), 1200);",
      "  assert.equal(applyTax(0, 2000), 0);",
      "});",
      "",
    ].join("\n"),
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "initial pricing"]);

  // Now apply the real arithmetic implementation in worktree
  writeFileSync(join(root, "src", "discount.ts"), stageDiscount);
  writeFileSync(join(root, "src", "tax.ts"), stageTax);

  const modifiedByFile = new Map([
    ["src/discount.ts", new Set([1, 2, 3, 4])],
    ["src/tax.ts", new Set([1, 2, 3, 4])],
  ]);
  const synthesized = await synthesizeMutantsForChanges({ root, modifiedByFile, maxMutants: 24 });
  assert.ok(synthesized.length >= 10, `expected >= 10 mutants across 2 pricing functions, got ${synthesized.length}`);
  const kinds = new Set(synthesized.map(m => m.kind));
  assert.ok(kinds.has("arithmetic"), `expected arithmetic mutants: ${JSON.stringify([...kinds])}`);
  assert.ok(kinds.has("math_fn"), `expected math_fn mutants: ${JSON.stringify([...kinds])}`);
  assert.ok(kinds.has("boundary"), `expected boundary mutants: ${JSON.stringify([...kinds])}`);

  const mutRes = await runDiffMutants({
    cwd: root,
    testCmd: "node --test test/pricing.test.mjs",
    maxMutants: 16,
    timeoutMs: 10_000,
  });
  assert.ok(mutRes.mutantsSynthesized >= 10, `expected >=10 synthesized, got ${mutRes.mutantsSynthesized}`);
  assert.equal(mutRes.killed, mutRes.killedCount, "killed must mirror killedCount");
  assert.equal(mutRes.survived, mutRes.survivingMutants.length, "survived must mirror survivingMutants.length");
  assert.deepEqual(mutRes.survivors, mutRes.survivingMutants, "survivors must mirror survivingMutants");
});

// ---------------------------------------------------------------------------
// 5. intent.why Fresh-Repo Recall + tx.fork Guard Safety & TAP/ANSI + diff(behavior)
// ---------------------------------------------------------------------------
test("5a. intent.why recalls git commits + docs/adr-*.md on fresh repo and accepts single-colon, double-colon, and bare file paths", async (t) => {
  const root = makeTempDir("pieceb-intent-why-");
  const stateHome = makeTempDir("pieceb-intent-state-");
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  process.env.PI_NAV_STATE_HOME = stateHome;
  clearWhyArcCaches();
  t.after(() => {
    clearWhyArcCaches();
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  initGitRepo(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "docs", "adr-001-rounding.md"),
    [
      "# ADR-001: Banker's Rounding for EUR Invoices",
      "",
      "## Context",
      "EU VAT reconciliation requires deterministic half-even (banker's) rounding at invoice finalization.",
      "",
      "## Decision",
      "`calculateInvoice` in `src/pricing.ts` MUST use half-even banker's rounding (`bankersRound`) before VAT.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "pricing.ts"),
    [
      "export function bankersRound(n: number): number { return Math.round(n); }",
      "export function calculateInvoice(subtotal: number): number { return bankersRound(subtotal * 1.2); }",
      "",
    ].join("\n"),
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "feat(pricing): implement EUR banker's rounding per ADR-001"]);

  // Register extension to test the actual `intent.why` codemode bridge handler!
  const pi = makeFakePi();
  jeitoCodeweavePiExtension(pi);
  const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
  const intentWhy = bridge.get("intent.why");
  assert.equal(typeof intentWhy, "function");

  const byTopic = await intentWhy("banker's rounding", { cwd: root });
  assert.equal(byTopic.ok, true);
  assert.equal(byTopic.gatedOut, false, `topic query gated out: ${JSON.stringify(byTopic)}`);
  assert.ok(byTopic.ingestedCommits >= 1, `expected >=1 ingested commit: ${JSON.stringify(byTopic)}`);
  assert.ok((byTopic.ingestedAdrs ?? 0) >= 1, `expected >=1 ingested ADR: ${JSON.stringify(byTopic)}`);
  assert.ok(byTopic.arcs.length >= 1);

  const byDoubleColon = await intentWhy("src/pricing.ts::calculateInvoice", { cwd: root });
  assert.equal(byDoubleColon.gatedOut, false, JSON.stringify(byDoubleColon));
  assert.ok(byDoubleColon.arcs.length >= 1);

  const bySingleColon = await intentWhy("src/pricing.ts:calculateInvoice", { cwd: root });
  assert.equal(bySingleColon.gatedOut, false, JSON.stringify(bySingleColon));
  assert.ok(bySingleColon.arcs.length >= 1);

  const byBareFile = await intentWhy("src/pricing.ts", { cwd: root });
  assert.equal(byBareFile.gatedOut, false, JSON.stringify(byBareFile));
  assert.ok(byBareFile.arcs.length >= 1);
});

test("5b. world-engine (tx.fork) removes branch-deletion bonus, counts 1 failed test accurately, and strips ANSI escapes", async (t) => {
  // Removing `if`/`catch`/`??` guards on same LOC must NEVER receive negative branch-deletion credit!
  const beforeGuarded = [
    "export function parseQty(x: number | undefined): number {",
    "  try { if ((x ?? 0) < 0) return 0; return x ?? 0; } catch { return 0; }",
    "}",
  ].join("\n");
  const afterStripped = [
    "export function parseQty(x: number | undefined): number {",
    "  return Number(x);",
    "}",
  ].join("\n");
  const metrics = analyzeSurfaceAndPlumbing([{ relPath: "src/qty.ts", beforeText: beforeGuarded, afterText: afterStripped }]);
  assert.ok(metrics.netBranchDelta < 0, `expected negative netBranchDelta, got ${metrics.netBranchDelta}`);
  assert.equal(metrics.plumbingDelta, 0, `stripping guards without reducing LOC must yield plumbingDelta=0 (not ${metrics.plumbingDelta})`);

  // Single failing node --test TAP output with ANSI codes must count prodContractFailures === 1 (NOT 4!)
  const tapOut = [
    "\x1b[31m✖ vip discount applies 15% off (1.2ms)\x1b[39m",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "  2000 !== 1700",
    "\x1b[34mℹ tests 2\x1b[39m",
    "\x1b[34mℹ pass 1\x1b[39m",
    "\x1b[34mℹ fail 1\x1b[39m",
    "\x1b[31m✖ failing tests:\x1b[39m",
    "\x1b[31m✖ vip discount applies 15% off (1.2ms)\x1b[39m",
  ].join("\n");
  const cls = classifyTestFailureOutput(false, tapOut);
  assert.equal(cls.prodContractFailures, 1, `expected exactly 1 prod failure, got ${JSON.stringify(cls)}`);
  assert.equal(cls.brokenTestMocks, 0);

  // Live shootoutWorlds strips ANSI from testOutput
  const root = makeTempDir("pieceb-tx-fork-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  writeFileSync(join(root, "math.mjs"), "export function calc(x) { return x + 1; }\n");
  writeFileSync(
    join(root, "math.test.mjs"),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { calc } from "./math.mjs";\ntest("calc", () => assert.equal(calc(2), 4));\n',
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "init"]);

  const res = await shootoutWorlds({
    cwd: root,
    testCmd: "node --test math.test.mjs",
    runMutants: false,
    plans: {
      good: { files: { "math.mjs": "export function calc(x) { return x * 2; }\n" } },
      bad: { files: { "math.mjs": "export function calc(x) { return x + 99; }\n" } },
    },
  });
  assert.equal(res.recommended, "good");
  assert.equal(res.plans.bad.prodContractFailures, 1, JSON.stringify(res.plans.bad));
  assert.doesNotMatch(res.plans.bad.testOutput ?? "", /\x1b\[/, "testOutput must have zero raw ANSI escapes");
});

test("5c. diff({ view: 'behavior' }) strips ANSI, fixes contradictory identical-exports message & complete flag, and supports HEAD~1..HEAD", async (t) => {
  const root = makeTempDir("pieceb-bdiff-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });

  // Commit 1: working VIP tier check
  writeFileSync(
    join(root, "src", "vip.ts"),
    'export function applyVip(amount: number, tier: string): number {\n  if (tier === "vip") return Math.round(amount * 0.85);\n  return amount;\n}\n',
  );
  writeFileSync(
    join(root, "test", "vip.test.mjs"),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { applyVip } from "../src/vip.ts";\ntest("vip tier", () => assert.equal(applyVip(2000, "vip"), 1700));\n',
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "v1 working vip"]);

  // Commit 2: regression ("VIP" instead of "vip") on clean worktree for HEAD~1..HEAD check!
  writeFileSync(
    join(root, "src", "vip.ts"),
    'export function applyVip(amount: number, tier: string): number {\n  if (tier === "VIP") return Math.round(amount * 0.85);\n  return amount;\n}\n',
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "v2 regressed vip casing"]);

  const pi = makeFakePi();
  registerDiffTool(pi);
  const diffTool = pi.tool("diff");

  const rangeRes = await diffTool.execute(
    "bdiff-range",
    { view: "behavior", source: "HEAD~1..HEAD", cwd: root },
    undefined,
    undefined,
    { cwd: root },
  );
  const sc = rangeRes.structuredContent;
  const text = rangeRes.content[0].text;
  assert.equal(sc.ok, true);
  assert.equal(sc.behavior.tier1Tests.verdict, "regression", text);
  assert.equal(sc.behavior.complete, true);
  assert.equal(sc.complete, sc.behavior.complete, "top-level complete must match behavior.complete");
  assert.doesNotMatch(text, /\x1b/, `behavior diff output must strip all ANSI escapes:\n${text}`);
  assert.doesNotMatch(sc.behavior.tier1Tests.worktreeOutput ?? "", /\x1b/, "worktreeOutput must strip ANSI escapes");
  assert.doesNotMatch(
    text,
    /All \d+ probed export\(s\) produced identical outcomes/,
    `must NEVER print contradictory identical-exports success line when Tier-1 test regressed:\n${text}`,
  );
  assert.match(text, /HEAD~1 PASS.*→ HEAD FAIL/, `commit range labels should show HEAD~1 -> HEAD:\n${text}`);
});

// ---------------------------------------------------------------------------
// 6. Breaker Seals: intent.why DB Handle Resilience/FD Safety, Single-Line State-Map, Uniform Cross-Folder cwd
// ---------------------------------------------------------------------------
test("6a. intent.why closes FD on corrupt DB init and evicts+retries cached DB handle after external DROP TABLE", async (t) => {
  const root = makeTempDir("pieceb-intent-resilience-");
  const stateHome = makeTempDir("pieceb-intent-resilience-state-");
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  process.env.PI_NAV_STATE_HOME = stateHome;
  clearWhyArcCaches();
  t.after(() => {
    clearWhyArcCaches();
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "billing.ts"), "export function charge(cents: number) { return cents; }\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "billing: keep cents integer because float drift breaks invoices"]);

  // Warm and cache DB handle
  const first = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", skipSessionIngest: true });
  assert.equal(first.ok, true);
  const dbPath = first.dbPath;

  const rec1 = recordAgentAssumption({ cwd: root, assumption: "Keep cents integer", files: ["src/billing.ts"] });
  assert.equal(rec1.ok, true);

  // Drop tables externally on the SAME inode while cached handle stays open in openDbHandles
  const extDb = new DatabaseSync(dbPath);
  extDb.exec("DROP TABLE IF EXISTS why_arcs_fts; DROP TABLE IF EXISTS why_arcs; DROP TABLE IF EXISTS agent_assumptions;");
  extDb.close();

  // Cached handle hits "no such table" -> must evict, reopen, re-init schema, and succeed cleanly on retry!
  const recoveredQuery = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", skipSessionIngest: true });
  assert.equal(recoveredQuery.ok, true);
  const recoveredRec = recordAgentAssumption({ cwd: root, assumption: "Recovered assumption", files: ["src/billing.ts"] });
  assert.equal(recoveredRec.ok, true);
  const recoveredAssumptions = queryAgentAssumptions({ cwd: root });
  assert.equal(recoveredAssumptions.ok, true);
  assert.ok(recoveredAssumptions.assumptions.some(a => a.assumption === "Recovered assumption"));
  const recoveredManual = recordHumanWhyArc({ cwd: root, text: "Keep cents integer because float drift breaks invoices", files: ["src/billing.ts"] });
  assert.equal(recoveredManual.ok, true);

  // Corrupt DB file: must throw cleanly AND close the DB handle (never leak FD)
  const corruptRoot = makeTempDir("pieceb-intent-corrupt-");
  t.after(() => rmSync(corruptRoot, { recursive: true, force: true }));
  initGitRepo(corruptRoot);
  writeFileSync(join(corruptRoot, "a.ts"), "export const a = 1;\n");
  git(corruptRoot, ["add", "."]);
  git(corruptRoot, ["commit", "-q", "-m", "init"]);
  const okSeed = queryHumanWhyArcs({ cwd: corruptRoot, skipSessionIngest: true });
  const corruptDbPath = okSeed.dbPath;
  clearWhyArcCaches();
  writeFileSync(corruptDbPath, "THIS IS NOT A VALID SQLITE DATABASE FILE AT ALL!!!\x00\xff\xfe");
  for (let i = 0; i < 8; i++) {
    assert.throws(() => queryHumanWhyArcs({ cwd: corruptRoot, skipSessionIngest: true }));
  }
});

test("6b. state-map detects single-line exported writer functions on hop passes", async (t) => {
  const root = makeTempDir("pieceb-statemap-oneline-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src", "db.ts"),
    [
      'import { DatabaseSync } from "node:sqlite";',
      'export function getDb() { return new DatabaseSync("ledger.db"); }',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "writer.ts"),
    [
      'import { getDb } from "./db.ts";',
      'export function writeProd() { const db = getDb(); db.exec("INSERT INTO entries VALUES (1)"); }',
      'export function readProd() { const db = getDb(); return db.prepare("SELECT * FROM entries").all(); }',
      "",
    ].join("\n"),
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "init single-line state-map"]);

  const state = await buildStateMap("ledger.db", { cwd: root });
  assert.equal(state.ok, true);
  assert.ok(
    state.writers.some(w => w.path === "src/writer.ts" && w.line === 2),
    `expected single-line writeProd in src/writer.ts:2 as WRITER; got writers=${JSON.stringify(state.writers)}`,
  );
  assert.ok(
    state.readers.some(r => r.path === "src/writer.ts" && r.line === 3),
    `expected single-line readProd in src/writer.ts:3 as READER; got readers=${JSON.stringify(state.readers)}`,
  );
});

test("6c. uniform cross-folder cwd across grep, find, ls, docs_search, read, and refs", async (t) => {
  const sessionDir = makeTempDir("pieceb-session-cwd-");
  const otherRepo = makeTempDir("pieceb-other-repo-");
  t.after(() => {
    snapshots.clear();
    rmSync(sessionDir, { recursive: true, force: true });
    rmSync(otherRepo, { recursive: true, force: true });
  });
  initGitRepo(sessionDir);
  writeFileSync(join(sessionDir, "session-only.ts"), "export const SESSION_ONLY = true;\n");
  git(sessionDir, ["add", "."]);
  git(sessionDir, ["commit", "-q", "-m", "init session"]);

  initGitRepo(otherRepo);
  mkdirSync(join(otherRepo, "backend", "src"), { recursive: true });
  mkdirSync(join(otherRepo, "frontend", "src"), { recursive: true });
  mkdirSync(join(otherRepo, "docs", "sub"), { recursive: true });
  writeFileSync(
    join(otherRepo, "backend", "src", "routes.ts"),
    'export function computeFare(km: number) { return km * 120; }\nexport const CROSS_FOLDER_MARKER = "BACKEND_ONLY_TOKEN";\n',
  );
  writeFileSync(
    join(otherRepo, "backend", "src", "handler.ts"),
    'import { computeFare } from "./routes.ts";\nexport function handleTrip(km: number) { return computeFare(km); }\n',
  );
  writeFileSync(
    join(otherRepo, "frontend", "src", "ui.ts"),
    'export const CROSS_FOLDER_MARKER = "FRONTEND_ONLY_TOKEN";\n',
  );
  writeFileSync(
    join(otherRepo, "docs", "root-note.md"),
    "# Root Guide\n\nRoot billing policy marker ROOT_DOC_MARKER.\n",
  );
  writeFileSync(
    join(otherRepo, "docs", "sub", "nested-note.md"),
    "# Nested Guide\n\nSubfolder fare calculation policy SUB_DOC_MARKER.\n",
  );
  git(otherRepo, ["add", "."]);
  git(otherRepo, ["commit", "-q", "-m", "init other repo"]);

  // Normalizer unit checks for cwd -> scope / cwd -> path
  assert.deepEqual(normalizeFindArgs({ pattern: "*.ts", cwd: otherRepo }), { pattern: "*.ts", scope: otherRepo });
  assert.deepEqual(normalizeFindArgs({ pattern: "*.ts", scope: "backend", cwd: otherRepo }), { pattern: "*.ts", scope: "backend", cwd: otherRepo });
  assert.deepEqual(normalizeLsArgs({ cwd: otherRepo }), { path: otherRepo });
  assert.deepEqual(normalizeLsArgs({ path: "backend", cwd: otherRepo }), { path: "backend", cwd: otherRepo });

  const pi = makeFakePi();
  jeitoCodeweavePiExtension(pi);
  const sessionCtx = { cwd: sessionDir };

  // 1. grep with cwd pointing to subdirectory of otherRepo must ONLY match backend (not frontend or sessionDir)
  const gSub = await pi.tool("grep").execute("cwd-grep-sub", { pattern: "CROSS_FOLDER_MARKER", cwd: join(otherRepo, "backend") }, undefined, undefined, sessionCtx);
  assert.notEqual(gSub.isError, true, gSub.content[0].text);
  assert.match(gSub.content[0].text, /BACKEND_ONLY_TOKEN/, gSub.content[0].text);
  assert.doesNotMatch(gSub.content[0].text, /FRONTEND_ONLY_TOKEN/, gSub.content[0].text);

  // 2. find with cwd only AND with cwd + relative scope
  const fAll = await pi.tool("find").execute("cwd-find-all", { pattern: "*.ts", cwd: otherRepo }, undefined, undefined, sessionCtx);
  assert.notEqual(fAll.isError, true, fAll.content[0].text);
  assert.match(fAll.content[0].text, /routes\.ts/, fAll.content[0].text);
  const fSub = await pi.tool("find").execute("cwd-find-sub", { pattern: "*.ts", scope: "backend", cwd: otherRepo }, undefined, undefined, sessionCtx);
  assert.notEqual(fSub.isError, true, fSub.content[0].text);
  assert.match(fSub.content[0].text, /routes\.ts/, fSub.content[0].text);
  assert.doesNotMatch(fSub.content[0].text, /ui\.ts/, fSub.content[0].text);

  // 3. ls with cwd only AND with cwd + relative path
  const lRoot = await pi.tool("ls").execute("cwd-ls-root", { cwd: otherRepo }, undefined, undefined, sessionCtx);
  assert.notEqual(lRoot.isError, true, lRoot.content[0].text);
  assert.match(lRoot.content[0].text, /backend/, lRoot.content[0].text);
  const lSub = await pi.tool("ls").execute("cwd-ls-sub", { path: "backend/src", cwd: otherRepo }, undefined, undefined, sessionCtx);
  assert.notEqual(lSub.isError, true, lSub.content[0].text);
  assert.match(lSub.content[0].text, /routes\.ts/, lSub.content[0].text);

  // 4. docs_search with cwd pointing to docs/sub must scope strictly to docs/sub
  const dSub = await pi.tool("docs_search").execute("cwd-docs-sub", { query: "fare calculation policy SUB_DOC_MARKER", cwd: join(otherRepo, "docs", "sub") }, undefined, undefined, sessionCtx);
  assert.notEqual(dSub.isError, true, dSub.content[0].text);
  assert.match(dSub.content[0].text, /nested-note\.md/, dSub.content[0].text);
  assert.doesNotMatch(dSub.content[0].text, /root-note\.md/, dSub.content[0].text);

  // 5. read with relative path + cwd
  const rRes = await pi.tool("read").execute("cwd-read", { path: "backend/src/routes.ts", cwd: otherRepo }, undefined, undefined, sessionCtx);
  assert.notEqual(rRes.isError, true, rRes.content[0].text);
  assert.match(rRes.content[0].text, /computeFare/, rRes.content[0].text);

  // 6. refs with relative target + cwd
  const refRes = await pi.tool("refs").execute("cwd-refs", { target: "backend/src/routes.ts::computeFare", cwd: otherRepo }, undefined, undefined, sessionCtx);
  assert.notEqual(refRes.isError, true, refRes.content[0].text);
  assert.match(refRes.content[0].text, /handler\.ts/, refRes.content[0].text);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Carbon B1: Conventional Commit non-self-decay & disjoint-subsystem tie gate
// ─────────────────────────────────────────────────────────────────────────────
test("Carbon B1: fix(auth): Conventional Commit does not self-decay on 'fix', and disjoint-subsystem tie is NOT corroborated", () => {
  const root = makeTempDir("jeito-carbon-b1-");
  try {
    initGitRepo(root);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "auth.ts"),
      "export function enforceRetryBudget(attempts: number) { return Math.min(attempts, 3); }\n",
    );
    writeFileSync(
      join(root, "src", "billing.ts"),
      "export function enforceInvoiceBudget(cents: number) { return Math.max(0, cents); }\n",
    );
    git(root, ["add", "."]);
    git(
      root,
      [
        "commit",
        "-m",
        "fix(auth): enforce retry budget\n\nBecause unbounded retries amplify outage cascades, enforceRetryBudget caps retries at 3.",
      ],
    );

    clearWhyArcCaches();
    const res = queryHumanWhyArcs({
      cwd: root,
      targetRelPath: "src/auth.ts",
      query: "enforceRetryBudget retry budget",
      limit: 3,
    });
    assert.equal(res.ok, true);
    assert.equal(res.gatedOut, false, `Conventional Commit fix(auth): must NOT self-decay as missing symbol 'fix': ${JSON.stringify(res)}`);
    assert.equal(res.decayedSymbolCount, 0);
    assert.ok(res.arcs.length >= 1, "expected fix(auth) commit arc to survive");
    assert.match(res.arcs[0].summary, /fix\(auth\): enforce retry budget/);

    // Disjoint-subsystem tie: two equal-scoring arcs of different sourceKind touching disjoint files (src/billing.ts vs src/auth.ts)
    const tieRoot = makeTempDir("jeito-carbon-b1-tie-");
    try {
      initGitRepo(tieRoot);
      mkdirSync(join(tieRoot, "src"), { recursive: true });
      writeFileSync(join(tieRoot, "src", "billing.ts"), "export function billingQuota() { return 10; }\n");
      writeFileSync(join(tieRoot, "src", "auth.ts"), "export function authQuota() { return 10; }\n");
      git(tieRoot, ["add", "."]);
      git(tieRoot, ["commit", "-m", "chore: seed disjoint files"]);
      const headSha = git(tieRoot, ["rev-parse", "HEAD"]);

      const rec1 = recordHumanWhyArc({
        cwd: tieRoot,
        sourceKind: "commit_rationale",
        commitSha: headSha,
        files: ["src/billing.ts"],
        symbols: ["billingQuota"],
        text: "Prevent shard quota exhaustion storm across billing workers",
      });
      assert.equal(rec1.ok, true, JSON.stringify(rec1));
      const rec2 = recordHumanWhyArc({
        cwd: tieRoot,
        sourceKind: "human_steering",
        commitSha: headSha,
        files: ["src/auth.ts"],
        symbols: ["authQuota"],
        text: "Prevent shard quota exhaustion storm across auth workers",
      });
      assert.equal(rec2.ok, true, JSON.stringify(rec2));

      clearWhyArcCaches();
      const tieRes = queryHumanWhyArcs({
        cwd: tieRoot,
        query: "shard quota exhaustion storm",
        limit: 3,
      });
      assert.equal(tieRes.ok, true);
      assert.equal(tieRes.gatedOut, true, `Disjoint subsystem tie must NOT corroborate: ${JSON.stringify(tieRes)}`);
      assert.equal(tieRes.gateReason, "ambiguous_margin");
    } finally {
      rmSync(tieRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Carbon B2: Function-scoped const db/p aliases & hook prefix >= 4 chars
// ─────────────────────────────────────────────────────────────────────────────
test("Carbon B2: state-map scopes const db & 1-char const p to enclosing function; refs compare does not pair useAuthModal with useResizeObserver", async () => {
  const root = makeTempDir("jeito-carbon-b2-");
  try {
    initGitRepo(root);
    mkdirSync(join(root, "src", "hooks"), { recursive: true });

    // 1. Cross-function const db must NOT bleed from target DB function into sibling function opening unrelated DB
    writeFileSync(
      join(root, "src", "multi-db.ts"),
      [
        'import { DatabaseSync } from "node:sqlite";',
        'export function writeLedger(dir: string) {',
        '  const db = new DatabaseSync(`${dir}/target-ledger.db`);',
        '  db.exec("INSERT INTO entries VALUES (1)");',
        "}",
        'export function writeUnrelatedCache(dir: string) {',
        '  const db = new DatabaseSync(`${dir}/other-cache.db`);',
        '  db.exec("INSERT INTO cache VALUES (2)");',
        "}",
        "",
      ].join("\n"),
    );

    // 2. 1-char local variable `const p = join(dir, "direct-journal.json")` inside a function IS tracked
    writeFileSync(
      join(root, "src", "short-path.ts"),
      [
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'export function appendDirectJournal(dir: string, line: string) {',
        '  const p = join(dir, "direct-journal.json");',
        '  writeFileSync(p, line);',
        "}",
        "",
      ].join("\n"),
    );

    // 3. Unrelated hooks sharing only "use" prefix (length 3) + 1 generic prop must NOT pair as siblings
    writeFileSync(
      join(root, "src", "hooks", "useAuthModal.ts"),
      [
        "export interface AuthModalOpts { enabled: boolean; redirectUrl: string; }",
        "export function useAuthModal({ enabled, redirectUrl }: AuthModalOpts) {",
        "  return { enabled, redirectUrl };",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src", "hooks", "useResizeObserver.ts"),
      [
        "export interface ResizeOpts { enabled: boolean; threshold: number; }",
        "export function useResizeObserver({ enabled, threshold }: ResizeOpts) {",
        "  return { enabled, threshold };",
        "}",
        "",
      ].join("\n"),
    );

    git(root, ["add", "."]);
    git(root, ["commit", "-m", "feat: add carbon b2 fixtures"]);

    const dbMap = await buildStateMap("target-ledger.db", { cwd: root });
    assert.equal(dbMap.ok, true);
    const writerLines = dbMap.writers.filter(w => w.path === "src/multi-db.ts").map(w => w.line);
    assert.ok(writerLines.includes(4), `expected line 4 writer in writeLedger, got ${JSON.stringify(writerLines)}`);
    assert.equal(writerLines.includes(8), false, `const db in writeLedger must NOT bleed to line 8 in writeUnrelatedCache: ${JSON.stringify(writerLines)}`);

    const pMap = await buildStateMap("direct-journal.json", { cwd: root });
    assert.equal(pMap.ok, true);
    const pWriterLines = pMap.writers.filter(w => w.path === "src/short-path.ts").map(w => w.line);
    assert.ok(pWriterLines.includes(5), `expected 1-char const p writer at line 5, got ${JSON.stringify(pWriterLines)}`);

    const pi = makeFakePi();
    registerRefsTool(pi);
    const cmpRes = await pi.tool("refs").execute("b2-cmp", { target: "src/hooks/useAuthModal.ts", view: "compare" }, undefined, undefined, { cwd: root });
    const siblingPaths = (cmpRes.structuredContent?.comparison?.siblings ?? []).map(s => s.path);
    assert.equal(
      siblingPaths.includes("src/hooks/useResizeObserver.ts"),
      false,
      `useAuthModal must NOT pair with useResizeObserver on 3-char 'use' prefix: ${JSON.stringify(siblingPaths)}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. A3 P1 Seals: probeTestInWorld .tsx/custom-jsxFactory & lsp_validate 0-node_modules TS2322
// ─────────────────────────────────────────────────────────────────────────────
test("A3 P1 #1: probeTestInWorld executes .tsx imports with custom tsconfig jsxFactory and proves HEAD:FAIL -> WORKTREE:PASS", async (t) => {
  const root = makeTempDir("jeito-a3-probe-world-");
  const sessionId = `a3-probe-${Date.now()}`;
  t.after(() => {
    try { cleanupSessionWorlds(sessionId); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  mkdirSync(join(root, "src", "panels"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "a3-tsx-fixture", type: "module" }, null, 2) + "\n");
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        allowImportingTsExtensions: true,
        jsx: "react",
        jsxFactory: "h",
        jsxFragmentFactory: "Fragment",
        strict: true,
      },
    }, null, 2) + "\n",
  );
  writeFileSync(
    join(root, "src", "lib", "jsx-runtime.ts"),
    [
      "export interface VNode { type: string | ((p: any) => VNode); props: Record<string, unknown>; children: any[]; }",
      'export const Fragment = "__FRAGMENT__";',
      "export function h(type: any, props: Record<string, unknown> | null, ...children: any[]): VNode {",
      "  return { type, props: props ?? {}, children: children.flat() };",
      "}",
      "export function renderToText(node: any): string {",
      '  if (node == null || typeof node === "boolean") return "";',
      '  if (typeof node === "string" || typeof node === "number") return String(node);',
      '  if (typeof node.type === "function") return renderToText(node.type({ ...node.props, children: node.children }));',
      '  return node.children.map(renderToText).join("");',
      "}",
      "",
    ].join("\n"),
  );
  // Commit buggy HEAD version
  writeFileSync(
    join(root, "src", "panels", "BillingPanel.tsx"),
    [
      'import { h } from "../lib/jsx-runtime.ts";',
      "export function BillingPanel(props: { workspaceId: string }) {",
      '  return <div data-ws={props.workspaceId}><span>Workspace:stale</span></div>;',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "tests", "billing-panel.test.ts"), 'import test from "node:test";\ntest("seed", () => {});\n');
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "feat: seed tsx panel with stale bug"]);

  // Fix in worktree (uncommitted)
  writeFileSync(
    join(root, "src", "panels", "BillingPanel.tsx"),
    [
      'import { h } from "../lib/jsx-runtime.ts";',
      "export function BillingPanel(props: { workspaceId: string }) {",
      '  return <div data-ws={props.workspaceId}><span>Workspace:{props.workspaceId}</span></div>;',
      "}",
      "",
    ].join("\n"),
  );

  const spec = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { renderToText } from "../src/lib/jsx-runtime.ts";',
    'import { BillingPanel } from "../src/panels/BillingPanel.tsx";',
    'test("BillingPanel renders live workspaceId", () => {',
    '  const txt = renderToText(BillingPanel({ workspaceId: "ws-beta" }));',
    '  assert.equal(txt, "Workspace:ws-beta");',
    '});',
    "",
  ].join("\n");

  const res = await probeTestInWorld({
    cwd: root,
    code: spec,
    near: "tests/billing-panel.test.ts",
    baseDiff: true,
    sessionId,
  });

  assert.equal(res.ok, true, `probeTestInWorld .tsx failed: ${res.text}\nWT:\n${res.worktree?.output}`);
  assert.equal(res.worktree?.passed, true, res.worktree?.output);
  assert.equal(res.head?.passed, false, `expected HEAD to fail regression spec, got: ${res.head?.output}`);
  assert.doesNotMatch(res.worktree?.output ?? "", /ERR_UNKNOWN_FILE_EXTENSION/);
  assert.doesNotMatch(res.head?.output ?? "", /ERR_UNKNOWN_FILE_EXTENSION/);
});

test("A3 P1 #2: lsp_validate catches intra-repo TS2322 & relative TS2307 on 0-node_modules TS repos, filters bare external/@types/node noise, and reports skipped when tsserver is unavailable", async (t) => {
  const root = makeTempDir("jeito-a3-lsp-0nm-");
  t.after(async () => {
    await shutdownLspValidation().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src", "types"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "zero-nm-ts-check", type: "module" }, null, 2) + "\n");
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        allowImportingTsExtensions: true,
        strict: true,
        noEmit: true,
      },
      include: ["src/**/*.ts", "tests/**/*.ts"],
    }, null, 2) + "\n",
  );
  writeFileSync(
    join(root, "src", "types", "usage.ts"),
    [
      "export interface UsageSnapshot {",
      "  workspaceId: string;",
      "  eventsIngested: number;",
      "  storageGb: number;",
      "  apiRequests24h: number;",
      "}",
      "",
    ].join("\n"),
  );
  // File 1: real intra-repo TS2322 (missing storageGb & apiRequests24h) + broken relative import TS2307
  writeFileSync(
    join(root, "tests", "broken-usage.test.ts"),
    [
      'import assert from "node:assert/strict";',
      'import { missingLocal } from "../src/does-not-exist.ts";',
      'import type { UsageSnapshot } from "../src/types/usage.ts";',
      'export const snap: UsageSnapshot = { workspaceId: "ws-1", eventsIngested: 42 };',
      "assert.ok(snap && missingLocal);",
      "",
    ].join("\n"),
  );
  // File 2: clean 0-node_modules TS file importing node:assert/strict + node:fs + process/Buffer/setImmediate
  writeFileSync(
    join(root, "tests", "clean-node-builtins.test.ts"),
    [
      'import assert from "node:assert/strict";',
      'import { existsSync } from "node:fs";',
      'import type { UsageSnapshot } from "../src/types/usage.ts";',
      "export function makeValid(ws: string): UsageSnapshot {",
      '  const buf = Buffer.from(process.env.MODE ?? ws, "utf8");',
      '  assert.equal(typeof existsSync, "function");',
      "  setImmediate(() => console.log(buf.length));",
      "  return { workspaceId: ws, eventsIngested: buf.length, storageGb: 10, apiRequests24h: 100 };",
      "}",
      "",
    ].join("\n"),
  );

  // 1. Real TS2322 + broken relative import MUST be caught (never silent clean:true)
  const brokenRaw = await validateLspPaths({ cwd: root, paths: ["tests/broken-usage.test.ts"] });
  const brokenRes = structuredLspResult(brokenRaw.files, brokenRaw.envelope?.status);
  assert.equal(brokenRes.clean, false, JSON.stringify(brokenRes));
  assert.equal(brokenRes.checked, 1);
  assert.ok(brokenRes.errors >= 2, `expected both relative TS2307 and TS2322, got: ${JSON.stringify(brokenRes)}`);
  const msgs = (brokenRes.files[0]?.diagnostics ?? []).map(d => d.message).join("\n");
  assert.match(msgs, /storageGb.*apiRequests24h/, `must report missing UsageSnapshot fields: ${msgs}`);
  assert.match(msgs, /does-not-exist\.ts/, `must preserve relative TS2307 error: ${msgs}`);

  // 2. Clean 0-node_modules file using node:assert/strict & Node globals MUST report 0 bogus @types/node errors
  const cleanRaw = await validateLspPaths({ cwd: root, paths: ["tests/clean-node-builtins.test.ts"] });
  const cleanRes = structuredLspResult(cleanRaw.files, cleanRaw.envelope?.status);
  assert.equal(cleanRes.clean, true, `expected 0 bogus @types/node errors, got: ${JSON.stringify(cleanRes)}`);
  assert.equal(cleanRes.checked, 1);
  assert.equal(cleanRes.errors, 0);

  // 3. Honesty invariant: when typescript-language-server is absent, MUST record skipped & checked:0 & clean:false
  await shutdownLspValidation();
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = "/nonexistent-jeito-lsp-bin";
    const noBinRaw = await validateLspPaths({ cwd: root, paths: ["tests/clean-node-builtins.test.ts"] });
    const noBinRes = structuredLspResult(noBinRaw.files, noBinRaw.envelope?.status);
    assert.equal(noBinRes.clean, false, `unavailable server must never report clean:true: ${JSON.stringify(noBinRes)}`);
    assert.equal(noBinRes.checked, 0, `unavailable server must not increment checked: ${JSON.stringify(noBinRes)}`);
    assert.equal(noBinRes.skipped.length, 1, `unavailable server must populate skipped: ${JSON.stringify(noBinRes)}`);
    assert.match(noBinRes.skipped[0].reason, /typescript-language-server|not found/i);
  } finally {
    process.env.PATH = savedPath;
    await shutdownLspValidation();
  }
});
