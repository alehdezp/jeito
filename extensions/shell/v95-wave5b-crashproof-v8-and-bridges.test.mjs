// Wave 5B L3 Verification Suite: Crash-Proof Cross-Realm V8 Workbench, V8<->Node Parity,
// Config CST .toJSON(), <12 KB Verbatim ShapeDigest, Options-Object verify.perturb,
// probe.test { append: true } Hint, // @patch Error Metadata, and && cmdFamily Order.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createCodemodeAdapter, registerShellBridgeOps } from "./codemode-adapter.ts";
import { getEvidenceStore } from "./codemode-evidence.ts";
import { formatProbeGraduateHint, runProbeTest } from "./codemode-probe.ts";
import { formatV8ReplResult } from "./codemode-v8-host.ts";
import { formatReturnForModel } from "./shape-projector.ts";
import { ShellSession } from "./shell-session.ts";
import { normalizeVerificationCommand } from "./shell-output.mjs";
import { createJsoncCstDocument, createTomlCstDocument, createYamlCstDocument } from "./v8-config-cst.ts";
import { runVerifyPerturb } from "./v8-fuzz-and-perturb.ts";
import { V8ReplClient } from "./v8-repl-client.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeHash(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, 8).toUpperCase();
}

function makeAdapterHarness(workDir, sessionId) {
  const session = new ShellSession({ appendEntry() {} }, { root: workDir, binary: "/bin/sh" });
  session.setSessionId(sessionId);
  registerShellBridgeOps({ session, fallbackSessionKey: sessionId });
  const native = {
    name: "codemode",
    label: "codemode",
    description: "Run JS/TS",
    parameters: { type: "object", properties: { code: { type: "string" } } },
    async execute() {
      return { content: [{ type: "text", text: "quickjs-stub" }], details: {} };
    },
  };
  const adapter = createCodemodeAdapter(native, session, {
    defaultInterpreter: "v8",
    foregroundWaitSeconds: 30,
  });
  const ctx = {
    cwd: workDir,
    toolCallId: `tc-${sessionId}`,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => workDir,
      getBranch: () => [],
    },
    retainToolCalls: () => ({
      signal: new AbortController().signal,
      release: async () => {},
      collectUnreported: (u) => ({ usage: u }),
    }),
    getActiveTools: () => [{ name: "read" }, { name: "write" }, { name: "edit" }, { name: "bash" }, { name: "codemode" }],
    executeTool: async (name, args) => {
      if (name === "read") {
        const rawPath = String(args?.path ?? "").replace(/:(?:full|raw)$/i, "");
        const abs = resolve(workDir, rawPath);
        if (!existsSync(abs)) {
          const result = {
            isError: true,
            content: [{ type: "text", text: `ENOENT: ${rawPath}` }],
            structuredContent: { ok: false, error: `ENOENT: ${rawPath}` },
          };
          return { toolCall: { id: "t-read", name, arguments: args }, result, isError: true };
        }
        const rawText = readFileSync(abs, "utf8");
        const hash = makeHash(rawText);
        const result = {
          isError: false,
          content: [{ type: "text", text: `[${rawPath}#${hash}]\n${rawText}` }],
          structuredContent: { ok: true, path: rawPath, hash, rawText, text: `[${rawPath}#${hash}]\n${rawText}` },
        };
        return { toolCall: { id: "t-read", name, arguments: args }, result, isError: false };
      }
      if (name === "write") {
        const rel = String(args?.path ?? "");
        const abs = resolve(workDir, rel);
        mkdirSync(resolve(abs, ".."), { recursive: true });
        writeFileSync(abs, String(args?.content ?? ""), "utf8");
        const content = readFileSync(abs, "utf8");
        const hash = makeHash(content);
        const result = {
          isError: false,
          content: [{ type: "text", text: `Wrote ${rel}` }],
          structuredContent: { ok: true, path: rel, hash, bytes: Buffer.byteLength(content, "utf8") },
        };
        return { toolCall: { id: "t-write", name, arguments: args }, result, isError: false };
      }
      const result = {
        isError: false,
        content: [{ type: "text", text: "{}" }],
        structuredContent: { ok: true },
      };
      return { toolCall: { id: "t-other", name, arguments: args }, result, isError: false };
    },
  };
  return { adapter, ctx, session };
}

