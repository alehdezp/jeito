// V5 Experimental Lanes 3 & 4 unit & integration contract suite:
//   1. In-codemode 4 MiB read ceiling + honest "refused" status (binary & >4 MiB) + docs_search prose
//   2. Ambient read edges: oxc_resolver (@scope/pkg + barrels) + reverse .md code:/ADR links + JEITO_AMBIENT_EDGES=0
//   3. Post-edit tool_result hook: unread-dependents auto-clearing via SessionSeenLedger + >=3 unverified changes
//   4. graph.{imports,callers,docs,bridge,coupled} on __jeito_rt bridge with explicit completeness metadata
//   5. graph.bridge multi-hop causal chain with attached ADR
//   6. graph.coupled TS<->Rust FFI twins (pi-nav-native.ts <-> native/pi-nav/src/...) + lift-filtered git co-change + .md backtick citations - package.json noise
//   7. JEITO_SPLIT_REFS=1 registers refs tool + clean 6-param occurrence grep while tolerating legacy args

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import { invalidateEdgesCache } from "../src/core/edges-footer.ts";
import {
  graphBridge,
  graphCallers,
  graphCoupled,
  graphDocs,
  graphImports,
} from "../src/core/graph-primitives.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { resetUnreadDependentsTelemetry } from "../src/core/unread-dependents.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { registerReadTool } from "../src/tools/read.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CODEWEAVE_ROOT = resolve(__dirname, "..");
const MONOREPO_ROOT = resolve(CODEWEAVE_ROOT, "..", "..");

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function commitAll(dir, message) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

