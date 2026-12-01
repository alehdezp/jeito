import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import codeweaveExtension from "../index.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { renderGrepResult, resetDisplayDensityForTests, cycleDensity, currentDensity } from "../src/core/tui-render.ts";
import { ShellSession } from "../../shell/shell-session.ts";
import {
  CODEMODE_MAX_OUTPUT_BYTES,
  CODEMODE_MAX_OUTPUT_TOKENS,
  clampCodemodeOptions,
  createCodemodeAdapter,
  injectCodemodePrelude,
} from "../../shell/codemode-adapter.ts";

function makeCodeweavePi() {
  const tools = new Map();
  const handlers = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerEntryRenderer() {},
    on(event, fn) { handlers.set(event, fn); },
    getActiveTools() { return []; },
    setActiveTools() {},
    appendEntry() {},
    tool(name) { return tools.get(name); },
    handler(event) { return handlers.get(event); },
  };
}

async function createFixtureRepo(t, files) {
  const rawRoot = await mkdtemp(join(tmpdir(), "jeito-stage5-"));
  const root = await realpath(rawRoot);
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"), { recursive: true });
  await writeFile(join(root, ".pi-navigation.json"), JSON.stringify({
    scope: { exclude: ["private"] },
  }));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

const MULTILANG_CASES = [
  {
    name: "Rust (.rs)",
    targetFile: "src/billing.rs",
    helperFile: "src/cents.rs",
    callerFile: "src/app.rs",
    symbol: "compute_total",
    callerFn: "run_billing",
    calleeSym: "normalize_cents",
    files: {
      "src/cents.rs": "pub fn normalize_cents(raw: i64) -> i64 {\n    raw.max(0)\n}\n",
      "src/billing.rs": "use crate::cents::normalize_cents;\n\npub fn compute_total(raw: i64) -> i64 {\n    normalize_cents(raw) + 100\n}\n",
      "src/app.rs": "use crate::billing::compute_total;\n\npub fn run_billing(amount: i64) -> i64 {\n    compute_total(amount)\n}\n",
      "tests/billing_test.rs": "use crate::billing::compute_total;\n\nfn test_total() {\n    let got = compute_total(50);\n    assert_eq!(got, 150);\n}\n",
      "private/secret.rs": "use crate::billing::compute_total;\n\npub fn hidden_leak() -> i64 {\n    compute_total(999)\n}\n",
    },
  },
  {
    name: "Python (.py)",
    targetFile: "pkg/billing.py",
    helperFile: "pkg/cents.py",
    callerFile: "pkg/app.py",
    symbol: "compute_total",
    callerFn: "run_billing",
    calleeSym: "normalize_cents",
    files: {
      "pkg/__init__.py": "",
      "pkg/cents.py": "def normalize_cents(raw: int) -> int:\n    return max(0, raw)\n",
      "pkg/billing.py": "from .cents import normalize_cents\n\ndef compute_total(raw: int) -> int:\n    return normalize_cents(raw) + 100\n",
      "pkg/app.py": "from .billing import compute_total\n\ndef run_billing(amount: int) -> int:\n    return compute_total(amount)\n",
      "tests/test_billing.py": "from pkg.billing import compute_total\n\ndef test_compute():\n    assert compute_total(50) == 150\n",
      "private/secret.py": "from pkg.billing import compute_total\n\ndef hidden_leak():\n    return compute_total(999)\n",
    },
  },
  {
    name: "Go (.go)",
    targetFile: "billing/billing.go",
    helperFile: "billing/cents.go",
    callerFile: "billing/app.go",
    symbol: "ComputeTotal",
    callerFn: "RunBilling",
    calleeSym: "NormalizeCents",
    files: {
      "go.mod": "module example.com/stage5\n\ngo 1.22\n",
      "billing/cents.go": "package billing\n\nfunc NormalizeCents(raw int) int {\n\tif raw < 0 {\n\t\treturn 0\n\t}\n\treturn raw\n}\n",
      "billing/billing.go": "package billing\n\nfunc ComputeTotal(raw int) int {\n\treturn NormalizeCents(raw) + 100\n}\n",
      "billing/app.go": "package billing\n\nfunc RunBilling(amount int) int {\n\treturn ComputeTotal(amount)\n}\n",
      "billing/billing_test.go": "package billing\n\nfunc TestComputeTotal() {\n\t_ = ComputeTotal(50)\n}\n",
      "private/secret.go": "package billing\n\nfunc HiddenLeak() int {\n\treturn ComputeTotal(999)\n}\n",
    },
  },
  {
    name: "TypeScript (.ts)",
    targetFile: "src/billing.ts",
    helperFile: "src/cents.ts",
    callerFile: "src/app.ts",
    symbol: "computeTotal",
    callerFn: "runBilling",
    calleeSym: "normalizeCents",
    files: {
      "src/cents.ts": "export function normalizeCents(raw: number): number {\n  return Math.max(0, raw);\n}\n",
      "src/billing.ts": "import { normalizeCents } from './cents';\n\nexport function computeTotal(raw: number): number {\n  return normalizeCents(raw) + 100;\n}\n",
      "src/app.ts": "import { computeTotal } from './billing';\n\nexport function runBilling(amount: number): number {\n  return computeTotal(amount);\n}\n",
      "src/billing.test.ts": "import { computeTotal } from './billing';\n\nexport function testBilling() {\n  return computeTotal(50);\n}\n",
      "private/secret.ts": "import { computeTotal } from '../src/billing';\n\nexport function hiddenLeak() {\n  return computeTotal(999);\n}\n",
    },
  },
];

for (const langCase of MULTILANG_CASES) {
  test(`17-language live graph (${langCase.name}): FILE target deps + automatic matches Connections without scope.exclude leaks`, async t => {
    const root = await createFixtureRepo(t, langCase.files);
    let grepTool;
    registerGrepTool({ registerTool(tool) { grepTool = tool; } });

    // 1. Bare FILE target inspection: live outgoing uses_local + incoming used_by
    const fileRes = await grepTool.execute("file-inspect", { target: langCase.targetFile }, undefined, undefined, { cwd: root });
    const fileText = fileRes.content[0].text;
    const fileFacts = fileRes.details?.native?.data?.fileFacts ?? [];
    assert.ok(
      fileFacts.some(f => f.incoming === false && String(f.destination ?? f.specifier ?? "").includes(langCase.helperFile.split("/").pop())),
      `${langCase.name}: expected outgoing local dep to ${langCase.helperFile} in fileFacts:\n${JSON.stringify(fileFacts, null, 2)}\nText:\n${fileText}`,
    );
    assert.ok(
      fileFacts.some(f => f.incoming === true && String(f.path ?? "").includes(langCase.callerFile.split("/").pop())),
      `${langCase.name}: expected incoming dependent ${langCase.callerFile} in fileFacts:\n${JSON.stringify(fileFacts, null, 2)}\nText:\n${fileText}`,
    );
    assert.doesNotMatch(fileText, /private\/secret|hidden_leak|hiddenLeak|HiddenLeak/, `${langCase.name}: excluded private/ must never leak in FILE target`);

    // 2. Identifier output:'matches': automatic @def + Connections: footer + structuredContent.connections
    const matchRes = await grepTool.execute("id-matches", { pattern: langCase.symbol, output: "matches" }, undefined, undefined, { cwd: root });
    const matchText = matchRes.content[0].text;
    assert.match(matchText, /\nConnections:\n  @def /, `${langCase.name}: expected Connections: @def block:\n${matchText}`);
    assert.match(matchText, new RegExp(`callers:.*${langCase.callerFile.replace(".", "\\.")}.*${langCase.callerFn}`), `${langCase.name}: expected caller with function name:\n${matchText}`);
    assert.match(matchText, /\+1 test/, `${langCase.name}: expected +1 test caller count:\n${matchText}`);
    assert.match(matchText, new RegExp(`callees:.*${langCase.calleeSym}`), `${langCase.name}: expected local callee:\n${matchText}`);
    assert.doesNotMatch(matchText, /private\/secret|hidden_leak|hiddenLeak|HiddenLeak/, `${langCase.name}: excluded private/ must never leak in matches/Connections`);

    const conn = matchRes.structuredContent?.connections;
    assert.ok(conn, `${langCase.name}: structuredContent.connections must be populated`);
    assert.ok(conn.definitions?.some(d => d.includes(langCase.targetFile) && d.includes(langCase.symbol)), `definitions=${JSON.stringify(conn.definitions)}`);
    assert.ok(conn.callers?.some(c => c.includes(langCase.callerFile) && c.includes(langCase.callerFn)), `callers=${JSON.stringify(conn.callers)}`);
    assert.ok(conn.callees?.some(c => c.includes(langCase.calleeSym)), `callees=${JSON.stringify(conn.callees)}`);
    assert.equal(JSON.stringify(matchRes.structuredContent).includes("private/secret"), false, `${langCase.name}: structuredContent must never leak excluded files`);
  });
}

test("codemode 8K firewall clamps max_output_tokens, preserves <8K, caps oversized output, and keeps cm-N line numbers 1:1 with fs/s1 prelude", async t => {
  // 1. Options clamping (zero line-count shift)
  const bigOpts = '// @options: {"max_output_tokens": 90000, "timeout_ms": 15000}\nconst x = 1;\nthrow new Error("boom");';
  const clampedBig = clampCodemodeOptions(bigOpts);
  assert.equal(clampedBig.split("\n").length, bigOpts.split("\n").length);
  assert.match(clampedBig.split("\n")[0], /"max_output_tokens":64000/);
  assert.match(clampedBig.split("\n")[0], /"timeout_ms":15000/);

  const smallOpts = '// @options: {"max_output_tokens": 4000}\nconst x = 1;';
  assert.equal(clampCodemodeOptions(smallOpts), smallOpts, "user values <= 64000 must stay untouched");

  const missingMax = '// @options: {"timeout_ms": 9000}\nconst x = 1;';
  assert.match(clampCodemodeOptions(missingMax).split("\n")[0], /"max_output_tokens":64000/);
  // 2. Zero-newline prelude injection preserves exact line count with/without @options and "use strict"
  for (const sample of [
    'const a = 1;\nconst b = 2;\nthrow new Error("line3");',
    '// @options: {"max_output_tokens": 50000}\nconst a = 1;\nthrow new Error("line3");',
    '"use strict";\nconst a = 1;\nthrow new Error("line3");',
    '#!/usr/bin/env node\nconst a = 1;\nthrow new Error("line3");',
    '#!/usr/bin/env node\n"use strict";\nthrow new Error("line3");',
  ]) {
    const injected = injectCodemodePrelude(sample);
    assert.equal(injected.split("\n").length, sample.split("\n").length, `line count drifted for:\n${sample}`);
    if (sample.startsWith("#!")) assert.equal(injected.split("\n")[0], sample.split("\n")[0], "shebang must stay intact on line 1");
  }

  // 3. Real AsyncFunction execution of injected prelude: fs.* + s1.* + exact line number on throw
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const mockTools = {
    async read({ path }) {
      if (path === "config.json:raw") return { status: "success", rawText: '{"ok":true,"n":7}', raw: true };
      if (path === "missing.txt:1..1:raw") return { status: "error", error: "Read refused: file not found: missing.txt" };
      if (path === "src:1..1:raw") throw new Error("Read refused: src is a directory. Use ls for directory listing.");
      if (path === "config.json:1..1:raw") return { status: "success", rawText: "{", raw: true };
      return { status: "success", rawText: "hello raw", raw: true };
    },
    async ls({ path }) {
      if (path === "missing.txt") throw new Error("should not call ls on missing file");
      return { status: "success", entries: [`${path}/a.ts`, `${path}/b.ts`] };
    },
  };
  const mockModels = {
    calls: 0,
    async getModelOfType(type, provider, model) {
      assert.equal(type, "classifier");
      assert.equal(provider, "openrouter");
      assert.equal(model, "liquid/d1.2");
      return { id: `${provider}/${model}` };
    },
    async classify(_model, ctx) {
      this.calls++;
      const answers = {};
      for (const [key, q] of Object.entries(ctx.questions)) {
        const stateKey = key.startsWith("q_") ? `item_${key.slice(2)}` : "text";
        const text = String(ctx.state[stateKey] ?? ctx.state.text ?? ctx.state.value ?? "");
        if (q.type === "bool") {
          assert.equal(typeof q.criteria?.true, "string");
          assert.equal(typeof q.criteria?.false, "string");
          const probability = text.includes("critical") ? 0.95 : text.includes("warn") ? 0.65 : 0.1;
          answers[key] = { type: "bool", probability };
        } else if (q.type === "choice") {
          answers[key] = { type: "choice", choice: "high", probabilities: { high: 0.9, low: 0.1 } };
        } else {
          answers[key] = { type: "score", score: 2.5 };
        }
      }
      return { stopReason: "stop", answers };
    },
  };

  delete globalThis.fs;
  delete globalThis.s1;
  t.after(() => { delete globalThis.fs; delete globalThis.s1; });

  const helperScript = injectCodemodePrelude([
    'const raw = await fs.read("config.json");',
    'const parsed = await fs.readJson("config.json");',
    'const ex1 = await fs.exists("config.json");',
    'const ex2 = await fs.exists("missing.txt");',
    'const exDir = await fs.exists("src");',
    'const entries = await fs.list("src");',
    'const b = await s1.bool("critical failure", "is urgent?");',
    'const c = await s1.choice("critical", "severity?", { high: "bad", low: "ok" });',
    'const sc = await s1.score("critical", "rank?", ["low", "med", "high"]);',
    'const filtered = await s1.filter(["noise", "warn issue", "critical outage"], "needs alert?");',
    'return { raw, parsed, ex1, ex2, exDir, entries, b, c, sc, filtered };',
  ].join("\n"));
  const helperOut = await new AsyncFunction("tools", "models", helperScript)(mockTools, mockModels);
  assert.equal(helperOut.raw, '{"ok":true,"n":7}');
  assert.deepEqual(helperOut.parsed, { ok: true, n: 7 });
  assert.equal(helperOut.ex1, true);
  assert.equal(helperOut.ex2, false);
  assert.equal(helperOut.exDir, true);
  assert.deepEqual(helperOut.entries, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(helperOut.c, { choice: "high", scores: { high: 0.9, low: 0.1 } });
  assert.deepEqual(helperOut.sc, { score: 2.5 });
  assert.deepEqual(helperOut.filtered, ["critical outage", "warn issue"]);

  // 4. Post-execution firewall truncates >32KB output to <=8,000 tokens (~32KB) and saves un-injected cm-N on error
  const cells = new Map();
  const signal = new AbortController().signal;
  const ctx = {
    toolCallId: "root",
    retainToolCalls: () => ({ signal, collectUnreported: () => ({}), release: async () => {} }),
  };
  const session = {
    executeCodemode: (_p, _s, exec) => exec(signal, () => {}),
    getCodemodeCell: id => cells.get(id),
    saveCodemodeCell: code => { const id = `cm-${cells.size + 1}`; cells.set(id, code); return id; },
  };
  const native = {
    name: "codemode",
    description: "native",
    parameters: { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "string" } } },
    execute: async (_id, params) => {
      if (params.code.includes("HUGE")) return { content: [{ type: "text", text: "A".repeat(90_000) }] };
      return { content: [{ type: "text", text: "ReferenceError: fail at codemode.js:3" }], isError: true };
    },
  };
  const adapter = createCodemodeAdapter(native, session);
  const hugeRes = await adapter.execute("root", { code: "text('HUGE')" }, undefined, undefined, ctx);
  assert.ok(Buffer.byteLength(hugeRes.content[0].text, "utf8") <= CODEMODE_MAX_OUTPUT_BYTES + 256);
  assert.match(hugeRes.content[0].text, new RegExp(`codemode output firewall.*<=${CODEMODE_MAX_OUTPUT_TOKENS} tokens`));

  const userFailCode = '// @options: {"max_output_tokens": 50000}\nconst ok = 1;\nthrow new Error("line3");';
  const failRes = await adapter.execute("root", { code: userFailCode }, undefined, undefined, ctx);
  assert.equal(cells.get("cm-2"), userFailCode, "cm-2 must store original un-injected user code (monotonic cm-N)");
  assert.match(failRes.content.at(-1).text, /> 3: throw new Error\("line3"\);/);
});

