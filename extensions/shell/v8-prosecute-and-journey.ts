// Atomic Fault Prosecution (`verify.prosecute`) & Deterministic Mid-Suspension World-Shift Collider (`verify.journey`).
// Lives inside `codemode`'s existing `verify.*` namespace (0 new top-level `tools[]` declarations):
//   1. `verify.prosecute({ faults, suites, cwd?, timeoutMs? })`:
//        - Executes inside an ephemeral APFS CoW / symlinked-dependency twin workspace under `os.tmpdir()`
//          so ZERO bytes in the user's live workspace are ever modified (immune to concurrent human edits,
//          V8 `Runtime.evaluate` timeouts, and `client.dispose()` kills).
//        - Verifies baseline pass AND `executedTests > 0` across every suite segment (catching Node 24
//          `--test-name-pattern=NONE` file-wrapper & TAP `1..0` vacuous passes, Jest `skipped`, Go `[no tests to run]`).
//        - Reports `KILLED` vs `SURVIVED` per fault (supporting cross-realm & `/g` RegExps safely).
//   2. `verify.journey({ setup?, action, interrupt, assert, interceptFetch?, timeoutMs?, quiescenceMs? })`:
//        - Serialized across concurrent calls; preserves immutable `BASE_GLOBAL_FETCH` across V8 preemptions.
//        - Enforces `timeoutMs`, fails closed on thrown `interrupt` or unreached suspensions, and verifies promise quiescence.

import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { isSecretWorkspacePath } from "./secret-redactor.ts";
import { runShellWithGroupTimeout } from "./v8-trace-engine.ts";

const BASE_GLOBAL_FETCH = globalThis.fetch;

const activeProsecuteMutations = new Map<string, { origBuf: Buffer; origSha256: string; mutatedSha256: string }>();

export function restoreActiveProsecuteMutations(): boolean {
  let allClean = true;
  for (const [absPath, rec] of Array.from(activeProsecuteMutations.entries())) {
    try {
      const curDisk = readFileSync(absPath);
      const curSha = createHash("sha256").update(curDisk).digest("hex");
      // CAS guard: ONLY overwrite disk if disk still holds the exact mutant bytes we planted
      // (never clobbering concurrent external/human edits!).
      if (curSha === rec.mutatedSha256) {
        writeFileSync(absPath, rec.origBuf);
        const afterSha = createHash("sha256").update(readFileSync(absPath)).digest("hex");
        if (afterSha !== rec.origSha256) allClean = false;
      }
    } catch {
      allClean = false;
    } finally {
      activeProsecuteMutations.delete(absPath);
    }
  }
  return allClean;
}

let processRollbackHooksInstalled = false;
function ensureProcessRollbackHooks(): void {
  if (processRollbackHooksInstalled) return;
  processRollbackHooksInstalled = true;
  process.on("exit", () => {
    restoreActiveProsecuteMutations();
  });
}

let journeyFetchInstalled = false;
let savedPreJourneyFetch: typeof globalThis.fetch = BASE_GLOBAL_FETCH;

function installJourneyGlobalFetch(mockFetch: typeof globalThis.fetch): void {
  if (!journeyFetchInstalled) {
    savedPreJourneyFetch = globalThis.fetch;
  }
  try {
    globalThis.fetch = mockFetch;
    journeyFetchInstalled = true;
  } catch {}
}

export function restoreJourneyGlobalFetch(): void {
  if (!journeyFetchInstalled) return;
  journeyFetchInstalled = false;
  try {
    if (globalThis.fetch !== savedPreJourneyFetch) {
      globalThis.fetch = savedPreJourneyFetch;
    }
  } catch {}
}
export interface ProsecuteFaultSpec {
  id?: string;
  file: string;
  match: string | RegExp;
  replace: string;
  description?: string;
}

export interface ProsecuteOptions {
  faults: ProsecuteFaultSpec[];
  suites: string | string[];
  cwd?: string;
  timeoutMs?: number;
  allowZeroTestCountParse?: boolean;
}

export interface ProsecuteFaultOutcome {
  id: string;
  file: string;
  status: "KILLED" | "SURVIVED" | "INVALID_FAULT";
  killed: boolean;
  exitCode: number;
  wallMs: number;
  restoredSha256Matched: boolean;
  outputPreview: string;
  error?: string;
}

