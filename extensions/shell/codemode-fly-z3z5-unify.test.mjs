import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  getCodemodeBridge,
  registerShellBridgeOps,
  resolveBridgeHandler,
} from "./codemode-adapter.ts";
import {
  detectEgoBrowserBin,
  runEgoLockBaseline,
  runEgoXray,
} from "./codemode-ego.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { runChronosSchedule } from "./codemode-schedule.ts";
import { CodemodeSharedStore } from "./codemode-store.ts";
import { CARDS_TEXTBOOK, buildCodemodeTextbook } from "./codemode-textbook.ts";
import { ShellSession } from "./shell-session.ts";

const SHELL_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));

function makeMinimalNativeCodemode() {
  return {
    name: "codemode",
    label: "codemode",
    description: "Run TypeScript or JavaScript calling tools.",
    parameters: { type: "object", properties: { code: { type: "string" } } },
    async execute() {
      return { content: [{ type: "text", text: "native-noop" }], details: {} };
    },
  };
}

function makeFakeRuntime() {
  return {
    root: tmpdir(),
    binary: process.execPath,
    async createSession() {
      return {
        async run() { return { exitCode: 0, output: "" }; },
        async dispose() {},
      };
    },
  };
}

function makeBridgeHarness(t, cwd, extraBridgeOps = {}) {
  const sessionKey = `fly_z3z5_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const session = new ShellSession({ appendEntry() {} }, makeFakeRuntime());
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const bridge = getCodemodeBridge();
  const savedOps = new Map();
  for (const [k, fn] of Object.entries(extraBridgeOps)) {
    savedOps.set(k, bridge.get(k));
    bridge.set(k, fn);
  }
  const adapter = createCodemodeAdapter(makeMinimalNativeCodemode(), session, { sessionKey });
  t.after(async () => {
    for (const [k, prev] of savedOps.entries()) {
      if (prev === undefined) bridge.delete(k);
      else bridge.set(k, prev);
    }
    await session.dispose();
  });

  const makeCtx = () => ({
    cwd,
    toolCallId: `tc_${Math.random().toString(36).slice(2, 8)}`,
    tools: [{ name: "read" }, { name: "edit" }, { name: "write" }, { name: "bash" }],
    sessionManager: {
      getSessionId: () => sessionKey,
      getBranch: () => [],
      appendCustomEntry() {},
    },
    retainToolCalls: () => ({
      signal: new AbortController().signal,
      collectUnreported: (u) => ({ usage: u }),
      release: async () => {},
    }),
    async executeTool() {
      return { isError: false, result: { content: [{ type: "text", text: "{}" }], structuredContent: {} } };
    },
  });

  return { adapter, makeCtx, sessionKey, bridge };
}

function parseCodemodeResultJson(res) {
  const txt = (res?.content ?? [])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .replace(/\n\[cm-[^\]]+frame:\s*cm:[^\]]+\](?:\s*\[cell:\s*cm-[^\]]+\])?\s*$/, "")
    .trim();
  const idx = txt.indexOf("{");
  assert.ok(idx >= 0, `Expected JSON object in codemode output, got:\n${txt}`);
  return JSON.parse(txt.slice(idx));
}

// ============================================================================
// 1. Zone 3 — Real ego-browser 0.6.4.23 Same-Layer Visual Collision Oracle
// ============================================================================
test("Zone 3 (REAL ego-browser): 4-rule layoutCollisions catches all 4 real bugs & produces 0 false positives on floating card over <canvas>", async (t) => {
  const realBin = detectEgoBrowserBin();
  if (!realBin) {
    t.skip("ego-browser CLI not installed");
    return;
  }

  const cleanHtml = `<!doctype html>
<html><head><style>
  :root { --radius-panel: 18px; }
  body { margin: 0; font-family: sans-serif; width: 1000px; height: 700px; position: relative; }
  canvas#map { position: fixed; inset: 0; width: 1000px; height: 700px; z-index: 0; background: #dfe8f5; }
  .bg-btn { position: fixed; left: 48px; top: 96px; z-index: 0; width: 100px; height: 32px; }
  .floating-card { position: fixed; left: 32px; top: 32px; width: 320px; padding: 16px; background: #fff; border-radius: var(--radius-panel); z-index: 20; box-shadow: 0 4px 16px rgba(0,0,0,.15); }
  .row { display: flex; gap: 10px; margin-top: 12px; position: relative; }
  .ghost-btn { position: absolute; left: 0; top: 0; width: 64px; height: 28px; opacity: 0; pointer-events: none; }
  .pin { position: fixed; width: 16px; height: 16px; background: #0b7285; border-radius: 50%; z-index: 5; }
</style></head><body>
  <canvas id="map" width="1000" height="700"></canvas>
  <button class="bg-btn">Recenter</button>
  <div class="floating-card">
    <h2>Trip Itinerary</h2>
    <div class="row" data-filter-bar>
      <button aria-label="Shipping options">All</button>
      <button aria-label="Shopping cart">Food</button>
      <button aria-label="Camping gear">Parks</button>
      <button aria-label="Mapping tools">Museums</button>
      <button class="ghost-btn">Hidden</button>
    </div>
  </div>
  <div class="pin" data-pin style="left:420px;top:90px"></div>
  <div class="pin" data-pin style="left:540px;top:185px"></div>
  <div class="pin" data-pin style="left:660px;top:295px"></div>
  <div class="pin" data-pin style="left:780px;top:140px"></div>
  <div class="pin" data-pin style="left:500px;top:405px"></div>
  <div class="pin" data-pin style="left:710px;top:490px"></div>
</body></html>`;

  const buggyHtml = `<!doctype html>
<html><head><style>
  :root { --radius-panel: 18px; }
  body { margin: 0; font-family: sans-serif; width: 1000px; height: 700px; position: relative; }
  .title-wrap { position: relative; width: 320px; height: 56px; margin: 16px; }
  h2.place-title { margin: 0; width: 300px; height: 40px; line-height: 40px; }
  .photo-mosaic { position: absolute; left: 0; top: 0; width: 300px; height: 48px; background: #222; opacity: 0.95; }
  .bar { position: relative; height: 48px; margin: 16px; }
  .pill { position: absolute; left: 10px; top: 4px; width: 110px; height: 32px; }
  .avatar-btn { position: absolute; left: 60px; top: 4px; width: 80px; height: 32px; }
  .map-wrap { position: relative; width: 400px; height: 200px; }
  .pin { position: absolute; left: 0px; width: 16px; height: 16px; background: #e03131; }
  .row { display: flex; gap: 8px; margin: 12px; }
</style></head><body>
  <div class="title-wrap">
    <h2 class="place-title">Kyoto Bamboo Grove</h2>
    <div class="photo-mosaic"></div>
  </div>
  <div class="bar">
    <button class="pill">Day 1</button>
    <button class="avatar-btn">Alex</button>
  </div>
  <div class="map-wrap">
    <div class="pin" data-pin style="top:10px"></div>
    <div class="pin" data-pin style="top:35px"></div>
    <div class="pin" data-pin style="top:60px"></div>
    <div class="pin" data-pin style="top:85px"></div>
    <div class="pin" data-pin style="top:110px"></div>
  </div>
  <div class="row" data-filter-bar><button>All</button><button>Food</button><button>Museums</button><button>Parks</button></div>
  <div class="row" data-filter-bar><button>All</button><button>Food</button><button>Museums</button><button>Cafes</button></div>
</body></html>`;

  let routeBuggy = false;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const useBuggy = req.url?.includes("/buggy") || (req.url?.includes("/lock") && routeBuggy);
    res.end(useBuggy ? buggyHtml : cleanHtml);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const stateDir = mkdtempSync(join(tmpdir(), "jeito-fly-z3-ego-"));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const store = new CodemodeSharedStore(stateDir);

  // Negative control: floating card over <canvas> + z-separated bg button + 6 spread pins => 0 collisions
  const cleanRes = await runEgoXray(
    { url: `http://127.0.0.1:${port}/clean`, viewportWidth: 1000, viewportHeight: 700 },
    store,
  );
  assert.equal(cleanRes.ok, true, `clean ego.xray failed: ${cleanRes.error}`);
  assert.equal(cleanRes.collisionCount, 0, `Expected 0 false positives on clean floating card over canvas, got: ${JSON.stringify(cleanRes.layoutCollisions)}`);

  // Positive test: all 4 collision rules caught
  const buggyRes = await runEgoXray(
    { url: `http://127.0.0.1:${port}/buggy`, viewportWidth: 1000, viewportHeight: 700 },
    store,
  );
  assert.equal(buggyRes.ok, true, `buggy ego.xray failed: ${buggyRes.error}`);
  const kinds = new Set(buggyRes.layoutCollisions.map((c) => c.kind));
  assert.ok(kinds.has("TEXT_OCCLUDED"), `Expected TEXT_OCCLUDED in ${JSON.stringify(buggyRes.layoutCollisions)}`);
  assert.ok(kinds.has("CONTROL_COLLISION"), `Expected CONTROL_COLLISION in ${JSON.stringify(buggyRes.layoutCollisions)}`);
  assert.ok(kinds.has("PIN_CLUSTER_COLLAPSE"), `Expected PIN_CLUSTER_COLLAPSE in ${JSON.stringify(buggyRes.layoutCollisions)}`);
  assert.ok(kinds.has("DUPLICATE_FILTER_ROW"), `Expected DUPLICATE_FILTER_ROW in ${JSON.stringify(buggyRes.layoutCollisions)}`);

  // Baseline lock alias (runEgoLockBaseline): capture clean -> verify buggy catches LAYOUT_COLLISION regressions
  const blId = `fly_z3_${Date.now().toString(36)}`;
  const cap = await runEgoLockBaseline(
    `http://127.0.0.1:${port}/lock`,
    { mode: "capture", baselineId: blId, viewportWidth: 1000, viewportHeight: 700 },
    store,
  );
  assert.equal(cap.ok, true);
  assert.equal(cap.collisionCount, 0);

  routeBuggy = true;
  const ver = await runEgoLockBaseline(
    `http://127.0.0.1:${port}/lock`,
    { mode: "verify", baselineId: blId, viewportWidth: 1000, viewportHeight: 700 },
    store,
  );
  assert.equal(ver.passed, false);
  const colRegs = (ver.regressions ?? []).filter((r) => r.code === "LAYOUT_COLLISION");
  assert.ok(colRegs.length >= 4, `Expected >=4 LAYOUT_COLLISION regressions, got: ${JSON.stringify(ver.regressions)}`);
});

// ============================================================================
// 2. Zone 5 — QuickJS, Node 24 & Python 3 Bridge Parity + 5-Phase Flight Manual
// ============================================================================
test("Zone 5: QuickJS, Node 24, & Python 3 parity for probe.why, tx.trim, tx.fork({preview,discriminate}), ego.lockBaseline, verify.test({schedule}), & 5-Phase Flight Manual", async (t) => {
  // 2a. Wave J1 purified textbook & zero-newline prelude invariants (runtime handlers stay registered; dead wrapper DSLs stripped from textbook)
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const tbBytes = Buffer.byteLength(CARDS_TEXTBOOK, "utf8");
  const deltaTbBytes = Buffer.byteLength(buildCodemodeTextbook("cards", { deltaActive: true }), "utf8");
  assert.ok(tbBytes >= 20_000 && tbBytes <= 48_000, `Piece-2 CARDS_TEXTBOOK must stay in 20..48KB, got ${tbBytes}B`);
  assert.ok(deltaTbBytes <= 48_500, `Delta-active CARDS_TEXTBOOK must stay <=48.5KB, got ${deltaTbBytes}B`);
  for (const required of [
    "rawText",
    "entries: string[]",
    "probe.test(",
    "probe.promote(",
    "probe.why(",
    "verify.race(",
    "ego.run(",
    "spill.slice",
  ]) {
    assert.ok(CARDS_TEXTBOOK.includes(required), `CARDS_TEXTBOOK must include ${required}`);
  }
  for (const stripped of [
    "ego.lockBaseline",
    "verify.test({ schedule:",
    "AUTOMATIC TRANSMISSION",
    "tx.trim(",
    "verify.closeout(",
    "?__jeito_probe=",
  ]) {
    assert.equal(CARDS_TEXTBOOK.includes(stripped), false, `CARDS_TEXTBOOK must omit alias/theater ${stripped}`);
  }

  // 2b. Capability allowlist checks (all read-only diagnostics allowed in read-only profile)
  const roTools = [{ name: "read" }];
  for (const op of ["probe.why", "probe.schedule", "world.trim", "world.forkPreview", "world.discriminate", "ego.lockBaseline"]) {
    assert.equal(checkBridgeOpCapability(op, roTools).ok, true, `${op} must be allowed in read-only profile`);
  }

  // 2c. QuickJS CODEMODE_PRELUDE dispatch check
  const qjsCalls = [];
  const mockTools = {
    async __jeito_rt({ op, args }) {
      qjsCalls.push({ op, args });
      return { ok: true, op, args };
    },
  };
  const savedGlobals = {
    probe: globalThis.probe,
    tx: globalThis.tx,
    ego: globalThis.ego,
    world: globalThis.world,
    verify: globalThis.verify,
  };
  delete globalThis.probe;
  delete globalThis.tx;
  delete globalThis.ego;
  delete globalThis.world;
  delete globalThis.verify;
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const runQjs = new AsyncFunction(
      "tools",
      `${CODEMODE_PRELUDE}; return (async () => {
        await probe.why({ compare: ["a + 1", "a + 2"], at: "calc.ts:2" });
        await tx.trim({ test: "npm test" });
        await tx.fork({ A: { content: "x" }, B: { content: "y" } }, { discriminate: "calc.ts::fn" });
        await tx.fork({ A: { html: "<div>A</div>" }, B: { html: "<div>B</div>" } }, { preview: { title: "Cards" } });
        await ego.lockBaseline({ url: "http://127.0.0.1:9999" });
        await verify.test({ schedule: true, command: "node --test" });
        return { ok: true };
      })();`,
    );
    await runQjs(mockTools);
    assert.deepEqual(
      qjsCalls.map((c) => c.op),
      ["probe.why", "world.trim", "world.discriminate", "world.forkPreview", "ego.lockBaseline", "verify.test"],
    );
    assert.equal(qjsCalls[1].args.testCmd, "npm test");
    assert.equal(qjsCalls[5].args.schedule, true);
  } finally {
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }

  // 2d. Real Node 24 & Python 3 end-to-end execution across Unix-socket bridge
  const work = mkdtempSync(join(tmpdir(), "jeito-fly-z5-parity-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  writeFileSync(
    join(work, "order.ts"),
    [
      "export function resolveOrderId(persistKey: string | undefined, storedOrderId: string, order: { id: string }): string {",
      "  return storedOrderId || order.id;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(work, "clean.mjs"),
    'import assert from "node:assert/strict";\nassert.equal(2 + 2, 4);\n',
    "utf8",
  );

  const trimCalls = [];
  const { adapter, makeCtx } = makeBridgeHarness(t, work, {
    "world.trim": async (args) => {
      trimCalls.push(args);
      return { ok: true, hunks: [], testCmd: args?.testCmd };
    },
  });

  // Node 24 parity: probe.why({ compare }), tx.trim, tx.fork({ discriminate }), verify.test({ schedule: true }), probe.test({ schedule: true })
  const nodeRun = await adapter.execute(
    "z5-node-1",
    {
      interpreter: "node",
      cwd: work,
      code: `
        const why = await probe.why({
          compare: ["storedOrderId || order.id", "persistKey ? storedOrderId : order.id"],
          at: "order.ts:2",
          target: "order.ts::resolveOrderId",
        });
        const trimRes = await tx.trim({ test: "node clean.mjs" });
        const disc = await tx.fork(
          {
            planA: { content: "export function resolveOrderId(persistKey, storedOrderId, order) { return storedOrderId || order.id; }" },
            planB: { content: "export function resolveOrderId(persistKey, storedOrderId, order) { return persistKey ? storedOrderId : order.id; }" },
          },
          { discriminate: "order.ts::resolveOrderId" },
        );
        const schedVerify = await verify.test({ command: process.execPath + " clean.mjs", schedule: true, schedules: 2 });
        const schedProbe = await probe.test('import assert from "node:assert/strict"; assert.equal(3 * 3, 9);', {
          schedule: true,
          schedules: 2,
        });
        return {
          whyOk: why.ok,
          whyEq: why.equivalent,
          whySummary: why.summary,
          trimCmd: trimRes.testCmd,
          discOk: disc.ok,
          discEq: disc.equivalent,
          discSummary: disc.summary,
          schedVerifyOk: schedVerify.ok,
          schedVerifyRuns: schedVerify.schedule?.schedulesRun,
          schedProbeOk: schedProbe.ok,
          schedProbeRuns: schedProbe.schedule?.schedulesRun,
        };
      `,
    },
    new AbortController().signal,
    undefined,
    makeCtx(),
  );
  const nodeJson = parseCodemodeResultJson(nodeRun);
  assert.equal(nodeJson.whyOk, true);
  assert.equal(nodeJson.whyEq, false);
  assert.match(nodeJson.whySummary, /WITNESS x\*/);
  assert.equal(nodeJson.trimCmd, "node clean.mjs");
  assert.equal(nodeJson.discOk, true);
  assert.equal(nodeJson.discEq, false);
  assert.match(nodeJson.discSummary, /WITNESS x\*/);
  assert.equal(nodeJson.schedVerifyOk, true);
  assert.ok(nodeJson.schedVerifyRuns >= 2);
  assert.equal(nodeJson.schedProbeOk, true);
  assert.ok(nodeJson.schedProbeRuns >= 2);

  // Python 3 parity: jeito.probe.why, jeito.tx.trim, jeito.tx.fork(..., discriminate=...), jeito.verify.test(schedule=True)
  const pyRun = await adapter.execute(
    "z5-py-1",
    {
      interpreter: "python3",
      cwd: work,
      code: `
import json, sys
why = jeito.probe.why({
    "compare": ["storedOrderId || order.id", "persistKey ? storedOrderId : order.id"],
    "at": "order.ts:2",
    "target": "order.ts::resolveOrderId",
})
trim_res = jeito.tx.trim({"test": "node clean.mjs"})
disc = jeito.tx.fork(
    {
        "A": {"content": "export function resolveOrderId(persistKey, storedOrderId, order) { return storedOrderId || order.id; }"},
        "B": {"content": "export function resolveOrderId(persistKey, storedOrderId, order) { return persistKey ? storedOrderId : order.id; }"},
    },
    discriminate="order.ts::resolveOrderId",
)
ver = jeito.verify.test({"command": "node clean.mjs", "schedule": True, "schedules": 2})
print(json.dumps({
    "whyOk": why.get("ok"),
    "whyEq": why.get("equivalent"),
    "trimCmd": trim_res.get("testCmd"),
    "discOk": disc.get("ok"),
    "discEq": disc.get("equivalent"),
    "verOk": ver.get("ok"),
    "verRuns": (ver.get("schedule") or {}).get("schedulesRun"),
}))
`,
    },
    new AbortController().signal,
    undefined,
    makeCtx(),
  );
  const pyJson = parseCodemodeResultJson(pyRun);
  assert.equal(pyJson.whyOk, true);
  assert.equal(pyJson.whyEq, false);
  assert.equal(pyJson.trimCmd, "node clean.mjs");
  assert.equal(pyJson.discOk, true);
  assert.equal(pyJson.discEq, false);
  assert.equal(pyJson.verOk, true);
  assert.ok(pyJson.verRuns >= 2);
  assert.equal(trimCalls.length, 2);
});

// ============================================================================
// 3. Zone 5 — Automatic Strike-2 [WHYLINE] Attachment in verify.test & probe.test
// ============================================================================
test("Zone 5: Automatic Strike-2 [WHYLINE] triggers on 2nd consecutive failure in verify.test and resets on pass", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "jeito-fly-strike2-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  // Create a real git repo where HEAD passes and working tree fails on a branch flip
  writeFileSync(
    join(repo, "gate.mjs"),
    [
      "export function compute(flag) {",
      "  if (flag) return 'ok';",
      "  return 'bad';",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(repo, "gate.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { compute } from "./gate.mjs";',
      'assert.equal(compute(true), "ok");',
    ].join("\n"),
    "utf8",
  );
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  // Break the branch in working tree
  writeFileSync(
    join(repo, "gate.mjs"),
    [
      "export function compute(flag) {",
      "  if (!flag) return 'ok';",
      "  return 'bad';",
      "}",
    ].join("\n"),
    "utf8",
  );

  const { bridge, makeCtx } = makeBridgeHarness(t, repo);
  const handler = resolveBridgeHandler(bridge, "verify.test");
  assert.ok(handler);
  const ctx = makeCtx();
  const cmd = `${JSON.stringify(process.execPath)} gate.test.mjs`;

  // Strike 1: fails, strikeCount === 1, no whyline yet
  const s1 = await handler({ command: cmd, cwd: repo }, ctx, undefined);
  assert.equal(s1.ok, false);
  assert.equal(s1.strikeCount, 1);
  assert.equal(s1.whyline, undefined);

  // Strike 2: fails again, auto-attaches [WHYLINE] causal divergence!
  const s2 = await handler({ command: cmd, cwd: repo }, ctx, undefined);
  assert.equal(s2.ok, false);
  assert.equal(s2.strikeCount, 2);
  assert.ok(s2.whyline, `Expected automatic whyline on Strike 2, got: ${JSON.stringify(s2)}`);
  assert.match(String(s2.text || s2.whylineBanner || ""), /\[WHYLINE\]/);

  // Fix working tree -> passes and resets strike counter
  writeFileSync(
    join(repo, "gate.mjs"),
    [
      "export function compute(flag) {",
      "  if (flag) return 'ok';",
      "  return 'bad';",
      "}",
    ].join("\n"),
    "utf8",
  );
  const passRes = await handler({ command: cmd, cwd: repo }, ctx, undefined);
  assert.equal(passRes.ok, true);
  assert.equal(passRes.whyline, undefined);
});

// ============================================================================
// 4. Zone 5 — tx.fork({ preview }) with REAL ego-browser renders visual strip
// ============================================================================
test("Zone 5 (REAL ego-browser): tx.fork({ planA, planB }, { preview }) renders cropped comparison PNG via visual.compare", async (t) => {
  const realBin = detectEgoBrowserBin();
  if (!realBin) {
    t.skip("ego-browser CLI not installed");
    return;
  }
  const work = mkdtempSync(join(tmpdir(), "jeito-fly-preview-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const { adapter, makeCtx } = makeBridgeHarness(t, work);
  const res = await adapter.execute(
    "z5-preview-1",
    {
      interpreter: "node",
      cwd: work,
      code: `
        const out = await tx.fork(
          {
            Compact: { html: "<div style='padding:12px;background:#eef;border-radius:12px'>Compact Card</div>", recommended: true },
            Expanded: { html: "<div style='padding:12px;background:#efe;border-radius:12px'>Expanded Card</div>" },
          },
          { preview: { title: "Layout Fork Preview" } },
        );
        return { ok: out.ok, mode: out.mode, width: out.width, height: out.height, forwarded: out.image?.forwarded };
      `,
    },
    new AbortController().signal,
    undefined,
    makeCtx(),
  );
  const parsed = parseCodemodeResultJson(res);
  assert.equal(parsed.ok, true, `Expected tx.fork preview to succeed: ${JSON.stringify(parsed)}`);
  assert.equal(parsed.mode, "cards");
  assert.ok(parsed.width > 0 && parsed.height > 0);
  assert.equal(parsed.forwarded, true);
  assert.ok(
    (res.content ?? []).some((b) => b?.type === "image" && typeof b.data === "string" && b.data.length > 100),
    "Expected forwarded inline image block in codemode response",
  );
});

// ============================================================================
// 5. TOCTOU Fix #2 Regression: recordNotebookCell sidecar write under lock + 60s reaper guard
// ============================================================================
test("TOCTOU Fix #2: CodemodeSharedStore.recordNotebookCell writes sidecars inside lock and never reaps fresh sibling sidecars (<60s)", () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-nb-sidecar-lock-"));
  try {
    const store = new CodemodeSharedStore(dir);
    const bigPayload = "X".repeat(80 * 1024);
    store.recordNotebookCell({
      cellId: "cm-1",
      projectRoot: dir,
      startedAt: Date.now() - 10,
      completedAt: Date.now(),
      rawVars: { bigA: bigPayload },
    });
    // Simulate a freshly written sibling sidecar file created <1s ago before sibling commits cm-store.json
    const sDir = join(dir, "nb-sidecars");
    const freshSibling = join(sDir, "cm-sibling-bigB-12345678.json");
    writeFileSync(freshSibling, JSON.stringify("fresh-sibling"), { encoding: "utf8", mode: 0o600 });

    // Record another cell — must NOT unlink freshSibling (<60s old)
    store.recordNotebookCell({
      cellId: "cm-2",
      projectRoot: dir,
      startedAt: Date.now(),
      completedAt: Date.now() + 1,
      rawVars: { small: 42 },
    });
    assert.equal(existsSync(freshSibling), true, "Fresh sibling sidecar (<60s old) must not be reaped");
    assert.equal(JSON.parse(readFileSync(freshSibling, "utf8")), "fresh-sibling");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Adversarial Chronos Gate: recordNotebookCell (actors:2) & Clean Multi-Test node --test
// ============================================================================
test("Chronos gate: recordNotebookCell (nb-sidecars) passes actors:2 with 0 LOST_UPDATE_TOCTOU & clean multi-test node --test has 0 timer flakes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-fly-chronos-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 6a. Concurrent recordNotebookCell with >64KB sidecars under actors:2 + toctou fault injection
  mkdirSync(join(dir, "nb-state"), { recursive: true });
  const storeUrl = pathToFileURL(join(SHELL_DIR, "codemode-store.ts")).href;
  writeFileSync(
    join(dir, "nb-concurrent.mjs"),
    `
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CodemodeSharedStore } from ${JSON.stringify(storeUrl)};
const actor = (process.env.JEITO_CHRONOS_ACTOR_ID || "a1").replace(/[^a-zA-Z0-9]/g, "_");
const stateDir = join(process.cwd(), "nb-state");
const store = new CodemodeSharedStore(stateDir);
const big = (actor + ":").repeat(20000);
store.recordNotebookCell({
  cellId: "cm-" + actor + "-1",
  projectRoot: process.cwd(),
  startedAt: Date.now() - 5,
  completedAt: Date.now(),
  rawVars: { ["big_" + actor]: big, ok: true },
});
const mine = store.getNotebookCells().filter((c) => c.cellId === "cm-" + actor + "-1");
if (mine.length !== 1) throw new Error("LOST_NOTEBOOK_CELL:" + actor);
const sc = mine[0].vars["big_" + actor];
if (sc?.kind !== "sidecar" || !existsSync(join(stateDir, "nb-sidecars", sc.file))) {
  throw new Error("MISSING_SIDECAR:" + actor);
}
`,
    "utf8",
  );
  const nbRes = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} --experimental-strip-types nb-concurrent.mjs`,
    cwd: dir,
    schedules: 6,
    actors: 2,
    faults: ["toctou"],
    perScheduleTimeoutMs: 5000,
    timeoutMs: 12000,
  });
  assert.equal(nbRes.ok, true, `Expected recordNotebookCell actors:2 to pass with 0 violations, got:\n${nbRes.text}`);
  assert.equal(nbRes.violations.filter((v) => v.kind === "LOST_UPDATE_TOCTOU").length, 0);

  // 6b. Clean multi-test node --test file under PCT d=3 has 0 false-positive timer flakes
  writeFileSync(
    join(dir, "clean-multi.test.mjs"),
    `
import test from "node:test";
import assert from "node:assert/strict";
test("sync", () => { assert.equal(1 + 1, 2); });
test("timer", async () => { await new Promise((r) => setTimeout(r, 2)); assert.ok(true); });
test("immediate + subtests", async (st) => {
  const out = [];
  await st.test("a", async () => { await new Promise((r) => setImmediate(r)); out.push("a"); });
  await st.test("b", async () => { await new Promise((r) => setTimeout(r, 1)); out.push("b"); });
  assert.deepEqual(out, ["a", "b"]);
});
`,
    "utf8",
  );
  const cleanNodeTest = await runChronosSchedule({
    cmd: `${JSON.stringify(process.execPath)} --no-warnings --test clean-multi.test.mjs`,
    cwd: dir,
    schedules: 12,
    actors: 1,
    perScheduleTimeoutMs: 5000,
    timeoutMs: 12000,
  });
  assert.equal(cleanNodeTest.ok, true, `Expected 0 false-positive timer flakes on clean multi-test node --test, got:\n${cleanNodeTest.text}`);
  assert.equal(cleanNodeTest.violations.length, 0);
});