test("1. Closed DatabaseSync on V8 heap never crashes collectWorldState + s.clear(name?) & fs.withTempDir work live", async (t) => {
  const work = makeTempDir("jeito-w5b-heap-");
  const sessDir = makeTempDir("jeito-w5b-heap-sess-");
  const repl = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  });

  // Cell 1: create and close DatabaseSync on top-level heap
  const r1 = await repl.eval(`
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE items(id INT, label TEXT); INSERT INTO items VALUES (1, 'alpha');");
    const rows = db.prepare("SELECT id, label FROM items").all();
    db.close();
    return { count: rows.length, first: rows[0].label };
  `);
  assert.equal(r1.ok, true, r1.stack || r1.error);
  assert.deepEqual(r1.value, { count: 1, first: "alpha" });

  // Cell 2: subsequent cell with dead `db` still on heap must NOT crash!
  const r2 = await repl.eval(`
    const survivor = 42;
    return { survivor, dbType: typeof db };
  `);
  assert.equal(r2.ok, true, r2.stack || r2.error);
  assert.deepEqual(r2.value, { survivor: 42, dbType: "object" });

  // Cell 3: s.clear("db") evicts `db` while keeping `survivor`
  const r3 = await repl.eval(`return s.clear("db");`);
  assert.equal(r3.ok, true, r3.stack || r3.error);
  assert.equal(r3.value.ok, true);
  assert.ok(r3.value.cleared.includes("db"));

  const r4 = await repl.eval(`return { dbType: typeof db, survivor };`);
  assert.equal(r4.ok, true, r4.stack || r4.error);
  assert.deepEqual(r4.value, { dbType: "undefined", survivor: 42 });

  // Cell 5: fs.withTempDir creates and cleans up temp dir on both success and throw
  const r5 = await repl.eval(`
    let createdDir = "";
    const out = await fs.withTempDir(async (dir) => {
      createdDir = dir;
      writeFileSync(join(dir, "probe.txt"), "hello-tmp", "utf8");
      return { existedInside: existsSync(dir), body: readFileSync(join(dir, "probe.txt"), "utf8") };
    });
    let thrownDir = "";
    let caughtMsg = "";
    try {
      await fs.withTempDir(async (dir) => {
        thrownDir = dir;
        writeFileSync(join(dir, "boom.txt"), "x", "utf8");
        throw new Error("expected-tmp-boom");
      });
    } catch (e) {
      caughtMsg = e.message;
    }
    return {
      out,
      createdDir,
      cleanedAfterSuccess: !existsSync(createdDir),
      thrownDir,
      cleanedAfterThrow: !existsSync(thrownDir),
      caughtMsg,
    };
  `);
  assert.equal(r5.ok, true, r5.stack || r5.error);
  assert.equal(r5.value.out.existedInside, true);
  assert.equal(r5.value.out.body, "hello-tmp");
  assert.equal(r5.value.cleanedAfterSuccess, true);
  assert.equal(r5.value.cleanedAfterThrow, true);
  assert.equal(r5.value.caughtMsg, "expected-tmp-boom");
});

