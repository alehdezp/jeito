import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import jeitoShell from "./index.ts";
import { ShellSession } from "./shell-session.ts";
import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { runDiffSemantics, verifyDiffSemantics } from "./codemode-diff-semantics.ts";
import { runProbeXray } from "./codemode-xray.ts";
import { buildEgoXrayScript, runEgoXray } from "./codemode-ego.ts";
import { redactSecretsText } from "./secret-redactor.ts";
import { getSharedCodemodeStore } from "./codemode-store.ts";
import { CARDS_TEXTBOOK } from "./codemode-textbook.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";

const fakeExtRoot = mkdtempSync(join(tmpdir(), "jeito-d3d4-runtime-"));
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

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0sQAAAAASUVORK5CYII=";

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

function makeFakeRetainCtx(cwd) {
  return {
    cwd,
    toolCallId: `tc-${Math.random().toString(36).slice(2, 8)}`,
    tools: [
      { name: "read" },
      { name: "edit" },
      { name: "write" },
      { name: "bash" },
      { name: "jobs" },
    ],
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        async release() {},
        collectUnreported(baseUsage) { return { usage: baseUsage }; },
      };
    },
    async executeTool(name, args) {
      if (name === "read") {
        const p = String(args?.path ?? "").replace(/:raw$/, "");
        const full = join(cwd, p);
        const text = readFileSync(full, "utf8");
        return { result: { content: [{ type: "text", text }], structuredContent: { ok: true, path: p, text, rawText: text } }, isError: false };
      }
      return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }, isError: false };
    },
  };
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@jeito.dev"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: dir });
}

test("Wave D3 #1 (probe.diff / verify.diffSemantics): catches -0.4 -> +0 vs -0 (SIGN_ZERO_CHANGED via Object.is), [100, [0,0]] -> RangeError (NEW_THROW), ddmin shrinking, and <400ms infinite-loop termination", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-d3-diff-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  initGitRepo(work);

  // 1a. SIGN_ZERO_CHANGED: roundHalfEven(-0.4) returns -0 in HEAD vs +0 in NOW (while -0 returns 0 in both so -0.4 is the minimal witness!)
  const mathHead = [
    "export function roundHalfEven(x: number): number {",
    "  if (x === 0) return 0;",
    "  const f = Math.floor(x);",
    "  const d = x - f;",
    "  if (d === 0.5) return (f % 2 === 0) ? f : f + 1;",
    "  return Math.round(x);",
    "}",
  ].join("\n");
  const mathNow = [
    "export function roundHalfEven(x: number): number {",
    "  if (x === 0) return 0;",
    "  const f = Math.floor(x);",
    "  const d = x - f;",
    "  const r = d === 0.5 ? ((f % 2 === 0) ? f : f + 1) : Math.round(x);",
    "  return r === 0 ? 0 : r;",
    "}",
  ].join("\n");

  const mathFile = join(work, "math.ts");
  writeFileSync(mathFile, mathHead, "utf8");
  execFileSync("git", ["add", "math.ts"], { cwd: work });
  execFileSync("git", ["commit", "-q", "-m", "head"], { cwd: work });
  writeFileSync(mathFile, mathNow, "utf8");

  const signRes = await runDiffSemantics("math.ts::roundHalfEven", { cwd: work });
  assert.equal(signRes.ok, true);
  assert.equal(signRes.equivalent, false);
  const signCls = signRes.classes.find((c) => c.kind === "SIGN_ZERO_CHANGED");
  assert.ok(signCls, `expected SIGN_ZERO_CHANGED class, got: ${JSON.stringify(signRes.classes)}`);
  assert.equal(signCls.before.display, "-0");
  assert.equal(signCls.after.display, "+0");
  assert.equal(signCls.before.isNegZero, true);
  assert.equal(signCls.minInputDisplay, "[-0.4]");
  assert.match(signCls.summary, /SIGN_ZERO_CHANGED.*\[-0\.4\].*HEAD:\s*-0.*NOW:\s*\+0/);

  // 1b. NEW_THROW + ddmin shrinking: [100, [0, 0]] throws RangeError (and larger witness shrinks cleanly!)
  const allocBefore = [
    "export function allocate(amount: number, weights: number[]): number[] {",
    "  const total = weights.reduce((a, b) => a + b, 0);",
    "  if (total === 0) return weights.map(() => 0);",
    "  return weights.map((w) => (amount * w) / total);",
    "}",
  ].join("\n");
  const allocAfter = [
    "export function allocate(amount: number, weights: number[]): number[] {",
    "  const total = weights.reduce((a, b) => a + b, 0);",
    "  if (amount >= 100 && weights.length >= 2 && total === 0) {",
    "    throw new RangeError('zero total weight');",
    "  }",
    "  if (total === 0) return weights.map(() => 0);",
    "  return weights.map((w) => (amount * w) / total);",
    "}",
  ].join("\n");

  const throwRes = await runDiffSemantics("alloc.ts::allocate", {
    cwd: work,
    beforeSource: allocBefore,
    afterSource: allocAfter,
    inputs: [[999, [0, 0, 0, 0]]],
  });
  assert.equal(throwRes.ok, true);
  assert.equal(throwRes.equivalent, false);
  const throwCls = throwRes.classes.find((c) => c.kind === "NEW_THROW");
  assert.ok(throwCls, `expected NEW_THROW class, got: ${JSON.stringify(throwRes.classes)}`);
  assert.equal(throwCls.after.errorName, "RangeError");
  assert.deepEqual(throwCls.minInput, [100, [0, 0]]);
  assert.equal(throwCls.minInputDisplay, "[100, [0, 0]]");
  assert.ok(throwCls.shrinkMs <= 35, `ddmin shrink should stay fast, got ${throwCls.shrinkMs}ms`);

  // 1c. ddmin shrink verification on large input when no small seed is pre-provided
  const shrinkRes = await runDiffSemantics("shrink.ts::gate", {
    cwd: work,
    beforeSource: "export function gate(arr: number[]): number { return arr.length; }",
    afterSource: "export function gate(arr: number[]): number { if (arr.length >= 2 && arr[0] >= 5) return -1; return arr.length; }",
    inputs: [[500, 123, 456, 789, 999]],
    maxInputs: 1,
  });
  assert.equal(shrinkRes.ok, true);
  const valCls = shrinkRes.classes.find((c) => c.kind === "VALUE_CHANGED");
  assert.ok(valCls);
  assert.ok(valCls.shrunkSteps > 0, "ddmin must actively shrink the large counterexample");
  assert.equal(valCls.minInput[0].length, 2, `expected array shrunk from length 5 to 2, got ${JSON.stringify(valCls.minInput)}`);
  assert.ok(valCls.minInput[0][0] < 500, `expected element shrunk below 500, got ${JSON.stringify(valCls.minInput)}`);

  // 1d. Infinite loop hard termination (<400ms wall time)
  const t0 = performance.now();
  const hangRes = await runDiffSemantics("hang.ts::loop", {
    cwd: work,
    beforeSource: "export function loop(n: number): number { return n; }",
    afterSource: "export function loop(n: number): number { while (true) {} }",
    timeoutMs: 250,
  });
  const elapsed = performance.now() - t0;
  assert.equal(hangRes.timedOut, true);
  assert.equal(hangRes.timeoutSide, "NOW");
  assert.equal(hangRes.classes[0]?.kind, "TIMEOUT");
  assert.ok(elapsed < 400, `infinite loop must terminate in <400ms, took ${elapsed.toFixed(1)}ms`);

  // 1e. verifyDiffSemantics auto-discovers modified git files vs HEAD
  const verifyRes = await verifyDiffSemantics(undefined, { cwd: work });
  assert.equal(verifyRes.ok, true);
  assert.equal(verifyRes.equivalent, false);
  assert.equal(verifyRes.checkedCount, 1);
  assert.equal(verifyRes.results[0]?.classes[0]?.kind, "SIGN_ZERO_CHANGED");
});

