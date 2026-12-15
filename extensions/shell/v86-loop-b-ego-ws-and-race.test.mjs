import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  getEgoState,
  runEgoAct,
  runEgoBrowser,
  runEgoSnapshot,
  runEgoTabAudit,
  runEgoTabGoto,
} from "./codemode-ego.ts";
import {
  classifyModuleImportSafety,
  discoverWorkspaceLibs,
  formatWorkspaceLibsHint,
} from "./codemode-ws-libs.ts";
import { createCodemodeAdapter, registerShellBridgeOps } from "./codemode-adapter.ts";
import { CodemodeSharedStore, resolveCodemodeStateDir } from "./codemode-store.ts";
import { runChronosSchedule } from "./codemode-schedule.ts";
import { V8ReplClient } from "./v8-repl-client.ts";
import { createSubCallLspCollector, createV8ReplHostToolHandler, formatV8ReplResult } from "./codemode-v8-host.ts";
import { CodemodeLibStore } from "./codemode-lib.ts";
import { ShellSession } from "./shell-session.ts";
import { LEAN_CTX_VERSION, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";

const fakeExtRoot = mkdtempSync(join(tmpdir(), "jeito-loop-b-runtime-"));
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

function makeFakeEgoMultiTabBin(dir) {
  const statePath = join(dir, "ego-multitab-state.json");
  const binPath = join(dir, "fake-ego-multitab.mjs");
  const script = `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const STATE_PATH = ${JSON.stringify(statePath)};
function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch {}
  }
  return {
    spaceId: 707,
    nextIdx: 2,
    pages: {
      p1: { label: "p1", url: "https://default.local/", title: "Default Tab", navCount: 0, clicks: [] },
    },
  };
}
function saveState(st) {
  writeFileSync(STATE_PATH, JSON.stringify(st, null, 2));
}

const st = loadState();
const makePageHandle = (pageRec) => {
  const domForUrl = (url) => {
    if (url.includes("mail.example")) {
      return {
        title: "Inbox — Mail",
        buttons: [{ id: "mail-compose", text: "Compose Mail", tag: "button" }],
      };
    }
    if (url.includes("calendly.example")) {
      return {
        title: "Schedule — Calendly",
        buttons: [{ id: "cal-confirm", text: "Confirm Slot", tag: "button" }],
      };
    }
    return {
      title: pageRec.title || "Default Tab",
      buttons: [{ id: "def-btn", text: "Default Action", tag: "button" }],
    };
  };

  const makeMockDom = () => {
    const spec = domForUrl(pageRec.url);
    const elements = spec.buttons.map((b, idx) => {
      const attrs = new Map([["id", b.id], ["type", "button"]]);
      if (pageRec.assignedRefs && pageRec.assignedRefs[b.id]) {
        attrs.set("data-jeito-ref", pageRec.assignedRefs[b.id]);
      }
      const el = {
        tagName: b.tag.toUpperCase(),
        id: b.id,
        innerText: b.text,
        textContent: b.text,
        isConnected: true,
        offsetParent: {},
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => {
          attrs.set(k, String(v));
          if (k === "data-jeito-ref") {
            pageRec.assignedRefs = { ...(pageRec.assignedRefs || {}), [b.id]: String(v) };
            saveState(st);
          }
        },
        getBoundingClientRect: () => ({ x: 20, y: 40 + idx * 50, top: 40 + idx * 50, left: 20, right: 180, bottom: 80 + idx * 50, width: 160, height: 40 }),
        click: () => {
          pageRec.clicks.push({ id: b.id, text: b.text, url: pageRec.url });
          saveState(st);
        },
        scrollIntoView: () => {},
      };
      return el;
    });
    const document = {
      title: spec.title,
      body: { innerText: spec.buttons.map((b) => b.text).join("\\n"), textContent: spec.buttons.map((b) => b.text).join("\\n"), style: [] },
      documentElement: { style: [], clientWidth: 1280, clientHeight: 800, scrollWidth: 1280, scrollHeight: 800 },
      styleSheets: [],
      activeElement: null,
      querySelectorAll: (sel) => {
        if (sel.includes("button") || sel === "*") return elements;
        return [];
      },
      querySelector: (sel) => {
        const m = /data-jeito-ref="([^"]+)"/.exec(sel);
        if (m) return elements.find((e) => e.getAttribute("data-jeito-ref") === m[1]) || null;
        return elements[0] || null;
      },
    };
    const window = {
      location: { href: pageRec.url },
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle: () => ({
        display: "block",
        visibility: "visible",
        opacity: "1",
        position: "static",
        width: "160px",
        height: "40px",
        color: "rgb(0, 0, 0)",
        backgroundColor: "rgb(255, 255, 255)",
        borderColor: "rgb(0, 0, 0)",
        borderRadius: "8px",
        padding: "8px",
        gap: "0px",
        fontSize: "14px",
        zIndex: "auto",
        getPropertyValue: () => "",
      }),
    };
    return { document, window, spec };
  };

  return {
    label: pageRec.label,
    url: async () => pageRec.url,
    title: async () => domForUrl(pageRec.url).title,
    goto: async (u) => {
      pageRec.url = String(u);
      pageRec.navCount = (pageRec.navCount || 0) + 1;
      pageRec.title = domForUrl(pageRec.url).title;
      pageRec.assignedRefs = {};
      saveState(st);
    },
    evaluate: async (fn, arg) => {
      const { document, window } = makeMockDom();
      const prevDoc = globalThis.document;
      const prevWin = globalThis.window;
      globalThis.document = document;
      globalThis.window = window;
      try {
        return await fn(arg);
      } finally {
        globalThis.document = prevDoc;
        globalThis.window = prevWin;
      }
    },
  };
};

const taskObj = {
  spaceId: st.spaceId,
  pages: async () => Object.values(st.pages).map((p) => ({ label: p.label })),
  page: (label) => {
    const rec = st.pages[label];
    if (!rec) throw new Error("Unknown page label: " + label);
    return makePageHandle(rec);
  },
  newPage: async (opts) => {
    // Deliberately simulate real ego-browser assigning p2, p3 OR respecting { as } when provided:
    // Here we simulate real ego-browser assigning permanent native labels p2, p3!
    const nativeLabel = "p" + st.nextIdx++;
    st.pages[nativeLabel] = {
      label: nativeLabel,
      requestedAs: typeof opts === "string" ? opts : opts?.as,
      url: "about:blank",
      title: "",
      navCount: 0,
      clicks: [],
    };
    saveState(st);
    return makePageHandle(st.pages[nativeLabel]);
  },
};

let stdinCode = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdinCode += chunk;

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runner = new AsyncFunction(
  "listTaskSpaces",
  "taskSpace",
  "claimTaskSpace",
  "takeOverTaskSpace",
  stdinCode,
);
await runner(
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
    });
    return captured ?? null;
  } catch {
    return null;
  }
}

function makeFakeRetainCtx(cwd, sid = "test-session") {
  return {
    cwd,
    toolCallId: `tc-${Math.random().toString(36).slice(2, 8)}`,
    sessionManager: { getSessionId: () => sid, getBranch: () => [] },
    modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
    tools: [{ name: "read" }, { name: "edit" }, { name: "write" }, { name: "bash" }],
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

test("1. Named ego.tab(name) creates isolated tabs without clobbering __managed[0], skips reload when already on URL, and isolates @eN refs", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-ego-tabs-"));
  const storeDir = join(work, "store");
  mkdirSync(storeDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const { binPath, statePath } = makeFakeEgoMultiTabBin(work);
  const store = new CodemodeSharedStore(storeDir);

  // 1a. Navigate named tab "gmail" -> must NOT clobber default "p1"!
  const g1 = await runEgoTabGoto("gmail", "https://mail.example/inbox", { bin: binPath, cwd: work }, store);
  assert.equal(g1.ok, true, g1.error);
  assert.equal(g1.tab, "gmail");
  assert.equal(g1.reused, false);
  assert.equal(g1.url, "https://mail.example/inbox");
  assert.equal(g1.title, "Inbox — Mail");
  assert.notEqual(g1.pageLabel, "p1", "explicit named tab 'gmail' must create a new page instead of clobbering __managed[0] (p1)");

  // 1b. Navigate named tab "calendly" -> must create a THIRD distinct page, leaving both p1 and gmail untouched!
  const c1 = await runEgoTabGoto("calendly", "https://calendly.example/slots", { bin: binPath, cwd: work }, store);
  assert.equal(c1.ok, true, c1.error);
  assert.equal(c1.tab, "calendly");
  assert.equal(c1.reused, false);
  assert.notEqual(c1.pageLabel, "p1");
  assert.notEqual(c1.pageLabel, g1.pageLabel);

  // 1c. Re-calling goto on "gmail" with same URL skips reload (reused: true)
  const g2 = await runEgoTabGoto("gmail", "https://mail.example/inbox", { bin: binPath, cwd: work }, store);
  assert.equal(g2.ok, true);
  assert.equal(g2.reused, true);
  assert.equal(g2.pageLabel, g1.pageLabel);

  // Verify mock browser recorded navCount === 1 (not reloaded!) and p1 is still untouched at default.local
  let rawBrowserState = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(rawBrowserState.pages.p1.url, "https://default.local/");
  assert.equal(rawBrowserState.pages[g1.pageLabel].navCount, 1);
  assert.equal(rawBrowserState.pages[c1.pageLabel].navCount, 1);

  // 1d. Re-calling goto with { force: true } forces reload (reused: false, navCount === 2)
  const g3 = await runEgoTabGoto("gmail", "https://mail.example/inbox", { bin: binPath, cwd: work, force: true }, store);
  assert.equal(g3.ok, true);
  assert.equal(g3.reused, false);
  rawBrowserState = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(rawBrowserState.pages[g1.pageLabel].navCount, 2);

  // 1e. Snapshot both tabs -> each gets its own @e1 scoped in state.tabs[name].refs!
  const snapG = await runEgoSnapshot({ page: "gmail", preserveDefaultPage: true, bin: binPath, cwd: work }, store);
  const snapC = await runEgoSnapshot({ page: "calendly", preserveDefaultPage: true, bin: binPath, cwd: work }, store);
  assert.equal(snapG.ok, true);
  assert.equal(snapC.ok, true);
  assert.equal(snapG.refs["@e1"]?.text, "Compose Mail");
  assert.equal(snapC.refs["@e1"]?.text, "Confirm Slot");

  const persisted = getEgoState(store);
  assert.equal(persisted.tabs?.gmail?.refs?.["@e1"]?.text, "Compose Mail");
  assert.equal(persisted.tabs?.calendly?.refs?.["@e1"]?.text, "Confirm Slot");

  // 1f. Act on @e1 in "gmail" vs "calendly" -> strictly clicks each tab's own button!
  const actG = await runEgoAct("@e1", "click", { page: "gmail", preserveDefaultPage: true, bin: binPath, cwd: work }, store);
  const actC = await runEgoAct("@e1", "click", { page: "calendly", preserveDefaultPage: true, bin: binPath, cwd: work }, store);
  assert.equal(actG.ok, true, actG.error);
  assert.equal(actC.ok, true, actC.error);

  rawBrowserState = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(rawBrowserState.pages[g1.pageLabel].clicks.map((x) => x.id), ["mail-compose"]);
  assert.deepEqual(rawBrowserState.pages[c1.pageLabel].clicks.map((x) => x.id), ["cal-confirm"]);

  // 1g. runEgoTabAudit runs page.audit() on the named tab
  const audC = await runEgoTabAudit("calendly", { checkLayout: true, bin: binPath, cwd: work }, store);
  assert.equal(audC.ok, true, audC.error);
  assert.equal(audC.tab, "calendly");
  assert.equal(audC.value?.title, "Schedule — Calendly");
});

test("2. Fluent ego.tab(name) works end-to-end across V8 REPL, Node-bridge, and QuickJS", async (t) => {
  const realNative = await loadRealQuickJsNative();
  assert.ok(realNative, "real Pi QuickJS native codemode required");

  const work = mkdtempSync(join(tmpdir(), "jeito-ego-tab-parity-"));
  const { binPath } = makeFakeEgoMultiTabBin(work);
  const prevEgoBin = process.env.JEITO_EGO_BIN;
  process.env.JEITO_EGO_BIN = binPath;
  const sessions = [];
  t.after(async () => {
    if (prevEgoBin === undefined) delete process.env.JEITO_EGO_BIN;
    else process.env.JEITO_EGO_BIN = prevEgoBin;
    for (const s of sessions) {
      await s.session.dispose().catch(() => {});
      rmSync(resolveCodemodeStateDir({ sessionId: s.id }), { recursive: true, force: true });
    }
    rmSync(work, { recursive: true, force: true });
  });

  const script = [
    `const t1 = ego.tab("gmail");`,
    `const g1 = await t1.goto("https://mail.example/inbox");`,
    `const g2 = await t1.goto("https://mail.example/inbox");`,
    `const snap = await t1.snapshot();`,
    `const acted = await t1.act("@e1", "click");`,
    `const ev = await t1.eval("return { title: await page.title() };");`,
    `const aud = await t1.audit({ checkLayout: true });`,
    `return {`,
    `  g1Reused: g1.reused,`,
    `  g2Reused: g2.reused,`,
    `  g1Tab: g1.tab,`,
    `  snapCount: snap.count,`,
    `  snapTab: snap.tab,`,
    `  actedOk: acted.ok,`,
    `  evalTitle: ev.value?.title,`,
    `  auditTitle: aud.value?.title,`,
    `};`,
  ].join("\n");

  for (const interp of ["v8", "node", "quickjs"]) {
    const sid = `tab-parity-${interp}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const session = new ShellSession({ appendEntry() {} }, { root: fakeRuntime.root, binary: fakeRuntime.binary });
    session.setSessionId(sid);
    sessions.push({ session, id: sid });
    registerShellBridgeOps({ session, fallbackSessionKey: sid });
    const adapter = createCodemodeAdapter(realNative, session, {
      sessionKey: sid,
      defaultInterpreter: "v8",
      foregroundWaitSeconds: 30,
    });
    const res = await adapter.execute(`call-${interp}`, { code: script, interpreter: interp }, undefined, undefined, makeFakeRetainCtx(work, sid));
    assert.notEqual(res.isError, true, `${interp} failed:\n${res.content.map((b) => b.text).join("\n")}`);
    const parsed = res.structuredContent?.value ?? (() => {
      const txt = res.content.map((b) => b.text).join("\n");
      const s = txt.indexOf("{");
      const e = txt.lastIndexOf("}");
      return JSON.parse(txt.slice(s, e + 1));
    })();
    assert.equal(parsed.g1Reused, false, `${interp}: first goto should not be reused`);
    assert.equal(parsed.g2Reused, true, `${interp}: second goto to same URL must be reused`);
    assert.equal(parsed.g1Tab, "gmail", `${interp}: tab name`);
    assert.ok(parsed.snapCount >= 1, `${interp}: snapshot count`);
    assert.equal(parsed.snapTab, "gmail", `${interp}: snapshot tab`);
    assert.equal(parsed.actedOk, true, `${interp}: act ok`);
    assert.equal(parsed.evalTitle, "Inbox — Mail", `${interp}: eval title`);
    assert.equal(parsed.auditTitle, "Inbox — Mail", `${interp}: audit title`);
  }
});

