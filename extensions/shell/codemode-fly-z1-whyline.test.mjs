import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { generateAsymmetricWitnessSeeds, runDiffSemantics } from "./codemode-diff-semantics.ts";
import {
  describeOpaqueValue,
  isTransplantSafe,
  runProbeWhy,
  runWhyline,
} from "./codemode-whyline.ts";

function initTempGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Whyline Test"], { cwd: dir });
  return dir;
}

test("Zone 1 #1 — 01a2235 T22 Replay (whyDidnt DOMINATING_GATE): early return before readFileSync('me/writing/answers-guide.md') proven by Tier-1 1-bit predicate flip", async (t) => {
  const work = initTempGitRepo("jeito-z1-t22-");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  mkdirSync(join(work, "me/writing"), { recursive: true });
  writeFileSync(join(work, "me/writing/answers-guide.md"), "# Answers Guide\nKeep answers concrete.\n", "utf8");

  const valuesSrc = [
    'import { readFileSync } from "node:fs";',
    "export function loadValues(opts) {",
    '  const base = { tone: "direct" };',
    "  if (opts.progressive) return base;",
    '  const guide = readFileSync("me/writing/answers-guide.md", "utf8");',
    "  return { ...base, guide };",
    "}",
  ].join("\n");
  writeFileSync(join(work, "values.mjs"), valuesSrc, "utf8");

  const runSrc = [
    'import { loadValues } from "./values.mjs";',
    "const out = loadValues({ progressive: true });",
    "console.log(JSON.stringify(out));",
  ].join("\n");
  writeFileSync(join(work, "run.mjs"), runSrc, "utf8");

  const res = await runWhyline({
    didnt: "me/writing/answers-guide.md",
    cmd: "node run.mjs",
    cwd: work,
  });

  assert.equal(res.ok, true, `expected ok=true, got error: ${res.error}`);
  assert.equal(res.mode, "whyDidnt");
  assert.equal(res.classification, "DOMINATING_GATE");
  assert.ok(res.dominatingGate, "must return dominatingGate proof");
  assert.equal(res.dominatingGate.file, "values.mjs");
  assert.equal(res.dominatingGate.line, 4, `expected line 4 (if (opts.progressive)), got ${res.dominatingGate.line}`);
  assert.match(res.dominatingGate.expr, /opts\.progressive/);
  assert.equal(res.dominatingGate.taken, true);
  assert.equal(res.dominatingGate.flippedTo, false);
  assert.equal(res.dominatingGate.reached, true, "do(branch=false) must prove answers-guide.md is now read");
  assert.equal(res.dominatingGate.verified, true);
  assert.equal(readFileSync(join(work, "values.mjs"), "utf8"), valuesSrc, "workspace files must remain untouched on disk");
});