test("2. Mid-cell throw rolls back half-declared bindings, cross-cell decl-kind clashes self-heal, and failed // @patch sets details.patched = true", async (t) => {
  const work = makeTempDir("jeito-w5b-rollback-");
  const sessId = `w5b-rollback-${Date.now()}`;
  const { adapter, ctx, session } = makeAdapterHarness(work, sessId);
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  // Cell 1: commits `seed = 10`
  const c1 = await adapter.execute("c1", { code: `const seed = 10; return { seed };` }, undefined, undefined, ctx);
  assert.notEqual(c1.isError, true, c1.content[0]?.text);

  // Cell 2: declares `const x = 1; const bannerAllowed = true;` then throws mid-cell!
  const c2 = await adapter.execute(
    "c2",
    {
      code: [
        "const x = 1;",
        "const bannerAllowed = true;",
        'throw new Error("mid-cell-boom");',
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(c2.isError, true);
  assert.match(c2.content.map((b) => b.text).join("\n"), /mid-cell-boom/);
  const failedCellId = c2.details?.cellId;
  assert.ok(failedCellId, "failed cell must have cellId");

  // Cell 3: // @patch cm-2 re-declares `const x = 2;` and switches `const bannerAllowed` -> `let bannerAllowed` AND still throws -> must have ZERO Redeclaration error AND details.patched === true!
  const c3 = await adapter.execute(
    "c3",
    {
      code: [
        `// @patch ${failedCellId}`,
        "REPLACE MATCH:",
        "-const x = 1;",
        "-const bannerAllowed = true;",
        '-throw new Error("mid-cell-boom");',
        "+const x = 2;",
        "+let bannerAllowed = false;",
        '+throw new Error("patched-still-fails");',
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(c3.isError, true);
  const c3Text = c3.content.map((b) => b.text).join("\n");
  assert.doesNotMatch(c3Text, /has already been declared/);
  assert.match(c3Text, /patched-still-fails/);
  assert.equal(c3.details?.patched, true, "failed // @patch MUST set details.patched = true");
  assert.equal(c3.details?.usedPatchDirective, true, "failed // @patch MUST set details.usedPatchDirective = true");

  // Cell 4: // @patch succeeds cleanly with `const x = 2`, `let bannerAllowed = false`, AND `seed === 10` still alive!
  const c4 = await adapter.execute(
    "c4",
    {
      code: [
        `// @patch ${c3.details.cellId}`,
        "REPLACE MATCH:",
        '-throw new Error("patched-still-fails");',
        "+return { x, bannerAllowed, seed };",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(c4.isError, true, c4.content.map((b) => b.text).join("\n"));
  assert.deepEqual(c4.structuredContent?.value, { x: 2, bannerAllowed: false, seed: 10 });

  // Cell 5: Cross-cell declaration-kind change (`let bannerAllowed` -> `const bannerAllowed`, `function helper` -> `const helper`) auto-heals!
  const c5 = await adapter.execute(
    "c5",
    { code: `const bannerAllowed = "redeclared-as-const"; function helper() { return 1; } return { bannerAllowed, h: helper() };` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(c5.isError, true, c5.content.map((b) => b.text).join("\n"));
  assert.deepEqual(c5.structuredContent?.value, { bannerAllowed: "redeclared-as-const", h: 1 });

  const c6 = await adapter.execute(
    "c6",
    { code: `const helper = () => 99; return { helper: helper(), bannerAllowed };` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(c6.isError, true, c6.content.map((b) => b.text).join("\n"));
  assert.deepEqual(c6.structuredContent?.value, { helper: 99, bannerAllowed: "redeclared-as-const" });
});

test("3. Cross-realm assert.deepStrictEqual, verbose fc.assert line-1 cause, standalone html(), and import.meta.url/dirname in V8 REPL", async (t) => {
  const work = makeTempDir("jeito-w5b-realm-");
  const sessDir = makeTempDir("jeito-w5b-realm-sess-");
  writeFileSync(
    join(work, "mod.ts"),
    [
      "export function getPayload() {",
      '  return { arr: ["./shared/*"], nested: { ok: true, count: 3 }, when: new Date(1700000000000), tags: new Set(["a", "b"]), map: new Map([["k", { v: 1 }]]) };',
      "}",
    ].join("\n"),
    "utf8",
  );
  const repl = new V8ReplClient({ cwd: work, sessionDir: sessDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessDir, { recursive: true, force: true });
  });

  const r = await repl.eval(`
    const mod = await import("./mod.ts");
    const got = mod.getPayload();
    const expected = {
      arr: ["./shared/*"],
      nested: { ok: true, count: 3 },
      when: new Date(1700000000000),
      tags: new Set(["a", "b"]),
      map: new Map([["k", { v: 1 }]]),
    };
    assert.deepStrictEqual(got, expected);
    assert.deepEqual(got.arr, ["./shared/*"]);

    // Imported node:assert/strict must also be cross-realm safe!
    const importedStrict = (await import("node:assert/strict")).default;
    importedStrict.deepStrictEqual(got.arr, ["./shared/*"]);

    // Strict prototype/class semantics MUST remain intact!
    let nullProtoRejected = false;
    try { assert.deepStrictEqual(Object.create(null), {}); } catch { nullProtoRejected = true; }
    class CustomBox { constructor(v) { this.v = v; } }
    let classProtoRejected = false;
    try { assert.deepStrictEqual(new CustomBox(1), { v: 1 }); } catch { classProtoRejected = true; }

    // Verbose fc.assert inner AssertionError surfaced on line 1!
    let fcFirstLine = "";
    let fcFullMsg = "";
    try {
      fc.assert(fc.property(fc.constant("NO"), fc.constant("standard"), fc.constant(1), () => {
        assert.strictEqual(14718, 14500);
      }));
    } catch (e) {
      fcFullMsg = e.message;
      fcFirstLine = e.message.split("\\n")[0];
    }

    // import.meta.url & import.meta.dirname shimmed cleanly!
    const metaUrl = import.meta.url;
    const metaDir = import.meta.dirname;
    const resolvedModUrl = new URL("./mod.ts", import.meta.url).href;

    // Standalone html() helper with .tables(), .jsonLd(), .$()
    const rawHtml = '<html><body><h1>Pricing</h1><table><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>Pro</td><td>$29</td></tr></tbody></table><script type="application/ld+json">{"@type":"Offer","price":29}</script></body></html>';
    const doc = html(rawHtml);
    return {
      nullProtoRejected,
      classProtoRejected,
      fcFirstLine,
      fcHasVerboseHint: /Hint:\s*Enable verbose mode/i.test(fcFullMsg),
      metaUrl,
      metaDir,
      resolvedModUrl,
      h1: doc.$("h1").text(),
      tables: doc.tables(),
      jsonLd: doc.jsonLd(),
    };
  `);
  assert.equal(r.ok, true, r.stack || r.error);
  assert.equal(r.value.nullProtoRejected, true);
  assert.equal(r.value.classProtoRejected, true);
  assert.match(r.value.fcFirstLine, /Counterexample:\s*\["NO","standard",1\]/);
  assert.match(r.value.fcFirstLine, /Cause:\s*AssertionError.*14718.*14500/);
  assert.equal(r.value.fcHasVerboseHint, false);
  assert.equal(r.value.metaDir, work);
  assert.equal(r.value.resolvedModUrl, pathToFileURL(join(work, "mod.ts")).href);
  assert.equal(r.value.h1, "Pricing");
  assert.deepEqual(r.value.tables[0].objects, [{ Plan: "Pro", Price: "$29" }]);
  assert.deepEqual(r.value.jsonLd, [{ "@type": "Offer", price: 29 }]);
});

test("4. V8 <-> interpreter: 'node' full parity (fc, Decimal, html, .jsonc/.yaml/.toml/.sql, fs.withTempDir) & Config CST .toJSON() returns .data", async (t) => {
  const work = makeTempDir("jeito-w5b-node-parity-");
  const sessId = `w5b-node-parity-${Date.now()}`;
  writeFileSync(
    join(work, "tsconfig.json"),
    [
      "{",
      "  // strict config comment",
      '  "compilerOptions": { "strict": true, "target": "ES2022", }',
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(work, "rows.jsonl"),
    ['{"id":1,"status":"ok","ms":12}', '{"id":2,"status":"err","ms":95}'].join("\n") + "\n",
    "utf8",
  );

  // Direct unit check on YAML/JSONC/TOML .toJSON() returning parsed data directly (not wrapper!)
  const yDoc = createYamlCstDocument("mode: prod\nretries: 3\n");
  assert.deepEqual(yDoc.toJSON(), { mode: "prod", retries: 3 });
  assert.equal(yDoc.kind, "yaml");
  assert.equal(yDoc.changed, false);

  const jDoc = createJsoncCstDocument('{ /* c */ "compilerOptions": { "strict": true, } }');
  assert.deepEqual(jDoc.toJSON(), { compilerOptions: { strict: true } });
  assert.equal(jDoc.kind, "jsonc");
  assert.equal(jDoc.changed, false);
  jDoc.set("compilerOptions.strict", false);
  assert.equal(jDoc.changed, true);
  assert.deepEqual(jDoc.toJSON(), { compilerOptions: { strict: false } });

  const tDoc = createTomlCstDocument('[package]\nname = "demo"\nversion = "1.0.0"\n');
  assert.deepEqual(tDoc.toJSON(), { package: { name: "demo", version: "1.0.0" } });
  assert.equal(tDoc.kind, "toml");

  const { adapter, ctx, session } = makeAdapterHarness(work, sessId);
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  const nodeRes = await adapter.execute(
    "node-parity",
    {
      interpreter: "node",
      code: [
        'const tsR = await read("tsconfig.json");',
        "const cfg = tsR.jsonc();",
        "const parsedStrict = cfg.toJSON().compilerOptions.strict;",
        'const decVal = new Decimal("1.005").mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();',
        'let fcLine1 = "";',
        'try { fc.assert(fc.property(fc.constant("A"), () => { throw new Error("node-fc-inner-cause"); })); } catch (e) { fcLine1 = e.message.split("\\n")[0]; }',
        'const doc = html("<table><tr><th>K</th><th>V</th></tr><tr><td>x</td><td>9</td></tr></table><script type=\'application/ld+json\'>{\\"@type\\":\\"Thing\\"}</script>");',
        'const sqlRows = (await read("rows.jsonl")).sql("SELECT id, ms FROM t WHERE status = \'err\'");',
        "let tmpPath = '';",
        "const tmpBody = await fs.withTempDir(async (dir) => { tmpPath = dir; await fs.write(dir + '/f.txt', 'node-tmp-ok'); return await fs.read(dir + '/f.txt'); });",
        "const tmpCleaned = !(await fs.exists(tmpPath));",
        "return { parsedStrict, cfgKind: cfg.kind, decVal, fcLine1, hTable: doc.tables()[0].objects, hLd: doc.jsonLd(), sqlRows, tmpBody, tmpCleaned };",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map((b) => b.text).join("\n"));
  const out = JSON.parse(nodeRes.content[0].text.trim());
  assert.equal(out.parsedStrict, true);
  assert.equal(out.cfgKind, "jsonc");
  assert.equal(out.decVal, 101);
  assert.match(out.fcLine1, /Cause:\s*Error: node-fc-inner-cause/);
  assert.deepEqual(out.hTable, [{ K: "x", V: "9" }]);
  assert.deepEqual(out.hLd, [{ "@type": "Thing" }]);
  assert.deepEqual(out.sqlRows, [{ id: 2, ms: 95 }]);
  assert.equal(out.tmpBody, "node-tmp-ok");
  assert.equal(out.tmpCleaned, true);
});

test("5. <12 KB verbatim ShapeDigest, options-object verify.perturb + 0/0 honesty, probe.test { append: true } hint, & && cmdFamily order", async (t) => {
  const work = makeTempDir("jeito-w5b-bridges-");
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
  });

  // 5a. Small <= 12 KB array of 16 objects with multiline >250B text fields stays verbatim (NO <280B> collapse!)
  const docs16 = Array.from({ length: 16 }, (_, i) => ({
    path: `docs/adr-${String(i + 1).padStart(2, "0")}.md`,
    title: `ADR ${i + 1}`,
    text: `# ADR ${i + 1}\nLine 1: decision details for item ${i + 1}.\nLine 2: ${"x".repeat(240)}\n`,
  }));
  const fullJsonLen = Buffer.byteLength(JSON.stringify(docs16, null, 2), "utf8");
  assert.ok(fullJsonLen > 4_000 && fullJsonLen < 12_288, `fixture must be 4-12 KB, got ${fullJsonLen}`);
  const formattedSmall = formatReturnForModel({ files: docs16 });
  assert.equal(formattedSmall.format, "json");
  assert.doesNotMatch(formattedSmall.text, /<\d+B>|<\d+\.\d+KB>/);
  assert.ok(formattedSmall.text.includes("ADR 16"), "all 16 entries must remain verbatim");

  // 5b. verify.perturb synthesizes options-object inputs (`calculateItemTotal({ unitCents, qty, discountBps?, taxMode })`)
  writeFileSync(
    join(work, "buggy-pricing.ts"),
    [
      'export interface ItemInput {',
      "  unitCents: number;",
      "  qty: number;",
      "  discountBps?: number;",
      '  taxMode: "inclusive" | "exclusive";',
      "}",
      "export function calculateItemTotal(input: ItemInput): number {",
      "  const gross = input.unitCents * input.qty;",
      "  const bps = input.discountBps ?? 0;",
      "  // Buggy binary-float midpoint drift: 100 * (1 - 7150 / 10000) = 28.499999999999996 -> 28 instead of 29",
      "  return Math.round(gross * (1 - bps / 10000));",
      "}",
    ].join("\n"),
    "utf8",
  );
  const buggyPerturb = await runVerifyPerturb({ files: ["buggy-pricing.ts"], sweeps: ["decimal"] }, { cwd: work });
  assert.equal(buggyPerturb.ok, false, "must catch IEEE-754 drift in options-object calculateItemTotal");
  assert.ok(buggyPerturb.sweeps.decimal.checked >= 1, "options-object calculateItemTotal must be exercised");
  assert.equal(buggyPerturb.findings.length, 1);
  assert.equal(buggyPerturb.findings[0].symbol, "calculateItemTotal");

  writeFileSync(
    join(work, "clean-pricing.ts"),
    [
      "export function calculateItemTotal(input: { unitCents: number; qty: number; discountBps?: number; taxMode: 'inclusive' | 'exclusive' }): number {",
      "  const gross = input.unitCents * input.qty;",
      "  const bps = input.discountBps ?? 0;",
      "  return Math.floor((gross * (10_000 - bps) + 5_000) / 10_000);",
      "}",
    ].join("\n"),
    "utf8",
  );
  const cleanPerturb = await runVerifyPerturb({ files: ["clean-pricing.ts"], sweeps: ["decimal"] }, { cwd: work });
  assert.equal(cleanPerturb.ok, true, cleanPerturb.summary);
  assert.equal(cleanPerturb.status, "clean");
  assert.ok(cleanPerturb.sweeps.decimal.checked >= 1);
  assert.match(cleanPerturb.summary, /\[verify\.perturb CLEAN\b/);

  // 5c. Honest 0/0 reporting (never prints CLEAN when decimal checked === 0!)
  writeFileSync(join(work, "plain.ts"), "export function greet(name: string) { return `hi ${name}`; }\n", "utf8");
  const zeroPerturb = await runVerifyPerturb({ files: ["plain.ts"], sweeps: ["decimal"] }, { cwd: work });
  assert.equal(zeroPerturb.ok, true);
  assert.equal(zeroPerturb.status, "no_targets");
  assert.equal(zeroPerturb.sweeps.decimal.checked, 0);
  assert.doesNotMatch(zeroPerturb.summary, /\bCLEAN\b/, "0/0 sweep must NEVER say CLEAN");
  assert.match(zeroPerturb.summary, /decimal:0\/0 \(no matching signature\)/);

  // 5c-bis. Partial sweep honesty: when decimal checks >=1 target while explicitly requested reopen checks 0, status is "partial" (never "CLEAN"!)
  const partialPerturb = await runVerifyPerturb({ files: ["clean-pricing.ts"], sweeps: ["decimal", "reopen"] }, { cwd: work });
  assert.equal(partialPerturb.ok, true);
  assert.equal(partialPerturb.status, "partial");
  assert.deepEqual(partialPerturb.unverifiedSweeps, ["reopen"]);
  assert.doesNotMatch(partialPerturb.summary, /\bCLEAN\b/, "partial sweep with 0-target reopen must NEVER say CLEAN");
  assert.match(partialPerturb.summary, /PARTIAL \(unchecked: reopen\)/);

  // 5d. probe.test PASS banner & graduateHint surface BOTH new-spec AND { append: true }
  writeFileSync(join(work, "adder.mjs"), "export const add = (a, b) => a + b;\n", "utf8");
  const probeRes = await runProbeTest({
    cwd: work,
    id: "orders-regression",
    near: "adder.mjs",
    baseDiff: false,
    code: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { add } from "./adder.mjs";',
      'test("adds", () => { assert.equal(add(2, 3), 5); });',
    ].join("\n"),
  });
  assert.equal(probeRes.ok, true, probeRes.output);
  assert.equal(
    probeRes.graduateHint,
    'Graduate: probe.promote("orders-regression", "<new-spec>") or probe.promote("orders-regression", "<existing-spec>", { append: true })',
  );
  assert.match(probeRes.text || "", /probe\.promote\("orders-regression", "<existing-spec>", \{ append: true \}\)/);
  assert.equal(
    formatProbeGraduateHint("cart"),
    'Graduate: probe.promote("cart", "<new-spec>") or probe.promote("cart", "<existing-spec>", { append: true })',
  );

  // 5e. cmdFamily preserves && chain order cleanly without garbling tokens!
  const chained = normalizeVerificationCommand(
    "npx vitest run --project=node --project=dom --project=browser src/workbench && npm run typecheck && npm run typecheck:tsc",
    work,
  );
  assert.equal(
    chained?.cmdFamily,
    "vitest --project=node --project=dom --project=browser src/workbench && npm typecheck && npm typecheck:tsc",
  );
});
