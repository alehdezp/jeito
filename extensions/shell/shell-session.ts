// One loaded extension owns one private directory and every process it starts.
import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { leanCtxEnv, normalizeLeanCtxHints, formatLeanCtxElisionNotice } from "./lean-ctx-runtime.mjs";
import { readLogSlice, readFilteredLogSlice, FILTER_READ_TIMEOUT_MS, logViewDetails, limitLogViewLines, formatLogView, createOutputLineCounter, countOutputChunk, finishOutputLineCount, LEAN_AUTO_COMPACT_MAX_BYTES, shouldBypassLeanCtxForAuto, shouldPreserveVerbatimOutput, countLeanElidedLines, isMangledLeanOutput, extractFailureSummaryLines, readBoundedLogForFailureSummary, shouldBuildFailureSummary, readLastNonEmptyLine, preserveNodeTapSummary, herdrWorktreeMissingNodeModulesHint } from "./shell-output.mjs";
import { commandTargetsCredentialFile, redactSecretsText } from "./secret-redactor.ts";
import { applyCodemodePatchBody, parseLineRangeSpec } from "./codemode-patch.ts";
import { resolveCodemodeStateDir } from "./codemode-store.ts";
import * as piSdk from "@earendil-works/pi-coding-agent";
import { buildLabChildEnv, findActiveLabForPath, isLabCwdSpec, resolveLabCwd } from "./lab-workspace.ts";

const DEF_WAIT = 10;
const COALESCED_SPIN_WAIT_SECONDS = 15;
const SPIN_POLL_HINT = '[Hint: pass wait: 60, untilMatch: "PASS|FAIL|Listening" instead of polling wait: 0]';
export const MAX_JOBS_WAIT_SECONDS = 600;
export const CODEMODE_FOREGROUND_WAIT_SECONDS = 60;
export const SHELL_ACTIVE_JOBS_KEY = Symbol.for("pi.jeito.shellActiveJobs.v1");
const ACTIVE_SHELL_SESSIONS = new Set<ShellSession>();

(globalThis as Record<symbol, unknown>)[SHELL_ACTIVE_JOBS_KEY] = () => {
  let count = 0;
  for (const session of ACTIVE_SHELL_SESSIONS) {
    if (session.disposed) continue;
    const countedIds = new Set<string>();
    for (const job of session.jobs.values()) {
      if (!job.settled || job.retainedDescendants) {
        count += 1;
        if (job.id) countedIds.add(job.id);
      }
    }
    for (const job of session.codemodeJobs) {
      if (!job.settled && (!job.id || !countedIds.has(job.id))) {
        count += 1;
        if (job.id) countedIds.add(job.id);
      }
    }
    for (const rawJob of session.owned) {
      const job = rawJob as any;
      if (!job.settled && (!job.id || !countedIds.has(job.id))) {
        count += 1;
      }
    }
  }
  return count;
};
const TERM_GRACE_MS = 250;
const REDACT_PENDING_MAX_CHARS = 64 * 1024;
const ANCHOR = fileURLToPath(new URL("./process-anchor.mjs", import.meta.url));
const BASH = existsSync("/bin/bash") ? "/bin/bash" : "/usr/bin/bash";

export type BashCallerPolicy = { insideCodemode?: boolean; onUpdate?: (result: any) => void; previewMaxBytes?: number; requestedMode?: "auto" | "lean" | "raw"; ignoredWaitSeconds?: number; stdin?: string };
export type NativeToolResult = { content: Array<{ type: string; [key: string]: any }>; [key: string]: any };
export type NativeCallCollection = { calls?: any; usage?: any };
type CodemodeJob = {
  kind: "codemode"; id: string; logPath: string; controller: AbortController; done: Promise<void>;
  status: "running" | "completed" | "failed"; startTime: number; settled: boolean;
  waiting: number; exposed: boolean; notified: boolean; usageReported: boolean;
  captureComplete: boolean; capturedBytes: number; cursor: number;
  progressSequence: number; deliveredProgressSequence: number; mediaReported: boolean;
  captureError?: string; cancelled?: boolean; cancellationError?: string; completionError?: string;
  completionTimer?: ReturnType<typeof setTimeout>; deltaRead?: Promise<unknown>;
  outputLines?: number; nativeResult?: NativeToolResult; nativeUpdate?: NativeToolResult;
  collectNativeCalls?: (baseUsage?: any) => NativeCallCollection;
  finalCallCollection?: NativeCallCollection; usageCollectionError?: string;
  outputWaiters?: Set<() => void>;
};
// Both public tools return the bounded output itself, apart from presentation.
// Optional metadata describes the actual snapshot and session-local recovery.
export const SHELL_OUTPUT_SCHEMA = {
  type: "object", required: ["output", "status", "isError"], additionalProperties: true,
  properties: {
    output: { type: "string", description: "Bounded captured output for execution/inspection, without Shell headers; saved-cell/list/control text for non-output actions. May be a tail; inspect truncation and recovery before parsing." },
    status: { type: "string", enum: ["running", "stopped", "completed", "failed", "inspected"] },
    isError: { type: "boolean" },
    kind: { type: "string", enum: ["bash", "codemode"] },
    nativeResult: { type: "object", additionalProperties: true, description: "Retained original native script result, including images, structured data and historical usage. Only the first returned completion reports usage at the tool-result top level." },
    nativeCalls: { type: "object", additionalProperties: true, description: "SDK call-record delta collected after native settlement. Separate from the native progress snapshot; original root records remain unchanged." },
    nativeUpdate: { type: "object", additionalProperties: true, description: "Latest unread native progress snapshot, delivered once by a successful receipt or job inspection. Not a live stdout stream." },
    bodyId: { type: "string" }, jobId: { type: "string" },
    exitCode: { type: "integer", description: "Command exit status, present only after the command has settled." },
    compressed: { type: "boolean" }, mode: { type: "string", enum: ["lean", "raw", "native"] },
    logPath: { type: "string" }, captureComplete: { type: "boolean" },
    capturedBytes: { type: "integer" }, truncated: { type: "boolean" },
    outputBytes: { type: "integer" }, shownBytes: { type: "integer" }, omittedBytes: { type: "integer" },
    recovery: { type: "object", additionalProperties: true, description: "Exact capture log and truthful LeanCTX tee availability. Tee is buffered, redacted by upstream, capture-capped, and session-local." },
    jobs: { type: "array", items: { type: "object", additionalProperties: true } },
  },
};
function structuredResult(result: any, output: string = result.content.filter((item: any) => item.type === "text").map((item: any) => item.text).join("\n")) {
  result.structuredContent = { ...result.details, status: result.details?.status ?? "inspected", output, isError: !!result.isError };
  return result;
}
function nativeProgressSummary(update: NativeToolResult): string {
  const calls = update.details?.calls;
  const brief = (value: unknown) => String(value ?? "unknown").replace(/[\r\n]/g, " ").slice(0, 160);
  const rows = Array.isArray(calls) ? calls.slice(-20).map(call => `${brief(call.name)} [${brief(call.status)}] ${brief(call.id)}`) : [];
  return `\n[Native progress snapshot${rows.length ? `\n${rows.join("\n")}${calls.length > 20 ? "\n[Earlier calls omitted]" : ""}` : ": update available in nativeUpdate"}]\n`;
}
function outputMode(p: { mode?: string; raw?: boolean }, insideCodemode: boolean) {
  if (p.mode !== undefined && !["auto", "lean", "raw"].includes(p.mode)) throw new Error("mode must be auto, lean, or raw");
  if (p.raw !== undefined && typeof p.raw !== "boolean") throw new Error("raw must be a boolean");
  const selected = p.mode ?? "auto";
  const automatic = insideCodemode ? "raw" : "lean";
  if (p.raw !== undefined && p.mode !== undefined && (selected === "auto" ? automatic : selected) !== (p.raw ? "raw" : "lean")) throw new Error("Contradictory mode and raw; supply one output selection");
  return p.raw !== undefined ? (p.raw ? "raw" : "lean") : selected === "auto" ? automatic : selected;
}
function elapsed(ms) { const s = Math.floor(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`; }
function isBodyId(id) { return /^sh-[A-Za-z0-9_.-]+$/.test(String(id || "")); }
function isJobId(id) { return /^job-\d+$/.test(String(id || "")); }
function sig(name) { return ({ term: "SIGTERM", kill: "SIGKILL", stop: "SIGSTOP", cont: "SIGCONT" })[name] || name; }
function signalExitCode(signal) { return ({ SIGTERM: 143, SIGKILL: 137 })[signal] || 1; }
function abortError() { return new Error("Shell operation cancelled", { cause: "abort" }); }
function checkSignal(signal) { if (signal?.aborted) throw abortError(); }
function checkWait(value, maxSeconds?: number) {
  if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new Error("wait must be a finite non-negative number");
  if (value !== undefined && maxSeconds !== undefined && value > maxSeconds) throw new Error(`wait must be <= ${maxSeconds} seconds`);
}
function expandHomePrefix(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  if (trimmed.startsWith("$HOME/") || trimmed.startsWith("$HOME\\")) {
    return join(homedir(), trimmed.slice(6));
  }
  if (trimmed.startsWith("${HOME}/") || trimmed.startsWith("${HOME}\\")) {
    return join(homedir(), trimmed.slice(8));
  }
  return trimmed;
}
export function resolveEffectiveCwd(rawCwd: unknown, baseCwd?: string, sessionIdOrCtx?: unknown): string {
  const root = typeof baseCwd === "string" && baseCwd.trim() ? expandHomePrefix(baseCwd) : process.cwd();
  if (rawCwd === undefined) return root;
  if (typeof rawCwd !== "string" || !rawCwd.trim()) {
    throw new Error("cwd must be a non-empty string");
  }
  if (isLabCwdSpec(rawCwd)) {
    return resolveLabCwd(rawCwd, root, sessionIdOrCtx).effectiveCwd;
  }
  const target = resolve(root, expandHomePrefix(rawCwd));
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(target);
  } catch {
    throw new Error(`cwd does not exist: ${target}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`cwd is not a directory: ${target}`);
  }
  return target;
}
function withOverriddenCwd(ctx: any, effectiveCwd: string): any {
  if (!ctx || typeof ctx !== "object") return { cwd: effectiveCwd };
  if (ctx.cwd === effectiveCwd) return ctx;
  const descriptors = Object.getOwnPropertyDescriptors(ctx);
  descriptors.cwd = { value: effectiveCwd, enumerable: true, configurable: true, writable: false };
  return Object.defineProperties(Object.create(Object.getPrototypeOf(ctx)), descriptors);
}
function notifyJobOutput(job: any): void {
  if (!job?.outputWaiters?.size) return;
  for (const fn of [...job.outputWaiters]) {
    try { fn(); } catch {}
  }
}
function jobSnapshotLen(job: any): number {
  return (job?.capturedBytes ?? 0) + (job?.kind === "codemode" ? (job?.progressSequence ?? 0) : 0);
}

// A single wait owns and removes both its timer and abort listener. A soft expiry
// returns control to the caller without signalling or terminating the job.
function waitFor(job, seconds, signal) {
  return new Promise(resolve => {
    let settled = false, timer;
    const finish = result => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", aborted); resolve(result); };
    const aborted = () => finish("aborted");
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) return finish("aborted");
    if (seconds !== undefined) timer = setTimeout(() => finish("wait"), Math.min(seconds * 1000, 2 ** 31 - 1));
    job.done.then(() => finish("done"));
  });
}
function waitForOutputOrDone(job: any, seconds: number, signal?: AbortSignal): Promise<"done" | "output" | "wait" | "aborted"> {
  if (job.settled) return Promise.resolve("done");
  if (signal?.aborted) return Promise.resolve("aborted");
  const startLen = jobSnapshotLen(job);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: "done" | "output" | "wait" | "aborted") => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      job.outputWaiters?.delete(onOutput);
      resolve(outcome);
    };
    const onAbort = () => finish("aborted");
    const onOutput = () => {
      if (job.settled) finish("done");
      else if (jobSnapshotLen(job) > startLen) finish("output");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    (job.outputWaiters ??= new Set()).add(onOutput);
    timer = setTimeout(() => finish("wait"), Math.min(seconds * 1000, 2 ** 31 - 1));
    job.done.then(() => finish("done"));
  });
}
const MAX_UNTIL_MATCH_PATTERN_LEN = 512;
const MAX_UNTIL_MATCH_LINE_CHARS = 4096;
const LOG_SCAN_CHUNK_BYTES = 512 * 1024;

function parseQuantifierAt(pattern: string, pos: number): { end: number; repeatsMoreThanOnce: boolean } | undefined {
  const ch = pattern[pos];
  if (ch === "+" || ch === "*") {
    return { end: pos + 1, repeatsMoreThanOnce: true };
  }
  if (ch === "{") {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (m) {
      const min = Number(m[1]);
      const max = m[2] === undefined ? min : (m[2] === "" ? Infinity : Number(m[2]));
      return { end: pos + m[0].length, repeatsMoreThanOnce: max > 1 };
    }
  }
  return undefined;
}