test("Zone 1 #2 — 01a2123 T6 Replay (whyDidnt FALSE_PROPOSITION + UNWIRED + secret redaction + Python whyDidnt)", async (t) => {
  const work = initTempGitRepo("jeito-z1-t6-");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const operatorSrc = [
    "export function extractVerificationCode(body) {",
    "  const m = body.match(/\\b(\\d{6})\\b/);",
    "  return m ? m[1] : null;",
    "}",
    "export function neverWiredHandler(x) {",
    "  return x * 2;",
    "}",
    "export function leakSecretHelper() {",
    '  return { token: "sk-proj-supersecretvalue1234567890", ok: true };',
    "}",
    "export function processInbox(emailBody) {",
    "  const code = extractVerificationCode(emailBody);",
    "  leakSecretHelper();",
    "  // Bug: caller ignores extracted code and returns null",
    "  if (code && emailBody.includes('ignore-me')) {",
    "    return null;",
    "  }",
    "  return null;",
    "}",
  ].join("\n");
  writeFileSync(join(work, "operator.mjs"), operatorSrc, "utf8");
  writeFileSync(
    join(work, "run.mjs"),
    'import { processInbox } from "./operator.mjs";\nprocessInbox("Your verification code is 482910 (ignore-me)");\n',
    "utf8",
  );

  // 2a. FALSE_PROPOSITION: extractVerificationCode DID run and returned "482910", caller dropped it
  const fpRes = await runWhyline({
    didnt: "extractVerificationCode",
    cmd: "node run.mjs",
    cwd: work,
  });
  assert.equal(fpRes.ok, true, `expected ok=true, got ${fpRes.error}`);
  assert.equal(fpRes.classification, "FALSE_PROPOSITION");
  assert.equal(fpRes.called, 1);
  assert.equal(fpRes.returned, "482910");
  assert.equal(fpRes.callerFn, "processInbox");
  assert.match(fpRes.downstream ?? "", /processInbox/);

  // 2b. UNWIRED: neverWiredHandler had 0 dynamic entries
  const uwRes = await runWhyline({
    didnt: "neverWiredHandler",
    cmd: "node run.mjs",
    cwd: work,
  });
  assert.equal(uwRes.ok, true);
  assert.equal(uwRes.classification, "UNWIRED");

  // 2c. Secret redaction on FALSE_PROPOSITION return values
  const secRes = await runWhyline({
    didnt: "leakSecretHelper",
    cmd: "node run.mjs",
    cwd: work,
  });
  assert.equal(secRes.ok, true);
  assert.equal(secRes.classification, "FALSE_PROPOSITION");
  assert.equal(JSON.stringify(secRes).includes("sk-proj-supersecretvalue1234567890"), false, "must redact secret tokens");

  // 2d. Python whyDidnt: FALSE_PROPOSITION + DOMINATING_GATE
  mkdirSync(join(work, "cfg"), { recursive: true });
  writeFileSync(join(work, "cfg/rules.txt"), "rule=allow\n", "utf8");
  writeFileSync(
    join(work, "py_flow.py"),
    [
      "def extract_code(text):",
      "    return '918273'",
      "",
      "def load_rules(fast_mode):",
      "    if fast_mode:",
      "        return 'default'",
      "    with open('cfg/rules.txt', 'r', encoding='utf-8') as f:",
      "        return f.read()",
      "",
      "extract_code('hello')",
      "load_rules(True)",
    ].join("\n"),
    "utf8",
  );
  const pyFp = await runWhyline({ didnt: "extract_code", cmd: "python3 py_flow.py", cwd: work });
  assert.equal(pyFp.ok, true);
  assert.equal(pyFp.classification, "FALSE_PROPOSITION");
  assert.equal(pyFp.returned, "918273");

  const pyGate = await runWhyline({ didnt: "cfg/rules.txt", cmd: "python3 py_flow.py", cwd: work });
  assert.equal(pyGate.ok, true);
  assert.equal(pyGate.classification, "DOMINATING_GATE");
  assert.equal(pyGate.dominatingGate?.file, "py_flow.py");
  assert.equal(pyGate.dominatingGate?.line, 5);
});

