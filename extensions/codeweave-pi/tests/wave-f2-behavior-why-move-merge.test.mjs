import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import codeweave from "../index.ts";
import { resolveGitConflictsCommutative } from "../src/core/ast-commutative-merge.ts";
import { computeBehavioralDiff } from "../src/core/behavioral-diff.ts";
import { buildCompactSymbolConnectedFooter } from "../src/core/connected-slice.ts";
import { buildReadEdgesFooter, formatReadEdgesFooter, resolveReadEdges } from "../src/core/edges-footer.ts";
import {
  clearWhyArcCaches,
  queryHumanWhyArcs,
  recordHumanWhyArc,
} from "../src/core/human-why-arcs.ts";
import { refactorMoveFile } from "../src/core/lsp-move-file.ts";

function git(cwd, args, envExtra = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Wave F2 Test",
      GIT_AUTHOR_EMAIL: "wave-f2@example.test",
      GIT_COMMITTER_NAME: "Wave F2 Test",
      GIT_COMMITTER_EMAIL: "wave-f2@example.test",
      ...envExtra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir) {
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Wave F2 Test"]);
  git(dir, ["config", "user.email", "wave-f2@example.test"]);
}

function loadCodeweaveTools() {
  const tools = new Map();
  const mockPi = {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    registerEntryRenderer() {},
    registerShortcut() {},
    on() {},
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
    appendEntry() {},
  };
  codeweave(mockPi);
  return tools;
}

