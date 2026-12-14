// Atomic Fault Prosecution (`verify.prosecute`) & Deterministic Mid-Suspension World-Shift Collider (`verify.journey`).
// Lives inside `codemode`'s existing `verify.*` namespace (0 new top-level `tools[]` declarations):
//   1. `verify.prosecute({ faults, suites, cwd?, timeoutMs? })`:
//        - Reads/restores raw Buffer bytes directly (0 `fs.read` `[REDACTED]` corruption) with SHA-256 pre/post proof.
//        - Runs directly via `runShellWithGroupTimeout` (0 `completion-claim-gate` / `[L2_FLAKY_UNRESOLVED]` pollution).
//        - Verifies baseline pass AND `executedTests > 0` (refusing vacuous 0-test filters like `-t "typo"`).
//        - Reports `KILLED` vs `SURVIVED` per fault with exact SHA-256 restoration guarantee.
//   2. `verify.journey({ setup?, action, interrupt, assert, interceptFetch?, timeoutMs? })`:
//        - Discovers all `N` async suspension points (`globalThis.fetch` calls + `ctx.checkpoint(label)`).
//        - Replays `k = 1..N`: holds suspension `k` mid-flight -> runs `interrupt()` (e.g. account/trip/route switch)
//          -> releases suspension `k` -> verifies full promise quiescence (0 unhandled rejections, 0 leaked pending requests)
//          -> runs `assert({ state, suspensionIndex, suspensionLabel, requestsAfterInterrupt, actionResult, actionError })`.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { isSecretWorkspacePath } from "./secret-redactor.ts";
import { runShellWithGroupTimeout } from "./v8-trace-engine.ts";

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

/**
 * Parse positive executed test count across Node `node --test`, Vitest, Jest, Pytest, Go `go test`, and Cargo.
 * Returns `0` when an explicit 0-test signal is present, positive number when parsed, or `null` for custom shell scripts.
 */
