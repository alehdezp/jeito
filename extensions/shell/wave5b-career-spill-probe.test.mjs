import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { createCodemodeAdapter, registerShellBridgeOps, USED_PATCH_DIRECTIVE_SYM } from "./codemode-adapter.ts";
import { EvidenceStore } from "./codemode-evidence.ts";
import { getEgoState, runEgoAct, runEgoSnapshot, runEgoTabEval, runEgoTabGoto } from "./codemode-ego.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { chooseProbeFilename, compactProbeStderr, runProbeTest } from "./codemode-probe.ts";
import { CodemodeSharedStore, resolveCodemodeStateDir } from "./codemode-store.ts";
import { formatV8ReplResult } from "./codemode-v8-host.ts";
import { discoverWorkspaceLibs, formatWorkspaceLibsHint } from "./codemode-ws-libs.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";
import { ShellSession } from "./shell-session.ts";
import { V8ReplClient } from "./v8-repl-client.ts";

const fakeExtRoot = mkdtempSync(join(tmpdir(), "jeito-wave5b-runtime-"));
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

async function loadRealQuickJsNative() {
  try {
    const globalPiIndex = join(
      dirname(dirname(process.execPath)),
      "lib",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "index.js",
    );
    const piSdk = existsSync(globalPiIndex)
      ? await import(pathToFileURL(globalPiIndex).href)
      : await import("@earendil-works/pi-coding-agent");
    if (typeof piSdk?.createCodemodeExtension !== "function") return null;
    let captured;
    piSdk.createCodemodeExtension()({
      registerTool(def) { captured = def; },
      on() {},
      registerCommand() {},
      getThinkingLevel() { return "medium"; },
      getAllTools() { return []; },
      getPendingNamespaces() { return []; },
      getSettings() { return { codemode: { mode: "on" } }; },
    });
    return captured ?? null;
  } catch {
    return null;
  }
}

function makeFakeRetainCtx(cwd, sid, extra = {}) {
  const readCalls = [];
  return {
    cwd,
    toolCallId: `tc-${Math.random().toString(36).slice(2, 8)}`,
    sessionManager: { getSessionId: () => sid, getBranch: () => [] },
    modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
    tools: [{ name: "read" }, { name: "edit" }, { name: "write" }, { name: "bash" }, { name: "refs" }, { name: "grep" }],
    readCalls,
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
        readCalls.push(args);
        const rel = String(args?.path ?? "").split(":")[0];
        const abs = join(cwd, rel);
        const raw = existsSync(abs) ? readFileSync(abs, "utf8") : "";
        const norm = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[ \t\r]+(?=\n|$)/g, "");
        const hash = createHash("sha256").update(norm).digest("hex").slice(0, 8).toUpperCase();
        return {
          result: {
            content: [{ type: "text", text: `[${rel}#${hash}]\n1: ${raw.split("\n")[0] ?? ""}` }],
            structuredContent: { ok: true, path: rel, hash, rawText: raw },
          },
          isError: false,
        };
      }
      return { result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }, isError: false };
    },
    ...extra,
  };
}

