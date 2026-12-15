/**
 * V8 Codemode `verify.journey({ setup?, action, interrupt, assert?, ... })` —
 * Deterministic mid-flight `fetch` / async-suspension interruption & quiescence verifier.
 *
 * Guarantees:
 * - Strict read-only V8 sandbox safety: `interceptFetch: false` is blocked in read-only workers (`ERR_READONLY_NETWORK_BLOCKED`),
 *   while mocked in-memory `verify.journey` runs cleanly inside read-only workers and restores `blockedFetch`.
 * - Rejects re-entrant nested `verify.journey` calls immediately without deadlocking or leaking `globalThis.fetch`.
 * - Honors W3C `AbortSignal` (`AbortError` on pre-aborted or mid-flight `ctrl.abort()`), `Request` body capture, and cross-realm `Response` / `{ status, headers, body }` responders.
 * - Fails closed on `0` discovered suspensions (unless `allowZeroSuspensions: true`), unacknowledged `actionError` crashes, or post-timeout leaked timers.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const journeyActiveAls = new AsyncLocalStorage<boolean>();
const journeyPassIdAls = new AsyncLocalStorage<number>();
let savedPreJourneyFetch: typeof globalThis.fetch | undefined;
let savedVmRestoreFn: (() => void) | undefined;
let journeyMutex: Promise<void> = Promise.resolve();

export interface JourneyRuntimeHooks {
  readOnly?: boolean;
  getVmFetch?: () => typeof globalThis.fetch | undefined;
  syncVmFetch?: (fn: typeof globalThis.fetch) => () => void;
}

function canWriteHostGlobalFetch(): boolean {
  const desc = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  if (!desc) return true;
  return Boolean(desc.writable || typeof desc.set === "function");
}

function installJourneyFetch(fn: typeof globalThis.fetch, hooks?: JourneyRuntimeHooks, outerBase?: typeof globalThis.fetch): void {
  if (savedPreJourneyFetch === undefined) {
    savedPreJourneyFetch = outerBase ?? globalThis.fetch;
  }
  if (canWriteHostGlobalFetch()) {
    try { globalThis.fetch = fn; } catch {}
  }
  if (hooks?.syncVmFetch) {
    savedVmRestoreFn?.();
    savedVmRestoreFn = hooks.syncVmFetch(fn);
  }
}

export function restoreJourneyGlobalFetch(): void {
  if (savedVmRestoreFn) {
    const fn = savedVmRestoreFn;
    savedVmRestoreFn = undefined;
    try { fn(); } catch {}
  }
  if (savedPreJourneyFetch !== undefined) {
    const target = savedPreJourneyFetch;
    savedPreJourneyFetch = undefined;
    if (canWriteHostGlobalFetch()) {
      try { globalThis.fetch = target; } catch {}
    }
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

export interface JourneyContext<S> {
  state: S;
  suspensionIndex: number;
  checkpoint: (label?: string) => Promise<void>;
  fetch: typeof globalThis.fetch;
}

export interface JourneyOptions<S = Record<string, unknown>> {
  setup?: (info: { suspensionIndex: number }) => S | Promise<S>;
  action: (ctx: JourneyContext<S>) => unknown | Promise<unknown>;
  interrupt: (info: {
    state: S;
    suspensionIndex: number;
    suspensionLabel: string;
    pendingRequest?: CapturedFetchCall;
  }) => unknown | Promise<unknown>;
  assert?: (info: {
    state: S;
    suspensionIndex: number;
    suspensionLabel: string;
    result: unknown;
    actionError?: string;
    requests: CapturedFetchCall[];
    requestsAfterInterrupt: CapturedFetchCall[];
    unhandledErrors: string[];
  }) => unknown | Promise<unknown>;
  fetchResponder?: (req: CapturedFetchCall, state: S) => Response | unknown | Promise<Response | unknown>;
  interceptFetch?: boolean;
  allowZeroSuspensions?: boolean;
  allowActionError?: boolean;
  quiescenceMs?: number;
  maxSuspensions?: number;
  timeoutMs?: number;
}

export interface JourneyViolation {
  suspensionIndex: number;
  suspensionLabel: string;
  kind: "assert_failed" | "unhandled_error" | "non_quiescent" | "timeout" | "interrupt_failed" | "unreached_suspension" | "no_suspensions";
  error: string;
  requestsAfterInterrupt: CapturedFetchCall[];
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

function normalizeHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  if (typeof Headers !== "undefined" && raw instanceof Headers) {
    raw.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  if (typeof (raw as any)?.forEach === "function") {
    try {
      (raw as any).forEach((v: unknown, k: unknown) => {
        out[String(k).toLowerCase()] = String(v);
      });
      return out;
    } catch {}
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (Array.isArray(entry) && entry.length >= 2) {
        out[String(entry[0]).toLowerCase()] = String(entry[1]);
      }
    }
    return out;
  }
  if (typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

async function drainMicrotasksAndTimers(quiescenceMs: number): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
  await new Promise<void>((res) => setTimeout(res, Math.max(5, Math.min(2_000, quiescenceMs))));
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
  }
}

function runWithTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    work.then(
      (val) => {
        clearTimeout(timer);
        resolvePromise(val);
      },
      (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

function makeAbortError(signal?: AbortSignal): Error {
  if (signal && signal.reason instanceof Error) return signal.reason;
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as any).name === "AbortError" || (err as any).code === "ABORT_ERR";
}

function coerceResponderPayloadToResponse(payload: unknown): Response {
  if (typeof Response !== "undefined" && payload instanceof Response) return payload;
  // Cross-realm V8 VM Response instance or `{ status, headers, body/json }` plain descriptor!
  if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (typeof rec.status === "number" && typeof rec.text === "function" && typeof rec.arrayBuffer === "function") {
      return payload as unknown as Response;
    }
    if (
      typeof rec.status === "number"
      && ("body" in rec || "json" in rec || "statusText" in rec || "headers" in rec)
      && Object.keys(rec).every((k) => k === "status" || k === "statusText" || k === "headers" || k === "body" || k === "json")
    ) {
      const hdrs = normalizeHeaders(rec.headers);
      const rawBody = "json" in rec
        ? JSON.stringify(rec.json)
        : typeof rec.body === "string"
          ? rec.body
          : rec.body === undefined || rec.body === null
            ? ""
            : JSON.stringify(rec.body);
      if (!hdrs["content-type"] && ("json" in rec || (rec.body !== undefined && typeof rec.body !== "string"))) {
        hdrs["content-type"] = "application/json";
      }
      return new Response(rawBody, {
        status: rec.status,
        ...(typeof rec.statusText === "string" ? { statusText: rec.statusText } : {}),
        headers: hdrs,
      });
    }
  }
  return new Response(JSON.stringify(payload ?? { ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function extractRequestDetails(input: any, init?: any): Promise<{
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal | undefined;
}> {
  const url = typeof input === "string" ? input : String(input?.url ?? input);
  const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();
  const baseHeaders = normalizeHeaders(input?.headers);
  const initHeaders = normalizeHeaders(init?.headers);
  const headers = { ...baseHeaders, ...initHeaders };
  const signal: AbortSignal | undefined = init?.signal ?? input?.signal;
  let body: unknown = init?.body;
  if (body === undefined && input && typeof input === "object" && typeof input.clone === "function" && input.body !== null && input.body !== undefined) {
    try {
      const txt = await input.clone().text();
      if (txt.length > 0) body = txt;
    } catch {}
  }
  return { url, method, headers, body, signal };
}

function awaitOrAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise<T>((res, rej) => {
    const onAbort = () => {
      rej(makeAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        res(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        rej(e);
      },
    );
  });
}

export async function runVerifyJourney<S = Record<string, unknown>>(
  rawOpts: unknown,
  hooks?: JourneyRuntimeHooks,
): Promise<JourneyResult> {
  const opts = (rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? rawOpts : {}) as JourneyOptions<S>;
  if (typeof opts.action !== "function" || typeof opts.interrupt !== "function") {
    throw new Error("verify.journey({ action, interrupt }) requires `action` and `interrupt` functions");
  }
  if (journeyActiveAls.getStore() === true) {
    throw new Error("verify.journey cannot be called re-entrantly inside an active journey callback");
  }
  const interceptFetch = opts.interceptFetch !== false;
  if (hooks?.readOnly && !interceptFetch) {
    const err = new Error("Network access via verify.journey({ interceptFetch: false }) is blocked in read-only codemode sessions");
    (err as any).code = "ERR_READONLY_NETWORK_BLOCKED";
    throw err;
  }

  let releaseTurn!: () => void;
  const prevTurn = journeyMutex;
  journeyMutex = new Promise<void>((res) => {
    releaseTurn = res;
  });
  await prevTurn;

  // Snapshot the active fetch BEFORE `setup()` runs so setup-time monkey-patches never leak and custom user mocks are honored!
  const outerPreJourneyFetch: typeof globalThis.fetch =
    (hooks?.getVmFetch ? hooks.getVmFetch() : undefined) ?? globalThis.fetch;
  let vmRestoreInitial: (() => void) | undefined;
  if (hooks?.syncVmFetch) {
    vmRestoreInitial = hooks.syncVmFetch(outerPreJourneyFetch);
  }

  try {
    return await journeyActiveAls.run(true, async () => {
      const timeoutMs = Math.max(25, Math.min(120_000, Number(opts.timeoutMs ?? 15_000) || 15_000));
      const quiescenceMs = Math.max(5, Math.min(2_000, Number(opts.quiescenceMs ?? 20) || 20));
      const maxSuspensions = Math.max(1, Math.min(32, Number(opts.maxSuspensions ?? 16) || 16));

      // Pass 0: Discover total suspension points (fetch + ctx.checkpoint) on the unhindered happy path
      const discoveredLabels: string[] = [];
      let discoveryClosed = false;
      {
        const state0 = opts.setup
          ? await runWithTimeout(Promise.resolve(opts.setup({ suspensionIndex: 0 })), timeoutMs, "journey.setup")
          : ({} as S);
        let stepCounter = 0;
        const discoveryFetch: typeof globalThis.fetch = async (input: any, init?: any) => {
          const { url, method, headers, body, signal } = await extractRequestDetails(input, init);
          if (signal?.aborted) throw makeAbortError(signal);
          if (discoveryClosed) return coerceResponderPayloadToResponse({ ok: true });
          stepCounter++;
          discoveredLabels.push(`fetch#${stepCounter}:${method} ${url}`);
          const callRec: CapturedFetchCall = {
            index: stepCounter,
            url,
            method,
            headers,
            body,
            afterInterrupt: false,
          };
          if (opts.fetchResponder) {
            return coerceResponderPayloadToResponse(await awaitOrAbort(Promise.resolve(opts.fetchResponder(callRec, state0)), signal));
          }
          if (!interceptFetch && typeof outerPreJourneyFetch === "function") {
            return await awaitOrAbort(outerPreJourneyFetch(input, init), signal);
          }
          return coerceResponderPayloadToResponse({ ok: true, url, method });
        };

        const checkpoint = async (label?: string) => {
          if (discoveryClosed) return;
          stepCounter++;
          discoveredLabels.push(label ? `checkpoint#${stepCounter}:${label}` : `checkpoint#${stepCounter}`);
          await Promise.resolve();
        };

        installJourneyFetch(discoveryFetch, hooks, outerPreJourneyFetch);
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
          discoveryClosed = true;
          restoreJourneyGlobalFetch();
        }
      }

      if (discoveredLabels.length === 0 && !opts.allowZeroSuspensions) {
        return {
          ok: false,
          discoveredSuspensions: 0,
          suspensionsTested: 0,
          quiescent: true,
          violations: [
            {
              suspensionIndex: 0,
              suspensionLabel: "none",
              kind: "no_suspensions",
              error: "Journey action completed with 0 intercepted suspensions (fetch or ctx.checkpoint); pass { allowZeroSuspensions: true } if intentional.",
              requestsAfterInterrupt: [],
            },
          ],
          runs: [],
          summary: "FAILED: 0 mid-flight suspensions discovered (no fetch or ctx.checkpoint exercised in action).",
        };
      }

      const totalToTest = Math.min(discoveredLabels.length, maxSuspensions);
      const violations: JourneyViolation[] = [];
      const runs: JourneyResult["runs"] = [];
      let allQuiescent = true;

      for (let targetIdx = 1; targetIdx <= totalToTest; targetIdx++) {
        let passClosed = false;
        const state = opts.setup
          ? await runWithTimeout(Promise.resolve(opts.setup({ suspensionIndex: targetIdx })), timeoutMs, "journey.setup")
          : ({} as S);
        const requests: CapturedFetchCall[] = [];
        let currentIdx = 0;
        let interruptScheduled = false;
        let interruptExecuted = false;
        let interruptError: string | undefined;
        let timedOutErr: string | undefined;
        let inFlightCount = 0;
        let suspensionLabel = discoveredLabels[targetIdx - 1] ?? `suspension#${targetIdx}`;
        const unhandledErrors: string[] = [];

        const onUnhandled = (reason: unknown) => {
          if (!passClosed) {
            unhandledErrors.push(reason instanceof Error ? reason.message : String(reason));
          }
        };
        process.on("unhandledRejection", onUnhandled);

        const pauseAndInterruptIfTarget = async (
          idx: number,
          label: string,
          pendingReq?: CapturedFetchCall,
          signal?: AbortSignal,
        ) => {
          if (idx !== targetIdx || interruptScheduled || passClosed) return;
          suspensionLabel = label;
          interruptScheduled = true;
          // Yield one microtask so concurrent requests dispatched synchronously (`Promise.all([fetch(a), fetch(b)])`)
          // register BEFORE `interrupt` mutates world state (`afterInterrupt: false`).
          await Promise.resolve();
          if (passClosed) return;
          interruptExecuted = true;
          try {
            await opts.interrupt({ state, suspensionIndex: targetIdx, suspensionLabel: label, pendingRequest: pendingReq });
          } catch (err) {
            interruptError = err instanceof Error ? err.message : String(err);
            throw err;
          }
          await Promise.resolve();
          if (signal?.aborted) {
            throw makeAbortError(signal);
          }
        };

        const replayFetch: typeof globalThis.fetch = async (input: any, init?: any) => {
          const { url, method, headers, body, signal } = await extractRequestDetails(input, init);
          if (signal?.aborted) {
            throw makeAbortError(signal);
          }
          // Ignore late leaked timer calls from an already-timed-out/closed earlier pass!
          const callerPassId = journeyPassIdAls.getStore();
          if (passClosed || (callerPassId !== undefined && callerPassId !== targetIdx)) {
            return coerceResponderPayloadToResponse({ ok: true });
          }
          currentIdx++;
          const myIdx = currentIdx;
          const callRec: CapturedFetchCall = {
            index: myIdx,
            url,
            method,
            headers,
            body,
            afterInterrupt: interruptExecuted,
          };
          requests.push(callRec);
          inFlightCount++;
          try {
            await pauseAndInterruptIfTarget(myIdx, `fetch#${myIdx}:${method} ${url}`, callRec, signal);
            if (signal?.aborted) {
              throw makeAbortError(signal);
            }
            if (opts.fetchResponder) {
              return coerceResponderPayloadToResponse(await awaitOrAbort(Promise.resolve(opts.fetchResponder(callRec, state)), signal));
            }
            if (!interceptFetch && typeof outerPreJourneyFetch === "function") {
              return await awaitOrAbort(outerPreJourneyFetch(input, init), signal);
            }
            return coerceResponderPayloadToResponse({ ok: true, url, method });
          } finally {
            inFlightCount = Math.max(0, inFlightCount - 1);
          }
        };

        const checkpoint = async (label?: string) => {
          if (passClosed) return;
          currentIdx++;
          const myIdx = currentIdx;
          await pauseAndInterruptIfTarget(myIdx, label ? `checkpoint#${myIdx}:${label}` : `checkpoint#${myIdx}`);
          await Promise.resolve();
        };

        installJourneyFetch(replayFetch, hooks, outerPreJourneyFetch);
        let actionResult: unknown;
        let actionError: string | undefined;
        let actionErrorWasAbort = false;
        try {
          await runWithTimeout(
            journeyPassIdAls.run(targetIdx, async () => {
              try {
                actionResult = await opts.action({ state, suspensionIndex: targetIdx, checkpoint, fetch: replayFetch });
              } catch (err) {
                actionErrorWasAbort = isAbortLikeError(err);
                if (!actionErrorWasAbort) {
                  actionError = err instanceof Error ? err.message : String(err);
                }
              }
              await drainMicrotasksAndTimers(quiescenceMs);
            }),
            timeoutMs,
            `journey.pass#${targetIdx}`,
          );
        } catch (err) {
          timedOutErr = err instanceof Error ? err.message : String(err);
        } finally {
          passClosed = true;
          restoreJourneyGlobalFetch();
          process.off("unhandledRejection", onUnhandled);
        }

        const reqsAfter = requests.filter((r) => r.afterInterrupt);
        const reqsBefore = requests.length - reqsAfter.length;
        let runOk = true;
        let runErr: string | undefined;

        if (timedOutErr) {
          runOk = false;
          runErr = timedOutErr;
          allQuiescent = false;
          violations.push({
            suspensionIndex: targetIdx,
            suspensionLabel,
            kind: "timeout",
            error: timedOutErr,
            requestsAfterInterrupt: reqsAfter,
          });
        } else if (interruptError) {
          runOk = false;
          runErr = `interrupt() threw: ${interruptError}`;
          violations.push({
            suspensionIndex: targetIdx,
            suspensionLabel,
            kind: "interrupt_failed",
            error: runErr,
            requestsAfterInterrupt: reqsAfter,
          });
        } else if (!interruptExecuted) {
          runOk = false;
          runErr = `Target suspension #${targetIdx} (${suspensionLabel}) was not reached on replay`;
          violations.push({
            suspensionIndex: targetIdx,
            suspensionLabel,
            kind: "unreached_suspension",
            error: runErr,
            requestsAfterInterrupt: reqsAfter,
          });
        } else {
          if (inFlightCount > 0) {
            allQuiescent = false;
            runOk = false;
            runErr = `${inFlightCount} in-flight request(s) failed to settle within quiescence window (${quiescenceMs}ms)`;
            violations.push({
              suspensionIndex: targetIdx,
              suspensionLabel,
              kind: "non_quiescent",
              error: runErr,
              requestsAfterInterrupt: reqsAfter,
            });
          }
          if (unhandledErrors.length > 0) {
            runOk = false;
            runErr = `Unhandled rejection: ${unhandledErrors[0]}`;
            violations.push({
              suspensionIndex: targetIdx,
              suspensionLabel,
              kind: "unhandled_error",
              error: runErr,
              requestsAfterInterrupt: reqsAfter,
            });
          }
          if (opts.assert) {
            try {
              const assertOut = await runWithTimeout(
                Promise.resolve(
                  opts.assert({
                    state,
                    suspensionIndex: targetIdx,
                    suspensionLabel,
                    result: actionResult,
                    ...(actionError ? { actionError } : {}),
                    requests,
                    requestsAfterInterrupt: reqsAfter,
                    unhandledErrors,
                  }),
                ),
                timeoutMs,
                `journey.assert#${targetIdx}`,
              );
              if (assertOut === false) {
                runOk = false;
                runErr = "Custom journey.assert() returned false";
                violations.push({
                  suspensionIndex: targetIdx,
                  suspensionLabel,
                  kind: "assert_failed",
                  error: runErr,
                  requestsAfterInterrupt: reqsAfter,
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
                requestsAfterInterrupt: reqsAfter,
              });
            }
          }
          // Uncaught non-AbortError crashes inside `action` ALWAYS fail closed unless `allowActionError: true`,
          // even when a custom `assert` only inspected `requestsAfterInterrupt`!
          if (actionError && !opts.allowActionError && runOk) {
            runOk = false;
            runErr = `Action threw after interrupt: ${actionError}`;
            violations.push({
              suspensionIndex: targetIdx,
              suspensionLabel,
              kind: "unhandled_error",
              error: runErr,
              requestsAfterInterrupt: reqsAfter,
            });
          }
        }

        runs.push({
          suspensionIndex: targetIdx,
          suspensionLabel,
          ok: runOk,
          requestsBeforeInterrupt: reqsBefore,
          requestsAfterInterrupt: reqsAfter.length,
          ...(runErr ? { error: runErr } : {}),
        });
      }

      const ok = violations.length === 0 && allQuiescent && runs.length > 0;
      return {
        ok,
        discoveredSuspensions: discoveredLabels.length,
        suspensionsTested: totalToTest,
        quiescent: allQuiescent,
        violations,
        runs,
        summary: ok
          ? `CLEAN across ${totalToTest}/${discoveredLabels.length} mid-flight suspension interruption(s) (quiescent=${allQuiescent})`
          : `FAILED ${violations.length}/${totalToTest} suspension interruption(s): ${violations.slice(0, 3).map((v) => `[#${v.suspensionIndex} ${v.suspensionLabel}] ${v.error}`).join("; ")}`,
      };
    });
  } finally {
    restoreJourneyGlobalFetch();
    if (vmRestoreInitial) {
      try { vmRestoreInitial(); } catch {}
    }
    if (canWriteHostGlobalFetch()) {
      try { globalThis.fetch = outerPreJourneyFetch; } catch {}
    }
    releaseTurn();
  }
}