test("Zone 1 #3 — whyDid Closure/Class/Map Safety: Tier-1 predicate flip proves broken TS branch with 0 object-identity corruption", async (t) => {
  // 3a. Direct unit proof of Tier-2 isTransplantSafe gate & Tier-3 describeOpaqueValue
  assert.equal(isTransplantSafe(42), true);
  assert.equal(isTransplantSafe("ok"), true);
  assert.equal(isTransplantSafe({ a: 1, b: [true, null] }), true);
  assert.equal(isTransplantSafe(new Map([["k", 1]])), false);
  assert.equal(isTransplantSafe(new Set([1])), false);
  assert.equal(isTransplantSafe(() => 1), false);
  assert.equal(isTransplantSafe(new Date()), false);
  class SessionBox {
    count = 3;
    ping() { return "pong"; }
  }
  const box = new SessionBox();
  assert.equal(isTransplantSafe(box), false);
  const opaqueDesc = describeOpaqueValue(box);
  assert.equal(opaqueDesc.__opaque, true);
  assert.equal(opaqueDesc.tier, 3);
  assert.equal(opaqueDesc.ctor, "SessionBox");
  assert.equal(opaqueDesc.scalarKeys?.count, 3);

  // 3b. Real TS module with Map + class instance + === reference identity check + closure
  const work = initTempGitRepo("jeito-z1-whydid-");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const storeHead = [
    "export class TokenRegistry {",
    "  private entries = new Map<object, { label: string; handler: () => string }>();",
    "  register(key: object, label: string, handler: () => string): void {",
    "    this.entries.set(key, { label, handler });",
    "  }",
    "  resolve(key: object, expectedKey: object): string {",
    "    if (key !== expectedKey) {",
    '      return "REF_MISMATCH";',
    "    }",
    "    const rec = this.entries.get(key);",
    "    if (!rec) {",
    '      return "MISSING";',
    "    }",
    "    return rec.handler();",
    "  }",
    "  getMap(): Map<object, { label: string; handler: () => string }> {",
    "    return this.entries;",
    "  }",
    "}",
  ].join("\n");

  const storeBroken = [
    "export class TokenRegistry {",
    "  private entries = new Map<object, { label: string; handler: () => string }>();",
    "  register(key: object, label: string, handler: () => string): void {",
    "    this.entries.set(key, { label, handler });",
    "  }",
    "  resolve(key: object, expectedKey: object): string {",
    "    if (key === expectedKey) {",
    '      return "REF_MISMATCH";',
    "    }",
    "    const rec = this.entries.get(key);",
    "    if (!rec) {",
    '      return "MISSING";',
    "    }",
    "    return rec.handler();",
    "  }",
    "  getMap(): Map<object, { label: string; handler: () => string }> {",
    "    return this.entries;",
    "  }",
    "}",
  ].join("\n");

  const testRunner = [
    'import assert from "node:assert/strict";',
    'import { TokenRegistry } from "./session-store.ts";',
    "const reg = new TokenRegistry();",
    "const tokenRef = { id: 1 };",
    "let closedCount = 0;",
    'reg.register(tokenRef, "primary", () => { closedCount += 1; return "GRANTED:" + closedCount; });',
    "const liveMap = reg.getMap();",
    "assert.equal(liveMap instanceof Map, true);",
    "assert.equal(liveMap.has(tokenRef), true);",
    "const out = reg.resolve(tokenRef, tokenRef);",
    'assert.equal(out, "GRANTED:1");',
  ].join("\n");

  writeFileSync(join(work, "session-store.ts"), storeHead, "utf8");
  writeFileSync(join(work, "check.mjs"), testRunner, "utf8");
  execFileSync("git", ["add", "."], { cwd: work });
  execFileSync("git", ["commit", "-q", "-m", "head passing"], { cwd: work });

  // Introduce the regression in working tree (never modifying HEAD)
  writeFileSync(join(work, "session-store.ts"), storeBroken, "utf8");

  const res = await runWhyline({
    cmd: "node --experimental-strip-types check.mjs",
    baseRef: "HEAD",
    cwd: work,
  });

  assert.equal(res.ok, true, `expected ok=true, got error: ${res.error}`);
  assert.equal(res.mode, "whyDid");
  assert.equal(res.status, "PROVEN", `expected PROVEN, got ${res.status}: ${res.summary}`);
  assert.equal(res.passExitCode, 0);
  assert.notEqual(res.failExitCode, 0);
  assert.ok((res.provenLinks?.length ?? 0) >= 1, "must prove at least 1 causal predicate flip link");
  const link = res.provenLinks[0];
  assert.equal(link.tier, 1);
  assert.equal(link.kind, "PREDICATE_FLIP");
  assert.equal(link.file, "session-store.ts");
  assert.equal(link.line, 7);
  assert.equal(link.verified, true);
  assert.equal(res.summary.includes("TypeError"), false, "Tier-1 flip must never corrupt class methods/Map/closures");
  assert.equal(readFileSync(join(work, "session-store.ts"), "utf8"), storeBroken, "worktree file must remain untouched");
});