test("3. Fail-closed <5ms AST ws.* classifier, lazy auto-import + [heap: ws.*], unsafe refusal before import(), and 1-time receipt hint", async (t) => {
  const realNative = await loadRealQuickJsNative();
  assert.ok(realNative, "real Pi QuickJS native codemode required");

  const work = mkdtempSync(join(tmpdir(), "jeito-ws-libs-"));
  mkdirSync(join(work, "apply"), { recursive: true });
  mkdirSync(join(work, "scripts"), { recursive: true });
  const canaryPath = join(work, "CANARY_SHOULD_NOT_EXIST.txt");

  // Safe library with pure constants, path/os helpers, exported fns, and import.meta.main CLI guard
  writeFileSync(
    join(work, "apply", "mailHelper.mjs"),
    [
      `import { join } from "node:path";`,
      `import { homedir } from "node:os";`,
      `const BASE_DIR = join(homedir(), ".config", "demo-app");`,
      `export const DEFAULT_LIMIT = 25;`,
      `export function sumScores(xs) { return xs.reduce((a, b) => a + b, 0); }`,
      `export async function listItems(prefix = "item") { return [prefix + "-1", prefix + "-2"]; }`,
      `if (import.meta.main) {`,
      `  console.log("CLI entry only", BASE_DIR);`,
      `  process.exit(0);`,
      `}`,
    ].join("\n"),
  );

  // Safe library using process.argv[1] === fileURLToPath(import.meta.url) guard
  writeFileSync(
    join(work, "scripts", "argvGuarded.mjs"),
    [
      `import { resolve } from "node:path";`,
      `import { fileURLToPath } from "node:url";`,
      `export function greet(name) { return "hello " + name; }`,
      `if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {`,
      `  console.log(greet("cli"));`,
      `}`,
    ].join("\n"),
  );

  // Unsafe CLI script with unguarded top-level side effect (writes canary file if ever imported!)
  writeFileSync(
    join(work, "scripts", "unsafeCli.mjs"),
    [
      `import { writeFileSync } from "node:fs";`,
      `export function noop() { return 1; }`,
      `writeFileSync(${JSON.stringify(canaryPath)}, "BOOM");`,
    ].join("\n"),
  );

  // Unsafe module with `if (import.meta.main) {} else { sideEffect() }`
  writeFileSync(
    join(work, "scripts", "unsafeElse.mjs"),
    [
      `import { writeFileSync } from "node:fs";`,
      `export const X = 1;`,
      `if (import.meta.main) {`,
      `  console.log("main");`,
      `} else {`,
      `  writeFileSync(${JSON.stringify(canaryPath)}, "ELSE_BOOM");`,
      `}`,
    ].join("\n"),
  );

  // Unsafe module importing an unsafe local relative module (transitive check!)
  writeFileSync(
    join(work, "scripts", "transitiveBad.mjs"),
    [
      `import { noop } from "./unsafeCli.mjs";`,
      `export function wrap() { return noop() + 1; }`,
    ].join("\n"),
  );

  // Test file that must be skipped by discovery
  writeFileSync(join(work, "apply", "test_mailHelper.mjs"), `export function ignoreMe() { return 1; }\n`);

  const sid = `ws-libs-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const session = new ShellSession({ appendEntry() {} }, { root: fakeRuntime.root, binary: fakeRuntime.binary });
  session.setSessionId(sid);
  t.after(async () => {
    await session.dispose().catch(() => {});
    rmSync(resolveCodemodeStateDir({ sessionId: sid }), { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });

  // 3a. Direct classifier checks
  const disc = discoverWorkspaceLibs(work);
  const byStem = Object.fromEntries(disc.candidates.map((c) => [c.stem, c]));
  assert.equal(byStem.mailHelper?.importSafe, true);
  assert.equal(byStem.argvGuarded?.importSafe, true);
  assert.equal(byStem.unsafeCli?.importSafe, false);
  assert.equal(byStem.unsafeCli?.violation?.line, 3);
  assert.equal(byStem.unsafeElse?.importSafe, false);
  assert.equal(byStem.unsafeElse?.violation?.line, 3);
  assert.equal(byStem.transitiveBad?.importSafe, false);
  assert.match(byStem.transitiveBad?.reason ?? "", /unsafeCli\.mjs:3/);
  assert.equal("test_mailHelper" in byStem, false, "test_*.mjs files must be skipped by discovery");
  const hint = formatWorkspaceLibsHint(work);
  assert.ok(hint?.includes("ws.mailHelper ("), `unexpected hint: ${hint}`);
  assert.ok(hint?.includes("ws.argvGuarded ("), `unexpected hint: ${hint}`);
  assert.equal(hint?.includes("unsafeCli"), false);

  // 3b. Live V8 codemode execution: first receipt surfaces [Workspace libs: ...], second omits it,
  //     ws.mailHelper lazy-imports and caches in [heap: ws.mailHelper(...)], unsafeCli refused BEFORE import()!
  registerShellBridgeOps({ session, fallbackSessionKey: sid });
  const adapter = createCodemodeAdapter(realNative, session, {
    sessionKey: sid,
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });

  // Turn 1: call ws.mailHelper.listItems() directly -> auto-imports, caches in [heap: ws.mailHelper(...)], emits 1-line hint!
  const turn1 = await adapter.execute(
    "ws-1",
    {
      code: `const items = await ws.mailHelper.listItems("job"); const total = await ws.mailHelper.sumScores([10, 20, 12]); return { items, total };`,
      interpreter: "v8",
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  assert.notEqual(turn1.isError, true, turn1.content.map((b) => b.text).join("\n"));
  assert.deepEqual(turn1.structuredContent?.value, { items: ["job-1", "job-2"], total: 42 });
  const t1AllText = turn1.content.map((b) => b.text).join("\n");
  assert.match(t1AllText, /\[Workspace libs:.*ws\.mailHelper/, `first receipt must surface [Workspace libs: ...] hint:\n${t1AllText}`);
  assert.match(t1AllText, /heap:.*ws\.mailHelper/, `first receipt must show ws.mailHelper in live [heap:]:\n${t1AllText}`);

  // Turn 2: await ws.argvGuarded & synchronous property read on cached ws.mailHelper -> no duplicate [Workspace libs:] hint
  const turn2 = await adapter.execute(
    "ws-2",
    {
      code: `const mod = await ws.argvGuarded; return { g: mod.greet("world"), cachedLimit: ws.mailHelper.DEFAULT_LIMIT };`,
      interpreter: "v8",
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  assert.notEqual(turn2.isError, true, turn2.content.map((b) => b.text).join("\n"));
  assert.deepEqual(turn2.structuredContent?.value, { g: "hello world", cachedLimit: 25 });
  const t2AllText = turn2.content.map((b) => b.text).join("\n");
  assert.equal(t2AllText.includes("[Workspace libs:"), false, "second codemode receipt must not repeat [Workspace libs:] hint");

  // Turn 3: accessing ws.unsafeCli MUST refuse BEFORE import() with offending line number & ZERO canary file created!
  const turn3 = await adapter.execute(
    "ws-3",
    {
      code: `return await ws.unsafeCli.noop();`,
      interpreter: "v8",
    },
    undefined,
    undefined,
    makeFakeRetainCtx(work),
  );
  assert.equal(turn3.isError, true);
  const t3Text = turn3.content.map((b) => b.text).join("\n");
  assert.match(t3Text, /not importSafe/i);
  assert.match(t3Text, /unsafeCli\.mjs:3/);
  assert.equal(existsSync(canaryPath), false, "unsafeCli.mjs MUST NEVER be imported or executed!");
});

test("4. verify.race __ctx provides { dir, fs, fsp, path, assert } so async ({ dir, fs }) closures never shadow fs with undefined", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-chronos-ctx-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const res = await runChronosSchedule({
    cwd: work,
    actors: 2,
    schedules: 2,
    setup: `async ({ dir, fs, path }) => { fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ count: 0 })); }`,
    actor: `async ({ dir, fsp, path, actorIndex }) => { await fsp.writeFile(path.join(dir, "actor-" + actorIndex + ".txt"), "ok"); }`,
    invariant: `async ({ dir, fs, path, assert }) => { assert.equal(fs.existsSync(path.join(dir, "state.json")), true); assert.equal(fs.existsSync(path.join(dir, "actor-0.txt")), true); assert.equal(fs.existsSync(path.join(dir, "actor-1.txt")), true); }`,
  });
  assert.equal(res.ok, true, `runChronosSchedule failed: ${JSON.stringify(res.violations)}`);
  assert.equal(res.schedulesRun, 2);
});

test("5. Wave 3B: V8 non-throwing structured lsp_validate, $last, proxy JSON/Symbol safety, cross-realm fetch/localStorage sync + reset, and <20L heap receipt", async (t) => {
  const realNative = await loadRealQuickJsNative();
  assert.ok(realNative, "real Pi QuickJS native codemode required");

  const work = mkdtempSync(join(tmpdir(), "jeito-wave3b-v8-"));
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(
    join(work, "src", "pricing.ts"),
    [
      `export async function fetchPrice(sku: string): Promise<{ sku: string; price: number; token: string | null }> {`,
      `  const res = await fetch("https://api.example/price/" + sku);`,
      `  const body = await res.json();`,
      `  const token = typeof localStorage !== "undefined" ? localStorage.getItem("tok") : null;`,
      `  return { sku, price: body.price, token };`,
      `}`,
      `export function computePrice(unit: number, qty: number): number { return unit * qty; }`,
      `export function sumList(xs: number[]): number { return xs.reduce((a, b) => a + b, 0); }`,
    ].join("\n") + "\n",
  );

  const sid = `wave3b-v8-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const session = new ShellSession({ appendEntry() {} }, { root: fakeRuntime.root, binary: fakeRuntime.binary });
  session.setSessionId(sid);
  const libStore = new CodemodeLibStore(join(work, ".state"));
  const fakeExecCtx = {
    executeTool: async (tool) => {
      if (tool === "lsp_validate") {
        return {
          isError: true,
          result: {
            content: [{ type: "text", text: "broken.ts:1:1 TS2322" }],
            structuredContent: { ok: false, status: "error", clean: false, checked: 1, errors: 2, files: [{ path: "broken.ts", status: "error" }] },
          },
        };
      }
      if (tool === "bad_refusal") {
        return {
          isError: true,
          result: {
            content: [{ type: "text", text: "INVALID CALL: missing path" }],
            structuredContent: { ok: false, error: "INVALID CALL: missing path" },
          },
        };
      }
      return { isError: false, result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } } };
    },
  };
  const repl = new V8ReplClient({
    cwd: work,
    sessionDir: join(work, ".state"),
    toolHandler: createV8ReplHostToolHandler({
      execCtx: fakeExecCtx,
      cwd: work,
      resolveBridgeOp: () => undefined,
      libStore,
    }),
  });
  t.after(async () => {
    await repl.dispose().catch(() => {});
    await session.dispose().catch(() => {});
    rmSync(resolveCodemodeStateDir({ sessionId: sid }), { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });

  // 5a. Non-throwing structured lsp_validate error + throwing INVALID CALL refusal
  const r1 = await repl.eval(`
    const lsp = await lsp_validate(["broken.ts"]);
    let threwInvalid = false;
    try { await tools.bad_refusal({}); } catch (e) { threwInvalid = /INVALID CALL/.test(e.message); }
    return { lspOk: lsp.ok, lspErrors: lsp.errors, lspStatus: lsp.status, threwInvalid };
  `);
  assert.equal(r1.ok, true, r1.error);
  assert.deepEqual(r1.value, { lspOk: false, lspErrors: 2, lspStatus: "error", threwInvalid: true });

  // 5b. $last resolves previous return value without ReferenceError + Proxy toJSON/Symbol safety
  const r2 = await repl.eval(`
    const prev = await $last;
    return {
      prevErrors: prev?.lspErrors,
      toolsJson: JSON.stringify(tools),
      gitJson: JSON.stringify(git),
      wsJson: JSON.stringify(ws),
      gitStr: String(git),
    };
  `);
  assert.equal(r2.ok, true, r2.error);
  assert.equal(r2.value.prevErrors, 2);
  assert.equal(r2.value.toolsJson, "{}");
  assert.equal(r2.value.gitJson, "{}");
  assert.equal(r2.value.wsJson, "{}");
  assert.equal(r2.value.gitStr, "[object jeito.git]");

  // 5c. Cross-realm globalThis.fetch + localStorage sync into imported ESM .ts module + reset() cleanup
  const r3 = await repl.eval(`
    globalThis.fetch = async (url) => new Response(JSON.stringify({ price: 123, url }), { status: 200 });
    globalThis.localStorage = { getItem: (k) => k === "tok" ? "live-tok" : null };
    const mod = await import("./src/pricing.ts");
    return await mod.fetchPrice("sku-9");
  `);
  assert.equal(r3.ok, true, r3.error);
  assert.deepEqual(r3.value, { sku: "sku-9", price: 123, token: "live-tok" });
  await repl.reset();
  const r3After = await repl.eval(`return { noLS: typeof globalThis.localStorage === "undefined", fetchClean: !String(globalThis.fetch).includes("price: 123") };`);
  assert.equal(r3After.ok, true, r3After.error);
  assert.deepEqual(r3After.value, { noLS: true, fetchClean: true });

  // 5d. probe() variadic positional args + 1-arg array auto-fallback
  const r4 = await repl.eval(`
    const multi = await probe("src/pricing.ts::computePrice", 150, 3);
    const arr = await probe("src/pricing.ts::sumList", [10, 20, 30]);
    return { multiOk: multi.ok, multiOut: multi.results?.[0]?.output, arrOk: arr.ok, arrSingle: arr.singleArrayInput, arrOut: arr.results?.[0]?.output };
  `);
  assert.equal(r4.ok, true, r4.error);
  assert.deepEqual(r4.value, { multiOk: true, multiOut: 450, arrOk: true, arrSingle: true, arrOut: 60 });

  // 5e. <20L follow-up V8 cell keeps heap: visible in 1-line receipt
  registerShellBridgeOps({ session, fallbackSessionKey: sid });
  const adapter = createCodemodeAdapter(realNative, session, {
    sessionKey: sid,
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });
  const c1 = await adapter.execute("h1", { code: `const savedItems = [1, 2, 3]; return savedItems.length;`, interpreter: "v8" }, undefined, undefined, makeFakeRetainCtx(work, sid));
  assert.notEqual(c1.isError, true);
  const c2 = await adapter.execute("h2", { code: `return savedItems.reduce((a, b) => a + b, 0);`, interpreter: "v8" }, undefined, undefined, makeFakeRetainCtx(work, sid));
  assert.notEqual(c2.isError, true);
  const c2Text = c2.content.map((b) => b.text).join("\n");
  assert.match(c2Text, /heap:.*savedItems/, `<20L cell with non-empty heap must keep heap: footer:\n${c2Text}`);
});