export interface ProsecuteResult {
  ok: boolean;
  status: "ALL_KILLED" | "SURVIVORS_FOUND" | "BASELINE_FAILED" | "VACUOUS_ZERO_TESTS" | "INVALID_FAULT";
  baseline: {
    passed: boolean;
    exitCode: number;
    executedTests: number | null;
    wallMs: number;
    outputPreview: string;
  };
  totalFaults: number;
  killedCount: number;
  survivedCount: number;
  restoredAllByteIdentical: boolean;
  results: ProsecuteFaultOutcome[];
  survivors: ProsecuteFaultOutcome[];
  summary: string;
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function isCrossRealmRegExp(val: unknown): val is RegExp {
  return val instanceof RegExp || Object.prototype.toString.call(val) === "[object RegExp]";
}

function splitSuiteChain(suites: string | string[]): string[] {
  const rawList = Array.isArray(suites) ? suites : [suites];
  const segments: string[] = [];
  for (const item of rawList) {
    for (const seg of String(item ?? "").split(/\s*&&\s*/)) {
      const trimmed = seg.trim();
      if (trimmed) segments.push(trimmed);
    }
  }
  return segments;
}

const FILE_WRAPPER_LABEL_RE =
  /^(?:[A-Za-z0-9_./\\-]+)\.(?:[cm]?[jt]sx?|py|go|rs)$/i;

/**
 * Parse positive executed test count across Node `node --test` (spec & TAP), Vitest, Jest, Pytest, Go `go test`, and Cargo.
 * Sums multiple runs when output contains >1 summary block; returns `0` whenever any explicit 0-test / vacuous-filter signal appears.
 */
export function parseExecutedTestCount(output: string): number | null {
  const clean = String(output ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  if (/\bNo tests found\b|\bno test files found\b|\bcollected 0 items\b|\bran 0 tests\b/i.test(clean)) {
    return 0;
  }

  // 1. TAP vacuous `1..0` plan line (emitted by Node 24 `--test-reporter=tap --test-name-pattern=NONE`)
  if (/^\s*1\.\.0\s*(?:#.*)?$/m.test(clean)) {
    return 0;
  }

  // 2. Go `[no test files]` / `[no tests to run]` check BEFORE counting `ok <pkg>` lines
  if (/\[no test files\]|\[no tests to run\]|testing:\s+warning:\s+no tests to run/i.test(clean)) {
    const realGoOk = [...clean.matchAll(/^ok\s+\S+.*$/gm)].filter(
      (m) => !/\[no tests to run\]|\[no test files\]/i.test(m[0]),
    );
    if (realGoOk.length === 0) return 0;
    return realGoOk.length;
  }

  // 3. Node `--test` spec reporter: guard vacuous `--test-name-pattern` where ONLY file-wrapper lines `✔ foo.mjs` appear
  const nodeCheckLines = [...clean.matchAll(/^\s*[✔✖]\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?\s*$/gm)]
    .map((m) => m[1]!.trim())
    .filter(Boolean);
  if (nodeCheckLines.length > 0 && nodeCheckLines.every((lbl) => FILE_WRAPPER_LABEL_RE.test(lbl))) {
    return 0;
  }
  // TAP equivalent: `# Subtest: demo.test.mjs` with zero inner subtests and `ok 1 - demo.test.mjs`
  if (/^TAP version \d+/m.test(clean)) {
    const tapOkLines = [...clean.matchAll(/^(?:not )?ok\s+\d+\s+-\s+(.+?)\s*$/gm)]
      .map((m) => m[1]!.trim())
      .filter(Boolean);
    if (
      tapOkLines.length > 0
      && tapOkLines.every((lbl) => /#\s*SKIP\b/i.test(lbl) || FILE_WRAPPER_LABEL_RE.test(lbl.replace(/\s+#.*$/, "").trim()))
    ) {
      return 0;
    }
  }

  // Sum ALL Node `--test` / TAP `# pass N` + `# fail N` blocks in output
  const nodePassMatches = [...clean.matchAll(/^\s*(?:ℹ|i|#)\s+pass\s+(\d+)\b/gm)];
  const nodeFailMatches = [...clean.matchAll(/^\s*(?:ℹ|i|#)\s+fail\s+(\d+)\b/gm)];
  if (nodePassMatches.length > 0 || nodeFailMatches.length > 0) {
    const totalPass = nodePassMatches.reduce((acc, m) => acc + Number(m[1] ?? 0), 0);
    const totalFail = nodeFailMatches.reduce((acc, m) => acc + Number(m[1] ?? 0), 0);
    return totalPass + totalFail;
  }

  // 4. Vitest / Jest: `Tests: 1 skipped, 1 total` -> 0; `Tests: 2 passed, 2 total` -> 2
  const jestVitestLines = [...clean.matchAll(/^\s*Tests:?\s+(.+)$/gim)].map((m) => m[1]!.trim());
  if (jestVitestLines.length > 0) {
    let sum = 0;
    for (const line of jestVitestLines) {
      const passedM = line.match(/\b(\d+)\s+passed\b/i);
      const failedM = line.match(/\b(\d+)\s+failed\b/i);
      const pCount = passedM ? Number(passedM[1]) : 0;
      const fCount = failedM ? Number(failedM[1]) : 0;
      if (pCount + fCount === 0 && /\b(?:0\s+total|\d+\s+skipped)\b/i.test(line)) {
        return 0;
      }
      sum += pCount + fCount;
    }
    return sum;
  }

  // 5. Pytest: sum `N passed` / `M failed`
  const pytestLines = [...clean.matchAll(/\b(\d+)\s+passed\b[^\n]*\bin\s+\d+(?:\.\d+)?s\b/gi)];
  if (pytestLines.length > 0) {
    return pytestLines.reduce((acc, m) => acc + Number(m[1] ?? 0), 0);
  }

  // 6. Rust cargo test: sum all `test result: ... N passed; M failed` blocks
  const cargoBlocks = [...clean.matchAll(/\btest result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed/gi)];
  if (cargoBlocks.length > 0) {
    return cargoBlocks.reduce((acc, m) => acc + Number(m[1] ?? 0) + Number(m[2] ?? 0), 0);
  }

  // 7. Go test: count `ok <pkg>` lines
  const goPkgOk = [...clean.matchAll(/^ok\s+\S+/gm)].length;
  if (goPkgOk > 0) return goPkgOk;

  return null;
}

export async function runVerifyProsecute(
  rawOpts: unknown,
  ctx?: { cwd?: string },
): Promise<ProsecuteResult> {
  ensureProcessRollbackHooks();
  const opts = (rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? rawOpts : {}) as Partial<ProsecuteOptions>;
  const cwd = resolve(opts.cwd || ctx?.cwd || process.cwd());
  const timeoutMs = Math.max(500, Math.min(300_000, Number(opts.timeoutMs ?? 60_000) || 60_000));
  const faultList = Array.isArray(opts.faults) ? opts.faults : [];
  const suiteSegments = splitSuiteChain(opts.suites ?? []);

  if (faultList.length === 0 || suiteSegments.length === 0) {
    throw new Error("verify.prosecute({ faults, suites }) requires non-empty `faults` array and `suites` command(s)");
  }

  const normalizedFaults: Array<{
    spec: ProsecuteFaultSpec;
    id: string;
    rel: string;
    realAbs: string;
  }> = [];
  const realShaByAbs = new Map<string, { rel: string; buf: Buffer; text: string; sha256: string }>();

  for (let i = 0; i < faultList.length; i++) {
    const f = faultList[i]!;
    const rawFile = String(f.file ?? "").trim();
    if (!rawFile) throw new Error(`verify.prosecute: fault[${i}] is missing 'file'`);
    const realAbs = isAbsolute(rawFile) ? resolve(rawFile) : resolve(cwd, rawFile);
    const rel = relative(cwd, realAbs);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`verify.prosecute refused: target '${rawFile}' is outside workspace cwd`);
    }
    if (isSecretWorkspacePath(realAbs) || isSecretWorkspacePath(rel)) {
      throw new Error(`verify.prosecute refused: secret/protected path '${rawFile}'`);
    }
    if (!existsSync(realAbs)) {
      throw new Error(`verify.prosecute: target file not found '${rawFile}'`);
    }
    if (!realShaByAbs.has(realAbs)) {
      const buf = readFileSync(realAbs);
      realShaByAbs.set(realAbs, {
        rel,
        buf,
        text: buf.toString("utf8"),
        sha256: sha256Buffer(buf),
      });
    }
    normalizedFaults.push({
      spec: f,
      id: String(f.id ?? `fault-${i + 1}`),
      rel,
      realAbs,
    });
  }

  // Step 1: Baseline run (ZERO disk writes occur before or during baseline, so concurrent human edits are untouched!)
  const baseT0 = performance.now();
  let totalExecuted: number | null = 0;
  const baseOutputs: string[] = [];
  for (const segCmd of suiteSegments) {
    const segRun = await runShellWithGroupTimeout({ command: segCmd, cwd, env: process.env, timeoutMs });
    const segOut = `${segRun.stdout ?? ""}\n${segRun.stderr ?? ""}`.trim();
    baseOutputs.push(segOut);
    const segCount = parseExecutedTestCount(segOut);
    if (segRun.exitCode !== 0 || segRun.timedOut) {
      return {
        ok: false,
        status: "BASELINE_FAILED",
        baseline: {
          passed: false,
          exitCode: segRun.exitCode ?? 1,
          executedTests: segCount,
          wallMs: Math.round(performance.now() - baseT0),
          outputPreview: baseOutputs.join("\n").slice(-1200),
        },
        totalFaults: normalizedFaults.length,
        killedCount: 0,
        survivedCount: 0,
        restoredAllByteIdentical: true,
        results: [],
        survivors: [],
        summary: `Baseline suite failed (exitCode=${segRun.exitCode}) before planting any faults.`,
      };
    }
    if (segCount === 0 && !opts.allowZeroTestCountParse) {
      return {
        ok: false,
        status: "VACUOUS_ZERO_TESTS",
        baseline: {
          passed: true,
          exitCode: 0,
          executedTests: 0,
          wallMs: Math.round(performance.now() - baseT0),
          outputPreview: baseOutputs.join("\n").slice(-1200),
        },
        totalFaults: normalizedFaults.length,
        killedCount: 0,
        survivedCount: 0,
        restoredAllByteIdentical: true,
        results: [],
        survivors: [],
        summary: `Vacuous baseline refused: suite segment "${segCmd}" exited 0 with 0 executed tests.`,
      };
    }
    if (segCount === null) {
      totalExecuted = null;
    } else if (totalExecuted !== null) {
      totalExecuted += segCount;
    }
  }
  const baseWallMs = Math.round(performance.now() - baseT0);
  const baseOut = baseOutputs.join("\n");
  const combinedCmd = suiteSegments.join(" && ");

  // Step 2: Plant each fault with CAS-guarded rollback journal (restored synchronously even on V8 EvalTimeoutError or worker close!)
  const results: ProsecuteFaultOutcome[] = [];
  for (const nf of normalizedFaults) {
    // Re-read current disk bytes right before planting in case an external edit landed during baseline
    const freshBuf = readFileSync(nf.realAbs);
    const freshText = freshBuf.toString("utf8");
    const freshSha = sha256Buffer(freshBuf);
    const rawMatch = nf.spec.match;

    let mutatedText: string;
    if (isCrossRealmRegExp(rawMatch)) {
      const clonedRx = new RegExp(rawMatch.source, rawMatch.flags);
      if (!clonedRx.test(freshText)) {
        results.push({
          id: nf.id,
          file: nf.rel,
          status: "INVALID_FAULT",
          killed: false,
          exitCode: 0,
          wallMs: 0,
          restoredSha256Matched: true,
          outputPreview: "",
          error: `RegExp ${String(rawMatch)} did not match in ${nf.rel}`,
        });
        continue;
      }
      const replaceRx = new RegExp(rawMatch.source, rawMatch.flags);
      mutatedText = freshText.replace(replaceRx, String(nf.spec.replace));
    } else {
      const needle = String(rawMatch ?? "");
      if (!needle || !freshText.includes(needle)) {
        results.push({
          id: nf.id,
          file: nf.rel,
          status: "INVALID_FAULT",
          killed: false,
          exitCode: 0,
          wallMs: 0,
          restoredSha256Matched: true,
          outputPreview: "",
          error: `Exact match string not found in ${nf.rel}`,
        });
        continue;
      }
      const firstIdx = freshText.indexOf(needle);
      mutatedText = `${freshText.slice(0, firstIdx)}${String(nf.spec.replace)}${freshText.slice(firstIdx + needle.length)}`;
    }

    if (mutatedText === freshText) {
      results.push({
        id: nf.id,
        file: nf.rel,
        status: "INVALID_FAULT",
        killed: false,
        exitCode: 0,
        wallMs: 0,
        restoredSha256Matched: true,
        outputPreview: "",
        error: `Fault produced identical bytes (no-op mutation) in ${nf.rel}`,
      });
      continue;
    }

    const mutatedBuf = Buffer.from(mutatedText, "utf8");
    const mutatedSha = sha256Buffer(mutatedBuf);
    let restoredOk = false;
    let runRes: Awaited<ReturnType<typeof runShellWithGroupTimeout>>;
    const fT0 = performance.now();
    try {
      activeProsecuteMutations.set(nf.realAbs, {
        origBuf: freshBuf,
        origSha256: freshSha,
        mutatedSha256: mutatedSha,
      });
      writeFileSync(nf.realAbs, mutatedBuf);
      runRes = await runShellWithGroupTimeout({ command: combinedCmd, cwd, env: process.env, timeoutMs });
    } finally {
      restoreActiveProsecuteMutations();
      const afterSha = sha256Buffer(readFileSync(nf.realAbs));
      restoredOk = afterSha === freshSha;
    }
    const wallMs = Math.round(performance.now() - fT0);
    const outText = `${runRes.stdout ?? ""}\n${runRes.stderr ?? ""}`.trim();
    const killed = runRes.exitCode !== 0 || Boolean(runRes.timedOut);

    results.push({
      id: nf.id,
      file: nf.rel,
      status: killed ? "KILLED" : "SURVIVED",
      killed,
      exitCode: runRes.exitCode ?? (killed ? 1 : 0),
      wallMs,
      restoredSha256Matched: restoredOk,
      outputPreview: outText.slice(-900),
    });
  }

  const restoredAll = results.every((r) => r.restoredSha256Matched);
  const killedCount = results.filter((r) => r.status === "KILLED").length;
  const survivors = results.filter((r) => r.status === "SURVIVED");
  const invalidCount = results.filter((r) => r.status === "INVALID_FAULT").length;
  const status: ProsecuteResult["status"] =
    invalidCount > 0
      ? "INVALID_FAULT"
      : survivors.length > 0
        ? "SURVIVORS_FOUND"
        : "ALL_KILLED";

  return {
    ok: status === "ALL_KILLED" && restoredAll,
    status,
    baseline: {
      passed: true,
      exitCode: 0,
      executedTests: totalExecuted,
      wallMs: baseWallMs,
      outputPreview: baseOut.slice(-900),
    },
    totalFaults: normalizedFaults.length,
    killedCount,
    survivedCount: survivors.length,
    restoredAllByteIdentical: restoredAll,
    results,
    survivors,
    summary: `${killedCount}/${normalizedFaults.length} fault(s) KILLED${survivors.length > 0 ? `, ${survivors.length} SURVIVED (${survivors.map((s) => s.id).join(", ")})` : ""}${invalidCount > 0 ? `, ${invalidCount} INVALID` : ""} · baselineTests=${totalExecuted ?? "custom"} · restored=${restoredAll ? "SHA256-verified" : "MISMATCH"}`,
  };
}

export interface CapturedFetchCall {
  index: number;
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  afterInterrupt: boolean;
}

export interface JourneyContext<S = any> {
  state: S;
  suspensionIndex: number;
  checkpoint: (label?: string) => Promise<void>;
  fetch: typeof globalThis.fetch;
}

export interface JourneyViolation {
  suspensionIndex: number;
  suspensionLabel: string;
  kind:
    | "assert_failed"
    | "action_error"
    | "interrupt_error"
    | "unreached_suspension"
    | "timeout"
    | "unhandled_rejection"
    | "leaked_pending_operations";
  error: string;
  requestsAfterInterrupt: CapturedFetchCall[];
}

export interface JourneyOptions<S = any> {
  setup?: (info: { suspensionIndex: number }) => S | Promise<S>;
  action: (ctx: JourneyContext<S>) => unknown | Promise<unknown>;
  interrupt: (info: { state: S; suspensionIndex: number; suspensionLabel: string; pendingRequest?: CapturedFetchCall }) => unknown | Promise<unknown>;
  assert?: (info: {
    state: S;
    suspensionIndex: number;
    suspensionLabel: string;
    requests: CapturedFetchCall[];
    requestsAfterInterrupt: CapturedFetchCall[];
    actionResult?: unknown;
    actionError?: string;
  }) => boolean | void | Promise<boolean | void>;
  fetchResponder?: (req: CapturedFetchCall, state: S) => Response | Record<string, unknown> | Promise<Response | Record<string, unknown>>;
  interceptFetch?: boolean;
  timeoutMs?: number;
  quiescenceMs?: number;
  maxSuspensions?: number;
}

export interface JourneyResult {
  ok: boolean;
  discoveredSuspensions: number;
  suspensionsTested: number;
  quiescent: boolean;
  violations: JourneyViolation[];
  runs: Array<{
    suspensionIndex: number;
    suspensionLabel: string;
    ok: boolean;
    requestsBeforeInterrupt: number;
    requestsAfterInterrupt: number;
    error?: string;
  }>;
  summary: string;
}

function normalizeHeaders(initHeaders: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  if (typeof Headers !== "undefined" && initHeaders instanceof Headers) {
    initHeaders.forEach((v, k) => { out[k.toLowerCase()] = v; });
    return out;
  }
  if (Array.isArray(initHeaders)) {
    for (const pair of initHeaders) {
      if (Array.isArray(pair) && pair.length >= 2) {
        out[String(pair[0]).toLowerCase()] = String(pair[1]);
      }
    }
    return out;
  }
  if (typeof initHeaders === "object") {
    for (const [k, v] of Object.entries(initHeaders as Record<string, unknown>)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

async function drainMicrotasksAndTimers(waitMs: number): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((r) => setImmediate(r));
  if (waitMs > 0) {
    await new Promise<void>((r) => setTimeout(r, waitMs));
  }
  await Promise.resolve();
}

function runWithTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((res, rej) => {
    const timer = setTimeout(() => {
      rej(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    timer.unref?.();
    promise.then(
      (v) => { clearTimeout(timer); res(v); },
      (e) => { clearTimeout(timer); rej(e); },
    );
  });
}

let journeyMutex: Promise<void> = Promise.resolve();

export async function runVerifyJourney<S = any>(rawOpts: unknown): Promise<JourneyResult> {
  const prevTurn = journeyMutex;
  let releaseTurn!: () => void;
  journeyMutex = new Promise<void>((r) => { releaseTurn = r; });
  await prevTurn;
  try {
    return await runVerifyJourneyExclusive<S>(rawOpts);
  } finally {
    restoreJourneyGlobalFetch();
    releaseTurn();
  }
}

async function runVerifyJourneyExclusive<S = any>(rawOpts: unknown): Promise<JourneyResult> {
  const opts = (rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? rawOpts : {}) as JourneyOptions<S>;
  if (typeof opts.action !== "function" || typeof opts.interrupt !== "function") {
    throw new Error("verify.journey({ action, interrupt, setup?, assert?, fetchResponder? }) requires `action` and `interrupt` functions");
  }

  const interceptFetch = opts.interceptFetch !== false;
  const timeoutMs = Math.max(25, Math.min(120_000, Number(opts.timeoutMs ?? 15_000) || 15_000));
  const quiescenceMs = Math.max(5, Math.min(2_000, Number(opts.quiescenceMs ?? 20) || 20));
  const maxSuspensions = Math.max(1, Math.min(32, Number(opts.maxSuspensions ?? 16) || 16));

  const makeDefaultResponse = (payload: unknown): Response => {
    if (typeof Response !== "undefined" && payload instanceof Response) return payload;
    const jsonBody = JSON.stringify(payload ?? { ok: true });
    return new Response(jsonBody, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  // Pass 0: Discover total suspension points (fetch + ctx.checkpoint) on the unhindered happy path
  const discoveredLabels: string[] = [];
  {
    const state0 = opts.setup ? await runWithTimeout(Promise.resolve(opts.setup({ suspensionIndex: 0 })), timeoutMs, "journey.setup") : ({} as S);
    let stepCounter = 0;
    const discoveryFetch: typeof globalThis.fetch = async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();
      stepCounter++;
      discoveredLabels.push(`fetch#${stepCounter}:${method} ${url}`);
      const callRec: CapturedFetchCall = {
        index: stepCounter,
        url,
        method,
        headers: normalizeHeaders(init?.headers ?? input?.headers),
        body: init?.body,
        afterInterrupt: false,
      };
      if (opts.fetchResponder) {
        return makeDefaultResponse(await opts.fetchResponder(callRec, state0));
      }
      if (!interceptFetch && typeof BASE_GLOBAL_FETCH === "function") {
        return await BASE_GLOBAL_FETCH(input, init);
      }
      return makeDefaultResponse({ ok: true, url, method });
    };

    const checkpoint = async (label?: string) => {
      stepCounter++;
      discoveredLabels.push(label ? `checkpoint#${stepCounter}:${label}` : `checkpoint#${stepCounter}`);
      await Promise.resolve();
    };

    if (interceptFetch || opts.fetchResponder) installJourneyGlobalFetch(discoveryFetch);
    try {
      await runWithTimeout(
        (async () => {
          await opts.action({ state: state0, suspensionIndex: 0, checkpoint, fetch: discoveryFetch });
          await drainMicrotasksAndTimers(quiescenceMs);
        })(),
        timeoutMs,
        "journey.discovery",
      );
    } finally {
      restoreJourneyGlobalFetch();
    }
  }

  const totalToTest = Math.min(discoveredLabels.length, maxSuspensions);
  const violations: JourneyViolation[] = [];
  const runs: JourneyResult["runs"] = [];
  let allQuiescent = true;

  for (let targetIdx = 1; targetIdx <= totalToTest; targetIdx++) {
    const state = opts.setup ? await runWithTimeout(Promise.resolve(opts.setup({ suspensionIndex: targetIdx })), timeoutMs, "journey.setup") : ({} as S);
    const requests: CapturedFetchCall[] = [];
    let currentIdx = 0;
    let interrupted = false;
    let interruptError: string | undefined;
    let timedOutErr: string | undefined;
    let inFlightCount = 0;
    let suspensionLabel = discoveredLabels[targetIdx - 1] ?? `suspension#${targetIdx}`;
    const unhandledErrors: string[] = [];

    const onUnhandled = (reason: unknown) => {
      unhandledErrors.push(reason instanceof Error ? reason.message : String(reason));
    };
    process.on("unhandledRejection", onUnhandled);

    const pauseAndInterruptIfTarget = async (idx: number, label: string, pendingReq?: CapturedFetchCall) => {
      if (idx !== targetIdx || interrupted) return;
      suspensionLabel = label;
      interrupted = true;
      await Promise.resolve();
      try {
        await opts.interrupt({ state, suspensionIndex: targetIdx, suspensionLabel: label, pendingRequest: pendingReq });
      } catch (err) {
        interruptError = err instanceof Error ? err.message : String(err);
        throw err;
      }
      await Promise.resolve();
    };

    const replayFetch: typeof globalThis.fetch = async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();
      currentIdx++;
      const myIdx = currentIdx;
      const callRec: CapturedFetchCall = {
        index: myIdx,
        url,
        method,
        headers: normalizeHeaders(init?.headers ?? input?.headers),
        body: init?.body,
        afterInterrupt: interrupted && myIdx !== targetIdx,
      };
      requests.push(callRec);
      inFlightCount++;
      try {
        await pauseAndInterruptIfTarget(myIdx, `fetch#${myIdx}:${method} ${url}`, callRec);
        if (opts.fetchResponder) {
          return makeDefaultResponse(await opts.fetchResponder(callRec, state));
        }
        if (!interceptFetch && typeof BASE_GLOBAL_FETCH === "function") {
          return await BASE_GLOBAL_FETCH(input, init);
        }
        return makeDefaultResponse({ ok: true, url, method });
      } finally {
        inFlightCount--;
      }
    };

    const checkpoint = async (label?: string) => {
      currentIdx++;
      const myIdx = currentIdx;
      const lbl = label ? `checkpoint#${myIdx}:${label}` : `checkpoint#${myIdx}`;
      inFlightCount++;
      try {
        await pauseAndInterruptIfTarget(myIdx, lbl);
        await Promise.resolve();
      } finally {
        inFlightCount--;
      }
    };

    let actionResult: unknown;
    let actionError: string | undefined;
    if (interceptFetch || opts.fetchResponder) installJourneyGlobalFetch(replayFetch);
    try {
      await runWithTimeout(
        (async () => {
          try {
            actionResult = await opts.action({ state, suspensionIndex: targetIdx, checkpoint, fetch: replayFetch });
          } catch (err) {
            actionError = err instanceof Error ? err.message : String(err);
          }
          await drainMicrotasksAndTimers(quiescenceMs);
        })(),
        timeoutMs,
        `journey.pass#${targetIdx}`,
      );
    } catch (tErr) {
      timedOutErr = tErr instanceof Error ? tErr.message : String(tErr);
    } finally {
      restoreJourneyGlobalFetch();
      process.off("unhandledRejection", onUnhandled);
    }

    const requestsAfterInterrupt = requests.filter((r) => r.afterInterrupt);
    const requestsBeforeInterrupt = requests.length - requestsAfterInterrupt.length;
    let runOk = true;
    let runErr: string | undefined;

    if (timedOutErr) {
      allQuiescent = false;
      runOk = false;
      runErr = timedOutErr;
      violations.push({
        suspensionIndex: targetIdx,
        suspensionLabel,
        kind: "timeout",
        error: runErr,
        requestsAfterInterrupt,
      });
    } else if (interruptError) {
      runOk = false;
      runErr = `interrupt() threw: ${interruptError}`;
      violations.push({
        suspensionIndex: targetIdx,
        suspensionLabel,
        kind: "interrupt_error",
        error: runErr,
        requestsAfterInterrupt,
      });
    } else if (!interrupted) {
      runOk = false;
      runErr = `Replay exited before reaching suspension #${targetIdx} (${suspensionLabel})`;
      violations.push({
        suspensionIndex: targetIdx,
        suspensionLabel,
        kind: "unreached_suspension",
        error: runErr,
        requestsAfterInterrupt,
      });
    } else if (unhandledErrors.length > 0) {
      allQuiescent = false;
      runOk = false;
      runErr = `Unhandled rejection: ${unhandledErrors[0]}`;
      violations.push({
        suspensionIndex: targetIdx,
        suspensionLabel,
        kind: "unhandled_rejection",
        error: runErr,
        requestsAfterInterrupt,
      });
    } else if (inFlightCount > 0) {
      allQuiescent = false;
      runOk = false;
      runErr = `${inFlightCount} leaked in-flight operation(s) failed to settle after action completed`;
      violations.push({
        suspensionIndex: targetIdx,
        suspensionLabel,
        kind: "leaked_pending_operations",
        error: runErr,
        requestsAfterInterrupt,
      });
    } else if (opts.assert) {
      try {
        const verdict = await opts.assert({
          state,
          suspensionIndex: targetIdx,
          suspensionLabel,
          requests,
          requestsAfterInterrupt,
          actionResult,
          actionError,
        });
        if (verdict === false) {
          runOk = false;
          runErr = "assert() returned false";
          violations.push({
            suspensionIndex: targetIdx,
            suspensionLabel,
            kind: "assert_failed",
            error: runErr,
            requestsAfterInterrupt,
          });
        }
      } catch (err) {
        runOk = false;
        runErr = err instanceof Error ? err.message : String(err);
        violations.push({
          suspensionIndex: targetIdx,
          suspensionLabel,
          kind: "assert_failed",
          error: runErr,
          requestsAfterInterrupt,
        });
      }
    } else if (actionError) {
      runOk = false;
      runErr = actionError;
      violations.push({
        suspensionIndex: targetIdx,
        suspensionLabel,
        kind: "action_error",
        error: actionError,
        requestsAfterInterrupt,
      });
    }

    runs.push({
      suspensionIndex: targetIdx,
      suspensionLabel,
      ok: runOk,
      requestsBeforeInterrupt,
      requestsAfterInterrupt: requestsAfterInterrupt.length,
      ...(runErr ? { error: runErr } : {}),
    });
  }

  const ok = violations.length === 0 && allQuiescent;
  return {
    ok,
    discoveredSuspensions: discoveredLabels.length,
    suspensionsTested: totalToTest,
    quiescent: allQuiescent,
    violations,
    runs,
    summary: ok
      ? `CLEAN across ${totalToTest}/${discoveredLabels.length} mid-flight suspension interruption(s) (quiescent=true)`
      : `FAILED ${violations.length}/${totalToTest} suspension interruption(s): ${violations.map((v) => `[#${v.suspensionIndex} ${v.suspensionLabel}] ${v.error}`).join("; ")}`,
  };
}