test("codemode interpreter:'node' and 'python3' execute cleanly with bounded raw output", async t => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), "jeito-interp-"));
  const session = new ShellSession({ appendEntry() {} }, { root: runtimeRoot, binary: "unused" });
  t.after(async () => { await session.dispose(); await rm(runtimeRoot, { recursive: true, force: true }); });
  const native = {
    name: "codemode",
    description: "native",
    parameters: { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "string" } } },
    execute: async () => { throw new Error("QuickJS native must not run for node/python3"); },
  };
  const adapter = createCodemodeAdapter(native, session);

  const nodeRes = await adapter.execute("n1", {
    interpreter: "node",
    code: 'const data = await Promise.resolve({ ok: true, sum: 2 + 40 });\nconsole.log(JSON.stringify(data));',
  }, undefined, undefined, { cwd: runtimeRoot });
  assert.equal(Boolean(nodeRes.isError), false, nodeRes.content[0].text);
  assert.match(nodeRes.structuredContent.output, /\{"ok":true,"sum":42\}/);

  const pyRes = await adapter.execute("p1", {
    interpreter: "python3",
    code: 'import json\nprint(json.dumps({"lang": "py", "val": 7 * 6}))',
  }, undefined, undefined, { cwd: runtimeRoot });
  assert.equal(Boolean(pyRes.isError), false, pyRes.content[0].text);
  assert.match(pyRes.structuredContent.output, /\{"lang": "py", "val": 42\}/);
});

