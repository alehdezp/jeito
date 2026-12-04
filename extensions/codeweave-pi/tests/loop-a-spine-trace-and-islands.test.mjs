import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerRefsTool } from "../src/tools/refs.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";

function makeTempGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function makeFakePi() {
  const tools = new Map();
  return {
    registerTool(def) { tools.set(def.name, def); },
    on() {},
    registerCommand() {},
    tool(name) { return tools.get(name); },
  };
}

test("1. Safe partial-island edit guard: edits inside visible islands land in 1 hop; mutations across unseen gaps refuse cleanly; boundary inserts & full-seen symbols succeed", async (t) => {
  const root = makeTempGitRepo("loop-a-island-guard-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  const fileLines = [
    "export function alpha(x: number): number {",
    "  const base = x + 1;",
    "  return base;",
    "}",
    "",
    "// unseen middle block",
    "export const MIDDLE_ONE = 10;",
    "export const MIDDLE_TWO = 20;",
    "export const MIDDLE_THREE = 30;",
    "export const MIDDLE_FOUR = 40;",
    "",
    "export function beta(y: number): number {",
    "  const doubled = y * 2;",
    "  return doubled;",
    "}",
  ];
  const filePath = join(root, "src", "math.ts");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(filePath, fileLines.join("\n") + "\n");

  const pi = makeFakePi();
  registerReadTool(pi);
  registerEditTool(pi);
  const readTool = pi.tool("read");
  const editTool = pi.tool("edit");
  const ctx = { cwd: root, sessionManager: { getSessionId: () => `ig-${Date.now()}`, getBranch: () => [] } };

  // Read two islands (1..4 and 12..15), leaving lines 5..11 unseen!
  const r = await readTool.execute("r1", { path: "src/math.ts:1..4,12..15" }, undefined, undefined, ctx);
  const hash = r.structuredContent.hash;
  assert.match(hash, /^[A-F0-9]{8}$/);

  const beforeDisk = readFileSync(filePath, "utf8");

  // 1a. Refused: REPLACE across unseen gap 5..11
  const refusedRange = await editTool.execute(
    "e-gap",
    { input: `[src/math.ts#${hash}]\nREPLACE 3..13:\n+  return 99;` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(refusedRange.isError, true);
  assert.match(refusedRange.content[0].text, /Refused mutation across unseen lines 5\.\.11/);
  assert.match(refusedRange.content[0].text, /call read\("src\/math\.ts:/);
  assert.equal(readFileSync(filePath, "utf8"), beforeDisk, "disk must stay untouched on unseen-gap refusal");

  // 1b. Refused: DELETE unseen lines 7..9
  const refusedDelete = await editTool.execute(
    "e-del",
    { input: `[src/math.ts#${hash}]\nDELETE 7..9` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(refusedDelete.isError, true);
  assert.match(refusedDelete.content[0].text, /Refused mutation across unseen lines 7\.\.9/);
  assert.equal(readFileSync(filePath, "utf8"), beforeDisk);

  // 1c. Refused: REPLACE MATCH matching unseen lines
  const refusedMatch = await editTool.execute(
    "e-match",
    { input: `[src/math.ts#${hash}]\nREPLACE MATCH:\n-export const MIDDLE_TWO = 20;\n+export const MIDDLE_TWO = 200;` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(refusedMatch.isError, true);
  assert.match(refusedMatch.content[0].text, /Refused mutation across unseen lines 8/);
  assert.equal(readFileSync(filePath, "utf8"), beforeDisk);

  // 1d. Refused: INSERT AFTER unseen line 8
  const refusedInsert = await editTool.execute(
    "e-ins-unseen",
    { input: `[src/math.ts#${hash}]\nINSERT AFTER 8:\n+export const EXTRA = 99;` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(refusedInsert.isError, true);
  assert.match(refusedInsert.content[0].text, /Refused mutation across unseen lines 8/);
  assert.equal(readFileSync(filePath, "utf8"), beforeDisk);

  // 1e. Allowed: legitimate boundary insertion on visible line 4 (`INSERT AFTER 4:`)
  const okBoundaryInsert = await editTool.execute(
    "e-ins-visible",
    { input: `[src/math.ts#${hash}]\nINSERT AFTER 4:\n+// boundary note` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(okBoundaryInsert.isError, true, okBoundaryInsert.content[0].text);
  assert.match(readFileSync(filePath, "utf8"), /\/\/ boundary note/);

  // Re-read partial islands on the new file and test full-symbol REPLACE SYMBOL when symbol span is seen!
  const r2 = await readTool.execute("r2", { path: "src/math.ts:1..4,13..16" }, undefined, undefined, ctx);
  const hash2 = r2.structuredContent.hash;
  const okSym = await editTool.execute(
    "e-sym",
    { input: `[src/math.ts#${hash2}]\nREPLACE SYMBOL beta:\n+export function beta(y: number): number {\n+  return y * 3;\n+}` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(okSym.isError, true, okSym.content[0].text);
  assert.match(readFileSync(filePath, "utf8"), /return y \* 3;/);
});

test("2. Clue -> Spine: refs('publish tunnel') pins anchor symbol, traces 1-line Flow header, emits contiguous [path#HASH] islands, and enforces refs -> edit island guard", async (t) => {
  const root = makeTempGitRepo("loop-a-clue-spine-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "scripts", "wt"), { recursive: true });
  const filler = Array.from({ length: 24 }, (_, i) => `    step_${i} = ${i}`).join("\n");
  const devPy = [
    "def _verify_identity(url, source, sha):",
    "    return True",
    "",
    "def share(shared, args):",
    "    worktree = _resolve_share_worktree(args)",
    "    web_port = worktree.ports()['web']",
    filler,
    "    if not _verify_identity(url, worktree.source, head_sha):",
    "        _terminate_pid(proc.pid, 'cloudflared')",
    "        raise Failure(",
    '            f"Refusing to publish tunnel {url}: /__tr_identity does not match"',
    "        )",
    "    worktree.save(share={'url': url})",
    "    return {'url': url}",
    "",
    "def parser():",
    "    sub = command(",
    '        "share",',
    "        share,",
    '        "expose a worktree tunnel",',
    "    )",
    "    return sub",
  ].join("\n") + "\n";
  writeFileSync(join(root, "scripts", "wt", "dev.py"), devPy);
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

  const pi = makeFakePi();
  registerRefsTool(pi, {});
  registerEditTool(pi);
  const refsTool = pi.tool("refs");
  const editTool = pi.tool("edit");
  const sid = `clue-${Date.now()}`;
  clearSessionSeenLedger(sid);
  const ctx = { cwd: root, sessionManager: { getSessionId: () => sid, getBranch: () => [] } };

  const res = await refsTool.execute("c1", { target: "publish tunnel" }, undefined, undefined, ctx);
  const text = res.content[0].text;
  assert.notEqual(res.isError, true, text);
  assert.equal(res.structuredContent.ok, true);
  assert.equal(res.structuredContent.trace.kind, "clue_spine");
  assert.match(text, /scripts\/wt\/dev\.py::share @ L34 \| clue-spine/, text);
  assert.match(text, /^Flow: CLI\(share\).*-> share\(\)/m, text);
  assert.match(text, /… \(\+\d+ unseen lines: \d+\.\.\d+\) …/, text);

  const hash = res.structuredContent.trace.anchor.hash;
  assert.match(hash, /^[A-F0-9]{8}$/);

  // Turn-2 edit across unseen filler gap MUST be refused cleanly
  const refusedGap = await editTool.execute(
    "e-clue-gap",
    { input: `[scripts/wt/dev.py#${hash}]\nREPLACE 15..17:\n+    step_x = 999` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(refusedGap.isError, true);
  assert.match(refusedGap.content[0].text, /Refused mutation across unseen lines 15\.\.17/);

  // Turn-2 edit wholly inside the visible clue island MUST land in 1 hop!
  const okIsland = await editTool.execute(
    "e-clue-ok",
    {
      input: `[scripts/wt/dev.py#${hash}]\nREPLACE MATCH:\n-            f"Refusing to publish tunnel {url}: /__tr_identity does not match"\n+            f"Refusing to publish tunnel {url}: identity mismatch"`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(okIsland.isError, true, okIsland.content[0].text);
  assert.match(readFileSync(join(root, "scripts", "wt", "dev.py"), "utf8"), /identity mismatch/);
});

test("3. AST Value-Trace: refs('showEliminated'), refs('OptionSwitcher.config'), refs('OptionSwitcher.tsx::showEliminated'), SessionSeenLedger live dedupe, and class method passthrough", async (t) => {
  const root = makeTempGitRepo("loop-a-value-trace-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "src", "workbench", "views"), { recursive: true });
  const padLines = Array.from({ length: 14 }, (_, i) => `  const pad_${i} = ${i};`).join("\n");
  const switcherTsx = [
    "import { useMemo, useState } from 'react';",
    "export interface OptionsEntryConfig { entry: string; states: Array<{ id: string }>; }",
    "export function OptionSwitcher({ config }: { readonly config: OptionsEntryConfig }) {",
    "  const [showEliminated, setShowEliminated] = useState(false);",
    padLines,
    "  const visibleSlots = useMemo(() => (showEliminated ? config.states : config.states.slice(0, 1)), [showEliminated, config.states]);",
    padLines,
    "  const handleHide = () => {",
    "    if (!showEliminated) {",
    "      setShowEliminated(true);",
    "    }",
    "  };",
    "  return (",
    "    <button aria-pressed={showEliminated} onClick={() => setShowEliminated((p) => !p)}>",
    "      {showEliminated ? 'Hide' : 'Show'} {config.entry} ({visibleSlots.length})",
    "    </button>",
    "  );",
    "}",
  ].join("\n") + "\n";
  writeFileSync(join(root, "src", "workbench", "OptionSwitcher.tsx"), switcherTsx);
  writeFileSync(
    join(root, "src", "workbench", "views", "TripView.tsx"),
    [
      "import { OptionSwitcher } from '../OptionSwitcher';",
      "// Comment mentioning OptionSwitcher (not a real call)",
      "const TRIP_CFG = { entry: 'trip', states: [{ id: 'a' }] };",
      "export function TripView() {",
      "  return <OptionSwitcher config={TRIP_CFG} />;",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src", "store.ts"),
    [
      "export class DataStore {",
      "  record(key: string) { return key; }",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src", "caller.ts"),
    [
      "import { DataStore } from './store';",
      "export function useStore(s: DataStore) { return s.record('x'); }",
    ].join("\n") + "\n",
  );
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

  const pi = makeFakePi();
  registerRefsTool(pi, {});
  const refsTool = pi.tool("refs");
  const sid = `vt-${Date.now()}`;
  clearSessionSeenLedger(sid);
  const ctx = { cwd: root, sessionManager: { getSessionId: () => sid, getBranch: () => [] } };

  // 3a. Bare local state binding `showEliminated`
  const rState = await refsTool.execute("vt1", { target: "showEliminated" }, undefined, undefined, ctx);
  const tState = rState.content[0].text;
  assert.equal(rState.structuredContent.ok, true, tState);
  assert.equal(rState.structuredContent.trace.kind, "value_trace");
  assert.match(tState, /state: showEliminated \/ setShowEliminated/, tState);
  assert.match(tState, /\[DECL\]/, tState);
  assert.match(tState, /\[DERIVE/, tState);
  assert.match(tState, /\[WRITE/, tState);
  assert.match(tState, /GUARD -> SINK|GUARD/, tState);
  assert.match(tState, /… \(\+\d+ unseen lines: \d+\.\.\d+\) …/, tState);

  // 3b. Repeat call in same session emits `↳ live [path#HASH:A..B]` via SessionSeenLedger!
  const rStateRepeat = await refsTool.execute("vt1b", { target: "OptionSwitcher.tsx::showEliminated" }, undefined, undefined, ctx);
  const tRepeat = rStateRepeat.content[0].text;
  assert.equal(rStateRepeat.structuredContent.ok, true, tRepeat);
  assert.match(tRepeat, /↳ live \[src\/workbench\/OptionSwitcher\.tsx#[A-F0-9]{8}:\d+\.\.\d+\]/, tRepeat);

  // 3c. Scoped Component.prop `OptionSwitcher.config` discovers real JSX feeder & ignores comments
  const rProp = await refsTool.execute("vt2", { target: "OptionSwitcher.config" }, undefined, undefined, ctx);
  const tProp = rProp.content[0].text;
  assert.equal(rProp.structuredContent.ok, true, tProp);
  assert.equal(rProp.structuredContent.trace.kind, "value_trace");
  assert.match(tProp, /prop: config/, tProp);
  assert.match(tProp, /Prop Feeders \(1 prod\):/, tProp);
  assert.match(tProp, /src\/workbench\/views\/TripView\.tsx:5 — config=\{TRIP_CFG\}/, tProp);
  assert.doesNotMatch(tProp, /Comment mentioning OptionSwitcher/, tProp);

  // 3d. Callable class method `DataStore.record` still routes to normal callers/neighborhood (not hijacked by value-trace!)
  const rMethod = await refsTool.execute("vt3", { target: "DataStore.record" }, undefined, undefined, ctx);
  const tMethod = rMethod.content[0].text;
  assert.equal(rMethod.structuredContent.ok, true, tMethod);
  assert.equal(rMethod.structuredContent.trace, undefined);
  assert.match(tMethod, /src\/caller\.ts:2/, tMethod);
});

test("4. docs_search emits 2-line condensed header and excludes docs/assessments/**, archive/**, and superseded docs from [CONFLICT] banners", async (t) => {
  const root = makeTempGitRepo("loop-a-docs-polish-");
  const navHome = mkdtempSync(join(tmpdir(), "loop-a-docs-nav-"));
  const prevNavHome = process.env.PI_NAV_HOME;
  const prevNoS1 = process.env.PI_NAV_DISABLE_S1;
  process.env.PI_NAV_HOME = navHome;
  process.env.PI_NAV_DISABLE_S1 = "1";
  t.after(() => {
    if (prevNavHome === undefined) delete process.env.PI_NAV_HOME;
    else process.env.PI_NAV_HOME = prevNavHome;
    if (prevNoS1 === undefined) delete process.env.PI_NAV_DISABLE_S1;
    else process.env.PI_NAV_DISABLE_S1 = prevNoS1;
    rmSync(root, { recursive: true, force: true });
    rmSync(navHome, { recursive: true, force: true });
  });

  mkdirSync(join(root, "docs", "assessments"), { recursive: true });
  mkdirSync(join(root, "archive"), { recursive: true });
  writeFileSync(
    join(root, "docs", "retry-policy.md"),
    "---\nstatus: active\n---\n# Retry Policy\n\n## Limits\nThe retry_timeout is set to 30s and max_retries is 5.\n",
  );
  writeFileSync(
    join(root, "docs", "assessments", "q1-snapshot.md"),
    "# Q1 Assessment Snapshot\n\n## Observed Limits\nThe retry_timeout is set to 120s and max_retries is 99.\n",
  );
  writeFileSync(
    join(root, "archive", "legacy-retry.md"),
    "# Legacy Retry Policy\n\n## Limits\nThe retry_timeout is set to 5s and max_retries is 1.\n",
  );
  writeFileSync(
    join(root, "docs", "old-retry.md"),
    "---\nstatus: superseded\nsuperseded_by: docs/retry-policy.md\n---\n# Old Retry Policy\n\n## Limits\nThe retry_timeout is set to 90s.\n",
  );

  const pi = makeFakePi();
  registerDocsSearchTool(pi);
  const docsTool = pi.tool("docs_search");
  const res = await docsTool.execute("ds1", { query: "retry_timeout max_retries" }, undefined, undefined, { cwd: root });
  const text = res.content[0].text;
  const headerBlock = text.split("\n\n")[0] ?? "";
  const headerLines = headerBlock.split("\n");

  assert.equal(headerLines.length, 2, `expected crisp 2-line header, got ${headerLines.length}:\n${headerBlock}`);
  assert.match(headerLines[0] ?? "", /^Docs search: "retry_timeout max_retries" · (?:lexical|hybrid) · /);
  assert.match(headerLines[1] ?? "", /^Corpus: .*\[closure_complete: true\]/);
  assert.doesNotMatch(headerBlock, /^Coverage:|^\[Closure:|^Answerability:|^Frontmatter:/m, headerBlock);
  assert.doesNotMatch(text, /\[CONFLICT\]/, `assessments/archive/superseded snapshots must NOT trigger [CONFLICT]:\n${text}`);
  assert.equal(res.structuredContent.conflicts, undefined);
});