function makeFakeEgoDomBin(dir) {
  const statePath = join(dir, "ego-dom-state.json");
  const binPath = join(dir, "fake-ego-dom.mjs");
  const script = `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const STATE_PATH = ${JSON.stringify(statePath)};
function loadState() {
  if (existsSync(STATE_PATH)) { try { return JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch {} }
  return { spaceId: 909, nextIdx: 2, pages: { p1: { label: "p1", url: "https://default.local/", title: "Default", clicks: [] } } };
}
function saveState(s) { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }
const st = loadState();
const makePage = (rec) => {
  const listeners = new Map();
  const emit = (ev, payload) => { for (const fn of (listeners.get(ev) || [])) fn(payload); };
  const slots = rec.url.includes("calendly") ? ["Tue Dec 8 10:00", "Wed Dec 9 14:00"] : ["Default Btn"];
  const makeDom = () => {
    const btns = slots.map((txt, i) => {
      const attrs = new Map([["id", "slot-" + i], ["class", "slot"]]);
      if (rec.assignedRefs && rec.assignedRefs["slot-" + i]) attrs.set("data-jeito-ref", rec.assignedRefs["slot-" + i]);
      return {
        tagName: "BUTTON",
        id: "slot-" + i,
        innerText: txt,
        textContent: txt,
        isConnected: true,
        offsetParent: {},
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => {
          attrs.set(k, String(v));
          if (k === "data-jeito-ref") { rec.assignedRefs = { ...(rec.assignedRefs || {}), ["slot-" + i]: String(v) }; saveState(st); }
        },
        getBoundingClientRect: () => ({ x: 10, y: 20 + i * 40, top: 20 + i * 40, left: 10, right: 180, bottom: 50 + i * 40, width: 170, height: 30 }),
        click: () => { rec.clicks.push(txt); saveState(st); },
        scrollIntoView: () => {},
      };
    });
    const document = {
      title: rec.url.includes("calendly") ? "Calendly Slots" : "Default Page",
      body: { innerText: slots.join("\\n"), textContent: slots.join("\\n"), style: [] },
      documentElement: { style: [], clientWidth: 1280, clientHeight: 800, scrollWidth: 1280, scrollHeight: 800 },
      styleSheets: [],
      activeElement: null,
      querySelectorAll: (sel) => (sel.includes(".slot") || sel.includes("button") || sel === "*") ? btns : [],
      querySelector: (sel) => {
        const m = /data-jeito-ref="([^"]+)"/.exec(sel);
        if (m) return btns.find((e) => e.getAttribute("data-jeito-ref") === m[1]) || null;
        return btns[0] || null;
      },
    };
    const window = {
      location: { href: rec.url },
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", position: "static", width: "170px", height: "30px", getPropertyValue: () => "" }),
    };
    return { document, window };
  };
  return {
    label: rec.label,
    on: (ev, fn) => { const arr = listeners.get(ev) || []; arr.push(fn); listeners.set(ev, arr); },
    url: async () => rec.url,
    title: async () => rec.url.includes("calendly") ? "Calendly Slots" : "Default Page",
    goto: async (u) => {
      rec.url = String(u);
      rec.assignedRefs = {};
      saveState(st);
      // Emit noisy /favicon.ico 404 + console error that MUST be stripped,
      // and a real /api/broken 404 only when URL contains "with-api-404".
      emit("response", { status: () => 404, url: () => "http://127.0.0.1:18491/favicon.ico", request: () => ({ method: () => "GET" }) });
      emit("console", { type: () => "error", text: () => "Failed to load resource: the server responded with a status of 404 (Not Found)", location: () => ({ url: "http://127.0.0.1:18491/favicon.ico" }) });
      if (rec.url.includes("with-api-404")) {
        emit("response", { status: () => 404, url: () => "http://127.0.0.1:18491/api/broken", request: () => ({ method: () => "GET" }) });
      }
    },
    evaluate: async (fn, arg) => {
      const { document, window } = makeDom();
      const prevDoc = globalThis.document;
      const prevWin = globalThis.window;
      globalThis.document = document;
      globalThis.window = window;
      try { return await fn(arg); }
      finally { globalThis.document = prevDoc; globalThis.window = prevWin; }
    },
  };
};
const taskObj = {
  spaceId: st.spaceId,
  pages: async () => Object.values(st.pages).map((p) => ({ label: p.label })),
  page: (label) => {
    const rec = st.pages[label];
    if (!rec) throw new Error("Unknown page: " + label);
    return makePage(rec);
  },
  newPage: async () => {
    const lbl = "p" + st.nextIdx++;
    st.pages[lbl] = { label: lbl, url: "about:blank", title: "", clicks: [] };
    saveState(st);
    return makePage(st.pages[lbl]);
  },
};
let stdinCode = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdinCode += chunk;
const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
await new AsyncFn("listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", stdinCode)(
  async () => [{ id: st.spaceId, spaceId: st.spaceId, name: "jeito-codemode-task", ownership: "agent" }],
  async () => taskObj,
  async () => taskObj,
  async () => taskObj,
);
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return { binPath, statePath };
}

test("1. True synchronous ws.<stem> via pre-eval preload + root '.' excluded from SCAN_DIRS", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-w5b-sync-ws-"));
  mkdirSync(join(work, "apply"), { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Temporary root file ./broken.ts MUST NOT pollute workspace libs discovery
  writeFileSync(join(work, "broken.ts"), `export const NOISE = 1; console.log("boom");\n`);
  writeFileSync(
    join(work, "apply", "policy.mjs"),
    [
      `export function isLateNightSlot(isoTime) {`,
      `  const m = /T(\\d{2}):/.exec(String(isoTime));`,
      `  const hour = m ? Number(m[1]) : 12;`,
      `  return hour >= 21 || hour < 7;`,
      `}`,
      `export async function fetchPolicyVersion() { return "v5b"; }`,
    ].join("\n") + "\n",
  );

  const disc = discoverWorkspaceLibs(work);
  assert.equal(disc.candidates.some((c) => c.stem === "broken"), false, "root '.' files must NOT be scanned by ws.*");
  assert.equal(disc.safeLibs.some((c) => c.stem === "policy"), true);
  const hint = formatWorkspaceLibsHint(work);
  assert.equal(hint?.includes("broken"), false);

  // Cold V8 worker: synchronous ws.policy.isLateNightSlot(x) inside .filter() MUST return real boolean on Turn 1!
  const repl = new V8ReplClient({ cwd: work, sessionDir: join(work, ".state") });
  t.after(() => repl.dispose().catch(() => {}));

  const r1 = await repl.eval(
    [
      `const slots = [`,
      `  { company: "Stripe", at: "2026-12-04T11:00:00+01:00" },`,
      `  { company: "X-Team", at: "2026-12-04T23:00:00+01:00" },`,
      `  { company: "Vercel", at: "2026-12-08T09:00:00+01:00" },`,
      `];`,
      `const late = slots.filter((s) => ws.policy.isLateNightSlot(s.at));`,
      `const flagType = typeof ws.policy.isLateNightSlot(slots[0].at);`,
      `const ver = await ws.policy.fetchPolicyVersion();`,
      `return { lateCompanies: late.map((x) => x.company), flagType, ver };`,
    ].join("\n"),
  );
  assert.equal(r1.ok, true, r1.error);
  assert.deepEqual(r1.value.lateCompanies, ["X-Team"], "sync ws.policy export must NOT return a truthy Promise");
  assert.equal(r1.value.flagType, "boolean");
  assert.equal(r1.value.ver, "v5b");
});

test("2. Browser-DOM ego.tab(name).eval(fnOrExpr) + tab.run(nodeCode) + active tab sync + lean receipts + favicon 404 strip", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-w5b-ego-dom-"));
  const store = new CodemodeSharedStore(join(work, "store"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const { binPath, statePath } = makeFakeEgoDomBin(work);

  // 2a. goto updates state.pageLabel, strips duplicate value & /favicon.ico 404
  const nav = await runEgoTabGoto("calendly", "https://calendly.example/x-team", { bin: binPath, cwd: work }, store);
  assert.equal(nav.ok, true, nav.error);
  assert.equal(nav.tab, "calendly");
  assert.equal(nav.value, undefined, "goto receipt must omit duplicate .value echo");
  assert.equal(nav.failedRequests.length, 0, "/favicon.ico 404 must be stripped from failedRequests");
  assert.equal(nav.consoleErrors.length, 0, "/favicon.ico console error must be stripped");
  assert.equal(getEgoState(store).pageLabel, "calendly", "ego.tab must sync state.pageLabel");

  // 2b. Real API 404 is STILL reported (only /favicon.ico is filtered!)
  const navApi404 = await runEgoTabGoto("calendly", "https://calendly.example/x-team?with-api-404=1", { bin: binPath, cwd: work }, store);
  assert.equal(navApi404.ok, true);
  assert.equal(navApi404.failedRequests.some((r) => r.url?.includes("/api/broken")), true, "real API 404 must NOT be suppressed");

  // 2c. snapshot omits duplicate .value and keeps .refs non-enumerable in JSON receipts
  const snap = await runEgoSnapshot({ page: "calendly", bin: binPath, cwd: work }, store);
  assert.equal(snap.ok, true);
  assert.equal(snap.value, undefined, "snapshot receipt must omit duplicate .value copy");
  const snapJson = JSON.parse(JSON.stringify(snap));
  assert.equal("refs" in snapJson, false, "snapshot JSON receipt must omit duplicate enumerable refs map");
  assert.equal(snap.refs["@e1"]?.text, "Tue Dec 8 10:00", "in-process snap.refs remains accessible");

  // 2d. Unscoped ego.act("@e1", "click") follows state.pageLabel ("calendly")!
  const act = await runEgoAct("@e1", "click", { bin: binPath, cwd: work }, store);
  assert.equal(act.ok, true, act.error);
  const rawSt = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(rawSt.pages[nav.pageLabel].clicks, ["Tue Dec 8 10:00"], "unscoped ego.act must click the active tab");

  // 2e. runEgoTabEval runs browser DOM (both string body and function), while auto-routing `await page.` to Node Playwright
  const domStr = await runEgoTabEval(
    "calendly",
    "return Array.from(document.querySelectorAll('.slot')).map(el => el.textContent.trim());",
    { bin: binPath, cwd: work },
    store,
  );
  assert.equal(domStr.ok, true, domStr.error);
  assert.deepEqual(domStr.value, ["Tue Dec 8 10:00", "Wed Dec 9 14:00"]);

  const domFn = await runEgoTabEval(
    "calendly",
    "() => ({ title: document.title, count: document.querySelectorAll('.slot').length })",
    { isFn: true, bin: binPath, cwd: work },
    store,
  );
  assert.equal(domFn.ok, true, domFn.error);
  assert.deepEqual(domFn.value, { title: "Calendly Slots", count: 2 });

  const nodeAuto = await runEgoTabEval(
    "calendly",
    "return { nodeTitle: await page.title() };",
    { bin: binPath, cwd: work },
    store,
  );
  assert.equal(nodeAuto.ok, true, nodeAuto.error);
  assert.deepEqual(nodeAuto.value, { nodeTitle: "Calendly Slots" });

  // 2f. End-to-end V8 REPL tab.eval(fn) & tab.run(nodeCode)
  const realNative = await loadRealQuickJsNative();
  assert.ok(realNative);
  const prevEgoBin = process.env.JEITO_EGO_BIN;
  process.env.JEITO_EGO_BIN = binPath;
  const sid = `w5b-ego-${Date.now()}`;
  const session = new ShellSession({ appendEntry() {} }, { root: fakeRuntime.root, binary: fakeRuntime.binary });
  session.setSessionId(sid);
  t.after(async () => {
    if (prevEgoBin === undefined) delete process.env.JEITO_EGO_BIN;
    else process.env.JEITO_EGO_BIN = prevEgoBin;
    await session.dispose().catch(() => {});
    rmSync(resolveCodemodeStateDir({ sessionId: sid }), { recursive: true, force: true });
  });
  registerShellBridgeOps({ session, fallbackSessionKey: sid });
  const adapter = createCodemodeAdapter(realNative, session, { sessionKey: sid, defaultInterpreter: "v8", foregroundWaitSeconds: 30 });
  const v8Res = await adapter.execute(
    "ego-v8",
    {
      interpreter: "v8",
      code: [
        `const cal = ego.tab("calendly");`,
        `await cal.goto("https://calendly.example/slots");`,
        `const fromFn = await cal.eval(() => document.title);`,
        `const fromStr = await cal.eval("return Array.from(document.querySelectorAll('.slot')).map(x => x.textContent);");`,
        `const fromRun = await cal.run("return await page.title();");`,
        `return { fromFn: fromFn.value, fromStr: fromStr.value, fromRun: fromRun.value };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work, sid),
  );
  assert.notEqual(v8Res.isError, true, v8Res.content.map((b) => b.text).join("\n"));
  assert.deepEqual(v8Res.structuredContent.value, {
    fromFn: "Calendly Slots",
    fromStr: ["Tue Dec 8 10:00", "Wed Dec 9 14:00"],
    fromRun: "Calendly Slots",
  });
});