function hasOverlappingAlternation(groupBody: string): boolean {
  const body = groupBody.replace(/^\?(?::|=|!|<=|<!|<[^>]+>)/, "");
  const parts: string[] = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "\\") { i++; continue; }
    if (inClass) { if (ch === "]") inClass = false; continue; }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "(") { depth++; continue; }
    if (ch === ")") { depth = Math.max(0, depth - 1); continue; }
    if (ch === "|" && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  if (parts.length < 2) return false;
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i]!;
    if (!a || /(?:^|[^\\])\./.test(a)) return true;
    for (let j = i + 1; j < parts.length; j++) {
      const b = parts[j]!;
      if (!b || a === b || a.startsWith(b) || b.startsWith(a)) return true;
    }
  }
  return false;
}

function hasUnsafeReDoSPattern(pattern: string): boolean {
  const stack: Array<{ start: number; hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ start: i, hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1]!.hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      if (!frame) continue;
      const quant = parseQuantifierAt(pattern, i + 1);
      if (quant?.repeatsMoreThanOnce) {
        if (frame.hasQuantifier) return true;
        if (frame.hasAlternation && hasOverlappingAlternation(pattern.slice(frame.start + 1, i))) return true;
        for (const parent of stack) parent.hasQuantifier = true;
      } else if (frame.hasQuantifier) {
        for (const parent of stack) parent.hasQuantifier = true;
      }
      continue;
    }
    const quant = parseQuantifierAt(pattern, i);
    if (quant?.repeatsMoreThanOnce) {
      for (const frame of stack) frame.hasQuantifier = true;
      i = quant.end - 1;
    }
  }
  return false;
}

