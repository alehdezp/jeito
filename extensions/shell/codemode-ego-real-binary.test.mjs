import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPngBuffer } from "./codemode-ego-png.ts";
import {
  detectEgoBrowserBin,
  resolveEgoBaselinesDir,
  runEgoAct,
  runEgoBaselineLock,
  runEgoCaptureStrip,
  runEgoSnapshot,
  runEgoVisualDiff,
  runEgoXray,
} from "./codemode-ego.ts";
import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  getCodemodeBridge,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { CodemodeSharedStore, getSharedCodemodeStore } from "./codemode-store.ts";
import {
  buildCodemodeHeader,
  buildCodemodeTextbook,
  CARDS_HEADER,
  CARDS_TEXTBOOK,
  isDeltaWorkspaceActiveSync,
} from "./codemode-textbook.ts";
import { ShellSession } from "./shell-session.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";

const fakeExtRoot = mkdtempSync(join(tmpdir(), "jeito-h2-runtime-"));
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

function buildGoodHtml({ panelBg = "#2563eb" } = {}) {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Jeito Wave H2 Real-Binary Fixture</title>
  <style>
    :root {
      --radius-panel: 18px;
      --color-brand: ${panelBg};
      --spacing-card: 16px;
      --font-ui: system-ui, sans-serif;
    }
    body {
      margin: 0;
      padding: 16px;
      font-family: var(--font-ui);
      background: #ffffff;
      color: #0f172a;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #0f172a; color: #f8fafc; }
    }
    .panel {
      width: 500px;
      padding: var(--spacing-card);
      border-radius: var(--radius-panel);
      background: var(--color-brand);
      color: #ffffff;
      margin-bottom: 12px;
    }
    .drawer {
      width: 120px;
      height: 40px;
      background: #0ea5e9;
      color: #ffffff;
      transition: transform 350ms linear, opacity 350ms linear;
      transform: translateX(0px);
      opacity: 1;
      margin-bottom: 12px;
    }
    .drawer.open {
      transform: translateX(160px);
      opacity: 0.6;
    }
    .pointer-card {
      display: inline-block;
      padding: 8px 14px;
      border-radius: 10px;
      background: #334155;
      color: #ffffff;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <div id="hero-panel" class="panel">
    <button id="save-btn" type="button">Save Trip</button>
    <button id="anim-btn" type="button" onclick="startSlide()">Animate Drawer</button>
    <a href="/details">Trip Details</a>
  </div>
  <div id="drawer" class="drawer">Drawer</div>
  <div id="plan-card" class="pointer-card" onclick="document.getElementById('status').textContent='CARD_CLICKED'">Select Plan</div>
  <div id="status">READY</div>
  <form>
    <input id="pw" type="password" name="user_password" value="UltraSecretPass!99" aria-label="Account Password" />
    <input id="otp" type="text" name="otp_code" autocomplete="one-time-code" value="884219" placeholder="One-time code" />
    <input id="trip-name" type="text" name="trip_name" value="Kyoto" placeholder="Trip Name" />
  </form>
  <script>
    function startSlide() {
      const d = document.getElementById("drawer");
      d.classList.add("open");
      if (typeof d.animate === "function") {
        d.animate(
          [{ transform: "translateX(0px)", opacity: 1 }, { transform: "translateX(160px)", opacity: 0.6 }],
          { duration: 350, fill: "forwards" }
        );
      }
    }
  </script>
</body>
</html>`;
}

function buildRegressedHtml() {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Jeito Wave H2 Regressed Fixture</title>
  <style>
    :root {
      --radius-panel: 0px;
      --color-brand: #2563eb;
      --spacing-card: 16px;
      --font-ui: system-ui, sans-serif;
    }
    body { margin: 0; padding: 16px; font-family: var(--font-ui); }
    .panel {
      width: 500px;
      padding: var(--spacing-card);
      border-radius: 0px;
      background: var(--color-brand);
      color: #ffffff;
    }
  </style>
</head>
<body>
  <div id="hero-panel" class="panel">
    <!-- Save Trip button intentionally deleted (01a1f10 T245 regression!) -->
    <button id="anim-btn" type="button">Animate Drawer</button>
    <a href="/details">Trip Details</a>
  </div>
  <form>
    <input id="pw" type="password" name="user_password" value="UltraSecretPass!99" aria-label="Account Password" />
    <input id="otp" type="text" name="otp_code" autocomplete="one-time-code" value="884219" placeholder="One-time code" />
    <input id="trip-name" type="text" name="trip_name" value="Kyoto" placeholder="Trip Name" />
  </form>
  <script>
    function brokenHandler() {
      await Promise.resolve(1);
    }
  </script>
  <script>
    console.error("E2E_CONSOLE_ERR: broken client boot");
  </script>
</body>
</html>`;
}

async function startFixtureServer() {
  const srv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
    if (req.url === "/regressed") {
      res.end(buildRegressedHtml());
      return;
    }
    if (req.url === "/good-variant") {
      res.end(buildGoodHtml({ panelBg: "#ef4444" }));
      return;
    }
    res.end(buildGoodHtml());
  });
  await new Promise((resolvePromise) => srv.listen(0, "127.0.0.1", resolvePromise));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolvePromise) => {
      srv.closeAllConnections?.();
      srv.close(() => resolvePromise());
    }),
  };
}