test("Zone 1 #4 — 08-session-window (Python) & 02-commercelayer (TS) Pre-Failure compare + generateAsymmetricWitnessSeeds (<500ms each)", async (t) => {
  const work = initTempGitRepo("jeito-z1-compare-");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 4a. Direct check of generateAsymmetricWitnessSeeds symmetry breaking
  const pySrcA = "def force_gc_eligible(session, watermark, max_lifetime):\n    return (watermark - session.start) >= max_lifetime\n";
  const pySrcB = "def force_gc_eligible(session, watermark, max_lifetime):\n    return (watermark - session.end) >= max_lifetime\n";
  const pySeeds = generateAsymmetricWitnessSeeds(pySrcA, pySrcB, ["session", "watermark", "max_lifetime"], {
    symbol: "force_gc_eligible",
    fileName: "sessions.py",
  });
  assert.ok(pySeeds.length > 0, "must synthesize Python asymmetric seeds");
  assert.ok(
    pySeeds.some(([s]) => s && typeof s === "object" && typeof s.start === "number" && typeof s.end === "number" && s.start < s.end),
    `expected asymmetric seed with session.start < session.end, got sample: ${JSON.stringify(pySeeds.slice(0, 4))}`,
  );

  // 4b. Real Python pre-failure compare: 08-session-window (<500ms)
  writeFileSync(join(work, "sessions.py"), pySrcA, "utf8");
  const tPy0 = performance.now();
  const pyCompare = await runWhyline({
    compare: ["watermark - session.start", "watermark - session.end"],
    at: "sessions.py:2",
    cwd: work,
  });
  const pyElapsed = performance.now() - tPy0;

  assert.equal(pyCompare.ok, true, `Python compare failed: ${pyCompare.error}`);
  assert.equal(pyCompare.mode, "compare");
  assert.equal(pyCompare.equivalent, false, "must find discriminating witness even when symmetric tests are green");
  assert.ok(pyCompare.witness, "must emit minimal separating witness x*");
  const pySess = pyCompare.witness.namedArgs.session;
  assert.ok(pySess && typeof pySess === "object" && pySess.start < pySess.end, `expected start < end, got ${JSON.stringify(pySess)}`);
  assert.notEqual(pyCompare.witness.aResult.value, pyCompare.witness.bResult.value);
  assert.ok(pyElapsed < 500, `Python pre-failure compare must finish in <500ms, took ${pyElapsed.toFixed(1)}ms`);

  // 4c. Real TS pre-failure compare: 02-commercelayer (<500ms)
  const tsOrderSrc = [
    "export function resolveOrderId(",
    "  persistKey: string | undefined,",
    "  storedOrderId: string | null,",
    "  order?: { id?: string },",
    "): string | null | undefined {",
    "  return storedOrderId || order?.id;",
    "}",
  ].join("\n");
  writeFileSync(join(work, "order-resolver.ts"), tsOrderSrc, "utf8");

  const tTs0 = performance.now();
  const tsCompare = await runProbeWhy({
    compare: ["storedOrderId || order?.id", "persistKey ? storedOrderId : order?.id"],
    at: "order-resolver.ts:6",
    cwd: work,
  });
  const tsElapsed = performance.now() - tTs0;

  assert.equal(tsCompare.ok, true, `TS compare failed: ${tsCompare.error}`);
  assert.equal(tsCompare.mode, "compare");
  assert.equal(tsCompare.equivalent, false, "must synthesize cross-market witness separating || vs persistKey ? :");
  assert.ok(tsCompare.witness, "must return witness x*");
  assert.notEqual(tsCompare.witness.aResult.value, tsCompare.witness.bResult.value);
  assert.ok(tsElapsed < 500, `TS pre-failure compare must finish in <500ms, took ${tsElapsed.toFixed(1)}ms`);

  // 4d. Also verify destructured single-object TS form works directly via runDiffSemantics + generateAsymmetricWitnessSeeds
  const destructBefore = [
    "export function resolveOrder({ persistKey, storedOrderId, order }: { persistKey?: string; storedOrderId: string | null; order?: { id?: string } }) {",
    "  return storedOrderId || order?.id;",
    "}",
  ].join("\n");
  const destructAfter = [
    "export function resolveOrder({ persistKey, storedOrderId, order }: { persistKey?: string; storedOrderId: string | null; order?: { id?: string } }) {",
    "  return persistKey ? storedOrderId : order?.id;",
    "}",
  ].join("\n");
  const diffAuto = await runDiffSemantics("order-destruct.ts::resolveOrder", {
    cwd: work,
    beforeSource: destructBefore,
    afterSource: destructAfter,
    timeoutMs: 450,
  });
  assert.equal(diffAuto.ok, true, `runDiffSemantics destructured failed: ${diffAuto.error}`);
  assert.equal(diffAuto.equivalent, false, "runDiffSemantics should auto-discover asymmetric object divergence");

  // 4e. Path containment & secret refusal checks
  const secRefusal = await runWhyline({
    compare: ["a", "b"],
    at: ".env:1",
    cwd: work,
  });
  assert.equal(secRefusal.ok, false);
  assert.match(secRefusal.error ?? "", /Refused/i);

  const escapeRefusal = await runWhyline({
    compare: ["a", "b"],
    at: "../outside.ts:1",
    cwd: work,
    restricted: true,
  });
  assert.equal(escapeRefusal.ok, false);
  assert.match(escapeRefusal.error ?? "", /Refused/i);

  const etcRefusal = await runWhyline({
    compare: ["a", "b"],
    at: "/etc/passwd:1",
    cwd: work,
  });
  assert.equal(etcRefusal.ok, false);
  assert.match(etcRefusal.error ?? "", /Refused/i);
});