export function parseExecutedTestCount(output: string): number | null {
  const clean = String(output ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  if (/\bNo tests found\b|\bno test files found\b|\bcollected 0 items\b|\bran 0 tests\b/i.test(clean)) {
    return 0;
  }
  // Node `--test`: `ℹ tests 5` / `ℹ pass 5`
  // Guard Node 24 vacuous `--test-name-pattern` quirk: when 0 `test()` blocks match,
  // Node 24 prints ONLY `✔ path/to/file.test.mjs` and `ℹ tests 1 / ℹ pass 1`!
  const nodeCheckLines = [...clean.matchAll(/^\s*[✔✖]\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?\s*$/gm)]
    .map((m) => m[1]!.trim())
    .filter(Boolean);
  if (
    nodeCheckLines.length > 0
    && nodeCheckLines.every((lbl) => /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:py|go|rs)$/i.test(lbl))
  ) {
    return 0;
  }
  const nodePass = clean.match(/^\s*(?:ℹ|i|#)\s+pass\s+(\d+)\b/m);
  const nodeFail = clean.match(/^\s*(?:ℹ|i|#)\s+fail\s+(\d+)\b/m);
  if (nodePass?.[1] || nodeFail?.[1]) {
    return Number(nodePass?.[1] ?? 0) + Number(nodeFail?.[1] ?? 0);
  }
  const nodeTests = clean.match(/^\s*(?:ℹ|i|#)\s+tests\s+(\d+)\b/m);
  if (nodeTests?.[1]) return Number(nodeTests[1]);

  // Vitest / Jest: `Tests  14 passed (14)` or `Tests: 0 total`
  if (/\bTests:?\s+\d+\s+skipped\s*\(\d+\)/i.test(clean) && !/\bTests:?\s+[^\n]*\b[1-9]\d*\s+(?:passed|failed)\b/i.test(clean)) {
    return 0;
  }
  const vitestTotal = clean.match(/\bTests:?\s+(?:(\d+)\s+passed\b[^\n]*?\((\d+)\)|0\s+total\b)/i);
  if (vitestTotal) {
    if (/0\s+total/i.test(vitestTotal[0])) return 0;
    return Number(vitestTotal[1] ?? 0);
  }
  const vitestSimple = clean.match(/\bTests\s+(\d+)\s+passed\b/i);
  if (vitestSimple?.[1]) return Number(vitestSimple[1]);

  // Pytest: `5 passed in 0.12s`
  const pytestPass = clean.match(/\b(\d+)\s+passed\b.*\bin\s+\d+(?:\.\d+)?s\b/i);
  if (pytestPass?.[1]) return Number(pytestPass[1]);

  // Rust cargo test: `test result: ok. 12 passed; 0 failed`
  const cargoPass = clean.match(/\btest result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed/i);
  if (cargoPass?.[1]) return Number(cargoPass[1]) + Number(cargoPass[2] ?? 0);

  // Go test: count `--- PASS:` or `ok  \t<pkg>`
  const goPkgOk = [...clean.matchAll(/^ok\s+\S+/gm)].length;
  if (goPkgOk > 0) {
    if (/\[no test files\]|\(cached\)\s*\[no tests to run\]|testing: warning: no tests to run/i.test(clean)) {
      return 0;
    }
    return goPkgOk;
  }

  return null;
}

export async function runVerifyProsecute(
  rawOpts: unknown,
  ctx?: { cwd?: string },
): Promise<ProsecuteResult> {
  const opts = (rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? rawOpts : {}) as Partial<ProsecuteOptions>;
  const cwd = resolve(opts.cwd || ctx?.cwd || process.cwd());
  const timeoutMs = Math.max(2_000, Math.min(300_000, Number(opts.timeoutMs ?? 60_000) || 60_000));
  const faultList = Array.isArray(opts.faults) ? opts.faults : [];
  const suiteList = Array.isArray(opts.suites)
    ? opts.suites.map((s) => String(s).trim()).filter(Boolean)
    : typeof opts.suites === "string" && opts.suites.trim()
      ? [opts.suites.trim()]
      : [];

  if (faultList.length === 0 || suiteList.length === 0) {
    throw new Error("verify.prosecute({ faults, suites }) requires non-empty `faults` array and `suites` command(s)");
  }

  const combinedCmd = suiteList.join(" && ");

  // Preflight all target files and snapshot raw unredacted Buffer + SHA-256 BEFORE running anything
  const originalByAbs = new Map<string, { rel: string; buf: Buffer; text: string; sha256: string }>();
  for (let i = 0; i < faultList.length; i++) {
    const f = faultList[i]!;
    const rel = String(f.file ?? "").trim();
    if (!rel) throw new Error(`verify.prosecute: fault[${i}] is missing 'file'`);
    const abs = isAbsolute(rel) ? rel : resolve(cwd, rel);
    if (isSecretWorkspacePath(abs)) {
      throw new Error(`verify.prosecute refused: secret/protected path '${rel}'`);
    }
    if (!existsSync(abs)) {
      throw new Error(`verify.prosecute: target file not found '${rel}'`);
    }
    if (!originalByAbs.has(abs)) {
      const buf = readFileSync(abs);
      originalByAbs.set(abs, {
        rel,
        buf,
        text: buf.toString("utf8"),
        sha256: sha256Buffer(buf),
      });
    }
  }

  const restoreAllAndVerify = (): boolean => {
    let allExact = true;
    for (const [abs, orig] of originalByAbs) {
      try {
        const cur = existsSync(abs) ? readFileSync(abs) : null;
        if (!cur || sha256Buffer(cur) !== orig.sha256) {
          writeFileSync(abs, orig.buf);
        }
        const verifyBuf = readFileSync(abs);
        if (sha256Buffer(verifyBuf) !== orig.sha256) allExact = false;
      } catch {
        allExact = false;
      }
    }
    return allExact;
  };

  try {
    // Step 1: Clean baseline run — must EXIT 0 AND execute > 0 real tests!
    const baseT0 = performance.now();
    const baseRun = await runShellWithGroupTimeout({ command: combinedCmd, cwd, env: process.env, timeoutMs });
    const baseWallMs = Math.round(performance.now() - baseT0);
    const baseOut = `${baseRun.stdout ?? ""}\n${baseRun.stderr ?? ""}`.trim();
    const executedTests = parseExecutedTestCount(baseOut);
    const baselinePassed = baseRun.exitCode === 0 && !baseRun.timedOut;

    if (!baselinePassed) {
      return {
        ok: false,
        status: "BASELINE_FAILED",
        baseline: {
          passed: false,
          exitCode: baseRun.exitCode ?? 1,
          executedTests,
          wallMs: baseWallMs,
          outputPreview: baseOut.slice(-1200),
        },
        totalFaults: faultList.length,
        killedCount: 0,
        survivedCount: 0,
        restoredAllByteIdentical: restoreAllAndVerify(),
        results: [],
        survivors: [],
        summary: `Baseline suite failed (exitCode=${baseRun.exitCode}) before planting any faults.`,
      };
    }

    if (executedTests === 0 && !opts.allowZeroTestCountParse) {
      return {
        ok: false,
        status: "VACUOUS_ZERO_TESTS",
        baseline: {
          passed: true,
          exitCode: 0,
          executedTests: 0,
          wallMs: baseWallMs,
          outputPreview: baseOut.slice(-1200),
        },
        totalFaults: faultList.length,
        killedCount: 0,
        survivedCount: 0,
        restoredAllByteIdentical: restoreAllAndVerify(),
        results: [],
        survivors: [],
        summary: `Vacuous baseline refused: suite exited 0 with 0 executed tests (check test filter / path).`,
      };
    }

    // Step 2: Plant each fault atomically on raw unredacted bytes, run suite, restore & verify SHA-256
    const results: ProsecuteFaultOutcome[] = [];
    for (let idx = 0; idx < faultList.length; idx++) {
      const f = faultList[idx]!;
      const id = String(f.id ?? `fault-${idx + 1}`);
      const abs = isAbsolute(f.file) ? f.file : resolve(cwd, f.file);
      const orig = originalByAbs.get(abs)!;

      let mutatedText: string;
      if (f.match instanceof RegExp) {
        if (!f.match.test(orig.text)) {
          results.push({
            id,
            file: orig.rel,
            status: "INVALID_FAULT",
            killed: false,
            exitCode: 0,
            wallMs: 0,
            restoredSha256Matched: true,
            outputPreview: "",
            error: `RegExp ${String(f.match)} did not match in ${orig.rel}`,
          });
          continue;
        }
        mutatedText = orig.text.replace(f.match, String(f.replace));
      } else {
        const needle = String(f.match ?? "");
        if (!needle || !orig.text.includes(needle)) {
          results.push({
            id,
            file: orig.rel,
            status: "INVALID_FAULT",
            killed: false,
            exitCode: 0,
            wallMs: 0,
            restoredSha256Matched: true,
            outputPreview: "",
            error: `Exact match string not found in ${orig.rel}`,
          });
          continue;
        }
        const firstIdx = orig.text.indexOf(needle);
        mutatedText = `${orig.text.slice(0, firstIdx)}${String(f.replace)}${orig.text.slice(firstIdx + needle.length)}`;
      }

      if (mutatedText === orig.text) {
        results.push({
          id,
          file: orig.rel,
          status: "INVALID_FAULT",
          killed: false,
          exitCode: 0,
          wallMs: 0,
          restoredSha256Matched: true,
          outputPreview: "",
          error: `Fault produced identical bytes (no-op mutation) in ${orig.rel}`,
        });
        continue;
      }

      let restoredOk = false;
      let runRes: Awaited<ReturnType<typeof runShellWithGroupTimeout>>;
      const fT0 = performance.now();
      try {
        writeFileSync(abs, Buffer.from(mutatedText, "utf8"));
        runRes = await runShellWithGroupTimeout({ command: combinedCmd, cwd, env: process.env, timeoutMs });
      } finally {
        writeFileSync(abs, orig.buf);
        restoredOk = sha256Buffer(readFileSync(abs)) === orig.sha256;
      }
      const wallMs = Math.round(performance.now() - fT0);
      const outText = `${runRes.stdout ?? ""}\n${runRes.stderr ?? ""}`.trim();
      const killed = runRes.exitCode !== 0 || Boolean(runRes.timedOut);

      results.push({
        id,
        file: orig.rel,
        status: killed ? "KILLED" : "SURVIVED",
        killed,
        exitCode: runRes.exitCode ?? (killed ? 1 : 0),
        wallMs,
        restoredSha256Matched: restoredOk,
        outputPreview: outText.slice(-900),
      });
    }

    const restoredAll = restoreAllAndVerify();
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
        executedTests,
        wallMs: baseWallMs,
        outputPreview: baseOut.slice(-900),
      },
      totalFaults: faultList.length,
      killedCount,
      survivedCount: survivors.length,
      restoredAllByteIdentical: restoredAll,
      results,
      survivors,
      summary: `${killedCount}/${faultList.length} fault(s) KILLED${survivors.length > 0 ? `, ${survivors.length} SURVIVED (${survivors.map((s) => s.id).join(", ")})` : ""}${invalidCount > 0 ? `, ${invalidCount} INVALID` : ""} · baselineTests=${executedTests ?? "custom"} · restored=${restoredAll ? "SHA256-verified" : "MISMATCH"}`,
    };
  } finally {
    restoreAllAndVerify();
  }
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
  kind: "assert_failed" | "action_error" | "unhandled_rejection" | "leaked_pending_operations";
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

export async function runVerifyJourney<S = any>(rawOpts: unknown): Promise<JourneyResult> {
  const opts = (rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? rawOpts : {}) as JourneyOptions<S>;
  if (typeof opts.action !== "function" || typeof opts.interrupt !== "function") {
    throw new Error("verify.journey({ action, interrupt, setup?, assert?, fetchResponder? }) requires `action` and `interrupt` functions");
  }

  const interceptFetch = opts.interceptFetch !== false;
  const quiescenceMs = Math.max(5, Math.min(2_000, Number(opts.quiescenceMs ?? 20) || 20));
  const maxSuspensions = Math.max(1, Math.min(32, Number(opts.maxSuspensions ?? 16) || 16));
  const originalFetch = globalThis.fetch;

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
    const state0 = opts.setup ? await opts.setup({ suspensionIndex: 0 }) : ({} as S);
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
      if (!interceptFetch && typeof originalFetch === "function") {
        return await originalFetch(input, init);
      }
      return makeDefaultResponse({ ok: true, url, method });
    };

    const checkpoint = async (label?: string) => {
      stepCounter++;
      discoveredLabels.push(label ? `checkpoint#${stepCounter}:${label}` : `checkpoint#${stepCounter}`);
      await Promise.resolve();
    };

    const prevFetch = globalThis.fetch;
    if (interceptFetch || opts.fetchResponder) globalThis.fetch = discoveryFetch;
    try {
      await opts.action({ state: state0, suspensionIndex: 0, checkpoint, fetch: discoveryFetch });
      await drainMicrotasksAndTimers(quiescenceMs);
    } finally {
      globalThis.fetch = prevFetch;
    }
  }

  const totalToTest = Math.min(discoveredLabels.length, maxSuspensions);
  const violations: JourneyViolation[] = [];
  const runs: JourneyResult["runs"] = [];
  let allQuiescent = true;

  for (let targetIdx = 1; targetIdx <= totalToTest; targetIdx++) {
    const state = opts.setup ? await opts.setup({ suspensionIndex: targetIdx }) : ({} as S);
    const requests: CapturedFetchCall[] = [];
    let currentIdx = 0;
    let interrupted = false;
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
      // Hold the in-flight operation right here while the world shifts underneath it!
      await Promise.resolve();
      await opts.interrupt({ state, suspensionIndex: targetIdx, suspensionLabel: label, pendingRequest: pendingReq });
      interrupted = true;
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
        afterInterrupt: interrupted,
      };
      requests.push(callRec);
      inFlightCount++;
      try {
        await pauseAndInterruptIfTarget(myIdx, `fetch#${myIdx}:${method} ${url}`, callRec);
        if (opts.fetchResponder) {
          return makeDefaultResponse(await opts.fetchResponder(callRec, state));
        }
        if (!interceptFetch && typeof originalFetch === "function") {
          return await originalFetch(input, init);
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
    const prevFetch = globalThis.fetch;
    if (interceptFetch || opts.fetchResponder) globalThis.fetch = replayFetch;
    try {
      try {
        actionResult = await opts.action({ state, suspensionIndex: targetIdx, checkpoint, fetch: replayFetch });
      } catch (err) {
        actionError = err instanceof Error ? err.message : String(err);
      }
      await drainMicrotasksAndTimers(quiescenceMs);
    } finally {
      globalThis.fetch = prevFetch;
      process.off("unhandledRejection", onUnhandled);
    }

    const requestsAfterInterrupt = requests.filter((r) => r.afterInterrupt);
    const requestsBeforeInterrupt = requests.length - requestsAfterInterrupt.length;
    let runOk = true;
    let runErr: string | undefined;

    if (unhandledErrors.length > 0) {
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