test("Wave H2 L3 Real-Binary: ego.xray, ego.snapshot+act, ego.captureStrip, ego.visualDiff, & ego.baselineLock against REAL ego-browser", async (t) => {
  const realBin = detectEgoBrowserBin();
  if (!realBin) {
    t.skip("ego-browser CLI not installed in this environment");
    return;
  }

  const work = mkdtempSync(join(tmpdir(), "jeito-h2-real-ego-"));
  const stateDir = join(work, "state");
  mkdirSync(stateDir, { recursive: true });
  const baselineId = `h2_real_${Date.now().toString(36)}`;
  const baselineFile = join(resolveEgoBaselinesDir(), `${baselineId}.json`);
  const server = await startFixtureServer();
  const space = `jeito-h2-l3-${Date.now().toString(36)}`;
  const store = getSharedCodemodeStore(`h2-real-ego-${Date.now()}`, stateDir);

  t.after(async () => {
    await server.close();
    rmSync(baselineFile, { force: true });
    rmSync(work, { recursive: true, force: true });
  });

  // 1. ego.xray: stderr sentinel parsing + real CDP 375px viewport resize + overflow detection + ZERO password/OTP leak!
  const xray = await runEgoXray(
    {
      url: `${server.baseUrl}/good`,
      viewportWidth: 375,
      viewportHeight: 844,
      space,
      cwd: work,
    },
    store,
  );
  assert.equal(xray.ok, true, `real ego.xray failed: ${xray.error}`);
  assert.equal(xray.viewportWidth, 375, `expected CDP viewportWidth 375, got ${xray.viewportWidth}`);
  assert.equal(xray.documentOverflowX, true, "500px panel must trigger documentOverflowX at 375px");
  assert.ok(xray.elements.length >= 4, `expected >=4 interactive elements, got ${xray.elements.length}`);
  const xraySerialized = JSON.stringify(xray);
  assert.equal(xraySerialized.includes("UltraSecretPass!99"), false, "ego.xray MUST NEVER leak password plaintext");
  assert.equal(xraySerialized.includes("884219"), false, "ego.xray MUST NEVER leak OTP input plaintext");
  const pwXray = xray.elements.find((e) => e.tag === "input" && e.type === "password");
  assert.ok(pwXray, "password input should be present in xray elements");
  assert.equal(pwXray.sensitive, true);
  assert.equal(pwXray.value, "[REDACTED]");
  const otpXray = xray.elements.find((e) => e.tag === "input" && e.sensitive && e.type !== "password");
  assert.ok(otpXray, "OTP input should be marked sensitive in xray elements");
  assert.equal(otpXray.value, "[REDACTED]");

  // 2. ego.snapshot + ego.act: stderr parsing + cursor:pointer discovery + password/OTP redaction + live DOM click!
  const snap = await runEgoSnapshot(
    {
      url: `${server.baseUrl}/good`,
      viewportWidth: 375,
      viewportHeight: 844,
      space,
      cwd: work,
    },
    store,
  );
  assert.equal(snap.ok, true, `real ego.snapshot failed: ${snap.error}`);
  assert.ok(snap.count >= 6, `expected >=6 interactive snapshot elements, got ${snap.count}`);
  const snapSerialized = JSON.stringify(snap);
  assert.equal(snapSerialized.includes("UltraSecretPass!99"), false, "ego.snapshot MUST NEVER leak password plaintext");
  assert.equal(snapSerialized.includes("884219"), false, "ego.snapshot MUST NEVER leak OTP plaintext");
  const planEl = snap.elements.find((e) => (e.label || "").includes("Select Plan"));
  assert.ok(planEl, `expected cursor:pointer Select Plan element in snapshot:\n${snap.snapshot}`);
  const act = await runEgoAct(planEl.ref, "click", { space, cwd: work }, store);
  assert.equal(act.ok, true, `real ego.act failed: ${act.error}`);
  assert.match(act.changedTextSummary, /CARD_CLICKED/);

  // 3. ego.captureStrip: real WAAPI/CSS transition capture + document.getAnimations() target tracking in changedRects!
  const strip = await runEgoCaptureStrip(
    {
      url: `${server.baseUrl}/good`,
      action: "#anim-btn",
      framesMs: [0, 80, 180, 350],
      viewportWidth: 640,
      viewportHeight: 400,
      space,
      cwd: work,
    },
    store,
  );
  assert.equal(strip.ok, true, `real ego.captureStrip failed: ${strip.error}`);
  assert.equal(strip.frameCount, 4);
  assert.ok(strip.stripPath && existsSync(strip.stripPath) && isPngBuffer(readFileSync(strip.stripPath)));
  assert.ok(
    strip.frames.some((f) => f.activeAnimations.length > 0),
    `expected document.getAnimations() / CSS animations to be captured: ${JSON.stringify(strip.frames)}`,
  );
  assert.ok(
    strip.frames.some((f) => f.changedRects.length > 0),
    `expected animated drawer from document.getAnimations() to produce non-empty changedRects: ${JSON.stringify(strip.frames)}`,
  );

  // 4. ego.baselineLock: capture -> clean verify -> regressed verify catching [CSS_TOKEN_COLLAPSE], [INTERACTIVE_CONTROL_DROPPED], [NEW_PAGE_ERROR]!
  const cap = await runEgoBaselineLock(
    `${server.baseUrl}/good`,
    {
      mode: "capture",
      baselineId,
      viewportWidth: 900,
      viewportHeight: 600,
      space,
      cwd: work,
    },
    store,
  );
  assert.equal(cap.ok, true, `real ego.baselineLock(capture) failed: ${cap.error}`);
  assert.equal(cap.baselineId, baselineId);
  assert.equal(cap.tokens["--radius-panel"], "18px", `expected --radius-panel=18px, got ${JSON.stringify(cap.tokens)}`);
  assert.ok(cap.controlsCount >= 5, `expected >=5 controls, got ${cap.controlsCount}`);
  assert.equal(cap.pageErrorCount, 0);
  assert.equal(existsSync(baselineFile), true, `baseline file must be saved at ${baselineFile}`);
  const diskBaseline = readFileSync(baselineFile, "utf8");
  assert.equal(diskBaseline.includes("UltraSecretPass!99"), false, "baseline snapshot on disk must never contain password");
  assert.equal(diskBaseline.includes("884219"), false, "baseline snapshot on disk must never contain OTP");

  const cleanVerify = await runEgoBaselineLock(
    `${server.baseUrl}/good`,
    {
      mode: "verify",
      baselineId,
      viewportWidth: 900,
      viewportHeight: 600,
      space,
      cwd: work,
    },
    store,
  );
  assert.equal(cleanVerify.ok, true, `clean baselineLock verify failed: ${cleanVerify.summary || cleanVerify.error}`);
  assert.equal(cleanVerify.passed, true);
  assert.deepEqual(cleanVerify.regressions, []);

  const regVerify = await runEgoBaselineLock(
    `${server.baseUrl}/regressed`,
    {
      mode: "verify",
      baselineId,
      viewportWidth: 900,
      viewportHeight: 600,
      space,
      cwd: work,
    },
    store,
  );
  assert.equal(regVerify.ok, false, "regressed page must fail baselineLock verify");
  assert.equal(regVerify.passed, false);
  const codes = new Set((regVerify.regressions ?? []).map((r) => r.code));
  assert.ok(codes.has("CSS_TOKEN_COLLAPSE"), `expected CSS_TOKEN_COLLAPSE in ${JSON.stringify(regVerify.regressions)}`);
  assert.ok(
    (regVerify.regressions ?? []).some((r) => r.code === "CSS_TOKEN_COLLAPSE" && r.key === "--radius-panel"),
    `expected --radius-panel collapse in ${JSON.stringify(regVerify.regressions)}`,
  );
  assert.ok(
    (regVerify.regressions ?? []).some((r) => r.code === "INTERACTIVE_CONTROL_DROPPED" && r.message.includes("Save Trip")),
    `expected Save Trip drop in ${JSON.stringify(regVerify.regressions)}`,
  );
  assert.ok(
    (regVerify.regressions ?? []).some((r) => r.code === "NEW_PAGE_ERROR" && /SyntaxError|E2E_CONSOLE_ERR/i.test(r.message)),
    `expected NEW_PAGE_ERROR catching SyntaxError/console.error in ${JSON.stringify(regVerify.regressions)}`,
  );

  // 5. ego.visualDiff: multi-viewport real CDP resize [800, 375] + dark mode emulation + honest measured viewports!
  const vdiff = await runEgoVisualDiff(
    {
      beforeUrl: `${server.baseUrl}/good`,
      afterUrl: `${server.baseUrl}/good-variant`,
      viewports: [800, 375],
      dark: true,
      space,
      cwd: work,
    },
    store,
  );
  assert.equal(vdiff.ok, true, `real ego.visualDiff failed: ${vdiff.error}`);
  assert.equal(vdiff.viewports?.length, 2);
  assert.equal(vdiff.viewports?.[0]?.width, 800, `expected real viewport 800, got ${vdiff.viewports?.[0]?.width}`);
  assert.equal(vdiff.viewports?.[1]?.width, 375, `expected real viewport 375, got ${vdiff.viewports?.[1]?.width}`);
  assert.ok(vdiff.changedPixelCount > 0, "panel background color change must register changed pixels");
  assert.ok(vdiff.compositePath && existsSync(vdiff.compositePath) && isPngBuffer(readFileSync(vdiff.compositePath)));
});

