import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { prepareNavigation } from "../scripts/navigation-prepare.mjs";
import { summarizeNavigationAudit } from "../scripts/navigation-audit.mjs";
import { projectNavigationSetupLogPath } from "../src/core/navigation-config.ts";
import { extractPeerContractSignature } from "../src/core/graph-primitives.ts";
import { graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { computeSeamDigest } from "../src/core/seam-digest.ts";
import { auditTestSource } from "../src/core/test-slop-audit.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
function createPiHarness() {
  const tools = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
  return {
    pi,
    tool(name) {
      const def = tools.get(name);
      assert.ok(def, `tool ${name} not registered`);
      return def;
    },
  };
}

function initGitRepo(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function commitAll(dir, message = "init") {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

test("Defect 1: prepareNavigation --auto writes 0 bytes into <cwd>/.pi/ and redirects setup log to external project store", async (t) => {
  const repo = initGitRepo("polish2-zero-pollute-");
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "polish2-state-home-")));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  mkdirSync(join(repo, "docs"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "# Clean Repo\n\nOverview of the clean repository.\n");
  writeFileSync(join(repo, "docs", "guide.md"), "# Guide\n\nHow things work.\n");
  writeFileSync(join(repo, "src", "index.ts"), "export const ok = true;\n");
  commitAll(repo);

  const env = {
    ...process.env,
    PI_NAV_STATE_HOME: stateHome,
    PI_NAV_AUTOMATION_CONFIG: join(stateHome, "missing-config.json"),
  };

  const result = await prepareNavigation(["--path", repo, "--auto", "--backend", "qmd"], { env });
  assert.ok(Array.isArray(result.execution) && result.execution.length >= 1, "expected auto execution records");

  // Clean target repo must stay 100% free of `.pi/` pollution!
  assert.equal(existsSync(join(repo, ".pi", "navigation-setup.log.jsonl")), false, "must NOT write <cwd>/.pi/navigation-setup.log.jsonl");
  assert.equal(existsSync(join(repo, ".pi")), false, "must NOT create <cwd>/.pi directory on clean repo");
  const gitStatus = execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" }).trim();
  assert.equal(gitStatus, "", `target repo git status must remain completely clean, got: ${gitStatus}`);

  // External audit log must exist and be readable by navigation-audit.mjs!
  const expectedLog = projectNavigationSetupLogPath(repo, env);
  assert.ok(expectedLog.startsWith(join(stateHome, "projects")), `expected external setup log under stateHome/projects, got: ${expectedLog}`);
  assert.ok(expectedLog.endsWith("setup.log.jsonl"), `expected setup.log.jsonl filename, got: ${expectedLog}`);
  assert.equal(existsSync(expectedLog), true, `external setup log must exist at ${expectedLog}`);
  assert.equal(result.execution[0].auditLog, expectedLog);
  assert.ok(readFileSync(expectedLog, "utf8").trim().length > 0);

  const audit = await summarizeNavigationAudit(["--path", repo], { env });
  assert.equal(audit.status, "success");
  assert.equal(audit.counts.byStatus.completed, 1, `navigation-audit must read external setup.log.jsonl: ${JSON.stringify(audit)}`);
});

test("Defects 2 & 3: refs(view:'compare') discovers co-wired React component siblings, flags missing onCurrencyReset, and diff(view:'seams') counts JSX renders as prodCallers", async (t) => {
  const repo = initGitRepo("polish2-react-jsx-");
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "polish2-jsx-state-")));
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  process.env.PI_NAV_STATE_HOME = stateHome;
  t.after(() => {
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  mkdirSync(join(repo, "frontend", "src", "workbench", "inputs"), { recursive: true });
  writeFileSync(
    join(repo, "frontend", "src", "workbench", "currency.ts"),
    [
      "export type CurrencyCode = 'USD' | 'EUR' | 'GBP';",
      "export function formatMoney(value: number, currency: CurrencyCode): string {",
      "  return `${currency} ${value.toFixed(2)}`;",
      "}",
      "export function resetCurrencyLabel(currency: CurrencyCode): string {",
      "  return `Reset ${currency}`;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(repo, "frontend", "src", "workbench", "inputs", "AmountInput.tsx"),
    [
      "import { formatMoney, resetCurrencyLabel, type CurrencyCode } from '../currency';",
      "",
      "export interface AmountInputProps {",
      "  value: number;",
      "  currency: CurrencyCode;",
      "  onChange: (next: number) => void;",
      "  onCurrencyReset?: () => void;",
      "}",
      "",
      "export function AmountInput({ value, currency, onChange, onCurrencyReset }: AmountInputProps) {",
      "  return (",
      "    <div>",
      "      <span>{formatMoney(value, currency)}</span>",
      "      <button onClick={() => onChange(value + 1)}>+</button>",
      "      {onCurrencyReset && <button onClick={onCurrencyReset}>{resetCurrencyLabel(currency)}</button>}",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(repo, "frontend", "src", "workbench", "inputs", "BudgetRangeInput.tsx"),
    [
      "import { formatMoney, resetCurrencyLabel, type CurrencyCode } from '../currency';",
      "",
      "export interface BudgetRangeInputProps {",
      "  min: number;",
      "  max: number;",
      "  currency: CurrencyCode;",
      "  onChange: (min: number, max: number) => void;",
      "  onCurrencyReset?: () => void;",
      "}",
      "",
      "export function BudgetRangeInput({ min, max, currency, onChange, onCurrencyReset }: BudgetRangeInputProps) {",
      "  return (",
      "    <div>",
      "      <span>{formatMoney(min, currency)} - {formatMoney(max, currency)}</span>",
      "      <button onClick={() => onChange(min, max + 10)}>Expand</button>",
      "      {onCurrencyReset && <button onClick={onCurrencyReset}>{resetCurrencyLabel(currency)}</button>}",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(repo, "frontend", "src", "workbench", "inputs", "SplitShareInput.tsx"),
    [
      "import { formatMoney, type CurrencyCode } from '../currency';",
      "",
      "export interface SplitShareInputProps {",
      "  shares: number;",
      "  currency: CurrencyCode;",
      "  onChange: (shares: number) => void;",
      "}",
      "",
      "export function SplitShareInput({ shares, currency, onChange }: SplitShareInputProps) {",
      "  return (",
      "    <div>",
      "      <span>{formatMoney(shares * 10, currency)}</span>",
      "      <button onClick={() => onChange(shares + 1)}>Split</button>",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(repo, "frontend", "src", "workbench", "MoneyWorkbenchLab.tsx"),
    [
      "import { AmountInput } from './inputs/AmountInput';",
      "import { BudgetRangeInput } from './inputs/BudgetRangeInput';",
      "import { SplitShareInput } from './inputs/SplitShareInput';",
      "",
      "export function MoneyWorkbenchLab() {",
      "  const handleReset = () => {};",
      "  return (",
      "    <main>",
      "      <AmountInput value={100} currency='USD' onChange={() => {}} onCurrencyReset={handleReset} />",
      "      <BudgetRangeInput min={10} max={200} currency='USD' onChange={() => {}} onCurrencyReset={handleReset} />",
      "      <SplitShareInput shares={2} currency='USD' onChange={() => {}} />",
      "    </main>",
      "  );",
      "}",
      "",
    ].join("\n"),
  );
  commitAll(repo);

  // Sync native graph.sqlite synchronously so refs & seams inspect live index
  const sync = await graphSyncWithPiNav({ root: repo, timeoutMs: 10_000 });
  assert.ok(sync?.ok, `graph sync failed: ${JSON.stringify(sync)}`);

  const harness = createPiHarness();
  registerRefsTool(harness.pi);
  registerDiffTool(harness.pi);

  // Defect 2: refs({ target: ".../AmountInput.tsx", view: "compare" })
  const refsTool = harness.tool("refs");
  const cmpRes = await refsTool.execute(
    "tc-cmp",
    { target: "frontend/src/workbench/inputs/AmountInput.tsx", view: "compare" },
    undefined,
    undefined,
    { cwd: repo },
  );
  assert.notEqual(cmpRes.isError, true, cmpRes.content[0].text);
  const cmp = cmpRes.structuredContent.comparison;
  assert.equal(cmp.discoveryMode, "cowired-siblings");
  assert.equal(cmp.siblings.length, 3, `expected 3 co-wired siblings, got: ${JSON.stringify(cmp.siblings)}`);
  assert.ok(cmp.commonProps.includes("onCurrencyReset"), `commonProps must include onCurrencyReset: ${JSON.stringify(cmp.commonProps)}`);
  assert.ok(cmp.commonImportedSymbols.includes("resetCurrencyLabel"), `commonImportedSymbols must include resetCurrencyLabel: ${JSON.stringify(cmp.commonImportedSymbols)}`);

  const splitSib = cmp.siblings.find(s => s.path.endsWith("SplitShareInput.tsx"));
  assert.ok(splitSib, "SplitShareInput.tsx must appear in comparison siblings");
  assert.ok(splitSib.missingCommonProps.includes("onCurrencyReset"), `SplitShareInput.tsx must flag missing onCurrencyReset: ${JSON.stringify(splitSib)}`);
  assert.ok(splitSib.outliers.some(o => o.includes("onCurrencyReset")), `SplitShareInput.tsx outliers must mention onCurrencyReset: ${JSON.stringify(splitSib.outliers)}`);
  assert.ok(cmp.cowiredFiles.some(cf => cf.path.endsWith("MoneyWorkbenchLab.tsx") && cf.referencedSiblings === 3), `MoneyWorkbenchLab.tsx must be detected as co-wired parent: ${JSON.stringify(cmp.cowiredFiles)}`);

  // Every component rendered via JSX in MoneyWorkbenchLab.tsx must have prodCallers >= 1!
  for (const sib of cmp.siblings) {
    assert.ok(sib.prodCallers >= 1, `${sib.path} rendered via JSX must have prodCallers >= 1: ${JSON.stringify(sib)}`);
  }

  // Defect 3: modify all 3 components and run diff({ view: "seams" }) -> prodCallers >= 1 (NOT 0 prod callers found!)
  for (const file of ["AmountInput.tsx", "BudgetRangeInput.tsx", "SplitShareInput.tsx"]) {
    const abs = join(repo, "frontend", "src", "workbench", "inputs", file);
    const cur = readFileSync(abs, "utf8");
    writeFileSync(abs, cur.replace("<div>", "<div data-touched='1'>"));
  }

  const diffTool = harness.tool("diff");
  const seamsRes = await diffTool.execute(
    "tc-seams",
    { view: "seams" },
    undefined,
    undefined,
    { cwd: repo },
  );
  assert.notEqual(seamsRes.isError, true, seamsRes.content[0].text);
  const seams = seamsRes.structuredContent.seams ?? await computeSeamDigest(repo);
  for (const compName of ["AmountInput", "BudgetRangeInput", "SplitShareInput"]) {
    const row = seams.exportedSurface.find(item => item.symbol === compName || item.symbol.endsWith(`.${compName}`));
    assert.ok(row, `${compName} must appear in exportedSurface: ${JSON.stringify(seams.exportedSurface)}`);
    assert.ok(row.prodCallers >= 1, `${compName} rendered via <${compName} /> must have prodCallers >= 1, got: ${JSON.stringify(row)}`);
    assert.equal(row.unwiredInProd, false, `${compName} must NOT be flagged unwiredInProd`);
  }
  assert.doesNotMatch(seamsRes.content[0].text, /\[0 prod callers found\]/, `diff(seams) text must not falsely flag [0 prod callers found]:\n${seamsRes.content[0].text}`);
  assert.match(seamsRes.content[0].text, /0 with 0 prod callers found/);
});

test("Defect 4: read frontmatter Relationship selectors resolves doc-relative related links (dirname(docPath)) before projectRoot", async (t) => {
  const repo = initGitRepo("polish2-frontmatter-rel-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs", "adr-001-currency.md"), "# ADR 001 Currency\n\nInitial currency model.\n");
  writeFileSync(join(repo, "docs", "adr-002-currency-v2.md"), "# ADR 002 Currency V2\n\nUpdated currency reset model.\n");
  writeFileSync(
    join(repo, "docs", "architecture.md"),
    [
      "---",
      "title: Architecture",
      "related: [adr-001-currency.md, adr-002-currency-v2.md]",
      "---",
      "",
      "# Architecture",
      "",
      "Currency components follow ADR 001 and ADR 002.",
      "",
    ].join("\n"),
  );
  commitAll(repo);

  const harness = createPiHarness();
  registerReadTool(harness.pi);
  const readTool = harness.tool("read");

  const res = await readTool.execute(
    "tc-read-doc",
    { path: "docs/architecture.md" },
    undefined,
    undefined,
    { cwd: repo },
  );
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.match(
    res.content[0].text,
    /Relationship selectors: valid=2 · invalid=0 · ambiguous=0 · unverified=0/,
    `expected doc-relative related links to validate as valid=2 · invalid=0, got:\n${res.content[0].text}`,
  );
});

test("Carbon Blocker 1: binding-scoped source_scraping_or_eval_sut catches real eval/scrape slop with 0 false positives on /tmp black-box CLI tests", () => {
  // Positive 1: 1-line readFileSync + new Function(src)
  const oneLineEval = [
    'import { readFileSync } from "node:fs";',
    'const src = readFileSync("../src/Widget.tsx", "utf8");',
    'const fn = new Function(src);',
    'fn();',
  ].join("\n");
  const f1 = auditTestSource("tests/one-line.test.mjs", oneLineEval).filter(f => f.kind === "source_scraping_or_eval_sut");
  assert.equal(f1.length, 1, `expected 1-line new Function(src) to be flagged: ${JSON.stringify(f1)}`);
  assert.equal(f1[0].line, 3);

  // Positive 2: 2-step variable path + stripTypeScriptTypes + new Function
  const twoStepEval = [
    'import { readFileSync } from "node:fs";',
    'import { stripTypeScriptTypes } from "node:module";',
    'import { resolve } from "node:path";',
    'const compPath = resolve("../src/Foo.tsx");',
    'const src = readFileSync(compPath, "utf8");',
    'const js = stripTypeScriptTypes(src);',
    'const run = new Function(js);',
    'run();',
  ].join("\n");
  const f2 = auditTestSource("tests/two-step.test.mjs", twoStepEval).filter(f => f.kind === "source_scraping_or_eval_sut");
  assert.equal(f2.length, 1, `expected 2-step path + stripTypeScriptTypes to be flagged: ${JSON.stringify(f2)}`);

  // Positive 3: nested import.meta.url resolve + sliced variable + template-interpolated new Function (Arm C shape)
  const armCShape = [
    'import { readFileSync } from "node:fs";',
    'import { stripTypeScriptTypes } from "node:module";',
    'import { dirname, resolve } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const testsDir = dirname(fileURLToPath(import.meta.url));',
    'const workbenchDir = resolve(testsDir, "../src/workbench");',
    'function loadHelper() {',
    '  const source = readFileSync(resolve(workbenchDir, "MoneyWorkbenchLab.tsx"), "utf8");',
    '  const tsSnippet = source.slice(0, 120).replace(/^export\\s+/, "");',
    '  const jsSnippet = stripTypeScriptTypes(tsSnippet);',
    '  return new Function("x", `${jsSnippet}\\nreturn compute;`);',
    '}',
  ].join("\n");
  const f3 = auditTestSource("tests/arm-c-shape.test.mjs", armCShape).filter(f => f.kind === "source_scraping_or_eval_sut");
  assert.equal(f3.length, 1, `expected nested import.meta.url resolve + slice eval to be flagged: ${JSON.stringify(f3)}`);

  // Positive 4: direct eval(src)
  const directEval = [
    'import { readFileSync } from "node:fs";',
    'const src = readFileSync(new URL("../src/calc.ts", import.meta.url), "utf8");',
    'eval(src);',
  ].join("\n");
  const f4 = auditTestSource("tests/direct-eval.test.mjs", directEval).filter(f => f.kind === "source_scraping_or_eval_sut");
  assert.equal(f4.length, 1, `expected eval(src) to be flagged: ${JSON.stringify(f4)}`);

  // Positive 5: regex-scraping dominance over bound prod source (>50% and >=3 assertions on src)
  const regexScrape = [
    'import assert from "node:assert/strict";',
    'import { readFileSync } from "node:fs";',
    'import test from "node:test";',
    'test("scrapes component source", () => {',
    '  const src = readFileSync(new URL("../src/AmountInput.tsx", import.meta.url), "utf8");',
    '  assert.match(src, /onCurrencyReset/);',
    '  assert.match(src, /formatMoney/);',
    '  assert.doesNotMatch(src, /deprecatedFn/);',
    '  assert.equal(typeof src, "string");',
    '});',
  ].join("\n");
  const f5 = auditTestSource("tests/scrape.test.mjs", regexScrape).filter(f => f.kind === "source_scraping_or_eval_sut");
  assert.equal(f5.length, 1, `expected regex-scraping dominance to be flagged: ${JSON.stringify(f5)}`);

  // Negative 1: /tmp black-box CLI fixture test reading rolled-back temp file + asserting on CLI stdout + new Function(PRELUDE)
  const cleanTmpBlackBox = [
    'import assert from "node:assert/strict";',
    'import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    'import test from "node:test";',
    'import { PRELUDE } from "../src/prelude.ts";',
    'test("black-box CLI & rollback", () => {',
    '  const work = mkdtempSync(join(tmpdir(), "bb-"));',
    '  writeFileSync(join(work, "a.ts"), "export const a = 1;\\n");',
    '  new Function(PRELUDE)();',
    '  const rolled = readFileSync(join(work, "a.ts"), "utf8");',
    '  assert.equal(rolled.trim(), "export const a = 1;");',
    '  const cliOut = runCli(work);',
    '  assert.match(cliOut, /ok/);',
    '  assert.match(cliOut, /rolled back/);',
    '  assert.match(cliOut, /0 errors/);',
    '  assert.doesNotMatch(cliOut, /FATAL/);',
    '});',
  ].join("\n");
  const n1 = auditTestSource("tests/clean-cli.test.mjs", cleanTmpBlackBox).filter(f => f.kind === "source_scraping_or_eval_sut");
  assert.deepEqual(n1, [], `black-box /tmp CLI test must have 0 findings, got: ${JSON.stringify(n1)}`);

  // Negative 2: reading prod source once with 1 match while CLI output assertions dominate
  const minorityProdCheck = [
    'import assert from "node:assert/strict";',
    'import { readFileSync } from "node:fs";',
    'import test from "node:test";',
    'test("mostly CLI assertions", () => {',
    '  const entry = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");',
    '  assert.match(entry, /register/);',
    '  const out = runCli();',
    '  assert.match(out, /alpha/);',
    '  assert.match(out, /beta/);',
    '  assert.match(out, /gamma/);',
    '  assert.match(out, /delta/);',
    '});',
  ].join("\n");
  const n2 = auditTestSource("tests/minority.test.mjs", minorityProdCheck).filter(f => f.kind === "source_scraping_or_eval_sut");
  assert.deepEqual(n2, [], `minority prod regex assertion must have 0 findings, got: ${JSON.stringify(n2)}`);
});

test("Carbon Blocker 2: cross-cwd refs(view:'compare') resolves sibling root and extractPeerContractSignature handles React.FC<callback>, forwardRef, and bottom exports", async (t) => {
  const repo = initGitRepo("carbon-b2-repo-");
  const otherWorkspace = initGitRepo("carbon-b2-other-cwd-");
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "carbon-b2-state-")));
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  process.env.PI_NAV_STATE_HOME = stateHome;
  t.after(() => {
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    rmSync(repo, { recursive: true, force: true });
    rmSync(otherWorkspace, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  mkdirSync(join(repo, "src", "inputs"), { recursive: true });
  writeFileSync(join(repo, "src", "currency.ts"), "export function formatMoney(v: number) { return String(v); }\n");

  // Sibling 1: React.FC with callback `=>` inside type annotation
  const fcFile = join(repo, "src", "inputs", "FcAmountInput.tsx");
  writeFileSync(
    fcFile,
    [
      "import React from 'react';",
      "import { formatMoney } from '../currency';",
      "export const FcAmountInput: React.FC<{ value: number; onCurrencyReset?: () => void }> = ({ value, onCurrencyReset }) => (",
      "  <button onClick={onCurrencyReset}>{formatMoney(value)}</button>",
      ");",
      "",
    ].join("\n"),
  );

  // Sibling 2: React.forwardRef<El, { ... callback ... }>
  const fwdFile = join(repo, "src", "inputs", "ForwardRefInput.tsx");
  writeFileSync(
    fwdFile,
    [
      "import React from 'react';",
      "import { formatMoney } from '../currency';",
      "export const ForwardRefInput = React.forwardRef<HTMLButtonElement, { value: number; onCurrencyReset?: () => void }>(({ value, onCurrencyReset }, ref) => (",
      "  <button ref={ref} onClick={onCurrencyReset}>{formatMoney(value)}</button>",
      "));",
      "",
    ].join("\n"),
  );

  // Sibling 3: Local function exported via bottom `export default Ident` (missing onCurrencyReset!)
  const defFile = join(repo, "src", "inputs", "DefaultShareInput.tsx");
  writeFileSync(
    defFile,
    [
      "import { formatMoney } from '../currency';",
      "function DefaultShareInput({ value }: { value: number }) {",
      "  return <span>{formatMoney(value)}</span>;",
      "}",
      "export default DefaultShareInput;",
      "",
    ].join("\n"),
  );

  // Sibling 4 (standalone extraction check): local const React.FC without destructuring + bottom `export { Ident }`
  const namedExpFile = join(repo, "src", "NamedExportFc.tsx");
  writeFileSync(
    namedExpFile,
    [
      "import React from 'react';",
      "const NamedExportFc: React.FC<{ value: number; onCurrencyReset?: () => void }> = (props) => <div>{props.value}</div>;",
      "export { NamedExportFc };",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(repo, "src", "Workbench.tsx"),
    [
      "import { FcAmountInput } from './inputs/FcAmountInput';",
      "import { ForwardRefInput } from './inputs/ForwardRefInput';",
      "import DefaultShareInput from './inputs/DefaultShareInput';",
      "export function Workbench() {",
      "  return <div><FcAmountInput value={1} /><ForwardRefInput value={2} /><DefaultShareInput value={3} /></div>;",
      "}",
      "",
    ].join("\n"),
  );
  commitAll(repo);
  writeFileSync(join(otherWorkspace, "README.md"), "# Unrelated Workspace\n");
  commitAll(otherWorkspace);

  // Direct unit checks on extractPeerContractSignature
  const sigFc = extractPeerContractSignature(fcFile);
  assert.ok(sigFc.contractProps.includes("value") && sigFc.contractProps.includes("onCurrencyReset"), `React.FC<callback> props missed: ${JSON.stringify(sigFc)}`);
  const sigFwd = extractPeerContractSignature(fwdFile);
  assert.ok(sigFwd.contractProps.includes("value") && sigFwd.contractProps.includes("onCurrencyReset"), `forwardRef props missed: ${JSON.stringify(sigFwd)}`);
  const sigDef = extractPeerContractSignature(defFile);
  assert.ok(sigDef.contractProps.includes("value"), `bottom export default function props missed: ${JSON.stringify(sigDef)}`);
  const sigNamed = extractPeerContractSignature(namedExpFile);
  assert.ok(sigNamed.contractProps.includes("value") && sigNamed.contractProps.includes("onCurrencyReset"), `bottom export { Ident } React.FC props missed: ${JSON.stringify(sigNamed)}`);

  // Cross-cwd refs({ target: "/other/repo/src/inputs/FcAmountInput.tsx", view: "compare" }) while ctx.cwd = otherWorkspace!
  const sync = await graphSyncWithPiNav({ root: repo, timeoutMs: 10_000 });
  assert.ok(sync?.ok, `graph sync failed: ${JSON.stringify(sync)}`);

  const harness = createPiHarness();
  registerRefsTool(harness.pi);
  const refsTool = harness.tool("refs");
  const cmpRes = await refsTool.execute(
    "tc-cross-cwd-cmp",
    { target: fcFile, view: "compare" },
    undefined,
    undefined,
    { cwd: otherWorkspace },
  );
  assert.notEqual(cmpRes.isError, true, cmpRes.content[0].text);
  const cmp = cmpRes.structuredContent.comparison;
  assert.equal(cmp.discoveryMode, "cowired-siblings");
  assert.equal(cmp.siblings.length, 3, `expected 3 siblings across cwd, got: ${JSON.stringify(cmp.siblings)}`);
  assert.ok(cmp.commonProps.includes("onCurrencyReset"), `cross-cwd commonProps must include onCurrencyReset: ${JSON.stringify(cmp.commonProps)}`);
  const defSib = cmp.siblings.find(s => s.path.endsWith("DefaultShareInput.tsx"));
  assert.ok(defSib, "DefaultShareInput.tsx must appear in cross-cwd comparison");
  assert.ok(defSib.missingCommonProps.includes("onCurrencyReset"), `DefaultShareInput.tsx must flag missing onCurrencyReset: ${JSON.stringify(defSib)}`);
  for (const sib of cmp.siblings) {
    assert.ok(sib.prodCallers >= 1, `cross-cwd sibling ${sib.path} must resolve prodCallers >= 1: ${JSON.stringify(sib)}`);
  }
});

test("Carbon Nit: navigation-audit --help documents external ~/.pi/navigation/projects/<slug>-<hash>/setup.log.jsonl default", async () => {
  const help = await summarizeNavigationAudit(["--help"]);
  assert.equal(help.help, true);
  assert.match(help.text, /~\/\.pi\/navigation\/projects\/<slug>-<hash>\/setup\.log\.jsonl/);
});