function compileUntilMatch(pattern: unknown): RegExp | undefined {
  if (pattern === undefined) return undefined;
  if (typeof pattern !== "string" || !pattern.length) throw new Error("untilMatch must be a non-empty regex string");
  if (pattern.length > MAX_UNTIL_MATCH_PATTERN_LEN) {
    throw new Error(`Invalid jobs untilMatch regex: pattern length exceeds ${MAX_UNTIL_MATCH_PATTERN_LEN} characters`);
  }
  if (hasUnsafeReDoSPattern(pattern)) {
    throw new Error("Invalid jobs untilMatch regex: nested quantifier or overlapping repetition rejected (ReDoS guard)");
  }
  try {
    return new RegExp(pattern);
  } catch (err) {
    throw new Error(`Invalid jobs untilMatch regex: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function testLineMatchesBounded(re: RegExp, line: string): boolean {
  if (!line) return false;
  if (line.length <= MAX_UNTIL_MATCH_LINE_CHARS) return re.test(line);
  return re.test(line.slice(0, MAX_UNTIL_MATCH_LINE_CHARS))
    || re.test(line.slice(-MAX_UNTIL_MATCH_LINE_CHARS));
}

function scanLogForMatch(logPath: string, startOffset: number, re: RegExp, settled: boolean): { matchedLine?: string; nextOffset: number } {
  let fd: number | undefined;
  try {
    const size = statSync(logPath).size;
    if (size <= startOffset) return { nextOffset: startOffset };
    fd = openSync(logPath, "r");
    let offset = startOffset;
    let lineStartOffset = startOffset;
    let carry = "";
    const buf = Buffer.allocUnsafe(Math.min(size - startOffset, LOG_SCAN_CHUNK_BYTES));

    while (offset < size) {
      const toRead = Math.min(size - offset, buf.length);
      const readBytes = readSync(fd, buf, 0, toRead, offset);
      if (readBytes <= 0) break;
      const slice = buf.subarray(0, readBytes);
      const chunk = slice.toString("utf8");
      const combined = carry ? `${carry}${chunk}` : chunk;
      const lines = combined.split(/\r?\n/);
      const endsWithNl = chunk.endsWith("\n");
      const atEof = offset + readBytes >= size;
      const completeCount = endsWithNl || (atEof && settled) ? lines.length : Math.max(0, lines.length - 1);

      for (let i = 0; i < completeCount; i++) {
        const line = lines[i]!;
        if (testLineMatchesBounded(re, line)) {
          return { matchedLine: line.length > 300 ? `${line.slice(0, 299)}…` : line, nextOffset: offset + readBytes };
        }
      }

      const lastNl = slice.lastIndexOf(0x0a);
      if (endsWithNl) {
        carry = "";
        lineStartOffset = offset + readBytes;
      } else if (atEof && !settled) {
        const partial = lines[lines.length - 1] ?? "";
        if (testLineMatchesBounded(re, partial)) {
          return { matchedLine: partial.length > 300 ? `${partial.slice(0, 299)}…` : partial, nextOffset: offset + readBytes };
        }
        if (lastNl >= 0) lineStartOffset = offset + lastNl + 1;
        return { nextOffset: lineStartOffset };
      } else {
        const partial = lines[lines.length - 1] ?? "";
        carry = partial.length > MAX_UNTIL_MATCH_LINE_CHARS * 2 ? partial.slice(-MAX_UNTIL_MATCH_LINE_CHARS) : partial;
        if (lastNl >= 0) lineStartOffset = offset + lastNl + 1;
      }

      offset += readBytes;
    }
    return { nextOffset: settled ? offset : lineStartOffset };
  } catch {
    return { nextOffset: startOffset };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}
function waitForJobWithMatch(
  job: any,
  seconds: number | undefined,
  untilRe: RegExp,
  startOffset: number,
  signal?: AbortSignal,
): Promise<{ outcome: "done" | "match" | "wait" | "aborted"; matchedLine?: string }> {
  if (signal?.aborted) return Promise.resolve({ outcome: "aborted" });
  let scanOffset = startOffset;
  const initial = scanLogForMatch(job.logPath, scanOffset, untilRe, Boolean(job.settled));
  scanOffset = initial.nextOffset;
  if (initial.matchedLine !== undefined) return Promise.resolve({ outcome: "match", matchedLine: initial.matchedLine });
  if (job.settled) return Promise.resolve({ outcome: "done" });
  if (seconds === 0) return Promise.resolve({ outcome: "wait" });
  return new Promise((resolve) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (res: { outcome: "done" | "match" | "wait" | "aborted"; matchedLine?: string }) => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      job.outputWaiters?.delete(onOutput);
      resolve(res);
    };
    const onAbort = () => finish({ outcome: "aborted" });
    const onOutput = () => {
      const hit = scanLogForMatch(job.logPath, scanOffset, untilRe, Boolean(job.settled));
      scanOffset = hit.nextOffset;
      if (hit.matchedLine !== undefined) finish({ outcome: "match", matchedLine: hit.matchedLine });
      else if (job.settled) finish({ outcome: "done" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    (job.outputWaiters ??= new Set()).add(onOutput);
    if (seconds !== undefined) timer = setTimeout(() => finish({ outcome: "wait" }), Math.min(seconds * 1000, 2 ** 31 - 1));
    job.done.then(() => {
      const hit = scanLogForMatch(job.logPath, scanOffset, untilRe, true);
      if (hit.matchedLine !== undefined) finish({ outcome: "match", matchedLine: hit.matchedLine });
      else finish({ outcome: "done" });
    });
  });
}
function waitForJobsBarrier(
  targetJobs: any[],
  mode: "all" | "any",
  seconds: number | undefined,
  untilRe: RegExp | undefined,
  delta: boolean,
  signal?: AbortSignal,
): Promise<{ trigger: "all" | "any" | "match" | "wait" | "aborted"; matchedJobId?: string; matchedLine?: string }> {
  if (signal?.aborted) return Promise.resolve({ trigger: "aborted" });
  const offsets = new Map<string, number>();
  for (const job of targetJobs) {
    offsets.set(job.id, delta ? (job.cursor ?? 0) : 0);
  }
  if (untilRe) {
    for (const job of targetJobs) {
      const hit = scanLogForMatch(job.logPath, offsets.get(job.id) ?? 0, untilRe, Boolean(job.settled));
      offsets.set(job.id, hit.nextOffset);
      if (hit.matchedLine !== undefined) {
        return Promise.resolve({ trigger: "match", matchedJobId: job.id, matchedLine: hit.matchedLine });
      }
    }
  }
  const checkSettledTrigger = (): "all" | "any" | undefined => {
    if (mode === "any" && targetJobs.some(j => j.settled)) return "any";
    if (mode === "all" && targetJobs.every(j => j.settled)) return "all";
    return undefined;
  };
  const initialTrigger = checkSettledTrigger();
  if (initialTrigger) return Promise.resolve({ trigger: initialTrigger });
  if (seconds === 0) return Promise.resolve({ trigger: "wait" });

  return new Promise((resolve) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listeners: Array<{ job: any; fn: () => void }> = [];
    const finish = (res: { trigger: "all" | "any" | "match" | "wait" | "aborted"; matchedJobId?: string; matchedLine?: string }) => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      for (const { job, fn } of listeners) job.outputWaiters?.delete(fn);
      resolve(res);
    };
    const onAbort = () => finish({ trigger: "aborted" });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (seconds !== undefined) timer = setTimeout(() => finish({ trigger: "wait" }), Math.min(seconds * 1000, 2 ** 31 - 1));

    for (const job of targetJobs) {
      if (untilRe) {
        const onOutput = () => {
          if (finished) return;
          const hit = scanLogForMatch(job.logPath, offsets.get(job.id) ?? 0, untilRe, Boolean(job.settled));
          offsets.set(job.id, hit.nextOffset);
          if (hit.matchedLine !== undefined) {
            finish({ trigger: "match", matchedJobId: job.id, matchedLine: hit.matchedLine });
          }
        };
        (job.outputWaiters ??= new Set()).add(onOutput);
        listeners.push({ job, fn: onOutput });
      }
      job.done.then(() => {
        if (finished) return;
        if (untilRe) {
          const hit = scanLogForMatch(job.logPath, offsets.get(job.id) ?? 0, untilRe, true);
          offsets.set(job.id, hit.nextOffset);
          if (hit.matchedLine !== undefined) {
            finish({ trigger: "match", matchedJobId: job.id, matchedLine: hit.matchedLine });
            return;
          }
        }
        const trig = checkSettledTrigger();
        if (trig) finish({ trigger: trig });
      });
    }
  });
}

// Start identity is only used for newly discovered unanchored descendant groups.
// Recorded launcher groups retain a live authenticated anchor through escalation.
function processSnapshot() {
  const ps = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,lstart="], { encoding: "utf8" });
  if (ps.status !== 0) throw new Error("Unable to inspect owned Shell process groups");
  return String(ps.stdout || "").trim().split("\n").map(row => {
    const [pid, parent, group, ...started] = row.trim().split(/\s+/);
    return { pid: Number(pid), parent: Number(parent), group: Number(group), identity: started.join(" ") };
  });
}
function descendantGroups(roots, rows) {
  const owned = new Set(roots);
  let changed = true;
  while (changed) {
    changed = false;
    for (const { pid, parent } of rows) if (owned.has(parent) && !owned.has(pid)) { owned.add(pid); changed = true; }
  }
  return rows.filter(row => owned.has(row.pid)).map(row => row.group).filter(group => group > 1);
}
function anchorLeaseIdentity(record: { group: number; pid: number; token: string; socketPath: string }): string {
  return JSON.stringify([record.group, record.pid, record.token, record.socketPath]);
}
function openAnchor(record) {
  return new Promise(resolve => {
    const socket = connect(record.socketPath);
    let data = "", settled = false;
    const finish = value => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (!value) socket.destroy();
      else socket.unref?.();
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), 500);
    timer.unref?.();
    socket.on("error", () => finish(undefined));
    socket.on("data", bytes => {
      data += bytes.toString("utf8");
      if (!data.includes("\n")) return;
      try {
        const observed = JSON.parse(data.split("\n")[0]);
        finish(observed.pid === record.pid && observed.group === record.group && observed.token === record.token ? socket : undefined);
      } catch { finish(undefined); }
    });
  });
}
function signalGroups(groups, signal) {
  const failures = [];
  for (const group of groups) {
    try { process.kill(-group, signal); }
    catch (error) { if (error.code !== "ESRCH") failures.push(`${signal} group ${group}: ${error.message}`); }
  }
  return failures;
}

export class ShellSession {
  pi; leanCtx; root; scripts; launcher; writeCapture; leanDirectories;
  bodies = new Map(); jobs = new Map(); owned = new Set(); timers = new Set();
  // Script promises have no process group and never enter the process-owned set.
  codemodeJobs = new Set<CodemodeJob>();
  // Failed codemode scripts are saved as immutable cm-N cells for // @patch reuse.
  codemodeCells = new Map<string, string>();
  outputReads = new Set(); outputShutdown = new AbortController();
  lastPolledJobId?: string; lastPolledSnapshotLen?: number; lowWaitSpinStreak = 0;
  pendingFinishedReceipts = new Map<string, string>();
  bodyN = 0; jobN = 0; runN = 0; codemodeCellN = 0; disposed = false; disposal; reapTimer; reaping; sessionId?: string;
  setSessionId(id?: string) {
    const next = typeof id === "string" && id.trim() ? id.trim() : undefined;
    const changed = next !== this.sessionId;
    this.sessionId = next;
    if (next && (changed || this.bodies.size === 0)) {
      this.loadPersistedBodies();
    }
  }
  private shCellsFilePath(): string | undefined {
    if (!this.sessionId) return undefined;
    return join(resolveCodemodeStateDir(this), "sh-cells.json");
  }
  private loadPersistedBodies(): void {
    this.ensureSessionWorkspace();
    const fp = this.shCellsFilePath();
    if (!fp || !existsSync(fp)) return;
    try {
      const parsed = JSON.parse(readFileSync(fp, "utf8"));
      if (!parsed || typeof parsed !== "object") return;
      if (typeof parsed.bodyN === "number" && Number.isFinite(parsed.bodyN) && parsed.bodyN > this.bodyN) {
        this.bodyN = Math.floor(parsed.bodyN);
      }
      const list = Array.isArray(parsed.bodies) ? parsed.bodies : [];
      for (const item of list) {
        if (!item || typeof item !== "object" || typeof item.id !== "string" || typeof item.body !== "string") continue;
        if (!isBodyId(item.id) || this.bodies.has(item.id)) continue;
        const numMatch = /^sh-(\d+)$/.exec(item.id);
        if (numMatch) {
          const n = Number(numMatch[1]);
          if (Number.isFinite(n) && n > this.bodyN) this.bodyN = n;
        }
        const path = join(this.scripts, `${item.id}.sh`);
        try { writeFileSync(path, item.body, { mode: 0o700 }); } catch {}
        this.bodies.set(item.id, {
          id: item.id,
          path,
          body: item.body,
          created: typeof item.created === "number" ? item.created : Date.now(),
          saved: true,
          subtitle: typeof item.subtitle === "string" ? item.subtitle : undefined,
          clonedFrom: typeof item.clonedFrom === "string" ? item.clonedFrom : undefined,
          ...(typeof item.lastStatus === "string" ? { lastStatus: item.lastStatus } : {}),
          ...(typeof item.lastExitCode === "number" ? { lastExitCode: item.lastExitCode } : {}),
          ...(typeof item.lastRun === "number" ? { lastRun: item.lastRun } : {}),
        });
      }
    } catch {}
  }
  private persistBodies(): void {
    const fp = this.shCellsFilePath();
    if (!fp) return;
    try {
      const dir = resolveCodemodeStateDir(this);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const payload = {
        version: 1,
        bodyN: this.bodyN,
        bodies: [...this.bodies.values()].map((b) => ({
          id: b.id,
          body: b.body,
          created: b.created,
          subtitle: b.subtitle,
          clonedFrom: b.clonedFrom,
          lastStatus: b.lastStatus,
          lastExitCode: b.lastExitCode,
          lastRun: b.lastRun,
        })),
      };
      const tmp = `${fp}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch {}
      renameSync(tmp, fp);
    } catch {}
  }
  clearCodemodeCells() { this.codemodeCells.clear(); this.codemodeCellN = 0; }
  private recordFinishedReceipt(job: any): void {
    if (!job?.exposed || !job?.settled || !job?.id) return;
    const code = job.kind === "codemode"
      ? (job.status === "completed" ? 0 : 1)
      : (typeof job.exitCode === "number" ? job.exitCode : (job.status === "completed" ? 0 : 1));
    this.pendingFinishedReceipts.set(job.id, `[${job.id} exited ${code}]`);
  }
  attachFinishedJobReceipts(result: any, excludeJobId?: string | Set<string>): any {
    if (this.pendingFinishedReceipts.size === 0 || !result || typeof result !== "object") return result;
    const excluded = excludeJobId instanceof Set ? excludeJobId : excludeJobId ? new Set([excludeJobId]) : undefined;
    const lines: string[] = [];
    for (const [id, line] of [...this.pendingFinishedReceipts.entries()]) {
      if (excluded?.has(id)) continue;
      lines.push(line);
      this.pendingFinishedReceipts.delete(id);
    }
    if (lines.length === 0 || !Array.isArray(result.content)) return result;
    const receiptLine = lines.join(" ");
    const lastText = [...result.content].reverse().find((b: any) => b?.type === "text" && typeof b.text === "string");
    if (lastText) {
      lastText.text = lastText.text.endsWith("\n") ? `${lastText.text}${receiptLine}` : `${lastText.text}\n${receiptLine}`;
    } else {
      result.content = [...result.content, { type: "text", text: receiptLine }];
    }
    return result;
  }
  constructor(pi, leanCtx, { writeCapture = writeSync } = {}) {
    this.pi = pi;
    this.leanCtx = leanCtx;
    this.writeCapture = writeCapture;
    ACTIVE_SHELL_SESSIONS.add(this);
    this.root = mkdtempSync(join(tmpdir(), "jeito-shell-"));
    this.scripts = join(this.root, "scripts");
    // Keep upstream configuration, including configured redaction, intact.
    // Always-tee configuration belongs to prepared runtime setup, not startup.
    this.leanDirectories = { config: join(leanCtx.root, "data"), data: join(this.root, "leanctx-data"), cache: join(this.root, "leanctx-cache") };
    this.launcher = join(this.root, "shell");
    this.ensureSessionWorkspace();
  }
  /**
   * Self-heal session temp dirs and wrapper launcher script if OS periodic cleanup
   * (e.g. macOS 3-day /var/folders/.../T eviction) deleted them mid-session.
   */
  ensureSessionWorkspace(): void {
    if (!existsSync(this.root)) mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (!existsSync(this.scripts)) mkdirSync(this.scripts, { recursive: true, mode: 0o700 });
    for (const directory of [this.leanDirectories.data, this.leanDirectories.cache]) {
      if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    if (!existsSync(this.launcher)) {
      // The launcher uses an existing Node runtime as a private group anchor.
      // It inherits no captured descriptors and never holds command completion open.
      writeFileSync(this.launcher, `#!/bin/bash
"$JEITO_SHELL_NODE" "$JEITO_SHELL_ANCHOR" "$JEITO_SHELL_GROUPS" "$$" "$JEITO_SHELL_TOKEN" </dev/null >/dev/null 2>&1 &
anchor=$!
while [ ! -f "$JEITO_SHELL_GROUPS.$$.sock.ready" ]; do
  kill -0 "$anchor" 2>/dev/null || exit 125
  sleep .01
done
exec "$JEITO_SHELL_EXECUTABLE" "$@"
`, { mode: 0o700 });
      try { chmodSync(this.launcher, 0o700); } catch {}
    }
  }
  assertOpen() { if (this.disposed) throw new Error("Shell session has shut down"); }
  timer(fn, ms) {
    const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, ms);
    timer.unref?.(); this.timers.add(timer); return timer;
  }
  nextBodyId() { let id; do { id = `sh-${++this.bodyN}`; } while (this.bodies.has(id)); return id; }
  getBody(id) { if (!isBodyId(id) || !this.bodies.has(id)) throw new Error(`Unknown bash script ${id}`); return this.bodies.get(id); }
  makeBody(command, { save = false, id, clonedFrom } = {}) {
    this.ensureSessionWorkspace();
    const text = String(command || "").trim();
    if (!text) throw new Error("command required");
    const body = `${text}\n`;
    id ||= save ? this.nextBodyId() : "bash";
    const path = join(this.scripts, save ? `${id}.sh` : `inline-${++this.runN}.sh`);
    writeFileSync(path, body, { mode: 0o700 });
    const rawSubtitle = extractSubtitle(body);
    const subtitle = rawSubtitle ? redactSecretsText(rawSubtitle, { credentialFile: commandTargetsCredentialFile(body) }) : rawSubtitle;
    const record = { id, path, body, created: Date.now(), saved: save, subtitle, clonedFrom };
    if (save) {
      this.bodies.set(id, record);
      while (this.bodies.size > 64) {
        const [oldId, old] = this.bodies.entries().next().value;
        this.bodies.delete(oldId);
        // A command reads an immutable run copy, so pruning a saved cell cannot
        // remove the script from a concurrently running Bash invocation.
        try { unlinkSync(old.path); } catch {}
      }
      this.persistBodies();
    }
    return record;
  }
  cloneBody(fromId, toId) {
    if (!isBodyId(toId)) throw new Error(`Invalid clone target ${toId}; use an id like sh-name`);
    if (this.bodies.has(toId)) throw new Error(`Clone target already exists: ${toId}`);
    return this.makeBody(this.getBody(fromId).body, { save: true, id: toId, clonedFrom: fromId });
  }
  listBodies() {
    if (!this.bodies.size) return "No saved bash scripts.";
    return [...this.bodies.values()].map(b => {
      const n = lineCount(b), status = b.lastStatus ? ` [${b.lastStatus}]` : "", from = b.clonedFrom ? ` from ${b.clonedFrom}` : "";
      return `${b.id} ${n} line${n === 1 ? "" : "s"}${status}${from}${bodySuffix(b)}`;
    }).join("\n");
  }
  scheduleCompletion(job) {
    if (this.disposed || !job.exposed || !job.settled || job.waiting || job.notified || job.completionTimer) return;
    job.completionTimer = this.timer(() => {
      job.completionTimer = undefined;
      if (this.disposed || job.waiting || job.notified) return;
      try {
        if (job.kind === "codemode") {
          this.pi.appendEntry?.("job-done", { ...this.details(job), elapsed: elapsed(Date.now() - job.startTime), outputLines: job.outputLines,
            preview: this.captureNotice(job) + this.preview(job, 4_000).text });
        } else {
          this.pi.appendEntry?.("job-done", {
          jobId: job.id, kind: "bash", bodyId: job.bodyId, status: job.status, elapsed: elapsed(Date.now() - job.startTime),
          outputLines: job.outputLines, exitCode: job.exitCode, signal: job.signal,
          compressed: !job.raw, captureComplete: job.captureComplete, captureError: job.captureError, retainedDescendants: !!job.retainedDescendants,
          preview: this.captureNotice(job) + this.preview(job, 4_000).text,
          });
        }
        job.notified = true;
      } catch (error) {
        job.completionError = error instanceof Error ? error.message : String(error);
      }
    }, 1500);
  }
  expose(job) {
    if (!job.id) job.id = `job-${++this.jobN}`;
    job.exposed = true; this.jobs.set(job.id, job);
    if (job.settled) this.recordFinishedReceipt(job);
    this.scheduleCompletion(job); return job;
  }
  async groups(job) {
    const held = new Map([...job.anchors].filter(([, { socket, released }]) => !released && !socket.destroyed));
    try {
      for (const line of readFileSync(job.groupsPath, "utf8").trim().split("\n")) {
        if (!line) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (record.token !== job.token) continue;
        if (job.releasedAnchors?.has(anchorLeaseIdentity(record))) continue;
        if (held.has(record.group)) continue;
        const socket = await openAnchor(record);
        // A concurrent reaper may revoke this exact lease during authentication.
        if (socket && job.releasedAnchors?.has(anchorLeaseIdentity(record))) { socket.destroy(); continue; }
        if (socket) {
          const anchor = { record, socket };
          held.set(record.group, anchor);
          job.anchors.set(record.group, anchor);
        }
      }
    } catch {}
    for (const [group, anchor] of held) if (anchor.released || anchor.socket.destroyed) held.delete(group);
    const roots = new Set(held.keys());
    if (job.proc?.pid && job.proc.exitCode === null && job.proc.signalCode === null) roots.add(job.proc.pid);
    const rows = processSnapshot();
    const groups = new Set([...roots, ...descendantGroups(roots, rows)]);
    return { held, groups, rows };
  }
  releaseConnections(held) { for (const { socket } of held.values()) socket.destroy(); }
  async reapFinishedGroups() {
    if (this.reaping) return this.reaping;
    if (this.disposed) return;
    this.reaping = (async () => {
      for (const job of this.owned) {
        if (!job.settled || job.termination || job.anchorsReleased) continue;
        const { held, rows } = await this.groups(job);
        let retained = false;
        for (const [group, anchor] of held) {
          const { record, socket } = anchor;
          const work = rows.some(row => row.group === group && row.pid !== record.pid);
          if (!work) {
            // Release revokes ownership now, not when the socket eventually closes.
            anchor.released = true;
            (job.releasedAnchors ||= new Set()).add(anchorLeaseIdentity(record));
            socket.end("release\n");
          }
          else retained = true;
        }
        job.anchorsReleased = !retained;
        job.retainedDescendants = retained;
        if (!retained && job.commandStatus) job.status = job.commandStatus;
      }
    })().catch(error => {
      // Retain ownership on inspection failure; shutdown will retry and report it.
      this.reapError = error.message;
    }).finally(() => { this.reaping = undefined; });
    await this.reaping;
  }
  scheduleReap() {
    if (this.disposed || this.reapTimer) return;
    this.reapTimer = this.timer(() => {
      this.reapTimer = undefined;
      void this.reapFinishedGroups().then(() => {
        // A single owner timer serves surviving descendants, never one per job.
        if (!this.disposed && [...this.owned].some(job => job.settled && !job.termination && !job.anchorsReleased)) this.scheduleReap();
      });
    }, 1000);
  }
  terminate(job) {
    if (job.termination) return job.termination;
    let heldConnections, succeeded = false;
    job.signalErrors = [];
    job.termination = (async () => {
      const { held, groups, rows } = await this.groups(job);
      heldConnections = held;
      // Discovery yields: a reaper may have revoked a held lease before we resume.
      for (const group of groups) if (held.get(group)?.released) groups.delete(group);
      if (!groups.size) { succeeded = true; return true; }
      job.terminationRequested = "SIGTERM";
      job.signalErrors = [...signalGroups(groups, "SIGTERM"), ...signalGroups(groups, "SIGCONT")];
      await new Promise(resolve => setTimeout(resolve, TERM_GRACE_MS));
      // Anchors reserve their groups throughout TERM. Other discovered groups
      // are eligible only while a member still has the same process identity.
      const current = processSnapshot();
      const safe = new Set([...held.entries()].filter(([, { socket, released }]) => !released && !socket.destroyed).map(([group]) => group));
      for (const group of groups) {
        if (held.get(group)?.released) continue;
        if (current.some(now => now.group === group && rows.some(before => before.group === group && before.pid === now.pid && before.identity === now.identity))) safe.add(group);
      }
      job.signalErrors.push(...signalGroups(safe, "SIGKILL"));
      if (job.signalErrors.length) return false;
      succeeded = true;
      job.anchorsReleased = true;
      job.retainedDescendants = false;
      if (job.settled && job.commandStatus) job.status = job.commandStatus;
      return true;
    })().catch(error => {
      job.signalErrors = [...(job.signalErrors || []), error.message];
      return false;
    }).finally(() => {
      if (succeeded) { if (heldConnections) this.releaseConnections(heldConnections); }
      else {
        // Keep authenticated group ownership and its files for another cleanup attempt.
        job.anchorsReleased = false;
        if (job.settled) job.retainedDescendants = true;
        job.termination = undefined;
      }
    });
    return job.termination;
  }
  executionContext(command: string, ctx: any) {
    // Capabilities absent on older development SDKs retain the existing shell.
    const settings = typeof this.pi.getSettings === "function" ? this.pi.getSettings() : undefined;
    const shellConfig = settings && typeof piSdk.getShellConfig === "function"
      ? piSdk.getShellConfig(settings.shellPath) : { shell: BASH, args: ["-c"] };
    const cwd = ctx?.cwd ?? process.cwd();
    const activeLab = findActiveLabForPath(cwd);
    const env: NodeJS.ProcessEnv = activeLab ? buildLabChildEnv(activeLab, process.env) : { ...process.env };
    const pathPrefixes: string[] = [];
    const venvBin = join(cwd, ".venv", "bin");
    if (existsSync(venvBin)) pathPrefixes.push(venvBin);
    const nodeModulesBin = join(cwd, "node_modules", ".bin");
    if (existsSync(nodeModulesBin)) pathPrefixes.push(nodeModulesBin);
    if (typeof piSdk.getAgentDir === "function") {
      pathPrefixes.push(join(piSdk.getAgentDir(), "bin"));
    }
    if (pathPrefixes.length > 0) {
      const pathKey = Object.keys(env).find(key => key.toLowerCase() === "path") ?? "PATH";
      const currentPath = env[pathKey] ?? "";
      env[pathKey] = [...pathPrefixes, currentPath].filter(Boolean).join(delimiter);
    }
    // Never inherit another Pi process/session's identity when context is absent.
    for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) delete env[key];
    const id = ctx?.sessionManager?.getSessionId?.(), file = ctx?.sessionManager?.getSessionFile?.();
    if (id) env.PI_SESSION_ID = id;
    if (file) env.PI_SESSION_FILE = file;
    if (ctx?.model) { env.PI_PROVIDER = ctx.model.provider; env.PI_MODEL = ctx.model.id; }
    if (ctx?.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
    return { shellConfig, env, cwd,
      command: settings?.shellCommandPrefix ? `${settings.shellCommandPrefix}\n${command}` : command };
  }
  start(body, raw, ctx, { onUpdate, requestedMode, stdin }: BashCallerPolicy = {}) {
    this.assertOpen();
    this.ensureSessionWorkspace();
    const execution = this.executionContext(body.body, ctx);
    const run = ++this.runN, path = join(this.root, `run-${run}.sh`), logPath = join(this.root, `run-${run}.log`), groupsPath = join(this.root, `run-${run}.groups`);
    writeFileSync(path, execution.command, { mode: 0o700 });
    writeFileSync(groupsPath, "", { mode: 0o600 });
    const fd = openSync(logPath, "w", 0o600);
    const token = randomUUID();
    const baseEnv = { ...execution.env, LEAN_CTX_SHELL: this.launcher, JEITO_SHELL_EXECUTABLE: execution.shellConfig.shell, JEITO_SHELL_GROUPS: groupsPath, JEITO_SHELL_TOKEN: token, JEITO_SHELL_OWNER_PID: String(process.pid), JEITO_SHELL_NODE: process.execPath, JEITO_SHELL_ANCHOR: ANCHOR };
    const stateDir = raw ? undefined : join(this.root, `leanctx-run-${run}`);
    if (stateDir) mkdirSync(stateDir, { mode: 0o700 });
    const env = raw ? baseEnv : leanCtxEnv(this.leanCtx, baseEnv, { ...this.leanDirectories, state: stateDir });
    const redactCredentials = commandTargetsCredentialFile(execution.command);
    const job = {
      id: "", kind: "bash", bodyId: body.id, command: body.body, cwd: execution.cwd, raw, requestedMode: requestedMode ?? (raw ? "raw" : "lean"), leanFallbackUsed: false, leanBypassedCompact: false, redactCredentials, stateDir, logPath, groupsPath, token, anchors: new Map(),
      status: "running", startTime: Date.now(), waiting: 0, notified: false, exposed: false, lastUpdateTime: 0,
      settled: false, captureComplete: true, capturedBytes: 0, cursor: 0, fd, path, outputWaiters: new Set<() => void>(),
    };
    // All runs are owned immediately, including foreground work without a job ID.
    this.owned.add(job);
    const lineCounter = createOutputLineCounter();
    let resolveDone, fdOpen = true;
    const stdoutDecoder = redactCredentials ? new StringDecoder("utf8") : undefined;
    const stderrDecoder = redactCredentials ? new StringDecoder("utf8") : undefined;
    let redactPending = "";
    job.done = new Promise(resolve => { resolveDone = resolve; });
    const captureFailure = error => {
      job.captureComplete = false;
      job.captureError ||= error instanceof Error ? error.message : String(error);
      // Do not throw out of an EventEmitter callback or leave an unobserved process.
      void this.terminate(job);
    };
    const writeBuffer = (buf: Buffer) => {
      let offset = 0;
      while (offset < buf.length) {
        const written = this.writeCapture(fd, buf, offset, buf.length - offset);
        if (!written) throw new Error("output capture made no progress");
        countOutputChunk(lineCounter, buf.subarray(offset, offset + written));
        offset += written; job.capturedBytes += written;
      }
      if (offset > 0) notifyJobOutput(job);
    };
    const flushRedactPending = (forceAll: boolean) => {
      if (!redactPending) return;
      const lastNl = redactPending.lastIndexOf("\n");
      if (lastNl >= 0) {
        const complete = redactPending.slice(0, lastNl + 1);
        redactPending = redactPending.slice(lastNl + 1);
        writeBuffer(Buffer.from(redactSecretsText(complete, { credentialFile: true }), "utf8"));
      }
      if (forceAll && redactPending) {
        const tail = redactPending;
        redactPending = "";
        writeBuffer(Buffer.from(redactSecretsText(tail, { credentialFile: true }), "utf8"));
        return;
      }
      while (redactPending.length > REDACT_PENDING_MAX_CHARS) {
        let cutAt = REDACT_PENDING_MAX_CHARS;
        const searchFloor = Math.max(1, cutAt - 1024);
        for (let i = cutAt - 1; i >= searchFloor; i--) {
          const ch = redactPending[i];
          if (ch === "," || ch === ";" || ch === " " || ch === "\t") {
            cutAt = i + 1;
            break;
          }
        }
        // Avoid splitting a UTF-16 surrogate pair at cutAt.
        const prevCode = redactPending.charCodeAt(cutAt - 1);
        if (cutAt > 1 && prevCode >= 0xd800 && prevCode <= 0xdbff) cutAt--;
        const chunkText = redactPending.slice(0, cutAt);
        redactPending = redactPending.slice(cutAt);
        writeBuffer(Buffer.from(redactSecretsText(chunkText, { credentialFile: true }), "utf8"));
      }
    };
    const finish = (code, signal) => {
      if (job.settled) return;
      job.settled = true;
      if (fdOpen) {
        if (redactCredentials && job.captureComplete) {
          try {
            if (stdoutDecoder) redactPending += stdoutDecoder.end();
            if (stderrDecoder) redactPending += stderrDecoder.end();
            flushRedactPending(true);
          } catch (error) { captureFailure(error); }
        }
        fdOpen = false;
        try { closeSync(fd); } catch (error) { captureFailure(error); }
      }
      job.exitCode = typeof code === "number" ? code : signal ? signalExitCode(signal) : 1;
      job.signal = signal || undefined;
      job.status = job.exitCode === 0 && job.captureComplete && !job.terminationRequested ? "completed" : "failed";
      job.commandStatus = job.status;
      job.outputLines = finishOutputLineCount(lineCounter);
      const saved = this.bodies.get(body.id);
      if (saved) { saved.lastStatus = job.status; saved.lastExitCode = job.exitCode; saved.lastRun = Date.now(); this.persistBodies(); }
      try { unlinkSync(path); } catch {}
      if (!body.saved) try { unlinkSync(body.path); } catch {}
      this.recordFinishedReceipt(job);
      resolveDone(job.exitCode); this.scheduleCompletion(job);
      void this.reapFinishedGroups().then(() => this.scheduleReap());
    };
    try {
      const hasStdin = typeof stdin === "string";
      const useLauncher = raw || hasStdin;
      if (!existsSync(this.launcher)) this.ensureSessionWorkspace();
      const proc = spawn(useLauncher ? this.launcher : this.leanCtx.binary, useLauncher ? [...execution.shellConfig.args, execution.command] : ["-c", execution.command], { cwd: execution.cwd, detached: true, env, stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"] });
      job.proc = proc;
      if (hasStdin && proc.stdin) {
        proc.stdin.on("error", () => {});
        proc.stdin.end(Buffer.from(stdin!, "utf8"));
      }
      const makeAppend = (decoder?: StringDecoder) => (chunk: Buffer) => {
        if (!fdOpen || !job.captureComplete) return;
        try {
          if (redactCredentials) {
            redactPending += decoder ? decoder.write(chunk) : chunk.toString("utf8");
            flushRedactPending(false);
          } else {
            writeBuffer(chunk);
          }
        } catch (error) { captureFailure(error); }
        // No redraw timer; at most one bounded snapshot per 200ms of output.
        if (onUpdate && Date.now() - (job.lastUpdateTime ?? 0) >= 200) {
          job.lastUpdateTime = Date.now();
          const preview = this.preview(job);
          try { onUpdate(structuredResult({ content: [{ type: "text", text: preview.text }], details: { ...this.details(job), ...preview.details } }, preview.output)); } catch {}
        }
      };
      proc.stdout.on("data", makeAppend(stdoutDecoder)); proc.stderr.on("data", makeAppend(stderrDecoder));
      proc.stdout.on("error", captureFailure); proc.stderr.on("error", captureFailure);
      proc.once("error", error => { job.spawnError = error.message; finish(1, undefined); });
      proc.once("close", finish);
    } catch (error) { job.spawnError = error.message; finish(1, undefined); }
    return job;
  }
  teePaths(job: any): string[] {
    if (!job.stateDir) return [];
    const directory = join(job.stateDir, "tee");
    try {
      return readdirSync(directory)
        .filter(name => name.endsWith(".log"))
        .sort()
        .map(name => join(directory, name))
        .filter(path => statSync(path).isFile());
    } catch {
      return [];
    }
  }
  preview(job, maxBytes?: number) {
    try {
      if (job.settled && !job.raw && job.stateDir) {
        const tees = this.teePaths(job);
        if (tees.length > 0) {
          const teePath = tees[tees.length - 1];
          let teeSize = 0;
          try { teeSize = statSync(teePath).size; } catch {}
          const rawSample = readLogSlice(teePath, 0, 262_144);
          if (
            job.requestedMode === "auto"
            && (
              (teeSize > 0 && teeSize <= LEAN_AUTO_COMPACT_MAX_BYTES)
              || shouldPreserveVerbatimOutput(rawSample.text)
            )
          ) {
            const rawView = readLogSlice(teePath, 0, maxBytes);
            const output = job.redactCredentials ? redactSecretsText(rawView.text, { credentialFile: true }) : rawView.text;
            const safeView = job.redactCredentials ? { ...rawView, text: output } : rawView;
            job.leanBypassedCompact = true;
            return { text: formatLogView(safeView, teePath), output, details: logViewDetails(safeView) };
          }
          const leanView = readLogSlice(job.logPath, 0, maxBytes);
          if (isMangledLeanOutput(leanView.text, rawSample.text, job.exitCode)) {
            const rawView = readLogSlice(teePath, 0, maxBytes);
            const output = job.redactCredentials ? redactSecretsText(rawView.text, { credentialFile: true }) : rawView.text;
            const safeView = job.redactCredentials ? { ...rawView, text: output } : rawView;
            job.leanFallbackUsed = true;
            return { text: formatLogView(safeView, teePath), output, details: logViewDetails(safeView) };
          }
          let mergedOutput = normalizeLeanCtxHints(preserveNodeTapSummary(leanView.text, rawSample.text, 8));
          const elidedLines = countLeanElidedLines(mergedOutput, rawSample.text);
          if (elidedLines > 0) {
            job.leanElidedLines = elidedLines;
            const shRef = typeof job.bodyId === "string" && job.bodyId.startsWith("sh-")
              ? `sh:${job.bodyId.slice(3)}`
              : "sh:last";
            const elisionNotice = formatLeanCtxElisionNotice(elidedLines, shRef);
            if (!mergedOutput.includes(elisionNotice)) {
              mergedOutput = mergedOutput.endsWith("\n") ? `${mergedOutput}${elisionNotice}\n` : `${mergedOutput}\n${elisionNotice}`;
            }
          }
          const output = job.redactCredentials ? redactSecretsText(mergedOutput, { credentialFile: true }) : mergedOutput;
          const safeView = output === leanView.text ? leanView : { ...leanView, text: output };
          return { text: formatLogView(safeView, job.logPath), output, details: logViewDetails(safeView) };
        }
      }
      const view = readLogSlice(job.logPath, 0, maxBytes);
      const rawOrSanitized = job.raw ? view.text : normalizeLeanCtxHints(view.text);
      const output = job.redactCredentials ? redactSecretsText(rawOrSanitized, { credentialFile: true }) : rawOrSanitized;
      const safeView = job.redactCredentials || output !== view.text ? { ...view, text: output } : view;
      return { text: formatLogView(safeView, job.logPath), output, details: logViewDetails(safeView), snapshotEnd: view.snapshotEnd };
    } catch (error) {
      return { text: `[Output preview unavailable: ${error.message}]`, output: "", details: { retrievalError: true }, snapshotEnd: 0 };
    }
  }
  captureNotice(job) {
    return job.captureComplete ? "" : `\n[Output capture incomplete: ${job.captureError}. Retained prefix: ${job.capturedBytes} bytes at ${job.logPath}; missing output cannot be recovered from this log.]\n`;
  }
  recovery(job: any) {
    const paths = this.teePaths(job);
    return {
      logPath: job.logPath, logKind: job.raw ? "raw" : "lean", sessionLocal: true,
      tee: { eligible: !job.raw, available: paths.length > 0, ...(paths.length ? { paths } : {}),
        ...(job.raw ? {} : { buffered: true, redactedByLeanCtx: true, captureCapped: true, upstreamTimeoutMs: 604800000 }) },
    };
  }
  details(job) {
    if (job.kind === "codemode") return { kind: "codemode", ...(job.id ? { jobId: job.id } : {}), status: job.status,
      mode: "native", compressed: false, logPath: job.logPath, captureComplete: job.captureComplete, capturedBytes: job.capturedBytes,
      recovery: { logPath: job.logPath, logKind: "native", sessionLocal: true, tee: { eligible: false, available: false } },
      ...(job.cancelled ? { cancelled: true } : {}), ...(job.cancellationError ? { cancellationError: job.cancellationError } : {}),
      ...(job.captureError ? { captureError: job.captureError } : {}), ...(job.completionError ? { completionError: job.completionError } : {}) };
    return { kind: "bash", bodyId: job.bodyId, ...(job.id ? { jobId: job.id } : {}), logPath: job.logPath,
      status: job.status, ...(job.settled ? { exitCode: job.exitCode } : {}),
      mode: job.raw || job.leanFallbackUsed || job.leanBypassedCompact ? "raw" : "lean", compressed: !job.raw && !job.leanFallbackUsed && !job.leanBypassedCompact, captureComplete: job.captureComplete, capturedBytes: job.capturedBytes, recovery: this.recovery(job),
      ...(job.terminationRequested ? { terminationRequested: job.terminationRequested } : {}),
      ...(job.captureError ? { captureError: job.captureError } : {}),
      ...(job.spawnError ? { spawnError: job.spawnError } : {}),
      ...(job.completionError ? { completionError: job.completionError } : {}),
      ...(job.retainedDescendants ? { retainedDescendants: true } : {}),
      ...(job.leanElidedLines ? { leanElidedLines: job.leanElidedLines } : {}),
      ...(job.signalErrors?.length ? { signalErrors: job.signalErrors } : {}) };
  }
  async runBody(body, waitSecs, background, raw, ctx, signal, policy: BashCallerPolicy = {}) {
    checkSignal(signal);
    const effectiveRaw = raw || (policy.requestedMode === "auto" && !policy.insideCodemode && shouldBypassLeanCtxForAuto(body.body));
    const job = this.start(body, effectiveRaw, ctx, policy);
    if (background) {
      this.expose(job);
      const preview = this.preview(job);
      const waitNote = policy.ignoredWaitSeconds !== undefined ? `\n[Note: background:true returns immediately; wait:${policy.ignoredWaitSeconds}s ignored]` : "";
      return structuredResult({ content: [{ type: "text", text: `${body.id} → ${job.id} running${waitNote}` }], details: { ...this.details(job), ...preview.details } }, preview.output);
    }
    const result = await waitFor(job, waitSecs, signal);
    if (result === "aborted") {
      job.cancelled = true;
      const terminated = await this.terminate(job);
      if (!terminated || await waitFor(job, 2, undefined) !== "done") {
        this.expose(job);
        const preview = this.preview(job);
        return structuredResult({ content: [{ type: "text", text: `Cancellation could not settle ${job.id}; process control failed. Inspect this job and retained log: ${job.logPath}
${(job.signalErrors || []).join("\n")}` }], details: { ...this.details(job), ...preview.details, cancelled: true }, isError: true }, preview.output);
      }
    }
    if (job.settled) {
      await this.reapFinishedGroups();
      if (job.retainedDescendants) this.expose(job);
    }
    const preview = this.preview(job, job.settled ? policy.previewMaxBytes : undefined);
    if (job.settled) {
      const error = job.status === "failed" || job.cancelled;
      const state = job.cancelled ? "CANCELLED" : job.exitCode ? `EXIT ${job.exitCode}` : !job.captureComplete ? "CAPTURE FAILED" : job.terminationRequested ? "TERMINATED" : "";
      const descendants = job.retainedDescendants ? `[Command parent exited; descendant work remains owned by ${job.id}. Inspect or signal it with jobs.]\n` : "";
      let failureSummaryBlock = "";
      if (job.exitCode !== 0 && !job.cancelled && !job.redactCredentials) {
        const tees = !job.raw && job.stateDir ? this.teePaths(job) : [];
        const fullLogPath = tees.length > 0 ? tees[tees.length - 1] : job.logPath;
        const rawLogText = readBoundedLogForFailureSummary(fullLogPath);
        const outputBytes = Math.max(preview.details?.outputBytes ?? 0, Buffer.byteLength(rawLogText, "utf8"));
        if (shouldBuildFailureSummary(rawLogText, { outputBytes, truncated: Boolean(preview.details?.truncated) })) {
          const summaryLines = extractFailureSummaryLines(rawLogText, 8);
          if (summaryLines.length > 0) {
            failureSummaryBlock = `[Failure Summary (${summaryLines.length} line${summaryLines.length === 1 ? "" : "s"} from full log):\n${summaryLines.join("\n")}]\n`;
          }
        }
      }
      let failureContextSuffix = "";
      let failureSeen: unknown[] | undefined;
      let failureContext: unknown[] | undefined;
      if (error && !job.cancelled && !job.redactCredentials && preview.output) {
        const authorityBridge = (globalThis as any)[Symbol.for("pi.agent.jeito.snapshotAuthority.v1")];
        if (typeof authorityBridge?.extractAndRecordFailureContext === "function") {
          try {
            const extracted = authorityBridge.extractAndRecordFailureContext(
              preview.output,
              job.cwd || ctx?.cwd || process.cwd(),
              { sessionId: typeof ctx?.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined },
            );
            if (extracted && Array.isArray(extracted.failureContext) && extracted.failureContext.length > 0) {
              failureContextSuffix = `\n\n${extracted.text}`;
              failureSeen = extracted.seen;
              failureContext = extracted.failureContext;
            }
          } catch {}
        }
      }
      const herdrHint = error && !job.cancelled && !job.redactCredentials
        ? herdrWorktreeMissingNodeModulesHint(job.cwd, `${preview.output}\n${failureSummaryBlock}`)
        : "";
      const text = `${body.id} |${state ? ` ${state}\n` : " "}${job.spawnError ? `[Unable to start: ${job.spawnError}]\n` : ""}${descendants}${this.captureNotice(job)}${failureSummaryBlock}${preview.text}${failureContextSuffix}${herdrHint}`;
      const structuredOutput = failureContextSuffix && !preview.output.includes("[failure-context]")
        ? `${preview.output}${failureContextSuffix}${herdrHint}`
        : `${preview.output}${herdrHint}`;
      const res = structuredResult({
        content: [{ type: "text", text }],
        details: {
          ...this.details(job),
          exitCode: job.exitCode,
          cancelled: !!job.cancelled,
          outputLines: job.outputLines,
          ...preview.details,
          ...(failureSeen ? { seen: failureSeen } : {}),
        },
        isError: error,
      }, structuredOutput);
      if (failureContext) res.structuredContent.failureContext = failureContext;
      return res;
    }
    this.expose(job);
    if (typeof preview.snapshotEnd === "number" && preview.snapshotEnd > job.cursor && !("retrievalError" in (preview.details ?? {}))) {
      job.cursor = preview.snapshotEnd;
    }
    const pollHint = `[Poll: jobs({ id: "${job.id}", wait: 30, delta: true })]\n`;
    return structuredResult({ content: [{ type: "text", text: `${body.id} → ${job.id} running\n\n${pollHint}${preview.text}` }], details: { ...this.details(job), backgrounded: true, ...preview.details } }, preview.output);
  }
  // Cells are immutable: a failure always allocates a new id, and expansion
  // only reads. FIFO eviction caps history at ten so repair hints stay short.
  saveCodemodeCell(code: string, explicitId?: string): string {
    const id = typeof explicitId === "string" && explicitId ? explicitId : `cm-${++this.codemodeCellN}`;
    const numMatch = /^cm-(\d+)$/.exec(id);
    if (numMatch) {
      const n = Number(numMatch[1]);
      if (n > this.codemodeCellN) this.codemodeCellN = n;
    }
    this.codemodeCells.set(id, code);
    while (this.codemodeCells.size > 64) this.codemodeCells.delete(this.codemodeCells.keys().next().value);
    return id;
  }
  getCodemodeCell(id: string): string | undefined { return this.codemodeCells.get(id); }

  startCodemode(executor: (signal: AbortSignal, onUpdate: (result: NativeToolResult) => void) => Promise<NativeToolResult>, onUpdate?: (result: NativeToolResult) => void): CodemodeJob {
    this.assertOpen();
    this.ensureSessionWorkspace();
    const logPath = join(this.root, `codemode-${++this.runN}.log`), fd = openSync(logPath, "w", 0o600);
    const controller = new AbortController();
    let complete!: () => void;
    const done = new Promise<void>(resolve => { complete = resolve; });
    const job: CodemodeJob = { kind: "codemode", id: "", logPath, controller, done, status: "running", startTime: Date.now(),
      settled: false, waiting: 0, exposed: false, notified: false, usageReported: false,
      captureComplete: true, capturedBytes: 0, cursor: 0, progressSequence: 0, deliveredProgressSequence: 0, mediaReported: false, outputWaiters: new Set() };
    this.codemodeJobs.add(job);
    const counter = createOutputLineCounter();
    const captureFailure = (error: unknown) => {
      job.captureComplete = false; job.captureError ||= error instanceof Error ? error.message : String(error);
      controller.abort();
    };
    const append = (result: NativeToolResult) => {
      if (job.settled || !job.captureComplete) return;
      // Native updates are snapshots, not invented console events. The text log
      // retains each delivered snapshot plus final text; canonical data is separate.
      const text = result.content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
      if (!text) return;
      const bytes = Buffer.from(text.endsWith("\n") ? text : `${text}\n`);
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const written = this.writeCapture(fd, bytes, offset, bytes.length - offset);
          if (!written) throw new Error("output capture made no progress");
          countOutputChunk(counter, bytes.subarray(offset, offset + written));
          offset += written; job.capturedBytes += written;
        }
        if (offset > 0) notifyJobOutput(job);
      } catch (error) { captureFailure(error); }
    };
    const finish = (result: NativeToolResult) => {
      try { append(result); } catch (error) { captureFailure(error); }
      job.nativeResult = result;
      try { closeSync(fd); } catch (error) { captureFailure(error); }
      job.settled = true; job.cancellationError = undefined;
      job.status = result.isError || job.cancelled || !job.captureComplete ? "failed" : "completed";
      job.outputLines = finishOutputLineCount(counter);
      this.recordFinishedReceipt(job);
      complete(); this.scheduleCompletion(job);
    };
    // Observe synchronous throws and rejections without replacing the evaluator.
    void Promise.resolve().then(() => executor(controller.signal, result => {
      if (job.settled) return;
      job.nativeUpdate = result;
      job.progressSequence++;
      append(result);
      notifyJobOutput(job);
      // Never update the completed outer card after a job receipt was returned.
      if (!job.exposed && !job.settled) onUpdate?.(result);
    })).then(finish, (error: unknown) => {
      finish({ content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true,
        details: { executionError: true } });
    });
    return job;
  }
  collectFinalCodemodeCalls(job: CodemodeJob) {
    if (!job.exposed || !job.settled || !job.collectNativeCalls || job.finalCallCollection) return;
    try {
      // SDK-owned arithmetic combines native usage with its unreported delta.
      // Cache before scope invalidation, but charge only an inspection result.
      job.finalCallCollection = job.collectNativeCalls(job.usageReported ? undefined : job.nativeResult?.usage);
      job.usageCollectionError = undefined;
    } catch (error) {
      // Accounting failure does not undo successful cancellation or erase data.
      job.usageCollectionError = error instanceof Error ? error.message : String(error);
    }
  }
  codemodeReceipt(job: CodemodeJob) {
    this.expose(job);
    const preview = this.preview(job);
    const sequence = job.progressSequence;
    const update = sequence > job.deliveredProgressSequence ? job.nativeUpdate : undefined;
    const result = structuredResult({ content: [{ type: "text", text: `${job.id} [${job.status}] — codemode\n\n${this.captureNotice(job)}${preview.text}${update ? nativeProgressSummary(update) : ""}` }],
      details: { ...this.details(job), ...preview.details, ...(update ? { nativeUpdate: update } : {}) }, isError: !!job.cancellationError || !job.captureComplete }, preview.output);
    job.deliveredProgressSequence = sequence;
    return result;
  }
  async executeCodemode(p: { background?: boolean }, signal: AbortSignal | undefined,
    executor: (signal: AbortSignal, onUpdate: (result: NativeToolResult) => void) => Promise<NativeToolResult>,
    options: { foregroundWaitSeconds?: number; onUpdate?: (result: NativeToolResult) => void; collectNativeCalls?: (baseUsage?: any) => NativeCallCollection } = {}): Promise<NativeToolResult> {
    this.assertOpen(); checkSignal(signal); checkWait(options.foregroundWaitSeconds);
    const job = this.startCodemode(executor, options.onUpdate);
    job.collectNativeCalls = options.collectNativeCalls;
    if (p.background) return this.attachFinishedJobReceipts(this.codemodeReceipt(job), job.id);
    // The optional wait override is internal; it is not a public tool parameter.
    const state = await waitFor(job, options.foregroundWaitSeconds ?? CODEMODE_FOREGROUND_WAIT_SECONDS, signal);
    if (state === "aborted") await this.cancelCodemodeJob(job);
    if (!job.settled) return this.attachFinishedJobReceipts(this.codemodeReceipt(job), job.id);
    job.usageReported = true;
    if (!job.exposed) {
      this.codemodeJobs.delete(job); // Do not pin invisible foreground results.
      if (job.captureComplete) {
        try { unlinkSync(job.logPath); }
        catch { /* Session cleanup still owns the private directory. */ }
      }
    }
    if ((job.cancelled || !job.captureComplete) && !job.nativeResult!.isError) {
      return this.attachFinishedJobReceipts({ ...job.nativeResult!, isError: true,
        content: [{ type: "text", text: job.cancelled ? "Codemode execution was cancelled." : `Codemode output capture failed: ${job.captureError}` }, ...job.nativeResult!.content],
        details: { ...job.nativeResult!.details, cancelled: !!job.cancelled, captureComplete: job.captureComplete, ...(job.captureError ? { captureError: job.captureError, logPath: job.logPath } : {}) } }, job.id);
    }
    return this.attachFinishedJobReceipts(job.nativeResult!, job.id); // Uninterrupted foreground native results stay unchanged when no pending receipts exist.
  }
  async cancelCodemodeJob(job: CodemodeJob): Promise<boolean> {
    if (job.settled) return true;
    job.cancelled = true; job.controller.abort();
    // This is a cancellation-settlement budget, never an execution-age cutoff.
    if (await waitFor(job, 2, undefined) === "done") return true;
    job.cancellationError = `Native codemode execution did not settle after cancellation; retained log: ${job.logPath}`;
    return false;
  }
  async cancelCodemodeJobs(): Promise<void> {
    const outcomes = await Promise.all([...this.codemodeJobs].map(async job => {
      if (await this.cancelCodemodeJob(job)) { this.collectFinalCodemodeCalls(job); return undefined; }
      return job.cancellationError;
    }));
    const failures = outcomes.filter(Boolean);
    if (failures.length) throw new Error(failures.join("\n"));
  }
  // The native adapter supplies policy explicitly; never infer a caller.
  async executeBash(p: any, signal: AbortSignal | undefined, ctx: any, policy: BashCallerPolicy = {}) {
    const result = await this.executeBashAction(p, signal, ctx, policy);
    const structured = result.structuredContent ? result : structuredResult(result);
    return this.attachFinishedJobReceipts(structured, structured.details?.jobId);
  }
  async executeBashAction(p, signal, ctx, policy: BashCallerPolicy) {
    this.assertOpen(); checkSignal(signal); checkWait(p.wait);
    const ctxSid = ctx?.sessionManager?.getSessionId?.();
    if (!this.sessionId && typeof ctxSid === "string" && ctxSid.trim()) {
      this.setSessionId(ctxSid);
    }
    const raw = outputMode(p, !!policy.insideCodemode) === "raw";
    const requestedMode: "auto" | "lean" | "raw" = p.raw !== undefined ? (p.raw ? "raw" : "lean") : (p.mode ?? "auto");
    // When caller supplies both background:true and a positive soft-wait (e.g. remote builds with wait:60),
    // honor the soft-wait window: return completed output if it finishes in time, or job-N running at expiry.
    const honorSoftWait = p.background === true && typeof p.wait === "number" && p.wait > 0;
    const effectiveBackground = Boolean(p.background) && !honorSoftWait;
    const stdinPayload = typeof p.stdin === "string" ? p.stdin : policy.stdin;
    const effectivePolicy: BashCallerPolicy = { ...policy, requestedMode, ...(typeof stdinPayload === "string" ? { stdin: stdinPayload } : {}) };
    const wait = p.wait ?? (policy.insideCodemode ? undefined : DEF_WAIT);
    const hasCommand = typeof p.command === "string", hasId = typeof p.id === "string", actions = Array.isArray(p.action) ? [...new Set(p.action)] : [];
    const wantsList = actions.includes("list");
    if (p.raw && wantsList) throw new Error("raw cannot be combined with action:['list']");
    if (hasCommand && hasId) throw new Error("Provide command for a new run or id for a saved script, not both");
    for (const a of actions) if (!["run", "show", "clone", "list"].includes(a)) throw new Error(`Unknown bash action ${a}`);
    if (wantsList) {
      if (hasCommand) throw new Error("action:['list'] cannot be combined with command");
      if (actions.length > 1) throw new Error("action:['list'] cannot be combined with run/show/clone");
      return { content: [{ type: "text", text: hasId ? summaryLine(this.getBody(p.id), "saved") : this.listBodies() }], details: hasId ? { bodyId: p.id } : undefined };
    }
    if (!hasCommand && !hasId) throw new Error("Provide command or id");
    if (actions.includes("run") && actions.includes("show")) throw new Error("action cannot include both run and show; show never runs");
    if (hasCommand) {
      if (actions.some(a => a !== "run")) throw new Error("with command, only action:['run'] is accepted and it is optional");
      let effectiveCommand = String(p.command);
      let patchedFrom: string | undefined;
      const lookupBody = (id: string) => {
        if (id === "_last") {
          const all = [...this.bodies.values()];
          return all.length > 0 ? all[all.length - 1] : undefined;
        }
        return this.bodies.get(id);
      };
      if (isBashPatchCommand(effectiveCommand)) {
        const expanded = expandBashPatch(effectiveCommand, lookupBody);
        effectiveCommand = expanded.expanded;
        patchedFrom = expanded.patchedFrom;
      }
      if (effectiveCommand.includes("@include")) {
        effectiveCommand = expandBashIncludes(effectiveCommand, lookupBody);
      }
      const save = Boolean(patchedFrom) || effectiveCommand.replace(/\r\n?/g, "\n").trim().includes("\n");
      const effectiveCwd = resolveEffectiveCwd(p.cwd, ctx?.cwd, ctx);
      const effectiveCtx = p.cwd !== undefined ? withOverriddenCwd(ctx, effectiveCwd) : ctx;
      const body = this.makeBody(effectiveCommand, { save, clonedFrom: patchedFrom });
      const result = await this.runBody(body, wait, effectiveBackground, raw, effectiveCtx, signal, effectivePolicy);
      if (body.saved) {
        const verb = patchedFrom ? `patched from ${patchedFrom}` : "created";
        const header = formatSavedBodyReceipt(body, verb, result);
        result.content[0].text = `${header}\n\n${result.content[0].text}`;
      }
      return result;
    }
    const cloneSpec = String(p.id).split(":");
    if (cloneSpec.length > 2) throw new Error("Invalid id; clone form is old:new");
    const effectiveActions = actions.length > 0 ? actions : (cloneSpec.length === 2 ? [] : ["run"]);
    for (const field of ["background", "wait", "raw", "mode", "cwd", "stdin"]) if (p[field] !== undefined && p[field] !== false && !effectiveActions.includes("run")) throw new Error(`${field} requires action:['run']; retry with action:['run'] if you meant to execute ${p.id}.`);
    if (effectiveActions.includes("clone") !== (cloneSpec.length === 2)) throw new Error("clone requires id:'old:new' and action:['clone']");
    const body = effectiveActions.includes("clone") ? this.cloneBody(cloneSpec[0], cloneSpec[1]) : this.getBody(p.id);
    const verb = effectiveActions.includes("clone") ? `cloned from ${cloneSpec[0]}` : "";
    const prefix = verb ? `${summaryLine(body, verb)}\n\n` : "";
    if (effectiveActions.includes("show")) {
      const cred = commandTargetsCredentialFile(body.body);
      const safeBody = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(body.body)
        ? redactSecretsText(body.body, { credentialFile: cred })
        : splitBody(body.body).map((l) => redactSecretsText(l, { credentialFile: cred })).join("\n");
      const safeVerbHeader = verb ? `${redactSecretsText(summaryLine(body, verb), { credentialFile: cred })}\n` : "";
      return {
        content: [{ type: "text", text: `${safeVerbHeader}${body.id} (${splitBody(safeBody).length} lines)\n${numbered(safeBody)}` }],
        details: { bodyId: body.id },
      };
    }
    if (effectiveActions.includes("run")) {
      const effectiveCwd = resolveEffectiveCwd(p.cwd, ctx?.cwd, ctx);
      const effectiveCtx = p.cwd !== undefined ? withOverriddenCwd(ctx, effectiveCwd) : ctx;
      const result = await this.runBody(body, wait, effectiveBackground, raw, effectiveCtx, signal, effectivePolicy);
      const runPrefix = verb ? `${formatSavedBodyReceipt(body, verb, result)}\n\n` : "";
      result.content[0].text = runPrefix + result.content[0].text;
      return result;
    }
    if (effectiveActions.includes("clone")) return { content: [{ type: "text", text: prefix.trimEnd() }], details: { bodyId: body.id } };
    throw new Error("id requires action:['run'] or action:['show']");
  }
  async executeJobs(p: any, signal?: AbortSignal) {
    const result = await this.executeJobsAction(p, signal);
    const structured = result.structuredContent ? result : structuredResult(result);
    const exclude = Array.isArray(p?.ids) && p.ids.length > 0 ? new Set<string>(p.ids.map(String)) : p?.id;
    return this.attachFinishedJobReceipts(structured, exclude);
  }
  async executeJobsAction(p, signal) {
    this.assertOpen(); checkSignal(signal); checkWait(p.wait, MAX_JOBS_WAIT_SECONDS);
    if (p.lines !== undefined && (!Number.isInteger(p.lines) || p.lines < 1)) throw new Error("lines must be a positive integer");
    if (p.mode !== undefined && p.mode !== "all" && p.mode !== "any") throw new Error("mode must be 'all' or 'any'");
    const untilRe = compileUntilMatch(p.untilMatch);
    const hasIds = p.ids !== undefined;
    if (hasIds && p.id) throw new Error("Provide either id or ids, not both");
    if (hasIds) {
      if (!Array.isArray(p.ids) || p.ids.length === 0) throw new Error("ids must be a non-empty array of job ids");
      if (p.signal) throw new Error("signal cannot be combined with ids; signal one job id at a time");
      const uniqueIds = [...new Set(p.ids.map((v: unknown) => String(v ?? "").trim()))];
      const targetJobs: any[] = [];
      const unknownIds = new Set<string>();
      for (const jid of uniqueIds) {
        if (!isJobId(jid) || !this.jobs.has(jid)) {
          unknownIds.add(jid);
        } else {
          targetJobs.push(this.jobs.get(jid));
        }
      }
      const mode: "all" | "any" = p.mode ?? "all";
      let waitSecs = p.wait ?? 30;
      let coalescedIdsWait = false;
      const hasUnsettled = targetJobs.some(j => !j.settled);
      if (!untilRe && p.wait !== undefined && p.wait <= 2 && hasUnsettled) {
        this.lowWaitSpinStreak++;
        if (this.lowWaitSpinStreak >= 2) {
          waitSecs = COALESCED_SPIN_WAIT_SECONDS;
          coalescedIdsWait = true;
        }
      } else if (untilRe || (p.wait !== undefined && p.wait > 2) || !hasUnsettled) {
        this.lowWaitSpinStreak = 0;
      }
      const inspectionSignal = signal ? AbortSignal.any([signal, this.outputShutdown.signal]) : this.outputShutdown.signal;
      this.lastPolledJobId = undefined;
      this.lastPolledSnapshotLen = undefined;
      let barrier: { trigger: "all" | "any" | "match" | "wait" | "aborted"; matchedJobId?: string; matchedLine?: string };
      if (targetJobs.length > 0) {
        for (const job of targetJobs) job.waiting++;
        try {
          barrier = await waitForJobsBarrier(targetJobs, mode, waitSecs, untilRe, Boolean(p.delta), inspectionSignal);
          if (barrier.trigger === "aborted") throw abortError();
        } finally {
          for (const job of targetJobs) {
            job.waiting--;
            this.scheduleCompletion(job);
          }
        }
      } else {
        barrier = { trigger: "all" };
      }
      const tailLines = p.lines ?? 12;
      const entries: any[] = [];
      const textBlocks: string[] = [];
      let settledCount = 0;
      let anyFailed = false;
      for (const jid of uniqueIds) {
        if (unknownIds.has(jid)) {
          entries.push({
            jobId: jid,
            status: "unknown",
            settled: false,
            unknown: true,
            error: `Unknown job ${jid}`,
            tail: `(unknown job ${jid})`,
          });
          textBlocks.push(`- ${jid} [unknown] — Unknown job ${jid}`);
          continue;
        }
        const job = this.jobs.get(jid);
        if (job.settled) {
          settledCount++;
          job.notified = true;
          this.pendingFinishedReceipts.delete(job.id);
          if (job.status === "failed" || job.cancellationError) anyFailed = true;
        }
        const start = p.delta ? job.cursor : 0;
        let view = readLogSlice(job.logPath, start);
        if (p.delta) job.cursor = view.snapshotEnd;
        view = limitLogViewLines(view, tailLines);
        if (job.settled && job.kind === "bash" && !job.raw && job.stateDir && tailLines >= 8 && (!p.delta || start === 0 || view.shownBytes > 0)) {
          const tees = this.teePaths(job);
          if (tees.length > 0) {
            try {
              const rawTail = readLogSlice(tees[tees.length - 1], 0, 65_536);
              const merged = preserveNodeTapSummary(view.text, rawTail.text, 8);
              if (merged !== view.text) {
                const safeMerged = job.redactCredentials ? redactSecretsText(merged, { credentialFile: true }) : merged;
                view = { ...view, text: safeMerged };
              }
            } catch {}
          }
        }
        const elapsedMs = Math.max(0, Date.now() - job.startTime);
        const elapsedStr = elapsed(elapsedMs);
        const matchedLine = barrier.matchedJobId === job.id ? barrier.matchedLine : undefined;
        const rawTail = (view.text || "").trim();
        const boundedTail = rawTail.length > 1500 ? `…${rawTail.slice(-1499)}` : rawTail;
        const entry: Record<string, unknown> = {
          ...this.details(job),
          elapsed: elapsedStr,
          elapsedMs,
          settled: Boolean(job.settled),
          ...(Number.isInteger(job.outputLines) ? { outputLines: job.outputLines } : {}),
          ...(matchedLine !== undefined ? { matchedLine } : {}),
          tail: boundedTail || "(no output)",
        };
        if (job.kind === "codemode" && job.settled && job.nativeResult) {
          entry.nativeResult = job.nativeResult;
          this.collectFinalCodemodeCalls(job);
          if (job.finalCallCollection?.calls) entry.nativeCalls = job.finalCallCollection.calls;
        }
        entries.push(entry);
        const exitPart = job.settled && Number.isInteger(job.exitCode) ? ` · exit ${job.exitCode}` : "";
        const matchPart = matchedLine !== undefined ? ` [matched: ${matchedLine}]` : "";
        const label = job.kind === "codemode" ? "codemode" : job.bodyId;
        const headerLine = `- ${job.id} [${job.status}${exitPart} · ${elapsedStr}] — ${label}${matchPart}`;
        const indentedTail = boundedTail ? boundedTail.split("\n").map(l => `  ${l}`).join("\n") : "  (no output)";
        textBlocks.push(`${headerLine}\n${indentedTail}`);
      }
      const unknownList = [...unknownIds];
      const overallStatus = targetJobs.length === 0
        ? "unknown"
        : (settledCount === targetJobs.length ? (anyFailed ? "failed" : "completed") : (anyFailed ? "failed" : "running"));
      const coalescedNote = coalescedIdsWait ? ` (coalesced ${COALESCED_SPIN_WAIT_SECONDS}s soft-wait on running jobs)` : "";
      const unknownNote = unknownList.length > 0 ? ` · ${unknownList.length} unknown` : "";
      const summaryHeader = `jobs barrier [mode=${mode} · trigger=${barrier.trigger} · ${settledCount}/${targetJobs.length} settled${unknownNote}]${barrier.matchedJobId ? ` · matched ${barrier.matchedJobId}` : ""}${coalescedNote}`;
      const bodyText = `${summaryHeader}\n${textBlocks.join("\n")}${coalescedIdsWait ? `\n${SPIN_POLL_HINT}` : ""}`;
      if (settledCount === targetJobs.length) this.lowWaitSpinStreak = 0;
      return structuredResult({
        content: [{ type: "text", text: bodyText }],
        details: {
          status: overallStatus,
          mode,
          trigger: barrier.trigger,
          settledCount,
          totalCount: targetJobs.length,
          ...(unknownList.length > 0 ? { unknownCount: unknownList.length, unknownIds: unknownList } : {}),
          ...(coalescedIdsWait ? { coalescedWait: true } : {}),
          ...(barrier.matchedJobId ? { matchedJobId: barrier.matchedJobId } : {}),
          ...(barrier.matchedLine !== undefined ? { matchedLine: barrier.matchedLine } : {}),
          jobs: entries,
        },
        isError: anyFailed,
      }, bodyText);
    }
    if (!p.id && p.lines !== undefined) throw new Error("lines requires a job id");
    if (!p.id && untilRe !== undefined) throw new Error("untilMatch requires id or ids");
    if (!p.id) {
      this.lastPolledJobId = undefined;
      this.lastPolledSnapshotLen = undefined;
      await this.reapFinishedGroups();
      const active = [...this.jobs.values()].filter(j => !j.settled || j.retainedDescendants);
      const text = active.length
        ? active.map(j => {
            const rawLast = readLastNonEmptyLine(j.logPath, 100);
            const safeLast = rawLast ? redactSecretsText(rawLast, { credentialFile: Boolean(j.redactCredentials) }) : "";
            const lastPart = safeLast ? ` | ${safeLast}` : "";
            return `${j.id} [${j.status}] ${elapsed(Date.now() - j.startTime)} — ${j.kind === "codemode" ? "codemode" : j.bodyId}${j.retainedDescendants ? " (command ended; descendants retained)" : ""}${lastPart}`;
          }).join("\n")
        : "No active jobs.";
      const jobDetails = active.map(job => this.details(job));
      return {
        content: [{ type: "text", text }],
        details: { ok: true, status: "inspected", jobs: jobDetails, text },
        structuredContent: { ok: true, status: "inspected", jobs: jobDetails, text, output: text, isError: false },
      };
    }
    if (!isJobId(p.id) || !this.jobs.has(p.id)) throw new Error(`Unknown job ${p.id}`);
    const job = this.jobs.get(p.id);
    if (p.signal) {
      this.lastPolledJobId = undefined;
      this.lastPolledSnapshotLen = undefined;
      this.lowWaitSpinStreak = 0;
      if (job.kind === "codemode") {
        if (!["term", "kill"].includes(p.signal)) throw new Error("Codemode jobs support term/kill cancellation, not stop/cont or POSIX signals");
        await this.cancelCodemodeJob(job);
        return this.readJobOutput(job, p, signal);
      }
      if (p.signal === "term") await this.terminate(job);
      else {
        const { held, groups } = await this.groups(job);
        job.signalErrors = signalGroups(groups, sig(p.signal));
        if (p.signal === "kill" && !job.signalErrors.length) this.releaseConnections(held);
        if (!job.signalErrors.length) {
          if (p.signal === "stop") job.status = "stopped";
          if (p.signal === "cont") job.status = "running";
        }
      }
      const failed = !!job.signalErrors?.length;
      return { content: [{ type: "text", text: failed ? `${job.id} signal failed: ${job.signalErrors.join("; ")}` : `${job.id} sent ${sig(p.signal)}` }], details: { ...this.details(job) }, isError: failed };
    }
    let coalescedWait = false;
    let matchedLine: string | undefined;
    if (untilRe) {
      this.lowWaitSpinStreak = 0;
      const startOffset = p.delta ? job.cursor : 0;
      job.waiting++;
      const inspectionSignal = signal ? AbortSignal.any([signal, this.outputShutdown.signal]) : this.outputShutdown.signal;
      try {
        const matchRes = await waitForJobWithMatch(job, p.wait, untilRe, startOffset, inspectionSignal);
        if (matchRes.outcome === "aborted") throw abortError();
        matchedLine = matchRes.matchedLine;
      } finally {
        job.waiting--;
        this.scheduleCompletion(job);
      }
    } else if (!job.settled) {
      if (p.wait !== undefined && p.wait <= 2) {
        this.lowWaitSpinStreak++;
        if (this.lowWaitSpinStreak >= 2) {
          coalescedWait = true;
          job.waiting++;
          const inspectionSignal = signal ? AbortSignal.any([signal, this.outputShutdown.signal]) : this.outputShutdown.signal;
          try { if (await waitForOutputOrDone(job, COALESCED_SPIN_WAIT_SECONDS, inspectionSignal) === "aborted") throw abortError(); }
          finally { job.waiting--; this.scheduleCompletion(job); }
        } else if (p.wait > 0) {
          job.waiting++;
          const inspectionSignal = signal ? AbortSignal.any([signal, this.outputShutdown.signal]) : this.outputShutdown.signal;
          try { if (await waitFor(job, p.wait, inspectionSignal) === "aborted") throw abortError(); }
          finally { job.waiting--; this.scheduleCompletion(job); }
        }
      } else if (p.wait !== undefined && p.wait > 2) {
        this.lowWaitSpinStreak = 0;
        job.waiting++;
        const inspectionSignal = signal ? AbortSignal.any([signal, this.outputShutdown.signal]) : this.outputShutdown.signal;
        try { if (await waitFor(job, p.wait, inspectionSignal) === "aborted") throw abortError(); }
        finally { job.waiting--; this.scheduleCompletion(job); }
      }
    }
    return this.readJobOutput(job, p, signal, { coalescedWait, matchedLine });
  }
  readJobOutput(job, p, signal, opts: { coalescedWait?: boolean; matchedLine?: string } = {}) {
    const readSignal = signal ? AbortSignal.any([signal, this.outputShutdown.signal]) : this.outputShutdown.signal;
    const cancelled = () => new Error(`Shell output read cancelled; cursor unchanged. Captured log: ${job.logPath} (available until successful session shutdown).`, { cause: "abort" });
    const checkRead = () => { if (this.disposed || readSignal.aborted) throw cancelled(); };
    let release;
    const serialized = p.delta || job.kind === "codemode";
    const previous = serialized ? job.deltaRead ?? Promise.resolve() : undefined;
    if (serialized) {
      const done = new Promise(resolve => { release = resolve; });
      // Even a cancelled queued read leaves the active predecessor as the barrier.
      job.deltaRead = previous.then(() => done);
    }
    job.waiting++;
    const operation = (async () => {
      try {
        if (previous) await new Promise((resolve, reject) => {
          const abort = () => { readSignal.removeEventListener("abort", abort); reject(cancelled()); };
          readSignal.addEventListener("abort", abort, { once: true });
          previous.then(() => { readSignal.removeEventListener("abort", abort); resolve(); });
          if (readSignal.aborted) abort();
        });
        checkRead();
        const start = p.delta ? job.cursor : 0;
        const deadline = Date.now() + FILTER_READ_TIMEOUT_MS;
        const settled = job.settled;
        const scan = complete => readFilteredLogSlice(job.logPath, p.filter, start, undefined, { complete, signal: readSignal, timeoutMs: deadline - Date.now() });
        let view = p.filter ? await scan(settled || !p.delta) : readLogSlice(job.logPath, start);
        checkRead();
        // A scan begun while running cannot certify terminal output. Re-snapshot
        // within the same deadline if the command settled while the worker ran.
        if (p.filter && !settled && job.settled) { view = await scan(true); checkRead(); }
        // Snapshot only after the last asynchronous scan. Later callbacks must
        // remain unread even if SDK accounting invokes one during result building.
        const progressSequence = job.kind === "codemode" ? job.progressSequence : 0;
        const nativeUpdate = progressSequence > job.deliveredProgressSequence ? job.nativeUpdate : undefined;
        view = limitLogViewLines(view, p.lines);
        if (
          job.settled
          && job.kind === "bash"
          && !job.raw
          && job.stateDir
          && !p.filter
          && (p.lines === undefined || p.lines >= 8)
          && (!p.delta || start === 0 || view.shownBytes > 0)
        ) {
          const tees = this.teePaths(job);
          if (tees.length > 0) {
            try {
              const rawTail = readLogSlice(tees[tees.length - 1], 0, 65_536);
              const merged = preserveNodeTapSummary(view.text, rawTail.text, 8);
              if (merged !== view.text) {
                const safeMerged = job.redactCredentials ? redactSecretsText(merged, { credentialFile: true }) : merged;
                view = { ...view, text: safeMerged };
              }
            } catch {}
          }
        }
        const total = Number.isInteger(job.outputLines) ? ` • ${job.outputLines} output line${job.outputLines === 1 ? "" : "s"}` : "";
        const descendants = job.retainedDescendants ? "[Command parent exited; descendant work remains owned by this job.]\n" : "";
        const notification = job.completionError ? `[Completion card could not be saved: ${job.completionError}. This poll and its captured log remain available.]\n` : "";
        const cancellation = job.cancellationError ? `[Cancellation error: ${job.cancellationError}.]\n` : "";
        const coalescedNote = opts.coalescedWait ? ` (coalesced ${COALESCED_SPIN_WAIT_SECONDS}s soft-wait on running job)` : "";
        const matchedNote = opts.matchedLine !== undefined ? ` [matched: ${opts.matchedLine}]` : "";
        const spinHintLine = opts.coalescedWait ? `\n${SPIN_POLL_HINT}` : "";
        let failureSummaryBlock = "";
        let rawLogForHint = view.text || "";
        if (job.settled && job.status === "failed" && !job.cancelled && !job.redactCredentials && !p.filter) {
          const tees = job.kind === "bash" && !job.raw && job.stateDir ? this.teePaths(job) : [];
          const fullLogPath = tees.length > 0 ? tees[tees.length - 1] : job.logPath;
          const rawLogText = readBoundedLogForFailureSummary(fullLogPath);
          if (rawLogText) rawLogForHint = rawLogText;
          const summaryLines = extractFailureSummaryLines(rawLogText, 8);
          if (summaryLines.length > 0) {
            failureSummaryBlock = `[Failure Summary (${summaryLines.length} line${summaryLines.length === 1 ? "" : "s"} from full log):\n${summaryLines.join("\n")}]\n`;
          }
        }
        const herdrHint = job.settled && job.status === "failed" && !job.cancelled && !job.redactCredentials
          ? herdrWorktreeMissingNodeModulesHint(job.cwd, rawLogForHint)
          : "";
        const text = `${job.id} [${job.status}] ${elapsed(Date.now() - job.startTime)} — ${job.kind === "codemode" ? "codemode" : job.bodyId}${job.signal ? ` — ${job.signal}` : ""}${total}${coalescedNote}${matchedNote}\n\n${descendants}${notification}${cancellation}${this.captureNotice(job)}${failureSummaryBlock}${formatLogView(view, job.logPath, p)}${spinHintLine}${herdrHint}`;
        const result = structuredResult({ content: [{ type: "text", text: text + (nativeUpdate ? nativeProgressSummary(nativeUpdate) : "") }], details: { ...this.details(job), ...(nativeUpdate ? { nativeUpdate } : {}), ...(job.signal ? { signal: job.signal } : {}), ...(opts.coalescedWait ? { coalescedWait: true } : {}), ...(opts.matchedLine !== undefined ? { matchedLine: opts.matchedLine } : {}), ...logViewDetails(view) }, isError: job.status === "failed" || !!job.cancellationError }, `${view.text}${herdrHint}`);
        if (job.kind === "codemode" && job.settled) {
          result.details.nativeResult = job.nativeResult;
          result.structuredContent.nativeResult = job.nativeResult;
          if (!job.mediaReported) result.content.push(...job.nativeResult.content.filter((block: any) => block.type !== "text"));
          this.collectFinalCodemodeCalls(job);
          if (job.finalCallCollection?.calls) {
            result.details.nativeCalls = job.finalCallCollection.calls;
            result.structuredContent.nativeCalls = job.finalCallCollection.calls;
          }
          if (job.usageCollectionError) {
            result.details.usageCollectionError = job.usageCollectionError;
            result.structuredContent.usageCollectionError = job.usageCollectionError;
            result.isError = result.structuredContent.isError = true;
            result.content[0].text += `\n[SDK call/usage collection failed: ${job.usageCollectionError}. Native result retained.]`;
          }
          if (!job.usageReported) {
            const usage = job.finalCallCollection ? job.finalCallCollection.usage : job.nativeResult.usage;
            if (usage !== undefined) result.usage = usage;
          }
        }
        if (job.kind === "codemode") {
          checkRead();
          job.deliveredProgressSequence = progressSequence;
          if (job.settled) { job.mediaReported = true; job.usageReported = true; }
        }
        if (p.delta) job.cursor = view.snapshotEnd;
        if (job.settled) {
          job.notified = true;
          this.pendingFinishedReceipts.delete(job.id);
          this.lastPolledJobId = undefined;
          this.lastPolledSnapshotLen = undefined;
          this.lowWaitSpinStreak = 0;
        } else {
          this.lastPolledJobId = job.id;
          this.lastPolledSnapshotLen = jobSnapshotLen(job);
        }
        return result;
      } finally {
        release?.();
        job.waiting--;
        this.scheduleCompletion(job);
      }
    })();
    this.outputReads.add(operation);
    operation.then(() => this.outputReads.delete(operation), () => this.outputReads.delete(operation));
    return operation;
  }
  dispose() {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    ACTIVE_SHELL_SESSIONS.delete(this);
    this.outputShutdown.abort();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.disposal = (async () => {
      await Promise.allSettled([...this.outputReads]);
      await this.reaping;
      const outcomes = await Promise.allSettled([
        this.cancelCodemodeJobs(),
        ...[...this.owned].map(async job => {
          const terminated = await this.terminate(job);
          if (!terminated || await waitFor(job, 2, undefined) !== "done") throw new Error(`Unable to stop owned Shell process; retained files at ${this.root}. ${(job.signalErrors || []).join("; ")}`);
        }),
      ]);
      const failures = outcomes.filter(outcome => outcome.status === "rejected");
      if (failures.length) throw new Error(failures.map(outcome => outcome.reason.message).join("\n"));
      for (const timer of this.timers) clearTimeout(timer);
      this.timers.clear(); this.owned.clear(); this.codemodeJobs.clear(); this.jobs.clear(); this.bodies.clear(); this.codemodeCells.clear();
      rmSync(this.root, { recursive: true, force: true });
    })().catch(error => {
      this.disposal = undefined;
      throw error;
    });
    return this.disposal;
  }
}