test("Wave H2: intent.{why,record,assumption} & ego.baselineLock parity across QuickJS, Node 24, & Python 3 + capability guards + conditional delta.* textbook", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-h2-parity-"));
  const deltaRepo = join(work, "delta-repo");
  const plainRepo = join(work, "plain-repo");
  mkdirSync(join(deltaRepo, ".git"), { recursive: true });
  mkdirSync(join(deltaRepo, ".delta"), { recursive: true });
  mkdirSync(join(plainRepo, ".git"), { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 1. Textbook hygiene (Wave J1 purified): delta.* conditional, dead wrappers stripped, compact ~2.2-3.5KB
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const baseBytes = Buffer.byteLength(CARDS_TEXTBOOK, "utf8");
  assert.ok(baseBytes >= 20_000 && baseBytes <= 48_000, `Piece-2 CARDS_TEXTBOOK must stay within 20-48KB, got ${baseBytes}B`);
  assert.doesNotMatch(CARDS_TEXTBOOK, /delta\.\{status,blame/, "unconditional CARDS_TEXTBOOK must not advertise delta.*");
  assert.match(CARDS_TEXTBOOK, /ego\.baselineLock\(/);
  assert.match(CARDS_TEXTBOOK, /ego\.run\(js,\s*\{\s*screenshot:\s*true\s*\}\)/);
  assert.doesNotMatch(CARDS_HEADER, /`delta`/);

  assert.equal(isDeltaWorkspaceActiveSync(plainRepo, {}), false);
  assert.equal(isDeltaWorkspaceActiveSync(deltaRepo, {}), true);
  const deltaTb = buildCodemodeTextbook("cards", { deltaActive: true });
  assert.ok(Buffer.byteLength(deltaTb, "utf8") <= 48_500, `active delta textbook must stay <=48,500B, got ${Buffer.byteLength(deltaTb, "utf8")}B`);
  assert.match(deltaTb, /delta\.\{status,blame,notes,noteAdd,why/);
  assert.match(buildCodemodeHeader("cards", { deltaActive: true }), /`delta`/);
  // Zero-nerf dynamic ego.* gating: byte-identical when egoActive:true, compact standalone note when egoActive:false
  assert.equal(buildCodemodeTextbook("cards", { deltaActive: false, egoActive: true }), CARDS_TEXTBOOK, "egoActive:true must stay 100% byte-identical to CARDS_TEXTBOOK");
  const standaloneTb = buildCodemodeTextbook("cards", { deltaActive: false, egoActive: false });
  assert.ok(standaloneTb.includes("Live Chromium QA (ego.*): optional — install ego-browser"), "standalone textbook must include 2-line optional ego-browser note");
  assert.equal(standaloneTb.includes("ego.baselineLock("), false, "standalone textbook must omit ego.baselineLock card when ego-browser is absent");
  assert.ok(Buffer.byteLength(standaloneTb, "utf8") < baseBytes, "standalone textbook must be strictly smaller than full kit textbook");

  // 2. Bridge capability guards: intent.why read-only; intent.record & intent.assumption mutating; ego.baselineLock allowed
  const roTools = [{ name: "read" }];
  const rwTools = [{ name: "read" }, { name: "edit" }];
  assert.equal(checkBridgeOpCapability("intent.why", roTools).ok, true);
  assert.equal(checkBridgeOpCapability("intent.record", roTools).ok, false);
  assert.equal(checkBridgeOpCapability("intent.record", rwTools).ok, true);
  assert.equal(checkBridgeOpCapability("intent.assumption", roTools).ok, false);
  assert.equal(checkBridgeOpCapability("intent.assumption", rwTools).ok, true);
  assert.equal(checkBridgeOpCapability("ego.baselineLock", roTools).ok, true);

  // 3. QuickJS CODEMODE_PRELUDE parity for intent.{why,record,assumption} and ego.baselineLock
  const qjsCalls = [];
  const mockTools = {
    async __jeito_rt({ op, args }) {
      qjsCalls.push({ op, args });
      return { ok: true, op, args };
    },
  };
  const savedGlobals = { intent: globalThis.intent, ego: globalThis.ego };
  delete globalThis.intent;
  delete globalThis.ego;
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const runQjs = new AsyncFunction(
      "tools",
      `${CODEMODE_PRELUDE}; return (async () => {
        const w1 = await intent.why("src/auth.ts::verifyToken");
        const w2 = await intent.why("why rate limit?");
        const rec = await intent.record({ text: "Keep 18px radius", files: ["tokens.css"] });
        const asm = await intent.assumption("Assuming single-tenant cache");
        const bl = await ego.baselineLock("http://127.0.0.1:3000", { mode: "capture", baselineId: "b1" });
        return { w1, w2, rec, asm, bl };
      })();`,
    );
    const qjsRes = await runQjs(mockTools);
    assert.deepEqual(
      qjsCalls.map((c) => c.op),
      ["intent.why", "intent.why", "intent.record", "intent.assumption", "ego.baselineLock"],
    );
    assert.deepEqual(qjsRes.w1.args, { path: "src/auth.ts", symbol: "verifyToken" });
    assert.deepEqual(qjsRes.w2.args, { query: "why rate limit?" });
    assert.deepEqual(qjsRes.rec.args, { text: "Keep 18px radius", files: ["tokens.css"] });
    assert.deepEqual(qjsRes.asm.args, { text: "Assuming single-tenant cache" });
    assert.deepEqual(qjsRes.bl.args, { url: "http://127.0.0.1:3000", mode: "capture", baselineId: "b1" });
  } finally {
    if (savedGlobals.intent === undefined) delete globalThis.intent;
    else globalThis.intent = savedGlobals.intent;
    if (savedGlobals.ego === undefined) delete globalThis.ego;
    else globalThis.ego = savedGlobals.ego;
  }

  // 4. Real Node 24 & Python 3 Unix-socket bridge parity via createCodemodeAdapter
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `h2_intent_parity_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const bridge = getCodemodeBridge();
  const prevWhy = bridge.get("intent.why");
  const prevRec = bridge.get("intent.record");
  const bridgeLog = [];
  bridge.set("intent.why", async (args) => {
    bridgeLog.push({ op: "intent.why", args });
    return { ok: true, arcs: [{ summary: "Matched why arc" }], echo: args };
  });
  bridge.set("intent.record", async (args) => {
    bridgeLog.push({ op: "intent.record", args });
    return { ok: true, id: 42, echo: args };
  });
  t.after(async () => {
    if (prevWhy) bridge.set("intent.why", prevWhy);
    else bridge.delete("intent.why");
    if (prevRec) bridge.set("intent.record", prevRec);
    else bridge.delete("intent.record");
    await session.dispose();
  });

  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });

  // Node 24
  const nodeRes = await adapter.execute(
    "h2-node",
    {
      interpreter: "node",
      code: [
        'const w = await intent.why("src/tokens.css::radiusPanel");',
        'const r = await intent.record({ text: "Preserve 18px radius", files: ["src/tokens.css"] });',
        'const a = await intent.assumption({ text: "Modal stays keyboard accessible" });',
        'console.log(JSON.stringify({ w, r, a, hasBaselineLock: typeof ego.baselineLock === "function" }));',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map((b) => b.text).join("\n"));
  const nodeOut = nodeRes.content[0].text;
  const nodeJson = JSON.parse(nodeOut.slice(nodeOut.indexOf("{")));
  assert.equal(nodeJson.w.ok, true);
  assert.deepEqual(nodeJson.w.echo, { path: "src/tokens.css", symbol: "radiusPanel" });
  assert.equal(nodeJson.r.ok, true);
  assert.equal(nodeJson.a.ok, true);
  assert.equal(nodeJson.hasBaselineLock, true);

  // Python 3
  const pyRes = await adapter.execute(
    "h2-py",
    {
      interpreter: "python3",
      code: [
        "import json",
        'w = jeito.intent.why("src/tokens.css::radiusPanel")',
        'r = jeito.intent.record({"text": "Preserve 18px radius", "files": ["src/tokens.css"]})',
        'a = jeito.intent.assumption("Python assumption check")',
        'print(json.dumps({"w": w, "r": r, "a": a, "has_bl": callable(jeito.ego.baseline_lock)}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  assert.notEqual(pyRes.isError, true, pyRes.content.map((b) => b.text).join("\n"));
  const pyOut = pyRes.content[0].text;
  const pyJson = JSON.parse(pyOut.slice(pyOut.indexOf("{")));
  assert.equal(pyJson.w.ok, true);
  assert.deepEqual(pyJson.w.echo, { path: "src/tokens.css", symbol: "radiusPanel" });
  assert.equal(pyJson.r.ok, true);
  assert.equal(pyJson.a.ok, true);
  assert.equal(pyJson.has_bl, true);
});

test("Wave J1 regression: runEgoBaselineLock infers mode='verify' when explicit baselineId already exists on disk (no silent recapture)", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-j1-baseline-infer-"));
  const fakeBin = join(work, "fake-ego-browser");
  const payloadFile = join(work, "payload.json");
  const baselineId = `j1_infer_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const baselinePath = join(resolveEgoBaselinesDir(), `${baselineId}.json`);
  const prevEgoBin = process.env.JEITO_EGO_BIN;

  writeFileSync(
    fakeBin,
    `#!/bin/sh
PAYLOAD=$(cat "${payloadFile}")
printf '__JEITO_EGO_META__:%s\\n' "$PAYLOAD"
exit 0
`,
    { mode: 0o755 },
  );
  chmodSync(fakeBin, 0o755);
  process.env.JEITO_EGO_BIN = fakeBin;

  t.after(() => {
    if (prevEgoBin === undefined) delete process.env.JEITO_EGO_BIN;
    else process.env.JEITO_EGO_BIN = prevEgoBin;
    rmSync(baselinePath, { force: true });
    rmSync(work, { recursive: true, force: true });
  });

  const store = new CodemodeSharedStore(work);
  // 1. Initial capture creates baseline file on disk
  writeFileSync(
    payloadFile,
    JSON.stringify({
      spaceId: 1,
      pageLabel: "main",
      pageErrors: [],
      value: {
        url: "http://127.0.0.1:4173/",
        tokens: { "--radius-card": "12px" },
        surfaceRadii: { ".card": "12px" },
        controls: [{ tag: "button", label: "Save", role: "button", disabled: false }],
        controlsCount: 1,
        layoutCollisions: [],
        collisionCount: 0,
      },
    }),
  );
  const captured = await runEgoBaselineLock({ url: "http://127.0.0.1:4173/", baselineId }, undefined, store);
  assert.equal(captured.ok, true, `initial capture failed: ${captured.error}`);
  assert.equal(captured.mode, "capture");
  assert.equal(existsSync(baselinePath), true);
  const capturedRaw = readFileSync(baselinePath, "utf8");

  // 2. Regressed page + omitted `mode` with existing `baselineId` MUST infer `mode: "verify"` and NOT overwrite baseline!
  writeFileSync(
    payloadFile,
    JSON.stringify({
      spaceId: 1,
      pageLabel: "main",
      pageErrors: [],
      value: {
        url: "http://127.0.0.1:4173/",
        tokens: { "--radius-card": "0px" },
        surfaceRadii: { ".card": "0px" },
        controls: [],
        controlsCount: 0,
        layoutCollisions: [],
        collisionCount: 0,
      },
    }),
  );
  const inferred = await runEgoBaselineLock({ url: "http://127.0.0.1:4173/", baselineId }, undefined, store);
  assert.equal(inferred.mode, "verify", "omitted mode with existing baselineId must infer verify");
  assert.equal(inferred.ok, false, "regressed page must fail inferred verify instead of silently recapturing");
  assert.ok((inferred.regressions?.length ?? 0) >= 1, "inferred verify must report regressions");
  assert.equal(readFileSync(baselinePath, "utf8"), capturedRaw, "existing baseline file must NOT be overwritten during inferred verify");

  // 3. Explicit mode: "capture" still deliberately recaptures
  const recaptured = await runEgoBaselineLock({ url: "http://127.0.0.1:4173/", baselineId, mode: "capture" }, undefined, store);
  assert.equal(recaptured.ok, true);
  assert.equal(recaptured.mode, "capture");
});