function makeFakePi(activeTools = []) {
  const tools = new Map();
  const commands = new Map();
  const events = new Map();
  let active = [...activeTools];
  return {
    tools,
    commands,
    events,
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, cmd) { commands.set(name, cmd); },
    registerShortcut() {},
    registerEntryRenderer() {},
    appendEntry() {},
    getActiveTools() { return [...active]; },
    getAllTools() { return [...tools.values(), ...active.map(name => ({ name }))]; },
    setActiveTools(next) { active = [...next]; },
    on(event, handler) {
      const list = events.get(event) ?? [];
      list.push(handler);
      events.set(event, list);
    },
    async emitToolResult(event, ctx) {
      let merged;
      for (const fn of events.get("tool_result") ?? []) {
        const res = await fn(event, ctx);
        if (res && typeof res === "object") {
          merged = { ...(merged ?? {}), ...res };
        }
      }
      return merged;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. In-codemode 4 MiB read ceiling + honest "refused" status + docs_search prose
// ---------------------------------------------------------------------------
test("1. inCodemode read succeeds on 250 KiB JSONL (>62.5 KiB) and returns status:'refused' on >4 MiB or binary; docs_search strips latency hype", async (t) => {
  const root = makeTempDir("v5-lane34-read-ceiling-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 250 KiB JSONL (>62.5 KiB chat cap, well under 4 MiB codemode cap)
  const row = JSON.stringify({ level: "info", msg: "event payload line", seq: 123456, padding: "x".repeat(180) }) + "\n";
  const count250k = Math.ceil((255 * 1024) / Buffer.byteLength(row, "utf8"));
  const jsonl250k = row.repeat(count250k);
  assert.ok(Buffer.byteLength(jsonl250k, "utf8") >= 250 * 1024);
  writeFileSync(join(root, "events-250k.jsonl"), jsonl250k);

  // > 4 MiB JSONL (~4.4 MiB)
  const countOver4m = Math.ceil((4.4 * 1024 * 1024) / Buffer.byteLength(row, "utf8"));
  writeFileSync(join(root, "events-5mb.jsonl"), row.repeat(countOver4m));

  // Binary file (NUL bytes + .bin extension)
  writeFileSync(join(root, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x42]));
  writeFileSync(join(root, "sneaky.txt"), Buffer.from([0x41, 0x42, 0x00, 0x00, 0x00, 0x43]));

  const pi = makeFakePi();
  registerReadTool(pi, undefined, { isCodemodeCall: id => id.startsWith("cm-") });
  registerDocsSearchTool(pi, undefined, { isCodemodeCall: id => id.startsWith("cm-") });
  const readTool = pi.tools.get("read");
  const docsSearchTool = pi.tools.get("docs_search");
  const ctx = { cwd: root };

  // 1a. 250 KiB JSONL (>400L): bare read keeps summary rule in codemode; :full and :raw succeed up to 4 MiB
  const cmBare = await readTool.execute("cm-250k-bare", { path: "events-250k.jsonl" }, undefined, undefined, ctx);
  assert.equal(cmBare.structuredContent.ok, true);
  assert.equal(cmBare.structuredContent.summarized, true);
  assert.ok(cmBare.structuredContent.text.length < 16 * 1024, "bare >400L read in codemode must return compact summary");

  const cmFull = await readTool.execute("cm-250k-full", { path: "events-250k.jsonl:full" }, undefined, undefined, ctx);
  assert.equal(cmFull.structuredContent.ok, true);
  assert.equal(cmFull.structuredContent.status, "success");
  assert.equal(cmFull.structuredContent.complete, true);
  assert.ok(cmFull.structuredContent.text.length >= 250 * 1024);

  const cmRaw = await readTool.execute("cm-250k-raw", { path: "events-250k.jsonl:raw" }, undefined, undefined, ctx);
  assert.equal(cmRaw.structuredContent.ok, true);
  assert.equal(cmRaw.structuredContent.status, "success");
  assert.equal(cmRaw.structuredContent.complete, true);
  assert.equal(cmRaw.structuredContent.text, jsonl250k);

  // 1b. > 4 MiB in codemode returns non-throwing status:"refused" (NEVER "success")
  const cmOverRaw = await readTool.execute("cm-5m-raw", { path: "events-5mb.jsonl:raw" }, undefined, undefined, ctx);
  assert.equal(cmOverRaw.structuredContent.ok, false);
  assert.equal(cmOverRaw.structuredContent.status, "refused");
  assert.equal(cmOverRaw.structuredContent.complete, false);
  assert.ok(typeof cmOverRaw.structuredContent.error === "string" && cmOverRaw.structuredContent.error.length > 0);

  const cmOverBare = await readTool.execute("cm-5m-bare", { path: "events-5mb.jsonl" }, undefined, undefined, ctx);
  assert.equal(cmOverBare.structuredContent.ok, false);
  assert.equal(cmOverBare.structuredContent.status, "refused");
  assert.equal(cmOverBare.structuredContent.complete, false);
  assert.match(cmOverBare.structuredContent.error, /4(?:\.0)?\s*MB|ceiling|exceeds/i);

  // 1c. Binary file in codemode (bare + :raw) and direct read returns status:"refused" (never "success")
  const cmBin = await readTool.execute("cm-bin", { path: "blob.bin" }, undefined, undefined, ctx);
  assert.equal(cmBin.structuredContent.ok, false);
  assert.equal(cmBin.structuredContent.status, "refused");
  assert.equal(cmBin.structuredContent.complete, false);
  assert.match(cmBin.structuredContent.error, /binary|Read refused/i);

  const cmBinRaw = await readTool.execute("cm-bin-raw", { path: "sneaky.txt:raw" }, undefined, undefined, ctx);
  assert.equal(cmBinRaw.structuredContent.ok, false);
  assert.equal(cmBinRaw.structuredContent.status, "refused");
  assert.equal(cmBinRaw.structuredContent.complete, false);

  const directBin = await readTool.execute("direct-bin", { path: "blob.bin" }, undefined, undefined, ctx);
  assert.equal(directBin.structuredContent.ok, false);
  assert.equal(directBin.structuredContent.status, "refused");
  assert.equal(directBin.structuredContent.complete, false);

  // 1d. docs_search description strips "Works immediately in <1s with zero setup"
  assert.doesNotMatch(docsSearchTool.description, /works immediately in <1s/i);
  assert.match(docsSearchTool.description, /Search documentation, ADRs, notes, and transcripts by meaning or topic/);
});

// ---------------------------------------------------------------------------
// 2. Ambient read edges: oxc_resolver (@scope/pkg + barrels) + reverse .md code:/ADR
// ---------------------------------------------------------------------------
test("2. ambient read edges resolve @scope/pkg barrels + reverse .md code:/ADR links in direct [Edges] footer and inCodemode r.edges, toggleable via JEITO_AMBIENT_EDGES=0", async (t) => {
  const root = makeTempDir("v5-lane34-edges-");
  const prevToggle = process.env.JEITO_AMBIENT_EDGES;
  t.after(() => {
    if (prevToggle === undefined) delete process.env.JEITO_AMBIENT_EDGES;
    else process.env.JEITO_AMBIENT_EDGES = prevToggle;
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });
  delete process.env.JEITO_AMBIENT_EDGES;

  mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
  mkdirSync(join(root, "src", "types"), { recursive: true });
  mkdirSync(join(root, "src", "app"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "edges-mono", private: true, workspaces: ["packages/*"] }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      baseUrl: ".",
      paths: {
        "@acme/core": ["packages/core/src/index.ts"],
        "@types/*": ["src/types/*"],
      },
    },
  }));
  writeFileSync(join(root, "packages", "core", "package.json"), JSON.stringify({ name: "@acme/core", main: "src/index.ts" }));
  writeFileSync(join(root, "packages", "core", "src", "origin.ts"), "export interface CoreConfig {\n  timeoutMs: number;\n}\n");
  writeFileSync(join(root, "packages", "core", "src", "index.ts"), "export { CoreConfig } from './origin';\n");
  writeFileSync(join(root, "src", "types", "models.ts"), "export type UserRole = 'owner' | 'guest';\n");
  writeFileSync(join(root, "src", "types", "index.ts"), "export type { UserRole } from './models';\n");
  writeFileSync(
    join(root, "src", "app", "entry.ts"),
    "import type { CoreConfig } from '@acme/core';\nimport type { UserRole } from '@types/index';\nexport function bootEntry(cfg: CoreConfig, role: UserRole) { return [cfg, role]; }\n",
  );
  writeFileSync(
    join(root, "src", "app", "entry.test.ts"),
    "import { bootEntry } from './entry.ts';\nexport const ok = bootEntry({ timeoutMs: 1 }, 'owner');\n",
  );
  writeFileSync(
    join(root, "src", "app", "caller.ts"),
    "import { bootEntry } from './entry.ts';\nexport function runApp() { return bootEntry({ timeoutMs: 5 }, 'guest'); }\n",
  );
  writeFileSync(
    join(root, "docs", "decisions", "0001-boot-contract.md"),
    "---\ntitle: Boot Contract\ncode:\n  - src/app/entry.ts\nrelated:\n  - docs/overview.md\n---\n# Boot Contract\n\n`bootEntry` must stay pure.\n",
  );
  writeFileSync(join(root, "docs", "overview.md"), "# Overview\nSystem overview.\n");

  const pi = makeFakePi();
  registerReadTool(pi, undefined, { isCodemodeCall: id => id.startsWith("cm-") });
  const readTool = pi.tools.get("read");
  const ctx = { cwd: root };

  // Direct read: <=3-line [Edges] footer with resolved @scope/pkg barrel, importer, sibling test, and reverse ADR!
  const direct = await readTool.execute("d-1", { path: "src/app/entry.ts" }, undefined, undefined, ctx);
  const directText = direct.content[0].text;
  assert.match(directText, /\[Edges\]/);
  assert.match(directText, /packages\/core\/src\/origin\.ts/, "should chase @acme/core barrel to origin.ts");
  assert.match(directText, /src\/types\/models\.ts/, "should chase @types/index barrel to models.ts");
  assert.match(directText, /imported by:.*src\/app\/caller\.ts/);
  assert.match(directText, /test: src\/app\/entry\.test\.ts/);
  assert.match(directText, /docs:.*docs\/decisions\/0001-boot-contract\.md/);
  const edgesBlock = directText.slice(directText.indexOf("[Edges]")).trim().split("\n");
  const coreEdgesLines = edgesBlock.filter(line => !line.startsWith("[ADR]") && !line.startsWith("[Boundary]"));
  assert.ok(coreEdgesLines.length <= 3, `expected <=3 core lines in [Edges] footer, got ${coreEdgesLines.length}:\n${edgesBlock.join("\n")}`);
  assert.ok(edgesBlock.length <= 5, `expected <=5 total footer lines ([Edges] + optional [ADR]/[Boundary]), got ${edgesBlock.length}:\n${edgesBlock.join("\n")}`);
  assert.doesNotMatch(edgesBlock.join("\n"), /export interface CoreConfig/, "edges footer must contain pointers only, never neighbor bodies");
  // Codemode read: structured r.edges populated, ZERO [Edges] prose in r.text!
  const cm = await readTool.execute("cm-1", { path: "src/app/entry.ts" }, undefined, undefined, ctx);
  assert.doesNotMatch(cm.structuredContent.text, /\[Edges\]/, "codemode r.text must have zero [Edges] prose bloat");
  assert.ok(cm.structuredContent.edges, "codemode read must attach structuredContent.edges");
  assert.ok(cm.structuredContent.edges.imports.includes("packages/core/src/origin.ts"));
  assert.ok(cm.structuredContent.edges.imports.includes("src/types/models.ts"));
  assert.ok(cm.structuredContent.edges.importers.includes("src/app/caller.ts"));
  assert.equal(cm.structuredContent.edges.test, "src/app/entry.test.ts");
  assert.ok(cm.structuredContent.edges.docs.includes("docs/decisions/0001-boot-contract.md"));

  // Symmetrical .md read: surfaces code: and related: frontmatter targets!
  const mdDirect = await readTool.execute("d-md", { path: "docs/decisions/0001-boot-contract.md" }, undefined, undefined, ctx);
  assert.match(mdDirect.content[0].text, /\[Edges\].*code:.*src\/app\/entry\.ts/);
  assert.match(mdDirect.content[0].text, /related:.*docs\/overview\.md/);

  // Control arm: JEITO_AMBIENT_EDGES=0 disables both direct footer and codemode edges!
  process.env.JEITO_AMBIENT_EDGES = "0";
  const offDirect = await readTool.execute("d-off", { path: "src/app/entry.ts" }, undefined, undefined, ctx);
  assert.doesNotMatch(offDirect.content[0].text, /\[Edges\]/);
  const offCm = await readTool.execute("cm-off", { path: "src/app/entry.ts" }, undefined, undefined, ctx);
  assert.equal(offCm.structuredContent.edges, undefined);
});