test("[jeito hint] stays silent on mode:'raw', raw:true, and heredocs while still firing on default head -n 1", async t => {
  const root = await mkdtemp(join(tmpdir(), "jeito-hint-stage5-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pi = makeCodeweavePi();
  codeweaveExtension(pi);
  const hook = pi.handler("tool_result");
  const content = [{ type: "text", text: "bash | output" }];

  for (const input of [
    { command: "head -n 5 payload.ts", mode: "raw" },
    { command: "cat payload.ts", raw: true },
    { command: "ssh devbox bash -s <<'SH'\nhead -n 5 payload.ts\ncat app.ts\nSH" },
    { command: "cat <<'EOF'\nhello world\nEOF" },
  ]) {
    const res = await hook({ toolName: "bash", input, content }, { cwd: root, readOnly: true });
    assert.equal(res, undefined, `must not emit [jeito hint] for ${JSON.stringify(input)}`);
  }

  const nudged = await hook({ toolName: "bash", input: { command: "head -n 1 payload.ts" }, content }, { cwd: root, readOnly: true });
  assert.ok(nudged, "default mode head -n 1 payload.ts must still emit [jeito hint]");
  assert.match(nudged.content.at(-1).text, /\[jeito hint\]/);
});

test("tui-render aligns Stage 2/5 hashed grep headers, Connections:, and Near symbols: across all 4 densities", () => {
  const theme = { fg: (_style, text) => text, bold: text => text };
  const result = {
    content: [{
      type: "text",
      text: [
        "# Search: `computeTotal` — 1 match · Resolved: literal",
        "### [src/billing.ts#AABBCCDD]:3..5 (10L) [function computeTotal · 1 match]",
        "3: export function computeTotal(raw: number): number {",
        "",
        "Coverage: complete · 1 file searched · 1 occurrence",
        "",
        "Connections:",
        "  @def src/billing.ts:3..5 function computeTotal",
        "  callers: src/app.ts:4 (in runBilling), +1 test",
        "  callees: normalizeCents (src/cents.ts)",
      ].join("\n"),
    }],
    details: {
      envelope: { status: "success", artifacts: ["[src/billing.ts#AABBCCDD]"] },
      native: {
        completeness: { complete: true, returned: 1 },
        data: {
          mode: "matches",
          resolved: { syntax: "literal", contextLines: 0 },
          filter: [],
          groups: [{
            path: "src/billing.ts",
            owner: { kind: "function", name: "computeTotal", start: 3, end: 5 },
            matches: [{ line: 3, text: "export function computeTotal(raw: number): number {" }],
          }],
          sourceRows: [{ path: "src/billing.ts", line: 3, text: "export function computeTotal(raw: number): number {" }],
          coverage: { complete: true, occurrences: 1 },
        },
      },
    },
  };

  resetDisplayDensityForTests();
  const seenDensities = [];
  for (let i = 0; i < 4; i++) {
    const density = currentDensity();
    seenDensities.push(density);
    const card = renderGrepResult(result, { expanded: false }, theme, { width: 100 });
    const rendered = card.render(100).join("\n");
    if (density === "ultra") {
      assert.equal(card.render(100).length, 1, "ultra density must be 1 line");
    } else {
      assert.match(rendered, /src\/billing\.ts/, `${density} must render matched file`);
      if (density !== "condensed") {
        assert.match(rendered, /Connections:/, `${density} must render Connections: footer`);
        assert.match(rendered, /@def src\/billing\.ts:3\.\.5/, `${density} must render @def line`);
      }
    }
    cycleDensity();
  }
  assert.deepEqual(seenDensities, ["ultra", "condensed", "normal", "extended"]);
});

test("Stage 5.1: Connections skips high-frequency stop identifiers and filters by explicit glob", async t => {
  const root = await createFixtureRepo(t, {
    "src/cents.ts": "export function normalizeCents(raw: number): number { return Math.max(0, raw); }\n",
    "src/billing.ts": "import { normalizeCents } from './cents';\nexport function computeTotal(raw: number): number { return normalizeCents(raw) + 100; }\nexport function run(): number { return computeTotal(1); }\n",
    "src/app.ts": "import { computeTotal, run } from './billing';\nexport function main() { return computeTotal(2) + run(); }\n",
    "other/consumer.ts": "import { computeTotal } from '../src/billing';\nexport function otherCall() { return computeTotal(3); }\n",
  });
  let grepTool;
  registerGrepTool({ registerTool(tool) { grepTool = tool; } });

  // 1. Stop-identifier ("run") must not attach noisy Connections:
  const stopRes = await grepTool.execute("stop-id", { pattern: "run", output: "matches" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(stopRes.content[0].text, /\nConnections:\n/, "stop identifier should skip automatic Connections");
  assert.equal(stopRes.structuredContent?.connections, undefined);

  // 2. Explicit glob ("src/**") must exclude callers outside src/** from Connections:
  const globRes = await grepTool.execute("glob-conn", { pattern: "computeTotal", glob: "src/**", output: "matches" }, undefined, undefined, { cwd: root });
  const globText = globRes.content[0].text;
  assert.match(globText, /\nConnections:\n  @def src\/billing\.ts/);
  assert.match(globText, /src\/app\.ts/);
  assert.doesNotMatch(globText, /other\/consumer\.ts/, "Connections must respect explicit glob filter");
  assert.equal(JSON.stringify(globRes.structuredContent?.connections ?? {}).includes("other/consumer.ts"), false);
});
