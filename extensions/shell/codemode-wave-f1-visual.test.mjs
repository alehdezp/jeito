import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  computeVisualDiffPng,
  createRgbaImage,
  createSolidPng,
  decodePng,
  drawRect,
  encodePng,
  isPngBuffer,
  stitchPngStrip,
} from "./codemode-ego-png.ts";
import {
  getEgoState,
  runEgoAct,
  runEgoCaptureStrip,
  runEgoSnapshot,
  runEgoVisualDiff,
} from "./codemode-ego.ts";
import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  getCodemodeBridge,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { getSharedCodemodeStore } from "./codemode-store.ts";
import { CARDS_TEXTBOOK } from "./codemode-textbook.ts";
import { ShellSession } from "./shell-session.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";

const fakeExtRoot = mkdtempSync(join(tmpdir(), "jeito-f1-runtime-"));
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

test("Wave F1 #0: Pure-Node PNG codec roundtrip, strip layouts (1x4 & 2x3), and magic-byte validation", () => {
  const img = createRgbaImage(24, 16, [20, 40, 60, 255]);
  drawRect(img, 4, 3, 8, 6, [250, 90, 30, 255]);
  const png = encodePng(img);
  assert.equal(isPngBuffer(png), true);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const decoded = decodePng(png);
  assert.equal(decoded.width, 24);
  assert.equal(decoded.height, 16);
  // Check untouched background pixel (0,0) and painted pixel (5,4)
  assert.deepEqual([...decoded.data.subarray(0, 4)], [20, 40, 60, 255]);
  const hitIdx = (4 * 24 + 5) * 4;
  assert.deepEqual([...decoded.data.subarray(hitIdx, hitIdx + 4)], [250, 90, 30, 255]);

  // 1x4 horizontal strip & 2x3 grid strip
  const f1 = createSolidPng(32, 20, [30, 30, 50, 255]);
  const f2 = createSolidPng(32, 20, [50, 80, 120, 255]);
  const f3 = createSolidPng(32, 20, [80, 140, 190, 255]);
  const f4 = createSolidPng(32, 20, [120, 200, 240, 255]);
  const strip4 = stitchPngStrip([
    { png: f1, label: "t=0ms" },
    { png: f2, label: "t=80ms" },
    { png: f3, label: "t=180ms", badge: "CLS:0.04" },
    { png: f4, label: "t=400ms" },
  ]);
  assert.equal(isPngBuffer(strip4.png), true);
  assert.equal(strip4.columns, 4);
  assert.equal(strip4.rows, 1);
  assert.equal(decodePng(strip4.png).width, strip4.width);

  const strip6 = stitchPngStrip([
    { png: f1, label: "t=0ms" },
    { png: f2, label: "t=50ms" },
    { png: f3, label: "t=100ms" },
    { png: f4, label: "t=150ms" },
    { png: f2, label: "t=250ms" },
    { png: f4, label: "t=400ms" },
  ]);
  assert.equal(strip6.columns, 3);
  assert.equal(strip6.rows, 2);

  // Reject spoofed non-PNG buffer
  assert.throws(() => decodePng(Buffer.from("NOT_A_PNG_DATA")), /bad magic header/i);
});