// ---------------------------------------------------------------------------
// 3. Post-edit tool_result unread-dependents & unverified-changes telemetry
// ---------------------------------------------------------------------------
test("3. post-edit tool_result hook emits [unread dependents: ...] ONLY for unread importers/ADRs, clears after read, and tracks >=3 unverified changes", async (t) => {
  const root = makeTempDir("v5-lane34-post-edit-");
  t.after(() => {
    clearSessionSeenLedger();
    resetUnreadDependentsTelemetry();
    snapshots.clear();
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });

  writeFileSync(join(root, "src", "core.ts"), "export function computeTax(v: number): number {\n  return v * 0.1;\n}\n");
  writeFileSync(join(root, "src", "consumer.ts"), "import { computeTax } from './core.ts';\nexport const due = computeTax(100);\n");
  writeFileSync(join(root, "src", "extra1.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "extra2.ts"), "export const b = 2;\n");
  writeFileSync(
    join(root, "docs", "decisions", "tax-policy.md"),
    "---\ntitle: Tax Policy\ncode:\n  - src/core.ts\n---\n# Tax Policy\n\nRounding rules for computeTax.\n",
  );
  commitAll(root, "init");

  const sessionId = "lane34-post-edit-session";
  clearSessionSeenLedger(sessionId);
  resetUnreadDependentsTelemetry(sessionId);

  const pi = makeFakePi(["tools"]);
  jeitoCodeweavePiExtension(pi);
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");
  const ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId, getCwd: () => root, getBranch: () => [] } };

  // Read ONLY src/core.ts (consumer.ts and tax-policy.md remain UNREAD!)
  const rCore = await readTool.execute("r-core", { path: "src/core.ts" }, undefined, undefined, ctx);
  const h1 = rCore.structuredContent.hash;

  // Edit an export line in src/core.ts
  const patch1 = `[src/core.ts#${h1}]\nREPLACE 1:\n+export function computeTax(v: number, rate = 0.2): number {`;
  const e1 = await editTool.execute("e-1", { input: patch1 }, undefined, undefined, ctx);
  const hooked1 = await pi.emitToolResult({
    toolName: "edit",
    toolCallId: "e-1",
    input: { input: patch1 },
    content: e1.content,
    details: e1.details,
    structuredContent: e1.structuredContent,
    isError: e1.isError,
  }, ctx);

  assert.ok(hooked1, "expected tool_result hook to enrich edit output");
  const hookedText1 = hooked1.content.map(c => c.text).join("\n");
  assert.match(hookedText1, /\[Behavioral-shift unseen caller · src\/consumer\.ts:\d+#[0-9A-Fa-f]{8}\]/);
  assert.match(hookedText1, /docs\/decisions\/tax-policy\.md/);
  assert.ok(hooked1.structuredContent.unreadDependents.includes("src/consumer.ts"));
  assert.ok(hooked1.structuredContent.unreadDependents.includes("docs/decisions/tax-policy.md"));
  assert.doesNotMatch(hookedText1, /\[unverified changes:/, "only 1 file modified so far");

  // Now READ both src/consumer.ts and docs/decisions/tax-policy.md -> SessionSeenLedger marks them seen!
  await readTool.execute("r-cons", { path: "src/consumer.ts" }, undefined, undefined, ctx);
  await readTool.execute("r-adr", { path: "docs/decisions/tax-policy.md" }, undefined, undefined, ctx);

  // Edit src/core.ts again -> unread dependents MUST auto-clear (zero nag!)
  const h2 = e1.structuredContent.files[0].hash;
  const patch2 = `[src/core.ts#${h2}]\nREPLACE 1:\n+export function computeTax(v: number, rate = 0.25): number {`;
  const e2 = await editTool.execute("e-2", { input: patch2 }, undefined, undefined, ctx);
  const hooked2 = await pi.emitToolResult({
    toolName: "edit",
    toolCallId: "e-2",
    input: { input: patch2 },
    content: e2.content,
    details: e2.details,
    structuredContent: e2.structuredContent,
    isError: e2.isError,
  }, ctx);
  const hookedText2 = hooked2?.content?.map(c => c.text).join("\n") ?? "";
  assert.doesNotMatch(hookedText2, /\[Behavioral-shift unseen caller/, "unseen caller notice must clear once read in session");

  // Mutate 2 more distinct code files (total 3 distinct code files with 0 verification runs) -> emits [unverified changes: 3 ...]
  const rExtra1 = await readTool.execute("r-ex1", { path: "src/extra1.ts" }, undefined, undefined, ctx);
  const e3 = await editTool.execute("e-3", { input: `[src/extra1.ts#${rExtra1.structuredContent.hash}]\nREPLACE 1:\n+export const a = 10;` }, undefined, undefined, ctx);
  await pi.emitToolResult({ toolName: "edit", toolCallId: "e-3", input: { input: "" }, content: e3.content, details: e3.details, structuredContent: e3.structuredContent, isError: false }, ctx);

  const rExtra2 = await readTool.execute("r-ex2", { path: "src/extra2.ts" }, undefined, undefined, ctx);
  const e4 = await editTool.execute("e-4", { input: `[src/extra2.ts#${rExtra2.structuredContent.hash}]\nREPLACE 1:\n+export const b = 20;` }, undefined, undefined, ctx);
  const hooked4 = await pi.emitToolResult({
    toolName: "edit",
    toolCallId: "e-4",
    input: { input: "" },
    content: e4.content,
    details: e4.details,
    structuredContent: e4.structuredContent,
    isError: false,
  }, ctx);
  const hookedText4 = hooked4.content.map(c => c.text).join("\n");
  assert.match(hookedText4, /\[unverified changes: 3 files modified since last test\/typecheck\]/);
  assert.equal(hooked4.structuredContent.unverifiedModifiedFiles, 3);

  // Run a verification bash command -> resets unverified counter!
  await pi.emitToolResult({ toolName: "bash", toolCallId: "b-test", input: { command: "node --test" }, content: [{ type: "text", text: "ok" }], isError: false }, ctx);
  const h5 = e4.structuredContent.files[0].hash;
  const e5 = await editTool.execute("e-5", { input: `[src/extra2.ts#${h5}]\nREPLACE 1:\n+export const b = 21;` }, undefined, undefined, ctx);
  const hooked5 = await pi.emitToolResult({
    toolName: "edit",
    toolCallId: "e-5",
    input: { input: "" },
    content: e5.content,
    details: e5.details,
    structuredContent: e5.structuredContent,
    isError: false,
  }, ctx);
  const hookedText5 = hooked5?.content?.map(c => c.text).join("\n") ?? "";
  assert.doesNotMatch(hookedText5, /\[unverified changes:/, "unverified count must reset after test run");
});

// ---------------------------------------------------------------------------
// 4. graph.{imports,callers,docs,bridge} + bridge 3-hop path with attached ADR
// ---------------------------------------------------------------------------
test("4. graph.{imports,callers,docs,bridge} register on __jeito_rt bridge with complete flags and trace multi-hop edit.ts -> patch-apply.ts -> snapshot-store.ts with ADR", async (t) => {
  const root = makeTempDir("v5-lane34-bridge-");
  t.after(() => {
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src", "tools"), { recursive: true });
  mkdirSync(join(root, "src", "core"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });

  writeFileSync(join(root, "src", "core", "hash-util.ts"), "export function computeHash(s: string) { return s.slice(0, 8); }\n");
  writeFileSync(join(root, "src", "core", "snapshot-store.ts"), "import { computeHash } from './hash-util.ts';\nexport function recordSnapshot(s: string) { return computeHash(s); }\n");
  writeFileSync(join(root, "src", "core", "patch-apply.ts"), "import { recordSnapshot } from './snapshot-store.ts';\nexport function applyPatch(s: string) { return recordSnapshot(s); }\n");
  writeFileSync(join(root, "src", "tools", "edit.ts"), "import { applyPatch } from '../core/patch-apply.ts';\nexport function runEdit(s: string) { return applyPatch(s); }\n");
  writeFileSync(
    join(root, "docs", "decisions", "0002-snapshot-authority.md"),
    "---\ntitle: Snapshot Authority\ncode:\n  - src/core/snapshot-store.ts\n---\n# Snapshot Authority\n\n`recordSnapshot` owns hash authority.\n",
  );

  // Register extension and verify all 5 graph.* ops on __jeito_rt bridge!
  const pi = makeFakePi(["tools"]);
  jeitoCodeweavePiExtension(pi);
  const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
  for (const op of ["graph.imports", "graph.callers", "graph.docs", "graph.bridge", "graph.coupled"]) {
    assert.equal(typeof bridge?.get(op), "function", `missing __jeito_rt bridge handler ${op}`);
  }

  // graph.imports via bridge
  const impRes = await bridge.get("graph.imports")({ path: "src/tools/edit.ts" }, { cwd: root });
  assert.equal(impRes.ok, true);
  assert.equal(impRes.complete, true);
  assert.ok(impRes.items.some(i => i.path === "src/core/patch-apply.ts"));

  // graph.callers via bridge
  const calRes = await bridge.get("graph.callers")({ target: "src/core/snapshot-store.ts:recordSnapshot" }, { cwd: root });
  assert.equal(calRes.ok, true);
  assert.equal(calRes.complete, true);
  assert.ok(calRes.items.some(i => i.path === "src/core/patch-apply.ts" && i.symbol === "applyPatch" && i.line === 2));

  // graph.docs via bridge
  const docRes = await bridge.get("graph.docs")({ target: "src/core/snapshot-store.ts" }, { cwd: root });
  assert.equal(docRes.ok, true);
  assert.equal(docRes.complete, true);
  assert.ok(docRes.items.some(d => d.path === "docs/decisions/0002-snapshot-authority.md" && d.authorityRole === "adr"));

  // graph.bridge: 2-hop edit.ts -> patch-apply.ts -> snapshot-store.ts AND 3-hop edit.ts -> patch-apply.ts -> snapshot-store.ts -> hash-util.ts with ADR!
  const b2 = await bridge.get("graph.bridge")({ from: "src/tools/edit.ts", to: "src/core/snapshot-store.ts" }, { cwd: root });
  assert.equal(b2.ok, true);
  assert.equal(b2.complete, true);
  assert.ok(b2.paths.length >= 1);
  assert.deepEqual(b2.paths[0].nodes.map(n => n.path), [
    "src/tools/edit.ts",
    "src/core/patch-apply.ts",
    "src/core/snapshot-store.ts",
  ]);
  assert.equal(b2.paths[0].hops, 2);
  assert.equal(b2.paths[0].nodes[2].adr, "docs/decisions/0002-snapshot-authority.md");

  const b3 = await graphBridge("src/tools/edit.ts", "src/core/hash-util.ts", { cwd: root });
  assert.equal(b3.ok, true);
  assert.equal(b3.paths[0].hops, 3);
  assert.deepEqual(b3.paths[0].nodes.map(n => n.path), [
    "src/tools/edit.ts",
    "src/core/patch-apply.ts",
    "src/core/snapshot-store.ts",
    "src/core/hash-util.ts",
  ]);
  assert.equal(b3.paths[0].nodes[2].adr, "docs/decisions/0002-snapshot-authority.md");
});

// ---------------------------------------------------------------------------
// 5. graph.coupled: TS<->Rust FFI twins + lift-filtered Git co-change + .md prose - package.json noise
// ---------------------------------------------------------------------------
test("5. graph.coupled surfaces real TS<->Rust FFI twins on pi-nav-native.ts and filters package.json noise in git co-change + .md backtick citations", async (t) => {
  // 5a. Real workspace FFI test: pi-nav-native.ts <-> native/pi-nav/src/...
  const realCoupled = await graphCoupled("extensions/codeweave-pi/src/core/pi-nav-native.ts", {
    cwd: MONOREPO_ROOT,
    limit: 8,
  });
  assert.equal(realCoupled.ok, true);
  assert.equal(typeof realCoupled.complete, "boolean");
  assert.ok(
    realCoupled.items.some(item => item.kind === "ffi_wire" && /native\/pi-nav\/src\/.*\.rs$/.test(item.path)),
    `expected Rust FFI twin under native/pi-nav/src/, got: ${JSON.stringify(realCoupled.items)}`,
  );

  // 5b. Fixture git repo: co-change with lift >= 2.5 + .md backtick citation + package.json noise filtered out!
  const root = makeTempDir("v5-lane34-coupled-");
  t.after(() => {
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "native", "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "coupled-fixture", version: "0.0.1" }));
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n");
  writeFileSync(join(root, "src", "bridge.ts"), "export function dispatchNativeProtocol() { return 'wire_protocol_handshake_v2'; }\n");
  writeFileSync(join(root, "src", "schema.json"), '{"v": 1}\n');
  writeFileSync(join(root, "src", "unrelated.ts"), "export const u = 0;\n");
  writeFileSync(join(root, "native", "src", "handler.rs"), "pub fn handle_wire_protocol_handshake_v2() -> &'static str { \"wire_protocol_handshake_v2\" }\n");
  writeFileSync(join(root, "docs", "notes.md"), "# Notes\n\nSee `src/bridge.ts` and `dispatchNativeProtocol` for wire framing.\n");
  commitAll(root, "init");

  // 6 unrelated commits that ALWAYS touch package.json & CHANGELOG.md & unrelated.ts (making package.json ubiquitous -> low lift + hub-suppressed)
  for (let i = 1; i <= 6; i++) {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "coupled-fixture", version: `0.0.${i + 1}` }));
    writeFileSync(join(root, "CHANGELOG.md"), `# Changelog\n- rev ${i}\n`);
    writeFileSync(join(root, "src", "unrelated.ts"), `export const u = ${i};\n`);
    commitAll(root, `unrelated ${i}`);
  }

  // 3 tightly coupled commits touching bridge.ts + schema.json + package.json (high lift for schema.json, suppressed for package.json!)
  for (let i = 1; i <= 3; i++) {
    writeFileSync(join(root, "src", "bridge.ts"), `export function dispatchNativeProtocol() { return 'wire_protocol_handshake_v2'; } // ${i}\n`);
    writeFileSync(join(root, "src", "schema.json"), `{"v": ${i + 1}}\n`);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "coupled-fixture", version: `0.1.${i}` }));
    commitAll(root, `bridge+schema ${i}`);
  }

  const res = await graphCoupled("src/bridge.ts", { cwd: root, limit: 10 });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);
  assert.ok(res.items.some(i => i.path === "native/src/handler.rs" && i.kind === "ffi_wire"), `missing FFI twin: ${JSON.stringify(res.items)}`);
  assert.ok(res.items.some(i => i.path === "src/schema.json" && i.kind === "git_cochange"), `missing git co-change: ${JSON.stringify(res.items)}`);
  assert.ok(res.items.some(i => i.path === "docs/notes.md" && i.kind === "doc_citation"), `missing prose doc citation: ${JSON.stringify(res.items)}`);
  assert.ok(!res.items.some(i => i.path === "package.json" || i.path === "CHANGELOG.md"), `noisy hubs must be filtered out: ${JSON.stringify(res.items)}`);
});

// ---------------------------------------------------------------------------
// 6. JEITO_SPLIT_REFS=1 registers refs + clean 6-param occurrence grep
// ---------------------------------------------------------------------------
test("6. JEITO_SPLIT_REFS=1 registers refs tool + clean 6-param occurrence grep while tolerating legacy args", async (t) => {
  const root = makeTempDir("v5-lane34-split-refs-");
  const prevSplit = process.env.JEITO_SPLIT_REFS;
  t.after(() => {
    if (prevSplit === undefined) delete process.env.JEITO_SPLIT_REFS;
    else process.env.JEITO_SPLIT_REFS = prevSplit;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "lib.ts"), "export function greet(name: string) { return `hi ${name}`; }\n");
  writeFileSync(join(root, "src", "main.ts"), "import { greet } from './lib.ts';\nexport const msg = greet('world');\n");

  // Default mode (JEITO_SPLIT_REFS unset): registers refs + clean 6-param occurrence grep!
  delete process.env.JEITO_SPLIT_REFS;
  const piSplit = makeFakePi(["tools"]);
  jeitoCodeweavePiExtension(piSplit);
  assert.equal(piSplit.tools.has("refs"), true, "refs must register by default when JEITO_SPLIT_REFS is unset");

  // Legacy opt-out (JEITO_SPLIT_REFS=0): NO refs tool, unified 12-param grep schema
  process.env.JEITO_SPLIT_REFS = "0";
  const piLegacy = makeFakePi(["tools"]);
  jeitoCodeweavePiExtension(piLegacy);
  assert.equal(piLegacy.tools.has("refs"), false, "refs must not register when JEITO_SPLIT_REFS=0");
  assert.ok(Object.keys(piLegacy.tools.get("grep").parameters.properties).length > 8);
  delete process.env.JEITO_SPLIT_REFS;
  const splitGrep = piSplit.tools.get("grep");
  assert.deepEqual(
    Object.keys(splitGrep.parameters.properties).sort(),
    ["case", "contextLines", "cursor", "cwd", "expand", "glob", "output", "paths", "pattern", "syntax", "visibility"],
    "split grep must expose exact 11 fields (including cwd, expand, and output)",
  );
  // Tolerates legacy query/target args in prepareArguments while keeping first-class output
  const prepared = splitGrep.prepareArguments({ query: "greet", output: "matches", target: "src/lib.ts" });
  assert.equal(prepared.pattern, "greet");
  assert.equal(prepared.output, "matches");
  assert.equal("target" in prepared, false);
  // Execute refs tool end-to-end (imports + callers + bridgeTo)
  const refsTool = piSplit.tools.get("refs");
  const refsOut = await refsTool.execute("refs-1", {
    target: "src/lib.ts:greet",
    include: ["imports", "callers", "docs", "coupled"],
    bridgeTo: "src/main.ts",
  }, undefined, undefined, { cwd: root });
  assert.equal(refsOut.structuredContent.ok, true);
  assert.equal(refsOut.structuredContent.complete, true);
  assert.ok(refsOut.structuredContent.callers.items.some(c => c.path === "src/main.ts"));
  assert.match(refsOut.content[0].text, /Callers \(1\/1(?:\s*·\s*\d+ prod, \d+ test)?(?:\s*·\s*scanned\s+\d+)?\):/);
  assert.match(refsOut.content[0].text, /Bridge \(1 path\):/);
});