test("Zone 1 #5 — Edge coverage: async fs/promises whyDidnt, file:line target, whyDid passCmd + Tier-2 pure return transplant + Tier-3 opaqueDiffs, and runProbeWhy xray overload", async (t) => {
  const work = initTempGitRepo("jeito-z1-edges-");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // 5a. Async fs/promises readFile + file:line whyDidnt
  writeFileSync(join(work, "policy.txt"), "allow=all\n", "utf8");
  writeFileSync(
    join(work, "async-loader.mjs"),
    [
      'import { readFile } from "node:fs/promises";',
      "export async function loadPolicy(skip) {",
      "  if (skip) return 'default';",
      '  const txt = await readFile("policy.txt", "utf8");',
      "  return txt.trim();",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(work, "run-async.mjs"),
    'import { loadPolicy } from "./async-loader.mjs";\nconsole.log(await loadPolicy(true));\n',
    "utf8",
  );

  const asyncGate = await runWhyline({
    didnt: "policy.txt",
    cmd: "node run-async.mjs",
    cwd: work,
  });
  assert.equal(asyncGate.ok, true);
  assert.equal(asyncGate.classification, "DOMINATING_GATE");
  assert.equal(asyncGate.dominatingGate?.line, 3);
  assert.equal(asyncGate.dominatingGate?.reached, true);

  const lineGate = await runWhyline({
    didnt: "async-loader.mjs:4",
    cmd: "node run-async.mjs",
    cwd: work,
  });
  assert.equal(lineGate.ok, true);
  assert.equal(lineGate.classification, "DOMINATING_GATE");
  assert.equal(lineGate.dominatingGate?.line, 3);
  assert.equal(lineGate.dominatingGate?.reached, true);

  // 5b. Tier-2 pure return transplant + Tier-3 opaqueDiffs (zero branch divergence!)
  const calcHead = [
    "export function computeLimit() { return 10; }",
    "export function buildCache() { return new Map([['a', 1], ['b', 2]]); }",
  ].join("\n");
  const calcBroken = [
    "export function computeLimit() { return 2; }",
    "export function buildCache() { return new Map(); }",
  ].join("\n");
  const calcTest = [
    'import assert from "node:assert/strict";',
    'import { computeLimit, buildCache } from "./calc.mjs";',
    "const m = buildCache();",
    "assert.equal(m instanceof Map, true);",
    "assert.equal(computeLimit(), 10);",
  ].join("\n");
  writeFileSync(join(work, "calc.mjs"), calcHead, "utf8");
  writeFileSync(join(work, "calc-test.mjs"), calcTest, "utf8");
  execFileSync("git", ["add", "."], { cwd: work });
  execFileSync("git", ["commit", "-q", "-m", "head"], { cwd: work });
  writeFileSync(join(work, "calc.mjs"), calcBroken, "utf8");

  const t2Res = await runWhyline({
    cmd: "node calc-test.mjs",
    baseRef: "HEAD",
    cwd: work,
  });
  assert.equal(t2Res.ok, true, `expected ok=true, got ${t2Res.error}`);
  assert.equal(t2Res.status, "PROVEN");
  assert.equal(t2Res.provenLinks?.[0]?.tier, 2);
  assert.equal(t2Res.provenLinks?.[0]?.kind, "RETURN_TRANSPLANT");
  assert.equal(t2Res.provenLinks?.[0]?.fn, "computeLimit");
  assert.ok(
    (t2Res.opaqueDiffs ?? []).some((d) => d.fn === "buildCache" && d.passShape.ctor === "Map" && d.passShape.size === 2 && d.failShape.size === 0),
    `expected Tier-3 opaqueDiff for Map size 2 -> 0, got: ${JSON.stringify(t2Res.opaqueDiffs)}`,
  );

  // 5c. whyDid with passCmd (no git diff needed)
  writeFileSync(
    join(work, "cli-mode.mjs"),
    [
      "function checkMode(mode) {",
      '  if (mode === "bad") return false;',
      "  return true;",
      "}",
      'const mode = process.argv[2] || "ok";',
      "if (!checkMode(mode)) process.exit(1);",
    ].join("\n"),
    "utf8",
  );
  const passCmdRes = await runWhyline({
    cmd: "node cli-mode.mjs bad",
    passCmd: "node cli-mode.mjs ok",
    cwd: work,
  });
  assert.equal(passCmdRes.ok, true);
  assert.equal(passCmdRes.status, "PROVEN");
  assert.equal(passCmdRes.provenLinks?.[0]?.tier, 1);
  assert.equal(passCmdRes.provenLinks?.[0]?.line, 2);

  // 5d. Unified runProbeWhy Mode D (at + capture/do -> xray delegation)
  writeFileSync(
    join(work, "gate-xray.mjs"),
    [
      "export function checkGate(n) {",
      "  let limit = n;",
      "  return limit >= 5 ? 'OPEN' : 'CLOSED';",
      "}",
    ].join("\n"),
    "utf8",
  );
  const xrRes = await runProbeWhy({
    at: "gate-xray.mjs:3",
    target: "gate-xray.mjs::checkGate",
    args: [1],
    capture: ["limit"],
    do: { limit: 5 },
    cwd: work,
  });
  assert.equal(xrRes.ok, true, `runProbeWhy xray overload failed: ${xrRes.error}`);
  assert.equal(xrRes.mode, "xray");
  assert.equal(xrRes.xray?.flipped, true);
  assert.equal(xrRes.xray?.intervention?.value, "OPEN");
});