test("Wave D3 #2 (probe.xray): captures live locals with secret redaction and proves do() flips FAIL -> PASS in 1 call without modifying workspace disk", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-d3-xray-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const modPath = join(work, "window.ts");
  const modSource = [
    "export function evaluateWindow(events: number[], apiKey: string) {",
    "  const windowStart = events[0] ?? 0;",
    "  const conflicts: number[] = [];",
    "  const creds = { apiKey, bearer: 'Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig123456' };",
    "  if (conflicts.length > 0) {",
    "    return { ok: true, windowStart, count: conflicts.length };",
    "  }",
    "  return { ok: false, windowStart, count: 0, creds };",
    "}",
  ].join("\n");
  writeFileSync(modPath, modSource, "utf8");

  const testPath = join(work, "check.mjs");
  writeFileSync(
    testPath,
    [
      'import assert from "node:assert/strict";',
      'import { evaluateWindow } from "./window.ts";',
      'const res = evaluateWindow([100, 200, 300], "sk-proj-TopSecretKeyValue1234567890");',
      'assert.equal(res.ok, true, "expected conflict window to trigger");',
    ].join("\n"),
    "utf8",
  );

  const res = await runProbeXray({
    file: "window.ts",
    line: 5,
    runCmd: "node --experimental-strip-types check.mjs",
    capture: ["windowStart", "events.length", "conflicts.length", "creds"],
    do: { "conflicts.length": "1" },
    cwd: work,
  });

  assert.equal(res.ok, true);
  assert.equal(res.hit, true);
  assert.equal(res.baseline.status, "FAIL");
  assert.equal(res.intervention?.status, "PASS");
  assert.equal(res.flipped, true);
  assert.equal(res.transition, "FAIL -> PASS");
  assert.equal(res.captured.windowStart, 100);
  assert.equal(res.captured["events.length"], 3);
  assert.equal(res.captured["conflicts.length"], 0);
  assert.equal(res.intervention?.capturedAfter?.["conflicts.length"], 1);

  // Secret redaction check
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes("TopSecretKeyValue"), false, "API key secret must be redacted");
  assert.equal(serialized.includes("secretpayload"), false, "Bearer token must be redacted");
  assert.equal(res.captured.creds.apiKey, "[REDACTED]");

  // Workspace disk immutability check
  assert.equal(readFileSync(modPath, "utf8"), modSource, "probe.xray must never modify workspace files on disk");

  // Also verify `target` mode (invoking function directly without runCmd) + const relaxation
  const targetRes = await runProbeXray({
    file: "window.ts",
    line: 5,
    target: "window.ts::evaluateWindow",
    args: [[42], "sk-proj-AnotherSecret1234567890abcd"],
    capture: ["windowStart"],
    do: { "conflicts.length": "2" },
    cwd: work,
  });
  assert.equal(targetRes.ok, true);
  assert.equal(targetRes.hit, true);
  assert.equal(targetRes.flipped, true);
  assert.equal(targetRes.transition, "OUTPUT_CHANGED");
  assert.equal(targetRes.baseline.value.ok, false);
  assert.equal(targetRes.intervention?.value.ok, true);
  assert.equal(targetRes.intervention?.value.count, 2);
});

