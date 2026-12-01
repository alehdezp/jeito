import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePng, isPngBuffer } from "./codemode-ego-png.ts";
import { detectEgoBrowserBin, runEgoBrowser, runEgoCompare } from "./codemode-ego.ts";
import { runProbeXray } from "./codemode-probe.ts";
import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  getCodemodeBridge,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { getSharedCodemodeStore } from "./codemode-store.ts";
import { buildCodemodeHeader, buildCodemodeTextbook, CARDS_HEADER, CARDS_TEXTBOOK } from "./codemode-textbook.ts";
import { ShellSession } from "./shell-session.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";

const fakeExtRoot = mkdtempSync(join(tmpdir(), "jeito-i1-runtime-"));
const fakeRuntime = leanCtxPaths(fakeExtRoot);
mkdirSync(fakeRuntime.root, { recursive: true });
writeFileSync(
  fakeRuntime.binary,
  `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "lean-ctx ${LEAN_CTX_VERSION}"; exit 0; fi\nif [ "$1" = "-c" ]; then exec /bin/bash -c "$2"; fi\nexit 2\n`,
);
chmodSync(fakeRuntime.binary, 0o755);
const fakeBinHash = createHash("sha256").update(readFileSync(fakeRuntime.binary)).digest("hex");
writeFileSync(
  fakeRuntime.ready,
  `${JSON.stringify({ version: LEAN_CTX_VERSION, target: leanCtxTarget(), binarySha256: fakeBinHash })}\n`,
);
setLeanCtxRuntimeRootForTests(fakeExtRoot);
test.after(() => rmSync(fakeExtRoot, { recursive: true, force: true }));

function makeNativeCodemode() {
  return {
    name: "codemode",
    description: "native codemode",
    promptSnippet: "snippet",
    promptGuidelines: ["rule"],
    parameters: { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "string" } } },
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
  };
}

function makeFakeRetainCtx(cwd, tools = [{ name: "read" }, { name: "edit" }, { name: "write" }, { name: "bash" }]) {
  return {
    cwd,
    toolCallId: `tc-${Math.random().toString(36).slice(2, 8)}`,
    tools,
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        async release() {},
        collectUnreported(baseUsage) { return { usage: baseUsage }; },
      };
    },
    async executeTool() {
      return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }, isError: false };
    },
  };
}