test("6. Wave 3B: ws.* fair round-robin scan cap, pure helper/IIFE safety, typed signatures + ws.$signatures, mtime reload, and verify.race setup_error honesty", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-wave3b-ws-race-"));
  mkdirSync(join(work, "src", "lib"), { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 30 root files must NOT starve src/lib/gmail.mjs
  for (let i = 0; i < 30; i++) {
    writeFileSync(join(work, `root${String(i).padStart(2, "0")}.mjs`), `export const V${i} = ${i};\n`);
  }
  const gmailPath = join(work, "src", "lib", "gmail.mjs");
  writeFileSync(
    gmailPath,
    [
      `function mkTag(p) { return p + ":v1"; }`,
      `const TAG = mkTag("mail");`,
      `const MAP = (() => ({ inbox: "INBOX_1" }))();`,
      `export async function fetchMail({ sinceDays = 7, limit = 20 } = {}) { return { tag: TAG, folder: MAP.inbox, sinceDays, limit }; }`,
      `export async function listCalendarEvents({ timeMin, maxResults = 10 } = {}) { return { timeMin: timeMin ?? null, maxResults }; }`,
    ].join("\n") + "\n",
  );
  // Impure IIFE must still fail closed!
  writeFileSync(
    join(work, "src", "lib", "badIife.mjs"),
    `import { writeFileSync } from "node:fs";\nconst X = (() => { writeFileSync("nope.txt", "x"); return 1; })();\nexport function f() { return X; }\n`,
  );

  const disc = discoverWorkspaceLibs(work);
  const byStem = Object.fromEntries(disc.candidates.map((c) => [c.stem, c]));
  assert.equal(byStem.gmail?.importSafe, true, `src/lib/gmail.mjs must not be starved and pure helper/IIFE must pass: ${byStem.gmail?.reason}`);
  assert.equal(byStem.badIife?.importSafe, false, "impure IIFE must still fail closed");
  assert.equal(byStem.gmail.signatures.fetchMail, "async fetchMail({ sinceDays?, limit? })");
  assert.equal(byStem.gmail.signatures.listCalendarEvents, "async listCalendarEvents({ timeMin?, maxResults? })");

  const hint = formatWorkspaceLibsHint(work);
  assert.ok(hint?.includes("async fetchMail({ sinceDays?, limit? })"), `hint must include typed signature preview:\n${hint}`);

  // V8 ws.$signatures + mtime auto-reload when file advances on disk
  const repl = new V8ReplClient({ cwd: work, sessionDir: join(work, ".state") });
  t.after(() => repl.dispose().catch(() => {}));
  const r1 = await repl.eval(`return { sigs: ws.$signatures.gmail, res: await ws.gmail.fetchMail({ sinceDays: 5 }) };`);
  assert.equal(r1.ok, true, r1.error);
  assert.equal(r1.value.sigs.fetchMail, "async fetchMail({ sinceDays?, limit? })");
  assert.equal(r1.value.res.folder, "INBOX_1");

  await new Promise((r) => setTimeout(r, 25));
  writeFileSync(
    gmailPath,
    [
      `function mkTag(p) { return p + ":v2"; }`,
      `const TAG = mkTag("mail");`,
      `const MAP = (() => ({ inbox: "INBOX_2" }))();`,
      `export async function fetchMail({ sinceDays = 7, limit = 20 } = {}) { return { tag: TAG, folder: MAP.inbox, sinceDays, limit }; }`,
    ].join("\n") + "\n",
  );
  const r2 = await repl.eval(`return await ws.gmail.fetchMail({ sinceDays: 5 });`);
  assert.equal(r2.ok, true, r2.error);
  assert.equal(r2.value.folder, "INBOX_2", "ws.gmail must auto-reload when disk mtime advances");

  // verify.race setup failure reports status: "setup_error", real TypeError line, and failingSeed: null
  const raceSetupErr = await runChronosSchedule({
    cwd: work,
    actors: 2,
    schedules: 4,
    setup: `async () => { const missing = null; missing.explodeNow(); }`,
    actor: `async () => {}`,
  });
  assert.equal(raceSetupErr.ok, false);
  assert.equal(raceSetupErr.status, "setup_error");
  assert.equal(raceSetupErr.failingSeed, null);
  assert.equal(raceSetupErr.reproducible, false);
  assert.match(raceSetupErr.text, /\[CHRONOS SETUP_ERROR\]/);
  assert.match(raceSetupErr.text, /TypeError: Cannot read properties of null/);
  assert.equal(raceSetupErr.text.includes("[CHRONOS VIOLATION]"), false);
});

test("Wave 3 Integration: ws.* allows pure String.prototype, existsSync/statSync, Object.assign(fresh), and static non-secret JSON assets while blocking secrets/writes; V8 records details.subCallLsp", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-w3-ws-lsp-"));
  mkdirSync(join(work, "apply"), { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Safe Career-style modules: policy.mjs (static sibling JSON + local Set loop), models.mjs (.filter(Boolean)), db.mjs (Object.assign(Object.create(null), ...)), browser.mjs (existsSync path selection)
  writeFileSync(join(work, "apply", "agencies.json"), JSON.stringify(["Acme Recruiting", { company: "Beta-Co" }]));
  writeFileSync(
    join(work, "apply", "models.mjs"),
    [
      `function parseList(raw, defs) { const xs = String(raw ?? "").split(",").map((s) => s.trim().replace(/^@/, "")).filter(Boolean); return Object.freeze(xs.length ? xs : [...defs]); }`,
      `export const WRITER_MODELS = parseList(process.env.WRITER_MODELS, ["m1"]);`,
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(work, "apply", "policy.mjs"),
    [
      `import { readFileSync } from "node:fs";`,
      `import { WRITER_MODELS } from "./models.mjs";`,
      `const AGENCIES = JSON.parse(readFileSync(new URL("./agencies.json", import.meta.url), "utf8"));`,
      `const AGENCY_ORGS = new Set();`,
      `for (const entry of AGENCIES) { if (typeof entry === "string") AGENCY_ORGS.add(entry.toLowerCase()); }`,
      `export function isAgency(name) { return AGENCY_ORGS.has(String(name).toLowerCase()) && WRITER_MODELS.length > 0; }`,
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(work, "apply", "db.mjs"),
    [
      `import { existsSync, statSync } from "node:fs";`,
      `import { isAgency } from "./policy.mjs";`,
      `const BIN = process.env.MY_BIN || (existsSync("/usr/bin/env") ? "/usr/bin/env" : "env");`,
      `const HAS_STAT = typeof statSync === "function";`,
      `export const POLICY = Object.freeze({ aliases: Object.freeze(Object.assign(Object.create(null), { foo: "bar" })) });`,
      `export function queryInfo() { return { bin: BIN, hasStat: HAS_STAT, agency: isAgency("acme recruiting") }; }`,
    ].join("\n") + "\n",
  );
  // Unsafe: readFileSync on sensitive file (.env / credentials.json) or dynamic path MUST stay blocked!
  writeFileSync(
    join(work, "apply", "badSecretRead.mjs"),
    `import { readFileSync } from "node:fs";\nexport const SEC = readFileSync(new URL("./credentials.json", import.meta.url), "utf8");\n`,
  );
  writeFileSync(
    join(work, "apply", "badEnvRead.mjs"),
    `import { readFileSync } from "node:fs";\nexport const ENV = readFileSync(process.env.SECRET_PATH || ".env", "utf8");\n`,
  );

  const disc = discoverWorkspaceLibs(work);
  const byStem = Object.fromEntries(disc.candidates.map((c) => [c.stem, c]));
  assert.equal(byStem.models?.importSafe, true, byStem.models?.reason);
  assert.equal(byStem.policy?.importSafe, true, byStem.policy?.reason);
  assert.equal(byStem.db?.importSafe, true, byStem.db?.reason);
  assert.equal(byStem.badSecretRead?.importSafe, false, "credentials.json readFileSync must remain blocked");
  assert.equal(byStem.badEnvRead?.importSafe, false, "dynamic/.env readFileSync must remain blocked");

  // Cross-organ V8 subCallLsp collector -> details.subCallLsp
  const { EvidenceStore } = await import("./codemode-evidence.ts");
  const stateDir = join(work, ".state");
  const repl = new V8ReplClient({ cwd: work, sessionDir: stateDir });
  t.after(() => repl.dispose().catch(() => {}));
  const lspCollector = createSubCallLspCollector();
  const evidenceStore = new EvidenceStore("w3-lsp-test", stateDir);
  repl.setToolHandler(createV8ReplHostToolHandler({
    execCtx: {
      cwd: work,
      async executeTool(name) {
        if (name === "lsp_validate") {
          return {
            isError: true,
            result: {
              isError: true,
              content: [{ type: "text", text: "broken.ts:1:1 TS2322" }],
              structuredContent: {
                ok: false,
                status: "error",
                clean: false,
                checked: 1,
                errors: 1,
                files: [{ path: "broken.ts", status: "error", diagnostics: [{ line: 1, severity: 1, message: "TS2322" }] }],
              },
            },
          };
        }
        return { isError: false, result: { content: [{ type: "text", text: "ok" }] } };
      },
    },
    cwd: work,
    resolveBridgeOp: () => undefined,
    libStore: new CodemodeLibStore(),
    evidenceStore,
    lspCollector,
  }));
  const evalRes = await repl.eval(`const r = await lsp_validate(["broken.ts"]); return { ok: r.ok };`);
  const formatted = formatV8ReplResult(evalRes, { evidenceStore, cellId: "cm-lsp", subCallLsp: lspCollector.snapshot() });
  assert.deepEqual(formatted.details.subCallLsp, {
    failedFiles: ["broken.ts"],
    checkedFiles: ["broken.ts"],
    clean: false,
    hadExplicitPaths: true,
  });
});

test("Wave 3C: Unix-socket bridge forwards details.subCallLsp for interpreter: 'node' and 'python3' identically to V8 & QuickJS", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-w3c-bridge-lsp-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const { createCompletionClaimGate } = await import("../guidepin/completion-claim-gate.ts");
  const sid = `w3c-bridge-lsp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const session = new ShellSession({ appendEntry() {} }, { root: fakeRuntime.root, binary: fakeRuntime.binary });
  session.setSessionId(sid);
  t.after(async () => {
    await session.dispose?.();
    rmSync(resolveCodemodeStateDir(sid), { recursive: true, force: true });
  });
  const adapter = createCodemodeAdapter(
    {
      name: "codemode",
      parameters: { type: "object", properties: { code: { type: "string" } } },
      execute: async () => ({ content: [{ type: "text", text: "unused" }] }),
    },
    session,
    { sessionKey: sid },
  );

  let failMode = true;
  const makeCtx = () => ({
    cwd: work,
    toolCallId: `tc-${Math.random().toString(36).slice(2)}`,
    retainToolCalls() {
      const ac = new AbortController();
      return {
        signal: ac.signal,
        release: async () => {},
        collectUnreported: (u) => ({ usage: u }),
      };
    },
    async executeTool(name, args) {
      if (name === "lsp_validate") {
        const target = Array.isArray(args?.paths) ? args.paths[0] : "src/broken.ts";
        if (failMode) {
          return {
            isError: true,
            result: {
              isError: true,
              content: [{ type: "text", text: `${target}:4:2 TS2322` }],
              structuredContent: {
                ok: false,
                status: "error",
                clean: false,
                checked: 1,
                errors: 1,
                files: [{ path: target, status: "error", diagnostics: [{ line: 4, severity: 1, message: "TS2322" }] }],
              },
            },
          };
        }
        return {
          isError: false,
          result: {
            isError: false,
            content: [{ type: "text", text: `${target}: clean` }],
            structuredContent: {
              ok: true,
              status: "success",
              clean: true,
              checked: 1,
              errors: 0,
              files: [{ path: target, status: "clean" }],
            },
          },
        };
      }
      return { isError: false, result: { content: [{ type: "text", text: "ok" }] } };
    },
  });

  const gate = createCompletionClaimGate();

  // 1. Node interpreter: failing lsp_validate populates details.subCallLsp and blocks guidepin completion claim
  failMode = true;
  const nodeFail = await adapter.execute(
    "cm-node-fail",
    { interpreter: "node", code: `const r = await tools.lsp_validate({ paths: ["src/broken.ts"] }); return { ok: r.ok };` },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.deepEqual(nodeFail.details?.subCallLsp, {
    failedFiles: ["src/broken.ts"],
    checkedFiles: ["src/broken.ts"],
    clean: false,
    hadExplicitPaths: true,
  });
  gate.observeToolResult({
    toolName: "codemode",
    args: { interpreter: "node", code: "lsp_validate" },
    resultText: nodeFail.content[0].text,
    isError: false,
    details: nodeFail.details,
  });
  assert.deepEqual(gate.snapshot().unresolvedLspErrorFiles, ["src/broken.ts"]);

  // 2. Python3 interpreter: passing lsp_validate clears unresolvedLspErrorFiles in guidepin!
  failMode = false;
  const pyPass = await adapter.execute(
    "cm-py-pass",
    { interpreter: "python3", code: `r = jeito.lsp_validate(["src/broken.ts"])\nprint(r.get("clean"))` },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.deepEqual(pyPass.details?.subCallLsp, {
    failedFiles: [],
    checkedFiles: ["src/broken.ts"],
    clean: true,
    hadExplicitPaths: true,
  });
  gate.observeToolResult({
    toolName: "codemode",
    args: { interpreter: "python3", code: "lsp_validate" },
    resultText: pyPass.content[0].text,
    isError: false,
    details: pyPass.details,
  });
  assert.deepEqual(gate.snapshot().unresolvedLspErrorFiles, []);
});