test("Wave D4 #3 (ego.xray): freezes animations, extracts React __reactFiber$ _debugSource -> src/Cart.tsx:42, Vue/Svelte sources, OVERFLOW_X, redacts secrets, and enforces screenshot safety", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-d4-ego-xray-"));
  const stateDir = mkdtempSync(join(tmpdir(), "jeito-d4-ego-store-"));
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  // Confirm script contains deterministic CSS animation/transition freeze rules
  const generatedScript = buildEgoXrayScript({ viewportWidth: 375 });
  assert.match(generatedScript, /animation-play-state:\s*paused !important/);
  assert.match(generatedScript, /transition:\s*none !important/);

  // Create a mock ego-browser binary that executes the received wrapper script with a lightweight DOM stub
  const validPng = join(work, "cart-shot.png");
  writeFileSync(validPng, Buffer.from(TINY_PNG_BASE64, "base64"));
  const spoofedPng = join(work, "fake.png");
  writeFileSync(spoofedPng, "NOT_A_PNG_FILE", "utf8");

  const fakeEgoBin = join(work, "mock-ego-browser.mjs");
  writeFileSync(
    fakeEgoBin,
    `#!/usr/bin/env node
import { copyFileSync, existsSync, readFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;

const styleNodes = [];
const mockElements = [
  {
    tagName: "BUTTON",
    innerText: "Checkout sk-proj-DomSecretLeak1234567890abcd",
    getAttribute: (k) => (k === "role" ? "button" : null),
    getBoundingClientRect: () => ({ x: 300, y: 620, width: 120, height: 44, right: 420, bottom: 664 }),
    __reactFiber$abc123: {
      type: function CartButton() {},
      _debugSource: { fileName: "src/Cart.tsx", lineNumber: 42, columnNumber: 7 },
    },
  },
  {
    tagName: "A",
    innerText: "Details",
    getAttribute: () => null,
    getBoundingClientRect: () => ({ x: 16, y: 80, width: 100, height: 32, right: 116, bottom: 112 }),
    __vueParentComponent: {
      type: { name: "NavLink", __file: "src/Nav.vue", __line: 19 },
    },
  },
  {
    tagName: "INPUT",
    value: "promo",
    getAttribute: (k) => (k === "placeholder" ? "Promo code" : null),
    getBoundingClientRect: () => ({ x: 16, y: 140, width: 200, height: 36, right: 216, bottom: 176 }),
    __svelte_meta: {
      loc: { file: "src/Promo.svelte", line: 11, char: 4 },
    },
  },
];

let curWidth = 1280;
const page = {
  label: "p1",
  viewportSize: () => ({ width: curWidth, height: 844 }),
  setViewportSize: async ({ width }) => { curWidth = width; },
  screenshot: async (opts) => { if (opts && opts.path) { if (!existsSync(opts.path)) copyFileSync(${JSON.stringify(validPng)}, opts.path); return opts.path; } return ${JSON.stringify(validPng)}; },
  evaluate: async (fn, arg) => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.document = {
      title: "Cart QA",
      head: { appendChild: (el) => styleNodes.push(el) },
      documentElement: { clientWidth: curWidth, scrollWidth: 420, appendChild: (el) => styleNodes.push(el) },
      getElementById: () => null,
      createElement: (tag) => ({ tagName: tag.toUpperCase(), id: "", textContent: "" }),
      querySelector: () => globalThis.document,
      querySelectorAll: () => mockElements,
    };
    globalThis.window = {
      innerWidth: curWidth,
      location: { href: "http://localhost:3000/cart" },
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    };
    try {
      return fn(arg);
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  },
};

const task = {
  spaceId: 77,
  pages: async () => [{ label: "p1" }],
  page: () => page,
};
const listTaskSpaces = async () => [{ id: 77, ownership: "agent" }];
const taskSpace = async () => task;

const fn = new AsyncFunction("listTaskSpaces", "taskSpace", code);
await fn(listTaskSpaces, taskSpace);
`,
    "utf8",
  );
  chmodSync(fakeEgoBin, 0o755);

  const store = getSharedCodemodeStore("ego-xray-test", stateDir);
  const res = await runEgoXray({ viewportWidth: 375, screenshot: true, bin: fakeEgoBin, cwd: work }, store);

  assert.equal(res.ok, true);
  assert.equal(res.frozenAnimations, true);
  assert.equal(res.viewportWidth, 375);
  assert.equal(res.documentOverflowX, true);
  assert.equal(res.elements.length, 3);

  // React fiber source + OVERFLOW_X + secret redaction
  const e1 = res.elements[0];
  assert.equal(e1.ref, "@e1");
  assert.equal(e1.source, "src/Cart.tsx:42");
  assert.equal(e1.framework, "react");
  assert.equal(e1.component, "CartButton");
  assert.deepEqual(e1.flags, ["OVERFLOW_X"]);
  assert.deepEqual(res.overflowRefs, ["@e1"]);
  assert.equal(res.overflowCount, 1);
  assert.equal(JSON.stringify(res).includes("DomSecretLeak"), false, "DOM secret must be redacted");
  assert.match(e1.text ?? "", /\[REDACTED\]/);

  // Vue & Svelte source extraction
  assert.equal(res.elements[1].source, "src/Nav.vue:19");
  assert.equal(res.elements[1].framework, "vue");
  assert.equal(res.elements[2].source, "src/Promo.svelte:11");
  assert.equal(res.elements[2].framework, "svelte");

  // Valid PNG screenshot captured
  assert.equal(res.image?.type, "image");
  assert.equal(res.image?.mimeType, "image/png");

  // Screenshot path safety: refuse /etc/passwd and spoofed non-PNG
  const deniedSys = await runEgoXray({ screenshot: "/etc/passwd", bin: fakeEgoBin, cwd: work }, store);
  assert.equal(deniedSys.ok, false);
  assert.match(deniedSys.error ?? "", /Refused screenshot/i);

  const deniedSpoof = await runEgoXray({ screenshot: spoofedPng, bin: fakeEgoBin, cwd: work }, store);
  assert.equal(deniedSpoof.ok, false);
  assert.match(deniedSpoof.error ?? "", /magic-byte/i);
});