test("Wave F1 #1 (ego.captureStrip): stitches 4 motion frames (t=0,80,180,400ms), verifies PNG magic bytes, WAAPI scrubbing, CLS telemetry, secret redaction, and path safety", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-f1-strip-"));
  const stateDir = join(work, "state");
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Generate 4 distinct valid PNG frames representing a sliding drawer across 0..400ms
  const frameB64s = [0, 40, 120, 200].map((shift, idx) => {
    const canvas = createRgbaImage(64, 48, [18, 22, 30, 255]);
    drawRect(canvas, Math.min(48, Math.floor(shift / 5)), 8, 16, 32, [60 + idx * 50, 140, 240 - idx * 30, 255]);
    return encodePng(canvas).toString("base64");
  });

  const fakeEgoBin = join(work, "fake-ego-strip.mjs");
  writeFileSync(
    fakeEgoBin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const FRAME_B64S = ${JSON.stringify(frameB64s)};

let shotIdx = 0;
let actionTriggered = false;
const animObj = {
  animationName: "drawerSlide",
  playState: "running",
  currentTime: 0,
  effect: {
    target: {
      tagName: "ASIDE",
      __reactFiber$abc: {
        type: function MotionDrawer() {},
        _debugSource: { fileName: "src/Drawer.tsx", lineNumber: 29 },
      },
    },
    getTiming: () => ({ duration: 400 }),
  },
  pause() { this.playState = "paused"; },
  play() { this.playState = "running"; },
};

const drawerEl = {
  tagName: "ASIDE",
  id: "trip-drawer",
  innerText: "Drawer token sk-proj-MotionSecretLeak9988776655",
  getAttribute: (k) => (k === "id" ? "trip-drawer" : null),
  getBoundingClientRect: () => {
    const t = Math.min(400, Math.max(0, Number(animObj.currentTime || 0)));
    const x = Math.round((t / 400) * 200);
    return { x, y: 20, width: 220, height: 300, left: x, top: 20, right: x + 220, bottom: 320 };
  },
  __reactFiber$abc: animObj.effect.target.__reactFiber$abc,
};

const btnEl = {
  tagName: "BUTTON",
  id: "open-drawer",
  innerText: "Open drawer",
  getAttribute: (k) => (k === "id" ? "open-drawer" : null),
  getBoundingClientRect: () => ({ x: 10, y: 10, width: 90, height: 32, left: 10, top: 10, right: 100, bottom: 42 }),
  click() { actionTriggered = true; },
};

const winState = { innerWidth: 375, innerHeight: 667, location: { href: "http://localhost:3000/trip" } };
const page = {
  label: "p1",
  viewportSize: () => ({ width: winState.innerWidth, height: winState.innerHeight }),
  setViewportSize: async ({ width, height }) => { winState.innerWidth = width; winState.innerHeight = height; },
  goto: async (u) => { winState.location.href = u; },
  click: async (sel) => { if (sel === "#open-drawer") actionTriggered = true; },
  screenshot: async ({ path: outPath }) => {
    const b64 = FRAME_B64S[Math.min(shotIdx++, FRAME_B64S.length - 1)];
    writeFileSync(outPath, Buffer.from(b64, "base64"));
    return outPath;
  },
  evaluate: async (fn, arg) => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.window = Object.assign(winState, {
      getComputedStyle: (el) => ({
        display: "block",
        visibility: "visible",
        opacity: el === drawerEl ? String(0.2 + (Number(animObj.currentTime || 0) / 400) * 0.8) : "1",
        transform: "none",
      }),
    });
    globalThis.document = {
      title: "Trip Motion QA",
      documentElement: { clientWidth: winState.innerWidth, clientHeight: winState.innerHeight },
      querySelector: (s) => (s === "#open-drawer" ? btnEl : drawerEl),
      querySelectorAll: () => [drawerEl, btnEl],
      getAnimations: () => (actionTriggered ? [animObj] : []),
    };
    try { return await fn(arg); }
    finally { globalThis.document = prevDoc; globalThis.window = prevWin; }
  },
};

const task = { spaceId: 88, pages: async () => [{ label: "p1" }], page: () => page };
const fn = new AsyncFunction("listTaskSpaces", "taskSpace", code);
await fn(async () => [{ id: 88, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(fakeEgoBin, 0o755);

  const store = getSharedCodemodeStore("ego-f1-strip", stateDir);
  const res = await runEgoCaptureStrip(
    {
      url: "http://localhost:3000/trip",
      action: "#open-drawer",
      framesMs: [0, 80, 180, 400],
      viewportWidth: 375,
      viewportHeight: 667,
      bin: fakeEgoBin,
      cwd: work,
    },
    store,
  );

  assert.equal(res.ok, true, res.error);
  assert.equal(res.frameCount, 4);
  assert.equal(res.timingMode, "waapi-scrub");
  assert.deepEqual(res.frames.map((f) => f.ms), [0, 80, 180, 400]);

  // Verify WAAPI scrubbed currentTime & layout-shift + velocity telemetry
  assert.equal(res.frames[1].activeAnimations[0]?.name, "drawerSlide");
  assert.equal(res.frames[1].activeAnimations[0]?.currentTime, 80);
  assert.equal(res.frames[3].activeAnimations[0]?.currentTime, 400);
  assert.ok(res.frames[1].changedRects.length >= 1, "expected drawer changedRect at 80ms");
  assert.ok(res.frames[1].changedRects[0].dx > 0, "drawer should translate right");
  assert.ok(res.frames[1].changedRects[0].velocityPxPerSec > 0, "velocityPxPerSec must be positive");
  assert.equal(res.frames[1].changedRects[0].source, "src/Drawer.tsx:29");
  assert.ok(res.totalCls > 0, `expected non-zero CLS delta for non-transform shift, got ${res.totalCls}`);
  assert.ok(res.frames[3].offscreenClippedCount >= 1, "x=200 + w=220 = 420 > 375 should report offscreen clipping");

  // Verify valid stitched PNG magic bytes + decoded contact sheet + inline image block
  assert.ok(res.stripPath && existsSync(res.stripPath), "stripPath must exist");
  const stripBuf = readFileSync(res.stripPath);
  assert.equal(isPngBuffer(stripBuf), true, "stitched strip must start with PNG magic bytes");
  assert.deepEqual([...stripBuf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const decodedStrip = decodePng(stripBuf);
  assert.ok(decodedStrip.width >= 64 * 4, `horizontal 4-frame strip width should be >=256, got ${decodedStrip.width}`);
  assert.equal(res.image?.type, "image");
  assert.equal(res.image?.mimeType, "image/png");
  assert.equal(isPngBuffer(Buffer.from(res.image.data, "base64")), true);

  // Secret redaction
  assert.equal(JSON.stringify(res).includes("MotionSecretLeak"), false, "DOM secret must be redacted in captureStrip telemetry");

  // Output path containment safety
  const deniedSys = await runEgoCaptureStrip({ stripPath: "/etc/passwd", bin: fakeEgoBin, cwd: work }, store);
  assert.equal(deniedSys.ok, false);
  assert.match(deniedSys.error ?? "", /Refused screenshot/i);

  const deniedSecret = await runEgoCaptureStrip({ stripPath: join(work, "auth_token.png"), bin: fakeEgoBin, cwd: work }, store);
  assert.equal(deniedSecret.ok, false);
  assert.match(deniedSecret.error ?? "", /sensitive filename/i);
});

test("Wave F1 #2 (ego.visualDiff): exact pixel diffRatio, tight bounding-box cluster, React __reactFiber$ source mapping, and Before|Heatmap|After composite PNG (single & multi-viewport)", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-f1-vdiff-"));
  const stateDir = join(work, "state");
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Build deterministic 100x80 Before/After PNGs with an exact 20x10 changed rect at (30,20) => 200 / 8000 = 0.025
  const beforeImg = createRgbaImage(100, 80, [24, 28, 36, 255]);
  const afterImg = createRgbaImage(100, 80, [24, 28, 36, 255]);
  drawRect(afterImg, 30, 20, 20, 10, [255, 210, 40, 255]);
  const beforeB64 = encodePng(beforeImg).toString("base64");
  const afterB64 = encodePng(afterImg).toString("base64");

  const fakeEgoBin = join(work, "fake-ego-vdiff.mjs");
  writeFileSync(
    fakeEgoBin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const BEFORE_B64 = ${JSON.stringify(beforeB64)};
const AFTER_B64 = ${JSON.stringify(afterB64)};

let curUrl = "http://localhost:3000/?proposal=movement-navigation&option=3";
let curVp = { width: 100, height: 80 };
const mediaCalls = [];

const navEl = {
  tagName: "NAV",
  getBoundingClientRect: () => ({ x: 28, y: 18, width: 26, height: 16 }),
  __reactFiber$xyz: {
    type: function NavOptionBar() {},
    _debugSource: { fileName: "src/NavProposal.tsx", lineNumber: 74 },
  },
};
const otherEl = {
  tagName: "FOOTER",
  getBoundingClientRect: () => ({ x: 0, y: 65, width: 100, height: 15 }),
  __reactFiber$xyz: {
    type: function FooterBar() {},
    _debugSource: { fileName: "src/Footer.tsx", lineNumber: 12 },
  },
};

const page = {
  label: "p1",
  setViewportSize: async (vp) => { curVp = vp; },
  emulateMedia: async (m) => { mediaCalls.push(m); },
  goto: async (u) => { curUrl = u; },
  screenshot: async ({ path: outPath }) => {
    const isAfter = curUrl.includes("option=4");
    writeFileSync(outPath, Buffer.from(isAfter ? AFTER_B64 : BEFORE_B64, "base64"));
    return outPath;
  },
  evaluate: async (fn, arg) => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.window = {
      innerWidth: curVp?.width ?? 100,
      innerHeight: curVp?.height ?? 80,
      location: { href: curUrl },
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    };
    globalThis.document = {
      title: "Nav Diff",
      head: { appendChild: () => {} },
      documentElement: { clientWidth: curVp?.width ?? 100, clientHeight: curVp?.height ?? 80, appendChild: () => {} },
      getElementById: () => null,
      createElement: (tag) => ({ tagName: tag.toUpperCase(), id: "", textContent: "" }),
      querySelector: () => globalThis.document,
      querySelectorAll: () => [otherEl, navEl],
    };
    try { return await fn(arg); }
    finally { globalThis.document = prevDoc; globalThis.window = prevWin; }
  },
};

const task = { spaceId: 91, pages: async () => [{ label: "p1" }], page: () => page };
const fn = new AsyncFunction("listTaskSpaces", "taskSpace", code);
await fn(async () => [{ id: 91, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(fakeEgoBin, 0o755);

  const store = getSharedCodemodeStore("ego-f1-vdiff", stateDir);
  const res = await runEgoVisualDiff(
    {
      beforeUrl: "http://localhost:3000/?proposal=movement-navigation&option=3",
      afterUrl: "http://localhost:3000/?proposal=movement-navigation&option=4",
      viewport: { width: 100, height: 80 },
      dark: true,
      padding: 6,
      bin: fakeEgoBin,
      cwd: work,
    },
    store,
  );

  assert.equal(res.ok, true, res.error);
  assert.equal(res.frozenAnimations, true);
  assert.equal(res.changedPixelCount, 200);
  assert.equal(res.totalPixels, 8000);
  assert.ok(Math.abs(res.diffRatio - 0.025) < 1e-9, `expected exact diffRatio 0.025, got ${res.diffRatio}`);
  assert.equal(res.changedClusters.length, 1);

  const cl = res.changedClusters[0];
  assert.deepEqual(cl.rect, { x: 30, y: 20, width: 20, height: 10 });
  assert.equal(cl.pixelCount, 200);
  assert.equal(cl.componentSource, "src/NavProposal.tsx:74");
  assert.equal(cl.component, "NavOptionBar");
  assert.equal(cl.framework, "react");

  // Cropped union rect should be (30-6, 20-6, 20+12, 10+12) = (24, 14, 32, 22)
  assert.deepEqual(res.cropRect, { x: 24, y: 14, width: 32, height: 22 });

  // Verify composite PNG (Before | Diff Heatmap | After)
  assert.ok(res.compositePath && existsSync(res.compositePath), "compositePath must exist");
  const compBuf = readFileSync(res.compositePath);
  assert.equal(isPngBuffer(compBuf), true);
  const compDecoded = decodePng(compBuf);
  assert.equal(compDecoded.width, 8 + 3 * (32 + 8), "composite must contain 3 cropped panels side-by-side");
  assert.equal(res.image?.type, "image");
  assert.equal(res.image?.mimeType, "image/png");

  // Multi-viewport stacked composite check ({ viewports: [1280, 375] })
  const multi = await runEgoVisualDiff(
    {
      beforeUrl: "http://localhost:3000/?proposal=movement-navigation&option=3",
      afterUrl: "http://localhost:3000/?proposal=movement-navigation&option=4",
      viewports: [1280, 375],
      dark: true,
      bin: fakeEgoBin,
      cwd: work,
    },
    store,
  );
  assert.equal(multi.ok, true, multi.error);
  assert.equal(multi.viewports?.length, 2);
  assert.equal(multi.viewports?.[0]?.width, 1280);
  assert.equal(multi.viewports?.[1]?.width, 375);
  assert.ok(multi.compositePath && isPngBuffer(readFileSync(multi.compositePath)));
  assert.ok(decodePng(readFileSync(multi.compositePath)).height > compDecoded.height, "multi-viewport composite stacks rows vertically");
});

test("Wave F1 #3 (ego.snapshot & ego.act): assigns @e1..@eN incl. cursor:pointer divs, skips hidden elements, redacts password/token inputs, and executes ego.act (direct + React re-render fallback)", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-f1-snap-"));
  const stateDir = join(work, "state");
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const domStateFile = join(work, "dom-state.json");
  writeFileSync(
    domStateFile,
    JSON.stringify({
      destination: "Kyoto",
      password: "SuperSecretPassword123!",
      apiToken: "sk-proj-TokenInputSecret999999999",
      savedBanner: "",
      stamps: {},
      stripStampsOnNextAct: false,
    }),
    "utf8",
  );

  const fakeEgoBin = join(work, "fake-ego-snap.mjs");
  writeFileSync(
    fakeEgoBin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const STATE_FILE = ${JSON.stringify(domStateFile)};

const loadState = () => JSON.parse(readFileSync(STATE_FILE, "utf8"));
const saveState = (s) => writeFileSync(STATE_FILE, JSON.stringify(s), "utf8");

function buildDom(state) {
  const mkEl = (def) => {
    const attrs = { ...(def.attrs || {}) };
    if (state.stamps[def.key] && !state.stripStampsOnNextAct) {
      attrs["data-jeito-ref"] = state.stamps[def.key];
    }
    const el = {
      _key: def.key,
      _style: def.style || { display: "block", visibility: "visible", opacity: "1", cursor: "default" },
      tagName: def.tag.toUpperCase(),
      id: def.id || "",
      hidden: Boolean(def.hidden),
      innerText: def.text || "",
      textContent: def.text || "",
      get value() { return def.getValue ? def.getValue() : undefined; },
      set value(v) { if (def.setValue) def.setValue(v); },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      setAttribute: (k, v) => {
        attrs[k] = String(v);
        if (k === "data-jeito-ref") state.stamps[def.key] = String(v);
      },
      removeAttribute: (k) => {
        delete attrs[k];
        if (k === "data-jeito-ref") delete state.stamps[def.key];
      },
      getBoundingClientRect: () => def.rect || { x: 10, y: 10, width: 120, height: 36 },
      focus() {},
      click() { if (def.onClick) def.onClick(); },
      dispatchEvent() {},
      parentElement: def.parent || null,
      ...(def.fiber ? { __reactFiber$s1: def.fiber } : {}),
    };
    return el;
  };

  const hiddenParent = mkEl({ key: "hiddenParent", tag: "div", style: { display: "none", visibility: "visible", opacity: "1", cursor: "default" } });

  const saveBtn = mkEl({
    key: "saveBtn",
    tag: "button",
    text: "Save trip",
    rect: { x: 10, y: 10, width: 110, height: 36 },
    fiber: { type: function TripBar() {}, _debugSource: { fileName: "src/TripBar.tsx", lineNumber: 48 } },
    onClick: () => { state.savedBanner = "Trip saved for " + state.destination; },
  });
  const destInput = mkEl({
    key: "destInput",
    tag: "input",
    attrs: { type: "text", name: "destination", placeholder: "Destination" },
    getValue: () => state.destination,
    setValue: (v) => { state.destination = String(v); },
    rect: { x: 10, y: 56, width: 200, height: 36 },
    fiber: { type: function SearchBox() {}, _debugSource: { fileName: "src/SearchBox.tsx", lineNumber: 19 } },
  });
  const passInput = mkEl({
    key: "passInput",
    tag: "input",
    attrs: { type: "password", name: "password", placeholder: "Password" },
    getValue: () => state.password,
    setValue: (v) => { state.password = String(v); },
    rect: { x: 10, y: 100, width: 200, height: 36 },
  });
  const tokenInput = mkEl({
    key: "tokenInput",
    tag: "input",
    attrs: { type: "text", name: "api_token", placeholder: "API Token" },
    getValue: () => state.apiToken,
    setValue: (v) => { state.apiToken = String(v); },
    rect: { x: 10, y: 144, width: 200, height: 36 },
  });
  const pointerDiv = mkEl({
    key: "pointerDiv",
    tag: "div",
    text: "Select scenic route",
    style: { display: "block", visibility: "visible", opacity: "1", cursor: "pointer" },
    rect: { x: 10, y: 190, width: 220, height: 48 },
    fiber: { type: function RouteCard() {}, _debugSource: { fileName: "src/RouteCard.tsx", lineNumber: 31 } },
  });
  const hiddenDisplay = mkEl({
    key: "hiddenDisplay",
    tag: "button",
    text: "Hidden Display",
    style: { display: "none", visibility: "visible", opacity: "1", cursor: "pointer" },
  });
  const hiddenAria = mkEl({
    key: "hiddenAria",
    tag: "button",
    text: "Hidden Aria",
    attrs: { "aria-hidden": "true" },
  });
  const hiddenChild = mkEl({
    key: "hiddenChild",
    tag: "button",
    text: "Hidden Child",
    parent: hiddenParent,
  });
  const zeroSize = mkEl({
    key: "zeroSize",
    tag: "button",
    text: "Zero Size",
    rect: { x: 0, y: 0, width: 0, height: 0 },
  });

  const all = [saveBtn, destInput, passInput, tokenInput, pointerDiv, hiddenDisplay, hiddenAria, hiddenChild, zeroSize];
  const interactive = [saveBtn, destInput, passInput, tokenInput, hiddenDisplay, hiddenAria, hiddenChild, zeroSize];
  return { all, interactive };
}

const page = {
  label: "p1",
  evaluate: async (fn, arg) => {
    const state = loadState();
    const { all, interactive } = buildDom(state);
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const queryOne = (sel) => {
      const m = /^\\[data-jeito-ref="([^"]+)"\\]$/.exec(sel);
      if (m) return all.find((e) => e.getAttribute("data-jeito-ref") === m[1]) || null;
      return null;
    };
    globalThis.window = {
      innerWidth: 1280,
      innerHeight: 800,
      location: { href: "http://localhost:3000/trips" },
      getComputedStyle: (el) => el._style,
    };
    globalThis.document = {
      title: "Trips",
      body: {
        get innerText() {
          return ["Trips", "Destination: " + state.destination, state.savedBanner].filter(Boolean).join("\\n");
        },
      },
      querySelector: queryOne,
      querySelectorAll: (sel) => {
        if (sel === "*") return all;
        if (sel === "[data-jeito-ref]") return all.filter((e) => e.getAttribute("data-jeito-ref"));
        if (/^[a-z]+$/i.test(sel)) return all.filter((e) => e.tagName.toLowerCase() === sel.toLowerCase());
        return interactive;
      },
    };
    try {
      const out = await fn(arg);
      saveState(state);
      return out;
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  },
};

const task = { spaceId: 55, pages: async () => [{ label: "p1" }], page: () => page };
const fn = new AsyncFunction("listTaskSpaces", "taskSpace", code);
await fn(async () => [{ id: 55, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(fakeEgoBin, 0o755);

  const store = getSharedCodemodeStore("ego-f1-snap", stateDir);
  const snap = await runEgoSnapshot({ bin: fakeEgoBin, cwd: work }, store);

  assert.equal(snap.ok, true, snap.error);
  assert.equal(snap.count, 5, `expected 5 visible interactive elements (4 std + 1 cursor:pointer div), got ${snap.count}: ${snap.snapshot}`);
  assert.ok(snap.estimatedTokens <= 4500, `snapshot must stay <=4.5K tokens, got ${snap.estimatedTokens}`);
  assert.deepEqual(snap.elements.map((e) => e.ref), ["@e1", "@e2", "@e3", "@e4", "@e5"]);

  // Verify cursor:pointer div included & source mapped
  const e5 = snap.elements[4];
  assert.equal(e5.tag, "div");
  assert.equal(e5.cursorPointer, true);
  assert.equal(e5.source, "src/RouteCard.tsx:31");
  assert.match(snap.snapshot, /@e1 \[button\] "Save trip" \(src\/TripBar\.tsx:48\)/);
  assert.match(snap.snapshot, /@e5 \[div:pointer\] "Select scenic route" \(src\/RouteCard\.tsx:31\)/);

  // Hidden & zero-size elements skipped
  for (const hiddenText of ["Hidden Display", "Hidden Aria", "Hidden Child", "Zero Size"]) {
    assert.equal(snap.snapshot.includes(hiddenText), false, `hidden element '${hiddenText}' must be skipped`);
  }

  // Password & API token inputs redacted in both result and persisted store!
  const snapJson = JSON.stringify(snap);
  assert.equal(snapJson.includes("SuperSecretPassword123!"), false, "password input value must never leak");
  assert.equal(snapJson.includes("TokenInputSecret999999999"), false, "token input value must never leak");
  assert.equal(snap.elements[2].value, "[REDACTED]");
  assert.equal(snap.elements[3].value, "[REDACTED]");
  assert.equal(getEgoState(store).refs?.["@e1"]?.label, "Save trip");

  // Act #1: fill @e2 with "Osaka"
  const fillRes = await runEgoAct("@e2", { fill: "Osaka" }, { bin: fakeEgoBin, cwd: work }, store);
  assert.equal(fillRes.ok, true, fillRes.error);
  assert.equal(fillRes.ref, "@e2");
  assert.equal(fillRes.action, "fill");
  assert.equal(fillRes.usedFallbackLocator, false);
  assert.match(fillRes.changedTextSummary, /Osaka/);

  // Act #2: fill sensitive password input @e3 — must NOT echo password into changedTextSummary!
  const passRes = await runEgoAct("@e3", { fill: "BrandNewSecret987!" }, { bin: fakeEgoBin, cwd: work }, store);
  assert.equal(passRes.ok, true, passRes.error);
  assert.equal(JSON.stringify(passRes).includes("BrandNewSecret987!"), false, "filled password must not be echoed");
  assert.match(passRes.changedTextSummary, /\[REDACTED\]/);

  // Act #3: simulate React re-render stripping data-jeito-ref attributes -> fallback locator must still click @e1!
  const curDom = JSON.parse(readFileSync(domStateFile, "utf8"));
  curDom.stripStampsOnNextAct = true;
  writeFileSync(domStateFile, JSON.stringify(curDom), "utf8");

  const clickRes = await runEgoAct("@e1", "click", { bin: fakeEgoBin, cwd: work }, store);
  assert.equal(clickRes.ok, true, clickRes.error);
  assert.equal(clickRes.ref, "@e1");
  assert.equal(clickRes.action, "click");
  assert.equal(clickRes.usedFallbackLocator, true, "must recover @e1 via fallback role+label locator after re-render");
  assert.match(clickRes.changedTextSummary, /Trip saved for Osaka/);
});

test("Wave F1 #4: QuickJS, Node 24, & Python 3 parity for ego.{captureStrip,visualDiff,snapshot,act}, refactor.moveFile, git.resolveConflict + mutating capability checks + CARDS_TEXTBOOK <= 7,500B", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-f1-parity-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 4a. Textbook byte cap, Wave F1 entries, and zero-newline prelude
  const tbBytes = Buffer.byteLength(CARDS_TEXTBOOK, "utf8");
  assert.ok(tbBytes >= 20_000 && tbBytes <= 48_000, `Piece-2 CARDS_TEXTBOOK must stay in 20-48KB, got ${tbBytes}B`);
  assert.match(CARDS_TEXTBOOK, /ego\.run/);
  assert.match(CARDS_TEXTBOOK, /ego\.snapshot/);
  assert.match(CARDS_TEXTBOOK, /ego\.act/);
  assert.match(CARDS_TEXTBOOK, /refactor\.moveFile/);
  assert.match(CARDS_TEXTBOOK, /resolveConflict/);
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");

  // 4b. Capability allowlist & mutating checks
  const roTools = [{ name: "read" }];
  const rwTools = [{ name: "read" }, { name: "edit" }];
  assert.equal(checkBridgeOpCapability("ego.captureStrip", roTools).ok, true);
  assert.equal(checkBridgeOpCapability("ego.visualDiff", roTools).ok, true);
  assert.equal(checkBridgeOpCapability("ego.snapshot", roTools).ok, true);
  assert.equal(checkBridgeOpCapability("ego.act", roTools).ok, true);

  assert.equal(checkBridgeOpCapability("refactor.moveFile", roTools).ok, false, "refactor.moveFile must be mutating");
  assert.equal(checkBridgeOpCapability("refactor.moveFile", rwTools).ok, true);

  assert.equal(checkBridgeOpCapability("git.resolveConflict", roTools).ok, true, "git.resolveConflict without apply:true is read-only");
  assert.equal(checkBridgeOpCapability("git.resolveConflict", roTools, { path: "a.ts", apply: false }).ok, true);
  assert.equal(checkBridgeOpCapability("git.resolveConflict", roTools, { path: "a.ts", apply: true }).ok, false, "git.resolveConflict with apply:true must require edit/write permission");
  assert.equal(checkBridgeOpCapability("git.resolveConflict", rwTools, { path: "a.ts", apply: true }).ok, true);

  // 4c. QuickJS prelude dispatch & inline image forwarding check
  const tinyPngB64 = createSolidPng(8, 8, [10, 200, 120, 255]).toString("base64");
  const qjsCalls = [];
  const qjsImages = [];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const mockTools = {
    async __jeito_rt({ op, args }) {
      qjsCalls.push({ op, args });
      if (op === "ego.captureStrip") {
        return { ok: true, frameCount: 4, stripPath: "/tmp/s.png", image: { type: "image", data: tinyPngB64, mimeType: "image/png" } };
      }
      if (op === "ego.visualDiff") {
        return { ok: true, diffRatio: 0.05, compositePath: "/tmp/d.png", image: { type: "image", data: tinyPngB64, mimeType: "image/png" } };
      }
      if (op === "ego.snapshot") return { ok: true, count: 2, snapshot: '@e1 [button] "Go"' };
      if (op === "ego.act") return { ok: true, ref: args.ref, action: "fill", changedTextSummary: 'value="ok"' };
      return { ok: true, op, args };
    },
  };
  const savedGlobals = { ego: globalThis.ego, refactor: globalThis.refactor, git: globalThis.git };
  delete globalThis.ego;
  delete globalThis.refactor;
  delete globalThis.git;
  try {
    const runQjs = new AsyncFunction(
      "tools",
      "image",
      `${CODEMODE_PRELUDE}; return (async () => {
        const s = await ego.captureStrip({ framesMs: [0, 100] });
        const d = await ego.visualDiff({ beforeUrl: "http://a", afterUrl: "http://b" });
        const sn = await ego.snapshot({ includeCursorPointer: true });
        const ac = await ego.act("@e2", { fill: "hello" });
        const mv = await refactor.moveFile("src/a.ts", "src/b.ts", { dryRun: true });
        const rc = await git.resolveConflict({ path: "src/c.ts", apply: true });
        return { s, d, sn, ac, mv, rc };
      })();`,
    );
    const qjsRes = await runQjs(mockTools, (img) => qjsImages.push(img));
    assert.deepEqual(
      qjsCalls.map((c) => c.op),
      ["ego.captureStrip", "ego.visualDiff", "ego.snapshot", "ego.act", "refactor.moveFile", "git.resolveConflict"],
    );
    assert.equal(qjsImages.length, 2, "QuickJS must forward strip + visualDiff images inline");
    assert.equal(qjsRes.s.image.forwarded, true);
    assert.equal(qjsRes.s.image.path, "/tmp/s.png");
    assert.equal(qjsRes.d.image.forwarded, true);
    assert.equal(qjsRes.d.image.path, "/tmp/d.png");
    assert.deepEqual(qjsRes.mv.args, { from: "src/a.ts", to: "src/b.ts", dryRun: true });
    assert.deepEqual(qjsRes.rc.args, { path: "src/c.ts", apply: true });
  } finally {
    if (savedGlobals.ego !== undefined) globalThis.ego = savedGlobals.ego; else delete globalThis.ego;
    if (savedGlobals.refactor !== undefined) globalThis.refactor = savedGlobals.refactor; else delete globalThis.refactor;
    if (savedGlobals.git !== undefined) globalThis.git = savedGlobals.git; else delete globalThis.git;
  }

  // 4d. Real Node 24 & Python 3 socket-bridge parity
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  t.after(async () => { await session.dispose(); });
  registerShellBridgeOps({ session });
  const bridge = getCodemodeBridge();
  const prevHandlers = new Map();
  const stubOps = {
    "refactor.moveFile": async (args) => ({ ok: true, moved: true, from: args.from, to: args.to, dryRun: Boolean(args.dryRun) }),
    "git.resolveConflict": async (args) => ({ ok: true, path: args.path, apply: Boolean(args.apply), hunks: 1 }),
  };
  for (const [k, h] of Object.entries(stubOps)) {
    prevHandlers.set(k, bridge.get(k));
    bridge.set(k, h);
  }
  t.after(() => {
    for (const [k, prev] of prevHandlers) {
      if (prev) bridge.set(k, prev);
      else bridge.delete(k);
    }
  });

  // Also test ego.* end-to-end through Node 24 & Python 3 using a tiny fake ego bin
  const parityEgoBin = join(work, "fake-ego-parity.mjs");
  const samplePngB64 = createSolidPng(16, 16, [40, 120, 220, 255]).toString("base64");
  const samplePng2B64 = createSolidPng(16, 16, [220, 80, 40, 255]).toString("base64");
  writeFileSync(
    parityEgoBin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
let n = 0;
const btn = {
  tagName: "BUTTON",
  innerText: "Go",
  getAttribute: (k) => (k === "data-jeito-ref" ? "e1" : null),
  setAttribute() {},
  removeAttribute() {},
  getBoundingClientRect: () => ({ x: 2, y: 2, width: 12, height: 12 }),
  click() {},
};
const page = {
  label: "p1",
  goto: async () => {},
  screenshot: async ({ path: outPath }) => {
    const b64 = (n++ % 2 === 0) ? ${JSON.stringify(samplePngB64)} : ${JSON.stringify(samplePng2B64)};
    writeFileSync(outPath, Buffer.from(b64, "base64"));
    return outPath;
  },
  evaluate: async (fn, arg) => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.window = { innerWidth: 16, innerHeight: 16, location: { href: "http://localhost:3000" }, getComputedStyle: () => ({ display: "block", visibility: "visible", cursor: "pointer" }) };
    globalThis.document = {
      title: "Parity",
      head: { appendChild() {} },
      body: { innerText: "Go" },
      documentElement: { clientWidth: 16, clientHeight: 16, appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: "", textContent: "" }),
      querySelector: (s) => (s.includes("e1") ? btn : globalThis.document),
      querySelectorAll: () => [btn],
      getAnimations: () => [],
    };
    try { return await fn(arg); } finally { globalThis.document = prevDoc; globalThis.window = prevWin; }
  },
};
const task = { spaceId: 12, pages: async () => [{ label: "p1" }], page: () => page };
await new AsyncFunction("listTaskSpaces", "taskSpace", code)(async () => [{ id: 12, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(parityEgoBin, 0o755);

  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey: `f1-parity-${Date.now()}` });

  // Node 24 parity (read-write ctx)
  const nodeRes = await adapter.execute(
    "f1-node",
    {
      interpreter: "node",
      code: [
        `const bin = ${JSON.stringify(parityEgoBin)};`,
        `const st = await ego.captureStrip({ framesMs: [0, 10], bin });`,
        `const vd = await ego.visualDiff({ beforeUrl: "http://a", afterUrl: "http://b", bin });`,
        `const sn = await ego.snapshot({ bin });`,
        `const ac = await ego.act("@e1", "click", { bin });`,
        `const mv = await refactor.moveFile({ from: "src/a.ts", to: "src/b.ts", dryRun: true });`,
        `const rc = await git.resolveConflict({ path: "src/c.ts", apply: true });`,
        `return { stripOk: st.ok, stripImg: st.image?.forwarded, diffOk: vd.ok, diffImg: vd.image?.forwarded, snapCount: sn.count, actOk: ac.ok, mvTo: mv.to, rcApply: rc.apply };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work, rwTools),
  );
  const nodeText = nodeRes.content[0].text.trim();
  const nodeImages = nodeRes.content.filter((b) => b.type === "image");
  const nodeParsed = JSON.parse(nodeText);
  assert.equal(nodeParsed.stripOk, true);
  assert.equal(nodeParsed.stripImg, true);
  assert.equal(nodeParsed.diffOk, true);
  assert.equal(nodeParsed.diffImg, true);
  assert.equal(nodeParsed.snapCount, 1);
  assert.equal(nodeParsed.actOk, true);
  assert.equal(nodeParsed.mvTo, "src/b.ts");
  assert.equal(nodeParsed.rcApply, true);
  assert.equal(nodeImages.length, 2, "Node 24 must attach strip + visualDiff PNGs inline as image blocks");

  // Node 24 read-only enforcement over live socket bridge
  const nodeRoRes = await adapter.execute(
    "f1-node-ro",
    {
      interpreter: "node",
      code: [
        `const roDry = await git.resolveConflict({ path: "src/c.ts", apply: false });`,
        `let applyErr = "";`,
        `try { await git.resolveConflict({ path: "src/c.ts", apply: true }); } catch (e) { applyErr = String(e.message || e); }`,
        `let mvErr = "";`,
        `try { await refactor.moveFile({ from: "a.ts", to: "b.ts" }); } catch (e) { mvErr = String(e.message || e); }`,
        `return { roDryOk: roDry.ok, applyErr, mvErr };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work, roTools),
  );
  const nodeRoParsed = JSON.parse(nodeRoRes.content[0].text.trim());
  assert.equal(nodeRoParsed.roDryOk, true);
  assert.match(nodeRoParsed.applyErr, /requires 'edit' or 'write'/i);
  assert.match(nodeRoParsed.mvErr, /requires 'edit' or 'write'/i);

  // Python 3 parity
  const pyRes = await adapter.execute(
    "f1-py",
    {
      interpreter: "python3",
      code: [
        "import json",
        `bin_path = ${JSON.stringify(parityEgoBin)}`,
        `st = jeito.ego.captureStrip({"framesMs": [0, 10], "bin": bin_path})`,
        `vd = jeito.ego.visualDiff({"beforeUrl": "http://a", "afterUrl": "http://b", "bin": bin_path})`,
        `sn = jeito.ego.snapshot(bin=bin_path)`,
        `ac = jeito.ego.act("@e1", "click", bin=bin_path)`,
        `mv = jeito.refactor.moveFile("src/x.ts", "src/y.ts", dryRun=True)`,
        `rc = jeito.git.resolveConflict({"path": "src/z.ts", "apply": True})`,
        `print(json.dumps({"stripOk": st["ok"], "stripImg": st["image"]["forwarded"], "diffOk": vd["ok"], "diffImg": vd["image"]["forwarded"], "snapCount": sn["count"], "actOk": ac["ok"], "mvTo": mv["to"], "rcApply": rc["apply"]}))`,
      ].join("\n"),
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work, rwTools),
  );
  const pyText = pyRes.content[0].text.trim();
  const pyImages = pyRes.content.filter((b) => b.type === "image");
  const pyParsed = JSON.parse(pyText);
  assert.equal(pyParsed.stripOk, true);
  assert.equal(pyParsed.stripImg, true);
  assert.equal(pyParsed.diffOk, true);
  assert.equal(pyParsed.diffImg, true);
  assert.equal(pyParsed.snapCount, 1);
  assert.equal(pyParsed.actOk, true);
  assert.equal(pyParsed.mvTo, "src/y.ts");
  assert.equal(pyParsed.rcApply, true);
  assert.equal(pyImages.length, 2, "Python 3 must attach strip + visualDiff PNGs inline as image blocks");
});

test("Wave F1 Carbon Blocker-1: PNG zip-bomb fails fast under maxOutputLength/IDAT cap AND sensitive <textarea>/contenteditable NEVER leaks across snapshot, act, captureStrip, or cm-store.json", async (t) => {
  // 1a. Craft a real 1x1 RGBA PNG whose IDAT contains a 64 MB deflate bomb (compresses to ~63 KB)
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (parts) => {
    let c = 0xffffffff;
    for (const part of parts) {
      for (let i = 0; i < part.length; i++) c = crcTable[(c ^ part[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type, data) => {
    const typeBuf = Buffer.from(type, "ascii");
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length >>> 0, 0);
    typeBuf.copy(out, 4);
    data.copy(out, 8);
    out.writeUInt32BE(crc32([typeBuf, data]), 8 + data.length);
    return out;
  };
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr1x1 = Buffer.alloc(13);
  ihdr1x1.writeUInt32BE(1, 0);
  ihdr1x1.writeUInt32BE(1, 4);
  ihdr1x1[8] = 8; // bitDepth
  ihdr1x1[9] = 6; // RGBA

  const compressedBomb = deflateSync(Buffer.alloc(64 * 1024 * 1024, 0), { level: 9 });
  assert.ok(compressedBomb.length <= 65546, `64MB zero-bomb should compress <=65546B to exercise inflateSync maxOutputLength, got ${compressedBomb.length}B`);
  const zipBombPng = Buffer.concat([
    PNG_SIG,
    makeChunk("IHDR", ihdr1x1),
    makeChunk("IDAT", compressedBomb),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  assert.throws(
    () => decodePng(zipBombPng),
    /exceeds safe output limit/i,
    "1x1 PNG with 64MB deflate bomb must fail immediately via inflateSync maxOutputLength",
  );

  // Also verify oversized compressed IDAT cap rejects BEFORE inflating
  const oversizedCompressedIdat = Buffer.alloc(70_000, 0x41);
  const oversizedIdatPng = Buffer.concat([
    PNG_SIG,
    makeChunk("IHDR", ihdr1x1),
    makeChunk("IDAT", oversizedCompressedIdat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  assert.throws(
    () => decodePng(oversizedIdatPng),
    /compressed IDAT size exceeds limit/i,
    "1x1 PNG with >65546B compressed IDAT must be rejected before inflateSync",
  );

  // 1b. Sensitive <textarea> & contenteditable MUST NEVER leak innerText/textContent into snapshot, act, captureStrip, or cm-store.json!
  const work = mkdtempSync(join(tmpdir(), "jeito-f1-blocker1-"));
  const stateDir = mkdtempSync(join(tmpdir(), "jeito-f1-blocker1-state-"));
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const fakeEgoBin = join(work, "fake-ego-sensitive.mjs");
  const domStateFile = join(work, "dom-state.json");
  const framePngB64 = createSolidPng(16, 16, [20, 40, 80, 255]).toString("base64");
  writeFileSync(
    domStateFile,
    JSON.stringify({
      textareaSecret: "SECRET_777",
      ceSecret: "CONTENTEDITABLE_SECRET_888",
      step: 0,
      refs: {},
    }),
  );

  writeFileSync(
    fakeEgoBin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const code = readFileSync(0, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const statePath = ${JSON.stringify(domStateFile)};
const pngB64 = ${JSON.stringify(framePngB64)};
const loadState = () => JSON.parse(readFileSync(statePath, "utf8"));
const saveState = (s) => writeFileSync(statePath, JSON.stringify(s));

function buildDom(state) {
  const mkEl = ({ key, tag, attrs = {}, getText, setText, getVal, setVal, isCe = false, rect }) => {
    const attrMap = { ...attrs };
    if (state.refs[key]) attrMap["data-jeito-ref"] = state.refs[key];
    const el = {
      tagName: tag.toUpperCase(),
      id: attrMap.id || "",
      isContentEditable: isCe,
      get innerText() { return getText(); },
      get textContent() { return getText(); },
      set textContent(v) { if (setText) setText(String(v)); },
      get value() { return getVal ? getVal() : undefined; },
      set value(v) { if (setVal) setVal(String(v)); },
      getAttribute: (k) => (k in attrMap ? attrMap[k] : null),
      setAttribute: (k, v) => { attrMap[k] = String(v); if (k === "data-jeito-ref") state.refs[key] = String(v); },
      removeAttribute: (k) => { delete attrMap[k]; if (k === "data-jeito-ref") delete state.refs[key]; },
      getBoundingClientRect: () => rect(),
      focus() {},
      dispatchEvent() {},
      scrollIntoView() {},
      _style: { display: "block", visibility: "visible", opacity: "1", transform: "none", cursor: "text" },
    };
    return el;
  };
  const webhookTextarea = mkEl({
    key: "webhookTextarea",
    tag: "textarea",
    attrs: { name: "webhook_secret_body" },
    getText: () => state.textareaSecret,
    setText: (v) => { state.textareaSecret = v; },
    getVal: () => state.textareaSecret,
    setVal: (v) => { state.textareaSecret = v; },
    rect: () => ({ x: 10 + state.step * 20, y: 20, width: 200, height: 80 }),
  });
  const secretCe = mkEl({
    key: "secretCe",
    tag: "div",
    attrs: { contenteditable: "true", "data-testid": "api_token_editor" },
    isCe: true,
    getText: () => state.ceSecret,
    setText: (v) => { state.ceSecret = v; },
    rect: () => ({ x: 10 + state.step * 15, y: 120, width: 220, height: 50 }),
  });
  return [webhookTextarea, secretCe];
}

const page = {
  label: "p1",
  goto: async () => {},
  screenshot: async ({ path: outPath }) => {
    const st = loadState();
    st.step += 1;
    saveState(st);
    writeFileSync(outPath, Buffer.from(pngB64, "base64"));
    return outPath;
  },
  evaluate: async (fn, arg) => {
    const state = loadState();
    const all = buildDom(state);
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.window = {
      innerWidth: 1280,
      innerHeight: 800,
      location: { href: "http://localhost:3000/secrets" },
      getComputedStyle: (el) => el._style,
    };
    globalThis.document = {
      title: "Secrets",
      body: {
        get innerText() {
          return ["Secrets", state.textareaSecret, state.ceSecret].join("\\n");
        },
      },
      querySelector: (sel) => {
        const m = /^\\[data-jeito-ref="([^"]+)"\\]$/.exec(sel);
        if (m) return all.find((e) => e.getAttribute("data-jeito-ref") === m[1]) || null;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === "[data-jeito-ref]") return all.filter((e) => e.getAttribute("data-jeito-ref"));
        return all;
      },
      getAnimations: () => [],
    };
    try {
      const out = await fn(arg);
      saveState(state);
      return out;
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  },
};
const task = { spaceId: 91, pages: async () => [{ label: "p1" }], page: () => page };
await new AsyncFunction("listTaskSpaces", "taskSpace", code)(async () => [{ id: 91, ownership: "agent" }], async () => task);
`,
    "utf8",
  );
  chmodSync(fakeEgoBin, 0o755);

  const store = getSharedCodemodeStore("ego-blocker1-sens", stateDir);

  // Snapshot check
  const snap = await runEgoSnapshot({ bin: fakeEgoBin, cwd: work }, store);
  assert.equal(snap.ok, true, snap.error);
  assert.equal(snap.count, 2);
  const snapStr = JSON.stringify(snap);
  assert.equal(snapStr.includes("SECRET_777"), false, "sensitive <textarea> text must NEVER leak in snapshot");
  assert.equal(snapStr.includes("CONTENTEDITABLE_SECRET_888"), false, "sensitive contenteditable text must NEVER leak in snapshot");
  assert.equal(snap.elements[0].text, undefined, "sensitive textarea element.text must be omitted");
  assert.equal(snap.elements[0].label, "webhook_secret_body");
  assert.equal(snap.elements[0].value, "[REDACTED]");
  assert.equal(snap.elements[1].text, undefined, "sensitive contenteditable element.text must be omitted");
  assert.equal(snap.elements[1].label, "[REDACTED]");
  assert.equal(snap.elements[1].value, "[REDACTED]");

  // Persisted cm-store.json check on disk!
  const storeFile = join(stateDir, "cm-store.json");
  if (existsSync(storeFile)) {
    const rawStore = readFileSync(storeFile, "utf8");
    assert.equal(rawStore.includes("SECRET_777"), false, "cm-store.json must NEVER persist sensitive textarea text");
    assert.equal(rawStore.includes("CONTENTEDITABLE_SECRET_888"), false, "cm-store.json must NEVER persist sensitive contenteditable text");
  }
  assert.equal(JSON.stringify(getEgoState(store)).includes("SECRET_777"), false);
  assert.equal(JSON.stringify(getEgoState(store)).includes("CONTENTEDITABLE_SECRET_888"), false);

  // ego.act check on sensitive <textarea> AND contenteditable
  const actTextarea = await runEgoAct("@e1", { fill: "NEW_WEBHOOK_SECRET_999" }, { bin: fakeEgoBin, cwd: work }, store);
  assert.equal(actTextarea.ok, true, actTextarea.error);
  const actTaStr = JSON.stringify(actTextarea);
  assert.equal(actTaStr.includes("SECRET_777"), false, "ego.act must not leak prior sensitive textarea text");
  assert.equal(actTaStr.includes("NEW_WEBHOOK_SECRET_999"), false, "ego.act must not leak filled sensitive textarea text");
  assert.match(actTextarea.changedTextSummary, /\[REDACTED\]/);

  const actCe = await runEgoAct("@e2", { fill: "NEW_CE_TOKEN_555" }, { bin: fakeEgoBin, cwd: work }, store);
  assert.equal(actCe.ok, true, actCe.error);
  const actCeStr = JSON.stringify(actCe);
  assert.equal(actCeStr.includes("CONTENTEDITABLE_SECRET_888"), false, "ego.act must not leak prior contenteditable secret");
  assert.equal(actCeStr.includes("NEW_CE_TOKEN_555"), false, "ego.act must not leak filled contenteditable secret");
  assert.match(actCe.changedTextSummary, /\[REDACTED\]/);

  // ego.captureStrip check when sensitive textarea/contenteditable moves across frames
  const strip = await runEgoCaptureStrip({ framesMs: [0, 30], bin: fakeEgoBin, cwd: work }, store);
  assert.equal(strip.ok, true, strip.error);
  const stripStr = JSON.stringify(strip);
  assert.equal(stripStr.includes("NEW_WEBHOOK_SECRET_999"), false, "ego.captureStrip must NEVER leak sensitive textarea text");
  assert.equal(stripStr.includes("NEW_CE_TOKEN_555"), false, "ego.captureStrip must NEVER leak sensitive contenteditable text");
  assert.ok(strip.frames[1].changedRects.length >= 1, "moving sensitive elements should still emit redacted telemetry");
});