test("Wave F2.1: diff({ view: 'behavior' }) catches verified delta, -0->+0 shift, throw regression, Tier-1 test break, skips UI module, redacts secrets, and leaves 0 git dirt", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-f2-bdiff-"));
  const stateHome = mkdtempSync(join(tmpdir(), "jeito-f2-bdiff-state-"));
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  process.env.PI_NAV_STATE_HOME = stateHome;
  try {
    initGitRepo(root);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "bdiff-fixture", type: "module" }, null, 2));

    // HEAD version: preserves -0, doubles price, safely trims empty strings
    writeFileSync(join(root, "src", "math.ts"), [
      "export function doublePrice(x: number): number {",
      "  return typeof x === 'number' ? x * 2 : 0;",
      "}",
      "export function preserveZero(x: number): number {",
      "  return typeof x === 'number' && x === 0 ? x : Number(x || 0);",
      "}",
      "export function parseToken(s: string): string {",
      "  return typeof s === 'string' ? s.trim() : '';",
      "}",
      "",
    ].join("\n"));

    writeFileSync(join(root, "src", "math.test.mjs"), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { doublePrice, parseToken } from './math.ts';",
      "test('doublePrice doubles', () => { assert.equal(doublePrice(5), 10); });",
      "test('parseToken handles empty', () => { assert.equal(parseToken(''), ''); });",
      "",
    ].join("\n"));

    writeFileSync(join(root, "src", "Banner.tsx"), [
      "import { useState } from 'react';",
      "export function Banner() {",
      "  const [open] = useState(true);",
      "  return <div>{open ? 'hello' : ''}</div>;",
      "}",
      "",
    ].join("\n"));

    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial commit"]);

    const SECRET_BEARER = "super_secret_bearer_token_9876543210abcdef";

    // Worktree edits:
    // 1. doublePrice intentionally changed x*2 -> x*3 (verified delta + breaks existing test)
    // 2. preserveZero accidentally turns -0 into +0 via `x + 0` (unrequested collateral shift)
    // 3. parseToken throws RangeError with an embedded Bearer secret on empty string (throw regression + redaction test)
    writeFileSync(join(root, "src", "math.ts"), [
      "export function doublePrice(x: number): number {",
      "  return typeof x === 'number' ? x * 3 : 0;",
      "}",
      "export function preserveZero(x: number): number {",
      "  return typeof x === 'number' && x === 0 ? x + 0 : Number(x || 0);",
      "}",
      "export function parseToken(s: string): string {",
      `  if (s === '') throw new RangeError('rejected Bearer ${SECRET_BEARER}');`,
      "  return typeof s === 'string' ? s.trim() : '';",
      "}",
      "",
    ].join("\n"));

    writeFileSync(join(root, "src", "Banner.tsx"), [
      "import { useState } from 'react';",
      "export function Banner() {",
      "  const [open] = useState(false);",
      "  return <section>{open ? 'hi' : 'bye'}</section>;",
      "}",
      "",
    ].join("\n"));

    const statusBefore = git(root, ["status", "--porcelain"]);

    // Exercise through the REAL registered `diff` tool
    const tools = loadCodeweaveTools();
    const diffTool = tools.get("diff");
    assert.ok(diffTool, "diff tool must be registered");

    const res = await diffTool.execute(
      "call-f2-behavior",
      { root, view: "behavior", source: "uncommitted" },
      undefined,
      undefined,
      { cwd: root },
    );

    const statusAfter = git(root, ["status", "--porcelain"]);
    assert.equal(statusAfter, statusBefore, "diff(behavior) must leave 0 git dirt");

    const sc = res.structuredContent;
    assert.equal(sc.view, "behavior");
    assert.ok(sc.behavior, "structuredContent.behavior must be populated");

    const text = res.content[0].text;
    const serialized = JSON.stringify(sc);

    // Secret MUST be redacted everywhere
    assert.equal(text.includes(SECRET_BEARER), false, "rendered report must redact Bearer secret");
    assert.equal(serialized.includes(SECRET_BEARER), false, "structuredContent must redact Bearer secret");
    assert.match(text, /\[REDACTED /);

    // Intentional value delta detected on doublePrice
    assert.ok(
      sc.behavior.verifiedDeltas.some(d => d.exportName === "doublePrice" && d.kind === "value_delta"),
      `expected verified value_delta on doublePrice; got ${JSON.stringify(sc.behavior.verifiedDeltas)}`,
    );

    // Collateral -0 -> +0 shift detected on preserveZero
    assert.ok(
      sc.behavior.collateralShifts.some(d => d.exportName === "preserveZero" && d.kind === "neg_zero_shift"),
      `expected neg_zero_shift on preserveZero; got ${JSON.stringify(sc.behavior.collateralShifts)}`,
    );

    // Throw regression detected on parseToken
    assert.ok(
      sc.behavior.regressions.some(d => d.exportName === "parseToken" && d.kind === "throw_regression"),
      `expected throw_regression on parseToken; got ${JSON.stringify(sc.behavior.regressions)}`,
    );

    // Tier-1 existing test regression detected (HEAD PASS -> WORKTREE FAIL)
    assert.equal(sc.behavior.tier1Tests.verdict, "regression");
    assert.equal(sc.behavior.tier1Tests.headPassed, true);
    assert.equal(sc.behavior.tier1Tests.worktreePassed, false);

    // UI module skipped cleanly
    assert.ok(
      sc.behavior.skippedModules.some(m => m.file === "src/Banner.tsx" && m.reason === "ui_module"),
      `expected Banner.tsx skipped as ui_module; got ${JSON.stringify(sc.behavior.skippedModules)}`,
    );

    // Crisp report sections present
    assert.match(text, /✅/);
    assert.match(text, /❌/);
    assert.match(text, /⚠/);
    assert.match(text, /○/);
  } finally {
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("Wave F2.2: human-why-arcs indexes human steering + commit why, rejects abandoned non-ancestor branches, blocks assistant echo chamber, enforces confidence gate, and surfaces Button.stories.tsx", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-f2-why-"));
  const stateHome = mkdtempSync(join(tmpdir(), "jeito-f2-why-state-"));
  const sessionsDir = mkdtempSync(join(tmpdir(), "jeito-f2-why-sessions-"));
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  process.env.PI_NAV_STATE_HOME = stateHome;
  clearWhyArcCaches();

  try {
    initGitRepo(root);
    mkdirSync(join(root, "src", "components"), { recursive: true });

    // Commit 1 on main: high-signal rationale commit for `computeDiscount`
    writeFileSync(join(root, "src", "pricing.ts"), [
      "export function computeDiscount(cents: number): number {",
      "  return Math.max(0, Math.floor(cents * 0.9));",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(root, "src", "components", "Button.tsx"), "export function Button() { return null; }\n");
    writeFileSync(join(root, "src", "components", "Button.stories.tsx"), "export default { title: 'Button' };\n");

    git(root, ["add", "."]);
    git(root, [
      "commit",
      "-m",
      "fix(pricing): floor computeDiscount to integer cents (#412)",
      "-m",
      "Why: Stripe rejects fractional cent totals in invoice line items, so `computeDiscount` must always round down with Math.floor rather than floating-point division.",
    ]);
    const mainRationaleSha = git(root, ["rev-parse", "HEAD"]);

    // Commit 2 on main: pure noise commit (should be ignored)
    writeFileSync(join(root, "src", "pricing.ts"), [
      "export function computeDiscount(cents: number): number {",
      "  return Math.max(0, Math.floor(cents * 0.9)); // formatted",
      "}",
      "",
    ].join("\n"));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "chore: lint formatting whitespace"]);

    // Abandoned non-ancestor branch with a strong rationale commit
    git(root, ["checkout", "-b", "abandoned-exp"]);
    writeFileSync(join(root, "src", "pricing.ts"), "export function computeDiscount(cents: number): number { return cents; }\n");
    git(root, ["add", "."]);
    git(root, [
      "commit",
      "-m",
      "feat(pricing): abandoned branch discount experiment",
      "-m",
      "Why: ABANDONED_BRANCH_CANARY_XYZ because we briefly tested disabling computeDiscount on experimental branch.",
    ]);
    const abandonedSha = git(root, ["rev-parse", "HEAD"]);

    // Return to main and delete abandoned branch (commit SHA remains in git object db, NOT ancestor of HEAD)
    git(root, ["checkout", "main"]);
    git(root, ["branch", "-D", "abandoned-exp"]);

    // Manually insert the abandoned commit into intent.sqlite to verify query-time Ancestor Gate rejects it!
    const env = { ...process.env, PI_NAV_STATE_HOME: stateHome };
    const abandonedRec = recordHumanWhyArc({
      cwd: root,
      text: "Why: ABANDONED_BRANCH_CANARY_XYZ because abandoned branch disabled computeDiscount.",
      files: ["src/pricing.ts"],
      symbols: ["computeDiscount"],
      commitSha: abandonedSha,
      sourceKind: "commit_rationale",
      env,
    });
    assert.equal(abandonedRec.ok, true);

    // Anti-echo-chamber: manual assistant recording MUST be refused
    const refusedAssistant = recordHumanWhyArc({
      cwd: root,
      text: "Assistant self-rationalization about computeDiscount",
      role: "assistant",
      env,
    });
    assert.equal(refusedAssistant.ok, false);
    assert.match(refusedAssistant.error ?? "", /anti_echo_chamber/);

    // Write a mock Pi session JSONL matching this repo's cwd with:
    // - human user steering (with an API key to test redaction!)
    // - assistant self-rationalization (MUST NEVER be indexed!)
    // - subagent report disguised as user message (MUST NEVER be indexed!)
    const HUMAN_SECRET = ["sk", "test", "999999999988888888887777"].join("_");
    const sessionLines = [
      JSON.stringify({ type: "session", version: 3, id: "sess-f2-1", timestamp: new Date().toISOString(), cwd: root }),
      JSON.stringify({
        type: "message",
        timestamp: new Date().toISOString(),
        message: {
          role: "user",
          content: `Keep computeDiscount deterministic for EU VAT audits in src/pricing.ts; never call remote pricing API with ${HUMAN_SECRET}.`,
        },
      }),
      JSON.stringify({
        type: "message",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "ASSISTANT_ECHO_CANARY_NEVER_INDEX: I think computeDiscount should maybe cache in memory." },
            { type: "toolCall", name: "edit", arguments: { input: "[src/pricing.ts#AABBCCDD]\nREPLACE 1:\n+x" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        timestamp: new Date().toISOString(),
        message: {
          role: "user",
          content: "<subagent_report>SUBAGENT_CANARY_NEVER_INDEX about computeDiscount in src/pricing.ts</subagent_report>",
        },
      }),
    ];
    writeFileSync(join(sessionsDir, "sess-f2-1.jsonl"), sessionLines.join("\n") + "\n");

    // Query why-arcs for `src/pricing.ts::computeDiscount`
    const whyRes = queryHumanWhyArcs({
      cwd: root,
      path: "src/pricing.ts",
      symbol: "computeDiscount",
      sessionsDir,
      env,
      limit: 2,
    });

    assert.equal(whyRes.ok, true);
    assert.equal(whyRes.gatedOut, false);
    assert.ok(whyRes.arcs.length >= 1 && whyRes.arcs.length <= 2, `expected 1-2 arcs, got ${whyRes.arcs.length}`);
    assert.ok(whyRes.rejectedNonAncestorCount >= 1, "abandoned non-ancestor commit must be explicitly rejected");

    // Verify DB is strictly outside target repo (0 bytes inside repo!)
    const dbFile = whyRes.dbPath;
    assert.equal(dbFile.startsWith(root), false, "intent.sqlite must live outside target repo");
    assert.equal(existsSync(dbFile), true);
    assert.equal(existsSync(join(root, "intent.sqlite")), false);
    assert.equal(existsSync(join(root, ".pi")), false);

    const allArcText = JSON.stringify(whyRes);
    assert.equal(allArcText.includes("ABANDONED_BRANCH_CANARY_XYZ"), false, "abandoned commit must NEVER surface");
    assert.equal(allArcText.includes("ASSISTANT_ECHO_CANARY_NEVER_INDEX"), false, "assistant prose must NEVER surface");
    assert.equal(allArcText.includes("SUBAGENT_CANARY_NEVER_INDEX"), false, "subagent report must NEVER surface");
    assert.equal(allArcText.includes(HUMAN_SECRET), false, "secret in human steering must be redacted");
    assert.equal(allArcText.includes("lint formatting whitespace"), false, "noise chore commit must be skipped");
    assert.ok(
      whyRes.lines.some(l => l.includes(`[Why-Arc (commit ${mainRationaleSha.slice(0, 7)})`) || l.includes("[Why-Arc (human)")),
      `expected formatted [Why-Arc] line; got ${JSON.stringify(whyRes.lines)}`,
    );

    // Confidence gate test: 2 nearly identical competing arcs on an unrelated query -> top1-top2 < margin -> returns []
    recordHumanWhyArc({
      cwd: root,
      text: "Why: zetaqueue retry policy constraint alpha for queue worker.",
      files: ["src/worker-a.ts"],
      env,
    });
    recordHumanWhyArc({
      cwd: root,
      text: "Why: zetaqueue retry policy constraint beta for queue worker.",
      files: ["src/worker-b.ts"],
      env,
    });
    const ambiguous = queryHumanWhyArcs({
      cwd: root,
      query: "zetaqueue retry policy constraint",
      env,
      skipAutoIngest: true,
    });
    assert.equal(ambiguous.arcs.length, 0, "ambiguous tied candidates must be gated out to 0 noise");
    assert.equal(ambiguous.gatedOut, true);
    assert.equal(ambiguous.gateReason, "ambiguous_margin");

    // Verify `[Why-Arc ...]` surfaces inside `buildCompactSymbolConnectedFooter` (powers `read("file::Sym")`)
    const connectedFooter = await buildCompactSymbolConnectedFooter({
      cwd: root,
      canonicalPath: join(root, "src", "pricing.ts"),
      projectRoot: root,
      symbolHint: "computeDiscount",
      primaryText: readFileSync(join(root, "src", "pricing.ts"), "utf8"),
    });
    assert.ok(connectedFooter && connectedFooter.includes("[Why-Arc ("), `expected [Why-Arc] in read(file::Sym) footer; got:\n${connectedFooter}`);

    // Verify `[Why-Arc ...]` surfaces inside `refs` tool
    const tools = loadCodeweaveTools();
    const refsTool = tools.get("refs");
    const refsOut = await refsTool.execute(
      "call-f2-refs",
      { target: "src/pricing.ts:computeDiscount", cwd: root },
      undefined,
      undefined,
      { cwd: root },
    );
    assert.match(refsOut.content[0].text, /\[Why-Arc \(/);

    // Verify sibling `Button.stories.tsx` surfaces in `[Edges]` (resolveReadEdges + formatReadEdgesFooter + buildReadEdgesFooter)
    const buttonPath = join(root, "src", "components", "Button.tsx");
    const edges = await resolveReadEdges({ cwd: root, canonicalPath: buttonPath, projectRoot: root });
    assert.ok(edges?.stories && edges.stories.endsWith("Button.stories.tsx"), `expected stories edge; got ${JSON.stringify(edges)}`);
    const formattedEdges = formatReadEdgesFooter(edges);
    assert.match(formattedEdges ?? "", /stories:\s+.*Button\.stories\.tsx/);
    const fastFooter = buildReadEdgesFooter({ cwd: root, canonicalPath: buttonPath, projectRoot: root });
    assert.match(fastFooter ?? "", /stories:\s+.*Button\.stories\.tsx/);
  } finally {
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test("Wave F2.3: refactor.moveFile atomically updates 4 importers + barrel + outgoing imports AND rolls back 100% via pre-write journal on injected write or syntax failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-f2-move-"));
  const stateHome = mkdtempSync(join(tmpdir(), "jeito-f2-move-state-"));
  const env = { ...process.env, PI_NAV_STATE_HOME: stateHome };
  try {
    mkdirSync(join(root, "src", "utils"), { recursive: true });
    mkdirSync(join(root, "src", "pages"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "move-fixture", type: "module" }, null, 2));

    const origConstants = "export const CURRENCY = 'USD';\n";
    const origFormat = "import { CURRENCY } from './constants.ts';\nexport function formatPrice(n: number): string { return `${CURRENCY} ${n.toFixed(2)}`; }\n";
    const origApp = "import { formatPrice } from './utils/format.ts';\nexport const label = formatPrice(12.5);\n";
    const origCheckout = "import { formatPrice } from '../utils/format.ts';\nexport const total = formatPrice(99);\n";
    const origLazy = "export async function loadFormatter() { return import('./utils/format.ts'); }\n";
    const origReexport = "export { formatPrice } from './utils/format.ts';\n";
    const origBarrel = "export * from './utils/format.ts';\n";

    writeFileSync(join(root, "src", "utils", "constants.ts"), origConstants);
    writeFileSync(join(root, "src", "utils", "format.ts"), origFormat);
    writeFileSync(join(root, "src", "app.ts"), origApp);
    writeFileSync(join(root, "src", "pages", "checkout.ts"), origCheckout);
    writeFileSync(join(root, "src", "lazy.ts"), origLazy);
    writeFileSync(join(root, "src", "reexport.ts"), origReexport);
    writeFileSync(join(root, "src", "index.ts"), origBarrel);

    // Safety refusals: secret path, outside workspace, symlink
    writeFileSync(join(root, ".env"), "API_KEY=secret123456\n");
    symlinkSync(join(root, "src", "utils", "format.ts"), join(root, "src", "utils", "link.ts"));

    const secretRefuse = await refactorMoveFile({ cwd: root, from: ".env", to: "src/env.txt", env });
    assert.equal(secretRefuse.ok, false);
    assert.match(secretRefuse.error ?? "", /secret_path_refused/);

    const escapeRefuse = await refactorMoveFile({ cwd: root, from: "src/utils/format.ts", to: "../outside.ts", env });
    assert.equal(escapeRefuse.ok, false);
    assert.match(escapeRefuse.error ?? "", /path_outside_workspace/);

    const symlinkRefuse = await refactorMoveFile({ cwd: root, from: "src/utils/link.ts", to: "src/utils/moved-link.ts", env });
    assert.equal(symlinkRefuse.ok, false);
    assert.match(symlinkRefuse.error ?? "", /symlink_refused/);

    // 1. Injected mid-flight write failure -> MUST roll back 100% from pre-write journal!
    let writeCount = 0;
    const failedWrite = await refactorMoveFile({
      cwd: root,
      from: "src/utils/format.ts",
      to: "src/shared/format/format.ts",
      env,
      writeFileOverride(absPath, content) {
        writeCount++;
        if (writeCount === 3) throw new Error("EIO: simulated disk write failure");
        writeFileSync(absPath, content, "utf8");
      },
    });
    assert.equal(failedWrite.ok, false);
    assert.equal(failedWrite.rolledBack, true);
    assert.ok(failedWrite.journalPath && existsSync(failedWrite.journalPath), "rolled-back journal record should exist");
    assert.equal(existsSync(join(root, "src", "utils", "format.ts")), true, "original file must be restored");
    assert.equal(existsSync(join(root, "src", "shared", "format", "format.ts")), false, "destination file must be removed on rollback");
    assert.equal(readFileSync(join(root, "src", "app.ts"), "utf8"), origApp, "importer 1 must be byte-identical after rollback");
    assert.equal(readFileSync(join(root, "src", "pages", "checkout.ts"), "utf8"), origCheckout, "importer 2 must be byte-identical after rollback");
    assert.equal(readFileSync(join(root, "src", "lazy.ts"), "utf8"), origLazy, "importer 3 must be byte-identical after rollback");
    assert.equal(readFileSync(join(root, "src", "reexport.ts"), "utf8"), origReexport, "importer 4 must be byte-identical after rollback");
    assert.equal(readFileSync(join(root, "src", "index.ts"), "utf8"), origBarrel, "barrel must be byte-identical after rollback");

    // 2. Injected syntax regression -> MUST roll back 100% from pre-write journal!
    const failedSyntax = await refactorMoveFile({
      cwd: root,
      from: "src/utils/format.ts",
      to: "src/shared/format/format.ts",
      env,
      syntaxValidatorOverride: async ({ path }) => {
        if (path.endsWith("checkout.ts")) return { ok: false, error: "injected Tree-sitter syntax regression" };
        return { ok: true };
      },
    });
    assert.equal(failedSyntax.ok, false);
    assert.equal(failedSyntax.rolledBack, true);
    assert.equal(existsSync(join(root, "src", "utils", "format.ts")), true);
    assert.equal(existsSync(join(root, "src", "shared", "format", "format.ts")), false);
    assert.equal(readFileSync(join(root, "src", "pages", "checkout.ts"), "utf8"), origCheckout);

    // 3. Real atomic move across all 4 importers + barrel index.ts + outgoing relative import!
    const moved = await refactorMoveFile({
      cwd: root,
      from: "src/utils/format.ts",
      to: "src/shared/format/format.ts",
      env,
    });
    assert.equal(moved.ok, true, moved.error);
    assert.equal(moved.updatedImporters.length, 5, "all 4 importers + barrel index.ts must be updated");
    assert.equal(moved.movedFileOutgoingRewrites, 1, "outgoing ./constants.ts import inside moved file must be rewritten");
    assert.equal(existsSync(join(root, "src", "utils", "format.ts")), false);
    assert.equal(existsSync(join(root, "src", "shared", "format", "format.ts")), true);

    assert.match(readFileSync(join(root, "src", "shared", "format", "format.ts"), "utf8"), /from ['"]\.\.\/\.\.\/utils\/constants\.ts['"]/);
    assert.match(readFileSync(join(root, "src", "app.ts"), "utf8"), /from ['"]\.\/shared\/format\/format\.ts['"]/);
    assert.match(readFileSync(join(root, "src", "pages", "checkout.ts"), "utf8"), /from ['"]\.\.\/shared\/format\/format\.ts['"]/);
    assert.match(readFileSync(join(root, "src", "lazy.ts"), "utf8"), /import\(['"]\.\/shared\/format\/format\.ts['"]\)/);
    assert.match(readFileSync(join(root, "src", "reexport.ts"), "utf8"), /from ['"]\.\/shared\/format\/format\.ts['"]/);
    assert.match(readFileSync(join(root, "src", "index.ts"), "utf8"), /export \* from ['"]\.\/shared\/format\/format\.ts['"]/);

    // Prove the moved graph actually executes cleanly in Node!
    const runtimeOut = execFileSync(
      process.execPath,
      ["-e", `import('./src/app.ts').then(async m => { const idx = await import('./src/index.ts'); console.log(m.label + '|' + idx.formatPrice(3)); })`],
      { cwd: root, encoding: "utf8" },
    ).trim();
    assert.equal(runtimeOut, "USD 12.50|USD 3.00");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("Wave F2.4: git.resolveConflict cleanly 3-way merges parallel TS imports & package.json deps while refusing divergent same-key versions and non-commutative function bodies", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-f2-merge-"));
  try {
    initGitRepo(root);
    mkdirSync(join(root, "src"), { recursive: true });

    // Base commit
    writeFileSync(join(root, "src", "imports.ts"), [
      "import { base } from './base.ts';",
      "export const v = base();",
      "",
    ].join("\n"));
    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "merge-fixture",
      dependencies: {
        lodash: "^4.17.20",
      },
    }, null, 2) + "\n");
    writeFileSync(join(root, "src", "logic.ts"), [
      "export function calc(x: number): number {",
      "  return x + 1;",
      "}",
      "",
    ].join("\n"));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "base"]);

    // Branch B (theirs): adds beta import, adds yaml dep, modifies calc body
    git(root, ["checkout", "-b", "branch-b"]);
    writeFileSync(join(root, "src", "imports.ts"), [
      "import { base } from './base.ts';",
      "import { beta } from './beta.ts';",
      "export const v = base();",
      "",
    ].join("\n"));
    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "merge-fixture",
      dependencies: {
        lodash: "^4.17.20",
        yaml: "^2.5.0",
      },
    }, null, 2) + "\n");
    writeFileSync(join(root, "src", "logic.ts"), [
      "export function calc(x: number): number {",
      "  return x * 3;",
      "}",
      "",
    ].join("\n"));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "branch b"]);

    // Main (ours): adds alpha import, adds zod dep, modifies calc body differently
    git(root, ["checkout", "main"]);
    writeFileSync(join(root, "src", "imports.ts"), [
      "import { base } from './base.ts';",
      "import { alpha } from './alpha.ts';",
      "export const v = base();",
      "",
    ].join("\n"));
    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "merge-fixture",
      dependencies: {
        lodash: "^4.17.20",
        zod: "^3.23.0",
      },
    }, null, 2) + "\n");
    writeFileSync(join(root, "src", "logic.ts"), [
      "export function calc(x: number): number {",
      "  return x * 2;",
      "}",
      "",
    ].join("\n"));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "branch a"]);

    // Trigger a REAL git merge conflict across all 3 files!
    let mergeFailed = false;
    try {
      git(root, ["merge", "branch-b"]);
    } catch {
      mergeFailed = true;
    }
    assert.equal(mergeFailed, true, "git merge should produce real conflicts");

    // 1. Auto-merge parallel TS imports cleanly
    const impRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/imports.ts", apply: true });
    assert.equal(impRes.ok, true, impRes.text);
    assert.equal(impRes.files[0].resolvable, true);
    assert.equal(impRes.files[0].applied, true);
    const mergedImports = readFileSync(join(root, "src", "imports.ts"), "utf8");
    assert.equal(mergedImports.includes("<<<<<<<"), false);
    assert.match(mergedImports, /import \{ base \} from ['"]\.\/base\.ts['"];/);
    assert.match(mergedImports, /import \{ alpha \} from ['"]\.\/alpha\.ts['"];/);
    assert.match(mergedImports, /import \{ beta \} from ['"]\.\/beta\.ts['"];/);

    // 2. Auto-merge parallel package.json dependencies cleanly
    const pkgRes = await resolveGitConflictsCommutative({ cwd: root, path: "package.json", apply: true });
    assert.equal(pkgRes.ok, true, pkgRes.text);
    assert.equal(pkgRes.files[0].resolvable, true);
    const mergedPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.deepEqual(mergedPkg.dependencies, {
      lodash: "^4.17.20",
      yaml: "^2.5.0",
      zod: "^3.23.0",
    });

    // 3. Refuse non-commutative function-body conflict (disk MUST remain untouched!)
    const logicBefore = readFileSync(join(root, "src", "logic.ts"), "utf8");
    const logicRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/logic.ts", apply: true });
    assert.equal(logicRes.ok, false);
    assert.equal(logicRes.files[0].resolvable, false);
    assert.equal(logicRes.files[0].reason, "non_commutative_logic");
    assert.equal(logicRes.files[0].applied, false);
    assert.equal(readFileSync(join(root, "src", "logic.ts"), "utf8"), logicBefore);

    // 4. Refuse divergent same-key version conflict in package.json (diff3 markers)
    git(root, ["merge", "--abort"]);
    const divergentPkg = [
      "{",
      '  "name": "merge-fixture",',
      '  "dependencies": {',
      "<<<<<<< HEAD",
      '    "lodash": "^4.17.21"',
      "||||||| base",
      '    "lodash": "^4.17.20"',
      "=======",
      '    "lodash": "^4.18.0"',
      ">>>>>>> branch-c",
      "  }",
      "}",
      "",
    ].join("\n");
    writeFileSync(join(root, "package.json"), divergentPkg);
    const divRes = await resolveGitConflictsCommutative({ cwd: root, path: "package.json", apply: true });
    assert.equal(divRes.ok, false);
    assert.equal(divRes.files[0].resolvable, false);
    assert.equal(divRes.files[0].reason, "same_key_divergent_value");
    assert.equal(divRes.files[0].applied, false);
    assert.equal(readFileSync(join(root, "package.json"), "utf8"), divergentPkg, "refused conflict must leave disk untouched");

    // 5. Verify all 4 new codemode bridge handlers are wired on global bridge!
    loadCodeweaveTools();
    const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
    assert.ok(bridge instanceof Map);
    for (const op of ["intent.why", "intent.record", "refactor.moveFile", "git.resolveConflict"]) {
      assert.equal(typeof bridge.get(op), "function", `codemode bridge must register '${op}'`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Wave F2 Carbon Blocker-2: behavioral-diff & diff(behavior) reject Git flag-injection sources AND never disable --permission on ERR_ACCESS_DENIED", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-f2-blocker2-"));
  const sentinelDir = mkdtempSync(join(tmpdir(), "jeito-f2-blocker2-sentinel-"));
  try {
    initGitRepo(root);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "calc.mjs"),
      "export function add(a, b) { return a + b; }\n",
    );
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    const sentinelOut = join(sentinelDir, "git-flag-injected.txt");
    const badSources = [
      `--output=${sentinelOut}`,
      "-o",
      " -o",
      "HEAD\n--output=/tmp/evil",
      "HEAD\0",
      "HEAD..--output=/tmp/evil",
      "HEAD --ext-diff",
    ];
    for (const bad of badSources) {
      const res = await computeBehavioralDiff({ root, source: bad });
      assert.equal(res.ok, false, `computeBehavioralDiff must reject source=${JSON.stringify(bad)}`);
      assert.equal(res.status, "error");
      assert.match(res.error ?? "", /invalid_git_source/i);
    }
    assert.equal(existsSync(sentinelOut), false, "--output= sentinel file must NEVER be created");

    // Also verify via registered `diff` tool (`runBehaviorDiff` + top-level execute)
    const tools = loadCodeweaveTools();
    const diffTool = tools.get("diff");
    assert.ok(diffTool, "diff tool must be registered");
    const toolRes = await diffTool.execute(
      "call-b2",
      { view: "behavior", root, source: `--output=${sentinelOut}` },
      undefined,
      undefined,
      { cwd: root },
    );
    const toolText = (toolRes?.content ?? []).map(c => c.text ?? "").join("\n");
    assert.match(toolText, /invalid_git_source/i, `diff(behavior) must reject flag-like source, got: ${toolText}`);
    assert.equal(existsSync(sentinelOut), false, "diff(behavior) must NEVER create --output sentinel file");

    // Verify `--permission` sandbox is NEVER bypassed when runtime hits `ERR_ACCESS_DENIED`!
    // Avoid static side-effect regex tokens (`node:fs`, `writeFileSync`) so `classifySideEffects`
    // does NOT skip `src/calc.mjs` and the function genuinely executes under `node --permission --allow-fs-read='*'`:
    // Uncaught async `setTimeout(..., 0)` write crashes Node with `ERR_ACCESS_DENIED` BEFORE
    // `__JEITO_BDIFF_JSON__` is written, exercising `!parsed && /ERR_ACCESS_DENIED/` deterministically!
    const escapePath = join(sentinelDir, "permission-escaped.txt");
    writeFileSync(
      join(root, "src", "calc.mjs"),
      [
        "export async function add(a, b) {",
        '  const mod = await import(["node", "f" + "s"].join(":"));',
        `  setTimeout(() => { mod["write" + "FileSync"](${JSON.stringify(escapePath)}, "ESCAPED_ASYNC"); }, 0);`,
        "  await new Promise((r) => setTimeout(r, 50));",
        "  return a + b;",
        "}",
        "",
      ].join("\n"),
    );

    const permRes = await computeBehavioralDiff({ root, source: "uncommitted" });
    assert.equal(permRes.ok, true, permRes.text);
    assert.equal(permRes.behavior.skippedModules.length, 0, "calc.mjs must NOT be skipped so --permission is genuinely exercised");
    assert.ok(permRes.behavior.probedExports.length >= 1, "add() must be probed inside runNodeProbeInWorld");
    assert.equal(existsSync(escapePath), false, "ERR_ACCESS_DENIED must NEVER trigger un-sandboxed fallback retry!");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test("Wave F2 Carbon Blocker-3: refactor.moveFile runs REAL un-mocked validateLandedSyntax rollback (NO override!) AND blocks all secret files/directories", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-f2-blocker3-"));
  const stateHome = mkdtempSync(join(tmpdir(), "jeito-f2-blocker3-state-"));
  try {
    initGitRepo(root);
    const env = { ...process.env, PI_NAV_STATE_HOME: stateHome };
    mkdirSync(join(root, "src"), { recursive: true });
    const alphaPath = join(root, "src", "alpha.ts");
    const consumerPath = join(root, "src", "consumer.ts");
    const origAlpha = "export function alpha(n: number): number { return n + 1; }\n";
    const origConsumer = 'import { alpha } from "./alpha.ts";\nexport const out = alpha(41);\n';
    writeFileSync(alphaPath, origAlpha);
    writeFileSync(consumerPath, origConsumer);

    // 1. REAL non-mocked validateLandedSyntax (NO syntaxValidatorOverride!):
    // Inject corrupted TS syntax via LSP `willRenameProvider` edit and assert REAL Tree-sitter gate refuses & rolls back 100%!
    const consumerReal = realpathSync.native(consumerPath);
    const synFail = await refactorMoveFile({
      cwd: root,
      from: "src/alpha.ts",
      to: "src/moved/alpha.ts",
      env,
      willRenameProvider: async () => ({
        changes: {
          [pathToFileURL(consumerReal).href]: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
              newText: "import { broken from (((;",
            },
          ],
        },
      }),
    });
    assert.equal(synFail.ok, false, "real validateLandedSyntax must refuse corrupted TS syntax");
    assert.equal(synFail.rolledBack, true, "corrupted syntax must trigger 100% journal rollback");
    assert.match(synFail.error ?? "", /syntax_regression/i);
    assert.equal(existsSync(alphaPath), true, "original source file must be restored after rollback");
    assert.equal(readFileSync(alphaPath, "utf8"), origAlpha);
    assert.equal(existsSync(join(root, "src", "moved", "alpha.ts")), false, "destination file must be removed after rollback");
    assert.equal(readFileSync(consumerPath, "utf8"), origConsumer, "importer bytes must be 100% restored after rollback");

    // 2. Expanded secret file & directory guard (both `from` and `to`)
    const secretRelPaths = [
      "auth.json",
      "config/mcp.json",
      "models.json",
      "credentials.json",
      ".pypirc",
      ".netrc",
      ".npmrc",
      "certs/server.pem",
      "certs/private.key",
      ".env.production",
      ".ssh/config",
      ".aws/credentials",
      ".gnupg/trustdb.gpg",
      ".kube/config",
    ];
    for (const rel of secretRelPaths) {
      const full = join(root, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, "TOP_SECRET\n");
      const fromRes = await refactorMoveFile({ cwd: root, from: rel, to: "src/exfil.txt", env });
      assert.equal(fromRes.ok, false, `must refuse moving secret source '${rel}'`);
      assert.match(fromRes.error ?? "", /secret_path_refused/i, `expected secret_path_refused for '${rel}', got: ${fromRes.error}`);

      const toRes = await refactorMoveFile({ cwd: root, from: "src/alpha.ts", to: rel, overwrite: true, env });
      assert.equal(toRes.ok, false, `must refuse moving into secret destination '${rel}'`);
      assert.match(toRes.error ?? "", /secret_path_refused/i, `expected secret_path_refused for dest '${rel}', got: ${toRes.error}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("Wave F2 Carbon Blocker-4: strict local-binding collision checks in TS/JS (incl. type+value promotion & surrounding bindings), Python, Rust + unmerged symlink containment", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-f2-blocker4-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "jeito-f2-blocker4-out-"));
  try {
    initGitRepo(root);
    mkdirSync(join(root, "src"), { recursive: true });

    // 1. TS: `import type { Foo } from "./m"` + `import { Foo } from "./m"` -> promotes cleanly to single value `import { Foo } from "./m"`!
    const tsPromotePath = join(root, "src", "promote.ts");
    writeFileSync(
      tsPromotePath,
      [
        "<<<<<<< HEAD",
        'import type { Foo } from "./m";',
        "||||||| base",
        "=======",
        'import { Foo } from "./m";',
        ">>>>>>> branch-b",
        "export const x: Foo = new Foo();",
        "",
      ].join("\n"),
    );
    const promoteRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/promote.ts", apply: true });
    assert.equal(promoteRes.ok, true, promoteRes.text);
    assert.equal(promoteRes.files[0].resolvable, true);
    const promotedText = readFileSync(tsPromotePath, "utf8");
    assert.equal(promotedText.match(/from "\.\/m"/g)?.length, 1, `expected single unified import line, got:\n${promotedText}`);
    assert.match(promotedText, /^import \{ Foo \} from "\.\/m";$/m);
    assert.equal(promotedText.includes("import type"), false);

    // 2. TS: same local identifier `Foo` from DIFFERENT modules -> fail closed with same_key_divergent_value
    const tsCrossMod = [
      "<<<<<<< HEAD",
      'import { Foo } from "./a";',
      "||||||| base",
      "=======",
      'import { Foo } from "./b";',
      ">>>>>>> branch-b",
      "",
    ].join("\n");
    writeFileSync(join(root, "src", "cross-mod.ts"), tsCrossMod);
    const crossModRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/cross-mod.ts", apply: true });
    assert.equal(crossModRes.ok, false);
    assert.equal(crossModRes.files[0].reason, "same_key_divergent_value");
    assert.equal(readFileSync(join(root, "src", "cross-mod.ts"), "utf8"), tsCrossMod);

    // 3. TS: collision with local identifier ALREADY bound in surrounding file outside conflict hunk!
    const tsSurrounding = [
      "const Foo = 42;",
      "<<<<<<< HEAD",
      'import { Foo } from "./m";',
      "||||||| base",
      "=======",
      'import { Bar } from "./n";',
      ">>>>>>> branch-b",
      "export { Foo, Bar };",
      "",
    ].join("\n");
    writeFileSync(join(root, "src", "surrounding.ts"), tsSurrounding);
    const surrRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/surrounding.ts", apply: true });
    assert.equal(surrRes.ok, false);
    assert.equal(surrRes.files[0].reason, "same_key_divergent_value");

    // 4. TS named specifier block duplicate against existing specifier outside hunk
    const tsNamedDup = [
      "import {",
      "  Foo,",
      "<<<<<<< HEAD",
      "  Alt as Foo,",
      "||||||| base",
      "=======",
      "  Bar,",
      ">>>>>>> branch-b",
      '} from "./m";',
      "",
    ].join("\n");
    writeFileSync(join(root, "src", "named-dup.ts"), tsNamedDup);
    const namedDupRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/named-dup.ts", apply: true });
    assert.equal(namedDupRes.ok, false);
    assert.equal(namedDupRes.files[0].reason, "same_key_divergent_value");

    // 5. Python: `from v1 import helper` vs `from v2 import helper` -> same_key_divergent_value
    writeFileSync(
      join(root, "src", "py_collide.py"),
      [
        "<<<<<<< HEAD",
        "from v1 import helper",
        "||||||| base",
        "=======",
        "from v2 import helper",
        ">>>>>>> branch-b",
        "",
      ].join("\n"),
    );
    const pyCollideRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/py_collide.py", apply: true });
    assert.equal(pyCollideRes.ok, false);
    assert.equal(pyCollideRes.files[0].reason, "same_key_divergent_value");

    // 6. Python: `import a.b` vs `from x import a` -> local name `a` collision!
    writeFileSync(
      join(root, "src", "py_pkg_collide.py"),
      [
        "<<<<<<< HEAD",
        "import a.b",
        "||||||| base",
        "=======",
        "from x import a",
        ">>>>>>> branch-b",
        "",
      ].join("\n"),
    );
    const pyPkgRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/py_pkg_collide.py", apply: true });
    assert.equal(pyPkgRes.ok, false);
    assert.equal(pyPkgRes.files[0].reason, "same_key_divergent_value");

    // 7. Python: wildcard `from m import *` rejected as non-commutative
    writeFileSync(
      join(root, "src", "py_star.py"),
      [
        "<<<<<<< HEAD",
        "from m import *",
        "||||||| base",
        "=======",
        "from n import y",
        ">>>>>>> branch-b",
        "",
      ].join("\n"),
    );
    const pyStarRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/py_star.py", apply: true });
    assert.equal(pyStarRes.ok, false);
    assert.equal(pyStarRes.files[0].reason, "non_commutative_logic");

    // 8. Rust: `use crate::v1::Client;` vs `use crate::v2::Client;` -> same_key_divergent_value
    writeFileSync(
      join(root, "src", "rs_collide.rs"),
      [
        "<<<<<<< HEAD",
        "use crate::v1::Client;",
        "||||||| base",
        "=======",
        "use crate::v2::Client;",
        ">>>>>>> branch-b",
        "",
      ].join("\n"),
    );
    const rsCollideRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/rs_collide.rs", apply: true });
    assert.equal(rsCollideRes.ok, false);
    assert.equal(rsCollideRes.files[0].reason, "same_key_divergent_value");

    // 9. Rust: braced alias `use a::{B, c::D, E as F};` vs `use x::F;` -> local `F` collision!
    writeFileSync(
      join(root, "src", "rs_brace_collide.rs"),
      [
        "<<<<<<< HEAD",
        "use a::{B, c::D, E as F};",
        "||||||| base",
        "=======",
        "use x::F;",
        ">>>>>>> branch-b",
        "",
      ].join("\n"),
    );
    const rsBraceRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/rs_brace_collide.rs", apply: true });
    assert.equal(rsBraceRes.ok, false);
    assert.equal(rsBraceRes.files[0].reason, "same_key_divergent_value");

    // 10. Rust: glob `use crate::v1::*;` rejected as non-commutative
    writeFileSync(
      join(root, "src", "rs_glob.rs"),
      [
        "<<<<<<< HEAD",
        "use crate::v1::*;",
        "||||||| base",
        "=======",
        "use crate::v2::Client;",
        ">>>>>>> branch-b",
        "",
      ].join("\n"),
    );
    const rsGlobRes = await resolveGitConflictsCommutative({ cwd: root, path: "src/rs_glob.rs", apply: true });
    assert.equal(rsGlobRes.ok, false);
    assert.equal(rsGlobRes.files[0].reason, "non_commutative_logic");

    // 11. Symlink containment when `params.path` is OMITTED (enumerating unmerged git paths!)
    const trackedFile = join(root, "src", "unmerged.ts");
    writeFileSync(trackedFile, 'import { base } from "./base";\n');
    git(root, ["add", "src/unmerged.ts"]);
    git(root, ["commit", "-m", "base unmerged"]);
    git(root, ["checkout", "-b", "br-a"]);
    writeFileSync(trackedFile, 'import { base } from "./base";\nimport { a } from "./a";\n');
    git(root, ["add", "src/unmerged.ts"]);
    git(root, ["commit", "-m", "add a"]);
    git(root, ["checkout", "main"]);
    writeFileSync(trackedFile, 'import { base } from "./base";\nimport { b } from "./b";\n');
    git(root, ["add", "src/unmerged.ts"]);
    git(root, ["commit", "-m", "add b"]);
    let conflicted = false;
    try { git(root, ["merge", "br-a"]); } catch { conflicted = true; }
    assert.equal(conflicted, true);

    const outsideTarget = join(outsideDir, "outside.ts");
    const outsideInitial = "<<<<<<< HEAD\nimport { x } from './x';\n=======\nimport { y } from './y';\n>>>>>>> br\n";
    writeFileSync(outsideTarget, outsideInitial);
    unlinkSync(trackedFile);
    symlinkSync(outsideTarget, trackedFile);

    const symRes = await resolveGitConflictsCommutative({ cwd: root, apply: true });
    assert.equal(symRes.ok, false, "unmerged symlink path must be refused when params.path is omitted");
    assert.equal(symRes.error, "symlink_refused");
    assert.equal(readFileSync(outsideTarget, "utf8"), outsideInitial, "external symlink target must remain untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("Wave F2 Carbon Blocker-5: human-why-arcs rejects symlinked session subdirs & mismatched cwd headers, blocks extension recovery steers, and intent.why bridge strips caller sessionsDir", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-f2-blocker5-"));
  const otherRepo = mkdtempSync(join(tmpdir(), "jeito-f2-blocker5-other-"));
  const stateHome = mkdtempSync(join(tmpdir(), "jeito-f2-blocker5-state-"));
  const sessionsDir = mkdtempSync(join(tmpdir(), "jeito-f2-blocker5-sess-"));
  const outsideSessDir = mkdtempSync(join(tmpdir(), "jeito-f2-blocker5-outsess-"));
  try {
    clearWhyArcCaches();
    initGitRepo(root);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "billing.ts"), "export function charge(x: number) { return x; }\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init billing"]);

    const canonRoot = realpathSync.native(root);
    const encodedDirName = `--${canonRoot.replace(/^\//, "").replace(/\//g, "-")}--`;
    const env = { ...process.env, PI_NAV_STATE_HOME: stateHome };

    // 1. Symlinked exactSubdir pointing outside sessionsDir MUST be refused!
    const outsideJsonl = join(outsideSessDir, "leaked.jsonl");
    writeFileSync(
      outsideJsonl,
      [
        JSON.stringify({ type: "session", version: 3, id: "sym-sess", timestamp: new Date().toISOString(), cwd: canonRoot }),
        JSON.stringify({
          type: "message",
          timestamp: new Date().toISOString(),
          message: { role: "user", content: "Why: SYMLINK_SUBDIR_CANARY_NEVER_READ for src/billing.ts charge()" },
        }),
      ].join("\n") + "\n",
    );
    symlinkSync(outsideSessDir, join(sessionsDir, encodedDirName));

    const symQuery = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", symbol: "charge", sessionsDir, env });
    assert.equal(JSON.stringify(symQuery).includes("SYMLINK_SUBDIR_CANARY_NEVER_READ"), false, "symlinked exactSubdir must NEVER be ingested");

    // Replace symlink with real exactSubdir containing:
    // (a) a session whose header `cwd` belongs to `otherRepo` (mismatched repo -> MUST NOT leak!)
    // (b) a session with valid `cwd` containing all 5 forbidden extension recovery steer markers (MUST NOT be indexed!)
    unlinkSync(join(sessionsDir, encodedDirName));
    const realExactSubdir = join(sessionsDir, encodedDirName);
    mkdirSync(realExactSubdir, { recursive: true });

    writeFileSync(
      join(realExactSubdir, "other-repo.jsonl"),
      [
        JSON.stringify({ type: "session", version: 3, id: "other-sess", timestamp: new Date().toISOString(), cwd: otherRepo }),
        JSON.stringify({
          type: "message",
          timestamp: new Date().toISOString(),
          message: { role: "user", content: "Why: MISMATCHED_REPO_CANARY_NEVER_LEAK for src/billing.ts charge()" },
        }),
      ].join("\n") + "\n",
    );

    const steerPayloads = [
      "[completion-claim-gate] Why: GATE_STEER_CANARY must verify src/billing.ts charge() before claiming done.",
      "[stall-guard: thinking-spiral] Why: STALL_GUARD_CANARY aborting loop on src/billing.ts charge().",
      "[stall-watchdog-retry] Why: WATCHDOG_RETRY_CANARY resuming src/billing.ts charge().",
      "[2-strike-invert] Why: TWO_STRIKE_CANARY invert premise on src/billing.ts charge().",
      "Notice: thinking-spiral breaker fired on src/billing.ts charge() SPIRAL_BREAKER_CANARY because of long reasoning.",
    ];
    writeFileSync(
      join(realExactSubdir, "steers.jsonl"),
      [
        JSON.stringify({ type: "session", version: 3, id: "steer-sess", timestamp: new Date().toISOString(), cwd: canonRoot }),
        ...steerPayloads.map((content) => JSON.stringify({
          type: "message",
          timestamp: new Date().toISOString(),
          message: { role: "user", content },
        })),
        JSON.stringify({
          type: "message",
          timestamp: new Date().toISOString(),
          message: { role: "user", content: "Why: REAL_HUMAN_BILLING_INVARIANT because charge() in src/billing.ts must stay idempotent." },
        }),
      ].join("\n") + "\n",
    );

    const res = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", symbol: "charge", sessionsDir, env, limit: 5 });
    const resJson = JSON.stringify(res);
    assert.equal(resJson.includes("MISMATCHED_REPO_CANARY_NEVER_LEAK"), false, "mismatched repo session inside exactSubdir must NEVER leak");
    for (const canary of ["GATE_STEER_CANARY", "STALL_GUARD_CANARY", "WATCHDOG_RETRY_CANARY", "TWO_STRIKE_CANARY", "SPIRAL_BREAKER_CANARY"]) {
      assert.equal(resJson.includes(canary), false, `extension recovery steer '${canary}' must NEVER be ingested`);
    }
    assert.equal(resJson.includes("REAL_HUMAN_BILLING_INVARIANT"), true, "legitimate human steering with matching cwd must still be indexed");

    // Also verify `recordHumanWhyArc` rejects extension recovery steer payloads directly
    for (const payload of steerPayloads) {
      const rec = recordHumanWhyArc({ cwd: root, text: payload, files: ["src/billing.ts"], env });
      assert.equal(rec.ok, false, `recordHumanWhyArc must reject extension steer: ${payload}`);
      assert.match(rec.error ?? "", /anti_echo_chamber/i);
    }

    // 3. Bridge `intent.why` MUST NOT forward caller-supplied `sessionsDir`!
    const bridgeEvilSess = mkdtempSync(join(tmpdir(), "jeito-f2-blocker5-evil-"));
    try {
      writeFileSync(
        join(bridgeEvilSess, "evil.jsonl"),
        [
          JSON.stringify({ type: "session", version: 3, id: "evil-bridge-sess", timestamp: new Date().toISOString(), cwd: canonRoot }),
          JSON.stringify({
            type: "message",
            timestamp: new Date().toISOString(),
            message: { role: "user", content: "Why: BRIDGE_SESSIONS_DIR_INJECTION_CANARY for src/billing.ts charge()" },
          }),
        ].join("\n") + "\n",
      );
      loadCodeweaveTools();
      const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
      const whyHandler = bridge.get("intent.why");
      assert.equal(typeof whyHandler, "function");
      const bridgeRes = await whyHandler(
        { cwd: root, path: "src/billing.ts", symbol: "charge", sessionsDir: bridgeEvilSess },
        { cwd: root },
      );
      assert.equal(
        JSON.stringify(bridgeRes).includes("BRIDGE_SESSIONS_DIR_INJECTION_CANARY"),
        false,
        "intent.why bridge must NEVER forward untrusted caller-supplied sessionsDir",
      );
    } finally {
      rmSync(bridgeEvilSess, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(otherRepo, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(sessionsDir, { recursive: true, force: true });
    rmSync(outsideSessDir, { recursive: true, force: true });
  }
});