function splitBody(text) { return text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n"); }
function numbered(text) { return splitBody(text).map((line, i) => `${i + 1}| ${line}`).join("\n"); }
function lineCount(body) { return splitBody(body.body).length; }
function cleanSubtitle(text) { return String(text || "").replace(/\s+/g, " ").trim().slice(0, 90); }
function extractSubtitle(text) {
  const lines = splitBody(String(text || "")).slice(0, 14);
  let sawHeredocWrapper = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("#!")) continue;
    if (t.startsWith("#")) return cleanSubtitle(t.replace(/^#+\s*/, ""));
    if (t.startsWith("//")) return cleanSubtitle(t.replace(/^\/\/+\s*/, ""));
    if (t.includes("<<")) { sawHeredocWrapper = true; continue; }
    if (!sawHeredocWrapper) break;
  }
  return "";
}
function bodySuffix(body) { return body.subtitle ? ` — ${body.subtitle}` : ""; }
function summaryLine(body, verb) { const n = lineCount(body); return `${body.id} ${verb} (${n} line${n === 1 ? "" : "s"})${bodySuffix(body)}`; }
function extractBashSyntaxErrorLine(output: string): number | undefined {
  const m = /(?::\s*|\b)line\s+(\d+):\s*(?:syntax error|unexpected EOF|unterminated|conditional binary operator expected|missing\b|bad substitution)/i.exec(String(output ?? ""));
  if (!m) return undefined;
  const k = Number(m[1]);
  return Number.isInteger(k) && k >= 1 ? k : undefined;
}
function compactSyntaxSnippet(body: any, errorLine: number): string {
  const cred = commandTargetsCredentialFile(body.body);
  const lines = splitBody(body.body);
  const start = Math.max(1, errorLine - 2);
  const end = Math.min(lines.length, errorLine + 2);
  const out: string[] = [];
  for (let i = start; i <= end; i++) {
    const safeLine = redactSecretsText(lines[i - 1] ?? "", { credentialFile: cred });
    out.push(`${i}| ${safeLine}`);
  }
  return redactSecretsText(out.join("\n"), { credentialFile: cred });
}
function formatSavedBodyReceipt(body: any, verb: string, result: any): string {
  const cred = commandTargetsCredentialFile(body.body);
  const header = redactSecretsText(summaryLine(body, verb), { credentialFile: cred });
  if (result?.isError) {
    const rawText = String(result?.structuredContent?.output ?? result?.content?.[0]?.text ?? "");
    const errLine = extractBashSyntaxErrorLine(rawText);
    if (errLine !== undefined) {
      return `${header}\n${compactSyntaxSnippet(body, errLine)}`;
    }
  }
  return header;
}
const BASH_PATCH_DIRECTIVE_RE = /^[ \t]*#[ \t]*@patch(?:[ \t]+(_last|last|sh-[A-Za-z0-9_.-]+))?(?:[ \t]*:(\d+(?:(?:\.\.|-)\d+)?(?:,\d+(?:(?:\.\.|-)\d+)?)*))?[ \t]*(?:\r?\n|$)/;
const BASH_INCLUDE_LINE_RE = /^[ \t]*#[ \t]*@include[ \t]+(_last|last|sh-[A-Za-z0-9_.-]+)(?::(\d+(?:(?:\.\.|-)\d+)?(?:,\d+(?:(?:\.\.|-)\d+)?)*))?[ \t]*$/;
function isBashPatchCommand(command: string): boolean {
  return BASH_PATCH_DIRECTIVE_RE.test(String(command ?? ""));
}
function expandBashIncludes(
  command: string,
  getBody: (id: string) => { id: string; body: string } | undefined,
): string {
  const lines = String(command ?? "").split(/\r?\n/);
  let changed = false;
  const out: string[] = [];
  for (const line of lines) {
    const m = BASH_INCLUDE_LINE_RE.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const rawRef = m[1]!;
    const refId = rawRef === "last" ? "_last" : rawRef;
    const rangeSpec = m[2];
    const target = getBody(refId);
    if (!target) throw new Error(`Unknown bash script ${refId} in # @include directive`);
    const targetLines = splitBody(target.body);
    if (rangeSpec) {
      const spans = parseLineRangeSpec(rangeSpec, targetLines.length, target.id);
      for (const span of spans) {
        for (let i = span.start; i <= span.end; i++) {
          out.push(targetLines[i - 1]!);
        }
      }
    } else {
      out.push(...targetLines);
    }
    changed = true;
  }
  return changed ? out.join("\n") : command;
}
function expandBashPatch(
  command: string,
  getBody: (id: string) => { id: string; body: string } | undefined,
): { expanded: string; patchedFrom: string } {
  const match = BASH_PATCH_DIRECTIVE_RE.exec(command);
  if (!match) throw new Error("Invalid bash patch directive");
  const rawRef = match[1];
  const refId = !rawRef || rawRef === "last" ? "_last" : rawRef;
  const rangeSpec = match[2];
  const target = getBody(refId);
  if (!target) throw new Error(`Unknown bash script ${refId}; run bash({ action: ["list"] }) to inspect saved scripts.`);
  const patchBody = command.slice(match[0].length);
  if (!patchBody.trim()) {
    throw new Error(`Patch to ${target.id} contained no hunks`);
  }
  const expanded = applyCodemodePatchBody(target.id, splitBody(target.body).join("\n"), patchBody, rangeSpec).trim();
  if (!expanded) throw new Error(`Patch to ${target.id} left an empty script`);
  return { expanded, patchedFrom: target.id };
}