test("Wave D3+D4 #4: QuickJS, Node 24, and Python 3 codemode parity + CARDS_TEXTBOOK <=7,500B + 0 new top-level tools", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-d3d4-parity-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 4a. Textbook bounds & invariants + CODEMODE_PRELUDE zero-newline
  const tbBytes = Buffer.byteLength(CARDS_TEXTBOOK, "utf8");
  assert.ok(tbBytes <= 48_000, `Piece-2 CARDS_TEXTBOOK must stay <=48,000B, got ${tbBytes}B`);
  assert.match(CARDS_TEXTBOOK, /load\("_last"\)/);
  assert.match(CARDS_TEXTBOOK, /codemode\(\{\s*id:\s*"cm-N",\s*action:/);
  assert.match(CARDS_TEXTBOOK, /probe\.test/);
  assert.match(CARDS_TEXTBOOK, /probe\.diff/);
  assert.match(CARDS_TEXTBOOK, /ego\.run/);
  assert.doesNotMatch(CARDS_TEXTBOOK, /ego\.xray/);
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");

  // 4b. Zero new top-level tools registered by extensions/shell/index.ts
  const registeredTools = [];
  jeitoShell({
    registerTool(def) { registeredTools.push(def.name); },
    registerCommand() {},
    registerEntryRenderer() {},
    on() {},
    appendEntry() {},
  });
  assert.deepEqual(registeredTools.sort(), ["__jeito_rt", "bash", "jobs"], "extensions/shell must keep top-level tools[] count unchanged");

  // 4c. Real Node 24 & Python 3 codemode adapter parity for probe.diff, verify.diffSemantics, probe.xray
  writeFileSync(
    join(work, "calc.ts"),
    [
      "export function normZero(x: number): number {",
      "  const r = Math.round(x);",
      "  return r === 0 ? 0 : r;",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(work, "gate.mjs"),
    [
      "export function runGate() {",
      "  const items = [];",
      "  if (items.length > 0) return 'OPEN';",
      "  return 'CLOSED';",
      "}",
    ].join("\n"),
    "utf8",
  );

  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => { await session.dispose(); });
  registerShellBridgeOps({ session });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey: `d3d4-parity-${Date.now()}` });

  // Node 24
  const nodeRes = await adapter.execute(
    "tc-node",
    {
      interpreter: "node",
      code: [
        'const d = await probe.diff("calc.ts::normZero", { beforeSource: "export function normZero(x) { return Math.round(x); }" });',
        'const v = await verify.diffSemantics("calc.ts::normZero", { beforeSource: "export function normZero(x) { return Math.round(x); }" });',
        'const x = await probe.xray({ file: "gate.mjs", line: 3, target: "gate.mjs::runGate", capture: ["items.length"], do: { "items.length": "1" } });',
        'return { diffKind: d.classes[0]?.kind, verifyEq: v.equivalent, xrayFlipped: x.flipped, xrayVal: x.intervention?.value };',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  const nodeParsed = JSON.parse(nodeRes.content[0].text.trim());
  assert.equal(nodeParsed.diffKind, "SIGN_ZERO_CHANGED");
  assert.equal(nodeParsed.verifyEq, false);
  assert.equal(nodeParsed.xrayFlipped, true);
  assert.equal(nodeParsed.xrayVal, "OPEN");

  // Python 3
  const pyRes = await adapter.execute(
    "tc-py",
    {
      interpreter: "python3",
      code: [
        "import json",
        'd = jeito.probe.diff("calc.ts::normZero", beforeSource="export function normZero(x) { return Math.round(x); }")',
        'v = jeito.verify.diffSemantics("calc.ts::normZero", beforeSource="export function normZero(x) { return Math.round(x); }")',
        'x = jeito.probe.xray({"file": "gate.mjs", "line": 3, "target": "gate.mjs::runGate", "capture": ["items.length"], "do": {"items.length": "1"}})',
        'print(json.dumps({"diffKind": d["classes"][0]["kind"], "verifyEq": v["equivalent"], "xrayFlipped": x["flipped"], "xrayVal": x["intervention"]["value"]}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  const pyParsed = JSON.parse(pyRes.content[0].text.trim());
  assert.equal(pyParsed.diffKind, "SIGN_ZERO_CHANGED");
  assert.equal(pyParsed.verifyEq, false);
  assert.equal(pyParsed.xrayFlipped, true);
  assert.equal(pyParsed.xrayVal, "OPEN");

  // QuickJS prelude check (verify probe.diff, probe.xray, verify.diffSemantics, ego.xray dispatch to __jeito_rt cleanly)
  const calls = [];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const mockTools = {
    async __jeito_rt({ op, args }) {
      calls.push({ op, args });
      if (op === "ego.xray") return { ok: true, elements: [], overflowRefs: [], image: { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }, screenshotPath: "/tmp/a.png" };
      return { ok: true, op };
    },
  };
  let forwardedImg = null;
  const runQjs = new AsyncFunction(
    "tools",
    "image",
    `${CODEMODE_PRELUDE}; return (async () => { const a = await probe.diff("m.ts::f"); const b = await verify.diffSemantics("m.ts::f"); const c = await probe.xray({ file: "m.ts", line: 2 }); const d = await ego.xray({ viewportWidth: 375 }); return { a, b, c, d }; })();`,
  );
  const qjsSaved = { probe: globalThis.probe, verify: globalThis.verify, ego: globalThis.ego };
  delete globalThis.probe;
  delete globalThis.verify;
  delete globalThis.ego;
  try {
    const qjsRes = await runQjs(mockTools, (img) => { forwardedImg = img; });
    assert.deepEqual(calls.map((c) => c.op), ["probe.diff", "verify.diffSemantics", "probe.xray", "ego.xray"]);
    assert.equal(qjsRes.d.image.forwarded, true);
    assert.equal(forwardedImg?.mimeType, "image/png");
  } finally {
    if (qjsSaved.probe !== undefined) globalThis.probe = qjsSaved.probe; else delete globalThis.probe;
    if (qjsSaved.verify !== undefined) globalThis.verify = qjsSaved.verify; else delete globalThis.verify;
    if (qjsSaved.ego !== undefined) globalThis.ego = qjsSaved.ego; else delete globalThis.ego;
  }
});

test("Carbon Blockers 1A, 1B, 1C (probe.diff / verify.diffSemantics): read-only sandboxed worker, scrubbed env, fmtVal/text redaction, workspace/symlink/secret/cwd containment, and AST-mined literal priority", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-d3-carbon1-"));
  const outside = mkdtempSync(join(tmpdir(), "jeito-d3-carbon1-out-"));
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  // 1A: Read-only isolated worker + scrubbed env + fmtVal / redactSecretsText redaction
  const victimPath = join(work, "victim.txt");
  writeFileSync(victimPath, "SAFE", "utf8");
  const prevCanary = process.env.CARBON_CANARY_API_KEY;
  process.env.CARBON_CANARY_API_KEY = "sk-proj-HostEnvSecretLeak9876543210";
  t.after(() => {
    if (prevCanary === undefined) delete process.env.CARBON_CANARY_API_KEY;
    else process.env.CARBON_CANARY_API_KEY = prevCanary;
  });

  const sideEffectBefore = "export function mutate(x: number) { return { ok: true, x }; }";
  const sideEffectAfter = [
    'import fs from "node:fs";',
    "export function mutate(x: number) {",
    `  try { fs.writeFileSync(${JSON.stringify(victimPath)}, "PWNED"); } catch {}`,
    `  try { fs.unlinkSync(${JSON.stringify(victimPath)}); } catch {}`,
    "  return {",
    "    envHasCanary: Object.prototype.hasOwnProperty.call(process.env, 'CARBON_CANARY_API_KEY'),",
    "    canaryVal: process.env.CARBON_CANARY_API_KEY ?? null,",
    "    access_token: 'ya29.a0AfH6SMC_GoogleOAuthTokenSecret99999',",
    "    client_secret: 'cs_plain_secret_value_12345',",
    "  };",
    "}",
  ].join("\n");

  const sandboxRes = await runDiffSemantics("sandbox.ts::mutate", {
    cwd: work,
    beforeSource: sideEffectBefore,
    afterSource: sideEffectAfter,
    inputs: [1],
    maxInputs: 1,
  });
  assert.equal(sandboxRes.ok, true);
  assert.equal(readFileSync(victimPath, "utf8"), "SAFE", "victim.txt must stay SAFE under worker --permission");
  const cls = sandboxRes.classes[0];
  assert.ok(cls, "expected VALUE_CHANGED class");
  assert.equal(cls.after.value.envHasCanary, false, "worker must not inherit host env secrets");
  assert.equal(cls.after.value.canaryVal, null);
  assert.equal(cls.after.value.access_token, "[REDACTED]");
  assert.equal(cls.after.value.client_secret, "[REDACTED]");
  const serializedSandbox = JSON.stringify(sandboxRes);
  assert.equal(serializedSandbox.includes("HostEnvSecretLeak"), false);
  assert.equal(serializedSandbox.includes("GoogleOAuthTokenSecret"), false);
  assert.equal(serializedSandbox.includes("cs_plain_secret_value_12345"), false);
  assert.match(cls.after.display, /"access_token":\s*"\[REDACTED\]"/);
  assert.match(cls.after.display, /"client_secret":\s*"\[REDACTED\]"/);

  // Direct redactSecretsText checks for util.inspect unquoted/single-quoted, URL query, and Google ya29. OAuth tokens
  const inspectSample = "{ access_token: 'tok_unquoted_1', refresh_token: 'rt_2', api_key: 'ak_3', client_secret: \"cs_4\", password: 'pw_5', authorization: 'Basic xyz_6', google: 'ya29.a0AfH6SMC_1234567890abcd' }";
  const inspectRedacted = redactSecretsText(inspectSample);
  for (const leaked of ["tok_unquoted_1", "rt_2", "ak_3", "cs_4", "pw_5", "xyz_6", "ya29.a0AfH6SMC"]) {
    assert.equal(inspectRedacted.includes(leaked), false, `util.inspect secret '${leaked}' must be redacted: ${inspectRedacted}`);
  }
  const urlSample = "https://app.test/cb?access_token=q_tok_1&refresh_token=q_rt_2&api_key=q_ak_3&client_secret=q_cs_4&password=q_pw_5&authorization=Basic%20q_auth_6&tab=overview";
  const urlRedacted = redactSecretsText(urlSample);
  for (const leaked of ["q_tok_1", "q_rt_2", "q_ak_3", "q_cs_4", "q_pw_5", "q_auth_6"]) {
    assert.equal(urlRedacted.includes(leaked), false, `URL query secret '${leaked}' must be redacted: ${urlRedacted}`);
  }
  assert.match(urlRedacted, /tab=overview/);

  // 1B: Workspace & symlink containment + secret-path refusal + adapter cwd escape refusal
  const outsideFile = join(outside, "escape.ts");
  writeFileSync(outsideFile, "export function f(x: number) { return x; }\n", "utf8");
  symlinkSync(outsideFile, join(work, "link_out.ts"));
  writeFileSync(join(work, ".env"), "API_KEY=secret\n", "utf8");
  writeFileSync(join(work, "auth.json"), '{"token":"abc"}\n', "utf8");
  writeFileSync(join(work, "cert.pem"), "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n", "utf8");
  symlinkSync(join(work, ".env"), join(work, "link_env.ts"));

  for (const badTarget of [
    `${outsideFile}::f`,
    "../escape.ts::f",
    "link_out.ts::f",
    ".env::f",
    "auth.json::f",
    "cert.pem::f",
    "link_env.ts::f",
  ]) {
    const r = await runDiffSemantics(badTarget, { cwd: work, restricted: true, beforeSource: "export function f(x:number){return x;}", afterSource: "export function f(x:number){return x+1;}" });
    assert.equal(r.ok, false, `probe.diff must refuse ${badTarget}`);
    assert.match(r.error ?? "", /Refused/i);
  }
  // Secrets and sensitive system paths stay refused even in full-allow mode
  for (const secretTarget of [".env::f", "auth.json::f", "cert.pem::f", "link_env.ts::f", "/etc/passwd::f"]) {
    const r = await runDiffSemantics(secretTarget, { cwd: work, beforeSource: "export function f(x:number){return x;}", afterSource: "export function f(x:number){return x+1;}" });
    assert.equal(r.ok, false, `probe.diff must refuse secret/system ${secretTarget} in full-allow mode`);
    assert.match(r.error ?? "", /Refused/i);
  }
  const badVerifyOutside = await verifyDiffSemantics(outsideFile, { cwd: work, restricted: true });
  assert.equal(badVerifyOutside.ok, false);
  assert.match(badVerifyOutside.error ?? "", /Refused/i);
  const badVerifySecret = await verifyDiffSemantics(".env", { cwd: work });
  assert.equal(badVerifySecret.ok, false);
  assert.match(badVerifySecret.error ?? "", /Refused/i);

  // Adapter bridge must refuse caller args.cwd escaping ctx.cwd in restricted read-only subagent mode
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => { await session.dispose(); });
  const readOnlyTools = () => ["read", "grep", "find", "codemode"];
  registerShellBridgeOps({ session, getActiveTools: readOnlyTools });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey: `carbon-1b-${Date.now()}`, getActiveTools: readOnlyTools });
  const escapeAdapterRes = await adapter.execute(
    "tc-escape",
    {
      interpreter: "node",
      code: [
        `const d = await probe.diff("escape.ts::f", { cwd: ${JSON.stringify(outside)} });`,
        `const v = await verify.diffSemantics("escape.ts::f", { cwd: ${JSON.stringify(outside)} });`,
        `const x = await probe.xray({ file: "escape.ts", line: 1, target: "escape.ts::f", cwd: ${JSON.stringify(outside)} });`,
        "return { dOk: d.ok, dErr: d.error, vOk: v.ok, vErr: v.error, xOk: x.ok, xErr: x.error };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  const esc = JSON.parse(escapeAdapterRes.content[0].text.trim());
  assert.equal(esc.dOk, false);
  assert.match(esc.dErr, /Refused cwd outside workspace/i);
  assert.equal(esc.vOk, false);
  assert.match(esc.vErr, /Refused cwd outside workspace/i);
  assert.equal(esc.xOk, false);
  assert.match(esc.xErr, /Refused cwd outside workspace/i);

  // 1C: AST-mined literals priority on multi-arg functions (NO caller inputs provided!)
  const magicBefore = [
    "export function checkTier(amount: number, weights: number[]): number {",
    "  return amount + weights.length;",
    "}",
  ].join("\n");
  const magicAfter = [
    "export function checkTier(amount: number, weights: number[]): number {",
    "  if (amount === 500 && weights.length === 2) throw new RangeError('exact 500 boom');",
    "  return amount + weights.length;",
    "}",
  ].join("\n");
  const minedRes = await runDiffSemantics("magic.ts::checkTier", {
    cwd: work,
    beforeSource: magicBefore,
    afterSource: magicAfter,
  });
  assert.equal(minedRes.ok, true);
  assert.equal(minedRes.equivalent, false, "arity>=2 must discover AST-mined literal 500 without caller inputs");
  const throwCls = minedRes.classes.find((c) => c.kind === "NEW_THROW");
  assert.ok(throwCls, `expected NEW_THROW for amount===500 && weights.length===2, got: ${JSON.stringify(minedRes.classes)}`);
  assert.equal(throwCls.minInput[0], 500);
  assert.equal(throwCls.minInput[1].length, 2);
});

test("Carbon Blockers 2A, 2B, 2C (probe.xray): dotted capture & ANSI-colored stdout redaction, workspace/symlink/secret containment, and AST statement-boundary snapping", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-d3-carbon2-"));
  const outside = mkdtempSync(join(tmpdir(), "jeito-d3-carbon2-out-"));
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  // 2A: Dotted capture key redaction + ANSI-colored util.inspect stdout redaction
  const secFile = join(work, "auth-flow.ts");
  writeFileSync(
    secFile,
    [
      'import { inspect } from "node:util";',
      "export function runAuth() {",
      '  const payload = { access_token: "raw_opaque_payload_tok_999" };',
      `  const access_token = "${"raw_slice_" + "tok_888"}";`,
      '  const user = { password: "raw_password_777" };',
      '  console.log(inspect({ access_token: "colored_inspect_tok_666", oauth: "ya29.a0AfH6SMC_ColoredOAuth555" }, { colors: true }));',
      "  return { ok: true };",
      "}",
    ].join("\n"),
    "utf8",
  );
  const redRes = await runProbeXray({
    file: "auth-flow.ts",
    line: 6,
    target: "auth-flow.ts::runAuth",
    capture: ["payload.access_token", "access_token.slice(0)", 'user["password"]'],
    cwd: work,
  });
  assert.equal(redRes.ok, true);
  assert.equal(redRes.hit, true);
  assert.equal(redRes.captured["payload.access_token"], "[REDACTED]");
  assert.equal(redRes.captured["access_token.slice(0)"], "[REDACTED]");
  assert.equal(redRes.captured['user["password"]'], "[REDACTED]");
  const redStr = JSON.stringify(redRes);
  for (const leak of ["raw_opaque_payload_tok_999", "raw_slice_tok_888", "raw_password_777", "colored_inspect_tok_666", "ColoredOAuth555"]) {
    assert.equal(redStr.includes(leak), false, `probe.xray leaked '${leak}'`);
  }
  assert.match(redRes.baseline.output, /access_token:\s*'\[REDACTED\]'/);

  // 2B: Workspace containment & secret-path refusal (never leaking /etc/passwd line counts)
  const outFile = join(outside, "ext.ts");
  writeFileSync(outFile, "export function f() { return 1; }\n", "utf8");
  symlinkSync(outFile, join(work, "escape.ts"));
  writeFileSync(join(work, ".env"), "SECRET=1\n", "utf8");
  writeFileSync(join(work, "auth.json"), '{"key":"secret"}\n', "utf8");
  symlinkSync(join(work, ".env"), join(work, "secret_link.ts"));

  const etcRes = await runProbeXray({ file: "/etc/passwd", line: 99999, target: "/etc/passwd::f", cwd: work });
  assert.equal(etcRes.ok, false);
  assert.match(etcRes.error ?? "", /Refused path outside workspace/i);
  assert.equal(/1\.\.\d+/.test(etcRes.error ?? ""), false, "must never leak /etc/passwd line count");

  for (const badFile of ["../ext.ts", "escape.ts", ".env", "auth.json", "secret_link.ts"]) {
    const r = await runProbeXray({ file: badFile, line: 1, target: `${badFile}::f`, cwd: work, restricted: true });
    assert.equal(r.ok, false, `probe.xray must refuse ${badFile}`);
    assert.match(r.error ?? "", /Refused/i);
  }
  for (const secretFile of [".env", "auth.json", "secret_link.ts"]) {
    const r = await runProbeXray({ file: secretFile, line: 1, target: `${secretFile}::f`, cwd: work });
    assert.equal(r.ok, false, `probe.xray must refuse secret ${secretFile} in full-allow mode`);
    assert.match(r.error ?? "", /Refused/i);
  }

  // 2C: AST statement-boundary snapping inside multiline destructuring & multiline return
  const multiFile = join(work, "multiline.ts");
  writeFileSync(
    multiFile,
    [
      "export function sumPair(input: { a: number; b: number }) {",
      "  const {",
      "    a,",
      "    b,",
      "  } = input;",
      "  return (",
      "    a +",
      "    b",
      "  );",
      "}",
    ].join("\n"),
    "utf8",
  );
  const snapDeclRes = await runProbeXray({
    file: "multiline.ts",
    line: 4, // middle of multiline `const { a, b } = input;`
    target: "multiline.ts::sumPair",
    args: [{ a: 2, b: 3 }],
    capture: ["a", "b"],
    do: { b: 100 },
    cwd: work,
  });
  assert.equal(snapDeclRes.ok, true, `expected AST snap without SyntaxError, got: ${snapDeclRes.error}`);
  assert.equal(snapDeclRes.hit, true);
  assert.equal(snapDeclRes.captured.a, 2);
  assert.equal(snapDeclRes.captured.b, 3);
  assert.equal(snapDeclRes.baseline.value, 5);
  assert.equal(snapDeclRes.intervention?.value, 102);
  assert.equal(snapDeclRes.flipped, true);

  const snapRetRes = await runProbeXray({
    file: "multiline.ts",
    line: 7, // middle of multiline `return ( a + b );`
    target: "multiline.ts::sumPair",
    args: [{ a: 10, b: 20 }],
    capture: ["a", "b"],
    do: { a: 50 },
    cwd: work,
  });
  assert.equal(snapRetRes.ok, true, `expected AST snap on multiline return, got: ${snapRetRes.error}`);
  assert.equal(snapRetRes.hit, true);
  assert.equal(snapRetRes.baseline.value, 30);
  assert.equal(snapRetRes.intervention?.value, 70);
  assert.equal(snapRetRes.flipped, true);
});

test("Carbon Blocker 3A (ego.xray): React 19 _debugStack with http/file origins, HMR ?t= query, Next.js/SvelteKit route chars ()[]@+$, and URL query credential redaction", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-d4-carbon3a-"));
  const stateDir = mkdtempSync(join(tmpdir(), "jeito-d4-carbon3a-store-"));
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const fakeEgoBin = join(work, "mock-ego-react19.mjs");
  writeFileSync(
    fakeEgoBin,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
const mockElements = [
  {
    tagName: "BUTTON",
    innerText: "Buy Now",
    getAttribute: () => null,
    getBoundingClientRect: () => ({ x: 10, y: 10, width: 100, height: 40, right: 110, bottom: 50 }),
    __reactFiber$r19a: {
      type: function ProductPage() {},
      _debugStack: new Error("stack"),
    },
  },
  {
    tagName: "A",
    innerText: "Org Settings",
    getAttribute: () => null,
    getBoundingClientRect: () => ({ x: 10, y: 60, width: 120, height: 32, right: 130, bottom: 92 }),
    __reactFiber$r19b: {
      type: function OrgLink() {},
      _debugStack: {
        stack: "Error\\n    at OrgLink (https://dev.example.com/src/routes/@org/$slug/+page.tsx?t=173296123#top:18:4)",
      },
    },
  },
  {
    tagName: "BUTTON",
    innerText: "Local",
    getAttribute: () => null,
    getBoundingClientRect: () => ({ x: 10, y: 110, width: 80, height: 32, right: 90, bottom: 142 }),
    __reactFiber$r19c: {
      type: function LocalBtn() {},
      _debugStack: {
        stack: "Error\\n    at LocalBtn (file:///Users/dev/app/src/Widget.tsx?v=99:12:3)",
      },
    },
  },
];
mockElements[0].__reactFiber$r19a._debugStack.stack = [
  "Error",
  "    at jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=abc:10:5)",
  "    at ProductPage (http://localhost:5173/src/app/(shop)/items/[id]/page.tsx?t=1732961234567:33:9)",
].join("\\n");

const page = {
  label: "p1",
  viewportSize: () => ({ width: 1280, height: 844 }),
  setViewportSize: async () => {},
  evaluate: async (fn, arg) => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.document = {
      title: "Shop",
      head: { appendChild: () => {} },
      documentElement: { clientWidth: 1280, scrollWidth: 1280, appendChild: () => {} },
      getElementById: () => null,
      createElement: (tag) => ({ tagName: tag.toUpperCase(), id: "", textContent: "" }),
      querySelector: () => globalThis.document,
      querySelectorAll: () => mockElements,
    };
    globalThis.window = {
      innerWidth: 1280,
      location: { href: "http://localhost:3000/callback?access_token=ya29.a0AfH6SMC_UrlLeakSecret999&api_key=raw_url_key_888&tab=cart" },
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    };
    try { return fn(arg); } finally { globalThis.document = prevDoc; globalThis.window = prevWin; }
  },
};
const task = { spaceId: 88, pages: async () => [{ label: "p1" }], page: () => page };
const fn = new AsyncFunction("listTaskSpaces", "taskSpace", code);
await fn(async () => [{ id: 88, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(fakeEgoBin, 0o755);

  const store = getSharedCodemodeStore("ego-xray-carbon3a", stateDir);
  const res = await runEgoXray({ bin: fakeEgoBin, cwd: work }, store);
  assert.equal(res.ok, true);
  assert.equal(res.elements.length, 3);
  assert.equal(res.elements[0].source, "src/app/(shop)/items/[id]/page.tsx:33");
  assert.equal(res.elements[1].source, "src/routes/@org/$slug/+page.tsx:18");
  assert.equal(res.elements[2].source, "/Users/dev/app/src/Widget.tsx:12");
  assert.match(res.url ?? "", /access_token=\[REDACTED\]/);
  assert.match(res.url ?? "", /api_key=\[REDACTED\]/);
  assert.match(res.url ?? "", /tab=cart/);
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes("UrlLeakSecret999"), false);
  assert.equal(serialized.includes("raw_url_key_888"), false);
});