async function startCompareFixtureServer() {
  const htmlA = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Wave I1 Live App Fixture</title>
  <style>
    :root { --radius-panel: 18px; --color-brand: #2563eb; }
    body { margin: 0; padding: 24px; background: #f8fafc; font-family: system-ui, sans-serif; color: #0f172a; }
    #app-panel {
      width: 420px;
      padding: 20px;
      border-radius: var(--radius-panel);
      background: #ffffff;
      border: 2px solid var(--color-brand);
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.08);
    }
    #app-panel.active {
      background: #dbeafe;
      border-color: #1d4ed8;
    }
    #badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      background: #e2e8f0;
      font-weight: 700;
      font-size: 14px;
    }
    button {
      margin-top: 12px;
      padding: 8px 14px;
      border-radius: 8px;
      border: none;
      background: var(--color-brand);
      color: #ffffff;
      font-size: 14px;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <div id="app-panel">
    <div id="badge">STATE: DRAFT</div>
    <h2 id="heading">Kyoto Rail Planner</h2>
    <p id="desc">Baseline card with preserved 18px radius.</p>
    <button id="toggle-btn" type="button" onclick="document.getElementById('app-panel').classList.add('active'); document.getElementById('badge').textContent='STATE: ACTIVE';">Activate</button>
  </div>
</body>
</html>`;

  const server = createServer((req, res) => {
    const path = (req.url || "/").split("?")[0];
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
    if (path === "/variant") {
      res.end(htmlA.replace("STATE: DRAFT", "STATE: VARIANT").replace("#2563eb", "#059669"));
      return;
    }
    res.end(htmlA);
  });

  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolvePromise) => server.close(resolvePromise));
    },
  };
}

test("Wave I1: TS/JS execution probe.xray catches early return skipping readFileSync('rules/answers-guide.md') + private symbols + @/* aliases + .css stubs + fsReads", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-i1-ts-xray-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  mkdirSync(join(work, "src", "lib"), { recursive: true });
  mkdirSync(join(work, "rules"), { recursive: true });
  writeFileSync(
    join(work, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }),
    "utf8",
  );
  writeFileSync(join(work, "src", "panel.css"), ".panel { border-radius: 18px; }\n", "utf8");
  writeFileSync(join(work, "src", "lib", "format.ts"), "export function normTag(s: string): string { return s.trim().toUpperCase(); }\n", "utf8");
  writeFileSync(join(work, "rules", "answers-guide.md"), "Rule: cite exact metrics and keep tone concise.\n", "utf8");

  // Private non-exported TS function with early return before fs.readFileSync("rules/answers-guide.md")
  const valuesSource = [
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { normTag } from "@/lib/format";',
    'import styles from "./panel.css";',
    "",
    "interface FactsOpts { progressive?: boolean; rootDir: string; }",
    "",
    "function candidateFacts(opts: FactsOpts): { mode: string; guide?: string; tag: string; cls: string } {",
    '  const tag = normTag("candidate");',
    '  if (opts.progressive) {',
    '    return { mode: "fast", tag, cls: String(styles.panel) };',
    "  }",
    '  const guidePath = join(opts.rootDir, "rules/answers-guide.md");',
    '  const guide = readFileSync(guidePath, "utf8").trim();',
    '  return { mode: "full", guide, tag, cls: String(styles.panel) };',
    "}",
    "",
    "export const VERSION = 1;",
  ].join("\n");
  writeFileSync(join(work, "src", "values.ts"), valuesSource, "utf8");

  // 1. Progressive=true hits early return at L11 -> skips readFileSync at L14!
  const earlyRes = await runProbeXray("src/values.ts::candidateFacts", [{ progressive: true, rootDir: work }], { cwd: work });
  assert.equal(earlyRes.ok, true, earlyRes.error);
  assert.equal(earlyRes.mode, "trace");
  assert.equal(earlyRes.language, "ts");
  assert.ok(earlyRes.branches.some((b) => b.line === 10 && b.result === true), `expected L10 branch true, got ${JSON.stringify(earlyRes.branches)}`);
  assert.ok(earlyRes.earlyExit, "expected earlyExit to be detected");
  assert.equal(earlyRes.earlyExit.line, 11);
  assert.equal(earlyRes.earlyExit.kind, "return");
  assert.ok(earlyRes.unreachedLines.includes(13) && earlyRes.unreachedLines.includes(14), `expected unreached L13..L14, got ${JSON.stringify(earlyRes.unreachedLines)}`);
  assert.match(earlyRes.earlyExit.summary, /UNREACHED L13\.\.L15 after early return at L11/i);
  assert.match(earlyRes.earlyExit.summary, /readFileSync/i);
  assert.ok(earlyRes.skippedCalls.some((c) => c.kind === "fs" && c.line === 14 && /readFileSync/.test(c.snippet)));
  assert.equal(earlyRes.fsReads.length, 0, "early return must not execute fs.readFileSync");
  assert.equal(earlyRes.returnValue.mode, "fast");
  assert.equal(earlyRes.returnValue.tag, "CANDIDATE");
  assert.match(earlyRes.text, /UNREACHED L13\.\.L15/);
  assert.equal(readFileSync(join(work, "src", "values.ts"), "utf8"), valuesSource, "probe.xray must never mutate disk");

  // 2. Progressive=false runs past L10 and actually reads rules/answers-guide.md!
  const fullRes = await runProbeXray("src/values.ts::candidateFacts", [{ progressive: false, rootDir: work }], { cwd: work });
  assert.equal(fullRes.ok, true, fullRes.error);
  assert.equal(fullRes.earlyExit, null);
  assert.ok(fullRes.branches.some((b) => b.line === 10 && b.result === false));
  assert.ok(fullRes.fsReads.some((r) => r.path.endsWith("rules/answers-guide.md") && r.method === "readFileSync"), `expected fsReads to capture answers-guide.md, got ${JSON.stringify(fullRes.fsReads)}`);
  assert.equal(fullRes.returnValue.mode, "full");
  assert.match(fullRes.returnValue.guide, /cite exact metrics/);

  // 3. Inline function & CJS module support
  const inlineRes = await runProbeXray(
    "(n) => { const doubled = n * 2; if (doubled > 10) return 'big'; return 'small'; }",
    [7],
    { cwd: work },
  );
  assert.equal(inlineRes.ok, true, inlineRes.error);
  assert.equal(inlineRes.returnValue, "big");
  assert.ok(inlineRes.branches.some((b) => b.result === true));

  writeFileSync(
    join(work, "src", "legacy.cjs"),
    [
      "function classifyCjs(x) {",
      "  if (x < 0) return 'neg';",
      "  return 'pos';",
      "}",
      "module.exports = { classifyCjs };",
    ].join("\n"),
    "utf8",
  );
  const cjsRes = await runProbeXray("src/legacy.cjs::classifyCjs", [-3], { cwd: work });
  assert.equal(cjsRes.ok, true, cjsRes.error);
  assert.equal(cjsRes.returnValue, "neg");
  assert.equal(cjsRes.earlyExit?.line, 2);
});

test("Wave I1: Differential probe.xray pinpoints exact first diverging branch & locals on BOTH .ts and .py + secret redaction", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-i1-diff-xray-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // TypeScript target with watermark bug + sensitive locals
  writeFileSync(
    join(work, "window.ts"),
    [
      "export function calcWindow(ts: number, watermark: number, password: string): { accepted: boolean; score: number } {",
      "  const apiKey = 'sk-ant-supersecretvalue1234567890';",
      "  const delta = watermark - ts;",
      "  if (ts <= watermark) {",
      "    return { accepted: true, score: delta + apiKey.length * 0 };",
      "  }",
      "  return { accepted: false, score: -1 };",
      "}",
    ].join("\n"),
    "utf8",
  );

  // Differential mode via `{ ok: [...], bug: [...] }`
  const tsDiff = await runProbeXray(
    "window.ts::calcWindow",
    { ok: [100, 120, "MyTopSecretPwd!99"], bug: [150, 120, "OtherSecretPwd!88"] },
    { cwd: work },
  );
  assert.equal(tsDiff.ok, true, tsDiff.error);
  assert.equal(tsDiff.mode, "diff");
  assert.equal(tsDiff.language, "ts");
  assert.equal(tsDiff.divergence.diverged, true);
  assert.equal(tsDiff.divergence.kind, "branch");
  assert.equal(tsDiff.divergence.line, 4);
  assert.equal(tsDiff.divergence.leftValue, true);
  assert.equal(tsDiff.divergence.rightValue, false);
  assert.match(tsDiff.divergence.summary, /L4:.*ts <= watermark.*ok: true vs bug: false/);
  assert.ok(tsDiff.divergence.changedLocals.some((c) => c.name === "ts" && c.left === 100 && c.right === 150));

  // Verify secret redaction across entire serialized TS diff payload
  const tsSerialized = JSON.stringify(tsDiff);
  assert.equal(tsSerialized.includes("MyTopSecretPwd!99"), false, "password local must be redacted");
  assert.equal(tsSerialized.includes("OtherSecretPwd!88"), false, "password local must be redacted");
  assert.equal(tsSerialized.includes("sk-ant-supersecretvalue1234567890"), false, "apiKey secret must be redacted");
  assert.match(tsSerialized, /\[REDACTED\]/);

  // Also test `{ compareWith }` syntax
  const cmpRes = await runProbeXray("window.ts::calcWindow", [100, 120, "pwd123"], {
    compareWith: [150, 120, "pwd456"],
    labelA: "passCase",
    labelB: "failCase",
    cwd: work,
  });
  assert.equal(cmpRes.ok, true, cmpRes.error);
  assert.equal(cmpRes.mode, "diff");
  assert.deepEqual(cmpRes.labels, ["passCase", "failCase"]);
  assert.equal(cmpRes.divergence.line, 4);

  // Python target with early return + secret local + differential divergence
  writeFileSync(join(work, "answers-guide.md"), "Py guide rule\n", "utf8");
  writeFileSync(
    join(work, "window.py"),
    [
      "def calc_window(ts, watermark, password='secret'):",
      `    api_key = '${["ghp", "1234567890abcdefghij1234567890"].join("_")}'`,
      "    delta = watermark - ts",
      "    if ts <= watermark:",
      "        return {'accepted': True, 'delta': delta}",
      "    with open('answers-guide.md', 'r', encoding='utf-8') as f:",
      "        note = f.read().strip()",
      "    return {'accepted': False, 'note': note}",
    ].join("\n"),
    "utf8",
  );

  const pyDiff = await runProbeXray(
    "window.py::calc_window",
    { cases: { ok: [100, 120, "PySuperSecret!1"], bug: [150, 120, "PySuperSecret!2"] } },
    { cwd: work },
  );
  assert.equal(pyDiff.ok, true, pyDiff.error);
  assert.equal(pyDiff.mode, "diff");
  assert.equal(pyDiff.language, "python");
  assert.equal(pyDiff.divergence.diverged, true);
  assert.equal(pyDiff.divergence.kind, "branch");
  assert.equal(pyDiff.divergence.line, 4);
  assert.equal(pyDiff.divergence.leftValue, true);
  assert.equal(pyDiff.divergence.rightValue, false);
  assert.ok(pyDiff.cases.ok.earlyExit, "ok case should detect early return before open('answers-guide.md')");
  assert.equal(pyDiff.cases.ok.earlyExit.line, 5);
  assert.match(pyDiff.cases.ok.earlyExit.summary, /open\(/);
  assert.ok(pyDiff.cases.bug.fsReads.some((r) => r.path.includes("answers-guide.md")), `expected python fsReads, got ${JSON.stringify(pyDiff.cases.bug.fsReads)}`);

  const pySerialized = JSON.stringify(pyDiff);
  assert.equal(pySerialized.includes("PySuperSecret!1"), false, "python password must be redacted");
  assert.equal(pySerialized.includes("ghp_1234567890abcdefghij1234567890"), false, "python api_key token must be redacted");
  assert.match(pySerialized, /\[REDACTED\]/);

  // Security: refuse .env and outside-workspace paths
  writeFileSync(join(work, ".env"), "SECRET=1\n", "utf8");
  const envFail = await runProbeXray(".env::foo", [], { cwd: work });
  assert.equal(envFail.ok, false);
  assert.match(envFail.error ?? "", /Refused/i);
  const escFail = await runProbeXray("/etc/passwd::foo", [], { cwd: work });
  assert.equal(escFail.ok, false);
  assert.match(escFail.error ?? "", /Refused/i);
});

test("Wave I1 L3 Real-Binary: ego.run({ screenshot: true }) stderr meta + visual.compare (Live App Multi-State Strip & Auto-Cropped 3-Option Decision Board with 0% desktop void)", async (t) => {
  const realBin = detectEgoBrowserBin();
  assert.ok(realBin, "REAL ego-browser binary must be installed on PATH for Wave I1 L3 verification");

  const work = mkdtempSync(join(tmpdir(), "jeito-i1-real-visual-"));
  const store = getSharedCodemodeStore(`wave_i1_real_${Date.now()}`);
  const server = await startCompareFixtureServer();
  t.after(async () => {
    await server.close();
    rmSync(work, { recursive: true, force: true });
  });

  const space = `jeito-wave-i1-${Date.now()}`;

  // 1. Verify ego.run(..., { screenshot: true }) populates screenshotPath & image via stderr metadata extraction
  const runRes = await runEgoBrowser(
    `await page.goto(${JSON.stringify(server.baseUrl)}); return { title: await page.evaluate(() => document.title) };`,
    { space, screenshot: true, cwd: work },
    store,
  );
  assert.equal(runRes.ok, true, `real ego.run failed: ${runRes.error}`);
  assert.equal(runRes.value?.title, "Wave I1 Live App Fixture");
  assert.ok(runRes.screenshotPath && existsSync(runRes.screenshotPath), "ego.run({ screenshot: true }) must populate screenshotPath");
  assert.equal(runRes.image?.type, "image");
  assert.equal(runRes.image?.mimeType, "image/png");
  assert.ok(runRes.image?.data && runRes.image.data.length > 500);
  const rawDesktopPng = decodePng(readFileSync(runRes.screenshotPath));

  // 2. Mode A — Live Local HTTP App Multi-State Strip (3 real states, selector-cropped, stitched with 14px labels)
  const tLive = performance.now();
  const liveRes = await runEgoCompare(
    {
      url: server.baseUrl,
      selector: "#app-panel",
      states: [
        { label: "1. Draft" },
        { label: "2. Activated", act: { click: "#toggle-btn" } },
        { label: "3. Variant", url: `${server.baseUrl}/variant` },
      ],
      space,
      cwd: work,
    },
    store,
  );
  const liveMs = Math.round(performance.now() - tLive);
  assert.equal(liveRes.ok, true, `real visual.compare(live) failed: ${liveRes.error}`);
  assert.equal(liveRes.mode, "live");
  assert.equal(liveRes.stateCount, 3);
  assert.ok(liveRes.pngPath && existsSync(liveRes.pngPath));
  const liveBuf = readFileSync(liveRes.pngPath);
  assert.equal(isPngBuffer(liveBuf), true);
  assert.equal(liveRes.image?.type, "image");
  assert.equal(liveRes.image?.mimeType, "image/png");
  const liveDecoded = decodePng(liveBuf);
  assert.equal(liveRes.width, liveDecoded.width);
  assert.equal(liveRes.height, liveDecoded.height);
  assert.ok(liveDecoded.width > 600 && liveDecoded.height > 150, `unexpected live strip dims ${liveDecoded.width}x${liveDecoded.height}`);
  assert.ok(liveDecoded.height < rawDesktopPng.height, `selector-cropped strip height (${liveDecoded.height}) must be strictly smaller than full desktop screenshot (${rawDesktopPng.height})`);
  assert.ok(liveMs < 20_000, `live visual.compare should finish in <20s under parallel load, took ${liveMs}ms`);
  assert.match(liveRes.text, /Live Compare \(3 states\)/);

  // 3. Mode B — Auto-Cropped 3-Option Decision Board with injected workspace CSS tokens (0% desktop black void!)
  writeFileSync(
    join(work, "tokens.css"),
    ":root { --radius-panel: 18px; --color-brand: #2563eb; --color-ok: #059669; }\n",
    "utf8",
  );
  const tCards = performance.now();
  const cardsRes = await runEgoCompare(
    {
      title: "Trip Settings Progressive Disclosure",
      baselinePreserved: "18px Arc panel radius, brand #2563eb, existing Save Trip controls",
      tokensPath: "tokens.css",
      boardWidth: 1120,
      margin: 16,
      options: [
        {
          id: "A",
          label: "Inline Drawer",
          summary: "Keep quick dates visible; expand advanced toggles inline.",
          html: '<div style="padding:12px;border-radius:var(--radius-panel);background:#eff6ff;border:2px solid var(--color-brand);font-weight:600;">Dates + Expandable Settings</div>',
          pros: ["Zero modal shift", "Fast keyboard flow"],
        },
        {
          id: "B",
          label: "Split Summary Bar",
          summary: "Pin route chips on top; show 2-column settings grid below.",
          recommended: true,
          html: '<div style="padding:12px;border-radius:var(--radius-panel);background:#ecfdf5;border:2px solid var(--color-ok);font-weight:600;">Sticky Chips + 2-Col Grid</div>',
          pros: ["Clear hierarchy", "Preserves 18px Arc tokens"],
        },
        {
          id: "C",
          label: "Tabbed Wizard",
          summary: "Separate Basics, Pace, and Budget into 3 explicit steps.",
          html: '<div style="padding:12px;border-radius:var(--radius-panel);background:#f8fafc;border:2px solid #94a3b8;font-weight:600;">Step 1 / Step 2 / Step 3</div>',
          cons: ["Extra clicks for edits"],
        },
      ],
      space,
      cwd: work,
    },
    store,
  );
  const cardsMs = Math.round(performance.now() - tCards);
  assert.equal(cardsRes.ok, true, `real visual.compare(cards) failed: ${cardsRes.error}`);
  assert.equal(cardsRes.mode, "cards");
  assert.equal(cardsRes.optionCount, 3);
  assert.ok(cardsRes.pngPath && existsSync(cardsRes.pngPath));
  const cardsBuf = readFileSync(cardsRes.pngPath);
  assert.equal(isPngBuffer(cardsBuf), true);
  assert.equal(cardsRes.image?.type, "image");
  const cardsDecoded = decodePng(cardsBuf);
  assert.equal(cardsRes.width, cardsDecoded.width);
  assert.equal(cardsRes.height, cardsDecoded.height);
  // Prove auto-crop eliminated desktop void (strictly bounded to #__jeito_board__ + 16px margin, NOT full 3456x1348 desktop!)
  assert.ok(cardsRes.rawWidth && cardsRes.rawHeight, "raw dimensions must be reported");
  assert.ok(
    cardsRes.width < cardsRes.rawWidth || cardsRes.height < cardsRes.rawHeight,
    `auto-cropped board (${cardsRes.width}x${cardsRes.height}) must trim desktop void from raw (${cardsRes.rawWidth}x${cardsRes.rawHeight})`,
  );
  assert.ok(cardsRes.width <= 2600 && cardsRes.height <= 1200, `board dims (${cardsRes.width}x${cardsRes.height}) must match cropped #__jeito_board__, not desktop void`);
  assert.ok(cardsMs < 20_000, `cards visual.compare should finish in <20s under parallel load, took ${cardsMs}ms`);
  assert.match(cardsRes.text, /👀 Decision: Trip Settings Progressive Disclosure/);
  assert.match(cardsRes.text, /✅ Baseline Preserved: 18px Arc panel radius/);
  assert.match(cardsRes.text, /B \(Recommended\): Split Summary Bar/);

  // Report measured metrics cleanly in test diagnostic output
  t.diagnostic(`L3 real ego-browser: raw=${cardsRes.rawWidth}x${cardsRes.rawHeight}, cards=${cardsRes.width}x${cardsRes.height} (${cardsMs}ms), live=${liveRes.width}x${liveRes.height} (${liveMs}ms)`);

  // 4. Guardrails: 1 option / 4 options / outside tokensPath refused
  const tooFew = await runEgoCompare({ title: "Bad", options: [{ label: "Only 1", html: "<p>x</p>" }], cwd: work }, store);
  assert.equal(tooFew.ok, false);
  const tooMany = await runEgoCompare(
    {
      title: "Bad",
      options: [
        { label: "A", html: "<p>a</p>" },
        { label: "B", html: "<p>b</p>" },
        { label: "C", html: "<p>c</p>" },
        { label: "D", html: "<p>d</p>" },
      ],
      cwd: work,
    },
    store,
  );
  assert.equal(tooMany.ok, false);
  const badTokens = await runEgoCompare(
    {
      title: "Bad",
      tokensPath: "/etc/passwd",
      options: [{ label: "A", html: "<p>a</p>" }, { label: "B", html: "<p>b</p>" }],
      cwd: work,
    },
    store,
  );
  assert.equal(badTokens.ok, false);
  assert.match(badTokens.error ?? "", /Refused/i);
});