test("3. First-class atomic fs.updateJson preserves formatting, seeds SnapshotStore #HASH, and enforces read-only profiles", async (t) => {
  const realNative = await loadRealQuickJsNative();
  assert.ok(realNative);
  const work = mkdtempSync(join(tmpdir(), "jeito-w5b-updatejson-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const hubPath = join(work, "hub-data.json");
  const initialJson = JSON.stringify({ meta: { rev: 1 }, interviews: [{ company: "X-Team", slot: "23:00" }] }, null, 4) + "\n";
  writeFileSync(hubPath, initialJson, "utf8");

  // 3a. Capability check denies fs.writeJsonAtomic in read-only subagent profile
  assert.equal(checkBridgeOpCapability("fs.writeJsonAtomic", [{ name: "read" }, { name: "grep" }]).ok, false);
  assert.equal(checkBridgeOpCapability("fs.writeJsonAtomic", [{ name: "read" }, { name: "edit" }]).ok, true);

  // 3b. Read-only V8 worker refuses fs.updateJson directly
  const roRepl = new V8ReplClient({ cwd: work, sessionDir: join(work, ".ro-state"), readOnly: true });
  t.after(() => roRepl.dispose().catch(() => {}));
  const roRes = await roRepl.eval(`return await fs.updateJson("hub-data.json", (d) => { d.meta.rev = 99; });`);
  assert.equal(roRes.ok, false);
  assert.match(roRes.error ?? "", /read-only/i);

  // 3c. Live V8 REPL fs.updateJson: in-place mutation, 4-space indent + trailing newline preserved, SnapshotStore seeded!
  const sid = `w5b-ujson-${Date.now()}`;
  const session = new ShellSession({ appendEntry() {} }, { root: fakeRuntime.root, binary: fakeRuntime.binary });
  session.setSessionId(sid);
  t.after(async () => {
    await session.dispose().catch(() => {});
    rmSync(resolveCodemodeStateDir({ sessionId: sid }), { recursive: true, force: true });
  });
  registerShellBridgeOps({ session, fallbackSessionKey: sid });
  const adapter = createCodemodeAdapter(realNative, session, { sessionKey: sid, defaultInterpreter: "v8", foregroundWaitSeconds: 30 });
  const ctx = makeFakeRetainCtx(work, sid);

  const res = await adapter.execute(
    "ujson-1",
    {
      interpreter: "v8",
      code: [
        `const r1 = await fs.updateJson("hub-data.json", (doc) => {`,
        `  doc.meta.rev = 2;`,
        `  doc.interviews[0].slot = "10:00";`,
        `});`,
        `return r1;`,
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(res.isError, true, res.content.map((b) => b.text).join("\n"));
  const out = res.structuredContent.value;
  assert.equal(out.ok, true);
  assert.equal(out.path, "hub-data.json");
  assert.match(out.hash, /^[0-9A-F]{8}$/);
  assert.deepEqual(out.updatedKeys.sort(), ["interviews", "meta"]);
  assert.equal(ctx.readCalls.some((c) => String(c?.path ?? "").startsWith("hub-data.json:")), true, "fs.updateJson must seed SnapshotStore via read()");

  const diskAfter = readFileSync(hubPath, "utf8");
  assert.ok(diskAfter.includes('\n    "meta": {'), "original 4-space indentation must be preserved");
  assert.ok(diskAfter.endsWith("\n"), "original trailing newline must be preserved");
  assert.equal(JSON.parse(diskAfter).interviews[0].slot, "10:00");

  // 3d. Returning a new root object also works in interpreter: "node"
  const nodeRes = await adapter.execute(
    "ujson-node",
    {
      interpreter: "node",
      code: `return await fs.updateJson("hub-data.json", (doc) => ({ ...doc, meta: { rev: 3 } }));`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map((b) => b.text).join("\n"));
  assert.equal(JSON.parse(readFileSync(hubPath, "utf8")).meta.rev, 3);
});

test("4. Cross-resume JSON-safe V8 [heap:] hydration survives worker restart and emits 1 calm notice", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-w5b-heap-"));
  const sessDir = join(work, ".v8-session");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Session Turn 1: populate data bindings + function + secret name
  const w1 = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  const r1 = await w1.eval(
    [
      `const calEvents = [{ id: "e1", title: "Vercel" }, { id: "e2", title: "X-Team" }];`,
      `const interviews = ["Stripe", "X-Team"];`,
      `const helperFn = (x) => x * 2;`,
      `const apiSecretToken = "sk-live-secret-999999999999";`,
      `return { count: calEvents.length, helper: helperFn(2) };`,
    ].join("\n"),
  );
  assert.equal(r1.ok, true, r1.error);
  await w1.dispose();

  const snapPath = join(sessDir, "v8-heap-snapshot.json");
  assert.equal(existsSync(snapPath), true, "v8-heap-snapshot.json must be written to sessionDir");
  const snapRaw = readFileSync(snapPath, "utf8");
  assert.equal(snapRaw.includes("apiSecretToken"), false, "sensitive key names must NOT be persisted");
  assert.equal(snapRaw.includes("sk-live-secret"), false, "secret values must NEVER be persisted");
  assert.equal(snapRaw.includes("helperFn"), false, "functions must NOT be persisted");

  // Session Turn 2 after `--session` resume: fresh V8 worker boots with same sessionDir!
  const w2 = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(() => w2.dispose().catch(() => {}));
  const r2 = await w2.eval(`return { events: calEvents.map((e) => e.title), interviews, hasFn: typeof helperFn };`);
  assert.equal(r2.ok, true, r2.error);
  assert.deepEqual(r2.value, { events: ["Vercel", "X-Team"], interviews: ["Stripe", "X-Team"], hasFn: "undefined" });
  assert.deepEqual(r2.heapHydratedNames?.sort(), ["calEvents", "interviews"]);

  const evStore = new EvidenceStore(join(work, ".ev"));
  const formatted = formatV8ReplResult(r2, { evidenceStore: evStore, cellId: "cm-2" });
  const txt = formatted.content.map((b) => b.text).join("\n");
  assert.match(txt, /\[heap hydrated: .*calEvents.*\]/);

  // Turn 3 on same worker: calm hydration notice MUST NOT repeat!
  const r3 = await w2.eval(`return calEvents.length;`);
  assert.equal(r3.ok, true);
  assert.equal(r3.heapHydratedNames, undefined);
});

test("5. String-leaf spill.slice / spill.search / spill.get({ raw }) + throwing [Symbol.toPrimitive] across V8 IPC", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-w5b-spill-"));
  const evStore = new EvidenceStore(join(work, ".ev"));
  t.after(() => {
    evStore.close();
    rmSync(work, { recursive: true, force: true });
  });

  // Construct 50KB 600-line command frame `{ exitCode: 1, output: "..." }`
  const outputLines = Array.from({ length: 600 }, (_, i) => {
    const ln = i + 1;
    if (ln === 342) return `FAIL src/workbench/OptionSwitcher.tsx:142 — NEEDLE_ASSERTION_BOOM expected false got true`;
    return `line ${String(ln).padStart(3, "0")} ${"x".repeat(75)}`;
  });
  const bigOutput = outputLines.join("\n");
  assert.ok(Buffer.byteLength(bigOutput, "utf8") > 45_000);
  const putMeta = evStore.put({ exitCode: 1, output: bigOutput }, { label: "vitest output" });
  const evId = putMeta.id;

  // 5a. spill.slice(id, "output", 340, 345) splits UNESCAPED string into real lines 340..345!
  const sliced = await evStore.slice(evId, "output", 340, 345);
  assert.equal(sliced.startLine, 340);
  assert.equal(sliced.endLine, 345);
  assert.equal(sliced.totalLines, 600);
  assert.match(sliced.text, /^340: line 340/m);
  assert.match(sliced.text, /^342: FAIL src\/workbench\/OptionSwitcher\.tsx:142 — NEEDLE_ASSERTION_BOOM/m);

  // 5b. spill.search(id, "NEEDLE_ASSERTION_BOOM", { field: "output" }) AND default spill.search(id, "NEEDLE_ASSERTION_BOOM") return real line 342!
  const sExplicit = await evStore.search(evId, "NEEDLE_ASSERTION_BOOM", { field: "output" });
  assert.equal(sExplicit.totalMatches, 1);
  assert.equal(sExplicit.matches[0].line, 342);
  assert.equal(sExplicit.field, "output");

  const sDefault = await evStore.search(evId, "NEEDLE_ASSERTION_BOOM");
  assert.equal(sDefault.totalMatches, 1);
  assert.equal(sDefault.matches[0].line, 342);
  assert.equal(sDefault.field, "output");

  // 5c. spill.get(id, "output") returns truncation envelope whose String() THROWS instead of "[object Object]"!
  const trunc = evStore.get(evId, "output");
  assert.equal(trunc.truncated, true);
  assert.throws(
    () => String(trunc.value),
    /Spilled string 'output' is .* — use spill\.slice\(.*\) or spill\.search\(.*\) instead of String\(spill\.get\(\.\.\.\)\)/,
  );
  // JSON.stringify stays safe (never triggers Symbol.toPrimitive)
  assert.doesNotThrow(() => JSON.stringify(trunc.value));

  // 5d. spill.get(id, "output", { raw: true }) and { maxBytes: 100_000 } return the actual unescaped string!
  const rawGet = evStore.get(evId, "output", { raw: true });
  assert.equal(rawGet.truncated, undefined);
  assert.equal(rawGet.value, bigOutput);
  const boundedGet = evStore.get(evId, "output", { maxBytes: 100_000 });
  assert.equal(boundedGet.value, bigOutput);

  // 5e. Across real V8 REPL IPC: String(await spill.get(evId, "output")) ALSO throws!
  const realNative = await loadRealQuickJsNative();
  assert.ok(realNative);
  const sid = `w5b-spill-ipc-${Date.now()}`;
  const session = new ShellSession({ appendEntry() {} }, { root: fakeRuntime.root, binary: fakeRuntime.binary });
  session.setSessionId(sid);
  t.after(async () => {
    await session.dispose().catch(() => {});
    rmSync(resolveCodemodeStateDir({ sessionId: sid }), { recursive: true, force: true });
  });
  registerShellBridgeOps({ session, fallbackSessionKey: sid });
  const adapter = createCodemodeAdapter(realNative, session, { sessionKey: sid, defaultInterpreter: "v8", foregroundWaitSeconds: 30 });
  const ctx = makeFakeRetainCtx(work, sid);

  const ipcRes = await adapter.execute(
    "spill-ipc",
    {
      interpreter: "v8",
      code: [
        `const big = Array.from({ length: 500 }, (_, i) => (i === 250 ? "BOOM_LINE_251" : "row_" + i + "_" + "z".repeat(80))).join("\\n");`,
        `const meta = await spill.put({ exitCode: 1, output: big }, "test-cmd");`,
        `const hit = await spill.search(meta.id, "BOOM_LINE_251");`,
        `const sl = await spill.slice(meta.id, "output", 250, 252);`,
        `const env = await spill.get(meta.id, "output");`,
        `let coerceErr = "";`,
        `try { String(env); } catch (e) { coerceErr = e.message; }`,
        `const full = await spill.get(meta.id, "output", { raw: true });`,
        `return { hitLine: hit.matches[0]?.line, slTotal: sl.totalLines, slHasBoom: sl.text.includes("251: BOOM_LINE_251"), coerceErr, fullLen: full.length };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(ipcRes.isError, true, ipcRes.content.map((b) => b.text).join("\n"));
  const v = ipcRes.structuredContent.value;
  assert.equal(v.hitLine, 251);
  assert.equal(v.slTotal, 500);
  assert.equal(v.slHasBoom, true);
  assert.match(v.coerceErr, /Spilled string 'output' is .* instead of String\(spill\.get\(\.\.\.\)\)/);
  assert.ok(v.fullLen > 40_000);
});

test("6. probe.test compound suffixes, { path, baseDiff }, Python stdlib unittest fallback, and stdout/stderr act() capping", async (t) => {
  // 6a. Compound suffix inheritance
  assert.match(chooseProbeFilename("vitest", "frontend/src/studio.browser.test.tsx"), /^__jeito_probe_[0-9a-f]+\.browser\.test\.tsx$/);
  assert.match(chooseProbeFilename("vitest", "src/checkout.integration.test.ts"), /^__jeito_probe_[0-9a-f]+\.integration\.test\.ts$/);
  assert.match(chooseProbeFilename("vitest", "e2e/flow.e2e.test.ts"), /^__jeito_probe_[0-9a-f]+\.e2e\.test\.ts$/);
  assert.match(chooseProbeFilename("vitest", "src/Card.test.tsx"), /^__jeito_probe_[0-9a-f]+\.test\.tsx$/);
  assert.match(chooseProbeFilename("unittest", "tests/test_delivery.py"), /^test__jeito_probe_[0-9a-f]+\.py$/);

  // 6b. React act() stderr capping
  const noisyStderr = Array.from({ length: 40 }, (_, i) =>
    `Warning: An update to Component${i} inside a test was not wrapped in act(...).\n    at Component${i} (src/App.tsx:${i + 1})\n    at renderWithHooks`,
  ).join("\n") + "\nREAL_STDERR_LINE: keep me";
  const compacted = compactProbeStderr(noisyStderr);
  assert.match(compacted, /\[39 repeated React act\(\) warning\(s\) suppressed\]/);
  assert.match(compacted, /REAL_STDERR_LINE: keep me/);

  // 6c. Real git Python repo: existing file `{ path: "tests/test_delivery.py", baseDiff: true }` via stdlib unittest!
  const repo = mkdtempSync(join(tmpdir(), "jeito-w5b-py-probe-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, "engine"), { recursive: true });
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "engine", "__init__.py"), "");
  writeFileSync(join(repo, "engine", "poller.py"), `def next_batch(cursor, events):\n    return [e for e in events if e > cursor]\n`);
  writeFileSync(
    join(repo, "tests", "test_delivery.py"),
    [
      `import unittest`,
      `from engine.poller import next_batch`,
      `class TestDelivery(unittest.TestCase):`,
      `    def test_basic(self):`,
      `        self.assertEqual(next_batch(1, [1, 2, 3]), [2, 3])`,
    ].join("\n") + "\n",
  );
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

  // Fix poller.py to also include due retries <= cursor, and update tests/test_delivery.py with regression test
  writeFileSync(
    join(repo, "engine", "poller.py"),
    `def next_batch(cursor, events, due_retries=()):\n    return list(due_retries) + [e for e in events if e > cursor]\n`,
  );
  writeFileSync(
    join(repo, "tests", "test_delivery.py"),
    [
      `import unittest`,
      `from engine.poller import next_batch`,
      `class TestDelivery(unittest.TestCase):`,
      `    def test_basic(self):`,
      `        self.assertEqual(next_batch(1, [1, 2, 3]), [2, 3])`,
      `    def test_due_retries_below_cursor(self):`,
      `        self.assertEqual(next_batch(5, [6], due_retries=[2]), [2, 6])`,
    ].join("\n") + "\n",
  );

  const probeRes = await runProbeTest({ path: "tests/test_delivery.py", baseDiff: true, cwd: repo });
  assert.equal(probeRes.ok, true, probeRes.error || probeRes.output);
  assert.ok(probeRes.runner === "unittest" || probeRes.runner === "pytest", `unexpected runner: ${probeRes.runner}`);
  assert.equal(probeRes.probeFile, "tests/test_delivery.py");
  assert.equal(probeRes.worktreePassed, true);
  assert.equal(probeRes.basePassed, false, "new regression test must fail on HEAD poller.py");
  assert.equal(probeRes.discriminating, true);
  assert.equal(probeRes.transition, "HEAD_FAIL -> WORKTREE_PASS");
  assert.equal(typeof probeRes.worktree.stdout, "string");
});

test("7. Excluded-tool filtering (omit grep from codemode globals & description) + fs.exists on symlinked node_modules + USED_PATCH_DIRECTIVE_SYM", async (t) => {
  const realNative = await loadRealQuickJsNative();
  assert.ok(realNative);
  const work = mkdtempSync(join(tmpdir(), "jeito-w5b-excl-nm-"));
  const extStore = mkdtempSync(join(tmpdir(), "jeito-w5b-extnm-"));
  mkdirSync(join(extStore, "nuqs"), { recursive: true });
  writeFileSync(join(extStore, "nuqs", "package.json"), JSON.stringify({ name: "nuqs", version: "2.0.0" }));
  mkdirSync(join(work, "frontend"), { recursive: true });
  symlinkSync(extStore, join(work, "frontend", "node_modules"));
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(extStore, { recursive: true, force: true });
  });

  const sid = `w5b-excl-${Date.now()}`;
  const session = new ShellSession({ appendEntry() {} }, { root: fakeRuntime.root, binary: fakeRuntime.binary });
  session.setSessionId(sid);
  t.after(async () => {
    await session.dispose().catch(() => {});
    rmSync(resolveCodemodeStateDir({ sessionId: sid }), { recursive: true, force: true });
  });
  registerShellBridgeOps({ session, fallbackSessionKey: sid });
  const adapter = createCodemodeAdapter(realNative, session, {
    sessionKey: sid,
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
    getRegisteredTools: () => [{ name: "read" }, { name: "grep" }, { name: "refs" }, { name: "find" }, { name: "ls" }],
    getActiveTools: () => ["read", "refs", "find", "ls"],
  });

  // 7a. prepareLoadout removes excluded `grep` from Globals header and notes exclusion
  const loadoutRes = adapter.prepareLoadout({
    callable: [
      { name: "read", description: "Read files" },
      { name: "refs", description: "Inspect refs" },
      { name: "find", description: "Find files" },
      { name: "ls", description: "List files" },
    ],
    declared: [
      { name: "codemode", description: realNative.description },
      { name: "read", description: "Read files" },
      { name: "refs", description: "Inspect refs" },
    ],
    getExposure() { return "always"; },
    getNamespace() { return undefined; },
    getPromptGuidelines() { return []; },
  });
  const cmDesc = loadoutRes.descriptions.codemode;
  assert.match(cmDesc, /Excluded by policy in this session:.*grep/);
  const globalsLine = cmDesc.split("\n").find((l) => l.includes("Globals:")) ?? "";
  assert.equal(globalsLine.includes("`grep`"), false, `excluded grep must be omitted from Globals header: ${globalsLine}`);

  // 7b. V8 REPL omits globalThis.grep & tools.grep, AND fs.exists("frontend/node_modules/nuqs") returns true!
  const ctx = makeFakeRetainCtx(work, sid);
  const res = await adapter.execute(
    "excl-1",
    {
      interpreter: "v8",
      code: [
        `const hasGrepGlobal = typeof grep !== "undefined";`,
        `const hasGrepOnTools = "grep" in tools && typeof tools.grep === "function";`,
        `const hasRefsGlobal = typeof refs === "function";`,
        `const nmExists = await fs.exists("frontend/node_modules/nuqs");`,
        `const nmPkgExists = await fs.exists("frontend/node_modules/nuqs/package.json");`,
        `const missingExists = await fs.exists("frontend/node_modules/definitely-not-installed");`,
        `return { hasGrepGlobal, hasGrepOnTools, hasRefsGlobal, nmExists, nmPkgExists, missingExists };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(res.isError, true, res.content.map((b) => b.text).join("\n"));
  assert.deepEqual(res.structuredContent.value, {
    hasGrepGlobal: false,
    hasGrepOnTools: false,
    hasRefsGlobal: true,
    nmExists: true,
    nmPkgExists: true,
    missingExists: false,
  });

  // 7c. prepareArguments stamps USED_PATCH_DIRECTIVE_SYM on // @patch calls before expanding input.code!
  const seed = await adapter.execute("seed-patch", { interpreter: "v8", code: "const x = 1;\nreturn x;" }, undefined, undefined, ctx);
  assert.notEqual(seed.isError, true);
  const rawPatchArgs = { code: "// @patch _last\nREPLACE 1:\n+const x = 2;" };
  const preparedPatch = adapter.prepareArguments(rawPatchArgs);
  assert.equal(rawPatchArgs[USED_PATCH_DIRECTIVE_SYM], true);
  assert.equal(preparedPatch[USED_PATCH_DIRECTIVE_SYM], true);
});