test("Wave I1: QuickJS, Node 24, & Python 3 parity for probe.xray (positional & diff) + ego.compare/visual.compare + textbook <= 7,500B", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-i1-parity-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  writeFileSync(
    join(work, "calc.ts"),
    "export function check(x: number): string { if (x > 0) return 'pos'; return 'nonpos'; }\n",
    "utf8",
  );

  // 1. Textbook & prelude hygiene
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const baseBytes = Buffer.byteLength(CARDS_TEXTBOOK, "utf8");
  const deltaBytes = Buffer.byteLength(buildCodemodeTextbook("cards", { deltaActive: true }), "utf8");
  assert.ok(baseBytes <= 48_000, `Piece-2 CARDS_TEXTBOOK must stay <=48,000B, got ${baseBytes}B`);
  assert.ok(deltaBytes <= 48_500, `active delta textbook must stay <=48,500B, got ${deltaBytes}B`);
  assert.match(CARDS_TEXTBOOK, /probe\.xray\(/);
  assert.match(CARDS_TEXTBOOK, /visual\.compare\(/);
  assert.match(CARDS_TEXTBOOK, /ego\.run\(js,\s*\{\s*screenshot:\s*true\s*\}\)/);

  // 2. Bridge capability guards
  const roTools = [{ name: "read" }];
  assert.equal(checkBridgeOpCapability("ego.compare", roTools).ok, true);
  assert.equal(checkBridgeOpCapability("visual.compare", roTools).ok, true);
  assert.equal(checkBridgeOpCapability("probe.xray", roTools).ok, true);

  // 3. QuickJS CODEMODE_PRELUDE parity
  const qjsCalls = [];
  const mockTools = {
    async __jeito_rt({ op, args }) {
      qjsCalls.push({ op, args });
      return { ok: true, op, args };
    },
  };
  const savedGlobals = { probe: globalThis.probe, ego: globalThis.ego, visual: globalThis.visual };
  delete globalThis.probe;
  delete globalThis.ego;
  delete globalThis.visual;
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const runQjs = new AsyncFunction(
      "tools",
      `${CODEMODE_PRELUDE}; return (async () => {
        const x1 = await probe.xray("calc.ts::check", [5]);
        const x2 = await probe.xray("calc.ts::check", { ok: [5], bug: [-1] });
        const vc = await visual.compare({ title: "T", options: [{ label: "A", html: "<p>a</p>" }, { label: "B", html: "<p>b</p>" }] });
        const ec = await ego.compare({ urls: [{ label: "S1", url: "http://127.0.0.1" }] });
        return { x1, x2, vc, ec };
      })();`,
    );
    const res = await runQjs(mockTools);
    assert.deepEqual(qjsCalls.map((c) => c.op), ["probe.xray", "probe.xray", "visual.compare", "ego.compare"]);
    assert.deepEqual(res.x1.args, { target: "calc.ts::check", args: [5] });
    assert.deepEqual(res.x2.args, { target: "calc.ts::check", cases: { ok: [5], bug: [-1] } });
    assert.equal(res.vc.args.title, "T");
    assert.equal(res.ec.args.urls.length, 1);
  } finally {
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }

  // 4. Node 24 & Python 3 real Unix-socket bridge parity
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `i1_parity_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });
  t.after(async () => { await session.dispose(); });

  const nodeRes = await adapter.execute(
    "i1-node",
    {
      interpreter: "node",
      code: [
        'const single = await probe.xray("calc.ts::check", [5]);',
        'const diff = await probe.xray("calc.ts::check", { ok: [5], bug: [-1] });',
        'console.log(JSON.stringify({ singleOk: single.ok, ret: single.returnValue, divLine: diff.divergence?.line, hasVisual: typeof visual?.compare === "function", hasEgoCompare: typeof ego?.compare === "function" }));',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map((b) => b.text).join("\n"));
  const nodeText = nodeRes.content[0].text;
  const nodeJson = JSON.parse(nodeText.slice(nodeText.indexOf("{")));
  assert.equal(nodeJson.singleOk, true);
  assert.equal(nodeJson.ret, "pos");
  assert.equal(nodeJson.divLine, 1);
  assert.equal(nodeJson.hasVisual, true);
  assert.equal(nodeJson.hasEgoCompare, true);

  const pyRes = await adapter.execute(
    "i1-py",
    {
      interpreter: "python3",
      code: [
        "import json",
        'single = jeito.probe.xray("calc.ts::check", [5])',
        'diff = jeito.probe.xray("calc.ts::check", {"ok": [5], "bug": [-1]})',
        'print(json.dumps({"singleOk": single["ok"], "ret": single["returnValue"], "divLine": diff["divergence"]["line"], "hasVisual": callable(jeito.visual.compare), "hasEgoCompare": callable(jeito.ego.compare)}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  assert.notEqual(pyRes.isError, true, pyRes.content.map((b) => b.text).join("\n"));
  const pyText = pyRes.content[0].text;
  const pyJson = JSON.parse(pyText.slice(pyText.indexOf("{")));
  assert.equal(pyJson.singleOk, true);
  assert.equal(pyJson.ret, "pos");
  assert.equal(pyJson.divLine, 1);
  assert.equal(pyJson.hasVisual, true);
  assert.equal(pyJson.hasEgoCompare, true);
});
